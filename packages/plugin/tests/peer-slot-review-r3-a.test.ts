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
  let listener: (() => void) | undefined
  return {
    drop: () => listener?.(),
    target: { deviceId: 'host-1', name, platform: 'linux', publicKey: 'pk', fingerprint: 'FP', trustedAt: 1 },
    client: {
      rpc: vi.fn(async () => ({ enabled: true, models: [] })),
      close: vi.fn(async () => { listener?.() }),
      getStats: () => ({ connected: true, mode: 'Relay' }),
      onClose: (cb: () => void) => { listener = cb; return () => { listener = undefined } },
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


it.each([
  [2, [0,1]], [2, [1,0]],
  [3, [0,1,2]], [3,[2,1,0]], [3,[1,2,0]], [3,[1,0,2]],
])('%i same-slot replacements, release ordering %j', async (n, order) => {
  const { runtime, cleanup } = await setup()
  const remotes = Array.from({ length:n }, (_,i) => remote(String(i)))
  const live = remotes.map(() => true)
  const connect = vi.spyOn((runtime as any).connection,'connect')
  try {
    for (const [i, r] of remotes.entries()) {
      r.client.getStats = () => ({ connected: live[i]!, mode: 'Relay' })
      connect.mockResolvedValueOnce(r)
    }
    const borrowers = []
    for (let i = 0; i < n; ++i) {
      if (i > 0) live[i-1] = false
      const b = runtime.createModelShareTransport('host-1','host')
      borrowers.push(b)
      expect(await b.list()).toEqual({enabled:true,models:[]})
    }
    expect(connect).toHaveBeenCalledTimes(n)
    for (const i of order) {
      borrowers[i]!.release?.()
      await new Promise(resolve => setImmediate(resolve))
    }
    const counts = remotes.map(r => [r.client.close.mock.calls.length,r.client.rpc.mock.calls.length])
    expect({counts, slotCount:(runtime as any).peerSlots.size}).toEqual({counts:remotes.map(() => [1,1]),slotCount:0})
  } finally { await cleanup() }
})

it('late old onClose after relogin cannot drop the newly acquired lease', async () => {
  const { runtime, cleanup } = await setup()
  const old = remote('old')
  const replacement = remote('replacement')
  const connect = vi.spyOn((runtime as any).connection,'connect').mockResolvedValueOnce(old).mockResolvedValueOnce(replacement)
  try {
    const a = runtime.createModelShareTransport('host-1','host')
    await a.list()
    await runtime.clearClientAuthorization()
    const b = runtime.createModelShareTransport('host-1','host')
    await b.list()
    old.drop()
    const c = runtime.createModelShareTransport('host-1','host')
    await c.list()
    b.release?.()
    expect(replacement.client.close).toHaveBeenCalledTimes(0)
    c.release?.()
    await new Promise(resolve => setImmediate(resolve))
    expect([connect.mock.calls.length,old.client.close.mock.calls.length,replacement.client.close.mock.calls.length,old.client.rpc.mock.calls.length,replacement.client.rpc.mock.calls.length]).toEqual([2,1,1,1,2])
  } finally { await cleanup() }
})


it('late natural close of stale A reclaims already released B', async () => {
  const { runtime, cleanup } = await setup()
  const a = remote('A')
  const b = remote('B')
  let aConnected = true
  a.client.getStats = () => ({connected:aConnected,mode:'Relay'})
  const connect = vi.spyOn((runtime as any).connection,'connect').mockResolvedValueOnce(a).mockResolvedValueOnce(b)
  try {
    const old = runtime.createModelShareTransport('host-1','host')
    await old.list()
    aConnected = false
    const next = runtime.createModelShareTransport('host-1','host')
    await next.list()
    next.release?.()
    a.drop()
    old.release?.() // old's held lease is now cleared by the drop event
    await new Promise(resolve => setImmediate(resolve))
    expect({dial:connect.mock.calls.length, close:b.client.close.mock.calls.length, rpc:b.client.rpc.mock.calls.length, slotCount:(runtime as any).peerSlots.size}).toEqual({dial:2,close:1,rpc:1,slotCount:0})
  } finally { await cleanup() }
})


it('fresh same-host caller waits for cancelled dial and asynchronous stale close', async () => {
  const { runtime, cleanup } = await setup()
  const a = remote('old')
  const b = remote('replacement')
  const oldDial = deferred<unknown>()
  const oldDialEntered = deferred<void>()
  const oldClose = deferred<void>()
  a.client.close.mockImplementation(async () => { await oldClose.promise; a.drop() })
  const connect = vi.spyOn((runtime as any).connection,'connect')
    .mockImplementationOnce(async () => { oldDialEntered.resolve(undefined); return oldDial.promise })
    .mockResolvedValueOnce(b)
  const old = runtime.createModelShareTransport('host-1','host')
  const next = runtime.createModelShareTransport('host-1','host')
  try {
    const first = old.list().catch(code)
    await oldDialEntered.promise
    old.release?.()
    expect(await first).toBe('CANCELLED')
    const second = next.list()
    await new Promise(resolve => setImmediate(resolve))
    expect(connect).toHaveBeenCalledTimes(1)
    oldDial.resolve(a)
    await new Promise(resolve => setImmediate(resolve))
    expect(connect).toHaveBeenCalledTimes(1)
    expect(a.client.close).toHaveBeenCalledTimes(1)
    oldClose.resolve(undefined)
    expect(await second).toEqual({enabled:true,models:[]})
    next.release?.()
    await new Promise(resolve => setImmediate(resolve))
    expect([connect.mock.calls.length,a.client.rpc.mock.calls.length,b.client.rpc.mock.calls.length,a.client.close.mock.calls.length,b.client.close.mock.calls.length]).toEqual([2,0,1,1,1])
  } finally { oldClose.resolve(undefined); await cleanup() }
})

it.each([false, true])('retires an unclaimed replacement after the last waiter cancels during handoff (stale lease: %s)', async oldLease => {
  const { runtime, cleanup } = await setup()
  const a = remote('old')
  const b = remote('replacement')
  const c = remote('next')
  const stop = new AbortController()
  let aConnected = true
  let reads = 0
  a.client.getStats = () => ({ connected: aConnected, mode: 'Relay' })
  b.client.getStats = () => {
    // Abort the only waiter once the replacement has connected but before it
    // takes a lease, while the stale connection's close has not arrived yet.
    if (++reads === 2) queueMicrotask(() => queueMicrotask(() => stop.abort(new Error('cancel at handoff'))))
    return { connected: true, mode: 'Relay' }
  }
  const connect = vi.spyOn((runtime as any).connection, 'connect')
  if (oldLease) connect.mockResolvedValueOnce(a)
  connect.mockResolvedValueOnce(b).mockResolvedValueOnce(c)
  const old = runtime.createModelShareTransport('host-1', 'host')
  try {
    if (oldLease) await old.list()
    aConnected = false
    const aborted = await runtime.setMode('remote', 'host-1', stop.signal).catch((error: unknown) => error)
    expect((aborted as Error).message).toBe('cancel at handoff')
    // The cancelled waiter was the only owner, so the unclaimed replacement is
    // retired even while the stale connection still holds a lease. The stale
    // connection's later close must not keep it alive or let it be reused.
    expect(b.client.close).toHaveBeenCalledTimes(1)
    a.drop()
    old.release?.()
    await new Promise(resolve => setImmediate(resolve))
    expect(b.client.close).toHaveBeenCalledTimes(1)
    expect(b.client.rpc).not.toHaveBeenCalled()
    const later = runtime.createModelShareTransport('host-1', 'host')
    await expect(later.list()).resolves.toEqual({ enabled: true, models: [] })
    later.release?.()
    expect(connect).toHaveBeenCalledTimes(oldLease ? 3 : 2)
  } finally { await cleanup() }
})

function config(): ResolvedConfig {
  return {
    modelShare: { enabled: true },
    terminal: { enabled: false },
    httpServerAllowlist: [],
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
