import type { AcpAuthDiagnostic, AcpAuthMethod, AcpAvailableCommand, AcpSessionModes } from '@ds-harness-remote/protocol'
import {
  buildAuthDiagnosticFromMetadata,
  parseAvailableCommands,
  parseInitializeMetadata,
  type AcpInitializeMetadata,
} from './auth-diagnostics.js'
import { AcpSessionModelState, isDisallowedBackendMode } from './session-models.js'
import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { canSignalChild, isPromiseLike, spawnCommandAsync } from '../windows-spawn.js'
import { Buffer } from 'node:buffer'
import { AcpStdioJsonRpcChannel } from './stdio-jsonrpc.js'
import type { SafeLogger } from '../../logging.js'
import { ACP_HISTORY_LOAD_TIMEOUT_MS } from '../history-events.js'
import { PLUGIN_VERSION } from '../../version.js'

const ACP_REQUEST_TIMEOUT_MS = 60_000
/** Full agent turns (tools + streaming) routinely exceed the short RPC budget. */
const ACP_PROMPT_TIMEOUT_MS = 10 * 60_000
const ACP_START_TIMEOUT_MS = 20_000
const MAX_SESSION_COMMANDS = 128
const MAX_STDERR_CAPTURE_BYTES = 4 * 1024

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

export type CursorAcpInbound = CursorAcpNotification | CursorAcpRequest
export type CursorAcpInboundHandler = (message: CursorAcpInbound) => void
export type CursorAcpUnavailableHandler = (code: string) => void
export type SpawnCursorAcp = (binary: string, signal?: AbortSignal) => ChildProcessWithoutNullStreams | Promise<ChildProcessWithoutNullStreams>

/** Backends that reuse this stdio client and must keep their own failure vocabulary. */
export type AcpAdapterBackend = string

export const ADAPTER_LABELS: Readonly<Record<string, string>> = Object.freeze({
  cursor: 'Cursor',
  pi: 'Pi',
  claude: 'Claude',
  hermes: 'Hermes',
  kimi: 'Kimi',
  copilot: 'Copilot',
  antigravity: 'Antigravity',
})

export interface AcpSessionRetentionOptions {
  isSessionPinned?: (id: string) => boolean
  hasOpenStream?: (id: string) => boolean
}

export interface CursorAcpOptions {
  modelBackend?: string
  /**
   * Backend that owns this process. Pi, Claude, Hermes, and custom backends reuse
   * this client, so codes and log lines must name the backend that actually failed.
   */
  backend?: AcpAdapterBackend

  args?: string[]
  cwd?: string
  /** null uses Host-local pre-authentication; undefined preserves Cursor login. */
  authenticationMethod?: string | null
  /** Optional `_meta` block attached to `initialize.params.clientCapabilities`. */
  clientCapabilitiesMeta?: Record<string, unknown>
  /** Keep `authStatus` as `'unknown'` after `initialize` until a real session call succeeds or fails auth. */
  deferAuthConfirmation?: boolean
}

export interface AcpHistoryMetadata {
  models?: unknown
  modes?: AcpSessionModes
  commands?: AcpAvailableCommand[]
}

export interface CursorAcpLike {
  isSessionLoaded?(sessionId: string): boolean
  sessionLoadToken?(sessionId: string): object | undefined
  lastHistoryMetadata?(sessionId: string): AcpHistoryMetadata | undefined
  invalidateHistoryMetadata?(sessionId: string): void
  start(): Promise<void>
  isReady(): boolean
  /** Optional Host-local preparation; never a Cursor ACP wire method. */
  prewarmSession?(cwd: string): void
  /** Optional Host-local warm idle reader for faster history loading. */
  prewarmHistory?(): void
  diagnostics?(): AcpAuthDiagnostic
  capabilities?(): AcpInitializeMetadata['agentCapabilities']
  authMethods?(): AcpAuthMethod[]
  call(method: string, params: unknown, timeoutMs?: number): Promise<unknown>
  respond(id: string | number, result: unknown): Promise<void>
  respondError(id: string | number, code: number, message: string): Promise<void>
  onInbound(handler: CursorAcpInboundHandler): () => void
  onUnavailable(handler: CursorAcpUnavailableHandler): () => void
  close(): Promise<void>
}

