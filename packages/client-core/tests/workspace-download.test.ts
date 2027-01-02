import { describe, expect, it, vi } from 'vitest'
import {
  HARNESS_API_TRANSFER_CHUNK_BYTES, WORKSPACE_DOWNLOAD_CAPABILITY, WORKSPACE_OFFICE_DOWNLOAD_CAPABILITY,
  MEMBER_RELAY_UPLOAD_CAPABILITY, WORKSPACE_DOWNLOAD_WINDOW_CAPABILITY,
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

it('bounds prefetch by completed writes and drains on leaving a direct path', async () => {
  await runScenarios(['LAN', 'P2P', 'Relay', 'TURN', 'legacy', 'switch', 'cancel', 'mismatch'].map(name => ({ name, run: async () => {
    const step = HARNESS_API_TRANSFER_CHUNK_BYTES
    const totalBytes = 6 * step + 1
    const abort = new AbortController()
    let mode = ['Relay', 'TURN', 'LAN'].includes(name) ? name : 'P2P'
    const width = ['legacy', 'Relay', 'TURN'].includes(name) ? 1 : 4
    const reads: number[] = []
    const writes: number[] = []
    const rpc = vi.fn(async (method: string, params: { window?: number; index: number }) => {
      if (method === 'workspace.download.open') {
        expect(params.window).toBe(width === 4 ? 4 : undefined)
        return { transferId, totalBytes, ...(name !== 'mismatch' && params.window && { window: params.window }) }
      }
      if (method === 'workspace.download.close') return {}
      const index = params.index
      reads.push(index)
      const data = new Uint8Array(Math.min(step, totalBytes - index * step))
      data[0] = index
      return { kind: 'workspace.binary.chunk', transferId, index, data }
    })
    const downloads = new WorkspaceDownloads({ rpc, getStats: () => ({ mode }) } as unknown as RemoteClientCore,
      [WORKSPACE_DOWNLOAD_CAPABILITY, ...(name === 'legacy' ? [] : [WORKSPACE_DOWNLOAD_WINDOW_CAPABILITY])])
    const result = downloads.stream({ ...request, signal: abort.signal }, async (data, offset) => {
      await Promise.resolve()
      const expected = name === 'switch' ? Math.max(4, writes.length + 1) : writes.length + width
      expect(reads.length).toBe(Math.min(7, expected))
      expect(offset).toBe(writes.length * step)
      writes.push(data[0]!)
      if (name === 'switch') mode = 'Relay'
      if (name === 'cancel') abort.abort()
    })
    if (name === 'mismatch') {
      await expect(result).rejects.toMatchObject({ code: 'INVALID_MESSAGE' })
      expect(reads).toEqual([])
    } else if (name === 'cancel') {
      await expect(result).rejects.toMatchObject({ code: 'RPC_ABORTED' })
      expect(writes).toEqual([0])
      expect(reads).toEqual([0, 1, 2, 3])
    } else {
      await result
      expect(writes).toEqual([0, 1, 2, 3, 4, 5, 6])
    }
    expect(rpc.mock.calls.at(-1)?.[0]).toBe('workspace.download.close')
  } })))
})

it('selects direct chunks only after both capability and limit negotiation', async () => {
  for (const [mode, negotiated, size] of [['P2P', true, 4], ['LAN', false, 2], ['TURN', true, 1]] as const) {
    const rpc = vi.fn(async (method: string, options: { chunkBytes?: number }) => {
      if (method === 'workspace.download.open') {
        expect(options.chunkBytes).toBe(size * mib)
        return { transferId, chunkBytes: options.chunkBytes, totalBytes: 0 }
      }
      return {}
    })
    const downloads = new WorkspaceDownloads({ rpc, getStats: () => ({ mode }), largeMessagesNegotiated: negotiated } as unknown as RemoteClientCore,
      [WORKSPACE_DOWNLOAD_CAPABILITY, 'workspace.download.chunk.1m.v1', 'workspace.download.chunk.2m.v1', 'workspace.download.chunk.4m.v1'])
    await downloads.stream(request, () => {})
    expect(rpc).toHaveBeenCalledTimes(2)
  }
})

it('keeps open and close on control, with no chunk replay after LAN failure', async () => {
  await runScenarios(['lan', 'failed', 'unavailable', 'legacy', 'p2p', 'small'].map(name => ({ name, run: async () => {
    const totalBytes = name === 'small' ? 1 : mib
    const chunk = ({ index }: { index: number }) => ({
      transferId, index, kind: 'workspace.binary.chunk', data: new Uint8Array(Math.min(totalBytes, HARNESS_API_TRANSFER_CHUNK_BYTES)),
    })
    const rpc = vi.fn(async (method: string, params: { index: number }) => {
      if (method === 'workspace.download.open') return { transferId, totalBytes }
      if (method === 'workspace.download.chunk') return chunk(params)
      return { closed: true }
    })
    const direct = { close: vi.fn(async () => {}), rpc: vi.fn(async (_method: string, params: { index: number }) => {
      if (name === 'failed') throw new Error('LAN closed')
      return chunk(params)
    }) }
    const open = vi.fn(async () => name === 'unavailable' ? undefined : direct as unknown as RemoteClientCore)
    const core = { rpc, getStats: () => ({ mode: name === 'p2p' ? 'P2P' : 'LAN' }) } as unknown as RemoteClientCore
    const downloads = new WorkspaceDownloads(core, [WORKSPACE_DOWNLOAD_CAPABILITY, ...(name === 'legacy' ? [] : ['workspace.download.lan.v1'])], open)
    const result = downloads.stream(request, vi.fn())
    if (name === 'failed') await expect(result).rejects.toThrow('LAN closed')
    else await result
    const used = name === 'lan' || name === 'failed'
    expect(open).toHaveBeenCalledTimes(used || name === 'unavailable' ? 1 : 0)
    expect(direct.close).toHaveBeenCalledTimes(used ? 1 : 0)
    const methods = rpc.mock.calls.map(([m]) => m)
    expect(methods[0]).toBe('workspace.download.open')
    expect(methods.at(-1)).toBe('workspace.download.close')
    expect(methods.includes('workspace.download.chunk')).toBe(!used)
  } })))
})
