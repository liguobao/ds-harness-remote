import { createEvent, createRpcError, createRpcRequest, createRpcResponse, encodeMessage, type RemoteMessage } from '@ds-harness-remote/protocol'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import { ConnectionController } from '../src/connection-controller.js'
import type { IdentityStore } from '../src/identity-store.js'
import type { RpcRouter } from '../src/rpc-router.js'
import type { AuthenticatedPeerChannel } from '../src/types.js'

const list = (id: string, endpoint = 'session/list') => createRpcRequest('harness.remote.call', { endpoint }, id)
const transfer = (totalChunks: number, streamId = 'dsh') => createEvent('harness.remote.frame', {
  streamId, hasValue: true, transfer: { kind: 'chunked', transferId: 'snapshot', totalChunks, totalBytes: totalChunks * 512 * 1024 },
})
const read = (index: number) => createRpcRequest('harness.remote.transfer.read', { transferId: 'snapshot', index }, 'chunk-' + index)
const follow = (streamId = 'dsh') => createRpcRequest('harness.remote.stream.open', {
  endpoint: 'session/follow', streamId, payload: { args: { request: { address: { sessionId: 's' } } } },
}, 'open-' + streamId)
const watch = (request: unknown) => createRpcRequest('harness.remote.stream.open', {
  endpoint: 'agentBackends/watch', streamId: 'agent', payload: { args: { request } },
}, 'watch')
const agent = (op: string) => createRpcRequest('harness.remote.call', {
  endpoint: 'agentBackends/call', payload: { args: { request: op === 'preview'
    ? { op, backend: 'codex', sessionId: 's' }
    : { op, feed: true, key: 'codex/s' } } },
}, op)
const snapshot = (streamId = 'dsh') => createEvent('harness.remote.frame', {
  streamId, hasValue: true, value: { type: 'snapshot', header: { sessionId: 's' }, events: [{ seq: 99 }] },
})

function fixture(custom?: (message: RemoteMessage) => Promise<RemoteMessage> | undefined) {
  const publishers = new Map<string, (message: RemoteMessage) => Promise<void>>()
  const controller = new ConnectionController(
    { isTrusted: () => true } as unknown as IdentityStore,
    (context, publish) => {
      publishers.set(context.connectionId, publish)
      return {
        closePeerStreams: async () => {},
        handle: async (message: RemoteMessage) => {
          const reply = custom?.(message)
          if (reply) return reply
          const size = message.id.startsWith('huge') ? 3 * 1024 * 1024
            : message.id === 'tiny' ? 1 : 160 * 1024
          return createRpcResponse(message.id, { ok: true, value: { items: [{ sessionId: message.id, title: 'x'.repeat(size) }] } })
        },
      } as unknown as RpcRouter
    },
  )
  return {
    controller,
    async connect(id = 'phone', mode: AuthenticatedPeerChannel['mode'] = 'Relay') {
      const sent: RemoteMessage[] = []
      let push!: (message: RemoteMessage) => void
      const transport = vi.fn(async (message: RemoteMessage, encoded?: Uint8Array) => {
        sent.push(message)
        if (encoded) expect(Buffer.compare(encoded, encodeMessage(message))).toBe(0)
      })
      const channel = {
        security: { protocol: 'Noise_IK_25519_ChaChaPoly_SHA256', connectionId: id, membershipId: 'trusted' },
        peerDeviceId: 'owner', peerIdentityKey: 'trusted', mode,
        onMessage: handler => { push = handler; return () => {} },
        sendEncoded: transport, send: transport, close: vi.fn(async () => {}),
      } satisfies AuthenticatedPeerChannel
      await controller.accept(channel)
      const order = () => sent.map(({ payload }) => {
        const row = payload as { requestId?: string; data: { streamId: string } }
        return row.requestId ?? row.data.streamId
      })
      return { channel, push, transport, sent, order, publish: publishers.get(id)! }
    },
  }
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
})

afterEach(() => {
  vi.useRealTimers()
})

