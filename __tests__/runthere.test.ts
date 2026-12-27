import { execFileSync, spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import * as runthere from '../runthere.cjs'
import { CLEAN_ENV, IS_WINDOWS, SHA, fakeSshWith, newRepo, runRemoteLocally, sh } from './helpers/runthere-test-helpers'

/**
 * runthere.cjs: runs heavy work on a stronger computer in the network. The pure parts (arguments, settings, remote script) run
 * everywhere; the remote PowerShell script really runs locally on Windows (temporary USERPROFILE, no ssh): first setup, link, exit
 * code.
 * The heavy tests that run the real script are in separate files (runthere-<topic>.test.ts), so jest can spread them over its
 * workers.
 */

/** The test fails here if the fake ssh.exe cannot be compiled. */
const fakeSsh = fakeSshWith((built) => expect(built.stderr).toBe(''))

/** The gate is off by default; the gate tests name the computers in the settings file. */
const GATE_LISTS = { remoteOnlyComputers: ['DEV-PC', 'OFFICE-PC'], strictComputers: ['DEV-PC', 'OFFICE-PC'] }
const GATE_SETTINGS = JSON.stringify({ runthere: GATE_LISTS })

describe('runthere.cjs pure parts', () => {
  it('options come before the command; command arguments stay as they are', () => {
    expect(runthere.parseArgs(['--name', 'sample', 'npx', 'jest', '--runInBand'])).toMatchObject({ name: 'sample', command: ['npx', 'jest', '--runInBand'] })
    expect(runthere.parseArgs(['--', '--name', 'x']).command).toEqual(['--name', 'x'])
    expect(runthere.parseArgs(['--check'])).toMatchObject({ check: true, command: [] })
    expect(() => runthere.parseArgs([])).toThrow('No command given')
    expect(() => runthere.parseArgs(['--unknown-option', 'x'])).toThrow('Unknown option')
    expect(() => runthere.parseArgs(['--name', '///', 'x'])).toThrow('--name')
  })

  it('--sequence: each argument is one command line; an empty command, --stdin and --route do not combine with it; --raw needs the history', () => {
    expect(runthere.parseArgs(['--name', 'k', '--sequence', ' npx tsc --noEmit ', 'npx vitest run'])).toMatchObject({
      sequence: true, name: 'k', command: ['npx tsc --noEmit', 'npx vitest run'],
    })
    expect(() => runthere.parseArgs(['--sequence'])).toThrow('at least one command')
    expect(() => runthere.parseArgs(['--sequence', 'npx tsc', ' '])).toThrow('at least one command')
    expect(() => runthere.parseArgs(['--stdin', '--sequence', 'npx tsc'])).toThrow('--stdin')
    expect(() => runthere.parseArgs(['--route', '--sequence', 'npx tsc'])).toThrow('--route')
    expect(runthere.parseArgs(['--history', '--raw'])).toMatchObject({ history: true, raw: true })
    expect(runthere.parseArgs(['--raw'])).toMatchObject({ history: true })
  })

  it.each([
    ['--check --route node x.js', '--check', '--route'],
    ['--link-deps --route node x.js', '--link-deps', '--route'],
    ['--check --link-deps', '--check', '--link-deps'],
    ['--history --route npm t', '--history', '--route'],
    ['--history --show-output x', '--history', '--show-output'],
    ['--show-output x --raw', '--show-output', '--raw'],
    ['--check --limit 5', '--check', '--limit'],
    ['--check --history', '--check', '--history'],
    ['--hook --check', '--hook', '--check'],
    ['--check --sequence a', '--check', '--sequence'],
    ['--route --dry-run --check', '--check', '--dry-run'],
    ['--doctor --check', '--doctor', '--check'],
    ['--doctor --route node x.js', '--doctor', '--route'],
    ['--doctor --dry-run', '--doctor', '--dry-run'],
    ['--doctor --limit 3', '--doctor', '--limit'],
    ['--doctor --sequence a', '--doctor', '--sequence'],
    ['--setup --check', '--check', '--setup'],
    ['--setup a@b --doctor', '--doctor', '--setup'],
    ['--setup --route', '--route', '--setup'],
    ['--setup --route --dry-run', '--route', '--setup'],
    ['--setup --sequence a@b', '--setup', '--sequence'],
  ])('modes that exclude each other are a usage error: %s', (line, one, two) => {
    const parse = () => runthere.parseArgs(line.split(' '))
    expect(parse).toThrow(one)
    expect(parse).toThrow(two)
    expect(parse).toThrow(/^.*cannot be combined$/)
  })

  it.each(['--check npm test', '--history npm t', '--hook npm t', '--link-deps npm t', '--show-output x npm t', '--raw npm t', '--check -- npm t', '--doctor npm t', '--doctor -- npm t', '--setup a@b npm t', '--setup -- npm t'])('a command next to a mode that takes none is a usage error: %s', (line) => {
    expect(() => runthere.parseArgs(line.split(' '))).toThrow(`${line.split(' ')[0]} takes no command`)
  })

  it('valid combinations parse as they are: the pre-push, API bridge, measurement and hook forms', () => {
    const parse = (line: string) => runthere.parseArgs(line.split(' '))
    expect(parse('--route --dry-run')).toMatchObject({ route: true, preview: true, command: [] })
    expect(parse('--route --dry-run npm t')).toMatchObject({ route: true, preview: true, command: ['npm', 't'] })
    expect(parse('--sequence --dry-run a')).toMatchObject({ sequence: true, preview: true, command: ['a'] })
    expect(parse('--history --raw')).toMatchObject({ history: true, raw: true })
    expect(parse('--route --source pre-push --stdin node x.cjs a.ts')).toMatchObject({ route: true, source: 'pre-push', input: true, command: ['node', 'x.cjs', 'a.ts'] })
    expect(parse('--route --source bridge npx tsc')).toMatchObject({ route: true, source: 'bridge', command: ['npx', 'tsc'] })
    expect(parse('--hook')).toMatchObject({ hook: true })
    expect(parse('--doctor')).toMatchObject({ audit: true, command: [] })
    expect(parse('--check --timeout 5 --grace 1 --name k --stdin')).toMatchObject({ check: true, minutes: 5, grace: 1, name: 'k', input: true })
    // an argument of the command itself is not an option of the tool
    expect(parse('--route -- npm t --check')).toMatchObject({ route: true, check: false, command: ['npm', 't', '--check'] })
    expect(parse('npm t --history')).toMatchObject({ history: false, command: ['npm', 't', '--history'] })
  })

  it('--help prints the help with other options too (0); the temporary script of --check is mentioned in it', () => {
    const run = spawnSync(process.execPath, [path.resolve('runthere.cjs'), '--check', '--route', '--help'], { encoding: 'utf8', env: CLEAN_ENV })
    expect(run.status).toBe(0)
    expect(run.stdout).toMatch(/--check .*uploads a temporary script that deletes itself/)
  })

  it('time limit and grace period come from the option or the settings; a value out of range is an error', () => {
    expect(runthere.parseArgs(['--timeout', '240', '--grace', '0', 'npx', 'tsc'])).toMatchObject({ minutes: 240, grace: 0, command: ['npx', 'tsc'] })
    for (const args of [['--timeout', '0'], ['--timeout', '2881'], ['--timeout', '1.5'], ['--grace', '-1'], ['--grace', 'x']]) expect(() => runthere.parseArgs([...args, 'x'])).toThrow(args[0])
    expect(runthere.normalizeConfig({})).toMatchObject({ timeoutMinutes: 180, disconnectGraceSeconds: 300 })
    expect(runthere.normalizeConfig({ disconnectGraceSeconds: 0 }).disconnectGraceSeconds).toBe(0)
    expect(() => runthere.normalizeConfig({ timeoutMinutes: 0 })).toThrow('timeoutMinutes')
    expect(() => runthere.normalizeConfig({ disconnectGraceSeconds: '5' })).toThrow('disconnectGraceSeconds')
    expect(runthere.normalizeConfig({}).prepareTimeoutMinutes).toBe(30)
    expect(() => runthere.normalizeConfig({ prepareTimeoutMinutes: 0 })).toThrow('prepareTimeoutMinutes')
    const text = runthere.buildRemoteScript({ folder: 'p', name: 'n', sha: SHA, bundleFile: null, command: 'x', config: runthere.normalizeConfig({ timeoutMinutes: 2, disconnectGraceSeconds: 7 }) })
    expect(text).toContain('$limitSeconds = 120')
    expect(text).toContain('$graceSeconds = 7')
  })

  it('sequence remote script: each command has its own record (id, output file, group + order); a single command has no group', () => {
    const config = runthere.normalizeConfig({})
    const many = runthere.buildRemoteScript({ folder: 'p', name: 'n', sha: SHA, bundleFile: null, commands: ['npx tsc --noEmit', 'npx vitest run'], config, meta: { id: 'k1' } })
    const groups = Array.from(many.matchAll(/"group":"k1","order":(\d)/g), (m) => m[1])
    expect(groups).toEqual(['1', '2'])
    expect(many).toContain("Command = 'npx tsc --noEmit'; RunId = 'k1'")
    expect(many).toContain("Command = 'npx vitest run'; RunId = '20")
    const one = runthere.buildRemoteScript({ folder: 'p', name: 'n', sha: SHA, bundleFile: null, command: 'npx tsc --noEmit', config, meta: { id: 'k2' } })
    expect(one).not.toContain('"group"')
    expect(one).toContain('Copy-TypeCache $work')
  })

  it('the branch name becomes a folder name, the command becomes a cmd line', () => {
    expect(runthere.sanitizeName('branch/remote-run-1')).toBe('branch-remote-run-1')
    expect(runthere.sanitizeName('.hidden/')).toBe('hidden')
    expect(runthere.commandLine(['npx', 'jest', 'a b.test.ts', 'x"y'])).toBe('npx jest "a b.test.ts" "x""y"')
  })

  it('shell line, .exe spelling and readable form are separate; an argument that cannot be sent is a clear error', () => {
    expect(runthere.commandLine(['npx', 'a"&b', '%PATH%', 'C:\\a b\\'])).toBe('npx "a""&b" %%PATH%% "C:\\a b\\\\"')
    expect(runthere.displayLine(['npx', 'a"&b', '%PATH%'])).toBe('npx "a\\"&b" %PATH%')
    expect(runthere.argvJob(['npx', 'jest', 'a b'])).toEqual({ line: 'npx jest "a b"', native: null, shown: 'npx jest "a b"' })
    expect(runthere.argvJob(['git', 'log', '"%h" x'], ' < g').native).toEqual({ program: 'git', args: 'log ^"\\^"%%h\\^" x^" < g' })
    expect(() => runthere.assertTransportable(['node', '-e', 'a\n& calc'])).toThrow('line break')
    expect(() => runthere.assertTransportable(['node', '-e', 'a\tb'])).not.toThrow()
  })

  it('the work copy name carries the sending computer: two computers with the same branch name do not overwrite each other', () => {
    expect(runthere.workName('DEV-PC', 'branch-x')).toBe('DEV-PC-branch-x')
    expect(runthere.workName('OFFICE-PC', 'branch-x')).toBe('OFFICE-PC-branch-x')
    // two long branches over the limit with the same prefix still differ, the name limit is kept
    const longA = runthere.workName('DEV-PC', `release-${'a'.repeat(60)}-1`)
    const longB = runthere.workName('DEV-PC', `release-${'a'.repeat(60)}-2`)
    expect(longA).not.toBe(longB)
    expect(longA.length).toBeLessThanOrEqual(60)
    expect(longA.startsWith('DEV-PC-release-')).toBe(true)
  })

  it('two long branches get different copy names; short names keep their form', () => {
    const long = `release/${'a'.repeat(60)}`
    const [one, two] = ['-1', '-2'].map((end) => runthere.copyName('PC1', undefined, long + end))
    expect(one).not.toBe(two)
    for (const name of [one, two]) expect(name.length).toBeLessThanOrEqual(60)
    expect(runthere.copyName('PC1', undefined, 'branch/x-1')).toBe('PC1-branch-x-1')
    expect(runthere.copyName('PC1', 'sample', 'branch/x-1')).toBe('PC1-sample')
    expect(runthere.copyName('PC1', undefined, 'HEAD')).toBe('PC1-detached')
    expect(runthere.copyName('PC1', undefined, '\u011f')).toBe('PC1-detached')
    // the cleaned branch is within 60 characters but goes over with the computer name: the name is shortened and digested
    expect(runthere.copyName('DEV-PC', undefined, `branch/${'b'.repeat(50)}`)).toBe('DEV-PC-branch-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb-1472f6c4')
  })

  it.each(['v1..2', 'x.lock', 'a/..b..c', 'x.lock/'])('a --name that git does not accept is rejected up front: %s', (name) => {
    expect(() => runthere.parseArgs(['--name', name, 'npm', 't'])).toThrow('--name')
    expect(() => runthere.parseArgs(['--route', '--name', name, 'npm', 't'])).toThrow('--name')
  })

  it('a name built from a branch name is always a valid ref', () => {
    const branches = ['x.lock-', 'a.-/..-b', 'x.lock.lock-', 'x..lock-', 'a...b', 'x.LOCK', 'v1.2', `${'a'.repeat(70)}.lock-`, '\u011f/\u00fc']
    // on failure git returns 1 and sh throws
    for (const branch of branches) expect(() => sh(process.cwd(), ['check-ref-format', `${runthere.SNAPSHOT_REF_PREFIX}${runthere.copyName('PC1', undefined, branch)}`])).not.toThrow()
    expect(runthere.copyName('PC1', undefined, 'x.lock-')).toBe('PC1-x-lock')
    expect(runthere.copyName('PC1', undefined, 'v1.2')).toBe('PC1-v1.2')
    expect(runthere.copyName('PC1', undefined, 'x.LOCK')).toBe('PC1-x.LOCK')
  })

  it('the remote folder name is the last part of the origin address', () => {
    expect(runthere.repoNameFromRemote('https://github.com/owner/webshop.git')).toBe('webshop')
    expect(runthere.repoNameFromRemote('git@github.com:owner/webapp.git')).toBe('webapp')
    expect(runthere.repoNameFromRemote('https://example.com/a/b/')).toBe('b')
    expect(runthere.repoNameFromRemote('')).toBe('')
  })

  it('settings are merged with the defaults; a typo and a dangerous path are errors', () => {
    expect(runthere.normalizeConfig(undefined)).toEqual(runthere.DEFAULT_CONFIG)
    const webapp = runthere.normalizeConfig({ remoteFolder: 'webapp', env: { DATABASE_URL: 'file:./dev.db' }, dependencyFiles: ['package-lock.json', 'prisma/schema.prisma'] })
    expect(webapp.install).toEqual(runthere.DEFAULT_CONFIG.install)
    expect(webapp.env.DATABASE_URL).toBe('file:./dev.db')
    expect(runthere.normalizeConfig({ install: [] }).install).toEqual([])
    expect(() => runthere.normalizeConfig({ instal: [] })).toThrow('unknown field in "runthere": instal')
    expect(() => runthere.normalizeConfig({ install: 'npm ci' })).toThrow('runthere.install')
    expect(() => runthere.normalizeConfig({ dependencyFiles: ['../outside.json'] })).toThrow('runthere.dependencyFiles')
    expect(() => runthere.normalizeConfig({ remoteFolder: 'a b' })).toThrow('runthere.remoteFolder')
    expect(() => runthere.normalizeConfig({ env: { 'A-B': 'x' } })).toThrow('runthere.env')
    expect(() => runthere.normalizeConfig({ memoryMb: 0 })).toThrow('runthere.memoryMb')
  })

  it('settings are read from the first runthere.json with a "runthere" key, from the repository root upwards', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'runthere-config-'))
    try {
      const repo = path.join(tmp, 'outer', 'repo')
      fs.mkdirSync(repo, { recursive: true })
      fs.writeFileSync(path.join(repo, 'runthere.json'), '{"project":"X"}')
      fs.writeFileSync(path.join(tmp, 'outer', 'runthere.json'), '{"runthere":{"remoteFolder":"x"}}')
      expect(runthere.findConfigSection(repo).section).toEqual({ remoteFolder: 'x' })
      fs.writeFileSync(path.join(repo, 'runthere.json'), '{"runthere":{"remoteFolder":"y"}}')
      expect(runthere.findConfigSection(repo).section).toEqual({ remoteFolder: 'y' })
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('the remote script carries the project folder, the install/prepare commands and the environment; quotes are escaped', () => {
    const config = runthere.normalizeConfig({ prepare: ['node scripts/prepare.mjs'], env: { DATABASE_URL: 'file:./dev.db' } })
    const script = runthere.buildRemoteScript({ folder: 'webshop', name: 'branch-x', sha: SHA, bundleFile: null, command: "echo it's", config })
    expect(script).toContain("$base = Join-Path $env:USERPROFILE 'webshop'")
    expect(script).toContain("$workRoot = Join-Path $env:USERPROFILE 'webshop-work'")
    expect(script).toContain("$installCommands = @('npm ci --no-audit --no-fund --loglevel=error')")
    expect(script).toContain("$prepareCommands = @('node scripts/prepare.mjs')")
    expect(script).toContain("'NODE_OPTIONS' = '--max-old-space-size=8192'; 'DATABASE_URL' = 'file:./dev.db'")
    expect(script).toContain("Command = 'echo it''s'")
    expect(script).toContain('$bundleFile = $null')
    // the packages of the main copy are only unlinked, their content is never deleted
    expect(script).toContain('if ($isLink) { cmd /d /c "rmdir ""$nm""" }')
    const custom = runthere.normalizeConfig({ env: { NODE_OPTIONS: '--max-old-space-size=1024' } })
    expect(runthere.buildRemoteScript({ folder: 'p', name: 'n', sha: SHA, bundleFile: 'b.bundle', command: 'x', config: custom }))
      .toContain("'NODE_OPTIONS' = '--max-old-space-size=1024'")
  })

  it('the remote machine fetches origin over https: the GitHub ssh form is converted, a secret in the address is dropped, other forms stay with the bundle', () => {
    expect(runthere.originFetchUrl('https://github.com/owner/webshop.git')).toBe('https://github.com/owner/webshop.git')
    expect(runthere.originFetchUrl('git@github.com:owner/webapp.git')).toBe('https://github.com/owner/webapp.git')
    expect(runthere.originFetchUrl('ssh://git@github.com/owner/webapp')).toBe('https://github.com/owner/webapp.git')
    expect(runthere.originFetchUrl('https://x-access-token:hidden@github.com/owner/a.git')).toBe('https://github.com/owner/a.git')
    expect(runthere.originFetchUrl('C:/repos/a')).toBeNull()
    expect(runthere.originFetchUrl('https://github.com/a/b" & calc')).toBeNull()
    expect(runthere.originFetchUrl('')).toBeNull()
    expect(runthere.normalizeConfig({ fetchOrigin: false }).fetchOrigin).toBe(false)
    expect(() => runthere.normalizeConfig({ fetchOrigin: 'yes' })).toThrow('runthere.fetchOrigin')
  })

  it('the known-commits script fetches only when an address is given; the output separates the fetch result and the commits', () => {
    expect(runthere.buildKnownRefsScript('p')).not.toContain('fetch')
    const withUrl = runthere.buildKnownRefsScript('p', 'https://github.com/a/b.git')
    expect(withUrl).toContain('fetch -q --no-tags --prune "https://github.com/a/b.git" +refs/heads/*:refs/remotes/origin/*')
    expect(withUrl).toContain("$env:GIT_TERMINAL_PROMPT = '0'")
    expect(runthere.buildCheckScript('p', 'https://github.com/a/b.git')).toContain('ls-remote --heads')
    expect(runthere.parseKnownRefs(`FETCH ok\r\n${SHA}\r\n${SHA}\r\n`)).toEqual({ noBase: false, foreign: false, fetch: 'ok', fetchError: '', candidates: [SHA] })
    expect(runthere.parseKnownRefs(`FETCH fail: fatal: could not read Username\n${SHA}`))
      .toMatchObject({ fetch: 'fail', fetchError: 'fatal: could not read Username', candidates: [SHA] })
    expect(runthere.parseKnownRefs('NO_BASE')).toMatchObject({ noBase: true, fetch: 'off', candidates: [] })
  })

  it('a subfolder cannot leave the copy; the --stdin path points to the root', () => {
    expect(runthere.remoteSubDir('')).toBe('')
    expect(runthere.remoteSubDir('package/a/')).toBe('package\\a')
    expect(runthere.remoteSubDir('app/[id] \u015f/')).toBe('app\\[id] \u015f')
    for (const bad of ['../x', 'a/../../x', 'C:/x', '/x', '\\\\pc\\x', 'a\nb', 'a"b', 'a//b']) expect(() => runthere.remoteSubDir(bad)).toThrow('subfolder')
    expect(runthere.inputPathFrom('')).toBe(runthere.INPUT_FILE)
    expect(runthere.inputPathFrom('package\\a')).toBe(`..\\..\\${runthere.INPUT_FILE}`)
    expect(() => runthere.assertLineFits('\u015f'.repeat(4001))).toThrow('8002 bytes')
  })
})

describe('runthere.cjs heavy work gate (PreToolUse)', () => {
  const RUNTHERE = path.join(process.cwd(), '.', 'runthere.cjs')
  const SCRIPTS = {
    test: 'npm run test:unit',
    'test:unit': 'jest --runInBand',
    build: 'next build',
    'test:e2e': 'npm run build && playwright test',
    lint: 'eslint src __tests__ --max-warnings=0',
    'lint:unused': 'knip',
    dev: 'next dev',
  }
  const reasonOf = (command: string, patterns: RegExp[] = []) =>
    runthere.splitCommand(command).map((words: string[]) => runthere.heavyReason(words, { scripts: SCRIPTS, patterns })).find(Boolean) || null

  it.each([
    ['npx jest', 'jest full suite'],
    ['npx jest --runInBand __tests__/.', 'with a folder or pattern'],
    ['npx jest a.test.ts b.test.ts c.test.ts', '3 test files'],
    ['npx jest --findRelatedTests src/a.ts', '--findRelatedTests'],
    ['npx tsc --noEmit', 'tsc'],
    ['cd src && npx tsc --noEmit 2>&1 | tail -5', 'tsc'],
    ['& npx.cmd tsc --noEmit', 'tsc'],
    ['node node_modules/jest/bin/jest.js', 'jest full suite'],
    ['npm test', 'npm test → npm run test:unit → jest full suite'],
    ['npm run lint', 'eslint with a folder'],
    ['npm run lint:unused', 'knip'],
    ['npm run test:e2e', 'next build'],
    ['npx eslint .', 'eslint with a folder'],
    ['npx next build', 'next build'],
    ['npx playwright test', 'playwright test'],
    ['npx vitest run', 'vitest full suite'],
    // a heredoc body is dropped, but the real call after its end is caught; a heredoc that feeds a shell is a command
    ["cat > x.txt <<'EOF'\nhello\nEOF\nnpx tsc --noEmit", 'tsc'],
    ["bash <<'EOF'\nnpx tsc --noEmit\nEOF", 'tsc'],
    ["git commit -m @'\nmessage\n'@; npx tsc --noEmit", 'tsc'],
    ['(cd src && npx tsc --noEmit)', 'tsc'],
    // a command given to a shell as text and a <<EOF inside quotes cannot bypass the gate
    ['bash -c "npx tsc --noEmit"', 'tsc'],
    ["CI=1 bash -lc 'cd src && npx jest'", 'jest full suite'],
    ['cmd //c npx tsc --noEmit', 'tsc'],
    ['powershell -NoProfile -Command "npx tsc --noEmit"', 'tsc'],
    ['bash -c "bash -c \'npx tsc\'"', 'tsc'],
    ['(npx tsc --noEmit)', 'tsc'],
    ['echo "<<EOF"\nnpx tsc --noEmit', 'tsc'],
    ["echo 'two\nline <<EOF'\nnpx tsc --noEmit", 'tsc'],
  ])('heavy: %s', (command, reason) => {
    expect(reasonOf(command)).toContain(reason)
  })

  it.each([
    'npx jest --runInBand __tests__/a.test.ts',
    'npx jest a.test.ts b.test.ts > out.txt',
    'npm run test:unit -- __tests__/x.test.ts',
    '$env:X="1"; npx jest a.test.ts 2>&1 | Select-Object -Last 40',
    'npx eslint src/a.ts src/b.tsx --fix',
    'npx tsc --version',
    'npm run dev',
    'git status',
    'node runthere.cjs npx jest',
    'node tools/runthere.cjs npm run lint',
    // false alarm: the text of a script written to a file is not a command
    "cat > x.cjs <<'EOF'\nconst heavy = /tsc --noEmit/.test(cmd)\nif (/tsc --noEmit/.test(c)) run('npx jest')\nnpx jest\nEOF\nnode x.cjs",
    "cat <<-EOF > y.sh\n\tnpx tsc --noEmit\n\tEOF",
    "git commit -m @'\nnpx tsc --noEmit and 'quote'\n'@",
    "Set-Content x.txt -Value @\"\nnpm run lint\n\"@",
    "echo $((1<<2)); cat <<< 'npx tsc --noEmit'",
    '(/tsc --noEmit/.test(c))',
    'bash -c "git status"',
    'node runthere.cjs bash -c "npx jest"',
    'echo "npx tsc"',
    // $(…) inside double quotes is a command again: the body is a real heredoc, data
    `git commit -m "$(cat <<'EOF'\nnpx tsc --noEmit don't\nEOF\n)"`,
  ])('stays local: %s', (command) => {
    expect(reasonOf(command)).toBeNull()
  })

  it('the project pattern "heavyPatterns" marks an extra command as heavy; setting lists and the pattern are validated', () => {
    expect(reasonOf('python train.py --epochs 50', [/train\.py/i])).toContain('"heavyPatterns"')
    expect(runthere.normalizeConfig({ remoteOnlyComputers: [] }).remoteOnlyComputers).toEqual([])
    expect(() => runthere.normalizeConfig({ remoteOnlyComputers: 'DESKTOP-X' })).toThrow('runthere.remoteOnlyComputers')
    expect(() => runthere.normalizeConfig({ heavyPatterns: ['(unclosed'] })).toThrow('invalid pattern')
  })

  describe('decision', () => {
    let tmp: string
    beforeEach(() => {
      tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'runthere-gate-'))
      fs.writeFileSync(path.join(tmp, 'runthere.json'), GATE_SETTINGS)
      fs.writeFileSync(path.join(tmp, 'package.json'), JSON.stringify({ scripts: SCRIPTS }))
    })
    afterEach(() => {
      fs.rmSync(tmp, { recursive: true, force: true })
    })
    const input = (command: string, toolName = 'Bash') => ({ toolName, command, cwd: tmp })
    const deps = (computer: string, reachable: boolean) => ({ computer, host: 'runthere', reachable: () => reachable, tool: 'runthere.cjs' })

    it('on a weak computer a heavy command is rejected and the remote command is suggested', () => {
      const result = runthere.evaluateGate(input('MY_FLAG=1 npx tsc --noEmit 2>&1'), deps('office-pc', true))
      expect(result?.decision).toBe('deny')
      expect(result?.message).toContain("node runthere.cjs --source hook --sequence 'set MY_FLAG=1&& npx tsc --noEmit'")
      expect(result?.message).toContain('OFFICE-PC')
      const output = JSON.parse(runthere.gateOutput(result))
      expect(output.hookSpecificOutput).toMatchObject({ hookEventName: 'PreToolUse', permissionDecision: 'deny' })
      expect(output.hookSpecificOutput.permissionDecisionReason).toBe(result?.message)
    })

    it('several heavy parts (tsc && test) are suggested as one send with --sequence; a single part is told about it too', () => {
      const chain = runthere.evaluateGate(input('npx tsc --noEmit && npx jest && echo finished'), deps('OFFICE-PC', true))
      expect(chain?.decision).toBe('deny')
      expect(chain?.message).toContain("node runthere.cjs --source hook --sequence 'npx tsc --noEmit' 'npx jest'")
      const single = runthere.evaluateGate(input('npx tsc --noEmit'), deps('OFFICE-PC', true))
      expect(single?.message).toContain('node runthere.cjs --source hook npx tsc --noEmit')
      expect(single?.message).toContain('--sequence')
    })

    it('the suggestion runs in the same folder; environment assignments are carried over, those that cannot be are named', () => {
      const suggest = (command: string, toolName = 'Bash') => runthere.evaluateGate(input(command, toolName), deps('OFFICE-PC', true))?.message ?? ''
      const remote = 'runthere.cjs --source hook'
      expect(suggest('cd src && npx tsc --noEmit')).toContain(`(cd src && node ../${remote} npx tsc --noEmit)`)
      expect(suggest('Set-Location "a b"; npx tsc', 'PowerShell')).toContain(`Push-Location 'a b'; node ../${remote} npx tsc; Pop-Location`)
      const two = suggest('(cd a && npx tsc) && (cd b && npx jest)')
      expect(two).toContain(`(cd a && node ../${remote} npx tsc)`)
      expect(two).toContain(`(cd b && node ../${remote} npx jest)`)
      expect(suggest('bash -c "cd src && true" && npx tsc')).toContain(`with: node ${remote} npx tsc`)
      const unknown = suggest('cd $FOLDER && npx tsc')
      expect(unknown).toContain(`node ${path.join(tmp, '.').replace(/\\/g, '/')}/${remote} npx tsc`)
      expect(unknown).toContain('folder used in your command could not be determined')
      // scripts come from the package.json of the folder in cd
      fs.mkdirSync(path.join(tmp, 'sub'))
      fs.writeFileSync(path.join(tmp, 'sub', 'package.json'), '{"scripts":{"check":"jest"}}')
      expect(suggest('cd sub && npm run check')).toContain(`(cd sub && node ../${remote} npm run check)`)

      expect(suggest('NODE_ENV=test CI=1 npx jest')).toContain(`${remote} --sequence 'set NODE_ENV=test&& set CI=1&& npx jest'`)
      expect(suggest('export CI=1; npx jest')).toContain("'set CI=1&& npx jest'")
      expect(suggest('$env:CI = "1"; npx jest -t "a b"', 'PowerShell')).toContain(`'set CI=1&& npx jest -t ""a b""'`)
      const dropped = suggest('KEYNAME=$HIDDEN npx jest')
      expect(dropped).toContain('Environment assignment not carried over: KEYNAME')
      expect(suggest('npx jest')).not.toContain('not carried over')
    })

    describe('running the suggestion as it is passes the original arguments to the tool and runs nothing of them locally', () => {
      const HARD = ['$(echo RAN)', '`echo RAN`', '$HOME', '$env:OS', '; echo RAN', 'a & b', "one'quote", 'curly ’ quote', 'two"quote with space', 'a"b', 'c:\\a b\\', 'x\\"y z', '',
        '*', '{a,b}', 'a,b', '~', '!x', '#x', '@x', '@(1)', '--%', '-a.b', '-a:b', '--c=d.e', '%OS%', '^(?!a|b)$', 'a.b', 'x=y', 'a\\\\b']
      const bash = IS_WINDOWS ? path.join(sh(os.tmpdir(), ['--exec-path']), '..', '..', '..', 'bin', 'bash.exe') : 'bash'
      const literal = (arg: string) => (/['’]/.test(arg) ? `"${arg}"` : `'${arg}'`)
      it.each(IS_WINDOWS ? ['Bash', 'PowerShell'] : ['Bash'])('%s', (toolName) => {
        const print = path.join(tmp, 'print $x.js')
        fs.writeFileSync(print, 'console.log(JSON.stringify(process.argv.slice(2)))')
        const command = `npx jest -t ${HARD.map(literal).join(' ')}`
        const message = runthere.evaluateGate(input(command, toolName), { ...deps('OFFICE-PC', true), tool: path.basename(print) })?.message ?? ''
        const line = /Run the same work with: (.*)/.exec(message)?.[1] ?? ''
        const file = path.join(tmp, 'suggestion.ps1')
        fs.writeFileSync(file, `${toolName === 'Bash' ? '' : '\uFEFF'}${line}`)
        const run = toolName === 'Bash'
          ? spawnSync(bash, [file], { cwd: tmp, encoding: 'utf8' })
          : spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file], { cwd: tmp, encoding: 'utf8' })
        expect(run.stderr).toBe('')
        expect(JSON.parse(run.stdout)).toEqual(['--source', 'hook', 'npx', 'jest', '-t', ...HARD])
        expect(message).toContain('are plain text')
      }, 60_000)

      it('says so when an escaped quote was not fully resolved', () => {
        const suggest = (command: string, toolName: string) => runthere.evaluateGate(input(command, toolName), deps('OFFICE-PC', true))?.message
        expect(suggest("npx jest -t 'one'\\''quote'", 'Bash')).toContain('could not be fully resolved')
        expect(suggest("npx jest -t 'one''quote'", 'PowerShell')).toContain('could not be fully resolved')
        expect(suggest("npx jest -t 'plain text' ''", 'PowerShell')).not.toContain('could not be fully resolved')
      })
    })

    it('lets the command through with a notice when the remote machine does not answer', () => {
      const result = runthere.evaluateGate(input('npm test', 'PowerShell'), deps('DEV-PC', false))
      expect(result?.decision).toBe('warn')
      expect(result?.message).toContain('the command ran locally')
      const output = JSON.parse(runthere.gateOutput(result))
      expect(output.systemMessage).toBe(result?.message)
      expect(output.hookSpecificOutput.permissionDecision).toBeUndefined()
    })

    it('a computer not on the list, short work, another tool, the exception and a disabled setting are left alone; the connection is checked only for heavy work', () => {
      const reachable = jest.fn(() => true)
      const probe = (computer: string) => ({ computer, host: 'runthere', reachable, tool: 'runthere.cjs' })
      expect(runthere.evaluateGate(input('npx tsc --noEmit'), probe('WORK-PC'))).toBeNull()
      // on a gated computer that is not strict, short work stays local
      fs.writeFileSync(path.join(tmp, 'runthere.json'), JSON.stringify({ runthere: { ...GATE_LISTS, strictComputers: ['OFFICE-PC'] } }))
      expect(runthere.evaluateGate(input('npx jest a.test.ts'), probe('DEV-PC'))).toBeNull()
      expect(runthere.evaluateGate(input('npx tsc --noEmit', 'Read'), probe('OFFICE-PC'))).toBeNull()
      expect(runthere.evaluateGate(input(`${runthere.LOCAL_OVERRIDE} npx tsc --noEmit`), probe('OFFICE-PC'))).toBeNull()
      expect(reachable).not.toHaveBeenCalled()
      fs.writeFileSync(path.join(tmp, 'runthere.json'), JSON.stringify({ runthere: { ...GATE_LISTS, remoteOnlyComputers: [] } }))
      expect(runthere.evaluateGate(input('npx tsc --noEmit'), probe('OFFICE-PC'))).toBeNull()
    })

    it('without settings the gate is off: no computer is gated or strict, nothing is rejected and no connection is made', () => {
      fs.rmSync(path.join(tmp, 'runthere.json'))
      const reachable = jest.fn(() => true)
      for (const command of ['npx tsc --noEmit', 'npx jest a.test.ts', 'npm run dev']) {
        expect(runthere.evaluateGate(input(command), { computer: 'OFFICE-PC', host: 'runthere', reachable, tool: 'runthere.cjs' })).toBeNull()
      }
      expect(reachable).not.toHaveBeenCalled()
      expect(runthere.isStrictComputer(runthere.normalizeConfig({}), 'OFFICE-PC')).toBe(false)
    })

    it('hook mode runs on stdin input: unreachable remote → allowed with a notice, computer not on the list → no output', () => {
      const stdin = JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'npx tsc --noEmit' }, cwd: tmp })
      const run = (computer: string) => spawnSync(process.execPath, [RUNTHERE, '--hook'], {
        input: stdin, encoding: 'utf8', env: { ...process.env, RUNTHERE_GATE_COMPUTER: computer, RUNTHERE_HOST: 'runthere-none.invalid' },
      })
      const weak = run('OFFICE-PC')
      expect(weak.status).toBe(0)
      expect(JSON.parse(weak.stdout).systemMessage).toContain('runthere-none.invalid')
      const strong = run('WORK-PC')
      expect(strong.status).toBe(0)
      expect(strong.stdout).toBe('')
      // broken input does not stop the work
      const broken = spawnSync(process.execPath, [RUNTHERE, '--hook'], { input: '{broken', encoding: 'utf8' })
      expect(broken.status).toBe(0)
      expect(broken.stdout).toBe('')
    })
  })
})

