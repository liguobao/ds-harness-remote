# Contributing to ds-harness-remote

[简体中文](../docs/CONTRIBUTING.zh.md)

Thank you for your interest in contributing to `ds-harness-remote`. Whether you are reporting a bug, improving documentation or translations, testing across devices, or submitting a pull request, this guide explains how the repository is organized and how changes are verified.

Division of roles: [`AGENTS.md`](../AGENTS.md) (and mobile guides [`packages/app-core/AGENTS.md`](../packages/app-core/AGENTS.md), [`apps/android/AGENTS.md`](../apps/android/AGENTS.md), [`apps/ios/AGENTS.md`](../apps/ios/AGENTS.md)) define architectural invariants and task completion gates; this document provides local commands and the minimal verification matrix; `.github/workflows/` enforces CI checks. For the full documentation index and roadmap, see [`docs/README.md`](../docs/README.md) and [`docs/TODO.md`](../docs/TODO.md).

## Ways to contribute and repository scope

- **Report bugs or propose features**: Blank issues are disabled (`blank_issues_enabled: false`). Please open an issue using one of the Chinese or English forms in [`.github/ISSUE_TEMPLATE/`](ISSUE_TEMPLATE/).
- **Improve docs and localization**: Clarify guides, keep translations aligned, or add troubleshooting details.
- **Test across environments**: Verify behavior on real Desktop, Web, Android, iOS, HarmonyOS, TUI, or self-hosted server setups.
- **Submit code and tests**: Fix bugs, strengthen protocol/state-machine coverage, or implement scoped enhancements.

### What lives in this repository

| Area | Scope |
| --- | --- |
| `packages/plugin` | DeepSeek Harness Remote Host plugin, local workspace entry, Remote Agent Tools, and `ds-harness-remote` CLI |
| `packages/tui` & `packages/tui-plugin` | Standalone `ds-harness-remote-tui` host bundle (`packages/tui`) and its unpublished development/contract verification package (`packages/tui-plugin`) |
| `packages/{protocol,crypto,p2p,webrtc,client-core}` & `packages/protocol/fixtures/` | Shared wire protocol schemas, Noise/crypto primitives, WebRTC transport, shared client core, and conformance vectors |
| `packages/app-core`, `apps/android`, `apps/ios` | Shared React Native / Expo mobile application code (`packages/app-core`) plus Android and iOS app shells |
| `apps/harmony` | Native HarmonyOS client (ArkTS + ArkWeb WebRTC), built outside the pnpm workspace |
| `apps/server` | Minimal single-account self-hosted server (blind Noise/control relay, optional WebRTC/TURN, Docker/Compose) |
| `apps/browser` | Chrome/Edge MV3 launcher extension |

### Out of scope

- Multi-account servers, Remote Web session UIs, Admin frontends/backends, databases/migrations/queues, and Kubernetes/Terraform setups are out of scope for this repository. [`docs/server.md`](../docs/server.md) documents the full hosted service design for protocol reference and does not represent implemented features of `apps/server`.

## Prerequisites and quick start

### Base toolchain

- **Node.js `^24.22.3 || >=26.13.1`** (declared in `packages/tui/package.json` `engines`; CI runs on `24.22.3`)
- **`pnpm@9.15.4`** (declared in `packageManager` in root `package.json`; on Node 24 you can run `corepack enable`, and on Node 26+ or setups without Corepack install `pnpm@9.15.4` directly, e.g. `npm install -g pnpm@9.15.4`)
- `.npmrc` sets `node-linker=hoisted` to stay compatible with Windows path length limits.

Install dependencies and build the workspace packages first:

```bash
pnpm install --frozen-lockfile
pnpm --filter './packages/**' -r build
```

Root `package.json` intentionally has **no `scripts`** because it serves as the DSH Desktop GitHub installation boundary. Run workspace commands with `pnpm -r` or `pnpm --filter`.

### Per-component notes