it('prioritizes the follow snapshot and a pending scrollback read ahead of the entire list backlog', async () => {
  let release!: () => void
  const phone = await fixture(message => message.id === 'older'
    ? new Promise(resolve => { release = () => resolve(createRpcResponse(message.id, { records: [] })) })
    : undefined).connect()
  phone.push(list('huge-bundles', 'pluginManager/listBundles'))
  phone.push(list('plugins', 'pluginManager/listPlugins'))
  for (const id of ['a', 'b', 'c', 'd']) phone.push(list(id))
  phone.push(follow())
  await vi.advanceTimersByTimeAsync(700)
  expect(phone.order()).toEqual(['open-dsh'])
  phone.push(list('older', 'session/page'))
  await phone.publish(snapshot())
  await vi.advanceTimersByTimeAsync(1_000)
  expect(phone.order()).toEqual(['open-dsh', 'dsh'])
  release()
  await vi.advanceTimersByTimeAsync(1)
  expect(phone.order()).toEqual(['open-dsh', 'dsh', 'older', 'huge-bundles', 'plugins', 'a', 'b', 'c', 'd'])
})

it('protects an agent watch handshake and its first history without accepting rejected streams', async () => {
  await runScenarios(['node', 'key', 'denied'].map(name => ({
    name, run: async () => {
      const phone = await fixture(message => name === 'denied' && message.id === 'watch'
        ? Promise.resolve(createRpcError(message.id, 'INVALID_MESSAGE', 'invalid')) : undefined).connect()
      phone.push(watch(name === 'node' ? { node: 'phone' } : { key: 'codex/s' }))
      phone.push(list('bundles', 'pluginManager/listBundles'))
      await vi.advanceTimersByTimeAsync(500)
      if (name === 'denied') {
        expect(phone.sent[0]).toMatchObject({ type: 'rpc.error' })
        expect(phone.order()).toEqual(['watch', 'bundles'])
        return
      }
      expect(phone.order()).toEqual(['watch'])
      const value = name === 'node' ? { v: 1, node: 'host' } : { key: 'codex/s', events: [] }
      await phone.publish(createEvent('harness.remote.frame', { streamId: 'agent', hasValue: true, value }))
      if (name === 'node') {
        await vi.advanceTimersByTimeAsync(600)
        expect(phone.order()).toEqual(['watch', 'agent'])
        phone.push(agent('attach'))
        await vi.advanceTimersByTimeAsync(900)
      }
      expect(phone.order().at(-1)).toBe('bundles')
      expect(vi.getTimerCount()).toBe(0)
    },
  })))
})

it('retains one bounded handoff across discovery close only after delivering the node', async () => {
  await runScenarios(['key', 'idle', 'cancelled'].map(name => ({
    name, run: async () => {
      const phone = await fixture().connect()
      phone.push(watch({ node: 'phone' }))
      phone.push(list('plugins', 'pluginManager/listPlugins'))
      await vi.advanceTimersByTimeAsync(100)
      if (name !== 'cancelled') {
        await phone.publish(createEvent('harness.remote.frame', {
          streamId: 'agent', hasValue: true, value: { v: 1, node: 'host' },
        }))
      }
      phone.push(createRpcRequest('harness.remote.stream.close', { streamId: 'agent' }, 'close'))
      await vi.advanceTimersByTimeAsync(1)
      await phone.publish(createEvent('harness.remote.stream.closed', { streamId: 'agent', reason: 'cancelled' }))
      await vi.advanceTimersByTimeAsync(599)
      expect(phone.order().includes('plugins')).toBe(name === 'cancelled')
      if (name === 'key') {
        phone.push(watch({ key: 'codex/s' }))
        await vi.advanceTimersByTimeAsync(500)
        expect(phone.order()).not.toContain('plugins')
        await phone.publish(createEvent('harness.remote.frame', {
          streamId: 'agent', hasValue: true, value: { key: 'codex/s', events: [] },
        }))
        await vi.advanceTimersByTimeAsync(1)
      } else if (name === 'idle') {
        await vi.advanceTimersByTimeAsync(249)
        expect(phone.order()).not.toContain('plugins')
        await vi.advanceTimersByTimeAsync(1)
      }
      expect(phone.order().filter(id => id === 'plugins')).toHaveLength(1)
      expect(vi.getTimerCount()).toBe(0)
    },
  })))
})

it('protects an agent preview and gives the next subscription a round trip after attach', async () => {
  let complete!: () => void
  const phone = await fixture(message => message.id === 'preview'
    ? new Promise(resolve => { complete = () => resolve(createRpcResponse(message.id, { events: [] })) })
    : undefined).connect()
  phone.push(list('huge-directory'))
  await vi.advanceTimersByTimeAsync(110)
  phone.push(agent('attach'))
  await vi.advanceTimersByTimeAsync(650)
  phone.push(agent('preview'))
  await vi.advanceTimersByTimeAsync(1_000)
  expect(phone.order()).toEqual(['attach'])
  complete()
  await vi.advanceTimersByTimeAsync(1)
  expect(phone.order()).toEqual(['attach', 'preview', 'huge-directory'])
})

