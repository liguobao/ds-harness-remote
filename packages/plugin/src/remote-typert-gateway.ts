import { canReplayOversizedResponse, RemoteClientError, WorkspaceDownloads, type RemoteClientCore, type RemoteRpcOptions } from '@ds-harness-remote/client-core'
import {
  base64ToBytes as decodeCanonicalBase64,
  BINARY_WORKSPACE_READ_CAPABILITY,
  bytesToBase64,
  HARNESS_API_TRANSFER_CHUNK_BYTES,
  MAX_HARNESS_API_TRANSFER_BYTES,
  MAX_COMPLETE_WORKSPACE_READ_BYTES,
  type EventPayload,
  type HarnessApiTransferCommitResult,
  type HarnessApiTransferReadResult,
  type HarnessRemoteFrameData,
  type HarnessRemoteStreamClosedData,
} from '@ds-harness-remote/protocol'
import { uuidV7 } from './ids.js'
import {
  canonicalUnaryHistoryKey,
  extractSessionIdFromGatewayPayload,
  isSessionMutationEndpoint,
  RemoteSessionHistoryCache,
} from './session-history-cache.js'
import {
  normalizeAssistantMessageStreamValue,
  normalizeLegacySessionGatewayValue,
  type SessionFormatCompatibility,
} from './session-format-compat.js'
import type {
  RemoteTypertGatewayTarget,
  TypertGatewayRequest,
  TypertRpcResult,
} from './typert-gateway-contract.js'

const DIRECT_REMOTE_CALL_BYTES = 2 * 1024 * 1024
const SESSION_LIST_TIMEOUT_MS = 60_000
const SPEECH_TRANSCRIBE_TIMEOUT_MS = 3 * 60_000
const WELCOME_NOTICE_NAMESPACE = 'ui-settings-general'
const WELCOME_NOTICE_FIELD = 'welcomeNoticeVersion'
const WELCOME_NOTICE_VERSION = '2026-08-13.1'

export const WORKSPACE_BINARY_ENDPOINTS = new Set([
  'workspaceFiles/readBytes',
  'officeToPdf/render',
  'officeKit/render',
])

/** Client-side alpha Gateway carrier over the authenticated Remote channel. */
export class RemoteTypertGateway implements RemoteTypertGatewayTarget {
  private frameTransfers?: boolean
  private workspaceFeatures?: { binaryReads: boolean; downloads: WorkspaceDownloads }
  constructor(
    private readonly client: RemoteClientCore,
    private readonly compatibility?: SessionFormatCompatibility,
    private readonly harnessVersion?: string,
    // Native snapshot consumers treat wire errors as terminal. Their local
    // carrier is reset by subscribeRemoteRecovery only after reauthentication.
    private readonly deferStreamDisconnect = false,
    private readonly historyCache: RemoteSessionHistoryCache = new RemoteSessionHistoryCache(),
  ) {}

  async invoke(request: TypertGatewayRequest): Promise<unknown> {
    const result = await this.dispatch(
      `${request.namespace}/${request.method}`,
      { args: request.args },
      request.signal ?? new AbortController().signal,
    )
    if (result.ok) return result.value
    throw remoteFailure(result.error)
  }

  async dispatch(
    endpoint: string,
    payload: unknown,
    signal: AbortSignal,
  ): Promise<TypertRpcResult> {
    if (endpoint === 'workspace/delete') {
      this.historyCache.clear()
    } else if (isSessionMutationEndpoint(endpoint)) {
      const mutatedSessionId = extractSessionIdFromGatewayPayload(payload)
      if (mutatedSessionId !== undefined) this.historyCache.invalidateSession(mutatedSessionId)
    }
    if (endpoint === 'session/page' || endpoint === 'session/history' || endpoint === 'session/projections') {
      const sessionId = extractSessionIdFromGatewayPayload(payload)
      if (sessionId !== undefined) {
        const key = canonicalUnaryHistoryKey(endpoint, payload)
        const cached = this.historyCache.getUnary(this.client, sessionId, key)
          ?? (endpoint === 'session/page' ? this.historyCache.slicePageFromSnapshot(this.client, sessionId, payload) : undefined)
        if (cached !== undefined) return { ok: true, value: cached }
        return await this.historyCache.runSingleFlightUnary<TypertRpcResult>(
          this.client,
          sessionId,
          key,
          signal,
          async sharedSignal => {
            const readEpoch = this.historyCache.beginReadEpoch()
            try {
              const result = await this.dispatchRemote(endpoint, payload, sharedSignal)
              if (result.ok) {
                this.historyCache.setUnary(this.client, sessionId, key, result.value, readEpoch)
              }
              return result
            } catch (error) {
              if (!sharedSignal.aborted && !(isRecord(error) && error.isDSHRemoteError === true)) {
                const fallback = this.historyCache.getFallbackUnary(sessionId, endpoint, key, payload)
                if (fallback !== undefined) return { ok: true, value: fallback }
              }
              throw error
            }
          },
        )
      }
    }
    const result = await this.dispatchRemote(endpoint, payload, signal)
    if (isSessionMutationEndpoint(endpoint)) {
      const mutatedSessionId = extractSessionIdFromGatewayPayload(payload)
      if (mutatedSessionId !== undefined) this.historyCache.invalidateSession(mutatedSessionId)
    }
    return result
  }

