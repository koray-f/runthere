import fs from 'node:fs'
import path from 'node:path'
import { IS_WINDOWS, PARALLEL_RUN_TIMEOUT_MS, jobTools, newJobDirs, removeJobDirs, runRemoteLocally } from './helpers/runthere-test-helpers'

/**
 * The remote cleanup of runthere.cjs deletes only what the tool created itself: another owner's folder or file in the same place
 * stays.
 */

const DAY_MS = 24 * 60 * 60 * 1000

// The remote shell is Windows PowerShell 5.1: it can only be run on Windows.
const describeWindows = IS_WINDOWS ? describe : describe.skip // test skip allowed: the PowerShell 5.1 script runs only on Windows
describeWindows('runthere.cjs does not delete what it does not own (Windows, locally)', () => {
  let tmp: string, home: string, repo: string
  beforeEach(() => { ({ tmp, home, repo } = newJobDirs()) })
  afterEach(() => removeJobDirs(tmp))
  const { script } = jobTools(() => ({ home, repo, tmp }))
  const job = (meta: Record<string, unknown> = {}) => runRemoteLocally(home, script('PC1-main', 'exit 0', { computer: 'PC1', ...meta }))

  const age = (days: number, ...paths: string[]) => {
    const when = new Date(Date.now() - days * DAY_MS)
    for (const p of paths.filter((x) => fs.existsSync(x))) fs.utimesSync(p, when, when)
  }

  it('leftover sweep: only slot-<name>-<n> command and output files are deleted; other .cmd and .out files that have a lock next to them stay', () => {
    const root = path.join(home, 'project-work')
    fs.mkdirSync(root)
    const put = (name: string) => {
      const file = path.join(root, name)
      fs.writeFileSync(file, 'x')
      age(2, file)
      fs.writeFileSync(path.join(root, `${name.replace(/(\.\d+)?\.(cmd|out)$/, '')}.lock`), '')
    }
    const own = ['slot-PC9-1.cmd', 'slot-PC9-1.out', 'slot-PC9-1.2.out']
    const theirs = ['backup.cmd', 'report.out', 'report.2.out', 'slot-my-notes.cmd', 'slot-PC9-1.old.cmd', 'slot-PC9-1 copy.out', 'old-slot-PC9-1.cmd']
    for (const name of [...own, ...theirs]) put(name)

    expect(job().status).toBe(0)
    expect(fs.readdirSync(root).filter((f) => /\.(cmd|out)$/.test(f)).sort()).toEqual([...theirs].sort())
  }, PARALLEL_RUN_TIMEOUT_MS)

  it('output limit: only .txt files whose names start with a run ID are counted and deleted', () => {
    const dir = path.join(home, 'runthere-log', 'output')
    fs.mkdirSync(dir, { recursive: true })
    for (let i = 0; i < 505; i += 1) fs.writeFileSync(path.join(dir, `20000101-000000-${String(i).padStart(4, '0')}-old.txt`), 'x\n')
    const theirs = ['(old) dump.txt', '0000-notes.txt', '2000-summary.txt', 'zz-list.txt', '20000101-000000-0000-PC1-main - Copy.txt']
    for (const name of theirs) fs.writeFileSync(path.join(dir, name), 'belongs to the user')

    expect(job({ id: '20010106-100000-ee01' }).status).toBe(0)
    const left = fs.readdirSync(dir)
    expect(left.filter((f) => theirs.includes(f)).sort()).toEqual([...theirs].sort())
    expect(left.filter((f) => !theirs.includes(f))).toHaveLength(500)
    expect(left).toContain('20010106-100000-ee01-PC1-main.txt')
  }, PARALLEL_RUN_TIMEOUT_MS)
})
