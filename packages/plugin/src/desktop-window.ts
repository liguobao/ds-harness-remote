import { randomUUID } from 'node:crypto'
import { dshWebGrantSchema, type DshWebGrant } from '@ds-harness-remote/protocol'
import { z } from 'zod'
import { ClientModeError, type ConnectedRemote } from './client-runtime-contract.js'

const openRequest = z.object({ targetDeviceId: z.string().min(1).max(512).regex(/^\S+$/u) }).strict()
const leaseRequest = z.object({ leaseId: z.uuid() }).strict()
const CONFIRM_MS = 45_000
// Match the Host's maximum tunnel lifetime, not the one-time grant deadline.
const MAX_WINDOW_MS = 120 * 60_000

interface WindowLease {
  remote: ConnectedRemote
  unsubscribe: () => void
  expiry?: NodeJS.Timeout
  confirmBy?: number
  closing?: Promise<void>
}

function readLeaseId(input: unknown): string {
  const request = leaseRequest.safeParse(input)
  if (!request.success) throw new ClientModeError('INVALID_MESSAGE', 'A window lease ID is required.')
  return request.data.leaseId
}

/** Each Noise connection has exactly one DSH Web slot. Never replace another window's grant. */
export class DesktopWindows {
  private readonly leases = new Map<string, WindowLease>()

  constructor(
    private readonly acquire: (targetDeviceId: string, signal: AbortSignal) => Promise<ConnectedRemote>,
    private readonly release: (remote: ConnectedRemote) => void,
    private readonly checkAuthorization: (targetDeviceId: string) => void,
  ) {}

  async open(input: unknown, signal: AbortSignal): Promise<DshWebGrant & { version: 1; leaseId: string; targetDeviceId: string }> {
    const request = openRequest.safeParse(input)
    if (!request.success) throw new ClientModeError('INVALID_MESSAGE', 'A target Host is required.')
    const { targetDeviceId } = request.data
    this.checkAuthorization(targetDeviceId)
    const remote = await this.acquire(targetDeviceId, signal)
    const leaseId = randomUUID()
    try {
      signal.throwIfAborted()
      this.checkAuthorization(targetDeviceId)
      if (remote.target.deviceId !== targetDeviceId || !remote.client.getStats().connected) {
        throw new ClientModeError('REMOTE_NOT_CONNECTED', 'The requested Host is no longer connected.')
      }
      if (!remote.features.dshWeb) throw new ClientModeError('FEATURE_NOT_SUPPORTED', 'This Host does not provide DSH Web.')
      if ([...this.leases.values()].some(lease => lease.remote === remote)) {
        throw new ClientModeError('WINDOW_ALREADY_OPEN', 'A separate window is already using this Host.')
      }
      const unsubscribe = remote.client.onClose(() => this.detach(leaseId))
      this.leases.set(leaseId, { remote, unsubscribe })
    } catch (error) {
      this.release(remote)
      throw error
    }

    try {
      const grant = dshWebGrantSchema.safeParse(await remote.client.rpc('dsh.web.open', {}, signal, { timeoutMs: 25_000 }))
      signal.throwIfAborted()
      this.checkAuthorization(targetDeviceId)
      const lease = this.leases.get(leaseId)
      if (!lease || lease.closing || !remote.client.getStats().connected) {
        throw new ClientModeError('REMOTE_NOT_CONNECTED', 'The window connection closed during authorization.')
      }
      if (!grant.success || grant.data.expiresAt <= Date.now()) {
        throw new ClientModeError('INVALID_MESSAGE', 'The Host returned an invalid or expired browser grant.')
      }
      // A lost loopback response leaves the caller without a handle to release.
      lease.confirmBy = Date.now() + CONFIRM_MS
      this.armExpiry(leaseId, lease, CONFIRM_MS)
      return { version: 1, leaseId, targetDeviceId, ...grant.data }
    } catch (error) {
      await this.close({ leaseId })
      throw error
    }
  }

  private armExpiry(leaseId: string, lease: WindowLease, ms: number): void {
    clearTimeout(lease.expiry)
    lease.expiry = setTimeout(() => { void this.close({ leaseId }) }, ms).unref()
  }

  confirm(input: unknown): { confirmed: true } {
    const leaseId = readLeaseId(input)
    const lease = this.leases.get(leaseId)
    if (!lease?.expiry || lease.closing || !lease.remote.client.getStats().connected
      || (lease.confirmBy !== undefined && Date.now() >= lease.confirmBy)) {
      throw new ClientModeError('REMOTE_NOT_CONNECTED', 'The window lease is unavailable.')
    }
    this.checkAuthorization(lease.remote.target.deviceId)
    if (lease.confirmBy !== undefined) {
      lease.confirmBy = undefined
      this.armExpiry(leaseId, lease, MAX_WINDOW_MS)
    }
    return { confirmed: true }
  }

  async close(input: unknown): Promise<{ closed: boolean }> {
    const leaseId = readLeaseId(input)
    const lease = this.leases.get(leaseId)
    if (!lease) return { closed: false }
    // Keep the slot reserved until close settles: a late close must not hit a new grant.
    lease.closing ??= lease.remote.client.rpc('dsh.web.close', {}, undefined, { timeoutMs: 5_000 })
      .then(() => undefined, () => undefined).finally(() => this.detach(leaseId))
    await lease.closing
    return { closed: true }
  }

  private detach(leaseId: string): void {
    const lease = this.leases.get(leaseId)
    if (!lease) return
    this.leases.delete(leaseId)
    clearTimeout(lease.expiry)
    lease.unsubscribe()
    this.release(lease.remote)
  }
}
