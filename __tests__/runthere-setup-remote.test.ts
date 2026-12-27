import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import * as runthere from '../runthere.cjs'
import { CLEAN_ENV, IS_WINDOWS } from './helpers/runthere-test-helpers'

/**
 * setup-remote.ps1: the script that sets up the remote machine. Its body NEVER runs here: the file is parsed, only the function
 * definitions are loaded,
 * and every command that changes the system is replaced by a stand-in that keeps the state in memory. If a command without a
 * stand-in is found, no scenario runs.
 * All scenarios run in one PowerShell process; real files are written only in a temporary folder.
 */
const SCRIPT = path.join(__dirname, '..', 'setup-remote.ps1')
const BLOB = `AAAAC3NzaC1lZDI1NTE5AAAAI${'B'.repeat(43)}`
const KEY = `ssh-ed25519 ${BLOB} sample-pc`
const OTHER_KEY = `ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI${'C'.repeat(43)} other`
const STRICT_ACL = 'O:BAG:BAD:PAI(A;;FA;;;SY)(A;;FA;;;BA)'
const FOREIGN_OWNER = 'S-1-5-21-1-2-3-1001'
const RUN_LIMIT_MS = 120_000
/** The command line limit is 8191; ssh and powershell options stand before it. */
const MAX_ENCODED_LENGTH = 7000

/**
 * Public key text → the line the three writers (setup-remote.ps1, runthere.cjs --setup) write; null: both reject
 * it.
 */
const BARE = `ssh-ed25519 ${BLOB}`
const KEY_LINES: Array<[text: string, line: string | null]> = [
  [KEY, KEY],
  [BARE, BARE],
  [`\uFEFF ${BARE} \t bob@pc \r\n`, `${BARE} bob@pc`],
  [`ssh-ed25519\t${BLOB}  Bob Smith (home)`, `${BARE} Bob-Smith-home-`],
  [`${BARE} a'; Remove-Item x; '\u015F`, `${BARE} a-Remove-Item-x-`],
  // letters that a case-insensitive comparison can count as a-z: dotted capital I, dotless i, Kelvin sign
  [`${BARE} \u0130z\u0131m\u212Ax`, `${BARE} -z-m-x`],
  [`${BARE} \u6F22\u5B57 \uD83D\uDE00`, `${BARE} -`],
  [`${BARE} "%PATH%" $env:X`, `${BARE} -PATH-env-X`],
  [`${BARE} pc\u00A0\u2028`, `${BARE} pc`],
  [`${BARE} pc\u0085`, `${BARE} pc-`],
  [`${BARE} ${'x'.repeat(65)}`, `${BARE} ${'x'.repeat(64)}`],
  [`${BARE} ${'\u00FC '.repeat(300)}last`, `${BARE} -last`],
  [`${BARE} ${'ab '.repeat(300)}`, `${BARE} ${'ab-'.repeat(22).slice(0, 64)}`],
  [`${BARE} a\tb`, null],
  [`${KEY}\n${OTHER_KEY}`, null],
  [`${KEY}\rnew`, null],
  [`command="calc" ${KEY}`, null],
  [`${BARE}B`, null],
  [BARE.slice(0, -1), null],
  [`ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI${'z'.repeat(43)}`, null],
  [KEY.replace('ssh-ed25519', 'SSH-ED25519'), null],
  ['ssh-rsa AAAAB3Nza x', null],
  ['', null],
]

describe('setup-remote files (pure)', () => {
  it('the script is pure ASCII: PowerShell 5.1 reads it correctly even without a BOM', () => {
    expect(fs.readFileSync(SCRIPT).every((byte) => byte < 0x80)).toBe(true)
  })

  it('one rule for the key line: setup-remote.ps1 and --setup produce the same line from the same input', () => {
    for (const [text, line] of KEY_LINES) expect([text, runthere.parsePublicKey(text)?.line ?? null]).toEqual([text, line])
  })
})

