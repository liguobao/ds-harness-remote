import { RtcChunkCodec as CoreChunkCodec } from '@ds-harness-remote/p2p'

// The benchmark clients also import this codec directly to emulate existing peers.
export class RtcChunkCodec extends CoreChunkCodec {
  constructor() { super('legacy') }
}
