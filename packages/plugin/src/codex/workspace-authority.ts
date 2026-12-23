import { readdir, realpath, stat } from 'node:fs/promises'
import { homedir as codexHostHome } from 'node:os'
import { basename, isAbsolute, posix, relative, resolve, win32 } from 'node:path'
import { deriveCodexCwdWorkspaces } from '@ds-harness-remote/client-core'
import { RpcError } from '../safe-error.js'
import { assertAllowedWorkspacePath, isDisallowedWorkspacePath } from '../workspace-path-guard.js'
import {
  extractThread,
  isHistoryReadRecoverable,
  isProjectListFallbackError,
  isRecord,
  sanitizeProjectList,
  sanitizeThreadList,
} from './sanitizers.js'
import { codexHistoryPages, codexThreadPages } from './thread-pages.js'

const CODEX_PAGE_LIMIT = 100
const MAX_PROJECT_PAGES = 32
const CODEX_DIRECTORY_ENTRY_LIMIT = 500
const CODEX_PATH_GUARD_OPTIONS = {
  invalidCode: 'CODEX_PATH_NOT_ALLOWED',
  deniedCode: 'CODEX_PATH_NOT_ALLOWED',
} as const

export interface CodexWorkspaceAuthority {
  projectIds: Set<string>
  roots: string[]
}

export interface CodexDirectoryEntry {
  name: string
  path: string
  hidden: boolean
}

export interface CodexDirectoryListing {
  path: string
  home: string
  crumbs: CodexDirectoryEntry[]
  entries: CodexDirectoryEntry[]
  truncated: boolean
}

export interface KnownCodexThread {
  thread: Record<string, unknown>
  cwd?: string
}

export class CodexWorkspaceAuthorityService {
  /**
   * Workspace authority is intentionally not cached after a request finishes:
   * project roots can change outside this process and must stay fail-closed.
   * Concurrent calls during one catalog/history refresh do share this promise,
   * though, so they do not each page the same project list independently.
   */
  private workspaceAuthorityPromise?: Promise<CodexWorkspaceAuthority>
  /**
   * Authorization checks are intentionally not retained after they settle:
   * workspace roots can change outside this process and every new request must
   * still revalidate them. Calls that overlap one another may share the same
   * bounded thread/read, though, which avoids duplicate first-open checks when
   * a session history and its first prompt arrive together.
   */
  private readonly knownThreadPromises = new Map<string, Promise<KnownCodexThread>>()

  constructor(
    private readonly callUpstream: (method: string, params: unknown, timeoutMs?: number) => Promise<unknown>,
    readonly includeProjectless = false,
  ) {}

  reset(): void {
    this.workspaceAuthorityPromise = undefined
    this.knownThreadPromises.clear()
  }

  readWorkspaceAuthority(
    listedThreads?: Record<string, unknown>[],
  ): Promise<CodexWorkspaceAuthority> {
    const pending = this.workspaceAuthorityPromise
    if (pending !== undefined) return pending
    const current = this.readWorkspaceAuthorityUncached(listedThreads)
    this.workspaceAuthorityPromise = current
    current.then(
      () => { if (this.workspaceAuthorityPromise === current) this.workspaceAuthorityPromise = undefined },
      () => { if (this.workspaceAuthorityPromise === current) this.workspaceAuthorityPromise = undefined },
    )
    return current
  }

  readKnownThread(threadId: string): Promise<KnownCodexThread> {
    const pending = this.knownThreadPromises.get(threadId)
    if (pending !== undefined) return pending
    const current = this.readKnownThreadUncached(threadId)
    this.knownThreadPromises.set(threadId, current)
    void current.finally(() => {
      if (this.knownThreadPromises.get(threadId) === current) this.knownThreadPromises.delete(threadId)
    }).catch(() => undefined)
    return current
  }

