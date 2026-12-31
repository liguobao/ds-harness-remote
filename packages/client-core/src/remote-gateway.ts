import {
  AGENT_BACKENDS_CAPABILITY,
  DSH_GO_AGENTS_CAPABILITY,
  DSH_GO_AGENTS_ONLY_CAPABILITY,
  LARGE_SECURE_MESSAGES_CAPABILITY,
  PLUGIN_GRIND_CAPABILITY,
  base64ToBytes as decodeCanonicalBase64,
  bytesToBase64,
  HARNESS_API_TRANSFER_CHUNK_BYTES,
  MAX_HARNESS_API_TRANSFER_BYTES,
  MAX_REMOTE_CAPABILITY_ENTRIES,
  REMOTE_SESSION_EVENTS_CAPABILITY,
  REMOTE_SESSION_LIST_ARCHIVE_FILTER_CAPABILITY,
  parseRemotePluginAccess,
  parseRemoteWorkspaceTypes,
  parseWorkspaceUploadRelayMaxBytes,
  type SessionListArchivedFilter,
  type EventPayload,
  type HarnessRemoteFrameData,
  type HarnessRemoteStreamClosedData,
  type HarnessTransportDescription,
  type HarnessApiTransferCommitResult,
  type HarnessApiTransferReadResult,
  type RemotePluginAccessSummary,
  type RemoteWorkspaceTypeDescription,
  type RemoteCompactionStatusParams,
  type RemoteCompactionStatusResult,
  type RemoteCompactionSubmitParams,
  type RemoteCompactionSubmitResult,
} from '@ds-harness-remote/protocol'
import type { RemoteClientCore, RemoteRpcOptions } from './index.js'

// A size error is returned after the Host has already executed the endpoint.
const replayableReads = new Set([
  'agentPresets/list', 'agentPresets/read', 'commands/list', 'credentials/describe',
  'directoryPicker/list', 'fileReferences/list', 'job/list', 'llm/listConfigurableProviders',
  'llm/listProviders', 'messageFeedback/list', 'permissionPresets/catalog', 'pluginInventory/list',
  'pluginManager/listBundles', 'pluginManager/listPlugins', 'pluginManager/listVersions',
  'pluginManager/readBundleDetail', 'schedule/list', 'schedule/catalog', 'schedule/history',
  'session/attachment', 'session/list', 'session/events', 'session/history', 'session/page', 'session/projections',
  'session/search', 'session/modelCatalog', 'models/catalog', 'sessionReferenceResolver/candidates', 'settings/describe',
  'skills/list', 'speech/catalog', 'subagent/history', 'subagents/list',
  'workspaceFiles/list', 'workspaceFiles/stat', 'workspaceFiles/read', 'workspaceFiles/readBytes',
  'workspaceFiles/readAll', 'workspaceFiles/readRelated', 'workspaceFiles/search', 'workspaceFiles/changes',
  'officeKit/render', 'officeToPdf/render',
])

const replayableDsBotReads = new Set([
  'state', 'image', 'markdown-image', 'file-download', 'file-text', 'avatar',
  'avatar-library', 'background-picture', 'usage', 'usage-summary', 'chat',
  'room-chat', 'earlier', 'exchange', 'exchange-text', 'group-rows', 'group-search',
  'group-relay-replies', 'room-progress', 'agent-chat', 'bot-task-read',
  'browser-frame', 'memory-view', 'memory-history', 'diagnostics', 'diagnostics-log',
  'models', 'presets', 'providers', 'schedules', 'folders', 'folder-list', 'notices', 'hello',
])

export function canReplayOversizedResponse(endpoint: string, payload?: unknown): boolean {
  if (replayableReads.has(endpoint)) return true
  if (endpoint === 'dsBot/call' && typeof payload === 'object' && payload !== null && !Array.isArray(payload)) {
    const args = (payload as { args?: unknown }).args
    if (typeof args === 'object' && args !== null && !Array.isArray(args)) {
      const innerEndpoint = (args as { endpoint?: unknown }).endpoint
      return typeof innerEndpoint === 'string' && replayableDsBotReads.has(innerEndpoint)
    }
  }
  return false
}