/** Loader, check and fake system. The scenarios are appended to this; the result is written to a file as JSON. */
const HARNESS = String.raw`
param([string]$Script, [string]$Work, [string]$Out)
$ErrorActionPreference = 'Stop'
$tokens = $null; $errors = $null
$ast = [Management.Automation.Language.Parser]::ParseFile($Script, [ref]$tokens, [ref]$errors)
if ($errors.Count) { throw "parse: $($errors[0].Message)" }

$readOnly = 'Get-Command', 'Get-Content', 'Get-Item', 'Get-Process', 'Join-Path', 'New-Object', 'Out-Null', 'Resolve-Path', 'Select-Object', 'Sort-Object', 'Split-Path',
  'ForEach-Object', 'Where-Object', 'ConvertTo-Json'
$faked = 'Get-WindowsCapability', 'Add-WindowsCapability', 'Get-Service', 'Set-Service', 'Start-Service', 'Restart-Service', 'Get-NetFirewallRule', 'New-NetFirewallRule',
  'Set-NetFirewallRule', 'Get-NetFirewallProfile', 'Get-NetFirewallAddressFilter', 'Get-NetFirewallPortFilter', 'Get-NetFirewallApplicationFilter', 'Get-NetTCPConnection', 'Get-NetRoute',
  'Get-NetIPAddress', 'Get-NetConnectionProfile', 'Get-CimInstance', 'Invoke-CimMethod', 'Get-LocalGroupMember', 'Get-Acl', 'icacls', 'nvidia-smi', 'Test-Path', 'New-Item',
  'New-ItemProperty', 'Get-ItemProperty', 'Add-Content', 'Invoke-RestMethod', 'Read-Host', 'Write-Host', 'Start-Sleep'
$methods = '[Environment]', '[IO.File]::ReadAllBytes', '[IO.File]::ReadAllText', '[Security.Principal.WindowsIdentity]::GetCurrent', '[regex]::Escape', '[Convert]::FromBase64String',
  '[Convert]::ToBase64String', '[Security.Cryptography.SHA256]::Create', '[array]::Reverse', '[math]::Round', '[Text.Encoding]::UTF8.GetBytes'
$objectMethods = 'Add', 'ComputeHash', 'GetBytes', 'IsInRole', 'Replace', 'Split', 'StartsWith', 'ToString', 'Translate', 'Trim', 'TrimEnd', 'TrimStart'
$objectTypes = 'Collections.Generic.List[string]', 'Security.AccessControl.RawSecurityDescriptor', 'Security.Principal.SecurityIdentifier'
$listed = 'Id', 'ifIndex', 'IPAddress', 'Name'
# Assignment: plain variable(s), a field of the $out and $run tables, a row of the three known tables. Assigning to a field of
# another object may change the system.
$assignable = '^\$\w+(, \$\w+)*$|^\$(out|run)\.\w+$|^\$(opens|covers|run\.Done)\['

# Every command in the file must be a function of the script itself, read-only, or faked; there is no call whose name cannot be
# read.
# The ways of writing without a command are closed too: file redirection, a method or object type that is not listed (COM included),
# assignment to an object field.
function Find-Unsafe($Tree) {
  $own = @($Tree.FindAll({ $args[0] -is [Management.Automation.Language.FunctionDefinitionAst] }, $true) | ForEach-Object Name)
  foreach ($call in $Tree.FindAll({ $args[0] -is [Management.Automation.Language.CommandAst] }, $true)) {
    $name = $call.GetCommandName()
    if (-not $name) { "unnamed: $($call.Extent.Text)" }
    elseif ($name -notin $own -and $name -notin $readOnly -and $name -notin $faked) { "command: $name" }
    $rest = @($call.CommandElements | Select-Object -Skip 1)
    if ($name -eq 'New-Object' -and "$($rest[0].Extent.Text)" -notin $objectTypes) { "object: $($call.Extent.Text)" }
    if ($name -eq 'ForEach-Object') {
      foreach ($item in $rest) { if ($item -isnot [Management.Automation.Language.ScriptBlockExpressionAst] -and $item.Extent.Text -notin $listed) { "member: $($call.Extent.Text)" } }
    }
  }
  foreach ($to in $Tree.FindAll({ $args[0] -is [Management.Automation.Language.FileRedirectionAst] }, $true)) { "redirection: $($to.Extent.Text)" }
  foreach ($set in $Tree.FindAll({ $args[0] -is [Management.Automation.Language.AssignmentStatementAst] }, $true)) {
    if ($set.Left.Extent.Text -notmatch $assignable) { "assignment: $($set.Left.Extent.Text)" }
  }
  foreach ($call in $Tree.FindAll({ $args[0] -is [Management.Automation.Language.InvokeMemberExpressionAst] }, $true)) {
    if (-not $call.Static) { if ($call.Member.Extent.Text -notin $objectMethods) { "method: $($call.Extent.Text)" }; continue }
    $text = "$($call.Expression.Extent.Text)::$($call.Member.Extent.Text)"
    if ($text -notin $methods) { "method: $text" }
  }
}
$result = [ordered]@{ unsafe = @(Find-Unsafe $ast) }
function Find-UnsafeText([string]$Text) { Find-Unsafe ([Management.Automation.Language.Parser]::ParseInput($Text, [ref]$tokens, [ref]$errors)) }
$probes = 'Stop-Computer', "[IO.File]::Delete('x')", "& ('ici' + 'cacls') x", 'icacls.exe x', "'x' > a.txt", "'x' >> a.txt", 'Get-Item x | ForEach-Object Delete', 'Get-Item x | ForEach-Object -MemberName Delete',
  '(Get-Item x).Delete()', '(Get-Process sshd).Kill()', '(Get-Item x).$name()', '(New-Object -ComObject WScript.Shell).Run(1)', "New-Object IO.StreamWriter 'x'", '$x.Attributes = 1', '$env:PATH = 1'
$result.missed = @($probes | Where-Object { -not @(Find-UnsafeText $_).Count })
$result.harmless = @(Find-UnsafeText 'Get-Item x; $out.Count = 1; $a, $b = 1, 2; @(1) | ForEach-Object { "$_".Trim() } | ForEach-Object Name; nvidia-smi 2>&1')
function Save-Result { [IO.File]::WriteAllText($Out, ($result | ConvertTo-Json -Depth 8), (New-Object Text.UTF8Encoding $false)) }
if ($result.unsafe.Count) { Save-Result; exit 0 }

foreach ($fn in $ast.FindAll({ $args[0] -is [Management.Automation.Language.FunctionDefinitionAst] }, $false)) { . ([scriptblock]::Create($fn.Extent.Text)) }

# ---------- Fake system ----------
$OLD_ACL = 'O:BAG:BAD:AI(A;ID;FA;;;SY)(A;ID;FA;;;BA)(A;ID;0x1200a9;;;BU)'
$GOOD_ACL = '${STRICT_ACL}'
$SSH_KEY = 'HKLM:\SOFTWARE\OpenSSH'
$REAL_SHELL = "$env:WINDIR\System32\WindowsPowerShell\v1.0\powershell.exe"
$KEY = '${KEY}'
$OWNER = [regex]'^O:.*?(?=G:)'
function Add-Log([string]$text) { $sim.Log.Add($text) }
# The saved undo list is checked by its content; the log stays the list of changes to the system.
function Add-FileLog([string]$p, [string]$text) { if ((Split-Path $p -Leaf) -notlike 'runthere-undo-*.txt') { Add-Log $text } }
function Assert-Temp([string]$p) { if (-not [IO.Path]::GetFullPath($p).StartsWith($Work, 'OrdinalIgnoreCase')) { throw "WRITE OUTSIDE THE TEMPORARY FOLDER: $p" } }
function New-NotFound { New-Object Management.Automation.ErrorRecord (New-Object Exception 'not found'), 'not found', 'ObjectNotFound', $null }

function Get-WindowsCapability([switch]$Online) { Add-Log 'Get-WindowsCapability'; [pscustomobject]@{ Name = 'OpenSSH.Client~~~~0.0.1.0'; State = 'Installed' }; [pscustomobject]@{ Name = 'OpenSSH.Server~~~~0.0.1.0'; State = 'NotPresent' } }
function Add-WindowsCapability([switch]$Online, [string]$Name) {
  Add-Log "Add-WindowsCapability $Name"
  if ($sim.InstallFails) { throw 'source not found' }
  if ($sim.ServiceMissing) { return }
  if ($sim.Plant) { . $sim.Plant }
  $sim.Service = @{ Status = 'Stopped'; StartType = 'Manual' }
  $sim.Rule = @{ Address = @('Any'); Profile = 'Private'; Enabled = 'True'; Action = 'Allow'; Direction = 'Inbound'; Protocol = 'TCP'; Port = $sim.PackagePort }
}
function Remove-WindowsCapability([switch]$Online, [string]$Name) { $sim.Service = $null }
function Get-Service([string]$Name, $ErrorAction) { if ($sim.Service) { [pscustomobject]$sim.Service } }
function Set-Service([string]$Name, [string]$StartupType) { Add-Log "Set-Service $StartupType"; $sim.Service.StartType = $StartupType }
function Start-Service([string]$Name) { Add-Log "Start-Service address=$($sim.Rule.Address -join ',')"; if ($sim.StartFails) { throw 'the service could not be started' }; if (-not $sim.StartDeaf) { $sim.Service.Status = 'Running' } }
function Stop-Service([string]$Name) { $sim.Service.Status = 'Stopped' }
function Restart-Service([string]$Name) { Add-Log 'Restart-Service'; if ($sim.RestartStops) { $sim.Service.Status = 'Stopped' } }
function Get-NetFirewallRule([string]$Name, $PolicyStore, $Direction, $Enabled, $Action, $ErrorAction) {
  if ($sim.Denied) { throw 'Access denied.' }
  if (-not $Name) {
    # Owner and PackageFamilyName exist only if the scenario sets them: on an older Windows the field is not there at all
    return @(foreach ($other in $sim.Others) {
      $shown = @{ Name = $other.Id; InstanceID = $other.Id; DisplayName = $other.Title }
      foreach ($field in 'Owner', 'PackageFamilyName') { if ($other.ContainsKey($field)) { $shown[$field] = $other[$field] } }
      [pscustomobject]$shown
    })
  }
  if (-not $sim.Rule) { throw (New-NotFound) }
  # Windows writes the networks in its own order
  $names = 'Any', 'Domain', 'Private', 'Public' | Where-Object { $sim.Rule.Profile.Split(',') -contains $_ }
  [pscustomobject]@{ Enabled = $sim.Rule.Enabled; Profile = $names -join ', '; Action = $sim.Rule.Action; Direction = $sim.Rule.Direction }
}
function Get-NetFirewallProfile($PolicyStore, $ErrorAction) {
  if ($sim.ProfilesFail) { throw 'unreadable' }
  foreach ($name in 'Domain', 'Private', 'Public') { [pscustomobject]@{ Name = $name; Enabled = "$($sim.FirewallOff -notcontains $name)" } }
}
function Get-NetFirewallAddressFilter($AssociatedNetFirewallRule, $ErrorAction) { [pscustomobject]@{ RemoteAddress = $sim.Rule.Address } }
function Get-NetFirewallPortFilter($AssociatedNetFirewallRule, $PolicyStore, $ErrorAction) { if ($AssociatedNetFirewallRule) { return [pscustomobject]@{ Protocol = $sim.Rule.Protocol; LocalPort = $sim.Rule.Port } }; if ($sim.Denied) { throw 'Access denied.' }; $sim.Others | ForEach-Object { [pscustomobject]@{ InstanceID = $_.Id; Protocol = 'TCP'; LocalPort = $_.Port } } }
function Get-NetFirewallApplicationFilter($PolicyStore, $ErrorAction) { $sim.Others | ForEach-Object { [pscustomobject]@{ InstanceID = $_.Id; Program = $_.Program; Package = $_.Package } } }
function New-NetFirewallRule($Name, $DisplayName, $Enabled, $Direction, $Protocol, $LocalPort, $Action, $Profile, $RemoteAddress) {
  Add-Log "New-NetFirewallRule $Direction $Protocol $LocalPort $Profile $RemoteAddress"
  $sim.Rule = @{ Address = @($RemoteAddress); Profile = $Profile; Enabled = $Enabled; Action = $Action; Direction = $Direction; Protocol = $Protocol; Port = "$LocalPort" }
}
function Set-NetFirewallRule([string]$Name, [string]$Enabled, [string[]]$Profile, [string[]]$RemoteAddress) {
  Add-Log "Set-NetFirewallRule $Enabled $($Profile -join ',') $($RemoteAddress -join ',')"
  $sim.Rule.Enabled = $Enabled
  if ($Profile -and -not $sim.ProfileDeaf) { $sim.Rule.Profile = $Profile -join ',' }
  if ($RemoteAddress -and -not $sim.PolicyWins) { $sim.Rule.Address = $RemoteAddress }
}
function Remove-NetFirewallRule([string]$Name) { $sim.Rule = $null }
function Get-NetTCPConnection($ErrorAction) {
  $sim.Counted++
  if ($sim.Connections -lt 0) { throw 'unreadable' }
  $count = if ($sim.Counted -gt 1 -and $sim.LateConnection) { 1 } else { $sim.Connections }
  for ($i = 0; $i -lt $count; $i++) { [pscustomobject]@{ State = 'Established'; LocalPort = 22; OwningProcess = 0 } }
  [pscustomobject]@{ State = 'Listen'; LocalPort = 22; OwningProcess = 0 }
  [pscustomobject]@{ State = 'Established'; LocalPort = 50001; OwningProcess = 0 }
}
function Get-NetRoute($DestinationPrefix, $ErrorAction) { [pscustomobject]@{ ifIndex = 7; RouteMetric = 0; InterfaceMetric = 60 }; [pscustomobject]@{ ifIndex = 5; RouteMetric = 0; InterfaceMetric = 25 } }
function Get-NetIPAddress($AddressFamily, $ErrorAction) {
  foreach ($row in @(@('198.51.100.1', 30, 'Preferred'), @('192.0.2.9', 7, 'Preferred'), @('192.0.2.5', 5, 'Preferred'), @('169.254.3.3', 5, 'Tentative'), @('127.0.0.1', 1, 'Preferred'))) {
    [pscustomobject]@{ IPAddress = $row[0]; InterfaceIndex = $row[1]; AddressState = $row[2] }
  }
}
function Get-NetConnectionProfile($ErrorAction) { [pscustomobject]@{ InterfaceIndex = 5; InterfaceAlias = 'Lan'; NetworkCategory = $sim.Network }; [pscustomobject]@{ InterfaceIndex = 30; InterfaceAlias = 'Virtual'; NetworkCategory = 'Public' } }
function Get-CimInstance($ClassName, $Filter) { if ($ClassName -eq 'Win32_Process') { if ($sim.CimFails) { throw 'WMI broken' }; if ($sim.NoDesktop) { return }; return [pscustomobject]@{ CreationDate = 1 } }; [pscustomobject]@{ Name = 'fake'; NumberOfCores = 4; NumberOfLogicalProcessors = 8; TotalVisibleMemorySize = 1; FreeSpace = 1 } }
function Invoke-CimMethod($InputObject, $MethodName) { [pscustomobject]@{ Sid = $sim.DesktopSid } }
function Get-LocalGroupMember($SID, $ErrorAction) { if ($sim.GroupFails) { throw 'unreadable' }; [pscustomobject]@{ SID = 'S-1-5-21-1-2-3-500' } }
function Get-Acl($LiteralPath, $ErrorAction) {
  if ($sim.AclDenied) { throw 'Access denied.' }
  if ($sim.Acl -like '*NO_ACCESS_CONTROL') { return [pscustomobject]@{ Sddl = $sim.Acl } }
  $acl = New-Object Security.AccessControl.FileSecurity
  $acl.SetSecurityDescriptorSddlForm($sim.Acl)
  $acl
}
# The FileSecurity type of .NET cannot hold an empty permission list (NULL DACL): then only the text is returned
function Set-Acl($LiteralPath, $AclObject) { $sim.Acl = $AclObject.Sddl }
function icacls {
  Assert-Temp $args[0]
  Add-Log "icacls $((Split-Path $args[0] -Leaf)) $(@($args | Select-Object -Skip 1) -join ' ') size=$(if (Microsoft.PowerShell.Management\Test-Path $args[0] -PathType Leaf) { (Get-Item $args[0]).Length })"
  $global:LASTEXITCODE = $sim.IcaclsCode
  if ($args[0] -notlike '*\administrators_authorized_keys') { return }
  $keep = $OWNER.Match($sim.Acl).Value
  if ($args -contains '/setowner') { $sim.Acl = $OWNER.Replace($sim.Acl, "O:$($args[-1].TrimStart('*').Replace('S-1-5-32-544', 'BA'))") }
  if ($args -contains '/inheritance:r') { $sim.Acl = $OWNER.Replace($GOOD_ACL, $keep) + $(if ($sim.Stranger) { '(A;;FA;;;WD)' }) }
  if ($args -contains '/remove') { $sim.Acl = $OWNER.Replace($GOOD_ACL, $keep) }
}
function nvidia-smi { }
function Test-Path { param($Path, $LiteralPath)
  $p = "$Path$LiteralPath"
  if ($p -like 'HKLM:*') { return $sim.Registry.ContainsKey($p) }
  Microsoft.PowerShell.Management\Test-Path -LiteralPath $p
}
function New-Item { param($Path, $ItemType, [switch]$Force)
  if ($Path -like 'HKLM:*') { Add-Log "New-Item $Path force=$Force"; $sim.Registry[$Path] = @{}; return }
  Assert-Temp $Path; Add-FileLog $Path "New-Item $ItemType"
  Microsoft.PowerShell.Management\New-Item -Path $Path -ItemType $ItemType
}
function New-ItemProperty { param($Path, $Name, $PropertyType, $Value, [switch]$Force) Add-Log "New-ItemProperty $Name"; if (-not $sim.RegistryDeaf) { $sim.Registry[$Path][$Name] = $Value } }
function Set-ItemProperty { param($Path, $Name, $Value) $sim.Registry[$Path][$Name] = $Value }
function Remove-ItemProperty { param($Path, $Name) $sim.Registry[$Path].Remove($Name) }
function Get-ItemProperty { param($Path) if ($Path -like '*ProfileList*') { return [pscustomobject]@{ ProfileImagePath = "$Work\other-home" } }; [pscustomobject]$sim.Registry[$Path] }
function Add-Content { param($LiteralPath, $Value, $Encoding) Assert-Temp $LiteralPath; Add-FileLog $LiteralPath 'Add-Content'; Microsoft.PowerShell.Management\Add-Content -LiteralPath $LiteralPath -Value $Value -Encoding $Encoding }
function Set-Content { param($LiteralPath, $Value) Assert-Temp $LiteralPath; Microsoft.PowerShell.Management\Set-Content -LiteralPath $LiteralPath -Value $Value }
function Remove-Item { param($LiteralPath) Assert-Temp $LiteralPath; Microsoft.PowerShell.Management\Remove-Item -LiteralPath $LiteralPath }
function Invoke-RestMethod { param($Uri, $Method, $ContentType, $Body) Add-Log "Invoke-RestMethod $Uri"; $sim.Report = [Text.Encoding]::UTF8.GetString($Body) }
function Read-Host { throw 'no question expected' }
function Write-Host { param($Object, $ForegroundColor) $sim.Screen.Add("$Object") }
function Start-Sleep { }
# The commands used by the undo lines must be fakes too: the scenarios run those lines.
$undoFaked = 'Remove-WindowsCapability', 'Remove-NetFirewallRule', 'Set-ItemProperty', 'Remove-ItemProperty', 'Stop-Service', 'Set-Acl', 'Set-Content', 'Remove-Item'
foreach ($name in $faked + $undoFaked) { if ((Get-Command $name).CommandType -ne 'Function') { throw "no fake for: $name" } }

# These parts of the script return what the scenario says; the real Get-TargetAccount and Read-Approval are tested separately.
$realAccount = [scriptblock]::Create((Get-Command Get-TargetAccount).Definition)
$realApproval = [scriptblock]::Create((Get-Command Read-Approval).Definition)
$realTool = [scriptblock]::Create((Get-Command Find-Tool).Definition)
function Test-Administrator { $sim.Admin }
function Get-TargetAccount { $sim.Account }
function Read-Approval { if ($sim.Answer) { return $sim.Answer }; & $realApproval }
function Find-Tool([string]$Command) { if ($sim.Missing -contains $Command) { 'not found' } else { 'present' } }

$script:caseNo = 0
function Join-Table([hashtable]$Base, [hashtable]$Over) { foreach ($name in $Over.Keys) { $Base[$name] = $Over[$name] }; $Base }
# A new fake computer: by default, Windows on which an SSH server was never installed.
function New-Machine([hashtable]$Set = @{}) {
  $script:caseNo++
  $root = Join-Path $Work "d$($script:caseNo)"
  foreach ($dir in 'pd', 'home') { [IO.Directory]::CreateDirectory("$root\$dir") | Out-Null }
  $env:ProgramData = "$root\pd"
  $script:sim = @{
    Service = $null; Rule = $null; Others = @(); Registry = @{}; Connections = 0; Counted = 0; Network = 'Private'; Admin = $true; Acl = $OLD_ACL; IcaclsCode = 0; Missing = @(); PackagePort = '22'
    Account = @{ Sid = 'S-1-5-21-1-2-3-1001'; Full = 'PC\sample'; Name = 'sample'; Home = "$root\home"; IsAdmin = $true; Elevated = '' }
    Log = New-Object Collections.Generic.List[string]; Screen = New-Object Collections.Generic.List[string]
  }
  foreach ($name in $Set.Keys) { $sim[$name] = $Set[$name] }
}
# A running sshd that was installed earlier; shell cmd, rule wide.
function New-RunningMachine([hashtable]$Set = @{}) {
  New-Machine (Join-Table @{ Service = @{ Status = 'Running'; StartType = 'Automatic' }; Registry = @{ $SSH_KEY = @{ Other = 'kept' } }
    Rule = @{ Address = @('Any'); Profile = 'Any'; Enabled = 'True'; Action = 'Allow'; Direction = 'Inbound'; Protocol = 'TCP'; Port = '22' } } $Set)
}
function Get-AdminFile { "$env:ProgramData\ssh\administrators_authorized_keys" }
function Write-AdminFile([string]$text, $encoding = [Text.Encoding]::ASCII) {
  [IO.Directory]::CreateDirectory("$env:ProgramData\ssh") | Out-Null
  [IO.File]::WriteAllText((Get-AdminFile), $text, $encoding)
}
function Read-Raw([string]$file) { if ([IO.File]::Exists($file)) { [IO.File]::ReadAllText($file) } else { $null } }
function Get-Snapshot { @{ Service = $sim.Service; Rule = @($sim.Rule.Keys | Sort-Object | ForEach-Object { "$_=$($sim.Rule[$_] -join ',')" }); Registry = $sim.Registry; Acl = $sim.Acl; File = Read-Raw (Get-AdminFile) } | ConvertTo-Json -Depth 5 -Compress }
function Invoke-Run([hashtable]$Options = @{}) {
  $sim.Log.Clear(); $sim.Screen.Clear(); $sim.Counted = 0
  $before = Get-Snapshot
  $code = @(Invoke-Setup (Join-Table @{ PublicKey = ''; PublicKeyFile = ''; Yes = $true; WhatIf = $false } $Options))
  @{ code = $code; log = @($sim.Log); screen = $sim.Screen -join "${'`'}n"; unchanged = $before -eq (Get-Snapshot); service = $sim.Service; rule = $sim.Rule; registry = $sim.Registry[$SSH_KEY]
    file = Read-Raw (Get-AdminFile); acl = $sim.Acl; report = $sim.Report }
}
# Runs the printed undo lines unchanged.
function Invoke-Undo { foreach ($line in $sim.Screen | Where-Object { $_ -match '^    (\$acl|icacls |if \(|(Remove|Set|Stop)-)' }) { . ([scriptblock]::Create($line.Trim())) } }
# The saved undo lists of this fake computer: one table per file.
function Get-UndoFile {
  if (-not [IO.Directory]::Exists("$env:ProgramData\ssh")) { return }
  foreach ($file in [IO.Directory]::GetFiles("$env:ProgramData\ssh", 'runthere-undo-*.txt')) { @{ path = $file; lines = @(Get-Content -LiteralPath $file | ForEach-Object { "$_" }) } }
}
function Get-Fault([scriptblock]$Action) { try { & $Action | Out-Null; '' } catch { $_.Exception.Message } }
`

const CASES = String.raw`
New-Machine; $first = Get-Snapshot
$result.fresh = Invoke-Run @{ PublicKey = $KEY }
$result.freshAgain = Invoke-Run @{ PublicKey = $KEY }
New-Machine; $before = Get-Snapshot; $null = Invoke-Run; Invoke-Undo; $sim.Registry.Remove($SSH_KEY); $result.freshUndone = $before -eq (Get-Snapshot)
# the saved list: the same lines as on the screen, running them from the file restores the earlier state, a run without changes saves nothing
New-Machine @{ Acl = $GOOD_ACL }; Write-AdminFile "${OTHER_KEY}${'`'}r${'`'}n"; $before = Get-Snapshot; $result.saved = Invoke-Run @{ PublicKey = $KEY }; $null = Invoke-Run @{ PublicKey = $KEY }; $result.savedFiles = @(Get-UndoFile)
foreach ($line in $result.savedFiles[0].lines) { . ([scriptblock]::Create($line)) }; $sim.Registry.Remove($SSH_KEY); $result.savedUndone = $before -eq (Get-Snapshot)
# a file with the same name is left alone (one for every second in which the run can reach that point)
New-Machine; [IO.Directory]::CreateDirectory("$env:ProgramData\ssh") | Out-Null
$now = [DateTime]::Now; foreach ($second in 0..300) { [IO.File]::WriteAllText("$env:ProgramData\ssh\runthere-undo-$($now.AddSeconds($second).ToString('yyyyMMdd-HHmmss')).txt", 'mine') }
$result.taken = Invoke-Run; $result.takenKept = @(Get-UndoFile | Where-Object { "$($_.lines)" -cne 'mine' }).Count -eq 0
# the key file of a standard account whose name is not ASCII
New-Machine; $sim.Account.IsAdmin = $false; $sim.Account.Home = "$env:ProgramData\h$([char]0xFC)$([char]0x15F)"
foreach ($dir in "$env:ProgramData\ssh", $sim.Account.Home) { [IO.Directory]::CreateDirectory($dir) | Out-Null }
$result.savedForeign = Invoke-Run @{ PublicKey = $KEY }; $result.savedForeignLines = @(Get-UndoFile)[0].lines
New-Machine; $result.freshWhatIf = Invoke-Run @{ PublicKey = $KEY; WhatIf = $true }
New-RunningMachine @{ Admin = $false; Denied = $true }; $result.whatIfDenied = Invoke-Run @{ WhatIf = $true }
New-Machine @{ Admin = $false }; $result.notAdmin = Invoke-Run
New-Machine; $result.noAnswer = Invoke-Run @{ Yes = $false }
New-Machine @{ Answer = 'no' }; $result.refused = Invoke-Run @{ Yes = $false }
New-Machine @{ Answer = 'yes' }; $result.approved = Invoke-Run @{ Yes = $false }
New-Machine @{ InstallFails = $true }; $result.installFails = Invoke-Run

