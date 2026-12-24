import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import * as runthere from '../runthere.cjs'
import { CLEAN_ENV, IS_WINDOWS, PARALLEL_RUN_TIMEOUT_MS, type Proc, alive, fakeSshWith, jobTools, killProcs, living, newJobDirs, processesUsing, procsIn, removeJobDirs, runRemoteLocally, runWithCtrlC, slotDir } from './helpers/runthere-test-helpers'

/** runthere.cjs process lifetime: connection loss, time limit, cancel, stale git lock, sweeper. */

/** The test fails here if the fake ssh.exe cannot be compiled. */
const fakeSsh = fakeSshWith((built) => expect(built.stderr).toBe(''))

// The remote shell is Windows PowerShell 5.1: it can run on Windows only (the pure parts are enough on Linux CI).
const describeWindows = IS_WINDOWS ? describe : describe.skip // the PowerShell 5.1 script runs on Windows only; the pure parts run everywhere
describeWindows('runthere.cjs run log (Windows, locally)', () => {
  let tmp: string, home: string, repo: string
  beforeEach(() => { ({ tmp, home, repo } = newJobDirs()) })
  afterEach(() => removeJobDirs(tmp))
  const { logFile, records, script, writeNode } = jobTools(() => ({ home, repo, tmp }))

  describe('processes: none is left when a run ends, loses its connection, times out or is cancelled', () => {
    const TOOL = path.resolve('runthere.cjs')
    const waitFor = async (ready: () => boolean, ms = 30_000) => {
      const until = Date.now() + ms
      while (!ready() && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 100))
      return ready()
    }
    const pidFile = () => path.join(tmp, 'pid.txt')
    const pids = () => procsIn(pidFile())
    /**
     * Starts a child process (detached or not); writes the ids of both and ends after `ms`; with `gate` the time starts when that
     * file appears (it does not end before the test allows it).
     */
    const tree = (ms: number, code = 0, gate = '') => writeNode('tree.js', `const { spawn } = require('child_process'), fs = require('fs')
const leaf = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 90000)'], { detached: true, stdio: 'ignore' }); leaf.unref()
fs.writeFileSync(${JSON.stringify(pidFile())}, process.pid + '\\n' + leaf.pid)
console.log('RUNNING')
const end = () => setTimeout(() => { console.log('DONE'); process.exit(${code}) }, ${ms})
const gate = ${JSON.stringify(gate)}
if (!gate) end()
else { const w = setInterval(() => { if (fs.existsSync(gate)) { clearInterval(w); end() } }, 50); setTimeout(() => process.exit(99), ${2 * PARALLEL_RUN_TIMEOUT_MS}) }`)
    const slot = (n = 1) => slotDir(home, n, 'PC1')
    const lockFree = (n = 1) => {
      // PowerShell's FileShare.None lock: renaming fails for a file that is held
      try {
        fs.renameSync(`${slot(n)}.lock`, `${slot(n)}.lock2`)
        fs.renameSync(`${slot(n)}.lock2`, `${slot(n)}.lock`)
        return true
      } catch {
        return false
      }
    }
    const setUp = () => {
      fs.writeFileSync(path.join(repo, 'runthere.json'), '{"runthere":{"remoteFolder":"project","install":[],"fetchOrigin":false,"remoteOnlyComputers":["OFFICE-PC"],"strictComputers":["OFFICE-PC"]}}')
      return { ...fakeSsh(tmp, home), RUNTHERE_ADDRESS: '-', RUNTHERE_GATE_COMPUTER: 'OFFICE-PC', FAKE_SSHD: '1', FAKE_NODE: process.execPath }
    }
    /** Starts the tool; returns when the run is under way. done: exit code and stderr. */
    const start = async (env: NodeJS.ProcessEnv, args: string[]) => {
      const child = spawn(process.execPath, [TOOL, ...args], { cwd: repo, env, stdio: ['ignore', 'pipe', 'pipe'] })
      let stderr = ''
      let stdout = ''
      child.stdout.on('data', (d) => {
        stdout += d
      })
      child.stderr.on('data', (d) => {
        stderr += d
      })
      // With the fake connection the remote run is on the same machine and inherits the pipe: the tool returns only when the run has
      // closed
      const done = new Promise<{ code: number | null; stderr: string }>((resolve) => child.on('close', (code) => resolve({ code, stderr })))
      if (!(await waitFor(() => pids().length === 2))) {
        child.kill()
        throw new Error(`run did not start (${child.exitCode}): ${stderr}${stdout}`)
      }
      return { child, done }
    }
    const drop = () => killProcs(procsIn(path.join(tmp, 'sshd.pid')))
    afterEach(() => killProcs(pids()))

    it('a detached process left by a command that ended normally is closed; exit code unchanged, the output says so, nothing is left in the slot', () => {
      const run = runRemoteLocally(home, script('PC1-main', `node ${tree(300, 7)}`, { computer: 'PC1' }))
      expect(run.status).toBe(7)
      expect(pids()).toHaveLength(2)
      expect(pids().filter(alive)).toEqual([])
      expect(run.stderr).toContain('1 process(es) left running by the command closed: node')
      expect(records().at(-1)).toMatchObject({ event: 'finished', exit: 7 })
      expect(records().at(-1)).not.toHaveProperty('state')
      expect(fs.readdirSync(path.join(home, 'project-work')).filter((f) => /\.(proof|out|cmd)$/.test(f))).toEqual([])
      // a run that leaves no process behind says nothing
      expect(runRemoteLocally(home, script('PC1-main', 'echo ok', { computer: 'PC1' })).stderr).toBe('')
    }, PARALLEL_RUN_TIMEOUT_MS)

    it('after a connection loss it runs until the grace period ends, then the tree is closed: recorded as interrupted, lock free, the remaining command does not start', async () => {
      const never = path.join(tmp, 'never.txt')
      const { done } = await start(setUp(), ['--grace', '10', '--sequence', `node ${tree(90_000)}`, `echo x> ${never}`])
      drop()
      await new Promise((resolve) => setTimeout(resolve, 3000))
      expect(living(pids())).toEqual(pids())
      const { code, stderr } = await done
      expect(code).toBe(runthere.UNKNOWN_EXIT_CODE)
      expect(stderr).toContain('at most 10 s')
      expect(await waitFor(() => records().filter((r) => r.state === 'interrupted').length === 2)).toBe(true)
      expect(pids().filter(alive)).toEqual([])
      expect(await waitFor(lockFree)).toBe(true)
      expect(fs.existsSync(never)).toBe(false)
      expect(records().filter((r) => r.event === 'finished').map((r) => r.exit)).toEqual([122, 122])
      expect(runthere.formatHistory(runthere.parseHistory(fs.readFileSync(logFile(), 'utf8')), 'tool')).toContain('interrupted (connection lost)')
    }, PARALLEL_RUN_TIMEOUT_MS)

    it('if a cut-off run finishes within the grace period, its result and output are read from the log', async () => {
      const gate = path.join(tmp, 'disconnected.txt')
      const { done } = await start(setUp(), ['--grace', '60', 'node', tree(6000, 3, gate)])
      drop()
      fs.writeFileSync(gate, '')
      expect((await done).code).toBe(runthere.UNKNOWN_EXIT_CODE)
      expect(await waitFor(() => records().at(-1).event === 'finished')).toBe(true)
      expect(records().at(-1)).toMatchObject({ exit: 3, note: expect.stringContaining('finished within the grace period') })
      expect(records().at(-1)).not.toHaveProperty('state')
      expect(runthere.parseOutputResponse(runRemoteLocally(home, runthere.buildOutputScript(records().at(-1).id)).stdout)?.text).toMatch(/RUNNING\s+DONE/)
      expect(await waitFor(() => pids().filter(alive).length === 0)).toBe(true)
    }, PARALLEL_RUN_TIMEOUT_MS)

    it('time limit: the tree is closed, separate exit code, recorded as a time limit; the limit is per command, the next one runs', () => {
      const run = runRemoteLocally(home, script('PC1-main', '', { computer: 'PC1' }, { timeoutMinutes: 3 / 60 }, { command: undefined, commands: [`node ${tree(90_000)}`, 'echo SECOND'] }), { codes: [runthere.TIMEOUT_EXIT_CODE] })
      expect(run.status).toBe(runthere.TIMEOUT_EXIT_CODE)
      expect([0, 1, 2, 122, 124, 125, 130, 255]).not.toContain(runthere.TIMEOUT_EXIT_CODE)
      expect(run.stdout).toContain('SECOND')
      expect(run.stderr).toContain('time limit of')
      expect(pids().filter(alive)).toEqual([])
      const ended = records().filter((r) => r.event === 'finished')
      expect(ended.map((r) => [r.exit, r.state])).toEqual([[runthere.TIMEOUT_EXIT_CODE, 'timeout'], [0, undefined]])
      expect(runthere.formatHistory(runthere.parseHistory(fs.readFileSync(logFile(), 'utf8')), 'tool')).toContain('time limit exceeded (exit 121)')
    }, PARALLEL_RUN_TIMEOUT_MS)

    it('a cancel request closes the tree without waiting for the grace period; a run that did not start is withdrawn, one that is over is reported', async () => {
      const ask = (file: string) => spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', runthere.cancelCommand(file)], { cwd: home, encoding: 'utf8' }).stdout.trim()
      const { done } = await start(setUp(), ['node', tree(90_000)])
      const claim = fs.readdirSync(home).find((f) => f.endsWith('.claim')) ?? ''
      expect(ask(claim.replace(/\.claim$/, ''))).toBe('CANCEL-DONE')
      expect(pids().filter(alive)).toEqual([])
      expect((await done).code).toBe(runthere.CANCEL_EXIT_CODE)
      expect(records().at(-1)).toMatchObject({ event: 'finished', exit: 130, state: 'cancelled' })
      expect(fs.readdirSync(home).filter((f) => f.startsWith('runthere-run-'))).toEqual([])

      expect(ask('runthere-run-1-1.ps1')).toBe('JOB-OVER')
      fs.writeFileSync(path.join(home, 'runthere-run-1-2.ps1'), 'x')
      expect(ask('runthere-run-1-2.ps1')).toBe('WITHDRAWN')
    }, PARALLEL_RUN_TIMEOUT_MS)

    it('Ctrl+C (real console event): the remote tree is closed, exit 130, recorded as cancelled; the same with --route', async () => {
      const env = setUp()
      for (const route of [[], ['--route']]) {
        fs.rmSync(pidFile(), { force: true })
        const run = runWithCtrlC(tmp, repo, `"${TOOL}" ${route.join(' ')} node "${tree(90_000)}"`, pidFile(), env)
        expect(run.stderr).toContain('run and its processes stopped on the remote machine')
        expect(run.status).toBe(runthere.CANCEL_EXIT_CODE)
        expect(pids()).toHaveLength(2)
        expect(pids().filter(alive)).toEqual([])
        expect(records().at(-1)).toMatchObject({ exit: 130, state: 'cancelled' })
      }
    }, 2 * PARALLEL_RUN_TIMEOUT_MS)

    it('if the remote script is killed, Windows closes its tree; the next run completes its record as interrupted', async () => {
      const file = path.join(home, 'body.ps1')
      fs.writeFileSync(file, `\uFEFF${script('PC1-main', `node ${tree(90_000)}`, { id: '20010110-100000-aa01', computer: 'PC1' })}`)
      const shell = spawn('powershell', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file], { env: { ...CLEAN_ENV, USERPROFILE: home }, stdio: 'ignore' })
      expect(await waitFor(() => pids().length === 2)).toBe(true)
      shell.kill()
      expect(await waitFor(() => pids().filter(alive).length === 0)).toBe(true)
      expect(records().at(-1)).toMatchObject({ event: 'started' })
      expect(runRemoteLocally(home, script('PC1-main', 'echo ok', { computer: 'PC1' })).status).toBe(0)
      const closed = records().filter((r) => r.id === '20010110-100000-aa01')
      expect(closed).toHaveLength(2)
      expect(closed[1]).toMatchObject({ event: 'finished', state: 'interrupted', exit: 122, computer: 'PC1', started: closed[0].started })
    }, PARALLEL_RUN_TIMEOUT_MS)

    it('a run cancelled or cut off while waiting for the lock leaves the queue', async () => {
      fs.mkdirSync(path.join(home, 'project-work'))
      const holder = spawn('powershell', ['-NoProfile', '-Command', `$f = [IO.File]::Open('${slot()}.lock', 'OpenOrCreate', 'ReadWrite', 'None'); 'held'; Start-Sleep 60`])
      try {
        await new Promise((resolve) => holder.stdout.once('data', resolve))
        fs.writeFileSync(path.join(home, 'body.ps1.cancel'), '')
        const run = runRemoteLocally(home, script('PC1-main', 'echo RAN', { computer: 'PC1' }, { slots: 1 }), { codes: [runthere.CANCEL_EXIT_CODE] })
        expect(run.status).toBe(runthere.CANCEL_EXIT_CODE)
        expect(run.stderr).toContain('command not started')
        expect(records().at(-1)).toMatchObject({ state: 'cancelled', exit: 130 })
        expect(fs.existsSync(path.join(home, 'body.ps1.cancel'))).toBe(false)
      } finally {
        holder.kill()
      }
    }, PARALLEL_RUN_TIMEOUT_MS)

    it('a hanging prepare step is cut at its own limit: 125, the tree is closed, the slot is free, separate state in the record; a process left by the previous step stays', () => {
      const shared = path.join(tmp, 'shared.txt')
      const service = writeNode('shared.js', `const c = require('child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { detached: true, stdio: 'ignore' }); c.unref(); require('fs').writeFileSync(${JSON.stringify(shared)}, String(c.pid))`)
      const limits = { prepareTimeoutMinutes: 4 / 60, prepare: [`node ${service}`, `node ${tree(25_000)}`] }
      // Output goes to a file: a process left behind inherits the pipe, and with a pipe the run would only count as finished when
      // that process dies
      const out = path.join(tmp, 'output.txt')
      const handle = fs.openSync(out, 'w')
      const status = runRemoteLocally(home, script('PC1-main', 'echo RAN', { computer: 'PC1' }, limits), { codes: [runthere.INFRA_EXIT_CODE], stdio: ['ignore', handle, handle] }).status
      fs.closeSync(handle)
      const text = fs.readFileSync(out, 'utf8')
      const other = procsIn(shared)
      try {
        expect(status).toBe(runthere.INFRA_EXIT_CODE)
        expect(text).not.toContain('RAN')
        expect(text).toContain('preparation step exceeded its time limit')
        expect(text).toContain('prepareTimeoutMinutes')
        expect(pids()).toHaveLength(2)
        expect(pids().filter(alive)).toEqual([])
        expect(living(other)).toHaveLength(1)
        expect(records().at(-1)).toMatchObject({ event: 'finished', exit: 125, state: 'prepare-timeout' })
        expect(runthere.formatHistory(runthere.parseHistory(fs.readFileSync(logFile(), 'utf8')), 'tool')).toContain('preparation timed out (125)')
        expect(lockFree()).toBe(true)
        expect(fs.existsSync(`${slot()}.proof`)).toBe(false)
      } finally {
        killProcs(other)
      }
      // --timeout belongs to the command and does not apply to prepare
      const slow = writeNode('slow.js', 'setTimeout(() => {}, 3000)')
      expect(runRemoteLocally(home, script('PC1-main', 'echo RAN', { computer: 'PC1' }, { timeoutMinutes: 1 / 60, prepare: [`node ${slow}`] })).stdout).toContain('RAN')
    }, PARALLEL_RUN_TIMEOUT_MS)

    it('a hanging install (main copy and slot) is cut, no stamp is written, the next run installs again', () => {
      const flag = path.join(tmp, 'installable.txt')
      const hang = tree(25_000)
      const install = writeNode('install.js', `const fs = require('fs')
if (!fs.existsSync(${JSON.stringify(flag)})) require(${JSON.stringify(hang)})
else { fs.mkdirSync('node_modules', { recursive: true }); fs.writeFileSync('node_modules/ok', '') }`)
      const go = (code = 0) => runRemoteLocally(home, script('PC1-main', 'echo RAN', { computer: 'PC1' }, { install: [`node ${install}`], prepareTimeoutMinutes: 4 / 60 }), { codes: [code] })
      const base = path.join(home, 'project')
      expect(go(runthere.INFRA_EXIT_CODE).status).toBe(runthere.INFRA_EXIT_CODE)
      expect(pids().filter(alive)).toEqual([])
      expect(fs.readFileSync(`${base}.install`, 'utf8').trim()).toBe('pending')
      fs.writeFileSync(flag, '')
      expect(go().status).toBe(0)
      expect(fs.readFileSync(`${base}.install`, 'utf8').trim()).toBe('ok')

      fs.writeFileSync(path.join(repo, 'package-lock.json'), '{"v":2}\n')
      fs.rmSync(flag)
      expect(go(runthere.INFRA_EXIT_CODE).status).toBe(runthere.INFRA_EXIT_CODE)
      expect(pids().filter(alive)).toEqual([])
      expect(fs.existsSync(`${slot()}.deps`)).toBe(false)
      expect(fs.existsSync(path.join(base, 'node_modules', 'ok'))).toBe(true)
      fs.writeFileSync(flag, '')
      expect(go().stdout).toContain('RAN')
      expect(fs.readFileSync(`${slot()}.deps`, 'utf8')).toContain('own:')
    }, 2 * PARALLEL_RUN_TIMEOUT_MS)

    it.each([['detached', true], ['output-inheriting', false]])('--sequence: later commands reach the %s server opened by the first one, a command that times out closes only its own tree, no process is left at the end of the sequence', (_, detached) => {
      const portFile = path.join(tmp, 'port.txt')
      const serverPid = path.join(tmp, 'server.txt')
      const server = writeNode('server.js', `const fs = require('fs'); fs.writeFileSync(${JSON.stringify(serverPid)}, String(process.pid))
const s = require('http').createServer((q, r) => { console.log('REQUEST'); r.end('ok') }).listen(0, '127.0.0.1', () => fs.writeFileSync(${JSON.stringify(portFile)}, String(s.address().port))); setTimeout(() => process.exit(), 90000)`)
      const open = writeNode('open.js', `const c = require('child_process').spawn(process.execPath, [${JSON.stringify(server)}], ${detached ? "{ detached: true, stdio: 'ignore' }" : "{ detached: true, stdio: 'inherit' }"}); c.unref()
const w = setInterval(() => { if (require('fs').existsSync(${JSON.stringify(portFile)})) { clearInterval(w); process.exit(0) } }, 50)`)
      const ask = writeNode('ask.js', `require('http').get('http://127.0.0.1:' + require('fs').readFileSync(${JSON.stringify(portFile)}, 'utf8'), (r) => { console.log('REPLY ' + r.statusCode); process.exit(0) }).on('error', (e) => { console.log(e.code); process.exit(1) })`)
      const run = runRemoteLocally(home, script('PC1-main', '', { computer: 'PC1' }, { timeoutMinutes: 5 / 60 }, { command: undefined, commands: [`node ${open}`, `node ${ask}`, `node ${tree(90_000)}`, `node ${ask}`] }), { codes: [runthere.TIMEOUT_EXIT_CODE] })
      expect(procsIn(serverPid)).toHaveLength(1)
      const left = living([...procsIn(serverPid), ...pids()])
      killProcs(left)
      expect(left).toEqual([])
      expect(records().filter((r) => r.event === 'finished').map((r) => r.exit)).toEqual([0, 0, runthere.TIMEOUT_EXIT_CODE, 0])
      expect(run.stdout.match(/REPLY 200/g)).toHaveLength(2)
      expect(run.stderr).toContain('1 process(es) left running by the command closed: node')
      expect(run.stderr).not.toContain('run log could not be written')
      expect(fs.readdirSync(path.join(home, 'project-work')).filter((f) => /\.(proof|out|cmd)$/.test(f))).toEqual([])
    }, PARALLEL_RUN_TIMEOUT_MS)

    describe('stale git lock', () => {
      const HOUR_S = 3600
      const old = () => Date.now() / 1000 - HOUR_S
      const place = (file: string, at: number) => {
        fs.writeFileSync(file, '')
        fs.utimesSync(file, at, at)
        return file
      }
      const gitDirs = () => {
        const base = path.join(home, 'project', '.git')
        return { base, slotGit: path.join(base, 'worktrees', path.basename(slot())) }
      }

      it('is removed in the slot and in the main copy, the run goes on, one line reports it', () => {
        const go = () => runRemoteLocally(home, script('PC1-main', 'echo RAN', { computer: 'PC1' }))
        expect(go().status).toBe(0)
        const { base, slotGit } = gitDirs()
        const locks = [path.join(slotGit, 'index.lock'), path.join(slotGit, 'HEAD.lock'), path.join(base, 'packed-refs.lock'), path.join(base, 'refs', 'runthere', 'PC1-main.lock')].map((f) => place(f, old()))
        fs.writeFileSync(path.join(repo, 'a.txt'), 'altered\n')
        const run = go()
        expect(run.stderr).toBe('')
        expect(run.stdout).toContain('RAN')
        expect(run.stdout.match(/stale git lock/g)).toHaveLength(2)
        expect(locks.filter((f) => fs.existsSync(f))).toEqual([])
      }, PARALLEL_RUN_TIMEOUT_MS)

      it('the lock is left alone while a live git process may own it', async () => {
        expect(runRemoteLocally(home, script('PC1-main', 'echo RAN', { computer: 'PC1' })).status).toBe(0)
        const git = path.join(tmp, 'git.exe')
        fs.copyFileSync(process.execPath, git)
        const holder = spawn(git, ['-e', 'console.log(1); setTimeout(() => {}, 60000)'])
        try {
          await new Promise((resolve) => holder.stdout.once('data', resolve))
          const lock = place(path.join(gitDirs().slotGit, 'index.lock'), Date.now() / 1000)
          fs.writeFileSync(path.join(repo, 'a.txt'), 'altered\n')
          // Other git.exe processes on the machine (parallel runs, another run of this test) are not listed: only a process of this
          // test can protect the lock
          const onlyOurs = `function Get-CimInstance { $found = CimCmdlets\\Get-CimInstance @args; if ("$args" -like "*Name = 'git.exe'*") { $found = $found | Where-Object { $_.ProcessId -eq ${holder.pid} } }; $found }\n`
          const run = runRemoteLocally(home, onlyOurs + script('PC1-main', 'echo RAN', { computer: 'PC1' }), { codes: [runthere.INFRA_EXIT_CODE] })
          expect(run.status).toBe(runthere.INFRA_EXIT_CODE)
          expect(run.stdout).toMatch(new RegExp(`git lock left in place.*\\(process ${holder.pid}\\).*index\\.lock`))
          expect(fs.existsSync(lock)).toBe(true)
        } finally {
          holder.kill()
        }
      }, PARALLEL_RUN_TIMEOUT_MS)
    })

    describe('sweeper', () => {
      const SLOT = 'slot-PC1-1'
      const DAY = 24 * 60 * 60_000
      const MINUTE = 60_000
      const stamp = (ms: number) => new Date(ms).toISOString().replace(/\.\d+Z$/, '+00:00')
      const record = (id: string, extra: Record<string, unknown>) => JSON.stringify({ id, computer: 'PC1', project: 'project', copy: 'PC1-main', command: 'x', ...extra })
      const writeLog = (...lines: string[]) => {
        fs.mkdirSync(path.dirname(logFile()), { recursive: true })
        const text = `${lines.join('\n')}\n`
        fs.writeFileSync(logFile(), text)
        return text
      }
      const started: Proc[] = []
      afterEach(() => killProcs(started.splice(0)))
      /**
       * A process whose parent is dead and whose command line contains the slot path; if parent is given, under that program
       * (parentArgs show up in its command line).
       */
      const orphan = async (slotName: string, parent = process.execPath, parentArgs: string[] = []) => {
        const file = path.join(home, 'project-work', slotName, 'leftover.js')
        fs.mkdirSync(path.dirname(file), { recursive: true })
        fs.writeFileSync(file, 'setTimeout(() => {}, 90000)')
        const out = path.join(tmp, `leftover-${slotName}-${path.basename(parent)}-${parentArgs.length}.txt`)
        const stay = parent !== process.execPath || parentArgs.length > 0
        const starter = writeNode('start.js', `const c = require('child_process').spawn(${JSON.stringify(process.execPath)}, [${JSON.stringify(file)}], { detached: true, stdio: 'ignore' }); c.unref()
require('fs').writeFileSync(${JSON.stringify(out)}, String(c.pid)); if (${stay}) setTimeout(() => {}, 90000)`)
        // The parent starts without an owner too: the test itself may run under an ssh connection
        const pidOut = path.join(tmp, 'parent.txt')
        spawnSync(process.execPath, ['-e', `const c = require('child_process').spawn(${JSON.stringify(parent)}, ${JSON.stringify([starter, ...parentArgs])}, { detached: true, stdio: 'ignore' }); c.unref(); require('fs').writeFileSync(${JSON.stringify(pidOut)}, String(c.pid))`])
        const top = procsIn(pidOut)
        started.push(...top)
        expect(await waitFor(() => fs.existsSync(out) && fs.readFileSync(out, 'utf8') !== '')).toBe(true)
        if (!stay) expect(await waitFor(() => !top.some(alive))).toBe(true)
        const [proc] = procsIn(out)
        if (!proc) throw new Error('the leftover process did not write its id')
        started.push(proc)
        return proc
      }
      /** The age thresholds are lifted: only the proof decides. */
      const young = (text: string) => text.replace(/\$sweepAge = \d+/, '$sweepAge = 0')
      const anyAge = (text: string) => young(text).replace(/\$limitSeconds = \d+/, '$limitSeconds = 0')

      it('an ownerless process without proof is never closed because of a record: open record, finished record, script without a proof file, the user\'s own process', async () => {
        expect(runRemoteLocally(home, script('PC1-main', 'echo install', { computer: 'PC1' })).status).toBe(0)
        const host = path.join(tmp, 'other.exe')
        const sshd = path.join(tmp, 'sshd.exe')
        for (const file of [host, sshd]) fs.copyFileSync(process.execPath, file)
        const openRecord = await orphan(SLOT) // an open record from 10 days ago, same copy name
        const doneRecord = await orphan('slot-PC1-2')
        const users = await orphan('slot-PC1-3') // no record at all: the user's terminal was closed
        const foreign = await orphan('slot-PC1-4', host)
        const oldTool = await orphan('slot-PC1-5', process.execPath, ['-File', 'runthere-run-1-1.ps1'])
        const live = await orphan('slot-PC1-6', sshd)
        const backup = await orphan(`${SLOT}.backup`)
        const now = Date.now()
        const done = (id: string, slot: string) => record(id, { event: 'finished', started: stamp(now - 5 * MINUTE), ended: stamp(now + MINUTE), exit: 0, slot })
        const log = writeLog(record('open', { event: 'started', started: stamp(now - 10 * DAY) }), done('k2', 'slot-PC1-2'), done('k5', 'slot-PC1-5'))
        const everyone = [openRecord, doneRecord, users, foreign, oldTool, live, backup]

        const check = runRemoteLocally(home, anyAge(runthere.buildCheckScript('project')))
        expect(check.stdout).toContain('processes left by finished runs: 0 (will be stopped at the end of the next run: 0), not certain: 5; only listed here')
        const reason = ({ pid }: Proc) => new RegExp(`node\\.exe ${pid}, slot-PC1-\\d, .*not certain, left alone \\((.*)\\)`).exec(check.stdout)?.[1]
        expect([openRecord, doneRecord, users].map(reason)).toEqual(Array(3).fill('no proof that a run of this tool started it'))
        expect(reason(foreign)).toBe('under another program: other.exe')
        expect(reason(oldTool)).toBe('started by a run of this tool, but no proof was kept')
        for (const { pid } of [live, backup]) expect(check.stdout).not.toContain(`node.exe ${pid},`)

        const run = runRemoteLocally(home, young(script('PC1-main', 'echo two', { computer: 'PC1' })))
        expect(run.status).toBe(0)
        expect(living(everyone)).toEqual(everyone)
        expect(run.stdout).toContain('5 process(es) in work copies without proof of origin, left alone')
        // no record is completed
        expect(fs.readFileSync(logFile(), 'utf8').startsWith(log)).toBe(true)
        expect(records().filter((r) => r.id === 'open')).toHaveLength(1)
      }, 2 * PARALLEL_RUN_TIMEOUT_MS)

      it('the record of a run in another slot with the same copy name is not closed', async () => {
        expect(runRemoteLocally(home, script('PC1-main', 'echo install', { computer: 'PC1' })).status).toBe(0)
        const gate = path.join(tmp, 'may-end.txt')
        const { done } = await start(setUp(), ['--name', 'main', 'node', tree(0, 0, gate)])
        const liveId = records().at(-1).id
        const other = await orphan('slot-PC1-4')
        fs.writeFileSync(`${slot(4)}.branch`, 'PC1-main')
        const run = runRemoteLocally(home, young(script('PC1-main', 'echo two', { computer: 'PC1' })))
        expect(run.status).toBe(0)
        expect(records().filter((r) => r.id === liveId)).toHaveLength(1)
        expect(alive(other)).toBe(true)
        expect(living(pids())).toEqual(pids())
        fs.writeFileSync(gate, '')
        expect((await done).code).toBe(0)
        expect(records().filter((r) => r.id === liveId).at(-1)).toMatchObject({ event: 'finished', exit: 0 })
      }, PARALLEL_RUN_TIMEOUT_MS)

      it('the threshold does not change with --timeout and --grace: it comes from the settings, its floor is the default time limit', () => {
        const env = setUp()
        const header = (args: string[]) => {
          const res = spawnSync(process.execPath, [TOOL, ...args, 'cmd', '/c', 'exit 0'], { cwd: repo, env, encoding: 'utf8' })
          expect(res.status).toBe(0)
          const text = fs.readFileSync(path.join(tmp, 'last-script.ps1'), 'utf8')
          return [/\$sweepAge = (\d+)/, /\$limitSeconds = (\d+)/, /\$graceSeconds = (\d+)/].map((re) => Number(re.exec(text)?.[1]))
        }
        expect(header(['--timeout', '1', '--grace', '0'])).toEqual([180 * 60, 60, 0])
        expect(header(['--timeout', '600'])).toEqual([180 * 60, 600 * 60, 300])
        fs.writeFileSync(path.join(repo, 'runthere.json'), '{"runthere":{"remoteFolder":"project","install":[],"fetchOrigin":false,"timeoutMinutes":400}}')
        expect(header(['--timeout', '1'])).toEqual([400 * 60, 60, 300])
        fs.writeFileSync(path.join(repo, 'runthere.json'), '{"runthere":{"remoteFolder":"project","install":[],"fetchOrigin":false,"timeoutMinutes":5}}')
        expect(header([])).toEqual([180 * 60, 300, 300])
      }, PARALLEL_RUN_TIMEOUT_MS)

      /** Kills the script while a prepare step runs: a real leftover with the tool's proof stays behind. */
      const leaveBehind = async (id: string) => {
        fs.rmSync(pidFile(), { force: true })
        const file = path.join(home, `script-${id}.ps1`)
        fs.writeFileSync(file, `\uFEFF${script('PC1-main', 'echo x', { id, computer: 'PC1' }, { prepare: [`node ${tree(90_000)}`] })}`)
        const shell = spawn('powershell', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file], { env: { ...CLEAN_ENV, USERPROFILE: home }, stdio: 'ignore' })
        expect(await waitFor(() => pids().length === 2)).toBe(true)
        shell.kill()
        expect(await waitFor(() => shell.exitCode !== null || shell.signalCode !== null)).toBe(true)
        return pids()
      }
      const proofs = () => fs.readdirSync(path.join(home, 'project-work')).filter((f) => /\.(proof|leftover)$/.test(f))

      it('a proven leftover: stays with its proof while younger than the threshold, is closed with its tree after it; only its own record is completed', async () => {
        const id = '20010110-100000-aa01'
        const left = await leaveBehind(id)
        const other = record('20010110-090000-bb01', { event: 'started', started: stamp(Date.now() - DAY) })
        fs.appendFileSync(logFile(), `${other}\n`)
        const go = (change = (text: string) => text) => runRemoteLocally(home, change(script('PC1-main', 'echo RAN', { computer: 'PC1' })))

        expect(go().stdout).toContain('RAN')
        expect(living(left)).toEqual(left)
        expect(proofs()).toEqual([`${SLOT}.${id}.leftover`])
        expect(records().filter((r) => r.id === id).map((r) => r.state)).toEqual([undefined, 'interrupted'])

        const check = runRemoteLocally(home, young(runthere.buildCheckScript('project')))
        expect(check.stdout).toContain('processes left by finished runs: 1 (will be stopped at the end of the next run: 1), not certain: 0')
        expect(check.stdout).toContain(`run ${id}`)
        expect(living(left)).toEqual(left)

        const swept = go(young)
        expect(swept.status).toBe(0)
        expect(swept.stdout).toMatch(new RegExp(`leftover of run ${id} stopped \\(3 process`))
        expect(left.filter(alive)).toEqual([])
        expect(proofs()).toEqual([])
        expect(records().filter((r) => r.id === id)).toHaveLength(2)
        expect(records().filter((r) => r.id === '20010110-090000-bb01')).toHaveLength(1)
      }, 2 * PARALLEL_RUN_TIMEOUT_MS)

      it('not closed if the proof does not match (different start time) or the slot lock is held', async () => {
        const left = await leaveBehind('20010110-100000-aa02')
        const proof = `${slot()}.proof`
        const text = fs.readFileSync(proof, 'utf8')
        const holder = spawn('powershell', ['-NoProfile', '-Command', `$f = [IO.File]::Open('${slot()}.lock', 'OpenOrCreate', 'ReadWrite', 'None'); 'held'; Start-Sleep 60`])
        try {
          await new Promise((resolve) => holder.stdout.once('data', resolve))
          expect(runRemoteLocally(home, young(runthere.buildCheckScript('project'))).stdout).toContain('work copy in use by another run')
          expect(runRemoteLocally(home, young(script('PC1-main', 'echo one', { computer: 'PC1' }))).status).toBe(0)
          expect(living(left)).toEqual(left)
          expect(fs.readFileSync(proof, 'utf8')).toBe(text)
        } finally {
          holder.kill()
        }
        // as if another process had taken over the id: start time differs by one second
        const parts = text.trim().split('|')
        fs.writeFileSync(proof, [...parts.slice(0, 4), String(BigInt(parts[4] ?? 0) - BigInt(10_000_000))].join('|'))
        expect(runRemoteLocally(home, young(script('PC1-main', 'echo two', { computer: 'PC1' }))).status).toBe(0)
        expect(living(left)).toEqual(left)
        expect(proofs()).toEqual([])
      }, 2 * PARALLEL_RUN_TIMEOUT_MS)

      it('no process stays in the slot after the sweeper test', async () => {
        const left = await leaveBehind('20010110-100000-aa03')
        expect(processesUsing(tmp).map((h) => h.pid)).toEqual(expect.arrayContaining(left.map((p) => p.pid)))
        killProcs(left)
        // the root of the step (cmd) closes by itself when its child closes: it is not killed but waited for
        let holders = processesUsing(tmp)
        await waitFor(() => (holders = processesUsing(tmp)).length === 0)
        expect(holders).toEqual([])
      }, PARALLEL_RUN_TIMEOUT_MS)
    })
  })
})
