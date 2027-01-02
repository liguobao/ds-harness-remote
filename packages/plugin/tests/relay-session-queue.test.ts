import { createEvent, createRpcError, createRpcRequest, createRpcResponse, encodeMessage, MAX_SECURE_MESSAGE_BYTES, type RemoteMessage } from '@ds-harness-remote/protocol'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import { ConnectionController } from '../src/connection-controller.js'
import type { IdentityStore } from '../src/identity-store.js'
import { HarnessRemoteBridge } from '../src/harness-remote-bridge.js'
import type { HiveHost } from '../src/hive/host.js'
import { RpcRouter } from '../src/rpc-router.js'
import type { AuthenticatedPeerChannel } from '../src/types.js'

const list = (id: string, endpoint = 'session/list') => createRpcRequest('harness.remote.call', { endpoint }, id)
const transferId = '1f016828-ef88-4b42-a8b9-288ab4bd7b48'
const transfer = (totalChunks: number, streamId = 'dsh') => createEvent('harness.remote.frame', {
  streamId, hasValue: true, transfer: { kind: 'chunked', transferId, totalChunks, totalBytes: totalChunks * 512 * 1024 },
})
const read = (index: number) => createRpcRequest('harness.remote.transfer.read', { transferId, index }, 'chunk-' + index)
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
          if (message.id === 'attach') {
            return createRpcResponse(message.id, { ok: true, value: { ok: true, result: { feed: 'host/s/codex/session' } } })
          }
          if (message.id === 'frames') {
            return createRpcResponse(message.id, { ok: true, value: { ok: true, result: {} } })
          }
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

it('hands off the Hive node to an attached feed and waits for its first matching data channel', async () => {
  const phone = await fixture().connect()
  phone.push(watch({ node: 'phone' }))
  phone.push(list('bundles', 'pluginManager/listBundles'))
  await vi.advanceTimersByTimeAsync(500)
  expect(phone.order()).toEqual(['watch'])
  const frame = (value: unknown) => phone.publish(createEvent('harness.remote.frame', {
    streamId: 'agent', hasValue: true, value,
  }))
  await frame({ v: 1, node: 'host' })
  await frame({ frames: [['node', 'host', 1, ['phone'], 'boot']] })
  await vi.advanceTimersByTimeAsync(600)
  expect(phone.order()).toEqual(['watch', 'agent', 'agent'])
  phone.push(agent('attach'))
  await vi.advanceTimersByTimeAsync(550)
  expect(phone.order().at(-1)).toBe('attach')
  phone.push(createRpcRequest('harness.remote.call', {
    endpoint: 'agentBackends/call',
    payload: { args: { request: { op: 'frames', node: 'phone', frames: [['open', 4, 'host/s/codex/session', {}]] } } },
  }, 'frames'))
  await vi.advanceTimersByTimeAsync(500)
  await frame({ frames: [['data', 3, [], { head: 0 }]] })
  expect(phone.order()).not.toContain('bundles')
  await frame({ frames: [['data', 4, [], { head: 0 }]] })
  await vi.advanceTimersByTimeAsync(1)
  expect(phone.order().at(-1)).toBe('bundles')
  expect(vi.getTimerCount()).toBe(0)
})

