# runthere

[Türkçe](README.tr.md)

Long tests, type checks or builds can keep your computer busy while a second Windows computer sits idle on the same local network. `runthere` sends your Git repository as it is, including uncommitted changes, and runs your command there. You see the output and exit code in your own terminal.

Here's the output from a real run on the other computer, with names and paths changed:

```
> node ../runthere/runthere.cjs node -v
runthere: 83192710 is already on the remote machine, nothing to transfer
runthere: work copy slot-my-laptop-1
runthere: my-laptop-main @ 83192710 > node -v  [run 20261227-163303-ce58]
v26.15.1
runthere: total 8.4 s (until ssh returned; stages: node ../runthere/runthere.cjs --history)
```

**It fits if** you have a second Windows computer on the same network and want to run long tests or builds, or check changes before you commit them.

**It does not fit if**

- Your command takes only seconds. In our trial, sending and starting alone took 7 to 12 seconds.
- Your command must change your local files. Changes stay on the other computer except for result files you ask for.
- Your command needs an interactive terminal.
- The other computer runs Linux or macOS, or you can reach it only over the internet.

**Status:** This early version is one Node.js file with no dependencies. We tried it from Windows 10 to Windows 10 and Windows 11, but have not tried a first installation on Windows 10 or 11. See [What was tried](#what-was-tried-and-what-was-not).

## Quick start

You work on the **sending computer** while the **remote machine** runs your command. Both must be on the same local network, and you must trust that network. Install these tools first because setup does not install them.

- On the sending computer you need [Node.js](https://nodejs.org) 18 or later, [Git](https://git-scm.com) and the OpenSSH client. Run `ssh -V` to check for the client.
- The remote machine needs Windows, Git and the tools your project needs. By default, these are Node.js and npm.

### 1. Prepare the remote machine

On the remote machine, open PowerShell and download the script. Read it, then use `-WhatIf` to see the plan without changing anything.

```powershell
cd $HOME
Invoke-WebRequest -UseBasicParsing -Uri https://raw.githubusercontent.com/koray-f/runthere/main/setup-remote.ps1 -OutFile setup-remote.ps1
notepad .\setup-remote.ps1
powershell -NoProfile -ExecutionPolicy Bypass -File .\setup-remote.ps1 -WhatIf
```

Then open PowerShell as administrator and run the script from the same folder. It shows the plan again and asks before making any changes.

```powershell
cd C:\Users\<account>
powershell -NoProfile -ExecutionPolicy Bypass -File .\setup-remote.ps1
```

The script changes only what's missing.

- It installs and starts the OpenSSH server and sets it to start whenever the machine restarts.
- It opens port 22 for SSH in the firewall only for the local subnet. If Windows marks your network as public, the rule applies there too and the script warns you.
- It sets Windows PowerShell as the login shell, the program that starts when you log in over SSH. **This applies to every SSH login on that machine.**

The script does not disable SSH password login. Keep the command and fingerprint it prints at the end for step 2. If it made changes, it also prints commands to undo them. [Details](docs/setup.md#what-setup-remoteps1-does)

### 2. Connect your computer

**If the account on the remote machine is an administrator, the key from this step gives access to every administrator account there.** Use a standard account if you want narrower access.

On the sending computer, open PowerShell one level above your project folder so `runthere` sits alongside it. For the last line, use the command the script printed.

```powershell
git clone https://github.com/koray-f/runthere.git
cd runthere
node runthere.cjs --setup <account>@<address>
```

The last command shows a plan and asks for approval. It then creates its own SSH key, puts the public part on the remote machine and adds `runthere` as a name (alias) in your SSH configuration. On the first connection, continue only if the fingerprint matches the one from step 1. When `ssh` asks for the remote account's password, nothing appears as you type.

Because `runthere` cannot answer prompts, the key has no passphrase. Anyone who gets `~/.ssh/runthere_ed25519` can log in to the remote machine.

If the account has no password, see [Account without a password](docs/setup.md#account-without-a-password).

### 3. Run a command

Your project must be a Git repository with at least one commit. By default, `npm ci` installs your packages and needs a `package-lock.json` file.

- If your project needs no packages, first create `runthere.json` in its root with `{ "runthere": { "install": [] } }`.
- If it needs packages but has no `package-lock.json`, first set `install` and `dependencyFiles` as shown in [Settings](docs/reference.md#settings).

In PowerShell or `cmd`, go to your project folder. The first command previews what would be sent without sending it. The second runs for real.

```sh
node ../runthere/runthere.cjs --dry-run
node ../runthere/runthere.cjs node -v
```

The first run sends your full Git history, including any secrets in it, and installs the packages. See [Security](#security). Later runs send only what's new. You can now run your own command, such as `npx tsc --noEmit` or `npm test`.

If something goes wrong, run `node ../runthere/runthere.cjs --doctor` and follow the lines starting with `what to do:`.

## Everyday commands

Put options before the command.

| You want to | Command |
|---|---|
| Send once and run several checks | `node ../runthere/runthere.cjs --sequence "npx tsc --noEmit" "npx vitest run"` |
| Bring result files back | `node ../runthere/runthere.cjs --collect coverage npx vitest run --coverage` |
| Set a time limit in minutes | `node ../runthere/runthere.cjs --timeout 20 npm run build` |
| See recent runs | `node ../runthere/runthere.cjs --history` |
| Reread a run's output | `node ../runthere/runthere.cjs --show-output <run ID>` |
| Cancel | Ctrl+C stops the run on the remote machine too. If that machine can't be reached just then, the run stops after 5 minutes. |

The [reference](docs/reference.md) lists all options, exit codes and settings.

## Security

**Use `runthere` only with repositories, computers and networks you trust, and only within your own local network.** Do not open the SSH port of the remote machine to the internet.

- **No sandbox.** Commands run with the remote SSH account's permissions. This includes project tests, package scripts and the `install` and `prepare` commands in `runthere.json`. If someone else wrote the repository, read them before using the tool there.
- **What is sent.** The tool skips new files that Git ignores and sends the following items.
  - Git history and uncommitted changes
  - New files that Git does not ignore
  - The command and, with `--stdin`, the input
  - The branch name and the name of the sending computer
  - The `env` values from the settings
  - The address of `origin` without the username or password
- **Secret file check.** The tool checks only names, not contents, and blocks the transfer for new files with names like `.env`, `*.pem`, `*.key`, `id_rsa` or `credentials.json`. Files Git already tracks don't block it, and a file that looks like a secret in a commit about to be sent triggers only a warning.
- **What stays.** Code, history, logs and output stay on the remote machine. The tool masks known secret patterns in the log and saved output, but it can miss secrets, so keep them out of commands and output.
- **Values in temporary files.** A temporary script carries the command and `env` values in plain text and the `--stdin` input in Base64, which is not encryption. The script deletes itself when it starts, but if the transfer is interrupted before then, it can remain under `%USERPROFILE%` on the remote machine until a later run deletes it after 24 hours. If the tool is killed during upload, a copy can remain in your computer's temporary folder, and the tool won't delete it later. Do not put secrets in `env`.
- **Address search.** This applies only if `HostName` in your SSH configuration is a computer name. If that name is unreachable or a machine with another name answers, the tool may scan the local network for open SSH ports and try to log in with your alias to find the right machine. To prevent this, use an IP address for `HostName` or set `RUNTHERE_ADDRESS` to `-`. It saves the address it finds in `~/.runthere/address.json`.

## What was tried and what was not

| Tried | Where |
|---|---|
| Real runs with uncommitted changes, exit codes, packages, two runs at once, Ctrl+C and a lost connection (by ending `ssh`) | Windows 10 to Windows 11 with this version, Windows 10 to Windows 10 with earlier versions |
| `--setup` with a password typed by a person | Windows 10 to Windows 10, with an earlier state of 0.2.0 |
| First installation with `setup-remote.ps1` | Temporary Windows Server 2022 machine on GitHub, for every change |

**Not tried:** We have not tried a first installation with `setup-remote.ps1` on Windows 10 or 11. On those systems it has only shown its plan or found nothing to change. We haven't tested the firewall rule between two separate computers, run the undo commands on a real system or used Windows 11, Linux or macOS as the sending computer.

For versions, details and the full list, see [What was tried](docs/tested.md).

## More

| Topic | Where |
|---|---|
| Setup in detail, manual setup, undoing and removing it | [docs/setup.md](docs/setup.md) |
| Options, exit codes, settings, how it works, limits | [docs/reference.md](docs/reference.md) |
| Private repositories | [docs/reference.md](docs/reference.md#private-repositories) |
| Troubleshooting | [docs/reference.md](docs/reference.md#troubleshooting) |
| Trials and tests | [docs/tested.md](docs/tested.md) |
| Changes | [CHANGELOG.md](CHANGELOG.md) |

## License

MIT. See [LICENSE](LICENSE).
