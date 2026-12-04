/**
 * [model-sharing] Loopback control endpoints (`modelshare.get` / `modelshare.set`).
 *
 * The tests drive the same handler the Web UI reaches through
 * `PluginControlRuntime.register`, but keep every dependency local: a real
 * on-disk `ModelShareStoreFile`, a controlled fake `LlmLike`, and plain fake
 * Host/Client controls. No network, no timers, no environment mutation.
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ControlResult } from '../src/control-result.js'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ClientModeRuntime, HostAuthorizationControl } from '../src/client-runtime.js'
import { CONTROL_RPC_PREFIX } from '../src/control-route.js'
import { resolveConfig, type Config } from '../src/config.js'
import { PluginControlRuntime, type PluginSettingsBinding } from '../src/control-runtime.js'
import type { LlmLike, LlmModelLike } from '../src/model-share/host.js'
import {
  DEFAULT_STORE,
  ModelShareStoreFile,
  type ModelShareStore,
} from '../src/model-share/settings-store.js'

const directories: string[] = []

afterEach(async () => {
  vi.unstubAllGlobals()
  await Promise.all(directories.splice(0).map(directory => rm(directory, { recursive: true, force: true })))
})

type ModelShareBinding = {
  store: ModelShareStoreFile
  llm?: LlmLike
  resync?(): Promise<void>
}

type Handler = (endpoint: string, payload: unknown, signal: AbortSignal) => Promise<ControlResult<unknown>>

/** Expose the registered loopback handler exactly as the existing control tests do. */
function register(runtime: PluginControlRuntime): Handler {
  let handler: Handler | undefined
  let channel: string | undefined
  runtime.register({
    rpc: {
      handle: (registeredChannel, next) => {
        channel = registeredChannel
        handler = next
        return async () => undefined
      },
    },
  })
  expect(channel).toBe(CONTROL_RPC_PREFIX)
  if (handler === undefined) throw new Error('control handler was not registered')
  return handler
}

async function temporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-model-share-control-'))
  directories.push(directory)
  return directory
}

function settingsBinding(initial: Config): PluginSettingsBinding {
  let value = structuredClone(initial)
  return {
    get: () => structuredClone(value),
    replace: async section => { value = structuredClone(section) },
  }
}

function signal(): AbortSignal { return new AbortController().signal }

/** A deterministic `ctx.llm`: no network, no real provider discovery. */
function fakeLlm(
  providers: ReadonlyArray<{ id: string; name?: string }>,
  models: Record<string, LlmModelLike[]> = {},
): LlmLike {
  return {
    listProviders: () => providers,
    listModels: async provider => models[provider] ?? [],
    resolveModelInfo: async (provider, model) => ({
      provider,
      id: model,
    }),
    stream: async function* () {
      // Control endpoints never stream; the interface just needs to be complete.
    },
  }
}

/** Build a runtime whose lazy binding is a real store in a temp directory. */
async function runtime(options: {
  settings?: PluginSettingsBinding
  store?: ModelShareStoreFile
  llm?: LlmLike
  resync?: () => Promise<void>
  host?: HostAuthorizationControl
  client?: ClientModeRuntime
  omitBinding?: boolean
} = {}): Promise<{ handler: Handler; store: ModelShareStoreFile; resync: ReturnType<typeof vi.fn> }> {
  const directory = await temporaryDirectory()
  const store = options.store ?? new ModelShareStoreFile(directory)
  const resync = vi.fn(async () => undefined)
  const binding: ModelShareBinding | undefined = options.omitBinding === true
    ? undefined
    : { store, ...(options.llm === undefined ? {} : { llm: options.llm }), resync: options.resync ?? resync }
  const control = new PluginControlRuntime(
    resolveConfig(options.settings?.get() ?? {}),
    directory,
    options.settings,
    options.client,
    options.host,
    undefined,
    undefined,
    undefined,
    undefined,
    options.omitBinding === true ? undefined : () => binding,
  )
  return { handler: register(control), store, resync }
}

function storedView(result: ControlResult<unknown>): ModelShareStore {
  expect(result.ok).toBe(true)
  if (!result.ok) throw new Error(result.error.message)
  return (result.value as { store: ModelShareStore }).store
}

