import {
  createRpcError,
  createRpcResponse,
  type RemoteMessage,
  type RpcErrorPayload,
  type RpcRequestPayload,
} from '@ds-harness-remote/protocol'
import { z } from 'zod'
import { normalizeRpcRouterOptions, type PositionalRpcRouterArgs } from './rpc-router/options.js'
import { buildRouteRegistry } from './rpc-router/registry.js'
import {
  type NormalizedRpcRouterDeps,
  type RouteHandler,
  type RpcRouterOptions,
} from './rpc-router/types.js'
import { RpcError, safeErrorCode, workspaceFileFailureReason } from './safe-error.js'

export { RpcError } from './safe-error.js'
export { HOST_CAPABILITIES, type RemoteCompactionRoute, type RpcRouterOptions } from './rpc-router/types.js'

const wireRequestSchema = z.object({ method: z.string().min(1), params: z.unknown() }).strict()

export class RpcRouter {
  private active = 0
  private readonly deps: NormalizedRpcRouterDeps
  private readonly routes: Map<string, RouteHandler>

  constructor(options?: RpcRouterOptions)
  constructor(...args: PositionalRpcRouterArgs)
  constructor(first?: RpcRouterOptions | number, ...rest: unknown[]) {
    this.deps = normalizeRpcRouterOptions(first, ...rest)
    this.routes = buildRouteRegistry(this.deps)
  }

  async closePeerStreams(): Promise<void> {
    this.deps.lanWeb?.dispose()
    this.deps.attention?.close()
    this.deps.loopback?.closeAll()
    this.deps.sessionTransfer?.close()
    // Buffered borrower streams die with the connection.
    this.deps.modelShare?.closeAll()
    this.deps.pluginStream?.closeAll()
    await Promise.all([
      this.deps.harnessRemote?.closeAll(),
      this.deps.codex?.closeAll(),
      this.deps.acp?.closeAll(),
      this.deps.workspaceUpload?.closeAll(),
      this.deps.lanUpload?.closeAll(),
      this.deps.transportUpgrade?.closeAll(),
      this.deps.dshWeb?.dispose(),
      this.deps.workspaceGit?.closeAll(),
    ])
  }

  async handle(message: RemoteMessage): Promise<RemoteMessage> {
    if (message.type !== 'rpc.request') {
      return createRpcError(message.id, 'INVALID_MESSAGE', 'Only RPC requests are accepted on the Host business channel.')
    }
    const parsedPayload = wireRequestSchema.safeParse(message.payload)
    if (!parsedPayload.success) return createRpcError(message.id, 'INVALID_MESSAGE', 'The RPC request payload is invalid.')
    if (!this.routes.has(parsedPayload.data.method)) {
      return createRpcError(message.id, 'METHOD_NOT_FOUND', 'The requested method does not exist.')
    }
    const request = message as RemoteMessage<RpcRequestPayload>
    if (this.active >= this.deps.maxPending) {
      return createRpcError(request.id, 'RATE_LIMITED', 'Too many Host requests are already pending.', undefined, true)
    }
    this.active += 1
    const startedAt = performance.now()
    try {
      const result = await this.invoke(request.payload.method, request.payload.params)
      const subMethod = !request.payload.method.startsWith('session.transfer.') && typeof (request.payload.params as Record<string, unknown> | undefined)?.method === 'string'
        ? String((request.payload.params as Record<string, unknown>).method)
        : undefined
      const endpoint = safeLogEndpoint(request.payload.method, request.payload.params)
      this.deps.logger?.debug('host rpc ok', {
        method: request.payload.method,
        ...(subMethod ? { subMethod } : {}),
        ...(endpoint ? { endpoint } : {}),
        durationMs: Math.round(performance.now() - startedAt),
      })
      return createRpcResponse(request.id, result)
    } catch (error: unknown) {
      const response = errorResponse(request.id, error)
      const failedEndpoint = safeLogEndpoint(request.payload.method, request.payload.params)
      const reason = workspaceFileFailureReason(error)
      const diagnostic = safeErrorDiagnostic(error)
      this.deps.logger?.warn('host rpc failed', {
        method: request.payload.method,
        ...(failedEndpoint ? { endpoint: failedEndpoint } : {}),
        durationMs: Math.round(performance.now() - startedAt),
        code: response.payload.code,
        retryable: response.payload.retryable,
        ...(reason === undefined ? {} : { reason }),
        ...diagnostic,
      })
      return response
    } finally {
      this.active -= 1
    }
  }

