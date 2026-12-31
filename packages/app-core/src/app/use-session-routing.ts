import { useCallback, useRef, useState, type RefObject } from 'react'
import type { AttentionItem, AttentionMode } from '@ds-harness-remote/protocol'
import type { AppRoute } from '../lib/navigation'
import { sessionBackendFromId } from '../lib/session-backend'
import { strings as zhCN } from '../locales/i18n'
import { pluginIdFromHostMode } from '../plugins/types'
import { browseKey, browseScope, saveHostMode, useBrowseMemory } from '../services/browse-memory'
import { advanceInboundSharePickToSession, getInboundSharePickState } from '../services/inbound-share'
import { useAttentionStore } from '../state/attention-store'
import { useBotTeamStore } from '../state/bot-store'
import { useAppStore } from '../state/store'
import type { RemoteDevice } from '../types'

export function resolveDeviceForRoute(
  target: AppRoute,
  devices: readonly RemoteDevice[],
  selectedDevice?: RemoteDevice,
): RemoteDevice | undefined {
  if (target.name !== 'device' && target.name !== 'connecting') return undefined
  return devices.find(device => device.deviceId === target.deviceId)
    ?? (selectedDevice?.deviceId === target.deviceId ? selectedDevice : undefined)
}

export interface UseSessionRoutingParams {
  push: (next: AppRoute) => void
  reset: (next: AppRoute) => void
  goHomeChat: () => void
  routeRef: RefObject<AppRoute>
  setHostSwitcherOpen: (open: boolean) => void
}

