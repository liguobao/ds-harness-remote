import { useEffect, useRef, useState } from 'react'
import { AppState } from 'react-native'
import NetInfo from '@react-native-community/netinfo'
import { useLocales } from 'expo-localization'
import * as SplashScreen from 'expo-splash-screen'
import { shouldHideSplashScreen, type AppRoute } from '../lib/navigation'
import {
  networkRouteForNativeType,
  shouldReconnectForNetworkRoute,
  type NetworkRoute,
} from '../lib/network-route'
import { useStartupUpdateCheck } from '../services/app-update'
import { hydrateBrowseMemory, useBrowseMemory } from '../services/browse-memory'
import { startBrowseTracking } from '../services/browse-tracking'
import { ForegroundConnectionRecovery } from '../services/connection-recovery'
import { useBotTeamStore } from '../state/bot-store'
import { stopConnectionRecovery, useAppStore } from '../state/store'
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
}

export function useAppLifecycle({
  routeName,
  reset,
  hostSwitcherOpen,
  setHostSwitcherOpen,
  homeMenuOpen,
  setHomeMenuOpen,
}: UseAppLifecycleParams) {
  const bootPhase = useAppStore(state => state.bootPhase)
  const browseReady = useBrowseMemory(state => state.ready)
  const config = useAppStore(state => state.config)
  const account = useAppStore(state => state.account)
  const knownMember = useAppStore(selectKnownMember)
  const membershipLinkHiddenUntil = useAppStore(state => state.membershipLinkHiddenUntil)
  const reauthRequired = useAppStore(state => state.reauthRequired)
  const bootstrap = useAppStore(state => state.bootstrap)
  const reconnect = useAppStore(state => state.reconnect)
  const setOffline = useAppStore(state => state.setOffline)

  const [bootstrapComplete, setBootstrapComplete] = useState(false)
  const [initialRouteChosen, setInitialRouteChosen] = useState(false)
  const didChooseInitialRoute = useRef(false)
  const backgrounded = useRef(false)
  const networkRoute = useRef<NetworkRoute | undefined>(undefined)

  useEffect(() => {
    let active = true
    void hydrateBrowseMemory()
    // bootPhase becomes ready before bootstrap's account wrapper finishes
    // refreshing the device directory. Restore only after that refresh settles.
    void bootstrap().then(() => {
      if (active) setBootstrapComplete(true)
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
    if (shouldHideSplashScreen({ bootPhase, browseReady, initialRouteChosen })) {
      void SplashScreen.hideAsync().catch(() => undefined)
    }
  }, [bootPhase, browseReady, initialRouteChosen])

  useEffect(() => {
    const recovery = new ForegroundConnectionRecovery(
      useAppStore.getState,
      options => useAppStore.getState().reconnect(options),
      () => {
        void stopConnectionRecovery()
      },
    )
    const unsubscribe = useAppStore.subscribe(() => recovery.update())
    // The native service retains RN timers across Activity pause. Keep bounded
    // recovery enabled while asleep, using the already running service.
    recovery.setActive(true)
    return () => {
      recovery.setActive(false)
      unsubscribe()
      void stopConnectionRecovery()
    }
  }, [])

  useEffect(() => NetInfo.addEventListener(state => {
    const nextRoute = networkRouteForNativeType(state.type)
    const previousRoute = networkRoute.current
    // Preserve the last confirmed route across NetInfo's transient `unknown`
    // states so a later real local/remote move is still detected.
    if (nextRoute !== 'unknown') networkRoute.current = nextRoute
    if (state.isConnected === false) {
      console.info('[dsh-remote] Network reported unavailable')
      setOffline()
      return
    }
    const app = useAppStore.getState()
    if (app.connection.phase === 'offline' && app.connection.retryable !== false && app.selectedDevice !== undefined) {
      void reconnect()
      return
    }
    // A move onto/off the local network needs a fresh ICE negotiation. Without
    // it an existing Relay channel remains selected even after Wi-Fi is ready.
    if (shouldReconnectForNetworkRoute(previousRoute, nextRoute)
      && app.connection.phase === 'connected' && app.selectedDevice !== undefined) {
      console.info('[dsh-remote] Network route changed:', previousRoute, nextRoute)
      void reconnect()
    }
  }), [reconnect, setOffline])

  useEffect(() => {
    const subscription = AppState.addEventListener('change', state => {
      if (state === 'background') {
        backgrounded.current = true
        return
      }
      if (state !== 'active' || !backgrounded.current) return
      backgrounded.current = false
      // Keep healthy carriers, but verify an encrypted round trip before
      // trusting a socket that merely remained locally "open" while asleep.
      void useAppStore.getState().resumeConnection().then(() => {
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
    initialRouteChosen,
    didChooseInitialRoute,
  }
}