describe('PluginControlRuntime modelshare.get', () => {
  it('returns store, peers, localProviders, and writable', async () => {
    const settings = settingsBinding({})
    const llm = fakeLlm(
      [{ id: 'local-provider', name: 'Local Provider' }],
      { 'local-provider': [{ id: 'glm-5.3', name: 'GLM 5.3' }] },
    )
    const store = new ModelShareStoreFile(await temporaryDirectory())
    await store.update(current => ({
      ...current,
      host: { ...current.host, enabled: true, rules: [{ models: ['local-provider::glm-5.3'], devices: [] }] },
    }))
    const { handler } = await runtime({ settings, store, llm })

    const result = await handler('modelshare.get', {}, signal())

    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error(result.error.message)
    expect(result.value).toMatchObject({
      store: {
        version: 1,
        host: { enabled: true, rules: [{ models: ['local-provider::glm-5.3'], devices: [] }] },
      },
      peers: [],
      localProviders: [{ id: 'local-provider', name: 'Local Provider', models: [{ id: 'glm-5.3', name: 'GLM 5.3' }] }],
      writable: true,
    })
    expect(Object.keys(result.value as object).sort()).toEqual(
      ['borrowerDiagnostics', 'localProviders', 'peers', 'store', 'writable'],
    )
  })

  it('reports borrower diagnostics from the describe binding', async () => {
    const store = new ModelShareStoreFile(await temporaryDirectory())
    await store.update(current => ({
      ...current,
      borrower: { sources: { 'host-1': { enabled: true, models: [] } } },
    }))
    // No describe binding: the control runtime must keep the shape stable and
    // report that the borrower sync is unavailable.
    const { handler } = await runtime({ settings: settingsBinding({}), store })
    const result = await handler('modelshare.get', {}, signal())
    expect(result).toMatchObject({
      ok: true,
      value: { borrowerDiagnostics: { syncAvailable: false, sources: [] } },
    })

    const described = {
      syncAvailable: true,
      sources: [{ hostId: 'host-1', registered: true, modelCount: 3, outcome: 'registered' as const }],
    }
    const directory = await temporaryDirectory()
    const describedStore = new ModelShareStoreFile(directory)
    const control = new PluginControlRuntime(
      resolveConfig({}), directory, settingsBinding({}), undefined, undefined,
      undefined, undefined, undefined, undefined,
      () => ({ store: describedStore, describe: () => described }),
    )
    const describedHandler = register(control)
    const describedResult = await describedHandler('modelshare.get', {}, signal())
    expect(describedResult).toMatchObject({
      ok: true,
      value: { borrowerDiagnostics: described },
    })

    // A throwing describe must never break the settings page.
    const throwing = new PluginControlRuntime(
      resolveConfig({}), directory, settingsBinding({}), undefined, undefined,
      undefined, undefined, undefined, undefined,
      () => ({ store: describedStore, describe: () => { throw new Error('boom') } }),
    )
    const throwingHandler = register(throwing)
    await expect(throwingHandler('modelshare.get', {}, signal())).resolves.toMatchObject({
      ok: true,
      value: { borrowerDiagnostics: { syncAvailable: false, sources: [] } },
    })
  })

  it('reports writable=false when settings are read-only', async () => {
    const { handler } = await runtime()
    const result = await handler('modelshare.get', {}, signal())
    expect(result).toMatchObject({ ok: true, value: { writable: false } })
  })
})

