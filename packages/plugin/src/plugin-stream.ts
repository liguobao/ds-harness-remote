import { randomUUID } from 'node:crypto'
import type { RemoteClientCore } from '@ds-harness-remote/client-core'
import { pluginStreamFrameSchema, pluginStreamRequestSchema, type PluginStreamFrame } from '@ds-harness-remote/protocol'
import type { RemoteRpcCatalog, RemoteRpcPolicy } from './remote-rpc-plugins.js'
import type { PluginStream, PluginStreamHandler } from '../public.js'

type Data = Extract<PluginStreamFrame, { op: 'data' }>
const failure = () => new Error('Plugin stream unavailable')
const chunkSize = 24 * 1024

// Each direction has exactly one outstanding frame. Acknowledgement means
// the application consumed it, not merely that the transport accepted it.
class Channel implements PluginStream {
  private controller = new AbortController()
  readonly signal = this.controller.signal
  private incoming = 0
  private outgoing = 0
  private writing = false
  private reader?: (value: Uint8Array | null) => void
  private pending?: { bytes: Uint8Array; accept: () => void; reject: () => void }

  constructor(private id: string, private send: (frame: Data) => Promise<void>, private cleanup: () => void, private authorized = () => true) {}

  close = () => {
    if (this.signal.aborted) return
    this.controller.abort()
    this.reader?.(null)
    this.pending?.reject()
    this.reader = this.pending = undefined
    this.cleanup()
  }

  read(): Promise<Uint8Array | null> {
    if (!this.authorized()) this.close()
    if (this.signal.aborted) return Promise.resolve(null)
    if (this.reader) return Promise.reject(failure())
    if (this.pending) {
      const frame = this.pending
      this.pending = undefined
      frame.accept()
      return Promise.resolve(frame.bytes)
    }
    return new Promise(resolve => { this.reader = resolve })
  }

  async receive(frame: Data) {
    const bytes = Buffer.from(frame.bytes, 'base64')
    if (this.signal.aborted || this.pending || frame.seq !== this.incoming++ || bytes.toString('base64') !== frame.bytes) {
      this.close()
      throw failure()
    }
    if (this.reader) {
      this.reader(bytes)
      this.reader = undefined
      return
    }
    const timeout = setTimeout(this.close, 30000)
    try {
      await new Promise<void>((accept, reject) => {
        this.pending = { bytes, accept, reject: () => reject(failure()) }
      })
    } finally {
      clearTimeout(timeout)
    }
  }

  async write(bytes: Uint8Array) {
    if (this.writing || this.signal.aborted || !(bytes instanceof Uint8Array)) throw failure()
    this.writing = true
    try {
      for (let offset = 0; offset < bytes.length; offset += chunkSize) {
        if (this.signal.aborted) throw failure()
        await this.send({ id: this.id, op: 'data', seq: this.outgoing++,
          bytes: Buffer.from(bytes.subarray(offset, offset + chunkSize)).toString('base64') })
      }
    } catch {
      this.close()
      throw failure()
    } finally {
      this.writing = false
    }
  }
}

export class PluginStreamPeer {
  private channels = new Map<string, { channel: Channel; check: () => boolean; ack: (seq: number) => void }>()
  // A closed id cannot be opened again on this authenticated connection.
  private opened = new Set<string>()
  private closed = false

  constructor(private catalog: RemoteRpcCatalog, private policy: () => RemoteRpcPolicy,
    private deviceId: string, private peerId: string, private publish: (frame: PluginStreamFrame) => Promise<void>,
    private trusted: () => boolean) {}

  closeAll() {
    this.closed = true
    for (const { channel } of this.channels.values()) channel.close()
  }

  async call(input: unknown) {
    const frame = pluginStreamRequestSchema.parse(input)
    const { id } = frame
    const active = this.channels.get(id)
    if (this.closed) throw failure()
    if (frame.op === 'open') {
      const { packageName, endpoint, deviceId } = frame
      if (this.opened.has(id) || this.opened.size >= 65536 || this.channels.size >= 16 || deviceId !== this.deviceId) throw failure()
      const provider = this.catalog.streams.get(endpoint)
      const check = () => this.trusted() && this.catalog.streams.get(endpoint) === provider && this.policy().allowsStream(packageName, endpoint)
      if (!provider || !check()) throw failure()
      this.opened.add(id)
      this.start(id, provider.handler, check)
    } else if (frame.op === 'close') {
      active?.channel.close()
    } else {
      if (!active || !active.check()) {
        active?.channel.close()
        throw failure()
      }
      if (frame.op === 'data') await active.channel.receive(frame)
      else active.ack(frame.seq)
    }
    return { id }
  }

  private start(id: string, handler: PluginStreamHandler, check: () => boolean) {
    let pending: { seq: number; resolve: () => void; reject: () => void } | undefined
    const revalidate = () => { if (!check()) channel.close() }
    const channel = new Channel(id, frame => new Promise<void>((resolve, reject) => {
      if (!check()) return reject(failure())
      const timer = setTimeout(() => channel.close(), 30000)
      pending = {
        seq: frame.seq,
        resolve: () => { clearTimeout(timer); resolve() },
        reject: () => { clearTimeout(timer); reject(failure()) },
      }
      void this.publish(frame).catch(channel.close)
    }), () => {
      pending?.reject()
      this.channels.delete(id)
      this.catalog.streamChecks.delete(revalidate)
      if (!this.closed) void this.publish({ id, op: 'close' }).catch(() => {})
    }, check)
    this.channels.set(id, { channel, check, ack: seq => {
      if (!pending || seq !== pending.seq) {
        channel.close()
        throw failure()
      }
      pending.resolve()
      pending = undefined
    } })
    this.catalog.streamChecks.add(revalidate)
    void Promise.resolve().then(() => {
      if (!channel.signal.aborted && check()) return handler(channel, this.peerId)
    }).then(channel.close, channel.close)
  }
}

export async function connectPluginStream(client: Pick<RemoteClientCore, 'rpc' | 'onEvent' | 'onClose'>,
  deviceId: string, packageName: string, endpoint: string, signal: AbortSignal, release: () => void): Promise<PluginStream> {
  const id = randomUUID()
  let notify = true
  const channel = new Channel(id, async frame => {
    const result = await client.rpc<{ id: string }>('plugin.stream', frame, channel.signal)
    if (result.id !== id) throw failure()
  }, () => {
    signal.removeEventListener('abort', channel.close)
    offEvent()
    offClose()
    if (notify) void client.rpc('plugin.stream', { op: 'close', id }).catch(() => {})
    release()
  })
  const offEvent = client.onEvent(({ event, data }) => {
    if (event !== 'plugin.stream.frame' || (data as { id?: unknown } | null)?.id !== id) return
    const result = pluginStreamFrameSchema.safeParse(data)
    if (!result.success) return channel.close()
    const frame = result.data
    if (frame.op === 'close') {
      notify = false
      return channel.close()
    }
    void channel.receive(frame).then(() =>
      client.rpc('plugin.stream', { op: 'ack', id, seq: frame.seq }, channel.signal)).catch(channel.close)
  })
  const offClose = client.onClose(channel.close)
  signal.addEventListener('abort', channel.close, { once: true })
  try {
    signal.throwIfAborted()
    const opened = await client.rpc<{ id: string }>('plugin.stream', { op: 'open', id, deviceId, packageName, endpoint }, channel.signal)
    if (opened.id !== id || channel.signal.aborted) throw failure()
    return channel
  } catch {
    channel.close()
    throw failure()
  }
}
