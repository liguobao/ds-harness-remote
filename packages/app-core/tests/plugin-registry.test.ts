import { describe, expect, it, vi } from 'vitest'
import type { RemotePluginAccessSummary } from '@ds-harness-remote/protocol'
import {
  drawerModeFromHostMode,
  hostModeForPlugin,
  parseHostWorkspaceMode,
  pluginIdFromHostMode,
} from '../src/plugins/types'
import {
  getWorkspacePluginMetadata,
  matchesPluginPackageName,
  WORKSPACE_PLUGIN_CATALOG,
} from '../src/plugins/catalog'
import {
  partitionLauncherPlugins,
  resolveLauncherPlugins,
  resolvePluginReadiness,
  resolvePluginSwitchOutcome,
} from '../src/plugins/readiness'
import { joinInventory, REMOTE_ADAPTED_PLUGINS } from '../src/services/plugin-inventory'
import {
  getCachedPluginAccess,
  saveHostMode,
  savePluginAccessSnapshot,
  useBrowseMemory,
} from '../src/services/browse-memory'

vi.mock('../src/state/store', () => ({
  requireProxy: vi.fn(),
}))

vi.mock('../src/services/storage', () => ({
  loadBrowseMemory: vi.fn(async () => ({})),
  saveBrowseMemory: vi.fn(async () => undefined),
}))

function makePluginAccess(
  entries: RemotePluginAccessSummary['plugins'],
): RemotePluginAccessSummary {
  return {
    plugins: entries,
  }
}

describe('HostWorkspaceMode parsing and backward compatibility', () => {
  it('migrates legacy bot mode and rejects unknown modes', () => {
    expect(parseHostWorkspaceMode('agent')).toBe('agent')
    expect(parseHostWorkspaceMode('bot')).toBe('plugin:ds-bot')
    expect(parseHostWorkspaceMode('plugin:ds-bot')).toBe('plugin:ds-bot')
    expect(parseHostWorkspaceMode('plugin:grind')).toBe('plugin:grind')
    expect(parseHostWorkspaceMode('plugin:unknown')).toBe('agent')
    expect(parseHostWorkspaceMode('__proto__')).toBe('agent')
    expect(parseHostWorkspaceMode(undefined)).toBe('agent')
    expect(parseHostWorkspaceMode(42)).toBe('agent')
  })

  it('maps between HostWorkspaceMode, WorkspacePluginId, and drawerMode', () => {
    expect(hostModeForPlugin('ds-bot')).toBe('plugin:ds-bot')
    expect(hostModeForPlugin('grind')).toBe('plugin:grind')
    expect(pluginIdFromHostMode('agent')).toBeUndefined()
    expect(pluginIdFromHostMode('plugin:ds-bot')).toBe('ds-bot')
    expect(pluginIdFromHostMode('plugin:grind')).toBe('grind')
    expect(drawerModeFromHostMode('agent')).toBe('agent')
    expect(drawerModeFromHostMode('plugin:ds-bot')).toBe('ds-bot')
    expect(drawerModeFromHostMode('plugin:grind')).toBe('grind')
  })

  it('normalizes legacy bot mode when persisting in browse-memory and caches pluginAccess snapshots', () => {
    const scope = 'https://relay.example.com::host-1'
    saveHostMode(scope, 'bot' as never)
    expect(useBrowseMemory.getState().hostModes[scope]).toBe('plugin:ds-bot')

    saveHostMode(scope, 'plugin:grind')
    expect(useBrowseMemory.getState().hostModes[scope]).toBe('plugin:grind')

    const snapshot = makePluginAccess([
      {
        id: 'ds-bot',
        installed: true,
        enabled: true,
        remoteEnabled: true,
        status: 'ready',
      },
      {
        id: 'grind',
        installed: true,
        enabled: true,
        remoteEnabled: false,
        status: 'host-auth-required',
        capability: 'plugin.grind.v1',
      },
    ])
    savePluginAccessSnapshot(scope, snapshot)
    expect(getCachedPluginAccess(scope)).toEqual(snapshot)
  })
})

