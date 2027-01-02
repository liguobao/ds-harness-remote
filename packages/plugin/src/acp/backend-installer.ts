import { execFile, execFileSync } from 'node:child_process'
import { existsSync, constants, accessSync, statSync } from 'node:fs'
import { access, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, posix, win32 } from 'node:path'
import { promisify } from 'node:util'
import { isWindowsExecutablePath, selectWindowsExecutable, selectWindowsExecutableAsync, WINDOWS_EXECUTABLE_EXTENSIONS } from './windows-spawn.js'

const execFileAsync = promisify(execFile)

const BACKEND_VERSION = /\d+\.\d+(?:\.\d+)?(?:[-+][0-9A-Za-z.-]+)?/
const BACKEND_VERSION_ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]/g
const BACKEND_VERSION_TIMEOUT_MS = 4_000
const BACKEND_VERSION_MAX_BYTES = 64 * 1024

/** Returns a short display version from `--version` output, or undefined. */
export function parseBackendVersion(output: unknown): string | undefined {
  if (typeof output !== 'string') return undefined
  for (const line of output.split(/\r?\n/)) {
    const text = line.replace(BACKEND_VERSION_ANSI, '').trim()
    if (!text) continue
    const match = BACKEND_VERSION.exec(text)
    if (match) return match[0].slice(0, 64)
    return text.slice(0, 64)
  }
  return undefined
}

export type BackendVersionRunner = (
  file: string,
  args: readonly string[],
  options: { timeout: number; encoding: 'utf8'; windowsHide: boolean; maxBuffer: number },
) => Promise<{ stdout?: unknown; stderr?: unknown }>

export async function probeBackendVersion(
  binary: string,
  run: BackendVersionRunner = execFileAsync as unknown as BackendVersionRunner,
): Promise<string | undefined> {
  try {
    const result = await run(binary, ['--version'], {
      timeout: BACKEND_VERSION_TIMEOUT_MS,
      encoding: 'utf8',
      windowsHide: true,
      maxBuffer: BACKEND_VERSION_MAX_BYTES,
    })
    return parseBackendVersion(result.stdout) ?? parseBackendVersion(result.stderr)
  } catch (error) {
    if (typeof error !== 'object' || error === null) return undefined
    const failure = error as { stdout?: unknown; stderr?: unknown }
    return parseBackendVersion(failure.stdout) ?? parseBackendVersion(failure.stderr)
  }
}

export type BuiltinAcpBackend = 'codex' | 'cursor' | 'antigravity' | 'pi' | 'claude' | 'opencode' | 'hermes' | 'kimi' | 'copilot'

export interface BackendInstallSpec {
  id: BuiltinAcpBackend
  name: string
  kind: 'desktop_cli' | 'npm_package'
  npmPackage?: string
  downloadUrl?: string
}

export const BUILTIN_ACP_SPECS: Readonly<Record<BuiltinAcpBackend, Readonly<BackendInstallSpec>>> = Object.freeze({
  codex: Object.freeze({
    id: 'codex',
    name: 'CodeX',
    kind: 'npm_package',
    npmPackage: '@openai/codex',
    downloadUrl: 'https://github.com/openai/codex',
  }),
  cursor: Object.freeze({
    id: 'cursor',
    name: 'Cursor',
    kind: 'desktop_cli',
    downloadUrl: 'https://cursor.com',
  }),
  antigravity: Object.freeze({
    id: 'antigravity',
    name: 'Antigravity',
    kind: 'desktop_cli',
    downloadUrl: 'https://antigravity.google',
  }),
  pi: Object.freeze({
    id: 'pi',
    name: 'Pi',
    kind: 'npm_package',
    npmPackage: 'pi-acp',
    downloadUrl: 'https://www.npmjs.com/package/pi-acp',
  }),
  claude: Object.freeze({
    id: 'claude',
    name: 'Claude',
    kind: 'npm_package',
    npmPackage: '@agentclientprotocol/claude-agent-acp',
    downloadUrl: 'https://www.npmjs.com/package/@agentclientprotocol/claude-agent-acp',
  }),
  opencode: Object.freeze({
    id: 'opencode',
    name: 'OpenCode',
    kind: 'npm_package',
    npmPackage: 'opencode-ai',
    downloadUrl: 'https://opencode.ai',
  }),
  hermes: Object.freeze({
    id: 'hermes',
    name: 'Hermes',
    kind: 'desktop_cli',
    downloadUrl: 'https://hermes-agent.nousresearch.com',
  }),
  kimi: Object.freeze({
    id: 'kimi',
    name: 'Kimi',
    kind: 'npm_package',
    npmPackage: '@moonshot-ai/kimi-code',
    downloadUrl: 'https://www.kimi.com/code/docs/kimi-code-cli/guides/getting-started.html',
  }),
  copilot: Object.freeze({
    id: 'copilot',
    name: 'Copilot',
    kind: 'npm_package',
    npmPackage: '@github/copilot',
    downloadUrl: 'https://github.com/github/copilot-cli',
  }),
})

