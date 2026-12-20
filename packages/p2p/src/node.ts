// Only the Node conditional export can load native WebRTC. Browser bundles
// and consumers of the low-level transport don't need the optional backend.
import { connectLan } from './lan.js'
import { connect as server, type ConnectOptions, type Peer } from './connect-p2p.js'
import { RtcConnectError } from './rtc-data-channel.js'
import type { RtcPeerConnection } from './rtc-adapter.js'
import { generatePairKey } from './shared-key.js'
export * from './index.js'

declare const process: {
  versions: { electron?: string }
  env: { ELECTRON_RUN_AS_NODE?: string }
}

export async function connect(options: ConnectOptions): Promise<Peer> {
  const open = options.mode === 'lan' ? connectLan : server
  if (options.factory || options.signal?.aborted || typeof RTCPeerConnection !== 'undefined') {
    return open(options)
  }
  if (process.versions.electron !== undefined || process.env.ELECTRON_RUN_AS_NODE !== '1') {
    throw new RtcConnectError('RTC_UNAVAILABLE', 'Run standalone Node.js with ELECTRON_RUN_AS_NODE=1.')
  }

  // Keep the package optional even for Node consumers supplying their own factory.
  const backend = '@roamhq/wrtc'
  const { default: wrtc } = await import(backend).catch(() => {
    throw new RtcConnectError('RTC_UNAVAILABLE', 'Cannot load @roamhq/wrtc. Install it for your Node.js platform.')
  })
  return open({
    ...options,
    factory: {
      create: ({ iceServers }): RtcPeerConnection => new wrtc.RTCPeerConnection({ iceServers }),
    },
  })
}

const dsHarnessRemote = { connect, generatePairKey } as const
export default dsHarnessRemote
