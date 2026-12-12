import { createHash, randomUUID } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import type { Duplex } from 'node:stream'
import { parseWireJson } from '@ds-harness-remote/protocol'
import { WebSocket, WebSocketServer } from 'ws'
import { z } from 'zod'
import type { P2pHistory, P2pObservation } from './p2p-history.js'

const join = z.strictObject({
  type: z.literal('join'),
  roomId: z.string().regex(/^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/),
  deviceId: z.string().regex(/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i)
    .refine(id => id !== '00000000-0000-0000-0000-000000000000').optional(),
})
const noRelay = (text: string) => !/\btyp\s+relay\b/i.test(text)
const sdp = z.string().max(32768).startsWith('v=0\r\n').refine(noRelay)
const signal = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('offer'), sdp }),
  z.strictObject({ type: z.literal('answer'), sdp }),
  z.strictObject({
    type: z.literal('ice'),
    candidate: z.strictObject({
      candidate: z.string().max(1024).regex(/^(?:candidate:[^\r\n]*)?$/).refine(noRelay),
      sdpMid: z.string().max(256).nullish(),
      sdpMLineIndex: z.number().int().min(0).max(65535).nullish(),
      usernameFragment: z.string().max(256).nullish(),
    }),
  }),
  z.strictObject({ type: z.literal('ready') }),
])

type Room = {
  first: WebSocket
  second?: WebSocket
  stage: 'joining' | 'offer' | 'answer' | 'ready'
  iceCount: number
  deadline: NodeJS.Timeout
  snapshot: P2pObservation
  writes: Promise<void>
}
type Outcome = P2pObservation['outcome']

function closeSocket(ws: WebSocket, code: number) {
  if (ws.readyState !== WebSocket.OPEN) return
  ws.close(code, 'signaling ended')
  const timer = setTimeout(() => ws.terminate(), 1000).unref()
  ws.once('close', () => clearTimeout(timer))
}

/** Separate admission, socket and history state. No DSH identities or TURN service. */
export class P2pSignaling {
  private readonly wss = new WebSocketServer({ noServer: true, maxPayload: 65536, perMessageDeflate: false })
  private readonly rooms = new Map<string, Room>()
  private readonly peers = new Map<WebSocket, string>()
  private readonly writes = new Set<Promise<void>>()
  private readonly iceServers: { urls: string[] }[]
  private readonly limits = new Map<string, number[]>()
  private shutdown?: Promise<void>

  constructor(stunUrls: readonly string[], private readonly history: P2pHistory, private readonly address: (req: IncomingMessage) => string) {
    // Never pass TURN URLs, credentials or private URI parameters to this public endpoint.
    const urls = stunUrls.filter(url => /^stuns?:(?:[a-z0-9.-]+|\[[a-f0-9:]+\])(?::\d{1,5})?$/i.test(url))
    this.iceServers = urls.length ? [{ urls }] : []
  }

  private allow(key: string, max: number, windowMs: number): boolean {
    const now = Date.now()
    if (this.limits.size >= 4096) {
      for (const [id, times] of this.limits) if (times[times.length - 1] <= now - 60000) this.limits.delete(id)
      if (this.limits.size >= 4096 && !this.limits.has(key)) return false
    }
    const times = this.limits.get(key) ?? []
    while (times.length && times[0] <= now - windowMs) times.shift()
    if (times.length >= max) return false
    times.push(now)
    this.limits.set(key, times)
    return true
  }

  upgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    const reject = (status: string) => { socket.end('HTTP/1.1 ' + status + '\r\nConnection: close\r\n\r\n') }
    if (this.shutdown || this.wss.clients.size >= 512 || this.writes.size >= 512) return reject('503 Service Unavailable')
    let ip: string
    try { ip = this.address(req) } catch { return reject('400 Bad Request') }
    if (!this.allow('global', 60, 1000) || !this.allow(ip, 30, 60000)) return reject('429 Too Many Requests')
    this.wss.handleUpgrade(req, socket, head, ws => this.accept(ws))
  }

  private accept(ws: WebSocket) {
    const hello = setTimeout(() => closeSocket(ws, 4008), 5000).unref()
    const leave = (outcome: Outcome, code: number) => {
      clearTimeout(hello)
      const id = this.peers.get(ws)
      if (id) this.finish(id, outcome, code)
      else closeSocket(ws, code)
    }
    ws.on('error', () => leave('invalid', 4008))
    ws.once('close', () => leave('disconnected', 1000))
    ws.on('message', (data, binary) => {
      if (ws.readyState !== WebSocket.OPEN) return
      if (binary || !Buffer.isBuffer(data)) return leave('invalid', 4008)
      try {
        const frame = parseWireJson(data)
        const id = this.peers.get(ws)
        if (id) return this.forward(id, ws, signal.parse(frame))
        clearTimeout(hello)
        this.join(ws, join.parse(frame))
      } catch {
        leave('invalid', 4008)
      }
    })
  }

  private join(ws: WebSocket, { roomId, deviceId }: z.infer<typeof join>) {
    const device = createHash('sha256').update('p2p-device-v1/' + (deviceId ?? randomUUID()).toLowerCase()).digest('hex')
    const existing = this.rooms.get(roomId)
    if (existing?.second) return closeSocket(ws, 4009)
    const room: Room = existing ?? {
      first: ws, stage: 'joining', iceCount: 0, writes: Promise.resolve(),
      deadline: setTimeout(() => this.finish(roomId, 'timeout', 1001), 60000).unref(),
      snapshot: {
        id: randomUUID(), initiatorId: device, responderId: null, createdAt: Date.now(),
        matchedAt: null, endedAt: null, initiatorReady: false, responderReady: false, outcome: 'waiting',
      },
    }
    if (existing) {
      room.second = ws
      room.snapshot = {
        ...room.snapshot, responderId: device, matchedAt: Math.max(room.snapshot.createdAt, Date.now()), outcome: 'matched',
      }
    } else {
      this.rooms.set(roomId, room)
    }
    this.peers.set(ws, roomId)

    // Reserve the slot synchronously. Serialize admission and final writes for
    // this room only, even when both clients join before the first write finishes.
    const snapshot = room.snapshot
    room.writes = room.writes.then(async () => {
      await this.history.record(snapshot)
      if (this.rooms.get(roomId) !== room) return
      if (!existing) {
        this.send(roomId, ws, { type: 'waiting' })
        return
      }
      const match = { type: 'matched', sessionId: snapshot.id, iceServers: this.iceServers }
      room.stage = 'offer'
      if (this.send(roomId, ws, { ...match, role: 'responder' })) {
        this.send(roomId, room.first, { ...match, role: 'initiator' })
      }
    }).catch(() => {
      if (this.rooms.get(roomId) === room) this.finish(roomId, 'overloaded', 4013)
    })
  }

  private forward(id: string, ws: WebSocket, frame: z.infer<typeof signal>) {
    const room = this.rooms.get(id)!
    const first = room.first === ws
    if (!room.second || room.stage === 'joining') return this.finish(id, 'invalid', 4008)
    switch (frame.type) {
      case 'offer':
        if (!first || room.stage !== 'offer') return this.finish(id, 'invalid', 4008)
        room.stage = 'answer'
        break
      case 'answer':
        if (first || room.stage !== 'answer') return this.finish(id, 'invalid', 4008)
        room.stage = 'ready'
        break
      case 'ice':
        // Candidate gathering can continue after the local open event.
        if (++room.iceCount > 128) return this.finish(id, 'invalid', 4008)
        break
      case 'ready': {
        const flag = first ? 'initiatorReady' : 'responderReady'
        if (room.stage !== 'ready' || room.snapshot[flag]) return this.finish(id, 'invalid', 4008)
        room.snapshot = { ...room.snapshot, [flag]: true }
        if (room.snapshot.initiatorReady && room.snapshot.responderReady) this.finish(id, 'ready', 1000)
        return
      }
    }
    this.send(id, first ? room.second : room.first, frame)
  }

  private send(id: string, target: WebSocket, frame: object): boolean {
    const data = JSON.stringify(frame)
    if (target.readyState !== WebSocket.OPEN || target.bufferedAmount + Buffer.byteLength(data) > 256 * 1024) {
      this.finish(id, 'overloaded', 4013)
      return false
    }
    target.send(data)
    return true
  }

  private finish(id: string, outcome: Outcome, code: number) {
    const room = this.rooms.get(id)
    if (!room) return
    this.rooms.delete(id)
    clearTimeout(room.deadline)
    for (const ws of [room.first, room.second]) {
      if (!ws) continue
      this.peers.delete(ws)
      closeSocket(ws, code)
    }
    const snapshot = room.snapshot
    const endedAt = Math.max(Date.now(), snapshot.matchedAt ?? snapshot.createdAt)
    const final = room.writes.then(() => this.history.record({ ...snapshot, endedAt, outcome }))
      .catch(() => { console.warn('[p2p] Failed to persist the final signaling state.') })
      .finally(() => this.writes.delete(final))
    this.writes.add(final)
  }

  close(): Promise<void> {
    if (this.shutdown) return this.shutdown
    for (const id of this.rooms.keys()) this.finish(id, 'disconnected', 1001)
    for (const ws of this.wss.clients) closeSocket(ws, 1001)
    this.wss.close()
    this.shutdown = Promise.all(this.writes).then(() => this.history.close())
    return this.shutdown
  }
}
