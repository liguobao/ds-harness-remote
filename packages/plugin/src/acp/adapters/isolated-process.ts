import { discoverCursorWorkspaces } from '../cursor-workspaces.js'
import type { AcpAuthDiagnostic, AcpAuthMethod } from '@ds-harness-remote/protocol'
import { CursorAcpClient, CursorAcpError, type AcpHistoryMetadata, type AcpSessionRetentionOptions, type CursorAcpLike, type CursorAcpInbound, type CursorAcpInboundHandler, type CursorAcpUnavailableHandler } from './cursor-process.js'
import type { SafeLogger } from '../../logging.js'
import { AcpHistoryReaderPool } from './history-reader-pool.js'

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
  private readonly configurations = new Map<string, Record<string, any>>()
  private readonly busy = new Set<string>()
  private readonly loading = new Map<string, Promise<unknown>>()
  private readonly historyMetadata = new Map<string, AcpHistoryMetadata>()
  private readonly historyPool: AcpHistoryReaderPool<CursorAcpLike>
  constructor(private readonly binary: string, private readonly logger?: SafeLogger,
    private readonly options: { args?: string[]; cwd?: string; backend?: 'pi' | 'cursor' } & AcpSessionRetentionOptions = {},
    private readonly factory: () => CursorAcpLike = () => new CursorAcpClient(binary, logger, undefined,
      { ...options, backend: options.backend ?? 'pi', args: options.args ?? (options.backend === 'cursor' ? ['acp'] : []), authenticationMethod: options.backend === 'cursor' ? 'cursor_login' : null })) {
    this.historyPool = new AcpHistoryReaderPool<CursorAcpLike>({
      backend: () => this.backend,
      label: () => this.label,
      logger,
      createClient: () => this.factory(),
      isClosed: () => this.closed,
      canPrewarm: () => this.isReady(),
      createClosedError: () => new CursorAcpError('ACP_CLOSED', `${this.label} ACP is closed.`),
      createBusyError: () => new CursorAcpError('ACP_PROCESS_LIMIT', `A ${this.label} history read is already in progress.`),
      createTooLargeError: () => new CursorAcpError('ACP_HISTORY_TOO_LARGE', `${this.label} history exceeds the transfer limit.`),
      createInvalidSessionError: () => new CursorAcpError('ACP_INVALID_SESSION', `${this.label} returned an invalid history session.`),
      onReaderCleanup: client => {
        for (const [key, pending] of this.callbacks) {
          if (pending.client === client) this.callbacks.delete(key)
        }
      },
    })
  }

  private get backend(): 'pi' | 'cursor' { return this.options.backend ?? 'pi' }
  private get label(): string { return this.backend === 'cursor' ? 'Cursor' : 'Pi' }

  async listWorkspaces(): Promise<string[]> {
    return this.backend === 'cursor' ? discoverCursorWorkspaces() : []
  }

  async start(): Promise<void> {
    this.catalog = await this.create()
    this.catalog.onUnavailable(code => {
      this.historyPool.discardPrewarmed()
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
      const replayConfiguration: Record<string, any> = {}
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
      const sessionModes = config?.sessionModes as { currentModeId?: string; availableModes?: Array<{ id: string; name: string; description?: string }> } | undefined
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
      const config = this.configurations.get(id)!
      if (!config?.models?.availableModels?.some((item: any) => item.modelId === p.model)) {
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
          if (!this.configurations.get(id)?.modes?.availableModes?.some((item: any) => item.id === p.reasoningEffort)) throw new CursorAcpError('INVALID_MESSAGE', 'The selected model does not support this thinking level.')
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
  private sessionConfiguration(id: string, result: unknown, replayConfiguration: Record<string, any>) {
    const config = { ...(result as Record<string, any>) }
    if (config.modes && Array.isArray(config.modes.availableModes) && !config.sessionModes) {
      config.sessionModes = { ...config.modes }
    }
    this.updateConfiguration(id, { kind: 'notification', method: 'session/update', params: {
      update: { sessionUpdate: 'config_option_update', configOptions: config.configOptions },
    } }, config)
    for (const key of ['models', 'modes', 'sessionModes']) {
      if (replayConfiguration[key]) config[key] = { ...config[key], ...replayConfiguration[key] }
    }
    if (typeof replayConfiguration.sessionModeConfigId === 'string') {
      config.sessionModeConfigId = replayConfiguration.sessionModeConfigId
    }
    return config
  }

  private updateConfiguration(id: string, message: CursorAcpInbound, initial?: Record<string, any>) {
    if (message.method !== 'session/update') return
    const update = (message.params as { update?: Record<string, any> }).update
    const config = initial ?? this.configurations.get(id)
    if (!update || !config) return
    if (update.sessionUpdate === 'current_mode_update' && typeof update.currentModeId === 'string') {
      config.modes = { ...config.modes, currentModeId: update.currentModeId }
      if (config.sessionModes) config.sessionModes.currentModeId = update.currentModeId
    }
    if (update.sessionUpdate === 'config_option_update' && Array.isArray(update.configOptions)) {
      for (const option of update.configOptions) {
        if (option?.type !== 'select' || !Array.isArray(option.options)) continue
        const options = option.options.flatMap((item: any) => Array.isArray(item?.options) ? item.options : [item])
          .filter((item: any) => typeof item?.value === 'string' && typeof item?.name === 'string')
        if (option.id === 'model') config.models = { currentModelId: option.currentValue,
          availableModels: options.map((item: any) => ({ modelId: item.value, name: item.name })) }
        if (option.id === 'thought_level') config.modes = { currentModeId: option.currentValue,
          availableModes: options.map((item: any) => ({ id: item.value, name: item.name })) }
        if (option.id === 'mode' || option.category === 'mode') {
          config.sessionModeConfigId = option.id
          config.sessionModes = {
            currentModeId: option.currentValue,
            availableModes: options.map((item: any) => ({
              id: item.value,
              name: item.name,
              ...(typeof item.description === 'string' ? { description: item.description } : {}),
            })),
          }
        }
      }
    }
  }
  private models(config?: Record<string, any>) {
    const modes = config?.modes
    return { current: { provider: 'pi', model: config?.models?.currentModelId ?? '', reasoningEffort: modes?.currentModeId },
      routable: true, failures: [], groups: [{ id: 'pi', name: `${this.label}`, models: (config?.models?.availableModels ?? []).map((model: any) => ({
        id: model.modelId, name: model.name, ...(modes?.availableModes?.length ? { reasoning: { efforts: modes.availableModes.map((mode: any) => ({ id: mode.id, name: mode.name })), defaultEffort: modes.currentModeId } } : {}),
      })) }] }
  }

  /** Keeps at most one warm idle history reader outside `this.all` so the 30-session pool is unaffected. */
  prewarmHistory(): void {
    this.historyPool.prewarm()
  }

  /** A separate wrapper prevents history reads from interrupting active sessions. */
  async history(sessionId: string, cwd: string, signal?: AbortSignal): Promise<unknown[]> {
    const replayConfiguration: Record<string, any> = {}
    return this.historyPool.read(sessionId, cwd, signal, undefined, {
      onUpdate: this.backend === 'pi'
        ? message => { this.updateConfiguration(sessionId, message, replayConfiguration) }
        : undefined,
      onLoaded: async ({ reader, result }) => {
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
      },
    })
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
    const clients = this.all
    await Promise.all([
      ...[...clients].map(client => this.dispose(client)),
      this.historyPool.close(),
    ])
    this.clients.clear()
    this.configurations.clear()
    this.historyMetadata.clear()
    this.all.clear()
    this.callbacks.clear()
  }
}
