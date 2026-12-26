import {
  AGENT_SHARE_SCOPE, createRpcError, createRpcResponse, pluginStreamRequestSchema,
  type ConnectIncomingPayload, type RemoteMessage,
} from '@ds-harness-remote/protocol'
import { z } from 'zod'
import type { PluginStreamPeer } from './plugin-stream.js'

// Absolute gateway expiry plus a monotonic upper bound, including after sleep.
export class AgentShareLease {
  private timer?: ReturnType<typeof setTimeout>
  private deadline = 0
  private expiresAt = 0
  private issuedAt = 0
  private readonly lifetime = new AbortController()
  readonly signal = this.lifetime.signal

  constructor(
    private readonly binding: Readonly<Pick<ConnectIncomingPayload, 'connectionId' | 'clientDeviceId' | 'clientIdentityKey'>>,
    readonly grantId: string,
    expiresAt: number,
    private readonly expire: () => void,
    issuedAt = Date.now(),
  ) {
    this.arm(expiresAt, issuedAt)
  }

  valid = () => !this.signal.aborted && Date.now() < this.expiresAt && performance.now() < this.deadline

  matches(connectionId: string, clientDeviceId: string, clientIdentityKey: string) {
    return this.valid() && this.binding.connectionId === connectionId
      && this.binding.clientDeviceId === clientDeviceId && this.binding.clientIdentityKey === clientIdentityKey
  }

  renew(grantId: string, expiresAt: number, issuedAt = Date.now()) {
    // Newer policy may shorten the grant. A replay must not undo that change.
    if (grantId === this.grantId && this.valid() && issuedAt > this.issuedAt) this.arm(expiresAt, issuedAt)
  }

  private arm(expiresAt: number, issuedAt: number) {
    // A slow Host clock must neither reject a full-length lease nor extend it.
    const remaining = expiresAt - Math.max(Date.now(), issuedAt)
    if (!Number.isSafeInteger(remaining) || remaining <= 0 || expiresAt - issuedAt > 180_000) return
    this.issuedAt = issuedAt
    this.expiresAt = expiresAt
    this.deadline = performance.now() + remaining
    clearTimeout(this.timer)
    this.timer = setTimeout(() => {
      this.stop()
      this.expire()
    }, remaining)
    this.timer.unref()
  }

  stop() {
    clearTimeout(this.timer)
    this.lifetime.abort()
  }
}

const shareStreamRequest = z.object({ method: z.literal('plugin.stream'), params: pluginStreamRequestSchema }).strict()

// No normal router, providers, subscriptions or capability probes for this connection.
export function agentShareRouter(lease: AgentShareLease, peer?: PluginStreamPeer) {
  const close = () => peer?.closeAll()
  lease.signal.addEventListener('abort', close, { once: true })
  return {
    async closePeerStreams() { close() },
    async handle(message: RemoteMessage) {
      const parsed = message.type === 'rpc.request' && shareStreamRequest.safeParse(message.payload)
      if (peer && lease.valid() && parsed && parsed.success) {
        const frame = parsed.data.params
        if (frame.op !== 'open' || (frame.packageName === 'dsh-agent-share' && frame.endpoint === AGENT_SHARE_SCOPE)) {
          try {
            return createRpcResponse(message.id, await peer.call(frame))
          } catch { /* Uniform denial, including unknown stream IDs. */ }
        }
      }
      return createRpcError(message.id, 'AGENT_SHARE_FORBIDDEN', 'Agent stream unavailable.')
    },
  }
}
