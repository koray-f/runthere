# Trial, part D, first half: the machine becomes its own remote machine, reached under the name "runthere". runs.ps1 comes after it.
# ASCII only (Windows PowerShell 5.1).
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted') { Write-Host 'This trial changes system settings. It runs only on a GitHub-hosted machine.'; exit 97 }
. (Join-Path $PSScriptRoot 'common.ps1')

$KeyFile = Join-Path $SshHome 'trial_ed25519'
try {
  Write-StartingState
  if (-not (Get-Service sshd -ErrorAction SilentlyContinue)) { Enable-WindowsUpdate }
  Invoke-Check 'the machine accepts a connection to itself' '' {
    New-Item -ItemType Directory -Force $SshHome | Out-Null
    $made = Invoke-Program "$SshBin\ssh-keygen.exe" @('-q', '-t', 'ed25519', '-N', '', '-C', 'trial', '-f', $KeyFile) 20 -Quiet
    Assert-That ($made.Code -eq 0) "ssh-keygen: $($made.Text)"
    $run = Invoke-SetupRemote @('-PublicKeyFile', "$KeyFile.pub", '-Yes') $InstallLimit
    Assert-That ($run.Code -eq 0) "exit $($run.Code)$(if ($run.TimedOut) { ', time limit' })"
    [IO.File]::WriteAllText((Join-Path $SshHome 'config'), "Host runthere`n  HostName 127.0.0.1`n  User $env:USERNAME`n  IdentityFile ~/.ssh/trial_ed25519`n  IdentitiesOnly yes`n")
    $login = Invoke-Program "$SshBin\ssh.exe" @('-n', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=accept-new', '-o', 'ConnectTimeout=15', 'runthere', '"$PWD $(node --version) $(git --version)"') 45 -Quiet
    Assert-That ($login.Code -eq 0 -and $login.Text -match 'v\d+\..*git version') "exit $($login.Code): $($login.Text.Trim())"
    $login.Text.Trim() -split "`r?`n" | Select-Object -Last 1
  }
} catch {
  $script:reason = "$($_.Exception.Message) (line $($_.InvocationInfo.ScriptLineNumber))"
  Invoke-Check 'the trial ran to its end' '' { throw $reason }
}
exit (Write-Summary 'connection')
