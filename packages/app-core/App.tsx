import { useCallback, useEffect, useRef, useState } from 'react'
import { connectionLog } from './src/services/connection-log'
import { Platform, StyleSheet, Text, View } from 'react-native'
import * as SplashScreen from 'expo-splash-screen'
import { StatusBar } from 'expo-status-bar'
import { SafeAreaProvider, SafeAreaView, useSafeAreaInsets } from 'react-native-safe-area-context'
import { RootOverlays } from './src/app/root-overlays'
import { RouteLayer } from './src/app/route-layer'
import { renderRouteScreen } from './src/app/route-screen-renderer'
import { useAppLifecycle, useSystemLocaleSync } from './src/app/use-app-lifecycle'
import { useDeepLinksAndShare } from './src/app/use-deep-links-and-share'
import { useHardwareBack } from './src/app/use-hardware-back'
import { useNavigationStack } from './src/app/use-navigation-stack'
import { resolveDeviceForRoute as findDeviceForRoute, useSessionRouting } from './src/app/use-session-routing'
import { isRouteActiveScreen, isSettingsDetailSubpage, isSheetConnectionRoute, resolveErrorBannerOwner, shouldSuppressAutoSessionSelect, type AppRoute } from './src/lib/navigation'
import { SettingsReadsContext, useSettingsReadsForStack } from './src/screens/settings/settings-reads'
import { strings as zhCN } from './src/locales/i18n'
import { browseScope, useBrowseMemory } from './src/services/browse-memory'
import { useAttentionStore } from './src/state/attention-store'
import { useAppStore } from './src/state/store'
import { AlertHost } from './src/ui/alert'
import { Button } from './src/ui/components'
import { bindHaptics } from './src/ui/haptics'
import { playNativeHaptic } from './src/ui/native-haptics'
import { MermaidRendererHost } from './src/ui/mermaid/mermaid-renderer'
import { useResponsiveLayout } from './src/ui/responsive'
import { clearActiveAndroidSelectionScope } from './src/ui/selectable-text'
import { spacing, type } from './src/ui/theme'
import { ThemeProvider, useTheme, type ThemeColors } from './src/ui/theme-context'
import { useReduceMotion } from './src/ui/use-reduce-motion'
import { useThemedStyles } from './src/ui/use-themed-styles'

bindHaptics(kind => playNativeHaptic(kind, useAppStore.getState().hapticsEnabled))

// Keep the native first frame visible until boot completes. The native splash
// is the only startup view; the app then enters the login or chat route.
void SplashScreen.preventAutoHideAsync().catch(() => undefined)

export default function App() {
  useSystemLocaleSync()
  return (
    <ThemeProvider>
      <SafeAreaProvider>
        <AppShell />
        <MermaidRendererHost />
        <AlertHost />
      </SafeAreaProvider>
    </ThemeProvider>
  )
}

function AppShell() {
  const styles = useThemedStyles(createStyles)
  return (
    <>
      <ThemedStatusBar />
      <SafeAreaView style={styles.safeArea} edges={['left', 'right']}>
        <View
          style={styles.safeArea}
          onStartShouldSetResponderCapture={Platform.OS === 'android'
            ? () => {
              clearActiveAndroidSelectionScope()
              return false
            }
            : undefined}
        >
          <AppNavigator />
        </View>
      </SafeAreaView>
    </>
  )
}

function ThemedStatusBar() {
  const { scheme } = useTheme()
  const statusBarVisible = useAppStore(state => state.statusBarVisible)
  return <StatusBar hidden={!statusBarVisible} style={scheme === 'dark' ? 'light' : 'dark'} />
}