  private async dispatchRemote(
    endpoint: string,
    payload: unknown,
    signal: AbortSignal,
  ): Promise<TypertRpcResult> {
    // The Remote Gateway contract requires a single plain-object `args` field.
    // Keep the payload unchanged here: converting it to positional arrays makes
    // current Hosts reject even empty calls such as `llm/listProviders`.
    const rpcOptions: RemoteRpcOptions | undefined = endpoint === 'speech/transcribe'
      ? { timeoutMs: SPEECH_TRANSCRIBE_TIMEOUT_MS }
      : endpoint === 'session/list'
        ? { timeoutMs: SESSION_LIST_TIMEOUT_MS }
        : undefined
    const request = { endpoint, payload }
    const encoded = new TextEncoder().encode(JSON.stringify(request))
    let response: unknown
    const office = foregroundOfficeRequest(endpoint, payload)
    const completeRead = endpoint === 'workspaceFiles/readBytes' && isCompleteWorkspaceRead(payload)
    const features = office || completeRead ? await this.getWorkspaceFeatures(signal) : undefined
    if (office && features?.downloads.office) {
      const value = await features.downloads.render({
        sessionId: office.sessionId, path: office.path, signal, maxBytes: MAX_HARNESS_API_TRANSFER_BYTES,
      }, office.namespace, 120_000)
      response = { ok: true, value }
    } else if (completeRead && features?.binaryReads) {
      response = await this.readBinaryWorkspaceFile(payload, signal)
    } else if (encoded.byteLength > DIRECT_REMOTE_CALL_BYTES) {
      response = await this.callTransferred(encoded, signal, rpcOptions)
    } else {
      try {
        response = rpcOptions === undefined
          ? await this.client.rpc<unknown>('harness.remote.call', request, signal)
          : await this.client.rpc<unknown>('harness.remote.call', request, signal, rpcOptions)
      } catch (error) {
        if (!hasErrorCode(error, 'RESPONSE_TOO_LARGE') || !canReplayOversizedResponse(endpoint, payload)) throw error
        response = await this.callTransferred(encoded, signal, rpcOptions)
      }
    }
    const result = normalizeThemeSettingsResult(endpoint, parseRpcResult(response))
    const settingsResult = this.normalizeLegacyWelcomeSettings(endpoint, payload, result)
    if (settingsResult !== undefined) return settingsResult
    if (result.ok) {
      const value = this.compatibility === 'legacy-to-v3'
        ? normalizeLegacySessionGatewayValue(endpoint, result.value)
        : normalizeAssistantMessageStreamValue(endpoint, result.value)
      return { ...result, value: normalizeProjectionResult(endpoint, normalizeWorkspaceBinaryResult(endpoint, value)) }
    }
    return result
  }

  private legacyWelcomeAcknowledged = false
  private settingsDescribeValue?: Record<string, unknown>

  /** DSH <=0.1.6 cannot persist the 0.1.7 welcome acknowledgement remotely. */
  private normalizeLegacyWelcomeSettings(endpoint: string, payload: unknown, result: TypertRpcResult): TypertRpcResult | undefined {
    if (!isLegacyRemoteHost(this.harnessVersion)) return undefined
    if (endpoint === 'settings/describe' && result.ok && isRecord(result.value)) {
      this.settingsDescribeValue = result.value
      return this.legacyWelcomeAcknowledged ? { ...result, value: patchWelcomeDescribe(result.value) } : undefined
    }
    if (endpoint !== 'settings/mutate' || !isRecord(payload) || !isRecord(payload.args)) return undefined
    const args = payload.args
    if (args.ns !== WELCOME_NOTICE_NAMESPACE || !isWelcomeNoticeOperation(args.ops)) return undefined
    // Older Hosts reject the 0.1.7 onboarding field before returning a usable
    // settings snapshot. Treat the acknowledgement as client-local in that
    // case; a later describe is patched when one becomes available.
    const value = patchWelcomeDescribe(this.settingsDescribeValue ?? { namespaces: [] })
    this.legacyWelcomeAcknowledged = true
    return { ok: true, value }
  }

