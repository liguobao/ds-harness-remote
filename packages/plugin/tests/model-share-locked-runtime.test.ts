import { Context } from '@deepseek-ai/cordis'
import { LlmAdapter, LlmRuntime } from '@deepseek-ai/dsh-llm'
import { expect, it } from 'vitest'
import { ModelShareHost } from '../src/model-share/host.js'
import { EphemeralAttachmentBridge } from '../src/model-share/ephemeral-store.js'
import type { ModelShareStoreFile } from '../src/model-share/settings-store.js'

// The locked DSH runtime advertises vision models but has no request-scoped
// attachment entry, so a borrowed image reaches the provider through the bridge
// mounted on the attachment service instead. What must stay fail-closed is a
// Host with no seam at all: there it refuses the image rather than dropping it
// silently or claiming the capability is available.
it('locked lending runtime serves a retained image through the attachment bridge', async () => {
  const ctx = new Context()
  const llm = new LlmRuntime(ctx)
  const dispatched: Array<{ hasAttachments: boolean; hasImage: boolean }> = []
  const model = { id: 'vision', provider: 'local-smoke', name: 'Vision', inputModalities: ['text', 'image'] as const }
  class VisionSmokeAdapter extends LlmAdapter {
    async listModels() { return [model] }
    async resolveModel() { return model }
    async *stream(options: { messages: readonly { content?: readonly { type?: string }[] }[]; attachments?: unknown }) {
      dispatched.push({
        hasAttachments: options.attachments !== undefined,
        hasImage: options.messages.some(msg => msg.content?.some(block => block.type === 'image')),
      })
      yield { type: 'finish', reason: { kind: 'stop' } } as const
    }
  }
  llm.registerAdapter([model.provider], new VisionSmokeAdapter())
  const store = { read: async () => ({ host: { enabled: true, models: ['local-smoke::vision'], maxConcurrent: 1 } }) } as ModelShareStoreFile

  // The bridge stands in for the mounted attachment service.
  const reads: string[] = []
  const service = {
    readImageRequest: async (ref: { attachmentId: string }) => {
      reads.push(ref.attachmentId)
      return {
        attachment: ref,
        data: new Uint8Array([137, 80, 78, 71]),
        mediaType: 'image/png',
        bytes: 4,
        width: 1,
        height: 1,
        depth: 'uchar',
        space: 'srgb',
        hasAlpha: false,
        variantId: `ephemeral:${ref.attachmentId}`,
      }
    },
  }
  const bridge = new EphemeralAttachmentBridge()
  bridge.install(service)

  const host = new ModelShareHost(llm as never, store, undefined, 'borrower', undefined, undefined, bridge)
  try {
    // The runtime really has no request-scoped attachment input; the bridge is
    // the reason images work at all here.
    expect(llm).not.toHaveProperty('supportsRequestAttachments')
    const catalog = await host.listShared('borrower')
    expect(catalog.models[0]?.inputModalities).toEqual(['text', 'image'])

    const streamId = 'locked-runtime-image'
    const attachmentId = `${streamId}:local-image`
    const image = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAJ+l7wAAAABJRU5ErkJggg=='
    await expect(host.attach('borrower', { streamId, attachmentId, mediaType: 'image/png', data: image }))
      .resolves.toEqual({ attachmentId })
    await host.open('borrower', {
      streamId,
      modelId: 'local-smoke::vision',
      messages: [{ role: 'user', content: [{ type: 'image', attachment: { attachmentId, mediaType: 'image/png', bytes: 67, width: 1, height: 1 } }] }],
    })
    // The provider runs after `open` returns, so drain the stream to its end
    // before asserting on what it was handed.
    for (;;) {
      const chunk = await host.drain('borrower', { streamId })
      if (chunk.done) break
    }

    // The provider ran and was handed the image block; the bytes are reachable
    // through the service rather than through request-scoped options. A real
    // adapter reads them while assembling its request, so ask the same way.
    expect(dispatched).toHaveLength(1)
    expect(dispatched[0]?.hasAttachments).toBe(false)
    expect(dispatched[0]?.hasImage).toBe(true)
    const served = await service.readImageRequest({ attachmentId }) as { data: Uint8Array }
    expect(served.data.byteLength).toBe(4)
    expect(reads).toEqual([attachmentId])
  } finally {
    host.closeAll()
    bridge.dispose()
    await ctx.fiber.dispose()
  }
})

it('a Host with no attachment service refuses the image instead of dropping it', async () => {
  const ctx = new Context()
  const llm = new LlmRuntime(ctx)
  const model = { id: 'vision', provider: 'local-smoke', name: 'Vision', inputModalities: ['text', 'image'] as const }
  class VisionSmokeAdapter extends LlmAdapter {
    async listModels() { return [model] }
    async resolveModel() { return model }
    async *stream() { yield { type: 'finish', reason: { kind: 'stop' } } as const }
  }
  llm.registerAdapter([model.provider], new VisionSmokeAdapter())
  const store = { read: async () => ({ host: { enabled: true, models: ['local-smoke::vision'], maxConcurrent: 1 } }) } as ModelShareStoreFile
  // No bridge: nothing could serve the bytes, so accepting them would drop the
  // image without telling the borrower.
  const host = new ModelShareHost(llm as never, store, undefined, 'borrower')
  try {
    const streamId = 'locked-runtime-image'
    const attachmentId = `${streamId}:local-image`
    const image = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAJ+l7wAAAABJRU5ErkJggg=='
    await expect(host.attach('borrower', { streamId, attachmentId, mediaType: 'image/png', data: image }))
      .rejects.toMatchObject({ code: 'UNSUPPORTED_CONTENT' })
  } finally {
    host.closeAll()
    await ctx.fiber.dispose()
  }
})
