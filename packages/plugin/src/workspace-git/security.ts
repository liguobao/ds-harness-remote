import { constants } from 'node:fs'
import { lstat, open, realpath } from 'node:fs/promises'
import { posix, win32, type PlatformPath } from 'node:path'
import type { ExecHostWorkspaceClient } from '../exec-host-workspace.js'
import { RpcError, workspaceFileFailure } from '../safe-error.js'
import { isAllowedWorkspaceGitPath, splitNulTerminated } from './parsers.js'

export { isAllowedWorkspaceGitPath }

const MAX_FILTER_CONFIG_BYTES = 64 * 1024
const MAX_FILTER_DRIVERS = 128
const MAX_GITDIR_BACKLINK_BYTES = 4 * 1024

export interface GitRunResult {
  exitCode: number
  stdout: Buffer
  stderr: string
  stdoutTruncated: boolean
}

export interface GitRunnerOptions {
  cwd: string
  allowTruncate: boolean
  maxStdoutBytes: number
  deadlineMs?: number
  signal?: AbortSignal
}

export type GitRunner = (args: readonly string[], options: GitRunnerOptions) => Promise<GitRunResult>

export interface FilterOverrides {
  args: readonly string[]
  env: NodeJS.ProcessEnv
}

export interface WorkspaceGitFsStat {
  isFile(): boolean
  isDirectory(): boolean
  isSymbolicLink(): boolean
  readonly size: number
  readonly dev: number
  readonly ino: number
  readonly mtimeMs?: number
}

/** Filesystem primitives used by the read-only Git inspector on its target machine. */
export interface WorkspaceGitFs {
  readonly platform: NodeJS.Platform
  readonly path: PlatformPath
  readonly execHost: boolean
  readonly hostId?: string
  lstat(path: string): Promise<WorkspaceGitFsStat>
  realpath(path: string): Promise<string>
  readFile(path: string, maxBytes: number): Promise<{ data: Buffer; exceededLimit: boolean }>
}

export interface TargetPathCheck {
  exists: boolean
  isFile: boolean
  absolutePath: string
}

function mapGitFsStat(info: {
  isFile(): boolean
  isDirectory(): boolean
  isSymbolicLink(): boolean
  size: number
  dev: number
  ino: number
  mtimeMs?: number
}): WorkspaceGitFsStat {
  return {
    isFile: () => info.isFile(),
    isDirectory: () => info.isDirectory(),
    isSymbolicLink: () => info.isSymbolicLink(),
    size: info.size,
    dev: info.dev,
    ino: info.ino,
    ...(info.mtimeMs === undefined ? {} : { mtimeMs: info.mtimeMs }),
  }
}

export async function readHandleBounded(
  handle: Awaited<ReturnType<typeof open>>,
  maxBytes: number,
): Promise<{ data: Buffer; exceededLimit: boolean }> {
  const chunks: Buffer[] = []
  let total = 0
  const chunkSize = 32 * 1024
  while (total <= maxBytes) {
    const remaining = maxBytes + 1 - total
    const buffer = Buffer.allocUnsafe(Math.min(chunkSize, remaining))
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, total)
    if (bytesRead === 0) break
    chunks.push(buffer.subarray(0, bytesRead))
    total += bytesRead
  }
  const combined = Buffer.concat(chunks)
  if (combined.length > maxBytes) {
    return { data: combined.subarray(0, maxBytes), exceededLimit: true }
  }
  return { data: combined, exceededLimit: false }
}

export const localWorkspaceGitFs: WorkspaceGitFs = {
  platform: process.platform,
  path: process.platform === 'win32' ? win32 : posix,
  execHost: false,
  async lstat(path) {
    return mapGitFsStat(await lstat(path))
  },
  async realpath(path) {
    return realpath(path)
  },
  async readFile(path, maxBytes) {
    const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
    try {
      const info = await handle.stat()
      if (!info.isFile()) throw Object.assign(new Error('Not a regular file.'), { code: 'EINVAL' })
      return await readHandleBounded(handle, maxBytes)
    } finally {
      await handle.close().catch(() => undefined)
    }
  },
}

