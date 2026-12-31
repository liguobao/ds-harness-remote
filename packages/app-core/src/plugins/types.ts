export const WORKSPACE_PLUGIN_IDS = ['ds-bot', 'grind'] as const

export type WorkspacePluginId = typeof WORKSPACE_PLUGIN_IDS[number]

export type WorkspacePluginLayout = 'drawer-and-main' | 'standalone-main'

export type PluginReadiness =
  | 'ready'
  | 'disabled'
  | 'host-auth-required'
  | 'host-upgrade-required'
  | 'not-installed'
  | 'offline'

export type HostWorkspaceMode = 'agent' | `plugin:${WorkspacePluginId}`

export type DrawerMode = 'agent' | WorkspacePluginId

export interface WorkspacePluginMetadata {
  readonly id: WorkspacePluginId
  readonly packageName: string
  readonly packageAliases: readonly string[]
  readonly layout: WorkspacePluginLayout
  readonly supportsOffline: boolean
  readonly hasSettings: boolean
  readonly requiresHostAuth: boolean
  readonly installCommand: string
}

const WORKSPACE_PLUGIN_ID_SET = new Set<string>(WORKSPACE_PLUGIN_IDS)

export function isWorkspacePluginId(value: unknown): value is WorkspacePluginId {
  return typeof value === 'string' && WORKSPACE_PLUGIN_ID_SET.has(value)
}

/**
 * Normalize a persisted or runtime host workspace mode.
 * - `'bot'` migrates automatically to `'plugin:ds-bot'`.
 * - `'plugin:<known>'` stays intact.
 * - Any unknown/corrupt value falls back safely to `'agent'`.
 */
export function parseHostWorkspaceMode(value: unknown): HostWorkspaceMode {
  if (value === 'agent') return 'agent'
  if (value === 'bot') return 'plugin:ds-bot'
  if (typeof value === 'string' && value.startsWith('plugin:')) {
    const id = value.slice('plugin:'.length)
    if (isWorkspacePluginId(id)) return `plugin:${id}`
  }
  return 'agent'
}

export function pluginIdFromHostMode(mode: HostWorkspaceMode | string | undefined): WorkspacePluginId | undefined {
  const normalized = parseHostWorkspaceMode(mode)
  if (normalized === 'agent') return undefined
  return normalized.slice('plugin:'.length) as WorkspacePluginId
}

export function hostModeForPlugin(pluginId: WorkspacePluginId | undefined): HostWorkspaceMode {
  return pluginId === undefined ? 'agent' : `plugin:${pluginId}`
}

export function drawerModeFromHostMode(mode: HostWorkspaceMode | string | undefined): DrawerMode {
  return pluginIdFromHostMode(mode) ?? 'agent'
}
