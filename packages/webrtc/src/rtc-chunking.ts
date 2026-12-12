import { RtcChunkCodec as CoreChunkCodec } from 'rtc-channel-core'

// The benchmark clients also import this codec directly to emulate existing peers.
export class RtcChunkCodec extends CoreChunkCodec {
  constructor() { super('legacy') }
}
