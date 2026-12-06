/**
 * [model-sharing] Policy and routing invariants for the rule-based lending
 * format (`rules: [{models}]`).
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type {
  AdapterRegistrationHandle,
  GenerateOptions,
  LlmAdapter,
  StreamChunk,
} from '@deepseek-ai/dsh-llm'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_STORE,
  ModelShareStoreFile,
  normalizeStore,
  type ModelShareStore,
} from '../src/model-share/settings-store.js'
import {
  allowedRoutes,
  grantAllows,
  parseRouteKey,
  routeKey,
  type HostLendingPolicy,
} from '../src/model-share/index.js'
import { BorrowerRuntime, modelShareSyncDue, providerIdForHost, type LlmRegistryLike } from '../src/model-share/borrower.js'
import { BorrowerCoordinator } from '../src/model-share/borrower-coordinator.js'
import { ModelShareHost, type LlmLike } from '../src/model-share/host.js'
import { RemoteModelAdapter } from '../src/model-share/adapter.js'
import { explainHostRejection } from '../src/model-share/failures.js'
import { SafeLogger } from '../src/logging.js'
import { modelShareChunkResponseSchema, type SharedModel } from '../src/model-share/protocol.js'

const directories: string[] = []

describe('borrower retry schedule', () => {
  it('retries failures after 15 seconds while successful sources wait 60 seconds', () => {
    expect(modelShareSyncDue(undefined, undefined, 0)).toBe(true)
    expect(modelShareSyncDue(0, false, 14_999)).toBe(false)
    expect(modelShareSyncDue(0, false, 15_000)).toBe(true)
    expect(modelShareSyncDue(0, true, 15_000)).toBe(false)
    expect(modelShareSyncDue(0, true, 60_000)).toBe(true)
  })
})

describe('lending revocation', () => {
  it('aborts in-flight streams and returns the concurrency slot when lending is revoked', async () => {
    const store = await temporaryStore()
    await store.write({ ...DEFAULT_STORE, host: { ...DEFAULT_STORE.host, maxConcurrent: 1, models: ['p::m'] } })
    let observed: AbortSignal | undefined
    const llm: LlmLike = {
      listProviders: () => [],
      listModels: async () => [],
      resolveModelInfo: async (_p, id) => ({ id }),
      // A provider that streams forever unless aborted: this is the reply a
      // revocation has to cut off.
      stream: async function* (options) {
        observed = options.signal as AbortSignal
        while (observed?.aborted !== true) await new Promise(resolve => setTimeout(resolve, 5))
      },
    }
    const shared = { active: 0 }
    const host = new ModelShareHost(llm, store, undefined, 'a', shared)
    try {
      await host.open('a', { modelId: 'p::m', streamId: 'stream', messages: [{}] })
      expect(host.concurrencySnapshot().active).toBe(1)

      // Revoking must abort the provider call, not just hide the catalog.
      expect(host.revokeAll()).toBe(1)
      await vi.waitFor(() => expect(observed?.aborted).toBe(true))

      // The slot is returned only once the provider actually exits, so a
      // revoked-but-still-winding-down call keeps holding its capacity.
      await vi.waitFor(() => expect(host.concurrencySnapshot().active).toBe(0))
      expect(host.concurrencySnapshot().retained).toBe(0)
      expect(host.hasActiveStreams()).toBe(false)

      // The borrower's next poll sees a clean end rather than a hang.
      const batch = await host.drain('a', { streamId: 'stream', waitMs: 0 })
      expect(batch.done).toBe(true)
      expect(batch.finished?.reason).toBe('cancelled')
    } finally {
      host.closeAll()
    }
  })

  it('revokes only the model that lost its share, leaving other streams running', async () => {
    // Policy changes must be selective: removing one model may not abort a
    // reply that is using a model which is still shared.
    const store = await temporaryStore()
    await store.write({
      ...DEFAULT_STORE,
      host: { ...DEFAULT_STORE.host, models: ['p::a', 'p::b'] },
    })
    const signals = new Map<string, AbortSignal>()
    const llm: LlmLike = {
      listProviders: () => [],
      listModels: async () => [],
      resolveModelInfo: async (_p, id) => ({ id }),
      stream: async function* (options) {
        const model = options.model as string
        const signal = options.signal as AbortSignal
        signals.set(model, signal)
        while (!signal.aborted) await new Promise(resolve => setTimeout(resolve, 5))
      },
    }
    const host = new ModelShareHost(llm, store, undefined, 'a', { active: 0 })
    try {
      await host.open('a', { modelId: 'p::a', streamId: 'sa', messages: [{}] })
      await host.open('a', { modelId: 'p::b', streamId: 'sb', messages: [{}] })
      expect(host.concurrencySnapshot().active).toBe(2)

      // Drop only p::a from the shared set.
      const revoked = host.applyPolicy({
        ...DEFAULT_STORE.host,
        models: ['p::b'],
      })
      expect(revoked).toBe(1)
      await vi.waitFor(() => expect(signals.get('a')?.aborted).toBe(true))
      // The still-shared model keeps its call alive.
      expect(signals.get('b')?.aborted).toBe(false)
      expect(host.hasActiveStreams()).toBe(true)

      // Turning lending off entirely revokes whatever is left.
      expect(host.applyPolicy({ ...DEFAULT_STORE.host, models: [] })).toBe(1)
      await vi.waitFor(() => expect(signals.get('b')?.aborted).toBe(true))
    } finally {
      host.closeAll()
    }
  })

  it('drops the host from its owner when the connection closes', async () => {
    // The registry must only hold live connections; otherwise every reconnect
    // leaks an entry that later policy passes iterate.
    const store = await temporaryStore()
    const llm: LlmLike = {
      listProviders: () => [],
      listModels: async () => [],
      resolveModelInfo: async (_p, id) => ({ id }),
      stream: async function* () { yield { type: 'finish', reason: { kind: 'stop' } } as StreamChunk },
    }
    const host = new ModelShareHost(llm, store, undefined, 'a', { active: 0 })
    let closed = 0
    host.setClosedHook(() => { closed += 1 })
    host.closeAll()
    expect(closed).toBe(1)
  })

  it('stops lending and hides the catalog when the device may not be controlled', async () => {
    const store = await temporaryStore()
    await store.write({ ...DEFAULT_STORE, host: { ...DEFAULT_STORE.host, models: ['p::m'] } })
    const stream = vi.fn(async function* (): AsyncIterable<StreamChunk> {
      yield { type: 'finish', reason: { kind: 'stop' } } as StreamChunk
    })
    const llm: LlmLike = {
      listProviders: () => [{ id: 'p', name: 'P' }],
      listModels: async () => [{ id: 'm' }],
      resolveModelInfo: async (_p, id) => ({ id }),
      stream,
    }
    let controllable = false
    const host = new ModelShareHost(llm, store, undefined, 'a', { active: 0 }, () => controllable)
    try {
      // Same gate for both surfaces: no catalog and no calls.
      await expect(host.listShared('a')).resolves.toEqual({ enabled: false, models: [] })
      await expect(host.open('a', { modelId: 'p::m', streamId: 's', messages: [{}] }))
        .rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
      expect(stream).not.toHaveBeenCalled()

      // Allowing control restores both without a restart.
      controllable = true
      await expect(host.listShared('a')).resolves.toMatchObject({ enabled: true })
      await expect(host.open('a', { modelId: 'p::m', streamId: 's2', messages: [{}] })).resolves.toEqual({ streamId: 's2' })
    } finally {
      host.closeAll()
    }
  })

  it('releases the concurrency slot once a stream finishes normally', async () => {
    const store = await temporaryStore()
    await store.write({ ...DEFAULT_STORE, host: { ...DEFAULT_STORE.host, maxConcurrent: 1, models: ['p::m'] } })
    const llm: LlmLike = {
      listProviders: () => [],
      listModels: async () => [],
      resolveModelInfo: async (_p, id) => ({ id }),
      stream: async function* () { yield { type: 'finish', reason: { kind: 'stop' } } },
    }
    const shared = { active: 0 }
    const host = new ModelShareHost(llm, store, undefined, 'a', shared)
    try {
      await host.open('a', { modelId: 'p::m', streamId: 'one', messages: [{}] })
      // Drain to completion: that is what releases a finished stream.
      await vi.waitFor(async () => {
        const batch = await host.drain('a', { streamId: 'one', waitMs: 0 })
        expect(batch.done).toBe(true)
      })
      expect(host.concurrencySnapshot().active).toBe(0)

      // With maxConcurrent=1 the slot must be reusable; a leak would throw here.
      await expect(host.open('a', { modelId: 'p::m', streamId: 'two', messages: [{}] })).resolves.toEqual({ streamId: 'two' })
    } finally {
      host.closeAll()
    }
  })
})

describe('transient catalog failures', () => {
  it('reports a partial view when a provider catalog cannot be read', async () => {
    const store = await temporaryStore()
    await store.write({
      ...DEFAULT_STORE,
      host: { ...DEFAULT_STORE.host, models: ['broken::m'] },
    })
    const llm: LlmLike = {
      listProviders: () => [],
      // The shared provider is the one that fails.
      listModels: async () => { throw new Error('provider unavailable') },
      resolveModelInfo: async (_p, id) => ({ id }),
      stream: async function* () { yield { type: 'finish', reason: { kind: 'stop' } } as StreamChunk },
    }
    const host = new ModelShareHost(llm, store, undefined, 'a')
    const view = await host.listShared('a')
    // An unreadable catalog is not the same as "nothing is shared": the view is
    // flagged so the borrower keeps its provider and any live stream.
    expect(view).toMatchObject({ enabled: true, models: [], incomplete: true })
    host.closeAll()
  })

  it('omits the flag when every catalog was read', async () => {
    const store = await temporaryStore()
    await store.write({
      ...DEFAULT_STORE,
      host: { ...DEFAULT_STORE.host, models: ['p::m'] },
    })
    const llm: LlmLike = {
      listProviders: () => [],
      listModels: async () => [{ id: 'm' }],
      resolveModelInfo: async (_p, id) => ({ id }),
      stream: async function* () { yield { type: 'finish', reason: { kind: 'stop' } } as StreamChunk },
    }
    const host = new ModelShareHost(llm, store, undefined, 'a')
    expect(await host.listShared('a')).toEqual({
      enabled: true,
      models: [expect.objectContaining({ id: 'p::m' })],
    })
    host.closeAll()
  })

  it('keeps the whole catalog when only one provider fails, then applies the complete answer', async () => {
    // The Host shares two providers; one catalog read fails. The partial answer
    // must not shrink the picker — that would look like the Host stopped
    // sharing the failed provider's models — and a running stream must survive.
    const store = await temporaryStore()
    await store.update(current => ({
      ...current,
      borrower: { sources: { 'host-1': { enabled: true, models: [] } } },
    }))
    const adapters: LlmAdapter[] = []
    const llm: LlmRegistryLike = {
      registerAdapter: (_providers, adapter) => {
        adapters.push(adapter)
        const handle = (() => undefined) as AdapterRegistrationHandle
        handle.replace = () => undefined
        return handle
      },
    }
    const borrower = new BorrowerRuntime(llm, store)
    const release = vi.fn()
    const bothProviders: SharedModel[] = [
      { id: 'a::m1', provider: 'a', model: 'm1', name: 'A1' },
      { id: 'b::m2', provider: 'b', model: 'm2', name: 'B2' },
    ]
    let view: { enabled: boolean; models: readonly SharedModel[]; incomplete?: boolean } = { enabled: true, models: bothProviders }
    let finishDrain!: (value: { chunks: StreamChunk[]; done: boolean; finished: { reason: string } }) => void
    const transport = {
      hostId: 'host-1',
      hostName: 'DESK-TEST',
      list: async () => view,
      open: async (request: { streamId: string }) => ({ streamId: request.streamId }),
      drain: () => new Promise<{ chunks: StreamChunk[]; done: boolean; finished: { reason: string } }>(resolve => { finishDrain = resolve }),
      close: async () => undefined,
      release,
    }
    try {
      await borrower.refresh('host-1', 'DESK-TEST', transport)
      const adapter = adapters[0] as LlmAdapter
      expect(await adapter.listModels('remote')).toHaveLength(2)

      // Start a reply and hold it open.
      const iterator = adapter.stream({ provider: 'remote', model: 'a::m1', messages: [{}] } as unknown as GenerateOptions)[Symbol.asyncIterator]()
      const first = iterator.next()
      await vi.waitFor(() => expect(finishDrain).toBeTypeOf('function'))

      // Provider b's catalog fails: the Host still lists a::m1 but flags the view.
      view = { enabled: true, models: [bothProviders[0]!], incomplete: true }
      await borrower.refresh('host-1', 'DESK-TEST', transport)
      // The picker keeps both models — nothing was actually withdrawn.
      expect((await adapter.listModels('remote')).map(model => model.id)).toEqual(['a::m1', 'b::m2'])
      expect(release).not.toHaveBeenCalled()

      // The in-flight reply is unaffected.
      finishDrain({ chunks: [{ type: 'finish', reason: { kind: 'stop' } } as StreamChunk], done: true, finished: { reason: 'stop' } })
      await first

      // Recovery: a complete answer now removes b::m2 because the Host really
      // stopped sharing it.
      view = { enabled: true, models: [bothProviders[0]!] }
      await borrower.refresh('host-1', 'DESK-TEST', transport)
      expect((await adapter.listModels('remote')).map(model => model.id)).toEqual(['a::m1'])
    } finally {
      borrower.close()
    }
  })

  it('still withdraws when the Host definitively shares nothing', async () => {
    const store = await temporaryStore()
    await store.update(current => ({
      ...current,
      borrower: { sources: { 'host-1': { enabled: true, models: [] } } },
    }))
    const adapters: LlmAdapter[] = []
    const borrower = new BorrowerRuntime({
      registerAdapter: (_providers, adapter) => {
        adapters.push(adapter)
        const handle = (() => undefined) as AdapterRegistrationHandle
        handle.replace = () => undefined
        return handle
      },
    }, store)
    const release = vi.fn()
    let view: { enabled: boolean; models: readonly SharedModel[]; incomplete?: boolean } = {
      enabled: true,
      models: [{ id: 'p::m', provider: 'p', model: 'm', name: 'M' }],
    }
    const transport = {
      hostId: 'host-1', hostName: 'DESK-TEST', list: async () => view,
      open: async (request: { streamId: string }) => ({ streamId: request.streamId }),
      drain: async () => ({ chunks: [], done: true }), close: async () => undefined, release,
    }
    try {
      await borrower.refresh('host-1', 'DESK-TEST', transport)
      // A complete, empty answer is a real withdrawal, not a transient failure.
      view = { enabled: true, models: [] }
      await borrower.refresh('host-1', 'DESK-TEST', transport)
      expect(borrower.describeBorrower()[0]?.outcome).toBe('no-models')
      expect(release).toHaveBeenCalled()
    } finally {
      borrower.close()
    }
  })

  it('keeps the provider and its connection when the catalog read fails', async () => {
    // A transient list failure during a periodic sync must not withdraw the
    // provider: doing so releases the connection carrying a live reply.
    const store = await temporaryStore()
    await store.update(current => ({
      ...current,
      borrower: { sources: { 'host-1': { enabled: true, models: [] } } },
    }))
    const adapters: LlmAdapter[] = []
    const llm: LlmRegistryLike = {
      registerAdapter: (_providers, adapter) => {
        adapters.push(adapter)
        const handle = (() => undefined) as AdapterRegistrationHandle
        handle.replace = () => undefined
        return handle
      },
    }
    const borrower = new BorrowerRuntime(llm, store)
    const release = vi.fn()
    let healthy = true
    const transport = {
      hostId: 'host-1',
      hostName: 'DESK-TEST',
      list: async () => healthy
        ? { enabled: true, models: [{ id: 'p::m', provider: 'p', model: 'm', name: 'M' }] }
        : { enabled: true, models: [], incomplete: true },
      open: async (request: { streamId: string }) => ({ streamId: request.streamId }),
      drain: async () => ({ chunks: [], done: true }),
      close: async () => undefined,
      release,
    }
    try {
      await borrower.refresh('host-1', 'DESK-TEST', transport)
      expect(borrower.describeBorrower()[0]?.outcome).toBe('registered')
      expect(adapters).toHaveLength(1)

      // Catalog read fails: state stays registered, connection is untouched.
      healthy = false
      await borrower.refresh('host-1', 'DESK-TEST', transport)
      expect(borrower.describeBorrower()[0]?.outcome).toBe('registered')
      expect(release).not.toHaveBeenCalled()
      expect(borrower.activeHosts()).toEqual(['host-1'])

      // A definitive empty answer still withdraws.
      await borrower.refresh('host-1', 'DESK-TEST', { ...transport, list: async () => ({ enabled: true, models: [] }) })
      expect(borrower.describeBorrower()[0]?.outcome).toBe('no-models')
      expect(release).toHaveBeenCalled()
    } finally {
      borrower.close()
    }
  })
})

describe('renaming a borrow source', () => {
  it('updates the provider label without replacing the live connection', async () => {
    // A display-name edit must not abort a reply: the transport (and therefore
    // the connection carrying the stream) has to survive the rename.
    const store = await temporaryStore()
    await store.update(current => ({
      ...current,
      borrower: { sources: { 'host-1': { enabled: true, models: [], hostName: 'Old Name' } } },
    }))
    const adapters: LlmAdapter[] = []
    const llm: LlmRegistryLike = {
      registerAdapter: (_providers, adapter) => {
        adapters.push(adapter)
        const handle = (() => undefined) as AdapterRegistrationHandle
        handle.replace = () => undefined
        return handle
      },
    }
    const borrower = new BorrowerRuntime(llm, store)
    const release = vi.fn()
    let finishDrain!: (value: { chunks: StreamChunk[]; done: boolean; finished: { reason: string } }) => void
    const transport = {
      hostId: 'host-1',
      hostName: 'Old Name',
      list: async () => ({ enabled: true, models: [{ id: 'p::m', provider: 'p', model: 'm', name: 'M' }] }),
      open: async (request: { streamId: string }) => ({ streamId: request.streamId }),
      drain: () => new Promise<{ chunks: StreamChunk[]; done: boolean; finished: { reason: string } }>(resolve => { finishDrain = resolve }),
      close: async () => undefined,
      release,
    }
    try {
      await borrower.refresh('host-1', 'Old Name', transport)
      const adapter = adapters[0] as LlmAdapter
      const options = { provider: 'remote', model: 'p::m', messages: [{}] } as unknown as GenerateOptions

      // Start a stream and hold it open.
      const iterator = adapter.stream(options)[Symbol.asyncIterator]()
      const first = iterator.next()
      await vi.waitFor(() => expect(finishDrain).toBeTypeOf('function'))

      // Rename while the stream is running.
      await borrower.refresh('host-1', 'New Name', transport)
      expect(release).not.toHaveBeenCalled()
      // The adapter reports the new label immediately.
      expect(adapter.providerInfo('remote')).toMatchObject({ name: 'New Name' })

      // The in-flight stream still completes normally.
      finishDrain({ chunks: [{ type: 'finish', reason: { kind: 'stop' } } as StreamChunk], done: true, finished: { reason: 'stop' } })
      await first
    } finally {
      borrower.close()
    }
  })

  it('does not recreate the transport when only the display name changes', async () => {
    // This is the path that actually broke: the coordinator compared the
    // transport's cached name and released the old one, closing the connection
    // under a running reply.
    const store = await temporaryStore()
    await store.update(current => ({
      ...current,
      borrower: { sources: { 'host-1': { enabled: true, models: [], hostName: 'Old Name' } } },
    }))
    const released = vi.fn()
    const created: string[] = []
    const coordinator = new BorrowerCoordinator({
      llm: {
        registerAdapter: () => {
          const handle = (() => undefined) as AdapterRegistrationHandle
          handle.replace = () => undefined
          return handle
        },
      },
      store,
      client: {
        createModelShareTransport: (_hostId, hostName) => {
          created.push(hostName)
          return {
            hostId: 'host-1',
            hostName,
            models: () => [],
            list: async () => ({ enabled: true, models: [{ id: 'p::m', provider: 'p', model: 'm', name: 'M' }] }),
            open: async (request: { streamId: string }) => ({ streamId: request.streamId }),
            drain: async () => ({ chunks: [], done: true }),
            close: async () => undefined,
            release: released,
          }
        },
      },
      applyLendingPolicy: () => 0,
      isClosed: () => false,
    })
    try {
      await coordinator.resync()
      expect(created).toEqual(['Old Name'])

      // Rename in the store, then resync.
      await store.update(current => ({
        ...current,
        borrower: { sources: { 'host-1': { enabled: true, models: [], hostName: 'New Name' } } },
      }))
      await coordinator.resync()

      // Same transport reused: no second create, and the live connection was
      // never released.
      expect(created).toEqual(['Old Name'])
      expect(released).not.toHaveBeenCalled()
    } finally {
      coordinator.close()
    }
  })
})

describe('image attachment registration', () => {
  /** An adapter whose transport records what it was asked to register and open. */
  function adapterWith(copyImage?: (ref: { attachmentId: string }, streamId: string) => Promise<{ attachmentId: string; bytes?: number }>) {
    const opened: Array<{ streamId: string; messages: unknown[] }> = []
    const registered: Array<{ streamId: string; attachmentId: string }> = []
    const transport = {
      hostId: 'host-1',
      hostName: 'Desk',
      models: () => [{ id: 'p::m', provider: 'p', model: 'm', name: 'M' }],
      list: async () => ({ enabled: true, models: [] }),
      ...(copyImage === undefined ? {} : {
        copyImage: async (ref: { attachmentId: string }, streamId: string) => {
          registered.push({ streamId, attachmentId: ref.attachmentId })
          return copyImage(ref, streamId)
        },
      }),
      open: async (request: { streamId: string; messages: unknown[] }) => {
        opened.push({ streamId: request.streamId, messages: request.messages })
        return { streamId: request.streamId }
      },
      drain: async () => ({ chunks: [{ type: 'finish', reason: { kind: 'stop' } } as StreamChunk], done: true, finished: { reason: 'stop' } }),
      close: async () => undefined,
    }
    return { adapter: new RemoteModelAdapter(transport as never), opened, registered }
  }

  const imageMessage = (attachmentId: string, offloaded?: boolean) => ({
    role: 'user',
    content: [{ type: 'image', attachment: { attachmentId, mediaType: 'image/png', bytes: 10, width: 1, height: 1 }, ...(offloaded === true ? { offloaded: true } : {}) }],
  })

  it('reaches copyImage through the real registration path', async () => {
    // Constructing an adapter by hand is not enough: the capability has to
    // survive `BorrowerRuntime.refresh` → bound transport → registered adapter,
    // which is where it was previously dropped.
    const store = await temporaryStore()
    await store.update(current => ({
      ...current,
      borrower: { sources: { 'host-1': { enabled: true } } },
    }))
    const adapters: LlmAdapter[] = []
    const llm: LlmRegistryLike = {
      registerAdapter: (_providers, adapter) => {
        adapters.push(adapter)
        const handle = (() => undefined) as AdapterRegistrationHandle
        handle.replace = () => undefined
        return handle
      },
    }
    const borrower = new BorrowerRuntime(llm, store)
    const bound: string[] = []
    const transport = {
      hostId: 'host-1',
      hostName: 'DESK-TEST',
      list: async () => ({ enabled: true, models: [{ id: 'p::m', provider: 'p', model: 'm', name: 'M' }] }),
      copyImage: async (ref: { attachmentId: string }, streamId: string) => {
        bound.push(`${streamId.split(':')[0]}|${ref.attachmentId}`)
        return { attachmentId: `${streamId}:${ref.attachmentId}`, bytes: 10 }
      },
      open: async (request: { streamId: string }) => ({ streamId: request.streamId }),
      drain: async () => ({ chunks: [], done: true, finished: { reason: 'stop' } }),
      close: async () => undefined,
      release: vi.fn(),
    }
    await borrower.refresh('host-1', 'DESK-TEST', transport)
    for await (const _chunk of (adapters[0] as LlmAdapter).stream({
      provider: 'remote', model: 'p::m', messages: [imageMessage('sha256:local')],
    } as never)) { /* drain */ }
    expect(bound).toHaveLength(1)
    expect(bound[0]).toMatch(/^ms-[0-9a-f-]+\|sha256:local$/)
  })

  it('cites the stream-qualified id the Host will resolve', async () => {
    const { adapter, opened, registered } = adapterWith(async (ref, streamId) => ({
      attachmentId: `${streamId}:${ref.attachmentId}`,
      bytes: 10,
    }))
    for await (const _chunk of adapter.stream({
      provider: 'remote', model: 'p::m', messages: [imageMessage('sha256:local')],
    } as never)) { /* drain */ }

    expect(registered).toHaveLength(1)
    const sent = opened[0]!.messages as Array<{ content: Array<{ attachment: { attachmentId: string } }> }>
    // The id now carries its stream, so two borrowed calls cannot collide.
    expect(sent[0]!.content[0]!.attachment.attachmentId).toBe(`${registered[0]!.streamId}:sha256:local`)
    // The caller's own messages are not mutated.
    expect((imageMessage('sha256:local').content[0] as { attachment: { attachmentId: string } }).attachment.attachmentId).toBe('sha256:local')
  })

  it('sends one attachment once even when it appears in several turns', async () => {
    const { adapter, registered } = adapterWith(async (ref, streamId) => ({
      attachmentId: `${streamId}:${ref.attachmentId}`,
      bytes: 10,
    }))
    const messages = [imageMessage('sha256:local'), imageMessage('sha256:local')]
    for await (const _chunk of adapter.stream({ provider: 'remote', model: 'p::m', messages } as never)) { /* drain */ }
    // Per-call dedupe: the same picture in this request travels once.
    expect(registered).toHaveLength(1)
  })

  it('registers the same attachment again on a later call', async () => {
    // Nothing is cached across calls: the Host forgets a stream's bytes when it
    // ends, so the next call must send its pictures again.
    const { adapter, registered } = adapterWith(async (ref, streamId) => ({
      attachmentId: `${streamId}:${ref.attachmentId}`,
      bytes: 10,
    }))
    for (const _round of [0, 1]) {
      for await (const _chunk of adapter.stream({
        provider: 'remote', model: 'p::m', messages: [imageMessage('sha256:local')],
      } as never)) { /* drain */ }
    }
    expect(registered).toHaveLength(2)
    expect(registered[0]!.streamId).not.toBe(registered[1]!.streamId)
  })

  it('skips blocks upstream already offloaded', async () => {
    const { adapter, registered } = adapterWith(async (ref, streamId) => ({
      attachmentId: `${streamId}:${ref.attachmentId}`,
      bytes: 10,
    }))
    for await (const _chunk of adapter.stream({
      provider: 'remote', model: 'p::m', messages: [imageMessage('sha256:gone', true)],
    } as never)) { /* drain */ }
    // An offloaded block carries no bytes the provider would read.
    expect(registered).toEqual([])
  })

  it('sends images for a route that accepts them', async () => {
    // A vision route keeps its image blocks intact, so the bytes really travel.
    const { adapter, registered, opened } = adapterWith(async (ref, streamId) => ({
      attachmentId: `${streamId}:${ref.attachmentId}`,
      bytes: 10,
    }))
    for await (const _chunk of adapter.stream({
      provider: 'remote', model: 'p::m', messages: [imageMessage('sha256:picture')],
    } as never)) { /* drain */ }

    expect(registered).toHaveLength(1)
    const sent = opened[0]!.messages as Array<{ content: Array<{ type: string }> }>
    expect(sent[0]!.content[0]!.type).toBe('image')
  })

  it('does not register bytes for a text-only route', async () => {
    // `LlmRuntime` replaces every image with `textOnlyImageText` before this
    // adapter runs when the route lacks the `image` modality, so no image block
    // survives to be sent. That matches what the same model does locally: a
    // borrowed call behaves exactly like a local one here, rather than inventing
    // a refusal the local path does not have.
    const { adapter, registered } = adapterWith(async (ref, streamId) => ({
      attachmentId: `${streamId}:${ref.attachmentId}`,
      bytes: 10,
    }))
    // The projected form: a text block in place of the image.
    const projected = {
      role: 'user',
      content: [{ type: 'text', text: '[image omitted because this model accepts text only; attachment sha256:picture]' }],
    }
    for await (const _chunk of adapter.stream({
      provider: 'remote', model: 'p::m', messages: [projected],
    } as never)) { /* drain */ }

    expect(registered).toEqual([])
  })

  it('re-sends a picture the next turn still needs', async () => {
    // Nothing is cached across calls: the Host forgets a stream's bytes when it
    // ends, so a picture retained in history is registered again next turn. A
    // stream-scoped store makes that unavoidable, and the alternative — keeping
    // it on the Host — is exactly what this design forbids.
    const { adapter, registered } = adapterWith(async (ref, streamId) => ({
      attachmentId: `${streamId}:${ref.attachmentId}`,
      bytes: 10,
    }))
    const turn = [imageMessage('sha256:kept')]
    for (const _round of [0, 1]) {
      for await (const _chunk of adapter.stream({
        provider: 'remote', model: 'p::m', messages: turn,
      } as never)) { /* drain */ }
    }
    expect(registered).toHaveLength(2)
    // Distinct streams, so the Host never resolves one call's bytes in another.
    expect(registered[0]!.streamId).not.toBe(registered[1]!.streamId)
  })

  it('bounds the bytes of one call', async () => {
    const { adapter } = adapterWith(async (ref, streamId) => ({
      attachmentId: `${streamId}:${ref.attachmentId}`,
      bytes: 11 * 1024 * 1024,
    }))
    const messages = [imageMessage('sha256:a'), imageMessage('sha256:b'), imageMessage('sha256:c')]
    const chunks: StreamChunk[] = []
    for await (const chunk of adapter.stream({ provider: 'remote', model: 'p::m', messages } as never)) chunks.push(chunk)
    // The call fails rather than dropping pictures, so nobody believes an image
    // was seen when it was not.
    expect(chunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'error' } })
  })
})

