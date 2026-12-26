import { Context } from '@deepseek-ai/cordis'
import { RemoteClientCore } from '@ds-harness-remote/client-core'
import { createEvent, decodeMessage, encodeMessage } from '@ds-harness-remote/protocol'
import { randomBytes, randomUUID } from 'node:crypto'
import { expect, it, vi } from 'vitest'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import type { PluginStream } from '../public.js'
import { PluginStreamPeer, connectPluginStream } from '../src/plugin-stream.js'
import { RemoteRpcCatalog, RemoteRpcPolicy, storedRemoteRpcPlugins } from '../src/remote-rpc-plugins.js'
import { probeRemoteHostFeatures } from '../src/client-capabilities.js'
import { RpcRouter } from '../src/rpc-router.js'

const endpoint = 'notes/sync'
const packageName = 'notes'
const grants = [{ packageName, endpoints: ['stream ' + endpoint] }]

async function setup(packageName = 'notes', endpoint = 'notes/sync') {
  const ctx = new Context()
  let provider!: Context
  const options = { name: packageName }
  ctx.provide('loader', { locate: (fiber: unknown) => fiber === provider.fiber ? 'entry' : undefined, resolve: () => ({ options }) })
  const catalog = new RemoteRpcCatalog(ctx)
  const hosts: PluginStream[] = []
  let unregister!: () => Promise<void>
  await ctx.plugin((child: Context) => {
    provider = child
    unregister = catalog.register(child, endpoint, async (channel, peer) => {
      expect(peer).toBe('client')
      hosts.push(channel)
      await new Promise(resolve => channel.signal.addEventListener('abort', resolve, { once: true }))
    })
  })
  let trusted = true
  let policy = new RemoteRpcPolicy([], packageName === 'notes' ? grants : [], catalog)
  let receive: (data: Uint8Array) => void
  const peer = new PluginStreamPeer(catalog, () => policy, 'host', 'client', async frame => {
    receive(encodeMessage(createEvent('plugin.stream.frame', frame)))
  }, () => trusted)
  const router = new RpcRouter({ pluginStream: peer, capabilities: () => [] })
  const client = new RemoteClientCore({
    async connect() {},
    async close() { await router.closePeerStreams() },
    getStats() { throw new Error() },
    onMessage(fn) { receive = fn; return () => {} },
    async send(data) { receive(encodeMessage(await router.handle(decodeMessage(data)))) },
  })
  await client.connect()
  const release = vi.fn()
  const open = (target = 'host', signal = new AbortController().signal) =>
    connectPluginStream(client, target, packageName, endpoint, signal, release)
  return { ctx, provider, peer, catalog, client, hosts, release, open, unregister, options,
    revokeDevice() { trusted = false; catalog.revalidateStreams() },
    revoke() { policy = new RemoteRpcPolicy([], [], catalog, true, false); catalog.revalidateStreams() } }
}

it('keeps stream permissions distinct from unary grants and rejects wrong targets and changed ownership', async () => {
  const s = await setup()
  expect((await probeRemoteHostFeatures(s.client)).pluginStream).toBe(true)
  expect(s.catalog.list()).toEqual(grants)
  expect(storedRemoteRpcPlugins(grants)).toEqual(grants)
  expect(new RemoteRpcPolicy([endpoint], [{ packageName, endpoints: [endpoint] }], s.catalog).allowsStream(packageName, endpoint)).toBe(false)
  expect(new RemoteRpcPolicy([], grants, s.catalog).has(endpoint)).toBe(false)
  expect(() => s.catalog.register(s.provider, 'settings/update', async () => {})).toThrow()
  expect(() => s.catalog.register({ fiber: { ...s.provider.fiber } } as unknown as Context, 'notes/other', async () => {})).toThrow()
  await expect(s.open('other')).rejects.toThrow()
  s.options.name = 'other'
  await expect(s.open()).rejects.toThrow()
  expect(s.hosts).toHaveLength(0)
  await s.ctx.fiber.dispose()
})

async function collect(channel: PluginStream, size: number) {
  const result = Buffer.alloc(size)
  for (let offset = 0; offset < size;) {
    const chunk = await channel.read()
    if (!chunk) throw new Error('early EOF')
    result.set(chunk, offset)
    offset += chunk.length
  }
  return result
}

