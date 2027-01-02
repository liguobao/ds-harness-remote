import { readFile, realpath as realpathEntrypoint } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HARNESS_PACKAGE_NAME = '@deepseek-ai/dsh'

/**
 * Runtime packages that carry the Harness version, in lookup order.
 *
 * Distributions assembled from the official bundle plus `cordis.patch.yml` pin
 * every `@deepseek-ai/dsh-*` package to one version but need not ship the
 * `@deepseek-ai/dsh` meta package. `dsh-app-boot` is the package DSH's own
 * `getDshRuntimeVersion()` reads, so its manifest repeats the runtime version
 * in in-process / bundle installs where the meta package is absent.
 */
const HARNESS_RUNTIME_MANIFESTS: ReadonlyArray<{ name: string; rank: number }> = [
  { name: HARNESS_PACKAGE_NAME, rank: 0 },
  { name: '@deepseek-ai/dsh-app-boot', rank: 1 },
]

/** Explicit override for installs no filesystem anchor can describe. */
const HARNESS_VERSION_OVERRIDE_ENV = 'DSH_REMOTE_HARNESS_VERSION'

/**
 * Injectable process facts. Production callers use the real `process`, while
 * tests supply a controlled working directory / executable / global roots so
 * version discovery can be verified without depending on the host's npm setup.
 */
export interface HarnessVersionLookupContext {
  cwd?: string
  execPath?: string
  /** Extra directory roots that may hold `node_modules/@deepseek-ai/dsh`. */
  globalRoots?: string[]
  env?: NodeJS.ProcessEnv
  /** Sibling module resolution scope. Pass null to disable. */
  moduleScope?: string | null
}

export type HarnessSessionGeneration = 'legacy' | 'v3'

export function normalizeHarnessVersion(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const version = value.trim()
  if (version.length === 0 || version.length > 64 || /[\u0000-\u001f]/u.test(version)) return undefined
  return version
}

interface ParsedHarnessVersion {
  major: number
  minor: number
  patch: number
}

const HARNESS_VERSION_PATTERN = /^(?:dsh-)?v?(\d+)\.(\d+)\.(\d+)(?:[-+]|$)/u

/** Split a Harness version string; unknown shapes mean "no version to reason about". */
function parseHarnessVersion(version: string | undefined): ParsedHarnessVersion | undefined {
  if (version === undefined) return undefined
  const match = HARNESS_VERSION_PATTERN.exec(version.trim())
  if (match === null) return undefined
  return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]) }
}

/**
 * Select the Typert Session wire generation used by supported DSH builds.
 * Unknown builds stay on the established v0.1.2 profile; package peer ranges
 * prevent them from being presented as supported installations.
 */
export function harnessSessionGeneration(version: string | undefined): HarnessSessionGeneration {
  const parsed = parseHarnessVersion(version)
  if (parsed === undefined) return 'legacy'
  // Session V3 starts at 0.1.5; later releases must not regress to the legacy
  // carrier. Connection-time Gateway capability checks still gate access.
  return parsed.major > 0 || parsed.minor > 1 || (parsed.minor === 1 && parsed.patch >= 5) ? 'v3' : 'legacy'
}
/** True on DSH 0.2.x+ hosts whose Session Controller emits `api-session/*` events. */
export function isLiveSessionEventsHarnessVersion(version: string | undefined): boolean {
  const parsed = parseHarnessVersion(version)
  if (parsed === undefined) return false
  return parsed.major > 0 || (parsed.major === 0 && parsed.minor >= 2)
}

/** DSH 0.4 removed the deprecated session/page alias. */
export function sessionPageEndpoint(version: string | undefined): 'session/page' | 'session/events' {
  const parsed = parseHarnessVersion(version)
  return parsed && (parsed.major > 0 || parsed.minor >= 4) ? 'session/events' : 'session/page'
}

/** DSH moved the default-model mutation out of Session in 0.2.3-alpha.4. */
export function hasModelsNamespace(version: string | undefined): boolean {
  if (version === undefined) return false
  const parsed = parseHarnessVersion(version)
  if (parsed === undefined) return false
  if (parsed.major !== 0) return true
  if (parsed.minor !== 2) return parsed.minor > 2
  if (parsed.patch !== 3) return parsed.patch > 3
  const prerelease = /0\.2\.3-([^+]+)/u.exec(version.trim())?.[1]
  if (prerelease === undefined) return true
  if (/^(?:beta|rc)(?:\.|$)/u.test(prerelease)) return true
  const alpha = /^alpha\.(\d+)(?:\.|$)/u.exec(prerelease)?.[1]
  return alpha !== undefined && Number(alpha) >= 4
}

/** Read a candidate manifest, ignoring every package other than the expected runtime package. */
async function readHarnessManifestVersion(manifestPath: string, packageName: string): Promise<string | undefined> {
  try {
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as Record<string, unknown>
    if (manifest.name !== packageName) return undefined
    return normalizeHarnessVersion(manifest.version)
  } catch {
    // Missing or malformed manifests simply mean this candidate does not hold the Harness package.
    return undefined
  }
}

