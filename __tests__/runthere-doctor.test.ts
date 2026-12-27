import { execFileSync, spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import * as runthere from '../runthere.cjs'
import { IS_WINDOWS, PARALLEL_RUN_TIMEOUT_MS, fakeSshWith, killHungSsh, killProcs, newJobDirs, procsIn, removeJobDirs, senderWith } from './helpers/runthere-test-helpers'

/** runthere.cjs --doctor: the setup check. It writes on neither side; a check that cannot run does not count as healthy. */

type Finding = { level: 'OK' | 'WARNING' | 'ERROR' | 'SKIPPED'; text: string; advice?: string; noConnection?: boolean }
const LINE_RE = /^(OK|WARNING|ERROR|SKIPPED) (\S+) (.+)$/

/** Output -> order of the check IDs, and level and text per ID. */
function read(stdout: string) {
  const rows = stdout.split(/\r?\n/).map((l) => LINE_RE.exec(l)).filter((m): m is RegExpExecArray => m !== null)
  return { ids: rows.map((m) => m[2]), level: Object.fromEntries(rows.map((m) => [m[2], m[1]])), text: Object.fromEntries(rows.map((m) => [m[2], m[3]])) }
}

describe('setup check (pure parts)', () => {
  const PROJECT = { inRepo: true, folder: 'project', url: 'https://example.invalid/a.git', fetchOrigin: true }
  const NOW = 1_800_000_000_000
  /** The text the remote script would write; `over` changes a value, `cut` cuts it off in the middle. */
  function answer(over: Record<string, string> = {}, { skewMs = 0, cut = '' } = {}) {
    const values = { 'remote.powershell': '5.1.22621.1', 'remote.git': 'git version 2.40.0', 'remote.node': 'v20.0.0', 'remote.bash': '', 'remote.disk': String(500 * 1024 ** 3), 'remote.base': 'ours', 'remote.origin': 'ok', ...over }
    const lines = [`CLOCK ${NOW + 1000 + skewMs}`, ...Object.entries(values).map(([id, v]) => `AUDIT ${id} ${v}`), `CLOCK ${NOW + 31_000 + skewMs}`, 'AUDIT end ']
    return `${(cut ? lines.slice(0, lines.findIndex((l) => l.includes(cut))) : lines).join('\r\n')}\r\n`
  }
  /** The findings; an ID that is not there fails the test. */
  function judge(stdout: string, project = PROJECT, timedOut = false) {
    const findings: Record<string, Finding> = runthere.readAuditAnswer(stdout, { sentMs: NOW, receivedMs: NOW + 32_000, timedOut, project })
    return (id: string): Finding => {
      const found = findings[id]
      if (!found) throw new Error(`no finding: ${id}`)
      return found
    }
  }

  it('clock difference threshold: 5 s OK, 10 minutes WARNING (given in seconds); the time of the remote checks does not widen the difference', () => {
    expect(runthere.clockSkewSeconds({ sentMs: 0, receivedMs: 40_000, remoteStartMs: 2000, remoteEndMs: 38_000 })).toBe(0)
    expect(judge(answer({}, { skewMs: 5000 }))('remote.clock')).toMatchObject({ level: 'OK', text: 'difference 5 s' })
    expect(judge(answer({}, { skewMs: 120_000 }))('remote.clock').level).toBe('OK')
    expect(judge(answer({}, { skewMs: 121_000 }))('remote.clock').level).toBe('WARNING')
    expect(judge(answer({}, { skewMs: 600_000 }))('remote.clock').text).toContain('600 s (the remote clock is ahead)')
    expect(judge(answer({}, { skewMs: -600_000 }))('remote.clock').text).toContain('600 s (the remote clock is behind)')
  })

  it('remote values: disk threshold, old PowerShell, node, git, foreign main copy, origin', () => {
    const level = (id: string, value: string) => judge(answer({ [id]: value }))(id).level
    const gb = (n: number) => String(n * 1024 ** 3)
    expect([level('remote.disk', gb(runthere.LOW_DISK_GB)), level('remote.disk', gb(runthere.LOW_DISK_GB - 1)), level('remote.disk', '12,5')]).toEqual(['OK', 'WARNING', 'ERROR'])
    expect(['7.4.1', '5.1.1', '5.0.1', '4.0', ''].map((v) => level('remote.powershell', v))).toEqual(['OK', 'OK', 'ERROR', 'ERROR', 'ERROR'])
    expect([level('remote.node', ''), level('remote.git', ''), level('remote.bash', ''), level('remote.base', 'missing'), level('remote.base', 'foreign')]).toEqual(['WARNING', 'ERROR', 'OK', 'OK', 'ERROR'])
    expect(judge(answer({ 'remote.origin': 'fail repository not found' }))('remote.origin')).toMatchObject({ level: 'WARNING', text: expect.stringContaining('repository not found') })
    expect(judge(answer({ 'remote.disk': '! The drive is not ready' }))('remote.disk')).toMatchObject({ level: 'ERROR', text: expect.stringContaining('The drive is not ready') })
    // A check that cannot run: told apart from an empty value (no such program) and from a healthy one
    expect(['remote.node', 'remote.bash', 'remote.base', 'remote.origin'].map((id) => level(id, '! access denied'))).toEqual(['ERROR', 'ERROR', 'ERROR', 'ERROR'])
    const noGit = judge(answer({ 'remote.git': '' }))
    expect([noGit('remote.base').level, noGit('remote.origin').level]).toEqual(['SKIPPED', 'SKIPPED'])
    expect(judge(answer(), { ...PROJECT, inRepo: false })('remote.origin').level).toBe('SKIPPED')
    expect(judge(answer(), { ...PROJECT, fetchOrigin: false })('remote.origin').level).toBe('SKIPPED')
  })

  it('an incomplete remote answer does not count as healthy: the lines that arrived are read, the missing ones are SKIPPED, the connection is an ERROR', () => {
    const cut = judge(answer({}, { cut: 'remote.node' }))
    expect([cut('remote.git').level, cut('remote.node').level, cut('remote.clock').level, cut('remote.origin').level]).toEqual(['OK', 'SKIPPED', 'SKIPPED', 'SKIPPED'])
    expect(cut('ssh.connect').level).toBe('ERROR')
    // It is also incomplete when only the last line is missing
    expect(judge(answer({}, { cut: 'AUDIT end' }))('ssh.connect').level).toBe('ERROR')
    expect(judge('', PROJECT, true)('ssh.connect').text).toContain('timed out')
    // An answer that says it has finished but lacks one check is not healthy either
    expect(judge(answer().replace(/AUDIT remote\.git .*\r\n/, ''))('remote.git').level).toBe('ERROR')
  })

  it('format and exit code table: every ID once, advice indented, secrets masked; 0 · 125 · 255', () => {
    const all = (over: Record<string, Finding> = {}) => ({ ...Object.fromEntries(runthere.AUDIT_IDS.map((id): [string, Finding] => [id, { level: 'OK', text: 'fine' }])), ...over })
    const warn: Finding = { level: 'WARNING', text: 'line\nend and very-secret-value', advice: 'do this: --token abcdef123456' }
    const out = runthere.formatAudit(all({ 'local.repo': warn }), ['very-secret-value'])
    expect(read(out).ids).toEqual([...runthere.AUDIT_IDS])
    expect(out).toContain('WARNING local.repo line end and ***\n  what to do: do this: --token ***\n')
    expect(out.split('\n').at(-1)).toBe(`summary: ${runthere.AUDIT_IDS.length - 1} ok, 1 warning(s), 0 error(s), 0 skipped`)
    expect(read(runthere.formatAudit({})).level['remote.git']).toBe('SKIPPED')

    const error: Finding = { level: 'ERROR', text: 'x', advice: 'y' }
    const skip: Finding = { level: 'SKIPPED', text: 'x' }
    expect(runthere.auditExitCode(all({ 'local.repo': warn, 'remote.write': skip }))).toBe(0)
    expect(runthere.auditExitCode(all({ 'local.git': error }))).toBe(runthere.INFRA_EXIT_CODE)
    expect(runthere.auditExitCode(all({ 'local.git': error, 'ssh.connect': { ...error, noConnection: true } }))).toBe(255)
    // A check whose result never arrived
    expect(runthere.auditExitCode({ 'local.git': { level: 'OK', text: 'fine' } })).toBe(runthere.INFRA_EXIT_CODE)
    expect([runthere.nodeFinding('18.0.0').level, runthere.nodeFinding('16.20.2').level]).toEqual(['OK', 'ERROR'])
    expect(['SHELL:%OS%:C:\\ps', 'SHELL:Windows_NT:$PSHOME', 'SHELL:%OS%:', ''].map(runthere.loginShell)).toEqual(['powershell', 'cmd', '', ''])
  })

  it("git's repository message: only \"this is not a repository\" is a WARNING; a refused or broken repository is an ERROR, no path is printed", () => {
    const cases: Array<[string, Finding['level']]> = [
      ['fatal: not a git repository (or any of the parent directories): .git', 'WARNING'],
      ["fatal: detected dubious ownership in repository at 'C:/secret-path/a'", 'ERROR'],
      // A deleted worktree: its message changes with the git version
      ['fatal: not a git repository: C:/secret-path/.git/worktrees/a', 'ERROR'],
      ['fatal: invalid gitfile format: C:/secret-path/.git', 'ERROR'],
      ['', 'ERROR'],
    ]
    for (const [message, level] of cases) {
      const found: Finding = runthere.repoFinding(message)
      expect([message, found.level]).toEqual([message, level])
      expect(`${found.text} ${found.advice}`).not.toContain('secret-path')
    }
  })

  it('the remote script is ASCII and read only: no writing command, no lock file, no fetch and no worktree', () => {
    const script = runthere.buildAuditScript('project', 'https://example.invalid/a.git')
    expect(script).toMatch(/^[\x09\x0A\x20-\x7E]*$/)
    expect(script).not.toMatch(/\b(?:Set|New|Remove|Add|Clear|Move|Copy|Rename|Out|Start|Stop|Export|Tee)-(?!Object\b)[A-Z]/)
    expect(script).not.toMatch(/\[IO\.File\]|git (?:\S+ )*(?:fetch|worktree|status|init|gc|update-ref) |\.lock|-is\b/)
    expect(script.replace(/2>nul|>nul|2>&1/g, '')).not.toContain('>')
  })

  it('option: passes without a command; a usage error with a command or with another mode', () => {
    expect(runthere.parseArgs(['--doctor'])).toMatchObject({ audit: true, command: [] })
    for (const extra of [['npx', 'jest'], ['--', 'npx'], ['--check'], ['--history'], ['--raw'], ['--dry-run'], ['--link-deps'], ['--hook'], ['--show-output', 'x'], ['--route', 'npx'], ['--route'], ['--sequence', 'npx jest']]) {
      expect(() => runthere.parseArgs(['--doctor', ...extra])).toThrow('--doctor')
    }
  })
})

// The remote shell is Windows PowerShell 5.1, the fake ssh.exe can be compiled on Windows only (the pure parts are enough on Linux
// CI).
const describeWindows = IS_WINDOWS ? describe : describe.skip // skip allowed: PowerShell 5.1 and the fake ssh.exe run on Windows only; the decisions are tested above on every system
describeWindows('setup check end to end (fake ssh)', () => {
  let tmp: string, home: string, repo: string
  beforeEach(() => { ({ tmp, home, repo } = newJobDirs()) })
  afterEach(() => removeJobDirs(tmp))

  const TOOL = path.resolve('runthere.cjs')
  const SECRET = 'very-secret-value'
  const calls = () => fs.readFileSync(path.join(tmp, 'calls.log'), 'utf8').trim().split('\n')
  const buildFake = fakeSshWith((built) => expect(built.stderr).toBe(''))
  /**
   * A layer in front of the shared fake ssh: writes every call to calls.log and answers `-V`. DOCTOR_MODE: unreached = the machine
   * is off ·
   * empty | foreign = an empty or unrecognized answer to the login shell question · partial = the remote answer breaks off before
   * the remote.node line · noanswer = the remote question keeps running, process ID in hung-question.pid ·
   * noinput = the input does not arrive on the first (with DOCTOR_ALWAYS on every) remote question, the remote shell closes without
   * an answer. DOCTOR_PATH: PATH of the remote shell.
   */
  const fakeSsh: typeof buildFake = (dir, homeDir, target) => {
    const env = buildFake(dir, homeDir, target)
    const js = path.join(dir, 'bin', 'fake.cjs')
    fs.renameSync(js, path.join(dir, 'bin', 'shared.cjs'))
    fs.writeFileSync(js, `const last = process.argv.at(-1), mode = process.env.DOCTOR_MODE
require('fs').appendFileSync(${JSON.stringify(path.join(dir, 'calls.log'))}, process.argv.slice(2).join(' ') + '\\n')
if (last === '-V') { console.error('OpenSSH_fake'); process.exit(0) }
if (mode === 'unreached' && !process.argv.includes('-G')) process.exit(255)
if (['empty', 'foreign'].includes(mode) && last.startsWith('echo SHELL')) { console.log(mode === 'empty' ? '' : 'welcome here'); process.exit(0) }
if (process.env.DOCTOR_PATH) process.env.PATH = process.env.DOCTOR_PATH
if (mode === 'noanswer' && last.includes('ReadAsync')) { require('fs').writeFileSync(${JSON.stringify(path.join(dir, 'hung-question.pid'))}, String(process.pid)); process.stdin.resume(); setTimeout(() => {}, 90000); return }
if (mode === 'noinput' && last.includes('ReadAsync')) {
  const file = ${JSON.stringify(path.join(dir, 'noinput'))}, count = require('fs').existsSync(file) ? 2 : 1
  require('fs').appendFileSync(file, 'x')
  if (count === 1 || process.env.DOCTOR_ALWAYS) process.exit(125)
}
if (mode === 'partial' && last.includes('ReadAsync')) {
  const { stdout } = require('child_process').spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', last], { stdio: ['inherit', 'pipe', 'ignore'], encoding: 'utf8', cwd: ${JSON.stringify(homeDir)} })
  require('fs').writeSync(1, stdout.slice(0, stdout.indexOf('AUDIT remote.node')))
  process.exit(255)
}
require('./shared.cjs')
`)
    return env
  }
  const setUp = senderWith(() => ({ tmp, home, repo }), fakeSsh)
  const config = (text: string) => fs.writeFileSync(path.join(repo, 'runthere.json'), text)

  /**
   * All entries of the folder: path, size, modification time. AppData does not count: PowerShell creates it itself in an empty home
   * folder.
   */
  function snapshot(dir: string): string[] {
    return fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.name !== 'AppData').flatMap((e) => {
      const file = path.join(dir, e.name)
      const { size, mtimeMs } = fs.lstatSync(file)
      return [`${file} ${size} ${mtimeMs}`, ...(e.isDirectory() ? snapshot(file) : [])]
    }).sort()
  }
  /**
   * This process can answer while it waits for the tool (local server, two runs at the same time). ms: the tool's own duration; not
   * measured at 'close',
   * a grandchild process of the fake ssh takes over the output pipe and closes it late.
   */
  function start(env: NodeJS.ProcessEnv, args = ['--doctor'], cwd = repo) {
    return new Promise<{ status: number | null; stdout: string; ms: number }>((resolve) => {
      const child = spawn(process.execPath, [TOOL, ...args], { cwd, env, stdio: ['ignore', 'pipe', 'ignore'] })
      const from = Date.now()
      let stdout = ''
      let ms = 0
      child.stdout.setEncoding('utf8').on('data', (chunk: string) => { stdout += chunk })
      child.on('exit', () => { ms = Date.now() - from })
      child.on('close', (status) => resolve({ status, stdout, ms }))
    })
  }

  const SYSTEM = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32')
  const POWERSHELL_DIR = path.join(SYSTEM, 'WindowsPowerShell', 'v1.0')
  const gitDir = () => path.dirname(execFileSync('where', ['git'], { encoding: 'utf8' }).split(/\r?\n/)[0] ?? '')
  /** Runs the remote script without ssh, in a real PowerShell. */
  const runScript = (url: string | null, env: NodeJS.ProcessEnv) => spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', runthere.AUDIT_READER],
    { cwd: tmp, encoding: 'utf8', input: `${runthere.buildAuditScript(null, url)}\n# AUDIT-TEXT-END\n`, env, windowsHide: true }).stdout

  it('if git does not open the repository (unsafe ownership, deleted worktree): ERROR and 125; no user path is printed', async () => {
    const { cli, env } = setUp()
    // An empty value resets the safe.directory list: if the settings of the machine allow every folder (GitHub machines), the
    // ownership check would never run
    const refused = cli(['--doctor'], { GIT_TEST_ASSUME_DIFFERENT_OWNER: '1', GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'safe.directory', GIT_CONFIG_VALUE_0: '' })
    expect(read(refused.stdout).text['local.repo']).toContain('owned by another')
    const orphan = path.join(tmp, 'orphaned')
    fs.mkdirSync(orphan)
    fs.writeFileSync(path.join(orphan, '.git'), `gitdir: ${path.join(tmp, 'deleted')}\n`)
    for (const run of [refused, await start(env, ['--doctor'], orphan)]) {
      const { ids, level } = read(run.stdout)
      expect(run.status).toBe(runthere.INFRA_EXIT_CODE)
      expect(ids).toEqual([...runthere.AUDIT_IDS])
      expect([level['local.repo'], level['config.fields'], level['remote.base'], level['remote.git']]).toEqual(['ERROR', 'SKIPPED', 'SKIPPED', 'OK'])
      expect(run.stdout).not.toContain('not inside a git repository')
      expect(run.stdout).not.toContain(path.basename(tmp))
    }
  }, PARALLEL_RUN_TIMEOUT_MS)

  it('without ssh or git on this computer its own line is an ERROR, exit 125; without ssh no remote question is asked', () => {
    const { cli } = setUp()
    const noSsh = cli(['--doctor'], { PATH: [SYSTEM, gitDir()].join(';') })
    const withoutSsh = read(noSsh.stdout).level
    expect([noSsh.status, withoutSsh['local.ssh'], withoutSsh['local.git'], withoutSsh['ssh.connect'], withoutSsh['remote.git']]).toEqual([runthere.INFRA_EXIT_CODE, 'ERROR', 'OK', 'SKIPPED', 'SKIPPED'])
    // There is git on the remote side: the 125 comes only from what is missing locally
    const noGit = cli(['--doctor'], { PATH: [path.join(tmp, 'bin'), SYSTEM, POWERSHELL_DIR].join(';'), DOCTOR_PATH: process.env.PATH ?? '' })
    const withoutGit = read(noGit.stdout).level
    expect([noGit.status, withoutGit['local.git'], withoutGit['local.repo'], withoutGit['local.ssh'], withoutGit['remote.git']]).toEqual([runthere.INFRA_EXIT_CODE, 'ERROR', 'SKIPPED', 'OK', 'OK'])
  }, PARALLEL_RUN_TIMEOUT_MS)

  it('alias not defined, no settings section, no origin address: all three are a WARNING, exit 0', () => {
    const { cli } = setUp()
    config('{}')
    const run = cli(['--doctor'])
    const { level } = read(run.stdout)
    expect([run.status, level['ssh.alias'], level['config.fields'], level['remote.origin']]).toEqual([0, 'WARNING', 'WARNING', 'WARNING'])
  }, PARALLEL_RUN_TIMEOUT_MS)

  it("the ssh of the remote git is called with options that do not write to known_hosts", () => {
    const { env } = setUp()
    const ssh = path.join(tmp, 'bin', 'ssh.exe').replace(/\\/g, '/')
    const out = runScript('ssh://git@remote-repo.invalid/a.git', { ...env, GIT_SSH_COMMAND: `"${ssh}"`, DOCTOR_MODE: 'unreached' })
    expect(out).toContain('AUDIT remote.origin fail')
    const asked = calls().filter((l) => l.includes('remote-repo.invalid'))
    expect(asked.length).toBeGreaterThan(0)
    for (const line of asked) expect(line).toMatch(/StrictHostKeyChecking=yes .*UpdateHostKeys=no .*CheckHostIP=no/)
  }, PARALLEL_RUN_TIMEOUT_MS)

  it('a remote check that fails writes its reason with "!", the following ones run', () => {
    // A home folder without a drive: the disk check throws
    const out = runScript(null, { ...process.env, USERPROFILE: 'missing' })
    expect(out).toMatch(/^AUDIT remote\.disk ! \S/m)
    expect(out).toMatch(/^AUDIT end/m)
  }, PARALLEL_RUN_TIMEOUT_MS)

  it('--check and the setup check do not accept an unrecognized login shell (empty or foreign answer): 125', () => {
    const { cli } = setUp()
    for (const mode of ['empty', 'foreign']) {
      const check = cli(['--check'], { DOCTOR_MODE: mode })
      expect([check.status, check.stderr.includes('PowerShell (not recognized)')]).toEqual([runthere.INFRA_EXIT_CODE, true])
      const audit = cli(['--doctor'], { DOCTOR_MODE: mode })
      expect([audit.status, read(audit.stdout).level['remote.shell'], read(audit.stdout).level['remote.git']]).toEqual([runthere.INFRA_EXIT_CODE, 'ERROR', 'SKIPPED'])
    }
  }, PARALLEL_RUN_TIMEOUT_MS)

  it('healthy setup: every ID once, no ERROR, exit 0; the remote home folder does not change, no script is uploaded', () => {
    const { cli } = setUp()
    // A real run: the main copy, a slot, the lock and the log are created
    expect(cli(['node', '-v']).status).toBe(0)
    fs.rmSync(path.join(tmp, 'calls.log'))
    const before = snapshot(home)
    const run = cli(['--doctor'])
    const { ids, level, text } = read(run.stdout)
    expect(ids).toEqual([...runthere.AUDIT_IDS])
    expect(run.stdout).not.toContain('ERROR')
    expect(run.status).toBe(0)
    expect([level['config.fields'], level['remote.shell'], level['remote.git'], level['remote.node'], level['remote.clock'], level['remote.base'], level['remote.write']]).toEqual(['OK', 'OK', 'OK', 'OK', 'OK', 'OK', 'SKIPPED'])
    expect(text['remote.base']).toBe('main copy present')
    expect(snapshot(home)).toEqual(before)
    expect(calls().filter((l) => l.startsWith('scp'))).toEqual([])
  }, PARALLEL_RUN_TIMEOUT_MS)

  it('nothing changes on this computer: repository, temporary folder, home folder (address cache, known_hosts); every ssh call connects without writing to known_hosts', async () => {
    const { env } = setUp()
    const temp = path.join(tmp, 'temp')
    const own = path.join(tmp, 'sender')
    const cache = path.join(own, '.runthere', 'address.json')
    for (const dir of [temp, path.dirname(cache), path.join(own, '.ssh')]) fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(own, '.ssh', 'config'), 'Host runthere\n')
    fs.writeFileSync(path.join(own, '.ssh', 'known_hosts'), '')
    // A stale cache: a normal run confirms the address and renews the file
    fs.writeFileSync(cache, JSON.stringify({ host: 'runthere', address: '127.0.0.1', verifiedAt: '2000-06-01T00:00:00Z' }))
    const server = net.createServer()
    await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve) })
    try {
      const { port } = server.address() as net.AddressInfo
      const target = path.join(tmp, 'bin', 'shared.cjs')
      fs.writeFileSync(target, fs.readFileSync(target, 'utf8').replace('hostname runthere\\nport 22', `hostname remote-machine.invalid\\nport ${port}`).replace("'RUNTHERE'", "'REMOTE-MACHINE'"))
      const before = [snapshot(repo), snapshot(own), snapshot(temp)]
      const run = await start({ ...env, RUNTHERE_ADDRESS: '', TEMP: temp, TMP: temp })
      expect(read(run.stdout).text['ssh.alias']).toContain('defined')
      expect(run.status).toBe(0)
      expect([snapshot(repo), snapshot(own), snapshot(temp)]).toEqual(before)
      const connections = calls().filter((l) => !/ -G | -V$/.test(l))
      // Address lookup + shell question + one single remote question
      expect(connections).toHaveLength(3)
      for (const line of connections) expect(line).toMatch(/^ssh .*StrictHostKeyChecking=yes .*UpdateHostKeys=no .*CheckHostIP=no/)
      expect(connections.at(-1)).toContain('HostName=127.0.0.1')
    } finally {
      server.close()
    }
  }, PARALLEL_RUN_TIMEOUT_MS)

  it('unreachable machine: the local lines are written, the remote checks are SKIPPED, exit 255', () => {
    const run = setUp().cli(['--doctor'], { DOCTOR_MODE: 'unreached' })
    const { ids, level } = read(run.stdout)
    expect(run.status).toBe(255)
    expect(ids).toEqual([...runthere.AUDIT_IDS])
    expect([level['local.git'], level['local.repo'], level['config.fields'], level['ssh.connect']]).toEqual(['OK', 'OK', 'OK', 'ERROR'])
    expect(Object.entries(level).filter(([id]) => id.startsWith('remote.')).every(([, l]) => l === 'SKIPPED')).toBe(true)
  }, PARALLEL_RUN_TIMEOUT_MS)

  it('a hung connection ends within 60 s: if the shell question or the remote question gets no answer, ssh.connect is an ERROR "timed out", exit 125', async () => {
    const { env } = setUp()
    const asked = path.join(tmp, 'hung-question.pid')
    try {
      const runs = await Promise.all([start({ ...env, FAKE_MODE: 'hung' }), start({ ...env, DOCTOR_MODE: 'noanswer' })])
      expect(fs.existsSync(asked)).toBe(true)
      for (const run of runs) {
        const { ids, level, text } = read(run.stdout)
        expect(run.status).toBe(runthere.INFRA_EXIT_CODE)
        expect(ids).toEqual([...runthere.AUDIT_IDS])
        expect([level['ssh.connect'], level['remote.git']]).toEqual(['ERROR', 'SKIPPED'])
        expect(text['ssh.connect']).toContain('timed')
        expect(run.ms).toBeLessThan(60_000)
      }
    } finally {
      killHungSsh(tmp)
      killProcs(procsIn(asked))
    }
  }, PARALLEL_RUN_TIMEOUT_MS)

  it('a question whose input does not reach the remote side is repeated once; if it still does not arrive it does not count as healthy, and it is not asked a third time', () => {
    const { cli } = setUp()
    const once = cli(['--doctor'], { DOCTOR_MODE: 'noinput' })
    expect([once.status, read(once.stdout).level['remote.git']]).toEqual([0, 'OK'])
    fs.rmSync(path.join(tmp, 'noinput'))
    const never = cli(['--doctor'], { DOCTOR_MODE: 'noinput', DOCTOR_ALWAYS: '1' })
    expect([never.status, read(never.stdout).level['ssh.connect'], read(never.stdout).level['remote.git']]).toEqual([runthere.INFRA_EXIT_CODE, 'ERROR', 'SKIPPED'])
    expect(fs.readFileSync(path.join(tmp, 'noinput'), 'utf8')).toBe('xx')
  }, PARALLEL_RUN_TIMEOUT_MS)

  it('the remote shell does not wait for stdin to close; if the text never arrives it also closes after its own time limit (no process stays on the remote machine)', async () => {
    const ask = (input: string) => new Promise<{ status: number | null; stdout: string }>((resolve) => {
      const child = spawn('powershell', ['-NoProfile', '-NonInteractive', '-Command', runthere.AUDIT_READER], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true })
      let stdout = ''
      child.stdout.setEncoding('utf8').on('data', (chunk: string) => { stdout += chunk })
      child.on('close', (status) => resolve({ status, stdout: stdout.trim() }))
      // The pipe stays open on purpose
      child.stdin.write(input)
    })
    const [whole, empty] = await Promise.all([ask("'answer'\nexit 7\n# AUDIT-TEXT-END\n"), ask("'half")])
    expect(whole).toEqual({ status: 7, stdout: 'answer' })
    expect(empty).toEqual({ status: runthere.INFRA_EXIT_CODE, stdout: '' })
  }, PARALLEL_RUN_TIMEOUT_MS)

  it('login shell cmd: remote.shell is an ERROR, the following remote lines are SKIPPED, exit 125', () => {
    const run = setUp().cli(['--doctor'], { FAKE_MODE: 'cmd' })
    const { level, text } = read(run.stdout)
    expect(run.status).toBe(runthere.INFRA_EXIT_CODE)
    expect([level['ssh.connect'], level['remote.shell'], level['remote.git'], level['remote.clock']]).toEqual(['OK', 'ERROR', 'SKIPPED', 'SKIPPED'])
    expect(text['remote.shell']).toContain('cmd')
  }, PARALLEL_RUN_TIMEOUT_MS)

  it('unknown settings field and broken JSON: the ERROR states the reason, the remote checks still run, the environment value does not show', () => {
    const { cli } = setUp()
    config(JSON.stringify({ runthere: { remoteFolder: 'project', fetchOrigin: false, unknownField: 1, env: { PASSWORD: SECRET, VERSION: 'git version' } } }))
    const unknown = cli(['--doctor'])
    config(`{ "runthere": { "env": { "PASSWORD": "${SECRET}" x } } }`)
    const broken = cli(['--doctor'])
    expect(read(unknown.stdout).text['config.fields']).toContain('unknownField')
    // An environment value that occurs in the text of a finding is masked
    expect(read(unknown.stdout).text['local.git']).toMatch(/^\*\*\* \d/)
    expect([read(unknown.stdout).level['remote.base'], read(broken.stdout).level['remote.base']]).toEqual(['OK', 'SKIPPED'])
    for (const run of [unknown, broken]) {
      const { level } = read(run.stdout)
      expect([run.status, level['config.fields'], level['remote.git']]).toEqual([runthere.INFRA_EXIT_CODE, 'ERROR', 'OK'])
      expect(run.stdout + run.stderr).not.toContain(SECRET)
    }
  }, PARALLEL_RUN_TIMEOUT_MS)

  it('outside a repository: local.repo is a WARNING, the project checks are SKIPPED, the connection checks run, exit 0', async () => {
    const { env } = setUp()
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'runthere-outside-repo-'))
    try {
      const run = await start(env, ['--doctor'], outside)
      const { level } = read(run.stdout)
      expect(run.status).toBe(0)
      expect([level['local.repo'], level['config.fields'], level['remote.base'], level['remote.origin']]).toEqual(['WARNING', 'SKIPPED', 'SKIPPED', 'SKIPPED'])
      expect([level['ssh.connect'], level['remote.git'], level['remote.clock']]).toEqual(['OK', 'OK', 'OK'])
    } finally {
      fs.rmSync(outside, { recursive: true, force: true })
    }
  }, PARALLEL_RUN_TIMEOUT_MS)

  it('if the remote answer is cut off in the middle, the missing checks are SKIPPED, exit 125', () => {
    const run = setUp().cli(['--doctor'], { DOCTOR_MODE: 'partial' })
    const { ids, level } = read(run.stdout)
    expect(run.status).toBe(runthere.INFRA_EXIT_CODE)
    expect(ids).toEqual([...runthere.AUDIT_IDS])
    expect([level['ssh.connect'], level['remote.git'], level['remote.node'], level['remote.base']]).toEqual(['ERROR', 'OK', 'SKIPPED', 'SKIPPED'])
  }, PARALLEL_RUN_TIMEOUT_MS)

  it('a foreign main copy is an ERROR and is not touched; without node on the remote machine a WARNING and 0, without git an ERROR and 125', () => {
    const { cli } = setUp()
    const noNode = cli(['--doctor'], { DOCTOR_PATH: [SYSTEM, POWERSHELL_DIR, gitDir()].join(';') })
    expect([noNode.status, read(noNode.stdout).level['remote.node'], read(noNode.stdout).level['remote.git']]).toEqual([0, 'WARNING', 'OK'])
    const noGit = cli(['--doctor'], { DOCTOR_PATH: [SYSTEM, POWERSHELL_DIR].join(';') })
    expect([noGit.status, read(noGit.stdout).level['remote.git'], read(noGit.stdout).level['remote.base']]).toEqual([runthere.INFRA_EXIT_CODE, 'ERROR', 'SKIPPED'])

    fs.mkdirSync(path.join(home, 'project'))
    fs.writeFileSync(path.join(home, 'project', 'mine.txt'), 'x')
    const before = snapshot(home)
    const foreign = cli(['--doctor'])
    expect([foreign.status, read(foreign.stdout).level['remote.base']]).toEqual([runthere.INFRA_EXIT_CODE, 'ERROR'])
    expect(snapshot(home)).toEqual(before)
  }, PARALLEL_RUN_TIMEOUT_MS)
})
