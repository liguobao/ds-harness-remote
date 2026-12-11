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
import { resolveConfig, entryConfigSchema, type Config } from '../src/config.js'
import { PluginControlRuntime, type PluginSettingsBinding } from '../src/control-runtime.js'
import { runCli } from '../src/cli.js'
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
  onHostControlChanged?(enabled: boolean): void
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
  onHostControlChanged?: (enabled: boolean) => void
  omitBinding?: boolean
} = {}): Promise<{ handler: Handler; store: ModelShareStoreFile; resync: ReturnType<typeof vi.fn> }> {
  const directory = await temporaryDirectory()
  const store = options.store ?? new ModelShareStoreFile(directory)
  const resync = vi.fn(async () => undefined)
  const binding: ModelShareBinding | undefined = options.omitBinding === true
    ? undefined
    : {
        store,
        ...(options.llm === undefined ? {} : { llm: options.llm }),
        resync: options.resync ?? resync,
        ...(options.onHostControlChanged === undefined ? {} : { onHostControlChanged: options.onHostControlChanged }),
      }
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
      host: { ...current.host, models: ['local-provider::glm-5.3'] },
    }))
    const { handler } = await runtime({ settings, store, llm })

    const result = await handler('modelshare.get', {}, signal())

    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error(result.error.message)
    expect(result.value).toMatchObject({
      store: {
        version: 1,
        host: { models: ['local-provider::glm-5.3'] },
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
      borrower: { sources: { 'host-1': { enabled: true } } },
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
      sources: [{
        hostId: 'host-1',
        registered: true,
        modelCount: 2,
        models: [{ id: 'p::m1', name: 'Shared model' }, { id: 'p::m2', name: 'Custom label' }],
        outcome: 'registered' as const,
      }],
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
    await store.update(current => ({ ...current, host: { ...current.host, models: ['local::m1'], maxConcurrent: 3 } }))
    const result = await handler('modelshare.set', { store: old, expected: old }, signal())
    expect(result).toMatchObject({ ok: false, error: { details: { remoteCode: 'SETTINGS_CONFLICT' } } })
    expect((await store.read()).host.maxConcurrent).toBe(3)
  })
  it('validates input, writes through the store, resyncs, and returns the updated view', async () => {
    const settings = settingsBinding({})
    const llm = fakeLlm([{ id: 'local' }], { local: [{ id: 'm1' }] })
    const { handler, store, resync } = await runtime({ settings, llm })

    // Writing the full store: normalization clamps and drops invalid entries.
    const result = await handler('modelshare.set', {
      expected: await store.read(),
      store: {
        host: {
          models: [' local::m1 ', '', 'not-a-route'],
          modelNames: { 'local::m1': '  Renamed  ', 'local::other': 'Dropped', '': 'Blank' },
          maxConcurrent: 99,
        },
        borrower: { sources: { 'host-1': { enabled: true, hostName: ' Desk ' } } },
      },
    }, signal())

    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error(result.error.message)
    expect(result.value).toMatchObject({
      store: {
        version: 1,
        host: {
          models: ['local::m1'],
          // Renames for unshared or blank routes are dropped on the way in.
          modelNames: { 'local::m1': 'Renamed' },
          maxConcurrent: 32,
        },
        borrower: { sources: { 'host-1': { enabled: true, hostName: 'Desk' } } },
      },
      peers: expect.arrayContaining([
        { deviceId: 'host-1', name: 'Desk', online: false, connected: false, known: true },
      ]),
      localProviders: [{ id: 'local', models: [{ id: 'm1' }] }],
      writable: true,
    })
    expect(resync).toHaveBeenCalledOnce()
    expect(await store.read()).toEqual(storedView(result))

    // A fresh instance sees the same policy on disk (the write went through).
    const second = await handler('modelshare.set', {
      expected: storedView(result),
      store: { host: { models: [], maxConcurrent: 3 }, borrower: { sources: {} } },
    }, signal())
    expect(storedView(second).host.models).toEqual([])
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
  it('includes borrowing sources even while offline, and invents no peers for shared models', async () => {
    const settings = settingsBinding({})
    const store = new ModelShareStoreFile(await temporaryDirectory())
    await store.update(current => ({
      ...current,
      host: {
        ...current.host,
        enabled: true,
        // Shared models carry no device scope any more, so they must not add a
        // pseudo-peer to the roster.
        rules: [
          { models: ['p::*'] },
          { models: ['p::m1'] },
        ],
      },
      borrower: {
        sources: {
          'lender-offline': { enabled: true, hostName: 'Offline Lender' },
          'cached-offline': { enabled: false },
        },
      },
    }))
    const { handler } = await runtime({ settings, store })

    const result = await handler('modelshare.get', {}, signal())
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error(result.error.message)
    const peers = (result.value as { peers: Array<{ deviceId: string; name: string; online: boolean; connected: boolean; known: boolean }> }).peers

    expect(peers).toEqual(expect.arrayContaining([
      { deviceId: 'lender-offline', name: 'Offline Lender', online: false, connected: false, known: true },
      { deviceId: 'cached-offline', name: 'cached-offline', online: false, connected: false, known: true },
    ]))
    // Sorted by name for a stable UI roster.
    expect(peers.map(peer => peer.name)).toEqual([...peers.map(peer => peer.name)].sort((a, b) => a.localeCompare(b)))
    // Only the two borrowing sources: a shared model introduces no peer.
    expect(peers).toHaveLength(2)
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
      borrower: { sources: { 'offline-3': { enabled: true } } },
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

  it('replaces a cached device name with the live one instead of keeping both', async () => {
    // The reported bug: after a device was renamed, the row kept the old name
    // and the renamed device showed up as a second, offline entry. A live
    // source has to overwrite the cached label for the same device id.
    const host = {
      hostStatus: () => ({
        deviceId: 'local',
        configured: true,
        online: true,
        reconnecting: false,
        authorized: true,
        accountRequired: false,
        connectedClients: [{ deviceId: 'renamed-1', name: 'New Name' }],
      }),
      reconnectHost: vi.fn(),
      clearHostAuthorization: vi.fn(async () => undefined),
      authorizeHostAsOwned: vi.fn(async () => undefined),
      authorizeHostWithAccount: vi.fn(async () => undefined),
      authorizeHostWithCode: vi.fn(async () => undefined),
    } satisfies HostAuthorizationControl
    const client = {
      // The directory agrees with the connection here; the cached policy below
      // still says "Old Name".
      devices: vi.fn(async () => [{
        deviceId: 'renamed-1',
        name: 'New Name',
        platform: 'test',
        membershipId: 'm1',
        online: true,
      }]),
    } as unknown as ClientModeRuntime
    const store = new ModelShareStoreFile(await temporaryDirectory())
    await store.update(current => ({
      ...current,
      borrower: { sources: { 'renamed-1': { enabled: true, hostName: 'Old Name' } } },
    }))
    const { handler } = await runtime({ settings: settingsBinding({}), host, client, store })

    const result = await handler('modelshare.get', {}, signal())
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error(result.error.message)
    const peers = (result.value as { peers: Array<{ deviceId: string; name: string; online: boolean; connected: boolean }> }).peers
    // One row for the device, under its current name, still online.
    expect(peers).toEqual([{ deviceId: 'renamed-1', name: 'New Name', online: true, connected: true, known: true }])
    expect(peers.some(peer => peer.name === 'Old Name')).toBe(false)
  })

  it('still renders policy ids when Client device discovery fails (offline / disabled)', async () => {
    const client = {
      devices: vi.fn(async () => { throw new Error('device discovery disabled') }),
    } as unknown as ClientModeRuntime
    const store = new ModelShareStoreFile(await temporaryDirectory())
    await store.update(current => ({
      ...current,
      borrower: { sources: { 'offline-lender': { enabled: true, hostName: 'Cached Name' } } },
    }))
    const { handler } = await runtime({ settings: settingsBinding({}), client, store })

    const result = await handler('modelshare.get', {}, signal())
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error(result.error.message)
    expect((result.value as { peers: unknown }).peers).toEqual([
      { deviceId: 'offline-lender', name: 'Cached Name', online: false, connected: false, known: true },
    ])
  })

  it('preserves modelShare config when saving unrelated settings and validates CLI borrow boolean', async () => {
    const storeDir = await temporaryDirectory()
    const current: Config = { enabled: true, modelShare: { enabled: false } }
    const settings = {
      get: () => current,
      replace: vi.fn(async (next: Config) => {
        Object.assign(current, next)
      }),
    } satisfies PluginSettingsBinding
    const { handler } = await runtime({ settings, store: new ModelShareStoreFile(storeDir) })
    const res = await handler('settings.appearance.set', { sidebarEntry: 'compact' }, signal())
    expect(res.ok).toBe(true)
    expect(settings.replace).toHaveBeenCalledTimes(1)
    expect((settings.replace.mock.calls[0]?.[0] as Config).modelShare).toEqual({ enabled: false })
    expect(entryConfigSchema.dict).toHaveProperty('modelShare')

    const dshHome = await temporaryDirectory()
    const stdout: string[] = []
    const stderr: string[] = []
    const code = await runCli(['model-share', 'borrow', 'host-1', 'maybe'], {
      env: { ...process.env, DSH_HOME: dshHome },
      stdout: { write: (s: string) => { stdout.push(s); return true } } as never,
      stderr: { write: (s: string) => { stderr.push(s); return true } } as never,
    })
    expect(code).not.toBe(0)
  })

  it('revokes model-share lending and persists hostControl disabled even if server revoke fails during host.authorization.set(false)', async () => {
    const storeDir = await temporaryDirectory()
    const current: Config = { enabled: true, hostControl: { enabled: true }, modelShare: { enabled: true } }
    const settings = {
      get: () => current,
      replace: vi.fn(async (next: Config) => { Object.assign(current, next) }),
    } satisfies PluginSettingsBinding
    const onHostControlChanged = vi.fn()
    const client = {
      setHostAuthorization: vi.fn(async () => { throw new Error('server unreachable') }),
      setHostControlEnabled: vi.fn(),
    } as unknown as ClientModeRuntime
    const { handler } = await runtime({
      settings,
      client,
      store: new ModelShareStoreFile(storeDir),
      onHostControlChanged,
    })

    const res = await handler('host.authorization.set', { enabled: false }, signal())
    expect(res.ok).toBe(false)
    expect(onHostControlChanged).toHaveBeenCalledWith(false)
    expect(current.hostControl?.enabled).toBe(false)
  })
})

function normalizeStoreDefault(): ModelShareStore {
  return structuredClone(DEFAULT_STORE)
}

it('reads connection snapshots only for enabled borrowing sources without resync or discovery', async () => {
  const modelShareConnection = vi.fn(async (_hostId: string, _includeDetails: boolean) => ({ connected: true, transport: 'Relay' }))
  const devices = vi.fn()
  const { handler, store, resync } = await runtime({ client: { modelShareConnection, devices } as unknown as ClientModeRuntime })
  await store.update(current => ({ ...current, borrower: { sources: {
    enabled: { enabled: true }, second: { enabled: true }, disabled: { enabled: false },
  } } }))
  const result = await handler('modelshare.connections', { hostId: 'enabled' }, signal())
  expect(result).toEqual({ ok: true, value: {
    enabled: { connected: true, transport: 'Relay' }, second: { connected: true, transport: 'Relay' },
  } })
  expect(modelShareConnection.mock.calls).toEqual([['enabled', true], ['second', false]])
  expect(devices).not.toHaveBeenCalled()
  expect(resync).not.toHaveBeenCalled()
})
