# The remote-machine side of the tool: installs the SSH server and allows connections from the local network only.
#   powershell -NoProfile -ExecutionPolicy Bypass -File .\setup-remote.ps1 [-PublicKeyFile <file.pub>] [-Yes] [-WhatIf]
# Flow: read the state -> build the plan -> show it -> ask for approval -> apply the steps in order -> summary.
# -WhatIf : only reads and shows the plan. -Yes : asks no question.
# Exit code: 0 done, 1 error, 2 not approved (nothing changed).
# This file stays ASCII: Windows PowerShell 5.1 garbles non-ASCII letters in a file without BOM; keep it that way.
[CmdletBinding(PositionalBinding = $false)]
param(
  [string]$PublicKey = '',
  [string]$PublicKeyFile = '',
  [switch]$Yes,
  [switch]$WhatIf
)
$ErrorActionPreference = 'Stop'

function Get-SetupConstant {
  @{
    Service    = 'sshd'
    Rule       = 'OpenSSH-Server-In-TCP'
    Port       = 22
    ShellKey   = 'HKLM:\SOFTWARE\OpenSSH'
    Shell      = "$env:WINDIR\System32\WindowsPowerShell\v1.0\powershell.exe"
    SshDir     = Join-Path $env:ProgramData 'ssh'
    AdminsSid  = 'S-1-5-32-544'
    SystemSid  = 'S-1-5-18'
    Unreadable = 'cannot be read without administrator rights'
  }
}

# ---------- Pure parts ----------

# Only a single line "ssh-ed25519 <base64> [comment]". A prefix (command=...), another type and a second line are not accepted.
# The rule is the same as parsePublicKey in runthere.cjs: the same input gives the same line. The trim class equals JavaScript
# trim() (BOM included, U+0085 not).
function ConvertTo-KeyLine([string]$Text) {
  $line = $Text -creplace '\A[\s\uFEFF-[\x85]]+|[\s\uFEFF-[\x85]]+\z', ''
  if ($line.StartsWith('-----BEGIN')) { throw 'This file is a PRIVATE key. Only a public key with the .pub extension is accepted. Do not copy the private key to this computer.' }
  if ($line -cnotmatch '\Assh-ed25519[ \t]+(AAAAC3NzaC1lZDI1NTE5AAAAI[A-P][A-Za-z0-9+/]{42})(?:[ \t]+([^\x00-\x1F\x7F]*))?\z') {
    throw 'The key is not a single line "ssh-ed25519 <base64> [comment]". Not added.'
  }
  $blob = $Matches[1]
  # The comment is only a label; it is simplified so that the file stays ASCII. -creplace: a case-insensitive comparison would keep
  # letters such as the dotted capital I.
  $comment = "$($Matches[2])" -creplace '[^A-Za-z0-9_.@-]+', '-' -creplace '(?<=\A.{64}).+', ''
  "ssh-ed25519 $blob $comment".Trim()
}

# Lines of the key file -> 'not found' | 'PRESENT' | 'prefixed'. A different comment does not matter: type and base64 are compared.
function Find-KeyLine([string[]]$Lines, [string]$KeyLine) {
  $blob = $KeyLine.Split(' ')[1]
  foreach ($line in $Lines) {
    $text = "$line".TrimStart([char]0xFEFF).Trim()
    if ($text.StartsWith('#') -or $text -cnotmatch "(^|\s)ssh-ed25519\s+$([regex]::Escape($blob))(\s|`$)") { continue }
    if ($text.StartsWith('ssh-ed25519')) { return 'present' }
    return 'prefixed'
  }
  'not found'
}

# Does the address open beyond the local network: Any, Internet, a very short prefix (/0-/7) or a range whose first number changes.
function Test-WideAddress([string]$Address) {
  if ($Address -in 'Any', '*', 'Internet') { return $true }
  if ($Address -match '^[^/]+/(\d{1,3})$') { return [int]$Matches[1] -lt 8 }
  if ($Address -match '^[^/]+/(\d+)\.\d+\.\d+\.\d+$') { return [int]$Matches[1] -ne 255 }
  $from, $to = $Address -split '-', 2
  if ($to) { return ($from -split '[.:]')[0] -ne ($to -split '[.:]')[0] }
  $false
}

function Test-SshPort([string[]]$Ports, [int]$Port) {
  foreach ($item in $Ports) {
    if ($item -eq 'Any' -or $item -eq "$Port") { return $true }
    if ($item -match '^(\d+)-(\d+)$' -and [int]$Matches[1] -le $Port -and [int]$Matches[2] -ge $Port) { return $true }
  }
  $false
}

# Permissions of the administrators key file: only SYSTEM and Administrators, both with full control, inheritance off. The owner is
# one of them too: an owner can restore its permission.
function Get-AclFault([string]$Sddl) {
  $c = Get-SetupConstant
  $acl = New-Object Security.AccessControl.RawSecurityDescriptor $Sddl
  $isProtected = [bool]($acl.ControlFlags -band [Security.AccessControl.ControlFlags]::DiscretionaryAclProtected)
  $entries = @($acl.DiscretionaryAcl | Where-Object { $_ })
  $full = 0x1F01FF
  $strangers = @($entries | ForEach-Object { $_.SecurityIdentifier.Value } | Where-Object { $_ -notin $c.AdminsSid, $c.SystemSid } | Select-Object -Unique)
  $granted = @($entries | Where-Object { $_.AceType -eq 'AccessAllowed' -and ($_.AccessMask -band $full) -eq $full } | ForEach-Object { $_.SecurityIdentifier.Value })
  # Right to write: write data, append, change permissions or owner, generic write or all. Write, Modify and FullControl include
  # these.
  $write = 0x500C0006
  $writers = @($entries | Where-Object { $_.AceType -like 'AccessAllowed*' -and ($_.AccessMask -band $write) -and $_.SecurityIdentifier.Value -in $strangers } | ForEach-Object { $_.SecurityIdentifier.Value })
  # With no permission list at all (NULL DACL) everyone has full access. An empty list is different: it gives nobody a right.
  if ($null -eq $acl.DiscretionaryAcl) { $writers += 'S-1-1-0' }
  $owner = "$($acl.Owner)"
  $isOwned = $owner -in $c.AdminsSid, $c.SystemSid
  $isFit = $isProtected -and $isOwned -and -not $strangers.Count -and $granted -contains $c.AdminsSid -and $granted -contains $c.SystemSid
  @{ IsFit = $isFit; Strangers = $strangers; Writers = $writers; Owner = $owner; IsOwned = $isOwned }
}

