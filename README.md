# runthere

[Turkish version](README.tr.md)

`runthere` runs a command on a second computer on your local network. That can be your tests, a type check or a build.

It sends your Git working tree as it is now, including changes you have not committed. You see the output and the exit code in your own terminal.

The whole tool is a single Node.js file with no dependencies.

**Status:** the automated tests passed, and so did two short trials between two Windows 10 computers. The tool has not been used in other setups yet, see [Tested and untested environments](#tested-and-untested-environments).

```sh
node ../runthere/runthere.cjs npx tsc --noEmit
```

## Quick start

There are two computers: the **sending computer**, where you work, and the **remote machine**, which runs the command.

The script `setup-remote.ps1` prepares the remote machine, and `--setup` then connects your computer to it.

Read the script before you run it. If you prefer to do the steps by hand, see [Manual setup](#manual-setup).

**What has been tried.** Unless noted, the trials used an earlier version of this release and ran on GitHub's temporary Windows Server machines. There, one machine was both sides.

- On Server 2022 and 2025, `--setup`, the permissions of the key file, login by alias and `--doctor` passed with an administrator account. A real run that returned its exit code passed too. A program, not a person, typed the password into a pseudo-terminal.
- On Server 2022, `setup-remote.ps1` did a first installation from scratch.
- Server 2025 already comes with the SSH server, and setup passed from that state. Removing the server and installing it again did not finish within the 7-minute limit.
- A standard account was tried on a separate Windows 10 computer, with an earlier version and a small program in front of `ssh`. A scan looked for the password in files, but it could not read 6 locked files.
- With this version, a person ran `--setup` with an administrator account between two Windows 10 computers. They typed the password themselves, setup finished, and login then worked without a password.

**Not tried:** the firewall rule between two separate machines, and a first installation on Windows 10 or 11. There the script has run only with `-WhatIf`, and on a computer that needed no change.

**Added after these trials and checked only by automated tests:**

- There is a shared key file for administrators, and a key in it gives access to every administrator account on that machine. `setup-remote.ps1` and `--setup` tell you this before you approve.
- If the file is not empty, both check who controls it. When an account that is not an administrator owns it or can write to it, they stop and leave it untouched. `setup-remote.ps1` checks this when you pass `-PublicKeyFile`.
- `setup-remote.ps1` stops if a firewall rule blocks the connection. It also stops at a disabled rule that allows addresses outside the local network.

**1. On the remote machine, download the script and read it.**

```powershell
Invoke-WebRequest -UseBasicParsing -Uri https://raw.githubusercontent.com/koray-f/runthere/main/setup-remote.ps1 -OutFile setup-remote.ps1
notepad .\setup-remote.ps1
```

**2. On the remote machine, look at the plan first.** With `-WhatIf` the script only reads and shows the plan.

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\setup-remote.ps1 -WhatIf
```

Then open PowerShell as administrator, go to the same folder and run:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\setup-remote.ps1
```

The script shows the plan again and asks before it changes anything. `-Yes` skips the question.

It only changes what is missing:

- It installs the OpenSSH server, which is an optional Windows feature.
- It allows SSH (port 22) from the local subnet. If a rule is already narrower, it does not add addresses to it. Your active network may be marked "Public". If the script then creates or narrows the rule, the rule covers that profile too, and the script tells you.
- It makes Windows PowerShell the login shell. **This affects every SSH login on that machine.**
- It starts the SSH service and sets it to start automatically.
- It adds your public key, if you pass one with `-PublicKeyFile`.

It does not change whether SSH accepts passwords. It does not install Git or Node.js, but it tells you if one is missing.

At the end it prints the command for the sending computer and the fingerprint of the remote machine. If it changed something, it also prints the commands that undo the changes and saves them in `C:\ProgramData\ssh\runthere-undo-<date>-<time>.txt`.

Exit code 0 means done, 1 means an error and 2 means not approved.

**3. On the sending computer, run the command that the script printed.** Use a PowerShell or `cmd` window, because `ssh` may ask questions.

```sh
node ../runthere/runthere.cjs --setup <account>@<address>
```

It shows a plan and asks first. Then it creates an SSH key if you have none, puts the public key on the remote machine and adds the alias to `~/.ssh/config`.

If the account is an administrator, the key gives access to every administrator account on that machine.

Only `ssh` asks for the password, and the tool does not read or store it. Nothing appears on the screen while you type.

At the first connection `ssh` shows a fingerprint. Continue only if it matches the one the script printed.

`--dry-run` shows the plan and changes nothing, while `--yes` approves the plan without asking.

**4. Check the setup.** `--setup` already runs this check at the end. To run it again later, do it inside your repository:

```sh
node ../runthere/runthere.cjs --doctor
```

**Account without a password.** Windows does not let such an account log in over SSH with a password, so do this:

1. On the sending computer, first create a key named `runthere_ed25519` with the `ssh-keygen` command in [step 2 of the manual setup](#2-ssh-key).
2. Copy only the `.pub` file to the remote machine.
3. Pass it to the script:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\setup-remote.ps1 -PublicKeyFile .\runthere_ed25519.pub
```

Then run `--setup` as above.

## When it helps

- You want to run heavy tests and builds on a second Windows computer on the same network.
- You want to check changes before you commit or push them.
- You work in several Git worktrees and want to check each of them.

## When it does not help

- The command has to change your local files, because changes made on the remote machine stay there.
- The command needs an interactive terminal.
- The remote machine runs Linux or macOS, because only Windows is supported there.
- The two computers are not on the same local network, because use over the internet is not supported.

## Requirements

**Sending computer**

- Node.js 18 or later
- Git
- OpenSSH client (`ssh` and `scp`)
- A Git repository with at least one commit

**Remote machine**

- Windows with an OpenSSH server
- Windows PowerShell as the SSH login shell
- SSH login with a key that works without a prompt
- Git and the tools your project needs. The default settings use Node.js and npm.

See [Tested and untested environments](#tested-and-untested-environments) before you start.

## Manual setup

**The commands in steps 1 and 2 have not been run in this form on any computer.** Step 1 and the last block of step 2 need administrator rights and change system settings. Read them before you run them.

### 1. SSH server on the remote machine

Skip this step if the machine already meets the requirements. If not, open PowerShell as administrator on the remote machine.

The first block installs the OpenSSH server and then checks the firewall rule. If there is no rule, it creates one that allows connections only from the local subnet. An existing rule is only shown.

```powershell
$cap = Get-WindowsCapability -Online | Where-Object Name -like 'OpenSSH.Server*' | Select-Object -First 1
Add-WindowsCapability -Online -Name $cap.Name

$name = 'OpenSSH-Server-In-TCP'
$rule = Get-NetFirewallRule -Name $name -ErrorAction SilentlyContinue
if ($rule) {
  $rule | Format-List Name, Enabled, Direction, Action, Profile
  $rule | Get-NetFirewallPortFilter | Format-List Protocol, LocalPort
  $rule | Get-NetFirewallAddressFilter | Format-List RemoteAddress
} else {
  New-NetFirewallRule -Name $name -DisplayName 'OpenSSH Server (sshd)' -Direction Inbound -Protocol TCP -LocalPort 22 -Action Allow -Profile Private,Domain -RemoteAddress LocalSubnet
}
```

A new rule works only on private and domain networks. If `Get-NetConnectionProfile` shows the active network as `Public`, SSH connections stay blocked. If you trust that network, mark it as private: `Set-NetConnectionProfile -InterfaceAlias '<InterfaceAlias>' -NetworkCategory Private`

If the block showed a rule, the installation or someone else created it. Check these points before you go on:

- The rule must be `Inbound`, `Allow`, `TCP` and port 22. If it is not, it was made for something else or it blocks SSH, so find out why before you change it.
- `RemoteAddress` is `Any`: any address that reaches the machine may connect. This command limits the rule to the local subnet: `Set-NetFirewallRule -Name OpenSSH-Server-In-TCP -RemoteAddress LocalSubnet`
- `RemoteAddress` lists addresses: leave it, because `LocalSubnet` could let in more computers than the list. Just check that the sending computer is on it.
- `Profile` does not include the type of the active network: the rule has no effect there. `Get-NetConnectionProfile` shows the type. Adding a profile widens the rule, so add `Public` only on a network you trust.
- `Enabled` is `False`: turn the rule on with `Enable-NetFirewallRule -Name OpenSSH-Server-In-TCP`, but only after its addresses are right.

Then make PowerShell the login shell and start the server:

```powershell
if (-not (Test-Path 'HKLM:\SOFTWARE\OpenSSH')) { New-Item -Path 'HKLM:\SOFTWARE\OpenSSH' }
New-ItemProperty -Path 'HKLM:\SOFTWARE\OpenSSH' -Name DefaultShell -PropertyType String -Force `
  -Value "$env:WINDIR\System32\WindowsPowerShell\v1.0\powershell.exe"

Set-Service sshd -StartupType Automatic
Restart-Service sshd
```

The login shell setting applies to every SSH login on that machine.

### 2. SSH key

Create a key on the sending computer and print its public part. `runthere` cannot answer a passphrase prompt, so use a key without a passphrase or one loaded in an SSH agent.

```sh
ssh-keygen -t ed25519 -f "$HOME/.ssh/runthere_ed25519"
cat "$HOME/.ssh/runthere_ed25519.pub"
```

On the remote machine, add the printed line to a file. Which file depends on the account you log in with:

- Standard account: `%USERPROFILE%\.ssh\authorized_keys`
- Administrator account: `C:\ProgramData\ssh\administrators_authorized_keys`. **A key in this file gives access to every administrator account on that machine.** Use a standard account if you want narrower access.

The file may not end with a line break, so the commands below add one first. Otherwise the new key would join the line before it.

For a standard account, sign in to the remote machine with that account and run this in PowerShell:

```powershell
$file = "$env:USERPROFILE\.ssh\authorized_keys"
New-Item -ItemType Directory -Force (Split-Path $file)
if ((Test-Path $file) -and (Get-Content -Raw $file) -match '[^\n]\z') { Add-Content -Path $file -Value '' -Encoding ascii }
Add-Content -Path $file -Value '<printed line>' -Encoding ascii
```

For an administrator account, open PowerShell as administrator. The file may already contain keys, so first look at the keys, the owner and the permissions:

```powershell
$file = "$env:ProgramData\ssh\administrators_authorized_keys"
if (Test-Path $file) { Get-Content $file; Get-Acl $file | Format-List Owner, AccessToString }
```

Before you go on, delete every key you do not know. Be especially careful if an account that is not an administrator owns the file or may write to it. That account could have added a key.

Then add your key and lock the permissions:

```powershell
$file = "$env:ProgramData\ssh\administrators_authorized_keys"
if ((Test-Path $file) -and (Get-Content -Raw $file) -match '[^\n]\z') { Add-Content -Path $file -Value '' -Encoding ascii }
Add-Content -Path $file -Value '<printed line>' -Encoding ascii
icacls $file /setowner '*S-1-5-32-544'
icacls $file /inheritance:r /grant '*S-1-5-32-544:F' /grant '*S-1-5-18:F'
icacls $file
```

The last command lists who has access. Only `NT AUTHORITY\SYSTEM` and `BUILTIN\Administrators` should be there. On a Windows in another language these names are translated. Remove any other account with `icacls $file /remove '<account>'`.

### 3. SSH alias on the sending computer

Add a block to `~/.ssh/config`. `runthere` uses the alias `runthere`. The environment variable `RUNTHERE_HOST` can name another one.

```
Host runthere
  HostName 192.0.2.10
  User builder
  IdentityFile ~/.ssh/runthere_ed25519
  IdentitiesOnly yes
```

`192.0.2.10` and `builder` are examples, so use the IPv4 address and the account name of the remote machine. On that machine, `ipconfig` shows the address. `whoami` shows the account name after the backslash.

Connect once by hand and confirm the host key. To check it first, run `ssh-keygen -lf C:\ProgramData\ssh\ssh_host_ed25519_key.pub` on the remote machine and compare the fingerprint. The command below also shows whether Git and Node.js are available in the SSH session.

```sh
ssh runthere "git --version; node --version"
```

### 4. The tool

There is no package to install. Take `runthere.cjs` from this repository, put it in any folder and call it with `node`.

The examples assume that the folder `runthere` is next to your project folder, for example `~/projects/runthere` and `~/projects/app`.

## First run

By default, packages are installed with `npm ci`, which needs a `package-lock.json`. If your project has none, set `install` and `dependencyFiles` in `runthere.json` first. If it needs no packages, use `"install": []`. See [Settings](#settings).

Run these commands inside your repository.

```sh
node ../runthere/runthere.cjs --doctor
node ../runthere/runthere.cjs --check
node ../runthere/runthere.cjs --dry-run
node ../runthere/runthere.cjs node --version
```

The answer to `--check` starts with a line like this:

```
runthere: REMOTE-PC, free disk 210 GB, main copy C:\...\app : missing (created by the first run)
```

- `--check` tests the connection and the login shell. Then it reports the free disk space and whether the main copy of the project exists (a clone that the tool keeps there). It also reports whether the remote machine can reach `origin` and which processes earlier runs left behind.

  It does not run a project command. To do its check it uploads a temporary script that deletes itself, and it changes no run and no work copy.
- `--dry-run` shows what the next send would contain: uncommitted files, commits and package size. It also shows whether the secret file check or the size limit would stop the send. It sends no files and runs no project command. The exit code is 0 even if the send would be stopped.
- The first real run sends the full Git history, creates the main copy and installs packages. Commands run in separate work copies next to it. Later runs send only the commits that the remote machine does not have.
- If `node --version` works, use your own check instead, for example `npx tsc --noEmit`.

### Setup check

`--doctor` tells you whether you are ready to send runs.

- On your computer it checks Node.js, Git, `ssh`, the repository, the settings, the SSH alias and the connection.
- On the remote machine it checks the login shell, Windows PowerShell, Git, Node.js, free disk space, the clock difference, the main copy and access to `origin`.

How to read the output:

- Each check prints one line: `OK`, `WARNING`, `ERROR` or `SKIPPED`, then an ID and a text. A line that starts with `what to do:` can follow. The last line starts with `summary:`.
- The IDs are fixed, and each one appears exactly once in every run.
- Exit code 0: no error (there may be warnings).
- Exit code 125: an error or an incomplete answer. Also if the connection attempt times out or `ssh` cannot be started.
- Exit code 255: `ssh` reports that it cannot connect.

It takes no command and also works outside a repository.

It writes nothing on either computer. It uploads no script file, locks no work copy and adds nothing to the run log. It also leaves the address cache and `known_hosts` as they are.

An unknown host key is not accepted. PowerShell itself may keep its own files when it starts as the login shell.

Because nothing is written, write access on the remote machine is not tested. `remote.write` is always `SKIPPED`.

## Daily use

Options go before the command. You can put `--` between them.

When you run one command, it starts in the folder on the remote machine that matches your current folder.

```sh
node ../runthere/runthere.cjs npx vitest run
```

You can run several checks with one send. Each argument is one `cmd.exe` command line, and if one fails, the others still run. The exit code is that of the first failure.

```sh
node ../runthere/runthere.cjs --sequence "npx tsc --noEmit" "npx vitest run" "npx eslint ."
```

You can bring result files back. They are copied to `~/runthere-results/<project>/<run ID>`, even if the command fails. Only files written during this run are collected.

```sh
node ../runthere/runthere.cjs --collect coverage npx vitest run --coverage
```

Set a time limit in minutes.

```sh
node ../runthere/runthere.cjs --timeout 20 npm run build
```

You can look at recent runs from all sending computers and read the last lines of one output. The run ID is in the last column of `--history`.

```sh
node ../runthere/runthere.cjs --history --limit 10
node ../runthere/runthere.cjs --show-output <run ID>
```

Press Ctrl+C to cancel, and the run stops on the remote machine too. If the remote machine cannot be reached just then, the run stops there after the `--grace` time.

When the command or the whole sequence ends, processes it left running are closed.

### Options

| Option | Meaning |
|---|---|
| `--doctor` | Check whether you are ready to send runs. Changes nothing. |
| `--setup [<account>@<address>]` | Connect this computer to the remote machine: SSH key, SSH alias, setup check. Shows a plan and asks before it writes. |
| `--yes` | Used with `--setup`: approve the plan without asking. |
| `--check` | Check the connection and the state of the remote machine |
| `--dry-run` | Show what would be sent |
| `--sequence` | Run several command lines in order. Cannot be combined with `--stdin` or `--route`. |
| `--collect <path>` | Bring back a result file or folder. The path starts at the repository root. Repeatable. |
| `--stdin` | Send standard input along. The command reads it as its own input. |
| `--timeout <min>` | Time limit per command |
| `--grace <s>` | How long a run may continue after the connection is lost |
| `--allow-secret <path>` | Allow a new file with a secret-looking name for this run. Takes a path or a pattern. Repeatable. |
| `--name <name>` | Name in the run log and preferred work copy. The default is the branch name. It must not contain `..` or end with `.lock`. |
| `--history` | Latest runs, 20 by default. Works with `--limit <N>`, `--computer <name>` and `--raw` (JSON lines). `--raw` prints all runs unless `--limit` is given. |
| `--show-output <run ID>` | Last 200 lines of a run's output |
| `--source <name>` | Origin stored in the run log: `hook`, `pre-push`, `bridge` (another program that calls the tool) or `manual` |
| `--route` | Run remotely or locally, depending on the settings. See below. |
| `--hook` | Pre-command hook for coding agents. See below. |
| `--link-deps` | Link the `node_modules` folder of the main worktree into this worktree if the dependency files are the same |
| `--help` | Show the usage text |

Some options cannot be used together. `--doctor`, `--check`, `--history`, `--show-output`, `--hook` and `--link-deps` take no command. They also cannot be combined with each other, or with `--route`, `--dry-run` or `--sequence`. `--limit`, `--computer` and `--raw` count as `--history`.

Such a call ends with exit code 2, and nothing runs, neither remotely nor locally. `--route --dry-run` and `--sequence --dry-run` are valid.

### Exit codes

You get the exit code of your command unchanged. `runthere` itself uses these codes:

| Code | Meaning |
|---|---|
| 1 | `--link-deps` did not link: the main worktree has no `node_modules` or the dependency files differ |
| 2 | Wrong usage (including options that cannot be combined) or invalid settings |
| 121 | Time limit exceeded, the run was stopped |
| 122 | Result unknown. The run started or may have started, and then the connection was lost. Check `--history` before you repeat it. |
| 125 | Transfer or preparation failed, the secret file check or the size limit stopped the send, or `--doctor` found an error |
| 130 | Cancelled with Ctrl+C. If you press it in the first seconds, before the run has started, Windows may end `runthere` with its own code -1073741510 instead. Nothing runs on the remote machine in that case. |
| 255 | No connection |

Your command can return one of these numbers too. The messages on the screen and `--history` help you tell them apart.

## Settings

You do not need any settings. If you want them, put them in the `runthere` section of a file named `runthere.json`.

The tool looks in the repository root first, then in the folders above it. `--route` and `--hook` start in the current folder instead.

An unknown field is an error. With `--route` and `--hook`, invalid settings only print a message. `--route` then runs the command locally, and `--hook` lets it through.

```json
{
  "runthere": {
    "prepare": ["node scripts/prepare.js"],
    "collect": ["coverage"],
    "timeoutMinutes": 60
  }
}
```

| Field | Default | Meaning |
|---|---|---|
| `remoteFolder` | name from the origin URL, otherwise the repository folder | Name of the main copy on the remote machine |
| `install` | `["npm ci --no-audit --no-fund --loglevel=error"]` | Package install commands. `[]` turns off installing and linking packages. |
| `prepare` | `[]` | Commands that run before every run. They must be safe to repeat. |
| `env` | `{}` | Environment variables for the remote run |
| `dependencyFiles` | `["package-lock.json"]` | If these files differ from the main copy, the work copy gets its own packages |
| `memoryMb` | `8192` | Node.js heap limit, set through `NODE_OPTIONS` unless `env` sets that variable |
| `slots` | `4` | Reusable work copies per sending computer, at most 16 |
| `fetchOrigin` | `true` | Let the remote machine fetch pushed commits from `origin` itself |
| `timeoutMinutes` | `180` | Time limit per command |
| `prepareTimeoutMinutes` | `30` | Time limit per install or prepare step |
| `disconnectGraceSeconds` | `300` | How long a run continues after a lost connection. `0` stops it at once. |
| `collect` | `[]` | Paths to bring back after every run. `--collect` replaces this list. |
| `collectLimitMb` | `200` | Total size limit of collected files |
| `collectLimitFiles` | `5000` | Most files that can be collected |
| `allowSecrets` | `[]` | Files that may be sent although their names look like secrets |
| `sendWarnMb` | `20` | Warn when the package is larger than this. `0` turns it off. |
| `sendLimitMb` | `0` | Stop when the package is larger than this. `0` turns it off. The first setup is never stopped. |
| `cleanOnBranchChange` | `[".env", ".env.local"]` | Ignored files deleted in a work copy when it changes to another branch |
| `remoteOnlyComputers` | `[]` | Computers on which the hook rejects heavy commands |
| `strictComputers` | `[]` | Computers from `remoteOnlyComputers` with stricter rules. `--route` runs remotely only on these. |
| `heavyPatterns` | `[]` | Extra regular expressions for commands that the hook treats as heavy |

### Environment variables

| Variable | Meaning |
|---|---|
| `RUNTHERE_HOST` | SSH alias of the remote machine. The default is `runthere`. |
| `RUNTHERE_ADDRESS` | Fixed address of the remote machine. `-` turns the address search off. |
| `RUNTHERE_COMPUTER` | Name of the sending computer in work copies and in the log |

### `--route` and `--hook`

**With the default settings, neither option sends a command to the remote machine.** The lists `remoteOnlyComputers` and `strictComputers` are empty at first. Then `--hook` lets every command through, and `--route` runs the command on your own computer. A local run has no secret file check, no time limit and no run log.

To turn them on, add the name of the sending computer, as set in its operating system, to the lists. `RUNTHERE_COMPUTER` does not change the name here.

```json
{
  "runthere": {
    "remoteOnlyComputers": ["my-laptop"],
    "strictComputers": ["my-laptop"]
  }
}
```

`--route <command>` is meant for scripts such as a pre-push hook. On a computer that is in both lists, it runs the command remotely. If the remote machine cannot be reached, it prints a warning and runs the command locally. A run that started remotely is not repeated locally.

`--hook` is for coding agents that support the `PreToolUse` format, and it checks a command before the agent runs it. How you register it depends on your agent.

- **Input.** It reads a JSON object with `tool_name`, `tool_input.command` and `cwd` from standard input. It looks at the tools named `Bash` and `PowerShell`.
- **What it rejects.** On a computer in `remoteOnlyComputers` it rejects heavy commands and suggests the matching `runthere` command. Heavy commands include `tsc`, full `jest`, `vitest` and `eslint` runs, `next build` and `playwright test`. A command handed to a shell as text is checked too, for example with `bash -c`, `cmd /c` or `powershell -Command`. If the computer is also in `strictComputers`, single test files, `eslint` on named files and package installs are heavy too.
- **What it lets through.** If the remote machine does not answer, the command goes through with a notice. A command that contains `RUNTHERE_LOCAL=1` is not checked.

## How it works

1. The tool uses a separate Git index to turn your working tree into a commit. Your files, your index and your branch stay as they are.
2. If `origin` is an HTTPS or GitHub address, the remote machine tries to fetch from it. Commits it still does not have are sent as a Git bundle over `scp`.
3. A free work copy is chosen or created. If all of them are busy, the run waits.
4. If the dependency files are the same, packages are linked from the main copy. If not, they are installed in the work copy.
5. The command runs at below-normal priority. You see its output in your terminal, including standard error.

Each run has a name in the run log, made from the computer name and the branch (or `--name`). The name also decides which work copy is preferred. A name longer than 60 characters is shortened and gets a hash of the full name. So two long branch names that differ only at the end stay apart.

### Cleaning a work copy

Before a run, the work copy is set to the state you sent, and untracked files are deleted with `git clean`. Ignored files and nested repositories stay.

- Git on Windows cannot delete some names, such as `aux.txt` or a name that ends in a dot. The tool then deletes these files through their long paths, without following links, and prints a line.
- Deleting a name such as `name.` can also delete the tracked file `name`. So after every cleaning the tool looks for missing tracked files and restores them.
- Sometimes a file cannot be deleted (for example, another program has it open) or a tracked file cannot be restored. Then the command does not run (exit code 125).
- With `--stdin`, the input is written to a file in the work copy, under a name unique to the run. An existing file is not overwritten.
- If a work copy needs other packages than before, its `node_modules` folder is deleted and the packages are installed or linked again.
- An interrupted run can leave Git lock files. They are deleted from the main copy and the work copy, but locks that a running Git may own stay.
- It can also leave transfer files, temporary scripts, and command and output files. A later run deletes them after 24 hours.
- The run log keeps the output of the newest 500 commands, at most 200 MB, and deletes the rest.
- In these clean-ups, the tool only deletes names in the form it creates. Your other files and folders in `<remoteFolder>-work` or `runthere-log` are left alone.

These files stay on the remote machine under `%USERPROFILE%`:

| Path | Content |
|---|---|
| `<remoteFolder>` | Main copy with the Git history |
| `<remoteFolder>.lock`, `<remoteFolder>.install` | Lock file and setup state of the main copy |
| `<remoteFolder>-work\slot-<computer>-<n>` | Work copies, with small state files next to them |
| `runthere-log` | Run log and saved output |

An interrupted run can also leave these:

- `<remoteFolder>.proof`
- `<remoteFolder>.<run ID>.leftover`
- files whose names start with `runthere-run-`
- files whose names start with `runthere-` and end in `.bundle` or `.package`

### Private repositories

The remote machine does not need read access to `origin`. Without it, all missing commits are sent from your computer.

If you want it to fetch by itself:

1. Give it a read-only deploy key.
2. On the remote machine, map the HTTPS address to an SSH alias.

Here `github-readonly` is an alias in the SSH configuration of the remote machine.

```sh
git config --global url.git@github-readonly:owner/app.git.insteadOf https://github.com/owner/app.git
```

## Security

**Use `runthere` only with repositories, computers and networks you trust, and only within your own local network.** Do not open the SSH port of the remote machine to the internet.

- **No sandbox.** Commands run with the rights of the remote SSH account. This includes the `install` and `prepare` commands in `runthere.json`. If someone else wrote the repository, read that file before you use the tool there.
- **What is sent.** New files that Git ignores are not sent. The tool sends:
  - Git history and uncommitted changes
  - New files that Git does not ignore
  - The command and, with `--stdin`, the input
  - The branch name and the name of the sending computer
  - The `env` values from the settings
  - The address of `origin`, without user name and password
- **Secret file check.** Some new files stop the send, by their names: `.env`, `*.pem`, `*.key`, `id_rsa`, `credentials.json` and the like. Only names are checked, not contents. Files that Git already tracks do not stop the send. A secret-looking file in a commit that is about to be sent only gives a warning.
- **What stays.** Code, history, logs and output remain on the remote machine. Known secret patterns are masked in the log and in saved output. Masking can miss secrets, so keep them out of commands and output.
- **Values in temporary files.** The command, the `env` values and the `--stdin` input travel in a temporary script. The command and the `env` values are plain text in it. The input is in Base64, which is not encryption. The script deletes itself when it starts. If the transfer is interrupted before that, it can stay under `%USERPROFILE%` on the remote machine, and a later run deletes it after 24 hours. If the tool is killed during the upload, a copy can stay in the temporary folder of your computer. The tool does not delete that copy later. Do not put secrets into `env`.
- **Address search.** This applies only if `HostName` in your SSH configuration is a computer name. Sometimes that name cannot be reached, or a machine with another name answers. Then the tool may scan the local network for open SSH ports and try to log in with your alias to find the right machine. If you do not want this, use an IP address as `HostName` or set `RUNTHERE_ADDRESS` to `-`. The address it finds is stored in `~/.runthere/address.json`.

## Limits

- Remote commands run through `cmd.exe`. A command that needs another shell must start it itself.
- The default settings assume a Node.js project with npm.
- Work copies are reused. Ignored files and caches from earlier runs can still be there.
- The content of submodules and nested repositories is not sent.
- Local changes to files marked `skip-worktree` or `assume-unchanged` are not sent.
- Very long command lines are rejected. Use `--stdin` or a file for long lists.
- A command argument cannot contain a line break.

## Tests

The tool itself needs no packages, but the tests need Jest, ts-jest and TypeScript. These are installed only in this repository.

```sh
npm install
npm test
```

Most tests that run the remote script need Windows. Some tests have time limits of a few seconds or less, so they can fail on a busy computer. Run them again in that case.

## Tested and untested environments

Tested:

- The automated tests ran on one Windows 10 computer with Node.js 20 and Windows PowerShell 5.1. They use a stand-in for `ssh`. In the last run 528 tests passed and 3 were skipped. Two of the skipped tests stop `--dry-run` with a signal and do not run on Windows. The third needs a session without administrator rights.
- A trial ran between two Windows 10 computers with Node.js 20. It used a small project without packages. It covered `--doctor`, `--check`, `--dry-run`, the first setup, uncommitted changes, exit codes, `--sequence`, `--collect`, `--stdin`, `--timeout`, the secret file check, `--history` and `--show-output`.
- A second trial on 27 December 2026 used the same two computers and a small sample project with one npm package. Each case ran at least 3 times:
  - Package installation: the first run installed the package, and later runs without a change did not install it again.
  - Two runs at the same time, from two branches and from the same folder.
  - Cancelling with Ctrl+C in a pseudo-terminal. No process of the run was left on the remote machine.
  - A lost connection, by ending the `ssh` process on the sending computer. `runthere` answered with code 122, the run ended after the `--grace` time, and the next run worked.
- A workflow on GitHub runs for every change, on temporary Windows Server machines. The automated tests run there on Windows Server 2025 with Node.js 20 and 24. On Windows Server 2022 and 2025 it also covers the first setup, package installation, two runs at the same time, Ctrl+C and a lost connection. One machine is both sides there.

Not tested:

- Fetching from `origin` with a real remote machine
- A connection that breaks because of the network itself (cable, Wi-Fi, standby)
- The manual setup commands in this file (they have not been run in this form on any computer) and the removal steps
- A first installation with `setup-remote.ps1` on Windows 10 or 11, and the firewall rule between two separate machines. See [Quick start](#quick-start) for what was tried. The script's automated tests use a stand-in for the system.
- Linux or macOS as the sending computer
- Node.js versions other than 20 between two computers
- Windows 11, and Windows Server between two separate machines
- PowerShell 7 as the login shell of the remote machine
- `--hook` in a running coding agent
- A key loaded in an SSH agent, and the deploy key setup for private repositories

## Troubleshooting

**The setup does not work and you do not know why.** Run `--doctor` and follow the `what to do:` lines.

**"no connection" (exit code 255).** Check that the remote machine is on and that `ssh runthere` works without a prompt. If you use another alias, check `RUNTHERE_HOST`.

**"the ssh login shell of the remote machine is not PowerShell".** Set `DefaultShell` as shown in [Manual setup](#manual-setup).

**"TRANSFER BLOCKED" because of a file name.** If the file holds a real secret, add it to `.gitignore`. If it is harmless, use `--allow-secret` once or `allowSecrets` permanently. A leading `/` in a pattern means the repository root. In Git Bash write `./` instead.

**"TRANSFER BLOCKED" because of the package size.** The package is larger than `sendLimitMb`. The message lists the largest files. Add files that do not have to be sent to `.gitignore`, or raise the limit.

**The folder on the remote machine "does not belong to this tool".** A folder with your project's name already exists there. Set another name with `remoteFolder`. An interrupted first setup can also leave such a folder. Then save what you need and delete the folder on the remote machine. `--check` marks it as "FOREIGN".

**"all 4 work copies of this computer busy, waiting ...".** Other runs from your computer are still active. The run waits for up to 30 minutes and then ends with exit code 125.

**"untracked files could not be removed from the work copy" (exit code 125).** Another program has a file open, or a permission is missing. The message names the files. Close the program and run again.

**"RESULT UNKNOWN" (exit code 122).** Look at `--history` and `--show-output <run ID>`. The run may still have finished.

**Collected files are missing.** Paths start at the repository root. Only files written during the run are collected. Links and `.git` are skipped.

**Low disk space.** `--check` warns when drive C has less than 100 GB free. Work copies and the index of the Windows search service (WSearch) may be using the space.

- If that service is running, `--check` also shows the commands that turn it off. They turn off Windows search indexing for the whole machine.
- Before you delete a work copy, make sure that no run is active.
- Then remove its `node_modules` link with `rmdir node_modules` in `cmd.exe`. Some delete commands follow the link and can delete the packages of the main copy.

## Removing it

Make sure that no run is active. The names in angle brackets are explained in [How it works](#how-it-works).

On the remote machine:

- Under `%USERPROFILE%`, delete `<remoteFolder>`, `<remoteFolder>-work`, `runthere-log`, `<remoteFolder>.lock` and `<remoteFolder>.install`.
- If there are files from interrupted runs (named in that section), delete them too.
- Remove the line with your key from the `authorized_keys` or `administrators_authorized_keys` file.

On the sending computer:

- Delete `~/.runthere` and `~/runthere-results`. The second one contains your collected files.
- Delete the `Host runthere` block in `~/.ssh/config` and the key files.

The OpenSSH server, its firewall rule and the login shell setting stay. Remove them only if nothing else uses them.

## License

MIT. See [LICENSE](LICENSE).
