/**
 * [model-sharing] Borrower-side failure messaging.
 *
 * The chat UI renders `LlmFailure.message` verbatim for codes it does not
 * localise itself, so these strings are the user's only clue about *why* a
 * borrowed call failed. Each mapping must name the responsible side and the
 * concrete remedy; a regression here silently degrades every error path.
 */
import { describe, expect, it } from 'vitest'
import {
  BORROW_CODES,
  detailOf,
  explainHostRejection,
  explainModelGone,
  explainNotConnected,
  explainStreamGone,
  explainTransportFailure,
} from '../src/model-share/failures.js'

const HOST_NAME = 'DESKTOP-LENDER'
const HOST_ID = '01a23ad5-f3c5-7049-93b5-24d9eef8fdc6'
const MODEL = 'workbuddy::hy4flash-free'

function rpcError(code: string, message = ''): Error {
  const error = new Error(message === '' ? code : message)
  ;(error as Error & { code?: string }).code = code
  return error
}

describe('host rejection messages', () => {
  it('explains a withdrawn grant instead of echoing PERMISSION_DENIED', () => {
    const failure = explainHostRejection(rpcError('PERMISSION_DENIED', 'This model is not lent to this device.'), HOST_NAME, HOST_ID, MODEL)
    expect(failure.code).toBe(BORROW_CODES.NOT_LENT)
    expect(failure.message).toContain(HOST_NAME)
    expect(failure.message).toContain(MODEL)
    // Names a remedy the borrower can perform alone.
    expect(failure.message).toMatch(/关掉再打开|刷新/)
  })

  it('recognises a withdrawn grant by text when no code survives the wire', () => {
    const failure = explainHostRejection(new Error('This model is not lent to this device.'), HOST_NAME, HOST_ID, MODEL)
    expect(failure.code).toBe(BORROW_CODES.NOT_LENT)
  })

  it('explains a saturated Host and points at the concurrency setting', () => {
    const failure = explainHostRejection(rpcError('RATE_LIMITED', 'The lending Host is at its concurrent stream limit.'), HOST_NAME, HOST_ID, MODEL)
    expect(failure.code).toBe(BORROW_CODES.BUSY)
    expect(failure.message).toContain('并发')
  })

  it('explains a Host whose sharing is switched off', () => {
    const failure = explainHostRejection(rpcError('FEATURE_NOT_SUPPORTED'), HOST_NAME, HOST_ID, MODEL)
    expect(failure.code).toBe(BORROW_CODES.NOT_LENT)
    expect(failure.message).toContain('模型共享')
  })

  it('explains an outdated Host plugin', () => {
    const failure = explainHostRejection(rpcError('METHOD_NOT_FOUND'), HOST_NAME, HOST_ID, MODEL)
    expect(failure.message).toContain('升级')
  })

  it('keeps the provider detail but attributes it to the Host', () => {
    const failure = explainHostRejection(rpcError('HTTP_401', 'Invalid API key'), HOST_NAME, HOST_ID, MODEL)
    expect(failure.code).toBe(BORROW_CODES.HOST_FAILED)
    expect(failure.message).toContain('Invalid API key')
    expect(failure.message).toContain(HOST_NAME)
    // Makes clear the fault is not local configuration.
    expect(failure.message).toContain('不是你本机的配置')
  })

  it('falls back to the device id when the Host has no display name', () => {
    const failure = explainHostRejection(rpcError('PERMISSION_DENIED'), '', HOST_ID, MODEL)
    expect(failure.message).toContain(HOST_ID)
  })
})

describe('connection messages', () => {
  it('explains an unavailable Remote connection', () => {
    const failure = explainNotConnected(HOST_NAME, HOST_ID)
    expect(failure.code).toBe(BORROW_CODES.NOT_CONNECTED)
    expect(failure.message).toContain(HOST_NAME)
    expect(failure.message).toMatch(/在线|Remote/)
  })

  it('maps a closed-client transport error onto the connection message', () => {
    const failure = explainTransportFailure(
      new Error('RPC model.share.open cannot start after the remote client closed'),
      HOST_NAME,
      HOST_ID,
    )
    expect(failure.code).toBe(BORROW_CODES.NOT_CONNECTED)
  })

  it('explains a mid-stream drop and says the reply may be truncated', () => {
    const failure = explainTransportFailure(new Error('socket hang up'), HOST_NAME, HOST_ID)
    expect(failure.code).toBe(BORROW_CODES.TRANSPORT)
    expect(failure.message).toContain('socket hang up')
    expect(failure.message).toMatch(/截断|重发/)
  })
})

describe('stream and catalog messages', () => {
  it('explains a stream the Host no longer knows', () => {
    const failure = explainStreamGone(HOST_NAME, HOST_ID)
    expect(failure.code).toBe(BORROW_CODES.STREAM_GONE)
    expect(failure.message).toContain(HOST_NAME)
    expect(failure.message).toMatch(/重启|超时/)
  })

  it('explains a model the Host stopped advertising', () => {
    const failure = explainModelGone(HOST_NAME, HOST_ID, MODEL)
    expect(failure.code).toBe(BORROW_CODES.MODEL_GONE)
    expect(failure.message).toContain(MODEL)
    expect(failure.message).toMatch(/重新选|刷新/)
  })
})

describe('detail extraction', () => {
  it('reads an Error message', () => {
    expect(detailOf(new Error('boom'))).toBe('boom')
  })

  it('reads a plain string', () => {
    expect(detailOf('boom')).toBe('boom')
  })

  it('reads message then code from a plain object', () => {
    expect(detailOf({ message: 'boom' })).toBe('boom')
    expect(detailOf({ code: 'EPIPE' })).toBe('EPIPE')
  })

  it('returns an empty string for data it cannot describe', () => {
    expect(detailOf(null)).toBe('')
    expect(detailOf(42)).toBe('')
  })
})