describe('host image intake', () => {
  const png = Buffer.from('89504e470d0a1a0a', 'hex').toString('base64')

  function hostWith(allowed = true, sharing = { models: ['p::m'] }) {
    const llm: LlmLike = {
      listProviders: () => [],
      listModels: async () => [],
      resolveModelInfo: async (_p, id) => ({ id }),
      stream: async function* () { yield { type: 'finish', reason: { kind: 'stop' } } as StreamChunk },
    }
    const policy = { ...DEFAULT_STORE, host: { ...DEFAULT_STORE.host, ...sharing } }
    return new ModelShareHost(llm, { read: async () => policy } as never, undefined, 'a', { active: 0 }, () => allowed)
  }

  it('registers bytes under the stream and echoes the borrower id back', async () => {
    const host = hostWith()
    await expect(host.attach('a', { streamId: 's1', attachmentId: 'ms-1:sha256:local', mediaType: 'image/png', data: png }))
      .resolves.toEqual({ attachmentId: 'ms-1:sha256:local' })
    host.closeAll()
  })

  it('refuses an image for a stream that belongs to another device', async () => {
    const host = hostWith()
    await host.attach('a', { streamId: 's1', attachmentId: 'ms-1:x', mediaType: 'image/png', data: png })
    await expect(host.attach('b', { streamId: 's1', attachmentId: 'ms-1:y', mediaType: 'image/png', data: png }))
      .rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
    host.closeAll()
  })

  it('refuses while sharing is off', async () => {
    const host = hostWith(true, { models: [] })
    await expect(host.attach('a', { streamId: 's1', attachmentId: 'k', mediaType: 'image/png', data: png }))
      .rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
  })

  it('refuses while remote control is off', async () => {
    const host = hostWith(false)
    await expect(host.attach('a', { streamId: 's1', attachmentId: 'k', mediaType: 'image/png', data: png }))
      .rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
  })

  it('bounds the bytes one stream may hold', async () => {
    // The registry is per connection but the budget is per call: one stream
    // cannot exceed it no matter how many attaches it sends.
    const host = hostWith()
    // Under the 12 MiB per-image limit, over it only when three are combined.
    const big = Buffer.alloc(7 * 1024 * 1024, 1).toString('base64')
    await host.attach('a', { streamId: 's1', attachmentId: 'ms-1:a', mediaType: 'image/png', data: big })
    await host.attach('a', { streamId: 's1', attachmentId: 'ms-1:b', mediaType: 'image/png', data: big })
    await expect(host.attach('a', { streamId: 's1', attachmentId: 'ms-1:c', mediaType: 'image/png', data: big }))
      .rejects.toMatchObject({ code: 'RATE_LIMITED' })
    host.closeAll()
  })

  it('lets two streams hold their own budgets independently', async () => {
    // Separate streams are separate calls, so one filling its budget must not
    // deny another.
    const host = hostWith()
    // Under the 12 MiB per-image limit, over it only when three are combined.
    const big = Buffer.alloc(7 * 1024 * 1024, 1).toString('base64')
    await host.attach('a', { streamId: 's1', attachmentId: 'ms-1:a', mediaType: 'image/png', data: big })
    await expect(host.attach('b', { streamId: 's2', attachmentId: 'ms-2:a', mediaType: 'image/png', data: big }))
      .resolves.toBeDefined()
    host.closeAll()
  })

  it('refuses an empty image at the protocol boundary', async () => {
    // `data` has a minimum length in the schema, so an empty payload is rejected
    // before it can be registered: nothing to hold, nothing to resolve.
    const host = hostWith()
    await expect(host.attach('a', { streamId: 's1', attachmentId: 'k', mediaType: 'image/png', data: '' }))
      .rejects.toThrow()
  })
})