describe('runthere.cjs strict mode (simulated)', () => {
  const RUNTHERE = path.join(process.cwd(), '.', 'runthere.cjs')
  const SCRIPTS = { 'test:unit': 'jest --runInBand', dev: 'next dev', setup: 'npm ci' }
  let tmp: string
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'runthere-strict-'))
    fs.writeFileSync(path.join(tmp, 'runthere.json'), GATE_SETTINGS)
    fs.writeFileSync(path.join(tmp, 'package.json'), JSON.stringify({ scripts: SCRIPTS }))
  })
  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true })
  })
  const input = (command: string) => ({ toolName: 'Bash', command, cwd: tmp })
  const deps = (computer: string, reachable = true) => ({ computer, host: 'runthere', reachable: () => reachable, tool: 'runthere.cjs' })
  const strictReason = (command: string) =>
    runthere.splitCommand(command).map((words: string[]) => runthere.heavyReason(words, { scripts: SCRIPTS, patterns: [], strict: true })).find(Boolean) || null

  it.each([
    ['npx jest __tests__/a.test.ts', 'jest 1 test file(s) (strict computer'],
    ['npm run test:unit -- __tests__/x.test.ts', 'strict computer'],
    ['npx eslint src/a.ts', 'eslint 1 file(s) (strict computer'],
    ['npx eslint runthere.cjs', 'eslint 1 file(s) (strict computer'],
    ['npx tsc --noEmit --incremental', 'tsc'],
    ['npm ci', 'package install (npm ci)'],
    ['npm install --legacy-peer-deps', 'package install (npm install)'],
    ['yarn', 'package install (yarn install)'],
    ['npm run setup', 'package install (npm ci)'],
  ])('heavy on a strict computer: %s', (command, reason) => {
    expect(strictReason(command)).toContain(reason)
  })

  it('a strict computer rejects a single test file and single-file eslint; on a gated computer that is not strict the threshold stays the same', () => {
    const commands = ['npx jest __tests__/a.test.ts', 'npx eslint src/a.ts', 'npm ci']
    // the settings of this test make both computers strict
    for (const computer of ['OFFICE-PC', 'DEV-PC']) {
      for (const command of commands) expect(runthere.evaluateGate(input(command), deps(computer))?.decision).toBe('deny')
    }
    fs.writeFileSync(path.join(tmp, 'runthere.json'), JSON.stringify({ runthere: { ...GATE_LISTS, strictComputers: ['OFFICE-PC'] } }))
    for (const command of commands) {
      expect(runthere.evaluateGate(input(command), deps('OFFICE-PC'))?.decision).toBe('deny')
      expect(runthere.evaluateGate(input(command), deps('DEV-PC'))).toBeNull()
    }
    const test = runthere.evaluateGate(input('npx jest __tests__/a.test.ts'), deps('OFFICE-PC'))
    expect(test?.message).toContain('node runthere.cjs --source hook npx jest __tests__/a.test.ts')
    expect(test?.message).toContain('strict')
    // the main worktree's node_modules is linked instead of installing packages
    expect(runthere.evaluateGate(input('npm ci'), deps('OFFICE-PC'))?.message).toContain('node runthere.cjs --link-deps')
  })

  it('if the remote machine does not answer within 5 s, a strict computer also runs locally with a warning', () => {
    const result = runthere.evaluateGate(input('npx jest __tests__/a.test.ts'), deps('OFFICE-PC', false))
    expect(result?.decision).toBe('warn')
    expect(result?.message).toContain('the command ran locally')
  })

  it('a dev server is not blocked: only a warning on a strict computer, nothing elsewhere', () => {
    for (const command of ['npm run dev', 'npx next dev -p 3001']) {
      const result = runthere.evaluateGate(input(command), deps('OFFICE-PC'))
      expect(result?.decision).toBe('warn')
      expect(result?.message).toContain('a dev server puts load on this computer')
      expect(runthere.evaluateGate(input(command), deps('DEV-PC'))?.decision).toBe('warn')
      expect(runthere.evaluateGate(input(command), deps('WORK-PC'))).toBeNull()
    }
    expect(runthere.evaluateGate(input('git status'), deps('OFFICE-PC'))).toBeNull()
  })

  it('the "strictComputers" setting is validated; an empty list or a disabled gate removes strictness', () => {
    expect([runthere.DEFAULT_CONFIG.remoteOnlyComputers, runthere.DEFAULT_CONFIG.strictComputers]).toEqual([[], []])
    expect(() => runthere.normalizeConfig({ strictComputers: 'OFFICE-PC' })).toThrow('runthere.strictComputers')
    expect(runthere.isStrictComputer(runthere.normalizeConfig(GATE_LISTS), 'office-pc')).toBe(true)
    expect(runthere.isStrictComputer(runthere.normalizeConfig(GATE_LISTS), 'DEV-PC')).toBe(true)
    expect(runthere.isStrictComputer(runthere.normalizeConfig(GATE_LISTS), 'WORK-PC')).toBe(false)
    expect(() => runthere.normalizeConfig({ slots: 0 })).toThrow('runthere.slots')
    expect(runthere.normalizeConfig({}).slots).toBe(4)
    expect(runthere.isStrictComputer(runthere.normalizeConfig({ ...GATE_LISTS, strictComputers: [] }), 'OFFICE-PC')).toBe(false)
    expect(runthere.isStrictComputer(runthere.normalizeConfig({ ...GATE_LISTS, remoteOnlyComputers: [] }), 'OFFICE-PC')).toBe(false)
    fs.writeFileSync(path.join(tmp, 'runthere.json'), JSON.stringify({ runthere: { ...GATE_LISTS, strictComputers: [] } }))
    expect(runthere.evaluateGate(input('npx jest __tests__/a.test.ts'), deps('OFFICE-PC'))).toBeNull()
  })

  it('hook mode (real process): a single test file on a strict computer, unreachable remote → allowed with a notice', () => {
    const stdin = JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'npx jest __tests__/a.test.ts' }, cwd: tmp })
    const run = (computer: string) => spawnSync(process.execPath, [RUNTHERE, '--hook'], {
      input: stdin, encoding: 'utf8', env: { ...process.env, RUNTHERE_GATE_COMPUTER: computer, RUNTHERE_HOST: 'runthere-none.invalid' },
    })
    expect(JSON.parse(run('OFFICE-PC').stdout).systemMessage).toContain('the command ran locally')
    expect(run('WORK-PC').stdout).toBe('')
  })

  describe('--route (pre-push, API bridge)', () => {
    const opts = (over = {}) => ({ command: ['node', 'x.cjs', 'jest'], source: 'pre-push', input: false, ...over })
    const spies = (strict: boolean, reachable: boolean, remoteCode = 0, noConnection = false) => ({
      strict, reachable: jest.fn(() => reachable), remote: jest.fn(() => ({ code: remoteCode, noConnection })), local: jest.fn(() => 7),
    })
    let stderr: jest.SpyInstance
    let stdout: jest.SpyInstance
    beforeEach(() => {
      stderr = jest.spyOn(console, 'error').mockImplementation(() => undefined)
      stdout = jest.spyOn(console, 'log').mockImplementation(() => undefined)
    })
    afterEach(() => {
      stderr.mockRestore()
      stdout.mockRestore()
    })

    it('on a strict computer it goes to the remote machine (source and command unchanged) and does not run locally', () => {
      const d = spies(true, true, 3)
      expect(runthere.routeRun(opts(), d)).toBe(3)
      expect(d.remote).toHaveBeenCalledWith(['--source', 'pre-push', '--', 'node', 'x.cjs', 'jest'], null)
      expect(d.local).not.toHaveBeenCalled()
    })

    it('runs locally with a warning if the remote machine does not answer or the connection is never made', () => {
      const silent = spies(true, false)
      expect(runthere.routeRun(opts(), silent)).toBe(7)
      expect(silent.remote).not.toHaveBeenCalled()
      const refused = spies(true, true, 255, true)
      expect(runthere.routeRun(opts(), refused)).toBe(7)
      expect(stderr.mock.calls.map((c) => c[0]).join('\n')).toContain('the command runs on this computer instead')
    })

    it('the command\'s own 255 and an unknown result do not run it again locally: the decision uses an explicit marker, not the exit code', () => {
      const own255 = spies(true, true, 255)
      expect(runthere.routeRun(opts(), own255)).toBe(255)
      expect(own255.local).not.toHaveBeenCalled()
      const unknown = spies(true, true, runthere.UNKNOWN_EXIT_CODE)
      expect(runthere.routeRun(opts(), unknown)).toBe(runthere.UNKNOWN_EXIT_CODE)
      expect(unknown.local).not.toHaveBeenCalled()
    })

    it('real process: the probe passed but no connection was made → the child reports it with a state file, the command runs locally once', () => {
      const repo = newRepo(path.join(tmp, 'repo'))
      const cwd = jest.spyOn(process, 'cwd').mockReturnValue(repo)
      const before = process.env.RUNTHERE_HOST
      process.env.RUNTHERE_HOST = 'runthere-none.invalid'
      try {
        const local = jest.fn(() => 7)
        expect(runthere.routeRun(opts(), { strict: true, reachable: () => true, local })).toBe(7)
        expect(local).toHaveBeenCalledTimes(1)
      } finally {
        cwd.mockRestore()
        if (before === undefined) delete process.env.RUNTHERE_HOST
        else process.env.RUNTHERE_HOST = before
      }
    }, 60_000)

    it('on a computer that is not strict it runs locally, the connection is not checked', () => {
      const d = spies(false, true)
      expect(runthere.routeRun(opts(), d)).toBe(7)
      expect(d.reachable).not.toHaveBeenCalled()
      expect(d.remote).not.toHaveBeenCalled()
    })

    it('real process: strict computer, unreachable remote → runs locally with the list from stdin, warning on stderr, exit code unchanged', () => {
      const script = path.join(tmp, 'count.cjs')
      fs.writeFileSync(script, "const n = require('fs').readFileSync(0, 'utf8').split('\\n').filter(Boolean).length; console.log('files ' + n); process.exit(4)")
      const res = spawnSync(process.execPath, [RUNTHERE, '--route', '--source', 'pre-push', '--stdin', 'node', script], {
        cwd: tmp, input: 'a.ts\nb.ts\n', encoding: 'utf8',
        env: { ...process.env, RUNTHERE_GATE_COMPUTER: 'OFFICE-PC', RUNTHERE_HOST: 'runthere-none.invalid' },
      })
      expect(res.status).toBe(4)
      expect(res.stdout).toContain('files 2')
      expect(res.stderr).toContain('the command runs on this computer instead')
      const plain = spawnSync(process.execPath, [RUNTHERE, '--route', 'node', script], {
        cwd: tmp, input: '', encoding: 'utf8', env: { ...process.env, RUNTHERE_GATE_COMPUTER: 'WORK-PC', RUNTHERE_HOST: 'runthere-none.invalid' },
      })
      expect(plain.status).toBe(4)
      expect(plain.stderr).toBe('')
    })
  })

  it('a command line over the limit stops with a usage error before connecting (single command and --sequence)', () => {
    const repo = newRepo(path.join(tmp, 'repo'))
    const cli = (args: string[]) => spawnSync(process.execPath, [path.resolve('runthere.cjs'), ...args], {
      cwd: repo, encoding: 'utf8', env: { ...CLEAN_ENV, RUNTHERE_HOST: 'none.invalid' },
    })
    for (const args of [['node', 'p.js', 'a'.repeat(8100)], ['--sequence', 'echo a', `echo ${'a'.repeat(8100)}`]]) {
      const res = cli(args)
      expect(res.status).toBe(2)
      expect(res.stderr).toMatch(/command line too long.*--stdin/)
    }
    expect(() => runthere.assertLineFits('a'.repeat(runthere.MAX_COMMAND_LINE))).not.toThrow()
    expect(() => runthere.assertLineFits('a'.repeat(runthere.MAX_COMMAND_LINE + 1))).toThrow('8001')
  })

  it('--stdin is read together with the routing and source options; an unknown source is an error', () => {
    expect(runthere.parseArgs(['--route', '--source', 'bridge', '--stdin', 'npx', 'tsc'])).toMatchObject({ route: true, input: true, source: 'bridge', command: ['npx', 'tsc'] })
    expect(() => runthere.parseArgs(['--source', 'other', 'npx', 'tsc'])).toThrow('--source')
  })

  it('an option with its value missing is an error and does not take the next option as the name', () => {
    expect(() => runthere.parseArgs(['--name', '--check'])).toThrow('--name needs a value')
    expect(() => runthere.parseArgs(['--history', '--computer'])).toThrow('--computer needs a value')
    expect(runthere.parseArgs(['--name', 'x', '--check'])).toMatchObject({ name: 'x', check: true })
  })

  it('the log line carries source and strictness; the table shows them', () => {
    const base = runthere.logRecordBase({ id: 'x', computer: 'OFFICE-PC', folder: 'webshop', name: 'n', sha: SHA, command: 'npx jest', transfer: 'github', source: 'pre-push', strict: true })
    expect(JSON.parse(`${base}}`)).toMatchObject({ source: 'pre-push', strict: true })
    expect(JSON.parse(`${runthere.logRecordBase({ id: 'y', name: 'n', command: 'x' })}}`)).toMatchObject({ source: 'manual', strict: false })
    const runs = [{ id: 'x', started: '2001-01-06T10:00:00Z', computer: 'OFFICE-PC', source: 'pre-push', strict: true, event: 'finished', exit: 0, seconds: 3 }]
    expect(runthere.formatHistory(runs, 'x')).toContain('pre-push (strict)')
  })

  ;(IS_WINDOWS ? it : it.skip)('--link-deps: links the main worktree\'s node_modules if the files are the same (git does not see it), otherwise not', () => {
    const repo = newRepo(path.join(tmp, 'base'))
    fs.writeFileSync(path.join(repo, '.gitignore'), '/node_modules\n')
    sh(repo, ['add', '-A'])
    sh(repo, ['commit', '-q', '-m', 'ignored'])
    fs.mkdirSync(path.join(repo, 'node_modules', 'package'), { recursive: true })
    fs.writeFileSync(path.join(repo, 'node_modules', 'package', 'index.js'), 'ok')
    const wt = path.join(tmp, 'wt')
    const wt2 = path.join(tmp, 'wt2')
    sh(repo, ['worktree', 'add', '-q', wt])
    sh(repo, ['worktree', 'add', '-q', wt2])
    const link = path.join(wt, 'node_modules')
    try {
      expect(runthere.linkDependencies(wt)).toMatchObject({ code: 0 })
      expect(fs.readFileSync(path.join(link, 'package', 'index.js'), 'utf8')).toBe('ok')
      expect(sh(wt, ['status', '--porcelain'])).toBe('')
      expect(runthere.linkDependencies(wt).message).toContain('already exists')
      expect(runthere.linkDependencies(repo).message).toContain('main worktree')
      fs.writeFileSync(path.join(wt2, 'package-lock.json'), '{"v":2}\n')
      const differ = runthere.linkDependencies(wt2)
      expect(differ).toMatchObject({ code: 1 })
      expect(differ.message).toContain('package-lock.json')
      expect(fs.existsSync(path.join(wt2, 'node_modules'))).toBe(false)
    } finally {
      // the link is removed only as a link: the packages of the main worktree stay
      if (fs.existsSync(link)) fs.rmdirSync(link)
      expect(fs.existsSync(path.join(repo, 'node_modules', 'package', 'index.js'))).toBe(true)
    }
  })
})

