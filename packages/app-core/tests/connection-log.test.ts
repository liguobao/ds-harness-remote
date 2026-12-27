import { describe, expect, it, vi } from 'vitest'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import { connectionFailure, connectionLog, connectionLogEntries, connectionLogText, subscribeConnectionLog } from '../src/services/connection-log'

describe('connection diagnostics', () => {
  it('exports pre-close state and queue size without native reason text', () => {
    const fields = { closeSource: 'ice-terminal', connectionState: 'connected', iceConnectionState: 'failed',
      channelState: 'open', bufferedBytes: 4096 }
    connectionLog('disconnect', { ...fields, closeReason: 'private detail', candidate: 'private address' })
    const line = connectionLogEntries().at(-1)!
    expect(JSON.parse(line.slice(line.indexOf('{')))).toEqual(fields)
  })

  it('exports numeric startup and relay durations without device or account fields', () => {
    const timing = { bootstrapMs: 10, directoryMs: 8, credentialLoadMs: 2, autoConnectWaitMs: 12,
      gatewayResolveMs: 4, relaySocketOpenMs: 5, relayAttachMs: 6, hostDescribeMs: 3, startupToReadyMs: 30 }
    connectionLog('startup', { ...timing, deviceId: 'private-id', account: 'private-account' })
    const line = connectionLogEntries().at(-1)!
    expect(JSON.parse(line.slice(line.indexOf('{')))).toEqual(timing)
  })

  it('identifies a gateway and distinguishes Relay nodes on the same endpoint from control forwarding', () => {
    const gateway = 'https://Gateway.example.com:8443/private-path?ticket=secret'
    const node = { path: 'node' as const, host: 'relay.example.com:9000', id: 'opaque-node-id' }
    connectionLog('relay-path', { phase: 'starting' }, { gateway, relay: node })
    connectionLog('relay-path', { phase: 'ready' }, { gateway, relay: node })
    connectionLog('relay-path', { phase: 'ready' }, { gateway, relay: { ...node, id: 'other-node-id' } })
    connectionLog('relay-path', { phase: 'ready' }, { gateway, relay: { path: 'control' } })
    const lines = connectionLogEntries().slice(-4)
    const [starting, ready, other, control] = lines.map(line => JSON.parse(line.slice(line.indexOf('{'))))
    expect(ready).toEqual({ phase: 'ready', gatewayHost: 'gateway.example.com:8443', relayPath: 'node',
      relayHost: node.host, relayNodeRef: expect.any(Number) })
    expect(starting.relayNodeRef).toBe(ready.relayNodeRef)
    expect(other.relayNodeRef).not.toBe(ready.relayNodeRef)
    expect(control).toEqual({ phase: 'ready', gatewayHost: ready.gatewayHost, relayPath: 'control', relayHost: ready.gatewayHost })
    expect(lines.join()).not.toMatch(/node-id|private-path|secret|https:/)
  })

  it('redacts IPs, private names and malformed authorities before all diagnostic sinks', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined)
    const received: string[] = []
    const unsubscribe = subscribeConnectionLog(line => received.push(line))
    try {
      await runScenarios([
        '192.168.20.1:9090', '203.0.113.2', '[fd00::1]:1234', 'private.lan', 'private.local', 'localhost', 'private.internal',
        'private.example.com:65536', 'private.example.com/token', 'user:private@server.example.com', 'private.example.com?secret',
        'private.example.com#secret', 'private\\server.example.com', 'private\n.example.com', 'dshrt.payload.signature',
      ].map(host => ({ name: host, run: () => {
        connectionLog('relay-path', { gatewayHost: 'forged.example.com', relayHost: 'forged.example.com' }, {
          gateway: 'https://user:private@server.example.com/', relay: { path: 'node', host, id: 'private-node-id' },
        })
        const line = received.at(-1)!
        expect(line).toContain('"gatewayHost":"unknown"')
        expect(line).toMatch(/"relayHost":"(?:host#\d+(?::\d+)?|unknown)"/)
        expect(line).not.toContain(host)
      } })))
      connectionLog('route', {}, { gateway: 'http://192.168.20.1:9090' })
      const alias = received[0]!.match(/"relayHost":"(host#\d+:9090)"/)?.[1]
      expect(alias).toBeDefined()
      expect(received.at(-1)).toContain(`"gatewayHost":"${alias}"`)
      expect(info.mock.calls.flat()).toEqual(received.map(line => '[ds-harness-remote] ' + line))
      const exported = connectionLogText('test')
      expect(exported).toContain(received.join('\n'))
      expect(exported).not.toMatch(/private|forged|secret|dshrt|192\.168\.|203\.0\.|fd00:/)
    } finally {
      unsubscribe()
      info.mockRestore()
    }
  })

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
