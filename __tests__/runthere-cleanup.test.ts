import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { gunzipSync } from 'node:zlib'
import * as runthere from '../runthere.cjs'
import { CLEAN_ENV, IS_WINDOWS, PARALLEL_RUN_TIMEOUT_MS, alive, fakeSshWith, jobTools, killProcs, newJobDirs, removeJobDirs, runRemoteLocally, senderWith, sh, slotDir } from './helpers/runthere-test-helpers'

/**
 * runthere.cjs file cleanup: untracked files, branch changes, the --stdin file, transfer leftovers, name comparison independent of
 * the culture.
 */

/** The test fails here if the fake ssh.exe cannot be compiled. */
const fakeSsh = fakeSshWith((built) => expect(built.stderr).toBe(''))
const HOUR = 3_600_000
/** A run whose preparation is expected to fail. */
const NOT_STARTED = { codes: [runthere.INFRA_EXIT_CODE] }
/**
 * The tr-TR culture: upper case I pairs with a dotless i, and lower case i with a dotted capital I. The test runs in this culture
 * whatever the machine setting is.
 */
const TURKISH = "[Threading.Thread]::CurrentThread.CurrentCulture = 'tr-TR'\n"
/**
 * On Windows 10 a device name with an extension (aux.txt) is a device and git cannot delete it; on newer Windows it is a plain file
 * and git deletes it itself (seen on Server 2025).
 * A name that ends with a dot cannot be deleted by git on any of them: the tests of the long path cleanup use that.
 */
const DEVICE_NAME_FAILS = spawnSync('cmd', ['/d', '/c', 'for %I in (C:\\aux.txt) do @echo %~fI'], { encoding: 'utf8' }).stdout?.startsWith('\\\\.\\') ? 1 : 0

describe('runthere.cjs local transfer leftovers', () => {
  let tmp: string, repo: string
  beforeEach(() => { ({ tmp, repo } = newJobDirs()) })
  afterEach(() => removeJobDirs(tmp))

  it('only a bundle with the exact name, whose date in the name and modification time are both older than 24 hours, is deleted', () => {
    const now = Date.now()
    const id = (at: number) => runthere.runId(new Date(at), 'aaaaaaaa')
    const old = now - 25 * HOUR
    const files: Array<[string, number]> = [
      [`runthere-p-branch-${id(old)}.bundle`, old], [`runthere-p-branch2-${id(old)}.bundle.lock`, old],
      ['runthere-p-backup.bundle', old], [`runthere-p-new-written-${id(old)}.bundle`, now], [`runthere-p-new-dated-${id(now)}.bundle`, old],
      [`runthere-p-${id(old)}-backup.bundle`, old],
    ]
    const dir = path.join(tmp, 'temp')
    fs.mkdirSync(dir)
    for (const [name, at] of files) {
      fs.writeFileSync(path.join(dir, name), 'x')
      fs.utimesSync(path.join(dir, name), new Date(at), new Date(at))
    }
    runthere.cleanStaleSends(repo, dir, now)
    expect(fs.readdirSync(dir).sort()).toEqual(files.slice(2).map(([name]) => name).sort())
  })
})

