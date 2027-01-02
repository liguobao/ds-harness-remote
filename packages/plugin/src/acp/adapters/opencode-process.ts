import type { AcpAuthDiagnostic, AcpAuthMethod, AcpAvailableCommand } from '@ds-harness-remote/protocol'
import {
  buildAuthDiagnosticFromMetadata,
  parseAvailableCommands,
  parseInitializeMetadata,
  type AcpInitializeMetadata,
} from './auth-diagnostics.js'
import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { canSignalChild, isPromiseLike, spawnCommandAsync } from '../windows-spawn.js'
import { AcpStdioJsonRpcChannel } from './stdio-jsonrpc.js'
import { AcpHistoryReaderPool } from './history-reader-pool.js'
import { terminateChildProcess } from './process-lifecycle.js'
import { realpath } from 'node:fs/promises'
import type { SafeLogger } from '../../logging.js'
import { PLUGIN_VERSION } from '../../version.js'
import type { CursorAcpInbound, CursorAcpLike } from './cursor-process.js'
import {
  acpOutputKey,
  type AcpTurnOutcome,
  ACP_HISTORY_LOAD_TIMEOUT_MS,
} from '../history-events.js'
import { AcpSessionModelState } from './session-models.js'
import { OpencodeNativeApi, opencodeHasNativeApi, opencodeLoopbackPort, opencodePrivateArgs } from './opencode-native-api.js'

const ACP_REQUEST_TIMEOUT_MS = 60_000
/** Full agent turns (tools + streaming) routinely exceed the short RPC budget. */
const ACP_PROMPT_TIMEOUT_MS = 10 * 60_000
const ACP_START_TIMEOUT_MS = 20_000
const MAX_OPENCODE_SESSION_LIST = 1000

export type OpencodeAcpNotification = CursorAcpNotification
export type OpencodeAcpRequest = CursorAcpRequest
export type OpencodeAcpInbound = CursorAcpInbound
export type OpencodeAcpInboundHandler = (message: CursorAcpInbound) => void
export type OpencodeAcpUnavailableHandler = (code: string) => void
export type SpawnOpencodeAcp = (binary: string, signal?: AbortSignal) => ChildProcessWithoutNullStreams | Promise<ChildProcessWithoutNullStreams>

export interface CursorAcpNotification {
  kind: 'notification'
  method: string
  params: unknown
}

export interface CursorAcpRequest {
  kind: 'request'
  id: string | number
  method: string
  params: unknown
}

export type OpencodeAcpLike = CursorAcpLike

export class OpencodeAcpError extends Error {
  constructor(readonly code: string, message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'OpencodeAcpError'
  }
}

/**
 * Host-local stdio client for one OpenCode CLI ACP process (`opencode acp`).
 * OpenCode natively supports standard Agent Client Protocol (ACP) over stdio.
 */
export class OpencodeAcpClient implements CursorAcpLike {
  private process?: ChildProcessWithoutNullStreams
  private readonly inboundHandlers = new Set<OpencodeAcpInboundHandler>()
  private readonly unavailableHandlers = new Set<OpencodeAcpUnavailableHandler>()
  private ready = false
  private closed = false
  private failureNotified = false
  private startPromise?: Promise<void>
  private closePromise?: Promise<void>
  private cachedNativeApiSupported?: boolean
  private readonly historyPool: AcpHistoryReaderPool<OpencodeAcpClient>
  private readonly startupAbort = new AbortController()
  private nativeApi?: OpencodeNativeApi
  private readonly archivedSessions = new Set<string>()
  private readonly archivingSessions = new Set<string>()
  private readonly activeOutputs = new Map<string, string>()
  private readonly outcomes = new Map<string, AcpTurnOutcome>()
  private readonly sessionCommands = new Map<string, AcpAvailableCommand[]>()
  private get pending() { return this.rpc.pending }
  private initMetadata?: AcpInitializeMetadata
  private lastAuthDiagnostic?: AcpAuthDiagnostic