describe('lending concurrency', () => {
  it('expires an unread stream without releasing a still-running provider slot', async () => {
    const store = await temporaryStore()
    await store.write({ ...DEFAULT_STORE, host: { ...DEFAULT_STORE.host, maxConcurrent: 1, models: ['p::m'] } })
    let finish!: () => void
    const stopped = new Promise<void>(resolve => { finish = resolve })
    let signal: AbortSignal | undefined
    const llm: LlmLike = { listProviders: () => [], listModels: async () => [], resolveModelInfo: async (_p, id) => ({ id }), stream: async function* (options) { signal = options.signal as AbortSignal; await stopped } }
    const shared: { active: number; retained?: number } = { active: 0 }
    const host = new ModelShareHost(llm, store, undefined, 'a', shared)
    vi.useFakeTimers()
    try {
      await host.open('a', { modelId: 'p::m', streamId: 'stream', messages: [{}] })
      await vi.advanceTimersByTimeAsync(60_000)
      expect(signal?.aborted).toBe(true)
      expect(shared.retained).toBe(0)
      expect(shared.active).toBe(1)
      finish()
      await vi.advanceTimersByTimeAsync(0)
      expect(shared.active).toBe(0)
    } finally {
      host.closeAll()
      vi.useRealTimers()
    }
  })
  it('cancels a pending open before provider invocation', async () => {
    let finishRead!: (value: ModelShareStore) => void
    const read = vi.fn(() => new Promise<ModelShareStore>(resolve => { finishRead = resolve }))
    const invoke = vi.fn(async function* () {})
    const llm: LlmLike = { listProviders: () => [], listModels: async () => [], resolveModelInfo: async (_p, id) => ({ id }), stream: invoke }
    const host = new ModelShareHost(llm, { read } as unknown as ModelShareStoreFile, undefined, 'a')
    const opening = host.open('a', { modelId: 'p::m', streamId: 'stream', messages: [{}] })
    const rejected = expect(opening).rejects.toMatchObject({ code: 'CANCELLED' })
    await host.close('a', { streamId: 'stream' })
    finishRead({ ...DEFAULT_STORE, host: { ...DEFAULT_STORE.host, models: ['p::m'] } })
    await rejected
    expect(invoke).not.toHaveBeenCalled()
  })
  it('bounds completed unread streams across connections until they are drained', async () => {
    const store = await temporaryStore()
    await store.write({ ...DEFAULT_STORE, host: { ...DEFAULT_STORE.host, maxConcurrent: 1, models: ['p::m'] } })
    const llm: LlmLike = { listProviders: () => [], listModels: async () => [], resolveModelInfo: async (_p, id) => ({ id }), stream: async function* () {} }
    const shared: { active: number; retained?: number } = { active: 0 }
    const first = new ModelShareHost(llm, store, undefined, 'a', shared)
    const second = new ModelShareHost(llm, store, undefined, 'b', shared)
    for (let i = 0; i < 32; i++) {
      await first.open('a', { modelId: 'p::m', streamId: `stream-${i}`, messages: [{}] })
      await vi.waitFor(() => expect(shared.active).toBe(0))
    }
    const request = { modelId: 'p::m', streamId: 'next', messages: [{}] }
    await expect(second.open('b', request)).rejects.toMatchObject({ code: 'RATE_LIMITED' })
    await first.drain('a', { streamId: 'stream-0' })
    await expect(second.open('b', request)).resolves.toEqual({ streamId: 'next' })
    first.closeAll()
    second.closeAll()
  })
  it('keeps a shared slot until a cancelled provider actually exits', async () => {
    const store = await temporaryStore()
    await store.write({ ...DEFAULT_STORE, host: { ...DEFAULT_STORE.host, maxConcurrent: 1, models: ['p::m'] } })
    let complete!: () => void
    const stopped = new Promise<void>(resolve => { complete = resolve })
    const llm: LlmLike = {
      listProviders: () => [],
      listModels: async () => [],
      resolveModelInfo: async (_provider, model) => ({ id: model }),
      stream: async function* () { await stopped },
    }
    const concurrency = { active: 0 }
    const first = new ModelShareHost(llm, store, undefined, 'a', concurrency)
    const second = new ModelShareHost(llm, store, undefined, 'b', concurrency)
    const request = { modelId: 'p::m', streamId: 'one', messages: [{}] }
    await first.open('a', request)
    await expect(second.open('b', { ...request, streamId: 'two' })).rejects.toMatchObject({ code: 'RATE_LIMITED' })
    first.closeAll()
    await expect(second.open('b', { ...request, streamId: 'two' })).rejects.toMatchObject({ code: 'RATE_LIMITED' })
    complete()
    await vi.waitFor(() => expect(concurrency.active).toBe(0))
    await expect(second.open('b', { ...request, streamId: 'two' })).resolves.toEqual({ streamId: 'two' })
    second.closeAll()
  })
})