export class CursorAcpError extends Error {
  constructor(
    readonly code: string,
    message: string,
    options?: ErrorOptions & { authDiagnostic?: AcpAuthDiagnostic },
  ) {
    super(message, options)
    this.name = 'CursorAcpError'
    this.authDiagnostic = options?.authDiagnostic
  }
  readonly authDiagnostic?: AcpAuthDiagnostic
}

/**
 * Host-local stdio client for one Cursor CLI ACP process (`agent acp`).
 * Authorization and method policy live in the surrounding Cursor domain.
 */
export class CursorAcpClient implements CursorAcpLike {
  private process?: ChildProcessWithoutNullStreams
  private readonly inboundHandlers = new Set<CursorAcpInboundHandler>()
  private readonly unavailableHandlers = new Set<CursorAcpUnavailableHandler>()
  private stderrBytes = 0
  private ready = false
  private closed = false
  private failureNotified = false
  private startPromise?: Promise<void>
  private closePromise?: Promise<void>
  private readonly startupAbort = new AbortController()
  private readonly modelStates = new Map<string, AcpSessionModelState>()
  private readonly modelBusy = new Set<string>()
  protected isSessionBusy(sessionId: string): boolean {
    return this.modelBusy.has(sessionId)
  }

  protected evictSessionState(sessionId: string): void {
    this.modelStates.delete(sessionId)
    this.sessionCommands.delete(sessionId)
  }

  protected sessionMetadata(sessionId: string) {
    const state = this.modelStates.get(sessionId)
    return {
      models: state?.catalog(),
      modes: state?.modesCatalog(),
      commands: this.sessionCommands.get(sessionId),
    }
  }

  private readonly sessionCommands = new Map<string, AcpAvailableCommand[]>()
  private initMetadata?: AcpInitializeMetadata
  private lastAuthDiagnostic?: AcpAuthDiagnostic
  private authConfirmed = false

  /** Backend that owns this process: failure codes and log lines must name it. */
  private get backend(): AcpAdapterBackend { return this.options.backend ?? 'cursor' }
  private get adapterLabel(): string { return ADAPTER_LABELS[this.backend] ?? this.backend }
  private code(suffix: string): string { return `${this.backend.toUpperCase()}_${suffix}` }

  protected markAuthConfirmed(): void {
    this.authConfirmed = true
    this.lastAuthDiagnostic = undefined
  }

  protected recordAuthDiagnostic(diagnostic: AcpAuthDiagnostic): void {
    this.authConfirmed = false
    this.lastAuthDiagnostic = diagnostic
  }

  private readonly rpc = new AcpStdioJsonRpcChannel({
    getBackend: () => this.backend,
    getLabel: () => this.adapterLabel,
    createError: (code, message, options) => new CursorAcpError(code, message, options),
    errorCode: suffix => this.code(suffix),
    getProcess: () => this.process,
    getAuthMethods: () => this.initMetadata?.authMethods,
    onAuthDiagnostic: diagnostic => { this.recordAuthDiagnostic(diagnostic) },
    onInbound: inbound => this.handleInbound(inbound),
    onProtocolFailure: (code, cause) => this.handleProcessFailure(code, cause),
  })

  diagnostics(): AcpAuthDiagnostic {
    return buildAuthDiagnosticFromMetadata(this.backend, this.initMetadata, this.lastAuthDiagnostic, this.ready, {
      authConfirmed: this.authConfirmed,
    })
  }

  capabilities(): AcpInitializeMetadata['agentCapabilities'] {
    return this.initMetadata?.agentCapabilities ?? {}
  }

  authMethods(): AcpAuthMethod[] {
    return this.initMetadata?.authMethods ?? []
  }

  constructor(
    private readonly binary: string,
    private readonly logger?: SafeLogger,
    private readonly spawnAcp: SpawnCursorAcp = (binary, signal) => spawnCommandAsync(binary, options.args ?? ['acp'], {
      cwd: options.cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      env: process.env,
    }, signal ? { signal } : {}),
    private readonly options: CursorAcpOptions = {},
  ) {}

