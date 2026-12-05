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
    await store.write({ ...DEFAULT_STORE, host: { ...DEFAULT_STORE.host, enabled: true, maxConcurrent: 1, models: ['p::m'] } })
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
      host: { ...DEFAULT_STORE.host, enabled: true, models: ['p::a', 'p::b'] },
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
        enabled: true,
        models: ['p::b'],
      })
      expect(revoked).toBe(1)
      await vi.waitFor(() => expect(signals.get('a')?.aborted).toBe(true))
      // The still-shared model keeps its call alive.
      expect(signals.get('b')?.aborted).toBe(false)
      expect(host.hasActiveStreams()).toBe(true)

      // Turning lending off entirely revokes whatever is left.
      expect(host.applyPolicy({ ...DEFAULT_STORE.host, enabled: false, models: ['p::b'] })).toBe(1)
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
    await store.write({ ...DEFAULT_STORE, host: { ...DEFAULT_STORE.host, enabled: true, models: ['p::m'] } })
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
    await store.write({ ...DEFAULT_STORE, host: { ...DEFAULT_STORE.host, enabled: true, maxConcurrent: 1, models: ['p::m'] } })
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
      host: { ...DEFAULT_STORE.host, enabled: true, models: ['broken::m'] },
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
      host: { ...DEFAULT_STORE.host, enabled: true, models: ['p::m'] },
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

