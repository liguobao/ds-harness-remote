# ds-harness-remote-tui

This package adds a Remote Host entry to a dsh-TUI profile.
It loads the official Host Remote API suite before the Remote entry.
The development dependencies target Harness `0.2.3-alpha.4`.
The release bundle uses Host API packages from the DSH installation.
This directory contains the development entry and contract checks. The [release bundle](../tui/README.md) lives in `packages/tui`.
Use `ds-harness-remote login` to sign in from the terminal.
Use `ds-harness-remote status` to read the Host status.

The package does not add an entry to the browser or Desktop profile.
Do not run this entry with another Remote Host that uses the same device identity.

## Development checks

Run these commands from the repository root:

```bash
pnpm --filter ./packages/tui-plugin check
pnpm --filter ./packages/tui-plugin build
pnpm --filter ./packages/tui-plugin test
```

The test checks the built bundle and its profile patch.
It does not replace a real dsh-TUI and Android connection test.
