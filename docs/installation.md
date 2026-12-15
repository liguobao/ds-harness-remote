# Remote plugin installation

[简体中文](installation.zh.md)

The sole installer is `scripts/install.sh`. There are no Windows, separate uninstall or token-wrapper scripts.

## Online updates in DSH Plugin management

Starting with DSH 0.2.2, Remote **installed from npm** can check for versions and update under **Extensions / Plugin management → ds-harness-remote**. The official DSH plugin manager owns the update. With hot reload, it stops the old version before installing the new one and attempts to restore the previous version if installation fails or is cancelled. Restoration can also fail; check the final result in Plugin management and restart when requested.

GitHub, local directory, `file:` and `link:` installations are not eligible for official online updates. To switch to npm, use the same Desktop's official `dsh` launcher:

```sh
dsh plugin --profile desktop add -w ds-harness-remote@latest
```

For a Web Host, use its actual launcher, `DSH_HOME` and profile (usually `web`). Restart when requested after switching sources, then check versions in Plugin management. Keep the profile and Remote credential directory.

The local Remote dialog offers an update only after its registry check finds a newer version and official Plugin management marks the installation updatable. Other sources retain a release link. Updating Remote interrupts its connections; operate locally. Before upgrade or downgrade, stop every Harness process and back up profiles and credentials; see the [integration guide](plugin-integration.md).

## Linux: DSH, one-time registration and boot startup

The Linux installer requires root. New installations create a dedicated `dsh` system user. The service and Remote tools run as `dsh`.

### Install

Download and inspect the script first. This example reads the token privately inside a root shell rather than putting it in command arguments or shell history:

```sh
curl -fsSL https://dsh.r2049.cn/app/install.sh -o install.sh
# Inspect the downloaded script before running:
sudo -H bash -c '
  read -r -s -p "One-time Host registration token: " token; printf "\n"
  DSH_REMOTE_REGISTRATION_TOKEN="$token" bash ./install.sh
'
```

Omit `sudo -H` when already in a root shell.

Repository changes do not update the hosted script automatically. An older hosted script can still require Node.js in root's PATH. `sudo` can hide Node.js installed with `nvm`. For a repository checkout, replace `./install.sh` above with `./scripts/install.sh`. The updated repository script uses private Node.js for new installations. It does not load the caller's nvm. If the `dsh` user installed nvm, `DSH_COMMAND` can select its executable.

The installer:

