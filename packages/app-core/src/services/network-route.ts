import { AppState } from 'react-native'
import NetInfo from '@react-native-community/netinfo'
import { automaticPreferredTransports, networkRouteForNativeType, type PreferredTransport } from '../lib/network-route'

export function isAppActive(): boolean {
  return AppState.currentState === 'active'
}

/**
 * Reads the native network type before opening the encrypted transport. An
 * unknown result keeps LAN enabled: ICE host candidates remain safe and will
 * fall back to P2P, TURN, then Relay if no local route is available.
 */
export async function resolveAutomaticPreferredTransports(onLocal?: () => void): Promise<PreferredTransport[]> {
  try {
    const state = await NetInfo.fetch()
    const route = networkRouteForNativeType(state.type)
    if (route === 'local') onLocal?.()
    return automaticPreferredTransports(route)
  } catch {
    return automaticPreferredTransports('unknown')
  }
}
