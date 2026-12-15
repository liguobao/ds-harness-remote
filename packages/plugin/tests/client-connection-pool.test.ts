import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'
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

function webGrant() {
  return { url: 'https://window.example.com/', browserGrant: 'a'.repeat(43), expiresAt: Date.now() + 30_000 }
}

async function openWindow(runtime: ClientModeRuntime, targetDeviceId: string) {
  const result = await runtime.handleControl('desktop.window.open', { targetDeviceId }, new AbortController().signal)
  if (!result.ok) throw new Error(result.error.message)
  expect(result.value).toMatchObject({ version: 1, targetDeviceId, leaseId: expect.any(String), url: webGrant().url })
  return { leaseId: (result.value as { leaseId: string }).leaseId }
}

describe('Desktop window handoff', () => {
  it('pins only the requested background Host and keeps confirmed windows independent of UI and stale closes', async () => {
    vi.useFakeTimers()
    const { runtime, state } = await createRuntime()
    const a = makeFakeRemote('a')
    const b = makeFakeRemote('b')
    a.remote.features.dshWeb = b.remote.features.dshWeb = true
    a.client.rpc.mockImplementation(async () => webGrant())
    b.client.rpc.mockImplementation(async () => webGrant())
    const dial = vi.spyOn(state.connection, 'connect').mockResolvedValueOnce(a.remote).mockResolvedValueOnce(b.remote)
    const signal = new AbortController().signal
    await runtime.setMode('remote', 'a')
    const before = runtime.status()
    const other = await openWindow(runtime, 'b')
    expect(dial).toHaveBeenLastCalledWith('b', expect.any(AbortSignal), { background: true })
    expect(await runtime.handleControl('desktop.window.confirm', other, signal)).toEqual({ ok: true, value: { confirmed: true } })
    const first = await openWindow(runtime, 'a')
    expect(dial).toHaveBeenCalledTimes(2)
    expect(await runtime.handleControl('desktop.window.open', { targetDeviceId: 'a' }, signal))
      .toMatchObject({ ok: false, error: { details: { remoteCode: 'WINDOW_ALREADY_OPEN' } } })
    expect(a.client.rpc).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(45_000)
    expect(a.client.rpc).toHaveBeenLastCalledWith('dsh.web.close', {}, undefined, expect.any(Object))
    const second = await openWindow(runtime, 'a')
    expect(second).not.toEqual(first)
    expect(await runtime.handleControl('desktop.window.close', first, signal)).toEqual({ ok: true, value: { closed: false } })
    expect(a.client.rpc).toHaveBeenCalledTimes(3)
    await runtime.handleControl('desktop.window.close', second, signal)
    expect(runtime.status()).toEqual(before)
    expect(a.close).not.toHaveBeenCalled()
    await runtime.setMode('local')
    expect(a.close).toHaveBeenCalledOnce()
    expect(b.close).not.toHaveBeenCalled()
    await Promise.all([1, 2].map(() => runtime.handleControl('desktop.window.close', other, signal)))
    expect(b.client.rpc).toHaveBeenCalledTimes(2)
    expect(b.close).toHaveBeenCalledOnce()
  })

  it('fails closed without returning bad grants or losing a shared UI connection', async () => {
    const { runtime, state } = await createRuntime()
    const host = makeFakeRemote('a')
    vi.spyOn(state.connection, 'connect').mockResolvedValue(host.remote)
    await runtime.setMode('remote', 'a')
    const signal = new AbortController().signal
    expect(await runtime.handleControl('desktop.window.open', { targetDeviceId: 'a', port: 3000 }, signal))
      .toMatchObject({ ok: false, error: { details: { remoteCode: 'INVALID_MESSAGE' } } })
    expect(await runtime.handleControl('desktop.window.open', { targetDeviceId: 'a' }, signal))
      .toMatchObject({ ok: false, error: { details: { remoteCode: 'FEATURE_NOT_SUPPORTED' } } })
    expect(host.client.rpc).not.toHaveBeenCalled()
    host.remote.features.dshWeb = true
    await runScenarios([
      { name: 'expired', expiresAt: Date.now() - 1 },
      { name: 'insecure', url: 'http://window.example.com/' },
      { name: 'not a root', url: 'https://window.example.com/?token=bad' },
      { name: 'malformed', browserGrant: 'invalid' },
    ].map(({ name, ...fields }) => ({ name, run: async () => {
      host.client.rpc.mockResolvedValueOnce({ ...webGrant(), ...fields })
      const result = await runtime.handleControl('desktop.window.open', { targetDeviceId: 'a' }, signal)
      expect(result).toMatchObject({ ok: false, error: { details: { remoteCode: 'INVALID_MESSAGE' } } })
      expect(JSON.stringify(result)).not.toContain(webGrant().browserGrant)
      expect(host.client.rpc).toHaveBeenLastCalledWith('dsh.web.close', {}, undefined, expect.any(Object))
    } })))
    expect(state.connected).toBe(host.remote)
    expect(host.close).not.toHaveBeenCalled()
  })

  it('discards late authorization on cancellation, transport loss and logout', async () => {
    await runScenarios(['abort', 'disconnect', 'logout'].map(name => ({ name, run: async () => {
      const { runtime, state } = await createRuntime()
      const host = makeFakeRemote('a')
      host.remote.features.dshWeb = true
      vi.spyOn(state.connection, 'connect').mockResolvedValue(host.remote)
      let resolveGrant!: (value: ReturnType<typeof webGrant>) => void
      const grant = new Promise<ReturnType<typeof webGrant>>(resolve => { resolveGrant = resolve })
      const started = new Promise<void>(resolve => {
        host.client.rpc.mockImplementationOnce(() => { resolve(); return grant })
      })
      const controller = new AbortController()
      const pending = runtime.handleControl('desktop.window.open', { targetDeviceId: 'a' }, controller.signal)
      await started
      if (name === 'abort') controller.abort()
      else if (name === 'logout') await runtime.clearClientAuthorization()
      else await host.close()
      resolveGrant(webGrant())
      expect(await pending).toMatchObject({ ok: false })
      expect(host.close).toHaveBeenCalledOnce()
      if (name === 'abort') expect(host.client.rpc).toHaveBeenLastCalledWith('dsh.web.close', {}, undefined, expect.any(Object))
      expect(runtime.status()).toMatchObject({ mode: 'local', connected: false })
    } })))
  })
})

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

  it('opens a second Host only with gateway parallelism, without replacing the first socket', async () => {
    await runScenarios([false, true].map(parallelConnections => ({ name: `parallel=${parallelConnections}`, run: async () => {
      const { runtime, stats } = setupMockGateway({ parallelConnections })
      await runtime.start()
      cleanups.push(() => runtime.close())
      await runtime.setMode('remote', 'host-a')
      const signal = new AbortController().signal
      if (parallelConnections) {
        vi.mocked(RemoteClientCore.prototype.rpc).mockResolvedValueOnce({ capabilities: ['harness.remote.v1', 'dsh.web.v1'] })
          .mockResolvedValueOnce(webGrant())
        const handle = await openWindow(runtime, 'host-b')
        expect(stats().activeSocketCount).toBe(2)
        await runtime.handleControl('desktop.window.close', handle, signal)
      } else {
        expect(await runtime.handleControl('desktop.window.open', { targetDeviceId: 'host-b' }, signal))
          .toMatchObject({ ok: false, error: { details: { remoteCode: 'PARALLEL_CONNECTIONS_UNSUPPORTED' } } })
      }
      expect(stats()).toMatchObject({ activeSocketCount: 1, evictedCount: 0 })
      expect(runtime.status()).toMatchObject({ mode: 'remote', connected: true, connectedTargetDeviceId: 'host-a' })
      await runtime.close()
    } })))
  })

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