export function isBuiltinAcpBackend(id: string): id is BuiltinAcpBackend {
  return Object.prototype.hasOwnProperty.call(BUILTIN_ACP_SPECS, id)
}

export interface CandidateScanOptions {
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
  homedir?: string
  npmPrefix?: string
  checkExecutable?: (path: string) => boolean
}

export interface AsyncCandidateScanOptions extends Omit<CandidateScanOptions, 'checkExecutable'> {
  checkExecutable?: (path: string) => Promise<boolean> | boolean
}

/** Check that a path exists, is a regular file, and is executable (Windows extension or POSIX +x). */
export function defaultCheckExecutable(candidate: string, platform: NodeJS.Platform = process.platform): boolean {
  try {
    if (!existsSync(candidate)) return false
    const stat = statSync(candidate)
    if (!stat.isFile()) return false
    if (platform === 'win32') return isWindowsExecutablePath(candidate)
    accessSync(candidate, constants.X_OK)
    return true
  } catch {
    return false
  }
}

/** Asynchronously check that a path exists, is a regular file, and is executable. */
export async function defaultCheckExecutableAsync(
  candidate: string,
  platform: NodeJS.Platform = process.platform,
): Promise<boolean> {
  try {
    const info = await stat(candidate)
    if (!info.isFile()) return false
    if (platform === 'win32') return isWindowsExecutablePath(candidate)
    await access(candidate, constants.X_OK)
    return true
  } catch {
    return false
  }
}

let cachedNpmPrefix: string | undefined
let npmPrefixDiscovered = false
let npmPrefixPromise: Promise<string | undefined> | undefined

/** Safely discover the global npm prefix once without shell, using node + npm-cli.js. */
export function discoverSystemNpmPrefix(_platform: NodeJS.Platform = process.platform): string | undefined {
  if (npmPrefixDiscovered) return cachedNpmPrefix
  npmPrefixDiscovered = true
  const npmCli = findNodeNpmCli()
  if (!npmCli) return undefined
  try {
    const out = execFileSync(process.execPath, [npmCli, 'config', 'get', 'prefix'], {
      stdio: ['ignore', 'pipe', 'ignore'],
      encoding: 'utf8',
      timeout: 3000,
      windowsHide: true,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    })
    const trimmed = out.trim()
    if (trimmed.length > 0 && existsSync(trimmed)) {
      cachedNpmPrefix = trimmed
      return trimmed
    }
  } catch {
    // Ignore detection failures; fallback lists apply
  }
  return undefined
}

/** Asynchronously discover the global npm prefix once without blocking the event loop. */
export function discoverSystemNpmPrefixAsync(_platform: NodeJS.Platform = process.platform): Promise<string | undefined> {
  if (npmPrefixDiscovered) return Promise.resolve(cachedNpmPrefix)
  if (npmPrefixPromise !== undefined) return npmPrefixPromise
  npmPrefixPromise = (async () => {
    const npmCli = await findNodeNpmCliAsync()
    if (!npmCli) {
      npmPrefixDiscovered = true
      return undefined
    }
    try {
      const { stdout } = await execFileAsync(process.execPath, [npmCli, 'config', 'get', 'prefix'], {
        encoding: 'utf8',
        timeout: 3000,
        windowsHide: true,
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      })
      const trimmed = String(stdout ?? '').trim()
      if (trimmed.length > 0) {
        await access(trimmed)
        cachedNpmPrefix = trimmed
        npmPrefixDiscovered = true
        return trimmed
      }
    } catch {
      // Ignore detection failures; fallback lists apply
    }
    npmPrefixDiscovered = true
    return undefined
  })().finally(() => {
    npmPrefixPromise = undefined
  })
  return npmPrefixPromise
}

