import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import type {
  HarnessApiTransferChunkParams,
  HarnessApiTransferCommitResult,
  HarnessApiTransferOpenParams,
  HarnessApiTransferReadParams,
  HarnessApiTransferReadResult,
  HarnessRemoteCallParams,
  HarnessRemoteFrameData,
  HarnessRemoteStreamClosedData,
  HarnessRemoteStreamOpenParams,
} from '@ds-harness-remote/protocol'
import {
  createEvent,
  encodeMessage,
  HARNESS_API_TRANSFER_CHUNK_BYTES,
  MAX_ACTIVE_TRANSFERS_PER_DIRECTION,
  MAX_HARNESS_API_TRANSFER_BYTES,
  MAX_SECURE_MESSAGE_BYTES,
  TRANSFER_IDLE_MS,
} from '@ds-harness-remote/protocol'
import { z } from 'zod'
import type { CodexWorkspaceBridge } from './codex-workspace-bridge.js'
import { compactHistory } from './compact-history.js'
import { publishWithEncoded } from './encoded-message.js'
import {
  extractHarnessTurnId,
  isCompactSnapshot,
  isJsonRecord,
  isRecord,
  journalSessionId,
  mapHarnessTurnEndOutcome,
  parseStrictArgsEnvelope,
  record,
  requiresLocalCuaConsent,
  typertArgsEnvelope,
} from './harness-remote-bridge-helpers.js'
import {
  allowedEndpoints,
  assertStreamEndpointAllowed,
  assertUnaryEndpointAllowed,
  callSchema,
  checkCardAction,
  checkPluginManagement,
  createScheduleRecord,
  DEFAULT_CALL_TIMEOUT_MS,
  dispatchCommandForHost,
  dispatchWithEndpointFallback,
  handleDirectoryCreate,
  isSettingsMutationEndpoint,
  listDirectoryFallback,
  normalizeSessionAttachmentPayload,
  postProcessGatewayResult,
  prepareSessionCreate,
  prepareWorkspaceCreate,
  resolveCallTimeoutMs,
  SESSION_LIST_INVALIDATING_ENDPOINTS,
  SESSION_LIST_INVALIDATING_EVENTS,
  streamCloseSchema,
  streamOpenSchema,
  validateAndSanitizeDsBotCall,
  validateSettingsMutation,
  type HarnessForwardedEventsObserver,
  type ScheduleCreateService,
  type ValidatedDsBotBody,
} from './harness-remote-bridge-rpc.js'
import {
  isBinary,
  isCompleteWorkspaceRead,
  locatedFilePayload,
  normalizeWorkspaceChangesPayload,
  normalizeWorkspaceRequestPayload,
  WorkspaceFileGuard,
  workspaceFilePayload,
  type NativeWorkspaceResolver,
  type WorkspaceFileScopeService,
  type WorkspaceReadTransportInfo,
} from './harness-remote-bridge-workspace-guard.js'
import { hasWorkspaceLocation } from './harness-version.js'
import type { HiveHost } from './hive/host.js'
import { NotLive } from './hive/not-live.js'
import type { SafeLogger } from './logging.js'
import { isMessageFilePath, MessageFileAttachments, type MessageFileAttachment } from './message-file-attachment.js'
import { isAdditionalRemoteRpcEndpointAllowed } from './remote-rpc-allowlist.js'
import { RpcError } from './rpc-router.js'
import { workspaceFileFailure, workspaceFileFailureReason } from './safe-error.js'
import { extractSessionIdFromGatewayPayload } from './session-history-cache.js'
import {
  isDefaultSessionListPayload,
  type HostSessionListCache,
  type ReadArchivedSessionIds,
  type SessionListLookupResult,
} from './session-list-cache.js'
import { TerminalCarrierCompat, usesDuplexTerminal } from './terminal-carrier-compat.js'
import { TerminalPolicy, TERMINAL_CALLS, TERMINAL_STREAMS } from './terminal-policy.js'
import type { LocalTypertGateway, TypertRpcResult } from './typert-gateway-contract.js'
import { createTransferSchemas, PeerTransferStore } from './virtual-peer-transfer.js'
import { WorkspaceDownloadPeer } from './workspace-download-peer.js'
import { workspaceUploadMaxBytes } from './workspace-transfer-limits.js'
import { raceTurnStarting, type TurnDiffLifecycleObserver } from './workspace-turn-diff.js'

export { filterSessionListProjections } from './session-list-cache.js'
export {
  dispatchCommandForHost,
  HARNESS_REMOTE_ALLOWLIST,
  type HarnessForwardedEventsObserver,
  type ScheduleCreateRequest,
  type ScheduleCreateService,
} from './harness-remote-bridge-rpc.js'
export {
  WORKSPACE_FILE_READ_ENDPOINTS,
  type NativeWorkspaceResolver,
  type WorkspaceFileScopeLike,
  type WorkspaceFileScopeRoot,
  type WorkspaceFileScopeService,
} from './harness-remote-bridge-workspace-guard.js'

type PublishRemoteFrame = (
  event: 'harness.remote.frame' | 'harness.remote.stream.closed',
  data: HarnessRemoteFrameData | HarnessRemoteStreamClosedData,
) => Promise<void>

interface ActiveRemoteStream {
  hive?: boolean
  controller: AbortController
}

interface PreparedDomainCall {
  params: HarnessRemoteCallParams
  validatedDsBotBody?: ValidatedDsBotBody
  clientHostId?: string
}

interface PumpFrameState {
  eventClientId?: string
  followSessionId?: string
}

