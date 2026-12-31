import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHmac, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import WebSocket from 'ws'
import { createRelay } from './server.js'

const frame = (type, payload) => JSON.stringify({ v: 1, id: randomUUID(), type, timestamp: Date.now(), payload })

await test('one-time attach is bound to both devices and closes both sockets on a replay', { timeout: 5000 }, async t => {
  const secret = randomUUID()
  const server = createRelay(secret)
  const sockets = []
  t.after(() => {
    for (const socket of sockets) socket.terminate()
    server.close()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const nodeId = '127.0.0.1:' + server.address().port
  const connectionId = randomUUID()
  const body = JSON.stringify({ connectionId, host: 'host', client: 'client', nodeId, issued: Date.now() })
  const reserve = key => fetch('http://' + nodeId + '/reserve', {
    method: 'POST', body,
    headers: { authorization: 'HMAC ' + createHmac('sha256', key).update('reserve:' + body).digest('base64url') },
  })
  assert.equal((await reserve(randomUUID())).status, 403)
  const response = await reserve(secret)
  assert.equal(response.status, 204)
  const epoch = Number(response.headers.get('x-relay-epoch'))
  assert.equal((await reserve(secret)).status, 409)
  async function attach(deviceId, peerDeviceId, accepted) {
    const socket = new WebSocket('ws://' + nodeId + '/ws')
    sockets.push(socket)
    await once(socket, 'open')
    const ticket = createHmac('sha256', secret)
      .update(JSON.stringify(['relay.attach', nodeId, epoch, connectionId, deviceId, peerDeviceId])).digest('base64url')
    socket.send(frame('relay.attach', { connectionId, deviceId, peerDeviceId, ticket }))
    if (accepted) assert.equal(JSON.parse((await once(socket, 'message'))[0]).type, 'relay.ready')
    else await once(socket, 'close')
    return socket
  }
  await attach('client', 'other', false)
  const client = await attach('client', 'host', true)
  await attach('client', 'host', false)
  const host = await attach('host', 'client', true)
  const data = frame('relay', { connectionId, targetDeviceId: 'host', counter: 0, ciphertext: Buffer.alloc(16).toString('base64url') })
  client.send(data)
  assert.equal((await once(host, 'message'))[0].toString(), data)
  const closed = Promise.all([once(client, 'close'), once(host, 'close')])
  client.send(data)
  assert.equal(JSON.parse((await once(host, 'message'))[0]).type, 'relay.detach')
  await closed
  const renewed = await reserve(secret)
  assert.equal(renewed.status, 204)
  assert.notEqual(Number(renewed.headers.get('x-relay-epoch')), epoch)
  await attach('client', 'host', false)
})