// The remote shell is Windows PowerShell 5.1: it can run on Windows only (the pure parts are enough on Linux CI).
const describeWindows = IS_WINDOWS ? describe : describe.skip // the PowerShell 5.1 script runs on Windows only; the pure parts run everywhere
describeWindows('runthere.cjs remote cleanup (Windows, locally)', () => {
  let tmp: string, home: string, repo: string
  beforeEach(() => { ({ tmp, home, repo } = newJobDirs()) })
  afterEach(() => removeJobDirs(tmp))
  const { records, script, writeNode } = jobTools(() => ({ home, repo, tmp }))
  const setUp = senderWith(() => ({ home, repo, tmp }), fakeSsh)
  const slot = () => slotDir(home, 1, 'PC1')
  const job = (command: string, input = {}, options: Parameters<typeof runRemoteLocally>[2] = {}) => runRemoteLocally(home, script('PC1-main', command, { computer: 'PC1' }, {}, input), options)
  /** A name that Windows does not open the normal way (device name, dot at the end) can only be written by long path. */
  const raw = (rel: string) => `\\\\?\\${slot()}\\${rel.replace(/\//g, '\\')}`
  const put = (...names: string[]) => {
    for (const rel of names) {
      fs.mkdirSync(raw(rel.split('/').slice(0, -1).join('/')), { recursive: true })
      fs.writeFileSync(raw(rel), 'x')
    }
  }
  const commitIgnore = (text: string) => {
    fs.writeFileSync(path.join(repo, '.gitignore'), text)
    sh(repo, ['add', '-A'])
    sh(repo, ['commit', '-q', '-m', 'ignore file'])
  }

  describe('git clean', () => {
    const FIRST_CLEAN = "try { Invoke-Step 'git clean -q -fd'; $clean = $true }"
    /**
     * A run with a part of the remote script replaced: failure moments that cannot be set up from outside (git failing, the time
     * running out).
     */
    const jobWith = (command: string, options: Parameters<typeof runRemoteLocally>[2], ...swaps: Array<[string, string]>) => {
      let body = script('PC1-main', command, { computer: 'PC1' })
      for (const [from, to] of swaps) {
        expect(body.split(from)).toHaveLength(2)
        body = body.replace(from, () => to)
      }
      return runRemoteLocally(home, body, options)
    }
    const expectNotStarted = (run: { status: number | null; stdout: string }) => {
      expect(run.status).toBe(runthere.INFRA_EXIT_CODE)
      expect(run.stdout).not.toMatch(/^RAN/m)
    }

    it.each([
      ['end.', ['end']],
      ['test./z.js', ['test/x.js', 'test/sub/y.js']],
    ])('no tracked file goes missing even when git clean returns 0: with only %s present', (name, tracked) => {
      for (const rel of tracked) {
        fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true })
        fs.writeFileSync(path.join(repo, rel), 'tracked')
      }
      expect(job('exit 0').status).toBe(0)
      put(name)
      const run = job(`echo RAN& type ${tracked.map((rel) => rel.replace(/\//g, '\\')).join(' ')}`)
      expect(run.status).toBe(0)
      expect(run.stdout.match(/^tracked/gm) ?? []).not.toHaveLength(0)
      expect(tracked.filter((rel) => !fs.existsSync(raw(rel)))).toEqual([])
      expect(fs.existsSync(raw(name))).toBe(false)
      expect(run.stdout).toContain(`runthere: ${tracked.length} tracked file(s) missing after git clean, restored`)
      expect(job('exit 0').stdout).not.toContain('missing after git clean')
    }, 2 * PARALLEL_RUN_TIMEOUT_MS)

    it('if a tracked file cannot be restored: 125, its name is printed, the command does not run', () => {
      fs.writeFileSync(path.join(repo, 'end'), 'tracked')
      expect(job('exit 0').status).toBe(0)
      put('end.')
      const run = jobWith('echo RAN', NOT_STARTED, ['checkout -q -f --detach $sha"\n    $missing', '--version"\n    $missing'])
      expectNotStarted(run)
      expect(run.stderr).toMatch(/1 tracked file\(s\) missing from the work copy after cleaning: end;/)
      expect(job('type end').stdout).toContain('tracked')
    }, 2 * PARALLEL_RUN_TIMEOUT_MS)

    it('if check-ignore fails: 125, no file is deleted, the command does not run', () => {
      commitIgnore('*.log\n')
      expect(job('exit 0').status).toBe(0)
      const names = ['root.log', 'new/a.log', 'new/end.']
      put(...names)
      expectNotStarted(jobWith('echo RAN', NOT_STARTED, ['git check-ignore -z --stdin', 'git check-ignore -z --no-such-option']))
      expect(names.filter((rel) => !fs.existsSync(raw(rel)))).toEqual([])
    }, 2 * PARALLEL_RUN_TIMEOUT_MS)

    it('if the long path cleanup exceeds the time limit: 125, no file is deleted, the command does not run', () => {
      expect(job('exit 0').status).toBe(0)
      put('end.')
      const run = jobWith('echo RAN', NOT_STARTED, ['$from = Get-Date; $list = "$work.list"', '$from = (Get-Date).AddDays(-1); $list = "$work.list"'])
      expectNotStarted(run)
      expect(run.stderr).toContain('cleaning the work copy exceeded the time limit')
      expect(fs.existsSync(raw('end.'))).toBe(true)
    }, 2 * PARALLEL_RUN_TIMEOUT_MS)

    it.each([
      ['initial', FIRST_CLEAN],
      ['second', "try { Invoke-Step 'git clean -q -fd' }"],
    ])('the %s git clean cut off at the time limit: 125, the reason is printed, the command does not run', (_which, step) => {
      expect(job('exit 0').status).toBe(0)
      put('end.')
      const run = jobWith('echo RAN', NOT_STARTED, [step, "try { $script:prepState = 'prepare-timeout'; throw 'step interrupted' }"])
      expectNotStarted(run)
      expect(run.stderr).toContain('runthere: step interrupted')
    }, 2 * PARALLEL_RUN_TIMEOUT_MS)

    it.each([
      [['aux.txt'], DEVICE_NAME_FAILS],
      [['sub/aux.txt', 'sub/deep/con.txt'], DEVICE_NAME_FAILS],
      [['end.'], 1],
      [['sub/end.', 'sub/deep/stop.'], 1],
      [['nul/c.txt'], 1],
    ])('a name git cannot delete is deleted by long path and the run goes on: %j', (names, failures) => {
      expect(job('exit 0').status).toBe(0)
      put(...names)
      const run = job('echo RAN& exit 4')
      expect(run.stdout).toContain('RAN')
      expect(run.status).toBe(4)
      expect(run.stdout.match(/runthere: git clean failed, \d+ untracked/g) ?? []).toHaveLength(failures)
      expect(names.filter((rel) => fs.existsSync(raw(rel)))).toEqual([])
      expect(fs.readdirSync(path.dirname(slot())).filter((f) => f.includes('.list'))).toEqual([])
      expect(job('exit 0').stdout).not.toContain('git clean failed')
    }, 2 * PARALLEL_RUN_TIMEOUT_MS)

    it('when a name with a dot at the end is deleted, the tracked file with the name without the dot stays', () => {
      fs.writeFileSync(path.join(repo, 'end'), 'tracked')
      expect(job('exit 0').status).toBe(0)
      put('end.', 'aux.txt')
      const run = job('type end')
      expect(run.stdout).toContain('tracked')
      expect(run.status).toBe(0)
    }, PARALLEL_RUN_TIMEOUT_MS)

    it('a file that cannot be deleted: 125, its name is printed, the command does not run; once it is released the next run goes on', async () => {
      expect(job('exit 0').status).toBe(0)
      put('held.txt')
      const holder = spawn('powershell', ['-NoProfile', '-Command', `$f = [IO.File]::Open('${path.join(slot(), 'held.txt')}', 'Open', 'ReadWrite', 'None'); 'held'; Start-Sleep 90`])
      const closed = new Promise((resolve) => holder.once('close', resolve))
      try {
        await new Promise((resolve) => holder.stdout.once('data', resolve))
        const run = job('echo RAN', {}, NOT_STARTED)
        expect(run.status).toBe(runthere.INFRA_EXIT_CODE)
        expect(run.stderr).toMatch(/could not be removed from the work copy.*held\.txt/)
        expect(run.stdout).not.toMatch(/^RAN/m)
        expect(fs.existsSync(path.join(slot(), 'held.txt'))).toBe(true)
      } finally {
        holder.kill()
        await closed
      }
      expect(job('exit 6').status).toBe(6)
      expect(fs.existsSync(path.join(slot(), 'held.txt'))).toBe(false)
    }, 2 * PARALLEL_RUN_TIMEOUT_MS)

    it('the long path cleanup leaves ignored files (also inside an untracked folder) and nested repositories', () => {
      commitIgnore('report/\n*.log\nnode_modules/\n')
      expect(job('exit 0').status).toBe(0)
      const kept = ['report/r.txt', 'root.log', 'new/\u015f \u0131.log', 'new/node_modules/m.js', 'new/node_modules/aux.txt', 'repo/x.txt', 'new/inner/aux.txt']
      const gone = ['aux.txt', 'new/end.', 'new/\u011f \u0131.txt', 'new/sub/con.txt']
      put(...kept, ...gone)
      fs.chmodSync(raw('new/end.'), 0o444) // a read-only file is deleted too
      for (const dir of ['repo', 'new/inner']) sh(path.join(slot(), dir), ['init', '-q'])
      kept.push('repo/.git/HEAD', 'new/inner/.git/HEAD')
      const run = job('exit 0')
      expect(run.status).toBe(0)
      expect(run.stdout).toContain('git clean failed')
      expect(kept.filter((rel) => !fs.existsSync(raw(rel)))).toEqual([])
      expect(gone.filter((rel) => fs.existsSync(raw(rel)))).toEqual([])
      expect(fs.existsSync(raw('new/sub'))).toBe(false)
    }, PARALLEL_RUN_TIMEOUT_MS)

    it('the long path cleanup removes the link itself and leaves its target alone', () => {
      expect(job('exit 0').status).toBe(0)
      const target = path.join(tmp, 'dest')
      fs.mkdirSync(path.join(target, 'sub'), { recursive: true })
      for (const f of ['h.txt', 'sub/d.txt']) fs.writeFileSync(path.join(target, f), 'x')
      put('new/aux.txt')
      fs.symlinkSync(target, path.join(slot(), 'new', 'link'), 'junction')
      fs.symlinkSync(target, path.join(slot(), 'link'), 'junction')
      // git itself must delete nothing: the link has to be removed on the path of the tool
      const run = jobWith('exit 0', {}, [FIRST_CLEAN, "try { throw 'failed' }"])
      expect(run.status).toBe(0)
      expect(run.stdout).toContain('git clean failed, 3 untracked')
      expect(fs.readdirSync(slot())).not.toEqual(expect.arrayContaining(['link']))
      expect(fs.existsSync(raw('new'))).toBe(false)
      expect((fs.readdirSync(target, { recursive: true }) as string[]).sort()).toEqual(['sub', 'sub\\d.txt', 'h.txt'].sort())
    }, PARALLEL_RUN_TIMEOUT_MS)
  })

  it('branch stamp: an empty .line counts as another branch, a missing or an equal one does not (cleanOnBranchChange list)', () => {
    commitIgnore('.env\n')
    const env = () => path.join(slot(), '.env')
    const leftAfter = (change: () => void) => {
      fs.writeFileSync(env(), 'A')
      change()
      expect(job('exit 0').status).toBe(0)
      return fs.existsSync(env())
    }
    expect(job('exit 0').status).toBe(0)
    expect(fs.readFileSync(`${slot()}.line`, 'utf8').trim()).not.toBe('')
    expect(leftAfter(() => undefined)).toBe(true)
    expect(leftAfter(() => fs.writeFileSync(`${slot()}.line`, ''))).toBe(false)
    expect(leftAfter(() => fs.rmSync(`${slot()}.line`))).toBe(true)
  }, 2 * PARALLEL_RUN_TIMEOUT_MS)

  describe('--stdin', () => {
    const inputFile = '.run-input-0123456789abcdef.txt'
    const inputs = () => fs.readdirSync(slot()).filter((f) => f.startsWith('.run-input'))
    const marker = () => fs.existsSync(`${slot()}.stdin`)
    const reader = (code = 0) => writeNode('read.js', `const fs = require('fs'); console.log('INPUT ' + fs.readFileSync(0, 'utf8').trim() + ' ' + fs.readdirSync('.').filter((f) => /^\\.run-input-[0-9a-f]{16}\\.txt$/.test(f)).length); process.exitCode = ${code}`)

    it('files in the repository with the old and the fixed name do not change; the file is gone whether the run passes or fails; the log shows the fixed name', () => {
      const { env } = setUp()
      for (const name of ['.runthere-stdin.txt', runthere.INPUT_FILE]) fs.writeFileSync(path.join(repo, name), 'from-repo')
      sh(repo, ['add', '-A'])
      sh(repo, ['commit', '-q', '-m', 'files named like the input'])
      for (const code of [0, 3]) {
        const run = spawnSync(process.execPath, [path.resolve('runthere.cjs'), '--stdin', 'node', reader(code)], { cwd: repo, encoding: 'utf8', env, input: 'hidden list' })
        expect(run.stdout).toContain('INPUT hidden list 1')
        expect(run.status).toBe(code)
        expect(inputs()).toEqual([runthere.INPUT_FILE])
        expect(marker()).toBe(false)
        for (const name of ['.runthere-stdin.txt', runthere.INPUT_FILE]) expect(fs.readFileSync(path.join(slot(), name), 'utf8')).toBe('from-repo')
      }
      const commands = records().map((r) => r.command)
      expect(new Set(commands).size).toBe(1)
      expect(commands[0]).toMatch(/ < \.run-input\.txt$/)
    }, 2 * PARALLEL_RUN_TIMEOUT_MS)

    it('while the run is going, the stamp next to the slot holds the name of the input file', () => {
      const run = job(`type "${slot()}.stdin"`, { stdin: 'hidden', inputFile })
      expect(run.status).toBe(0)
      expect(run.stdout).toContain(inputFile)
      expect(marker()).toBe(false)
    }, PARALLEL_RUN_TIMEOUT_MS)

    it('no file stays when the preparation fails after the input was written', () => {
      const run = job('echo RAN', { stdin: 'hidden', inputFile, subDir: 'absent' }, NOT_STARTED)
      expect(run.status).toBe(runthere.INFRA_EXIT_CODE)
      expect(run.stderr).toContain('folder absent does not exist')
      expect(inputs()).toEqual([])
      expect(marker()).toBe(false)
    }, PARALLEL_RUN_TIMEOUT_MS)

    it('on a name clash 125: the existing file is neither changed nor deleted, the command does not run', () => {
      fs.writeFileSync(path.join(repo, inputFile), 'foreign')
      const run = job('echo RAN', { stdin: 'hidden', inputFile }, NOT_STARTED)
      expect(run.status).toBe(runthere.INFRA_EXIT_CODE)
      expect(run.stderr).toContain(`input file ${inputFile} could not be created`)
      expect(run.stdout).not.toMatch(/^RAN/m)
      expect(fs.readFileSync(path.join(slot(), inputFile), 'utf8')).toBe('foreign')
    }, PARALLEL_RUN_TIMEOUT_MS)

    it('the input of a run whose script was killed is deleted by the next run even if the project ignores *.txt; a file that is not in the stamp stays', () => {
      commitIgnore('*.txt\n')
      expect(job('exit 0').status).toBe(0)
      const other = '.run-input-fedcba9876543210.txt'
      put(inputFile, other)
      fs.writeFileSync(`${slot()}.stdin`, inputFile)
      expect(job('exit 0').status).toBe(0)
      expect(inputs()).toEqual([other])
      expect(marker()).toBe(false)
      // the stamp only gets a name deleted that the tool generates
      put('important.txt')
      fs.writeFileSync(`${slot()}.stdin`, 'important.txt')
      expect(job('exit 0').status).toBe(0)
      expect(fs.existsSync(raw('important.txt'))).toBe(true)
    }, 2 * PARALLEL_RUN_TIMEOUT_MS)
  })

  describe('transfer leftovers', () => {
    it('names the tool really generates are deleted after 24 hours; ones without an ID, with a new date or newly written stay', () => {
      const { cli } = setUp()
      expect(cli(['--collect', 'report', 'node', '-v']).status).toBe(0)
      const sent = fs.readFileSync(path.join(tmp, 'last-script.ps1'), 'utf8')
      const produced = (re: RegExp, text: string) => {
        const name = re.exec(text)?.[1]
        if (!name) throw new Error(`generated name not found: ${re.source}`)
        return name
      }
      const bundle = produced(/^\$bundleFile = '([^']+)'/m, sent)
      const pack = produced(/^\$resultPackage = '([^']+)'/m, sent)
      const runFile = produced(/(runthere-run-[^"'\s]+\.ps1)/, fs.readFileSync(path.join(tmp, 'ssh.log'), 'utf8'))
      const old = Date.now() - 25 * HOUR
      const aged = (name: string) => name.replace(/\d{8}-\d{6}(?=-[0-9a-f]+(?:-[0-9a-f]{16})?\.(?:bundle|package)$)/, runthere.runId(new Date(old), '').slice(0, 15))
      expect(aged(bundle)).not.toBe(bundle)
      expect(aged(pack)).not.toBe(pack)
      const gone = [aged(bundle), `${aged(bundle)}.lock`, aged(pack), runFile, `${runFile}.claim`, `${runFile}.cancel`]
      const kept: Array<[string, number]> = [
        [bundle, old], [pack, old], [aged(bundle).replace(/([0-9a-f]{8})\.bundle$/, '00000000.bundle'), Date.now()],
        ['runthere-p-backup.bundle', old], ['runthere-collect-old.package', old], ['runthere-run-mynotes.ps1', old], ['runthere-p-20001399-999999-aaaaaaaa.bundle', old],
      ]
      for (const [name, at] of [...gone.map((n): [string, number] => [n, old]), ...kept]) {
        fs.writeFileSync(path.join(home, name), 'x')
        fs.utimesSync(path.join(home, name), new Date(at), new Date(at))
      }
      expect(cli(['node', '-v']).status).toBe(0)
      const left = fs.readdirSync(home)
      expect(gone.filter((n) => left.includes(n))).toEqual([])
      expect(kept.map(([n]) => n).filter((n) => !left.includes(n))).toEqual([])
    }, 2 * PARALLEL_RUN_TIMEOUT_MS)
  })

  describe('tr-TR culture', () => {
    it('device name rule: CONIN$ and conin$ are both caught', () => {
      const lines = script('PC1-main', 'exit 0').split('\n').filter((l) => /^\$reservedName = |^function Test-(?:Line|UnfitName)\(/.test(l))
      expect(lines).toHaveLength(3)
      const names = ['CONIN$', 'conin$', 'CONIN$.txt', 'AUX.txt', 'LPT1', 'end.', 'fine.txt', 'FINE.txt']
      const run = runRemoteLocally(home, `${TURKISH}${lines.join('\n')}\n[Console]::Out.WriteLine((@(${names.map((n) => `'${n}'`).join(', ')}) | ForEach-Object { [int](Test-UnfitName $_) }) -join '')`)
      expect(run.stdout.trim()).toBe('11111100')
    }, PARALLEL_RUN_TIMEOUT_MS)

    it('leftover process proof: the one of a project with an I in its name is also found despite a different letter case', () => {
      const text = script('PC1-main', 'exit 0')
      const body = text.slice(text.indexOf('function Get-ProofFiles {'), text.indexOf('function Test-LockHeld('))
      const suffix = /Extension -eq '([^']+)'/.exec(body)?.[1]
      fs.writeFileSync(path.join(home, `unit${suffix}`), 'x')
      const run = runRemoteLocally(home, `${TURKISH}$base = '${path.join(home, 'UNIT')}'; $workRoot = '${path.join(home, 'missing')}'\n${body}\n[Console]::Out.WriteLine(@(Get-ProofFiles).Count)`)
      expect(run.stdout.trim()).toBe('1')
    }, PARALLEL_RUN_TIMEOUT_MS)

    it('--collect: a CONIN$ name is skipped and counted, the other files arrive', async () => {
      const make = writeNode('write.js', `const fs = require('fs'), path = require('path'); fs.mkdirSync('report'); fs.writeFileSync('report/a.txt', 'a'); fs.writeFileSync('\\\\\\\\?\\\\' + path.resolve('report/a.txt').replace('a.txt', 'CONIN$.txt'), 'x'); process.exitCode = 5`)
      const pack = 'runthere-collect-x.package'
      const run = runRemoteLocally(home, TURKISH + script('PC1-main', `node ${make}`, { computer: 'PC1' }, {}, { collect: { paths: ['report'], package: pack }, beat: 't' }))
      expect(run.status).toBe(5)
      expect(run.stderr).toContain('"unfit":1')
      const dest = path.join(tmp, 'incoming')
      const packed = gunzipSync(fs.readFileSync(path.join(home, pack)))
      await runthere.unpackResults((async function* () { yield packed })(), dest, { paths: ['report'], maxFiles: 10, maxBytes: 1000 })
      expect(fs.readdirSync(path.join(dest, 'report'))).toEqual(['a.txt'])
    }, PARALLEL_RUN_TIMEOUT_MS)

    it.each([['OFFICE-PC', 'office'], ['office-pc', 'OFFICE-PC'], ['WIN-INK', 'win-ink'], ['win-ink', 'WIN-INK']])('--history --computer: %s is found when searched as "%s"', (computer, filter) => {
      const log = path.join(home, 'runthere-log')
      fs.mkdirSync(log)
      const line = (id: string, name: string) => JSON.stringify({ id, computer: name, event: 'started' })
      fs.writeFileSync(path.join(log, 'runs.jsonl'), `${line('match', computer)}\n${line('other', 'OTHER')}\n`)
      const run = runRemoteLocally(home, TURKISH + runthere.buildHistoryScript(filter, 20))
      expect(runthere.parseHistory(run.stdout).map((r: { id: string }) => r.id)).toEqual(['match'])
    }, PARALLEL_RUN_TIMEOUT_MS)

    it('--history --computer: a computer name with a dotted capital I and a dotless i is found with the spelling in the log', () => {
      const { cli, env } = setUp()
      expect(cli(['node', '-v'], { RUNTHERE_COMPUTER: '\u0130\u015e-I\u0131-PC' }).status).toBe(0)
      const stored = records()[0].computer
      for (const filter of ['\u0130\u015e-I\u0131-PC', stored, stored.toLowerCase()]) {
        const name = runthere.parseArgs(['--history', '--computer', filter]).computer
        const run = runRemoteLocally(home, TURKISH + runthere.buildHistoryScript(name, 20))
        expect([filter, runthere.parseHistory(run.stdout).length]).toEqual([filter, 1])
      }
      expect(spawnSync(process.execPath, [path.resolve('runthere.cjs'), '--history', '--computer', stored.toLowerCase()], { cwd: repo, encoding: 'utf8', env }).stdout).toContain(stored)
    }, 2 * PARALLEL_RUN_TIMEOUT_MS)

    it('--check: a leftover process in the slot of a computer with an I in its name is listed', () => {
      const dir = path.join(home, 'project-work', 'slot-WIN-1')
      fs.mkdirSync(dir, { recursive: true })
      const file = path.join(dir, 'wait.js')
      fs.writeFileSync(file, 'setTimeout(() => {}, 90000)')
      // A process whose parent has died: a process under the connection (sshd) does not count as a leftover
      const starter = `const c = require('child_process').spawn(process.execPath, [${JSON.stringify(file)}], { detached: true, stdio: 'ignore', windowsHide: true }); c.unref(); console.log(c.pid)`
      const pid = Number(spawnSync(process.execPath, ['-e', starter], { encoding: 'utf8', env: CLEAN_ENV }).stdout)
      const left = { pid, seenAt: Date.now() }
      try {
        expect(alive(left)).toBe(true)
        const run = runRemoteLocally(home, TURKISH + runthere.buildCheckScript('project'))
        expect(run.stdout).toMatch(new RegExp(`node\\.exe ${pid}, slot-WIN-1, .*left alone`))
      } finally {
        killProcs([left])
      }
    }, PARALLEL_RUN_TIMEOUT_MS)
  })
})
