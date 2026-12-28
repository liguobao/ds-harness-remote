export type NetworkRoute = 'local' | 'remote' | 'unknown'

export type ProbeNetwork = 'wifi' | 'ethernet' | 'cellular' | 'vpn' | 'unknown'

export function probeNetwork(type: string | null | undefined): ProbeNetwork {
  return type === 'wifi' || type === 'ethernet' || type === 'cellular' || type === 'vpn' ? type : 'unknown'
}

// ICE and the default network are independent: P2P can also run over cellular.
export function resumeProbeTimeoutMs(network: ProbeNetwork, mode: string): number {
  if (mode === 'Relay' || mode === 'TURN') return 6_000
  if (network === 'wifi' || network === 'ethernet') {
    if (mode === 'LAN') return 2_000
    if (mode === 'P2P') return 3_000
  }
  return 5_000
}

export type PreferredTransport = 'lan' | 'p2p' | 'turn' | 'relay'

export function networkRouteForNativeType(type: string | null | undefined): NetworkRoute {
  if (type === 'wifi' || type === 'ethernet') return 'local'
  if (type === undefined || type === null || type === 'unknown' || type === 'none') return 'unknown'
  return 'remote'
}

/**
 * Only confirmed moves between local-capable and remote networks trigger a
 * carrier health check. NetInfo reports `unknown` transiently during app
 * startup and Android network validation; treating that as a route change
 * tears down a healthy connection moments after it opens.
 */
export function shouldProbeForNetworkRoute(
  previous: NetworkRoute | undefined,
  next: NetworkRoute,
): boolean {
  return previous !== undefined
    && previous !== 'unknown'
    && next !== 'unknown'
    && previous !== next
}

/**
 * Keep LAN first whenever the device is on a local-capable network. ICE still
 * validates the candidate pair; this only expresses the preferred order to
 * the Host and Server control plane.
 */
export function automaticPreferredTransports(route: NetworkRoute): PreferredTransport[] {
  if (route === 'remote') return ['p2p', 'turn', 'relay']
  return ['lan', 'p2p', 'turn', 'relay']
}

export function initialProbeTransports(preferredTransports: readonly PreferredTransport[]): PreferredTransport[] {
  // The connection progress must show every route that AdaptiveTransport is
  // allowed to use. Previously this returned only the first direct group
  // (LAN/P2P), so TURN and Relay disappeared from the UI even though they
  // remained active fallbacks in the transport state machine.
  return [...preferredTransports]
}
