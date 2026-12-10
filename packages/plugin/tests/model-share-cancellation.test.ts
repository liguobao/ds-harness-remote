import { Context } from '@deepseek-ai/cordis'
import { LlmAdapter, LlmRuntime } from '@deepseek-ai/dsh-llm'
import { expect, it, vi } from 'vitest'
import { ModelShareHost, type LlmLike } from '../src/model-share/host.js'
import { RemoteModelAdapter } from '../src/model-share/adapter.js'
import { DEFAULT_STORE, type ModelShareStoreFile } from '../src/model-share/settings-store.js'
import { EphemeralAttachmentBridge } from '../src/model-share/ephemeral-store.js'
import type { GenerateOptions } from '@deepseek-ai/dsh-llm'

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>(next => { resolve = next })
  return { promise, resolve }
}

it('does not start the provider when the borrower cancels during the Host policy read', async () => {
  const entered = deferred()
  const continueRead = deferred()
  const read = async () => {
    entered.resolve()
    await continueRead.promise
    return { ...DEFAULT_STORE, host: { enabled: true, models: ['p::m'], maxConcurrent: 1 } }
  }
  const delivered = deferred()
  const acknowledge = deferred()
  const providerStartedUncancelled = vi.fn()
  const stream = vi.fn(async function* (options: Record<string, unknown>) {
    if (!(options.signal as AbortSignal).aborted) providerStartedUncancelled()
    yield { type: 'text-delta', delta: 'hi' }
  })
  const host = new ModelShareHost({ stream } as unknown as LlmLike, { read } as ModelShareStoreFile, undefined, 'local')
  const adapter = new RemoteModelAdapter({
    hostId: 'remote', hostName: 'Desk', models: () => [],
    list: async () => ({ enabled: true, models: [] }),
    open: async request => {
      try { return await host.open('local', request) }
      finally {
        delivered.resolve()
        await acknowledge.promise
      }
    },
    drain: (streamId, waitMs) => host.drain('local', { streamId, waitMs }),
    close: async streamId => { await host.close('local', { streamId }) },
  })
  const controller = new AbortController()
  try {
    const job = adapter.stream({ provider: 'remote', model: 'p::m', messages: [{}], signal: controller.signal } as GenerateOptions)[Symbol.asyncIterator]().next()
    await entered.promise
    controller.abort()
    continueRead.resolve()
    await delivered.promise
    acknowledge.resolve()
    expect((await job).value).toMatchObject({ type: 'finish', reason: { kind: 'aborted' } })
    expect(providerStartedUncancelled).not.toHaveBeenCalled()
  } finally {
    host.closeAll()
  }
})

it('a borrower abort during a delayed text open stops the Host before dispatch', async () => {
  const ctx = new Context()
  const llm = new LlmRuntime(ctx)
  let dispatches = 0
  let finishRead!: () => void
  let beginRead!: () => void
  const reading = new Promise<void>(resolve => { beginRead = resolve })
  const model = { id: 'local-model', provider: 'local-smoke', name: 'Model' }
  class TextSmokeAdapter extends LlmAdapter {
    async listModels() { return [model] }
    async resolveModel() { return model }
    async *stream() {
      dispatches++
      yield { type: 'finish', reason: { kind: 'stop' } } as const
    }
  }
  llm.registerAdapter([model.provider], new TextSmokeAdapter())
  const store = {
    read: () => new Promise(resolve => {
      finishRead = () => resolve({ host: { enabled: true, models: ['local-smoke::local-model'], maxConcurrent: 1 } })
      beginRead()
    }),
  } as unknown as ModelShareStoreFile
  const bridge = new EphemeralAttachmentBridge()
  bridge.install({ readImageRequest: async () => { throw new Error('not used') } })
  const host = new ModelShareHost(llm as never, store, undefined, 'peer-1', { active: 0 }, () => true, bridge)
  let closeCount = 0
  const adapter = new RemoteModelAdapter({
    hostId: 'lender', hostName: 'Lender', models: () => [], list: async () => ({ enabled: true, models: [] }),
    open: request => host.open('borrower', request),
    drain: async () => ({ chunks: [], done: true }),
    close: async streamId => { closeCount++; await host.close('borrower', { streamId }) },
  })
  const abort = new AbortController()
  try {
    const call = adapter.stream({
      provider: 'remote',
      model: 'local-smoke::local-model',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Hello' }] }],
      signal: abort.signal,
    })[Symbol.asyncIterator]().next()
    await reading
    abort.abort()
    expect(closeCount).toBe(1)
    finishRead()
    expect((await call).value).toMatchObject({ type: 'finish', reason: { kind: 'aborted' } })
    await new Promise(resolve => setImmediate(resolve))
    expect(dispatches).toBe(0)
    expect(closeCount).toBe(1)
  } finally {
    host.closeAll()
    await ctx.fiber.dispose()
  }
})

it('a cancelled attachment is not staged after its store read resumes', async () => {
  let finishRead!: () => void
  const store = {
    read: () => new Promise(resolve => {
      finishRead = () => resolve({ host: { enabled: true, models: ['local-smoke::vision'], maxConcurrent: 1 } })
    }),
  } as unknown as ModelShareStoreFile
  const llm = {
    supportsRequestAttachments: true,
    listProviders: () => [],
    listModels: async () => [],
    resolveModelInfo: async (_provider: string, model: string) => ({ id: model }),
    async *stream() {},
  }
  const cancelBridge = new EphemeralAttachmentBridge()
  cancelBridge.install({ readImageRequest: async () => { throw new Error('not used') } })
  const host = new ModelShareHost(llm, store, undefined, 'peer-1', { active: 0 }, () => true, cancelBridge)
  try {
    const streamId = 'cancelled-image'
    const attach = host.attach('borrower', {
      streamId,
      attachmentId: `${streamId}:local-image`,
      mediaType: 'image/png',
      data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAJ+l7wAAAABJRU5ErkJggg==',
    })
    await host.close('borrower', { streamId })
    finishRead()
    await expect(attach).rejects.toMatchObject({ code: 'CANCELLED' })
    expect(host.concurrencySnapshot()).toEqual({ active: 0, retained: 0, pending: 0, stagedBytes: 0 })
  } finally {
    host.closeAll()
  }
})