const DIRECT_REMOTE_CALL_BYTES = 2 * 1024 * 1024
const REMOTE_COMMAND_LIST_MIN_VERSION = [0, 3, 16] as const
// A cancelled call is never replayed; cleanup must not wait out the default deadline.
const STREAM_CLOSE_TIMEOUT_MS = 2_000
const TRANSFER_CLOSE_TIMEOUT_MS = 5_000
const DEFAULT_TRANSFER_TIMEOUT_MS = 60_000
const DEFAULT_TRANSFER_CHUNK_TIMEOUT_MS = 30_000
const SESSION_LIST_TIMEOUT_MS = 60_000
const SPEECH_TRANSCRIBE_TIMEOUT_MS = 3 * 60_000

/** Gateway call options; `maxResponseBytes` caps what a transferred response may allocate locally. */
export interface RemoteGatewayOptions extends RemoteRpcOptions {
  maxResponseBytes?: number
  chunkTimeoutMs?: number
  archivedFilter?: SessionListArchivedFilter
}

export interface RemoteHostFeatures {
  commandList: boolean
  apiProxy: boolean
  apiTransfer: boolean
  remoteGateway: boolean
  sessionFormat?: 3
  remoteTransfer: boolean
  sessionEvents: boolean
  sessionListArchiveFilter: boolean
  pluginRoute: boolean
  grindPlugin?: boolean
  agentBackends?: true
  agentsOnly?: true
  capabilities: readonly string[]
  /** Server-provided TURN/Relay file-transfer limit advertised by the Host. */
  maxUploadBytes?: number
  workspaceTypes?: readonly RemoteWorkspaceTypeDescription[]
  pluginAccess?: RemotePluginAccessSummary
  sameLinkIpv6Endpoints?: readonly string[]
  sameLinkIpv6PairProbe?: true
}

/** Optional type declarations refine negotiated capabilities; legacy Hosts omit them. */
export function remoteWorkspaceTypeAvailable(
  capabilities: readonly string[],
  workspaceTypes: readonly RemoteWorkspaceTypeDescription[] | undefined,
  id: string,
  capability: string,
): boolean {
  if (!capabilities.includes(capability)) return false
  if (workspaceTypes === undefined) return true
  const entries = workspaceTypes.filter(item => item.id === id)
  return entries.length === 1 && entries[0]?.capability === capability && entries[0].available
}

export interface RemoteGatewayFailure {
  code: string
  message: string
  details: Record<string, unknown>
}

export type RemoteGatewayResult<T = unknown> =
  | { ok: true; value?: T }
  | { ok: false; error: RemoteGatewayFailure }

export interface RemoteGatewayStream extends AsyncIterable<unknown> {
  close(notifyRemote?: boolean): Promise<void>
}

export interface TypertGatewayRequest {
  namespace: string
  method: string
  args: Readonly<Record<string, unknown>>
  signal?: AbortSignal
}

export class RemoteGatewayError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly details: Record<string, unknown> = {},
    options?: ErrorOptions,
  ) {
    super(message, options)
    this.name = 'RemoteGatewayError'
  }
}

/** Conservative feature profile for Hosts that predate capability discovery. */
export function remoteHostFeatures(clientVersion?: string): RemoteHostFeatures {
  return {
    commandList: isVersionAtLeast(clientVersion, REMOTE_COMMAND_LIST_MIN_VERSION),
    apiProxy: true,
    apiTransfer: true,
    remoteGateway: false,
    remoteTransfer: false,
    sessionEvents: false,
    sessionListArchiveFilter: false,
    pluginRoute: false,
    capabilities: ['harness.api.v1'],
  }
}

const streamTransferClients = new WeakSet<RemoteClientCore>()

