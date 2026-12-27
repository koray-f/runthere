# Trial, part A: setup-remote.ps1 on the machine as the image ships it. ASCII only (Windows PowerShell 5.1).
# Without an SSH server in the image this is a first installation from nothing. A server that the image ships with stays:
# removing it worked in an earlier run, but Windows did not finish installing it again within seven minutes.
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted') { Write-Host 'This trial changes system settings. It runs only on a GitHub-hosted machine.'; exit 97 }
. (Join-Path $PSScriptRoot 'common.ps1')

$KeyFile = Join-Path $Work 'trial_ed25519'
$script:run = $null
$script:planOutput = ''

# A field of a firewall object; tells an empty field from one that this Windows does not have.
function Get-Field($Object, [string]$Name) {
  if (-not $Object -or -not $Object.PSObject.Properties[$Name]) { return 'no such property' }
  $value = "$($Object.$Name)"
  if ($value) { $value } else { '(empty)' }
}

# "Any", 22 or a range such as 20-30.
function Test-Port22($Ports) {
  foreach ($port in $Ports) { if ("$port" -in 'Any', '22' -or ("$port" -match '^(\d+)-(\d+)$' -and [int]$Matches[1] -le 22 -and [int]$Matches[2] -ge 22)) { return $true } }
  $false
}

# Enabled inbound allow rules that may cover port 22 (TCP or any protocol, port 22 or any port), without the rule of the setup itself.
# IsPackaged: one of the fields that only the rules of packaged apps carry is set.
function Get-PortRule {
  $source = @{ PolicyStore = 'ActiveStore'; ErrorAction = 'Stop' }
  $covers = @{}
  foreach ($filter in Get-NetFirewallPortFilter @source) {
    if ("$($filter.Protocol)" -in 'TCP', 'Any' -and (Test-Port22 $filter.LocalPort)) { $covers[$filter.InstanceID] = $true }
  }
  $programs = @{}
  foreach ($filter in Get-NetFirewallApplicationFilter @source) { $programs[$filter.InstanceID] = $filter }
  foreach ($rule in Get-NetFirewallRule @source -Direction Inbound -Enabled True -Action Allow) {
    if ($rule.Name -eq $RuleName -or -not $covers[$rule.InstanceID]) { continue }
    $program = $programs[$rule.InstanceID]
    $fact = [ordered]@{ Name = "$($rule.Name)"; DisplayName = "$($rule.DisplayName)"; Owner = Get-Field $rule 'Owner'; PackageFamilyName = Get-Field $rule 'PackageFamilyName'
      Package = Get-Field $program 'Package'; Program = Get-Field $program 'Program' }
    $marks = @($fact.Owner, $fact.PackageFamilyName, $fact.Package | Where-Object { $_ -notin 'no such property', '(empty)' })
    $fact.IsPackaged = [bool]$marks.Count -or $fact.DisplayName.StartsWith('@{')
    [pscustomobject]$fact
  }
}

# The note about other rules: the names it shows and how many rules it counts ("and N more rules" included). Nothing if there is no such note.
function Get-RuleNote([string]$Output) {
  $line = $Output -split "`r?`n" | Where-Object { $_ -match '\[note\].* port 22: ' } | Select-Object -First 1
  if (-not $line) { return }
  if ($line -match 'other rules that open port 22: ') { throw "the script could not read the rules: $($line.Trim())" }
  $list = $line -replace '^.*? port 22: ' -replace '\. Not changed.*$'
  $more = 0
  if ($list -match '[\s,|]+and (\d+) more\b.*$') { $more = [int]$Matches[1]; $list = $list.Substring(0, $list.Length - $Matches[0].Length) }
  $names = @($list -split ' \| ' | ForEach-Object { $_.Trim() })
  @{ Names = $names; Count = $names.Count + $more }
}

# Which shell answers a real login: PowerShell leaves %COMSPEC% as it is, cmd replaces it.
function Get-AnsweringShell {
  $answer = Invoke-Program "$SshBin\ssh.exe" @('-n', '-i', $KeyFile, '-o', 'IdentitiesOnly=yes', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=accept-new', '-o', "UserKnownHostsFile=$Work\known_hosts",
    '-o', 'ConnectTimeout=15', '-o', 'LogLevel=ERROR', "$env:USERNAME@127.0.0.1", 'echo TRIAL-%COMSPEC%') 45 -Quiet
  if ($answer.Text -match 'TRIAL-%COMSPEC%') { return 'powershell' }
  if ($answer.Text -match 'TRIAL-\S*cmd\.exe') { return 'cmd' }
  "no answer (exit $($answer.Code): $($answer.Text.Trim()))"
}

# setup-remote.ps1 does not restart sshd while a connection is open; a login that just ended needs a moment.
function Wait-NoConnection {
  for ($i = 0; $i -lt 20; $i++) {
    if (-not @(Get-NetTCPConnection -LocalPort 22 -State Established -ErrorAction SilentlyContinue).Count) { return }
    Start-Sleep -Milliseconds 500
  }
}