function usesNpm(id: string): boolean {
  return isBuiltinAcpBackend(id) && BUILTIN_ACP_SPECS[id].kind === 'npm_package'
}

/** Resolves candidate paths for an ACP backend on Windows / macOS / Linux. */
export function candidateBinaryPaths(id: string, options: CandidateScanOptions = {}): string[] {
  const platform = options.platform ?? process.platform
  const env = options.env ?? process.env
  const home = options.homedir ?? homedir()
  const resolvedPrefix = usesNpm(id)
    ? (options.npmPrefix ?? discoverSystemNpmPrefix(platform))
    : undefined
  return buildCandidateBinaryPaths(id, platform, env, home, resolvedPrefix)
}

/** Asynchronously resolves candidate paths for an ACP backend without blocking the event loop. */
export async function candidateBinaryPathsAsync(
  id: string,
  options: AsyncCandidateScanOptions = {},
): Promise<string[]> {
  const platform = options.platform ?? process.platform
  const env = options.env ?? process.env
  const home = options.homedir ?? homedir()
  const resolvedPrefix = usesNpm(id)
    ? (options.npmPrefix ?? await discoverSystemNpmPrefixAsync(platform))
    : undefined
  return buildCandidateBinaryPaths(id, platform, env, home, resolvedPrefix)
}