  async assertResultThreadAllowed(result: unknown): Promise<void> {
    const thread = extractThread(result)
    if (thread === undefined || typeof thread.id !== 'string') {
      throw new RpcError('CODEX_INVALID_RESPONSE', 'Codex App Server returned an invalid thread.')
    }
    if (!(await this.isKnownThreadAllowed(thread, await this.readWorkspaceAuthority()))) {
      throw new RpcError('CODEX_THREAD_NOT_ALLOWED', 'The Codex thread is not available through this Remote Host.')
    }
  }

  async requireCodexWorkspacePath(path: string): Promise<string> {
    await assertAllowedWorkspacePath(path, CODEX_PATH_GUARD_OPTIONS)
    if (!isAbsolute(path)) {
      throw new RpcError('CODEX_PATH_NOT_ALLOWED', 'The CodeX working directory is not available as a Workspace.')
    }
    let lexicalCandidate: string
    try {
      lexicalCandidate = resolve(path)
    } catch {
      throw new RpcError('CODEX_PATH_NOT_ALLOWED', 'The CodeX working directory is not available as a Workspace.')
    }
    await assertAllowedWorkspacePath(lexicalCandidate, CODEX_PATH_GUARD_OPTIONS)
    let candidate: string
    try {
      candidate = await realpath(lexicalCandidate)
      if (!(await stat(candidate)).isDirectory()) throw new Error('not a directory')
    } catch {
      throw new RpcError('CODEX_PATH_NOT_ALLOWED', 'The CodeX working directory is not available as a Workspace.')
    }
    await assertAllowedWorkspacePath(candidate, CODEX_PATH_GUARD_OPTIONS)
    const paths = await this.listCodexWorkspacePaths()
    for (const root of paths.values()) {
      try {
        if (!containsCodexPath(resolve(root), lexicalCandidate)) continue
        const canonicalRoot = await realpath(root)
        if (containsCodexPath(canonicalRoot, candidate)) return lexicalCandidate
      } catch {
        // A stale project or Thread cwd is not authority for a new Thread.
      }
    }
    throw new RpcError('CODEX_PATH_NOT_ALLOWED', 'The CodeX working directory is not available as a Workspace.')
  }

  async requireNewCodexProjectPath(path: string): Promise<string> {
    if (!isAbsolute(path)) {
      throw new RpcError('CODEX_PATH_NOT_ALLOWED', 'The CodeX project directory must be an existing absolute directory.')
    }
    try {
      const canonical = await realpath(resolve(path))
      if (!(await stat(canonical)).isDirectory()) throw new Error('not a directory')
      await assertAllowedWorkspacePath(path, CODEX_PATH_GUARD_OPTIONS)
      await assertAllowedWorkspacePath(canonical, CODEX_PATH_GUARD_OPTIONS)
      return canonical
    } catch (error) {
      if (error instanceof RpcError) throw error
      throw new RpcError('CODEX_PATH_NOT_ALLOWED', 'The CodeX project directory must be an existing absolute directory.')
    }
  }

  async listCodexDirectory(path: string): Promise<CodexDirectoryListing> {
    const target = await this.resolveCodexDirectory(path)
    const rows = await readdir(target.path, { withFileTypes: true }).catch(() => undefined)
    if (rows === undefined) {
      throw new RpcError('CODEX_PATH_NOT_ALLOWED', 'The CodeX working directory is not available as a Workspace.')
    }
    const entries: CodexDirectoryEntry[] = []
    for (const row of rows) {
      const child = resolve(target.path, row.name)
      let directory = row.isDirectory()
      if (!directory && row.isSymbolicLink()) {
        directory = await stat(child).then(value => value.isDirectory()).catch(() => false)
      }
      if (!directory) continue
      try {
        const canonicalChild = await realpath(child)
        if (!(await stat(canonicalChild)).isDirectory()) continue
        if (!containsCodexPath(target.canonicalRoot, canonicalChild)) continue
        if (await isDisallowedWorkspacePath(child)) continue
        if (canonicalChild !== child && await isDisallowedWorkspacePath(canonicalChild)) continue
      } catch {
        continue
      }
      entries.push({
        name: row.name,
        path: child,
        hidden: process.platform !== 'win32' && row.name.startsWith('.'),
      })
    }
    entries.sort((left, right) => left.name.localeCompare(right.name, undefined, { sensitivity: 'base' }))
    return {
      path: target.path,
      home: target.root,
      crumbs: codexDirectoryCrumbs(target.root, target.path),
      entries: entries.slice(0, CODEX_DIRECTORY_ENTRY_LIMIT),
      truncated: entries.length > CODEX_DIRECTORY_ENTRY_LIMIT,
    }
  }

