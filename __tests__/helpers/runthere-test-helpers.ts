import { execFileSync, spawn, spawnSync, type StdioOptions } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import * as runthere from '../../runthere.cjs'
import { cleanGitEnv } from './clean-git-env'

/** Shared helpers of the `__tests__/runthere*.test.ts` files. No `expect` here: assertions stay in the test file. */
export const CLEAN_ENV = cleanGitEnv()
/** Slot n of a computer on the remote machine (default: the name of this computer; the remote script uses it when no meta is given). */
export const slotDir = (home: string, n: number, computer: string = runthere.computerName()) => path.join(home, 'project-work', `${runthere.slotPrefix(computer)}${n}`)
export const IS_WINDOWS = process.platform === 'win32'
export const SHA = 'a'.repeat(40)

export function sh(cwd: string, args: string[], input?: string): string {
  return execFileSync('git', args, { cwd, env: CLEAN_ENV, encoding: 'utf8', input }).trim()
}

export function newRepo(dir: string): string {
  fs.mkdirSync(dir, { recursive: true })
  sh(dir, ['init', '-q', '-b', 'main'])
  sh(dir, ['config', 'user.name', 'Test'])
  sh(dir, ['config', 'user.email', 'sample@example.invalid'])
  sh(dir, ['config', 'core.autocrlf', 'false'])
  fs.writeFileSync(path.join(dir, 'a.txt'), 'one\n')
  fs.writeFileSync(path.join(dir, 'package-lock.json'), '{"v":1}\n')
  sh(dir, ['add', '-A'])
  sh(dir, ['commit', '-q', '-m', 'initial'])
  return dir
}

const remoteArgs = (home: string, script: string, name = 'body') => {
  const file = path.join(home, `${name}.ps1`)
  fs.writeFileSync(file, `\uFEFF${script}`, 'utf8')
  return ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file]
}

/**
 * 1 = PowerShell itself failed or the process was killed from outside; the rest are the own codes of the tool. Unless the caller
 * lists them in `codes`, they are not expected.
 */
const UNEXPECTED_CODES = [1, runthere.TIMEOUT_EXIT_CODE, runthere.UNKNOWN_EXIT_CODE, runthere.INFRA_EXIT_CODE, runthere.CANCEL_EXIT_CODE]
const MAX_COMMAND_CODE = 120
const TAIL_LINES = 15
const tail = (text: string | null) => (text ?? '(not captured)').trimEnd().split(/\r?\n/).slice(-TAIL_LINES).join('\n') || '(empty)'

/**
 * Runs the remote script on this computer: USERPROFILE is a temporary folder and the bundle file is put there (as scp does).
 * codes: the expected exit codes. Without them the own code of the command (0-120, except 1) is accepted. On an unexpected code it
 * fails with the last lines of stderr.
 */
export function runRemoteLocally(home: string, script: string, { codes, stdio = 'pipe' }: { codes?: readonly number[]; stdio?: StdioOptions } = {}) {
  const run = spawnSync('powershell', remoteArgs(home, script), {
    encoding: 'utf8',
    env: { ...CLEAN_ENV, USERPROFILE: home },
    stdio,
    timeout: 120_000,
    // Its own console: the code page (chcp) belongs to the console; test files running at the same time would change each other's
    windowsHide: true,
  })
  const { status } = run
  const expected = status !== null && (codes ? codes.includes(status) : status >= 0 && status <= MAX_COMMAND_CODE && !UNEXPECTED_CODES.includes(status))
  if (!expected) {
    throw new Error(`the remote script unexpectedly returned code ${status} (expected: ${codes?.join(', ') ?? 'the code of the command'}; signal: ${run.signal ?? 'missing'}; error: ${run.error?.message ?? 'missing'})
end of stderr:
${tail(run.stderr)}
end of stdout:
${tail(run.stdout)}`)
  }
  return run
}

/** Waits until the condition holds; the upper limit only cuts off a hang (it is smaller than PARALLEL_RUN_TIMEOUT_MS). */
export async function waitFor(ready: () => boolean, ms = 60_000): Promise<boolean> {
  const until = Date.now() + ms
  while (!ready() && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 50))
  return ready()
}

/** Starts the remote script without waiting: the test can look at its output while it runs. */
export function startRemoteLocally(home: string, script: string) {
  const child = spawn('powershell', remoteArgs(home, script, 'body-background'), { env: { ...CLEAN_ENV, USERPROFILE: home }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
  const text = { stdout: '', stderr: '' }
  child.stdout.setEncoding('utf8').on('data', (d) => { text.stdout += d })
  child.stderr.setEncoding('utf8').on('data', (d) => { text.stderr += d })
  const done = new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve) => child.on('close', (status) => resolve({ status, ...text })))
  return { done, seen: (part: string) => waitFor(() => text.stdout.includes(part)), isRunning: () => child.exitCode === null && child.signalCode === null }
}

const HOLD_LIMIT_S = 90
/**
 * Keeps a file open in a separate process; releases it when `release` is called. The time limit only keeps the process from staying
 * behind if the test fails.
 */
