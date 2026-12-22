import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { ClientModeRuntime, remoteHostFeatures } from '../src/client-runtime.js'
import { IdentityStore } from '../src/identity-store.js'
import type { ResolvedConfig } from '../src/config.js'
import type { SafeLogger } from '../src/logging.js'

function deferred<T>() {
  let resolve!: (value: T) => void
  return { promise: new Promise<T>(next => { resolve = next }), resolve: (value: T) => resolve(value) }
}

function remote(name: string) {
  return {
    target: { deviceId: 'host-1', name, platform: 'linux', publicKey: 'pk', fingerprint: 'FP', trustedAt: 1 },
    client: {
      rpc: vi.fn(async () => ({ enabled: true, models: [] })),
      close: vi.fn(async () => undefined),
      getStats: () => ({ connected: true, mode: 'Relay' }),
      onClose: () => () => undefined,
      onEvent: () => () => undefined,
    },
    transport: {} as never,
    features: { ...remoteHostFeatures(), modelShare: true },
  }
}

async function setup(server: Record<string, unknown> = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'peer-slot-'))
  const runtime = new ClientModeRuntime(config(), new IdentityStore({ directory: dir }), {
    bindIdentity: vi.fn(), revokeCurrentDevice: vi.fn(async () => undefined), ...server,
  } as never, gatewayWithCarrier(), logger())
  await runtime.start()
  return { runtime, cleanup: async () => { await runtime.close(); await rm(dir, { force: true, recursive: true }) } }
}

function code(error: unknown) { return (error as { code?: string } | undefined)?.code }

it('a foreground idle-host connect reports checking-host while the peer directory loads', async () => {
  const entered = deferred<void>()
  const load = deferred<unknown[]>()
  const { runtime, cleanup } = await setup({ listDevices: async () => { entered.resolve(undefined); return load.promise } })
  try {
    const request = runtime.setMode('remote', 'host-1').catch(code)
    await entered.promise
    expect(runtime.status().connectionProgress).toMatchObject({ targetDeviceId: 'host-1', phase: 'checking-host' })
    load.resolve([])
    expect(await request).toBe('MEMBERSHIP_REQUIRED')
  } finally { await cleanup() }
})

it('a new caller does not inherit cancellation from a cancelled dial that is still cleaning up', async () => {  const { runtime, cleanup } = await setup()
  const old = remote('old')
  const replacement = remote('replacement')
  const first = deferred<unknown>()
  const entered = deferred<void>()
  const connect = vi.spyOn((runtime as any).connection, 'connect')
    .mockImplementationOnce(async () => { entered.resolve(undefined); return first.promise })
    .mockResolvedValue(replacement)
  try {
    const signal = new AbortController()
    const previous = runtime.setMode('remote', 'host-1', signal.signal).catch(code)
    await entered.promise
    signal.abort(Object.assign(new Error('old caller cancelled'), { code: 'CANCELLED' }))
    expect(await previous).toBe('CANCELLED')

    const next = runtime.createModelShareTransport('host-1', 'host')
    const whileOldCleansUp = next.list().catch(code)
    first.resolve(old)
    expect(await whileOldCleansUp).toEqual({ enabled: true, models: [] })
    expect(await next.list()).toEqual({ enabled: true, models: [] })
    // One replacement dial, no competing physical connection, and the stale
    // remote is closed exactly once.
    expect(connect).toHaveBeenCalledTimes(2)
    expect(old.client.close).toHaveBeenCalledTimes(1)
  } finally { await cleanup() }
})