1. New Linux installations check `DSH_COMMAND` or the managed launcher. An explicit launcher must run as `dsh`. macOS and root compatibility mode can use DSH on PATH.
2. If absent, installs official Node.js 24.22.3, DSH and private pnpm 12.25.1 under `/opt/ds-harness-remote/runtime.*`. The Node.js archive is pinned to the [official SHA-256 checksums](https://nodejs.org/dist/v24.22.3/SHASUMS256.txt). The stable launcher is `/opt/ds-harness-remote/bin/dsh`, reused on subsequent runs.
3. Installs/updates Remote using official `dsh plugin` management, defaulting to the `web` profile and npm `latest`.
4. If a token is supplied, exchanges it through the existing Host registration-code API and persists device credentials. The token is not written to logs, service configuration or persistent device-credential fields. It is not a model API key.
5. Creates the `dsh` system user and its private home. Verifies the official Web Host startup. Configures and starts its systemd service. No login or linger is needed.

It does not change system Node.js, global PATH or npm configuration, or install OS dependencies through apt/yum. Initial bootstrap requires Linux x64/arm64 with libraries compatible with official Node.js binaries, plus existing `curl`, `tar` and `sha256sum`. Automatic services require a working systemd system manager; use `DSH_REMOTE_AUTOSTART=0` in non-systemd containers to skip service setup.

Without a token, registration is skipped; sign in through Remote later. A running service does not mean the Host is authorized or online. Network access, occupied ports and model-provider configuration can also affect initial operation.

### Inspect the service

For the default profile:

```sh
sudo systemctl status ds-harness-remote-web.service
sudo systemctl is-enabled ds-harness-remote-web.service
```

Web binds only to `127.0.0.1`. The installer checks systemd process state, not end-to-end Host availability in a client.

### Reinstallation and safety

Remote credentials live under `$DSH_HOME/ds-harness-remote`. New Linux installations use `/var/lib/ds-harness-remote/.dsh` as `DSH_HOME`. The installer moves an old `remote` directory before credential access. The first startup after an upgrade does the same. No manual migration command or re-pairing is needed.

Before moving, migration verifies the known Remote layout, device key pairs, trusted-peer fingerprints, credential device IDs and Server scope hashes. Unknown files or inconsistent records stop migration; a directory name alone is not treated as proof of ownership. The entire directory moves together, retaining identities, Server scopes, tokens and trusted peers.

If a verified directory cannot be moved because of permissions, a busy filesystem or a filesystem boundary, Remote records the fallback choice outside the credential tree, and this and subsequent processes continue using the same legacy directory. It does not create replacement identities or clear authorization. If this record cannot be saved, startup stops without changing credentials. This fallback requires the original directory to remain intact and the destination to remain absent. Stop old Harness instances as part of upgrading/restarting; if both directories exist, or locks or symlinks are found, migration stops without merging or overwriting credentials.

Older installer releases used `/opt/dsh-remote` and `dsh-remote-<profile>.service`. These names are not automatically migrated. The installer refuses to proceed if an owned legacy service is still active or enabled. Before reinstalling with the new defaults, stop and disable the old service (for the default profile: `sudo systemctl disable --now dsh-remote-web.service`). Old `dsh-remote` settings are no longer imported; configure Remote again after reinstalling.

- Routine updates do not need another token. A consumed one-time token cannot be reused.
- Existing Host credentials are never silently replaced. Stop the original Host and sign out through official controls before changing accounts with a fresh token.
- If registration succeeds but service startup fails, credentials remain. Repair the environment and rerun without a token.
- Units carry a canonical `DSH_HOME` ownership marker. Only matching installer-managed units are updated. Different homes, unmarked legacy units and symlinks are not taken over.
- Existing root services do not migrate to `dsh` automatically. Stop the service first. Back up the full profile and credentials. Check identity and file ownership before manual migration. To keep updating the root service, set `DSH_SERVICE_USER=root`. Keep its original `DSH_HOME`.
- Web capability and unit ownership are preflighted before token redemption. Headless, SDK and terminal-only profiles (including `dsh-tui`) do not get Web units; use `DSH_REMOTE_AUTOSTART=0` and manage those processes separately. For TUI profiles, install the matching standalone [ds-harness-remote-tui bundle](../packages/tui/README.md); enable only one Remote Host entry.
- Only matching managed services are started/restarted. Other DSH processes are not stopped automatically; exit old foreground processes using the same home to prevent connection replacement or port conflicts.
- Legacy services and runtimes are not migrated or deleted. Credentials are retained and their directory migration follows the rules above. There is no automatic rollback; failed bootstrap directories may remain for inspection.

### Existing root service

To keep the root service and its Host identity, update with its existing launcher and `DSH_HOME`. For example, use this command if the service uses `/opt/dsh-remote/bin/dsh` and `/root/.dsh`:

```sh
sudo -H env DSH_SERVICE_USER=root DSH_HOME=/root/.dsh \
  DSH_COMMAND=/opt/dsh-remote/bin/dsh bash ./install.sh
```

This command needs an installer version that supports `DSH_SERVICE_USER`. If the hosted script is older, run `./scripts/install.sh` from this repository.

To use the dedicated `dsh` user and a new Host identity, stop the old service. Back up the original profile and credentials. Move its unit out of the systemd directory. Then run the command under **Install** with a new registration token. Do not set `DSH_SERVICE_USER=root`. The installer does not copy the old credentials.

```sh
sudo systemctl show ds-harness-remote-web.service -p ExecStart -p WorkingDirectory -p FragmentPath
sudo systemctl disable --now ds-harness-remote-web.service
sudo test ! -e /root/dsh-root-backup
sudo test ! -e /root/ds-harness-remote-web.service.root-backup
sudo cp -a /root/.dsh /root/dsh-root-backup
sudo mv /etc/systemd/system/ds-harness-remote-web.service /root/ds-harness-remote-web.service.root-backup
sudo systemctl daemon-reload
```

Check the service's actual `ExecStart`, `WorkingDirectory`, and unit path first. Adjust these commands when the paths differ. Confirm each command succeeds before the next. The new Host identity needs a new registration token or a later login.

## macOS: reuse Desktop / CLI

Run as a normal user:

```sh
curl -fsSL https://dsh.r2049.cn/app/install.sh | bash
```

The installer prefers Desktop's official launcher under `~/Applications` or `/Applications`, otherwise `dsh` on PATH. Both present is valid; neither present fails. It does not install Desktop, DSH or Node.js, or create services.

Desktop defaults to `desktop`; standalone CLI defaults to `web`. Override with `DSH_COMMAND` / `DSH_PROFILE`. Token registration uses the same installer; restart the selected Desktop/CLI manually afterward. Without a token, sign in through Remote or the standalone `ds-harness-remote login` CLI.

Alternatively, open Desktop **Extensions / Plugin management** and install from npm:

```text
ds-harness-remote@latest
```

An ordinary standalone CLI cannot manage the reserved `desktop` profile; use Desktop's official launcher.

## Options and environment

| Setting | Meaning |
| --- | --- |
| `DSH_COMMAND` | Existing launcher; an invalid explicit selection fails rather than switching instances |
| `DSH_PROFILE` | Selected profile; standalone defaults to `web`, Desktop to `desktop` |
| `DSH_HOME` | New Linux installations use `/var/lib/ds-harness-remote/.dsh`; root compatibility mode and macOS retain the existing value |
| `DSH_SERVICE_USER` | Defaults to `dsh` on Linux; set `root` for an existing root service |
| `REMOTE_VERSION` | Remote release, default npm `latest` |
| `INTELLIGENT_UI` | `1` also installs the Intelligent UI companion into the same profile; default `0` |
| `INTELLIGENT_UI_VERSION` | Intelligent UI release when `INTELLIGENT_UI=1`, default npm `latest` |
| `DSH_VERSION` | New Linux DSH installation version, default npm `latest`; does not upgrade an existing DSH |
| `DSH_REMOTE_REGISTRATION_TOKEN` | One-time Host token; private interactive input is recommended |
| `DSH_REMOTE_AUTOSTART=0` | Skip Linux service setup/start; root is still required |
| `DSH_INSTALL_ROOT` | Linux private bootstrap root, default `/opt/ds-harness-remote`; absolute path required |
| `DSH_SYSTEMD_DIR` | System unit directory, default `/etc/systemd/system`; leave unchanged for ordinary deployments |

`bash install.sh --token '<one-time-token>'` and a positional token are also accepted, but may expose it through process listings or shell history. Do not use shell tracing/debugging with credentials. Invalid, expired or consumed tokens fail registration.

## Stop and remove

Disable the Linux system service first, replacing `web` with the actual profile:

```sh
sudo systemctl disable --now ds-harness-remote-web.service
```

Then use the same launcher, profile and `DSH_HOME` with official plugin removal. For the default newly bootstrapped launcher:

```sh
sudo sh -c 'cd /var/lib/ds-harness-remote && exec runuser -u dsh -- env -i HOME=/var/lib/ds-harness-remote DSH_HOME=/var/lib/ds-harness-remote/.dsh PATH=/opt/ds-harness-remote/bin:/usr/local/bin:/usr/bin:/bin /opt/ds-harness-remote/bin/dsh plugin --profile web remove -w ds-harness-remote'
```

Use Desktop Plugin management on Desktop. Runtime directories, profiles, device credentials and unit files are not automatically deleted. Windows users can still use official Plugin management or an existing Harness CLI, but no Windows installer is maintained here.

## Download source and validation limits

If the domain is unavailable, replace `https://dsh.r2049.cn/app` with `https://raw.githubusercontent.com/liguobao/ds-harness-remote/main/scripts`. The hosted endpoints may serve an older script until deployment catches up.

Smoke checks with mocked downloads/systemctl and temporary target directories are not clean-server installation, production token redemption or reboot acceptance. Verify the service on the target server and confirm the Host is online in a client. Repository updates do not deploy hosted scripts automatically.
