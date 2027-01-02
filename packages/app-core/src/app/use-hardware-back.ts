import { useEffect, useRef } from 'react'
import { BackHandler } from 'react-native'
import { resolveTopLevelHardwareBack, type AppRoute } from '../lib/navigation'
import { useAttentionStore } from '../state/attention-store'

export interface UseHardwareBackParams {
  transitioning: boolean
  signingOut: boolean
  attentionInboxOpen: boolean
  hostSwitcherOpen: boolean
  homeMenuOpen: boolean
  route: AppRoute
  routesLength: number
  cancelInboundShareDevicePick: () => void
  setHostSwitcherOpen: (open: boolean) => void
  setHomeMenuOpen: (open: boolean) => void
  pop: () => void
}

export function useHardwareBack({
  transitioning,
  signingOut,
  attentionInboxOpen,
  hostSwitcherOpen,
  homeMenuOpen,
  route,
  routesLength,
  cancelInboundShareDevicePick,
  setHostSwitcherOpen,
  setHomeMenuOpen,
  pop,
}: UseHardwareBackParams) {
  const backStateRef = useRef({
    transitioning,
    signingOut,
    attentionInboxOpen,
    hostSwitcherOpen,
    homeMenuOpen,
    route,
    routesLength,
  })
  backStateRef.current = {
    transitioning,
    signingOut,
    attentionInboxOpen,
    hostSwitcherOpen,
    homeMenuOpen,
    route,
    routesLength,
  }

  const actionsRef = useRef({
    cancelInboundShareDevicePick,
    setHostSwitcherOpen,
    setHomeMenuOpen,
    pop,
  })
  actionsRef.current = {
    cancelInboundShareDevicePick,
    setHostSwitcherOpen,
    setHomeMenuOpen,
    pop,
  }

  useEffect(() => {
    const subscription = BackHandler.addEventListener('hardwareBackPress', () => {
      if (backStateRef.current.transitioning) return true
      const outcome = resolveTopLevelHardwareBack(backStateRef.current)
      switch (outcome.action) {
        case 'consume':
          return true
        case 'close-attention-inbox':
          useAttentionStore.getState().setInboxOpen(false)
          return true
        case 'close-host-switcher':
          actionsRef.current.cancelInboundShareDevicePick()
          actionsRef.current.setHostSwitcherOpen(false)
          return true
        case 'close-home-menu':
          actionsRef.current.setHomeMenuOpen(false)
          return true
        case 'delegate':
          return false
        case 'pop':
          actionsRef.current.pop()
          return true
      }
    })
    return () => subscription.remove()
  }, [])
}