function AppNavigator() {
  const styles = useThemedStyles(createStyles)
  const { splitNav } = useResponsiveLayout()
  const reduceMotion = useReduceMotion()
  const config = useAppStore(state => state.config)
  const devices = useAppStore(state => state.devices)
  const startupPins = useAppStore(state => state.startupPins)
  const selectedDevice = useAppStore(state => state.selectedDevice)
  const connectionPhase = useAppStore(state => state.connection.phase)
  const connectionError = useAppStore(state => state.connection.error)
  const error = useAppStore(state => state.error)
  const bootstrap = useAppStore(state => state.bootstrap)
  const reauthRequired = useAppStore(state => state.reauthRequired)
  const clearError = useAppStore(state => state.clearError)
  const attentionInboxOpen = useAttentionStore(state => state.inboxOpen)
  const setAttentionInboxOpen = useAttentionStore(state => state.setInboxOpen)
  const { systemHighContrastResolved } = useTheme()
  const highContrastPreference = useAppStore(state => state.highContrastPreference)
  const hostScope = browseScope({ config, selectedDevice })
  const botMode = useBrowseMemory(state => state.hostModes[hostScope] === 'bot')
  const autoConnectHost = useBrowseMemory(state => state.autoConnectHost)

  const [signingOut, setSigningOut] = useState(false)
  const [homeMenuOpen, setHomeMenuOpen] = useState(false)
  const [hostSwitcherOpen, setHostSwitcherOpen] = useState(false)
  const [serverEditorOpen, setServerEditorOpen] = useState(false)

  const nav = useNavigationStack()
  const settingsReads = useSettingsReadsForStack(nav.stack)
  const { pop, exitSettings, routeRef } = nav
  const hardwareBackPop = useCallback(() => {
    const current = routeRef.current
    if (splitNav && current.name === 'settings' && !isSettingsDetailSubpage(current.page, current.botTab, current.botGroup)) {
      exitSettings()
    } else {
      pop()
    }
  }, [exitSettings, pop, routeRef, splitNav])
  const lifecycle = useAppLifecycle({
    routeName: nav.route.name, reset: nav.reset, hostSwitcherOpen, setHostSwitcherOpen, homeMenuOpen, setHomeMenuOpen,
    // Explicit on/off never needs the OS signal; only `system` waits for it.
    systemHighContrastResolved: highContrastPreference !== 'system' || (systemHighContrastResolved ?? true),
  })
  const routing = useSessionRouting({
    push: nav.push, reset: nav.reset, goHomeChat: nav.goHomeChat, routeRef: nav.routeRef, setHostSwitcherOpen,
  })
  const deepLinks = useDeepLinksAndShare({
    bootPhase: lifecycle.bootPhase, bootstrapComplete: lifecycle.bootstrapComplete, browseReady: lifecycle.browseReady,
    didChooseInitialRoute: lifecycle.didChooseInitialRoute, reauthRequired, routeName: nav.route.name, routeRef: nav.routeRef,
    devices, startupPins, push: nav.push, reset: nav.reset, openKnownSession: routing.openKnownSession,
    openAttentionTarget: routing.openAttentionTarget, selectOfflineTrustedDevice: routing.selectOfflineTrustedDevice,
    setHostSwitcherOpen, setHomeMenuOpen,
  })

  const homeMenuVisible = homeMenuOpen && nav.route.name === 'server'
  useHardwareBack({
    transitioning: nav.exitingLayer !== undefined,
    signingOut, attentionInboxOpen, hostSwitcherOpen, homeMenuOpen: homeMenuVisible, route: nav.route,
    routesLength: nav.routes.length, cancelInboundShareDevicePick: deepLinks.cancelInboundShareDevicePick,
    setHostSwitcherOpen, setHomeMenuOpen, pop: hardwareBackPop,
  })

  const resolveDeviceForRoute = (target: AppRoute) => findDeviceForRoute(target, devices, selectedDevice)
    ?? (isSheetConnectionRoute(target) && startupPins ? findDeviceForRoute(target, startupPins) : undefined)
  const deviceForRoute = resolveDeviceForRoute(nav.route)
  const startupConnection = isSheetConnectionRoute(nav.route)
  const startupDial = useRef<'waiting' | 'dialing' | 'done'>('waiting')
  useEffect(() => {
    if (startupDial.current === 'waiting' && startupConnection && nav.route.name === 'connecting' && !nav.route.manual) {
      startupDial.current = 'dialing'
      connectionLog('startup', { autoConnectWaitMs: Date.now() - lifecycle.startupAt })
    }
    if (startupDial.current !== 'dialing') return
    if (connectionPhase === 'connected') {
      connectionLog('startup', { startupToReadyMs: Date.now() - lifecycle.startupAt })
      startupDial.current = 'done'
    } else if (!startupConnection || connectionPhase === 'offline') startupDial.current = 'done'
  }, [startupConnection, nav.route, connectionPhase, lifecycle.startupAt])

  useEffect(() => {
    if (lifecycle.bootPhase === 'ready' && startupConnection && deviceForRoute === undefined) pop()
  }, [lifecycle.bootPhase, startupConnection, deviceForRoute, pop])

  if (lifecycle.bootPhase === 'error') return <BootError onRetry={() => void bootstrap()} message={error} />
  if (lifecycle.bootPhase === 'loading' || !lifecycle.browseReady || !lifecycle.initialRouteChosen) return null

  const hostSwitcherVisible = hostSwitcherOpen || (startupConnection && deviceForRoute !== undefined)
  const hostSwitcherConnecting = startupConnection && deviceForRoute !== undefined
  const overlayVisible = attentionInboxOpen || hostSwitcherVisible || homeMenuVisible
  const deviceErrorMatchesConnection = nav.route.name === 'device' && deviceForRoute !== undefined
    && selectedDevice?.deviceId === deviceForRoute.deviceId && connectionError !== undefined && error === connectionError
  const errorBannerOwner = resolveErrorBannerOwner({
    routeName: nav.route.name,
    settingsPage: nav.route.name === 'settings' ? nav.route.page : undefined,
    overlayVisible, hostSwitcherVisible, hostSwitcherConnecting,
    splitNav, sessionsOpen: false, deviceErrorMatchesConnection,
  })
  const suppressAutoSelect = shouldSuppressAutoSessionSelect({
    botMode, routeName: nav.route.name, connectionPhase,
    resolvingKnownSession: routing.resolvingKnownSession || deepLinks.pendingDeepLink !== undefined,
    inboundSharePickSession: deepLinks.inboundSharePickPhase === 'pick-session' || deepLinks.inboundSharePickPhase === 'pick-device',
  })
  const visibleLayers = [
    ...nav.stack.map((entry, index) => ({ ...entry, index, exiting: false })),
    ...(nav.exitingLayer !== undefined ? [{ ...nav.exitingLayer, exiting: true }] : []),
  ]

  return (
    <View style={styles.flex}>
      {visibleLayers.map(layer => {
        if (isSheetConnectionRoute(layer.route)) return null
        const active = !layer.exiting && isRouteActiveScreen(nav.routes, layer.index, overlayVisible)
        const canEdgeBack = Platform.OS === 'ios' && layer.index > 0 && active && !signingOut
          && layer.route.name !== 'chat' && layer.route.name !== 'connecting'
        const handleEdgeBack = canEdgeBack
          ? () => {
            if (splitNav && layer.route.name === 'settings' && !isSettingsDetailSubpage(layer.route.page, layer.route.botTab, layer.route.botGroup)) {
              nav.exitSettingsImmediate(layer.id)
            } else {
              nav.popEntryImmediate(layer.id)
            }
          }
          : undefined
        return (
          <RouteLayer
            key={layer.id}
            zIndex={layer.exiting ? Math.max(layer.index + 1, nav.stack.length + 1) : layer.index + 1}
            animate={!reduceMotion && layer.index > 0 && !(splitNav && layer.route.name === 'settings')}
            active={active && nav.exitingLayer === undefined} exiting={layer.exiting} canEdgeBack={canEdgeBack}
            onEdgeBack={handleEdgeBack}
            onExitComplete={layer.exiting ? () => nav.clearExitingLayer(layer.id) : undefined}
          >
            <SettingsReadsContext.Provider value={settingsReads}>
              {renderRouteScreen({
                entry: layer.route, index: layer.index, active, exiting: layer.exiting, nav, routing, deepLinks,
                serverEditorOpen, setServerEditorOpen, autoConnectHost, botMode, hostScope, selectedDevice,
                suppressAutoSelect, resolveDeviceForRoute, renderMissingRoute: onBack => <MissingRoute onBack={onBack} />,
                openHomeMenu: () => setHomeMenuOpen(true), setHostSwitcherOpen, setAttentionInboxOpen, setSigningOut,
              })}
            </SettingsReadsContext.Provider>
          </RouteLayer>
        )
      })}
      <RootOverlays
        nav={nav} routing={routing} deepLinks={deepLinks} error={error} errorBannerOwner={errorBannerOwner}
        clearError={clearError} hostSwitcherVisible={hostSwitcherVisible} startupConnection={startupConnection}
        deviceForRoute={deviceForRoute} attentionInboxOpen={attentionInboxOpen} homeMenuVisible={homeMenuVisible}
        setHostSwitcherOpen={setHostSwitcherOpen} setAttentionInboxOpen={setAttentionInboxOpen}
        setHomeMenuOpen={setHomeMenuOpen} setServerEditorOpen={setServerEditorOpen}
      />
    </View>
  )
}

