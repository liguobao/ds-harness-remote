import { useCallback, useEffect, useRef, useState, type RefObject } from 'react'
import { Linking } from 'react-native'
import type { AttentionMode } from '@ds-harness-remote/protocol'
import { AttentionDeepLinkBuffer, type ParsedAttentionDeepLink } from '../lib/attention-deeplink'
import { resolveStartupAutoConnect } from '../lib/auto-connect'
import type { AppRoute } from '../lib/navigation'
import { strings as zhCN } from '../locales/i18n'
import { pluginIdFromHostMode } from '../plugins/types'
import { browseScope, saveHostMode, useBrowseMemory } from '../services/browse-memory'
import {
  advanceInboundSharePickToSession,
  beginInboundSharePick,
  getInboundSharePickState,
  subscribeInboundShare,
  subscribeInboundSharePick,
  type InboundSharePickPhase,
} from '../services/inbound-share'
import { cancelPendingInboundShare, startShareIntentListener } from '../services/share-intent'
import { useAttentionStore } from '../state/attention-store'
import { useAppStore } from '../state/store'
import type { AppState } from '../state/store-state'
import type { RemoteDevice } from '../types'

export interface UseDeepLinksAndShareParams {
  bootPhase: AppState['bootPhase']
  bootstrapComplete: boolean
  browseReady: boolean
  didChooseInitialRoute: RefObject<boolean>
  reauthRequired: boolean
  routeName: AppRoute['name']
  routeRef: RefObject<AppRoute>
  devices: RemoteDevice[]
  startupPins?: RemoteDevice[]
  push: (next: AppRoute) => void
  reset: (next: AppRoute) => void
  openKnownSession: (id: string, mode?: AttentionMode) => Promise<void>
  openAttentionTarget: (options: { token?: string }) => Promise<void>
  selectOfflineTrustedDevice: (device: RemoteDevice, preferredSessionId?: string) => void
  setHostSwitcherOpen: (open: boolean) => void
  setHomeMenuOpen: (open: boolean) => void
}