describe('provider failure forwarding', () => {
  it.each(['finish', 'throw'] as const)('forwards the provider failure on %s', async mode => {
    // A borrowed call must fail the way a local one does: the provider's own
    // code and message reach the borrower unchanged.
    const store = await temporaryStore()
    await store.write({ ...DEFAULT_STORE, host: { ...DEFAULT_STORE.host, models: ['p::m'] } })
    const llm: LlmLike = {
      listProviders: () => [],
      listModels: async () => [],
      resolveModelInfo: async (_provider, model) => ({ id: model }),
      stream: async function* () {
        if (mode === 'throw') throw Object.assign(new Error('quota exceeded for this account'), { code: 'QUOTA_EXCEEDED' })
        yield { type: 'finish', reason: { kind: 'error', failure: { code: 'QUOTA_EXCEEDED', message: 'quota exceeded for this account' } } }
      },
    }
    const host = new ModelShareHost(llm, store, undefined, 'a')
    const adapter = new RemoteModelAdapter({
      hostId: 'a', hostName: 'Desk', models: () => [], list: async () => ({ enabled: true, models: [] }),
      open: async request => host.open('a', request),
      drain: async (streamId, waitMs) => host.drain('a', { streamId, waitMs }),
      close: async streamId => { await host.close('a', { streamId }) },
    })
    const chunks: StreamChunk[] = []
    for await (const chunk of adapter.stream({ provider: 'remote', model: 'p::m', messages: [{}] } as unknown as GenerateOptions)) chunks.push(chunk)

    const finishes = chunks.filter(chunk => chunk.type === 'finish')
    // Exactly one terminal result, no matter which path produced it.
    expect(finishes).toHaveLength(1)
    expect(finishes[0]).toMatchObject({
      type: 'finish',
      reason: { kind: 'error', failure: { code: 'QUOTA_EXCEEDED', message: 'quota exceeded for this account' } },
    })
    host.closeAll()
  })

  it('forwards the structured failure fields DSH acts on', async () => {
    // `IMAGE_OFFLOAD_REQUIRED` + `offloadImages` drives automatic image
    // offload and retry on the borrowing side; `providerRetryAfterMs` drives
    // backoff; `status` and `requestId` are diagnostics. Dropping any of them
    // makes a borrowed call behave differently from a local one.
    const store = await temporaryStore()
    await store.write({ ...DEFAULT_STORE, host: { ...DEFAULT_STORE.host, models: ['p::m'] } })
    const providerFailure = {
      code: 'IMAGE_OFFLOAD_REQUIRED',
      message: 'retained images exceed the route budget; 2 more occurrence(s) must be offloaded.',
      status: 413,
      providerRetryAfterMs: 1500,
      requestId: 'req-abc-123',
      offloadImages: 2,
    }
    const llm: LlmLike = {
      listProviders: () => [],
      listModels: async () => [],
      resolveModelInfo: async (_provider, model) => ({ id: model }),
      stream: async function* () {
        // `requestId` is a branded type in the runtime; the value is what
        // matters across the wire.
        yield { type: 'finish', reason: { kind: 'error', failure: providerFailure } } as StreamChunk
      },
    }
    const host = new ModelShareHost(llm, store, undefined, 'a')
    // Read the raw `model.share.chunk` response: `finished.failure` is the
    // summary a consumer may use instead of scanning `chunks`, and it must
    // carry the same fields.
    await host.open('a', { modelId: 'p::m', streamId: 'fd', messages: [{}] })
    const batch = await host.drain('a', { streamId: 'fd', waitMs: 1000 })
    expect(batch.finished).toMatchObject({ reason: 'error', failure: providerFailure })
    // ...and the chunk the borrower's iterator reads agrees with it.
    const chunkFailure = (batch.chunks.at(0) as { reason?: { failure?: unknown } }).reason?.failure
    expect(chunkFailure).toEqual(batch.finished?.failure)

    const adapter = new RemoteModelAdapter({
      hostId: 'a', hostName: 'Desk', models: () => [], list: async () => ({ enabled: true, models: [] }),
      open: async request => host.open('a', request),
      drain: async (streamId, waitMs) => host.drain('a', { streamId, waitMs }),
      close: async streamId => { await host.close('a', { streamId }) },
    })
    const chunks: StreamChunk[] = []
    for await (const chunk of adapter.stream({ provider: 'remote', model: 'p::m', messages: [{}] } as unknown as GenerateOptions)) chunks.push(chunk)

    const finishes = chunks.filter(chunk => chunk.type === 'finish')
    expect(finishes).toHaveLength(1)
    // Every field arrives intact, so the borrower can run the same recovery.
    expect(finishes[0]).toMatchObject({
      type: 'finish',
      reason: { kind: 'error', failure: providerFailure },
    })
    host.closeAll()
  })

  it('forwards the structured fields when the provider throws', async () => {
    const store = await temporaryStore()
    await store.write({ ...DEFAULT_STORE, host: { ...DEFAULT_STORE.host, models: ['p::m'] } })
    const llm: LlmLike = {
      listProviders: () => [],
      listModels: async () => [],
      resolveModelInfo: async (_provider, model) => ({ id: model }),
      stream: async function* () {
        throw Object.assign(new Error('rate limited'), {
          code: 'RATE_LIMIT',
          providerRetryAfterMs: 2500,
          status: 429,
        })
      },
    }
    const host = new ModelShareHost(llm, store, undefined, 'a')
    const adapter = new RemoteModelAdapter({
      hostId: 'a', hostName: 'Desk', models: () => [], list: async () => ({ enabled: true, models: [] }),
      open: async request => host.open('a', request),
      drain: async (streamId, waitMs) => host.drain('a', { streamId, waitMs }),
      close: async streamId => { await host.close('a', { streamId }) },
    })
    const chunks: StreamChunk[] = []
    for await (const chunk of adapter.stream({ provider: 'remote', model: 'p::m', messages: [{}] } as unknown as GenerateOptions)) chunks.push(chunk)

    const finish = chunks.find(chunk => chunk.type === 'finish')
    expect(finish).toMatchObject({
      reason: { kind: 'error', failure: { code: 'RATE_LIMIT', message: 'rate limited', providerRetryAfterMs: 2500, status: 429 } },
    })
    host.closeAll()
  })

  it('truncates an over-long provider message instead of breaking the response parse', async () => {
    // The wire schema caps `message`. If the Host forwarded a longer value the
    // borrower's parse would fail and the whole stream would surface as a
    // transport error, so the sender applies the same bound.
    const store = await temporaryStore()
    await store.write({ ...DEFAULT_STORE, host: { ...DEFAULT_STORE.host, models: ['p::m'] } })
    const huge = 'x'.repeat(9000)
    const llm: LlmLike = {
      listProviders: () => [],
      listModels: async () => [],
      resolveModelInfo: async (_provider, model) => ({ id: model }),
      stream: async function* () {
        yield { type: 'finish', reason: { kind: 'error', failure: { code: 'HUGE', message: huge } } } as StreamChunk
      },
    }
    const host = new ModelShareHost(llm, store, undefined, 'a')
    await host.open('a', { modelId: 'p::m', streamId: 'big', messages: [{}] })
    const batch = await host.drain('a', { streamId: 'big', waitMs: 1000 })

    // Truncated to the contract limit, and still a valid chunk response.
    expect(batch.finished?.failure?.code).toBe('HUGE')
    expect(batch.finished?.failure?.message).toHaveLength(4096)
    expect(modelShareChunkResponseSchema.safeParse(batch).success).toBe(true)
    host.closeAll()
  })

  it('keeps the provider error text out of the borrower log', async () => {
    // Forwarding to the UI must not mean writing provider text to this machine.
    const warn = vi.fn()
    const adapter = new RemoteModelAdapter({
      hostId: 'a', hostName: 'Desk', models: () => [], list: async () => ({ enabled: true, models: [] }),
      open: async request => ({ streamId: request.streamId }),
      drain: async () => ({
        chunks: [{ type: 'finish', reason: { kind: 'error', failure: { code: 'HTTP_401', message: 'secret-provider-text' } } }],
        done: false,
        finished: { reason: 'error', failure: { code: 'HTTP_401', message: 'secret-provider-text' } },
      }),
      close: async () => undefined,
    }, new SafeLogger({ debug: vi.fn(), info: vi.fn(), warn, error: vi.fn() }))
    const chunks: StreamChunk[] = []
    for await (const chunk of adapter.stream({ provider: 'remote', model: 'p::m', messages: [{}] } as unknown as GenerateOptions)) chunks.push(chunk)

    // The user sees it...
    expect(JSON.stringify(chunks)).toContain('secret-provider-text')
    expect(chunks.filter(chunk => chunk.type === 'finish')).toHaveLength(1)
    // ...but the log carries only the code.
    expect(JSON.stringify(warn.mock.calls)).not.toContain('secret-provider-text')
    expect(JSON.stringify(warn.mock.calls)).toContain('HTTP_401')
  })

  it('describes the sharing buffer limit as a transport limit, not a provider error', async () => {
    const store = await temporaryStore()
    await store.write({ ...DEFAULT_STORE, host: { ...DEFAULT_STORE.host, models: ['p::m'] } })
    const llm: LlmLike = {
      listProviders: () => [],
      listModels: async () => [],
      resolveModelInfo: async (_provider, model) => ({ id: model }),
      stream: async function* () {
        yield { type: 'finish', reason: { kind: 'error', failure: { code: 'MODEL_SHARE_BUFFER_LIMIT', message: 'raw' } } }
      },
    }
    const host = new ModelShareHost(llm, store, undefined, 'a')
    const adapter = new RemoteModelAdapter({
      hostId: 'a', hostName: 'Desk', models: () => [], list: async () => ({ enabled: true, models: [] }),
      open: async request => host.open('a', request),
      drain: async (streamId, waitMs) => host.drain('a', { streamId, waitMs }),
      close: async streamId => { await host.close('a', { streamId }) },
    })
    const chunks: StreamChunk[] = []
    for await (const chunk of adapter.stream({ provider: 'remote', model: 'p::m', messages: [{}] } as unknown as GenerateOptions)) chunks.push(chunk)
    const finish = chunks.find(chunk => chunk.type === 'finish')
    expect(finish).toMatchObject({ reason: { kind: 'error', failure: { code: 'MODEL_SHARE_BUFFER_LIMIT' } } })
    // The text explains this is our limit, not the provider's answer.
    expect(JSON.stringify(finish)).toContain('缓冲上限')
    host.closeAll()
  })
})

