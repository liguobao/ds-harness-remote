import {
  createRpcRequest,
  decodeMessage,
  encodeMessage,
  NEGOTIATED_SECURE_MESSAGE_BYTES,
  type EventPayload,
  type RemoteEventName,
  type RemoteMessage,
  type RpcErrorPayload,
  type RpcMethod,
  type RpcResponsePayload,
} from '@ds-harness-remote/protocol'
import type { RemoteTransport } from '@ds-harness-remote/webrtc'
import { RemoteClientError, type RemoteClientErrorCode } from './errors.js'
import { runConnectionAdmission, type RemoteClientAdmissionOptions } from './admission.js'

export { RemoteClientError, type RemoteClientErrorCode }

interface PendingCall {
  method: string
  resolve: (value: unknown) => void
  reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout>
  removeAbort?: () => void
}

/** Per-call override for endpoints that legitimately outlive the client-wide deadline. */
export interface RemoteRpcOptions {
  timeoutMs?: number
}

export class RemoteClientCore {
  private readonly pending = new Map<string, PendingCall>()
  private readonly eventHandlers = new Set<(event: EventPayload) => void>()
  private unsubscribeTransport?: () => void
  private unsubscribeClose?: () => void
  private readonly closeHandlers = new Set<(error?: Error) => void>()
  private closeNotified = false
  private largeSecureMessages = false
  // Keep the first close reason so late stream cleanup fails without a new timer.
  private terminalCode?: 'TRANSPORT_CLOSED' | 'CLIENT_CLOSED'
  private admissionState: 'idle' | 'connecting' | 'ready' | 'rejected' = 'idle'
  private admissionFailure?: RemoteClientError
  private connectPromise?: Promise<void>

  /**
   * The optional third argument opts into post-Noise admission. Without it the
   * original connect/RPC sequence is unchanged, including for legacy Hosts.
   */
  constructor(
    private readonly transport: RemoteTransport,
    private readonly timeoutMs = 30_000,
    private readonly admission?: RemoteClientAdmissionOptions,
  ) {}

  async connect(signal?: AbortSignal): Promise<void> {
    if (this.admission === undefined) return this.connectWithoutAdmission()
    if (this.terminalCode !== undefined) throw new RemoteClientError(this.terminalCode, 'The remote client has closed.')
    if (this.admissionState === 'ready') return
    if (this.admissionState === 'rejected') throw this.admissionFailure ?? new RemoteClientError('ADMISSION_FAILED', 'Connection admission did not complete.')
    if (this.connectPromise !== undefined) return this.connectPromise
    const operation = this.connectWithAdmission(signal)
    this.connectPromise = operation
    try { await operation } finally { if (this.connectPromise === operation) this.connectPromise = undefined }
  }

  private async connectWithoutAdmission(): Promise<void> {
    if (this.terminalCode !== undefined) throw new RemoteClientError(this.terminalCode, 'The remote client has closed.')
    if (this.unsubscribeTransport !== undefined) return
    this.closeNotified = false
    this.unsubscribeTransport = this.transport.onMessage(data => this.handleMessage(data))
    this.unsubscribeClose = this.transport.onClose?.(error => this.handleTransportClose(error))
    try {
      await this.transport.connect()
    } catch (error) {
      // close() can remove the listener while the dial is still pending.
      this.unsubscribeTransport?.()
      this.unsubscribeTransport = undefined
      this.unsubscribeClose?.()
      this.unsubscribeClose = undefined
      throw error
    }
  }

  private async connectWithAdmission(signal?: AbortSignal): Promise<void> {
    this.admissionState = 'connecting'
    this.admissionFailure = undefined
    if (signal?.aborted === true) {
      throw this.failAdmission(new RemoteClientError('RPC_ABORTED', 'Remote connection admission was aborted.', { cause: signal.reason }))
    }
    this.closeNotified = false
    this.unsubscribeTransport = this.transport.onMessage(data => this.handleMessage(data))
    this.unsubscribeClose = this.transport.onClose?.(error => this.handleTransportClose(error))
    try {
      await this.transport.connect()
    } catch (error) {
      this.unsubscribeTransport?.()
      this.unsubscribeTransport = undefined
      this.unsubscribeClose?.()
      this.unsubscribeClose = undefined
      this.admissionState = 'idle'
      throw error
    }
    if (isAborted(signal)) {
      throw this.failAdmission(new RemoteClientError('RPC_ABORTED', 'Remote connection admission was aborted.', { cause: signal?.reason }))
    }
    const attempt = new AbortController()
    const onAbort = () => { attempt.abort(signal?.reason) }
    signal?.addEventListener('abort', onAbort, { once: true })
    try {
      await runConnectionAdmission({
        options: this.admission!,
        signal: attempt.signal,
        rpc: (method, params, admissionSignal) => this.rpcInternal(
          method,
          params,
          admissionSignal,
          this.admission?.timeoutMs === undefined ? undefined : { timeoutMs: this.admission.timeoutMs },
        ),
      })
      this.admissionState = 'ready'
      attempt.abort()
    } catch (error) {
      const failure = error instanceof RemoteClientError
        ? error
        : new RemoteClientError('ADMISSION_FAILED', 'The Remote Host rejected connection admission.')
      throw this.failAdmission(failure)
    } finally {
      signal?.removeEventListener('abort', onAbort)
    }
  }

