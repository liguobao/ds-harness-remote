import { tmpFileRoot } from './tmp-file-root.js'
import { realpath, lstat, readdir, open, stat, watch } from 'node:fs/promises'
import { isAbsolute, join, parse, relative, resolve, sep } from 'node:path'
import { RpcError } from './safe-error.js'
import { inspectWorkspacePath } from './workspace-path-guard.js'
import type { TypertRpcResult } from './typert-gateway-contract.js'
import { RemoteTerminalController, RemoteTerminalState } from './remote-terminal-controller.js'
import { pipeTerminalSpawner, type RemoteTerminalSpawner } from './remote-terminal-provider.js'
export * from './remote-terminal-provider.js'

const MAX_READ_BYTES = 4 * 1024 * 1024
export const MAX_LIST_ENTRIES = 500
export const LIST_LSTAT_CONCURRENCY = 8

export interface WorkspaceDirentLike {
  name: string
  isDirectory(): boolean
  isSymbolicLink(): boolean
}

export interface WorkspaceStatsLike {
  isSymbolicLink(): boolean
  isDirectory(): boolean
  isFile(): boolean
  size: number
}

export interface WorkspaceDirectoryEntry {
  name: string
  type: 'directory' | 'file' | 'other'
  size?: number
}

export interface ListWorkspaceDirectoryOptions {
  readDir?: (path: string, options: { withFileTypes: true }) => Promise<WorkspaceDirentLike[]>
  statEntry?: (path: string) => Promise<WorkspaceStatsLike>
  platform?: NodeJS.Platform
  concurrency?: number
}

function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  void promise.catch(() => undefined)
  if (signal.aborted) return Promise.reject(signal.reason)
  let onAbort: (() => void) | undefined
  const abortPromise = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason)
    signal.addEventListener('abort', onAbort, { once: true })
  })
  return Promise.race([promise, abortPromise]).finally(() => {
    if (onAbort) signal.removeEventListener('abort', onAbort)
  })
}

/**
 * Lists up to `MAX_LIST_ENTRIES` entries in `target`, using platform-safe
 * `Dirent` fast paths (skipping `lstat` on directories on all platforms and on
 * POSIX symlinks, while deferring Windows reparse points to `lstat`), bounding
 * concurrent `lstat` calls per request, preserving exact `readdir` ordering,
 * and selecting errors deterministically by entry index.
 */
