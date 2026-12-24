# Trial, part A: setup-remote.ps1 on a machine without an SSH server. ASCII only (Windows PowerShell 5.1).
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted') { Write-Host 'This trial changes system settings. It runs only on a GitHub-hosted machine.'; exit 97 }
. (Join-Path $PSScriptRoot 'common.ps1')

$KeyFile = Join-Path $Work 'trial_ed25519'
$script:run = $null

# Takes the machine back to "no SSH server". Returns why that was not possible, or nothing.
function Remove-SshServer {
  $package = Get-ServerPackage
  if ("$($package.State)" -eq 'Installed') {
    Stop-Service sshd -Force -ErrorAction SilentlyContinue
    $removal = Invoke-Program $PowerShellExe @('-NoProfile', '-Command', "`$ProgressPreference = 'SilentlyContinue'; Remove-WindowsCapability -Online -Name $($package.Name) | Format-List RestartNeeded") 240
    if ($removal.Code -ne 0) { return 'the SSH server that the image ships with could not be removed' }
  }
  Remove-NetFirewallRule -Name $RuleName -ErrorAction SilentlyContinue
  if (Test-Path $ShellKey) { Remove-ItemProperty $ShellKey -Name DefaultShell -ErrorAction SilentlyContinue }
  if (Test-Path $SshData) { Remove-Item $SshData -Recurse -Force }
  $state = "$((Get-ServerPackage).State)"
  if ($state -ne 'NotPresent') { return "package state after the removal: $state (a restart is not possible here)" }
  if (Get-Service sshd -ErrorAction SilentlyContinue) { return 'the sshd service is still there after the removal' }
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
  $isShipped = [bool](Get-Service sshd -ErrorAction SilentlyContinue)
  Enable-WindowsUpdate
  $notFresh = try { Remove-SshServer } catch { "preparation failed: $($_.Exception.Message)" }

  Invoke-Check 'the machine starts without an SSH server' $notFresh { if ($isShipped) { 'the image ships with one; the trial removed it first' } else { 'the image ships without one' } }

  Invoke-Check '-WhatIf changes nothing' '' {
    $before = @(Get-Footprint)
    $run = Invoke-SetupRemote @('-WhatIf')
    Assert-That ($run.Code -eq 0 -and $run.Text.Contains($Text.DryRun)) "exit $($run.Code)"
    Assert-Unchanged $before
    "exit 0, $($before.Count) items compared, $(@(Get-PlanLine $run.Text).Count) plan lines"
  }

  Invoke-Check 'without -Yes and without a terminal it stops and changes nothing' '' {
    $before = @(Get-Footprint)
    $run = Invoke-SetupRemote @()
    Assert-That ($run.Code -eq 2) "exit $($run.Code), expected 2"
    Assert-Unchanged $before
    'exit 2'
  }

  Invoke-Check $(if ($notFresh) { 'first run on the existing SSH server' } else { 'first run installs the SSH server from nothing' }) '' {
    $script:run = Invoke-SetupRemote @('-Yes') $InstallLimit
    Assert-That ($run.Code -eq 0 -and $run.Text.Contains($Text.Complete)) "exit $($run.Code)$(if ($run.TimedOut) { ', time limit' })"
    "exit 0 in $([int]$run.Seconds) s"
  }
  $noServer = if (-not (Get-Service sshd -ErrorAction SilentlyContinue)) { 'there is no SSH server after the first run' }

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
