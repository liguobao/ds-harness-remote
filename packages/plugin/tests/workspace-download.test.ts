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