function buildCandidateBinaryPaths(
  id: string,
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  home: string,
  resolvedPrefix: string | undefined,
): string[] {
  const pJoin = platform === 'win32' ? win32.join : posix.join
  const localAppData = env.LOCALAPPDATA ?? (platform === 'win32' ? pJoin(home, 'AppData', 'Local') : '')
  const appData = env.APPDATA ?? (platform === 'win32' ? pJoin(home, 'AppData', 'Roaming') : '')
  const programFiles = env.ProgramFiles ?? (platform === 'win32' ? 'C:\\Program Files' : '')
  const programFilesX86 = env['ProgramFiles(x86)'] ?? (platform === 'win32' ? 'C:\\Program Files (x86)' : '')
  const candidates: string[] = []

  // Collect candidate npm global bin directories only when needed for npm-based backends
  const npmBinDirs: string[] = []
  if (usesNpm(id)) {
    if (resolvedPrefix) {
      npmBinDirs.push(platform === 'win32' ? resolvedPrefix : pJoin(resolvedPrefix, 'bin'))
    }
    if (platform === 'win32') {
      if (appData) npmBinDirs.push(pJoin(appData, 'npm'))
      npmBinDirs.push('D:\\npm-global', 'C:\\npm-global')
    } else {
      npmBinDirs.push(pJoin(home, '.npm-global', 'bin'), '/usr/local/bin', '/opt/homebrew/bin')
    }
  }

  if (platform === 'win32') {
    switch (id) {
      case 'hermes':
        candidates.push(
          'D:\\Hermes\\bin\\hermes.exe',
          'C:\\Hermes\\bin\\hermes.exe',
          pJoin(localAppData, 'Hermes', 'bin', 'hermes.exe'),
          pJoin(home, '.hermes', 'bin', 'hermes.exe'),
          pJoin(home, 'hermes-agent', '.hermes', 'bin', 'hermes.exe'),
        )
        break
      case 'kimi':
        candidates.push(
          pJoin(home, '.kimi-code', 'bin', 'kimi.exe'),
          pJoin(localAppData, 'kimi-code', 'bin', 'kimi.exe'),
          pJoin(localAppData, 'Programs', 'kimi-code', 'kimi.exe'),
          pJoin(home, '.local', 'bin', 'kimi.exe'),
        )
        for (const dir of npmBinDirs) {
          candidates.push(pJoin(dir, 'kimi.exe'), pJoin(dir, 'kimi.cmd'))
        }
        break
      case 'cursor':
        candidates.push(
          pJoin(localAppData, 'Programs', 'cursor', 'resources', 'app', 'bin', 'agent.cmd'),
          pJoin(localAppData, 'Programs', 'Cursor', 'resources', 'app', 'bin', 'agent.cmd'),
          pJoin(programFiles, 'Cursor', 'resources', 'app', 'bin', 'agent.cmd'),
          pJoin(programFilesX86, 'Cursor', 'resources', 'app', 'bin', 'agent.cmd'),
          'D:\\Program Files\\Cursor\\resources\\app\\bin\\agent.cmd',
          'D:\\Cursor\\resources\\app\\bin\\agent.cmd',
          pJoin(home, '.local', 'bin', 'agent.exe'),
          pJoin(home, '.local', 'bin', 'agent.cmd'),
        )
        break
      case 'antigravity':
        candidates.push(
          pJoin(localAppData, 'Programs', 'Antigravity', 'agy.exe'),
          pJoin(localAppData, 'antigravity', 'bin', 'agy.exe'),
          pJoin(programFiles, 'Antigravity', 'agy.exe'),
          pJoin(home, '.local', 'bin', 'agy.exe'),
        )
        break
      case 'codex':
        for (const dir of npmBinDirs) {
          candidates.push(pJoin(dir, 'codex.exe'), pJoin(dir, 'codex.cmd'))
        }
        break
      case 'claude':
        for (const dir of npmBinDirs) {
          candidates.push(pJoin(dir, 'claude-agent-acp.exe'), pJoin(dir, 'claude-agent-acp.cmd'))
        }
        break
      case 'pi':
        for (const dir of npmBinDirs) {
          candidates.push(pJoin(dir, 'pi-acp.exe'), pJoin(dir, 'pi-acp.cmd'))
        }
        break
      case 'opencode':
        candidates.push(
          pJoin(home, '.opencode', 'bin', 'opencode.exe'),
          pJoin(localAppData, 'opencode', 'bin', 'opencode.exe'),
        )
        for (const dir of npmBinDirs) {
          candidates.push(pJoin(dir, 'opencode.exe'), pJoin(dir, 'opencode.cmd'))
        }
        break
      case 'copilot':
        candidates.push(
          pJoin(localAppData, 'Microsoft', 'WinGet', 'Links', 'copilot.exe'),
          pJoin(localAppData, 'Programs', 'copilot', 'copilot.exe'),
          pJoin(home, '.local', 'bin', 'copilot.exe'),
        )
        for (const dir of npmBinDirs) {
          candidates.push(pJoin(dir, 'copilot.exe'), pJoin(dir, 'copilot.cmd'))
        }
        break
    }
  } else {
    // macOS / Linux
    switch (id) {
      case 'codex':
        candidates.push(
          '/Applications/ChatGPT.app/Contents/Resources/codex-cli/codex',
          '/Applications/ChatGPT.app/Contents/Resources/codex',
          pJoin(home, 'Applications', 'ChatGPT.app', 'Contents', 'Resources', 'codex-cli', 'codex'),
          pJoin(home, 'Applications', 'ChatGPT.app', 'Contents', 'Resources', 'codex'),
        )
        for (const dir of npmBinDirs) {
          candidates.push(pJoin(dir, 'codex'))
        }
        break
      case 'cursor':
        candidates.push(
          pJoin(home, '.local', 'bin', 'agent'),
          '/Applications/Cursor.app/Contents/MacOS/agent',
          '/Applications/Cursor.app/Contents/Resources/app/bin/agent',
          pJoin(home, 'Applications', 'Cursor.app', 'Contents', 'Resources', 'app', 'bin', 'agent'),
        )
        break
      case 'antigravity':
        candidates.push(
          pJoin(home, '.local', 'bin', 'agy'),
          '/Applications/Antigravity.app/Contents/MacOS/agy',
          '/Applications/Antigravity.app/Contents/Resources/bin/agy',
          pJoin(home, 'Applications', 'Antigravity.app', 'Contents', 'Resources', 'bin', 'agy'),
        )
        break
      case 'pi':
        for (const dir of npmBinDirs) {
          candidates.push(pJoin(dir, 'pi-acp'))
        }
        break
      case 'claude':
        for (const dir of npmBinDirs) {
          candidates.push(pJoin(dir, 'claude-agent-acp'))
        }
        break
      case 'opencode':
        candidates.push(
          pJoin(home, '.opencode', 'bin', 'opencode'),
          pJoin(home, '.local', 'bin', 'opencode'),
        )
        for (const dir of npmBinDirs) {
          candidates.push(pJoin(dir, 'opencode'))
        }
        break
      case 'hermes':
        candidates.push(
          pJoin(home, '.hermes', 'bin', 'hermes'),
          pJoin(home, '.local', 'bin', 'hermes'),
          '/usr/local/bin/hermes',
          '/opt/homebrew/bin/hermes',
        )
        break
      case 'kimi':
        candidates.push(
          pJoin(home, '.kimi-code', 'bin', 'kimi'),
          pJoin(home, '.local', 'bin', 'kimi'),
          ...npmBinDirs.map(dir => pJoin(dir, 'kimi')),
        )
        break
      case 'copilot':
        candidates.push(
          pJoin(home, '.local', 'bin', 'copilot'),
          ...npmBinDirs.map(dir => pJoin(dir, 'copilot')),
        )
        break
    }
  }

  // Deduplicate and filter empty
  return [...new Set(candidates.filter(p => typeof p === 'string' && p.trim().length > 0))]
}

