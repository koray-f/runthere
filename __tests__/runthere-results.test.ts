import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import * as runthere from '../runthere.cjs'
import { IS_WINDOWS, PARALLEL_RUN_TIMEOUT_MS, fakeSshWith, jobTools, newJobDirs, removeJobDirs, runRemoteLocally, slotDir } from './helpers/runthere-test-helpers'

/** runthere.cjs --collect: packing and downloading result files, end to end with a fake ssh. */

/** The test fails here if the fake ssh.exe cannot be compiled. */
const fakeSsh = fakeSshWith((built) => expect(built.stderr).toBe(''))

// The remote shell is Windows PowerShell 5.1: it can run on Windows only (the pure parts are enough on Linux CI).
const describeWindows = IS_WINDOWS ? describe : describe.skip // the PowerShell 5.1 script runs on Windows only; the pure parts run everywhere
describeWindows('runthere.cjs run log (Windows, locally)', () => {
  let tmp: string, home: string, repo: string
  beforeEach(() => { ({ tmp, home, repo } = newJobDirs()) })
  afterEach(() => removeJobDirs(tmp))
  const { logFile, records, script, writeNode } = jobTools(() => ({ home, repo, tmp }))

  describe('results: --collect', () => {
    const TOOL = path.resolve('runthere.cjs')
    const mine = () => path.join(tmp, 'sender')
    const packages = () => fs.readdirSync(home).filter((f) => f.startsWith('runthere-collect-'))
    const work = () => slotDir(home, 1, 'PC1')
    /** Downloaded files: relative path → content (all runs). */
    const arrived = () => {
      const root = path.join(mine(), 'runthere-results', 'project')
      const runs = fs.existsSync(root) ? fs.readdirSync(root) : []
      return runs.map((id) => Object.fromEntries((fs.readdirSync(path.join(root, id), { recursive: true }) as string[])
        .filter((f) => fs.statSync(path.join(root, id, f)).isFile()).sort().map((f) => [f.replace(/\\/g, '/'), fs.readFileSync(path.join(root, id, f), 'utf8')])))
    }
    let env: NodeJS.ProcessEnv
    const setUp = (extra = {}) => {
      fs.writeFileSync(path.join(repo, 'runthere.json'), JSON.stringify({ runthere: { remoteFolder: 'project', install: [], fetchOrigin: false, ...extra } }))
      fs.writeFileSync(path.join(repo, '.gitignore'), 'report/\n')
      fs.mkdirSync(mine(), { recursive: true })
      env = { ...fakeSsh(tmp, home), RUNTHERE_ADDRESS: '-', USERPROFILE: mine() }
    }
    const cli = (args: string[]) => spawnSync(process.execPath, [TOOL, ...args], { cwd: repo, encoding: 'utf8', env })
    /** A command that writes report/ and ends with the given code. */
    const reporter = (code: number, body = '') => writeNode(`report-${code}.js`, `const fs = require('fs')
fs.mkdirSync('report/sub \u0131\u011f\u00fc\u015f\u00f6\u00e7 \u0130', { recursive: true })
fs.writeFileSync('report/sub \u0131\u011f\u00fc\u015f\u00f6\u00e7 \u0130/data \u00e7 1.txt', 'texts \u00e7 ✓'); fs.writeFileSync('report/zero.txt', '')
${body}
process.exit(${code})`)

    it('arrives for a failing command too: names and content intact, exit code unchanged, the log says so, no leftovers, not part of the next send', () => {
      setUp()
      const before = runthere.snapshotCommit(repo)
      const run = cli(['--collect', 'report', '--collect', 'absent', 'node', reporter(3)])
      expect(run.status).toBe(3)
      expect(arrived()).toEqual([{ 'report/sub \u0131\u011f\u00fc\u015f\u00f6\u00e7 \u0130/data \u00e7 1.txt': 'texts \u00e7 ✓', 'report/zero.txt': '' }])
      expect(run.stderr).toMatch(/result files collected: 2 file\(s\), .* → .*runthere-results/)
      expect(run.stderr).toContain('"absent"')
      expect(run.stderr).not.toContain('RUNTHERE-PACKAGE')
      expect(packages()).toEqual([])
      expect(runthere.snapshotCommit(repo)).toBe(before)
      const [merged] = runthere.parseHistory(fs.readFileSync(logFile(), 'utf8'))
      expect(merged).toMatchObject({ event: 'finished', exit: 3, collected: { paths: ['report'], files: 2, bytes: 12 } })
      expect(runthere.formatHistory([merged], 'tool')).toContain('FAILED (exit 3) · 2 files')

      // in the same slot report/ stays because it is ignored: an old result is not collected if this run did not write it
      const stale = cli(['--collect', 'report', 'node', '-e', '0'])
      expect(stale.status).toBe(0)
      expect(stale.stderr).toContain('"report" not written during this run')
      expect(arrived()).toHaveLength(1)
    }, PARALLEL_RUN_TIMEOUT_MS)

    it('a link leading out of the copy is not followed: a requested path that is a link is not collected, a link inside and .git are skipped', () => {
      setUp()
      const outside = path.join(tmp, 'outside')
      fs.mkdirSync(outside)
      fs.writeFileSync(path.join(outside, 'hidden.txt'), 'HIDDEN')
      const code = reporter(0, `for (const p of ['connection', 'report/connection']) fs.symlinkSync(${JSON.stringify(outside)}, p, 'junction')
fs.writeFileSync(${JSON.stringify(path.join(outside, 'hidden.txt'))}, 'HIDDEN 2'); fs.mkdirSync('report/.git'); fs.writeFileSync('report/.git/config', 'x')`)
      const run = cli(['--collect', 'report', '--collect', 'connection', '--collect', 'connection/hidden.txt', 'node', code])
      expect(run.status).toBe(0)
      expect(Object.keys(arrived()[0] ?? {})).toEqual(['report/sub \u0131\u011f\u00fc\u015f\u00f6\u00e7 \u0130/data \u00e7 1.txt', 'report/zero.txt'])
      expect(run.stderr).toContain('"connection" a link')
      expect(run.stderr).toContain('2 link')
      const deep = cli(['--collect', 'connection/hidden.txt', 'node', '-e', '0'])
      expect(deep.stderr).toMatch(/"connection\/hidden.txt" (a link|not found on the remote machine)/)
      expect(arrived()).toHaveLength(1)
    }, PARALLEL_RUN_TIMEOUT_MS)

    it('--sequence: once, after all have finished; also after a command that timed out; the list in the settings applies without the option', () => {
      setUp({ collect: ['report', 'coverage'] })
      const run = cli(['--sequence', `node ${reporter(4)}`, 'echo last> report\\last.txt'])
      expect(run.status).toBe(4)
      expect(arrived()).toHaveLength(1)
      expect(Object.keys(arrived()[0] ?? {})).toContain('report/last.txt')
      expect(fs.readFileSync(path.join(tmp, 'ssh.log'), 'utf8').match(/runthere-collect-/g)).toHaveLength(1)
      // if the list in the settings was not written, one short line and no extra connection
      const none = cli(['node', '-e', '0'])
      expect(none.stderr.match(/no results to collect/g)).toHaveLength(1)
      expect(fs.readFileSync(path.join(tmp, 'ssh.log'), 'utf8').match(/runthere-collect-/g)).toHaveLength(1)

      const collect = { paths: ['report'], package: 'runthere-collect-x.package' }
      const late = runRemoteLocally(home, script('PC1-main', `node ${reporter(0, "Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 90000)")}`, { computer: 'PC1' }, { timeoutMinutes: 4 / 60 }, { collect, beat: 't' }), { codes: [runthere.TIMEOUT_EXIT_CODE] })
      expect(late.status).toBe(runthere.TIMEOUT_EXIT_CODE)
      expect(late.stderr).toContain('RUNTHERE-PACKAGE t {')
      expect(packages()).toEqual(['runthere-collect-x.package'])
    }, 2 * PARALLEL_RUN_TIMEOUT_MS)

    it('a path over the limit is not collected, one that fits is; the message names the limit', () => {
      setUp({ collectLimitFiles: 2, collectLimitMb: 1 })
      const run = cli(['--collect', 'large.bin', '--collect', 'many', '--collect', 'report', 'node', reporter(0, "fs.writeFileSync('large.bin', Buffer.alloc(1048577)); fs.mkdirSync('many'); for (let i = 0; i < 3; i++) fs.writeFileSync('many/' + i, '')")])
      expect(run.status).toBe(0)
      expect(run.stderr).toMatch(/"large.bin" exceeds the limit .*1 MB.*collectLimitMb/)
      expect(run.stderr).toContain('"many" exceeds the limit')
      expect(Object.keys(arrived()[0] ?? {})).toHaveLength(2)
    }, PARALLEL_RUN_TIMEOUT_MS)

    it('a failing download is a warning: exit code unchanged, no half-filled folder and no package left on the remote machine', () => {
      setUp()
      fs.mkdirSync(mine(), { recursive: true })
      fs.writeFileSync(path.join(mine(), 'runthere-results'), 'not a folder')
      const run = cli(['--collect', 'report', 'node', reporter(6)])
      expect(run.status).toBe(6)
      expect(run.stderr).toContain('result files could not be downloaded')
      expect(packages()).toEqual([])
      // the connection was lost during the download: only the start of the package arrives
      fs.rmSync(path.join(mine(), 'runthere-results'))
      const cut = spawnSync(process.execPath, [TOOL, '--collect', 'report', 'node', reporter(6)], { cwd: repo, encoding: 'utf8', env: { ...env, FAKE_MODE: 'partial' } })
      expect(cut.status).toBe(6)
      expect(cut.stderr).toContain('result files could not be downloaded')
      expect(arrived()).toEqual([])
      expect(packages()).toEqual([])
    }, PARALLEL_RUN_TIMEOUT_MS)

    it('packing happens while the slot lock is held; if it fails, the exit code does not change and the lock is released', () => {
      const collect = { paths: ['report'], package: 'runthere-collect-x.package' }
      const seen = path.join(tmp, 'lock.txt')
      const body = script('PC1-main', `node ${reporter(5)}`, { computer: 'PC1' }, {}, { collect, beat: 't' })
      const probe = body.replace('function Save-Results {', `function Save-Results {\n  $free = try { ([IO.File]::Open("$work.lock", 'Open', 'ReadWrite', 'None')).Dispose(); 'empty' } catch { 'locked' }\n  [IO.File]::WriteAllText('${seen}', $free)`)
      expect(probe).not.toBe(body)
      fs.mkdirSync(path.join(home, 'runthere-collect-x.package'))
      const run = runRemoteLocally(home, probe)
      expect(run.status).toBe(5)
      expect(fs.readFileSync(seen, 'utf8')).toBe('locked')
      expect(run.stderr).toMatch(/RUNTHERE-PACKAGE t \{"error":"/)
      expect(records().at(-1)).toMatchObject({ exit: 5, collected: { error: expect.any(String) } })
      fs.renameSync(`${work()}.lock`, `${work()}.lock2`)
      expect(fs.readFileSync(`${work()}.lock2`)).toHaveLength(0)
    }, PARALLEL_RUN_TIMEOUT_MS)

    it('a cancelled run or one with a lost connection is not packed; an old package leftover is deleted after 24 hours', () => {
      const collect = { paths: ['report'], package: 'runthere-collect-x.package' }
      const wait = "Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 90000)"
      const code = reporter(0, `fs.writeFileSync(${JSON.stringify(path.join(home, 'body.ps1.cancel'))}, ''); ${wait}`)
      const cancelled = runRemoteLocally(home, script('PC1-main', `node ${code}`, { computer: 'PC1' }, {}, { collect, beat: 't' }), { codes: [runthere.CANCEL_EXIT_CODE] })
      expect(cancelled.status).toBe(runthere.CANCEL_EXIT_CODE)
      expect(cancelled.stderr).not.toContain('RUNTHERE-PACKAGE')
      expect(packages()).toEqual([])
      const lost = script('PC1-main', `node ${reporter(0)}`, { computer: 'PC1' }, {}, { collect, beat: 't' }).replace('\nWatch-Connection\n', '\nWatch-Connection\n$lostAt = Get-Date\n')
      const old = path.join(home, `runthere-collect-${runthere.runId(new Date(0))}-${'a'.repeat(16)}.package`)
      fs.writeFileSync(old, 'x')
      fs.utimesSync(old, new Date(0), new Date(0))
      const gone = runRemoteLocally(home, lost)
      expect(gone.status).toBe(0)
      expect(gone.stderr).not.toContain('RUNTHERE-PACKAGE')
      expect(packages()).toEqual([])
    }, PARALLEL_RUN_TIMEOUT_MS)
  })
})
