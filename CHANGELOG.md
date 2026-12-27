# Changelog

## 0.2.0 (unreleased)

- `--setup [<account>@<address>]` connects your computer to the remote machine: it creates an SSH key if there is none, puts the public key there, adds the SSH alias and runs `--doctor`. It shows a plan and asks first; `--dry-run` only shows the plan and `--yes` approves it.
- `setup-remote.ps1` prepares the remote machine. It shows a plan, asks before it changes anything, prints how to undo the changes and saves those commands to a file.
- A key in the shared administrator key file gives access to every administrator account; both tools say so before you approve. If an account that is not an administrator can change that file or owns it, and it is not empty, they stop and leave it untouched.
- `setup-remote.ps1` stops at a firewall rule that blocks the connection and at a disabled rule that allows addresses outside the local network.
- If `ssh` is ended from outside before the first message arrives, its exit code is no longer taken for the result of your command. You get 122 if the run may have started, and 125 if it did not.
- Ctrl+C at the moment `ssh` starts now ends with code 130. Before, the code of the script that could not run was shown as the result.
- Ctrl+C pressed while your files are being prepared is no longer lost now and then: `git` does not join your console any more.
- Preparing a run no longer reads every file of your repository again, only the files that Git sees as changed. In a repository with 6,435 files this step took 0.8 instead of 2.3 seconds (median of 10 runs each on one computer).
- Shorter README. The setup details, the reference and the list of trials moved to `docs/`, in English and Turkish.
- Tried from a Windows 10 to a Windows 11 computer that was already set up.

## 0.1.0

- First public version.