const DEFAULT_BACKEND_COMMANDS: Readonly<Record<string, string>> = {
  codex: 'codex',
  cursor: 'agent',
  antigravity: 'agy',
  pi: 'pi-acp',
  claude: 'claude-agent-acp',
  opencode: 'opencode',
  hermes: 'hermes',
  kimi: 'kimi',
  copilot: 'copilot',
}

/** Check PATH using where (Win) or which (Unix) with timeout and return full path if found. */
export function lookupSystemPath(
  command: string,
  platform: NodeJS.Platform = process.platform,
  checkExecutable: (candidate: string) => boolean = candidate => defaultCheckExecutable(candidate, platform),
): string | undefined {
  try {
    const probe = platform === 'win32' ? 'where' : 'which'
    const output = execFileSync(probe, [command], {
      stdio: ['ignore', 'pipe', 'ignore'],
      encoding: 'utf8',
      timeout: 5000,
      windowsHide: true,
    })
    const lines = output.split(/\r?\n/)
    if (platform === 'win32') {
      return selectWindowsExecutable(lines, checkExecutable)
    }
    const firstLine = lines.find(line => line.trim().length > 0)
    if (firstLine && checkExecutable(firstLine.trim())) {
      return posix.resolve(firstLine.trim())
    }
    return undefined
  } catch {
    return undefined
  }
}

/** Asynchronously check PATH using where (Win) or which (Unix) with timeout and return full path if found. */
export async function lookupSystemPathAsync(
  command: string,
  platform: NodeJS.Platform = process.platform,
  checkExecutable: (candidate: string) => Promise<boolean> | boolean = candidate => defaultCheckExecutableAsync(candidate, platform),
): Promise<string | undefined> {
  try {
    const probe = platform === 'win32' ? 'where' : 'which'
    const { stdout } = await execFileAsync(probe, [command], {
      encoding: 'utf8',
      timeout: 5000,
      windowsHide: true,
    })
    const lines = String(stdout ?? '').split(/\r?\n/)
    if (platform === 'win32') {
      return await selectWindowsExecutableAsync(lines, checkExecutable)
    }
    const firstLine = lines.find(line => line.trim().length > 0)
    if (firstLine && await checkExecutable(firstLine.trim())) {
      return posix.resolve(firstLine.trim())
    }
    return undefined
  } catch {
    return undefined
  }
}