const {
  open: transferOpenSchema,
  chunk: transferChunkSchema,
  id: transferIdSchema,
  read: transferReadSchema,
} = createTransferSchemas(MAX_HARNESS_API_TRANSFER_BYTES)

const MAX_ACTIVE_STREAMS = 64
const MAX_ACTIVE_TRANSFERS = MAX_ACTIVE_TRANSFERS_PER_DIRECTION

/** Host-side adapter from the encrypted peer channel to the official alpha Gateway carrier. */
export class HarnessRemoteBridge {
  compactHistoryEnabled = false
  filterHistoryTools = false
  private readonly lifetime = new AbortController()
  readonly workspaceDownloads = new WorkspaceDownloadPeer(
    (endpoint, args) => this.call({ endpoint: `workspaceFiles/${endpoint}`, payload: { args } }, true, { additional: false }),
    () => workspaceUploadMaxBytes(this.workspaceReadTransport?.mode?.(), this.workspaceReadTransport?.member?.(), this.workspaceReadTransport?.maxUploadBytes?.()),
    (office, args) => this.call({ endpoint: office + '/render', payload: { args: { ...args, priority: 'foreground' } } }, true, { additional: false }),
  )
  private readonly streams = new Map<string, ActiveRemoteStream>()
  private readonly transfers = new PeerTransferStore({
    label: 'Harness Remote',
    chunkBytes: HARNESS_API_TRANSFER_CHUNK_BYTES,
    maxBytes: MAX_HARNESS_API_TRANSFER_BYTES,
    maxActiveTransfers: MAX_ACTIVE_TRANSFERS,
    idleMs: TRANSFER_IDLE_MS,
    deleteOnFinalRead: false,
  })
  private readonly messageFiles = new MessageFileAttachments()
  private readonly workspaceGuard: WorkspaceFileGuard
  private warnedMissingRemoteEvents = false
  private readonly terminalCarrier: TerminalCarrierCompat | undefined

  constructor(
    private readonly gateway: LocalTypertGateway,
    private readonly publish: PublishRemoteFrame,
    private readonly logger?: SafeLogger,
    private readonly harnessVersion?: string,
    private readonly terminal = new TerminalPolicy(() => false, '', new Map()),
    private readonly codexWorkspace?: CodexWorkspaceBridge,
    resolveWorkspaceRoot?: NativeWorkspaceResolver,
    private readonly schedule?: ScheduleCreateService,
    private readonly uploadAttachment?: (body: unknown) => Promise<unknown>,
    attachmentHostPath?: (ref: MessageFileAttachment) => string | undefined,
    private readonly forwardedEventsObserver?: HarnessForwardedEventsObserver,
    private readonly sessionListCache?: HostSessionListCache,
    private readonly turnDiff?: TurnDiffLifecycleObserver,
    private readonly workspaceReadTransport?: WorkspaceReadTransportInfo,
    private readonly readArchivedSessionIds?: ReadArchivedSessionIds,
    private hive?: HiveHost,
    private readonly additionalAllowedEndpoints?: () => Pick<ReadonlySet<string>, 'has'>,
    private readonly remoteSettingsEntryId?: string,
    private readonly botAllowed?: () => boolean,
    /** Lazily reads DSH 0.4 `workspaceFiles`; absent on older Hosts or compositions without it. */
    resolveWorkspaceFileScopes?: () => WorkspaceFileScopeService | undefined,
  ) {
    this.terminalCarrier = usesDuplexTerminal(harnessVersion) ? new TerminalCarrierCompat(gateway) : undefined
    this.workspaceGuard = new WorkspaceFileGuard({
      gateway,
      messageFiles: this.messageFiles,
      harnessVersion,
      codexWorkspace,
      resolveWorkspaceRoot,
      attachmentHostPath,
      workspaceReadTransport,
      resolveWorkspaceFileScopes,
    })
  }

  onDispose(dispose: () => void): void {
    this.lifetime.signal.addEventListener('abort', dispose, { once: true })
  }

  setHive(next: HiveHost | undefined): void {
    if (this.hive === next) return
    const previous = this.hive
    this.hive = next
    for (const stream of this.streams.values()) if (stream.hive) stream.controller.abort('hive-disabled')
    previous?.disable()
  }

  async call(input: unknown, binaryWorkspaceRead = false, options?: { additional?: boolean }): Promise<TypertRpcResult> {
    const rawParams = callSchema.parse(input) as HarnessRemoteCallParams
    if (rawParams.compactSessionList && (rawParams.endpoint !== 'session/list' || !isDefaultSessionListPayload(rawParams.payload))) {
      throw new RpcError('INVALID_MESSAGE', 'compactSessionList requires a default session/list request.')
    }
    if (rawParams.archivedFilter !== undefined && rawParams.endpoint !== 'session/list') {
      throw new RpcError('INVALID_MESSAGE', 'archivedFilter is only supported for session/list.')
    }

    const fastResult = await this.tryFastPathCall(rawParams, binaryWorkspaceRead, options)
    if (fastResult !== undefined) return fastResult

    const prepared = await this.validateAndPrepareDomainCall(rawParams)
    let params = prepared.params
    const reservation = params.endpoint.startsWith('terminal/') ? this.terminal.check(params.endpoint, params.payload) : undefined

    const codexResult = await this.tryCodexCall(params, reservation, binaryWorkspaceRead)
    if (codexResult !== undefined) {
      return reservation === undefined ? codexResult : this.terminal.result(params.endpoint, params.payload, codexResult, reservation)
    }

    const localResult = await this.tryLocalHandledCall(params)
    if (localResult !== undefined) return localResult

    params = await this.preparePreDispatchMutations(params)
    return this.executeNativeGatewayCall(params, prepared.validatedDsBotBody, prepared.clientHostId, binaryWorkspaceRead, reservation)
  }