  start(): Promise<void> {
    if (this.closed) return Promise.reject(new CursorAcpError(this.code('CLOSED'), `The ${this.adapterLabel} domain is closed.`))
    if (this.ready) return Promise.resolve()
    this.startPromise ??= this.startOnce().finally(() => { this.startPromise = undefined })
    return this.startPromise
  }

  isReady(): boolean { return this.ready }

  async call(method: string, params: unknown, timeoutMs?: number): Promise<unknown> {
    if (!this.ready) throw new CursorAcpError(this.code('UNAVAILABLE'), `${this.adapterLabel} ACP is not ready.`)
    const backend = this.options.modelBackend ?? this.backend
    const id = isRecord(params) && typeof params.sessionId === 'string' ? params.sessionId : undefined
    if (method === 'dsh/sessionCommands') {
      return { commands: id ? [...(this.sessionCommands.get(id) ?? [])] : [] }
    }
    if (backend && (method === 'dsh/sessionModels' || method === 'dsh/selectModel')) {
      const state = id ? this.modelStates.get(id) : undefined
      if (!state || !id) throw new CursorAcpError('ACP_SESSION_NOT_LOADED', 'Load the ACP session before selecting a model.')
      if (method === 'dsh/sessionModels') return state.catalog()
      if (this.modelBusy.has(id)) throw new CursorAcpError('PROMPT_IN_PROGRESS', 'Stop the reply before changing its model.')
      const selection = params as Record<string, unknown>
      this.modelBusy.add(id)
      try {
        const result = await state.select(id, selection.model, selection.reasoningEffort,
          (method, params) => this.request(method, params, timeoutMs ?? ACP_REQUEST_TIMEOUT_MS))
        for (const handler of this.inboundHandlers) handler({ kind: 'notification', method: 'session/update',
          params: { sessionId: id, update: { sessionUpdate: 'model_selection', selected: result.selected } } })
        return result
      } finally { this.modelBusy.delete(id) }
    }
    if (backend && (method === 'dsh/sessionModes' || method === 'session/set_mode')) {
      const state = id ? this.modelStates.get(id) : undefined
      if (!state || !id) throw new CursorAcpError('ACP_SESSION_NOT_LOADED', 'Load the ACP session before changing its mode.')
      if (method === 'dsh/sessionModes') return state.modesCatalog()
      if (this.modelBusy.has(id)) throw new CursorAcpError('PROMPT_IN_PROGRESS', 'Stop the reply before changing its mode.')
      const modeId = isRecord(params) ? params.modeId : undefined
      this.modelBusy.add(id)
      try {
        const result = await state.setMode(id, modeId,
          (method, params) => this.request(method, params, timeoutMs ?? ACP_REQUEST_TIMEOUT_MS))
        for (const handler of this.inboundHandlers) handler({
          kind: 'notification',
          method: 'session/update',
          params: { sessionId: id, update: { sessionUpdate: 'current_mode_update', currentModeId: result.currentModeId } },
        })
        return result
      } finally { this.modelBusy.delete(id) }
    }
    if (backend && method === 'session/prompt' && id) {
      if (this.modelBusy.has(id)) throw new CursorAcpError('PROMPT_IN_PROGRESS', 'The ACP session is busy.')
      this.modelBusy.add(id)
      try {
        const result = await this.request(method, params, timeoutMs ?? ACP_PROMPT_TIMEOUT_MS)
        this.markAuthConfirmed()
        return result
      } finally { this.modelBusy.delete(id) }
    }
    if (method === 'session/cancel') {
      this.write({ jsonrpc: '2.0', method, params })
      return {}
    }
    const budget = timeoutMs
      ?? (method === 'session/prompt' ? ACP_PROMPT_TIMEOUT_MS
        : method === 'session/load' ? ACP_HISTORY_LOAD_TIMEOUT_MS : ACP_REQUEST_TIMEOUT_MS)
    const provisionalLoad = Boolean(backend && method === 'session/load' && id && !this.modelStates.has(id))
    if (provisionalLoad && backend && id) {
      this.modelStates.set(id, new AcpSessionModelState(backend))
    }
    let result: unknown
    try {
      result = await this.request(method, params, budget)
    } catch (error) {
      if (provisionalLoad && id) this.modelStates.delete(id)
      throw error
    }
    if (backend && (method === 'session/new' || method === 'session/load' || method === 'session/fork')) {
      const returnedId = isRecord(result) && typeof result.sessionId === 'string' ? result.sessionId : undefined
      const sessionId = method === 'session/load' ? id : returnedId
      if (!this.ready || !sessionId || (returnedId && returnedId !== sessionId)) {
        if (provisionalLoad && id) this.modelStates.delete(id)
        throw new CursorAcpError('ACP_INVALID_SESSION', 'ACP returned an invalid session.')
      }
      const state = (method === 'session/load' ? this.modelStates.get(sessionId) : undefined) ?? new AcpSessionModelState(backend)
      state.update(result)
      this.modelStates.set(sessionId, state)
      this.markAuthConfirmed()
      if (backend === 'copilot' && isRecord(result) && isRecord(result.modes)) {
        return { ...result, modes: state.modesCatalog() }
      }
    }
    return result
  }