export async function listWorkspaceDirectory(
  target: string,
  signal: AbortSignal,
  ops?: ListWorkspaceDirectoryOptions,
): Promise<{ entries: WorkspaceDirectoryEntry[]; truncated: boolean }> {
  const readDir = ops?.readDir ?? ((dir: string, options: { withFileTypes: true }) => readdir(dir, options))
  const statEntry = ops?.statEntry ?? ((entryPath: string) => lstat(entryPath))
  const platform = ops?.platform ?? process.platform
  const rawConcurrency = ops?.concurrency ?? LIST_LSTAT_CONCURRENCY
  const concurrency = Number.isFinite(rawConcurrency) ? Math.max(1, Math.floor(rawConcurrency)) : LIST_LSTAT_CONCURRENCY

  signal.throwIfAborted()
  const entries = await raceWithAbort(readDir(target, { withFileTypes: true }), signal)
  signal.throwIfAborted()

  const slice = entries.slice(0, MAX_LIST_ENTRIES)
  const truncated = entries.length > MAX_LIST_ENTRIES
  const slots: Array<WorkspaceDirectoryEntry | undefined> = new Array(slice.length)
  const pending: Array<{ index: number; name: string }> = []

  for (let i = 0; i < slice.length; i++) {
    const entry = slice[i]!
    if (entry.isSymbolicLink()) {
      // On Windows, libuv scandir marks all FILE_ATTRIBUTE_REPARSE_POINT entries
      // (e.g. OneDrive Files On-Demand, ProjFS, NTFS dedup) as symlinks; defer
      // to lstat so only real symlinks/junctions are filtered out.
      if (platform === 'win32') pending.push({ index: i, name: entry.name })
      continue
    }
    if (entry.isDirectory()) {
      slots[i] = { name: entry.name, type: 'directory' }
      continue
    }
    pending.push({ index: i, name: entry.name })
  }

  if (pending.length > 0) {
    const settled = new Uint8Array(pending.length)
    let nextPending = 0
    let firstUnsettled = 0
    let earliestErrorPending = Number.POSITIVE_INFINITY
    let earliestError: unknown = undefined
    let workersSettled = false
    const workerCount = Math.min(concurrency, pending.length)

    const workersDone = new Promise<void>((resolveWorkers, rejectWorkers) => {
      const maybeFinish = () => {
        if (workersSettled) return
        while (firstUnsettled < pending.length && settled[firstUnsettled] === 1) {
          firstUnsettled += 1
        }
        if (firstUnsettled >= earliestErrorPending) {
          workersSettled = true
          rejectWorkers(earliestError)
        } else if (firstUnsettled === pending.length) {
          workersSettled = true
          resolveWorkers()
        }
      }

      const worker = async (): Promise<void> => {
        while (!signal.aborted && !workersSettled) {
          const current = nextPending++
          if (current >= pending.length || current >= earliestErrorPending) return
          const { index, name } = pending[current]!
          try {
            const info = await statEntry(join(target, name))
            if (signal.aborted || workersSettled) return
            if (!info.isSymbolicLink()) {
              slots[index] = {
                name,
                type: info.isDirectory() ? 'directory' : info.isFile() ? 'file' : 'other',
                ...(info.isFile() ? { size: info.size } : {}),
              }
            }
          } catch (error) {
            if (signal.aborted || workersSettled) return
            if (current < earliestErrorPending) {
              earliestErrorPending = current
              earliestError = error
            }
          }
          settled[current] = 1
          maybeFinish()
        }
      }

      for (let w = 0; w < workerCount; w++) void worker()
    })

    await raceWithAbort(workersDone, signal)
  }

  signal.throwIfAborted()
  const result: WorkspaceDirectoryEntry[] = []
  for (const item of slots) {
    if (item !== undefined) result.push(item)
  }
  return { entries: result, truncated }
}

export class WorkspaceBridgeState extends RemoteTerminalState {}
export type WorkspaceCwdResolver = (nativeId: string, signal: AbortSignal) => Promise<string | undefined>

class AsyncQueue<T> implements AsyncIterable<T> {
  private values: T[] = []
  private waiters: Array<(value: IteratorResult<T>) => void> = []
  private ended = false
  push(value: T): void {
    if (this.ended) return
    const waiter = this.waiters.shift()
    if (waiter) waiter({ done: false, value })
    else this.values.push(value)
  }
  end(): void {
    this.ended = true
    while (this.waiters.length) this.waiters.shift()!({ done: true, value: undefined as never })
  }
  next(): Promise<IteratorResult<T>> {
    const value = this.values.shift()
    if (value !== undefined) return Promise.resolve({ done: false, value })
    if (this.ended) return Promise.resolve({ done: true, value: undefined as never })
    return new Promise(resolve => this.waiters.push(resolve))
  }
  [Symbol.asyncIterator](): AsyncIterator<T> { return this }
}

/** Shared Host-owned workspace files and terminal implementation; authority comes from the backend resolver. */
export class WorkspaceBridge {
  private readonly terminal: RemoteTerminalController
  private readonly ownedSubscribers = new Set<AsyncQueue<unknown>>()

  constructor(
    private readonly resolveCwd: WorkspaceCwdResolver,
    private readonly terminalEnabled: () => boolean,
    private readonly state = new WorkspaceBridgeState(),
    spawnTerminal: RemoteTerminalSpawner = pipeTerminalSpawner(),
    private readonly scope: {
      parse(value: unknown): { sessionId: string; nativeId: string } | undefined
      domain: string
      owns(value: unknown): boolean
      canReadOutside?(sessionId: string): boolean
      externalReadRoot?: string
      allowExternalFile?(path: string): boolean
    },
    private readonly listOptions?: ListWorkspaceDirectoryOptions,
  ) {
    this.terminal = new RemoteTerminalController(state, spawnTerminal, terminalEnabled, (code, message) => this.scopeError(code, message))
  }

