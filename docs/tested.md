# What was tried

[README](../README.md) · [Türkçe](tested.tr.md)

The trials used small sample projects. They do not show how `runthere` behaves with your project or your network.

## Windows 10 to Windows 11

On 27 December 2026, with the `runthere.cjs` of this version. Sending computer: Windows 10 Pro, Node.js 20.10, Git 2.49. Remote machine: Windows 11 Pro (build 26300), Node.js 26.15, Git 2.56. SSH and the alias were already set up on both.

Each of these ran 3 times with a project that has one npm package:

- The first run installed the package. Later runs without a change did not install it again. After a change of the lock file, the work copy got its own packages.
- Two runs at the same time, from two branches and from the same folder. Each one saw its own files and returned its own exit code.
- Ctrl+C in a pseudo-terminal: while the command ran, pressed twice, and during a `prepare` step. The exit code was 130, no process of the run was left on the remote machine, and the next run worked.
- A lost connection, by ending the `ssh` process on the sending computer. The exit code was 122, and the run ended after the `--grace` time or was finished and recorded within it.

Ctrl+C and a lost connection were also tried once at each of 8 moments between 0.3 and 4.5 seconds after the start. At some of these moments there was no connection to end.

These ran twice with a project without packages: `--doctor`, `--check`, `--dry-run`, exit codes, uncommitted, new and deleted files, Turkish letters in file and folder names, `--sequence`, `--collect`, `--stdin`, the secret file check, `--history` and `--show-output`. `--timeout` ran once.

**Time.** With that project the first run took 9 seconds. Repeating `node -v` without a change took 7.3 to 8.4 seconds, so this is about the cost of a run without the command itself. Runs with changed files took up to 11.5 seconds.

**Setup.** On the Windows 11 machine `setup-remote.ps1` ran only with `-WhatIf`. It reported all four steps as already done. The service, the login shell, the firewall rule and the key files were the same before and after.

## Windows 10 to Windows 10

Between 24 and 27 December 2026, with earlier versions. Both computers had Node.js 20.

- Packages, two runs at once, Ctrl+C and a lost connection, at least 3 times each.
- `--doctor`, `--check`, `--dry-run`, uncommitted changes, exit codes, `--sequence`, `--collect`, `--stdin`, `--timeout`, the secret file check, `--history` and `--show-output`, with a small project without packages.
- A person ran `--setup` with an administrator account and typed the password. Login then worked without a password. This was an earlier state of version 0.2.0.
- `--setup` with a standard account, with a small program in front of `ssh`. A scan did not find the password in the files of the remote machine that it checked, but 6 locked files could not be read.

## Temporary Windows Server machines

A [workflow on GitHub](../.github/workflows/checks.yml) runs for every change on Windows Server 2022 and 2025. One machine is both sides there.

- `setup-remote.ps1`: a first installation from nothing on Server 2022. Server 2025 already comes with the SSH server, and the script starts from there. A second run changes nothing. The firewall rule is read back, but no second computer connects.
- `--setup` with an administrator account: permissions of the key file, login by alias, `--doctor`, and a run that returns its exit code. A program, not a person, types the password.
- An administrator account without a password, with `-PublicKeyFile`.
- Packages, two runs at once, Ctrl+C and a lost connection.

## Speed of the preparation

Before each run, your working tree is turned into a commit. In a repository with 6,435 files (101 MB) this step took 0.8 seconds. Before version 0.2.0 was changed to reuse the state that Git already knows, it took 2.3 seconds. These are medians of 10 runs each on one Windows 10 computer. In small repositories the difference is small.

## Automated tests

They run on GitHub for every change, on Windows Server 2025 with Node.js 20 and 24. They use a stand-in for `ssh`, and the tests of `setup-remote.ps1` use a stand-in for the system.

On 27 December 2026 they also ran on the Windows 11 computer with Node.js 26: 539 passed and 3 were skipped. Two of the skipped tests stop `--dry-run` with a signal and do not run on Windows. The third needs a session without administrator rights.

The tool itself needs no packages, but the tests need Jest, ts-jest and TypeScript. These are installed only in this repository.

```sh
npm install
npm test
```

Most tests that run the remote script need Windows. Some tests have time limits of a few seconds or less, so they can fail on a busy computer. Run them again in that case.

## Not tried

- A first installation with `setup-remote.ps1` on Windows 10 or 11
- `--setup` with a Windows 11 remote machine
- Windows 11 as the sending computer
- The firewall rule between two separate computers
- The undo commands of `setup-remote.ps1` on a real system
- The manual setup commands in this form, and the removal steps
- Fetching from `origin` with a real remote machine
- A connection that breaks because of the network itself (cable, Wi-Fi, standby)
- Linux or macOS as the sending computer
- Node.js versions other than 20 on the sending computer, between two computers
- Windows Server between two separate machines
- PowerShell 7 as the login shell of the remote machine
- `--hook` in a running coding agent
- A key loaded in an SSH agent, and the deploy key setup for private repositories

## The internal tool behind it

`runthere` is the public version of an internal tool. That tool ran about 7,600 commands on the author's own computers between 19 and 27 December 2026. It is not the same program: its names and some of its parts differ. So this number says nothing certain about `runthere` itself.
