import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import * as runthere from '../runthere.cjs'
import { CLEAN_ENV, IS_WINDOWS, PARALLEL_RUN_TIMEOUT_MS, connectLab, type FakeMachine } from './helpers/runthere-test-helpers'

/** runthere.cjs --setup: connects this computer to the remote machine. */

const USER = 'Jane Doe'
const ADDRESS = '192.0.2.5'
const TARGET = `${USER}@${ADDRESS}`
const KEY_HEAD = Buffer.from('\0\0\0\x0bssh-ed25519\0\0\0 ', 'latin1')
/** A public key in the valid form (base64); `fill` tells them apart. */
const keyOf = (fill: number) => Buffer.concat([KEY_HEAD, Buffer.alloc(32, fill)]).toString('base64')

describe('--setup (pure parts)', () => {
  const parse = (...args: string[]) => runthere.parseArgs(args)

  it('option: the target is optional and may stand anywhere; combines with --dry-run and --yes', () => {
    expect(parse('--setup')).toMatchObject({ connect: true, target: undefined, yes: false, preview: false, command: [] })
    for (const args of [['--setup', TARGET, '--dry-run', '--yes'], ['--setup', '--yes', TARGET, '--dry-run'], ['--dry-run', '--yes', '--setup', TARGET]]) {
      expect(parse(...args)).toMatchObject({ connect: true, target: { user: USER, address: ADDRESS }, yes: true, preview: true, command: [] })
    }
    expect(() => parse('--setup', 'a@b', 'npm', 't')).toThrow('--setup takes no command')
    expect(() => parse('--yes', 'npx', 'tsc')).toThrow('--yes is only used together with --setup')
    // An argument of the command itself is not an option of the tool
    expect(parse('npx', 'x', '--setup')).toMatchObject({ connect: false, command: ['npx', 'x', '--setup'] })
  })

  it('target: letters, digits, space, . _ - and DOMAIN\\account pass; a name or IPv4', () => {
    const cases: Array<[string, string, string]> = [
      ['bob@198.51.100.7', 'bob', '198.51.100.7'], ['Zoë Åke@PC-1', 'Zoë Åke', 'PC-1'], ['DOMAIN\\jane.doe@pc_1.home.lan', 'DOMAIN\\jane.doe', 'pc_1.home.lan'], ['a-b_c@x', 'a-b_c', 'x'],
    ]
    for (const [text, user, address] of cases) expect(runthere.parseTarget(text)).toEqual({ user, address })
  })

  it.each([
    '', 'bob', '@198.51.100.7', 'bob@', '-oProxyCommand=x@198.51.100.7', 'a -b@198.51.100.7', 'a@-oProxyCommand=x', 'a"b@x', "a'b@x", 'a%u@x', 'a@%h', 'a\nUser b@x', 'a@x\nPort 1', 'a@x y', 'a\tb@x',
    ' a@x', 'a @x', 'DOMAIN\\@x', 'A\\B\\c@x', 'a@1.2.3', 'a@1.2.3.256', 'a@fe80::1', 'a@x.', 'a;b@x', 'a@x#', 'a#@x', '*@x', 'a@*',
  ])('target is rejected: %j', (text) => {
    expect(() => runthere.parseTarget(text)).toThrow('--setup')
  })

  it('the alias is just as strict: a pattern, an account, a space and a leading - are rejected', () => {
    expect(runthere.checkedAlias('work-box.lan')).toBe('work-box.lan')
    for (const alias of ['*', 'a b', 'bob@x', '-F', 'a%h', 'a\nb', '!x', 'a?']) expect(() => runthere.checkedAlias(alias)).toThrow('alias')
  })

  it('alias state from the answer of ssh -G: missing, same, new address, other account', () => {
    const resolved = runthere.parseResolved('host runthere\r\nuser Jane Doe\r\nhostname pc-1\r\nport 22\r\nidentityfile ~/.ssh/a\r\nidentityfile ~/.ssh/b\r\nproxyjump gate\r\nhostkeyalias runthere\r\n')
    expect(resolved).toEqual({ user: 'Jane Doe', address: 'pc-1', port: '22', jump: 'gate', keyAlias: 'runthere', identityFiles: ['~/.ssh/a', '~/.ssh/b'] })
    const state = (text: string | null, isDefined = true) => runthere.aliasState(isDefined, resolved, text && runthere.parseTarget(text))
    expect([state('Jane Doe@pc-1', false), state(null), state('jane doe@PC-1'), state('Jane Doe@198.51.100.7'), state('other@pc-1')]).toEqual(['missing', 'same', 'same', 'address', 'account'])
  })

  it('the block of the tool is recognized by its marker; a block changed by hand, without the marker, with several names or a second block is not its own', () => {
    const block: string[] = runthere.aliasBlock('runthere', runthere.parseTarget(TARGET))
    expect(block).toEqual(['# runthere --setup', 'Host runthere', '  HostName 192.0.2.5', '  User "Jane Doe"', '  IdentityFile ~/.ssh/runthere_ed25519', '  IdentitiesOnly yes', '  HostKeyAlias runthere'])
    expect(runthere.aliasBlock('runthere', runthere.parseTarget('DOMAIN\\bob@x'))[3]).toBe('  User DOMAIN\\bob')
    const find = (lines: string[], eol = '\n') => runthere.findAliasBlock(lines.join(eol), 'runthere')
    expect(find(['Host a', '  User b', '', ...block], '\r\n')).toEqual({ line: 5, hostNameLine: 6, userLine: 7, isOwn: true })
    expect(find([...block, 'Match all', '  HostName x'])?.hostNameLine).toBe(3)
    expect(find(['Host a', '  HostName b'])).toBeNull()
    for (const other of [block.slice(1), block.slice(0, -1), block.map((l) => (l === 'Host runthere' ? 'Host other runthere' : l)), ['Host runthere', '  User x', ...block], block.filter((l) => !l.includes('HostName'))]) {
      expect(find(other)?.isOwn).toBe(false)
    }
  })

  it('appended bytes keep the line ending and close an open last line; when HostName changes all other bytes stay the same', () => {
    const added = (before: string | null) => runthere.blockBytes(before === null ? null : Buffer.from(before, 'latin1'), ['x', 'y']).toString()
    expect([added(null), added(''), added('a\n'), added('a'), added('a\r\nb'), added('a\r\n')]).toEqual(['x\ny\n', 'x\ny\n', '\nx\ny\n', '\n\nx\ny\n', '\r\n\r\nx\r\ny\r\n', '\r\nx\r\ny\r\n'])
    const before = Buffer.from('# \xfe\xff not\r\nHost runthere\r\n\tHostName = old  \r\nHostName old\n', 'latin1')
    expect(runthere.replaceHostName(before, 3, '198.51.100.7').toString('latin1')).toBe('# \xfe\xff not\r\nHost runthere\r\n\tHostName = 198.51.100.7  \r\nHostName old\n')
  })

  it('the public key is a single ssh-ed25519 line only; an unusual character in the comment does not reach the remote machine', () => {
    const base64 = keyOf(7)
    expect(runthere.parsePublicKey(`ssh-ed25519 ${base64} bob@pc\r\n`)).toEqual({ base64, line: `ssh-ed25519 ${base64} bob@pc` })
    expect(runthere.parsePublicKey(`ssh-ed25519 ${base64}`)).toEqual({ base64, line: `ssh-ed25519 ${base64}` })
    expect(runthere.parsePublicKey(`ssh-ed25519 ${base64} a'; Remove-Item x; '\u015f`)?.line).toMatch(/^ssh-ed25519 \S+ [\w.@-]+$/)
    expect(runthere.parsePublicKey(`ssh-ed25519 ${base64} ${'y'.repeat(90)}`)?.line).toBe(`ssh-ed25519 ${base64} ${'y'.repeat(64)}`)
    for (const text of ['', `ssh-rsa ${base64}`, `ssh-ed25519 ${base64}\nssh-ed25519 ${base64}`, `ssh-ed25519 ${base64.slice(4)}`, `ssh-ed25519 ${'A'.repeat(68)}`, `command="x" ssh-ed25519 ${base64}`]) {
      expect(runthere.parsePublicKey(text)).toBeNull()
    }
  })

  it('the remote line fits both login shells: one program, no quotes, below the limit even for the longest key; the script is ASCII', () => {
    const key = { base64: `${keyOf(1).slice(0, 25)}${'+'.repeat(43)}`, line: '' }
    key.line = `ssh-ed25519 ${key.base64} ${'y'.repeat(64)}`
    expect(runthere.remoteKeyCommand(key)).toMatch(/^powershell -NoProfile -NonInteractive -EncodedCommand [A-Za-z0-9+/=]+$/)
    expect(runthere.remoteKeyCommand(key).length).toBeLessThan(runthere.MAX_COMMAND_LINE)
    expect(runthere.buildKeyScript(key)).toMatch(/^[\x0A\x20-\x7E]*$/)
    // A case-insensitive -replace would break the answer "ADDED" on a Windows with a Turkish locale
    expect(runthere.buildKeyScript(key)).not.toContain(' -replace ')
  })

  it('remote answer and login result: read from between greeting text; an unknown reason counts as "unreachable"', () => {
    expect(runthere.parseKeyAnswer('welcome\r\nADDED\r\n')).toEqual({ state: 'ADDED', reason: '' })
    expect(runthere.parseKeyAnswer('ERROR Access is denied\r\n')).toEqual({ state: 'ERROR', reason: 'Access is denied' })
    expect(runthere.parseKeyAnswer('PREFIXED\r\n').state).toBe('PREFIXED')
    expect(runthere.parseKeyAnswer('ADDEDLY\n').state).toBe('')
    expect(runthere.parseKeyAnswer('UNTRUSTED S-1-1-0 S-1-5-19\r\n')).toEqual({ state: 'UNTRUSTED', reason: 'S-1-1-0 S-1-5-19' })
    const cases: Array<[number | null, string, string]> = [
      [0, '', 'ok'], [1, '', 'ok'], [255, '@ WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED! @\nHost key verification failed.', 'other-machine'],
      [255, 'No ED25519 host key is known for runthere and you have requested strict checking.', 'unrecognized'], [255, 'a@b: Permission denied (publickey).', 'refused'],
      [255, 'ssh: connect to host x port 22: Connection refused', 'unreachable'], [255, '', 'unreachable'], [null, '', 'unreachable'],
      [0xC0000005, '', 'unreachable'], // ssh crashed (Windows)
    ]
    for (const [status, stderr, outcome] of cases) expect(runthere.loginOutcome(status, stderr)).toBe(outcome)
  })

  it('only an explicit yes is an approval; the plan writes "already done" for a finished step', () => {
    expect(['y', 'Y\r\n', ' yes '].map(runthere.isYes)).toEqual([true, true, true])
    expect(['', '\r\n', 'h', 'nope', 'ee', 'e h'].map(runthere.isYes)).toEqual([false, false, false, false, false, false])
    const text = runthere.formatConnectPlan({ alias: 'runthere', target: runthere.parseTarget(TARGET), steps: [['key', 'missing', null], ['settings', 'missing', 'to be added']], added: ['Host runthere'] })
    expect(text).toBe('Connection plan (alias: runthere, target: Jane Doe@192.0.2.5)\n  key: already done\n  settings: missing → to be added\n  Lines to be appended to ~/.ssh/config:\n    Host runthere')
  })
})