New-RunningMachine; $before = Get-Snapshot; $result.running = Invoke-Run; Invoke-Undo; $result.runningUndone = $before -eq (Get-Snapshot)
New-RunningMachine @{ Connections = 2 }; $result.connected = Invoke-Run
New-RunningMachine @{ Connections = -1 }; $result.uncounted = Invoke-Run
New-RunningMachine @{ LateConnection = $true }; $result.lateConnection = Invoke-Run
New-RunningMachine @{ RegistryDeaf = $true }; $result.shellDeaf = Invoke-Run
New-RunningMachine @{ PolicyWins = $true }; $result.policyWins = Invoke-Run
New-RunningMachine @{ ProfileDeaf = $true }; $sim.Network = 'Public'; $sim.Rule.Profile = 'Private'; $result.profileDeaf = Invoke-Run
New-RunningMachine @{ RestartStops = $true }; $result.restartStops = Invoke-Run
New-Machine @{ StartDeaf = $true }; $result.startDeaf = Invoke-Run
New-Machine @{ StartFails = $true }; $result.startFails = Invoke-Run
New-Machine @{ ServiceMissing = $true }; $result.serviceMissing = Invoke-Run
New-RunningMachine; Write-AdminFile 'x' ([Text.Encoding]::Unicode); $sim.Acl = $GOOD_ACL; $result.shellThenFault = Invoke-Run @{ PublicKey = $KEY }
New-RunningMachine @{ Registry = @{ $SSH_KEY = @{ DefaultShell = 'C:\Windows\System32\cmd.exe' } } }; $before = Get-Snapshot; $result.cmdShell = Invoke-Run; Invoke-Undo; $result.cmdShellUndone = $before -eq (Get-Snapshot)