describe('image attachment remapping', () => {
  /** An adapter whose transport records what it was asked to copy and open. */
  function adapterWith(copyImage?: (ref: { attachmentId: string }) => Promise<{ attachmentId: string }>) {
    const opened: Array<{ messages: unknown[] }> = []
    const transport = {
      hostId: 'host-1',
      hostName: 'Desk',
      models: () => [{ id: 'p::m', provider: 'p', model: 'm', name: 'M' }],
      list: async () => ({ enabled: true, models: [] }),
      ...(copyImage === undefined ? {} : { copyImage }),
      open: async (request: { streamId: string; messages: unknown[] }) => {
        opened.push({ messages: request.messages })
        return { streamId: request.streamId }
      },
      drain: async () => ({ chunks: [{ type: 'finish', reason: { kind: 'stop' } } as StreamChunk], done: true, finished: { reason: 'stop' } }),
      close: async () => undefined,
    }
    return { adapter: new RemoteModelAdapter(transport as never), opened, transport }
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
    const copied: string[] = []
    const opened: Array<{ messages: unknown[] }> = []
    const transport = {
      hostId: 'host-1',
      hostName: 'Desk',
      list: async () => ({ enabled: true, models: [{ id: 'p::m', provider: 'p', model: 'm', name: 'M' }] }),
      copyImage: async (ref: { attachmentId: string }) => {
        copied.push(ref.attachmentId)
        return { attachmentId: 'sha256:hostside' }
      },
      open: async (request: { streamId: string; messages: unknown[] }) => {
        opened.push({ messages: request.messages })
        return { streamId: request.streamId }
      },
      drain: async () => ({ chunks: [{ type: 'finish', reason: { kind: 'stop' } } as StreamChunk], done: true, finished: { reason: 'stop' } }),
      close: async () => undefined,
    }
    try {
      await borrower.refresh('host-1', 'Desk', transport)
      const adapter = adapters[0] as LlmAdapter
      // Two images in ONE message: both must be rewritten, not just the last.
      const messages = [{
        role: 'user',
        content: [
          { type: 'image', attachment: { attachmentId: 'sha256:a', mediaType: 'image/png' } },
          { type: 'image', attachment: { attachmentId: 'sha256:b', mediaType: 'image/jpeg' } },
        ],
      }]
      for await (const _chunk of adapter.stream({ provider: 'remote', model: 'p::m', messages } as unknown as GenerateOptions)) { /* drain */ }

      expect(copied.sort()).toEqual(['sha256:a', 'sha256:b'])
      const sent = opened[0]!.messages as Array<{ content: Array<{ attachment: { attachmentId: string } }> }>
      expect(sent[0]!.content.map(block => block.attachment.attachmentId))
        .toEqual(['sha256:hostside', 'sha256:hostside'])
    } finally {
      borrower.close()
    }
  })

  it('does not open the remote call when cancelled while images are being copied', async () => {
    // Copying can take a while; a cancel during it must not let the Host start
    // a model request that is already abandoned.
    const controller = new AbortController()
    let releaseCopy!: () => void
    const copied = new Promise<void>(resolve => { releaseCopy = resolve })
    const opened: unknown[] = []
    const adapter = new RemoteModelAdapter({
      hostId: 'host-1',
      hostName: 'Desk',
      models: () => [{ id: 'p::m', provider: 'p', model: 'm', name: 'M' }],
      list: async () => ({ enabled: true, models: [] }),
      copyImage: async () => { await copied; return { attachmentId: 'sha256:hostside' } },
      open: async (request: { streamId: string }) => { opened.push(request); return { streamId: request.streamId } },
      drain: async () => ({ chunks: [], done: true }),
      close: async () => undefined,
    })
    const messages = [{
      role: 'user',
      content: [{ type: 'image', attachment: { attachmentId: 'sha256:local', mediaType: 'image/png' } }],
    }]
    const iterator = adapter.stream({
      provider: 'remote', model: 'p::m', messages, signal: controller.signal,
    } as unknown as GenerateOptions)[Symbol.asyncIterator]()
    const first = iterator.next()
    // Cancel while the copy is pending, then let it finish.
    controller.abort()
    releaseCopy()
    const result = await first

    expect(result.value).toMatchObject({ type: 'finish', reason: { kind: 'aborted' } })
    expect(opened).toHaveLength(0)
  })

  it('re-uploads once when the Host lost its copy of the image', async () => {
    // The Host may reclaim its stored copy; a cached reference then points at a
    // missing object and every later turn would fail. Dropping the cache and
    // retrying must recover the call instead.
    let copies = 0
    let opens = 0
    const opened: Array<{ messages: unknown[] }> = []
    const adapter = new RemoteModelAdapter({
      hostId: 'host-1',
      hostName: 'Desk',
      models: () => [{ id: 'p::m', provider: 'p', model: 'm', name: 'M' }],
      list: async () => ({ enabled: true, models: [] }),
      copyImage: async () => {
        copies += 1
        return { attachmentId: `sha256:copy-${copies}`, mediaType: 'image/png', bytes: 10, width: 1, height: 1 }
      },
      open: async (request: { streamId: string; messages: unknown[] }) => {
        opens += 1
        opened.push({ messages: request.messages })
        return { streamId: request.streamId }
      },
      drain: async () => {
        // First attempt: the Host no longer has the object it was told to use.
        if (opens === 1) {
          return {
            chunks: [],
            done: true,
            finished: { reason: 'error', failure: { code: 'ATTACHMENT_NOT_FOUND', message: 'Attachment object is missing.' } },
          }
        }
        return { chunks: [{ type: 'finish', reason: { kind: 'stop' } } as StreamChunk], done: true, finished: { reason: 'stop' } }
      },
      close: async () => undefined,
    })

    const chunks: StreamChunk[] = []
    for await (const chunk of adapter.stream({
      provider: 'remote', model: 'p::m', messages: [imageMessage('sha256:local')],
    } as never)) chunks.push(chunk)

    // Retried exactly once, re-uploaded, and the reply came through.
    expect(opens).toBe(2)
    expect(copies).toBe(2)
    expect(chunks.filter(chunk => chunk.type === 'finish')).toHaveLength(1)
    expect(chunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
    // The second attempt cites the freshly minted reference.
    const retried = opened[1]!.messages as Array<{ content: Array<{ attachment: { attachmentId: string } }> }>
    expect(retried[0]!.content[0]!.attachment.attachmentId).toBe('sha256:copy-2')
  })

  it('does not retry a different failure and surfaces it unchanged', async () => {
    // Only a lost attachment is recoverable; everything else must reach the
    // caller as-is rather than being retried behind its back.
    let opens = 0
    const adapter = new RemoteModelAdapter({
      hostId: 'host-1',
      hostName: 'Desk',
      models: () => [{ id: 'p::m', provider: 'p', model: 'm', name: 'M' }],
      list: async () => ({ enabled: true, models: [] }),
      copyImage: async () => ({ attachmentId: 'sha256:copy', mediaType: 'image/png', bytes: 10, width: 1, height: 1 }),
      open: async (request: { streamId: string }) => { opens += 1; return { streamId: request.streamId } },
      drain: async () => ({
        chunks: [],
        done: true,
        finished: { reason: 'error', failure: { code: 'QUOTA', message: 'quota exceeded' } },
      }),
      close: async () => undefined,
    })

    const chunks: StreamChunk[] = []
    for await (const chunk of adapter.stream({
      provider: 'remote', model: 'p::m', messages: [imageMessage('sha256:local')],
    } as never)) chunks.push(chunk)

    expect(opens).toBe(1)
    expect(chunks).toHaveLength(1)
    expect(chunks[0]).toMatchObject({ type: 'finish', reason: { kind: 'error', failure: { code: 'QUOTA', message: 'quota exceeded' } } })
  })

  it('replaces a local image reference with the Host reference as returned', async () => {
    // A local attachmentId is a handle into this machine's storage; the Host
    // cannot resolve it and would answer ATTACHMENT_NOT_FOUND. The Host's whole
    // reference is used, because it normalized the image.
    const copied: string[] = []
    const { adapter, opened } = adapterWith(async ref => {
      copied.push(ref.attachmentId)
      return { attachmentId: 'sha256:hostside', mediaType: 'image/webp', bytes: 42, width: 8, height: 6 }
    })
    const messages = [imageMessage('sha256:local')]
    for await (const _chunk of adapter.stream({ provider: 'remote', model: 'p::m', messages, sessionId: 'sess-1' } as never)) { /* drain */ }

    expect(copied).toEqual(['sha256:local'])
    const sent = opened[0]!.messages as Array<{ content: Array<{ attachment: Record<string, unknown> }> }>
    // The Host's normalized metadata wins: it validated against its own store.
    expect(sent[0]!.content[0]!.attachment).toMatchObject({
      attachmentId: 'sha256:hostside', mediaType: 'image/webp', bytes: 42, width: 8, height: 6,
    })
    // The caller's own messages are not mutated.
    expect((messages[0]!.content[0] as { attachment: { attachmentId: string } }).attachment.attachmentId).toBe('sha256:local')
  })

  it('copies one attachment once even when it appears in several turns', async () => {
    const copied: string[] = []
    const { adapter } = adapterWith(async ref => {
      copied.push(ref.attachmentId)
      return { attachmentId: 'sha256:hostside' }
    })
    const messages = [imageMessage('sha256:local'), imageMessage('sha256:local')]
    for await (const _chunk of adapter.stream({ provider: 'remote', model: 'p::m', messages } as never)) { /* drain */ }
    expect(copied).toEqual(['sha256:local'])
  })

  it('does not copy an image that was already offloaded to text', async () => {
    // An offloaded block no longer takes part in the request, so shipping its
    // bytes would be pure waste.
    const copied: string[] = []
    const { adapter, opened } = adapterWith(async ref => {
      copied.push(ref.attachmentId)
      return { attachmentId: 'sha256:hostside' }
    })
    const messages = [imageMessage('sha256:local', true)]
    for await (const _chunk of adapter.stream({ provider: 'remote', model: 'p::m', messages } as never)) { /* drain */ }

    expect(copied).toEqual([])
    const sent = opened[0]!.messages as Array<{ content: Array<{ attachment: { attachmentId: string } }> }>
    expect(sent[0]!.content[0]!.attachment.attachmentId).toBe('sha256:local')
  })

  it('leaves messages untouched when the transport cannot copy images', async () => {
    // A Host without the upload route keeps the previous text-only behaviour
    // rather than failing the whole call here.
    const { adapter, opened } = adapterWith(undefined)
    const messages = [imageMessage('sha256:local')]
    for await (const _chunk of adapter.stream({ provider: 'remote', model: 'p::m', messages } as never)) { /* drain */ }
    expect(opened[0]!.messages).toBe(messages)
  })

  it('reports a failed copy instead of sending an unresolvable reference', async () => {
    const { adapter } = adapterWith(async () => { throw new Error('Host rejected the image') })
    const chunks: StreamChunk[] = []
    for await (const chunk of adapter.stream({ provider: 'remote', model: 'p::m', messages: [imageMessage('sha256:local')] } as never)) chunks.push(chunk)

    const finish = chunks.find(chunk => chunk.type === 'finish')
    // Exactly one terminal result, and it explains the image problem.
    expect(chunks.filter(chunk => chunk.type === 'finish')).toHaveLength(1)
    expect(finish).toBeDefined()
  })
})

