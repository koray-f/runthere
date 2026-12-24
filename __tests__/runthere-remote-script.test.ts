import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import * as runthere from '../runthere.cjs'
import { CLEAN_ENV, IS_WINDOWS, PARALLEL_RUN_TIMEOUT_MS, SHA, holdFile, jobTools, newJobDirs, newRepo, removeJobDirs, runRemoteLocally, sh, slotDir, startRemoteLocally } from './helpers/runthere-test-helpers'

/**
 * The remote script of runthere.cjs, run log and security: the real PowerShell script runs in a temporary home folder. The pure
 * parts are in runthere.test.ts.
 */

// The remote shell is Windows PowerShell 5.1: it can run on Windows only (the pure parts are enough on Linux CI).
const describeWindows = IS_WINDOWS ? describe : describe.skip // the PowerShell 5.1 script runs on Windows only; the pure parts run everywhere
describeWindows('runthere.cjs remote script (Windows, locally)', () => {
  let tmp: string
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'runthere-remote-'))
  })
  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true })
  })

  function bundleFor(repo: string, home: string, name: string, known: string[] = []): { sha: string; bundleFile: string } {
    const sha = runthere.snapshotCommit(repo)
    const ref = `${runthere.SNAPSHOT_REF_PREFIX}${name}`
    sh(repo, ['update-ref', ref, sha])
    const bundleFile = `runthere-${name}.bundle`
    sh(repo, ['bundle', 'create', '-q', path.join(home, bundleFile), ref, ...known.map((c) => `^${c}`)])
    return { sha, bundleFile }
  }

  it('first use sets up the main copy, the work copy links the packages, the exit code comes back unchanged', () => {
    const repo = newRepo(path.join(tmp, 'repo'))
    const home = path.join(tmp, 'home')
    fs.mkdirSync(home)
    // install: node_modules + marker file; prepare in the work copy on every run
    const config = runthere.normalizeConfig({
      install: ['node -e "require(\'fs\').mkdirSync(\'node_modules\');require(\'fs\').writeFileSync(\'node_modules/installed\',process.cwd())"'],
      prepare: ['node -e "require(\'fs\').writeFileSync(\'ready.txt\',process.env.TEST_ENV)"'],
      env: { TEST_ENV: 'yes' },
    })
    const first = bundleFor(repo, home, 'main')
    const run1 = runRemoteLocally(home, runthere.buildRemoteScript({
      folder: 'project', name: 'main', sha: first.sha, bundleFile: first.bundleFile, command: 'node -e "process.exit(7)"', config,
    }))
    expect(run1.stderr).toBe('')
    expect(run1.status).toBe(7)
    const base = path.join(home, 'project')
    // the work copy is the first slot of this computer
    const work = slotDir(home, 1)
    expect(fs.readFileSync(path.join(base, 'node_modules', 'installed'), 'utf8')).toBe(base)
    expect(fs.readFileSync(`${base}.install`, 'utf8').trim()).toBe('ok')
    expect(fs.existsSync(path.join(home, first.bundleFile))).toBe(false)
    // the work copy is linked to the packages of the main copy (junction), it has no install of its own
    expect(fs.lstatSync(path.join(work, 'node_modules')).isSymbolicLink()).toBe(true)
    expect(fs.readFileSync(path.join(work, 'node_modules', 'installed'), 'utf8')).toBe(base)
    expect(fs.readFileSync(path.join(work, 'ready.txt'), 'utf8')).toBe('yes')

    // second run: uncommitted change + changed dependency file → separate install for this copy; the link is removed with rmdir
    fs.writeFileSync(path.join(repo, 'package-lock.json'), '{"v":2}\n')
    const second = bundleFor(repo, home, 'main', [first.sha])
    const run2 = runRemoteLocally(home, runthere.buildRemoteScript({
      folder: 'project', name: 'main', sha: second.sha, bundleFile: second.bundleFile, command: 'node -e "process.exit(0)"', config,
    }))
    expect(run2.status).toBe(0)
    // the line ending follows the machine's core.autocrlf (default of Git for Windows): the content is compared
    expect(fs.readFileSync(path.join(work, 'package-lock.json'), 'utf8').replace(/\r/g, '')).toBe('{"v":2}\n')
    expect(fs.lstatSync(path.join(work, 'node_modules')).isSymbolicLink()).toBe(false)
    expect(fs.readFileSync(path.join(work, 'node_modules', 'installed'), 'utf8')).toBe(work)
    // the packages of the main copy are still there
    expect(fs.readFileSync(path.join(base, 'node_modules', 'installed'), 'utf8')).toBe(base)
  })

  it('slot: a new branch reuses a free slot (only the difference changes, the ignored cache stays), the command runs at low priority', () => {
    const repo = newRepo(path.join(tmp, 'repo'))
    const home = path.join(tmp, 'home')
    fs.mkdirSync(home)
    fs.writeFileSync(path.join(repo, '.gitignore'), '*.cache\n')
    sh(repo, ['add', '-A'])
    sh(repo, ['commit', '-q', '-m', 'ignored'])
    const config = runthere.normalizeConfig({ install: [] })
    const first = bundleFor(repo, home, 'PC1-branch-a')
    // os.getPriority: Windows BelowNormal = 10; measured in a node process that is a child of cmd (inherited)
    const priority = 'node -e "console.log(\'priority=\' + require(\'os\').getPriority())"'
    const run1 = runRemoteLocally(home, runthere.buildRemoteScript({
      folder: 'project', name: 'PC1-branch-a', sha: first.sha, bundleFile: first.bundleFile, command: priority, config, meta: { computer: 'PC1' },
    }))
    expect(run1.status).toBe(0)
    expect(run1.stdout).toContain('priority=10')
    const slot = slotDir(home, 1, 'PC1')
    fs.writeFileSync(path.join(slot, 'build.cache'), 'warm')

    // another branch (new name), new commit: no new copy, the first slot moves to that commit
    fs.writeFileSync(path.join(repo, 'a.txt'), 'branch-b\n')
    const second = bundleFor(repo, home, 'PC1-branch-b', [first.sha])
    const run2 = runRemoteLocally(home, runthere.buildRemoteScript({
      folder: 'project', name: 'PC1-branch-b', sha: second.sha, bundleFile: second.bundleFile, command: 'exit 0', config, meta: { computer: 'PC1' },
    }))
    expect(run2.status).toBe(0)
    expect(fs.readFileSync(path.join(slot, 'a.txt'), 'utf8').replace(/\r/g, '')).toBe('branch-b\n')
    expect(fs.readFileSync(path.join(slot, 'build.cache'), 'utf8')).toBe('warm')
    expect(fs.readFileSync(`${slot}.branch`, 'utf8').trim()).toBe('PC1-branch-b')
    expect(fs.existsSync(slotDir(home, 2, 'PC1'))).toBe(false)
    // another computer opens its own slot even with the same branch name
    const run3 = runRemoteLocally(home, runthere.buildRemoteScript({
      folder: 'project', name: 'PC2-branch-b', sha: second.sha, bundleFile: null, command: 'exit 0', config, meta: { computer: 'PC2' },
    }))
    expect(run3.status).toBe(0)
    expect(fs.existsSync(path.join(slotDir(home, 1, 'PC2'), 'a.txt'))).toBe(true)
    expect(fs.readFileSync(`${slot}.branch`, 'utf8').trim()).toBe('PC1-branch-b')

    // while the slot is busy (another run holds its lock), even the same branch goes to the second slot; a slot carries one run at a
    // time
    const held = fs.openSync(`${slot}.lock`, 'r+')
    try {
      const run4 = runRemoteLocally(home, runthere.buildRemoteScript({
        folder: 'project', name: 'PC1-branch-b', sha: second.sha, bundleFile: null, command: 'exit 0', config, meta: { computer: 'PC1' },
      }))
      expect(run4.status).toBe(0)
      expect(run4.stdout).toContain(path.basename(slotDir(home, 2, 'PC1')))
    } finally {
      fs.closeSync(held)
    }
  })

  it('when the remote machine fetches origin, a pushed commit arrives without a bundle; if the fetch fails, the list still comes back', () => {
    const repo = newRepo(path.join(tmp, 'repo'))
    const home = path.join(tmp, 'home')
    fs.mkdirSync(home)
    const origin = path.join(tmp, 'origin.git')
    sh(tmp, ['init', '-q', '--bare', origin])
    const config = runthere.normalizeConfig({ install: [] })
    const first = bundleFor(repo, home, 'main')
    expect(runRemoteLocally(home, runthere.buildRemoteScript({
      folder: 'project', name: 'main', sha: first.sha, bundleFile: first.bundleFile, command: 'exit 0', config,
    })).status).toBe(0)

    // the new commit was pushed to origin only (a local bare repository stands in for the server)
    fs.writeFileSync(path.join(repo, 'a.txt'), 'two\n')
    sh(repo, ['commit', '-q', '-am', 'two'])
    sh(repo, ['push', '-q', origin, 'main'])
    const pushed = sh(repo, ['rev-parse', 'HEAD'])
    const known = runRemoteLocally(home, runthere.buildKnownRefsScript('project', origin))
    expect(known.status).toBe(0)
    const parsed = runthere.parseKnownRefs(known.stdout)
    expect(parsed.fetch).toBe('ok')
    expect(parsed.candidates).toContain(pushed)

    // no bundle: the work copy moves to the fetched commit, the ref keeps it
    const run = runRemoteLocally(home, runthere.buildRemoteScript({
      folder: 'project', name: 'main', sha: pushed, bundleFile: null, command: 'exit 0', config,
    }))
    expect(run.stderr).toBe('')
    expect(run.status).toBe(0)
    expect(fs.readFileSync(path.join(slotDir(home, 1), 'a.txt'), 'utf8').replace(/\r/g, '')).toBe('two\n')
    expect(sh(path.join(home, 'project'), ['rev-parse', `${runthere.SNAPSHOT_REF_PREFIX}main`])).toBe(pushed)

    // unreachable origin: an error line + the known commits (the bundle way still works)
    const failed = runthere.parseKnownRefs(runRemoteLocally(home, runthere.buildKnownRefsScript('project', path.join(tmp, 'missing.git'))).stdout)
    expect(failed.fetch).toBe('fail')
    expect(failed.fetchError).not.toBe('')
    expect(failed.candidates).toContain(pushed)
  })

  // Broken on purpose: commands 1, 2 and 3 fail in turn; all run every time, total = code of the first failure, each has its own
  // record
  it('sequence: prepare once, commands in order; whichever fails, all run, the total fails, each command has its own record', () => {
    const repo = newRepo(path.join(tmp, 'repo'))
    const home = path.join(tmp, 'home')
    fs.mkdirSync(home)
    const config = runthere.normalizeConfig({ install: [], prepare: ['node -e "require(\'fs\').appendFileSync(\'prepare.txt\', \'x\')"'] })
    const step = (n: number, code: number) => `node -e "require('fs').appendFileSync('executed.txt', '${n}'); process.exit(${code})"`
    const logFile = path.join(home, 'runthere-log', 'runs.jsonl')
    const name = 'PC1-sequence'
    const snap = bundleFor(repo, home, name)
    const cases: Array<[number, number]> = [[1, 3], [2, 4], [3, 5], [0, 0]]
    for (const [failing, code] of cases) {
      // the first send uses a bundle, the later ones have the same commit (no transfer)
      const bundleFile = failing === 1 ? snap.bundleFile : null
      const commands = [1, 2, 3].map((n) => step(n, n === failing ? code : 0))
      const run = runRemoteLocally(home, runthere.buildRemoteScript({
        folder: 'project', name, sha: snap.sha, bundleFile, commands, config, meta: { id: `group-${failing}`, computer: 'PC1' },
      }))
      expect(run.status).toBe(code)
      expect(run.stdout).toContain('[3/3]')
      expect(run.stdout).toContain(`exit code = first failure (${code})`)
      const slot = slotDir(home, 1, 'PC1')
      // prepare once, three commands in order (git clean deletes the trace files on every send)
      expect(fs.readFileSync(path.join(slot, 'prepare.txt'), 'utf8')).toBe('x')
      expect(fs.readFileSync(path.join(slot, 'executed.txt'), 'utf8')).toBe('123')
      const ended = fs.readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((r) => r.event === 'finished' && r.group === `group-${failing}`)
      expect(ended.map((r) => [r.order, r.exit])).toEqual([1, 2, 3].map((n) => [n, n === failing ? code : 0]))
      expect(typeof ended[0].prepare).toBe('number')
      expect(ended.slice(1).map((r) => r.prepare)).toEqual([0, 0])
      expect(new Set(ended.map((r) => r.output)).size).toBe(3)
    }
  })

  it('sequence: if prepare fails, no command runs and each command has a prepare error record', () => {
    const repo = newRepo(path.join(tmp, 'repo'))
    const home = path.join(tmp, 'home')
    fs.mkdirSync(home)
    const config = runthere.normalizeConfig({ install: [], prepare: ['node -e "process.exit(9)"'] })
    const snap = bundleFor(repo, home, 'PC1-x')
    const run = runRemoteLocally(home, runthere.buildRemoteScript({
      folder: 'project', name: 'PC1-x', sha: snap.sha, bundleFile: snap.bundleFile, commands: ['node -e "require(\'fs\').writeFileSync(\'ran.txt\',\'1\')"', 'exit 0'],
      config, meta: { id: 'prep', computer: 'PC1' },
    }), { codes: [runthere.INFRA_EXIT_CODE] })
    expect(run.status).toBe(runthere.INFRA_EXIT_CODE)
    expect(fs.existsSync(path.join(slotDir(home, 1, 'PC1'), 'ran.txt'))).toBe(false)
    const ended = fs.readFileSync(path.join(home, 'runthere-log', 'runs.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((r) => r.event === 'finished')
    expect(ended.map((r) => [r.order, r.exit])).toEqual([[1, runthere.INFRA_EXIT_CODE], [2, runthere.INFRA_EXIT_CODE]])
    expect(ended.every((r) => String(r.note).startsWith('preparation failed'))).toBe(true)
  })

  it('type cache: a new slot takes the tsbuildinfo file of the most recently used matching slot; left alone if the tsconfig differs or the file exists', () => {
    const repo = newRepo(path.join(tmp, 'repo'))
    const home = path.join(tmp, 'home')
    fs.mkdirSync(home)
    fs.writeFileSync(path.join(repo, '.gitignore'), 'node_modules\n*.tsbuildinfo\n')
    fs.writeFileSync(path.join(repo, 'tsconfig.json'), '{"compilerOptions":{"incremental":true}}\n')
    sh(repo, ['add', '-A'])
    sh(repo, ['commit', '-q', '-m', 'ts'])
    // "TypeScript" is installed in the main copy; the slots link to it (same version)
    const install = 'node -e "require(\'fs\').mkdirSync(\'node_modules/typescript\',{recursive:true});require(\'fs\').writeFileSync(\'node_modules/typescript/package.json\',JSON.stringify({version:\'5.0.0\'}))"'
    const config = runthere.normalizeConfig({ install: [install] })
    const sent: string[] = []
    /**
     * Sends the working tree: a commit the remote machine lacks goes in a bundle, a present one without a transfer (like the real
     * tool).
     */
    const send = (computer: string) => {
      const sha = runthere.snapshotCommit(repo)
      let bundleFile: string | null = null
      if (!sent.includes(sha)) {
        bundleFile = bundleFor(repo, home, `${computer}-main`, sent).bundleFile
        sent.push(sha)
      }
      const run = runRemoteLocally(home, runthere.buildRemoteScript({
        folder: 'project', name: `${computer}-main`, sha, bundleFile, command: 'exit 0', config, meta: { computer },
      }))
      expect(run.status).toBe(0)
      return { run, sha }
    }
    send('PC1')
    const warm = path.join(slotDir(home, 1, 'PC1'), 'tsconfig.tsbuildinfo')
    fs.writeFileSync(warm, '{"warm":true}')

    const seeded = send('PC2')
    expect(seeded.run.stdout).toContain(`type cache seeded from ${path.basename(slotDir(home, 1, 'PC1'))}`)
    const pc2 = path.join(slotDir(home, 1, 'PC2'), 'tsconfig.tsbuildinfo')
    expect(fs.readFileSync(pc2, 'utf8')).toBe('{"warm":true}')
    // a file the slot already has is not overwritten
    fs.writeFileSync(pc2, '{"own":true}')
    send('PC2')
    expect(fs.readFileSync(pc2, 'utf8')).toBe('{"own":true}')

    // the tsconfig differs (changed in the working tree): the key does not match, nothing is copied
    fs.writeFileSync(path.join(repo, 'tsconfig.json'), '{"compilerOptions":{"incremental":true,"strict":true}}\n')
    const changed = send('PC3')
    expect(changed.run.stdout).not.toContain('type cache seeded')
    expect(fs.existsSync(path.join(slotDir(home, 1, 'PC3'), 'tsconfig.tsbuildinfo'))).toBe(false)

    // if a run is active in the source slot (lock), the file may be incomplete: skipped
    fs.writeFileSync(path.join(repo, 'tsconfig.json'), '{"compilerOptions":{"incremental":true}}\n')
    const held = fs.openSync(`${slotDir(home, 1, 'PC1')}.lock`, 'r+')
    const held2 = fs.openSync(`${slotDir(home, 1, 'PC2')}.lock`, 'r+')
    try {
      const busy = send('PC4')
      expect(busy.run.stdout).not.toContain('type cache seeded')
    } finally {
      fs.closeSync(held)
      fs.closeSync(held2)
    }
  })

  it('the --check script carries the free disk threshold and the search service (WSearch) check', () => {
    const script = runthere.buildCheckScript('project')
    expect(script).toContain(`$free -lt ${runthere.LOW_DISK_GB}`)
    expect(script).toContain('Get-Service -Name WSearch')
    expect(script).toContain("'Running'")
    expect(script).toContain('Set-Service WSearch -StartupType Disabled')
  })

  it('the known-commits list and the --check script work without a main copy too', () => {
    const home = path.join(tmp, 'home')
    fs.mkdirSync(home)
    expect(runRemoteLocally(home, runthere.buildKnownRefsScript('project')).stdout.trim()).toBe('NO_BASE')
    const check = runRemoteLocally(home, runthere.buildCheckScript('project'))
    expect(check.status).toBe(0)
    expect(check.stdout).toContain('main copy')
  })
})

