/**
 * [model-sharing] Borrower-side failure messages.
 *
 * The chat UI shows `LlmFailure.message` verbatim for any code it does not
 * localise itself, so the text below is what the user actually reads. Each
 * helper names the concrete situation instead of repeating the generic
 * "the lending Host rejected the request": users need to tell apart a dropped
 * connection, a withdrawn grant, a busy Host and a model the Host no longer
 * advertises, because the fix differs for each.
 */
import type { RpcError } from '../safe-error.js'
import { MODEL_SHARE_FAILURE_CODES } from './protocol.js'

/** Failure codes the borrower emits. Kept stable for `message.failure.*` use. */
export const BORROW_CODES = {
  /** The Remote connection to the lending Host is gone. */
  NOT_CONNECTED: 'BORROW_NOT_CONNECTED',
  /** The RPC round-trip failed on the transport. */
  TRANSPORT: 'BORROW_TRANSPORT_FAILED',
  /** The Host answered PERMISSION_DENIED for this route. */
  NOT_LENT: 'BORROW_NOT_LENT',
  /** The Host is at its concurrent-stream limit. */
  BUSY: 'BORROW_HOST_BUSY',
  /** The model disappeared from the Host catalog. */
  MODEL_GONE: 'BORROW_MODEL_GONE',
  /** The Host answered with its own provider failure. */
  HOST_FAILED: 'BORROW_HOST_FAILED',
  /** The Host reported no such stream (already closed / server restarted). */
  STREAM_GONE: 'BORROW_STREAM_GONE',
} as const

export type BorrowCode = typeof BORROW_CODES[keyof typeof BORROW_CODES]

export interface BorrowFailure {
  code: BorrowCode
  message: string
}

/** Explain a safe Host-side classification without displaying provider text. */
export function explainProviderFailure(code: unknown, hostName: string, hostId: string): BorrowFailure {
  const host = hostLabel(hostName, hostId)
  let guidance: string
  switch (code) {
    case MODEL_SHARE_FAILURE_CODES.AUTH:
    case 'AUTH':
    case 'HTTP_401':
    case 'HTTP_403':
      guidance = '请对方检查该 provider 的登录状态和凭据。'
      break
    case MODEL_SHARE_FAILURE_CODES.QUOTA:
    case 'QUOTA':
    case 'ACCOUNT_QUOTA':
      guidance = '请对方检查该 provider 账号的额度或余额。'
      break
    case MODEL_SHARE_FAILURE_CODES.RATE_LIMIT:
    case 'RATE_LIMIT':
    case 'HTTP_429':
      guidance = '对方的 provider 暂时限制了请求频率，请稍后再试。'
      break
    case MODEL_SHARE_FAILURE_CODES.CONTEXT:
    case 'CONTEXT_WINDOW_EXCEEDED':
      guidance = '请求内容超过了该模型的上下文限制，请压缩或缩短对话后重试。'
      break
    case MODEL_SHARE_FAILURE_CODES.MODEL_UNAVAILABLE:
    case 'UNKNOWN_MODEL':
    case 'MODEL_UNSUPPORTED':
      guidance = '请对方检查该模型是否仍可用并刷新共享目录。'
      break
    case MODEL_SHARE_FAILURE_CODES.PROVIDER_UNAVAILABLE:
    case 'TIMEOUT':
    case 'TRANSPORT':
    case 'SERVER':
      guidance = '对方的 provider 暂时不可用，请对方检查网络和服务状态。'
      break
    case MODEL_SHARE_FAILURE_CODES.BUFFER_LIMIT:
      guidance = '响应产生过快，超出了借用流的缓冲上限；请检查连接后重试。'
      break
    default:
      guidance = '请对方检查模型与 provider 的状态后重试。'
  }
  return { code: BORROW_CODES.HOST_FAILED, message: `「${host}」代为调用模型时失败。${guidance}` }
}

/** Host name for messages; the device id is noise to a human. */
function hostLabel(hostName: string, hostId: string): string {
  const name = hostName.trim()
  return name === '' ? hostId : name
}