describe('PluginControlRuntime modelshare.set', () => {
  it('rejects a stale settings snapshot without overwriting a newer policy', async () => {
    const { handler, store } = await runtime({ settings: settingsBinding({}) })
    const old = await store.read()
    await store.update(current => ({ ...current, host: { ...current.host, enabled: true, allowedDevices: ['peer'] } }))
    const result = await handler('modelshare.set', { store: old, expected: old }, signal())
    expect(result).toMatchObject({ ok: false, error: { details: { remoteCode: 'SETTINGS_CONFLICT' } } })
    expect((await store.read()).host.allowedDevices).toEqual(['peer'])
  })
  it('validates input, writes through the store, resyncs, and returns the updated view', async () => {
    const settings = settingsBinding({})
    const llm = fakeLlm([{ id: 'local' }], { local: [{ id: 'm1' }] })
    const { handler, store, resync } = await runtime({ settings, llm })

    // Writing the full store: normalization trims/clamps and drops invalid entries.
    const result = await handler('modelshare.set', {
      expected: await store.read(),
      store: {
        host: {
          enabled: true,
          allowedDevices: [' device-a '],
          rules: [
            { models: [' local::m1 ', ''], devices: [] },
            { models: ['not-a-route'], devices: [] },
          ],
          maxConcurrent: 99,
        },
        borrower: { sources: { 'host-1': { enabled: true, models: ['local::m1'], hostName: ' Desk ' } } },
      },
    }, signal())

    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error(result.error.message)
    expect(result.value).toMatchObject({
      store: {
        version: 1,
        host: {
          enabled: true,
          allowedDevices: ['device-a'],
          rules: [{ models: ['local::m1'], devices: [] }],
          maxConcurrent: 16,
        },
        borrower: { sources: { 'host-1': { enabled: true, models: ['local::m1'], hostName: 'Desk' } } },
      },
      peers: expect.arrayContaining([
        { deviceId: 'host-1', name: 'Desk', online: false, connected: false, known: true },
        { deviceId: 'device-a', name: 'device-a', online: false, connected: false, known: true },
      ]),
      localProviders: [{ id: 'local', models: [{ id: 'm1' }] }],
      writable: true,
    })
    expect(resync).toHaveBeenCalledOnce()
    expect(await store.read()).toEqual(storedView(result))

    // A fresh instance sees the same policy on disk (the write went through).
    const second = await handler('modelshare.set', {
      expected: storedView(result),
      store: { host: { enabled: false, allowedDevices: [], rules: [], maxConcurrent: 3 }, borrower: { sources: {} } },
    }, signal())
    expect(storedView(second).host.enabled).toBe(false)
    expect(storedView(second).host.maxConcurrent).toBe(3)
    expect(resync).toHaveBeenCalledTimes(2)
  })

  it('rejects a non-object payload with a ControlResult error and does not write', async () => {
    const { handler, store, resync } = await runtime({ settings: settingsBinding({}) })

    for (const payload of [undefined, null, 42, 'nope', []]) {
      const result = await handler('modelshare.set', payload, signal())
      expect(result).toMatchObject({
        ok: false,
        error: { details: { remoteCode: 'INVALID_MESSAGE' } },
      })
    }
    expect(resync).not.toHaveBeenCalled()
    expect(await store.read()).toEqual(normalizeStoreDefault())
  })
})

describe('model sharing without a lazy binding', () => {
  it('returns SETTINGS_UNAVAILABLE as a ControlResult error, never a thrown error', async () => {
    const { handler } = await runtime({ settings: settingsBinding({}), omitBinding: true })

    for (const endpoint of ['modelshare.get', 'modelshare.set']) {
      const result = await handler(endpoint, {}, signal())
      expect(result).toMatchObject({
        ok: false,
        error: { details: { remoteCode: 'SETTINGS_UNAVAILABLE' } },
      })
    }
  })

  it('surfaces the startup failure through the binding guard', async () => {
    const directory = await temporaryDirectory()
    const store = new ModelShareStoreFile(directory)
    const control = new PluginControlRuntime(
      resolveConfig({}), directory, settingsBinding({}), undefined, undefined,
      undefined, undefined, undefined, undefined, () => ({ store }),
    )
    control.setStartupFailure(new Error('storage locked'), { storageAvailable: false })
    const handler = register(control)

    await expect(handler('modelshare.get', {}, signal())).resolves.toMatchObject({
      ok: false,
      error: { message: 'storage locked' },
    })
  })
})

describe('model share local provider catalog', () => {
  it('filters out local providers whose id starts with remote-', async () => {
    const llm = fakeLlm(
      [
        { id: 'workbuddy-global', name: 'WorkBuddy' },
        { id: 'remote-host-a', name: 'Borrowed A' },
        { id: 'remote-', name: 'Edge case' },
        { id: 'local-remote-ish', name: 'Local but named remote' },
      ],
      {
        'workbuddy-global': [{ id: 'glm-5.3', name: 'GLM' }],
        'remote-host-a': [{ id: 'borrowed-model' }],
        'local-remote-ish': [{ id: 'local-model' }],
      },
    )
    const { handler } = await runtime({ settings: settingsBinding({}), llm })

    const { value } = await handler('modelshare.get', {}, signal()) as {
      ok: true
      value: { localProviders: Array<{ id: string; models: Array<{ id: string }> }> }
    }

    expect(value.localProviders).toEqual([
      { id: 'workbuddy-global', name: 'WorkBuddy', models: [{ id: 'glm-5.3', name: 'GLM' }] },
      { id: 'local-remote-ish', name: 'Local but named remote', models: [{ id: 'local-model' }] },
    ])
    expect(value.localProviders.some(provider => provider.id.startsWith('remote-'))).toBe(false)
  })

  it('returns an empty catalog when no llm binding is present', async () => {
    const { handler } = await runtime({ settings: settingsBinding({}) })
    expect(await handler('modelshare.get', {}, signal())).toMatchObject({
      ok: true,
      value: { localProviders: [] },
    })
  })
})