export async function probeRemoteHostFeatures(
  client: RemoteClientCore,
  clientVersion?: string,
): Promise<RemoteHostFeatures> {
  const fallback = remoteHostFeatures(clientVersion)
  let value: unknown
  try {
    value = await client.rpc('harness.transport.describe', {})
  } catch (error) {
    if (hasErrorCode(error, 'METHOD_NOT_FOUND')) {
      streamTransferClients.delete(client)
      return fallback
    }
    throw error
  }
  if (!isRecord(value) || !Array.isArray(value.capabilities)
    || value.capabilities.length > MAX_REMOTE_CAPABILITY_ENTRIES
    || value.capabilities.some(capability => typeof capability !== 'string')) {
    throw new RemoteGatewayError('INVALID_MESSAGE', 'The remote Host returned invalid transport capabilities.')
  }
  const description = value as unknown as HarnessTransportDescription
  const capabilities = new Set(description.capabilities)
  const maxUploadBytes = parseWorkspaceUploadRelayMaxBytes(description.capabilities)
  if (capabilities.has(LARGE_SECURE_MESSAGES_CAPABILITY)) await client.negotiateSecureMessageLimit()
  const apiProxy = capabilities.has('harness.api.v1')
  const remoteV1 = capabilities.has('harness.remote.v1')
  const remoteV3 = capabilities.has('harness.remote.v3')
  const agentBackends = capabilities.has(AGENT_BACKENDS_CAPABILITY) || capabilities.has(DSH_GO_AGENTS_CAPABILITY)
  const agentsOnlyCap = capabilities.has(DSH_GO_AGENTS_ONLY_CAPABILITY)
  if (remoteV1 && remoteV3) {
    throw new RemoteGatewayError('INVALID_MESSAGE', 'The remote Host advertised conflicting Harness Session formats.')
  }
  const sessionFormat = remoteV3 ? 3 as const : undefined
  const remoteGateway = remoteV3 || remoteV1
  const agentsOnly = !apiProxy && !remoteGateway && (agentBackends || agentsOnlyCap)
  if (!apiProxy && !remoteGateway && !agentsOnly) {
    throw new RemoteGatewayError('FEATURE_NOT_SUPPORTED', 'The remote Host exposes no supported Harness transport.')
  }
  const workspaceTypes = isRecord(value) && 'workspaceTypes' in value ? parseRemoteWorkspaceTypes(value.workspaceTypes) : undefined
  const pluginAccess = isRecord(value) && 'pluginAccess' in value ? parseRemotePluginAccess(value.pluginAccess) : undefined
  const endpoints = value.sameLinkIpv6Endpoints
  const sameLinkIpv6Endpoints = Array.isArray(endpoints) && endpoints.length <= 8
    ? endpoints.filter((endpoint): endpoint is string => typeof endpoint === 'string' &&
      /^[23][0-9a-f]{3}:[0-9a-f:]{1,34}:[1-9][0-9]{0,4}$/i.test(endpoint) &&
      Number(endpoint.slice(endpoint.lastIndexOf(':') + 1)) <= 65_535)
    : undefined
  // A session follow may open while a workspace capability refresh is pending.
  if (capabilities.has('harness.remote.stream.transfer.v1')) streamTransferClients.add(client)
  else streamTransferClients.delete(client)
  return {
    commandList: remoteGateway || (apiProxy && fallback.commandList),
    apiProxy,
    apiTransfer: capabilities.has('harness.api.transfer.v1') || apiProxy,
    remoteGateway,
    ...(sessionFormat === undefined ? {} : { sessionFormat }),
    remoteTransfer: capabilities.has('harness.remote.transfer.v1'),
    sessionEvents: capabilities.has(REMOTE_SESSION_EVENTS_CAPABILITY),
    sessionListArchiveFilter: capabilities.has(REMOTE_SESSION_LIST_ARCHIVE_FILTER_CAPABILITY),
    pluginRoute: capabilities.has('plugin.route.v1'),
    ...(capabilities.has(PLUGIN_GRIND_CAPABILITY) ? { grindPlugin: true } : {}),
    ...(agentBackends ? { agentBackends: true as const } : {}),
    ...(agentsOnly || agentsOnlyCap ? { agentsOnly: true as const } : {}),
    capabilities: description.capabilities,
    ...(maxUploadBytes === undefined ? {} : { maxUploadBytes }),
    ...(sameLinkIpv6Endpoints?.length ? { sameLinkIpv6Endpoints } : {}),
    ...(description.sameLinkIpv6PairProbe === true ? { sameLinkIpv6PairProbe: true } : {}),
    ...(workspaceTypes === undefined ? {} : { workspaceTypes }),
    ...(pluginAccess === undefined ? {} : { pluginAccess }),
  }
}

/** Client-side alpha Gateway carrier over the authenticated Remote channel. */
export class RemoteTypertGateway {
  constructor(private readonly client: RemoteClientCore) {}

  async invoke(request: TypertGatewayRequest): Promise<unknown> {
    const result = await this.dispatch(
      `${request.namespace}/${request.method}`,
      { args: request.args },
      request.signal,
    )
    if (result.ok) return result.value
    throw remoteFailure(result.error)
  }