describe('runthere.cjs working tree', () => {
  let tmp: string
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'runthere-snap-'))
  })
  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true })
  })

  it('uncommitted and new files are sent, the same state has the same id, the index does not change', () => {
    const repo = newRepo(path.join(tmp, 'repo'))
    const head = sh(repo, ['rev-parse', 'HEAD'])
    expect(runthere.snapshotCommit(repo)).toBe(head)

    fs.writeFileSync(path.join(repo, 'a.txt'), 'two\n')
    fs.writeFileSync(path.join(repo, 'new.txt'), 'new\n')
    const first = runthere.snapshotCommit(repo)
    expect(first).not.toBe(head)
    expect(runthere.snapshotCommit(repo)).toBe(first)
    expect(sh(repo, ['show', `${first}:new.txt`])).toBe('new')
    expect(sh(repo, ['show', `${first}:a.txt`])).toBe('two')
    expect(sh(repo, ['rev-parse', `${first}^`])).toBe(head)
    // the index here was left alone: the new file is still untracked
    expect(sh(repo, ['status', '--porcelain'])).toContain('?? new.txt')
  })

  it('the local state of a skip-worktree file is not sent', () => {
    const repo = newRepo(path.join(tmp, 'repo'))
    sh(repo, ['update-index', '--skip-worktree', 'a.txt'])
    fs.writeFileSync(path.join(repo, 'a.txt'), 'local hidden setting\n')
    fs.writeFileSync(path.join(repo, 'b.txt'), 'b\n')
    const snap = runthere.snapshotCommit(repo)
    expect(sh(repo, ['show', `${snap}:a.txt`])).toBe('one')
    expect(sh(repo, ['show', `${snap}:b.txt`])).toBe('b')
  })

  it('the local state of a skip-worktree root file is not sent when run from a subfolder either', () => {
    const repo = newRepo(path.join(tmp, 'repo'))
    const sub = path.join(repo, 'sub', 'folder')
    fs.mkdirSync(sub, { recursive: true })
    fs.writeFileSync(path.join(sub, 'c.txt'), 'c\n')
    fs.writeFileSync(path.join(repo, '[a].txt'), 'bracket\n')
    sh(repo, ['add', '-A'])
    sh(repo, ['commit', '-q', '-m', 'sub'])
    sh(repo, ['update-index', '--skip-worktree', '[a].txt'])
    sh(repo, ['update-index', '--assume-unchanged', 'package-lock.json'])
    fs.writeFileSync(path.join(repo, '[a].txt'), 'LOCAL_HIDDEN\n')
    fs.writeFileSync(path.join(repo, 'package-lock.json'), 'LOCAL_HIDDEN\n')
    fs.writeFileSync(path.join(repo, 'a.txt'), 'altered\n')
    fs.writeFileSync(path.join(sub, 'c.txt'), 'altered\n')
    const snap = runthere.snapshotCommit(sub)
    expect(sh(repo, ['show', `${snap}:[a].txt`])).toBe('bracket')
    expect(sh(repo, ['show', `${snap}:package-lock.json`])).toBe('{"v":1}')
    // the name of a secret file is not a pattern: [a].txt does not undo the change of a.txt
    expect(sh(repo, ['show', `${snap}:a.txt`])).toBe('altered')
    expect(sh(repo, ['show', `${snap}:sub/folder/c.txt`])).toBe('altered')
    expect(runthere.snapshotCommit(repo)).toBe(snap)
  })

  describe('the preparation starts from the real index', () => {
    const MOMENT = new Date('2026-12-01T00:00:00Z')
    const LATER = new Date('2026-12-01T00:01:00Z')
    /** a.txt changes with the same size and keeps its time; git can only tell the difference by the time of the index. */
    const changeWithoutTrace = (repo: string, indexTime: Date) => {
      const file = path.join(repo, 'a.txt')
      fs.utimesSync(file, MOMENT, MOMENT)
      sh(repo, ['add', 'a.txt'])
      fs.utimesSync(path.join(repo, '.git/index'), indexTime, indexTime)
      fs.writeFileSync(file, 'ONE\n')
      fs.utimesSync(file, MOMENT, MOMENT)
    }

    it('a file that git counts as unchanged is not read again', () => {
      const repo = newRepo(path.join(tmp, 'repo'))
      changeWithoutTrace(repo, LATER)
      expect(sh(repo, ['status', '--porcelain'])).toBe('')
      expect(runthere.snapshotCommit(repo)).toBe(sh(repo, ['rev-parse', 'HEAD']))
    })

    it('a file that changed at the same moment as the index, with the same size, is not missed', () => {
      const repo = newRepo(path.join(tmp, 'repo'))
      changeWithoutTrace(repo, MOMENT)
      expect(sh(repo, ['show', `${runthere.snapshotCommit(repo)}:a.txt`])).toBe('ONE')
    })

    /** Kinds of changes; for each one the tree that is sent must be the tree of an empty index, which reads every file. */
    const CHANGES: Record<string, (repo: string) => void> = {
      'changed, new and deleted file': (repo) => {
        fs.writeFileSync(path.join(repo, 'a.txt'), 'two\n')
        fs.writeFileSync(path.join(repo, 'new.txt'), 'new\n')
        fs.rmSync(path.join(repo, 'package-lock.json'))
      },
      'staged but not committed': (repo) => {
        fs.writeFileSync(path.join(repo, 'a.txt'), 'two\n')
        sh(repo, ['add', 'a.txt'])
        sh(repo, ['rm', '-q', '--cached', 'package-lock.json'])
      },
      'merge conflict': (repo) => {
        const commit = (text: string) => {
          fs.writeFileSync(path.join(repo, 'a.txt'), text)
          sh(repo, ['commit', '-q', '-a', '-m', text.trim()])
        }
        sh(repo, ['checkout', '-q', '-b', 'side'])
        commit('side\n')
        sh(repo, ['checkout', '-q', 'main'])
        commit('main\n')
        expect(() => sh(repo, ['merge', 'side'])).toThrow()
        expect(sh(repo, ['ls-files', '-u'])).not.toBe('')
      },
      'split index': (repo) => {
        sh(repo, ['update-index', '--split-index'])
        fs.writeFileSync(path.join(repo, 'a.txt'), 'two\n')
      },
      'no index': (repo) => fs.rmSync(path.join(repo, '.git/index')),
    }
    it.each(Object.keys(CHANGES))('%s: the same tree is sent as when every file is read', (name) => {
      const repo = newRepo(path.join(tmp, 'repo'))
      CHANGES[name]?.(repo)
      const env = { ...CLEAN_ENV, GIT_INDEX_FILE: path.join(tmp, 'empty-index') }
      const full = (args: string[]) => execFileSync('git', args, { cwd: repo, env, encoding: 'utf8' }).trim()
      full(['read-tree', 'HEAD'])
      full(['add', '-A'])
      expect(sh(repo, ['rev-parse', `${runthere.snapshotCommit(repo)}^{tree}`])).toBe(full(['write-tree']))
    })
  })

  it('the bundle exclude list goes through stdin: thousands of known commits do not overflow the command line; null if nothing is to be sent', () => {
    const repo = newRepo(path.join(tmp, 'repo'))
    const head = sh(repo, ['rev-parse', 'HEAD'])
    fs.writeFileSync(path.join(repo, 'b.txt'), 'b\n')
    const snap = runthere.snapshotCommit(repo)
    const ref = `${runthere.SNAPSHOT_REF_PREFIX}sample`
    sh(repo, ['update-ref', ref, snap])
    // 3000 × 42 characters: on the command line this would exceed the Windows limit (32,767)
    const manyKnown = Array.from({ length: 3000 }, () => head)
    const file = path.join(tmp, 'x.bundle')
    expect(runthere.createBundle(repo, file, ref, manyKnown)).toBe(file)
    const verify = sh(repo, ['bundle', 'verify', file])
    expect(sh(repo, ['bundle', 'list-heads', file])).toContain(`${snap} ${ref}`)
    expect(verify).toContain(head)
    expect(runthere.createBundle(repo, path.join(tmp, 'empty.bundle'), ref, [snap])).toBeNull()
    expect(fs.existsSync(path.join(tmp, 'empty.bundle'))).toBe(false)
  })
})