export async function holdFile(tmp: string, file: string, open: 'lock' | 'read') {
  const go = path.join(tmp, `release-${path.basename(file)}.txt`)
  const opened = open === 'lock' ? `[IO.File]::Open('${file}', 'OpenOrCreate', 'ReadWrite', 'None')` : `[IO.File]::OpenRead('${file}')`
  const child = spawn('powershell', ['-NoProfile', '-NonInteractive', '-Command',
    `$f = ${opened}; 'held'; $until = (Get-Date).AddSeconds(${HOLD_LIMIT_S}); while (((Get-Date) -lt $until) -and -not (Test-Path -LiteralPath '${go}')) { Start-Sleep -Milliseconds 50 }; $f.Dispose()`], { stdio: ['ignore', 'pipe', 'ignore'] })
  const holds = await new Promise<boolean>((resolve) => {
    child.stdout.once('data', () => resolve(true))
    child.once('exit', () => resolve(false))
  })
  if (!holds) throw new Error(`${file} could not be held`)
  return { release: () => fs.writeFileSync(go, ''), stop: () => child.kill(), isHolding: () => child.exitCode === null && child.signalCode === null }
}

/**
 * Fake programs (Windows only): each name becomes an .exe that passes the call on as `node <js> <name> <arguments>`. → the result of
 * the build
 */
export function buildFakePrograms(bin: string, js: string, [first, ...rest]: readonly string[]) {
  // The tail of the command line goes to node as it is (quotes are not rewritten)
  const source = `using System; using System.Diagnostics;
class P { static int Main() {
  string line = Environment.CommandLine; int i = line[0] == '"' ? line.IndexOf('"', 1) + 1 : line.IndexOf(' ');
  string tail = i < 0 ? "" : line.Substring(i);
  var p = new ProcessStartInfo(@"${process.execPath}", "\\"" + @"${js}" + "\\" " + System.IO.Path.GetFileNameWithoutExtension(Process.GetCurrentProcess().MainModule.FileName) + " " + tail);
  p.UseShellExecute = false; var c = Process.Start(p); c.WaitForExit(); return c.ExitCode; } }`
  const cs = path.join(bin, 'fake.cs')
  fs.writeFileSync(cs, `\uFEFF${source}`, 'utf8')
  return spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command',
    `Add-Type -TypeDefinition ([IO.File]::ReadAllText('${cs}')) -OutputAssembly '${path.join(bin, `${first}.exe`)}' -OutputType ConsoleApplication; ${rest.map((name) => `Copy-Item '${path.join(bin, `${first}.exe`)}' '${path.join(bin, `${name}.exe`)}'`).join('; ')}`], { encoding: 'utf8' })
}

/**
 * Fake ssh.exe / scp.exe (Windows only): the tool runs from start to end as it really is, the remote machine is the `home` folder on
 * this computer.
 * -G → hostname/port, `hostname` → machine name, `exit 0` → 0, the rest in PowerShell (as sshd does) inside home. The run is under
 * a separate process named sshd.exe; its id is in `sshd.pid`: killing it means a lost connection, and the remote script lives on (as
 * in reality).
 * check: checks the result of the compilation; the assertion (expect) stays in the calling test file, not here.
 */