  private async readWorkspaceAuthorityUncached(
    listedThreads?: Record<string, unknown>[],
  ): Promise<CodexWorkspaceAuthority> {
    const pathCheckCache = new Map<string, Promise<boolean>>()
    const projectIds = new Set<string>()
    const roots: string[] = []
    let cursor: string | null | undefined
    try {
      for (let page = 0; page < MAX_PROJECT_PAGES; page += 1) {
        const result = await filterProjectListByWorkspaceGuard(
          sanitizeProjectList(await this.callUpstream('project/list', {
            limit: CODEX_PAGE_LIMIT,
            ...(cursor === undefined ? {} : { cursor }),
          })),
          pathCheckCache,
        )
        for (const project of result.data) {
          projectIds.add(project.id)
          roots.push(...project.roots.map(root => root.path))
        }
        cursor = typeof result.nextCursor === 'string' && result.nextCursor.length > 0 ? result.nextCursor : undefined
        if (cursor === undefined) break
      }
    } catch (error) {
      if (!isProjectListFallbackError(error)) throw error
    }
    if (roots.length > 0) return { projectIds, roots }

    const threads = listedThreads ?? []
    if (listedThreads === undefined) {
      for await (const page of this.threadPages()) threads.push(...page)
    }
    const derivedPaths = deriveCodexCwdWorkspaces(threads)
      .map(workspace => workspace.path)
      .filter(path => isAbsolute(path))
    const derivedAllowed = await Promise.all(
      derivedPaths.map(path => isAllowedCodexWorkspacePath(path, pathCheckCache)),
    )
    for (let index = 0; index < derivedPaths.length; index += 1) {
      if (derivedAllowed[index] === true) roots.push(derivedPaths[index]!)
    }
    return { projectIds, roots }
  }

  readHistoryThread(threadId: string): Promise<KnownCodexThread> {
    // Never share a pending history-only check with resume, turn or file calls.
    return this.includeProjectless ? this.readKnownThreadUncached(threadId, true) : this.readKnownThread(threadId)
  }

  private async readKnownThreadUncached(threadId: string, historyOnly = false): Promise<KnownCodexThread> {
    const authority = await this.readWorkspaceAuthority()
    let result: unknown
    try {
      result = await this.callUpstream('thread/read', { threadId, includeTurns: false })
    } catch (error) {
      if (!isHistoryReadRecoverable(error)) throw error
      const listed = await this.findKnownThreadInList(threadId, authority, historyOnly)
      if (listed === undefined) {
        throw new RpcError('CODEX_THREAD_NOT_ALLOWED', 'The Codex thread is not available through this Remote Host.')
      }
      return { thread: listed, ...(typeof listed.cwd === 'string' && listed.cwd.length > 0 ? { cwd: listed.cwd } : {}) }
    }
    const thread = extractThread(result)
    if (thread === undefined || thread.id !== threadId || !(await this.isKnownThreadAllowed(thread, authority, historyOnly))) {
      throw new RpcError('CODEX_THREAD_NOT_ALLOWED', 'The Codex thread is not available through this Remote Host.')
    }
    return { thread, ...(typeof thread.cwd === 'string' && thread.cwd.length > 0 ? { cwd: thread.cwd } : {}) }
  }