describe('runthere.cjs run log (pure parts)', () => {
  it('history and output options: --computer/--limit need the history, number and record are validated, no command needed', () => {
    expect(runthere.parseArgs(['--history'])).toMatchObject({ history: true, command: [] })
    expect(runthere.parseArgs(['--computer', 'OFFICE', '--limit', '5'])).toMatchObject({ history: true, computer: 'OFFICE', limit: 5 })
    expect(runthere.parseArgs(['--show-output', '20010106-033005-ab12'])).toMatchObject({ output: '20010106-033005-ab12' })
    expect(() => runthere.parseArgs(['--history', '--limit', '0'])).toThrow('--limit')
    expect(() => runthere.parseArgs(['--history', '--limit', 'x'])).toThrow('--limit')
    expect(() => runthere.parseArgs(['--show-output', '*'])).toThrow('--show-output')
    // command names do not get mixed up with the option table
    expect(runthere.parseArgs(['constructor']).command).toEqual(['constructor'])
  })

  it('secrets are masked, ordinary test output stays intact', () => {
    const token = `ghp_${'A1'.repeat(15)}`
    expect(runthere.maskSecrets(`push ${token} ok`)).toBe('push *** ok')
    expect(runthere.maskSecrets(`x github_pat_${'b'.repeat(30)}`)).toBe('x ***')
    expect(runthere.maskSecrets(`ANTHROPIC sk-ant-${'c'.repeat(30)}`)).toBe('ANTHROPIC ***')
    expect(runthere.maskSecrets('DATABASE_URL=postgresql://postgres:hidden123@127.0.0.1:54322/db')).toBe('DATABASE_URL=postgresql://postgres:***@127.0.0.1:54322/db')
    expect(runthere.maskSecrets('Authorization: Bearer abcdefghijklmnop')).toBe('Authorization: Bearer ***')
    expect(runthere.maskSecrets('api_key = "abcd1234"; password: hunter22')).toBe('api_key = "***"; password: ***')
    // the header is written in pieces: security scans should not see a real key header in the source
    const keyHeader = ['-----BEGIN OPENSSH', 'PRIVATE KEY-----'].join(' ')
    expect(runthere.maskSecrets(`${keyHeader} abc`)).toBe(`${keyHeader}***`)
    expect(runthere.maskSecrets('plain value hidden-value-1 here', ['hidden-value-1'])).toBe('plain value *** here')
    const plain = 'PASS __tests__/a.test.ts (3.2 s)\n  ✓ tokenizer: 5 ms\n  maxTokens: 100, secretary 2, task-runner ok'
    expect(runthere.maskSecrets(plain)).toBe(plain)
  })

  it('the body of a multi-line private key and the --token hidden form are masked', () => {
    const header = (w: string) => `-----${w} RSA ${'PRIVATE'} KEY-----`
    const [begin, end] = [header('BEGIN'), header('END')]
    const body = ['FAKEKEYI/BODYI+0'.repeat(3), 'second+fake/line'.repeat(2)]
    const masked = (lines: string[]) => runthere.maskSecrets(lines.join('\n')).split('\n')
    expect(masked(['once', `  ${begin}`, ...body, 'short==', end, 'after'])).toEqual(['once', `  ${begin}***`, '***', '***', '***', `***${end}`, 'after'])
    // the output tail starts in the middle of the key: no header, the body is still hidden
    expect(masked([...body, 'short==', end, 'after'])).toEqual(['***', '***', '***', `***${end}`, 'after'])
    // no end line (output cut off): lines that look like a key go, an ordinary line stays
    expect(masked([begin, 'Proc-Type: 4,ENCRYPTED', '', ...body, 'Tests: 3 passed'])).toEqual([`${begin}***`, '***', '***', '***', '***', 'Tests: 3 passed'])
    const flag = (text: string) => runthere.maskSecrets(text)
    expect(flag('tool --token hidden123 --quick')).toBe('tool --token *** --quick')
    expect(flag('tool --db-password "a b\\"c" x')).toBe('tool --db-password *** x')
    expect(flag("tool -Token 'a b' x")).toBe('tool -Token *** x')
    expect(flag('tool --token "C:\\x\\" last')).toBe('tool --token *** last')
    expect(flag(runthere.displayLine(['tool', '--token', 'a b\\', 'last']))).toBe('tool --token *** last')
    expect(flag('tool --api-key=abc x')).toBe('tool --api-key=*** x')
    expect(flag('tool --max-tokens 4096 --token --quick')).toBe('tool --max-tokens 4096 --token --quick')
  })

  it('a value with a dash, an argument array, --pass/--auth, curl -u and the Basic header are masked; similar text stays intact', () => {
    const cases = [
      ['x --token -hidden123 --quick', 'x --token *** --quick'],
      ['["--token","hidden123"]', '["--token",***]'],
      ["['--api-key', 'hidden123', 'last']", "['--api-key', ***, 'last']"],
      ['"[\\"--token\\",\\"hidden123\\"]"', '"[\\"--token\\",\\"***\\"]"'],
      ['x --pass hidden --db-pass g2 --auth g3 y', 'x --pass *** --db-pass *** --auth *** y'],
      ['curl -u usr:hidden http://a', 'curl -u usr:*** http://a'],
      ['curl.exe -sSuusr:hidden --user "usr:hid den" x', 'curl.exe -sSuusr:*** --user "usr:***" x'],
      ['Authorization: Basic dG9rZW4=', 'Authorization: Basic ***'],
      ['{"Authorization":"Basic dG9rZW4="}', '{"Authorization":"Basic ***"}'],
    ]
    for (const [text, masked] of cases) expect(runthere.maskSecrets(text)).toBe(masked)
    for (const text of ['x --token -Verbose y', '["--token","--quick"]', 'x --bypass a --no-auth b --compass c --author d', 'npx jest --passWithNoTests a',
      'docker run -u 1000:1000 x', 'curl http://h:80 -o a:b', 'authorization: required']) expect(runthere.maskSecrets(text)).toBe(text)
  })

  it('the short last line of a key with its header cut off and its lines prefixed does not leave the body exposed', () => {
    const end = `-----END RSA ${'PRIVATE'} KEY-----`
    const mask = (lines: string[]) => runthere.maskSecrets(lines.map((l) => `log: ${l}`).join('\n')).split('\n')
    expect(mask(['FAKEKEYI/BODYI+0FAKEKEY', 'short==', end])).toEqual(['***', '***', `***${end}`])
    expect(mask(['short==', end])).toEqual(['***', `***${end}`])
    expect(runthere.maskSecrets(`Tests: 3 passed\nlog: ${end}`)).toBe(`Tests: 3 passed\n***${end}`)
  })

  it('the log line is ASCII, the command masked and at most 200 characters; environment values are not written', () => {
    const base = runthere.logRecordBase({
      id: runthere.runId(new Date(2001, 0, 6, 3, 30, 5), 'ab12'), computer: 'OFFICE-PC', folder: 'webshop',
      name: 'OFFICE-PC-release-x', branch: 'release/tree-\u011f\u00e7', sha: SHA, dirty: true, transfer: 'github',
      command: `npx jest --runInBand hidden-value-1 ${'x'.repeat(300)}`, maskLiterals: ['hidden-value-1'],
    })
    expect(base).toMatch(/^[\x20-\x7E]+$/)
    const record = JSON.parse(`${base},"event":"started"}`)
    expect(record).toMatchObject({
      id: '20010106-033005-ab12', computer: 'OFFICE-PC', project: 'webshop', branch: 'release/tree-\u011f\u00e7', commit: 'aaaaaaaa',
      workingTree: true, transfer: 'github', event: 'started',
    })
    expect(record.command.length).toBeLessThanOrEqual(200)
    expect(record.command).toContain('npx jest --runInBand ***')
    expect(record.command).not.toContain('hidden-value-1')
    // a non-ASCII letter is not lost in the log (the line is still ASCII: escaped JSON), the table shows it as it is
    const turkish = `${runthere.logRecordBase({ id: 'z', name: 'n', command: 'npx jest -t "\u0130\u011f\u015f 😀"' })}}`
    expect(turkish).toMatch(/^[\x20-\x7E]+$/)
    expect(JSON.parse(turkish).command).toBe('npx jest -t "\u0130\u011f\u015f 😀"')
    expect(runthere.formatHistory([JSON.parse(turkish)], 'x')).toContain('\u0130\u011f\u015f 😀')
  })

  it('history: started + finished are merged, newest first; the result is plain', () => {
    const base = (id: string, pc: string) => ({ id, computer: pc, project: 'webshop', branch: 'release/x', commit: 'aaaaaaaa', command: 'npx tsc --noEmit', transfer: 'github' })
    const lines = [
      { ...base('20010106-033005-aa11', 'OFFICE-PC'), event: 'started', started: '2001-01-06T03:30:05Z' },
      { ...base('20010106-033005-aa11', 'OFFICE-PC'), event: 'finished', started: '2001-01-06T03:30:05Z', seconds: 125.4, exit: 0 },
      { ...base('20010106-040000-bb22', 'DEV-PC'), event: 'started', started: '2001-01-06T04:00:00Z' },
      { ...base('20010106-041000-cc33', 'DEV-PC'), event: 'finished', started: '2001-01-06T04:10:00Z', seconds: 4, exit: 1 },
      { ...base('20010106-042000-dd44', 'OFFICE-PC'), event: 'finished', started: '2001-01-06T04:20:00Z', seconds: 9, exit: 125, note: 'preparation failed: x' },
    ].map((r) => JSON.stringify(r)).join('\r\n')
    const runs = runthere.parseHistory(`${lines}\r\nbroken line\r\n`)
    expect(runs.map((r: { id: string }) => r.id)).toEqual(['20010106-042000-dd44', '20010106-041000-cc33', '20010106-040000-bb22', '20010106-033005-aa11'])
    const table = runthere.formatHistory(runs, 'runthere.cjs')
    expect(table).toContain('preparation failed (125)')
    expect(table).toContain('FAILED (exit 1)')
    expect(table).toContain('not finished (running or interrupted)')
    expect(table).toContain('2 min 5 s')
    expect(table).toContain('01-06 03:30')
    expect(table).toContain('node runthere.cjs --show-output <run ID>')
    expect(runthere.formatHistory([], 'x')).toContain('no runs in the log')
    expect(runthere.formatDuration(3725)).toBe('1 h 2 min')
    expect(runthere.parseOutputResponse('NO_OUTPUT\r\n')).toBeNull()
    expect(runthere.parseOutputResponse('FILE a.txt\r\nline 1\nline 2\n')).toEqual({ file: 'a.txt', text: 'line 1\nline 2\n' })
  })
})