# Why the setup stops for a key file that others can write. The commands are only printed: a person looks into the file first.
function Get-DistrustText([string]$File, [string[]]$Sids) {
  $c = Get-SetupConstant
  $path = ConvertTo-Literal $File
  $commands = @("icacls $path /setowner '*$($c.AdminsSid)'", "icacls $path /inheritance:r /grant '*$($c.AdminsSid):F' /grant '*$($c.SystemSid):F'") + @($Sids | ForEach-Object { "icacls $path /remove '*$_'" })
  "$File can be written by an account that is not an administrator, or such an account owns it: $($Sids -join ', '). The keys in it may have been put there by someone else. The file is not touched, so the setup stops. Check every key in the file and delete the ones you do not know. Then in PowerShell as administrator: $($commands -join '; '). Then run again."
}

# PC\name -> name ; DOMAIN\name stays as it is.
function ConvertTo-SshAccount([string]$Account, [string]$Computer) {
  $domain, $name = $Account.Split('\', 2)
  if ($name -and $domain -eq $Computer) { return $name }
  $Account
}

function Get-SenderCommand([string]$Account, [string]$Address) {
  $target = "$Account@$Address"
  if ($target -cnotmatch '\A[A-Za-z0-9._@-]+\z') { $target = '"' + $target + '"' }
  "node runthere.cjs --setup $target"
}

function ConvertTo-Literal([string]$Text) { "'" + $Text.Replace("'", "''") + "'" }

# The compared form of the network list. "Any" is all three networks.
function ConvertTo-ProfileList([string]$Profiles) {
  if ($Profiles -eq 'Any') { return 'Domain,Private,Public' }
  @($Profiles.Split(',') | Sort-Object) -join ','
}

# Firewall decision. The same function for the plan and for applying: the installation may add the rule itself, so applying reads it
# again.
# A narrow rule (an address other than Any) is not widened; its address and network stay as they are.
# WasThere: the rule existed before the installation. When that rule is narrowed, only the active network is added to its networks;
# the rule the Windows package adds may come with Private only.
# If Stop is set, nothing is changed and the setup stops for that reason.
function Get-FirewallPlan($Rule, [string]$Network, [bool]$WasThere) {
  $c = Get-SetupConstant
  $covers = if ($Network -like 'Domain*') { 'Domain' } else { $Network }
  $profiles = 'Private,Domain'
  if ($WasThere -and (ConvertTo-ProfileList $Rule.Profiles) -ne (ConvertTo-ProfileList 'Any')) { $profiles = $Rule.Profiles }
  if ($covers -and $profiles.Split(',') -notcontains $covers) { $profiles += ",$covers" }
  $warnings = @()
  $publicWarning = 'The active network is marked "Public": the rule also opens on the Public network (still only to the local subnet). If this network is not your home or office, do not continue.'
  $next = "enabled, local subnet only (LocalSubnet; $profiles)"
  if (-not $Rule.Exists) {
    if ($Network -eq 'Public') { $warnings += $publicWarning }
    $now = if ($Rule.Readable) { 'no rule' } else { $Rule.Fault }
    return @{ Kind = 'create'; Profiles = $profiles; Now = $now; Next = $next; Warnings = $warnings }
  }
  $now = "$($Rule.Address -join ', '); $($Rule.Profiles); $(if ($Rule.Enabled) { 'enabled' } else { 'disabled' })"
  $target = "$($Rule.Direction) $($Rule.Protocol) $($Rule.Port)"
  if ($target -ne "Inbound TCP $($c.Port)") {
    $stop = "The firewall rule named $($c.Rule) is not the expected rule: $target (expected: Inbound TCP $($c.Port)). It is not changed, so the setup stops. Fix or delete the rule (Remove-NetFirewallRule -Name $($c.Rule)), then run again."
    return @{ Kind = 'foreign'; Now = "$now; $target"; Next = ''; Warnings = @(); Stop = $stop }
  }
  if ($Rule.Action -ne 'Allow') {
    $stop = "The firewall rule named $($c.Rule) BLOCKS the connection. It may be there on purpose; it is not changed, so the setup stops. If you want the connection, delete the rule (Remove-NetFirewallRule -Name $($c.Rule)), then run again."
    return @{ Kind = 'blocked'; Now = "$now; $($Rule.Action)"; Next = ''; Warnings = @(); Stop = $stop }
  }
  $custom = @($Rule.Address | Where-Object { $_ -notlike 'LocalSubnet*' })
  $isWide = -not $Rule.Address.Count -or [bool]@($Rule.Address | Where-Object { Test-WideAddress $_ }).Count
  if (-not $Rule.Enabled -and ($custom.Count -or -not $Rule.Address.Count)) {
    # For a rule open to every address turning it on is not suggested: the next run would narrow it anyway, and until then the port
    # would stay open.
    $advice = "If the local network is enough, narrow the rule (Set-NetFirewallRule -Name $($c.Rule) -RemoteAddress LocalSubnet), then run again: the script opens the rule to the local subnet only."
    if (-not $isWide) { $advice = "If these addresses are right, turn the rule on (Set-NetFirewallRule -Name $($c.Rule) -Enabled True), otherwise delete it (Remove-NetFirewallRule -Name $($c.Rule)), then run again." }
    $stop = "The firewall rule named $($c.Rule) is off and also allows addresses outside the local network: $($Rule.Address -join ', '). It is not turned on automatically, so the setup stops. $advice"
    return @{ Kind = 'closed'; Now = $now; Next = ''; Warnings = @(); Stop = $stop }
  }
  if ($isWide) {
    if ($Network -eq 'Public') { $warnings += $publicWarning }
    return @{ Kind = 'narrow'; Profiles = $profiles; Now = $now; Next = $next; Warnings = $warnings }
  }
  if ($custom.Count) { $warnings += "The firewall rule is limited to these addresses: $($custom -join ', '). Not changed. The address of the sending computer must be in the list." }
  if ($covers -and (ConvertTo-ProfileList $Rule.Profiles).Split(',') -notcontains $covers) {
    $warnings += "The firewall rule does not apply to the active network ($covers) and is not widened. If you trust this network: Set-NetFirewallRule -Name $($c.Rule) -Profile $($Rule.Profiles),$covers"
  }
  if (-not $Rule.Enabled) { return @{ Kind = 'enable'; Profiles = $Rule.Profiles; Now = $now; Next = 'enabled (address and network stay the same)'; Warnings = $warnings } }
  @{ Kind = 'none'; Profiles = $Rule.Profiles; Now = $now; Next = ''; Warnings = $warnings }
}

# Change: is applied. Skipped: not in the wanted state, but left alone on purpose.
function New-Step([string]$Id, [string]$Name, [string]$Now, [string]$Next, [bool]$Change, [bool]$Skipped = $false) {
  [pscustomobject]@{ Id = $Id; Name = $Name; Now = $Now; Next = $Next; Change = $Change; Skipped = $Skipped }
}

# State object -> list of steps and warnings. Does not read or change the system.
function Get-SetupPlan($State) {
  $c = Get-SetupConstant
  $steps = @()
  $warnings = @()
  $stops = @()
  $service = $State.Service

  $steps += New-Step 'install' 'SSH server' $(if ($service.Exists) { 'installed' } else { 'not installed' }) 'is installed from the package that comes with Windows (may take a few minutes)' (-not $service.Exists)

  $firewall = Get-FirewallPlan $State.Rule $State.Network $State.Rule.Exists
  $isLeft = [bool]$firewall.Stop
  if ($isLeft) { $stops += $firewall.Stop }
  $steps += New-Step 'firewall' 'Firewall rule' $firewall.Now $firewall.Next ($firewall.Kind -ne 'none' -and -not $isLeft) $isLeft
  $warnings += $firewall.Warnings
  if ($firewall.Kind -eq 'narrow' -and $State.Connections -ne 0) {
    $warnings += 'There is an open SSH connection (or the count could not be read). If you are connected from outside the local subnet, you cannot connect again after the rule is narrowed.'
  }
  if ($State.FirewallOff.Fault) { $warnings += "Whether the Windows firewall is on: $($State.FirewallOff.Fault)" }
  if ($State.FirewallOff.Names.Count) { $warnings += "The Windows firewall is OFF on these networks: $($State.FirewallOff.Names -join ', '). This rule restricts nothing there." }

  $shell = $State.Shell
  $steps += New-Step 'shell' 'Login shell' $shell.Now "$($c.Shell) (affects every SSH login on this machine)" (-not $shell.IsFit)

  if ($State.Key.Line) {
    $key = $State.Key
    $isAdded = $key.Match -ne 'not found'
    $now = if (-not $key.Readable) { $key.Fault } else { "$($key.File): $($key.Count) key(s), this key is $(if ($isAdded) { 'PRESENT' } else { 'not found' })" }
    if ($key.Readable -and -not $key.AclFit) { $now += ', permissions must be fixed' }
    $next = @(if (-not $isAdded) { 'one line is added' }; if ($key.IsAdminFile -and -not $key.AclFit) { 'only SYSTEM and Administrators can access the file' }) -join ', '
    $isDistrusted = [bool]$key.Distrusted.Count
    if ($isDistrusted) { $stops += Get-DistrustText $key.File $key.Distrusted }
    $steps += New-Step 'key' 'Key of the sending computer' $now $next (-not $isDistrusted -and (-not $key.Readable -or -not $isAdded -or -not $key.AclFit)) $isDistrusted
    if ($key.Match -eq 'prefixed') { $warnings += "This key is in $($key.File) with special options (a prefix at the start of the line). Not changed. Sending runs may not work." }
    if ($null -eq $State.Account.IsAdmin) { $warnings += "Could not read whether the account is an administrator. The key is added only to the account's own file: $($key.File)" }
  }

  if ($State.Account.Fault) {
    $fault = "The signed-in account could not be determined ($($State.Account.Fault)). Account running the script: $($State.Account.Full)."
    if ($State.Key.Line) { $stops += "$fault The key could go to the wrong account, so the setup stops. Run again without the key option." }
    else { $warnings += "$fault Check the account name in the command at the end." }
  }

  $isReady = $service.Running -and $service.StartType -eq 'Automatic'
  $now = if ($service.Exists) { "$(if ($service.Running) { 'running' } else { 'stopped' }), startup $($service.StartType)" } else { 'not found' }
  $steps += New-Step 'service' 'SSH service' $now 'running, startup Automatic' (-not $isReady)

  if ($service.Running -and -not $shell.IsFit) {
    # A connection count that cannot be read (-1) counts as "there is an open connection".
    $isFree = $State.Connections -eq 0
    $now = if ($isFree) { 'no open SSH connection' } else { 'there is an open SSH connection or the count could not be read; the command is printed at the end' }
    $steps += New-Step 'restart' 'Restart of the SSH service' $now 'is restarted (for the new login shell)' $isFree (-not $isFree)
  }

  if ($State.OtherRules.Fault) { $warnings += "other rules that open port 22: $($State.OtherRules.Fault)" }
  if ($State.OtherRules.Names.Count) { $warnings += "another rule opens port 22: $(Format-RuleName $State.OtherRules.Names). Not changed. The local network limit applies only to the $($c.Rule) rule." }
  if ($State.SshPort -ne $c.Port) { $warnings += "The SSH server is set to port $($State.SshPort). This setup is made for port $($c.Port). The connection may not work." }
  if ($State.Account.Elevated) { $warnings += "Elevating account: $($State.Account.Elevated). Signed-in account: $($State.Account.Full). The setup is for the signed-in account." }
  if ($State.Account.Full -like 'AzureAD\*') { $warnings += 'This is a Microsoft Entra account. The Windows SSH server does not support signing in with it. A local account is needed.' }
  $power = if ($State.Account.IsAdmin) { 'as administrator' } else { 'with the rights of this account' }
  $warnings += "Every added key runs commands on this computer $power. SSH password login stays on."
  if ($State.Account.IsAdmin) { $warnings += 'The administrator key file is shared: an added key gives login to ALL administrator accounts on this computer.' }
  @{ Steps = $steps; Warnings = $stops + $warnings; Stop = $stops | Select-Object -First 1 }
}

# ---------- Parts that read the state (they write nothing) ----------

function Test-Administrator {
  $principal = [Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()
  $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

# Screen text for a read error.
function Get-ReadFault($ErrorRecord) {
  if (-not (Test-Administrator)) { return (Get-SetupConstant).Unreadable }
  "unreadable: $($ErrorRecord.Exception.Message.Trim())"
}

function Get-ServiceState {
  $service = Get-Service -Name (Get-SetupConstant).Service -ErrorAction SilentlyContinue
  if (-not $service) { return @{ Exists = $false; Running = $false; StartType = '' } }
  @{ Exists = $true; Running = "$($service.Status)" -eq 'Running'; StartType = "$($service.StartType)" }
}

function Get-SshRule {
  try {
    $rule = Get-NetFirewallRule -Name (Get-SetupConstant).Rule -ErrorAction Stop
    $filter = Get-NetFirewallAddressFilter -AssociatedNetFirewallRule $rule -ErrorAction Stop
    $port = Get-NetFirewallPortFilter -AssociatedNetFirewallRule $rule -ErrorAction Stop
  } catch {
    if ("$($_.CategoryInfo.Category)" -eq 'ObjectNotFound') { return @{ Readable = $true; Exists = $false } }
    return @{ Readable = $false; Exists = $false; Fault = Get-ReadFault $_ }
  }
  @{
    Readable = $true; Exists = $true; Address = @($filter.RemoteAddress | ForEach-Object { "$_" }); Action = "$($rule.Action)"
    Profiles = "$($rule.Profile)".Replace(' ', ''); Enabled = "$($rule.Enabled)" -eq 'True'
    Direction = "$($rule.Direction)"; Protocol = "$($port.Protocol)"; Port = $port.LocalPort -join ','
  }
}

# The networks on which the Windows firewall is off.
function Get-FirewallOff {
  try { @{ Names = @(Get-NetFirewallProfile -PolicyStore ActiveStore -ErrorAction Stop | Where-Object { "$($_.Enabled)" -eq 'False' } | ForEach-Object Name) } }
  catch { @{ Names = @(); Fault = Get-ReadFault $_ } }
}

# A long list makes the warning unreadable: a repeated name once, at most three names, then the number of the rest.
function Format-RuleName([string[]]$names) {
  $shown = @($names | Select-Object -Unique | Select-Object -First 3)
  $rest = @($names | Where-Object { $_ -notin $shown }).Count
  $text = $shown -join ' | '
  if ($rest) { "$text and $rest more rules" } else { $text }
}

# The other rules that let port 22 reach sshd. A rule bound to an app package (Package, PackageFamilyName) or to another account
# (Owner) does not cover sshd.
# sshd runs as SYSTEM (S-1-5-18): a rule of SYSTEM without a package counts. On Server 2025 the package is only in
# PackageFamilyName, Server 2022
# does not have that field. Select-Object returns a missing field as empty.
function Get-OtherSshRule {
  $c = Get-SetupConstant
  $source = @{ PolicyStore = 'ActiveStore'; ErrorAction = 'Stop' }
  try {
    $opens = @{}
    foreach ($filter in Get-NetFirewallPortFilter @source) {
      if ("$($filter.Protocol)" -in 'TCP', 'Any' -and (Test-SshPort @($filter.LocalPort) $c.Port)) { $opens[$filter.InstanceID] = $true }
    }
    $covers = @{}
    foreach ($filter in Get-NetFirewallApplicationFilter @source) {
      if (-not $filter.Package -and ($filter.Program -eq 'Any' -or $filter.Program -like '*\sshd.exe')) { $covers[$filter.InstanceID] = $true }
    }
    $names = @(Get-NetFirewallRule @source -Direction Inbound -Enabled True -Action Allow |
      Select-Object Name, InstanceID, DisplayName, Owner, PackageFamilyName |
      Where-Object { $_.Name -ne $c.Rule -and "$($_.Owner)" -in '', $c.SystemSid -and -not $_.PackageFamilyName -and $opens[$_.InstanceID] -and $covers[$_.InstanceID] } | ForEach-Object { "$($_.DisplayName)" })
    @{ Names = $names }
  } catch {
    @{ Names = @(); Fault = Get-ReadFault $_ }
  }
}

function Get-ShellState {
  $c = Get-SetupConstant
  $value = $null
  if (Test-Path $c.ShellKey) { $value = (Get-ItemProperty -Path $c.ShellKey).DefaultShell }
  if (-not $value) { return @{ Value = $null; Now = 'cmd (Windows default)'; IsFit = $false } }
  # If PowerShell 7 was chosen, it is fine too and is not changed.
  $isFit = (Split-Path $value -Leaf) -in 'powershell.exe', 'pwsh.exe' -and (Test-Path -LiteralPath $value)
  @{ Value = $value; Now = $value; IsFit = $isFit }
}

function Get-SshPort {
  $c = Get-SetupConstant
  try {
    foreach ($line in Get-Content (Join-Path $c.SshDir 'sshd_config') -ErrorAction Stop) {
      if ($line -match '^\s*Match\s') { break }
      if ($line -match '^\s*Port[\s=]+(\d+)') { return [int]$Matches[1] }
    }
  } catch { $null = $_ }
  $c.Port
}

# Number of open SSH connections; -1 if it cannot be read (the caller treats that as "there is one").
function Get-SshConnectionCount {
  try {
    $owners = @(Get-Process -Name (Get-SetupConstant).Service -ErrorAction SilentlyContinue | ForEach-Object Id)
    $port = (Get-SetupConstant).Port
    @(Get-NetTCPConnection -ErrorAction Stop | Where-Object { "$($_.State)" -eq 'Established' -and ($_.LocalPort -eq $port -or $_.OwningProcess -in $owners) }).Count
  } catch { -1 }
}

# Is the account in the local Administrators group; empty if it cannot be read.
function Test-AdminMember([string]$Sid) {
  try { @(Get-LocalGroupMember -SID (Get-SetupConstant).AdminsSid -ErrorAction Stop | ForEach-Object { "$($_.SID)" }) -contains $Sid } catch { $null }
}

# The signed-in account: owner of the desktop (explorer) of this session. Without a desktop (signed in over SSH) it is the account
# running the script.
function Get-TargetAccount {
  $me = [Security.Principal.WindowsIdentity]::GetCurrent()
  $mySid = $me.User.Value
  $sid = $mySid
  $fault = ''
  try {
    $session = (Get-Process -Id $PID).SessionId
    $desktop = Get-CimInstance Win32_Process -Filter "Name='explorer.exe' AND SessionId=$session" | Sort-Object CreationDate | Select-Object -First 1
    if ($desktop) {
      $owner = (Invoke-CimMethod -InputObject $desktop -MethodName GetOwnerSid).Sid
      if (-not $owner) { throw 'the owner of the desktop came back empty' }
      $sid = $owner
    }
  } catch { $fault = Get-ReadFault $_ }
  $full = if ($sid -eq $mySid) { $me.Name } else { (New-Object Security.Principal.SecurityIdentifier $sid).Translate([Security.Principal.NTAccount]).Value }
  $folder = if ($sid -eq $mySid) { $env:USERPROFILE } else { (Get-ItemProperty "HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\ProfileList\$sid").ProfileImagePath }
  @{
    Sid = $sid; Full = $full; Name = ConvertTo-SshAccount $full $env:COMPUTERNAME; Home = $folder
    IsAdmin  = if ($sid -eq $mySid -and (Test-Administrator)) { $true } else { Test-AdminMember $sid }
    Elevated = if ($sid -eq $mySid) { '' } else { $me.Name }
    Fault    = $fault
  }
}

# An administrator account reads keys from the shared file, another account from its own folder.
function Get-KeyFileState([string]$KeyLine, $Account) {
  if (-not $KeyLine) { return @{ Line = '' } }
  $isAdminFile = $Account.IsAdmin -eq $true
  $file = if ($isAdminFile) { Join-Path (Get-SetupConstant).SshDir 'administrators_authorized_keys' } else { Join-Path $Account.Home '.ssh\authorized_keys' }
  $out = @{ Line = $KeyLine; File = $file; IsAdminFile = $isAdminFile; Readable = $true; Exists = $false; Count = 0; Match = 'not found'; AclFit = $true; Sddl = ''; Distrusted = @() }
  try {
    $lines = @(Get-Content -LiteralPath $file -ErrorAction Stop)
    $out.Exists = $true
    $out.Count = @($lines | Where-Object { "$_".Trim() -and -not "$_".Trim().StartsWith('#') }).Count
    $out.Match = Find-KeyLine $lines $KeyLine
    if ($isAdminFile) {
      $out.Sddl = (Get-Acl -LiteralPath $file -ErrorAction Stop).Sddl
      $fault = Get-AclFault $out.Sddl
      $out.AclFit = $fault.IsFit
      # The own right of an administrator member is not a problem: it is usual in a file created by hand. If membership cannot be
      # read it counts as a stranger.
      $suspects = @($fault.Writers; if (-not $fault.IsOwned) { $fault.Owner }) | Select-Object -Unique
      if ($lines.Count) { $out.Distrusted = @($suspects | Where-Object { $_ -ne $Account.Sid -and -not (Test-AdminMember $_) }) }
    }
  } catch [Management.Automation.ItemNotFoundException] {
    $null = $_
  } catch {
    $out.Readable = $false
    $out.Fault = "${file}: $(Get-ReadFault $_)"
  }
  $out
}

# IPv4 addresses of the adapters with a default gateway, the preferred one first.
function Get-LanAddress {
  try {
    $routes = @(Get-NetRoute -DestinationPrefix '0.0.0.0/0' -ErrorAction SilentlyContinue | Sort-Object { $_.RouteMetric + $_.InterfaceMetric } | ForEach-Object ifIndex | Select-Object -Unique)
    $all = @(Get-NetIPAddress -AddressFamily IPv4 -ErrorAction Stop | Where-Object { $_.IPAddress -notmatch '^(127|169\.254)\.' -and "$($_.AddressState)" -eq 'Preferred' })
    $found = @(foreach ($index in $routes) { $all | Where-Object { $_.InterfaceIndex -eq $index } | ForEach-Object IPAddress })
    if (-not $found.Count) { $found = @($all | ForEach-Object IPAddress) }
    @{ Addresses = $found; Interface = $routes | Select-Object -First 1 }
  } catch { @{ Addresses = @(); Interface = $null } }
}

function Get-NetworkCategory($Interface) {
  try {
    $networks = @(Get-NetConnectionProfile -ErrorAction Stop)
    $active = @($networks | Where-Object { $_.InterfaceIndex -eq $Interface })
    if (-not $active.Count) { $active = $networks }
    $names = @($active | ForEach-Object { "$($_.NetworkCategory)" })
    if ($names -contains 'Public') { return 'Public' }
    "$($names | Select-Object -First 1)"
  } catch { '' }
}

# Only looks: the program that is found is not run in the elevated session.
function Find-Tool([string]$Command) {
  $found = @(Get-Command $Command -CommandType Application -ErrorAction SilentlyContinue | Where-Object { $_.Source -notlike '*WindowsApps*' })
  if ($found.Count) { 'present' } else { 'not found' }
}

function Get-SetupState([string]$KeyLine) {
  $account = Get-TargetAccount
  $lan = Get-LanAddress
  @{
    Service     = Get-ServiceState
    Rule        = Get-SshRule
    OtherRules  = Get-OtherSshRule
    FirewallOff = Get-FirewallOff
    Shell       = Get-ShellState
    SshPort     = Get-SshPort
    Connections = Get-SshConnectionCount
    Account     = $account
    Key         = Get-KeyFileState $KeyLine $account
    Addresses   = $lan.Addresses
    Network     = Get-NetworkCategory $lan.Interface
    Tools       = [ordered]@{ git = Find-Tool 'git'; node = Find-Tool 'node' }
  }
}

# The form ssh shows: SHA256 + base64 without padding. The service creates the key on its first start, so this waits a short while.
function Get-HostFingerprint([int]$Attempts = 1) {
  $file = Join-Path (Get-SetupConstant).SshDir 'ssh_host_ed25519_key.pub'
  for ($i = 1; $i -le $Attempts; $i++) {
    try {
      $blob = [Convert]::FromBase64String((Get-Content -LiteralPath $file -ErrorAction Stop | Select-Object -First 1).Split(' ')[1])
      return 'SHA256:' + [Convert]::ToBase64String([Security.Cryptography.SHA256]::Create().ComputeHash($blob)).TrimEnd('=')
    } catch { if ($i -lt $Attempts) { Start-Sleep -Milliseconds 500 } }
  }
  ''
}

# ---------- Parts that apply changes: the undo line of every successful change is added to $Run.Undo ----------

function Install-SshServer($Run) {
  $c = Get-SetupConstant
  $byHand = 'To install it by hand: search for "Optional features" in Start, add the "OpenSSH Server" feature, then run this script again.'
  Write-Host '  Installing the SSH server, this may take a few minutes...'
  try {
    $capability = Get-WindowsCapability -Online | Where-Object Name -like 'OpenSSH.Server*' | Select-Object -First 1
    if (-not $capability) { throw 'Windows did not list this package.' }
    if ("$($capability.State)" -ne 'Installed') {
      Add-WindowsCapability -Online -Name $capability.Name | Out-Null
      $Run.Undo.Add("Remove-WindowsCapability -Online -Name $($capability.Name)")
    }
  } catch { throw "The Windows package could not be installed: $($_.Exception.Message.Trim()) $byHand" }
  if (-not (Get-ServiceState).Exists) { throw "The $($c.Service) service is not visible after the installation. Restart Windows, then run this script again." }
}

function Set-SshFirewall($State, $Run) {
  $c = Get-SetupConstant
  $before = $State.Rule
  $current = Get-SshRule
  if (-not $current.Readable) { throw "Firewall rule $($current.Fault)" }
  $plan = Get-FirewallPlan $current $State.Network $before.Exists
  if ($plan.Stop) { throw $plan.Stop }
  if ($plan.Kind -eq 'create') {
    New-NetFirewallRule -Name $c.Rule -DisplayName 'OpenSSH Server (sshd)' -Enabled True -Direction Inbound -Protocol TCP -LocalPort $c.Port `
      -Action Allow -Profile $plan.Profiles -RemoteAddress LocalSubnet | Out-Null
  }
  if ($plan.Kind -eq 'narrow') { Set-NetFirewallRule -Name $c.Rule -Enabled True -Profile $plan.Profiles -RemoteAddress LocalSubnet }
  if ($plan.Kind -eq 'enable') { Set-NetFirewallRule -Name $c.Rule -Enabled True }
  if (-not $before.Exists) { $Run.Undo.Add("Remove-NetFirewallRule -Name $($c.Rule)") }
  elseif ($plan.Kind -ne 'none') {
    $address = if ($before.Address.Count) { @($before.Address | ForEach-Object { ConvertTo-Literal $_ }) -join ',' } else { 'Any' }
    $Run.Undo.Add("Set-NetFirewallRule -Name $($c.Rule) -Enabled $($before.Enabled) -Profile $($before.Profiles) -RemoteAddress $address")
  }
  $written = Get-SshRule
  $isWritten = $written.Exists -and (Get-FirewallPlan $written $State.Network $true).Kind -eq 'none' -and (ConvertTo-ProfileList $written.Profiles) -eq (ConvertTo-ProfileList $plan.Profiles)
  if (-not $isWritten) { throw 'The firewall rule was written, but the value read back is different.' }
}

function Set-LoginShell($State, $Run) {
  $c = Get-SetupConstant
  # An existing registry key is not created again: -Force would delete it with all its values.
  if (-not (Test-Path $c.ShellKey)) { New-Item -Path $c.ShellKey | Out-Null }
  New-ItemProperty -Path $c.ShellKey -Name DefaultShell -PropertyType String -Value $c.Shell -Force | Out-Null
  $path = ConvertTo-Literal $c.ShellKey
  $old = $State.Shell.Value
  if ($old) { $Run.Undo.Add("Set-ItemProperty -Path $path -Name DefaultShell -Value $(ConvertTo-Literal $old)") }
  else { $Run.Undo.Add("Remove-ItemProperty -Path $path -Name DefaultShell") }
  if (-not (Get-ShellState).IsFit) { throw 'The login shell was written, but the value read back is different.' }
  $Run.ShellChanged = $true
}

function Invoke-Icacls([string]$Path, [string[]]$Arguments) {
  icacls $Path @Arguments | Out-Null
  if ($LASTEXITCODE -ne 0) { throw "icacls failed with code $LASTEXITCODE`: $Path" }
}

# The elevated script must not write to a place that an ordinary account redirected.
function Assert-RealPath([string]$Path) {
  $item = Get-Item -LiteralPath $Path -Force -ErrorAction SilentlyContinue
  if ($item -and ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw "$Path points somewhere else (a link). Left untouched." }
}

function Set-AdminFileAccess([string]$File) {
  $c = Get-SetupConstant
  if (-not (Get-AclFault (Get-Acl -LiteralPath $File).Sddl).IsOwned) { Invoke-Icacls $File @('/setowner', "*$($c.AdminsSid)") }
  Invoke-Icacls $File @('/inheritance:r', '/grant', "*$($c.AdminsSid):F", '/grant', "*$($c.SystemSid):F")
  $fault = Get-AclFault (Get-Acl -LiteralPath $File).Sddl
  foreach ($sid in $fault.Strangers) { Invoke-Icacls $File @('/remove', "*$sid") }
  if (-not (Get-AclFault (Get-Acl -LiteralPath $File).Sddl).IsFit) { throw "The permissions were written, but the value read back is different: $File" }
}

function Add-KeyLine($State, $Run) {
  $c = Get-SetupConstant
  $file = $State.Key.File
  $dir = Split-Path $file
  $path = ConvertTo-Literal $file
  Assert-RealPath $dir
  Assert-RealPath $file
  # The approval and the package installation can take minutes: the file may have been created or changed after the plan. The
  # decision is made again right before writing.
  $key = Get-KeyFileState $State.Key.Line $State.Account
  if (-not $key.Readable) { throw "The key file could not be read and was left untouched. $($key.Fault)" }
  if ($key.Distrusted.Count) { throw (Get-DistrustText $file $key.Distrusted) }
  if (-not (Test-Path -LiteralPath $dir)) {
    New-Item -ItemType Directory -Path $dir | Out-Null
    # The folder permissions Microsoft gives: SYSTEM and Administrators full control, signed-in users read. Inherited permissions
    # let everyone write and sshd may not start.
    if ($key.IsAdminFile) { Invoke-Icacls $dir @('/inheritance:r', '/grant', "*$($c.AdminsSid):(OI)(CI)F", '/grant', "*$($c.SystemSid):(OI)(CI)F", '/grant', '*S-1-5-11:(OI)(CI)RX') }
    else { Invoke-Icacls $dir @('/setowner', "*$($State.Account.Sid)") }
  }
  if (-not (Test-Path -LiteralPath $file)) {
    New-Item -ItemType File -Path $file | Out-Null
    # Undo runs in reverse order: first the own line is deleted, the file is removed only if it is then empty.
    $Run.Undo.Add("if ((Get-Item -LiteralPath $path).Length -eq 0) { Remove-Item -LiteralPath $path }")
    if (-not $key.IsAdminFile) { Invoke-Icacls $file @('/setowner', "*$($State.Account.Sid)") }
  }
  # Permissions first: the key is not put into a file that others can write to.
  if ($key.IsAdminFile -and -not ($key.Exists -and $key.AclFit)) {
    Set-AdminFileAccess $file
    if ($key.Exists) {
      $Run.Undo.Add("`$acl = Get-Acl -LiteralPath $path; `$acl.SetSecurityDescriptorSddlForm($(ConvertTo-Literal $key.Sddl), 'Access'); Set-Acl -LiteralPath $path -AclObject `$acl")
      $old = Get-AclFault $key.Sddl
      if (-not $old.IsOwned) { $Run.Undo.Add("icacls $path /setowner '*$($old.Owner)'") }
    }
  }
  if ($key.Match -ne 'not found') { return }
  $bytes = [IO.File]::ReadAllBytes($file)
  if ($bytes.Length -ge 2 -and ($bytes[0] + $bytes[1]) -eq 0x1FD) { throw "$file is written as UTF-16 and the SSH server cannot read it. Save the file as plain text (ANSI). Left untouched." }
  $break = if ($bytes.Length -and $bytes[-1] -ne 10) { "`r`n" } else { '' }
  Add-Content -LiteralPath $file -Value ($break + $key.Line) -Encoding Ascii
  $Run.Undo.Add("Set-Content -LiteralPath $path -Value @(Get-Content -LiteralPath $path | Where-Object { `$_ -cne $(ConvertTo-Literal $key.Line) })")
  if ((Find-KeyLine @(Get-Content -LiteralPath $file) $key.Line) -ne 'present') { throw "The key was written but could not be read back: $file" }
}

function Get-ServiceHint {
  $dir = (Get-SetupConstant).SshDir
  "One known cause is the permission of the folder $dir`: if an account other than SYSTEM and Administrators can write there, the server may not start. To look: icacls $(ConvertTo-Literal $dir)"
}

function Enable-SshService($Run) {
  $name = (Get-SetupConstant).Service
  $before = Get-ServiceState
  if ($before.StartType -ne 'Automatic') {
    Set-Service -Name $name -StartupType Automatic
    $Run.Undo.Add("Set-Service -Name $name -StartupType $($before.StartType)")
  }
  if (-not $before.Running) {
    try { Start-Service -Name $name } catch { throw "The service did not start: $($_.Exception.Message.Trim()) $(Get-ServiceHint)" }
    $Run.Undo.Add("Stop-Service -Name $name")
  }
  $after = Get-ServiceState
  if (-not $after.Running -or $after.StartType -ne 'Automatic') { throw "The service did not start (now: $(if ($after.Running) { 'running' } else { 'stopped' }), $($after.StartType)). $(Get-ServiceHint)" }
}

# The connection count can change between planning and applying: it is counted again right before.
function Restart-SshService($Run) {
  $name = (Get-SetupConstant).Service
  if ((Get-SshConnectionCount) -ne 0) {
    $Run.NeedsRestart = $true
    return
  }
  try { Restart-Service -Name $name } catch { throw "The service did not restart: $($_.Exception.Message.Trim()) $(Get-ServiceHint)" }
  if (-not (Get-ServiceState).Running) { throw "The service did not come back after the restart. Run this command: Start-Service $name. $(Get-ServiceHint)" }
}

function Invoke-SetupStep($Step, $State, $Run) {
  switch ($Step.Id) {
    'install' { Install-SshServer $Run }
    'firewall' { Set-SshFirewall $State $Run }
    'shell' { Set-LoginShell $State $Run }
    'key' { Add-KeyLine $State $Run }
    'service' { Enable-SshService $Run }
    'restart' { Restart-SshService $Run }
  }
}

# ---------- Screen and flow ----------

function Write-SetupPlan($Plan) {
  Write-Host '  Plan:'
  foreach ($step in $Plan.Steps) {
    $text = if ($step.Change) { "$($step.Now) -> $($step.Next)" } elseif ($step.Skipped) { "$($step.Now) (not done)" } else { "$($step.Now) (already done)" }
    Write-Host "    $($step.Name) : $text"
  }
  Write-Host ''
  foreach ($warning in $Plan.Warnings) { Write-Host "  [note] $warning" -ForegroundColor Yellow }
  Write-Host ''
}

# Approval: 'yes' | 'no' | 'unavailable' (non-interactive environment).
function Read-Approval {
  if ([Console]::IsInputRedirected) { return 'unavailable' }
  try { $answer = Read-Host '  Continue? [y/N]' } catch { return 'unavailable' }
  if ("$answer".Trim() -in 'y', 'yes') { return 'yes' }
  'no'
}

function Write-UndoList($Run) {
  if (-not $Run.Undo.Count) { return }
  $lines = @($Run.Undo)
  [array]::Reverse($lines)
  Write-Host '  To undo (PowerShell as administrator, in this order):'
  foreach ($line in $lines) { Write-Host "    $line" }
  try { Write-Host "  These commands are also saved in: $(Save-UndoList $lines)" }
  catch { Write-Host "  These commands could not be saved to a file. Copy them before you close this window. $($_.Exception.Message)" -ForegroundColor Yellow }
  Write-Host ''
}

# Keeps the undo lines after the window is closed. Output: the path of the file. The commands run as administrator later, so the
# file goes to the folder of the SSH server, where other accounts cannot change it. The folder is not created here: with inherited
# permissions everyone could write to it. Every run gets its own file and an existing file is never overwritten.
function Save-UndoList([string[]]$Lines) {
  $dir = (Get-SetupConstant).SshDir
  if (-not (Test-Path -LiteralPath $dir)) { throw "The folder $dir does not exist." }
  Assert-RealPath $dir
  $now = [DateTime]::Now.ToString('yyyyMMdd-HHmmss', [Globalization.CultureInfo]::InvariantCulture)
  $file = Join-Path $dir "runthere-undo-$now.txt"
  New-Item -ItemType File -Path $file | Out-Null
  $title = '# Undoes one run of setup-remote.ps1. PowerShell as administrator, in this order. If there are more of these files, start with the newest.'
  # UTF8: the path of a key file can contain the name of an account.
  Add-Content -LiteralPath $file -Value (@($title) + $Lines) -Encoding UTF8
  $file
}

function Write-ToolNote($Tools) {
  $packages = @{ git = 'Git.Git'; node = 'OpenJS.NodeJS.LTS' }
  $missing = @($Tools.Keys | Where-Object { $Tools[$_] -eq 'not found' })
  if (-not $missing.Count) { return }
  Write-Host "  Missing program: $($missing -join ', '). This script does not install it. To install:" -ForegroundColor Yellow
  foreach ($tool in $missing) { Write-Host "    winget install --id $($packages[$tool]) -e --source winget" }
  Write-Host '  After installing, in PowerShell as administrator: Restart-Service sshd (otherwise the SSH session does not see the new program).'
  Write-Host ''
}

function Write-SenderNote($State) {
  $fingerprint = Get-HostFingerprint 20
  if ($fingerprint) { Write-Host "  Fingerprint of this computer (ED25519): $fingerprint" }
  else { Write-Host '  The fingerprint of this computer could not be read. To read it: ssh-keygen -l -f C:\ProgramData\ssh\ssh_host_ed25519_key.pub' -ForegroundColor Yellow }
  Write-Host '  The sending computer asks about the fingerprint on the first connection. If the two are not the same, do not connect.'
  Write-Host ''
  $first, $others = $State.Addresses
  if (-not $first) {
    Write-Host "  No network address was found on this computer. Connect to the network, then on the sending computer: $(Get-SenderCommand $State.Account.Name '<address>')" -ForegroundColor Yellow
    return
  }
  Write-Host '  If a password is asked: not the PIN, the password of this account.'
  Write-Host '  If the account has no password, Windows does not allow SSH login with a password. Then copy the .pub file of the sending computer here and run:'
  Write-Host '    powershell -NoProfile -ExecutionPolicy Bypass -File .\setup-remote.ps1 -PublicKeyFile <file.pub>'
  Write-Host ''
  Write-Host '  On the sending computer type this command:' -ForegroundColor Cyan
  Write-Host "    $(Get-SenderCommand $State.Account.Name $first)" -ForegroundColor Cyan
  foreach ($address in $others) { Write-Host "    other address: $(Get-SenderCommand $State.Account.Name $address)" }
  Write-Host ''
}

function Read-KeyOption($Options) {
  if ($Options.PublicKey -and $Options.PublicKeyFile) { throw '-PublicKey and -PublicKeyFile cannot be used together.' }
  if ($Options.PublicKey) { return ConvertTo-KeyLine $Options.PublicKey }
  if ($Options.PublicKeyFile) { return ConvertTo-KeyLine ([IO.File]::ReadAllText((Resolve-Path -LiteralPath $Options.PublicKeyFile).ProviderPath)) }
  ''
}

# The whole flow. Only output: the exit code.
function Invoke-Setup($Options) {
  $run = @{ Undo = New-Object Collections.Generic.List[string]; Done = [ordered]@{}; Failure = $null; ShellChanged = $false; NeedsRestart = $false }
  $state = $null
  $current = ''
  Write-Host ''
  Write-Host '  Remote machine setup' -ForegroundColor Cyan
  Write-Host ''
  try {
    if ([Environment]::Is64BitOperatingSystem -and -not [Environment]::Is64BitProcess) { throw 'This is a 32-bit PowerShell. Run it again with "Windows PowerShell" from the Start menu.' }
    if (-not $Options.WhatIf -and -not (Test-Administrator)) { throw 'No administrator rights. Open PowerShell with "Run as administrator" and run it again. To only see the plan: -WhatIf' }
    $state = Get-SetupState (Read-KeyOption $Options)
    $plan = Get-SetupPlan $state
    Write-SetupPlan $plan
    if ($Options.WhatIf) {
      Write-ToolNote $state.Tools
      Write-Host '  Dry run: nothing changed.' -ForegroundColor Green
      return 0
    }
    if ($plan.Stop) { throw $plan.Stop }
    $changes = @($plan.Steps | Where-Object Change)
    if ($changes.Count -and -not $Options.Yes) {
      $answer = Read-Approval
      if ($answer -ne 'yes') {
        Write-Host $(if ($answer -eq 'no') { '  Cancelled. Nothing changed.' } else { '  Approval could not be asked. Nothing changed. To run without questions: -Yes' }) -ForegroundColor Yellow
        return 2
      }
    }
    foreach ($step in $changes) {
      $current = $step.Name
      Invoke-SetupStep $step $state $run | Out-Null
      if ($step.Id -eq 'restart' -and $run.NeedsRestart) { continue }
      $run.Done[$step.Name] = 'ok'
      Write-Host "  [ok] $($step.Name)" -ForegroundColor Green
    }
    if (@($plan.Steps | Where-Object { $_.Id -eq 'restart' -and $_.Skipped }).Count) { $run.NeedsRestart = $true }
  } catch {
    $run.Failure = "$(if ($current) { "${current}: " })$($_.Exception.Message)"
    Write-Host "  [ERROR] $($run.Failure)" -ForegroundColor Red
    # In a second run the shell shows "already done": if the pending restart is not told now, it gets lost.
    if ($run.ShellChanged -and (Get-ServiceState).Running) { $run.NeedsRestart = $true }
  }
  Write-Host ''
  if ($run.Failure -and $run.Done.Count) { Write-Host "  Completed steps: $($run.Done.Keys -join ', ')" }
  Write-UndoList $run
  if ($run.NeedsRestart) {
    Write-Host '  The SSH service was not restarted, the new login shell may not be in effect. When no SSH connection is open, in PowerShell as administrator: Restart-Service sshd' -ForegroundColor Yellow
    Write-Host ''
  }
  if ($state -and -not $run.Failure) {
    foreach ($warning in $plan.Warnings) { Write-Host "  [note] $warning" -ForegroundColor Yellow }
    Write-Host ''
    Write-ToolNote $state.Tools
    Write-SenderNote $state
  }
  if ($run.Failure) {
    Write-Host '  Setup NOT COMPLETE (error above). It is safe to fix the error and run it again.' -ForegroundColor Red
    return 1
  }
  Write-Host '  Setup complete. You can close this window.' -ForegroundColor Green
  Write-Host ''
  0
}

exit (Invoke-Setup @{ PublicKey = $PublicKey; PublicKeyFile = $PublicKeyFile; Yes = [bool]$Yes; WhatIf = [bool]$WhatIf })