export function useSessionRouting({
  push,
  reset,
  goHomeChat,
  routeRef,
  setHostSwitcherOpen,
}: UseSessionRoutingParams) {
  const [resolvingKnownSession, setResolvingKnownSession] = useState(false)
  const externalOpenRevision = useRef(0)

  const selectOfflineTrustedDevice = useCallback((device: RemoteDevice, preferredSessionId?: string) => {
    const state = useAppStore.getState()
    const scope = browseScope({ config: state.config, selectedDevice: device })
    const memory = useBrowseMemory.getState()
    const cached = device.trusted ? memory.catalogs[scope] : undefined
    const sameHost = state.selectedDevice?.deviceId === device.deviceId
    const nextSessions = sameHost && state.sessions.length > 0 ? state.sessions : cached?.sessions ?? []
    const nextWorkspaces = sameHost && state.workspaces.length > 0 ? state.workspaces : cached?.workspaces ?? []
    useAppStore.setState({
      selectedDevice: device,
      workspaces: nextWorkspaces,
      sessions: nextSessions,
      ...(!sameHost ? { selectedSession: undefined } : {}),
      connection: { phase: 'offline', stats: { mode: 'Disconnected', connected: false } },
      error: undefined,
    })
    const candidateId = preferredSessionId ?? (memory.last?.scope === scope ? memory.last.sessionId : undefined)
    const targetSession =
      (candidateId ? nextSessions.find(item => item.sessionId === candidateId) ?? memory.entries[browseKey(scope, candidateId)]?.session : undefined)
      ?? [...nextSessions].sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))[0]
    if (targetSession !== undefined) {
      void useAppStore.getState().openSession(targetSession)
    }
  }, [])

  const openDevice = useCallback((device: RemoteDevice) => {
    const sharePickingDevice = getInboundSharePickState().phase === 'pick-device'
    const appState = useAppStore.getState()
    if (appState.selectedDevice?.deviceId === device.deviceId && appState.connection.phase === 'connected') {
      if (sharePickingDevice) {
        advanceInboundSharePickToSession()
      }
      reset({ name: 'chat' })
      return
    }
    if (device.trusted && !device.online) {
      selectOfflineTrustedDevice(device)
      if (sharePickingDevice) advanceInboundSharePickToSession()
      reset({ name: 'chat' })
      return
    }
    push(device.trusted && device.online
      ? { name: 'connecting', deviceId: device.deviceId, manual: true }
      : { name: 'device', deviceId: device.deviceId })
  }, [push, reset, selectOfflineTrustedDevice])

  const openShortcutSession = useCallback(async (workspaceKey: string) => {
    await useAppStore.getState().openFavoriteWorkspaceSession(workspaceKey)
    reset({ name: 'chat' })
  }, [reset])

  const openKnownSession = useCallback(async (id: string, mode: AttentionMode = 'agent') => {
    const revision = ++externalOpenRevision.current
    setResolvingKnownSession(true)
    try {
      const expectedScope = browseScope(useAppStore.getState())
      const isCurrent = () => revision === externalOpenRevision.current
        && browseScope(useAppStore.getState()) === expectedScope
        && useAppStore.getState().connection.phase === 'connected'

      if (mode === 'bot') {
        saveHostMode(expectedScope, 'plugin:ds-bot')
        if (useBotTeamStore.getState().state === undefined) {
          await useBotTeamStore.getState().refresh(true)
          if (!isCurrent()) return
        }
        const botState = useBotTeamStore.getState().state
        const matchedBot = botState?.bots.find(item => item.sessionId === id || item.parts?.includes(id))
        const matchedRoom = botState?.rooms.find(
          item => item.sessionId === id || item.parts?.includes(id) || item.ownParts?.includes(id),
        )
        const botConversationId = matchedBot?.id ?? matchedRoom?.id ?? id
        useBotTeamStore.getState().setSelectedId(botConversationId)
        useAttentionStore.getState().setInboxOpen(false)
        setHostSwitcherOpen(false)
        reset({
          name: 'chat',
          activePluginId: 'ds-bot',
          pluginItemId: botConversationId,
          botConversationId,
          externalOpenRevision: revision,
        })
        return
      }

      const backend = sessionBackendFromId(id)
      const beforeRefresh = useAppStore.getState()
      if (!beforeRefresh.sessions.some(item => item.sessionId === id)) {
        await beforeRefresh.refreshWorkspaces(backend)
        if (!isCurrent()) return
      } else if (beforeRefresh.workspaceCatalog?.backend !== backend) {
        void beforeRefresh.refreshWorkspaces(backend)
      }
      const state = useAppStore.getState()
      const target = state.sessions.find(item => item.sessionId === id)
      if (target === undefined) {
        setHostSwitcherOpen(false)
        goHomeChat()
        useAppStore.setState({ error: zhCN.comfort.conversationMissing })
        return
      }
      const alreadyVisible = state.selectedSession?.sessionId === id
        && pluginIdFromHostMode(useBrowseMemory.getState().hostModes[expectedScope]) === undefined
      if (alreadyVisible) {
        saveHostMode(expectedScope, 'agent')
        useAttentionStore.getState().setInboxOpen(false)
        setHostSwitcherOpen(false)
        setResolvingKnownSession(false)
        reset({ name: 'chat', externalOpenRevision: revision })
      }
      const ok = await useAppStore.getState().openSession(target)
      if (!isCurrent()) return
      if (!alreadyVisible && ok && useAppStore.getState().selectedSession?.sessionId === id) {
        saveHostMode(expectedScope, 'agent')
        useAttentionStore.getState().setInboxOpen(false)
        setHostSwitcherOpen(false)
        reset({ name: 'chat', externalOpenRevision: revision })
      } else if (!ok && routeRef.current.name === 'connecting') {
        setHostSwitcherOpen(false)
        goHomeChat()
      }
    } finally {
      if (revision === externalOpenRevision.current) {
        setResolvingKnownSession(false)
      }
    }
  }, [goHomeChat, reset, routeRef, setHostSwitcherOpen])

  const openAttentionTarget = useCallback(async (options: { token?: string }) => {
    const revision = ++externalOpenRevision.current
    setResolvingKnownSession(true)
    try {
      const expectedScope = browseScope(useAppStore.getState())
      const isCurrent = () => revision === externalOpenRevision.current
        && browseScope(useAppStore.getState()) === expectedScope
        && useAppStore.getState().connection.phase === 'connected'

      if (options.token !== undefined) {
        const resolved = await useAttentionStore.getState().resolveToken(options.token)
        if (!isCurrent()) return
        if (resolved.kind === 'session') {
          if (resolved.itemId !== undefined) {
            void useAttentionStore.getState().ackUnread([resolved.itemId])
          }
          await openKnownSession(resolved.sessionId, resolved.mode)
          return
        }
      }

      setHostSwitcherOpen(false)
      reset({ name: 'chat' })
      useAttentionStore.getState().setInboxOpen(true)
    } finally {
      if (revision === externalOpenRevision.current) {
        setResolvingKnownSession(false)
      }
    }
  }, [openKnownSession, reset, setHostSwitcherOpen])

  const handleSelectAttentionItem = useCallback((item: AttentionItem) => {
    useAttentionStore.getState().setInboxOpen(false)
    if (item.status === 'completed_unread' || item.status === 'failed_unread') {
      void useAttentionStore.getState().ackUnread([item.id])
    }
    void openKnownSession(item.sessionId, item.mode)
  }, [openKnownSession])

  const handleSwitchAttentionHost = useCallback((device: RemoteDevice, targetItem?: AttentionItem) => {
    useAttentionStore.getState().setInboxOpen(false)
    const appState = useAppStore.getState()
    const alreadyConnected = appState.selectedDevice?.deviceId === device.deviceId
      && appState.connection.phase === 'connected'
    if (alreadyConnected) {
      if (targetItem !== undefined) {
        if (targetItem.status === 'completed_unread' || targetItem.status === 'failed_unread') {
          void useAttentionStore.getState().ackUnread([targetItem.id])
        }
        void openKnownSession(targetItem.sessionId, targetItem.mode)
      } else {
        useAttentionStore.getState().setInboxOpen(true)
      }
      return
    }
    if (!device.trusted || !device.online) {
      openDevice(device)
      return
    }
    push({
      name: 'connecting',
      deviceId: device.deviceId,
      sheet: true,
      manual: true,
      ...(targetItem !== undefined
        ? { sessionId: targetItem.sessionId, sessionMode: targetItem.mode }
        : { openAttentionInbox: true }),
    })
  }, [openDevice, openKnownSession, push])

  return {
    resolvingKnownSession,
    selectOfflineTrustedDevice,
    openDevice,
    openShortcutSession,
    openKnownSession,
    openAttentionTarget,
    handleSelectAttentionItem,
    handleSwitchAttentionHost,
  }
}