/** Scan for an existing executable binary on the system. */
export function findExistingBinary(id: string, options: CandidateScanOptions = {}): string | undefined {
  const platform = options.platform ?? process.platform
  const check = options.checkExecutable ?? (path => defaultCheckExecutable(path, platform))
  const candidates = candidateBinaryPaths(id, options)
  for (const candidate of candidates) {
    if (check(candidate)) {
      return platform === 'win32' ? win32.resolve(candidate) : posix.resolve(candidate)
    }
  }
  const defaultCmd = DEFAULT_BACKEND_COMMANDS[id] ?? id
  const fromPath = lookupSystemPath(defaultCmd, platform, check)
  if (fromPath && check(fromPath)) {
    return fromPath
  }
  return undefined
}

/** Asynchronously scan for an existing executable binary on the system. */
export async function findExistingBinaryAsync(id: string, options: AsyncCandidateScanOptions = {}): Promise<string | undefined> {
  const platform = options.platform ?? process.platform
  const check = options.checkExecutable ?? (path => defaultCheckExecutableAsync(path, platform))
  const candidates = await candidateBinaryPathsAsync(id, options)
  for (const candidate of candidates) {
    if (await check(candidate)) {
      return platform === 'win32' ? win32.resolve(candidate) : posix.resolve(candidate)
    }
  }
  const defaultCmd = DEFAULT_BACKEND_COMMANDS[id] ?? id
  const fromPath = await lookupSystemPathAsync(defaultCmd, platform, check)
  if (fromPath && await check(fromPath)) {
    return fromPath
  }
  return undefined
}

export interface CommandResolvableOptions {
  platform?: NodeJS.Platform
  /** Directory path-like relative commands resolve against (the backend spawn cwd). */
  cwd?: string
  checkExecutable?: (path: string) => Promise<boolean> | boolean
}

/**
 * Cheap existence recheck used to revalidate a cached `*_BINARY_UNAVAILABLE`
 * probe result: a probe fingerprint cannot observe a binary installed into a
 * directory that was already on PATH, so a cache hit must not be trusted
 * blindly for the rest of its TTL. Relative path-like commands resolve
 * against `cwd` (the directory the backend would spawn in); bare names go
 * through the system PATH lookup (`which` on POSIX, `where` on Windows),
 * and extensionless Windows paths try the usual executable extensions,
 * mirroring spawn-time resolution. Resolvability is only a gate for
 * retrying the real spawn, which remains authoritative.
 */
export async function isCommandResolvableAsync(
  command: string,
  options: CommandResolvableOptions = {},
): Promise<boolean> {
  const platform = options.platform ?? process.platform
  const check = options.checkExecutable ?? (path => defaultCheckExecutableAsync(path, platform))
  const trimmed = command.trim()
  if (trimmed.length === 0) return false
  if (!trimmed.includes('/') && !trimmed.includes('\\')) {
    return await lookupSystemPathAsync(trimmed, platform, check) !== undefined
  }
  const paths = platform === 'win32' ? win32 : posix
  const resolved = paths.isAbsolute(trimmed) ? trimmed : paths.resolve(options.cwd ?? process.cwd(), trimmed)
  if (await check(resolved)) return true
  if (platform === 'win32' && !isWindowsExecutablePath(trimmed)) {
    for (const extension of WINDOWS_EXECUTABLE_EXTENSIONS) {
      if (await check(`${resolved}${extension}`)) return true
    }
  }
  return false
}

/** Sequentially check whether any candidate command is currently resolvable. */
export async function isAnyCommandResolvableAsync(
  commands: readonly string[],
  options: CommandResolvableOptions = {},
): Promise<boolean> {
  for (const command of commands) {
    if (await isCommandResolvableAsync(command, options)) return true
  }
  return false
}