describe('sharing-layer failure messages', () => {
  it.each([
    { name: 'connection lost', error: Object.assign(new Error('boom'), { code: 'TRANSPORT_CLOSED' }), code: 'BORROW_NOT_CONNECTED' },
    { name: 'not shared', error: Object.assign(new Error('denied'), { code: 'PERMISSION_DENIED' }), code: 'BORROW_NOT_LENT' },
    { name: 'concurrency full', error: Object.assign(new Error('busy'), { code: 'RATE_LIMITED' }), code: 'BORROW_HOST_BUSY' },
    { name: 'feature off', error: Object.assign(new Error('off'), { code: 'FEATURE_NOT_SUPPORTED' }), code: 'BORROW_NOT_LENT' },
  ])('explains $name with its own code', ({ error, code }) => {
    // These are failures this feature produces, so the borrower still gets
    // actionable guidance rather than the raw transport text.
    const failure = explainHostRejection(error, 'Desk', 'host-a', 'p::m')
    expect(failure.code).toBe(code)
    expect(failure.message).not.toBe('')
    expect(failure.message).toContain('Desk')
  })

  it('does not guess a cause for an unrecognised Host error', () => {
    // An unknown code is forwarded rather than classified into a cause the
    // Host never reported.
    const failure = explainHostRejection(Object.assign(new Error('upstream exploded'), { code: 'SOMETHING_NEW' }), 'Desk', 'host-a', 'p::m')
    expect(failure.code).toBe('BORROW_HOST_FAILED')
    expect(failure.message).toContain('upstream exploded')
  })

  it('reports an expired stream as ended rather than guessing', async () => {
    const adapter = new RemoteModelAdapter({
      hostId: 'a', hostName: 'Desk', models: () => [], list: async () => ({ enabled: true, models: [] }),
      open: async request => ({ streamId: request.streamId }),
      drain: async () => ({ chunks: [], done: true, finished: { reason: 'cancelled' } }),
      close: async () => undefined,
    })
    const chunks: StreamChunk[] = []
    for await (const chunk of adapter.stream({ provider: 'remote', model: 'p::m', messages: [{}] } as unknown as GenerateOptions)) chunks.push(chunk)
    expect(chunks).toHaveLength(1)
    expect(chunks[0]).toMatchObject({ type: 'finish', reason: { kind: 'error', failure: { code: 'BORROW_STREAM_GONE' } } })
  })
})

describe('lending stream buffering', () => {
  it('stops a stream with a bounded failure when the borrower does not drain', async () => {
    const store = await temporaryStore()
    await store.write({ ...DEFAULT_STORE, host: { ...DEFAULT_STORE.host, models: ['p::m'] } })
    let signal: AbortSignal | undefined
    const llm: LlmLike = {
      listProviders: () => [],
      listModels: async () => [],
      resolveModelInfo: async (_provider, model) => ({ id: model }),
      stream: async function* (options) {
        signal = options.signal as AbortSignal
        for (let i = 0; i < 100; i++) yield { type: 'text-delta', index: 0, text: 'x'.repeat(16 * 1024) }
      },
    }
    const host = new ModelShareHost(llm, store, undefined, 'a')
    await host.open('a', { modelId: 'p::m', streamId: 'one', messages: [{}] })
    await new Promise<void>(resolve => setTimeout(resolve, 20))
    const result = await host.drain('a', { streamId: 'one' })
    expect(signal?.aborted).toBe(true)
    expect(result.finished?.failure?.code).toBe('MODEL_SHARE_BUFFER_LIMIT')
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThan(600 * 1024)
    expect(result.chunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'error' } })
    host.closeAll()
  })
})