  private async isKnownThreadAllowed(thread: Record<string, unknown>, authority: CodexWorkspaceAuthority, historyOnly = false) {
    if (isThreadAllowedByWorkspaceAuthority(thread, authority)) return isAllowedCodexThread(thread, authority)
    if (!this.includeProjectless || !isProjectlessThread(thread)) return false
    // Never grant a directory or trust a client-supplied id/cwd. Check the
    // exact pair against the current interactive, unarchived catalog.
    const listed = await this.findKnownThreadInList(thread.id, authority, historyOnly)
    return listed !== undefined && isProjectlessThread(listed) && listed.cwd === thread.cwd
  }

  private threadPages() {
    return codexThreadPages(async params => sanitizeThreadList(await this.callUpstream('thread/list', params)))
  }

  private async findKnownThreadInList(
    threadId: string,
    authority: CodexWorkspaceAuthority,
    historyOnly: boolean,
  ): Promise<Record<string, unknown> | undefined> {
    const pages = this.includeProjectless
      ? codexHistoryPages(async params => sanitizeThreadList(await this.callUpstream('thread/list', params)))
      : this.threadPages()
    for await (const page of pages) {
      const thread = page.find(item => item.id === threadId)
      if (thread !== undefined) {
        if (historyOnly && this.includeProjectless && isHomeHistory(thread)) return thread
        return (await isAllowedCodexThread(thread, authority, undefined, this.includeProjectless)) ? thread : undefined
      }
    }
    return undefined
  }

  private async resolveCodexDirectory(path: string): Promise<{ path: string; root: string; canonicalRoot: string }> {
    await assertAllowedWorkspacePath(path, CODEX_PATH_GUARD_OPTIONS)
    if (!isAbsolute(path)) {
      throw new RpcError('CODEX_PATH_NOT_ALLOWED', 'The CodeX working directory is not available as a Workspace.')
    }
    let lexicalCandidate: string
    try {
      lexicalCandidate = resolve(path)
    } catch {
      throw new RpcError('CODEX_PATH_NOT_ALLOWED', 'The CodeX working directory is not available as a Workspace.')
    }
    await assertAllowedWorkspacePath(lexicalCandidate, CODEX_PATH_GUARD_OPTIONS)
    let canonicalCandidate: string
    try {
      canonicalCandidate = await realpath(lexicalCandidate)
      if (!(await stat(canonicalCandidate)).isDirectory()) throw new Error('not a directory')
    } catch {
      throw new RpcError('CODEX_PATH_NOT_ALLOWED', 'The CodeX working directory is not available as a Workspace.')
    }
    await assertAllowedWorkspacePath(canonicalCandidate, CODEX_PATH_GUARD_OPTIONS)
    const authority = await this.readWorkspaceAuthority()
    for (const root of authority.roots) {
      try {
        const lexicalRoot = resolve(root)
        if (!containsCodexPath(lexicalRoot, lexicalCandidate)) continue
        const canonicalRoot = await realpath(root)
        if (containsCodexPath(canonicalRoot, canonicalCandidate)) {
          return { path: lexicalCandidate, root: lexicalRoot, canonicalRoot }
        }
      } catch {
        // A stale project or Thread cwd is not authority for directory browsing.
      }
    }
    throw new RpcError('CODEX_PATH_NOT_ALLOWED', 'The CodeX working directory is not available as a Workspace.')
  }

  private async listCodexWorkspacePaths(): Promise<Map<string, string>> {
    const paths = new Map<string, string>()
    const authority = await this.readWorkspaceAuthority()
    for (const root of authority.roots) paths.set(normalizeCodexPathForCompare(root), root)
    return paths
  }
}

export interface FilteredCodexProject extends Record<string, unknown> {
  id: string
  roots: Array<{ path: string }>
}

export interface FilteredCodexProjectList extends Record<string, unknown> {
  data: FilteredCodexProject[]
  nextCursor?: string | null
}

