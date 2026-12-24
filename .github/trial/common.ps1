# Shared parts of the setup trial. install.ps1 and accounts.ps1 load it after their own guard. ASCII only (Windows PowerShell 5.1).
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted') { Write-Host 'This trial changes system settings. It runs only on a GitHub-hosted machine.'; exit 97 }
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

$Root = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).ProviderPath
$Work = Join-Path $env:RUNNER_TEMP 'setup-trial'
$SshBin = "$env:WINDIR\System32\OpenSSH"
$PowerShellExe = "$env:WINDIR\System32\WindowsPowerShell\v1.0\powershell.exe"
$ShellKey = 'HKLM:\SOFTWARE\OpenSSH'
$SshData = Join-Path $env:ProgramData 'ssh'
$AdminKeys = Join-Path $SshData 'administrators_authorized_keys'
$SshHome = Join-Path $env:USERPROFILE '.ssh'
$RuleName = 'OpenSSH-Server-In-TCP'
$AdminsSid = 'S-1-5-32-544'
$SystemSid = 'S-1-5-18'
$InstallLimit = 420

# Texts of the two programs under test that a check relies on.
$Text = @{
  DryRun     = 'Dry run: nothing changed'
  Done       = 'already done'
  Complete   = 'Setup complete'
  # Prompts, as regular expressions: the last thing on the screen
  Approval   = '[(\[]y/N[)\]]\s*$'
  HostKey    = '\(yes/no[^)]*\)\?\s*$'
  Password   = 'password:\s*$'
}

New-Item -ItemType Directory -Force $Work | Out-Null
# The ssh that comes with Windows, not the one that comes with Git.
$env:PATH = "$SshBin;$env:PATH"
foreach ($name in 'SSH_ASKPASS', 'SSH_ASKPASS_REQUIRE', 'DISPLAY') { Remove-Item "Env:$name" -ErrorAction SilentlyContinue }

# ---------- Output ----------

$Secrets = New-Object Collections.Generic.List[string]
$Counts = [ordered]@{ 'PASS' = 0; 'FAIL' = 0; 'NOT RUN' = 0 }
$script:LeakedToOutput = $false

# Every line of the trial goes through here: a secret is noticed and never printed.
function Write-Line([string]$Line) {
  foreach ($secret in $Secrets) {
    if ($Line.Contains($secret)) { $script:LeakedToOutput = $true; $Line = $Line.Replace($secret, '***') }
  }
  Write-Host $Line
}
function Write-Fact([string]$Name, $Value) { Write-Line "FACT | $Name | $(@($Value) -join ' ; ')" }
function Write-Block([string]$Text) { foreach ($line in $Text.TrimEnd() -split "`r?`n") { if ($line.Trim()) { Write-Line "    $line" } } }

function Assert-That([bool]$Ok, [string]$Evidence) { if (-not $Ok) { throw $Evidence } }

# Body: returns the evidence, throws if the check fails. Blocked: the reason why the check cannot run.
function Invoke-Check([string]$Name, [string]$Blocked, [scriptblock]$Body) {
  $verdict = 'PASS'
  if ($Blocked) { $verdict = 'NOT RUN'; $evidence = $Blocked }
  else { try { $evidence = "$(& $Body | Select-Object -Last 1)" } catch { $verdict = 'FAIL'; $evidence = $_.Exception.Message } }
  $Counts[$verdict]++
  Write-Line "CHECK | $verdict | $Name | $($evidence -replace '\s*\r?\n\s*', ' / ')"
}

# Exit code of the trial: 1 if a check failed.
function Write-Summary([string]$Part) {
  Write-Line "SUMMARY | $Part | passed $($Counts['PASS']) | failed $($Counts['FAIL']) | not run $($Counts['NOT RUN'])"
  if ($Counts['FAIL']) { 1 } else { 0 }
}

