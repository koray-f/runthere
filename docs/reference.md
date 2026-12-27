# Reference

[README](../README.md) · [Türkçe](reference.tr.md)

The examples assume that the folder `runthere` is next to your project folder.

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

1. The tool uses a separate Git index to turn your working tree into a commit. Your files, your index and your branch stay as they are. Only files that Git sees as changed are read again.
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

## Limits

- Remote commands run through `cmd.exe`. A command that needs another shell must start it itself.
- The default settings assume a Node.js project with npm.
- Work copies are reused. Ignored files and caches from earlier runs can still be there.
- The content of submodules and nested repositories is not sent.
- Local changes to files marked `skip-worktree` or `assume-unchanged` are not sent.
- Very long command lines are rejected. Use `--stdin` or a file for long lists.
- A command argument cannot contain a line break.
- Text files may get other line endings on the remote machine, because its own Git setting (`core.autocrlf`) applies there. A `.gitattributes` file in your project, for example with `* text=auto eol=lf`, makes them the same everywhere.
- If you change a rule in `.gitattributes`, a file that is otherwise untouched counts as unchanged, like in `git status`, and is sent as it was committed.

## Troubleshooting

**The setup does not work and you do not know why.** Run `--doctor` and follow the `what to do:` lines.

**"no connection" (exit code 255).** Check that the remote machine is on and that `ssh runthere` works without a prompt. If you use another alias, check `RUNTHERE_HOST`.

**"the ssh login shell of the remote machine is not PowerShell".** Set `DefaultShell` as shown in [Manual setup](setup.md#manual-setup).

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