it('prioritizes per-key Go snapshots, including direct opens without a feed flag', async () => {
  await runScenarios(['reconnect', 'probe', 'resume', 'transfer', 'invalid'].map(name => ({
    name, run: async () => {
      const key = 'codex/chat'
      let release!: () => void
      const phone = await fixture(message => message.id === 'resume'
        ? new Promise(resolve => { release = () => resolve(createRpcResponse(message.id, {
          ok: true, value: { ok: true, result: { key, feed: 'host/s/codex/session' } },
        })) }) : undefined).connect()
      phone.push(list('catalogue'))
      if (name === 'probe') {
        phone.push(watch({ node: 'phone' }))
        await vi.advanceTimersByTimeAsync(100)
        await phone.publish(createEvent('harness.remote.frame', { streamId: 'agent', hasValue: true, value: { v: 0 } }))
        await phone.publish(createEvent('harness.remote.stream.closed', { streamId: 'agent', reason: 'completed' }))
        await vi.advanceTimersByTimeAsync(700)
        expect(phone.order()).not.toContain('catalogue')
      }
      if (name === 'resume') {
        phone.push(createRpcRequest('harness.remote.call', {
          endpoint: 'agentBackends/call',
          payload: { args: { request: { op: 'open', backend: 'codex', target: { kind: 'resume', sessionId: 'chat' } } } },
        }, 'resume'))
        await vi.advanceTimersByTimeAsync(900)
        expect(phone.order()).toEqual([])
        release()
        await vi.advanceTimersByTimeAsync(350)
        expect(phone.order()).toEqual(['resume'])
      }
      phone.push(watch(name === 'invalid' ? { key, node: 'public' } : { key }))
      await vi.advanceTimersByTimeAsync(100)
      if (name === 'invalid') {
        expect(phone.order()).toEqual(['watch', 'catalogue'])
        return
      }
      const deliver = (id: string) => phone.publish(createEvent('harness.remote.frame', {
        streamId: 'agent', hasValue: true, value: { key: id, events: [] },
      }))
      await deliver('codex/other')
      await vi.advanceTimersByTimeAsync(100)
      expect(phone.order()).not.toContain('catalogue')
      if (name === 'transfer') {
        await phone.publish(transfer(2, 'agent'))
        phone.push(read(0))
        await vi.advanceTimersByTimeAsync(5_100)
        expect(phone.order()).not.toContain('catalogue')
        phone.push(read(1))
      } else await deliver(key)
      await vi.advanceTimersByTimeAsync(1)
      expect(phone.order().at(-1)).toBe('catalogue')
      expect(vi.getTimerCount()).toBe(0)
    },
  })))
})

it('matches a chunked Hive first frame to its own subscription before stripping the payload', async () => {
  await runScenarios(['matching', 'foreign'].map(name => ({
    name, run: async () => {
      let router!: RpcRouter
      const phone = await fixture(message => message.id.startsWith('part-') || message.id === 'watch'
        ? router.handle(message) : undefined).connect()
      const bridge = new HarnessRemoteBridge({
        supportsCarrier: true, dispatch: async () => ({ ok: true }), invoke: async () => undefined,
        open: async () => { throw new Error('unexpected stream') },
        failure: () => ({ code: 'internal', message: 'unexpected failure', details: {} }),
      }, (event, data) => phone.publish(createEvent(event, data)))
      let release!: () => void
      const gate = new Promise<void>(resolve => { release = resolve })
      bridge.setHive({
        async *pairedWatch() {
          yield { v: 1, node: 'host' }
          await gate
          yield { frames: [['data', name === 'matching' ? 4 : 5, ['x'.repeat(MAX_SECURE_MESSAGE_BYTES)]]] }
        },
        close() {},
      } as unknown as HiveHost)
      router = new RpcRouter({ harnessRemote: bridge })
      try {
        phone.push(createRpcRequest('harness.remote.stream.open', {
          endpoint: 'agentBackends/watch', streamId: 'agent', transferFrames: true, payload: { args: { request: { node: 'phone' } } },
        }, 'watch'))
        await vi.advanceTimersByTimeAsync(100)
        phone.push(agent('attach'))
        await vi.advanceTimersByTimeAsync(100)
        phone.push(createRpcRequest('harness.remote.call', {
          endpoint: 'agentBackends/call',
          payload: { args: { request: { op: 'frames', node: 'phone', frames: [['open', 4, 'host/s/codex/session', {}]] } } },
        }, 'frames'))
        phone.push(list('catalogue'))
        release()
        await vi.advanceTimersByTimeAsync(100)
        const { data } = phone.sent.at(-1)!.payload as { data: { transfer: { transferId: string; totalChunks: number } } }
        expect(data).not.toHaveProperty('value')
        const { transferId, totalChunks } = data.transfer
        const part = (index: number) => phone.push(createRpcRequest('harness.remote.transfer.read', { transferId, index }, 'part-' + index))
        part(0)
        await vi.advanceTimersByTimeAsync(5_100)
        if (name === 'foreign') {
          expect(phone.order().at(-1)).toBe('catalogue')
          return
        }
        expect(phone.order()).not.toContain('catalogue')
        for (let index = 1; index < totalChunks; index++) {
          part(index)
          await vi.advanceTimersByTimeAsync(1)
        }
        expect(phone.order().slice(-2)).toEqual(['part-' + (totalChunks - 1), 'catalogue'])
      } finally {
        await bridge.closeAll()
      }
    },
  })))
})