/** Map an RPC error from the lending Host onto a user-facing explanation. */
export function explainHostRejection(error: unknown, hostName: string, hostId: string, modelId: string): BorrowFailure {
  const host = hostLabel(hostName, hostId)
  const remoteCode = (error as { code?: unknown } | null)?.code
  const detail = error instanceof Error ? error.message : typeof error === 'string' ? error : ''
  const lower = detail.toLowerCase()

  if (['TRANSPORT_CLOSED', 'CLIENT_CLOSED', 'RPC_TIMEOUT', 'CONNECTION_FAILED', 'CONNECTION_REPLACED', 'CANCELLED', 'TIMEOUT', 'ECONNRESET', 'ETIMEDOUT', 'EHOSTUNREACH', 'ENOTFOUND'].includes(typeof remoteCode === 'string' ? remoteCode : '')
    || lower.includes('cannot start after the remote client closed') || lower.includes('client closed') || lower.includes('socket hang up')) {
    return explainNotConnected(hostName, hostId)
  }

  // The Host re-checks its own rules on open(); a denial means the rule no
  // longer covers this model, not that the request was malformed.
  if (remoteCode === 'PERMISSION_DENIED' || lower.includes('not lent to this device')) {
    return {
      code: BORROW_CODES.NOT_LENT,
      message: `「${host}」不再把这个模型借给你（${modelId}）。可能是对方修改或删除了借出规则；在「模型共享 → 借用模型」里关掉再打开该设备以刷新目录，或让对方确认规则仍包含这个模型。`,
    }
  }
  if (remoteCode === 'RATE_LIMITED' || lower.includes('concurrent stream limit')) {
    return {
      code: BORROW_CODES.BUSY,
      message: `「${host}」的并发数已满（对方设置了同时处理的请求上限）。等上一条回复结束再试，或让对方把「模型共享 → 借出模型 → 最大并发数」调高。`,
    }
  }
  if (remoteCode === 'FEATURE_NOT_SUPPORTED') {
    return {
      code: BORROW_CODES.NOT_LENT,
      message: `「${host}」上的模型共享已关闭。请对方在其「模型共享」里重新开启借出。`,
    }
  }
  if (remoteCode === 'METHOD_NOT_FOUND') {
    return {
      code: BORROW_CODES.NOT_LENT,
      message: `「${host}」的插件版本较旧，不支持模型借用。请把对方设备的 ds-harness-remote 升级到与你这台相同的版本。`,
    }
  }
  return explainProviderFailure(remoteCode, hostName, hostId)
}

/** The connection to the lending Host is absent or already closed. */
export function explainNotConnected(hostName: string, hostId: string): BorrowFailure {
  const host = hostLabel(hostName, hostId)
  return {
    code: BORROW_CODES.NOT_CONNECTED,
    message: `与「${host}」的 Remote 连接不可用，无法借用模型。请确认对方设备在线并已登录同一 Remote 账号；连接恢复后会自动重连，也可以到「模型共享 → 借用模型」关掉再打开该设备以强制重连。`,
  }
}

/** A transport-level failure while the stream was running. */
export function explainTransportFailure(error: unknown, hostName: string, hostId: string): BorrowFailure {
  const host = hostLabel(hostName, hostId)
  const detail = error instanceof Error ? error.message : typeof error === 'string' ? error : ''
  const lower = detail.toLowerCase()
  if (lower.includes('cannot start after the remote client closed') || lower.includes('client closed')) {
    return explainNotConnected(hostName, hostId)
  }
  const suffix = detail === '' ? '' : `（${detail}）`
  return {
    code: BORROW_CODES.TRANSPORT,
    message: `借用「${host}」的模型时连接中断${suffix}。回复可能已被截断；重发这条消息即可，插件会为下一次请求重建连接。`,
  }
}

/** The Host says this stream id is unknown — it restarted or evicted it. */
export function explainStreamGone(hostName: string, hostId: string): BorrowFailure {
  const host = hostLabel(hostName, hostId)
  return {
    code: BORROW_CODES.STREAM_GONE,
    message: `「${host}」上的这次请求已不存在（对方可能重启了 DSH 或该请求已超时）。重发这条消息会重新发起一次借用请求。`,
  }
}

/** The borrowed model is no longer in the local catalog. */
export function explainModelGone(hostName: string, hostId: string, modelId: string): BorrowFailure {
  const host = hostLabel(hostName, hostId)
  return {
    code: BORROW_CODES.MODEL_GONE,
    message: `「${host}」已不再借出模型「${modelId}」，本机目录正在刷新。请稍等几秒后在模型选择器里重新选一个可用模型。`,
  }
}

/** Normalise an unknown thrown value into text for a generic fallback. */
export function detailOf(error: unknown): string {
  if (error instanceof Error) return error.message
  if (typeof error === 'string') return error
  if (error !== null && typeof error === 'object') {
    const candidate = error as { message?: unknown; code?: unknown }
    if (typeof candidate.message === 'string' && candidate.message !== '') return candidate.message
    if (typeof candidate.code === 'string') return candidate.code
  }
  return ''
}

export type { RpcError }