  private async invoke(method: string, params: unknown): Promise<unknown> {
    const handler = this.routes.get(method)
    if (!handler) {
      throw new RpcError('METHOD_NOT_FOUND', 'The requested method does not exist.')
    }
    return handler(params)
  }
}

const LOGGED_ENDPOINT_METHODS = new Set([
  'harness.remote.call',
  'harness.remote.stream.open',
])

function safeLogEndpoint(method: string, params: unknown): string | undefined {
  if (!LOGGED_ENDPOINT_METHODS.has(method)) {
    return undefined
  }
  const endpoint = (params as Record<string, unknown> | undefined)?.endpoint
  return typeof endpoint === 'string' && endpoint.length > 0 ? endpoint : undefined
}

const KNOWN_ERROR_NAMES = new Set([
  'Error', 'TypeError', 'RangeError', 'SyntaxError', 'ReferenceError', 'EvalError', 'URIError', 'AggregateError',
  'AbortError', 'TimeoutError', 'DOMException', 'ZodError',
  'RtcConnectError', 'ControlConnectionError', 'ServerApiError', 'ClientModeError', 'SafeCodedError',
])
const KNOWN_ERROR_CODES = new Set([
  'INVALID_MESSAGE', 'METHOD_NOT_FOUND', 'METHOD_NOT_ALLOWED', 'FEATURE_NOT_SUPPORTED', 'REQUEST_CONFLICT',
  'TIMEOUT', 'INTERNAL_ERROR', 'RATE_LIMITED',
  'AUTH_INVALID', 'TOKEN_EXPIRED', 'ACCOUNT_AUTH_REQUIRED', 'CONNECTION_FAILED', 'CONNECTION_NOT_FOUND',
  'DEVICE_REVOKED', 'DEVICE_OWNERSHIP_REQUIRED', 'UNSUPPORTED_VERSION',
  'RTC_CLOSED', 'RTC_FAILED', 'RTC_ABORTED', 'RTC_INVALID_STATE', 'RTC_CONNECT_TIMEOUT', 'RTC_SEND_TIMEOUT',
  'ERR_INVALID_ARG_TYPE', 'ERR_INVALID_ARG_VALUE', 'ERR_INVALID_STATE', 'ERR_STREAM_PREMATURE_CLOSE',
  'ECONNRESET', 'ETIMEDOUT', 'EPIPE', 'ECONNREFUSED',
  'ENOENT', 'EACCES', 'EEXIST', 'ENOTDIR', 'EISDIR', 'EPERM', 'EROFS', 'ENOSPC', 'ELOOP', 'ENAMETOOLONG',
  'EMFILE', 'ENFILE', 'EBUSY', 'EXDEV', 'ENODEV', 'EINVAL',
])

function safeErrorDiagnostic(error: unknown): { errorName?: string; errorCode?: string } {
  if (error instanceof RpcError) return {}
  if (error instanceof z.ZodError) return { errorName: 'ZodError' }
  if (!(error instanceof Error)) return {}
  const errorName = KNOWN_ERROR_NAMES.has(error.name) ? error.name : 'Error'
  const code = (error as { code?: unknown }).code
  return {
    errorName,
    ...(typeof code === 'string' && KNOWN_ERROR_CODES.has(code) ? { errorCode: code } : {}),
  }
}

function errorResponse(requestId: string, error: unknown): RemoteMessage<RpcErrorPayload> {
  const code = safeErrorCode(error)
  if (error instanceof RpcError) return createRpcError(requestId, code, error.message, error.details, error.retryable)
  return createRpcError(
    requestId,
    code,
    code === 'INVALID_MESSAGE' ? 'The RPC parameters are invalid.' : 'The Host could not complete the request.',
  )
}
