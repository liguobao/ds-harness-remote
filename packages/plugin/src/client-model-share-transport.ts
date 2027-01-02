import { AGENT_SHARE_SCOPE } from '@ds-harness-remote/protocol'
import type { ClientConnection } from './client-connection.js'
import type { ClientConnectionPool } from './client-connection-pool.js'
import { isRemoteAlive } from './client-connection-pool.js'
import type { ConnectedRemote, HostAuthorizationControl } from './client-runtime-contract.js'
import { ClientModeError } from './client-runtime-contract.js'
import type { HostIdentity } from './identity-store.js'
import type { BorrowTransport } from './model-share/index.js'
import {
  MODEL_SHARE_ATTACH_MAX_BYTES,
  modelShareChunkResponseSchema,
  modelShareListResponseSchema,
  modelShareOpenResponseSchema,
} from './model-share/index.js'
import { connectPluginStream } from './plugin-stream.js'
import type { AgentShareGrant } from './server-api.js'

export type ModelShareImageReader = (
  ref: { attachmentId: string; mediaType?: string },
  signal?: AbortSignal,
) => Promise<{ ref: { mediaType: string }; data: Uint8Array }>

/** Collaborates with one ClientModeRuntime; manages borrowed model transport, plugin streams, and read-only observation. */
export interface ClientModelShareTransportContext {
  readonly isClosed: () => boolean
  readonly sessionLifetimeSignal: () => AbortSignal
  readonly identity: () => HostIdentity | undefined
  readonly host: HostAuthorizationControl | undefined
  readonly connection: ClientConnection
  readonly pool: ClientConnectionPool
  readonly receivedAgentShares: (signal?: AbortSignal) => Promise<AgentShareGrant[]>
  readonly imageReader: () => ModelShareImageReader | undefined
}

interface BorrowStreamEntry {
  connection: { remote: ConnectedRemote; signal: AbortSignal }
  closeSent: boolean
}

export class ClientModelShareTransport {
  constructor(private readonly context: ClientModelShareTransportContext) {}