  constructor(
    private readonly binary: string = 'opencode',
    private readonly logger?: SafeLogger,
    private readonly spawnAcp?: SpawnOpencodeAcp,
    private readonly options: { args?: string[]; cwd?: string; historyReader?: boolean; nativeApiSupported?: boolean } = {},
  ) {
    this.historyPool = new AcpHistoryReaderPool<OpencodeAcpClient>({
      backend: () => 'opencode',
      label: () => 'OpenCode',
      logger,
      createClient: () => new OpencodeAcpClient(this.binary, this.logger, this.spawnAcp, {
        ...this.options,
        historyReader: true,
        ...(this.cachedNativeApiSupported === undefined ? {} : { nativeApiSupported: this.cachedNativeApiSupported }),
      }),
      isClosed: () => this.closed,
      canPrewarm: () => !this.options.historyReader && this.isReady(),
      createClosedError: () => new OpencodeAcpError('OPENCODE_CLOSED', 'The OpenCode domain is closed.'),
      createBusyError: () => new OpencodeAcpError('OPENCODE_HISTORY_BUSY', 'An OpenCode history read is already in progress.'),
      createTooLargeError: () => new OpencodeAcpError('OPENCODE_HISTORY_TOO_LARGE', 'OpenCode history exceeds the transfer limit.'),
      createInvalidSessionError: () => new OpencodeAcpError('ACP_INVALID_SESSION', 'OpenCode returned an invalid history session.'),
      resolveOutcome: (sessionId, key) => this.outcomes.get(JSON.stringify([sessionId, key])),
    })
  }

  diagnostics(): AcpAuthDiagnostic {
    return buildAuthDiagnosticFromMetadata('opencode', this.initMetadata, this.lastAuthDiagnostic, this.ready)
  }

  capabilities(): AcpInitializeMetadata['agentCapabilities'] {
    return this.initMetadata?.agentCapabilities ?? {}
  }

  authMethods(): AcpAuthMethod[] {
    return this.initMetadata?.authMethods ?? []
  }

  start(): Promise<void> {
    if (this.closed) return Promise.reject(new OpencodeAcpError('OPENCODE_CLOSED', 'The OpenCode domain is closed.'))
    if (this.ready) return Promise.resolve()
    this.startPromise ??= this.startOnce().finally(() => { this.startPromise = undefined })
    return this.startPromise
  }

  private readonly rpc = new AcpStdioJsonRpcChannel({
    getBackend: () => 'opencode',
    getLabel: () => 'OpenCode',
    createError: (code, message, options) => new OpencodeAcpError(
      code,
      message,
      options?.cause !== undefined ? { cause: options.cause } : undefined,
    ),
    errorCode: suffix => `OPENCODE_${suffix}`,
    getProcess: () => this.process,
    getAuthMethods: () => this.initMetadata?.authMethods,
    onAuthDiagnostic: diagnostic => { this.lastAuthDiagnostic = diagnostic },
    onInbound: inbound => this.handleInbound(inbound),
    onProtocolFailure: (code, cause) => this.handleProcessFailure(code, cause),
  })

  isReady(): boolean { return this.ready }

  supportsNativeArchive(): boolean { return this.ready && this.nativeApi !== undefined }

  // An isolated history reader never loads the live process. The gateway
  // awaits (and coalesces) session/load before accepting a cold prompt.
  isSessionLoaded(sessionId: string): boolean { return this.models.has(sessionId) }

  async isSessionArchived(sessionId: string, cwd: string): Promise<boolean> {
    if (!this.nativeApi) return this.archivedSessions.has(sessionId)
    const archived = await this.nativeApi.isArchived(sessionId, cwd)
    if (archived) this.archivedSessions.add(sessionId)
    else this.archivedSessions.delete(sessionId)
    return archived
  }