  private async tryFastPathCall(
    params: HarnessRemoteCallParams,
    binaryWorkspaceRead: boolean,
    options?: { additional?: boolean },
  ): Promise<TypertRpcResult | undefined> {
    if ((params.endpoint === 'remoteUploads/upload' || params.endpoint === 'remoteImages/upload') && this.uploadAttachment !== undefined) {
      const payload = z.object({ args: z.unknown() }).strict().parse(params.payload)
      return { ok: true, value: await this.uploadAttachment(payload.args) }
    }
    if (this.hive && params.endpoint === 'agentBackends/call') {
      this.lifetime.signal.throwIfAborted()
      return { ok: true, value: await this.hive.call(params.payload, this.logger) }
    }
    // Dispatch opt-ins through the official unary carrier only. No stream,
    // transfer, backend routing, endpoint fallback or async gap after checking
    // the current Host policy. Built-ins retain their own validators below.
    if (!binaryWorkspaceRead && options?.additional !== false && !allowedEndpoints.has(params.endpoint)
      && isAdditionalRemoteRpcEndpointAllowed(params.endpoint, this.additionalAllowedEndpoints?.())) {
      const args = parseStrictArgsEnvelope(params.payload, 'Invalid additional RPC arguments.')
      this.lifetime.signal.throwIfAborted()
      const signal = AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(DEFAULT_CALL_TIMEOUT_MS)])
      return this.gateway.dispatch(params.endpoint, { args }, signal)
    }
    return undefined
  }

  private async validateAndPrepareDomainCall(initialParams: HarnessRemoteCallParams): Promise<PreparedDomainCall> {
    let params = initialParams
    this.assertAllowed(params.endpoint)
    assertUnaryEndpointAllowed(params.endpoint)

    if (params.endpoint === 'actionCards/act') {
      await checkCardAction(this.gateway, this.lifetime.signal, params.payload)
    }

    let validatedDsBotBody: ValidatedDsBotBody | undefined
    if (params.endpoint === 'dsBot/call') {
      const sanitized = validateAndSanitizeDsBotCall(params.payload)
      validatedDsBotBody = sanitized.validatedDsBotBody
      params = { ...params, payload: sanitized.payload }
    }

    if (isSettingsMutationEndpoint(params.endpoint)) {
      params = { ...params, payload: validateSettingsMutation(params.payload, this.remoteSettingsEntryId) }
    }

    let clientHostId: string | undefined
    if (params.endpoint.startsWith('workspaceFiles/') && params.endpoint !== 'workspaceFiles/search') {
      const located = workspaceFilePayload(params.endpoint, params.payload)
      params = { ...params, payload: located.payload }
      clientHostId = located.hostId
    }

    await checkPluginManagement(this.gateway, params.endpoint, params.payload)
    return { params, validatedDsBotBody, clientHostId }
  }

  private async tryCodexCall(
    params: HarnessRemoteCallParams,
    reservation: ReturnType<TerminalPolicy['check']> | undefined,
    binaryWorkspaceRead: boolean,
  ): Promise<TypertRpcResult | undefined> {
    if (this.codexWorkspace === undefined) return undefined
    try {
      const codexResult = await this.codexWorkspace.call(params.endpoint, params.payload, AbortSignal.timeout(60_000), binaryWorkspaceRead)
      if (codexResult !== undefined) this.workspaceGuard.completeWorkspaceResponseGuard(params, codexResult)?.()
      return codexResult
    } catch (error) {
      // Release failed allocations only after their process cleanup succeeds.
      if (reservation !== undefined) {
        this.terminal.result(
          params.endpoint,
          params.payload,
          { ok: false, error: { code: error instanceof RpcError ? error.code : 'FAILED', message: '', details: {} } },
          reservation,
        )
      }
      throw error
    }
  }

  private async tryLocalHandledCall(params: HarnessRemoteCallParams): Promise<TypertRpcResult | undefined> {
    if (params.endpoint === 'schedule/create') {
      return createScheduleRecord(this.schedule, params.payload)
    }
    if (params.endpoint === 'session/canOpenWorkspacePath' || params.endpoint === 'desktopFiles/canOpen') {
      return { ok: true, value: true }
    }
    if (params.endpoint === 'directoryPicker/createDirectory') {
      return handleDirectoryCreate(params.payload)
    }
    return undefined
  }

  private async preparePreDispatchMutations(params: HarnessRemoteCallParams): Promise<HarnessRemoteCallParams> {
    if (params.endpoint === 'workspace/create') {
      return { ...params, payload: await prepareWorkspaceCreate(params.payload) }
    }
    if (params.endpoint === 'session/create') {
      return { ...params, payload: await prepareSessionCreate(params.payload) }
    }
    return params
  }

  private async executeNativeGatewayCall(
    params: HarnessRemoteCallParams,
    validatedDsBotBody: ValidatedDsBotBody | undefined,
    clientHostId: string | undefined,
    binaryWorkspaceRead: boolean,
    reservation: ReturnType<TerminalPolicy['check']> | undefined,
  ): Promise<TypertRpcResult> {
    const startedAt = performance.now()
    const controller = new AbortController()
    const timer = setTimeout(() => {
      controller.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError'))
    }, resolveCallTimeoutMs(params.endpoint))
    timer.unref?.()
    const signal = AbortSignal.any([this.lifetime.signal, controller.signal])
    const invalidatesSessionList = SESSION_LIST_INVALIDATING_ENDPOINTS.has(params.endpoint)
    let dispatchedInvalidatingCall = false
    let promptSessionId: string | undefined

    try {
      const normalized = await this.prepareNativePayload(params, signal, clientHostId)
      const nativePayload = normalized.payload
      if (params.endpoint === 'session/prompt') {
        promptSessionId = extractSessionIdFromGatewayPayload(nativePayload)
        if (promptSessionId !== undefined && this.turnDiff !== undefined) {
          await raceTurnStarting(this.turnDiff, promptSessionId)
        }
      }
      if (invalidatesSessionList) {
        this.sessionListCache?.invalidate(params.endpoint === 'workspace/delete' ? { clearWorkspaceRoots: true } : undefined)
        dispatchedInvalidatingCall = true
      }

      const effectiveArchivedFilter = params.endpoint === 'session/list' ? (params.archivedFilter ?? 'all') : undefined
      const { nativeResult, sessionListLookup } = await this.dispatchNativeRpc(
        params, nativePayload, signal, normalized.hostId, effectiveArchivedFilter,
      )
      if (promptSessionId !== undefined && !nativeResult.ok) {
        this.turnDiff?.onTurnEnded(promptSessionId, 'failed')
      }

      const wireResult = await postProcessGatewayResult({
        params,
        nativePayload,
        nativeResult,
        validatedDsBotBody,
        sessionListLookup,
        effectiveArchivedFilter,
        startedAt,
        signal,
        binaryWorkspaceRead,
        compactSessionListEnabled: params.compactSessionList === true && this.supportsCompactSessionList(),
        compactHistoryEnabled: this.compactHistoryEnabled,
        filterHistoryTools: this.filterHistoryTools,
        messageFiles: this.messageFiles,
        forwardedEventsObserver: this.forwardedEventsObserver,
        readArchivedSessionIds: this.readArchivedSessionIds,
        logger: this.logger,
      })
      this.workspaceGuard.completeWorkspaceResponseGuard({ ...params, payload: nativePayload }, wireResult)?.()
      return reservation === undefined ? wireResult : this.terminal.result(params.endpoint, params.payload, wireResult, reservation)
    } catch (error) {
      return this.handleNativeCallError(error, params, startedAt, signal, promptSessionId, reservation)
    } finally {
      if (dispatchedInvalidatingCall) {
        this.sessionListCache?.invalidate(params.endpoint === 'workspace/delete' ? { clearWorkspaceRoots: true } : undefined)
      }
      clearTimeout(timer)
    }
  }

  private async prepareNativePayload(
    params: HarnessRemoteCallParams,
    signal: AbortSignal,
    clientHostId?: string,
  ): Promise<{ payload: unknown; hostId?: string }> {
    let nativePayload = normalizeWorkspaceRequestPayload(params.endpoint, params.payload, this.harnessVersion)
    nativePayload = await normalizeSessionAttachmentPayload(params.endpoint, nativePayload, this.harnessVersion, this.gateway, signal)
    if (params.endpoint === 'workspaceFiles/changes') {
      nativePayload = normalizeWorkspaceChangesPayload(params.endpoint, nativePayload, this.harnessVersion)
    }
    return this.workspaceGuard.prepareNativeWorkspaceCall(params.endpoint, nativePayload, signal, clientHostId)
  }

  private async dispatchNativeRpc(
    params: HarnessRemoteCallParams,
    nativePayload: unknown,
    signal: AbortSignal,
    workspaceHostId: string | undefined,
    effectiveArchivedFilter: HarnessRemoteCallParams['archivedFilter'],
  ): Promise<{ nativeResult: TypertRpcResult; sessionListLookup?: SessionListLookupResult }> {
    if (params.endpoint === 'commands/execute') {
      return { nativeResult: await dispatchCommandForHost(this.gateway, params.payload, signal, this.harnessVersion) }
    }
    if (this.terminalCarrier !== undefined && (params.endpoint === 'terminal/write' || params.endpoint === 'terminal/resize')) {
      return { nativeResult: await this.terminalCarrier.call(params.endpoint, nativePayload, signal) }
    }
    if (params.endpoint === 'session/list' && this.sessionListCache !== undefined && isDefaultSessionListPayload(nativePayload)) {
      const sessionListLookup = await this.sessionListCache.get(nativePayload, signal, effectiveArchivedFilter)
      return { nativeResult: sessionListLookup.result, sessionListLookup }
    }
    return {
      nativeResult: await dispatchWithEndpointFallback(
        this.gateway, params.endpoint, nativePayload, signal, this.harnessVersion, workspaceHostId,
      ),
    }
  }

  private async handleNativeCallError(
    error: unknown,
    params: HarnessRemoteCallParams,
    startedAt: number,
    signal: AbortSignal,
    promptSessionId: string | undefined,
    reservation: ReturnType<TerminalPolicy['check']> | undefined,
  ): Promise<TypertRpcResult> {
    if (promptSessionId !== undefined) {
      this.turnDiff?.onTurnEnded(promptSessionId, 'failed')
    }
    if (reservation !== undefined) {
      this.terminal.result(params.endpoint, params.payload, { ok: false, error: { code: 'FAILED', message: '', details: {} } }, reservation)
    }
    if (params.endpoint === 'directoryPicker/list' && !(error instanceof RpcError)) {
      const result = await listDirectoryFallback(params.payload, signal)
      this.logger?.debug('harness remote call ok', {
        endpoint: params.endpoint,
        durationMs: Math.round(performance.now() - startedAt),
        fallback: 'directory-browser',
      })
      return result
    }
    const reason = workspaceFileFailureReason(error)
    this.logger?.warn('harness remote call failed', {
      endpoint: params.endpoint,
      durationMs: Math.round(performance.now() - startedAt),
      code: this.gateway.failure(error).code,
      ...(reason === undefined ? {} : { reason }),
    })
    throw error
  }

  openTransfer(input: unknown): { opened: true; transferId: string } {
    return this.transfers.open(transferOpenSchema.parse(input) as HarnessApiTransferOpenParams)
  }

  appendTransfer(input: unknown): { accepted: true; transferId: string; index: number } {
    return this.transfers.append(transferChunkSchema.parse(input) as HarnessApiTransferChunkParams)
  }

  async commitTransfer(input: unknown): Promise<HarnessApiTransferCommitResult> {
    const params = transferIdSchema.parse(input)
    const request = this.transfers.takeIncomingRequest(params.transferId, raw => callSchema.parse(raw))
    const response = await this.call(request, false, { additional: false })
    return this.transfers.encodeResponse(
      params.transferId,
      response,
      this.workspaceGuard.completeWorkspaceResponseGuard(request, response),
    )
  }

  supportsCompactSessionList(): boolean {
    return this.workspaceReadTransport?.mode?.() === 'Relay'
  }

  supportsCodexDownload(): boolean {
    return this.codexWorkspace !== undefined && this.supportsBinaryWorkspaceRead()
  }

  supportsBinaryWorkspaceRead(): boolean {
    return this.workspaceGuard.supportsBinaryWorkspaceRead()
  }

  async openBinaryWorkspaceRead(input: unknown) {
    if (!this.supportsBinaryWorkspaceRead()) throw new RpcError('FEATURE_NOT_SUPPORTED', 'Binary workspace reads are unavailable.')
    const { payload } = z.object({ payload: z.object({ args: z.record(z.string(), z.unknown()) }).strict() }).strict().parse(input)
    if (!isCompleteWorkspaceRead(payload.args)) throw new RpcError('INVALID_MESSAGE', 'A complete workspace file read is required.')
    const response = await this.call({ endpoint: 'workspaceFiles/readBytes', payload }, true, { additional: false })
    if (!response.ok) return { kind: 'inline' as const, response }
    if (!isJsonRecord(response.value)) throw new RpcError('INVALID_MESSAGE', 'Invalid workspace binary result.')
    const { data, ...metadata } = response.value
    const bytes = typeof data === 'string' ? Buffer.from(data, 'base64') : data
    if (!isBinary(bytes)) throw new RpcError('INVALID_MESSAGE', 'Workspace binary result is missing bytes.')
    const validate = () => this.workspaceGuard.assertCompleteWorkspaceReadSize(bytes.byteLength)
    validate()
    if (bytes.byteLength === 0) {
      return { kind: 'inline' as const, response: { ok: true as const, value: { ...metadata, data: '' } } }
    }
    return { ...this.transfers.storeResponse(randomUUID(), bytes, true, validate), metadata }
  }

  readBinaryWorkspaceChunk(input: unknown) {
    return { kind: 'workspace.binary.chunk', ...this.transfers.readBytes(transferReadSchema.parse(input), true) }
  }

  readTransfer(input: unknown): HarnessApiTransferReadResult {
    return this.transfers.read(transferReadSchema.parse(input) as HarnessApiTransferReadParams)
  }

  closeTransfer(input: unknown): { closed: boolean; transferId: string } {
    const params = transferIdSchema.parse(input)
    return { closed: this.transfers.close(params.transferId), transferId: params.transferId }
  }

  async openStream(input: unknown): Promise<{ opened: true; streamId: string }> {
    const params = streamOpenSchema.parse(input) as HarnessRemoteStreamOpenParams
    const hive = params.endpoint === 'agentBackends/watch' ? this.hive : undefined
    if (!hive) this.assertAllowed(params.endpoint)
    assertStreamEndpointAllowed(params.endpoint)
    if (TERMINAL_STREAMS.has(params.endpoint)) this.terminal.check(params.endpoint, params.payload)
    if (this.streams.has(params.streamId)) throw new RpcError('REQUEST_CONFLICT', 'The Harness Remote stream is already open.')
    if (this.streams.size >= MAX_ACTIVE_STREAMS) {
      throw new RpcError('RATE_LIMITED', 'Too many Harness Remote streams are open.', undefined, true)
    }
    this.lifetime.signal.throwIfAborted()
    const controller = new AbortController()
    const signal = AbortSignal.any([this.lifetime.signal, controller.signal])
    this.streams.set(params.streamId, { controller, hive: hive !== undefined })

    let source: AsyncIterable<unknown>
    try {
      source = await this.openStreamSource(params, hive, signal)
    } catch (error) {
      const cancelled = signal.aborted
      this.streams.delete(params.streamId)
      controller.abort()
      // An optional startup recovery watch may be absent on a stock Host.
      // Preserve only the exact Gateway absence that Go treats as unsupported.
      if (!cancelled && params.endpoint === 'sessionAutoResume/watch') {
        const failure = this.gateway.failure(error)
        if (failure.code === 'gateway/invocation-unavailable' && failure.details.endpoint === params.endpoint) {
          throw new RpcError(failure.code, 'Session recovery watch is not available on this Host.', { endpoint: params.endpoint })
        }
      }
      throw error
    }

    if (params.endpoint === 'dsBot/feed' && this.botAllowed) source = this.authorizedBotFeed(source)
    if (params.endpoint === '$events') source = this.remoteEventsWithFallback(source, signal)
    if (params.endpoint === 'terminal/watch') source = this.terminal.watch(params.payload, source)
    const historyFollow = params.endpoint === 'session/follow'
    const sessionId = historyFollow ? journalSessionId(params.payload) : undefined
    void this.pump(
      params.streamId,
      source,
      signal,
      historyFollow,
      params.transferFrames,
      params.endpoint === '$events',
      sessionId,
    )
    return { opened: true, streamId: params.streamId }
  }

  private async openStreamSource(
    params: HarnessRemoteStreamOpenParams,
    hive: HiveHost | undefined,
    signal: AbortSignal,
  ): Promise<AsyncIterable<unknown>> {
    const locatedPayload = workspaceFilePayload(params.endpoint, params.payload)
    const localPayload = locatedPayload.payload
    let workspaceHostId = locatedPayload.hostId
    let payload = normalizeWorkspaceChangesPayload(params.endpoint, localPayload, this.harnessVersion)
    const messageFileWatch = params.endpoint === 'workspaceFiles/changes' && isMessageFilePath(typertArgsEnvelope(record(payload)).path)
    if (messageFileWatch) {
      // Message attachments resolve to Host-local absolute paths. Never
      // forward a Client-claimed execution host with them.
      if (locatedPayload.hostId !== undefined) {
        throw workspaceFileFailure('WORKSPACE_PATH_DENIED', 'The requested execution host is not authorized for this session.', 'outside-root')
      }
      workspaceHostId = undefined
      payload = await this.workspaceGuard.resolveMessageFilePayload(payload, params.endpoint, signal)
    }
    const virtualSource = hive?.pairedWatch(params.payload, signal, this.logger, this.workspaceReadTransport?.mode, params.transferFrames)
      ?? await this.codexWorkspace?.open(params.endpoint, localPayload, signal)
    let validatedHostId = false
    if (virtualSource === undefined && params.endpoint === 'workspaceFiles/changes' && !messageFileWatch && this.workspaceGuard.hasAuthority) {
      const verified = await this.workspaceGuard.assertNativeWorkspaceFileCall(params.endpoint, payload, signal, locatedPayload.hostId)
      payload = verified.payload
      workspaceHostId = verified.hostId
      validatedHostId = true
    }
    if (locatedPayload.hostId !== undefined && !messageFileWatch && !validatedHostId) {
      throw workspaceFileFailure('WORKSPACE_PATH_DENIED', 'The requested execution host is not authorized for this session.', 'outside-root')
    }
    signal.throwIfAborted()
    if (!virtualSource && params.endpoint === 'workspaceFiles/changes' && hasWorkspaceLocation(this.harnessVersion)) {
      payload = locatedFilePayload(payload, workspaceHostId)
    }
    const source = virtualSource ?? await (params.endpoint === 'terminal/follow' && this.terminalCarrier !== undefined
      ? this.terminalCarrier.open(params.payload, signal)
      : this.gateway.open(params.endpoint, payload, signal))
    signal.throwIfAborted()
    return source
  }

  private async *remoteEventsWithFallback(source: AsyncIterable<unknown>, signal: AbortSignal): AsyncGenerator<unknown> {
    const iterator = source[Symbol.asyncIterator]()
    let first: IteratorResult<unknown>
    try {
      first = await iterator.next()
    } catch (error) {
      if (!await this.canUseIdleRemoteEvents(error, signal)) throw error
      yield { type: 'ready', clientId: randomUUID(), host: { home: homedir() } }
      await new Promise<void>(resolve => {
        if (signal.aborted) { resolve(); return }
        signal.addEventListener('abort', () => resolve(), { once: true })
      })
      return
    }
    try {
      for (let item = first; !item.done; item = await iterator.next()) yield item.value
    } finally {
      await iterator.return?.()
    }
  }

  private async canUseIdleRemoteEvents(error: unknown, signal: AbortSignal): Promise<boolean> {
    if (signal.aborted || this.gateway.failure(error).code !== 'gateway/service-unavailable') return false
    // Do not report a connected generation when the Host Session API is absent.
    const sessions = this.sessionListCache !== undefined
      ? await this.sessionListCache.get({ args: { _request: {} } }, signal).then(entry => entry.result, () => undefined)
      : await this.gateway.dispatch('session/list', { args: { _request: {} } }, signal).catch(() => undefined)
    if (sessions?.ok !== true) {
      this.warnMissingRemoteEvents(sessions?.ok === false && sessions.error.code === 'gateway/invocation-unavailable'
        ? 'Host Remote API is incomplete. Install @deepseek-ai/dsh-api-remotes and its Host API packages.'
        : 'Cannot verify the Host Session API. Remote events cannot start.')
      return false
    }
    this.warnMissingRemoteEvents('Host Remote events are unavailable. Install @deepseek-ai/dsh-api-remotes and its Host API packages. Event updates are disabled.')
    return true
  }

  private warnMissingRemoteEvents(message: string): void {
    if (this.warnedMissingRemoteEvents) return
    this.warnedMissingRemoteEvents = true
    this.logger?.warn(message)
  }

  closeStream(input: unknown): { closed: boolean; streamId: string } {
    const params = streamCloseSchema.parse(input)
    const active = this.streams.get(params.streamId)
    if (active !== undefined) {
      this.streams.delete(params.streamId)
      active.controller.abort('client-closed')
    }
    return { closed: active !== undefined, streamId: params.streamId }
  }

  async closeAll(reason: HarnessRemoteStreamClosedData['reason'] = 'peer-disconnected'): Promise<void> {
    if (!this.lifetime.signal.aborted) this.lifetime.abort(reason)
    const streams = [...this.streams.entries()]
    this.streams.clear()
    this.transfers.clear()
    this.workspaceDownloads.closeAll()
    this.messageFiles.clear()
    this.hive?.close()
    for (const [, stream] of streams) stream.controller.abort(reason)
    await Promise.all([this.gateway.dispose?.(), this.codexWorkspace?.closeAll()])
  }

  private assertAllowed(endpoint: string): void {
    if ((endpoint === 'dsBot/call' || endpoint === 'dsBot/feed') && this.botAllowed && !this.botAllowed()) {
      throw new RpcError('METHOD_NOT_ALLOWED', 'DS Bot access is disabled.')
    }
    if (!allowedEndpoints.has(endpoint) && !TERMINAL_CALLS.has(endpoint) && !TERMINAL_STREAMS.has(endpoint)) {
      throw new RpcError('METHOD_NOT_ALLOWED', 'The requested Harness Remote endpoint is not allowed.')
    }
    if (endpoint === '$events' && !this.gateway.supportsCarrier) {
      throw new RpcError('FEATURE_NOT_SUPPORTED', 'This Harness version does not support Remote event transport.')
    }
  }

  private async *authorizedBotFeed(source: AsyncIterable<unknown>): AsyncIterable<unknown> {
    for await (const frame of source) {
      this.assertAllowed('dsBot/feed')
      yield frame
    }
  }

  private async pump(
    streamId: string,
    source: AsyncIterable<unknown>,
    signal: AbortSignal,
    historyFollow = false,
    transferFrames = false,
    forwardedEvents = false,
    sessionId?: string,
  ): Promise<void> {
    let reason: HarnessRemoteStreamClosedData['reason'] = 'completed'
    let failure: HarnessRemoteStreamClosedData['failure']
    let closedNotified = false
    const notifyClosed = () => {
      if (!forwardedEvents || closedNotified) return
      closedNotified = true
      try {
        this.forwardedEventsObserver?.onStreamClosed?.()
      } catch {
        // Read-only event observation must never disrupt stream teardown.
      }
    }
    if (forwardedEvents) {
      try {
        this.forwardedEventsObserver?.onStreamOpened?.()
      } catch {
        // Read-only event observation must never disrupt stream open.
      }
      if (signal.aborted) notifyClosed()
      else signal.addEventListener('abort', notifyClosed, { once: true })
    }
    const state: PumpFrameState = { followSessionId: sessionId }
    try {
      for await (const value of source) {
        if (signal.aborted) break
        const shouldPublish = await this.processStreamFrame(value, state, signal, historyFollow, forwardedEvents, sessionId)
        if (!shouldPublish) continue
        await this.publishStreamFrame(streamId, value, signal, historyFollow, transferFrames)
      }
      if (signal.aborted) reason = 'cancelled'
    } catch (error) {
      reason = signal.aborted ? 'cancelled' : 'failed'
      if (!signal.aborted) {
        // A private Go watch can discover a stopped session before its
        // first frame. Only this explicit refusal permits a saved preview.
        failure = this.streams.get(streamId)?.hive && error instanceof NotLive
          ? { code: 'agent-backends/not-live', message: 'This session is not running on the Host.', details: {} }
          : this.gateway.failure(error)
      }
    } finally {
      if (forwardedEvents) {
        signal.removeEventListener('abort', notifyClosed)
        notifyClosed()
      }
      this.streams.delete(streamId)
      await this.publish('harness.remote.stream.closed', {
        streamId,
        reason,
        ...(failure === undefined ? {} : { failure }),
      }).catch(() => undefined)
    }
  }

  private async processStreamFrame(
    value: unknown,
    state: PumpFrameState,
    signal: AbortSignal,
    historyFollow: boolean,
    forwardedEvents: boolean,
    sessionId?: string,
  ): Promise<boolean> {
    if (sessionId !== undefined) this.messageFiles.observe(sessionId, value)
    if (historyFollow && isRecord(value)) {
      this.handleHistoryFollowFrame(value, state)
    }
    if (forwardedEvents) {
      return this.handleForwardedEventFrame(value, state, signal)
    }
    return true
  }

  private handleHistoryFollowFrame(value: Record<string, unknown>, state: PumpFrameState): void {
    if (state.followSessionId === undefined && value.type === 'snapshot' && isRecord(value.header)) {
      const headerId = typeof value.header.sessionId === 'string'
        ? value.header.sessionId
        : typeof value.header.id === 'string'
          ? value.header.id
          : undefined
      if (headerId !== undefined && headerId.length > 0) state.followSessionId = headerId
    }
    if (state.followSessionId === undefined || value.type !== 'event' || !isRecord(value.event)) return
    const event = value.event
    const data = isRecord(event.data) ? event.data : undefined
    const turnStr = extractHarnessTurnId(data)
    if (event.type === 'turn/start') {
      this.turnDiff?.onTurnStarted(state.followSessionId, turnStr)
    } else if (event.type === 'turn/end') {
      this.turnDiff?.onTurnEnded(state.followSessionId, mapHarnessTurnEndOutcome(data?.reason), turnStr)
    }
  }

  private async handleForwardedEventFrame(
    value: unknown,
    state: PumpFrameState,
    signal: AbortSignal,
  ): Promise<boolean> {
    if (isRecord(value) && value.type === 'ready') {
      state.eventClientId = typeof value.clientId === 'string' ? value.clientId : undefined
    }
    if (isRecord(value) && value.type === 'waterfall' && requiresLocalCuaConsent(value)) {
      if (!state.eventClientId || typeof value.eventId !== 'string') throw new RpcError('INVALID_MESSAGE', 'Invalid Host question.')
      const result = await this.gateway.dispatch('$events/result', {
        args: { clientId: state.eventClientId, eventId: value.eventId, outcome: { kind: 'next' } },
      }, signal)
      if (!result.ok) throw new RpcError('METHOD_NOT_ALLOWED', 'Cannot delegate Host consent.')
      return false
    }
    if (state.eventClientId && this.hive && isRecord(value) && value.type === 'waterfall'
      && await this.hive.consumeDshApproval(state.eventClientId, value, signal)) {
      return false
    }
    this.observeSessionListEvent(value)
    if (this.forwardedEventsObserver !== undefined) {
      try {
        this.forwardedEventsObserver.onFrame(value)
      } catch {
        // Read-only event observation must never disrupt the forwarded stream.
      }
    }
    return true
  }

  private observeSessionListEvent(value: unknown): void {
    if (this.sessionListCache === undefined || !isRecord(value) || value.type !== 'emit'
      || typeof value.event !== 'string' || !SESSION_LIST_INVALIDATING_EVENTS.has(value.event)) {
      return
    }
    const eventArgs = Array.isArray(value.args) ? value.args : []
    if (value.event === 'api-session/removed') {
      const removedSessionId = typeof eventArgs[0] === 'string' && eventArgs[0].length > 0 ? eventArgs[0] : undefined
      this.sessionListCache.invalidate(removedSessionId === undefined ? { clearWorkspaceRoots: true } : { removedSessionId })
      return
    }
    if ((value.event === 'api-session/added' || value.event === 'api-session/updated') && isRecord(eventArgs[0])) {
      this.sessionListCache.recordWorkspaceRoot(eventArgs[0].sessionId, eventArgs[0].cwd)
    }
    this.sessionListCache.invalidate()
  }

  private async publishStreamFrame(
    streamId: string,
    value: unknown,
    signal: AbortSignal,
    historyFollow: boolean,
    transferFrames: boolean,
  ): Promise<void> {
    const frame: HarnessRemoteFrameData = {
      streamId,
      hasValue: true,
      ...(value === undefined ? {} : {
        value: historyFollow && this.compactHistoryEnabled && isCompactSnapshot(value)
          ? compactHistory(value, this.filterHistoryTools)
          : value,
      }),
    }
    const eventMessage = createEvent('harness.remote.frame', frame)
    const encodedEvent = encodeMessage(eventMessage)
    if (encodedEvent.byteLength <= MAX_SECURE_MESSAGE_BYTES) {
      await publishWithEncoded(this.publish, 'harness.remote.frame', frame, { message: eventMessage, bytes: encodedEvent })
      return
    }
    if (!transferFrames) throw new Error('Oversized Harness Remote frame')
    this.transfers.prune()
    const pages = !this.transfers.hasActiveCapacity() && this.streams.get(streamId)?.hive
      ? this.hive?.inlineSnapshot(frame.value)
      : undefined
    if (pages) {
      for (const page of pages) {
        signal.throwIfAborted()
        const part = { ...frame, value: page }
        const message = createEvent('harness.remote.frame', part)
        const bytes = encodeMessage(message)
        if (bytes.byteLength > MAX_SECURE_MESSAGE_BYTES) throw new Error('Oversized Harness Remote page')
        await publishWithEncoded(this.publish, 'harness.remote.frame', part, { message, bytes })
      }
      return
    }
    await this.transferStreamFrame(frame, signal)
  }

  /** Keep the source paused until the Client reads and releases this exact item. */
  private async transferStreamFrame(frame: HarnessRemoteFrameData, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted()
    const bytes = new TextEncoder().encode(JSON.stringify(frame))
    if (bytes.byteLength > MAX_HARNESS_API_TRANSFER_BYTES) throw new Error('Harness Remote stream item exceeds the bounded transfer limit')
    if (!this.transfers.hasActiveCapacity()) throw new Error('Too many Harness Remote response transfers are active')
    const transferId = randomUUID()
    const totalChunks = Math.ceil(bytes.byteLength / HARNESS_API_TRANSFER_CHUNK_BYTES)
    let finish!: (error?: Error) => void
    const completed = new Promise<void>((resolve, reject) => { finish = error => error === undefined ? resolve() : reject(error) })
    // Attach a rejection handler before publishing; cancellation may race the write.
    void completed.catch(() => undefined)
    const transfer = this.transfers.registerOutgoing(transferId, bytes, totalChunks, finish)
    const onAbort = () => finish(new Error('Harness Remote stream transfer cancelled'))
    signal.addEventListener('abort', onAbort, { once: true })
    const timer = setInterval(() => {
      if (Date.now() - transfer.touchedAt >= TRANSFER_IDLE_MS) finish(new Error('Harness Remote stream transfer timed out'))
    }, 1000)
    timer.unref()
    try {
      await this.publish('harness.remote.frame', {
        streamId: frame.streamId,
        hasValue: true,
        transfer: { kind: 'chunked', transferId, totalBytes: bytes.byteLength, totalChunks },
      })
      await completed
    } finally {
      clearInterval(timer)
      signal.removeEventListener('abort', onAbort)
      this.transfers.outgoing.delete(transferId)
    }
  }
}