describe('model share peers', () => {
  it('includes ids referenced by the policy even when offline (allowlist, rules, borrower sources)', async () => {
    const settings = settingsBinding({})
    const store = new ModelShareStoreFile(await temporaryDirectory())
    await store.update(current => ({
      ...current,
      host: {
        ...current.host,
        enabled: true,
        allowedDevices: ['allowed-offline'],
        rules: [
          { models: ['p::*'], devices: [] },
          { models: ['p::m1'], devices: ['granted-offline'] },
        ],
      },
      borrower: {
        sources: {
          'lender-offline': { enabled: true, models: [], hostName: 'Offline Lender' },
          'cached-offline': { enabled: false, models: [] },
        },
      },
    }))
    const { handler } = await runtime({ settings, store })

    const result = await handler('modelshare.get', {}, signal())
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error(result.error.message)
    const peers = (result.value as { peers: Array<{ deviceId: string; name: string; online: boolean; connected: boolean; known: boolean }> }).peers

    expect(peers).toEqual(expect.arrayContaining([
      { deviceId: 'allowed-offline', name: 'allowed-offline', online: false, connected: false, known: true },
      { deviceId: 'granted-offline', name: 'granted-offline', online: false, connected: false, known: true },
      { deviceId: 'lender-offline', name: 'Offline Lender', online: false, connected: false, known: true },
      { deviceId: 'cached-offline', name: 'cached-offline', online: false, connected: false, known: true },
    ]))
    // Sorted by name for a stable UI roster.
    expect(peers.map(peer => peer.name)).toEqual([...peers.map(peer => peer.name)].sort((a, b) => a.localeCompare(b)))
    // A device-less rule must not introduce an unnamed pseudo-peer.
    expect(peers).toHaveLength(4)
  })

  it('merges connected Host peers and Client devices with policy ids', async () => {
    const host = {
      hostStatus: () => ({
        configured: true,
        online: true,
        reconnecting: false,
        authorized: true,
        accountRequired: false,
        connectedClients: [{ deviceId: 'connected-1', name: 'Connected One' }],
      }),
      reconnectHost: vi.fn(),
      clearHostAuthorization: vi.fn(async () => undefined),
      authorizeHostAsOwned: vi.fn(async () => undefined),
      authorizeHostWithAccount: vi.fn(async () => undefined),
      authorizeHostWithCode: vi.fn(async () => undefined),
    } satisfies HostAuthorizationControl
    const client = {
      devices: vi.fn(async () => [{
        deviceId: 'device-2',
        name: 'Online Two',
        platform: 'test',
        membershipId: 'm2',
        online: true,
      }]),
    } as unknown as ClientModeRuntime
    const store = new ModelShareStoreFile(await temporaryDirectory())
    await store.update(current => ({
      ...current,
      host: { ...current.host, allowedDevices: ['connected-1', 'offline-3'] },
    }))
    const { handler } = await runtime({ settings: settingsBinding({}), host, client, store })

    const result = await handler('modelshare.get', {}, signal())
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error(result.error.message)
    expect((result.value as { peers: unknown }).peers).toEqual(expect.arrayContaining([
      { deviceId: 'connected-1', name: 'Connected One', online: true, connected: true, known: true },
      { deviceId: 'device-2', name: 'Online Two', online: true, connected: false, known: true },
      { deviceId: 'offline-3', name: 'offline-3', online: false, connected: false, known: true },
    ]))
    expect(client.devices).toHaveBeenCalledOnce()
  })

  it('still renders policy ids when Client device discovery fails (offline / disabled)', async () => {
    const client = {
      devices: vi.fn(async () => { throw new Error('device discovery disabled') }),
    } as unknown as ClientModeRuntime
    const store = new ModelShareStoreFile(await temporaryDirectory())
    await store.update(current => ({
      ...current,
      borrower: { sources: { 'offline-lender': { enabled: true, models: [], hostName: 'Cached Name' } } },
    }))
    const { handler } = await runtime({ settings: settingsBinding({}), client, store })

    const result = await handler('modelshare.get', {}, signal())
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error(result.error.message)
    expect((result.value as { peers: unknown }).peers).toEqual([
      { deviceId: 'offline-lender', name: 'Cached Name', online: false, connected: false, known: true },
    ])
  })
})

function normalizeStoreDefault(): ModelShareStore {
  return structuredClone(DEFAULT_STORE)
}
