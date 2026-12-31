import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ActivityIndicator, Keyboard, Pressable, RefreshControl, SectionList, Text, View } from 'react-native'
import { triggerLightHaptic } from '../../ui/haptics'
import { Star, X } from 'lucide-react-native'
import { useAppStore } from '../../state/store'
import { dispatchSessionCatalogCommand } from '../../state/session-catalog-commands'
import { isKnownBotSessionId, useBotTeamStore } from '../../state/bot-store'
import { useGrindStore } from '../../state/grind-store'
import type { AgentBackend, RemoteSession, WorkspaceView } from '../../types'
import { strings } from '../../locales/i18n'
import { Alert } from '../../ui/alert'
import { ErrorBanner, GroupCard, GroupRow, SectionTitle } from '../../ui/components'
import { DEFAULT_BRAND_HEADER_HEIGHT, resolveDrawerHeaderMenuAnchor } from '../../ui/home-menu-geometry'
import { spacing } from '../../ui/theme'
import { useTheme } from '../../ui/theme-context'
import { useThemedStyles } from '../../ui/use-themed-styles'
import { DRAWER_FULL_CONTENT_MAX_WIDTH } from '../../ui/responsive'
import { useReduceMotion } from '../../ui/use-reduce-motion'
import { browseStatus } from '../../lib/backend-groups'
import { harnessDisplayName } from '../../lib/handoff-preview'
import { isAcpManagedBackend } from '../../lib/workspace-key'
import { browseScope, getCachedPluginAccess, saveHostMode } from '../../services/browse-memory'
import { confirmInboundShareSessionIfPicking } from '../../services/inbound-share'
import { saveWorkspaceBackend } from '../../services/storage'
import { ExtensionsLauncherSheet } from '../../plugins/extensions-launcher-sheet'
import { resolvePluginReadiness, type PluginSwitchOutcome } from '../../plugins/readiness'
import { getAggregatedPendingCount, getWorkspacePlugin } from '../../plugins/registry'
import { hostModeForPlugin, type DrawerMode, type WorkspacePluginId } from '../../plugins/types'
import { resolveSessionDisplayTitle, resolveSessionHandoffBadge } from '../session-title'
import { DrawerBrandHeader, DrawerHostFooter, DrawerWorkspacesToolbar } from './drawer-chrome'
import { DrawerModals } from './drawer-modals'
import { buildDrawerSections, filterDrawerSessions, formatRelativeTime } from './drawer-sections'
import { SessionListRow } from './session-list-row'
import { createStyles } from './styles'
import { EMPTY_SECTIONS, SESSION_PAGE_SIZE, type DrawerSection, type HostSessionsDrawerBodyProps } from './types'
import { useDrawerDragReorder } from './use-drawer-drag-reorder'
import { useBodySearch } from './use-body-search'
import { useDrawerOverlays } from './use-drawer-overlays'
import { useDrawerPreferences } from './use-drawer-preferences'
import { isDrawerBackendAvailable, useDrawerStore } from './use-drawer-store'
import { ViewConfigPopover } from './view-config-popover'
import { WorkspaceSectionFooter, WorkspaceSectionHeader } from './workspace-section-chrome'

const sessionKeyExtractor = (item: RemoteSession) => item.sessionId

function confirmShareForCreatedSession() {
  const selected = useAppStore.getState().selectedSession
  if (selected === undefined) return
  confirmInboundShareSessionIfPicking(selected.sessionId, useAppStore.getState().selectedDevice?.deviceId)
}

