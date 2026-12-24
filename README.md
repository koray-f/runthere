# runthere

[Turkish version](README.tr.md)

`runthere` runs a command, such as a test suite, a type check or a build, on a second computer on your local network. It sends the current state of your Git working tree, including uncommitted changes, and returns the output and the exit code to your terminal. It is a single Node.js file without dependencies.

**Status:** the automated tests passed, and a short trial between two Windows 10 computers worked. There is no experience with other setups yet. See [Tested and untested environments](#tested-and-untested-environments).

```sh
node ../runthere/runthere.cjs npx tsc --noEmit
```

## Quick start

`setup-remote.ps1` prepares the remote machine and `--setup` connects your computer to it.

**What has been tried.** These trials used an earlier version of this release. They ran on GitHub's temporary Windows Server machines, with both sides on the same machine, unless said otherwise. Read the script before you run it. The steps by hand are in [Manual setup](#manual-setup).

- With an administrator account, `--setup`, the permissions of the key file, login by alias, `--doctor` and a real run with its exit code passed on Server 2022 and 2025. A program typed the password into a pseudo-terminal, not a person.
- A first installation with `setup-remote.ps1` from scratch passed on Server 2022. Server 2025 ships with the SSH server: setup from that state passed, but removing and reinstalling the server did not finish within the 7-minute limit.
- A standard account was tried on a separate Windows 10 computer, with an earlier version and a small program in front of `ssh`. In that trial the search for the password in files could not read 6 locked files.
- Between two Windows 10 computers, a person ran `--setup` with an administrator account and typed the password. It finished and login without a password worked.
- **Not tried:** a first installation on Windows 10 or 11 (there the script has run only with `-WhatIf` and on a computer that needed no change) and the firewall rule between two separate machines.
- **Added after these trials and checked only by automated tests:**
  - A key in the shared administrator key file gives access to every administrator account on that machine. `setup-remote.ps1` and `--setup` say so before you approve.
  - If that file is not empty and an account that is not an administrator can write it or owns it, both stop and leave the file untouched. `setup-remote.ps1` checks this when you pass `-PublicKeyFile`.
  - `setup-remote.ps1` stops at a firewall rule that blocks the connection, and at a disabled rule that allows addresses outside the local network.

**1. On the remote machine, download the script and read it.**

```powershell
Invoke-WebRequest -UseBasicParsing -Uri https://raw.githubusercontent.com/koray-f/runthere/main/setup-remote.ps1 -OutFile setup-remote.ps1
notepad .\setup-remote.ps1
```

**2. On the remote machine, look at the plan, then apply it.** `-WhatIf` only reads and shows the plan.

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\setup-remote.ps1 -WhatIf
```

Then open PowerShell as administrator, go to the same folder and run:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\setup-remote.ps1
```

The script shows the plan again and asks before it changes anything. `-Yes` skips the question. It changes only what is missing:

- installs the OpenSSH server that comes as an optional Windows feature
- allows SSH (port 22) from the local subnet. A rule that is already narrower is not given more addresses. If the active network is marked "Public" and the script creates or narrows the rule, the rule covers that profile too, and the script says so.
- makes Windows PowerShell the login shell. **This affects every SSH login on that machine.**
- starts the SSH service and sets it to start automatically
- adds your public key, if you pass one with `-PublicKeyFile`

It does not change whether SSH accepts passwords. It does not install Git or Node.js; it tells you if one is missing. At the end it prints the command for the sending computer, the fingerprint of the remote machine and, if it changed something, the commands that undo the changes. Exit code 0 means done, 1 an error, 2 not approved.

**3. On the sending computer, run the command that the script printed.** Run it in a PowerShell or `cmd` window, because `ssh` may ask questions.

```sh
node ../runthere/runthere.cjs --setup <account>@<address>
```

It shows a plan and asks first. It creates an SSH key if there is none, puts the public key on the remote machine and adds the alias to `~/.ssh/config`. If the account is an administrator, the key gives access to every administrator account on that machine. Only `ssh` asks for the password; the tool does not read or store it. Nothing appears on the screen while you type it. At the first connection `ssh` shows a fingerprint: continue only if it matches the one the script printed. `--dry-run` shows the plan without changing anything, and `--yes` approves the plan without asking.

**4. Check the setup.** `--setup` runs this check at the end. You can run it again at any time, inside your repository:

```sh
node ../runthere/runthere.cjs --doctor
```

**Account without a password.** Windows does not allow SSH login with a password for such an account. Create the key on the sending computer first, with the `ssh-keygen` command in [step 2 of the manual setup](#2-ssh-key) and the file name `runthere_ed25519`. Copy only the `.pub` file to the remote machine and pass it to the script:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\setup-remote.ps1 -PublicKeyFile .\runthere_ed25519.pub
```

Then run `--setup` as above.

## When it helps

- You have a second Windows computer on the same network and want heavy checks to run there.
- You want to check changes before you commit or push them.
- You work in several Git worktrees and want to check each of them.

## When it does not help

- The command has to change your local files. Changes made on the remote machine stay there.
- The command needs an interactive terminal.
- The remote machine runs Linux or macOS. Only Windows is supported there.
- The two computers are not on the same local network. Use over the internet is not supported.

## Requirements

**Sending computer**

- Node.js 18 or later
- Git
- OpenSSH client (`ssh` and `scp`)
- A Git repository with at least one commit

**Remote machine**

- Windows with an OpenSSH server and Windows PowerShell as the SSH login shell
- Key-based SSH login that works without a prompt
- Git and the tools your project needs. The default settings use Node.js and npm.

See [Tested and untested environments](#tested-and-untested-environments) before you start.

## Manual setup

**The commands in steps 1 and 2 have not been run in this form on any computer.** Step 1 and the last block of step 2 need administrator rights and change system settings. Read them before you run them.

### 1. SSH server on the remote machine

Skip this step if the machine already meets the requirements. Otherwise open PowerShell as administrator on the remote machine. The first block installs the OpenSSH server and looks at its firewall rule. If there is no rule, it creates one that allows connections only from the local subnet. An existing rule is only shown.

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

If the block printed a rule, the installation or someone else created it. Compare it with what you want before you go on:

- It must be `Inbound`, `Allow`, `TCP` and port 22. If it is not, it was made for another purpose or blocks SSH. Find out why before you change it.
- `RemoteAddress` is `Any`: every address that reaches the machine may connect. This command narrows the rule to the local subnet: `Set-NetFirewallRule -Name OpenSSH-Server-In-TCP -RemoteAddress LocalSubnet`
- `RemoteAddress` lists addresses: leave it. `LocalSubnet` could allow more computers than the list. Check only that the sending computer is on it.
- `Profile` does not include the type of the active network (`Get-NetConnectionProfile` shows it): the rule has no effect there. Adding a profile widens the rule. Add `Public` only on a network you trust.
- `Enabled` is `False`: turn it on with `Enable-NetFirewallRule -Name OpenSSH-Server-In-TCP`, but only after its addresses are right.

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

Create a key on the sending computer and print its public part. `runthere` cannot answer a passphrase prompt, so use a key without a passphrase or one that is loaded in an SSH agent.

```sh
ssh-keygen -t ed25519 -f "$HOME/.ssh/runthere_ed25519"
cat "$HOME/.ssh/runthere_ed25519.pub"
```

On the remote machine, add the printed line to the file that matches the account you log in with.

- Standard account: `%USERPROFILE%\.ssh\authorized_keys`
- Administrator account: `C:\ProgramData\ssh\administrators_authorized_keys`. **A key in this file gives access to every administrator account on that machine.** Use a standard account if you want narrower access.

The commands below first end the last line of the file if it is still open. Otherwise the new key would be joined to the one before it.

For a standard account, sign in to the remote machine with that account and run this in PowerShell:

```powershell
$file = "$env:USERPROFILE\.ssh\authorized_keys"
New-Item -ItemType Directory -Force (Split-Path $file)
if ((Test-Path $file) -and (Get-Content -Raw $file) -match '[^\n]\z') { Add-Content -Path $file -Value '' -Encoding ascii }
Add-Content -Path $file -Value '<printed line>' -Encoding ascii
```

For an administrator account, open PowerShell as administrator. The file may already contain keys. Look at them, the owner and the permissions first:

```powershell
$file = "$env:ProgramData\ssh\administrators_authorized_keys"
if (Test-Path $file) { Get-Content $file; Get-Acl $file | Format-List Owner, AccessToString }
```

Delete every key that you do not know, before you continue. Be especially careful if the file belongs to an account that is not an administrator, or if such an account may write to it: that account could have added a key. Then add your key and lock the permissions:

```powershell
$file = "$env:ProgramData\ssh\administrators_authorized_keys"
if ((Test-Path $file) -and (Get-Content -Raw $file) -match '[^\n]\z') { Add-Content -Path $file -Value '' -Encoding ascii }
Add-Content -Path $file -Value '<printed line>' -Encoding ascii
icacls $file /setowner '*S-1-5-32-544'
icacls $file /inheritance:r /grant '*S-1-5-32-544:F' /grant '*S-1-5-18:F'
icacls $file
```

If the last command still shows an account other than `NT AUTHORITY\SYSTEM` and `BUILTIN\Administrators` (on a Windows in another language the two names are translated), remove it with `icacls $file /remove '<account>'`.

### 3. SSH alias on the sending computer

Add a block to `~/.ssh/config`. `runthere` uses the alias `runthere` unless the environment variable `RUNTHERE_HOST` names another one.

```
Host runthere
  HostName 192.0.2.10
  User builder
  IdentityFile ~/.ssh/runthere_ed25519
  IdentitiesOnly yes
```

`192.0.2.10` and `builder` are examples. Replace them with the IPv4 address and the account name of the remote machine. On that machine `ipconfig` shows the address and `whoami` shows the account name after the backslash.

Connect once by hand and confirm the host key. To check it first, run `ssh-keygen -lf C:\ProgramData\ssh\ssh_host_ed25519_key.pub` on the remote machine and compare the fingerprint. The connection command also shows whether Git and Node.js are available in the SSH session.

```sh
ssh runthere "git --version; node --version"
```

### 4. The tool

There is no package to install. Take `runthere.cjs` from this repository, put it in a folder of your choice and call it with `node`. The examples assume that the folder `runthere` is next to your project folder, for example `~/projects/runthere` and `~/projects/app`.

## First run

The default settings install packages with `npm ci`, which needs a `package-lock.json`. If your project has none, set `install` and `dependencyFiles` in `runthere.json` first. Use `"install": []` if it needs no packages. See [Settings](#settings).

Run these commands inside your repository.

```sh
node ../runthere/runthere.cjs --doctor
node ../runthere/runthere.cjs --check
node ../runthere/runthere.cjs --dry-run
node ../runthere/runthere.cjs node --version
```

The answer to `--check` starts with a line in this form:

```
runthere: REMOTE-PC, free disk 210 GB, main copy C:\...\app : missing (created by the first run)
```

- `--check` tests the connection and the login shell. It then reports free disk space, whether the main copy of the project exists (a clone that the tool keeps there), whether the remote machine can reach `origin`, and processes left by earlier runs. It does not run a project command. For this it uploads a temporary script that deletes itself. It changes no run and no work copy.
- `--dry-run` lists the uncommitted files, the commits and the package size of the next send. It also shows whether the secret file check or the size limit would stop the send. It sends no files and runs no project command. The exit code is 0 even if the send would be stopped.
- The first real run sends the full Git history, creates the main copy and installs packages. Commands run in separate work copies next to it. Later runs send only the commits that the remote machine does not have.
- If `node --version` works, use your own check instead, for example `npx tsc --noEmit`.

### Setup check

`--doctor` reports whether the setup is ready for sending runs. On your computer it checks Node.js, Git, `ssh`, the repository, the settings, the SSH alias and the connection. On the remote machine it checks the login shell, Windows PowerShell, Git, Node.js, free disk space, the clock difference, the main copy and access to `origin`.

- Each check prints one line: `OK`, `WARNING`, `ERROR` or `SKIPPED`, then an ID and a text. A line that starts with `what to do:` can follow. The last line starts with `summary:`.
- The IDs are fixed, and each one appears exactly once in every run.
- The exit code is 0 if there is no error (there may be warnings), 125 after an error or an incomplete answer, and 255 if `ssh` reports that it cannot connect. If the connection attempt times out or `ssh` cannot be started, the code is 125.
- It takes no command and also works outside a repository.
- The tool writes nothing on either computer. It uploads no script file, locks no work copy, adds nothing to the run log and leaves the address cache and `known_hosts` as they are. An unknown host key is not accepted. PowerShell itself may keep its own files when it starts as the login shell.
- Because nothing is written, write access on the remote machine is not tested. `remote.write` is always `SKIPPED`.

## Daily use

Options go before the command. You can put `--` between them.

Run one command. It starts in the remote counterpart of your current folder.

```sh
node ../runthere/runthere.cjs npx vitest run
```

Run several checks after a single send. Each argument is one `cmd.exe` command line. A failure does not stop the rest, and the exit code is that of the first failure.

```sh
node ../runthere/runthere.cjs --sequence "npx tsc --noEmit" "npx vitest run" "npx eslint ."
```

Bring result files back. They are copied to `~/runthere-results/<project>/<run ID>` even if the command fails. Only files written during this run are collected.

```sh
node ../runthere/runthere.cjs --collect coverage npx vitest run --coverage
```

Set a time limit in minutes.

```sh
node ../runthere/runthere.cjs --timeout 20 npm run build
```

Look at recent runs from all sending computers, then read the last lines of one output. The run ID is in the last column of `--history`.

```sh
node ../runthere/runthere.cjs --history --limit 10
node ../runthere/runthere.cjs --show-output <run ID>
```

Press Ctrl+C to cancel. The run is then stopped on the remote machine as well. If the remote machine cannot be reached at that moment, the run stops there when the time set with `--grace` is over. When the command or the whole sequence ends, processes it left running are closed.

### Options

| Option | Meaning |
|---|---|
| `--doctor` | Report whether the setup is ready for sending runs. Changes nothing. |
| `--setup [<account>@<address>]` | Connect this computer to the remote machine: SSH key, SSH alias, setup check. Shows a plan and asks before it writes. |
| `--yes` | Used with `--setup`: approve the plan without asking. |
| `--check` | Check the connection and the state of the remote machine |
| `--dry-run` | Show what would be sent |
| `--sequence` | Run several command lines in order. Cannot be combined with `--stdin` or `--route`. |
| `--collect <path>` | Bring back a result file or folder, relative to the repository root. Repeatable. |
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

Some options exclude each other. `--doctor`, `--check`, `--history`, `--show-output`, `--hook` and `--link-deps` take no command. They cannot be combined with each other or with `--route`, `--dry-run` or `--sequence`. `--limit`, `--computer` and `--raw` count as `--history`. Such a call ends with exit code 2, and nothing runs, neither remotely nor locally. `--route --dry-run` and `--sequence --dry-run` are valid.

### Exit codes

The exit code of your command is returned unchanged. `runthere` itself uses these codes:

| Code | Meaning |
|---|---|
| 1 | `--link-deps` did not link: the main worktree has no `node_modules` or the dependency files differ |
| 2 | Wrong usage, including options that cannot be combined, or invalid settings |
| 121 | Time limit exceeded, the run was stopped |
| 122 | Result unknown. The run started or may have started, and then the connection was lost. Check `--history` before you repeat it. |
| 125 | Transfer or preparation failed, the secret file check or the size limit stopped the send, or `--doctor` found an error |
| 130 | Cancelled with Ctrl+C |
| 255 | No connection |

A command can return one of these numbers itself. The messages on the screen and `--history` help to tell the cases apart.

## Settings

Settings are optional. They live in a file named `runthere.json`, in a section named `runthere`. The tool looks in the repository root first and then in the folders above it. `--route` and `--hook` start in the current folder instead. An unknown field is an error. With `--route` and `--hook`, invalid settings only print a message. `--route` then runs the command locally and `--hook` lets it through.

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
| `collectLimitFiles` | `5000` | Total number of collected files |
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

**With the default settings, neither option sends a command to the remote machine.** `remoteOnlyComputers` and `strictComputers` are empty by default. In that state `--hook` lets every command through and `--route` runs the command on your own computer. The secret file check, the time limit and the run log do not apply to a local run.

To turn them on, add the name of the sending computer to the lists. This is the name set in the operating system. `RUNTHERE_COMPUTER` does not change it here.

```json
{
  "runthere": {
    "remoteOnlyComputers": ["my-laptop"],
    "strictComputers": ["my-laptop"]
  }
}
```

`--route <command>` is meant for scripts such as a pre-push hook. On a computer that is in both lists it runs the command remotely. If the remote machine cannot be reached, it prints a warning and runs the command locally. A run that started remotely is not repeated locally.

`--hook` is a pre-command hook for coding agents that support the `PreToolUse` format. How it is registered depends on your agent.

- **Input.** It reads a JSON object with `tool_name`, `tool_input.command` and `cwd` from standard input and looks at the tools named `Bash` and `PowerShell`.
- **What it rejects.** On a computer in `remoteOnlyComputers` it rejects heavy commands and suggests the matching `runthere` command. Heavy commands include `tsc`, full `jest`, `vitest` and `eslint` runs, `next build` and `playwright test`. A command handed to a shell as text is checked too, for example with `bash -c`, `cmd /c` or `powershell -Command`. On a computer that is also in `strictComputers`, single test files, `eslint` on named files and package installs count as heavy too.
- **What it lets through.** If the remote machine does not answer, the hook lets the command through with a notice. A command that contains `RUNTHERE_LOCAL=1` is not checked.

## How it works

1. The working tree becomes a commit through a separate Git index. Your files, your index and your branch stay as they are.
2. The remote machine tries to fetch from `origin` if that is an HTTPS or a GitHub address. Commits it still does not have are sent as a Git bundle over `scp`.
3. A free work copy is chosen or created. If all of them are busy, the run waits.
4. Packages are linked from the main copy if the dependency files are the same. Otherwise they are installed in the work copy.
5. The command runs at below-normal priority. Its output, standard error included, is passed to your terminal.

The name of a run in the run log is made from the computer name and the branch or `--name`. It also decides which work copy is preferred. A name longer than 60 characters is shortened and gets a hash of the full name, so two long branch names that differ only at the end stay apart.

### Cleaning a work copy

Before a run the work copy is set to the state you sent, and untracked files are deleted with `git clean`. Ignored files and nested repositories stay.

- Git on Windows cannot delete some names, such as `aux.txt` or a name that ends in a dot. The tool then deletes these files through their long paths, without following links, and prints a line.
- Deleting a name such as `name.` can also delete the tracked file `name`. The tool checks for missing tracked files after every cleaning and restores them.
- If a file cannot be deleted, for example because another program has it open, or a tracked file cannot be restored, the command does not run (exit code 125).
- With `--stdin` the input is written to a file in the work copy with a name that is unique to the run. An existing file is not overwritten.
- If a work copy needs other packages than before, its `node_modules` folder is deleted and the packages are installed or linked again.
- Git lock files left by an interrupted run are deleted from the main copy and the work copy, unless a running Git may own them.
- Transfer files, temporary scripts, and command and output files left by interrupted runs are deleted by a later run after 24 hours. The run log keeps saved output for the newest 500 commands, at most 200 MB, and deletes the rest.
- For these files only names in the form the tool creates are deleted. Other files and folders that you keep in `<remoteFolder>-work` or `runthere-log` are left alone.

These files stay on the remote machine under `%USERPROFILE%`:

| Path | Content |
|---|---|
| `<remoteFolder>` | Main copy with the Git history |
| `<remoteFolder>.lock`, `<remoteFolder>.install` | Lock file and setup state of the main copy |
| `<remoteFolder>-work\slot-<computer>-<n>` | Work copies, with small state files next to them |
| `runthere-log` | Run log and saved output |

An interrupted run can also leave `<remoteFolder>.proof`, `<remoteFolder>.<run ID>.leftover` and files whose names start with `runthere-run-`, or start with `runthere-` and end in `.bundle` or `.package`.

### Private repositories

A remote machine without read access to `origin` still works, because all missing commits are then sent from your computer. If you want it to fetch by itself, give it a read-only deploy key and map the HTTPS address to an SSH alias on the remote machine. Here `github-readonly` is an alias in the SSH configuration of the remote machine.

```sh
git config --global url.git@github-readonly:owner/app.git.insteadOf https://github.com/owner/app.git
```

## Security

**Use `runthere` only with repositories, computers and networks you trust, and only within your own local network.** Do not open the SSH port of the remote machine to the internet.

- **No sandbox.** Commands run with the rights of the remote SSH account. This includes the `install` and `prepare` commands in `runthere.json`. Read that file before you use the tool in a repository you did not write.
- **What is sent.** New files that Git ignores are not sent. The tool sends:
  - Git history and uncommitted changes
  - New files that Git does not ignore
  - The command and, with `--stdin`, the input
  - The branch name and the name of the sending computer
  - The `env` values from the settings
  - The address of `origin`, without user name and password
- **Secret file check.** New files with names such as `.env`, `*.pem`, `*.key`, `id_rsa` or `credentials.json` stop the send. Only names are checked, not contents. Files that Git already tracks do not stop it. For secret-looking files in commits that are about to be sent, there is only a warning.
- **What stays.** Code, history, logs and output remain on the remote machine. Known secret patterns are masked in the log and in saved output. Masking can miss secrets, so keep them out of commands and output.
- **Values in temporary files.** The command, the `env` values and the `--stdin` input travel in a temporary script. It contains the command and the `env` values as plain text and the input in Base64, which is not encryption. The script deletes itself when it starts. If the transfer is interrupted before that, it can stay under `%USERPROFILE%` on the remote machine until a later run deletes it after 24 hours. If the tool is killed during the upload, a copy can stay in the temporary folder of your computer, and the tool does not delete that copy later. Do not put secrets into `env`.
- **Address search.** This applies only if `HostName` in your SSH configuration is a computer name. If that name cannot be reached, or a machine with another name answers, the tool may scan the local network for open SSH ports. It then tries to log in with your alias to find the right machine. Use an IP address as `HostName` or set `RUNTHERE_ADDRESS` to `-` if you do not want this. The address it finds is stored in `~/.runthere/address.json`.

## Limits

- Remote commands run through `cmd.exe`. Commands that need another shell must start it themselves.
- The default settings assume a Node.js project with npm.
- Work copies are reused. Ignored files and caches from earlier runs can still be there.
- The content of submodules and nested repositories is not sent.
- Local changes to files marked `skip-worktree` or `assume-unchanged` are not sent.
- Very long command lines are rejected. Use `--stdin` or a file for long lists.
- A command argument cannot contain a line break.

## Tests

The tool itself needs no packages. The tests need Jest, ts-jest and TypeScript, which are installed only in this repository.

```sh
npm install
npm test
```

Most tests that run the remote script need Windows. Some tests use time limits of a few seconds or less and can fail on a busy computer. Run them again in that case.

## Tested and untested environments

Tested:

- The automated tests ran on one Windows 10 computer with Node.js 20 and Windows PowerShell 5.1. They use a stand-in for `ssh`. In the last run 525 tests passed and 3 were skipped. Two of the skipped tests stop `--dry-run` with a signal and do not run on Windows. The third needs a session without administrator rights.
- A trial with a small project without packages ran between two Windows 10 computers with Node.js 20. It covered `--doctor`, `--check`, `--dry-run`, the first setup, uncommitted changes, exit codes, `--sequence`, `--collect`, `--stdin`, `--timeout`, the secret file check, `--history` and `--show-output`.

Not tested:

- With a real remote machine: package installation, fetching from `origin`, two runs at the same time, cancelling with Ctrl+C and a lost connection
- The manual setup commands in this file (they have not been run in this form on any computer) and the removal steps
- A first installation with `setup-remote.ps1` on Windows 10 or 11, and the firewall rule between two separate machines. See [Quick start](#quick-start) for what was tried. Its automated tests use a stand-in for the system.
- Linux or macOS as the sending computer
- Node.js versions other than 20
- Windows 11 and Windows Server
- PowerShell 7 as the login shell of the remote machine
- `--hook` in a running coding agent
- A key loaded in an SSH agent, and the deploy key setup for private repositories

## Troubleshooting

**The setup does not work and the reason is unclear.** Run `--doctor` and follow the `what to do:` lines.

**"no connection" (exit code 255).** Check that the remote machine is on and that `ssh runthere` works without a prompt. If you use another alias, check `RUNTHERE_HOST`.

**"the ssh login shell of the remote machine is not PowerShell".** Set `DefaultShell` as shown in [Manual setup](#manual-setup).

**"TRANSFER BLOCKED" because of a file name.** Add a real secret to `.gitignore`. If the file is harmless, use `--allow-secret` once or `allowSecrets` permanently. A leading `/` in a pattern means the repository root. In Git Bash write `./` instead.

**"TRANSFER BLOCKED" because of the package size.** The package is larger than `sendLimitMb`. The message lists the largest files. Add files that do not have to be sent to `.gitignore` or raise the limit.

**The folder on the remote machine "does not belong to this tool".** A folder with the project's name already exists there. Set another name with `remoteFolder`. An interrupted first setup can also leave such a folder. In that case save what you need and delete it on the remote machine. `--check` marks the folder as "FOREIGN".

**"all 4 work copies of this computer busy, waiting ...".** Other runs from your computer are still active. The run waits for up to 30 minutes and then ends with exit code 125.

**"untracked files could not be removed from the work copy" (exit code 125).** Another program has a file open, or a permission is missing. The message names the files. Close the program and run again.

**"RESULT UNKNOWN" (exit code 122).** Look at `--history` and `--show-output <run ID>`. The run may still have finished.

**Collected files are missing.** Paths are relative to the repository root, and only files written during the run are collected. Links and `.git` are skipped.

**Low disk space.** `--check` warns below 100 GB of free space on drive C. Work copies and the index of the Windows search service (WSearch) may be using the space. If that service is running, `--check` also shows the commands that turn it off. They turn off Windows search indexing for the whole machine. Before you delete a work copy, make sure that no run is active and remove its `node_modules` link with `rmdir node_modules` in `cmd.exe`. Some delete commands follow the link and can delete the packages of the main copy.

## Removing it

Make sure that no run is active. The names in angle brackets are explained in [How it works](#how-it-works).

- On the remote machine, delete `<remoteFolder>`, `<remoteFolder>-work`, `runthere-log`, `<remoteFolder>.lock` and `<remoteFolder>.install` under `%USERPROFILE%`. If they exist, also delete the files of interrupted runs named in that section. Remove the line with your key from the `authorized_keys` or `administrators_authorized_keys` file.
- On the sending computer, delete `~/.runthere`, `~/runthere-results`, the `Host runthere` block in `~/.ssh/config` and the key files. `~/runthere-results` contains your collected files.
- The OpenSSH server, its firewall rule and the login shell setting stay. Remove them only if nothing else uses them.

## License

MIT. See [LICENSE](LICENSE).
