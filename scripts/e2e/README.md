# Remote compatibility E2E

Two tiers exist; do not present one as the other.

## Tier 1: current-tree transport E2E

`packages/plugin/tests/e2e-compat.test.ts` starts a real `apps/server` instance, a real Host connection,
and real client transports. The HostC path uses `ClientConnection`; the App path uses the App's
`SecureTransport` + `RemoteClientCore` core under Node. The App path is a transport-core twin, not the
App UI or a physical-device test.

```sh
pnpm --dir packages/plugin exec vitest run tests/e2e-compat.test.ts
```

## Tier 2: historical HostC matrix

Create one worktree per release and install/build it:

```sh
git worktree add --detach ../dsh-compat-v068 v0.6.8
git worktree add --detach ../dsh-compat-v069 v0.6.9
pnpm --dir ../dsh-compat-v068 install --frozen-lockfile
pnpm --dir ../dsh-compat-v069 install --frozen-lockfile
pnpm --dir ../dsh-compat-v068 --filter './packages/**' -r build
pnpm --dir ../dsh-compat-v069 --filter './packages/**' -r build
```

Then run the matrix from this checkout:

```sh
DSH_COMPAT_V068=/absolute/path/to/dsh-compat-v068 \
DSH_COMPAT_V069=/absolute/path/to/dsh-compat-v069 \
pnpm exec tsx scripts/e2e/compat-matrix.ts
```

Each row starts an isolated real Server, a real `HostPluginRuntime`, and a real `ClientConnection`,
then calls `harness.remote.call` for `session/list`. Rows cover current/current, current/0.6.9,
0.6.9/current, 0.6.9/0.6.9, current/0.6.8, 0.6.8/current, and 0.6.8/0.6.8.

Use Relay-only (`forceRelay: true`) so ICE/NAT variation cannot mask wire incompatibility. Add a
separate WebRTC tier if network-path compatibility is the question.

## App device tier

The App UI/native path is `AndroidRemoteConnection` in `packages/app-core`. It requires a real
React Native/Expo runtime and must be run on an emulator or device:

```sh
adb devices
```

If no device is attached, report the App device tier as skipped. A Node transport-core pass is not
evidence for App UI, native Noise/WebRTC, lifecycle, or physical-network behavior.

## Notes

- The Server is the current worktree; record its commit alongside any compatibility claim.
- Temp state roots are created with `mkdtemp` and intentionally not recursively deleted.
- Do not log access tokens, refresh tokens, prompts, or decrypted payloads.
