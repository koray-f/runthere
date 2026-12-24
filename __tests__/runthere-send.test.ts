import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import * as runthere from '../runthere.cjs'
import { IS_WINDOWS, PARALLEL_RUN_TIMEOUT_MS, alive, fakeSshWith, jobTools, killProcs, newJobDirs, procsIn, removeJobDirs, runRemoteLocally, runWithCtrlC, scriptProc, sh, slotDir } from './helpers/runthere-test-helpers'

/** runthere.cjs dry run and secret file protection, end to end with a fake ssh. */

/** The test fails here if the fake ssh.exe cannot be compiled. */
const fakeSsh = fakeSshWith((built) => expect(built.stderr).toBe(''))

// The remote shell is Windows PowerShell 5.1: it can run on Windows only (the pure parts are enough on Linux CI).
const describeWindows = IS_WINDOWS ? describe : describe.skip // the PowerShell 5.1 script runs on Windows only; the pure parts run everywhere
describeWindows('runthere.cjs run log (Windows, locally)', () => {
  let tmp: string, home: string, repo: string
  beforeEach(() => { ({ tmp, home, repo } = newJobDirs()) })
  afterEach(() => removeJobDirs(tmp))
  const { records, script, writeNode } = jobTools(() => ({ home, repo, tmp }))

  describe('send', () => {
    const TOOL = path.resolve('runthere.cjs')
    let env: NodeJS.ProcessEnv
    const setUp = (extra = {}) => {
      fs.writeFileSync(path.join(repo, 'runthere.json'), JSON.stringify({ runthere: { remoteFolder: 'project', install: [], fetchOrigin: false, remoteOnlyComputers: ['OFFICE-PC'], strictComputers: ['OFFICE-PC'], ...extra } }))
      sh(repo, ['add', '-A'])
      sh(repo, ['commit', '-q', '-m', 'settings'])
      env = { ...fakeSsh(tmp, home), RUNTHERE_ADDRESS: '-', RUNTHERE_GATE_COMPUTER: 'OFFICE-PC' }
      return (args: string[], extraEnv: Record<string, string> = {}, input = '') => spawnSync(process.execPath, [TOOL, ...args], { cwd: repo, encoding: 'utf8', env: { ...env, ...extraEnv }, input })
    }
    /**
     * All files in the folder (.git included): path, content hash and time of change. When git meets an existing object it only
     * refreshes its date: no date for objects.
     */
    const allFiles = (dir: string) => (fs.readdirSync(dir, { recursive: true }) as string[]).sort().map((f) => {
      const stat = fs.statSync(path.join(dir, f))
      if (!stat.isFile()) return `${f} folder`
      const time = /[\\/]objects[\\/]/.test(f) ? '' : stat.mtimeMs
      return `${f} ${time} ${createHash('sha256').update(fs.readFileSync(path.join(dir, f))).digest('hex')}`
    })
    const sent = () => fs.readdirSync(home).filter((f) => f.endsWith('.bundle'))
    const slot = () => slotDir(home, 1, 'PC1')
    const sshLog = () => (fs.existsSync(path.join(tmp, 'ssh.log')) ? fs.readFileSync(path.join(tmp, 'ssh.log'), 'utf8') : '')

    it('the dry run changes nothing; the real send after it carries the same state, size and files', () => {
      const cli = setUp()
      expect(cli(['node', '-v']).status).toBe(0)
      fs.writeFileSync(path.join(repo, 'dropped.txt'), 'x\n')
      sh(repo, ['add', '-A'])
      sh(repo, ['commit', '-q', '-m', 'unpushed work'])
      fs.rmSync(path.join(repo, 'dropped.txt'))
      fs.writeFileSync(path.join(repo, 'a.txt'), 'two\n')
      fs.writeFileSync(path.join(repo, 'new \u0131\u011f\u00fc\u015f\u00f6\u00e7 \u0130.bin'), Buffer.from(Array.from({ length: 300_000 }, (_, i) => (i * i * 31 + (i >> 3)) % 251)))
      fs.rmSync(path.join(tmp, 'ssh.log'))
      const temp = path.join(tmp, 'temp')
      fs.mkdirSync(temp)
      const before = [allFiles(repo), allFiles(home)]
      const never = path.join(tmp, 'never.txt')
      const preview = cli(['--dry-run', 'node', '-e', `require('fs').writeFileSync(${JSON.stringify(never)}, '')`], { TEMP: temp, TMP: temp })
      expect(preview.stderr).toBe('')
      expect(preview.status).toBe(0)
      expect([allFiles(repo), allFiles(home)]).toEqual(before)
      expect(fs.readdirSync(temp)).toEqual([])
      expect(fs.existsSync(never)).toBe(false)
      expect(preview.stdout).toContain('1 changed, 1 new, 1 deleted')
      expect(preview.stdout).toMatch(/changed\s+a\.txt[\s\S]*new\s+new \u0131\u011f\u00fc\u015f\u00f6\u00e7 \u0130\.bin \(293 KB\)[\s\S]*deleted\s+dropped\.txt/)
      expect(preview.stdout).toMatch(/2 to be sent[\s\S]*unpushed work/)

      const real = cli(['node', '-v'])
      expect(real.status).toBe(0)
      const [, sha, size] = /runthere: sending (\w{8}) \((.*?)\)/.exec(real.stdout) ?? []
      expect(sha).toBeDefined()
      expect(preview.stdout).toContain(`State: ${sha}`)
      expect(preview.stdout).toContain(`Package to be sent: ${size}`)
      expect(sh(slot(), ['-c', 'core.quotePath=false', 'diff', '--no-renames', '--name-status', 'HEAD^', 'HEAD']).split(/\r?\n/)).toEqual(['M\ta.txt', 'D\tdropped.txt', 'A\tnew \u0131\u011f\u00fc\u015f\u00f6\u00e7 \u0130.bin'])
      const again = cli(['--dry-run'])
      expect(again.stdout).toContain("all present on the remote machine")
      for (const text of [preview.stdout, again.stdout]) expect(text).toContain('Remote side: main copy present on the remote machine (project)')
    }, PARALLEL_RUN_TIMEOUT_MS)

    it('dry run: says first setup without a main copy and left alone for a foreign folder; a commit that will come from origin counts without a fetch', () => {
      const cli = setUp()
      expect(cli(['--dry-run']).stdout).toContain('first setup')
      // PowerShell opens AppData by itself (the home folder is empty here)
      expect(fs.readdirSync(home).filter((f) => f !== 'AppData')).toEqual([])
      fs.mkdirSync(path.join(home, 'project'))
      fs.writeFileSync(path.join(home, 'project', 'mine.txt'), 'x')
      expect(cli(['--dry-run']).stdout).toContain('does not belong to this tool')
      fs.rmSync(path.join(home, 'project'), { recursive: true })

      expect(cli(['node', '-v']).status).toBe(0)
      const origin = path.join(tmp, 'origin.git')
      sh(tmp, ['init', '-q', '--bare', origin])
      fs.writeFileSync(path.join(repo, 'a.txt'), 'pushed\n')
      sh(repo, ['commit', '-q', '-am', 'pushed'])
      sh(repo, ['push', '-q', origin, 'main'])
      const base = path.join(home, 'project')
      const refs = sh(base, ['for-each-ref'])
      const asked = runthere.parseKnownRefs(runRemoteLocally(home, runthere.buildKnownRefsScript('project', origin, 30, { readOnly: true })).stdout)
      expect(asked.fetch).toBe('ok')
      expect(asked.candidates).toContain(sh(repo, ['rev-parse', 'HEAD']))
      expect(sh(base, ['for-each-ref'])).toBe(refs)
      const failed = runthere.parseKnownRefs(runRemoteLocally(home, runthere.buildKnownRefsScript('project', path.join(tmp, 'missing.git'), 30, { readOnly: true })).stdout)
      expect(failed.fetch).toBe('fail')
      expect(failed.candidates.length).toBeGreaterThan(0)
    }, PARALLEL_RUN_TIMEOUT_MS)

    it('a secret file stops every way of sending: no connection is opened, the file does not go out, the command does not run here either; with permission it goes', () => {
      const cli = setUp()
      const never = path.join(tmp, 'never.txt')
      const job = writeNode('write.js', `require('fs').writeFileSync(${JSON.stringify(never)}, '')`)
      fs.mkdirSync(path.join(repo, 'sub'))
      fs.writeFileSync(path.join(repo, 'sub', 'x.pem'), 'TOP_HIDDEN')
      fs.writeFileSync(path.join(repo, '.env.sample2'), 'TOP_HIDDEN')
      for (const args of [['node', job], ['--stdin', 'node', job], ['--sequence', `node ${job}`, 'echo 2'], ['--source', 'hook', '--name', 'x', 'node', job], ['--collect', 'report', 'node', job],
        ['--route', 'node', job], ['--route', '--source', 'pre-push', '--stdin', 'node', job]]) {
        const run = cli(args)
        expect([args[0], run.status]).toEqual([args[0], runthere.INFRA_EXIT_CODE])
        expect(run.stderr).toMatch(/TRANSFER BLOCKED[\s\S]*\.env\.sample2[\s\S]*sub\/x\.pem[\s\S]*\.gitignore[\s\S]*allowSecrets[\s\S]*--allow-secret/)
        expect(run.stderr).not.toContain('TOP_HIDDEN')
      }
      expect(fs.existsSync(never)).toBe(false)
      expect(fs.readdirSync(home)).toEqual([])
      expect(sshLog()).toBe('')

      const partly = cli(['--allow-secret', '.env.sample2', 'node', job])
      expect(partly.status).toBe(runthere.INFRA_EXIT_CODE)
      expect(partly.stderr).not.toContain('  .env.sample2')
      const allowed = cli(['--route', '--allow-secret', '.env.sample2', '--allow-secret', 'sub/*.pem', 'node', job])
      expect(allowed.stderr).toContain('file(s) with secret-looking names, as allowed')
      expect(allowed.status).toBe(0)
      expect(fs.readFileSync(path.join(slot(), 'sub', 'x.pem'), 'utf8')).toBe('TOP_HIDDEN')
      fs.writeFileSync(path.join(repo, 'runthere.json'), JSON.stringify({ runthere: { remoteFolder: 'project', install: [], fetchOrigin: false, remoteOnlyComputers: ['OFFICE-PC'], strictComputers: ['OFFICE-PC'], allowSecrets: ['*.pem', '.env.sample2'] } }))
      expect(cli(['node', job]).status).toBe(0)
      // without a connection nothing is sent: --route runs locally, the protection does not stop the run
      fs.writeFileSync(path.join(repo, 'y.key'), 'x')
      fs.rmSync(never)
      expect(cli(['--route', 'node', job], { RUNTHERE_HOST: 'runthere-none.invalid', PATH: process.env.PATH ?? '' })).toMatchObject({ status: 0, stderr: expect.stringContaining('the command runs on this computer instead') })
      expect(fs.existsSync(never)).toBe(true)
    }, 2 * PARALLEL_RUN_TIMEOUT_MS)

    it('no temporary repository is left when the dry run is stopped with Ctrl+C (it holds the content of the secret file); exit 130', () => {
      setUp()
      fs.writeFileSync(path.join(repo, '.env'), 'TOP_HIDDEN')
      const temp = path.join(tmp, 'temp')
      fs.mkdirSync(temp)
      const asked = path.join(tmp, 'asked.txt')
      const run = runWithCtrlC(tmp, repo, `"${TOOL}" --dry-run`, asked, { ...env, TEMP: temp, TMP: temp, FAKE_HANG: asked })
      expect(fs.existsSync(asked)).toBe(true)
      expect(fs.readdirSync(temp).filter((f) => f.startsWith('runthere-'))).toEqual([])
      expect(run.status).toBe(runthere.CANCEL_EXIT_CODE)
    }, PARALLEL_RUN_TIMEOUT_MS)

    it('the temporary repository of a dry run killed by force is deleted by the next run, even if the protection stops that run', async () => {
      const cli = setUp()
      fs.writeFileSync(path.join(repo, '.env'), 'TOP_HIDDEN')
      const temp = path.join(tmp, 'temp')
      fs.mkdirSync(temp)
      const asked = path.join(tmp, 'asked.txt')
      const child = spawn(process.execPath, [TOOL, '--dry-run'], { cwd: repo, env: { ...env, TEMP: temp, TMP: temp, FAKE_HANG: asked }, stdio: 'ignore' })
      const done = new Promise((resolve) => child.on('close', resolve))
      for (let i = 0; i < 300 && !fs.existsSync(asked); i += 1) await new Promise((resolve) => setTimeout(resolve, 100))
      expect(fs.existsSync(asked)).toBe(true)
      const left = () => fs.readdirSync(temp).filter((f) => f.startsWith('runthere-dry-run-'))
      // another run does not touch the repository of a live dry run
      expect(cli(['node', '-v'], { TEMP: temp, TMP: temp }).status).toBe(runthere.INFRA_EXIT_CODE)
      expect(left()).toHaveLength(1)
      child.kill('SIGKILL')
      await done
      // the child of the fake ssh survives a forced close (the real ssh has no child): it must not hold the folder
      killProcs(procsIn(asked))
      expect(left()).toHaveLength(1)
      expect(cli(['node', '-v'], { TEMP: temp, TMP: temp }).status).toBe(runthere.INFRA_EXIT_CODE)
      expect(left()).toEqual([])
    }, PARALLEL_RUN_TIMEOUT_MS)

    it('a file with a secret name added by an unpushed commit is a warning in the dry run and the real send and does not stop them; it is silent once sent', () => {
      const cli = setUp()
      fs.writeFileSync(path.join(repo, 'committed.key'), 'x')
      sh(repo, ['add', '-A'])
      sh(repo, ['commit', '-q', '-m', 'key'])
      const preview = cli(['--dry-run'])
      expect(preview.stdout).toMatch(/WARNING: the commits to be sent[\s\S]*committed\.key/)
      const real = cli(['node', '-v'])
      expect(real.status).toBe(0)
      expect(real.stderr).toMatch(/WARNING: the commits to be sent[\s\S]*committed\.key/)
      expect(cli(['node', '-v']).stderr).not.toContain('committed.key')
      expect(cli(['--dry-run']).stdout).toContain("no secret-looking names in the commits to be sent either")
    }, PARALLEL_RUN_TIMEOUT_MS)

    it('large send: only a warning by default; with a limit set it stops and the package does not go out', () => {
      const cli = setUp({ sendWarnMb: 1 })
      expect(cli(['node', '-v']).stderr).not.toContain('large transfer')
      fs.writeFileSync(path.join(repo, 'large.bin'), Buffer.concat(Array.from({ length: 70_000 }, (_, i) => createHash('sha256').update(String(i)).digest())))
      const preview = cli(['--dry-run'])
      expect(preview.stdout).toMatch(/Largest files[\s\S]*large\.bin/)
      expect(preview.stdout).toContain('WARNING: large transfer')
      const warned = cli(['node', '-v'])
      expect(warned.status).toBe(0)
      expect(warned.stderr).toMatch(/WARNING: large transfer: 2\.1 MB[\s\S]*large\.bin/)
      fs.writeFileSync(path.join(repo, 'runthere.json'), JSON.stringify({ runthere: { remoteFolder: 'project', install: [], fetchOrigin: false, sendLimitMb: 1 } }))
      fs.writeFileSync(path.join(repo, 'large.bin'), Buffer.concat(Array.from({ length: 70_000 }, (_, i) => createHash('sha256').update(`b${i}`).digest())))
      const before = sent()
      const stopped = cli(['node', '-v'])
      expect(stopped.status).toBe(runthere.INFRA_EXIT_CODE)
      expect(stopped.stderr).toMatch(/TRANSFER BLOCKED[\s\S]*sendLimitMb/)
      expect(sent()).toEqual(before)
      expect(stopped.stdout).not.toContain('work copy')
    }, PARALLEL_RUN_TIMEOUT_MS)

    it('when the branch changes, the ignored files named in the settings are deleted from the slot: they stay on the same branch; tracked files and those inside a folder or link are not deleted', () => {
      fs.writeFileSync(path.join(repo, '.gitignore'), '.env*\nlocal/\nlink\n')
      sh(repo, ['add', '-A'])
      fs.writeFileSync(path.join(repo, '.env.local'), 'tracked')
      sh(repo, ['add', '-f', '.env.local'])
      sh(repo, ['commit', '-q', '-m', 'ignored'])
      const outside = path.join(tmp, 'outside')
      fs.mkdirSync(outside)
      fs.writeFileSync(path.join(outside, 'x.txt'), 'OUTSIDE')
      const extra = { slots: 1, cleanOnBranchChange: ['.env', '.env.local', 'local', 'local/y.txt', 'link/x.txt'] }
      const run = (name: string, command: string) => runRemoteLocally(home, script(name, command, { computer: 'PC1' }, extra))
      const maker = writeNode('install.js', `const fs = require('fs'); fs.writeFileSync('.env', 'A'); fs.writeFileSync('.env.leftover', 'A'); fs.mkdirSync('local')
fs.writeFileSync('local/y.txt', 'A'); fs.writeFileSync('local/z.txt', 'A'); fs.symlinkSync(${JSON.stringify(outside)}, 'link', 'junction')`)
      expect(run('PC1-a', `node ${maker}`).status).toBe(0)
      const left = () => ['.env', '.env.local', '.env.leftover', 'local/y.txt', 'local/z.txt', 'link/x.txt'].filter((f) => fs.existsSync(path.join(slot(), f)))
      expect(run('PC1-a', 'exit 0').stdout).not.toContain('removed')
      expect(left()).toHaveLength(6)
      const changed = run('PC1-b', 'exit 0')
      expect(changed.status).toBe(0)
      expect(left()).toEqual(['.env.local', '.env.leftover', 'local/z.txt', 'link/x.txt'])
      expect(changed.stdout).toContain('branch changed, ignored files of the previous one removed: .env, local/y.txt')
      expect(fs.readFileSync(path.join(outside, 'x.txt'), 'utf8')).toBe('OUTSIDE')
    }, PARALLEL_RUN_TIMEOUT_MS)

    it('a tracked file is not deleted when the branch changes, even if the name in the settings differs in letter case', () => {
      fs.writeFileSync(path.join(repo, '.gitignore'), '.env*\nsub/\n')
      fs.mkdirSync(path.join(repo, 'sub'))
      for (const file of ['.env', 'sub/\u015e[1].env']) fs.writeFileSync(path.join(repo, file), 'tracked')
      sh(repo, ['add', '-f', '-A', '.'])
      sh(repo, ['commit', '-q', '-m', 'ignored'])
      const run = (name: string, command: string) => runRemoteLocally(home, script(name, command, { computer: 'PC1' }, { slots: 1, cleanOnBranchChange: ['.ENV', 'SUB/\u015f[1].env', '.env.local'] }))
      expect(run('PC1-a', `node ${writeNode('install.js', "require('fs').writeFileSync('.env.local', 'A')")}`).status).toBe(0)
      const changed = run('PC1-b', 'exit 0')
      expect(changed.status).toBe(0)
      expect(changed.stdout).toMatch(/removed: \.env\.local\r?\n/)
      expect(fs.readFileSync(path.join(slot(), '.env'), 'utf8')).toBe('tracked')
      expect(fs.readdirSync(path.join(slot(), 'sub'))).toEqual(['\u015e[1].env'])
    }, PARALLEL_RUN_TIMEOUT_MS)

    it('a slot folder with content but without git is not overwritten (125)', () => {
      expect(runRemoteLocally(home, script('PC1-a', 'exit 0', { computer: 'PC1' }, { slots: 1 })).status).toBe(0)
      fs.rmSync(slot(), { recursive: true })
      fs.mkdirSync(slot())
      fs.writeFileSync(path.join(slot(), 'a.txt'), 'MINE')
      expect(runRemoteLocally(home, script('PC1-a', 'exit 0', { computer: 'PC1' }, { slots: 1 }), { codes: [runthere.INFRA_EXIT_CODE] }).status).toBe(runthere.INFRA_EXIT_CODE)
      expect(fs.readFileSync(path.join(slot(), 'a.txt'), 'utf8')).toBe('MINE')
    }, PARALLEL_RUN_TIMEOUT_MS)

    describe('connection loss and cancel while results are packed', () => {
      const packing = () => path.join(tmp, 'packing.txt')
      const extraEnv = () => ({ FAKE_SSHD: '1', FAKE_NODE: process.execPath, FAKE_PACKING: packing(), USERPROFILE: path.join(tmp, 'sender') })
      const waitFor = async (ready: () => boolean) => {
        const until = Date.now() + 60_000
        while (!ready() && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 100))
        return ready()
      }
      const isHomeFree = () => {
        try {
          fs.renameSync(home, `${home}2`)
          fs.renameSync(`${home}2`, home)
          return true
        } catch {
          return false
        }
      }
      const reporter = (code: number) => writeNode('report.js', `const fs = require('fs'); fs.mkdirSync('report', { recursive: true }); fs.writeFileSync('report/r.txt', 'x'); process.exit(${code})`)

      it('if the connection is lost, the exit code of the finished command is returned (0 too) and the missing files are reported; nothing is left in the slot', async () => {
        setUp({ collect: ['report'] })
        const slowEnv = { ...env, ...extraEnv() }
        for (const code of [5, 0]) {
          fs.rmSync(packing(), { force: true })
          const child = spawn(process.execPath, [TOOL, 'node', reporter(code)], { cwd: repo, env: slowEnv, stdio: ['ignore', 'ignore', 'pipe'] })
          let stderr = ''
          child.stderr.on('data', (d) => {
            stderr += d
          })
          const done = new Promise((resolve) => child.on('close', resolve))
          expect(await waitFor(() => fs.existsSync(packing()))).toBe(true)
          const remoteScript = scriptProc(slot())
          killProcs(procsIn(path.join(tmp, 'sshd.pid')))
          expect(await done).toBe(code)
          expect(stderr).toMatch(/WARNING: .*result files not collected: the connection was lost after the command finished/)
          expect(stderr).not.toContain('UNKNOWN')
          expect(stderr).not.toContain('RUNTHERE-')
          // the cut-off script finishes its last steps and closes by itself
          expect(await waitFor(() => !alive(remoteScript))).toBe(true)
          expect(fs.existsSync(`${slot()}.proof`)).toBe(false)
          // the shell around the script closes too: a folder cannot be renamed while a process holds it as its working folder
          expect(await waitFor(isHomeFree)).toBe(true)
        }
        expect(records().filter((r) => r.event === 'finished').map((r) => [r.exit, r.state])).toEqual([[5, undefined], [0, undefined]])
        expect(fs.readdirSync(home).filter((f) => f.startsWith('runthere-collect-'))).toEqual([])
      }, 2 * PARALLEL_RUN_TIMEOUT_MS)

      it('Ctrl+C only stops the collecting: the code of the finished command is returned, not 130', () => {
        setUp({ collect: ['report'] })
        const slowEnv = { ...env, ...extraEnv() }
        const run = runWithCtrlC(tmp, repo, `"${TOOL}" node "${reporter(5)}"`, packing(), slowEnv)
        expect(run.stderr).toContain('command had already finished')
        expect(run.status).toBe(5)
        expect(records().filter((r) => r.event === 'finished').at(-1)).toMatchObject({ exit: 5 })
      }, PARALLEL_RUN_TIMEOUT_MS)

      it('the command\'s code is reported before packing and the heartbeat goes on while packing; no code is reported on cancel or connection loss', () => {
        const collect = { paths: ['report'], package: 'runthere-collect-x.package' }
        const slow = (body: string) => body.replace('$beatSeconds = 30', '$beatSeconds = 1').replace('$script:packFrom = Get-Date', () => '$script:packFrom = Get-Date; while (((Get-Date) - $packFrom).TotalSeconds -lt 4) { Assert-PackWanted; Start-Sleep -Milliseconds 100 }')
        const run = runRemoteLocally(home, slow(script('PC1-main', `node ${reporter(5)}`, { computer: 'PC1' }, {}, { collect, beat: 't' })))
        expect(run.status).toBe(5)
        expect(run.stderr).toMatch(/RUNTHERE-COMMAND t 5\r?\n(?:RUNTHERE-BEAT t\r?\n){2,}RUNTHERE-PACKAGE t \{/)
        const stop = writeNode('cancel.js', `require('fs').writeFileSync(${JSON.stringify(path.join(home, 'body.ps1.cancel'))}, ''); setTimeout(() => {}, 60000)`)
        const cancelled = runRemoteLocally(home, script('PC1-main', `node ${stop}`, { computer: 'PC1' }, {}, { collect, beat: 't' }), { codes: [runthere.CANCEL_EXIT_CODE] })
        expect(cancelled.status).toBe(runthere.CANCEL_EXIT_CODE)
        expect(cancelled.stderr).not.toContain('RUNTHERE-COMMAND')
      }, PARALLEL_RUN_TIMEOUT_MS)
    })
  })
})
