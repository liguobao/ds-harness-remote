import { Buffer } from 'node:buffer'
import { discoverCursorWorkspaces } from '../cursor-workspaces.js'
import type { AcpAuthDiagnostic, AcpAuthMethod, AcpModeOption, AcpSessionModes } from '@ds-harness-remote/protocol'
import { CursorAcpClient, CursorAcpError, type AcpHistoryMetadata, type AcpSessionRetentionOptions, type CursorAcpLike, type CursorAcpInbound, type CursorAcpInboundHandler, type CursorAcpUnavailableHandler } from './cursor-process.js'
import type { SafeLogger } from '../../logging.js'
import {
  AcpHistoryAccumulator,
  ACP_HISTORY_LOAD_TIMEOUT_MS,
  ACP_HISTORY_MAX_RAW_BYTES,
  ACP_HISTORY_MAX_RAW_UPDATES,
  acpHistoryLimitsForBackend,
} from '../history-events.js'

interface IsolatedModelOption {
  modelId: string
  name: string
}

interface IsolatedModelsState {
  currentModelId?: string
  availableModels?: IsolatedModelOption[]
}

interface IsolatedModesState {
  currentModeId?: string
  availableModes?: AcpModeOption[]
}

interface IsolatedSessionConfig {
  models?: IsolatedModelsState
  modes?: IsolatedModesState
  sessionModes?: AcpSessionModes
  sessionModeConfigId?: string
  configOptions?: unknown
}

interface RawSelectOption {
  value: string
  name: string
  description?: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isRawSelectOption(item: unknown): item is RawSelectOption {
  return isRecord(item) && typeof item.value === 'string' && typeof item.name === 'string'
}

function isModelOption(item: unknown): item is IsolatedModelOption {
  return isRecord(item) && typeof item.modelId === 'string' && typeof item.name === 'string'
}

function isModeOption(item: unknown): item is AcpModeOption {
  return isRecord(item) && typeof item.id === 'string' && typeof item.name === 'string'
}

function parseModelsState(value: unknown): IsolatedModelsState | undefined {
  if (!isRecord(value)) return undefined
  return {
    ...(typeof value.currentModelId === 'string' ? { currentModelId: value.currentModelId } : {}),
    ...(Array.isArray(value.availableModels)
      ? { availableModels: value.availableModels.filter(isModelOption).map(item => ({ modelId: item.modelId, name: item.name })) }
      : {}),
  }
}

function parseModesState(value: unknown): IsolatedModesState | undefined {
  if (!isRecord(value)) return undefined
  return {
    ...(typeof value.currentModeId === 'string' ? { currentModeId: value.currentModeId } : {}),
    ...(Array.isArray(value.availableModes)
      ? {
          availableModes: value.availableModes.filter(isModeOption).map(item => ({
            id: item.id,
            name: item.name,
            ...(typeof item.description === 'string' ? { description: item.description } : {}),
          })),
        }
      : {}),
  }
}

/** One process per session: Cursor shares model settings within a process; Pi also needs isolated wrappers. */
export class IsolatedAcpClient implements CursorAcpLike {
  private catalog?: CursorAcpLike
  private readonly clients = new Map<string, CursorAcpLike>()
  private readonly retiring = new Map<CursorAcpLike, Promise<void>>()
  private readonly closingSessions = new Map<string, Promise<void>>()
  private readonly activeCalls = new Map<CursorAcpLike, number>()
  private readonly starting = new Set<CursorAcpLike>()
  private readonly inbound = new Set<CursorAcpInboundHandler>()
  private readonly unavailable = new Set<CursorAcpUnavailableHandler>()
  private closed = false
  private readonly all = new Set<CursorAcpLike>()
  private readonly callbacks = new Map<string, { client: CursorAcpLike; id: string | number }>()
  private nextCallback = 0
  private readonly configurations = new Map<string, IsolatedSessionConfig>()
  private readonly busy = new Set<string>()
  private readonly loading = new Map<string, Promise<unknown>>()
  private readonly historyMetadata = new Map<string, AcpHistoryMetadata>()
  private historyBusy = false
  private historyStop?: () => Promise<void>
  private prewarmedHistory?: {
    client: CursorAcpLike
    ready: Promise<boolean>
    timer: ReturnType<typeof setTimeout>
    unavailable: boolean
  }
  private readonly retiringHistoryStops = new Set<Promise<void>>()
  constructor(private readonly binary: string, private readonly logger?: SafeLogger,
    private readonly options: { args?: string[]; cwd?: string; backend?: 'pi' | 'cursor' } & AcpSessionRetentionOptions = {},
    private readonly factory: () => CursorAcpLike = () => new CursorAcpClient(binary, logger, undefined,
      { ...options, backend: options.backend ?? 'pi', args: options.args ?? (options.backend === 'cursor' ? ['acp'] : []), authenticationMethod: options.backend === 'cursor' ? 'cursor_login' : null })) {}