- **Host plugin (`packages/plugin`)**: Run `pnpm --filter ./packages/plugin build`, `check`, or `test` (filtering by path avoids matching the root `package.json`, which shares the name `ds-harness-remote`). See [`packages/plugin/README.md`](../packages/plugin/README.md) and [`docs/plugin-integration.md`](../docs/plugin-integration.md).
- **TUI packages (`packages/tui` and `packages/tui-plugin`)**: Both share the package name `ds-harness-remote-tui`. Always filter by path (`pnpm --filter ./packages/tui-plugin check` / `test`); `./packages/tui` has no `scripts`. See [`packages/tui/README.md`](../packages/tui/README.md).
- **Self-hosted server (`apps/server`)**: Build `@ds-harness-remote/protocol` before standalone verification. Never commit `apps/server/data/` or `.env`. See [`apps/server/README.md`](../apps/server/README.md) ([简体中文](../apps/server/README.zh.md)).
- **Mobile (`packages/app-core`, `apps/android`, `apps/ios`)**: Shared source, offline renderer build scripts, and unit tests live in `packages/app-core` (see [`packages/app-core/AGENTS.md`](../packages/app-core/AGENTS.md)). Rebuild `./packages/**` after changing shared packages.
  - **Android**: Native builds require JDK 17 and the Android SDK. Because the app uses `react-native-webrtc` and native modules, **Expo Go is not supported**—use a Development Build or native APK. See [`apps/android/README.md`](../apps/android/README.md) and [`apps/android/AGENTS.md`](../apps/android/AGENTS.md).
  - **iOS**: Native builds require macOS and Xcode. The native `apps/ios/ios/` project is committed for Xcode Cloud; always regenerate with `pnpm --dir apps/ios run generate:ios` (pinned to `--no-clean`) and never run a bare `expo prebuild --platform ios`, which removes `ci_scripts/` and resets team/version settings. See [`apps/ios/AGENTS.md`](../apps/ios/AGENTS.md) and [`docs/ios-build-and-release.md`](../docs/ios-build-and-release.md).
- **HarmonyOS (`apps/harmony`)**: Built outside the pnpm workspace with DevEco Studio (HarmonyOS API 26 SDK), `ohpm`, and `hvigorw`. Before opening the project in DevEco Studio, generate the shared terminal asset from the repository root:
  ```bash
  node packages/app-core/scripts/build-terminal.mjs apps/harmony/entry/src/main/resources/rawfile/terminal.html
  ```
  See [`docs/harmony-client.md`](../docs/harmony-client.md) for unsigned/signed build steps and device smoke testing.

## Build, verification matrix, and generated artifacts

### Minimal verification matrix by change scope

Choose the smallest sufficient check set for your diff rather than running a full production build on every change:

