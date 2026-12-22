import { EventEmitter } from 'node:events'
import { afterEach, expect, it, vi } from 'vitest'
import { connect, generatePairKey } from '../src/node.js'
import { connect as browserConnect } from '../src/index.js'

const sockets = new Set<LocalSocket>()
const packets: Buffer[] = []
class LocalSocket extends EventEmitter {
  bind(_port: number, ready: () => void) {
    sockets.add(this)
    ready()
  }
  addMembership() {}
  setMulticastTTL() {}
  send(packet: Buffer) {
    packets.push(packet)
    queueMicrotask(() => {
      for (const socket of sockets) socket.emit('message', packet)
    })
  }
  close() { sockets.delete(this) }
}
vi.mock('node:dgram', () => ({ createSocket: () => new LocalSocket() }))
const create = vi.fn(() => { throw new Error('Reached RTC') })
const options = { mode: 'lan', factory: { create }, timeoutMs: 1000 } as const

afterEach(() => {
  expect(sockets.size).toBe(0)
  packets.length = 0
  create.mockClear()
})

it('requires a fresh authenticated exchange before starting either RTC peer', async () => {
  const pairKey = generatePairKey()
  const join = () => connect({ ...options, pairKey })
  await Promise.all([expect(join()).rejects.toThrow('Reached RTC'), expect(join()).rejects.toThrow('Reached RTC')])
  expect(create).toHaveBeenCalledTimes(2)
  expect(create).toHaveBeenCalledWith(expect.objectContaining({ iceServers: [] }))
  const replay = packets.splice(0)
  const abort = new AbortController()
  const pending = connect({ ...options, pairKey, signal: abort.signal, timeoutMs: 0 })
  await vi.waitFor(() => expect(sockets.size).toBe(1))
  for (const socket of sockets) {
    for (const packet of replay) socket.emit('message', packet)
  }
  abort.abort()
  await expect(pending).rejects.toMatchObject({ code: 'RTC_ABORTED' })
  expect(create).toHaveBeenCalledTimes(2)
})

it('times out across different keys without falling back to server signaling', async () => {
  const join = () => connect({ ...options, pairKey: generatePairKey(), timeoutMs: 100 })
  const timeout = { code: 'P2P_TIMEOUT' }
  await Promise.all([expect(join()).rejects.toMatchObject(timeout), expect(join()).rejects.toMatchObject(timeout)])
  expect(create).not.toHaveBeenCalled()
})

it('rejects ambiguous or unsupported signaling modes', async () => {
  const pairKey = generatePairKey()
  await expect(connect({ ...options, pairKey, host: 'https://example.org' })).rejects.toThrow(TypeError)
  await expect(browserConnect({ ...options, pairKey })).rejects.toThrow(TypeError)
})
