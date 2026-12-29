import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import { HarnessRemoteBridge, dispatchCommandForHost } from '../src/harness-remote-bridge.js'
import { RemoteTypertGateway } from '../src/remote-typert-gateway.js'
import type { RemoteClientCore } from '@ds-harness-remote/client-core'
import type { LocalTypertGateway } from '../src/typert-gateway-contract.js'
import { describe, expect, it, vi } from 'vitest'
import { installRemoteUploadCarrier, createRemoteUploadFetch, REMOTE_UPLOAD_MAX_BYTES } from '../src/remote-upload-client.js'
import { PluginRouteBridge } from '../src/plugin-route-bridge.js'
import { createPluginRouteDispatcher } from '../src/plugin-route-dispatcher.js'

const base = 'http://localhost/'
function carrier(mode = 'remote', connected = true, backend?: string) {
  const calls: { method: string; payload: any }[] = []
  const original = vi.fn(async (_input: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body))
    calls.push(body)
    return Response.json({ type: 'server-response', rpcId: body.rpcId, result: { ok: true, value:
      body.method === 'status' ? { mode, connected, backend, target: { deviceId: 'host-1' } } : { status: 200, json: { ok: true, value: { receiptId: 'remote-receipt' } } } } })
  }) as unknown as typeof fetch
  return { original, calls, upload: createRemoteUploadFetch(original, base) }
}

