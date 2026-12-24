import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import * as runthere from '../runthere.cjs'
import { CLEAN_ENV, IS_WINDOWS, PARALLEL_RUN_TIMEOUT_MS, alive, fakeSshWith, holdFile, jobTools, killHungSsh, killProcs, newJobDirs, procsIn, removeJobDirs, runRemoteLocally, runWithCtrlC, scriptProc, senderWith, slotDir, waitFor } from './helpers/runthere-test-helpers'

/** runthere.cjs --collect fixes: file names, an interrupted download, deleting the package. */

/** The test fails here if the fake ssh.exe cannot be compiled. */
const fakeSsh = fakeSshWith((built) => expect(built.stderr).toBe(''))

// The remote shell is Windows PowerShell 5.1: it can run on Windows only (the pure parts are enough on Linux CI).
const describeWindows = IS_WINDOWS ? describe : describe.skip // the PowerShell 5.1 script runs on Windows only; the pure parts run everywhere
describeWindows('runthere.cjs run log (Windows, locally)', () => {
  let tmp: string, home: string, repo: string
  beforeEach(() => { ({ tmp, home, repo } = newJobDirs()) })
  afterEach(() => removeJobDirs(tmp))
  const { script, writeNode } = jobTools(() => ({ home, repo, tmp }))

  describe('small fixes', () => {
    const slot = () => slotDir(home, 1, 'PC1')
    const packages = () => fs.readdirSync(home).filter((f) => f.startsWith('runthere-collect-'))
    const arrived = () => {
      const dir = path.join(tmp, 'sender', 'runthere-results', 'project')
      return fs.existsSync(dir) ? (fs.readdirSync(dir, { recursive: true }) as string[]).filter((f) => fs.statSync(path.join(dir, f)).isFile()).map((f) => f.replace(/\\/g, '/').replace(/^[^/]+\//, '')).sort() : []
    }
    const TOOL = path.resolve('runthere.cjs')
    const setUp = senderWith(() => ({ home, repo, tmp }), fakeSsh)
    const killHung = () => killHungSsh(tmp)

    it('--collect: a device name and a name ending in a dot are skipped and reported, the other files arrive', () => {
      const { cli } = setUp()
      const job = writeNode('report.js', `const fs = require('fs'), path = require('path'); fs.mkdirSync('report/sub', { recursive: true }); fs.writeFileSync('report/a.txt', 'a'); fs.writeFileSync('report/sub/b.txt', 'b')
const raw = (name) => '\\\\\\\\?\\\\' + path.resolve('report') + '\\\\' + name
for (const name of ['aux.txt', 'end.']) fs.writeFileSync(raw(name), 'x'); fs.mkdirSync(raw('nul')); fs.writeFileSync(raw('nul\\\\c.txt'), 'x')`)
      const run = cli(['--collect', 'report', 'node', job])
      expect(run.status).toBe(0)
      expect(arrived()).toEqual(['report/a.txt', 'report/sub/b.txt'])
      expect(run.stderr).toMatch(/"report": 3 entries skipped: name not valid on Windows/)
      expect(packages()).toEqual([])
    }, PARALLEL_RUN_TIMEOUT_MS)

    it('--collect: .git is not collected by its short name (GIT~1) either; a short name works for another folder', () => {
      const { cli } = setUp()
      // short names are read during the run: they stay empty if 8.3 names are disabled on the drive
      const names = path.join(tmp, 'short.txt')
      const job = writeNode('short.js', `const fs = require('fs'), { execFileSync } = require('child_process'); fs.mkdirSync('report/long folder name', { recursive: true }); fs.writeFileSync('report/long folder name/r.txt', 'x')
const short = (p, kind) => execFileSync('powershell', ['-NoProfile', '-Command', "(New-Object -ComObject Scripting.FileSystemObject).Get" + kind + "('" + require('path').resolve(p) + "').ShortName"], { encoding: 'utf8' }).trim()
fs.writeFileSync(${JSON.stringify(names)}, short('.git', 'File') + '|' + short('report/long folder name', 'Folder'))`)
      expect(cli(['node', job]).status).toBe(0)
      const [git, folder] = fs.readFileSync(names, 'utf8').split('|')
      expect(git).toMatch(/^GIT~\d$/)
      const run = cli(['--collect', git ?? '', '--collect', `report/${folder}`, 'node', job])
      expect(run.status).toBe(0)
      expect(run.stderr).toContain(`"${git}" a git folder or inside one`)
      expect(arrived()).toEqual([`report/${folder}/r.txt`])
    }, PARALLEL_RUN_TIMEOUT_MS)

    it("--collect: names NTFS keeps apart arrive separately, two names for the same file arrive once and are reported; a quote and $() in a value stay as they are", () => {
      const { cli } = setUp()
      const odd = "report/it's ’curly $(1) $env"
      const job = writeNode('names.js', `const fs = require('fs'); for (const d of ['\u0131\u015f\u0131k', 'I\u015eIK', '\u015fal', ${JSON.stringify(odd.slice(7))}]) { fs.mkdirSync('report/' + d, { recursive: true }); fs.writeFileSync('report/' + d + '/r.txt', d) }`)
      const run = cli(['--collect', 'report/\u0131\u015f\u0131k', '--collect', 'report/I\u015eIK', '--collect', 'report/\u015fal', '--collect', 'report/\u015eAL', '--collect', odd, 'node', job])
      expect(run.status).toBe(0)
      expect(arrived()).toEqual(['report/I\u015eIK/r.txt', 'report/\u0131\u015f\u0131k/r.txt', 'report/\u015fal/r.txt', `${odd}/r.txt`].sort())
      expect(run.stderr).toContain('"report/\u015eAL" same files as another requested path')
    }, PARALLEL_RUN_TIMEOUT_MS)

    it('--collect: paths requested inside a link that is not collected are listed in the warning too', () => {
      const { cli } = setUp()
      const outside = path.join(tmp, 'outside')
      fs.mkdirSync(outside)
      const run = cli(['--collect', 'report/link', '--collect', 'report/link/a.txt', '--collect', 'report/link/b.txt', 'node', writeNode('link.js', `const fs = require('fs'); fs.mkdirSync('report'); fs.symlinkSync(${JSON.stringify(outside)}, 'report/link', 'junction')`)])
      expect(run.stderr).toMatch(/"report\/link" a link.*requested paths inside it were not collected either: "report\/link\/a\.txt", "report\/link\/b\.txt"/)
    }, PARALLEL_RUN_TIMEOUT_MS)

    it('download: Ctrl+C, no data and an existing target; the package on the remote machine is deleted every time, an existing folder is left alone', () => {
      const { env } = setUp({ collect: ['report'] })
      const job = writeNode('report.js', "const fs = require('fs'); fs.mkdirSync('report', { recursive: true }); fs.writeFileSync('report/r.txt', 'x'); process.exit(4)")
      const hung = path.join(tmp, 'hung.pid')
      const run = runWithCtrlC(tmp, repo, `"${TOOL}" node "${job}"`, hung, { ...env, FAKE_MODE: 'hung' } as unknown as NodeJS.ProcessEnv) // ProcessEnv may require NODE_ENV in some projects
      killHung()
      expect(run.stderr).toContain('could not be downloaded (stopped with Ctrl+C)')
      expect(run.status).toBe(4)
      expect(packages()).toEqual([])
      expect(arrived()).toEqual([])

      const dest = path.join(tmp, 'incoming', 'k1')
      const download = (over: Record<string, string>) => {
        fs.writeFileSync(path.join(home, 'runthere-collect-x.package'), 'x'.repeat(100))
        return spawnSync(process.execPath, ['-e', `require(${JSON.stringify(TOOL)}).downloadResults('runthere-collect-x.package', ${JSON.stringify(dest)}, { paths: ['report'], maxFiles: 9, maxBytes: 999 }, 1000).catch((e) => { console.log(e.message); process.exit(3) })`], { encoding: 'utf8', env: { ...env, ...over } })
      }
      const idle = download({ FAKE_MODE: 'hung' })
      killHung()
      expect([idle.status, idle.stdout.trim()]).toEqual([3, 'no data for 1 s'])
      expect(fs.existsSync(dest)).toBe(false)
      expect(packages()).toEqual([])
      fs.mkdirSync(dest)
      fs.writeFileSync(path.join(dest, 'mine.txt'), 'x')
      expect(download({}).stdout).toContain('EEXIST')
      expect(fs.readdirSync(dest)).toEqual(['mine.txt'])
      expect(packages()).toEqual([])
    }, 2 * PARALLEL_RUN_TIMEOUT_MS)

    it('if another process holds the package, deleting is retried until it lets go', async () => {
      const file = path.join(home, 'runthere-collect-x.package')
      fs.writeFileSync(file, 'x')
      const holder = await holdFile(tmp, file, 'read')
      // The delete command runs unchanged; only every failed try leaves a mark: the file is released only after a try has really
      // failed
      const failed = path.join(tmp, 'failed.txt')
      const watched = `function Remove-Item { Microsoft.PowerShell.Management\\Remove-Item @args; if (Test-Path -LiteralPath '${file}') { [IO.File]::WriteAllText('${failed}', '') } }; `
      const child = spawn('powershell', ['-NoProfile', '-NonInteractive', '-Command', watched + runthere.dropPackageCommand('runthere-collect-x.package')], { env: { ...CLEAN_ENV, USERPROFILE: home }, stdio: 'ignore', windowsHide: true })
      const done = new Promise((resolve) => child.on('close', resolve))
      try {
        expect(await waitFor(() => fs.existsSync(failed))).toBe(true)
        expect(holder.isHolding()).toBe(true)
      } finally {
        holder.release()
      }
      await done
      expect(fs.existsSync(file)).toBe(false)
    }, PARALLEL_RUN_TIMEOUT_MS)

    it('the command finished, the connection was lost before the package was announced: the prepared package is deleted too', async () => {
      const { env } = setUp({ collect: ['report'] })
      const packing = path.join(tmp, 'packing.txt')
      const job = writeNode('report.js', "const fs = require('fs'); fs.mkdirSync('report', { recursive: true }); fs.writeFileSync('report/r.txt', 'x')")
      const child = spawn(process.execPath, [TOOL, 'node', job], { cwd: repo, env: { ...env, FAKE_SSHD: '1', FAKE_NODE: process.execPath, FAKE_PACKING: packing } as unknown as NodeJS.ProcessEnv, stdio: 'ignore' }) // ProcessEnv may require NODE_ENV in some projects
      const done = new Promise((resolve) => child.on('close', resolve))
      for (let i = 0; i < 600 && !fs.existsSync(packing); i += 1) await new Promise((resolve) => setTimeout(resolve, 100))
      const remoteScript = scriptProc(slot())
      killProcs(procsIn(path.join(tmp, 'sshd.pid')))
      expect(await done).toBe(0)
      expect(fs.readFileSync(path.join(tmp, 'ssh.log'), 'utf8')).toMatch(/runthere-collect-[^']+'; for /)
      for (let i = 0; i < 300 && alive(remoteScript); i += 1) await new Promise((resolve) => setTimeout(resolve, 100))
      expect(packages()).toEqual([])
    }, PARALLEL_RUN_TIMEOUT_MS)

    it('if packing exceeds the time limit, no package is left, the reason is reported and the exit code does not change', () => {
      const job = writeNode('report.js', "const fs = require('fs'); fs.mkdirSync('report', { recursive: true }); fs.writeFileSync('report/r.txt', 'x'); process.exit(6)")
      const body = script('PC1-main', `node ${job}`, { computer: 'PC1' }, {}, { collect: { paths: ['report'], package: 'runthere-collect-x.package' }, beat: 't' })
      const run = runRemoteLocally(home, body.replace(/\$resultSeconds = \d+/, '$resultSeconds = 0'))
      expect(run.status).toBe(6)
      expect(run.stderr).toMatch(/RUNTHERE-PACKAGE t \{"error":"packing exceeded/)
      expect(packages()).toEqual([])
    }, PARALLEL_RUN_TIMEOUT_MS)
  })
})