function nodeNpmCliCandidates(nodeExecPath: string): string[] {
  const nodeDir = dirname(nodeExecPath)
  return [
    join(nodeDir, 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    join(nodeDir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    'D:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npm-cli.js',
    'C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npm-cli.js',
  ]
}

/** Find the Node-bundled npm-cli.js to execute npm directly with Node without invoking any shell. */
export function findNodeNpmCli(nodeExecPath: string = process.execPath): string | undefined {
  for (const candidate of nodeNpmCliCandidates(nodeExecPath)) {
    if (existsSync(candidate)) return candidate
  }
  return undefined
}

/** Asynchronously find the Node-bundled npm-cli.js. */
export async function findNodeNpmCliAsync(nodeExecPath: string = process.execPath): Promise<string | undefined> {
  for (const candidate of nodeNpmCliCandidates(nodeExecPath)) {
    try {
      await access(candidate)
      return candidate
    } catch {
      // Try next candidate
    }
  }
  return undefined
}

export interface InstallAcpOptions extends AsyncCandidateScanOptions {
  timeoutMs?: number
  npmCliPath?: string
  execFileImpl?: (
    file: string,
    args: string[],
    options: { timeout?: number; encoding?: string; stdio?: unknown; env?: NodeJS.ProcessEnv; windowsHide?: boolean },
  ) => Promise<{ stdout: string; stderr: string }>
}

export interface InstallOrConfigureOutcome {
  action: 'configured' | 'installed' | 'download_required'
  detectedCommand?: string
  downloadUrl?: string
}

/**
 * High-level workflow:
 * 1. Search existing local paths for the backend. If found, return 'configured'.
 * 2. If not found and it is a desktop app (Cursor, AGY, Hermes), return 'download_required' with URL.
 * 3. If not found and it is an npm package, execute silent npm install and return 'installed'.
 */
export async function installOrConfigureBackend(
  backendId: string,
  options: InstallAcpOptions = {},
): Promise<InstallOrConfigureOutcome> {
  if (!isBuiltinAcpBackend(backendId)) {
    throw new Error('Unsupported ACP backend.')
  }

  const spec = BUILTIN_ACP_SPECS[backendId]

  // Phase 1: Check existing local binary
  const existing = await findExistingBinaryAsync(backendId, options)
  if (existing) {
    return {
      action: 'configured',
      detectedCommand: existing,
      downloadUrl: spec.downloadUrl,
    }
  }

  // Phase 2: If desktop CLI without silent installer, guide user to download
  if (spec.kind === 'desktop_cli' || !spec.npmPackage) {
    return {
      action: 'download_required',
      downloadUrl: spec.downloadUrl,
    }
  }

  // Phase 3: Silent npm install for supported npm packages
  const platform = options.platform ?? process.platform
  const timeoutMs = options.timeoutMs ?? 120_000

  // Resolve npm execution safely: prefer Node executable + npm-cli.js directly (no shell).
  const npmCli = options.npmCliPath ?? await findNodeNpmCliAsync()
  if (!npmCli && platform === 'win32') {
    throw new Error('Node package manager (npm-cli.js) could not be located on this host.')
  }
  const fileToExec = npmCli ? process.execPath : 'npm'
  const argsToExec = npmCli
    ? [npmCli, 'install', '-g', spec.npmPackage, '--no-fund', '--no-audit']
    : ['install', '-g', spec.npmPackage, '--no-fund', '--no-audit']

  const runner = options.execFileImpl ?? (async (file, cmdArgs, opts) => {
    return execFileAsync(file, cmdArgs, opts)
  })

  try {
    await runner(fileToExec, argsToExec, {
      timeout: timeoutMs,
      encoding: 'utf8',
      windowsHide: true,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    })
  } catch {
    // Redact local path details on error for privacy
    throw new Error(`Silent installation of ${spec.name} failed.`)
  }

  // Re-scan after install: must resolve to a valid existing binary file!
  const newlyInstalled = await findExistingBinaryAsync(backendId, options)
  if (newlyInstalled) {
    return {
      action: 'installed',
      detectedCommand: newlyInstalled,
      downloadUrl: spec.downloadUrl,
    }
  }

  // Strict: do not report fake success if the binary cannot be located!
  throw new Error(`Installation of ${spec.name} completed but executable could not be verified.`)
}
