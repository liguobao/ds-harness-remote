import { randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { dshWebGrantSchema, type DshWebGrant } from '@ds-harness-remote/protocol'
import { z } from 'zod'
import { Connection } from './hostc/connection.js'
import { TunnelError } from './hostc/api.js'
import { CLOSE_REPLACED, CLOSE_SHUTDOWN } from './hostc/protocol/index.js'
import { hostcPageCookie } from './dsh-web-page.js'
import { RpcError } from './safe-error.js'
import { ServerApiError, type DshWebRequest, type HostServerApi } from './server-api.js'

import { authorizeUpstream, openDshWebUpstream, stripResponseHeaders, type ResolveRuntime } from './dsh-web-upstream.js'
export {
  authorizeUpstream,
  resolveDshWebRuntime,
  type DshWebBrowserAuth,
  type DshWebContextLike,
  type DshWebEntryUrlAuth,
  type DshWebRuntime,
} from './dsh-web-upstream.js'

type DialConnector = (signal: AbortSignal) => Promise<Connection>
type WebSessionApi = Pick<HostServerApi, 'dshWebRequest' | 'closeDshWeb'>
type Peer = Pick<DshWebRequest, 'clientDeviceId' | 'connectionId'>

const allocationSchema = z.object({
  sessionId: z.string().regex(/^[pt][abcdefghijkmnpqrstuvwxyz23456789]{11}$/),
  url: z.url(),
  connectUrl: z.url(),
  connectToken: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  leaseExpiresAt: z.number().int().positive(),
}).strict()

interface Lease {
  readonly id: string
  readonly request: DshWebRequest
  readonly stop: AbortController
  connector?: Connection
  unwatchPolicy?: () => void
}

export class DshWebPeer {
  private active?: Lease
  private opening?: Promise<DshWebGrant>
  private openingStop?: AbortController
  private closing?: Promise<void>
  private readonly lifetime = new AbortController()
  private openingPort?: number

  constructor(private readonly api: WebSessionApi, private readonly peer: Peer, private readonly resolveRuntime: ResolveRuntime, private readonly servicePolicy?: (port: number) => AbortSignal | undefined) {}

  available(): boolean {
    try { return this.resolveRuntime() !== undefined } catch { return false }
  }

  supportsServices(): boolean { return this.servicePolicy !== undefined }

  open(port?: number): Promise<DshWebGrant> {
    if (port !== undefined && this.servicePolicy?.(port)?.aborted !== false) {
      throw new RpcError('LOOPBACK_PORT_DENIED', 'The Web service port is not registered on this Host.')
    }
    if (this.opening && !this.openingStop?.signal.aborted) {
      if (this.openingPort === port) return this.opening
      throw new RpcError('RATE_LIMITED', 'Another browser session is opening.')
    }
    this.openingPort = port
    const priorOpening = this.opening
    const priorClose = this.closing
    const stop = new AbortController()
    this.openingStop = stop
    const promise = (async () => {
      await priorClose
      await priorOpening?.catch(() => undefined)
      if (stop.signal.aborted || this.lifetime.signal.aborted) {
        throw new RpcError('TUNNEL_UNAVAILABLE', 'The DSH Web tunnel could not be opened.', undefined, true)
      }
      return await this.start(stop.signal, port)
    })().finally(() => {
      if (this.opening === promise) {
        this.opening = undefined
        this.openingStop = undefined
      }
    })
    this.opening = promise
    return promise
  }

  close(): Promise<void> {
    this.openingStop?.abort()
    const priorClose = this.closing
    const opening = this.opening
    const run = (async () => {
      await priorClose
      await this.closeActive()
      await opening?.catch(() => undefined)
      await this.closeActive()
    })().finally(() => {
      if (this.closing === run) this.closing = undefined
    })
    this.closing = run
    return run
  }

  private async closeActive(): Promise<void> {
    const active = this.active
    this.active = undefined
    if (active === undefined) return
    active.unwatchPolicy?.()
    active.stop.abort()
    active.connector?.close(CLOSE_SHUTDOWN, 'session closed')
    await this.api.closeDshWeb(active.id).catch(() => undefined)
  }

  async dispose(): Promise<void> {
    this.lifetime.abort()
    await this.close()
  }

  private async start(openingSignal: AbortSignal, port?: number): Promise<DshWebGrant> {
    await this.closeActive()
    const policy = port === undefined ? undefined : this.servicePolicy?.(port)
    if (port !== undefined && (!policy || policy.aborted)) {
      throw new RpcError('LOOPBACK_PORT_DENIED', 'The Web service port is not registered on this Host.')
    }
    const signal = AbortSignal.any([this.lifetime.signal, openingSignal, AbortSignal.timeout(21_000), ...(policy ? [policy] : [])])
    const startedAt = Date.now()
    const input = { ...this.peer, requestId: randomUUID(), leaseExpiresAt: startedAt + 9 * 60_000 }
    // Old Servers ignore the opt-in and honor the legacy nine-minute request.
    const maxLeaseExpiresAt = startedAt + 120 * 60_000
    try {
      signal.throwIfAborted()
      const upstream = port !== undefined ? {
        target: new URL(`http://127.0.0.1:${port}/`),
        authorize: (request: Parameters<typeof authorizeUpstream>[0], url: URL) =>
          policy?.aborted === false ? authorizeUpstream(request, url) : undefined,
        stripResponseHeaders,
      } : await openDshWebUpstream(this.resolveRuntime, signal)
      const allocation = allocationSchema.parse(await this.api.dshWebRequest('allocate', { ...input, useServerLease: true }, signal))
      const publicUrl = new URL(allocation.url)
      const dial = new URL(allocation.connectUrl)
      const lease: Lease = { id: allocation.sessionId, stop: new AbortController(), request: { ...input, leaseExpiresAt: allocation.leaseExpiresAt } }
      this.active = lease
      if (dial.protocol !== 'wss:' || dial.port !== publicUrl.port || dial.href !== `wss://${dial.host}/api/tunnels/${lease.id}/connect`
        || publicUrl.protocol !== 'https:' || publicUrl.href !== publicUrl.origin + '/'
        || lease.request.leaseExpiresAt <= Date.now() || lease.request.leaseExpiresAt > maxLeaseExpiresAt) {
        throw new RpcError('TUNNEL_UNAVAILABLE', 'The Server returned an invalid tunnel.')
      }
      const listenSignal = AbortSignal.any([signal, lease.stop.signal])
      const connect: DialConnector = connectSignal => Connection.open({
        tunnel: { id: lease.id, url: publicUrl.href, connectUrl: dial.href, token: allocation.connectToken },
        target: upstream.target,
        authorize: request => {
          if (lease.stop.signal.aborted || Date.now() >= lease.request.leaseExpiresAt) return
          return upstream.authorize(request, publicUrl)
        },
        stripResponseHeaders: headers => {
          const filtered = upstream.stripResponseHeaders(headers)
          if (port === undefined && filtered.some(([name, value]) =>
            name.toLowerCase() === 'content-type' && /^text\/html(?:\s*;|$)/i.test(value))) {
            filtered.push(['set-cookie', `${hostcPageCookie}; Path=/; Secure; SameSite=Strict`])
          }
          return filtered
        },
        onRequest: () => undefined,
      }, connectSignal)
      await attachConnector(lease, connect, listenSignal)
      const result = dshWebGrantSchema.parse(await this.api.dshWebRequest('grant', lease.request, listenSignal))
      if (result.url !== publicUrl.href || result.expiresAt <= Date.now() || result.expiresAt > lease.request.leaseExpiresAt)
        throw new RpcError('TUNNEL_UNAVAILABLE', 'The Server returned an invalid browser grant.')
      listenSignal.throwIfAborted()
      if (policy) {
        const revoke = () => { if (this.active === lease) void this.closeActive() }
        policy.addEventListener('abort', revoke, { once: true })
        lease.unwatchPolicy = () => policy.removeEventListener('abort', revoke)
      }
      void this.monitor(lease, connect)
      return result
    } catch (error) {
      await this.closeActive()
      if (error instanceof RpcError) throw error
      if (error instanceof ServerApiError && ['WEB_ENTITLEMENT_REQUIRED', 'MEMBERSHIP_REQUIRED', 'CONNECTION_NOT_FOUND'].includes(error.code))
        throw new RpcError(error.code, 'The Server did not authorize DSH Web access.')
      throw new RpcError('TUNNEL_UNAVAILABLE', 'The DSH Web tunnel could not be opened.', undefined, true)
    }
  }

  private async monitor(lease: Lease, connect: DialConnector): Promise<void> {
    const timer = setTimeout(() => { if (this.active === lease) void this.closeActive() }, Math.max(0, lease.request.leaseExpiresAt - Date.now()))
    timer.unref()
    try {
      while (this.active === lease && lease.connector) {
        const closed = await waitForCheck(lease.connector, lease.stop.signal)
        if (this.active !== lease) return
        if (closed?.code === CLOSE_REPLACED || closed?.code === CLOSE_SHUTDOWN) break
        await this.api.dshWebRequest('check', lease.request, lease.stop.signal, lease.id)
        if (closed) {
          await attachConnector(lease, connect, lease.stop.signal)
        }
      }
    } catch { /* Authorization or reconnect failed. Close the lease. */ }
    finally {
      clearTimeout(timer)
      if (this.active === lease) await this.closeActive()
    }
  }
}

async function attachConnector(lease: Lease, dial: DialConnector, signal: AbortSignal): Promise<void> {
  for (const retryDelay of [200, 500, undefined]) {
    signal.throwIfAborted()
    try {
      const connector = await dial(signal)
      if (signal.aborted) {
        connector.close(CLOSE_SHUTDOWN, 'session closed')
        signal.throwIfAborted()
      }
      lease.connector = connector
      return
    } catch (error) {
      signal.throwIfAborted()
      // Reuse the allocation. Authorization and protocol errors require a new open.
      if (retryDelay === undefined || !(error instanceof TunnelError) || error.code !== 'network_error') throw error
      await sleep(retryDelay, undefined, { signal })
    }
  }
}

async function waitForCheck(connector: Connection, signal: AbortSignal) {
  let timer: ReturnType<typeof setTimeout> | undefined
  let onAbort: (() => void) | undefined
  try {
    return await Promise.race([connector.closed, new Promise<undefined>(resolve => {
      onAbort = () => resolve(undefined)
      signal.addEventListener('abort', onAbort, { once: true })
      timer = setTimeout(onAbort, 120_000)
      timer.unref()
    })])
  } finally {
    clearTimeout(timer)
    if (onAbort) signal.removeEventListener('abort', onAbort)
  }
}
