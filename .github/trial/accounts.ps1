# Trial, parts B and C: "runthere.cjs --setup" with a temporary administrator account on the same machine. ASCII only (Windows PowerShell 5.1).
# B: ssh takes the password from a helper program (SSH_ASKPASS), or needs none because of -PublicKeyFile.
# C: no helper; a program types the password into a pseudo terminal when the prompt appears. No human hand is involved in either part.
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted') { Write-Host 'This trial changes system settings. It runs only on a GitHub-hosted machine.'; exit 97 }
. (Join-Path $PSScriptRoot 'common.ps1')

$Account = 'trial-admin'
$BlankAccount = 'trial-blank'
$Target = "$Account@127.0.0.1"
$Alias = 'runthere'
$KeyFile = Join-Path $SshHome 'runthere_ed25519'
$Config = Join-Path $SshHome 'config'
$App = Join-Path $Work 'app'
$Questions = Join-Path $Work 'questions.txt'
$Askpass = Join-Path $Work 'askpass.exe'
$Node = (Get-Command node -CommandType Application | Select-Object -First 1).Source
$Tool = Join-Path $Root 'runthere.cjs'
$JobExitCode = 7
# A config that the user wrote: Windows line ends, last line not closed.
$OwnConfig = "Host other`r`n  HostName 192.0.2.7`r`n  User someone"
$script:resets = 0

# Without Password: ssh has no helper at all.
function Invoke-Runthere([string[]]$Arguments, [string]$Password = '', [int]$Limit = 120) {
  Write-Line "--- runthere.cjs $($Arguments -join ' ')"
  Remove-Item $Questions -ErrorAction SilentlyContinue
  [string[]]$environment = @()
  if ($Password) { $environment = @('SSH_ASKPASS', $Askpass, 'SSH_ASKPASS_REQUIRE', 'force', 'DISPLAY', 'x', 'TRIAL_PASSWORD', $Password, 'TRIAL_FINGERPRINT', $fingerprint, 'TRIAL_QUESTIONS', $Questions) }
  Invoke-Program $Node (@($Tool) + $Arguments) $Limit $App $environment
}
function Get-Question { if (Test-Path $Questions) { @(Get-Content $Questions) -join ',' } else { 'none' } }

# Back to "never connected" on both sides. The old folder is kept under another name for the leak scan.
function Reset-Connection {
  $script:resets++
  if (Test-Path $SshHome) { Rename-Item $SshHome ".ssh-before-$resets" }
  Remove-Item $AdminKeys -Force -ErrorAction SilentlyContinue
}

