import { createServer } from 'node:http'
import { createHmac, randomInt, randomUUID, timingSafeEqual } from 'node:crypto'
import { WebSocketServer, WebSocket } from 'ws'

const maxFrame = 1024 * 1024
const validId = value => typeof value === 'string' && value.length > 0 && value.length <= 256
const validTicket = value => typeof value === 'string' && /^[\w-]{43}$/.test(value)

export function createRelay(secret) {
  if (!/^[\w-]{32,128}$/.test(secret ?? '')) throw new Error('Invalid DSH_RELAY_SECRET')
  const rooms = new Map()
  const server = createServer({ requestTimeout: 5000 }, (req, res) => {
    void reserve(req, res).catch(() => res.destroy())
  })

  async function reserve(req, res) {
    const reject = status => res.writeHead(status, { Connection: 'close' }).end()
    const token = Buffer.from(req.headers.authorization ?? '')
    if (req.method !== 'POST' || req.url !== '/reserve' || token.length !== 48) return reject(403)
    try {
      let body = ''
      req.setEncoding('utf8')
      for await (const chunk of req) {
        body += chunk
        if (body.length > 4096) return reject(413)
      }
      const signature = createHmac('sha256', secret).update('reserve:' + body).digest('base64url')
      if (!timingSafeEqual(token, Buffer.from('HMAC ' + signature))) return reject(403)
      const { connectionId, host, client, nodeId, issued, probe } = JSON.parse(body)
      if (![connectionId, host, client, nodeId].every(validId) || host === client ||
          !Number.isSafeInteger(issued) || Math.abs(Date.now() - issued) > 45000) return reject(400)
      if (rooms.size >= 512 || rooms.has(connectionId)) return reject(409)
      // A repeated reservation, even across a restart, cannot revive old attach tickets.
      const epoch = randomInt(1, 2 ** 48 - 1)
      const room = {
        id: connectionId, nodeId, epoch, expires: Date.now() + 45000,
        sides: new Map([[host, { peer: client }], [client, { peer: host }]]),
      }
      if (probe !== true) rooms.set(connectionId, room)
      const proof = createHmac('sha256', secret).update('ready:' + epoch + ':' + body).digest('base64url')
      res.writeHead(204, { 'x-relay-epoch': epoch, 'x-relay-proof': proof }).end()
    } catch { reject(400) }
  }
  server.maxConnections = 1200
  const ws = new WebSocketServer({ noServer: true, maxPayload: maxFrame, perMessageDeflate: false })
  server.on('upgrade', (req, socket, head) => {
    if (req.url !== '/ws') return socket.destroy()
    ws.handleUpgrade(req, socket, head, attach)
  })

  function release(room) {
    if (rooms.get(room.id) !== room) return
    rooms.delete(room.id)
    for (const { socket } of room.sides.values()) {
      if (socket?.readyState !== WebSocket.OPEN) continue
      if (socket.bufferedAmount > maxFrame) socket.terminate()
      else {
        socket.send(JSON.stringify({ v: 1, id: randomUUID(), timestamp: Date.now(), type: 'relay.detach',
          payload: { connectionId: room.id } }))
        socket.close(4001, 'CONNECTION_FAILED')
      }
    }
  }

  function attach(socket) {
    let room, side
    let counter = -1
    const deadline = setTimeout(() => socket.terminate(), 5000)
    socket.on('error', () => socket.terminate())
    socket.on('close', () => {
      clearTimeout(deadline)
      if (room) release(room)
    })
    socket.on('pong', () => { socket.alive = true })
    socket.alive = true
    socket.on('message', (raw, binary) => {
      try {
        if (binary || (!room && raw.length > 4096)) return socket.terminate()
        const { v, id, type, timestamp, payload: p } = JSON.parse(raw.toString())
        if (v !== 1 || !validId(id) || !Number.isSafeInteger(timestamp) || timestamp <= 0) return socket.terminate()
        if (!room) {
          const target = rooms.get(p.connectionId)
          const slot = target?.sides.get(p.deviceId)
          if (type !== 'relay.attach' || !slot || slot.socket || Date.now() >= target.expires ||
              slot.peer !== p.peerDeviceId || !validTicket(p.ticket)) return socket.terminate()
          const expected = createHmac('sha256', secret)
            .update(JSON.stringify(['relay.attach', target.nodeId, target.epoch, target.id, p.deviceId, slot.peer]))
            .digest('base64url')
          if (!timingSafeEqual(Buffer.from(expected), Buffer.from(p.ticket))) return socket.terminate()
          room = target
          side = slot
          side.socket = socket
          clearTimeout(deadline)
          // The initiator waits for ready before selecting Relay on Control.
          socket.send(JSON.stringify({ v, id: randomUUID(), timestamp: Date.now(), type: 'relay.ready',
            payload: { connectionId: room.id, epoch: room.epoch } }))
          return
        }
        if (rooms.get(room.id) !== room) return socket.terminate()
        const peer = room.sides.get(side.peer).socket
        if (type !== 'relay' || p.connectionId !== room.id || p.targetDeviceId !== side.peer ||
            !Number.isSafeInteger(p.counter) || p.counter <= counter ||
            typeof p.ciphertext !== 'string' || p.ciphertext.length < 22 ||
            Buffer.from(p.ciphertext, 'base64url').toString('base64url') !== p.ciphertext ||
            peer?.readyState !== WebSocket.OPEN || peer.bufferedAmount > 4 * maxFrame) return release(room)
        counter = p.counter
        peer.send(JSON.stringify({ v, id, type, timestamp, payload: { connectionId: room.id,
          targetDeviceId: side.peer, counter, ciphertext: p.ciphertext } }))
      } catch { socket.terminate() }
    })
  }

  const sweep = setInterval(() => {
    for (const room of rooms.values()) {
      if (Date.now() >= room.expires && [...room.sides.values()].some(side => !side.socket)) release(room)
    }
    for (const socket of ws.clients) {
      if (!socket.alive) socket.terminate()
      else if (socket.readyState === WebSocket.OPEN) {
        socket.alive = false
        socket.ping()
      }
    }
  }, 15000)
  sweep.unref()
  server.on('close', () => clearInterval(sweep))
  return server
}
