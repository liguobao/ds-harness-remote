import { describe, expect, it, vi } from 'vitest'
import { hasStunIceServer, hasTurnIceServer, warnIfNoStunIceServer } from '../src/ice-servers.js'
import type { SafeLogger } from '../src/logging.js'

function fakeLogger(): { logger: SafeLogger, warn: ReturnType<typeof vi.fn> } {
  const warn = vi.fn()
  return { logger: { warn } as unknown as SafeLogger, warn }
}

describe('ICE server STUN detection (#965)', () => {
  it('detects STUN urls in string and array forms, case-insensitively', () => {
    expect(hasStunIceServer([{ urls: 'stun:stun.example.test:3478' }])).toBe(true)
    expect(hasStunIceServer([{ urls: ['turn:turn.example.test:3479', 'STUNS:stun.example.test:5349'] }])).toBe(true)
    expect(hasStunIceServer([])).toBe(false)
    expect(hasStunIceServer([{
      urls: 'turn:turn.example.test:3479?transport=udp',
      username: 'user',
      credential: 'secret',
    }])).toBe(false)
  })

  it('detects TURN urls in string and array forms, case-insensitively', () => {
    expect(hasTurnIceServer([{ urls: 'turn:turn.example.test:3479' }])).toBe(true)
    expect(hasTurnIceServer([{ urls: ['stun:stun.example.test:3478', 'TURNS:turn.example.test:5349'] }])).toBe(true)
    expect(hasTurnIceServer([])).toBe(false)
    expect(hasTurnIceServer([{ urls: 'stun:stun.example.test:3478' }])).toBe(false)
  })

  it('warns explicitly for an empty iceServers list', () => {
    const { logger, warn } = fakeLogger()
    expect(warnIfNoStunIceServer(logger, [], { connectionId: 'conn-1' })).toBe(true)
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn.mock.calls[0]?.[1]).toMatchObject({
      connectionId: 'conn-1',
      reason: 'empty',
      iceServerCount: 0,
    })
  })

  it('warns explicitly for a TURN-only iceServers list', () => {
    const { logger, warn } = fakeLogger()
    const turnOnly = [{
      urls: ['turn:turn.example.test:3479?transport=udp'],
      username: 'user',
      credential: 'secret',
    }]
    expect(warnIfNoStunIceServer(logger, turnOnly)).toBe(true)
    expect(warn.mock.calls[0]?.[1]).toMatchObject({ reason: 'no-stun', iceServerCount: 1 })
    // Credentials must never reach the log fields.
    expect(JSON.stringify(warn.mock.calls)).not.toContain('secret')
  })

  it('distinguishes a failed credentials fetch from an empty response', () => {
    const { logger, warn } = fakeLogger()
    expect(warnIfNoStunIceServer(logger, [], { attempt: 'direct', reason: 'fetch-failed' })).toBe(true)
    expect(warn.mock.calls[0]?.[1]).toMatchObject({ attempt: 'direct', reason: 'fetch-failed' })
  })

  it('stays quiet when a STUN server is configured', () => {
    const { logger, warn } = fakeLogger()
    expect(warnIfNoStunIceServer(logger, [{ urls: 'stun:stun.example.test:3478' }])).toBe(false)
    expect(warn).not.toHaveBeenCalled()
  })

  it('tolerates a missing logger', () => {
    expect(warnIfNoStunIceServer(undefined, [])).toBe(true)
  })
})
