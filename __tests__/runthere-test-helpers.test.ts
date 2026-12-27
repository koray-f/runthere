import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import * as runthere from '../runthere.cjs'
import { IS_WINDOWS, OWNER_FILE, PARALLEL_RUN_TIMEOUT_MS, type Proc, alive, collectStaleDirs, killProcs, newJobDirs, removeJobDirs, runRemoteLocally } from './helpers/runthere-test-helpers'

/**
 * Shared helpers of the runthere.cjs tests: cleanup does not hide a leaked process, does not touch a foreign process or folder, a
 * failed run says why.
 */

/**
 * The error code of deleting a non-empty folder that is the working folder of a process depends on the version (Windows: 20.20.2 →
 * EBUSY; 24.24.0 → EPERM).
 */
const IS_NODE_20 = process.versions.node.startsWith('20.')
const HELD_DIR_CODE = IS_NODE_20 ? 'EBUSY' : 'EPERM'

const describeWindows = IS_WINDOWS ? describe : describe.skip // The helpers belong to tests that run on Windows only (PowerShell 5.1, Windows file lock)
describeWindows('runthere.cjs test helpers (Windows, locally)', () => {
  let tmp: string, home: string
  const started: Proc[] = []
  beforeEach(() => { ({ tmp, home } = newJobDirs()) })
  afterEach(() => {
    killProcs(started.splice(0))
    removeJobDirs(tmp)
  })

  /** A process whose working folder is `cwd`; it ends by itself after `ms`. The folder name does not appear on its command line. */
  const holdDir = async (cwd: string, ms: number): Promise<Proc> => {
    const child = spawn(process.execPath, ['-e', `console.log('ready'); setTimeout(() => {}, ${ms})`], { cwd, stdio: ['ignore', 'pipe', 'ignore'] })
    await new Promise((resolve) => { child.stdout.once('data', resolve) })
    const proc = { pid: child.pid ?? 0, seenAt: Date.now() }
    started.push(proc)
    return proc
  }

  it('a folder that is held briefly is deleted', async () => {
    fs.writeFileSync(path.join(home, 'x.txt'), 'x')
    await holdDir(home, 2000)
    // The own retry of Node 20 does not work here: it fails on the first try. A newer version retries and deletes: there only the
    // fact that the folder is held is checked
    expect(() => fs.rmSync(tmp, { recursive: true, force: true, ...(IS_NODE_20 && { maxRetries: 20, retryDelay: 100 }) })).toThrow(HELD_DIR_CODE)
    removeJobDirs(tmp)
    expect(fs.existsSync(tmp)).toBe(false)
  }, PARALLEL_RUN_TIMEOUT_MS)

  it('a folder held for good fails and names the holder', async () => {
    fs.writeFileSync(path.join(home, 'x.txt'), 'x')
    const holder = await holdDir(home, 90_000)
    const from = Date.now()
    expect(() => removeJobDirs(tmp)).toThrow(new RegExp(`${HELD_DIR_CODE}[\\s\\S]*node\\.exe ${holder.pid} \\(.*working folder`))
    expect(Date.now() - from).toBeLessThan(20_000)
    expect(alive(holder)).toBe(true)
  }, PARALLEL_RUN_TIMEOUT_MS)

  it('leftover collection takes only folders that are marked, old and without an owner', () => {
    const root = path.join(tmp, 'root')
    const outside = path.join(tmp, 'outside')
    const dead = spawnSync(process.execPath, ['-e', '0']).pid
    const now = Date.now()
    const HOUR = 60 * 60_000
    const later = now + 25 * HOUR // as if this running process had marked them 25 hours ago
    const put = (dir: string, owner?: Proc) => {
      fs.mkdirSync(dir, { recursive: true })
      fs.writeFileSync(path.join(dir, 'x.txt'), 'x')
      if (owner) fs.writeFileSync(path.join(dir, OWNER_FILE), JSON.stringify(owner))
    }
    put(outside, { pid: dead, seenAt: now })
    put(path.join(root, 'runthere-log-old'), { pid: dead, seenAt: now })
    fs.symlinkSync(outside, path.join(root, 'runthere-log-old', 'link'), 'junction')
    put(path.join(root, 'runthere-log-adopted'), { pid: process.pid, seenAt: now - 100 * HOUR })
    put(path.join(root, 'runthere-log-young'), { pid: dead, seenAt: now + 2 * HOUR })
    put(path.join(root, 'runthere-log-alive'), { pid: process.pid, seenAt: now })
    put(path.join(root, 'runthere-log-unmarked'))
    put(path.join(root, 'other-old'), { pid: dead, seenAt: now })
    fs.symlinkSync(outside, path.join(root, 'runthere-log-link'), 'junction')
    fs.mkdirSync(path.join(root, 'runthere-log-broken'))
    fs.writeFileSync(path.join(root, 'runthere-log-broken', OWNER_FILE), '{')

    expect(collectStaleDirs(root, later)).toEqual({ removed: ['runthere-log-adopted', 'runthere-log-old'], failed: [] })
    expect(fs.readdirSync(root).sort()).toEqual(['other-old', 'runthere-log-link', 'runthere-log-broken', 'runthere-log-young', 'runthere-log-unmarked', 'runthere-log-alive'].sort())
    expect(fs.readdirSync(outside).sort()).toEqual([OWNER_FILE, 'x.txt'])
  }, PARALLEL_RUN_TIMEOUT_MS)

  it('a process whose id was taken over is not killed', async () => {
    const proc = await holdDir(tmp, 90_000)
    // the record was written a minute earlier: the process that carries the id today started after that
    const old = { ...proc, seenAt: proc.seenAt - 60_000 }
    killProcs([old])
    expect(alive(old)).toBe(false)
    expect(alive(proc)).toBe(true)
    killProcs([proc])
    expect(alive(proc)).toBe(false)
  }, PARALLEL_RUN_TIMEOUT_MS)

  it('stderr is in the message on an unexpected exit code', () => {
    const script = (code: number) => `[Console]::Error.WriteLine('THE-REASON')\nexit ${code}\n`
    for (const code of [1, runthere.INFRA_EXIT_CODE]) expect(() => runRemoteLocally(home, script(code))).toThrow(new RegExp(`returned code ${code} [\\s\\S]*THE-REASON`))
    expect(() => runRemoteLocally(home, script(0), { codes: [runthere.INFRA_EXIT_CODE] })).toThrow(/returned code 0 [\s\S]*THE-REASON/)
    expect(runRemoteLocally(home, script(runthere.INFRA_EXIT_CODE), { codes: [runthere.INFRA_EXIT_CODE] }).status).toBe(runthere.INFRA_EXIT_CODE)
    expect(runRemoteLocally(home, script(7)).status).toBe(7)
  }, PARALLEL_RUN_TIMEOUT_MS)
})
