import { describe, expect, it, vi } from 'vitest'
import { connectionFailure, connectionLog, connectionLogEntries, connectionLogText, subscribeConnectionLog } from '../src/services/connection-log'

describe('connection diagnostics', () => {
  it('classifies localized timeouts and filters untrusted codes before export and console delivery', () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined)
    try {
      expect(connectionFailure(Object.assign(new Error('建立安全连接超时'), { name: 'TimeoutError' }))).toBe('timeout')
      expect(connectionFailure(Object.assign(new Error('private details'), { code: 'RPC_TIMEOUT' }))).toBe('timeout')
      connectionLog('stream-failed', { code: 'private-string', stream: 'private-session', message: 'private text' })
      connectionLog('disconnect', { closeCode: undefined, transport: undefined, code: { host: 123 } })
      connectionLog('selected-path', { localScope: 'cgnat', remoteScope: '192.168.0.1', relayUrl: 'turn:private-host', rttMs: 60 })
      const logs = connectionLogEntries().slice(-3).join()
      expect(logs).toContain('"localScope":"cgnat"')
      expect(logs).not.toContain('192.168.')
      expect(logs).toContain('"code":"unknown"')
      expect(logs).not.toContain('closeCode')
      expect(logs).not.toContain('123}')
      expect(logs).not.toContain('private')
      expect(info.mock.calls.flat().join()).not.toContain('private')
    } finally { info.mockRestore() }
  })

  it('bounds the buffer and excludes credentials, arbitrary text and payloads', () => {
    vi.spyOn(console, 'info').mockImplementation(() => undefined)
    for (let attempt = 0; attempt < 501; attempt++) connectionLog('connect', { attempt })
    connectionLog('disconnect', {
      token: 'secret-token', payload: 'private prompt', reason: 'https://user:password@server/?token=secret',
      closeCode: 4001, transport: 'p2p',
    })
    const text = connectionLogText('0.6.3')
    expect(text.split('\n').filter(line => /Z (connect|disconnect) /.test(line))).toHaveLength(500)
    expect(text).not.toContain('"attempt":0}')
    expect(text).toContain('"closeCode":4001')
    expect(text).toContain('"transport":"p2p"')
    for (const secret of ['secret-token', 'private prompt', 'password', 'https://']) expect(text).not.toContain(secret)
    connectionLog('upgrade-probe', {
      phase: 'backoff', preferLan: true, delayMs: 30_000, reason: 'turn:secret-host',
      sdp: 'private-sdp', candidate: 'private-candidate', identity: 'private-identity',
    })
    connectionLog('carrier-check', { reason: 'route-change', outcome: 'kept', durationMs: 124, from: '10.0.0.2' })
    const diagnostics = connectionLogEntries().slice(-2).join()
    expect(diagnostics).toContain('"preferLan":true')
    expect(diagnostics).toContain('"delayMs":30000')
    expect(diagnostics).toContain('"reason":"route-change","outcome":"kept"')
    for (const value of ['secret-host', 'private-', '10.0.0.2']) expect(diagnostics).not.toContain(value)
    const received: string[] = []
    const unsubscribe = subscribeConnectionLog(line => received.push(line))
    connectionLog('devices', { listed: 2, resolved: 1, unpinned: 0, keyMismatch: 1, lookupFailed: 0, missingTrusted: 0, deviceId: 'secret-host-id' })
    unsubscribe()
    connectionLog('devices', { listed: 0, resolved: 0 })
    expect(received).toHaveLength(1)
    expect(received[0]).toContain('"listed":2,"resolved":1,"unpinned":0,"keyMismatch":1,"lookupFailed":0,"missingTrusted":0')
    expect(received[0]).not.toContain('secret-host-id')
    expect(connectionLogEntries()).toHaveLength(500)
    vi.restoreAllMocks()
  })
})
