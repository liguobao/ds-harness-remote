import { useEffect, useRef, useState } from 'react'
import { AppState, Platform } from 'react-native'
import NetInfo, { type NetInfoState } from '@react-native-community/netinfo'
import { useLocales } from 'expo-localization'
import * as SplashScreen from 'expo-splash-screen'
import { shouldHideSplashScreen, type AppRoute } from '../lib/navigation'
import {
  networkRouteForNativeType,
  probeNetwork,
  type ProbeNetwork,
  shouldProbeForNetworkRoute,
  type NetworkRoute,
} from '../lib/network-route'
import { useStartupUpdateCheck } from '../services/app-update'
import { hydrateBrowseMemory, useBrowseMemory } from '../services/browse-memory'
import { startBrowseTracking } from '../services/browse-tracking'
import { connectionLog } from '../services/connection-log'
import { ForegroundConnectionRecovery } from '../services/connection-recovery'
import { useBotTeamStore } from '../state/bot-store'
import { getConnectionGeneration, stopConnectionRecovery, useAppStore } from '../state/store'
import { selectKnownMember } from '../state/store-state'

export function useSystemLocaleSync() {
  const locales = useLocales()
  const syncSystemLocales = useAppStore(state => state.syncSystemLocales)
  const localeKey = locales.map(locale => locale.languageTag).join('|')

  useEffect(() => {
    syncSystemLocales(localeKey === '' ? [] : localeKey.split('|'))
  }, [localeKey, syncSystemLocales])
}

export interface UseAppLifecycleParams {
  routeName: AppRoute['name']
  reset: (next: AppRoute) => void
  hostSwitcherOpen: boolean
  setHostSwitcherOpen: (open: boolean) => void
  homeMenuOpen: boolean
  setHomeMenuOpen: (open: boolean) => void
  /** False while the OS high-contrast query is pending for the `system` preference. */
  systemHighContrastResolved?: boolean
}