function isAllowedCodexWorkspacePath(
  path: string,
  cache?: Map<string, Promise<boolean>>,
): Promise<boolean> {
  if (cache !== undefined) {
    const cached = cache.get(path)
    if (cached !== undefined) return cached
  }
  const pending = isDisallowedWorkspacePath(path).then(disallowed => !disallowed)
  cache?.set(path, pending)
  return pending
}

export async function filterProjectListByWorkspaceGuard(
  result: unknown,
  pathCheckCache?: Map<string, Promise<boolean>>,
): Promise<FilteredCodexProjectList> {
  if (!isRecord(result) || !Array.isArray(result.data)) {
    throw new RpcError('CODEX_INVALID_RESPONSE', 'Codex App Server returned an invalid project list.')
  }
  const cache = pathCheckCache ?? new Map<string, Promise<boolean>>()
  const filtered = await Promise.all(result.data.map(async item => {
    if (!isRecord(item) || typeof item.id !== 'string' || !Array.isArray(item.roots)) {
      return undefined
    }
    const absoluteRoots = item.roots.flatMap(root => {
      const path = isRecord(root) && typeof root.path === 'string' && root.path.length > 0 ? root.path : undefined
      return path === undefined || !isAbsolute(path) ? [] : [{ path }]
    })
    if (absoluteRoots.length === 0) return undefined
    const allowedFlags = await Promise.all(
      absoluteRoots.map(root => isAllowedCodexWorkspacePath(root.path, cache)),
    )
    const allowedRoots = absoluteRoots.filter((_, index) => allowedFlags[index] === true)
    if (allowedRoots.length === 0) return undefined
    return {
      ...item,
      id: item.id,
      roots: allowedRoots,
    } satisfies FilteredCodexProject
  }))
  return {
    ...result,
    data: filtered.filter((project): project is FilteredCodexProject => project !== undefined),
  }
}

function isProjectlessThread(thread: Record<string, unknown>): thread is Record<string, unknown> & { id: string; cwd: string } {
  return typeof thread.id === 'string' && thread.id.length > 0 && thread.projectId == null
    && thread.archived !== true && typeof thread.cwd === 'string' && isAbsolute(thread.cwd)
}

// Older CLI chats may have been started directly in the user home. They
// have a transcript but home must never be usable as a remote workspace.
function isHomeHistory(thread: Record<string, unknown>): boolean {
  return isProjectlessThread(thread) && normalizeCodexPathForCompare(thread.cwd) === normalizeCodexPathForCompare(codexHostHome())
}

async function isAllowedCodexThread(
  thread: Record<string, unknown>,
  authority: CodexWorkspaceAuthority,
  pathCheckCache?: Map<string, Promise<boolean>>,
  includeProjectless = false,
): Promise<boolean> {
  if (!isThreadAllowedByWorkspaceAuthority(thread, authority) && !(includeProjectless && isProjectlessThread(thread))) return false
  const cwd = typeof thread.cwd === 'string' && thread.cwd.length > 0 ? thread.cwd : undefined
  if (cwd !== undefined && !(await isAllowedCodexWorkspacePath(cwd, pathCheckCache))) return false
  return true
}

export async function filterThreadListByWorkspaceAuthority(
  result: unknown,
  authority: CodexWorkspaceAuthority,
  includeProjectless = false,
): Promise<unknown> {
  if (!isRecord(result) || !Array.isArray(result.data)) {
    throw new RpcError('CODEX_INVALID_RESPONSE', 'Codex App Server returned an invalid thread list.')
  }
  const records = result.data.filter((record): record is Record<string, unknown> => isRecord(record))
  const pathCheckCache = new Map<string, Promise<boolean>>()
  const allowedFlags = await Promise.all(
    records.map(record => isAllowedCodexThread(record, authority, pathCheckCache, includeProjectless)),
  )
  return {
    ...result,
    data: records.flatMap((thread, index) => {
      if (allowedFlags[index]) return [thread]
      if (!includeProjectless || !isHomeHistory(thread)) return []
      const { id, name, preview, updatedAt } = thread
      return [{ id, name, preview, updatedAt, historyOnly: true }]
    }),
  }
}