export function createExecHostGitFs(
  client: ExecHostWorkspaceClient,
  hostId: string,
  platform: NodeJS.Platform,
  lifetime: AbortSignal,
  timeoutMs: number,
): WorkspaceGitFs {
  const signal = () => AbortSignal.any([lifetime, AbortSignal.timeout(timeoutMs)])
  return {
    platform,
    path: platform === 'win32' ? win32 : posix,
    execHost: true,
    hostId,
    async lstat(path) {
      const info = await client.lstat(hostId, path, signal())
      return {
        isFile: () => info.kind === 'file',
        isDirectory: () => info.kind === 'directory',
        isSymbolicLink: () => info.kind === 'symlink',
        size: info.size,
        dev: info.dev,
        ino: info.ino,
        ...(info.mtimeMs === undefined ? {} : { mtimeMs: info.mtimeMs }),
      }
    },
    async realpath(path) {
      return client.realpath(hostId, path, signal())
    },
    async readFile(path, maxBytes) {
      return client.readFile(hostId, path, maxBytes, signal())
    },
  }
}

export function isPathOutside(
  rel: string,
  pathApi: PlatformPath = process.platform === 'win32' ? win32 : posix,
): boolean {
  return rel === '..' || rel.startsWith(`..${pathApi.sep}`) || pathApi.isAbsolute(rel)
}

export function normalizeDirForCompare(dir: string, platform: NodeJS.Platform): string {
  let normalized = platform === 'win32' ? win32.normalize(dir) : posix.normalize(dir)
  if (platform === 'win32') {
    normalized = normalized.replaceAll('/', '\\').replace(/[\\]+$/, '')
    if (/^[A-Za-z]:$/.test(normalized)) normalized += '\\'
    return normalized.toLowerCase()
  }
  normalized = normalized.replace(/\/+$/, '')
  return normalized.length === 0 ? '/' : normalized
}

export function isInsideCanonicalRoot(
  canonicalRoot: string,
  candidatePath: string,
  fs: WorkspaceGitFs,
): boolean {
  if (fs.platform === 'win32') {
    const rootDrive = fs.path.parse(canonicalRoot).root.toLowerCase()
    const targetDrive = fs.path.parse(candidatePath).root.toLowerCase()
    if (rootDrive !== targetDrive) return false
  }
  return !isPathOutside(fs.path.relative(canonicalRoot, candidatePath), fs.path)
}

export async function validateCanonicalDirectory(
  sourceRoot: string,
  fs: WorkspaceGitFs = localWorkspaceGitFs,
): Promise<string> {
  if (!fs.path.isAbsolute(sourceRoot)) {
    throw new Error('Workspace root must be absolute.')
  }
  const canonical = await fs.realpath(sourceRoot)
  const info = await fs.lstat(canonical)
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new Error('Workspace root must be a directory.')
  }
  return canonical
}

export async function verifyDirectoryNoSymlinks(
  canonicalRoot: string,
  relDir: string,
  fs: WorkspaceGitFs = localWorkspaceGitFs,
): Promise<string | undefined> {
  const segments = relDir.split('/')
  let current = canonicalRoot
  for (const segment of segments) {
    current = fs.path.join(current, segment)
    if (isPathOutside(fs.path.relative(canonicalRoot, current), fs.path)) return undefined
    try {
      const info = await fs.lstat(current)
      if (info.isSymbolicLink() || !info.isDirectory()) return undefined
    } catch {
      return undefined
    }
  }
  try {
    const canonical = await fs.realpath(current)
    if (isPathOutside(fs.path.relative(canonicalRoot, canonical), fs.path)) return undefined
    return canonical
  } catch {
    return undefined
  }
}