describe('runthere.cjs dry run and secret file protection', () => {
  let tmp: string
  let repo: string
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'runthere-dry-run-'))
    repo = newRepo(path.join(tmp, 'repo'))
  })
  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true })
  })
  const cli = (args: string[], env: Record<string, string> = {}) => spawnSync(process.execPath, [path.resolve('runthere.cjs'), ...args], {
    cwd: repo, encoding: 'utf8', env: { ...CLEAN_ENV, RUNTHERE_HOST: 'runthere-none.invalid', ...env },
  })
  const write = (file: string, text = 'x') => {
    fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true })
    fs.writeFileSync(path.join(repo, file), text)
  }

  it('only secret file names are recognized; sample files and similar names pass', () => {
    for (const name of ['.env', '.ENV', '.env.local', 'a/b/.env.production', '.env.example.local', 'x.pem', 'x.KEY', 'x.p12', 'x.pfx', 'vault.kdbx', 'id_rsa', 'id_rsa.old', 'id_ed25519', 'credentials.json',
      'credentials (1).json', 'credentials-prod.json', 'google-credentials.json', 'client_secret_12.apps.json', 'service-account.json', 'my_service_account_key.json', 'serviceAccountKey.json',
      'prod.env', 'config.ENV', '.env-prod', '.env_prod', 'id_ecdsa', 'id_ecdsa_sk', 'id_dsa', 'id_dsa.old', 'x.key~', '.env~', 'x.pem.bak', 'a/x.key.old', 'credentials.json.orig', '.x.key.swp']) {
      expect([name, runthere.isSecretName(name)]).toEqual([name, true])
    }
    for (const name of ['.env.example', '.env.sample', '.env.template', '.env.production.example', 'env.ts', 'next-env.d.ts', '.envrc', '.environment', 'x.pem.md', 'keyboard.ts', 'keys.json', 'my-id_rsa.md', 'credentials.ts',
      'credentialsList.json', 'credentials.schema.json', 'credentials.example.json', 'service.json', 'customer-service-accounting.json', '.env/x.txt',
      'id_rsa.pub', 'id_ed25519.pub', 'id_ecdsa.pub.bak', 'id_rsa_test.ts', '.env.ts', '.env.d.ts', '.env.test.mjs', '.env.md', '.env-example', 'example.env', 'config.sample.env', '.env.example.bak', 'environment', 'x.ts~']) {
      expect([name, runthere.isSecretName(name)]).toEqual([name, false])
    }
  })

  it('permission: a name matches in every folder, a path from the root; * does not cross folders, ** does; a pattern that allows everything is rejected', () => {
    const allowed = (pattern: string, file: string) => runthere.isAllowed(file, [pattern])
    expect([allowed('x.pem', 'a/b/x.pem'), allowed('*.pem', 'a/x.PEM'), allowed('a/*.pem', 'a/x.pem'), allowed('a/**', 'a/b/x.pem'), allowed('./a/x.pem', 'a/x.pem'), allowed('a\\x.pem', 'a/x.pem')]).toEqual(Array(6).fill(true))
    expect([allowed('a/*.pem', 'a/b/x.pem'), allowed('a/x.pem', 'b/a/x.pem'), allowed('x.pem', 'xxpem'), allowed('.env', '.env.local')]).toEqual(Array(4).fill(false))
    // a leading / (and ./ for Git Bash) means the repository root
    expect([allowed('/x.pem', 'x.pem'), allowed('./x.pem', 'x.pem'), allowed('/a/x.pem', 'a/x.pem'), allowed('/a/**', 'a/b/x.pem'), allowed('\\x.pem', 'x.pem')]).toEqual(Array(5).fill(true))
    expect([allowed('/x.pem', 'prod/x.pem'), allowed('./x.pem', 'prod/x.pem'), allowed('/a/x.pem', 'b/a/x.pem'), allowed('/*.pem', 'a/x.pem')]).toEqual(Array(4).fill(false))
    expect(() => runthere.parseArgs(['--allow-secret', 'C:/Program Files/Git/x.pem', 'npx', 'jest'])).toThrow('./')
    for (const good of ['*.p12', 'test/**', 'a/**', '.env*', 'x']) expect(() => runthere.normalizeConfig({ allowSecrets: [good] })).not.toThrow()
    for (const bad of ['*', '**', '**/*', '*.*', ' ', '', '/', '/**', '*e*', 'e*', '*.k*', '?n?', '**/*e*/**', '*k*e*y*']) {
      expect(() => runthere.normalizeConfig({ allowSecrets: [bad] })).toThrow('runthere.allowSecrets')
      expect(() => runthere.parseArgs(['--allow-secret', bad, 'npx', 'jest'])).toThrow('--allow-secret')
    }
  })

  it('only new files not in git count, including those added to the index; tracked, ignored and deleted files do not', () => {
    write('old.key')
    write('outgoing.pem')
    sh(repo, ['add', '-A'])
    sh(repo, ['commit', '-q', '-m', 'tracked'])
    write('.gitignore', '*.pfx\n')
    write('ignored.pfx')
    write('old.key', 'altered')
    fs.rmSync(path.join(repo, 'outgoing.pem'))
    write('\u0131\u011f \u015f/x.pem')
    write('added.key')
    sh(repo, ['add', 'added.key'])
    const sha = runthere.snapshotCommit(repo)
    expect(runthere.newSecretFiles(runthere.snapshotChanges(repo, sha), [])).toEqual(['added.key', '\u0131\u011f \u015f/x.pem'])
    expect(runthere.newSecretFiles(runthere.snapshotChanges(repo, sha), ['*.pem'])).toEqual(['added.key'])
  })

  it('the message suggests the full path from the root: permission for the root file does not cover the one in a subfolder', () => {
    write('server.pem')
    write('prod/server.pem')
    const both = cli(['node', '-v'])
    expect(both.stderr).toContain('"allowSecrets": ["/prod/server.pem","/server.pem"]')
    expect(both.stderr).toContain('--allow-secret "/prod/server.pem" --allow-secret "/server.pem"')
    const rootOnly = cli(['--allow-secret', '/server.pem', 'node', '-v'])
    expect(rootOnly.status).toBe(runthere.INFRA_EXIT_CODE)
    expect(rootOnly.stderr).toContain('1 new file(s)')
    expect(rootOnly.stderr).toContain('"allowSecrets": ["/prod/server.pem"]')
  })

  it('files with secret names added by outgoing commits, including deleted ones and those added in a merge; those already there, allowed or uncommitted do not count', () => {
    write('old.key')
    sh(repo, ['add', '-A'])
    sh(repo, ['commit', '-q', '-m', 'on the remote'])
    const base = sh(repo, ['rev-parse', 'HEAD'])
    sh(repo, ['checkout', '-q', '-b', 'side'])
    write('\u0131\u011f/side.pem')
    sh(repo, ['add', '-A'])
    sh(repo, ['commit', '-q', '-m', 'side'])
    sh(repo, ['checkout', '-q', 'main'])
    write('temp.key')
    write('old.key', 'changed')
    sh(repo, ['add', '-A'])
    sh(repo, ['commit', '-q', '-m', 'add'])
    sh(repo, ['rm', '-q', 'temp.key'])
    sh(repo, ['commit', '-q', '-m', 'remove'])
    sh(repo, ['merge', '-q', '--no-commit', '--no-ff', 'side'])
    write('merged.key')
    sh(repo, ['add', '-A'])
    sh(repo, ['commit', '-q', '-m', 'merge it'])
    write('uncommitted.key')
    const sha = runthere.snapshotCommit(repo)
    expect(runthere.committedSecretFiles(repo, sha, [base], [])).toEqual(['merged.key', 'temp.key', '\u0131\u011f/side.pem'])
    expect(runthere.committedSecretFiles(repo, sha, [base], ['*.key'])).toEqual(['\u0131\u011f/side.pem'])
    expect(runthere.committedSecretFiles(repo, sha, [], [])).toContain('old.key')
    expect(runthere.committedSecretFiles(repo, sha, [sha], [])).toEqual([])
  })

  it('without a connection the dry run says what the secret names in commits were compared with', () => {
    write('committed.key')
    sh(repo, ['add', '-A'])
    sh(repo, ['commit', '-q', '-m', 'key'])
    const run = cli(['--dry-run'])
    expect(run.stdout).toMatch(/nothing blocked among the new uncommitted files/)
    expect(run.stdout).toMatch(/WARNING: the commits to be sent[\s\S]*committed\.key/)
    expect(run.stdout).toContain("not known which commits the remote machine has")
  }, 60_000)

  it('old dry-run folders: deleted at once if the owner is dead, after 24 hours if it is alive or not known; other names and files stay', () => {
    const dir = path.join(tmp, 'temp')
    const now = Date.now()
    const old = new Date(now - 25 * 3_600_000)
    const dead = spawnSync(process.execPath, ['-e', '']).pid
    const make = (name: string, when = new Date(now)) => {
      fs.mkdirSync(path.join(dir, name, 'objects'), { recursive: true })
      fs.utimesSync(path.join(dir, name), when, when)
    }
    make(`runthere-dry-run-${dead}-aaaaaa`)
    make(`runthere-dry-run-${process.pid}-bbbbbb`)
    make(`runthere-dry-run-${process.pid}-cccccc`, old)
    make('runthere-dry-run-dddddd')
    make('runthere-dry-run-eeeeee', old)
    make('runthere-dry-run-my-folder', old)
    fs.writeFileSync(path.join(dir, `runthere-dry-run-${dead}-ffffff`), 'files')
    runthere.cleanStalePreviews(dir, now)
    expect(fs.readdirSync(dir).sort()).toEqual([`runthere-dry-run-${process.pid}-bbbbbb`, `runthere-dry-run-${dead}-ffffff`, 'runthere-dry-run-my-folder', 'runthere-dry-run-dddddd'].sort())
  })

  // On Windows kill() is a forced close, not a signal: there Ctrl+C is tested with a real console event in the send tests
  ;(IS_WINDOWS ? it.skip : it).each(['SIGINT', 'SIGTERM'] as const)('no temporary repository is left when the dry run is stopped by %s, exit 130', async (signal) => { // no POSIX signals on Windows, the Ctrl+C test covers it
    const temp = path.join(tmp, 'temp')
    const bin = path.join(tmp, 'bin')
    fs.mkdirSync(temp)
    fs.mkdirSync(bin)
    const asked = path.join(tmp, 'asked.txt')
    fs.writeFileSync(path.join(bin, 'ssh'), `#!/bin/sh\ncase "$*" in *ReadToEnd*) : > '${asked}'; exec sleep 60;; esac\nexit 255\n`, { mode: 0o755 })
    write('.env', 'TOP_HIDDEN')
    const child = spawn(process.execPath, [path.resolve('runthere.cjs'), '--dry-run'], {
      cwd: repo, stdio: 'ignore', env: { ...CLEAN_ENV, RUNTHERE_HOST: 'runthere-none.invalid', RUNTHERE_ADDRESS: '-', TMPDIR: temp, PATH: `${bin}:${process.env.PATH ?? ''}` },
    })
    const done = new Promise((resolve) => child.on('close', resolve))
    for (let i = 0; i < 300 && !fs.existsSync(asked); i += 1) await new Promise((resolve) => setTimeout(resolve, 100))
    expect(fs.readdirSync(temp).filter((f) => f.startsWith('runthere-dry-run-'))).toHaveLength(1)
    child.kill(signal)
    expect(await done).toBe(runthere.CANCEL_EXIT_CODE)
    expect(fs.readdirSync(temp).filter((f) => f.startsWith('runthere-'))).toEqual([])
  }, 60_000)

  it('real process: with a secret file it stops before any connection (125); with permission it goes on to connect', () => {
    write('.env.local', 'TOP_HIDDEN')
    for (const args of [['node', '-v'], ['--sequence', 'node -v', 'node -v'], ['--stdin', 'node', '-v']]) {
      const run = cli(args)
      expect(run.status).toBe(runthere.INFRA_EXIT_CODE)
      expect(run.stderr).toContain('.env.local')
      expect(run.stderr).toContain('nothing was sent')
      expect(run.stderr).not.toMatch(/no connection|TOP_HIDDEN/)
    }
    expect(cli(['--allow-secret', '.env.local', 'node', '-v']).status).toBe(255)
  }, 120_000)

  it('option and settings are validated; --route carries the permission, the command runs nowhere in a dry run', () => {
    expect(runthere.normalizeConfig({})).toMatchObject({ allowSecrets: [], cleanOnBranchChange: ['.env', '.env.local'], sendLimitMb: 0 })
    expect(runthere.normalizeConfig({}).sendWarnMb).toBeGreaterThan(0)
    for (const [key, bad] of [['allowSecrets', '.env'], ['allowSecrets', [1]], ['cleanOnBranchChange', ['../x']], ['cleanOnBranchChange', ['.git/config']], ['cleanOnBranchChange', '.env'], ['sendWarnMb', -1], ['sendLimitMb', 1.5]] as const) {
      expect(() => runthere.normalizeConfig({ [key]: bad })).toThrow(`runthere.${key}`)
    }
    expect(runthere.parseArgs(['--dry-run'])).toMatchObject({ preview: true, command: [] })
    expect(runthere.parseArgs(['--dry-run', '--sequence', 'a b', 'c'])).toMatchObject({ preview: true, command: ['a b', 'c'] })
    for (const other of ['--history', '--check', '--link-deps', '--hook']) expect(() => runthere.parseArgs(['--dry-run', other])).toThrow('--dry-run')
    expect(() => runthere.parseArgs(['--history', '--allow-secret', 'x.pem'])).toThrow('--allow-secret')

    const quiet = jest.spyOn(console, 'log').mockImplementation(() => undefined)
    const remote = jest.fn(() => ({ code: runthere.INFRA_EXIT_CODE, noConnection: false }))
    const local = jest.fn(() => 0)
    expect(runthere.routeRun({ command: ['npx', 'jest'], allowSecrets: ['x.pem', 'a/*.key'] }, { strict: true, reachable: () => true, remote, local })).toBe(runthere.INFRA_EXIT_CODE)
    expect(remote).toHaveBeenCalledWith(['--source', 'manual', '--allow-secret', 'x.pem', '--allow-secret', 'a/*.key', '--', 'npx', 'jest'], null)
    expect(local).not.toHaveBeenCalled()
    quiet.mockRestore()
  })

  it('the dry run is computed the same way as a real send: same state, same package size; writes no object and no ref to the repository', () => {
    write('b.txt', 'unpushed')
    const base = sh(repo, ['rev-parse', 'HEAD'])
    sh(repo, ['add', '-A'])
    sh(repo, ['commit', '-q', '-m', 'unpushed work'])
    write('a.txt', 'changed')
    write('new.bin', 'y'.repeat(5000))
    const files = () => (fs.readdirSync(path.join(repo, '.git'), { recursive: true }) as string[]).sort()
    const before = files()
    const plan = runthere.previewSend(repo, 'project', 'PC1-branch', null, { known: () => [base] })
    expect(files()).toEqual(before)
    const quiet = jest.spyOn(console, 'log').mockImplementation(() => undefined)
    let bytes = 0
    const sha = runthere.snapshotCommit(repo)
    runthere.sendSnapshot(repo, 'project', 'PC1-branch', sha, null, {
      known: () => [base],
      copy: (file: string) => {
        bytes = fs.statSync(file).size
        return true
      },
    })
    quiet.mockRestore()
    expect(plan).toMatchObject({ sha, bytes, commits: { count: 2 } })
    expect(plan.changes.map((c) => [c.kind, c.path])).toEqual([['changed', 'a.txt'], ['new', 'new.bin']])
    expect(plan.largest[0]).toEqual({ path: 'new.bin', bytes: 5000 })
  })

  it('says so when there is no connection and still shows the local part (0); a long list is shortened, protection and size are printed', () => {
    for (let i = 0; i < 60; i += 1) write(`many/${i}.txt`, String(i))
    write('.env')
    const run = cli(['--dry-run'])
    expect(run.status).toBe(0)
    expect(run.stdout).toContain("remote machine not reachable")
    expect(run.stdout).toContain('0 changed, 61 new, 0 deleted')
    expect(run.stdout).toMatch(/\.\.\. and \d+ more files/)
    expect(run.stdout).toMatch(/TRANSFER WOULD BE BLOCKED[\s\S]*\.env/)
    expect(run.stdout).toContain('Package to be sent')
    expect(sh(repo, ['for-each-ref', runthere.SEND_REF_PREFIX])).toBe('')
  }, 60_000)
})