  isScope(value: unknown): boolean {
    return this.scope.parse(value) !== undefined
  }

  async call(endpoint: string, payload: unknown, signal: AbortSignal): Promise<TypertRpcResult | undefined> {
    const args = argsOf(payload)
    const raw = toolScope(endpoint, args)
    const session = this.scope.parse(raw)
    if (session === undefined) { if (this.scope.owns(raw)) throw this.scopeError('SESSION_INVALID', 'The CodeX session identifier is invalid.'); return undefined }
    if (endpoint === 'workspaceFiles/search') throw new RpcError('FEATURE_NOT_SUPPORTED', 'Workspace search requires a native Harness session.')
    if (endpoint.startsWith('workspaceFiles/')) return this.fileCall(endpoint, session.sessionId, args, signal)
    if (endpoint.startsWith('terminal/')) {
      if (!this.terminalEnabled()) throw new RpcError('TERMINAL_DISABLED', 'Remote terminal is disabled on this Host.')
      const revision = this.state.revision
      const cwd = await this.rootFor(session.sessionId, signal)
      if (revision !== this.state.revision) throw this.scopeError('TERMINAL_UNAVAILABLE', 'The terminal backend changed. Retry the request.')
      return this.terminal.call(endpoint, session.sessionId, cwd, args, signal)
    }
    return undefined
  }

  async open(endpoint: string, payload: unknown, signal: AbortSignal): Promise<AsyncIterable<unknown> | undefined> {
    const args = argsOf(payload)
    const raw = toolScope(endpoint, args)
    const session = this.scope.parse(raw)
    if (session === undefined) { if (this.scope.owns(raw)) throw this.scopeError('SESSION_INVALID', 'The CodeX session identifier is invalid.'); return undefined }
    if (endpoint === 'workspaceFiles/changes') return this.watchChanges(session.sessionId, args, signal)
    if (endpoint === 'terminal/retain' || endpoint === 'terminal/follow' || endpoint === 'terminal/watch') {
      if (!this.terminalEnabled()) throw new RpcError('TERMINAL_DISABLED', 'Remote terminal is disabled on this Host.')
      await this.rootFor(session.sessionId, signal)
      return this.terminal.open(endpoint, session.sessionId, args, signal)
    }
    return undefined
  }

  async closeAll(): Promise<void> {
    // A transport disconnect closes subscriptions but retains Host-owned terminal
    // processes so a reconnect can use terminal/retain, matching Harness policy.
    this.terminal.closeAll()
    for (const queue of this.ownedSubscribers) queue.end()
    this.ownedSubscribers.clear()
  }