  /**
   * Register an asynchronous Host compaction. Resolves as soon as the Host
   * accepts the operation; the compaction itself keeps running on the Host even
   * if this client disconnects.
   */
  async submitCompaction(
    params: RemoteCompactionSubmitParams,
    signal?: AbortSignal,
  ): Promise<RemoteCompactionSubmitResult> {
    return await this.client.rpc<RemoteCompactionSubmitResult>('harness.remote.compaction.submit', params, signal)
  }

  /** Read the settled or in-flight state of one compaction operation. */
  async compactionStatus(
    params: RemoteCompactionStatusParams,
    signal?: AbortSignal,
  ): Promise<RemoteCompactionStatusResult> {
    return await this.client.rpc<RemoteCompactionStatusResult>('harness.remote.compaction.status', params, signal)
  }

  /** Ask the Host to cancel; the Host answers only after the command settles. */
  async cancelCompaction(
    params: RemoteCompactionStatusParams,
    signal?: AbortSignal,
  ): Promise<RemoteCompactionStatusResult> {
    return await this.client.rpc<RemoteCompactionStatusResult>('harness.remote.compaction.cancel', params, signal)
  }

  async call<T = unknown>(
    endpoint: string,
    payload: unknown,
    signal?: AbortSignal,
    options?: RemoteGatewayOptions,
  ): Promise<T> {
    const result = await this.dispatch<T>(endpoint, payload, signal, options)
    if (result.ok) return result.value as T
    throw remoteFailure(result.error)
  }

  async dispatch<T = unknown>(
    endpoint: string,
    payload: unknown,
    signal?: AbortSignal,
    options?: RemoteGatewayOptions,
  ): Promise<RemoteGatewayResult<T>> {
    const defaultDirectTimeoutMs = endpoint === 'speech/transcribe'
      ? SPEECH_TRANSCRIBE_TIMEOUT_MS
      : endpoint === 'session/list'
        ? SESSION_LIST_TIMEOUT_MS
        : undefined
    const defaultTransferCommitTimeoutMs = endpoint === 'speech/transcribe' ? SPEECH_TRANSCRIBE_TIMEOUT_MS : undefined
    const directOptions = defaultDirectTimeoutMs !== undefined && options?.timeoutMs === undefined
      ? { ...options, timeoutMs: defaultDirectTimeoutMs }
      : options
    const request = options?.archivedFilter === undefined
      ? { endpoint, payload }
      : { endpoint, payload, archivedFilter: options.archivedFilter }
    const encoded = new TextEncoder().encode(JSON.stringify(request))
    let response: unknown
    const activeSignal = signal ?? new AbortController().signal
    if (encoded.byteLength > DIRECT_REMOTE_CALL_BYTES) {
      response = await this.callTransferred(encoded, activeSignal, options, defaultTransferCommitTimeoutMs)
    } else {
      try {
        response = await this.client.rpc<unknown>('harness.remote.call', request, activeSignal, directOptions)
      } catch (error) {
        if (!hasErrorCode(error, 'RESPONSE_TOO_LARGE') || !canReplayOversizedResponse(endpoint, payload)) throw error
        response = await this.callTransferred(encoded, activeSignal, options, defaultTransferCommitTimeoutMs)
      }
    }
    const result = parseRpcResult<T>(response)
    if (!result.ok) return result
    return {
      ...result,
      value: normalizeWorkspaceBinaryResult(endpoint, result.value),
    }
  }

