import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ControlResult } from '../src/control-result.js'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ClientModeRuntime, type HostAuthorizationControl, type HostConnectionHandle } from '../src/client-runtime.js'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import { resolveConfig, type Config } from '../src/config.js'
import { CONTROL_RPC_PREFIX } from '../src/control-route.js'
import { PluginControlRuntime, type PluginSettingsBinding } from '../src/control-runtime.js'
import { defaultCheckExecutableAsync } from '../src/acp/backend-installer.js'
import { IdentityInvalidError, IdentityStore, prepareDefaultIdentityDirectory, serverStorageDirectory } from '../src/identity-store.js'
import { HostLogStore } from '../src/host-log-store.js'
import { SafeLogger } from '../src/logging.js'
import { ClientServerApi } from '../src/server-api.js'
import { ServerCredentialStore } from '../src/server-credentials.js'
import { HostPluginRuntime } from '../src/service.js'
import type { TypertGatewayLike } from '../src/typert-gateway-contract.js'

vi.mock('../src/acp/backend-installer.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/acp/backend-installer.js')>()
  return {
    ...actual,
    defaultCheckExecutableAsync: vi.fn((command: string) => actual.defaultCheckExecutableAsync(command)),
  }
})

const directories: string[] = []

afterEach(async () => {
  vi.unstubAllGlobals()
  await Promise.all(directories.splice(0).map(directory => rm(directory, { recursive: true, force: true })))
})