it('keeps discovery handoff across a rejected key request and releases its own reservation', async () => {
  await runScenarios(['invalid', 'idle', 'cancelled', 'no-node'].map(name => ({
    name, run: async () => {
      const phone = await fixture(message => message.id === 'invalid'
        ? Promise.resolve(createRpcError(message.id, 'INVALID_MESSAGE', 'unknown field')) : undefined).connect()
      const invalid = { ...watch({ key: 'codex/s' }), id: 'invalid' }
      phone.push(list('plugins', 'pluginManager/listPlugins'))
      if (name !== 'no-node') phone.push(watch({ node: 'phone' }))
      else phone.push(invalid)
      await vi.advanceTimersByTimeAsync(100)
      if (name === 'no-node') {
        expect(phone.order()).toEqual(['invalid', 'plugins'])
        return
      }
      if (name !== 'cancelled') {
        await phone.publish(createEvent('harness.remote.frame', {
          streamId: 'agent', hasValue: true, value: { v: 1, node: 'host' },
        }))
      }
      phone.push(createRpcRequest('harness.remote.stream.close', { streamId: 'agent' }, 'close'))
      await vi.advanceTimersByTimeAsync(1)
      await phone.publish(createEvent('harness.remote.stream.closed', { streamId: 'agent', reason: 'cancelled' }))
      if (name === 'invalid') phone.push(invalid)
      await vi.advanceTimersByTimeAsync(848)
      expect(phone.order().includes('plugins')).toBe(name === 'cancelled')
      await vi.advanceTimersByTimeAsync(1)
      expect(phone.order().filter(id => id === 'plugins')).toHaveLength(1)
      expect(vi.getTimerCount()).toBe(0)
    },
  })))
})

