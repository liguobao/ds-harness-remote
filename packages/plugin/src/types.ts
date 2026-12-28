import type { RemoteMessage, SameLinkIpv6Pair } from '@ds-harness-remote/protocol'

export interface AuthenticatedPeerChannel {
  /**
   * Attestation supplied by the Noise/control-plane integration. Implementors
   * must expose this channel only after both the Noise IK transcript and the
   * Server authorization for this exact connection have been verified.
   * Absence of membership requires a separate, live Agent Share lease.
   */
  readonly security: {
    protocol: 'Noise_IK_25519_ChaChaPoly_SHA256'
    connectionId: string
    membershipId?: string
  }
  readonly memberRelayUpload?: boolean
  readonly maxUploadBytes?: number
  readonly peerDeviceId: string
  readonly peerIdentityKey: string
  readonly sameLinkIpv6Endpoints?: (pair?: SameLinkIpv6Pair) => Promise<string[]>
  readonly lanWebAddress?: (pair?: SameLinkIpv6Pair) => Promise<string | undefined>
  readonly mode?: 'LAN' | 'P2P' | 'TURN' | 'Relay'
  readonly createTransportUpgradeHost?: (publishEvent: (message: RemoteMessage) => Promise<void>) => import('./transport-upgrade.js').TransportUpgradeHost | undefined
  readonly maxSecureMessageBytes?: number
  enableLargeSecureMessages?(): void
  send(message: RemoteMessage): Promise<void>
  sendEncoded?(message: RemoteMessage, encoded: Uint8Array): Promise<void>
  /** Only for the single head of the controller's bounded directory queue. */
  sendDirectory?(message: RemoteMessage, encoded: Uint8Array): Promise<void>
  onMessage(handler: (message: RemoteMessage) => void): () => void
  close(code?: string): Promise<void>
}
