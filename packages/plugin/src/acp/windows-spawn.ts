import {
  ChildProcess,
  execFile,
  execFileSync,
  spawn,
  type ChildProcessWithoutNullStreams,
  type ExecFileOptions,
  type SpawnOptionsWithoutStdio,
} from 'node:child_process'
import { readFileSync, statSync } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import { win32 } from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

/** Windows executable extensions accepted when resolving PATH or candidate binaries, in priority order. */
export const WINDOWS_EXECUTABLE_EXTENSIONS = ['.exe', '.cmd', '.bat', '.com'] as const

const EXTENSION_PRIORITY: Readonly<Record<string, number>> = Object.freeze({
  '.exe': 0,
  '.cmd': 1,
  '.bat': 2,
  '.com': 3,
})

const MAX_SHIM_BYTES = 64 * 1024
const ALLOWED_SHIM_SET_VARS = new Set(['dp0', '_prog', 'pathext'])
const NPM_SHIM_INVOCATION_PATTERN = /(?:^|[&\s])(?:"(?:%_prog%|%~dp0\\+node\.exe|%dp0%\\+node\.exe)"|node)\s+"((?:%~dp0|%dp0%)[^"]+\.(?:[cm]?js))"\s+%\*\s*$/im

export interface NpmCmdShimResolution {
  file: string
  argsPrefix: string[]
  envPatch?: NodeJS.ProcessEnv
}

export interface WindowsResolveHooks {
  arch?: NodeJS.Architecture
  platform?: NodeJS.Platform
  readFileSync?: (path: string, encoding: 'utf8') => string
  isFile?: (path: string) => boolean
  lookupPath?: (command: string) => string | undefined
  nodeExecPath?: string
  isElectron?: boolean
  comspec?: string
}

export interface WindowsResolveAsyncHooks {
  arch?: NodeJS.Architecture
  platform?: NodeJS.Platform
  readFile?: (path: string, encoding: 'utf8') => Promise<string>
  isFile?: (path: string) => Promise<boolean> | boolean
  lookupPath?: (command: string, signal?: AbortSignal) => Promise<string | undefined> | string | undefined
  nodeExecPath?: string
  isElectron?: boolean
  comspec?: string
  signal?: AbortSignal
}

export interface ResolvedSpawnTarget<TOptions> {
  file: string
  args: string[]
  options: Omit<TOptions, 'env'> & { env?: NodeJS.ProcessEnv; windowsHide: true; windowsVerbatimArguments?: boolean }
}

/** Check whether a value is a Promise/thenable. */
export function isPromiseLike<T>(value: T | PromiseLike<T>): value is PromiseLike<T> {
  return (typeof value === 'object' || typeof value === 'function')
    && value !== null
    && typeof (value as PromiseLike<T>).then === 'function'
}

/**
 * Check whether a spawned child process can safely be signaled without hitting pid 0.
 * Live children remain signalable after a prior signal (such as `SIGTERM`/`SIGINT`) until
 * `exitCode` or `signalCode` is populated, so grace-timer `SIGKILL` escalation can run.
 */
export function canSignalChild(
  child: ChildProcessWithoutNullStreams | undefined,
): child is ChildProcessWithoutNullStreams {
  if (child === undefined) return false
  if (child instanceof ChildProcess && (typeof child.pid !== 'number' || child.pid <= 0)) {
    return false
  }
  return child.exitCode == null && child.signalCode == null
}

/** Check whether a path ends with a supported Windows executable extension. */
export function isWindowsExecutablePath(filePath: string): boolean {
  const ext = win32.extname(filePath.trim()).toLowerCase()
  return Object.prototype.hasOwnProperty.call(EXTENSION_PRIORITY, ext)
}

/** Return extension priority rank (`.exe` < `.cmd` < `.bat` < `.com`), or Infinity for non-executables. */
export function windowsExecutableRank(filePath: string): number {
  const ext = win32.extname(filePath.trim()).toLowerCase()
  return EXTENSION_PRIORITY[ext] ?? Number.POSITIVE_INFINITY
}

/** Check whether a path points to a Windows batch shim (`.cmd` or `.bat`). */
export function isWindowsBatchFile(filePath: string): boolean {
  const ext = win32.extname(filePath.trim()).toLowerCase()
  return ext === '.cmd' || ext === '.bat'
}

