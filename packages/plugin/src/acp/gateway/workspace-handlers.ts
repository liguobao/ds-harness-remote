import { readdir, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, isAbsolute, join, resolve } from 'node:path'
import { RpcError } from '../../safe-error.js'
import { assertAllowedWorkspacePath } from '../../workspace-path-guard.js'
import {
  discoverAntigravitySessions,
  discoverAntigravityWorkspaces,
} from '../adapters/antigravity/transcript-loader.js'
import type { AcpPeerBridge } from '../peer-bridge.js'
import { buildCrumbs, parsePublicSessionId, raceCatalogWithAbort } from './helpers.js'
import {
  ACP_DIRECTORY_ENTRY_LIMIT,
  type AcpDirectoryEntry,
  type AcpDirectoryListing,
  type GatewayCallContext,
  type GatewayHostContext,
} from './types.js'

const DEFAULT_WORKSPACE_CANDIDATES = [
  '/var/lib/dsh/workspace/ds-harness-remote',
  '/srv/dsh-workspace',
  '/var/lib/dsh/local',
] as const

export async function requireExistingDirectory(path: string): Promise<string> {
  if (!isAbsolute(path)) {
    throw new RpcError('CURSOR_PATH_NOT_ALLOWED', 'The Cursor working directory must be an absolute path.')
  }
  try {
    const canonical = await realpath(path)
    const info = await stat(canonical)
    if (!info.isDirectory()) {
      throw new RpcError('CURSOR_PATH_NOT_ALLOWED', 'The Cursor working directory must be an existing directory.')
    }
    return canonical
  } catch (error) {
    if (error instanceof RpcError) throw error
    throw new RpcError('CURSOR_PATH_NOT_ALLOWED', 'The Cursor working directory must be an existing directory.')
  }
}

export async function hasHomeWorkspace(
  host: GatewayHostContext,
  backend: string,
  canonical: string,
): Promise<boolean> {
  // Workspace IDs encode client-supplied paths. Only the Host's own catalog
  // can establish membership, even when the workspace has no sessions yet.
  const { workspaces, deletedPaths } = await host.workspaceStore.listWorkspaces(backend)
  if (deletedPaths.has(canonical)) return false
  if (workspaces.some(item => item.path === canonical || item.path === homedir())) return true
  if (host.isNativeCatalogBackend(backend)) {
    return (await host.refreshCatalogSessionsCoalesced(backend)).some(item => item.cwd === canonical)
  }
  return backend === 'antigravity' && (await discoverAntigravityWorkspaces()).includes(canonical)
}

export async function requireAllowedWorkspaceDirectory(
  host: GatewayHostContext,
  path: string,
  sessionBackend?: string,
): Promise<string> {
  const canonical = await host.requireExistingDirectory(path)
  const allowExistingUserHome = sessionBackend !== undefined && path === canonical
    && canonical === await realpath(homedir()).catch(() => undefined)
    && await hasHomeWorkspace(host, sessionBackend, canonical)
  const options = {
    invalidCode: 'CURSOR_PATH_NOT_ALLOWED',
    deniedCode: 'CURSOR_PATH_NOT_ALLOWED',
    ...(allowExistingUserHome ? { existingUserHome: canonical } : {}),
  }
  await assertAllowedWorkspacePath(path, options)
  if (canonical !== path) await assertAllowedWorkspacePath(canonical, options)
  return canonical
}

export async function resolvePersistedOrAllowedWorkspacePath(
  host: GatewayHostContext,
  rawPath: string,
  persistedPaths: ReadonlySet<string>,
  assertCurrent: () => void,
  useRealpathOnly = false,
): Promise<string> {
  const resolved = useRealpathOnly
    ? await realpath(rawPath).catch(() => undefined)
    : await host.requireExistingDirectory(rawPath).catch(() => undefined)
  assertCurrent()
  if (resolved !== undefined && persistedPaths.has(resolved)) return resolved
  if (persistedPaths.has(rawPath)) return rawPath
  const allowed = await host.requireAllowedWorkspaceDirectory(rawPath)
  assertCurrent()
  return allowed
}

