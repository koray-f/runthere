# Setup in detail

[README](../README.md) · [Türkçe](setup.tr.md)

The short way is in the [quick start](../README.md#quick-start). This page explains what the two setup tools do, how to do the same by hand, and how to undo and remove everything.

## What `setup-remote.ps1` does

It runs on the remote machine. With `-WhatIf` it only reads and shows the plan. Otherwise it needs PowerShell as administrator, shows the plan and asks before it changes anything. `-Yes` skips the question.

It only changes what is missing:

- It installs the OpenSSH server, which is an optional Windows feature.
- It allows SSH (port 22) from the local subnet. If a rule is already narrower, it does not add addresses to it. Your active network may be marked "Public". If the script then creates or narrows the rule, the rule covers that profile too, and the script tells you.
- It makes Windows PowerShell the login shell. **This affects every SSH login on that machine.**
- It starts the SSH service and sets it to start automatically.
- It adds your public key, if you pass one with `-PublicKeyFile`.

It does not change whether SSH accepts passwords. It does not install Git or Node.js, but it tells you if one is missing.

At the end it prints the command for the sending computer and the fingerprint of the remote machine. If it changed something, it also prints the commands that undo the changes and saves them in `C:\ProgramData\ssh\runthere-undo-<date>-<time>.txt`.

Exit code 0 means done, 1 means an error and 2 means not approved.

It stops if a firewall rule blocks the connection. It also stops at a disabled rule that allows addresses outside the local network.

## What `--setup` does

It runs on the sending computer. It shows a plan and asks first. Then it creates an SSH key if you have none, puts the public key on the remote machine and adds the alias to `~/.ssh/config`.

If the account is an administrator, the key gives access to every administrator account on that machine.

Only `ssh` asks for the password, and the tool does not read or store it. Nothing appears on the screen while you type.

At the first connection `ssh` shows a fingerprint. Continue only if it matches the one the script printed.

`--dry-run` shows the plan and changes nothing, while `--yes` approves the plan without asking.

## The key file of administrators

There is a shared key file for administrators, and a key in it gives access to every administrator account on that machine. `setup-remote.ps1` and `--setup` tell you this before you approve.

If the file is not empty, both check who controls it. When an account that is not an administrator owns it or can write to it, they stop and leave it untouched. `setup-remote.ps1` checks this when you pass `-PublicKeyFile`.

## Account without a password

Windows does not let such an account log in over SSH with a password, so do this:

1. On the sending computer, first create a key named `runthere_ed25519` with the `ssh-keygen` command in [step 2 of the manual setup](#2-ssh-key).
2. Copy only the `.pub` file to the remote machine.
3. Pass it to the script:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\setup-remote.ps1 -PublicKeyFile .\runthere_ed25519.pub
```

Then run `--setup` as in the quick start.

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

## Undoing and removing it

**Undoing the changes of `setup-remote.ps1`.** Run the commands that the script printed, in PowerShell as administrator and in the same order. They are also in `C:\ProgramData\ssh\runthere-undo-<date>-<time>.txt`. If there are several files, start with the newest. The undo commands have been run only by automated tests with a stand-in for the system.

**Removing `runthere`.** Make sure that no run is active. The names in angle brackets are explained in [How it works](reference.md#how-it-works).

On the remote machine:

- Under `%USERPROFILE%`, delete `<remoteFolder>`, `<remoteFolder>-work`, `runthere-log`, `<remoteFolder>.lock` and `<remoteFolder>.install`.
- If there are files from interrupted runs (named in that section), delete them too.
- Remove the line with your key from the `authorized_keys` or `administrators_authorized_keys` file.

On the sending computer:

- Delete `~/.runthere` and `~/runthere-results`. The second one contains your collected files.
- Delete the `Host runthere` block in `~/.ssh/config` and the key files.

The OpenSSH server, its firewall rule and the login shell setting stay. Remove them only if nothing else uses them.