describeWindows('runthere.cjs run log (Windows, locally)', () => {
  let tmp: string, home: string, repo: string
  beforeEach(() => { ({ tmp, home, repo } = newJobDirs()) })
  afterEach(() => removeJobDirs(tmp))
  const { config, logFile, records, script, writeNode } = jobTools(() => ({ home, repo, tmp }))

  it('successful run: output arrives live and byte for byte, two log lines, the last 200 lines masked in the file; history and output are read', () => {
    const token = `ghp_${'Z9'.repeat(15)}`
    const printer = writeNode('write.js', `for (let i = 1; i <= 250; i++) console.log('line ' + i)\nconsole.log('text \u011f\u00fc\u015f\u0131\u00f6\u00e7 ✓')\nconsole.log('${token} ' + process.env.HIDDEN_ENV)\nconsole.error('error stream')\n`)
    const run = runRemoteLocally(home, script('PC1-main', `node ${printer}`, { id: '20010106-100000-aa01', computer: 'PC1' }))
    expect(run.stderr).toBe('')
    expect(run.status).toBe(0)
    expect(run.stdout).toContain('[run 20010106-100000-aa01]')
    expect(run.stdout).toContain('line 1\n')
    expect(run.stdout).toContain('text \u011f\u00fc\u015f\u0131\u00f6\u00e7 ✓')
    expect(run.stdout).toContain('error stream')

    const [start, end] = records()
    expect(start).toMatchObject({ id: '20010106-100000-aa01', event: 'started', computer: 'PC1', project: 'project', branch: 'release/x', transfer: 'bundle' })
    expect(end).toMatchObject({ id: '20010106-100000-aa01', event: 'finished', exit: 0, output: '20010106-100000-aa01-PC1-main.txt' })
    expect(typeof end.seconds).toBe('number')
    expect(fs.readFileSync(logFile(), 'utf8')).not.toContain('hidden-value-123')

    const out = fs.readFileSync(path.join(home, 'runthere-log', 'output', end.output), 'utf8').replace(/\r/g, '').trimEnd().split('\n')
    expect(out).toHaveLength(runthere.OUTPUT_TAIL_LINES)
    expect(out).toContain('text \u011f\u00fc\u015f\u0131\u00f6\u00e7 ✓')
    expect(out.join('\n')).not.toContain(token)
    expect(out.join('\n')).not.toContain('hidden-value-123')
    expect(out).toContain('*** ***')
    expect(out[0]).toBe('line 54')
    // no temporary full output file is left
    expect(fs.existsSync(`${slotDir(home, 1, 'PC1')}.out`)).toBe(false)
    expect(end.slot).toBe(path.basename(slotDir(home, 1, 'PC1')))

    const history = runRemoteLocally(home, runthere.buildHistoryScript('', 20))
    expect(runthere.parseHistory(history.stdout)).toHaveLength(1)
    const output = runthere.parseOutputResponse(runRemoteLocally(home, runthere.buildOutputScript('100000-aa01')).stdout)
    expect(output?.text).toContain('text \u011f\u00fc\u015f\u0131\u00f6\u00e7 ✓')
    expect(runRemoteLocally(home, runthere.buildOutputScript('missing')).stdout.trim()).toBe('NO_OUTPUT')
  })

  it('time: the total runs from the sender\'s start to the end of the command and the stages add up to it; waiting for a slot is separate from prepare', async () => {
    // the sender started 5 s earlier (remote clock), 3 s of it in measured stages: the remaining ~2 s are the connection
    const timing = () => ({ stages: { snapshot: 1, state: 1.5, transfer: 0.5 }, remoteStartMs: Date.now() - 5000 })
    expect(runRemoteLocally(home, script('PC1-main', 'exit 0', { id: '20010110-100000-aa01', computer: 'PC1' }, { slots: 1 }, { timing: timing() })).status).toBe(0)
    const first = records().at(-1)
    expect(Object.keys(first.stages)).toEqual(['snapshot', 'state', 'transfer', 'connection', 'wait', 'prepare', 'command'])
    expect(first.stages).toMatchObject({ snapshot: 1, state: 1.5, transfer: 0.5 })
    expect(first.stages.connection).toBeGreaterThanOrEqual(1.9)
    const sum = (r: { stages: Record<string, number> }) => Object.values(r.stages).reduce((a, b) => a + b, 0)
    expect(Math.abs(sum(first) - first.total)).toBeLessThan(0.5)
    expect(first.total).toBeGreaterThanOrEqual(5)
    expect(first.stages.wait).toBeLessThan(1)
    // fractions of a second are kept: PowerShell [math]::Max(0, x) picked the integer overload and rounded
    expect(Math.abs(first.stages.wait + first.stages.prepare + first.stages.command - first.seconds)).toBeLessThan(0.25)
    const stagesBody = script('PC1-main', 'exit 0').split('function Format-Stages')[1]?.split('function Complete-Run')[0] ?? ''
    expect(stagesBody).toContain('[math]::Max([double]0, ')
    expect(stagesBody).not.toContain('[math]::Max(0, ')

    // another run holds the only slot: the wait is visible and not mixed into the inner prepare; the old meaning of the "prepare"
    // field (wait included) is kept
    const lock = `${slotDir(home, 1, 'PC1')}.lock`
    const holder = await holdFile(tmp, lock, 'lock')
    const running = startRemoteLocally(home, script('PC1-main', 'exit 0', { id: '20010110-100100-aa02', computer: 'PC1' }, { slots: 1 }, { timing: timing() }))
    // released once the script says it is waiting; between the first refusal and the second try lies the own 3 s step of the script
    const waits = await running.seen('busy, waiting')
    holder.release()
    expect(await running.done).toMatchObject({ status: 0, stderr: '' })
    expect(waits).toBe(true)
    const waited = records().at(-1)
    expect(waited.stages.wait).toBeGreaterThanOrEqual(2)
    expect(waited.prepare).toBeGreaterThanOrEqual(waited.stages.wait)
    expect(Math.abs(waited.prepare - waited.stages.wait - waited.stages.prepare)).toBeLessThan(0.3)

    // without the sender's measurement no total is written (no made-up number)
    expect(runRemoteLocally(home, script('PC1-main', 'exit 0', { id: '20010110-100200-aa03', computer: 'PC1' })).status).toBe(0)
    expect(records().at(-1).total).toBeUndefined()
  }, PARALLEL_RUN_TIMEOUT_MS)

  it('the lock wait is checked by its mark, not by elapsed time', async () => {
    expect(runRemoteLocally(home, script('PC1-main', 'exit 0', { computer: 'PC1' }, { slots: 1 })).status).toBe(0)
    const before = records().length
    const holder = await holdFile(tmp, `${slotDir(home, 1, 'PC1')}.lock`, 'lock')
    const running = startRemoteLocally(home, script('PC1-main', 'echo RAN', { id: '20010110-100300-aa04', computer: 'PC1' }, { slots: 1 }))
    const waits = await running.seen('all 1 work copies of this computer busy, waiting')
    // while the lock is held the script is running and the command has not started
    const during = { holding: holder.isHolding(), running: running.isRunning(), records: records().slice(before).map((r) => r.event) }
    holder.release()
    const run = await running.done
    expect(waits).toBe(true)
    expect(during).toEqual({ holding: true, running: true, records: ['started'] })
    expect(run.status).toBe(0)
    expect(run.stdout.indexOf('busy, waiting')).toBeLessThan(run.stdout.indexOf('RAN'))
    expect(records().at(-1)).toMatchObject({ id: '20010110-100300-aa04', event: 'finished', exit: 0 })
  }, PARALLEL_RUN_TIMEOUT_MS)

  it('if the expected commit did not arrive, the command does not run (125); a bundle leftover older than 24 hours is deleted, a newer one and other files stay', () => {
    const old = new Date(Date.now() - 25 * 3_600_000)
    for (const [name, when] of [[`runthere-p-branch-${runthere.runId(old, 'aaaaaaaa')}.bundle`, old], ['runthere-p-backup.bundle', old], ['runthere-p-new.bundle', new Date()], ['other.bundle', old]] as const) {
      fs.writeFileSync(path.join(home, name), 'x')
      fs.utimesSync(path.join(home, name), when, when)
    }
    expect(runRemoteLocally(home, script('PC1-main', 'exit 0', { id: '20010110-110000-bb01' })).status).toBe(0)
    expect(fs.readdirSync(home).filter((n) => n.endsWith('.bundle')).sort()).toEqual(['other.bundle', 'runthere-p-backup.bundle', 'runthere-p-new.bundle'])

    const wrong = script('PC1-main', 'echo RAN', { id: '20010110-110100-bb02' }).split(runthere.snapshotCommit(repo)).join(SHA)
    const run = runRemoteLocally(home, wrong, { codes: [runthere.INFRA_EXIT_CODE] })
    expect(run.status).toBe(runthere.INFRA_EXIT_CODE)
    expect(run.stderr).toContain('did not arrive')
    expect(records().at(-1).note).toContain('did not arrive')
    expect(fs.readdirSync(path.join(home, 'runthere-log', 'output')).some((n) => fs.readFileSync(path.join(home, 'runthere-log', 'output', n), 'utf8').includes('RAN'))).toBe(false)
  })

  it('a failed run and a prepare error are logged; the history is filtered by computer', () => {
    expect(runRemoteLocally(home, script('PC1-main', 'node -e "process.exit(3)"', { id: '20010106-100000-bb01', computer: 'DEV-PC' })).status).toBe(3)
    const prep = runRemoteLocally(home, script('PC2-main', 'exit 0', { id: '20010106-100100-bb02', computer: 'LAPTOP-PC' }, { prepare: ['node -e "process.exit(9)"'] }), { codes: [runthere.INFRA_EXIT_CODE] })
    expect(prep.status).toBe(runthere.INFRA_EXIT_CODE)
    const ended = records().filter((r) => r.event === 'finished')
    expect(ended.map((r) => r.exit)).toEqual([3, runthere.INFRA_EXIT_CODE])
    expect(ended[1].note).toContain('preparation failed')
    const laptop = runthere.parseHistory(runRemoteLocally(home, runthere.buildHistoryScript('laptop', 20)).stdout)
    expect(laptop.map((r: { id: string }) => r.id)).toEqual(['20010106-100100-bb02'])
    expect(runthere.formatHistory(laptop, 'x')).toContain('preparation failed (125)')
    expect(runRemoteLocally(home, runthere.buildHistoryScript('NO-PC', 20)).stdout.trim()).toBe('NO_LOG')
  })

  it('if the log cannot be written, the run is not affected: a warning appears, output and exit code unchanged', () => {
    fs.writeFileSync(path.join(home, 'runthere-log'), 'a file, not a folder')
    const run = runRemoteLocally(home, script('PC1-main', 'node -e "console.log(\'hello\');process.exit(4)"', { id: '20010106-100000-cc01' }))
    expect(run.status).toBe(4)
    expect(run.stdout).toContain('hello')
    expect(run.stderr).toContain('run log could not be written')
  })

  it('old outputs are deleted (at most 500 stay), a growing log is rotated and the history reads both', () => {
    const dir = path.join(home, 'runthere-log', 'output')
    fs.mkdirSync(dir, { recursive: true })
    for (let i = 0; i < 505; i += 1) fs.writeFileSync(path.join(dir, `20000101-000000-${String(i).padStart(4, '0')}-old.txt`), 'x\n')
    fs.writeFileSync(path.join(dir, '0-user.txt'), 'x\n')
    const old = JSON.stringify({ id: '20000101-000000-0000', computer: 'OLD-PC', event: 'finished', started: '2000-01-01T00:00:00Z', exit: 0 })
    fs.writeFileSync(logFile(), `${`${old}\n`.repeat(Math.ceil((5 * 1024 * 1024) / old.length) + 1)}`)
    expect(runRemoteLocally(home, script('PC1-main', 'exit 0', { id: '20010106-100000-dd01' })).status).toBe(0)
    const left = fs.readdirSync(dir)
    expect(left).toHaveLength(501)
    expect(left).toContain('0-user.txt')
    expect(left).toContain('20010106-100000-dd01-PC1-main.txt')
    expect(left).not.toContain('20000101-000000-0000-old.txt')
    expect(fs.existsSync(path.join(home, 'runthere-log', 'runs.1.jsonl'))).toBe(true)
    const ids = runthere.parseHistory(runRemoteLocally(home, runthere.buildHistoryScript('', 5)).stdout).map((r: { id: string }) => r.id)
    expect(ids).toEqual(['20010106-100000-dd01', '20000101-000000-0000'])
  })

  describe('security', () => {
    const HARD = ['a"&echo INJECTED&rem "', '%OS%', '%OS:~0,3%', 'C:\\a b\\', 'last\\"x y', 'a b', '', '^(?!.*(a|b))$', 'a&b', 'a|b>c<d', '100%', 'x"y"z w', '"', '\\\\',
      'a^b"c^d', '!OS!', '(a)', 'a,b;c=d', 'x\\\\"&echo INJECTED', "one'quote", '`back`', '$env:OS']
    const received = (stdout: string) => JSON.parse(stdout.split('\n').find((l) => l.startsWith('[')) ?? 'null')

    it('arguments travel as data: no extra command runs, %VAR% is not expanded, arguments do not merge (.exe and a .cmd passing %*)', () => {
      const printer = writeNode('show.js', 'console.log(JSON.stringify(process.argv.slice(2)))\n')
      const shim = path.join(tmp, 'shell.cmd')
      fs.writeFileSync(shim, `@echo off\r\nsetlocal\r\n"${process.execPath}" "${printer}" %*\r\n`)
      const viaExe = runRemoteLocally(home, script('PC1-main', runthere.commandLine(['node', printer, ...HARD])))
      expect(received(viaExe.stdout)).toEqual(HARD)
      // an argument with double quotes: a real .exe gets its own spelling, a .cmd (even when called like an .exe) keeps the safe
      // spelling
      const job = (argv: string[]) => runRemoteLocally(home, script('PC1-main', '', {}, {}, { command: runthere.argvJob(argv) }))
      expect(received(job(['node', printer, ...HARD]).stdout)).toEqual(HARD)
      expect(received(job([shim, ...HARD]).stdout)).toEqual(HARD)
      expect(job(['git', 'log', '-1', '--format=[%s "x" & y]']).stdout).toContain('[initial "x" & y]')
      // an unrelated git.adoc in the working folder does not disturb the .exe choice; where.cmd is the file cmd would pick instead
      // of where.exe and lets nothing slip in
      fs.writeFileSync(path.join(repo, 'git.adoc'), 'x')
      expect(job(['git', 'rev-parse', '--sq-quote', '"a b"']).stdout).toContain(`'"a b"'`)
      fs.writeFileSync(path.join(repo, 'where.cmd'), fs.readFileSync(shim))
      expect(received(job(['where', ...HARD]).stdout)).toEqual(HARD)
      expect(job(['powershell', '-NoProfile', '-Command', 'Write-Output "a b" "c&d"']).stdout).toMatch(/a b\r?\nc&d/)
      fs.rmSync(path.join(repo, 'where.cmd'))
      const viaShim = runRemoteLocally(home, script('PC1-main', runthere.commandLine([shim, ...HARD])))
      expect(received(viaShim.stdout)).toEqual(HARD)
    }, PARALLEL_RUN_TIMEOUT_MS)

    it('long line: a line over the cmd.exe limit does not run at all (no extra command slips in), just under the limit works with .exe and .cmd', () => {
      const ran = path.join(tmp, 'ran.txt')
      const printer = writeNode('long.js', `require('fs').writeFileSync(${JSON.stringify(ran)}, 'x')\nconsole.log('LENGTH ' + process.argv[2].length)\n`)
      const shim = path.join(tmp, 'long.cmd')
      fs.writeFileSync(shim, `@echo off\r\nsetlocal\r\n"${process.execPath}" "${printer}" %*\r\n`)
      const run = (command: unknown) => runRemoteLocally(home, script('PC1-main', '', {}, {}, { command }))
      const tail = '&echo LEAKED&'
      // The & character lands exactly on column col of the line: past 8195 the quote was forgotten and echo ran as a command
      const argvAt = (program: string[], col: number) => [...program, 'a'.repeat(col - runthere.commandLine([...program, '']).length + 1) + tail]
      const leaking = run(runthere.argvJob(argvAt(['node', printer], 8200)))
      expect(leaking.stdout).not.toMatch(/^LEAKED/m)
      expect(leaking.status).toBe(2)
      expect(leaking.stderr).toContain('--stdin')
      // the line itself is under the limit, the added redirection exceeds it: the remote machine measures the full line; the .exe
      // spelling (native) passes the same check
      expect(run(runthere.argvJob(argvAt(['node', printer], 7980))).status).toBe(2)
      expect(run(runthere.argvJob(['node', printer, '"' + '&'.repeat(4500)])).status).toBe(2)
      expect(run(`rem ${'a'.repeat(8100)}`).status).toBe(2)
      expect(fs.existsSync(ran)).toBe(false)
      const redirect = ` > "${slotDir(home, 1)}.out" 2>&1`
      for (const program of [['node', printer], [shim]]) {
        const argv = argvAt(program, 8000 - redirect.length - tail.length - 1)
        expect(run(runthere.argvJob(argv)).stdout).toContain(`LENGTH ${argv[argv.length - 1]?.length}`)
      }
    }, PARALLEL_RUN_TIMEOUT_MS)

    it('long line: the local run of --route also stops before the command runs', () => {
      const run = (n: number) => runthere.routeRun({ command: ['cmd', '/c', 'exit', '7', 'a'.repeat(n)] }, { strict: false })
      expect(() => run(8000)).toThrow('--stdin')
      expect(run(7900)).toBe(7)
    })

    it('the remote script deletes itself when it opens; old leftovers (script, command, output) go after 24 hours, an active run and a new file stay', async () => {
      const file = path.join(home, 'body.ps1')
      expect(runRemoteLocally(home, `${runthere.SELF_DELETE_PS}[Console]::Out.WriteLine((Test-Path '${file}'))\nexit 4`)).toMatchObject({ status: 4, stdout: 'False\r\n' })

      const workDir = path.join(home, 'project-work')
      fs.mkdirSync(workDir)
      const old = new Date(Date.now() - 25 * 60 * 60 * 1000)
      const put = (full: string, date?: Date) => {
        fs.writeFileSync(full, '--token hidden')
        if (date) fs.utimesSync(full, date, date)
      }
      put(path.join(home, 'runthere-run-1-1.ps1'), old)
      put(path.join(home, 'runthere-run-2-2.ps1'))
      put(path.join(home, 'another.ps1'), old)
      put(path.join(workDir, 'slot-PC9-1.lock'))
      put(path.join(workDir, 'not-ours.cmd'), old)
      put(path.join(workDir, 'user.lock'))
      put(path.join(workDir, 'user.cmd'), old)
      put(path.join(workDir, 'user.out'), old)
      put(path.join(workDir, 'slot-PC9-1.cmd'), old)
      put(path.join(workDir, 'slot-PC9-1.out'), old)
      put(path.join(workDir, 'slot-PC9-1.2.out'), old)
      put(path.join(workDir, 'slot-PC9-1.3.out'))
      put(path.join(workDir, 'slot-PC9-2.cmd'), old)
      // a repository the user keeps in the same folder, unchanged for a day: its packages are not deleted
      const userRepo = path.join(workDir, 'user-repo')
      const packages = path.join(userRepo, 'node_modules')
      for (const dir of [path.join(userRepo, '.git'), packages, userRepo]) {
        fs.mkdirSync(dir, { recursive: true })
        fs.utimesSync(dir, old, old)
      }
      const holder = spawn('powershell', ['-NoProfile', '-Command', `$f = [IO.File]::Open('${path.join(workDir, 'slot-PC9-2.lock')}', 'OpenOrCreate', 'ReadWrite', 'None'); 'held'; Start-Sleep 60`])
      try {
        await new Promise((resolve) => holder.stdout.once('data', resolve))
        expect(runRemoteLocally(home, script('PC1-main', 'exit 0')).status).toBe(0)
      } finally {
        holder.kill()
      }
      expect(fs.readdirSync(home).filter((f) => f.endsWith('.ps1')).sort()).toEqual(['another.ps1', 'body.ps1', 'runthere-run-2-2.ps1'])
      expect(fs.readdirSync(workDir).filter((f) => /\.(cmd|out)$/.test(f)).sort()).toEqual(['not-ours.cmd', 'slot-PC9-1.3.out', 'slot-PC9-2.cmd', 'user.cmd', 'user.out'])
      expect(fs.existsSync(packages)).toBe(true)
    }, PARALLEL_RUN_TIMEOUT_MS)

    it('PowerShell invariant: a curly single quote (U+2018-201B) cannot close the script string', () => {
      const evil = 'a\u2019; [Console]::Out.WriteLine("INJECTED"); $x = \u2019b'
      const run = runRemoteLocally(home, `$v = ${runthere.psLiteral(evil)}\n[Console]::Out.WriteLine($v.Length)\nexit 0`)
      expect(run.stdout.trim()).toBe(String(evil.length))
    })

    it('the command line on the screen is masked; no temporary .cmd is left at the end or on an error', () => {
      const run = runRemoteLocally(home, script('PC1-main', 'echo ok& rem --token hidden123 hidden-value-123'))
      expect(run.status).toBe(0)
      expect(run.stdout).toContain('--token ***')
      expect(run.stdout).not.toContain('hidden123')
      expect(run.stdout).not.toContain('hidden-value-123')
      const leftovers = () => fs.readdirSync(path.join(home, 'project-work')).filter((f) => /\.(cmd|out)$/.test(f))
      expect(leftovers()).toEqual([])
      expect(runRemoteLocally(home, script('PC1-main', 'exit 3')).status).toBe(3)
      expect(leftovers()).toEqual([])
      const two = runthere.snapshotCommit(repo)
      const seq = runRemoteLocally(home, runthere.buildRemoteScript({ folder: 'project', name: 'PC1-main', sha: two, bundleFile: null, commands: ['rem --token hidden123', 'exit 0'], config }))
      expect(seq.stdout).toContain('sequence done')
      expect(seq.stdout).not.toContain('hidden123')
    })

    it('output in the log: the key body is masked, under Turkish Windows settings too', () => {
      const body = 'FAKEKEYI/BODYI+0'.repeat(3)
      const printer = writeNode('key.js', `const k = (w) => '-----' + w + ' RSA ' + 'PRIVATE KEY-----'\nconsole.log(['once', k('BEGIN'), '${body}', 'short==', k('END'), '--API-KEY=HIDDEN1', '--api-key hidden2', '--TOKEN runthere\\'s', 'after'].join('\\n'))\n`)
      const turkish = "[Threading.Thread]::CurrentThread.CurrentCulture = 'tr-TR'\n"
      runRemoteLocally(home, turkish + script('PC1-main', `node ${printer}`))
      const out = fs.readFileSync(path.join(home, 'runthere-log', 'output', records().at(-1).output), 'utf8')
      expect(out).toContain('after')
      expect(out).not.toContain(body)
      expect(out).not.toContain('short==')
      expect(out).toContain('--API-KEY=***\n--api-key ***\n--TOKEN ***\nafter')
      // a key with its end cut off: a body line is not split at an ASCII I and overlooked
      const cut = writeNode('cut.js', "console.log(['-----BEGIN RSA ' + 'PRIVATE KEY-----', 'FAKEKEYI/BODYI+0FAKEKEYI', 'after'].join('\\n'))\n")
      runRemoteLocally(home, turkish + script('PC1-main', `node ${cut}`))
      expect(fs.readFileSync(path.join(home, 'runthere-log', 'output', records().at(-1).output), 'utf8')).not.toContain('FAKEKEYI')
    })

    it('a folder with content but no owner is left alone with a clear error; an old copy of the tool (no stamp) and an empty folder work', () => {
      const base = path.join(home, 'project')
      fs.mkdirSync(base)
      fs.writeFileSync(path.join(base, 'a.txt'), 'MINE\n')
      const refused = runRemoteLocally(home, script('PC1-main', 'echo RAN'), { codes: [runthere.INFRA_EXIT_CODE] })
      expect(refused.status).toBe(runthere.INFRA_EXIT_CODE)
      expect(refused.stderr).toContain('not created by this tool')
      expect(refused.stdout).not.toContain('RAN')
      expect(fs.readdirSync(base)).toEqual(['a.txt'])
      expect(fs.readFileSync(path.join(base, 'a.txt'), 'utf8')).toBe('MINE\n')

      // someone else's git repository: no ref of the tool and no stamp
      fs.rmSync(base, { recursive: true })
      newRepo(base)
      const known = runRemoteLocally(home, runthere.buildKnownRefsScript('project'))
      expect(runthere.parseKnownRefs(known.stdout)).toMatchObject({ foreign: true, noBase: false, candidates: [] })
      expect(runRemoteLocally(home, script('PC1-main', 'echo RAN'), { codes: [runthere.INFRA_EXIT_CODE] }).status).toBe(runthere.INFRA_EXIT_CODE)
      expect(sh(base, ['for-each-ref', '--format=%(refname)'])).toBe('refs/heads/main')

      // a main copy set up by hand and used for long: no stamp, but the tool's ref exists
      sh(base, ['update-ref', `${runthere.SNAPSHOT_REF_PREFIX}PC1-old`, 'HEAD'])
      const legacy = runRemoteLocally(home, script('PC1-main', 'echo RAN'))
      expect(legacy.stdout).toContain('RAN')
      expect(fs.existsSync(path.join(home, 'project.install'))).toBe(false)

      // a setup cut between git init and the stamp (only an empty .git) repairs itself
      fs.renameSync(path.join(home, 'project-work'), path.join(home, 'old-work'))
      fs.rmSync(base, { recursive: true })
      fs.mkdirSync(base)
      sh(base, ['init', '-q'])
      expect(runRemoteLocally(home, script('PC1-main', 'echo RAN')).stdout).toContain('RAN')

      fs.renameSync(path.join(home, 'project-work'), path.join(home, 'old-work-2'))
      fs.rmSync(base, { recursive: true })
      fs.mkdirSync(base)
      expect(runRemoteLocally(home, script('PC1-main', 'echo RAN')).stdout).toContain('RAN')
    }, PARALLEL_RUN_TIMEOUT_MS)
  })

  it('two runs at once do not corrupt the log lines', async () => {
    const a = script('PC1-a', 'node -e "setTimeout(()=>{},300)"', { id: '20010106-100000-ee01' })
    const b = script('PC1-b', 'node -e "setTimeout(()=>{},300)"', { id: '20010106-100000-ee02' })
    const runAsync = (name: string, body: string) => new Promise<number | null>((resolve) => {
      const file = path.join(home, `${name}.ps1`)
      fs.writeFileSync(file, `\uFEFF${body}`, 'utf8')
      const child = spawn('powershell', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file], { env: { ...CLEAN_ENV, USERPROFILE: home }, stdio: 'ignore' })
      child.on('exit', (code) => resolve(code))
    })
    expect(await Promise.all([runAsync('a', a), runAsync('b', b)])).toEqual([0, 0])
    const all = records()
    expect(all).toHaveLength(4)
    expect(all.filter((r) => r.event === 'finished').map((r) => r.id).sort()).toEqual(['20010106-100000-ee01', '20010106-100000-ee02'])
  }, PARALLEL_RUN_TIMEOUT_MS)
})
