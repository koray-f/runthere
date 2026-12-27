# Trial of real runs over a real ssh: package installation, two runs at once, Ctrl+C and a lost connection. ASCII only (Windows PowerShell 5.1).
# Needs an SSH alias that already works (RUNTHERE_HOST, default "runthere"). Changes no system setting, so it also runs between two computers.
# On the remote machine it creates only folders whose names start with "runthere-trial-" and removes them at the end; the lines in runthere-log stay.
param([string[]]$Parts = @('packages', 'parallel', 'cancel', 'drop', 'cancel-any', 'drop-any'), [int]$Rounds = 3, [string]$WorkFolder = '', [int[]]$Moments = @(300, 900, 1500, 2100, 2700, 3300, 3900, 4500), [switch]$Keep)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
if ($Parts.Count -eq 1) { $Parts = $Parts[0] -split ',' }

$Root = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).ProviderPath
$Stamp = "runthere-trial-$(Get-Date -Format 'HHmmss')-$PID"
if (-not $WorkFolder) { $WorkFolder = if ($env:RUNNER_TEMP) { $env:RUNNER_TEMP } else { $env:TEMP } }
$Work = Join-Path $WorkFolder $Stamp
New-Item -ItemType Directory $Work | Out-Null
$SshBin = "$env:WINDIR\System32\OpenSSH"
$env:PATH = "$SshBin;$env:PATH"
. (Join-Path $PSScriptRoot 'checks.ps1')

$Alias = if ($env:RUNTHERE_HOST) { $env:RUNTHERE_HOST } else { 'runthere' }
$Node = (Get-Command node -CommandType Application | Select-Object -First 1).Source
$Tool = Join-Path $Root 'runthere.cjs'
# No address search, and a fixed name for the work copies.
$env:RUNTHERE_ADDRESS = '-'
$env:RUNTHERE_COMPUTER = 'trial-pc'
$Apps = New-Object Collections.Generic.List[string]
$InstallsMain = 'installing packages in main copy'
$InstallsCopy = 'installing packages in this work copy'
$Links = 'dependencies same as main copy, linking node_modules'
$script:markCount = 0

# ---------- The project that is sent ----------

function Invoke-Git([string]$Folder, [string[]]$Arguments) {
  $git = Invoke-Program 'git.exe' $Arguments 30 $Folder -Quiet
  Assert-That ($git.Code -eq 0) "git $Arguments : $($git.Text)"
}
function Set-Text([string]$Folder, [string]$Text) { [IO.File]::WriteAllText("$Folder\text.txt", $Text) }
function Set-Setting([string]$Folder, [hashtable]$Setting) {
  [IO.File]::WriteAllText("$Folder\runthere.json", (@{ runthere = @{ remoteFolder = (Split-Path $Folder -Leaf) } + $Setting } | ConvertTo-Json -Depth 4))
}
# A new project, so the first run starts without a main copy. $Setting: fields of runthere.json.
function New-App([string]$Name, [hashtable]$Setting = @{}) {
  $folder = Join-Path $Work "$Stamp-$Name"
  $Apps.Add("$Stamp-$Name")
  New-Item -ItemType Directory $folder | Out-Null
  Get-ChildItem (Join-Path $PSScriptRoot 'sample') -Force | Copy-Item -Destination $folder
  Set-Text $folder 'committed'
  Set-Setting $folder $Setting
  Invoke-Git $folder @('init', '-q', '-b', 'main')
  Invoke-Git $folder @('add', '.')
  Invoke-Git $folder @('-c', 'user.name=trial', '-c', 'user.email=trial@example.invalid', 'commit', '-q', '-m', 'trial')
  $folder
}
# Finds a job among all processes and records.
function New-Mark([string]$Name) { $script:markCount++; "$Stamp-$Name-$markCount" }

# ---------- Running the tool ----------