describe('Plugin catalog & readiness resolution', () => {
  const dsBotMeta = getWorkspacePluginMetadata('ds-bot')!
  const grindMeta = getWorkspacePluginMetadata('grind')!

  it('matches canonical package names and legacy aliases', () => {
    expect(matchesPluginPackageName(dsBotMeta, 'ds-bot')).toBe(true)
    expect(matchesPluginPackageName(grindMeta, 'dsh-grind')).toBe(true)
    expect(matchesPluginPackageName(grindMeta, 'dsh-diagnostic-tutor')).toBe(true)
    expect(matchesPluginPackageName(grindMeta, 'other-pkg')).toBe(false)
  })

  it('uses modern Host pluginAccess directly when connected', () => {
    const pluginAccess = makePluginAccess([
      {
        id: 'ds-bot',
        installed: true,
        enabled: true,
        remoteEnabled: true,
        status: 'ready',
      },
      {
        id: 'grind',
        installed: true,
        enabled: true,
        remoteEnabled: false,
        status: 'host-auth-required',
      },
    ])

    expect(resolvePluginReadiness(dsBotMeta, { connected: true, pluginAccess })).toBe('ready')
    expect(resolvePluginReadiness(grindMeta, { connected: true, pluginAccess })).toBe('host-auth-required')
  })

  it('handles legacy Host without pluginAccess: DS Bot compat vs Grind host-upgrade-required', () => {
    expect(
      resolvePluginReadiness(dsBotMeta, { connected: true, pluginRouteSupported: true }),
    ).toBe('ready')
    expect(
      resolvePluginReadiness(dsBotMeta, { connected: true, botStateLoaded: true }),
    ).toBe('ready')
    expect(
      resolvePluginReadiness(dsBotMeta, {
        connected: true,
        pluginRouteSupported: true,
        inventoryBundles: [{ name: 'ds-bot', enabled: false, available: true }],
      }),
    ).toBe('disabled')
    expect(
      resolvePluginReadiness(dsBotMeta, {
        connected: true,
        pluginRouteSupported: false,
      }),
    ).toBe('host-upgrade-required')
    expect(
      resolvePluginReadiness(grindMeta, { connected: true, pluginRouteSupported: true }),
    ).toBe('host-upgrade-required')
  })

  it('resolves offline readiness and preserves installed vs discoverable via cached snapshot', () => {
    const cachedPluginAccess = makePluginAccess([
      {
        id: 'ds-bot',
        installed: true,
        enabled: true,
        remoteEnabled: true,
        status: 'ready',
      },
      {
        id: 'grind',
        installed: false,
        enabled: false,
        remoteEnabled: false,
        status: 'not-installed',
      },
    ])

    const resolved = resolveLauncherPlugins({
      connected: false,
      cachedPluginAccess,
    })
    const { installed, discoverable } = partitionLauncherPlugins(resolved)

    expect(installed.map(item => item.metadata.id)).toEqual(['ds-bot'])
    expect(installed[0]?.readiness).toBe('offline')
    expect(discoverable.map(item => item.metadata.id)).toEqual(['grind'])
    expect(discoverable[0]?.readiness).toBe('offline')
  })

  it('sorts installed plugins by readiness priority: ready > host-auth-required > disabled > host-upgrade-required > offline', () => {
    const customCatalog = [
      { ...grindMeta, id: 'grind' as const },
      { ...dsBotMeta, id: 'ds-bot' as const },
    ]
    const pluginAccess = makePluginAccess([
      {
        id: 'grind',
        installed: true,
        enabled: false,
        remoteEnabled: false,
        status: 'disabled',
      },
      {
        id: 'ds-bot',
        installed: true,
        enabled: true,
        remoteEnabled: true,
        status: 'ready',
      },
    ])

    const resolved = resolveLauncherPlugins({ connected: true, pluginAccess }, customCatalog)
    const { installed, discoverable } = partitionLauncherPlugins(resolved)

    expect(installed.map(item => `${item.metadata.id}:${item.readiness}`)).toEqual([
      'ds-bot:ready',
      'grind:disabled',
    ])
    expect(discoverable).toHaveLength(0)

    const authVsUpgrade = makePluginAccess([
      {
        id: 'grind',
        installed: true,
        enabled: false,
        remoteEnabled: false,
        status: 'disabled',
      },
      {
        id: 'ds-bot',
        installed: true,
        enabled: true,
        remoteEnabled: false,
        status: 'host-auth-required',
      },
    ])
    const sorted2 = partitionLauncherPlugins(
      resolveLauncherPlugins({ connected: true, pluginAccess: authVsUpgrade }, customCatalog),
    )
    expect(sorted2.installed.map(item => `${item.metadata.id}:${item.readiness}`)).toEqual([
      'ds-bot:host-auth-required',
      'grind:disabled',
    ])
  })

  it('registers both ds-bot and grind in the workspace plugin catalog', () => {
    expect(WORKSPACE_PLUGIN_CATALOG.map(p => p.id)).toEqual(['ds-bot', 'grind'])
  })
})