  async respond(id: string | number, result: unknown): Promise<void> {
    this.rpc.write({ jsonrpc: '2.0', id, result })
  }

  async respondError(id: string | number, code: number, message: string): Promise<void> {
    this.rpc.write({ jsonrpc: '2.0', id, error: { code, message } })
  }

  onInbound(handler: CursorAcpInboundHandler): () => void {
    this.inboundHandlers.add(handler)
    return () => this.inboundHandlers.delete(handler)
  }

  onUnavailable(handler: CursorAcpUnavailableHandler): () => void {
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
    this.authConfirmed = false
    this.modelStates.clear()
    this.sessionCommands.clear()
    this.rpc.failPending(new CursorAcpError(this.code('CLOSED'), `${this.adapterLabel} ACP was closed.`))
    const inFlightStart = this.startPromise
    const child = this.process
    this.process = undefined
    const childExit = !canSignalChild(child)
      ? Promise.resolve()
      : new Promise<void>(resolve => {
          const timer = setTimeout(() => {
            if (canSignalChild(child)) {
              try { child.kill('SIGKILL') } catch { /* ignore already exited */ }
            }
            resolve()
          }, 2_000)
          timer.unref?.()
          child.once('exit', () => {
            clearTimeout(timer)
            resolve()
          })
          try { child.kill('SIGTERM') } catch { clearTimeout(timer); resolve() }
        })
    await Promise.all([childExit, inFlightStart?.catch(() => undefined)])
  }

