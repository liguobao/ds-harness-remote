import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import { describe, expect, it, vi } from 'vitest'
import { reconcileTrustedDevices, type DeviceDirectoryApi } from '../src/services/device-directory'
import type { RemoteDevice } from '../src/types'

describe('trusted device reconciliation', () => {
  it('drops superseded snapshots before reconciling pins', async () => {
    const controller = new AbortController()
    const deviceDirectory = vi.fn(async () => ({ items: [], unavailableDeviceIds: [] }))
    const refresh = reconcileTrustedDevices({ deviceDirectory }, [], { signal: controller.signal })
    controller.abort()
    await expect(refresh).rejects.toThrow('superseded')
    expect(deviceDirectory).toHaveBeenCalledWith(controller.signal)
  })

  it('reconciles authorized Host descriptors with pinned identities', async () => {
    await runScenarios([
      {
        name: 'keeps the locally pinned identity key and follows Server membership and presence',
        run: async () => {
          const trusted: RemoteDevice[] = [
            {
              deviceId: 'host-1',
              name: 'Old name',
              platform: 'linux',
              identityKey: 'pinned-key',
              membershipId: 'membership-1',
              online: false,
              fingerprint: 'AABB',
              trusted: true,
            },
            {
              deviceId: 'revoked-host',
              name: 'Revoked',
              platform: 'linux',
              identityKey: 'old-key',
              membershipId: 'membership-old',
              online: true,
              trusted: true,
            },
          ]
          const api: DeviceDirectoryApi = {
            deviceDirectory: async () => ({ unavailableDeviceIds: [], items: [
              {
                deviceId: 'host-1',
                name: 'Current name',
                platform: 'linux',
                role: 'host' as const,
                membershipId: 'membership-1',
                harnessVersion: '0.1.0',
                identityKey: 'pinned-key',
                online: true,
                lastSeenAt: 1234,
                trusted: false,
              },
            ] }),
          }
          const result = await reconcileTrustedDevices(api, trusted)
          expect(result.memberDeviceIds).toEqual(['host-1'])
          expect(result.missingTrustedDeviceIds).toEqual(['revoked-host'])
          expect(result.devices).toEqual([
            expect.objectContaining({
              deviceId: 'host-1',
              name: 'Current name',
              membershipId: 'membership-1',
              identityKey: 'pinned-key',
              fingerprint: 'AABB',
              online: true,
              lastSeenAt: 1234,
              trusted: true,
            }),
          ])
        },
      },
      {
        name: 'fails closed when the Server descriptor presents a different identity key',
        run: async () => {
          const trusted: RemoteDevice[] = [
            {
              deviceId: 'host-1',
              name: 'Host',
              platform: 'linux',
              identityKey: 'pinned-key',
              membershipId: 'membership-1',
              online: false,
              trusted: true,
            },
          ]
          const api: DeviceDirectoryApi = {
            deviceDirectory: async () => ({ unavailableDeviceIds: [], items: [
              {
                deviceId: 'host-1',
                name: 'Host',
                platform: 'linux',
                role: 'host' as const,
                membershipId: 'membership-1',
                identityKey: 'different-key',
                online: false,
                trusted: false,
              },
            ] }),
          }
          const result = await reconcileTrustedDevices(api, trusted)
          expect(result.devices).toEqual([])
          expect(result.memberDeviceIds).toEqual(['host-1'])
          expect(result.missingTrustedDeviceIds).toEqual([])
          expect(result.keyMismatchDeviceIds).toEqual(['host-1'])
        },
      },
      {
        name: 'pins new Host identity keys from the authorized peer descriptor',
        run: async () => {
          const api: DeviceDirectoryApi = {
            deviceDirectory: async () => ({ unavailableDeviceIds: [], items: [
              {
                deviceId: 'host-2',
                name: 'New host',
                platform: 'linux',
                role: 'host' as const,
                membershipId: 'membership-2',
                online: true,
                identityKey: 'new-key',
                trusted: false,
              },
            ] }),
          }
          const result = await reconcileTrustedDevices(api, [])
          expect(result.unpinnedDeviceIds).toEqual([])
          expect(result.devices).toEqual([
            expect.objectContaining({
              deviceId: 'host-2',
              identityKey: 'new-key',
              online: true,
              trusted: false,
            }),
          ])
        },
      },
      {
        name: 'keeps unavailable memberships without granting them a routable descriptor',
        run: async () => {
          const pinned: RemoteDevice = {
            deviceId: 'unavailable', name: 'Host', platform: 'linux',
            identityKey: 'pin', membershipId: 'member', online: false, trusted: true,
          }
          const result = await reconcileTrustedDevices({
            deviceDirectory: async () => ({ items: [], unavailableDeviceIds: ['unavailable'] }),
          }, [pinned])
          expect(result.memberDeviceIds).toEqual(['unavailable'])
          expect(result.unavailableDeviceIds).toEqual(['unavailable'])
          expect(result.missingTrustedDeviceIds).toEqual([])
          expect(result.devices).toEqual([])
        },
      },
      {
        name: 'rejects unavailable directories without treating the snapshot as empty',
        run: async () => {
          const api = { deviceDirectory: async () => { throw new Error('offline') } }
          await expect(reconcileTrustedDevices(api, [])).rejects.toThrow('offline')
        },
      },
    ])
  }, 20000)
})