| Change scope | Prerequisites | Required local checks | Conditional / CI triggers |
| --- | --- | --- | --- |
| Docs / Markdown only (including `locale/README.*.md`) | None (zero-install) | `node scripts/check-repository-contracts.mjs --manifests-only`, `git diff --check` | Triggers `repository-contracts.yml` only (`ci.yml` ignores `**.md` and `docs/**`) |
| Host plugin (`packages/plugin`, `locale/*.json`) | Built shared `dist/` (run `pnpm --filter './packages/**' -r build` first if missing) | `pnpm --filter ./packages/plugin build`, `pnpm --filter ./packages/plugin check`, `pnpm --filter ./packages/plugin test`, `pnpm exec oxlint --type-aware --quiet packages/plugin`, `node scripts/verify-dsh-plugin.mjs`, `node scripts/check-repository-contracts.mjs`, and verify `dist/{index,client.github}.js` per the artifact check below | For bundling config, conditional compilation (`NODE_ENV`), inline dep, or runtime dep edits also run `NODE_ENV=production pnpm --filter ./packages/plugin build`, `node scripts/verify-dsh-plugin.mjs`, `DSH_TEST_RELEASE_BUNDLE=1 pnpm --dir packages/plugin exec vitest run tests/host-websocket-origin.test.ts`, `node scripts/verify-packed-webrtc.mjs`, and recheck artifact parity; credential lock/migration tests are already covered by full plugin tests (run standalone only for Linux XFS checks or failure isolation) |
| Shared protocol & transport (`packages/{protocol,crypto,p2p,webrtc,client-core}`, `packages/protocol/fixtures/`) | `pnpm --filter './packages/**' -r build` | Affected package `check`/`test`, `pnpm --filter ./packages/plugin check`, `pnpm --filter ./packages/plugin test`, `pnpm exec oxlint --type-aware --quiet packages`, `node scripts/verify-dsh-plugin.mjs`, `node scripts/check-repository-contracts.mjs`, and verify `dist/{index,client.github}.js` per the artifact check below | Editing `packages/{protocol,crypto,p2p,webrtc,client-core}` triggers `ci.yml` `android-apk` and `ios-build` (`packages/protocol/fixtures/`-only edits do not trigger native builds); for `protocol` edits also run `@ds-harness-remote/server` and `@ds-harness-remote/app-core` `check`/`test`; for bundling, conditional-compilation, or inline/runtime dep edits also run production build, `DSH_TEST_RELEASE_BUNDLE=1 pnpm --dir packages/plugin exec vitest run tests/host-websocket-origin.test.ts`, and `verify-packed-webrtc.mjs` |
| Shared mobile (`packages/app-core`) | Built shared `dist/` | `pnpm --filter @ds-harness-remote/app-core check`, `pnpm --filter @ds-harness-remote/app-core test`, `pnpm --filter @ds-harness-remote/android check`, `pnpm --dir apps/ios check`, `pnpm exec oxlint --type-aware --quiet packages/app-core apps/android apps/ios`, `node scripts/check-repository-contracts.mjs` | Triggers `ci.yml` `android-apk` and `ios-build`; Node tests do not substitute for native device verification |
| Android shell (`apps/android`) | Built shared `dist/` | `pnpm --filter @ds-harness-remote/android check`, `pnpm --filter @ds-harness-remote/app-core test`, `pnpm exec oxlint --type-aware --quiet apps/android`, `node scripts/check-repository-contracts.mjs` | Triggers `ci.yml` `android-apk`; native module or direct Gradle edits require rebuilding the APK |
| iOS shell (`apps/ios`) | Built shared `dist/` | `pnpm --dir apps/ios check`, `pnpm --filter @ds-harness-remote/app-core test`, `pnpm exec oxlint --type-aware --quiet apps/ios`, `node scripts/check-repository-contracts.mjs`, `git status --short apps/ios/ios` | Triggers `ci.yml` `ios-build`; native config/dep edits require `generate:ios` + `pod install` |
| HarmonyOS (`apps/harmony`) | Run `build-terminal.mjs` if terminal asset changed | `pnpm exec vitest run apps/harmony/tests`, `node apps/harmony/scripts/check-i18n.mjs`, `node apps/harmony/scripts/bump-version.mjs --check` | `ci.yml` `quality` runs all 3 automatically; native HAP builds run only on self-hosted `harmony-hap.yml` |
| Server / Browser / TUI (`apps/server`, `apps/browser`, `packages/tui*`) | Build `@ds-harness-remote/protocol` first for `apps/server` | Package `build`/`check`/`test` (use `./packages/tui-plugin` for TUI), `pnpm exec oxlint --type-aware --quiet <edited-dir>`, `node scripts/check-repository-contracts.mjs` | Enforced by `check-repository-contracts.mjs` dependency & isolation rules |
| CI, scripts, packaging & lockfile (`.github/workflows/`, `scripts/`, `package.json`, `pnpm-lock.yaml`, `patches/`) | `pnpm install --frozen-lockfile` | Full `quality` sequence (already includes `check-repository-contracts.mjs` and its tests); run `shellcheck -S warning <script.sh>` on edited non-`zsh` `*.sh` files | Editing `ci.yml`, `package.json`, `pnpm-lock.yaml`, or `patches/` triggers both `android-apk` and `ios-build` |

### Full local verification (aligned with CI `quality` order)

For broad multi-package changes or pre-release checks, run the exact sequence used by `.github/workflows/ci.yml`'s `quality` job:

```bash
pnpm install --frozen-lockfile
pnpm --filter './packages/**' -r build
git diff --exit-code -- packages/plugin/dist/index.js packages/plugin/dist/client.github.js
pnpm -r check
pnpm exec oxlint --type-aware --quiet packages apps scripts
# If you modified tracked non-zsh *.sh files and have shellcheck installed:
# shellcheck -S warning <script.sh>
node scripts/verify-dsh-plugin.mjs
node scripts/check-repository-contracts.mjs
node --test scripts/check-repository-contracts.test.mjs
pnpm -r test
pnpm exec vitest run apps/harmony/tests
node apps/harmony/scripts/check-i18n.mjs
node apps/harmony/scripts/bump-version.mjs --check
NODE_ENV=production pnpm --workspace-concurrency=1 -r build
git diff --exit-code -- packages/plugin/dist/index.js packages/plugin/dist/client.github.js
node scripts/verify-dsh-plugin.mjs
DSH_TEST_RELEASE_BUNDLE=1 pnpm --dir packages/plugin exec vitest run tests/host-websocket-origin.test.ts
node scripts/verify-packed-p2p.mjs
node scripts/verify-packed-webrtc.mjs
```