it('does not extend handoff on a rejected Hive attach inside a successful RPC', async () => {
  await runScenarios([{ ok: false }, { ok: true, value: { ok: false, error: { code: 'not-live' } } }].map((result, i) => ({
    name: 'layer-' + i, run: async () => {
      const phone = await fixture(message => message.id === 'attach'
        ? Promise.resolve(createRpcResponse(message.id, result)) : undefined).connect()
      phone.push(agent('attach'))
      phone.push(list('plugins'))
      await vi.advanceTimersByTimeAsync(35)
      expect(phone.order()).toEqual(['attach', 'plugins'])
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

it('keeps a slow snapshot descriptor associated when the first read arrives after handoff', async () => {
  const phone = await fixture().connect()
  phone.push(follow())
  phone.push(list('first'))
  await vi.advanceTimersByTimeAsync(100)
  let release!: () => void
  phone.transport.mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve }))
  const delivered = phone.publish(transfer(2))
  await vi.advanceTimersByTimeAsync(5_500)
  expect(phone.order()).toEqual(['open-dsh'])
  release()
  await delivered
  await vi.advanceTimersByTimeAsync(900)
  expect(phone.order()).toEqual(['open-dsh', 'first'])
  phone.push(read(0))
  phone.push(list('next'))
  await vi.advanceTimersByTimeAsync(1_500)
  expect(phone.order().at(-1)).toBe('chunk-0')
  phone.push(read(1))
  await vi.advanceTimersByTimeAsync(1)
  expect(phone.order().slice(-2)).toEqual(['chunk-1', 'next'])
  expect(vi.getTimerCount()).toBe(0)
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
        else if (name === 'transfer-close') phone.push(createRpcRequest('harness.remote.transfer.close', { transferId }, 'close'))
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

it('reserves transfer commits through inline delivery or the last chunk in each RPC domain', async () => {
  const domains = ['harness.remote', 'agent.acp', 'codex.app'] as const
  await runScenarios(domains.flatMap(domain => ['inline', 'chunked', 'close'].map(kind => ({
    name: domain + '-' + kind, run: async () => {
      let release!: () => void
      const phone = await fixture(message => message.id === 'commit'
        ? new Promise(resolve => { release = () => resolve(createRpcResponse('commit', kind === 'inline'
          ? { kind: 'inline', response: {} }
          : { kind: 'chunked', transferId, totalChunks: 2, totalBytes: 1024 * 1024 })) }) : undefined).connect()
      const send = (op: 'commit' | 'read' | 'close', index?: number) => phone.push(createRpcRequest(`${domain}.transfer.${op}`,
        index === undefined ? { transferId } : { transferId, index }, op))
      phone.push(list('catalogue'))
      send('commit')
      await vi.advanceTimersByTimeAsync(500)
      expect(phone.order()).toEqual([])
      release()
      await vi.advanceTimersByTimeAsync(100)
      if (kind !== 'inline') {
        phone.push(createRpcRequest(domain === 'codex.app' ? 'agent.acp.transfer.close' : 'codex.app.transfer.close',
          { transferId }, 'foreign-close'))
        await vi.advanceTimersByTimeAsync(600)
        expect(phone.order()).toEqual(['commit', 'foreign-close'])
        send('read', 0)
        await vi.advanceTimersByTimeAsync(700)
        expect(phone.order().at(-1)).toBe('read')
        if (kind === 'close') send('close')
        else send('read', 1)
        await vi.advanceTimersByTimeAsync(1)
      }
      expect(phone.order().at(-1)).toBe('catalogue')
      expect(vi.getTimerCount()).toBe(0)
    },
  }))))
})

it('retains an oversized page handoff for transfer fallback but never issues a replay', async () => {
  const phone = await fixture(message => message.id === 'page'
    ? Promise.resolve(createRpcError(message.id, 'RESPONSE_TOO_LARGE', 'use transfer'))
    : undefined).connect()
  phone.push(list('catalogue'))
  phone.push(list('page', 'session/page'))
  await vi.advanceTimersByTimeAsync(849)
  expect(phone.order()).toEqual(['page'])
  await vi.advanceTimersByTimeAsync(1)
  expect(phone.order()).toEqual(['page', 'catalogue'])
})

it('keeps a real oversized page fallback ahead of directories across slow uploads and reads', async () => {
  const dispatch = vi.fn(async () => ({ ok: true as const, value: { records: ['x'.repeat(2 * 1024 * 1024)] } }))
  const bridge = new HarnessRemoteBridge({
    supportsCarrier: true, dispatch, invoke: async () => undefined,
    open: async () => { throw new Error('unexpected stream') },
    failure: () => ({ code: 'internal', message: 'unexpected failure', details: {} }),
  }, vi.fn())
  const router = new RpcRouter({ harnessRemote: bridge })
  const phone = await fixture(message => message.id === 'directory' ? undefined : router.handle(message)).connect()
  Object.assign(phone.channel, { maxSecureMessageBytes: 2 * 1024 * 1024 })
  const page = {
    endpoint: 'session/page',
    payload: { args: { request: { address: { kind: 'session', sessionId: 's' }, throughSeq: 90, beforeSeq: 50 } } },
  }
  const body = Buffer.from(JSON.stringify(page))
  phone.push(list('directory'))
  phone.push(createRpcRequest('harness.remote.call', page, 'page'))
  await vi.advanceTimersByTimeAsync(400)
  expect(phone.sent[0]).toMatchObject({ type: 'rpc.error', payload: { code: 'RESPONSE_TOO_LARGE' } })
  phone.push(createRpcRequest('harness.remote.transfer.open', { transferId, totalBytes: body.length, totalChunks: 1 }, 'open'))
  await vi.advanceTimersByTimeAsync(1_000)
  phone.push(createRpcRequest('harness.remote.transfer.chunk', { transferId, index: 0, data: body.toString('base64') }, 'upload'))
  await vi.advanceTimersByTimeAsync(1_000)
  phone.push(createRpcRequest('harness.remote.transfer.commit', { transferId }, 'commit'))
  await vi.advanceTimersByTimeAsync(100)
  expect(phone.sent[3]).toMatchObject({ payload: { result: { kind: 'chunked', totalChunks: 5 } } })
  for (let index = 0; index < 5; index++) {
    await vi.advanceTimersByTimeAsync(1_000)
    phone.push(read(index))
  }
  await vi.advanceTimersByTimeAsync(1)
  expect(phone.order()).toEqual(['page', 'open', 'upload', 'commit', 'chunk-0', 'chunk-1', 'chunk-2', 'chunk-3', 'chunk-4', 'directory'])
  expect(dispatch).toHaveBeenCalledTimes(2)
  expect(vi.getTimerCount()).toBe(0)
})

it('caps directory delay during a slow commit and restores priority after an idle chunk gap', async () => {
  let finish!: () => void
  const phone = await fixture(message => message.id === 'commit'
    ? new Promise(resolve => { finish = () => resolve(createRpcResponse('commit',
      { kind: 'chunked', transferId, totalChunks: 3, totalBytes: 3 * 512 * 1024 })) }) : undefined).connect()
  phone.push(list('first'))
  phone.push(createRpcRequest('harness.remote.transfer.commit', { transferId }, 'commit'))
  await vi.advanceTimersByTimeAsync(7_999)
  expect(phone.order()).toEqual([])
  await vi.advanceTimersByTimeAsync(1)
  expect(phone.order()).toEqual(['first'])
  finish()
  await vi.advanceTimersByTimeAsync(1)
  phone.push(read(0))
  await vi.advanceTimersByTimeAsync(9_000)
  phone.push(list('next'))
  phone.push(read(1))
  await vi.advanceTimersByTimeAsync(1_500)
  expect(phone.order()).toEqual(['first', 'commit', 'chunk-0', 'chunk-1'])
  phone.push(read(2))
  await vi.advanceTimersByTimeAsync(1)
  expect(phone.order().slice(-2)).toEqual(['chunk-2', 'next'])
  expect(vi.getTimerCount()).toBe(0)
})

it('rejects unrelated handoffs and releases failed or cancelled uploads without waiting for commit', async () => {
  await runScenarios(['foreign', 'failure', 'cancel'].map(name => ({
    name, run: async () => {
      const phone = await fixture(message => message.id === 'history' || message.id === 'invalid'
        ? Promise.resolve(createRpcError(message.id, 'INVALID_MESSAGE', 'unsupported')) : undefined).connect()
      phone.push(list('directory'))
      phone.push(createRpcRequest('codex.app.call', { method: 'dsh/sessionHistory', params: {}, previewHistory: true }, 'history'))
      await vi.advanceTimersByTimeAsync(400)
      phone.push(createRpcRequest(name === 'foreign' ? 'agent.acp.transfer.open' : 'codex.app.transfer.open',
        { transferId, totalBytes: 1, totalChunks: 1 }, 'open'))
      await vi.advanceTimersByTimeAsync(500)
      if (name !== 'foreign') {
        expect(phone.order()).toEqual(['history', 'open'])
        if (name === 'failure') phone.push(createRpcRequest('codex.app.transfer.chunk', { transferId, index: 0, data: 'AA==' }, 'invalid'))
        else phone.push(createRpcRequest('codex.app.transfer.close', { transferId }, 'cancel'))
        await vi.advanceTimersByTimeAsync(1)
      }
      expect(phone.order().at(-1)).toBe('directory')
      expect(vi.getTimerCount()).toBe(0)
    },
  })))
})

it('leaves a live transfer untouched on malformed reads and closes', async () => {
  const phone = await fixture(message => message.id === 'invalid'
    ? Promise.resolve(createRpcError(message.id, 'INVALID_MESSAGE', 'schema')) : undefined).connect()
  phone.push(follow())
  phone.push(list('catalogue'))
  await vi.advanceTimersByTimeAsync(100)
  await phone.publish(transfer(2))
  for (const args of [{ index: -1 }, { index: 0.1 }, { index: '0' }, { index: 0, extra: 1 }, { index: 2 }]) {
    phone.push(createRpcRequest('harness.remote.transfer.read', { transferId, ...args }, 'invalid'))
  }
  phone.push(createRpcRequest('harness.remote.transfer.close', { transferId, extra: true }, 'invalid'))
  await vi.advanceTimersByTimeAsync(600)
  expect(phone.order()).not.toContain('catalogue')
  phone.push(read(0))
  await vi.advanceTimersByTimeAsync(600)
  expect(phone.order()).not.toContain('catalogue')
  phone.push(read(1))
  await vi.advanceTimersByTimeAsync(1)
  expect(phone.order().slice(-2)).toEqual(['chunk-1', 'catalogue'])
  expect(vi.getTimerCount()).toBe(0)
})

it('isolates a reused stream id while the old close is still being delivered', async () => {
  const phone = await fixture().connect()
  phone.push(follow())
  phone.push(list('catalogue'))
  await vi.advanceTimersByTimeAsync(100)
  let finish!: () => void
  phone.transport.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve }))
  const closing = phone.publish(createEvent('harness.remote.stream.closed', { streamId: 'dsh', reason: 'completed' }))
  phone.push(follow())
  await vi.advanceTimersByTimeAsync(1)
  await phone.publish(transfer(1))
  finish()
  await closing
  await vi.advanceTimersByTimeAsync(650)
  expect(phone.order()).not.toContain('catalogue')
  phone.push(read(0))
  await vi.advanceTimersByTimeAsync(1)
  expect(phone.order().slice(-2)).toEqual(['chunk-0', 'catalogue'])
  expect(vi.getTimerCount()).toBe(0)
})

it('charges scanning time against directory deferral and uses shared admission only for queued replies', async () => {
  let release!: () => void
  const phone = await fixture(message => message.id === 'slow'
    ? new Promise(resolve => { release = () => resolve(createRpcResponse('slow', { data: 'x'.repeat(1024 * 1024) })) })
    : undefined).connect()
  const sendDirectory = vi.fn((message: RemoteMessage, encoded: Uint8Array) => phone.transport(message, encoded))
  Object.assign(phone.channel, { sendDirectory })
  phone.push(list('slow'))
  await vi.advanceTimersByTimeAsync(9_000)
  phone.push(follow())
  await vi.advanceTimersByTimeAsync(1)
  release()
  await vi.advanceTimersByTimeAsync(1)
  expect(phone.order()).toEqual(['open-dsh', 'slow'])
  expect(sendDirectory).toHaveBeenCalledOnce()
  expect(vi.getTimerCount()).toBe(0)
})

it('drains the backlog when upgrade completes with no further inbound RPCs', async () => {
  let upgrade!: () => void
  const phone = await fixture(message => {
    if (message.id !== 'drain') return
    upgrade()
    return Promise.resolve(createRpcResponse('drain', {}))
  }).connect()
  upgrade = () => { phone.channel.mode = 'P2P' }
  phone.push(follow())
  phone.push(list('catalogue'))
  await vi.advanceTimersByTimeAsync(250)
  expect(phone.order()).toEqual(['open-dsh'])
  phone.push(createRpcRequest('remote.transport.upgrade.drain', {}, 'drain'))
  await vi.advanceTimersByTimeAsync(1)
  expect(phone.order().sort()).toEqual(['catalogue', 'drain', 'open-dsh'])
  expect(vi.getTimerCount()).toBe(0)
})
