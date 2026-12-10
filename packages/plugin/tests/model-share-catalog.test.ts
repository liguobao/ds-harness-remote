import { expect, it, vi } from 'vitest'
import { BorrowerRuntime } from '../src/model-share/borrower.js'
import { REMOTE_HOST_PROVIDER_ID } from '../src/model-share/adapter.js'
import type { BorrowTransport } from '../src/model-share/index.js'
import { DEFAULT_STORE, type ModelShareStoreFile } from '../src/model-share/settings-store.js'
import type { LlmAdapter } from '@deepseek-ai/dsh-llm'

function setup() {
  const read = async () => ({ ...DEFAULT_STORE, borrower: { sources: { remote: { enabled: true } } } })
  const notify = vi.fn()
  let adapter: LlmAdapter | undefined
  const borrower = new BorrowerRuntime({
    registerAdapter(_providers, registered) {
      adapter = registered
      return Object.assign(() => undefined, { replace: notify })
    },
  }, { read } as unknown as ModelShareStoreFile)
  return { borrower, notify, adapter: () => adapter! }
}

function transport(model: { id: string; provider: string; model: string; name: string; contextWindow?: number; maxTokens?: number; reasoningEfforts?: string[]; inputModalities?: ('text' | 'image')[] }): BorrowTransport {
  return {
    hostId: 'remote',
    hostName: 'Desk',
    models: () => [],
    list: async () => ({ enabled: true, models: [model] }),
    open: async request => ({ streamId: request.streamId }),
    drain: async () => ({ chunks: [], done: true }),
    close: async () => undefined,
  }
}

it('republishes when a same-id model gains new metadata', async () => {
  const { borrower, notify, adapter } = setup()
  const base = { id: 'p::m', provider: 'p', model: 'm', name: 'Original' }
  try {
    await borrower.refresh('remote', 'Desk', transport(base))
    expect((await adapter().listModels(REMOTE_HOST_PROVIDER_ID))[0]).toMatchObject({ name: 'Desk / Original' })

    await borrower.refresh('remote', 'Desk', transport({ ...base, name: 'Original', contextWindow: 128_000, maxTokens: 8_192, inputModalities: ['text', 'image'] }))
    expect(notify).toHaveBeenCalledTimes(1)

    const current = await adapter().listModels(REMOTE_HOST_PROVIDER_ID)
    expect(current[0]).toMatchObject({
      name: 'Desk / Original',
      context: { contextWindow: 128_000 },
      defaultMaxTokens: 8_192,
      inputModalities: ['text', 'image'],
    })

    // Repeating the same catalog is not a change.
    await borrower.refresh('remote', 'Desk', transport({ ...base, name: 'Original', contextWindow: 128_000, maxTokens: 8_192, inputModalities: ['text', 'image'] }))
    expect(notify).toHaveBeenCalledTimes(1)
  } finally {
    borrower.close()
  }
})

it('republishes when only reasoning efforts change for the same model id', async () => {
  const { borrower, notify, adapter } = setup()
  const base: { id: string; provider: string; model: string; name: string; reasoningEfforts?: string[] } = { id: 'p::m', provider: 'p', model: 'm', name: 'Desk / Original' }
  try {
    await borrower.refresh('remote', 'Desk', transport(base))
    expect(notify).not.toHaveBeenCalled()

    await borrower.refresh('remote', 'Desk', transport({ ...base, reasoningEfforts: ['low', 'high'] }))
    expect(notify).toHaveBeenCalledTimes(1)
    expect((await adapter().listModels(REMOTE_HOST_PROVIDER_ID))[0]).toMatchObject({
      reasoning: { efforts: [{ id: 'low', name: 'low' }, { id: 'high', name: 'high' }] },
    })

    // Same effort ids in the same order must not republish.
    await borrower.refresh('remote', 'Desk', transport({ ...base, reasoningEfforts: ['low', 'high'] }))
    expect(notify).toHaveBeenCalledTimes(1)

    await borrower.refresh('remote', 'Desk', transport({ ...base, reasoningEfforts: ['low'] }))
    expect(notify).toHaveBeenCalledTimes(2)
    expect((await adapter().listModels(REMOTE_HOST_PROVIDER_ID))[0]).toMatchObject({
      reasoning: { efforts: [{ id: 'low', name: 'low' }] },
    })
  } finally {
    borrower.close()
  }
})

it('republishes when only the display name changes without changing the model id', async () => {
  const { borrower, notify, adapter } = setup()
  const base = { id: 'p::m', provider: 'p', model: 'm', name: 'Original' }
  try {
    await borrower.refresh('remote', 'Desk', transport(base))
    expect((await adapter().listModels(REMOTE_HOST_PROVIDER_ID))[0]).toMatchObject({ name: 'Desk / Original' })
    await borrower.refresh('remote', 'Desk', transport({ ...base, name: 'Updated' }))
    expect((await adapter().listModels(REMOTE_HOST_PROVIDER_ID))[0]).toMatchObject({ name: 'Desk / Updated' })
    expect(notify).toHaveBeenCalledTimes(1)
  } finally {
    borrower.close()
  }
})
