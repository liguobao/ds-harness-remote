import { getPluginAccessStatus } from '@ds-harness-remote/client-core'
import type { RemotePluginAccessSummary, RemotePluginEffectiveStatus } from '@ds-harness-remote/protocol'
import { matchesPluginPackageName, WORKSPACE_PLUGIN_CATALOG } from './catalog'
import type {
  PluginReadiness,
  WorkspacePluginId,
  WorkspacePluginLayout,
  WorkspacePluginMetadata,
} from './types'

export interface PluginInventoryBundleLike {
  readonly name: string
  readonly enabled: boolean
  readonly available: boolean
}

export interface PluginReadinessContext {
  readonly connected: boolean
  readonly pluginAccess?: RemotePluginAccessSummary
  readonly cachedPluginAccess?: RemotePluginAccessSummary
  readonly pluginRouteSupported?: boolean
  readonly botStateLoaded?: boolean
  readonly inventoryBundles?: readonly PluginInventoryBundleLike[]
}

export interface ResolvedLauncherPlugin {
  readonly metadata: WorkspacePluginMetadata
  readonly readiness: PluginReadiness
  /** Cached online status when offline, or current online status when connected. */
  readonly effectiveCatalogStatus: RemotePluginEffectiveStatus | 'unknown'
  readonly installed: boolean
  readonly canEnableFromHost: boolean
}

const INSTALLED_SORT_RANK: Readonly<Record<PluginReadiness, number>> = {
  ready: 0,
  'host-auth-required': 1,
  disabled: 2,
  'host-upgrade-required': 3,
  offline: 4,
  'not-installed': 5,
}

export function resolvePluginReadiness(
  metadata: WorkspacePluginMetadata,
  context: PluginReadinessContext,
): PluginReadiness {
  if (!context.connected) return 'offline'

  // Modern Host advertises `pluginAccess` directly in `harness.transport.describe`.
  if (context.pluginAccess !== undefined) {
    return getPluginAccessStatus(context.pluginAccess, metadata.id)
  }

  // Legacy Host (no `pluginAccess` field):
  // - DS Bot retains legacy compatibility detection via `plugin.route.call` / inventory / loaded state.
  // - Grind explicitly requires upgrading the Host plugin.
  if (metadata.id === 'ds-bot') {
    if (context.botStateLoaded) return 'ready'
    const matchedBundle = context.inventoryBundles?.find(bundle => matchesPluginPackageName(metadata, bundle.name))
    if (matchedBundle !== undefined) {
      if (!matchedBundle.available) return 'not-installed'
      if (!matchedBundle.enabled) return 'disabled'
      return context.pluginRouteSupported ? 'ready' : 'host-upgrade-required'
    }
    return context.pluginRouteSupported ? 'ready' : 'host-upgrade-required'
  }

  return 'host-upgrade-required'
}

export function resolveLauncherPlugins(
  context: PluginReadinessContext,
  catalog: readonly WorkspacePluginMetadata[] = WORKSPACE_PLUGIN_CATALOG,
): ResolvedLauncherPlugin[] {
  return catalog.map(metadata => {
    const readiness = resolvePluginReadiness(metadata, context)
    const effectiveCatalogStatus: RemotePluginEffectiveStatus | 'unknown' = context.connected
      ? (readiness === 'offline' ? 'unknown' : readiness)
      : context.cachedPluginAccess !== undefined
        ? getPluginAccessStatus(context.cachedPluginAccess, metadata.id)
        : (metadata.id === 'ds-bot' && context.botStateLoaded ? 'ready' : 'unknown')

    const installed = context.connected
      ? readiness !== 'not-installed'
      : effectiveCatalogStatus !== 'not-installed'
        && (effectiveCatalogStatus !== 'unknown' || metadata.supportsOffline)

    const canEnableFromHost = context.connected && readiness === 'disabled'

    return {
      metadata,
      readiness,
      effectiveCatalogStatus,
      installed,
      canEnableFromHost,
    }
  })
}

export function partitionLauncherPlugins(
  resolved: readonly ResolvedLauncherPlugin[],
): {
  installed: ResolvedLauncherPlugin[]
  discoverable: ResolvedLauncherPlugin[]
} {
  const indexById = new Map<WorkspacePluginId, number>()
  resolved.forEach((entry, index) => indexById.set(entry.metadata.id, index))

  const installed: ResolvedLauncherPlugin[] = []
  const discoverable: ResolvedLauncherPlugin[] = []

  for (const entry of resolved) {
    if (entry.installed) installed.push(entry)
    else discoverable.push(entry)
  }

  installed.sort((a, b) => {
    const rankDelta = INSTALLED_SORT_RANK[a.readiness] - INSTALLED_SORT_RANK[b.readiness]
    if (rankDelta !== 0) return rankDelta
    return (indexById.get(a.metadata.id) ?? 0) - (indexById.get(b.metadata.id) ?? 0)
  })

  return { installed, discoverable }
}

export type PluginSwitchOutcome =
  | { readonly kind: 'show-install-guide'; readonly pluginId: WorkspacePluginId }
  | { readonly kind: 'blocked-offline'; readonly pluginId: WorkspacePluginId }
  | { readonly kind: 'commit-split'; readonly drawerMode: WorkspacePluginId; readonly activePluginId: WorkspacePluginId }
  | { readonly kind: 'commit-and-close-drawer'; readonly drawerMode: WorkspacePluginId; readonly activePluginId: WorkspacePluginId }
  | { readonly kind: 'switch-drawer-only'; readonly drawerMode: WorkspacePluginId }

/**
 * Pure state-machine transition for selecting a plugin from the launcher sheet.
 * - `not-installed` always reveals the install guide instead of switching modes.
 * - `offline` only enters plugins that explicitly support offline viewing (e.g. DS Bot).
 * - Wide `splitNav` commits both drawer and main workspace immediately.
 * - Single-pane `standalone-main` commits and closes the drawer immediately.
 * - Single-pane `drawer-and-main` switches only the drawer roster; the main pane
 *   commits once the user selects a concrete item inside that roster.
 */
export function resolvePluginSwitchOutcome(input: {
  readonly pluginId: WorkspacePluginId
  readonly layout: WorkspacePluginLayout
  readonly splitNav: boolean
  readonly readiness: PluginReadiness
  readonly supportsOffline: boolean
}): PluginSwitchOutcome {
  if (input.readiness === 'not-installed') {
    return { kind: 'show-install-guide', pluginId: input.pluginId }
  }
  if (input.readiness === 'offline' && !input.supportsOffline) {
    return { kind: 'blocked-offline', pluginId: input.pluginId }
  }
  if (input.splitNav) {
    return { kind: 'commit-split', drawerMode: input.pluginId, activePluginId: input.pluginId }
  }
  if (input.layout === 'standalone-main') {
    return { kind: 'commit-and-close-drawer', drawerMode: input.pluginId, activePluginId: input.pluginId }
  }
  return { kind: 'switch-drawer-only', drawerMode: input.pluginId }
}
