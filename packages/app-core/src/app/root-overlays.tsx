import { useEffect, useRef } from 'react'
import { Platform, StyleSheet, View } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import type { ErrorBannerOwner } from '../lib/navigation'
import { AttentionInboxSheet } from '../screens/attention-inbox-sheet'
import { createModalActionQueue } from '../screens/chat/modal-action-queue'
import { HomeActionsMenu } from '../screens/home-actions-menu'
import { HostSwitcherSheet } from '../screens/host-switcher-sheet'
import { ServerSwitcherSheet } from '../screens/server-profiles-sheet'
import { useAppStore } from '../state/store'
import type { RemoteDevice } from '../types'
import { ErrorBanner } from '../ui/components'
import { floatingShadow, spacing } from '../ui/theme'
import type { ThemeColors } from '../ui/theme-context'
import { useThemedStyles } from '../ui/use-themed-styles'
import type { useDeepLinksAndShare } from './use-deep-links-and-share'
import type { useNavigationStack } from './use-navigation-stack'
import type { useSessionRouting } from './use-session-routing'

export interface RootOverlaysProps {
  nav: ReturnType<typeof useNavigationStack>
  routing: ReturnType<typeof useSessionRouting>
  deepLinks: ReturnType<typeof useDeepLinksAndShare>
  error?: string
  errorBannerOwner: ErrorBannerOwner
  clearError: () => void
  hostSwitcherVisible: boolean
  serverSwitcherOpen: boolean
  startupConnection: boolean
  deviceForRoute?: RemoteDevice
  attentionInboxOpen: boolean
  homeMenuVisible: boolean
  setHostSwitcherOpen: (open: boolean) => void
  setServerSwitcherOpen: (open: boolean) => void
  setAttentionInboxOpen: (open: boolean) => void
  setHomeMenuOpen: (open: boolean) => void
  setServerEditorOpen: (open: boolean) => void
}

export function RootOverlays({
  nav,
  routing,
  deepLinks,
  error,
  errorBannerOwner,
  clearError,
  hostSwitcherVisible,
  serverSwitcherOpen,
  startupConnection,
  deviceForRoute,
  attentionInboxOpen,
  homeMenuVisible,
  setHostSwitcherOpen,
  setServerSwitcherOpen,
  setAttentionInboxOpen,
  setHomeMenuOpen,
  setServerEditorOpen,
}: RootOverlaysProps) {
  const insets = useSafeAreaInsets()
  const styles = useThemedStyles(createStyles)
  const { route } = nav
  const serverProfiles = useAppStore(state => state.serverProfiles)
  const activeServerProfileId = useAppStore(state => state.activeServerProfileId)
  const activeServerName = serverProfiles.find(profile => profile.id === activeServerProfileId)?.name
  const hostSwitcherActionsRef = useRef<ReturnType<typeof createModalActionQueue> | null>(null)
  if (hostSwitcherActionsRef.current === null) {
    hostSwitcherActionsRef.current = createModalActionQueue(Platform.OS === 'ios')
  }
  useEffect(() => {
    return () => hostSwitcherActionsRef.current?.cancel()
  }, [])

  return (
    <>
      {error !== undefined && errorBannerOwner === 'global' && (
        <View pointerEvents="box-none" style={[styles.globalError, { top: insets.top + spacing.xs }]}>
          <ErrorBanner message={error} onDismiss={clearError} style={styles.globalErrorBanner} />
        </View>
      )}
      <HostSwitcherSheet
        visible={hostSwitcherVisible}
        initialConnectingDevice={startupConnection ? deviceForRoute : undefined}
        initialConnectingManual={route.name === 'connecting' && route.manual === true}
        onClose={() => {
          hostSwitcherActionsRef.current?.cancel()
          deepLinks.cancelInboundShareDevicePick()
          setHostSwitcherOpen(false)
          if (startupConnection) nav.pop()
        }}
        onClosed={() => hostSwitcherActionsRef.current?.onDismiss()}
        onConnected={() => {
          if (deepLinks.finishInboundShareDevicePick()) return
          if (route.name === 'connecting' && (route.openAttentionInbox || route.attentionToken !== undefined)) {
            void routing.openAttentionTarget({ token: route.attentionToken })
            return
          }
          if (route.name === 'connecting' && route.sessionId !== undefined) {
            void routing.openKnownSession(route.sessionId, route.sessionMode ?? 'agent')
            return
          }
          setHostSwitcherOpen(false)
          nav.goHomeChat()
        }}
        onSelectDevice={device => {
          setHostSwitcherOpen(false)
          routing.openDevice(device)
        }}
        onManageHosts={() => {
          deepLinks.cancelInboundShareDevicePick()
          setHostSwitcherOpen(false)
          nav.push({ name: 'remote-hosts' })
        }}
        onSwitchServer={() => {
          deepLinks.cancelInboundShareDevicePick()
          hostSwitcherActionsRef.current?.run(
            () => setHostSwitcherOpen(false),
            () => setServerSwitcherOpen(true),
          )
        }}
      />
      <ServerSwitcherSheet
        visible={serverSwitcherOpen}
        onClose={() => setServerSwitcherOpen(false)}
        onSwitched={outcome => {
          if (outcome === 'switched') nav.goHomeChat()
        }}
        onManageServers={() => nav.push({ name: 'settings', openServers: true })}
      />
      <AttentionInboxSheet
        visible={attentionInboxOpen}
        onClose={() => setAttentionInboxOpen(false)}
        onSelectItem={routing.handleSelectAttentionItem}
        onSwitchHost={routing.handleSwitchAttentionHost}
        onOpenRemoteHosts={() => {
          setAttentionInboxOpen(false)
          nav.push({ name: 'remote-hosts' })
        }}
      />
      <HomeActionsMenu
        visible={homeMenuVisible}
        onSwitchServer={() => {
          setHomeMenuOpen(false)
          if (serverProfiles.length > 0) setServerSwitcherOpen(true)
          else setServerEditorOpen(true)
        }}
        switchServerSubtitle={activeServerName}
        onClose={() => setHomeMenuOpen(false)}
        onSettings={() => {
          setHomeMenuOpen(false)
          nav.push({ name: 'settings' })
        }}
        onAbout={() => {
          setHomeMenuOpen(false)
          nav.push({ name: 'about' })
        }}
      />
    </>
  )
}

function createStyles(colors: ThemeColors) {
  return StyleSheet.create({
    globalError: { position: 'absolute', left: 0, right: 0, paddingHorizontal: spacing.md, zIndex: 1000 },
    globalErrorBanner: { ...floatingShadow(colors, 'high') },
  })
}
