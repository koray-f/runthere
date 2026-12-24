# Changelog

## 0.2.0 (unreleased)

- `--setup [<account>@<address>]` connects your computer to the remote machine: it creates an SSH key if there is none, puts the public key there, adds the SSH alias and runs `--doctor`. It shows a plan and asks first; `--dry-run` only shows the plan and `--yes` approves it.
- `setup-remote.ps1` prepares the remote machine. It shows a plan, asks before it changes anything and prints how to undo the changes.
- A key in the shared administrator key file gives access to every administrator account; both tools say so before you approve. If an account that is not an administrator can change that file or owns it, and it is not empty, they stop and leave it untouched.
- `setup-remote.ps1` stops at a firewall rule that blocks the connection and at a disabled rule that allows addresses outside the local network.

## 0.1.0

- First public version.