$ready = @{ $SSH_KEY = @{ DefaultShell = $REAL_SHELL } }
function New-RuleMachine($Address, $Profile = 'Private', $Enabled = 'True', $Action = 'Allow', $Network = 'Private') {
  New-RunningMachine
  $sim.Registry = $ready; $sim.Network = $Network
  $sim.Rule = @{ Address = @($Address); Profile = $Profile; Enabled = $Enabled; Action = $Action; Direction = 'Inbound'; Protocol = 'TCP'; Port = '22' }
}
New-RuleMachine 'LocalSubnet' 'Any'; $result.ruleLocal = Invoke-Run
New-RuleMachine '192.0.2.4'; $result.ruleNarrow = Invoke-Run
New-RuleMachine '192.0.2.4' 'Private' 'True' 'Allow' 'Public'; $result.ruleNarrowPublic = Invoke-Run
New-RuleMachine 'LocalSubnet' 'Private' 'False'; $result.ruleDisabled = Invoke-Run
New-RuleMachine 'Any' 'Any' 'True' 'Block'; $sim.Registry = @{}; $result.ruleBlocked = Invoke-Run
New-RuleMachine 'Any' 'Any' 'True' 'Block'; $result.ruleBlockedWhatIf = Invoke-Run @{ WhatIf = $true }
$result.closed = @(foreach ($address in '10.0.0.0/255.0.0.0', '192.0.2.4', @('LocalSubnet', '10.0.0.0/8'), 'Any') { New-RuleMachine $address 'Private' 'False'; $sim.Registry = @{}; Invoke-Run })
New-Machine @{ Network = 'Public' }; $result.publicNetwork = Invoke-Run
New-RuleMachine 'Any'; $sim.Connections = 1; $before = Get-Snapshot; $result.rulePrivate = Invoke-Run; Invoke-Undo; $result.rulePrivateUndone = $before -eq (Get-Snapshot)
New-RuleMachine 'Any' 'Private' 'True' 'Allow' 'DomainAuthenticated'; $result.ruleDomainNetwork = Invoke-Run
New-RuleMachine 'Any' 'Domain,Private,Public'; $result.ruleAllProfiles = Invoke-Run
New-RuleMachine 'LocalSubnet'; $sim.Connections = 1; $result.ruleLocalConnected = Invoke-Run
New-RuleMachine 'Any'; $sim.Rule = $null; $before = Get-Snapshot; $result.ruleCreated = Invoke-Run; Invoke-Undo; $result.ruleCreatedUndone = $before -eq (Get-Snapshot)
New-RuleMachine 'Any'; $sim.Denied = $true; $result.ruleDenied = Invoke-Run
$result.foreign = @(foreach ($change in @{ Port = '2222' }, @{ Port = @('22', '2222') }, @{ Direction = 'Outbound' }, @{ Protocol = 'UDP' }) {
  New-RuleMachine 'LocalSubnet'; foreach ($name in $change.Keys) { $sim.Rule[$name] = $change[$name] }; $sim.Registry = @{}; Invoke-Run
})
New-RuleMachine 'LocalSubnet'; $sim.Rule.Port = '2222'; $result.foreignWhatIf = Invoke-Run @{ WhatIf = $true }
New-Machine @{ PackagePort = '2222' }; $result.foreignPackage = Invoke-Run
New-RuleMachine 'LocalSubnet'; $sim.FirewallOff = @('Private', 'Public'); $result.firewallOff = Invoke-Run
New-RuleMachine 'LocalSubnet'; $sim.ProfilesFail = $true; $result.firewallUnknown = Invoke-Run
function Set-SshdConfig([string]$text) { [IO.Directory]::CreateDirectory("$env:ProgramData\ssh") | Out-Null; [IO.File]::WriteAllText("$env:ProgramData\ssh\sshd_config", $text) }
New-Machine; Set-SshdConfig "#Port 22${'`'}nPort 2222${'`'}n"; $sim.Account.Full = 'AzureAD\sample'; $result.otherPort = Invoke-Run
New-Machine; Set-SshdConfig "Match User a${'`'}n  Port 2222${'`'}n"; $result.matchPort = Invoke-Run
$others = @(
  @{ Id = 'a'; Title = 'My own SSH rule'; Port = @('20-25'); Program = 'Any'; Package = $null }, @{ Id = 'b'; Title = 'Store'; Port = 'Any'; Program = 'Any'; Package = 'S-1-15-2' },
  @{ Id = 'c'; Title = 'Game'; Port = 'Any'; Program = 'C:\game.exe'; Package = $null }, @{ Id = 'd'; Title = 'Web'; Port = '80'; Program = 'Any'; Package = $null })
New-Machine @{ Others = $others }; $result.otherRules = Invoke-Run
function New-OtherRule([string]$title, [hashtable]$Set = @{}) { Join-Table @{ Id = [guid]::NewGuid().ToString(); Title = $title; Port = 'Any'; Program = 'Any'; Package = $null } $Set }
$bound = @((New-OtherRule 'Server 2025 package' @{ PackageFamilyName = 'Sample.Launch_abc'; Owner = 'S-1-5-18' }), (New-OtherRule 'Server 2022 package' @{ Package = 'S-1-15-2-1-2'; Owner = 'S-1-5-21-1-2-3-1001' }),
  (New-OtherRule 'Account' @{ PackageFamilyName = $null; Owner = 'S-1-5-21-1-2-3-1001' }))
New-Machine @{ Others = $bound }; $result.boundRules = Invoke-Run
$open = @((New-OtherRule 'Wide' @{ PackageFamilyName = $null; Owner = $null }), (New-OtherRule 'System' @{ PackageFamilyName = ''; Owner = 'S-1-5-18' }), (New-OtherRule 'Old sshd' @{ Port = '22'; Program = 'C:\\Windows\\System32\\OpenSSH\\sshd.exe' }))
New-Machine @{ Others = $bound + $open; Denied = $false }; $result.openRules = Invoke-Run
$result.strictRules = & { Set-StrictMode -Version 2; Get-OtherSshRule }
New-Machine @{ Others = @('One', 'One', 'Two', 'Three', 'Four', 'Four', 'Five', 'Two' | ForEach-Object { New-OtherRule $_ }) }; $result.manyRules = Invoke-Run
# the narrowing command in the message is run, then the script is run again
New-RuleMachine 'Any' 'Private' 'False'; $null = Invoke-Run; $line = @($sim.Screen | Where-Object { $_ -match '^  \[ERROR\]' })[0]
if ($line -match '\((Set-NetFirewallRule [^)]*)\)') { . ([scriptblock]::Create($Matches[1])) }; $result.closedNarrowed = Invoke-Run
$result.wide = @('Any', 'Internet', '0.0.0.0/0', '0.0.0.0/1', '0.0.0.0/0.0.0.0', '1.0.0.0-223.255.255.255', '2000::/3' | Where-Object { Test-WideAddress $_ })
$result.notWide = @('LocalSubnet', '192.0.2.4', '192.168.0.0/16', '10.0.0.0/255.0.0.0', '192.0.2.2-192.0.2.9', 'fe80::/64' | Where-Object { -not (Test-WideAddress $_) })