  async archiveSession(sessionId: string, cwd: string): Promise<void> {
    if (!this.ready || !this.nativeApi) throw new OpencodeAcpError('OPENCODE_ARCHIVE_UNAVAILABLE', 'The Host OpenCode native API is unavailable.')
    // The gateway fences active operations. A cancelled preparation may still
    // have a read-only replay draining, which must stay isolated from live updates.
    if (this.busy.has(sessionId) || this.archivingSessions.has(sessionId)) throw new OpencodeAcpError('PROMPT_IN_PROGRESS', 'Stop the OpenCode reply before archiving.')
    this.archivingSessions.add(sessionId)
    try {
      await this.nativeApi.archive(sessionId, cwd)
      this.archivedSessions.add(sessionId)
      this.models.delete(sessionId)
      this.sessionCommands.delete(sessionId)
    } finally { this.archivingSessions.delete(sessionId) }
  }

  /**
   * Replay a saved session in one temporary ACP process so a history read never
   * interrupts a live turn. OpenCode emits the transcript as `session/update`
   * notifications before `session/load` resolves; fold incrementally and keep
   * a bounded trailing turn window within the transfer budget.
   */
  /** Keeps at most one warm idle history reader ready for the next `history()` call. */
  prewarmHistory(): void {
    this.historyPool.prewarm()
  }

  async history(sessionId: string, cwd: string, signal?: AbortSignal): Promise<unknown[]> {
    return this.historyPool.read(sessionId, cwd, signal)
  }

  private readonly models = new Map<string, AcpSessionModelState>()
  private readonly loads = new Map<string, Promise<unknown>>()
  private readonly busy = new Set<string>()

