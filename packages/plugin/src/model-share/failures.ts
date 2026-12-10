/**
 * Borrower-side failure messages.
 *
 * These cover failures that *this feature* produces — a dropped connection, a
 * withdrawn share, a busy Host, an expired stream. Provider failures are not
 * handled here: the Host forwards them verbatim and the borrower re-emits them
 * unchanged, so a borrowed call fails with the same code and message as a
 * local one.
 *
 * The chat UI shows `LlmFailure.message` verbatim for any code it does not
 * localise itself, so the text below is what the user actually reads. Each
 * helper names the concrete situation and the action that resolves it, which
 * is the part the provider cannot tell the user.
 */
import type { RpcError } from '../safe-error.js'

/** Failure codes the borrower emits for shared-layer problems. */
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
  /** The Host rejected the call with a reason this layer does not interpret. */
  HOST_FAILED: 'BORROW_HOST_FAILED',
  /** The Host reported no such stream (already closed / server restarted). */
  STREAM_GONE: 'BORROW_STREAM_GONE',
} as const

export type BorrowCode = typeof BORROW_CODES[keyof typeof BORROW_CODES]

export interface BorrowFailure {
  code: BorrowCode
  message: string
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

  if (['HOST_OFFLINE', 'TRANSPORT_CLOSED', 'CLIENT_CLOSED', 'RPC_TIMEOUT', 'CONNECTION_FAILED', 'CONNECTION_REPLACED', 'CANCELLED', 'TIMEOUT', 'ECONNRESET', 'ETIMEDOUT', 'EHOSTUNREACH', 'ENOTFOUND'].includes(typeof remoteCode === 'string' ? remoteCode : '')
    || lower.includes('cannot start after the remote client closed') || lower.includes('client closed') || lower.includes('socket hang up')) {
    return explainNotConnected(hostName, hostId)
  }

  // The Host re-checks its own rules on open(); a denial means the rule no
  // longer covers this model, not that the request was malformed.
  if (remoteCode === 'PERMISSION_DENIED' || lower.includes('not lent to this device')) {
    return {
      code: BORROW_CODES.NOT_LENT,
      message: `“${host}” no longer lends this model to you (${modelId}). The other device may have changed its shared models, or switched off “allow remote control”. Ask them to check the model is still ticked in “Model sharing → Shared models”, then press refresh here.`,
    }
  }
  if (remoteCode === 'RATE_LIMITED' || lower.includes('concurrent stream limit')) {
    return {
      code: BORROW_CODES.BUSY,
      message: `“${host}” is at its concurrent request limit. Wait for a running reply to finish, or ask them to raise “Model sharing → Shared models → Max concurrent”.`,
    }
  }
  if (remoteCode === 'FEATURE_NOT_SUPPORTED') {
    return {
      code: BORROW_CODES.NOT_LENT,
      message: `Model sharing is switched off on “${host}”. Ask them to turn lending back on in “Model sharing”.`,
    }
  }
  if (remoteCode === 'METHOD_NOT_FOUND') {
    return {
      code: BORROW_CODES.NOT_LENT,
      message: `“${host}” runs an older plugin version that cannot lend models. Update ds-harness-remote on that device to the same version as this one.`,
    }
  }
  // An error this layer does not recognise. It is tagged as a Host failure and
  // keeps the Host's own message, but the code is *not* passed through: these
  // arrive from a rejected call, where the borrow layer is the one deciding how
  // to report it. Provider failures reach the borrower as `finish` chunks, and
  // those are forwarded verbatim with their original code and structured fields.
  return {
    code: BORROW_CODES.HOST_FAILED,
    message: detail === '' ? `“${host}” rejected this model call.` : detail,
  }
}

/** The connection to the lending Host is absent or already closed. */
export function explainNotConnected(hostName: string, hostId: string): BorrowFailure {
  const host = hostLabel(hostName, hostId)
  return {
    code: BORROW_CODES.NOT_CONNECTED,
    message: `The Remote connection to “${host}” is unavailable, so its models cannot be borrowed. Check that the other device is online and signed in to the same Remote account; the connection reconnects on its own once it is back, or you can switch that device off and on again under “Model sharing → Borrowed models” to force a retry.`,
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
  const suffix = detail === '' ? '' : ` (${detail})`
  return {
    code: BORROW_CODES.TRANSPORT,
    message: `The connection to “${host}” dropped while borrowing its model${suffix}. The reply may be truncated; send the message again and the plugin reconnects for the next request.`,
  }
}

/** The Host says this stream id is unknown — it restarted or evicted it. */
export function explainStreamGone(hostName: string, hostId: string): BorrowFailure {
  const host = hostLabel(hostName, hostId)
  return {
    code: BORROW_CODES.STREAM_GONE,
    message: `That request no longer exists on “${host}” (the other device may have restarted DSH, or the request timed out). Sending the message again starts a new borrowed request.`,
  }
}

/** The borrowed model is no longer in the local catalog. */
export function explainModelGone(hostName: string, hostId: string, modelId: string): BorrowFailure {
  const host = hostLabel(hostName, hostId)
  return {
    code: BORROW_CODES.MODEL_GONE,
    message: `“${host}” no longer lends the model “${modelId}”; the local catalog is refreshing. Wait a few seconds, then pick an available model in the model picker.`,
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