function Invoke-KeyRun([string]$text, [string]$acl = $GOOD_ACL, [hashtable]$Set = @{}, $encoding = [Text.Encoding]::ASCII) {
  New-RunningMachine (Join-Table @{ Acl = $acl } $Set)
  $sim.Registry = $ready; $sim.Rule.Address = @('LocalSubnet')
  Write-AdminFile $text $encoding
  $before = Get-Snapshot
  $run = Invoke-Run @{ PublicKey = $KEY }
  $run.again = Invoke-Run @{ PublicKey = $KEY }
  $sim.Screen.Clear(); $sim.Screen.Add($run.screen); $lines = $run.screen -split "${'`'}n"; $sim.Screen.Clear(); foreach ($line in $lines) { $sim.Screen.Add($line) }
  Invoke-Undo
  $run.undone = Read-Raw (Get-AdminFile); $run.undoneAcl = $sim.Acl
  $run
}
$other = '${OTHER_KEY}'
$result.keyNoNewline = Invoke-KeyRun $other
$result.keyOnly = Invoke-KeyRun ''
$result.keyComment = Invoke-KeyRun "$($KEY.Replace('sample-pc', 'another comment'))${'`'}n"
$result.keyCommentedOut = Invoke-KeyRun "# $KEY${'`'}n"
$result.keyRestricted = Invoke-KeyRun "command=${'`'}"dir${'`'}" $KEY${'`'}n"
$result.keyLooseAcl = Invoke-KeyRun "$other${'`'}n" $OLD_ACL @{ Stranger = $true }
$result.keyForeignOwner = Invoke-KeyRun "$other${'`'}n" $OWNER.Replace($GOOD_ACL, 'O:${FOREIGN_OWNER}')
$result.keyDenied = Invoke-KeyRun "$other${'`'}n" $GOOD_ACL @{ AclDenied = $true }
$result.keyUtf16 = Invoke-KeyRun $other $GOOD_ACL @{} ([Text.Encoding]::Unicode)
$result.keyIcaclsFails = Invoke-KeyRun "$other${'`'}n" $OLD_ACL @{ IcaclsCode = 5 }
$result.foreignRights = @(foreach ($right in 'FW', 'FA', '0x1301bf', '0x2', '0x4', 'WD', 'WO', 'GA', 'GW') { Invoke-KeyRun "$other${'`'}n" "$GOOD_ACL(A;;$right;;;BU)" })
$result.foreignOwner = Invoke-KeyRun "$other${'`'}n" $OWNER.Replace($GOOD_ACL, 'O:S-1-5-21-1-2-3-1009')
$result.foreignWithKey = Invoke-KeyRun "$KEY${'`'}n" "$GOOD_ACL(A;;FA;;;WD)"
$result.foreignUngrouped = Invoke-KeyRun "$other${'`'}n" "$GOOD_ACL(A;;FA;;;S-1-5-21-1-2-3-500)" @{ GroupFails = $true }
$result.foreignNoAcl = Invoke-KeyRun "$other${'`'}n" 'O:BAG:BAD:NO_ACCESS_CONTROL'
# a file that is trusted (or missing) while the plan is made changes while it is being applied
$foreignAcl = $OWNER.Replace("$GOOD_ACL(A;;FA;;;BU)", 'O:S-1-5-21-1-2-3-1009')
New-Machine @{ Plant = { Write-AdminFile "$other${'`'}n"; $sim.Acl = $foreignAcl } }; $result.plantedForeign = Invoke-Run @{ PublicKey = $KEY }
New-Machine @{ Acl = $GOOD_ACL; Plant = { $sim.Acl = $foreignAcl } }; Write-AdminFile "$other${'`'}n"; $result.changedForeign = Invoke-Run @{ PublicKey = $KEY }
New-Machine @{ Plant = { Write-AdminFile "$other${'`'}n" } }; $result.plantedTrusted = Invoke-Run @{ PublicKey = $KEY }; Invoke-Undo; $result.plantedUndone = "$(Read-Raw (Get-AdminFile))$($sim.Acl)"
New-Machine @{ Acl = $foreignAcl }; $result.ownNewFile = Invoke-Run @{ PublicKey = $KEY }
# after looking, the commands in the message are run and the script is run again
$null = $sim.Screen.Clear(); New-RunningMachine @{ Acl = $OWNER.Replace("$GOOD_ACL(A;;FA;;;WD)", 'O:S-1-5-21-1-2-3-1009') }; Write-AdminFile "$other${'`'}n"
$null = Invoke-Run @{ PublicKey = $KEY }; $line = @($sim.Screen | Where-Object { $_ -match '^  \[ERROR\]' })[0]
. ([scriptblock]::Create(($line -replace '^.*as administrator: ' -replace '\. Then run again\.$'))); $result.foreignRepaired = Invoke-Run @{ PublicKey = $KEY }
$result.trusted = @(foreach ($acl in "$GOOD_ACL(A;;FR;;;BU)", "$GOOD_ACL(A;;GR;;;WD)", "$GOOD_ACL(D;;FA;;;BU)", "$GOOD_ACL(A;;FA;;;S-1-5-21-1-2-3-500)", $OWNER.Replace($GOOD_ACL, 'O:S-1-5-21-1-2-3-500')) { Invoke-KeyRun "$other${'`'}n" $acl })
$result.emptyForeign = Invoke-KeyRun '' $OWNER.Replace("$GOOD_ACL(A;;FA;;;BU)", 'O:S-1-5-21-1-2-3-1009')

# undo: the script created the file, then other keys were added (one differs only in letter case)
$near = $KEY.Replace('BBBB', 'BbBB')
New-Machine; $null = Invoke-Run @{ PublicKey = $KEY }; Invoke-Undo; $result.undoneCreated = [IO.File]::Exists((Get-AdminFile))
New-Machine; $null = Invoke-Run @{ PublicKey = $KEY }; [IO.File]::AppendAllText((Get-AdminFile), "$other${'`'}r${'`'}n$near${'`'}r${'`'}n"); Invoke-Undo; $result.undoneShared = Read-Raw (Get-AdminFile)
$result.undoneNear = (Invoke-KeyRun "$near${'`'}r${'`'}n").undone
New-Machine; $sim.Account.IsAdmin = $false; $result.keyStandard = Invoke-Run @{ PublicKey = $KEY }; $result.keyStandardFile = Read-Raw "$($sim.Account.Home)\.ssh\authorized_keys"
New-Machine; $real = "$env:ProgramData\target"; [IO.Directory]::CreateDirectory($real) | Out-Null
Microsoft.PowerShell.Management\New-Item -ItemType Junction -Path "$env:ProgramData\ssh" -Value $real | Out-Null
$result.keyLinked = Invoke-Run @{ PublicKey = $KEY }; $result.keyLinkedTarget = @([IO.Directory]::GetFileSystemEntries($real))
$result.aclFit = @('${STRICT_ACL}', 'O:SYG:BAD:PAI(A;;FA;;;SY)(A;;FA;;;BA)', 'O:BAG:BAD:AI(A;;FA;;;SY)(A;;FA;;;BA)', 'O:BAG:BAD:PAI(A;;FR;;;SY)(A;;FA;;;BA)', 'O:BAG:BAD:PAI(A;;FA;;;BA)',
  'O:BAG:BAD:PAI(A;;FA;;;SY)(A;;FA;;;BA)(A;;FR;;;BU)', 'O:${FOREIGN_OWNER}G:BAD:PAI(A;;FA;;;SY)(A;;FA;;;BA)' | ForEach-Object { (Get-AclFault $_).IsFit })
New-Machine; $sim.Account.IsAdmin = $null; $result.keyUnknown = Invoke-Run @{ PublicKey = $KEY }

$file = Join-Path $Work 'a.pub'
$result.keyTexts = @("$KEY${'`'}n$other", "command=${'`'}"calc${'`'}" $KEY", 'ssh-rsa AAAAB3Nza x', 'ssh-ed25519 AAAA x', "$KEY${'`'}rnew", '' | ForEach-Object { $text = $_; Get-Fault { ConvertTo-KeyLine $text } })
$result.keyLines = @(foreach ($text in (ConvertFrom-Json ([IO.File]::ReadAllText("$Work\lines.json")))) { try { ConvertTo-KeyLine $text } catch { $null } })
$result.keyPrivate = Get-Fault { ConvertTo-KeyLine '-----BEGIN SAMPLE-----' }
[IO.File]::WriteAllText($file, "$KEY${'`'}r${'`'}n", [Text.Encoding]::Unicode)
$result.keyFile = Read-KeyOption @{ PublicKeyFile = $file }
$result.keySpaces = ConvertTo-KeyLine ($KEY.Replace('sample-pc', "bob smith@pc'; x"))
$result.keyBoth = Get-Fault { Read-KeyOption @{ PublicKeyFile = $file; PublicKey = $KEY } }
New-Machine; $result.keyBad = Invoke-Run @{ PublicKey = 'ssh-rsa AAAA' }

$result.accounts = @((ConvertTo-SshAccount 'PC\sample' 'PC'), (ConvertTo-SshAccount 'DOMAIN\sample' 'PC'))
$result.commands = @((Get-SenderCommand 'sample' '192.0.2.5'), (Get-SenderCommand 'bob smith' '192.0.2.5'), (Get-SenderCommand 'DOMAIN\sample' '192.0.2.5'))
New-Machine; $sim.Account.Name = 'bob smith'; [IO.Directory]::CreateDirectory("$env:ProgramData\ssh") | Out-Null
[IO.File]::WriteAllText("$env:ProgramData\ssh\ssh_host_ed25519_key.pub", "ssh-ed25519 ${BLOB} x")
$sim.Missing = @('git', 'node'); $result.summary = Invoke-Run
New-Machine @{ DesktopSid = 'S-1-5-19' }; $found = & $realAccount
$result.elevated = @{ sameName = $found.Full -eq (New-Object Security.Principal.SecurityIdentifier 'S-1-5-19').Translate([Security.Principal.NTAccount]).Value; found = $found }
New-Machine @{ CimFails = $true }; $failed = & $realAccount; New-Machine @{ DesktopSid = '' }; $noOwner = & $realAccount; New-Machine @{ NoDesktop = $true }; $noDesktop = & $realAccount
$result.accountFaults = @("$($failed.Fault)", "$($noOwner.Fault)", "$($noDesktop.Fault)")
New-Machine; $sim.Account.Fault = 'unreadable: WMI broken'; $result.accountKey = Invoke-Run @{ PublicKey = $KEY }
New-Machine; $sim.Account.Fault = 'unreadable: WMI broken'; $result.accountNoKey = Invoke-Run
New-Machine; $path = $env:PATH; [IO.File]::WriteAllText("$Work\sample-tool.cmd", "@echo x> ${'`'}"$Work\ran.txt${'`'}"")
$env:PATHEXT = '.COM;.EXE;.BAT;.CMD'
try { $env:PATH = "$Work;$path"; $result.tools = @((& $realTool 'sample-tool'), (& $realTool 'absent-tool')) } finally { $env:PATH = $path }
$result.toolRan = [IO.File]::Exists("$Work\ran.txt")
$me = [Security.Principal.WindowsIdentity]::GetCurrent()
New-Machine @{ DesktopSid = $me.User.Value }; $found = & $realAccount; $result.sameAccount = $found.Elevated -eq '' -and $found.IsAdmin -eq $true -and $found.Full -eq $me.Name
New-Machine; $sim.Account = @{ Sid = 'S-1-5-19'; Full = 'PC\session'; Name = 'session'; Home = "$Work\ev2"; IsAdmin = $false; Elevated = 'PC\admin' }; $result.elevatedPlan = Invoke-Run