async function validateAncestorDirs(
  canonicalRoot: string,
  segments: readonly string[],
  fs: WorkspaceGitFs,
): Promise<{ exists: boolean; current: string }> {
  let current = canonicalRoot
  for (let index = 0; index < segments.length - 1; index += 1) {
    current = fs.path.join(current, segments[index]!)
    if (isPathOutside(fs.path.relative(canonicalRoot, current), fs.path)) {
      throw workspaceFileFailure('WORKSPACE_PATH_DENIED', 'The requested workspace path is outside the workspace.', 'outside-root')
    }
    let dirInfo
    try {
      dirInfo = await fs.lstat(current)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return { exists: false, current: fs.path.join(canonicalRoot, ...segments) }
      }
      throw workspaceFileFailure('WORKSPACE_PATH_DENIED', 'The requested workspace path is unavailable.', 'io')
    }
    if (dirInfo.isSymbolicLink()) {
      throw workspaceFileFailure('WORKSPACE_PATH_DENIED', 'Symbolic links are not supported.', 'symlink')
    }
    if (!dirInfo.isDirectory()) {
      throw workspaceFileFailure('WORKSPACE_PATH_DENIED', 'An ancestor path is not a directory.', 'not-regular-file')
    }
  }
  return { exists: true, current }
}

async function verifyCanonicalPathWithinRoot(
  canonicalRoot: string,
  target: string,
  fs: WorkspaceGitFs,
): Promise<void> {
  try {
    const canonicalTarget = await fs.realpath(target)
    if (!isInsideCanonicalRoot(canonicalRoot, canonicalTarget, fs)) {
      throw workspaceFileFailure('WORKSPACE_PATH_DENIED', 'The requested workspace path is outside the workspace.', 'outside-root')
    }
  } catch (error) {
    if (error instanceof RpcError) throw error
    throw workspaceFileFailure('WORKSPACE_PATH_DENIED', 'The requested workspace path is unavailable.', 'io')
  }
}

export async function validateTargetPath(
  canonicalRoot: string,
  relPath: string,
  fs: WorkspaceGitFs = localWorkspaceGitFs,
): Promise<TargetPathCheck> {
  const segments = relPath.split('/')
  const ancestors = await validateAncestorDirs(canonicalRoot, segments, fs)
  if (!ancestors.exists) {
    return { exists: false, isFile: false, absolutePath: ancestors.current }
  }

  const target = fs.path.join(ancestors.current, segments[segments.length - 1]!)
  if (isPathOutside(fs.path.relative(canonicalRoot, target), fs.path)) {
    throw workspaceFileFailure('WORKSPACE_PATH_DENIED', 'The requested workspace path is outside the workspace.', 'outside-root')
  }

  let targetInfo
  try {
    targetInfo = await fs.lstat(target)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { exists: false, isFile: false, absolutePath: target }
    }
    throw workspaceFileFailure('WORKSPACE_PATH_DENIED', 'The requested workspace path is unavailable.', 'io')
  }

  if (targetInfo.isSymbolicLink()) {
    throw workspaceFileFailure('WORKSPACE_PATH_DENIED', 'Symbolic links are not supported.', 'symlink')
  }

  await verifyCanonicalPathWithinRoot(canonicalRoot, target, fs)
  return {
    exists: true,
    isFile: targetInfo.isFile(),
    absolutePath: target,
  }
}

export async function readBoundedRegularText(
  filePath: string,
  maxBytes: number,
  fs: WorkspaceGitFs = localWorkspaceGitFs,
): Promise<string | undefined> {
  let info
  try {
    info = await fs.lstat(filePath)
  } catch {
    return undefined
  }
  if (info.isSymbolicLink() || !info.isFile()) return undefined

  try {
    if (info.size > maxBytes) return undefined
    const readResult = await fs.readFile(filePath, maxBytes)
    if (readResult.exceededLimit) return undefined
    return readResult.data.toString('utf8')
  } catch {
    return undefined
  }
}