- Always pass `--workspace-concurrency=1` for a full production build so mobile build steps and plugin bundling do not contend with each other.
- The `git diff --exit-code` commands above assume a clean committed checkout (as in CI). Locally after modifying plugin or shared code, stage or commit the expected bundle updates first and follow the artifact check below to verify zero drift.
- `node scripts/verify-packed-p2p.mjs` installs the `packages/p2p` tarball offline outside the workspace and checks runtime dependencies, TypeScript declarations and ESM message framing.
- `node scripts/verify-packed-webrtc.mjs` packs and production-installs both the root package and `packages/plugin` into temporary directories; run it after `./packages/**` is built in an environment that can run `npm install`.

### Committed generated artifacts vs. ignored outputs

- **Must be rebuilt and committed together with source changes (CI vs. local baseline)**: Whenever you modify `packages/plugin` or any shared package it bundles (`packages/{protocol,crypto,p2p,webrtc,client-core}`), rebuild with `pnpm --filter './packages/**' -r build` and verify with `node scripts/verify-dsh-plugin.mjs`.
  - **Clean CI checkout**: `git diff --exit-code -- packages/plugin/dist/index.js packages/plugin/dist/client.github.js` compares the working tree against committed `HEAD` to confirm builds produce zero drift.
  - **Local pre-commit check**: Expected bundle updates dirty the working tree; stage them first with `git add packages/plugin/dist/index.js packages/plugin/dist/client.github.js` (or commit them with the source), inspect the index with `git diff --cached --stat -- packages/plugin/dist/` to confirm only expected bundle updates are staged, then rerun the build (using `NODE_ENV=production pnpm --filter ./packages/plugin build` when changing bundling config, conditional compilation, or inline/runtime deps) and run `git diff --exit-code -- packages/plugin/dist/index.js packages/plugin/dist/client.github.js` to confirm the working tree has zero drift against the staged index.
- **Keep out of Git (ignored outputs)**: `packages/plugin/dist/client.js` (generated during build and checked by `verify-dsh-plugin.mjs`, but ignored by Git), `packages/app-core/src/generated/`, `apps/server/data/`, `.env`, `apps/harmony/build-profile.local.json5`, `*.hap`, `*.tgz`, `artifacts/`, and `docs/screenshots/`.
- **Manifest and repository contracts**: Root `package.json`, `dsh-plugin.json`, workspace package boundaries, and tracked-artifact rules are enforced by [`scripts/check-repository-contracts.mjs`](../scripts/check-repository-contracts.mjs) and [`scripts/verify-dsh-plugin.mjs`](../scripts/verify-dsh-plugin.mjs).

## Testing and optional checks