  private get backend(): 'pi' | 'cursor' { return this.options.backend ?? 'pi' }
  private get label(): string { return this.backend === 'cursor' ? 'Cursor' : 'Pi' }

  async listWorkspaces(): Promise<string[]> {
    return this.backend === 'cursor' ? discoverCursorWorkspaces() : []
  }

  async start(): Promise<void> {
    this.catalog = await this.create()
    this.catalog.onUnavailable(code => {
      this.discardPrewarmedHistory()
      for (const handler of this.unavailable) handler(code)
    })
  }
  isReady(): boolean { return !this.closed && this.catalog?.isReady() === true }
  diagnostics(): AcpAuthDiagnostic {
    return this.catalog?.diagnostics?.() ?? { authStatus: this.isReady() ? 'authenticated' : 'unknown' }
  }
  capabilities() {
    return this.catalog?.capabilities?.() ?? {}
  }
  authMethods(): AcpAuthMethod[] {
    return this.catalog?.authMethods?.() ?? []
  }
  private async create(): Promise<CursorAcpLike> {
    if (this.closed) throw new CursorAcpError('ACP_CLOSED', `${this.label} ACP is closed.`)
    while (this.all.size >= 31) {
      await (this.retiring.size > 0 ? Promise.race(this.retiring.values()) : this.evictIdleSession())
      if (this.closed) throw new CursorAcpError('ACP_CLOSED', `${this.label} ACP is closed.`)
    }
    const client = this.factory()
    this.starting.add(client)
    this.all.add(client)
    try {
      await client.start()
      if (this.closed) throw new CursorAcpError('ACP_CLOSED', `${this.label} ACP is closed.`)
      return client
    } catch (error) { await this.dispose(client); throw error }
    finally { this.starting.delete(client) }
  }
  isSessionLoaded(id: string): boolean {
    return this.clients.has(id)
  }

  sessionLoadToken(id: string): object | undefined {
    return this.clients.get(id)
  }

  lastHistoryMetadata(id: string): AcpHistoryMetadata | undefined {
    return this.historyMetadata.get(id)
  }

  invalidateHistoryMetadata(id: string): void {
    this.historyMetadata.delete(id)
  }

  private touchSession(id: string, client: CursorAcpLike): void {
    if (this.clients.get(id) !== client) return
    this.clients.delete(id)
    this.clients.set(id, client)
  }

  private evictIdleSession(): Promise<void> {
    let victim: [string, CursorAcpLike] | undefined
    for (const entry of this.clients) {
      const [id, client] = entry
      if (this.busy.has(id) || this.loading.has(id) || this.activeCalls.has(client) || this.options.isSessionPinned?.(id)
        || [...this.callbacks.values()].some(pending => pending.client === client)) continue
      victim ??= entry
      if (!this.options.hasOpenStream?.(id)) {
        victim = entry
        break
      }
    }
    if (!victim) throw new CursorAcpError('ACP_PROCESS_LIMIT', `Too many ${this.label} ACP sessions are active.`)
    const [id, client] = victim
    this.clients.delete(id)
    this.configurations.delete(id)
    const closing = this.dispose(client).finally(() => { this.closingSessions.delete(id) })
    this.closingSessions.set(id, closing)
    return closing
  }

