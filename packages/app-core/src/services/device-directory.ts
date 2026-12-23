import { identityFingerprint } from '@ds-harness-remote/crypto'
import type { DevicePresence, RemoteDevice } from '../types'
import type { AuthorizedPeerDevice } from './api'
import { connectionLog } from './connection-log'

export interface DeviceDirectoryApi {
  listDevices(signal?: AbortSignal): Promise<RemoteDevice[]>
  deviceFor(deviceId: string, signal?: AbortSignal): Promise<AuthorizedPeerDevice>
  getPresence(deviceId: string, signal?: AbortSignal): Promise<DevicePresence>
}

export interface ReconciledDevices {
  devices: RemoteDevice[]
  /** Locally pinned hosts the Server no longer authorizes for this account. */
  missingTrustedDeviceIds: string[]
  /** Hosts the account can see that are not yet pinned on this phone. */
  unpinnedDeviceIds: string[]
  /** Locally pinned hosts whose Server identity key no longer matches. */
  keyMismatchDeviceIds: string[]
  /** Hosts whose descriptor lookup failed. */
  lookupFailedDeviceIds: string[]
  /** First descriptor lookup failure, if any. */
  lookupError?: unknown
}

/**
 * Reconcile Server membership with locally pinned Host identities.
 *
 * The Server intentionally omits identityKey from the device list, so the
 * client fetches each authorized Host's descriptor through `deviceFor` and
 * pins its Noise identity key locally. A locally pinned key that differs from
 * the Server descriptor fails closed (the Host was re-registered with a new
 * key); a missing local pin is reported for the pairing/trust decision.
 */
export async function reconcileTrustedDevices(
  api: DeviceDirectoryApi,
  trusted: RemoteDevice[],
  { preferredId, signal }: { preferredId?: string; signal?: AbortSignal } = {},
): Promise<ReconciledDevices> {
  const startedAt = Date.now()
  const checkCurrent = () => {
    if (signal?.aborted) throw new Error('Directory refresh was superseded.')
  }
  checkCurrent()
  const memberships = await api.listDevices(signal)
  checkCurrent()
  const byId = new Map(memberships.map(device => [device.deviceId, device]))
  const missingTrustedDeviceIds = trusted
    .filter(device => !byId.has(device.deviceId))
    .map(device => device.deviceId)

  const devices: RemoteDevice[] = []
  const unpinnedDeviceIds: string[] = []
  const keyMismatchDeviceIds: string[] = []
  const lookupFailedDeviceIds: string[] = []
  let lookupError: unknown

  // Prioritize the remembered Host, but publish one consistent directory
  // in membership order. Never query presence for a mismatched identity.
  const pinned = new Map(trusted.map(device => [device.deviceId, device]))
  const resolve = async (membership: RemoteDevice) => {
    const { deviceId } = membership
    const local = pinned.get(deviceId)
    if (local?.identityKey.length === 0) return { unpinned: true }
    let descriptor: AuthorizedPeerDevice | undefined
    let failed: { error: unknown } | undefined
    try {
      descriptor = await api.deviceFor(deviceId, signal)
    } catch (error) {
      failed = { error }
    }
    checkCurrent()
    if (local && descriptor && descriptor.identityKey !== local.identityKey) return { mismatch: true }
    if (!local && (!descriptor || descriptor.role !== 'host' || !descriptor.identityKey)) return { unpinned: true, failed }
    const identityKey = local?.identityKey ?? descriptor!.identityKey
    const presence = await api.getPresence(deviceId, signal).catch(() => undefined)
    checkCurrent()
    const online = presence?.online ?? membership.online === true
    const attentionDigest = online
      ? (presence?.attentionDigest ?? descriptor?.attentionDigest ?? membership.attentionDigest)
      : undefined
    const device: RemoteDevice = {
      ...local,
      ...membership,
      identityKey,
      fingerprint: local?.fingerprint ?? formatFingerprint(identityFingerprint(identityKey)),
      online,
      lastSeenAt: presence?.lastSeenAt ?? membership.lastSeenAt ?? local?.lastSeenAt,
      trusted: local !== undefined,
      attentionDigest,
    }
    return { device, failed }
  }
  const results: Awaited<ReturnType<typeof resolve>>[] = []
  const indices = memberships.map((_, i) => i)
  const preferred = memberships.findIndex(device => device.deviceId === preferredId)
  if (preferred > 0) indices.unshift(...indices.splice(preferred, 1))
  let next = 0
  const worker = async () => {
    while (next < indices.length) {
      checkCurrent()
      const index = indices[next++]!
      results[index] = await resolve(memberships[index]!)
    }
  }
  await Promise.all(Array.from({ length: Math.min(4, indices.length) }, worker))
  for (const [index, result] of results.entries()) {
    const id = memberships[index]!.deviceId
    if (result.failed) {
      lookupFailedDeviceIds.push(id)
      lookupError ??= result.failed.error
    }
    if (result.mismatch) keyMismatchDeviceIds.push(id)
    if (result.unpinned) unpinnedDeviceIds.push(id)
    if (result.device) devices.push(result.device)
  }
  connectionLog('devices', {
    durationMs: Date.now() - startedAt,
    listed: memberships.length,
    resolved: devices.length,
    unpinned: unpinnedDeviceIds.length,
    keyMismatch: keyMismatchDeviceIds.length,
    lookupFailed: lookupFailedDeviceIds.length,
    missingTrusted: missingTrustedDeviceIds.length,
  })
  return {
    devices,
    missingTrustedDeviceIds,
    unpinnedDeviceIds,
    keyMismatchDeviceIds,
    lookupFailedDeviceIds,
    ...(lookupError === undefined ? {} : { lookupError }),
  }
}

function formatFingerprint(value: string): string {
  return value.match(/.{1,4}/g)?.join(' ') ?? value
}