export async function listDirectory(host: GatewayHostContext, path: string): Promise<AcpDirectoryListing> {
  const home = homedir()
  const trimmed = path.trim()
  const target = trimmed === '~' || trimmed === ''
    ? home
    : path.startsWith('~/')
      ? join(home, path.slice(2))
      : path
  const canonical = await host.requireExistingDirectory(isAbsolute(target) ? target : resolve(target))
  const names = await readdir(canonical)
  const entries: AcpDirectoryEntry[] = []
  let truncated = false
  for (const name of names.sort((a, b) => a.localeCompare(b))) {
    if (entries.length >= ACP_DIRECTORY_ENTRY_LIMIT) {
      truncated = true
      break
    }
    const child = join(canonical, name)
    try {
      const info = await stat(child)
      if (!info.isDirectory()) continue
      entries.push({ name, path: child, hidden: name.startsWith('.') })
    } catch {
      // Skip unreadable entries.
    }
  }
  return {
    path: canonical,
    home,
    crumbs: buildCrumbs(canonical, home),
    entries,
    truncated,
  }
}

export async function resolveSessionWorkspaceForHost(
  host: GatewayHostContext,
  publicId: string,
  signal?: AbortSignal,
): Promise<string | undefined> {
  if (host.closed || signal?.aborted) return undefined
  const parsed = parsePublicSessionId(publicId)
  if (!parsed) return undefined
  const session = host.sessionCwds.get(parsed.nativeId)
  if (session !== undefined) {
    return session.backend === parsed.backend ? session.cwd : undefined
  }
  if (!host.isNativeCatalogBackend(parsed.backend)) return undefined
  const boundBackend = host.sessionBackends.get(parsed.nativeId)
  if (boundBackend !== undefined && boundBackend !== parsed.backend) return undefined
  try {
    const cwd = await raceCatalogWithAbort(host.catalogSessionCwd(parsed.backend, parsed.nativeId), signal)
    if (host.closed || signal?.aborted) return undefined
    return cwd
  } catch {
    return undefined
  }
}

export async function resolveAuthorizedSessionCwd(
  host: GatewayHostContext,
  connectionId: string,
  peer: AcpPeerBridge | undefined,
  backend: string,
  sessionId: string,
  signal?: AbortSignal,
): Promise<string> {
  signal?.throwIfAborted()
  if (host.closed || peer === undefined || host.peers.get(connectionId) !== peer) {
    throw new RpcError('ACP_WORKSPACE_UNAVAILABLE', 'The ACP session has no trusted workspace.')
  }
  const boundBackend = host.sessionBackends.get(sessionId)
  if (boundBackend !== undefined && boundBackend !== backend) {
    throw new RpcError('ACP_WORKSPACE_UNAVAILABLE', 'The ACP session has no trusted workspace.')
  }
  const existingOwner = host.sessionOwners.get(sessionId)
  if (existingOwner !== undefined && existingOwner !== connectionId) {
    throw new RpcError('CURSOR_SESSION_OWNED', 'Another Remote connection owns this session.')
  }
  const known = host.sessionCwds.get(sessionId)
  if (known !== undefined) {
    if (known.backend !== backend) {
      throw new RpcError('ACP_WORKSPACE_UNAVAILABLE', 'The ACP session has no trusted workspace.')
    }
    host.requireAcp(backend)
    host.requireSessionOwner(connectionId, sessionId)
    return known.cwd
  }
  if (!host.isNativeCatalogBackend(backend)) {
    throw new RpcError('ACP_WORKSPACE_UNAVAILABLE', 'The ACP session has no trusted workspace.')
  }
  const cwd = await raceCatalogWithAbort(host.catalogSessionCwd(backend, sessionId), signal)
  signal?.throwIfAborted()
  if (host.closed || host.peers.get(connectionId) !== peer) {
    throw new RpcError('ACP_WORKSPACE_UNAVAILABLE', 'The ACP session has no trusted workspace.')
  }
  host.requireAcp(backend)
  host.requireSessionOwner(connectionId, sessionId)
  return cwd
}

export async function handleWorkspaceCreate(host: GatewayHostContext, ctx: GatewayCallContext): Promise<unknown> {
  const backend = String(ctx.call.params.backend)
  host.requireAcp(backend)
  const canonical = await host.requireAllowedWorkspaceDirectory(String(ctx.call.params.path))
  ctx.assertCurrent()
  const title = typeof ctx.call.params.title === 'string' ? ctx.call.params.title : undefined
  const entry = await host.workspaceStore.upsertWorkspace(backend, canonical, title)
  return { path: entry.path, title: entry.title ?? (basename(entry.path) || 'workspace'), updatedAt: entry.updatedAt }
}

