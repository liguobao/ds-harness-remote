vi.mock('expo', () => ({ requireOptionalNativeModule: () => undefined }))
import { runScenarios, scenarioName } from '../../../scripts/test-scenarios.mjs'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { RemoteClientError } from '@ds-harness-remote/client-core'
import { probeNetwork, resumeProbeTimeoutMs } from '../src/lib/network-route'
import { checkCarrierHealth } from '../src/services/connection-recovery'
import { connectionLogEntries, subscribeConnectionLog } from '../src/services/connection-log'
import type { AdaptiveTransportOptions } from '@ds-harness-remote/webrtc'

class FakeCore {
  private readonly closeHandlers = new Set<() => void>()
  private readonly eventHandlers = new Set<(event: unknown) => void>()
  readonly rpcCalls: Array<{ method: string; params?: unknown }> = []

  async connect(): Promise<void> { await testState.connectGate?.() }

  async rpc(method: string, params?: unknown, _stream?: unknown, _options?: { timeoutMs?: number }): Promise<unknown> {
    this.rpcCalls.push({ method, params })
    if (method === 'harness.transport.describe') return { capabilities: testState.capabilities,
      ...(testState.workspaceTypes === undefined ? {} : { workspaceTypes: testState.workspaceTypes }) }
    if (method === 'remote.history.configure') return params
    if (method === 'harness.remote.stream.open') return {}
    if (method === 'harness.remote.stream.close') return {}
    if (method === 'harness.remote.call') {
      const request = params as { endpoint?: string }
      if (request.endpoint === 'commands/execute') {
        return { ok: true, value: { commandId: 'permission', result: { kind: 'success' } } }
      }
      return { ok: true, value: undefined }
    }
    return {}
  }

  onEvent(handler: (event: unknown) => void): () => void {
    this.eventHandlers.add(handler)
    return () => this.eventHandlers.delete(handler)
  }

  onClose(handler: () => void): () => void {
    this.closeHandlers.add(handler)
    return () => this.closeHandlers.delete(handler)
  }

  emit(event: unknown): void {
    for (const handler of this.eventHandlers) handler(event)
  }

  getStats() { return { mode: 'Relay', connected: true } }

  async close(): Promise<void> {
    for (const handler of this.closeHandlers) handler()
  }
}

const testState = vi.hoisted(() => ({
  capabilities: ['harness.remote.v1'] as string[],
  workspaceTypes: undefined as unknown,
  cores: [] as FakeCore[],
  connectGate: undefined as undefined | (() => Promise<void>),
  transportOptions: [] as AdaptiveTransportOptions[],
  transportMode: 'Relay' as 'LAN' | 'P2P' | 'TURN' | 'Relay',
  connectionDetails: undefined as undefined | { webRtcEnabled: boolean; negotiatedCapabilities: string[] },
  upgrades: 0,
  received: 0n,
  promote: vi.fn(async (_options: unknown) => false),
}))

vi.mock('@ds-harness-remote/client-core', async () => {
  const actual = await vi.importActual<typeof import('@ds-harness-remote/client-core')>('@ds-harness-remote/client-core')
  return {
    ...actual,
    ClientLiveTransportUpgrader: class {
      constructor() { testState.upgrades += 1 }
      get currentMode() { return testState.transportMode }
      promote = testState.promote
      async close() {}
    },
    RemoteClientCore: class {
      constructor() {
        const core = new FakeCore()
        testState.cores.push(core)
        return core
      }
    },
  }
})

vi.mock('@ds-harness-remote/webrtc', () => ({ AdaptiveTransport: class {
  constructor(_url: string, options: AdaptiveTransportOptions) { testState.transportOptions.push(options) }
  getStats() { return { mode: testState.transportMode, connected: true } }
  connectionInfo() { return { connectionId: 'conn-1' } }
  async connectionDetails() { return testState.connectionDetails }
} }))
vi.mock('../src/services/native-rtc-binary', () => ({ nativeRtcFactory: () => ({ create() {} }) }))
vi.mock('../src/services/secure-transport', () => ({ SecureTransport: class {
  get authenticatedReceiveCount() { return testState.received }
} }))

vi.mock('../src/services/foreground-service', () => ({
  foregroundService: { start: vi.fn(), stop: vi.fn(), setStatus: vi.fn() },
}))
import { AndroidRemoteRuntime } from '../src/services/remote-runtime'
import { AndroidRemoteConnection } from '../src/services/connection'
import type { DeviceIdentity, RemoteDevice } from '../src/types'

const identity: DeviceIdentity = {
  deviceId: 'client-1',
  name: 'Android',
  platform: 'android',
  publicKey: 'client-public',
  privateKey: 'client-private',
}

const host: RemoteDevice = {
  deviceId: 'host-1',
  name: 'Host',
  platform: 'darwin',
  identityKey: 'host-public',
  membershipId: 'membership-1',
  online: true,
  trusted: true,
}

