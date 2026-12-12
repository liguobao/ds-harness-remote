import { randomBytes, randomUUID } from 'node:crypto'
import { on, once } from 'node:events'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import { WebSocket } from 'ws'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import { parseIceConfig } from '../src/ice.js'
import type { P2pHistory, P2pObservation } from '../src/p2p-history.js'
import { createRemoteServer } from '../src/server.js'

const origin = 'https://remote.example.org'
const path = '/ws/v1/p2p'
const stunUrls = ['stun:public.example.org:3478']
const offer = { type: 'offer', sdp: 'v=0\r\ns=offer\r\n' }
const answer = { type: 'answer', sdp: 'v=0\r\ns=answer\r\n' }
const ice = { type: 'ice', candidate: { candidate: 'candidate:1 1 udp 1 192.0.2.5 1234 typ host', sdpMid: '0', sdpMLineIndex: 0 } }
const room = () => randomBytes(32).toString('base64url')

async function start(enabled: boolean | 'unset' | 'files' = true, trustedProxyIps: string[] = []) {
  const dir = mkdtempSync(join(tmpdir(), 'p2p-'))
  const dataFile = join(dir, 'state.json')
  const snapshots: P2pObservation[] = []
  const history: P2pHistory = {
    async record(item) { snapshots.push({ ...item }) },
    async close() {},
  }
  const app = createRemoteServer({
    account: 'owner@example.org', password: 'local-test-password', publicUrl: origin, dataFile,
    trustedProxyIps, logLevel: 'silent',
    ice: parseIceConfig({
      DSH_SERVER_STUN_URLS: stunUrls.join(','),
      DSH_SERVER_TURN_URLS: 'turn:internal.example.org:3478', DSH_SERVER_TURN_SECRET: 'fixture',
    }),
    p2p: enabled === 'unset' ? undefined : enabled === 'files' ? { enabled: true } : { enabled, history },
  })
  let closing: Promise<void> | undefined
  const stop = () => closing ??= app.close()
  onTestFinished(async () => {
    try { await stop() } finally { rmSync(dir, { recursive: true, force: true }) }
  })
  app.server.listen(0, '127.0.0.1')
  await once(app.server, 'listening')
  const base = 'ws://127.0.0.1:' + (app.server.address() as { port: number }).port
  return { base, snapshots, history, dataFile, dir, stop }
}

function upgradeStatus(url: string, headers: Record<string, string> = {}): Promise<number> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers })
    ws.once('error', reject)
    ws.once('open', () => { resolve(101); ws.terminate() })
    ws.once('unexpected-response', (_, res) => { res.resume(); resolve(res.statusCode!); ws.terminate() })
  })
}

async function connect(base: string, route = path) {
  const ws = new WebSocket(base + route, { origin, headers: { 'X-Forwarded-For': '192.0.2.1' } })
  await once(ws, 'open')
  const messages = on(ws, 'message', { close: ['close'] })
  return {
    send: (frame: object) => ws.send(JSON.stringify(frame)),
    close: () => ws.close(),
    closed: once(ws, 'close').then(([code]) => code),
    async next() {
      const { done, value } = await messages.next()
      if (done) return undefined
      expect(value[1]).toBe(false)
      return JSON.parse(value[0].toString())
    },
  }
}

async function match(base: string, roomId = room(), deviceId = randomUUID()) {
  const first = await connect(base)
  first.send({ type: 'join', roomId, deviceId })
  expect(await first.next()).toEqual({ type: 'waiting' })
  const second = await connect(base)
  second.send({ type: 'join', roomId })
  const { sessionId, ...matched } = await first.next()
  expect(sessionId).toEqual(expect.any(String))
  expect(matched).toEqual({ type: 'matched', role: 'initiator', iceServers: [{ urls: stunUrls }] })
  expect(await second.next()).toEqual({ ...matched, role: 'responder', sessionId })
  return { first, second, sessionId }
}

it('keeps public signaling opt-in and enforces origin, exact path and trusted proxy checks', async () => {
  await runScenarios((['unset', false] as const).map(enabled => ({
    name: String(enabled), run: async () => {
      const { base, dir } = await start(enabled)
      expect(await upgradeStatus(base + path)).toBe(403)
      expect(readdirSync(dir)).toEqual(['state.json'])
    },
  })))
  const { base, snapshots } = await start(true, ['127.0.0.1'])
  const forwarded = { 'X-Forwarded-For': '192.0.2.1' }
  expect(await upgradeStatus(base + path, { ...forwarded, origin: 'https://other.example.org' })).toBe(403)
  expect(await upgradeStatus(base + path + '?a=b', forwarded)).toBe(403)
  expect(await upgradeStatus(base + path)).toBe(400)
  expect(await upgradeStatus(base + path, { 'X-Forwarded-For': '192.0.2.1, 192.0.2.2' })).toBe(400)
  const control = await connect(base, '/ws/v1/connect')
  control.send({ type: 'join', roomId: room() })
  expect(await control.closed).toBe(4001)
  expect(snapshots).toHaveLength(0)
  await match(base)
})

