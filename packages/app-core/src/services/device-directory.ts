import { identityFingerprint } from '@ds-harness-remote/crypto'
import type { RemoteDevice } from '../types'
import type { RemoteServerApi } from './api'
import { connectionLog } from './connection-log'

export type DeviceDirectoryApi = Pick<RemoteServerApi, 'deviceDirectory'>

export interface ReconciledDevices {
  devices: RemoteDevice[]
  /** Every authorized Host, including unavailable or identity-mismatched descriptors. */
  memberDeviceIds: string[]
  unavailableDeviceIds: string[]
  missingTrustedDeviceIds: string[]
  unpinnedDeviceIds: string[]
  keyMismatchDeviceIds: string[]
}

/** Only a complete, current snapshot may trigger removal of local pins. */
export async function reconcileTrustedDevices(
  api: DeviceDirectoryApi,
  trusted: RemoteDevice[],
  { signal }: { signal?: AbortSignal } = {},
): Promise<ReconciledDevices> {
  const startedAt = Date.now()
  const checkCurrent = () => {
    if (signal?.aborted) throw new Error('Directory refresh was superseded.')
  }
  checkCurrent()
  const { items, unavailableDeviceIds } = await api.deviceDirectory(signal)
  checkCurrent()
  const authorized = new Set(unavailableDeviceIds)
  const pinned = new Map(trusted.map(device => [device.deviceId, device]))
  const devices: RemoteDevice[] = []
  const unpinnedDeviceIds: string[] = []
  const keyMismatchDeviceIds: string[] = []
  for (const host of items) {
    const { deviceId } = host
    authorized.add(deviceId)
    const local = pinned.get(deviceId)
    if (local?.identityKey.length === 0) {
      unpinnedDeviceIds.push(deviceId)
      continue
    }
    if (local && local.identityKey !== host.identityKey) {
      keyMismatchDeviceIds.push(deviceId)
      continue
    }
    const identityKey = local?.identityKey ?? host.identityKey
    devices.push({
      ...local,
      ...host,
      identityKey,
      fingerprint: local?.fingerprint ?? formatFingerprint(identityFingerprint(identityKey)),
      lastSeenAt: host.lastSeenAt ?? local?.lastSeenAt,
      trusted: local !== undefined,
      attentionDigest: host.online ? host.attentionDigest : undefined,
    })
  }
  const missingTrustedDeviceIds = trusted.filter(host => !authorized.has(host.deviceId)).map(host => host.deviceId)
  connectionLog('devices', {
    durationMs: Date.now() - startedAt,
    listed: items.length,
    resolved: devices.length,
    unpinned: unpinnedDeviceIds.length,
    keyMismatch: keyMismatchDeviceIds.length,
    missingTrusted: missingTrustedDeviceIds.length,
  })
  return { devices, memberDeviceIds: [...authorized], unavailableDeviceIds, missingTrustedDeviceIds, unpinnedDeviceIds, keyMismatchDeviceIds }
}

function formatFingerprint(value: string): string {
  return value.match(/.{1,4}/g)?.join(' ') ?? value
}