describe('runthere.cjs --collect: result files', () => {
  let tmp: string
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'runthere-collect-'))
  })
  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true })
  })

  type Entry = [name: string, body: string | Buffer, size?: number]
  /** Same as the package written by the remote script (uncompressed): [name length][name][size][content] … [0]. */
  const pack = (entries: Entry[], end = true) => {
    const parts = entries.flatMap(([name, body, size]) => {
      const text = Buffer.from(name)
      const content = Buffer.from(body as string)
      const head = Buffer.alloc(4)
      const length = Buffer.alloc(8)
      head.writeInt32LE(text.length)
      length.writeBigInt64LE(BigInt(size ?? content.length))
      return [head, text, length, content]
    })
    return Buffer.concat([...parts, Buffer.alloc(end ? 4 : 0)])
  }
  /** Chunks of `step` bytes, so that chunk borders fall everywhere. */
  async function* chunks(data: Buffer, step = 3) {
    for (let i = 0; i < data.length; i += step) yield data.subarray(i, i + step)
  }
  const LIMITS = { paths: ['report'], maxFiles: 10, maxBytes: 1000 }
  const unpack = (entries: Entry[], over = {}, end = true) => runthere.unpackResults(chunks(pack(entries, end)), path.join(tmp, 'dest'), { ...LIMITS, ...over })
  const listAll = (dir: string) => (fs.readdirSync(dir, { recursive: true }) as string[]).map((f) => f.replace(/\\/g, '/')).sort()

  it('a requested path is a relative path inside the copy only; ways out are usage errors', () => {
    expect(runthere.resultPaths(['./coverage/', 'test result\\\u0131\u011f \u015f', 'coverage', 'COVERAGE', 'coverage/lcov', 'files~1.txt'])).toEqual(['coverage', 'test result/\u0131\u011f \u015f', 'files~1.txt'])
    for (const bad of ['', ' ', '.', './', '..', '../x', 'a/../../x', 'a\\..\\b', 'a/./b', '/etc', '\\x', '\\\\srv\\share', '//srv/share', '\\\\?\\C:\\x', 'C:\\x', 'C:x', 'c:/x', '~', '~/x', '~bob/x',
      'a//b', 'a:stream', 'a*', 'a?', 'a|b', 'a<b', 'a"b', 'a\nb', 'a\u0000b', 'nul', 'a/CON', 'aux.txt', 'com1/x', 'LPT9.log', 'com\u00B9', 'a./b', 'a /b', '.git', 'a/.GIT/config']) {
      expect(() => runthere.resultPaths([bad])).toThrow('--collect')
      expect(() => runthere.parseArgs(['--collect', bad, 'npx', 'jest'])).toThrow('--collect')
      expect(() => runthere.normalizeConfig({ collect: [bad] })).toThrow('runthere.collect')
    }
    expect(() => runthere.resultPaths(Array.from({ length: 21 }, (_, i) => `y${i}`))).toThrow('at most 20')
  })

  it('the option repeats and needs a command; the setting\'s default and limits are validated; --route carries the option', () => {
    expect(runthere.parseArgs(['--collect', 'coverage', '--collect', 'a b', 'npx', 'jest', '--collect', 'x'])).toMatchObject({ collect: ['coverage', 'a b'], command: ['npx', 'jest', '--collect', 'x'] })
    expect(runthere.parseArgs(['npx', 'jest']).collect).toBeUndefined()
    expect(() => runthere.parseArgs(['--collect', 'coverage'])).toThrow('No command given')
    expect(() => runthere.parseArgs(['--collect', '--name', 'x', 'y'])).toThrow('--collect needs a value')
    expect(() => runthere.parseArgs(['--history', '--collect', 'coverage'])).toThrow('--collect')
    expect(runthere.normalizeConfig({})).toMatchObject({ collect: [], collectLimitMb: 200, collectLimitFiles: 5000 })
    for (const bad of [{ collect: 'coverage' }, { collect: [1] }, { collectLimitMb: 0 }, { collectLimitFiles: 1.5 }]) expect(() => runthere.normalizeConfig(bad)).toThrow('runthere.collect')

    const quiet = [jest.spyOn(console, 'log').mockImplementation(() => undefined), jest.spyOn(console, 'error').mockImplementation(() => undefined)]
    const remote = jest.fn(() => ({ code: 0, noConnection: false }))
    runthere.routeRun({ command: ['npx', 'jest'], collect: ['coverage', 'a b'] }, { strict: true, reachable: () => true, remote })
    expect(remote).toHaveBeenCalledWith(['--source', 'manual', '--collect', 'coverage', '--collect', 'a b', '--', 'npx', 'jest'], null)
    quiet.forEach((s) => s.mockRestore())
  })

  it('package is unpacked: non-ASCII names, names with spaces, an empty file, binary content byte for byte', async () => {
    const binary = Buffer.from(Array.from({ length: 256 }, (_, i) => i))
    expect(await unpack([['report/\u0131\u011f\u00fc\u015f\u00f6\u00e7 \u0130\u011e\u00dc\u015e\u00d6\u00c7/a b.bin', binary], ['report/empty \u015f.txt', ''], ['Report/中 ✓.txt', 'x']])).toEqual({ files: 3, bytes: 257 })
    expect(fs.readFileSync(path.join(tmp, 'dest', 'report', '\u0131\u011f\u00fc\u015f\u00f6\u00e7 \u0130\u011e\u00dc\u015e\u00d6\u00c7', 'a b.bin'))).toEqual(binary)
    expect(fs.readFileSync(path.join(tmp, 'dest', 'report', 'empty \u015f.txt'), 'utf8')).toBe('')
  })

  it('zip-slip: no name that can point outside the target is written, the package is rejected', async () => {
    fs.writeFileSync(path.join(tmp, 'victim.txt'), 'old')
    for (const bad of ['../victim.txt', 'report/../../victim.txt', 'report\\..\\..\\victim.txt', '/victim.txt', '\\victim.txt', 'C:/victim.txt', 'C:victim.txt', '//srv/share/x', '//?/C:/x', '~/x', 'report/./x', 'report//x',
      'report/', 'report/NUL', 'report/con.txt', 'report/x.', 'report/x ', 'report/a:b', 'report/a\u0000b', 'report/.git/config', 'other/x', 'reports/x', '']) {
      const before = listAll(tmp)
      expect(runthere.entryParts(bad, ['report'])).toBeNull()
      // an empty name means the end of the package, nothing is left to write
      if (bad !== '') await expect(unpack([[bad, 'evil']])).rejects.toThrow('package')
      expect(listAll(tmp).filter((f) => f !== 'dest')).toEqual(before.filter((f) => f !== 'dest'))
      expect(fs.readFileSync(path.join(tmp, 'victim.txt'), 'utf8')).toBe('old')
    }
  })

  it('an existing file is not overwritten; a package that is too large, incomplete, has extra data or is corrupt is rejected', async () => {
    await expect(unpack([['report/a', 'one'], ['report/a', 'two']])).rejects.toThrow('EEXIST')
    expect(fs.readFileSync(path.join(tmp, 'dest', 'report', 'a'), 'utf8')).toBe('one')
    await expect(unpack([['report/b', 'x', 1001]])).rejects.toThrow('limit')
    await expect(unpack([['report/c', 'x', -1]])).rejects.toThrow('package')
    await expect(unpack(Array.from({ length: 11 }, (_, i): Entry => [`report/n${i}`, '']))).rejects.toThrow('limit')
    await expect(unpack([['report/d', 'x', 5]])).rejects.toThrow('package')
    await expect(unpack([['report/e', 'x']], {}, false)).rejects.toThrow('incomplete')
    await expect(runthere.unpackResults(chunks(Buffer.concat([pack([]), Buffer.from('x')])), path.join(tmp, 'dest'), LIMITS)).rejects.toThrow('package')
    const badName = Buffer.concat([Buffer.from([2, 0, 0, 0, 0xff, 0xfe]), Buffer.alloc(12)])
    await expect(runthere.unpackResults(chunks(badName), path.join(tmp, 'dest'), LIMITS)).rejects.toThrow()
  })

  it('the target folder cannot be inside the repository being sent: a downloaded file would enter the next working tree', () => {
    const home = path.join(tmp, 'home')
    const repo = path.join(home, 'repo')
    fs.mkdirSync(repo, { recursive: true })
    expect(runthere.resultsDir('project', 'k1', repo, home)).toBe(path.join(home, 'runthere-results', 'project', 'k1'))
    expect(() => runthere.resultsDir('project', 'k1', home, home)).toThrow('repo')
  })
})

describe('runthere.cjs end-to-end time', () => {
  it('the sender\'s stages are contiguous; the start is converted to the remote clock with the clock read by the connection', () => {
    let now = 1_000_000
    const timer = runthere.jobTimer(now, () => now)
    now += 1500
    timer.mark('snapshot')
    now += 3000
    timer.mark('state')
    // the remote clock was read here: it is 7 s ahead
    const clock = { remoteMs: now + 7000, localMs: now }
    now += 500
    timer.mark('transfer')
    expect(timer.stages).toEqual({ snapshot: 1.5, state: 3, transfer: 0.5 })
    expect(runthere.senderTiming(timer, clock)).toEqual({ stages: timer.stages, remoteStartMs: 1_007_000 })
    expect(runthere.senderTiming(timer, null).remoteStartMs).toBeNull()
    expect(runthere.parseRemoteClock('FETCH ok\r\nCLOCK 1000000000123\r\n')).toBe(1000000000123)
    expect(runthere.parseRemoteClock('NO_BASE\r\n')).toBeNull()
  })

  it('the history table shows the total and the stages; an old line without the field reads as before', () => {
    const base = { computer: 'PC1', project: 'p', branch: 'd', commit: 'aaaaaaaa', command: 'npx jest', event: 'finished', exit: 0 }
    const table = runthere.formatHistory([
      { ...base, id: 'new', started: '2001-01-10T10:00:00Z', seconds: 65, total: 72.4, stages: { snapshot: 1.2, state: 3.4, transfer: 0.5, connection: 2.3, wait: 20, prepare: 5, command: 40 } },
      { ...base, id: 'old', started: '2001-01-09T10:00:00Z', seconds: 9, prepare: 2 },
    ], 'x').split('\n')
    expect(table.find((l: string) => l.startsWith('Started'))).toMatch(/Time\s+Total\s+Stages \(s\)\s+Result\s+Run ID$/)
    const fresh = table.find((l: string) => l.endsWith('new'))
    expect(fresh).toMatch(/1 min 5 s\s+1 min 12 s/)
    expect(fresh).toContain('snapshot 1.2 · state 3.4 · transfer 0.5 · connection 2.3 · wait 20 · prepare 5 · command 40')
    expect(table.find((l: string) => l.endsWith('old'))).toMatch(/9 s\s+-\s+-\s+passed\s+old$/)
  })
})