  async open(endpoint: string, payload: unknown, signal: AbortSignal): Promise<AsyncIterable<unknown>> {
    signal.throwIfAborted()
    if (endpoint === 'session/follow') {
      const sessionId = extractSessionIdFromGatewayPayload(payload)
      // Desktop seeds permissions from the opening snapshot. Its follow reader
      // accepts only journal entries and assistant frames after that snapshot,
      // so a synthetic projection delta cannot correct a stale permission preset.
      const args = isRecord(payload) && isRecord(payload.args) ? payload.args : payload
      const request = isRecord(args) && isRecord(args.request) ? args.request : args
      if (isRecord(request) && (request.activate === true || request.assistantStream === true)) {
        return this.openRaw(endpoint, payload, signal, sessionId)
      }
      const cached = sessionId === undefined
        ? undefined
        : this.historyCache.getFollowSnapshot(this.client, sessionId)
      if (cached !== undefined && cached.sameClient && sessionId !== undefined) {
        return this.iterateWithCachedSnapshot(sessionId, cached.snapshot, cached.cursor, endpoint, payload, signal)
      }
      try {
        return await this.openRaw(endpoint, payload, signal, sessionId, cached?.snapshot)
      } catch (error) {
        if (cached !== undefined && !signal.aborted && !(isRecord(error) && error.isDSHRemoteError === true)) {
          return this.iterateFallbackSnapshot(cached.snapshot, signal)
        }
        throw error
      }
    }
    return this.openRaw(endpoint, payload, signal)
  }

  private async openRaw(
    endpoint: string,
    payload: unknown,
    signal: AbortSignal,
    sessionId?: string,
    fallbackSnapshot?: Record<string, unknown>,
  ): Promise<AsyncIterable<unknown>> {
    signal.throwIfAborted()
    const streamId = uuidV7()
    const queue = new AsyncValueQueue()
    const lifetime = new AbortController()
    const transferSignal = AbortSignal.any([signal, lifetime.signal])
    let disconnected = false
    const unsubscribe = this.client.onEvent(event => routeStreamEvent(event, streamId, queue))
    const unsubscribeClose = this.client.onClose(() => {
      disconnected = true
      lifetime.abort()
      queue.fail(new RemoteClientError('TRANSPORT_CLOSED', 'The remote Harness stream transport closed.'))
    })
    const onAbort = () => {
      lifetime.abort()
      queue.close()
      unsubscribe()
      unsubscribeClose()
      void this.client.rpc('harness.remote.stream.close', { streamId }, undefined, { timeoutMs: 5000 }).catch(() => undefined)
    }
    signal.addEventListener('abort', onAbort, { once: true })
    try {
      if (this.frameTransfers === undefined) {
        const description = await this.client.rpc<unknown>('harness.transport.describe', {}, signal)
        this.frameTransfers = isRecord(description) && Array.isArray(description.capabilities)
          && description.capabilities.includes('harness.remote.stream.transfer.v1')
      }
      signal.throwIfAborted()
      await this.client.rpc('harness.remote.stream.open', {
        streamId, endpoint, payload, ...(this.frameTransfers ? { transferFrames: true } : {}),
      }, signal)
    } catch (error) {
      signal.removeEventListener('abort', onAbort)
      unsubscribe()
      unsubscribeClose()
      lifetime.abort()
      void this.client.rpc('harness.remote.stream.close', { streamId }).catch(() => undefined)
      await this.deferDisconnect(error, disconnected, signal)
      throw error
    }
    return this.iterate(
      streamId,
      endpoint,
      queue,
      unsubscribe,
      unsubscribeClose,
      signal,
      onAbort,
      lifetime,
      transferSignal,
      () => disconnected,
      sessionId,
      fallbackSnapshot,
    )
  }