it('prioritizes native agent history but leaves unrelated agent requests alone', async () => {
  await runScenarios((['codex.app.call', 'agent.acp.call'] as const).map(method => ({
    name: method, run: async () => {
      let release!: () => void
      const phone = await fixture(message => message.id === 'history'
        ? new Promise(resolve => { release = () => resolve(createRpcResponse(message.id, { events: [] })) })
        : undefined).connect()
      phone.push(list('directory'))
      phone.push(createRpcRequest(method, { method: 'dsh/sessionHistory', params: {} }, 'history'))
      phone.push(createRpcRequest(method, { method: 'other', params: {} }, 'other'))
      await vi.advanceTimersByTimeAsync(100)
      expect(phone.order()).toEqual(['other'])
      release()
      await vi.advanceTimersByTimeAsync(1)
      expect(phone.order()).toEqual(['other', 'history', 'directory'])
    },
  })))
})

it('can receive the snapshot before the open reply without blocking a different connection', async () => {
  let finishOpen!: () => void
  const setup = fixture(message => message.id === 'open-dsh'
    ? new Promise(resolve => { finishOpen = () => resolve(createRpcResponse(message.id, { opened: true, streamId: 'dsh' })) })
    : undefined)
  const one = await setup.connect('one')
  const two = await setup.connect('two')
  one.push(follow())
  one.push(list('first'))
  two.push(list('second'))
  await two.publish(snapshot())
  await vi.advanceTimersByTimeAsync(100)
  expect(two.order()).toEqual(['dsh', 'second'])
  expect(one.order()).toEqual([])
  await one.publish(snapshot())
  await vi.advanceTimersByTimeAsync(1)
  expect(one.order()).toEqual(['dsh', 'first'])
  finishOpen()
  await vi.advanceTimersByTimeAsync(1)
  expect(one.order()).toEqual(['dsh', 'first', 'open-dsh'])
  expect(vi.getTimerCount()).toBe(0)
})

it('holds only the matching DSH transfer across read round trips and releases it on the final chunk', async () => {
  const phone = await fixture().connect()
  phone.push(follow())
  phone.push(list('catalogue'))
  await vi.advanceTimersByTimeAsync(100)
  await phone.publish(transfer(3, 'dsh'))
  for (let index = 0; index < 3; index++) {
    await vi.advanceTimersByTimeAsync(650)
    phone.push(read(index))
  }
  await vi.advanceTimersByTimeAsync(100)
  expect(phone.sent.filter(message => message.type === 'rpc.response').map(message =>
    (message.payload as { requestId: string }).requestId))
    .toEqual(['open-dsh', 'chunk-0', 'chunk-1', 'chunk-2', 'catalogue'])
})

it('releases DSH reservations on refusal, cancellation, stream termination and missing first frames', async () => {
  await runScenarios(['refused', 'cancelled', 'closed', 'timeout', 'transfer-error', 'abandoned', 'transfer-close'].map(name => ({
    name, run: async () => {
      const phone = await fixture(message => (name === 'refused' && message.id === 'open-dsh')
        || (name === 'transfer-error' && message.id === 'chunk-0')
        ? Promise.resolve(createRpcError(message.id, 'INVALID_MESSAGE', 'invalid')) : undefined).connect()
      phone.push(follow())
      phone.push(list('directory'))
      await vi.advanceTimersByTimeAsync(100)
      if (name !== 'refused') expect(phone.sent).toHaveLength(1)
      if (name === 'cancelled') phone.push(createRpcRequest('harness.remote.stream.close', { streamId: 'dsh' }, 'close'))
      if (name === 'closed') await phone.publish(createEvent('harness.remote.stream.closed', { streamId: 'dsh', reason: 'failed' }))
      if (name === 'timeout') await vi.advanceTimersByTimeAsync(5_000)
      if (name === 'transfer-error' || name === 'abandoned' || name === 'transfer-close') {
        await phone.publish(transfer(10, 'dsh'))
        if (name === 'transfer-error') phone.push(read(0))
        else if (name === 'transfer-close') phone.push(createRpcRequest('harness.remote.transfer.close', { transferId: 'snapshot' }, 'close'))
        else await vi.advanceTimersByTimeAsync(900)
      }
      await vi.advanceTimersByTimeAsync(100)
      expect(phone.sent.at(-1)).toMatchObject({ payload: { requestId: 'directory' } })
      expect(phone.channel.close).not.toHaveBeenCalled()
      expect(vi.getTimerCount()).toBe(0)
    },
  })))
})