describe('AndroidRemoteConnection Harness transport selection', () => {
  const prepareScenario1 = () => {
    testState.capabilities = ['harness.remote.v1']
    testState.workspaceTypes = undefined
    testState.cores.length = 0
    testState.connectGate = undefined
    testState.transportOptions.length = 0
    testState.transportMode = 'Relay'
    testState.connectionDetails = undefined
    testState.upgrades = 0
    testState.received = 0n
    testState.promote.mockReset().mockResolvedValue(false)
  }
beforeEach(prepareScenario1)
afterEach(async () => {
  await Promise.all(testState.cores.map(core => core.close()))
  vi.useRealTimers()
})

  it('reuses acknowledged history settings only while the negotiated mode stays the same', async () => {
    const connection = new AndroidRemoteConnection()
    await connection.connect('https://server.example.com', identity, host, 'synthetic', () => undefined)
    const core = testState.cores[0]!
    const modes = () => core.rpcCalls.filter(call => call.method === 'remote.history.configure').map(call => call.params)
    await connection.configureHistory(true)
    expect(modes()).toEqual([])
    testState.capabilities.push('remote.history.compact.v1')
    await connection.refreshBackends()
    await connection.configureHistory(true)
    await connection.refreshBackends()
    await connection.configureHistory(true)
    testState.capabilities.push('remote.history.filter-tools.v1')
    await connection.refreshBackends()
    await connection.configureHistory(true)
    await connection.configureHistory(false)
    await connection.configureHistory(false)
    expect(modes()).toEqual([{ compact: true }, { compact: true, filterTools: true }, { compact: false }])
    testState.capabilities = ['harness.remote.v1']
    await connection.refreshBackends()
    await connection.configureHistory(true)
    expect(modes()).toHaveLength(3)
    testState.capabilities.push('remote.history.compact.v1')
    await connection.refreshBackends()
    await connection.configureHistory(false)
    expect(modes().slice(3)).toEqual([{ compact: false }])
  })

  it('shares pending history requests but orders mode changes even when returning to the first mode', async () => {
    testState.capabilities.push('remote.history.compact.v1')
    const connection = new AndroidRemoteConnection()
    await connection.connect('https://server.example.com', identity, host, 'synthetic', () => undefined)
    const rpc = vi.spyOn(testState.cores[0]!, 'rpc')
    await connection.configureHistory(false)
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    rpc.mockImplementationOnce(async (_, params) => { await gate; return params })
    const changed = connection.configureHistory(true)
    const shared = connection.configureHistory(true)
    const restored = connection.configureHistory(false)
    await Promise.resolve()
    expect(rpc).toHaveBeenCalledTimes(2)
    release()
    await Promise.all([changed, shared, restored])
    await connection.configureHistory(false)
    expect(rpc.mock.calls.map(([, params]) => params)).toEqual([{ compact: false }, { compact: true }, { compact: false }])
    rpc.mockRejectedValueOnce(new Error('lost acknowledgement'))
    const retry = Promise.allSettled([connection.configureHistory(true), connection.configureHistory(false)])
    expect((await retry).map(result => result.status)).toEqual(['rejected', 'fulfilled'])
    expect(rpc.mock.calls.slice(3).map(([, params]) => params)).toEqual([{ compact: true }, { compact: false }])
  })

  it('does not reuse failures or mismatched history acknowledgements', async () => {
    testState.capabilities.push('remote.history.compact.v1', 'remote.history.filter-tools.v1')
    const connection = new AndroidRemoteConnection()
    await connection.connect('https://server.example.com', identity, host, 'synthetic', () => undefined)
    const rpc = vi.spyOn(testState.cores[0]!, 'rpc')
    rpc.mockRejectedValueOnce(new Error('timeout')).mockResolvedValueOnce({ compact: true })
    const attempts = await Promise.allSettled([connection.configureHistory(true), connection.configureHistory(true)])
    expect(attempts.map(attempt => attempt.status)).toEqual(['rejected', 'rejected'])
    await expect(connection.configureHistory(true)).rejects.toMatchObject({ code: 'INVALID_MESSAGE' })
    await connection.configureHistory(true)
    await connection.configureHistory(true)
    expect(rpc).toHaveBeenCalledTimes(3)
  })

  it('does not carry queued history settings or late replies into a replacement connection', async () => {
    testState.capabilities.push('remote.history.compact.v1')
    const connection = new AndroidRemoteConnection()
    const connect = () => connection.connect('https://server.example.com', identity, host, 'synthetic', () => undefined)
    await connect()
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const oldRpc = vi.spyOn(testState.cores[0]!, 'rpc').mockImplementationOnce(async (_, params) => { await gate; return params })
    const pending = Promise.allSettled([connection.configureHistory(true), connection.configureHistory(false)])
    await connect()
    const newRpc = vi.spyOn(testState.cores[1]!, 'rpc')
    await connection.configureHistory(false)
    release()
    expect((await pending).map(attempt => attempt.status)).toEqual(['rejected', 'rejected'])
    await connection.configureHistory(false)
    expect(oldRpc.mock.calls.filter(([method]) => method === 'remote.history.configure')).toHaveLength(1)
    expect(newRpc).toHaveBeenCalledTimes(1)
  })

  it('keeps agents-only connections usable without opening a Harness session mux', async () => {
    const connection = new AndroidRemoteConnection()
    testState.capabilities = ['dshgo.agents-only.v1', 'agent.acp.opencode.v1']
    await connection.connect('https://server.example.com', identity, host, 'synthetic', () => undefined)
    expect(connection.agentsOnly).toBe(true)
    expect(connection.hasOpencode()).toBe(true)
    expect(connection.hasCodex()).toBe(false)
    expect(() => connection.requireProxy()).toThrow()
    expect(testState.cores[0]!.rpcCalls.map(call => call.method)).toEqual(['harness.transport.describe'])
    await connection.close()
    expect(connection.agentsOnly).toBe(false)
    expect(connection.hasOpencode()).toBe(false)
  })

  it('keeps the mobile Relay carrier through periodic checks even on an upgrade-capable Host', async () => {
    vi.useFakeTimers()
    await runScenarios([false, true].map(forceRelay => ({
      name: forceRelay ? 'fast recovery' : 'initial fallback',
      run: async () => {
        testState.capabilities = ['harness.remote.v1', 'remote.transport.upgrade.v1']
        const runtime = new AndroidRemoteRuntime()
        try {
          await runtime.connect('https://server.example.com', identity, host, 'synthetic', () => undefined, {
            forceRelay, preferredTransports: ['lan', 'p2p', 'turn', 'relay'],
          })
          const core = testState.cores[0]!
          const calls = () => core.rpcCalls.filter(call => call.method === 'harness.transport.describe').length
          const initial = calls()
          await vi.advanceTimersByTimeAsync(24_999)
          expect(calls()).toBe(initial)
          await vi.advanceTimersByTimeAsync(275_001)
          expect(calls()).toBe(initial + 12)
          expect(testState.cores).toHaveLength(1)
          expect(testState.upgrades).toBe(0)
          expect(testState.promote).not.toHaveBeenCalled()
          expect(runtime.getStats()?.mode).toBe('Relay')
        } finally {
          await runtime.close()
        }
      },
    })), prepareScenario1)
  })

  it('tries direct transport before authentication and upgrades only a Relay fallback', async () => {
    await runScenarios([
      { name: 'LAN', mode: 'LAN', capable: true, forceRelay: false, upgrades: 0 },
      { name: 'P2P', mode: 'P2P', capable: true, forceRelay: false, upgrades: 0 },
      { name: 'TURN', mode: 'TURN', capable: true, forceRelay: false, upgrades: 0 },
      { name: 'Relay fallback', mode: 'Relay', capable: true, forceRelay: false, upgrades: 1 },
      { name: 'legacy Host', mode: 'Relay', capable: false, forceRelay: false, upgrades: 0 },
      { name: 'explicit Relay', mode: 'Relay', capable: true, forceRelay: true, upgrades: 0 },
    ].map(row => ({ name: row.name, run: async () => {
      prepareScenario1()
      testState.transportMode = row.mode as typeof testState.transportMode
      testState.capabilities = ['harness.remote.v1', ...(row.capable ? ['remote.transport.upgrade.v1'] : [])]
      const connection = new AndroidRemoteConnection()
      await connection.connect('https://server.example.com', identity, host, 'synthetic', () => undefined, {
        liveTransportUpgrade: true, forceRelay: row.forceRelay,
      })
      const options = testState.transportOptions[0]!
      expect(options.relayFirst).not.toBe(true)
      expect(options.preferredTransports).toEqual(row.forceRelay ? ['relay'] : ['lan', 'p2p', 'turn', 'relay'])
      expect(testState.upgrades).toBe(row.upgrades)
      await connection.close()
    } })), prepareScenario1)
  })

  it('aligns foreground health checks to Relay retries and cancels the old schedule on replacement', async () => {
    vi.useFakeTimers()
    testState.capabilities = ['harness.remote.v1', 'remote.transport.upgrade.v1']
    const connection = new AndroidRemoteConnection()
    const connect = () => connection.connect('https://server.example.com', identity, host, 'synthetic', () => undefined, {
      forceRelay: true, preferredTransports: ['relay'], deferredUpgrade: { preferLan: true },
    })
    await connect()
    await vi.advanceTimersByTimeAsync(10_000)
    await connect()
    for (const delay of [15_000, 30_000, 60_000, 120_000, 120_000]) {
      const attempts = testState.promote.mock.calls.length
      await vi.advanceTimersByTimeAsync(delay - 1)
      expect(testState.promote).toHaveBeenCalledTimes(attempts)
      await vi.advanceTimersByTimeAsync(1)
      expect(testState.promote).toHaveBeenCalledTimes(attempts + 1)
      expect(testState.promote).toHaveBeenLastCalledWith({ preferLan: true })
    }
    await connection.close()
    await vi.advanceTimersByTimeAsync(120_000)
    expect(testState.promote).toHaveBeenCalledTimes(5)
  })

  it('advances the first healthy retry after an immediate automatic upgrade fails', async () => {
    vi.useFakeTimers()
    testState.capabilities = ['harness.remote.v1', 'remote.transport.upgrade.v1']
    const connection = new AndroidRemoteConnection()
    await connection.connect('https://server.example.com', identity, host, 'synthetic', () => undefined, {
      liveTransportUpgrade: true,
    })
    await vi.advanceTimersByTimeAsync(14_999)
    expect(testState.promote).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(1)
    expect(testState.promote).toHaveBeenCalledTimes(2)
    await connection.close()
  })

  it('retries only on healthy foreground Relay and supplements LAN probing with full ICE', async () => {
    vi.useFakeTimers()
    let active = true
    testState.capabilities = ['harness.remote.v1', 'remote.transport.upgrade.v1']
    const connection = new AndroidRemoteConnection()
    await connection.connect('https://server.example.com', identity, host, 'synthetic', () => undefined, {
      liveTransportUpgrade: true, canUpgrade: () => active, fetchIceServers: async () => [],
    })
    await vi.advanceTimersByTimeAsync(0)
    expect(testState.promote.mock.calls).toEqual([[{ preferLan: true }], [{ preferLan: false }]])
    active = false
    // The first check is at 15s, then normal background checks at 40s and 65s.
    await vi.advanceTimersByTimeAsync(65_000)
    expect(testState.promote).toHaveBeenCalledTimes(2)
    active = true
    vi.spyOn(testState.cores[0]!, 'rpc').mockRejectedValueOnce(new Error('timeout'))
    await vi.advanceTimersByTimeAsync(25_000)
    expect(testState.promote).toHaveBeenCalledTimes(2)
    testState.promote.mockImplementationOnce(async () => {
      testState.transportMode = 'P2P'
      return true
    })
    await vi.advanceTimersByTimeAsync(5_000)
    expect(testState.promote).toHaveBeenCalledTimes(3)
    await vi.advanceTimersByTimeAsync(900_000)
    expect(testState.promote).toHaveBeenCalledTimes(3)
    await connection.close()
  })

  it('scopes binary upload support to the current Host and clears it on close', async () => {
    const connection = new AndroidRemoteConnection()
    for (const binary of [false, true, false]) {
      testState.capabilities = ['harness.remote.v1', 'workspace.upload.v1', ...(binary ? ['workspace.upload.binary.v1'] : [])]
      await connection.connect('https://server.example.com', identity, host, 'synthetic', () => undefined)
      expect(connection.supportsBinaryUpload()).toBe(binary)
    }
    await connection.close()
    expect(connection.supportsBinaryUpload()).toBe(false)
  })

  it('gives TURN-only attempts an allocation budget without slowing automatic routing', async () => {
    await runScenarios([
      { name: 'automatic', preferred: ['lan', 'p2p', 'turn', 'relay'] as const, timeout: 6000 },
      { name: 'TURN', preferred: ['turn', 'relay'] as const, timeout: 12000 },
      { name: 'forced Relay', preferred: ['turn', 'relay'] as const, forceRelay: true, timeout: 6000 },
      { name: 'default automatic', preferred: undefined, timeout: 6000 },
    ].map(row => ({ name: row.name, run: async () => {
      prepareScenario1()
      const connection = new AndroidRemoteConnection()
      await connection.connect('https://server.example.com', identity, host, 'synthetic', () => undefined, {
        preferredTransports: row.preferred === undefined ? undefined : [...row.preferred],
        forceRelay: 'forceRelay' in row ? row.forceRelay : false,
      })
      expect(testState.transportOptions[0]?.negotiateTimeoutMs).toBe(row.timeout)
      await connection.close()
    } })))
  })

  it('uses the native Typert attachment contract and rejects late images from retired connections', async () => {
    await runScenarios(['direct', 'business-result', 'denied', 'disconnected', 'cancelled'].map(mode => ({ name: mode, run: async () => {
      prepareScenario1()
      testState.capabilities = ['harness.remote.v1', 'harness.remote.transfer.v1']
      const connection = new AndroidRemoteConnection()
      await connection.connect('https://server.example.com', identity, host, 'synthetic', () => undefined)
      const core = testState.cores[0]!
      const controller = new AbortController()
      const attachment = { attachmentId: 'a1', mediaType: 'image/png', bytes: 8, width: 4, height: 2, name: 'a.png' }
      const value = { attachment, data: 'synthetic' }
      const rpc = core.rpc.bind(core)
      vi.spyOn(core, 'rpc').mockImplementation(async (method, params) => {
        if (method !== 'harness.remote.call') return rpc(method, params)
        expect(params).toEqual({
          endpoint: 'session/attachment',
          payload: { args: { request: { sessionId: 's1', attachmentId: 'a1', attachment } } },
        })
        if (mode === 'disconnected') await connection.close()
        if (mode === 'cancelled') controller.abort()
        return { ok: true, value: mode === 'business-result' ? { ok: true, value }
          : mode === 'denied' ? { ok: false, error: { code: 'not-found' } } : value }
      })
      try {
        const result = connection.readSessionImageAttachment('s1', attachment, controller.signal)
        if (mode === 'direct' || mode === 'business-result') await expect(result).resolves.toEqual(value)
        else await expect(result).rejects.toThrow()
      } finally { await connection.close() }
      // Messages recorded before 0.2.2 kept only the durable id; keep that fallback for older Hosts.
      prepareScenario1()
      testState.capabilities = ['harness.remote.v1', 'harness.remote.transfer.v1']
      const legacyConnection = new AndroidRemoteConnection()
      await legacyConnection.connect('https://server.example.com', identity, host, 'synthetic', () => undefined)
      const legacyCore = testState.cores[0]!
      const legacyRpc = legacyCore.rpc.bind(legacyCore)
      vi.spyOn(legacyCore, 'rpc').mockImplementation(async (method, params) => {
        if (method !== 'harness.remote.call') return legacyRpc(method, params)
        expect(params).toEqual({
          endpoint: 'session/attachment',
          payload: { args: { request: { sessionId: 's1', attachmentId: 'a1' } } },
        })
        return { ok: true, value }
      })
      try {
        await expect(legacyConnection.readSessionImageAttachment('s1', { attachmentId: 'a1' }, new AbortController().signal))
          .resolves.toEqual(value)
      } finally { await legacyConnection.close() }
    } })))
  })

  it('binds Bot requests to the advertised encrypted Host and rejects retired clients', async () => {
    await runScenarios(['unsupported', 'current', 'replaced', 'revoked'].map(outcome => ({ name: outcome, run: async () => {
      prepareScenario1()
      if (outcome !== 'unsupported') testState.capabilities.push('plugin.route.v1')
      const connection = new AndroidRemoteConnection()
      await connection.connect('https://server.example.com', identity, host, 'synthetic', () => undefined)
      const core = testState.cores[0]!
      if (outcome === 'unsupported') {
        expect(() => connection.requireBotClient()).toThrow()
        expect(core.rpcCalls.some(call => call.method === 'plugin.route.call')).toBe(false)
      } else {
        const client = connection.requireBotClient()
        if (outcome === 'current') {
          expect(connection.requireBotClient()).toBe(client)
          vi.spyOn(core, 'rpc').mockResolvedValueOnce({ status: 200, json: { ok: true, value: { bots: [], rooms: [] } } })
          await expect(client.state()).resolves.toMatchObject({ bots: [], rooms: [] })
          expect(core.rpc).toHaveBeenCalledWith('plugin.route.call', { route: 'api/bot', body: { endpoint: 'state', payload: { avatars: 'ref' } } }, undefined)
        } else {
          if (outcome === 'replaced') await connection.connect('https://server.example.com', identity, { ...host, deviceId: 'host-2' }, 'synthetic', () => undefined)
          else { testState.capabilities = ['harness.remote.v1']; await connection.refreshBackends() }
          const spy = vi.spyOn(core, 'rpc')
          await expect(client.call('send', { sessionId: 'bot', text: 'hello' })).rejects.toThrow()
          expect(spy).not.toHaveBeenCalled()
        }
      }
      await connection.close()
    } })))
  })

  it('periodically verifies the encrypted Host path and retires silent carriers without touching replacements', async () => {
    const suspendedTimerGapMs = 10_000
    await runScenarios(['healthy', 'silent', 'shared-probe', 'suspended', 'replaced', 'disconnected'].map(outcome => ({ name: outcome, run: async () => {
      vi.useFakeTimers()
      const connection = new AndroidRemoteConnection()
      const closed = vi.fn()
      await connection.connect('https://server.example.com', identity, host, 'synthetic', () => undefined, { onClose: closed })
      const core = testState.cores[0]!
      const rpc = vi.spyOn(core, 'rpc')
      let finish!: (value: unknown) => void
      if (outcome === 'silent') rpc.mockImplementation(() => new Promise((_resolve, reject) => {
        setTimeout(() => reject(new Error('RPC_TIMEOUT')), 5_000)
      }))
      if (outcome === 'suspended') rpc.mockRejectedValue(new Error('RPC_TIMEOUT'))
      if (outcome === 'shared-probe' || outcome === 'replaced') {
        rpc.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
      }
      if (outcome === 'disconnected') await connection.close()
      // An Android screen-off freeze delays the timer callback far past its
      // deadline while the JS clock keeps moving: simulate that gap.
      const frozenClock = outcome === 'suspended'
        ? vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 25_000 + suspendedTimerGapMs)
        : undefined
      await vi.advanceTimersByTimeAsync(25_000)
      frozenClock?.mockRestore()
      if (outcome === 'suspended') {
        // Both the suspended probe and its confirmation use the short budget.
        expect(rpc).toHaveBeenCalledTimes(1)
        expect(rpc.mock.calls[0]![3]).toEqual({ timeoutMs: 2_000 })
        await vi.advanceTimersByTimeAsync(5_000)
        expect(rpc).toHaveBeenCalledTimes(2)
        expect(rpc.mock.calls[1]![3]).toEqual({ timeoutMs: 2_000 })
      } else if (outcome === 'silent') {
        // A single slow probe must not retire the carrier; one fast
        // confirmation probe follows before the connection is closed.
        expect(closed).not.toHaveBeenCalled()
        await vi.advanceTimersByTimeAsync(5_000)
        expect(closed).not.toHaveBeenCalled()
        await vi.advanceTimersByTimeAsync(10_000)
        expect(closed).toHaveBeenCalledOnce()
        expect(() => connection.requireProxy()).toThrow()
      } else if (outcome === 'shared-probe') {
        const resumed = connection.checkHealth()
        expect(rpc).toHaveBeenCalledTimes(1)
        finish({})
        expect(await resumed).toBe(true)
      } else if (outcome === 'replaced') {
        await connection.connect('https://server.example.com', identity, host, 'synthetic', () => undefined)
        finish({})
        await vi.advanceTimersByTimeAsync(0)
        expect(closed).not.toHaveBeenCalled()
        expect(connection.requireProxy()).toBeDefined()
      } else if (outcome === 'healthy') {
        expect(rpc).toHaveBeenCalledTimes(1)
        await vi.advanceTimersByTimeAsync(25_000)
        expect(rpc).toHaveBeenCalledTimes(2)
        expect(closed).not.toHaveBeenCalled()
      } else expect(rpc.mock.calls.some(([method]) => method === 'harness.transport.describe')).toBe(false)
      await connection.close()
      const calls = rpc.mock.calls.length
      await vi.advanceTimersByTimeAsync(60_000)
      expect(rpc).toHaveBeenCalledTimes(calls)
      vi.useRealTimers()
    } })), async () => {
      await Promise.all(testState.cores.map(core => core.close()))
      vi.clearAllTimers()
      prepareScenario1()
    })
  })

  it('does not let a short resume probe inherit a longer in-flight periodic probe', async () => {
    vi.useFakeTimers()
    try {
      const connection = new AndroidRemoteConnection()
      await connection.connect('https://server.example.com', identity, host, 'synthetic', () => undefined)
      const core = testState.cores[0]!
      // The shared probe only settles when its own budget runs out.
      const rpc = vi.spyOn(core, 'rpc').mockImplementation(() => new Promise((_resolve, reject) => {
        setTimeout(() => reject(new Error('RPC_TIMEOUT')), 5_000)
      }))
      const outcomes: string[] = []
      const periodic = connection.checkHealth().then(healthy => outcomes.push(`periodic:${healthy}`))
      const resumed = connection.checkHealth(2_000).then(healthy => outcomes.push(`resumed:${healthy}`))
      expect(rpc).toHaveBeenCalledTimes(1)
      expect(rpc.mock.calls[0]![3]).toEqual({ timeoutMs: 15_000 })

      await vi.advanceTimersByTimeAsync(2_000)
      // The resume caller gives up on its own 2s deadline even though the
      // shared probe still has 3s of its original budget left.
      expect(outcomes).toEqual(['resumed:false'])
      await vi.advanceTimersByTimeAsync(3_000)
      expect(outcomes).toEqual(['resumed:false', 'periodic:false'])
      expect(rpc).toHaveBeenCalledTimes(1)
      await periodic
      await resumed
      await connection.close()
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps a healthy slow carrier when a resume probe times out during an in-flight periodic probe', async () => {
    vi.useFakeTimers()
    try {
      const connection = new AndroidRemoteConnection()
      await connection.connect('https://server.example.com', identity, host, 'synthetic', () => undefined)
      const core = testState.cores[0]!
      const rpc = vi.spyOn(core, 'rpc').mockImplementation(() => new Promise(resolve => {
        setTimeout(() => resolve({}), 3_500)
      }))
      const periodic = connection.checkHealth()
      const firstResume = connection.checkHealth(2_000)
      await vi.advanceTimersByTimeAsync(2_000)
      expect(await firstResume).toBe(false)
      const secondResume = connection.checkHealth(2_000)
      await vi.advanceTimersByTimeAsync(1_500)
      expect(await secondResume).toBe(true)
      expect(await periodic).toBe(true)
      expect(rpc).toHaveBeenCalledTimes(1)
      await connection.close()
    } finally {
      vi.useRealTimers()
    }
  })

  it('confirms a timed-out resume with a fresh read even if a periodic probe is stuck', async () => {
    vi.useFakeTimers()
    const connection = new AndroidRemoteConnection()
    await connection.connect('https://server.example.com', identity, host, 'synthetic', () => undefined)
    const rpc = vi.spyOn(testState.cores[0]!, 'rpc').mockImplementationOnce(() => new Promise(resolve => setTimeout(resolve, 15_000)))
    const periodic = connection.checkHealth()
    const first = connection.checkHealth(2_000)
    await vi.advanceTimersByTimeAsync(2_000)
    expect(await first).toBe(false)
    expect(await connection.checkHealth(2_000, { confirm: true })).toBe(true)
    expect(rpc).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(13_000)
    await periodic
    await connection.close()
  })

  it('starts a replacement carrier with a clean health-probe history', async () => {
    vi.useFakeTimers()
    try {
      const connection = new AndroidRemoteConnection()
      const closed = vi.fn()
      await connection.connect('https://server.example.com', identity, host, 'synthetic', () => undefined, { onClose: closed })
      // One failed probe on the first carrier: the confirmation probe is still
      // pending when the carrier is replaced.
      vi.spyOn(testState.cores[0]!, 'rpc').mockRejectedValue(new Error('probe failed'))
      await vi.advanceTimersByTimeAsync(25_000)
      expect(closed).not.toHaveBeenCalled()

      await connection.connect('https://server.example.com', identity, host, 'synthetic', () => undefined, { onClose: closed })
      vi.spyOn(testState.cores[1]!, 'rpc').mockRejectedValue(new Error('probe failed'))
      await vi.advanceTimersByTimeAsync(25_000)
      // The first probe on the replacement is not yet a confirmation: the
      // previous carrier's failure must not count against the new one.
      expect(closed).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(5_000)
      expect(closed).toHaveBeenCalledOnce()
      await connection.close()
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps a carrier whose describe answers slowly but inside the business budget', async () => {
    vi.useFakeTimers()
    try {
      const connection = new AndroidRemoteConnection()
      const closed = vi.fn()
      await connection.connect('https://server.example.com', identity, host, 'synthetic', () => undefined, { onClose: closed })
      const core = testState.cores[0]!
      // Describe takes 8s end-to-end (relay queueing, host contention): well inside
      // the 35s business RPC budget, outside the old 5s probe budget. A mock that
      // honours the caller's timeout, like the real core does.
      const rpc = vi.spyOn(core, 'rpc').mockImplementation((_method, _params, _signal, options) => new Promise((resolve, reject) => {
        const delay = 8_000
        const budget = (options as { timeoutMs?: number } | undefined)?.timeoutMs ?? 5_000
        setTimeout(() => delay <= budget ? resolve({}) : reject(new Error('RPC_TIMEOUT')), Math.min(delay, budget))
      }))
      await vi.advanceTimersByTimeAsync(25_000)
      await vi.advanceTimersByTimeAsync(8_000)
      // Long enough for a failed first probe plus its confirmation probe to have
      // retired the carrier under the old budget; a slow-but-delivering carrier
      // must still be open here.
      await vi.advanceTimersByTimeAsync(20_000)
      expect(closed).not.toHaveBeenCalled()
      expect(rpc.mock.calls[0]![3]).toEqual({ timeoutMs: 15_000 })
      await connection.close()
    } finally {
      vi.useRealTimers()
    }
  })

  it('still retires a carrier that never answers its probes', async () => {
    vi.useFakeTimers()
    try {
      const connection = new AndroidRemoteConnection()
      const closed = vi.fn()
      await connection.connect('https://server.example.com', identity, host, 'synthetic', () => undefined, { onClose: closed })
      const core = testState.cores[0]!
      vi.spyOn(core, 'rpc').mockImplementation((_method, _params, _signal, options) => new Promise((_resolve, reject) => {
        const budget = (options as { timeoutMs?: number } | undefined)?.timeoutMs ?? 5_000
        setTimeout(() => reject(new Error('RPC_TIMEOUT')), budget)
      }))
      // Probe + confirmation, both unanswered: the carrier must still be retired,
      // just on the wider budget (25s cycle + 15s + 5s gap + 15s).
      await vi.advanceTimersByTimeAsync(25_000 + 15_000 + 5_000 + 15_000)
      expect(closed).toHaveBeenCalledOnce()
      await connection.close()
    } finally {
      vi.useRealTimers()
    }
  })

  it('preserves transient versus refused carrier failures through the close callback', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      await runScenarios([
        { reason: 'webrtc-closed' as const, retryable: true },
        { reason: 'control-error' as const, retryable: true },
        { reason: 'control-closed' as const, closeCode: 1006, retryable: true },
        { reason: 'control-closed' as const, closeCode: 1013, closeReason: 'rediscover gateway', rediscoverGateway: true, retryable: true },
        { reason: 'control-closed' as const, closeCode: 4001, closeReason: 'CONNECTION_FAILED', retryable: true },
        { reason: 'control-closed' as const, closeCode: 4001, closeReason: 'RATE_LIMITED', retryable: false },
        { reason: 'control-closed' as const, closeCode: 4009, closeReason: 'heartbeat timeout', retryable: true },
        { reason: 'control-closed' as const, closeCode: 4009, closeReason: 'server shutdown', retryable: true },
        { reason: 'control-closed' as const, closeCode: 4003, retryable: false },
        { reason: 'control-closed' as const, closeCode: 1008, retryable: false },
        { reason: 'invalid-control-frame' as const, retryable: false },
      ].map(({ retryable, ...event }) => ({ name: `${event.reason}:${event.closeCode ?? ''}`, run: async () => {
        const connection = new AndroidRemoteConnection()
        const closed = vi.fn()
        await connection.connect('https://server.example.com', identity, host, 'synthetic', () => undefined, { onClose: closed })
        testState.transportOptions[0]!.onDisconnect?.(event)
        await testState.cores[0]!.close()
        expect(closed).toHaveBeenCalledOnce()
        expect(closed).toHaveBeenCalledWith(event.rediscoverGateway ? { retryable, rediscoverGateway: true } : { retryable })
        expect(() => connection.requireProxy()).toThrow()
        await connection.close()
      } })), prepareScenario1)
    } finally { warn.mockRestore() }
  })

  it('bounds foreground reads by access network and carrier even with continuous one-way traffic', async () => {
    const cases: [string, string, number[]][] = [
      ['wifi', 'LAN', [2000, 2000, 2000]],
      ['ethernet', 'P2P', [3000, 3000, 3000]],
      ['wifi', 'P2P', [3000, 3000, 3000]],
      ['cellular', 'P2P', [5000, 5000, 2000]],
      ['vpn', 'LAN', [5000, 5000, 2000]],
      ['unknown', 'P2P', [5000, 5000, 2000]],
      ['wifi', 'TURN', [6000, 6000]],
      ['cellular', 'Relay', [6000, 6000]],
    ]
    await runScenarios(cases.map(([network, mode, budgets]) => ({
      name: network + ' ' + mode, run: async () => {
        const connection = new AndroidRemoteConnection()
        await connection.connect('https://server.example.com', identity, host, 'synthetic', () => undefined)
        const rpc = vi.spyOn(testState.cores[0]!, 'rpc').mockImplementation(async () => {
          testState.received++
          throw new RemoteClientError('RPC_TIMEOUT', 'timeout')
        })
        const timeout = resumeProbeTimeoutMs(probeNetwork(network), mode)
        expect(await checkCarrierHealth(connection, () => true, false, timeout)).toEqual({ healthy: false, attempt: 2 })
        expect(rpc.mock.calls.map(call => call[3]?.timeoutMs)).toEqual(budgets)
        expect(rpc.mock.calls.every(call => call[0] === 'harness.transport.describe')).toBe(true)
        await connection.close()
      },
    })), prepareScenario1)
  })

  it('allows only one extra bounded round trip on authenticated progress during a confirmation timeout', async () => {
    await runScenarios(['silent', 'one-way', 'recovered', 'rejected'].map(outcome => ({ name: outcome, run: async () => {
      vi.useFakeTimers()
      const connection = new AndroidRemoteConnection()
      const closed = vi.fn()
      await connection.connect('https://server.example.com', identity, host, 'synthetic', () => undefined, { onClose: closed })
      const rpc = vi.spyOn(testState.cores[0]!, 'rpc').mockImplementation(async () => {
        if (outcome !== 'silent') testState.received++
        if (outcome === 'recovered' && testState.received === 3n) return {}
        if (outcome === 'rejected') throw new Error('METHOD_NOT_FOUND')
        throw new RemoteClientError('RPC_TIMEOUT', 'private data')
      })
      const lines: string[] = []
      const unsubscribe = subscribeConnectionLog(line => lines.push(line))
      try { await vi.advanceTimersByTimeAsync(30_000) } finally { unsubscribe() }
      const extended = outcome === 'one-way' || outcome === 'recovered'
      expect(rpc).toHaveBeenCalledTimes(extended ? 3 : 2)
      if (extended) expect(rpc.mock.calls[2]![3]).toEqual({ timeoutMs: 3_000 })
      expect(closed).toHaveBeenCalledTimes(outcome === 'recovered' ? 0 : 1)
      const log = lines.join()
      expect(log.includes('authenticated-progress')).toBe(extended)
      expect(log).not.toContain('private data')
      await connection.close()
      vi.useRealTimers()
    } })), prepareScenario1)
  })

  it('checks an encrypted round trip after resume and rejects stale or failed health replies', async () => {
    await runScenarios([
      {
        name: 'healthy carrier uses the existing bounded capability RPC',
        run: async () => {
          const connection = new AndroidRemoteConnection()
          expect(await connection.checkHealth()).toBe(false)
          await connection.connect('https://server.example.com', identity, host, 'synthetic', () => undefined, { forceRelay: true })
          const rpc = vi.spyOn(testState.cores[0]!, 'rpc')
          expect(await connection.checkHealth()).toBe(true)
          expect(rpc).toHaveBeenLastCalledWith('harness.transport.describe', {}, undefined, { timeoutMs: 15_000 })
          await connection.close()
        },
      },
      {
        name: 'a failed round trip cannot claim that a locally open socket is healthy',
        run: async () => {
          const connection = new AndroidRemoteConnection()
          await connection.connect('https://server.example.com', identity, host, 'synthetic', () => undefined, { forceRelay: true })
          vi.spyOn(testState.cores[0]!, 'rpc').mockRejectedValueOnce(new Error('RPC_TIMEOUT'))
          expect(await connection.checkHealth()).toBe(false)
          await connection.close()
        },
      },
      {
        name: 'rejects health replies from a Host that no longer provides capability discovery',
        run: async () => {
          const connection = new AndroidRemoteConnection()
          await connection.connect('https://server.example.com', identity, host, 'synthetic', () => undefined, { forceRelay: true })
          vi.spyOn(testState.cores[0]!, 'rpc').mockRejectedValueOnce(Object.assign(new Error('unsupported'), { code: 'METHOD_NOT_FOUND' }))
          expect(await connection.checkHealth()).toBe(false)
          await connection.close()
        },
      },
      {
        name: 'a late successful reply cannot validate a replacement carrier',
        run: async () => {
          const connection = new AndroidRemoteConnection()
          await connection.connect('https://server.example.com', identity, host, 'synthetic', () => undefined, { forceRelay: true })
          let finish!: (value: unknown) => void
          vi.spyOn(testState.cores[0]!, 'rpc').mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
          const checking = connection.checkHealth()
          await connection.connect('https://server.example.com', identity, host, 'synthetic', () => undefined, { forceRelay: true })
          finish({})
          expect(await checking).toBe(false)
          await connection.close()
        },
      },
    ], prepareScenario1)
  })

  it('does not let a late connection attempt overwrite or close its replacement', async () => {
    const connection = new AndroidRemoteConnection()
    let release!: () => void
    testState.connectGate = () => new Promise<void>(resolve => { release = resolve })
    const first = connection.connect('https://server.example.com', identity, host, 'access-token', () => undefined, { forceRelay: true })
      .then(() => undefined, error => error)
    await vi.waitFor(() => expect(testState.cores).toHaveLength(1))
    testState.connectGate = undefined
    await connection.connect('https://server.example.com', identity, host, 'access-token', () => undefined, { forceRelay: true })
    const latest = connection.requireProxy()
    release()
    expect(await first).toBeInstanceOf(Error)
    expect(connection.requireProxy()).toBe(latest)
    await connection.close()
  })

  it('learns only a confirmed WebRTC data-channel loss even when control diagnostics include a transport', async () => {
    await runScenarios((['control-error', 'webrtc-closed'] as const).map(reason => ({ name: reason, run: async () => {
      const connection = new AndroidRemoteConnection()
      const closed = vi.fn()
      await connection.connect('https://server.example.com', identity, host, 'synthetic', () => undefined, { onClose: closed })
      testState.transportOptions[0]!.onDisconnect?.({ reason, transport: 'p2p' })
      await testState.cores[0]!.close()
      expect(closed.mock.calls).toEqual([[reason === 'control-error' ? { retryable: true } : { retryable: true, lastTransport: 'p2p' }]])
      await connection.close()
    } })), prepareScenario1)
  })

  it('respects an explicit refusal to retry a normally transient subscription open failure', async () => {
    vi.useFakeTimers()
    const connection = new AndroidRemoteConnection()
    const closed = vi.fn()
    testState.connectGate = async () => {
      const core = testState.cores[0]!
      const rpc = core.rpc.bind(core)
      vi.spyOn(core, 'rpc').mockImplementation(async (method, params) => {
        if (method === 'harness.remote.stream.open') {
          throw Object.assign(new Error('refused'), { code: 'CONNECTION_FAILED', retryable: false })
        }
        return rpc(method, params)
      })
    }
    await connection.connect('https://server.example.com', identity, host, 'synthetic', () => undefined, { onClose: closed })
    await vi.advanceTimersByTimeAsync(15_000)
    expect(closed.mock.calls).toEqual([[{ retryable: false }]])
    await connection.close()
  })

  it('restarts only interrupted read streams on a healthy carrier and bounds repeated failures', async () => {
    await runScenarios(['events', 'control', 'refused', 'replaced', 'unhealthy', 'close', 'exhausted'].map(outcome => ({
      name: outcome, run: async () => {
        vi.useFakeTimers()
        const connection = new AndroidRemoteConnection()
        const closed = vi.fn()
        await connection.connect('https://server.example.com', identity, host, 'synthetic', () => undefined, { onClose: closed })
        const core = testState.cores[0]!
        const opened = (endpoint: string) => core.rpcCalls.filter(call => call.method === 'harness.remote.stream.open'
          && (call.params as { endpoint: string }).endpoint === endpoint)
        const target = outcome === 'control' ? 'session/control' : '$events'
        const interrupt = () => {
          const streamId = (opened(target).at(-1)!.params as { streamId: string }).streamId
          const code = outcome === 'refused' ? 'MEMBERSHIP_REQUIRED' : outcome === 'replaced' ? 'CONNECTION_REPLACED' : 'gateway/service-unavailable'
          core.emit({ event: 'harness.remote.stream.closed', data: { streamId, reason: outcome === 'control' ? 'completed' : 'failed',
            failure: { code, message: 'failed', details: {} } } })
        }
        if (outcome === 'unhealthy') vi.spyOn(connection, 'checkHealth').mockResolvedValue(false)
        interrupt()
        await vi.advanceTimersByTimeAsync(100)
        if (outcome === 'close') await connection.close()
        await vi.advanceTimersByTimeAsync(2_000)
        const recovered = ['events', 'control', 'exhausted'].includes(outcome)
        expect(opened(target)).toHaveLength(recovered ? 2 : 1)
        expect(opened(outcome === 'control' ? '$events' : 'session/control')).toHaveLength(1)
        if (recovered) {
          expect(closed).not.toHaveBeenCalled()
          expect(connection.requireProxy()).toBeDefined()
          expect(core.rpcCalls.filter(call => call.method === 'harness.transport.describe')).toHaveLength(2)
          if (outcome === 'exhausted') {
            interrupt()
            await vi.advanceTimersByTimeAsync(5_000)
            interrupt()
            await vi.advanceTimersByTimeAsync(5_000)
            expect(opened(target)).toHaveLength(3)
            expect(closed.mock.calls).toEqual([[{ retryable: true }]])
          }
        } else if (outcome === 'close') expect(closed).not.toHaveBeenCalled()
        else expect(closed.mock.calls).toEqual([[{ retryable: outcome === 'unhealthy' }]])
        expect(core.rpcCalls.some(call => call.method === 'harness.remote.call')).toBe(false)
        await connection.close()
      },
    })), prepareScenario1)
  })

  it('repairs a live assistant gap from a fresh snapshot without replaying input or retiring the carrier', async () => {
    vi.useFakeTimers()
    testState.capabilities = ['harness.remote.v3']
    const connection = new AndroidRemoteConnection()
    const closed = vi.fn()
    const restore = vi.fn<(matches: (id: string) => boolean) => void>()
    const received = vi.fn()
    await connection.connect('https://server.example.com', identity, host, 'synthetic', received, {
      onClose: closed, onFollowInterrupted: restore,
    })
    const core = testState.cores[0]!
    const follow = async (id: string, texts: string[]) => {
      const reading = connection.requireProxy().sessionHistory(id)
      await vi.advanceTimersByTimeAsync(0)
      const opening = core.rpcCalls.filter(call => call.method === 'harness.remote.stream.open').at(-1)!
      expect(opening.params).toMatchObject({ endpoint: 'session/follow', payload: { args: { request: { assistantStream: true } } } })
      const { streamId } = opening.params as { streamId: string }
      const emit = (value: unknown) => core.emit({ event: 'harness.remote.frame', data: { streamId, hasValue: true, value } })
      emit({ type: 'snapshot', cursor: 4, records: [], assistantStream: {
        revision: texts.length + 1, activeAttempt: {
          attemptId: 'a', startedAfterSeq: 4, turn: 1, step: 1, nextIndex: texts.length,
          stream: [{ type: 'text-chunks', time0: 10, index: 0, texts, dt: texts.slice(1).map(() => 1) }],
        },
      } })
      const page = await reading
      const chunk = (index: number, attemptId = 'a') => emit({ type: 'assistant-stream', frame: {
        type: 'chunk', attemptId, revision: index + 2, index, time: 10 + index, chunk: { type: 'text-delta', text: String(index) },
      } })
      return { chunk, page, emit }
    }
    const first = await follow('s1', ['0'])
    first.chunk(0)
    first.chunk(2, 'stale')
    await vi.advanceTimersByTimeAsync(200)
    expect(restore).not.toHaveBeenCalled()
    first.chunk(2)
    first.chunk(3)
    await vi.advanceTimersByTimeAsync(200)
    expect(restore).toHaveBeenCalledOnce()
    const matches = restore.mock.calls[0]![0]
    expect(matches('s1')).toBe(true)
    expect(matches('other')).toBe(false)
    const repaired = await follow('s1', ['0', '1', '2', '3'])
    expect(matches('s1')).toBe(false)
    expect(repaired.page.events.map(({ event }) => event.data.chunk)).toEqual(
      ['0', '1', '2', '3'].map(text => ({ type: 'text-delta', index: 0, text })))
    repaired.chunk(4)
    await vi.advanceTimersByTimeAsync(0)
    expect(received).toHaveBeenCalledWith(expect.objectContaining({ payload: expect.objectContaining({
      event: expect.objectContaining({ data: expect.objectContaining({ chunk: { type: 'text-delta', text: '4' } }) }),
    }) }))
    repaired.chunk(6)
    repaired.chunk(5)
    repaired.chunk(6)
    await vi.advanceTimersByTimeAsync(200)
    expect(restore).toHaveBeenCalledOnce()
    repaired.chunk(8)
    repaired.emit({ type: 'event', event: {
      type: 'assistant/message', seq: 5, time: 20, data: { turn: 1, step: 1, message: { id: 'final', content: [] } },
    } })
    await vi.advanceTimersByTimeAsync(200)
    expect(restore).toHaveBeenCalledOnce()
    const pending = await follow('s1', ['0'])
    pending.chunk(2)
    await vi.advanceTimersByTimeAsync(0)
    const switched = await follow('s2', ['0'])
    await vi.advanceTimersByTimeAsync(200)
    expect(restore).toHaveBeenCalledOnce()
    switched.chunk(2)
    await vi.advanceTimersByTimeAsync(200)
    expect(restore).toHaveBeenCalledTimes(2)
    const limited = await follow('s2', ['0'])
    limited.chunk(2)
    await vi.advanceTimersByTimeAsync(200)
    expect(restore).toHaveBeenCalledTimes(2)
    expect(closed).not.toHaveBeenCalled()
    expect(core.rpcCalls.some(call => call.method === 'harness.remote.call')).toBe(false)
    await connection.close()
  })

  it('restores a failed follow only for the original selection and never retries a prompt', async () => {
    vi.useFakeTimers()
    const connection = new AndroidRemoteConnection()
    const closed = vi.fn()
    const restore = vi.fn<(matches: (id: string) => boolean) => void>()
    await connection.connect('https://server.example.com', identity, host, 'synthetic', () => undefined, {
      onClose: closed, onFollowInterrupted: restore,
    })
    const core = testState.cores[0]!
    const select = async (id: string) => {
      const reading = connection.requireProxy().sessionHistory(id)
      await vi.advanceTimersByTimeAsync(0)
      const opening = core.rpcCalls.filter(call => call.method === 'harness.remote.stream.open').at(-1)!
      const { streamId } = opening.params as { streamId: string }
      core.emit({ event: 'harness.remote.frame', data: {
        streamId, hasValue: true, value: { type: 'snapshot', cursor: 1, records: [] },
      } })
      await reading
      return streamId
    }
    const streamId = await select('s1')
    core.emit({ event: 'harness.remote.stream.closed', data: { streamId, reason: 'completed' } })
    await vi.advanceTimersByTimeAsync(2_000)
    expect(restore).toHaveBeenCalledOnce()
    const matches = restore.mock.calls[0]![0]
    expect(matches('s1')).toBe(true)
    expect(matches('other')).toBe(false)
    await select('s1')
    expect(matches('s1')).toBe(false)
    expect(closed).not.toHaveBeenCalled()
    expect(core.rpcCalls.some(call => call.method === 'harness.remote.call')).toBe(false)
    await connection.close()
  })

  it('marks a failed native event stream offline instead of keeping a silent connected channel', async () => {
    testState.capabilities = ['harness.remote.v1', 'harness.remote.transfer.v1']
    const connection = new AndroidRemoteConnection()
    const closed = vi.fn()
    await connection.connect('https://server.example.com', identity, host, 'access-token', () => undefined, { forceRelay: true, onClose: closed })
    const core = testState.cores[0]!
    const opening = core.rpcCalls.find(call => call.method === 'harness.remote.stream.open'
      && (call.params as { endpoint?: string }).endpoint === '$events')!
    core.emit({ event: 'harness.remote.stream.closed', data: {
      streamId: (opening.params as { streamId: string }).streamId, reason: 'failed',
      failure: { code: 'TRANSPORT_CLOSED', message: 'private-stream-message', details: { sessionId: 'private-session' } },
    } })
    await vi.waitFor(() => expect(closed).toHaveBeenCalledTimes(1))
    const diagnostic = connectionLogEntries().filter(line => line.includes(' stream-failed ')).at(-1)
    expect(diagnostic).toContain('"stream":"events"')
    expect(diagnostic).toContain('"code":"TRANSPORT_CLOSED"')
    expect(diagnostic).not.toContain('private-')
    expect(() => connection.requireProxy()).toThrow()
    await connection.close()
  })

  it('correlates Relay attachment, connection and disconnect without carrying old nodes to a new dial', async () => {
    const connection = new AndroidRemoteConnection()
    const relay = { path: 'node' as const, host: 'node.example.com:9443', id: 'private-node' }
    testState.connectGate = async () => {
      testState.transportOptions[0]!.onRelayPath?.('starting', relay)
      testState.transportOptions[0]!.onRelayPath?.('ready', relay)
    }
    await connection.connect('https://gw.example.com', identity, host, 'access-token', () => undefined, { generation: 42 })
    testState.transportOptions[0]!.onDisconnect?.({ reason: 'control-error' })
    const lines = connectionLogEntries().filter(line => / (relay-path|connect|disconnect) /.test(line)).slice(-5)
    const events = lines.map(line => JSON.parse(line.slice(line.indexOf('{'))))
    expect(events.map(event => event.phase ?? event.reason)).toEqual(['starting', 'starting', 'ready', 'ready', 'control-error'])
    expect(events[0]).not.toHaveProperty('relayHost')
    for (const event of events.slice(1)) {
      expect(event).toMatchObject({ attempt: 1, generation: 42, gatewayHost: 'gw.example.com', transport: 'Relay',
        relayPath: 'node', relayHost: relay.host, relayNodeRef: events[1].relayNodeRef })
    }
    expect(lines.join()).not.toMatch(/private-node|access-token/)
    testState.connectGate = async () => {
      testState.transportOptions[0]!.onRelayPath?.('ready', relay)
      testState.transportOptions[1]!.onRelayPath?.('starting', { path: 'node', host: 'other.example.com' })
      throw new Error('Relay attach timed out')
    }
    await expect(connection.connect('https://new.example.com', identity, host, 'access-token', () => undefined, { generation: 43 }))
      .rejects.toThrow('timed out')
    const latest = connectionLogEntries()
    const retry = latest.slice(latest.lastIndexOf(lines.at(-1)!) + 1).filter(line => line.includes(' relay-path '))
    expect(retry).toHaveLength(1)
    expect(retry[0]).toContain('"relayHost":"other.example.com"')
    const failure = connectionLogEntries().filter(line => line.includes(' connect ')).at(-1)!
    expect(failure).toContain('"gatewayHost":"new.example.com"')
    expect(failure).not.toContain('relayHost')
  })

  it('reports the connection stage and duration when the control wait times out', async () => {
    vi.useFakeTimers()
    testState.connectGate = async () => {
      vi.setSystemTime(Date.now() + 15_700)
      throw Object.assign(new Error('private timeout message'), { code: 'TRANSPORT_SETUP_FAILED' })
    }
    const connection = new AndroidRemoteConnection()
    await expect(connection.connect('https://server.example.com', identity, host, 'access-token', () => undefined))
      .rejects.toMatchObject({ code: 'TRANSPORT_SETUP_FAILED' })
    const line = connectionLogEntries().filter(entry => entry.includes(' connect ')).at(-1)!
    expect(line).toContain('"stage":"control"')
    expect(line).toContain('"stageMs":15700')
    expect(line).toContain('"reason":"timeout"')
    expect(line).not.toContain('private')
  })

  it('requires independent backend capability and readiness and refreshes Host switches live', async () => {
    const rows = ['cursor', 'antigravity', 'pi'] as const
    await runScenarios(
      rows.map((row, index) => {
        const backend = row
        return {
          name: scenarioName(
            'requires %s capability and readiness and refreshes Host switches live',
            row,
            index,
          ),
          run: async () => {
            const capability = `agent.acp.${backend}.v1`
            const type = { id: backend, name: backend, capability, available: false }
            testState.capabilities = ['harness.remote.v1', capability]
            testState.workspaceTypes = [type]
            const connection = new AndroidRemoteConnection()
            const available = () =>
              backend === 'pi' ? connection.hasPi() : backend === 'cursor' ? connection.hasCursor() : connection.hasAntigravity()
            await connection.connect(
              'https://server.example.com',
              identity,
              host,
              'access-token',
              () => undefined,
              { forceRelay: true },
            )
            expect(available()).toBe(false)
            testState.workspaceTypes = [{ ...type, available: true }]
            await connection.refreshBackends()
            expect(available()).toBe(true)
            testState.capabilities = ['harness.remote.v1', 'agent.acp.v1']
            await connection.refreshBackends()
            expect(available()).toBe(false)
            testState.capabilities = ['harness.remote.v1', capability]
            await connection.refreshBackends()
            expect(available()).toBe(true)
            testState.workspaceTypes = [{ ...type, available: false }]
            await connection.refreshBackends()
            expect(available()).toBe(false)
            await connection.close()
          },
        }
      }),
      async () => {
        await prepareScenario1()
      },
    )
  })

  it('preserves CodeX capability discovery for Hosts without workspaceTypes', async () => {
    testState.capabilities = ['harness.remote.v1', 'codex.appserver.v1', 'codex.appserver.transfer.v1']
    const connection = new AndroidRemoteConnection()
    await connection.connect('https://server.example.com', identity, host, 'access-token', () => undefined, { forceRelay: true })
    expect(connection.hasCodex()).toBe(true)
    testState.workspaceTypes = [{ id: 'codex', name: 'CodeX', capability: 'codex.appserver.v1', available: false }]
    await connection.refreshBackends()
    expect(connection.hasCodex()).toBe(false)
    await connection.close()
  })

  it('rejects ApiProxy-only and undiscoverable Hosts without sending legacy traffic', async () => {
    await runScenarios(['api-only', 'no-discovery'].map(mode => ({ name: mode, run: async () => {
      prepareScenario1()
      testState.capabilities = ['harness.api.v1', 'harness.api.transfer.v1']
      const spy = mode === 'no-discovery' ? vi.spyOn(FakeCore.prototype, 'rpc').mockRejectedValueOnce(
        Object.assign(new Error('unknown method'), { code: 'METHOD_NOT_FOUND' }),
      ) : undefined
      const connection = new AndroidRemoteConnection()
      try {
        await expect(connection.connect('https://server.example.com', identity, host, 'synthetic', () => undefined)).rejects.toThrow()
        expect(() => connection.requireProxy()).toThrow()
        expect(testState.cores[0]?.rpcCalls.some(call => call.method.startsWith('harness.api.'))).toBe(false)
      } finally { spy?.mockRestore(); await connection.close() }
    } })))
  })

  it('uses v0.1.2 Typert Remote without opening the ApiProxy mux', async () => {
    testState.capabilities = ['harness.remote.v1', 'harness.remote.transfer.v1']
    const connection = new AndroidRemoteConnection()
    await connection.connect('https://server.example.com', identity, host, 'access-token', () => undefined, { forceRelay: true })
    const proxy = connection.requireProxy()

    await proxy.sessionSelectPermission('session-1', 'default')

    const methods = testState.cores[0]?.rpcCalls.map(call => call.method) ?? []
    expect(methods).not.toContain('harness.api.stream.open')
    expect(testState.cores[0]?.rpcCalls).toContainEqual({
      method: 'harness.remote.call',
      params: {
        endpoint: 'commands/execute',
        payload: { args: { agentId: 'session-1', line: '/permission default', images: [] } },
      },
    })

    await connection.close()
  })

  it('clears cursor client when ACP backends become empty and refreshes capabilities on live switches', async () => {
    testState.capabilities = ['harness.remote.v1', 'agent.acp.opencode.v1']
    testState.workspaceTypes = [{ id: 'opencode', name: 'OpenCode', capability: 'agent.acp.opencode.v1', available: true }]
    const connection = new AndroidRemoteConnection()
    await connection.connect('https://server.example.com', identity, host, 'access-token', () => undefined, { forceRelay: true })

    expect(connection.hasOpencode()).toBe(true)
    const initialClient = connection.requireOpencode()
    expect(initialClient.supportsArchive('opencode')).toBe(false)

    // Host advertises archive capability later: update capabilities in-place without replacing the client instance.
    testState.capabilities = ['harness.remote.v1', 'agent.acp.opencode.v1', 'agent.acp.opencode.archive.v1']
    await connection.refreshBackends()
    expect(connection.requireOpencode()).toBe(initialClient)
    expect(connection.requireOpencode().supportsArchive('opencode')).toBe(true)

    // When all ACP backends become unavailable, this.cursor must be cleared.
    testState.workspaceTypes = [{ id: 'opencode', name: 'OpenCode', capability: 'agent.acp.opencode.v1', available: false }]
    await connection.refreshBackends()
    expect(connection.hasOpencode()).toBe(false)
    expect(connection.hasAcpBackend('opencode')).toBe(false)
    expect(() => connection.requireAcpBackend('opencode')).toThrow()
    expect(() => connection.requireSessionTools('opencode:ses_1').listFiles('opencode:ses_1', '.')).not.toThrow()
    // Ensure requireSessionTools fell back to Harness tools rather than AcpSessionTools with a stale cursor.
    expect(testState.cores[0]?.rpcCalls.some(c => c.method === 'agent.acp.call')).toBe(false)

    await connection.close()
  })

  it('wires onOpencodeArchived when ACP backends transition 0 -> N via refreshBackends', async () => {
    testState.capabilities = ['harness.remote.v1']
    testState.workspaceTypes = []
    const archivedIds: string[] = []
    const connection = new AndroidRemoteConnection()
    await connection.connect(
      'https://server.example.com',
      identity,
      host,
      'access-token',
      () => undefined,
      { forceRelay: true, onOpencodeArchived: id => archivedIds.push(id) },
    )
    expect(connection.hasOpencode()).toBe(false)

    testState.capabilities = ['harness.remote.v1', 'agent.acp.opencode.v1']
    testState.workspaceTypes = [{ id: 'opencode', name: 'OpenCode', capability: 'agent.acp.opencode.v1', available: true }]
    await connection.refreshBackends()
    expect(connection.hasOpencode()).toBe(true)

    testState.cores[0]?.emit({
      event: 'agent.acp.catalog.changed',
      data: { backend: 'opencode', sessionId: 'ses_archived_1', archived: true },
    })
    expect(archivedIds).toEqual(['ses_archived_1'])

    await connection.close()
  })

  it('blocks in-band upgrade when the Server disables WebRTC or negotiates Relay only', async () => {
    await runScenarios([
      { name: 'webrtcEnabled=false with WebRTC capabilities', webRtcEnabled: false, negotiatedCapabilities: ['transport.lan', 'transport.p2p', 'transport.relay'], upgrades: 0 },
      { name: 'relay-only negotiated capabilities', webRtcEnabled: true, negotiatedCapabilities: ['transport.relay'], upgrades: 0 },
      { name: 'relay-only capabilities and webrtcEnabled=false', webRtcEnabled: false, negotiatedCapabilities: ['transport.relay'], upgrades: 0 },
      { name: 'server allows WebRTC', webRtcEnabled: true, negotiatedCapabilities: ['transport.lan', 'transport.relay'], upgrades: 1 },
    ].map(row => ({
      name: row.name,
      run: async () => {
        prepareScenario1()
        testState.transportMode = 'Relay'
        testState.capabilities = ['harness.remote.v1', 'remote.transport.upgrade.v1']
        testState.connectionDetails = {
          webRtcEnabled: row.webRtcEnabled,
          negotiatedCapabilities: row.negotiatedCapabilities,
        }
        const connection = new AndroidRemoteConnection()
        await connection.connect('https://server.example.com', identity, host, 'synthetic', () => undefined, {
          liveTransportUpgrade: true,
        })
        expect(testState.upgrades).toBe(row.upgrades)
        await connection.close()
      },
    })), prepareScenario1)
  })
})