  private async *iterateWithCachedSnapshot(
    sessionId: string,
    cachedSnapshot: Record<string, unknown>,
    initialCursor: number,
    endpoint: string,
    payload: unknown,
    signal: AbortSignal,
  ): AsyncGenerator<unknown> {
    const upstreamController = new AbortController()
    const onAbort = () => upstreamController.abort()
    signal.addEventListener('abort', onAbort, { once: true })
    const upstreamPromise = this.openRaw(endpoint, payload, upstreamController.signal, sessionId)
    void upstreamPromise.catch(() => undefined)
    let upstreamIterator: AsyncIterator<unknown> | undefined
    let lastCursor = initialCursor
    let assistantRevision = 0
    let resyncRequired = false
    const backfillRange = async (fromExclusive: number, toInclusive: number): Promise<Array<Record<string, unknown> & { event: Record<string, unknown> & { seq: number } }> | undefined> => {
      const missingCount = toInclusive - fromExclusive
      if (missingCount <= 0) return []
      if (missingCount > 200) return undefined
      const backfilled = await this.dispatchRemote(
        'session/page',
        {
          args: {
            request: {
              address: { kind: 'session', sessionId },
              throughSeq: toInclusive,
              maxMessages: missingCount,
            },
          },
        },
        upstreamController.signal,
      ).catch(() => undefined)
      if (!backfilled?.ok || !isRecord(backfilled.value) || !Array.isArray(backfilled.value.records)) {
        return undefined
      }
      const records = backfilled.value.records.filter(
        (record): record is Record<string, unknown> & { event: Record<string, unknown> & { seq: number } } =>
          isRecord(record) && isRecord(record.event) && typeof record.event.seq === 'number'
          && record.event.seq > fromExclusive && record.event.seq <= toInclusive,
      )
      if (records.length !== missingCount) return undefined
      for (let index = 0; index < records.length; index += 1) {
        if (records[index]!.event.seq !== fromExclusive + index + 1) return undefined
      }
      return records
    }
    try {
      signal.throwIfAborted()
      yield cachedSnapshot
      const upstream = await upstreamPromise
      upstreamIterator = upstream[Symbol.asyncIterator]()
      while (true) {
        const next = await upstreamIterator.next()
        if (next.done) break
        const item = next.value
        if (isRecord(item) && item.type === 'snapshot') {
          const upstreamCursor = typeof item.cursor === 'number' ? item.cursor : lastCursor
          if (upstreamCursor < lastCursor) {
            this.historyCache.recordFollowSnapshot(this.client, sessionId, item)
            resyncRequired = true
            throw new RemoteClientError('TRANSPORT_CLOSED', 'Remote session history cursor was reset; reopen to resync.')
          }
          if (Array.isArray(item.records)) {
            const newerRecords = item.records.filter(
              (record): record is Record<string, unknown> & { event: Record<string, unknown> & { seq: number } } =>
                isRecord(record) && isRecord(record.event) && typeof record.event.seq === 'number' && record.event.seq > lastCursor,
            )
            for (const record of newerRecords) {
              if (record.event.seq <= lastCursor) continue
              if (record.event.seq > lastCursor + 1) {
                const recovered = await backfillRange(lastCursor, record.event.seq - 1)
                if (recovered === undefined) {
                  this.historyCache.recordFollowSnapshot(this.client, sessionId, item)
                  resyncRequired = true
                  throw new RemoteClientError('TRANSPORT_CLOSED', 'Remote session history gap requires resync.')
                }
                this.historyCache.prependBackfilledRecords(this.client, sessionId, recovered)
                for (const missing of recovered) {
                  lastCursor = missing.event.seq
                  yield missing
                }
              }
              lastCursor = record.event.seq
              yield record
            }
          }
          if (upstreamCursor > lastCursor) {
            const recovered = await backfillRange(lastCursor, upstreamCursor)
            if (recovered === undefined) {
              this.historyCache.recordFollowSnapshot(this.client, sessionId, item)
              resyncRequired = true
              throw new RemoteClientError('TRANSPORT_CLOSED', 'Remote session history cursor gap requires resync.')
            }
            this.historyCache.prependBackfilledRecords(this.client, sessionId, recovered)
            for (const missing of recovered) {
              lastCursor = missing.event.seq
              yield missing
            }
          }
          if (isRecord(item.projections) && isRecord(item.projections.values)) {
            const cachedProjections = isRecord(cachedSnapshot.projections) && isRecord(cachedSnapshot.projections.values)
              ? cachedSnapshot.projections.values
              : undefined
            const asOfSeq = typeof item.projections.asOfSeq === 'number' ? item.projections.asOfSeq : lastCursor
            for (const [key, value] of Object.entries(item.projections.values)) {
              if (cachedProjections === undefined || JSON.stringify(cachedProjections[key]) !== JSON.stringify(value)) {
                yield { type: 'projection', key, seq: asOfSeq, value }
              }
            }
          }
          if (isRecord(item.assistantStream)) {
            const cachedAssistant = isRecord(cachedSnapshot.assistantStream) ? cachedSnapshot.assistantStream : undefined
            const hasActiveStream = item.assistantStream.active === true
              || item.assistantStream.message != null
              || (Array.isArray(item.assistantStream.entries) && item.assistantStream.entries.length > 0)
            const cachedHadActiveStream = cachedAssistant !== undefined && (
              cachedAssistant.active === true
              || cachedAssistant.message != null
              || (Array.isArray(cachedAssistant.entries) && cachedAssistant.entries.length > 0)
            )
            if (hasActiveStream || cachedHadActiveStream) {
              yield {
                type: 'assistant-stream',
                frame: {
                  ...item.assistantStream,
                  revision: ++assistantRevision,
                },
              }
            }
          }
          continue
        }
        if (isRecord(item) && item.type === 'event' && isRecord(item.event) && typeof item.event.seq === 'number') {
          if (item.event.seq <= lastCursor) continue
          if (item.event.seq > lastCursor + 1) {
            const recovered = await backfillRange(lastCursor, item.event.seq - 1)
            if (recovered === undefined) {
              this.historyCache.invalidateSession(sessionId)
              resyncRequired = true
              throw new RemoteClientError('TRANSPORT_CLOSED', 'Remote session live event gap requires resync.')
            }
            this.historyCache.prependBackfilledRecords(this.client, sessionId, [...recovered, item])
            for (const missing of recovered) {
              lastCursor = missing.event.seq
              yield missing
            }
          }
          lastCursor = item.event.seq
          yield item
          continue
        }
        if (isRecord(item) && item.type === 'assistant-stream' && isRecord(item.frame)) {
          yield {
            ...item,
            frame: {
              ...item.frame,
              revision: ++assistantRevision,
            },
          }
          continue
        }
        yield item
      }
    } catch (error) {
      if (signal.aborted) return
      if (resyncRequired || (isRecord(error) && error.isDSHRemoteError === true)) throw error
      if (this.deferStreamDisconnect) {
        await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
        return
      }
      throw error
    } finally {
      signal.removeEventListener('abort', onAbort)
      upstreamController.abort()
      await upstreamIterator?.return?.().catch(() => undefined)
    }
  }

