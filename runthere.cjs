#!/usr/bin/env node
/**
 * runthere: runs heavy commands (tests, type checks, builds) on another Windows machine on the network, using the current state of
 * the local Git working tree.
 *
 *   node runthere.cjs npx tsc --noEmit
 *   node runthere.cjs --name trial npx jest --runInBand __tests__/x.test.ts      (separate name in the log)
 *   node runthere.cjs --check                                                    (connection and state of the remote machine)
 *   node runthere.cjs --sequence "npx tsc --noEmit" "npx vitest run"             (several checks in one send)
 *
 * How it works:
 *  - The current working tree is turned into a commit through a temporary index (uncommitted and new files included; the real index
 *    and the files are not
 *    touched). Date and author come from HEAD, so the same state has the same ID and is not sent twice. The local state of
 *    skip-worktree and
 *    assume-unchanged files is not sent.
 *  - The remote machine first fetches from origin by itself (if it has read access). Only commits still missing there are sent, as a
 *    git bundle over scp.
 *    If the fetch fails, the bundle carries everything.
 *  - Remote folders: one main copy per project, `%USERPROFILE%\<folder>`, created by the first run, and up to "slots" (default 4)
 *    reusable work copies per
 *    sending computer, `%USERPROFILE%\<folder>-work\slot-<computer>-<n>`, each with a lock. Among the free slots the one with the
 *    same branch is chosen, then
 *    one with the same dependencies, then a new one, then the least recently used. Checkout changes only the difference; ignored
 *    caches (tsbuildinfo,
 *    .next) stay. If all are busy, the run waits.
 *  - If the dependency files are the same as in the main copy, its node_modules is linked (junction, removed only with `rmdir`);
 *    otherwise packages are
 *    installed in that slot.
 *  - The command runs from a `.cmd` file at BelowNormal priority, in the counterpart of the sender's current folder.
 *
 * Exit codes: the command's own code is returned unchanged. The tool itself uses 2 (usage), 121 (time limit exceeded), 122 (result
 * unknown: the run started
 * but the connection was lost), 125 (transfer or preparation failed), 130 (cancelled with Ctrl+C) and 255 (no connection at all).
 * Whether a run started is
 * decided by marks the remote wrapper writes to stderr, not by the exit code: a command's own 255 stays 255.
 *
 * Processes: before the command the remote script joins a Windows Job Object, so every process the command starts is a member,
 * detached ones too. What is left
 * when the command (or the whole sequence) ends is closed. After a lost connection a run continues for "disconnectGraceSeconds" and
 * is then closed; when
 * "timeoutMinutes" is exceeded the process tree is closed. A leftover from a killed run is closed later only if it matches the proof
 * the tool wrote itself.
 *
 * Safety: arguments are data on the remote side (quoteCmdArg); only --sequence takes shell lines. Only folders that belong to the
 * tool are used (Get-BaseState).
 * Commands are masked on the screen and in the log. New files whose names look like secrets stop the send before anything is
 * transferred (assertNoSecrets).
 * --dry-run does the same preparation in a temporary object store and writes nothing here or remotely.
 *
 * Result files (--collect): after the run the requested paths are packed while the slot is still locked (Save-Results) and
 * downloaded over a separate ssh
 * (fetchResults). The package has its own format: name, size and content only, so it cannot carry links.
 *
 * Sequence (--sequence): each argument is one command line; transfer and preparation happen once and every command has its own log
 * record. A failure does not
 * stop the rest; the overall exit code is that of the first failure.
 *
 * Type cache: a new slot without *.tsbuildinfo gets a copy from the most recently used free slot of the same project, if the
 * TypeScript version, the dependency
 * files and tsconfig*.json are the same.
 *
 * Settings: `runthere.json`, section "runthere" (the first such file from the repository root upwards):
 *   remoteFolder           name of the main copy on the remote machine (default: last part of the origin URL, otherwise the
 *   repository folder's name)
 *   install                package install commands (default ["npm ci --no-audit --no-fund --loglevel=error"]; [] = no packages and
 *   no link)
 *   prepare                commands that run in the work copy before every run (must be safe to repeat)
 *   env                    environment variables; if NODE_OPTIONS is not set, the memory limit is added
 *   dependencyFiles        files that require their own install when they change (default ["package-lock.json"])
 *   memoryMb               Node heap limit (default 8192)
 *   remoteOnlyComputers    computers that must not run heavy work locally (default []: gate off)
 *   strictComputers        those of "remoteOnlyComputers" without exceptions (default [])
 *   heavyPatterns          extra command patterns the gate treats as heavy (regular expressions, case-insensitive)
 *   fetchOrigin            let the remote machine fetch from origin first (default true; false = always a bundle)
 *   slots                  reusable work copies per computer (default 4, at most 16)
 *   timeoutMinutes         time limit per command (default 180; once: --timeout)
 *   prepareTimeoutMinutes  time limit per install/prepare step (default 30)
 *   disconnectGraceSeconds how long a run continues after the connection is lost (default 300; 0 = stop at once; once: --grace)
 *   collect                paths to bring back after a run, relative to the repository root (default []; replaced by --collect)
 *   collectLimitMb, collectLimitFiles  total limit of the collected files (default 200 MB, 5000 files; paths beyond it are not
 *   collected)
 *   allowSecrets           files that may be sent although their names look like secrets (path or pattern, default []; once:
 *   --allow-secret)
 *   sendWarnMb, sendLimitMb  warn / stop when the package is larger than this (0 = off)
 *   cleanOnBranchChange    ignored files deleted when a slot changes to another branch (default [".env", ".env.local"])
 *
 * Gate (--hook): a PreToolUse hook for coding agents. On a computer listed in "remoteOnlyComputers" it rejects heavy commands (full or
 * broad jest/vitest runs, tsc,
 * next build, playwright test, full eslint runs, knip, jscpd, "heavyPatterns") and suggests the remote command; if the remote
 * machine does not answer within 5 s
 * it lets the command through and says so. On a strict computer single test files, eslint on named files and package installs count
 * as heavy too; dev servers only
 * get a warning. `--route <command>` covers callers without the hook (such as pre-push): remote on a strict computer, local
 * otherwise or when there is no
 * connection. `--link-deps` links the main worktree's node_modules instead of a package install.
 *
 * Run log: every run writes two lines (started, finished) to `%USERPROFILE%\runthere-log\runs.jsonl` on the remote machine, and the
 * last lines of the output to
 * `runthere-log\output\<run ID>-<copy>.txt` (secrets masked, environment values not written, old ones deleted). If the log cannot be
 * written, a warning is shown
 * and the exit code is unchanged.
 *
 * Notes on Windows PowerShell 5.1 as the remote shell: the script is sent with scp as a .ps1 file (command line limit 8191), UTF-8
 * with BOM; without
 * `exit $LASTEXITCODE` the exit code becomes 0 or 1; Write-Host arrives as CLIXML over ssh → [Console]::Out; native stderr is merged
 * inside cmd with 2>&1;
 * remote messages are ASCII.
 * No dependencies (Node 18+, git, OpenSSH client). Requirement: ssh to the remote machine works without a password.
 */
'use strict'
const { execFileSync, spawn, spawnSync } = require('node:child_process')
const crypto = require('node:crypto')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const IS_WINDOWS = process.platform === 'win32'
// Default ssh alias of the remote machine; RUNTHERE_HOST overrides it.
const DEFAULT_HOST = 'runthere'
const SSH_CONFIG = path.join(os.homedir(), '.ssh', 'config')
/** Another ssh alias (testing, a second remote machine). */
const HOST_ENV = 'RUNTHERE_HOST'
/** Name of the sending computer (default os.hostname()); part of the work copy's name. Can be changed for testing. */
const COMPUTER_ENV = 'RUNTHERE_COMPUTER'
const NAME_HASH_LENGTH = 8
const CONFIG_KEY = 'runthere'
const CONFIG_FILE = 'runthere.json'
const WORK_DIR_SUFFIX = '-work'
const SNAPSHOT_REF_PREFIX = 'refs/runthere/'
/**
 * Temporary ref of one send (only here, while the bundle is written): its ID starts with the date, leftovers are deleted after 24
 * hours.
 */
const SEND_REF_PREFIX = 'refs/runthere-send/'
const SEND_ID_RANDOM_BYTES = 4
const STALE_SEND_HOURS = 24
/**
 * Names that count as leftovers: exactly the form the tool generates. Group 1 is the send ID or run ID (its date is read); a similar
 * name without an ID belongs to the user and stays.
 */
const STALE_BUNDLE_RE = /^runthere-.+-([0-9]{8}-[0-9]{6}-[0-9a-f]{8})\.bundle(?:\.lock)?$/
const STALE_PACKAGE_RE = /^runthere-collect-([0-9]{8}-[0-9]{6}-[0-9a-f]{4})-[0-9a-f]{16}\.package$/
const STALE_SCRIPT_RE = /^runthere-run-[0-9]+-[0-9]+\.ps1(?:\.claim|\.cancel)?$/
/** A slot's command and output files: slot-<computer>-<n>.cmd, .out, .<m>.out. A lock file alone is not proof of ownership. */
const STALE_SLOT_RE = /^slot-[A-Za-z0-9._-]+-[0-9]+(?:\.cmd|(?:\.[0-9]+)?\.out)$/
/**
 * The output file of a run log entry is named <run ID>-<copy>.txt (outputName): only those count towards the limit and only those
 * are deleted.
 */
const RUN_OUTPUT_RE = /^[0-9]{8}-[0-9]{6}-[0-9a-f]{4}-[A-Za-z0-9._-]+\.txt$/
/** Temporary folder of the dry run: runthere-dry-run-<process ID>-<random>; it may contain the contents of secret files. */
const PREVIEW_DIR_PREFIX = 'runthere-dry-run-'
const PREVIEW_DIR_RE = /^runthere-dry-run-(?:(\d+)-)?[A-Za-z0-9]{6}$/
/** Identifies the child process that does the work of the dry run (runPreview). */
const PREVIEW_WORKER_ENV = 'RUNTHERE_DRY_RUN_WORKER'
/** Exit code of a process closed by Ctrl+C on Windows (STATUS_CONTROL_C_EXIT). */
const CONTROL_C_STATUS = 0xC000013A
const LOCK_TIMEOUT_S = 30 * 60
/** --check warns below this much free disk space (GB). */
const LOW_DISK_GB = 100
const INFRA_EXIT_CODE = 125
const USAGE_EXIT_CODE = 2
const SSH_CONNECT_FAILED = 255
/** The run started remotely but its end was not reported (connection lost): result unknown. */
const UNKNOWN_EXIT_CODE = 122
/** The run exceeded its time limit and its process tree was closed. */
const TIMEOUT_EXIT_CODE = 121
/** Cancelled with Ctrl+C (shell convention: 128 + SIGINT). */
const CANCEL_EXIT_CODE = 130
/** State of a stopped run in the log → exit code. If the connection was lost, the sender has already returned 122. */
const CUT_EXIT_CODES = Object.freeze({ interrupted: UNKNOWN_EXIT_CODE, 'timeout': TIMEOUT_EXIT_CODE, cancelled: CANCEL_EXIT_CODE })
/**
 * Upper bound of the time limit (min) and of the disconnect grace period (s): 48 hours. The grace period also never exceeds the
 * run's time limit.
 */
const MAX_LIMIT_MINUTES = 48 * 60
const MAX_GRACE_S = MAX_LIMIT_MINUTES * 60
/**
 * After this much silence the remote script writes a heartbeat to stderr: without traffic the remote machine may not notice a dead
 * TCP connection for hours.
 */
const BEAT_MARK = 'RUNTHERE-BEAT'
const BEAT_SECONDS = 30
/** stderr line that says the result package is ready (or why not): mark, token, JSON. */
const PACKAGE_MARK = 'RUNTHERE-PACKAGE'
const PACKAGE_PREFIX = 'runthere-collect-'
const PACKAGE_SUFFIX = '.package'
/** The slot lock is held while packing, so packing has a time limit. */
const RESULT_PACK_LIMIT_S = 120
const MAX_RESULT_PATHS = 20
const MAX_RESULT_MB = 2048
const MAX_RESULT_FILES = 100000
/** Longest name in the package (UTF-8 bytes): the longest NTFS path. */
const MAX_ENTRY_NAME_BYTES = 3 * 32767
const RESULT_DIR = 'runthere-results'
/** Upper bound of the send thresholds (MB). */
const MAX_SEND_MB = 100 * 1024
/** Number of files and commits listed in messages and in the dry run; the rest is only counted. */
const PREVIEW_FILES = 40
const PREVIEW_COMMITS = 10
const LARGEST_FILES = 5
/** stderr line with the exit code of the command (of the whole list with --sequence), sent before packing: mark, token, code. */
const COMMAND_MARK = 'RUNTHERE-COMMAND'
/** The download is stopped if no byte arrives for this long. */
const RESULT_IDLE_MS = 60 * 1000
/**
 * The sender asks for cancellation by creating a file with this suffix; the script then closes its process tree and deletes the
 * file.
 */
const CANCEL_SUFFIX = '.cancel'
const CANCEL_WAIT_S = 15
/**
 * Ownership proof of a running job, and the proof kept for a job whose script is dead but whose process still lives (next to the
 * slot or main copy).
 */
const PROOF_SUFFIX = '.proof'
const KEPT_PROOF_SUFFIX = '.leftover'
/** A prepare step exceeded its limit (state in the log); the exit code is that of an infrastructure error (125). */
const PREP_TIMEOUT_STATE = 'prepare-timeout'
/** Longest wait for the possible owner (a live git) of a git lock that looks stale. */
const GIT_LOCK_WAIT_S = 10
/** stderr marks of the remote wrapper; the token is unique per run, so command output cannot imitate them. */
const STARTED_MARK = 'RUNTHERE-STARTED'
const FINISHED_MARK = 'RUNTHERE-FINISHED'
const MARK_TOKEN_BYTES = 8
/** Remote clock line (epoch ms): converts the sender's times to the remote clock. */
const CLOCK_MARK = 'CLOCK'
/** The child process of --route writes "no connection at all" to this file: exit code 255 could also be the command's own. */
const STATE_FILE_ENV = 'RUNTHERE_STATE_FILE'
const NO_CONNECTION_STATE = 'no-connection'
/** --route passes the start time (epoch ms) to its child so that the reachability probe counts towards the total. */
const START_ENV = 'RUNTHERE_START'
const MAX_NAME_LENGTH = 60
const BYTES_PER_MB = 1024 * 1024
/** ServerAlive: a dead connection is dropped after about 2 minutes; without it ssh and scp would wait forever. */
const SSH_OPTIONS = ['-o', 'ConnectTimeout=15', '-o', 'BatchMode=yes', '-o', 'ServerAliveInterval=20', '-o', 'ServerAliveCountMax=6']
const DEFAULT_CONFIG = Object.freeze({
  remoteFolder: null,
  install: ['npm ci --no-audit --no-fund --loglevel=error'],
  prepare: [],
  env: {},
  dependencyFiles: ['package-lock.json'],
  memoryMb: 8192,
  remoteOnlyComputers: [],
  strictComputers: [],
  heavyPatterns: [],
  fetchOrigin: true,
  slots: 4,
  timeoutMinutes: 180,
  prepareTimeoutMinutes: 30,
  disconnectGraceSeconds: 300,
  collect: [],
  collectLimitMb: 200,
  collectLimitFiles: 5000,
  allowSecrets: [],
  sendWarnMb: 20,
  sendLimitMb: 0,
  // Written by a prepare step or a command and ignored by git, so checkout does not remove them: one branch's settings would leak
  // into the next.
  cleanOnBranchChange: ['.env', '.env.local'],
})
/** Upper bound for slots: each slot is a separate work copy (with its own packages if needed). */
const MAX_SLOTS = 16
/** The remote fetch never prompts or hangs: it fails at once without credentials and stops after 20 s of almost no traffic. */
const FETCH_ENV_PS = "$env:GIT_TERMINAL_PROMPT = '0'; $env:GCM_INTERACTIVE = 'never'"
const FETCH_GIT_OPTS = '-c credential.interactive=never -c http.lowSpeedLimit=1000 -c http.lowSpeedTime=20'
/**
 * Hard limit for the fetch: http.lowSpeed* does not cover ssh. When exceeded, the process tree is closed and the bundle carries
 * everything.
 */
const FETCH_LIMIT_S = 90
const ORIGIN_CHECK_LIMIT_S = 30
const ORIGIN_REFSPEC = '+refs/heads/*:refs/remotes/origin/*'
const FETCH_OK = 'FETCH ok'
const FETCH_FAIL = 'FETCH fail'
const SAFE_URL_RE = /^https:\/\/[A-Za-z0-9.-]+(:\d+)?\/[A-Za-z0-9._~\/-]+$/

// ---------- Run log (on the remote machine) ----------
const LOG_DIR = 'runthere-log'
const OUTPUT_TAIL_LINES = 200
const OUTPUT_LINE_MAX = 2000
const OUTPUT_KEEP_RUNS = 500
const OUTPUT_KEEP_MB = 200
const LOG_ROTATE_MB = 5
/** Limit for captured remote output: two log files (rotation threshold plus the last lines) fit easily. */
const CAPTURE_MAX_BYTES = 8 * LOG_ROTATE_MB * BYTES_PER_MB
const LOG_LOCK_S = 10
const LOG_COMMAND_MAX = 200
const RUN_ID_RANDOM_BYTES = 2
const HISTORY_DEFAULT = 20
const HISTORY_MAX = 500
/** A run has two lines in the log (started, finished); slack for pairs lost by the filter. */
const HISTORY_LINES_PER_RUN = 2
const HISTORY_SLACK = 20
const HISTORY_COMMAND_WIDTH = 48
const MASK_MIN_LITERAL = 6
const SECONDS_PER_MINUTE = 60
const SECONDS_PER_HOUR = 3600
/** Stage in the log → name in the table, in order. */
const STAGE_LABELS = Object.freeze({
  probe: 'probe', snapshot: 'snapshot', state: 'state', transfer: 'transfer', connection: 'connection', wait: 'wait', prepare: 'prepare', command: 'command',
})
/**
 * Option names that carry a secret. pass and auth are short: only alone or with a known prefix (--bypass, --no-auth, --compass are
 * not secrets).
 */
const SECRET_FLAG_NAME = String.raw`(?:[a-z0-9_-]{0,40}(?:password|passwd|passphrase|secret|token|api[_-]?key|access[_-]?key|private[_-]?key)`
  + '|(?:(?:db|user|proxy|http|basic|admin|smtp|ftp|api|login|registry)[_-])?(?:pass|auth))'
const SECRET_FLAG = String.raw`(?:^|[\s"'])--?${SECRET_FLAG_NAME}`
/**
 * A value starting with a single hyphen: 6+ characters with a digit, or 16+ characters; a short one without a digit (-Verbose) is
 * the next option.
 */
const DASH_VALUE = String.raw`-(?!-)(?:(?=\S*\d)\S{5,}|\S{15,})`
/**
 * --pass 3, --auth=2: may be a count. The digits are checked first: the lookbehind then runs only at the start of a number (so that
 * a long row of spaces does not increase the time).
 */
const SHORT_COUNT = String.raw`(?=\d{1,3}(?:\s|$))(?<=(?:^|[\s"'])--?(?:pass|auth)(?:[ \t]+|=))`
/** A value after -u that is not user:password: 1000:1000, https://..., C:\... */
const NOT_USER_PAIR = String.raw`(?!\d+:\d+\\?["']|[a-z][a-z0-9+.-]*://|[a-z]:[\\/])`
/**
 * Secret patterns masked in output and commands: group 1 is kept, the rest becomes "***". The syntax works in both JS and .NET
 * (PowerShell applies them remotely); case-insensitive.
 */
const SECRET_PATTERNS = [
  String.raw`(-----BEGIN [A-Z ]*PRIVATE KEY-----).*`,
  String.raw`()\bgh[pousr]_[A-Za-z0-9]{20,}`,
  String.raw`()\bgithub_pat_[A-Za-z0-9_]{20,}`,
  String.raw`()\bsk-[A-Za-z0-9_-]{16,}`,
  String.raw`()\b(?:AKIA|ASIA)[0-9A-Z]{16}\b`,
  String.raw`()\bAIza[0-9A-Za-z_-]{35}`,
  String.raw`()\bxox[abprs]-[A-Za-z0-9-]{10,}`,
  String.raw`()\b[rsp]k_(?:live|test)_[A-Za-z0-9]{10,}`,
  String.raw`()\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}`,
  String.raw`(\b[a-z][a-z0-9+.-]*://[^\s:/@]+:)[^\s@/]+(?=@)`,
  String.raw`(\bbearer\s+)[A-Za-z0-9._~+/=-]{8,}`,
  // HTTP header: Authorization: Basic ... (Bearer is handled above)
  String.raw`(\bauthorization["']?\s*[:=]\s*["']?(?:basic|digest|token|negotiate|apikey)\s+)[^\s"',]+`,
  // npm setting: _auth=...
  String.raw`(\b(?:npm_config_)?_auth["']?\s*[=:]\s*["']?)[^\s"']{4,}`,
  // command option: --token hidden, --db-password "a b", -Token 'x', --api-key=x (the value may also follow a space). Only after
  // --pass and --auth is a short number not treated as a secret
  String.raw`(${SECRET_FLAG}(?:[ \t]+|=))(?:"(?:\\.|""|[^"\\\r\n])*"|'[^'\r\n]*'|${DASH_VALUE}|(?!-|${SHORT_COUNT})\S+)`,
  // the same option in an argument array: ["--token","hidden"], and in escaped JSON: [\"--token\",\"hidden\"]
  String.raw`(["']--?${SECRET_FLAG_NAME}["']\s*,\s*)(?!["']--)(?:"(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*')`,
  String.raw`(\\"--?${SECRET_FLAG_NAME}\\"\s*,\s*\\")(?!--)[^"\\\r\n]+`,
  // curl -u user:password (the user is kept)
  ...[String.raw`"[^":\r\n]*:)(?:\\.|[^"\\\r\n])+`, String.raw`'[^':\r\n]*:)[^'\r\n]+`, String.raw`[^\s:"']+:)[^\s"']+`]
    .map((value) => String.raw`(\s-(?<=\bcurl(?:\.exe)?\s[^\r\n]*-)(?:[a-z]*u|-(?:proxy-)?user)(?:[ \t]+|=)?${value}`),
  // the same in an argument array: ["-u","user:hidden"]. docker's user (-u 1000:1000), URLs and drive paths are not secrets
  ...[String.raw`"-(?:[a-z]*u|-(?:proxy-)?user)"\s*,\s*"${NOT_USER_PAIR}[^":\r\n]*:)(?:\\.|[^"\\\r\n])+`,
    String.raw`'-(?:[a-z]*u|-(?:proxy-)?user)'\s*,\s*'${NOT_USER_PAIR}[^':\r\n]*:)(?:\\.|[^'\\\r\n])+`,
    String.raw`\\"-(?:[a-z]*u|-(?:proxy-)?user)\\"\s*,\s*\\"${NOT_USER_PAIR}[^"\\:\r\n]*:)[^"\\\r\n]+`]
    .map((value) => String.raw`((?<!\b(?:docker|podman|nerdctl)\b[^\r\n]*)${value}`),
  // sshpass -p hidden, mysql -phidden (attached: a separate word is the database name), and both in an argument array
  String.raw`(\bsshpass(?:\.exe)?\s+(?:-(?!p)\S+\s+)*-p\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|\S+)`,
  String.raw`("sshpass(?:\.exe)?"\s*,\s*"-p(?:"\s*,\s*")?)(?:\\.|[^"\\\r\n])+`,
  String.raw`(\b(?:mysql|mariadb)[a-z]*(?:\.exe)?\s(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\r\n|;&"'])*?(?<=\s)-p)(?!\d+:\d+)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s"']+)`,
  String.raw`("(?:mysql|mariadb)[a-z]*(?:\.exe)?"\s*,[^\r\n]*?"-p)(?!\d+:\d+)(?:\\.|[^"\\\r\n])+`,
  // PROXY_PASS=hidden, "DB_PASS": "hidden" (tests_pass: true is not a secret)
  String.raw`(\b[A-Za-z0-9_]*_pass(?:=["']?|["']\s*:\s*["']))(?!(?:true|false)\b)[^\s"',;]{4,}`,
  String.raw`(\b[A-Za-z0-9_]*(?:password|passwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key)["']?\s*[:=]\s*["']?)[^\s"',;]{4,}`,
]
const MASK = '***'
/**
 * Multi-line private key: begin, end, a line that looks like its body, PEM header. The syntax works in both JS and .NET;
 * case-insensitive.
 */
const KEY_PATTERNS = {
  begin: '-----BEGIN [A-Z0-9 ]*PRIVATE KEY( BLOCK)?-----',
  end: '-----END [A-Z0-9 ]*PRIVATE KEY( BLOCK)?-----',
  body: '[A-Za-z0-9+/=]{16,}',
  // the short last line of the key (only looked for directly above the end line)
  lastBody: '^[^A-Za-z0-9+/=]*[A-Za-z0-9+/=]+\\s*$',
  header: '^\\s*((Proc-Type|DEK-Info|Version|Comment):.*)?$',
}

const USAGE = `Usage: node <path>/runthere.cjs [--name <name>] [--source <name>] [--stdin] [--collect <path>]... <command> [arguments]
       node <path>/runthere.cjs [--name <name>] [--source <name>] --sequence "<command 1>" "<command 2>" ...
       node <path>/runthere.cjs --route [--source <name>] [--stdin] <command> [arguments]
       node <path>/runthere.cjs --dry-run [<command>]
       node <path>/runthere.cjs --setup [<account>@<address>] [--dry-run] [--yes]
       node <path>/runthere.cjs --doctor
       node <path>/runthere.cjs --link-deps
       node <path>/runthere.cjs --check
       node <path>/runthere.cjs --history [--computer <name>] [--limit <N>] [--raw]
       node <path>/runthere.cjs --show-output <run ID>
       node <path>/runthere.cjs --hook   (PreToolUse hook: reads the hook input from stdin)
  --name <name>   name in the run log and preferred slot (default: branch name; this computer's name is added on the remote machine)
  --check         check the connection and the main copy; runs no command; uploads a temporary script that deletes itself,
                  changes no run and no copy
  --sequence      each argument is one command line: prepare once, run in order, one log entry each; a failure does not stop the
                  rest, the exit code is the first failure's (e.g. --sequence "npx tsc --noEmit" "npx vitest run")
  --raw           with --history: print the log records as raw JSON lines
  --history       latest runs on the remote machine, from every computer (filter: --computer, count: --limit, default ${HISTORY_DEFAULT})
  --show-output   last ${OUTPUT_TAIL_LINES} lines of a run's output (run ID: last column of --history)
  --hook          heavy command gate: on a computer in "remoteOnlyComputers", reject heavy commands and suggest the remote run
  --route         on a computer in "strictComputers" run the command on the remote machine; elsewhere, or when the remote machine
                  does not answer within 5 s (with a warning), run it locally
  --stdin         send stdin along with the snapshot; the command reads it as its stdin
  --timeout <min> time limit per command (default: setting "timeoutMinutes"; the run is stopped, exit code ${TIMEOUT_EXIT_CODE})
  --grace <s>     how long the run may continue after the connection is lost (default: setting "disconnectGraceSeconds"; 0 = stop at once)
  --collect <path> result file or folder, relative to the repository root (repeatable): copied to ~/${RESULT_DIR}/<project>/<run ID> when the
                  run ends, even if the command failed (default: setting "collect"; only paths written during this run are copied,
                  the command's exit code does not change)
  --dry-run       show what would be sent: files, commits, package size, secret file check; sends nothing, writes nothing, runs nothing
  --allow-secret <path> let a new file whose name looks like a secret go this time (path or pattern, repeatable; permanent: setting "allowSecrets")
  --setup [<account>@<address>] connect this computer to the remote machine: create a key, put the public key on the remote machine,
                  add the alias to ~/.ssh/config, then run --doctor. Shows the plan and asks first. Only ssh asks for the password.
                  With --dry-run: the plan only, nothing changes
  --yes           with --setup: approve the plan without asking (the questions of ssh itself remain)
  --doctor        report whether both computers are ready for sending runs (OK | WARNING | ERROR | SKIPPED); changes nothing, takes no command,
                  also works outside a repository. Exit code: 0, ${INFRA_EXIT_CODE} with an ERROR, ${SSH_CONNECT_FAILED} without a connection
  --source        origin stored in the run log: hook | pre-push | bridge | manual (default manual)
  --link-deps     link the main worktree's node_modules into this worktree (when the dependency files are the same; instead of npm ci)
--hook, --history, --show-output, --check, --doctor, --link-deps and --setup take no command and cannot be combined with each other or with --route, --dry-run or --sequence (exit code ${USAGE_EXIT_CODE}); only --setup --dry-run is valid.
The command runs in the remote counterpart of the current folder (a subfolder if you are in one; also with --sequence and --stdin).
Settings: runthere.json → "runthere" (remoteFolder, install, prepare, env, dependencyFiles, memoryMb, remoteOnlyComputers, strictComputers, heavyPatterns, fetchOrigin, slots, timeoutMinutes, prepareTimeoutMinutes, disconnectGraceSeconds, collect, collectLimitMb, collectLimitFiles, allowSecrets, sendWarnMb, sendLimitMb, cleanOnBranchChange). Remote machine: ssh alias from ${HOST_ENV}, default ${DEFAULT_HOST}. Sender name: ${COMPUTER_ENV} (default: computer name).`

const RUN_ID_RE = /^[A-Za-z0-9._-]+$/

/** Options that take a value: option → field in opts. */
const VALUE_OPTIONS = new Map([['--name', 'name'], ['--computer', 'computer'], ['--limit', 'limit'], ['--show-output', 'output'], ['--source', 'source'],
  ['--timeout', 'minutes'], ['--grace', 'grace'], ['--collect', 'collect'], ['--allow-secret', 'allowSecrets']])
/** Options that may be repeated: values are collected in a list. */
const LIST_OPTIONS = new Set(['--collect', '--allow-secret'])
/** Options without a value: option → field in opts. */
const FLAG_OPTIONS = new Map([['--history', 'history'], ['--check', 'check'], ['--hook', 'hook'], ['--route', 'route'], ['--stdin', 'input'],
  ['--link-deps', 'deps'], ['--sequence', 'sequence'], ['--raw', 'raw'], ['--dry-run', 'preview'], ['--help', 'help'], ['-h', 'help'], ['--doctor', 'audit'], ['--setup', 'connect'], ['--yes', 'yes']])
/** Source in the log: who sent the run (suggestion of the gate, pre-push hook, a bridge, by hand). */
const SOURCES = ['hook', 'pre-push', 'bridge', 'manual']
/**
 * --stdin: written into the remote copy under a name that is unique to the run (inputFileName; sent inside the script, never enters
 * git); the command reads it as stdin, so the command line limit does not apply. INPUT_FILE is the fixed name shown on the screen
 * and in the log: a random suffix would make runs of the same command look like different commands in the log.
 */
const INPUT_FILE = '.run-input.txt'
const inputFileName = () => `.run-input-${crypto.randomBytes(MARK_TOKEN_BYTES).toString('hex')}.txt`

/** Validates the options of --history and --show-output; --computer and --limit alone also mean --history. */
function validateLogOptions(opts) {
  if (opts.computer !== undefined || opts.limit !== undefined || opts.raw) opts.history = true
  if (opts.computer !== undefined && !sanitizeName(opts.computer || '')) throw new Error('--computer needs a name')
  if (opts.limit !== undefined) {
    const n = Number(opts.limit)
    if (!Number.isInteger(n) || n < 1 || n > HISTORY_MAX) throw new Error(`--limit needs an integer between 1 and ${HISTORY_MAX}`)
    opts.limit = n
  }
  if (opts.output !== undefined && !RUN_ID_RE.test(opts.output || '')) throw new Error('--show-output needs a run ID (last column of the --history table)')
}

/** Modes of the tool: one mode at a time (exception: COMBINABLE_MODES). command: the mode takes a command. */
const MODES = [
  { option: '--hook', key: 'hook' },
  { option: '--history', key: 'history' },
  { option: '--show-output', key: 'output' },
  { option: '--check', key: 'check' },
  { option: '--doctor', key: 'audit' },
  { option: '--link-deps', key: 'deps' },
  { option: '--setup', key: 'connect' },
  { option: '--route', key: 'route', command: true },
  { option: '--dry-run', key: 'preview', command: true },
]
const COMBINABLE_MODES = [['--route', '--dry-run'], ['--setup', '--dry-run']]
/** Filters that also mean --history on their own (validateLogOptions): if --history was not written, the message shows these. */
const HISTORY_FILTERS = [['--raw', 'raw'], ['--computer', 'computer'], ['--limit', 'limit']]

/**
 * Modes that exclude each other, and a command next to a mode that takes none: usage error, nothing is silently ignored. → does the
 * mode take no command
 */
function validateModes(opts) {
  const given = (key) => opts[key] !== undefined && opts[key] !== false
  const [filter] = opts.history ? [] : HISTORY_FILTERS.filter(([, key]) => given(key))
  const modes = MODES.filter(({ key }) => given(key))
  if (filter) modes.push({ option: filter[0] })
  const names = modes.map((m) => m.option)
  if (names.length > 1 && !COMBINABLE_MODES.some((pair) => names.every((n) => pair.includes(n)))) throw new Error(`${names.join(' and ')} cannot be combined`)
  const commandless = modes.find((m) => !m.command)
  if (commandless && opts.sequence) throw new Error(`${commandless.option} and --sequence cannot be combined`)
  if (commandless && opts.command.length) throw new Error(`${commandless.option} takes no command; to run a command, remove ${commandless.option}`)
  return !!commandless
}

/** --timeout and --grace: integers within a range. */
function validateLimits(opts) {
  for (const [option, key, min, max] of [['--timeout', 'minutes', 1, MAX_LIMIT_MINUTES], ['--grace', 'grace', 0, MAX_GRACE_S]]) {
    if (opts[key] === undefined) continue
    const n = Number(opts[key])
    if (opts[key].trim() === '' || !Number.isInteger(n) || n < min || n > max) throw new Error(`${option} needs an integer between ${min} and ${max}`)
    opts[key] = n
  }
}

/**
 * Options come before the command; `--` is optional.
 * → { name?, source?, collect?, allowSecrets?, target?: { user, address }, connect, yes, preview, check, hook, route, input, deps,
 * help, history, computer?, limit?, output?, command }
 */
function parseArgs(argv) {
  const opts = { name: undefined, source: undefined, collect: undefined, computer: undefined, limit: undefined, output: undefined, target: undefined, command: [] }
  for (const key of FLAG_OPTIONS.values()) opts[key] = false
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--') {
      opts.command = argv.slice(i + 1)
      break
    }
    const valueKey = VALUE_OPTIONS.get(arg)
    if (valueKey) {
      if (argv[i + 1] === undefined || argv[i + 1].startsWith('--')) throw new Error(`${arg} needs a value`)
      opts[valueKey] = LIST_OPTIONS.has(arg) ? [...(opts[valueKey] || []), argv[i + 1]] : argv[i + 1]
      i += 1
      continue
    }
    const flagKey = FLAG_OPTIONS.get(arg)
    if (flagKey) {
      opts[flagKey] = true
      continue
    }
    if (arg.startsWith('--')) throw new Error(`Unknown option: ${arg}`)
    // The target of --setup may also stand between the options
    if (opts.connect && opts.target === undefined) {
      opts.target = arg
      continue
    }
    opts.command = argv.slice(i)
    break
  }
  if (opts.help) return opts
  const commandless = validateModes(opts)
  if (opts.yes && !opts.connect) throw new Error('--yes is only used together with --setup')
  if (opts.target !== undefined) opts.target = parseTarget(opts.target)
  if (opts.name !== undefined && !sanitizeName(opts.name || '')) throw new Error('--name needs a name')
  if (opts.name !== undefined && validRefName(cleanName(opts.name)) !== cleanName(opts.name)) throw new Error('--name must not contain ".." or end with ".lock" (not a valid git ref name)')
  if (opts.source !== undefined && !SOURCES.includes(opts.source)) throw new Error(`--source must be one of: ${SOURCES.join(', ')}`)
  validateLogOptions(opts)
  validateLimits(opts)
  if (opts.sequence) validateSequence(opts)
  if (!commandless && !opts.preview && opts.command.length === 0) throw new Error('No command given, e.g.: node runthere.cjs npx tsc --noEmit')
  if (opts.collect && commandless) throw new Error('--collect only works together with a command')
  if (opts.collect) {
    const inner = innerPaths(opts.collect)
    opts.collect = resultPaths(opts.collect)
    if (inner.length) opts.collectInner = inner
  }
  if (opts.allowSecrets && commandless) throw new Error('--allow-secret only works together with a command or --dry-run')
  if (opts.allowSecrets) opts.allowSecrets = allowPatterns(opts.allowSecrets)
  return opts
}

/**
 * --sequence: every argument is a non-empty command line; cannot be combined with --stdin or --route (stdin belongs to a single
 * command).
 */
function validateSequence(opts) {
  if (opts.input || opts.route) throw new Error('--sequence cannot be combined with --stdin or --route')
  if (opts.command.length === 0 || opts.command.some((c) => !String(c).trim())) {
    throw new Error('--sequence needs at least one command: --sequence "npx tsc --noEmit" "npx vitest run"')
  }
  opts.command = opts.command.map((c) => String(c).trim())
}

/** Branch name → folder name on the remote machine (feature/x-1 → feature-x-1). */
const cleanName = (s) => String(s).replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[-.]+|[-.]+$/g, '')

/**
 * Repairs the two forms in a cleaned name that git does not accept in a ref (git check-ref-format): a..b → a.b, x.lock → x-lock. A
 * valid name does not change.
 */
const validRefName = (name) => name.replace(/\.{2,}/g, '.').replace(/\.lock$/, '-lock')

function sanitizeName(branch) {
  return cleanName(branch).slice(0, MAX_NAME_LENGTH)
}

/**
 * Name of a work copy = sending computer + branch (or --name), so two computers sending the same branch of the same project do not
 * overwrite each other's copy. A name over the limit is cut and gets a short digest of the full name: long branches with the same
 * prefix stay apart. For this the name is passed here uncut (cleanName).
 */
function workName(computer, name) {
  const raw = validRefName(cleanName(`${computer}-${name}`))
  if (raw.length <= MAX_NAME_LENGTH) return raw
  const hash = crypto.createHash('sha256').update(`${computer}\0${name}`).digest('hex').slice(0, NAME_HASH_LENGTH)
  return `${raw.slice(0, MAX_NAME_LENGTH - NAME_HASH_LENGTH - 1).replace(/[-.]+$/, '')}-${hash}`
}

/** Copy name of a run: --name, otherwise the branch; "detached" for a detached HEAD and for a name that is empty after cleaning. */
const copyName = (computer, name, branch) => workName(computer, cleanName(name || (branch === 'HEAD' ? 'detached' : branch)) || 'detached')

/** Line of development in a slot: the branch; with a detached HEAD there is no branch, so the commit tells them apart. */
const branchLine = (branch, head) => (branch === 'HEAD' ? `HEAD@${head}` : branch)

const computerName = () => sanitizeName(process.env[COMPUTER_ENV] || os.hostname()) || 'computer'

const CMD_SPECIAL_RE = /[\s"&|<>^()]/
/** Characters a cmd line cannot carry: a line break starts a new command, Ctrl-Z ends the file (tab is fine). */
const UNSAFE_CONTROL_RE = /[\x00-\x08\x0a-\x1f]/

/**
 * Quotes an argument so that cmd does not interpret it: & | < > ^ ( ) stay inside quotes, % does not expand, a trailing backslash
 * does not swallow the quote.
 * There are two ways to write an inner quote, and no program reads both correctly:
 *  - default "" : quotes are always balanced for cmd; also safe in .cmd files that pass the argument to cmd again with %* (npx,
 *    npm).
 *  - native \" + ^ : only for real .exe files (git with the old C runtime and PowerShell split "" wrongly). Unsafe when passed to a
 *    .cmd file, so
 *    the remote side uses it only after checking that the program is an .exe (Get-CommandLine).
 * percent: written instead of %; %% in a .cmd file, PERCENT_INLINE in a cmd /c line.
 */
function quoteCmdArg(arg, { native = false, percent = '%%' } = {}) {
  const escapePercent = (s) => s.replace(/%/g, () => percent)
  if (arg !== '' && !CMD_SPECIAL_RE.test(arg)) return escapePercent(arg)
  const inner = arg.replace(/(\\*)"/g, native ? '$1$1\\"' : '$1$1""').replace(/(\\*)$/, '$1$1')
  if (native && arg.includes('"')) return escapePercent(`"${inner}"`.replace(/[()!^"<>&|]/g, '^$&'))
  return escapePercent(`"${inner}"`)
}
/** In a cmd /c line %% is not an escape: %cd:~,% expands to nothing in between and the % stays as it is. */
const PERCENT_INLINE = '%%cd:~,%'

/** Arguments → line for the .cmd file (not interpreted by the shell). */
const commandLine = (command, options) => command.map((arg) => quoteCmdArg(arg, options)).join(' ')

/** Arguments → readable line (screen, log); never passed to a shell (for that see shellLine). */
const displayLine = (command) => command.map((arg) => (arg !== '' && !CMD_SPECIAL_RE.test(arg) ? arg : `"${arg.replace(/"/g, '\\"').replace(/(\\*)$/, '$1$1')}"`)).join(' ')

/** Clear error for an argument that cannot be sent: it must not be altered silently, and a second line must not run as a command. */
function assertTransportable(command) {
  const bad = command.find((arg) => UNSAFE_CONTROL_RE.test(arg))
  if (bad === undefined) return
  throw new Error(`argument contains a line break or control character and cannot be sent to the remote machine: ${JSON.stringify(maskSecrets(bad).slice(0, 60))}. `
    + 'Put the code in a file and run the file (no commit needed, the working tree is sent)')
}

/**
 * Upper limit of the command line. cmd.exe cuts lines longer than 8191 characters and forgets the quote: an & in an argument beyond
 * the limit
 * would run as a command. The margin is for .cmd files (npx) that put the arguments into their own line with %*. UTF-8 bytes are
 * counted because cmd
 * reads the file byte by byte.
 */
const MAX_COMMAND_LINE = 8000

/**
 * A line over the limit never runs. Invoke-Job measures the whole line again after adding the redirection and the program's full
 * path.
 */
function assertLineFits(line) {
  const size = Buffer.byteLength(line)
  if (size <= MAX_COMMAND_LINE) return
  throw new Error(`command line too long: ${size} bytes (a non-ASCII character takes 2-4 bytes; limit ${MAX_COMMAND_LINE}); command not run. `
    + "Pass a file list through --stdin instead of arguments, or write it to a file the command reads")
}

/** One job from an argument list: shell line (line), second form for a real .exe (native), readable form (shown). */
function argvJob(command, suffix = '', shownSuffix = suffix) {
  return {
    line: commandLine(command) + suffix,
    // The two forms differ only for arguments that contain a double quote
    native: command.slice(1).some((arg) => arg.includes('"')) ? { program: command[0], args: commandLine(command.slice(1), { native: true }) + suffix } : null,
    shown: displayLine(command) + shownSuffix,
  }
}

/**
 * The sender's folder relative to the repository root → Windows path for the remote script ('' = root). A path that could point
 * outside the
 * copy is an error; the remote side also checks that the folder exists and is not a link (Get-RunDir).
 */
function remoteSubDir(prefix) {
  const dir = String(prefix || '').replace(/\//g, '\\').replace(/\\+$/, '')
  if (dir === '') return ''
  if (UNSAFE_CONTROL_RE.test(dir) || /[:"*?<>|]/.test(dir) || dir.split('\\').some((part) => ['', '.', '..'].includes(part))) {
    throw new Error(`subfolder cannot be used on the remote machine: ${JSON.stringify(prefix)}`)
  }
  return dir
}

/** Device names reserved by Windows, also with an extension (aux.txt). */
const RESERVED_NAME_RE = /^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[0-9\u00B9\u00B2\u00B3])(?:\s*\.|$)/i
/**
 * Case is folded only for ASCII: toUpperCase would merge names that NTFS keeps apart (such as names with a sharp s and with ss) and
 * silently drop the
 * second path. Other names NTFS treats as equal are merged remotely by their real name (Save-Results).
 */
const foldPath = (s) => s.replace(/[a-z]/g, (c) => c.toUpperCase())

/**
 * Parts of a relative path, or null: paths that lead to a parent folder, root, drive, UNC, ~, stream (a:b) or device, or that
 * Windows would turn into
 * another name (trailing dot or space), are not written. `.git` is also forbidden: git running in the downloaded folder would
 * execute settings found there.
 * Applies on both sides: requested paths (resultPaths) and names from the package (entryParts).
 */
function safeParts(name) {
  const parts = name.split('/')
  const isBad = (part) => part === '' || /[\x00-\x1F\x7F\\:"*?<>|]/.test(part) || /[. ]$/.test(part) || RESERVED_NAME_RE.test(part) || /^\.git$/i.test(part)
  return name.startsWith('~') || parts.some(isBad) ? null : parts
}

const isUnder = (name, root) => foldPath(name) === foldPath(root) || foldPath(name).startsWith(`${foldPath(root)}/`)

/** Requested paths → checked list with `/` separators. An invalid path is an error, raised before connecting. */
function checkedPaths(list, source) {
  const paths = list.map((raw) => {
    const text = String(raw).replace(/\\/g, '/').replace(/^(?:\.\/)+/, '')
    // A single trailing separator is just a way to write a folder
    const parts = safeParts(text.replace(/(?<=[^/])\/$/, ''))
    if (!parts) throw new Error(`${source}: ${JSON.stringify(raw)} is not valid; it must be a path inside the repository, relative to its root (no .., absolute path, drive, network path, ~, * or .git)`)
    return parts.join('/')
  })
  if (paths.length > MAX_RESULT_PATHS) throw new Error(`${source}: at most ${MAX_RESULT_PATHS} paths`)
  return paths
}

const outerPaths = (paths) => paths.filter((p, i) => !paths.some((q, j) => j !== i && isUnder(p, q) && (foldPath(p) !== foldPath(q) || j < i)))
/** checkedPaths, minus duplicates and paths inside another one: collecting the outer path brings the inner one along. */
const resultPaths = (list, source = '--collect') => outerPaths(checkedPaths(list, source))
/** Inner paths dropped by resultPaths: if the outer path cannot be collected, they are reported too. */
function innerPaths(list) {
  const paths = checkedPaths(list, '--collect')
  const outer = outerPaths(paths)
  return [...new Set(paths)].filter((p) => !outer.some((q) => foldPath(p) === foldPath(q)))
}

/**
 * Secret file names: only the name is checked, contents are not read. JSON patterns use word boundaries (credentialsList.json
 * passes), because false
 * alarms turn allowing into a habit. A backup suffix (x.key~, x.pem.bak) is removed first: the content is the same. Not secret
 * (HARMLESS_NAME_RES):
 * example files, public keys (id_*.pub), and .env* or id_* files that end in a source code or document extension (.env.d.ts,
 * id_rsa_test.ts).
 */
const BACKUP_SUFFIX_RE = /(?:~|\.(?:bak|backup|old|orig|save|swp))+$/i
const SECRET_NAME_RES = [
  /^\.env(?:[-_.].+)?$/i,
  /\.env$/i,
  /\.(?:pem|key|p12|pfx|kdbx)$/i,
  /^id_(?:rsa|dsa|ecdsa|ed25519)/i,
  /^(?:.*[-_. ])?credentials(?:[-_. (\d].*)?\.json$/i,
  /^client_secret.*\.json$/i,
  /(?:^|[-_. ])service[-_ ]?account(?:s|key)?(?:[-_. (\d].*)?\.json$/i,
]
const HARMLESS_NAME_RES = [
  /^\.env.*[-_.](?:example|sample|template)$/i,
  /(?:^|[-_.])(?:example|sample|template)\.env$/i,
  /\.(?:example|sample|template|schema)\.json$/i,
  /^id_.*\.pub$/i,
  /^(?:\.env|id_).*\.(?:[cm]?[jt]sx?|py|go|rs|java|cs|mdx?)$/i,
]
const baseName = (file) => file.slice(file.lastIndexOf('/') + 1)

function isSecretName(file) {
  const name = baseName(file).replace(BACKUP_SUFFIX_RE, '')
  return !HARMLESS_NAME_RES.some((re) => re.test(name)) && SECRET_NAME_RES.some((re) => re.test(name))
}

/**
 * Name part required in a wildcard pattern: at least 3 characters without separator or dot (*.pem, .env*); *e*, *.k*, ?n? match
 * almost any file.
 */
const PATTERN_NAME_RE = /[^*?./\s]{3,}/
const hasWildcard = (text) => /[*?]/.test(text)
/** Is the pattern narrow: no wildcard, or a name part of 3 characters, or a complete folder/file name without wildcard (a/**). */
const isNarrowPattern = (text) => /[^*?./\s]/.test(text) && (!hasWildcard(text) || PATTERN_NAME_RE.test(text) || text.split('/').some((part) => !hasWildcard(part) && /[^.\s]/.test(part)))

/**
 * Allow patterns → list with `/` separators; a leading / or ./ is the repository root and stays as a single /. A very broad pattern
 * (*, *.*, *e*) would silently disable the check: error.
 */
function allowPatterns(list, source = '--allow-secret') {
  return list.map((raw) => {
    const text = String(raw).trim().replace(/\\/g, '/').replace(/^(?:\.?\/)+/, '/')
    // Git Bash turns the argument /server.pem into a path in its own install folder (C:/Program Files/Git/server.pem)
    if (/^[A-Za-z]:/.test(text)) throw new Error(`${source}: ${JSON.stringify(raw)} is not valid; no drive paths. A leading / means the repository root; Git Bash turns it into a drive path, write ./ there (e.g. ./server.pem)`)
    if (!isNarrowPattern(text)) throw new Error(`${source}: ${JSON.stringify(raw)} is not valid or too broad; use a file name, a path relative to the repository root, or a pattern with a name part of at least 3 characters (e.g. /server.pem, test/**, *.pem)`)
    return text
  })
}

/** Pattern → regular expression: * and ? do not cross a folder separator, ** does; case-insensitive. */
function globRe(pattern) {
  const wild = { '**/': '(?:.*/)?', '**': '.*', '*': '[^/]*', '?': '[^/]' }
  return new RegExp(`^${pattern.replace(/\*\*\/|\*\*|[*?]|[\\^$.|+()[\]{}]/g, (m) => wild[m] || `\\${m}`)}$`, 'i')
}

/**
 * A pattern with `/` matches the whole path from the repository root, one without it matches the file name in any folder (as in
 * .gitignore); /server.pem is only the one in the root.
 */
const isAllowed = (file, patterns) => allowPatterns(patterns).some((p) => (p.includes('/') ? globRe(p.replace(/^\//, '')).test(file) : globRe(p).test(baseName(file))))

/**
 * Path to be cleaned → git pattern that finds a tracked file regardless of case. git does not fold the case of non-ASCII letters and
 * a shell
 * may garble them, so they become *. An extra match only means that a file is kept.
 */
const trackedSpec = (rel) => `:(top,icase,glob)${rel.replace(/[^\w./ -]+/g, '*')}`

/** The --stdin file is in the root of the work copy: its path relative to a subfolder. */
const inputPathFrom = (subDir, file = INPUT_FILE) => `${subDir ? '..\\'.repeat(subDir.split('\\').length) : ''}${file}`

/** Single-quoted PowerShell literal. PowerShell also treats curly single quotes (U+2018-201B) as closing: all of them are doubled. */
const psLiteral = (s) => `'${String(s).replace(/['\u2018-\u201B]/g, '$&$&')}'`

/** origin URL → folder name: https://example.com/a/project.git → project; git@host:a/b → b. */
function repoNameFromRemote(url) {
  const last = String(url || '').trim().replace(/[\\/]+$/, '').split(/[\\/:]/).pop() || ''
  return sanitizeName(last.replace(/\.git$/i, ''))
}

const isStringList = (v) => Array.isArray(v) && v.every((s) => typeof s === 'string' && s.trim() !== '')
const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/
const toPattern = (pattern) => new RegExp(pattern, 'i')

/**
 * Merges the "runthere" section with the defaults; an unknown field or a wrong type is an error, so typing mistakes do not go
 * unnoticed.
 */
function normalizeConfig(raw) {
  const section = raw === undefined || raw === null ? {} : raw
  if (typeof section !== 'object' || Array.isArray(section)) throw new Error('"runthere" must be an object')
  const unknown = Object.keys(section).filter((k) => !(k in DEFAULT_CONFIG))
  if (unknown.length) throw new Error(`unknown field in "runthere": ${unknown.join(', ')}`)
  const config = { ...DEFAULT_CONFIG, ...section }
  if (config.remoteFolder !== null && (typeof config.remoteFolder !== 'string' || sanitizeName(config.remoteFolder) !== config.remoteFolder || !config.remoteFolder)) {
    throw new Error('"runthere.remoteFolder" may contain only letters, digits, dot, hyphen and underscore')
  }
  for (const key of ['install', 'prepare']) {
    if (!Array.isArray(config[key]) || (config[key].length && !isStringList(config[key]))) throw new Error(`"runthere.${key}" must be a list of commands`)
  }
  if (!isStringList(config.dependencyFiles) || config.dependencyFiles.some((f) => path.isAbsolute(f) || f.split(/[\\/]/).includes('..'))) {
    throw new Error('"runthere.dependencyFiles" must be a list of relative paths inside the repository')
  }
  const env = config.env
  if (typeof env !== 'object' || env === null || Array.isArray(env)) throw new Error('"runthere.env" must be an object')
  for (const [k, v] of Object.entries(env)) {
    if (!ENV_NAME_RE.test(k) || typeof v !== 'string') throw new Error(`"runthere.env.${k}" is not valid (name: letters/digits/underscore, value: string)`)
  }
  if (typeof config.fetchOrigin !== 'boolean') throw new Error('"runthere.fetchOrigin" must be true or false')
  if (!Number.isInteger(config.memoryMb) || config.memoryMb <= 0) throw new Error('"runthere.memoryMb" must be a positive integer')
  if (!Number.isInteger(config.slots) || config.slots < 1 || config.slots > MAX_SLOTS) throw new Error(`"runthere.slots" must be an integer between 1 and ${MAX_SLOTS}`)
  for (const [key, min, max] of [['timeoutMinutes', 1, MAX_LIMIT_MINUTES], ['prepareTimeoutMinutes', 1, MAX_LIMIT_MINUTES], ['disconnectGraceSeconds', 0, MAX_GRACE_S],
    ['collectLimitMb', 1, MAX_RESULT_MB], ['collectLimitFiles', 1, MAX_RESULT_FILES],
    ['sendWarnMb', 0, MAX_SEND_MB], ['sendLimitMb', 0, MAX_SEND_MB]]) {
    if (!Number.isInteger(config[key]) || config[key] < min || config[key] > max) throw new Error(`"runthere.${key}" must be an integer between ${min} and ${max}`)
  }
  for (const key of ['collect', 'allowSecrets', 'cleanOnBranchChange']) {
    if (!Array.isArray(config[key]) || config[key].some((p) => typeof p !== 'string')) throw new Error(`"runthere.${key}" must be a list of paths`)
  }
  config.allowSecrets = allowPatterns(config.allowSecrets, '"runthere.allowSecrets"')
  config.cleanOnBranchChange = resultPaths(config.cleanOnBranchChange, '"runthere.cleanOnBranchChange"')
  // The path passes through a cmd line remotely: %NAME% would expand
  if (config.cleanOnBranchChange.some((p) => p.includes('%'))) throw new Error('"runthere.cleanOnBranchChange" paths cannot contain %')
  config.collect = resultPaths(config.collect, '"runthere.collect"')
  for (const key of ['remoteOnlyComputers', 'strictComputers', 'heavyPatterns']) {
    if (!Array.isArray(config[key]) || (config[key].length && !isStringList(config[key]))) throw new Error(`"runthere.${key}" must be a list of strings`)
  }
  for (const pattern of config.heavyPatterns) {
    try {
      toPattern(pattern)
    } catch {
      throw new Error(`invalid pattern in "runthere.heavyPatterns": ${pattern}`)
    }
  }
  return config
}

/** The first runthere.json with a "runthere" key, from the repository root upwards; otherwise {} (defaults). */
function findConfigSection(repoRoot) {
  for (let dir = path.resolve(repoRoot); ; dir = path.dirname(dir)) {
    const file = path.join(dir, CONFIG_FILE)
    if (fs.existsSync(file)) {
      let parsed
      try {
        parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
      } catch (e) {
        throw new Error(`cannot read ${file}: ${e.message}`)
      }
      if (parsed && typeof parsed === 'object' && CONFIG_KEY in parsed) return { file, section: parsed[CONFIG_KEY] }
    }
    if (path.dirname(dir) === dir) return { file: null, section: undefined }
  }
}

/**
 * Slot name prefix: the reusable work copies of a computer are `slot-<computer>-1..N`. Two computers never share a slot.
 */
const slotPrefix = (computer) => `slot-${cleanName(computer) || 'computer'}-`

/** Remote paths: folder names of the main copy and the work copies (under %USERPROFILE%). */
function remoteLayout(folder, name) {
  return { base: folder, workRoot: `${folder}${WORK_DIR_SUFFIX}`, name }
}

/**
 * origin URL → https URL the remote machine fetches from, or null. The GitHub ssh form is converted to https so that the URL is the
 * same for every
 * sender; git on the remote machine can map it to a read-only deploy key per repository (`url.<ssh-alias>.insteadOf`). User and
 * password in the
 * URL are removed (no secret is sent). Any other form → null (bundle).
 */
function originFetchUrl(remote) {
  let url = String(remote || '').trim()
  const scp = /^(?:ssh:\/\/)?git@github\.com[:/](.+)$/i.exec(url)
  if (scp) url = `https://github.com/${scp[1]}`
  url = url.replace(/^https:\/\/[^@/]+@/i, 'https://')
  if (!/\.git$/i.test(url)) url = `${url.replace(/\/+$/, '')}.git`
  return SAFE_URL_RE.test(url) ? url : null
}

/**
 * Runs git with a time limit (only for steps that use the network): → Ok, Text (last line), Lines (all lines). When exceeded, git
 * and the ssh it started are closed.
 */
const LIMITED_GIT_PS = String.raw`
function Invoke-LimitedGit([string]$gitArgs, [double]$seconds) {
  $psi = New-Object Diagnostics.ProcessStartInfo
  $psi.FileName = 'cmd.exe'
  $psi.Arguments = "/d /c ""git $gitArgs 2>&1"""
  $psi.WorkingDirectory = (Get-Location).ProviderPath
  $psi.UseShellExecute = $false
  $psi.RedirectStandardOutput = $true
  $proc = [Diagnostics.Process]::Start($psi)
  $read = $proc.StandardOutput.ReadToEndAsync()
  if (-not $proc.WaitForExit([int]($seconds * 1000))) {
    cmd /d /c "taskkill /PID $($proc.Id) /T /F >nul 2>nul"
    [void]$proc.WaitForExit(5000)
    return [pscustomobject]@{ Ok = $false; Text = "time limit $seconds s exceeded, fetch stopped"; Lines = @() }
  }
  $lines = @(if ($read.Wait(5000)) { "$($read.Result)".Trim() -split '\r?\n' })
  [pscustomobject]@{ Ok = ($proc.ExitCode -eq 0); Text = "$($lines | Select-Object -Last 1)"; Lines = $lines }
}
`

/** Remote script lines that fetch from origin: prints "FETCH ok" or "FETCH fail: <last line>" (ASCII). */
function fetchLines(url, seconds) {
  return [
    FETCH_ENV_PS,
    LIMITED_GIT_PS,
    `$fetch = Invoke-LimitedGit '${FETCH_GIT_OPTS} fetch -q --no-tags --prune "${url}" ${ORIGIN_REFSPEC}' ${seconds}`,
    `if ($fetch.Ok) { '${FETCH_OK}' } else { '${FETCH_FAIL}: ' + ($fetch.Text -creplace '[^\\x20-\\x7E]', '?') }`,
  ]
}

/**
 * Read-only counterpart of the fetch (--dry-run): asks origin for its branches with `ls-remote` and writes nothing remotely. The
 * list is the same as
 * after a fetch: if origin answered, old origin refs on the remote machine (a fetch would refresh or delete them) do not count.
 */
function readOnlyRefLines(url, seconds) {
  return [
    '$fresh = $false',
    ...(url ? [
      FETCH_ENV_PS,
      LIMITED_GIT_PS,
      `$heads = Invoke-LimitedGit '${FETCH_GIT_OPTS} ls-remote --heads "${url}"' ${seconds}`,
      `if ($heads.Ok) { $fresh = $true; '${FETCH_OK}'; $heads.Lines | Where-Object { $_ -match '^[0-9a-f]{40}\\s' } | ForEach-Object { $_.Substring(0, 40) } } `
        + `else { '${FETCH_FAIL}: ' + ($heads.Text -creplace '[^\\x20-\\x7E]', '?') }`,
    ] : []),
    `cmd /c "git for-each-ref --format=%(objectname)%(refname) 2>nul" | Where-Object { -not ($fresh -and $_.Substring(40).StartsWith('refs/remotes/origin/')) } | ForEach-Object { $_.Substring(0, 40) }`,
  ]
}

/** Ownership marker inside the main copy: written only by this tool, before git init. */
const BASE_MARK = String.raw`.git\runthere-main-copy`

/**
 * Does the main copy belong to this tool: missing | ours | foreign. Only the INSIDE of the folder decides: the marker (BASE_MARK) or
 * a ref
 * (refs/runthere/...). The <folder>.install stamp next to it is no proof of ownership: it survives when the folder is deleted and
 * another repository
 * is put in its place. An empty folder counts as missing. Everything else (a non-empty folder, someone else's repository) is
 * foreign: not read,
 * not written, not fetched into.
 */
const BASE_STATE_PS = String.raw`
function Get-BaseState([string]$dir) {
  if (-not (Test-Path -LiteralPath $dir)) { return 'missing' }
  if (Test-Path -LiteralPath (Join-Path $dir '.git')) {
    if (Test-Path -LiteralPath (Join-Path $dir '${BASE_MARK}')) { return 'ours' }
    $own = cmd /d /c "git -C ""$dir"" for-each-ref --count=1 --format=%(refname) ${SNAPSHOT_REF_PREFIX} 2>nul"
    if ($own) { return 'ours' }
    # Only a .git without refs: a main copy interrupted between git init and the first ref; it contains no file that could be lost.
    $any = cmd /d /c "git -C ""$dir"" for-each-ref --count=1 2>nul"
    if (($LASTEXITCODE -eq 0) -and (-not $any) -and (@(Get-ChildItem -LiteralPath $dir -Force).Count -eq 1)) { return 'missing' }
    return 'foreign'
  }
  if ((Test-Path -LiteralPath $dir -PathType Container) -and -not (Get-ChildItem -LiteralPath $dir -Force | Select-Object -First 1)) { return 'missing' }
  'foreign'
}
`
const FOREIGN_BASE = 'FOREIGN_BASE'

/**
 * Commits the remote machine already has (keeps the bundle small), or NO_BASE; with a url it fetches from origin first.
 * @param {string} folder
 * @param {string | null} [url]
 * @param {number} [fetchSeconds] time limit of the fetch
 * @param {{ readOnly?: boolean }} [options] readOnly: only asks, does not fetch (--dry-run)
 */
function buildKnownRefsScript(folder, url = null, fetchSeconds = FETCH_LIMIT_S, { readOnly = false } = {}) {
  return [
    `$base = Join-Path $env:USERPROFILE ${psLiteral(folder)}`,
    BASE_STATE_PS,
    '$state = Get-BaseState $base',
    `if ($state -eq 'foreign') { '${FOREIGN_BASE}'; exit 0 }`,
    `if ($state -eq 'missing') { 'NO_BASE'; exit 0 }`,
    'Set-Location $base',
    ...(readOnly ? readOnlyRefLines(url, fetchSeconds) : [...(url ? fetchLines(url, fetchSeconds) : []), 'cmd /c "git for-each-ref --format=%(objectname) 2>nul"']),
    'exit 0',
  ].join('\n')
}

/** Output of the known-commits script → { noBase, foreign, fetch: 'ok'|'fail'|'off', fetchError, candidates }. */
function parseKnownRefs(stdout) {
  const lines = String(stdout || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
  const failLine = lines.find((l) => l.startsWith(FETCH_FAIL))
  let fetch = 'off'
  if (lines.includes(FETCH_OK)) fetch = 'ok'
  if (failLine) fetch = 'fail'
  return {
    noBase: lines.includes('NO_BASE'),
    foreign: lines.includes(FOREIGN_BASE),
    fetch,
    fetchError: failLine ? failLine.slice(FETCH_FAIL.length).replace(/^:\s*/, '') : '',
    candidates: Array.from(new Set(lines.filter((l) => /^[0-9a-f]{40}$/.test(l)))),
  }
}

/**
 * Search for leftover processes; read-only. Two separate sets:
 *  - Proven: when starting the root process of a step, the tool writes a proof file (<slot>.proof: run | ID and start time of the
 *    script | ID and start
 *    time of the root process). It may be closed (Kill) only if all of this holds: the script is dead, the root process lives with
 *    the same ID AND the
 *    same start time, it is older than the threshold, and the slot's lock is free (held by us while closing).
 *  - Not certain: any ownerless process whose command line contains a slot path. Neither the path nor the run log proves ownership
 *    (a process started by
 *    hand looks the same): it is never closed, only counted and listed by --check.
 */
const LEFTOVERS_PS = String.raw`
# Is it still the same process: IDs are reused, so the start time must match too. The handle is opened first: while it is open the
# ID cannot be reused.
function Get-SameProcess([int]$id, [datetime]$startedAt) {
  try {
    $p = [Diagnostics.Process]::GetProcessById($id)
    [void]$p.Handle
    if ((-not $p.HasExited) -and ([math]::Abs(($p.StartTime.ToUniversalTime() - $startedAt.ToUniversalTime()).TotalSeconds) -lt 0.01)) { return $p }
  } catch { $null = $_ }
  $null
}
# Proof file: "run|script|its start|root process|its start" (UTC ticks). A half-written or corrupt file matches no process.
function Read-Proof([string]$file) {
  try {
    $id, $ownerPid, $ownerTicks, $rootPid, $rootTicks = [IO.File]::ReadAllText($file).Trim() -split '\|'
    $root = if ($rootTicks) { Get-SameProcess ([int]$rootPid) (New-Object datetime ([long]$rootTicks), 'Utc') } else { $null }
    [pscustomobject]@{ RunId = $id; Alive = [bool](Get-SameProcess ([int]$ownerPid) (New-Object datetime ([long]$ownerTicks), 'Utc')); Root = $root }
  } catch { $null }
}
# Proofs are next to the main copy and the slots. → File, Dir (slot or main copy; its lock is "$Dir.lock"), Open (.proof: the log
# record may still be open)
function Get-ProofFiles {
  foreach ($place in @(@((Split-Path $base -Parent), (Split-Path $base -Leaf)), @($workRoot, 'slot-*'))) {
    if (-not (Test-Path -LiteralPath $place[0])) { continue }
    foreach ($suffix in @('${PROOF_SUFFIX}', '.*${KEPT_PROOF_SUFFIX}')) {
      foreach ($f in @(Get-ChildItem -LiteralPath $place[0] -File -Filter "$($place[1])$suffix")) {
        $open = $f.Extension -eq '${PROOF_SUFFIX}'
        $dirName = $f.Name -replace $(if ($open) { '\.[^.]+$' } else { '\.[^.]+\.[^.]+$' }), ''
        # The filter also returns files of a neighbouring project whose name starts the same (project → project.sub): the name must
        # match exactly
        if (-not (New-Object Management.Automation.WildcardPattern $place[1], 'IgnoreCase, CultureInvariant').IsMatch($dirName)) { continue }
        [pscustomobject]@{ File = $f.FullName; Dir = (Join-Path $place[0] $dirName); Open = $open }
      }
    }
  }
}
function Test-LockHeld([string]$dir) {
  try { ([IO.File]::Open("$dir.lock", 'Open', 'ReadWrite', 'None')).Dispose(); $false }
  catch [IO.FileNotFoundException] { $false }
  catch { $true }
}
function Read-RunLog {
  $runs = @{}
  foreach ($f in @('runs.1.jsonl', 'runs.jsonl')) {
    $p = Join-Path $logDir $f
    if (-not (Test-Path -LiteralPath $p)) { continue }
    $text = $null
    for ($i = 0; ($i -lt 20) -and ($null -eq $text); $i++) { try { $text = [IO.File]::ReadAllLines($p) } catch { Start-Sleep -Milliseconds 100 } }
    foreach ($line in $text) {
      if ($line -notmatch '^\{"id":"([^"]+)"') { continue }
      $id = $Matches[1]
      if (-not $runs.ContainsKey($id)) { $runs[$id] = @{ Id = $id; Start = $null; End = $null } }
      if ($line.Contains('"event":"started"')) { $runs[$id].Start = $line } else { $runs[$id].End = $line }
    }
  }
  $runs
}
function Get-RecordTime([string]$line, [string]$field) {
  if ($line -match ('"' + $field + '":"([^"]+)"')) { return [DateTimeOffset]::Parse($Matches[1], [Globalization.CultureInfo]::InvariantCulture).UtcDateTime }
  $null
}
function Get-Leftovers {
  $proven = @{}
  foreach ($f in @(Get-ProofFiles)) {
    $proof = Read-Proof $f.File
    if ((-not $proof) -or $proof.Alive -or (-not $proof.Root)) { continue }
    $proven[$proof.Root.Id] = $true
    $age = ((Get-Date) - $proof.Root.StartTime).TotalSeconds
    $why = if (Test-LockHeld $f.Dir) { 'work copy in use by another run' } elseif ($age -lt $sweepAge) { "younger than $([math]::Round($sweepAge / 60)) min" } else { '' }
    [pscustomobject]@{ Id = $proof.Root.Id; Name = "$($proof.Root.ProcessName).exe"; Slot = (Split-Path $f.Dir -Leaf); Age = $age; Proven = $true; Kill = (-not $why); Why = $why; RunId = $proof.RunId }
  }
  $mark = (Split-Path $workRoot -Leaf) + '\slot-'
  $like = '%' + ($mark -replace '\\', '\\' -replace '_', '[_]') + '%'
  $found = @(Get-CimInstance -Query "SELECT ProcessId, CommandLine FROM Win32_Process WHERE CommandLine LIKE '$like' OR CommandLine LIKE '$($like -replace '\\\\', '/')'" -OperationTimeoutSec 10 | Where-Object { $_.ProcessId -ne $PID })
  if ($found.Count -eq 0) { return }
  $all = @{}
  foreach ($p in (Get-CimInstance -Query 'SELECT ProcessId, ParentProcessId, Name, CommandLine, CreationDate FROM Win32_Process' -OperationTimeoutSec 10)) { $all[[int]$p.ProcessId] = $p }
  # The path must match as a whole component: slot-X-1.backup is not slot-X-1
  # Independent of the culture (reason: see Test-Line): in some Windows cultures -match did not recognize the slot of a computer
  # with an I in its name
  $slotRe = New-Object regex ([regex]::Escape($workRoot) + '\\(slot-[A-Za-z0-9._-]+-\d+)(?=[\\"''\s]|$)'), 'IgnoreCase, CultureInvariant'
  foreach ($f in $found) {
    $p = $all[[int]$f.ProcessId]
    if ((-not $p) -or (-not $p.CreationDate)) { continue }
    $hit = $slotRe.Match("$($p.CommandLine)".Replace('/', '\'))
    if (-not $hit.Success) { continue }
    $slot = $hit.Groups[1].Value
    # Processes in the tree of a live connection, of a running job or of a proven leftover counted above are not counted here
    $known = $proven.ContainsKey([int]$p.ProcessId); $oldTool = $false; $foreign = $null; $at = $p
    while (-not $known) {
      $up = $all[[int]$at.ParentProcessId]
      if ((-not $up) -or ($up.ProcessId -eq $at.ProcessId) -or (-not $up.CreationDate) -or ($up.CreationDate -gt $at.CreationDate)) { break }
      if (($up.Name -like 'sshd*') -or $proven.ContainsKey([int]$up.ProcessId)) { $known = $true }
      $line = "$($up.CommandLine)".Replace('/', '\')
      if ($line -match '-File "?[^"]*runthere-run-\d+-\d+\.ps1') { $oldTool = $true }
      elseif ((-not $foreign) -and (-not $slotRe.IsMatch($line))) { $foreign = $up }
      $at = $up
    }
    if ($known) { continue }
    $dir = Join-Path $workRoot $slot
    $owner = Read-Proof "$dir${PROOF_SUFFIX}"
    if ($owner -and $owner.Alive) { continue }
    $why = 'no proof that a run of this tool started it'
    if ($oldTool) { $why = 'started by a run of this tool, but no proof was kept' }
    elseif ($foreign) { $why = "under another program: $($foreign.Name)" }
    elseif (Test-LockHeld $dir) { $why = 'work copy in use by another run' }
    [pscustomobject]@{ Id = [int]$p.ProcessId; Name = $p.Name; Slot = $slot; Age = ((Get-Date) - $p.CreationDate).TotalSeconds; Proven = $false; Kill = $false; Why = $why; RunId = '' }
  }
}
function Format-Leftover($x) {
  $text = "$($x.Name) $($x.Id), $($x.Slot), $([math]::Round($x.Age / 60)) min"
  if ($x.RunId) { $text += ", run $($x.RunId)" }
  if (-not $x.Proven) { return "$text; not certain, left alone ($($x.Why))" }
  if ($x.Why) { return "$text; not stopped now ($($x.Why))" }
  "$text; will be stopped at the end of the next run"
}
`

/**
 * One-time --timeout and --grace apply to this run only: the sweep threshold comes from the project settings (a sender cannot decide
 * how long another lost run lives).
 */
const withRunLimits = (config, { minutes, grace }) => ({
  ...config, sweepMinutes: config.timeoutMinutes, timeoutMinutes: minutes ?? config.timeoutMinutes, disconnectGraceSeconds: grace ?? config.disconnectGraceSeconds,
})

/** Age threshold of the sweep: the longest legitimate step of the project, but at least the default time limit. */
const sweepHeader = (config) => `$sweepAge = ${Math.max(DEFAULT_CONFIG.timeoutMinutes, config.sweepMinutes ?? config.timeoutMinutes, config.prepareTimeoutMinutes) * SECONDS_PER_MINUTE}`

/**
 * --check: machine name, main copy, free disk space; with a url also access to origin.
 * @param {string} folder
 * @param {string | null} [url]
 * @param {typeof DEFAULT_CONFIG} [config]
 */
function buildCheckScript(folder, url = null, config = DEFAULT_CONFIG) {
  const originLines = url ? [
    FETCH_ENV_PS,
    LIMITED_GIT_PS,
    `$origin = if ((Invoke-LimitedGit '${FETCH_GIT_OPTS} ls-remote --heads "${url}"' ${ORIGIN_CHECK_LIMIT_S}).Ok) { 'reachable (the remote machine fetches pushed commits itself)' } else { 'not reachable (everything is sent as a bundle; a read-only deploy key on the remote machine enables fetching, see README)' }`,
    '[Console]::Out.WriteLine("runthere: origin $origin")',
  ] : []
  return [
    `$base = Join-Path $env:USERPROFILE ${psLiteral(folder)}`,
    '$free = [math]::Round((Get-PSDrive C).Free / 1GB)',
    BASE_STATE_PS,
    "$hasBase = @{ ours = 'present'; missing = 'missing (created by the first run)'; foreign = 'FOREIGN: a non-empty folder this tool did not create, left alone; set another name with runthere.remoteFolder in runthere.json' }[(Get-BaseState $base)]",
    '[Console]::Out.WriteLine("runthere: $env:COMPUTERNAME, free disk $free GB, main copy $base : $hasBase")',
    `if ($free -lt ${LOW_DISK_GB}) { [Console]::Out.WriteLine("runthere: WARNING: free disk $free GB (< ${LOW_DISK_GB} GB): work copies or the Windows search index (WSearch) may be using the space, see README") }`,
    '$search = try { Get-Service -Name WSearch -ErrorAction Stop } catch { $null }',
    `if ($search -and $search.Status -eq 'Running') { [Console]::Out.WriteLine("runthere: WARNING: the Windows search service (WSearch) is running: it indexes the work copies and its index file can grow to many GB. To turn it off: Set-Service WSearch -StartupType Disabled; Stop-Service WSearch") }`,
    ...originLines,
    // Ownerless processes are only listed, none is closed
    `$workRoot = Join-Path $env:USERPROFILE ${psLiteral(`${folder}${WORK_DIR_SUFFIX}`)}`,
    `$logDir = Join-Path $env:USERPROFILE ${psLiteral(LOG_DIR)}`,
    sweepHeader(config),
    LEFTOVERS_PS,
    'try { $left = @(Get-Leftovers); $proven = @($left | Where-Object { $_.Proven })',
    '  [Console]::Out.WriteLine("runthere: processes left by finished runs: $($proven.Count) (will be stopped at the end of the next run: $(@($left | Where-Object { $_.Kill }).Count)), not certain: $($left.Count - $proven.Count); only listed here")',
    '  foreach ($x in $left) { [Console]::Out.WriteLine("  " + (Format-Leftover $x)) }',
    '} catch { [Console]::Out.WriteLine("runthere: leftover processes could not be listed ($($_.Exception.Message))") }',
    'exit 0',
  ].join('\n')
}

const psArray = (items) => `@(${items.map(psLiteral).join(', ')})`

/** Fixed body of the remote script (PowerShell 5.1). Variables come from its header (String.raw keeps the backslashes as they are). */
const REMOTE_BODY = String.raw`
# Writing may fail when the connection is lost: the run and its log continue.
function Write-Line([string]$m) { try { [Console]::Out.WriteLine($m) } catch { $null = $_ } }
function Write-ErrorLine([string]$m) { try { [Console]::Error.WriteLine($m) } catch { $null = $_ } }
# The line with the command is sent as UTF-8: the console code page would garble non-ASCII letters. The console setting stays
# unchanged, it would affect the command too.
function Write-Utf8Line([string]$m) {
  $bytes = [Text.Encoding]::UTF8.GetBytes($m + [Environment]::NewLine)
  try { $stdout.Write($bytes, 0, $bytes.Length); $stdout.Flush() } catch { $null = $_ }
}
# An install, prepare or git step: with its own time limit, through cmd (PowerShell 5.1 stops at every stderr line of a native
# program).
# When the limit is exceeded or the run is stopped, the processes of this step are closed; those left on purpose by earlier steps
# (such as Docker) stay.
# Output is passed on byte by byte without waiting for the write, so the limit works even if the other end does not read.
function Invoke-Step([string]$line) {
  Assert-NotCut
  $before = @(Get-GroupProcesses $prepGroup | ForEach-Object { $_.Id })
  $psi = New-Object Diagnostics.ProcessStartInfo
  $psi.FileName = 'cmd.exe'
  $psi.Arguments = "/d /c ""$line 2>&1"""
  $psi.WorkingDirectory = (Get-Location).ProviderPath
  $psi.UseShellExecute = $false
  $psi.RedirectStandardOutput = $true
  $proc = [Diagnostics.Process]::Start($psi)
  $begin = $quietFrom = Get-Date
  Write-Proof $proc
  $from = $proc.StandardOutput.BaseStream
  $buffer = New-Object byte[] 8192
  $read = $null; $write = $null; $ended = $false; $lastByte = 10
  while ($true) {
    try {
      if ($write -and $write.Wait(100)) { $write = $null }
      if ((-not $write) -and (-not $ended)) {
        if (-not $read) { $read = $from.ReadAsync($buffer, 0, $buffer.Length) }
        if ($read.Wait(100)) {
          $n = $read.Result; $read = $null; $quietFrom = Get-Date
          if ($n -le 0) { $ended = $true }
          else { $lastByte = $buffer[$n - 1]; $script:lastSent = $quietFrom; $write = $stdout.WriteAsync($buffer, 0, $n) }
        }
      }
    } catch {
      if ($read -and $read.IsFaulted) { $read = $null; $ended = $true }
      if ($write -and $write.IsFaulted) { $write = $null }
    }
    # If the step ended but left a background process that holds its output, that process is not waited for
    if ($proc.WaitForExit($(if ($ended) { 200 } else { 0 })) -and (-not $write) -and ($ended -or (((Get-Date) - $quietFrom).TotalSeconds -ge 1))) { break }
    Send-Beat
    $script:cut = Get-CutReason $null
    $late = ((Get-Date) - $begin).TotalSeconds -ge $prepLimitSeconds
    if (-not ($cut -or $late)) { continue }
    $closed = @(Stop-Group $prepGroup 0 $before)
    # Without a group the tree is closed after checking start times (taskkill /T could also close a stranger that inherited an ID)
    if (-not $prepGroup) { $closed = @('x') * (Stop-ProvenTree $proc) }
    if ($cut) { throw "$($cutText[$cut]); preparation step stopped, command not started" }
    $script:prepState = '${PREP_TIMEOUT_STATE}'
    throw "preparation step exceeded its time limit of $([math]::Round($prepLimitSeconds / 60, 1)) min and was closed ($($closed.Count) process(es)): $(Protect-Text $line); command not started, the next run starts the step again (limit: runthere.prepareTimeoutMinutes)"
  }
  if ($lastByte -ne 10) { Write-Line '' }
  if ($proc.ExitCode -ne 0) { throw "failed ($($proc.ExitCode)): $(Protect-Text $line)" }
}
# Dependency key from git blob IDs: the target commit's key is known before checkout (used to choose the slot). The main copy's key
# uses HEAD's blobs,
# but only if these files are unchanged; otherwise '-dirty' (not linked). File digests are not used: line ending conversion (CRLF)
# makes the same content differ.
function Get-DepsKeyAt([string]$rev) {
  ($depsFiles | ForEach-Object {
    $b = cmd /d /c "git rev-parse --verify -q ""$($rev):$_"" 2>nul"
    if ($LASTEXITCODE -eq 0 -and $b) { "$b".Trim() } else { '-' }
  }) -join '/'
}
function Get-BaseDepsKey {
  $files = ($depsFiles | ForEach-Object { """$_""" }) -join ' '
  cmd /d /c "git diff --quiet HEAD -- $files 2>nul"
  if ($LASTEXITCODE -ne 0) { return '-dirty' }
  Get-DepsKeyAt 'HEAD'
}
function Read-Stamp([string]$file) { if (Test-Path $file) { "$(Get-Content $file -Raw)".Trim() } else { '' } }
# Slot: a free one (its lock can be taken) among this computer's reusable work copies. Order: same branch/name > same dependencies >
# new slot >
# least recently used. New slots come before the last group so that branches with different dependencies do not reinstall packages
# on every switch.
# If all are busy, wait until one is free. The lock is released when the run ends.
function Open-Slot([string]$wantedDeps) {
  $deadline = (Get-Date).AddSeconds($lockTimeout); $waiting = $false
  while ($true) {
    $slots = @(1..$slotMax | ForEach-Object {
      $dir = Join-Path $workRoot "$slotPrefix$_"
      $used = if (Test-Path "$dir.branch") { (Get-Item "$dir.branch").LastWriteTimeUtc } else { [datetime]::MinValue }
      [pscustomobject]@{ Dir = $dir; Exists = (Test-Path (Join-Path $dir '.git')); Name = (Read-Stamp "$dir.branch"); Deps = (Read-Stamp "$dir.deps"); Used = $used }
    })
    $same = @($slots | Where-Object { $_.Exists -and $_.Name -eq $name })
    $deps = @($slots | Where-Object { $_.Exists -and $_.Name -ne $name -and $_.Deps -eq $wantedDeps } | Sort-Object Used)
    $other = @($slots | Where-Object { $_.Exists -and $_.Name -ne $name -and $_.Deps -ne $wantedDeps } | Sort-Object Used)
    $new = @($slots | Where-Object { -not $_.Exists })
    foreach ($s in ($same + $deps + $new + $other)) {
      try { return [pscustomobject]@{ Dir = $s.Dir; Lock = [IO.File]::Open("$($s.Dir).lock", 'OpenOrCreate', 'ReadWrite', 'None') } }
      catch { $null = $_ }
    }
    if ((Get-Date) -gt $deadline) { throw "all $slotMax work copies busy for $lockTimeout s" }
    if (-not $waiting) { Write-Line "runthere: all $slotMax work copies of this computer busy, waiting ..."; $waiting = $true }
    Assert-NotCut
    Start-Sleep -Seconds 3
  }
}
# ---- Process tree, connection and time ----
# kernel32 calls are defined without a compiler (Add-Type would start csc.exe on every run).
function New-NativeApi {
  $type = [AppDomain]::CurrentDomain.DefineDynamicAssembly((New-Object Reflection.AssemblyName 'RunthereNative'), 'Run').DefineDynamicModule('M').DefineType('RunthereNative', 'Public, Class')
  foreach ($f in @(
    @('CreateJobObjectW', [IntPtr], @([IntPtr], [IntPtr])), @('SetInformationJobObject', [bool], @([IntPtr], [int], [IntPtr], [int])),
    @('QueryInformationJobObject', [bool], @([IntPtr], [int], [IntPtr], [int], [IntPtr])), @('AssignProcessToJobObject', [bool], @([IntPtr], [IntPtr])),
    @('IsProcessInJob', [bool], @([IntPtr], [IntPtr], [IntPtr])))) {
    $type.DefinePInvokeMethod($f[0], 'kernel32.dll', 'Public, Static, PinvokeImpl', 'Standard', $f[1], [Type[]]$f[2], 'Winapi', 'Unicode').SetImplementationFlags('PreserveSig')
  }
  $type.CreateType()
}
# JOBOBJECT_EXTENDED_LIMIT_INFORMATION (64-bit): 144 bytes, LimitFlags at byte 16.
function Set-GroupFlags($group, [int]$flags) {
  $buffer = [Runtime.InteropServices.Marshal]::AllocHGlobal(144)
  try {
    [Runtime.InteropServices.Marshal]::Copy((New-Object byte[] 144), 0, $buffer, 144)
    [Runtime.InteropServices.Marshal]::WriteInt32($buffer, 16, $flags)
    $native::SetInformationJobObject($group, 9, $buffer, 144)
  } finally { [Runtime.InteropServices.Marshal]::FreeHGlobal($buffer) }
}
# Process group = Job Object. The script joins it before the step, so every process started later is a member from birth and none
# can escape. Groups are
# nested (each inside the previous one): prepare (closed only on timeout) > 1st command > 2nd command ...; closing a group also
# closes the ones inside.
# 0x2000 KILL_ON_JOB_CLOSE (command groups): if the script is killed, Windows closes the tree. 0x800 BREAKAWAY_OK: a program that
# asks to leave the job can still start.
function Open-Group([int]$flags) {
  try {
    if (-not $native) { $script:native = New-NativeApi }
    $group = $native::CreateJobObjectW([IntPtr]::Zero, [IntPtr]::Zero)
    if (($group -eq [IntPtr]::Zero) -or -not (Set-GroupFlags $group $flags)) { throw 'job object not created' }
    if (-not $native::AssignProcessToJobObject($group, [Diagnostics.Process]::GetCurrentProcess().Handle)) { throw 'process not accepted' }
    $script:groups += $group
    return $group
  } catch {
    if (-not $groupWarned) { Write-Line "runthere: process group not available ($($_.Exception.Message)); leftover processes of this run cannot be stopped" }
    $script:groupWarned = $true
  }
  $null
}
# At the end of the script: clear the flags so that closing the group does not affect the script's exit code (the members are
# already closed).
function Close-Groups { foreach ($group in $groups) { try { [void](Set-GroupFlags $group 0) } catch { $null = $_ } } }
# Live members of the group other than the script. Membership is checked again through an open handle: a stranger that inherited the
# ID cannot enter the list.
function Get-GroupProcesses($group) {
  if (-not $group) { return }
  $size = 8 + 8 * 4096
  $buffer = [Runtime.InteropServices.Marshal]::AllocHGlobal($size)
  $answer = [Runtime.InteropServices.Marshal]::AllocHGlobal(4)
  try {
    if (-not $native::QueryInformationJobObject($group, 3, $buffer, $size, [IntPtr]::Zero)) { return }
    $count = [Runtime.InteropServices.Marshal]::ReadInt32($buffer, 4)
    for ($i = 0; $i -lt $count; $i++) {
      $id = [int][Runtime.InteropServices.Marshal]::ReadInt64($buffer, 8 + 8 * $i)
      if ($id -eq $PID) { continue }
      try {
        $p = [Diagnostics.Process]::GetProcessById($id)
        [Runtime.InteropServices.Marshal]::WriteInt32($answer, 0)
        if ($native::IsProcessInJob($p.Handle, $group, $answer) -and ([Runtime.InteropServices.Marshal]::ReadInt32($answer) -ne 0) -and (-not $p.HasExited)) { $p }
      } catch { $null = $_ }
    }
  } finally { [Runtime.InteropServices.Marshal]::FreeHGlobal($buffer); [Runtime.InteropServices.Marshal]::FreeHGlobal($answer) }
}
# Closes the group's processes ($keep: IDs to leave alone); those already ending get $settleMs. → names of the closed ones
function Stop-Group($group, [int]$settleMs, [int[]]$keep = @()) {
  $names = @()
  $until = (Get-Date).AddMilliseconds($settleMs)
  while (((Get-Date) -lt $until) -and @(Get-GroupProcesses $group).Count) { Start-Sleep -Milliseconds 50 }
  # New processes may start while closing: repeat until the list is empty
  for ($round = 0; $round -lt 50; $round++) {
    $left = @(Get-GroupProcesses $group | Where-Object { $_.Id -notin $keep })
    if ($left.Count -eq 0) { break }
    foreach ($p in $left) {
      try { $name = "$($p.ProcessName) $($p.Id)"; $p.Kill(); if ($name -notlike 'conhost*') { $names += $name } } catch { $null = $_ }
    }
    Start-Sleep -Milliseconds 50
  }
  $names
}
# Connection = the nearest sshd above the script. Chain: script < login shell < sshd. If the login shell or its parent is dead, the
# connection was lost while
# the script was starting. If there is no sshd above at all (script started by hand), there is no connection to watch.
function Watch-Connection {
  try {
    $all = @{}
    foreach ($p in (Get-CimInstance -Query 'SELECT ProcessId, ParentProcessId, Name, CreationDate FROM Win32_Process' -OperationTimeoutSec 10)) { $all[[int]$p.ProcessId] = $p }
    $at = $all[$PID]
    for ($depth = 1; $depth -lt 32; $depth++) {
      $up = $all[[int]$at.ParentProcessId]
      if ((-not $up) -or ($up.CreationDate -and ($up.CreationDate -gt $at.CreationDate))) {
        if ($depth -le 2) { $script:lostAt = Get-Date }
        return
      }
      if ($up.Name -like 'sshd*') {
        $script:connection = [Diagnostics.Process]::GetProcessById([int]$up.ProcessId)
        [void]$connection.Handle
        return
      }
      $at = $up
    }
  } catch { Write-Line "runthere: connection cannot be watched ($($_.Exception.Message)); the time limit still applies" }
}
# Must the run stop: '' | cancelled | interrupted | timeout. $from: start of the command (the time limit is per command; not used
# while preparing).
function Get-CutReason($from) {
  if (Test-Path -LiteralPath $cancelFile) { return 'cancelled' }
  if ($connection -and (-not $lostAt) -and $connection.HasExited) { $script:lostAt = Get-Date }
  if ($lostAt -and (((Get-Date) - $lostAt).TotalSeconds -ge $graceSeconds)) { return 'interrupted' }
  if ($from -and (((Get-Date) - $from).TotalSeconds -ge $limitSeconds)) { return 'timeout' }
  ''
}
$cutText = @{
  'cancelled' = 'cancelled by the sender'; 'interrupted' = "connection lost, not finished within $graceSeconds s"
  'timeout' = "time limit of $([math]::Round($limitSeconds / 60, 1)) min exceeded"
}
# Between prepare steps and while waiting for a lock: a run whose sender is gone must not stay in the queue.
function Assert-NotCut { $script:cut = Get-CutReason $null; if ($cut) { throw "$($cutText[$cut]); command not started" } }
# A mark line, without waiting for the write: if the other end does not read while a lock is held, the script must not hang. The
# line is skipped if the previous write is still pending.
function Send-Mark([string]$text, [int]$waitMs) {
  try {
    if ($script:markWrite -and -not $script:markWrite.Wait($waitMs)) { return }
    $bytes = [Text.Encoding]::ASCII.GetBytes($text + [Environment]::NewLine)
    $script:markWrite = $stderrStream.WriteAsync($bytes, 0, $bytes.Length)
    [void]$script:markWrite.Wait($waitMs)
  } catch { $script:markWrite = $null }
}
# A short line after a long silence: if the other end is dead, data that cannot be delivered ends sshd and the loss is noticed (the
# sender filters the line out).
function Send-Beat {
  if ($beat -and (-not $lostAt) -and (((Get-Date) - $script:lastSent).TotalSeconds -ge $beatSeconds)) { $script:lastSent = Get-Date; Send-Mark "$beatMark $beat" 200 }
}
# Ownership proof: ID of the run, this script and the root process of the step (ID + start time). Written next to the copy whose
# lock we hold.
function Write-Proof($root, [string]$runId = $jobs[0].RunId) {
  try {
    $parts = @($runId) + @(@([Diagnostics.Process]::GetCurrentProcess(), $root) | Where-Object { $_ } | ForEach-Object { $_.Id; $_.StartTime.ToUniversalTime().Ticks })
    [IO.File]::WriteAllText("$proofDir${PROOF_SUFFIX}", ($parts -join '|'))
  } catch { Write-LogWarning $_.Exception.Message }
}
function Remove-Proof { if ($proofDir) { Remove-Item -LiteralPath "$proofDir${PROOF_SUFFIX}" -Force -ErrorAction SilentlyContinue } }
# An open record is completed from its started line; the old line does not change, readers join the two by ID.
function Close-Record($run, [string]$note) {
  if ((-not $run) -or $run.End -or (-not $run.Start)) { return }
  $at = $run.Start.IndexOf(',"event":"started"')
  if ($at -lt 0) { return }
  $end = Get-Date
  $from = Get-RecordTime $run.Start 'started'
  $seconds = if ($from) { ($end.ToUniversalTime() - $from).TotalSeconds } else { 0 }
  $fields = $run.Start.Substring($at + 1).TrimEnd('}').Replace('"event":"started"', '"event":"finished"')
  Add-LogRecord $run.Start.Substring(0, $at) ($fields + ',"ended":"' + (Format-Time $end) + '","seconds":' + (Format-Seconds $seconds) + ',"exit":' + $cutExits['interrupted'] + ',"state":"interrupted","output":"","note":' + (ConvertTo-JsonText $note))
}
# Closes a proven root process and everything below it. While a handle is open the ID cannot be reused: a process with this parent
# ID that started later is
# really its child. Repeated until no new child appears, for children started while closing. → number of closed processes
function Stop-ProvenTree($root) {
  $tree = @{ $root.Id = @{ Process = $root; Start = $root.StartTime } }
  $fresh = @($root); $closed = 0
  while ($fresh.Count) {
    foreach ($p in $fresh) { try { $p.Kill(); $closed++ } catch { $null = $_ } }
    $fresh = @(foreach ($c in @(Get-CimInstance -Query 'SELECT ProcessId, ParentProcessId, CreationDate FROM Win32_Process' -OperationTimeoutSec 10)) {
      $up = $tree[[int]$c.ParentProcessId]
      if ((-not $up) -or $tree.ContainsKey([int]$c.ProcessId) -or ($c.ProcessId -eq $PID) -or (-not $c.CreationDate) -or ($c.CreationDate -lt $up.Start)) { continue }
      $p = Get-SameProcess ([int]$c.ProcessId) $c.CreationDate
      if ($p) { $tree[$p.Id] = @{ Process = $p; Start = $c.CreationDate }; $p }
    })
  }
  $closed
}
# Runs whose script is dead (killed, or the machine restarted): the record is closed; if the root process still lives, it is closed
# when older than the threshold,
# otherwise its proof is kept. Only called while we hold "$dir.lock".
function Clear-DeadRuns([string]$dir) {
  foreach ($f in @(Get-ProofFiles | Where-Object { $_.Dir -eq $dir })) {
    try {
      $proof = Read-Proof $f.File
      if ($proof -and $proof.Alive) { continue }
      if ($proof -and $f.Open) { Close-Record (Read-RunLog)[$proof.RunId] 'job script ended without a result (killed or restart)' }
      if ($proof -and $proof.Root) {
        if (((Get-Date) - $proof.Root.StartTime).TotalSeconds -lt $sweepAge) {
          if ($f.Open) { Move-Item -LiteralPath $f.File -Destination "$dir.$($proof.RunId)${KEPT_PROOF_SUFFIX}" -Force }
          continue
        }
        Write-Line "runthere: leftover of run $($proof.RunId) stopped ($(Stop-ProvenTree $proof.Root) process(es)): $(Split-Path $dir -Leaf)"
      }
      Remove-Item -LiteralPath $f.File -Force
    } catch { Write-LogWarning $_.Exception.Message }
  }
}
# Sweep: for example leftovers of a prepare step whose script was killed. Only proven ones are closed, the rest is counted. An error
# here never affects the run.
function Invoke-Sweep {
  try {
    foreach ($dir in @(Get-ProofFiles | ForEach-Object { $_.Dir } | Sort-Object -Unique)) {
      try { $held = [IO.File]::Open("$dir.lock", 'OpenOrCreate', 'ReadWrite', 'None') } catch { continue }
      try { Clear-DeadRuns $dir } finally { $held.Dispose() }
    }
    $unsure = @(Get-Leftovers | Where-Object { -not $_.Proven }).Count
    if ($unsure) { Write-Line "runthere: $unsure process(es) in work copies without proof of origin, left alone (list: --check)" }
  } catch { Write-Line "runthere: leftover check skipped ($($_.Exception.Message))" }
}
# Lock left by an interrupted git. Only called while we hold the folder's lock; a fetch reads the main copy without that lock, so
# nothing is touched while a live git
# that may have written it (started before the last write) exists: wait briefly for it to end.
function Remove-StaleGitLocks([string]$what, [string[]]$dirs) {
  try {
    $locks = @($dirs | Where-Object { $_ -and (Test-Path -LiteralPath $_) } | ForEach-Object { Get-ChildItem -LiteralPath $_ -File -Force -Filter '*.lock' })
    if ($locks.Count -eq 0) { return }
    $removed = @(); $until = (Get-Date).AddSeconds($gitLockWait)
    while ($true) {
      $gits = @(Get-CimInstance -Query "SELECT ProcessId, CreationDate FROM Win32_Process WHERE Name = 'git.exe'" -OperationTimeoutSec 10)
      $left = @(); $holder = $null
      foreach ($l in $locks) {
        $l.Refresh()
        if (-not $l.Exists) { continue }
        $maybe = $gits | Where-Object { (-not $_.CreationDate) -or ($_.CreationDate.ToUniversalTime() -le $l.LastWriteTimeUtc) } | Select-Object -First 1
        if ($maybe) { $holder = $maybe.ProcessId; $left += $l; continue }
        try { ([IO.File]::Open($l.FullName, 'Open', 'ReadWrite', 'None')).Dispose(); $l.Delete(); $removed += $l.Name } catch { $left += $l }
      }
      $locks = $left
      if (($locks.Count -eq 0) -or ((Get-Date) -ge $until)) { break }
      Start-Sleep -Milliseconds 500
    }
    if ($removed.Count) { Write-Line "runthere: stale git lock removed from $($what): $($removed -join ', ')" }
    $why = if ($holder) { "a running git may own it (process $holder)" } else { 'it could not be deleted (open in another program or no permission); delete it on the remote machine if git keeps failing' }
    if ($locks.Count) { Write-Line "runthere: git lock left in place in $what, $($why): $(($locks | ForEach-Object { $_.Name }) -join ', ')" }
  } catch { Write-Line "runthere: git locks of $what not checked ($($_.Exception.Message))" }
}
# The slot's git folder (under .git\worktrees of the main copy), if the main copy also points to this slot. Otherwise empty.
function Get-SlotGitDir([string]$dir) {
  $link = Join-Path $dir '.git'
  if (-not (Test-Path -LiteralPath $link -PathType Leaf)) { return }
  $own = Join-Path $base ".git\worktrees\$(([IO.File]::ReadAllText($link)).Trim() -replace '^.*[\\/]', '')"
  $back = Join-Path $own 'gitdir'
  if ((Test-Path -LiteralPath $back) -and ((([IO.File]::ReadAllText($back)).Trim() -replace '[\\/]\.git$', '' -replace '^.*[\\/]', '') -eq (Split-Path $dir -Leaf))) { $own }
}
# One run at a time per folder: a file lock, released automatically when the process ends.
function Lock-Path([string]$file, [string]$what) {
  $deadline = (Get-Date).AddSeconds($lockTimeout); $waiting = $false
  while ($true) {
    try { return [IO.File]::Open($file, 'OpenOrCreate', 'ReadWrite', 'None') }
    catch {
      if ((Get-Date) -gt $deadline) { throw "$what busy for $lockTimeout s" }
      if (-not $waiting) { Write-Line "runthere: $what busy, waiting ..."; $waiting = $true }
      Assert-NotCut
      Start-Sleep -Seconds 3
    }
  }
}
# missing | link | folder; a link whose target is gone is still a link. A path that cannot be read is an error, not missing.
function Get-PathKind([string]$path) {
  try { $attributes = [IO.File]::GetAttributes($path) }
  catch [IO.FileNotFoundException] { return 'missing' }
  catch [IO.DirectoryNotFoundException] { return 'missing' }
  if ($attributes -band [IO.FileAttributes]::ReparsePoint) { return 'link' }
  'folder'
}
# Counterpart of the sender's subfolder in the copy. A path that leaves the copy or passes through a link is rejected.
function Get-RunDir([string]$root, [string]$rel) {
  $full = [IO.Path]::GetFullPath((Join-Path $root $rel))
  if (-not $full.StartsWith([IO.Path]::GetFullPath($root) + '\', 'OrdinalIgnoreCase')) { throw "folder $rel is outside the work copy; command not started" }
  $at = $root
  foreach ($part in ($rel -split '\\')) {
    $at = Join-Path $at $part
    if (((Get-PathKind $at) -ne 'folder') -or -not (Test-Path -LiteralPath $at -PathType Container)) {
      throw "folder $rel does not exist in the work copy (git does not carry empty or ignored folders; links are not followed); command not started"
    }
  }
  $full
}
# The slot changed to another branch: files listed in the settings (runthere.cleanOnBranchChange) are deleted. Only files that git
# ignores and does not track; no
# folders, links are not followed (the node_modules link leads to the main copy). A file that cannot be deleted stops the run: a
# command using the previous branch's settings would give a wrong result.
function Remove-BranchFiles {
  $gone = @()
  for ($i = 0; $i -lt $cleanPaths.Count; $i++) {
    $rel = $cleanPaths[$i]; $at = $work; $kind = 'folder'
    foreach ($part in ($rel -split '/')) {
      if ($kind -ne 'folder') { break }
      $at = Join-Path $at $part
      $kind = Get-PathKind $at
    }
    if (($kind -ne 'folder') -or (Test-Path -LiteralPath $at -PathType Container)) { continue }
    cmd /d /c "git check-ignore -q -- ""$rel"" 2>nul"
    if ($LASTEXITCODE -ne 0) { continue }
    # check-ignore reports a tracked .env as ignored when asked for .ENV. 1 = nothing tracked; 0 (tracked) and errors: leave it
    cmd /d /c "git ls-files --error-unmatch -- ""$($cleanSpecs[$i])"" >nul 2>nul"
    if ($LASTEXITCODE -ne 1) { continue }
    [IO.File]::SetAttributes($at, 'Normal')
    [IO.File]::Delete($at)
    $gone += $rel
  }
  if ($gone.Count) { Write-Line "runthere: branch changed, ignored files of the previous one removed: $($gone -join ', ')" }
}
function Install-Deps([string]$dir) {
  Set-Location $dir
  foreach ($c in $installCommands) { Invoke-Step $c }
}
# Type cache seed: if a new slot has no *.tsbuildinfo in its root, it is copied from the most recently used free slot of the same
# project. Key: same TypeScript
# version, dependency files and tsconfig*.json; otherwise nothing is copied. A busy slot (lock not available) is skipped because its
# file may be half written. An error here never stops the run.
function Get-SeedKey([string]$dir) {
  $ts = Join-Path $dir 'node_modules\typescript\package.json'
  if (-not (Test-Path $ts)) { return '' }
  $parts = @("ts=$((Get-Content $ts -Raw | ConvertFrom-Json).version)")
  $files = @($depsFiles) + @(Get-ChildItem $dir -Filter 'tsconfig*.json' -File | Sort-Object Name | ForEach-Object { $_.Name })
  foreach ($f in $files) {
    $p = Join-Path $dir $f
    $parts += if (Test-Path $p) { "$f=$((Get-FileHash $p -Algorithm SHA256).Hash)" } else { "$f=-" }
  }
  $parts -join '|'
}
function Copy-TypeCache([string]$target) {
  try {
    $wantKey = $null
    $sources = @(Get-ChildItem $workRoot -Directory -Filter 'slot-*' | Where-Object { ($_.FullName -ne $target) -and (Test-Path "$($_.FullName).branch") } |
      Sort-Object { (Get-Item "$($_.FullName).branch").LastWriteTimeUtc } -Descending)
    foreach ($s in $sources) {
      $files = @(Get-ChildItem $s.FullName -Filter '*.tsbuildinfo' -File | Where-Object { -not (Test-Path (Join-Path $target $_.Name)) })
      if ($files.Count -eq 0) { continue }
      try { $held = [IO.File]::Open("$($s.FullName).lock", 'OpenOrCreate', 'ReadWrite', 'None') } catch { continue }
      try {
        if ($null -eq $wantKey) { $wantKey = Get-SeedKey $target }
        if ((-not $wantKey) -or ((Get-SeedKey $s.FullName) -ne $wantKey)) { continue }
        foreach ($f in $files) { Copy-Item $f.FullName (Join-Path $target $f.Name) }
        Write-Line "runthere: type cache seeded from $($s.Name): $(($files | ForEach-Object { $_.Name }) -join ', ')"
        return
      } finally { $held.Dispose() }
    }
  } catch { Write-Line "runthere: type cache not seeded ($($_.Exception.Message))" }
}

# Run log: an error here never stops the run (a warning; the command's exit code is unchanged).
function Write-LogWarning([string]$m) { [Console]::Error.WriteLine("runthere: run log could not be written ($m); the run is not affected") }
function Format-Time([datetime]$t) { $t.ToString('yyyy-MM-ddTHH:mm:sszzz', [Globalization.CultureInfo]::InvariantCulture) }
function ConvertTo-JsonText([string]$s) { '"' + ((($s -creplace '[^\x20-\x7E]', '?') -replace '\\', '\\') -replace '"', '\"') + '"' }
# Culture-independent: in some Windows cultures -match does not count the letter I as [A-Za-z], and a key body would be missed.
function Test-Line([string]$s, [string]$pattern) { [regex]::IsMatch($s, $pattern, 'IgnoreCase, CultureInvariant') }
function Test-LastBody($lines, [int]$k, [string]$prefix) {
  if (($k -gt 0) -and (Test-Line $lines[$k - 1] $keyBody)) { return $true }
  $line = "$($lines[$k])"
  if ($line.StartsWith($prefix, 'Ordinal')) { $line = $line.Substring($prefix.Length) }
  Test-Line $line $keyLastBody
}
# -replace depends on the culture too: in some Windows cultures a lower case end line (private) left the text before it unmasked.
function Hide-BeforeEnd([string]$s) { [regex]::Replace($s, ('^.*?(?=' + $keyEnd + ')'), '***', 'IgnoreCase, CultureInvariant') }
# A multi-line private key is masked line by line (same rule as maskKeyBlocks).
function Protect-Lines($lines) {
  $out = @($lines)
  for ($i = 0; $i -lt $out.Count; $i++) {
    if (Test-Line $out[$i] $keyBegin) {
      $stop = $i + 1
      while (($stop -lt $out.Count) -and (-not (Test-Line $out[$stop] $keyEnd)) -and (-not (Test-Line $out[$stop] $keyBegin))) { $stop++ }
      $closed = ($stop -lt $out.Count) -and (Test-Line $out[$stop] $keyEnd)
      if (Test-Line $out[$i] $keyEnd) { continue }
      for ($k = $i + 1; $k -lt $stop; $k++) {
        if ((-not $closed) -and (-not (Test-Line $out[$k] $keyBody)) -and (-not (Test-Line $out[$k] $keyHeader))) { break }
        $out[$k] = '***'
      }
      if ($closed) { $out[$stop] = Hide-BeforeEnd $out[$stop]; $i = $stop }
    } elseif (Test-Line $out[$i] $keyEnd) {
      $prefix = $out[$i].Substring(0, [regex]::Match($out[$i], $keyEnd, 'IgnoreCase, CultureInvariant').Index)
      $out[$i] = Hide-BeforeEnd $out[$i]
      for ($k = $i - 1; $k -ge 0; $k--) {
        if ((-not (Test-Line $out[$k] $keyBody)) -and -not (($k -eq $i - 1) -and (Test-LastBody $out $k $prefix))) { break }
        $out[$k] = '***'
      }
    }
  }
  $out | ForEach-Object { Protect-Text $_ }
}
function Protect-Text([string]$s) {
  # CultureInvariant: in some Windows cultures I and i do not match, and --API-KEY would stay unmasked.
  foreach ($p in $maskPatterns) { $s = [regex]::Replace($s, $p, '$1***', 'IgnoreCase, CultureInvariant') }
  foreach ($l in $maskLiterals) { $s = $s.Replace($l, '***') }
  $s
}
# Rotation under a lock: otherwise two runs that both see a full file could overwrite the file just rotated. The size is measured
# again under the lock.
# If it fails (another writer holds the file), the next line tries again.
function Move-FullLog([string]$file) {
  $held = $null
  try {
    $held = [IO.File]::Open("$file.lock", 'OpenOrCreate', 'ReadWrite', 'None')
    if ((Get-Item -LiteralPath $file).Length -gt $rotateBytes) { Move-Item -Force $file (Join-Path $logDir 'runs.1.jsonl') }
  } catch { $null = $_ } finally { if ($held) { $held.Dispose() } }
}
# Appends a line under a file lock, so two runs at the same time do not mix their lines. $base: the run's fixed fields (JSON without
# the closing brace).
function Add-LogRecord([string]$base, [string]$fields) {
  try {
    New-Item -ItemType Directory -Force $logDir | Out-Null
    $file = Join-Path $logDir 'runs.jsonl'
    $bytes = [Text.Encoding]::ASCII.GetBytes($base + ',' + $fields + '}' + $lf)
    $deadline = (Get-Date).AddSeconds($logLockSeconds)
    $stream = $null
    while (-not $stream) {
      try { $stream = [IO.File]::Open($file, 'OpenOrCreate', 'ReadWrite', 'None') }
      catch {
        # Wait only while another run holds the file (sharing/lock violation 32/33); other errors must not delay the run.
        $inner = $_.Exception.InnerException
        $busy = $inner -and (($inner.HResult -band 0xFFFF) -in @(32, 33))
        if ((-not $busy) -or ((Get-Date) -gt $deadline)) { throw }
        Start-Sleep -Milliseconds 100
      }
    }
    try { [void]$stream.Seek(0, 'End'); $stream.Write($bytes, 0, $bytes.Length); $full = $stream.Length -gt $rotateBytes }
    finally { $stream.Dispose() }
    if ($full) { Move-FullLog $file }
  } catch { Write-LogWarning $_.Exception.Message }
}
function Format-Seconds([double]$s) { [math]::Round($s, 1).ToString([Globalization.CultureInfo]::InvariantCulture) }
function Write-StartRecord($job, [datetime]$from) {
  Add-LogRecord $job.LogBase ('"event":"started","started":"' + (Format-Time $from) + '","machine":' + (ConvertTo-JsonText $env:COMPUTERNAME))
}
# End-to-end time: total = from the sender's start to the end of the command; the parts in stages add up to it. The sender's stages
# and its start on the
# remote clock come in the header (without them no total is written); connection = between the measured stages and the start of the
# script
# (script upload + ssh + shell). In a sequence, send and prepare belong to the first command only.
function Format-Stages([bool]$lead, [double]$total, [double]$prep) {
  $before = 0; $wait = 0; $parts = @()
  if ($lead) {
    $before = $senderSeconds
    if ($senderStages) { $parts += $senderStages }
    if ($null -ne $senderStartMs) {
      # [double]0: with the integer 0, Max(int, int) is chosen and the fraction is rounded
      $link = [math]::Max([double]0, ((([DateTimeOffset]$started).ToUnixTimeMilliseconds() - $senderStartMs) / 1000) - $senderSeconds)
      $before += $link
      $parts += '"connection":' + (Format-Seconds $link)
    }
    $wait = [math]::Min($waitSeconds, $prep)
    $parts += '"wait":' + (Format-Seconds $wait) + ',"prepare":' + (Format-Seconds ($prep - $wait))
  }
  $parts += '"command":' + (Format-Seconds ([math]::Max([double]0, $total - $prep)))
  $text = '"stages":{' + ($parts -join ',') + '}'
  if ($senderStages) { $text = '"total":' + (Format-Seconds ($before + $total)) + ',' + $text }
  $text
}
# seconds: remote time from the start of the run (including prepare for the first command); prepare: remote preparation after the
# transfer, including waits for a lock or slot.
function Complete-Run($job, [datetime]$from, [int]$code, [string]$note, [double]$prep, [bool]$lead) {
  try {
    $end = Get-Date
    $fields = '"event":"finished","started":"' + (Format-Time $from) + '","ended":"' + (Format-Time $end) + '","seconds":' + (Format-Seconds ($end - $from).TotalSeconds)
    $fields += ',"prepare":' + (Format-Seconds $prep) + ',"exit":' + $code + ',"machine":' + (ConvertTo-JsonText $env:COMPUTERNAME)
    $fields += ',' + (Format-Stages $lead ($end - $from).TotalSeconds $prep)
    if ($work) { $fields += ',"slot":' + (ConvertTo-JsonText (Split-Path $work -Leaf)) }
    if ($job.State) { $fields += ',"state":"' + $job.State + '"' }
    $fields += ',"output":' + (ConvertTo-JsonText $job.Saved) + ',"note":' + (ConvertTo-JsonText (Protect-Text $note))
    $script:lastEnd = @{ Base = $job.LogBase; Fields = $fields }
    Add-LogRecord $job.LogBase $fields
  } catch { Write-LogWarning $_.Exception.Message }
}
# The last lines of the output (masked) go to a separate file; the newest $keepRuns files and $keepBytes bytes are kept. Files whose
# name does not start with a run ID are not ours: not counted, not deleted.
function Save-Output($job, $lines) {
  try {
    $dir = Join-Path $logDir 'output'
    New-Item -ItemType Directory -Force $dir | Out-Null
    $text = @(Protect-Lines $lines) -join $lf
    $tmp = Join-Path $dir "$($job.OutName).tmp"
    [IO.File]::WriteAllText($tmp, $text + $lf, (New-Object Text.UTF8Encoding $false))
    Move-Item -Force $tmp (Join-Path $dir $job.OutName)
    $job.Saved = $job.OutName
    $kept = 0; $total = 0
    foreach ($f in @(Get-ChildItem $dir -Filter '*.txt' | Where-Object { $_.Name -cmatch $runOutput } | Sort-Object Name -Descending)) {
      $kept += 1; $total += $f.Length
      if (($kept -gt $keepRuns) -or ($total -gt $keepBytes)) { Remove-Item -Force $f.FullName }
    }
  } catch { Write-LogWarning $_.Exception.Message }
}
function Read-Tail([string]$file) {
  $queue = [System.Collections.Generic.Queue[string]]::new()
  # Opened with sharing: in a sequence a living process of the previous command may still write to the file
  $reader = [IO.StreamReader]::new([IO.File]::Open($file, 'Open', 'Read', 'ReadWrite, Delete'), [Text.Encoding]::UTF8)
  try {
    while ($null -ne ($line = $reader.ReadLine())) {
      if ($line.Length -gt $lineMax) { $line = $line.Substring(0, $lineMax) + ' ...' }
      $queue.Enqueue($line)
      if ($queue.Count -gt $tailLines) { [void]$queue.Dequeue() }
    }
  } finally { $reader.Dispose() }
  ,$queue.ToArray()
}
# Command output goes to a file; new bytes are read here and passed to ssh unchanged (no encoding conversion). The write is not
# waited for: if the other end
# does not read, the script would hang and miss the time limit and a lost connection. → was all output sent
function Copy-NewOutput {
  if (-not $script:pumpOk) { return $true }
  try {
    if (-not $script:outReader) {
      if (-not (Test-Path $outFile)) { return $true }
      try { $script:outReader = [IO.File]::Open($outFile, 'Open', 'Read', 'ReadWrite, Delete') } catch { return $true }
    }
    while ($true) {
      if ($script:outWrite) {
        if (-not $script:outWrite.Wait(200)) { return $false }
        $script:outWrite = $null; $script:lastSent = Get-Date
      }
      $n = $script:outReader.Read($outBuffer, 0, $outBuffer.Length)
      if ($n -le 0) { return $true }
      $script:outWrite = $stdout.WriteAsync($outBuffer, 0, $n)
    }
  } catch { $script:pumpOk = $false; if (-not (Get-CutReason $null) -and -not $lostAt) { Write-LogWarning "output transfer: $($_.Exception.Message)" }; return $true }
}
# Line to be written: if a command has a double quote in an argument and is a real .exe, its full path + the .exe form; otherwise
# (npx.cmd, a cmd built-in) always the
# safe form. If the current folder has a file of the same name cmd would choose that one: the safe form stays then too.
function Get-CommandLine($job) {
  if (-not $job.Program) { return $job.Command }
  $cmdlet = Get-Command -Name $job.Program -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
  if ((-not $cmdlet) -or ($cmdlet.Extension -ne '.exe')) { return $job.Command }
  foreach ($ext in @('') + ($env:PATHEXT -split ';')) {
    if (Test-Path -LiteralPath (Join-Path $runDir ((Split-Path $job.Program -Leaf) + $ext)) -PathType Leaf) { return $job.Command }
  }
  """$($cmdlet.Path -replace '%', '%%')"" $($job.NativeArgs)"
}
# The command runs from a .cmd file: no quote conversion by PowerShell. stdout + stderr go to a file (order kept) and are passed on
# live from there. $last: last command of
# the send; processes left behind are closed only then (a server started by the first command may be used by the next one). → exit
# code
function Invoke-Job($job, [string]$label, [bool]$last) {
  if (Test-Path $outFile) { Remove-Item -Force $outFile }
  $line = Get-CommandLine $job
  Write-Utf8Line "runthere: $label$name @ $($sha.Substring(0, 8)) > $($job.Shown)  [run $($job.RunId)]"
  # cmd.exe forgets the quote in a long line and an argument would run as a command (MAX_COMMAND_LINE): the whole line is measured
  # (bytes, including the output path) and never runs when it is too long.
  $lineSize = [Text.Encoding]::UTF8.GetByteCount("$line > ""$outFile"" 2>&1")
  # The line grows when %NAME% expands; %% does not expand
  $lineSize = [math]::Max($lineSize, [Text.Encoding]::UTF8.GetByteCount([Environment]::ExpandEnvironmentVariables($line.Replace('%%', '')) + " > ""$outFile"" 2>&1"))
  if ($lineSize -gt $lineLimit) {
    $tooLong = "command line too long: $lineSize bytes (limit $lineLimit), command not started; pass the file list on stdin with --stdin"
    Write-ErrorLine "runthere: $tooLong"
    Save-Output $job @($tooLong)
    return $usageExit
  }
  $lines = @("cd /d ""$($runDir -replace '%', '%%')"" || exit /b $infraExit", $line)
  # Non-ASCII characters: the file is UTF-8 and cmd reads it with code page 65001; the old code page is restored afterwards. Only
  # when needed, because the code page also changes
  # how programs behave. -cmatch: -match folds case by culture and would misjudge the letter I in some Windows cultures.
  $unicode = ($lines -join '') -cmatch '[^\x00-\x7F]'
  if ($unicode) { $lines = @("""%SystemRoot%\System32\chcp.com"" 65001 >nul || exit /b $infraExit") + $lines }
  [IO.File]::WriteAllLines("$work.cmd", [string[]](@('@echo off', 'set "RUNTHERE_JOB="', 'set "RUNTHERE_OUT="') + $lines), (New-Object Text.UTF8Encoding $false))
  $codePage = [Console]::OutputEncoding.CodePage
  $script:outReader = $null
  $script:outWrite = $null
  $script:pumpOk = $true
  $code = $infraExit
  $closed = @()
  try {
    $psi = New-Object Diagnostics.ProcessStartInfo
    $psi.FileName = 'cmd.exe'
    # The output is redirected here, not in the command line: in "a && b" a redirection would apply only to b. Paths are read from
    # the environment, so %NAME% inside them does
    # not expand. The first lines of the file clear both variables; the command does not see them.
    $psi.EnvironmentVariables['RUNTHERE_JOB'] = "$work.cmd"
    $psi.EnvironmentVariables['RUNTHERE_OUT'] = $outFile
    $psi.Arguments = '/d /v:off /c ""%RUNTHERE_JOB%" > "%RUNTHERE_OUT%" 2>&1"'
    $psi.UseShellExecute = $false
    $proc = [Diagnostics.Process]::Start($psi)
    $begin = Get-Date
    Write-Proof $proc $job.RunId
    while (-not $proc.WaitForExit(250)) {
      [void](Copy-NewOutput)
      Send-Beat
      $job.State = Get-CutReason $begin
      if ($job.State) { break }
    }
    if ($job.State) {
      $code = $cutExits[$job.State]
      # A timeout concerns only this command; cancellation and a lost connection end the whole sequence
      $group = if ($job.State -eq 'timeout') { $commandGroup } else { $sequenceGroup }
      $closed = @(Stop-Group $group 0)
      if (-not $group) { $closed = @('x') * (Stop-ProvenTree $proc) }
    } else {
      $proc.WaitForExit()
      $code = $proc.ExitCode
      # Processes left in the background are closed; those already ending get a short time
      if ($last) { $closed = @(Stop-Group $sequenceGroup 500) }
    }
  } catch { Write-ErrorLine "runthere: command could not be started: $($_.Exception.Message)" }
  # The command file may contain secrets: it is removed when the command ends (also on errors); if the process is killed,
  # Remove-StaleFiles deletes it.
  finally {
    Remove-Item -LiteralPath "$work.cmd" -Force -ErrorAction SilentlyContinue
    if ($unicode) { cmd /d /c "chcp $codePage >nul 2>nul" }
  }
  # Remaining output: wait if the other end is slow, not if it is gone or the run was stopped
  while (-not (Copy-NewOutput)) { if ($job.State -or $lostAt -or (Get-CutReason $begin)) { break } }
  if ($script:outReader) { $script:outReader.Dispose(); $script:outReader = $null }
  $tail = @()
  if ($job.State) { $job.Note = "$($cutText[$job.State]); $($closed.Count) process(es) closed"; $tail += "runthere: $($job.Note)" }
  elseif ($closed.Count) { $tail += "runthere: $($closed.Count) process(es) left running by the command closed: $((@($closed) | Select-Object -First 10) -join ', ')" }
  if ((-not $job.State) -and $lostAt) { $job.Note = "connection lost at $(Format-Time $lostAt), finished within the grace period" }
  try {
    $lines = if (Test-Path $outFile) { Read-Tail $outFile } else { @() }
    if ($tail.Count -or (Test-Path $outFile)) { Save-Output $job (@($lines) + $tail) }
    # If a living process holds the file, it is deleted at the end of the sequence
    Remove-Item -LiteralPath $outFile -Force -ErrorAction SilentlyContinue
  } catch { Write-LogWarning $_.Exception.Message }
  foreach ($t in $tail) { Write-ErrorLine $t }
  $code
}

# ---- Result files, --collect ----
# Long paths are read too: \\?\ prefix. Packing runs under the slot lock, so its time is limited; it stops when nobody is left to
# receive the package.
function Assert-PackWanted {
  if ((Get-CutReason $null) -or $lostAt) { throw 'the sender is gone or the run was cancelled' }
  if (((Get-Date) - $packFrom).TotalSeconds -ge $resultSeconds) { throw "packing exceeded $resultSeconds s" }
  Send-Beat
}
# Files of a requested path. No part of the path and no entry inside is followed as a link (the node_modules link leads to the main
# copy).
# State: ok | missing | empty | link | git | same (already taken through another path) | old (no file written during this run) |
# limit. An ignored folder stays in the slot from
# earlier runs (git clean does not delete it): without checking timestamps, another branch's report could look like this run's
# result.
# Name on disk: a short name such as GIT~1 must not hide .git, nor a different case the same file. If it cannot be found, the given
# name stays.
function Get-RealName([string]$folder, [string]$name) {
  $entry = (New-Object IO.DirectoryInfo $folder).EnumerateFileSystemInfos($name) | Select-Object -First 1
  if ($entry) { $entry.Name } else { $name }
}
# A name the sender cannot write would make the whole package fail: only that entry is skipped. Same rule as on the sender's side
# (safeParts).
function Test-UnfitName([string]$name) { (Test-Line $name $reservedName) -or (Test-Line $name '[. ]$|[\x00-\x1F\x7F\\:"*?<>|]') }
function Find-Results([string]$rel, [int]$filesLeft, [long]$bytesLeft) {
  $found = [pscustomobject]@{ State = 'ok'; Files = (New-Object Collections.Generic.List[string]); Count = 0; Bytes = [long]0; Old = 0; Skipped = 0; Unread = 0; Unfit = 0; Root = ''; RealRoot = '' }
  $at = $real = "\\?\$work"
  $kind = ''
  foreach ($part in ($rel -split '/')) {
    $at = "$at\$part"
    $kind = Get-PathKind $at
    if ($kind -ne 'folder') { $found.State = $kind; return $found }
    $name = Get-RealName $real $part
    if ($name -eq '.git') { $found.State = 'git'; return $found }
    $real = "$real\$name"
  }
  $found.Root = $at; $found.RealRoot = $real
  $folders = New-Object Collections.Generic.Stack[string]
  $items = @()
  if ([IO.File]::GetAttributes($at) -band [IO.FileAttributes]::Directory) { $folders.Push($at) } else { $items = @(New-Object IO.FileInfo $at) }
  while ($items.Count -or $folders.Count) {
    foreach ($item in $items) {
      if (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -or ($item.Name -eq '.git')) { $found.Skipped++; continue }
      if (($item.FullName -ne $at) -and (Test-UnfitName $item.Name)) { $found.Unfit++; continue }
      if ($item -is [IO.DirectoryInfo]) { $folders.Push($item.FullName); continue }
      $found.Count++; $found.Bytes += $item.Length
      if (($item.LastWriteTimeUtc -lt $commandsFrom) -and ($item.CreationTimeUtc -lt $commandsFrom)) { $found.Old++ }
      if (($found.Count -gt $filesLeft) -or ($found.Bytes -gt $bytesLeft)) { $found.State = 'limit'; return $found }
      $found.Files.Add($item.FullName)
    }
    $items = @()
    if (-not $folders.Count) { break }
    Assert-PackWanted
    try { $items = @((New-Object IO.DirectoryInfo $folders.Pop()).EnumerateFileSystemInfos()) } catch { $found.Unread++ }
  }
  if ($found.Count -eq 0) { $found.State = 'empty' }
  elseif ($found.Old -eq $found.Count) { $found.State = 'old' }
  $found
}
# Adds a file to the package: [name length, 4 bytes][name, UTF-8][size, 8 bytes][content]. A file that cannot be read is skipped; a
# write error makes the package fail.
function Add-ToPackage($writer, [string]$file) {
  try { $source = [IO.File]::Open($file, 'Open', 'Read', 'ReadWrite, Delete') } catch { return -1 }
  try {
    $name = [Text.Encoding]::UTF8.GetBytes($file.Substring("\\?\$work\".Length).Replace('\', '/'))
    [long]$length = $source.Length
    $writer.Write([int]$name.Length); $writer.Write($name); $writer.Write($length)
    [long]$left = $length
    while ($left -gt 0) {
      Assert-PackWanted
      $n = $source.Read($outBuffer, 0, [int][math]::Min([long]$outBuffer.Length, $left))
      if ($n -le 0) { throw 'a result file shrank while it was being read' }
      $writer.Write($outBuffer, 0, $n)
      $left -= $n
    }
  } finally { $source.Dispose() }
  $length
}
# The paths are written to a single package (gzip); no files, no package. $packReport: summary for the sender; $packRecord: field
# for the log. An error here never affects the run,
# the exit code or the release of the lock. Writes nothing to the screen (a write could block while the lock is held); only beats
# are sent (Send-Mark does not wait).
function Save-Results {
  $script:packFrom = Get-Date
  $path = Join-Path $env:USERPROFILE $resultPackage
  $writer = $null; $made = $false
  $files = 0; [long]$bytes = 0
  $states = @(); $taken = @()
  # Real paths of the files taken: two requested paths to the same file (different case, short name) must not make the package fail
  $packed = New-Object 'Collections.Generic.HashSet[string]' ([StringComparer]::Ordinal)
  try {
    Assert-PackWanted
    for ($i = 0; $i -lt $resultPaths.Count; $i++) {
      $found = Find-Results $resultPaths[$i] ($resultMaxFiles - $files) ($resultMaxBytes - $bytes)
      if ($found.State -eq 'ok') {
        if (-not $writer) {
          $target = [IO.File]::Open($path, 'CreateNew', 'Write', 'None')
          $made = $true
          $writer = New-Object IO.BinaryWriter (New-Object IO.Compression.GZipStream $target, ([IO.Compression.CompressionLevel]::Fastest))
        }
        $before = $files; $repeated = 0
        foreach ($file in $found.Files) {
          if (-not $packed.Add($found.RealRoot + $file.Substring($found.Root.Length))) { $repeated++; continue }
          $length = Add-ToPackage $writer $file
          if ($length -lt 0) { $found.Unread++; continue }
          $files++; $bytes += $length
        }
        if ($files -gt $before) { $taken += $resultNames[$i] }
        elseif ($repeated) { $found.State = 'same' }
      }
      $states += '{"state":"' + $found.State + '","files":' + $found.Count + ',"bytes":' + $found.Bytes + ',"old":' + $found.Old + ',"skipped":' + $found.Skipped + ',"unreadable":' + $found.Unread + ',"unfit":' + $found.Unfit + '}'
    }
    if ($writer) { $writer.Write([int]0); $writer.Dispose(); $writer = $null }
    $script:packReport = '{"files":' + $files + ',"bytes":' + $bytes + ',"paths":[' + ($states -join ',') + ']}'
    if ($files) { $script:packRecord = '{"paths":[' + ($taken -join ',') + '],"files":' + $files + ',"bytes":' + $bytes + '}' }
  } catch {
    $reason = ConvertTo-JsonText (Protect-Text $_.Exception.Message)
    if ($writer) { try { $writer.Dispose() } catch { $null = $_ } }
    if ($made) { Remove-Item -LiteralPath $path -Force -ErrorAction SilentlyContinue }
    if ((-not $lostAt) -and -not (Get-CutReason $null)) { $script:packReport = $script:packRecord = '{"error":' + $reason + '}' }
  }
}

# Heavy work runs at low priority so that the machine and other work stay responsive. On Windows a child process (cmd, node, test
# workers) inherits
# BelowNormal from its parent: setting it for this process is enough.
try { (Get-Process -Id $PID).PriorityClass = 'BelowNormal' } catch { Write-Line "runthere: priority not lowered ($($_.Exception.Message))" }

# Date of the ID in the name (the sender's clock); empty if it cannot be read: the file is then left alone.
function Get-NameTime([string]$name, [string]$pattern) {
  $id = [regex]::Match($name, $pattern).Groups[1].Value
  $at = [datetime]::MinValue
  if ($id -and [datetime]::TryParseExact($id.Substring(0, 15), 'yyyyMMdd-HHmmss', [Globalization.CultureInfo]::InvariantCulture, 'None', [ref]$at)) { $at }
}
# Leftovers of interrupted runs: only files with the exact names this tool generates that are older than $staleHours hours; for a
# transfer file the date in its name must be old too (a similar name without an ID, such as runthere-p-backup.bundle, belongs to the
# user). Bundles, scripts, command and output files (they contain the command and environment values in plain text). A command or
# output file needs both a slot name ($staleSlot) and a lock; if its lock is not available, the run is still going: it stays.
function Remove-StaleFiles {
  try {
    $limit = (Get-Date).AddHours(-$staleHours)
    foreach ($f in @(Get-ChildItem -LiteralPath $env:USERPROFILE -File -Filter 'runthere-run-*' | Where-Object { ($_.Name -cmatch $staleScript) -and ($_.LastWriteTime -lt $limit) })) {
      Remove-Item -LiteralPath $f.FullName -Force
    }
    foreach ($f in @(Get-ChildItem -LiteralPath $workRoot -File | Where-Object { ($_.Name -cmatch $staleSlot) -and ($_.LastWriteTime -lt $limit) })) {
      # slot-X-1.out, slot-X-1.2.out (2nd command of a sequence) → slot-X-1.lock
      try { $held = [IO.File]::Open((Join-Path $workRoot "$($f.BaseName -replace '(-\d+)\.\d+$', '$1').lock"), 'Open', 'ReadWrite', 'None') } catch { continue }
      try { Remove-Item -LiteralPath $f.FullName -Force } finally { $held.Dispose() }
    }
    foreach ($f in @(Get-ChildItem -LiteralPath $env:USERPROFILE -File -Filter 'runthere-*' | Where-Object { $_.LastWriteTime -lt $limit })) {
      $sentAt = @($staleBundle, $stalePackage) | ForEach-Object { Get-NameTime $f.Name $_ } | Select-Object -First 1
      if ((-not $sentAt) -or ($sentAt -ge $limit)) { continue }
      Remove-Item -LiteralPath $f.FullName -Force
      Write-Line "runthere: stale transfer file removed: $($f.Name)"
    }
  } catch { Write-Line "runthere: stale transfer files not removed ($($_.Exception.Message))" }
}

function Remove-Input {
  if (-not $inputMade) { return }
  Remove-Item -LiteralPath (Join-Path $work $inputFile) -Force -ErrorAction SilentlyContinue
  if (-not (Test-Path -LiteralPath (Join-Path $work $inputFile))) { Remove-Item -LiteralPath "$work.stdin" -Force -ErrorAction SilentlyContinue }
}
# File for --stdin: if a file with this name exists, it is neither overwritten nor deleted (CreateNew; only the file we created is
# deleted). Its name is written next to the slot before the content: if the script is killed, the next run deletes the file (git
# clean would not, if the project ignores *.txt).
function New-Input {
  try { $file = [IO.File]::Open((Join-Path $work $inputFile), 'CreateNew', 'Write', 'None') }
  catch { throw "input file $inputFile could not be created in the work copy, nothing overwritten ($($_.Exception.Message)); command not started" }
  $script:inputMade = $true
  try {
    [IO.File]::WriteAllText("$work.stdin", $inputFile)
    $bytes = [Convert]::FromBase64String($inputBase64)
    $file.Write($bytes, 0, $bytes.Length)
  } finally { $file.Dispose() }
}
function Remove-LeftInput {
  $left = Read-Stamp "$work.stdin"
  if ($left -cmatch '^\.run-input-[0-9a-f]{16}\.txt$') { [IO.File]::Delete((Join-Path $work $left)) }
  Remove-Item -LiteralPath "$work.stdin" -Force -ErrorAction SilentlyContinue
}
# The -z list of git: raw bytes, through a file (so that the console code page does not damage names); time limit and cancellation
# come from Invoke-Step.
function Get-GitNames([string]$line, [string]$file, [string]$after = '') {
  Invoke-Step "($line > ""$file"" 2>nul$after)"
  [Text.Encoding]::UTF8.GetString([IO.File]::ReadAllBytes($file)).Split([char]0) | Where-Object { $_ }
}
function Assert-CleanTime([datetime]$from) {
  Assert-NotCut
  Send-Beat
  if (((Get-Date) - $from).TotalSeconds -lt $prepLimitSeconds) { return }
  $script:prepState = '${PREP_TIMEOUT_STATE}'
  throw "cleaning the work copy exceeded the time limit of $([math]::Round($prepLimitSeconds / 60, 1)) min; command not started (limit: runthere.prepareTimeoutMinutes)"
}
# An entry in the slot: Rel (as git writes it, without the / at the end), At (long path), Kind (link | folder | file). Empty if
# there is a link above it: its target is outside the slot.
function Get-SlotEntry([string]$rel) {
  $at = "\\?\$work"; $kind = 'folder'
  foreach ($part in ($rel.TrimEnd('/') -split '/')) {
    if ($kind -ne 'folder') { return }
    $at = "$at\$part"
    $kind = Get-PathKind $at
  }
  if ($kind -eq 'missing') { return }
  if (($kind -eq 'folder') -and -not ([IO.File]::GetAttributes($at) -band [IO.FileAttributes]::Directory)) { $kind = 'file' }
  [pscustomobject]@{ Rel = $rel.TrimEnd('/'); At = $at; Kind = $kind }
}
# Untracked files. The normal way is git clean. git cannot delete a file with a device name (aux.txt) or with a dot at the end, and
# the slot would fail in every run: only then are the same files deleted by long path (\\?\) and git clean repeated. With
# --directory, git lists a folder as one name together with the ignored files inside: so a folder is not deleted as a whole,
# check-ignore is asked at every level. Ignored files and nested repositories (a folder with .git) stay; a link itself is deleted,
# it is not followed.
# Even if git clean returns 0, a tracked file may be missing: Windows opens the name "end." as "end" and "test./" as "test/", and
# git deletes the tracked one. If something is missing, the same steps are taken and the tracked files are restored; if something is
# still missing, the command does not run.
function Get-MissingTracked([string]$file) { @(Get-GitNames 'git ls-files --deleted -z' $file) }
function Remove-Untracked {
  $from = Get-Date; $list = "$work.list"; $gone = 0; $lost = 0; $clean = $false
  try { Invoke-Step 'git clean -q -fd'; $clean = $true } catch { if ($cut -or $prepState) { throw } }
  $kept = New-Object Collections.Generic.List[string]; $folders = New-Object Collections.Generic.List[string]
  try {
    if ($clean) {
      $lost = (Get-MissingTracked $list).Count
      if (-not $lost) { return }
    }
    $level = @(Get-GitNames 'git ls-files --others --exclude-standard --directory -z' $list | ForEach-Object { Get-SlotEntry $_ })
    while ($level.Count) {
      Assert-CleanTime $from
      $asked = $level | ForEach-Object { if ($_.Kind -eq 'folder') { "$($_.Rel)/" } else { $_.Rel } }
      [IO.File]::WriteAllBytes("$list.names", [Text.Encoding]::UTF8.GetBytes((@($asked) -join [string][char]0) + [char]0))
      # 1 = none of them is ignored; any other error stops the deletion
      $ignored = New-Object 'Collections.Generic.HashSet[string]' ([StringComparer]::Ordinal)
      Get-GitNames "git check-ignore -z --stdin < ""$list.names""" $list ' & if errorlevel 2 (exit 1) else (exit 0)' | ForEach-Object { [void]$ignored.Add($_.TrimEnd('/')) }
      $next = New-Object Collections.Generic.List[object]
      foreach ($entry in $level) {
        if ($ignored.Contains($entry.Rel)) { continue }
        Assert-CleanTime $from
        try {
          if ($entry.Kind -eq 'folder') {
            if ((Get-PathKind "$($entry.At)\.git") -ne 'missing') { continue }
            $folders.Add($entry.At)
            foreach ($item in (New-Object IO.DirectoryInfo $entry.At).EnumerateFileSystemInfos()) { $next.Add((Get-SlotEntry "$($entry.Rel)/$($item.Name)")) }
            continue
          }
          if (($entry.Kind -eq 'link') -and ([IO.File]::GetAttributes($entry.At) -band [IO.FileAttributes]::Directory)) { [IO.Directory]::Delete($entry.At, $false) }
          else {
            if ($entry.Kind -eq 'file') { [IO.File]::SetAttributes($entry.At, 'Normal') }
            [IO.File]::Delete($entry.At)
          }
          $gone++
        } catch { $kept.Add($entry.Rel) }
      }
      $level = @($next | Where-Object { $_ })
    }
    # From the inside out, only empty folders (not recursive): a folder with an ignored file stays
    for ($i = $folders.Count - 1; $i -ge 0; $i--) { try { [IO.Directory]::Delete($folders[$i], $false) } catch { $null = $_ } }
    if ($gone) { Write-Line "runthere: git clean $(if ($clean) { 'incomplete' } else { 'failed' }), $gone untracked file(s) or link(s) removed by long path instead" }
    try { Invoke-Step 'git clean -q -fd' }
    catch {
      if ($cut -or $prepState) { throw }
      $names = if ($kept.Count) { (@($kept) | Select-Object -First 5) -join ', ' } else { 'see the git warnings above' }
      throw "untracked files could not be removed from the work copy (open in another program or no permission): $names; command not started"
    }
    Invoke-Step "git -c advice.detachedHead=false checkout -q -f --detach $sha"
    $missing = Get-MissingTracked $list
    if ($missing.Count) { throw "$($missing.Count) tracked file(s) missing from the work copy after cleaning: $(($missing | Select-Object -First 5) -join ', '); command not started" }
    if ($lost) { Write-Line "runthere: $lost tracked file(s) missing after git clean, restored" }
  } finally { foreach ($f in @($list, "$list.names")) { Remove-Item -LiteralPath $f -Force -ErrorAction SilentlyContinue } }
}

$started = Get-Date
$waitSeconds = 0.0
$connection = $null; $lostAt = $null; $cut = ''; $prepState = ''; $inputMade = $false
$native = $null; $groups = @(); $groupWarned = $false; $prepGroup = $null; $commandGroup = $null; $sequenceGroup = $null
$proofDir = $null; $baseLock = $null; $workLock = $null
$stdout = [Console]::OpenStandardOutput()
$stderrStream = [Console]::OpenStandardError(); $markWrite = $null
$lastSent = $started
$cancelFile = "$PSCommandPath${CANCEL_SUFFIX}"
Write-StartRecord $jobs[0] $started
Watch-Connection
$prepGroup = Open-Group 0x800

foreach ($k in $envVars.Keys) { [Environment]::SetEnvironmentVariable($k, $envVars[$k], 'Process') }

try {
  New-Item -ItemType Directory -Force $workRoot | Out-Null
  $waitFrom = Get-Date
  $baseLock = Lock-Path "$base.lock" 'main copy'
  $waitSeconds += ((Get-Date) - $waitFrom).TotalSeconds
  $baseStamp = "$base.install"
  $baseMark = Join-Path $base '${BASE_MARK}'
  $baseState = Get-BaseState $base
  if ($baseState -eq 'foreign') { throw "$base exists but was not created by this tool; nothing touched. Set another folder name (runthere.remoteFolder)" }
  $proofDir = $base
  Clear-DeadRuns $base
  Remove-StaleGitLocks 'main copy' @((Join-Path $base '.git'), (Join-Path $base '.git\refs\runthere'))
  if ($baseState -eq 'missing') {
    Write-Line "runthere: first use of this project, creating main copy $base"
    New-Item -ItemType Directory -Force $base | Out-Null
    Set-Content -Path $baseStamp -Value 'pending' -Encoding ascii
    # The marker is written before git init: a setup interrupted in between must not look ownerless.
    New-Item -ItemType Directory -Force (Join-Path $base '.git') | Out-Null
    Set-Content -LiteralPath $baseMark -Value 'runthere: main copy' -Encoding ascii
  }
  Set-Location $base
  $basePending = (Test-Path $baseStamp) -and ((Get-Content $baseStamp -Raw).Trim() -ne 'ok')
  if ($basePending -and (Test-Path -LiteralPath $baseMark)) { Invoke-Step 'git init -q' }
  elseif ($basePending) {
    # The stamp is unfinished but there is no marker inside (for example a repository connected by hand): the checkout -f below runs
    # only if no change can be lost.
    # Ignored files count too: if the new commit tracks the same name, checkout -f would overwrite them for good.
    $dirty = cmd /d /c "git status --porcelain --ignored 2>nul"
    if (($LASTEXITCODE -ne 0) -or $dirty) { throw "$base has local changes or ignored files and only a stale install stamp ($baseStamp); nothing touched. If it is a half finished copy of this tool: save what you need, delete the folder, the next run creates it again. If it is your own repository: set another folder name (runthere.remoteFolder)" }
  }
  if ($bundleFile) {
    $bundlePath = Join-Path $env:USERPROFILE $bundleFile
    # Fetch without a destination: the objects arrive and no temporary ref is created here (the ref in the bundle belongs to one
    # send).
    try { Invoke-Step "git fetch -q --no-tags ""$bundlePath"" $bundleRef" } finally { Remove-Item -LiteralPath $bundlePath -ErrorAction SilentlyContinue }
  }
  # Did the expected commit really arrive: a command must not run with the state of another send or with missing files.
  $arrived = cmd /d /c "git cat-file -t $sha 2>nul"
  if ("$arrived".Trim() -ne 'commit') { throw "expected commit $sha did not arrive; command not started" }
  # Permanent ref (one per name): keeps the commit so that the next send is small, even if the origin branch is deleted.
  Invoke-Step "git update-ref $ref $sha"
  # Only a main copy created by this tool has the stamp; one set up by hand (without a stamp) is left alone.
  if ($basePending) {
    Invoke-Step "git -c advice.detachedHead=false checkout -q -f --detach $sha"
    if ($installCommands.Count -gt 0) { Write-Line 'runthere: installing packages in main copy (first use)'; Install-Deps $base }
    Set-Content -Path $baseStamp -Value 'ok' -Encoding ascii
  }
  Remove-Proof
  $proofDir = $null
  $baseLock.Dispose()

  Set-Location $base
  $baseNm = Join-Path $base 'node_modules'
  $wanted = 'none'
  if ($installCommands.Count -gt 0) {
    $key = Get-DepsKeyAt $sha
    $wanted = if (($key -eq (Get-BaseDepsKey)) -and (Test-Path $baseNm)) { 'link' } else { "own:$key" }
  }
  $waitFrom = Get-Date
  $slot = Open-Slot $wanted
  $waitSeconds += ((Get-Date) - $waitFrom).TotalSeconds
  $work = $slot.Dir
  $workLock = $slot.Lock
  $proofDir = $work
  Clear-DeadRuns $work
  Write-Proof $null
  Remove-StaleGitLocks (Split-Path $work -Leaf) @(Get-SlotGitDir $work)
  Write-Line "runthere: work copy $(Split-Path $work -Leaf)"
  if (-not (Test-Path (Join-Path $work '.git'))) {
    Invoke-Step 'git worktree prune'
    Invoke-Step "git worktree add -q --detach ""$work"" $sha"
  }
  Set-Location $work
  # Only the difference changes; ignored caches (tsbuildinfo, .next, node_modules) stay.
  Invoke-Step "git -c advice.detachedHead=false checkout -q -f --detach $sha"
  Remove-LeftInput
  Remove-Untracked
  # The stamp is written after deleting: an interrupted deletion is repeated by the next run
  # A name does not always identify the branch (detached HEAD, same --name): the line is stored separately. In a slot without a line
  # file only the name is compared; if the file exists, its content must match (also when it is half written or empty)
  if (((Read-Stamp "$work.branch") -ne $name) -or ((Test-Path -LiteralPath "$work.line") -and ((Read-Stamp "$work.line") -cne $branchLine))) { Remove-BranchFiles }
  Set-Content -Path "$work.branch" -Value $name -Encoding ascii
  Set-Content -Path "$work.line" -Value $branchLine -Encoding ascii

  $nm = Join-Path $work 'node_modules'
  $stamp = "$work.deps"
  # The stamp is valid only together with its packages: if a link is expected it must be a real link (not a folder left by an
  # interrupted install).
  $kind = Get-PathKind $nm
  $fits = ($wanted -eq 'none') -or ($kind -eq 'link') -or (($wanted -ne 'link') -and ($kind -eq 'folder'))
  $current = if ($fits) { Read-Stamp $stamp } else { '' }
  if ($current -ne $wanted) {
    $isLink = $kind -eq 'link'
    # A link is removed only with rmdir; the main copy's packages are never deleted. If it cannot be removed, an install would write
    # into the main copy: stop.
    if ($isLink) { cmd /d /c "rmdir ""$nm""" }
    if ($isLink -and ((Get-PathKind $nm) -ne 'missing')) { throw 'could not remove the node_modules link; packages not installed, main copy untouched, command not started' }
    # The stamp is deleted before touching the packages and written after the install: an interrupted install is repeated by the
    # next run.
    if (Test-Path -LiteralPath $stamp) { Remove-Item -LiteralPath $stamp -Force }
    if ($kind -eq 'folder') { Remove-Item -Recurse -Force $nm }
    if ($wanted -eq 'link') {
      Write-Line 'runthere: dependencies same as main copy, linking node_modules'
      Invoke-Step "mklink /J ""$nm"" ""$baseNm"""
    } elseif ($wanted -ne 'none') {
      Write-Line 'runthere: dependency files changed, installing packages in this work copy'
      Install-Deps $work
    }
    Set-Content -Path $stamp -Value $wanted -Encoding ascii
  }
  Copy-TypeCache $work
  Set-Location $work
  foreach ($c in $prepareCommands) { Invoke-Step $c }
  # --stdin: never enters git, deleted when the run ends.
  if ($null -ne $inputBase64) { New-Input }
  $runDir = if ($subDir) { Get-RunDir $work $subDir } else { $work }
  Set-Location -LiteralPath $runDir
  Assert-NotCut
} catch {
  $failure = if ($cut -or $prepState) { $_.Exception.Message } else { "preparation failed: $($_.Exception.Message)" }
  $prepExit = if ($cut) { $cutExits[$cut] } else { $infraExit }
  # Remove the bundle also when preparation failed before the fetch
  if ($bundleFile) { Remove-Item -LiteralPath (Join-Path $env:USERPROFILE $bundleFile) -Force -ErrorAction SilentlyContinue }
  Remove-Input
  # Locks are released before writing to the screen (a write waits if the other end does not read)
  Remove-Proof
  foreach ($held in @($workLock, $baseLock)) { if ($held) { $held.Dispose() } }
  Write-ErrorLine "runthere: $failure"
  $prep = ((Get-Date) - $started).TotalSeconds
  # If preparation fails no command runs; each command's own record carries the preparation error.
  foreach ($j in $jobs) { $j.State = if ($cut) { $cut } else { $prepState }; Save-Output $j @($failure); Complete-Run $j $started $prepExit $failure $prep ($j.RunId -eq $jobs[0].RunId) }
  Remove-Item -LiteralPath $cancelFile -Force -ErrorAction SilentlyContinue
  exit $prepExit
}
$prepSeconds = ((Get-Date) - $started).TotalSeconds

Write-Proof $null
# --sequence: commands in order; a failure does not stop the rest (checks are independent, all failures show in one round), total =
# code of the first failure.
$outBuffer = New-Object byte[] 65536
$final = 0
$summary = @()
$stopped = ''
$packReport = $null; $packRecord = $null; $lastEnd = $null; $allDone = $false
# The clock advances in steps of about 16 ms: a file written right away must not count as old
$commandsFrom = (Get-Date).ToUniversalTime().AddMilliseconds(-20)
try {
  for ($i = 0; $i -lt $jobs.Count; $i++) {
    $job = $jobs[$i]
    $from = if ($i -eq 0) { $started } else { Get-Date }
    if ($i -gt 0) { Write-StartRecord $job $from }
    # A living process of the previous command may hold its output file: each command has its own file
    $outFile = if ($i -eq 0) { "$work.out" } else { "$work.$($i + 1).out" }
    $label = if ($jobs.Count -gt 1) { "[$($i + 1)/$($jobs.Count)] " } else { '' }
    # After a lost connection or a cancellation the remaining commands do not start; a timeout concerns only its own command.
    if (-not $stopped) {
      $commandGroup = Open-Group 0x2800
      if (-not $sequenceGroup) { $sequenceGroup = $commandGroup }
      $code = Invoke-Job $job $label ($i -eq ($jobs.Count - 1))
    } else {
      $job.State = $stopped; $job.Note = "$($cutText[$stopped]); command not started"; $code = $cutExits[$stopped]
      Save-Output $job @("runthere: $($job.Note)")
    }
    Complete-Run $job $from $code $job.Note $(if ($i -eq 0) { $prepSeconds } else { 0 }) ($i -eq 0)
    if ($job.State -in @('cancelled', 'interrupted')) { $stopped = $job.State }
    if (($code -ne 0) -and ($final -eq 0)) { $final = $code }
    $result = if ($job.State) { "STOPPED ($code)" } elseif ($code -eq 0) { 'ok' } else { "FAILED ($code)" }
    $summary += "  $($i + 1). $result  $(Format-Seconds ((Get-Date) - $from).TotalSeconds) s  $($job.Shown)  [run $($job.RunId)]"
  }
  $allDone = $true
} finally {
  # The slot is released on every path; writing to the screen (which waits if the other end does not read) comes afterwards
  [void](Stop-Group $sequenceGroup 0)
  # The result is final here: a connection lost while packing or cleaning up must not lose it
  if ($allDone -and $beat -and (-not $stopped)) { Send-Mark "$commandMark $beat $final" 5000 }
  for ($i = 0; $i -lt $jobs.Count; $i++) { Remove-Item -LiteralPath $(if ($i -eq 0) { "$work.out" } else { "$work.$($i + 1).out" }) -Force -ErrorAction SilentlyContinue }
  Remove-Input
  # After the processes are closed and before the lock is released: the next run cannot overwrite the files
  if ($resultPaths.Count -and (-not $stopped)) { Save-Results }
  Remove-Proof
  $workLock.Dispose()
}
if ($packReport) { Write-ErrorLine "$packMark $beat $packReport" }
# The finished line of the last command is repeated with the collected files: readers join lines by ID
if ($packRecord -and $lastEnd) { Add-LogRecord $lastEnd.Base ($lastEnd.Fields + ',"collected":' + $packRecord) }
Remove-Item -LiteralPath $cancelFile -Force -ErrorAction SilentlyContinue
if ($jobs.Count -gt 1) {
  Write-Line "runthere: sequence done, preparation $(Format-Seconds $prepSeconds) s; exit code = first failure ($final)"
  foreach ($line in $summary) { Write-Utf8Line $line }
}
Remove-StaleFiles
Invoke-Sweep
Close-Groups
exit $final
`

/** Sender's stages → first fields of the "stages" object in the log (without the closing brace); '' if empty. */
const stageJson = (stages) => Object.entries(stages).map(([k, v]) => `"${k}":${Math.round(v * 10) / 10}`).join(',')

/**
 * List of commands (plain shell line or argvJob) → job array of the remote script (each command with its own run ID, output file and
 * log fields; group + order if there are several).
 */
function remoteJobs(commands, baseMeta) {
  const list = commands.map((c) => (typeof c === 'string' ? { line: c, native: null, shown: c } : c))
  const shown = (job) => maskSecrets(job.shown, baseMeta.maskLiterals)
  const first = runMeta({ ...baseMeta, command: list[0].shown })
  const group = commands.length > 1 ? { group: first.id } : {}
  const metas = list.map((job, i) => (i === 0 ? { ...first, ...group, order: 1 } : runMeta({ ...first, ...group, id: runId(), command: job.shown, order: i + 1 })))
  const items = metas.map((m, i) => `[pscustomobject]@{ Shown = ${psLiteral(shown(list[i]))}; `
    + `Program = ${psLiteral(list[i].native?.program || '')}; NativeArgs = ${psLiteral(list[i].native?.args || '')}; `
    + `Command = ${psLiteral(list[i].line)}; RunId = ${psLiteral(m.id)}; OutName = ${psLiteral(outputName(m))}; `
    + `LogBase = ${psLiteral(logRecordBase(m))}; Saved = ''; State = ''; Note = '' }`)
  return { meta: first, psJobs: `@(\n  ${items.join(',\n  ')}\n)` }
}

/**
 * The script that runs on the remote machine: creates the main copy (on first use), fetches the snapshot, moves the work copy to it,
 * links or installs
 * packages, seeds the type cache, runs the prepare steps and the command(s), and returns the exit code (in a sequence, that of the
 * first failure).
 * input: { folder, name, sha, bundleFile | null, bundleRef?, command | commands, config, meta?, timing?, subDir?, stdin? }
 *  - subDir: subfolder the command runs in (relative to the repository root, default root); bundleRef: ref inside the bundle
 *    (default: the name's ref)
 *  - beat: token of the beat line (none: no beats); stdin: content for --stdin (written to the root of the copy under the name
 *    inputFile, deleted when the run ends)
 *  - meta: run log fields (runMeta); timing: the sender's times (senderTiming); without it no total is logged
 *  - line: distinguishing name of the branch (branchLine; default: the branch in meta); collect: { paths, package }: paths to
 *    collect and the package's remote name
 */
function buildRemoteScript(input) {
  const { folder, name, sha, bundleFile, config } = input
  const commands = input.commands || [input.command]
  const { meta, psJobs } = remoteJobs(commands, { folder, name, sha, transfer: bundleFile ? 'bundle' : 'present', maskLiterals: maskLiterals(config), ...input.meta })
  const layout = remoteLayout(folder, name)
  const { stages, remoteStartMs } = input.timing || { stages: {}, remoteStartMs: null }
  const senderSeconds = Object.values(stages).reduce((a, b) => a + b, 0)
  const envVars = { NODE_OPTIONS: `--max-old-space-size=${config.memoryMb}`, ...config.env }
  const envLines = Object.entries(envVars).map(([k, v]) => `${psLiteral(k)} = ${psLiteral(v)}`).join('; ')
  return [
    "$ErrorActionPreference = 'Stop'",
    "$ProgressPreference = 'SilentlyContinue'",
    `$name = ${psLiteral(name)}`,
    `$branchLine = ${psLiteral(asciiJson(input.line || meta.branch))}`,
    `$sha = ${psLiteral(sha)}`,
    `$ref = ${psLiteral(`${SNAPSHOT_REF_PREFIX}${name}`)}`,
    `$bundleFile = ${bundleFile ? psLiteral(bundleFile) : '$null'}`,
    `$bundleRef = ${psLiteral(input.bundleRef || `${SNAPSHOT_REF_PREFIX}${name}`)}`,
    `$staleHours = ${STALE_SEND_HOURS}`,
    `$staleBundle = ${psLiteral(STALE_BUNDLE_RE.source)}; $stalePackage = ${psLiteral(STALE_PACKAGE_RE.source)}; $staleScript = ${psLiteral(STALE_SCRIPT_RE.source)}`,
    `$staleSlot = ${psLiteral(STALE_SLOT_RE.source)}; $runOutput = ${psLiteral(RUN_OUTPUT_RE.source)}`,
    `$senderStages = ${psLiteral(stageJson(stages))}`,
    `$senderSeconds = ${senderSeconds.toFixed(3)}`,
    `$senderStartMs = ${remoteStartMs === null ? '$null' : Math.round(remoteStartMs)}`,
    `$base = Join-Path $env:USERPROFILE ${psLiteral(layout.base)}`,
    `$workRoot = Join-Path $env:USERPROFILE ${psLiteral(layout.workRoot)}`,
    `$slotPrefix = ${psLiteral(slotPrefix(meta.computer))}`,
    `$slotMax = ${config.slots}`,
    '$work = $null',
    `$inputFile = ${psLiteral(input.inputFile || INPUT_FILE)}`,
    `$inputBase64 = ${(input.stdin ?? null) === null ? '$null' : psLiteral(Buffer.from(input.stdin).toString('base64'))}`,
    `$subDir = ${psLiteral(remoteSubDir(input.subDir))}`,
    `$installCommands = ${psArray(config.install)}`,
    `$prepareCommands = ${psArray(config.prepare)}`,
    `$depsFiles = ${psArray(config.dependencyFiles)}`,
    `$envVars = @{ ${envLines} }`,
    `$lockTimeout = ${LOCK_TIMEOUT_S}`,
    `$infraExit = ${INFRA_EXIT_CODE}`,
    `$usageExit = ${USAGE_EXIT_CODE}`,
    sweepHeader(config),
    `$limitSeconds = ${config.timeoutMinutes * SECONDS_PER_MINUTE}`,
    `$prepLimitSeconds = ${config.prepareTimeoutMinutes * SECONDS_PER_MINUTE}`,
    `$gitLockWait = ${GIT_LOCK_WAIT_S}`,
    `$graceSeconds = ${config.disconnectGraceSeconds}`,
    `$cutExits = @{ ${Object.entries(CUT_EXIT_CODES).map(([k, v]) => `'${k}' = ${v}`).join('; ')} }`,
    `$beatMark = '${BEAT_MARK}'`,
    `$beatSeconds = ${BEAT_SECONDS}`,
    `$resultPaths = ${psArray(input.collect?.paths || [])}`,
    `$reservedName = ${psLiteral(RESERVED_NAME_RE.source)}`,
    `$resultNames = ${psArray((input.collect?.paths || []).map((p) => asciiJson(JSON.stringify(p))))}`,
    `$resultPackage = ${psLiteral(input.collect?.package || '')}`,
    `$resultMaxFiles = ${config.collectLimitFiles}`,
    `$resultMaxBytes = ${config.collectLimitMb * BYTES_PER_MB}`,
    `$resultSeconds = ${RESULT_PACK_LIMIT_S}`,
    `$packMark = '${PACKAGE_MARK}'`,
    `$commandMark = '${COMMAND_MARK}'`,
    `$cleanPaths = ${psArray(config.cleanOnBranchChange)}`,
    `$cleanSpecs = ${psArray(config.cleanOnBranchChange.map(trackedSpec))}`,
    `$beat = ${psLiteral(input.beat || '')}`,
    `$lineLimit = ${MAX_COMMAND_LINE}`,
    '$lf = [string][char]10',
    `$logDir = Join-Path $env:USERPROFILE ${psLiteral(LOG_DIR)}`,
    `$jobs = ${psJobs}`,
    `$maskPatterns = ${psArray(SECRET_PATTERNS)}`,
    `$maskLiterals = ${psArray(maskLiterals(config))}`,
    `$keyBegin = ${psLiteral(KEY_PATTERNS.begin)}`,
    `$keyEnd = ${psLiteral(KEY_PATTERNS.end)}`,
    `$keyBody = ${psLiteral(KEY_PATTERNS.body)}`,
    `$keyLastBody = ${psLiteral(KEY_PATTERNS.lastBody)}`,
    `$keyHeader = ${psLiteral(KEY_PATTERNS.header)}`,
    `$tailLines = ${OUTPUT_TAIL_LINES}`,
    `$lineMax = ${OUTPUT_LINE_MAX}`,
    `$keepRuns = ${OUTPUT_KEEP_RUNS}`,
    `$keepBytes = ${OUTPUT_KEEP_MB * BYTES_PER_MB}`,
    `$rotateBytes = ${LOG_ROTATE_MB * BYTES_PER_MB}`,
    `$logLockSeconds = ${LOG_LOCK_S}`,
  ].join('\n') + BASE_STATE_PS + LEFTOVERS_PS + REMOTE_BODY
}

// ---------- Run log: records, masking, reading ----------

/**
 * Multi-line private key block: everything between begin and end is removed. Without an end (cut output) only lines that look like a
 * key; without a
 * begin (the last lines start in the middle of a key) the body lines above the end. Remote counterpart: Protect-Lines.
 */
function maskKeyBlocks(text) {
  const re = Object.fromEntries(Object.entries(KEY_PATTERNS).map(([k, src]) => [k, new RegExp(src, 'i')]))
  if (!re.begin.test(text) && !re.end.test(text)) return text
  const lines = text.split('\n')
  const hideBeforeEnd = (line) => MASK + line.slice(line.search(re.end))
  // Short line directly above the end: part of the block if there is a body above it; otherwise if it looks like a key after
  // removing the prefix (log: ) it shares with the end line
  const isLastBody = (k, prefix) => (k > 0 && re.body.test(lines[k - 1]))
    || re.lastBody.test(lines[k].startsWith(prefix) ? lines[k].slice(prefix.length) : lines[k])
  for (let i = 0; i < lines.length; i += 1) {
    const isEnd = re.end.test(lines[i])
    if (re.begin.test(lines[i])) {
      if (isEnd) continue
      let stop = i + 1
      while (stop < lines.length && !re.end.test(lines[stop]) && !re.begin.test(lines[stop])) stop += 1
      const closed = stop < lines.length && re.end.test(lines[stop])
      for (let k = i + 1; k < stop && (closed || re.body.test(lines[k]) || re.header.test(lines[k])); k += 1) lines[k] = MASK
      if (closed) {
        lines[stop] = hideBeforeEnd(lines[stop])
        i = stop
      }
    } else if (isEnd) {
      const prefix = lines[i].slice(0, lines[i].search(re.end))
      lines[i] = hideBeforeEnd(lines[i])
      for (let k = i - 1; k >= 0 && (re.body.test(lines[k]) || (k === i - 1 && isLastBody(k, prefix))); k -= 1) lines[k] = MASK
    }
  }
  return lines.join('\n')
}

/** Replaces secret patterns with "***" (group 1 is kept); literals: plain values to mask (e.g. environment values). */
function maskSecrets(text, literals = []) {
  let out = SECRET_PATTERNS.reduce((acc, src) => acc.replace(new RegExp(src, 'gi'), `$1${MASK}`), maskKeyBlocks(String(text)))
  for (const literal of literals) out = out.split(literal).join(MASK)
  return out
}

/** Single line without control characters, at most max characters; letters unchanged (command in the log, table). */
function plainText(text, max) {
  const flat = String(text || '').replace(/\s+/g, ' ').replace(/[\x00-\x1F\x7F-\x9F]/g, '?').trim()
  return flat.length > max ? `${flat.slice(0, max - 3)}...` : flat
}

/** Text for the log: printable ASCII, single line, at most max characters. */
const asciiText = (text, max) => plainText(String(text || '').replace(/[^\x20-\x7E\s]/g, '?'), max)

/** JSON text → ASCII only: letters become \\uXXXX and JSON.parse restores them. */
const asciiJson = (json) => json.replace(/[^\x20-\x7E]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`)

/**
 * Environment values are masked if they appear in the output; short values (yes, 1) are excluded because they would match
 * everywhere.
 */
const maskLiterals = (config) => Object.values(config.env).filter((v) => v.length >= MASK_MIN_LITERAL)

const pad2 = (n) => String(n).padStart(2, '0')

/** Run ID: yyyyMMdd-HHmmss on the sender's clock + random suffix (keeps two runs in the same second apart). */
function runId(date = new Date(), random = crypto.randomBytes(RUN_ID_RANDOM_BYTES).toString('hex')) {
  const day = `${date.getFullYear()}${pad2(date.getMonth() + 1)}${pad2(date.getDate())}`
  return `${day}-${pad2(date.getHours())}${pad2(date.getMinutes())}${pad2(date.getSeconds())}-${random}`
}

/** Log fields with defaults. meta: { id, computer, folder, name, branch, sha, dirty, command, transfer, source, strict } */
function runMeta(meta) {
  return { id: runId(), computer: computerName(), branch: meta.name, dirty: false, transfer: 'present', source: 'manual', strict: false, ...meta }
}

const outputName = (meta) => `${meta.id}-${meta.name}.txt`

/**
 * Fixed part of a log record (without the closing brace; the remote side adds times and exit code). ASCII only; the command is
 * masked.
 */
function logRecordBase(meta) {
  const record = {
    id: meta.id,
    computer: asciiText(meta.computer, MAX_NAME_LENGTH),
    project: meta.folder,
    copy: meta.name,
    branch: plainText(meta.branch, LOG_COMMAND_MAX),
    commit: String(meta.sha || '').slice(0, NAME_HASH_LENGTH),
    workingTree: !!meta.dirty,
    command: plainText(maskSecrets(meta.command, meta.maskLiterals || []), LOG_COMMAND_MAX),
    transfer: meta.transfer,
    source: SOURCES.includes(meta.source) ? meta.source : 'manual',
    strict: !!meta.strict,
    // --sequence: the commands of one send carry the first record's ID and their order
    ...(meta.group ? { group: meta.group, order: meta.order } : {}),
  }
  return asciiJson(JSON.stringify(record)).replace(/}$/, '')
}

/** --history: last lines of the log files (rotated + current); with a computer only its own. NO_LOG if there is no log. */
function buildHistoryScript(computer, limit) {
  const take = limit === null ? '$lines' : `$lines | Select-Object -Last ${limit * HISTORY_LINES_PER_RUN + HISTORY_SLACK}`
  return [
    `$logDir = Join-Path $env:USERPROFILE ${psLiteral(LOG_DIR)}`,
    // the name in the log is cleaned the same way (computerName): a name with a non-ASCII letter or a space is also found when it is
    // searched as written
    `$filter = ${psLiteral(sanitizeName(computer || ''))}`,
    '$lines = @()',
    "foreach ($f in @('runs.1.jsonl', 'runs.jsonl')) {",
    '  $p = Join-Path $logDir $f',
    '  if (-not (Test-Path $p)) { continue }',
    // the writer locks the file for milliseconds: reading retries after a short pause
    '  for ($i = 0; ; $i++) { try { $lines += [IO.File]::ReadAllLines($p); break } catch { if ($i -ge 50) { throw }; Start-Sleep -Milliseconds 100 } }',
    '}',
    // -match compares upper and lower case by culture: in some Windows cultures "office" did not find OFFICE
    `if ($filter) { $re = '"computer":"[^"]*' + [regex]::Escape($filter); $lines = @($lines | Where-Object { [regex]::IsMatch($_, $re, 'IgnoreCase, CultureInvariant') }) }`,
    "if ($lines.Count -eq 0) { [Console]::Out.WriteLine('NO_LOG'); exit 0 }",
    `${take} | ForEach-Object { [Console]::Out.WriteLine($_) }`,
    'exit 0',
  ].join('\n')
}

/** --show-output: the newest output file of the run (a "FILE <name>" line + content byte by byte), or NO_OUTPUT. */
function buildOutputScript(id) {
  return [
    `$dir = Join-Path (Join-Path $env:USERPROFILE ${psLiteral(LOG_DIR)}) 'output'`,
    `$id = ${psLiteral(id)}`,
    "$match = @(Get-ChildItem -Path $dir -Filter '*.txt' -ErrorAction SilentlyContinue | Where-Object { $_.Name -like \"*$id*\" } | Sort-Object Name)",
    "if ($match.Count -eq 0) { [Console]::Out.WriteLine('NO_OUTPUT'); exit 0 }",
    '$f = $match[$match.Count - 1]',
    "[Console]::Out.WriteLine('FILE ' + $f.Name)",
    '$bytes = [IO.File]::ReadAllBytes($f.FullName)',
    '$o = [Console]::OpenStandardOutput(); $o.Write($bytes, 0, $bytes.Length); $o.Flush()',
    'exit 0',
  ].join('\n')
}

/** Log lines → runs (joined by ID: the finished line completes the started line), newest first. */
function parseHistory(stdout) {
  const runs = new Map()
  for (const line of String(stdout || '').split(/\r?\n/)) {
    let record
    try {
      record = JSON.parse(line)
    } catch {
      continue
    }
    if (!record || typeof record.id !== 'string') continue
    runs.set(record.id, { ...runs.get(record.id), ...record })
  }
  return Array.from(runs.values()).sort((a, b) => String(b.started).localeCompare(String(a.started)))
}

function formatDuration(seconds) {
  if (typeof seconds !== 'number') return '-'
  const s = Math.round(seconds)
  if (s < SECONDS_PER_MINUTE) return `${s} s`
  if (s < SECONDS_PER_HOUR) return `${Math.floor(s / SECONDS_PER_MINUTE)} min ${s % SECONDS_PER_MINUTE} s`
  return `${Math.floor(s / SECONDS_PER_HOUR)} h ${Math.floor((s % SECONDS_PER_HOUR) / SECONDS_PER_MINUTE)} min`
}

/** Stopped run: state in the log → text in the table. */
const CUT_LABELS = Object.freeze({ interrupted: 'interrupted (connection lost)', 'timeout': `time limit exceeded (exit ${TIMEOUT_EXIT_CODE})`, cancelled: 'cancelled',
  [PREP_TIMEOUT_STATE]: `preparation timed out (${INFRA_EXIT_CODE})` })

/** Bytes → "3.4 MB" / "12 KB". */
const formatSize = (bytes) => (bytes < BYTES_PER_MB ? `${Math.ceil(bytes / 1024)} KB` : `${(bytes / BYTES_PER_MB).toFixed(1)} MB`)
/** Table suffix for collected files; empty if nothing was collected. */
const collectedText = ({ collected }) => (collected?.files ? ` · ${collected.files} files (${formatSize(collected.bytes)})` : '')

function resultText(run) {
  if (run.event !== 'finished') return 'not finished (running or interrupted)'
  if (CUT_LABELS[run.state]) return CUT_LABELS[run.state]
  if (run.exit === 0) return 'passed'
  if (run.exit === INFRA_EXIT_CODE && String(run.note || '').startsWith('preparation failed')) return `preparation failed (${INFRA_EXIT_CODE})`
  return `FAILED (exit ${run.exit})`
}

/** ISO timestamp → month, day and time (local time of the remote machine, not converted). */
const shortTime = (iso) => (typeof iso === 'string' && iso.length >= 16 ? `${iso.slice(5, 16).replace('T', ' ')}` : '-')

/** Source column: who sent the run, and whether from a strict computer ("-" if the record has no such field). */
const sourceText = (run) => (run.source ? `${run.source}${run.strict ? ' (strict)' : ''}` : '-')

/** Stage times → one text with seconds per stage; "-" if the record has no such field. */
function stageText(stages) {
  if (!stages || typeof stages !== 'object') return '-'
  const parts = Object.entries(STAGE_LABELS).filter(([key]) => typeof stages[key] === 'number')
  return parts.map(([key, label]) => `${label} ${String(stages[key])}`).join(' · ') || '-'
}

/** Runs → table (newest first) + hint about the output. */
function formatHistory(runs, tool) {
  if (runs.length === 0) return 'runthere: no runs in the log.'
  const header = ['Started', 'Computer', 'Source', 'Project', 'Branch', 'Commit', 'Command', 'Time', 'Total', 'Stages (s)', 'Result', 'Run ID']
  const rows = runs.map((r) => [
    shortTime(r.started), r.computer, sourceText(r), r.project, r.branch, `${r.commit || ''}${r.workingTree ? '+' : ''}`,
    plainText(r.command, HISTORY_COMMAND_WIDTH), formatDuration(r.seconds), formatDuration(r.total), stageText(r.stages), `${resultText(r)}${collectedText(r)}`, r.id,
  ].map((c) => String(c ?? '-')))
  const widths = header.map((h, i) => Math.max(h.length, ...rows.map((row) => row[i].length)))
  const line = (cells) => cells.map((c, i) => c.padEnd(widths[i])).join('  ').trimEnd()
  return [
    `Last ${runs.length} run(s) on the remote machine (newest first; + after the commit: with uncommitted changes):`,
    line(header),
    line(widths.map((w) => '-'.repeat(w))),
    ...rows.map(line),
    '',
    "Time: spent on the remote machine. Total: from the sender's start to the end of the command (sum of the stages; missing if the stages were not measured).",
    `Output of a run (last ${OUTPUT_TAIL_LINES} lines): node ${tool} --show-output <run ID>`,
  ].join('\n')
}

/** Answer to --show-output → { file, text }, or null (no such run). */
function parseOutputResponse(stdout) {
  const text = String(stdout || '')
  const newline = text.indexOf('\n')
  const first = (newline === -1 ? text : text.slice(0, newline)).trim()
  if (!first.startsWith('FILE ')) return null
  return { file: first.slice('FILE '.length), text: newline === -1 ? '' : text.slice(newline + 1) }
}

// ---------- I/O (git, scp, ssh) ----------

function git(args, opts = {}) {
  return execFileSync('git', args, {
    cwd: opts.cwd,
    encoding: 'utf8',
    env: { ...process.env, ...(opts.env || {}) },
    input: opts.input,
    maxBuffer: 64 * BYTES_PER_MB,
    stdio: ['pipe', 'pipe', 'pipe'],
    // Runs in its own console: when git was attached to this one, a Ctrl+C pressed while git was starting sometimes reached no
    // process at all (measured: 7 of 508 presses, this way 0 of 534)
    windowsHide: true,
  }).trim()
}

/** Reason of a git error: git's own line, otherwise the error message (execFileSync puts the whole command into its message). */
const gitErrorText = (e) => String(e?.stderr || e?.message || e).trim().split(/\r?\n/).slice(-2).join(' · ')
/** A write that failed temporarily because another git (or a virus scanner) works on the same repository. */
const GIT_BUSY_RE = /permission denied|unable to (?:write|create)|file exists|could not lock/i
const GIT_TRIES = 4
const GIT_RETRY_WAIT_MS = 300

/** Retries after a short pause on a temporary git write error; other errors and the last attempt are thrown as they are. */
function withGitRetry(run, waitMs = GIT_RETRY_WAIT_MS) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return run()
    } catch (e) {
      if (attempt >= GIT_TRIES || !GIT_BUSY_RE.test(gitErrorText(e))) throw e
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, waitMs * attempt)
    }
  }
}

const repoRootOf = (cwd) => git(['rev-parse', '--show-toplevel'], { cwd })

/**
 * git ls-files -v: S = skip-worktree, lowercase = assume-unchanged. The local state of these files (e.g. local access settings) is
 * not sent.
 * cwd must be the repository root: in a subfolder git lists only that folder.
 */
function hiddenLocalPaths(cwd) {
  return git(['ls-files', '-v', '-z'], { cwd }).split('\0').filter((l) => /^(S|[a-z]) /.test(l)).map((l) => l.slice(2))
}

/**
 * Fills the temporary index with HEAD. It starts from a copy of the real index, so git does not read files again whose time and size
 * did not change (with an empty index every send read every file). The copy is only for speed: if it cannot be used, the index is
 * built from HEAD alone. One difference: a file that is untouched, but whose rule in .gitattributes changed later, counts as
 * unchanged like in `git status` and is sent as it is in HEAD.
 */
function fillIndexFromHead(tmpIndex, cwd, env) {
  try {
    const real = path.resolve(cwd, git(['rev-parse', '--git-path', 'index'], { cwd }))
    const { atimeMs, mtimeMs } = fs.statSync(real)
    fs.copyFileSync(real, tmpIndex)
    // Git finds a file that changed at the same moment as the index by the time of the index; a copy with a newer time would hide it
    fs.utimesSync(tmpIndex, new Date(atimeMs), new Date(Math.floor(mtimeMs)))
    git(['-c', 'core.splitIndex=false', 'read-tree', '--reset', 'HEAD'], { cwd, env })
  } catch {
    fs.rmSync(tmpIndex, { force: true })
    git(['read-tree', 'HEAD'], { cwd, env })
  }
}

/**
 * Commit of the working tree (separate index; includes untracked files that are not ignored). Date and author come from HEAD: same
 * state = same ID.
 * Returns HEAD if the state equals HEAD.
 * @param {string} from any folder of the repository; the state is always taken from its root
 * @param {Record<string, string>} [storeEnv] where objects are written (--dry-run: a temporary store); default: the repository
 * itself
 */
function snapshotCommit(from, storeEnv = {}) {
  const cwd = repoRootOf(from)
  const tmpIndex = path.join(os.tmpdir(), `runthere-index-${process.pid}-${Date.now()}`)
  const env = { ...storeEnv, GIT_INDEX_FILE: tmpIndex }
  try {
    fillIndexFromHead(tmpIndex, cwd, env)
    git(['-c', 'core.safecrlf=false', 'add', '-A'], { cwd, env })
    const hidden = hiddenLocalPaths(cwd)
    // GIT_LITERAL_PATHSPECS: a file name is not a pattern (so [id].ts does not also restore i.ts)
    if (hidden.length) git(['reset', '-q', 'HEAD', '--pathspec-from-file=-', '--pathspec-file-nul'], { cwd, env: { ...env, GIT_LITERAL_PATHSPECS: '1' }, input: `${hidden.join('\0')}\0` })
    const tree = git(['write-tree'], { cwd, env })
    if (tree === git(['rev-parse', 'HEAD^{tree}'], { cwd })) return git(['rev-parse', 'HEAD'], { cwd })
    const [name, email, date] = git(['log', '-1', '--format=%an%x00%ae%x00%aI'], { cwd }).split('\0')
    const identity = {
      GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: email, GIT_AUTHOR_DATE: date,
      GIT_COMMITTER_NAME: name, GIT_COMMITTER_EMAIL: email, GIT_COMMITTER_DATE: date,
    }
    return git(['commit-tree', tree, '-p', 'HEAD', '-m', 'runthere: working tree (uncommitted)'], { cwd, env: { ...storeEnv, ...identity } })
  } finally {
    fs.rmSync(tmpIndex, { force: true })
  }
}

const GITLINK_MODE = '160000'
const CHANGE_KINDS = { A: 'new', D: 'deleted' }

/**
 * Difference between the snapshot and HEAD: what is sent without being committed. Taken from the commit that will be sent, not from
 * a separate guess.
 * → [{ kind: 'changed' | 'new' | 'deleted', path (relative to the repository root), blob, isLink: submodule (its content is not
 * sent) }]
 */
function snapshotChanges(cwd, sha, env = {}) {
  const fields = git(['diff-tree', '-r', '-z', '--no-renames', '--no-relative', 'HEAD', sha], { cwd, env }).split('\0')
  const changes = []
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const [, mode, , blob, status] = fields[i].split(' ')
    changes.push({ kind: CHANGE_KINDS[status] || 'changed', path: fields[i + 1], blob, isLink: mode === GITLINK_MODE })
  }
  return changes
}

/**
 * New files with secret-looking names that are not allowed. Files git already tracks do not count: their content is already in the
 * history.
 */
const newSecretFiles = (changes, allow) => changes.filter((c) => c.kind === 'new' && !c.isLink && isSecretName(c.path) && !isAllowed(c.path, allow)).map((c) => c.path)

/**
 * Files with secret-looking names, not allowed, that are added by the commits to be sent (including later deletions and files added
 * in a merge: they travel
 * with the history). The commit of the uncommitted state itself does not count, newSecretFiles stops that one. known: commits the
 * remote machine has.
 */
function committedSecretFiles(cwd, sha, known, allow, env = {}) {
  const head = git(['rev-parse', 'HEAD'], { cwd })
  const commits = git(['rev-list', '--stdin'], { cwd, env, input: revInput(sha, known) }).split(/\r?\n/).filter((c) => c && (c !== sha || sha === head))
  if (commits.length === 0) return []
  const added = git(['diff-tree', '--stdin', '-r', '--root', '-c', '--diff-filter=A', '--no-renames', '--no-relative', '--name-only', '--no-commit-id', '-z'], { cwd, env, input: `${commits.join('\n')}\n` })
  return [...new Set(added.split('\0').filter(Boolean))].filter((f) => isSecretName(f) && !isAllowed(f, allow)).sort()
}

/**
 * Warning about secret-looking names in commits: it does not stop the send, a committed file goes to the repository with the next
 * push anyway.
 */
const committedNotice = (files) => `WARNING: the commits to be sent contain ${files.length} file(s) whose names look like secrets (this does not stop the send: a committed file goes to the repository anyway; if it is a real secret, remove it from history before pushing):\n`
  + shortList(files.map((f) => `  ${shownPath(f)}`), PREVIEW_FILES, 'files').join('\n')

/** First `max` lines of a long list, and the number of the rest. */
const shortList = (lines, max, unit) => [...lines.slice(0, max), ...(lines.length > max ? [`... and ${lines.length - max} more ${unit}`] : [])]
/** File name for the screen: a name with control characters must not garble the terminal. */
const shownPath = (file) => (/[\x00-\x1F\x7F]/.test(file) ? JSON.stringify(file) : file)

/** Suggested allow entry: the file's full path from the root. A bare name would also allow files of the same name in other folders. */
const secretAdvice = (files) => {
  const paths = files.slice(0, LARGEST_FILES).map((f) => JSON.stringify(`/${f}`))
  const rest = files.length > paths.length ? ' (the others in the same form)' : ''
  return [
    ...shortList(files.map((f) => `  ${shownPath(f)}`), PREVIEW_FILES, 'files'),
    'What to do (one of these per file):',
    "  - Do not send it (always the choice for a real key or password): add it to .gitignore, or to .git/info/exclude for this computer only.",
    `  - Always allow it: runthere.json → "runthere": { "allowSecrets": [${paths.join(',')}] }${rest}`,
    `  - Only this time: ${paths.map((p) => `--allow-secret ${p}`).join(' ')}${rest} (before the command; in Git Bash write ./ instead of a leading /)`,
  ].join('\n')
}

/**
 * New files snapshotCommit would add, without writing any object: same temporary index (HEAD), same ignore rules. Otherwise the
 * content of a blocked secret
 * file would remain as a loose object in this repository. The index starts empty here: nothing reads the files, so a copy of the
 * real index (fillIndexFromHead) would only cost time.
 */
function pendingNewFiles(from) {
  const cwd = repoRootOf(from)
  const tmpIndex = path.join(os.tmpdir(), `runthere-index-${process.pid}-${Date.now()}-on`)
  const env = { GIT_INDEX_FILE: tmpIndex, ...gitConfigEnv({ 'core.splitIndex': 'false' }) }
  try {
    git(['read-tree', 'HEAD'], { cwd, env })
    const hidden = new Set(hiddenLocalPaths(cwd))
    // An entry ending in / is a nested repository: its content is not sent
    return git(['ls-files', '--others', '--exclude-standard', '-z'], { cwd, env }).split('\0').filter((f) => f && !f.endsWith('/') && !hidden.has(f))
  } finally {
    fs.rmSync(tmpIndex, { force: true })
  }
}

/** Secret file check, first look: before the working tree is written to the repository's objects. The actual gate is assertNoSecrets. */
const assertNothingSecretPending = (cwd, allow) => stopForSecrets(pendingNewFiles(cwd).filter((f) => isSecretName(f) && !isAllowed(f, allow)))

/**
 * Secret file check: before connecting, at the single gate of every send (sendSnapshot). If something is blocked the process ends
 * and nothing is sent.
 */
function assertNoSecrets(cwd, sha, allow) {
  const changes = snapshotChanges(cwd, sha)
  stopForSecrets(newSecretFiles(changes, allow))
  const permitted = newSecretFiles(changes, [])
  if (permitted.length) console.error(`runthere: sending ${permitted.length} file(s) with secret-looking names, as allowed: ${shortList(permitted.map(shownPath), LARGEST_FILES, 'files').join(', ')}`)
}

function stopForSecrets(blocked) {
  if (blocked.length) {
    fail(`TRANSFER BLOCKED: ${blocked.length} new file(s) have names that look like secrets; nothing was sent, the command did not run (only names are checked, contents are not read):\n${secretAdvice(blocked)}`)
  }
}

function fail(message, code = INFRA_EXIT_CODE) {
  console.error(`runthere: ${message}`)
  process.exit(code)
}

/** Whether a `Host` line of the ssh config text names this alias (case-insensitive; also `Host a b` with several names). */
function sshAliasDefined(text, alias) {
  return String(text || '').split(/\r?\n/).some((line) => {
    const m = line.match(/^\s*Host\s+(.+)$/i)
    return !!m && m[1].trim().split(/\s+/).some((name) => name.toLowerCase() === alias)
  })
}

/** ssh alias: environment variable, otherwise the default. */
function pickHost(envValue) {
  return envValue || DEFAULT_HOST
}

const hostName = () => pickHost(process.env[HOST_ENV])

// ---------- Address of the remote machine ----------
// The HostName of the ssh alias may stop resolving, or resolve to a wrong address, when the network changes. Order: last known
// address → name lookup →
// scan of the local network. A candidate is verified with `hostname` over ssh; the address found is added to every ssh/scp call as
// `HostName=` and cached.
// There is no search if the HostName is the alias itself or an IP address. A domain name (remote-pc.example.com) is a valid target:
// it is used as it is
// when it accepts a connection, otherwise a candidate's short name is compared with the first part of the domain name.
const ADDRESS_ENV = 'RUNTHERE_ADDRESS' // address set by hand; "-" turns the search off
const ADDRESS_FLAG = '--find-address' // internal: child process, writes the address to stdout
const QUICK_FLAG = '--quick' // gate mode: no network scan (only cache and name lookup)
const ADDRESS_CACHE = path.join(os.homedir(), '.runthere', 'address.json')
const SSH_PORT = 22
const PORT_PROBE_MS = 1500
const VERIFY_TIMEOUT_S = 5
/**
 * A verified cached address is not verified again over ssh within this time (used if the port is open; ssh checks the host key
 * anyway).
 */
const VERIFY_FRESH_MS = 6 * 60 * 60 * 1000
const FIND_TIMEOUT_MS = 30 * 1000
const QUICK_FIND_TIMEOUT_MS = 8 * 1000
const SUBNET_HOSTS = 254
const SKIP_INTERFACE_RE = /vEthernet|WSL|Loopback|VPN|Bluetooth|Hyper-V|VirtualBox|VMware/i
const IPV4_RE = /^\d{1,3}(\.\d{1,3}){3}$/
/**
 * Answer of the child process for "the alias needed a search but no address was found": treated as unreachable without waiting for
 * ssh.
 */
const NOT_FOUND_MARK = '-'
const READ_ONLY_FLAG = '--no-write' // --dry-run: an address that was found is not written to the cache
let readOnlyRun = false
/**
 * ssh calls of the setup check (--doctor): known_hosts is not written, an unknown host key is not accepted, no shared connection is
 * left open.
 */
const READ_ONLY_KEY_OPTIONS = ['-o', 'StrictHostKeyChecking=yes', '-o', 'UpdateHostKeys=no', '-o', 'CheckHostIP=no', '-o', 'ControlMaster=no']
const KEEP_KEYS_FLAG = '--no-key-write' // internal use: the address search also connects with READ_ONLY_KEY_OPTIONS
/** @type {string[]} */
let hostKeyOptions = []
let addressMissing = false

/** hostname line from the output of `ssh -G` (lowercase). */
function parseSshHostname(text) {
  const line = String(text || '').split(/\r?\n/).find((l) => /^hostname\s/i.test(l))
  return line ? line.replace(/^hostname\s+/i, '').trim().toLowerCase() : ''
}

/** port from the output of `ssh -G` (default 22). */
const parseSshPort = (text) => Number(/^port\s+(\d+)\s*$/im.exec(String(text || ''))?.[1] || SSH_PORT)

/**
 * Is the remote `hostname` the target machine: Windows reports the short name, HostName may be a domain name (remote-pc.example.com
 * ↔ REMOTE-PC).
 */
function isSameMachine(target, reported) {
  const [a, b] = [target, reported].map((name) => String(name || '').trim().toLowerCase().replace(/\.$/, ''))
  if (!a || !b) return false
  if (a.includes('.') && b.includes('.')) return a === b
  return a.split('.')[0] === b.split('.')[0]
}

/** /24 addresses to scan: virtual (WSL, VPN, Bluetooth) and internal interfaces are skipped, and so is our own address. */
function scanCandidates(interfaces) {
  const out = []
  for (const [name, list] of Object.entries(interfaces || {})) {
    if (SKIP_INTERFACE_RE.test(name)) continue
    for (const a of list || []) {
      if (a.family !== 'IPv4' && a.family !== 4) continue
      if (a.internal) continue
      const prefix = a.address.split('.').slice(0, 3).join('.')
      for (let i = 1; i <= SUBNET_HOSTS; i += 1) {
        const ip = `${prefix}.${i}`
        if (ip !== a.address && !out.includes(ip)) out.push(ip)
      }
    }
  }
  return out
}

/**
 * Chooses the address (dependencies are passed in for testing). deps: cache ({ address, verifiedAt }), resolve() → IPv4[], open(ip)
 * → bool,
 * verify(ip) → bool, scan() → IPv4[], now, quick.
 * Returns { address, source, verifiedAt } or null.
 */
async function pickAddress(deps) {
  const now = deps.now || Date.now()
  const known = []
  if (deps.cache?.address) known.push({ address: deps.cache.address, source: 'cache', fresh: now - Date.parse(deps.cache.verifiedAt || 0) < VERIFY_FRESH_MS })
  for (const address of await deps.resolve()) known.push({ address, source: 'name lookup', fresh: false })
  const seen = new Set()
  const candidates = known.filter((c) => IPV4_RE.test(c.address) && !seen.has(c.address) && seen.add(c.address))
  const openFlags = await Promise.all(candidates.map((c) => deps.open(c.address)))
  for (const [i, c] of candidates.entries()) {
    if (!openFlags[i]) continue
    if (c.fresh) return { address: c.address, source: c.source, verifiedAt: deps.cache.verifiedAt }
    if (await deps.verify(c.address)) return { address: c.address, source: c.source, verifiedAt: new Date(now).toISOString() }
  }
  if (deps.quick) return null
  const pool = (await deps.scan()).filter((ip) => !seen.has(ip))
  const poolOpen = await Promise.all(pool.map((ip) => deps.open(ip)))
  for (const [i, ip] of pool.entries()) {
    if (poolOpen[i] && await deps.verify(ip)) return { address: ip, source: 'network scan', verifiedAt: new Date(now).toISOString() }
  }
  return null
}

/**
 * Address of the target. deps: those of pickAddress (report(ip) → remote machine name instead of verify); open also takes a name.
 * → { address, ... } | { direct: true } (HostName is used as it is, no address added) | null (not found: the gate treats it as off
 * and scans in the background)
 */
async function locateHost(deps) {
  const isDomain = deps.target.includes('.')
  if (isDomain && await deps.open(deps.target)) return { direct: true }
  const found = await pickAddress({ ...deps, verify: async (ip) => isSameMachine(deps.target, await deps.report(ip)) })
  if (found) return found
  // For a domain name that resolves, ssh has the last word (proxy, machine off): it is not reported as missing and no scan is
  // started.
  return isDomain && (await deps.resolve()).length > 0 ? { direct: true } : null
}

function portOpen(ip, port = SSH_PORT, ms = PORT_PROBE_MS) {
  const net = require('node:net')
  return new Promise((resolve) => {
    const socket = net.connect({ host: ip, port })
    const done = (value) => {
      socket.destroy()
      resolve(value)
    }
    socket.setTimeout(ms, () => done(false))
    socket.once('connect', () => done(true))
    socket.once('error', () => done(false))
  })
}

function readTextFile(file) {
  try {
    return fs.readFileSync(file, 'utf8').trim()
  } catch {
    return ''
  }
}

/** Body of the child process: writes the address found (or nothing) to stdout and updates the cache. Never throws. */
async function findAddressCli(quick) {
  setTimeout(() => process.exit(0), quick ? QUICK_FIND_TIMEOUT_MS : FIND_TIMEOUT_MS).unref()
  const host = hostName()
  const sshConfig = spawnSync('ssh', ['-G', host], { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'], timeout: VERIFY_TIMEOUT_S * MS_PER_S }).stdout
  const target = parseSshHostname(sshConfig)
  if (!target || IPV4_RE.test(target) || target === host.toLowerCase()) return
  let cache = null
  try {
    const data = JSON.parse(readTextFile(ADDRESS_CACHE) || 'null')
    if (data && data.host === host) cache = data
  } catch { /* a corrupt cache is ignored */ }
  const dns = require('node:dns').promises
  const report = (ip) => {
    const res = spawnSync('ssh', [...(process.argv.includes(KEEP_KEYS_FLAG) ? READ_ONLY_KEY_OPTIONS : []), '-o', `HostName=${ip}`, '-o', `ConnectTimeout=${VERIFY_TIMEOUT_S}`, '-o', 'BatchMode=yes', host, 'hostname'], {
      encoding: 'utf8', timeout: (VERIFY_TIMEOUT_S * MS_PER_S) + REACH_GRACE_MS, windowsHide: true,
    })
    return res.status === 0 ? res.stdout : ''
  }
  const port = parseSshPort(sshConfig)
  const found = await locateHost({
    target, cache, quick,
    resolve: () => dns.lookup(target, { all: true, family: 4 }).then((list) => list.map((a) => a.address), () => []),
    open: (address) => portOpen(address, port),
    report: async (ip) => report(ip),
    scan: async () => scanCandidates(os.networkInterfaces()),
  })
  if (!found) {
    process.stdout.write(NOT_FOUND_MARK)
    return
  }
  if (found.direct) return
  if (!process.argv.includes(READ_ONLY_FLAG) && (found.address !== cache?.address || found.verifiedAt !== cache?.verifiedAt)) {
    fs.mkdirSync(path.dirname(ADDRESS_CACHE), { recursive: true })
    const tmpFile = `${ADDRESS_CACHE}.${process.pid}.tmp`
    fs.writeFileSync(tmpFile, JSON.stringify({ host, address: found.address, verifiedAt: found.verifiedAt, source: found.source }))
    fs.renameSync(tmpFile, ADDRESS_CACHE)
  }
  if (found.address !== cache?.address) process.stderr.write(`runthere: address of ${host} is ${found.address} (${found.source})\n`)
  process.stdout.write(found.address)
}

let hostOptionsMemo = null
/** `-o HostName=<address>` for ssh/scp (empty if not found: the alias is tried as it is). Searched once per process. */
function hostOptions(quick = false) {
  if (hostOptionsMemo) return hostOptionsMemo
  const manual = process.env[ADDRESS_ENV]
  if (manual === '-') return (hostOptionsMemo = [])
  if (manual) return (hostOptionsMemo = ['-o', `HostName=${manual}`])
  const res = spawnSync(process.execPath, [__filename, ADDRESS_FLAG, ...(quick ? [QUICK_FLAG] : []), ...(readOnlyRun ? [READ_ONLY_FLAG] : []), ...(hostKeyOptions.length ? [KEEP_KEYS_FLAG] : [])], {
    encoding: 'utf8', timeout: quick ? QUICK_FIND_TIMEOUT_MS : FIND_TIMEOUT_MS, windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'],
  })
  const address = String(res.stdout || '').trim()
  addressMissing = address === NOT_FOUND_MARK
  // If gate mode finds nothing, a full search (network scan) runs in the background and writes the cache, so the next command finds
  // the new address.
  // The child process ends by its own time limit (findAddressCli); it is detached.
  if (quick && addressMissing) {
    try {
      spawn(process.execPath, [__filename, ADDRESS_FLAG], { detached: true, stdio: 'ignore', windowsHide: true }).unref()
    } catch { /* the background search is optional */ }
  }
  hostOptionsMemo = IPV4_RE.test(address) ? ['-o', `HostName=${address}`] : []
  return hostOptionsMemo
}
const sshOptions = () => [...hostKeyOptions, ...SSH_OPTIONS, ...hostOptions()]

/**
 * Wrapper line that runs the script remotely. The login shell is PowerShell: without "exit $LASTEXITCODE" the exit code would only
 * be 0 or 1.
 * token: started/finished marks go to stderr (stdout is the command's output, passed byte by byte); clock: finally the remote clock
 * on stdout.
 * "Started" is written before the script: if the mark is missing, either the run did not start or the mark was lost with the
 * connection (runJob tells them apart).
 * @param {string} remoteFile
 * @param {{ token?: string | null, clock?: boolean }} [options]
 */
function remoteCommand(remoteFile, { token = null, clock = false } = {}) {
  return [
    ...(token ? [`[Console]::Error.WriteLine('${STARTED_MARK} ${token}')`] : []),
    `powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File ${remoteFile}`,
    // If the script could not be started the code is empty; "exit $null" gives 0 and a run that never happened would look passed
    `$c = $LASTEXITCODE; if ($null -eq $c) { $c = ${INFRA_EXIT_CODE} }`,
    `Remove-Item ${remoteFile} -ErrorAction SilentlyContinue`,
    // The claim file is not removed before the script: otherwise a withdrawal could claim a script that is still there
    `if (-not (Test-Path ${remoteFile})) { Remove-Item ${remoteFile}${CLAIM_SUFFIX} -ErrorAction SilentlyContinue }`,
    ...(clock ? [`[Console]::Out.WriteLine('${CLOCK_MARK} ' + [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds())`] : []),
    ...(token ? [`[Console]::Error.WriteLine('${FINISHED_MARK} ${token} ' + $c)`] : []),
    'exit $c',
  ].join('; ')
}

/** Remote clock line → epoch ms, or null. */
function parseRemoteClock(stdout) {
  const m = new RegExp(`^${CLOCK_MARK} (\\d+)\\s*$`, 'm').exec(String(stdout || ''))
  return m ? Number(m[1]) : null
}

/**
 * Claim file: whoever runs the script and whoever withdraws it (withdrawScript) open the same name with CreateNew, and only one
 * succeeds. Deleting (or renaming) the
 * script cannot decide this: on Windows two sides deleting at the same time may both get success.
 */
const CLAIM_SUFFIX = '.claim'
/** Tries to take the $claim path; throws if it cannot. */
const TAKE_CLAIM_PS = "[IO.File]::Open($claim, 'CreateNew', 'Write', 'None').Dispose()"

/**
 * Start of the script: claims the run first (if that fails it was withdrawn and does not run), then deletes itself. The script
 * contains the command and environment
 * values; PowerShell reads the whole file into memory first, so nothing stays even if the connection drops. Failing to delete it
 * does not stop the run.
 */
const SELF_DELETE_PS = `$claim = $PSCommandPath + '${CLAIM_SUFFIX}'; try { ${TAKE_CLAIM_PS} } `
  + `catch { [Console]::Error.WriteLine("runthere: script withdrawn, not started ($($_.Exception.Message))"); exit ${INFRA_EXIT_CODE} }; `
  + 'Remove-Item -LiteralPath $PSCommandPath -Force -ErrorAction SilentlyContinue\n'

/**
 * The script is sent with scp as a .ps1 file: -EncodedCommand hits the Windows command line limit (8191) with longer scripts. → {
 * remoteFile } | { failed }
 */
function uploadScript(script, capture) {
  const remoteFile = `runthere-run-${process.pid}-${Date.now()}.ps1`
  const localFile = path.join(os.tmpdir(), remoteFile)
  fs.writeFileSync(localFile, `\uFEFF${SELF_DELETE_PS}${script}`, 'utf8') // BOM: Windows PowerShell 5.1 reads a file without a BOM as ANSI
  try {
    const scp = spawnSync('scp', ['-q', ...sshOptions(), localFile, `${hostName()}:${remoteFile}`], { encoding: 'utf8', stdio: capture ? 'pipe' : 'inherit' })
    if (scp.status !== 0) return { failed: { status: scp.status === SSH_CONNECT_FAILED ? SSH_CONNECT_FAILED : INFRA_EXIT_CODE, stdout: '', stderr: scp.stderr || '' } }
  } finally {
    fs.rmSync(localFile, { force: true })
  }
  return { remoteFile }
}

/** Short remote script (query, check, history): waits until it ends. */
function runPowerShell(script, capture, options = {}) {
  const { remoteFile, failed } = uploadScript(script, capture)
  if (failed) return failed
  return spawnSync('ssh', [...sshOptions(), hostName(), remoteCommand(remoteFile, options)], {
    encoding: 'utf8', stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'inherit', maxBuffer: CAPTURE_MAX_BYTES,
  })
}

/**
 * Read-only question (--dry-run): the script is not written to a remote file, the login shell (PowerShell) reads it from stdin.
 * stderr is not read: when both stdout and stderr are pipes, ssh.exe on Windows may not exit after a failed connection.
 */
function askRemote(script) {
  return spawnSync('ssh', [...sshOptions(), hostName(), '& ([scriptblock]::Create([Console]::In.ReadToEnd()))'], {
    encoding: 'utf8', input: script, stdio: ['pipe', 'pipe', 'ignore'], maxBuffer: CAPTURE_MAX_BYTES, windowsHide: true,
  })
}

/**
 * Package report (Save-Results → packReport); if it cannot be read, a report with an error: a garbled byte in it must not lose the
 * result of the run.
 */
function parsePackageReport(text) {
  try {
    return JSON.parse(text)
  } catch {
    return { error: 'package report could not be read' }
  }
}

/**
 * Runs a program (ssh); stdin and stdout unchanged; only this run's marks are filtered from stderr, the rest passes byte by byte.
 * → { status, started: did the started mark arrive, finished: exit code in the finished mark | null, command?: the command's code
 * (arrives before packing),
 *     package?: report of the result package }
 * onText: stderr text passed to the screen (ssh's own messages are recognized here); onCommand: when the command's code arrives.
 * @param {string} program
 * @param {string[]} args
 * @param {string} token
 * @param {(text: string) => void} [onText]
 * @param {(code: number) => void} [onCommand]
 * @returns {Promise<{ status: number | null, started: boolean, finished: number | null, command?: number, package?: object }>}
 */
function runMarked(program, args, token, onText = () => undefined, onCommand = () => undefined) {
  return new Promise((resolve) => {
    const result = { status: null, started: false, finished: null }
    const marks = new RegExp(`(?:(${STARTED_MARK}|${BEAT_MARK}) ${token}|${PACKAGE_MARK} ${token} (\\{.*\\})|${COMMAND_MARK} ${token} (-?\\d+)|${FINISHED_MARK} ${token} (-?\\d*))\\r?\\n$`)
    let pending = ''
    const pass = (text) => {
      if (!text) return
      onText(text)
      fs.writeSync(process.stderr.fd, Buffer.from(text, 'latin1'))
    }
    const onLine = (line) => {
      const m = marks.exec(line)
      if (!m) return pass(line)
      if (m[1]) result.started = true
      else if (m[2]) result.package = parsePackageReport(m[2])
      else if (m[3]) {
        result.command = Number(m[3])
        onCommand(result.command)
      } else result.finished = m[4] === '' ? INFRA_EXIT_CODE : Number(m[4])
      return pass(line.slice(0, m.index))
    }
    const child = spawn(program, args, { stdio: ['inherit', 'inherit', 'pipe'] })
    // latin1: one byte = one character, so multi-byte letters survive chunk borders
    child.stderr.setEncoding('latin1')
    child.stderr.on('data', (chunk) => {
      const lines = (pending + chunk).split(/(?<=\n)/)
      pending = lines.at(-1).endsWith('\n') ? '' : lines.pop()
      lines.forEach(onLine)
    })
    child.on('error', (e) => {
      console.error(`runthere: ${program} could not be started: ${e.message}`)
      resolve(result)
    })
    child.on('close', (status) => {
      pass(pending)
      resolve({ ...result, status })
    })
  })
}

/**
 * Outcome of the run. Decided by the marks, not by 255: both an ssh connection error and the command itself can return 255.
 * unsure: no mark arrived, but it could not be proven that the run did not start (runJob).
 * command: the command finished and the connection was lost afterwards (packing results, cleanup): the code is known.
 * → { code, state: 'finished' | 'unknown' | 'no-connection' | 'infra', dropped?: true (connection lost after the command) }
 * @param {{ status: number | null, started: boolean, finished: number | null, command?: number, unsure?: boolean }} result
 * @returns {{ code: number, state: string, dropped?: boolean }}
 */
function jobOutcome({ status, started, finished, command, unsure = false }) {
  // Only the mark tells the command's code: ssh's own code can mean a connection error (255) or that ssh was killed (1, 4294967295)
  if (finished !== null) return { code: finished, state: 'finished' }
  if (command !== undefined) return { code: command, state: 'finished', dropped: true }
  if (started || unsure) return { code: UNKNOWN_EXIT_CODE, state: 'unknown' }
  if (status === SSH_CONNECT_FAILED) return { code: SSH_CONNECT_FAILED, state: NO_CONNECTION_STATE }
  return { code: INFRA_EXIT_CODE, state: 'infra' }
}

/** ssh's own messages for a connection that was never made. */
const SSH_REFUSED_RE = /^ssh: (?:connect to host|Could not resolve hostname)/m
const WITHDRAWN = 'WITHDRAWN'

/**
 * Withdrawal line (in the remote login shell; no double quotes). If the script is still there it claims it, and the script can never
 * run; deleting the file is only
 * cleanup. The claim file stays: PowerShell may have read the script into memory without having claimed it yet (deleted after 24
 * hours).
 */
const withdrawCommand = (remoteFile) => `$script = Join-Path $PWD.ProviderPath '${remoteFile}'; $claim = $script + '${CLAIM_SUFFIX}'; $withdrawn = $false; `
  + `if (Test-Path -LiteralPath $script) { try { ${TAKE_CLAIM_PS}; `
  // If the script ended in the meantime (it deleted itself and the wrapper removed the claim file), this claim is empty
  + `if (Test-Path -LiteralPath $script) { $withdrawn = $true; Remove-Item -LiteralPath $script -Force -ErrorAction SilentlyContinue; '${WITHDRAWN}' } `
  + 'else { Remove-Item -LiteralPath $claim -Force -ErrorAction SilentlyContinue } } catch { $null = $_ } }'

const CANCEL_DONE = 'CANCEL-DONE'
const JOB_OVER = 'JOB-OVER'
/**
 * Cancel line: withdraws a script that has not started; for a running one it leaves a request file and waits until the script closes
 * its tree and deletes the file.
 * It uses a separate connection: Ctrl+C in the console also kills the run's ssh.
 */
const cancelCommand = (remoteFile, waitSeconds = CANCEL_WAIT_S) => `${withdrawCommand(remoteFile)}; if (-not $withdrawn) { if (Test-Path -LiteralPath $claim) { `
  + `$cancel = $script + '${CANCEL_SUFFIX}'; [IO.File]::WriteAllText($cancel, ''); `
  + `for ($i = 0; ($i -lt ${waitSeconds * 5}) -and (Test-Path -LiteralPath $cancel); $i++) { Start-Sleep -Milliseconds 200 }; `
  + `if (-not (Test-Path -LiteralPath $cancel)) { '${CANCEL_DONE}' } } else { '${JOB_OVER}' } }`

/** Cancels the remote run. → 'closed' | 'notStarted' | 'over' | 'notKnown' (request not delivered, or no answer in time) */
function cancelRemote(remoteFile) {
  return new Promise((resolve) => {
    // windowsHide: runs in its own console, a second Ctrl+C does not kill it
    const child = spawn('ssh', [...sshOptions(), hostName(), cancelCommand(remoteFile)], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true })
    let text = ''
    child.stdout.on('data', (d) => {
      text += d
    })
    child.on('error', () => resolve('notKnown'))
    child.on('close', () => {
      const answers = [[WITHDRAWN, 'notStarted'], [CANCEL_DONE, 'closed'], [JOB_OVER, 'over']]
      resolve(answers.find(([mark]) => text.includes(mark))?.[1] || 'notKnown')
    })
  })
}

/**
 * Withdraws a script that has not started (stderr is not read, see askRemote). → true: the run has not started and cannot start.
 * false: claimed (running or finished) or not known.
 */
function withdrawScript(remoteFile) {
  const res = spawnSync('ssh', [...sshOptions(), hostName(), withdrawCommand(remoteFile)], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: WITHDRAW_TIMEOUT_S * MS_PER_S, windowsHide: true })
  return String(res.stdout || '').includes(WITHDRAWN)
}

/** Ctrl+C hits ssh and this process at the same time: the end of ssh may be seen first, so wait this long before deciding. */
const INTERRUPT_SETTLE_MS = 300

/**
 * Uploads and runs the job script (connections per run: one scp, one ssh; only cancelling opens another ssh). token: identifies the
 * marks.
 */
async function runJob(script, token) {
  const { remoteFile, failed } = uploadScript(script, false)
  if (failed) return jobOutcome({ status: failed.status, started: false, finished: null })
  let cancel = null
  let commandCode = null
  const onInterrupt = () => {
    if (cancel) process.exit(commandCode ?? CANCEL_EXIT_CODE)
    console.error(commandCode === null ? "runthere: cancelling: the run is being stopped on the remote machine (press Ctrl+C again to leave without waiting)"
      : `runthere: the command had already finished (exit ${commandCode}); only the remaining steps are dropped (press Ctrl+C again to leave without waiting)`)
    cancel = cancelRemote(remoteFile)
  }
  process.on('SIGINT', onInterrupt)
  let refused = false
  const res = await runMarked('ssh', [...sshOptions(), hostName(), remoteCommand(remoteFile, { token })], token, (text) => {
    refused = refused || SSH_REFUSED_RE.test(text)
  }, (code) => {
    commandCode = code
  })
  if (res.finished === null) await new Promise((resolve) => setTimeout(resolve, INTERRUPT_SETTLE_MS))
  if (cancel) {
    const cancelled = await cancel
    // Ctrl+C after the end of the command does not change its result, it only stops collecting files
    if (commandCode !== null) return { code: commandCode, state: 'finished', dropped: true, interrupted: true }
    // A run that ended before the request arrived keeps its own result. A withdrawn script never ran: an ssh that was just starting
    // does not get the Ctrl+C and brings back the code of the missing script
    if (res.finished === null || res.finished === CANCEL_EXIT_CODE || cancelled === 'notStarted') return { code: CANCEL_EXIT_CODE, state: 'cancelled', cancelled }
  }
  // The run is over: from here on Ctrl+C has nothing to cancel remotely (it only stops the download)
  process.removeListener('SIGINT', onInterrupt)
  // No mark at all (ssh lost the connection or was killed): if ssh never connected or the script could be withdrawn, the run did not
  // start. If neither holds, the mark may have been lost on the way.
  const silent = !res.started && res.finished === null
  return { ...jobOutcome({ ...res, unsure: silent && !refused && !withdrawScript(remoteFile) }), pack: res.package }
}

// ---------- Result files (--collect) ----------

/** Name in the package → parts of the path to write, or null: a safe relative path (safeParts) inside one of the requested paths. */
function entryParts(name, paths) {
  const parts = safeParts(name)
  return parts && paths.some((p) => isUnder(name, p)) ? parts : null
}

/** Reads the requested number of bytes from a stream; an error if the stream ends early. */
function byteReader(source) {
  const chunks = source[Symbol.asyncIterator]()
  let rest = Buffer.alloc(0)
  const more = async () => {
    while (rest.length === 0) {
      const { value, done } = await chunks.next()
      if (done) return false
      rest = value
    }
    return true
  }
  const some = async (max) => {
    if (!(await more())) throw new Error('package is incomplete')
    const part = rest.subarray(0, max)
    rest = rest.subarray(part.length)
    return part
  }
  const exact = async (size) => {
    const parts = []
    for (let left = size; left > 0; left -= parts.at(-1).length) parts.push(await some(left))
    return Buffer.concat(parts)
  }
  return { some, exact, ended: async () => !(await more()) }
}

/**
 * Writes the package (format of Add-ToPackage, decompressed stream) to dest. The name check does not trust the remote side; `wx`
 * never overwrites an existing file or
 * follows a link. The format cannot carry links: only folders and plain files are created. limits: { paths, maxFiles, maxBytes }. →
 * { files, bytes }
 */
async function unpackResults(source, dest, { paths, maxFiles, maxBytes }) {
  const read = byteReader(source)
  // ignoreBOM: a leading U+FEFF must not be dropped silently; fatal: a name that is not UTF-8 is rejected
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
  let files = 0
  let bytes = 0
  for (;;) {
    const nameLength = (await read.exact(4)).readInt32LE()
    if (nameLength === 0) break
    if (nameLength < 0 || nameLength > MAX_ENTRY_NAME_BYTES) throw new Error('package is corrupt (name length)')
    const name = decoder.decode(await read.exact(nameLength))
    const parts = entryParts(name, paths)
    if (!parts) throw new Error(`package rejected: unsafe name ${JSON.stringify(name)}`)
    const size = Number((await read.exact(8)).readBigInt64LE())
    if (size < 0) throw new Error('package is corrupt (file size)')
    files += 1
    bytes += size
    if (files > maxFiles || bytes > maxBytes) throw new Error('package exceeds the limit')
    const target = path.join(dest, ...parts)
    fs.mkdirSync(path.dirname(target), { recursive: true })
    const out = fs.openSync(target, 'wx')
    try {
      for (let left = size; left > 0;) {
        const part = await read.some(left)
        fs.writeFileSync(out, part)
        left -= part.length
      }
    } finally {
      fs.closeSync(out)
    }
  }
  if (!(await read.ended())) throw new Error('package is corrupt (trailing data)')
  return { files, bytes }
}

/**
 * Through the real path of the nearest existing parent folder: also notices a target that ends up inside the repository through a
 * link or short name.
 */
function realPath(target) {
  if (fs.existsSync(target)) return fs.realpathSync.native(target)
  return path.dirname(target) === target ? target : path.join(realPath(path.dirname(target)), path.basename(target))
}

/**
 * Where results are stored: ~/runthere-results/<project>/<run ID>. Outside the repository, because the snapshot is taken with `git
 * add -A`: a file downloaded into it
 * would become part of the next send. If the home folder itself is a repository, nothing is collected (error).
 */
function resultsDir(folder, id, repoRoot, home = os.homedir()) {
  const dir = path.join(home, RESULT_DIR, folder, id)
  const relative = path.relative(realPath(path.resolve(repoRoot)), realPath(dir))
  if (relative.split(path.sep)[0] !== '..' && !path.isAbsolute(relative)) throw new Error(`target folder (${dir}) is inside the repository being sent; downloaded files would become part of the next transfer`)
  return dir
}

const DROP_TRIES = 75
/** Writes the package from the login shell to stdout byte by byte; deletes it after everything was sent (no double quotes). */
const sendPackageCommand = (name) => `$file = Join-Path $env:USERPROFILE '${name}'; $in = [IO.File]::Open($file, 'Open', 'Read', 'Read, Delete'); `
  + 'try { $out = [Console]::OpenStandardOutput(); $in.CopyTo($out, 65536); $out.Flush() } finally { $in.Dispose() }; Remove-Item -LiteralPath $file -Force -ErrorAction SilentlyContinue'
/** The remote end of an interrupted download may hold the package a little longer: repeat until it lets go. */
const dropPackageCommand = (name) => `$file = Join-Path $env:USERPROFILE '${name}'; `
  + `for ($i = 0; ($i -lt ${DROP_TRIES}) -and (Test-Path -LiteralPath $file); $i++) { if ($i) { Start-Sleep -Milliseconds 200 }; Remove-Item -LiteralPath $file -Force -ErrorAction SilentlyContinue }`

/**
 * Tries to delete a package that may still be on the remote machine; if it cannot be reached, a later run deletes it after 24 hours
 * (Remove-StaleFiles).
 */
const dropPackage = (name) => spawnSync('ssh', [...sshOptions(), hostName(), dropPackageCommand(name)], { stdio: 'ignore', timeout: WITHDRAW_TIMEOUT_S * MS_PER_S, windowsHide: true })

/**
 * Downloads and unpacks the package over a separate ssh; on failure it deletes the partial folder and the remote package and throws
 * the error. idleMs: for testing.
 */
async function downloadResults(name, dest, limits, idleMs = RESULT_IDLE_MS) {
  const zlib = require('node:zlib')
  try {
    fs.mkdirSync(path.dirname(dest), { recursive: true })
    // not recursive: an error if the folder exists (never overwrites, never deletes an existing one)
    fs.mkdirSync(dest)
  } catch (e) {
    dropPackage(name)
    throw e
  }
  // windowsHide: runs in its own console, this process handles Ctrl+C
  const child = spawn('ssh', [...sshOptions(), hostName(), sendPackageCommand(name)], { stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true })
  let stopped = ''
  const stop = (reason) => {
    stopped = stopped || reason
    child.kill()
  }
  const onInterrupt = () => stop('stopped with Ctrl+C')
  process.on('SIGINT', onInterrupt)
  let seen = -1
  const idle = setInterval(() => {
    if (child.stdout.bytesRead === seen) stop(`no data for ${idleMs / MS_PER_S} s`)
    seen = child.stdout.bytesRead
  }, idleMs)
  const failed = new Promise((_, reject) => child.on('error', reject))
  const closed = new Promise((resolve) => child.on('close', resolve))
  const unzip = zlib.createGunzip()
  child.stdout.on('error', (e) => unzip.destroy(e))
  child.stdout.pipe(unzip)
  try {
    const got = await Promise.race([unpackResults(unzip, dest, limits), failed])
    // The remote line exits after deleting the package; if it did not exit by itself (hanging ssh, Ctrl+C) it is not known whether
    // the package was deleted
    const status = await closed
    if (stopped || status !== 0) dropPackage(name)
    return got
  } catch (e) {
    child.kill()
    fs.rmSync(dest, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })
    dropPackage(name)
    throw stopped ? new Error(stopped) : e
  } finally {
    clearInterval(idle)
    process.removeListener('SIGINT', onInterrupt)
  }
}

/** Entries whose names cannot be written on Windows (Find-Results → Unfit). */
const unfitText = (count) => `${count} entries skipped: name not valid on Windows (a device name such as aux, trailing dot or space)`

/**
 * Why a path was not collected, or what is missing → message; empty if there is nothing to say. inner: paths inside this one that
 * were also requested.
 */
function resultNote(name, item, config, inner = []) {
  const limit = `${config.collectLimitMb} MB, ${config.collectLimitFiles} files`
  const reasons = {
    missing: "not found on the remote machine, not collected (paths are relative to the repository root)",
    empty: `empty, nothing to collect${item.unfit ? ` (${unfitText(item.unfit)})` : ''}`,
    git: 'a git folder or inside one; .git is not collected',
    same: 'same files as another requested path; collected once',
    link: 'a link or inside a link; links are not followed, not collected',
    old: 'not written during this run (left over from an earlier run in the slot, or an unchanged repository file), not collected',
    limit: `exceeds the limit (total limit ${limit}), not collected. Use a narrower path or raise "runthere.collectLimitMb" / "runthere.collectLimitFiles" in runthere.json`,
  }
  if (reasons[item.state]) return `"${name}" ${reasons[item.state]}${inner.length ? `; requested paths inside it were not collected either: ${inner.map((p) => `"${p}"`).join(', ')}` : ''}`
  const gaps = [
    ...(item.old ? [`${item.old} file(s) older than this run (possibly left by an earlier run)`] : []),
    ...(item.skipped ? [`${item.skipped} link or .git entries skipped`] : []),
    ...(item.unfit ? [unfitText(item.unfit)] : []),
    ...(item.unreadable ? [`${item.unreadable} entries could not be read`] : []),
  ]
  return gaps.length ? `"${name}": ${gaps.join(', ')}` : ''
}

/**
 * Downloads the results after the run and reports it (stderr). No error here changes the command's exit code. collect: { paths,
 * package, dest,
 * explicit: requested with --collect }; a list in the settings applies to every run, so its unwritten paths are summed up in one
 * line.
 */
async function fetchResults({ state, pack, dropped, interrupted }, collect, config) {
  const say = (text) => console.error(`runthere: ${text}`)
  if (state === 'unknown') return say("result files not collected: connection lost; the files are still in the work copy on the remote machine and the next run may overwrite them")
  if (state === 'cancelled') return say('result files not collected (cancelled)')
  // The package may be ready even though the message about it was lost
  if (interrupted || (dropped && !pack)) dropPackage(collect.package)
  if (interrupted) return say('WARNING: result files not collected (Ctrl+C); the command had finished and the exit code is its own')
  if (dropped && !pack) return say("WARNING: result files not collected: the connection was lost after the command finished; the files are still in the work copy on the remote machine and the next run may overwrite them. The exit code is the command's")
  if (!pack) return say('result files not collected: the command did not run or the package could not be prepared')
  if (pack.error) return say(`WARNING: result files could not be packaged (${pack.error}); the command's exit code is unchanged`)
  const missing = (item) => !collect.explicit && ['missing', 'empty', 'old'].includes(item.state)
  collect.paths.map((name, i) => (missing(pack.paths[i]) ? '' : resultNote(name, pack.paths[i], config, collect.inner.filter((p) => isUnder(p, name))))).filter(Boolean).forEach((note) => say(`WARNING: ${note}`))
  if (!pack.files) return pack.paths.every(missing) && say(`no results to collect (${collect.paths.join(', ')} not written during this run)`)
  try {
    const got = await downloadResults(collect.package, collect.dest, { paths: collect.paths, maxFiles: config.collectLimitFiles, maxBytes: config.collectLimitMb * BYTES_PER_MB })
    return say(`result files collected: ${got.files} file(s), ${formatSize(got.bytes)} → ${collect.dest.replace(/\\/g, '/')}`)
  } catch (e) {
    return say(`WARNING: result files could not be downloaded (${e.message}); the command's exit code is unchanged`)
  }
}

/** What to collect, or null. If the target folder is not suitable it warns, and the run continues. */
function planCollect(opts, config, folder, id, repoRoot) {
  const paths = opts.collect || config.collect
  if (paths.length === 0) return null
  try {
    return { paths, inner: opts.collectInner || [], explicit: !!opts.collect, dest: resultsDir(folder, id, repoRoot), package: `${PACKAGE_PREFIX}${id}-${crypto.randomBytes(MARK_TOKEN_BYTES).toString('hex')}${PACKAGE_SUFFIX}` }
  } catch (e) {
    console.error(`runthere: WARNING: result files will not be collected: ${e.message}`)
    return null
  }
}

/** The sender's time measurement: stages are contiguous, mark(name) records the time since the previous mark (s). */
function jobTimer(startMs, now = Date.now, first = {}) {
  const stages = { ...first }
  let last = startMs + Object.values(first).reduce((a, b) => a + b, 0) * MS_PER_S
  const mark = (stage) => {
    const at = now()
    stages[stage] = (at - last) / MS_PER_S
    last = at
  }
  return { startMs, stages, mark }
}

/**
 * Times embedded in the script: the sender's stages and its start on the remote clock. The two clocks may differ; the difference
 * comes from the remote time returned by the
 * state query (clock: { remoteMs, localMs: when the query returned }). Error: the time ssh needs to close.
 */
function senderTiming(timer, clock) {
  return { stages: timer.stages, remoteStartMs: clock ? clock.remoteMs - (clock.localMs - timer.startMs) : null }
}

const NO_CONNECTION = () => `no connection (ssh ${hostName()}). Is the remote machine on, and is this computer set up for it? First setup: --setup <account>@<address> (see README, Setup). `
  + "You can run the command locally instead."

/** No connection at all: nothing ran. The routing process learns this from the state file, not from the exit code. */
function failNoConnection() {
  if (process.env[STATE_FILE_ENV]) fs.writeFileSync(process.env[STATE_FILE_ENV], NO_CONNECTION_STATE)
  fail(NO_CONNECTION(), SSH_CONNECT_FAILED)
}

/** Line that tells login shells apart: cmd expands only %OS%, PowerShell only $PSHOME. */
const SHELL_PROBE = 'echo SHELL:%OS%:$PSHOME'
/** Generous time for connecting (ConnectTimeout) and opening the shell; --check does not wait longer than this. */
const SHELL_PROBE_LIMIT_S = 30

/**
 * --check: the tool writes remote lines in PowerShell syntax; with another login shell no run would work and the reason would be
 * hard to see.
 */
function checkRemoteShell() {
  const res = spawnSync('ssh', [...sshOptions(), hostName(), SHELL_PROBE], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: SHELL_PROBE_LIMIT_S * MS_PER_S, windowsHide: true,
  })
  if (res.error?.code === 'ETIMEDOUT') fail(`the login shell of the remote machine did not answer within ${SHELL_PROBE_LIMIT_S} s (ssh ${hostName()}); the machine is busy or the connection hangs. Check stopped, nothing changed`)
  if (res.status === SSH_CONNECT_FAILED) failNoConnection()
  const shell = loginShell(res.stdout)
  if (shell === 'powershell') return
  fail(`the ssh login shell of the remote machine is not PowerShell (${shell || 'not recognized'}); the tool cannot work this way, no setting was changed. `
    + 'Requirement (on the remote machine, in an administrator PowerShell): HKLM:\\SOFTWARE\\OpenSSH → DefaultShell = '
    + 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe (see README, Setup)')
}

/**
 * Commits of the remote machine that also exist here (with a url it fetches from origin first; the result goes to onFetch); null if
 * there is no main copy.
 */
function knownRemoteCommits(cwd, folder, url, onFetch = () => undefined, onClock = () => undefined) {
  const res = runPowerShell(buildKnownRefsScript(folder, url), true, { clock: true })
  const remoteMs = parseRemoteClock(res.stdout)
  if (remoteMs !== null) onClock({ remoteMs, localMs: Date.now() })
  if (res.status === SSH_CONNECT_FAILED) failNoConnection()
  if (res.status !== 0) {
    fail(`state of the remote machine could not be read: ${(res.stderr || '').trim()}${remoteMs === null ? ". The tool only works if the login shell is PowerShell; run --check to find out" : ''}`)
  }
  const parsed = parseKnownRefs(res.stdout)
  onFetch(parsed.fetch)
  if (parsed.foreign) {
    fail(`%USERPROFILE%\\${folder} on the remote machine is not empty and does not belong to this tool (no marker of the tool and no ${SNAPSHOT_REF_PREFIX} ref inside); left alone, command not run. `
      + 'If it is your own folder, set another name: runthere.json → "runthere": { "remoteFolder": "<name>" }. If it is a half-finished copy of this tool (an interrupted first '
      + 'setup): save what you need and delete the folder on the remote machine; the next run creates it again')
  }
  if (parsed.noBase) return null
  if (parsed.fetch === 'ok') console.log('runthere: fetched from origin; only commits missing there are sent')
  if (parsed.fetch === 'fail') console.log(`runthere: could not fetch from origin (${parsed.fetchError || 'unknown error'}); commits are sent as a bundle`)
  return localCommits(cwd, parsed.candidates)
}

/** Which of these IDs exist in this repository (a bundle can only exclude those). */
function localCommits(cwd, candidates) {
  if (candidates.length === 0) return []
  const check = git(['cat-file', '--batch-check=%(objectname) %(objecttype)'], { cwd, input: `${candidates.join('\n')}\n` })
  return check.split('\n').filter((l) => l.endsWith(' commit')).map((l) => l.split(' ')[0])
}

/**
 * Bundle: the snapshot's ref without the commits the remote machine has; null if there is nothing to send. The exclude list goes
 * through stdin: with many
 * remote branches it would exceed the Windows command line limit (ENAMETOOLONG).
 */
function createBundle(cwd, file, ref, known, env = {}) {
  try {
    git(['bundle', 'create', '-q', file, ref, '--stdin'], { cwd, env, input: known.map((c) => `^${c}\n`).join('') })
    return file
  } catch (e) {
    // The snapshot is an ancestor of a commit the remote machine has: nothing to send.
    if (String((e && e.stderr) || e).includes('empty bundle')) return null
    throw e
  }
}

/** Copies a local file to the user folder on the remote machine. → success */
function copyToRemote(localFile, remoteName) {
  return spawnSync('scp', ['-q', ...sshOptions(), localFile, `${hostName()}:${remoteName}`], { stdio: 'inherit' }).status === 0
}

/** Date in the send ID (yyyyMMdd-HHmmss-...) → epoch ms, or null. */
function sendTime(id) {
  const m = /^(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})-[0-9a-f]+$/.exec(id)
  if (!m) return null
  const [year, month, ...rest] = m.slice(1).map(Number)
  return new Date(year, month - 1, ...rest).getTime()
}

/**
 * Local leftovers of interrupted sends: refs and bundles older than STALE_SEND_HOURS. For a bundle both the date in its name and its
 * modification time must be old; a name without an ID stays. An error does not stop the run.
 */
function cleanStaleSends(cwd, dir = os.tmpdir(), now = Date.now()) {
  const limit = now - STALE_SEND_HOURS * SECONDS_PER_HOUR * MS_PER_S
  try {
    for (const ref of git(['for-each-ref', '--format=%(refname)', SEND_REF_PREFIX], { cwd }).split(/\r?\n/).filter(Boolean)) {
      const at = sendTime(ref.slice(SEND_REF_PREFIX.length))
      if (at !== null && at < limit) git(['update-ref', '-d', ref], { cwd })
    }
    for (const name of fs.readdirSync(dir)) {
      const at = sendTime(STALE_BUNDLE_RE.exec(name)?.[1] ?? '')
      if (at === null || at >= limit) continue
      const file = path.join(dir, name)
      const stat = fs.statSync(file, { throwIfNoEntry: false })
      if (stat?.isFile() && stat.mtimeMs < limit) fs.rmSync(file, { force: true })
    }
  } catch (e) {
    console.error(`runthere: leftovers of old transfers could not be removed (${e.message}); the run is not affected`)
  }
}

function isRunning(pid) {
  try {
    return process.kill(pid, 0)
  } catch (e) {
    return e.code === 'EPERM' // the process exists but belongs to another user
  }
}

function removePreviewDir(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })
  } catch (e) {
    console.error(`runthere: WARNING: the temporary folder of the dry run could not be deleted and may contain secret files; delete it by hand: ${dir} (${e.message})`)
  }
}

/**
 * Folders of dry runs that were killed. If the owner (the process in the name) is dead, age does not matter: the folder may contain
 * secret files. A folder whose owner
 * seems alive or is not known waits STALE_SEND_HOURS hours: no dry run takes that long, so by then the ID belongs to another
 * process.
 */
function cleanStalePreviews(dir = os.tmpdir(), now = Date.now()) {
  const limit = now - STALE_SEND_HOURS * SECONDS_PER_HOUR * MS_PER_S
  try {
    for (const name of fs.readdirSync(dir)) {
      const m = PREVIEW_DIR_RE.exec(name)
      const stat = m && fs.lstatSync(path.join(dir, name), { throwIfNoEntry: false })
      if (!stat?.isDirectory()) continue
      if ((m[1] && !isRunning(Number(m[1]))) || stat.mtimeMs < limit) removePreviewDir(path.join(dir, name))
    }
  } catch (e) {
    console.error(`runthere: old dry-run folders could not be removed (${e.message}); the run is not affected`)
  }
}

/**
 * Bundle of the snapshot: the temporary ref of this send exists only while the bundle is written (another send with the same name
 * cannot change it).
 */
function bundleSnapshot(cwd, file, ref, sha, known, env = {}) {
  git(['update-ref', ref, sha], { cwd, env })
  try {
    return createBundle(cwd, file, ref, known, env)
  } finally {
    git(['update-ref', '-d', ref], { cwd, env })
  }
}

/**
 * Preparation of a send: asks what the remote machine has and writes the missing commits to a bundle; sends nothing. Both the real
 * send (sendSnapshot) and the dry run
 * (previewSend) go through here: the package counted by the dry run is the package that would be sent.
 * io: { known, onClock, env (repository the ref is written to), dir (folder of the bundle) }. → known null: no main copy on the
 * remote machine; localBundle null: nothing to send
 */
function prepareSend(cwd, folder, name, sha, url, io) {
  const sendId = runId(new Date(), crypto.randomBytes(SEND_ID_RANDOM_BYTES).toString('hex'))
  const bundleRef = `${SEND_REF_PREFIX}${sendId}`
  let fetch = 'off'
  const known = (io.known || knownRemoteCommits)(cwd, folder, url, (f) => {
    fetch = f
  }, io.onClock)
  const bundleFile = `runthere-${folder}-${name}-${sendId}.bundle`
  const target = path.join(io.dir || os.tmpdir(), bundleFile)
  const localBundle = known?.includes(sha) ? null : bundleSnapshot(cwd, target, bundleRef, sha, known || [], io.env)
  return { known, pulled: fetch === 'ok', bundleRef, bundleFile, localBundle, bytes: localBundle ? fs.statSync(localBundle).size : 0 }
}

/** Largest files in the package (uncompressed). known: excluded commits. */
function largestFiles(cwd, sha, known, env = {}) {
  const objects = git(['rev-list', '--objects', '--stdin'], { cwd, env, input: revInput(sha, known) })
  if (!objects) return []
  return git(['cat-file', '--batch-check=%(objecttype) %(objectsize) %(rest)'], { cwd, env, input: `${objects}\n` }).split(/\r?\n/)
    .map((line) => /^blob (\d+) (.+)$/.exec(line)).filter(Boolean)
    .map(([, size, file]) => ({ path: file, bytes: Number(size) })).sort((a, b) => b.bytes - a.bytes).slice(0, LARGEST_FILES)
}
const revInput = (sha, known) => [sha, ...known.map((c) => `^${c}`), ''].join('\n')

/**
 * Size thresholds (package, compressed): → { stop, text } or null. The first setup carries the full history and is never stopped,
 * otherwise a project could not be set up at all.
 */
function sizeNotice(bytes, { sendWarnMb: warnMb, sendLimitMb: stopMb }, isFirst) {
  const over = (mb) => mb > 0 && bytes > mb * BYTES_PER_MB
  if (over(stopMb) && !isFirst) return { stop: true, text: `package ${formatSize(bytes)}, limit ${stopMb} MB (runthere.json → "runthere.sendLimitMb")` }
  if (over(warnMb)) return { stop: false, text: `large transfer: ${formatSize(bytes)}, threshold ${warnMb} MB (runthere.json → "runthere.sendWarnMb")` }
  return null
}
const largestText = (files) => files.map((f) => `${shownPath(f.path)} (${formatSize(f.bytes)})`).join(', ')

/**
 * Sends the snapshot as a bundle. → { bundleFile (null if already on the remote machine), bundleRef (ref in the bundle), transfer };
 * transfer goes to the log:
 * first-setup | github | github+bundle | bundle | present. Ref and bundle names belong to one send: two runs sent from the same
 * folder at the same time
 * have the same name and must not overwrite each other's ref or file. The secret file check runs here, before the first connection.
 * io: { allow (allow patterns), limits (settings), onClock; known, copy: for testing }; default: real ssh/scp, nothing allowed.
 */
function sendSnapshot(cwd, folder, name, sha, url, io = {}) {
  assertNoSecrets(cwd, sha, io.allow || [])
  const { known, pulled, bundleRef, bundleFile, localBundle, bytes } = prepareSend(cwd, folder, name, sha, url, io)
  const committed = committedSecretFiles(cwd, sha, known || [], io.allow || [])
  if (committed.length) console.error(`runthere: ${committedNotice(committed)}`)
  if (known === null) console.log(`runthere: ${folder} is not on the remote machine yet, first setup: sending the full history, then installing packages`)
  if (!localBundle) {
    console.log(`runthere: ${sha.slice(0, 8)} is already on the remote machine, nothing to transfer`)
    return { bundleFile: null, bundleRef, transfer: pulled ? 'github' : 'present' }
  }
  const notice = sizeNotice(bytes, io.limits || DEFAULT_CONFIG, known === null)
  if (notice) {
    const text = `${notice.text}. Largest files: ${largestText(largestFiles(cwd, sha, known || []))}. If some of them do not have to be sent, add them to .gitignore; details: --dry-run`
    if (notice.stop) {
      fs.rmSync(localBundle, { force: true })
      fail(`TRANSFER BLOCKED: ${text}. Nothing was sent, the command did not run`)
    }
    console.error(`runthere: WARNING: ${text}`)
  }
  console.log(`runthere: sending ${sha.slice(0, 8)} (${formatSize(bytes)})`)
  const copied = (io.copy || copyToRemote)(localBundle, bundleFile)
  fs.rmSync(localBundle, { force: true })
  if (!copied) fail('transfer failed (scp)')
  let transfer = pulled ? 'github+bundle' : 'bundle'
  if (known === null) transfer = 'first-setup'
  return { bundleFile, bundleRef, transfer }
}

// ---------- Dry run of a send (--dry-run) ----------

/** git settings for a single command → environment variables; those the user passes the same way are kept. */
function gitConfigEnv(settings) {
  const from = Number(process.env.GIT_CONFIG_COUNT) || 0
  const pairs = Object.entries(settings).flatMap(([key, value], i) => [[`GIT_CONFIG_KEY_${from + i}`, key], [`GIT_CONFIG_VALUE_${from + i}`, value]])
  return { GIT_CONFIG_COUNT: String(from + Object.keys(settings).length), ...Object.fromEntries(pairs) }
}

/**
 * Temporary git folder: new objects and the ref are written there, the repository's content does not change (git may refresh the
 * timestamp of an existing object). Old objects are read through alternates.
 * → { dir, objects: environment for commands that write objects (HEAD and index from the real repository), refs: environment for ref
 * and bundle commands }
 */
function openStore(cwd) {
  const gitPath = (name) => path.resolve(cwd, git(['rev-parse', '--git-path', name], { cwd }))
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), PREVIEW_DIR_PREFIX))
  fs.mkdirSync(path.join(dir, 'objects', 'info'), { recursive: true })
  fs.mkdirSync(path.join(dir, 'refs'))
  fs.writeFileSync(path.join(dir, 'HEAD'), 'ref: refs/heads/dry-run\n')
  fs.writeFileSync(path.join(dir, 'objects', 'info', 'alternates'), `${gitPath('objects').replace(/\\/g, '/')}\n`)
  if (fs.existsSync(gitPath('shallow'))) fs.copyFileSync(gitPath('shallow'), path.join(dir, 'shallow'))
  // Nothing goes into .git: no LFS objects, no hooks installed by LFS on first use, no split index parts
  const config = gitConfigEnv({ 'lfs.storage': path.join(dir, 'lfs'), 'core.hooksPath': path.join(dir, 'hooks'), 'core.splitIndex': 'false' })
  return { dir, objects: { GIT_OBJECT_DIRECTORY: path.join(dir, 'objects'), GIT_OPTIONAL_LOCKS: '0', ...config }, refs: { GIT_DIR: dir } }
}

/**
 * What would be sent: the steps of a real send (snapshotCommit → prepareSend) in a temporary store, without sending.
 * io.known: function that reads the commits of the remote machine (signature of knownRemoteCommits).
 */
function previewSend(from, folder, name, url, io) {
  const cwd = repoRootOf(from)
  const store = openStore(cwd)
  try {
    const sha = snapshotCommit(cwd, store.objects)
    const { known, bytes } = prepareSend(cwd, folder, name, sha, url, { known: io.known, env: store.refs, dir: store.dir })
    const changes = snapshotChanges(cwd, sha, store.objects)
    const sizes = changes.length === 0 ? [] : git(['cat-file', '--batch-check=%(objectsize)'], { cwd, env: store.objects, input: changes.map((c) => `${c.blob}\n`).join('') }).split(/\r?\n/)
    const missing = git(['rev-list', '--stdin'], { cwd, env: store.objects, input: revInput(sha, known || []) }).split(/\r?\n/).filter(Boolean)
    const subjects = missing.length === 0 ? '' : git(['log', '--no-walk=unsorted', '--format=%h %s', ...missing.slice(0, PREVIEW_COMMITS)], { cwd, env: store.objects })
    return {
      sha, bytes, isFirst: known === null,
      changes: changes.map((c, i) => ({ ...c, bytes: Number(sizes[i]) || 0 })),
      commits: { count: missing.length, subjects: subjects.split(/\r?\n/).filter(Boolean) },
      largest: largestFiles(cwd, sha, known || [], store.objects),
      committed: committedSecretFiles(cwd, sha, known || [], io.allow || [], store.objects),
    }
  } finally {
    removePreviewDir(store.dir)
  }
}

/**
 * Outer process of --dry-run: a child process does the work and writes all temporary files into a folder that is deleted here. The
 * git and ssh calls are synchronous; in a single
 * process neither finally nor a signal handler would run when interrupted, and a store with secret files could stay in %TEMP%. →
 * exit code
 */
function runPreview() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `${PREVIEW_DIR_PREFIX}${process.pid}-`))
  process.on('exit', () => removePreviewDir(dir))
  return new Promise((resolve) => {
    let interrupted = false
    const child = spawn(process.execPath, [__filename, ...process.argv.slice(2)], {
      stdio: 'inherit', env: { ...process.env, TEMP: dir, TMP: dir, TMPDIR: dir, [PREVIEW_WORKER_ENV]: '1' },
    })
    for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK']) {
      process.on(signal, () => {
        interrupted = true
        child.kill()
      })
    }
    child.on('error', (e) => fail(`dry run could not be started: ${e.message}`))
    // Ctrl+C also reaches the child process, which may have ended before the handler here runs
    child.on('close', (code, signal) => resolve(interrupted || signal || code === CONTROL_C_STATUS ? CANCEL_EXIT_CODE : code))
  })
}

/**
 * Reads the state of the remote machine without writing. seen.state: present | missing | foreign | no-connection | unreadable; for
 * the last three the size is computed as if pushed commits were there.
 */
function remoteReader() {
  const seen = { state: 'present', error: '' }
  const read = (cwd, folder, url) => {
    const res = askRemote(buildKnownRefsScript(folder, url, ORIGIN_CHECK_LIMIT_S, { readOnly: true }))
    const parsed = parseKnownRefs(res.stdout)
    if (res.status === SSH_CONNECT_FAILED) seen.state = NO_CONNECTION_STATE
    else if (res.status !== 0) Object.assign(seen, { state: 'unreadable', error: `ssh exit ${res.status}; run --check to see why` })
    else if (parsed.foreign) seen.state = 'foreign'
    else if (parsed.noBase) seen.state = 'missing'
    if (parsed.fetch === 'fail') seen.error = parsed.fetchError
    if (seen.state === 'missing') return null
    return localCommits(cwd, seen.state === 'present' ? parsed.candidates : git(['for-each-ref', '--format=%(objectname)', 'refs/remotes/origin'], { cwd }).split(/\r?\n/).filter(Boolean))
  }
  return { seen, read }
}

/** Dry run → text for the screen. */
function formatPreview(plan, { folder, seen, allow, limits }) {
  const isKnown = seen.state === 'present' || seen.state === 'missing'
  const guessNote = "it is not known which commits the remote machine has; those on origin were assumed to be there"
  const guess = "Size and commits were computed as if pushed commits (those on origin) were already there."
  const remote = {
    present: `main copy present on the remote machine (${folder})${seen.error ? `; origin could not be queried (${seen.error}), every missing commit is sent from here` : ''}`,
    missing: `${folder} is not on the remote machine: first setup, the full history is sent`,
    foreign: `%USERPROFILE%\\${folder} on the remote machine is not empty and does not belong to this tool: A REAL TRANSFER WOULD BE BLOCKED (set another name with runthere.remoteFolder). ${guess}`,
    [NO_CONNECTION_STATE]: `remote machine not reachable (ssh ${hostName()}); its state is not known. ${guess}`,
    unreadable: `state of the remote machine could not be read (${seen.error}). ${guess}`,
  }
  const count = (kind) => plan.changes.filter((c) => c.kind === kind).length
  const order = ['changed', 'new', 'deleted']
  const files = order.flatMap((kind) => plan.changes.filter((c) => c.kind === kind))
    .map((c) => `  ${c.kind.padEnd(8)} ${shownPath(c.path)}${c.kind === 'deleted' || c.isLink ? '' : ` (${formatSize(c.bytes)})`}`)
  const blocked = newSecretFiles(plan.changes, allow)
  const permitted = newSecretFiles(plan.changes, []).length - blocked.length
  const notice = sizeNotice(plan.bytes, limits, plan.isFirst)
  return [
    'runthere dry run: nothing was sent, no file was changed, no command was run.',
    `Remote side: ${remote[seen.state]}`,
    `State: ${plan.sha.slice(0, 8)}`,
    `Uncommitted: ${order.map((kind) => `${count(kind)} ${kind}`).join(', ')}`,
    ...shortList(files, PREVIEW_FILES, 'files'),
    plan.commits.count === 0 ? "Commits: all present on the remote machine, nothing to transfer" : `Commits: ${plan.commits.count} to be sent`,
    ...plan.commits.subjects.map((s) => `  ${s}`),
    ...(plan.commits.count > PREVIEW_COMMITS ? [`  ... and ${plan.commits.count - PREVIEW_COMMITS} more commits`] : []),
    ...(plan.bytes ? [`Package to be sent: ${formatSize(plan.bytes)} (compressed)`] : []),
    ...(plan.largest.length ? ['Largest files (uncompressed):', ...plan.largest.map((f) => `  ${shownPath(f.path)} (${formatSize(f.bytes)})`)] : []),
    ...(notice ? [`${notice.stop ? 'TRANSFER WOULD BE BLOCKED' : 'WARNING'}: ${notice.text}`] : []),
    blocked.length ? `Secret file check: TRANSFER WOULD BE BLOCKED, ${blocked.length} file(s):\n${secretAdvice(blocked)}` : `Secret file check: nothing blocked among the new uncommitted files${permitted ? ` (${permitted} file(s) allowed)` : ''}${plan.committed.length ? '' : "; no secret-looking names in the commits to be sent either"}. Only names are checked`,
    ...(plan.committed.length ? [committedNotice(plan.committed)] : []),
    ...(isKnown ? [] : [`For the secret-looking names in the commits: ${guessNote}`]),
  ].join('\n')
}

function originUrl(cwd) {
  try {
    return git(['remote', 'get-url', 'origin'], { cwd })
  } catch {
    return ''
  }
}

function projectFolder(cwd, config) {
  if (config.remoteFolder) return config.remoteFolder
  return repoNameFromRemote(originUrl(cwd)) || sanitizeName(path.basename(git(['rev-parse', '--show-toplevel'], { cwd })))
}

// ---------- Setup check (--doctor) ----------
// Writes on neither computer: no script is uploaded (it goes through stdin), no slot lock and no log is opened, the address cache
// and known_hosts do not change. A check that could not run does not count as passed.

/**
 * IDs of the checks, in output order. They are fixed: a script that reads the output relies on them; every run prints each of them
 * exactly once.
 */
const AUDIT_IDS = Object.freeze(['local.node', 'local.git', 'local.ssh', 'local.repo', 'config.fields', 'ssh.alias', 'ssh.connect', 'remote.shell', 'remote.powershell',
  'remote.git', 'remote.node', 'remote.bash', 'remote.disk', 'remote.clock', 'remote.base', 'remote.origin', 'remote.write'])
const AUDIT_MARK = 'AUDIT'
/** Last line of the remote script: if it did not arrive, the answer is incomplete. */
const AUDIT_END = 'end'
/**
 * The whole setup check (address search included) ends within this time; the remote network request leaves time for the answer to
 * return.
 */
const AUDIT_LIMIT_S = 55
const AUDIT_ANSWER_RESERVE_S = 10
const AUDIT_STEP_LIMIT_S = 5
const AUDIT_TEXT_MAX = 400
const MIN_NODE_MAJOR = 18
const MAX_CLOCK_SKEW_S = 120
const BYTES_PER_GB = 1024 * BYTES_PER_MB
const SETUP_DOC = 'README.md'

/** @typedef {{ level: 'OK' | 'WARNING' | 'ERROR' | 'SKIPPED', text: string, advice?: string, noConnection?: boolean }} Finding */
/** @typedef {Record<string, Finding>} Findings */
/** @type {(text: string) => Finding} */
const auditOk = (text) => ({ level: 'OK', text })
/** @type {(text: string) => Finding} */
const auditSkip = (text) => ({ level: 'SKIPPED', text })
/** @type {(text: string, advice: string) => Finding} */
const auditWarn = (text, advice) => ({ level: 'WARNING', text, advice })
/** @type {(text: string, advice: string) => Finding} */
const auditError = (text, advice) => ({ level: 'ERROR', text, advice })

/**
 * Findings → text for the screen. An ID without a result is printed too (SKIPPED). literals: plain values to mask.
 * @param {Findings} findings
 * @param {string[]} [literals]
 */
function formatAudit(findings, literals = []) {
  const clean = (text) => plainText(maskSecrets(text, literals), AUDIT_TEXT_MAX)
  const rows = AUDIT_IDS.map((id) => ({ id, ...(findings[id] || auditSkip('no result arrived')) }))
  const count = (level) => rows.filter((row) => row.level === level).length
  return [
    ...rows.flatMap(({ id, level, text, advice }) => [`${level} ${id} ${clean(text)}`, ...(advice ? [`  what to do: ${clean(advice)}`] : [])]),
    `summary: ${count('OK')} ok, ${count('WARNING')} warning(s), ${count('ERROR')} error(s), ${count('SKIPPED')} skipped`,
  ].join('\n')
}

/**
 * 255: could not connect; 125: at least one ERROR, or a check without any result; 0: everything else (there may be warnings).
 * @param {Findings} findings
 */
function auditExitCode(findings) {
  if (findings['ssh.connect']?.noConnection) return SSH_CONNECT_FAILED
  return AUDIT_IDS.some((id) => !findings[id] || findings[id].level === 'ERROR') ? INFRA_EXIT_CODE : 0
}

/**
 * Remote query (ASCII, only reads). It writes the reason of an error to stdout itself (stderr is not read); the network request
 * comes last: if it is cut off, the other answers have already arrived.
 * Native programs run through cmd: PowerShell's own lookup (Get-Command) may write to the module cache.
 * @param {string | null} folder folder of the main copy; null: not asked
 * @param {string | null} url https address of origin; null: not asked
 * @param {number} [originSeconds]
 */
function buildAuditScript(folder, url, originSeconds = ORIGIN_CHECK_LIMIT_S) {
  const clock = `try { [Console]::Out.WriteLine('${CLOCK_MARK} ' + [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()) } catch { $null = $_ }`
  return [
    clock,
    `function Write-Finding([string]$id, [string]$value) { [Console]::Out.WriteLine('${AUDIT_MARK} ' + $id + ' ' + ($value -creplace '[^\\x20-\\x7E]', '?')); [Console]::Out.Flush() }`,
    'function Invoke-Check([string]$id, [scriptblock]$check) { try { Write-Finding $id "$(& $check)" } catch { Write-Finding $id "! $($_.Exception.Message)" } }',
    BASE_STATE_PS,
    LIMITED_GIT_PS,
    "Invoke-Check 'remote.powershell' {",
    // Runs use Windows PowerShell; the login shell may be a newer PowerShell
    '  if ($PSVersionTable.PSVersion.Major -le 5) { "$($PSVersionTable.PSVersion)" } else { cmd /d /c \'powershell -NoProfile -NonInteractive -Command $PSVersionTable.PSVersion.ToString() 2>nul\' }',
    '}',
    "$git = \"$(cmd /d /c 'git --version 2>nul')\"",
    "Write-Finding 'remote.git' $git",
    "Invoke-Check 'remote.node' { cmd /d /c 'node --version 2>nul' }",
    "Invoke-Check 'remote.bash' { cmd /d /c 'where bash 2>nul' | Select-Object -First 1 }",
    "Invoke-Check 'remote.disk' { (New-Object IO.DriveInfo ([IO.Path]::GetPathRoot($env:USERPROFILE))).AvailableFreeSpace }",
    ...(folder ? [`if ($git) { Invoke-Check 'remote.base' { Get-BaseState (Join-Path $env:USERPROFILE ${psLiteral(folder)}) } }`] : []),
    ...(url ? [
      'if ($git) { Invoke-Check \'remote.origin\' {',
      `  ${FETCH_ENV_PS}`,
      // The ssh of the remote git must not write to known_hosts either; a transport other than ssh is left alone
      "  $ssh = if ($env:GIT_SSH_COMMAND) { $env:GIT_SSH_COMMAND } elseif ($env:GIT_SSH) { '' } else { \"$(cmd /d /c 'git config core.sshCommand 2>nul')\" }",
      "  if ((-not $ssh) -and (-not $env:GIT_SSH)) { $ssh = 'ssh' }",
      `  if ($ssh -match '(^|[\\\\/"])ssh(\\.exe)?"?(\\s|$)') { $env:GIT_SSH_COMMAND = "$ssh ${READ_ONLY_KEY_OPTIONS.join(' ')}" }`,
      `  $heads = Invoke-LimitedGit '${FETCH_GIT_OPTS} ls-remote --heads "${url}"' ${originSeconds}`,
      "  if ($heads.Ok) { 'ok' } else { 'fail ' + $heads.Text }",
      '} }',
    ] : []),
    clock,
    `Write-Finding '${AUDIT_END}' ''`,
    'exit 0',
  // Comment lines are not sent: those in the shared parts may not be ASCII
  ].join('\n').split('\n').filter((line) => !line.trim().startsWith('#')).join('\n')
}

/**
 * Clock difference of the remote machine (s; + means ahead): the travel time of question and answer is removed by taking the middle
 * of both ends. The duration of the remote checks (network request) does not increase the difference: the remote clock is read both
 * at the start and at the end.
 */
const clockSkewSeconds = ({ sentMs, receivedMs, remoteStartMs, remoteEndMs }) => Math.round(((remoteStartMs - sentMs) + (remoteEndMs - receivedMs)) / 2 / 1000)

/** @returns {Finding} */
function clockFinding(skew) {
  if (Math.abs(skew) <= MAX_CLOCK_SKEW_S) return auditOk(`difference ${Math.abs(skew)} s`)
  return auditWarn(`clock difference ${Math.abs(skew)} s (the remote clock is ${skew > 0 ? 'ahead' : 'behind'})`, 'synchronize the clock on both computers (Windows: Settings → Time & language → Sync now)')
}

/** A running sshd keeps the old PATH: a program installed later is not visible in a new ssh session either. */
const RESTART_ADVICE = "After installing, when no run is active, run there in PowerShell as administrator: Restart-Service sshd"

/**
 * Value of the remote answer → finding. If the value is empty, the program is missing.
 * @type {Record<string, (value: string) => Finding>}
 */
const REMOTE_JUDGES = {
  'remote.powershell': (v) => {
    const [major, minor] = v.split('.').map(Number)
    const isFit = major > 5 || (major === 5 && minor >= 1)
    return isFit ? auditOk(v) : auditError(`Windows PowerShell 5.1 required (found: ${v || 'none'})`, 'install Windows Management Framework 5.1 on the remote machine')
  },
  'remote.git': (v) => (v ? auditOk(v) : auditError('git not found', `install git on the remote machine. ${RESTART_ADVICE}`)),
  'remote.node': (v) => (v ? auditOk(v) : auditWarn('node not found; package installation and Node commands will not run', `install Node on the remote machine, or leave the install list in the settings empty if the project does not need Node. ${RESTART_ADVICE}`)),
  'remote.bash': (v) => auditOk(v ? 'found (the tool does not use bash)' : 'not found (the tool does not use bash)'),
  'remote.disk': (v) => {
    const gb = Number(v) / BYTES_PER_GB
    if (!/^\d+$/.test(v)) return auditError(`free disk space could not be read (${v})`, 'check the disk of the remote machine by hand')
    return gb < LOW_DISK_GB ? auditWarn(`${Math.floor(gb)} GB free (< ${LOW_DISK_GB} GB)`, `check the work copies and the Windows search index (${SETUP_DOC}, "Troubleshooting")`) : auditOk(`${Math.floor(gb)} GB free`)
  },
  'remote.base': (v) => {
    if (v === 'ours') return auditOk('main copy present')
    if (v === 'missing') return auditOk('no main copy yet, the first run creates it')
    return auditError('a folder with the same name is not empty and does not belong to this tool; runs cannot be sent (left alone)', 'set another name in the settings: runthere.json → "runthere": { "remoteFolder": "<name>" }')
  },
  'remote.origin': (v) => (v === 'ok' ? auditOk('the remote machine can reach the repository')
    : auditWarn(`the remote machine cannot reach the repository; everything is sent as a bundle (${v.replace(/^fail ?/, '') || 'no reason reported'})`, `add a read-only key for the repository on the remote machine (${SETUP_DOC}, "Private repositories")`)),
}

/** Remote checks that are not asked because of the settings or the repository. @returns {Findings} */
function unaskedFindings({ inRepo, folder, url, fetchOrigin }) {
  /** @type {Findings} */
  const out = { 'remote.write': auditSkip('cannot be tested without writing') }
  if (!folder) out['remote.base'] = auditSkip(inRepo ? 'settings not valid, folder name unknown' : 'no git repository that can be opened')
  if (!inRepo) out['remote.origin'] = auditSkip('no git repository that can be opened')
  else if (!fetchOrigin) out['remote.origin'] = auditSkip('off in the settings (fetchOrigin); everything is sent as a bundle')
  else if (!url) out['remote.origin'] = auditWarn('no origin address, or not in a form that can be fetched over https; everything is sent as a bundle', 'check the output of git remote get-url origin')
  return out
}

/**
 * Remote answer → findings. An answer without its last line is incomplete: missing checks are SKIPPED, the connection is an ERROR.
 * @param {string} stdout
 * @param {{ sentMs: number, receivedMs: number, timedOut?: boolean, project: { inRepo: boolean, folder: string | null, url: string |
 * null, fetchOrigin: boolean } }} context
 * @returns {Findings}
 */
function readAuditAnswer(stdout, { sentMs, receivedMs, timedOut = false, project }) {
  const text = String(stdout || '')
  const values = new Map([...text.matchAll(new RegExp(`^${AUDIT_MARK} (\\S+) ?(.*?)\\r?$`, 'gm'))].map((m) => [m[1], m[2].trim()]))
  const isComplete = values.has(AUDIT_END)
  const missing = () => (isComplete ? auditError('this check is missing in the remote answer', 'run the setup check again') : auditSkip('the remote answer is incomplete'))
  /** @type {Findings} */
  const out = {}
  for (const [id, judge] of Object.entries(REMOTE_JUDGES)) {
    const value = values.get(id)
    if (value === undefined) out[id] = missing()
    else out[id] = value.startsWith('! ') ? auditError(`check could not run: ${value.slice(2)}`, 'fix the cause on the remote machine and run the setup check again') : judge(value)
  }
  const remoteStartMs = parseRemoteClock(text)
  const remoteEndMs = isComplete ? parseRemoteClock(text.slice(text.lastIndexOf(`${CLOCK_MARK} `))) : null
  out['remote.clock'] = remoteStartMs === null || remoteEndMs === null ? missing() : clockFinding(clockSkewSeconds({ sentMs, receivedMs, remoteStartMs, remoteEndMs }))
  if (isComplete && values.get('remote.git') === '') {
    for (const id of ['remote.base', 'remote.origin']) out[id] = auditSkip('no git on the remote machine')
  }
  Object.assign(out, unaskedFindings(project))
  if (!isComplete) out['ssh.connect'] = auditError(`the remote answer is incomplete (${timedOut ? 'timed out' : 'connection lost or query cut off'})`, 'run the setup check again; if this repeats, check the load of the remote machine and the network')
  return out
}

/** Answer to the login shell question (SHELL_PROBE) → 'powershell' | 'cmd' | '' (not recognized). */
function loginShell(stdout) {
  const [, osName, psHome] = /SHELL:([^:\r\n]*):([^\r\n]*)/.exec(String(stdout || '')) || []
  if (osName === undefined) return ''
  if (osName !== '%OS%') return 'cmd'
  return psHome.trim() ? 'powershell' : ''
}

/** Short local program: → { ok, text: first line (ssh writes its version to stderr), stdout } */
function runBrief(program, args) {
  const res = spawnSync(program, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: AUDIT_STEP_LIMIT_S * MS_PER_S, windowsHide: true })
  return { ok: !res.error && res.status === 0, text: `${res.stdout || ''}${res.stderr || ''}`.trim().split(/\r?\n/)[0], stdout: String(res.stdout || '') }
}

/** @returns {Finding} */
const nodeFinding = (version) => (Number.parseInt(version, 10) >= MIN_NODE_MAJOR ? auditOk(`v${version}`) : auditError(`v${version}; at least ${MIN_NODE_MAJOR} required`, `install Node ${MIN_NODE_MAJOR} or newer`))

/** The chosen ssh alias and where it comes from. @returns {Finding} */
function aliasFinding(host, hasSsh) {
  const chosenBy = process.env[HOST_ENV] ? `environment variable ${HOST_ENV}` : 'default'
  const name = host.slice(host.lastIndexOf('@') + 1).toLowerCase()
  if (sshAliasDefined(readTextFile(SSH_CONFIG), name)) return auditOk(`${host} (${chosenBy}; defined in ~/.ssh/config)`)
  // Defined through Include: ssh itself reports another HostName
  const resolved = hasSsh ? parseSshHostname(runBrief('ssh', ['-G', host]).stdout) : ''
  if (resolved && resolved !== name) return auditOk(`${host} (${chosenBy}; defined in the ssh settings)`)
  if (name.includes('.') || name.includes(':')) return auditOk(`${host} (${chosenBy}; direct address)`)
  return auditWarn(`${host} (${chosenBy}) is not defined in ~/.ssh/config`, `connect this computer: --setup <account>@<address>; or give an existing name with ${HOST_ENV} (${SETUP_DOC})`)
}

/**
 * The repository could not be opened -> a finding. Only "this is not a repository" is a warning; from a repository that git refuses
 * or cannot open, no run can be sent either.
 * Git's own message is not printed: it carries the full user path.
 * @param {string} stderr message of git (LC_ALL=C)
 * @returns {Finding}
 */
function repoFinding(stderr) {
  // Without "(or any" there is a .git, but the place it points to is broken (e.g. a deleted worktree)
  if (/not a git repository \(or any/i.test(stderr)) return auditWarn('not inside a git repository', 'run the command inside the repository for the project checks')
  if (/dubious ownership/i.test(stderr)) {
    return auditError('git refuses the repository: the folder is owned by another user; no run can be sent', "fix the owner of the folder; if you trust the folder, add it to the git setting safe.directory (\"git status\" in the repository prints the exact command)")
  }
  return auditError('git could not open the repository; no run can be sent', '"git status" in the repository prints the reason')
}

/**
 * Repository and settings: → { findings, literals, project }. If the settings are broken, the folder name and the origin choice are
 * still used when they are valid themselves.
 * Messages do not contain values from the settings: the text of a JSON error may carry a part of the file, so it is not printed.
 */
function auditProject(cwd) {
  /** @type {Findings} */
  const findings = {}
  const project = { inRepo: false, folder: /** @type {string | null} */ (null), url: /** @type {string | null} */ (null), fetchOrigin: true }
  const done = (section) => ({ findings, project, literals: Object.values(section?.env || {}).filter((v) => typeof v === 'string' && v.length >= MASK_MIN_LITERAL) })
  let root
  try {
    root = git(['rev-parse', '--show-toplevel'], { cwd, env: { LC_ALL: 'C' } })
  } catch (e) {
    findings['local.repo'] = repoFinding(String(e?.stderr || ''))
    findings['config.fields'] = auditSkip('no git repository that can be opened')
    return done(null)
  }
  project.inRepo = true
  findings['local.repo'] = auditOk('inside a git repository')
  let section
  try {
    section = findConfigSection(root).section
  } catch {
    findings['config.fields'] = auditError(`${CONFIG_FILE.replace(/\\/g, '/')} could not be read or is not valid JSON`, 'fix the syntax of the file; no run is sent in this state')
    project.url = originFetchUrl(originUrl(cwd))
    return done(null)
  }
  let config = null
  try {
    config = normalizeConfig(section)
    findings['config.fields'] = section === undefined ? auditWarn(`no "${CONFIG_KEY}" section, default settings are used`, `if needed, edit ${CONFIG_FILE.replace(/\\/g, '/')} and add a "${CONFIG_KEY}" section`) : auditOk('settings valid')
  } catch (e) {
    findings['config.fields'] = auditError(e.message, `${CONFIG_FILE.replace(/\\/g, '/')} → fix the "${CONFIG_KEY}" section; no run is sent in this state`)
    try {
      config = normalizeConfig(Object.fromEntries(['remoteFolder', 'fetchOrigin'].filter((key) => section?.[key] !== undefined).map((key) => [key, section[key]])))
    } catch { /* the folder name is not valid either: the main copy is not asked for */ }
  }
  if (config) Object.assign(project, { folder: projectFolder(cwd, config), fetchOrigin: config.fetchOrigin })
  project.url = project.fetchOrigin ? originFetchUrl(originUrl(cwd)) : null
  return done(section)
}

/** Line that ends the text of the remote script; if no data arrives for this long, the remote shell closes itself. */
const AUDIT_INPUT_END = '# AUDIT-TEXT-END'
const AUDIT_INPUT_LIMIT_S = 8
/**
 * Remote line that reads the script from stdin and runs it. Not the ReadToEnd of askRemote: now and then the input never reaches the
 * remote shell, and ReadToEnd left a process waiting on the remote machine without a limit. Here the wait is limited: if no input
 * arrives, the remote shell closes and the question is repeated once.
 */
const AUDIT_READER = '$in = [Console]::OpenStandardInput(); $b = New-Object byte[] 65536; $s = [string]::Empty; '
  + `while (-not $s.Contains('${AUDIT_INPUT_END}')) { $r = $in.ReadAsync($b, 0, $b.Length); if ((-not $r.Wait(${AUDIT_INPUT_LIMIT_S * 1000})) -or ($r.Result -eq 0)) { [Environment]::Exit(${INFRA_EXIT_CODE}) }; `
  + '$s += [Text.Encoding]::ASCII.GetString($b, 0, $r.Result) }; & ([scriptblock]::Create($s))'

/** Connection and remote checks: first the login shell (without a script), then a single question. @returns {Findings} */
function auditRemote(project, deadline) {
  const secondsLeft = () => Math.max(1, Math.floor((deadline - Date.now()) / MS_PER_S))
  const host = hostName()
  /** @type {(reason: string) => Findings} */
  const skipRemote = (reason) => Object.fromEntries(AUDIT_IDS.filter((id) => id.startsWith('remote.')).map((id) => [id, id === 'remote.write' ? auditSkip('cannot be tested without writing') : auditSkip(reason)]))
  const options = sshOptions()
  const limit = Math.min(SHELL_PROBE_LIMIT_S, secondsLeft())
  const probe = spawnSync('ssh', [...options, host, SHELL_PROBE], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: limit * MS_PER_S, windowsHide: true })
  const shell = loginShell(probe.stdout)
  const byHand = `try it by hand: ssh ${host} (it must connect without a password or a question; at the first connection confirm the host key yourself). First setup or a changed address: --setup <account>@<address> (${SETUP_DOC})`
  if (probe.error) {
    const isSlow = /** @type {NodeJS.ErrnoException} */ (probe.error).code === 'ETIMEDOUT'
    return { ...skipRemote('no connection'), 'ssh.connect': auditError(isSlow ? `timed out: no answer within ${limit} s` : 'ssh could not be started', byHand) }
  }
  if (!shell && probe.status === SSH_CONNECT_FAILED) {
    return { ...skipRemote('no connection'), 'ssh.connect': { ...auditError('could not connect: machine off, no network, key not accepted or host key unknown', byHand), noConnection: true } }
  }
  const connected = auditOk('connected without a prompt')
  if (shell !== 'powershell') {
    return { ...skipRemote('the login shell is not PowerShell'), 'ssh.connect': connected,
      'remote.shell': auditError(`the login shell is not PowerShell (${shell || 'not recognized'})`, `set the OpenSSH DefaultShell value to powershell.exe on the remote machine (${SETUP_DOC})`) }
  }
  const ask = () => {
    const originSeconds = Math.min(ORIGIN_CHECK_LIMIT_S, Math.max(1, secondsLeft() - AUDIT_ANSWER_RESERVE_S))
    const sentMs = Date.now()
    // stderr is not read: see askRemote for the reason
    const res = spawnSync('ssh', [...options, host, AUDIT_READER], {
      encoding: 'utf8', input: `${buildAuditScript(project.folder, project.url, originSeconds)}\n${AUDIT_INPUT_END}\n`, stdio: ['pipe', 'pipe', 'ignore'],
      timeout: secondsLeft() * MS_PER_S, windowsHide: true,
    })
    return { res, sentMs, receivedMs: Date.now() }
  }
  let answer = ask()
  // The remote shell closed before it received the input: no check has run
  if (answer.res.status === INFRA_EXIT_CODE && !answer.res.stdout) answer = ask()
  const { res, sentMs, receivedMs } = answer
  const timedOut = /** @type {NodeJS.ErrnoException | undefined} */ (res.error)?.code === 'ETIMEDOUT'
  return { 'ssh.connect': connected, 'remote.shell': auditOk('PowerShell'), ...readAuditAnswer(res.stdout, { sentMs, receivedMs, timedOut, project }) }
}

/**
 * --doctor: also runs outside a repository. startMs: start of the time limit (--setup does not count the time it waits for a
 * person). → exit code
 */
function runAudit(cwd, startMs = processStartMs()) {
  const deadline = startMs + AUDIT_LIMIT_S * MS_PER_S
  readOnlyRun = true
  hostKeyOptions = READ_ONLY_KEY_OPTIONS
  const gitVersion = runBrief('git', ['--version'])
  const ssh = runBrief('ssh', ['-V'])
  /** @type {Findings} */
  const findings = {
    'local.node': nodeFinding(process.versions.node),
    'local.git': gitVersion.ok ? auditOk(gitVersion.text) : auditError('git not found or did not run', 'install git and check that it is in PATH'),
    'local.ssh': ssh.ok ? auditOk(ssh.text) : auditError('ssh client not found or did not run', 'install the OpenSSH client and check that it is in PATH'),
    'ssh.alias': aliasFinding(hostName(), ssh.ok),
  }
  const { findings: local, project, literals } = gitVersion.ok ? auditProject(cwd)
    : { findings: { 'local.repo': auditSkip('no git on this computer'), 'config.fields': auditSkip('no git on this computer') }, project: { inRepo: false, folder: null, url: null, fetchOrigin: true }, literals: [] }
  Object.assign(findings, local)
  if (ssh.ok) Object.assign(findings, auditRemote(project, deadline))
  else for (const id of AUDIT_IDS) findings[id] ??= auditSkip(id === 'remote.write' ? 'cannot be tested without writing' : 'no ssh client')
  console.log(formatAudit(findings, literals))
  return auditExitCode(findings)
}

// ---------- Connection setup (--setup) ----------
// The side of this computer: the key, placing the public key on the remote machine once, the ssh configuration. Only ssh asks for
// the password; the tool does not ask for it, read it or store it.
// The user's lines in ~/.ssh/config are not changed: a block is appended or the HostName value in the tool's own block is updated,
// and a backup is made before either.

const SSH_DIR = path.dirname(SSH_CONFIG)
const KEY_NAME = 'runthere_ed25519'
const KEY_FILE = path.join(SSH_DIR, KEY_NAME)
const SHOWN_KEY = `~/.ssh/${KEY_NAME}`
const SHOWN_CONFIG = '~/.ssh/config'
const CONNECT_LOCK_NAME = '.runthere-setup.lock'
/** Marker of the tool's own block: it stands directly above the `Host` line. */
const CONNECT_MARKER = '# runthere --setup'
const REMOTE_SETUP = 'setup-remote.ps1'
const REMOTE_SETUP_PATH = `${REMOTE_SETUP}`
const MAX_USER_LENGTH = 256
const MAX_ADDRESS_LENGTH = 253
const MAX_KEY_COMMENT = 64

/** A reason that stops the setup and is shown to the user as it is. @type {(message: string, exitCode?: number) => Error} */
const connectStop = (message, exitCode = INFRA_EXIT_CODE) => Object.assign(new Error(message), { exitCode })

/** Letters (of any language), digits, space, `. _ -` and `DOMAIN\account`. No "-" after a space: newer ssh versions reject that too. */
const TARGET_USER_RE = /^(?:[\p{L}\p{N}_][\p{L}\p{N}._-]*\\)?[\p{L}\p{N}_.](?:[\p{L}\p{N}._-]| (?=[\p{L}\p{N}._]))*$/u
const HOST_NAME_RE = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/

/**
 * `<account>@<address>` → { user, address }; any other form is an error. The values go to ssh as separate arguments and into the
 * configuration file as lines.
 */
function parseTarget(text) {
  const value = String(text).normalize('NFC')
  const at = value.lastIndexOf('@')
  const user = value.slice(0, Math.max(at, 0))
  const address = value.slice(at + 1)
  if (at < 1 || user.length > MAX_USER_LENGTH || !TARGET_USER_RE.test(user)) {
    throw new Error('the --setup target must have the form <account>@<address>; the account may contain only letters, digits, space, dot, _ and - (DOMAIN\\account is also accepted)')
  }
  const isNumeric = /^[\d.]+$/.test(address)
  const isIpv4 = IPV4_RE.test(address) && address.split('.').every((part) => Number(part) <= 255)
  if (address.length > MAX_ADDRESS_LENGTH || !HOST_NAME_RE.test(address) || (isNumeric && !isIpv4)) {
    throw new Error('in the --setup target the @ sign must be followed by the computer name or the IPv4 address')
  }
  return { user, address }
}

/**
 * The alias is written into the configuration file and becomes an argument of ssh: it cannot carry a pattern (*, ?), an account or a
 * space.
 */
function checkedAlias(alias) {
  if (HOST_NAME_RE.test(alias) && alias.length <= MAX_ADDRESS_LENGTH) return alias
  throw connectStop(`${HOST_ENV} is not a suitable alias for --setup; only letters, digits, dot, _ and - are allowed`, USAGE_EXIT_CODE)
}

const sameName = (a, b) => a.normalize('NFC').toLowerCase() === b.normalize('NFC').toLowerCase()
const isSameTarget = (a, b) => sameName(a.user, b.user) && sameName(a.address, b.address)

/** Output of `ssh -G` → the place the alias really points to (including Include and `Host *`). */
function parseResolved(text) {
  const all = (key) => [...String(text).matchAll(new RegExp(`^${key}[ \\t]+(.*?)\\r?$`, 'gim'))].map((m) => m[1].trim())
  const [user = '', address = '', port = '', jump = '', keyAlias = ''] = ['user', 'hostname', 'port', 'proxyjump', 'hostkeyalias'].map((key) => all(key)[0])
  return { user, address, port, jump, keyAlias, identityFiles: all('identityfile') }
}

/**
 * Current state of the alias: missing | same (also when no target was given) | address (same account, other address) | account
 * (other account).
 */
function aliasState(isDefined, resolved, target) {
  if (!isDefined) return 'missing'
  if (!target || isSameTarget(resolved, target)) return 'same'
  return sameName(resolved.user, target.user) ? 'address' : 'account'
}

/**
 * The block of the alias in the configuration file; lines are counted from 1. isOwn: the marker, a single name, HostName and its own
 * HostKeyAlias line are in place.
 */
function findAliasBlock(text, alias) {
  const lines = String(text).replace(/^(?:\uFEFF|\xEF\xBB\xBF)/, '').split('\n').map((line) => line.replace(/\r$/, ''))
  const start = lines.findIndex((line) => sshAliasDefined(line, alias.toLowerCase()))
  if (start === -1) return null
  const next = lines.findIndex((line, i) => i > start && /^\s*(?:Host|Match)[\s=]/i.test(line))
  const body = lines.slice(start + 1, next === -1 ? lines.length : next)
  const lineOf = (key) => {
    const i = body.findIndex((line) => new RegExp(`^\\s*${key}[\\s=]`, 'i').test(line))
    return i === -1 ? null : start + i + 2
  }
  const hostNameLine = lineOf('HostName')
  const isOwn = start > 0 && lines[start - 1].trim() === CONNECT_MARKER && lines[start].trim() === `Host ${alias}`
    && hostNameLine !== null && body.some((line) => line.trim() === `HostKeyAlias ${alias}`)
  return { line: start + 1, hostNameLine, userLine: lineOf('User'), isOwn }
}

/**
 * The block that goes to the end of the configuration file. The host key is stored under the alias name: the same machine is
 * recognized even if the address changes.
 */
function aliasBlock(alias, { user, address }) {
  return [
    CONNECT_MARKER,
    `Host ${alias}`,
    `  HostName ${address}`,
    `  User ${user.includes(' ') ? `"${user}"` : user}`,
    `  IdentityFile ${SHOWN_KEY}`,
    '  IdentitiesOnly yes',
    `  HostKeyAlias ${alias}`,
  ]
}

/**
 * Bytes to append to the existing configuration: with the line ending of the file; an open last line is closed first. @param {Buffer
 * | null} before
 */
function blockBytes(before, block) {
  const text = before ? before.toString('latin1') : ''
  const eol = /\r?\n/.exec(text)?.[0] || '\n'
  const lead = `${text && !text.endsWith('\n') ? eol : ''}${text ? eol : ''}`
  return Buffer.from(`${lead}${block.join(eol)}${eol}`, 'utf8')
}

/** Changes the HostName value in the tool's block; all other bytes stay as they are. @param {Buffer} before */
function replaceHostName(before, lineNumber, address) {
  const lines = before.toString('latin1').split('\n')
  lines[lineNumber - 1] = lines[lineNumber - 1].replace(/^(\s*HostName[\s=]+)\S+/i, (_, head) => `${head}${address}`)
  return Buffer.from(lines.join('\n'), 'latin1')
}

/**
 * Public key text → { base64, line }. Only a single line `ssh-ed25519 <base64> [comment]`; unusual characters in the comment become
 * "-".
 */
function parsePublicKey(text) {
  const [, base64, comment = ''] = /^ssh-ed25519[ \t]+([A-Za-z0-9+/]{68})(?:[ \t]+([^\x00-\x1F\x7F]*))?$/.exec(String(text).trim()) || []
  const head = '\0\0\0\x0bssh-ed25519\0\0\0 '
  if (!base64 || !Buffer.from(base64, 'base64').toString('latin1').startsWith(head)) return null
  const shown = comment.replace(/[^\w.@-]+/g, '-').slice(0, MAX_KEY_COMMENT)
  return { base64, line: `ssh-ed25519 ${base64}${shown ? ` ${shown}` : ''}` }
}

/**
 * The script that adds the key on the remote machine (Windows PowerShell 5.1, ASCII). Same rule as setup-remote.ps1: detecting an
 * administrator (sshd reads an administrator
 * account's key only from the shared file), permission first and the line after it, the prefixed line. Permissions change only in
 * the shared key file (owned by Administrators or
 * SYSTEM, only these two have access); an existing line is never changed. If the owner of a non-empty shared file is not an
 * administrator or an account that is not an administrator can write it, the
 * keys in it are not trusted: it is not touched. Answer on stdout: ADDED | ALREADY-PRESENT | PREFIXED (a prefix such as command= at
 * the start of the line) | UNTRUSTED <SID …> | ERROR <reason>.
 */
function buildKeyScript({ base64, line }) {
  return [
    "$ErrorActionPreference='Stop';$ProgressPreference='SilentlyContinue'",
    // -creplace: on a Windows with a Turkish locale a case-insensitive comparison would turn the letter I into "?" as well
    'function Say($m){[Console]::Out.WriteLine(($m -creplace \'[^\\x20-\\x7E]\',\'?\'))}',
    'try{',
    "$a=([Security.Principal.WindowsPrincipal]($m=[Security.Principal.WindowsIdentity]::GetCurrent())).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator) -or $(try{@(Get-LocalGroupMember -SID 'S-1-5-32-544' -ea Stop|%{\"$($_.SID)\"}) -contains $m.User.Value}catch{$false})",
    "$f=if($a){\"$env:ProgramData\\ssh\\administrators_authorized_keys\"}else{\"$env:USERPROFILE\\.ssh\\authorized_keys\"}",
    "if($a -and @(gi -LiteralPath $f,(Split-Path $f) -Force -ea 0|?{$_.Attributes -band 1024}).Count){throw 'authorized keys path is a link'}",
    '[void][IO.Directory]::CreateDirectory((Split-Path $f))',
    `function Find{[IO.File]::ReadAllLines($f)|?{$_ -notmatch '^\\s*#' -and $_ -cmatch '(^|\\s)ssh-ed25519\\s+${base64.replace(/\+/g, '\\+')}(\\s|$)'}|select -First 1}`,
    // Empty append: if the file appeared in the meantime its content is not cut off
    "if(-not(Test-Path -LiteralPath $f)){[IO.File]::AppendAllText($f,'')}",
    '$b=[IO.File]::ReadAllBytes($f)',
    "if($b -contains 0){throw 'authorized keys file is not plain text'}",
    // 1024: connection · 4096: inheritance off · 2032127: full control · 1342963718 (0x500C0006, same as setup-remote.ps1): write,
    // append, change permissions or owner, generic write or all
    "$s='S-1-5-32-544','S-1-5-18'",
    'function Cacls{icacls $f @args|Out-Null;if($LASTEXITCODE){throw "icacls exit $LASTEXITCODE"}}',
    'function Acl{$d=New-Object Security.AccessControl.RawSecurityDescriptor (Get-Acl -LiteralPath $f).Sddl;$e=$d.DiscretionaryAcl',
    '$x=@($e|%{$_.SecurityIdentifier.Value}|?{$_ -notin $s}|select -Unique);$o="$($d.Owner)" -in $s',
    "$g=@($e|?{$_.AceType -eq 'AccessAllowed' -and ($_.AccessMask -band 2032127) -eq 2032127}|%{$_.SecurityIdentifier.Value})",
    '$w=@("$($d.Owner)")+@($e|?{$_.AceType -like \'AccessAllowed*\' -and $_.AccessMask -band 1342963718}|%{$_.SecurityIdentifier.Value})',
    // With no permission list at all (NULL DACL) everyone has full access
    "if($null -eq $e){$w+='S-1-1-0'}",
    '@{Other=$x;Owned=$o;Writers=$w;Fit=$o -and -not $x.Count -and ($d.ControlFlags -band 4096) -and $g -contains $s[0] -and $g -contains $s[1]}}',
    'if($a){$t=$s+@("$($m.User)")+@(try{Get-LocalGroupMember -SID $s[0] -ea Stop|%{"$($_.SID)"}}catch{})', // test skip allowed: if membership cannot be read the list stays empty and an unknown account counts as a stranger (stricter)
    '$p=Acl;$u=@($p.Writers|?{$_ -notin $t}|select -Unique);if($u.Count -and $b.Length){Say "UNTRUSTED $u";exit 1}',
    'if(-not $p.Fit){',
    "if(-not $p.Owned){Cacls /setowner '*S-1-5-32-544'}",
    "Cacls /inheritance:r /grant '*S-1-5-32-544:F' /grant '*S-1-5-18:F'",
    '(Acl).Other|%{Cacls /remove "*$_"}',
    "if(-not(Acl).Fit){throw 'file permissions differ after writing'}}",
    // The content is read again right before writing: if an empty file a stranger could write was filled before the permissions were
    // locked, the key is not added
    '}$b=[IO.File]::ReadAllBytes($f)',
    "if($u.Count -and $b.Length){throw 'key file changed during setup, review its keys'}",
    "$r='ALREADY-PRESENT';$l=Find",
    "if($l){if($l -cnotmatch '^\\s*ssh-ed25519'){$r='PREFIXED'}}else{",
    '$n=if($b.Length -and $b[-1] -ne 10){"`n"}else{\'\'}',
    `[IO.File]::AppendAllText($f,$n+'${line}'+"\`n",[Text.Encoding]::ASCII)`,
    "if(-not(Find)){throw 'key line not found after writing'}",
    "$r='ADDED'}",
    'Say $r;exit 0',
    '}catch{Say "ERROR $($_.Exception.Message)";exit 1}',
  ].join('\n')
}

/** The same line whether the login shell is cmd or PowerShell: one program, no quotes and no separators. */
const remoteKeyCommand = (key) => `powershell -NoProfile -NonInteractive -EncodedCommand ${Buffer.from(buildKeyScript(key), 'utf16le').toString('base64')}`

/**
 * Answer of the remote script → { state: 'ADDED' | 'ALREADY-PRESENT' | 'PREFIXED' | 'UNTRUSTED' | 'ERROR' | '', reason }. Empty: the
 * script did not run or no answer came.
 */
function parseKeyAnswer(stdout) {
  const [, state = '', reason = ''] = /^(ADDED|ALREADY-PRESENT|PREFIXED|UNTRUSTED|ERROR)(?: (.*?))?\r?$/m.exec(String(stdout || '')) || []
  return { state, reason: plainText(reason, AUDIT_TEXT_MAX) }
}

/**
 * Result of a login that asks no question: ok | other-machine | unrecognized | refused | unreachable. The messages of ssh are not
 * translated, they are always English.
 */
function loginOutcome(status, stderr) {
  // A code below 255 belongs to the remote command: the login succeeded. A larger one is a crash of ssh (Windows)
  if (status !== null && status < SSH_CONNECT_FAILED) return 'ok'
  if (/HOST IDENTIFICATION HAS CHANGED|Host key for .+ has changed/i.test(stderr)) return 'other-machine'
  if (/host key is known for|Host key verification failed/i.test(stderr)) return 'unrecognized'
  if (/Permission denied|Too many authentication failures/i.test(stderr)) return 'refused'
  return 'unreachable'
}
const LOGIN_TEXT = Object.freeze({
  'other-machine': 'the address has a host key DIFFERENT from the stored one; it may be another machine, or the machine was reinstalled',
  unrecognized: 'the host key was not confirmed or is not stored',
  refused: 'the remote machine did not accept this key',
  unreachable: 'the remote machine cannot be reached; it is off, the address is wrong or the SSH server is not running',
})

/** The answer counts as yes only if it is an explicit "y" or "yes". */
const isYes = (answer) => /^(?:y|yes)$/i.test(String(answer).trim())

/**
 * Plan → screen text. steps: [what, now, planned | null]; null: a step already done. added: the lines to be appended.
 * @param {{ alias: string, target: { user: string, address: string }, steps: Array<Array<string | null>>, added?: string[] }} plan
 */
function formatConnectPlan({ alias, target, steps, added = [] }) {
  return [
    `Connection plan (alias: ${alias}, target: ${target.user}@${target.address})`,
    ...steps.map(([what, now, next]) => `  ${what}: ${next === null ? 'already done' : `${now} → ${next}`}`),
    ...(steps.some(([what, , next]) => what === LOGIN_STEP && next !== null) ? [`  ${SHARED_KEY_NOTE}`] : []),
    ...(added.length ? [`  Lines to be appended to ${SHOWN_CONFIG}:`, ...added.map((line) => `    ${line}`)] : []),
  ].join('\n')
}

/** If login with a password does not work: the public key is carried over by hand. */
const handoverText = () => [
  'If login with a password does not work, carry the key over by hand (Windows does not allow remote login to an account without a password):',
  `  1. Copy only this file to the remote machine, on a USB stick or a network share: ${SHOWN_KEY}.pub`,
  `  2. On the remote machine, in the folder of the file ${REMOTE_SETUP}, in PowerShell as administrator: powershell -NoProfile -ExecutionPolicy Bypass -File .\\${REMOTE_SETUP} -PublicKeyFile <file.pub>`,
  '  3. Run the same command here again.',
].join('\n')

/** @param {string} program @param {string[]} args */
const runQuiet = (program, args) => spawnSync(program, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: SHELL_PROBE_LIMIT_S * MS_PER_S, windowsHide: true })

/** Where the ssh arguments (alias or direct address) point today; null if ssh cannot read its own configuration. */
function resolveDestination(destination) {
  const run = runQuiet('ssh', ['-G', ...destination])
  return run.error || run.status !== 0 ? null : parseResolved(run.stdout)
}

/**
 * No shared connection is used: an attempt through a connection opened with a password does not prove the key. LogLevel: a QUIET in
 * the configuration would swallow the message the reason is read from.
 */
const FRESH_CONNECTION = ['-o', 'ControlPath=none', '-o', 'ClearAllForwardings=yes', '-o', 'LogLevel=ERROR']

/**
 * Tries the passwordless login (it does not prove with which key: the ssh configuration may offer another one): asks nothing, does
 * not write to known_hosts, does not accept an unknown host. → loginOutcome
 */
function tryLogin(destination) {
  const run = spawnSync('ssh', [...READ_ONLY_KEY_OPTIONS, ...SSH_OPTIONS, ...FRESH_CONNECTION, ...destination, 'exit 0'], {
    encoding: 'utf8', stdio: ['ignore', 'ignore', 'pipe'], timeout: SHELL_PROBE_LIMIT_S * MS_PER_S, windowsHide: true,
  })
  return loginOutcome(run.status, run.stderr || '')
}

/** The ssh arguments that go directly to the address before the configuration is written. */
const directDestination = (alias, { user, address }) => ['-o', `HostKeyAlias=${alias}`, '-o', 'IdentitiesOnly=yes', '-i', KEY_FILE, '-l', user, address]

const pathExists = (file) => fs.lstatSync(file, { throwIfNoEntry: false }) !== undefined

/** The key of this computer; null if there is none. With a half, mismatched or unusable key it stops and does not touch the file. */
function readLocalKey() {
  const [hasPrivate, hasPublic] = [KEY_FILE, `${KEY_FILE}.pub`].map(pathExists)
  if (!hasPrivate && !hasPublic) return null
  if (hasPrivate !== hasPublic) {
    const [there, missing] = hasPrivate ? [SHOWN_KEY, `${SHOWN_KEY}.pub`] : [`${SHOWN_KEY}.pub`, SHOWN_KEY]
    throw connectStop(`half of the key is there: ${there} exists, ${missing} missing. Nothing was overwritten. ${hasPrivate ? 'Put the missing file back' : 'Put the private key back'}, or move the existing file elsewhere, then run again`)
  }
  const key = parsePublicKey(readTextFile(`${KEY_FILE}.pub`))
  if (!key) throw connectStop(`${SHOWN_KEY}.pub is not a single-line ssh-ed25519 key. The file was not touched`)
  const derived = runQuiet('ssh-keygen', ['-y', '-P', '', '-f', KEY_FILE])
  if (derived.status === 0) {
    if (parsePublicKey(derived.stdout)?.base64 !== key.base64) throw connectStop(`${SHOWN_KEY} and ${SHOWN_KEY}.pub are not parts of the same key. The files were not touched`)
    return key
  }
  // A key with a passphrase works without a question only if ssh-agent holds it
  if (String(runQuiet('ssh-add', ['-L']).stdout || '').includes(key.base64)) return key
  throw connectStop(`${SHOWN_KEY} has a passphrase or cannot be read; the tool uses the key without asking. If the key has a passphrase, first add it to ssh-agent (ssh-add ${SHOWN_KEY}), then run again. The file was not touched`)
}

/**
 * The keys in the shared administrator file cannot be trusted: a person looks first. The permission lines are built only from values
 * that look like a SID (the answer comes from the remote side).
 */
function unsafeKeyFileText(reason) {
  const others = (reason.match(/S-1-\d+(?:-\d+)+/g) || []).filter((sid) => !['S-1-5-32-544', 'S-1-5-18'].includes(sid))
  return [
    `the shared administrator key file on the remote machine is not empty, and an account that is not an administrator can change it or owns it (${others.join(', ') || 'notKnown'}). It may contain a key you do not know. The file was not touched, ${SHOWN_CONFIG} did not change.`,
    "In PowerShell as administrator on the remote machine:",
    '  1. Open the file and delete the lines you do not know: notepad "$env:ProgramData\\ssh\\administrators_authorized_keys"',
    '  2. If you know all remaining lines, fix the owner and the permissions:',
    ...['/setowner "*S-1-5-32-544"', '/inheritance:r /grant "*S-1-5-32-544:F" "*S-1-5-18:F"', ...others.map((sid) => `/remove "*${sid}"`)]
      .map((args) => `     icacls "$env:ProgramData\\ssh\\administrators_authorized_keys" ${args}`),
    '  3. Run the same command here again.',
  ].join('\n')
}

const PREFIXED_KEY = 'The key is in the remote file with a special option (a prefix such as command= at the start of the line)'

function createLocalKey() {
  const run = runQuiet('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', `${computerName()}-${CONFIG_KEY}`, '-f', KEY_FILE])
  const key = run.status === 0 ? parsePublicKey(readTextFile(`${KEY_FILE}.pub`)) : null
  if (!key) throw connectStop('ssh-keygen could not create the key; nothing else changed')
  console.log(`Key created: ${SHOWN_KEY}`)
  return key
}

/**
 * Puts the public key on the remote machine: ssh uses the terminal and asks about the host key and the password itself. At the end
 * the passwordless login is tried. knownName: the name of the machine in known_hosts.
 */
function introduceKey(destination, key, knownName) {
  if (!require('node:tty').isatty(0) && !process.env.SSH_ASKPASS) {
    throw connectStop(`ssh cannot ask a question in this window, no connection was opened. Run the command in a PowerShell or cmd window.\n${handoverText()}`)
  }
  console.log([
    'ssh may ask questions now:',
    '  - At the host key question compare the fingerprint with the one on the screen of the remote machine. If they are the same type yes, otherwise type no.',
    '  - At the password question type the password of the account. A PIN does not work.',
  ].join('\n'))
  // stdout carries only the answer; ssh writes its questions directly to the terminal. windowsHide is not set: it would detach ssh
  // from the terminal
  const run = spawnSync('ssh', ['-n', '-o', 'StrictHostKeyChecking=ask', '-o', 'VerifyHostKeyDNS=no', ...SSH_OPTIONS.map((o) => (o === 'BatchMode=yes' ? 'BatchMode=no' : o)),
    '-o', 'ControlMaster=no', ...FRESH_CONNECTION, ...destination, remoteKeyCommand(key)], { encoding: 'utf8', stdio: ['inherit', 'pipe', 'inherit'] })
  const { state, reason } = parseKeyAnswer(run.stdout)
  if (state === 'UNTRUSTED') throw connectStop(unsafeKeyFileText(reason), SSH_CONNECT_FAILED)
  const outcome = tryLogin(destination)
  if (outcome === 'ok') {
    console.log(state === 'ADDED' ? 'The key was added to the remote machine, passwordless login works.' : 'Passwordless login works.')
    if (state === 'ERROR') console.error(`runthere: WARNING: the key step reported an error on the remote machine: ${reason}`)
    if (state === 'PREFIXED') console.error(`runthere: WARNING: ${PREFIXED_KEY}. Not changed. Sending runs may not work.`)
    return
  }
  // Carrying the key over by hand does not solve this: ssh refuses the machine
  if (outcome === 'other-machine') throw connectStop(`passwordless login could not be set up: ${LOGIN_TEXT[outcome]}. ${SHOWN_CONFIG} did not change.${oldKeyHint(knownName)}`, SSH_CONNECT_FAILED)
  const remote = { ERROR: ` Error reported by the remote machine: ${reason}.`, ADDED: ` The key was added to the remote file but login still failed; ${REMOTE_SETUP} has to be run again on the remote machine.`,
    'ALREADY-PRESENT': ` The key is already in the remote file but login fails; ${REMOTE_SETUP} has to be run again on the remote machine.`, PREFIXED: ` ${PREFIXED_KEY}. Not changed; remove the prefix by hand on the remote machine.` }[state] || ''
  throw connectStop(`passwordless login could not be set up: ${LOGIN_TEXT[outcome]}.${remote} ${SHOWN_CONFIG} did not change.\n${handoverText()}`, SSH_CONNECT_FAILED)
}

/** @returns {Buffer | null} null if there is no file */
function readSshConfig() {
  let bytes
  try {
    bytes = fs.readFileSync(SSH_CONFIG)
  } catch (e) {
    if (e.code === 'ENOENT') return null
    throw connectStop(`${SHOWN_CONFIG} could not be read (${e.code}); nothing changed`)
  }
  if (bytes.includes(0)) throw connectStop(`${SHOWN_CONFIG} is a UTF-16 or binary file; ssh cannot read it either. Save the file as UTF-8, then run again. Nothing changed`)
  return bytes
}

const sameBytes = (a, b) => (a && b ? a.equals(b) : a === b)

/**
 * Directly before writing: is the file still as planned; then a backup with a unique name. The name is shown before writing, so that
 * it is known even if the process dies halfway. → the shown name ('' if there is no file)
 */
function backUpConfig(before) {
  if (!sameBytes(before, readSshConfig())) throw connectStop(`${SHOWN_CONFIG} changed in the meantime; the file was not written. Run the command again`)
  if (!before) return ''
  const name = `config.backup-${runId()}`
  try {
    fs.writeFileSync(path.join(SSH_DIR, name), before, { flag: 'wx', mode: 0o600 })
  } catch (e) {
    throw connectStop(`${SHOWN_CONFIG} could not be backed up (${e.code}); the file was not written`)
  }
  console.log(`Backup: ~/.ssh/${name}`)
  return `~/.ssh/${name}`
}

/**
 * Cuts off the appended tail; if the file no longer ends with those bytes it is not touched. A change the user made elsewhere in the
 * meantime stays. @returns {boolean}
 */
function cutTail(added, wasMissing) {
  try {
    const now = readSshConfig()
    if (!now || now.length < added.length || !now.subarray(now.length - added.length).equals(added)) return false
    const rest = now.length - added.length
    if (wasMissing && rest === 0 && !fs.lstatSync(SSH_CONFIG).isSymbolicLink()) fs.rmSync(SSH_CONFIG)
    else fs.truncateSync(SSH_CONFIG, rest)
    return true
  } catch {
    return false
  }
}

/**
 * Returns the configuration to its bytes before the write; if the file is not exactly as the tool wrote it, it is not touched.
 * isPartial only on a write error: then a
 * leading part of what was written is the tool's too (otherwise it would bring back a line the user deleted). @returns {boolean}
 * whether the file is as before
 */
function restoreConfig(before, after, isPartial = false) {
  const old = before || Buffer.alloc(0)
  try {
    const now = readSshConfig()
    if (sameBytes(now, before)) return true
    if (!now || !(isPartial ? after.subarray(0, now.length) : after).equals(now)) return false
    if (!before && !fs.lstatSync(SSH_CONFIG).isSymbolicLink()) fs.rmSync(SSH_CONFIG)
    // Shortening works on a full disk too
    else if (now.subarray(0, old.length).equals(old)) fs.truncateSync(SSH_CONFIG, old.length)
    else fs.writeFileSync(SSH_CONFIG, old)
    return true
  } catch {
    return false
  }
}

/** Writes the configuration. If writing fails (full disk, read-only file) it leaves no half line and stops. */
function writeConfig(write, before, after, backup) {
  try {
    write()
  } catch (e) {
    const state = restoreConfig(before, after, true) ? 'The file is as before' : `The file may be left incomplete${backup ? `; previous content: ${backup}` : ''}`
    throw connectStop(`${SHOWN_CONFIG} could not be written (${e.code}). ${state}`)
  }
}

/** Does the written configuration really lead to the target. → '' or the reason (which other ssh setting overrides it) */
function aliasProblem(alias, target) {
  const now = resolveDestination([alias])
  if (!now) return 'ssh could not read its own configuration'
  const outcome = isSameTarget(now, target) ? tryLogin([alias]) : ''
  if (outcome === 'ok') return ''
  const overrides = [
    ...(sameName(now.user, target.user) ? [] : [`User ${now.user}`]),
    ...(sameName(now.address, target.address) ? [] : [`HostName ${now.address}`]),
    ...(['', String(SSH_PORT)].includes(now.port) ? [] : [`Port ${now.port}`]),
    ...(['', 'none'].includes(now.jump) ? [] : [`ProxyJump ${now.jump}`]),
  ]
  const why = outcome ? LOGIN_TEXT[outcome] : 'the alias does not point to the target'
  return `${why}${overrides.length ? `. Another section in the ssh configuration gives: ${overrides.join(', ')}` : ''}`
}

function appendAlias(before, alias, target) {
  const added = blockBytes(before, aliasBlock(alias, target))
  const after = Buffer.concat([before || Buffer.alloc(0), added])
  const backup = backUpConfig(before)
  writeConfig(() => fs.appendFileSync(SSH_CONFIG, added, { mode: 0o600 }), before, after, backup)
  const problem = aliasProblem(alias, target)
  if (problem) {
    const undone = cutTail(added, !before) ? 'The appended lines were removed again' : `The appended lines could not be removed, the file may have changed in the meantime; if the section that starts with "${CONNECT_MARKER}" is still there, delete it by hand`
    throw connectStop(`login with the alias "${alias}" failed: ${problem}. ${undone}`, SSH_CONNECT_FAILED)
  }
  console.log(`${SHOWN_CONFIG} updated.`)
}

/** @param {Buffer} before */
function updateAddress(before, lineNumber, alias, target) {
  const after = replaceHostName(before, lineNumber, target.address)
  const backup = backUpConfig(before)
  // Written in place: renaming would change a symbolic link and the file permissions
  writeConfig(() => fs.writeFileSync(SSH_CONFIG, after), before, after, backup)
  const problem = aliasProblem(alias, target)
  if (problem) {
    const undone = restoreConfig(before, after) ? 'The old address was written back' : `The old address could not be written back, or the file changed in the meantime; previous content: ${backup}`
    throw connectStop(`login with the new address failed: ${problem}. ${undone}`, SSH_CONNECT_FAILED)
  }
  console.log(`${SHOWN_CONFIG} updated.`)
}

/** Only one setup at a time. A lock whose owner is dead is taken over. → release function */
function takeConnectLock() {
  const file = path.join(SSH_DIR, CONNECT_LOCK_NAME)
  fs.mkdirSync(SSH_DIR, { recursive: true, mode: 0o700 })
  for (const isLastTry of [false, true]) {
    try {
      fs.writeFileSync(file, String(process.pid), { flag: 'wx' })
      return () => fs.rmSync(file, { force: true })
    } catch (e) {
      if (e.code !== 'EEXIST') throw e
    }
    const owner = Number(readTextFile(file))
    if (isLastTry || !owner || isRunning(owner)) break
    fs.rmSync(file, { force: true })
  }
  throw connectStop(`another --setup is running; nothing changed. If none is running, delete this file: ~/.ssh/${CONNECT_LOCK_NAME}`)
}

const KEY_STEP = 'key of this computer'
const LOGIN_STEP = 'passwordless login'
/**
 * sshd reads one file for all administrator accounts. The type of the account is not known before the login: it is said as a
 * condition.
 */
const SHARED_KEY_NOTE = 'NOTE: if the account is an administrator on the remote machine, the key is written to the shared administrator file and gives login to ALL administrator accounts on that machine'
const CONFIG_STEP = 'ssh configuration'
const keyStep = (key) => [KEY_STEP, 'missing', key ? null : `${SHOWN_KEY} will be created (without a passphrase)`]
const loginStep = (isDone) => [LOGIN_STEP, 'missing', isDone ? null : 'the public key will be put on the remote machine; ssh may ask about the host key and the password']
const connectionStop = (outcome, tail) => connectStop(`${LOGIN_TEXT[outcome]}. Nothing changed.${tail}`, SSH_CONNECT_FAILED)
const oldKeyHint = (knownName) => ` If you are sure that the machine was reinstalled, delete the old entry: ssh-keygen -R ${knownName}`

/** No alias yet: key, remote login, then the configuration. */
function planNew({ alias, target, before }) {
  const destination = directDestination(alias, target)
  const seen = resolveDestination(destination)
  if (seen && !sameName(seen.address, target.address)) {
    // The command is suggested only if it will work: an IPv6 address cannot be a target, and a "%h" pattern would redirect the new
    // address too
    const isUsable = HOST_NAME_RE.test(seen.address) && sameName(resolveDestination(directDestination(alias, { ...target, address: seen.address }))?.address || '', seen.address)
    const advice = isUsable ? `If that is the target, give that address: --setup ${target.user}@${seen.address}. If not, fix that HostName line in the ssh configuration` : 'fix that HostName line in the ssh configuration, then run again'
    throw connectStop(`a section in the ssh configuration redirects the target ${target.address} to the address ${seen.address} (HostName); the key would go there. Nothing changed. ${advice}`, USAGE_EXIT_CODE)
  }
  const key = readLocalKey()
  const outcome = key ? tryLogin(destination) : ''
  if (outcome === 'unreachable') throw connectionStop(outcome, '')
  if (outcome === 'other-machine') throw connectionStop(outcome, oldKeyHint(alias))
  const isDone = outcome === 'ok'
  return {
    target,
    steps: [keyStep(key), loginStep(isDone), [CONFIG_STEP, `no "${alias}"`, `will be appended to ${SHOWN_CONFIG}${before ? ', a backup is made first' : ''}`]],
    added: aliasBlock(alias, target),
    apply: () => {
      const used = key || createLocalKey()
      if (!isDone) introduceKey(destination, used, alias)
      appendAlias(before, alias, target)
    },
  }
}

/** The alias already points to the target: the configuration is not touched, only the key is completed if it is missing. */
function planSame({ alias, resolved, before }) {
  // The address search is the same as the one of --doctor: a computer name that does not resolve is found here too
  const options = hostOptions()
  const destination = [...options, alias]
  // Match or an environment variable can override the address in the configuration: the plan shows the address that is really
  // connected to
  const target = { user: resolved.user, address: options.length ? options[1].slice('HostName='.length) : resolved.address }
  const knownName = resolved.keyAlias || target.address
  const outcome = tryLogin(destination)
  if (outcome === 'ok') return { target, steps: [loginStep(true), [CONFIG_STEP, '', null]], apply: null }
  if (outcome === 'unreachable') throw connectionStop(outcome, ' If the address of the machine changed, run with the new address: --setup <account>@<new address>')
  if (outcome === 'other-machine') throw connectionStop(outcome, oldKeyHint(knownName))
  const samePath = (file) => path.resolve(file.replace(/^~(?=[\\/])/, () => os.homedir())).toLowerCase() === path.resolve(KEY_FILE).toLowerCase()
  if (!resolved.identityFiles.some(samePath)) {
    const line = before ? findAliasBlock(before.toString('latin1'), alias)?.line : undefined
    throw connectStop(`the alias "${alias}" uses another key and login fails: ${LOGIN_TEXT[outcome]}. Nothing changed. `
      + `To use the key of the tool, add this line to the section ${line ? `in ${SHOWN_CONFIG} line ${line}` : 'in the ssh configuration'}: IdentityFile ${SHOWN_KEY}`, USAGE_EXIT_CODE)
  }
  const key = readLocalKey()
  return { target, steps: [keyStep(key), loginStep(false), [CONFIG_STEP, '', null]], apply: () => introduceKey(destination, key || createLocalKey(), knownName) }
}

/** Where the line to change by hand is, and its new form. */
function manualEditText(block, lineNumber, newLine) {
  if (!block) return `The line of the alias was not found in ${SHOWN_CONFIG}: it may be in a file pulled in by Include, in a general section or written with quotes. The line to write there: ${newLine}`
  return `${SHOWN_CONFIG} line ${lineNumber || block.line}; the new line to write: ${newLine}`
}

/** Same account, new address: if the host key equals the stored one, only the HostName in the tool's own block is updated. */
function planAddress({ alias, target, resolved, before }) {
  const block = before && findAliasBlock(before.toString('latin1'), alias)
  const byHand = manualEditText(block, block?.hostNameLine, `HostName ${target.address}`)
  if (!before || !block?.isOwn || !block.hostNameLine) {
    throw connectStop(`the alias "${alias}" points to the address ${resolved.address} and the tool did not write this section. Nothing changed. ${byHand}`, USAGE_EXIT_CODE)
  }
  const { hostNameLine } = block
  const outcome = tryLogin(['-o', `HostName=${target.address}`, alias])
  if (outcome === 'other-machine') throw connectionStop(outcome, '')
  if (outcome !== 'ok') throw connectionStop(outcome, ` If you are sure it is the same machine, change the address by hand: ${byHand}`)
  return {
    target,
    steps: [loginStep(true), [CONFIG_STEP, `HostName ${resolved.address}`, `HostName ${target.address} (${SHOWN_CONFIG} line ${hostNameLine}), a backup is made first`]],
    apply: () => updateAddress(before, hostNameLine, alias, target),
  }
}

/** Approval: --yes or an explicit "y" in the terminal. Without a terminal it does not ask, it stops. */
function assertApproved(yes) {
  if (yes) return
  if (!require('node:tty').isatty(0)) throw connectStop('approval could not be asked (no terminal); nothing changed. If you approve the plan, add --yes', USAGE_EXIT_CODE)
  process.stdout.write('Continue? (y/N) ')
  // Synchronous read: if process.stdin is opened, a pending read can swallow the first line typed at the question of ssh
  const answer = Buffer.alloc(256)
  if (!isYes(answer.toString('utf8', 0, fs.readSync(0, answer)))) throw connectStop('cancelled; nothing changed', CANCEL_EXIT_CODE)
}

/** --setup → exit code (that of --doctor). Reasons that stop it are thrown with connectStop. */
function runConnect({ target, yes, preview }, cwd) {
  const alias = checkedAlias(hostName())
  for (const program of ['ssh', 'ssh-keygen']) {
    if (runQuiet(program, [program === 'ssh' ? '-V' : '-?']).error) throw connectStop(`${program} was not found. Windows: Settings → Optional features → OpenSSH Client`)
  }
  // Attempts made while planning (including the address search) do not write to known_hosts or the address cache
  readOnlyRun = true
  hostKeyOptions = READ_ONLY_KEY_OPTIONS
  const before = readSshConfig()
  const resolved = resolveDestination([alias])
  if (!resolved) throw connectStop(`ssh could not read its own configuration; nothing changed. This command shows why: ssh -G ${alias}`)
  const state = aliasState(sshAliasDefined(readTextFile(SSH_CONFIG), alias.toLowerCase()) || !sameName(resolved.address, alias), resolved, target)
  if (state === 'account') {
    const block = before && findAliasBlock(before.toString('latin1'), alias)
    throw connectStop(`the alias "${alias}" points to another account (${resolved.user}@${resolved.address}). Nothing changed. ${manualEditText(block, block?.userLine, `User ${target.user}`)}. For another alias: ${HOST_ENV}`, USAGE_EXIT_CODE)
  }
  if (state === 'missing' && !target) {
    throw connectStop(`a target is required: --setup <account>@<address>. The script ${REMOTE_SETUP}, run on the remote machine in PowerShell as administrator, prints the account and the address at the end (${REMOTE_SETUP_PATH})`, USAGE_EXIT_CODE)
  }
  const plan = { missing: planNew, same: planSame, address: planAddress }[state]({ alias, target, resolved, before })
  console.log(formatConnectPlan({ alias, ...plan }))
  if (preview) {
    console.log('Dry run: nothing changed.')
    return 0
  }
  if (plan.apply) {
    assertApproved(yes)
    const release = takeConnectLock()
    try {
      plan.apply()
    } finally {
      release()
    }
  }
  // The cache is kept by alias name; the same name may have been connected to another machine a moment ago
  if (plan.apply) fs.rmSync(ADDRESS_CACHE, { force: true })
  console.log('Checking the setup:')
  return runAudit(cwd, Date.now())
}

// ---------- Heavy command gate (PreToolUse hook) ----------

/** Computer name used by the gate: this variable (for testing), otherwise the computer's name. */
const GATE_COMPUTER_ENV = 'RUNTHERE_GATE_COMPUTER'
/** If the command text contains this, the gate does not interfere: only for work that cannot run remotely. */
const LOCAL_OVERRIDE = 'RUNTHERE_LOCAL=1'
const GATED_TOOLS = ['Bash', 'PowerShell']
const REACH_TIMEOUT_S = 5
const WITHDRAW_TIMEOUT_S = 30
/** Extra time for the remote shell to open and close after connecting. */
const REACH_GRACE_MS = 3000
const MS_PER_S = 1000
/** Limit for short local work: at most this many named test files / eslint target files. */
const MAX_LOCAL_TEST_FILES = 2
const MAX_LOCAL_LINT_FILES = 10
/** An npm script may call another one (test:e2e → build); limit against loops. */
const MAX_SCRIPT_DEPTH = 4
const TEST_FILE_RE = /\.(test|spec)\.[cm]?[jt]sx?$/i
const FILE_WITH_EXT_RE = /\.[A-Za-z0-9]+$/
const GLOB_RE = /[*?{]/
const RUNTHERE_TOOL_RE = /(^|[\\/])runthere\.cjs$/i
const ENV_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/
/** Redirections such as 2>&1, >file, 2>; only after a word that is just the operator is the next word the target. */
const REDIRECT_RE = /^\d*(>>?|<)(&\d+)?/
const REDIRECT_ONLY_RE = /^\d*(>>?|<)$/
const PREFIX_PROGRAMS = ['env', 'cross-env', 'time', 'call']
const RUNNERS = ['npx', 'pnpx', 'bunx']
const RUNNER_VALUE_FLAGS = new Set(['-p', '--package', '-c', '--call'])
const PACKAGE_MANAGERS = ['npm', 'pnpm', 'yarn', 'bun']
const TEST_ALIASES = ['test', 't', 'tst']
const RUN_ALIASES = ['run', 'run-script', 'rum', 'urn']
/** Test flags that widen the selection: the number of files is not known in advance. */
const BROAD_TEST_FLAGS = new Set(['--findRelatedTests', '--testPathPattern', '--testPathPatterns', '--changedSince', '--onlyChanged', '-o', '--all', '--selectProjects'])
const TEST_VALUE_FLAGS = new Set(['-t', '--testNamePattern', '-c', '--config', '-w', '--maxWorkers', '--testTimeout', '--reporters', '--reporter',
  '--shard', '--outputFile', '--seed', '--project', '--environment', '--pool', '--root', '-r', '--dir'])
const LINT_VALUE_FLAGS = new Set(['-c', '--config', '--ext', '-f', '--format', '-o', '--output-file', '--max-warnings', '--rule', '--parser',
  '--parser-options', '--plugin', '--ignore-pattern', '--ignore-path', '--resolve-plugins-relative-to', '--cache-location', '--rulesdir', '--env', '--global'])
const INFO_FLAGS = new Set(['-v', '--version', '-h', '--help', '--init', '--showConfig'])
/** On a strict computer package installs are heavy too; yarn without arguments also installs. */
const INSTALL_SUBCOMMANDS = ['ci', 'install', 'i', 'in', 'isntall', 'add']
const INSTALL_LABEL = 'package install'
/** Dev servers: never blocked, only a warning on a strict computer (program → does this subcommand start a dev server). */
const DEV_SERVERS = {
  next: (args) => args[0] === 'dev',
  nuxt: (args) => args[0] === 'dev',
  astro: (args) => args[0] === 'dev',
  vite: (args) => !args[0] || args[0].startsWith('-') || ['dev', 'serve'].includes(args[0]),
}

/** Start of a bash heredoc (<<EOF, <<-'EOF', << "EOF"); <<< (here-string) and $((1<<2)) do not match. */
const HEREDOC_RE = /(^|[^<])<<(-?)\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\3/g
/** Opening of a PowerShell here-string (@' or @" at the end of a line); it closes with '@ or "@ at the start of a line. */
const HERESTRING_OPEN_RE = /@(['"])\s*$/
/** Programs that read a heredoc body as commands: the body is code, not data. */
const SHELL_PROGRAMS = ['bash', 'sh', 'zsh', 'dash', 'ksh', 'powershell', 'pwsh', 'cmd']
/** A word that can be a program name: path characters. Pieces of code such as "(/tsc", "x)" or "${a}" are not programs. */
const PROGRAM_WORD_RE = /^[A-Za-z0-9_.:\\/@+~ -]+$/

/** Is the program that opens a heredoc on this line a shell (the body of bash <<EOF is commands, that of cat > x <<EOF is data). */
function heredocFeedsShell(before) {
  const segments = splitSegments(before)
  const last = segments[segments.length - 1]
  const resolved = last ? resolveProgram(stripRedirects(last)) : null
  return !!resolved && SHELL_PROGRAMS.includes(resolved.program)
}

/**
 * Which columns of the line are inside quotes (bash). $(...) inside double quotes is a command again: `-m "$(cat <<'EOF'` is a real
 * heredoc.
 * open: open quotes and parentheses, carried from line to line (modified).
 */
function quotedColumns(line, open) {
  const out = []
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]
    const top = open.at(-1)
    const inQuote = top === '"' || top === "'"
    out[i] = inQuote
    if (top === "'") {
      if (ch === "'") open.pop()
    } else if (ch === '\\') {
      i += 1
      out[i] = inQuote
    } else if (ch === '"') {
      if (top === '"') open.pop()
      else open.push('"')
    } else if (ch === '$' && line[i + 1] === '(') {
      open.push('(')
      i += 1
      out[i] = inQuote
    } else if (!inQuote) {
      if (ch === "'" || ch === '(') open.push(ch)
      else if (ch === ')' && top === '(') open.pop()
      else if (ch === '#' && (i === 0 || /\s/.test(line[i - 1]))) return out
    }
  }
  return out
}

/**
 * Bodies of heredocs and PowerShell here-strings are data (a script written to a file, a commit message): they are removed so that
 * they are not taken for commands.
 * A heredoc that feeds a shell (bash <<EOF) is kept: its lines really run. What follows the closing line stays a command.
 */
function stripHereDocs(text) {
  const quotes = []
  const out = []
  const pending = []
  let hereStringEnd = null
  for (const line of String(text).split(/\r?\n/)) {
    if (hereStringEnd) {
      if (line.startsWith(hereStringEnd)) {
        hereStringEnd = null
        out.push(line.slice(2))
      }
      continue
    }
    if (pending.length) {
      const doc = pending[0]
      if ((doc.dash ? line.replace(/^\t+/, '') : line) === doc.delimiter) pending.shift()
      else if (doc.keep) out.push(line)
      continue
    }
    const open = HERESTRING_OPEN_RE.exec(line)
    if (open) {
      hereStringEnd = `${open[1]}@`
      // The opening becomes an empty string, so that a single remaining quote does not swallow the rest of the line.
      out.push(line.replace(HERESTRING_OPEN_RE, "''"))
      continue
    }
    out.push(line)
    const quoted = quotedColumns(line, quotes)
    HEREDOC_RE.lastIndex = 0
    for (let m = HEREDOC_RE.exec(line); m; m = HEREDOC_RE.exec(line)) {
      // <<EOF inside quotes is text: treated as a heredoc, the real commands below it would be skipped as its body
      if (quoted[m.index + m[1].length]) continue
      pending.push({ delimiter: m[4], dash: m[2] === '-', keep: heredocFeedsShell(line.slice(0, m.index + m[1].length)) })
    }
  }
  return out.join('\n')
}

/**
 * Command line → segments (&&, ||, ;, |, &, line break; not split inside quotes) → words. Not a full shell parser: enough to
 * recognize heavy commands
 * ($(...) and escape characters are not interpreted). Heredoc and here-string bodies are removed (stripHereDocs).
 * Text passed to a shell (`bash -c "..."`) is split too, otherwise a heavy command could hide inside the quotes.
 */
const splitCommand = (text) => scopedSegments(text, process.cwd()).map((s) => s.words)

const CD_PROGRAMS = ['cd', 'chdir', 'pushd', 'set-location', 'sl', 'push-location']
const CD_BACK_PROGRAMS = ['popd', 'pop-location']
const PS_ENV_ASSIGN_RE = /^\$env:([A-Za-z_][A-Za-z0-9_]*)=(.*)$/i
const MAX_SHELL_DEPTH = 4
/** NAME=value → [name, value] */
const envPair = (word) => [word.slice(0, word.indexOf('=')), word.slice(word.indexOf('=') + 1)]

/** Target of `cd` → local folder; null if it cannot be known here (variable, ~, `cd -`). Git Bash path /c/x → c:/x. */
function cdTarget(from, args) {
  const targets = args.filter((a) => !/^(?:\/d|-LiteralPath|-Path|--)$/i.test(a))
  if (from === null || targets.length !== 1 || /^[-~]|[$%`*?]/.test(targets[0])) return null
  return path.resolve(from, IS_WINDOWS ? targets[0].replace(/^\/([a-z])(?=\/|$)/i, '$1:/') : targets[0])
}

/**
 * A leading `(` and a trailing `)` without its opening are subshell brackets. Pieces of code ("(/tsc", "x)") are not. → { words,
 * open, close }
 */
function unwrapSubshell(raw, depth) {
  const words = raw.slice()
  const [, opens] = /^(\(+)[A-Za-z$.]/.exec(words[0]) || [null, '']
  words[0] = words[0].slice(opens.length)
  const last = words.length - 1
  const [closes] = words[last].includes('(') ? [''] : /\)*$/.exec(words[last])
  const close = Math.min(closes.length, depth + opens.length)
  words[last] = words[last].slice(0, words[last].length - close)
  return { words: words.filter((w, i) => w !== '' || raw[i] === ''), open: opens.length, close }
}

/** Command passed to a shell as text (bash -c "...", cmd /c ..., powershell -Command ...), or null. */
function shellText(words) {
  const resolved = resolveProgram(stripRedirects(words))
  if (!resolved || !SHELL_PROGRAMS.includes(resolved.program)) return null
  const { program, args } = resolved
  if (program === 'cmd') {
    const at = args.findIndex((a) => /^\/{1,2}[ck]$/i.test(a))
    return at === -1 ? null : args.slice(at + 1).join(' ')
  }
  if (['powershell', 'pwsh'].includes(program)) {
    const at = args.findIndex((a) => /^-c(?:ommand)?$/i.test(a))
    return at === -1 ? null : args.slice(at + 1).join(' ')
  }
  return posixShellText(args)
}

/** Long options of bash: recognized only before the groups of short options, also with a single dash (-norc is not a group). */
const SHELL_LONG_RE = /^--?(?:debug|debugger|dump-po-strings|dump-strings|help|init-file|login|noediting|noprofile|norc|posix|pretty-print|rcfile|restricted|verbose|version)$/
const SHELL_LONG_VALUE_RE = /^--?(?:rcfile|init-file)$/

/**
 * bash/sh arguments → the command given with -c, or null. Reading order of bash (tried with Git Bash 5.2): a c in a group (also +c)
 * means that there is a command, every o/O takes a value, `-` and `--` end the options; the command is the first word after the
 * options. Without a c that word is the script file, and a later -c is the script's own argument.
 */
function posixShellText(args) {
  let i = 0
  let hasCommand = false
  while (i < args.length && SHELL_LONG_RE.test(args[i])) i += SHELL_LONG_VALUE_RE.test(args[i]) ? 2 : 1
  while (i < args.length && /^[-+]/.test(args[i])) {
    const word = args[i]
    i += 1
    if (word === '-' || word === '--') break
    if (word.startsWith('--')) continue
    if (word.includes('c')) hasCommand = true
    i += word.replace(/[^oO]/g, '').length
  }
  return (hasCommand && args[i]) || null
}

/**
 * Command → segments and where each one runs: { words, dir (folder after cd's; null if not known), env (list of [name, value]) }.
 * A cd inside a subshell (...) or `bash -c` has no effect outside.
 */
function scopedSegments(text, cwd, inherited = [], depth = 0) {
  const out = []
  const stack = []
  let scope = { dir: cwd, env: inherited }
  for (const raw of splitSegments(stripHereDocs(text))) {
    const { words, open, close } = unwrapSubshell(raw, stack.length)
    for (let i = 0; i < open; i += 1) stack.push(scope)
    if (words.length) {
      const lead = words.findIndex((w) => !ENV_ASSIGN_RE.test(w))
      const own = words.slice(0, lead === -1 ? 0 : lead).map(envPair)
      const env = [...scope.env, ...own]
      const inner = depth < MAX_SHELL_DEPTH ? shellText(words) : null
      if (inner === null) out.push({ words, dir: scope.dir, env })
      else out.push(...scopedSegments(inner, scope.dir, env, depth + 1))
      const program = programName(words[0])
      const psEnv = PS_ENV_ASSIGN_RE.exec(words.join(''))
      if (CD_PROGRAMS.includes(program)) scope = { ...scope, dir: cdTarget(scope.dir, stripRedirects(words.slice(1))) }
      else if (CD_BACK_PROGRAMS.includes(program)) scope = { ...scope, dir: null }
      else if (psEnv) scope = { ...scope, env: [...scope.env, [psEnv[1], psEnv[2]]] }
      else if (program === 'export') {
        const pairs = words.slice(1).filter((w) => ENV_ASSIGN_RE.test(w)).map(envPair)
        scope = { ...scope, env: [...scope.env, ...pairs] }
      }
    }
    for (let i = 0; i < close; i += 1) scope = stack.pop()
  }
  return out
}

function splitSegments(text) {
  const segments = []
  let words = []
  let word = ''
  let inWord = false
  let quote = null
  const endWord = () => {
    if (inWord) words.push(word)
    word = ''
    inWord = false
  }
  const endSegment = () => {
    endWord()
    if (words.length) segments.push(words)
    words = []
  }
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    if (quote) {
      if (ch === quote) quote = null
      else word += ch
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      inWord = true
      continue
    }
    // 2>&1: the & is part of the redirection, not a separator
    if (ch === '&' && word.endsWith('>')) {
      word += ch
      continue
    }
    if ('\n;|&'.includes(ch)) {
      endSegment()
      continue
    }
    if (/\s/.test(ch)) {
      endWord()
      continue
    }
    word += ch
    inWord = true
  }
  endSegment()
  return segments
}

/** Removes redirections (2>&1, > out.txt, >out.txt): they are not arguments of the command. */
function stripRedirects(words) {
  const out = []
  for (let i = 0; i < words.length; i += 1) {
    if (REDIRECT_ONLY_RE.test(words[i])) {
      i += 1
      continue
    }
    if (!REDIRECT_RE.test(words[i])) out.push(words[i])
  }
  return out
}

const programName = (word) => path.basename(String(word).replace(/\\/g, '/')).toLowerCase().replace(/\.(cmd|exe|ps1|bat|js|cjs|mjs)$/, '')

/**
 * Removes prefixes (environment assignments, env/cross-env, npx, pnpm exec, node <path in node_modules>, PowerShell &) and finds the
 * actual program.
 */
function resolveProgram(words) {
  let i = 0
  while (i < words.length) {
    const word = words[i]
    const name = programName(word)
    if (ENV_ASSIGN_RE.test(word)) {
      i += 1
      continue
    }
    // A piece of code ("(/tsc", "x)") is not a program call: only real calls are caught, not text.
    if (!PROGRAM_WORD_RE.test(word)) return null
    if (PREFIX_PROGRAMS.includes(name)) {
      i += 1
      continue
    }
    if (RUNNERS.includes(name)) {
      i += 1
      while (i < words.length && words[i].startsWith('-')) i += RUNNER_VALUE_FLAGS.has(words[i]) ? 2 : 1
      continue
    }
    if ((name === 'pnpm' || name === 'yarn') && words[i + 1] === 'exec') {
      i += 2
      continue
    }
    // node node_modules/jest/bin/jest.js, node node_modules/.bin/tsc → jest, tsc
    if (name === 'node' && /node_modules[\\/]/.test(words[i + 1] || '')) return { program: programName(words[i + 1]), args: words.slice(i + 2) }
    return { program: name, args: words.slice(i + 1) }
  }
  return null
}

/** Arguments that are not flags; the value of a flag that takes one is skipped (`--flag=value` is a single word). */
function positionals(args, valueFlags) {
  const out = []
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]
    if (!arg.startsWith('-')) out.push(arg)
    else if (!arg.includes('=') && valueFlags.has(arg)) i += 1
  }
  return out
}

/**
 * jest/vitest: at most MAX_LOCAL_TEST_FILES named test files stay local; the full suite, folders, patterns and related tests are
 * heavy.
 * On a strict computer even a single file is heavy.
 */
function testRunReason(tool, args, strict = false) {
  let rest = args
  if (tool === 'vitest') {
    if (['bench', 'related'].includes(rest[0])) return `vitest ${rest[0]}`
    if (['run', 'watch', 'dev'].includes(rest[0])) rest = rest.slice(1)
  }
  const broad = rest.find((a) => BROAD_TEST_FLAGS.has(a.split('=')[0]))
  if (broad) return `${tool} ${broad} (number of tests not known in advance)`
  const files = positionals(rest, TEST_VALUE_FLAGS)
  if (files.length === 0) return `${tool} full suite`
  if (!files.every((f) => TEST_FILE_RE.test(f))) return `${tool} with a folder or pattern`
  if (files.length > MAX_LOCAL_TEST_FILES) return `${tool} ${files.length} test files (at most ${MAX_LOCAL_TEST_FILES} locally)`
  return strict ? `${tool} ${files.length} test file(s) (strict computer: even a single file runs remotely)` : null
}

/**
 * eslint: named files (at most MAX_LOCAL_LINT_FILES) stay local; no target, a folder or a pattern is a full run. On a strict
 * computer everything is heavy.
 */
function lintReason(args, strict = false) {
  if (args.some((a) => INFO_FLAGS.has(a))) return null
  const targets = positionals(args, LINT_VALUE_FLAGS)
  if (targets.length === 0) return 'eslint full run (no target)'
  if (targets.some((t) => !FILE_WITH_EXT_RE.test(t) || GLOB_RE.test(t))) return 'eslint with a folder or pattern (full run)'
  if (targets.length > MAX_LOCAL_LINT_FILES) return `eslint ${targets.length} files (at most ${MAX_LOCAL_LINT_FILES} locally)`
  return strict ? `eslint ${targets.length} file(s) (strict computer: even a single file runs remotely)` : null
}

/** Program → is it heavy (text with the reason), or null; strict = strict computer. */
const PROGRAM_CHECKS = {
  jest: (args, strict) => testRunReason('jest', args, strict),
  vitest: (args, strict) => testRunReason('vitest', args, strict),
  tsc: (args) => (args.some((a) => INFO_FLAGS.has(a)) ? null : 'type check (tsc)'),
  next: (args) => (['build', 'lint'].includes(args[0]) ? `next ${args[0]}` : null),
  playwright: (args) => (args[0] === 'test' ? 'playwright test' : null),
  eslint: lintReason,
  knip: () => 'dead code scan (knip)',
  jscpd: () => 'duplicate code scan (jscpd)',
}

/** Is it a package install (npm ci/install/i/add, pnpm/bun install, yarn [install|add])? → reason or null. */
function installReason(manager, args) {
  const sub = args.find((a) => !a.startsWith('-'))
  if (INSTALL_SUBCOMMANDS.includes(sub) || (manager === 'yarn' && sub === undefined)) return `${INSTALL_LABEL} (${manager} ${sub || 'install'})`
  return null
}

/**
 * npm/pnpm/yarn script: the command in package.json is expanded (extra arguments go to its last segment) and classified again.
 * classify: segment → reason or null (heavyReason for heavy work, devServerReason for dev servers).
 */
function scriptReason(manager, args, ctx, depth, classify = heavyReason) {
  const sep = args.indexOf('--')
  const head = sep === -1 ? args : args.slice(0, sep)
  const afterSep = sep === -1 ? [] : args.slice(sep + 1)
  const words = head.filter((a) => !a.startsWith('-'))
  let name = null
  let extra = []
  if (TEST_ALIASES.includes(words[0])) {
    name = 'test'
    extra = words.slice(1)
  } else if (RUN_ALIASES.includes(words[0])) {
    name = words[1]
    extra = words.slice(2)
  } else if (manager !== 'npm') {
    name = words[0]
    extra = words.slice(1)
  }
  const script = name && ctx.scripts ? ctx.scripts[name] : undefined
  if (typeof script !== 'string' || depth >= MAX_SCRIPT_DEPTH) return null
  const segments = splitCommand(script)
  if (segments.length) segments[segments.length - 1] = segments[segments.length - 1].concat(extra, afterSep)
  for (const segment of segments) {
    const reason = classify(segment, ctx, depth + 1)
    if (reason) return `${manager} ${name === 'test' ? 'test' : `run ${name}`} → ${reason}`
  }
  return null
}

/**
 * Does the segment run this tool (`node .../runthere.cjs ...`)? A command that only targets the file (`eslint runthere.cjs`) does
 * not count.
 */
function isRunthereRun(words) {
  const at = words.findIndex((w) => RUNTHERE_TOOL_RE.test(w))
  return at > 0 && programName(words[at - 1]) === 'node'
}

/** Is a segment heavy? → reason or null. This tool itself never counts as heavy. ctx.strict: strict computer. */
function heavyReason(words, ctx, depth = 0) {
  if (isRunthereRun(words)) return null
  const extra = (ctx.patterns || []).find((re) => re.test(words.join(' ')))
  if (extra) return `project setting "heavyPatterns": ${extra.source}`
  const resolved = resolveProgram(stripRedirects(words))
  if (!resolved) return null
  const check = PROGRAM_CHECKS[resolved.program]
  if (check) return check(resolved.args, !!ctx.strict)
  if (!PACKAGE_MANAGERS.includes(resolved.program)) return null
  return (ctx.strict && installReason(resolved.program, resolved.args)) || scriptReason(resolved.program, resolved.args, ctx, depth)
}

/**
 * Does the segment start a dev server (next dev, vite, npm run dev ...)? → short name or null. Not blocked; a warning on a strict
 * computer.
 */
function devServerReason(words, ctx, depth = 0) {
  const resolved = resolveProgram(stripRedirects(words))
  if (!resolved) return null
  const check = DEV_SERVERS[resolved.program]
  if (check) return check(resolved.args) ? `${resolved.program} ${resolved.args[0] || ''}`.trim() : null
  return PACKAGE_MANAGERS.includes(resolved.program) ? scriptReason(resolved.program, resolved.args, ctx, depth, devServerReason) : null
}

/** Is the computer strict: listed in "remoteOnlyComputers" (gate on) and in "strictComputers". Names are case-insensitive. */
function isStrictComputer(config, computer) {
  const name = String(computer).toUpperCase()
  const has = (list) => list.some((c) => c.toUpperCase() === name)
  return has(config.remoteOnlyComputers) && has(config.strictComputers)
}

/** Computer name used by the gate and by routing (RUNTHERE_GATE_COMPUTER for testing). */
const gateComputer = () => process.env[GATE_COMPUTER_ENV] || os.hostname()

/** The hook's stdin → { toolName, command, cwd }; {} for invalid input. */
function parseGateInput(raw) {
  let input
  try {
    input = JSON.parse(String(raw || ''))
  } catch {
    return {}
  }
  if (!input || typeof input !== 'object') return {}
  const command = input.tool_input && typeof input.tool_input.command === 'string' ? input.tool_input.command : ''
  return { toolName: String(input.tool_name || ''), command, cwd: typeof input.cwd === 'string' && input.cwd ? input.cwd : process.cwd() }
}

/** Scripts of the first package.json from cwd upwards; otherwise {}. */
function readScripts(cwd) {
  for (let dir = path.resolve(cwd); ; dir = path.dirname(dir)) {
    const file = path.join(dir, 'package.json')
    if (fs.existsSync(file)) {
      try {
        const scripts = JSON.parse(fs.readFileSync(file, 'utf8')).scripts
        return scripts && typeof scripts === 'object' ? scripts : {}
      } catch {
        return {}
      }
    }
    if (path.dirname(dir) === dir) return {}
  }
}

/**
 * The command as it is sent: leading environment assignments and redirections are removed. toLine: shell line (--sequence) or
 * readable form.
 */
function remoteCommandFor(words, toLine) {
  const clean = stripRedirects(words)
  let i = 0
  while (i < clean.length && ENV_ASSIGN_RE.test(clean[i])) i += 1
  return toLine(clean.slice(i))
}

/**
 * Decision of the gate (pure; network through deps.reachable). → null (do not interfere) | { decision: 'deny' | 'warn', message }
 * deps: { computer, host, reachable: () => boolean, tool: path of this tool relative to cwd }
 */
function evaluateGate(input, deps) {
  if (!GATED_TOOLS.includes(input.toolName) || !input.command || input.command.includes(LOCAL_OVERRIDE)) return null
  const config = normalizeConfig(findConfigSection(input.cwd).section)
  const computer = String(deps.computer).toUpperCase()
  if (!config.remoteOnlyComputers.some((c) => c.toUpperCase() === computer)) return null
  const strict = isStrictComputer(config, computer)
  const ctx = { scripts: readScripts(input.cwd), patterns: config.heavyPatterns.map(toPattern), strict }
  const segments = scopedSegments(input.command, input.cwd)
  const heavyAll = segments.map((s) => ({ ...s, reason: heavyReason(s.words, s.dir === null ? ctx : { ...ctx, scripts: readScripts(s.dir) }) })).filter((s) => s.reason)
  const heavy = heavyAll[0]
  if (!heavy) return strict ? devServerWarning(segments.map((s) => s.words), ctx, computer) : null
  if (!deps.reachable()) {
    return {
      decision: 'warn',
      message: `runthere gate: ${heavy.reason}. The remote machine (ssh ${deps.host}) did not answer within ${REACH_TIMEOUT_S} s; the command is running on this computer `
        + `(${computer}). Mention in your report that the remote machine could not be reached and the command ran locally.`,
    }
  }
  if (heavy.reason.includes(INSTALL_LABEL)) return { decision: 'deny', message: installDenyMessage(computer, heavy.reason, deps.tool) }
  const { remote, notes } = remoteSuggestion(heavyAll, { command: input.command, tool: deps.tool, cwd: input.cwd, powershell: input.toolName === 'PowerShell' })
  const localWork = strict
    ? `This computer is strict (runthere.strictComputers): tests, eslint, tsc, builds and package installs always run remotely; only git, small scripts and the dev server run locally. `
      + `A command that changes files (such as eslint --fix) does not bring its changes back when it runs remotely: read the findings there and fix them by hand here.`
    : `Short work that stays local: up to ${MAX_LOCAL_TEST_FILES} named test files, eslint on up to ${MAX_LOCAL_LINT_FILES} named files, git, small scripts.`
  return {
    decision: 'deny',
    message: `runthere gate: this computer (${computer}) does not run heavy work itself (${heavy.reason}); the remote machine `
      + `(ssh ${deps.host}) is available. Run the same work with: ${remote}\n${notes}`
      + `To run several checks (type check, tests, lint), send them together: node ${deps.tool} --sequence '<command 1>' '<command 2>' `
      + `(prepare once, one log entry per command; a failure does not stop the rest, the exit code is the first failure's). `
      + `Run any remaining parts of your command separately. If it says "no connection" (exit ${SSH_CONNECT_FAILED}), try the local command again: the gate checks the connection `
      + `again and lets it through if the remote machine cannot be reached. Exit ${UNKNOWN_EXIT_CODE} means the result is unknown: the run started remotely, look at --history first. ${localWork}`,
  }
}

/**
 * Environment value that cmd carries without quotes: `set NAME=value&& command` (quotes are garbled on the way through PowerShell
 * 5.1).
 */
const PLAIN_ENV_VALUE_RE = /^[\w.:/\\,=+@-]+$/

/**
 * Turns a text into a single argument of a Bash or PowerShell 5.1 command: nothing the shell would expand ($(...), `...`, $NAME, *)
 * is expanded.
 */
function quoteForShell(line, powershell) {
  if (!powershell) return `'${line.replace(/'/g, "'\\''")}'`
  // PowerShell 5.1 does not escape text passed to a program. It drops empty arguments and treats even a single-quoted --% as its own
  // token.
  if (['', '--%'].includes(line)) return `'"${line}"'`
  // It quotes text with spaces itself if the number of " before the space is even: writing inner quotes as "" always keeps the
  // number even
  if (/\s/.test(line)) return psLiteral(line.replace(/(\\*)"/g, '$1$1""').replace(/(\\*)$/, '$1$1'))
  return psLiteral(line.replace(/(\\*)"/g, '$1$1\\"'))
}
/** An argument that stays the same without quotes in both shells (PowerShell splits "-a.b" and "-a:b"). */
const PLAIN_SHELL_ARG_RE = /^(?:[A-Za-z0-9_./][\w./:=-]*|--?[\w=-]+|--[\w][\w./=-]*)$/
/** Arguments → a line that gives the same arguments in that shell (the gate's suggestion can be run as it is). */
const shellLine = (command, powershell) => command.map((arg) => (PLAIN_SHELL_ARG_RE.test(arg) ? arg : quoteForShell(arg, powershell))).join(' ')
/** A character the shell would expand: if it is unquoted in the original command, the suggestion means something different. */
const SHELL_EXPANDS_RE = /[$`*?[{~]/
/** Escaped quotes that splitSegments does not interpret: Bash \' \" , PowerShell '' "" and backtick. */
const escapedQuote = (command, powershell) => (powershell ? /`|[^\s='"](?:''|"")/ : /\\["'`$\s]/).test(command)

const slashes = (file) => file.replace(/\\/g, '/')
/** Relative path, or the full path if that is shorter. */
function shortPath(from, to) {
  const [relative, full] = [path.relative(from, to), path.resolve(to)].map(slashes)
  return relative.length > full.length ? full : relative
}

/**
 * Remote command suggested by the gate: one heavy segment → the same command; several (`tsc && vitest && ...`) → all in one send
 * with `--sequence`.
 * The original folder and environment assignments are kept: the tool runs in the counterpart of the folder it is called from, so
 * `cd` stays in the
 * suggestion and an assignment becomes `set NAME=value&& ...`. Assignments (value not known here, special characters) and folders
 * that cannot be carried over are reported.
 * → { remote, notes }
 */
function remoteSuggestion(heavyAll, { command, tool, cwd, powershell }) {
  const dropped = new Set()
  const lineOf = (s) => {
    const env = Array.from(new Map(s.env))
    env.filter(([, value]) => !PLAIN_ENV_VALUE_RE.test(value)).forEach(([name]) => dropped.add(name))
    const sets = env.filter(([, value]) => PLAIN_ENV_VALUE_RE.test(value)).map(([name, value]) => `set ${name}=${value}&& `).join('')
    return { plain: sets === '', line: sets + remoteCommandFor(s.words, commandLine) }
  }
  const groups = new Map()
  for (const s of heavyAll) groups.set(s.dir, [...(groups.get(s.dir) || []), s])
  const commands = Array.from(groups, ([dir, list]) => {
    const target = dir === null ? cwd : path.resolve(dir)
    const lines = list.map(lineOf)
    const toolHere = dir === null ? slashes(path.resolve(cwd, tool)) : shortPath(target, path.resolve(cwd, tool))
    const run = `node ${shellLine([toolHere], powershell)} --source hook `
      + (lines.length === 1 && lines[0].plain
        ? remoteCommandFor(list[0].words, (words) => shellLine(words, powershell))
        : `--sequence ${lines.map((l) => quoteForShell(l.line, powershell)).join(' ')}`)
    if (target === path.resolve(cwd)) return run
    const relative = shortPath(cwd, target)
    const place = /[^\w./:@+-]/.test(relative) ? quoteForShell(relative, powershell) : relative
    if (powershell) return `Push-Location ${place}; ${run}; Pop-Location`
    return `(cd ${place} && ${run})`
  })
  const notes = [
    ...(dropped.size ? [`Environment assignment not carried over: ${Array.from(dropped).join(', ')} (its value is not known here or contains special characters). If needed: --sequence 'set NAME=value&& <command>'.\n`] : []),
    ...(heavyAll.some((s) => remoteCommandFor(s.words, (words) => words.some((w) => SHELL_EXPANDS_RE.test(w))))
      ? ['$, `, *, ?, [, {, ~ in the suggestion are plain text, the shell does not expand them. If your command relied on that (variable, file pattern), write the expanded form.\n'] : []),
    ...(escapedQuote(command, powershell) ? ['The escaped quotes in your command could not be fully resolved: compare the arguments in the suggestion with your command.\n'] : []),
    ...(groups.has(null) ? ['The folder used in your command could not be determined: run the suggestion from that folder (the tool runs in the counterpart of the folder it is called from).\n'] : []),
  ].join('')
  return { remote: commands.join('\n'), notes }
}

/**
 * Instead of installing packages on a strict computer: link the main worktree's node_modules, or leave the install to the remote
 * machine.
 */
function installDenyMessage(computer, reason, tool) {
  return `runthere gate: this computer (${computer}) is strict; ${reason} is not done here. If the dependency files are the same as in the main worktree, `
    + `link its node_modules: node ${tool} --link-deps . If they differ, do not install locally: run tests, eslint and tsc remotely `
    + `(node ${tool} --source hook <command>), packages are installed there. If a new package must be added here, use ${LOCAL_OVERRIDE} and say why.`
}

/** A dev server on a strict computer is not blocked, only warned about; null if there is none. */
function devServerWarning(segments, ctx, computer) {
  const dev = segments.map((words) => devServerReason(words, ctx)).find(Boolean)
  if (!dev) return null
  return {
    decision: 'warn',
    message: `runthere: a dev server puts load on this computer (${computer} is strict; ${dev}). Not blocked; stop it when you are done, tests/eslint/tsc run remotely.`,
  }
}

/** Output for the PreToolUse hook. deny → the command does not run and the agent gets the reason; warn → only a notice. */
function gateOutput(result) {
  if (result.decision === 'deny') {
    return JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: result.message } })
  }
  return JSON.stringify({ systemMessage: result.message, hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: result.message } })
}

/** Is the remote machine reachable over ssh (connect within REACH_TIMEOUT_S s, plus a margin in total)? */
function isReachable(host) {
  // The gate asks on every heavy command: no network scan (only cache and name lookup), at most QUICK_FIND_TIMEOUT_MS
  const extra = hostOptions(true)
  if (addressMissing) return false
  const res = spawnSync('ssh', ['-o', `ConnectTimeout=${REACH_TIMEOUT_S}`, '-o', 'BatchMode=yes', ...extra, host, 'exit 0'], {
    stdio: 'ignore', timeout: REACH_TIMEOUT_S * MS_PER_S + REACH_GRACE_MS, windowsHide: true,
  })
  return res.status === 0
}

/** Hook mode: never throws; on an error it does not interfere and writes one line to stderr. */
function runGate() {
  let raw = ''
  process.stdin.setEncoding('utf8')
  process.stdin.on('data', (d) => {
    raw += d
  })
  process.stdin.on('end', () => {
    try {
      const input = parseGateInput(raw)
      const tool = toolPath(input.cwd || process.cwd())
      const deps = { computer: gateComputer(), host: hostName(), reachable: () => isReachable(hostName()), tool }
      const result = input.toolName ? evaluateGate(input, deps) : null
      if (result) process.stdout.write(gateOutput(result))
    } catch (e) {
      process.stderr.write(`runthere gate: ${e && e.message}\n`)
    }
  })
}

/** Path of this tool relative to cwd (for hints). */
const toolPath = (cwd) => path.relative(cwd, __filename).replace(/\\/g, '/')

// ---------- Routing and dependency link ----------

/**
 * Is the computer of cwd strict (settings are searched from cwd upwards); invalid settings count as not strict, with a warning, so
 * that work is not stopped.
 */
function strictHere(cwd) {
  try {
    return isStrictComputer(normalizeConfig(findConfigSection(cwd).section), gateComputer())
  } catch (e) {
    console.error(`runthere: settings could not be read (${e.message}); the command runs locally`)
    return false
  }
}

/** Runs a program other than node; the shell does not interpret the arguments. */
function spawnLocalCommand(command, options) {
  if (!IS_WINDOWS) return spawnSync(command[0], command.slice(1), options)
  assertTransportable(command)
  const line = commandLine(command, { percent: PERCENT_INLINE })
  assertLineFits(line)
  return spawnSync('cmd.exe', ['/d', '/v:off', '/s', '/c', `"${line}"`], { ...options, windowsVerbatimArguments: true })
}

/**
 * Runs the command on this computer (stdin: input or inherited); returns the command's exit code. node directly, anything else
 * through cmd on Windows (npx is a .cmd), arguments escaped.
 */
function runLocal(command, input) {
  const stdio = [input === null ? 'inherit' : 'pipe', 'inherit', 'inherit']
  const options = { stdio, input: input === null ? undefined : input, windowsHide: true }
  const res = programName(command[0]) === 'node'
    ? spawnSync(process.execPath, command.slice(1), options)
    : spawnLocalCommand(command, options)
  if (res.error) {
    console.error(`runthere: command could not be started: ${res.error.message}`)
    return INFRA_EXIT_CODE
  }
  return res.status === null ? INFRA_EXIT_CODE : res.status
}

/** When this process started (epoch ms): the time measurement includes the start of node. */
const processStartMs = () => Math.round(performance.timeOrigin)

/** Runs the command remotely with this tool in a child process. → { code, noConnection: no connection at all (explicit mark) } */
function remoteChild(args, stdin) {
  const stateFile = path.join(os.tmpdir(), `runthere-state-${process.pid}-${crypto.randomBytes(SEND_ID_RANDOM_BYTES).toString('hex')}`)
  // The child process handles Ctrl+C: if this process ended first, Windows would close the child too and the remote run could not be
  // cancelled
  process.on('SIGINT', () => undefined)
  try {
    const res = spawnSync(process.execPath, [__filename, ...args], {
      cwd: process.cwd(), stdio: [stdin === null ? 'inherit' : 'pipe', 'inherit', 'inherit'], input: stdin === null ? undefined : stdin,
      env: { ...process.env, [STATE_FILE_ENV]: stateFile, [START_ENV]: String(processStartMs()) },
    })
    return { code: res.status === null ? INFRA_EXIT_CODE : res.status, noConnection: readTextFile(stateFile) === NO_CONNECTION_STATE }
  } finally {
    fs.rmSync(stateFile, { force: true })
  }
}

/**
 * --route: on a strict computer the command runs remotely (with this tool, same source and stdin); otherwise locally. If on a strict
 * computer the remote machine does not answer
 * within REACH_TIMEOUT_S s or no connection is made at all, the command runs locally with a warning. A run that started remotely is
 * not repeated
 * locally: the command's own 255 and an unknown result (UNKNOWN_EXIT_CODE) are returned as they are.
 * deps (for testing): { strict, reachable, remote → { code, noConnection }, local }; defaults: real checks and runs.
 */
function routeRun(opts, deps = {}) {
  const input = opts.input ? fs.readFileSync(0) : null
  const strict = deps.strict ?? strictHere(process.cwd())
  if (opts.collect && !strict) console.error('runthere: the command runs locally; --collect is not needed, the result files are already in this folder')
  if (!strict) return (deps.local || runLocal)(opts.command, input)
  const reachable = deps.reachable || (() => isReachable(hostName()))
  if (reachable()) {
    const args = ['--source', opts.source || 'manual', ...(opts.name ? ['--name', opts.name] : []), ...(opts.input ? ['--stdin'] : []),
      ...(opts.minutes === undefined ? [] : ['--timeout', String(opts.minutes)]), ...(opts.grace === undefined ? [] : ['--grace', String(opts.grace)]),
      ...[...(opts.collect || []), ...(opts.collectInner || [])].flatMap((p) => ['--collect', p]), ...(opts.allowSecrets || []).flatMap((p) => ['--allow-secret', p]), '--', ...opts.command]
    console.log(`runthere: ${gateComputer()} is a strict computer; the command runs on the remote machine (source ${opts.source || 'manual'})`)
    const { code, noConnection } = (deps.remote || remoteChild)(args, input)
    if (!noConnection) return code
  }
  console.error(`runthere: WARNING: ${gateComputer()} is a strict computer, but the remote machine (ssh ${hostName()}) did not answer within ${REACH_TIMEOUT_S} s; `
    + "the command runs on this computer instead.")
  return (deps.local || runLocal)(opts.command, input)
}

/** Digest of a file, or '-' (missing): comparison of dependency files. */
function fileDigest(dir, rel) {
  const file = path.join(dir, rel)
  return fs.existsSync(file) ? crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex') : '-'
}

/** The main worktree (first entry of git worktree list). */
function mainWorktree(cwd) {
  const first = git(['worktree', 'list', '--porcelain'], { cwd }).split(/\r?\n/).find((l) => l.startsWith('worktree '))
  return path.resolve(first ? first.slice('worktree '.length) : git(['rev-parse', '--show-toplevel'], { cwd }))
}

/**
 * --link-deps: if a worktree has no node_modules and its dependency files ("runthere.dependencyFiles") are the same as in the main
 * worktree, the main worktree's
 * node_modules is linked with a junction. → { code, message }
 * Caution: deleting a linked worktree with `git worktree remove` or `rm -rf` can delete the main worktree's packages; remove the
 * link first (rmdir node_modules).
 */
function linkDependencies(cwd) {
  const root = path.resolve(git(['rev-parse', '--show-toplevel'], { cwd }))
  const main = mainWorktree(cwd)
  const nm = path.join(root, 'node_modules')
  const mainNm = path.join(main, 'node_modules')
  if (root === main) return { code: 0, message: 'this is the main worktree; there is nothing to link' }
  if (fs.existsSync(nm)) return { code: 0, message: `node_modules already exists (${nm}); left alone` }
  if (!fs.existsSync(mainNm)) return { code: 1, message: `the main worktree has no node_modules (${mainNm}); do not install locally, tests/eslint/tsc run remotely and packages are installed there` }
  const config = normalizeConfig(findConfigSection(root).section)
  const differ = config.dependencyFiles.filter((f) => fileDigest(root, f) !== fileDigest(main, f))
  if (differ.length) {
    return { code: 1, message: `dependency files differ from the main worktree (${differ.join(', ')}); not linked. There is no need to install locally: tests/eslint/tsc run remotely and packages are installed there` }
  }
  fs.symlinkSync(mainNm, nm, 'junction')
  return { code: 0, message: `node_modules linked to the main worktree (${mainNm}). Remove the link (rmdir node_modules) before deleting this worktree` }
}

/**
 * --history / --show-output: read from the log on the remote machine; no repository needed. --raw: all lines (no limit unless --limit is
 * given), no table.
 */
function showLog(opts) {
  const limit = opts.raw && opts.limit === undefined ? null : opts.limit || HISTORY_DEFAULT
  const script = opts.output === undefined ? buildHistoryScript(opts.computer, limit) : buildOutputScript(opts.output)
  const res = runPowerShell(script, true)
  if (res.status === SSH_CONNECT_FAILED) failNoConnection()
  if (res.status !== 0) fail(`run log on the remote machine could not be read: ${(res.stderr || '').trim()}`)
  if (opts.raw && opts.output === undefined) {
    process.stdout.write(String(res.stdout || '').split(/\r?\n/).filter((l) => l.startsWith('{')).map((l) => `${l}\n`).join(''))
    process.exit(0)
  }
  if (opts.output === undefined) {
    const runs = parseHistory(res.stdout).slice(0, opts.limit || HISTORY_DEFAULT)
    console.log(formatHistory(runs, toolPath(process.cwd())))
    process.exit(0)
  }
  const found = parseOutputResponse(res.stdout)
  if (!found) fail(`no output for run "${opts.output}" (removed because it is old, or a wrong ID; see --history)`, USAGE_EXIT_CODE)
  console.log(`runthere: ${found.file} (last ${OUTPUT_TAIL_LINES} lines, secrets masked)\n`)
  process.stdout.write(found.text)
  process.exit(0)
}

/**
 * Start of the time measurement: the start passed by a routing process (the time in between is the probe stage), otherwise the start
 * of this process.
 */
function startTimer() {
  const own = processStartMs()
  const routed = Number(process.env[START_ENV])
  if (!routed || routed > own) return jobTimer(own)
  return jobTimer(routed, Date.now, { probe: (own - routed) / MS_PER_S })
}

/** Result of a cancellation → message. */
const CANCEL_TEXT = Object.freeze({
  closed: "run and its processes stopped on the remote machine",
  notStarted: 'run withdrawn before it started',
  over: 'the run had already finished; its result is in the log',
  notKnown: "no answer from the remote machine; the run will be stopped there when the grace period ends",
})

/** Last message of a run (stderr): an unknown result and the command's own 255 are stated clearly; the total ends when ssh returns. */
function reportOutcome({ code, state, cancelled, dropped, interrupted }, { id, timer, config }) {
  const tool = toolPath(process.cwd())
  if (dropped && !interrupted) console.error(`runthere: the command finished (exit ${code}) and the connection was lost afterwards; the result is valid`)
  if (state === 'unknown') {
    console.error(`runthere: RESULT UNKNOWN (exit ${code}): the run started (or may have started) on the remote machine, but its end was not reported (connection lost). `
      + `It continues there for at most ${config.disconnectGraceSeconds} s and is then stopped; if it finishes in that time, its result is written to the log. It was not run again locally. See: node ${tool} --history, node ${tool} --show-output ${id}`)
  }
  if (state === 'infra') console.error(`runthere: the run did not start on the remote machine (exit ${code}): the connection ended while it was being sent or started; you can try again`)
  if (state === 'cancelled') console.error(`runthere: CANCELLED (exit ${code}): ${CANCEL_TEXT[cancelled]}. See: node ${tool} --history`)
  if (state === 'finished' && code === TIMEOUT_EXIT_CODE) {
    console.error(`runthere: exit ${code}: the run exceeded its time limit (${config.timeoutMinutes} min) and was stopped, or this is the command's own code; --history shows which. `
      + 'For longer work: --timeout <min> or runthere.json → "runthere.timeoutMinutes"')
  }
  if (state === 'finished' && code === SSH_CONNECT_FAILED) console.error(`runthere: ${code} is the command's own exit code (not a connection error)`)
  const total = Math.round((Date.now() - timer.startMs) / 100) / 10
  console.error(`runthere: total ${String(total)} s (until ssh returned; stages: node ${tool} --history)`)
}

async function main() {
  let opts
  try {
    opts = parseArgs(process.argv.slice(2))
  } catch (e) {
    // The usage text would push the reason off the screen
    fail(`${e.message} (options: --help)`, USAGE_EXIT_CODE)
  }
  if (opts.help) {
    console.log(USAGE)
    process.exit(0)
  }
  if (opts.hook) return runGate()
  if (opts.history || opts.output !== undefined) return showLog(opts)
  if (opts.audit) {
    process.exitCode = runAudit(process.cwd())
    return
  }
  if (opts.connect) {
    try {
      process.exitCode = runConnect(opts, process.cwd())
    } catch (e) {
      if (e.exitCode !== undefined) fail(e.message, e.exitCode)
      // An unexpected file error carries the personal full path
      e.message = String(e.message).split(os.homedir()).join('~')
      throw e
    }
    return
  }
  if (opts.route && !opts.preview) {
    try {
      process.exit(routeRun(opts))
    } catch (e) {
      fail(e.message, USAGE_EXIT_CODE)
    }
  }
  if (opts.deps) {
    try {
      const { code, message } = linkDependencies(process.cwd())
      console.log(`runthere: ${message}`)
      process.exit(code)
    } catch (e) {
      fail(`could not link: ${e.message}`)
    }
  }
  const timer = startTimer()
  const cwd = process.cwd()
  let commands
  let subDir
  let config
  let folder
  let url
  let repoRoot
  const inputFile = inputFileName()
  try {
    if (!opts.sequence) assertTransportable(opts.command)
    subDir = remoteSubDir(git(['rev-parse', '--show-prefix'], { cwd }))
    commands = opts.sequence ? opts.command : [argvJob(opts.command, ...(opts.input ? [` < ${inputPathFrom(subDir, inputFile)}`, ` < ${inputPathFrom(subDir)}`] : []))]
    for (const job of commands) assertLineFits(job.line ?? job)
    repoRoot = repoRootOf(cwd)
    config = withRunLimits(normalizeConfig(findConfigSection(repoRoot).section), opts)
    folder = projectFolder(cwd, config)
    url = config.fetchOrigin ? originFetchUrl(originUrl(cwd)) : null
  } catch (e) {
    fail(e.message, USAGE_EXIT_CODE)
  }
  if (opts.check) {
    checkRemoteShell()
    const res = runPowerShell(buildCheckScript(folder, url, config), false)
    if (res.status === SSH_CONNECT_FAILED) failNoConnection()
    process.exit(res.status === null ? INFRA_EXIT_CODE : res.status)
  }
  const branch = git(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd })
  const name = copyName(computerName(), opts.name, branch)
  const allow = [...config.allowSecrets, ...(opts.allowSecrets || [])]
  if (!process.env[PREVIEW_WORKER_ENV]) cleanStalePreviews()
  if (opts.preview) {
    if (!process.env[PREVIEW_WORKER_ENV]) process.exit(await runPreview())
    readOnlyRun = true
    const { seen, read } = remoteReader()
    console.log(formatPreview(previewSend(cwd, folder, name, url, { known: read, allow }), { folder, seen, allow, limits: config }))
    process.exit(0)
  }
  const stdin = opts.input ? fs.readFileSync(0) : null
  assertNothingSecretPending(cwd, allow)
  const sha = withGitRetry(() => snapshotCommit(cwd))
  timer.mark('snapshot')
  let clock = null
  const { bundleFile, bundleRef, transfer } = sendSnapshot(cwd, folder, name, sha, url, {
    allow,
    limits: config,
    onClock: (c) => {
      clock = c
      timer.mark('state')
    },
  })
  cleanStaleSends(cwd)
  const strict = isStrictComputer(config, gateComputer())
  const id = runId()
  const head = git(['rev-parse', 'HEAD'], { cwd })
  const meta = { id, branch, dirty: sha !== head, transfer, source: opts.source || 'manual', strict }
  timer.mark('transfer')
  if (subDir) console.log(`runthere: the command will run in a subfolder: ${subDir}`)
  const collect = planCollect(opts, config, folder, id, repoRoot)
  const token = crypto.randomBytes(MARK_TOKEN_BYTES).toString('hex')
  const script = buildRemoteScript({ folder, name, sha, bundleFile, bundleRef, commands, config, meta, line: branchLine(branch, head), subDir, stdin, inputFile, beat: token, timing: senderTiming(timer, clock), collect })
  const outcome = await runJob(script, token)
  if (outcome.state === NO_CONNECTION_STATE) failNoConnection()
  reportOutcome(outcome, { id, timer, config })
  if (collect) await fetchResults(outcome, collect, config).catch((e) => console.error(`runthere: WARNING: result files could not be collected (${e.message}); the command's exit code is unchanged`))
  process.exit(outcome.code)
}

if (require.main === module) {
  if (process.argv[2] === ADDRESS_FLAG) findAddressCli(process.argv.includes(QUICK_FLAG)).catch((e) => console.error(`runthere: address lookup failed: ${e.message}`)).finally(() => process.exit(0))
  else {
    // An error of the tool itself must not look like a failed test: 125, not 1
    main().catch((e) => fail(`tool error, not the command's result (local git or connection): ${gitErrorText(e)}`))
  }
}

module.exports = {
  DEFAULT_CONFIG, INFRA_EXIT_CODE, LOW_DISK_GB, SNAPSHOT_REF_PREFIX, SEND_REF_PREFIX, UNKNOWN_EXIT_CODE, TIMEOUT_EXIT_CODE, CANCEL_EXIT_CODE, WORK_DIR_SUFFIX,
  parseArgs, sanitizeName, workName, copyName, quoteCmdArg, commandLine, displayLine, argvJob, assertTransportable, MAX_COMMAND_LINE, assertLineFits, psLiteral, repoNameFromRemote, normalizeConfig, findConfigSection,
  OUTPUT_TAIL_LINES, maskSecrets, asciiText, runId, logRecordBase, buildHistoryScript, buildOutputScript, parseHistory, formatHistory,
  formatDuration, parseOutputResponse, SECRET_PATTERNS, SELF_DELETE_PS, withdrawCommand, cancelCommand,
  remoteLayout, slotPrefix, computerName, buildKnownRefsScript, buildCheckScript, originFetchUrl, parseKnownRefs, buildRemoteScript, snapshotCommit, hiddenLocalPaths, createBundle, sendSnapshot, previewSend, snapshotChanges, newSecretFiles, committedSecretFiles, isSecretName, isAllowed, pendingNewFiles, branchLine, downloadResults, sendPackageCommand, dropPackageCommand, resultNote, cleanStaleSends, cleanStalePreviews,
  jobTimer, senderTiming, parseRemoteClock, remoteCommand, runMarked, jobOutcome,
  splitCommand, heavyReason, evaluateGate, gateOutput, parseGateInput, LOCAL_OVERRIDE, MAX_LOCAL_TEST_FILES,
  devServerReason, isStrictComputer, withGitRetry, routeRun, linkDependencies, INPUT_FILE, projectFolder,
  parseSshHostname, parseSshPort, isSameMachine, locateHost, scanCandidates, pickAddress, remoteSubDir, inputPathFrom, resultPaths, entryParts, unpackResults, resultsDir, BASE_MARK, pickHost, hostName, DEFAULT_HOST,
  AUDIT_IDS, formatAudit, auditExitCode, buildAuditScript, readAuditAnswer, clockSkewSeconds, nodeFinding, loginShell, AUDIT_READER, repoFinding,
  parseTarget, checkedAlias, parseResolved, aliasState, findAliasBlock, aliasBlock, blockBytes, replaceHostName, parsePublicKey, buildKeyScript, unsafeKeyFileText, remoteKeyCommand, parseKeyAnswer, loginOutcome, isYes, formatConnectPlan, CONNECT_MARKER,
}