  async open(endpoint: string, payload: unknown, signal?: AbortSignal): Promise<RemoteGatewayStream> {
    const activeSignal = signal ?? new AbortController().signal
    const streamId = createRemoteId()
    const queue = new AsyncValueQueue()
    const reads = new AbortController()
    const transferFrames = streamTransferClients.has(this.client)
    const remoteClose = { enabled: true }
    // The Host removes its slot before publishing stream.closed. Waiting for
    // a redundant close acknowledgement can hide a failure for an RPC timeout.
    let ended = false
    const unsubscribe = this.client.onEvent(event => {
      if (event.event === 'harness.remote.stream.closed'
        && (event.data as Partial<HarnessRemoteStreamClosedData>).streamId === streamId) ended = true
      routeStreamEvent(event, streamId, queue)
    })
    const unsubscribeClose = this.client.onClose(() => {
      reads.abort()
      queue.fail(new RemoteGatewayError('TRANSPORT_CLOSED', 'The remote Harness stream transport closed.'))
    })
    const onAbort = () => { reads.abort(); queue.close() }
    activeSignal.addEventListener('abort', onAbort, { once: true })
    try {
      await this.client.rpc('harness.remote.stream.open', { streamId, endpoint, payload, ...(transferFrames ? { transferFrames } : {}) }, activeSignal)
    } catch (error) {
      activeSignal.removeEventListener('abort', onAbort)
      unsubscribe()
      unsubscribeClose()
      // The Host registers the stream before the open RPC settles: a failed or
      // aborted open must still release the slot or it leaks until the
      // connection drops (every open consumes one of the per-connection limit).
      if (!ended) void this.client.rpc('harness.remote.stream.close', { streamId }, undefined,
        { timeoutMs: STREAM_CLOSE_TIMEOUT_MS }).catch(() => undefined)
      throw error
    }
    let disposed = false
    const dispose = async () => {
      if (disposed) return
      disposed = true
      activeSignal.removeEventListener('abort', onAbort)
      unsubscribe()
      unsubscribeClose()
      reads.abort()
      queue.close()
      if (!ended && remoteClose.enabled) await this.client.rpc('harness.remote.stream.close', { streamId }, undefined,
        { timeoutMs: STREAM_CLOSE_TIMEOUT_MS }).catch(() => undefined)
    }
    return new RemoteGatewayStreamController(
      this.iterate(streamId, queue, reads.signal, transferFrames, dispose), remoteClose, dispose,
    )
  }

  failure(error: unknown): RemoteGatewayFailure {
    if (error instanceof RemoteGatewayError) {
      return { code: error.code, message: error.message, details: error.details }
    }
    if (error instanceof Error && 'code' in error && typeof error.code === 'string') {
      return {
        code: error.code,
        message: error.message,
        details: 'details' in error && isRecord(error.details) ? error.details : {},
      }
    }
    return {
      code: 'internal',
      message: error instanceof Error ? error.message : String(error),
      details: {},
    }
  }

  private async *iterate(
    streamId: string,
    queue: AsyncValueQueue,
    readSignal: AbortSignal,
    transferFrames: boolean,
    dispose: () => Promise<void>,
  ): AsyncGenerator<unknown> {
    try {
      for await (const item of queue) {
        const frame = item as HarnessRemoteFrameData
        if (frame.transfer === undefined) {
          yield frame.value
          continue
        }
        const transfer = frame.transfer
        if (!transferFrames || !isRecord(transfer) || typeof transfer.transferId !== 'string' || 'value' in frame) {
          throw new RemoteGatewayError('INVALID_MESSAGE', 'Unexpected Harness stream transfer.')
        }
        let value: unknown
        try {
          const decoded = await this.readTransfer(transfer, transfer.transferId, readSignal, () => DEFAULT_TRANSFER_CHUNK_TIMEOUT_MS)
          if (!isRecord(decoded) || decoded.streamId !== streamId || decoded.hasValue !== true || 'transfer' in decoded) {
            throw new RemoteGatewayError('INVALID_MESSAGE', 'The transferred Harness frame does not match its stream.')
          }
          value = decoded.value
        } finally {
          await this.client.rpc('harness.remote.transfer.close', { transferId: transfer.transferId }, undefined,
            { timeoutMs: TRANSFER_CLOSE_TIMEOUT_MS }).catch(() => undefined)
        }
        if (readSignal.aborted) return
        yield value
      }
    } finally {
      await dispose()
    }
  }

