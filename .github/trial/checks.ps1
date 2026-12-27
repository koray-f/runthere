# Output, checks and running programs. Changes nothing on the machine. The caller sets $ErrorActionPreference and $Work. ASCII only (Windows PowerShell 5.1).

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