it('a pre-logout dial settling after a replacement does not remove the replacement slot', async () => {
  const { runtime, cleanup } = await setup()
  const old = remote('old')
  const replacement = remote('replacement')
  const third = remote('third')
  const first = deferred<unknown>()
  const entered = deferred<void>()
  const connect = vi.spyOn((runtime as any).connection, 'connect')
    .mockImplementationOnce(async () => { entered.resolve(undefined); return first.promise })
    .mockResolvedValueOnce(replacement)
    .mockResolvedValue(third)
  try {
    const previous = runtime.createModelShareTransport('host-1', 'host').list().catch(code)
    await entered.promise
    await runtime.clearClientAuthorization()
    expect(await previous).toBe('CANCELLED')

    const borrow = runtime.createModelShareTransport('host-1', 'host')
    expect(await borrow.list()).toEqual({ enabled: true, models: [] })
    expect(connect).toHaveBeenCalledTimes(2)

    first.resolve(old)
    await new Promise(resolve => setImmediate(resolve))

    const afterOldSettles = runtime.createModelShareTransport('host-1', 'host')
    expect(await afterOldSettles.list()).toEqual({ enabled: true, models: [] })
    expect(connect).toHaveBeenCalledTimes(2)
    expect(replacement.client.close).not.toHaveBeenCalled()
    expect(replacement.client.rpc).toHaveBeenCalledTimes(2)
    expect(third.client.rpc).not.toHaveBeenCalled()
  } finally { await cleanup() }
})

it('a cancelled authorization-directory wait does not contaminate a later same-host caller', async () => {
  const pending = deferred<unknown[]>()
  const entered = deferred<void>()
  const listDevices = vi.fn()
    .mockImplementationOnce(async () => { entered.resolve(undefined); return pending.promise })
    .mockResolvedValue([])
  const { runtime, cleanup } = await setup({ listDevices })
  try {
    const signal = new AbortController()
    const previous = runtime.setMode('remote', 'host-1', signal.signal).catch(code)
    await entered.promise
    signal.abort(Object.assign(new Error('test caller cancelled'), { code: 'CANCELLED' }))
    expect(await previous).toBe('CANCELLED')

    const next = runtime.setMode('remote', 'host-1').catch(code)
    pending.resolve([])
    expect(await next).toBe('MEMBERSHIP_REQUIRED')
    expect(await runtime.setMode('remote', 'host-1').catch(code)).toBe('MEMBERSHIP_REQUIRED')
    expect(listDevices.mock.calls.length).toBeGreaterThanOrEqual(3)
  } finally { await cleanup() }
})

it('a borrow lease released while a replacement dial is in flight still reaches zero', async () => {
  const { runtime, cleanup } = await setup()
  let firstAlive = true
  const first = remote('first')
  first.client.getStats = () => ({ connected: firstAlive, mode: 'Relay' })
  const second = remote('second')
  const replacement = deferred<unknown>()
  const dialing = deferred<void>()
  const connect = vi.spyOn((runtime as any).connection, 'connect')
    .mockResolvedValueOnce(first)
    .mockImplementationOnce(async () => { dialing.resolve(undefined); return replacement.promise })
  try {
    const borrower = runtime.createModelShareTransport('host-1', 'host')
    expect(await borrower.list()).toEqual({ enabled: true, models: [] })
    expect(connect).toHaveBeenCalledTimes(1)

    // The first connection dies. A second borrower clears slot.remote and kicks
    // off a replacement dial that is still in flight when the original lease ends.
    firstAlive = false
    const waiting = runtime.createModelShareTransport('host-1', 'host')
    const secondList = waiting.list()
    await dialing.promise
    borrower.release?.()
    replacement.resolve(second)
    expect(await secondList).toEqual({ enabled: true, models: [] })

    waiting.release?.()
    await new Promise(resolve => setImmediate(resolve))
    // The dead connection's lease was decremented, so releasing the new borrower
    // drops the replacement connection's last lease instead of leaking it.
    expect(connect).toHaveBeenCalledTimes(2)
    expect(second.client.close).toHaveBeenCalledTimes(1)
  } finally { await cleanup() }
})