export const fakeSshWith = (check: (built: { stderr: string }) => void) => (dir: string, home: string, target = { hostname: 'runthere', port: 22, machine: 'RUNTHERE' }): NodeJS.ProcessEnv => {
  // FAKE_MODE: hung = the shell question of --check and the download never get an answer (process id in hung.pid) · lost = the run
  // happens but the connection drops before its markers arrive · killed = like lost, but ssh itself is killed (exit 1) ·
  // killed-early = the same before the run · withdrawn = ssh waits until the script is withdrawn, then goes on · unreached = it
  // drops before the run · dead = unreached + the withdrawal cannot connect either · cmd = the login shell is cmd · partial = only
  // the start of the result package arrives
  const bin = path.join(dir, 'bin')
  fs.mkdirSync(bin, { recursive: true })
  const js = path.join(bin, 'fake.cjs')
  fs.writeFileSync(js, `const { spawnSync } = require('child_process'), fs = require('fs'), path = require('path')
const [program, ...args] = process.argv.slice(2)
const home = ${JSON.stringify(home)}
const last = args.at(-1)
// FAKE_PACKING: file path; written when packing starts, and packing goes on until released (connection, cancel)
if (program === 'scp' && process.env.FAKE_PACKING && args.at(-2).endsWith('.ps1')) {
  const from = 'for ($i = 0; $i -lt $resultPaths.Count; $i++) {', text = fs.readFileSync(args.at(-2), 'utf8')
  fs.writeFileSync(args.at(-2), text.replace(from, () => "[IO.File]::WriteAllText('" + process.env.FAKE_PACKING + "', ''); while ($true) { Assert-PackWanted; Start-Sleep -Milliseconds 100 }; " + from))
}
if (program === 'scp') { for (const to of [path.join(home, last.slice(last.indexOf(':') + 1)), path.join(${JSON.stringify(dir)}, 'last-script.ps1')]) fs.copyFileSync(args.at(-2), to); process.exit(0) }
if (args.includes('-G')) { console.log('hostname ${target.hostname}\\nport ${target.port}'); process.exit(0) }
if (last === 'hostname') { console.log('${target.machine}'); process.exit(0) }
if (last === 'exit 0') process.exit(0)
const mode = process.env.FAKE_MODE
// FAKE_HANG: file path; when the question of the dry run arrives, the process id is written there and no answer comes until it is
// cut
if (process.env.FAKE_HANG && last.includes('ReadToEnd')) { fs.writeFileSync(process.env.FAKE_HANG, String(process.pid)); setTimeout(() => {}, 60000); return }
fs.appendFileSync(path.join(${JSON.stringify(dir)}, 'ssh.log'), args.join(' ') + '\\n')
if (mode === 'cmd') process.exit(spawnSync('cmd', ['/d', '/s', '/c', '"' + last + '"'], { cwd: home, stdio: 'inherit', windowsVerbatimArguments: true }).status ?? 1)
if (mode === 'hung' && (last.startsWith('echo SHELL') || last.includes('CopyTo'))) { fs.writeFileSync(path.join(${JSON.stringify(dir)}, 'hung.pid'), String(process.pid)); setTimeout(() => {}, 90000); return }
const isJob = last.includes('RUNTHERE-STARTED')
if (mode === 'dead' && (isJob || last.includes('WITHDRAWN'))) process.exit(255)
if (isJob && mode === 'unreached') process.exit(255)
if (isJob && mode === 'killed-early') process.exit(1)
if (isJob && mode === 'withdrawn') {
  const script = path.join(home, /runthere-run-[0-9-]+[.]ps1/.exec(last)[0])
  for (let i = 0; i < 600 && fs.existsSync(script); i += 1) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50)
}
const isLost = isJob && ['lost', 'killed'].includes(mode)
if (mode === 'partial' && last.includes('CopyTo')) { process.stdout.write(fs.readFileSync(path.join(home, /runthere-collect-[^']+/.exec(last)[0])).subarray(0, 40)); process.exitCode = 255; return }
const shell = ['-NoProfile', '-NonInteractive', '-Command', last]
const options = { cwd: home, env: { ...process.env, USERPROFILE: home }, stdio: isLost ? 'ignore' : 'inherit' }
const res = isJob && process.env.FAKE_SSHD
  ? spawnSync(${JSON.stringify(path.join(bin, 'sshd.exe'))}, [${JSON.stringify(path.join(bin, 'sshd.cjs'))}, ...shell], options)
  : spawnSync('powershell', shell, options)
process.exit(isLost ? (mode === 'lost' ? 255 : 1) : res.status ?? 1)
`)
  fs.copyFileSync(process.execPath, path.join(bin, 'sshd.exe'))
  fs.writeFileSync(path.join(bin, 'sshd.cjs'), `const { spawn } = require('child_process')
require('fs').writeFileSync(${JSON.stringify(path.join(dir, 'sshd.pid'))}, String(process.pid))
// detached: the shell lives on when sshd dies. The node in between opens a hidden console: without one PowerShell 5.1 cannot run
// native programs
const inner = "require('child_process').spawn('powershell', process.argv.slice(1), { stdio: 'inherit', windowsHide: true }).on('close', (code) => process.exit(code))"
const child = spawn(process.env.FAKE_NODE, ['-e', inner, '--', ...process.argv.slice(2)], { stdio: ['ignore', 'pipe', 'pipe'], detached: true })
child.stdout.pipe(process.stdout); child.stderr.pipe(process.stderr)
child.on('close', (code) => { process.exitCode = code })`)
  check(buildFakePrograms(bin, js, ['ssh', 'scp']))
  const env = Object.fromEntries(Object.entries(CLEAN_ENV).filter(([k]) => k.toUpperCase() !== 'PATH'))
  return { ...env, PATH: `${bin};${process.env.PATH ?? ''}`, RUNTHERE_COMPUTER: 'PC1' } as unknown as NodeJS.ProcessEnv // ProcessEnv may require NODE_ENV in some projects
}

/**
 * A process: its id and a moment at which it is known to have been alive with that id. A process that takes over the same id later
 * started after this moment.
 */
export type Proc = { pid: number; seenAt: number }
/** Margin for the clock step (~16 ms) and the write delay. */
const CLOCK_SLACK_MS = 100
const PROCESS_QUERY_MS = 30_000
const EXIT_WAIT_MS = 10_000

/**
 * An id file written by the process itself or by the one that started it: the process was alive when it was written. [] if the file
 * is missing or still empty.
 */
export function procsIn(file: string, pick: (text: string) => string[] = (text) => text.split(/\s+/)): Proc[] {
  if (!fs.existsSync(file)) return []
  const seenAt = fs.statSync(file).mtimeMs
  return pick(fs.readFileSync(file, 'utf8')).map(Number).filter((pid) => Number.isInteger(pid) && pid > 0).map((pid) => ({ pid, seenAt }))
}

/** The script process in the proof file of the slot (run|script|start|...). */
export const scriptProc = (slot: string): Proc => {
  const [proc] = procsIn(`${slot}.proof`, (text) => text.split('|').slice(1, 2))
  if (!proc) throw new Error(`${slot}.proof could not be read`)
  return proc
}

const isPidTaken = ({ pid }: { pid: number }): boolean => {
  try {
    return process.kill(pid, 0)
  } catch {
    return false
  }
}

/**
 * The current owner of the ids: ours | foreign | closed | alive (kill requested, not ended). The owner of an id that is missing from
 * the answer could not be read. kill: only ours are killed, through their open handle.
 */
