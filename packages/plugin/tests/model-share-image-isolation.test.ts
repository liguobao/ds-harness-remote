import { expect, it, vi } from 'vitest'
import { ModelShareHost, type LlmLike, type RequestAttachmentStore } from '../src/model-share/host.js'
import type { ModelShareStoreFile } from '../src/model-share/settings-store.js'

const policy = { read: async () => ({ host: { enabled: true, models: ['p::m'], maxConcurrent: 8 } }) } as ModelShareStoreFile
const target = { width: 512, height: 512, maxImageBytes: 1024, imageTargetBytes: 1024 }
const reference = { attachmentId: 'sha256:local', mediaType: 'image/png', bytes: 1, width: 1, height: 1 }

function runtime(derive?: LlmLike['deriveRequestImage']) {
  const requests: RequestAttachmentStore[] = []
  const llm: LlmLike = {
    supportsRequestAttachments: true,
    deriveRequestImage: derive ?? (async stored => ({ data: stored.data, bytes: stored.data.byteLength, width: 1, height: 1 })),
    listProviders: () => [],
    listModels: async () => [{ id: 'm', inputModalities: ['text', 'image'] }],
    resolveModelInfo: async () => ({ id: 'm', inputModalities: ['text', 'image'] }),
    async *stream(options) {
      requests.push(options.attachments as RequestAttachmentStore)
      const signal = options.signal as AbortSignal
      await new Promise<void>(resolve => {
        if (signal.aborted) resolve()
        else signal.addEventListener('abort', () => resolve(), { once: true })
      })
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }
  return { llm, requests }
}

async function open(host: ModelShareHost, streamId: string, byte: number) {
  await host.call('model.share.attach', { streamId, attachmentId: reference.attachmentId, mediaType: 'image/png', data: Buffer.from([byte]).toString('base64') })
  await host.call('model.share.open', { streamId, modelId: 'p::m', messages: [{ role: 'user', content: [{ type: 'image', attachment: reference }] }] })
}

it('isolates identical untrusted IDs across peers and streams without replacing local image reads', async () => {
  const { llm, requests } = runtime()
  const localRead = vi.fn(async () => ({ data: new Uint8Array([9]) }))
  const service = { readImageRequest: localRead }
  // A shared global service exists, but the lending Host must never use or patch it.
  Object.assign(llm, { attachments: service })
  const a = new ModelShareHost(llm, policy, undefined, 'a')
  const b = new ModelShareHost(llm, policy, undefined, 'b')
  try {
    await open(a, 'same-stream', 1)
    await open(b, 'same-stream', 2)
    await open(a, 'other-stream', 3)
    for (const [index, store] of requests.entries()) {
      expect((await store.readImageRequest(reference, target)).data).toEqual(new Uint8Array([index + 1]))
      await expect(store.readImageRequest({ attachmentId: 'unregistered-local-id' }, target)).rejects.toMatchObject({ code: 'ATTACHMENT_NOT_FOUND' })
      expect(store.imageHostPath(reference)).toBeUndefined()
    }
    expect(service.readImageRequest).toBe(localRead)
    expect((await service.readImageRequest()).data).toEqual(new Uint8Array([9]))
    await a.call('model.share.close', { streamId: 'same-stream' })
    await expect(requests[0]!.readImageRequest(reference, target)).rejects.toThrow()
    expect((await requests[1]!.readImageRequest(reference, target)).data).toEqual(new Uint8Array([2]))
    expect((await requests[2]!.readImageRequest(reference, target)).data).toEqual(new Uint8Array([3]))
  } finally {
    a.closeAll()
    b.closeAll()
  }
})

it('requires an in-memory image encoder as well as request-scoped runtime support', async () => {
  const { llm } = runtime()
  delete llm.deriveRequestImage
  const host = new ModelShareHost(llm, policy)
  try {
    expect((await host.listShared('a')).models[0]?.inputModalities).toEqual(['text'])
    await expect(open(host, 'image', 1)).rejects.toMatchObject({ code: 'UNSUPPORTED_CONTENT' })
  } finally { host.closeAll() }
})

it('passes provider targets to the encoder and rejects oversized or inconsistent projections', async () => {
  const derive = vi.fn<LlmLike['deriveRequestImage'] & Function>(async stored => ({ data: stored.data, bytes: 1, width: 1, height: 1 }))
  const { llm, requests } = runtime(derive)
  const host = new ModelShareHost(llm, policy)
  try {
    await open(host, 'image', 1)
    const store = requests[0]!
    expect(await store.readImageRequest(reference, target)).toMatchObject({ bytes: 1, width: 1, height: 1 })
    expect(derive).toHaveBeenLastCalledWith(expect.objectContaining({ data: new Uint8Array([1]) }), target, expect.any(AbortSignal))
    const invalid = [
      { data: new Uint8Array(1025), bytes: 1025, width: 1, height: 1 },
      { data: new Uint8Array(1), bytes: 1, width: 513, height: 1 },
      { data: new Uint8Array(1), bytes: 1, width: 1, height: 513 },
      { data: new Uint8Array(1025), bytes: 1, width: 1, height: 1 },
      { data: new Uint8Array(1), bytes: 1, width: Number.NaN, height: 1 },
    ]
    for (const value of invalid) {
      derive.mockResolvedValueOnce(value)
      await expect(store.readImageRequest(reference, target)).rejects.toMatchObject({ code: 'IMAGE_REQUEST_TOO_LARGE' })
    }
    await expect(store.readImageRequest(reference, { ...target, maxImageBytes: 0 })).rejects.toMatchObject({ code: 'ATTACHMENT_PROJECTION_UNSUPPORTED' })
    const abort = new AbortController()
    abort.abort()
    await expect(store.readImageRequest(reference, target, abort.signal)).rejects.toThrow()
  } finally { host.closeAll() }
})

it('does not deliver a delayed projection after its stream is cancelled', async () => {
  let finish!: (value: Record<string, unknown>) => void
  const { llm, requests } = runtime(() => new Promise(resolve => { finish = resolve }))
  const host = new ModelShareHost(llm, policy)
  try {
    await open(host, 'image', 1)
    const read = requests[0]!.readImageRequest(reference, target)
    await host.call('model.share.close', { streamId: 'image' })
    finish({ data: new Uint8Array([1]), bytes: 1, width: 1, height: 1 })
    await expect(read).rejects.toThrow()
  } finally { host.closeAll() }
})