it('a same-slot replacement keeps leases owned by their connection instance', async () => {
  const { runtime, cleanup } = await setup()
  let firstAlive = true
  const first = remote('first')
  first.client.getStats = () => ({ connected: firstAlive, mode: 'Relay' })
  const second = remote('second')
  const connect = vi.spyOn((runtime as any).connection, 'connect')
    .mockResolvedValueOnce(first)
    .mockResolvedValueOnce(second)
  try {
    const borrower = runtime.createModelShareTransport('host-1', 'host')
    expect(await borrower.list()).toEqual({ enabled: true, models: [] })

    // The dead remote is cleared and the replacement reuses the same slot.
    firstAlive = false
    const replacement = runtime.createModelShareTransport('host-1', 'host')
    expect(await replacement.list()).toEqual({ enabled: true, models: [] })
    expect(connect).toHaveBeenCalledTimes(2)

    // The old connection's lease must be released against its own instance,
    // not skipped because the slot now points at the replacement.
    borrower.release?.()
    replacement.release?.()
    await new Promise(resolve => setImmediate(resolve))
    expect(second.client.close).toHaveBeenCalledTimes(1)
    expect((runtime as any).peerSlots.size).toBe(0)
  } finally { await cleanup() }
})

it('a caller can cancel while a superseded dial is still settling', async () => {
  const { runtime, cleanup } = await setup()
  const old = remote('old')
  const first = deferred<unknown>()
  const entered = deferred<void>()
  const connect = vi.spyOn((runtime as any).connection, 'connect')
    .mockImplementationOnce(async () => { entered.resolve(undefined); return first.promise })
    .mockResolvedValue(old)
  try {
    const signal = new AbortController()
    const previous = runtime.setMode('remote', 'host-1', signal.signal).catch(code)
    await entered.promise
    signal.abort(Object.assign(new Error('old caller cancelled'), { code: 'CANCELLED' }))
    expect(await previous).toBe('CANCELLED')

    // The cancelled dial still owns the slot until connect settles. A new
    // caller must be able to give up instead of waiting on that cleanup.
    const borrower = runtime.createModelShareTransport('host-1', 'host')
    const list = borrower.list().catch(code)
    borrower.release?.()
    const outcome = await Promise.race([
      list,
      new Promise(resolve => setTimeout(() => resolve('still-waiting'), 250)),
    ])
    expect(outcome).toBe('CANCELLED')
    expect(connect).toHaveBeenCalledTimes(1)

    first.resolve(old)
  } finally { await cleanup() }
})

function config(): ResolvedConfig {
  return {
    modelShare: { enabled: true },
    terminal: { enabled: false },
    httpServerAllowlist: [],
    remoteRpcAllowlist: [],
    sidebar: { entry: 'standard' },
    loopback: { ports: [] },
    enabled: true,
    role: 'both',
    serverUrl: 'https://example.invalid',
    deviceName: 'Local Harness',
    forceRelay: false,
    rotatePinnedPeerKey: false,
    logLevel: 'error',
    reconnect: { enabled: true, initialDelayMs: 100, maxDelayMs: 1_000, jitter: 0 },
    codex: { enabled: false, binary: 'codex' },
    cursor: { enabled: false, binary: 'agent' },
  }
}

function logger(): SafeLogger {
  return { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } as unknown as SafeLogger
}
function gatewayWithCarrier() {
  const open = vi.fn(async () => (async function* () {})())
  return {
    invoke: vi.fn(async () => undefined),
    stream: vi.fn(async () => (async function* () {})()),
    dispatchRpc: vi.fn(async () => ({ ok: true as const })),
    openWireStream: open,
    wireStream: {
      open,
      failure: () => ({ code: 'internal', message: 'failed', details: {} }),
    },
  }
}

it('closing the session closes a replaced connection that still holds a lease', async () => {
  // A slot can be re-pointed at a replacement while an older connection is
  // still draining a borrowed stream and keeps its lease. Closing the session
  // must close both: clearing the lease map first and only closing `slot.remote`
  // would drop the older connection and leak its transport.
  const { runtime, cleanup } = await setup()
  try {
    const older = remote('older')
    const newer = remote('newer')
    const slot = { targetDeviceId: 'host-1', remote: newer, dial: undefined }
    ;(runtime as any).peerSlots.set('host-1', slot)
    // The older connection is no longer `slot.remote` but still leased.
    ;(runtime as any).remoteLeases.set(older, { ui: false, tools: 0, borrow: 1 })
    ;(runtime as any).remoteLeases.set(newer, { ui: true, tools: 0, borrow: 0 })

    await (runtime as any).closeAllPooledConnections()

    expect(older.client.close).toHaveBeenCalledTimes(1)
    expect(newer.client.close).toHaveBeenCalledTimes(1)
    expect((runtime as any).peerSlots.size).toBe(0)
  } finally { await cleanup() }
})