describe('borrower cancellation', () => {
  it('does not open a request whose signal is already aborted', async () => {
    const controller = new AbortController()
    controller.abort()
    const open = vi.fn(async () => ({ streamId: 'unused' }))
    const adapter = new RemoteModelAdapter({ hostId: 'a', hostName: 'Desk', models: () => [], list: async () => ({ enabled: true, models: [] }), open, drain: async () => ({ chunks: [], done: true }), close: async () => undefined })
    const chunks: StreamChunk[] = []
    for await (const chunk of adapter.stream({ provider: 'remote', model: 'p::m', messages: [{}], signal: controller.signal } as unknown as GenerateOptions)) chunks.push(chunk)
    expect(open).not.toHaveBeenCalled()
    expect(chunks).toMatchObject([{ type: 'finish', reason: { kind: 'aborted' } }])
  })

  it('closes the stream when cancellation arrives while open is pending', async () => {
    const controller = new AbortController()
    let finishOpen!: (value: { streamId: string }) => void
    const close = vi.fn(async () => undefined)
    const open = vi.fn((request: { streamId: string }) => new Promise<{ streamId: string }>(resolve => { finishOpen = () => resolve({ streamId: request.streamId }) }))
    const adapter = new RemoteModelAdapter({ hostId: 'a', hostName: 'Desk', models: () => [], list: async () => ({ enabled: true, models: [] }), open, drain: async () => ({ chunks: [], done: true }), close })
    const result = adapter.stream({ provider: 'remote', model: 'p::m', messages: [{}], signal: controller.signal } as unknown as GenerateOptions)[Symbol.asyncIterator]().next()
    controller.abort()
    finishOpen({ streamId: 'unused' })
    expect((await result).value).toMatchObject({ type: 'finish', reason: { kind: 'aborted' } })
    expect(close).toHaveBeenCalledTimes(1)
  })
})

describe('borrower connection failures', () => {
  it('reports a failed opening connection instead of blaming the provider', async () => {
    const adapter = new RemoteModelAdapter({
      hostId: 'a', hostName: 'Desk', models: () => [], list: async () => ({ enabled: true, models: [] }),
      open: async () => { throw Object.assign(new Error('connection closed'), { code: 'TRANSPORT_CLOSED' }) },
      drain: async () => ({ chunks: [], done: true }), close: async () => undefined,
    })
    const chunks: StreamChunk[] = []
    for await (const chunk of adapter.stream({ provider: 'remote', model: 'p::m', messages: [{}] } as unknown as GenerateOptions)) chunks.push(chunk)
    expect(chunks).toMatchObject([{ type: 'finish', reason: { kind: 'error', failure: { code: 'BORROW_NOT_CONNECTED' } } }])
  })

  it('reports a vanished stream instead of ending silently', async () => {
    const adapter = new RemoteModelAdapter({
      hostId: 'a', hostName: 'Desk', models: () => [], list: async () => ({ enabled: true, models: [] }),
      open: async request => ({ streamId: request.streamId }),
      drain: async () => ({ chunks: [], done: true, finished: { reason: 'cancelled' } }),
      close: async () => undefined,
    })
    const chunks: StreamChunk[] = []
    for await (const chunk of adapter.stream({ provider: 'remote', model: 'p::m', messages: [{}] } as unknown as GenerateOptions)) chunks.push(chunk)
    expect(chunks).toMatchObject([{ type: 'finish', reason: { kind: 'error', failure: { code: 'BORROW_STREAM_GONE' } } }])
  })
})

async function temporaryStore(): Promise<ModelShareStoreFile> {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-model-share-'))
  directories.push(directory)
  return new ModelShareStoreFile(directory)
}

afterEach(async () => {
  await Promise.all(directories.splice(0).map(directory => rm(directory, { recursive: true, force: true })))
})

function policy(overrides: Partial<HostLendingPolicy> = {}): HostLendingPolicy {
  return { ...DEFAULT_STORE.host, ...overrides }
}

describe('route keys', () => {
  it('round-trips provider and model', () => {
    const key = routeKey('workbuddy-global', 'glm-5.3')
    expect(key).toBe('workbuddy-global::glm-5.3')
    expect(parseRouteKey(key)).toEqual({ provider: 'workbuddy-global', model: 'glm-5.3' })
  })

  it('keeps separators that appear inside the model id', () => {
    const key = routeKey('p', 'a::b')
    expect(parseRouteKey(key)).toEqual({ provider: 'p', model: 'a::b' })
  })

  it('rejects keys without both halves', () => {
    expect(parseRouteKey('no-separator')).toBeUndefined()
    expect(parseRouteKey('::model')).toBeUndefined()
    expect(parseRouteKey('provider::')).toBeUndefined()
  })
})

describe('shared models', () => {
  it('shares exact model identifiers containing slash and colon', async () => {
    const store = await temporaryStore()
    await store.write({ ...DEFAULT_STORE, host: { ...DEFAULT_STORE.host, models: ['openrouter::org/model:version'] } })
    expect((await store.read()).host.models).toEqual(['openrouter::org/model:version'])
    const llm: LlmLike = {
      listProviders: () => [{ id: 'openrouter' }],
      listModels: async () => [{ id: 'org/model:version', name: 'Model' }],
      resolveModelInfo: async (_provider, id) => ({ id, name: 'Model' }),
      stream: async function* () { yield { type: 'finish', reason: { kind: 'stop' } } },
    }
    const host = new ModelShareHost(llm, store, undefined, 'device-a')
    expect((await host.listShared('device-a')).models.map(model => model.id)).toEqual(['openrouter::org/model:version'])
    await expect(host.open('device-a', { modelId: 'openrouter::org/model:version', streamId: 's', messages: [{}] })).resolves.toEqual({ streamId: 's' })
    host.closeAll()
  })
  it('shares nothing while the list is empty', () => {
    // The list *is* the switch: there is no separate enable flag to contradict.
    expect(grantAllows(policy({ models: [] }), 'p', 'm')).toBe(false)
  })

  it('a shared route covers exactly that model', () => {
    const lending = policy({ models: ['p::m1'] })
    expect(grantAllows(lending, 'p', 'm1')).toBe(true)
    expect(grantAllows(lending, 'p', 'm2')).toBe(false)
  })

  it('one list can mix models from several providers', () => {
    const lending = policy({ models: ['p::m1', 'other::n1'] })
    expect(grantAllows(lending, 'p', 'm1')).toBe(true)
    expect(grantAllows(lending, 'other', 'n1')).toBe(true)
    expect(grantAllows(lending, 'other', 'n2')).toBe(false)
  })

  it('an empty list shares nothing at all', () => {
    expect([...allowedRoutes(policy({ models: [] }))]).toEqual([])
  })
})

describe('borrowed request options', () => {
  it('passes one-shot system instructions and stop sequences to the lending provider', async () => {
    const store = await temporaryStore()
    await store.write({ ...DEFAULT_STORE, host: { ...DEFAULT_STORE.host, models: ['p::m'] } })
    const stream = vi.fn(async function* (_options: Record<string, unknown>): AsyncIterable<StreamChunk> {
      yield { type: 'finish', reason: { kind: 'stop' } }
    })
    const llm: LlmLike = { listProviders: () => [], listModels: async () => [], resolveModelInfo: async (_p, id) => ({ id }), stream }
    const host = new ModelShareHost(llm, store, undefined, 'a')
    const adapter = new RemoteModelAdapter({
      hostId: 'a', hostName: 'Desk', models: () => [], list: async () => ({ enabled: true, models: [] }),
      open: async request => host.open('a', request),
      drain: async (streamId, waitMs) => host.drain('a', { streamId, waitMs }),
      close: async streamId => { await host.close('a', { streamId }) },
    })
    const options = { provider: 'remote', model: 'p::m', messages: [{}], system: 'system instructions', stop: ['END', 'STOP'] } as unknown as GenerateOptions
    for await (const _chunk of adapter.stream(options)) { /* consume */ }
    expect(stream).toHaveBeenCalledWith(expect.objectContaining({ provider: 'p', model: 'm', system: 'system instructions', stop: ['END', 'STOP'] }))
    host.closeAll()
  })
})

describe('store normalisation', () => {
  it('reads only the flat shared list', () => {
    // One shape only: there are no rules, no per-device fields and no enable
    // flag, so unknown keys are simply ignored.
    const store = normalizeStore({
      host: {
        models: ['p::m'],
        allowedDevices: ['device-a'],
        rules: [{ models: ['q::n'], devices: ['device-b'] }],
      },
    })
    expect(store.host).not.toHaveProperty('allowedDevices')
    expect(store.host).not.toHaveProperty('rules')
    expect(store.host).not.toHaveProperty('enabled')
    expect(store.host.models).toEqual(['p::m'])
    expect(grantAllows(store.host, 'p', 'm')).toBe(true)
  })
  it('falls back to safe defaults for garbage input', () => {
    const store = normalizeStore({ host: 'nope', borrower: 42 })
    expect(store.host.models).toEqual([])
    expect(store.host.maxConcurrent).toBe(DEFAULT_STORE.host.maxConcurrent)
    expect(store.borrower.sources).toEqual({})
  })

  it('drops routes that are not valid route keys', () => {
    const store = normalizeStore({
      host: { models: ['bad-route', 'p::m', ' q::n '] },
    })
    expect(store.host.models).toEqual(['p::m', 'q::n'])
  })

  it('clamps concurrency into the supported range', () => {
    expect(normalizeStore({ host: { maxConcurrent: 0 } }).host.maxConcurrent).toBe(1)
    expect(normalizeStore({ host: { maxConcurrent: 999 } }).host.maxConcurrent).toBe(16)
  })

  it('keeps only the switch and cached name per borrowing source', () => {
    // Per-model borrowing selection is gone; a stale `models` key is ignored.
    const store = normalizeStore({ borrower: { sources: { 'host-1': { enabled: true, models: ['p::m'], hostName: 'Desk' } } } })
    expect(store.borrower.sources['host-1']).toEqual({ enabled: true, hostName: 'Desk' })
  })
})

