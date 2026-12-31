import { useMemo } from 'react'
import { compareAttentionItems, type AttentionStatus } from '@ds-harness-remote/protocol'
import { useAppStore } from '../../state/store'
import { selectCustomAcpBackends, selectKnownMember } from '../../state/store-state'
import { useAttentionStore } from '../../state/attention-store'
import { useBotTeamStore } from '../../state/bot-store'
import { useGrindStore } from '../../state/grind-store'
import { browseScope, useBrowseMemory } from '../../services/browse-memory'
import { useStoreGateSelector, type StoreGate } from '../../lib/gated-store'
import { pluginIdFromHostMode } from '../../plugins/types'
import type { AgentBackend, WorkspaceView } from '../../types'

export function isDrawerBackendAvailable(target: AgentBackend): boolean {
  switch (target) {
    case 'harness': return !useAppStore.getState().agentsOnly
    case 'codex': return useAppStore.getState().codexAvailable
    case 'cursor': return useAppStore.getState().cursorAvailable
    case 'antigravity': return useAppStore.getState().antigravityAvailable
    case 'pi': return useAppStore.getState().piAvailable
    case 'opencode': return useAppStore.getState().opencodeAvailable
    case 'claude': return useAppStore.getState().claudeAvailable
    case 'hermes': return useAppStore.getState().hermesAvailable
    case 'kimi': return useAppStore.getState().kimiAvailable
    case 'copilot': return useAppStore.getState().copilotAvailable
    default: return selectCustomAcpBackends(useAppStore.getState()).includes(target)
  }
}