describe('PluginControlRuntime settings setup', () => {
  it('changes live Hive access only after the profile switch has been saved', async () => {
    const settings = settingsBinding({ terminal: { enabled: false } })
    const setHiveEnabled = vi.fn()
    const handler = register(new PluginControlRuntime(resolveConfig(settings.get()), await temporaryDirectory(),
      settings, undefined, { setHiveEnabled } as unknown as HostAuthorizationControl))
    const set = (hiveEnabled: unknown) => handler('settings.development.set', { hiveEnabled }, signal())
    expect(await set('true')).toMatchObject({ ok: false })
    vi.spyOn(settings, 'replace').mockRejectedValueOnce(new Error('read-only'))
    expect(await set(true)).toMatchObject({ ok: false })
    expect(setHiveEnabled).not.toHaveBeenCalled()
    expect(await set(true)).toMatchObject({ ok: true, value: { config: { hive: { enabled: true } } } })
    await handler('settings.development.set', { debugLogging: true }, signal())
    expect(settings.get()).toMatchObject({ hive: { enabled: true }, terminal: { enabled: false } })
    expect(await set(false)).toMatchObject({ ok: true })
    expect(settings.get().hive?.enabled).toBe(false)
    expect(setHiveEnabled.mock.calls).toEqual([[true], [false]])
  })

  it('validates Hive changes on the local control route and rejects stale or disabled selections', async () => {
    const settings = settingsBinding({ hive: { enabled: true } })
    const applyHiveChange = vi.fn(async () => false)
    const host = { listHiveRooms: () => [], applyHiveChange } as unknown as HostAuthorizationControl
    const handler = register(new PluginControlRuntime(resolveConfig(settings.get()), await temporaryDirectory(), settings, undefined, host))
    const remove = (payload: unknown) => handler('settings.hive.remove', payload, signal())
    const room = { node: '12345678', room: 'abcdefgh', revision: 0, kind: 'room' }
    expect(await handler('settings.hive.list', {}, signal())).toEqual({ ok: true, value: [] })
    expect(await remove({ ...room, seat: 'dsh' })).toMatchObject({ ok: false })
    expect(await remove({ ...room, kind: 'member' })).toMatchObject({ ok: false })
    const mode = { ...room, kind: 'mode', seat: 'codex', previous: 'auto', mode: 'full-access' }
    expect(await remove(mode)).toMatchObject({ ok: false })
    expect(await handler('settings.hive.mode', room, signal())).toMatchObject({ ok: false })
    expect(applyHiveChange).not.toHaveBeenCalled()
    applyHiveChange.mockResolvedValueOnce(true)
    expect(await handler('settings.hive.mode', mode, signal())).toEqual({ ok: true, value: [] })
    expect(applyHiveChange).toHaveBeenCalledWith(mode)
    expect(await remove(room)).toMatchObject({ ok: false })
    applyHiveChange.mockResolvedValueOnce(true)
    expect(await remove({ ...room, kind: 'member', seat: 'dsh' })).toEqual({ ok: true, value: [] })
    await settings.replace({ hive: { enabled: false } })
    expect(await remove(room)).toMatchObject({ ok: false })
    expect(await handler('settings.hive.mode', mode, signal())).toMatchObject({ ok: false })
    expect(applyHiveChange).toHaveBeenCalledTimes(3)
  })

  it('persists debug logging and rejects invalid switches without changing other settings', async () => {
    const settings = settingsBinding({ terminal: { enabled: false }, logLevel: 'warn' })
    const handler = register(new PluginControlRuntime(resolveConfig(settings.get()), await temporaryDirectory(), settings, undefined, undefined))
    expect(await handler('settings.development.set', { debugLogging: true }, signal())).toMatchObject({ ok: true })
    expect(settings.get()).toMatchObject({ logLevel: 'debug', terminal: { enabled: false } })
    expect(await handler('settings.development.set', { debugLogging: 'true' }, signal())).toMatchObject({ ok: false })
    expect(settings.get().logLevel).toBe('debug')
    expect(await handler('settings.development.set', { debugLogging: false }, signal())).toMatchObject({ ok: true })
    expect(settings.get().logLevel).toBe('info')
  })

  it('persists only explicit local update preferences and preserves them across other edits', async () => {
    const settings = settingsBinding({})
    let supported = false
    const handler = register(new PluginControlRuntime(resolveConfig(settings.get()), await temporaryDirectory(),
      settings, undefined, undefined, undefined, {
        snapshot: () => undefined, supportsAutoUpgrade: async () => supported,
      }))
    expect(await handler('settings.updates.set', { channel: 'stable', autoUpgrade: true }, signal())).toMatchObject({ ok: false })
    supported = true
    expect(resolveConfig(settings.get()).updates).toEqual({ channel: 'stable', autoUpgrade: false })
    const updates = { channel: 'preview', autoUpgrade: true }
    expect(await handler('settings.updates.set', { ...updates, autoUpgrade: 'true' }, signal())).toMatchObject({ ok: false })
    expect(settings.get().updates).toBeUndefined()
    expect(await handler('settings.updates.set', updates, signal())).toMatchObject({ ok: false })
    expect(await handler('settings.updates.set', { ...updates, autoUpgrade: false }, signal())).toMatchObject({ ok: true })
    expect(await handler('settings.updates.set', updates, signal())).toMatchObject({ ok: true })
    await handler('settings.notifications.set', { enabled: false }, signal())
    expect(resolveConfig(settings.get()).updates).toEqual(updates)
  })

  it('reports an already-submitted update separately from an invalid version', async () => {
    let outcome: { status: 'submitted' } | { status: 'rejected' } = { status: 'submitted' }
    const handler = register(new PluginControlRuntime(resolveConfig({}), await temporaryDirectory(),
      settingsBinding({}), undefined, undefined, undefined, {
        snapshot: () => undefined,
        start: async () => outcome,
      }))
    expect(await handler('plugin.update', { version: '999.0.0' }, signal())).toEqual({
      ok: true,
      value: { status: 'failed', message: 'update-already-submitted' },
    })
    outcome = { status: 'rejected' }
    expect(await handler('plugin.update', { version: '999.0.0' }, signal())).toMatchObject({
      ok: false,
      error: { details: { remoteCode: 'INVALID_MESSAGE' } },
    })
  })

  it('persists the Desktop task notification switch and rejects a non-boolean value', async () => {
    const settings = settingsBinding({})
    const handler = register(new PluginControlRuntime(resolveConfig(settings.get()), await temporaryDirectory(), settings, undefined, undefined))
    expect(await handler('settings.get', {}, signal())).toMatchObject({
      ok: true,
      value: { config: { notifications: { enabled: true } } },
    })
    expect(await handler('settings.notifications.set', { enabled: 'false' }, signal())).toMatchObject({ ok: false })
    expect(settings.get().notifications).toBeUndefined()
    expect(await handler('settings.notifications.set', { enabled: false }, signal())).toMatchObject({
      ok: true,
      value: { config: { notifications: { enabled: false } } },
    })
    expect(settings.get()).toMatchObject({ notifications: { enabled: false } })
    expect(await handler('status', {}, signal())).toMatchObject({
      ok: true,
      value: { taskNotificationsEnabled: false },
    })
  })

  it('publishes the local Host inbox and acks unread rows without a remote follow', async () => {
    const settings = settingsBinding({})
    const inbox = {
      hostId: 'local-host',
      revision: 4,
      items: [{
        id: 'item-1',
        backend: 'harness',
        mode: 'agent',
        sessionId: 'sess-1',
        sessionTitle: 'Fix login',
        status: 'waiting_approval',
        updatedAt: 1,
      }],
    }
    const ackLocalAttentionUnread = vi.fn((itemIds: readonly string[]) => ({ ok: true as const, itemIds }))
    const clientControl = vi.fn(async (_endpoint: string, _payload: unknown, _signal: AbortSignal) => ({
      ok: true as const,
      value: { mode: 'local' },
    }))
    const host = {
      hostStatus: () => ({ deviceId: 'local-host' }),
      localAttentionSnapshot: () => inbox,
      ackLocalAttentionUnread,
    } as unknown as HostAuthorizationControl
    const handler = register(new PluginControlRuntime(
      resolveConfig(settings.get()),
      await temporaryDirectory(),
      settings,
      { handleControl: clientControl, status: () => ({ mode: 'local' }) } as unknown as ClientModeRuntime,
      host,
    ))
    expect(await handler('status', {}, signal())).toMatchObject({
      ok: true,
      value: { mode: 'local', attention: inbox },
    })
    expect(await handler('attention.ackUnread', { itemIds: ['item-1'] }, signal())).toMatchObject({ ok: true })
    expect(ackLocalAttentionUnread).toHaveBeenCalledWith(['item-1'])
    expect(clientControl.mock.calls.some(([endpoint]) => endpoint === 'attention.ackUnread')).toBe(false)
    expect(await handler('attention.ackUnread', { itemIds: [1] }, signal())).toMatchObject({ ok: false })
    expect(ackLocalAttentionUnread).toHaveBeenCalledTimes(1)
  })

  it('reads fresh plugin route authority without requesting connection diagnostics', async () => {
    const settings = settingsBinding({})
    const remote = {
      mode: 'remote', connected: true, connectedTargetDeviceId: 'host-a',
      backend: 'harness', remoteFeatures: { pluginRoute: true },
    }
    const status = vi.fn().mockReturnValueOnce({ ...remote, serverUrl: 'private' })
      .mockReturnValue({ mode: 'remote', connected: false })
    const handleControl = vi.fn(async () => ({ ok: true, value: { ...remote, network: {} } }))
    const handler = register(new PluginControlRuntime(
      resolveConfig(settings.get()), await temporaryDirectory(), settings,
      { status, handleControl } as unknown as ClientModeRuntime, undefined,
    ))
    const probe = () => handler('status', { view: 'plugin-route' }, signal())
    expect(await probe()).toEqual({ ok: true, value: remote })
    expect(await probe()).toMatchObject({ ok: true, value: { mode: 'remote', connected: false } })
    expect(handleControl).not.toHaveBeenCalled()
    expect(await handler('status', {}, signal())).toMatchObject({ ok: true, value: { network: {} } })
  })

  it('forwards remote attention acknowledgements to the connected follow', async () => {
    const settings = settingsBinding({})
    const clientControl = vi.fn(async (_endpoint: string, _payload: unknown, _signal: AbortSignal) => ({
      ok: true as const,
      value: { ok: true },
    }))
    const handler = register(new PluginControlRuntime(
      resolveConfig(settings.get()),
      await temporaryDirectory(),
      settings,
      { handleControl: clientControl, status: () => ({ mode: 'remote' }) } as unknown as ClientModeRuntime,
      undefined,
    ))
    expect(await handler('attention.ackUnread', { itemIds: ['item-1'] }, signal())).toMatchObject({ ok: true })
    expect(clientControl).toHaveBeenCalledWith('attention.ackUnread', { itemIds: ['item-1'] }, expect.any(AbortSignal))
  })

  it('reflects live remoteToolsEnabled updates in status after settings.development.set', async () => {
    const settings = settingsBinding({})
    const handler = register(new PluginControlRuntime(resolveConfig(settings.get()), await temporaryDirectory(), settings, undefined, undefined))
    expect(await handler('status', {}, signal())).toMatchObject({ ok: true, value: { remoteToolsEnabled: true } })
    expect(await handler('settings.development.set', { remoteToolsEnabled: false }, signal())).toMatchObject({
      ok: true,
      value: { config: { remoteTools: { enabled: false } } },
    })
    expect(await handler('status', {}, signal())).toMatchObject({ ok: true, value: { remoteToolsEnabled: false } })
    expect(await handler('settings.development.set', { remoteToolsEnabled: true }, signal())).toMatchObject({ ok: true })
    expect(await handler('status', {}, signal())).toMatchObject({ ok: true, value: { remoteToolsEnabled: true } })
  })

  it('repairs stale policies locally, fails closed on invalid saves and never activates an uncommitted edit', async () => {
    const settings = settingsBinding({ remoteRpcAllowlist: ['dynamicCordisRunner/getClientCode'], terminal: { enabled: false } })
    const setRemoteRpcAllowlist = vi.fn()
    const host = { hostStatus: () => ({}), setRemoteRpcAllowlist } as unknown as HostAuthorizationControl
    const handler = register(new PluginControlRuntime(resolveConfig({}), await temporaryDirectory(), settings, undefined, host))
    const save = (remoteRpcAllowlist: string[]) => handler('settings.remoteRpcAllowlist.set', { remoteRpcAllowlist }, signal())
    expect(await save(['account/login'])).toMatchObject({ ok: false, error: { details: { remoteCode: 'INVALID_MESSAGE' } } })
    vi.spyOn(settings, 'replace').mockRejectedValueOnce(new Error('read-only'))
    expect(await save(['usageMonitor/getSettings'])).toMatchObject({ ok: false })
    expect(setRemoteRpcAllowlist).not.toHaveBeenCalled()
    expect(await save(['usageMonitor/getSettings'])).toMatchObject({ ok: true })
    expect(settings.get()).toMatchObject({ terminal: { enabled: false }, remoteRpcAllowlist: ['usageMonitor/getSettings'] })
    expect(setRemoteRpcAllowlist).toHaveBeenCalledWith(['usageMonitor/getSettings'], [], true, true)
    expect(await save([])).toMatchObject({ ok: true })
    expect(setRemoteRpcAllowlist).toHaveBeenLastCalledWith([], [], true, true)
  })

  it('persists the Host-local additional RPC allowlist and forwards it to the Host runtime', async () => {
    const settings = settingsBinding({})
    const setRemoteRpcAllowlist = vi.fn()
    const host = { hostStatus: () => ({}), setRemoteRpcAllowlist } as unknown as HostAuthorizationControl
    const handler = register(new PluginControlRuntime(resolveConfig(settings.get()), await temporaryDirectory(), settings, undefined, host))
    expect(await handler('settings.get', {}, signal())).toMatchObject({
      ok: true,
      value: { config: { remoteRpcAllowlist: [] } },
    })
    expect(await handler('settings.remoteRpcAllowlist.set', {
      remoteRpcAllowlist: [' usageMonitor/getSettings ', 'usageMonitor/getSettings'],
    }, signal())).toMatchObject({
      ok: true,
      value: { config: { remoteRpcAllowlist: ['usageMonitor/getSettings'] } },
    })
    expect(setRemoteRpcAllowlist).toHaveBeenCalledWith(['usageMonitor/getSettings'], [], true, true)
    expect(settings.get()).toMatchObject({ remoteRpcAllowlist: ['usageMonitor/getSettings'] })
    expect(await handler('settings.remoteRpcAllowlist.set', { remoteRpcAllowlist: ['settings/update'] }, signal())).toMatchObject({
      ok: false,
      error: { details: { remoteCode: 'INVALID_MESSAGE' } },
    })
    expect(await handler('settings.remoteRpcAllowlist.set', { remoteRpcAllowlist: 'usageMonitor/getSettings' }, signal())).toMatchObject({
      ok: false,
      error: { details: { remoteCode: 'INVALID_MESSAGE' } },
    })
    expect(settings.get()).toMatchObject({ remoteRpcAllowlist: ['usageMonitor/getSettings'] })
  })

  it('keeps DS Bot enabled for old profiles and persists an explicit opt-out independently of additional grants', async () => {
    const bot = { packageName: 'ds-bot', endpoints: ['fetch POST /api/bot'] }
    const notes = { packageName: 'notes', endpoints: ['notes/list'] }
    const settings = settingsBinding({ remoteRpcPluginGrants: [notes] })
    const setRemoteRpcAllowlist = vi.fn()
    const host = { remoteRpcPlugins: () => [bot, notes], setRemoteRpcAllowlist } as unknown as HostAuthorizationControl
    const directory = await temporaryDirectory()
    const start = () => register(new PluginControlRuntime(resolveConfig(settings.get()), directory, settings, undefined, host))
    let handler = start()
    const toggle = (enabled: boolean) => handler('settings.remoteRpcPlugin.set', { ...bot, enabled }, signal())
    expect(await handler('settings.get', {}, signal())).toMatchObject({ value: { config: { dsBotEnabled: true } } })
    vi.spyOn(settings, 'replace').mockRejectedValueOnce(new Error('read-only'))
    expect(await toggle(false)).toMatchObject({ ok: false })
    expect(setRemoteRpcAllowlist).not.toHaveBeenCalled()
    expect(await toggle(false)).toMatchObject({ ok: true })
    expect(setRemoteRpcAllowlist).toHaveBeenLastCalledWith([], [notes], false, true)
    expect(await handler('settings.remoteRpcAllowlist.set', { remoteRpcAllowlist: ['legacy/read'] }, signal())).toMatchObject({ ok: true })
    handler = start()
    expect(await handler('settings.get', {}, signal())).toMatchObject({ value: { config: { dsBotEnabled: false } } })
    expect(await toggle(true)).toMatchObject({ ok: true })
    expect(settings.get()).toMatchObject({ dsBotEnabled: true, remoteRpcPluginGrants: [notes] })
    expect(setRemoteRpcAllowlist).toHaveBeenLastCalledWith(['legacy/read'], [notes], true, true)
  })

  it('preserves builtin, blocked empty-string, and null unowned markers on plugin.route.resolve', async () => {
    const settings = settingsBinding({})
    const host = {
      pluginHttpOwner(key: string) {
        if (key === 'fetch POST /api/notes/list') return 'sample-notes'
        if (key === 'fetch POST /api/notes/delete') return ''
        if (key === 'fetch POST /api/session/list') return { kind: 'builtin' as const }
        return undefined
      },
    } as unknown as HostAuthorizationControl
    const handler = register(new PluginControlRuntime(resolveConfig(settings.get()), await temporaryDirectory(), settings, undefined, host))
    expect(await handler('plugin.route.resolve', { key: 'fetch POST /api/notes/list' }, signal())).toEqual({ ok: true, value: 'sample-notes' })
    expect(await handler('plugin.route.resolve', { key: 'fetch POST /api/notes/delete' }, signal())).toEqual({ ok: true, value: '' })
    expect(await handler('plugin.route.resolve', { key: 'fetch POST /api/session/list' }, signal())).toEqual({ ok: true, value: { kind: 'builtin' } })
    expect(await handler('plugin.route.resolve', { key: 'fetch POST /api/unknown/op' }, signal())).toEqual({ ok: true, value: null })
    expect(await handler('plugin.route.resolve', { key: 123 }, signal())).toEqual({ ok: true, value: null })
  })

  it('persists the default Agent Share opt-out and activates it only after saving', async () => {
    const stream = 'stream dsh-agent-share/sshDevice'
    const plugin = { packageName: 'dsh-agent-share', endpoints: [stream] }
    const settings = settingsBinding({})
    const setRemoteRpcAllowlist = vi.fn()
    const host = { remoteRpcPlugins: () => [plugin], setRemoteRpcAllowlist } as unknown as HostAuthorizationControl
    const directory = await temporaryDirectory()
    const start = () => register(new PluginControlRuntime(resolveConfig(settings.get()), directory, settings, undefined, host))
    let handler = start()
    const toggle = (enabled: boolean) => handler('settings.remoteRpcPlugin.set', { ...plugin, stream, enabled }, signal())
    expect(await handler('settings.get', {}, signal())).toMatchObject({ value: { config: { agentShareEnabled: true } } })
    vi.spyOn(settings, 'replace').mockRejectedValueOnce(new Error('read-only'))
    expect(await toggle(false)).toMatchObject({ ok: false })
    expect(setRemoteRpcAllowlist).not.toHaveBeenCalled()
    expect(await toggle(false)).toMatchObject({ ok: true })
    expect(setRemoteRpcAllowlist).toHaveBeenLastCalledWith([], [], true, false)
    expect(await handler('settings.remoteRpcAllowlist.set', { remoteRpcAllowlist: ['legacy/read'] }, signal())).toMatchObject({ ok: true })
    handler = start()
    expect(await handler('settings.get', {}, signal())).toMatchObject({ value: { config: { agentShareEnabled: false } } })
    expect(await toggle(true)).toMatchObject({ ok: true })
    expect(settings.get()).toMatchObject({ agentShareEnabled: true, remoteRpcPluginGrants: [] })
    expect(setRemoteRpcAllowlist).toHaveBeenLastCalledWith(['legacy/read'], [], true, true)
  })

  it('authorizes one exact stream independently of package methods and sibling streams', async () => {
    const settings = settingsBinding({})
    const stream = 'stream notes/sync'
    const plugin = { packageName: 'notes', endpoints: ['notes/manage', stream, 'stream notes/other'] }
    const host = { hostStatus: () => ({}), remoteRpcPlugins: () => [plugin] } as unknown as HostAuthorizationControl
    const handler = register(new PluginControlRuntime(resolveConfig(settings.get()), await temporaryDirectory(), settings, undefined, host))
    const toggle = (enabled: boolean, endpoints: string[], key?: string) =>
      handler('settings.remoteRpcPlugin.set', { ...plugin, enabled, endpoints, stream: key }, signal())
    expect(await toggle(true, plugin.endpoints)).toMatchObject({ ok: false })
    expect(await toggle(true, [stream], stream)).toMatchObject({ ok: true })
    expect(settings.get().remoteRpcPluginGrants).toEqual([{ packageName: 'notes', endpoints: [stream] }])
    expect(await toggle(true, ['notes/manage'])).toMatchObject({ ok: true })
    expect(await toggle(false, [stream], stream)).toMatchObject({ ok: true })
    expect(settings.get().remoteRpcPluginGrants).toEqual([{ packageName: 'notes', endpoints: ['notes/manage'] }])
  })

  it('stores RPC, Fetch and WebServer together and refuses a partial or stale snapshot', async () => {
    const settings = settingsBinding({})
    const host = { hostStatus: () => ({}), remoteRpcPlugins: () => [plugin] } as unknown as HostAuthorizationControl
    const plugin = { packageName: 'notes', endpoints: ['fetch POST /api/notes/list', 'notes/count', 'web GET /notes/summary'] }
    const handler = register(new PluginControlRuntime(resolveConfig(settings.get()), await temporaryDirectory(), settings, undefined, host))
    const toggle = (enabled: boolean, endpoints = plugin.endpoints) =>
      handler('settings.remoteRpcPlugin.set', { ...plugin, enabled, endpoints }, signal())
    expect(await toggle(true, plugin.endpoints.slice(1))).toMatchObject({ ok: false })
    expect(await toggle(true)).toMatchObject({ ok: true })
    expect(settings.get().remoteRpcPluginGrants).toEqual([plugin])
    expect(await toggle(false)).toMatchObject({ ok: true })
    expect(settings.get().remoteRpcPluginGrants).toEqual([])
  })

  it('grants only the displayed plugin snapshot and revokes matching manual entries without affecting other grants', async () => {
    const plugin = { packageName: 'usage-monitor', endpoints: ['usage/getBalance', 'usage/getUsage'] }
    const other = { packageName: 'notes', endpoints: ['notes/list'] }
    const settings = settingsBinding({ remoteRpcAllowlist: ['legacy/read', 'usage/getUsage'], remoteRpcPluginGrants: [other] })
    const setRemoteRpcAllowlist = vi.fn()
    let live = [plugin]
    const host = { remoteRpcPlugins: () => live, setRemoteRpcAllowlist } as unknown as HostAuthorizationControl
    const handler = register(new PluginControlRuntime(resolveConfig(settings.get()), await temporaryDirectory(), settings, undefined, host))
    const toggle = (enabled: boolean, endpoints = plugin.endpoints) =>
      handler('settings.remoteRpcPlugin.set', { ...plugin, enabled, endpoints }, signal())
    expect(await handler('settings.get', {}, signal())).toMatchObject({ value: { remoteRpcPlugins: [plugin] } })
    expect(await toggle(true, ['usage/getUsage'])).toMatchObject({ ok: false })
    expect(await toggle(true, ['other/write'])).toMatchObject({ ok: false })
    vi.spyOn(settings, 'replace').mockRejectedValueOnce(new Error('read-only'))
    expect(await toggle(true)).toMatchObject({ ok: false })
    expect(setRemoteRpcAllowlist).not.toHaveBeenCalled()
    expect(await toggle(true)).toMatchObject({ ok: true })
    expect(setRemoteRpcAllowlist).toHaveBeenCalledWith(['legacy/read'], [other, plugin], true, true)
    expect(settings.get()).toMatchObject({ remoteRpcAllowlist: ['legacy/read'], remoteRpcPluginGrants: [other, plugin] })
    const saveManual = (remoteRpcAllowlist: string[]) => handler('settings.remoteRpcAllowlist.set', { remoteRpcAllowlist }, signal())
    expect(await saveManual(['usage/getUsage'])).toMatchObject({ ok: false })
    expect(await saveManual(Array.from({ length: 62 }, (_, i) => 'legacy/m' + i))).toMatchObject({ ok: false })
    expect(await saveManual(['legacy/other'])).toMatchObject({ ok: true })
    expect(settings.get().remoteRpcPluginGrants).toEqual([other, plugin])
    live = []
    expect(await toggle(true, [])).toMatchObject({ ok: false })
    expect(await toggle(false, [])).toMatchObject({ ok: true })
    expect(setRemoteRpcAllowlist).toHaveBeenLastCalledWith(['legacy/other'], [other], true, true)
    live = [plugin]
    expect(await saveManual(['usage/getBalance', 'legacy/other'])).toMatchObject({ ok: true })
    expect(await toggle(false)).toMatchObject({ ok: true })
    expect(settings.get()).toMatchObject({ remoteRpcAllowlist: ['legacy/other'], remoteRpcPluginGrants: [other] })
  })

  it('never reactivates suppressed plugin grants when repairing manual entries or toggling another package', async () => {
    const hidden = { packageName: 'rpc-demo', endpoints: ['demo/ping', 'demo/hello'] }
    const other = { packageName: 'notes', endpoints: ['notes/list'] }
    const overlap = ['demo/ping']
    const legacy = Array.from({ length: 62 }, (_, i) => 'legacy/m' + i)
    const overLimit = [...legacy, 'notes/list']
    await runScenarios([
      { name: 'clear overlapping manual endpoint', manual: overlap, expected: [] },
      { name: 'clear manual list over the combined limit', manual: overLimit, expected: [] },
      { name: 'authorize unrelated plugin', manual: overlap, enabled: true, expected: overlap },
      { name: 'revoke unrelated manual endpoint', manual: overLimit, enabled: false, expected: legacy },
    ].map(({ name, manual, enabled, expected }) => ({ name, run: async () => {
      const settings = settingsBinding({ remoteRpcAllowlist: manual, remoteRpcPluginGrants: [hidden] })
      const setRemoteRpcAllowlist = vi.fn()
      const host = { remoteRpcPlugins: () => [hidden, other], setRemoteRpcAllowlist } as unknown as HostAuthorizationControl
      const handler = register(new PluginControlRuntime(resolveConfig(settings.get()), await temporaryDirectory(), settings, undefined, host))
      expect(await handler('settings.get', {}, signal())).toMatchObject({ value: { config: { remoteRpcPluginGrants: [] } } })
      const result = enabled === undefined
        ? await handler('settings.remoteRpcAllowlist.set', { remoteRpcAllowlist: [] }, signal())
        : await handler('settings.remoteRpcPlugin.set', { ...other, enabled }, signal())
      const approved = enabled ? [other] : []
      const config = { remoteRpcAllowlist: expected, remoteRpcPluginGrants: approved }
      expect(result).toMatchObject({ ok: true, value: { config } })
      expect(settings.get()).toMatchObject(config)
      expect(setRemoteRpcAllowlist.mock.calls).toEqual([[expected, approved, true, true]])
    } })))
  })

  it('returns the committed allowlist even if an older settings read is still probing a backend', async () => {
    const directory = await temporaryDirectory()
    const command = join(directory, 'slow-policy-probe')
    const settings = settingsBinding({ acp: { enabled: true, backends: [{ id: 'slow', command, enabled: true }] } })
    const handler = register(new PluginControlRuntime(resolveConfig(settings.get()), directory, settings, undefined, undefined))
    const check = vi.mocked(defaultCheckExecutableAsync)
    const original = check.getMockImplementation()
    let release!: (value: boolean) => void
    const blocked = new Promise<boolean>(resolve => { release = resolve })
    let started = false
    check.mockImplementation(async candidate => {
      if (candidate !== command || started) return false
      started = true
      return blocked
    })
    try {
      const stale = handler('settings.get', {}, signal())
      await vi.waitFor(() => expect(started).toBe(true))
      const remoteRpcAllowlist = ['usageMonitor/getSettings']
      const write = handler('settings.remoteRpcAllowlist.set', { remoteRpcAllowlist }, signal())
      await vi.waitFor(() => expect(settings.get().remoteRpcAllowlist).toEqual(remoteRpcAllowlist))
      release(false)
      expect(await stale).toMatchObject({ ok: true, value: { config: { remoteRpcAllowlist: [] } } })
      expect(await write).toMatchObject({ ok: true, value: { config: { remoteRpcAllowlist } } })
      expect(await handler('settings.get', {}, signal())).toMatchObject({ ok: true, value: { config: { remoteRpcAllowlist } } })
    } finally {
      release(false)
      if (original) check.mockImplementation(original)
      else check.mockReset()
    }
  })

  it('includes sidebarEntry in status and reflects settings.appearance.set', async () => {
    const settings = settingsBinding({})
    const handler = register(new PluginControlRuntime(resolveConfig(settings.get()), await temporaryDirectory(), settings, undefined, undefined))
    expect(await handler('status', {}, signal())).toMatchObject({ ok: true, value: { sidebarEntry: 'compact' } })
    expect(await handler('settings.appearance.set', { sidebarEntry: 'standard' }, signal())).toMatchObject({
      ok: true,
      value: { config: { sidebar: { entry: 'standard' } } },
    })
    expect(await handler('status', {}, signal())).toMatchObject({ ok: true, value: { sidebarEntry: 'standard' } })
  })

  it('shares one settings view across concurrent settings.get calls and refreshes after a settings write', async () => {
    const settings = settingsBinding({})
    const handler = register(new PluginControlRuntime(resolveConfig(settings.get()), await temporaryDirectory(), settings, undefined, undefined))
    const [first, second] = await Promise.all([
      handler('settings.get', {}, signal()),
      handler('settings.get', {}, signal()),
    ])
    expect(first).toMatchObject({ ok: true })
    expect(second).toMatchObject({ ok: true })
    if (!first.ok || !second.ok) throw new Error('settings.get failed')
    expect(second.value).toBe(first.value)
    expect(await handler('settings.development.set', { remoteToolsEnabled: false }, signal())).toMatchObject({ ok: true })
    expect(await handler('settings.get', {}, signal())).toMatchObject({
      ok: true,
      value: { config: { remoteTools: { enabled: false } } },
    })
  })

  it('serializes profile reads, replacements and live changes across unrelated settings', async () => {
    const plugin = { packageName: 'notes', endpoints: ['notes/list'] }
    const settings = settingsBinding({ hive: { enabled: true }, terminal: { enabled: false }, remoteRpcPluginGrants: [plugin] })
    const replace = settings.replace
    let release!: () => void
    let tail = new Promise<void>(resolve => { release = resolve })
    // A profile can serialize replace() calls and still lose concurrent edits
    // if callers computed both replacements from the same snapshot.
    const write = vi.spyOn(settings, 'replace').mockImplementation(next => {
      tail = tail.then(() => replace(next))
      return tail
    })
    const setHiveEnabled = vi.fn()
    const setTerminalEnabled = vi.fn()
    const setRemoteRpcAllowlist = vi.fn()
    const host = { setHiveEnabled, setTerminalEnabled, setRemoteRpcAllowlist, remoteRpcPlugins: () => [plugin] } as unknown as HostAuthorizationControl
    const switchServer = vi.fn(async (_config: ReturnType<typeof resolveConfig>) => ({ host, client: undefined }))
    const handler = register(new PluginControlRuntime(resolveConfig(settings.get()), await temporaryDirectory(), settings, undefined, host, switchServer))
    const disable = handler('settings.development.set', { hiveEnabled: false }, signal())
    await vi.waitFor(() => expect(write).toHaveBeenCalledOnce())
    const terminal = handler('settings.development.set', { terminalEnabled: true }, signal())
    const revoke = handler('settings.remoteRpcPlugin.set', { ...plugin, enabled: false }, signal())
    const sidebar = handler('settings.appearance.set', { sidebarEntry: 'standard' }, signal())
    await new Promise<void>(resolve => setImmediate(resolve))
    const server = handler('settings.server.set', { serverUrl: 'https://new.example.com' }, signal())
    release()
    for (const result of await Promise.all([disable, terminal, revoke, sidebar, server])) expect(result).toMatchObject({ ok: true })
    const expected = {
      hive: { enabled: false }, terminal: { enabled: true }, remoteRpcPluginGrants: [],
      sidebar: { entry: 'standard' }, serverUrl: 'https://new.example.com',
    }
    expect(setHiveEnabled.mock.calls).toEqual([[false]])
    expect(setTerminalEnabled.mock.calls).toEqual([[true]])
    expect(setRemoteRpcAllowlist.mock.calls).toEqual([[[], [], true, true]])
    expect(resolveConfig(settings.get())).toMatchObject(expected)
    expect(switchServer).toHaveBeenCalledWith(expect.objectContaining(expected))
  })

  it('waits for live apply, preserves the RPC busy guard and releases queued writes on failure', async () => {
    const settings = settingsBinding({ remoteRpcAllowlist: ['notes/read'] })
    let finishApply!: () => void
    const applying = new Promise<void>(resolve => { finishApply = resolve })
    const setAgentBackends = vi.fn(async () => { await applying; throw new Error('apply failed') })
    const setRemoteRpcAllowlist = vi.fn()
    const host = { setAgentBackends, setRemoteRpcAllowlist } as unknown as HostAuthorizationControl
    const handler = register(new PluginControlRuntime(resolveConfig(settings.get()), await temporaryDirectory(), settings, undefined, host))
    const write = vi.spyOn(settings, 'replace')
    const acp = handler('settings.codex.set', { enabled: true }, signal())
    await vi.waitFor(() => expect(setAgentBackends).toHaveBeenCalledOnce())
    write.mockRejectedValueOnce(new Error('profile unavailable'))
    const save = () => handler('settings.remoteRpcAllowlist.set', { remoteRpcAllowlist: [] }, signal())
    const first = save()
    const later = handler('settings.development.set', { terminalEnabled: false }, signal())
    try {
      expect(await save()).toMatchObject({ ok: false, error: { details: { remoteCode: 'SETTINGS_BUSY' } } })
      expect(write).toHaveBeenCalledOnce()
    } finally {
      finishApply()
    }
    expect(await acp).toMatchObject({ ok: false })
    expect(await first).toMatchObject({ ok: false })
    expect(await later).toMatchObject({ ok: true })
    expect(setRemoteRpcAllowlist).not.toHaveBeenCalled()
    expect(await save()).toMatchObject({ ok: true })
    expect(settings.get()).toMatchObject({ remoteRpcAllowlist: [], terminal: { enabled: false }, codex: { enabled: true } })
  })

  it('finishes pending Host authorization changes before switching the profile to a new Server', async () => {
    const settings = settingsBinding({ serverUrl: 'https://old.example.com', hostControl: { enabled: true } })
    let release!: () => void
    const stopping = new Promise<void>(resolve => { release = resolve })
    const client = { setHostAuthorization: vi.fn(() => stopping), setHostControlEnabled: vi.fn() }
    const newClient = { setHostControlEnabled: vi.fn() }
    const switchServer = vi.fn(async (_config: ReturnType<typeof resolveConfig>) => ({
      host: {} as HostAuthorizationControl, client: newClient as unknown as ClientModeRuntime,
    }))
    const handler = register(new PluginControlRuntime(resolveConfig(settings.get()), await temporaryDirectory(), settings,
      client as unknown as ClientModeRuntime, undefined, switchServer))
    const disable = handler('host.authorization.set', { enabled: false }, signal())
    await vi.waitFor(() => expect(client.setHostAuthorization).toHaveBeenCalledOnce())
    const server = handler('settings.server.set', { serverUrl: 'https://new.example.com' }, signal())
    await new Promise<void>(resolve => setImmediate(resolve))
    release()
    expect(await disable).toMatchObject({ ok: true })
    expect(await server).toMatchObject({ ok: true })
    expect(switchServer.mock.calls[0]?.[0].hostControl).toEqual({ enabled: false })
    expect(newClient.setHostControlEnabled).not.toHaveBeenCalled()
  })

  it('returns the new settings view after a pending write even when settings.get overlaps it', async () => {
    let value: Config = {
      remoteTools: { enabled: true },
      acp: {
        enabled: true,
        backends: [{ id: 'probe-delay', command: 'definitely-missing-backend-binary', enabled: true, args: [] }],
      },
    }
    let started!: () => void
    let release!: () => void
    const replacing = new Promise<void>(resolve => { started = resolve })
    const gate = new Promise<void>(resolve => { release = resolve })
    const settings: PluginSettingsBinding = {
      get: () => structuredClone(value),
      replace: async section => {
        started()
        await gate
        value = structuredClone(section)
      },
    }
    const handler = register(new PluginControlRuntime(resolveConfig(settings.get()), await temporaryDirectory(), settings, undefined, undefined))
    const write = handler('settings.development.set', { remoteToolsEnabled: false }, signal())
    await replacing
    const concurrent = handler('settings.get', {}, signal())
    release()
    expect(await write).toMatchObject({ ok: true, value: { config: { remoteTools: { enabled: false } } } })
    expect(await concurrent).toMatchObject({ ok: true })
    expect(await handler('settings.get', {}, signal())).toMatchObject({
      ok: true,
      value: { config: { remoteTools: { enabled: false } } },
    })
  })

  it('detaches a stale settings read before waiting on live backend reconfiguration', async () => {
    const directory = await temporaryDirectory()
    const command = join(directory, 'slow-acp')
    const settings = settingsBinding({ acp: { enabled: true, backends: [{ id: 'slow', command, enabled: true }] } })
    let finishProbe!: (available: boolean) => void
    const pending = new Promise<boolean>(resolve => { finishProbe = resolve })
    let finishApply!: () => void
    const applying = new Promise<void>(resolve => { finishApply = resolve })
    const setAgentBackends = vi.fn(() => applying)
    const handler = register(new PluginControlRuntime(resolveConfig(settings.get()), directory, settings, undefined,
      { setAgentBackends } as unknown as HostAuthorizationControl))
    const check = vi.mocked(defaultCheckExecutableAsync)
    const original = check.getMockImplementation()
    let probing = false
    check.mockImplementation(async candidate => {
      if (candidate !== command || probing) return false
      probing = true
      return pending
    })
    try {
      const stale = handler('settings.get', {}, signal())
      await vi.waitFor(() => expect(probing).toBe(true))
      const write = handler('settings.acp.set', { backend: 'slow', enabled: false }, signal())
      await vi.waitFor(() => expect(setAgentBackends).toHaveBeenCalledOnce())
      const fresh = handler('settings.get', {}, signal())
      finishProbe(false)
      expect(await stale).toMatchObject({ ok: true, value: { config: { acp: { backends: expect.arrayContaining([expect.objectContaining({ id: 'slow', enabled: true })]) } } } })
      expect(await fresh).toMatchObject({ ok: true, value: { config: { acp: { backends: expect.arrayContaining([expect.objectContaining({ id: 'slow', enabled: false })]) } } } })
      finishApply()
      expect(await write).toMatchObject({ ok: true })
    } finally {
      finishProbe(false)
      finishApply()
      if (original) check.mockImplementation(original)
      else check.mockReset()
    }
  })

  it('manual ACP check bypasses the availability cache after a backend recovers', async () => {
    const directory = await temporaryDirectory()
    const binary = join(directory, process.platform === 'win32' ? 'recovered-acp.exe' : 'recovered-acp')
    const settings = settingsBinding({
      acp: {
        enabled: true,
        backends: [{ id: 'recovered', command: binary, enabled: true, args: [] }],
      },
    })
    const handler = register(new PluginControlRuntime(resolveConfig(settings.get()), directory, settings, undefined, undefined))
    expect(await handler('settings.get', {}, signal())).toMatchObject({
      ok: true,
      value: { acpAvailability: { recovered: false } },
    })
    await writeFile(binary, process.platform === 'win32' ? '' : '#!/bin/sh\nexit 0\n', { mode: 0o700 })
    expect(await handler('settings.get', {}, signal())).toMatchObject({
      ok: true,
      value: { acpAvailability: { recovered: false } },
    })
    expect(await handler('settings.acp.check', { backend: 'recovered' }, signal())).toMatchObject({
      ok: true,
      value: { acpAvailability: { recovered: true } },
    })
    expect(await handler('settings.get', {}, signal())).toMatchObject({
      ok: true,
      value: { acpAvailability: { recovered: true } },
    })
  })

  it('keeps a newer manual ACP result when an older probe resolves later', async () => {
    const directory = await temporaryDirectory()
    const command = join(directory, 'raced-acp')
    const settings = settingsBinding({
      acp: {
        enabled: true,
        backends: [{ id: 'raced', command, enabled: true, args: [] }],
      },
    })
    const handler = register(new PluginControlRuntime(resolveConfig(settings.get()), directory, settings, undefined, undefined))
    const checkExecutable = vi.mocked(defaultCheckExecutableAsync)
    const original = checkExecutable.getMockImplementation()
    let releaseOld!: (value: boolean) => void
    const oldProbe = new Promise<boolean>(resolve => { releaseOld = resolve })
    let oldStarted = false
    let manualStarted = false
    checkExecutable.mockImplementation(async candidate => {
      if (candidate !== command) return false
      if (!oldStarted) {
        oldStarted = true
        return oldProbe
      }
      if (!manualStarted) {
        manualStarted = true
        return true
      }
      return false
    })
    try {
      const initial = handler('settings.get', {}, signal())
      await vi.waitFor(() => expect(oldStarted).toBe(true))
      expect(await handler('settings.acp.check', { backend: 'raced' }, signal())).toMatchObject({
        ok: true,
        value: { acpAvailability: { raced: true } },
      })
      releaseOld(false)
      expect(await initial).toMatchObject({
        ok: true,
        value: { acpAvailability: { raced: false } },
      })
      expect(await handler('settings.get', {}, signal())).toMatchObject({
        ok: true,
        value: { acpAvailability: { raced: true } },
      })
    } finally {
      if (original !== undefined) checkExecutable.mockImplementation(original)
    }
  })

  it('keeps pairing on local Host control and refuses Host-only role escalation', async () => {
    const directory = await temporaryDirectory()
    const settings = settingsBinding({ serverUrl: 'https://dsh.r2049.cn' })
    const pairingControl = vi.fn(async () => ({ state: 'claimed', localSaved: false }))
    const clientControl = vi.fn(async () => ({ ok: true, value: {} }))
    const host = { hostStatus: () => ({ pairingHostOnly: true }), pairingControl } as unknown as HostAuthorizationControl
    const handler = register(new PluginControlRuntime(resolveConfig(settings.get()), directory, settings,
      { handleControl: clientControl } as unknown as ClientModeRuntime, host))
    await expect(handler('host.pairing.confirm', { sessionId: 'specific-session', verificationCode: '00123456' }, signal())).resolves.toMatchObject({ ok: true })
    expect(pairingControl).toHaveBeenCalledWith('confirm', { sessionId: 'specific-session', verificationCode: '00123456' })
    expect(clientControl).not.toHaveBeenCalled()
    await expect(handler('settings.role.set', { role: 'client' }, signal())).resolves.toMatchObject({ ok: false, error: { details: { remoteCode: 'DEVICE_SCOPE_REQUIRED' } } })
    await expect(handler('settings.configure', { role: 'client', serverUrl: 'https://dsh.r2049.cn', email: 'test@example.test', password: 'password' }, signal())).resolves.toMatchObject({ ok: false })
  })

  it('reads the newly paired Host after a status poll overtakes a settings probe', async () => {
    const directory = await temporaryDirectory()
    const serverUrl = 'https://pair.example.com'
    const command = join(directory, 'slow-probe')
    const settings = settingsBinding({ serverUrl, hostControl: { enabled: true },
      acp: { enabled: true, backends: [{ id: 'slow', command, enabled: true }] } })
    const replace = vi.spyOn(settings, 'replace')
    const hostDir = serverStorageDirectory(directory, serverUrl, 'host')
    const { deviceId } = await new IdentityStore({ directory: hostDir, role: 'host' }).loadOrCreate('Host')
    const host = {
      hostStatus: () => ({ pairingHostOnly: true }),
      pairingControl: async () => {
        await new ServerCredentialStore(hostDir).save({
          serverUrl, deviceId, authorizationMethod: 'device_pairing', pairingRestricted: true, inboundOnly: true, ...tokens(),
        })
        return { state: 'completed', localSaved: true }
      },
    } as unknown as HostAuthorizationControl
    const handler = register(new PluginControlRuntime(resolveConfig(settings.get()), directory, settings, undefined, host))
    const check = vi.mocked(defaultCheckExecutableAsync)
    const original = check.getMockImplementation()
    let release!: (available: boolean) => void
    const gate = new Promise<boolean>(resolve => { release = resolve })
    check.mockImplementation(async candidate => candidate === command ? gate : false)
    try {
      const stale = handler('settings.get', {}, signal())
      await vi.waitFor(() => expect(check).toHaveBeenCalledWith(command))
      expect(await handler('host.pairing.status', {}, signal())).toMatchObject({ ok: true, value: { localSaved: true } })
      const fresh = handler('settings.get', {}, signal())
      release(false)
      expect(await stale).toMatchObject({ ok: true, value: { associations: {} } })
      expect(await fresh).toMatchObject({ ok: true, value: { associations: { host: { method: 'device_pairing' } } } })
      expect(replace).not.toHaveBeenCalled()
    } finally {
      release(false)
      if (original) check.mockImplementation(original)
      else check.mockReset()
    }
  })

  it('clears credentials even when account setup was queued behind a slow settings write before logout', async () => {
    const directory = await temporaryDirectory()
    const serverUrl = 'https://login.example.com'
    const settings = settingsBinding({ serverUrl, role: 'host' })
    const replace = settings.replace
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const write = vi.spyOn(settings, 'replace').mockImplementationOnce(async section => {
      await gate
      await replace(section)
    })
    vi.stubGlobal('fetch', async (input: string | URL | Request) => {
      if (String(input).endsWith('/auth/login')) return json({
        token: 'web-account-token-value', expiresAt: Date.now() + 600_000, account: 'host@example.com', isAdmin: false,
      })
      if (String(input).endsWith('/devices/register')) return json(tokens())
      throw new Error('unexpected request')
    })
    const clearHostAuthorization = vi.fn(async () => {})
    const handler = register(new PluginControlRuntime(resolveConfig(settings.get()), directory, settings, undefined,
      { clearHostAuthorization } as unknown as HostAuthorizationControl))
    const blocked = handler('settings.notifications.set', { enabled: true }, signal())
    await vi.waitFor(() => expect(write).toHaveBeenCalledOnce())
    const login = handler('settings.configure', { role: 'host', serverUrl, email: 'host@example.com', password: 'password' }, signal())
    const logout = handler('settings.logout', {}, signal())
    const shared = handler('settings.logout', {}, signal())
    // If cleanup overtook the queued login, let it finish before that login can read its generation.
    await new Promise<void>(resolve => setImmediate(resolve))
    if (clearHostAuthorization.mock.calls.length > 0) await logout
    release()
    const [updated, signedIn, signedOut, duplicate] = await Promise.all([blocked, login, logout, shared])
    expect(updated).toMatchObject({ ok: true })
    expect(signedIn).toMatchObject({ ok: true, value: { status: 'authorized' } })
    for (const result of [signedOut, duplicate]) expect(result).toMatchObject({ ok: true })
    expect(clearHostAuthorization).toHaveBeenCalledOnce()
    const current = await handler('settings.get', {}, signal())
    expect(current.ok && (current.value as { associations: unknown }).associations).toEqual({})
    const hostDir = serverStorageDirectory(directory, serverUrl, 'host')
    const host = await new IdentityStore({ directory: hostDir, role: 'host' }).loadExisting()
    expect(host).toBeDefined()
    expect(await new ServerCredentialStore(hostDir).load(serverUrl, host!.deviceId)).toBeUndefined()
  })

  it('shares concurrent sign-outs only until another authorization is queued', async () => {
    await runScenarios(['client.account.login', 'client.account.qr.poll', 'host.account.login'].map(endpoint => ({
      name: endpoint,
      run: async () => {
        const settings = settingsBinding({ serverUrl: 'https://login.example.com' })
        const events: string[] = []
        const client = {
          clearClientAuthorization: async () => { events.push('logout') },
          handleControl: async () => { events.push('login'); return { ok: true, value: { status: 'complete' } } },
        } as unknown as ClientModeRuntime
        const handler = register(new PluginControlRuntime(resolveConfig(settings.get()), await temporaryDirectory(), settings, client, undefined))
        const logout = () => handler('settings.logout', {}, signal())
        const results = await Promise.all([logout(), logout(), handler(endpoint, {}, signal()), logout(), logout()])
        expect(results.every(result => result.ok)).toBe(true)
        expect(events).toEqual(['logout', 'login', 'logout'])
      },
    })))
  })

  it('waits for sign-out before switching Server and propagates a failed revocation to the waiting switch', async () => {
    await runScenarios([false, true].map(fails => ({ name: fails ? 'revocation fails' : 'revocation succeeds', run: async () => {
      const settings = settingsBinding({ serverUrl: 'https://old.example.com' })
      let release!: () => void
      const gate = new Promise<void>(resolve => { release = resolve })
      const clearHostAuthorization = vi.fn(async () => {
        await gate
        if (fails) throw new Error('revocation failed')
      })
      const switchServer = vi.fn(async () => ({ client: undefined, host: {} as HostAuthorizationControl }))
      const handler = register(new PluginControlRuntime(resolveConfig(settings.get()), await temporaryDirectory(), settings, undefined,
        { clearHostAuthorization } as unknown as HostAuthorizationControl, switchServer))
      const logout = handler('settings.logout', {}, signal())
      const change = () => handler('settings.server.set', { serverUrl: 'https://new.example.com' }, signal())
      const pending = change()
      await vi.waitFor(() => expect(clearHostAuthorization).toHaveBeenCalledOnce())
      expect(switchServer).not.toHaveBeenCalled()
      release()
      expect(await logout).toMatchObject({ ok: !fails })
      expect(await pending).toMatchObject({ ok: !fails })
      if (fails) {
        expect(settings.get().serverUrl).toBe('https://old.example.com')
        expect(await change()).toMatchObject({ ok: true })
      }
      expect(switchServer).toHaveBeenCalledOnce()
    } })))
  })

  it('holds login discovery until Server replacement settles and rejects overlapping saves', async () => {
    await runScenarios([false, true].map(fails => ({ name: fails ? 'replacement fails' : 'replacement succeeds', run: async () => {
      const directory = await temporaryDirectory()
      const settings = settingsBinding({ serverUrl: 'https://old.example.com' })
      let release!: () => void
      let started!: () => void
      const gate = new Promise<void>(resolve => { release = resolve })
      const ready = new Promise<void>(resolve => { started = resolve })
      const oldHandle = vi.fn(async () => ({ ok: true, value: ['old'] }))
      const newHandle = vi.fn(async () => ({ ok: true, value: ['new'] }))
      const handler = register(new PluginControlRuntime(resolveConfig(settings.get()), directory, settings,
        { handleControl: oldHandle } as unknown as ClientModeRuntime, undefined, async () => {
          started()
          await gate
          if (fails) throw new Error('replacement failed')
          return { client: { handleControl: newHandle } as unknown as ClientModeRuntime, host: {} as HostAuthorizationControl }
        }))
      const saving = handler('settings.server.set', { serverUrl: 'https://new.example.com' }, signal())
      await ready
      const providers = handler('client.account.providers', {}, signal())
      try {
        await expect(handler('settings.server.set', { serverUrl: 'https://other.example.com' }, signal())).resolves.toMatchObject({
          ok: false, error: { details: { remoteCode: 'SERVER_SWITCH_BUSY' } },
        })
        expect(oldHandle).not.toHaveBeenCalled()
        expect(newHandle).not.toHaveBeenCalled()
        release()
        await expect(saving).resolves.toMatchObject({ ok: !fails })
        await expect(providers).resolves.toMatchObject(fails ? { ok: false } : { ok: true, value: ['new'] })
        expect(oldHandle).not.toHaveBeenCalled()
        expect(newHandle).toHaveBeenCalledTimes(fails ? 0 : 1)
      } finally {
        release()
        await Promise.allSettled([saving, providers])
      }
    } })))
  })

  it('finishes both roles and credential cleanup in one shared sign-out even when one revocation fails', async () => {
    await runScenarios((['client', 'host'] as const).map(failingRole => ({ name: failingRole, run: async () => {
      const directory = await temporaryDirectory()
      const settings = settingsBinding({ serverUrl: 'https://dsh.r2049.cn' })
      const stores = (['client', 'host'] as const).map(role => new ServerCredentialStore(
        serverStorageDirectory(directory, 'https://dsh.r2049.cn', role),
      ))
      for (const store of stores) await store.save({
        serverUrl: 'https://dsh.r2049.cn', deviceId: 'old-device', authorizationMethod: 'account', ...tokens(),
      })
      let release!: () => void
      let started!: () => void
      const ready = new Promise<void>(resolve => { started = resolve })
      const gate = new Promise<void>(resolve => { release = resolve })
      const clear = (role: 'host' | 'client') => vi.fn(async () => {
        if (role === failingRole) throw new Error('revocation failed')
        started()
        await gate
      })
      const client = { clearClientAuthorization: clear('client') }
      const host = { clearHostAuthorization: clear('host') }
      const handler = register(new PluginControlRuntime(resolveConfig(settings.get()), directory, settings,
        client as unknown as ClientModeRuntime, host as unknown as HostAuthorizationControl))
      let completed = false
      const first = handler('settings.logout', {}, signal()).then(result => { completed = true; return result })
      await ready
      const second = handler('settings.logout', {}, signal())
      await Promise.resolve()
      expect(completed).toBe(false)
      release()
      for (const result of await Promise.all([first, second])) expect(result).toMatchObject({ ok: false })
      expect(client.clearClientAuthorization).toHaveBeenCalledOnce()
      expect(host.clearHostAuthorization).toHaveBeenCalledOnce()
      for (const store of stores) await expect(store.load('https://dsh.r2049.cn', 'old-device')).resolves.toBeUndefined()
      await expect(handler('settings.get', {}, signal())).resolves.toMatchObject({ ok: true, value: { associations: {} } })
    } })))
  })

  it('applies backend settings to the running Host after persistence', async () => {
    const directory = await temporaryDirectory()
    const settings = settingsBinding({ acp: { enabled: true, backends: [{ id: 'codex', enabled: false }] } })
    const apply = vi.fn(async (config: ReturnType<typeof resolveConfig>) => {
      expect(resolveConfig(settings.get()).codex.enabled).toBe(config.codex.enabled)
    })
    const handler = register(new PluginControlRuntime(resolveConfig(settings.get()), directory, settings, undefined, { setAgentBackends: apply } as unknown as HostAuthorizationControl))
    await expect(handler('settings.acp.set', { backend: 'codex', enabled: true }, signal())).resolves.toMatchObject({ ok: true, value: { applies: 'live' } })
    expect(apply).toHaveBeenCalledTimes(1)
    expect(apply.mock.calls[0]?.[0].codex.enabled).toBe(true)
  })

  it('coexists with a Remote Web UI that already owns /remote', async () => {
    const channels = new Set(['/remote'])
    const connection = {
      rpc: {
        handle: vi.fn((channel: string) => {
          if (channels.has(channel)) throw new Error(`webserver: duplicate prefix route "${channel}"`)
          channels.add(channel)
          return async () => { channels.delete(channel) }
        }),
      },
    } as unknown as HostConnectionHandle
    const runtime = new PluginControlRuntime(
      resolveConfig(), '/unused', undefined, undefined, undefined,
    )

    const dispose = runtime.register(connection)

    expect(channels).toEqual(new Set(['/remote', CONTROL_RPC_PREFIX]))
    await dispose()
    expect(channels).toEqual(new Set(['/remote']))
  })

  it('registers loopback control directly on webServer when dsh-v0.1.5 exposes request rejection', async () => {
    const legacyHandle = vi.fn(() => async () => undefined)
    const requestRejection = vi.fn(() => undefined)
    const registerRoute = vi.fn(() => async () => undefined)
    const runtime = new PluginControlRuntime(
      resolveConfig(), '/unused', undefined, undefined, undefined,
    )

    const dispose = runtime.register({
      requestRejection,
      rpc: { handle: legacyHandle },
    } as unknown as HostConnectionHandle, {
      register: registerRoute,
    })

    expect(legacyHandle).not.toHaveBeenCalled()
    expect(registerRoute).toHaveBeenCalledWith(expect.objectContaining({
      kind: 'prefix',
      path: CONTROL_RPC_PREFIX,
      auth: 'required',
      handler: expect.any(Function),
    }))
    await dispose()
  })

  it('consumes webServer-admitted owner peers without invoking admit and enforces fail-closed fallbacks', async () => {
    const legacyHandle = vi.fn(() => async () => undefined)
    let registeredRoute: {
      auth?: string
      handler(req: unknown, res: unknown, peer?: unknown): Promise<void> | void
    } | undefined
    const runtime = new PluginControlRuntime(
      resolveConfig(), '/unused', undefined, undefined, undefined,
    )
    const throwingAdmit = vi.fn(() => {
      throw new Error('cannot get property "authentication" without inject')
    })
    const disposePeerRoute = runtime.register({
      admit: throwingAdmit,
      rpc: { handle: legacyHandle },
    } satisfies HostConnectionHandle, {
      register: route => {
        registeredRoute = route as unknown as typeof registeredRoute
        return async () => undefined
      },
    })

    expect(legacyHandle).not.toHaveBeenCalled()
    expect(registeredRoute?.auth).toBe('required')

    const callHttp = async (
      route: NonNullable<typeof registeredRoute>,
      body: string,
      options: { method?: 'GET' | 'POST'; url?: string; peer?: unknown; passPeer?: boolean } = {},
    ) => {
      const { Readable } = await import('node:stream')
      const method = options.method ?? 'POST'
      const req = Object.assign(Readable.from(method === 'POST' ? [Buffer.from(body)] : []), {
        method,
        url: options.url ?? '/ds-harness-remote/status',
        headers: method === 'POST' ? { 'content-type': 'application/json' } : {},
      })
      let status = 0
      let text = ''
      let headers: Record<string, string> | undefined
      const res = {
        destroyed: false,
        writableEnded: false,
        on: () => res,
        writeHead: (code: number, responseHeaders?: Record<string, string>) => {
          status = code
          headers = responseHeaders
        },
        write: (chunk?: unknown) => {
          if (chunk !== undefined) text += String(chunk)
          return true
        },
        end: (chunk?: unknown) => {
          if (chunk !== undefined) text += String(chunk)
          res.writableEnded = true
        },
      }
      if (options.passPeer) {
        await route.handler(req, res, options.peer)
      } else {
        await route.handler(req, res)
      }
      return { status, text, headers }
    }

    const statusBody = JSON.stringify({ type: 'client-request', rpcId: '1', method: 'status', payload: {} })
    const ownerPeer = { principal: { kind: 'owner' }, signal: new AbortController().signal }
    const ownerRes = await callHttp(registeredRoute!, statusBody, { peer: ownerPeer, passPeer: true })
    expect(ownerRes.status).toBe(200)
    expect(JSON.parse(ownerRes.text)).toMatchObject({ type: 'server-response', rpcId: '1', result: { ok: true, value: { available: false } } })
    expect(throwingAdmit).not.toHaveBeenCalled()

    const sseRes = await callHttp(registeredRoute!, '', {
      method: 'GET',
      url: '/ds-harness-remote/status.events',
      peer: ownerPeer,
      passPeer: true,
    })
    expect(sseRes.status).toBe(200)
    expect(sseRes.headers?.['content-type']).toBe('text/event-stream')
    expect(sseRes.text).toContain('data: ')
    expect(throwingAdmit).not.toHaveBeenCalled()

    // Non-owner, aborted, and malformed admitted peers fail closed without invoking admit.
    await expect(callHttp(registeredRoute!, statusBody, {
      peer: { principal: { kind: 'share-viewer' }, signal: new AbortController().signal },
      passPeer: true,
    })).resolves.toMatchObject({ status: 403, text: 'forbidden' })
    const aborted = new AbortController()
    aborted.abort()
    await expect(callHttp(registeredRoute!, statusBody, {
      peer: { principal: { kind: 'owner' }, signal: aborted.signal },
      passPeer: true,
    })).resolves.toMatchObject({ status: 401, text: 'unauthorized' })
    await expect(callHttp(registeredRoute!, statusBody, {
      peer: {},
      passPeer: true,
    })).resolves.toMatchObject({ status: 403, text: 'forbidden' })
    await expect(callHttp(registeredRoute!, statusBody, {
      peer: null,
      passPeer: true,
    })).resolves.toMatchObject({ status: 403, text: 'forbidden' })
    expect(throwingAdmit).not.toHaveBeenCalled()

    // When a carrier omits the third peer argument and admit throws, fail closed with 503 instead of crashing.
    await expect(callHttp(registeredRoute!, statusBody)).resolves.toMatchObject({
      status: 503,
      text: 'authentication unavailable',
    })
    expect(throwingAdmit).toHaveBeenCalledTimes(1)
    await disposePeerRoute()

    // Carriers that omit the third peer argument still fall back to admit and enforce owner/rejection checks.
    let admission: { rejection?: number; peer?: unknown } | undefined = { rejection: 401 }
    const connection = {
      admit: () => admission,
      rpc: { handle: legacyHandle },
    } satisfies HostConnectionHandle
    const dispose = runtime.register(connection, {
      register: route => {
        registeredRoute = route as unknown as typeof registeredRoute
        return async () => undefined
      },
    })

    await expect(callHttp(registeredRoute!, '{}')).resolves.toMatchObject({ status: 401, text: 'unauthorized' })
    admission = { rejection: Number.NaN }
    await expect(callHttp(registeredRoute!, '{}')).resolves.toMatchObject({ status: 403, text: 'forbidden' })
    admission = undefined
    await expect(callHttp(registeredRoute!, '{}')).resolves.toMatchObject({ status: 403, text: 'forbidden' })
    admission = {}
    await expect(callHttp(registeredRoute!, '{}')).resolves.toMatchObject({ status: 403, text: 'forbidden' })
    admission = { peer: { principal: { kind: 'share-viewer' } } }
    await expect(callHttp(registeredRoute!, '{}')).resolves.toMatchObject({ status: 403, text: 'forbidden' })
    admission = { peer: { principal: { kind: 'owner' } } }
    const okRes = await callHttp(registeredRoute!, statusBody)
    expect(okRes.status).toBe(200)
    expect(JSON.parse(okRes.text)).toMatchObject({ type: 'server-response', rpcId: '1', result: { ok: true, value: { available: false } } })
    await dispose()

    // Dual-method hosts only invoke requestRejection once; hosts missing both fail closed.
    const admitSpy = vi.fn(() => ({ peer: { principal: { kind: 'owner' } } }))
    let dualRoute: typeof registeredRoute
    const disposeDual = runtime.register({
      requestRejection: () => undefined,
      admit: admitSpy,
      rpc: { handle: legacyHandle },
    }, {
      register: route => { dualRoute = route as unknown as typeof registeredRoute; return async () => undefined },
    })
    const dualRes = await callHttp(dualRoute!, JSON.stringify({ type: 'client-request', rpcId: '2', method: 'status', payload: {} }))
    expect(dualRes.status).toBe(200)
    expect(admitSpy).not.toHaveBeenCalled()
    await disposeDual()

    let bareRoute: typeof registeredRoute
    const disposeBare = runtime.register({ rpc: { handle: legacyHandle } }, {
      register: route => { bareRoute = route as unknown as typeof registeredRoute; return async () => undefined },
    })
    await expect(callHttp(bareRoute!, JSON.stringify({ type: 'client-request', rpcId: '3', method: 'status', payload: {} }))).resolves.toMatchObject({
      status: 403,
      text: 'forbidden',
    })
    await disposeBare()
  })

  it('updates the Server address without creating a separate authorization', async () => {
    const directory = await temporaryDirectory()
    const settings = settingsBinding({
      serverUrl: 'https://old.example.com',
      role: 'client',
      codex: { enabled: true, binary: '/opt/codex' },
    })
    const handler = register(new PluginControlRuntime(
      resolveConfig(settings.get()), directory, settings, undefined, undefined,
    ))

    await expect(handler('settings.server.set', {
      serverUrl: 'https://remote.example.com/',
    }, signal())).resolves.toMatchObject({
      ok: true,
      value: {
        config: {
          serverUrl: 'https://remote.example.com',
          codex: { enabled: true, binary: '/opt/codex' },
        },
        associations: {},
        applies: 'restart',
      },
    })
    expect(settings.get()).toMatchObject({
      serverUrl: 'https://remote.example.com',
      role: 'client',
      codex: { enabled: true, binary: '/opt/codex' },
    })

    await expect(handler('settings.codex.set', { enabled: false }, signal())).resolves.toMatchObject({
      ok: true,
      value: { config: { codex: { enabled: false, binary: '/opt/codex' } } },
    })
    expect(settings.get()).toMatchObject({ codex: { enabled: false, binary: '/opt/codex' } })

    await expect(handler('settings.acp.set', { backend: 'codex', enabled: true }, signal())).resolves.toMatchObject({ ok: true })
    expect(resolveConfig(settings.get()).codex.enabled).toBe(true)
    await handler('settings.acp.set', { backend: 'codex', enabled: false }, signal())
    expect(resolveConfig(settings.get()).codex.enabled).toBe(false)

    await expect(handler('settings.cursor.set', { enabled: true }, signal())).resolves.toMatchObject({
      ok: true,
      value: { config: { cursor: { enabled: true, binary: 'agent' } } },
    })
    expect(settings.get()).toMatchObject({ cursor: { enabled: true, binary: 'agent' } })
    expect(resolveConfig(settings.get()).acp?.backends.find(item => item.id === 'cursor')?.enabled).toBe(true)
    await expect(handler('settings.acp.set', { backend: 'cursor', enabled: false }, signal())).resolves.toMatchObject({ ok: true })
    const before = resolveConfig(settings.get()).acp!
    const seed = structuredClone(settings.get()) as Config
    await settings.replace({ ...seed, acp: { ...before, enabled: false } })
    await expect(handler('settings.acp.set', { backend: 'antigravity', enabled: true }, signal())).resolves.toMatchObject({ ok: true })
    const after = resolveConfig(settings.get()).acp!
    expect(after.enabled).toBe(true)
    expect(after.backends.find(item => item.id === 'antigravity')?.enabled).toBe(true)
    expect(after.backends.find(item => item.id === 'cursor')?.enabled).toBe(false)
    await expect(handler('settings.acp.set', { backend: 'unknown-backend', enabled: true }, signal())).resolves.toMatchObject({ ok: false })

  })

  it('exposes Host activity and starts a manual reconnect through loopback control', async () => {
    const reconnectHost = vi.fn()
    const host = {
      hostStatus: vi.fn(() => ({
        configured: true,
        online: false,
        reconnecting: true,
        lastActiveAt: 1_723_456_789_000,
        error: 'CONNECTION_FAILED',
        authorized: false,
        accountRequired: false,
      })),
      reconnectHost,
      clearHostAuthorization: vi.fn(),
      authorizeHostAsOwned: vi.fn(),
      authorizeHostWithAccount: vi.fn(),
      authorizeHostWithCode: vi.fn(),
    } satisfies HostAuthorizationControl
    const handler = register(new PluginControlRuntime(
      resolveConfig({ serverUrl: 'https://dsh.r2049.cn' }), '/unused', undefined, undefined, host,
    ))

    await expect(handler('host.reconnect', {}, signal())).resolves.toMatchObject({
      ok: true,
      value: {
        host: {
          reconnecting: true,
          lastActiveAt: 1_723_456_789_000,
          error: 'CONNECTION_FAILED',
        },
      },
    })
    expect(reconnectHost).toHaveBeenCalledOnce()
  })

  it('authorizes a Host before saving its Server and role without persisting the password', async () => {
    const directory = await temporaryDirectory()
    const settings = settingsBinding({ serverUrl: 'https://old.example.com', role: 'client' })
    const calls: Array<{ url: string; init?: RequestInit }> = []
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      calls.push({ url, init })
      if (url.endsWith('/auth/login')) return json({
        token: 'web-account-token-value',
        expiresAt: Date.now() + 600_000,
        account: 'host@example.com',
        profile: {},
        isAdmin: false,
      })
      if (url.endsWith('/devices/register')) return json(tokens())
      if (url.endsWith('/devices/register-owned-role')) return json(tokens({
        accessToken: 'client-access-token-value',
        refreshToken: 'client-refresh-token-value',
      }))
      throw new Error(`unexpected request: ${url}`)
    }))
    const handler = register(new PluginControlRuntime(
      resolveConfig(settings.get()), directory, settings, undefined, undefined,
    ))

    const result = await handler('settings.configure', {
      role: 'host',
      serverUrl: 'https://dsh.r2049.cn/',
      email: 'host@example.com',
      password: 'correct horse battery staple',
    }, signal())

    expect(result).toMatchObject({
      ok: true,
      value: {
        status: 'authorized',
        role: 'host',
        account: 'host@example.com',
        settings: { association: { method: 'account', account: 'host@example.com' } },
      },
    })
    expect(settings.get()).toMatchObject({ role: 'host', serverUrl: 'https://dsh.r2049.cn' })
    expect(settings.get()).not.toHaveProperty('deviceName')
    expect(JSON.parse(String(calls[1]?.init?.body))).toMatchObject({ device: { name: hostname(), role: 'host' } })
    expect(JSON.stringify(settings.get())).not.toContain('correct horse battery staple')

    await expect(handler('settings.role.set', { role: 'client' }, signal())).resolves.toMatchObject({
      ok: true,
      value: {
        config: { role: 'client' },
        association: { method: 'owned_device', account: 'host@example.com' },
        associations: {
          host: { method: 'account', account: 'host@example.com' },
          client: { method: 'owned_device', account: 'host@example.com' },
        },
      },
    })
    expect(calls).toHaveLength(3)
    expect(calls[2]?.url).toBe('https://dsh.r2049.cn/api/v1/devices/register-owned-role')
    expect(calls[2]?.init?.headers).toMatchObject({ Authorization: 'Bearer access-token-value' })
    expect(JSON.parse(String(calls[2]?.init?.body))).toMatchObject({ device: { role: 'client' } })
    const hostDirectory = serverStorageDirectory(directory, 'https://dsh.r2049.cn', 'host')
    const clientDirectory = serverStorageDirectory(directory, 'https://dsh.r2049.cn', 'client')
    await expect(readFile(join(hostDirectory, 'server-credentials.json'), 'utf8')).resolves.toContain('host@example.com')
    await expect(readFile(join(clientDirectory, 'server-credentials.json'), 'utf8')).resolves.toContain('owned_device')
    await expect(handler('settings.role.set', { role: 'host' }, signal())).resolves.toMatchObject({
      ok: true,
      value: { association: { account: 'host@example.com' } },
    })
    expect(calls).toHaveLength(3)
    await expect(handler('settings.logout', {}, signal())).resolves.toMatchObject({
      ok: true,
      value: { config: { role: 'host' }, associations: {} },
    })
    await expect(readFile(join(hostDirectory, 'server-credentials.json'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(readFile(join(clientDirectory, 'server-credentials.json'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('authorizes a Client with its site account and persists only device credentials', async () => {
    const directory = await temporaryDirectory()
    const settings = settingsBinding({})
    const calls: Array<{ url: string; init?: RequestInit }> = []
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      calls.push({ url, init })
      if (url.endsWith('/auth/login')) return json({
        token: 'web-account-token-value',
        expiresAt: Date.now() + 600_000,
        account: 'client@example.com',
        profile: {},
        isAdmin: false,
      })
      if (url.endsWith('/devices/register')) return json(tokens())
      throw new Error(`unexpected request: ${url}`)
    }))
    const handler = register(new PluginControlRuntime(
      resolveConfig(settings.get()), directory, settings, undefined, undefined,
    ))

    const configured = await handler('settings.configure', {
      role: 'client',
      serverUrl: 'https://dsh.r2049.cn',
      email: 'client@example.com',
      password: 'correct horse battery staple',
    }, signal())
    expect(configured).toMatchObject({
      ok: true,
      value: {
        status: 'authorized',
        role: 'client',
        account: 'client@example.com',
        settings: { association: { method: 'account', account: 'client@example.com' } },
      },
    })
    expect(JSON.parse(String(calls[1]?.init?.body))).toMatchObject({ device: { name: hostname(), role: 'client' } })
    const clientDirectory = serverStorageDirectory(directory, 'https://dsh.r2049.cn', 'client')
    const stored = await readFile(join(clientDirectory, 'server-credentials.json'), 'utf8')
    expect(stored).toContain('client@example.com')
    expect(stored).not.toContain('correct horse battery staple')
    expect(stored).not.toContain('web-account-token-value')
  })

  it('authorizes a Host with a website-generated one-time registration code', async () => {
    const directory = await temporaryDirectory()
    const settings = settingsBinding({})
    const calls: Array<{ url: string; init?: RequestInit }> = []
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(input), init })
      return json(tokens())
    }))
    const handler = register(new PluginControlRuntime(
      resolveConfig(settings.get()), directory, settings, undefined, undefined,
    ))

    const configured = await handler('settings.configure', {
      role: 'host',
      serverUrl: 'https://dsh.r2049.cn',
      registrationCode: 'ABCD-EFGH',
    }, signal())

    expect(configured).toMatchObject({
      ok: true,
      value: {
        status: 'authorized',
        role: 'host',
        settings: { association: { method: 'host_registration_code' } },
      },
    })
    expect(calls[0]?.url).toBe('https://dsh.r2049.cn/api/v1/devices/register-with-code')
    expect(JSON.parse(String(calls[0]?.init?.body))).toMatchObject({
      code: 'ABCD-EFGH',
      device: { name: hostname(), role: 'host' },
    })

    await expect(handler('settings.role.set', { role: 'client' }, signal())).resolves.toMatchObject({
      ok: true,
      value: {
        config: { role: 'client' },
        association: { method: 'owned_device' },
      },
    })
    expect(calls[1]?.url).toBe('https://dsh.r2049.cn/api/v1/devices/register-owned-role')
    expect(calls[1]?.init?.headers).toMatchObject({ Authorization: 'Bearer access-token-value' })
    expect(JSON.parse(String(calls[1]?.init?.body))).toMatchObject({
      device: { name: hostname(), role: 'client' },
    })
  })
  it('surfaces startup failure in status and settings without disabling control plane', async () => {
    const root = await temporaryDirectory()
    const settings = settingsBinding({ serverUrl: 'https://dsh.r2049.cn' })
    const control = new PluginControlRuntime(resolveConfig(settings.get()), root, settings, undefined, undefined)
    const handler = register(control)

    control.setStartupFailure(new IdentityInvalidError('device public and private keys do not match'))

    const statusResult = await handler('status', {}, signal())
    expect(statusResult).toMatchObject({
      ok: true,
      value: {
        mode: 'local',
        available: false,
        controlUnavailable: false,
        startupError: {
          code: 'IDENTITY_INVALID',
          message: 'device public and private keys do not match',
        },
      },
    })

    const settingsResult = await handler('settings.get', {}, signal())
    expect(settingsResult).toMatchObject({
      ok: true,
      value: {
        startupError: {
          code: 'IDENTITY_INVALID',
          message: 'device public and private keys do not match',
        },
      },
    })
  })

  it('retries startup after storage repair without changing settings', async () => {
    const root = await temporaryDirectory()
    const settings = settingsBinding({ serverUrl: 'https://dsh.r2049.cn' })
    const replace = vi.spyOn(settings, 'replace')
    let repaired = false
    const switchServer = vi.fn(async () => {
      if (!repaired) throw new IdentityInvalidError('Storage still conflicts', 'STORAGE_CONFLICT')
      return { client: undefined, host: {
        hostStatus: () => ({ configured: true, online: true, reconnecting: false, authorized: true, accountRequired: false }),
        reconnectHost: vi.fn(),
      } as unknown as HostAuthorizationControl }
    })
    const control = new PluginControlRuntime(resolveConfig(settings.get()), root, settings, undefined, undefined, switchServer)
    const handler = register(control)
    control.setStartupFailure(new IdentityInvalidError('Storage conflicts', 'STORAGE_CONFLICT'))

    await expect(handler('settings.startup.retry', {}, signal())).resolves.toMatchObject({
      ok: false, error: { details: { remoteCode: 'STORAGE_CONFLICT' } },
    })
    expect((await handler('status', {}, signal()) as any).value?.startupError?.code).toBe('STORAGE_CONFLICT')

    repaired = true
    await expect(handler('settings.startup.retry', {}, signal())).resolves.toMatchObject({ ok: true })
    const status = await handler('status', {}, signal())
    expect((status as any).value?.startupError).toBeUndefined()
    expect((status as any).value?.host?.online).toBe(true)
    expect(switchServer).toHaveBeenCalledTimes(2)
    expect(replace).not.toHaveBeenCalled()
    expect(settings.get().serverUrl).toBe('https://dsh.r2049.cn')
  })

  it('rejects a second startup retry while the first Server switch is in progress', async () => {
    const root = await temporaryDirectory()
    const settings = settingsBinding({ serverUrl: 'https://dsh.r2049.cn' })
    let release!: () => void
    let started!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const ready = new Promise<void>(resolve => { started = resolve })
    const switchServer = vi.fn(async () => {
      started()
      await gate
      return { client: undefined, host: {
        hostStatus: () => ({ configured: true, online: true, reconnecting: false, authorized: true, accountRequired: false }),
      } as unknown as HostAuthorizationControl }
    })
    const control = new PluginControlRuntime(resolveConfig(settings.get()), root, settings, undefined, undefined, switchServer)
    const handler = register(control)
    control.setStartupFailure(new IdentityInvalidError('Storage conflicts', 'STORAGE_CONFLICT'))

    const first = handler('settings.startup.retry', {}, signal())
    await ready
    try {
      await expect(handler('settings.startup.retry', {}, signal())).resolves.toMatchObject({
        ok: false, error: { details: { remoteCode: 'SERVER_SWITCH_BUSY' } },
      })
      expect(switchServer).toHaveBeenCalledOnce()
    } finally {
      release()
    }
    await expect(first).resolves.toMatchObject({ ok: true })
    expect(switchServer).toHaveBeenCalledOnce()
  })

  it('resets identity, validates role payload, and preserves startupError if restart still fails', async () => {
    const root = await temporaryDirectory()
    const serverUrl = 'https://dsh.r2049.cn'
    const settings = settingsBinding({ serverUrl })
    let shouldFailRestart = true
    const switchServer = vi.fn(async () => {
      if (shouldFailRestart) {
        throw new IdentityInvalidError('device public and private keys do not match')
      }
      return {
        client: undefined,
        host: {
          hostStatus: () => ({ configured: true, online: true, reconnecting: false, authorized: true, accountRequired: false }),
          reconnectHost: vi.fn(),
          clearHostAuthorization: vi.fn(),
          authorizeHostAsOwned: vi.fn(),
          authorizeHostWithAccount: vi.fn(),
          authorizeHostWithCode: vi.fn(),
        } satisfies HostAuthorizationControl,
      }
    })

    const control = new PluginControlRuntime(resolveConfig(settings.get()), root, settings, undefined, undefined, switchServer)
    const handler = register(control)
    control.setStartupFailure(new IdentityInvalidError('device public and private keys do not match'))

    await expect(handler('settings.identity.reset', { role: 'invalid-role' }, signal())).resolves.toMatchObject({
      ok: false,
      error: { details: { remoteCode: 'INVALID_MESSAGE' } },
    })
    expect(switchServer).not.toHaveBeenCalled()

    await expect(handler('settings.identity.reset', { role: 'host' }, signal())).resolves.toMatchObject({
      ok: false,
      error: { details: { remoteCode: 'IDENTITY_INVALID' } },
    })
    const statusWhileBroken = await handler('status', {}, signal())
    expect((statusWhileBroken as any).value?.startupError).toMatchObject({
      code: 'IDENTITY_INVALID',
      message: 'device public and private keys do not match',
    })

    shouldFailRestart = false
    const result = await handler('settings.identity.reset', { role: 'all' }, signal())
    expect(result).toMatchObject({ ok: true })
    expect(switchServer).toHaveBeenCalledTimes(2)

    const statusAfter = await handler('status', {}, signal())
    expect((statusAfter as any).value?.startupError).toBeUndefined()
  })

  it('tolerates corrupt identity or credentials in settingsView without throwing or creating files', async () => {
    const root = await temporaryDirectory()
    const serverUrl = 'https://dsh.r2049.cn'
    const settings = settingsBinding({ serverUrl })
    const hostDir = serverStorageDirectory(root, serverUrl, 'host')
    const clientDir = serverStorageDirectory(root, serverUrl, 'client')
    await new IdentityStore({ directory: clientDir, role: 'client' }).loadOrCreate('Client')
    const { writeFile, stat } = await import('node:fs/promises')
    await writeFile(join(clientDir, 'device.key'), 'corrupted-key\n')
    await new ServerCredentialStore(clientDir).save({
      serverUrl,
      deviceId: 'client-id',
      authorizationMethod: 'owned_device',
      accessToken: 'a'.repeat(24),
      accessTokenExpiresAt: Date.now() + 60000,
      refreshToken: 'r'.repeat(24),
      refreshTokenExpiresAt: Date.now() + 600000,
    })

    const control = new PluginControlRuntime(resolveConfig(settings.get()), root, settings, undefined, undefined)
    const handler = register(control)

    const view = await handler('settings.get', {}, signal())
    expect(view).toMatchObject({ ok: true, value: { deviceName: expect.any(String) } })
    expect((view as any).value?.associations?.client).toBeUndefined()
    await expect(stat(join(hostDir, 'device.json'))).rejects.toMatchObject({ code: 'ENOENT' })
  })
})