it('never starves the queue head under overlapping follows, or sends queued work after disconnect', async () => {
  const setup = fixture()
  const phone = await setup.connect()
  phone.push(list('bounded'))
  for (let i = 0; i < 8; i++) {
    phone.push(follow('dsh-' + i))
    await vi.advanceTimersByTimeAsync(1_000)
  }
  expect(phone.order().at(-1)).toBe('bounded')
  phone.push(list('stale'))
  await vi.advanceTimersByTimeAsync(100)
  await setup.controller.close()
  await vi.advanceTimersByTimeAsync(10_000)
  expect(phone.order()).not.toContain('stale')
  expect(vi.getTimerCount()).toBe(0)
})

it('keeps just one list in flight and allows a snapshot between two complete replies', async () => {
  const phone = await fixture().connect()
  let release!: () => void
  phone.transport.mockImplementationOnce(async message => {
    phone.sent.push(message)
    await new Promise<void>(resolve => { release = resolve })
  })
  phone.push(list('first'))
  phone.push(list('next'))
  await vi.advanceTimersByTimeAsync(500)
  expect(phone.order()).toEqual(['first'])
  phone.push(follow())
  release()
  await vi.advanceTimersByTimeAsync(100)
  expect(phone.order()).toEqual(['first', 'open-dsh'])
  await phone.publish(snapshot('other'))
  await vi.advanceTimersByTimeAsync(100)
  expect(phone.order()).toEqual(['first', 'open-dsh', 'other'])
  await phone.publish(snapshot())
  await vi.advanceTimersByTimeAsync(1)
  expect(phone.order()).toEqual(['first', 'open-dsh', 'other', 'dsh', 'next'])
})

it('releases stale waiters on replacement, disconnect and failure without sending on a different connection', async () => {
  const test = fixture()
  const old = await test.connect()
  old.push(list('stale'))
  await vi.advanceTimersByTimeAsync(1)
  const current = await test.connect()
  current.transport.mockRejectedValueOnce(new Error('closed'))
  current.push(list('failed'))
  current.push(list('waiting'))
  const other = await test.connect('other')
  other.push(list('healthy'))
  await vi.advanceTimersByTimeAsync(2_000)
  expect(old.transport).not.toHaveBeenCalled()
  expect(current.transport).toHaveBeenCalledOnce()
  expect(current.channel.close).toHaveBeenCalledOnce()
  expect(other.order()).toEqual(['healthy'])
  await test.controller.close()
  expect(vi.getTimerCount()).toBe(0)
})

it('refuses excess pending bytes or requests with one explicit RPC error, without truncating accepted replies', async () => {
  await runScenarios([{ prefix: 'normal', accepted: 8 }, { prefix: 'huge', accepted: 5 }].map(({ prefix, accepted }) => ({
    name: prefix, run: async () => {
      const phone = await fixture().connect()
      const ids = Array.from({ length: accepted }, (_, i) => prefix + i)
      for (const id of [...ids, prefix + 'excess']) phone.push(list(id))
      await vi.advanceTimersByTimeAsync(1_000)
      expect(phone.sent[0]).toMatchObject({ type: 'rpc.error', payload: { requestId: prefix + 'excess', code: 'RATE_LIMITED' } })
      expect(phone.order().slice(1)).toEqual(ids)
      expect(phone.channel.close).not.toHaveBeenCalled()
    },
  })))
})

it('does not hold small replies, unrelated calls or direct connections, and drains on upgrade', async () => {
  const setup = fixture()
  const relay = await setup.connect()
  const lan = await setup.connect('lan', 'LAN')
  relay.push(watch({ node: 'phone', hiveOnly: true }))
  relay.push(list('large'))
  relay.push(list('tiny'))
  relay.push(list('detail', 'session/projections'))
  lan.push(list('lan'))
  await vi.advanceTimersByTimeAsync(1)
  expect(relay.order()).toEqual(['watch', 'tiny', 'detail'])
  expect(lan.order()).toEqual(['lan'])
  await vi.advanceTimersByTimeAsync(50)
  expect(relay.order().at(-1)).toBe('large')
  relay.push(follow())
  relay.push(list('queued'))
  await vi.advanceTimersByTimeAsync(50)
  relay.channel.mode = 'P2P'
  relay.push(list('upgraded'))
  await vi.advanceTimersByTimeAsync(1)
  expect(relay.order().slice(-3)).toEqual(['open-dsh', 'queued', 'upgraded'])
  expect(vi.getTimerCount()).toBe(0)
})