try {
  Write-StartingState
  $shipped = Get-Service sshd -ErrorAction SilentlyContinue
  $notFresh = if ($shipped) { "the image ships with an SSH server ($($shipped.Status), startup $($shipped.StartType)); the other checks start from there" }
  Write-Fact 'starting point' $(if ($notFresh) { $notFresh } else { 'no SSH server' })
  if (-not $shipped) { Enable-WindowsUpdate }

  $ruleFault = ''
  $portRules = @()
  try { $portRules = @(Get-PortRule) } catch { $ruleFault = "the firewall rules could not be read: $($_.Exception.Message)" }
  $packaged = @($portRules | Where-Object IsPackaged)
  Write-Fact 'other rules that may cover port 22' $(if ($ruleFault) { $ruleFault } else { "$($portRules.Count), of packaged apps: $($packaged.Count)" })
  # Rules for any program first: only those can be named in the note.
  foreach ($rule in $portRules | Sort-Object { $_.Program -ne 'Any' } | Select-Object -First 4) {
    Write-Fact 'rule' "Name=$($rule.Name) ; DisplayName=$($rule.DisplayName) ; Owner=$($rule.Owner) ; PackageFamilyName=$($rule.PackageFamilyName) ; Package=$($rule.Package) ; Program=$($rule.Program)"
  }

  Invoke-Check '-WhatIf changes nothing' '' {
    $before = @(Get-Footprint)
    $run = Invoke-SetupRemote @('-WhatIf')
    $script:planOutput = $run.Text
    Assert-That ($run.Code -eq 0 -and $run.Text.Contains($Text.DryRun)) "exit $($run.Code)"
    Assert-Unchanged $before
    "exit 0, $($before.Count) items compared, $(@(Get-PlanLine $run.Text).Count) plan lines"
  }

  $noNote = if ($ruleFault) { $ruleFault } elseif (-not $packaged.Count) { 'no rule of a packaged app was recognised here' } elseif (-not $planOutput) { 'there is no plan' }
  Invoke-Check 'the note about other rules for port 22 leaves out packaged apps' $noNote {
    $note = Get-RuleNote $planOutput
    if (-not $note) { return "no note; $($packaged.Count) rules of packaged apps exist" }
    $others = @($portRules | Where-Object { -not $_.IsPackaged })
    $wrong = @($note.Names | Where-Object { $_ -in $packaged.DisplayName -and $_ -notin $others.DisplayName })
    Assert-That (-not $wrong.Count) "named: $($wrong -join ' | ')"
    # The names behind "and N more rules" are not shown, but their number is.
    Assert-That ($note.Count -le $others.Count) "the note counts $($note.Count) rules, only $($others.Count) do not belong to a packaged app"
    "$($note.Count) rules in the note, none of a packaged app"
  }

  Invoke-Check 'without -Yes and without a terminal it stops and changes nothing' '' {
    $before = @(Get-Footprint)
    $run = Invoke-SetupRemote @()
    Assert-That ($run.Code -eq 2) "exit $($run.Code), expected 2"
    Assert-Unchanged $before
    'exit 2'
  }

  Invoke-Check 'the first run starts from nothing (no SSH server in the image)' $notFresh { 'no SSH server before the first run' }

  Invoke-Check $(if ($notFresh) { 'first run prepares the SSH server that the image ships with' } else { 'first run installs the SSH server' }) '' {
    $script:run = Invoke-SetupRemote @('-Yes') $InstallLimit
    Assert-That ($run.Code -eq 0 -and $run.Text.Contains($Text.Complete)) "exit $($run.Code)$(if ($run.TimedOut) { ', time limit' })"
    "exit 0 in $([int]$run.Seconds) s"
  }
  $noServer = if (-not (Get-Service sshd -ErrorAction SilentlyContinue)) { 'there is no SSH server after the first run' }

  Invoke-Check 'the undo commands are saved in a file that only administrators can change' $noServer {
    Assert-That ($run.Text -match 'also saved in: (\S.*\.txt)') 'the output names no file'
    $file = $Matches[1]
    $lines = @(Get-Content -LiteralPath $file | Select-Object -Skip 1)
    Assert-That ($lines.Count -and -not @($lines | Where-Object { -not $run.Text.Contains($_) }).Count) "$($lines.Count) lines, not all of them are on the screen"
    $acl = Get-Acl -LiteralPath $file
    $change = [Security.AccessControl.FileSystemRights]'Write, Delete, ChangePermissions, TakeOwnership'
    $sid = [Security.Principal.SecurityIdentifier]
    $me = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    $writers = @($acl.GetAccessRules($true, $true, $sid) | Where-Object { "$($_.AccessControlType)" -eq 'Allow' -and ($_.FileSystemRights -band $change) } | ForEach-Object { $_.IdentityReference.Value }) + $acl.GetOwner($sid).Value
    $others = @($writers | Where-Object { $_ -notin 'S-1-5-32-544', 'S-1-5-18', $me } | Select-Object -Unique)
    Assert-That (-not $others.Count) "others that can change it: $($others -join ', ')"
    "$($lines.Count) lines in $file"
  }

  Invoke-Check 'the service runs and starts automatically' $noServer {
    $service = Get-Service sshd
    $evidence = "$($service.Status), startup $($service.StartType)"
    Assert-That ("$($service.Status)" -eq 'Running' -and "$($service.StartType)" -eq 'Automatic') $evidence
    $evidence
  }

  Invoke-Check 'the firewall rule allows only the local subnet (rule read back, no second computer)' $noServer {
    $rule = Get-RuleFact
    $networks = @(Get-NetConnectionProfile -ErrorAction SilentlyContinue | ForEach-Object { "$($_.NetworkCategory)" })
    $evidence = "$(Format-Rule $rule); active network: $($networks -join ', ')"
    Assert-That ($rule -and $rule.Enabled -eq 'True' -and $rule.Direction -eq 'Inbound' -and $rule.Action -eq 'Allow' -and $rule.Port -eq 'TCP 22' -and $rule.Address -eq 'LocalSubnet') $evidence
    # "Public" may be covered only if a network of this machine is marked so
    Assert-That ($networks -contains 'Public' -or $rule.Profile -notmatch 'Any|Public') $evidence
    $evidence
  }

  Invoke-Check 'the login shell is Windows PowerShell' $noServer {
    Assert-That ((Get-LoginShell) -eq $PowerShellExe) "$(Get-LoginShell)"
    Get-LoginShell
  }

  Invoke-Check 'it prints the real fingerprint and the command for the sending computer' $noServer {
    $fingerprint = Get-HostFingerprint
    Assert-That ([bool]$fingerprint -and $run.Text.Contains($fingerprint)) "fingerprint of the host key: $fingerprint"
    Assert-That ($run.Text -match "runthere\.cjs --setup ""?$([regex]::Escape($env:USERNAME))@[\d.]+") 'the --setup command is missing'
    'both found'
  }

  Invoke-Check 'second run: everything already done, nothing changes' $noServer {
    $before = @(Get-Footprint)
    $second = Invoke-SetupRemote @('-Yes')
    $plan = @(Get-PlanLine $second.Text)
    Assert-That ($second.Code -eq 0 -and $plan.Count -ge 4 -and -not @($plan | Where-Object { -not $_.EndsWith("($($Text.Done))") }).Count) "exit $($second.Code), plan: $($plan -join ' / ')"
    Assert-Unchanged $before
    "$($plan.Count) of $($plan.Count) steps already done"
  }

  Invoke-Check 'login with a key that -PublicKeyFile added, PowerShell answers' $noServer {
    $made = Invoke-Program "$SshBin\ssh-keygen.exe" @('-q', '-t', 'ed25519', '-N', '', '-C', 'trial', '-f', $KeyFile) 20 -Quiet
    Assert-That ($made.Code -eq 0) "ssh-keygen: $($made.Text)"
    $add = Invoke-SetupRemote @('-PublicKeyFile', "$KeyFile.pub", '-Yes')
    Assert-That ($add.Code -eq 0) "exit $($add.Code)"
    $shell = Get-AnsweringShell
    Assert-That ($shell -eq 'powershell') $shell
    $script:canLogIn = $true
    Assert-AdminKey "$KeyFile.pub"
  }
  $noLogin = if ($noServer) { $noServer } elseif (-not $canLogIn) { 'the login with a key did not work' }

  # A measurement: both answers are fine, only a missing answer fails.
  Invoke-Check 'measured: does a new login shell apply without a restart of sshd' $noLogin {
    $sshd = Get-SshdId
    Set-ItemProperty $ShellKey -Name DefaultShell -Value "$env:WINDIR\System32\cmd.exe"
    $changed = Get-AnsweringShell
    Set-ItemProperty $ShellKey -Name DefaultShell -Value $PowerShellExe
    $back = Get-AnsweringShell
    $isSame = (Get-SshdId) -eq $sshd
    $evidence = "set to cmd: $changed answers; set back to PowerShell: $back answers; same sshd process: $isSame"
    Assert-That ($isSame -and $changed -in 'cmd', 'powershell' -and $back -in 'cmd', 'powershell') $evidence
    "$(if ($changed -eq 'cmd' -and $back -eq 'powershell') { 'YES, it applies at once' } else { 'NO, not at once' }); $evidence"
  }

  Invoke-Check 'a running server with cmd as login shell: the script changes the shell and restarts sshd' $noLogin {
    Set-ItemProperty $ShellKey -Name DefaultShell -Value "$env:WINDIR\System32\cmd.exe"
    Wait-NoConnection
    $sshd = Get-SshdId
    $change = Invoke-SetupRemote @('-Yes')
    $shell = Get-AnsweringShell
    $evidence = "exit $($change.Code), $shell answers, sshd restarted: $((Get-SshdId) -ne $sshd)"
    Assert-That ($change.Code -eq 0 -and $shell -eq 'powershell' -and (Get-SshdId) -ne $sshd) $evidence
    $evidence
  }
} catch {
  $script:reason = "$($_.Exception.Message) (line $($_.InvocationInfo.ScriptLineNumber))"
  Invoke-Check 'the trial ran to its end' '' { throw $reason }
}
exit (Write-Summary 'installation')