export function isThreadAllowedByWorkspaceAuthority(thread: Record<string, unknown>, authority: CodexWorkspaceAuthority): boolean {
  const projectId = typeof thread.projectId === 'string' ? thread.projectId : undefined
  if (projectId !== undefined && authority.projectIds.has(projectId)) return true
  const cwd = typeof thread.cwd === 'string' ? thread.cwd : undefined
  return cwd !== undefined && authority.roots.some(root => containsCodexPath(root, cwd))
}

function isWindowsAbsolutePath(value: string): boolean {
  const cleaned = value.replace(/\//gu, '\\')
  return /^[A-Za-z]:\\/u.test(cleaned)
    || /^\\\\[?.]\\/u.test(cleaned)
    || /^\\\\[^\\]+\\[^\\]+/u.test(cleaned)
}

function normalizeAbsoluteCodexPath(raw: string): { kind: 'win32' | 'posix'; normalized: string } | undefined {
  if (raw.length === 0 || raw.includes('\0')) return undefined
  if (isWindowsAbsolutePath(raw)) {
    let cleaned = raw.replace(/\//gu, '\\')
    if (/^\\\\[?.]\\UNC\\/iu.test(cleaned)) {
      cleaned = `\\\\${cleaned.slice(8)}`
    } else if (/^\\\\[?.]\\[A-Za-z]:(?:\\|$)/u.test(cleaned)) {
      cleaned = cleaned.slice(4)
    }
    if (!/^[A-Za-z]:\\/u.test(cleaned) && !/^\\\\[^\\]+\\[^\\]+/u.test(cleaned)) {
      return undefined
    }
    let normalized = win32.normalize(cleaned)
    const parsedRoot = win32.parse(normalized).root
    const isRoot = normalized.toLowerCase() === parsedRoot.toLowerCase()
    if (!isRoot) {
      normalized = normalized.replace(/\\+$/u, '')
    }
    return { kind: 'win32', normalized: normalized.toLowerCase() }
  }
  if (!posix.isAbsolute(raw)) return undefined
  let normalized = posix.normalize(raw)
  if (normalized.length > 1) {
    normalized = normalized.replace(/\/+$/u, '') || '/'
  }
  return { kind: 'posix', normalized }
}

export function containsCodexPath(root: string, candidate: string): boolean {
  const normalizedRoot = normalizeAbsoluteCodexPath(root)
  const normalizedCandidate = normalizeAbsoluteCodexPath(candidate)
  if (normalizedRoot === undefined || normalizedCandidate === undefined || normalizedRoot.kind !== normalizedCandidate.kind) {
    return false
  }
  if (normalizedRoot.kind === 'win32') {
    const rel = win32.relative(normalizedRoot.normalized, normalizedCandidate.normalized)
    return rel === '' || (rel !== '..' && !rel.startsWith('..\\') && !win32.isAbsolute(rel))
  }
  const rel = posix.relative(normalizedRoot.normalized, normalizedCandidate.normalized)
  return rel === '' || (rel !== '..' && !rel.startsWith('../') && !posix.isAbsolute(rel))
}

export function normalizeCodexPathForCompare(path: string): string {
  const normalized = normalizeAbsoluteCodexPath(path)
  if (normalized !== undefined) return normalized.normalized
  return path.replace(/[\\/]+$/u, '') || path
}

export function codexDirectoryCrumbs(root: string, path: string): CodexDirectoryEntry[] {
  const crumbs: CodexDirectoryEntry[] = [{ name: basename(root) || root, path: root, hidden: false }]
  const remainder = relative(root, path)
  if (remainder === '') return crumbs
  let current = root
  for (const segment of remainder.split(/[\\/]+/u).filter(Boolean)) {
    current = resolve(current, segment)
    crumbs.push({ name: segment, path: current, hidden: false })
  }
  return crumbs
}