  private async callTransferred(
    encoded: Uint8Array,
    signal: AbortSignal,
    options?: RemoteGatewayOptions,
    defaultCommitTimeoutMs?: number,
  ): Promise<unknown> {
    if (encoded.byteLength > MAX_HARNESS_API_TRANSFER_BYTES) {
      throw new RemoteGatewayError('INVALID_MESSAGE', 'The Harness Remote request exceeds the transfer limit.')
    }
    const maxResponseBytes = transferResponseLimit(options)
    const totalChunks = Math.ceil(encoded.byteLength / HARNESS_API_TRANSFER_CHUNK_BYTES)
    const transferBudgetMs = Math.max(DEFAULT_TRANSFER_TIMEOUT_MS, totalChunks * 2_000)
    const overallTimeoutMs = options?.timeoutMs
      ?? (defaultCommitTimeoutMs === undefined ? transferBudgetMs : defaultCommitTimeoutMs + transferBudgetMs)
    if (!Number.isSafeInteger(overallTimeoutMs) || overallTimeoutMs <= 0 || overallTimeoutMs > 2_147_483_647) {
      throw new RemoteGatewayError('INVALID_MESSAGE', 'The requested Harness transfer timeout is invalid.')
    }
    const deadline = performance.now() + overallTimeoutMs
    const customChunkTimeout = transferChunkTimeout(options)
    const transferId = createRemoteId()

    const stepTimeout = (step: string, limitMs = overallTimeoutMs, details: Record<string, unknown> = {}): number => {
      const remainingMs = Math.floor(deadline - performance.now())
      if (remainingMs <= 0) {
        throw new RemoteGatewayError(
          'RPC_TIMEOUT',
          `The Harness Remote transfer timed out after ${overallTimeoutMs}ms before step: ${step}.`,
          { transferId, step, totalChunks, timeoutMs: overallTimeoutMs, ...details },
        )
      }
      // RemoteClientCore accepts only positive integer timer durations.
      return Math.min(remainingMs, limitMs)
    }

    let opened = false
    try {
      await this.client.rpc('harness.remote.transfer.open', {
        transferId,
        totalBytes: encoded.byteLength,
        totalChunks,
      }, signal, { ...options, timeoutMs: stepTimeout('open', customChunkTimeout ?? DEFAULT_TRANSFER_CHUNK_TIMEOUT_MS) })
      opened = true
      for (let index = 0; index < totalChunks; index += 1) {
        const start = index * HARNESS_API_TRANSFER_CHUNK_BYTES
        const chunk = encoded.subarray(start, Math.min(start + HARNESS_API_TRANSFER_CHUNK_BYTES, encoded.byteLength))
        await this.client.rpc('harness.remote.transfer.chunk', {
          transferId,
          index,
          data: bytesToBase64(chunk),
        }, signal, { ...options, timeoutMs: stepTimeout(`chunk:${index}`, customChunkTimeout ?? DEFAULT_TRANSFER_CHUNK_TIMEOUT_MS) })
      }
      const committed = await this.client.rpc<HarnessApiTransferCommitResult>(
        'harness.remote.transfer.commit',
        { transferId },
        signal,
        // Commit runs the endpoint itself, so retain long Office conversion budgets.
        { ...options, timeoutMs: stepTimeout('commit') },
      )
      if (committed.kind === 'inline') return committed.response
      return await this.readTransfer(committed, transferId, signal, (index, details) =>
        stepTimeout(`read:${index}`, customChunkTimeout ?? DEFAULT_TRANSFER_CHUNK_TIMEOUT_MS, details), options, maxResponseBytes)
    } finally {
      // Best-effort and bounded: the close may go out while unwinding an abort.
      if (opened) {
        await this.client.rpc('harness.remote.transfer.close', { transferId }, undefined, {
          timeoutMs: TRANSFER_CLOSE_TIMEOUT_MS,
        }).catch(() => undefined)
      }
    }
  }

