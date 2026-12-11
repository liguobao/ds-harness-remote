import { realpath } from 'node:fs/promises'
import { homedir as osHomedir } from 'node:os'
import { posix, win32 } from 'node:path'
import { RpcError } from './safe-error.js'

export type WorkspacePathViolationKind = 'invalid' | 'disallowed'
export type WorkspacePathViolationReason = 'syntax' | 'root' | 'home' | 'dsh-home' | 'system'

export interface WorkspacePathCheckResult {
  allowed: boolean
  kind?: WorkspacePathViolationKind
  reason?: WorkspacePathViolationReason
}

export interface WorkspacePathGuardOptions {
  platform?: NodeJS.Platform
  homedir?: () => string
  env?: NodeJS.ProcessEnv
  resolveRealpath?: (path: string) => Promise<string>
}

export interface AssertWorkspacePathOptions extends WorkspacePathGuardOptions {
  invalidCode?: string
  deniedCode?: string
  invalidMessage?: string
  deniedMessage?: string
}

export const INVALID_WORKSPACE_PATH_MESSAGE = 'Workspace path must be an absolute, non-root directory path.'
export const DENIED_WORKSPACE_PATH_MESSAGE = 'Workspace path cannot be the user home directory, DSH_HOME, or a system directory.'

interface NormalizedPath {
  normalized: string
  key: string
  isRoot: boolean
}

function toComparisonKey(normalized: string, targetPlatform: NodeJS.Platform): string {
  return targetPlatform === 'win32' || targetPlatform === 'darwin'
    ? normalized.toLowerCase()
    : normalized
}