export function useDeepLinksAndShare({
  bootPhase,
  bootstrapComplete,
  browseReady,
  didChooseInitialRoute,
  reauthRequired,
  routeName,
  routeRef,
  devices,
  startupPins,
  push,
  reset,
  openKnownSession,
  openAttentionTarget,
  selectOfflineTrustedDevice,
  setHostSwitcherOpen,
  setHomeMenuOpen,
}: UseDeepLinksAndShareParams) {
  const deepLinkBufferRef = useRef(new AttentionDeepLinkBuffer())
  const handledOAuthUrlRef = useRef<string | undefined>(undefined)
  const actionsRef = useRef({
    reset,
    setHomeMenuOpen,
    setHostSwitcherOpen,
  })
  actionsRef.current = {
    reset,
    setHomeMenuOpen,
    setHostSwitcherOpen,
  }
  const [pendingDeepLink, setPendingDeepLink] = useState<ParsedAttentionDeepLink>()
  const [linksReady, setLinksReady] = useState(false)
  const autoRestored = useRef(false)
  const [inboundSharePickPhase, setInboundSharePickPhase] = useState<InboundSharePickPhase>(
    () => getInboundSharePickState().phase,
  )
  const [inboundSharePickRevision, setInboundSharePickRevision] = useState(
    () => getInboundSharePickState().revision,
  )

  const finishInboundShareDevicePick = useCallback(() => {
    if (getInboundSharePickState().phase !== 'pick-device') return false
    advanceInboundSharePickToSession()
    setHostSwitcherOpen(false)
    reset({ name: 'chat' })
    return true
  }, [reset, setHostSwitcherOpen])

  /** User dismissed host pick without choosing a device — drop the abandoned share. */
  const cancelInboundShareDevicePick = useCallback(() => {
    if (getInboundSharePickState().phase !== 'pick-device') return
    cancelPendingInboundShare()
  }, [])

  // Android system shares land in the inbound-share buffer; route device/session pick first.
  useEffect(() => startShareIntentListener(), [])

  useEffect(() => subscribeInboundSharePick(state => {
    setInboundSharePickPhase(state.phase)
    setInboundSharePickRevision(state.revision)
  }), [])

  useEffect(() => subscribeInboundShare(payload => {
    if (payload === undefined) return
    const state = useAppStore.getState()
    const connected = state.connection.phase === 'connected' && state.selectedDevice !== undefined
    useAttentionStore.getState().setInboxOpen(false)
    actionsRef.current.setHomeMenuOpen(false)
    if (pluginIdFromHostMode(useBrowseMemory.getState().hostModes[browseScope(state)]) !== undefined) {
      saveHostMode(browseScope(state), 'agent')
    }
    if (connected) {
      beginInboundSharePick('pick-session')
      actionsRef.current.setHostSwitcherOpen(false)
      actionsRef.current.reset({ name: 'chat' })
      return
    }
    beginInboundSharePick('pick-device')
    actionsRef.current.reset({ name: 'chat' })
    actionsRef.current.setHostSwitcherOpen(true)
  }), [])

  useEffect(() => {
    let cancelled = false
    const receive = (url: string) => {
      if (cancelled) return
      const parsed = deepLinkBufferRef.current.enqueueUrl(url)
      if (parsed !== null) setPendingDeepLink(parsed)
    }
    const subscription = Linking.addEventListener('url', event => receive(event.url))
    void Linking.getInitialURL()
      .then(url => { if (url) receive(url) })
      .finally(() => { if (!cancelled) setLinksReady(true) })
    return () => {
      cancelled = true
      subscription.remove()
    }
  }, [])

  useEffect(() => {
    if (bootPhase !== 'ready' || !browseReady || !linksReady || !didChooseInitialRoute.current || reauthRequired) return
    if (!bootstrapComplete && (!startupPins?.length || pendingDeepLink !== undefined)) return
    if (pendingDeepLink !== undefined) {
      autoRestored.current = true
      const target = deepLinkBufferRef.current.take() ?? pendingDeepLink
      const device = devices.find(item => item.deviceId === target.hostId && item.trusted)
      setPendingDeepLink(undefined)
      if (device === undefined) {
        useAppStore.setState({ error: zhCN.comfort.unknownHost })
        return
      }
      const appState = useAppStore.getState()
      const alreadyConnected = appState.selectedDevice?.deviceId === device.deviceId
        && appState.connection.phase === 'connected'
      if (target.kind === 'conversation') {
        if (alreadyConnected) void openKnownSession(target.sessionId, target.mode)
        else push({ name: 'connecting', deviceId: device.deviceId, sessionId: target.sessionId, sessionMode: target.mode })
      } else {
        if (alreadyConnected) void openAttentionTarget({ token: target.token })
        else push({
          name: 'connecting',
          deviceId: device.deviceId,
          openAttentionInbox: true,
          ...(target.token !== undefined ? { attentionToken: target.token } : {}),
        })
      }
      return
    }
    if (autoRestored.current || !didChooseInitialRoute.current || routeName !== 'chat') return
    const memory = useBrowseMemory.getState()
    if (routeRef.current.name !== 'chat') return
    const appState = useAppStore.getState()
    const target = resolveStartupAutoConnect({
      devices: !bootstrapComplete && startupPins ? startupPins : devices,
      pendingDirectory: !bootstrapComplete,
      autoConnectHost: memory.autoConnectHost,
      resumeConversation: memory.resume,
      lastBrowse: memory.last,
      lastConnectedDeviceId: appState.lastConnectedDeviceId,
      hostModes: memory.hostModes,
      scopeForDevice: candidate => browseScope({ config: appState.config, selectedDevice: candidate }),
    })
    if (!bootstrapComplete && (target.kind === 'none' || appState.selectedDevice || getInboundSharePickState().phase !== 'idle')) return
    autoRestored.current = true
    if (target.kind === 'connect') {
      push({
        name: 'connecting',
        deviceId: target.device.deviceId,
        sheet: true,
        ...(target.sessionId === undefined ? {} : { sessionId: target.sessionId }),
      })
    } else if (appState.selectedDevice === undefined) {
      const offlineTargetId = memory.last?.deviceId ?? appState.lastConnectedDeviceId
      const offlineDevice =
        (offlineTargetId ? devices.find(item => item.deviceId === offlineTargetId && item.trusted) : undefined)
        ?? devices.find(item => item.trusted)
      if (offlineDevice !== undefined) {
        selectOfflineTrustedDevice(offlineDevice, memory.last?.sessionId)
      }
      if (offlineDevice === undefined || devices.some(item => item.trusted && item.online)) {
        setHostSwitcherOpen(true)
      }
    }
  }, [
    bootPhase,
    bootstrapComplete,
    startupPins,
    browseReady,
    linksReady,
    devices,
    pendingDeepLink,
    reauthRequired,
    routeName,
    didChooseInitialRoute,
    routeRef,
    push,
    openKnownSession,
    openAttentionTarget,
    selectOfflineTrustedDevice,
    setHostSwitcherOpen,
  ])

  // Zhihu OAuth deep link: dshremote://oauth?token=... completes the
  // account authorization started from the server setup screen.
  useEffect(() => {
    let cancelled = false
    const completeOAuth = useAppStore.getState().completeOAuth
    const handleOAuthUrl = (url: string) => {
      if (cancelled) return
      // Android may deliver the same deep link through both the activity
      // event and getInitialURL when returning from the browser. Handle it
      // once so the login screen does not restart its loading state.
      if (handledOAuthUrlRef.current === url) return
      try {
        const parsed = new URL(url)
        if (parsed.protocol !== 'dshremote:' || parsed.hostname !== 'oauth') return
        handledOAuthUrlRef.current = url
        const token = parsed.searchParams.get('token')
        const error = parsed.searchParams.get('error')
        if (error !== null) {
          useAppStore.getState().clearError()
          useAppStore.setState({ error: zhCN.app.oauthCancelled, pendingOAuthBaseUrl: undefined, pendingOAuthLoginMethod: undefined, busyAction: undefined })
          return
        }
        if (token === null || token.length < 16) {
          useAppStore.getState().clearError()
          useAppStore.setState({ error: zhCN.app.oauthInvalid, pendingOAuthBaseUrl: undefined, pendingOAuthLoginMethod: undefined, busyAction: undefined })
          return
        }
        void completeOAuth(token).then(ok => {
          if (!cancelled && ok) {
            autoRestored.current = false
            actionsRef.current.reset({ name: 'chat' })
            // Keep the setup screen in its loading state until navigation is
            // scheduled, then release the one-shot OAuth state.
            useAppStore.setState({ pendingOAuthBaseUrl: undefined, pendingOAuthLoginMethod: undefined })
          }
        })
      } catch {
        // not a dshremote link; ignore
      }
    }
    const subscription = Linking.addEventListener('url', event => handleOAuthUrl(event.url))
    void Linking.getInitialURL().then(url => { if (!cancelled && url !== null) handleOAuthUrl(url) })
    return () => {
      cancelled = true
      subscription.remove()
    }
  }, [])

  return {
    autoRestored,
    pendingDeepLink,
    inboundSharePickPhase,
    inboundSharePickRevision,
    finishInboundShareDevicePick,
    cancelInboundShareDevicePick,
  }
}