- **Test runner and discovery**: Workspace TypeScript/JavaScript packages use **Vitest** with default test discovery (no standalone `vitest.config.*` files). `packages/tui-plugin`'s `test` script runs `node scripts/verify-bundle.mjs`, and repository contract self-tests run via `node --test scripts/check-repository-contracts.test.mjs`.
- **Scoped runs**: Run `pnpm --filter <name-or-path> check` and `pnpm --filter <name-or-path> test` while iterating. Note that `packages/app-core`'s `check` and `test` automatically run `build:renderers` and `verify:workspace`, and `packages/plugin`'s `build`, `check`, and `test` prepend `verify-version-sync.mjs`.
- **Platform-specific and optional checks**:
  - CI runs `xfs-refresh` on a loopback XFS filesystem on Linux (`pnpm --dir packages/plugin exec vitest run tests/server-credentials.test.ts tests/identity-store.test.ts`) to exercise V2 hard-link refresh locks.
  - Test budget and authoring policy live in [`AGENTS.md`](../AGENTS.md#test-policy); prefer isolated scenario matrices via [`scripts/test-scenarios.mjs`](../scripts/test-scenarios.mjs) when covering multiple variants.

## Code style and local conventions

This repository uses lightweight static checks and editor defaults without a dedicated formatter or Git hooks:

- **Editor and line endings**: [`.editorconfig`](../.editorconfig) sets UTF-8, LF line endings, 2-space indentation, final newlines, and trailing-whitespace trimming, with per-file overrides for `*.md`, `*.patch`, `packages/plugin/dist/*.js`, and `Makefile`. [`.gitattributes`](../.gitattributes) enforces LF for `*.sh` scripts and preserves whitespace exemptions for generated plugin bundles and `*.patch` files.
- **TypeScript and React linting**: [`.oxlintrc.json`](../.oxlintrc.json) configures type-aware **Oxlint** (`oxlint` + `oxlint-tsgolint`), run via `pnpm exec oxlint --type-aware --quiet packages apps scripts`. Error-level rules enforce `react/rules-of-hooks`, `typescript/no-floating-promises`, `typescript/no-misused-promises` (with `checksVoidReturn.attributes: false`), and a curated set of core correctness rules (such as `no-debugger`, `no-unreachable`, and `no-dupe-keys`); `react/exhaustive-deps` and `eslint/no-unused-vars` (`_` prefix ignored) are warnings. Generated/vendored/native directories (such as `dist/`, `generated/`, `vendor/`, `apps/harmony/`, and `packages/protocol/fixtures/`) are ignored, and overrides for `**/tests/**`, `*.test.ts(x)`, and `scripts/transport-bench/**` relax `react/rules-of-hooks` and `typescript/no-misused-promises` (see [`.oxlintrc.json`](../.oxlintrc.json) for the full list).
- **What is not configured**: The repository does **not** configure ESLint, Prettier, Biome, `commitlint`, or Husky Git hooks. Strict TypeScript (`strict: true` in `tsconfig.base.json`, plus `noUncheckedIndexedAccess: true` in `packages/app-core`), Oxlint, ShellCheck (for tracked non-`zsh` `*.sh` scripts), and repository verification scripts form the static checks.

Match the conventions of the subtree you edit rather than reformatting unrelated code:

- **Node / ESM TypeScript** (`packages/{plugin,protocol,crypto,p2p,webrtc,client-core}`, `apps/{server,browser}`): 2-space indentation, single quotes, no trailing semicolons, trailing commas, and explicit `.js` extensions on relative imports (`NodeNext`).
- **Mobile TypeScript** (`packages/app-core`, `apps/{android,ios}`): 2-space indentation, no trailing semicolons, extensionless relative imports (Expo TypeScript resolution).
- **HarmonyOS ArkTS** (`apps/harmony/entry/src/**/*.ets` and companion `.mjs` scripts): 2-space indentation, single quotes, trailing semicolons, and explicit type annotations.
- **Encoding and whitespace**: Follow [`.editorconfig`](../.editorconfig) and [`.gitattributes`](../.gitattributes) (save text files as UTF-8 without BOM), and run `git diff --check` before committing.

For wire protocol changes, update [`docs/protocol.md`](../docs/protocol.md), `packages/protocol`, `packages/protocol/fixtures/`, and affected consumers together rather than inventing parallel contracts.

## Documentation and localization

### Documentation rules

- Keep only `README.md` and `AGENTS.md` as Markdown files at the root. The English contribution guide lives in `.github/CONTRIBUTING.md`. Localized READMEs, the Chinese contribution guide and topic guides live in [`docs/`](../docs/README.md), with design documents in [`docs/design/`](../docs/design/README.md).
- Do not commit temporary acceptance logs, machine addresses, build hashes, performance dumps, or verification screenshots to the repository. Attach screenshots directly to your PR description instead.
- [`docs/CHANGELOG.md`](../docs/CHANGELOG.md) records user-facing changes and contributors; routine PRs do not need to edit release entries.

### Translation sources and sync checks

| Surface | Location | Languages & verification |
| --- | --- | --- |
| Mobile app shared UI (Android & iOS) | `packages/app-core/src/locales/` | 9 locales; `Messages` is derived from `zh-CN.ts` and the other 8 files are checked at compile time via `satisfies Messages` or the typed `messageCatalogs` map in `i18n.ts` (`tsc --noEmit`). If editing Android foreground-service notification copy, also check `apps/android/plugins/with-remote-foreground-service.js`. |
| Host plugin injected UI | `packages/plugin/src/client-locale.ts` | 4 locales (`en`, `zh`, `ru`, `uk`), key-checked by TypeScript. |
| Plugin marketplace metadata | `locale/` and `packages/plugin/locale/` | 5 locales (`en`, `ja`, `ru`, `uk`, `zh`) for both `*.json` and `README.*.md`. Enforced byte-for-byte by `scripts/check-repository-contracts.mjs` (`repository-contracts.yml` and `ci.yml`). |
| HarmonyOS client | `apps/harmony/entry/src/main/ets/services/I18n.ets` | 2 locales (Chinese & English), enforced by `node apps/harmony/scripts/check-i18n.mjs`. |
| Browser extension | `apps/browser/_locales/*/messages.json` | 2 locales (Chinese & English), manual sync. |

## Pull requests, commits, and CI

1. **Branch from latest `main`**: Fork the repository (or use an isolated branch/worktree from the latest upstream `main`) and keep each PR focused on a single goal. For large multi-package or protocol changes, open an issue first or split the work into independently reviewable PRs.
2. **Commit messages**: There is no enforced commitlint hook, but commit history follows Conventional Commits style (for example `feat(plugin): ...`, `fix(app-core): ...`, `docs: ...`, `refactor(server): ...`). Both English and Chinese descriptions are welcome.
3. **PR description**: Explain the motivation or root cause, summarize the key changes, reference related issues (`Closes #...` / `Refs #...`), and list the exact verification commands you ran along with any untested platforms. Never include tokens, private keys, pairing QR codes, conversation prompts, or personal local paths in code, comments, logs, or screenshots.

### What GitHub Actions runs

The workflows below describe what automation executes in this repository; final merge decisions rest with maintainers and check outcomes:

- **[`.github/workflows/repository-contracts.yml`](workflows/repository-contracts.yml)** runs on **all** `push` and `pull_request` events (no path filters, so Markdown-only and `docs/**` PRs run it too). It executes `node scripts/check-repository-contracts.mjs --manifests-only` with zero npm install to verify root manifests, package boundaries, `locale/` byte parity, `app-core` peers, iOS plugin order/`generate:ios`, and tracked-artifact hygiene.
- **[`.github/workflows/ci.yml`](workflows/ci.yml)** runs on `push` and `pull_request`, with **`paths-ignore: ["**.md", "docs/**"]`** (Markdown-only and `docs/**` PRs skip this workflow).
  - For code or config changes, it runs `changes` (path detection), `quality` (workspace build, dist diff check, typecheck, type-aware Oxlint, ShellCheck on non-`zsh` `*.sh` scripts, `verify-dsh-plugin.mjs`, full static architecture contracts `check-repository-contracts.mjs` and self-tests, workspace tests, HarmonyOS Node contract/i18n/version checks, production build with bundle re-verification and release-bundle WebSocket origin test, and `verify-packed-webrtc.mjs`), `xfs-refresh` (Linux XFS credential lock tests), and `plugin-package` (`.tgz` and browser extension packaging).
  - Path-gated jobs run conditionally: `android-apk` (triggers on `apps/android/**`, `packages/{app-core,client-core,crypto,protocol,p2p,webrtc}/**`, `patches/**`, `package.json`, `pnpm-lock.yaml`, `pnpm-workspace.yaml`, `.github/workflows/ci.yml`; PR builds target `arm64-v8a` only) and `ios-build` (same shared paths plus `apps/ios/**`; unsigned compilation on macOS with no Apple credentials required, so fork PRs can run it).
  - On upstream `main`, manually run `CI` and set `linux_runner` to `github-hosted` (default) or `self-hosted`. For automatic pushes to upstream `main`, set the Actions repository variable `CI_LINUX_RUNNER` to `self-hosted`. Manual runs use the form selection. With the variable unset, only Android APK builds default to self-hosted runners on upstream main pushes during runner hours. The choice applies to `quality`, `plugin-package`, and `android-apk`. Pull requests, other branches, forks, change detection, the XFS check, and iOS builds use GitHub-hosted runners.
  - Self-hosted `quality` and `plugin-package` jobs use the `self-hosted`, `linux`, `x64` pool. Self-hosted APK builds require the additional `haru-harmony` label on Haru. Select `github-hosted` to build on GitHub instead. Install ShellCheck and zip on both machines and the Android SDK and matching NDK on Haru.
  - APK scheduling checks whether Haru is online and idle. Set the Actions secret `HARU_RUNNER_READ_TOKEN` to a fine-grained token scoped to this repository with read-only Administration permission. Busy, offline or mislabeled runners, missing credentials and lookup errors select GitHub-hosted builds. The check does not reserve Haru.
  - [Haru Android E2E](workflows/haru-e2e.yml) uses Linux x64 runners labeled `dsh-e2e`. Manual runs offer `auto`, `haru-harmony`, or `ds-harness-wsl`. Each runner needs Codex, the dsh-e2e skill, and ADB. The test prefers a physical phone with the app installed, then a phone emulator with the app installed. Both use a temporary Android user. Otherwise the runner starts a disposable phone emulator, builds the APK from the checkout for its ABI, and destroys the emulator after the run. Reports identify the device type and APK source. Emulator results do not establish physical device coverage.
    - The disposable emulator requires Docker, KVM, the local image pinned in `haru_android.py`, and the runner's ADB public key. Install a phone system image with `sdkmanager --sdk_root="$HOME/.cache/dsh-haru-android/sdk" 'system-images;android-35;default;x86_64'`. The job fails if no target is available or the emulator fails to start.
  - The workflows check runner hours before submitting jobs. Between 23:00 and 09:00 Beijing time, Linux CI uses GitHub-hosted runners, Haru E2E skips the device job, and HarmonyOS HAP builds report that the runner is unavailable. Retry failed HAP jobs during runner hours. Jobs already queued for a self-hosted runner may still be assigned after 23:00.
- **[`.github/workflows/harmony-hap.yml`](workflows/harmony-hap.yml)** runs only on the upstream repository's self-hosted `harmonyos` runner via manual dispatch or release invocation; it does not run automatically on fork PRs.

### Diagnosing CI failures and re-verifying

1. **Identify the failing job and step**: Inspect the PR Checks tab or run `gh pr checks <PR>` (and `gh run view <run-id> --log-failed` if needed) to pinpoint the exact failing command.
2. **Reproduce locally**: Run the exact failing command locally before editing, rather than pushing speculative retries.
3. **Determine attribution**: Compare the failing file/error against your `git diff` to confirm whether your change caused it. If it is an external or pre-existing failure, document the log and evidence explicitly; never ignore failures or weaken/skip/delete checks to pass CI.
4. **Minimal re-verification**: After fixing, rerun the failing command and any affected rows in the minimal verification matrix, inspect `git diff`, and push.
5. **Distinguish verification states**: In PR descriptions and reports, clearly separate **local verification passed** (commands green locally), **CI pending** (pushed, checks still queued/running), and **CI passed** (all required GitHub Actions checks green on the latest commit), and state any untested native platforms.

## Security and privacy boundaries

- **Encryption vs. visible metadata**: Session payloads, prompts, model outputs, tool input/output, approvals, workspace paths/source, and file uploads travel over `Noise_IK_25519_ChaChaPoly_SHA256` end-to-end encryption and cannot be decrypted by the signaling/relay server, provided the server honestly distributes initial device identity keys (see the trust model in [`docs/end-to-end-encryption.md`](../docs/end-to-end-encryption.md)). Even then, the server still observes metadata including account/device ownership, `deviceId`, role, display name, public identity key, online presence, connection timing, `connectionId`, negotiated capabilities/network path, IP addresses, WebRTC signaling/ICE candidates, and relay frame sizes, directions, and timing. Do not describe end-to-end encryption as hiding metadata from the server. Browser Launcher privacy scope is documented in [`docs/PRIVACY.md`](../docs/PRIVACY.md).
- **Sanitize diagnostics**: Never log or post tokens, private keys, pairing codes, QR codes, prompts, source code, or personal host paths.
- **Reporting security vulnerabilities**: **Do not disclose security vulnerabilities or exploit PoCs in public issues or pull requests.** Check the repository's [Security page](https://github.com/liguobao/ds-harness-remote/security) first and use GitHub's private vulnerability reporting form if it is enabled. If private reporting is not available there, do not post exploit details publicly—open a minimal contact note asking a maintainer for a private channel before sharing reproduction details.

## Maintainer releases and license

- **Releases**: Official version bumps, npm publishing, GitHub Releases, container images, Android APKs, and unsigned HarmonyOS HAPs are handled by maintainers on the upstream repository via `v*` tags and [`.github/workflows/release.yml`](workflows/release.yml) (iOS signing and TestFlight distribution run through Xcode Cloud; see [`docs/ios-xcode-cloud.md`](../docs/ios-xcode-cloud.md)). Regular contribution PRs should not bump package versions or run `npm publish` from the repository root.
- **License**: This repository is licensed under the [MIT License](../LICENSE) (`Copyright (c) 2026 DSH Remote contributors`). Specific vendored components retain their upstream licenses (for example, [`packages/app-core/src/vendor/ds-bot/`](../packages/app-core/src/vendor/ds-bot/README.md) is Apache-2.0).