// The fake ssh.exe and the PowerShell 5.1 of the remote script exist on Windows only (on Linux the pure parts are enough).
const describeWindows = IS_WINDOWS ? describe : describe.skip // test skip allowed: the fake .exe and PowerShell 5.1 run on Windows only; the decisions are tested everywhere above
describeWindows('--setup end to end (fake ssh, temporary home folder)', () => {
  jest.setTimeout(PARALLEL_RUN_TIMEOUT_MS)
  let lab: ReturnType<typeof connectLab>
  beforeAll(() => { lab = connectLab((built) => expect(built.stderr).toBe('')) })
  afterAll(() => lab.remove())
  beforeEach(() => {
    lab.reset()
    lab.setMachines({ [ADDRESS]: machine() })
  })

  const machine = (over: Partial<FakeMachine> = {}): FakeMachine => ({ id: 'M1', user: USER, keys: [], ...over })
  const connect = (over: Record<string, string | undefined> = {}, target = TARGET) => lab.run(['--setup', target, '--yes'], over)
  /** The fake machine at the address; the test fails if there is none. */
  const remote = () => {
    const found = lab.machines()[ADDRESS]
    if (!found) throw new Error('fake machine missing')
    return found
  }
  const config = () => fs.readFileSync(lab.file('config'), 'latin1')
  const writeConfig = (text: string) => {
    fs.mkdirSync(lab.sshDir, { recursive: true })
    fs.writeFileSync(lab.file('config'), text, 'latin1')
  }
  const BLOCK = ['# runthere --setup', 'Host runthere', `  HostName ${ADDRESS}`, `  User "${USER}"`, '  IdentityFile ~/.ssh/runthere_ed25519', '  IdentitiesOnly yes', '  HostKeyAlias runthere', ''].join('\n')
  const backups = () => fs.readdirSync(lab.sshDir).filter((name) => name.startsWith('config.backup-'))
  /** Connections that can ask a question: the call that puts the key on the remote machine. */
  const asking = () => lab.calls().filter((call) => call.at(-1)?.includes('-EncodedCommand'))
  const connections = () => lab.calls().filter(([program, first = '']) => program === 'ssh' && !['-V', '-G'].includes(first))
  /** A ready local key pair. → base64 */
  const writeKey = () => {
    fs.mkdirSync(lab.sshDir, { recursive: true })
    fs.writeFileSync(lab.file('runthere_ed25519'), `PRIVATE ${keyOf(5)}\n`)
    fs.writeFileSync(lab.file('runthere_ed25519.pub'), `ssh-ed25519 ${keyOf(5)} a\n`)
    return keyOf(5)
  }
  /** A script preloaded into the process of the tool (an injected error or an observation). */
  const preload = (code: string) => {
    const file = path.join(lab.lab, 'on.cjs')
    fs.writeFileSync(file, code)
    return ['--require', file]
  }
  /** Writing to the configuration file fails after `bytes` bytes (full disk); after: later writes fail too. */
  const brokenWrite = (name: 'appendFileSync' | 'writeFileSync', bytes: number, after = false) => preload(`const fs = require('fs'), real = fs.${name}, isConfig = (f) => /[\\\\/]config$/.test(String(f)); let isBroken = false
const stop = () => { throw Object.assign(new Error("ENOSPC: no space left on device, open '" + require('os').homedir() + "'"), { code: 'ENOSPC' }) }
fs.${name} = (f, data, ...rest) => { if (!isConfig(f) || isBroken) return isConfig(f) && ${after} ? stop() : real(f, data, ...rest); isBroken = true; real(f, Buffer.from(data).subarray(0, ${bytes})); stop() }
if (${after}) { const cut = fs.truncateSync; fs.truncateSync = (f, ...rest) => isConfig(f) ? stop() : cut(f, ...rest) }`)

  it('the first run connects the two computers and the check returns 0; a second run changes nothing', () => {
    const first = connect()
    expect([first.status, first.stderr]).toEqual([0, ''])
    expect(config()).toBe(BLOCK)
    expect(remote().keys).toHaveLength(1)
    expect(first.stdout).toContain('summary:')
    expect(fs.readdirSync(lab.sshDir).sort()).toEqual(['config', 'known_hosts', 'runthere_ed25519', 'runthere_ed25519.pub'])

    const before = [lab.snapshot(), lab.machines()]
    lab.clearLog()
    for (const args of [['--setup', TARGET, '--yes'], ['--setup']]) {
      const again = lab.run(args)
      // If login already works it is not known with which key: the key is not reported as "already done"
      expect([again.status, again.stdout.match(/^.*already done/gm)]).toEqual([0, ['  passwordless login: already done', '  ssh configuration: already done']])
    }
    expect([lab.snapshot(), lab.machines()]).toEqual(before)
    expect(asking()).toEqual([])
  })

  it('if a key will go to the remote side, the plan says the reach of the shared administrator file before the approval', () => {
    const note = 'gives login to ALL administrator accounts'
    const preview = lab.run(['--setup', TARGET, '--dry-run'])
    expect([preview.status, preview.stdout.includes(note), lab.snapshot()]).toEqual([0, true, {}])
    const first = connect()
    expect([first.status, first.stdout.includes('The key was added to the remote machine, passwordless login works.')]).toEqual([0, true])
    // No key goes to the remote side, so no warning either
    expect(connect().stdout).not.toContain(note)
  })

  it('an alias that works with another key: no success is claimed for the key, and no key file is created', () => {
    writeConfig(`Host runthere\n  HostName ${ADDRESS}\n  User "${USER}"\n  IdentityFile ~/.ssh/old\n`)
    fs.writeFileSync(lab.file('old'), `PRIVATE ${keyOf(6)}\n`)
    fs.writeFileSync(lab.file('known_hosts'), `${ADDRESS} M1\n`)
    lab.setMachines({ [ADDRESS]: machine({ keys: [keyOf(6)] }) })
    const run = connect()
    expect([run.status, run.stdout.includes('key of this computer'), /login with the key/i.test(run.stdout), fs.existsSync(lab.file('runthere_ed25519'))]).toEqual([0, false, false, false])
  })

  it('the plan shows the address that will really be connected to: the one from the environment variable if it overrides the configuration; the known_hosts hint too', () => {
    writeConfig(`Host runthere\n  HostName 192.0.2.99\n  User "${USER}"\n  IdentityFile ~/.ssh/runthere_ed25519\n`)
    const args = ['--setup', '--dry-run']
    fs.writeFileSync(lab.file('known_hosts'), `${ADDRESS} OTHER\n`)
    expect(lab.run(args, { RUNTHERE_ADDRESS: ADDRESS }).stderr).toContain(`ssh-keygen -R ${ADDRESS}\n`)
    fs.writeFileSync(lab.file('known_hosts'), `${ADDRESS} M1\n`)
    const run = lab.run(args, { RUNTHERE_ADDRESS: ADDRESS })
    expect([run.status, run.stdout.split('\n')[0]]).toEqual([0, `Connection plan (alias: runthere, target: ${TARGET})`])
  })

  it('if the ssh configuration redirects the given target to another address it stops before the approval: no connection, no key (2)', () => {
    lab.setMachines({ [ADDRESS]: machine(), '10.0.0.9': machine({ id: 'M2' }) })
    writeConfig(`Host ${ADDRESS}\n  HostName 10.0.0.9\n`)
    const before = lab.snapshot()
    const run = connect()
    expect([run.status, run.stdout, connections(), lab.snapshot()]).toEqual([2, '', [], before])
    expect(run.stderr).toContain(`--setup ${USER}@10.0.0.9`)
    // A target that would stop again is not suggested: IPv6 and a name that is itself redirected (such as "HostName %h.home.lan")
    for (const text of [`Host ${ADDRESS}\n  HostName fe80::1\n`, `Host ${ADDRESS}\n  HostName pc-1.home\nHost pc-1.home\n  HostName pc-1.home.home\n`]) {
      writeConfig(text)
      const stopped = connect()
      expect([stopped.status, stopped.stderr.includes('--setup'), stopped.stderr.includes('fix that HostName line')]).toEqual([2, false, true])
    }
  })

  it('if the shared file on the remote side cannot be trusted it stops: the configuration is unchanged, the commands to check and fix are printed', () => {
    lab.setMachines({ [ADDRESS]: machine({ reply: 'UNTRUSTED S-1-5-19 S-1-1-0 "&calc' }) })
    const run = connect()
    expect([run.status, fs.existsSync(lab.file('config')), connections().length]).toEqual([255, false, 1])
    for (const text of ['(S-1-5-19, S-1-1-0)', 'The file was not touched', 'delete the lines you do not know', '/setowner "*S-1-5-32-544"', '/remove "*S-1-1-0"']) expect(run.stderr).toContain(text)
    expect(run.stderr).not.toMatch(/calc|PublicKeyFile/)
  })

  it('the user confirms the host key; ask is passed explicitly, and after a refusal nothing is left behind', () => {
    writeConfig('Host *\n  StrictHostKeyChecking no\n')
    const before = config()
    const refused = connect({ FAKE_ANSWER: 'no' })
    expect([refused.status, config(), backups()]).toEqual([255, before, []])
    expect([fs.existsSync(lab.file('known_hosts')), remote().keys]).toEqual([false, []])
    expect(refused.stdout).toContain('compare the fingerprint with the one on the screen of the remote machine')
    expect(asking()).toHaveLength(1)
    expect(asking()[0]).toEqual(expect.arrayContaining(['StrictHostKeyChecking=ask', 'HostKeyAlias=runthere', 'IdentitiesOnly=yes', 'VerifyHostKeyDNS=no', '-n']))
    // A shared connection does not prove the login; every connection that asks no question rejects an unknown machine
    // ... and the LogLevel of the configuration cannot swallow the message the reason is read from
    for (const call of connections()) expect(call).toEqual(expect.arrayContaining(['ControlPath=none', 'LogLevel=ERROR']))
    for (const call of connections()) expect(call.filter((arg) => arg.startsWith('StrictHostKeyChecking='))).toEqual([asking().some((a) => a.join() === call.join()) ? 'StrictHostKeyChecking=ask' : 'StrictHostKeyChecking=yes'])
  })

  it('the reason is reported correctly and the setup goes on even with LogLevel QUIET in the configuration', () => {
    writeKey()
    writeConfig('Host *\n  LogLevel QUIET\n')
    expect(connect({}, `${USER}@192.0.2.99`).stderr).toContain('cannot be reached')
    const run = connect({ FAKE_PASSWORD: 'wrong' })
    expect([run.status, run.stderr.includes('did not accept')]).toEqual([255, true])
    expect(connect().status).toBe(0)
  })

  it('the created key has no passphrase; an existing key is read without a question', () => {
    /** The value of the option `flag` in the calls of ssh-keygen with `mode`. */
    const values = (mode: string, flag: string) => lab.calls().filter((call) => call[0] === 'ssh-keygen' && call.includes(mode)).map((call) => call[call.indexOf(flag) + 1])
    expect([connect().status, values('-t', '-N')]).toEqual([0, ['']])
    writeConfig('')
    expect([lab.run(['--setup', TARGET, '--dry-run']).status, values('-y', '-P')]).toEqual([0, ['']])
  })

  it('with an existing key and a machine that is unreachable or another one: no ssh that asks is opened, nothing is written', () => {
    const expectStop = (message: string, target = TARGET) => {
      lab.clearLog()
      const before = lab.snapshot()
      const run = connect({}, target)
      expect([run.status, run.stderr.includes(message) ? message : run.stderr]).toEqual([255, message])
      expect(run.stderr).toContain('Nothing changed')
      expect([asking(), lab.snapshot()]).toEqual([[], before])
    }
    writeKey()
    expectStop('cannot be reached', `${USER}@192.0.2.99`)
    fs.writeFileSync(lab.file('known_hosts'), 'runthere OTHER\n')
    expectStop('ssh-keygen -R runthere')
    // With the alias already set up
    fs.rmSync(lab.file('known_hosts'))
    expect(connect().status).toBe(0)
    lab.setMachines({ [ADDRESS]: machine({ id: 'M2' }) })
    expectStop('ssh-keygen -R runthere')
    lab.setMachines({})
    expectStop('cannot be reached')
  })

  it('if the alias uses another key and login fails it is not touched: the line to add is named (2)', () => {
    writeConfig(`# note\nHost other runthere\n  HostName ${ADDRESS}\n  User "${USER}"\n  IdentityFile ~/.ssh/old\n`)
    fs.writeFileSync(lab.file('old'), `PRIVATE ${keyOf(6)}\n`)
    fs.writeFileSync(lab.file('known_hosts'), `${ADDRESS} M1\n`)
    const before = lab.snapshot()
    const run = connect()
    expect([run.status, asking(), lab.snapshot()]).toEqual([2, [], before])
    expect(run.stderr).toContain('add this line to the section in ~/.ssh/config line 2: IdentityFile ~/.ssh/runthere_ed25519')
  })

  it('an unsuitable alias (RUNTHERE_HOST) returns 2 before ssh is started', () => {
    for (const alias of ['*', '-oProxyCommand=x']) {
      const run = connect({ RUNTHERE_HOST: alias })
      expect([run.status, lab.calls(), lab.snapshot()]).toEqual([2, [], {}])
      expect(run.stderr).toContain('is not a suitable alias')
    }
  })

  it('if the check reports ERROR, --setup does not return 0', () => {
    lab.setMachines({ [ADDRESS]: machine({ shell: 'SHELL:Windows_NT:' }) })
    const run = connect()
    expect([run.status, /^ERROR remote\.shell/m.test(run.stdout)]).toEqual([runthere.INFRA_EXIT_CODE, true])
  })

  it('a key with a prefix (command=) on the remote machine: warns if login works, otherwise gives the reason', () => {
    lab.setMachines({ [ADDRESS]: machine({ keys: [writeKey()], reply: 'PREFIXED' }) })
    const works = connect()
    expect([works.status, works.stderr.includes('WARNING: The key is in the remote file with a special option')]).toEqual([0, true])
    lab.reset()
    lab.setMachines({ [ADDRESS]: machine({ reply: 'PREFIXED' }) })
    const fails = connect()
    expect([fails.status, fails.stderr.includes('remove the prefix by hand on the remote machine')]).toEqual([255, true])
  })

  it('with no key yet and the name stored for another machine it suggests deleting the old entry, not carrying the key over', () => {
    fs.mkdirSync(lab.sshDir)
    fs.writeFileSync(lab.file('known_hosts'), 'runthere OTHER\n')
    const run = connect()
    expect([run.status, run.stderr.includes('ssh-keygen -R runthere'), run.stderr.includes('PublicKeyFile')]).toEqual([255, true, false])
  })

  it('half a key, a mismatched pair and a key with a passphrase: it stops, the files stay the same, no connection is opened', () => {
    const [one, two] = [keyOf(1), keyOf(2)]
    const cases: Array<[Record<string, string>, string]> = [
      [{ runthere_ed25519: `PRIVATE ${one}` }, 'runthere_ed25519.pub missing'],
      [{ 'runthere_ed25519.pub': `ssh-ed25519 ${one} a` }, 'runthere_ed25519 missing'],
      [{ runthere_ed25519: `PRIVATE ${one}`, 'runthere_ed25519.pub': `ssh-ed25519 ${two} a` }, 'are not parts of the same key'],
      [{ runthere_ed25519: `PRIVATE ${one} LOCKED`, 'runthere_ed25519.pub': `ssh-ed25519 ${one} a` }, 'ssh-agent'],
      [{ runthere_ed25519: `PRIVATE ${one}`, 'runthere_ed25519.pub': 'ssh-rsa AAAA a' }, 'is not a single-line ssh-ed25519 key'],
    ]
    for (const [files, message] of cases) {
      lab.reset()
      lab.setMachines({ [ADDRESS]: machine() })
      fs.mkdirSync(lab.sshDir)
      for (const [name, text] of Object.entries(files)) fs.writeFileSync(lab.file(name), `${text}\n`)
      const before = lab.snapshot()
      const run = connect()
      expect([run.status, run.stderr.includes(message) ? message : run.stderr]).toEqual([runthere.INFRA_EXIT_CODE, message])
      expect(lab.snapshot()).toEqual(before)
      expect(connections()).toEqual([])
    }
  })

  it('an existing key is used and no new one is created; a key with a passphrase held by ssh-agent works too', () => {
    const key = keyOf(3)
    fs.mkdirSync(lab.sshDir)
    fs.writeFileSync(lab.file('runthere_ed25519'), `PRIVATE ${key} LOCKED\n`)
    fs.writeFileSync(lab.file('runthere_ed25519.pub'), `ssh-ed25519 ${key} a\n`)
    const run = connect({ FAKE_AGENT: key })
    expect([run.status, remote().keys]).toEqual([0, [key]])
    expect(lab.calls().filter((call) => call[0] === 'ssh-keygen' && call.includes('-t'))).toEqual([])
  })

  it.each([
    ['no final line end', 'Host other\n  User x'], ['CRLF', 'Host other\r\n  User x\r\n'], ['BOM', '\xef\xbb\xbfHost other\n  User x\n'], ['Host *', 'Host *\n  ServerAliveInterval 5\n'], ['UTF-8 absent bytes', '# \xfe\xdd\nHost other\n'], ['empty', ''],
  ])('the existing configuration stays first byte for byte and is backed up before: %s', (_, text) => {
    writeConfig(text)
    const run = connect()
    expect(run.status).toBe(0)
    // Its name is shown: if the process dies in the middle of writing, the user can find the backup
    expect(run.stdout).toContain(`Backup: ~/.ssh/${backups()[0]}\n`)
    const after = config()
    const eol = text.includes('\r\n') ? '\r\n' : '\n'
    expect(after.slice(0, text.length)).toBe(text)
    expect(after.slice(text.length).trimStart()).toBe(BLOCK.replace(/\n/g, eol))
    expect(after.slice(0, -BLOCK.replace(/\n/g, eol).length)).toMatch(/^$|\n$/)
    expect(backups().map((name) => fs.readFileSync(lab.file(name), 'latin1'))).toEqual([text])
  })

  it('it stops on a UTF-16 configuration file', () => {
    fs.mkdirSync(lab.sshDir)
    fs.writeFileSync(lab.file('config'), Buffer.from('\uFEFFHost a\n', 'utf16le'))
    const before = lab.snapshot()
    expect([connect().status, lab.snapshot()]).toEqual([runthere.INFRA_EXIT_CODE, before])
  })

  it('another account, a new address in the user\'s own block and a definition in an included file: 2 with nothing written; names the line and the new line', () => {
    const cases: Array<[string, string, string[]]> = [
      [`# note\nHost other runthere\n  HostName ${ADDRESS}\n  User somebody\n`, '', ['line 4', 'User Jane Doe']],
      [`# note\nHost other runthere\n  User "${USER}"\n  HostName old-pc\n`, '', ['line 4', `HostName ${ADDRESS}`]],
      ['Include extra\n', `Host runthere\n  HostName old-pc\n  User "${USER}"\n`, ['Include', `HostName ${ADDRESS}`]],
    ]
    for (const [text, included, parts] of cases) {
      writeConfig(text)
      fs.writeFileSync(lab.file('extra'), included)
      const before = lab.snapshot()
      const run = connect(text.includes('other') ? {} : { RUNTHERE_HOST: 'runthere' })
      expect([run.status, parts.filter((part) => !run.stderr.includes(part))]).toEqual([2, []])
      expect(run.stderr).not.toContain(lab.home)
      expect(lab.snapshot()).toEqual(before)
    }
  })

  it('nothing is written to the configuration before the login is verified: wrong address, wrong password, account without a password, remote error; the manual way is printed', () => {
    const handover = /'\s*(powershell .*-PublicKeyFile <file\.pub>)'/.exec(fs.readFileSync('setup-remote.ps1', 'utf8'))?.[1]
    expect(handover).toBe('powershell -NoProfile -ExecutionPolicy Bypass -File .\\setup-remote.ps1 -PublicKeyFile <file.pub>')
    const cases: Array<[string, Partial<FakeMachine>, Record<string, string>, string]> = [
      [`${USER}@192.0.2.99`, {}, {}, 'cannot be reached'], [TARGET, {}, { FAKE_PASSWORD: 'wrong' }, 'did not accept'], [TARGET, { hasPassword: false }, {}, 'did not accept'], [TARGET, { reply: 'ERROR Access is denied' }, {}, 'Access is denied'],
    ]
    for (const [target, over, env, message] of cases) {
      lab.reset()
      lab.setMachines({ [ADDRESS]: machine(over) })
      writeConfig('Host other\n')
      const run = connect(env, target)
      expect([run.status, run.stderr.includes(message) ? message : run.stderr]).toEqual([255, message])
      // The manual way: the same line the remote script prints itself
      expect(run.stderr).toContain(handover)
      expect(run.stderr).toContain('runthere_ed25519.pub')
      expect([config(), backups()]).toEqual(['Host other\n', []])
    }
  })

  it('the tool never sees the password: it is not in the output nor in any program argument; there is no password option', () => {
    const run = connect({ FAKE_PASSWORD: 'correct' })
    expect(run.status).toBe(0)
    expect(JSON.stringify([lab.calls(), run.stdout, run.stderr])).not.toContain('correct')
    // The tool does not read from the terminal; the question of ssh and the answer are not connected to the tool
    lab.reset()
    lab.setMachines({ [ADDRESS]: machine() })
    const seen = path.join(lab.lab, 'observed.txt')
    fs.rmSync(seen, { force: true })
    const watch = preload(`const fs = require('fs'), cp = require('child_process'), [spawn, read] = [cp.spawnSync, fs.readSync], note = (text) => fs.appendFileSync(${JSON.stringify(seen)}, text + '\\n')
cp.spawnSync = (p, args, options) => { if (p === 'ssh' && args.at(-1).includes('-EncodedCommand')) note('ssh ' + options.stdio); return spawn(p, args, options) }
fs.readSync = (fd, ...rest) => { if (fd === 0) note('read'); return read(fd, ...rest) }`)
    expect(lab.run(['--setup', TARGET, '--yes'], {}, watch).status).toBe(0)
    expect(fs.readFileSync(seen, 'utf8')).toBe('ssh inherit,pipe,inherit\n')
    for (const option of ['--passphrase', '--password']) expect(() => runthere.parseArgs(['--setup', option, 'x', TARGET])).toThrow('Unknown option')
  })

  it('a dry run and a run without approval write nothing, and on a first setup open no connection', () => {
    const dry = lab.run(['--setup', TARGET, '--dry-run'])
    const asked = lab.run(['--setup', TARGET])
    expect([dry.status, asked.status]).toEqual([0, 2])
    expect(dry.stdout).toContain(BLOCK.trim().split('\n').map((line) => `    ${line}`).join('\n'))
    expect(dry.stdout).toContain('Dry run')
    expect(asked.stdout).toContain('Connection plan')
    expect(asked.stderr).toContain('--yes')
    expect([lab.snapshot(), remote().keys, connections()]).toEqual([{}, [], []])
    expect(lab.run(['--setup', '--yes']).status).toBe(2)
    expect(lab.snapshot()).toEqual({})
  })

  it('the address search during planning is read-only too', () => {
    writeConfig(`Host runthere\n  HostName pc-9\n  User "${USER}"\n`)
    const seen = path.join(lab.lab, 'observed.txt')
    fs.rmSync(seen, { force: true })
    // No search runs (it would look at the real network): only how it is called is recorded
    const watch = preload(`const cp = require('child_process'), real = cp.spawnSync
cp.spawnSync = (p, args, options) => { if (!args.includes('--find-address')) return real(p, args, options); require('fs').appendFileSync(${JSON.stringify(seen)}, args.slice(1).join(' ') + '\\n'); return { status: 0, stdout: '' } }`)
    lab.run(['--setup', '--dry-run'], {}, watch)
    expect(fs.readFileSync(seen, 'utf8')).toBe('--find-address --no-write --no-key-write\n')
  })

  it('without a terminal and SSH_ASKPASS no ssh that asks is opened even with --yes; the key is created so that it can be carried over by hand', () => {
    const run = connect({ SSH_ASKPASS: undefined })
    expect([run.status, connections(), fs.existsSync(lab.file('config'))]).toEqual([runthere.INFRA_EXIT_CODE, [], false])
    expect(run.stderr).toContain('runthere_ed25519.pub')
    expect(fs.existsSync(lab.file('runthere_ed25519.pub'))).toBe(true)
  })

  it('if another setting overrides the alias the appended tail is removed and the overriding settings are named; a file that did not exist is gone again', () => {
    const text = 'Host *\n  User somebody\n  Port 2222\n  ProxyJump gate\n'
    writeConfig(text)
    const run = connect()
    expect([run.status, config()]).toEqual([255, text])
    expect(run.stderr).toContain('User somebody, Port 2222, ProxyJump gate')
    expect(run.stderr).toContain('removed again')
    fs.rmSync(lab.file('config'))
    const missing = connect({ FAKE_ALIAS: 'fails' })
    expect([missing.status, missing.stderr.includes('removed again'), fs.existsSync(lab.file('config'))]).toEqual([255, true, false])
  })

  it('if writing the configuration fails halfway the file returns to its old bytes; the message does not print the personal path', () => {
    const text = 'Host other\r\n  User x\r\n'
    /**
     * A run whose write fails: it stops and does not print the personal path. → the final content of the configuration (null if
     * missing) and the message
     */
    const broken = (hook: string[], target = TARGET) => {
      const run = lab.run(['--setup', target, '--yes'], {}, hook)
      expect([run.status, run.stderr.includes('~/.ssh/config could not be written'), run.stderr.includes(lab.home)]).toEqual([runthere.INFRA_EXIT_CODE, true, false])
      return { after: fs.existsSync(lab.file('config')) ? config() : null, stderr: run.stderr }
    }
    expect(broken(brokenWrite('appendFileSync', 45)).after).toBeNull()
    writeConfig(text)
    const append = broken(brokenWrite('appendFileSync', 45))
    expect([append.after, append.stderr.includes('The file is as before')]).toEqual([text, true])
    fs.chmodSync(lab.file('config'), 0o444)
    const readOnly = broken([])
    fs.chmodSync(lab.file('config'), 0o666)
    expect([readOnly.after, readOnly.stderr.includes('The file is as before')]).toEqual([text, true])
    // If it cannot be undone either, the name of the backup is told
    const stuck = broken(brokenWrite('appendFileSync', 45, true))
    expect(backups().map((name) => `~/.ssh/${name}`)).toContain(/previous content: (\S+)/.exec(stuck.stderr)?.[1])

    writeConfig(text)
    expect(connect().status).toBe(0)
    const old = config()
    lab.setMachines({ '198.51.100.7': remote() })
    expect(broken(brokenWrite('writeFileSync', 10), `${USER}@198.51.100.7`).after).toBe(old)
  })

  it('a backup is not written over an existing file; without a backup the configuration is not touched', () => {
    writeConfig('Host other\n')
    // A file of the same name appears at exactly that moment
    const taken = preload(`const fs = require('fs'), real = fs.writeFileSync
fs.writeFileSync = (f, ...rest) => { if (/config\\.backup-/.test(String(f))) real(f, 'foreign'); return real(f, ...rest) }`)
    const run = lab.run(['--setup', TARGET, '--yes'], {}, taken)
    expect([run.status, config(), run.stderr.includes('could not be backed up (EEXIST)')]).toEqual([runthere.INFRA_EXIT_CODE, 'Host other\n', true])
    expect(backups().map((name) => fs.readFileSync(lab.file(name), 'utf8'))).toEqual(['foreign'])
  })

  it('an unexpected file error does not print the personal path either', () => {
    fs.writeFileSync(lab.sshDir, 'not a folder')
    const run = connect()
    expect([run.status, run.stderr.includes('tool error'), run.stderr.includes(lab.home)]).toEqual([runthere.INFRA_EXIT_CODE, true, false])
  })

  it('the old address cache of a newly set up alias is deleted', () => {
    const cache = path.join(lab.home, '.runthere', 'address.json')
    fs.mkdirSync(path.dirname(cache), { recursive: true })
    fs.writeFileSync(cache, JSON.stringify({ host: 'runthere', address: '192.0.2.77', verifiedAt: new Date().toISOString() }))
    expect([connect().status, fs.existsSync(cache)]).toEqual([0, false])
  })

  it('if the configuration changed in the meantime the other line is kept: nothing is appended, or the appended tail is not cut off', () => {
    const text = 'Host *\n  User somebody\n'
    writeConfig(text)
    const early = connect({ FAKE_WRITE: 'key' })
    expect([early.status, config(), backups()]).toEqual([runthere.INFRA_EXIT_CODE, `${text}# interloper\n`, []])
    writeConfig(text)
    const late = connect({ FAKE_WRITE: 'settings' })
    expect([late.status, config()]).toEqual([255, `${text}\n${BLOCK}# interloper\n`])
    expect(late.stderr).toContain('by hand')
  })

  it('if the user changes the configuration while the login attempt is failing, undoing does not overwrite that change', () => {
    const [one, two] = ['Host one\n  User a\n', '\nHost two\n  User b\n']
    /**
     * While the login by alias is being tried, the user's editor rewrites the file (edit: JS expression, t = the text at that
     * moment).
     */
    const whileUserEdits = (edit: string, target = TARGET) => lab.run(['--setup', target, '--yes'], { FAKE_ALIAS: 'fails' }, preload(`const fs = require('fs'), cp = require('child_process'), real = cp.spawnSync, file = ${JSON.stringify(lab.file('config'))}
cp.spawnSync = (p, args, options) => { const result = real(p, args, options); if (p === 'ssh' && args.at(-1) === 'exit 0' && args.at(-2) === 'runthere' && !args.some((arg) => arg.startsWith('HostName='))) { const t = fs.readFileSync(file, 'latin1'); fs.writeFileSync(file, ${edit}, 'latin1') } return result }`))
    const cases: Array<[string, string, boolean]> = [
      [JSON.stringify(one), one, false], // deleted their own last section and the section of the tool
      ["''", '', false], // emptied the file
      ["t.replace('User a', 'User z')", (one + two).replace('User a', 'User z'), true], // changed the middle: only the tail of the tool is cut off
      [`t.replace(${JSON.stringify(two)}, '')`, one, true], // deleted their own last section, that of the tool is still there
    ]
    for (const [edit, after, isUndone] of cases) {
      writeConfig(one + two)
      const run = whileUserEdits(edit)
      expect([edit, run.status, config(), run.stderr.includes('The appended lines were removed again'), run.stderr.includes('is still there, delete it by hand')]).toEqual([edit, 255, after, isUndone, !isUndone])
    }
    // Address refresh: the user deleted the section of the tool
    writeConfig(one)
    expect(connect().status).toBe(0)
    lab.setMachines({ '198.51.100.7': remote() })
    const run = whileUserEdits("t.slice(0, t.indexOf('\\n# runthere'))", `${USER}@198.51.100.7`)
    expect([run.status, config(), run.stderr.includes('The old address was written back')]).toEqual([255, one, false])
    expect(backups().map((name) => `~/.ssh/${name}`)).toContain(/previous content: (\S+)/.exec(run.stderr)?.[1])
  })

  it('the same machine at a new address: only the HostName value of the tool changes and a backup is made; a dry run writes nothing', () => {
    writeConfig('Host other\n  HostName x\n')
    expect(connect().status).toBe(0)
    const [old, before] = [config(), lab.snapshot()]
    const [first] = backups()
    lab.setMachines({ '198.51.100.7': remote() })
    const dry = lab.run(['--setup', `${USER}@198.51.100.7`, '--dry-run'])
    expect([dry.status, lab.snapshot()]).toEqual([0, before])
    expect(dry.stdout).toContain(`HostName ${ADDRESS} → HostName 198.51.100.7`)
    expect(connect({}, `${USER}@198.51.100.7`).status).toBe(0)
    expect(config()).toBe(old.replace(ADDRESS, '198.51.100.7'))
    expect(backups().filter((name) => name !== first).map((name) => fs.readFileSync(lab.file(name), 'latin1'))).toEqual([old])
  })

  it('if login with the alias fails after writing, the old address comes back; a line added in between is kept', () => {
    expect(connect().status).toBe(0)
    const old = config()
    lab.setMachines({ '198.51.100.7': remote() })
    const back = connect({ FAKE_ALIAS: 'fails' }, `${USER}@198.51.100.7`)
    expect([back.status, back.stderr.includes('The old address was written back'), config()]).toEqual([255, true, old])
    const kept = connect({ FAKE_ALIAS: 'fails', FAKE_WRITE: 'login' }, `${USER}@198.51.100.7`)
    expect([kept.status, config()]).toEqual([255, `${old.replace(ADDRESS, '198.51.100.7')}# interloper\n`])
    expect(backups().map((name) => `~/.ssh/${name}`)).toContain(/previous content: (\S+)/.exec(kept.stderr)?.[1])
  })

  it('with another host key or a key that is not accepted at the new address it stops and writes nothing', () => {
    expect(connect().status).toBe(0)
    const before = lab.snapshot()
    const { keys } = remote()
    const cases: Array<[FakeMachine, string]> = [[machine({ id: 'M2', keys }), 'a host key DIFFERENT from'], [machine(), 'did not accept']]
    for (const [other, message] of cases) {
      lab.setMachines({ '198.51.100.7': other })
      const run = connect({}, `${USER}@198.51.100.7`)
      expect([run.status, run.stderr.includes(message) ? message : run.stderr]).toEqual([255, message])
      expect(lab.snapshot()).toEqual(before)
    }
  })

  it('if the alias is right but the key was deleted on the remote machine only the key is put back; the configuration stays the same', () => {
    expect(connect().status).toBe(0)
    const before = lab.snapshot()
    lab.setMachines({ [ADDRESS]: machine() })
    const run = lab.run(['--setup', '--yes'])
    expect([run.status, remote().keys.length, lab.snapshot()]).toEqual([0, 1, before])
  })

  it('a second run at the same time stops; a lock whose owner is dead is taken over', () => {
    fs.mkdirSync(lab.sshDir)
    const lock = lab.file('.runthere-setup.lock')
    fs.writeFileSync(lock, String(process.pid))
    const before = lab.snapshot()
    const busy = connect()
    expect([busy.status, lab.snapshot()]).toEqual([runthere.INFRA_EXIT_CODE, before])
    expect(busy.stderr).toContain('.runthere-setup.lock')
    fs.writeFileSync(lock, String(spawnSync(process.execPath, ['-e', '0']).pid))
    expect([connect().status, fs.existsSync(lock)]).toEqual([0, false])
  })

  it('the time of the check starts anew at the end of --setup; in a check on its own it counts from the start of the process', () => {
    // As if the tool had started two minutes ago (the time a person takes to type a password)
    const early = path.join(lab.lab, 'early.cjs')
    fs.writeFileSync(early, "Object.defineProperty(performance, 'timeOrigin', { value: performance.timeOrigin - 120000 })")
    const over = { FAKE_DELAY: '3000' }
    const run = lab.run(['--setup', TARGET, '--yes'], over, ['--require', early])
    expect([run.status, /^OK ssh\.connect/m.test(run.stdout)]).toEqual([0, true])
    const alone = lab.run(['--doctor'], over, ['--require', early])
    expect(alone.stdout).toMatch(/^ERROR ssh\.connect timed out: no answer within 1 s/m)
  })
})