function Get-ToolArgument([string]$Mark, [int]$Seconds, [int]$Code, [string[]]$Options = @()) { @($Tool) + $Options + @('node', 'job.js', $Mark, "$Seconds", "$Code") }
function Invoke-ToolJob([string]$Folder, [string]$Mark, [int]$Seconds, [int]$Code, [string[]]$Options = @()) {
  Write-Line "--- runthere.cjs $Options node job.js $Mark $Seconds $Code"
  Invoke-Program $Node (Get-ToolArgument $Mark $Seconds $Code $Options) 300 $Folder
}
function Start-ToolJob([string]$Folder, [string]$Mark, [int]$Seconds, [int]$Code, [string[]]$Options = @()) {
  Write-Line "--- in the background: runthere.cjs $Options node job.js $Mark $Seconds $Code"
  [Trial.Job]::Start($Node, (Join-Argument (Get-ToolArgument $Mark $Seconds $Code $Options)), $Folder, @())
}
function Complete-ToolJob($Job, [int]$Limit = 300) {
  $result = $Job.Finish($Limit)
  Write-Block $result.Text
  Write-Line "    [exit $($result.Code)$(if ($result.TimedOut) { ', stopped at the time limit' }), $([int]$result.Seconds) s]"
  $result
}

function Invoke-Remote([string]$Command) {
  $answer = Invoke-Program "$SshBin\ssh.exe" @('-n', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=15', $Alias, $Command) 60 -Quiet
  Assert-That ($answer.Code -eq 0) "remote question failed (exit $($answer.Code)): $($answer.Text)"
  @($answer.Text -split "`n" | Where-Object { $_.Trim() })
}
# Processes of a job on the remote machine: the job itself and the process that it started.
function Get-JobProcess([string]$Mark) { @(Invoke-Remote "Get-CimInstance Win32_Process -Filter 'Name=''node.exe''' | Where-Object { `$_.CommandLine -match '(job|wait)\.js .*$Mark( |`$)' } | ForEach-Object { `$_.ProcessId }") }
# Seconds until no process of the job is left; -1: still there at the limit.
function Wait-NoJobProcess([string]$Mark, [int]$Limit) {
  $clock = [Diagnostics.Stopwatch]::StartNew()
  while (@(Get-JobProcess $Mark).Count) { if ($clock.Elapsed.TotalSeconds -gt $Limit) { return -1 }; Start-Sleep -Milliseconds 500 }
  [int]$clock.Elapsed.TotalSeconds
}
# The finished record of a job in the run log.
function Get-Record([string]$Folder, [string]$Mark, [int]$Limit = 0) {
  $clock = [Diagnostics.Stopwatch]::StartNew()
  while ($true) {
    $history = Invoke-Program $Node @($Tool, '--history', '--raw', '--limit', '100') 60 $Folder -Quiet
    $lines = @($history.Text -split "`n" | Where-Object { $_.StartsWith('{') -and $_ -match "$Mark( |"")" } | ForEach-Object { ConvertFrom-Json $_ })
    $record = $lines | Where-Object event -eq 'finished' | Select-Object -Last 1
    if ($record -or $clock.Elapsed.TotalSeconds -ge $Limit) { return $record }
    Start-Sleep -Seconds 1
  }
}
function Format-Record($Record) { if ($Record) { "log: state=$(if ($Record.state) { $Record.state } else { '-' }) exit=$($Record.exit)" } else { 'log: no finished record' } }

function Get-Slot([string]$Output) { if ($Output -match 'runthere: work copy (\S+)') { $Matches[1] } }
function Get-Moment([string]$Output, [string]$Word, [string]$Mark) { if ($Output -match "$Word $Mark at=(\d+)") { [long]$Matches[1] } else { [long]0 } }

# A run after a disturbed one: right state, right exit code, nothing left over.
function Assert-NextRun([string]$Folder) {
  $mark = New-Mark 'next'
  Set-Text $Folder $mark
  $next = Invoke-ToolJob $Folder $mark 1 5
  Assert-That ($next.Code -eq 5 -and $next.Text -match "JOB-END $mark at=\d+ text=$mark ") "the next run ended with exit $($next.Code)"
  "next run right in $([int]$next.Seconds) s"
}

# ---------- Packages ----------

function Test-Packages([int]$Round) {
  $folder = New-App "packages$Round"
  $runs = @(
    @{ Name = 'first run installs packages'; Says = $InstallsMain; Not = $InstallsCopy; Before = { } }
    @{ Name = 'second run without a change installs nothing'; Says = ''; Not = 'installing|linking'; Before = { } }
    @{ Name = 'only the code changed: installs nothing'; Says = ''; Not = 'installing|linking'; Before = { Set-Text $folder 'changed' } }
    @{ Name = 'the lock file changed: the work copy gets its own packages'; Says = $InstallsCopy; Not = $InstallsMain; Before = { [IO.File]::AppendAllText("$folder\package-lock.json", "`n") } }
    @{ Name = 'the same changed lock file again: installs nothing'; Says = ''; Not = 'installing|linking'; Before = { } }
    @{ Name = 'the old lock file is back: linked to the main copy again'; Says = $Links; Not = 'installing'; Before = { Copy-Item (Join-Path $PSScriptRoot 'sample\package-lock.json') $folder } }
  )
  foreach ($run in $runs) {
    Invoke-Check "packages, round ${Round}: $($run.Name)" '' {
      & $run.Before
      $mark = New-Mark 'packages'
      $result = Invoke-ToolJob $folder $mark 0 3
      Assert-That ($result.Code -eq 3) "exit $($result.Code)"
      Assert-That ($result.Text -match "JOB-END $mark at=\d+ text=$([IO.File]::ReadAllText("$folder\text.txt")) package=ms:2d") 'the job did not see the code or the package'
      Assert-That ($result.Text.Contains($run.Says) -and $result.Text -notmatch $run.Not) 'unexpected installation'
      "exit 3, package found, $([int]$result.Seconds) s"
    }
  }
}

# ---------- Two runs at once ----------

function Test-Pair([string]$Name, [string]$First, [string]$Second) {
  Invoke-Check $Name '' {
    $marks = (New-Mark 'pair'), (New-Mark 'pair')
    Set-Text $First 'one'
    if ($Second -ne $First) { Set-Text $Second 'two' }
    $texts = 'one', $(if ($Second -ne $First) { 'two' } else { 'one' })
    $jobs = (Start-ToolJob $First $marks[0] 12 3), (Start-ToolJob $Second $marks[1] 12 4)
    $results = @($jobs | ForEach-Object { Complete-ToolJob $_ })
    for ($i = 0; $i -lt 2; $i++) {
      Assert-That ($results[$i].Code -eq 3 + $i) "run $($i + 1) ended with exit $($results[$i].Code)"
      Assert-That ($results[$i].Text -match "JOB-END $($marks[$i]) at=\d+ text=$($texts[$i]) package=ms:2d") "run $($i + 1) saw a wrong state"
      Assert-That (-not $results[$i].Text.Contains($marks[1 - $i])) "run $($i + 1) shows output of the other one"
    }
    $slots = @($results | ForEach-Object { Get-Slot $_.Text })
    Assert-That ($slots[0] -and $slots[1] -and $slots[0] -ne $slots[1]) "work copies: $slots"
    $starts = 0, 1 | ForEach-Object { Get-Moment $results[$_].Text 'JOB-START' $marks[$_] }
    $ends = 0, 1 | ForEach-Object { Get-Moment $results[$_].Text 'JOB-END' $marks[$_] }
    $overlap = [math]::Round((($ends | Measure-Object -Minimum).Minimum - ($starts | Measure-Object -Maximum).Maximum) / 1000, 1)
    Assert-That ($overlap -gt 0) "the commands did not run at the same time ($overlap s)"
    "exit 3 and 4, own code each, copies $($slots -join ' and '), $overlap s at the same time"
  }
}
function Test-Parallel([int]$Round) {
  $folder = New-App "parallel$Round"
  $other = "$folder-second"
  Invoke-Git $folder @('worktree', 'add', '-q', '-b', 'second', $other)
  Set-Setting $folder @{}
  Copy-Item "$folder\runthere.json" $other
  Test-Pair "two runs at once, round ${Round}: first use, main copy and packages missing" $folder $other
  Test-Pair "two runs at once, round ${Round}: two branches, main copy ready" $folder $other
  Test-Pair "two runs at once, round ${Round}: same folder" $folder $folder
}

# ---------- Ctrl+C ----------

function Invoke-Terminal([string]$Folder, [string[]]$Arguments, [string[]]$Expect, [string[]]$Answer, [int]$Wait = 400) {
  Write-Line "--- in a pseudo terminal: $($Arguments -join ' ')"
  $result = [Trial.Terminal]::Run((Join-Argument (@($Node) + $Arguments)), $Folder, 180, $Expect, $Answer, $Wait)
  Write-Block $result.Text
  Write-Line "    [exit $($result.Code)$(if ($result.TimedOut) { ', stopped at the time limit' }), $([int]$result.Seconds) s, pressed $($result.Steps) of $($Expect.Count)]"
  $result
}
function Test-Cancel([int]$Round) {
  $ctrlC = [Trial.Terminal]::CtrlC
  Invoke-Check "Ctrl+C, round ${Round}: while the command runs" '' {
    $mark = New-Mark 'cancel'
    $run = Invoke-Terminal $cancelApp (Get-ToolArgument $mark 100 0) @("JOB-START $mark") @($ctrlC)
    $left = @(Get-JobProcess $mark).Count
    $record = Get-Record $cancelApp $mark
    $evidence = "exit $($run.Code), $left processes left, $(Format-Record $record)"
    Assert-That ($run.Steps -eq 1 -and $run.Code -eq 130 -and $run.Text.Contains('CANCELLED') -and -not $left -and $record.state -eq 'cancelled' -and $record.exit -eq 130) $evidence
    "$evidence; $(Assert-NextRun $cancelApp)"
  }
  Invoke-Check "Ctrl+C, round ${Round}: pressed twice, without waiting" '' {
    $mark = New-Mark 'cancel'
    $run = Invoke-Terminal $cancelApp (Get-ToolArgument $mark 100 0) @("JOB-START $mark", 'cancelling') @($ctrlC, $ctrlC)
    $gone = Wait-NoJobProcess $mark 30
    $record = Get-Record $cancelApp $mark 20
    $evidence = "exit $($run.Code), processes gone after $gone s, $(Format-Record $record)"
    Assert-That ($run.Code -eq 130 -and $gone -ge 0 -and $record.state -eq 'cancelled') $evidence
    "$evidence; $(Assert-NextRun $cancelApp)"
  }
  Invoke-Check "Ctrl+C, round ${Round}: during a prepare step" '' {
    $mark = New-Mark 'cancel'
    $step = New-Mark 'step'
    Set-Setting $cancelApp @{ prepare = @("node job.js $step 100 0") }
    try { $run = Invoke-Terminal $cancelApp (Get-ToolArgument $mark 1 0) @("JOB-START $step") @($ctrlC) } finally { Set-Setting $cancelApp @{} }
    $left = @(Get-JobProcess $step).Count
    $record = Get-Record $cancelApp $mark
    $evidence = "exit $($run.Code), $left processes left, $(Format-Record $record)"
    Assert-That ($run.Steps -eq 1 -and $run.Code -eq 130 -and -not $run.Text.Contains("JOB-START $mark") -and -not $left -and $record.state -eq 'cancelled') $evidence
    "$evidence, command not started; $(Assert-NextRun $cancelApp)"
  }
}

# At any moment. Before the tool starts the run on the remote machine, Ctrl+C ends it like any program (Windows code 0xC000013A);
# afterwards it cancels the run and ends with 130. In both cases nothing may go on behind the back of the user.
function Test-CancelAny([int]$Round) {
  foreach ($wait in $Moments) {
    Invoke-Check "Ctrl+C after $wait ms, round $Round" '' {
      $mark = New-Mark 'any'
      Set-Text $anyCancelApp $mark
      $run = Invoke-Terminal $anyCancelApp (Get-ToolArgument $mark 100 0) @('') @([Trial.Terminal]::CtrlC) $wait
      $left = @(Get-JobProcess $mark).Count
      $record = Get-Record $anyCancelApp $mark
      $evidence = "exit $($run.Code), $left processes left, $(Format-Record $record)"
      $isTrue = switch ($run.Code) { 130 { -not $record -or $record.state -eq 'cancelled' } -1073741510 { -not $record -and -not $run.Text.Contains('JOB-START') } default { $false } }
      Assert-That ($isTrue -and -not $left) $evidence
      $evidence
    }
  }
  Invoke-Check "Ctrl+C at many moments, round ${Round}: the next run" '' { Assert-NextRun $anyCancelApp }
}

# ---------- Lost connection ----------

# Ends the ssh that carries this run, and nothing else: a child of our own process whose command line names a script of the tool.
function Stop-Connection($Job) {
  $ssh = @(Get-CimInstance Win32_Process -Filter "ParentProcessId=$($Job.Id)" | Where-Object { $_.Name -eq 'ssh.exe' -and $_.CommandLine -match 'runthere-run-' })
  Assert-That ($ssh.Count -eq 1) "$($ssh.Count) ssh processes found"
  Stop-Process -Id $ssh[0].ProcessId -Force
}
function Test-Drop([int]$Round) {
  Invoke-Check "lost connection, round ${Round}: the run does not finish within the grace time" '' {
    $mark = New-Mark 'drop'
    $job = Start-ToolJob $dropApp $mark 100 0 @('--grace', '10')
    $seen = $job.WaitFor("JOB-START $mark", 120)
    if ($seen) { Stop-Connection $job }
    $run = Complete-ToolJob $job
    Assert-That $seen 'the job did not start'
    $still = @(Get-JobProcess $mark).Count
    $gone = Wait-NoJobProcess $mark 40
    $record = Get-Record $dropApp $mark 20
    $evidence = "exit $($run.Code), $still processes right after it, gone after $gone s more, $(Format-Record $record)"
    Assert-That ($run.Code -eq 122 -and $run.Text.Contains('RESULT UNKNOWN') -and $still -and $gone -ge 0 -and $record.state -eq 'interrupted' -and $record.exit -eq 122) $evidence
    "$evidence; $(Assert-NextRun $dropApp)"
  }
  Invoke-Check "lost connection, round ${Round}: the run finishes within the grace time, another one starts meanwhile" '' {
    $mark = New-Mark 'drop'
    Set-Text $dropApp 'before'
    $job = Start-ToolJob $dropApp $mark 25 6 @('--grace', '90')
    $seen = $job.WaitFor("JOB-START $mark", 120)
    if ($seen) { Stop-Connection $job }
    $run = Complete-ToolJob $job
    Assert-That $seen 'the job did not start'
    $next = Assert-NextRun $dropApp
    $record = Get-Record $dropApp $mark 60
    $evidence = "exit $($run.Code), $(Format-Record $record)"
    Assert-That ($run.Code -eq 122 -and $run.Text.Contains('RESULT UNKNOWN') -and $record.exit -eq 6 -and -not $record.state) $evidence
    $shown = Invoke-Program $Node @($Tool, '--show-output', $record.id) 60 $dropApp
    Assert-That ($shown.Text -match "JOB-END $mark at=\d+ text=before ") 'the saved output does not have the last line of the job'
    $left = @(Get-JobProcess $mark).Count
    Assert-That (-not $left) "$left processes left"
    "$evidence, output saved to its end; $next"
  }
  Invoke-Check "lost connection, round ${Round}: during a prepare step" '' {
    $mark = New-Mark 'drop'
    $step = New-Mark 'step'
    Set-Setting $dropApp @{ prepare = @("node job.js $step 100 0") }
    try {
      $job = Start-ToolJob $dropApp $mark 1 0 @('--grace', '5')
      $seen = $job.WaitFor("JOB-START $step", 120)
      if ($seen) { Stop-Connection $job }
      $run = Complete-ToolJob $job
    } finally { Set-Setting $dropApp @{} }
    Assert-That $seen 'the step did not start'
    $gone = Wait-NoJobProcess $step 40
    $record = Get-Record $dropApp $mark 20
    $evidence = "exit $($run.Code), step gone after $gone s, $(Format-Record $record)"
    Assert-That ($run.Code -eq 122 -and $gone -ge 0 -and $record.state -eq 'interrupted') $evidence
    "$evidence; $(Assert-NextRun $dropApp)"
  }
}

# At any moment. The answer must be true: the code of the job only if it ended, 125 and 255 only if it never ran.
function Test-DropAny([int]$Round) {
  foreach ($wait in $Moments) {
    Invoke-Check "connection lost after $wait ms, round $Round" '' {
      $mark = New-Mark 'any'
      Set-Text $anyDropApp $mark
      $job = Start-ToolJob $anyDropApp $mark 1 6 @('--grace', '20')
      Start-Sleep -Milliseconds $wait
      $victim = Get-CimInstance Win32_Process -Filter "ParentProcessId=$($job.Id)" | Where-Object { $_.Name -in 'ssh.exe', 'scp.exe' } | Select-Object -First 1
      if ($victim) { Stop-Process -Id $victim.ProcessId -Force -ErrorAction SilentlyContinue }
      $run = Complete-ToolJob $job
      $gone = Wait-NoJobProcess $mark 40
      $record = Get-Record $anyDropApp $mark $(if ($run.Code -eq 122) { 10 } else { 3 })
      $evidence = "$(if ($victim) { "$($victim.Name) stopped" } else { 'no connection at that moment' }), exit $($run.Code), $(Format-Record $record)"
      $ended = $run.Text -match "JOB-END $mark"
      $isTrue = switch ($run.Code) { 6 { $record.exit -eq 6 } 122 { $true } { $_ -in 125, 255 } { -not $ended -and -not ($record -and $record.exit -eq 6) } default { $false } }
      Assert-That ($isTrue -and $gone -ge 0 -and ($victim -or $run.Code -eq 6)) $evidence
      $evidence
    }
  }
  Invoke-Check "connection lost at many moments, round ${Round}: the next run" '' { Assert-NextRun $anyDropApp }
}

# ---------- The end ----------

# Only folders of this trial. The link to the packages goes first, otherwise the packages behind it would be deleted.
function Remove-RemoteApp([string]$Name) {
  Assert-That ($Name -match '^runthere-trial-\d{6}-\d+-[a-z]+\d*$') "unexpected name $Name"
  Invoke-Remote ("`$b = Join-Path `$env:USERPROFILE '$Name'; Get-ChildItem `$b-work -Directory -ErrorAction SilentlyContinue | ForEach-Object { `$n = Join-Path `$_.FullName 'node_modules'; " +
    "if ((Test-Path `$n) -and ((Get-Item `$n -Force).Attributes -band 1024)) { cmd /c rmdir `$n } }; " +
    "foreach (`$p in `$b, ""`$b-work"", ""`$b.lock"", ""`$b.install"") { if (Test-Path `$p) { Remove-Item -LiteralPath `$p -Recurse -Force } }; Get-ChildItem `$env:USERPROFILE -Filter '$Name*' | ForEach-Object Name")
}
function Get-LeftScript { @(Invoke-Remote "Get-ChildItem `$env:USERPROFILE -Filter 'runthere-*' -File | Where-Object { `$_.Name -match '^runthere-(run-.*|.*\.(bundle|package))`$' } | ForEach-Object Name") }

try {
  Write-Fact 'remote machine' (Invoke-Remote '$o = Get-CimInstance Win32_OperatingSystem; "$($o.Caption) $($o.Version), node $(node --version), $(git --version)"')
  Write-Fact 'this computer' "$((Get-CimInstance Win32_OperatingSystem).Caption), node $(& $Node --version), rounds $Rounds"
  $scriptsBefore = @(Get-LeftScript)
  if ($Parts -contains 'cancel') { $cancelApp = New-App 'cancel' }
  if ($Parts -contains 'drop') { $dropApp = New-App 'drop' }
  if ($Parts -contains 'cancel-any') { $anyCancelApp = New-App 'anycancel' }
  if ($Parts -contains 'drop-any') { $anyDropApp = New-App 'anydrop' }
  # The first use takes longer; the moments below are meant for a machine that knows the project.
  foreach ($app in @($anyCancelApp, $anyDropApp | Where-Object { $_ })) { Invoke-Check "first run of $(Split-Path $app -Leaf)" '' { Assert-NextRun $app } }
  for ($round = 1; $round -le $Rounds; $round++) {
    if ($Parts -contains 'packages') { Test-Packages $round }
    if ($Parts -contains 'parallel') { Test-Parallel $round }
    if ($Parts -contains 'cancel') { Test-Cancel $round }
    if ($Parts -contains 'drop') { Test-Drop $round }
    if ($Parts -contains 'cancel-any') { Test-CancelAny $round }
    if ($Parts -contains 'drop-any') { Test-DropAny $round }
  }
  # An interrupted transfer may leave files; a later run deletes them after 24 hours.
  $interrupts = if (@($Parts -like '*-any').Count) { 'transfers were interrupted on purpose' }
  Invoke-Check 'no temporary script or package is left on the remote machine' $interrupts {
    # A run of someone else may be active: its files disappear by themselves.
    $left = @(Get-LeftScript | Where-Object { $_ -notin $scriptsBefore })
    for ($i = 0; $left.Count -and $i -lt 30; $i++) { Start-Sleep -Seconds 2; $now = @(Get-LeftScript); $left = @($left | Where-Object { $_ -in $now }) }
    Assert-That (-not $left.Count) "left: $($left -join ', ')"
    'nothing left'
  }
  if (-not $Keep) {
    Invoke-Check 'the folders of the trial can be removed' '' {
      $left = @($Apps | ForEach-Object { Remove-RemoteApp $_ })
      Assert-That (-not $left.Count) "left: $($left -join ', ')"
      "$($Apps.Count) projects removed"
    }
  }
} catch {
  $script:reason = "$($_.Exception.Message) (line $($_.InvocationInfo.ScriptLineNumber))"
  Invoke-Check 'the trial ran to its end' '' { throw $reason }
}
exit (Write-Summary 'runs')