  private async *iterateFallbackSnapshot(
    snapshot: Record<string, unknown>,
    signal: AbortSignal,
  ): AsyncGenerator<unknown> {
    signal.throwIfAborted()
    yield snapshot
    if (this.deferStreamDisconnect && !signal.aborted) {
      await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
    }
  }

  private async *iterate(
    streamId: string,
    endpoint: string,
    queue: AsyncValueQueue,
    unsubscribe: () => void,
    unsubscribeClose: () => void,
    signal: AbortSignal,
    onAbort: () => void,
    lifetime: AbortController,
    transferSignal: AbortSignal,
    disconnected: () => boolean,
    sessionId?: string,
    fallbackSnapshot?: Record<string, unknown>,
  ): AsyncGenerator<unknown> {
    let resolvedSessionId = sessionId ?? ''
    try {
      for await (const item of queue) {
        let frame = item as HarnessRemoteFrameData
        if (frame.transfer !== undefined) {
          if (!this.frameTransfers || Object.hasOwn(frame, 'value')) throw new Error('Unnegotiated or ambiguous Harness Remote stream transfer')
          const descriptor = frame.transfer
          try {
            const decoded = await this.readTransferred(descriptor, transferSignal)
            if (!isRecord(decoded) || decoded.streamId !== streamId || decoded.hasValue !== true || Object.hasOwn(decoded, 'transfer')) {
              throw new Error('Invalid Harness Remote transferred stream frame')
            }
            frame = decoded as unknown as HarnessRemoteFrameData
          } finally {
            if (typeof descriptor.transferId === 'string') {
              await this.client.rpc('harness.remote.transfer.close', { transferId: descriptor.transferId }, undefined, { timeoutMs: 5000 }).catch(() => undefined)
            }
          }
        }
        transferSignal.throwIfAborted()
        const value = frame.value
        const normalized = this.compatibility === 'legacy-to-v3'
          ? normalizeLegacySessionGatewayValue(endpoint, value)
          : normalizeAssistantMessageStreamValue(endpoint, value)
        if (endpoint === 'session/follow' && isRecord(normalized)) {
          if (normalized.type === 'snapshot') {
            if (resolvedSessionId.length === 0 && isRecord(normalized.header) && typeof normalized.header.id === 'string') {
              resolvedSessionId = normalized.header.id
            }
            this.historyCache.recordFollowSnapshot(this.client, resolvedSessionId, normalized)
          } else {
            this.historyCache.recordFollowFrame(this.client, resolvedSessionId, normalized)
          }
        }
        yield normalized
      }
    } catch (error) {
      void fallbackSnapshot
      await this.deferDisconnect(error, disconnected(), signal)
      throw error
    } finally {
      lifetime.abort()
      signal.removeEventListener('abort', onAbort)
      unsubscribe()
      unsubscribeClose()
      queue.close()
      await this.client.rpc('harness.remote.stream.close', { streamId }).catch(() => undefined)
    }
  }

  private async deferDisconnect(error: unknown, disconnected: boolean, signal: AbortSignal): Promise<void> {
    if (!this.deferStreamDisconnect || !disconnected || signal.aborted) return
    // Host business/permission failures remain terminal, even if a transport
    // close races them. Only the actual onClose path may defer a failure;
    // queue overflow uses TRANSPORT_CLOSED too but must not hang forever.
    if (isRecord(error) && error.isDSHRemoteError === true) return
    // Keep the native consumer alive until its carrier is replaced (or the
    // page/selection is disposed). Do not reopen streams or replay RPCs here.
    await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
  }

  private async getWorkspaceFeatures(signal: AbortSignal) {
    if (!this.workspaceFeatures) {
      const description = await this.client.rpc<unknown>('harness.transport.describe', {}, signal)
      const capabilities = isRecord(description) && Array.isArray(description.capabilities) ? description.capabilities : []
      this.workspaceFeatures = {
        binaryReads: capabilities.includes(BINARY_WORKSPACE_READ_CAPABILITY),
        downloads: new WorkspaceDownloads(this.client, capabilities),
      }
    }
    return this.workspaceFeatures
  }