  async call(method: string, params: unknown, timeoutMs?: number): Promise<unknown> {
    const p = params as Record<string, unknown>
    if (method === 'session/load' && typeof p.sessionId === 'string') {
      const previous = this.loading.get(p.sessionId)
      if (previous) return previous
      const promise = this.callOnce(method, params, timeoutMs)
      this.loading.set(p.sessionId, promise)
      try { return await promise } finally { this.loading.delete(p.sessionId) }
    }
    const client = typeof p.sessionId === 'string' ? this.clients.get(p.sessionId) : undefined
    if (!client) return this.callOnce(method, params, timeoutMs)
    this.activeCalls.set(client, (this.activeCalls.get(client) ?? 0) + 1)
    try {
      return await this.callOnce(method, params, timeoutMs)
    } finally {
      const remaining = (this.activeCalls.get(client) ?? 1) - 1
      if (remaining) this.activeCalls.set(client, remaining)
      else this.activeCalls.delete(client)
    }
  }
  private async callOnce(method: string, params: unknown, timeoutMs?: number): Promise<unknown> {
    const p = params as Record<string, unknown>
    if (method === 'session/list') return this.catalog!.call(method, params, timeoutMs)
    if (method === 'session/new' || method === 'session/load') {
      const known = typeof p.sessionId === 'string' ? this.clients.get(p.sessionId) : undefined
      // Loading a live session must not restart or cancel an in-flight turn.
      if (known) {
        this.touchSession(p.sessionId as string, known)
        return { sessionId: p.sessionId }
      }
      const closing = typeof p.sessionId === 'string' ? this.closingSessions.get(p.sessionId) : undefined
      if (closing) await closing
      const client = await this.create()
      let boundId = typeof p.sessionId === 'string' ? p.sessionId : undefined
      const queued: CursorAcpInbound[] = []
      let replaying = method === 'session/load'
      const replayConfiguration: IsolatedSessionConfig = {}
      const receive = (message: CursorAcpInbound) => {
        // Initial load replays history, not a live turn. Keep only configuration
        // state and reject callbacks before this wrapper has a committed session.
        if (replaying) {
          if (message.kind === 'request') {
            void client.respondError(message.id, -32600, `${this.label} session is not loaded.`).catch(() => undefined)
          } else if ((message.params as { sessionId?: string } | undefined)?.sessionId === boundId) {
            this.updateConfiguration(boundId!, message, replayConfiguration)
          }
          return
        }
        const incomingId = (message.params as { sessionId?: string } | undefined)?.sessionId
        if (!boundId) { if (queued.length < 200) queued.push(message); return }
        if (incomingId !== boundId || this.clients.get(boundId) !== client) return
        if (message.method === 'session/update') this.touchSession(boundId, client)
        this.updateConfiguration(boundId, message)
        if (message.kind === 'request') {
          const id = `${this.backend}-callback:${++this.nextCallback}`
          this.callbacks.set(id, { client, id: message.id })
          message = { ...message, id }
        }
        for (const handler of this.inbound) handler(message)
      }
      client.onInbound(receive)
      client.onUnavailable(() => {
        if (boundId && this.clients.get(boundId) === client) { this.clients.delete(boundId); this.configurations.delete(boundId) }
        void this.dispose(client).catch(() => undefined)
      })
      try {
        const result = await client.call(method, params, timeoutMs)
        const id = method === 'session/load' ? p.sessionId : (result as Record<string, unknown>).sessionId
        if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,240}$/.test(id) || this.clients.has(id) || this.closed
          || (method === 'session/load' && typeof (result as Record<string, unknown>).sessionId === 'string' && (result as Record<string, unknown>).sessionId !== id)) throw new CursorAcpError('ACP_INVALID_SESSION', `${this.label} returned an invalid session.`)
        this.clients.set(id, client)
        this.historyMetadata.delete(id)
        this.configurations.set(id, this.sessionConfiguration(id, result, replayConfiguration))
        boundId = id
        replaying = false
        for (const message of queued) receive(message)
        return { ...(result as object), sessionId: id }
      } catch (error) { await this.dispose(client); throw error }
    }
    const client = this.clients.get(String(p.sessionId))
    if (!client) throw new CursorAcpError('ACP_SESSION_NOT_LOADED', `Load the ${this.label} session before using it.`)
    const id = String(p.sessionId)
    this.touchSession(id, client)
    if (method === 'dsh/sessionCommands') return client.call(method, params, timeoutMs)
    if (method === 'dsh/sessionModes' || method === 'session/set_mode') {
      if (this.backend === 'cursor') return client.call(method, params, timeoutMs)
      const config = this.configurations.get(id)
      const sessionModes = config?.sessionModes
      if (method === 'dsh/sessionModes') {
        return sessionModes ?? { availableModes: [] }
      }
      if (this.busy.has(id)) throw new CursorAcpError('PROMPT_IN_PROGRESS', `Stop the ${this.label} reply before changing its mode.`)
      const modeId = typeof p.modeId === 'string' ? p.modeId : undefined
      if (!modeId || !sessionModes?.availableModes?.some(item => item.id === modeId)) {
        throw new CursorAcpError('INVALID_MESSAGE', `The selected ${this.label} mode is unavailable.`)
      }
      this.busy.add(id)
      try {
        if (typeof config?.sessionModeConfigId === 'string') {
          await client.call('session/set_config_option', {
            sessionId: id,
            configId: config.sessionModeConfigId,
            value: modeId,
          }, timeoutMs)
        } else {
          await client.call('session/set_mode', { sessionId: id, modeId }, timeoutMs)
        }
        if (config?.sessionModes) config.sessionModes.currentModeId = modeId
        return { currentModeId: modeId }
      } finally { this.busy.delete(id) }
    }
    if (this.backend === 'cursor' && (method === 'dsh/sessionModels' || method === 'dsh/selectModel')) return client.call(method, params, timeoutMs)
    if (method === 'dsh/sessionModels') return this.models(this.configurations.get(id))
    if (method === 'dsh/selectModel') {
      if (this.busy.has(id)) throw new CursorAcpError('PROMPT_IN_PROGRESS', `Stop the ${this.label} reply before changing its model.`)
      const config = this.configurations.get(id)
      if (!config?.models?.availableModels?.some(item => item.modelId === p.model)) {
        throw new CursorAcpError('INVALID_MESSAGE', `The ${this.label} model is not available.`)
      }
      this.busy.add(id)
      try {
        if (config.models.currentModelId !== p.model) {
          const modelResult = await client.call('session/set_config_option', { sessionId: id, configId: 'model', value: p.model })
          this.updateConfiguration(id, { kind: 'notification', method: 'session/update', params: { update: { sessionUpdate: 'config_option_update', configOptions: (modelResult as { configOptions?: unknown }).configOptions } } })
          if (this.configurations.get(id)?.models?.currentModelId !== p.model) throw new CursorAcpError('ACP_MODEL_NOT_CONFIRMED', `${this.label} did not confirm the model change.`)
        }
        if (p.reasoningEffort !== undefined) {
          if (!this.configurations.get(id)?.modes?.availableModes?.some(item => item.id === p.reasoningEffort)) throw new CursorAcpError('INVALID_MESSAGE', 'The selected model does not support this thinking level.')
          const thinkingResult = await client.call('session/set_config_option', { sessionId: id, configId: 'thought_level', value: p.reasoningEffort })
          this.updateConfiguration(id, { kind: 'notification', method: 'session/update', params: { update: { sessionUpdate: 'config_option_update', configOptions: (thinkingResult as { configOptions?: unknown }).configOptions } } })
          if (this.configurations.get(id)?.modes?.currentModeId !== p.reasoningEffort) throw new CursorAcpError('ACP_MODEL_NOT_CONFIRMED', `${this.label} did not confirm the thinking change.`)
        }
        return { selected: this.models(this.configurations.get(id)).current }
      } finally { this.busy.delete(id) }
    }
    if (method === 'session/prompt') {
      if (this.busy.has(id)) throw new CursorAcpError('PROMPT_IN_PROGRESS', `The ${this.label} session is busy.`)
      this.busy.add(id)
      try { return await client.call(method, params, timeoutMs) } finally { this.busy.delete(id) }
    }
    return client.call(method, params, timeoutMs)
  }
  private sessionConfiguration(id: string, result: unknown, replayConfiguration: IsolatedSessionConfig): IsolatedSessionConfig {
    const raw = isRecord(result) ? result : {}
    const parsedModels = parseModelsState(raw.models)
    const parsedModes = parseModesState(raw.modes)
    const parsedSessionModes = parseModesState(raw.sessionModes)
    const config: IsolatedSessionConfig = {
      ...(parsedModels ? { models: parsedModels } : {}),
      ...(parsedModes ? { modes: parsedModes } : {}),
      ...(parsedSessionModes && Array.isArray(parsedSessionModes.availableModes)
        ? {
            sessionModes: {
              ...(parsedSessionModes.currentModeId !== undefined ? { currentModeId: parsedSessionModes.currentModeId } : {}),
              availableModes: parsedSessionModes.availableModes,
            },
          }
        : {}),
      ...(typeof raw.sessionModeConfigId === 'string' ? { sessionModeConfigId: raw.sessionModeConfigId } : {}),
      ...(raw.configOptions !== undefined ? { configOptions: raw.configOptions } : {}),
    }
    if (config.modes && Array.isArray(config.modes.availableModes) && !config.sessionModes) {
      config.sessionModes = {
        ...(config.modes.currentModeId !== undefined ? { currentModeId: config.modes.currentModeId } : {}),
        availableModes: config.modes.availableModes,
      }
    }
    this.updateConfiguration(id, { kind: 'notification', method: 'session/update', params: {
      update: { sessionUpdate: 'config_option_update', configOptions: config.configOptions },
    } }, config)
    if (replayConfiguration.models) config.models = { ...config.models, ...replayConfiguration.models }
    if (replayConfiguration.modes) config.modes = { ...config.modes, ...replayConfiguration.modes }
    if (replayConfiguration.sessionModes) config.sessionModes = { ...config.sessionModes, ...replayConfiguration.sessionModes }
    if (typeof replayConfiguration.sessionModeConfigId === 'string') {
      config.sessionModeConfigId = replayConfiguration.sessionModeConfigId
    }
    return config
  }

  private updateConfiguration(id: string, message: CursorAcpInbound, initial?: IsolatedSessionConfig) {
    if (message.method !== 'session/update') return
    const rawUpdate = isRecord(message.params) ? message.params.update : undefined
    const update = isRecord(rawUpdate) ? rawUpdate : undefined
    const config = initial ?? this.configurations.get(id)
    if (!update || !config) return
    if (update.sessionUpdate === 'current_mode_update' && typeof update.currentModeId === 'string') {
      config.modes = { ...config.modes, currentModeId: update.currentModeId }
      if (config.sessionModes) config.sessionModes.currentModeId = update.currentModeId
    }
    if (update.sessionUpdate === 'config_option_update' && Array.isArray(update.configOptions)) {
      for (const option of update.configOptions) {
        if (!isRecord(option) || option.type !== 'select' || !Array.isArray(option.options)) continue
        const options = option.options
          .flatMap((item): unknown[] => (isRecord(item) && Array.isArray(item.options) ? item.options : [item]))
          .filter(isRawSelectOption)
        const currentValue = typeof option.currentValue === 'string' ? option.currentValue : undefined
        if (option.id === 'model') config.models = { currentModelId: currentValue,
          availableModels: options.map(item => ({ modelId: item.value, name: item.name })) }
        if (option.id === 'thought_level') config.modes = { currentModeId: currentValue,
          availableModes: options.map(item => ({ id: item.value, name: item.name })) }
        if (option.id === 'mode' || option.category === 'mode') {
          if (typeof option.id === 'string') config.sessionModeConfigId = option.id
          config.sessionModes = {
            currentModeId: currentValue,
            availableModes: options.map(item => ({
              id: item.value,
              name: item.name,
              ...(typeof item.description === 'string' ? { description: item.description } : {}),
            })),
          }
        }
      }
    }
  }
  private models(config?: IsolatedSessionConfig) {
    const modes = config?.modes
    return { current: { provider: 'pi', model: config?.models?.currentModelId ?? '', reasoningEffort: modes?.currentModeId },
      routable: true, failures: [], groups: [{ id: 'pi', name: `${this.label}`, models: (config?.models?.availableModels ?? []).map(model => ({
        id: model.modelId, name: model.name, ...(modes?.availableModes?.length ? { reasoning: { efforts: modes.availableModes.map(mode => ({ id: mode.id, name: mode.name })), defaultEffort: modes.currentModeId } } : {}),
      })) }] }
  }

  /** Keeps at most one warm idle history reader outside `this.all` so the 30-session pool is unaffected. */
  prewarmHistory(): void {
    if (this.closed || !this.isReady() || this.historyBusy || this.prewarmedHistory !== undefined) return
    if (this.retiringHistoryStops.size > 0) {
      void Promise.all(this.retiringHistoryStops).then(() => this.prewarmHistory())
      return
    }
    const client = this.factory()
    const timer = setTimeout(() => {
      if (this.prewarmedHistory === entry) this.discardPrewarmedHistory()
    }, 60_000)
    timer.unref?.()
    const entry = {
      client,
      ready: Promise.resolve(false),
      timer,
      unavailable: false,
    }
    client.onUnavailable(() => {
      entry.unavailable = true
      if (this.prewarmedHistory === entry) this.discardPrewarmedHistory()
    })
    entry.ready = client.start().then(
      () => !entry.unavailable && !this.closed && client.isReady(),
      () => {
        entry.unavailable = true
        if (this.prewarmedHistory === entry) this.discardPrewarmedHistory()
        return false
      },
    )
    this.prewarmedHistory = entry
  }

  private claimPrewarmedHistory() {
    const entry = this.prewarmedHistory
    if (!entry) return undefined
    this.prewarmedHistory = undefined
    clearTimeout(entry.timer)
    return entry
  }

  private discardPrewarmedHistory(): void {
    const entry = this.claimPrewarmedHistory()
    if (!entry) return
    entry.unavailable = true
    this.retireHistoryStop(() => entry.client.close())
  }

  private retireHistoryStop(stop: () => Promise<void>): void {
    const promise = stop().catch(() => undefined).finally(() => {
      this.retiringHistoryStops.delete(promise)
    })
    this.retiringHistoryStops.add(promise)
  }

  /** A separate wrapper prevents history reads from interrupting active sessions. */
  async history(sessionId: string, cwd: string, signal?: AbortSignal): Promise<unknown[]> {
    signal?.throwIfAborted()
    if (this.closed) throw new CursorAcpError('ACP_CLOSED', `${this.label} ACP is closed.`)
    if (this.historyBusy) throw new CursorAcpError('ACP_PROCESS_LIMIT', `A ${this.label} history read is already in progress.`)
    this.historyBusy = true
    let currentStop: (() => Promise<void>) | undefined
    const makeStop = (target: CursorAcpLike) => {
      let stopping: Promise<void> | undefined
      return () => stopping ??= target.close()
    }
    const onAbort = () => { void currentStop?.().catch(() => undefined) }
    this.historyStop = () => currentStop?.() ?? Promise.resolve()
    signal?.addEventListener('abort', onAbort, { once: true })
    let client: CursorAcpLike | undefined
    let unsubscribe: (() => void) | undefined
    const accumulator = new AcpHistoryAccumulator(sessionId, this.backend, acpHistoryLimitsForBackend(this.backend))
    let rawBytes = 0
    let rawCount = 0
    let overflow = false
    try {
      while (this.retiringHistoryStops.size > 0) {
        await Promise.race(this.retiringHistoryStops)
        signal?.throwIfAborted()
        if (this.closed) throw new CursorAcpError('ACP_CLOSED', `${this.label} ACP is closed.`)
      }
      const claimed = this.claimPrewarmedHistory()
      if (claimed) {
        currentStop = makeStop(claimed.client)
        const ok = await claimed.ready
        signal?.throwIfAborted()
        if (this.closed) throw new CursorAcpError('ACP_CLOSED', `${this.label} ACP is closed.`)
        if (ok && !claimed.unavailable && claimed.client.isReady()) {
          client = claimed.client
        } else {
          await currentStop()
          currentStop = undefined
          signal?.throwIfAborted()
          if (this.closed) throw new CursorAcpError('ACP_CLOSED', `${this.label} ACP is closed.`)
        }
      }
      if (!client) {
        const fresh = this.factory()
        currentStop = makeStop(fresh)
        await fresh.start()
        signal?.throwIfAborted()
        if (this.closed) throw new CursorAcpError('ACP_CLOSED', `${this.label} ACP is closed.`)
        client = fresh
      }
      const reader = client
      const stopReader = currentStop!
      const replayConfiguration: IsolatedSessionConfig = {}
      unsubscribe = reader.onInbound(message => {
        if (message.kind === 'request') {
          void reader.respondError(message.id, -32601, 'History reader does not support requests.').catch(() => undefined)
          return
        }
        if (message.method !== 'session/update'
          || (message.params as { sessionId?: string } | null)?.sessionId !== sessionId
          || overflow) return
        rawCount++
        rawBytes += Buffer.byteLength(JSON.stringify(message))
        if (rawBytes > ACP_HISTORY_MAX_RAW_BYTES || rawCount > ACP_HISTORY_MAX_RAW_UPDATES || !accumulator.push(message)) {
          overflow = true
          void stopReader().catch(() => undefined)
        } else if (this.backend === 'pi') {
          this.updateConfiguration(sessionId, message, replayConfiguration)
        }
      })
      const result = await reader.call('session/load', { sessionId, cwd, mcpServers: [] }, ACP_HISTORY_LOAD_TIMEOUT_MS)
      signal?.throwIfAborted()
      if (this.closed) throw new CursorAcpError('ACP_CLOSED', `${this.label} ACP was closed.`)
      const loadedId = (result as { sessionId?: unknown } | null)?.sessionId
      if (loadedId !== undefined && loadedId !== sessionId) throw new CursorAcpError('ACP_INVALID_SESSION', `${this.label} returned an invalid history session.`)
      if (overflow) throw new CursorAcpError('ACP_HISTORY_TOO_LARGE', `${this.label} history exceeds the transfer limit.`)
      const folded = accumulator.finish()
      if (folded.overflow) throw new CursorAcpError('ACP_HISTORY_TOO_LARGE', `${this.label} history exceeds the transfer limit.`)
      if (folded.truncated) {
        this.logger?.info(`${this.label} history truncated to recent turns within transfer budget`, {
          retainedEvents: folded.events.length,
        })
      }
      const params = { sessionId }
      const piConfig = this.backend === 'pi' ? this.sessionConfiguration(sessionId, result, replayConfiguration) : undefined
      const [models, modes, commands] = await Promise.all([
        piConfig ? (piConfig.models ? this.models(piConfig) : undefined) : reader.call('dsh/sessionModels', params).catch(() => undefined),
        piConfig ? piConfig.sessionModes : reader.call('dsh/sessionModes', params).catch(() => undefined),
        reader.call('dsh/sessionCommands', params).catch(() => undefined),
      ])
      signal?.throwIfAborted()
      if (!this.closed) {
        this.historyMetadata.delete(sessionId)
        this.historyMetadata.set(sessionId, {
          ...(models && typeof models === 'object' ? { models } : {}),
          ...(Array.isArray((modes as AcpHistoryMetadata['modes'])?.availableModes)
            ? { modes: modes as AcpHistoryMetadata['modes'] } : {}),
          ...(Array.isArray((commands as { commands?: unknown })?.commands)
            ? { commands: (commands as { commands: AcpHistoryMetadata['commands'] }).commands } : {}),
        })
        if (this.historyMetadata.size > 64) {
          const oldest = this.historyMetadata.keys().next().value
          if (oldest !== undefined) this.historyMetadata.delete(oldest)
        }
      }
      return folded.events
    } catch (error) {
      signal?.throwIfAborted()
      if (overflow) throw new CursorAcpError('ACP_HISTORY_TOO_LARGE', `${this.label} history exceeds the transfer limit.`)
      throw error
    } finally {
      signal?.removeEventListener('abort', onAbort)
      unsubscribe?.()
      if (client) {
        for (const [key, pending] of this.callbacks) if (pending.client === client) this.callbacks.delete(key)
      }
      const stop = currentStop
      try {
        if (stop) this.retireHistoryStop(stop)
      } finally {
        this.historyStop = undefined
        this.historyBusy = false
      }
    }
  }
  async respond(id: string | number, result: unknown): Promise<void> {
    const pending = this.callbacks.get(String(id))
    if (!pending) throw new CursorAcpError('ACP_CALLBACK_NOT_FOUND', `The ${this.label} callback is unavailable.`)
    this.callbacks.delete(String(id)); await pending.client.respond(pending.id, result)
  }
  async respondError(id: string | number, code: number, message: string): Promise<void> {
    const pending = this.callbacks.get(String(id))
    if (!pending) return
    this.callbacks.delete(String(id)); await pending.client.respondError(pending.id, code, message)
  }
  onInbound(handler: CursorAcpInboundHandler): () => void { this.inbound.add(handler); return () => this.inbound.delete(handler) }
  onUnavailable(handler: CursorAcpUnavailableHandler): () => void { this.unavailable.add(handler); return () => this.unavailable.delete(handler) }
  private dispose(client: CursorAcpLike): Promise<void> {
    const pending = this.retiring.get(client)
    if (pending) return pending
    const closing = Promise.resolve().then(() => client.close()).then(() => {
      this.all.delete(client)
      for (const [key, pending] of this.callbacks) if (pending.client === client) this.callbacks.delete(key)
    }).finally(() => { this.retiring.delete(client) })
    this.retiring.set(client, closing)
    return closing
  }
  async close(): Promise<void> {
    this.closed = true
    this.discardPrewarmedHistory()
    const clients = this.all
    await Promise.all([
      ...[...clients].map(client => this.dispose(client)),
      this.historyStop?.(),
      ...this.retiringHistoryStops,
    ])
    this.clients.clear()
    this.configurations.clear()
    this.historyMetadata.clear()
    this.all.clear()
    this.callbacks.clear()
  }
}