function normalizeCandidate(raw: unknown, targetPlatform: NodeJS.Platform): NormalizedPath | undefined {
  if (typeof raw !== 'string' || raw.trim() === '' || raw.includes('\0')) return undefined
  const isWin = targetPlatform === 'win32'
  if (!isWin) {
    if (!posix.isAbsolute(raw)) return undefined
    let normalized = posix.normalize(raw)
    if (normalized.length > 1) {
      normalized = normalized.replace(/\/+$/u, '') || '/'
    }
    const isRoot = normalized === '/'
    return {
      normalized,
      key: toComparisonKey(normalized, targetPlatform),
      isRoot,
    }
  }

  let cleaned = raw.replace(/\//gu, '\\')
  if (/^\\\\[?.]\\UNC\\/iu.test(cleaned)) {
    cleaned = `\\\\${cleaned.slice(8)}`
  } else if (/^\\\\[?.]\\[A-Za-z]:(?:\\|$)/u.test(cleaned)) {
    cleaned = cleaned.slice(4)
  } else if (/^\\\\[?.]\\/u.test(cleaned)) {
    // Reject Windows NT device namespaces (\\?\GLOBALROOT\..., \\?\Volume{...}, \\.\PhysicalDrive0, etc.).
    return undefined
  }

  if (/^\\+$/u.test(cleaned)) {
    return { normalized: '\\', key: '\\', isRoot: true }
  }

  const isDriveQualified = /^[A-Za-z]:\\/u.test(cleaned)
  const isUnc = /^\\\\[^\\]+\\[^\\]+/u.test(cleaned)
  if (!isDriveQualified && !isUnc) return undefined

  // Reject local loopback / admin share UNC bypasses (e.g. \\localhost\C$\..., \\127.0.0.1\ADMIN$\...).
  if (isUnc) {
    const uncMatch = /^\\\\([^\\]+)\\([^\\]+)/u.exec(cleaned)
    if (uncMatch !== null) {
      const host = uncMatch[1]!.toLowerCase()
      const share = uncMatch[2]!.toLowerCase()
      const isLocalHost = host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '.'
      const isAdminShare = /^[a-z]\$$/u.test(share) || share === 'admin$' || share === 'ipc$'
      if (isLocalHost || isAdminShare) return undefined
    }
  }

  let normalized = win32.normalize(cleaned)
  const parsedRoot = win32.parse(normalized).root
  const isRoot = normalized === parsedRoot
    || (parsedRoot.length > 0 && normalized.replace(/\\+$/u, '').toLowerCase() === parsedRoot.replace(/\\+$/u, '').toLowerCase())
  if (!isRoot) {
    normalized = normalized.replace(/\\+$/u, '')
  }
  // Strip Win32 trailing dots/spaces per path segment in the comparison key so ".dsh." matches ".dsh".
  const comparisonNormalized = isRoot
    ? normalized
    : parsedRoot + normalized.slice(parsedRoot.length).split('\\').map(seg => seg.replace(/[. ]+$/u, '')).join('\\')
  return {
    normalized,
    key: toComparisonKey(comparisonNormalized, targetPlatform),
    isRoot,
  }
}

function readEnv(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const direct = env[name]
  if (typeof direct === 'string' && direct.length > 0) return direct
  const lower = name.toLowerCase()
  for (const [key, value] of Object.entries(env)) {
    if (key.toLowerCase() === lower && typeof value === 'string' && value.length > 0) {
      return value
    }
  }
  return undefined
}

function combineHomeDrivePath(env: NodeJS.ProcessEnv): string | undefined {
  const drive = readEnv(env, 'HOMEDRIVE')?.trim()
  const homePath = readEnv(env, 'HOMEPATH')
  if (!drive || !/^[A-Za-z]:$/u.test(drive) || !homePath || homePath.trim() === '') return undefined
  return homePath.startsWith('\\') || homePath.startsWith('/')
    ? `${drive}${homePath}`
    : `${drive}\\${homePath}`
}

async function resolveNearestRealpath(
  normalizedPath: string,
  targetPlatform: NodeJS.Platform,
  realpathFn: ((path: string) => Promise<string>) | undefined,
): Promise<NormalizedPath | undefined> {
  if (realpathFn === undefined) return undefined
  const pathApi = targetPlatform === 'win32' ? win32 : posix
  const suffix: string[] = []
  let current = normalizedPath
  while (true) {
    try {
      const resolved = await realpathFn(current)
      const combined = suffix.length === 0 ? resolved : pathApi.join(resolved, ...suffix)
      return normalizeCandidate(combined, targetPlatform)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code
      if (code !== undefined && code !== 'ENOENT' && code !== 'ENOTDIR') return undefined
      const parent = pathApi.dirname(current)
      if (parent === current) return undefined
      suffix.unshift(pathApi.basename(current))
      current = parent
    }
  }
}

function matchesSubtree(candidateKey: string, rootKey: string, sep: string): boolean {
  return candidateKey === rootKey || candidateKey.startsWith(`${rootKey}${sep}`)
}

async function addExactNormalized(
  target: Set<string>,
  rawPath: string | undefined,
  targetPlatform: NodeJS.Platform,
): Promise<void> {
  const parsed = normalizeCandidate(rawPath, targetPlatform)
  if (parsed === undefined || parsed.isRoot) return
  target.add(parsed.key)
}

async function addWithOptionalRealpath(
  target: Set<string>,
  rawPath: string | undefined,
  targetPlatform: NodeJS.Platform,
  realpathFn: ((path: string) => Promise<string>) | undefined,
): Promise<void> {
  const parsed = normalizeCandidate(rawPath, targetPlatform)
  if (parsed === undefined || parsed.isRoot) return
  target.add(parsed.key)
  const resolvedParsed = await resolveNearestRealpath(parsed.normalized, targetPlatform, realpathFn)
  if (resolvedParsed !== undefined && !resolvedParsed.isRoot) {
    target.add(resolvedParsed.key)
  }
}

interface CachedGuardRoots {
  cacheKey: string
  expiresAt: number
  homeExact: Set<string>
  dshHomeSubtree: Set<string>
  systemSubtree: Set<string>
  systemExact: Set<string>
}

const DEFAULT_GUARD_CACHE_TTL_MS = 30_000
let defaultGuardRootsCache: CachedGuardRoots | undefined

function computeDefaultGuardCacheKey(targetPlatform: NodeJS.Platform, env: NodeJS.ProcessEnv, osHome: string | undefined): string {
  return [
    targetPlatform,
    osHome ?? '',
    readEnv(env, 'HOME') ?? '',
    readEnv(env, 'DSH_HOME') ?? '',
    ...(targetPlatform === 'win32'
      ? [
          readEnv(env, 'USERPROFILE') ?? '',
          readEnv(env, 'HOMEDRIVE') ?? '',
          readEnv(env, 'HOMEPATH') ?? '',
          readEnv(env, 'SystemDrive') ?? '',
          readEnv(env, 'SystemRoot') ?? '',
          readEnv(env, 'WINDIR') ?? '',
          readEnv(env, 'ProgramFiles') ?? '',
          readEnv(env, 'ProgramW6432') ?? '',
          readEnv(env, 'ProgramFiles(x86)') ?? '',
          readEnv(env, 'ProgramData') ?? '',
          readEnv(env, 'APPDATA') ?? '',
          readEnv(env, 'LOCALAPPDATA') ?? '',
        ]
      : []),
  ].join('\0')
}

async function addManyWithOptionalRealpath(
  target: Set<string>,
  rawPaths: ReadonlyArray<string | undefined>,
  targetPlatform: NodeJS.Platform,
  realpathFn: ((path: string) => Promise<string>) | undefined,
): Promise<void> {
  const uniqueNormalized = new Map<string, NormalizedPath>()
  for (const rawPath of rawPaths) {
    const parsed = normalizeCandidate(rawPath, targetPlatform)
    if (parsed === undefined || parsed.isRoot) continue
    target.add(parsed.key)
    if (!uniqueNormalized.has(parsed.key)) uniqueNormalized.set(parsed.key, parsed)
  }
  if (realpathFn === undefined || uniqueNormalized.size === 0) return
  const resolvedList = await Promise.all(
    [...uniqueNormalized.values()].map(parsed => resolveNearestRealpath(parsed.normalized, targetPlatform, realpathFn)),
  )
  for (const resolved of resolvedList) {
    if (resolved !== undefined && !resolved.isRoot) target.add(resolved.key)
  }
}

export async function inspectWorkspacePath(
  path: unknown,
  options?: WorkspacePathGuardOptions,
): Promise<WorkspacePathCheckResult> {
  const targetPlatform = options?.platform ?? process.platform
  const isWin = targetPlatform === 'win32'
  const pathApi = isWin ? win32 : posix
  const env = options?.env ?? process.env
  const readHomedir = options?.homedir ?? osHomedir
  const realpathFn = options?.resolveRealpath ?? (isWin === (process.platform === 'win32') ? realpath : undefined)

  const lexical = normalizeCandidate(path, targetPlatform)
  if (lexical === undefined) {
    return { allowed: false, kind: 'invalid', reason: 'syntax' }
  }
  if (lexical.isRoot) {
    return { allowed: false, kind: 'invalid', reason: 'root' }
  }

  let osHome: string | undefined
  try {
    osHome = readHomedir()
  } catch {
    osHome = undefined
  }

  const canUseDefaultCache = options?.env === undefined
    && options?.homedir === undefined
    && options?.resolveRealpath === undefined
  const cacheKey = canUseDefaultCache ? computeDefaultGuardCacheKey(targetPlatform, env, osHome) : ''
  const nowMs = canUseDefaultCache ? Date.now() : 0

  let homeExact: Set<string>
  let dshHomeSubtree: Set<string>
  let systemSubtree: Set<string>
  let systemExact: Set<string>

  if (canUseDefaultCache
    && defaultGuardRootsCache !== undefined
    && defaultGuardRootsCache.cacheKey === cacheKey
    && nowMs < defaultGuardRootsCache.expiresAt) {
    ({ homeExact, dshHomeSubtree, systemSubtree, systemExact } = defaultGuardRootsCache)
  } else {
    const rawHomes = [
      osHome,
      readEnv(env, 'HOME'),
      ...(isWin ? [readEnv(env, 'USERPROFILE'), combineHomeDrivePath(env)] : []),
    ].filter((value): value is string => typeof value === 'string' && value.trim().length > 0)

    homeExact = new Set<string>()
    dshHomeSubtree = new Set<string>()
    systemSubtree = new Set<string>()
    systemExact = new Set<string>()

    const dshHomeCandidates: Array<string | undefined> = [readEnv(env, 'DSH_HOME')]
    for (const home of rawHomes) {
      const parsedHome = normalizeCandidate(home, targetPlatform)
      if (parsedHome === undefined || parsedHome.isRoot) continue
      dshHomeCandidates.push(pathApi.join(parsedHome.normalized, '.dsh'))
    }

    if (!isWin) {
      await Promise.all([
        addManyWithOptionalRealpath(homeExact, [...rawHomes, '/home', '/Users'], targetPlatform, realpathFn),
        addManyWithOptionalRealpath(dshHomeSubtree, dshHomeCandidates, targetPlatform, realpathFn),
      ])
      for (const dir of [
        '/etc', '/private/etc', '/bin', '/sbin', '/usr', '/lib', '/lib64',
        '/boot', '/dev', '/proc', '/sys', '/run', '/System', '/Library',
      ]) {
        await addExactNormalized(systemSubtree, dir, targetPlatform)
      }
      for (const dir of [
        '/var', '/private', '/private/var', '/opt', '/srv', '/root',
        '/Volumes', '/mnt', '/media', '/Applications',
      ]) {
        await addExactNormalized(systemExact, dir, targetPlatform)
      }
    } else {
      const rawSystemDrive = readEnv(env, 'SystemDrive')?.trim()
      const systemDrive = rawSystemDrive && /^[A-Za-z]:$/u.test(rawSystemDrive) ? rawSystemDrive : 'C:'
      const winSystemSubtrees = [
        `${systemDrive}\\Windows`,
        readEnv(env, 'SystemRoot'),
        readEnv(env, 'WINDIR'),
        `${systemDrive}\\Program Files`,
        readEnv(env, 'ProgramFiles'),
        readEnv(env, 'ProgramW6432'),
        `${systemDrive}\\Program Files (x86)`,
        readEnv(env, 'ProgramFiles(x86)'),
        `${systemDrive}\\ProgramData`,
        readEnv(env, 'ProgramData'),
      ]
      const winSystemExact: Array<string | undefined> = [readEnv(env, 'APPDATA'), readEnv(env, 'LOCALAPPDATA')]
      for (const home of rawHomes) {
        const parsedHome = normalizeCandidate(home, targetPlatform)
        if (parsedHome === undefined || parsedHome.isRoot) continue
        winSystemExact.push(
          win32.join(parsedHome.normalized, 'AppData', 'Roaming'),
          win32.join(parsedHome.normalized, 'AppData', 'Local'),
        )
      }
      await Promise.all([
        addManyWithOptionalRealpath(homeExact, [...rawHomes, `${systemDrive}\\Users`], targetPlatform, realpathFn),
        addManyWithOptionalRealpath(dshHomeSubtree, dshHomeCandidates, targetPlatform, realpathFn),
        addManyWithOptionalRealpath(systemSubtree, winSystemSubtrees, targetPlatform, realpathFn),
        addManyWithOptionalRealpath(systemExact, winSystemExact, targetPlatform, realpathFn),
      ])
    }

    if (canUseDefaultCache) {
      defaultGuardRootsCache = {
        cacheKey,
        expiresAt: nowMs + DEFAULT_GUARD_CACHE_TTL_MS,
        homeExact,
        dshHomeSubtree,
        systemSubtree,
        systemExact,
      }
    }
  }

  const resolved = await resolveNearestRealpath(lexical.normalized, targetPlatform, realpathFn)
  const candidates = resolved !== undefined && resolved.key !== lexical.key
    ? [lexical, resolved]
    : [lexical]

  const sep = pathApi.sep
  for (const candidate of candidates) {
    if (candidate.isRoot) {
      return { allowed: false, kind: 'invalid', reason: 'root' }
    }
    if (homeExact.has(candidate.key)) {
      return { allowed: false, kind: 'disallowed', reason: 'home' }
    }
    for (const dshRoot of dshHomeSubtree) {
      if (matchesSubtree(candidate.key, dshRoot, sep)) {
        return { allowed: false, kind: 'disallowed', reason: 'dsh-home' }
      }
    }
    if (systemExact.has(candidate.key)) {
      return { allowed: false, kind: 'disallowed', reason: 'system' }
    }
    for (const sysRoot of systemSubtree) {
      if (matchesSubtree(candidate.key, sysRoot, sep)) {
        return { allowed: false, kind: 'disallowed', reason: 'system' }
      }
    }
  }

  return { allowed: true }
}

export async function isDisallowedWorkspacePath(
  path: unknown,
  options?: WorkspacePathGuardOptions,
): Promise<boolean> {
  return !(await inspectWorkspacePath(path, options)).allowed
}

export async function assertAllowedWorkspacePath(
  path: unknown,
  options?: AssertWorkspacePathOptions,
): Promise<string> {
  const result = await inspectWorkspacePath(path, options)
  if (!result.allowed) {
    if (result.kind === 'invalid') {
      throw new RpcError(
        options?.invalidCode ?? 'INVALID_MESSAGE',
        options?.invalidMessage ?? INVALID_WORKSPACE_PATH_MESSAGE,
      )
    }
    throw new RpcError(
      options?.deniedCode ?? 'WORKSPACE_PATH_DENIED',
      options?.deniedMessage ?? DENIED_WORKSPACE_PATH_MESSAGE,
    )
  }
  return path as string
}