function Assert-AliasLogin {
  $login = Invoke-Program "$SshBin\ssh.exe" @('-n', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=15', $Alias, 'whoami; (whoami /groups) -match ''S-1-16-''') 45 -Quiet
  $level = if ($login.Text -match 'S-1-16-(\d+)') { $Matches[1] }
  Assert-That ($login.Code -eq 0 -and $login.Text -match "\\$Account\b") "exit $($login.Code): $($login.Text.Trim())"
  "ssh $Alias logs in as $Account, integrity level $level (12288 = elevated)"
}

function New-TrialAccount([string]$Name, [string]$Password) {
  $common = @{ Name = $Name; AccountExpires = (Get-Date).AddHours(1) }
  if ($Password) { New-LocalUser @common -Password (ConvertTo-SecureString $Password -AsPlainText -Force) | Out-Null } else { New-LocalUser @common -NoPassword | Out-Null }
  Add-LocalGroupMember -SID $AdminsSid -Member $Name
}

# A small repository: the job prints an uncommitted text and ends with code 7.
function New-TrialRepository {
  New-Item -ItemType Directory -Force $App | Out-Null
  [IO.File]::WriteAllText("$App\runthere.json", '{ "runthere": { "install": [] } }')
  [IO.File]::WriteAllText("$App\job.js", "console.log('committed')")
  foreach ($line in 'init -q', 'add .', '-c user.name=trial -c user.email=trial@example.invalid commit -q -m trial') {
    $git = Invoke-Program 'git.exe' ($line -split ' ') 30 $App -Quiet
    Assert-That ($git.Code -eq 0) "git $line : $($git.Text)"
  }
  [IO.File]::WriteAllText("$App\job.js", "console.log('TRIAL uncommitted ' + require('os').userInfo().username); process.exitCode = $JobExitCode")
}

function Invoke-Terminal([string[]]$Arguments, [string[]]$Expect, [string[]]$Answer, [int]$Limit = 150) {
  Assert-That (-not (Get-ChildItem Env: | Where-Object Name -like 'SSH_ASKPASS*')) 'SSH_ASKPASS is set'
  Write-Line "--- in a pseudo terminal: runthere.cjs $($Arguments -join ' ')"
  $result = [Trial.Terminal]::Run((Join-Argument (@($Node, $Tool) + $Arguments)), $App, $Limit, $Expect, $Answer, 400)
  Write-Block $result.Text
  Write-Line "    [exit $($result.Code)$(if ($result.TimedOut) { ', stopped at the time limit' }), $([int]$result.Seconds) s, answered $($result.Steps) of $($Expect.Count) prompts]"
  $result
}

# Files that contain a secret, as UTF-8 or UTF-16 text.
function Find-Secret([string[]]$Folders) {
  $latin = [Text.Encoding]::GetEncoding(28591)
  $needles = @(foreach ($secret in $Secrets) { $latin.GetString([Text.Encoding]::UTF8.GetBytes($secret)); $latin.GetString([Text.Encoding]::Unicode.GetBytes($secret)) })
  $found = @{ Read = 0; Skipped = 0; Hits = @() }
  foreach ($file in Get-ChildItem -LiteralPath @($Folders | Where-Object { Test-Path -LiteralPath $_ }) -Recurse -Force -File -ErrorAction SilentlyContinue) {
    if ($file.Length -gt 50MB) { $found.Skipped++; continue }
    try { $content = $latin.GetString([IO.File]::ReadAllBytes($file.FullName)) } catch { $found.Skipped++; continue }
    $found.Read++
    if (@($needles | Where-Object { $content.IndexOf($_, [StringComparison]::Ordinal) -ge 0 }).Count) { $found.Hits += $file.FullName }
  }
  $found
}

try {
  Write-StartingState
  if (-not (Get-Service sshd -ErrorAction SilentlyContinue)) { Enable-WindowsUpdate }
  Invoke-Check 'setup-remote.ps1 prepares the machine as the image ships it' '' {
    $run = Invoke-SetupRemote @('-Yes') $InstallLimit
    Assert-That ($run.Code -eq 0) "exit $($run.Code)$(if ($run.TimedOut) { ', time limit' })"
    "exit 0 in $([int]$run.Seconds) s; rule: $(Format-Rule (Get-RuleFact))"
  }
  $noServer = if (-not (Test-SshdRunning)) { 'the SSH server does not run' }
  if (-not $noServer) {
    Write-Fact 'groups that sshd lets in' $(Get-Content (Join-Path $SshData 'sshd_config') | Where-Object { $_ -match '^\s*(Allow|Deny)(Groups|Users)' })
    $fingerprint = Get-HostFingerprint
    $password = New-Secret
    $wrong = New-Secret
    New-TrialAccount $Account $password
    # The password policy of the machine may forbid such an account; that must not stop the other checks.
    $blankFault = try { New-TrialAccount $BlankAccount '' } catch { "the account could not be created: $($_.Exception.Message)" }
    Add-Type -Path (Join-Path $PSScriptRoot 'trial-tools.cs') -OutputAssembly $Askpass -OutputType ConsoleApplication
    New-TrialRepository
    Reset-Connection
    New-Item -ItemType Directory $SshHome | Out-Null
    [IO.File]::WriteAllText($Config, $OwnConfig)
  }

  # ---------- B: administrator account ----------

  Invoke-Check 'administrator: --setup --dry-run changes nothing and asks nothing' $noServer {
    $before = @(Get-Footprint)
    $run = Invoke-Runthere @('--setup', $Target, '--dry-run') $wrong
    Assert-That ($run.Code -eq 0 -and (Get-Question) -eq 'none') "exit $($run.Code), questions: $(Get-Question)"
    Assert-Unchanged $before
    'exit 0, no question'
  }

  Invoke-Check 'administrator: --setup with the password (given by a helper program)' $noServer {
    $run = Invoke-Runthere @('--setup', $Target, '--yes') $password
    Assert-That ($run.Code -eq 0 -and (Get-Question) -eq 'host-key,password') "exit $($run.Code), questions: $(Get-Question)"
    $script:isConnected = $true
    "exit 0, questions: $(Get-Question)"
  }
  $noSetup = if ($noServer) { $noServer } elseif (-not $isConnected) { '--setup did not succeed' }

  Invoke-Check 'administrator: shared key file has one key, right owner, access only for SYSTEM and Administrators' $noSetup { Assert-AdminKey "$KeyFile.pub" }

  Invoke-Check 'administrator: no key in the personal file of the account' $noSetup {
    Assert-That (-not (Test-Path "$env:SystemDrive\Users\$Account\.ssh\authorized_keys")) 'it exists'
    'the personal file does not exist'
  }

  Invoke-Check 'the config lines of the user stay, with a backup' $noSetup {
    $now = [IO.File]::ReadAllText($Config)
    $backups = @(Get-ChildItem $SshHome -File | Where-Object Name -like 'config.?*')
    Assert-That ($now.StartsWith($OwnConfig) -and $now.Length -gt $OwnConfig.Length) 'the old lines changed'
    Assert-That ($backups.Count -eq 1 -and [IO.File]::ReadAllText($backups[0].FullName) -eq $OwnConfig) "$($backups.Count) backups"
    "$($now.Length - $OwnConfig.Length) characters added, 1 backup"
  }

  Invoke-Check 'login with the alias' $noSetup { Assert-AliasLogin }

  Invoke-Check 'second --setup needs no password and changes nothing' $noSetup {
    $before = @(Get-Footprint)
    $run = Invoke-Runthere @('--setup', $Target, '--yes') $wrong
    $done = [regex]::Matches($run.Text, [regex]::Escape($Text.Done)).Count
    $named = @('passwordless login', 'ssh configuration' | Where-Object { $run.Text.Contains("$($_): $($Text.Done)") }).Count
    $open = $run.Text.Contains('will be ')
    Assert-That ($run.Code -eq 0 -and $done -eq 2 -and $named -eq 2 -and -not $open -and (Get-Question) -eq 'none') "exit $($run.Code), $done steps already done, $named of 2 expected names, open step: $open, questions: $(Get-Question)"
    Assert-Unchanged $before
    'login and configuration already done, no open step, no question'
  }

  Invoke-Check '--doctor finds no error' $noSetup {
    $run = Invoke-Runthere @('--doctor')
    $summary = @($run.Text -split "`n" | Where-Object { $_ -match '^summary:' })
    Assert-That ($run.Code -eq 0 -and $summary.Count -eq 1) "exit $($run.Code) $summary"
    "$summary"
  }

  Invoke-Check "a real job: uncommitted file sent, exit code $JobExitCode comes back" $noSetup {
    $run = Invoke-Runthere @('node', 'job.js') '' 240
    Assert-That ($run.Code -eq $JobExitCode -and $run.Text -match "TRIAL uncommitted $Account\b") "exit $($run.Code)"
    "exit $($run.Code), ran as $Account in $([int]$run.Seconds) s"
  }

  # ---------- B: the key file way ----------

  Invoke-Check '-PublicKeyFile refuses a private key and changes nothing' $noServer {
    Reset-Connection
    New-Item -ItemType Directory $SshHome | Out-Null
    $made = Invoke-Program "$SshBin\ssh-keygen.exe" @('-q', '-t', 'ed25519', '-N', '', '-C', 'trial', '-f', $KeyFile) 20 -Quiet
    Assert-That ($made.Code -eq 0) "ssh-keygen: $($made.Text)"
    $before = @(Get-Footprint)
    $run = Invoke-SetupRemote @('-PublicKeyFile', $KeyFile, '-Yes')
    Assert-That ($run.Code -eq 1) "exit $($run.Code), expected 1"
    Assert-Unchanged $before
    'exit 1'
  }

  Invoke-Check '-PublicKeyFile adds the key once, with the right owner and access' $noServer {
    $first = Invoke-SetupRemote @('-PublicKeyFile', "$KeyFile.pub", '-Yes')
    $second = Invoke-SetupRemote @('-PublicKeyFile', "$KeyFile.pub", '-Yes')
    $isDone = -not @(Get-PlanLine $second.Text | Where-Object { -not $_.EndsWith("($($Text.Done))") }).Count
    Assert-That ($first.Code -eq 0 -and $second.Code -eq 0 -and $isDone) "exit $($first.Code) and $($second.Code), second run all done: $isDone"
    $evidence = Assert-AdminKey "$KeyFile.pub"
    $script:hasKeyFile = $true
    $evidence
  }
  $noKeyFile = if ($noServer) { $noServer } elseif (-not $hasKeyFile) { 'the key was not added' }

  Invoke-Check 'after -PublicKeyFile, --setup asks only about the host key, never for a password' $noKeyFile {
    $run = Invoke-Runthere @('--setup', $Target, '--yes') $wrong
    Assert-That ($run.Code -eq 0 -and (Get-Question) -eq 'host-key') "exit $($run.Code), questions: $(Get-Question)"
    $script:hasAlias = $true
    Assert-AliasLogin
  }

  Invoke-Check 'administrator account WITHOUT a password logs in with the key' $(if ($noKeyFile) { $noKeyFile } elseif ($blankFault) { $blankFault } elseif (-not $hasAlias) { 'no alias' }) {
    $login = Invoke-Program "$SshBin\ssh.exe" @('-n', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=15', '-l', $BlankAccount, $Alias, 'whoami') 45 -Quiet
    Assert-That ($login.Code -eq 0 -and $login.Text -match "\\$BlankAccount\b") "exit $($login.Code): $($login.Text.Trim())"
    'exit 0'
  }

  # ---------- C: typed into a pseudo terminal ----------

  $hostKeyPrompt = if ($fingerprint) { [regex]::Escape($fingerprint) + '[\s\S]*' + $Text.HostKey }

  Invoke-Check 'pseudo terminal (typed by a program, no human hand): wrong password three times' $noServer {
    Reset-Connection
    $run = Invoke-Terminal @('--setup', $Target) @($Text.Approval, $hostKeyPrompt, $Text.Password, $Text.Password, $Text.Password) @('y', 'yes', $wrong, $wrong, $wrong)
    $evidence = "exit $($run.Code), answered $($run.Steps) of 5 prompts, config written: $(Test-Path $Config), key file on the other side: $(Test-Path $AdminKeys)"
    Assert-That (-not $run.TimedOut -and $run.Code -eq 255 -and $run.Steps -eq 5 -and -not (Test-Path $Config) -and -not (Test-Path $AdminKeys)) $evidence
    Assert-That (-not $run.Text.Contains($wrong)) 'the typed password is visible on the screen'
    $evidence
  }

  Invoke-Check 'pseudo terminal (typed by a program, no human hand): approval, host key and right password' $noServer {
    Reset-Connection
    $run = Invoke-Terminal @('--setup', $Target) @($Text.Approval, $hostKeyPrompt, $Text.Password) @('y', 'yes', $password)
    Assert-That (-not $run.TimedOut -and $run.Code -eq 0 -and $run.Steps -eq 3) "exit $($run.Code), answered $($run.Steps) of 3 prompts"
    Assert-That (-not $run.Text.Contains($password)) 'the typed password is visible on the screen'
    $null = Assert-AdminKey "$KeyFile.pub"
    "exit 0, 3 of 3 prompts, password not visible; $(Assert-AliasLogin)"
  }

  # ---------- Secrets ----------

  Invoke-Check 'the passwords are in no file of the trial' $noServer {
    $folders = @($env:RUNNER_TEMP, $Root, $SshData, "$env:SystemDrive\Users\$Account") + @(Get-ChildItem $env:USERPROFILE -Directory -Force -Filter '.ssh*' | ForEach-Object FullName)
    $scan = Find-Secret $folders
    Assert-That (-not $scan.Hits.Count) "found in: $($scan.Hits -join ', ')"
    Assert-That ($scan.Read -gt 50) "only $($scan.Read) files read"
    "$($scan.Read) files read, $($scan.Skipped) not readable or too large"
  }
  Invoke-Check 'the passwords are in no output line' $noServer {
    Assert-That (-not $LeakedToOutput) 'a line contained one (it was replaced before printing)'
    'no line had to be cleaned'
  }
} catch {
  $script:reason = "$($_.Exception.Message) (line $($_.InvocationInfo.ScriptLineNumber))"
  Invoke-Check 'the trial ran to its end' '' { throw $reason }
} finally {
  foreach ($name in $Account, $BlankAccount) { Remove-LocalUser $name -ErrorAction SilentlyContinue }
}
exit (Write-Summary 'accounts')