  private async readBinaryWorkspaceFile(payload: unknown, signal: AbortSignal): Promise<unknown> {
    const descriptor = await this.client.rpc<unknown>('workspace.read.binary.open', { payload }, signal)
    if (isRecord(descriptor) && descriptor.kind === 'inline') return descriptor.response
    if (!isRecord(descriptor) || typeof descriptor.transferId !== 'string'
      || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(descriptor.transferId)) {
      throw new Error('Invalid binary workspace transfer descriptor.')
    }
    const { transferId, totalBytes, totalChunks, metadata } = descriptor
    try {
      if (descriptor.kind !== 'chunked' || !isRecord(metadata) || 'data' in metadata
        || typeof totalBytes !== 'number' || !Number.isSafeInteger(totalBytes) || totalBytes < 1
        || totalBytes > MAX_COMPLETE_WORKSPACE_READ_BYTES
        || totalChunks !== Math.ceil(totalBytes / HARNESS_API_TRANSFER_CHUNK_BYTES)) {
        throw new Error('Invalid binary workspace transfer descriptor.')
      }
      const data = new Uint8Array(totalBytes)
      for (let index = 0; index < totalChunks; index += 1) {
        const offset = index * HARNESS_API_TRANSFER_CHUNK_BYTES
        const chunk = await this.client.rpc<unknown>('workspace.read.binary.chunk', { transferId, index }, signal)
        if (!isRecord(chunk) || chunk.kind !== 'workspace.binary.chunk'
          || chunk.transferId !== transferId || chunk.index !== index || !(chunk.data instanceof Uint8Array)
          || chunk.data.byteLength !== Math.min(HARNESS_API_TRANSFER_CHUNK_BYTES, totalBytes - offset)) {
          throw new Error('Invalid binary workspace transfer chunk.')
        }
        data.set(chunk.data, offset)
      }
      return { ok: true, value: { ...metadata, data } }
    } finally {
      await this.client.rpc('harness.remote.transfer.close', { transferId }).catch(() => undefined)
    }
  }

  private async callTransferred(encoded: Uint8Array, signal: AbortSignal, rpcOptions?: RemoteRpcOptions): Promise<unknown> {
    if (encoded.byteLength > MAX_HARNESS_API_TRANSFER_BYTES) {
      throw new Error('The Harness Remote request exceeds the transfer limit.')
    }
    const transferId = uuidV7()
    const totalChunks = Math.ceil(encoded.byteLength / HARNESS_API_TRANSFER_CHUNK_BYTES)
    let opened = false
    try {
      await this.client.rpc('harness.remote.transfer.open', {
        transferId,
        totalBytes: encoded.byteLength,
        totalChunks,
      }, signal)
      opened = true
      for (let index = 0; index < totalChunks; index += 1) {
        const start = index * HARNESS_API_TRANSFER_CHUNK_BYTES
        const chunk = encoded.subarray(start, Math.min(start + HARNESS_API_TRANSFER_CHUNK_BYTES, encoded.byteLength))
        await this.client.rpc('harness.remote.transfer.chunk', {
          transferId,
          index,
          data: bytesToBase64(chunk),
        }, signal)
      }
      const committed = rpcOptions === undefined
        ? await this.client.rpc<HarnessApiTransferCommitResult>(
          'harness.remote.transfer.commit',
          { transferId },
          signal,
        )
        : await this.client.rpc<HarnessApiTransferCommitResult>(
          'harness.remote.transfer.commit',
          { transferId },
          signal,
          rpcOptions,
        )
      if (committed.kind === 'inline') return committed.response
      if (committed.transferId !== transferId) {
        throw new Error('The remote Host returned an invalid Harness Remote transfer descriptor.')
      }
      return await this.readTransferred(committed, signal)
    } finally {
      if (opened) await this.client.rpc('harness.remote.transfer.close', { transferId }).catch(() => undefined)
    }
  }

  private async readTransferred(committed: Extract<HarnessApiTransferCommitResult, { kind: 'chunked' }>, signal: AbortSignal): Promise<unknown> {
    if (committed.kind !== 'chunked' || typeof committed.transferId !== 'string'
      || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(committed.transferId)
      || !Number.isSafeInteger(committed.totalBytes) || committed.totalBytes <= 0
      || committed.totalBytes > MAX_HARNESS_API_TRANSFER_BYTES
      || committed.totalChunks !== Math.ceil(committed.totalBytes / HARNESS_API_TRANSFER_CHUNK_BYTES)) {
      throw new Error('The remote Host returned an invalid Harness Remote transfer descriptor.')
    }
    signal.throwIfAborted()
    const { transferId } = committed
    const responseBytes = new Uint8Array(committed.totalBytes)
    let offset = 0
    for (let index = 0; index < committed.totalChunks; index += 1) {
      const result = await this.client.rpc<HarnessApiTransferReadResult>(
        'harness.remote.transfer.read',
        { transferId, index },
        signal,
      )
      if (result.transferId !== transferId || result.index !== index) {
        throw new Error('The remote Host returned an out-of-order Harness Remote transfer chunk.')
      }
      const chunk = base64ToBytes(result.data)
      const expectedBytes = Math.min(HARNESS_API_TRANSFER_CHUNK_BYTES, committed.totalBytes - offset)
      if (chunk.byteLength !== expectedBytes) {
        throw new Error('The remote Host returned an invalid Harness Remote transfer chunk.')
      }
      responseBytes.set(chunk, offset)
      offset += chunk.byteLength
    }
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(responseBytes)) as unknown
  }
}