function askOwners(procs: readonly Proc[], kill: boolean): Map<number, string> {
  const list = procs.map(({ pid, seenAt }) => `'${pid}:${Math.ceil(seenAt) + CLOCK_SLACK_MS}'`).join(',')
  const end = kill ? `$p.Kill(); if ($p.WaitForExit(${EXIT_WAIT_MS})) { "$id closed" } else { "$id alive" }` : '"$id ours"'
  const run = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', `foreach ($a in @(${list})) { $id, $last = $a -split ':'
try { $p = [Diagnostics.Process]::GetProcessById([int]$id); [void]$p.Handle
if (($p.StartTime.ToUniversalTime() - [datetime]'1970-01-01').TotalMilliseconds -gt [double]$last) { "$id foreign" } else { ${end} } } catch { $null = $_ } }`], { encoding: 'utf8', timeout: PROCESS_QUERY_MS, windowsHide: true })
  if (run.status !== 0) throw new Error(`process ids could not be queried (${run.status}): ${tail(run.stderr)}`)
  return new Map(run.stdout.trim().split(/\r?\n/).filter(Boolean).map((line) => line.split(' ')).map(([pid, owner]) => [Number(pid), owner ?? '']))
}

/**
 * The ones that are alive when asked. If another process has taken over the id it counts as not alive; the extra query runs only
 * while the id is taken.
 */
export function living(procs: readonly Proc[]): Proc[] {
  const taken = procs.filter(isPidTaken)
  if (taken.length === 0) return []
  const owners = askOwners(taken, false)
  return taken.filter(({ pid }) => owners.get(pid) !== 'foreign')
}
export const alive = (proc: Proc): boolean => living([proc]).length > 0

/** Kills the processes the test started and waits for them to end. One whose id has passed to another process is left alone. */
export function killProcs(procs: readonly Proc[]) {
  const taken = procs.filter(isPidTaken)
  if (taken.length === 0) return
  const stuck = Array.from(askOwners(taken, true)).filter(([, owner]) => owner === 'alive')
  if (stuck.length > 0) throw new Error(`a killed process did not end: ${stuck.map(([pid]) => pid).join(', ')}`)
}

export type Holder = { pid: number; name: string; parent: string; why: string; command: string }
// The working folder is not in WMI, it is read from the process memory (64 bit PEB: ProcessParameters 0x20, CurrentDirectory 0x38)
const CWD_READER = `using System; using System.Runtime.InteropServices; using System.Text;
public static class Cwd {
[DllImport("kernel32.dll")] static extern IntPtr OpenProcess(int a, bool i, int p);
[DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
[DllImport("kernel32.dll")] static extern bool ReadProcessMemory(IntPtr h, IntPtr a, byte[] b, IntPtr n, out IntPtr r);
[DllImport("ntdll.dll")] static extern int NtQueryInformationProcess(IntPtr h, int c, byte[] b, int n, out int r);
static byte[] Read(IntPtr h, long a, int n) { var b = new byte[n]; IntPtr r; return ReadProcessMemory(h, new IntPtr(a), b, new IntPtr(n), out r) ? b : null; }
public static string Of(int pid) { IntPtr h = OpenProcess(0x410, false, pid); if (h == IntPtr.Zero) return "";
try { var i = new byte[48]; int r; if (NtQueryInformationProcess(h, 0, i, 48, out r) != 0) return "";
var p = Read(h, BitConverter.ToInt64(i, 8) + 0x20, 8); if (p == null) return "";
var u = Read(h, BitConverter.ToInt64(p, 0) + 0x38, 16); if (u == null) return "";
var s = Read(h, BitConverter.ToInt64(u, 8), BitConverter.ToUInt16(u, 0)); return s == null ? "" : Encoding.Unicode.GetString(s); } finally { CloseHandle(h); } } }`

/**
 * Processes that may be holding the folder: the working folder is inside it, or its name is on the command line or in the program
 * path. Slow (WMI):
 * it runs only when deleting fails and in the leak check. A process that opened a file from the folder but is none of these three is
 * not seen.
 */
export function processesUsing(dir: string, timeoutMs = PROCESS_QUERY_MS): Holder[] {
  const run = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', `$all = @{}
foreach ($p in Get-CimInstance Win32_Process) { $all[[int]$p.ProcessId] = $p }
try { Add-Type -TypeDefinition $env:CWD_READER } catch { $null = $_ }
foreach ($p in $all.Values) {
  if ($p.ProcessId -eq $PID) { continue }
  $why = @()
  if ("$($p.CommandLine) $($p.ExecutablePath)".IndexOf($env:SEARCHED, [StringComparison]::OrdinalIgnoreCase) -ge 0) { $why += 'command line' }
  $cwd = try { [Cwd]::Of([int]$p.ProcessId) } catch { '' }
  if ($cwd.IndexOf($env:SEARCHED, [StringComparison]::OrdinalIgnoreCase) -ge 0) { $why += "working folder $cwd" }
  if (-not $why.Count) { continue }
  $up = $all[[int]$p.ParentProcessId]
  $fields = @($p.ProcessId, $p.Name, $(if ($up) { "$($up.Name) $($up.ProcessId)" } else { "closed $($p.ParentProcessId)" }), ($why -join ', '), $p.CommandLine)
  ($fields | ForEach-Object { "$_" -creplace '[^\\x20-\\x7E]', '?' }) -join [char]9
}`], { encoding: 'utf8', timeout: timeoutMs, windowsHide: true, env: { ...CLEAN_ENV, SEARCHED: path.basename(dir), CWD_READER } })
  return (run.stdout ?? '').split(/\r?\n/).filter(Boolean).map((line) => {
    const [pid, name = '', parent = '', why = '', command = ''] = line.split('\t')
    return { pid: Number(pid), name, parent, why, command }
  })
}

/**
 * Starts the command (node arguments) in its own hidden console and sends a real Ctrl+C to that console once the `ready` file
 * exists.
 */
export function runWithCtrlC(tmp: string, cwd: string, args: string, ready: string, env: NodeJS.ProcessEnv): { status: number | null; stderr: string } {
  const errFile = path.join(tmp, 'err.txt')
  const file = path.join(tmp, 'ctrlc.ps1')
  fs.writeFileSync(file, `\uFEFFAdd-Type -Name C -Namespace K -MemberDefinition '[DllImport("kernel32.dll")] public static extern bool FreeConsole();[DllImport("kernel32.dll")] public static extern bool AttachConsole(int p);[DllImport("kernel32.dll")] public static extern bool SetConsoleCtrlHandler(IntPtr h, bool add);[DllImport("kernel32.dll")] public static extern bool GenerateConsoleCtrlEvent(int e, int g);'
# under ssh Ctrl+C starts as ignored and is inherited by the child: enable it first
[void][K.C]::SetConsoleCtrlHandler([IntPtr]::Zero, $false)
$p = Start-Process -FilePath '${process.execPath}' -ArgumentList '${args}' -WorkingDirectory '${cwd}' -WindowStyle Hidden -PassThru -RedirectStandardError '${errFile}'
$null = $p.Handle
for ($i = 0; ($i -lt 300) -and -not (Test-Path '${ready}'); $i++) { Start-Sleep -Milliseconds 100 }
Start-Sleep -Milliseconds 500
[void][K.C]::FreeConsole(); [void][K.C]::AttachConsole($p.Id); [void][K.C]::SetConsoleCtrlHandler([IntPtr]::Zero, $true)
[void][K.C]::GenerateConsoleCtrlEvent(0, 0)
[void]$p.WaitForExit(40000)
exit $p.ExitCode`)
  const { status } = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file], { encoding: 'utf8', env, timeout: 80_000 })
  return { status, stderr: fs.readFileSync(errFile, 'utf8') }
}

// two PowerShell processes start at once; jest's default of 5 s is not enough on a weak computer
export const PARALLEL_RUN_TIMEOUT_MS = 120_000

type JobDirs = { tmp: string; home: string; repo: string }

const JOB_DIR_PREFIX = 'runthere-log-'
/**
 * The mark that this helper created the folder; it holds the process that did. Leftover collection does not touch a folder without
 * the mark.
 */
export const OWNER_FILE = '.runthere-test-owner.json'
const STALE_DIR_MS = 24 * 60 * 60_000

const isOwnerRecord = (value: unknown): value is Proc =>
  typeof value === 'object' && value !== null && 'pid' in value && 'seenAt' in value && Number.isInteger(value.pid) && Number.isFinite(value.seenAt)

function readOwner(dir: string): Proc | null {
  const file = path.join(dir, OWNER_FILE)
  try {
    if (!fs.lstatSync(dir).isDirectory() || !fs.lstatSync(file).isFile()) return null
    const value: unknown = JSON.parse(fs.readFileSync(file, 'utf8'))
    return isOwnerRecord(value) ? value : null
  } catch {
    return null // no mark or it cannot be read: a folder with an unknown owner is left alone
  }
}

/**
 * Folders of unfinished runs: a marked one that is older than 24 hours and whose owner is dead is deleted. Returns the deleted ones
 * and those that could not be deleted
 */
export function collectStaleDirs(root = os.tmpdir(), now = Date.now()): { removed: string[]; failed: string[] } {
  const result: { removed: string[]; failed: string[] } = { removed: [], failed: [] }
  for (const name of fs.readdirSync(root).filter((n) => n.startsWith(JOB_DIR_PREFIX))) {
    const dir = path.join(root, name)
    const owner = readOwner(dir)
    if (!owner || now - owner.seenAt < STALE_DIR_MS || alive(owner)) continue
    result[tryRemove(dir) ? 'failed' : 'removed'].push(name)
  }
  return result
}

/**
 * Once per Jest run: the common parent process of the workers is the identity of the run. With two runs at once the collection may
 * repeat, which is harmless.
 */
function collectOncePerRun() {
  const stamp = path.join(os.tmpdir(), 'runthere-test-leftover-sweep.txt')
  const run = String(process.ppid)
  if (fs.existsSync(stamp) && fs.readFileSync(stamp, 'utf8') === run) return
  fs.writeFileSync(stamp, run)
  const { failed } = collectStaleDirs()
  if (failed.length > 0) console.warn(`an old test folder could not be deleted: ${failed.join(', ')}`)
}
let isCollected = false

/** Folders of a test: `home` is the home folder of the remote machine, `repo` the sender's repository. */
export function newJobDirs(): JobDirs {
  if (!isCollected) {
    isCollected = true
    collectOncePerRun()
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), JOB_DIR_PREFIX))
  const owner: Proc & { startedAt: number } = { pid: process.pid, seenAt: Date.now(), startedAt: Math.round(Date.now() - process.uptime() * 1000) }
  fs.writeFileSync(path.join(tmp, OWNER_FILE), JSON.stringify(owner))
  const home = path.join(tmp, 'home')
  fs.mkdirSync(home)
  return { tmp, home, repo: newRepo(path.join(tmp, 'repo')) }
}

const BUSY_CODES = ['EBUSY', 'EPERM', 'EACCES', 'ENOTEMPTY']
const QUICK_REMOVE_MS = 1000
/** Processes ending (at most 10 s) + deleting (at most 5 s). */
const REMOVE_LIMIT_MS = EXIT_WAIT_MS + 5000
/** The name of the holder is also written within this time. */
const REPORT_LIMIT_MS = 19_000
const sleepSync = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)

/**
 * Deletes; on a busy folder it retries for `ms`. Returns the last error or null. The retry is done here: `maxRetries` of Node does
 * not retry at all on a busy folder that is
 * the working folder of a process (rmdir EBUSY), it fails on the first try (tried with Node 20; Node 24 retries, and its error is
 * EPERM).
 */
function tryRemove(dir: string, ms = 0): NodeJS.ErrnoException | null {
  const until = Date.now() + ms
  while (true) {
    try {
      fs.rmSync(dir, { recursive: true, force: true })
      return null
    } catch (e) {
      const error = e as NodeJS.ErrnoException
      if (!BUSY_CODES.includes(error.code ?? '') || Date.now() >= until) return error
    }
    sleepSync(100)
  }
}

/**
 * Deletes the folder of the test. A process closed just before (or its parent that is still closing, e.g. the cmd of the prepare
 * step) may hold the folder a moment longer: it is waited for. If it is still held after 15 s the test fails and the message names
 * the holder:
 * a leaked process shows up here, the error is not swallowed.
 */
export function removeJobDirs(tmp: string) {
  const start = Date.now()
  const left = (limit: number) => Math.max(0, limit - (Date.now() - start))
  if (!tryRemove(tmp, QUICK_REMOVE_MS)) return
  // The list is taken within the waiting time: so that the name can be written within the limit under load too
  const seen = processesUsing(tmp, EXIT_WAIT_MS)
  const error = tryRemove(tmp, left(REMOVE_LIMIT_MS))
  if (!error) return
  const stillThere = seen.filter(isPidTaken)
  const holders = stillThere.length > 0 ? stillThere : processesUsing(tmp, Math.max(1000, left(REPORT_LIMIT_MS)))
  const names = holders.map((h) => `  ${h.name} ${h.pid} (parent: ${h.parent}; ${h.why}): ${h.command.slice(0, 300)}`)
  throw new Error(`${tmp} could not be deleted in ${Math.round((Date.now() - start) / 1000)} s: ${error.message}
Processes that may be holding it:
${names.join('\n') || '  not found (it may be a process that keeps a file open but has the name neither on its command line nor in its working folder)'}`)
}

/** Tools that send a run and read its record. `dirs` is read on every call: a test may change `home`. */
export function jobTools(dirs: () => JobDirs) {
  const config = runthere.normalizeConfig({ install: [], env: { HIDDEN_ENV: 'hidden-value-123' } })
  const logFile = () => path.join(dirs().home, 'runthere-log', 'runs.jsonl')
  const records = () => fs.readFileSync(logFile(), 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  /** The first run uses a full bundle; the later ones the same commit (no transfer). */
  function script(name: string, command: string, meta: Record<string, unknown> = {}, extra: Record<string, unknown> = {}, input: Record<string, unknown> = {}): string {
    const { home, repo } = dirs()
    const sha = runthere.snapshotCommit(repo)
    const ref = `${runthere.SNAPSHOT_REF_PREFIX}${name}`
    sh(repo, ['update-ref', ref, sha])
    const bundleFile = `runthere-${name}.bundle`
    sh(repo, ['bundle', 'create', '-q', path.join(home, bundleFile), ref])
    return runthere.buildRemoteScript({ folder: 'project', name, sha, bundleFile, command, config: { ...config, ...extra }, meta: { branch: 'release/x', ...meta }, ...input })
  }

  function writeNode(file: string, code: string): string {
    const full = path.join(dirs().tmp, file)
    fs.writeFileSync(full, code)
    return full
  }
  return { config, logFile, records, script, writeNode }
}

type FakeSsh = ReturnType<typeof fakeSshWith>

/** The sender: a repository with settings and a commit, a fake ssh, `cli` = the tool itself. */
export const senderWith = (dirs: () => JobDirs, fakeSsh: FakeSsh) => (extra = {}) => {
  const { tmp, home, repo } = dirs()
  fs.writeFileSync(path.join(repo, 'runthere.json'), JSON.stringify({ runthere: { remoteFolder: 'project', install: [], fetchOrigin: false, ...extra } }))
  fs.writeFileSync(path.join(repo, '.gitignore'), 'report/\n.env\n')
  sh(repo, ['add', '-A'])
  sh(repo, ['commit', '-q', '-m', 'settings'])
  const env = { ...fakeSsh(tmp, home), RUNTHERE_ADDRESS: '-', RUNTHERE_GATE_COMPUTER: 'OFFICE-PC', USERPROFILE: path.join(tmp, 'sender') }
  return { env, cli: (args: string[], over: Record<string, string> = {}) => spawnSync(process.execPath, [path.resolve('runthere.cjs'), ...args], { cwd: repo, encoding: 'utf8', env: { ...env, ...over } }) }
}

/** The process left hanging by the fake ssh must not hold the folder. */
export function killHungSsh(tmp: string) {
  killProcs(procsIn(path.join(tmp, 'hung.pid')))
}

/**
 * Fake remote machine (--setup tests): identity of the host key, account, added public keys (base64); reply: the ready answer of the
 * key script, shell: of the shell question.
 */
export type FakeMachine = { id: string; user: string; keys: string[]; hasPassword?: boolean; reply?: string; shell?: string }

/**
 * Fake ssh, ssh-keygen and ssh-add for --setup. The real configuration file is read (Host, Include, the first value wins), the rules
 * of known_hosts and of the host key (ask, yes)
 * are applied, the remote machines are in `machines.json`. If the home folder is not inside this lab no fake program does anything
 * (97).
 * FAKE_ANSWER: the answer to the host key question · FAKE_PASSWORD: the typed password ("correct" is accepted) · FAKE_AGENT: the key
 * in ssh-agent · FAKE_DELAY: delay of the shell question (ms) ·
 * FAKE_WRITE: another program adds a line to the configuration file in between (key = while the key is put · config = after the tool
 * has added its block · login = while login by alias fails) ·
 * FAKE_ALIAS: login by alias fails. `LogLevel QUIET` in the configuration swallows the message, as in the real ssh.
 */
const fakeConnectSource = (lab: string) => `const fs = require('fs'), os = require('os'), path = require('path')
const lab = ${JSON.stringify(lab)}, [program, ...args] = process.argv.slice(2), env = process.env
if (!path.resolve(os.homedir()).startsWith(path.resolve(lab))) { console.error('home folder is not redirected'); process.exit(97) }
fs.appendFileSync(path.join(lab, 'calls.jsonl'), JSON.stringify([program, ...args]) + '\\n')
const sshDir = path.join(os.homedir(), '.ssh')
const read = (file) => { try { return fs.readFileSync(file, 'utf8') } catch { return '' } }
let isQuiet = false
const end = (code, message) => { if (message && !isQuiet) console.error(message); process.exit(code) }
const after = (flag) => args[args.indexOf(flag) + 1]
// Private key file: "PRIVATE <base64> [LOCKED]"
if (program === 'ssh-keygen') {
  if (args.includes('-y')) { const [, key, locked] = read(after('-f')).trim().split(' '); if (locked) end(255, 'incorrect passphrase supplied to decrypt private key'); console.log('ssh-ed25519 ' + key + ' x'); process.exit(0) }
  if (!args.includes('-t')) process.exit(1)
  if (fs.existsSync(after('-f'))) end(1, 'already exists')
  const head = Buffer.from('\\0\\0\\0\\x0bssh-ed25519\\0\\0\\0 ', 'latin1'), key = Buffer.concat([head, require('crypto').randomBytes(32)]).toString('base64')
  fs.writeFileSync(after('-f'), 'PRIVATE ' + key + '\\n'); fs.writeFileSync(after('-f') + '.pub', 'ssh-ed25519 ' + key + ' ' + after('-C') + '\\n'); process.exit(0)
}
if (program === 'ssh-add') { if (env.FAKE_AGENT) { console.log('ssh-ed25519 ' + env.FAKE_AGENT + ' agent'); process.exit(0) } process.exit(1) }
if (args[0] === '-V') end(0, 'OpenSSH_fake')

const rows = (file) => read(file).split(/\\r?\\n/).flatMap((line) => {
  const [, key = '', value = ''] = /^\\s*([A-Za-z]+)[\\s=]+(.*?)\\s*$/.exec(line.replace(/^\\uFEFF/, '')) || []
  return key.toLowerCase() === 'include' ? rows(path.join(sshDir, value)) : [[key.toLowerCase(), value.replace(/^"(.*)"$/, '$1')]]
})
const given = {}, files = [], rest = []
for (let i = 0; i < args.length; i += 1) {
  if (args[i] === '-o') { const [key, ...value] = args[i += 1].split('='); given[key.toLowerCase()] ??= value.join('=') } else if (args[i] === '-l') given.user = args[i += 1]
  else if (args[i] === '-i') files.push(args[i += 1])
  else if (!['-n', '-G'].includes(args[i])) rest.push(args[i])
}
const [host, command] = rest
let applies = true
for (const [key, value] of rows(path.join(sshDir, 'config'))) {
  if (key === 'host') applies = value.split(/\\s+/).some((p) => p === '*' || p === host)
  else if (key && applies && key === 'identityfile') files.push(value)
  else if (key && applies) given[key] ??= value
}
isQuiet = /^quiet$/i.test(given.loglevel || '')
const touch = (when) => { if (env.FAKE_WRITE === when) fs.appendFileSync(path.join(sshDir, 'config'), '# interloper\\n') }
const address = (given.hostname || host).toLowerCase(), user = given.user || 'local'
if (args.includes('-G')) { if (read(path.join(sshDir, 'config')).includes('# runthere --setup')) touch('settings'); console.log(['host ' + host, 'user ' + user, 'hostname ' + address, 'port ' + (given.port || 22), ...(given.proxyjump ? ['proxyjump ' + given.proxyjump] : []), ...(given.hostkeyalias ? ['hostkeyalias ' + given.hostkeyalias] : []), ...(files.length ? files : ['~/.ssh/id_rsa']).map((f) => 'identityfile ' + f)].join('\\n')); process.exit(0) }

const store = path.join(lab, 'machines.json'), machines = JSON.parse(read(store)), machine = machines[address], known = path.join(sshDir, 'known_hosts'), name = given.hostkeyalias || address
if (!machine) end(255, 'ssh: connect to host ' + address + ' port 22: Connection refused')
const saved = read(known).split('\\n').map((l) => l.split(' ')).find(([n]) => n === name)
if (saved && saved[1] !== machine.id) end(255, '@ WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED! @\\nHost key verification failed.')
if (!saved && given.stricthostkeychecking === 'yes') end(255, 'No ED25519 host key is known for ' + name + ' and you have requested strict checking.\\nHost key verification failed.')
if (!saved && given.stricthostkeychecking === 'ask' && env.FAKE_ANSWER !== 'yes') end(255, 'Host key verification failed.')
if (!saved) fs.appendFileSync(known, name + ' ' + machine.id + '\\n')
const offered = files.map((f) => read(f.replace(/^~/, os.homedir())).trim().split(' ')).filter(([, key, locked]) => key && (!locked || env.FAKE_AGENT === key)).map(([, key]) => key)
const isUser = user.toLowerCase() === machine.user.toLowerCase()
const byPassword = given.batchmode !== 'yes' && machine.hasPassword !== false && env.FAKE_PASSWORD === 'correct'
if (!isUser || !(offered.some((key) => machine.keys.includes(key)) || byPassword)) end(255, user + '@' + address + ': Permission denied (publickey,password).')
if (command === 'exit 0') {
  if (env.FAKE_ALIAS && !args.some((arg) => /^HostName=/.test(arg)) && !args.includes('-l')) { touch('login'); end(255, user + '@' + address + ': Permission denied (publickey).') }
  process.exit(0)
}
const [, encoded] = /-EncodedCommand (\\S+)$/.exec(command) || []
if (encoded) {
  touch('key')
  const [, key] = /'ssh-ed25519 (\\S+)[^']*'/.exec(Buffer.from(encoded, 'base64').toString('utf16le')), reply = machine.reply || (machine.keys.includes(key) ? 'ALREADY-PRESENT' : 'ADDED')
  if (reply === 'ADDED') machine.keys.push(key)
  fs.writeFileSync(store, JSON.stringify(machines)); console.log(reply); process.exit(0)
}
if (command.startsWith('echo SHELL')) setTimeout(() => console.log(machine.shell || 'SHELL:%OS%:C:/ps'), Number(env.FAKE_DELAY || 0))
else {
  fs.readFileSync(0)
  const answers = { 'remote.powershell': '5.1.1', 'remote.git': 'git version 2', 'remote.node': 'v20.0.0', 'remote.bash': '', 'remote.disk': String(500 * 1024 ** 3), 'remote.base': 'missing', 'remote.origin': 'ok', end: '' }
  console.log(['CLOCK ' + Date.now(), ...Object.entries(answers).filter(([id]) => id !== 'end').map(([id, v]) => 'AUDIT ' + id + ' ' + v), 'CLOCK ' + Date.now(), 'AUDIT end '].join('\\n'))
}
`

/**
 * The --setup lab: a temporary home folder, fake programs, fake remote machines. Built once; `reset` opens a clean home in every
 * test.
 */
export function connectLab(check: (built: { stderr: string }) => void) {
  const lab = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'runthere-connect-')))
  const inLab = (name: string) => path.join(lab, name)
  const bin = inLab('bin')
  const home = inLab('home')
  const outside = inLab('outside-repo')
  const sshDir = path.join(home, '.ssh')
  const store = inLab('machines.json')
  const log = inLab('calls.jsonl')
  fs.mkdirSync(bin)
  fs.mkdirSync(outside)
  const js = path.join(bin, 'fake.cjs')
  fs.writeFileSync(js, fakeConnectSource(lab))
  check(buildFakePrograms(bin, js, ['ssh', 'ssh-keygen', 'ssh-add']))
  const base = Object.fromEntries(Object.entries(CLEAN_ENV).filter(([k]) => !/^(?:PATH|HOME|USERPROFILE|SSH_|RUNTHERE_)/i.test(k)))
  const env = { ...base, PATH: `${bin};${process.env.PATH ?? ''}`, HOME: home, USERPROFILE: home, RUNTHERE_COMPUTER: 'PC1', FAKE_ANSWER: 'yes', FAKE_PASSWORD: 'correct', SSH_ASKPASS: 'fake-prompt' }
  /** If the home folder was not redirected the tool does not run at all: it cannot touch the real ~/.ssh. */
  function run(args: string[], over: Record<string, string | undefined> = {}, nodeArgs: string[] = []) {
    const used = { ...env, ...over } as unknown as NodeJS.ProcessEnv // ProcessEnv may require NODE_ENV in some projects
    const seen = spawnSync(process.execPath, ['-p', 'os.homedir()'], { encoding: 'utf8', env: used }).stdout.trim()
    if (path.resolve(seen) !== path.resolve(home)) throw new Error(`home folder was not redirected: ${seen}`)
    return spawnSync(process.execPath, [...nodeArgs, path.resolve('runthere.cjs'), ...args], { cwd: outside, encoding: 'utf8', env: used })
  }
  return {
    lab, home, sshDir, run,
    file: (name: string) => path.join(sshDir, name),
    machines: (): Record<string, FakeMachine> => JSON.parse(fs.readFileSync(store, 'utf8')),
    setMachines: (machines: Record<string, FakeMachine>) => fs.writeFileSync(store, JSON.stringify(machines)),
    calls: (): string[][] => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line)) : []),
    /** Every file in the home folder: relative path → content (base64). */
    snapshot: () => Object.fromEntries(fs.readdirSync(home, { recursive: true, encoding: 'utf8' }).filter((name) => fs.statSync(path.join(home, name)).isFile())
      .map((name): [string, string] => [name, fs.readFileSync(path.join(home, name)).toString('base64')])),
    reset: () => {
      for (const target of [home, log, store]) fs.rmSync(target, { recursive: true, force: true })
      fs.mkdirSync(home)
    },
    clearLog: () => fs.rmSync(log, { force: true }),
    /** A child process of a fake ssh that was closed after its time limit holds the folder a moment longer: wait for it. */
    remove: () => removeJobDirs(lab),
  }
}