  createModelShareTransport(hostId: string, hostName: string): BorrowTransport {
    let held: { remote: ConnectedRemote; controller: AbortController; unsubscribeDrop: () => void } | undefined
    let acquiring: { promise: Promise<{ remote: ConnectedRemote; signal: AbortSignal }>; controller: AbortController } | undefined
    let generation = 0
    const streams = new Map<string, BorrowStreamEntry>()

    // A stream has several independent cancel paths (adapter abort, transport
    // release, generation change). They share one entry so the Host sees at
    // most one `model.share.close` per stream.
    const closeStream = async (streamId: string, entry: BorrowStreamEntry, signal = entry.connection.signal): Promise<void> => {
      if (entry.closeSent) return
      entry.closeSent = true
      await entry.connection.remote.client.rpc('model.share.close', { streamId }, signal).catch(() => undefined)
    }

    const releaseHeld = (remote?: ConnectedRemote, releaseSlot = true): void => {
      const target = remote ?? held?.remote
      if (held !== undefined && (remote === undefined || held.remote === remote)) {
        held.unsubscribeDrop()
        held.controller.abort(new ClientModeError('CANCELLED', 'The borrowed-stream connection was released.'))
        held = undefined
      }
      if (releaseSlot && target !== undefined) {
        this.context.pool.releaseBorrowRemote(target)
      }
    }

    const acquire = async (expectedGeneration?: number): Promise<{ remote: ConnectedRemote; signal: AbortSignal }> => {
      const sessionSignal = this.context.sessionLifetimeSignal()
      const guardActive = (): void => {
        if (this.context.isClosed() || sessionSignal.aborted
          || (expectedGeneration !== undefined && expectedGeneration !== generation)) {
          throw new ClientModeError('CANCELLED', 'The borrowed-stream connection was released.')
        }
      }
      guardActive()
      if (held !== undefined) {
        if (isRemoteAlive(held.remote) && this.context.pool.peerSlots.get(hostId)?.remote === held.remote) {
          return {
            remote: held.remote,
            signal: AbortSignal.any([sessionSignal, held.controller.signal]),
          }
        }
        releaseHeld(held.remote, true)
      }
      if (acquiring !== undefined) {
        const current = await acquiring.promise
        guardActive()
        return current
      }
      const acquiredGeneration = generation
      const controller = new AbortController()
      const acquireSignal = AbortSignal.any([sessionSignal, controller.signal])
      const promise = (async () => {
        const remote = await this.context.pool.acquireBorrowRemote(hostId, acquireSignal)
        if (generation !== acquiredGeneration || this.context.isClosed() || this.context.sessionLifetimeSignal().aborted) {
          this.context.pool.releaseBorrowRemote(remote)
          throw new ClientModeError('CANCELLED', 'The borrowed-stream connection was released.')
        }
        const unsubscribeDrop = this.context.pool.subscribePeerDrop(remote, () => {
          if (held?.remote === remote) releaseHeld(remote, false)
        })
        held = { remote, controller, unsubscribeDrop }
        return {
          remote,
          signal: AbortSignal.any([this.context.sessionLifetimeSignal(), controller.signal]),
        }
      })()
      acquiring = { promise, controller }
      try {
        const result = await promise
        guardActive()
        return result
      } finally {
        if (acquiring?.promise === promise) acquiring = undefined
      }
    }

    return {
      hostId,
      hostName,
      models: () => [],
      list: async () => {
        const callGeneration = generation
        const connection = await acquire(callGeneration)
        if (generation !== callGeneration) {
          throw new ClientModeError('CANCELLED', 'The borrowed-stream connection was released.')
        }
        return modelShareListResponseSchema.parse(
          await connection.remote.client.rpc('model.share.list', {}, connection.signal),
        )
      },
      copyImage: async (ref, streamId, signal) => {
        const callGeneration = generation
        const read = this.context.imageReader()
        if (read === undefined) {
          throw new ClientModeError('CANCELLED', 'This machine has no attachment store to read the image from.')
        }
        const stored = await read(ref, signal)
        if (generation !== callGeneration) {
          throw new ClientModeError('CANCELLED', 'The borrowed-stream connection was released.')
        }
        if (stored.data.byteLength > MODEL_SHARE_ATTACH_MAX_BYTES) {
          const limitMb = (MODEL_SHARE_ATTACH_MAX_BYTES / 1024 ** 2).toFixed(1)
          throw new ClientModeError(
            'INVALID_MESSAGE',
            `This image is about ${(stored.data.byteLength / 1024 ** 2).toFixed(1)} MiB, over the ${limitMb} MiB per-image limit for borrowing a remote model. Compress or crop it, or use a local model for this image.`,
          )
        }

        const connection = await acquire(callGeneration)
        if (generation !== callGeneration) {
          throw new ClientModeError('CANCELLED', 'The borrowed-stream connection was released.')
        }
        let entry = streams.get(streamId)
        if (entry === undefined) {
          entry = { connection, closeSent: false }
          streams.set(streamId, entry)
        }
        const attachSignal = signal === undefined
          ? entry.connection.signal
          : AbortSignal.any([signal, entry.connection.signal])
        signal?.throwIfAborted()
        const result = await entry.connection.remote.client.rpc('model.share.attach', {
          streamId,
          attachmentId: `${streamId}:${String(ref.attachmentId)}`,
          mediaType: stored.ref.mediaType,
          data: Buffer.from(stored.data).toString('base64'),
        }, attachSignal) as { attachmentId?: unknown; code?: unknown; message?: unknown }
        if (generation !== callGeneration) {
          streams.delete(streamId)
          void closeStream(streamId, entry, this.context.sessionLifetimeSignal())
          throw new ClientModeError('CANCELLED', 'The borrowed-stream connection was released.')
        }
        if (typeof result?.attachmentId !== 'string') {
          const detail = typeof result?.message === 'string' ? ` ${result.message}` : ''
          throw new ClientModeError('INVALID_MESSAGE', `The lending Host could not accept the image.${detail}`)
        }
        return {
          attachmentId: result.attachmentId,
          mediaType: stored.ref.mediaType,
          bytes: stored.data.byteLength,
        }
      },
      open: async (request, signal) => {
        const openGeneration = generation
        const connection = await acquire(openGeneration)
        if (generation !== openGeneration) {
          throw new ClientModeError('CANCELLED', 'The borrowed-stream connection was released.')
        }
        signal?.throwIfAborted()
        // Register before the RPC: a cancel arriving while the Host is still
        // reading policy or request attachments must be able to close this
        // pending stream instead of racing past it.
        let entry = streams.get(request.streamId)
        if (entry === undefined) {
          entry = { connection, closeSent: false }
          streams.set(request.streamId, entry)
        }
        const openSignal = signal === undefined
          ? entry.connection.signal
          : AbortSignal.any([entry.connection.signal, signal])
        let result: unknown
        try {
          result = await entry.connection.remote.client.rpc('model.share.open', request, openSignal)
        } catch (error) {
          streams.delete(request.streamId)
          void closeStream(request.streamId, entry, this.context.sessionLifetimeSignal())
          throw error
        }
        if (generation !== openGeneration) {
          streams.delete(request.streamId)
          await closeStream(request.streamId, entry, this.context.sessionLifetimeSignal())
          throw new ClientModeError('CANCELLED', 'The borrowed-stream connection was released.')
        }
        const parsed = modelShareOpenResponseSchema.safeParse(result)
        if (!parsed.success || parsed.data.streamId !== request.streamId) {
          streams.delete(request.streamId)
          void closeStream(request.streamId, entry, this.context.sessionLifetimeSignal())
          throw new ClientModeError('INVALID_MESSAGE', 'The lending Host returned an unexpected stream id.')
        }
        return parsed.data
      },
      drain: async (streamId, waitMs) => {
        const entry = streams.get(streamId)
        if (entry === undefined) {
          throw new ClientModeError('TRANSPORT_CLOSED', 'The borrowed-stream connection is unavailable.', true)
        }
        const response = modelShareChunkResponseSchema.parse(
          await entry.connection.remote.client.rpc('model.share.chunk', { streamId, waitMs }, entry.connection.signal),
        )
        if (response.streamId !== streamId) {
          throw new ClientModeError('INVALID_MESSAGE', 'The lending Host returned an unexpected stream id.')
        }
        return response
      },
      close: async streamId => {
        const entry = streams.get(streamId)
        streams.delete(streamId)
        if (entry !== undefined) await closeStream(streamId, entry)
      },
      release: () => {
        generation += 1
        acquiring?.controller.abort(new ClientModeError('CANCELLED', 'The borrowed-stream connection was released.'))
        const sessionSignal = this.context.sessionLifetimeSignal()
        for (const [streamId, entry] of streams) {
          void closeStream(streamId, entry, sessionSignal)
        }
        streams.clear()
        releaseHeld()
      },
    }
  }