export function useDrawerStore(gate: StoreGate, backend: AgentBackend) {
  const language = useStoreGateSelector(useAppStore, state => state.language, gate)
  const deviceId = useStoreGateSelector(useAppStore, state => state.selectedDevice?.deviceId, gate)
  const membershipLinkHidden = useStoreGateSelector(useAppStore, state => !!state.membershipLinkHiddenUntil || selectKnownMember(state), gate)
  const deviceName = useStoreGateSelector(useAppStore, state => state.selectedDevice?.name, gate)
  const platform = useStoreGateSelector(useAppStore, state => state.selectedDevice?.platform, gate)
  const connectionPhase = useStoreGateSelector(useAppStore, state => state.connection.phase, gate)
  const sessions = useStoreGateSelector(useAppStore, state => state.sessions, gate)
  const recentIds = useStoreGateSelector(useAppStore, state => state.currentWorkSessionIds, gate)
  const codexAvailable = useStoreGateSelector(useAppStore, state => state.codexAvailable, gate)
  const cursorAvailable = useStoreGateSelector(useAppStore, state => state.cursorAvailable, gate)
  const antigravityAvailable = useStoreGateSelector(useAppStore, state => state.antigravityAvailable, gate)
  const piAvailable = useStoreGateSelector(useAppStore, state => state.piAvailable, gate)
  const opencodeAvailable = useStoreGateSelector(useAppStore, state => state.opencodeAvailable, gate)
  const claudeAvailable = useStoreGateSelector(useAppStore, state => state.claudeAvailable, gate)
  const hermesAvailable = useStoreGateSelector(useAppStore, state => state.hermesAvailable, gate)
  const kimiAvailable = useStoreGateSelector(useAppStore, state => state.kimiAvailable, gate)
  const copilotAvailable = useStoreGateSelector(useAppStore, state => state.copilotAvailable, gate)
  const customAcpBackends = useStoreGateSelector(useAppStore, selectCustomAcpBackends, gate)
  const availableBackends = useStoreGateSelector(useAppStore, state => [
    !state.agentsOnly && 'harness', state.codexAvailable && 'codex', state.cursorAvailable && 'cursor',
    state.antigravityAvailable && 'antigravity', state.piAvailable && 'pi',
    state.opencodeAvailable && 'opencode', state.claudeAvailable && 'claude',
    state.hermesAvailable && 'hermes', state.kimiAvailable && 'kimi', state.copilotAvailable && 'copilot', ...selectCustomAcpBackends(state),
  ].filter(Boolean).join(','), gate)
  const attentionItems = useStoreGateSelector(useAttentionStore, state => state.items, gate)
  const hasTrustedHost = useStoreGateSelector(useAppStore, state => state.devices.some(d => d.trusted), gate)
  const lifecycles = useStoreGateSelector(useAppStore, state => state.sessionLifecycles, gate)
  const selected = useStoreGateSelector(useAppStore, state => state.selectedSession, gate)
  const archivedIds = useStoreGateSelector(useAppStore, state => state.archivedSessionIds, gate)
  const pinnedSessionIds = useStoreGateSelector(useAppStore, state => state.pinnedSessionIds, gate)
  const workspaces = useStoreGateSelector(useAppStore, state => state.workspaces, gate)
  const favoriteWorkspaces = useStoreGateSelector(useAppStore, state => state.favoriteWorkspaces, gate)
  const toggleFavoriteWorkspace = useStoreGateSelector(useAppStore, state => state.toggleFavoriteWorkspace, gate)
  const removeFavoriteWorkspace = useStoreGateSelector(useAppStore, state => state.removeFavoriteWorkspace, gate)
  const createWorkspace = useStoreGateSelector(useAppStore, state => state.workspaceCreate, gate)
  const renameWorkspace = useStoreGateSelector(useAppStore, state => state.workspaceRename, gate)
  const moveWorkspace = useStoreGateSelector(useAppStore, state => state.workspaceMove, gate)
  const deleteWorkspace = useStoreGateSelector(useAppStore, state => state.workspaceDelete, gate)
  const busy = useStoreGateSelector(useAppStore, state => state.busyAction, gate)
  const connected = useStoreGateSelector(useAppStore, state => state.connection.phase === 'connected', gate)
  const connectionError = useStoreGateSelector(useAppStore, state => state.connection.error, gate)
  const error = useStoreGateSelector(useAppStore, state => state.error, gate)
  const clearError = useStoreGateSelector(useAppStore, state => state.clearError, gate)
  const devicesRefreshing = useStoreGateSelector(useAppStore, state => state.refreshing, gate)
  const refreshDevices = useStoreGateSelector(useAppStore, state => state.refreshDevices, gate)
  const reconnect = useStoreGateSelector(useAppStore, state => state.reconnect, gate)
  const createSession = useStoreGateSelector(useAppStore, state => state.createSession, gate)
  const pinSession = useStoreGateSelector(useAppStore, state => state.pinSession, gate)
  const unpinSession = useStoreGateSelector(useAppStore, state => state.unpinSession, gate)
  const renameSession = useStoreGateSelector(useAppStore, state => state.renameSession, gate)
  const forkSession = useStoreGateSelector(useAppStore, state => state.forkSession, gate)
  const opencodeArchiveSupported = useStoreGateSelector(useAppStore, state => state.opencodeArchiveSupported, gate)
  const archiveSession = useStoreGateSelector(useAppStore, state => state.archiveSession, gate)
  const unarchiveSession = useStoreGateSelector(useAppStore, state => state.unarchiveSession, gate)
  const loadArchivedSessions = useStoreGateSelector(useAppStore, state => state.loadArchivedSessions, gate)
  const hostScope = useStoreGateSelector(useAppStore, browseScope, gate)
  const hostPluginAccess = useStoreGateSelector(useAppStore, state => state.hostPluginAccess, gate)
  const hostPluginRouteSupported = useStoreGateSelector(useAppStore, state => state.hostPluginRouteSupported, gate)
  const handoffOrigins = useStoreGateSelector(useBrowseMemory, state => state.handoffOrigins[hostScope], gate)
  const persistedPluginId = useStoreGateSelector(useBrowseMemory, state => pluginIdFromHostMode(state.hostModes[hostScope]), gate)
  const botTeamState = useStoreGateSelector(useBotTeamStore, state => state.state, gate)
  const grindPendingCount = useStoreGateSelector(useGrindStore, state => state.pendingCount, gate)

  const attentionStatusBySession = useMemo(() => {
    const map = new Map<string, AttentionStatus>()
    const sorted = [...attentionItems].sort(compareAttentionItems)
    for (const entry of sorted) {
      if (!map.has(entry.sessionId)) {
        map.set(entry.sessionId, entry.status)
      }
    }
    return map
  }, [attentionItems])

  const archivedSet = useMemo(() => new Set(archivedIds), [archivedIds])
  const pinnedSet = useMemo(() => new Set(pinnedSessionIds), [pinnedSessionIds])

  const agentsOnly = useStoreGateSelector(useAppStore, state => state.agentsOnly, gate)
  const backends = useMemo(() => [...new Set<AgentBackend>([
    ...availableBackends.split(',').filter(Boolean) as AgentBackend[],
    ...workspaces.map(workspace => workspace.backend ?? 'harness'),
    ...(selected ? [selected.backend ?? 'harness'] : []),
  ])].filter(id => !agentsOnly || id !== 'harness'), [availableBackends, workspaces, selected, agentsOnly])

  const backendWorkspaces = useMemo(
    () => workspaces.filter(workspace => (workspace.backend ?? 'harness') === backend),
    [workspaces, backend],
  )

  const backendWorkspaceById = useMemo(() => {
    const map = new Map<string, WorkspaceView>()
    for (const workspace of backendWorkspaces) map.set(workspace.workspaceId, workspace)
    return map
  }, [backendWorkspaces])

  const hostFavorites = useMemo(
    () => (deviceId ? favoriteWorkspaces.filter(fav => fav.deviceId === deviceId) : []),
    [deviceId, favoriteWorkspaces],
  )

  return {
    language,
    deviceId,
    membershipLinkHidden,
    deviceName,
    platform,
    connectionPhase,
    sessions,
    recentIds,
    codexAvailable,
    cursorAvailable,
    antigravityAvailable,
    piAvailable,
    opencodeAvailable,
    claudeAvailable,
    hermesAvailable,
    kimiAvailable,
    copilotAvailable,
    customAcpBackends,
    attentionStatusBySession,
    hasTrustedHost,
    lifecycles,
    selected,
    archivedIds,
    archivedSet,
    pinnedSet,
    workspaces,
    favoriteWorkspaces,
    toggleFavoriteWorkspace,
    removeFavoriteWorkspace,
    createWorkspace,
    renameWorkspace,
    moveWorkspace,
    deleteWorkspace,
    busy,
    connected,
    connectionError,
    error,
    clearError,
    devicesRefreshing,
    refreshDevices,
    reconnect,
    createSession,
    pinSession,
    unpinSession,
    renameSession,
    forkSession,
    opencodeArchiveSupported,
    archiveSession,
    unarchiveSession,
    loadArchivedSessions,
    hostScope,
    hostPluginAccess,
    hostPluginRouteSupported,
    handoffOrigins,
    persistedPluginId,
    botTeamState,
    grindPendingCount,
    backends,
    agentsOnly,
    backendWorkspaces,
    backendWorkspaceById,
    hostFavorites,
  }
}