Save-Result
`

interface Rule { Address: string[]; Profile: string; Enabled: string; Action: string; Direction: string; Protocol: string; Port: string }
interface Run {
  code: number[]; log: string[]; screen: string; unchanged: boolean; service: { Status: string; StartType: string } | null; rule: Rule | null
  registry: Record<string, string> | null; file: string | null; acl: string; report: string | null
}
interface KeyRun extends Run { again: Run; undone: string; undoneAcl: string }
type RunName = 'fresh' | 'freshAgain' | 'freshWhatIf' | 'whatIfDenied' | 'notAdmin' | 'noAnswer' | 'refused' | 'approved' | 'installFails' | 'running' | 'connected' | 'uncounted'
  | 'lateConnection' | 'shellDeaf' | 'policyWins' | 'cmdShell' | 'ruleLocal' | 'ruleNarrow' | 'ruleNarrowPublic' | 'ruleDisabled' | 'ruleBlocked' | 'publicNetwork' | 'ruleBlockedWhatIf' | 'accountKey' | 'accountNoKey' | 'foreignRepaired' | 'plantedForeign' | 'changedForeign' | 'plantedTrusted' | 'ownNewFile' | 'closedNarrowed' | 'otherRules' | 'boundRules' | 'openRules' | 'manyRules'
  | 'profileDeaf' | 'restartStops' | 'startDeaf' | 'startFails' | 'serviceMissing' | 'shellThenFault' | 'rulePrivate' | 'ruleDomainNetwork' | 'ruleAllProfiles' | 'ruleLocalConnected'
  | 'ruleCreated' | 'ruleDenied' | 'foreignWhatIf' | 'foreignPackage' | 'firewallOff' | 'firewallUnknown' | 'otherPort' | 'matchPort' | 'keyLinked' | 'keyStandard' | 'keyUnknown' | 'keyBad' | 'summary' | 'elevatedPlan'
type KeyRunName = 'keyNoNewline' | 'keyOnly' | 'keyComment' | 'keyCommentedOut' | 'keyRestricted' | 'keyLooseAcl' | 'keyForeignOwner' | 'keyDenied' | 'keyUtf16' | 'keyIcaclsFails' | 'foreignOwner' | 'foreignNoAcl' | 'foreignWithKey' | 'foreignUngrouped' | 'emptyForeign'
type Result = Record<RunName, Run> & Record<KeyRunName, KeyRun>
  & Record<'unsafe' | 'missed' | 'harmless' | 'keyLinkedTarget' | 'wide' | 'notWide' | 'keyTexts' | 'accounts' | 'commands', string[]> & Record<'keyPrivate' | 'keyFile' | 'keySpaces' | 'keyBoth' | 'keyStandardFile', string>
  & Record<'freshUndone' | 'runningUndone' | 'cmdShellUndone' | 'rulePrivateUndone' | 'ruleCreatedUndone' | 'sameAccount', boolean>
  & { strictRules: { Names: string[]; Fault?: string } }
  & { closed: Run[]; foreignRights: KeyRun[]; trusted: KeyRun[]; tools: string[]; accountFaults: string[] }
  & { saved: Run; savedFiles: Array<{ path: string; lines: string[] }>; savedUndone: boolean; taken: Run; takenKept: boolean; savedForeign: Run; savedForeignLines: string[] }
  & { undoneCreated: boolean; undoneShared: string; undoneNear: string; plantedUndone: string; toolRan: boolean }
  & { foreign: Run[]; aclFit: boolean[]; keyLines: Array<string | null> }
  & { elevated: { sameName: boolean; found: { Name: string; Home: string; IsAdmin: boolean; Elevated: string } } }

/** Log names of the faked commands that change the system; reading (Get-*) does not count. */
const writes = (run: Run) => run.log.filter((line) => !line.startsWith('Get-'))
const position = (run: Run, start: string) => run.log.findIndex((line) => line.startsWith(start))

// The script needs Windows PowerShell 5.1: it runs only on Windows.
const describeWindows = IS_WINDOWS ? describe : describe.skip // the PowerShell 5.1 script runs on Windows only; the pure parts run everywhere
describeWindows('setup-remote.ps1 (fake system, Windows)', () => {
  let tmp: string
  let r: Result

  beforeAll(() => {
    // A short (8.3) name must not break the path comparison
    tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'runthere-setup-')))
    const at = (name: string) => path.join(tmp, name)
    fs.writeFileSync(at('scenario.ps1'), `\uFEFF${HARNESS}${CASES}`)
    // ASCII: so that the text sent to PowerShell has no encoding differences
    fs.writeFileSync(at('lines.json'), JSON.stringify(KEY_LINES.map(([text]) => text)).replace(/[\u007F-\uFFFF]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`))
    const run = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', at('scenario.ps1'), SCRIPT, tmp, at('result.json')], {
      encoding: 'utf8', env: CLEAN_ENV, stdio: ['ignore', 'pipe', 'pipe'], timeout: RUN_LIMIT_MS, windowsHide: true,
    })
    if (run.status !== 0 || !fs.existsSync(at('result.json'))) throw new Error(`the scenario script failed (${run.status}): ${run.stderr}${run.stdout}`)
    r = JSON.parse(fs.readFileSync(at('result.json'), 'utf8')) as Result
  }, RUN_LIMIT_MS)
  afterAll(() => {
    fs.rmSync(tmp, { recursive: true, force: true })
  })

  it('no command that could change the system lacks a fake; the check catches such a command', () => {
    expect(r.unsafe).toEqual([])
    expect(r.missed).toEqual([])
    expect(r.harmless).toEqual([])
  })

  it('first run: installs, limits the rule to the local subnet before the service starts, starts the service last', () => {
    const { fresh } = r
    expect(fresh.code).toEqual([0])
    expect(fresh.rule).toMatchObject({ Address: ['LocalSubnet'], Profile: 'Private,Domain', Enabled: 'True' })
    expect(fresh.service).toEqual({ Status: 'Running', StartType: 'Automatic' })
    expect(fresh.registry?.DefaultShell).toMatch(/\\powershell\.exe$/i)
    expect(fresh.file).toBe(`${KEY}\r\n`)
    const order = ['Add-WindowsCapability', 'Set-NetFirewallRule', 'New-ItemProperty', 'Add-Content', 'Set-Service', 'Start-Service'].map((name) => position(fresh, name))
    expect(order).not.toContain(-1)
    expect(order).toEqual([...order].sort((a, b) => a - b))
    // at the moment the service starts the rule is already narrow
    expect(fresh.log).toContain('Start-Service address=LocalSubnet')
    expect(fresh.log).not.toContain('Restart-Service')
    expect(fresh.screen).toContain('may take a few minutes')
  })

  it('the second run writes nothing, asks nothing and does not query the package', () => {
    expect(writes(r.freshAgain)).toEqual([])
    expect(r.freshAgain).toMatchObject({ code: [0], unchanged: true })
    expect(r.freshAgain.log).not.toContain('Get-WindowsCapability')
    expect(r.freshAgain.screen.match(/\(already done\)/g)).toHaveLength(5)
    expect(r.freshAgain.screen).not.toContain('To undo')
  })

  it('-WhatIf writes nothing and does not use the network; it also runs without rights and says what it cannot read', () => {
    for (const run of [r.freshWhatIf, r.whatIfDenied]) {
      expect(writes(run)).toEqual([])
      expect(run).toMatchObject({ code: [0], unchanged: true })
      expect(run.screen).toContain('Dry run: nothing changed.')
    }
    expect(r.whatIfDenied.screen).toContain('Firewall rule : cannot be read without administrator rights ->')
  })

  it('rights, approval and non-interactive environment: no write without approval', () => {
    for (const run of [r.notAdmin, r.noAnswer, r.refused]) expect(run).toMatchObject({ log: [], unchanged: true })
    expect([r.notAdmin.code, r.noAnswer.code, r.refused.code, r.approved.code]).toEqual([[1], [2], [2], [0]])
    expect(r.notAdmin.screen).toContain('No administrator rights')
    expect(r.noAnswer.screen).toContain('-Yes')
    expect(r.approved.service?.Status).toBe('Running')
  })

  it('if the installation fails it stops with the step name, says how to install by hand, and later steps do not run', () => {
    expect(r.installFails.code).toEqual([1])
    expect(r.installFails.screen).toContain('[ERROR] SSH server: The Windows package could not be installed: source not found')
    expect(r.installFails.screen).toContain('Optional features')
    expect(writes(r.installFails)).toEqual(['Add-WindowsCapability OpenSSH.Server~~~~0.0.1.0'])
  })

  it('running sshd: no package query, the registry key is not created again, restarted once if there is no connection', () => {
    expect(r.running.code).toEqual([0])
    expect(r.running.log).not.toContain('Get-WindowsCapability')
    expect(r.running.registry).toMatchObject({ Other: 'kept' })
    expect(writes(r.running)).toEqual(['Set-NetFirewallRule True Private,Domain LocalSubnet', 'New-ItemProperty DefaultShell', 'Restart-Service'])
    expect(r.running.screen).toContain('affects every SSH login')
  })

  it('with an open SSH connection (or an unreadable count, or one that appears later) it does not restart and prints the command', () => {
    for (const run of [r.connected, r.uncounted, r.lateConnection]) {
      expect(run.code).toEqual([0])
      expect(run.log).not.toContain('Restart-Service')
      expect(run.screen).toContain('When no SSH connection is open, in PowerShell as administrator: Restart-Service sshd')
    }
  })

  it('if another step fails after the shell was written, the restart command is still printed', () => {
    expect(r.shellThenFault.code).toEqual([1])
    expect(r.shellThenFault.screen).toContain('[ERROR] Key of the sending computer:')
    expect(r.shellThenFault.log).not.toContain('Restart-Service')
    expect(r.shellThenFault.screen).toContain('The SSH service was not restarted')
    // there is no pending restart if the service is stopped or the shell did not change
    for (const run of [r.startFails, r.restartStops, r.keyUtf16]) expect(run.screen).not.toContain('The SSH service was not restarted')
  })

  it('if the service does not start it stops with the step name and names the folder permission as a possible cause; without a service after installing, later steps do not run', () => {
    const faults: Array<[Run, string]> = [
      [r.startDeaf, '[ERROR] SSH service: The service did not start (now: stopped, Automatic)'],
      [r.startFails, '[ERROR] SSH service: The service did not start: the service could not be started'],
      [r.restartStops, '[ERROR] Restart of the SSH service: The service did not come back after the restart'],
    ]
    for (const [run, text] of faults) {
      expect(run.code).toEqual([1])
      expect(run.screen).toContain(text)
      expect(run.screen).toMatch(/To look: icacls '.*\\ssh'/)
    }
    expect(r.serviceMissing.code).toEqual([1])
    expect(r.serviceMissing.screen).toContain('is not visible after the installation')
    expect(writes(r.serviceMissing)).toEqual(['Add-WindowsCapability OpenSSH.Server~~~~0.0.1.0'])
  })

  it('a written value is read back: if the shell or the rule did not change, it stops with the step name', () => {
    expect(r.shellDeaf.code).toEqual([1])
    expect(r.shellDeaf.screen).toContain('[ERROR] Login shell:')
    expect(r.shellDeaf.screen).toContain('Completed steps: Firewall rule')
    expect(r.policyWins.screen).toContain('[ERROR] Firewall rule:')
    expect(r.policyWins.log).not.toContain('New-ItemProperty DefaultShell')
    expect(r.profileDeaf.code).toEqual([1])
    expect(r.profileDeaf.screen).toContain('[ERROR] Firewall rule: The firewall rule was written, but the value read back is different.')
  })

  it('the undo lines are saved next to the SSH server files; running the file restores the earlier state, a run without changes saves nothing', () => {
    expect(r.savedFiles).toHaveLength(1)
    const [{ path: file, lines }] = r.savedFiles
    expect(path.basename(file)).toMatch(/^runthere-undo-\d{8}-\d{6}\.txt$/)
    expect(r.saved.screen).toContain(`These commands are also saved in: ${file}`)
    expect(lines[0]).toMatch(/^# .*as administrator/)
    expect(lines.length).toBeGreaterThan(4)
    expect(r.saved.screen).toContain(lines.slice(1).map((line) => `    ${line}`).join('\n'))
    expect(r.savedUndone).toBe(true)
  })

  it('the saved undo lines keep an account name that is not ASCII', () => {
    expect(r.savedForeign.code).toEqual([0])
    expect(r.savedForeignLines.join('\n')).toContain('\\h\u00FC\u015F\\.ssh\\authorized_keys')
  })

  it('if the undo lines cannot be saved, the setup still succeeds and says so; the folder is not created, an existing file is kept', () => {
    for (const run of [r.running, r.taken]) {
      expect(run.code).toEqual([0])
      expect(run.screen).toContain('To undo')
      expect(run.screen).toContain('could not be saved to a file. Copy them before you close this window.')
      expect(run.screen).not.toContain('also saved in')
    }
    expect(r.running.screen).toMatch(/The folder \S+ does not exist\./)
    expect(r.running.log).not.toContain('New-Item Directory')
    expect(r.takenKept).toBe(true)
  })

  it('running the printed undo lines unchanged restores the earlier state', () => {
    expect([r.freshUndone, r.runningUndone, r.cmdShellUndone]).toEqual([true, true, true])
    expect(r.cmdShell.screen).toContain("-Name DefaultShell -Value 'C:\\Windows\\System32\\cmd.exe'")
    expect(r.running.screen).toContain("Set-NetFirewallRule -Name OpenSSH-Server-In-TCP -Enabled True -Profile Any -RemoteAddress 'Any'")
  })

  it('a narrower rule is not widened; a disabled rule limited to the local network is turned on', () => {
    for (const run of [r.ruleLocal, r.ruleNarrow, r.ruleNarrowPublic]) expect(writes(run)).toEqual([])
    expect(r.ruleNarrow.screen).toContain('limited to these addresses: 192.0.2.4')
    expect(r.ruleNarrowPublic.screen).toContain('does not apply to the active network (Public)')
    expect(r.ruleDisabled.rule).toMatchObject({ Address: ['LocalSubnet'], Profile: 'Private', Enabled: 'True', Action: 'Allow' })
    expect(r.wide).toHaveLength(7)
    expect(r.notWide).toHaveLength(6)
  })

  it('with a blocking rule and with a disabled rule open beyond the local network the setup does not count as complete: it stops and writes nothing', () => {
    for (const run of [r.ruleBlocked, ...r.closed]) {
      expect(run).toMatchObject({ code: [1], unchanged: true })
      expect(writes(run)).toEqual([])
      expect(run.screen).not.toContain('Setup complete')
      expect(run.screen).toContain('so the setup stops')
    }
    expect(r.ruleBlocked.screen).toContain('BLOCKS the connection')
    expect(r.ruleBlockedWhatIf).toMatchObject({ code: [0], unchanged: true })
    expect(r.closed.map((run) => /is off and also allows addresses outside the local network: (.*?)\. It is not turned on automatically/.exec(run.screen)?.[1])).toEqual(['10.0.0.0/255.0.0.0', '192.0.2.4', 'LocalSubnet, 10.0.0.0/8', 'Any'])
    // for a rule open to every address turning it on is not suggested, narrowing is; after that command the script opens the rule to
    // the local network
    expect(r.closed.map((run) => run.screen.includes('-Enabled True'))).toEqual([true, true, true, false])
    expect(r.closedNarrowed).toMatchObject({ code: [0], rule: { Address: ['LocalSubnet'], Profile: 'Private', Enabled: 'True' } })
  })

  it('narrowing an existing wide rule does not widen its networks, only the active network is added; with an open connection it warns', () => {
    expect(writes(r.rulePrivate)).toEqual(['Set-NetFirewallRule True Private LocalSubnet'])
    expect(r.rulePrivateUndone).toBe(true)
    expect(r.ruleDomainNetwork.rule).toMatchObject({ Address: ['LocalSubnet'], Profile: 'Private,Domain' })
    expect(r.ruleAllProfiles.rule).toMatchObject({ Address: ['LocalSubnet'], Profile: 'Private,Domain' })
    const warning = 'If you are connected from outside the local subnet, you cannot connect again after the rule is narrowed'
    for (const run of [r.rulePrivate, r.connected, r.uncounted]) expect(run.screen).toContain(warning)
    // no warning either if the rule is already narrow or there is no connection
    for (const run of [r.ruleLocalConnected, r.running, r.fresh]) expect(run.screen).not.toContain(warning)
  })

  it('if there is no rule at all the script creates it: 22, inbound TCP, local subnet only', () => {
    expect(writes(r.ruleCreated)).toEqual(['New-NetFirewallRule Inbound TCP 22 Private,Domain LocalSubnet'])
    expect(r.ruleCreated.code).toEqual([0])
    expect(r.ruleCreated.rule).toEqual({ Address: ['LocalSubnet'], Profile: 'Private,Domain', Enabled: 'True', Action: 'Allow', Direction: 'Inbound', Protocol: 'TCP', Port: '22' })
    expect(r.ruleCreated.screen).toContain('\n    Remove-NetFirewallRule -Name OpenSSH-Server-In-TCP\n')
    expect(r.ruleCreatedUndone).toBe(true)
  })

  it('with a rule that cannot be read or differs from the expected one (port, direction, protocol) it stops and writes nothing', () => {
    expect(r.ruleDenied).toMatchObject({ code: [1], unchanged: true })
    expect(writes(r.ruleDenied)).toEqual([])
    expect(r.ruleDenied.screen).toContain('[ERROR] Firewall rule: Firewall rule unreadable: Access denied.')
    expect(r.foreign).toHaveLength(4)
    for (const run of r.foreign) {
      expect(run).toMatchObject({ code: [1], unchanged: true })
      expect(writes(run)).toEqual([])
      expect(run.screen).toMatch(/\[ERROR\] The firewall rule named OpenSSH-Server-In-TCP is not the expected rule: .* so the setup stops/)
    }
    expect(r.foreign[0]?.screen).toContain('Inbound TCP 2222 (expected: Inbound TCP 22)')
    expect(r.foreignPackage.screen).toContain('[ERROR] Firewall rule: The firewall rule named OpenSSH-Server-In-TCP')
    expect(r.foreignPackage.service?.Status).toBe('Stopped')
    expect(r.foreignWhatIf.code).toEqual([0])
    expect(r.foreignWhatIf.screen).toContain('[note] The firewall rule named OpenSSH-Server-In-TCP is not the expected rule')
  })

  it('cases in which the rule or the login would not work are reported: firewall off, another port, Entra account', () => {
    expect(r.firewallOff.screen).toContain('The Windows firewall is OFF on these networks: Private, Public.')
    expect(r.firewallUnknown.screen).toContain('Whether the Windows firewall is on: unreadable')
    expect(r.otherPort.screen).toContain('The SSH server is set to port 2222')
    expect(r.otherPort.screen).toContain('Microsoft Entra')
    for (const text of ['OFF', 'is set to port', 'Entra']) for (const run of [r.fresh, r.matchPort]) expect(run.screen).not.toContain(text)
  })

  it('on a Public network the rule covers Public too, with a warning; the Public network of a virtual adapter does not count', () => {
    expect(r.publicNetwork.rule).toMatchObject({ Address: ['LocalSubnet'], Profile: 'Private,Domain,Public' })
    expect(r.publicNetwork.screen).toContain('The active network is marked "Public"')
    expect(r.fresh.screen).not.toContain('The active network is marked "Public"')
  })

  it('another rule that opens port 22 is only reported: in the plan and in the summary', () => {
    expect(r.otherRules.screen.match(/another rule opens port 22: My own SSH rule\. Not changed/g)).toHaveLength(2)
    expect(writes(r.otherRules).filter((line) => line.includes('NetFirewallRule'))).toHaveLength(1)
  })

  it('a rule bound to an app package or to another account does not count; a rule open to every program or to sshd, one of SYSTEM and one without the field are reported', () => {
    expect(r.boundRules.screen).not.toContain('another rule')
    expect(r.openRules.screen).toContain('another rule opens port 22: Wide | System | Old sshd. Not changed')
    expect(r.strictRules).toEqual({ Names: ['Wide', 'System', 'Old sshd'] })
  })

  it('a long rule list is shortened: a repeated name once, at most three names, the number of the rest', () => {
    expect(r.manyRules.screen).toContain('another rule opens port 22: One | Two | Three and 3 more rules. Not changed')
    expect(r.manyRules.screen).not.toContain('Four')
  })

  it('key line: in a file without a final line end one is added first, no second line on the second run, undo removes only that line', () => {
    expect(r.keyNoNewline.file).toBe(`${OTHER_KEY}\r\n${KEY}\r\n`)
    expect(writes(r.keyNoNewline.again)).toEqual([])
    expect(r.keyNoNewline.undone).toBe(`${OTHER_KEY}\r\n`)
    expect(r.keyOnly.file).toBe(`${KEY}\r\n`)
    expect(r.keyOnly.undone).toBe('')
    // a different comment adds no new line; a commented-out line does not count; a line with a prefix is left alone
    expect(writes(r.keyComment)).toEqual([])
    expect(r.keyCommentedOut.file).toBe(`# ${KEY}\n${KEY}\r\n`)
    expect(writes(r.keyRestricted)).toEqual([])
    expect(r.keyRestricted.screen).toContain('with special options')
  })

  it('the permissions of the administrators file are set before the key, foreign entries are removed, undo restores the old permissions', () => {
    const { keyLooseAcl } = r
    expect(keyLooseAcl.acl).toBe(STRICT_ACL)
    expect(writes(keyLooseAcl).map((line) => line.replace(/ size=.*/, ''))).toEqual([
      'icacls administrators_authorized_keys /inheritance:r /grant *S-1-5-32-544:F /grant *S-1-5-18:F', 'icacls administrators_authorized_keys /remove *S-1-1-0', 'Add-Content'])
    expect(keyLooseAcl.undoneAcl).toContain('BU')
    expect(r.keyIcaclsFails).toMatchObject({ code: [1], file: `${OTHER_KEY}\n` })
    expect(r.keyIcaclsFails.screen).toContain('icacls failed with code 5')
    expect(r.keyUtf16.code).toEqual([1])
    expect(r.keyUtf16.log).not.toContain('Add-Content')
    // if the script creates the folder, permissions that let everyone write are not inherited; a new file is restricted while still
    // empty
    expect(r.fresh.log).toContain('icacls ssh /inheritance:r /grant *S-1-5-32-544:(OI)(CI)F /grant *S-1-5-18:(OI)(CI)F /grant *S-1-5-11:(OI)(CI)RX size=')
    expect(r.fresh.log).toContain('icacls administrators_authorized_keys /inheritance:r /grant *S-1-5-32-544:F /grant *S-1-5-18:F size=0')
  })

  it('if the owner of the administrators file is foreign it changes to Administrators, undo restores the old owner', () => {
    // in order: good, owner SYSTEM, inheritance on, SYSTEM read only, no SYSTEM, a stranger reads, foreign owner
    expect(r.aclFit).toEqual([true, true, false, false, false, false, false])
    expect(writes(r.keyForeignOwner).map((line) => line.replace(/ size=.*/, ''))).toEqual([
      'icacls administrators_authorized_keys /setowner *S-1-5-32-544', 'icacls administrators_authorized_keys /inheritance:r /grant *S-1-5-32-544:F /grant *S-1-5-18:F', 'Add-Content'])
    expect(r.keyForeignOwner.acl).toBe(STRICT_ACL)
    expect(r.keyForeignOwner.undoneAcl).toContain(`O:${FOREIGN_OWNER}G:`)
    expect(r.keyForeignOwner.undone).toBe(`${OTHER_KEY}\r\n`)
  })

  it('if a stranger can write the non-empty administrator file or owns it, it stops and touches neither the file nor the system', () => {
    expect(r.foreignRights).toHaveLength(9)
    for (const run of [...r.foreignRights, r.foreignOwner, r.foreignNoAcl, r.foreignWithKey, r.foreignUngrouped]) {
      expect(run).toMatchObject({ code: [1], unchanged: true })
      expect(writes(run)).toEqual([])
      expect(run.screen).toContain('The keys in it may have been put there by someone else')
    }
    expect(r.foreignOwner.screen).toContain('S-1-5-21-1-2-3-1009')
    expect(r.foreignRepaired).toMatchObject({ code: [0], file: `${OTHER_KEY}\n${KEY}\r\n`, acl: STRICT_ACL })
    // read only, the right or ownership of an administrator member and an empty file are fixed as before
    for (const run of r.trusted) expect(run).toMatchObject({ code: [0], file: `${OTHER_KEY}\n${KEY}\r\n`, acl: STRICT_ACL })
    expect(r.emptyForeign).toMatchObject({ code: [0], file: `${KEY}\r\n`, acl: STRICT_ACL })
  })

  it('the trust decision is made again right before writing: a stranger\'s file created or changed after the plan is not touched', () => {
    for (const run of [r.plantedForeign, r.changedForeign]) {
      expect(run).toMatchObject({ code: [1], file: `${OTHER_KEY}\n` })
      expect(run.acl).toContain('O:S-1-5-21-1-2-3-1009')
      expect(run.log.join('\n')).not.toMatch(/icacls administrators_authorized_keys|Add-Content/)
      expect(run.screen).toContain('[ERROR] Key of the sending computer: ')
      expect(run.screen).toContain('The keys in it may have been put there by someone else')
      expect(run.screen).not.toContain('Setup complete')
    }
    // a trusted file created later and the empty file the script created itself do not stop it
    expect(r.plantedTrusted).toMatchObject({ code: [0], file: `${OTHER_KEY}\n${KEY}\r\n`, acl: STRICT_ACL })
    expect(r.plantedUndone).toContain(`${OTHER_KEY}\r\nO:BAG:BAD:`)
    expect(r.plantedUndone).toContain(';BU)')
    expect(r.ownNewFile).toMatchObject({ code: [0], file: `${KEY}\r\n`, acl: STRICT_ACL })
  })

  it('undo deletes only its own line; the file only if the script created it and it is left empty', () => {
    const near = KEY.replace(/BBBB/g, 'BbBB')
    expect(r.undoneCreated).toBe(false)
    expect(r.undoneShared).toBe(`${OTHER_KEY}\r\n${near}\r\n`)
    expect(r.undoneNear).toBe(`${near}\r\n`)
  })

  it('that the administrator file is shared is said before the approval; it is not said for an account that is not an administrator', () => {
    for (const run of [r.freshWhatIf, r.refused, r.noAnswer]) expect(run.screen).toContain('gives login to ALL administrator accounts')
    for (const run of [r.keyStandard, r.keyUnknown]) expect(run.screen).not.toContain('ALL administrator accounts')
  })

  it('an unreadable key file and a folder that is a link elsewhere are not touched', () => {
    expect(r.keyDenied).toMatchObject({ code: [1], file: `${OTHER_KEY}\n` })
    expect(r.keyDenied.screen).toContain('The key file could not be read and was left untouched.')
    expect(writes(r.keyDenied)).toEqual([])
    expect(r.keyLinked.code).toEqual([1])
    expect(r.keyLinked.screen).toContain('points somewhere else')
    expect(r.keyLinkedTarget).toEqual([])
  })

  it('the key of a non-administrator (or unknown) account goes only into its own file', () => {
    // a folder and file created by the elevating account are handed to the account itself: sshd does not read a file owned by
    // someone else
    for (const name of ['.ssh', 'authorized_keys']) expect(r.keyStandard.log.some((line) => line.startsWith(`icacls ${name} /setowner *S-1-5-21-1-2-3-1001 `))).toBe(true)
    expect(r.keyStandardFile).toBe(`${KEY}\r\n`)
    expect(r.keyStandard).toMatchObject({ code: [0], file: null })
    expect(r.keyUnknown).toMatchObject({ code: [0], file: null })
    expect(r.keyUnknown.screen).toContain('Could not read whether the account is an administrator')
  })

  it('only a single ssh-ed25519 line is accepted; a private key is rejected; the comment is simplified', () => {
    expect(r.keyTexts).toHaveLength(6)
    for (const fault of r.keyTexts) expect(fault).toContain('The key is not a single line')
    expect(r.keyPrivate).toContain('PRIVATE key')
    expect(r.keyFile).toBe(KEY)
    expect(r.keySpaces).toBe(`ssh-ed25519 ${BLOB} bob-smith@pc-x`)
    expect(KEY_LINES.map(([text], i) => [text, r.keyLines[i]])).toEqual(KEY_LINES)
    expect(r.keyBoth).toContain('cannot be used together')
    expect(r.keyBad).toMatchObject({ code: [1], log: [], unchanged: true })
  })

  it('summary: one command, an account with a space is quoted, another address on its own line, fingerprint and missing program', () => {
    expect(r.accounts).toEqual(['sample', 'DOMAIN\\sample'])
    expect(r.commands).toEqual(['node runthere.cjs --setup sample@192.0.2.5', 'node runthere.cjs --setup "bob smith@192.0.2.5"', 'node runthere.cjs --setup "DOMAIN\\sample@192.0.2.5"'])
    const { screen } = r.summary
    expect(screen).toContain('\n    node runthere.cjs --setup "bob smith@192.0.2.5"\n    other address: node runthere.cjs --setup "bob smith@192.0.2.9"')
    expect(screen).not.toContain('198.51.100.1')
    expect(screen).toMatch(/Fingerprint of this computer \(ED25519\): SHA256:[A-Za-z0-9+/]{43}\n/)
    expect(screen).toContain('winget install --id Git.Git -e')
    expect(screen).toContain('winget install --id OpenJS.NodeJS.LTS -e')
    expect(screen).toContain('Restart-Service sshd (otherwise the SSH session does not see the new program)')
  })

  it('if the elevating account differs, the signed-in account is targeted and both are printed', () => {
    expect(r.elevated.sameName).toBe(true)
    expect(r.elevated.found.Home).toMatch(/other-home$/)
    expect(r.elevated.found.IsAdmin).toBe(false)
    expect(r.elevated.found.Elevated).not.toBe('')
    expect(r.sameAccount).toBe(true)
    expect(r.elevatedPlan.screen).toContain('Elevating account: PC\\admin. Signed-in account: PC\\session.')
    expect(r.elevatedPlan.screen).toContain('--setup session@192.0.2.5')
  })

  it('if the signed-in account cannot be read: with a key it stops, without one it warns; no desktop is not an error', () => {
    expect(r.accountFaults).toEqual(['unreadable: WMI broken', 'unreadable: the owner of the desktop came back empty', ''])
    expect(r.accountKey).toMatchObject({ code: [1], unchanged: true })
    expect(writes(r.accountKey)).toEqual([])
    expect(r.accountKey.screen).toContain('[ERROR] The signed-in account could not be determined (unreadable: WMI broken)')
    expect(r.accountNoKey.code).toEqual([0])
    expect(r.accountNoKey.screen).toContain('[note] The signed-in account could not be determined')
  })

  it('a program is not run while it is looked for: only present or missing', () => {
    expect(r.tools).toEqual(['present', 'not found'])
    expect(r.toolRan).toBe(false)
  })

  it('no run makes a network request', () => {
    const runs = [...r.foreign, ...Object.values(r)].filter((value): value is Run => typeof value === 'object' && value !== null && 'log' in value)
    expect(runs.length).toBeGreaterThan(30)
    for (const run of runs) expect(run.log.join('\n')).not.toContain('Invoke-RestMethod')
  })
})