describe('store persistence', () => {
  it('serializes updates across store instances and rejects stale replacements', async () => {
    const store = await temporaryStore()
    const other = new ModelShareStoreFile(store.path.replace(/[\\/][^\\/]+$/, ''))
    const initial = await store.read()
    await Promise.all([
      store.update(current => ({ ...current, host: { ...current.host, models: ['p::m'] } })),
      other.update(current => ({ ...current, host: { ...current.host, maxConcurrent: 5 } })),
    ])
    const latest = await new ModelShareStoreFile(store.path.replace(/[\\/][^\\/]+$/, '')).read()
    expect(latest.host.models).toEqual(['p::m'])
    expect(latest.host.maxConcurrent).toBe(5)
    await expect(store.replaceIfUnchanged(initial, initial)).resolves.toBeUndefined()
    expect((await new ModelShareStoreFile(store.path.replace(/[\\/][^\\/]+$/, '')).read()).host).toEqual(latest.host)
  })
  it('round-trips shared models through disk', async () => {
    const store = await temporaryStore()
    const written = await store.update(current => ({
      ...current,
      host: {
        ...current.host,
        enabled: true,
        models: ['p::m', 'q::*'],
      },
    }))
    expect(written.host.models).toEqual(['p::m', 'q::*'])

    const reread = await new ModelShareStoreFile(store.path.replace(/[\\/][^\\/]+$/, '')).read()
    expect(reread.host.models).toEqual(['p::m', 'q::*'])
  })

  it('returns defaults when the file is absent or unreadable', async () => {
    const store = await temporaryStore()
    const loaded: ModelShareStore = await store.read()
    expect(loaded).toEqual(normalizeStore(undefined))
  })
})

describe('borrower provider identity', () => {
  it('does not write registry exception details to logs', async () => {
    const store = await temporaryStore()
    await store.update(current => ({ ...current, borrower: { sources: { host: { enabled: true, models: [] } } } }))
    const secret = 'private-path-or-token-example'
    const warn = vi.fn()
    const registry: LlmRegistryLike = { registerAdapter: () => { throw new Error(secret) } }
    const borrower = new BorrowerRuntime(registry, store, new SafeLogger({ debug: vi.fn(), info: vi.fn(), warn, error: vi.fn() }))
    await borrower.refresh('host', 'Desk', {
      hostId: 'host', list: async () => ({ enabled: true, models: [{ id: 'p::m', provider: 'p', model: 'm', name: 'M' }] }),
      open: async request => ({ streamId: request.streamId }), drain: async () => ({ chunks: [], done: true }), close: async () => undefined,
    })
    expect(warn).toHaveBeenCalled()
    expect(JSON.stringify(warn.mock.calls)).not.toContain(secret)
    borrower.close()
  })
  it('derives a stable provider id from the device id', () => {
    expect(providerIdForHost('01KCONN-ABC')).toBe('remote-01kconn-abc')
  })

  it('never produces an empty provider id', () => {
    expect(providerIdForHost('///')).toBe('remote-host')
    expect(providerIdForHost('')).toBe('remote-host')
  })
})

describe('policy hot reload', () => {
  it('reports the new policy after an external write', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-model-share-watch-'))
    directories.push(directory)
    const store = new ModelShareStoreFile(directory)

    const seen: boolean[] = []
    const stop = store.watch(next => seen.push(next.host.models.length > 0))
    try {
      // Simulate an operator editing the file through another process.
      const other = new ModelShareStoreFile(directory)
      await other.update(current => ({ ...current, host: { ...current.host, models: ['p::m'] } }))

      const deadline = Date.now() + 5_000
      while (seen.length === 0 && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 50))
      }
      expect(seen).toContain(true)
    } finally {
      stop()
    }
  })

  it('returns an idempotent unsubscribe', async () => {
    const store = await temporaryStore()
    const stop = store.watch(() => undefined)
    expect(() => { stop(); stop() }).not.toThrow()
  })

  it('installs a live watcher again after the previous one was stopped', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-model-share-rewatch-'))
    directories.push(directory)
    const store = new ModelShareStoreFile(directory)

    const stopped: boolean[] = []
    store.watch(next => stopped.push(next.host.models.length > 0))()

    const revoked: boolean[] = []
    const stopSecond = store.watch(next => revoked.push(next.host.models.length > 0))
    try {
      const other = new ModelShareStoreFile(directory)
      await other.update(current => ({ ...current, host: { ...current.host, models: ['p::m'] } }))

      const deadline = Date.now() + 5_000
      while (revoked.length === 0 && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 50))
      }
      // A stop function whose handle is gone must not be handed back as the
      // live watcher, or hot reload dies silently for the rest of the process.
      expect(revoked).toContain(true)
      expect(stopped).toEqual([])
    } finally {
      stopSecond()
    }
  })

  it('serves every subscriber from one handle until the last one unsubscribes', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-model-share-shared-'))
    directories.push(directory)
    const store = new ModelShareStoreFile(directory)

    const first: boolean[] = []
    const second: boolean[] = []
    const stopFirst = store.watch(next => first.push(next.host.models.length > 0))
    const stopSecond = store.watch(next => second.push(next.host.models.length > 0))
    try {
      // Leaving one subscriber must not close the shared handle for the other.
      stopFirst()
      const other = new ModelShareStoreFile(directory)
      await other.update(current => ({ ...current, host: { ...current.host, models: ['p::m'] } }))

      const deadline = Date.now() + 5_000
      while (second.length === 0 && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 50))
      }
      expect(second).toContain(true)
      expect(first).toEqual([])
    } finally {
      stopFirst()
      stopSecond()
    }
  })
})

describe('borrower sync rounds', () => {
  /** Build a runtime plus a transport whose `list` the test can settle on demand. */
  async function harness() {
    const store = await temporaryStore()
    await store.update(current => ({
      ...current,
      borrower: { sources: { 'host-1': { enabled: true } } },
    }))
    const adapters: LlmAdapter[] = []
    const llm: LlmRegistryLike = {
      registerAdapter: (_providers, adapter) => {
        adapters.push(adapter)
        const handle = (() => undefined) as AdapterRegistrationHandle
        handle.replace = () => undefined
        return handle
      },
    }
    const borrower = new BorrowerRuntime(llm, store)
    /** Each call hands out one deferred so the test controls reply order. */
    const pending: Array<{ resolve: (models: SharedModel[]) => void; reject: (reason: unknown) => void }> = []
    const makeTransport = () => ({
      hostId: 'host-1',
      hostName: 'DESK',
      list: () => new Promise<{ enabled: boolean; models: readonly SharedModel[] }>((resolve, reject) => {
        pending.push({
          resolve: models => resolve({ enabled: true, models }),
          reject,
        })
      }),
      open: async (request: { streamId: string }) => ({ streamId: request.streamId }),
      drain: async () => ({ chunks: [], done: true, finished: { reason: 'stop' } }),
      close: async () => undefined,
      release: vi.fn(),
    })
    return { borrower, adapters, pending, makeTransport }
  }

  const model = (id: string): SharedModel => ({
    id, provider: id.split('::')[0]!, model: id.split('::')[1]!, name: id,
  })

  it('keeps the newer catalog when an older round settles last', async () => {
    // Timer, watcher, manual refresh and a stale signal can all start a sync;
    // their replies settle out of order. A slow round must not overwrite the
    // catalog a later round already published.
    const { borrower, adapters, pending, makeTransport } = await harness()
    const first = borrower.refresh('host-1', 'DESK', makeTransport())
    // Let the first round reach list before the second starts, so both are
    // genuinely in flight when the replies begin to arrive.
    await vi.waitFor(() => expect(pending.length).toBeGreaterThanOrEqual(1))
    const second = borrower.refresh('host-1', 'DESK', makeTransport())
    await vi.waitFor(() => expect(pending.length).toBeGreaterThanOrEqual(2))

    // The newer round answers first with p::new …
    pending[1]!.resolve([model('p::new')])
    await second
    expect((await (adapters[0] as LlmAdapter).listModels('remote-host-1')).map(m => m.id)).toEqual(['p::new'])

    // … then the older one arrives with p::old and must be dropped.
    pending[0]!.resolve([model('p::old')])
    await first
    expect((await (adapters[0] as LlmAdapter).listModels('remote-host-1')).map(m => m.id)).toEqual(['p::new'])
  })

  it('ignores an older failure that would withdraw a fresher provider', async () => {
    const { borrower, adapters, pending, makeTransport } = await harness()
    const first = borrower.refresh('host-1', 'DESK', makeTransport())
    // Let the first round reach list before the second starts, so both are
    // genuinely in flight when the replies begin to arrive.
    await vi.waitFor(() => expect(pending.length).toBeGreaterThanOrEqual(1))
    const second = borrower.refresh('host-1', 'DESK', makeTransport())
    await vi.waitFor(() => expect(pending.length).toBeGreaterThanOrEqual(2))

    pending[1]!.resolve([model('p::live')])
    await second
    expect((await (adapters[0] as LlmAdapter).listModels('remote-host-1')).map(m => m.id)).toEqual(['p::live'])

    // The superseded round fails afterwards; the provider must survive it.
    pending[0]!.reject(new Error('stale failure'))
    await first
    expect((await (adapters[0] as LlmAdapter).listModels('remote-host-1')).map(m => m.id)).toEqual(['p::live'])
  })

  it('drops the superseded round\'s transport instead of leaking its connection', async () => {
    // A round that loses the race will not be used, so its held connection must
    // be released rather than left open until shutdown.
    const { borrower, pending, makeTransport } = await harness()
    const firstTransport = makeTransport()
    const first = borrower.refresh('host-1', 'DESK', firstTransport)
    await vi.waitFor(() => expect(pending.length).toBeGreaterThanOrEqual(1))
    const second = borrower.refresh('host-1', 'DESK', makeTransport())
    await vi.waitFor(() => expect(pending.length).toBeGreaterThanOrEqual(2))

    pending[1]!.resolve([model('p::new')])
    await second
    pending[0]!.resolve([model('p::old')])
    await first

    expect(firstTransport.release).toHaveBeenCalled()
  })
})

describe('borrowed model catalog', () => {
  it('uses unique route-key ids and drops duplicate bare model names', async () => {
    const { RemoteModelAdapter } = await import('../src/model-share/adapter.js')
    const lent = [
      { id: 'workbuddy::hy4flash-free', provider: 'workbuddy', model: 'hy4flash-free', name: 'Hy4 Flash' },
      { id: 'workbuddy-global::hy4flash-free', provider: 'workbuddy-global', model: 'hy4flash-free', name: 'Hy4 Flash Global' },
      { id: 'workbuddy::glm-5.3', provider: 'workbuddy', model: 'glm-5.3', name: 'GLM 5.3' },
    ]
    const adapter = new RemoteModelAdapter({
      hostId: 'host-1',
      hostName: 'DESKTOP-TEST',
      models: () => lent, list: async () => ({ enabled: true, models: lent }),
      open: async () => ({ streamId: 's' }),
      drain: async () => ({ chunks: [], done: true, finished: { reason: 'stop' } }),
      close: async () => undefined,
    })
    const listed = await adapter.listModels('remote-host-1')
    expect(listed.map(model => model.id)).toEqual([
      'workbuddy::hy4flash-free',
      'workbuddy-global::hy4flash-free',
      'workbuddy::glm-5.3',
    ])
    // Route keys stay unique even when the bare model name repeats.
    expect(new Set(listed.map(model => model.id)).size).toBe(listed.length)
    // Display names carry the lender-side provider so same-named models from
    // different providers are distinguishable in the picker.
    expect(listed.map(model => model.name)).toEqual([
      'workbuddy / Hy4 Flash',
      'workbuddy-global / Hy4 Flash Global',
      'workbuddy / GLM 5.3',
    ])
    // Resolve still finds an entry by its full route key.
    expect((await adapter.resolveModel('remote-host-1', 'workbuddy-global::hy4flash-free')).name)
      .toBe('workbuddy-global / Hy4 Flash Global')
  })
})

