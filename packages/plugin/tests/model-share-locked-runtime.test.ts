import { Context } from '@deepseek-ai/cordis'
import { LlmAdapter, LlmRuntime } from '@deepseek-ai/dsh-llm'
import { expect, it } from 'vitest'
import { ModelShareHost } from '../src/model-share/host.js'
import type { ModelShareStoreFile } from '../src/model-share/settings-store.js'

it('locked runtime refuses borrowed images, advertises text only, and still lends text', async () => {
  const ctx = new Context()
  const llm = new LlmRuntime(ctx)
  let dispatches = 0
  const model = { id: 'vision', provider: 'local-smoke', name: 'Vision', inputModalities: ['text', 'image'] as const }
  class SmokeAdapter extends LlmAdapter {
    async listModels() { return [model] }
    async resolveModel() { return model }
    async *stream() {
      dispatches++
      yield { type: 'finish', reason: { kind: 'stop' } } as const
    }
  }
  llm.registerAdapter([model.provider], new SmokeAdapter())
  const store = { read: async () => ({ host: { enabled: true, models: ['local-smoke::vision'], maxConcurrent: 1 } }) } as ModelShareStoreFile
  const host = new ModelShareHost(llm as never, store, undefined, 'borrower')
  try {
    expect(llm).not.toHaveProperty('supportsRequestAttachments')
    expect((await host.listShared('borrower')).models[0]?.inputModalities).toEqual(['text'])
    await expect(host.call('model.share.attach', {
      streamId: 'image', attachmentId: 'sha256:local', mediaType: 'image/png', data: 'AQ==',
    })).rejects.toMatchObject({ code: 'UNSUPPORTED_CONTENT' })
    await expect(host.call('model.share.open', {
      streamId: 'image', modelId: 'local-smoke::vision',
      messages: [{ role: 'user', content: [{ type: 'image', attachment: { attachmentId: 'sha256:local' } }] }],
    })).rejects.toMatchObject({ code: 'UNSUPPORTED_CONTENT' })
    expect(dispatches).toBe(0)
    expect(host.concurrencySnapshot()).toEqual({ active: 0, retained: 0, pending: 0, stagedBytes: 0 })
    await host.call('model.share.open', {
      streamId: 'text', modelId: 'local-smoke::vision', messages: [{ role: 'user', content: [{ type: 'text', text: 'test' }] }],
    })
    while (!(await host.drain('borrower', { streamId: 'text', waitMs: 100 })).finished) { /* drain */ }
    expect(dispatches).toBe(1)
  } finally {
    host.closeAll()
    await ctx.fiber.dispose()
  }
})