  private async readTransfer(
    committed: Extract<HarnessApiTransferCommitResult, { kind: 'chunked' }>,
    transferId: string,
    signal: AbortSignal,
    readTimeout: (index: number, details: Record<string, unknown>) => number,
    options?: RemoteGatewayOptions,
    maxResponseBytes?: number,
  ): Promise<unknown> {
    if (committed.kind !== 'chunked'
      || committed.transferId !== transferId
      || !Number.isSafeInteger(committed.totalBytes)
      || committed.totalBytes <= 0
      || committed.totalBytes > MAX_HARNESS_API_TRANSFER_BYTES
      || !Number.isSafeInteger(committed.totalChunks)
      || committed.totalChunks !== Math.ceil(committed.totalBytes / HARNESS_API_TRANSFER_CHUNK_BYTES)) {
      throw new RemoteGatewayError('INVALID_MESSAGE', 'The remote Host returned an invalid Harness Remote transfer descriptor.')
    }
    // Checked before allocating: an oversized response must not reserve hundreds of megabytes.
    if (maxResponseBytes !== undefined && committed.totalBytes > maxResponseBytes) {
      throw new RemoteGatewayError(
        'RESPONSE_TOO_LARGE',
        'The remote Harness response exceeds the requested transfer limit.',
        { totalBytes: committed.totalBytes, maxResponseBytes },
      )
    }
    const responseBytes = new Uint8Array(committed.totalBytes)
    let offset = 0
    for (let index = 0; index < committed.totalChunks; index += 1) {
      const chunkTimeoutMs = readTimeout(index, {
        index, receivedChunks: index, totalChunks: committed.totalChunks, totalBytes: committed.totalBytes,
      })
      try {
        const result = await this.client.rpc<HarnessApiTransferReadResult>(
          'harness.remote.transfer.read',
          { transferId, index },
          signal,
          { ...options, timeoutMs: chunkTimeoutMs },
        )
        if (result.transferId !== transferId || result.index !== index) {
          throw new RemoteGatewayError('INVALID_MESSAGE', 'The remote Host returned an out-of-order Harness Remote transfer chunk.', {
            transferId,
            index,
            receivedChunks: index,
            totalChunks: committed.totalChunks,
          })
        }
        const chunk = base64ToBytes(result.data)
        const expectedBytes = Math.min(HARNESS_API_TRANSFER_CHUNK_BYTES, committed.totalBytes - offset)
        if (chunk.byteLength !== expectedBytes) {
          throw new RemoteGatewayError('INVALID_MESSAGE', 'The remote Host returned an invalid Harness Remote transfer chunk.', {
            transferId,
            index,
            receivedChunks: index,
            totalChunks: committed.totalChunks,
          })
        }
        responseBytes.set(chunk, offset)
        offset += chunk.byteLength
      } catch (error) {
        if (error instanceof RemoteGatewayError) throw error
        if (signal.aborted || hasErrorCode(error, 'RPC_ABORTED')) throw error
        if (hasErrorCode(error, 'RPC_TIMEOUT')) {
          throw new RemoteGatewayError(
            'RPC_TIMEOUT',
            `The Harness Remote transfer timed out while reading chunk ${index + 1}/${committed.totalChunks} after ${chunkTimeoutMs}ms.`,
            { transferId, index, receivedChunks: index, totalChunks: committed.totalChunks, timeoutMs: chunkTimeoutMs },
            { cause: error },
          )
        }
        throw new RemoteGatewayError(
          error instanceof Error && 'code' in error && typeof error.code === 'string' ? error.code : 'TRANSFER_FAILED',
          `Failed reading Harness Remote transfer chunk ${index + 1}/${committed.totalChunks}: ${error instanceof Error ? error.message : String(error)}`,
          { transferId, index, receivedChunks: index, totalChunks: committed.totalChunks, offset },
          { cause: error },
        )
      }
    }
    try {
      return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(responseBytes)) as unknown
    } catch (error) {
      throw new RemoteGatewayError(
        'INVALID_MESSAGE',
        `The Harness Remote transfer payload could not be decoded as JSON: ${error instanceof Error ? error.message : String(error)}`,
        { transferId, totalBytes: committed.totalBytes, totalChunks: committed.totalChunks },
        { cause: error },
      )
    }
  }

}

class RemoteGatewayStreamController implements RemoteGatewayStream {
  constructor(
    private readonly generator: AsyncGenerator<unknown>,
    private readonly remoteClose: { enabled: boolean },
    private readonly dispose: () => Promise<void>,
  ) {}

  [Symbol.asyncIterator](): AsyncIterator<unknown> {
    return this.generator
  }

  async close(notifyRemote = true): Promise<void> {
    this.remoteClose.enabled = notifyRemote
    await this.dispose()
    await this.generator.return(undefined)
  }
}

class AsyncValueQueue implements AsyncIterable<unknown> {
  private readonly values: unknown[] = []
  private readonly waiters: Array<(result: IteratorResult<unknown>) => void> = []
  private closed = false
  private error?: Error

  push(value: unknown): void {
    if (this.closed) return
    const waiter = this.waiters.shift()
    if (waiter === undefined) this.values.push(value)
    else waiter({ done: false, value })
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    for (const waiter of this.waiters.splice(0)) waiter({ done: true, value: undefined })
  }

  fail(error: Error): void {
    if (this.closed) return
    this.error = error
    this.close()
  }

  async *[Symbol.asyncIterator](): AsyncIterator<unknown> {
    while (true) {
      if (this.values.length > 0) {
        yield this.values.shift()
        continue
      }
      if (this.closed) {
        if (this.error !== undefined) throw this.error
        return
      }
      const next = await new Promise<IteratorResult<unknown>>(resolve => this.waiters.push(resolve))
      if (next.done) {
        if (this.error !== undefined) throw this.error
        return
      }
      yield next.value
    }
  }
}

