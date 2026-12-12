import { connect } from './connect-p2p.js'
import { generatePairKey } from './shared-key.js'

export * from './rtc-adapter.js'
export * from './rtc-chunking.js'
export * from './rtc-data-channel.js'
export { DirectPreferredRace } from './direct-preferred-race.js'
export type { ConnectOptions, Peer } from './connect-p2p.js'
export { connect, generatePairKey }

const dsHarnessRemote = { connect, generatePairKey } as const
export default dsHarnessRemote