/** Filter `where` output lines to valid Windows executables and prefer `.exe` over `.cmd`/`.bat`/`.com`. */
export function selectWindowsExecutable(
  lines: readonly string[],
  checkExecutable: (candidate: string) => boolean = defaultIsFile,
): string | undefined {
  const matches: string[] = []
  for (const rawLine of lines) {
    const candidate = rawLine.trim()
    if (!candidate || !isWindowsExecutablePath(candidate)) continue
    if (!checkExecutable(candidate)) continue
    matches.push(win32.resolve(candidate))
  }
  if (matches.length === 0) return undefined
  matches.sort((left, right) => windowsExecutableRank(left) - windowsExecutableRank(right))
  return matches[0]
}

/** Asynchronously filter `where` output lines to valid Windows executables and prefer `.exe` over `.cmd`/`.bat`/`.com`. */
export async function selectWindowsExecutableAsync(
  lines: readonly string[],
  checkExecutable: (candidate: string) => Promise<boolean> | boolean = defaultIsFileAsync,
): Promise<string | undefined> {
  const matches: string[] = []
  for (const rawLine of lines) {
    const candidate = rawLine.trim()
    if (!candidate || !isWindowsExecutablePath(candidate)) continue
    if (!await checkExecutable(candidate)) continue
    matches.push(win32.resolve(candidate))
  }
  if (matches.length === 0) return undefined
  matches.sort((left, right) => windowsExecutableRank(left) - windowsExecutableRank(right))
  return matches[0]
}

/** Probe PATH with `where` on Windows and pick the highest-priority valid executable. */
export function lookupWindowsPathExecutable(
  command: string,
  checkExecutable?: (candidate: string) => boolean,
): string | undefined {
  try {
    const output = execFileSync('where', [command], {
      stdio: ['ignore', 'pipe', 'ignore'],
      encoding: 'utf8',
      timeout: 5000,
      windowsHide: true,
    })
    return selectWindowsExecutable(output.split(/\r?\n/), checkExecutable)
  } catch {
    return undefined
  }
}

/** Asynchronously probe PATH with `where` on Windows and pick the highest-priority valid executable. */
export async function lookupWindowsPathExecutableAsync(
  command: string,
  checkExecutable: (candidate: string) => Promise<boolean> | boolean = defaultIsFileAsync,
  signal?: AbortSignal,
): Promise<string | undefined> {
  signal?.throwIfAborted()
  try {
    const { stdout } = await execFileAsync('where', [command], {
      encoding: 'utf8',
      timeout: 5000,
      windowsHide: true,
      ...(signal ? { signal } : {}),
    })
    signal?.throwIfAborted()
    const resolved = await selectWindowsExecutableAsync(String(stdout ?? '').split(/\r?\n/), checkExecutable)
    signal?.throwIfAborted()
    return resolved
  } catch (error) {
    if (signal?.aborted) {
      signal.throwIfAborted()
      throw error
    }
    return undefined
  }
}

/** Reject control characters (`\r`, `\n`, `\0`) that cannot be safely passed through process/shell arguments. */
export function assertSafeCommandArgument(value: string): void {
  if (/[\r\n\0]/.test(value)) {
    throw new Error('Command arguments must not contain CR, LF, or NUL characters.')
  }
}