async function verifyWorktreeBacklink(
  canonicalToplevel: string,
  canonicalGitDir: string,
  fs: WorkspaceGitFs,
): Promise<boolean> {
  const backlink = await readBoundedRegularText(fs.path.join(canonicalGitDir, 'gitdir'), MAX_GITDIR_BACKLINK_BYTES, fs)
  const trimmed = backlink?.trim() ?? ''
  if (trimmed.length === 0) return false

  const resolvedBacklink = fs.path.resolve(canonicalGitDir, trimmed)
  const expectedName = fs.path.basename(resolvedBacklink)
  const nameMatches = fs.platform === 'win32'
    ? expectedName.toLowerCase() === '.git'
    : expectedName === '.git'
  if (!nameMatches) return false

  try {
    const backlinkParent = await fs.realpath(fs.path.dirname(resolvedBacklink))
    return normalizeDirForCompare(backlinkParent, fs.platform) === normalizeDirForCompare(canonicalToplevel, fs.platform)
  } catch {
    return false
  }
}

async function verifySubmoduleBacklink(
  canonicalToplevel: string,
  canonicalGitDir: string,
  runGit: GitRunner,
  deadlineMs: number | undefined,
  signal: AbortSignal | undefined,
  fs: WorkspaceGitFs,
): Promise<boolean> {
  const configPath = fs.path.join(canonicalGitDir, 'config')
  let configInfo: WorkspaceGitFsStat | undefined
  try {
    configInfo = await fs.lstat(configPath)
  } catch {
    return false
  }
  if (configInfo.isSymbolicLink() || !configInfo.isFile()) return false

  const wtResult = await runGit(['config', '--no-includes', '--file', configPath, '--get', 'core.worktree'], {
    cwd: canonicalToplevel,
    allowTruncate: false,
    maxStdoutBytes: MAX_GITDIR_BACKLINK_BYTES,
    deadlineMs,
    signal,
  })
  if (wtResult.exitCode !== 0) return false

  const rawWorktree = wtResult.stdout.toString('utf8').trim()
  if (rawWorktree.length === 0) return false

  try {
    const resolvedWt = await fs.realpath(fs.path.resolve(canonicalGitDir, rawWorktree))
    return normalizeDirForCompare(resolvedWt, fs.platform) === normalizeDirForCompare(canonicalToplevel, fs.platform)
  } catch {
    return false
  }
}

/**
 * Prevent forged `.git` gitfile escapes pointing at an unrelated repository on
 * the host: allow `.git` inside `canonicalToplevel`, or external gitdirs only
 * when a host-owned backlink (`<gitdir>/gitdir` for linked worktrees or
 * `<gitdir>/config` `core.worktree` for submodules) resolves back to
 * `canonicalToplevel`.
 */
export async function verifyGitDirOwnership(
  canonicalToplevel: string,
  rawGitDir: string,
  runGit: GitRunner,
  deadlineMs?: number,
  signal?: AbortSignal,
  fs: WorkspaceGitFs = localWorkspaceGitFs,
): Promise<void> {
  if (rawGitDir.length === 0) {
    throw new RpcError('WORKSPACE_GIT_UNSAFE_REPO', 'Git directory does not match the workspace repository.')
  }
  let canonicalGitDir: string
  try {
    canonicalGitDir = await fs.realpath(rawGitDir)
  } catch {
    throw new RpcError('WORKSPACE_GIT_UNSAFE_REPO', 'Git directory does not match the workspace repository.')
  }

  if (isInsideCanonicalRoot(canonicalToplevel, canonicalGitDir, fs)) {
    return
  }

  // External gitdir: require `<toplevel>/.git` to be a non-symlink file and verify host-side backlink.
  let dotGitInfo: WorkspaceGitFsStat
  try {
    dotGitInfo = await fs.lstat(fs.path.join(canonicalToplevel, '.git'))
  } catch {
    throw new RpcError('WORKSPACE_GIT_UNSAFE_REPO', 'Git directory does not match the workspace repository.')
  }
  if (dotGitInfo.isSymbolicLink() || !dotGitInfo.isFile()) {
    throw new RpcError('WORKSPACE_GIT_UNSAFE_REPO', 'Git directory does not match the workspace repository.')
  }

  if (await verifyWorktreeBacklink(canonicalToplevel, canonicalGitDir, fs)) {
    return
  }
  if (await verifySubmoduleBacklink(canonicalToplevel, canonicalGitDir, runGit, deadlineMs, signal, fs)) {
    return
  }

  throw new RpcError('WORKSPACE_GIT_UNSAFE_REPO', 'Git directory does not match the workspace repository.')
}