export const HostSessionsDrawerBody = memo(function HostSessionsDrawerBody({
  visible,
  animateVisible = visible,
  inline,
  hasBottomInset,
  errorBannerVisible,
  gate,
  fullWidthCentered,
  screenWidth,
  drawerWidth,
  insetsLeft,
  insetsRight,
  topInset,
  activePluginId,
  onClose,
  onOpenDeviceInfo,
  onSelect,
  onHandoffSession,
  onOpenAutomationTasks,
  onOpenPlugins,
  onOpenHostSwitcher,
  onOpenAttentionInbox,
  onOpenSettings,
  onOpenAbout,
  onActivePluginChange,
  onSelectPluginItem,
  onOpenPluginSettings,
  smoothClose,
  releaseFreeze,
  resetRef,
  backOverlayRef,
  dragActiveRef,
  onActiveDrawerPluginChange,
}: HostSessionsDrawerBodyProps) {
  const [backend, setBackend] = useState<AgentBackend>(
    () => useAppStore.getState().selectedSession?.backend ?? useAppStore.getState().workspaceCatalog?.backend ?? 'harness',
  )
  const store = useDrawerStore(gate, backend)
  const prefs = useDrawerPreferences(store.deviceId, store.hostScope)
  const {
    loadArchivedSessions,
    refreshDevices,
    createSession,
    renameSession,
    deleteWorkspace,
  } = store
  const { markWorkspaceExpanded } = prefs

  const effectiveActivePluginId = activePluginId ?? store.persistedPluginId
  const [drawerMode, setDrawerMode] = useState<DrawerMode>(effectiveActivePluginId ?? 'agent')
  const [extensionsOpen, setExtensionsOpen] = useState(false)
  const reduceMotion = useReduceMotion()
  const [refreshing, setRefreshing] = useState(false)
  const [visibleCounts, setVisibleCounts] = useState<Record<string, number>>({})
  const toolbarRef = useRef<View>(null)
  const containerRef = useRef<View>(null)
  const footerToolbarRef = useRef<View>(null)
  const [footerAnchor, setFooterAnchor] = useState<{ left: number; top: number; width: number }>()
  const [brandHeaderHeight, setBrandHeaderHeight] = useState(DEFAULT_BRAND_HEADER_HEIGHT)

  const overlays = useDrawerOverlays({
    searchScope: JSON.stringify([store.hostScope, store.deviceId, backend]),
    connected: store.connected,
    reduceMotion,
    containerRef,
    toolbarRef,
    backOverlayRef,
  })
  const {
    clearTransientOverlays,
    harnessPickerActions,
    setHarnessPickerOpen,
    setRenaming,
    setRenameError,
    setRenameTarget,
    setWorkspaceActionTarget,
    setMenuSession,
    setWorkspaceActionsEverOpened,
    setAppMenuOpen,
  } = overlays

  const { colors, scheme } = useTheme()
  const styles = useThemedStyles(createStyles)

  useEffect(() => {
    setDrawerMode(effectiveActivePluginId ?? 'agent')
  }, [effectiveActivePluginId, store.hostScope])

  useEffect(() => {
    onActiveDrawerPluginChange(drawerMode === 'agent' ? undefined : drawerMode)
  }, [drawerMode, onActiveDrawerPluginChange])

  useEffect(() => {
    setBackend(store.selected?.backend ?? useAppStore.getState().workspaceCatalog?.backend ?? 'harness')
    setVisibleCounts({})
  }, [store.deviceId, store.selected?.backend])

  useEffect(() => {
    if (!store.connected) return
    if (store.agentsOnly && backend === 'harness') {
      if (store.backends[0]) setBackend(store.backends[0])
      return
    }
    void dispatchSessionCatalogCommand({ type: 'refresh-catalog', backend })
  }, [backend, store.connected, store.deviceId, store.agentsOnly, store.backends[0]])

  useEffect(() => {
    if (store.connected && !store.agentsOnly && backend === 'harness' && (prefs.filterMode === 'all' || prefs.filterMode === 'archivedOnly') && store.archivedIds.length > 0) {
      void loadArchivedSessions?.()
    }
  }, [store.connected, store.agentsOnly, backend, prefs.filterMode, store.archivedIds, loadArchivedSessions])

  const handleBackToAgent = useCallback(() => {
    setDrawerMode('agent')
    if (inline) {
      saveHostMode(store.hostScope, 'agent')
      onActivePluginChange?.(undefined)
    }
  }, [inline, store.hostScope, onActivePluginChange])

  const activateAgentMode = useCallback(() => {
    setDrawerMode('agent')
    saveHostMode(store.hostScope, 'agent')
    onActivePluginChange?.(undefined)
  }, [store.hostScope, onActivePluginChange])

  const handlePluginSwitchOutcome = useCallback((outcome: PluginSwitchOutcome) => {
    if (outcome.kind === 'commit-split') {
      setDrawerMode(outcome.drawerMode)
      saveHostMode(store.hostScope, hostModeForPlugin(outcome.activePluginId))
      onActivePluginChange?.(outcome.activePluginId)
      return
    }
    if (outcome.kind === 'commit-and-close-drawer') {
      setDrawerMode(outcome.drawerMode)
      saveHostMode(store.hostScope, hostModeForPlugin(outcome.activePluginId))
      onActivePluginChange?.(outcome.activePluginId)
      if (!inline) {
        overlays.clearTransientOverlays()
        smoothClose(true, true)
      }
      return
    }
    if (outcome.kind === 'switch-drawer-only') {
      setDrawerMode(outcome.drawerMode)
    }
  }, [inline, overlays, smoothClose, store.hostScope, onActivePluginChange])

  const body = useBodySearch(
    overlays.showSearch && drawerMode === 'agent' && backend === 'harness' ? overlays.searchQuery : '',
    store.hostScope, store.deviceId, store.connected,
  )
  const bodyHits = useMemo(() => new Map(body.result?.items.map(hit => [hit.sessionId, hit.snippet])), [body.result])
  const matchingIds = useMemo(() => {
    const q = overlays.searchQuery.trim().toLowerCase()
    if (!q) return undefined
    const ids = new Set(bodyHits.keys())
    for (const workspace of store.backendWorkspaces) {
      if (workspace.title.toLowerCase().includes(q) || workspace.path.toLowerCase().includes(q)) {
        for (const id of workspace.sessionIds) ids.add(id)
      }
    }
    return ids
  }, [bodyHits, overlays.searchQuery, store.backendWorkspaces])

  const matches = useMemo(
    () => filterDrawerSessions({
      matchingIds,
      sessions: store.sessions,
      selected: store.selected,
      backend,
      archivedSet: store.archivedSet,
      filterMode: prefs.filterMode,
      searchQuery: overlays.searchQuery,
      orderBy: prefs.orderBy,
      handoffOrigins: store.handoffOrigins,
      isBotSession: sessionId => isKnownBotSessionId(sessionId, store.botTeamState, store.hostScope),
    }),
    [matchingIds, store.sessions, store.selected, backend, store.archivedSet, prefs.filterMode, overlays.searchQuery, prefs.orderBy, store.botTeamState, store.hostScope, store.handoffOrigins],
  )

  const filteredSessions = useMemo(() => bodyHits.size === 0 ? matches
    : matches.filter(item => !bodyHits.has(item.sessionId)), [matches, bodyHits])
  const allSessionsTitle = strings.sessions.allSessions
  const recentTitle = strings.comfort.recent
  const sections = useMemo<DrawerSection[]>(
    () => buildDrawerSections({
      groupBy: prefs.groupBy,
      backend,
      backendWorkspaces: store.backendWorkspaces,
      filteredSessions,
      recentIds: store.recentIds,
      selected: store.selected,
      expandedWorkspaces: prefs.expandedWorkspaces,
      visibleCounts,
      pinnedSet: store.pinnedSet,
      archivedSet: store.archivedSet,
      orderBy: prefs.orderBy,
      manualOrders: prefs.manualOrders,
      searchQuery: overlays.searchQuery,
      allSessionsTitle,
      recentTitle,
    }),
    [
      prefs.groupBy,
      store.backendWorkspaces,
      backend,
      filteredSessions,
      store.recentIds,
      store.selected,
      prefs.expandedWorkspaces,
      visibleCounts,
      allSessionsTitle,
      recentTitle,
      store.pinnedSet,
      store.archivedSet,
      prefs.orderBy,
      prefs.manualOrders,
      overlays.searchQuery,
    ],
  )

  const {
    dragState,
    setDragState,
    justDraggedRef,
    handleRowLongPress,
    handleRowTouchStart,
    handleRowTouchMove,
    handleRowTouchEnd,
    handleRowTouchCancel,
  } = useDrawerDragReorder({
    dragActiveRef,
    searchQuery: overlays.searchQuery,
    sections,
    pinnedSet: store.pinnedSet,
    archivedSet: store.archivedSet,
    sessions: store.sessions,
    backend,
    groupBy: prefs.groupBy,
    backendWorkspaces: store.backendWorkspaces,
    orderBy: prefs.orderBy,
    manualOrders: prefs.manualOrders,
    updateManualOrders: prefs.updateManualOrders,
    onOpenMenu: setMenuSession,
  })

  resetRef.current = () => {
    overlays.resetOverlays()
    setDragState(null)
  }

  useEffect(() => () => {
    resetRef.current = undefined
  }, [resetRef])

  const closeDrawer = useCallback(() => {
    clearTransientOverlays()
    onClose()
  }, [onClose, clearTransientOverlays])

  const handleSelectHarness = useCallback((target: AgentBackend) => {
    if (!isDrawerBackendAvailable(target)) {
      harnessPickerActions.run(() => setHarnessPickerOpen(false), () => Alert.alert(
        strings.common.unavailable,
        strings.sessions.backendUnavailable(harnessDisplayName(target)),
      ))
      return
    }
    setHarnessPickerOpen(false)
    setBackend(target)
    setVisibleCounts({})
    if (store.deviceId !== undefined) {
      void saveWorkspaceBackend(store.deviceId, target)
    }
  }, [harnessPickerActions, setHarnessPickerOpen, store.deviceId])

  const handleRefresh = useCallback(async () => {
    if (refreshing || store.busy !== undefined) return
    if (!store.connected) {
      if (!store.devicesRefreshing) await refreshDevices('force')
      return
    }
    setRefreshing(true)
    try {
      if (drawerMode === 'ds-bot') {
        await useBotTeamStore.getState().refresh(true)
      } else if (drawerMode !== 'agent') {
        await useAppStore.getState().refreshPluginAccess()
      } else {
        await dispatchSessionCatalogCommand({ type: 'refresh-catalog', backend })
      }
    } finally {
      setRefreshing(false)
    }
  }, [refreshing, store.busy, store.connected, store.devicesRefreshing, refreshDevices, drawerMode, backend])

  const handleCreateSessionInWorkspace = useCallback(async (workspace: WorkspaceView) => {
    const targetBackend = workspace.backend ?? backend
    const created = await createSession(workspace.workspaceId, targetBackend)
    if (created) {
      confirmShareForCreatedSession()
      activateAgentMode()
      if (!inline) closeDrawer()
    }
  }, [backend, createSession, activateAgentMode, inline, closeDrawer])

  const handleOpenFavorite = useCallback(async (workspaceId: string, favBackend: AgentBackend) => {
    if (favBackend !== backend) {
      setBackend(favBackend)
      if (store.deviceId !== undefined) void saveWorkspaceBackend(store.deviceId, favBackend)
    }
    const matchedWs = store.workspaces.find(w => w.workspaceId === workspaceId && (w.backend ?? 'harness') === favBackend)
    if (matchedWs) {
      const wsSessions = store.sessions
        .filter(s => (s.backend ?? 'harness') === favBackend && matchedWs.sessionIds.includes(s.sessionId) && !store.archivedIds.includes(s.sessionId))
        .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
      if (wsSessions[0]) {
        activateAgentMode()
        if (!inline) gate.setActive(false)
        try {
          await onSelect(wsSessions[0])
          if (!inline) closeDrawer()
        } finally {
          if (!inline) releaseFreeze()
        }
        return
      }
    }
    const created = await createSession(workspaceId, favBackend)
    if (created) {
      confirmShareForCreatedSession()
      activateAgentMode()
      if (!inline) closeDrawer()
    }
  }, [backend, store.deviceId, store.workspaces, store.sessions, store.archivedIds, createSession, activateAgentMode, inline, gate, onSelect, closeDrawer, releaseFreeze])

  const handleWorkspaceCreated = useCallback((workspace: WorkspaceView) => {
    const expectedDeviceId = store.deviceId
    if (useAppStore.getState().selectedDevice?.deviceId !== expectedDeviceId) return
    const nextBackend = workspace.backend ?? 'harness'
    setBackend(nextBackend)
    if (expectedDeviceId !== undefined) void saveWorkspaceBackend(expectedDeviceId, nextBackend)
    markWorkspaceExpanded(expectedDeviceId, `workspace:${nextBackend}:${workspace.workspaceId}`)
    const latestSession = [...useAppStore.getState().sessions]
      .filter(item => workspace.sessionIds.includes(item.sessionId) && !useAppStore.getState().archivedSessionIds.includes(item.sessionId))
      .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))[0]
    if (latestSession !== undefined) {
      if (!inline) gate.setActive(false)
      let pending: Promise<void> | undefined
      try {
        pending = onSelect(latestSession)
      } catch {
        if (!inline) releaseFreeze()
        return
      }
      void Promise.resolve(pending)
        .then(() => {
          if (useAppStore.getState().selectedDevice?.deviceId === expectedDeviceId) closeDrawer()
        })
        .catch(() => undefined)
        .finally(() => {
          if (!inline) releaseFreeze()
        })
      return
    }
    void createSession(workspace.workspaceId, nextBackend).then(ok => {
      if (ok && useAppStore.getState().selectedDevice?.deviceId === expectedDeviceId) {
        confirmShareForCreatedSession()
        activateAgentMode()
        closeDrawer()
      }
    })
  }, [store.deviceId, markWorkspaceExpanded, createSession, inline, gate, onSelect, releaseFreeze, closeDrawer, activateAgentMode])

  const handleConfirmRename = useCallback(async () => {
    if (overlays.renaming || !overlays.renameDraft.trim() || !overlays.renameTarget) return
    const target = overlays.renameTarget
    setRenaming(true)
    setRenameError(null)
    try {
      const ok = await renameSession(target.sessionId, overlays.renameDraft.trim(), target.backend)
      if (ok) {
        setRenameTarget(null)
        setRenameError(null)
      } else {
        setRenameError(strings.sessions.renameFailed)
      }
    } finally {
      setRenaming(false)
    }
  }, [overlays.renaming, overlays.renameDraft, overlays.renameTarget, setRenaming, setRenameError, setRenameTarget, renameSession])

  const confirmDeleteWorkspace = useCallback((target: WorkspaceView) => {
    Alert.alert(
      strings.workspaces.deleteTitle(target.title),
      strings.workspaces.deleteBody,
      [
        { text: strings.common.cancel, style: 'cancel' },
        {
          text: strings.workspaces.delete,
          style: 'destructive',
          onPress: () => {
            setWorkspaceActionTarget(undefined)
            void deleteWorkspace(target.workspaceId)
          },
        },
      ],
      // Keep the actions sheet mounted while the confirmation is open: closing
      // one Modal window while another fades in flickers on Android.
      { onDismiss: () => setWorkspaceActionTarget(undefined) },
    )
  }, [setWorkspaceActionTarget, deleteWorkspace])

  const actionCallbacksRef = useRef({
    dragState,
    activePluginId,
    onSelect,
    toggleWorkspace: prefs.toggleWorkspace,
    handleCreateSessionInWorkspace,
    handleRefresh,
    handleOpenFavorite,
    removeFavoriteWorkspace: store.removeFavoriteWorkspace,
  })
  actionCallbacksRef.current = {
    dragState,
    activePluginId,
    onSelect,
    toggleWorkspace: prefs.toggleWorkspace,
    handleCreateSessionInWorkspace,
    handleRefresh,
    handleOpenFavorite,
    removeFavoriteWorkspace: store.removeFavoriteWorkspace,
  }

  const handleRowPress = useCallback((item: RemoteSession, isSelected: boolean, bodyMatch?: { query: string; snippet: string }) => {
    const ctx = actionCallbacksRef.current
    if (justDraggedRef.current || ctx.dragState !== null) return
    if (!bodyMatch && isSelected && ctx.activePluginId === undefined) {
      if (inline) {
        closeDrawer()
      } else {
        smoothClose(true, true)
      }
      return
    }
    if (!inline) gate.setActive(false)
    let pending: Promise<void> | undefined
    try {
      pending = ctx.onSelect(item, bodyMatch)
    } catch {
      if (!inline) releaseFreeze()
      return
    }
    void Promise.resolve(pending)
      .catch(() => undefined)
      .finally(() => {
        if (!inline) releaseFreeze()
      })
  }, [justDraggedRef, inline, gate, closeDrawer, smoothClose, releaseFreeze])

  const handleRowMorePress = useCallback((item: RemoteSession) => {
    setMenuSession(item)
  }, [setMenuSession])

  const handleToggleWorkspace = useCallback((sectionId: string) => {
    actionCallbacksRef.current.toggleWorkspace(sectionId)
  }, [])

  const handleWorkspaceLongPress = useCallback((workspace: WorkspaceView) => {
    triggerLightHaptic()
    setWorkspaceActionsEverOpened(true)
    setWorkspaceActionTarget(workspace)
  }, [setWorkspaceActionsEverOpened, setWorkspaceActionTarget])

  const handleWorkspaceCreateSession = useCallback((workspace: WorkspaceView) => {
    void actionCallbacksRef.current.handleCreateSessionInWorkspace(workspace)
  }, [])

  const handleShowMoreSessions = useCallback((countKey: string) => {
    setVisibleCounts(c => ({ ...c, [countKey]: (c[countKey] ?? SESSION_PAGE_SIZE) + SESSION_PAGE_SIZE }))
  }, [])

  const handleRefreshStable = useCallback(() => {
    void actionCallbacksRef.current.handleRefresh()
  }, [])

  const isListRefreshing = store.connected ? refreshing : store.devicesRefreshing
  const listRefreshControl = useMemo(
    () => (
      <RefreshControl
        refreshing={isListRefreshing}
        onRefresh={handleRefreshStable}
        tintColor={colors.muted}
        colors={[colors.muted]}
      />
    ),
    [isListRefreshing, handleRefreshStable, colors.muted],
  )

  const favoritesTitle = strings.devices.favorites
  const formatRemoveFavorite = strings.devices.removeFavorite
  const bodyRows = useMemo(() => bodyHits.size ? new Map(matches.map(item => [item.sessionId, item])) : undefined,
    [bodyHits, matches])
  const bodySearchHeader = body.pending ? (
    <ActivityIndicator color={colors.muted} />
  ) : !body.result ? (
    <Text style={styles.searchStatus}>{strings.sessions.searchBodyUnavailable}</Text>
  ) : (
    <>
      {matches.length === 0 && <Text style={styles.searchStatus}>{strings.chat.searchNoResults}</Text>}
      {matches.length > filteredSessions.length && <View style={styles.searchStatus}><SectionTitle>{strings.sessions.searchBody}</SectionTitle></View>}
      {Array.from(bodyHits, ([sessionId, snippet]) => {
        const target = bodyRows?.get(sessionId)
        if (!target) return null
        return (
          <Pressable key={sessionId} accessibilityRole="button" style={({ pressed }) => [styles.searchResult, pressed && styles.pressedBg]}
            onPress={() => {
              const current = useAppStore.getState()
              if (current.connection.phase !== 'connected' || current.selectedDevice?.deviceId !== store.deviceId
                || browseScope(current) !== store.hostScope) return
              Keyboard.dismiss()
              handleRowPress(target, false, { query: body.query, snippet })
            }}>
            <Text numberOfLines={1} style={{ color: colors.ink }}>{target.title || sessionId}</Text>
            {!!snippet && <Text numberOfLines={3} style={{ color: colors.muted }}>{snippet}</Text>}
          </Pressable>
        )
      })}
      {body.result.hasMore && <Text style={styles.searchStatus}>{strings.sessions.searchBodyRefine}</Text>}
    </>
  )

  const listHeaderComponent = useMemo(
    () =>
      store.hostFavorites.length > 0 ? (
        <View style={styles.favoritesWrap}>
          <SectionTitle>{favoritesTitle}</SectionTitle>
          <GroupCard>
            {store.hostFavorites.map((fav, idx) => (
              <GroupRow
                key={fav.key}
                first={idx === 0}
                icon={Star}
                label={fav.title}
                detail={fav.path || undefined}
                onPress={() => void actionCallbacksRef.current.handleOpenFavorite(fav.workspaceId, fav.backend)}
                accessory={
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={formatRemoveFavorite(fav.title)}
                    hitSlop={8}
                    onPress={e => {
                      e.stopPropagation()
                      void actionCallbacksRef.current.removeFavoriteWorkspace(fav.deviceId, fav.key)
                    }}
                    style={styles.workspaceSmallBtn}
                  >
                    <X size={14} color={colors.muted} />
                  </Pressable>
                }
              />
            ))}
          </GroupCard>
        </View>
      ) : null,
    [store.hostFavorites, favoritesTitle, formatRemoveFavorite, styles, colors.muted],
  )

  const loadingLabel = strings.workspaces.loading
  const listEmptyComponent = useMemo(
    () => (prefs.groupsReady ? null : <ActivityIndicator color={colors.muted} accessibilityLabel={loadingLabel} />),
    [prefs.groupsReady, loadingLabel, colors.muted],
  )

  const renderSectionHeader = useCallback(
    ({ section }: { section: DrawerSection }) => {
      if (prefs.groupBy === 'list' || !section.title) return null
      const matchedWorkspace = section.workspaceId && section.workspaceId !== 'default'
        ? store.backendWorkspaceById.get(section.workspaceId)
        : undefined
      return (
        <WorkspaceSectionHeader
          sectionId={section.id}
          title={section.title}
          total={section.total}
          expanded={section.expanded}
          hasItems={section.expanded && section.data.length > 0}
          depth={section.depth ?? 0}
          workspace={matchedWorkspace}
          language={store.language}
          styles={styles}
          colors={colors}
          onToggle={handleToggleWorkspace}
          onLongPress={handleWorkspaceLongPress}
          onCreateSession={handleWorkspaceCreateSession}
        />
      )
    },
    [prefs.groupBy, store.backendWorkspaceById, store.language, styles, colors, handleToggleWorkspace, handleWorkspaceLongPress, handleWorkspaceCreateSession],
  )

  const renderSectionFooter = useCallback(
    ({ section }: { section: DrawerSection }) => {
      if (prefs.groupBy === 'list' || !section.expanded || section.hasMoreFooter === false || section.data.length >= section.total) return null
      const countKey = section.workspaceId ? `workspace:${backend}:${section.workspaceId}` : section.id
      return (
        <WorkspaceSectionFooter
          countKey={countKey}
          remaining={section.total - section.data.length}
          depth={section.depth ?? 0}
          language={store.language}
          styles={styles}
          onShowMore={handleShowMoreSessions}
        />
      )
    },
    [prefs.groupBy, backend, store.language, styles, handleShowMoreSessions],
  )

  const selectedSessionId = store.selected?.sessionId
  const animateRunning = animateVisible && !reduceMotion
  const renderItem = useCallback(
    ({ item, section, index }: { item: RemoteSession; section: DrawerSection; index: number }) => {
      const activeDrag = dragState
      const isSelected = item.sessionId === selectedSessionId && !section.id.startsWith('recent:')
      const hasFooter = prefs.groupBy !== 'list' && section.expanded && section.hasMoreFooter !== false && section.data.length < section.total
      const isHarness = (item.backend ?? 'harness') === 'harness'
      const canPin = isHarness || isAcpManagedBackend(item.backend ?? 'harness')
      const isPinned = canPin && store.pinnedSet.has(item.sessionId) && !store.archivedSet.has(item.sessionId)
      const isDragging = activeDrag?.sessionId === item.sessionId && activeDrag.sectionId === section.id
      const isDragTarget = activeDrag !== null && activeDrag.sectionId === section.id && activeDrag.overIndex === index && !isDragging && isPinned === activeDrag.isPinned
      const handoffBadge = resolveSessionHandoffBadge(item, store.handoffOrigins?.[item.sessionId])
      const displayTitle = resolveSessionDisplayTitle(item, handoffBadge?.origin) ?? strings.sessions.untitled
      const handoffSourceLabel = handoffBadge === undefined
        ? undefined
        : handoffBadge.sourceBackend !== undefined ? harnessDisplayName(handoffBadge.sourceBackend) : ''
      const attentionStatus = store.attentionStatusBySession.get(item.sessionId)
        ?? (browseStatus(item, store.lifecycles[item.sessionId]) === 'running' ? 'running' : undefined)

      return (
        <SessionListRow
          item={item}
          displayTitle={displayTitle}
          handoffSourceLabel={handoffSourceLabel}
          sectionId={section.id}
          accountKey={section.workspaceId ? `workspace:${backend}:${section.workspaceId}` : section.id}
          index={index}
          isSelected={isSelected}
          outlinedGroup={prefs.groupBy !== 'list' && colors.outlineWidth > 0}
          isFirstInCard={index === 0 && (prefs.groupBy === 'list' || (!section.title && colors.outlineWidth > 0))}
          isLastInCard={index === section.data.length - 1 && !hasFooter}
          attentionStatus={attentionStatus}
          animateRunning={attentionStatus === 'running' && animateRunning}
          scheme={scheme}
          isPinned={isPinned}
          isArchived={isHarness && store.archivedSet.has(item.sessionId)}
          depth={section.depth ?? 0}
          isDragging={isDragging}
          dropAbove={isDragTarget && activeDrag.fromIndex > index}
          dropBelow={isDragTarget && activeDrag.fromIndex < index}
          timeStr={formatRelativeTime(item.updatedAt)}
          language={store.language}
          styles={styles}
          colors={colors}
          onPress={handleRowPress}
          onLongPress={handleRowLongPress}
          onTouchStart={handleRowTouchStart}
          onTouchMove={handleRowTouchMove}
          onTouchEnd={handleRowTouchEnd}
          onTouchCancel={handleRowTouchCancel}
          onMorePress={handleRowMorePress}
        />
      )
    },
    [
      store.attentionStatusBySession,
      animateRunning,
      scheme,
      selectedSessionId,
      prefs.groupBy,
      store.lifecycles,
      store.pinnedSet,
      store.archivedSet,
      backend,
      store.handoffOrigins,
      dragState,
      store.language,
      styles,
      colors,
      handleRowPress,
      handleRowLongPress,
      handleRowTouchStart,
      handleRowTouchMove,
      handleRowTouchEnd,
      handleRowTouchCancel,
      handleRowMorePress,
    ],
  )

  const measureMenuAnchor = useCallback((open = false) => {
    footerToolbarRef.current?.measureInWindow((left, top, width) => {
      if (width <= 0) return
      setFooterAnchor({ left, top, width })
      if (open) setAppMenuOpen(true)
    })
  }, [setAppMenuOpen])
  const updateMenuAnchor = inline && overlays.appMenuOpen ? () => measureMenuAnchor() : undefined
  const headerAnchor = useMemo(
    () => resolveDrawerHeaderMenuAnchor({
      inline,
      fullWidthCentered,
      screenWidth,
      drawerWidth,
      maxCenteredWidth: DRAWER_FULL_CONTENT_MAX_WIDTH,
      insetsLeft,
      insetsRight,
      topInset,
      brandHeaderHeight,
      headerPaddingBottom: spacing.sm,
      menuGap: spacing.xs,
    }),
    [inline, fullWidthCentered, screenWidth, drawerWidth, insetsLeft, insetsRight, topInset, brandHeaderHeight],
  )

  const actionTargetIndex = overlays.workspaceActionTarget
    ? store.backendWorkspaces.findIndex(w => w.workspaceId === overlays.workspaceActionTarget!.workspaceId)
    : -1
  const actionTargetFavorited = Boolean(
    store.deviceId && overlays.workspaceActionTarget && store.favoriteWorkspaces.some(
      fav => fav.deviceId === store.deviceId
        && fav.workspaceId === overlays.workspaceActionTarget!.workspaceId
        && fav.backend === (overlays.workspaceActionTarget!.backend ?? backend),
    ),
  )

  const pendingPluginCount = useMemo(
    () => getAggregatedPendingCount(),
    // Recompute whenever bot team or Grind state updates.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [store.botTeamState, store.grindPendingCount],
  )
  const activeDrawerPluginDef = drawerMode === 'agent' ? undefined : getWorkspacePlugin(drawerMode)
  const activeDrawerPluginReadiness = useMemo(() => {
    if (activeDrawerPluginDef === undefined) return undefined
    return resolvePluginReadiness(activeDrawerPluginDef, {
      connected: store.connected,
      pluginAccess: store.hostPluginAccess,
      cachedPluginAccess: store.hostScope ? getCachedPluginAccess(store.hostScope) : undefined,
      pluginRouteSupported: store.hostPluginRouteSupported,
      botStateLoaded: store.botTeamState !== undefined,
    })
  }, [activeDrawerPluginDef, store.connected, store.hostPluginAccess, store.hostScope, store.hostPluginRouteSupported, store.botTeamState])

  const handleSelectPluginDrawerItem = useCallback((pluginId: WorkspacePluginId, itemId: string) => {
    saveHostMode(store.hostScope, hostModeForPlugin(pluginId))
    onActivePluginChange?.(pluginId)
    if (!inline) gate.setActive(false)
    try {
      if (pluginId === 'ds-bot') {
        useBotTeamStore.getState().setSelectedId(itemId)
      } else if (pluginId === 'grind') {
        useGrindStore.getState().setSelectedItemId(itemId)
      }
      onSelectPluginItem?.(itemId, pluginId)
      if (inline) {
        closeDrawer()
      } else {
        overlays.clearTransientOverlays()
        smoothClose(true, true)
      }
    } finally {
      if (!inline) releaseFreeze()
    }
  }, [store.hostScope, onActivePluginChange, inline, gate, onSelectPluginItem, closeDrawer, overlays, smoothClose, releaseFreeze])

  return (
    <View ref={containerRef} onLayout={updateMenuAnchor} style={styles.container} collapsable={false}>
      <View style={[styles.container, fullWidthCentered && styles.centeredColumn]}>
        <DrawerBrandHeader
          inline={inline}
          drawerMode={drawerMode}
          pendingPluginCount={pendingPluginCount}
          membershipLinkHidden={store.membershipLinkHidden}
          hasSettings={onOpenSettings !== undefined}
          colors={colors}
          styles={styles}
          onLayoutHeight={nextHeight => setBrandHeaderHeight(prev => (prev === nextHeight ? prev : nextHeight))}
          onDismissMembership={() => void useAppStore.getState().hideMembershipLink().catch(() => prefs.setGroupStorageError(strings.comfort.cacheSaveFailed))}
          onBackToAgent={handleBackToAgent}
          onOpenExtensions={() => setExtensionsOpen(true)}
          onOpenAppMenu={() => overlays.setAppMenuOpen(true)}
        />

        {errorBannerVisible && store.error !== undefined && (
          <ErrorBanner
            message={store.error}
            onRetry={!store.connected
              ? () => {
                  if (store.deviceId !== undefined && store.connectionError === store.error) {
                    void store.reconnect()
                  } else {
                    void store.refreshDevices('force')
                  }
                }
              : undefined}
            onDismiss={store.clearError}
            style={styles.drawerErrorBanner}
          />
        )}

        {activeDrawerPluginDef !== undefined && activeDrawerPluginReadiness !== undefined ? (
          activeDrawerPluginDef.renderDrawerBody?.({
            readiness: activeDrawerPluginReadiness,
            refreshing: isListRefreshing,
            onRefresh: handleRefreshStable,
            searchQuery: overlays.botSearchQuery,
            onSearchChange: overlays.setBotSearchQuery,
            onSelectItem: itemId => handleSelectPluginDrawerItem(activeDrawerPluginDef.id, itemId),
            onOpenSettings: onOpenPluginSettings ? () => onOpenPluginSettings(activeDrawerPluginDef.id) : undefined,
            onOpenPlugins,
          })
        ) : (
          <>
            <DrawerWorkspacesToolbar
              toolbarRef={toolbarRef}
              backend={backend}
              showSearch={overlays.showSearch}
              searchMounted={overlays.searchMounted}
              searchMotion={overlays.searchMotion}
              searchQuery={overlays.searchQuery}
              showConfigModal={overlays.showConfigModal}
              colors={colors}
              styles={styles}
              onOpenHarnessPicker={() => {
                overlays.setHarnessPickerEverOpened(true)
                overlays.setHarnessPickerOpen(true)
              }}
              onToggleSearch={() => overlays.setShowSearch(prev => !prev)}
              onChangeSearchQuery={overlays.setSearchQuery}
              onToggleConfig={() => overlays.setShowConfigModal(prev => !prev)}
              onOpenCreateWorkspace={() => {
                overlays.setCreateWorkspaceEverOpened(true)
                overlays.setCreateWorkspaceOpen(true)
              }}
            />

            {prefs.groupStorageError && (
              <Text accessibilityRole="alert" style={{ color: colors.muted, paddingHorizontal: spacing.md }}>
                {prefs.groupStorageError}
              </Text>
            )}

            <SectionList<RemoteSession, DrawerSection>
              refreshControl={listRefreshControl}
              alwaysBounceVertical
              scrollEnabled={dragState === null}
              sections={prefs.groupsReady ? sections : EMPTY_SECTIONS}
              ListHeaderComponent={body.query ? bodySearchHeader : listHeaderComponent}
              ListEmptyComponent={body.query ? null : listEmptyComponent}
              keyExtractor={sessionKeyExtractor}
              keyboardShouldPersistTaps="handled"
              style={styles.sectionList}
              contentContainerStyle={styles.listContainer}
              stickySectionHeadersEnabled={false}
              renderSectionHeader={renderSectionHeader}
              renderSectionFooter={renderSectionFooter}
              renderItem={renderItem}
            />
          </>
        )}

        <DrawerHostFooter
          inline={inline}
          hasBottomInset={hasBottomInset}
          connected={store.connected}
          hasTrustedHost={store.hasTrustedHost}
          connectionPhase={store.connectionPhase}
          deviceName={store.deviceName}
          platform={store.platform}
          footerToolbarRef={footerToolbarRef}
          colors={colors}
          styles={styles}
          onLayoutAnchor={updateMenuAnchor}
          onOpenDeviceInfo={onOpenDeviceInfo}
          onOpenHostSwitcher={onOpenHostSwitcher}
          onOpenAttentionInbox={onOpenAttentionInbox}
          onOpenSettings={onOpenSettings}
          onOpenInlineMenu={() => measureMenuAnchor(true)}
        />
      </View>

      <ViewConfigPopover
        visible={overlays.showConfigModal}
        popoverTop={overlays.popoverTop}
        popoverRight={overlays.popoverRight}
        configMotion={overlays.configMotion}
        groupBy={prefs.groupBy}
        orderBy={prefs.orderBy}
        filterMode={prefs.filterMode}
        colors={colors}
        styles={styles}
        onSelectGroupBy={prefs.updateGroupBy}
        onSelectOrderBy={prefs.updateOrderBy}
        onSelectFilterMode={prefs.updateFilterMode}
        onClose={() => overlays.setShowConfigModal(false)}
      />

      <DrawerModals
        inline={inline}
        language={store.language}
        connected={store.connected}
        busy={store.busy}
        backend={backend}
        backends={store.backends}
        codexAvailable={store.codexAvailable}
        cursorAvailable={store.cursorAvailable}
        antigravityAvailable={store.antigravityAvailable}
        piAvailable={store.piAvailable}
        opencodeAvailable={store.opencodeAvailable}
        claudeAvailable={store.claudeAvailable}
        hermesAvailable={store.hermesAvailable}
        kimiAvailable={store.kimiAvailable}
        copilotAvailable={store.copilotAvailable}
        customAcpBackends={store.customAcpBackends}
        selected={store.selected}
        workspaces={store.workspaces}
        backendWorkspaces={store.backendWorkspaces}
        pinnedSet={store.pinnedSet}
        opencodeArchiveSupported={store.opencodeArchiveSupported}
        archivedSet={store.archivedSet}
        handoffOrigins={store.handoffOrigins}
        menuSession={overlays.menuSession}
        menuActions={overlays.menuActions}
        renameTarget={overlays.renameTarget}
        renameDraft={overlays.renameDraft}
        renameError={overlays.renameError}
        renaming={overlays.renaming}
        toastMessage={overlays.toastMessage}
        harnessPickerOpen={overlays.harnessPickerOpen}
        harnessPickerEverOpened={overlays.harnessPickerEverOpened}
        harnessPickerActions={overlays.harnessPickerActions}
        createWorkspaceOpen={overlays.createWorkspaceOpen}
        createWorkspaceEverOpened={overlays.createWorkspaceEverOpened}
        renameWorkspaceTarget={overlays.renameWorkspaceTarget}
        renameWorkspaceEverOpened={overlays.renameWorkspaceEverOpened}
        workspaceActionTarget={overlays.workspaceActionTarget}
        workspaceActionsEverOpened={overlays.workspaceActionsEverOpened}
        actionTargetIndex={actionTargetIndex}
        actionTargetFavorited={actionTargetFavorited}
        appMenuOpen={overlays.appMenuOpen}
        appMenuAnchor={inline ? footerAnchor : headerAnchor}
        colors={colors}
        styles={styles}
        onCloseMenu={() => overlays.setMenuSession(null)}
        onSetRenameTarget={target => {
          overlays.setRenameError(null)
          overlays.setRenameTarget(target)
        }}
        onChangeRenameDraft={text => {
          overlays.setRenameDraft(text)
          if (overlays.renameError) overlays.setRenameError(null)
        }}
        onCancelRename={() => {
          overlays.setRenameTarget(null)
          overlays.setRenameError(null)
        }}
        onConfirmRename={() => void handleConfirmRename()}
        onSetToastMessage={overlays.setToastMessage}
        onCloseHarnessPicker={() => overlays.setHarnessPickerOpen(false)}
        onSelectHarness={handleSelectHarness}
        onCloseCreateWorkspace={() => overlays.setCreateWorkspaceOpen(false)}
        onCreateWorkspace={store.createWorkspace}
        onWorkspaceCreated={handleWorkspaceCreated}
        onCloseRenameWorkspace={() => overlays.setRenameWorkspaceTarget(undefined)}
        onRenameWorkspace={store.renameWorkspace}
        onCloseWorkspaceActions={() => overlays.setWorkspaceActionTarget(undefined)}
        onWorkspaceActionNewSession={target => void handleCreateSessionInWorkspace(target)}
        onWorkspaceActionToggleFavorite={target => void store.toggleFavoriteWorkspace(target)}
        onWorkspaceActionRename={target => {
          overlays.setRenameWorkspaceEverOpened(true)
          overlays.setRenameWorkspaceTarget(target)
        }}
        onWorkspaceActionMoveUp={(target, beforeId) => void store.moveWorkspace(target.workspaceId, beforeId)}
        onWorkspaceActionMoveDown={(target, beforeId) => void store.moveWorkspace(target.workspaceId, beforeId)}
        onWorkspaceActionDelete={confirmDeleteWorkspace}
        onCloseAppMenu={() => overlays.setAppMenuOpen(false)}
        onCloseDrawer={closeDrawer}
        onHandoffSession={onHandoffSession}
        onPinSession={store.pinSession}
        onUnpinSession={store.unpinSession}
        onForkSession={store.forkSession}
        onArchiveSession={store.archiveSession}
        onUnarchiveSession={store.unarchiveSession}
        onOpenPlugins={onOpenPlugins}
        onOpenAutomationTasks={onOpenAutomationTasks}
        onOpenSettings={onOpenSettings}
        onOpenAbout={onOpenAbout}
      />

      <ExtensionsLauncherSheet
        visible={extensionsOpen}
        onClose={() => setExtensionsOpen(false)}
        activeDrawerMode={drawerMode}
        activePluginId={effectiveActivePluginId}
        splitNav={inline}
        onSwitchOutcome={handlePluginSwitchOutcome}
        onBackToAgent={activateAgentMode}
        onOpenPluginSettings={pluginId => onOpenPluginSettings?.(pluginId)}
        onOpenHostPlugins={() => onOpenPlugins?.()}
      />
    </View>
  )
})
