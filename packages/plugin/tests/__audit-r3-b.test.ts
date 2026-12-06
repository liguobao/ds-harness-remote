import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ClientModeRuntime, remoteHostFeatures } from '../src/client-runtime.js'
import type { ResolvedConfig } from '../src/config.js'
import { IdentityStore } from '../src/identity-store.js'
import type { SafeLogger } from '../src/logging.js'
import type { ClientServerApi } from '../src/server-api.js'

const dirs: string[] = []
afterEach(async () => { for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true }) })
const host = {
  deviceId: 'host-1', name: 'host-1', platform: 'linux', role: 'host',
  identityKey: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', membershipId: 'mem-1',
}
function gate<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(r => { resolve = r })
  return { promise, resolve }
}
async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-r3-b-'))
  dirs.push(directory)
  const listed = gate<typeof host[]>()
  const described = gate<typeof host>()
  const listDevices = vi.fn((_signal?: AbortSignal) => listed.promise)
  const deviceFor = vi.fn((_id: string) => described.promise)
  const presenceFor = vi.fn(async (_id: string) => ({ online: false }))
  const server = { bindIdentity: vi.fn(), listDevices, deviceFor, presenceFor } as unknown as ClientServerApi
  const runtime = new ClientModeRuntime(config(), new IdentityStore({ directory }), server, gatewayWithCarrier(), logger())
  await runtime.start()
  return { runtime, listDevices, deviceFor, presenceFor, listed, described }
}
describe('review r3 public UI progress', () => {
  it('gives a late foreground join status and phase changes without a second dial', async () => {
    const f = await fixture()
    const model = f.runtime.createModelShareTransport(host.deviceId, host.name)
    const background = model.list().catch(e => e)
    try {
      expect(f.listDevices).toHaveBeenCalledTimes(1)
      expect(f.runtime.status().connectionProgress).toBeUndefined()
      const foreground = f.runtime.setMode('remote', host.deviceId).catch(e => e)
      const checking = f.runtime.status().connectionProgress
      f.listed.resolve([host])
      await vi.waitFor(() => expect(f.deviceFor).toHaveBeenCalledTimes(1))
      const authorizing = f.runtime.status().connectionProgress
      f.described.resolve(host)
      const [bgError, uiError] = await Promise.all([background, foreground])
      expect(f.listDevices).toHaveBeenCalledTimes(1)
      expect(bgError.code).toBe('HOST_OFFLINE')
      expect(uiError.code).toBe('HOST_OFFLINE')
      console.info({ checking, authorizing, dials: f.listDevices.mock.calls.length })
      expect([checking, authorizing]).toEqual([
        { targetDeviceId: host.deviceId, phase: 'checking-host' },
        { targetDeviceId: host.deviceId, phase: 'authorizing-peer' },
      ])
    } finally {
      f.listed.resolve([])
      f.described.resolve(host)
      model.release?.()
      await f.runtime.close()
    }
  })
  it('keeps a background dial alive after the UI waiter aborts', async () => {
    const f = await fixture()
    const model = f.runtime.createModelShareTransport(host.deviceId, host.name)
    const c = new AbortController()
    const background = model.list().catch(e => e)
    try {
      const foreground = f.runtime.setMode('remote', host.deviceId, c.signal).catch(e => e)
      c.abort(new Error('UI only'))
      expect((await foreground).message).toBe('UI only')
      expect(f.runtime.status().connectionProgress).toBeUndefined()
      expect(f.listDevices.mock.calls[0]?.[0]?.aborted).toBe(false)
      f.listed.resolve([host])
      f.described.resolve(host)
      expect((await background).code).toBe('HOST_OFFLINE')
      expect(f.presenceFor).toHaveBeenCalledWith(host.deviceId, expect.any(AbortSignal))
      expect(f.listDevices).toHaveBeenCalledTimes(1)
    } finally {
      f.listed.resolve([])
      f.described.resolve(host)
      model.release?.()
      await f.runtime.close()
    }
  })
  it('does not close the newly established shared dial when the first waiter cancels at handoff', async () => {
    const f = await fixture()
    const c = new AbortController()
    let reads = 0
    let alive = true
    const close = vi.fn(async () => { alive = false })
    const replacementClose = vi.fn(async () => {})
    const remote = {
      client: {
        rpc: vi.fn(async () => ({ enabled: true, models: [] })),
        getStats: () => {
          if (++reads === 2) queueMicrotask(() => queueMicrotask(() => c.abort(new Error('UI only at handoff'))))
          return { connected: alive, mode: 'Relay' }
        },
        close, onClose: () => () => undefined, onEvent: () => () => undefined,
      },
      target: { ...host, publicKey: host.identityKey, fingerprint: 'FP', trustedAt: 1 },
      transport: {},
      features: { ...remoteHostFeatures(), remoteGateway: true, modelShare: true },
    }
    const connect = vi.spyOn((f.runtime as unknown as { connection: { connect(...args: unknown[]): Promise<unknown> } }).connection, 'connect')
      .mockResolvedValueOnce(remote)
      .mockResolvedValueOnce({ ...remote, client: { ...remote.client, close: replacementClose, getStats: () => ({ connected: true, mode: 'Relay' }) } })
    const model = f.runtime.createModelShareTransport(host.deviceId, host.name)
    try {
      const foreground = f.runtime.setMode('remote', host.deviceId, c.signal).catch(e => e)
      const background = model.list()
      await expect(background).resolves.toEqual({ enabled: true, models: [] })
      expect((await foreground).message).toBe('UI only at handoff')
      console.info({ dials: connect.mock.calls.length, firstCloses: close.mock.calls.length })
      expect(connect).toHaveBeenCalledTimes(1)
      expect(close).not.toHaveBeenCalled()
    } finally {
      model.release?.()
      await f.runtime.close()
    }
  })
  it('does not let a superseded UI waiter clear the replacement UI progress on the same active dial', async () => {
    const f = await fixture()
    const model = f.runtime.createModelShareTransport(host.deviceId, host.name)
    const first = f.runtime.setMode('remote', host.deviceId).catch(e => e)
    const background = model.list().catch(e => e)
    try {
      expect(f.runtime.status().connectionProgress).toEqual({ targetDeviceId: host.deviceId, phase: 'checking-host' })
      const newer = f.runtime.setMode('remote', host.deviceId).catch(e => e)
      expect((await first).code).toBe('CANCELLED')
      const checking = f.runtime.status().connectionProgress
      f.listed.resolve([host])
      await vi.waitFor(() => expect(f.deviceFor).toHaveBeenCalledTimes(1))
      const authorizing = f.runtime.status().connectionProgress
      f.described.resolve(host)
      const [bgError, newError] = await Promise.all([background, newer])
      expect(bgError.code).toBe('HOST_OFFLINE')
      expect(newError.code).toBe('HOST_OFFLINE')
      expect(f.listDevices).toHaveBeenCalledTimes(1)
      console.info({ checking, authorizing, dials: f.listDevices.mock.calls.length })
      expect([checking, authorizing]).toEqual([
        { targetDeviceId: host.deviceId, phase: 'checking-host' },
        { targetDeviceId: host.deviceId, phase: 'authorizing-peer' },
      ])
    } finally {
      f.listed.resolve([])
      f.described.resolve(host)
      model.release?.()
      await f.runtime.close()
    }
  })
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
    serverUrl: 'https://dsh.r2049.cn',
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

function gateway(): { invoke(request: unknown): Promise<unknown> } {
  return { invoke: vi.fn(async () => undefined) }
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