  private async fileCall(endpoint: string, sessionId: string, args: Record<string, unknown>, signal: AbortSignal): Promise<TypertRpcResult> {
    const root = await this.rootFor(sessionId, signal)
    const path = typeof args.path === 'string' ? args.path : '.'
    signal.throwIfAborted()
    const directory = endpoint === 'workspaceFiles/list'
    const temp = directory ? undefined : await tmpFileRoot(path, root)
    const outside = temp === undefined
      && ['workspaceFiles/stat', 'workspaceFiles/read', 'workspaceFiles/readBytes', 'workspaceFiles/readAll'].includes(endpoint)
      && isAbsolute(path) && !path.includes('\0') && !path.split(/[\\/]/u).includes('..')
      && (process.platform !== 'win32' || /^[a-z]:[/\\][^:]*$/iu.test(path))
      && isPathOutside(relative(root, path))
      && this.scope.canReadOutside?.(sessionId) === true
    const external = outside || temp !== undefined
    if (external) {
      await this.assertAllowedFilePath(temp?.path ?? path, signal, true)
    }
    const readRoot = temp?.root ?? (outside ? this.scope.externalReadRoot ?? parse(path).root : root)
    const target = await this.safePath(readRoot, temp?.path ?? path, directory)
    signal.throwIfAborted()
    if (outside && this.scope.canReadOutside?.(sessionId) !== true) {
      throw this.scopeError('WORKSPACE_PATH_DENIED', 'The requested workspace path is outside the workspace.', { reason: 'outside-root' })
    }
    await this.assertAllowedFilePath(target, signal, external)
    try {
      if (endpoint === 'workspaceFiles/list') {
        const { entries, truncated } = await listWorkspaceDirectory(target, signal, this.listOptions)
        return { ok: true, value: { path, entries, truncated } }
      }
      const info = await lstat(target)
      const absolutePath = target
      const version = `${info.mtimeMs}:${info.size}`
      if (endpoint === 'workspaceFiles/stat') {
        if (outside && !info.isFile()) throw this.scopeError('WORKSPACE_PATH_DENIED', 'The requested workspace path is not a regular file.', { reason: 'not-regular-file' })
        return { ok: true, value: { absolutePath, version, bytes: info.size } }
      }
      if (!info.isFile()) throw this.scopeError('WORKSPACE_PATH_DENIED', 'The requested workspace path is not a regular file.', { reason: 'not-regular-file' })
      const binary = endpoint === 'workspaceFiles/readBytes'
      if (!binary && info.size > MAX_READ_BYTES) throw this.scopeError('WORKSPACE_TOO_LARGE', 'The requested workspace file is too large.', { reason: 'too-large' })
      const offset = readOffset(args)
      const limit = readLimit(args)
      const start = binary ? offset : 0
      // Binary callers page through large files. Text previews still read at
      // most one bounded file, with one extra byte to detect unexpected growth.
      const capacity = binary ? Math.min(limit, Math.max(0, info.size - start)) : info.size + 1
      const file = await open(target, 'r')
      let bytes: Buffer
      try {
        const current = await file.stat()
        if (!current.isFile() || current.dev !== info.dev || current.ino !== info.ino
          || current.size !== info.size || current.mtimeMs !== info.mtimeMs || current.ctimeMs !== info.ctimeMs) {
          throw this.scopeError('WORKSPACE_CHANGED', 'The workspace file changed while reading it. Retry the request.')
        }
        const buffer = Buffer.allocUnsafe(capacity)
        let length = 0
        while (length < buffer.length) {
          signal.throwIfAborted()
          const read = await file.read(buffer, length, buffer.length - length, start + length)
          if (read.bytesRead === 0) break
          length += read.bytesRead
        }
        if (!binary && length > MAX_READ_BYTES) throw this.scopeError('WORKSPACE_TOO_LARGE', 'The requested workspace file is too large.', { reason: 'too-large' })
        const after = await file.stat()
        if (length !== (binary ? capacity : info.size) || after.size !== info.size
          || after.mtimeMs !== info.mtimeMs || after.ctimeMs !== info.ctimeMs) {
          throw this.scopeError('WORKSPACE_CHANGED', 'The workspace file changed while reading it. Retry the request.')
        }
        bytes = buffer.subarray(0, length)
      } finally { await file.close() }
      if (binary) {
        return {
          ok: true,
          value: {
            absolutePath,
            version,
            bytes: info.size,
            offset,
            data: bytes.toString('base64'),
            eof: offset + bytes.length >= info.size,
          },
        }
      }
      const text = bytes.toString('utf8')
      if (endpoint === 'workspaceFiles/read') {
        // Text previews use one-based line offsets. Keep the original line
        // endings so consecutive pages can be concatenated without changes.
        const lineOffset = Math.max(1, offset)
        let pageStart = 0
        let pageEnd = 0
        let lines = 0
        for (let line = 1; pageEnd < text.length && lines < limit; line++) {
          const newline = text.indexOf('\n', pageEnd)
          pageEnd = newline === -1 ? text.length : newline + 1
          if (line < lineOffset) pageStart = pageEnd
          else lines++
        }
        return { ok: true, value: { absolutePath, version, text: text.slice(pageStart, pageEnd), offset: lineOffset, lines, eof: pageEnd === text.length } }
      }
      const slice = text.slice(offset, offset + limit)
      return { ok: true, value: { absolutePath, version, text: slice, offset, lines: slice.split('\n').length, eof: offset + slice.length >= text.length } }
    } catch (error) {
      if (error instanceof RpcError) throw error
      if (signal.aborted) signal.throwIfAborted()
      const reason = (error as NodeJS.ErrnoException)?.code === 'ENOENT' ? 'not-found' : 'io'
      throw this.scopeError('WORKSPACE_UNAVAILABLE', 'The CodeX workspace file is unavailable.', { reason })
    }
  }

