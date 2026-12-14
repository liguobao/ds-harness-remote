import { describe, expect, it, vi } from 'vitest'
import type { Translate } from '../src/client-locale.js'
import { pairingFailureMessage } from '../src/client/pairing-errors.js'
import type { SafeLogger } from '../src/logging.js'
import { ServerApiError } from '../src/server-api.js'
import { HostPluginRuntime } from '../src/service.js'

interface Rendered { key: string; params?: Record<string, string | number> }

/** Record which locale key the panel would render instead of asserting on the copy itself. */
function recordingTranslate (): { t: Translate; rendered: Rendered[] } {
  const rendered: Rendered[] = []
  const t = ((key: string, params?: Record<string, string | number>) => {
    rendered.push(params === undefined ? { key } : { key, params })
    return key
  }) as unknown as Translate
  return { t, rendered }
}

describe('pairing failure classification', () => {
  it('gives every Server terminal code its own locale key', () => {
    const { t, rendered } = recordingTranslate()
    for (const code of [
      'PAIRING_UNSUPPORTED',
      'PAIRING_DEVICE_CONFLICT',
      'PAIRING_ACCOUNT_CONFLICT',
      'PAIRING_ATTEMPT_USED',
      'PAIRING_NOT_FOUND',
      'PAIRING_CLOSED',
      'PAIRING_NOT_CLAIMED',
      'RATE_LIMITED',
      'PAIRING_BUSY',
      'SERVER_NOT_CONFIGURED',
    ]) pairingFailureMessage({ code }, t)
    expect(rendered.map(item => item.key)).toEqual([
      'pairingUnsupported',
      'pairingDeviceConflict',
      'pairingAccountConflict',
      'pairingAttemptUsed',
      'pairingSessionGone',
      'pairingSessionGone',
      'pairingSessionGone',
      'pairingRateLimited',
      'pairingRateLimited',
      'pairingSaveServer',
    ])
  })

  it('never reports a Server rejection as a connection failure', () => {
    const { t, rendered } = recordingTranslate()
    for (const code of ['PAIRING_DEVICE_CONFLICT', 'PAIRING_ACCOUNT_CONFLICT', 'PAIRING_ATTEMPT_USED', 'RATE_LIMITED']) {
      pairingFailureMessage({ code }, t)
    }
    expect(rendered.some(item => item.key === 'pairingError')).toBe(false)
  })

  it('keeps the connection notice for a transport failure', () => {
    const { t, rendered } = recordingTranslate()
    expect(pairingFailureMessage({ code: 'PAIRING_CONNECTION_FAILED' }, t)).toBe('pairingError')
    expect(rendered.map(item => item.key)).toEqual(['pairingError'])
  })

  it('prefers details.remoteCode over code', () => {
    const { t } = recordingTranslate()
    expect(pairingFailureMessage({ code: 'internal', details: { remoteCode: 'PAIRING_DEVICE_CONFLICT' } }, t))
      .toBe('pairingDeviceConflict')
  })

  it('interpolates an unknown code instead of hiding it', () => {
    const { t, rendered } = recordingTranslate()
    expect(pairingFailureMessage({ code: 'PAIRING_SOMETHING_NEW' }, t)).toBe('pairingRequestRejected')
    expect(rendered).toEqual([{ key: 'pairingRequestRejected', params: { code: 'PAIRING_SOMETHING_NEW' } }])
  })

  it('falls back to the local message when no code is available', () => {
    const { t } = recordingTranslate()
    expect(pairingFailureMessage(new Error('control route unavailable'), t)).toBe('control route unavailable')
  })
})

interface PairingRuntimeStub {
  pairingControl(action: 'start' | 'status' | 'confirm' | 'cancel', input: { sessionId?: string; verificationCode?: string }): Promise<unknown>
  pairing?: unknown
  logger?: SafeLogger
  closed?: boolean
}

/** Keep the real pairingControl implementation but skip the Host runtime constructor. */
function stubRuntime (logger: SafeLogger, pairing: unknown): PairingRuntimeStub {
  const runtime = Object.create(HostPluginRuntime.prototype) as PairingRuntimeStub
  runtime.closed = false
  runtime.logger = logger
  runtime.pairing = pairing
  return runtime
}

function stubLogger (): SafeLogger {
  return { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } as unknown as SafeLogger
}

describe('host pairing failure log', () => {
  it('records the failing action and its Server code', async () => {
    const logger = stubLogger()
    const runtime = stubRuntime(logger, {
      start: vi.fn(async () => { throw new ServerApiError('PAIRING_DEVICE_CONFLICT', 'device identity is unavailable', false) }),
    })
    await expect(runtime.pairingControl('start', {})).rejects.toMatchObject({ code: 'PAIRING_DEVICE_CONFLICT' })
    expect(logger.warn).toHaveBeenCalledTimes(1)
    expect(logger.warn).toHaveBeenCalledWith('Host pairing request failed', { action: 'start', code: 'PAIRING_DEVICE_CONFLICT' })
    const details = (logger.warn as unknown as { mock: { calls: Array<[string, Record<string, unknown>]> } }).mock.calls[0][1]
    expect(Object.keys(details)).toEqual(['action', 'code'])
  })

  it('stays quiet while status polling fails', async () => {
    const logger = stubLogger()
    const runtime = stubRuntime(logger, {
      status: vi.fn(async () => { throw new ServerApiError('RATE_LIMITED', 'too many requests', true) }),
    })
    await expect(runtime.pairingControl('status', {})).rejects.toMatchObject({ code: 'RATE_LIMITED' })
    expect(logger.warn).not.toHaveBeenCalled()
  })

  it('reports a missing pairing session without logging', async () => {
    const logger = stubLogger()
    const runtime = stubRuntime(logger, { confirm: vi.fn() })
    await expect(runtime.pairingControl('confirm', {})).rejects.toMatchObject({ code: 'INVALID_MESSAGE' })
    expect(logger.warn).not.toHaveBeenCalled()
  })

  it('logs a rejected confirmation with the Server code', async () => {
    const logger = stubLogger()
    const runtime = stubRuntime(logger, {
      confirm: vi.fn(async () => { throw new ServerApiError('PAIRING_ATTEMPT_USED', 'recover the original submission', false) }),
    })
    await expect(runtime.pairingControl('confirm', { sessionId: 'session-1', verificationCode: '00123456' }))
      .rejects.toMatchObject({ code: 'PAIRING_ATTEMPT_USED' })
    expect(logger.warn).toHaveBeenCalledWith('Host pairing request failed', { action: 'confirm', code: 'PAIRING_ATTEMPT_USED' })
  })
})
