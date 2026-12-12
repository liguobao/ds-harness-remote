import {
  RtcDataChannelTransport as CoreTransport,
  type RtcDataChannelTransportOptions as CoreOptions,
} from '@ds-harness-remote/p2p'

export * from '@ds-harness-remote/p2p'
export { RtcChunkCodec } from './rtc-chunking.js'

// DSH v1 peers expect this label and reject single-fragment RTCH envelopes.
export const RTC_DATA_CHANNEL_LABEL = 'dsh'
export type RtcDataChannelTransportOptions = Omit<CoreOptions, 'framing'>

class DshRtcDataChannelTransport extends CoreTransport {
  constructor(options: RtcDataChannelTransportOptions) {
    super({ ...options, channelLabel: options.channelLabel ?? RTC_DATA_CHANNEL_LABEL, framing: 'legacy' })
  }
}

export { DshRtcDataChannelTransport as RtcDataChannelTransport }