function BootError({ message, onRetry }: { message?: string; onRetry: () => void }) {
  const insets = useSafeAreaInsets()
  const styles = useThemedStyles(createStyles)
  return (
    <View style={[styles.center, { paddingTop: insets.top, paddingBottom: insets.bottom }]}>
      <Text style={styles.loadingTitle}>{zhCN.app.bootFailed}</Text>
      <Text style={styles.loadingBody}>{message ?? zhCN.app.secureStorageUnavailable}</Text>
      <View style={styles.retry}><Button label={zhCN.common.retry} onPress={onRetry} /></View>
    </View>
  )
}

function MissingRoute({ onBack }: { onBack: () => void }) {
  const insets = useSafeAreaInsets()
  const styles = useThemedStyles(createStyles)
  return (
    <View style={[styles.center, { paddingTop: insets.top, paddingBottom: insets.bottom }]}>
      <Text style={styles.loadingTitle}>{zhCN.app.deviceUnavailable}</Text>
      <Text style={styles.loadingBody}>{zhCN.app.deviceNoLongerTrusted}</Text>
      <View style={styles.retry}><Button label={zhCN.app.backToDevices} onPress={onBack} /></View>
    </View>
  )
}

function createStyles(colors: ThemeColors) {
  return StyleSheet.create({
    safeArea: { flex: 1, backgroundColor: colors.background },
    flex: { flex: 1 },
    center: { flex: 1, alignItems: 'center', justifyContent: 'center', paddingHorizontal: spacing.xl, backgroundColor: colors.background },
    loadingTitle: { ...type.title, color: colors.ink, textAlign: 'center' },
    loadingBody: { ...type.body, color: colors.muted, textAlign: 'center', marginTop: spacing.xs },
    retry: { alignSelf: 'stretch', marginTop: spacing.xl },
  })
}