# Random password. The mask line is the documented way to keep a value out of the job log.
function New-Secret {
  $bytes = New-Object byte[] 24
  [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
  $value = 'aA1' + ([Convert]::ToBase64String($bytes) -replace '[+/=]', 'x')
  Write-Host "::add-mask::$value"
  $Secrets.Add($value)
  $value
}

# ---------- Running programs ----------

Add-Type -Path (Join-Path $PSScriptRoot 'trial-tools.cs')

function ConvertTo-Argument([string]$Value) {
  if ($Value -and $Value -notmatch '[\s"]') { return $Value }
  '"' + ($Value -replace '(\\*)"', '$1$1\"' -replace '(\\+)$', '$1$1') + '"'
}
function Join-Argument([string[]]$Values) { ($Values | ForEach-Object { ConvertTo-Argument $_ }) -join ' ' }

function Invoke-Program([string]$File, [string[]]$Arguments, [int]$Limit = 60, [string]$Directory = $Work, [string[]]$Environment = @(), [switch]$Quiet) {
  $result = [Trial.Runner]::Run($File, (Join-Argument $Arguments), $Directory, $Limit, $Environment)
  if (-not $Quiet) { Write-Block $result.Text; Write-Line "    [exit $($result.Code)$(if ($result.TimedOut) { ', stopped at the time limit' }), $([int]$result.Seconds) s]" }
  $result
}

function Invoke-SetupRemote([string[]]$Arguments, [int]$Limit = 120) {
  Write-Line "--- setup-remote.ps1 $($Arguments -join ' ')"
  Invoke-Program $PowerShellExe (@('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', (Join-Path $Root 'setup-remote.ps1')) + $Arguments) $Limit $Root
}

# The lines of the plan ("name : now -> next" or "name : now (already done)").
function Get-PlanLine([string]$Output) {
  $isPlan = $false
  foreach ($line in $Output -split "`r?`n") {
    if ($line -match '^\s*Plan:\s*$') { $isPlan = $true; continue }
    if ($isPlan -and $line -match '^    \S.* : ') { $line.Trim(); continue }
    if ($isPlan) { break }
  }
}

# ---------- State of the machine ----------

function Get-ServerPackage { Get-WindowsCapability -Online | Where-Object Name -like 'OpenSSH.Server*' | Select-Object -First 1 }
function Get-SshdId { (Get-CimInstance Win32_Service -Filter "Name='sshd'").ProcessId }
function Test-SshdRunning { "$((Get-Service sshd -ErrorAction SilentlyContinue).Status)" -eq 'Running' }
function Get-LoginShell { if (Test-Path $ShellKey) { (Get-ItemProperty $ShellKey).DefaultShell } }

function Get-RuleFact {
  $rule = Get-NetFirewallRule -Name $RuleName -ErrorAction SilentlyContinue
  if (-not $rule) { return $null }
  $port = $rule | Get-NetFirewallPortFilter
  @{ Enabled = "$($rule.Enabled)"; Direction = "$($rule.Direction)"; Action = "$($rule.Action)"; Profile = "$($rule.Profile)"
    Address = @(($rule | Get-NetFirewallAddressFilter).RemoteAddress) -join ','; Port = "$($port.Protocol) $($port.LocalPort)" }
}
function Format-Rule($Rule) { if ($Rule) { "enabled=$($Rule.Enabled) $($Rule.Direction) $($Rule.Action) $($Rule.Port) from=$($Rule.Address) profile=$($Rule.Profile)" } else { 'none' } }

function Get-FileFact([string]$Folder) {
  if (-not (Test-Path -LiteralPath $Folder)) { return "folder $Folder missing" }
  foreach ($file in Get-ChildItem -LiteralPath $Folder -Recurse -Force -File) {
    $hash = try { (Get-FileHash -LiteralPath $file.FullName).Hash } catch { 'unreadable' }
    "file $($file.FullName) $hash $((Get-Acl -LiteralPath $file.FullName).Sddl)"
  }
}

# Everything the two programs may change, one line per item.
function Get-Footprint {
  $service = Get-Service sshd -ErrorAction SilentlyContinue
  "service $(if ($service) { "$($service.Status) $($service.StartType)" } else { 'missing' })"
  "program $(Test-Path "$SshBin\sshd.exe")"
  "shell $(Get-LoginShell)"
  $rules = Get-Item 'HKLM:\SYSTEM\CurrentControlSet\Services\SharedAccess\Parameters\FirewallPolicy\FirewallRules'
  foreach ($name in $rules.GetValueNames() | Sort-Object) {
    $value = "$($rules.GetValue($name))"
    if ("$name $value" -match 'ssh|LPort=22\|') { "rule $name $value" }
  }
  Get-FileFact $SshData
  Get-FileFact $SshHome
}

# Names of the items that differ, never their content.
function Compare-Footprint([string[]]$Before, [string[]]$After) {
  @(Compare-Object $Before $After | ForEach-Object { ($_.InputObject -split ' ')[0..1] -join ' ' } | Select-Object -Unique)
}
function Assert-Unchanged([string[]]$Before) {
  $changed = Compare-Footprint $Before @(Get-Footprint)
  Assert-That (-not $changed.Count) "changed: $($changed -join ', ')"
}

function Write-StartingState {
  $os = Get-CimInstance Win32_OperatingSystem
  Write-Fact 'system' "$($os.Caption) $($os.Version), image $env:ImageOS $env:ImageVersion"
  $policy = Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\System'
  Write-Fact 'user account control' "EnableLUA=$($policy.EnableLUA) ConsentPromptBehaviorAdmin=$($policy.ConsentPromptBehaviorAdmin)"
  Write-Fact 'network' (Get-NetConnectionProfile -ErrorAction SilentlyContinue | ForEach-Object { "$($_.NetworkCategory)" })
  Write-Fact 'firewall' (Get-NetFirewallProfile -PolicyStore ActiveStore | ForEach-Object { "$($_.Name)=$($_.Enabled)" })
  Write-Fact 'SSH server package' (Get-ServerPackage | ForEach-Object { "$($_.Name) $($_.State)" })
  $service = Get-Service sshd -ErrorAction SilentlyContinue
  Write-Fact 'SSH service' $(if ($service) { "$($service.Status), startup $($service.StartType)" } else { 'missing' })
  Write-Fact 'firewall rule' (Format-Rule (Get-RuleFact))
  Write-Fact 'login shell' $(if (Get-LoginShell) { Get-LoginShell } else { 'not set (cmd)' })
  Write-Fact 'ssh client' ((Get-Command ssh -CommandType Application | Select-Object -First 1).Source)
  Write-Fact 'ssh client version' ([Trial.Runner]::Run("$SshBin\ssh.exe", '-V', $Work, 10, @()).Text.Trim())
}

# The image has the Windows Update service switched off; an ordinary computer has not. Windows needs it to fetch the SSH server package.
# The trial switches it on, setup-remote.ps1 does not.
function Enable-WindowsUpdate {
  Write-Fact 'Windows Update service before the trial' "$((Get-Service wuauserv).StartType)"
  Set-Service wuauserv -StartupType Manual
  $policy = 'HKLM:\SOFTWARE\Policies\Microsoft\Windows\WindowsUpdate\AU'
  if (-not (Test-Path $policy)) { New-Item $policy -Force | Out-Null }
  Set-ItemProperty $policy -Name UseWUServer -Value 0
  Restart-Service wuauserv -Force
  Write-Fact 'Windows Update service, set by the trial' "$((Get-Service wuauserv).StartType)"
}

function Get-HostFingerprint {
  $line = [Trial.Runner]::Run("$SshBin\ssh-keygen.exe", (Join-Argument @('-l', '-f', (Join-Path $SshData 'ssh_host_ed25519_key.pub'))), $Work, 10, @()).Text
  if ($line -match 'SHA256:\S+') { $Matches[0] }
}

# administrators_authorized_keys: which keys, who owns the file, who has access.
function Get-AdminKeyFact {
  $lines = @(Get-Content -LiteralPath $AdminKeys | Where-Object { $_.Trim() })
  $acl = Get-Acl -LiteralPath $AdminKeys
  $sidType = [Security.Principal.SecurityIdentifier]
  $access = @($acl.GetAccessRules($true, $true, $sidType) | ForEach-Object { "$($_.IdentityReference.Value)=$($_.FileSystemRights)/$($_.AccessControlType)" } | Sort-Object)
  @{ Lines = $lines; Owner = $acl.GetOwner($sidType).Value; IsProtected = $acl.AreAccessRulesProtected; Access = $access }
}

# Exactly one line with this key, and only the two groups that sshd accepts for the shared file.
function Assert-AdminKey([string]$PublicKeyFile) {
  $fact = Get-AdminKeyFact
  $blob = (Get-Content -LiteralPath $PublicKeyFile -TotalCount 1).Split(' ')[1]
  $evidence = "lines=$($fact.Lines.Count) owner=$($fact.Owner) inheritance=$(if ($fact.IsProtected) { 'off' } else { 'on' }) access=$($fact.Access -join ', ')"
  Assert-That ($fact.Lines.Count -eq 1 -and $fact.Lines[0].StartsWith("ssh-ed25519 $blob")) "not exactly our key; $evidence"
  Assert-That ($fact.Owner -in $AdminsSid, $SystemSid) "owner; $evidence"
  Assert-That ($fact.IsProtected -and ($fact.Access -join ',') -eq "$SystemSid=FullControl/Allow,$AdminsSid=FullControl/Allow") "access; $evidence"
  $evidence
}
