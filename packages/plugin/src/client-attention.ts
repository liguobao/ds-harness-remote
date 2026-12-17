import {
  applyAttentionFollowEvent,
  createAttentionRpcTransport,
  createEmptyAttentionInboxState,
  createRemoteAttentionClient,
  type AttentionFollowSubscription,
  type AttentionInboxState,
} from '@ds-harness-remote/client-core'
import type { AttentionFollowEvent, AttentionItem } from '@ds-harness-remote/protocol'
import { ClientModeError, type ConnectedRemote } from './client-runtime-contract.js'
import type { SafeLogger } from './logging.js'
import { safeErrorCode } from './safe-error.js'

const FOLLOW_RETRY_MS = 2_000

/** Loopback-safe attention row. Titles stay on the local control channel. */
export interface ClientAttentionItem {
  id: string
  backend: AttentionItem['backend']
  acpAdapter?: string
  mode: AttentionItem['mode']
  workspaceId?: string
  workspaceLabel?: string
  sessionId: string
  sessionTitle: string
  status: AttentionItem['status']
  summary?: string
  updatedAt: number
}

export interface ClientAttentionSnapshot {
  hostId: string
  revision: number
  items: ClientAttentionItem[]
}

/**
 * Follows `attention.inbox.v1` on the foreground Remote connection and keeps the
 * latest validated inbox for the local status channel.
 */
export class ClientAttentionFollow {
  private generation = 0
  private remote: ConnectedRemote | undefined
  private subscription: AttentionFollowSubscription | undefined
  private abort: AbortController | undefined
  private state: AttentionInboxState = createEmptyAttentionInboxState()
  private published: ClientAttentionSnapshot | undefined
  private retry: ReturnType<typeof setTimeout> | undefined

  constructor(private readonly logger: SafeLogger) {}

  sync(remote: ConnectedRemote | undefined): void {
    if (remote === undefined || remote.features.attentionInbox !== true) {
      this.stop()
      return
    }
    if (this.remote === remote && (this.subscription !== undefined || this.abort !== undefined)) return
    this.stop()
    void this.start(remote)
  }

  snapshot(): ClientAttentionSnapshot | undefined {
    return this.published
  }

  async ackUnread(itemIds: readonly string[]): Promise<{ ok: true }> {
    const remote = this.remote
    if (remote === undefined || this.subscription === undefined) {
      throw new ClientModeError('REMOTE_NOT_CONNECTED', 'Attention inbox is not following the current Host.')
    }
    const client = createRemoteAttentionClient(createAttentionRpcTransport(remote.client))
    await client.ackUnread(itemIds)
    return { ok: true }
  }

  stop(): void {
    this.generation += 1
    this.clearRetry()
    this.abort?.abort()
    this.abort = undefined
    const subscription = this.subscription
    this.subscription = undefined
    this.remote = undefined
    this.state = createEmptyAttentionInboxState()
    this.published = undefined
    if (subscription !== undefined) void subscription.stop()
  }

  private async start(remote: ConnectedRemote): Promise<void> {
    const generation = this.generation
    const abort = new AbortController()
    this.abort = abort
    this.remote = remote
    const client = createRemoteAttentionClient(createAttentionRpcTransport(remote.client))
    const pendingEvents: AttentionFollowEvent[] = []
    let live = false
    try {
      const subscription = await client.follow({
        onEvent: event => {
          if (generation !== this.generation || this.remote !== remote) return
          if (!live) {
            pendingEvents.push(event)
            return
          }
          this.state = applyAttentionFollowEvent(this.state, event)
          this.publish(remote.target.deviceId)
        },
        onError: error => {
          this.logger.warn('remote attention follow event rejected', { code: safeErrorCode(error) })
        },
      }, { signal: abort.signal })
      if (generation !== this.generation || this.remote !== remote || abort.signal.aborted) {
        await subscription.stop()
        return
      }
      this.subscription = subscription
      this.state = applyAttentionFollowEvent(createEmptyAttentionInboxState(), {
        type: 'snapshot',
        revision: subscription.initial.revision,
        digest: subscription.initial.digest,
        items: subscription.initial.items,
      })
      for (const event of pendingEvents) {
        this.state = applyAttentionFollowEvent(this.state, event)
      }
      live = true
      this.publish(remote.target.deviceId)
    } catch (error) {
      if (generation !== this.generation) return
      this.logger.warn('remote attention follow failed', { code: safeErrorCode(error) })
      if (this.remote === remote) {
        this.subscription = undefined
        this.abort = undefined
        this.state = createEmptyAttentionInboxState()
        this.published = undefined
        this.scheduleRetry(remote)
      }
    }
  }

  private scheduleRetry(remote: ConnectedRemote): void {
    this.clearRetry()
    const generation = this.generation
    this.retry = setTimeout(() => {
      this.retry = undefined
      if (generation !== this.generation || this.remote !== remote) return
      void this.start(remote)
    }, FOLLOW_RETRY_MS)
    this.retry.unref?.()
  }

  private clearRetry(): void {
    if (this.retry === undefined) return
    clearTimeout(this.retry)
    this.retry = undefined
  }

  private publish(hostId: string): void {
    this.published = {
      hostId,
      revision: this.state.revision,
      items: this.state.items.map(publicAttentionItem),
    }
  }
}

export function publicAttentionItem(item: AttentionItem): ClientAttentionItem {
  return {
    id: item.id,
    backend: item.backend,
    ...(item.acpAdapter === undefined ? {} : { acpAdapter: item.acpAdapter }),
    mode: item.mode,
    ...(item.workspaceId === undefined ? {} : { workspaceId: item.workspaceId }),
    ...(item.workspaceLabel === undefined ? {} : { workspaceLabel: item.workspaceLabel }),
    sessionId: item.sessionId,
    sessionTitle: item.sessionTitle,
    status: item.status,
    ...(item.summary === undefined ? {} : { summary: item.summary }),
    updatedAt: item.updatedAt,
  }
}

/** Sanitize a Host inbox for the loopback status channel. */
export function publicAttentionSnapshot(
  hostId: string,
  list: { revision: number; items: readonly AttentionItem[] },
): ClientAttentionSnapshot {
  return {
    hostId,
    revision: list.revision,
    items: list.items.map(publicAttentionItem),
  }
}
