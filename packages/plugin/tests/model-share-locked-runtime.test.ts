import { Context } from '@deepseek-ai/cordis'
import { LlmAdapter, LlmRuntime } from '@deepseek-ai/dsh-llm'
import { expect, it } from 'vitest'
import { ModelShareHost } from '../src/model-share/host.js'
import type { ModelShareStoreFile } from '../src/model-share/settings-store.js'

// The locked DSH runtime advertises vision models but has no request-scoped
// attachment entry. Model sharing must fail closed instead of silently
// stripping the image or claiming the capability is available.
it('locked lending runtime rejects a retained image instead of dropping it', async () => {
  const ctx = new Context()
  const llm = new LlmRuntime(ctx)
  let dispatches = 0
  const model = { id: 'vision', provider: 'local-smoke', name: 'Vision', inputModalities: ['text', 'image'] as const }
  class VisionSmokeAdapter extends LlmAdapter {
    async listModels() { return [model] }
    async resolveModel() { return model }
    async *stream() { dispatches++; yield { type: 'finish', reason: { kind: 'stop' } } as const }
  }
  llm.registerAdapter([model.provider], new VisionSmokeAdapter())
  const store = { read: async () => ({ host: { models: ['local-smoke::vision'], maxConcurrent: 1 } }) } as ModelShareStoreFile
  const host = new ModelShareHost(llm as never, store)
  try {
    expect(llm).not.toHaveProperty('supportsRequestAttachments')
    const catalog = await host.listShared('borrower')
    expect(catalog.models[0]?.inputModalities).toEqual(['text', 'image'])
    const streamId = 'locked-runtime-image'
    const attachmentId = `${streamId}:local-image`
    const image = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAJ+l7wAAAABJRU5ErkJggg=='
    await expect(host.attach('borrower', { streamId, attachmentId, mediaType: 'image/png', data: image }))
      .rejects.toMatchObject({ code: 'UNSUPPORTED_CONTENT' })
    await expect(host.open('borrower', {
      streamId,
      modelId: 'local-smoke::vision',
      messages: [{ role: 'user', content: [{ type: 'image', attachment: { attachmentId, mediaType: 'image/png', bytes: 67, width: 1, height: 1 } }] }],
    })).rejects.toMatchObject({ code: 'UNSUPPORTED_CONTENT' })
    expect(dispatches).toBe(0)
    expect(host.concurrencySnapshot()).toEqual({ active: 0, retained: 0, pending: 0, stagedBytes: 0 })
  } finally {
    host.closeAll()
    await ctx.fiber.dispose()
  }
})