/** Escape one argument for a `.cmd`/`.bat` invocation via `cmd.exe /d /s /c` with `windowsVerbatimArguments`. */
export function escapeCmdBatchArgument(arg: string): string {
  assertSafeCommandArgument(arg)
  let quoted = arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, '$1$1')
  quoted = `"${quoted}"`
  // Double-escape cmd.exe metacharacters: once for the outer `cmd.exe /c`, once for `%*` inside the batch file.
  quoted = quoted.replace(/([()%!^"<>&|])/g, '^$1')
  quoted = quoted.replace(/([()%!^"<>&|])/g, '^$1')
  return quoted
}

// The official npm launcher spawns codex.exe without windowsHide. Only bypass
// that specific entry point, and keep resolution local to its installation.
function nativeCodexTargets(script: string, arch: NodeJS.Architecture = process.arch): NpmCmdShimResolution[] {
  if (!/\\node_modules\\@openai\\codex\\bin\\codex\.js$/i.test(script)) return []
  if (arch !== 'x64' && arch !== 'arm64') return []

  const root = win32.dirname(win32.dirname(script))
  const platformPackage = `codex-win32-${arch}`
  const target = arch === 'x64' ? 'x86_64-pc-windows-msvc' : 'aarch64-pc-windows-msvc'
  const roots = [
    win32.join(root, 'node_modules', '@openai', platformPackage),
    win32.join(win32.dirname(root), platformPackage),
    root,
  ]
  return roots.map(dir => ({
    file: win32.join(dir, 'vendor', target, 'bin', 'codex.exe'),
    argsPrefix: [],
    envPatch: { CODEX_MANAGED_BY_NPM: '1', CODEX_MANAGED_PACKAGE_ROOT: root },
  }))
}

/**
 * Parse a standard npm/pnpm `.cmd` shim and resolve its Node JS entry script so it can be spawned
 * directly via `process.execPath` without `cmd.exe`. Returns `undefined` for non-standard batch scripts.
 */
export function resolveNpmCmdShim(
  cmdPath: string,
  hooks: Pick<WindowsResolveHooks, 'arch' | 'readFileSync' | 'isFile' | 'nodeExecPath' | 'isElectron'> = {},
): NpmCmdShimResolution | undefined {
  if (!isWindowsBatchFile(cmdPath)) return undefined
  const read = hooks.readFileSync ?? ((path: string, encoding: 'utf8') => readFileSync(path, encoding))
  const isFile = hooks.isFile ?? defaultIsFile

  let content: string
  try {
    content = read(cmdPath, 'utf8')
  } catch {
    return undefined
  }
  const resolvedScript = parseNpmCmdShimTarget(cmdPath, content)
  if (resolvedScript === undefined || !isFile(resolvedScript)) return undefined

  const native = nativeCodexTargets(resolvedScript, hooks.arch).find(candidate => isFile(candidate.file))
  if (native) return native

  const isElectron = hooks.isElectron ?? Boolean(process.versions.electron)
  return {
    file: hooks.nodeExecPath ?? process.execPath,
    argsPrefix: [resolvedScript],
    ...(isElectron ? { envPatch: { ELECTRON_RUN_AS_NODE: '1' } } : {}),
  }
}

/**
 * Asynchronously parse a standard npm/pnpm `.cmd` shim and resolve its Node JS entry script so it
 * can be spawned directly via `process.execPath` without `cmd.exe`.
 */
export async function resolveNpmCmdShimAsync(
  cmdPath: string,
  hooks: Pick<WindowsResolveAsyncHooks, 'arch' | 'readFile' | 'isFile' | 'nodeExecPath' | 'isElectron' | 'signal'> = {},
): Promise<NpmCmdShimResolution | undefined> {
  hooks.signal?.throwIfAborted()
  if (!isWindowsBatchFile(cmdPath)) return undefined
  const read = hooks.readFile ?? ((path: string, encoding: 'utf8') => readFile(path, encoding))
  const isFile = hooks.isFile ?? defaultIsFileAsync

  let content: string
  try {
    content = await read(cmdPath, 'utf8')
  } catch (error) {
    if (hooks.signal?.aborted) {
      hooks.signal.throwIfAborted()
      throw error
    }
    return undefined
  }
  hooks.signal?.throwIfAborted()
  const resolvedScript = parseNpmCmdShimTarget(cmdPath, content)
  if (resolvedScript === undefined) return undefined
  const targetExists = await isFile(resolvedScript)
  hooks.signal?.throwIfAborted()
  if (!targetExists) return undefined

  for (const candidate of nativeCodexTargets(resolvedScript, hooks.arch)) {
    const exists = await isFile(candidate.file)
    hooks.signal?.throwIfAborted()
    if (exists) return candidate
  }

  const isElectron = hooks.isElectron ?? Boolean(process.versions.electron)
  return {
    file: hooks.nodeExecPath ?? process.execPath,
    argsPrefix: [resolvedScript],
    ...(isElectron ? { envPatch: { ELECTRON_RUN_AS_NODE: '1' } } : {}),
  }
}

/**
 * Resolve command and arguments for safe execution on Windows (and pass-through with `windowsHide: true`
 * on POSIX). Resolves `.cmd`/`.bat` shims to direct `process.execPath` when possible and falls back to
 * `cmd.exe /d /s /c` with strict argument validation and escaping.
 */
export function resolveSpawnTarget<TOptions extends { env?: NodeJS.ProcessEnv }>(
  command: string,
  args: readonly string[],
  options: TOptions,
  hooks: WindowsResolveHooks = {},
): ResolvedSpawnTarget<TOptions> {
  assertSafeCommandArgument(command)
  for (const arg of args) assertSafeCommandArgument(arg)

  const platform = hooks.platform ?? process.platform
  const baseOptions = { ...options, windowsHide: true as const }
  if (platform !== 'win32') {
    return { file: command, args: [...args], options: baseOptions }
  }

  const isFile = hooks.isFile ?? defaultIsFile
  const resolvedCommand = resolveWindowsCommand(command, isFile, hooks.lookupPath)
  if (!isWindowsBatchFile(resolvedCommand)) {
    return { file: resolvedCommand, args: [...args], options: baseOptions }
  }

  const shim = resolveNpmCmdShim(resolvedCommand, hooks)
  if (shim) {
    const env = shim.envPatch ? { ...(options.env ?? process.env), ...shim.envPatch } : options.env
    return {
      file: shim.file,
      args: [...shim.argsPrefix, ...args],
      options: env ? { ...baseOptions, env } : baseOptions,
    }
  }

  return buildBatchFallbackTarget(resolvedCommand, args, options, baseOptions, hooks)
}

/**
 * Asynchronously resolve command and arguments for safe execution on Windows (and pass-through
 * with `windowsHide: true` on POSIX), avoiding synchronous `where` / shim FS reads on the event loop.
 */
export async function resolveSpawnTargetAsync<TOptions extends { env?: NodeJS.ProcessEnv }>(
  command: string,
  args: readonly string[],
  options: TOptions,
  hooks: WindowsResolveAsyncHooks = {},
): Promise<ResolvedSpawnTarget<TOptions>> {
  hooks.signal?.throwIfAborted()
  assertSafeCommandArgument(command)
  for (const arg of args) assertSafeCommandArgument(arg)

  const platform = hooks.platform ?? process.platform
  const baseOptions = { ...options, windowsHide: true as const }
  if (platform !== 'win32') {
    return { file: command, args: [...args], options: baseOptions }
  }

  const isFile = hooks.isFile ?? defaultIsFileAsync
  const resolvedCommand = await resolveWindowsCommandAsync(command, isFile, hooks.lookupPath, hooks.signal)
  hooks.signal?.throwIfAborted()
  if (!isWindowsBatchFile(resolvedCommand)) {
    return { file: resolvedCommand, args: [...args], options: baseOptions }
  }

  const shim = await resolveNpmCmdShimAsync(resolvedCommand, hooks)
  hooks.signal?.throwIfAborted()
  if (shim) {
    const env = shim.envPatch ? { ...(options.env ?? process.env), ...shim.envPatch } : options.env
    return {
      file: shim.file,
      args: [...shim.argsPrefix, ...args],
      options: env ? { ...baseOptions, env } : baseOptions,
    }
  }

  return buildBatchFallbackTarget(resolvedCommand, args, options, baseOptions, hooks)
}

/** Spawn a stdio child process safely across POSIX and Windows (`.cmd`/`.bat` aware, `windowsHide: true`). */
export function spawnCommand(
  command: string,
  args: readonly string[],
  options: SpawnOptionsWithoutStdio = {},
): ChildProcessWithoutNullStreams {
  const target = resolveSpawnTarget(command, args, options)
  return spawn(target.file, target.args, target.options) as ChildProcessWithoutNullStreams
}

/** Asynchronously resolve and spawn a stdio child process without blocking the event loop on Windows `where` or shim I/O. */
export async function spawnCommandAsync(
  command: string,
  args: readonly string[],
  options: SpawnOptionsWithoutStdio = {},
  hooks: WindowsResolveAsyncHooks = {},
): Promise<ChildProcessWithoutNullStreams> {
  const signal = hooks.signal ?? options.signal
  signal?.throwIfAborted()
  const resolvedHooks = signal ? { ...hooks, signal } : hooks
  const target = await resolveSpawnTargetAsync(command, args, options, resolvedHooks)
  signal?.throwIfAborted()
  return spawn(target.file, target.args, target.options) as ChildProcessWithoutNullStreams
}

/** Execute a one-shot CLI probe safely across POSIX and Windows (`.cmd`/`.bat` aware, `windowsHide: true`). */
export async function execFileCommand(
  command: string,
  args: readonly string[],
  options: ExecFileOptions = {},
): Promise<{ stdout: string; stderr: string }> {
  options.signal?.throwIfAborted()
  const target = await resolveSpawnTargetAsync(
    command,
    args,
    options,
    options.signal ? { signal: options.signal } : {},
  )
  options.signal?.throwIfAborted()
  const result = await execFileAsync(target.file, target.args, target.options)
  return {
    stdout: String(result.stdout ?? ''),
    stderr: String(result.stderr ?? ''),
  }
}

function buildBatchFallbackTarget<TOptions extends { env?: NodeJS.ProcessEnv }>(
  resolvedCommand: string,
  args: readonly string[],
  options: TOptions,
  baseOptions: Omit<TOptions, 'env'> & { env?: NodeJS.ProcessEnv; windowsHide: true },
  hooks: { comspec?: string },
): ResolvedSpawnTarget<TOptions> {
  if (resolvedCommand.includes('"') || resolvedCommand.includes('%')) {
    throw new Error('Batch executable path contains unsafe characters.')
  }
  const quotedCommand = `"${resolvedCommand}"`
  const escapedArgs = args.map(escapeCmdBatchArgument)
  const innerCommand = escapedArgs.length > 0 ? `${quotedCommand} ${escapedArgs.join(' ')}` : quotedCommand
  const comspec = hooks.comspec ?? options.env?.ComSpec ?? process.env.ComSpec ?? 'cmd.exe'

  return {
    file: comspec,
    args: ['/d', '/s', '/c', `"${innerCommand}"`],
    options: { ...baseOptions, windowsVerbatimArguments: true },
  }
}

function parseNpmCmdShimTarget(cmdPath: string, content: string): string | undefined {
  if (!content || Buffer.byteLength(content, 'utf8') > MAX_SHIM_BYTES) return undefined
  if (hasUnexpectedSetStatement(content)) return undefined

  const match = NPM_SHIM_INVOCATION_PATTERN.exec(content)
  if (!match?.[1]) return undefined

  const relativeTarget = match[1].replace(/^%~?dp0%?[\\/]?/i, '')
  // Abort direct Node launch if the script path still contains unexpanded `%VAR%` references.
  if (relativeTarget.includes('%')) return undefined

  return win32.resolve(win32.dirname(cmdPath), relativeTarget)
}

function resolveWindowsCommand(
  command: string,
  isFile: (candidate: string) => boolean,
  lookupPath?: (command: string) => string | undefined,
): string {
  if (isWindowsExecutablePath(command)) return command
  const hasPathSeparator = command.includes('\\') || command.includes('/')
  if (!hasPathSeparator) {
    const resolved = lookupPath
      ? lookupPath(command)
      : lookupWindowsPathExecutable(command, candidate => isFile(candidate))
    return resolved ?? command
  }
  for (const ext of WINDOWS_EXECUTABLE_EXTENSIONS) {
    const candidate = `${command}${ext}`
    if (isFile(candidate)) return candidate
  }
  return command
}

async function resolveWindowsCommandAsync(
  command: string,
  isFile: (candidate: string) => Promise<boolean> | boolean,
  lookupPath?: (command: string, signal?: AbortSignal) => Promise<string | undefined> | string | undefined,
  signal?: AbortSignal,
): Promise<string> {
  signal?.throwIfAborted()
  if (isWindowsExecutablePath(command)) return command
  const hasPathSeparator = command.includes('\\') || command.includes('/')
  if (!hasPathSeparator) {
    const resolved = lookupPath
      ? await lookupPath(command, signal)
      : await lookupWindowsPathExecutableAsync(command, candidate => isFile(candidate), signal)
    signal?.throwIfAborted()
    return resolved ?? command
  }
  for (const ext of WINDOWS_EXECUTABLE_EXTENSIONS) {
    signal?.throwIfAborted()
    const candidate = `${command}${ext}`
    if (await isFile(candidate)) {
      signal?.throwIfAborted()
      return candidate
    }
  }
  signal?.throwIfAborted()
  return command
}

function hasUnexpectedSetStatement(content: string): boolean {
  for (const rawLine of content.split(/\r?\n/)) {
    const match = /^\s*@?SET\s+"?([A-Za-z_][A-Za-z0-9_]*)=/i.exec(rawLine)
    if (!match) continue
    if (!ALLOWED_SHIM_SET_VARS.has(match[1]!.toLowerCase())) return true
  }
  return false
}

function defaultIsFile(candidate: string): boolean {
  try {
    return statSync(candidate).isFile()
  } catch {
    return false
  }
}

async function defaultIsFileAsync(candidate: string): Promise<boolean> {
  try {
    return (await stat(candidate)).isFile()
  } catch {
    return false
  }
}