describeWindows('the script that adds the key on the remote machine (PowerShell 5.1, redirected ProgramData and USERPROFILE)', () => {
  jest.setTimeout(PARALLEL_RUN_TIMEOUT_MS)
  let dir: string
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'runthere-addKey-')) })
  afterEach(() => {
    // A session that is not elevated cannot delete a file with restricted permissions otherwise
    spawnSync('icacls', [dir, '/reset', '/t', '/c', '/q'])
    fs.rmSync(dir, { recursive: true, force: true })
  })

  const base64 = keyOf(0xfb) // its base64 contains + and /
  const key = { base64, line: `ssh-ed25519 ${base64} bob@pc` }
  const IS_ADMIN = /^\$a=.*$/m
  const IS_ADMIN_ROLE = '([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)'
  const STRICT_ACL = /^O:BA.*D:PA?I?\((?:A;;FA;;;BA\)\(A;;FA;;;SY|A;;FA;;;SY\)\(A;;FA;;;BA)\)$/
  const file = (isAdmin: boolean) => (isAdmin ? path.join(dir, 'pd', 'ssh', 'administrators_authorized_keys') : path.join(dir, 'home', '.ssh', 'authorized_keys'))

  function spawnRedirected(program: string, args: string[], raw = false) {
    const base = Object.entries(CLEAN_ENV).filter(([name]) => !/^(?:ProgramData|USERPROFILE)$/i.test(name))
    const env = { ...Object.fromEntries(base), ProgramData: path.join(dir, 'pd'), USERPROFILE: path.join(dir, 'home') } as unknown as NodeJS.ProcessEnv // ProcessEnv may require NODE_ENV in some projects
    return spawnSync(program, args, { encoding: 'utf8', env, windowsHide: true, windowsVerbatimArguments: raw })
  }
  /**
   * Runs the script the way the login shell on the remote machine does. The redirection is checked first: without it the script does
   * not run.
   */
  function add(isAdmin: boolean, shell: 'cmd' | 'powershell' = 'cmd', script: string = runthere.buildKeyScript(key)) {
    const seen = spawnRedirected('powershell', ['-NoProfile', '-NonInteractive', '-Command', '"$env:ProgramData|$env:USERPROFILE"']).stdout.trim()
    if (seen !== `${path.join(dir, 'pd')}|${path.join(dir, 'home')}`) throw new Error(`folders were not redirected: ${seen}`)
    if (!IS_ADMIN.test(script)) throw new Error('administrator line not found')
    const encoded = Buffer.from(script.replace(IS_ADMIN, `$a=$${isAdmin}`), 'utf16le').toString('base64')
    const line = `powershell -NoProfile -NonInteractive -EncodedCommand ${encoded}`
    const run = shell === 'cmd' ? spawnRedirected('cmd', ['/d', '/s', '/c', `"${line}"`], true) : spawnRedirected('powershell', ['-NoProfile', '-NonInteractive', '-Command', line])
    return runthere.parseKeyAnswer(run.stdout)
  }
  function write(isAdmin: boolean, content: string | Buffer) {
    fs.mkdirSync(path.dirname(file(isAdmin)), { recursive: true })
    fs.writeFileSync(file(isAdmin), content)
    // The permissions of other accounts must not be inherited from the temporary folder: only the test's own account (member of the
    // administrators, trusted)
    if (isAdmin) expect(spawnSync('icacls', [file(true), '/inheritance:r', '/grant:r', `${os.userInfo().username}:F`]).status).toBe(0)
  }
  const read = (isAdmin: boolean) => fs.readFileSync(file(isAdmin), 'latin1')

  it('in both login shells: the first run adds, the second does not write a second line', () => {
    for (const shell of ['cmd', 'powershell'] as const) {
      fs.rmSync(path.join(dir, 'home'), { recursive: true, force: true })
      expect([add(false, shell).state, add(false, shell).state, read(false)]).toEqual(['ADDED', 'ALREADY-PRESENT', `${key.line}\n`])
    }
  })

  it('a missing final line end is added first; the comparison is type + base64; a comment line and another key do not count', () => {
    const other = `ssh-ed25519 ${keyOf(9)} other`
    const cases: Array<[string, string, string]> = [
      [other, 'ADDED', `${other}\n${key.line}\n`],
      [`${other}\r\n`, 'ADDED', `${other}\r\n${key.line}\n`],
      [`${other}\nssh-ed25519 ${base64} other-comment\n`, 'ALREADY-PRESENT', `${other}\nssh-ed25519 ${base64} other-comment\n`],
      [`ssh-ed25519 ${base64}`, 'ALREADY-PRESENT', `ssh-ed25519 ${base64}`],
      [`# ${key.line}\n`, 'ADDED', `# ${key.line}\n${key.line}\n`],
      // Only "v" is made upper case: on a Windows with a Turkish locale I/i do not match anyway and would hide a case-insensitive
      // comparison
      [`ssh-ed25519 ${base64.replace(/v/g, 'V')} x\n`, 'ADDED', `ssh-ed25519 ${base64.replace(/v/g, 'V')} x\n${key.line}\n`],
      // A line with a prefix is restricted: it does not count as "already there" and is not touched (same as setup-remote.ps1)
      [`command="x" ${key.line}\n`, 'PREFIXED', `command="x" ${key.line}\n`],
    ]
    for (const [before, state, after] of cases) {
      write(false, before)
      expect([add(false).state, read(false)]).toEqual([state, after])
    }
  })

  it('if another sender steps in while there is no file, its line is not lost', () => {
    const other = `ssh-ed25519 ${keyOf(9)} other\n`
    const script = runthere.buildKeyScript(key)
    // Right after the missing-file check the other sender creates the file and writes its key
    const raced = script.replace('if(-not(Test-Path -LiteralPath $f)){', () => `if(-not(Test-Path -LiteralPath $f)){[IO.File]::WriteAllText($f,"${other.trim()}\`n");`)
    expect(raced).not.toBe(script)
    expect([add(false, 'cmd', raced).state, read(false)]).toEqual(['ADDED', `${other}${key.line}\n`])
  })

  it('does not add to a UTF-16 file, returns ERROR', () => {
    const before = Buffer.from('\uFEFFssh-ed25519 x\n', 'utf16le')
    write(false, before)
    expect(add(false)).toEqual({ state: 'ERROR', reason: 'authorized keys file is not plain text' })
    expect(fs.readFileSync(file(false)).equals(before)).toBe(true)
  })

  it('ERROR if the written line cannot be read back', () => {
    const script = runthere.buildKeyScript(key)
    const lost = script.replace(/^\[IO\.File\]::AppendAllText.*$/m, '')
    expect(lost).not.toBe(script)
    expect(add(false, 'cmd', lost)).toEqual({ state: 'ERROR', reason: 'key line not found after writing' })
  })

  const readAcl = () => spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', `(Get-Acl -LiteralPath '${file(true)}').Sddl`], { encoding: 'utf8' }).stdout.trim()
  const grant = (...args: string[]) => expect(spawnSync('icacls', [file(true), ...args]).status).toBe(0)
  const isElevated = IS_WINDOWS && spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', IS_ADMIN_ROLE], { encoding: 'utf8' }).stdout.trim() === 'True'
  // Changing the owner needs an elevated session (the build machine has one). A test that cannot run is shown as "skipped", not
  // green
  const describeElevated = isElevated ? describe : describe.skip // test skip allowed: a session that is not elevated cannot change the owner of the file; it runs on an elevated machine
  const itUnelevated = isElevated ? it.skip : it // test skip allowed: the behaviour of a session that is not elevated is tested only there

  itUnelevated('a session that is not elevated cannot change the owner: the permission comes before the line, so the key is not written either', () => {
    expect(add(true)).toMatchObject({ state: 'ERROR', reason: expect.stringContaining('icacls') })
    expect(read(true)).toBe('')
  })

  /** Non-empty shared file: with someone else's key (the tool would add one) and with the tool's key (already present). */
  const FILLED: Array<[string, string]> = [[`ssh-ed25519 ${keyOf(9)} other\n`, 'ADDED'], [`${key.line}\n`, 'ALREADY-PRESENT']]
  const expectUntouched = (sid: string, text: string) => {
    const before = readAcl()
    expect(add(true)).toEqual({ state: 'UNTRUSTED', reason: sid })
    expect([readAcl(), read(true)]).toEqual([before, text])
  }

  it.each(FILLED)('if a non-administrator can write the non-empty shared file: the file and its permissions are not touched (%j)', (text) => {
    // Write, append, change permissions and change owner: each one is enough on its own
    for (const right of ['WD', 'AD', 'WDAC', 'WO']) {
      write(true, text)
      grant('/grant', `*S-1-1-0:(${right})`)
      expectUntouched('S-1-1-0', text)
      fs.rmSync(file(true))
    }
  })

  /** Removes the permission list altogether (NULL DACL): on Windows this means everyone has full access. */
  const dropAcl = () => {
    const code = `$acl = New-Object Security.AccessControl.FileSecurity; $acl.SetSecurityDescriptorSddlForm('D:NO_ACCESS_CONTROL', 'Access'); [IO.File]::SetAccessControl('${file(true)}', $acl)`
    expect(spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', code], { encoding: 'utf8' }).stderr).toBe('')
    expect(readAcl()).not.toContain('D:')
  }

  it.each(FILLED)('stops at a non-empty file with no permission list at all (NULL DACL) (%j)', (text) => {
    write(true, text)
    dropAcl()
    expectUntouched('S-1-1-0', text)
  })

  describeElevated('elevated session: owner and permissions really change', () => {
    it('an administrator account writes to the shared file: owner Administrators, access only for Administrators and SYSTEM; existing line and foreign permission', () => {
      const other = `ssh-ed25519 ${keyOf(9)} other`
      expect(add(true).state).toBe('ADDED')
      expect(fs.existsSync(file(false))).toBe(false)
      expect([readAcl(), read(true)]).toEqual([expect.stringMatching(STRICT_ACL), `${key.line}\n`])
      write(true, `${other}\n`)
      // A stranger with read access only (Everyone, Users): the usual state of a file created by hand, it is fixed
      grant('/grant', '*S-1-1-0:RX', '/grant', '*S-1-5-32-545:R')
      expect(readAcl()).toMatch(/;;;WD\)/)
      expect([add(true).state, readAcl(), read(true)]).toEqual(['ADDED', expect.stringMatching(STRICT_ACL), `${other}\n${key.line}\n`])
      // A permission broken while the key is already there is repaired too
      grant('/grant', '*S-1-1-0:R')
      expect([add(true).state, readAcl(), read(true)]).toEqual(['ALREADY-PRESENT', expect.stringMatching(STRICT_ACL), `${other}\n${key.line}\n`])
      // An empty file has no key to check: a foreign owner and write access are fixed
      write(true, '')
      grant('/grant', '*S-1-1-0:F')
      grant('/setowner', '*S-1-5-19')
      expect([add(true).state, readAcl(), read(true)]).toEqual(['ADDED', expect.stringMatching(STRICT_ACL), `${key.line}\n`])
      // Even if icacls returns 0 the result is read back: if SYSTEM can only read, the key is not written
      fs.rmSync(file(true))
      // /grant:r: if the file already has the full right in an explicit rule, a plain /grant does not reduce it
      expect(add(true, 'cmd', runthere.buildKeyScript(key).replace("'*S-1-5-18:F'", "'*S-1-5-18:F';Cacls /grant:r '*S-1-5-18:R'"))).toEqual({ state: 'ERROR', reason: 'file permissions differ after writing' })
      expect(read(true)).toBe('')
    })

    it.each(FILLED)('a non-empty shared file whose owner is not an administrator is not touched; a rule that denies a stranger is not counted as access (%j)', (text, state) => {
      write(true, text)
      grant('/deny', '*S-1-5-32-546:(WD)')
      expect(add(true).state).toBe(state)
      fs.rmSync(file(true))
      write(true, text)
      grant('/setowner', '*S-1-5-19')
      expectUntouched('S-1-5-19', text)
    })

    it('an empty file with no permission list at all (NULL DACL) is fixed', () => {
      write(true, '')
      dropAcl()
      expect([add(true).state, readAcl(), read(true)]).toEqual(['ADDED', expect.stringMatching(STRICT_ACL), `${key.line}\n`])
    })

    it('if an empty file a stranger can write is filled after the check and before the permissions are locked, the key is not added', () => {
      const stranger = `ssh-ed25519 ${keyOf(9)} foreign`
      write(true, '')
      grant('/grant', '*S-1-1-0:F')
      const script = runthere.buildKeyScript(key)
      const raced = script.replace("Cacls /inheritance:r", () => `[IO.File]::WriteAllText($f,"${stranger}\`n");Cacls /inheritance:r`)
      expect(raced).not.toBe(script)
      expect([add(true, 'cmd', raced), read(true)]).toEqual([{ state: 'ERROR', reason: 'key file changed during setup, review its keys' }, `${stranger}\n`])
    })

    it('the icacls commands printed for an untrusted file fix the file: the next run adds the key', () => {
      const other = `ssh-ed25519 ${keyOf(9)} other\n`
      write(true, other)
      grant('/grant', '*S-1-1-0:F')
      grant('/setowner', '*S-1-5-19')
      const { state, reason } = add(true)
      const commands = runthere.unsafeKeyFileText(reason).split('\n').filter((line: string) => line.includes('icacls'))
      expect([state, commands.length]).toEqual(['UNTRUSTED', 4])
      for (const command of commands) expect([command, spawnRedirected('powershell', ['-NoProfile', '-NonInteractive', '-Command', `${command}; exit $LASTEXITCODE`]).status]).toEqual([command, 0])
      expect([add(true).state, readAcl(), read(true)]).toEqual(['ADDED', expect.stringMatching(STRICT_ACL), `${other}${key.line}\n`])
    })
  })

  it('if the shared folder is a link elsewhere nothing is touched: the file at the target and its permission stay the same', () => {
    const target = path.join(dir, 'dest')
    fs.mkdirSync(target)
    fs.mkdirSync(path.join(dir, 'pd'))
    fs.symlinkSync(target, path.join(dir, 'pd', 'ssh'), 'junction')
    expect(add(true)).toEqual({ state: 'ERROR', reason: 'authorized keys path is a link' })
    expect(fs.readdirSync(target)).toEqual([])
  })

  it('if the permission cannot be set it is ERROR and the key does not get into the file', () => {
    const failing = add(true, 'cmd', runthere.buildKeyScript(key).replace("'*S-1-5-18:F'", "'*S-1-broken:F'"))
    expect(failing.state).toBe('ERROR')
    expect(failing.reason).toContain('icacls')
    spawnSync('icacls', [file(true), '/reset'])
    expect(read(true)).toBe('')
  })

  it('the administrators group is recognized in a session that is not elevated too (the same two questions as setup-remote.ps1: role, then group membership)', () => {
    const line = IS_ADMIN.exec(runthere.buildKeyScript(key))?.[0]
    const whoami = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'whoami.exe')
    // Even if the role question says "no" (session not elevated), membership alone is enough
    const byGroup = line?.replace('[Security.Principal.WindowsBuiltInRole]::Administrator', '[Security.Principal.WindowsBuiltInRole]::Replicator')
    expect(byGroup).not.toBe(line)
    const run = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', `${line}; \"$a\"; ${byGroup}; \"$a\"; & '${whoami}' /groups /fo csv /nh`], { encoding: 'utf8' })
    const [seen, seenByGroup, ...groups] = run.stdout.trim().split(/\r?\n/)
    expect(groups.length).toBeGreaterThan(3)
    const expected = groups.some((group) => group.includes('"S-1-5-32-544"')) ? 'True' : 'False'
    expect([seen, seenByGroup]).toEqual([expected, expected])
  })
})