describe('host attachment intake', () => {
  const png = Buffer.from('89504e470d0a1a0a', 'hex').toString('base64')

  function hostWith(
    store: { saveImage?: (input: { data: Uint8Array; mediaType: string }) => Promise<{ attachmentId: unknown; mediaType: unknown; bytes: unknown; width: unknown; height: unknown }> },
    allowed = true,
    sharing = { enabled: true, models: ['p::m'] },
  ) {
    const llm: LlmLike = {
      listProviders: () => [],
      listModels: async () => [],
      resolveModelInfo: async (_p, id) => ({ id }),
      stream: async function* () { yield { type: 'finish', reason: { kind: 'stop' } } as StreamChunk },
    }
    const policy = { ...DEFAULT_STORE, host: { ...DEFAULT_STORE.host, ...sharing } }
    return new ModelShareHost(llm, { read: async () => policy } as never, undefined, 'a', { active: 0 }, () => allowed,
      store.saveImage === undefined ? undefined : { saveImage: store.saveImage })
  }

  it('stores an image and answers with this Host reference', async () => {
    const saved: Array<{ bytes: number; mediaType: string }> = []
    const host = hostWith({
      saveImage: async input => {
        saved.push({ bytes: input.data.byteLength, mediaType: input.mediaType })
        // The normalized form the store reports back.
        return { attachmentId: 'sha256:hostcopy', mediaType: 'image/jpeg', bytes: 6, width: 2, height: 1 }
      },
    })
    await expect(host.attach({ mediaType: 'image/png', data: png })).resolves.toEqual({
      image: { attachmentId: 'sha256:hostcopy', mediaType: 'image/jpeg', bytes: 6, width: 2, height: 1 },
    })
    expect(saved).toEqual([{ bytes: 8, mediaType: 'image/png' }])
  })

  it('returns the stored metadata, not the submitted metadata', async () => {
    // `saveImage` normalizes: format, size and dimensions may change. The
    // borrower must cite what the Host actually stored, or `readImage` fails
    // its validation later.
    const host = hostWith({
      saveImage: async () => ({ attachmentId: 'sha256:normalized', mediaType: 'image/webp', bytes: 99, width: 100, height: 200 }),
    })
    const result = await host.attach({ mediaType: 'image/png', data: png }) as { image: { mediaType: string; bytes: number; width: number; height: number } }
    expect(result.image).toMatchObject({ mediaType: 'image/webp', bytes: 99, width: 100, height: 200 })
  })

  it('refuses to accept images when this device may not be controlled', async () => {
    // The same gate as list/open: a Host that refuses remote control must not
    // become an image dumping ground either.
    const host = hostWith({ saveImage: async () => ({ attachmentId: 'sha256:hostcopy', mediaType: 'image/png', bytes: 8, width: 1, height: 1 }) }, false)
    await expect(host.attach({ mediaType: 'image/png', data: png }))
      .rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
  })

  it('refuses to accept images while sharing is off', async () => {
    // The gate follows lending, not just the control switch: images only travel
    // to serve a borrowed model call, so a Host sharing nothing must not become
    // storage for a peer.
    const host = hostWith({ saveImage: async () => ({ attachmentId: 'sha256:hostcopy', mediaType: 'image/png', bytes: 8, width: 1, height: 1 }) }, true, { enabled: false, models: [] })
    await expect(host.attach({ mediaType: 'image/png', data: png }))
      .rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
  })

  it('refuses to accept images when sharing is on but no model is shared', async () => {
    const host = hostWith({ saveImage: async () => ({ attachmentId: 'sha256:hostcopy', mediaType: 'image/png', bytes: 8, width: 1, height: 1 }) }, true, { enabled: true, models: [] })
    await expect(host.attach({ mediaType: 'image/png', data: png }))
      .rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
  })

  it('accepts many images on one connection', async () => {
    // A per-connection image-count budget would break the very case this
    // feature exists for: one message with several pictures, or several turns
    // that each read one. There is deliberately no such cap.
    const host = hostWith({ saveImage: async () => ({ attachmentId: `sha256:${Math.random()}`, mediaType: 'image/png', bytes: 8, width: 1, height: 1 }) })
    for (let i = 0; i < 12; i++) {
      await expect(host.attach({ mediaType: 'image/png', data: png })).resolves.toBeDefined()
    }
  })

  it('does not cap cumulative bytes, because it could not reclaim them', async () => {
    // `AttachmentStore` exposes no delete, so a cumulative cap here would only
    // refuse calls while the bytes stayed on disk — a limit that bounds nothing.
    // The stored objects belong to the Host's own attachment store.
    const host = hostWith({ saveImage: async () => ({ attachmentId: `sha256:${Math.random()}`, mediaType: 'image/png', bytes: 8, width: 1, height: 1 }) })
    const big = Buffer.alloc(3 * 1024 * 1024, 1).toString('base64')
    for (let i = 0; i < 3; i++) {
      await expect(host.attach({ mediaType: 'image/png', data: big })).resolves.toBeDefined()
    }
  })

  it('reports an unsupported store instead of pretending to store', async () => {
    const host = hostWith({})
    await expect(host.attach({ mediaType: 'image/png', data: png }))
      .rejects.toMatchObject({ code: 'FEATURE_NOT_SUPPORTED' })
  })
})