  private failAdmission(error: RemoteClientError): RemoteClientError {
    this.admissionFailure = error
    this.admissionState = 'rejected'
    this.rejectAllPending(pending => new RemoteClientError(
      'ADMISSION_FAILED',
      `RPC ${pending.method} was rejected because connection admission did not complete`,
    ))
    return error
  }

  async negotiateSecureMessageLimit(signal?: AbortSignal): Promise<void> {
    if (!this.transport.enableLargeSecureMessages || this.largeSecureMessages) return
    let accepted: { maxMessageBytes?: unknown }
    try {
      accepted = await this.rpc('remote.secure.negotiate', { maxMessageBytes: NEGOTIATED_SECURE_MESSAGE_BYTES }, signal, { timeoutMs: 5000 })
    } catch (error) {
      if (error instanceof Error && 'code' in error && (error.code === 'METHOD_NOT_FOUND' || error.code === 'FEATURE_NOT_SUPPORTED')) return
      throw error
    }
    if (accepted?.maxMessageBytes !== NEGOTIATED_SECURE_MESSAGE_BYTES) {
      throw Object.assign(new Error('The Host returned an invalid secure message limit.'), { code: 'INVALID_MESSAGE' })
    }
  }

  async rpc<TResult = unknown, TParams = unknown>(
    method: string,
    params: TParams,
    signal?: AbortSignal,
    options?: RemoteRpcOptions | number,
  ): Promise<TResult> {
    if (this.admission !== undefined && this.admissionState !== 'ready') {
      if (this.admissionState === 'rejected' && this.admissionFailure !== undefined) throw this.admissionFailure
      throw new RemoteClientError('ADMISSION_PENDING', 'Remote connection admission is not complete.')
    }
    return this.rpcInternal<TResult, TParams>(method, params, signal, options)
  }