describe('Plugin switch state machine', () => {
  it('blocks not-installed with install guide and offline non-offline plugins', () => {
    expect(
      resolvePluginSwitchOutcome({
        pluginId: 'grind',
        layout: 'drawer-and-main',
        splitNav: false,
        readiness: 'not-installed',
        supportsOffline: false,
      }),
    ).toEqual({ kind: 'show-install-guide', pluginId: 'grind' })

    expect(
      resolvePluginSwitchOutcome({
        pluginId: 'grind',
        layout: 'drawer-and-main',
        splitNav: true,
        readiness: 'offline',
        supportsOffline: false,
      }),
    ).toEqual({ kind: 'blocked-offline', pluginId: 'grind' })

    expect(
      resolvePluginSwitchOutcome({
        pluginId: 'ds-bot',
        layout: 'drawer-and-main',
        splitNav: false,
        readiness: 'offline',
        supportsOffline: true,
      }),
    ).toEqual({ kind: 'switch-drawer-only', drawerMode: 'ds-bot' })
  })

  it('applies single-pane vs wide splitNav switching semantics', () => {
    expect(
      resolvePluginSwitchOutcome({
        pluginId: 'grind',
        layout: 'drawer-and-main',
        splitNav: false,
        readiness: 'ready',
        supportsOffline: false,
      }),
    ).toEqual({ kind: 'switch-drawer-only', drawerMode: 'grind' })

    expect(
      resolvePluginSwitchOutcome({
        pluginId: 'grind',
        layout: 'standalone-main',
        splitNav: false,
        readiness: 'ready',
        supportsOffline: false,
      }),
    ).toEqual({ kind: 'commit-and-close-drawer', drawerMode: 'grind', activePluginId: 'grind' })

    expect(
      resolvePluginSwitchOutcome({
        pluginId: 'grind',
        layout: 'drawer-and-main',
        splitNav: true,
        readiness: 'ready',
        supportsOffline: false,
      }),
    ).toEqual({ kind: 'commit-split', drawerMode: 'grind', activePluginId: 'grind' })
  })
})

describe('plugin-inventory remote roles and legacy alias matching', () => {
  it('assigns workspace vs inline roles to REMOTE_ADAPTED_PLUGINS', () => {
    expect(REMOTE_ADAPTED_PLUGINS['ds-bot']?.role).toBe('workspace')
    expect(REMOTE_ADAPTED_PLUGINS['dsh-grind']?.role).toBe('workspace')
    expect(REMOTE_ADAPTED_PLUGINS['dsh-grind']?.aliases).toContain('dsh-diagnostic-tutor')
    expect(REMOTE_ADAPTED_PLUGINS['@deepseek-ai/dsh-timeline']?.role).toBe('inline')
    expect(REMOTE_ADAPTED_PLUGINS['deepseek-harness-intelligent-ui']?.role).toBe('inline')
  })

  it('matches dsh-diagnostic-tutor alias without duplicating missing dsh-grind placeholder', () => {
    const joined = joinInventory(
      [
        {
          name: 'dsh-diagnostic-tutor',
          official: true,
          enabled: true,
          available: true,
          readOnly: false,
          rows: [],
        },
      ],
      [],
      { writable: true, namespaces: [] },
    )

    const grindEntries = joined.filter(
      bundle => bundle.name === 'dsh-grind' || bundle.name === 'dsh-diagnostic-tutor',
    )
    expect(grindEntries).toHaveLength(1)
    expect(grindEntries[0]?.name).toBe('dsh-diagnostic-tutor')
    expect(grindEntries[0]?.category).toBe('remote')
    expect(grindEntries[0]?.remoteRole).toBe('workspace')
    expect(grindEntries[0]?.available).toBe(true)
  })
})
