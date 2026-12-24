import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import * as runthere from '../runthere.cjs'
import { IS_WINDOWS, PARALLEL_RUN_TIMEOUT_MS, alive, fakeSshWith, jobTools, killHungSsh, newJobDirs, procsIn, removeJobDirs, runRemoteLocally, senderWith, sh, slotDir } from './helpers/runthere-test-helpers'

/**
 * other small fixes in runthere.cjs: --check, a hanging git, cleaning on branch change, --sequence. The pure parts are in
 * runthere.test.ts.
 */

/** The test fails here if the fake ssh.exe cannot be compiled. */
const fakeSsh = fakeSshWith((built) => expect(built.stderr).toBe(''))

// The remote shell is Windows PowerShell 5.1: it can run on Windows only (the pure parts are enough on Linux CI).
const describeWindows = IS_WINDOWS ? describe : describe.skip // the PowerShell 5.1 script runs on Windows only; the pure parts run everywhere
describeWindows('runthere.cjs run log (Windows, locally)', () => {
  let tmp: string, home: string, repo: string
  beforeEach(() => { ({ tmp, home, repo } = newJobDirs()) })
  afterEach(() => removeJobDirs(tmp))
  const { records, script, writeNode } = jobTools(() => ({ home, repo, tmp }))

  describe('small fixes', () => {
    const slot = () => slotDir(home, 1, 'PC1')
    const HANG = 'Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 90000)'
    const setUp = senderWith(() => ({ home, repo, tmp }), fakeSsh)
    const killHung = () => killHungSsh(tmp)

    it('--check: a login shell that does not answer is given up at the time limit and the reason is reported', () => {
      const { cli } = setUp()
      const from = Date.now()
      const run = cli(['--check'], { FAKE_MODE: 'hung' })
      killHung()
      expect(run.status).toBe(runthere.INFRA_EXIT_CODE)
      expect(run.stderr).toMatch(/login shell of the remote machine did not answer within 30 s/)
      expect(Date.now() - from).toBeLessThan(50_000)
    }, PARALLEL_RUN_TIMEOUT_MS)

    it('--check --route and --link-deps --route neither run the command nor open a connection; --check --link-deps links no packages', () => {
      const { env } = setUp()
      // the fake ssh does not log probes: here every call is logged
      const calls = path.join(tmp, 'every-ssh.log')
      const fake = path.join(tmp, 'bin', 'fake.cjs')
      fs.writeFileSync(fake, `require('fs').appendFileSync(${JSON.stringify(calls)}, 'x')\n${fs.readFileSync(fake, 'utf8')}`)
      const mark = path.join(tmp, 'ran.txt')
      const job = writeNode('mark.js', `require('fs').writeFileSync(${JSON.stringify(mark)}, '')`)
      fs.mkdirSync(path.join(repo, 'node_modules'))
      const tree = path.join(tmp, 'tree')
      sh(repo, ['worktree', 'add', '-q', '-b', 'x.lock-', tree])
      const nm = path.join(tree, 'node_modules')
      const cli = (args: string[]) => spawnSync(process.execPath, [path.resolve('runthere.cjs'), ...args], { cwd: tree, encoding: 'utf8', env })
      for (const args of [['--check', '--route', 'node', job], ['--link-deps', '--route', 'node', job], ['--check', '--link-deps'], ['--doctor', '--route', 'node', job], ['--doctor', 'node', job], ['--name', 'v1..2', 'node', job], ['--route', '--name', 'x.lock', 'node', job]]) {
        const run = cli(args)
        expect([args, run.status, run.stderr.trim().split('\n').length]).toEqual([args, 2, 1])
      }
      expect([mark, calls, nm].map((f) => fs.existsSync(f))).toEqual([false, false, false])
      // the counterpart of the check: in the same setup --link-deps alone does link, a valid run is sent and runs
      expect(cli(['--link-deps']).status).toBe(0)
      expect(fs.lstatSync(nm).isSymbolicLink()).toBe(true)
      fs.rmdirSync(nm)
      expect(cli(['node', job]).status).toBe(0)
      expect([mark, calls].map((f) => fs.existsSync(f))).toEqual([true, true])
      expect(records().at(-1)).toMatchObject({ branch: 'x.lock-', copy: 'PC1-x-lock' })
    }, PARALLEL_RUN_TIMEOUT_MS)

    it('two long branches that differ only at the end are logged with different copy names: the name is digested, not cut at the limit', () => {
      const { cli } = setUp()
      const long = `release/${'a'.repeat(60)}`
      const copies = ['-1', '-2'].map((end) => {
        sh(repo, ['switch', '-q', '-c', long + end])
        expect(cli(['node', '-v']).status).toBe(0)
        const { branch, copy } = records().at(-1)
        expect(branch).toBe(long + end)
        return copy
      })
      expect(copies).toEqual(['-1', '-2'].map((end) => runthere.copyName('PC1', undefined, long + end)))
      expect(copies[0]).not.toBe(copies[1])
    }, 2 * PARALLEL_RUN_TIMEOUT_MS)

    it('a hanging git step is closed at the prepare limit too (125, prepare-timeout); the next run works', () => {
      expect(runRemoteLocally(home, script('PC1-main', 'exit 0', { computer: 'PC1' }, { slots: 1 })).status).toBe(0)
      const hook = path.join(home, 'project', '.git', 'hooks', 'post-checkout')
      fs.mkdirSync(path.dirname(hook), { recursive: true })
      fs.writeFileSync(hook, '#!/bin/sh\nsleep 40\n')
      const from = Date.now()
      const run = runRemoteLocally(home, script('PC1-main', 'exit 0', { computer: 'PC1' }, { slots: 1, prepareTimeoutMinutes: 4 / 60 }), { codes: [runthere.INFRA_EXIT_CODE] })
      expect(run.status).toBe(runthere.INFRA_EXIT_CODE)
      expect(run.stderr).toMatch(/exceeded its time limit.*checkout/)
      expect(Date.now() - from).toBeLessThan(35_000)
      expect(records().at(-1)).toMatchObject({ exit: runthere.INFRA_EXIT_CODE, state: 'prepare-timeout' })
      fs.rmSync(hook)
      expect(runRemoteLocally(home, script('PC1-main', 'exit 0', { computer: 'PC1' }, { slots: 1 })).status).toBe(0)
    }, PARALLEL_RUN_TIMEOUT_MS)

    it('the proof of a neighbour project whose name starts with this project\'s name is left alone', () => {
      const proof = '20000101-000000-aaaa|999999|1|999998|1'
      const near = path.join(home, 'project.sub.20000101-000000-aaaa.leftover')
      const own = path.join(home, 'project.20000101-000000-bbbb.leftover')
      for (const file of [near, own]) fs.writeFileSync(file, proof)
      expect(runRemoteLocally(home, script('PC1-main', 'exit 0', { computer: 'PC1' })).status).toBe(0)
      expect([near, own].map((f) => fs.existsSync(f))).toEqual([true, false])
    }, PARALLEL_RUN_TIMEOUT_MS)

    it('cleaning on branch change: also when a detached HEAD moves to another commit and when the same --name comes with another branch; nothing is deleted for the same work', () => {
      const { cli } = setUp({ slots: 1 })
      const env = path.join(slot(), '.env')
      const make = writeNode('env.js', "require('fs').writeFileSync('.env', 'A')")
      const leftAfter = (args: string[]) => {
        expect(cli([...args, 'node', make]).status).toBe(0)
        return (then: () => void) => {
          then()
          expect(cli([...args, 'node', '-v']).status).toBe(0)
          return fs.existsSync(env)
        }
      }
      expect(leftAfter(['--name', 'shared'])(() => fs.writeFileSync(path.join(repo, 'a.txt'), 'new state'))).toBe(true)
      expect(leftAfter(['--name', 'shared'])(() => sh(repo, ['switch', '-q', '-c', 'other']))).toBe(false)
      sh(repo, ['checkout', '-q', '-f', '--detach'])
      expect(leftAfter([])(() => fs.writeFileSync(path.join(repo, 'a.txt'), 'detached state'))).toBe(true)
      expect(leftAfter([])(() => sh(repo, ['commit', '-q', '--allow-empty', '-m', 'another commit']))).toBe(false)
      expect(records().at(-1)).toMatchObject({ branch: 'HEAD', copy: 'PC1-detached' })
      // a slot without a line file: nothing is deleted if the name is the same
      expect(leftAfter([])(() => fs.rmSync(`${slot()}.line`))).toBe(true)
    }, 3 * PARALLEL_RUN_TIMEOUT_MS)

    it('the content of a stopped secret file is not written to the local repository; a run sent with permission goes on as before', () => {
      const { cli } = setUp()
      fs.writeFileSync(path.join(repo, 'x.pem'), 'TOP_HIDDEN')
      const objects = () => (fs.readdirSync(path.join(repo, '.git'), { recursive: true }) as string[]).sort()
      const before = objects()
      const run = cli(['node', '-v'])
      expect(run.status).toBe(runthere.INFRA_EXIT_CODE)
      expect(run.stderr).toMatch(/TRANSFER BLOCKED[\s\S]*x\.pem/)
      expect(objects()).toEqual(before)
      expect(cli(['--dry-run']).stdout).toMatch(/TRANSFER WOULD BE BLOCKED, 1 file\(s\):\n {2}x\.pem/)
      expect(cli(['--allow-secret', './x.pem', 'node', '-v']).status).toBe(0)
    }, PARALLEL_RUN_TIMEOUT_MS)

    it('--sequence: the marker carries the first failing code and 121 on a time limit; a line that exceeds the limit once %NAME% is expanded does not run', () => {
      const run = (commands: string[], code: number, extra = {}) => runRemoteLocally(home, script('PC1-main', '', { computer: 'PC1' }, extra, { commands, beat: 't' }), { codes: [code] })
      expect(run(['exit /b 0', 'exit /b 7', 'exit /b 3'], 7).stderr).toContain('RUNTHERE-COMMAND t 7')
      const late = run([`node -e "${HANG}"`, 'exit /b 3'], runthere.TIMEOUT_EXIT_CODE, { timeoutMinutes: 4 / 60 })
      expect(late.stderr).toContain(`RUNTHERE-COMMAND t ${runthere.TIMEOUT_EXIT_CODE}`)
      expect(late.status).toBe(runthere.TIMEOUT_EXIT_CODE)
      const long = run(['echo %LONG% %LONG% %LONG%', 'echo SHORT'], 2, { env: { LONG: 'u'.repeat(3000) } })
      expect(long.stderr).toContain('command line too long')
      expect(long.status).toBe(2)
      expect(long.stdout).toContain('SHORT')
    }, 2 * PARALLEL_RUN_TIMEOUT_MS)

    it('if the process group cannot be created, the time limit still closes the tree', () => {
      const pids = path.join(tmp, 'pid.txt')
      const child = writeNode('child.js', HANG)
      const parent = writeNode('parent.js', `const c = require('child_process').spawn(process.execPath, [${JSON.stringify(child)}], { stdio: 'ignore' }); require('fs').writeFileSync(${JSON.stringify(pids)}, process.pid + ' ' + c.pid); ${HANG}`)
      const body = script('PC1-main', `node ${parent}`, { computer: 'PC1' }, { timeoutMinutes: 5 / 60 }).replace('$native::CreateJobObjectW([IntPtr]::Zero, [IntPtr]::Zero)', '[IntPtr]::Zero')
      expect(body).not.toContain('CreateJobObjectW([IntPtr]::Zero')
      const run = runRemoteLocally(home, body, { codes: [runthere.TIMEOUT_EXIT_CODE] })
      expect(run.status).toBe(runthere.TIMEOUT_EXIT_CODE)
      expect(run.stdout).toContain('process group not available')
      expect(procsIn(pids).map(alive)).toEqual([false, false])
      expect(records().at(-1).note).toMatch(/[1-9]\d* process\(es\) closed/)
    }, PARALLEL_RUN_TIMEOUT_MS)
  })
})