describe('runthere.cjs parallel sends', () => {
  let tmp: string
  let log: jest.SpyInstance
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'runthere-race-'))
    log = jest.spyOn(console, 'log').mockImplementation(() => undefined)
  })
  afterEach(() => {
    log.mockRestore()
    fs.rmSync(tmp, { recursive: true, force: true })
  })

  it('two nested sends with the same name do not overwrite each other\'s commit and bundle file; no temporary ref is left', () => {
    const repo = newRepo(path.join(tmp, 'repo'))
    const home = path.join(tmp, 'home')
    fs.mkdirSync(home)
    const copy = (localFile: string, remoteName: string) => {
      fs.copyFileSync(localFile, path.join(home, remoteName))
      return true
    }
    fs.writeFileSync(path.join(repo, 'a.txt'), 'A work\n')
    const shaA = runthere.snapshotCommit(repo)
    fs.writeFileSync(path.join(repo, 'a.txt'), 'B work\n')
    const shaB = runthere.snapshotCommit(repo)
    // While A asks the remote machine for its state, B is sent from start to end (two sessions in one worktree: same name)
    let sentB: ReturnType<typeof runthere.sendSnapshot> | undefined
    const sentA = runthere.sendSnapshot(repo, 'project', 'PC1-branch', shaA, null, {
      copy,
      known: () => {
        sentB = runthere.sendSnapshot(repo, 'project', 'PC1-branch', shaB, null, { copy, known: () => null })
        return null
      },
    })
    const heads = (file: string | null | undefined) => sh(repo, ['bundle', 'list-heads', path.join(home, String(file))])
    expect(sentA.bundleFile).not.toBe(sentB?.bundleFile)
    expect(heads(sentA.bundleFile)).toContain(shaA)
    expect(heads(sentB?.bundleFile)).toContain(shaB)
    expect(sh(repo, ['for-each-ref', runthere.SEND_REF_PREFIX])).toBe('')

    if (!IS_WINDOWS) return
    // each script runs its own commit
    const config = runthere.normalizeConfig({ install: [] })
    for (const [sent, sha, text] of [[sentA, shaA, 'A work'], [sentB, shaB, 'B work']] as const) {
      const run = runRemoteLocally(home, runthere.buildRemoteScript({
        folder: 'project', name: 'PC1-branch', sha, bundleFile: sent?.bundleFile, bundleRef: sent?.bundleRef, command: 'type a.txt', config, meta: { computer: 'PC1' },
      }))
      expect(run.status).toBe(0)
      expect(run.stdout).toContain(text)
      // the permanent ref stays under the same name (so that the next send is small), no temporary ref and bundle are left
      expect(sh(path.join(home, 'project'), ['rev-parse', `${runthere.SNAPSHOT_REF_PREFIX}PC1-branch`])).toBe(sha)
    }
    expect(sh(path.join(home, 'project'), ['for-each-ref', runthere.SEND_REF_PREFIX])).toBe('')
    expect(fs.readdirSync(home).filter((n) => n.endsWith('.bundle'))).toEqual([])
  }, 60_000)

  it('leftovers of an unfinished send: only its own prefix and older than 24 hours are deleted (local)', () => {
    const repo = newRepo(path.join(tmp, 'repo'))
    const head = sh(repo, ['rev-parse', 'HEAD'])
    const now = new Date(2001, 0, 10, 12, 0, 0)
    const refs = ['20010109-110000-aaaaaaaa', '20010110-110000-bbbbbbbb', 'made-by-hand'].map((id) => `${runthere.SEND_REF_PREFIX}${id}`)
    for (const ref of [...refs, 'refs/runthere/PC1-branch', 'refs/heads/20010109-110000-aaaaaaaa']) sh(repo, ['update-ref', ref, head])
    const dir = path.join(tmp, 'temp')
    fs.mkdirSync(dir)
    const old = new Date(now.getTime() - 25 * 3_600_000)
    for (const [name, when] of [['runthere-p-branch-20010109-110000-aaaaaaaa.bundle', old], ['runthere-p-backup.bundle', old], ['runthere-p-new.bundle', now], ['other.bundle', old], ['runthere-not.txt', old]] as const) {
      fs.writeFileSync(path.join(dir, name), 'x')
      fs.utimesSync(path.join(dir, name), when, when)
    }
    runthere.cleanStaleSends(repo, dir, now.getTime())
    expect(fs.readdirSync(dir).sort()).toEqual(['other.bundle', 'runthere-not.txt', 'runthere-p-backup.bundle', 'runthere-p-new.bundle'])
    const left = sh(repo, ['for-each-ref', '--format=%(refname)']).split('\n')
    expect(left).not.toContain(refs[0])
    expect(left).toEqual(expect.arrayContaining([refs[1], refs[2], 'refs/runthere/PC1-branch', 'refs/heads/20010109-110000-aaaaaaaa']))
  })
})

describe('runthere.cjs local git error', () => {
  const gitError = (stderr: string) => Object.assign(new Error('Command failed: git'), { stderr })
  it('a transient write error is retried after a short pause; a lasting or different error comes out as it is', () => {
    let calls = 0
    const flaky = (failures: number, text: string) => () => {
      calls += 1
      if (calls <= failures) throw gitError(text)
      return 'ok'
    }
    const busy = 'error: unable to write file .git/objects/ab/cd: Permission denied'
    expect(runthere.withGitRetry(flaky(2, busy), 1)).toBe('ok')
    expect(calls).toBe(3)
    calls = 0
    expect(() => runthere.withGitRetry(flaky(99, busy), 1)).toThrow('Command failed')
    expect(calls).toBe(4)
    calls = 0
    expect(() => runthere.withGitRetry(flaky(99, 'fatal: bad object HEAD'), 1)).toThrow('Command failed')
    expect(calls).toBe(1)
  })

  it('real process: if an object cannot be written, it is an infrastructure error (125) with its reason and does not look like a red test (1)', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'runthere-git-'))
    try {
      const repo = newRepo(path.join(tmp, 'repo'))
      fs.writeFileSync(path.join(repo, 'a.txt'), 'changed\n')
      const blob = sh(repo, ['hash-object', 'a.txt'])
      // a file in place of the object's folder: git cannot write that object
      fs.writeFileSync(path.join(repo, '.git', 'objects', blob.slice(0, 2)), '')
      const run = spawnSync(process.execPath, [path.resolve('runthere.cjs'), 'node', '-v'], { cwd: repo, encoding: 'utf8', env: { ...CLEAN_ENV, RUNTHERE_HOST: 'none.invalid' } })
      expect(run.status).toBe(runthere.INFRA_EXIT_CODE)
      expect(run.stderr).toMatch(/not the command's result.*(unable|insert|failed|error)/)
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  }, 60_000)
})

describe('runthere.cjs has the run started (decided by markers, not by the exit code)', () => {
  const TOKEN = 'abc123'
  /** node instead of ssh: runs the given code, its stderr is read together with the markers. */
  const runAs = (code: string) => runthere.runMarked(process.execPath, ['-e', code], TOKEN)
  const mark = (text: string) => `process.stderr.write(${JSON.stringify(`${text}\r\n`)});`
  let written: string
  let write: jest.SpyInstance
  beforeEach(() => {
    written = ''
    const real = fs.writeSync
    write = jest.spyOn(fs, 'writeSync').mockImplementation(((fd: number, data: Buffer) => {
      if (fd !== 2) return (real as (a: number, b: Buffer) => number)(fd, data)
      written += data.toString('utf8')
      return data.length
    }) as typeof fs.writeSync)
  })
  afterEach(() => {
    write.mockRestore()
  })

  it('255 without a marker = no connection was made', async () => {
    const res = await runAs("process.stderr.write('ssh: connect to host x port 22: Connection refused\\r\\n'); process.exitCode = 255")
    expect(res).toEqual({ status: 255, started: false, finished: null })
    expect(runthere.jobOutcome(res)).toEqual({ code: 255, state: 'no-connection' })
    expect(written).toContain('Connection refused')
  })

  it('the heartbeat line is not shown and does not change the result', async () => {
    const res = await runAs(`${mark(`RUNTHERE-STARTED ${TOKEN}`)}${mark(`RUNTHERE-BEAT ${TOKEN}`)} process.stderr.write('left ');${mark(`RUNTHERE-FINISHED ${TOKEN} 4`)} process.exitCode = 4`)
    expect(res).toEqual({ status: 4, started: true, finished: 4 })
    expect(written).toBe('left ')
  })

  it('the run started and the connection was lost before the end marker → unknown, separate code', async () => {
    const res = await runAs(`${mark(`RUNTHERE-STARTED ${TOKEN}`)} process.exitCode = 255`)
    expect(runthere.jobOutcome(res)).toEqual({ code: runthere.UNKNOWN_EXIT_CODE, state: 'unknown' })
    expect([0, 1, 2, 125, 255]).not.toContain(runthere.UNKNOWN_EXIT_CODE)
  })

  it('the command\'s own 255 stays 255; markers are not shown, other stderr passes byte for byte; a marker with another id does not count', async () => {
    const res = await runAs(`${mark(`RUNTHERE-STARTED ${TOKEN}`)} process.stderr.write('warning \u011f\u00fc\u015f ');${mark(`RUNTHERE-FINISHED ${TOKEN} 255`)} process.exitCode = 255`)
    expect(res).toEqual({ status: 255, started: true, finished: 255 })
    expect(runthere.jobOutcome(res)).toEqual({ code: 255, state: 'finished' })
    expect(written).toBe('warning \u011f\u00fc\u015f ')
    expect(await runAs(`${mark('RUNTHERE-STARTED other')} process.exitCode = 255`)).toMatchObject({ started: false })
  })

  it('if the connection is lost after the command finished but before the end marker, the command\'s code counts', async () => {
    const seen: number[] = []
    const res = await runthere.runMarked(process.execPath, ['-e', `${mark(`RUNTHERE-STARTED ${TOKEN}`)}${mark(`RUNTHERE-COMMAND ${TOKEN} 5`)} process.exitCode = 255`], TOKEN, undefined, (code: number) => seen.push(code))
    expect(seen).toEqual([5])
    expect(written).toBe('')
    expect(runthere.jobOutcome(res)).toMatchObject({ code: 5, state: 'finished', dropped: true })
    // once the end marker has arrived, it has the last word
    expect(runthere.jobOutcome({ status: 5, started: true, finished: 5, command: 5 })).toEqual({ code: 5, state: 'finished' })
  })

  it('if the connection is lost after the end marker, the command\'s code counts; an ssh that cannot start is an infrastructure error', async () => {
    expect(runthere.jobOutcome({ status: 255, started: true, finished: 0 })).toEqual({ code: 0, state: 'finished' })
    // ssh was killed: on Windows its code is 1 or 4294967295
    for (const status of [1, 4294967295]) {
      expect(runthere.jobOutcome({ status, started: true, finished: 0 })).toEqual({ code: 0, state: 'finished' })
      expect(runthere.jobOutcome({ status, started: false, finished: null })).toEqual({ code: runthere.INFRA_EXIT_CODE, state: 'infra' })
    }
    expect(runthere.jobOutcome({ status: 3, started: true, finished: 3 })).toEqual({ code: 3, state: 'finished' })
    // if the end marker says failure, a 0 from ssh does not make it a success; a 0 without a marker is no success either
    expect(runthere.jobOutcome({ status: 0, started: true, finished: runthere.INFRA_EXIT_CODE })).toEqual({ code: runthere.INFRA_EXIT_CODE, state: 'finished' })
    expect(runthere.jobOutcome({ status: 0, started: true, finished: null }).code).toBe(runthere.UNKNOWN_EXIT_CODE)
    expect(runthere.jobOutcome({ status: 0, started: false, finished: null }).code).toBe(runthere.INFRA_EXIT_CODE)
    const missing = await runthere.runMarked(path.join(os.tmpdir(), 'runthere-missing-program'), [], TOKEN)
    expect(runthere.jobOutcome(missing)).toEqual({ code: runthere.INFRA_EXIT_CODE, state: 'infra' })
  })

  ;(IS_WINDOWS ? it : it.skip)('the real wrapper on the remote machine: a script ending with 255 is "finished 255", one killed midway is "unknown"', async () => { // PowerShell 5.1 on Windows only; the pure decision runs everywhere above
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'runthere-wrap-'))
    try {
      const run = (body: string) => {
        fs.writeFileSync(path.join(dir, 'job.ps1'), body)
        const command = `Set-Location '${dir}'; ${runthere.remoteCommand('job.ps1', { token: TOKEN })}`
        return runthere.runMarked('powershell', ['-NoProfile', '-NonInteractive', '-Command', command], TOKEN)
      }
      expect(runthere.jobOutcome(await run('exit 255'))).toEqual({ code: 255, state: 'finished' })
      expect(fs.existsSync(path.join(dir, 'job.ps1'))).toBe(false)
      // if the inner powershell cannot start at all, the exit code is empty: infrastructure error, not 0
      const noShell = `$env:PATH = 'missing'; ${runthere.remoteCommand('job.ps1', { token: TOKEN })}`
      const unstarted = await runthere.runMarked('powershell', ['-NoProfile', '-NonInteractive', '-Command', noShell], TOKEN)
      expect(unstarted).toEqual({ status: runthere.INFRA_EXIT_CODE, started: true, finished: runthere.INFRA_EXIT_CODE })
      // the outer shell dies while the run is active (like a lost connection): no end marker arrives
      const killed = await run('$p = (Get-CimInstance Win32_Process -Filter "ProcessId=$PID").ParentProcessId; Stop-Process -Id $p -Force; exit 0')
      expect(killed).toMatchObject({ started: true, finished: null })
      expect(runthere.jobOutcome(killed).state).toBe('unknown')
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }, 60_000)
})

// the HostName of the ssh alias may stop resolving after a network change or resolve to a WSL address
describe('runthere.cjs ssh alias', () => {
  it('the environment variable comes first, otherwise the default alias', () => {
    expect(runthere.pickHost(undefined)).toBe('runthere')
    expect(runthere.pickHost('')).toBe('runthere')
    expect(runthere.pickHost('server.example')).toBe('server.example')
  })

  it('the environment variable is read at every call', () => {
    const before = process.env.RUNTHERE_HOST
    try {
      process.env.RUNTHERE_HOST = 'server.example'
      expect(runthere.hostName()).toBe('server.example')
      delete process.env.RUNTHERE_HOST
      expect(runthere.hostName()).toBe(runthere.DEFAULT_HOST)
    } finally {
      if (before === undefined) delete process.env.RUNTHERE_HOST
      else process.env.RUNTHERE_HOST = before
    }
  })
})

