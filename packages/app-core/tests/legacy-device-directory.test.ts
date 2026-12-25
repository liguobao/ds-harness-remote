import { expect, it, vi } from 'vitest'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import { RemoteServerApi } from '../src/services/api'

const host = { deviceId: 'h', name: 'Host', platform: 'linux', role: 'host', membershipId: 'm' }
const peer = { ...host, identityKey: 'A'.repeat(43) }
const unsupported = () => Response.json({ error: { code: 'METHOD_NOT_FOUND' } }, { status: 404 })

it('uses legacy Host details only for an unsupported directory and requests missing presence', async () => {
  const other = { ...host, deviceId: 'other', membershipId: 'm2' }
  const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(unsupported())
    .mockResolvedValueOnce(Response.json({ items: [host, other], nextCursor: null }))
    .mockResolvedValueOnce(Response.json({ ...peer, online: false }))
    .mockResolvedValueOnce(Response.json({ ...peer, ...other }))
    .mockResolvedValueOnce(Response.json({ deviceId: 'other', online: true }))
  const api = new RemoteServerApi('https://server.example', 'test', fetcher)
  expect(await api.deviceDirectory()).toMatchObject({
    items: [{ ...peer, online: false, trusted: false }, { ...other, online: true, trusted: false }],
    unavailableDeviceIds: [],
  })
  expect(fetcher.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual([
    '/api/v1/device-directory', '/api/v1/devices', '/api/v1/devices/h', '/api/v1/devices/other', '/api/v1/devices/other/presence',
  ])
})

it('rejects partial legacy snapshots and inconsistent identities before reconciliation', async () => {
  await runScenarios([
    { name: 'partial page', list: { items: [host], nextCursor: 'more' } },
    { name: 'invalid row', list: { items: [host, {}] } },
    { name: 'duplicate', list: { items: [host, host] } },
    { name: 'different host', detail: { ...peer, deviceId: 'different' } },
    { name: 'membership changed', detail: { ...peer, membershipId: 'changed' } },
    { name: 'wrong role', detail: { ...peer, role: 'client' } },
  ].map(({ name, list, detail }) => ({
    name,
    async run() {
      const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(unsupported())
        .mockResolvedValueOnce(Response.json(list ?? { items: [host] })).mockResolvedValueOnce(Response.json(detail ?? peer))
      await expect(new RemoteServerApi('https://server.example', 'test', fetcher).deviceDirectory())
        .rejects.toMatchObject({ code: 'INVALID_MESSAGE' })
    },
  })))
})
