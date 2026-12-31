import { afterEach, describe, expect, it, vi } from 'vitest'
import { GrindRouteBridge } from '../src/grind-route-bridge.js'
import {
  GRIND_UPLOAD_IDLE_TIMEOUT_MS,
  GrindUpload,
  MAX_GRIND_UPLOAD_CHUNK_BYTES,
  MAX_GRIND_UPLOAD_TOTAL_BYTES,
} from '../src/grind-upload.js'
import type { GrindHttpDispatcher } from '../src/grind-http.js'

function jsonBytes(value: unknown): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(value))
}

function makeDispatcher(
  handler?: (
    request: {
      method: 'GET' | 'POST'
      path: string
      query?: Record<string, string>
      body?: Record<string, unknown> | null
      maxResponseBytes: number
    },
    signal: AbortSignal,
  ) => Promise<{ status: number; contentType?: string; bodyBytes: Uint8Array }>,
): GrindHttpDispatcher {
  return vi.fn(async (request, signal) => {
    if (handler !== undefined) {
      return await handler(request, signal)
    }
    return {
      status: 200,
      contentType: 'application/json',
      bodyBytes: jsonBytes({ ok: true, path: request.path }),
    }
  })
}

afterEach(() => {
  vi.useRealTimers()
})

describe('GrindUpload pure in-memory chunked upload', () => {
  it('reassembles multi-chunk uploads in memory and forwards to book/add or book/photos', async () => {
    let forwardedPath = ''
    let forwardedBody: Record<string, unknown> | null | undefined
    const dispatch = makeDispatcher(async request => {
      forwardedPath = request.path
      forwardedBody = request.body
      return {
        status: 200,
        contentType: 'application/json',
        bodyBytes: jsonBytes({ ok: true, bookId: 'book-42' }),
      }
    })

    const bridge = new GrindRouteBridge({
      dispatch,
      isGrindEnabled: () => true,
      verifyPrefixOwnership: () => true,
      owner: 'conn-1',
    })

    const part0 = Buffer.from('Hello, Grind ')
    const part1 = Buffer.from('chunked upload!')
    const totalBytes = part0.byteLength + part1.byteLength

    const first = await bridge.call({
      method: 'POST',
      path: '/diagnostic-tutor/book/chunk',
      body: {
        uploadId: 'up-1',
        target: 'book/photos',
        name: 'whiteboard.jpg',
        mime: 'image/jpeg',
        totalBytes,
        totalChunks: 2,
        index: 0,
        data: part0.toString('base64'),
        sessionId: 'sess-1',
      },
    })
    expect(first.status).toBe(202)
    expect(dispatch).not.toHaveBeenCalled()
    expect(bridge.upload.hasActiveUpload()).toBe(true)

    const second = await bridge.call({
      method: 'POST',
      path: '/diagnostic-tutor/book/chunk',
      body: {
        uploadId: 'up-1',
        target: 'book/photos',
        name: 'whiteboard.jpg',
        mime: 'image/jpeg',
        totalBytes,
        totalChunks: 2,
        index: 1,
        data: part1.toString('base64'),
        sessionId: 'sess-1',
      },
    })
    expect(second.status).toBe(200)
    expect(second.json).toEqual({ ok: true, bookId: 'book-42' })
    expect(dispatch).toHaveBeenCalledTimes(1)
    expect(forwardedPath).toBe('/diagnostic-tutor/book/photos')
    expect(forwardedBody).toMatchObject({
      name: 'whiteboard.jpg',
      mime: 'image/jpeg',
      size: totalBytes,
      sessionId: 'sess-1',
      data: Buffer.concat([part0, part1]).toString('base64'),
    })
    expect(bridge.upload.hasActiveUpload()).toBe(false)
  })

  it('rejects direct calls to book/add, book/photos, and book/import on GrindRouteBridge', async () => {
    const dispatch = makeDispatcher()
    const bridge = new GrindRouteBridge({
      dispatch,
      isGrindEnabled: () => true,
      verifyPrefixOwnership: () => true,
    })

    for (const path of ['/diagnostic-tutor/book/add', '/diagnostic-tutor/book/photos', '/diagnostic-tutor/book/import']) {
      await expect(bridge.call({
        method: 'POST',
        path,
        body: { name: 'a.pdf' },
      })).rejects.toMatchObject({ code: 'METHOD_NOT_ALLOWED' })
    }
    expect(dispatch).not.toHaveBeenCalled()
  })

  it('rejects chunks exceeding 768 KiB or totalBytes exceeding 32 MiB', async () => {
    const dispatch = makeDispatcher()
    const upload = new GrindUpload({
      owner: 'conn-1',
      dispatch,
      isGrindEnabled: () => true,
      verifyPrefixOwnership: () => true,
    })

    // Exceeds 32 MiB total
    await expect(upload.handleChunk('conn-1', {
      uploadId: 'too-big',
      name: 'large.pdf',
      totalBytes: MAX_GRIND_UPLOAD_TOTAL_BYTES + 1,
      totalChunks: 1,
      index: 0,
      data: Buffer.from('abc').toString('base64'),
    })).rejects.toMatchObject({ code: 'INVALID_MESSAGE' })

    // Exceeds 768 KiB single decoded chunk
    const oversizedChunk = Buffer.alloc(MAX_GRIND_UPLOAD_CHUNK_BYTES + 1, 0x41)
    await expect(upload.handleChunk('conn-1', {
      uploadId: 'big-chunk',
      name: 'chunk.pdf',
      totalBytes: oversizedChunk.byteLength,
      totalChunks: 1,
      index: 0,
      data: oversizedChunk.toString('base64'),
    })).rejects.toMatchObject({ code: 'INVALID_MESSAGE' })

    expect(upload.hasActiveUpload()).toBe(false)
    expect(dispatch).not.toHaveBeenCalled()
  })

  it('rejects concurrent uploads and mismatched owner', async () => {
    const dispatch = makeDispatcher()
    const upload = new GrindUpload({
      owner: 'conn-1',
      dispatch,
      isGrindEnabled: () => true,
      verifyPrefixOwnership: () => true,
    })

    // Mismatched owner rejected immediately
    await expect(upload.handleChunk('conn-other', {
      uploadId: 'u1',
      name: 'a.pdf',
      totalBytes: 8,
      totalChunks: 2,
      index: 0,
      data: Buffer.from('1234').toString('base64'),
    })).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })

    // Start upload u1
    await upload.handleChunk('conn-1', {
      uploadId: 'u1',
      name: 'a.pdf',
      totalBytes: 8,
      totalChunks: 2,
      index: 0,
      data: Buffer.from('1234').toString('base64'),
    })
    expect(upload.hasActiveUpload()).toBe(true)

    // Second concurrent upload u2 rejected while u1 is active
    await expect(upload.handleChunk('conn-1', {
      uploadId: 'u2',
      name: 'b.pdf',
      totalBytes: 4,
      totalChunks: 1,
      index: 0,
      data: Buffer.from('abcd').toString('base64'),
    })).rejects.toMatchObject({ code: 'RATE_LIMITED' })

    upload.closeAll()
    expect(upload.hasActiveUpload()).toBe(false)
  })

  it('clears active buffer and releases slot after 60s idle timeout', async () => {
    vi.useFakeTimers()
    const dispatch = makeDispatcher()
    const upload = new GrindUpload({
      owner: 'conn-1',
      dispatch,
      isGrindEnabled: () => true,
      verifyPrefixOwnership: () => true,
    })

    await upload.handleChunk('conn-1', {
      uploadId: 'u-idle',
      name: 'book.pdf',
      totalBytes: 8,
      totalChunks: 2,
      index: 0,
      data: Buffer.from('1234').toString('base64'),
    })
    expect(upload.hasActiveUpload()).toBe(true)

    vi.advanceTimersByTime(GRIND_UPLOAD_IDLE_TIMEOUT_MS + 10)
    expect(upload.hasActiveUpload()).toBe(false)

    // A new upload can now proceed cleanly
    const res = await upload.handleChunk('conn-1', {
      uploadId: 'u-next',
      name: 'next.pdf',
      totalBytes: 4,
      totalChunks: 1,
      index: 0,
      data: Buffer.from('5678').toString('base64'),
    })
    expect(res.status).toBe(200)
    expect(upload.hasActiveUpload()).toBe(false)
  })

  it('aborts in-flight forward, clears buffer, and clears timer when AbortSignal aborts or bridge closes', async () => {
    const clearTimeoutSpy = vi.spyOn(globalThis, 'clearTimeout')
    let capturedForwardSignal: AbortSignal | undefined
    const dispatch = makeDispatcher(async (_req, signal) => {
      capturedForwardSignal = signal
      return await new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
      })
    })

    const bridge = new GrindRouteBridge({
      dispatch,
      isGrindEnabled: () => true,
      verifyPrefixOwnership: () => true,
      owner: 'conn-abort',
    })

    // Case 1: AbortSignal aborted between chunks immediately clears buffer + idle timer
    const ac1 = new AbortController()
    await bridge.upload.handleChunk('conn-abort', {
      uploadId: 'u-between',
      name: 'doc.pdf',
      totalBytes: 8,
      totalChunks: 2,
      index: 0,
      data: Buffer.from('1234').toString('base64'),
    }, ac1.signal)
    expect(bridge.upload.hasActiveUpload()).toBe(true)
    ac1.abort()
    expect(bridge.upload.hasActiveUpload()).toBe(false)
    expect(clearTimeoutSpy).toHaveBeenCalled()

    // Case 2: Connection close (bridge.closeAll()) aborts in-flight dispatch and clears active upload
    const inFlight = bridge.call({
      method: 'POST',
      path: '/diagnostic-tutor/book/chunk',
      body: {
        uploadId: 'u-inflight',
        name: 'doc2.pdf',
        totalBytes: 4,
        totalChunks: 1,
        index: 0,
        data: Buffer.from('abcd').toString('base64'),
      },
    })
    await vi.waitFor(() => {
      expect(capturedForwardSignal).toBeDefined()
    })
    bridge.closeAll()
    await expect(inFlight).rejects.toMatchObject({ code: 'RPC_TIMEOUT' })
    expect(capturedForwardSignal?.aborted).toBe(true)
    expect(bridge.upload.hasActiveUpload()).toBe(false)
    clearTimeoutSpy.mockRestore()
  })

  it('re-verifies grindEnabled and webPrefixOwners after await boundary on final chunk forward', async () => {
    let enabled = true
    const dispatchEnabled = makeDispatcher(async () => {
      enabled = false
      return { status: 200, contentType: 'application/json', bodyBytes: jsonBytes({ ok: true }) }
    })
    const uploadToggle = new GrindUpload({
      owner: 'conn-1',
      dispatch: dispatchEnabled,
      isGrindEnabled: () => enabled,
      verifyPrefixOwnership: () => true,
    })
    await expect(uploadToggle.handleChunk('conn-1', {
      uploadId: 'u-toggle',
      name: 'a.pdf',
      totalBytes: 4,
      totalChunks: 1,
      index: 0,
      data: Buffer.from('1234').toString('base64'),
    })).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
    expect(uploadToggle.hasActiveUpload()).toBe(false)

    let owned = true
    const dispatchOwned = makeDispatcher(async () => {
      owned = false
      return { status: 200, contentType: 'application/json', bodyBytes: jsonBytes({ ok: true }) }
    })
    const uploadOwner = new GrindUpload({
      owner: 'conn-1',
      dispatch: dispatchOwned,
      isGrindEnabled: () => true,
      verifyPrefixOwnership: () => owned,
    })
    await expect(uploadOwner.handleChunk('conn-1', {
      uploadId: 'u-owner',
      name: 'b.pdf',
      totalBytes: 4,
      totalChunks: 1,
      index: 0,
      data: Buffer.from('1234').toString('base64'),
    })).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
    expect(uploadOwner.hasActiveUpload()).toBe(false)
  })
})