function routeStreamEvent(event: EventPayload, streamId: string, queue: AsyncValueQueue): void {
  if (event.event === 'harness.remote.frame') {
    const data = event.data as Partial<HarnessRemoteFrameData>
    if (data.streamId === streamId && data.hasValue === true) queue.push(data)
    return
  }
  if (event.event !== 'harness.remote.stream.closed') return
  const data = event.data as Partial<HarnessRemoteStreamClosedData>
  if (data.streamId !== streamId) return
  if (data.reason === 'failed') {
    const failure = data.failure
    queue.fail(remoteFailure({
      code: typeof failure?.code === 'string' ? failure.code : 'internal',
      message: typeof failure?.message === 'string' ? failure.message : 'The remote Harness stream failed.',
      details: isRecord(failure?.details) ? failure.details : {},
    }))
  } else {
    queue.close()
  }
}

function parseRpcResult<T>(value: unknown): RemoteGatewayResult<T> {
  if (!isRecord(value)) throw new RemoteGatewayError('INVALID_MESSAGE', 'The remote Host returned an invalid Gateway result.')
  if (value.ok === true) return Object.hasOwn(value, 'value') ? { ok: true, value: value.value as T } : { ok: true }
  if (value.ok !== false || !isRecord(value.error)
    || typeof value.error.code !== 'string'
    || typeof value.error.message !== 'string'
    || !isRecord(value.error.details)) {
    throw new RemoteGatewayError('INVALID_MESSAGE', 'The remote Host returned an invalid Gateway failure.')
  }
  return {
    ok: false,
    error: { code: value.error.code, message: value.error.message, details: value.error.details },
  }
}

const BINARY_RESULT_ENDPOINTS = new Set(['workspaceFiles/readBytes', 'officeKit/render', 'officeToPdf/render'])

/** Restore bounded native workspace binary fields after the JSON-only Remote carrier. */
function normalizeWorkspaceBinaryResult<T>(endpoint: string, value: T | undefined): T | undefined {
  if (!BINARY_RESULT_ENDPOINTS.has(endpoint)) return value
  if (!isRecord(value) || typeof value.data !== 'string') return value
  return { ...value, data: base64ToBytes(value.data) } as T
}

function remoteFailure(failure: RemoteGatewayFailure): RemoteGatewayError {
  return new RemoteGatewayError(failure.code, failure.message, failure.details)
}

function transferResponseLimit(options: RemoteGatewayOptions | undefined): number | undefined {
  const maxResponseBytes = options?.maxResponseBytes
  if (maxResponseBytes === undefined) return undefined
  if (!Number.isSafeInteger(maxResponseBytes) || maxResponseBytes <= 0) {
    throw new RemoteGatewayError('INVALID_MESSAGE', 'The requested Harness transfer response limit is invalid.')
  }
  return Math.min(maxResponseBytes, MAX_HARNESS_API_TRANSFER_BYTES)
}

function transferChunkTimeout(options: RemoteGatewayOptions | undefined): number | undefined {
  const chunkTimeoutMs = options?.chunkTimeoutMs
  if (chunkTimeoutMs === undefined) return undefined
  if (!Number.isSafeInteger(chunkTimeoutMs) || chunkTimeoutMs <= 0 || chunkTimeoutMs > 2_147_483_647) {
    throw new RemoteGatewayError('INVALID_MESSAGE', 'The requested Harness transfer chunk timeout is invalid.')
  }
  return chunkTimeoutMs
}

function base64ToBytes(value: string): Uint8Array {
  return decodeCanonicalBase64(value, {
    canonical: true,
    createError: reason => new RemoteGatewayError(
      'INVALID_MESSAGE',
      reason === 'invalid'
        ? 'The remote Host returned malformed Harness Remote transfer data.'
        : 'The remote Host returned non-canonical Harness Remote transfer data.',
    ),
  })
}

export function createRemoteId(): string {
  const crypto = globalThis.crypto
  if (crypto?.randomUUID !== undefined) return crypto.randomUUID()
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function hasErrorCode(error: unknown, code: string): boolean {
  return error instanceof Error && 'code' in error && error.code === code
}

function isVersionAtLeast(value: string | undefined, minimum: readonly [number, number, number]): boolean {
  const match = value?.match(/^v?(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/)
  if (match === undefined || match === null) return false
  const version = match.slice(1, 4).map(part => Number(part))
  for (let index = 0; index < minimum.length; index += 1) {
    const part = version[index] ?? 0
    const expected = minimum[index] ?? 0
    if (part > expected) return true
    if (part < expected) return false
  }
  return true
}