/** Roots where a globally installed Harness CLI is commonly found. */
function globalNpmRoots(context: HarnessVersionLookupContext, execPath: string, _cwd: string): string[] {
  const roots: string[] = []
  const add = (value: string | undefined) => {
    if (typeof value === 'string' && value.length > 0) roots.push(value)
  }
  const env = context.env ?? process.env
  if (isAbsolute(execPath)) {
    add(dirname(execPath))
    add(join(dirname(execPath), '..', 'lib'))
  }
  const prefix = env.npm_config_prefix
  if (prefix !== undefined && prefix.length > 0) {
    add(prefix)
    add(join(prefix, 'lib'))
  }
  const appData = env.APPDATA
  if (appData !== undefined && appData.length > 0) add(join(appData, 'npm'))
  for (const base of ['/usr/local/lib', '/usr/lib', '/opt/homebrew/lib']) add(base)
  return roots
}

/** Directory that owns a `createRequire` scope given as a file URL or an absolute path. */
function moduleScopeDirectory(scope: string): string | undefined {
  if (scope.startsWith('file:')) {
    try {
      return dirname(fileURLToPath(scope))
    } catch {
      return undefined
    }
  }
  return isAbsolute(scope) ? dirname(scope) : undefined
}

/**
 * Read the installed Harness CLI version from its package manifest.
 *
 * A CLI entrypoint sits below the `@deepseek-ai/dsh` package root, so only its
 * ancestor chain is worth walking; global bin symlinks are resolved first. The
 * 0.2.0 Desktop shell launches its own `@deepseek-ai/dsh-desktop-host`
 * entrypoint from inside `app.asar`, where the Harness CLI is a sibling and is
 * reachable through the entrypoint's module scope instead.
 *
 * Electron desktop Hosts may launch with an empty or non-absolute
 * `process.argv[1]`. In that case recover the version from the working
 * directory, the running executable's ancestors, `createRequire(...)` module
 * scope, and the usual global npm roots instead of returning `undefined`.
 *
 * HarmonyOS / DSHM on-device installs are even further removed: the Harness
 * runs in-process inside the host application, so every filesystem anchor
 * above belongs to the host. `DSHM_CORE_DIR` (exported by the launcher) and
 * this module's own resolution scope are consulted as additional candidates.
 *
 * Bundle/patch distributions that omit the `@deepseek-ai/dsh` meta package fall
 * back to the `dsh-app-boot` manifest, which repeats the pinned runtime version.
 * Anchors are consulted in discovery order (the running Host first, then
 * fallbacks), and inside one anchor the meta package still outranks the sibling
 * fallback. `DSH_REMOTE_HARNESS_VERSION` overrides the whole chain for installs
 * that no anchor describes.
 */