class AsyncValueQueue implements AsyncIterable<unknown> {
  private readonly values: Array<{ value: unknown; bytes: number }> = []
  private bytes = 0
  private readonly waiters: Array<(result: IteratorResult<unknown>) => void> = []
  private closed = false
  private error?: Error

  push(value: unknown): void {
    if (this.closed) return
    const waiter = this.waiters.shift()
    if (waiter !== undefined) { waiter({ done: false, value }); return }
    const bytes = new TextEncoder().encode(JSON.stringify(value) ?? '').byteLength
    if (this.values.length >= 256 || this.bytes + bytes > 4 * 1024 * 1024) {
      this.values.length = 0; this.bytes = 0
      this.fail(new RemoteClientError('TRANSPORT_CLOSED', 'Remote stream consumer is too slow; reconnect to recover.'))
      return
    }
    this.bytes += bytes
    this.values.push({ value, bytes })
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
        const entry = this.values.shift()!
        this.bytes -= entry.bytes
        yield entry.value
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

function parseRpcResult(value: unknown): TypertRpcResult {
  if (!isRecord(value)) throw new Error('The remote Host returned an invalid Gateway result.')
  if (value.ok === true) return Object.hasOwn(value, 'value') ? { ok: true, value: value.value } : { ok: true }
  if (value.ok !== false || !isRecord(value.error)
    || typeof value.error.code !== 'string'
    || typeof value.error.message !== 'string'
    || !isRecord(value.error.details)) {
    throw new Error('The remote Host returned an invalid Gateway failure.')
  }
  return {
    ok: false,
    error: { code: value.error.code, message: value.error.message, details: value.error.details },
  }
}

function remoteFailure(failure: { code: string; message: string; details: Record<string, unknown> }): Error {
  // v0.1.2-alpha.2+ identifies RemoteError values structurally across bundles and
  // realms. Keep this carrier dependency-free so the same build still runs on
  // older Harness releases, while preserving current stream failures at the local mux.
  return Object.assign(new Error(failure.message), {
    isDSHRemoteError: true as const,
    code: failure.code,
    details: failure.details,
  })
}

function base64ToBytes(value: string): Uint8Array {
  return decodeCanonicalBase64(value, {
    canonical: true,
    createError: reason => new Error(
      reason === 'invalid'
        ? 'The remote Host returned malformed Harness Remote transfer data.'
        : 'The remote Host returned non-canonical Harness Remote transfer data.',
    ),
  })
}

/** Restore binary fields after the JSON-only Remote carrier. */
function normalizeWorkspaceBinaryResult(endpoint: string, value: unknown): unknown {
  if (!WORKSPACE_BINARY_ENDPOINTS.has(endpoint)) return value
  if (!isRecord(value) || typeof value.data !== 'string') return value
  return { ...value, data: base64ToBytes(value.data) }
}

// Only translate the exact scoped foreground call. Other Gateway options must reach the original endpoint.
function foregroundOfficeRequest(endpoint: string, payload: unknown) {
  if (endpoint !== 'officeKit/render' && endpoint !== 'officeToPdf/render') return
  if (!isRecord(payload) || !isRecord(payload.args) || Object.keys(payload).length !== 1) return
  const { workspaceFileScopeId, path, priority } = payload.args
  if (Object.keys(payload.args).length !== 3 || priority !== 'foreground'
    || typeof workspaceFileScopeId !== 'string' || typeof path !== 'string') return
  return { sessionId: workspaceFileScopeId, path, namespace: endpoint === 'officeKit/render' ? 'officeKit' : 'officeToPdf' } as const
}

function isCompleteWorkspaceRead(payload: unknown): boolean {
  if (!isRecord(payload) || !isRecord(payload.args)) return false
  const { args } = payload
  return !('range' in args || 'offset' in args || 'length' in args || 'limit' in args
    || (isRecord(args.options) && 'range' in args.options))
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function hasErrorCode(error: unknown, code: string): boolean {
  return error instanceof Error && 'code' in error && error.code === code
}

function isLegacyRemoteHost(version: string | undefined): boolean {
  if (version === undefined) return false
  const match = /^(?:dsh-)?v?(\d+)\.(\d+)\.(\d+)(?:-|$)/u.exec(version.trim())
  if (match === null) return false
  return Number(match[1]) === 0 && Number(match[2]) === 1 && Number(match[3]) < 7
}

function isWelcomeNoticeOperation(value: unknown): boolean {
  return Array.isArray(value) && value.some(operation => (
    isRecord(operation)
      && operation.op === 'set'
      && Array.isArray(operation.path)
      && operation.path.length === 1
      && operation.path[0] === WELCOME_NOTICE_FIELD
      && operation.value === WELCOME_NOTICE_VERSION
  ))
}

function patchWelcomeDescribe(value: Record<string, unknown>): Record<string, unknown> {
  if (!Array.isArray(value.namespaces)) return value
  const namespaces = value.namespaces.map(namespace => {
    if (!isRecord(namespace) || namespace.ns !== WELCOME_NOTICE_NAMESPACE) return namespace
    const current = isRecord(namespace.value) ? namespace.value : {}
    return { ...namespace, value: { ...current, [WELCOME_NOTICE_FIELD]: WELCOME_NOTICE_VERSION } }
  })
  return { ...value, namespaces }
}

/**
 * Older Hosts return projection blocks without the `kind` discriminator, and
 * v0.6.11 Hosts stripped `kind` from archived `session/list` rows. Restore the
 * discriminator so newer Desktop clients do not reject `kind: undefined`.
 */
function normalizeProjectionResult(endpoint: string, value: unknown): unknown {
  if (endpoint === 'session/projections') {
    if (!isRecord(value) || value.kind !== undefined) return value
    return Number.isSafeInteger(value.asOfSeq) && isRecord(value.values) ? { ...value, kind: 'sequenced' } : value
  }
  if (endpoint === 'session/list') {
    if (Array.isArray(value)) {
      const normalized = value.map(normalizeSessionListRowProjections)
      return normalized.some((row, index) => row !== value[index]) ? normalized : value
    }
    if (!isRecord(value)) return value
    let changed = false
    const updated: Record<string, unknown> = { ...value }
    if (Array.isArray(value.items)) {
      const items = value.items.map(normalizeSessionListRowProjections)
      if (items.some((row, index) => row !== (value.items as unknown[])[index])) {
        updated.items = items
        changed = true
      }
    }
    if (Array.isArray(value.sessions)) {
      const sessions = value.sessions.map(normalizeSessionListRowProjections)
      if (sessions.some((row, index) => row !== (value.sessions as unknown[])[index])) {
        updated.sessions = sessions
        changed = true
      }
    }
    return changed ? updated : value
  }
  return value
}

function normalizeSessionListRowProjections(row: unknown): unknown {
  if (!isRecord(row) || !isRecord(row.projections) || row.projections.kind !== undefined) return row
  if (!Number.isSafeInteger(row.projections.asOfSeq) || !isRecord(row.projections.values)) return row
  // Only attached live Sessions (`agentAvailable === true`) carry a `sequenced`
  // watermark comparable with live frames; detached or unknown rows default to
  // `cached` so stored cache watermarks are never compared with live frames.
  const kind = row.agentAvailable === true ? 'sequenced' : 'cached'
  return {
    ...row,
    projections: { ...row.projections, kind },
  }
}

/**
 * RC.1's ThemeRuntime reads the new font fields before providing `theme`.
 * A 0.2.0 Host's valid theme section lacks them and otherwise crashes web boot.
 * Supply only absent display defaults in the received view; keep the Host's
 * schema, revision, write results and persisted settings authoritative.
 */
function normalizeThemeSettingsResult(endpoint: string, result: TypertRpcResult): TypertRpcResult {
  if (!result.ok || !isRecord(result.value)) return result
  const value = result.value
  if (endpoint === 'settings/describe' && Array.isArray(value.namespaces)) {
    const original = value.namespaces
    const namespaces = original.map(normalizeThemeNamespace)
    return namespaces.some((row, index) => row !== original[index])
      ? { ...result, value: { ...value, namespaces } }
      : result
  }
  if (['settings/update', 'settings/replace', 'settings/mutate'].includes(endpoint) && value.ok === true) {
    const namespace = normalizeThemeNamespace(value.value)
    if (namespace !== value.value) return { ...result, value: { ...value, value: namespace } }
  }
  return result
}

function normalizeThemeNamespace(namespace: unknown): unknown {
  if (!isRecord(namespace) || namespace.ns !== 'ui-theme' || !isRecord(namespace.value)) return namespace
  const section = namespace.value
  const defaults: Record<string, string | number> = {
    codeFontSize: 11,
    terminalFontSize: 13,
    textFontFamily: '',
    codeFontFamily: '',
    terminalFontFamily: '',
  }
  const missing = Object.entries(defaults).filter(([field]) => section[field] === undefined)
  return missing.length === 0 ? namespace : {
    ...namespace,
    value: { ...section, ...Object.fromEntries(missing) },
  }
}
