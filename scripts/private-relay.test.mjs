import assert from 'node:assert/strict'
import { once } from 'node:events'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { WebSocket } from 'ws'
import { createRelay } from '../relayserver/server.js'
import { reserveRelay, relayConfig } from '../packages/plugin/src/independent-relay.ts'
import { NoiseIkSession, createNoisePrologue, generateKeyPair, fromBase64Url, toBase64Url } from '../packages/crypto/dist/index.js'
import { createRelayDataFrame, encodeRelayDataFrame, decodeRelayDataFrame } from '../packages/protocol/dist/index.js'

await test('Host reservation and client-first attach carry Noise in both directions', { timeout: 5000 }, async t => {
  const secret = randomUUID()
  const config = address => relayConfig({ DSH_RELAY_ENDPOINT: address, DSH_RELAY_SECRET: secret })
  assert.equal(config('8.8.8.8:8787').endpoint, 'ws://8.8.8.8:8787/ws')
  assert.equal(config('127.0.0.1:8787'), undefined)
  const node = createRelay(secret)
  const sockets = []
  t.after(() => {
    for (const socket of sockets) socket.terminate()
    node.close()
  })
  node.listen(0, '127.0.0.1')
  await once(node, 'listening')
  const connectionId = randomUUID()
  const endpoint = 'ws://127.0.0.1:' + node.address().port + '/ws'
  const probe = await reserveRelay({ secret, endpoint }, connectionId, 'host', 'client', true)
  assert.ok(probe)
  assert.equal(await reserveRelay({ secret: randomUUID(), endpoint }, connectionId, 'host', 'client', true), undefined)
  // A probe must not occupy a room or prevent a real connection using the same ID.
  const pair = await reserveRelay({ secret, endpoint }, connectionId, 'host', 'client')
  assert.ok(pair)
  async function attach(deviceId, peerDeviceId, ticket) {
    const socket = new WebSocket(endpoint)
    sockets.push(socket)
    await once(socket, 'open')
    socket.send(encodeRelayDataFrame(createRelayDataFrame('relay.attach', { connectionId, deviceId, peerDeviceId, ticket })))
    const ready = decodeRelayDataFrame((await once(socket, 'message'))[0].toString())
    assert.equal(ready.type, 'relay.ready')
    assert.deepEqual(ready.payload, { connectionId, epoch: pair.host.relayEpoch })
    return socket
  }
  const client = await attach('client', 'host', pair.client.relayTicket)
  const host = await attach('host', 'client', pair.host.relayTicket)
  const prologue = createNoisePrologue(connectionId, 'host', 'client')
  const session = (role, local, remote) => new NoiseIkSession({ role, prologue,
    localPrivateKey: local.privateKey, localPublicKey: local.publicKey, remotePublicKey: remote.publicKey })
  const h = generateKeyPair(), c = generateKeyPair()
  const initiator = session('initiator', c, h), responder = session('responder', h, c)
  t.after(() => { initiator.destroy(); responder.destroy() })
  responder.readHandshake(initiator.writeHandshake())
  initiator.readHandshake(responder.writeHandshake())
  async function exchange(source, target, sender, receiver, targetDeviceId) {
    const bytes = new TextEncoder().encode(randomUUID())
    const frame = createRelayDataFrame('relay', { connectionId, targetDeviceId, counter: 0,
      ciphertext: toBase64Url(sender.encrypt(bytes)) })
    source.send(encodeRelayDataFrame(frame))
    const received = decodeRelayDataFrame((await once(target, 'message'))[0].toString())
    assert.deepEqual(received, frame)
    assert.deepEqual(receiver.decrypt(fromBase64Url(received.payload.ciphertext)), bytes)
  }
  await exchange(client, host, initiator, responder, 'host')
  await exchange(host, client, responder, initiator, 'client')
})