it('borrow connection diagnostics read the matching live lease without dialing or changing foreground authority', async () => {
  const { runtime, cleanup } = await setup()
  const peer = remote('borrowed host')
  let alive = true
  peer.client.getStats = () => ({ connected: alive, mode: 'P2P' })
  const details = vi.fn(async () => ({ connectionId: 'borrow-connection', controlChannelState: 'open' }))
  peer.transport = { connectionDetails: details } as never
  const connect = vi.spyOn((runtime as any).connection, 'connect').mockResolvedValue(peer)
  try {
    expect(await runtime.modelShareConnection('host-1', true)).toEqual({ connected: false, transport: 'Disconnected' })
    expect(connect).not.toHaveBeenCalled()
    const borrow = runtime.createModelShareTransport('host-1', 'host')
    await borrow.list()
    expect(await runtime.modelShareConnection('host-1')).toEqual({ connected: true, transport: 'P2P' })
    expect(details).not.toHaveBeenCalled()
    expect(await runtime.modelShareConnection('host-1', true)).toMatchObject({
      connected: true, transport: 'P2P', network: { connectionId: 'borrow-connection', remote: { deviceId: 'host-1' } },
    })
    expect(await runtime.modelShareConnection('other-host', true)).toEqual({ connected: false, transport: 'Disconnected' })
    expect(runtime.status().mode).toBe('local')
    expect(peer.client.rpc).toHaveBeenCalledTimes(1)
    expect(connect).toHaveBeenCalledTimes(1)
    alive = false
    expect(await runtime.modelShareConnection('host-1', true)).toEqual({ connected: false, transport: 'Disconnected' })
    expect(details).toHaveBeenCalledTimes(1)
    borrow.release?.()
  } finally { await cleanup() }
})

it('late borrow connection details are discarded after the borrower releases its lease', async () => {
  const { runtime, cleanup } = await setup()
  const peer = remote('borrowed host')
  const pending = deferred<unknown>()
  const details = vi.fn(() => pending.promise)
  peer.transport = { connectionDetails: details } as never
  const connect = vi.spyOn((runtime as any).connection, 'connect').mockResolvedValue(peer)
  try {
    const borrow = runtime.createModelShareTransport('host-1', 'host')
    await borrow.list()
    // The foreground may retain the carrier after borrowing is disabled.
    peer.features.remoteGateway = true
    await runtime.setMode('remote', 'host-1')
    const result = runtime.modelShareConnection('host-1', true)
    expect(details).toHaveBeenCalledTimes(1)
    borrow.release?.()
    pending.resolve({ connectionId: 'old-borrow-connection' })
    expect(await result).toEqual({ connected: false, transport: 'Disconnected' })
    expect(await runtime.modelShareConnection('host-1')).toEqual({ connected: false, transport: 'Disconnected' })
    expect(peer.client.close).not.toHaveBeenCalled()
    expect(connect).toHaveBeenCalledTimes(1)
  } finally { await cleanup() }
})

it('borrow diagnostics report an in-flight dial without starting another connection', async () => {
  const { runtime, cleanup } = await setup()
  const entered = deferred<void>()
  const dial = deferred<unknown>()
  const connect = vi.spyOn((runtime as any).connection, 'connect').mockImplementation(async () => { entered.resolve(undefined); return dial.promise })
  try {
    const transport = runtime.createModelShareTransport('host-1', 'host')
    const listing = transport.list()
    await entered.promise
    expect(await runtime.modelShareConnection('host-1')).toMatchObject({ connected: false, connecting: true })
    expect(connect).toHaveBeenCalledTimes(1)
    dial.resolve(remote('host'))
    await listing
    expect(await runtime.modelShareConnection('host-1')).toEqual({ connected: true, transport: 'Relay' })
    transport.release?.()
  } finally { await cleanup() }
})