  private async watchChanges(sessionId: string, args: Record<string, unknown>, signal: AbortSignal): Promise<AsyncIterable<unknown>> {
    const root = await this.rootFor(sessionId, signal)
    const target = await this.safePath(root, typeof args.path === 'string' ? args.path : '.', true)
    const queue = new AsyncQueue<unknown>()
    signal.throwIfAborted()
    const watcher = watch(target, { recursive: false })
    const abort = () => { void watcher.return?.().catch(() => undefined); queue.end() }
    signal.addEventListener('abort', abort, { once: true })
    void (async () => {
      try { for await (const event of watcher) queue.push({ kind: 'change', type: event.eventType, path: event.filename ?? '' }) }
      catch { /* stream close is reported by the gateway */ }
      finally { signal.removeEventListener('abort', abort); queue.end() }
    })()
    return queue
  }

  private async assertAllowedFilePath(candidate: string, signal: AbortSignal, external: boolean): Promise<void> {
    const result = await inspectWorkspacePath(candidate)
    signal.throwIfAborted()
    if (external && result.allowed && this.scope.allowExternalFile?.(candidate) === false) {
      throw this.scopeError('WORKSPACE_PATH_DENIED', 'The requested workspace path is protected.', { reason: 'protected-path' })
    }
    if (!result.allowed && (external || result.reason === 'dsh-home')) {
      throw this.scopeError('WORKSPACE_PATH_DENIED', 'The requested workspace path is protected.', {
        reason: result.reason ?? 'protected-path',
      })
    }
  }

  private scopeError(code: string, message: string, details?: unknown): RpcError {
    return new RpcError(`${this.scope.domain}_${code}`, message.replaceAll('CodeX', this.scope.domain === 'CODEX' ? 'CodeX' : this.scope.domain), details)
  }

  private async rootFor(sessionId: string, signal: AbortSignal): Promise<string> {
    const parsed = this.scope.parse(sessionId)
    if (!parsed) throw this.scopeError('SESSION_INVALID', 'The CodeX session identifier is invalid.')
    const cwd = await this.resolveCwd(parsed.nativeId, signal)
    if (!cwd) throw this.scopeError('WORKSPACE_UNAVAILABLE', 'The CodeX thread has no available workspace.', { reason: 'authority-unavailable' })
    try {
      const root = await realpath(cwd)
      const info = await stat(root)
      if (!info.isDirectory()) throw this.scopeError('WORKSPACE_UNAVAILABLE', 'The CodeX workspace is unavailable.', { reason: 'root-invalid' })
      return root
    } catch (error) {
      if (error instanceof RpcError) throw error
      throw this.scopeError('WORKSPACE_UNAVAILABLE', 'The CodeX workspace is unavailable.', { reason: 'authority-unavailable' })
    }
  }

