import { createServer } from 'node:http'
import { once } from 'node:events'
import { describe, expect, it, vi } from 'vitest'
import { createRpcResponse, decodeMessage, encodeMessage, HARNESS_API_TRANSFER_CHUNK_BYTES, WORKSPACE_DOWNLOAD_LARGE_CHUNK_BYTES, workspaceUploadMaxBytes } from '@ds-harness-remote/protocol'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import { DesktopWorkspaceDownload } from '../src/desktop-workspace-download.js'
import { WorkspaceDownloadPeer } from '../src/workspace-download-peer.js'
import type { ConnectedRemote } from '../src/client-runtime-contract.js'

const file = { sessionId: 'session-1', path: '照片.png' }
const mib = 1024 * 1024

describe('streamed workspace downloads', () => {
  it('checks the converted bytes, source identity and current quota on every Office chunk', async () => {
    await runScenarios(['quota', 'version', 'oversized', 'success', 'idle'].map(name => ({ name, run: async () => {
      let limit = workspaceUploadMaxBytes('P2P')
      const source = { absolutePath: '/workspace/report.xlsx', version: 'v1', bytes: 200 }
      const data = new Uint8Array(HARNESS_API_TRANSFER_CHUNK_BYTES + 3)
      data.set([0, 255, 123], HARNESS_API_TRANSFER_CHUNK_BYTES)
      const render = vi.fn(async () => ({ ok: true as const, value: {
        ...source, bytes: data.length, offset: 0, eof: true, data, generation: 'g1', missingFonts: ['A'],
      } }))
      const peer = new WorkspaceDownloadPeer(async endpoint => {
        expect(endpoint).toBe('stat')
        return { ok: true, value: source }
      }, () => limit, render)
      const request = { sessionId: 's', path: 'report.xlsx', office: 'officeKit' }
      if (name === 'oversized') {
        limit = data.length - 1
        await expect(peer.open(request)).rejects.toMatchObject({ code: 'WORKSPACE_TOO_LARGE' })
        return
      }
      if (name === 'idle') vi.useFakeTimers()
      try {
        const opened = await peer.open(request)
        const { transferId } = opened
        expect(opened).toEqual({ transferId, totalBytes: data.length,
          office: { absolutePath: source.absolutePath, version: source.version, generation: 'g1', missingFonts: ['A'] } })
        expect(render).toHaveBeenCalledWith('officeKit', { workspaceFileScopeId: 's', path: 'report.xlsx' })
        await peer.chunk({ transferId, index: 0 })
        if (name === 'quota') limit = data.length - 1
        if (name === 'version') source.version = 'v2'
        if (name === 'idle') vi.runAllTimers()
        const next = peer.chunk({ transferId, index: 1 })
        if (name === 'success') {
          const chunk = (decodeMessage(encodeMessage(createRpcResponse('test', await next))).payload as { result: unknown }).result
          expect(chunk).toMatchObject({ data: new Uint8Array([0, 255, 123]) })
        } else {
          await expect(next).rejects.toMatchObject({
            code: name === 'quota' ? 'WORKSPACE_TOO_LARGE' : name === 'idle' ? 'TRANSFER_NOT_FOUND' : 'WORKSPACE_CHANGED',
          })
        }
        expect(peer.close({ transferId })).toEqual({ closed: false })
      } finally {
        peer.closeAll()
        if (name === 'idle') vi.useRealTimers()
      }
    } })))
  })

  it('bounds downloads and stops on quota loss or file replacement', async () => {
    await runScenarios([
      { name: 'ordinary Relay', limit: 20 * mib, size: 20 * mib + 1, rejectOpen: true },
      { name: 'membership expires after first chunk', limit: 100 * mib, size: 100 * mib, reduced: 20 * mib },
      { name: 'direct LAN rejects one byte above 1 GiB', limit: workspaceUploadMaxBytes('LAN'), size: 1024 * mib + 1, rejectOpen: true },
      { name: 'direct P2P starts at exactly 1 GiB and stops if the file changes', limit: workspaceUploadMaxBytes('P2P'), size: 1024 * mib, changeFile: true },
    ].map(({ name, limit, size, rejectOpen, reduced, changeFile }) => ({ name, run: async () => {
      let currentLimit = limit
      let version = 'v1'
      const peer = new WorkspaceDownloadPeer(async (endpoint, args) => {
        const value = { absolutePath: '/workspace/photo.png', version, bytes: size }
        if (endpoint === 'stat') return { ok: true, value }
        const { offset, length } = args.range as { offset: number; length: number }
        return { ok: true, value: { ...value, offset, data: new Uint8Array(length), eof: offset + length === size } }
      }, () => currentLimit)
      if (rejectOpen) {
        await expect(peer.open(file)).rejects.toMatchObject({ code: 'WORKSPACE_TOO_LARGE' })
        return
      }
      const { transferId } = await peer.open(file)
      const first = await peer.chunk({ transferId, index: 0 })
      expect(first.data.byteLength).toBe(HARNESS_API_TRANSFER_CHUNK_BYTES)
      if (reduced) currentLimit = reduced
      if (changeFile) version = 'v2'
      await expect(peer.chunk({ transferId, index: 1 })).rejects.toMatchObject({
        code: reduced ? 'WORKSPACE_TOO_LARGE' : 'WORKSPACE_CHANGED',
      })
      await expect(peer.chunk({ transferId, index: 1 })).rejects.toMatchObject({ code: 'TRANSFER_NOT_FOUND' })
    } })))
  })

  it.each([false, true])('serves an original through HTTP with large chunks enabled: %s', async largeWorkspaceDownloadChunks => {
    const bytes = new Uint8Array(WORKSPACE_DOWNLOAD_LARGE_CHUNK_BYTES + 3).fill(253)
    const peer = new WorkspaceDownloadPeer(async (endpoint, args) => {
      const value = { absolutePath: '/workspace/photo.png', version: 'v1', bytes: bytes.byteLength }
      if (endpoint === 'stat') return { ok: true, value }
      const { offset, length } = args.range as { offset: number; length: number }
      return { ok: true, value: { ...value, offset, data: bytes.subarray(offset, offset + length), eof: offset + length === bytes.byteLength } }
    }, () => 20 * mib)
    const rpc = vi.fn(async (method: string, params: unknown) => {
      if (method === 'workspace.download.open') return peer.open(params)
      if (method === 'workspace.download.close') return peer.close(params)
      const chunk = await peer.chunk(params)
      return (decodeMessage(encodeMessage(createRpcResponse('test', chunk))).payload as { result: unknown }).result
    })
    let remote = { client: { rpc }, target: { deviceId: 'host-1' }, features: { binaryWorkspaceDownload: true, largeWorkspaceDownloadChunks } } as unknown as ConnectedRemote
    const download = new DesktopWorkspaceDownload(() => remote)
    const server = createServer((request, response) => void download.serve(request.url!.slice(1), response))
    try {
      server.listen(0, '127.0.0.1')
      await once(server, 'listening')
      const address = server.address()
      if (!address || typeof address === 'string') throw new Error('Expected local HTTP test address')
      const { ticket } = download.issue({ ...file, targetDeviceId: 'host-1' })
      const url = `http://127.0.0.1:${address.port}/${ticket}`
      const response = await fetch(url)
      expect(response.status).toBe(200)
      expect(response.headers.get('content-disposition')).toBe("attachment; filename*=UTF-8''%E7%85%A7%E7%89%87.png")
      expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes)
      expect((await fetch(url)).status).toBe(404)
      expect(rpc.mock.calls.filter(([method]) => method === 'workspace.download.chunk'))
        .toHaveLength(largeWorkspaceDownloadChunks ? 2 : 3)
      expect(rpc.mock.calls[0]?.slice(0, 2)).toEqual(['workspace.download.open', largeWorkspaceDownloadChunks
        ? { ...file, chunkBytes: WORKSPACE_DOWNLOAD_LARGE_CHUNK_BYTES } : file])

      const stale = download.issue({ ...file, targetDeviceId: 'host-1' })
      remote = { ...remote }
      expect((await fetch(`http://127.0.0.1:${address.port}/${stale.ticket}`)).status).toBe(404)
    } finally {
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
    }
  })
})

