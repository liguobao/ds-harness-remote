import { appendFile } from 'node:fs/promises'

export interface P2pObservation {
  id: string
  initiatorId: string
  responderId: string | null
  createdAt: number
  matchedAt: number | null
  endedAt: number | null
  initiatorReady: boolean
  responderReady: boolean
  outcome: 'waiting' | 'matched' | 'ready' | 'disconnected' | 'invalid' | 'timeout' | 'overloaded'
}

export interface P2pHistory {
  record(snapshot: P2pObservation): Promise<void>
  close(): Promise<void>
}

/** Append one device observation per join and one summary per closed room.
 * The existing Store creates the private parent directory before the first join. */
export function fileP2pHistory(dataFile: string): P2pHistory {
  let pending = Promise.resolve()
  return {
    record(snapshot) {
      const device = snapshot.endedAt === null
      const row = device ? {
        deviceId: snapshot.responderId ?? snapshot.initiatorId,
        seenAt: snapshot.matchedAt ?? snapshot.createdAt,
        sessionId: snapshot.id,
      } : snapshot
      const file = dataFile + (device ? '.p2p-devices.jsonl' : '.p2p-connections.jsonl')
      const write = pending.then(() => appendFile(file, JSON.stringify(row) + '\n', { mode: 0o600 }))
      pending = write.catch(() => {})
      return write
    },
    close: () => pending,
  }
}