export function useAppLifecycle({
  routeName,
  reset,
  hostSwitcherOpen,
  setHostSwitcherOpen,
  homeMenuOpen,
  setHomeMenuOpen,
  systemHighContrastResolved,
}: UseAppLifecycleParams) {
  const bootPhase = useAppStore(state => state.bootPhase)
  const browseReady = useBrowseMemory(state => state.ready)
  const config = useAppStore(state => state.config)
  const account = useAppStore(state => state.account)
  const knownMember = useAppStore(selectKnownMember)
  const membershipLinkHiddenUntil = useAppStore(state => state.membershipLinkHiddenUntil)
  const reauthRequired = useAppStore(state => state.reauthRequired)
  const bootstrap = useAppStore(state => state.bootstrap)
  const setOffline = useAppStore(state => state.setOffline)

  const startupAt = useRef(Date.now())
  const [bootstrapComplete, setBootstrapComplete] = useState(false)
  const [initialRouteChosen, setInitialRouteChosen] = useState(false)
  const didChooseInitialRoute = useRef(false)
  const backgrounded = useRef(AppState.currentState === 'background')
  const resumeBotGeneration = useRef<number | undefined>(undefined)
  const recoveryRef = useRef<ForegroundConnectionRecovery | undefined>(undefined)
  const networkDown = useRef<NetInfoState | undefined>(undefined)
  const latestNetwork = useRef<ProbeNetwork>('unknown')
  const networkRoute = useRef<NetworkRoute | undefined>(undefined)

  useEffect(() => {
    let active = true
    void hydrateBrowseMemory()
    // An authenticated local pin can start a dial before bootstrap completes.
    // Ambiguous targets and deep links wait for the full directory.
    void bootstrap().then(() => {
      if (active) {
        connectionLog('startup', { bootstrapMs: Date.now() - startupAt.current })
        setBootstrapComplete(true)
      }
    })
    return () => {
      active = false
    }
  }, [bootstrap])

  useEffect(() => {
    if (browseReady) return startBrowseTracking()
  }, [browseReady])

  useEffect(() => {
    if (bootPhase !== 'ready' || didChooseInitialRoute.current) return
    didChooseInitialRoute.current = true
    if (config === undefined || reauthRequired) {
      reset({ name: 'server' })
      setInitialRouteChosen(true)
      return
    }
    // Resolve sign-in first; the optional resume preference runs after this route.
    reset({ name: 'chat' })
    setInitialRouteChosen(true)
  }, [bootPhase, config, reauthRequired, reset])

  // Session expired while already navigating — send the user to sign-in.
  useEffect(() => {
    if (bootPhase !== 'ready' || !reauthRequired) return
    if (routeName === 'server') return
    reset({ name: 'server' })
  }, [bootPhase, reauthRequired, routeName, reset])

  useEffect(() => {
    if (routeName !== 'chat' && hostSwitcherOpen) {
      setHostSwitcherOpen(false)
    }
    if (routeName !== 'server' && homeMenuOpen) {
      setHomeMenuOpen(false)
    }
  }, [routeName, hostSwitcherOpen, homeMenuOpen, setHostSwitcherOpen, setHomeMenuOpen])

  useEffect(() => {
    if (bootPhase !== 'ready' || !account || !config || knownMember) return
    let pending = false
    const check = async () => {
      if (pending) return
      pending = true
      try {
        await useAppStore.getState().refreshAccountMembership()
      } catch {
        /* An offline check leaves the shortcut preference unchanged. */
      } finally {
        pending = false
      }
    }
    void check()
    const subscription = AppState.addEventListener('change', state => {
      if (state === 'active') void check()
    })
    return () => subscription.remove()
  }, [bootPhase, config, account, knownMember])

  useEffect(() => {
    if (!membershipLinkHiddenUntil) return
    let timer: ReturnType<typeof setTimeout> | undefined
    const checkExpiry = () => {
      clearTimeout(timer)
      if (useAppStore.getState().membershipLinkHiddenUntil !== membershipLinkHiddenUntil) return
      const remaining = membershipLinkHiddenUntil - Date.now()
      if (remaining <= 0) useAppStore.setState({ membershipLinkHiddenUntil: 0 })
      else timer = setTimeout(checkExpiry, Math.min(remaining, 2_147_483_647))
    }
    checkExpiry()
    const subscription = AppState.addEventListener('change', state => {
      if (state === 'active') checkExpiry()
    })
    return () => {
      clearTimeout(timer)
      subscription.remove()
    }
  }, [membershipLinkHiddenUntil])

  useStartupUpdateCheck(bootPhase === 'ready')

  useEffect(() => {
    if (shouldHideSplashScreen({ bootPhase, browseReady, initialRouteChosen, systemHighContrastResolved })) {
      void SplashScreen.hideAsync().catch(() => undefined)
    }
  }, [bootPhase, browseReady, initialRouteChosen, systemHighContrastResolved])

  useEffect(() => {
    const recovery = new ForegroundConnectionRecovery(
      useAppStore.getState,
      async options => {
        const app = useAppStore.getState()
        const refreshBots = resumeBotGeneration.current === getConnectionGeneration()
        resumeBotGeneration.current = undefined
        const flight = app.reconnect(options)
        const generation = getConnectionGeneration()
        const restored = await flight
        if (refreshBots && !backgrounded.current && generation === getConnectionGeneration()
          && useAppStore.getState().connection.phase === 'connected' && useBotTeamStore.getState().state !== undefined) {
          void useBotTeamStore.getState().refreshLive({ forceFull: true })
        }
        return restored
      },
      () => {
        void stopConnectionRecovery()
      },
    )
    recoveryRef.current = recovery
    const unsubscribe = useAppStore.subscribe(() => recovery.update())
    // Android's headless task can run a bounded retry ladder. iOS only
    // has a short grace period, so leave recovery to the foreground probe.
    const syncRecovery = (background: boolean) => {
      connectionLog('app-state', { phase: background ? 'background' : 'foreground', generation: getConnectionGeneration() })
      if (Platform.OS === 'ios') recovery.setActive(!background)
      else {
        recovery.setBackground(background)
        recovery.setActive(true)
      }
    }
    syncRecovery(AppState.currentState === 'background')
    const subscription = AppState.addEventListener('change', state => {
      if (state === 'active' || state === 'background') syncRecovery(state === 'background')
    })
    return () => {
      subscription.remove()
      recovery.setActive(false)
      recoveryRef.current = undefined
      unsubscribe()
      void stopConnectionRecovery()
    }
  }, [])

  useEffect(() => {
    let pending: ReturnType<typeof setTimeout> | undefined
    let settle: ReturnType<typeof setTimeout> | undefined
    let interruptedGeneration: number | undefined
    const unsubscribe = NetInfo.addEventListener(state => {
      latestNetwork.current = state.isConnected === true ? probeNetwork(state.type) : 'unknown'
      const app = useAppStore.getState()
      if (state.isConnected === false) {
        networkDown.current = state
        recoveryRef.current?.setNetworkAvailable(false)
        clearTimeout(settle)
        if (app.connection.phase !== 'connected') {
          if (app.connection.phase !== 'offline') setOffline()
          return
        }
        // A brief "none" during handoff need not invalidate live streams.
        // Repeated offline notifications must not extend the grace period.
        const generation = getConnectionGeneration()
        if (pending === undefined || generation !== interruptedGeneration) {
          clearTimeout(pending)
          interruptedGeneration = generation
          connectionLog('network-change', { phase: 'checking', delayMs: 2_000 })
          pending = setTimeout(() => {
            pending = undefined
            const current = useAppStore.getState()
            if (current.connection.phase === 'connected' && getConnectionGeneration() === generation) {
              connectionLog('network-change', { phase: 'disconnected', reason: 'timeout' })
              setOffline()
            }
          }, 2_000)
        }
        return
      }
      if (state.isConnected !== true) return
      networkDown.current = undefined
      const interrupted = pending !== undefined && getConnectionGeneration() === interruptedGeneration
      clearTimeout(pending)
      pending = undefined
      const nextRoute = networkRouteForNativeType(state.type)
      const previousRoute = networkRoute.current
      if (nextRoute !== 'unknown') networkRoute.current = nextRoute
      // Let the retry owner spread simultaneous network returns. A direct
      // reconnect here would bypass its delay and leave the first slot unused.
      const routeChanged = shouldProbeForNetworkRoute(previousRoute, nextRoute)
      recoveryRef.current?.setNetworkAvailable(true, routeChanged)
      if (backgrounded.current || app.selectedDevice === undefined || app.reauthRequired) return
      if (app.connection.phase === 'connected') {
        if (routeChanged) {
          // Coalesce route flaps. The encrypted round trip decides whether
          // this carrier actually needs replacing after the handoff.
          clearTimeout(settle)
          const generation = getConnectionGeneration()
          connectionLog('network-change', { from: previousRoute, to: nextRoute, phase: 'checking', delayMs: 750 })
          settle = setTimeout(() => {
            const current = useAppStore.getState()
            if (backgrounded.current || current.reauthRequired || getConnectionGeneration() !== generation
              || current.connection.phase !== 'connected') return
            void current.resumeConnection('route-change', latestNetwork.current)
          }, 750)
        } else if (interrupted) {
          void app.resumeConnection('network-restored', latestNetwork.current)
        }
      }
    })
    return () => {
      clearTimeout(pending)
      clearTimeout(settle)
      unsubscribe()
    }
  }, [setOffline])

  useEffect(() => {
    const subscription = AppState.addEventListener('change', state => {
      if (state === 'background') {
        backgrounded.current = true
        return
      }
      if (state !== 'active' || !backgrounded.current) return
      backgrounded.current = false
      const returning = useAppStore.getState()
      // Preserve the foreground Bot refresh when the offline dial is delayed.
      resumeBotGeneration.current = returning.connection.phase === 'offline' && !returning.reauthRequired
        && returning.connection.retryable !== false && useBotTeamStore.getState().state !== undefined
        ? getConnectionGeneration() : undefined
      // NetInfo can miss a network return during suspension. Refresh its
      // listeners before spending an offline retry on a known missing route.
      const offlineSnapshot = networkDown.current
      if (offlineSnapshot) {
        const generation = getConnectionGeneration()
        void NetInfo.refresh().catch(() => undefined).then(snapshot => {
          // refresh normally publishes to the listener. If the native query
          // fails or returns unknown, don't let a pre-sleep snapshot block
          // foreground recovery forever. A newer network event takes priority.
          if (snapshot?.isConnected === false || networkDown.current !== offlineSnapshot
            || backgrounded.current || !recoveryRef.current) return
          networkDown.current = undefined
          recoveryRef.current.setNetworkAvailable(true)
          const app = useAppStore.getState()
          if (getConnectionGeneration() === generation && app.connection.phase === 'connected') void app.resumeConnection('foreground', probeNetwork(snapshot?.type))
        })
        return
      }
      // Keep healthy carriers, but verify an encrypted round trip before
      // trusting a socket that merely remained locally "open" while asleep.
      if (useAppStore.getState().connection.phase !== 'connected') return
      void useAppStore.getState().resumeConnection('foreground', latestNetwork.current).then(() => {
        if (useAppStore.getState().connection.phase === 'connected' && useBotTeamStore.getState().state !== undefined) {
          void useBotTeamStore.getState().refreshLive({ forceFull: true })
        }
      })
    })
    return () => subscription.remove()
  }, [])

  return {
    bootPhase,
    browseReady,
    bootstrapComplete,
    startupAt: startupAt.current,
    initialRouteChosen,
    didChooseInitialRoute,
  }
}