describe('Remote attachment upload', () => {
  it('transports exact bytes and keeps the Host receipt', async () => {
    const { upload, calls } = carrier()
    const response = await upload(`${base}api/session/uploadFileBinary?sessionId=s&mediaType=image/png&name=a.png`, {
      method: 'POST', body: new Uint8Array([0, 128, 255]),
    })
    expect(await response.json()).toEqual({ ok: true, value: { receiptId: 'remote-receipt' } })
    expect(calls[1]?.payload.targetDeviceId).toBe('host-1')
    expect(calls[1]?.payload.body.payload).toEqual({ sessionId: 's', mediaType: 'image/png', name: 'a.png', data: 'AID/' })
  })
  it('routes Desktop CodeX attachments through the selected Host control route', async () => {
    const { upload, calls } = carrier('remote', true, 'codex')
    await upload(`${base}api/session/uploadFileBinary?sessionId=codex%3Athr_1&name=notes.txt`, {
      method: 'POST', body: 'notes',
    })
    expect(calls[1]?.payload).toMatchObject({
      targetDeviceId: 'host-1',
      body: { endpoint: 'file', payload: { sessionId: 'codex:thr_1', name: 'notes.txt', data: 'bm90ZXM=' } },
    })
  })
  it.each(['image', 'file'] as const)('uploads a 9 MiB %s through ordered bounded transfer frames exactly once', async kind => {
    const bytes = Buffer.alloc(9 * 1024 * 1024, 173)
    const native = vi.fn(async (request: Request) => {
      expect(Buffer.from(await request.arrayBuffer()).equals(bytes)).toBe(true)
      return Response.json({ ok: true, value: { receiptId: 'large-image' } })
    })
    const plugin = new PluginRouteBridge(createPluginRouteDispatcher(() => ({ createSharedFetchHandler: () => ({ fetch: native }) }), () => undefined))
    const host = new HarnessRemoteBridge({} as LocalTypertGateway, vi.fn(), undefined, undefined, undefined, undefined, undefined, undefined,
      body => plugin.call({ route: 'api/session/uploadFileBinary', body }, true))
    const rpc = vi.fn(async (method: string, params: unknown) => {
      expect(Buffer.byteLength(JSON.stringify(params))).toBeLessThan(4 * 1024 * 1024)
      switch (method) {
        case 'harness.remote.transfer.open': return host.openTransfer(params)
        case 'harness.remote.transfer.chunk': return host.appendTransfer(params)
        case 'harness.remote.transfer.commit': return host.commitTransfer(params)
        case 'harness.remote.transfer.close': return host.closeTransfer(params)
        default: throw new Error(`Unexpected direct call: ${method}`)
      }
    })
    const remote = new RemoteTypertGateway({ rpc } as unknown as RemoteClientCore)
    await expect(remote.dispatch(kind === 'image' ? 'remoteImages/upload' : 'remoteUploads/upload', { args: { endpoint: kind, payload: {
      sessionId: 's', ...(kind === 'image' ? { mediaType: 'image/png' } : { name: 'archive.zip' }), data: bytes.toString('base64'),
    } } }, new AbortController().signal)).resolves.toEqual({ ok: true, value: { status: 200, json: { ok: true, value: { receiptId: 'large-image' } } } })
    expect(native).toHaveBeenCalledOnce()
    expect(rpc.mock.calls.filter(([method]) => method === 'harness.remote.transfer.commit')).toHaveLength(1)
  })
  it('forwards ordinary and empty files without an image media type', async () => {
    for (const data of ['JVBERi0x', '']) {
      const { upload, calls } = carrier()
      await upload(`${base}api/session/uploadFileBinary?sessionId=s&name=report.pdf`, {
        method: 'POST', body: Buffer.from(data, 'base64'),
      })
      expect(calls[1]?.payload.body).toEqual({ endpoint: 'file', payload: { sessionId: 's', name: 'report.pdf', data } })
      const native = vi.fn(async (request: Request) => {
        expect(new URL(request.url).searchParams.has('mediaType')).toBe(false)
        expect(Buffer.from(await request.arrayBuffer()).toString('base64')).toBe(data)
        return Response.json({ ok: true, value: { receiptId: 'file-receipt' } })
      })
      const bridge = new PluginRouteBridge(createPluginRouteDispatcher(() => ({ createSharedFetchHandler: () => ({ fetch: native }) }), () => undefined))
      await expect(bridge.call({ route: 'api/session/uploadFileBinary', body: calls[1]?.payload.body })).resolves.toMatchObject({ json: { value: { receiptId: 'file-receipt' } } })
    }
  })
  it('forwards the native IDE upload RPC and preserves command receipts only on capable Hosts', async () => {
    const dispatch = vi.fn(async () => ({ ok: true as const, value: { receiptId: 'file-s1' } }))
    const gateway = { dispatch, supportsCarrier: true } as unknown as LocalTypertGateway
    const bridge = new HarnessRemoteBridge(gateway, vi.fn(), undefined, '0.2.2-rc.1')
    const args = { agentId: 's1', request: { data: 'JVBERi0x', name: 'report.pdf' } }
    await expect(bridge.call({ endpoint: 'fileUploads/upload', payload: { args } })).resolves.toMatchObject({ value: { receiptId: 'file-s1' } })
    expect(dispatch.mock.calls[0]).toEqual(['fileUploads/upload', { args }, expect.any(AbortSignal)])
    const payload = { args: { agentId: 's1', line: '/file read', submittedAttachments: [{ type: 'file', receiptId: 'file-s1' }] } }
    await dispatchCommandForHost(gateway, payload, new AbortController().signal, '0.2.2-rc.1')
    expect(dispatch.mock.calls[1]).toEqual(['commands/execute', payload, expect.any(AbortSignal)])
    await expect(dispatchCommandForHost(gateway, payload, new AbortController().signal, '0.1.2')).rejects.toThrow('does not support')
    expect(dispatch).toHaveBeenCalledTimes(2)
  })
  it('restores the native post across mode changes and disposal', async () => {
    const native = vi.fn(async () => ({ status: 200, body: 'local' }))
    const service = { post: native } as Parameters<typeof installRemoteUploadCarrier>[0]
    let publish!: (status: { mode: string; controlUnavailable?: boolean }) => void
    const unsubscribe = vi.fn()
    const { original } = carrier()
    const dispose = installRemoteUploadCarrier(service, { subscribe(listener) { publish = listener; return unsubscribe } }, original, base)
    publish({ mode: 'local' })
    expect(service.post).toBe(native)
    publish({ mode: 'remote' })
    const request = { path: base + 'api/session/uploadFileBinary?sessionId=s', body: 'file' }
    expect((await service.post(request)).body).toContain('remote-receipt')
    publish({ mode: 'local', controlUnavailable: true })
    expect(service.post).not.toBe(native)
    publish({ mode: 'local' })
    expect(service.post).toBe(native)
    expect((await service.post(request)).body).toBe('local')
    expect(original).toHaveBeenCalledTimes(2)
    publish({ mode: 'remote' })
    dispose()
    expect(service.post).toBe(native)
    expect(unsubscribe).toHaveBeenCalledOnce()
  })
  it('fails closed offline and bounds input before any upload mutation', async () => {
    const offline = carrier('remote', false)
    await expect(offline.upload(`${base}api/session/uploadFileBinary?sessionId=s&mediaType=image/png`, { method: 'POST', body: 'x' })).rejects.toThrow('disconnected')
    expect(offline.calls).toHaveLength(1)
    const online = carrier()
    await expect(online.upload(`${base}api/session/uploadFileBinary?sessionId=s&mediaType=image/png`, { method: 'POST', body: new ReadableStream({ start(controller) { const chunk = new Uint8Array(1024 * 1024); for (let i = 0; i <= REMOTE_UPLOAD_MAX_BYTES / chunk.length; i++) controller.enqueue(chunk); controller.close() } }), duplex: 'half' } as RequestInit & { duplex: string })).rejects.toThrow('transfer safety limit')
    expect(online.calls).toHaveLength(1)
  })
  it('reports the 192 MiB browser carrier ceiling with the localized transfer safety limit', async () => {
    const calls: string[] = []
    const original = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body))
      calls.push(body.method)
      return Response.json({ type: 'server-response', rpcId: body.rpcId, result: { ok: true, value:
        body.method === 'status' ? { mode: 'remote', connected: true, target: { deviceId: 'host-1' } } : { status: 200, json: { ok: true } } } })
    }) as unknown as typeof fetch
    const t = ((key: string, params?: Record<string, string | number>) =>
      key === 'uploadTransferSafetyLimit' ? `transfer-limit:${String(params?.size)}` : key) as Parameters<typeof createRemoteUploadFetch>[2]
    const upload = createRemoteUploadFetch(original, base, t)
    await expect(upload(`${base}api/session/uploadFileBinary?sessionId=s`, {
      method: 'POST',
      body: new ReadableStream({
        start(controller) {
          const chunk = new Uint8Array(1024 * 1024)
          for (let i = 0; i <= REMOTE_UPLOAD_MAX_BYTES / chunk.length; i++) controller.enqueue(chunk)
          controller.close()
        },
      }),
      duplex: 'half',
    } as RequestInit & { duplex: string })).rejects.toThrow('transfer-limit:192 MiB')
    expect(calls).toEqual(['status'])
  })

  it('dispatches only validated image bytes to the official Host streaming route', async () => {
    const peer = {}
    const handler = vi.fn(async (request: Request, actualPeer: unknown) => {
      expect(actualPeer).toBe(peer)
      expect(new URL(request.url).searchParams.get('sessionId')).toBe('s')
      expect(request.headers.get('content-type')).toBe('application/octet-stream')
      expect([...new Uint8Array(await request.arrayBuffer())]).toEqual([0, 128, 255])
      return Response.json({ ok: true, value: { receiptId: 'host' } })
    })
    const bridge = new PluginRouteBridge(createPluginRouteDispatcher(() => ({ createSharedFetchHandler: () => ({ fetch: handler }) }), () => undefined, peer))
    const input = { route: 'api/session/uploadFileBinary', body: { endpoint: 'image', payload: { sessionId: 's', mediaType: 'image/png', data: 'AID/' } } }
    expect(await bridge.call(input)).toEqual({ status: 200, json: { ok: true, value: { receiptId: 'host' } } })
    await expect(bridge.call({ ...input, body: { ...input.body, payload: { ...input.body.payload, mediaType: 'text/html' } } })).rejects.toThrow()
    await expect(bridge.call({ ...input, body: { ...input.body, payload: { ...input.body.payload, path: '/tmp/x' } } })).rejects.toThrow()
    expect(handler).toHaveBeenCalledOnce()
  })

  it('never falls back to a local upload when a control route disappears', async () => {
    const cases = [
      { stage: 'initial status', query: '', body: 'file', methods: ['status'] },
      { stage: 'upload', query: '&mediaType=image/png', body: new Uint8Array([1, 2, 3]), methods: ['status', 'plugin.route'] },
      { stage: 'subsequent status', query: '&name=a.txt', body: 'x', methods: ['status', 'plugin.route', 'status'] },
    ]
    await runScenarios(cases.flatMap(({ stage, query, body, methods }) => [404, 405].map(status => ({
      name: `${stage} HTTP ${status}`,
      async run() {
        const calls: string[] = []
        const original = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
          expect(String(input)).toContain('/ds-harness-remote/')
          const { method, rpcId } = JSON.parse(String(init?.body))
          calls.push(method)
          if (calls.length === methods.length) return new Response('', { status })
          const value = method === 'status'
            ? { mode: 'remote', connected: true, target: { deviceId: 'host-1' } }
            : { status: 200, json: { ok: true } }
          return Response.json({ type: 'server-response', rpcId, result: { ok: true, value } })
        })
        const upload = createRemoteUploadFetch(original as unknown as typeof fetch, base)
        const send = () => upload(base + 'api/session/uploadFileBinary?sessionId=s' + query, { method: 'POST', body })
        if (stage === 'subsequent status') expect((await send()).status).toBe(200)
        await expect(send()).rejects.toThrow(`Remote upload control failed (HTTP ${status}).`)
        expect(original).toHaveBeenCalledTimes(methods.length)
        expect(calls).toEqual(methods)
      },
    }))))
  })
})
