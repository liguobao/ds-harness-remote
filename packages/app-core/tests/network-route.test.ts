import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import { describe, expect, it } from 'vitest'
import {
  automaticPreferredTransports,
  initialProbeTransports,
  networkRouteForNativeType,
  shouldProbeForNetworkRoute,
} from '../src/lib/network-route'

describe('automatic transport routing', () => {
  it('orders transports according to confirmed network routes', async () => {
    await runScenarios([
      {
        name: 'prefers LAN before every fallback on local or unknown networks',
        run: () => {
          expect(automaticPreferredTransports('local')).toEqual(['lan', 'p2p', 'turn', 'relay'])
          expect(automaticPreferredTransports('unknown')).toEqual(['lan', 'p2p', 'turn', 'relay'])
        },
      },
      {
        name: 'keeps P2P, TURN, and Relay available off the local network',
        run: () => {
          expect(automaticPreferredTransports('remote')).toEqual(['p2p', 'turn', 'relay'])
        },
      },
      {
        name: 'classifies Wi-Fi and Ethernet as local routes',
        run: () => {
          expect(networkRouteForNativeType('wifi')).toBe('local')
          expect(networkRouteForNativeType('ethernet')).toBe('local')
          expect(networkRouteForNativeType('cellular')).toBe('remote')
          expect(networkRouteForNativeType('unknown')).toBe('unknown')
        },
      },
    ])
  }, 15000)

  it('shows every available fallback in connection progress', () => {
    expect(initialProbeTransports(['lan', 'p2p', 'turn', 'relay'])).toEqual(['lan', 'p2p', 'turn', 'relay'])
    expect(initialProbeTransports(['p2p', 'turn', 'relay'])).toEqual(['p2p', 'turn', 'relay'])
    expect(initialProbeTransports(['turn', 'relay'])).toEqual(['turn', 'relay'])
    expect(initialProbeTransports(['relay'])).toEqual(['relay'])
  })

  it('probes only between confirmed local and remote routes', () => {
    expect(shouldProbeForNetworkRoute('local', 'remote')).toBe(true)
    expect(shouldProbeForNetworkRoute('remote', 'local')).toBe(true)
    expect(shouldProbeForNetworkRoute(undefined, 'local')).toBe(false)
    expect(shouldProbeForNetworkRoute('unknown', 'local')).toBe(false)
    expect(shouldProbeForNetworkRoute('local', 'unknown')).toBe(false)
    expect(shouldProbeForNetworkRoute('local', 'local')).toBe(false)
  })
})