describe('borrower stale signal', () => {
  /** A registry that keeps every adapter it is handed, for inspection. */
  function captureRegistry(): { llm: LlmRegistryLike; adapters: LlmAdapter[] } {
    const adapters: LlmAdapter[] = []
    const llm: LlmRegistryLike = {
      registerAdapter: (_providers, adapter) => {
        adapters.push(adapter)
        const handle = (() => undefined) as AdapterRegistrationHandle
        handle.replace = () => undefined
        return handle
      },
    }
    return { llm, adapters }
  }

  /** A borrowing runtime whose store borrows from exactly one Host. */
  async function borrowingRuntime(): Promise<{
    borrower: BorrowerRuntime
    adapters: LlmAdapter[]
  }> {
    const store = await temporaryStore()
    await store.update(current => ({
      ...current,
      borrower: { sources: { 'host-1': { enabled: true, models: [], hostName: 'DESK-TEST' } } },
    }))
    const { llm, adapters } = captureRegistry()
    return { borrower: new BorrowerRuntime(llm, store), adapters }
  }

  it('carries onStale through refresh into the adapter, and releases only on withdrawal', async () => {
    const { borrower, adapters } = await borrowingRuntime()
    const lent: SharedModel[] = [{ id: 'p::m', provider: 'p', model: 'm', name: 'M' }]
    const onStale = vi.fn()
    const release = vi.fn()
    // Shaped like the transport `ClientModeRuntime.createModelShareTransport`
    // returns: one held connection, released when the provider is withdrawn.
    const transport = {
      hostId: 'host-1',
      hostName: 'DESK-TEST',
      onStale,
      release,
      list: async () => ({ enabled: true, models: lent }),
      open: async () => ({ streamId: 's-1' }),
      drain: async () => ({ chunks: [], done: true }),
      close: async () => undefined,
    }

    await borrower.refresh('host-1', 'DESK-TEST', transport)
    expect(adapters).toHaveLength(1)
    const adapter = adapters[0] as LlmAdapter

    // A model the local catalog no longer carries: the adapter reports the
    // catalog stale and expects the runtime to resync.
    const chunks: StreamChunk[] = []
    for await (const chunk of adapter.stream(
      { provider: providerIdForHost('host-1'), model: 'not-lent', messages: [] } as unknown as GenerateOptions,
    )) {
      chunks.push(chunk)
    }
    expect(chunks).toHaveLength(1)
    expect(chunks[0]).toMatchObject({ type: 'finish', reason: { kind: 'error', failure: { code: 'BORROW_MODEL_GONE' } } })
    expect(onStale).toHaveBeenCalledTimes(1)
    expect(onStale).toHaveBeenCalledWith('model-missing')

    // A resync round rebuilds the bound transport around the same underlying
    // one: the held connection must stay warm across it.
    await borrower.refresh('host-1', 'DESK-TEST', transport)
    expect(release).not.toHaveBeenCalled()

    // Withdrawal drops the connection exactly once.
    borrower.unregister('host-1')
    expect(release).toHaveBeenCalledTimes(1)
    borrower.close()
  })

  it('reports a dropped connection as stale through the same path', async () => {
    const { borrower, adapters } = await borrowingRuntime()
    const lent: SharedModel[] = [{ id: 'p::m', provider: 'p', model: 'm', name: 'M' }]
    const onStale = vi.fn()
    const transport = {
      hostId: 'host-1',
      hostName: 'DESK-TEST',
      onStale,
      list: async () => ({ enabled: true, models: lent }),
      open: async () => ({ streamId: 's-1' }),
      drain: async (): Promise<never> => { throw new Error('connection reset') },
      close: async () => undefined,
    }

    await borrower.refresh('host-1', 'DESK-TEST', transport)
    const adapter = adapters[0] as LlmAdapter
    const chunks: StreamChunk[] = []
    // A route key resolves without a catalog lookup, so the call reaches the
    // Host and fails there.
    for await (const chunk of adapter.stream(
      { provider: providerIdForHost('host-1'), model: 'p::m', messages: [] } as unknown as GenerateOptions,
    )) {
      chunks.push(chunk)
    }
    expect(chunks[0]).toMatchObject({ type: 'finish', reason: { kind: 'error', failure: { code: 'BORROW_TRANSPORT_FAILED' } } })
    expect(onStale).toHaveBeenCalledWith('connection-failed')
    borrower.close()
  })

  it('uses a new transport for new streams while retaining an active old stream', async () => {
    const { borrower, adapters } = await borrowingRuntime()
    const lent: SharedModel[] = [{ id: 'p::m', provider: 'p', model: 'm', name: 'M' }]
    let finishDrain!: (value: { chunks: StreamChunk[]; done: boolean; finished: { reason: string } }) => void
    const oldRelease = vi.fn()
    const oldOpen = vi.fn(async (request: { streamId: string }) => ({ streamId: request.streamId }))
    const old = { hostId: 'host-1', hostName: 'Old', list: async () => ({ enabled: true, models: lent }), open: oldOpen, drain: () => new Promise<{ chunks: StreamChunk[]; done: boolean; finished: { reason: string } }>(resolve => { finishDrain = resolve }), close: async () => undefined, release: oldRelease }
    const newOpen = vi.fn(async (request: { streamId: string }) => ({ streamId: request.streamId }))
    const next = { ...old, hostName: 'New', open: newOpen, release: vi.fn(), drain: async () => ({ chunks: [{ type: 'finish', reason: { kind: 'stop' } } as StreamChunk], done: true, finished: { reason: 'stop' } }) }
    await borrower.refresh('host-1', 'Old', old)
    const adapter = adapters[0] as LlmAdapter
    const options = { provider: 'remote', model: 'p::m', messages: [{}] } as unknown as GenerateOptions
    const iterator = adapter.stream(options)[Symbol.asyncIterator]()
    const first = iterator.next()
    await vi.waitFor(() => expect(oldOpen).toHaveBeenCalledTimes(1))
    await vi.waitFor(() => expect(finishDrain).toBeTypeOf('function'))
    await borrower.refresh('host-1', 'New', next)
    expect(oldRelease).not.toHaveBeenCalled()
    finishDrain({ chunks: [{ type: 'finish', reason: { kind: 'stop' } }], done: true, finished: { reason: 'stop' } })
    await first
    await iterator.next()
    await vi.waitFor(() => expect(oldRelease).toHaveBeenCalledTimes(1))
    for await (const _chunk of adapter.stream(options)) { /* consume */ }
    expect(newOpen).toHaveBeenCalledTimes(1)
    borrower.close()
  })
})

describe('borrower releases connections that never became a provider', () => {
  async function runtimeFor(store: ModelShareStoreFile): Promise<BorrowerRuntime> {
    return new BorrowerRuntime({ registerAdapter: () => { throw new Error('must not register') } }, store)
  }

  function stubTransport(list: () => Promise<{ enabled: boolean; models: readonly SharedModel[] }>, onRelease: () => void) {
    return {
      hostId: 'host-1',
      hostName: 'DESK-TEST',
      list,
      open: async (request: { streamId: string }) => ({ streamId: request.streamId }),
      drain: async () => ({ chunks: [], done: true }),
      close: async () => undefined,
      release: onRelease,
    }
  }

  it('releases the list connection when the Host lends nothing', async () => {
    // `list()` holds the connection it polls on. With no provider registered,
    // `unregister` returns early, so this path must release explicitly or the
    // connection survives until the runtime shuts down.
    const store = await temporaryStore()
    await store.update(current => ({
      ...current,
      borrower: { sources: { 'host-1': { enabled: true, models: [], hostName: 'DESK-TEST' } } },
    }))
    const borrower = await runtimeFor(store)
    const release = vi.fn()
    await borrower.refresh('host-1', 'DESK-TEST', stubTransport(async () => ({ enabled: false, models: [] }), release))
    expect(borrower.describeBorrower()[0]?.outcome).toBe('host-disabled')
    expect(release).toHaveBeenCalledTimes(1)
    expect(borrower.activeHosts()).toEqual([])
    borrower.close()
  })

  it('releases the list connection when the Host lends no selectable model', async () => {
    const store = await temporaryStore()
    await store.update(current => ({
      ...current,
      borrower: { sources: { 'host-1': { enabled: true, models: [], hostName: 'DESK-TEST' } } },
    }))
    const borrower = await runtimeFor(store)
    const release = vi.fn()
    await borrower.refresh('host-1', 'DESK-TEST', stubTransport(async () => ({ enabled: true, models: [] }), release))
    expect(borrower.describeBorrower()[0]?.outcome).toBe('no-models')
    expect(release).toHaveBeenCalledTimes(1)
    borrower.close()
  })

  it('releases the list connection when the listing fails', async () => {
    const store = await temporaryStore()
    await store.update(current => ({
      ...current,
      borrower: { sources: { 'host-1': { enabled: true, models: [], hostName: 'DESK-TEST' } } },
    }))
    const borrower = await runtimeFor(store)
    const release = vi.fn()
    await borrower.refresh('host-1', 'DESK-TEST', stubTransport(async () => { throw new Error('unreachable') }, release))
    expect(borrower.describeBorrower()[0]?.outcome).toBe('failed')
    expect(release).toHaveBeenCalledTimes(1)
    borrower.close()
  })

  it('releases when the source is disabled before any provider existed', async () => {
    const store = await temporaryStore()
    const borrower = await runtimeFor(store)
    const release = vi.fn()
    await borrower.refresh('host-1', 'DESK-TEST', stubTransport(async () => ({ enabled: true, models: [] }), release))
    expect(borrower.describeBorrower()[0]?.outcome).toBe('disabled')
    expect(release).toHaveBeenCalledTimes(1)
    borrower.close()
  })
})