export async function readHarnessDistributionVersion(
  entrypoint: string | undefined = process.argv[1],
  context: HarnessVersionLookupContext = {},
): Promise<string | undefined> {
  const env = context.env ?? process.env
  const cwd = context.cwd ?? process.cwd()
  const execPath = context.execPath ?? (typeof process.execPath === 'string' ? process.execPath : '')
  const globalRoots = context.globalRoots ?? globalNpmRoots(context, execPath, cwd)

  const override = normalizeHarnessVersion(env[HARNESS_VERSION_OVERRIDE_ENV])
  if (override !== undefined && parseHarnessVersion(override) !== undefined) return override

  const candidates: Array<{ path: string; name: string; rank: number; anchor: number }> = []
  const seen = new Set<string>()
  // Anchors are the install locations probed below, in discovery order: the
  // running Host's entrypoint first, then every fallback. A candidate from a
  // later anchor must never outrank the Host it belongs to, which is why the
  // anchor index outranks the package rank when the list is sorted.
  let anchorIndex = 0
  const beginAnchor = () => {
    anchorIndex += 1
  }
  const addManifest = (value: string | undefined, name: string, rank: number) => {
    if (typeof value !== 'string' || value.length === 0) return
    const key = `${name}\u0000${value}`
    if (seen.has(key)) return
    seen.add(key)
    candidates.push({ path: value, name, rank, anchor: anchorIndex })
  }
  /** Every runtime package that may sit directly under `directory/node_modules`. */
  const addModuleManifests = (directory: string) => {
    for (const runtime of HARNESS_RUNTIME_MANIFESTS) {
      addManifest(join(directory, 'node_modules', runtime.name, 'package.json'), runtime.name, runtime.rank)
    }
  }
  const addAncestors = (start: string) => {
    let directory = start
    for (let depth = 0; depth < 8; depth += 1) {
      // `directory` may itself be a package root (a CLI entrypoint's ancestor),
      // and it may also be an installation root holding `node_modules`.
      for (const runtime of HARNESS_RUNTIME_MANIFESTS) {
        addManifest(join(directory, 'package.json'), runtime.name, runtime.rank)
      }
      addModuleManifests(directory)
      const parent = dirname(directory)
      if (parent === directory) break
      directory = parent
    }
  }
  const addResolved = (base: string) => {
    for (const runtime of HARNESS_RUNTIME_MANIFESTS) {
      try {
        addManifest(createRequire(base).resolve(`${runtime.name}/package.json`), runtime.name, runtime.rank)
      } catch {
        // This base cannot reach that runtime package (or the package does not
        // export ./package.json); every other candidate still applies.
      }
    }
  }

  // Primary: an absolute CLI entrypoint. Resolve bin symlinks before walking
  // ancestors so a globally installed `.../bin/dsh` reaches the package root.
  beginAnchor()
  if (typeof entrypoint === 'string' && entrypoint.length > 0 && isAbsolute(entrypoint)) {
    let resolvedEntrypoint = entrypoint
    try {
      resolvedEntrypoint = await realpathEntrypoint(entrypoint)
    } catch {
      // Keep the original path for Desktop/app.asar and other virtual entries.
    }
    if (isAbsolute(resolvedEntrypoint)) {
      addAncestors(dirname(resolvedEntrypoint))
      addResolved(resolvedEntrypoint)
    }
  }

  // HarmonyOS / DSHM on-device runtime: the Harness runs in-process (the app's
  // main.js calls runProfile), so argv[1], execPath and the global npm roots all
  // point at the host application instead of the Harness package. The launcher
  // exports DSHM_CORE_DIR (trusted environment variable), the directory whose
  // node_modules holds the CLI.
  // Priority chain: CLI entrypoint -> DSHM_CORE_DIR -> moduleScope -> execPath/globalRoots/cwd.
  beginAnchor()
  const rawCoreDir = env.DSHM_CORE_DIR?.trim() ?? ''
  if (rawCoreDir.length > 0) {
    const dshmCoreDir = isAbsolute(rawCoreDir) ? rawCoreDir : resolve(cwd, rawCoreDir)
    addModuleManifests(dshmCoreDir)
    for (const runtime of HARNESS_RUNTIME_MANIFESTS) {
      addManifest(join(dshmCoreDir, 'package.json'), runtime.name, runtime.rank)
    }
  }

  // In-process hosts expose no filesystem anchor at all, but the module scope
  // that loaded this plugin can still resolve the Harness package when it is a
  // sibling dependency of the same installation. The plugin itself usually sits
  // in that installation's `node_modules`, so its own directory chain is walked
  // too: runtime packages such as `dsh-app-boot` do not export `./package.json`
  // and therefore never resolve, while their manifest stays readable on disk.
  const moduleScope = context.moduleScope === undefined ? import.meta.url : context.moduleScope
  beginAnchor()
  if (typeof moduleScope === 'string' && moduleScope.length > 0) {
    addResolved(moduleScope)
    const scopeDirectory = moduleScopeDirectory(moduleScope)
    if (scopeDirectory !== undefined) addAncestors(scopeDirectory)
  }

  // Fallbacks for Electron/desktop Hosts without an absolute argv[1].
  // Running executable and global roots take priority over cwd.
  beginAnchor()
  if (isAbsolute(execPath)) {
    addAncestors(dirname(execPath))
    addResolved(execPath)
  }
  for (const root of globalRoots) {
    beginAnchor()
    addModuleManifests(root)
  }
  beginAnchor()
  addModuleManifests(cwd)
  addResolved(join(cwd, 'package.json'))
  addResolved(cwd)

  // Anchors keep their discovery order so a stale install elsewhere can never
  // describe the running Host; inside one anchor the meta package outranks the
  // sibling fallback, so a stale `dsh-app-boot` next to a real meta package must
  // not win. Sorting is stable, so same-anchor, same-rank candidates keep their
  // probing order.
  candidates.sort((left, right) => left.anchor - right.anchor || left.rank - right.rank)
  for (const candidate of candidates) {
    const version = await readHarnessManifestVersion(candidate.path, candidate.name)
    if (version !== undefined) return version
  }
  return undefined
}

/** WorkspaceLocation and session/searchStream landed together after 0.4.0-alpha.1. */
export function hasWorkspaceLocation(version: string | undefined): boolean {
  const parsed = parseHarnessVersion(version)
  if (!parsed || !version) return false
  if (parsed.major !== 0 || parsed.minor !== 4) return parsed.major > 0 || parsed.minor > 4
  if (parsed.patch > 0) return true
  const tag = /0\.4\.0-([^+]+)/u.exec(version.trim())?.[1]
  return tag === undefined || /^(?:beta|rc)(?:\.|$)/u.test(tag) || Number(/^alpha\.(\d+)(?:\.|$)/u.exec(tag)?.[1]) >= 2
}