  async call(method: string, params: unknown, timeoutMs?: number): Promise<unknown> {
    if (!this.ready) throw new OpencodeAcpError('OPENCODE_UNAVAILABLE', 'OpenCode ACP is not ready.')
    const p = isRecord(params) ? params : {}
    const id = typeof p.sessionId === 'string' ? p.sessionId : undefined
    if (id && this.archivingSessions.has(id)) throw new OpencodeAcpError('ACP_SESSION_BUSY', 'The OpenCode session is being archived.')
    if (id && this.archivedSessions.has(id) && ['session/load', 'session/prompt', 'dsh/selectModel'].includes(method)) throw new OpencodeAcpError('ACP_SESSION_ARCHIVED', 'This OpenCode session is archived.')
    const budget = timeoutMs ?? (method === 'session/prompt'
      ? ACP_PROMPT_TIMEOUT_MS
      : method === 'session/load' ? ACP_HISTORY_LOAD_TIMEOUT_MS : ACP_REQUEST_TIMEOUT_MS)
    if (method === 'session/load' && id) {
      // Re-reading models must never replay history into an active conversation.
      if (this.models.has(id)) return { sessionId: id }
      const pending = this.loads.get(id)
      if (pending) return pending
      const load = Promise.resolve().then(() => this.loadSession(method, params, budget, id))
      this.loads.set(id, load)
      try { return await load } finally { this.loads.delete(id) }
    }
    if (method === 'session/new' || method === 'session/fork') return this.loadSession(method, params, budget)
    if (method === 'dsh/sessionCommands') {
      return { commands: id ? [...(this.sessionCommands.get(id) ?? [])] : [] }
    }
    if (method === 'dsh/sessionModels' || method === 'dsh/selectModel') {
      const models = id ? this.models.get(id) : undefined
      if (!models) throw new OpencodeAcpError('ACP_SESSION_NOT_LOADED', 'Load the OpenCode session before selecting its model.')
      if (method === 'dsh/sessionModels') return models.catalog()
      if (this.busy.has(id!)) throw new OpencodeAcpError('PROMPT_IN_PROGRESS', 'Stop the OpenCode reply before changing its model.')
      this.busy.add(id!)
      try {
        const result = await models.select(id!, p.model, p.reasoningEffort, (method, params) => this.request(method, params, budget))
        this.publish({ kind: 'notification', method: 'session/update', params: { sessionId: id,
          update: { sessionUpdate: 'model_selection', selected: result.selected } } })
        return result
      } finally { this.busy.delete(id!) }
    }
    if (method === 'dsh/sessionModes' || method === 'session/set_mode') {
      const models = id ? this.models.get(id) : undefined
      if (!models) throw new OpencodeAcpError('ACP_SESSION_NOT_LOADED', 'Load the OpenCode session before changing its mode.')
      if (method === 'dsh/sessionModes') return models.modesCatalog()
      if (this.busy.has(id!)) throw new OpencodeAcpError('PROMPT_IN_PROGRESS', 'Stop the OpenCode reply before changing its mode.')
      this.busy.add(id!)
      try {
        const result = await models.setMode(id!, p.modeId, (method, params) => this.request(method, params, budget))
        this.publish({ kind: 'notification', method: 'session/update', params: {
          sessionId: id,
          update: { sessionUpdate: 'current_mode_update', currentModeId: result.currentModeId },
        } })
        return result
      } finally { this.busy.delete(id!) }
    }
    if (method === 'session/prompt' && id) {
      if (this.busy.has(id)) throw new OpencodeAcpError('PROMPT_IN_PROGRESS', 'The OpenCode session is busy.')
      this.busy.add(id)
      this.activeOutputs.set(id, '')
      let outcome: AcpTurnOutcome | undefined
      try {
        const result = await this.request(method, params, budget)
        const reason = isRecord(result) ? result.stopReason : undefined
        if (reason === 'cancelled' || reason === 'aborted' || reason === 'interrupted') outcome = 'aborted'
        else if (reason === 'end_turn') outcome = 'completed'
        return result
      } catch (error) {
        if (error instanceof OpencodeAcpError && error.code === 'OPENCODE_UPSTREAM_ERROR') outcome = 'failed'
        throw error
      } finally {
        const key = this.activeOutputs.get(id)
        this.activeOutputs.delete(id)
        this.busy.delete(id)
        if (key && outcome) {
          this.outcomes.set(JSON.stringify([id, key]), outcome)
          if (this.outcomes.size > 2048) this.outcomes.delete(this.outcomes.keys().next().value!)
        }
      }
    }
    if (method === 'session/cancel') {
      // OpenCode routes session/cancel through the ACP SDK's notification handler only.
      // A request envelope (with id) is answered -32601, so this must never await a reply.
      this.write({ jsonrpc: '2.0', method, params })
      return {}
    }
    const result = await this.request(method, params, budget)
    const nativeApi = this.nativeApi
    if (method === 'session/list' && nativeApi && isRecord(result) && Array.isArray(result.sessions)) {
      // ACP list may return archived native records, including after a restart.
      // Recheck every item against OpenCode; process-local caches are insufficient.
      const rawItems = result.sessions
      const items = rawItems.length > MAX_OPENCODE_SESSION_LIST
        ? [...rawItems]
            .sort((a, b) => {
              const ta = isRecord(a) && typeof a.updatedAt === 'string' ? Date.parse(a.updatedAt) || 0 : 0
              const tb = isRecord(b) && typeof b.updatedAt === 'string' ? Date.parse(b.updatedAt) || 0 : 0
              return tb - ta
            })
            .slice(0, MAX_OPENCODE_SESSION_LIST)
        : rawItems
      const realpathCache = new Map<string, Promise<string | undefined>>()
      const resolveCwd = (rawCwd: string): Promise<string | undefined> => {
        let cached = realpathCache.get(rawCwd)
        if (!cached) {
          cached = realpath(rawCwd).catch(() => undefined)
          realpathCache.set(rawCwd, cached)
        }
        return cached
      }
      const resolved: Array<{ index: number; sessionId: string; cwd: string } | undefined> = new Array(items.length)
      let nextItem = 0
      await Promise.all(Array.from({ length: Math.min(4, items.length) }, async () => {
        for (;;) {
          const index = nextItem++
          if (index >= items.length) return
          const item = items[index]
          if (!isRecord(item) || typeof item.sessionId !== 'string' || typeof item.cwd !== 'string') continue
          const cwd = await resolveCwd(item.cwd)
          if (cwd) resolved[index] = { index, sessionId: item.sessionId, cwd }
        }
      }))
      const groups = new Map<string, Array<{ index: number; sessionId: string; cwd: string }>>()
      for (const item of resolved) {
        if (!item) continue
        const group = groups.get(item.cwd) ?? []
        group.push(item)
        groups.set(item.cwd, group)
      }
      const archivedItems = new Map<number, boolean>()
      const missing: Array<{ index: number; sessionId: string; cwd: string }> = []
      const grouped = [...groups.values()]
      let nextGroup = 0
      await Promise.all(Array.from({ length: Math.min(4, grouped.length) }, async () => {
        for (;;) {
          const group = grouped[nextGroup++]
          if (!group) return
          const batch = group.length > 1
            ? await nativeApi.listArchived(group.map(item => item.sessionId), group[0]!.cwd).catch(() => new Map<string, boolean>())
            : new Map<string, boolean>()
          for (const item of group) {
            const archived = batch.get(item.sessionId)
            if (archived === undefined) missing.push(item)
            else archivedItems.set(item.index, archived)
          }
        }
      }))
      let nextMissing = 0
      await Promise.all(Array.from({ length: Math.min(4, missing.length) }, async () => {
        for (;;) {
          const item = missing[nextMissing++]
          if (!item) return
          try {
            archivedItems.set(item.index, await nativeApi.isArchived(item.sessionId, item.cwd))
          } catch {
            // Keep the prior behavior for an unconfirmed archive state.
          }
        }
      }))
      for (const item of resolved) {
        if (!item || !archivedItems.has(item.index)) continue
        if (archivedItems.get(item.index)) this.archivedSessions.add(item.sessionId)
        else this.archivedSessions.delete(item.sessionId)
      }
      // The gateway retains authority for archived history, but excludes these
      // entries from its public/default catalog.
      const sessions = items.flatMap((item, index) => archivedItems.has(index)
        ? [{ ...(item as Record<string, unknown>), archived: archivedItems.get(index)! }] : [])
      return { ...result, sessions }
    }
    return result
  }