  /** Observe only the existing borrower lease; never dial or select a workspace. */
  async modelShareConnection(hostId: string, includeDetails = false) {
    const dial = this.context.pool.peerSlots.get(hostId)?.dial
    const connecting = !this.context.isClosed() && dial !== undefined && !dial.aborted
      && [...dial.waiters].some(waiter => waiter.leaseKind === 'borrow')
    const disconnected = { connected: false, transport: 'Disconnected' as const, ...(connecting ? { connecting: true } : {}) }
    const remote = this.context.pool.peerSlots.get(hostId)?.remote
    const isCurrent = (): boolean => !this.context.isClosed() && remote !== undefined
      && this.context.pool.peerSlots.get(hostId)?.remote === remote
      && (this.context.pool.remoteLeases.get(remote)?.borrow ?? 0) > 0
      && isRemoteAlive(remote)
    if (remote === undefined || !isCurrent()) return disconnected
    const details = includeDetails ? await remote.transport.connectionDetails() : undefined
    // Stats may resolve after a disconnect, replacement, or borrower withdrawal.
    if (!isCurrent()) return disconnected
    const identity = this.context.identity()
    return {
      connected: true,
      transport: remote.client.getStats().mode,
      ...(details === undefined || identity === undefined ? {} : {
        network: {
          ...details,
          local: { deviceId: identity.deviceId, name: identity.name, platform: process.platform },
          remote: { deviceId: remote.target.deviceId, name: remote.target.name, platform: remote.target.platform },
        },
      }),
    }
  }

  async openPluginStream(
    ctx: import('@deepseek-ai/cordis').Context,
    deviceId: string,
    packageName: string,
    endpoint: string,
    signal?: AbortSignal,
  ) {
    if (!deviceId || deviceId.trim() !== deviceId || this.context.isClosed() || this.context.host?.hostStatus().pairingHostOnly) {
      throw new Error('Invalid plugin stream target')
    }
    const lifetime = new AbortController()
    const dispose = ctx.effect(() => () => lifetime.abort())
    const combined = AbortSignal.any([lifetime.signal, this.context.sessionLifetimeSignal(), ...(signal ? [signal] : [])])
    let remote: ConnectedRemote | undefined
    let shared = false
    const release = () => {
      if (remote && shared) void remote.client.close().catch(() => undefined)
      else if (remote) this.context.pool.releaseBorrowRemote(remote)
      remote = undefined
      void dispose()
    }
    try {
      combined.throwIfAborted()
      try {
        remote = await this.context.pool.acquireBorrowRemote(deviceId, combined)
      } catch (error) {
        if (!(error instanceof ClientModeError) || error.code !== 'MEMBERSHIP_REQUIRED'
          || packageName !== 'dsh-agent-share' || endpoint !== AGENT_SHARE_SCOPE) throw error
        const grants = (await this.context.receivedAgentShares(combined)).filter(grant => grant.hostDeviceId === deviceId)
        if (grants.length !== 1) throw error
        // Never put a restricted channel into the ordinary UI/tools/borrow pool.
        shared = true
        remote = await this.context.connection.connect(deviceId, combined, { background: true, share: grants[0]! })
      }
      if (remote.target.deviceId !== deviceId || !remote.features.pluginStream
        || (!shared && this.context.pool.peerSlots.get(deviceId)?.remote !== remote)) {
        throw new Error('Plugin stream unavailable')
      }
      return await connectPluginStream(remote.client, deviceId, packageName, endpoint, combined, release)
    } catch (error) {
      release()
      throw error
    }
  }
}
