import { describe, expect, it, vi } from 'vitest'
import {
  HARNESS_API_TRANSFER_CHUNK_BYTES, WORKSPACE_DOWNLOAD_CAPABILITY, WORKSPACE_OFFICE_DOWNLOAD_CAPABILITY,
  MEMBER_RELAY_UPLOAD_CAPABILITY,
} from '@ds-harness-remote/protocol'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import { WorkspaceDownloads, type RemoteClientCore } from '../src/index.js'

const transferId = '018f4321-1234-7123-8123-123456789abc'
const mib = 1024 ** 2
const request = { sessionId: 's', path: 'report.xlsx', maxBytes: 1024 * mib }

describe('workspace download client', () => {
  it('uses the Server-provided relay limit from the Host capability', () => {
    const client = (mode: string) => ({
      rpc: vi.fn(),
      getStats: () => ({ mode }),
    }) as unknown as RemoteClientCore
    const relay = new WorkspaceDownloads(client('Relay'), [
      WORKSPACE_DOWNLOAD_CAPABILITY,
      'workspace.upload.relay.max.104857600.v1',
    ])
    expect(relay.maxBytes()).toBe(100 * mib)
    const lan = new WorkspaceDownloads(client('LAN'), [
      WORKSPACE_DOWNLOAD_CAPABILITY,
      'workspace.upload.relay.max.104857600.v1',
    ])
    expect(lan.maxBytes()).toBe(1024 * mib)
  })

  it('enforces the Server-provided relay limit at and above the boundary', async () => {
    const limit = 100 * mib
    const run = async (totalBytes: number) => {
      const abort = new AbortController()
      const rpc = vi.fn(async (method: string) => {
        if (method === 'workspace.download.open') return { transferId, totalBytes }
        if (method === 'workspace.download.close') return {}
        return {
          kind: 'workspace.binary.chunk',
          transferId,
          index: 0,
          data: new Uint8Array(HARNESS_API_TRANSFER_CHUNK_BYTES),
        }
      })
      const downloads = new WorkspaceDownloads({ rpc, getStats: () => ({ mode: 'Relay' }) } as unknown as RemoteClientCore, [
        WORKSPACE_DOWNLOAD_CAPABILITY,
        'workspace.upload.relay.max.104857600.v1',
      ])
      const write = vi.fn(() => abort.abort())
      return { write, stream: () => downloads.stream({ ...request, signal: abort.signal }, write) }
    }
    const atLimit = await run(limit)
    await expect(atLimit.stream()).rejects.toMatchObject({ code: 'RPC_ABORTED' })
    expect(atLimit.write).toHaveBeenCalledTimes(1)
    const overLimit = await run(limit + 1)
    await expect(overLimit.stream()).rejects.toMatchObject({ code: 'WORKSPACE_TOO_LARGE' })
    expect(overLimit.write).not.toHaveBeenCalled()
  })

  it('rechecks the Server-provided relay limit after switching from P2P to Relay', async () => {
    const limit = 100 * mib
    const totalBytes = limit + 1
    let mode = 'P2P'
    const rpc = vi.fn(async (method: string) => {
      if (method === 'workspace.download.open') return { transferId, totalBytes }
      if (method === 'workspace.download.close') return {}
      mode = 'Relay'
      return {
        kind: 'workspace.binary.chunk',
        transferId,
        index: 0,
        data: new Uint8Array(HARNESS_API_TRANSFER_CHUNK_BYTES),
      }
    })
    const downloads = new WorkspaceDownloads({ rpc, getStats: () => ({ mode }) } as unknown as RemoteClientCore, [
      WORKSPACE_DOWNLOAD_CAPABILITY,
      'workspace.upload.relay.max.104857600.v1',
    ])
    const write = vi.fn()
    await expect(downloads.stream({ ...request }, write)).rejects.toMatchObject({ code: 'WORKSPACE_TOO_LARGE' })
    expect(write).not.toHaveBeenCalled()
    expect(rpc.mock.calls.filter(([method]) => method === 'workspace.download.open')).toHaveLength(1)
    expect(rpc.mock.calls.at(-1)?.[0]).toBe('workspace.download.close')
  })

  it('checks negotiated sizes, path changes, aborts and malformed chunks before passing bytes to the sink', async () => {
    await runScenarios([
      { name: 'direct above 100 MiB', mode: 'LAN', totalBytes: 101 * mib, error: 'RPC_ABORTED', writes: 1 },
      { name: 'relay', mode: 'Relay', totalBytes: 20 * mib + 1, error: 'WORKSPACE_TOO_LARGE' },
      { name: 'member', mode: 'TURN', member: true, totalBytes: 100 * mib, error: 'RPC_ABORTED', writes: 1 },
      { name: 'unknown', mode: 'Disconnected', member: true, totalBytes: 21 * mib, error: 'WORKSPACE_TOO_LARGE' },
      { name: 'downgrade', mode: 'P2P', totalBytes: 21 * mib, error: 'WORKSPACE_TOO_LARGE' },
      ...['index', 'transferId', 'kind', 'length', 'base64', 'metadata'].map(name =>
        ({ name, mode: 'LAN', totalBytes: 1, error: 'INVALID_MESSAGE', writes: 0, member: false })),
    ].map(({ name, mode, member, totalBytes, error, writes }) => ({ name, run: async () => {
      let current = mode
      const abort = new AbortController()
      const rpc = vi.fn(async (method: string) => {
        if (method === 'workspace.download.open') return { transferId, totalBytes, ...(name === 'metadata' && { office: {} }) }
        if (method === 'workspace.download.close') return {}
        if (name === 'downgrade') current = 'Relay'
        return {
          kind: name === 'kind' ? 'unexpected' : 'workspace.binary.chunk',
          transferId: name === 'transferId' ? 'other' : transferId,
          index: name === 'index' ? 1 : 0,
          data: name === 'base64' ? 'AA==' : new Uint8Array(name === 'length' ? 2 : Math.min(totalBytes, HARNESS_API_TRANSFER_CHUNK_BYTES)),
        }
      })
      const downloads = new WorkspaceDownloads({ rpc, getStats: () => ({ mode: current }) } as unknown as RemoteClientCore,
        [WORKSPACE_DOWNLOAD_CAPABILITY, WORKSPACE_OFFICE_DOWNLOAD_CAPABILITY, ...(member ? [MEMBER_RELAY_UPLOAD_CAPABILITY] : [])])
      const write = vi.fn(() => abort.abort())
      await expect(downloads.stream({ ...request, signal: abort.signal }, write)).rejects.toMatchObject({ code: error })
      expect(write).toHaveBeenCalledTimes(writes ?? 0)
      expect(rpc.mock.calls.at(-1)?.[0]).toBe('workspace.download.close')
      expect(rpc.mock.calls.filter(([method]) => method === 'workspace.download.open')).toHaveLength(1)
    } })))
  })
})