  private async loadSession(method: string, params: unknown, budget: number, sessionId?: string): Promise<unknown> {
    const result = await this.request(method, params, budget)
    const returnedId = isRecord(result) && typeof result.sessionId === 'string' ? result.sessionId : undefined
    const id = sessionId ?? returnedId
    if (!this.ready || !id || (sessionId && returnedId && returnedId !== sessionId)) {
      throw new OpencodeAcpError('ACP_INVALID_SESSION', 'OpenCode returned an invalid session.')
    }
    if (sessionId && this.archivedSessions.has(sessionId)) return result
    const models = new AcpSessionModelState('opencode')
    models.update(result)
    this.models.set(id, models)
    if (method === 'session/new' && isRecord(result)) {
      const { currentModeId } = models.modesCatalog()
      if (currentModeId) return { ...result, currentModeId }
    }
    return result
  }

  private publish(message: CursorAcpInbound): void {
    for (const handler of this.inboundHandlers) handler(message)
  }

  async respond(id: string | number, result: unknown): Promise<void> {
    this.rpc.respond(id, result)
  }

  async respondError(id: string | number, code: number, message: string): Promise<void> {
    this.rpc.respondError(id, code, message)
  }

  onInbound(handler: OpencodeAcpInboundHandler): () => void {
    this.inboundHandlers.add(handler)
    return () => this.inboundHandlers.delete(handler)
  }

  onUnavailable(handler: OpencodeAcpUnavailableHandler): () => void {
    this.unavailableHandlers.add(handler)
    return () => this.unavailableHandlers.delete(handler)
  }

