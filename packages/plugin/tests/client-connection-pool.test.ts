import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createNoisePrologue, fromBase64Url, generateKeyPair, NoiseIkSession, toBase64Url } from '@ds-harness-remote/crypto'
import { createControlFrame } from '@ds-harness-remote/protocol'
import { RemoteClientCore } from '@ds-harness-remote/client-core'
import { ClientModeRuntime } from '../src/client-runtime.js'
import type { ClientConnection } from '../src/client-connection.js'
import type { ConnectedRemote } from '../src/client-runtime-contract.js'
import { resolveConfig } from '../src/config.js'
import { IdentityStore } from '../src/identity-store.js'
import { SafeLogger } from '../src/logging.js'
import type { ClientServerApi } from '../src/server-api.js'

const cleanups: Array<() => Promise<unknown>> = []
afterEach(async () => {
  for (const dispose of cleanups.splice(0).reverse()) await dispose()
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

function silentLogger(): SafeLogger {
  return new SafeLogger({ debug() {}, info() {}, warn() {}, error() {} }, 'error')
}

function carrierGateway() {
  return {
    invoke: vi.fn(async () => ({})),
    dispatchRpc: vi.fn(async () => ({ ok: true, value: {} })),
    openWireStream: vi.fn(),
  }
}

async function createRuntime(serverOverrides: Partial<ClientServerApi> = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-pool-'))
  cleanups.push(() => rm(directory, { recursive: true, force: true }))
  const server = {
    baseUrl: 'https://gateway-a.example.com',
    bindIdentity: vi.fn(),
    revokeCurrentDevice: vi.fn(async () => undefined),
    clearAuthorization: vi.fn(async () => undefined),
    ...serverOverrides,
  } as unknown as ClientServerApi
  const runtime = new ClientModeRuntime(
    resolveConfig({ serverUrl: 'https://gateway-a.example.com', forceRelay: true }),
    new IdentityStore({ directory }),
    server,
    carrierGateway(),
    silentLogger(),
  )
  await runtime.start()
  cleanups.push(() => runtime.close())
  const state = runtime as unknown as {
    connection: ClientConnection
    connected?: ConnectedRemote
    poolIdleTimeoutMs: number
    withToolRemote: <T>(hostId: string, signal: AbortSignal, query: (remote: ConnectedRemote, active: AbortSignal) => Promise<T>) => Promise<T>
  }
  return { runtime, state, server }
}

function makeFakeRemote(deviceId: string, gatewayBaseUrl = 'https://gateway-a.example.com') {
  const closeListeners = new Set<(error?: Error) => void>()
  let connected = true
  const close = vi.fn(async () => {
    if (!connected) return
    connected = false
    for (const listener of [...closeListeners]) listener(new Error('closed'))
  })
  const client = {
    close,
    getStats: () => ({ mode: 'Relay' as const, connected, bytesSent: 0, bytesReceived: 0 }),
    onClose: (cb: (error?: Error) => void) => {
      closeListeners.add(cb)
      return () => closeListeners.delete(cb)
    },
    rpc: vi.fn(async () => ({})),
  }
  const remote = {
    client,
    target: { deviceId, name: deviceId, platform: 'linux', publicKey: 'pk', membershipId: 'm', trustedAt: 1, fingerprint: 'fp' },
    transport: { connectionDetails: vi.fn(async () => ({})) },
    features: { remoteGateway: true, commandList: true, terminal: false, codex: false, cursor: false, antigravity: false, opencode: false, pluginRoute: true },
    progressRunId: -1,
    gatewayBaseUrl,
  } as unknown as ConnectedRemote
  return { remote, close, client }
}

describe('ClientModeRuntime per-Host connection pool', () => {
  it('deduplicates concurrent tool calls with single-flight dialing, promotes warm entry to UI, survives setMode(local), and closes after idle timeout', async () => {
    vi.useFakeTimers()
    const { runtime, state } = await createRuntime()
    state.poolIdleTimeoutMs = 5_000

    let resolveConnect!: (value: ConnectedRemote) => void
    const hostB = makeFakeRemote('host-b')
    const connectSpy = vi.spyOn(state.connection, 'connect').mockImplementation(
      () => new Promise<ConnectedRemote>(resolve => { resolveConnect = resolve }),
    )

    // Launch 4 parallel tool calls targeting non-UI Host B.
    let releaseTools!: () => void
    const toolsGate = new Promise<void>(resolve => { releaseTools = resolve })
    const seenRemotes: ConnectedRemote[] = []
    const toolCalls = Array.from({ length: 4 }, () =>
      state.withToolRemote('host-b', new AbortController().signal, async (remote, active) => {
        seenRemotes.push(remote)
        await toolsGate
        active.throwIfAborted()
        return remote.target.deviceId
      }),
    )

    // Single-flight: only 1 connect call despite 4 concurrent callers.
    await vi.advanceTimersByTimeAsync(0)
    expect(connectSpy).toHaveBeenCalledTimes(1)

    resolveConnect(hostB.remote)
    await vi.advanceTimersByTimeAsync(0)
    expect(seenRemotes).toHaveLength(4)
    expect(seenRemotes.every(r => r === hostB.remote)).toBe(true)

    // Promote warm Host B entry to UI without re-dialing.
    await runtime.setMode('remote', 'host-b')
    expect(connectSpy).toHaveBeenCalledTimes(1)
    expect(state.connected).toBe(hostB.remote)

    // Switching UI to Local mode must NOT abort active background tool leases.
    await runtime.setMode('local')
    expect(state.connected).toBeUndefined()
    expect(hostB.close).not.toHaveBeenCalled()

    // Release tool leases: all 4 succeed cleanly.
    releaseTools()
    expect(await Promise.all(toolCalls)).toEqual(['host-b', 'host-b', 'host-b', 'host-b'])
    expect(hostB.close).not.toHaveBeenCalled()

    // Idle timeout closes the unpinned entry once all leases are released.
    await vi.advanceTimersByTimeAsync(4_999)
    expect(hostB.close).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(hostB.close).toHaveBeenCalledOnce()
  })

  it('isolates per-waiter cancellation and waits for an aborted dial to drain before starting a fresh dial', async () => {
    const { state } = await createRuntime()
    const dials: Array<{ signal?: AbortSignal; resolve: (r: ConnectedRemote) => void }> = []
    const connectSpy = vi.spyOn(state.connection, 'connect').mockImplementation(
      (_hostId, signal) => new Promise<ConnectedRemote>(resolve => { dials.push({ signal, resolve }) }),
    )

    const ac1 = new AbortController()
    const ac2 = new AbortController()
    const p1 = state.withToolRemote('host-x', ac1.signal, async r => r.target.deviceId)
    const p2 = state.withToolRemote('host-x', ac2.signal, async r => r.target.deviceId)
    await Promise.resolve()
    expect(connectSpy).toHaveBeenCalledTimes(1)

    // Aborting waiter 1 does NOT abort the shared dial while waiter 2 remains.
    ac1.abort()
    await expect(p1).rejects.toMatchObject({ code: 'CANCELLED' })
    expect(dials[0]!.signal?.aborted).toBe(false)

    // Aborting the last waiter aborts the underlying dial.
    ac2.abort()
    await expect(p2).rejects.toMatchObject({ code: 'CANCELLED' })
    expect(dials[0]!.signal?.aborted).toBe(true)

    // A new caller arriving while dial[0] is still draining must NOT join dial[0];
    // it waits for dial[0] to settle, then starts a fresh dial[1].
    const p3 = state.withToolRemote('host-x', new AbortController().signal, async r => r.target.deviceId)
    await Promise.resolve()
    expect(connectSpy).toHaveBeenCalledTimes(1)

    const stale = makeFakeRemote('host-x')
    dials[0]!.resolve(stale.remote)
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(stale.close).toHaveBeenCalledOnce()
    expect(connectSpy).toHaveBeenCalledTimes(2)

    const fresh = makeFakeRemote('host-x')
    dials[1]!.resolve(fresh.remote)
    expect(await p3).toBe('host-x')
    expect(fresh.close).not.toHaveBeenCalled()
  })

  it('attaches foreground UI progress when setMode joins an in-flight background dial', async () => {
    const { runtime, state } = await createRuntime()
    let resolveDial!: (r: ConnectedRemote) => void
    vi.spyOn(state.connection, 'connect').mockImplementation(
      () => new Promise<ConnectedRemote>(resolve => { resolveDial = resolve }),
    )

    const bg = state.withToolRemote('host-promo', new AbortController().signal, async r => r.target.deviceId)
    await Promise.resolve()
    expect(runtime.status().connectionProgress).toBeUndefined()

    const fg = runtime.setMode('remote', 'host-promo')
    await Promise.resolve()
    expect(runtime.status().connectionProgress).toMatchObject({ targetDeviceId: 'host-promo' })

    const fake = makeFakeRemote('host-promo')
    resolveDial(fake.remote)
    await Promise.all([bg, fg])
    expect(state.connected).toBe(fake.remote)
    expect(runtime.status().connected).toBe(true)
  })

  it('closes all pooled connections and aborts in-flight dials on clearClientAuthorization', async () => {
    const { runtime, state } = await createRuntime()
    const hostA = makeFakeRemote('host-a')
    const hostB = makeFakeRemote('host-b')
    let dialCSignal: AbortSignal | undefined
    vi.spyOn(state.connection, 'connect').mockImplementation(async (hostId, signal) => {
      if (hostId === 'host-a') return hostA.remote
      if (hostId === 'host-b') return hostB.remote
      dialCSignal = signal
      return new Promise<ConnectedRemote>(() => {})
    })

    await state.withToolRemote('host-a', new AbortController().signal, async () => 'ok')
    await state.withToolRemote('host-b', new AbortController().signal, async () => 'ok')
    const pendingC = state.withToolRemote('host-c', new AbortController().signal, async () => 'ok')
    const rejectedC = expect(pendingC).rejects.toMatchObject({ code: 'CANCELLED' })
    await Promise.resolve()

    await runtime.clearClientAuthorization()
    await rejectedC
    expect(dialCSignal?.aborted).toBe(true)
    expect(hostA.close).toHaveBeenCalledOnce()
    expect(hostB.close).toHaveBeenCalledOnce()
  })

  it('clears UI progress when a foreground dial cancels while a background waiter remains, and reattaches progress for a later UI join', async () => {
    const { runtime, state } = await createRuntime()
    let resolveDial!: (r: ConnectedRemote) => void
    const connectSpy = vi.spyOn(state.connection, 'connect').mockImplementation(
      (targetDeviceId, signal, options) => {
        const context = (state.connection as unknown as {
          context: {
            connectionProgressRun: number
            connectionProgress: { runId: number; targetDeviceId: string; phase: string } | undefined
            bindDialProgress?: (
              id: string,
              sig: AbortSignal | undefined,
              attach: (runId: number | undefined) => void,
              initialRunId?: number,
            ) => () => void
          }
        }).context
        let runId = options?.background ? -1 : ++context.connectionProgressRun
        if (!options?.background) {
          context.connectionProgress = { runId, targetDeviceId, phase: 'checking-host' }
        }
        const unbind = context.bindDialProgress?.(targetDeviceId, signal, nextRunId => {
          if (nextRunId === undefined) {
            if (runId >= 0 && context.connectionProgress?.runId === runId) context.connectionProgress = undefined
            runId = -1
            return
          }
          runId = nextRunId
          context.connectionProgress = { runId, targetDeviceId, phase: 'authorizing-peer' }
        }, runId >= 0 ? runId : undefined)
        return new Promise<ConnectedRemote>(resolve => {
          resolveDial = remote => {
            unbind?.()
            remote.progressRunId = runId
            resolve(remote)
          }
        })
      },
    )

    const fgAbort = new AbortController()
    const fg1 = runtime.setMode('remote', 'host-shared', fgAbort.signal)
    await Promise.resolve()
    const bg = state.withToolRemote('host-shared', new AbortController().signal, async r => r.target.deviceId)
    await Promise.resolve()
    expect(connectSpy).toHaveBeenCalledTimes(1)
    expect(runtime.status().connectionProgress).toMatchObject({ targetDeviceId: 'host-shared' })

    // Cancelling the foreground waiter clears UI progress without aborting the background dial.
    fgAbort.abort()
    await expect(fg1).rejects.toMatchObject({ code: 'CANCELLED' })
    expect(runtime.status().connectionProgress).toBeUndefined()

    // A second foreground selection joining the still-running dial reattaches live UI progress.
    const fg2 = runtime.setMode('remote', 'host-shared')
    await Promise.resolve()
    expect(runtime.status().connectionProgress).toMatchObject({ targetDeviceId: 'host-shared', phase: 'authorizing-peer' })

    const fake = makeFakeRemote('host-shared')
    resolveDial(fake.remote)
    expect(await bg).toBe('host-shared')
    await fg2
    expect(state.connected).toBe(fake.remote)
    expect(runtime.status().connectionProgress).toBeUndefined()
  })

  it('ignores already-aborted foreground joinDial, detaches stale bindDialProgress, and wakes legacy waiters on foreground cancel', async () => {
    const { runtime, state } = await createRuntime()
    let resolveDial!: (r: ConnectedRemote) => void
    let dialSignal: AbortSignal | undefined
    vi.spyOn(state.connection, 'connect').mockImplementation((_targetDeviceId, signal) => {
      dialSignal = signal
      return new Promise<ConnectedRemote>(resolve => {
        resolveDial = resolve
      })
    })

    const internal = runtime as unknown as {
      peerSlots: Map<string, { gatewayBaseUrl?: string; dial?: { foreground: boolean; progressRunId?: number; controller: AbortController } }>
      gatewayStates: Map<string, { parallelConnections?: boolean; legacyWaiters: Set<() => void> }>
      connectionProgressRun: number
      joinDial: (dial: unknown, signal: AbortSignal, options: { foreground: boolean; leaseKind: 'tool' | 'none' }) => Promise<ConnectedRemote>
      bindDialProgress: (targetDeviceId: string, signal: AbortSignal | undefined, attach: (runId: number | undefined) => void, initialRunId?: number) => () => void
    }

    // Start a background dial on host-edge.
    const bg = state.withToolRemote('host-edge', new AbortController().signal, async r => r.target.deviceId)
    await Promise.resolve()
    const slot = internal.peerSlots.get('host-edge')!
    const dial = slot.dial!
    expect(dial.foreground).toBe(false)

    // 1. An already-aborted foreground joinDial must reject immediately without flipping foreground or advancing progressRun.
    const runBefore = internal.connectionProgressRun
    const preAborted = new AbortController()
    preAborted.abort()
    await expect(
      internal.joinDial(dial, preAborted.signal, { foreground: true, leaseKind: 'none' }),
    ).rejects.toMatchObject({ code: 'CANCELLED' })
    expect(dial.foreground).toBe(false)
    expect(internal.connectionProgressRun).toBe(runBefore)
    expect(runtime.status().connectionProgress).toBeUndefined()

    // 2. bindDialProgress receiving initialRunId while dial.foreground is already false must detach immediately.
    const attachCalls: Array<number | undefined> = []
    const unbind = internal.bindDialProgress('host-edge', dialSignal, runId => { attachCalls.push(runId) }, 9)
    expect(attachCalls).toEqual([undefined])
    expect(dial.progressRunId).toBeUndefined()
    unbind()

    // 3. Promoting to foreground and then cancelling foreground while background remains must wake legacyWaiters.
    slot.gatewayBaseUrl = 'https://gateway-a.example.com'
    let wokeLegacy = false
    internal.gatewayStates.set('https://gateway-a.example.com', {
      parallelConnections: false,
      legacyWaiters: new Set([() => { wokeLegacy = true }]),
    })
    const fgAbort = new AbortController()
    const fg = internal.joinDial(dial, fgAbort.signal, { foreground: true, leaseKind: 'none' })
    expect(dial.foreground).toBe(true)
    wokeLegacy = false
    internal.gatewayStates.get('https://gateway-a.example.com')!.legacyWaiters.add(() => { wokeLegacy = true })

    fgAbort.abort()
    await expect(fg).rejects.toMatchObject({ code: 'CANCELLED' })
    expect(dial.foreground).toBe(false)
    expect(wokeLegacy).toBe(true)

    const fake = makeFakeRemote('host-edge')
    resolveDial(fake.remote)
    expect(await bg).toBe('host-edge')
  })
})

describe('Per-gateway parallelConnections detection, legacy fail-safe, and multi-host concurrency', () => {
  function setupMockGateway(options: { parallelConnections: boolean }) {
    const clientKeys = generateKeyPair(new Uint8Array(32).fill(51))
    const hostKeysById = new Map<string, ReturnType<typeof generateKeyPair>>([
      ['host-a', generateKeyPair(new Uint8Array(32).fill(61))],
      ['host-b', generateKeyPair(new Uint8Array(32).fill(62))],
      ['host-c', generateKeyPair(new Uint8Array(32).fill(63))],
    ])
    const identity = { schemaVersion: 1 as const, deviceId: 'client-1', name: 'Client', fingerprint: 'CLIENT', ...clientKeys }
    const hosts = [...hostKeysById.entries()].map(([deviceId, keys]) => ({
      deviceId,
      name: deviceId,
      role: 'host' as const,
      platform: 'linux',
      membershipId: 'member',
      identityKey: keys.publicKey,
    }))

    let activeSocketCount = 0
    let maxConcurrentSockets = 0
    let evictedCount = 0
    const openSockets = new Set<MockSocket>()

    class MockSocket {
      static OPEN = 1
      readyState = 0
      binaryType = ''
      onopen?: () => void
      onmessage?: (event: { data: string }) => void
      onclose?: (event: { code: number; reason: string }) => void
      readonly id = `conn-${Math.random().toString(36).slice(2, 10)}`
      targetHostId?: string

      constructor(readonly url: string) {
        queueMicrotask(() => {
          this.readyState = 1
          openSockets.add(this)
          activeSocketCount += 1
          maxConcurrentSockets = Math.max(maxConcurrentSockets, activeSocketCount)
          this.onopen?.()
        })
      }

      receive(type: Parameters<typeof createControlFrame>[0], payload: unknown) {
        queueMicrotask(() => {
          if (this.readyState !== 1) return
          this.onmessage?.({ data: JSON.stringify(createControlFrame(type, payload)) })
        })
      }

      send(raw: string) {
        const frame = JSON.parse(raw)
        if (frame.type === 'hello') {
          if (!options.parallelConnections) {
            // Simulate legacy server evicting any prior socket for the same deviceId with 4003.
            for (const other of [...openSockets]) {
              if (other !== this) {
                evictedCount += 1
                other.forceClose(4003, 'CONNECTION_REPLACED')
              }
            }
          }
          this.receive('hello.ack', {
            protocol: 1,
            serverVersion: options.parallelConnections ? 'modern/1.0.0' : 'legacy/0.1.0',
            connectionSessionId: this.id,
            heartbeatIntervalMs: 25_000,
            maxControlFrameBytes: 65_536,
            maxRelayFrameBytes: 1_048_576,
            capabilities: ['transport.relay'],
            webrtcEnabled: false,
          })
          return
        }
        if (frame.type === 'connect.request') {
          this.targetHostId = frame.payload.hostDeviceId
          this.receive('connect.accepted', {
            connectionId: this.id,
            ...(options.parallelConnections ? { parallelConnections: true } : {}),
          })
          return
        }
        if (frame.type === 'secure.handshake' && this.targetHostId !== undefined) {
          const hostKeys = hostKeysById.get(this.targetHostId)!
          const noise = new NoiseIkSession({
            role: 'responder',
            localPrivateKey: hostKeys.privateKey,
            localPublicKey: hostKeys.publicKey,
            remotePublicKey: clientKeys.publicKey,
            prologue: createNoisePrologue(this.id, this.targetHostId, identity.deviceId),
          })
          noise.readHandshake(fromBase64Url(frame.payload.data))
          this.receive('secure.handshake', {
            connectionId: this.id,
            targetDeviceId: identity.deviceId,
            step: 2,
            data: toBase64Url(noise.writeHandshake()),
          })
          noise.destroy()
        }
      }

      forceClose(code: number, reason: string) {
        if (this.readyState === 3) return
        this.readyState = 3
        if (openSockets.delete(this)) activeSocketCount -= 1
        this.onclose?.({ code, reason })
      }

      close() {
        this.forceClose(1000, '')
      }
    }

    vi.stubGlobal('WebSocket', MockSocket)

    const identities = {
      loadOrCreate: async () => identity,
      trustedPeer: () => undefined,
      trustPeer: async (input: unknown) => ({ ...(input as object), trustedAt: 1, fingerprint: 'HOST' }),
    } as unknown as IdentityStore

    const gatewayUrl = 'https://gw.example.com'
    const server = {
      baseUrl: gatewayUrl,
      bindIdentity() {},
      listDevices: async () => hosts,
      deviceFor: async (id: string) => hosts.find(h => h.deviceId === id),
      presenceFor: async () => ({ online: true }),
      discoverPeerGateway: async () => gatewayUrl,
      authenticate: async () => ({ accessToken: 'test-token' }),
      turnCredentials: async () => [],
      revokeCurrentDevice: async () => undefined,
    } as unknown as ClientServerApi

    vi.spyOn(RemoteClientCore.prototype, 'rpc').mockResolvedValue({ capabilities: ['harness.remote.v1'] })

    const runtime = new ClientModeRuntime(
      resolveConfig({ serverUrl: gatewayUrl, forceRelay: true }),
      identities,
      server,
      carrierGateway(),
      silentLogger(),
    )

    return {
      runtime,
      stats: () => ({ activeSocketCount, maxConcurrentSockets, evictedCount }),
    }
  }

  it('serializes cold-start multi-host tools on a legacy Server without 4003 and fails fast for other Hosts while UI pins Host A', async () => {
    const { runtime, stats } = setupMockGateway({ parallelConnections: false })
    await runtime.start()
    cleanups.push(() => runtime.close())
    const state = runtime as unknown as {
      withToolRemote: <T>(hostId: string, signal: AbortSignal, query: (remote: ConnectedRemote, active: AbortSignal) => Promise<T>) => Promise<T>
    }

    // Cold-start parallel tool calls to Host B and Host C in Local mode serialize cleanly with zero 4003 evictions.
    const results = await Promise.all([
      state.withToolRemote('host-b', new AbortController().signal, async r => r.target.deviceId),
      state.withToolRemote('host-c', new AbortController().signal, async r => r.target.deviceId),
    ])
    expect(results).toEqual(['host-b', 'host-c'])
    expect(stats().evictedCount).toBe(0)
    expect(stats().maxConcurrentSockets).toBe(1)

    // Pin Host A in UI.
    await runtime.setMode('remote', 'host-a')
    expect(runtime.status()).toMatchObject({ mode: 'remote', connected: true, connectedTargetDeviceId: 'host-a' })

    // Same-Host tool call reuses Host A cleanly.
    const sameHost = await state.withToolRemote('host-a', new AbortController().signal, async r => r.target.deviceId)
    expect(sameHost).toBe('host-a')

    // Background tool call to Host B fails fast with explicit error without evicting Host A!
    await expect(
      state.withToolRemote('host-b', new AbortController().signal, async r => r.target.deviceId),
    ).rejects.toMatchObject({ code: 'PARALLEL_CONNECTIONS_UNSUPPORTED' })
    expect(stats().evictedCount).toBe(0)
    expect(runtime.status()).toMatchObject({ mode: 'remote', connected: true, connectedTargetDeviceId: 'host-a' })
  })

  it('runs concurrent multi-host tools across Host A, Host B, and Host C while UI stays pinned on Host A against a modern parallelConnections Server', async () => {
    const { runtime, stats } = setupMockGateway({ parallelConnections: true })
    await runtime.start()
    cleanups.push(() => runtime.close())
    const state = runtime as unknown as {
      withToolRemote: <T>(hostId: string, signal: AbortSignal, query: (remote: ConnectedRemote, active: AbortSignal) => Promise<T>) => Promise<T>
    }

    await runtime.setMode('remote', 'host-a')
    expect(runtime.status()).toMatchObject({ mode: 'remote', connected: true, connectedTargetDeviceId: 'host-a' })

    // Fan out 8 concurrent tool calls across Host A, Host B, and Host C simultaneously.
    const targets = ['host-a', 'host-a', 'host-b', 'host-b', 'host-b', 'host-c', 'host-c', 'host-c']
    let releaseBarrier!: () => void
    const barrier = new Promise<void>(resolve => { releaseBarrier = resolve })
    let entered = 0
    const resultsPromise = Promise.all(targets.map(hostId =>
      state.withToolRemote(hostId, new AbortController().signal, async remote => {
        entered += 1
        if (entered === targets.length) releaseBarrier()
        await barrier
        return remote.target.deviceId
      }),
    ))

    const results = await resultsPromise
    expect(results).toEqual(targets)
    expect(stats().evictedCount).toBe(0)
    // Exactly 3 concurrent Control WebSockets (one each for Host A, Host B, Host C), shared across all 8 workers.
    expect(stats().maxConcurrentSockets).toBe(3)
    expect(runtime.status()).toMatchObject({ mode: 'remote', connected: true, connectedTargetDeviceId: 'host-a' })
  })

  it('fails fast on cold-start legacy UI-vs-tool race and avoids deadlocking a legacy UI switch while a tool lease drains', async () => {
    const { runtime, stats } = setupMockGateway({ parallelConnections: false })
    await runtime.start()
    cleanups.push(() => runtime.close())
    const state = runtime as unknown as {
      withToolRemote: <T>(hostId: string, signal: AbortSignal, query: (remote: ConnectedRemote, active: AbortSignal) => Promise<T>) => Promise<T>
    }

    // Cold-start race: foreground UI connects to Host A while a background tool targets Host B.
    const uiA = runtime.setMode('remote', 'host-a')
    const toolB = state.withToolRemote('host-b', new AbortController().signal, async r => r.target.deviceId)
    await expect(toolB).rejects.toMatchObject({ code: 'PARALLEL_CONNECTIONS_UNSUPPORTED' })
    await uiA
    expect(stats().evictedCount).toBe(0)
    expect(runtime.status()).toMatchObject({ mode: 'remote', connected: true, connectedTargetDeviceId: 'host-a' })

    // Hold a background tool lease on pinned Host A, then switch UI to Host B:
    // the switch must wait for the tool lease to finish, then close Host A and switch to Host B without deadlocking.
    let releaseToolA!: () => void
    let enteredToolA!: () => void
    const toolAEntered = new Promise<void>(resolve => { enteredToolA = resolve })
    const toolAGate = new Promise<void>(resolve => { releaseToolA = resolve })
    const toolA = state.withToolRemote('host-a', new AbortController().signal, async r => {
      enteredToolA()
      await toolAGate
      return r.target.deviceId
    })
    await toolAEntered

    const switchToB = runtime.setMode('remote', 'host-b')
    await new Promise(resolve => setTimeout(resolve, 10))
    releaseToolA()

    expect(await toolA).toBe('host-a')
    await switchToB
    expect(stats().evictedCount).toBe(0)
    expect(runtime.status()).toMatchObject({ mode: 'remote', connected: true, connectedTargetDeviceId: 'host-b' })
  })

  it('cleans up cancelled legacy gateway waiters so idle hosts remain warm until timeout', async () => {
    const { runtime, stats } = setupMockGateway({ parallelConnections: false })
    await runtime.start()
    cleanups.push(() => runtime.close())
    const state = runtime as unknown as {
      withToolRemote: <T>(hostId: string, signal: AbortSignal, query: (remote: ConnectedRemote, active: AbortSignal) => Promise<T>) => Promise<T>
      gatewayStates: Map<string, { legacyWaiters: Set<() => void> }>
    }

    let releaseB!: () => void
    let enteredB!: () => void
    const bEntered = new Promise<void>(resolve => { enteredB = resolve })
    const bGate = new Promise<void>(resolve => { releaseB = resolve })
    const toolB = state.withToolRemote('host-b', new AbortController().signal, async r => {
      enteredB()
      await bGate
      return r.target.deviceId
    })
    await bEntered

    // Queue a waiter for Host C on the legacy gateway, then cancel it before Host B finishes.
    const cancelC = new AbortController()
    const toolC = state.withToolRemote('host-c', cancelC.signal, async r => r.target.deviceId)
    await new Promise(resolve => setTimeout(resolve, 10))
    cancelC.abort()
    await expect(toolC).rejects.toMatchObject({ code: 'CANCELLED' })
    expect(state.gatewayStates.get('https://gw.example.com')?.legacyWaiters.size).toBe(0)

    // Releasing Host B keeps its warm idle socket open because no live waiter remains.
    releaseB()
    expect(await toolB).toBe('host-b')
    expect(stats().activeSocketCount).toBe(1)
    expect(stats().evictedCount).toBe(0)
  })
})

describe('desktop agent authority', () => {
  it('rejects arbitrary tools, stale accounts, unsupported backends and malformed writes before dispatch', async () => {
    let account = 'one'
    const { runtime } = await createRuntime({ currentAuthorization: () => ({ method: 'account', account }) })
    const run = vi.spyOn(runtime, 'runSessionTool').mockResolvedValue({ sessions: [] })
    const scope = runtime.status().agentScope
    expect(scope).toBeTypeOf('string')
    const call = (endpoint: string, args: unknown) => runtime.handleControl(endpoint, { scope, args }, new AbortController().signal)
    const target = { hostId: 'a', workspaceId: 'w', backend: 'harness' }
    expect((await call('agents.sessions', target)).ok).toBe(true)
    expect((await call('agents.remote_upload_file', target)).ok).toBe(false)
    expect((await call('agents.sessions', { ...target, backend: 'codex' })).ok).toBe(false)
    expect((await call('agents.create', { ...target, operationId: 'a'.repeat(16), preset: 'other' })).ok).toBe(false)
    const invalid = await call('agents.send', { ...target, message: 'private' })
    expect(invalid.ok).toBe(false)
    expect(JSON.stringify(invalid)).not.toContain('private')
    account = 'two'
    expect((await call('agents.sessions', target)).ok).toBe(false)
    expect(run).toHaveBeenCalledTimes(1)
    expect(runtime.status().mode).toBe('local')
  })
})

it('requires an exact available snapshot before promoting an agent session', async () => {
  const { runtime } = await createRuntime({ currentAuthorization: () => ({ method: 'account', account: 'one' }) })
  const args = { hostId: 'a', workspaceId: 'w', backend: 'harness', sessionId: 's' }
  const scope = runtime.status().agentScope
  const open = vi.spyOn(runtime, 'openAgentSession').mockResolvedValue(undefined)
  const read = vi.spyOn(runtime, 'runSessionTool')
  const select = () => runtime.handleControl('agents.open', { scope, args }, new AbortController().signal)
  read.mockResolvedValueOnce({ sessions: [{ ...args, hostId: 'b', status: 'idle' }] })
  expect((await select()).ok).toBe(false)
  read.mockResolvedValueOnce({ sessions: [{ ...args, status: 'unavailable' }] })
  expect((await select()).ok).toBe(false)
  expect(open).not.toHaveBeenCalled()
  read.mockResolvedValueOnce({ sessions: [{ ...args, status: 'needs_user_input' }] })
  expect((await select()).ok).toBe(true)
  expect(open).toHaveBeenCalledWith(args, expect.any(AbortSignal), expect.any(Function))
})

it('isolates manual receipts by login and rejects late replies after an account change', async () => {
  let account = 'one'
  const { runtime } = await createRuntime({ currentAuthorization: () => ({ method: 'account', account }) })
  const operationId = 'id'.repeat(16)
  const run = vi.spyOn(runtime, 'runSessionTool').mockImplementation(async (_, input) => ({
    ...input as object, status: 'accepted',
  }))
  const call = (action: string, args: unknown) => runtime.handleControl('agents.' + action,
    { scope: runtime.status().agentScope, args }, new AbortController().signal)
  const result = await call('send', { operationId, hostId: 'a', backend: 'harness', workspaceId: 'w', sessionId: 's', message: 'private' })
  expect(result).toEqual({ ok: true, value: { operationId, status: 'accepted', sessionId: 's' } })
  await call('receipt', { operationId })
  account = 'two'
  await call('receipt', { operationId })
  const ids = run.mock.calls.map(([, args]) => (args as { operationId: string }).operationId)
  expect(ids[0]).toBe(ids[1])
  expect(ids[0]).not.toBe(operationId)
  expect(ids[2]).not.toBe(ids[0])
  run.mockImplementationOnce(async () => { account = 'three'; return { sessions: [] } })
  expect((await call('sessions', { hostId: 'a', backend: 'harness', workspaceId: 'w' })).ok).toBe(false)
})

it('keeps ACP read-only checks in the background and promotes only a verified session on the same peer', async () => {
  const { runtime, state } = await createRuntime({ currentAuthorization: () => ({ method: 'account', account: 'one' }) })
  const { remote, client } = makeFakeRemote('a')
  Object.assign(remote.features, { claude: true, acpSessionTools: true })
  const connect = vi.spyOn(state.connection, 'connect').mockResolvedValue(remote)
  const requests: string[] = []
  let authorized = false
  Object.assign(client, {
    onEvent: () => () => {},
    rpc: async (endpoint: string, payload: { method: string; params: unknown }) => {
      if (endpoint === 'harness.transport.describe') return {
        capabilities: ['harness.remote.v1', 'agent.acp.claude.v1', 'agent.acp.session.tools.v1'],
      }
      requests.push(payload.method)
      if (payload.method === 'dsh/workspaceList') return [{ path: '/project' }]
      if (payload.method === 'dsh/sessionStatus') {
        expect(payload.params).toEqual({ backend: 'claude', workspacePath: '/project', sessionId: 'older' })
        if (authorized) return { status: 'needs_user_input' }
      }
      throw new Error('unavailable')
    },
  })
  const args = { hostId: 'a', backend: 'claude', workspaceId: 'claude:cwd:%2Fproject', sessionId: 'claude:older' }
  const call = (action: string, input: unknown) => runtime.handleControl('agents.' + action,
    { args: input, scope: runtime.status().agentScope }, new AbortController().signal)
  expect((await call('open', args)).ok).toBe(false)
  expect(state.connected).toBeUndefined()
  authorized = true
  expect(await call('wait', { targets: [args], timeoutMs: 0 })).toMatchObject({
    ok: true, value: { sessions: [{ ...args, status: 'needs_user_input' }] },
  })
  expect(runtime.status().mode).toBe('local')
  expect(state.connected).toBeUndefined()
  expect(await call('open', args)).toMatchObject({ ok: true })
  expect(runtime.status()).toMatchObject({
    mode: 'remote', backend: 'claude', target: { deviceId: 'a' },
    workspaceSelection: { exact: true, backend: 'claude', workspaceId: args.workspaceId, sessionId: args.sessionId },
  })
  expect(connect).toHaveBeenCalledTimes(1)
  expect(requests).toEqual(Array(3).fill(['dsh/workspaceList', 'dsh/sessionStatus']).flat())
})

it('refuses to promote an ACP or Codex session when account authority changes mid-flight', async () => {
  let account = 'one'
  const { runtime, state } = await createRuntime({ currentAuthorization: () => ({ method: 'account', account }) })
  const { remote, client } = makeFakeRemote('a')
  Object.assign(remote.features, { claude: true, codex: true, acpSessionTools: true })
  vi.spyOn(state.connection, 'connect').mockResolvedValue(remote)
  Object.assign(client, {
    onEvent: () => () => {},
    rpc: async (endpoint: string, payload: { method: string }) => {
      if (endpoint === 'harness.transport.describe') return {
        capabilities: ['harness.remote.v1', 'agent.acp.claude.v1', 'agent.acp.session.tools.v1', 'agent.codex.v1'],
      }
      if (payload.method === 'dsh/workspaceList') return [{ path: '/project' }]
      if (payload.method === 'dsh/sessionStatus') {
        account = 'two'
        return { status: 'idle' }
      }
      throw new Error('unavailable')
    },
  })
  const scope = runtime.status().agentScope
  const result = await runtime.handleControl('agents.open', {
    scope,
    args: { hostId: 'a', backend: 'claude', workspaceId: 'claude:cwd:%2Fproject', sessionId: 'claude:s1' },
  }, new AbortController().signal)
  expect(result.ok).toBe(false)
  expect(runtime.status().mode).toBe('local')
  expect(runtime.status().workspaceSelection).toBeUndefined()
  expect(state.connected).toBeUndefined()

  account = 'one'
  const codexScope = runtime.status().agentScope
  const openCodex = vi.spyOn(runtime, 'openAgentCodexWorkspace').mockImplementation(async (_h, _w, _s, assertAuthority) => {
    account = 'three'
    assertAuthority?.()
  })
  const codexResult = await runtime.handleControl('agents.open', {
    scope: codexScope,
    args: { hostId: 'a', backend: 'codex', workspaceId: 'codex:w1' },
  }, new AbortController().signal)
  expect(openCodex).toHaveBeenCalledTimes(1)
  expect(codexResult.ok).toBe(false)
  expect(runtime.status().mode).toBe('local')
})

it('refuses to commit a Harness foreground switch when account authority changes during setMode', async () => {
  let account = 'one'
  const { runtime, state } = await createRuntime({ currentAuthorization: () => ({ method: 'account', account }) })
  const { remote } = makeFakeRemote('a')
  vi.spyOn(state.connection, 'connect').mockImplementation(async () => {
    account = 'two'
    return remote
  })
  const scope = runtime.status().agentScope
  const args = { hostId: 'a', backend: 'harness', workspaceId: 'w', sessionId: 's' }
  vi.spyOn(runtime, 'runSessionTool').mockResolvedValue({ sessions: [{ ...args, status: 'idle' }] })
  const result = await runtime.handleControl('agents.open', { scope, args }, new AbortController().signal)
  expect(result.ok).toBe(false)
  expect(runtime.status().mode).toBe('local')
  expect(runtime.status().workspaceSelection).toBeUndefined()
  expect(state.connected).toBeUndefined()
})

it('restores agentScope after syncIdentityIfStarted reload and supports authorizations without account label', async () => {
  let cached: { method: 'account' | 'owned_device'; account?: string } | undefined = { method: 'account', account: 'one' }
  const loadStoredPolicy = vi.fn(async () => { cached = { method: 'owned_device' } })
  const resetCachedCredentials = vi.fn(() => { cached = undefined })
  const { runtime } = await createRuntime({
    currentAuthorization: () => cached,
    loadStoredPolicy,
    resetCachedCredentials,
  })
  expect(runtime.status().agentScope).toBeTypeOf('string')
  await runtime.syncIdentityIfStarted({ reload: true })
  expect(resetCachedCredentials).toHaveBeenCalledTimes(1)
  expect(loadStoredPolicy).toHaveBeenCalledTimes(2)
  expect(runtime.status().agentScope).toBeTypeOf('string')
})

it('lists Codex sessions read-only without switching foreground and keeps Codex writes blocked', async () => {
  const { runtime, state } = await createRuntime({ currentAuthorization: () => ({ method: 'account', account: 'one' }) })
  const { remote, client } = makeFakeRemote('a')
  Object.assign(remote.features, { codex: true })
  vi.spyOn(state.connection, 'connect').mockResolvedValue(remote)
  Object.assign(client, {
    rpc: async (endpoint: string, payload: { method: string }) => {
      if (endpoint === 'harness.transport.describe') return {
        capabilities: ['harness.remote.v1', 'agent.codex.v1'],
      }
      if (payload.method === 'project/list') return {
        data: [{ id: 'p1', name: 'Project', roots: [{ path: '/proj' }], position: 0, createdAt: 1, updatedAt: 1 }],
      }
      if (payload.method === 'thread/list') return {
        data: [
          { id: 't1', name: 'Older', cwd: '/proj', createdAt: 1, updatedAt: 100, status: { type: 'idle' } },
          { id: 't2', preview: 'Newer', cwd: '/proj', createdAt: 2, updatedAt: 200, status: { type: 'active' } },
        ],
        nextCursor: null,
      }
      throw new Error(`unexpected ${payload.method}`)
    },
  })
  const scope = runtime.status().agentScope
  const args = { hostId: 'a', backend: 'codex', workspaceId: 'codex-workspace:project:p1' }
  const listed = await runtime.handleControl('agents.sessions', { scope, args }, new AbortController().signal)
  expect(listed).toMatchObject({
    ok: true,
    value: {
      hostId: 'a',
      backend: 'codex',
      workspaceId: 'codex-workspace:project:p1',
      nextOffset: null,
      sessions: [
        { sessionId: 'codex:t2', title: 'Newer', running: true, updatedAt: 200_000 },
        { sessionId: 'codex:t1', title: 'Older', running: false, updatedAt: 100_000 },
      ],
    },
  })
  expect(runtime.status().mode).toBe('local')
  expect(await runtime.handleControl('agents.create', {
    scope, args: { ...args, operationId: 'a'.repeat(16) },
  }, new AbortController().signal)).toMatchObject({ ok: true, value: { status: 'rejected' } })
  expect((await runtime.handleControl('agents.create', {
    scope, args: { ...args, operationId: 'b'.repeat(16), preset: 'default' },
  }, new AbortController().signal)).ok).toBe(false)
})