  private async safePath(root: string, path: string, directory: boolean): Promise<string> {
    // Native clients may pass the displayed absolute workspace path (not only
    // a relative child). Accept it only when lexical and canonical containment
    // still prove that it belongs to this authenticated workspace root.
    const candidate = isAbsolute(path) ? resolve(path) : resolve(root, path)
    if (process.platform === 'win32') {
      const rootDrive = parse(root).root.toLowerCase()
      const candDrive = parse(candidate).root.toLowerCase()
      if (rootDrive !== candDrive) {
        throw this.scopeError('WORKSPACE_PATH_DENIED', 'The requested workspace path is outside the CodeX workspace.', { reason: 'outside-root' })
      }
    }
    const rel = relative(root, candidate)
    if (isPathOutside(rel)) throw this.scopeError('WORKSPACE_PATH_DENIED', 'The requested workspace path is outside the CodeX workspace.', { reason: 'outside-root' })
    try {
      const rootLstat = await lstat(root)
      if (rootLstat.isSymbolicLink() || !rootLstat.isDirectory()) {
        throw this.scopeError('WORKSPACE_PATH_DENIED', 'The workspace root is invalid or a symlink.', { reason: 'root-invalid' })
      }
      const parts = rel.split(sep).filter(p => p.length > 0 && p !== '.')
      let currentPath = root
      for (let i = 0; i < parts.length - 1; i++) {
        currentPath = join(currentPath, parts[i]!)
        if (isPathOutside(relative(root, currentPath))) {
          throw this.scopeError('WORKSPACE_PATH_DENIED', 'The requested workspace path is outside the CodeX workspace.', { reason: 'outside-root' })
        }
        const dirLstat = await lstat(currentPath)
        if (dirLstat.isSymbolicLink()) {
          throw this.scopeError('WORKSPACE_PATH_DENIED', 'An ancestor directory is invalid or a symlink.', { reason: 'symlink' })
        }
        if (!dirLstat.isDirectory()) {
          throw this.scopeError('WORKSPACE_PATH_DENIED', 'An ancestor directory is invalid or a symlink.', { reason: 'not-regular-file' })
        }
      }
      const info = await lstat(candidate)
      if (info.isSymbolicLink()) {
        throw this.scopeError('WORKSPACE_PATH_DENIED', 'The requested workspace path is not a regular file.', { reason: 'symlink' })
      }
      const canonical = await realpath(candidate)
      if (process.platform === 'win32') {
        const rootDrive = parse(root).root.toLowerCase()
        const canonicalDrive = parse(canonical).root.toLowerCase()
        if (rootDrive !== canonicalDrive) {
          throw this.scopeError('WORKSPACE_PATH_DENIED', 'The requested workspace path is outside the CodeX workspace.', { reason: 'outside-root' })
        }
      }
      const canonicalRel = relative(root, canonical)
      if (isPathOutside(canonicalRel)) {
        throw this.scopeError('WORKSPACE_PATH_DENIED', 'The requested workspace path is outside the CodeX workspace.', { reason: 'outside-root' })
      }
      if (directory && !info.isDirectory()) {
        throw this.scopeError('WORKSPACE_PATH_DENIED', 'The requested workspace path is not a directory.', { reason: 'not-regular-file' })
      }
      return canonical
    } catch (error) {
      if (error instanceof RpcError) throw error
      const reason = (error as NodeJS.ErrnoException)?.code === 'ENOENT' ? 'not-found' : 'io'
      throw this.scopeError('WORKSPACE_PATH_DENIED', 'The requested workspace path is unavailable.', { reason })
    }
  }

}

function isPathOutside(rel: string): boolean {
  if (rel === '..' || isAbsolute(rel)) return true
  if (process.platform === 'win32') {
    return rel.startsWith('..\\') || rel.startsWith('../')
  }
  return rel.startsWith('../')
}

function argsOf(payload: unknown): Record<string, unknown> { const value = isRecord(payload) ? payload : {}; return isRecord(value.args) ? value.args : value }
function toolScope(endpoint: string, args: Record<string, unknown>): unknown {
  const session = args.agentId ?? args.sessionId
  if (!endpoint.startsWith('terminal/')) return args.workspaceFileScopeId ?? session
  // Policy and process dispatch must authorize the same scope; a file scope
  // cannot redirect a terminal call after a different session passed policy.
  if ([args.agentId, args.sessionId, args.workspaceFileScopeId].some(value => value !== undefined && value !== session)) {
    throw new RpcError('PERMISSION_DENIED', 'The terminal scope does not match its session.')
  }
  return session
}
function isRecord(value: unknown): value is Record<string, any> { return typeof value === 'object' && value !== null && !Array.isArray(value) }
function byteOrLineRange(args: Record<string, unknown>): Record<string, unknown> {
  const options = isRecord(args.options) ? args.options : undefined
  if (options !== undefined && isRecord(options.range)) return options.range
  return isRecord(args.range) ? args.range : args
}
function readOffset(args: Record<string, unknown>): number {
  const range = byteOrLineRange(args)
  return typeof range.offset === 'number' && Number.isInteger(range.offset) && range.offset >= 0 ? range.offset : 0
}
function readLimit(args: Record<string, unknown>): number {
  const range = byteOrLineRange(args)
  const value = typeof range.length === 'number' ? range.length : range.limit
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? Math.min(value, MAX_READ_BYTES) : MAX_READ_BYTES
}