function extractFilterDriverNames(tokens: readonly string[], execHost: boolean): Set<string> {
  const names = new Set<string>()
  for (const key of tokens) {
    if (key.length === 0) continue
    const lower = key.toLowerCase()
    if (lower === 'extensions.partialclone' || (lower.startsWith('remote.') && lower.endsWith('.promisor'))) {
      throw new RpcError('WORKSPACE_GIT_UNSAFE_REPO', 'Partial-clone promisor repositories are not supported for read-only inspection.')
    }
    const firstDot = key.indexOf('.')
    const lastDot = key.lastIndexOf('.')
    if (firstDot <= 0 || lastDot <= firstDot) continue
    const subsection = key.slice(firstDot + 1, lastDot)
    if (subsection.length === 0) continue
    if (/[\r\n\0]/.test(subsection) || (execHost && subsection.includes('='))) {
      throw new RpcError('WORKSPACE_GIT_UNSAFE_REPO', 'Repository filter configuration contains an unsafe filter name.')
    }
    names.add(subsection)
    if (names.size > MAX_FILTER_DRIVERS) {
      throw new RpcError('WORKSPACE_GIT_UNSAFE_REPO', 'Repository filter configuration exceeded safe limits.')
    }
  }
  return names
}

function buildFilterOverrideConfig(
  names: ReadonlySet<string>,
  sanitizedEnv: NodeJS.ProcessEnv,
): FilterOverrides {
  const args: string[] = []
  const env: NodeJS.ProcessEnv = { ...sanitizedEnv }
  let count = 0
  for (const name of names) {
    for (const [field, value] of [
      ['clean', ''],
      ['smudge', ''],
      ['process', ''],
      ['required', 'false'],
    ] as const) {
      const key = `filter.${name}.${field}`
      env[`GIT_CONFIG_KEY_${count}`] = key
      env[`GIT_CONFIG_VALUE_${count}`] = value
      count += 1
      if (!name.includes('=')) {
        args.push('-c', `${key}=${value}`)
      }
    }
  }
  env.GIT_CONFIG_COUNT = String(count)
  return { args, env }
}

export async function collectFilterOverrides(
  canonicalRoot: string,
  sanitizedEnv: NodeJS.ProcessEnv,
  runGit: GitRunner,
  deadlineMs?: number,
  signal?: AbortSignal,
  fs: WorkspaceGitFs = localWorkspaceGitFs,
): Promise<FilterOverrides | undefined> {
  const configResult = await runGit(
    ['config', '--includes', '--null', '--name-only', '--get-regexp', '^(filter\\.|extensions\\.partialclone$|remote\\..*\\.promisor$)'],
    {
      cwd: canonicalRoot,
      allowTruncate: false,
      maxStdoutBytes: MAX_FILTER_CONFIG_BYTES,
      deadlineMs,
      signal,
    },
  )
  if (configResult.stdoutTruncated) {
    throw new RpcError('WORKSPACE_GIT_UNSAFE_REPO', 'Repository filter configuration exceeded safe limits.')
  }
  if (configResult.exitCode === 1) {
    return undefined
  }
  if (configResult.exitCode !== 0) {
    throw new RpcError('WORKSPACE_GIT_FAILED', 'Failed to inspect repository filter configuration.')
  }

  const { tokens } = splitNulTerminated(configResult.stdout)
  const names = extractFilterDriverNames(tokens, fs.execHost)
  if (names.size === 0) return undefined
  return buildFilterOverrideConfig(names, sanitizedEnv)
}