describe('runthere.cjs finding the address', () => {
  // The child runs a single ssh -G (~0.2 s); under load from parallel PowerShell tests it can take over 20 s
  const ADDRESS_CLI_TIMEOUT_MS = 60_000
  const NOW = Date.parse('2001-01-07T12:00:00Z')
  type Deps = Parameters<typeof runthere.pickAddress>[0]
  const base = (over: Partial<Deps>): Deps => ({
    target: 'work-pc', cache: null, extra: [], now: NOW, quick: false,
    resolve: async () => [], open: async () => false, verify: async () => false, scan: async () => [], ...over,
  })

  it('hostname is read in lower case from the ssh -G output; empty if there is no line', () => {
    expect(runthere.parseSshHostname('user builder\r\nhostname WORK-PC\r\nport 22\r\n')).toBe('work-pc')
    expect(runthere.parseSshHostname('port 22')).toBe('')
  })

  it('the scan skips virtual interfaces (WSL, VPN) and its own address', () => {
    const list = runthere.scanCandidates({
      'Wi-Fi': [{ family: 'IPv4', address: '192.0.2.5', internal: false }],
      'vEthernet (WSL)': [{ family: 'IPv4', address: '198.51.100.1', internal: false }],
      ExampleVPN: [{ family: 'IPv4', address: '203.0.113.2', internal: false }],
    })
    expect(list).toHaveLength(253)
    expect(list).not.toContain('192.0.2.5')
    expect(list.some((ip: string) => ip.startsWith('198.51.100.') || ip.startsWith('203.0.113.'))).toBe(false)
  })

  it('a freshly verified cached address is used without ssh verification if its port is open', async () => {
    const verify = jest.fn(async () => true)
    const cache = { address: '192.0.2.40', verifiedAt: new Date(NOW - 60_000).toISOString() }
    const found = await runthere.pickAddress(base({ cache, open: async (ip: string) => ip === '192.0.2.40', verify }))
    expect(found).toMatchObject({ address: '192.0.2.40', source: 'cache' })
    expect(verify).not.toHaveBeenCalled()
  })

  it('if the name resolves to a WSL address (port closed), the cached address is verified again and chosen', async () => {
    const found = await runthere.pickAddress(base({
      cache: { address: '192.0.2.77', verifiedAt: '2000-06-01T00:00:00Z' }, resolve: async () => ['198.51.100.9'],
      open: async (ip: string) => ip === '192.0.2.77', verify: async (ip: string) => ip === '192.0.2.77',
    }))
    expect(found).toMatchObject({ address: '192.0.2.77', source: 'cache', verifiedAt: new Date(NOW).toISOString() })
  })

  it('if none of the known addresses works, the network is scanned; a machine with an open port but the wrong identity is not chosen', async () => {
    const found = await runthere.pickAddress(base({
      scan: async () => ['192.0.2.2', '192.0.2.3'], open: async () => true, verify: async (ip: string) => ip === '192.0.2.3',
    }))
    expect(found).toMatchObject({ address: '192.0.2.3', source: 'network scan' })
  })

  it('gate mode (quick) does not scan the network; null if none works', async () => {
    const scan = jest.fn(async () => ['192.0.2.3'])
    expect(await runthere.pickAddress(base({ quick: true, scan }))).toBeNull()
    expect(scan).not.toHaveBeenCalled()
  })

  describe('HostName is a full domain name or .local', () => {
    type LocateDeps = Parameters<typeof runthere.locateHost>[0]
    const probe = (over: Partial<LocateDeps>) => {
      const deps = {
        target: 'work-pc.local', cache: null, extra: [], now: NOW, quick: true, resolve: jest.fn(async () => []),
        open: jest.fn(async () => false), report: jest.fn(async () => 'WORK-PC\r\n'), scan: jest.fn(async () => []), ...over,
      }
      return { deps, found: runthere.locateHost(deps) }
    }

    it('the machine tells its short name: it is the same machine if the first part of the domain name matches; another name or an empty answer does not match', () => {
      expect(runthere.isSameMachine('work-pc.local', 'WORK-PC\r\n')).toBe(true)
      expect(runthere.isSameMachine('runthere.home.lan.', 'RUNTHERE')).toBe(true)
      expect(runthere.isSameMachine('work-pc', 'WORK-PC')).toBe(true)
      expect(runthere.isSameMachine('runthere.home.lan', 'runthere.other.lan')).toBe(false)
      expect(runthere.isSameMachine('runthere.home.lan', 'RUNTHERE2')).toBe(false)
      expect(runthere.isSameMachine('runthere.home.lan', '')).toBe(false)
      expect(runthere.parseSshPort('hostname x\r\nport 2222\r\n')).toBe(2222)
      expect(runthere.parseSshPort('')).toBe(22)
    })

    it('if the domain name connects, it is used as it is: no verification and no scan', async () => {
      const { deps, found } = probe({ quick: false, open: async (address: string) => address === 'work-pc.local' })
      expect(await found).toEqual({ direct: true })
      expect(deps.report).not.toHaveBeenCalled()
      expect(deps.scan).not.toHaveBeenCalled()
    })

    it('if the domain name does not resolve, a known address is verified with the short name; if it resolves but is closed, ssh decides and nothing is reported as missing', async () => {
      const known = probe({ cache: { address: '192.0.2.77', verifiedAt: '2000-06-01T00:00:00Z' }, open: async (address: string) => address === '192.0.2.77' })
      expect(await known.found).toMatchObject({ address: '192.0.2.77' })
      expect(await probe({ resolve: async () => ['192.0.2.9'] }).found).toEqual({ direct: true })
      expect(await probe({}).found).toBeNull()
      expect(await probe({ target: 'work-pc', resolve: async () => ['192.0.2.9'] }).found).toBeNull()
    })

    ;(IS_WINDOWS ? it : it.skip)('gate end to end (fake ssh): with the machine up, heavy work is routed to it and nothing is reported as unreachable', async () => { // the fake ssh.exe is compiled on Windows only; the decision is tested everywhere above
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'runthere-domain-'))
      fs.writeFileSync(path.join(tmp, 'runthere.json'), GATE_SETTINGS)
      const server = net.createServer()
      await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve) })
      try {
        const { port } = server.address() as net.AddressInfo
        const env = fakeSsh(tmp, tmp, { hostname: 'work-pc...invalid', port, machine: 'WORK-PC' })
        const cache = path.join(tmp, '.runthere', 'address.json')
        fs.mkdirSync(path.dirname(cache), { recursive: true })
        fs.writeFileSync(cache, JSON.stringify({ host: 'runthere', address: '127.0.0.1', verifiedAt: '2000-06-01T00:00:00Z' }))
        const run = spawnSync(process.execPath, [path.resolve('runthere.cjs'), '--hook'], {
          input: JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'npx tsc --noEmit' }, cwd: tmp }), encoding: 'utf8',
          env: { ...env, USERPROFILE: tmp, RUNTHERE_GATE_COMPUTER: 'OFFICE-PC', RUNTHERE_HOST: 'runthere' },
        })
        expect(JSON.parse(run.stdout).hookSpecificOutput.permissionDecision).toBe('deny')
        expect(JSON.parse(fs.readFileSync(cache, 'utf8')).verifiedAt).not.toBe('2000-06-01T00:00:00Z')
      } finally {
        server.close()
        fs.rmSync(tmp, { recursive: true, force: true })
      }
    }, ADDRESS_CLI_TIMEOUT_MS)
  })

  it('with an alias that is its own name (test address) no search is made and the child process prints nothing', () => {
    const res = spawnSync(process.execPath, [path.join(__dirname, '..', '.', 'runthere.cjs'), '--find-address', '--quick'], {
      encoding: 'utf8', env: { ...process.env, RUNTHERE_HOST: 'runthere-none.invalid' }, stdio: ['ignore', 'pipe', 'pipe'],
    })
    expect(res.error).toBeUndefined()
    expect(res.status).toBe(0)
    expect(res.stdout).toBe('')
  }, ADDRESS_CLI_TIMEOUT_MS)
})

describe('runthere.cjs small fixes (pure parts)', () => {
  let tmp: string
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'runthere-small-'))
  })
  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true })
  })

  it('requested paths: only ASCII letter case is folded, a name NTFS keeps apart is not dropped; a dropped inner path is not forgotten', () => {
    expect(runthere.resultPaths(['\u0131\u015f\u0131k', 'I\u015eIK', 'ß', 'ss', 'a', 'A'])).toEqual(['\u0131\u015f\u0131k', 'I\u015eIK', 'ß', 'ss', 'a'])
    expect(runthere.entryParts('ß/x', ['ss'])).toBeNull()
    expect(runthere.parseArgs(['--collect', 'link', '--collect', 'link/a', '--collect', 'LINK', 'npx', 'jest'])).toMatchObject({ collect: ['link'], collectInner: ['link/a'] })
  })

  it('secret mask: npm_config__auth, -u in an array, sshpass, mysql -p and *_PASS; similar text stays intact', () => {
    const cases = [
      ['npm_config__auth=dG9rZW4= npm ci', 'npm_config__auth=*** npm ci'],
      ['["-u","usr:hidden"]', '["-u","usr:***"]'],
      ["['curl', '--user', 'usr:hid den']", "['curl', '--user', 'usr:***']"],
      ['"[\\"-u\\",\\"usr:hidden\\"]"', '"[\\"-u\\",\\"usr:***\\"]"'],
      ['sshpass -p hidden ssh a', 'sshpass -p *** ssh a'],
      ["sshpass -v -p'hid den' ssh a", 'sshpass -v -p*** ssh a'],
      ['["sshpass","-p","hidden","ssh"]', '["sshpass","-p","***","ssh"]'],
      ['mysql -u root -phidden db', 'mysql -u root -p*** db'],
      ['mysqldump.exe -e "a;b" -p"hid den" db', 'mysqldump.exe -e "a;b" -p*** db'],
      ['["mysql","-uroot","-phidden"]', '["mysql","-uroot","-p***"]'],
      ['PROXY_PASS=hidden x', 'PROXY_PASS=*** x'],
      ['{"SMTP_PASS": "hidden"}', '{"SMTP_PASS": "***"}'],
    ]
    for (const [text, masked] of cases) expect(runthere.maskSecrets(text)).toBe(masked)
    for (const text of ['docker run -u 1000:1000 x', '["docker","run","-u","node:node"]', '["-u","1000:1000"]', '["python","-u","C:\\\\a.py"]', '["x","-u","https://a.b"]', 'x --pass 3', 'x --pass=3 y',
      'mysql -u root -p db', 'mysql -h a --port 3306', 'docker run mysql -p 3306:3306', 'mysql x && mkdir -parents', 'tests_pass: true', 'tests_pass=true', 'proxy_pass http://a;', 'compass=north']) {
      expect(runthere.maskSecrets(text)).toBe(text)
    }
  })

  it('secret mask: a short number is kept only after --pass and --auth', () => {
    for (const [text, masked] of [['--password 123', '--password ***'], ['--password=123', '--password=***'], ['--token 42', '--token ***'], ['--token=42 y', '--token=*** y'], ['--api-key 999', '--api-key ***'],
      ['--secret 12', '--secret ***'], ['--db-pass 3', '--db-pass ***'], ['--pass 1234', '--pass ***']]) expect(runthere.maskSecrets(`x ${text}`)).toBe(`x ${masked}`)
    for (const text of ['--pass 3', '--pass=3 y', '--auth  7', '--no-auth 5', '--passWithNoTests 5', '--max-tokens 100', '--tokens 100', '--token-limit 50']) expect(runthere.maskSecrets(`x ${text}`)).toBe(`x ${text}`)
  })

  const reason = (command: string) => {
    fs.writeFileSync(path.join(tmp, 'runthere.json'), GATE_SETTINGS)
    return runthere.evaluateGate({ toolName: 'Bash', command, cwd: tmp }, { computer: 'DEV-PC', host: 'x', reachable: () => true, tool: 'x' })?.decision ?? null
  }

  // Spellings that Git Bash 5.2 runs (tried)
  it.each(['-oe pipefail -c', '-oeu pipefail -c', '+oe pipefail -c', '-Oe extglob -c', '-ce', '-ceo pipefail', '-oc pipefail', '-c -e', '-c --',
    '+c', '-c -', '-c +', '-oo pipefail errexit -c', '-coO pipefail extglob', '-norc -c', '-rcfile x -c', '--init-file x -c'])('gate: bash option bundles: %s', (options) => {
    expect(reason(`bash ${options} "npx tsc --noEmit"`)).toBe('deny')
    expect(reason(`bash ${options} "git status"`)).toBeNull()
  })

  it('gate: an argument of a script file does not count as a command, one of the shell does', () => {
    for (const command of ['bash scripts/run.sh -c "npx tsc --noEmit"', 'bash -e script.sh', 'bash -e script.sh -c "npx tsc --noEmit"', 'bash -- script.sh -c "npx tsc --noEmit"',
      'bash -norc script.sh "npx tsc --noEmit"', 'bash -o pipefail script.sh "npx tsc --noEmit"', 'bash -c']) expect([command, reason(command)]).toEqual([command, null])
    for (const command of ['bash -c "npx tsc --noEmit"', 'bash -euo pipefail -c "npx tsc --noEmit"', 'bash --rcfile x -lc "npx tsc --noEmit"']) expect([command, reason(command)]).toEqual([command, 'deny'])
  })

  it('an invalid option states its reason in one line and does not print the usage text', () => {
    const run = spawnSync(process.execPath, [path.resolve('runthere.cjs'), '--allow-secret', '*', 'node', '-v'], { encoding: 'utf8', env: CLEAN_ENV })
    expect(run.status).toBe(2)
    expect(run.stderr.trim().split('\n')).toHaveLength(1)
    expect(run.stderr).toMatch(/--allow-secret: "\*" .*too broad.*--help/)
  })

  it('--link-deps outside a repository: could not link, exit code of a tool failure', () => {
    const run = spawnSync(process.execPath, [path.resolve('runthere.cjs'), '--link-deps'], { cwd: tmp, encoding: 'utf8', env: CLEAN_ENV })
    expect(run.status).toBe(runthere.INFRA_EXIT_CODE)
    expect(run.stderr).toContain('could not link: ')
  })

  it('the name list made before the send equals the new files of the real send and writes no object', () => {
    const repo = newRepo(path.join(tmp, 'repo'))
    fs.writeFileSync(path.join(repo, '.gitignore'), '*.log\nskip/\n')
    for (const file of ['\u0131\u011f \u015f.pem', 'x.log', 'forced.log', 'added.key', 'hidden.key']) fs.writeFileSync(path.join(repo, file), file)
    fs.mkdirSync(path.join(repo, 'skip'))
    fs.writeFileSync(path.join(repo, 'skip', 'y.pem'), 'x')
    sh(repo, ['add', '-f', 'forced.log', 'added.key', 'hidden.key'])
    sh(repo, ['update-index', '--skip-worktree', 'hidden.key'])
    newRepo(path.join(repo, 'inner repo'))
    fs.mkdirSync(path.join(repo, 'sub'))
    const files = () => (fs.readdirSync(path.join(repo, '.git'), { recursive: true }) as string[]).sort()
    const before = files()
    const pending = runthere.pendingNewFiles(path.join(repo, 'sub'))
    expect(files()).toEqual(before)
    const changes = runthere.snapshotChanges(repo, runthere.snapshotCommit(repo)).filter((c) => c.kind === 'new' && !c.isLink).map((c) => c.path)
    expect([...pending].sort()).toEqual([...changes].sort())
    expect(pending).toEqual(expect.arrayContaining(['\u0131\u011f \u015f.pem', 'added.key']))
    expect(pending).not.toContain('hidden.key')
  })

  it('the dry run does not write to .git with a split index or an LFS setting either', () => {
    const repo = newRepo(path.join(tmp, 'repo'))
    sh(repo, ['config', 'core.splitIndex', 'true'])
    // like git-lfs: the clean filter puts the object into the lfs.storage folder
    fs.writeFileSync(path.join(tmp, 'filter.sh'), 'd=$(git config lfs.storage || echo .git/lfs); mkdir -p "$d"; cat > "$d/object"; echo marker\n')
    sh(repo, ['config', 'filter.lfs.clean', `sh "${path.join(tmp, 'filter.sh').replace(/\\/g, '/')}"`])
    fs.writeFileSync(path.join(repo, '.gitattributes'), '*.bin filter=lfs\n')
    fs.writeFileSync(path.join(repo, 'x.bin'), 'large')
    const files = () => (fs.readdirSync(path.join(repo, '.git'), { recursive: true }) as string[]).sort()
    const before = files()
    runthere.previewSend(repo, 'project', 'PC1-branch', null, { known: () => [] })
    expect(files()).toEqual(before)
  })

  it('line: the branch name; the commit on a detached HEAD', () => {
    expect(runthere.branchLine('release/x', SHA)).toBe('release/x')
    expect(runthere.branchLine('HEAD', SHA)).toBe(`HEAD@${SHA}`)
  })

  it('two names that differ only in letter case do not overwrite each other on Windows; a target that leads into the repository through a link is refused', async () => {
    const entry = (name: string) => {
      const head = Buffer.alloc(4)
      head.writeInt32LE(name.length)
      const size = Buffer.alloc(8)
      size.writeBigInt64LE(BigInt(1))
      return Buffer.concat([head, Buffer.from(name), size, Buffer.from(name.slice(-1))])
    }
    async function* source() {
      yield Buffer.concat([entry('report/a'), entry('report/A'), Buffer.alloc(4)])
    }
    const dest = path.join(tmp, 'dest')
    const got = runthere.unpackResults(source(), dest, { paths: ['report'], maxFiles: 9, maxBytes: 99 })
    if (IS_WINDOWS) await expect(got).rejects.toThrow('EEXIST')
    else expect(await got).toEqual({ files: 2, bytes: 2 })
    expect(fs.readFileSync(path.join(dest, 'report', 'a'), 'utf8')).toBe('a')

    const repo = path.join(tmp, 'repo')
    fs.mkdirSync(path.join(repo, 'inside'), { recursive: true })
    fs.symlinkSync(path.join(repo, 'inside'), path.join(tmp, 'runthere-results'), 'junction')
    expect(() => runthere.resultsDir('project', 'k1', repo, tmp)).toThrow('repo')
  })

  it('package marker: a line with another id is the command\'s output, a corrupt summary does not fail the run', async () => {
    const written: string[] = []
    const spy = jest.spyOn(fs, 'writeSync').mockImplementation(((_: number, data: Buffer) => written.push(String(data))) as unknown as typeof fs.writeSync) // writeSync is overloaded, the fake has a single form
    const text = 'RUNTHERE-PACKAGE fake {"files":9}\nRUNTHERE-PACKAGE k1 {broken}\nRUNTHERE-FINISHED k1 0\n'
    const run = await runthere.runMarked(process.execPath, ['-e', `process.stderr.write(${JSON.stringify(text)})`], 'k1')
    spy.mockRestore()
    expect(run).toMatchObject({ finished: 0, package: { error: expect.any(String) } })
    expect(written.join('')).toBe('RUNTHERE-PACKAGE fake {"files":9}\n')
  })
})