it('keeps rooms and DSH data isolated while relaying only direct WebRTC signals', async () => {
  const { base, snapshots, dataFile } = await start()
  const before = readFileSync(dataFile)
  const roomId = room(), deviceId = randomUUID()
  const { first, second, sessionId } = await match(base, roomId, deviceId)
  const other = await match(base, room(), deviceId)
  const third = await connect(base)
  third.send({ type: 'join', roomId })
  expect(await third.closed).toBe(4009)
  first.send(ice)
  first.send(offer)
  expect(await second.next()).toEqual(ice)
  expect(await second.next()).toEqual(offer)
  second.send(answer)
  expect(await first.next()).toEqual(answer)
  first.send({ type: 'ready' })
  first.send(ice)
  expect(await second.next()).toEqual(ice)
  second.send({ type: 'ready' })
  expect(await Promise.all([first.closed, second.closed])).toEqual([1000, 1000])
  other.first.send(offer)
  expect(await other.second.next()).toEqual(offer)
  other.first.close()
  await other.second.closed
  expect(other.sessionId).not.toBe(sessionId)
  const pair = snapshots.filter(item => item.id === sessionId)
  expect(pair.map(item => item.outcome)).toEqual(['waiting', 'matched', 'ready'])
  expect(pair[2]).toEqual({
    id: sessionId, initiatorId: expect.stringMatching(/^[a-f0-9]{64}$/), responderId: expect.stringMatching(/^[a-f0-9]{64}$/),
    createdAt: expect.any(Number), matchedAt: expect.any(Number), endedAt: expect.any(Number),
    initiatorReady: true, responderReady: true, outcome: 'ready',
  })
  const disconnected = snapshots.find(item => item.id === other.sessionId && item.outcome === 'disconnected')
  expect(disconnected?.initiatorId).toBe(pair[2].initiatorId)
  expect(disconnected?.responderId).not.toBe(pair[2].responderId)
  expect(JSON.stringify(snapshots)).not.toContain(roomId)
  expect(JSON.stringify(snapshots)).not.toContain(deviceId)
  expect(readFileSync(dataFile).equals(before)).toBe(true)
})

it('rejects relay traffic, extra targets and invalid role or order without forwarding the frame', async () => {
  const { base } = await start()
  const roomId = room()
  await runScenarios([
    { name: 'application relay', frame: { type: 'relay', data: 'ignored' } },
    { name: 'target injection', frame: { ...offer, target: 'other' } },
    { name: 'SDP relay', frame: { ...offer, sdp: 'v=0\r\na=candidate:1 1 udp 1 192.0.2.5 1234 typ   ReLaY\r\n' } },
    { name: 'ICE relay', frame: { type: 'ice', candidate: { candidate: 'candidate:1 1 udp 1 192.0.2.5 1234 typ relay' } } },
    { name: 'wrong role', frame: offer, responder: true },
    { name: 'premature ready', frame: { type: 'ready' } },
  ].map(({ name, frame, responder }) => ({
    name, run: async () => {
      const { first, second } = await match(base, roomId)
      const [sender, receiver] = responder ? [second, first] : [first, second]
      sender.send(frame)
      expect(await Promise.all([first.closed, second.closed])).toEqual([4008, 4008])
      expect(await receiver.next()).toBeUndefined()
    },
  })))
})

it('fails closed if history cannot admit the second device and frees the room', async () => {
  const { base, history } = await start()
  const roomId = room()
  const first = await connect(base)
  first.send({ type: 'join', roomId })
  expect(await first.next()).toEqual({ type: 'waiting' })
  const record = history.record
  history.record = async item => {
    if (item.outcome === 'matched') throw new Error('Storage unavailable')
    await record(item)
  }
  const second = await connect(base)
  second.send({ type: 'join', roomId })
  expect(await Promise.all([first.closed, second.closed])).toEqual([4013, 4013])
  expect(await first.next()).toBeUndefined()
  expect(await second.next()).toBeUndefined()
  history.record = record
  await match(base, roomId)
})

it('flushes separate local device and connection records on shutdown without keeping signaling data', async () => {
  const { base, dataFile, stop } = await start('files')
  const roomId = room(), deviceId = randomUUID()
  const { first, second, sessionId } = await match(base, roomId, deviceId)
  first.send(offer)
  expect(await second.next()).toEqual(offer)
  await stop()
  const rows = (name: string) => readFileSync(dataFile + '.p2p-' + name + '.jsonl', 'utf8')
    .trim().split('\n').map(line => JSON.parse(line))
  const devices = rows('devices')
  const connections = rows('connections')
  expect(devices).toHaveLength(2)
  expect(connections).toHaveLength(1)
  expect(connections[0]).toMatchObject({
    id: sessionId, initiatorId: devices[0].deviceId, responderId: devices[1].deviceId, outcome: 'disconnected',
  })
  for (const device of devices) {
    expect(device).toEqual({ sessionId, deviceId: expect.stringMatching(/^[a-f0-9]{64}$/), seenAt: expect.any(Number) })
  }
  const saved = JSON.stringify([devices, connections])
  for (const value of [roomId, deviceId, 's=offer', '192.0.2.1']) expect(saved).not.toContain(value)
})