  close(): Promise<void> {
    return this.closePromise ??= this.closeInternal()
  }

  private async closeInternal(): Promise<void> {
    this.closed = true
    this.startupAbort.abort()
    this.ready = false
    this.models.clear()
    this.nativeApi?.close()
    this.rpc.failPending(new OpencodeAcpError('OPENCODE_CLOSED', 'OpenCode ACP was closed.'))
    const inFlightStart = this.startPromise
    const child = this.process
    this.process = undefined
    await Promise.all([
      this.historyPool.close(),
      terminateChildProcess(child),
      inFlightStart?.catch(() => undefined),
    ])
  }

  private async startOnce(): Promise<void> {
    if (this.process !== undefined) {
      throw new OpencodeAcpError('OPENCODE_STARTING', 'OpenCode ACP is already starting.')
    }
    this.failureNotified = false
    let child: ChildProcessWithoutNullStreams
    if (this.spawnAcp) {
      try {
        const maybeChild = this.spawnAcp(this.binary, this.startupAbort.signal)
        child = isPromiseLike(maybeChild) ? await maybeChild : maybeChild
      } catch (error) {
        if (this.closed || this.startupAbort.signal.aborted) {
          throw new OpencodeAcpError('OPENCODE_CLOSED', 'OpenCode ACP was closed.')
        }
        const cause = error instanceof Error ? error : new Error(String(error))
        this.handleProcessFailure('OPENCODE_BINARY_UNAVAILABLE', cause)
        throw new OpencodeAcpError('OPENCODE_BINARY_UNAVAILABLE', 'OpenCode ACP communication failed.', { cause })
      }
    } else {
      const args = this.options.args ?? ['acp']
      const nativeApiSupported = this.options.nativeApiSupported ?? this.cachedNativeApiSupported ?? await opencodeHasNativeApi(this.binary, args, this.options.cwd, this.startupAbort.signal)
      this.cachedNativeApiSupported = nativeApiSupported
      if (this.closed || this.startupAbort.signal.aborted) throw new OpencodeAcpError('OPENCODE_CLOSED', 'OpenCode ACP was closed.')
      const port = nativeApiSupported ? await opencodeLoopbackPort() : undefined
      if (this.closed || this.startupAbort.signal.aborted) throw new OpencodeAcpError('OPENCODE_CLOSED', 'OpenCode ACP was closed.')
      if (port !== undefined) this.nativeApi = new OpencodeNativeApi(`http://127.0.0.1:${port}`)
      try {
        child = await spawnCommandAsync(this.binary, opencodePrivateArgs(args, port), {
          cwd: this.options.cwd, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
          env: { ...process.env, ...(this.nativeApi ? { OPENCODE_SERVER_USERNAME: 'opencode', OPENCODE_SERVER_PASSWORD: this.nativeApi.password } : {}) },
        }, { signal: this.startupAbort.signal })
      } catch (error) {
        if (this.closed || this.startupAbort.signal.aborted) {
          this.nativeApi?.close()
          this.nativeApi = undefined
          throw new OpencodeAcpError('OPENCODE_CLOSED', 'OpenCode ACP was closed.')
        }
        const cause = error instanceof Error ? error : new Error(String(error))
        this.handleProcessFailure('OPENCODE_BINARY_UNAVAILABLE', cause)
        throw new OpencodeAcpError('OPENCODE_BINARY_UNAVAILABLE', 'OpenCode ACP communication failed.', { cause })
      }
    }
    if (this.closed || this.startupAbort.signal.aborted) {
      child.on('error', () => undefined)
      if (canSignalChild(child)) {
        try { child.kill('SIGTERM') } catch { /* ignore already exited */ }
      }
      this.nativeApi?.close()
      this.nativeApi = undefined
      throw new OpencodeAcpError('OPENCODE_CLOSED', 'OpenCode ACP was closed.')
    }
    this.process = child
    this.rpc.attachProcess(child)
    child.on('exit', (code, signal) => {
      if (this.process !== child) return
      this.process = undefined
      this.ready = false
      this.nativeApi?.close()
      this.nativeApi = undefined
      this.models.clear()
      void this.historyPool.stopActive().catch(() => undefined)
      this.rpc.failPending(new OpencodeAcpError('OPENCODE_ACP_EXITED', 'OpenCode ACP exited unexpectedly.'))
      if (!this.closed) {
        this.logger?.warn('OpenCode ACP exited', {
          code: code ?? 'none',
          signal: signal ?? 'none',
          stderrBytes: this.rpc.stderrBytes,
        })
        this.notifyUnavailable('OPENCODE_ACP_EXITED')
      }
    })

    try {
      const initResult = await this.request('initialize', {
        protocolVersion: 1,
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
        },
        clientInfo: {
          name: 'deepseek_harness_remote',
          version: PLUGIN_VERSION,
        },
      }, ACP_START_TIMEOUT_MS)
      this.initMetadata = parseInitializeMetadata(initResult)
      this.lastAuthDiagnostic = undefined
      if (this.closed || this.process !== child) throw new OpencodeAcpError('OPENCODE_CLOSED', 'OpenCode ACP was closed.')
      this.ready = true
      this.logger?.info('OpenCode ACP ready')
    } catch (error) {
      if (canSignalChild(child)) {
        try { child.kill('SIGTERM') } catch { /* ignore already exited */ }
      }
      if (error instanceof OpencodeAcpError) throw error
      throw new OpencodeAcpError('OPENCODE_INITIALIZE_FAILED', 'OpenCode ACP initialization failed.', { cause: error })
    }
  }

  private request(method: string, params: unknown, timeoutMs: number): Promise<unknown> {
    return this.rpc.request(method, params, timeoutMs)
  }

  private write(message: unknown): void {
    this.rpc.write(message)
  }

  private handleInbound(inbound: CursorAcpInbound): void {
    const params = inbound.params
    if (inbound.kind === 'request' && isRecord(params) && typeof params.sessionId === 'string' && this.loads.has(params.sessionId)) {
      void this.respondError(inbound.id, -32600, 'OpenCode session is not loaded.').catch(() => undefined)
      return
    }
    if (inbound.kind === 'notification' && inbound.method === 'session/update' && isRecord(params) && typeof params.sessionId === 'string') {
      if (this.archivedSessions.has(params.sessionId) && !this.busy.has(params.sessionId)) return
      if (this.activeOutputs.has(params.sessionId) && isRecord(params.update)) {
        const key = acpOutputKey(params.update)
        if (key) this.activeOutputs.set(params.sessionId, key)
      }
      this.models.get(params.sessionId)?.update(params.update)
      if (isRecord(params.update) && params.update.sessionUpdate === 'available_commands_update') {
        this.sessionCommands.set(params.sessionId, parseAvailableCommands(params.update))
      }
      // session/load replays belong to the separate history reader, not live UI.
      if (this.loads.has(params.sessionId) && !this.options.historyReader) return
    }
    this.publish(inbound)
  }

  private handleProcessFailure(code: string, cause: Error): void {
    void this.historyPool.stopActive().catch(() => undefined)
    this.nativeApi?.close()
    this.nativeApi = undefined
    this.ready = false
    this.models.clear()
    this.rpc.failPending(new OpencodeAcpError(code, 'OpenCode ACP communication failed.', { cause }))
    const child = this.process
    this.process = undefined
    if (canSignalChild(child)) {
      try { child.kill('SIGTERM') } catch { /* ignore already exited */ }
    }
    this.logger?.warn('OpenCode ACP communication failed', { code })
    if (!this.closed) this.notifyUnavailable(code)
  }

  private notifyUnavailable(code: string): void {
    this.historyPool.discardPrewarmed()
    if (this.failureNotified) return
    this.failureNotified = true
    for (const handler of this.unavailableHandlers) handler(code)
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