export async function handleWorkspaceRename(host: GatewayHostContext, ctx: GatewayCallContext): Promise<unknown> {
  const backend = String(ctx.call.params.backend)
  host.requireAcp(backend)
  const rawPath = String(ctx.call.params.path)
  const { workspaces: persisted } = await host.workspaceStore.listWorkspaces(backend)
  ctx.assertCurrent()
  const persistedPaths = new Set(persisted.map(item => item.path))
  const targetPath = await resolvePersistedOrAllowedWorkspacePath(host, rawPath, persistedPaths, ctx.assertCurrent, false)
  const entry = await host.workspaceStore.renameWorkspace(backend, targetPath, String(ctx.call.params.title))
  return { path: entry.path, title: entry.title ?? (basename(entry.path) || 'workspace'), updatedAt: entry.updatedAt }
}

export async function handleWorkspaceDelete(host: GatewayHostContext, ctx: GatewayCallContext): Promise<unknown> {
  const backend = String(ctx.call.params.backend)
  host.requireAcp(backend)
  const rawPath = String(ctx.call.params.path)
  const canonical = await realpath(rawPath).catch(() => rawPath)
  ctx.assertCurrent()
  await host.workspaceStore.deleteWorkspace(backend, canonical)
  if (canonical !== rawPath) await host.workspaceStore.deleteWorkspace(backend, rawPath)
  return { deleted: true, path: canonical }
}

export async function handleWorkspaceReorder(host: GatewayHostContext, ctx: GatewayCallContext): Promise<unknown> {
  const backend = String(ctx.call.params.backend)
  host.requireAcp(backend)
  const rawPaths = Array.isArray(ctx.call.params.paths)
    ? ctx.call.params.paths.filter((p): p is string => typeof p === 'string')
    : []
  const { workspaces: persisted } = await host.workspaceStore.listWorkspaces(backend)
  ctx.assertCurrent()
  const persistedPaths = new Set(persisted.map(item => item.path))
  const canonicalPaths: string[] = []
  for (const rawPath of rawPaths) {
    const resolved = await resolvePersistedOrAllowedWorkspacePath(host, rawPath, persistedPaths, ctx.assertCurrent, true)
    canonicalPaths.push(resolved)
  }
  const paths = await host.workspaceStore.reorderWorkspaces(backend, canonicalPaths)
  return { paths }
}

export function handleDirectoryList(host: GatewayHostContext, ctx: GatewayCallContext): Promise<AcpDirectoryListing> {
  return listDirectory(host, String(ctx.call.params.path))
}

async function collectDefaultWorkspaceCandidates(
  host: GatewayHostContext,
  deletedPaths: ReadonlySet<string>,
  assertCurrent: () => void,
): Promise<Set<string>> {
  const candidates = new Set<string>()
  for (const candidate of DEFAULT_WORKSPACE_CANDIDATES) {
    const canonical = await host.requireAllowedWorkspaceDirectory(candidate).catch(() => undefined)
    assertCurrent()
    if (canonical && !deletedPaths.has(canonical)) candidates.add(canonical)
  }
  return candidates
}

async function mergeCursorWorkspacePaths(
  host: GatewayHostContext,
  merged: Map<string, { path: string; title: string; sessionCount?: number }>,
  deletedPaths: ReadonlySet<string>,
  assertCurrent: () => void,
): Promise<void> {
  const paths = await host.requireAcp('cursor').listWorkspaces?.() ?? []
  assertCurrent()
  for (const path of paths) {
    const canonical = await host.requireAllowedWorkspaceDirectory(path).catch(() => undefined)
    assertCurrent()
    if (canonical && !deletedPaths.has(canonical) && !merged.has(canonical)) {
      merged.set(canonical, { path: canonical, title: basename(canonical) || 'workspace' })
    }
  }
}

function mergeCatalogSessionWorkspaces(
  sessions: ReadonlyArray<{ cwd: string; updatedAt?: string }>,
  merged: Map<string, { path: string; title: string; sessionCount?: number }>,
  activity: Map<string, number>,
  deletedPaths: ReadonlySet<string>,
): void {
  for (const item of sessions) {
    if (deletedPaths.has(item.cwd)) continue
    const updatedAt = Date.parse(item.updatedAt ?? '') || 0
    if (updatedAt > (activity.get(item.cwd) ?? 0)) activity.set(item.cwd, updatedAt)
    if (!merged.has(item.cwd)) {
      merged.set(item.cwd, { path: item.cwd, title: basename(item.cwd) || 'workspace' })
    }
  }
}