  private async rpcInternal<TResult = unknown, TParams = unknown>(
    method: string,
    params: TParams,
    signal?: AbortSignal,
    options?: RemoteRpcOptions | number,
  ): Promise<TResult> {
    if (signal?.aborted) throw rpcAbortedError(method, signal.reason)
    if (this.terminalCode !== undefined) {
      throw new RemoteClientError(this.terminalCode, `RPC ${method} cannot start after the remote client closed`)
    }

    const timeoutMs = typeof options === 'number' ? options : callTimeoutMs(this.timeoutMs, options)
    const request = createRpcRequest(method as RpcMethod, params)
    const result = new Promise<TResult>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.rejectPending(
          request.id,
          new RemoteClientError('RPC_TIMEOUT', `RPC ${method} timed out after ${timeoutMs}ms`),
        )
      }, timeoutMs)
      const pending: PendingCall = {
        method,
        resolve: resolve as (value: unknown) => void,
        reject,
        timer,
      }
      if (signal !== undefined) {
        const onAbort = () => {
          if (this.pending.get(request.id) !== pending) return
          this.rejectPending(request.id, rpcAbortedError(method, signal.reason))
        }
        signal.addEventListener('abort', onAbort, { once: true })
        pending.removeAbort = () => signal.removeEventListener('abort', onAbort)
      }
      this.pending.set(request.id, pending)
    })

    // Do not await the write: timeout, abort, or close must be able to settle
    // the RPC even when the transport send itself never completes.
    try {
      const send = this.transport.send(encodeMessage(request))
      void send.catch(error => {
        this.rejectPending(request.id, transportSendError(error))
      })
    } catch (error) {
      this.rejectPending(request.id, transportSendError(error))
    }

    return result
  }

  onEvent(handler: (event: EventPayload) => void): () => void {
    this.eventHandlers.add(handler)
    return () => this.eventHandlers.delete(handler)
  }

  onClose(handler: (error?: Error) => void): () => void {
    this.closeHandlers.add(handler)
    return () => this.closeHandlers.delete(handler)
  }

  getStats() {
    return this.transport.getStats()
  }

  async close(): Promise<void> {
    this.terminalCode ??= 'CLIENT_CLOSED'
    this.unsubscribeTransport?.()
    this.unsubscribeTransport = undefined
    this.unsubscribeClose?.()
    this.unsubscribeClose = undefined
    this.rejectAllPending(
      pending => new RemoteClientError(
        'CLIENT_CLOSED',
        `RPC ${pending.method} terminated because the remote client closed`,
      ),
    )
    this.notifyClose(new RemoteClientError('CLIENT_CLOSED', 'The remote client was closed.'))
    await this.transport.close()
  }

  private handleTransportClose(error?: Error): void {
    this.terminalCode ??= 'TRANSPORT_CLOSED'
    this.rejectAllPending(
      pending => new RemoteClientError(
        'TRANSPORT_CLOSED',
        `RPC ${pending.method} terminated because the remote transport closed`,
      ),
    )
    this.notifyClose(error)
  }

  private handleMessage(data: Uint8Array): void {
    const message = decodeMessage(data)
    if (message.type === 'rpc.response') this.handleResponse(message as RemoteMessage<RpcResponsePayload>)
    if (message.type === 'rpc.error') this.handleError(message as RemoteMessage<RpcErrorPayload>)
    if (message.type === 'event') {
      const event = message.payload as EventPayload
      for (const handler of [...this.eventHandlers]) {
        if (!this.eventHandlers.has(handler)) continue
        try {
          handler(event)
        } catch (error) {
          // One failing subscriber must neither skip remaining listeners nor tear
          // down the underlying encrypted transport.
          console.error('[dsh-remote] event handler error:', error instanceof Error ? error.name : 'unknown')
        }
      }
    }
  }

  private handleResponse(message: RemoteMessage<RpcResponsePayload>): void {
    const pending = this.takePending(message.payload.requestId)
    if (pending === undefined) return
    const result = message.payload.result
    if (pending.method === 'remote.secure.negotiate' && typeof result === 'object' && result !== null
      && 'maxMessageBytes' in result && result.maxMessageBytes === NEGOTIATED_SECURE_MESSAGE_BYTES) {
      this.transport.enableLargeSecureMessages?.('incoming')
      this.transport.enableLargeSecureMessages?.('outgoing')
      this.largeSecureMessages = true
    }
    pending.resolve(result)
  }

  private handleError(message: RemoteMessage<RpcErrorPayload>): void {
    const pending = this.takePending(message.payload.requestId)
    if (pending === undefined) return
    pending.reject(Object.assign(
      new Error(message.payload.message),
      { code: message.payload.code },
      message.payload.details === undefined ? undefined : { details: message.payload.details },
      message.payload.retryable === undefined ? undefined : { retryable: message.payload.retryable },
    ))
  }

  private takePending(requestId: string): PendingCall | undefined {
    const pending = this.pending.get(requestId)
    if (pending === undefined) return undefined
    this.pending.delete(requestId)
    clearTimeout(pending.timer)
    pending.removeAbort?.()
    return pending
  }

  private rejectPending(requestId: string, error: Error): boolean {
    const pending = this.takePending(requestId)
    if (pending === undefined) return false
    pending.reject(error)
    return true
  }

  private rejectAllPending(createError: (pending: PendingCall) => Error): void {
    for (const requestId of [...this.pending.keys()]) {
      const pending = this.takePending(requestId)
      if (pending !== undefined) pending.reject(createError(pending))
    }
  }

  private notifyClose(error?: Error): void {
    if (this.closeNotified) return
    this.closeNotified = true
    for (const handler of [...this.closeHandlers]) {
      if (!this.closeHandlers.has(handler)) continue
      try {
        handler(error)
      } catch (handlerError) {
        console.error('[dsh-remote] close handler error:', handlerError instanceof Error ? handlerError.name : 'unknown')
      }
    }
  }
}

function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true
}

function rpcAbortedError(method: string, reason: unknown): RemoteClientError {
  return new RemoteClientError(
    'RPC_ABORTED',
    `RPC ${method} was aborted`,
    reason === undefined ? undefined : { cause: reason },
  )
}

function callTimeoutMs(fallback: number, options: RemoteRpcOptions | undefined): number {
  const timeoutMs = options?.timeoutMs
  if (typeof timeoutMs !== 'number') return fallback
  return Number.isSafeInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= 2_147_483_647 ? timeoutMs : fallback
}

function transportSendError(error: unknown): Error {
  return error instanceof Error
    ? error
    : new Error('remote transport send failed', { cause: error })
}

export type { EventPayload, RemoteEventName, RemoteTransport }
export * from './admission.js'
export * from './remote-gateway.js'
export * from './harness-alpha-client.js'
export * from './codex-client.js'
export * from './codex-subagent.js'
export { isImageBase64, isInlineImageUrl } from './inline-image.js'
export * from './codex-usage.js'
export * from './acp-client.js'
export * from './transport-upgrader.js'
export * from './attention-client.js'
export * from './push-target-client.js'
export { WorkspaceDownloads } from './workspace-download.js'