describe('PluginControlRuntime local log endpoints', () => {
  it('reads and clears Host logs locally even when startup failed and validates parameters', async () => {
    const { HostLogStore } = await import('../src/host-log-store.js')
    const directory = await temporaryDirectory()
    const logFile = join(directory, 'logs', 'ds-harness-remote', 'web.log')
    const logStore = new HostLogStore({ filePath: logFile })
    logStore.record('info', '[ds-harness-remote] boot')
    logStore.record('warn', '[ds-harness-remote] warning event')
    logStore.record('error', '[ds-harness-remote] error event')

    const settings = settingsBinding({ logLevel: 'info' })
    const control = new PluginControlRuntime(
      resolveConfig(settings.get()),
      directory,
      settings,
      undefined,
      undefined,
      undefined,
      undefined,
      true,
      logStore,
    )
    control.setStartupFailure(new Error('storage locked'))
    const handler = register(control)

    const all = await handler('settings.logs.get', {}, signal())
    expect(all).toMatchObject({
      ok: true,
      value: {
        logLevel: 'info',
        totalBuffered: 3,
        filePath: logFile,
      },
    })
    expect((all as any).value.entries).toHaveLength(3)

    const warnOnly = await handler('settings.logs.get', { filter: 'warn', limit: 1 }, signal())
    expect(warnOnly).toMatchObject({ ok: true })
    expect((warnOnly as any).value.entries).toHaveLength(1)
    expect((warnOnly as any).value.entries[0].line).toContain('error event')

    expect(await handler('settings.logs.get', { filter: 'debug' }, signal())).toMatchObject({ ok: false })
    expect(await handler('settings.logs.get', { limit: 0 }, signal())).toMatchObject({ ok: false })

    const cleared = await handler('settings.logs.clear', {}, signal())
    expect(cleared).toMatchObject({
      ok: true,
      value: {
        logLevel: 'info',
        entries: [],
        totalBuffered: 0,
      },
    })
  })

  it('rejects settings.logs.clear when settings are read-only', async () => {
    const directory = await temporaryDirectory()
    const logStore = new HostLogStore()
    logStore.record('info', '[ds-harness-remote] keep-me')
    const control = new PluginControlRuntime(
      resolveConfig({ logLevel: 'info' }),
      directory,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      true,
      logStore,
    )
    const handler = register(control)
    await expect(handler('settings.logs.clear', {}, signal())).resolves.toMatchObject({
      ok: false,
      error: { details: { remoteCode: 'SETTINGS_UNAVAILABLE' } },
    })
    expect((await logStore.snapshot()).totalBuffered).toBe(1)
  })

  it('keeps settings.get and status readable when persisted settings fail resolveConfig', async () => {
    const directory = await temporaryDirectory()
    const invalidSettings = settingsBinding({ httpServerAllowlist: ['http://not-a-host'] } as unknown as Config)
    const logStore = new HostLogStore()
    logStore.record('error', '[ds-harness-remote] Remote plugin startup failed {"code":"INTERNAL_ERROR"}')
    const control = new PluginControlRuntime(
      resolveConfig({ enabled: true }),
      directory,
      invalidSettings,
      undefined,
      undefined,
      undefined,
      undefined,
      false,
      logStore,
    )
    control.setStartupFailure(new TypeError('httpServerAllowlist invalid'), { storageAvailable: false })
    const handler = register(control)
    await expect(handler('status', {}, signal())).resolves.toMatchObject({
      ok: true,
      value: { available: false, controlUnavailable: false, startupError: { code: 'INTERNAL_ERROR' } },
    })
    await expect(handler('settings.get', {}, signal())).resolves.toMatchObject({
      ok: true,
      value: { writable: true, startupError: { code: 'INTERNAL_ERROR' } },
    })
    await expect(handler('settings.logs.get', {}, signal())).resolves.toMatchObject({
      ok: true,
      value: { totalBuffered: 1 },
    })
    // Unbacked reset refuses when storage is unavailable and never clears startupError.
    await expect(handler('settings.identity.reset', { role: 'all' }, signal())).resolves.toMatchObject({
      ok: false,
    })
    await expect(handler('status', {}, signal())).resolves.toMatchObject({
      ok: true,
      value: { startupError: { code: 'INTERNAL_ERROR' } },
    })
  })

  it('uses latest settings in startup retry and allows fixing an invalid persisted serverUrl', async () => {
    const directory = await temporaryDirectory()
    const validRetrySettings = settingsBinding({ serverUrl: 'https://good.example.com' })
    const switchServer = vi.fn(async (_cfg: ReturnType<typeof resolveConfig>) => ({
      host: {
        hostStatus: () => ({ deviceId: 'host-id', configured: true, online: true, reconnecting: false, authorized: true, accountRequired: true, connectedClients: [] }),
        reconnectHost: vi.fn(),
        clearHostAuthorization: vi.fn(),
        authorizeHostAsOwned: vi.fn(),
        authorizeHostWithAccount: vi.fn(),
        authorizeHostWithCode: vi.fn(),
      } satisfies HostAuthorizationControl,
      client: undefined,
    }))
    const retryControl = new PluginControlRuntime(resolveConfig({}), directory, validRetrySettings, undefined, undefined, switchServer)
    retryControl.setStartupFailure(new Error('boot failed'))
    const retryHandler = register(retryControl)
    await retryHandler('settings.development.set', { debugLogging: true }, signal())
    await expect(retryHandler('settings.startup.retry', {}, signal())).resolves.toMatchObject({ ok: true })
    expect(switchServer.mock.calls[0]?.[0].logLevel).toBe('debug')

    const recoverableSettings = settingsBinding({ serverUrl: 'http://not-allowed.example.com' })
    const serverFixControl = new PluginControlRuntime(resolveConfig({}), directory, recoverableSettings, undefined, undefined)
    serverFixControl.setStartupFailure(new TypeError('bad serverUrl'))
    const serverFixHandler = register(serverFixControl)
    await expect(serverFixHandler('settings.server.set', { serverUrl: 'https://good.example.com' }, signal())).resolves.toMatchObject({
      ok: true,
      value: { config: { serverUrl: 'https://good.example.com' }, applies: 'restart', startupError: { code: 'INTERNAL_ERROR' } },
    })
  })

  it('re-enables persisted hostControl across Host re-authorization paths without redundant writes', async () => {
    await runScenarios([
      { name: 'host.pairing.confirm localSaved=true restores hostControl', kind: 'pairing-confirm-saved' },
      { name: 'host.pairing.status localSaved=true restores hostControl', kind: 'pairing-status-saved' },
      { name: 'host.pairing.confirm localSaved=false keeps hostControl disabled', kind: 'pairing-unsaved' },
      { name: 'host.pairing.confirm localSaved=true skips write when already enabled', kind: 'pairing-already-enabled' },
      { name: 'host.account.login with client success restores hostControl', kind: 'login-with-client-ok' },
      { name: 'host.account.login with client failure preserves retryable and disabled hostControl', kind: 'login-with-client-fail' },
      { name: 'host.account.login with client skips write when already enabled', kind: 'login-with-client-already-enabled' },
      { name: 'host.account.login without client success restores hostControl', kind: 'login-no-client-ok' },
      { name: 'host.account.login without client failure keeps hostControl disabled', kind: 'login-no-client-fail' },
      { name: 'host.registration-code.submit with client success restores hostControl', kind: 'code-with-client-ok' },
      { name: 'host.registration-code.submit with client failure preserves retryable and disabled hostControl', kind: 'code-with-client-fail' },
      { name: 'host.registration-code.submit without client success restores hostControl', kind: 'code-no-client-ok' },
      { name: 'host.registration-code.submit without client failure keeps hostControl disabled', kind: 'code-no-client-fail' },
      { name: 'settings.configure role=host restores hostControl', kind: 'configure-host' },
      { name: 'settings.configure role=client preserves disabled hostControl', kind: 'configure-client' },
      { name: 'host.authorization.set toggles persisted and in-memory hostControl', kind: 'authorization-set' },
    ].map(scenario => ({
      name: scenario.name,
      run: async () => {
        const directory = await temporaryDirectory()
        const initialEnabled = scenario.kind === 'pairing-already-enabled' || scenario.kind === 'login-with-client-already-enabled'
        const settings = settingsBinding({
          serverUrl: 'https://dsh.r2049.cn',
          role: 'host',
          hostControl: { enabled: initialEnabled },
        })
        const replaceSpy = vi.spyOn(settings, 'replace')
        const setHostControlEnabled = vi.fn()
        const authorizeHostByDefault = vi.fn(async () => undefined)
        const setHostAuthorization = vi.fn(async (enabled: boolean) => ({ host: { authorized: enabled } }))

        if (scenario.kind.startsWith('pairing-')) {
          const localSaved = scenario.kind !== 'pairing-unsaved'
          const pairingControl = vi.fn(async () => ({ state: localSaved ? 'saved' : 'claimed', localSaved }))
          const clientControl = vi.fn(async () => ({ ok: true, value: {} }))
          const host = {
            hostStatus: () => ({ pairingHostOnly: localSaved }),
            pairingControl,
          } as unknown as HostAuthorizationControl
          const client = {
            handleControl: clientControl,
            setHostControlEnabled,
          } as unknown as ClientModeRuntime
          const handler = register(new PluginControlRuntime(resolveConfig(settings.get()), directory, settings, client, host))
          const endpoint = scenario.kind === 'pairing-status-saved' ? 'host.pairing.status' : 'host.pairing.confirm'
          const payload = endpoint === 'host.pairing.status' ? {} : { sessionId: 's1', verificationCode: '00123456' }
          await expect(handler(endpoint, payload, signal())).resolves.toMatchObject({ ok: true })
          expect(settings.get().hostControl).toEqual({ enabled: scenario.kind === 'pairing-unsaved' ? false : true })
          if (scenario.kind === 'pairing-unsaved') {
            expect(replaceSpy).not.toHaveBeenCalled()
            expect(setHostControlEnabled).not.toHaveBeenCalled()
            expect(clientControl).not.toHaveBeenCalled()
          } else if (scenario.kind === 'pairing-already-enabled') {
            expect(replaceSpy).not.toHaveBeenCalled()
            expect(setHostControlEnabled).toHaveBeenCalledWith(true)
            expect(clientControl).toHaveBeenCalledWith('mode.set', { mode: 'local' }, expect.any(AbortSignal))
          } else {
            expect(replaceSpy).toHaveBeenCalledOnce()
            expect(setHostControlEnabled).toHaveBeenCalledWith(true)
            expect(clientControl).toHaveBeenCalledWith('mode.set', { mode: 'local' }, expect.any(AbortSignal))
          }
          return
        }

        if (scenario.kind.startsWith('login-') || scenario.kind.startsWith('code-')) {
          const isCode = scenario.kind.startsWith('code-')
          const withClient = scenario.kind.includes('with-client')
          const shouldFail = scenario.kind.endsWith('-fail')
          const retryableError = Object.assign(new Error('transient upstream error'), { code: 'SERVER_UNAVAILABLE', retryable: true })
          const clientHandleControl = vi.fn(async () => shouldFail
            ? { ok: false as const, error: { code: 'internal' as const, message: 'transient upstream error', details: { remoteCode: 'SERVER_UNAVAILABLE', retryable: true } } }
            : { ok: true as const, value: { method: isCode ? 'host_registration_code' : 'account' } })
          const authorizeHostWithAccount = vi.fn(async () => {
            if (shouldFail) throw retryableError
            return { method: 'account' }
          })
          const authorizeHostWithCode = vi.fn(async () => {
            if (shouldFail) throw retryableError
            return { method: 'host_registration_code' }
          })
          const client = withClient
            ? { handleControl: clientHandleControl, setHostControlEnabled } as unknown as ClientModeRuntime
            : undefined
          const host = {
            authorizeHostWithAccount,
            authorizeHostWithCode,
          } as unknown as HostAuthorizationControl
          const handler = register(new PluginControlRuntime(resolveConfig(settings.get()), directory, settings, client, host))
          const endpoint = isCode ? 'host.registration-code.submit' : 'host.account.login'
          const payload = isCode ? { code: 'ABCD-EFGH' } : { email: 'host@example.com', password: 'secret' }
          const res = await handler(endpoint, payload, signal())
          if (shouldFail) {
            expect(res).toMatchObject({ ok: false, error: { details: { remoteCode: 'SERVER_UNAVAILABLE' } } })
            if (withClient) expect((res as { ok: false; error: { details: Record<string, unknown> } }).error.details.retryable).toBe(true)
            expect(replaceSpy).not.toHaveBeenCalled()
            expect(setHostControlEnabled).not.toHaveBeenCalled()
            expect(settings.get().hostControl).toEqual({ enabled: false })
          } else {
            expect(res).toMatchObject({ ok: true })
            expect(settings.get().hostControl).toEqual({ enabled: true })
            if (withClient) {
              expect(clientHandleControl).toHaveBeenCalledWith(endpoint, payload, expect.any(AbortSignal))
              expect(setHostControlEnabled).toHaveBeenCalledWith(true)
            } else {
              expect(isCode ? authorizeHostWithCode : authorizeHostWithAccount).toHaveBeenCalledOnce()
            }
            if (scenario.kind === 'login-with-client-already-enabled') expect(replaceSpy).not.toHaveBeenCalled()
            else expect(replaceSpy).toHaveBeenCalledOnce()
          }
          return
        }

        if (scenario.kind === 'configure-host' || scenario.kind === 'configure-client') {
          const role = scenario.kind === 'configure-host' ? 'host' : 'client'
          vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
            const url = String(input)
            if (url.endsWith('/auth/login')) return json({
              token: 'web-account-token-value',
              expiresAt: Date.now() + 600_000,
              account: `${role}@example.com`,
              profile: {},
              isAdmin: false,
            })
            if (url.endsWith('/devices/register')) return json(tokens())
            throw new Error(`unexpected request: ${url}`)
          }))
          const client = {
            authorizeHostByDefault,
            setHostControlEnabled,
          } as unknown as ClientModeRuntime
          const handler = register(new PluginControlRuntime(resolveConfig(settings.get()), directory, settings, client, undefined))
          const res = await handler('settings.configure', {
            role,
            serverUrl: 'https://dsh.r2049.cn',
            email: `${role}@example.com`,
            password: 'correct horse battery staple',
          }, signal())
          expect(res).toMatchObject({ ok: true })
          if (role === 'host') {
            expect(settings.get().hostControl).toEqual({ enabled: true })
            expect(setHostControlEnabled).toHaveBeenCalledWith(true)
          } else {
            expect(settings.get().hostControl).toEqual({ enabled: false })
            expect(authorizeHostByDefault).not.toHaveBeenCalled()
            expect(setHostControlEnabled).not.toHaveBeenCalled()
          }
          return
        }

        const client = {
          setHostAuthorization,
          setHostControlEnabled,
        } as unknown as ClientModeRuntime
        const handler = register(new PluginControlRuntime(resolveConfig(settings.get()), directory, settings, client, undefined))
        await expect(handler('host.authorization.set', { enabled: false }, signal())).resolves.toMatchObject({ ok: true })
        expect(settings.get().hostControl).toEqual({ enabled: false })
        expect(setHostControlEnabled).toHaveBeenLastCalledWith(false)
        await expect(handler('host.authorization.set', { enabled: true }, signal())).resolves.toMatchObject({ ok: true })
        expect(settings.get().hostControl).toEqual({ enabled: true })
        expect(setHostControlEnabled).toHaveBeenLastCalledWith(true)
      },
    })))
  })

  it('allows OAuth QR sign-in in the same session after logging out from a DSH Go paired Host', async () => {
    const directory = await temporaryDirectory()
    const serverUrl = 'https://dsh.r2049.cn'
    const settings = settingsBinding({
      serverUrl,
      codex: { enabled: false },
      acp: { enabled: false, backends: [] },
    })
    const hostDir = serverStorageDirectory(directory, serverUrl, 'host')
    const clientDir = serverStorageDirectory(directory, serverUrl, 'client')
    const hostIdentities = new IdentityStore({ directory: hostDir, role: 'host' })
    const hostIdentity = await hostIdentities.loadOrCreate('Paired Host')
    const hostStore = new ServerCredentialStore(hostDir)
    await hostStore.restrictPairingHostOnly()
    await hostStore.save({
      serverUrl,
      deviceId: hostIdentity.deviceId,
      authorizationMethod: 'device_pairing',
      account: 'device:paired',
      pairingRestricted: true,
      inboundOnly: true,
      ...tokens(),
    })

    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
      const url = String(input)
      if (url.endsWith('/api/v1/devices/self')) return json({ ok: true })
      if (url.endsWith('/api/v1/auth/oauth/providers')) {
        return json({ items: [{ id: 'github', displayName: 'GitHub', startUrl: '/api/v1/auth/oauth/github/start', qrStartUrl: '/api/v1/auth/oauth/qr/start?provider=github' }] })
      }
      if (url.endsWith('/api/v1/auth/oauth/qr/start?provider=github')) {
        return json({ qrId: 'qr-session-after-logout-1234', scanUrl: `${serverUrl}/oauth/qr/1`, expiresIn: 120, provider: 'github' })
      }
      if (url.endsWith('/api/v1/auth/oauth/qr/qr-session-after-logout-1234')) {
        return json({ status: 'complete', token: 'oauth-account-token-value' })
      }
      if (url.endsWith('/api/v1/auth/me')) {
        return json({ account: 'oauth@example.com', isAdmin: false })
      }
      if (url.endsWith('/api/v1/devices/register') || url.endsWith('/api/v1/devices/register-owned-role')) {
        return json(tokens())
      }
      throw new Error(`unexpected request: ${url}`)
    }))

    const config = resolveConfig(settings.get())
    const testLogger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } as unknown as SafeLogger
    const host = new HostPluginRuntime(config, hostIdentities, testLogger)
    const clientIdentities = new IdentityStore({ directory: clientDir, role: 'client' })
    const client = new ClientModeRuntime(
      config,
      clientIdentities,
      new ClientServerApi(serverUrl, new ServerCredentialStore(clientDir), fetch, config.httpServerAllowlist),
      { invoke: vi.fn(async () => undefined) } as unknown as TypertGatewayLike,
      testLogger,
      host,
    )
    const handler = register(new PluginControlRuntime(config, directory, settings, client, host))

    await host.start()
    await client.start()
    try {
      expect(host.hostStatus().pairingHostOnly).toBe(true)
      expect(client.status().identityReady).toBe(false)

      await expect(handler('settings.logout', {}, signal())).resolves.toMatchObject({ ok: true })
      expect(host.hostStatus().pairingHostOnly).toBe(false)
      expect(client.status().identityReady).toBe(true)
      await expect(stat(join(hostDir, 'pairing-host-only.json'))).rejects.toMatchObject({ code: 'ENOENT' })

      await expect(handler('client.account.qr.start', { provider: 'github' }, signal())).resolves.toMatchObject({
        ok: true,
        value: { qrId: 'qr-session-after-logout-1234' },
      })
      await expect(handler('client.account.qr.poll', { qrId: 'qr-session-after-logout-1234' }, signal())).resolves.toMatchObject({
        ok: true,
        value: { status: 'complete', authorization: { method: 'account', account: 'oauth@example.com' } },
      })
    } finally {
      await client.close()
      await host.close()
    }
  })

  it('clears pairing artifacts during settings.logout when Host runtime is unavailable', async () => {
    const directory = await temporaryDirectory()
    const serverUrl = 'https://dsh.r2049.cn'
    const settings = settingsBinding({ serverUrl, enabled: false })
    const hostDir = serverStorageDirectory(directory, serverUrl, 'host')
    const store = new ServerCredentialStore(hostDir)
    await store.restrictPairingHostOnly()
    await writeFile(join(hostDir, 'host-pairing.json'), '{}')
    await store.save({
      serverUrl,
      deviceId: 'host-device-1',
      authorizationMethod: 'device_pairing',
      account: 'device:paired',
      pairingRestricted: true,
      inboundOnly: true,
      ...tokens(),
    })

    const handler = register(new PluginControlRuntime(resolveConfig(settings.get()), directory, settings, undefined, undefined))
    await expect(handler('settings.logout', {}, signal())).resolves.toMatchObject({ ok: true, value: { associations: {} } })

    await expect(stat(join(hostDir, 'pairing-host-only.json'))).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(stat(join(hostDir, 'host-pairing.json'))).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(stat(join(hostDir, 'server-credentials.json'))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('syncs ClientModeRuntime identity and clears stale cached credentials after settings.configure and tolerates pre-start logout', async () => {
    const directory = await temporaryDirectory()
    const serverUrl = 'https://dsh.r2049.cn'
    const settings = settingsBinding({
      serverUrl,
      codex: { enabled: false },
      acp: { enabled: false, backends: [] },
    })
    const clientDir = serverStorageDirectory(directory, serverUrl, 'client')
    const clientIdentities = new IdentityStore({ directory: clientDir, role: 'client' })
    const oldIdentity = await clientIdentities.loadOrCreate('Old Client')
    const clientStore = new ServerCredentialStore(clientDir)
    await clientStore.save({
      serverUrl,
      deviceId: oldIdentity.deviceId,
      authorizationMethod: 'account',
      account: 'stale@example.com',
      accessToken: 'stale-cached-access-token',
      accessTokenExpiresAt: Date.now() + 600_000,
      refreshToken: 'stale-cached-refresh-token',
      refreshTokenExpiresAt: Date.now() + 86_400_000,
    })

    let registeredHostWithToken: string | undefined
    let listDevicesWithToken: string | undefined
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      const auth = (init?.headers as Record<string, string> | undefined)?.Authorization
      if (url.endsWith('/api/v1/auth/login')) {
        return json({
          token: 'fresh-web-token-value',
          expiresAt: Date.now() + 600_000,
          account: 'fresh@example.com',
          profile: {},
          isAdmin: false,
        })
      }
      if (url.endsWith('/api/v1/devices/register')) {
        if (!auth) {
          return new Response(JSON.stringify({ error: { code: 'ACCOUNT_AUTH_REQUIRED', message: 'Sign in required', retryable: false } }), {
            status: 401,
            headers: { 'content-type': 'application/json' },
          })
        }
        return json({
          ...tokens(),
          accessToken: 'fresh-client-access-token',
          refreshToken: 'fresh-client-refresh-token',
        })
      }
      if (url.endsWith('/api/v1/devices/register-owned-role')) {
        registeredHostWithToken = auth
        return json(tokens())
      }
      if (url.includes('/api/v1/devices?')) {
        listDevicesWithToken = auth
        return json({ items: [], nextCursor: null })
      }
      if (url.endsWith('/api/v1/devices/self')) return json({ ok: true })
      throw new Error(`unexpected request: ${url}`)
    }))

    const config = resolveConfig(settings.get())
    const testLogger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } as unknown as SafeLogger
    const hostDir = serverStorageDirectory(directory, serverUrl, 'host')
    const host = new HostPluginRuntime(config, new IdentityStore({ directory: hostDir, role: 'host' }), testLogger)
    const clientServer = new ClientServerApi(serverUrl, clientStore, fetch, config.httpServerAllowlist)
    const client = new ClientModeRuntime(
      config,
      clientIdentities,
      clientServer,
      { invoke: vi.fn(async () => undefined) } as unknown as TypertGatewayLike,
      testLogger,
      host,
    )
    const handler = register(new PluginControlRuntime(config, directory, settings, client, host))

    try {
      // Pre-start logout must not throw IDENTITY_INVALID even when client.start() has not run yet.
      await expect(handler('settings.logout', {}, signal())).resolves.toMatchObject({ ok: true })

      await host.start()
      await client.start()
      // Warm stale credentials into clientServer memory, then overwrite via settings.configure.
      await clientStore.save({
        serverUrl,
        deviceId: client.status().deviceId as string,
        authorizationMethod: 'account',
        account: 'stale@example.com',
        accessToken: 'stale-cached-access-token',
        accessTokenExpiresAt: Date.now() + 600_000,
        refreshToken: 'stale-cached-refresh-token',
        refreshTokenExpiresAt: Date.now() + 86_400_000,
      })
      await clientServer.authenticate()

      await expect(handler('settings.configure', {
        role: 'client',
        serverUrl,
        email: 'fresh@example.com',
        password: 'correct horse battery staple',
      }, signal())).resolves.toMatchObject({ ok: true, value: { status: 'authorized' } })
      expect(registeredHostWithToken).toBe('Bearer fresh-client-access-token')

      await expect(handler('devices', {}, signal())).resolves.toMatchObject({ ok: true, value: [] })
      expect(listDevicesWithToken).toBe('Bearer fresh-client-access-token')
    } finally {
      await client.close()
      await host.close()
    }
  })

  it('recovers live via settings.legacyStorage.skip when $DSH_HOME/remote belongs to another plugin and serializes concurrent calls', async () => {
    const home = await temporaryDirectory()
    const originalDshHome = process.env.DSH_HOME
    process.env.DSH_HOME = home
    try {
      const foreignRemote = join(home, 'remote')
      await mkdir(join(foreignRemote, 'bin'), { recursive: true })
      await writeFile(join(foreignRemote, 'access.json'), '{"owner":"third-party"}')
      await writeFile(join(foreignRemote, 'machines.json'), '{"machines":[]}')

      let initialError: unknown
      try {
        await prepareDefaultIdentityDirectory({ env: { DSH_HOME: home } })
      } catch (error) {
        initialError = error
      }
      expect(initialError).toBeDefined()

      const settings = settingsBinding({ serverUrl: 'https://dsh.r2049.cn', role: 'host' })
      const hostStatus = { deviceId: 'host-id', configured: true, online: true, reconnecting: false, authorized: false, accountRequired: true, connectedClients: [] }
      let releaseSwitch: (() => void) | undefined
      let markEnteredSwitch: (() => void) | undefined
      const enteredSwitch = new Promise<void>(resolve => { markEnteredSwitch = resolve })
      const switchServer = vi.fn(async () => {
        markEnteredSwitch?.()
        await new Promise<void>(resolve => { releaseSwitch = resolve })
        await prepareDefaultIdentityDirectory({ env: { DSH_HOME: home } })
        return {
          host: {
            hostStatus: () => hostStatus,
            reconnectHost: vi.fn(),
            clearHostAuthorization: vi.fn(),
            authorizeHostAsOwned: vi.fn(),
            authorizeHostWithAccount: vi.fn(),
            authorizeHostWithCode: vi.fn(),
          } satisfies HostAuthorizationControl,
          client: undefined,
        }
      })

      const runtime = new PluginControlRuntime(
        resolveConfig(settings.get()),
        join(home, 'ds-harness-remote'),
        settings,
        undefined,
        undefined,
        switchServer,
        undefined,
        true,
      )
      runtime.setStartupFailure(initialError, { storageAvailable: false })
      const handler = register(runtime)

      const firstSkip = handler('settings.legacyStorage.skip', {}, signal())
      await enteredSwitch
      const busySkip = await handler('settings.legacyStorage.skip', {}, signal())
      expect(busySkip).toMatchObject({ ok: false, error: { details: { remoteCode: 'SERVER_SWITCH_BUSY' } } })
      releaseSwitch?.()

      const recovered = await firstSkip
      expect(recovered).toMatchObject({ ok: true })
      expect((recovered as { ok: true; value: { startupError?: unknown } }).value.startupError).toBeUndefined()
      const status = await handler('status', {}, signal())
      expect(status).toMatchObject({
        ok: true,
        value: {
          host: { deviceId: 'host-id' },
        },
      })
      expect((status as { ok: true; value: { startupError?: unknown } }).value.startupError).toBeUndefined()
      expect(await readFile(join(foreignRemote, 'access.json'), 'utf8')).toBe('{"owner":"third-party"}')

      const ownedHome = await temporaryDirectory()
      process.env.DSH_HOME = ownedHome
      await new IdentityStore({ directory: join(ownedHome, 'remote') }).loadOrCreate('Owned Host')
      const ownedRuntime = new PluginControlRuntime(
        resolveConfig({ serverUrl: 'https://dsh.r2049.cn', role: 'host' }),
        join(ownedHome, 'ds-harness-remote'),
        settingsBinding({ serverUrl: 'https://dsh.r2049.cn', role: 'host' }),
        undefined,
        undefined,
        switchServer,
        undefined,
        true,
      )
      ownedRuntime.setStartupFailure(initialError, { storageAvailable: false })
      const ownedHandler = register(ownedRuntime)
      await expect(ownedHandler('settings.legacyStorage.skip', {}, signal())).resolves.toMatchObject({
        ok: false,
        error: { details: { remoteCode: 'STORAGE_CONFLICT' } },
      })
      await expect(stat(join(ownedHome, 'ds-harness-remote'))).rejects.toMatchObject({ code: 'ENOENT' })
    } finally {
      if (originalDshHome === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = originalDshHome
    }
  })
})
function register(runtime: PluginControlRuntime) {
  let handler: ((endpoint: string, payload: unknown, signal: AbortSignal) => Promise<ControlResult<unknown>>) | undefined
  let channel: string | undefined
  runtime.register({
    rpc: {
      handle: (registeredChannel, next) => {
        channel = registeredChannel
        handler = next
        return async () => undefined
      },
    },
  } satisfies HostConnectionHandle)
  expect(channel).toBe(CONTROL_RPC_PREFIX)
  if (handler === undefined) throw new Error('control handler was not registered')
  return handler
}

function settingsBinding(initial: Config): PluginSettingsBinding {
  let value = structuredClone(initial)
  return {
    get: () => structuredClone(value),
    replace: async section => { value = structuredClone(section) },
  }
}

function signal(): AbortSignal { return new AbortController().signal }

function tokens(overrides: Partial<ReturnType<typeof baseTokens>> = {}) {
  return { ...baseTokens(), ...overrides }
}

function baseTokens() {
  return {
    accessToken: 'access-token-value',
    accessTokenExpiresAt: Date.now() + 600_000,
    refreshToken: 'refresh-token-value',
    refreshTokenExpiresAt: Date.now() + 86_400_000,
  }
}

function json(value: unknown): Response {
  return new Response(JSON.stringify(value), { status: 200, headers: { 'content-type': 'application/json' } })
}

async function temporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-remote-control-'))
  directories.push(directory)
  return directory
}
