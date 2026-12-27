import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import * as runthere from '../runthere.cjs'
import { CLEAN_ENV, IS_WINDOWS, PARALLEL_RUN_TIMEOUT_MS, alive, fakeSshWith, jobTools, newJobDirs, newRepo, procsIn, removeJobDirs, runRemoteLocally, sh, slotDir } from './helpers/runthere-test-helpers'

/** runthere.cjs correctness: install stamp, subfolder, non-ASCII arguments, withdrawing, --stdin. */

/** The test fails here if the fake ssh.exe cannot be compiled. */
const fakeSsh = fakeSshWith((built) => expect(built.stderr).toBe(''))

// The remote shell is Windows PowerShell 5.1: it can run on Windows only (the pure parts are enough on Linux CI).
const describeWindows = IS_WINDOWS ? describe : describe.skip // the PowerShell 5.1 script runs on Windows only; the pure parts run everywhere
describeWindows('runthere.cjs run log (Windows, locally)', () => {
  let tmp: string, home: string, repo: string
  beforeEach(() => { ({ tmp, home, repo } = newJobDirs()) })
  afterEach(() => removeJobDirs(tmp))
  const { logFile, records, script, writeNode } = jobTools(() => ({ home, repo, tmp }))

  describe('correctness 1', () => {
    const received = (stdout: string) => JSON.parse(stdout.split('\n').find((l) => l.startsWith('[')) ?? 'null')
    const NM_IGNORED = () => {
      fs.writeFileSync(path.join(repo, '.gitignore'), 'node_modules\n')
      sh(repo, ['add', '-A'])
      sh(repo, ['commit', '-q', '-m', 'ignored'])
    }
    const setLock = (v: number) => fs.writeFileSync(path.join(repo, 'package-lock.json'), `{"v":${v}}\n`)
    /**
     * Fake package install: node_modules/state.txt is "partial" first and "full <v>" at the end; the `broken` file makes the install
     * of that version fail midway.
     */
    const installer = () => writeNode('install.js', `const fs = require('fs')
const v = JSON.parse(fs.readFileSync('package-lock.json', 'utf8')).v
fs.mkdirSync('node_modules', { recursive: true })
fs.writeFileSync('node_modules/state.txt', 'partial')
if (fs.existsSync(${JSON.stringify(path.join(tmp, 'broken'))} + v)) process.exit(9)
fs.writeFileSync('node_modules/state.txt', 'full ' + v)
`)
    const breakInstall = (v: number) => fs.writeFileSync(path.join(tmp, `broken${v}`), '')

    it('an unfinished package install leaves no stamp: going back to the old dependencies links or installs again; the main copy stays intact', () => {
      NM_IGNORED()
      const deps = { install: [`node "${installer()}"`] }
      const send = (v: number) => {
        setLock(v)
        const run = runRemoteLocally(home, script('PC1-main', 'type node_modules\\state.txt', {}, deps), { codes: [fs.existsSync(path.join(tmp, `broken${v}`)) ? runthere.INFRA_EXIT_CODE : 0] })
        return [run.status, /^(partial|full \d)/m.exec(run.stdout)?.[0]]
      }
      breakInstall(2)
      expect(send(1)).toEqual([0, 'full 1'])
      expect(send(2)).toEqual([runthere.INFRA_EXIT_CODE, undefined])
      expect(send(1)).toEqual([0, 'full 1'])
      // also in a slot with its own install
      expect(send(3)).toEqual([0, 'full 3'])
      expect(send(2)).toEqual([runthere.INFRA_EXIT_CODE, undefined])
      expect(send(3)).toEqual([0, 'full 3'])
      expect(fs.readFileSync(path.join(home, 'project', 'node_modules', 'state.txt'), 'utf8')).toBe('full 1')
    }, PARALLEL_RUN_TIMEOUT_MS)

    it('if the node_modules link cannot be removed, the install does not start: nothing is written to the main copy\'s packages (125)', async () => {
      NM_IGNORED()
      const deps = { install: [`node "${installer()}"`] }
      const run = (code = 0) => runRemoteLocally(home, script('PC1-main', 'echo RAN', {}, deps), { codes: [code] })
      expect(run().status).toBe(0)
      const nm = path.join(slotDir(home, 1), 'node_modules')
      // a process that keeps the link itself (not its target) open without delete sharing: rmdir gets a sharing error
      const holder = spawn('powershell', ['-NoProfile', '-NonInteractive', '-Command', `Add-Type -Namespace K -Name F -MemberDefinition '[DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] public static extern IntPtr CreateFile(string n, uint a, uint s, IntPtr p, uint c, uint f, IntPtr t);'
$h = [K.F]::CreateFile('${nm}', 2147483648, 3, [IntPtr]::Zero, 3, 0x02200000, [IntPtr]::Zero); "handle $h"; Start-Sleep -Seconds 60`], { stdio: ['ignore', 'pipe', 'ignore'] })
      const held = await new Promise((resolve) => { holder.stdout.once('data', (d) => resolve(String(d).trim())) })
      expect(held).toMatch(/^handle [1-9]\d*$/)
      setLock(2)
      try {
        const refused = run(runthere.INFRA_EXIT_CODE)
        expect(fs.readFileSync(path.join(home, 'project', 'node_modules', 'state.txt'), 'utf8')).toBe('full 1')
        expect(refused.status).toBe(runthere.INFRA_EXIT_CODE)
        expect(refused.stderr).toContain('could not remove the node_modules link')
      } finally {
        const closed = new Promise((resolve) => { holder.once('exit', resolve) })
        holder.kill()
        await closed
      }
      expect(run().status).toBe(0)
      expect(fs.readFileSync(path.join(nm, 'state.txt'), 'utf8')).toBe('full 2')
    }, PARALLEL_RUN_TIMEOUT_MS)

    it('a stale install stamp is not ownership: a user repository with the same name is left alone (125)', () => {
      const base = path.join(home, 'project')
      for (const stampText of ['pending', 'ok']) {
        newRepo(base)
        fs.writeFileSync(path.join(base, 'a.txt'), 'MINE\n')
        fs.writeFileSync(`${base}.install`, stampText)
        const run = runRemoteLocally(home, script('PC1-main', 'echo RAN'), { codes: [runthere.INFRA_EXIT_CODE] })
        expect(fs.readFileSync(path.join(base, 'a.txt'), 'utf8')).toBe('MINE\n')
        expect(run.status).toBe(runthere.INFRA_EXIT_CODE)
        expect(run.stderr).toContain('not created by this tool')
        expect(run.stdout).not.toContain('RAN')
        expect(sh(base, ['for-each-ref', '--format=%(refname)'])).toBe('refs/heads/main')
        expect(runthere.parseKnownRefs(runRemoteLocally(home, runthere.buildKnownRefsScript('project')).stdout)).toMatchObject({ foreign: true })
        // a repository attached to the tool by hand (ref exists, no marker) + stale stamp: checkout -f does not run while there are
        // uncommitted changes
        if (stampText === 'pending') {
          sh(base, ['update-ref', `${runthere.SNAPSHOT_REF_PREFIX}PC1-old`, 'HEAD'])
          const dirty = runRemoteLocally(home, script('PC1-main', 'echo RAN'), { codes: [runthere.INFRA_EXIT_CODE] })
          expect(dirty.status).toBe(runthere.INFRA_EXIT_CODE)
          expect(dirty.stderr).toContain('nothing touched')
          expect(fs.readFileSync(path.join(base, 'a.txt'), 'utf8')).toBe('MINE\n')
        }
        fs.rmSync(base, { recursive: true })
      }
    }, PARALLEL_RUN_TIMEOUT_MS)

    it('an interrupted first setup repairs itself: the marker is inside the folder, a clean half copy without the marker is completed too', () => {
      NM_IGNORED()
      const base = path.join(home, 'project')
      const deps = { install: [`node "${installer()}"`] }
      const run = (code = 0) => runRemoteLocally(home, script('PC1-main', 'type node_modules\\state.txt', {}, deps), { codes: [code] })
      breakInstall(1)
      expect(run(runthere.INFRA_EXIT_CODE).status).toBe(runthere.INFRA_EXIT_CODE)
      expect(fs.existsSync(path.join(base, runthere.BASE_MARK))).toBe(true)
      expect(fs.readFileSync(`${base}.install`, 'utf8').trim()).toBe('pending')
      // half copy without the marker: ref and stamp exist, no changes
      fs.rmSync(path.join(base, runthere.BASE_MARK))
      fs.rmSync(path.join(tmp, 'broken1'))
      // an ignored file can be lost too: left alone, 125
      const ignored = run(runthere.INFRA_EXIT_CODE)
      expect(ignored.status).toBe(runthere.INFRA_EXIT_CODE)
      expect(ignored.stderr).toContain('nothing touched')
      expect(fs.readFileSync(path.join(base, 'node_modules', 'state.txt'), 'utf8')).toBe('partial')
      fs.rmSync(path.join(base, 'node_modules'), { recursive: true })
      expect(run().stdout).toContain('full 1')
      expect(fs.readFileSync(`${base}.install`, 'utf8').trim()).toBe('ok')
      // git init was interrupted: only the marker exists
      fs.rmSync(path.join(home, 'project-work'), { recursive: true })
      fs.rmSync(base, { recursive: true })
      fs.mkdirSync(path.join(base, '.git'), { recursive: true })
      fs.writeFileSync(path.join(base, runthere.BASE_MARK), 'x')
      fs.writeFileSync(`${base}.install`, 'pending')
      expect(run().stdout).toContain('full 1')
    }, PARALLEL_RUN_TIMEOUT_MS)

    it('the command runs in the sender\'s subfolder (also in a sequence); if the folder is missing or a link, no command runs (125)', () => {
      for (const dir of ['package/a', 'app/[id] \u015f%OS%']) {
        fs.mkdirSync(path.join(repo, dir), { recursive: true })
        fs.writeFileSync(path.join(repo, dir, 'x.txt'), 'x')
      }
      const where = `node ${writeNode('where.js', "console.log('PLACE ' + process.cwd())")}`
      const places = (stdout: string) => stdout.split(/\r?\n/).filter((l) => l.startsWith('PLACE ')).map((l) => l.slice(6))
      const run = (subDir: string, extra = {}, code = 0) => runRemoteLocally(home, script('PC1-main', '', {}, extra, { commands: [where, where], subDir }), { codes: [code] })
      expect(places(run('').stdout)).toEqual([slotDir(home, 1), slotDir(home, 1)])
      const sub = path.join(slotDir(home, 1), 'package', 'a')
      expect(places(run('package/a/').stdout)).toEqual([sub, sub])
      const odd = path.join(slotDir(home, 1), 'app', '[id] \u015f%OS%')
      expect(places(run('app/[id] \u015f%OS%/').stdout)).toEqual([odd, odd])
      const missing = run('package/missing', {}, runthere.INFRA_EXIT_CODE)
      expect([missing.status, places(missing.stdout)]).toEqual([runthere.INFRA_EXIT_CODE, []])
      expect(missing.stderr).toContain('does not exist in the work copy')
      // a link inside the copy leads outside: it is not followed
      const linked = run('outside', { prepare: [`mklink /J outside "${tmp}"`] }, runthere.INFRA_EXIT_CODE)
      expect([linked.status, places(linked.stdout)]).toEqual([runthere.INFRA_EXIT_CODE, []])
      fs.rmdirSync(path.join(slotDir(home, 1), 'outside'))
    }, PARALLEL_RUN_TIMEOUT_MS)

    it('a non-ASCII argument and path arrive intact and no extra command slips in; the code page of an ASCII command does not change', () => {
      home = path.join(tmp, 'home \u0131\u011f\u00fc\u015f\u00f6\u00e7')
      fs.mkdirSync(home)
      const args = ['\u0131\u011f\u00fc\u015f\u00f6\u00e7 \u0130\u011e\u00dc\u015e\u00d6\u00c7 t\u00fcr\u015f.ts', 't\u00fcr\u015f.ts', '\u015f"&echo LEAKED&rem "', '＂&echo LEAKED&rem ＂', '\u015f\u0085&echo LEAKED', '%OS%\u015f', '日本 😀', '\u015f\\', '^\u015f&|<>', '']
      const printer = writeNode('show \u015f.js', 'console.log(JSON.stringify(process.argv.slice(2)))\n')
      const shim = path.join(tmp, 'shell \u015f.cmd')
      fs.writeFileSync(shim, `@echo off\r\nsetlocal\r\n"${process.execPath}" "%~dp0show \u015f.js" %*\r\n`, 'utf8')
      const job = (command: unknown) => runRemoteLocally(home, script('PC1-main', '', {}, {}, { command }))
      for (const program of [['node', printer], [shim]]) {
        const run = job(runthere.argvJob([...program, ...args]))
        expect(JSON.parse(run.stdout.split('\n').find((l) => l.startsWith('[')) ?? 'null')).toEqual(args)
        expect(run.stdout).not.toMatch(/^LEAKED/m)
        expect(run.status).toBe(0)
      }
      expect(fs.readdirSync(path.join(home, 'project-work')).filter((f) => /\.(cmd|out)$/.test(f))).toEqual([])
      // in a line over 8191 bytes cmd splits a letter in the middle: it does not run even if the character count is small
      const long = job(runthere.argvJob(['node', printer, `${'\u015f'.repeat(4100)}"&echo LEAKED&rem "`]))
      expect(long.status).toBe(2)
      expect(long.stdout).not.toMatch(/^LEAKED/m)
      const fits = '\u015f'.repeat(3500)
      expect(job(runthere.argvJob(['node', printer, fits])).stdout).toContain(fits)
    }, PARALLEL_RUN_TIMEOUT_MS)

    it('an argument and a subfolder whose only special letter is U+0130 or U+212A stay intact too; under Turkish Windows settings an ASCII I does not change the code page', () => {
      // No ASCII I in the path (random folder name, computer name): under Turkish settings it made the line count as "non-ASCII" by
      // itself and hid the error
      const plainDir = path.join(os.tmpdir(), `runthere-letter-${process.pid}`)
      home = path.join(plainDir, 'home')
      fs.mkdirSync(home, { recursive: true })
      // The code page is fixed too: if the console is already 65001, a missing switch would not be visible
      const codePage = (set = '') => /\d{3,5}/.exec(spawnSync('cmd', ['/d', '/c', `chcp ${set}`.trim()], { encoding: 'latin1' }).stdout)?.[0]
      const consolePage = codePage()
      try {
        const turkish = "[Threading.Thread]::CurrentThread.CurrentCulture = 'tr-TR'\ncmd /d /c 'chcp 857 >nul'\n"
        const job = (command: unknown, input = {}) => runRemoteLocally(home, turkish + script('PC1-main', '', { computer: 'PC1' }, {}, { command, ...input }))
        const sub = '\u0130NDEX'
        fs.mkdirSync(path.join(repo, sub))
        fs.writeFileSync(path.join(repo, sub, 'x.txt'), 'x')
        const printer = path.join(plainDir, 'show.js')
        fs.writeFileSync(printer, "console.log('PLACE ' + process.cwd()); console.log(JSON.stringify(process.argv.slice(2)))\n")
        for (const arg of ['\u0130tem.test.ts', '300 \u212A']) expect(received(job(runthere.argvJob(['node', printer, arg])).stdout)).toEqual([arg])
        const inSub = job(`node ${printer}`, { subDir: sub })
        expect(inSub.status).toBe(0)
        expect(inSub.stdout).toContain(`PLACE ${path.join(slotDir(home, 1, 'PC1'), sub)}`)
        const page = (stdout: string) => /^[^\r\n>]*: (\d{3,5})\s*$/m.exec(stdout)?.[1]
        expect(page(job('chcp & rem INDIGO').stdout)).toBe('857')
      } finally {
        codePage(consolePage)
        fs.rmSync(plainDir, { recursive: true, force: true })
      }
    }, PARALLEL_RUN_TIMEOUT_MS)

    it('the code page goes back after a non-ASCII command: the next ASCII command runs as before', () => {
      const page = (stdout: string) => Array.from(stdout.matchAll(/^[^\r\n>]*: (\d{3,5})\s*$/gm), (m) => m[1])
      const only = page(runRemoteLocally(home, script('PC1-main', 'chcp')).stdout)
      expect(only).toHaveLength(1)
      const run = runRemoteLocally(home, script('PC1-main', '', {}, {}, { commands: ['chcp & rem \u015f', 'chcp'] }))
      expect(page(run.stdout)).toEqual(['65001', only[0]])
    }, PARALLEL_RUN_TIMEOUT_MS)

    it('end to end (fake ssh): subfolder, non-ASCII argument, --stdin and --sequence pass through the tool', () => {
      const sub = path.join(repo, 'package', '\u015f')
      fs.mkdirSync(sub, { recursive: true })
      fs.writeFileSync(path.join(sub, 'write.js'), "console.log('PLACE ' + process.cwd()); console.log('ARG ' + process.argv[2]); if (process.argv[3]) console.log('INPUT ' + require('fs').readFileSync(0, 'utf8').trim())")
      fs.writeFileSync(path.join(repo, 'runthere.json'), '{"runthere":{"remoteFolder":"project","install":[],"fetchOrigin":false}}')
      const env = { ...fakeSsh(tmp, home), RUNTHERE_ADDRESS: '-' }
      const cli = (args: string[], input = '') => {
        const run = spawnSync(process.execPath, [path.resolve('runthere.cjs'), ...args], { cwd: sub, encoding: 'utf8', env, input })
        return { status: run.status, lines: run.stdout.split(/\r?\n/).filter((l) => /^(PLACE|ARG|INPUT) /.test(l)) }
      }
      const place = `PLACE ${path.join(slotDir(home, 1, 'PC1'), 'package', '\u015f')}`
      expect(cli(['node', 'write.js', '\u0131\u011f\u00fc\u015f\u00f6\u00e7 \u0130\u011e\u00dc\u015e\u00d6\u00c7'])).toEqual({ status: 0, lines: [place, 'ARG \u0131\u011f\u00fc\u015f\u00f6\u00e7 \u0130\u011e\u00dc\u015e\u00d6\u00c7'] })
      expect(cli(['--stdin', 'node', 'write.js', 'a', 'read'], 'list \u015f')).toEqual({ status: 0, lines: [place, 'ARG a', 'INPUT list \u015f'] })
      expect(cli(['--sequence', 'node write.js one', 'node write.js "two \u015f"'])).toEqual({ status: 0, lines: [place, 'ARG one', place, 'ARG two \u015f'] })
      // a folder git does not carry: clear error, the command does not run
      const empty = path.join(repo, 'empty')
      fs.mkdirSync(empty)
      const missing = spawnSync(process.execPath, [path.resolve('runthere.cjs'), 'node', '-e', "console.log('PLACE')"], { cwd: empty, encoding: 'utf8', env })
      expect(missing.status).toBe(runthere.INFRA_EXIT_CODE)
      expect(missing.stderr).toContain('folder empty does not exist')
    }, PARALLEL_RUN_TIMEOUT_MS)
  })

  describe('correctness 2', () => {
    const TOOL = path.resolve('runthere.cjs')
    const output = () => fs.readFileSync(path.join(home, 'runthere-log', 'output', records().at(-1).output), 'utf8')
    const setUp = () => {
      fs.writeFileSync(path.join(repo, 'runthere.json'), '{"runthere":{"remoteFolder":"project","install":[],"fetchOrigin":false,"remoteOnlyComputers":["OFFICE-PC"],"strictComputers":["OFFICE-PC"]}}')
      const env = { ...fakeSsh(tmp, home), RUNTHERE_ADDRESS: '-', RUNTHERE_GATE_COMPUTER: 'OFFICE-PC' }
      return (args: string[], extra: Record<string, string> = {}, input = '') => spawnSync(process.execPath, [TOOL, ...args], { cwd: repo, encoding: 'utf8', env: { ...env, ...extra }, input, maxBuffer: 64 * 1024 * 1024 })
    }

    it('if origin hangs, the fetch is cut at its time limit, the list still comes back, no process is left', () => {
      const base = newRepo(path.join(home, 'project'))
      sh(base, ['update-ref', 'refs/runthere/x', 'HEAD'])
      const pidFile = path.join(tmp, 'pid.txt')
      const hang = writeNode('hang.js', `require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setTimeout(() => {}, 40000)`)
      sh(base, ['config', 'core.sshCommand', `node ${hang.replace(/\\/g, '/')}`])
      sh(base, ['config', 'url.ssh://git@hanging/.insteadOf', 'https://hanging.example/'])
      const from = Date.now()
      const run = runRemoteLocally(home, runthere.buildKnownRefsScript('project', 'https://hanging.example/a/b.git', 4))
      expect(Date.now() - from).toBeLessThan(25_000)
      const parsed = runthere.parseKnownRefs(run.stdout)
      expect(parsed).toMatchObject({ fetch: 'fail', candidates: [sh(base, ['rev-parse', 'HEAD'])] })
      expect(parsed.fetchError).toContain('time limit')
      expect(procsIn(pidFile)).toHaveLength(1)
      expect(procsIn(pidFile).filter(alive)).toEqual([])
    }, PARALLEL_RUN_TIMEOUT_MS)

    it('all output of an a && b line goes to the log, exit code unchanged; the internal variables are not visible to the command', () => {
      const run = runRemoteLocally(home, script('PC1-main', 'echo FIRST&& echo SECOND& set RUNTHERE_& exit 6'))
      expect(run.status).toBe(6)
      expect(run.stdout).toContain('FIRST')
      expect(output()).toMatch(/FIRST[\s\S]*SECOND/)
      expect(output()).not.toContain('RUNTHERE_JOB=')
    })

    it('a short number is masked in the remote log too: it stays only after --pass and --auth, the same as in JS', () => {
      const lines = ['x --password 123', 'x --password=123', 'x --token 42', 'x --token=42', 'x --api-key 999', 'x --secret 12', 'x --db-pass 3',
        'x --pass 3', 'x --pass=3 y', '--auth  7', 'x --no-auth 5', 'x --passWithNoTests 5', 'x --max-tokens 100', 'x --tokens 100', 'x --token-limit 50']
      const printer = writeNode('numbers.js', `console.log(${JSON.stringify(lines.join('\n'))})`)
      expect(runRemoteLocally(home, script('PC1-main', `node ${printer}`)).status).toBe(0)
      const out = fs.readFileSync(path.join(home, 'runthere-log', 'output', records().at(-1).output), 'utf8').replace(/\r/g, '')
      expect(out).toContain(lines.map((l) => runthere.maskSecrets(l)).join('\n'))
      expect(out).toContain('x --password ***\nx --password=***\nx --token ***\nx --token=***\nx --api-key ***\nx --secret ***\nx --db-pass ***\nx --pass 3\n')
    }, PARALLEL_RUN_TIMEOUT_MS)

    it('under the tr-TR culture the key text before a lower case end line is masked too (open and closed block)', () => {
      const code = `const k = (w) => '-----' + w + ' private' + ' key-----'
console.log(['initial :', 'TAILFIRSTI==' + k('end'), 'mid :', k('begin'), 'FAKEKEYI/BODYI+0FAKEKEY', 'TAILSECONDI==' + k('end'), 'last :'].join('\\n'))`
      // the culture goes on the first line: PowerShell caches the compiled pattern, a culture changed later would hide the bug
      const turkish = "[Threading.Thread]::CurrentThread.CurrentCulture = 'tr-TR'\n"
      expect(runRemoteLocally(home, turkish + script('PC1-main', `node ${writeNode('lowercase.js', code)}`)).status).toBe(0)
      const out = fs.readFileSync(path.join(home, 'runthere-log', 'output', records().at(-1).output), 'utf8').replace(/\r/g, '')
      expect(out).not.toMatch(/TAIL|FAKEKEYI/)
      const end = ['-----end private', 'key-----'].join(' ')
      expect(out).toContain(`initial :\n***${end}\nmid :\n`)
      expect(out).toContain(`***\n***${end}\nlast :`)
    }, PARALLEL_RUN_TIMEOUT_MS)

    it('the command line on the screen keeps non-ASCII letters intact', () => {
      const run = runRemoteLocally(home, script('PC1-main', 'rem \u0130\u011f\u00fc\u015f\u00f6\u00e7 \u0131'))
      expect(run.stdout).toContain('> rem \u0130\u011f\u00fc\u015f\u00f6\u00e7 \u0131  [run')
    })

    it('--stdin: the content reaches the command; no git object and no file is left on either side, the working tree does not count as changed', () => {
      const cli = setUp()
      sh(repo, ['add', '-A'])
      sh(repo, ['commit', '-q', '-m', 'settings'])
      const text = 'hidden list \u015f\nb.ts\n'
      const reader = writeNode('read.js', "console.log('INPUT ' + JSON.stringify(require('fs').readFileSync(0, 'utf8')))")
      const run = cli(['--stdin', 'node', reader], {}, text)
      expect(run.status).toBe(0)
      expect(run.stdout).toContain(`INPUT ${JSON.stringify(text)}`)
      const blob = sh(repo, ['hash-object', '--stdin'], text)
      for (const dir of [repo, path.join(home, 'project')]) {
        expect(spawnSync('git', ['cat-file', '-e', blob], { cwd: dir, env: CLEAN_ENV }).status).not.toBe(0)
      }
      const inputs = (dir: string) => fs.readdirSync(dir).filter((f) => /stdin|run-input/.test(f))
      expect(inputs(slotDir(home, 1, 'PC1'))).toEqual([])
      expect(inputs(repo)).toEqual([])
      expect(records().at(-1)).toMatchObject({ workingTree: false, command: expect.stringContaining(runthere.INPUT_FILE) })
      expect(cli(['--stdin', 'node', reader], {}, '').stdout).toContain('INPUT ""')
    }, PARALLEL_RUN_TIMEOUT_MS)

    it('if the started marker is lost on the way, the run is not repeated locally (122); if it never started, it runs locally once', () => {
      const cli = setUp()
      const counter = path.join(tmp, 'counter.txt')
      const job = writeNode('count.js', `require('fs').appendFileSync(${JSON.stringify(counter)}, 'x')`)
      const count = () => (fs.existsSync(counter) ? fs.readFileSync(counter, 'utf8').length : 0)
      const lost = cli(['--route', 'node', job], { FAKE_MODE: 'lost' })
      expect([count(), lost.status]).toEqual([1, runthere.UNKNOWN_EXIT_CODE])
      expect(lost.stderr).toContain('RESULT UNKNOWN')
      const never = cli(['--route', 'node', job], { FAKE_MODE: 'unreached' })
      expect([count(), never.status]).toEqual([2, 0])
      expect(never.stderr).toContain('the command runs on this computer instead')
      // the withdrawn script does not stay on the remote machine
      expect(fs.readdirSync(home).filter((f) => f.endsWith('.ps1'))).toEqual([])
      // if the withdrawal could not connect either, nothing proves that the run did not start: it does not run locally
      const unproven = cli(['--route', 'node', job], { FAKE_MODE: 'dead' })
      expect([count(), unproven.status]).toEqual([2, runthere.UNKNOWN_EXIT_CODE])
      // ssh does not wait forever when the connection dies
      expect(fs.readFileSync(path.join(tmp, 'ssh.log'), 'utf8')).toContain('ServerAliveInterval=20 -o ServerAliveCountMax=6')
    }, PARALLEL_RUN_TIMEOUT_MS)

    it('the code of a killed ssh is not taken for the result: 122 if the run ran, 125 and the reason if it did not', () => {
      const cli = setUp()
      const counter = path.join(tmp, 'counter.txt')
      const job = writeNode('count.js', `require('fs').appendFileSync(${JSON.stringify(counter)}, 'x')`)
      const count = () => (fs.existsSync(counter) ? fs.readFileSync(counter, 'utf8').length : 0)
      const killed = cli(['node', job], { FAKE_MODE: 'killed' })
      expect([count(), killed.status]).toEqual([1, runthere.UNKNOWN_EXIT_CODE])
      expect(killed.stderr).toContain('RESULT UNKNOWN')
      const early = cli(['node', job], { FAKE_MODE: 'killed-early' })
      expect([count(), early.status]).toEqual([1, runthere.INFRA_EXIT_CODE])
      expect(early.stderr).toContain("the run did not start on the remote machine")
      expect(fs.readdirSync(home).filter((f) => f.endsWith('.ps1'))).toEqual([])
    }, PARALLEL_RUN_TIMEOUT_MS)

    it('Ctrl+C that withdraws the job script before ssh dies counts as cancelled (130), not as the code of the script that could not run', () => {
      const cli = setUp()
      const ran = path.join(tmp, 'ran.txt')
      const job = writeNode('run.js', `require('fs').writeFileSync(${JSON.stringify(ran)}, '')`)
      // As if the key was pressed before ssh joined the console: the tool gets the signal, ssh does not
      const hook = writeNode('key.cjs', `const cp = require('child_process'), start = cp.spawn
if (/runthere[.]cjs$/.test(process.argv[1] || '')) cp.spawn = (...args) => {
  if (args[0] === 'ssh' && args[1].at(-1).includes('RUNTHERE-STARTED')) setTimeout(() => process.emit('SIGINT', 'SIGINT'), 50)
  return start(...args)
}`)
      const run = cli(['node', job], { FAKE_MODE: 'withdrawn', NODE_OPTIONS: `--require ${JSON.stringify(hook)}` })
      expect([fs.existsSync(ran), run.status]).toEqual([false, runthere.CANCEL_EXIT_CODE])
      expect(run.stderr).toContain('run withdrawn before it started')
    }, PARALLEL_RUN_TIMEOUT_MS)

    it('git does not join the console of the user: if it does, Windows now and then does not deliver a Ctrl+C that is pressed while git starts', () => {
      const cli = setUp()
      const seen = path.join(tmp, 'git.txt')
      const hook = writeNode('watch.cjs', `const cp = require('child_process'), run = cp.execFileSync
cp.execFileSync = (...args) => {
  if (args[0] === 'git') require('fs').appendFileSync(${JSON.stringify(seen)}, args[2].windowsHide ? 'hidden ' : 'open ')
  return run(...args)
}`)
      expect(cli(['--dry-run', 'node', '-v'], { NODE_OPTIONS: `--require ${JSON.stringify(hook)}` }).status).toBe(0)
      expect(Array.from(new Set(fs.readFileSync(seen, 'utf8').trim().split(' ')))).toEqual(['hidden'])
    }, PARALLEL_RUN_TIMEOUT_MS)

    it('when the runner of the script and the one withdrawing it race, the run either happens or is withdrawn, never both', () => {
      const ROUNDS = 400
      const at = (name: string) => path.join(home, name)
      fs.writeFileSync(at('withdraw.ps1'), `param($file)\n${runthere.withdrawCommand('FILE_PATH').replace("'FILE_PATH'", '$file')}`)
      // Both threads are released at the same moment in every round; the withdrawing one starts with small offsets
      const race = `$gate = New-Object Threading.Barrier 2
$side = { param($gate, $dir, $rounds, $job) Set-Location $dir
  for ($i = 0; $i -lt $rounds; $i++) {
    $file = "job$i.ps1"
    if ($job) { [IO.File]::WriteAllText("$dir\\$file", $env:FAKE_SCRIPT) }
    [void]$gate.SignalAndWait(20000)
    if ($job) { try { & ".\\$file" } catch { $null = $_ } }
    else { [Threading.Thread]::SpinWait(($i % 40) * 2000); try { & "$dir\\withdraw.ps1" $file } catch { $null = $_ } }
    [void]$gate.SignalAndWait(20000)
  } }
$runs = foreach ($job in $true, $false) { $p = [powershell]::Create().AddScript($side).AddArgument($gate).AddArgument('${home}').AddArgument(${ROUNDS}).AddArgument($job); @{ P = $p; H = $p.BeginInvoke() } }
$out = $runs | ForEach-Object { $_.P.EndInvoke($_.H) }
$ran = @($out | Where-Object { $_ -eq 'RAN' }).Count; $back = @($out | Where-Object { $_ -eq 'WITHDRAWN' }).Count
[Console]::Out.WriteLine("ran=$ran back=$back")`
      fs.writeFileSync(at('race.ps1'), race)
      const run = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', at('race.ps1')], {
        encoding: 'utf8', env: { ...CLEAN_ENV, USERPROFILE: home, FAKE_SCRIPT: `${runthere.SELF_DELETE_PS}'RAN'` }, timeout: 100_000,
      })
      const [, ran, back] = /ran=(\d+) back=(\d+)/.exec(run.stdout) ?? []
      expect(Number(ran) + Number(back)).toBe(ROUNDS)
      // the race really happened: both sides won at times
      expect(Number(ran)).toBeGreaterThan(0)
      expect(Number(back)).toBeGreaterThan(0)
    }, PARALLEL_RUN_TIMEOUT_MS)

    it('a withdrawn script does not run even if it was already read into memory (125); if a script whose file cannot be deleted runs, it cannot be withdrawn', async () => {
      const file = path.join(home, 'job.ps1')
      const withdraw = () => spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', runthere.withdrawCommand('job.ps1')], { cwd: home, encoding: 'utf8' }).stdout.trim()
      const start = () => spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file], { cwd: home, encoding: 'utf8' })
      const body = `${runthere.SELF_DELETE_PS}[Console]::Out.WriteLine('RAN')`
      fs.writeFileSync(file, body)
      expect(withdraw()).toBe('WITHDRAWN')
      expect(fs.existsSync(file)).toBe(false)
      // as if PowerShell had read the file before it was withdrawn
      fs.writeFileSync(file, body)
      const late = start()
      expect(late).toMatchObject({ status: runthere.INFRA_EXIT_CODE, stdout: '' })
      expect(late.stderr).toContain('script withdrawn, not started')

      for (const left of fs.readdirSync(home)) fs.rmSync(path.join(home, left), { recursive: true })
      fs.writeFileSync(file, body)
      const holder = spawn('powershell', ['-NoProfile', '-Command', `$f = [IO.File]::Open('${file}', 'Open', 'Read', 'Read'); 'held'; Start-Sleep 60`])
      try {
        await new Promise((resolve) => holder.stdout.once('data', resolve))
        expect(start().stdout.trim()).toBe('RAN')
      } finally {
        await new Promise((resolve) => {
          holder.once('close', resolve)
          holder.kill()
        })
      }
      expect(fs.existsSync(file)).toBe(true)
      expect(withdraw()).toBe('')
    }, PARALLEL_RUN_TIMEOUT_MS)

    it('--history --raw reads a log larger than 1 MB', () => {
      const cli = setUp()
      fs.mkdirSync(path.dirname(logFile()), { recursive: true })
      const line = JSON.stringify({ id: '20010106-100000-aa01', event: 'finished', command: 'x'.repeat(180) })
      const count = Math.ceil((3 * 1024 * 1024) / line.length)
      fs.writeFileSync(logFile(), `${line}\n`.repeat(count))
      const run = cli(['--history', '--raw'])
      expect([run.status, run.stderr]).toEqual([0, ''])
      expect(run.stdout.trim().split('\n')).toHaveLength(count)
    }, PARALLEL_RUN_TIMEOUT_MS)

    it('--check: a clear message and 125 if the login shell is cmd; passes with PowerShell', () => {
      const cli = setUp()
      const cmd = cli(['--check'], { FAKE_MODE: 'cmd' })
      expect(cmd.status).toBe(runthere.INFRA_EXIT_CODE)
      expect(cmd.stderr).toMatch(/login shell of the remote machine is not PowerShell \(cmd\).*DefaultShell/)
      const ok = cli(['--check'])
      expect(ok.stderr).toBe('')
      expect(ok.status).toBe(0)
    }, PARALLEL_RUN_TIMEOUT_MS)

    it('slot order: running two branches with different dependencies in turn does not reinstall on every switch', () => {
      const lock = (v: number) => fs.writeFileSync(path.join(repo, 'package-lock.json'), `{"v":${v}}\n`)
      fs.writeFileSync(path.join(repo, '.gitignore'), 'node_modules\n')
      const count = path.join(tmp, 'install.txt')
      const install = `node ${writeNode('install-count.js', `const fs = require('fs'); fs.mkdirSync('node_modules', { recursive: true }); fs.appendFileSync(${JSON.stringify(count)}, 'x')`)}`
      const run = (name: string, v: number) => {
        lock(v)
        expect(runRemoteLocally(home, script(name, 'exit 0', {}, { install: [install] })).status).toBe(0)
      }
      run('PC1-base', 1)
      const before = fs.readFileSync(count, 'utf8').length
      for (let i = 0; i < 2; i += 1) {
        run('PC1-a', 2)
        run('PC1-b', 3)
      }
      expect(fs.readFileSync(count, 'utf8').length - before).toBe(2)
    }, PARALLEL_RUN_TIMEOUT_MS)

    it('if prepare fails before the fetch, no bundle is left on the remote machine', () => {
      fs.mkdirSync(path.join(home, 'project'))
      fs.writeFileSync(path.join(home, 'project', 'foreign.txt'), 'x')
      expect(runRemoteLocally(home, script('PC1-main', 'exit 0'), { codes: [runthere.INFRA_EXIT_CODE] }).status).toBe(runthere.INFRA_EXIT_CODE)
      expect(fs.readdirSync(home).filter((f) => f.endsWith('.bundle'))).toEqual([])
      expect(fs.readFileSync(path.join(home, 'project', 'foreign.txt'), 'utf8')).toBe('x')
    })

    it('log rotation measures the size again under the lock: an old log rotated a moment ago is not overwritten', () => {
      const dir = path.dirname(logFile())
      fs.mkdirSync(dir, { recursive: true })
      fs.writeFileSync(path.join(dir, 'runs.1.jsonl'), 'OLD\n')
      fs.writeFileSync(logFile(), 'new\n')
      // the other run saw the file as full, but the rotation was already done
      const body = script('PC1-main', 'exit 0')
      const at = body.indexOf('$started = Get-Date')
      const run = runRemoteLocally(home, `${body.slice(0, at)}Move-FullLog (Join-Path $logDir 'runs.jsonl')\nexit 0\n`)
      expect([run.status, run.stderr]).toEqual([0, ''])
      expect(fs.readFileSync(path.join(dir, 'runs.1.jsonl'), 'utf8')).toBe('OLD\n')
    })
  })
})