  private async startOnce(): Promise<void> {
    if (this.process !== undefined) {
      throw new CursorAcpError(this.code('STARTING'), `${this.adapterLabel} ACP is already starting.`)
    }
    this.failureNotified = false
    let child: ChildProcessWithoutNullStreams
    try {
      const maybeChild = this.spawnAcp(this.binary, this.startupAbort.signal)
      child = isPromiseLike(maybeChild) ? await maybeChild : maybeChild
    } catch (error) {
      if (this.closed || this.startupAbort.signal.aborted) {
        throw new CursorAcpError(this.code('CLOSED'), `${this.adapterLabel} ACP was closed.`)
      }
      const cause = error instanceof Error ? error : new Error(String(error))
      this.handleProcessFailure(this.code('BINARY_UNAVAILABLE'), cause)
      throw new CursorAcpError(this.code('BINARY_UNAVAILABLE'), `${this.adapterLabel} ACP communication failed.`, { cause })
    }
    if (this.closed || this.startupAbort.signal.aborted) {
      child.on('error', () => undefined)
      if (canSignalChild(child)) {
        try { child.kill('SIGTERM') } catch { /* ignore already exited */ }
      }
      throw new CursorAcpError(this.code('CLOSED'), `${this.adapterLabel} ACP was closed.`)
    }
    this.process = child
    this.rpc.resetBuffer()
    this.stderrBytes = 0
    child.stdout.on('data', chunk => {
      if (this.process === child) this.rpc.consumeStdout(Buffer.from(chunk as Uint8Array))
    })
    child.stderr.on('data', chunk => {
      if (this.process !== child) return
      this.stderrBytes = Math.min(MAX_STDERR_CAPTURE_BYTES, this.stderrBytes + Buffer.byteLength(chunk))
    })
    child.on('error', error => {
      if (this.process === child) this.handleProcessFailure(this.code('BINARY_UNAVAILABLE'), error)
    })
    child.on('exit', (code, signal) => {
      if (this.process !== child) return
      this.process = undefined
      this.ready = false
      this.authConfirmed = false
      this.modelStates.clear()
      this.sessionCommands.clear()
      this.rpc.failPending(new CursorAcpError(this.code('ACP_EXITED'), `${this.adapterLabel} ACP exited unexpectedly.`))
      if (!this.closed) {
        this.logger?.warn(`${this.adapterLabel} ACP exited`, {
          code: code ?? 'none',
          signal: signal ?? 'none',
          stderrBytes: this.stderrBytes,
        })
        this.notifyUnavailable(this.code('ACP_EXITED'))
      }
    })

    try {
      const initResult = await this.request('initialize', {
        protocolVersion: 1,
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
          ...(this.options.clientCapabilitiesMeta !== undefined ? { _meta: this.options.clientCapabilitiesMeta } : {}),
        },
        clientInfo: {
          name: 'deepseek_harness_remote',
          version: PLUGIN_VERSION,
        },
      }, ACP_START_TIMEOUT_MS)
      this.initMetadata = parseInitializeMetadata(initResult)
      this.assertStarting(child)
      if (this.options.authenticationMethod !== null) {
        await this.request('authenticate', { methodId: this.options.authenticationMethod ?? 'cursor_login' }, ACP_START_TIMEOUT_MS)
      }
      this.assertStarting(child)
      this.lastAuthDiagnostic = undefined
      this.authConfirmed = this.options.deferAuthConfirmation !== true
      this.ready = true
      this.logger?.info(`${this.adapterLabel} ACP ready`)
    } catch (error) {
      this.ready = false
      this.authConfirmed = false
      this.modelStates.clear()
      this.sessionCommands.clear()
      if (this.process === child) this.process = undefined
      if (canSignalChild(child)) {
        try { child.kill('SIGTERM') } catch { /* ignore already exited */ }
      }
      if (error instanceof CursorAcpError) throw error
      throw new CursorAcpError(this.code('INITIALIZE_FAILED'), `${this.adapterLabel} ACP initialization failed.`, { cause: error })
    }
  }

  private assertStarting(child: ChildProcessWithoutNullStreams): void {
    if (this.closed) throw new CursorAcpError(this.code('CLOSED'), `${this.adapterLabel} ACP was closed.`)
    if (this.process !== child || child.exitCode !== null || child.killed) {
      throw new CursorAcpError(this.code('UNAVAILABLE'), `${this.adapterLabel} ACP is not available.`)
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
    if (inbound.kind === 'notification' && inbound.method === 'session/update' && isRecord(params) && typeof params.sessionId === 'string') {
      this.modelStates.get(params.sessionId)?.update(params.update)
      if (isRecord(params.update) && params.update.sessionUpdate === 'current_mode_update' && typeof params.update.currentModeId === 'string'
        && isDisallowedBackendMode(this.options.modelBackend ?? this.backend, params.update.currentModeId)) {
        return
      }
      if (isRecord(params.update) && params.update.sessionUpdate === 'available_commands_update') {
        this.sessionCommands.delete(params.sessionId)
        this.sessionCommands.set(params.sessionId, parseAvailableCommands(params.update))
        if (this.sessionCommands.size > MAX_SESSION_COMMANDS) {
          const oldest = this.sessionCommands.keys().next().value
          if (oldest !== undefined) this.sessionCommands.delete(oldest)
        }
      }
    }
    for (const handler of this.inboundHandlers) handler(inbound)
  }

  private handleProcessFailure(code: string, cause: Error): void {
    this.ready = false
    this.authConfirmed = false
    this.modelStates.clear()
    this.sessionCommands.clear()
    this.rpc.failPending(new CursorAcpError(code, `${this.adapterLabel} ACP communication failed.`, { cause }))
    const child = this.process
    this.process = undefined
    if (canSignalChild(child)) {
      try { child.kill('SIGTERM') } catch { /* ignore already exited */ }
    }
    this.logger?.warn(`${this.adapterLabel} ACP communication failed`, { code })
    if (!this.closed) this.notifyUnavailable(code)
  }

  private notifyUnavailable(code: string): void {
    if (this.failureNotified) return
    this.failureNotified = true
    for (const handler of this.unavailableHandlers) handler(code)
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