describe('lending concurrency', () => {
  it('expires an unread stream without releasing a still-running provider slot', async () => {
    const store = await temporaryStore()
    await store.write({ ...DEFAULT_STORE, host: { ...DEFAULT_STORE.host, enabled: true, maxConcurrent: 1, models: ['p::m'] } })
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
    finishRead({ ...DEFAULT_STORE, host: { ...DEFAULT_STORE.host, enabled: true, models: ['p::m'] } })
    await rejected
    expect(invoke).not.toHaveBeenCalled()
  })
  it('bounds completed unread streams across connections until they are drained', async () => {
    const store = await temporaryStore()
    await store.write({ ...DEFAULT_STORE, host: { ...DEFAULT_STORE.host, enabled: true, maxConcurrent: 1, models: ['p::m'] } })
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
    await store.write({ ...DEFAULT_STORE, host: { ...DEFAULT_STORE.host, enabled: true, maxConcurrent: 1, models: ['p::m'] } })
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
    await store.write({ ...DEFAULT_STORE, host: { ...DEFAULT_STORE.host, enabled: true, models: ['p::m'] } })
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
    await store.write({ ...DEFAULT_STORE, host: { ...DEFAULT_STORE.host, enabled: true, models: ['p::m'] } })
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
    await store.write({ ...DEFAULT_STORE, host: { ...DEFAULT_STORE.host, enabled: true, models: ['p::m'] } })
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
    await store.write({ ...DEFAULT_STORE, host: { ...DEFAULT_STORE.host, enabled: true, models: ['p::m'] } })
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
    await store.write({ ...DEFAULT_STORE, host: { ...DEFAULT_STORE.host, enabled: true, models: ['p::m'] } })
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
    await store.write({ ...DEFAULT_STORE, host: { ...DEFAULT_STORE.host, enabled: true, models: ['p::m'] } })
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
  return { ...DEFAULT_STORE.host, enabled: true, ...overrides }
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
    await store.write({ ...DEFAULT_STORE, host: { ...DEFAULT_STORE.host, enabled: true, models: ['openrouter::org/model:version'] } })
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
  it('lends nothing while disabled', () => {
    const lending = policy({ models: ['p::m'] })
    expect(grantAllows({ ...lending, enabled: false }, 'p', 'm')).toBe(false)
  })

  it('a rule with exact routes covers exactly those models', () => {
    const lending = policy({ models: ['p::m1'] })
    expect(grantAllows(lending, 'p', 'm1')).toBe(true)
    expect(grantAllows(lending, 'p', 'm2')).toBe(false)
  })

  it('one rule can mix models from several providers', () => {
    const lending = policy({ models: ['p::m1', 'other::n1'] })
    expect(grantAllows(lending, 'p', 'm1')).toBe(true)
    expect(grantAllows(lending, 'other', 'n1')).toBe(true)
    expect(grantAllows(lending, 'other', 'n2')).toBe(false)
  })

  it('a provider wildcard covers whatever that provider advertises', () => {
    const lending = policy({ models: ['p::*'] })
    expect(grantAllows(lending, 'p', 'anything')).toBe(true)
    expect(grantAllows(lending, 'other', 'anything')).toBe(false)
  })

  it('a shared model is not scoped per device', () => {
    // Access is governed by the host-control switch, not by per-rule device
    // lists, so the same route is shared with whichever peer is connected.
    const lending = policy({ models: ['p::m'] })
    expect(grantAllows(lending, 'p', 'm')).toBe(true)
  })

  it('several shared models are additive', () => {
    const lending = policy({ models: ['p::m1', 'p::m2'] })
    expect(grantAllows(lending, 'p', 'm1')).toBe(true)
    expect(grantAllows(lending, 'p', 'm2')).toBe(true)
  })

  it('allowedRoutes returns the whole shared set', () => {
    const lending = policy({ models: ['p::m1', 'q::*', 'p::m2'] })
    expect([...allowedRoutes(lending)]).toEqual(['p::m1', 'q::*', 'p::m2'])
  })

  it('allowedRoutes is empty while lending is off', () => {
    const lending = policy({ models: ['p::m'] })
    expect([...allowedRoutes({ ...lending, enabled: false })]).toEqual([])
  })
})

describe('borrowed request options', () => {
  it('passes one-shot system instructions and stop sequences to the lending provider', async () => {
    const store = await temporaryStore()
    await store.write({ ...DEFAULT_STORE, host: { ...DEFAULT_STORE.host, enabled: true, models: ['p::m'] } })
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
  it('ignores legacy per-device restrictions instead of honouring them', () => {
    // Older files carried `allowedDevices` and per-rule `devices`. Access now
    // follows the host-control switch, so those fields are dropped rather than
    // silently preserved as a second, unmaintained gate.
    const store = normalizeStore({
      host: {
        enabled: true,
        allowedDevices: ['device-a'],
        rules: [{ models: ['p::m'], devices: ['device-b'] }],
      },
    })
    expect(store.host).not.toHaveProperty('allowedDevices')
    // The old rule shape is flattened into the shared set so an existing
    // configuration keeps working across the upgrade.
    expect(store.host.models).toEqual(['p::m'])
    expect(grantAllows(store.host, 'p', 'm')).toBe(true)
  })
  it('falls back to safe defaults for garbage input', () => {
    const store = normalizeStore({ host: 'nope', borrower: 42 })
    expect(store.host.enabled).toBe(false)
    expect(store.host.maxConcurrent).toBe(DEFAULT_STORE.host.maxConcurrent)
    expect(store.host.models).toEqual([])
    expect(store.borrower.sources).toEqual({})
  })

  it('drops routes that are not valid route keys', () => {
    const store = normalizeStore({
      host: { models: ['bad-route', 'p::m', 'p::*', ' q::n '] },
    })
    expect(store.host.models).toEqual(['p::m', 'p::*', 'q::n'])
  })

  it('accepts a flat shared list and flattens legacy rules together', () => {
    const store = normalizeStore({
      host: {
        models: ['p::m'],
        rules: [{ models: ['p::m', 'q::n'] }],
      },
    })
    expect(store.host.models).toEqual(['p::m', 'q::n'])
  })

  it('clamps concurrency into the supported range', () => {
    expect(normalizeStore({ host: { maxConcurrent: 0 } }).host.maxConcurrent).toBe(1)
    expect(normalizeStore({ host: { maxConcurrent: 999 } }).host.maxConcurrent).toBe(16)
  })

  it('keeps the cached Host name for offline display', () => {
    const store = normalizeStore({ borrower: { sources: { 'host-1': { enabled: true, models: [], hostName: 'Desk' } } } })
    expect(store.borrower.sources['host-1']).toEqual({ enabled: true, models: [], hostName: 'Desk' })
  })
})

describe('store persistence', () => {
  it('serializes updates across store instances and rejects stale replacements', async () => {
    const store = await temporaryStore()
    const other = new ModelShareStoreFile(store.path.replace(/[\\/][^\\/]+$/, ''))
    const initial = await store.read()
    await Promise.all([
      store.update(current => ({ ...current, host: { ...current.host, enabled: true } })),
      other.update(current => ({ ...current, host: { ...current.host, maxConcurrent: 5 } })),
    ])
    const latest = await new ModelShareStoreFile(store.path.replace(/[\\/][^\\/]+$/, '')).read()
    expect(latest.host.enabled).toBe(true)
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
    const stop = store.watch(next => seen.push(next.host.enabled))
    try {
      // Simulate an operator editing the file through another process.
      const other = new ModelShareStoreFile(directory)
      await other.update(current => ({ ...current, host: { ...current.host, enabled: true } }))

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
    store.watch(next => stopped.push(next.host.enabled))()

    const revoked: boolean[] = []
    const stopSecond = store.watch(next => revoked.push(next.host.enabled))
    try {
      const other = new ModelShareStoreFile(directory)
      await other.update(current => ({ ...current, host: { ...current.host, enabled: true } }))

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
    const stopFirst = store.watch(next => first.push(next.host.enabled))
    const stopSecond = store.watch(next => second.push(next.host.enabled))
    try {
      // Leaving one subscriber must not close the shared handle for the other.
      stopFirst()
      const other = new ModelShareStoreFile(directory)
      await other.update(current => ({ ...current, host: { ...current.host, enabled: true } }))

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
