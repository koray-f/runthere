# runthere

[Türkçe](README.tr.md)

`runthere` runs a command on a second Windows computer in your local network: your tests, a type check, a build. It sends your Git repository as it is now, including changes you have not committed. You see the output and the exit code in your own terminal.

This is a real run, with names and paths changed. The command ran on the other computer:

```
> node ../runthere/runthere.cjs node -v
runthere: 83192710 is already on the remote machine, nothing to transfer
runthere: work copy slot-my-laptop-1
runthere: my-laptop-main @ 83192710 > node -v  [run 20261227-163303-ce58]
v26.15.1
runthere: total 8.4 s (until ssh returned; stages: node ../runthere/runthere.cjs --history)
```

**It fits if** you have a second Windows computer on the same network and your tests or builds take long, or if you want to check changes before you commit them.

**It does not fit if**

- the command takes only seconds: sending and starting alone took 7 to 12 seconds in our trial
- the command has to change your local files: changes made on the other computer stay there, except result files that you ask for
- the command needs an interactive terminal
- the other computer runs Linux or macOS, or is reachable only over the internet

**Status:** early version, one Node.js file without dependencies. It was tried from a Windows 10 computer to a Windows 10 and to a Windows 11 computer. A first installation on Windows 10 or 11 has not been tried. See [What was tried](#what-was-tried-and-what-was-not).

## Quick start

You work on the **sending computer**. The **remote machine** runs the command. Both must be in the same local network, and one you trust. Install these first, the setup does not do it:

- Sending computer: [Node.js](https://nodejs.org) 18 or later, [Git](https://git-scm.com), and the OpenSSH client. `ssh -V` shows whether you have it.
- Remote machine: Windows, Git, and the tools your project needs. By default these are Node.js and npm.

### 1. Prepare the remote machine

Open PowerShell on the remote machine. Download the script, read it and look at its plan. With `-WhatIf` it changes nothing.

```powershell
cd $HOME
Invoke-WebRequest -UseBasicParsing -Uri https://raw.githubusercontent.com/koray-f/runthere/main/setup-remote.ps1 -OutFile setup-remote.ps1
notepad .\setup-remote.ps1
powershell -NoProfile -ExecutionPolicy Bypass -File .\setup-remote.ps1 -WhatIf
```

Then open PowerShell as administrator, go to the same folder and run it. It shows the plan again and asks before it changes anything.

```powershell
cd C:\Users\<account>
powershell -NoProfile -ExecutionPolicy Bypass -File .\setup-remote.ps1
```

It changes only what is missing:

- It installs the OpenSSH server and starts it, also after every restart of the machine.
- It opens SSH (port 22) in the firewall, only for the local subnet. If Windows has marked your network as public, this applies there too, and the script warns you.
- It makes Windows PowerShell the program that starts at an SSH login (the login shell). **This applies to every SSH login on that machine.**

It does not turn off SSH login with a password. At the end it prints the command for step 2 and a fingerprint, so keep them. If it changed something, it also prints the commands that undo it. [Details](docs/setup.md#what-setup-remoteps1-does)

### 2. Connect your computer

**If the account on the remote machine is an administrator, the key from this step gives access to every administrator account there.** Use a standard account if you want narrower access.

On the sending computer, open PowerShell in the folder that contains your project folder, so that `runthere` ends up next to it. The last line is the command that the script printed.

```powershell
git clone https://github.com/koray-f/runthere.git
cd runthere
node runthere.cjs --setup <account>@<address>
```

It shows a plan and asks first. Then it creates an SSH key of its own, puts the public part on the remote machine and adds the name `runthere` to your SSH configuration (an alias). At the first connection, continue only if the fingerprint matches the one from step 1. `ssh` asks for the password of the remote account; nothing appears while you type it.

The key has no passphrase, because `runthere` cannot answer a question. Whoever gets the file `~/.ssh/runthere_ed25519` can log in to the remote machine.

The account has no password? See [Account without a password](docs/setup.md#account-without-a-password).

### 3. Run a command

Your project must be a Git repository with at least one commit. By default its packages are installed with `npm ci`, which needs a `package-lock.json`.

- Your project needs no packages: first create a file `runthere.json` in its root with `{ "runthere": { "install": [] } }`.
- It needs packages but has no `package-lock.json`: first set `install` and `dependencyFiles`, see [Settings](docs/reference.md#settings).

Go to your project folder in PowerShell or `cmd`. The first command shows what would be sent, without sending it. The second one runs for real.

```sh
node ../runthere/runthere.cjs --dry-run
node ../runthere/runthere.cjs node -v
```

The first run sends the full Git history and installs the packages. Later runs send only what is new. A secret that is already in the Git history is sent too, see [Security](#security). Now use your own command, for example `npx tsc --noEmit` or `npm test`.

If something does not work, run `node ../runthere/runthere.cjs --doctor` and follow the lines that start with `what to do:`.

## Everyday commands

Options go before the command.

| You want to | Command |
|---|---|
| Run several checks with one send | `node ../runthere/runthere.cjs --sequence "npx tsc --noEmit" "npx vitest run"` |
| Bring result files back | `node ../runthere/runthere.cjs --collect coverage npx vitest run --coverage` |
| Set a time limit in minutes | `node ../runthere/runthere.cjs --timeout 20 npm run build` |
| See the last runs | `node ../runthere/runthere.cjs --history` |
| Read the output of a run again | `node ../runthere/runthere.cjs --show-output <run ID>` |
| Cancel | Ctrl+C. The run stops on the remote machine too, or after 5 minutes if that machine cannot be reached just then. |

All options, exit codes and settings are in the [reference](docs/reference.md).

## Security

**Use `runthere` only with repositories, computers and networks you trust, and only within your own local network.** Do not open the SSH port of the remote machine to the internet.

- **No sandbox.** Commands run with the rights of the remote SSH account. This includes the tests and package scripts of the project and the `install` and `prepare` commands in `runthere.json`. If someone else wrote the repository, read them before you use the tool there.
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

## What was tried and what was not

| Tried | Where |
|---|---|
| Real runs: uncommitted changes, exit codes, packages, two runs at once, Ctrl+C, lost connection (by ending `ssh`) | Windows 10 to Windows 11 with this version, Windows 10 to Windows 10 with earlier ones |
| `--setup` with a password typed by a person | Windows 10 to Windows 10, with an earlier state of 0.2.0 |
| First installation with `setup-remote.ps1` | Temporary Windows Server 2022 machine on GitHub, for every change |

**Not tried:** a first installation with `setup-remote.ps1` on Windows 10 or 11 (there it has only shown its plan or found nothing to change), the firewall rule between two separate computers, the undo commands on a real system, Windows 11 as the sending computer, and Linux or macOS as the sending computer.

Versions, details and the full list: [What was tried](docs/tested.md).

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
