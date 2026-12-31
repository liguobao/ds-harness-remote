import type { WorkspacePluginId, WorkspacePluginMetadata } from './types'

export const WORKSPACE_PLUGIN_CATALOG: readonly WorkspacePluginMetadata[] = [
  {
    id: 'ds-bot',
    packageName: 'ds-bot',
    packageAliases: [],
    layout: 'drawer-and-main',
    supportsOffline: true,
    hasSettings: true,
    requiresHostAuth: false,
    installCommand: 'dsh plugin --profile web add -w ds-bot',
  },
  {
    id: 'grind',
    packageName: 'dsh-grind',
    packageAliases: ['dsh-diagnostic-tutor'],
    layout: 'drawer-and-main',
    supportsOffline: false,
    hasSettings: true,
    requiresHostAuth: true,
    installCommand: 'dsh plugin --profile web add -w dsh-grind',
  },
] as const

export const WORKSPACE_PLUGIN_METADATA_BY_ID: Readonly<Record<WorkspacePluginId, WorkspacePluginMetadata>> = {
  'ds-bot': WORKSPACE_PLUGIN_CATALOG[0]!,
  grind: WORKSPACE_PLUGIN_CATALOG[1]!,
}

export function getWorkspacePluginMetadata(id: WorkspacePluginId): WorkspacePluginMetadata {
  return WORKSPACE_PLUGIN_METADATA_BY_ID[id]
}

export function matchesPluginPackageName(meta: WorkspacePluginMetadata, packageName: string): boolean {
  return meta.packageName === packageName || meta.packageAliases.includes(packageName)
}