it('serializes queued reads and invalidates the window on close or file change', async () => {
  await runScenarios(['success', 'close', 'changed', 'legacy'].map(name => ({ name, run: async () => {
    const step = HARNESS_API_TRANSFER_CHUNK_BYTES
    const source = { absolutePath: '/workspace/test.bin', version: 'v1', bytes: 5 * step }
    const reads: number[] = []
    let busy = false
    const peer = new WorkspaceDownloadPeer(async (endpoint, args) => {
      if (endpoint === 'stat') return { ok: true, value: source }
      expect(busy).toBe(false)
      busy = true
      const { offset } = args.range as { offset: number }
      reads.push(offset / step)
      await Promise.resolve()
      busy = false
      const version = name === 'changed' && offset === step ? 'v2' : 'v1'
      return { ok: true, value: { ...source, offset, version, data: new Uint8Array(step), eof: offset === 4 * step } }
    }, () => source.bytes)
    const window = name === 'legacy' ? undefined : 4
    const opened = await peer.open({ ...file, window })
    expect(opened.window).toBe(window)
    const chunk = (index: number) => peer.chunk({ transferId: opened.transferId, index })
    const count = window ?? 1
    const results = Promise.allSettled(Array.from({ length: count }, (_, i) => chunk(i)))
    const overflow = chunk(count)
    if (name === 'close') peer.close({ transferId: opened.transferId })
    await expect(overflow).rejects.toMatchObject({ code: 'RATE_LIMITED' })
    const settled = await results
    if (name === 'close') {
      expect(reads).toEqual([])
      expect(settled.every(item => item.status === 'rejected')).toBe(true)
    } else if (name === 'changed') {
      expect(reads).toEqual([0, 1])
      expect(settled[1]).toMatchObject({ status: 'rejected', reason: { code: 'WORKSPACE_CHANGED' } })
      expect(settled.slice(2).every(item => item.status === 'rejected')).toBe(true)
    } else {
      expect(settled.every(item => item.status === 'fulfilled')).toBe(true)
      await chunk(count)
      expect(reads).toEqual(window ? [0, 1, 2, 3, 4] : [0, 1])
    }
    peer.closeAll()
  } })))
})