const DEFAULT_FALLBACK_BACKENDS = new Set(['opencode', 'cursor', 'antigravity'])

async function listNativeCatalogWorkspaces(
  host: GatewayHostContext,
  requestedBackend: string,
  merged: Map<string, { path: string; title: string; sessionCount?: number }>,
  activity: Map<string, number>,
  deletedPaths: ReadonlySet<string>,
  manualOrder: boolean,
  assertCurrent: () => void,
): Promise<Array<{ path: string; title: string; sessionCount?: number }>> {
  const sessions = await host.refreshCatalogSessionsCoalesced(requestedBackend)
  if (requestedBackend === 'cursor') {
    await mergeCursorWorkspacePaths(host, merged, deletedPaths, assertCurrent)
  }
  mergeCatalogSessionWorkspaces(sessions, merged, activity, deletedPaths)
  if (merged.size === 0 && deletedPaths.size === 0 && DEFAULT_FALLBACK_BACKENDS.has(requestedBackend)) {
    const defaults = await collectDefaultWorkspaceCandidates(host, deletedPaths, assertCurrent)
    return [...defaults].map(path => ({ path, title: basename(path) || 'workspace' }))
  }
  const items = [...merged.values()]
  return manualOrder ? items : items.sort((a, b) => (activity.get(b.path) ?? 0) - (activity.get(a.path) ?? 0))
}

async function listLegacyWorkspaces(
  host: GatewayHostContext,
  requestedBackend: string,
  merged: Map<string, { path: string; title: string; sessionCount?: number }>,
  activity: Map<string, number>,
  deletedPaths: ReadonlySet<string>,
  manualOrder: boolean,
  assertCurrent: () => void,
): Promise<Array<{ path: string; title: string; sessionCount?: number }>> {
  const candidates = merged.size === 0 && deletedPaths.size === 0
    ? await collectDefaultWorkspaceCandidates(host, deletedPaths, assertCurrent)
    : new Set<string>()
  if (requestedBackend === 'antigravity') {
    const agyDirs = await discoverAntigravityWorkspaces().catch(() => [])
    for (const d of agyDirs) {
      if (!deletedPaths.has(d)) candidates.add(d)
    }
  }
  for (const candidate of candidates) {
    if (!deletedPaths.has(candidate) && !merged.has(candidate)) {
      merged.set(candidate, { path: candidate, title: basename(candidate) || 'workspace' })
    }
  }
  const results = await Promise.all([...merged.values()].map(async entry => {
    let sessionCount = entry.sessionCount ?? 0
    if (requestedBackend === 'antigravity') {
      const sessions = await discoverAntigravitySessions(entry.path, 100).catch(() => [])
      sessionCount = sessions.length
      const latest = sessions[0]?.updatedAt
      if (latest !== undefined && latest > (activity.get(entry.path) ?? 0)) activity.set(entry.path, latest)
    }
    return {
      path: entry.path,
      title: entry.title,
      ...(sessionCount > 0 ? { sessionCount } : {}),
    }
  }))
  return manualOrder ? results : results.sort((a, b) => (activity.get(b.path) ?? 0) - (activity.get(a.path) ?? 0))
}

export async function handleWorkspaceList(host: GatewayHostContext, ctx: GatewayCallContext): Promise<unknown> {
  const requestedBackend = typeof ctx.call.params.backend === 'string' ? ctx.call.params.backend : host.defaultBackend()
  const { workspaces: persisted, deletedPaths, manualOrder } = await host.workspaceStore.listWorkspaces(requestedBackend)
  ctx.assertCurrent()
  // Keep activity local to the Host. Older clients consume the same rows.
  const activity = new Map<string, number>()
  const merged = new Map<string, { path: string; title: string; sessionCount?: number }>()
  for (const item of persisted) {
    const canonical = await host.requireExistingDirectory(item.path).catch(() => undefined)
    ctx.assertCurrent()
    if (!canonical || deletedPaths.has(canonical)) continue
    activity.set(canonical, Date.parse(item.updatedAt) || 0)
    merged.set(canonical, { path: canonical, title: item.title ?? (basename(canonical) || 'workspace') })
  }
  if (host.isNativeCatalogBackend(requestedBackend)) {
    return listNativeCatalogWorkspaces(host, requestedBackend, merged, activity, deletedPaths, manualOrder, ctx.assertCurrent)
  }
  return listLegacyWorkspaces(host, requestedBackend, merged, activity, deletedPaths, manualOrder, ctx.assertCurrent)
}