it('transfers concurrent full-duplex binary streams through the encoded RPC router with bounded backpressure', async () => {
  const s = await setup()
  const channels = await Promise.all([s.open(), s.open()])
  await Promise.all(channels.map(async (channel, i) => {
    const host = s.hosts[i]!
    const a = randomBytes(1024 * 1024 + 1)
    const b = randomBytes(1024 * 1024 + 9)
    const up = channel.write(a)
    const down = host.write(b)
    await expect(channel.write(a)).rejects.toThrow()
    await expect(host.write(b)).rejects.toThrow()
    const [receivedA, receivedB] = await Promise.all([collect(host, a.length), collect(channel, b.length), up, down])
    expect(receivedA.equals(a)).toBe(true)
    expect(receivedB.equals(b)).toBe(true)
    channel.close()
    channel.close()
  }))
  expect(s.release).toHaveBeenCalledTimes(2)
  await s.ctx.fiber.dispose()
})

it('releases pending operations on cancellation, permission changes, unload and disconnect', async () => {
  await runScenarios(['cancel', 'revoke', 'unregister', 'unload', 'disconnect', 'owner', 'device'].map(name => ({
    name, async run() {
      const s = await setup()
      const abort = new AbortController()
      const stream = await s.open('host', abort.signal)
      const pending = stream.read()
      if (name === 'cancel') abort.abort()
      if (name === 'device') s.revokeDevice()
      if (name === 'revoke') s.revoke()
      if (name === 'unregister') await s.unregister()
      if (name === 'unload') await s.ctx.fiber.dispose()
      if (name === 'disconnect') await s.client.close()
      if (name === 'owner') {
        s.options.name = 'new-owner'
        await expect(stream.write(Buffer.of(1))).rejects.toThrow()
      }
      expect(await pending).toBeNull()
      expect(s.hosts[0]?.signal.aborted).toBe(true)
      expect(s.release).toHaveBeenCalledTimes(1)
      if (name !== 'unload') await s.ctx.fiber.dispose()
    },
  })))
})

it('rejects duplicate data and mismatched sequence numbers', async () => {
  const s = await setup()
  const id = randomUUID()
  await s.peer.call({ op: 'open', id, endpoint, packageName, deviceId: 'host' })
  const frame = { op: 'data', id, bytes: 'AA==', seq: 0 }
  const read = s.hosts[0]!.read()
  await s.peer.call(frame)
  await read
  await expect(s.peer.call(frame)).rejects.toThrow()
  await expect(s.peer.call({ op: 'open', id, endpoint, packageName, deviceId: 'host' })).rejects.toThrow()
  expect(s.hosts[0]!.signal.aborted).toBe(true)
  await s.ctx.fiber.dispose()
})

it('defaults only the verified Agent Share stream on and closes it immediately on opt-out', async () => {
  const name = 'dsh-agent-share'
  const key = 'dsh-agent-share/sshDevice'
  const s = await setup(name, key)
  try {
    const policy = new RemoteRpcPolicy([], [], s.catalog)
    expect(policy.allowsStream(name, key)).toBe(true)
    expect(policy.allowsStream(name, 'dsh-agent-share/other')).toBe(false)
    expect(policy.allowsStream('other', key)).toBe(false)
    expect(policy.has(key)).toBe(false)
    expect(new RemoteRpcPolicy([], []).allowsStream(name, key)).toBe(false)
    const oldGrants = [{ packageName: name, endpoints: ['stream ' + key] }]
    expect(new RemoteRpcPolicy([], oldGrants, s.catalog, true, false).allowsStream(name, key)).toBe(false)
    const stream = await s.open()
    const pending = stream.read()
    s.revoke()
    expect(await pending).toBeNull()
    expect(s.hosts[0]?.signal.aborted).toBe(true)
    await expect(s.open()).rejects.toThrow()
    s.options.name = 'other'
    expect(policy.allowsStream(name, key)).toBe(false)
  } finally {
    await s.ctx.fiber.dispose()
  }
})
