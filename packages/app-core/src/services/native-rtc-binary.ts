import { Platform } from 'react-native'
import { requireOptionalNativeModule } from 'expo'
import { browserRtcFactory, type RtcBinarySender, type RtcPeerConnectionFactory } from '@ds-harness-remote/webrtc'

type NativeRtc = {
  isAvailable(): boolean
  enableReceive?(peer: number, tag: string): boolean
  takeBinary?(peer: number, tag: string, handle: number): Uint8Array | null
  send(peerConnectionId: number, reactTag: string, payload: Uint8Array): void
}

export function createNativeRtcSender(native: NativeRtc | undefined): RtcBinarySender | undefined {
  try { if (!native?.isAvailable()) return undefined } catch { return undefined }
  return (channel, data) => {
    // These fields belong to the pinned react-native-webrtc 124 data channel.
    // A different/native-less implementation retains its own public send method.
    const raw = channel as { _peerConnectionId?: unknown; _reactTag?: unknown; _takeBinary?: NativeRtc['takeBinary'] } | null
    if (!raw || typeof raw._peerConnectionId !== 'number' || !Number.isSafeInteger(raw._peerConnectionId)
      || raw._peerConnectionId < 0 || raw._peerConnectionId > 0x7fffffff
      || typeof raw._reactTag !== 'string' || !raw._reactTag || raw._reactTag.length > 128) return false
    // Install once before the first outbound handshake. Older modules and
    // channels without a native inbox keep the original Base64 event path.
    if (!raw._takeBinary && native.takeBinary && native.enableReceive?.(raw._peerConnectionId, raw._reactTag)) {
      raw._takeBinary = native.takeBinary.bind(native)
    }
    native.send(raw._peerConnectionId, raw._reactTag, new Uint8Array(data))
    return true
  }
}

let checked = false
let sender: RtcBinarySender | undefined
export function nativeRtcFactory(localNetwork = false): RtcPeerConnectionFactory | undefined {
  if (!checked) {
    checked = true
    sender = createNativeRtcSender(requireOptionalNativeModule<NativeRtc>('RemoteWebRtcBinary') ?? undefined)
  }
  // Apply per dial. Never cache the network choice with the binary sender.
  const lowCost = localNetwork && Platform.OS === 'android'
  if (!sender && (!lowCost || typeof RTCPeerConnection === 'undefined')) return undefined
  return browserRtcFactory({ sendBinary: sender, candidateNetworkPolicy: lowCost ? 'low_cost' : undefined })
}
