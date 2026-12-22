/**
 * [model-sharing] Policy and routing invariants for the rule-based lending
 * format (`rules: [{models}]`).
 */
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import {
  LlmRuntime,
  type AdapterRegistrationHandle,
  type GenerateOptions,
  type LlmAdapter,
  type StreamChunk,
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
  setHostSharedModels,
  type HostLendingPolicy,
} from '../src/model-share/index.js'
import { BorrowerRuntime, modelShareSyncDue, type LlmRegistryLike } from '../src/model-share/borrower.js'
import { REMOTE_HOST_PROVIDER_ID } from '../src/model-share/adapter.js'
import { BorrowerCoordinator } from '../src/model-share/borrower-coordinator.js'
import { ModelShareHost, type HostLendingBudget, type LlmLike } from '../src/model-share/host.js'
import { RemoteModelAdapter } from '../src/model-share/adapter.js'
import { explainHostRejection } from '../src/model-share/failures.js'
import { ClientModeError } from '../src/client-runtime-contract.js'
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
      expect((await adapter.listModels('remote')).map(model => model.id)).toEqual(['host-1::a::m1', 'host-1::b::m2'])
      expect(borrower.describeBorrower()[0]?.models).toEqual(bothProviders.map(({ id, name }) => ({ id, name })))
      expect(release).not.toHaveBeenCalled()

      // The in-flight reply is unaffected.
      finishDrain({ chunks: [{ type: 'finish', reason: { kind: 'stop' } } as StreamChunk], done: true, finished: { reason: 'stop' } })
      await first

      // Recovery: a complete answer now removes b::m2 because the Host really
      // stopped sharing it.
      view = { enabled: true, models: [bothProviders[0]!] }
      await borrower.refresh('host-1', 'DESK-TEST', transport)
      expect((await adapter.listModels('remote')).map(model => model.id)).toEqual(['host-1::a::m1'])
      expect(borrower.describeBorrower()[0]?.models).toEqual([{ id: bothProviders[0]!.id, name: bothProviders[0]!.name }])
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
      expect(borrower.describeBorrower()[0]?.models).toEqual([])
      expect(release).not.toHaveBeenCalled()
      borrower.unregister('host-1')
      expect(release).toHaveBeenCalledTimes(1)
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
      expect(release).not.toHaveBeenCalled()
      borrower.close()
      expect(release).toHaveBeenCalledTimes(1)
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

      // Rename the model while the stream is running. The provider label is
      // fixed now, so the lender's rename surfaces on the model instead.
      await borrower.refresh('host-1', 'New Name', transport)
      expect(release).not.toHaveBeenCalled()
      // The provider identity does not move with a rename any more.
      expect(adapter.providerInfo('remote')).toMatchObject({ name: 'Remote Host' })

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

  it('labels borrowed models with the device directory name, not the cached one', async () => {
    // The borrower shows "device / model". That device label has to match what
    // the Remote settings page shows, so the live directory wins over whatever
    // the borrow policy cached when the source was first enabled.
    const store = await temporaryStore()
    await store.update(current => ({
      ...current,
      borrower: { sources: { 'host-1': { enabled: true, models: [], hostName: 'Stale Cache' } } },
    }))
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
        deviceName: async (deviceId: string) => deviceId === 'host-1' ? 'Real Device' : undefined,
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
          }
        },
      },
      applyLendingPolicy: () => 0,
      isClosed: () => false,
    })
    try {
      await coordinator.resync()
      expect(created).toEqual(['Real Device'])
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

  function hostWith(
    allowed = true,
    sharing = { models: ['p::m'] },
  ) {
    const llm: LlmLike = {
      supportsRequestAttachments: true,
      deriveRequestImage: async () => { throw new Error('No provider image read expected.') },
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

  it('bounds unopened staged attachments globally, carries staged bytes into open, and reclaims on close/TTL/closeAll', async () => {
    const shared = { active: 0, retained: 0, stagedBytes: 0 }
    const llm: LlmLike = {
      supportsRequestAttachments: true,
      deriveRequestImage: async () => { throw new Error('No provider image read expected.') },
      listProviders: () => [],
      listModels: async () => [],
      resolveModelInfo: async (_p, id) => ({ id }),
      stream: async function* () { yield { type: 'finish', reason: { kind: 'stop' } } as StreamChunk },
    }
    const policy = { ...DEFAULT_STORE, host: { ...DEFAULT_STORE.host, models: ['p::m'] } }
    const hostA = new ModelShareHost(llm, { read: async () => policy } as never, undefined, 'a', shared, () => true)
    const hostB = new ModelShareHost(llm, { read: async () => policy } as never, undefined, 'b', shared, () => true)
    try {
      // 1. Unopened staged streams count toward the global 32-stream limit.
      for (let i = 0; i < 32; i++) {
        await hostA.attach('a', { streamId: `staged-${i}`, attachmentId: `staged-${i}:img`, mediaType: 'image/png', data: png })
      }
      await expect(hostB.attach('b', { streamId: 'staged-33', attachmentId: 'staged-33:img', mediaType: 'image/png', data: png }))
        .rejects.toMatchObject({ code: 'RATE_LIMITED' })

      // 2. Closing an unopened stream frees its staged slot and bytes immediately.
      await hostA.close('a', { streamId: 'staged-0' })
      await expect(hostB.attach('b', { streamId: 'staged-33', attachmentId: 'staged-33:img', mediaType: 'image/png', data: png }))
        .resolves.toEqual({ attachmentId: 'staged-33:img' })

      // 3. Staged bytes carry into open(), reject 20 MiB overflow before open, and reject attach after open.
      hostA.closeAll()
      hostB.closeAll()
      expect(shared.retained).toBe(0)
      expect(shared.stagedBytes).toBe(0)

      const hostC = new ModelShareHost(llm, { read: async () => policy } as never, undefined, 'c', shared, () => true)
      const eightMb = Buffer.alloc(8 * 1024 * 1024, 1).toString('base64')
      await hostC.attach('c', { streamId: 'carry', attachmentId: 'carry:1', mediaType: 'image/png', data: eightMb })
      await hostC.attach('c', { streamId: 'carry', attachmentId: 'carry:2', mediaType: 'image/png', data: eightMb })
      await expect(hostC.attach('c', { streamId: 'carry', attachmentId: 'carry:3', mediaType: 'image/png', data: eightMb }))
        .rejects.toMatchObject({ code: 'RATE_LIMITED' })
      await hostC.open('c', {
        modelId: 'p::m',
        streamId: 'carry',
        messages: [{ role: 'user', content: [{ type: 'image', attachment: { attachmentId: 'carry:1' } }] }],
      })
      await expect(hostC.attach('c', { streamId: 'carry', attachmentId: 'carry:4', mediaType: 'image/png', data: eightMb }))
        .rejects.toMatchObject({ code: 'REQUEST_CONFLICT' })
      hostC.closeAll()
    } finally {
      hostA.closeAll()
      hostB.closeAll()
    }
  })

  it('isolates per-request attachments, rejects non-canonical base64, overwrites, and forged refs, and projects offloaded images without Host local lookup', async () => {
    const seenRequests: Array<{ messages: unknown[]; attachments?: { readImageRequest: Function; imageHostPath: Function } }> = []
    const llm: LlmLike = {
      supportsRequestAttachments: true,
      deriveRequestImage: async () => { throw new Error('No provider image read expected.') },
      listProviders: () => [],
      listModels: async () => [],
      resolveModelInfo: async (_p, id) => ({ id }),
      stream: async function* (options) {
        seenRequests.push({
          messages: options.messages as unknown[],
          attachments: options.attachments as { readImageRequest: Function; imageHostPath: Function } | undefined,
        })
        yield { type: 'finish', reason: { kind: 'stop' } } as StreamChunk
      },
    }
    const policy = { ...DEFAULT_STORE, host: { ...DEFAULT_STORE.host, models: ['p::m'] } }
    const host = new ModelShareHost(llm, { read: async () => policy } as never, undefined, 'a', { active: 0 }, () => true)
    try {
      // Non-canonical base64 rejected.
      await expect(host.attach('a', { streamId: 's1', attachmentId: 's1:img', mediaType: 'image/png', data: '!!!bad\nbase64@@@' }))
        .rejects.toMatchObject({ code: 'INVALID_MESSAGE' })

      // Duplicate attachmentId overwrite on the same stream rejected.
      await host.attach('a', { streamId: 's1', attachmentId: 's1:img', mediaType: 'image/png', data: png })
      await expect(host.attach('a', { streamId: 's1', attachmentId: 's1:img', mediaType: 'image/png', data: png }))
        .rejects.toMatchObject({ code: 'REQUEST_CONFLICT' })

      // Stream 'a' vs 'a:b' prefix collision cannot delete 'a:b' image.
      await host.attach('a', { streamId: 'a', attachmentId: 'a:img', mediaType: 'image/png', data: png })
      await host.attach('a', { streamId: 'a:b', attachmentId: 'a:b:img', mediaType: 'image/png', data: png })
      await host.close('a', { streamId: 'a' })

      // Forged reference to another stream's attachment or Host local sha256 rejected on open (and reclaims staged bytes).
      await expect(host.open('a', {
        modelId: 'p::m',
        streamId: 'a:b',
        messages: [{ role: 'user', content: [{ type: 'image', attachment: { attachmentId: 's1:img' } }] }],
      })).rejects.toMatchObject({ code: 'INVALID_MESSAGE' })

      // Valid open on a fresh stream with both retained (s-valid:img) and offloaded (sha256:hostlocal) image.
      await host.attach('a', { streamId: 's-valid', attachmentId: 's-valid:img', mediaType: 'image/png', data: png })
      await host.open('a', {
        modelId: 'p::m',
        streamId: 's-valid',
        messages: [{
          role: 'user',
          content: [
            { type: 'image', attachment: { attachmentId: 'sha256:hostlocal', mediaType: 'image/png', bytes: 10, width: 1, height: 1 }, offloaded: true },
            { type: 'image', attachment: { attachmentId: 's-valid:img', mediaType: 'image/png', bytes: 8, width: 1, height: 1 } },
          ],
        }],
      })
      await vi.waitFor(() => expect(seenRequests).toHaveLength(1))
      const req = seenRequests[0]!
      // Offloaded image was projected to text without calling Host local imageHostPath.
      const msgContent = (req.messages[0] as { content: Array<{ type: string; text?: string }> }).content
      expect(msgContent[0]?.type).toBe('text')
      expect(msgContent[0]?.text).toContain('No local normalized image path is available')
      // Request-scoped attachments only resolves this stream's image and returns undefined for imageHostPath.
      expect(req.attachments?.imageHostPath({ attachmentId: 's-valid:img' })).toBeUndefined()
      await expect(req.attachments?.readImageRequest({ attachmentId: 's1:img' }, { width: 100, height: 100, maxBytes: 1024 }))
        .rejects.toMatchObject({ code: 'ATTACHMENT_NOT_FOUND' })
    } finally {
      host.closeAll()
    }
  })

  it('fails closed when the Host runtime lacks request-scoped attachments', async () => {
    const llm: LlmLike = {
      listProviders: () => [],
      listModels: async () => [],
      resolveModelInfo: async (_p, id) => ({ id }),
      stream: async function* () { yield { type: 'finish', reason: { kind: 'stop' } } as StreamChunk },
    }
    const policy = { ...DEFAULT_STORE, host: { ...DEFAULT_STORE.host, models: ['p::m'] } }
    const host = new ModelShareHost(llm, { read: async () => policy } as never, undefined, 'a')
    await expect(host.attach('a', { streamId: 's1', attachmentId: 's1:img', mediaType: 'image/png', data: png }))
      .rejects.toMatchObject({ code: 'UNSUPPORTED_CONTENT' })
    // Direct callers cannot bypass the missing runtime capability through open.
    await expect(host.open('a', {
      modelId: 'p::m',
      streamId: 's1',
      messages: [{ role: 'user', content: [{ type: 'image', attachment: { attachmentId: 'sha256:forged' } }] }],
    })).rejects.toMatchObject({ code: 'UNSUPPORTED_CONTENT' })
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

  it('aborts a pending open when applyPolicy removes its model and wakes parked drain with cancelled finish', async () => {
    let finishRead!: (value: ModelShareStore) => void
    let readCount = 0
    const read = vi.fn(() => new Promise<ModelShareStore>(resolve => {
      readCount += 1
      if (readCount === 1) finishRead = resolve
      else resolve({ ...DEFAULT_STORE, host: { ...DEFAULT_STORE.host, models: ['p::other'] } })
    }))
    const invoke = vi.fn(async function* () {
      yield { type: 'finish', reason: { kind: 'stop' } } as StreamChunk
    })
    const llm: LlmLike = { listProviders: () => [], listModels: async () => [], resolveModelInfo: async (_p, id) => ({ id }), stream: invoke }
    const host = new ModelShareHost(llm, { read } as unknown as ModelShareStoreFile, undefined, 'a')
    const opening = host.open('a', { modelId: 'p::m', streamId: 'pending-s', messages: [{}] })
    const rejected = expect(opening).rejects.toThrow()
    host.applyPolicy({ enabled: true, models: ['p::other'], modelNames: {}, maxConcurrent: 2 })
    finishRead({ ...DEFAULT_STORE, host: { ...DEFAULT_STORE.host, models: ['p::m', 'p::other'] } })
    await rejected
    expect(invoke).not.toHaveBeenCalled()

    // Now test parked drain returning done: true + finished: { reason: 'cancelled' } on revokeAll.
    const neverEndingStore = { read: async () => ({ ...DEFAULT_STORE, host: { ...DEFAULT_STORE.host, models: ['p::other'] } }) }
    const host2 = new ModelShareHost({
      ...llm,
      stream: async function* ({ signal }) {
        await new Promise<void>(resolve => {
          (signal as AbortSignal).addEventListener('abort', () => resolve(), { once: true })
        })
      },
    }, neverEndingStore as unknown as ModelShareStoreFile, undefined, 'a')
    await host2.open('a', { modelId: 'p::other', streamId: 'parked-s', messages: [{}] })
    const parked = host2.drain('a', { streamId: 'parked-s', waitMs: 5000 })
    await Promise.resolve()
    host2.revokeAll()
    await expect(parked).resolves.toEqual({
      streamId: 'parked-s',
      chunks: [],
      done: true,
      finished: { reason: 'cancelled' },
    })
    host2.closeAll()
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
    expect(JSON.stringify(finish)).toContain('shared stream can buffer')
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

  it('delivers the buffer-limit error only after all previously accepted chunks', async () => {
    const store = await temporaryStore()
    await store.write({ ...DEFAULT_STORE, host: { ...DEFAULT_STORE.host, models: ['p::m'] } })
    const host = new ModelShareHost({
      listProviders: () => [],
      listModels: async () => [],
      resolveModelInfo: async (_provider, model) => ({ id: model }),
      stream: async function* () {
        for (let i = 0; i <= 4096; i++) yield { type: 'text-delta', index: 0, text: String(i) }
      },
    }, store, undefined, 'a')
    const streamId = 'burst-limit'
    await host.open('a', { modelId: 'p::m', streamId, messages: [{}] })
    await vi.waitFor(() => expect(host.concurrencySnapshot().active).toBe(0))
    for (let offset = 0; offset < 4096; offset += 512) {
      const batch = await host.drain('a', { streamId })
      expect(batch.finished).toBeUndefined()
      expect(batch.done).toBe(false)
      expect(batch.chunks).toEqual(Array.from({ length: 512 }, (_, i) => ({
        type: 'text-delta', index: 0, text: String(offset + i),
      })))
    }
    const last = await host.drain('a', { streamId })
    expect(last.finished?.failure?.code).toBe('MODEL_SHARE_BUFFER_LIMIT')
    expect(last.chunks).toMatchObject([{ type: 'finish', reason: { kind: 'error' } }])
    expect(host.concurrencySnapshot().retained).toBe(0)
    host.closeAll()
  })

  it('buffers a burst of >512 small reasoning chunks within the byte ceiling and drains in bounded batches', async () => {
    const store = await temporaryStore()
    await store.write({ ...DEFAULT_STORE, host: { ...DEFAULT_STORE.host, models: ['p::m'] } })
    const totalDeltas = 700
    const llm: LlmLike = {
      listProviders: () => [],
      listModels: async () => [],
      resolveModelInfo: async (_provider, model) => ({ id: model }),
      stream: async function* () {
        for (let i = 0; i < totalDeltas; i++) yield { type: 'reasoning-delta', index: 0, text: 'a' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    }
    const host = new ModelShareHost(llm, store, undefined, 'a')
    const batchSizes: number[] = []
    const adapter = new RemoteModelAdapter({
      hostId: 'a', hostName: 'Desk', models: () => [], list: async () => ({ enabled: true, models: [] }),
      open: async request => {
        const opened = await host.open('a', request)
        await vi.waitFor(() => expect(host.concurrencySnapshot().active).toBe(0))
        return opened
      },
      drain: async (streamId, waitMs) => {
        const batch = await host.drain('a', { streamId, waitMs })
        batchSizes.push(batch.chunks.length)
        return batch
      },
      close: async streamId => { await host.close('a', { streamId }) },
    })
    const chunks: StreamChunk[] = []
    for await (const chunk of adapter.stream({ provider: 'remote', model: 'p::m', messages: [{}] } as unknown as GenerateOptions)) chunks.push(chunk)
    expect(chunks.filter(chunk => chunk.type === 'reasoning-delta')).toHaveLength(totalDeltas)
    expect(chunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
    expect(batchSizes.every(size => size <= 512)).toBe(true)
    expect(batchSizes.length).toBeGreaterThanOrEqual(2)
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
  it('keeps existing shared models enabled when migrating the flat list', () => {
    const store = normalizeStore({
      host: {
        models: ['p::m'],
        allowedDevices: ['device-a'],
        rules: [{ models: ['q::n'], devices: ['device-b'] }],
      },
    })
    expect(store.host).not.toHaveProperty('allowedDevices')
    expect(store.host).not.toHaveProperty('rules')
    expect(store.host.enabled).toBe(true)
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
    expect(normalizeStore({ host: { maxConcurrent: 999 } }).host.maxConcurrent).toBe(32)
    // Default raised to 8 so a fresh Host can serve a few peers at once.
    expect(normalizeStore({}).host.maxConcurrent).toBe(8)
  })

  it('keeps renamed models only for routes that are actually shared', () => {
    // A rename is a per-route override; anything for an unshared route is
    // dropped so a stale name cannot resurface if the model is shared again.
    const store = normalizeStore({
      host: {
        models: ['p::a', 'p::b'],
        modelNames: { 'p::a': '  Fast model  ', 'p::b': '   ', 'p::gone': 'Stale' },
      },
    })
    expect(store.host.modelNames).toEqual({ 'p::a': 'Fast model' })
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
  it('serves every Host under one provider id', () => {
    // Aggregation means the provider id no longer varies per device; only the
    // model id carries the source.
    expect(REMOTE_HOST_PROVIDER_ID).toBe('remote-host')
    expect(REMOTE_HOST_PROVIDER_ID).toBe('remote-host')
    expect(REMOTE_HOST_PROVIDER_ID).toBe('remote-host')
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

  it('publishes the catalog on first registration and on every Host added later', async () => {
    // Two ordering hazards in one test: the adapter has to own the Host's
    // models *before* registration (otherwise the first publish is empty), and
    // a later Host must republish (otherwise its models never appear).
    const store = await temporaryStore()
    await store.update(current => ({
      ...current,
      borrower: { sources: { 'host-1': { enabled: true }, 'host-2': { enabled: true } } },
    }))
    const publishes: string[][] = []
    let registered: LlmAdapter | undefined
    const llm: LlmRegistryLike = {
      registerAdapter: (_providers, adapter) => {
        registered = adapter
        const handle = (() => undefined) as AdapterRegistrationHandle
        handle.replace = () => { publishes.push(['replace']) }
        return handle
      },
    }
    const modelFor = (hostId: string) => [{ id: `p::${hostId}`, provider: 'p', model: hostId, name: hostId }]
    const borrower = new BorrowerRuntime(llm, store)
    try {
      // First Host: the adapter must already list it when registration happens.
      await borrower.refresh('host-1', 'One', {
        hostId: 'host-1',
        hostName: 'One',
        list: async () => ({ enabled: true, models: modelFor('host-1') }),
        open: async () => ({ streamId: 's' }),
        drain: async () => ({ chunks: [], done: true, finished: { reason: 'stop' } }),
        close: async () => undefined,
      })
      expect(registered).toBeDefined()
      // Registration already saw the model, so the picker is never empty.
      expect((await registered!.listModels(REMOTE_HOST_PROVIDER_ID)).map(entry => entry.id))
        .toEqual(['host-1::p::host-1'])

      // Second Host must trigger a republish so the new models surface.
      await borrower.refresh('host-2', 'Two', {
        hostId: 'host-2',
        hostName: 'Two',
        list: async () => ({ enabled: true, models: modelFor('host-2') }),
        open: async () => ({ streamId: 's' }),
        drain: async () => ({ chunks: [], done: true, finished: { reason: 'stop' } }),
        close: async () => undefined,
      })
      expect(publishes.length).toBeGreaterThan(0)
      expect((await registered!.listModels(REMOTE_HOST_PROVIDER_ID)).map(entry => entry.id))
        .toEqual(['host-1::p::host-1', 'host-2::p::host-2'])
    } finally {
      borrower.close()
    }
  })

  it('retries registration after a failed first attempt instead of giving up', async () => {
    // A failed registration must not leave `aggregate` set without a handle,
    // or every later attempt would skip registering and the provider would
    // never exist.
    const store = await temporaryStore()
    await store.update(current => ({
      ...current,
      borrower: { sources: { 'host-1': { enabled: true } } },
    }))
    let attempts = 0
    const llm: LlmRegistryLike = {
      registerAdapter: () => {
        attempts += 1
        if (attempts === 1) throw new Error('registry unavailable')
        const handle = (() => undefined) as AdapterRegistrationHandle
        handle.replace = () => undefined
        return handle
      },
    }
    const transport = {
      hostId: 'host-1',
      hostName: 'One',
      models: () => [{ id: 'p::m', provider: 'p', model: 'm', name: 'M' }],
      list: async () => ({ enabled: true, models: [{ id: 'p::m', provider: 'p', model: 'm', name: 'M' }] }),
      open: async () => ({ streamId: 's' }),
      drain: async () => ({ chunks: [], done: true, finished: { reason: 'stop' } }),
      close: async () => undefined,
    }
    const borrower = new BorrowerRuntime(llm, store)
    try {
      await borrower.refresh('host-1', 'One', transport)
      expect(attempts).toBe(1)
      // The failed attempt must not be recorded as registered.
      expect(borrower.activeHosts()).toEqual([])
      // A retry registers for real.
      await borrower.refresh('host-1', 'One', transport)
      expect(attempts).toBe(2)
      expect(borrower.activeHosts()).toEqual(['host-1'])
    } finally {
      borrower.close()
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
    expect((await (adapters[0] as LlmAdapter).listModels('remote-host-1')).map(m => m.id)).toEqual(['host-1::p::new'])

    // … then the older one arrives with p::old and must be dropped.
    pending[0]!.resolve([model('p::old')])
    await first
    expect((await (adapters[0] as LlmAdapter).listModels('remote-host-1')).map(m => m.id)).toEqual(['host-1::p::new'])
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
    expect((await (adapters[0] as LlmAdapter).listModels('remote-host-1')).map(m => m.id)).toEqual(['host-1::p::live'])

    // The superseded round fails afterwards; the provider must survive it.
    pending[0]!.reject(new Error('stale failure'))
    await first
    expect((await (adapters[0] as LlmAdapter).listModels('remote-host-1')).map(m => m.id)).toEqual(['host-1::p::live'])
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
    const listed = await adapter.listModels('remote-host')
    expect(listed.map(model => model.id)).toEqual([
      'host-1::workbuddy::hy4flash-free',
      'host-1::workbuddy-global::hy4flash-free',
      'host-1::workbuddy::glm-5.3',
    ])
    // Host-qualified ids stay unique even when the bare model name repeats.
    expect(new Set(listed.map(model => model.id)).size).toBe(listed.length)
    // Labels carry the device so a rename is visible, but never the source
    // provider. Duplicate labels are allowed: the id is what must stay unique.
    expect(listed.map(model => model.name)).toEqual([
      'DESKTOP-TEST / Hy4 Flash',
      'DESKTOP-TEST / Hy4 Flash Global',
      'DESKTOP-TEST / GLM 5.3',
    ])
    expect((await adapter.resolveModel('remote-host', 'host-1::workbuddy-global::hy4flash-free')).name)
      .toBe('DESKTOP-TEST / Hy4 Flash Global')
  })

  it('keeps ids unique when two Hosts share a device name, provider and model', async () => {
    // The worst case for aggregation: two machines whose device names, provider
    // ids and model names are all identical. Only the Host id differs, so the
    // qualified id is what keeps DSH's catalog valid.
    const { RemoteModelAdapter } = await import('../src/model-share/adapter.js')
    const lent = [{ id: 'p::m', provider: 'p', model: 'm', name: 'Same' }]
    const source = (hostId: string) => ({
      hostId,
      hostName: 'Desk',
      models: () => lent,
      list: async () => ({ enabled: true, models: lent }),
      open: async () => ({ streamId: 's' }),
      drain: async () => ({ chunks: [], done: true, finished: { reason: 'stop' } }),
      close: async () => undefined,
    })
    const adapter = new RemoteModelAdapter([source('host-a'), source('host-b')])
    const listed = await adapter.listModels('remote-host')
    expect(listed.map(model => model.id)).toEqual(['host-a::p::m', 'host-b::p::m'])
    expect(new Set(listed.map(model => model.id)).size).toBe(2)
    // The labels collide here, which is expected and harmless: the picker keys
    // off the id, and the user can rename either model.
    expect(listed.map(model => model.name)).toEqual(['Desk / Same', 'Desk / Same'])
    // A qualified id still resolves to exactly one Host.
    const resolved = await adapter.resolveModel('remote-host', 'host-b::p::m')
    expect(resolved.id).toBe('host-b::p::m')
  })

  it('routes concurrent streams from different Hosts to their own Host', async () => {
    // One adapter serves every device, so the target must be request-local. When
    // it lived on a field, stream A opening on Host A and then awaiting let
    // stream B overwrite the target, and A's `close`/`drain` went to B — which
    // never had that stream, leaking A's concurrency slot.
    const { RemoteModelAdapter } = await import('../src/model-share/adapter.js')
    const calls: string[] = []
    const source = (hostId: string) => {
      const models = [{ id: 'p::m', provider: 'p', model: 'm', name: 'M' }]
      let finishOpen!: () => void
      return {
        hostId,
        hostName: hostId,
        models: () => models,
        list: async () => ({ enabled: true, models }),
        // `open` parks until released, which is exactly the window where the
        // old implementation lost the binding.
        open: async (request: { streamId: string }) => {
          calls.push(`${hostId}:open:${request.streamId}`)
          await new Promise<void>(resolve => { finishOpen = resolve })
          return { streamId: request.streamId }
        },
        drain: async (streamId: string) => {
          calls.push(`${hostId}:drain:${streamId}`)
          return { chunks: [{ type: 'finish', reason: { kind: 'stop' } }], done: true, finished: { reason: 'stop' } }
        },
        close: async (streamId: string) => { calls.push(`${hostId}:close:${streamId}`) },
        releaseOpen: () => finishOpen(),
      }
    }
    const a = source('host-a')
    const b = source('host-b')
    const adapter = new RemoteModelAdapter([a, b])

    const drainOf = async (model: string) => {
      for await (const _chunk of adapter.stream({
        provider: 'remote-host', model, messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      } as never)) { /* drain */ }
    }

    // Start A, let it park inside `open`, then run B to completion.
    const pendingA = drainOf('host-a::p::m')
    await vi.waitFor(() => expect(calls.some(call => call.startsWith('host-a:open'))).toBe(true))
    const pendingB = drainOf('host-b::p::m')
    await vi.waitFor(() => expect(calls.some(call => call.startsWith('host-b:open'))).toBe(true))

    // Release both. Each stream must be drained by the Host it opened on.
    a.releaseOpen()
    b.releaseOpen()
    await Promise.all([pendingA, pendingB])

    const opened = calls.filter(call => call.includes(':open:'))
    expect(opened).toHaveLength(2)
    for (const entry of opened) {
      const [hostId, , streamId] = entry.split(':')
      // The drain for that stream id must go back to the same Host.
      const drain = calls.find(call => call.includes(':drain:') && call.endsWith(streamId!))
      expect(drain).toBe(`${hostId}:drain:${streamId}`)
    }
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
      { provider: REMOTE_HOST_PROVIDER_ID, model: 'not-lent', messages: [] } as unknown as GenerateOptions,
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
      { provider: REMOTE_HOST_PROVIDER_ID, model: 'p::m', messages: [] } as unknown as GenerateOptions,
    )) {
      chunks.push(chunk)
    }
    expect(chunks[0]).toMatchObject({ type: 'finish', reason: { kind: 'error', failure: { code: 'BORROW_TRANSPORT_FAILED' } } })
    expect(onStale).toHaveBeenCalledWith('connection-failed')
    borrower.close()
  })

  it('cancels a withdrawn model stream while retaining the enabled source connection', async () => {
    const { borrower, adapters } = await borrowingRuntime()
    let finish!: (value: { chunks: StreamChunk[]; done: boolean }) => void
    let lending = true
    const release = vi.fn()
    const close = vi.fn(async () => { finish({ chunks: [], done: true }) })
    const transport = {
      hostId: 'host-1', hostName: 'DESK', release, close,
      list: async () => ({ enabled: lending, models: lending ? [{ id: 'p::m', provider: 'p', model: 'm', name: 'M' }] : [] }),
      open: async (request: { streamId: string }) => ({ streamId: request.streamId }),
      drain: () => new Promise<{ chunks: StreamChunk[]; done: boolean }>(resolve => { finish = resolve }),
    }
    try {
      await borrower.refresh('host-1', 'DESK', transport)
      const adapter = adapters[0] as LlmAdapter
      const iterator = adapter.stream({ provider: 'remote', model: 'p::m', messages: [{}] } as unknown as GenerateOptions)[Symbol.asyncIterator]()
      const pending = iterator.next()
      await vi.waitFor(() => expect(finish).toBeTypeOf('function'))
      lending = false
      await borrower.refresh('host-1', 'DESK', transport)
      expect(close).toHaveBeenCalledTimes(1)
      expect(release).not.toHaveBeenCalled()
      expect(borrower.activeHosts()).toEqual([])
      await pending
      await iterator.return?.()
      borrower.unregister('host-1')
      expect(release).toHaveBeenCalledTimes(1)
    } finally { borrower.close() }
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

describe('borrower connection lifetime without a provider', () => {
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

  it('keeps the list connection when the Host lends nothing, until shutdown', async () => {
    // Enabling a source owns the connection independently of model availability.
    const store = await temporaryStore()
    await store.update(current => ({
      ...current,
      borrower: { sources: { 'host-1': { enabled: true, models: [], hostName: 'DESK-TEST' } } },
    }))
    const borrower = await runtimeFor(store)
    const release = vi.fn()
    await borrower.refresh('host-1', 'DESK-TEST', stubTransport(async () => ({ enabled: false, models: [] }), release))
    expect(borrower.describeBorrower()[0]?.outcome).toBe('host-disabled')
    expect(release).not.toHaveBeenCalled()
    expect(borrower.activeHosts()).toEqual([])
    borrower.close()
    expect(release).toHaveBeenCalledTimes(1)
  })

  it('keeps an empty catalog connection until the source is disabled', async () => {
    const store = await temporaryStore()
    await store.update(current => ({
      ...current,
      borrower: { sources: { 'host-1': { enabled: true, models: [], hostName: 'DESK-TEST' } } },
    }))
    const borrower = await runtimeFor(store)
    const release = vi.fn()
    await borrower.refresh('host-1', 'DESK-TEST', stubTransport(async () => ({ enabled: true, models: [] }), release))
    expect(borrower.describeBorrower()[0]?.outcome).toBe('no-models')
    expect(release).not.toHaveBeenCalled()
    borrower.unregister('host-1')
    expect(release).toHaveBeenCalledTimes(1)
    borrower.close()
    expect(release).toHaveBeenCalledTimes(1)
  })

  it('keeps one connection across empty, registered and host-disabled catalogs, then releases on disable', async () => {
    const store = await temporaryStore()
    await store.update(current => ({ ...current, borrower: { sources: { 'host-1': { enabled: true } } } }))
    const release = vi.fn()
    let catalog: { enabled: boolean; models: SharedModel[] } = { enabled: true, models: [] }
    const create = vi.fn(() => ({ ...stubTransport(async () => catalog, release), models: () => [] }))
    const coordinator = new BorrowerCoordinator({
      store, isClosed: () => false,
      client: { createModelShareTransport: create },
      llm: { registerAdapter: () => {
        const handle = (() => undefined) as AdapterRegistrationHandle
        handle.replace = () => undefined
        return handle
      } },
    })
    try {
      await coordinator.resync()
      expect(coordinator.describe()[0]).toMatchObject({ registered: false, outcome: 'no-models' })
      catalog = { enabled: true, models: [{ id: 'p::m', provider: 'p', model: 'm', name: 'M' }] }
      await coordinator.resync()
      expect(coordinator.describe()[0]).toMatchObject({ registered: true, outcome: 'registered' })
      catalog = { enabled: false, models: [] }
      await coordinator.resync()
      expect(coordinator.describe()[0]).toMatchObject({ registered: false, outcome: 'host-disabled' })
      expect(create).toHaveBeenCalledTimes(1)
      expect(release).not.toHaveBeenCalled()
      await store.update(current => ({ ...current, borrower: { sources: {} } }))
      await coordinator.resync()
      expect(release).toHaveBeenCalled()
      expect(coordinator.describe()[0]?.outcome).toBe('disabled')
    } finally { coordinator.close() }
  })

  it('does not create a connection when device discovery finishes after shutdown', async () => {
    const store = await temporaryStore()
    await store.update(current => ({ ...current, borrower: { sources: { 'host-1': { enabled: true } } } }))
    let finish!: (name: string) => void
    const name = new Promise<string>(resolve => { finish = resolve })
    let started!: () => void
    const entered = new Promise<void>(resolve => { started = resolve })
    const create = vi.fn(() => ({ ...stubTransport(async () => ({ enabled: true, models: [] }), vi.fn()), models: () => [] }))
    const coordinator = new BorrowerCoordinator({
      store, isClosed: () => false,
      llm: { registerAdapter: () => { throw new Error('must not register') } },
      client: { deviceName: () => { started(); return name }, createModelShareTransport: create },
    })
    const pending = coordinator.resync()
    await entered
    coordinator.close()
    finish('DESK')
    await pending
    expect(create).not.toHaveBeenCalled()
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

  it('rejects invalid shared model routes in setHostSharedModels and avoids stale store.cache rollback', async () => {
    const store = await temporaryStore()
    const invalidResult = await setHostSharedModels(store, ['not-a-valid-route'])
    expect(invalidResult.ok).toBe(false)
    expect((await store.read()).host.models).toEqual([])

    // Force an invalidation + concurrent slow read vs newer write:
    const slowReadStore = new ModelShareStoreFile(store.path.slice(0, store.path.lastIndexOf(process.platform === 'win32' ? '\\' : '/')))
    let releaseSlowRead!: () => void
    const slowStarted = new Promise<void>(resolve => {
      const origReadDisk = (slowReadStore as unknown as { readDisk: () => Promise<ModelShareStore> }).readDisk.bind(slowReadStore)
      let first = true
      ;(slowReadStore as unknown as { readDisk: () => Promise<ModelShareStore> }).readDisk = async () => {
        if (!first) return origReadDisk()
        first = false
        resolve()
        await new Promise<void>(r => { releaseSlowRead = r })
        return { ...DEFAULT_STORE, host: { ...DEFAULT_STORE.host, models: ['p::stale'] } }
      }
    })
    const pendingRead = slowReadStore.read()
    await slowStarted
    await slowReadStore.write({ ...DEFAULT_STORE, host: { ...DEFAULT_STORE.host, models: ['p::fresh'] } })
    releaseSlowRead()
    await pendingRead
    expect((await slowReadStore.read()).host.models).toEqual(['p::fresh'])
  })
})

describe('Unit 3: borrower signal propagation, sync ordering, and error classification', () => {
  it('forwards AbortSignal through BorrowerRuntime copyImage to transport', async () => {
    const store = await temporaryStore()
    await store.write({ ...DEFAULT_STORE, borrower: { sources: { 'host-1': { enabled: true, hostName: 'Host 1' } } } })
    const adapters: LlmAdapter[] = []
    const borrower = new BorrowerRuntime({
      registerAdapter: (_p, adapter) => {
        adapters.push(adapter)
        const handle = (() => undefined) as unknown as AdapterRegistrationHandle
        handle.replace = () => undefined
        return handle
      },
    }, store)

    let seenSignal: AbortSignal | undefined
    let seenStreamId: string | undefined
    await borrower.refresh('host-1', 'Host 1', {
      hostId: 'host-1',
      list: async () => ({ enabled: true, models: [{ id: 'p::m', provider: 'p', model: 'm', name: 'M', inputModalities: ['text', 'image'] }] }),
      copyImage: async (ref, streamId, signal) => {
        seenStreamId = streamId
        seenSignal = signal
        return { attachmentId: `${streamId}:${ref.attachmentId}`, mediaType: 'image/png', bytes: 10 }
      },
      open: async req => ({ streamId: req.streamId }),
      drain: async () => ({ chunks: [{ type: 'finish', reason: { kind: 'stop' } } as StreamChunk], done: true }),
      close: async () => undefined,
    })

    const ac = new AbortController()
    for await (const _ of adapters[0]!.stream({
      provider: REMOTE_HOST_PROVIDER_ID,
      model: 'p::m',
      signal: ac.signal,
      messages: [{ role: 'user', content: [{ type: 'image', attachment: { attachmentId: 'sha256:abc', mediaType: 'image/png', bytes: 10, width: 1, height: 1 } }] }],
    } as unknown as GenerateOptions)) {
      // consume
    }
    expect(seenStreamId).toMatch(/^ms-/)
    expect(seenSignal).toBe(ac.signal)
    borrower.close()
  })

  it('prevents slow stale list responses or failures from overwriting newer catalog and resists close races', async () => {
    const store = await temporaryStore()
    await store.write({ ...DEFAULT_STORE, borrower: { sources: { 'host-1': { enabled: true, hostName: 'Host 1' } } } })
    const currentCatalogs: SharedModel[][] = []
    const adapters: LlmAdapter[] = []
    const llm: LlmRegistryLike = {
      registerAdapter: (_p, adapter) => {
        adapters.push(adapter)
        const handle = (() => undefined) as unknown as AdapterRegistrationHandle
        handle.replace = () => undefined
        return handle
      },
    }

    let call = 0
    let resolveSlow!: (v: { enabled: boolean; models: SharedModel[] }) => void
    let rejectSlowFail!: (e: Error) => void
    const slowGate = new Promise<{ enabled: boolean; models: SharedModel[] }>(r => { resolveSlow = r })
    const slowFailGate = new Promise<{ enabled: boolean; models: SharedModel[] }>((_, rej) => { rejectSlowFail = rej })
    const release = vi.fn()

    const coordinator = new BorrowerCoordinator({
      llm,
      store,
      client: {
        createModelShareTransport: hostId => ({
          hostId,
          hostName: 'Host 1',
          models: () => [],
          list: async () => {
            call += 1
            if (call === 1) return slowGate
            if (call === 2) return { enabled: true, models: [{ id: 'p::new', provider: 'p', model: 'new', name: 'New' }] }
            if (call === 3) return slowFailGate
            return { enabled: true, models: [{ id: 'p::latest', provider: 'p', model: 'latest', name: 'Latest' }] }
          },
          open: async req => ({ streamId: req.streamId }),
          drain: async () => ({ chunks: [], done: true }),
          close: async () => undefined,
          release,
        }),
      },
      applyLendingPolicy: () => 0,
      isClosed: () => false,
    })

    // Wait for call #1 (initial sync) to park on slowGate, then trigger resync (#2).
    await vi.waitFor(() => expect(call).toBe(1))
    const resyncPromise = coordinator.resync()
    resolveSlow({ enabled: true, models: [{ id: 'p::old', provider: 'p', model: 'old', name: 'Old' }] })
    await resyncPromise
    const modelsAfter12 = (await adapters[0]!.listModels(REMOTE_HOST_PROVIDER_ID)).map(m => m.id)
    expect(modelsAfter12).toEqual(['host-1::p::new'])

    // Now start #3 (slow failure) while #4 succeeds after it; #3 failing must not unregister #4 or call release.
    const staleFailSync = coordinator.resync()
    await vi.waitFor(() => expect(call).toBe(3))
    const freshSync = coordinator.resync()
    await freshSync
    rejectSlowFail(new Error('transient stale error'))
    await staleFailSync
    const modelsAfter34 = (await adapters[0]!.listModels(REMOTE_HOST_PROVIDER_ID)).map(m => m.id)
    expect(modelsAfter34).toEqual(['host-1::p::latest'])
    expect(release).not.toHaveBeenCalled()
    expect(currentCatalogs).toEqual([])
    coordinator.close()

    // Close during store.read() must not register an adapter after close() returns.
    let resolveDelayedRead!: (s: ModelShareStore) => void
    const delayedStore = {
      read: () => new Promise<ModelShareStore>(r => { resolveDelayedRead = r }),
      watch: () => () => undefined,
    } as unknown as ModelShareStoreFile
    const regsAfterClose: LlmAdapter[] = []
    const borrower2 = new BorrowerRuntime({
      registerAdapter: (_p, a) => {
        regsAfterClose.push(a)
        const h = (() => undefined) as unknown as AdapterRegistrationHandle
        h.replace = () => undefined
        return h
      },
    }, delayedStore)
    const p = borrower2.reconcile('host-1', 'Host 1', {
      hostId: 'host-1',
      hostName: 'Host 1',
      list: async () => ({ enabled: true, models: [] }),
      open: async req => ({ streamId: req.streamId }),
      drain: async () => ({ chunks: [], done: true }),
      close: async () => undefined,
    }, [{ id: 'p::m', provider: 'p', model: 'm', name: 'M' }])
    borrower2.close()
    resolveDelayedRead({ ...DEFAULT_STORE, borrower: { sources: { 'host-1': { enabled: true } } } })
    await p
    expect(regsAfterClose).toHaveLength(0)
    expect(borrower2.activeHosts()).toEqual([])
  })

  it('classifies HOST_OFFLINE as BORROW_NOT_CONNECTED and avoids onStale("model-missing") on local image limit / UNSUPPORTED_CONTENT', async () => {
    expect(explainHostRejection(new ClientModeError('HOST_OFFLINE', 'The selected Host is offline.', true), 'Host 1', 'h1', 'p::m')).toMatchObject({
      code: 'BORROW_NOT_CONNECTED',
    })

    const onStale = vi.fn()
    const adapterOffline = new RemoteModelAdapter({
      hostId: 'h1',
      hostName: 'Host 1',
      models: () => [{ id: 'p::m', provider: 'p', model: 'm', name: 'M' }],
      onStale,
      list: async () => ({ enabled: true, models: [] }),
      open: async () => { throw new ClientModeError('HOST_OFFLINE', 'The selected Host is offline.', true) },
      drain: async () => ({ chunks: [], done: true }),
      close: async () => undefined,
    })
    const offlineChunks: StreamChunk[] = []
    for await (const c of adapterOffline.stream({ provider: 'remote-h1', model: 'p::m', messages: [{}] } as unknown as GenerateOptions)) {
      offlineChunks.push(c)
    }
    expect(offlineChunks[0]).toMatchObject({ type: 'finish', reason: { kind: 'error', failure: { code: 'BORROW_NOT_CONNECTED' } } })
    expect(onStale).toHaveBeenCalledWith('connection-failed')

    onStale.mockClear()
    const adapterImgErr = new RemoteModelAdapter({
      hostId: 'h1',
      hostName: 'Host 1',
      models: () => [{ id: 'p::m', provider: 'p', model: 'm', name: 'M', inputModalities: ['text', 'image'] }],
      onStale,
      list: async () => ({ enabled: true, models: [] }),
      copyImage: async () => { throw new ClientModeError('INVALID_MESSAGE', 'Image too big') },
      open: async () => ({ streamId: 's' }),
      drain: async () => ({ chunks: [], done: true }),
      close: async () => undefined,
    })
    const imgChunks: StreamChunk[] = []
    for await (const c of adapterImgErr.stream({
      provider: 'remote-h1',
      model: 'p::m',
      messages: [{ role: 'user', content: [{ type: 'image', attachment: { attachmentId: 'sha256:1', mediaType: 'image/png', bytes: 1, width: 1, height: 1 } }] }],
    } as unknown as GenerateOptions)) {
      imgChunks.push(c)
    }
    expect(imgChunks[0]).toMatchObject({ type: 'finish', reason: { kind: 'error', failure: { code: 'INVALID_MESSAGE', message: 'Image too big' } } })
    expect(onStale).not.toHaveBeenCalled()
  })

  it('preserves trailing blocks after offloaded images, rejects attach on open streams and revoked reads, updates store without watch lag, and resolves bare model names', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-ms-reg-fixes-'))
    directories.push(dir)
    const store = new ModelShareStoreFile(dir)
    await store.write({ version: 1, host: { enabled: true, models: ['p::m1'], modelNames: {}, maxConcurrent: 2 }, borrower: { sources: { 'h1': { enabled: true } } } })

    let seenMessages: unknown[] = []
    const budget: HostLendingBudget = { active: 0, retained: 0, pending: 0, stagedBytes: 0 }
    let releaseOpenStream!: () => void
    const openStreamGate = new Promise<void>(resolve => { releaseOpenStream = resolve })
    const hostLlm: LlmLike = {
      listProviders: () => [{ id: 'p', name: 'P' }],
      listModels: async () => [{ id: 'm1', name: 'M1', inputModalities: ['text', 'image'] }],
      resolveModelInfo: async () => ({ id: 'm1', name: 'M1', inputModalities: ['text', 'image'] }),
      supportsRequestAttachments: true,
      deriveRequestImage: async () => { throw new Error('No provider image read expected.') },
      async *stream(options) {
        seenMessages = options.messages as unknown[]
        await openStreamGate
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    }
    const host = new ModelShareHost(hostLlm, store, undefined, 'peer-1', budget, () => true)
    await host.open('peer-1', {
      streamId: 's-offload-keep',
      modelId: 'p::m1',
      messages: [{
        role: 'user',
        content: [
          { type: 'image', offloaded: true, attachment: { attachmentId: 'att-1', mediaType: 'image/png', bytes: 10, width: 2, height: 2 } },
          { type: 'text', text: 'trailing text' },
          { type: 'tool-result', toolCallId: 'tc-1', result: 'ok' },
        ],
      }],
    })
    // attach() onto an already opened stream must reject instead of leaking stagedBytes.
    await expect(host.attach('peer-1', {
      streamId: 's-offload-keep',
      attachmentId: 's-offload-keep:img',
      mediaType: 'image/png',
      data: Buffer.from([1, 2, 3]).toString('base64'),
    })).rejects.toMatchObject({ code: 'REQUEST_CONFLICT' })
    releaseOpenStream()
    await host.drain('peer-1', { streamId: 's-offload-keep', waitMs: 1_000 })
    expect((seenMessages[0] as { content: unknown[] }).content).toHaveLength(3)
    expect(host.concurrencySnapshot().stagedBytes).toBe(0)

    // External disk edit is observed immediately on read() without waiting for 120ms watcher debounce.
    await writeFile(join(dir, 'model-share.json'), JSON.stringify({
      version: 1,
      host: { enabled: false, models: ['p::m1'], maxConcurrent: 2 },
      borrower: { sources: { h1: { enabled: true } } },
    }), 'utf8')
    expect((await host.listShared('peer-1')).enabled).toBe(false)
    await expect(host.attach('peer-1', {
      streamId: 'paused',
      attachmentId: 'paused:img',
      mediaType: 'image/png',
      data: Buffer.from([1, 2, 3]).toString('base64'),
    })).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
    expect(host.concurrencySnapshot().stagedBytes).toBe(0)

    // attach() during slow store.read() fails closed if revokeAll() fires in-flight.
    let releaseSlow!: () => void
    const slowStore = {
      read: () => new Promise(resolve => {
        releaseSlow = () => resolve({ version: 1, host: { enabled: true, models: ['p::m1'], modelNames: {}, maxConcurrent: 2 }, borrower: { sources: {} } })
      }),
    } as unknown as ModelShareStoreFile
    const slowHost = new ModelShareHost(hostLlm, slowStore, undefined, 'peer-1', budget, () => true)
    const pendingAttach = slowHost.attach('peer-1', {
      streamId: 's-toctou',
      attachmentId: 's-toctou:img',
      mediaType: 'image/png',
      data: Buffer.from([1, 2, 3]).toString('base64'),
    })
    slowHost.revokeAll()
    releaseSlow()
    await expect(pendingAttach).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
    expect(slowHost.concurrencySnapshot().stagedBytes).toBe(0)

    // Bare model resolution passes LlmRuntime.normalizeModelInfo without INVALID_MODEL_INFO,
    // and unregister() marks outcome as 'disabled'.
    const ctx = new Context()
    const llm = new LlmRuntime(ctx)
    const closeCalls: string[] = []
    const borrower = new BorrowerRuntime(llm as never, store)
    let copyCount = 0
    const abortCtrl = new AbortController()
    await borrower.reconcile('h1', 'Host 1', {
      hostId: 'h1',
      hostName: 'Host 1',
      list: async () => ({ enabled: true, models: [{ id: 'p::m1', provider: 'p', model: 'm1', name: 'M1', inputModalities: ['text', 'image'] }] }),
      copyImage: async () => {
        copyCount += 1
        if (copyCount === 2) {
          abortCtrl.abort()
          throw new Error('aborted')
        }
        return { attachmentId: 'ms:1', mediaType: 'image/png', bytes: 3 }
      },
      open: async req => ({ streamId: req.streamId }),
      drain: async () => ({ chunks: [], done: true }),
      close: async id => { closeCalls.push(id) },
    }, [{ id: 'p::m1', provider: 'p', model: 'm1', name: 'M1', inputModalities: ['text', 'image'] }])
    await expect(llm.resolveModelInfo(REMOTE_HOST_PROVIDER_ID, 'm1')).resolves.toMatchObject({ id: 'm1' })

    for await (const _chunk of llm.stream({
      provider: REMOTE_HOST_PROVIDER_ID,
      model: 'p::m1',
      signal: abortCtrl.signal,
      messages: [{
        role: 'user',
        content: [
          { type: 'image', attachment: { attachmentId: 'sha256:1' as never, mediaType: 'image/png', bytes: 3, width: 1, height: 1 } },
          { type: 'image', attachment: { attachmentId: 'sha256:2' as never, mediaType: 'image/png', bytes: 3, width: 1, height: 1 } },
        ],
      }],
    })) { /* drain */ }
    expect(closeCalls).toHaveLength(1)

    borrower.unregister('h1')
    expect(borrower.describeBorrower()).toEqual([{ hostId: 'h1', registered: false, modelCount: 0, models: [], outcome: 'disabled' }])
    borrower.close()
    host.closeAll()
    slowHost.closeAll()
    await ctx.fiber.dispose()
  })
})

describe('replayState source restoration across model sharing', () => {
  it('borrower unwraps same-Host sources, strips foreign-Host and local replayState, and does not mutate frozen messages', async () => {
    const openedRequests: Array<{ modelId: string; messages: unknown[] }> = []
    const hostA = {
      hostId: 'host-a',
      hostName: 'Host A',
      models: () => [
        { id: 'lab::m-think', provider: 'lab', model: 'm-think', name: 'Think' },
        { id: 'lab::m-other', provider: 'lab', model: 'm-other', name: 'Other' },
      ] as SharedModel[],
      list: async () => ({ enabled: true, models: [] }),
      open: async (req: { modelId: string; streamId: string; messages: unknown[] }) => {
        openedRequests.push({ modelId: req.modelId, messages: req.messages })
        return { streamId: req.streamId }
      },
      drain: async () => ({ chunks: [{ type: 'finish', reason: { kind: 'stop' } }], done: true }),
      close: async () => undefined,
    }
    const hostB = {
      hostId: 'host-b',
      hostName: 'Host B',
      models: () => [
        { id: 'lab::m-think', provider: 'lab', model: 'm-think', name: 'Think B' },
      ] as SharedModel[],
      list: async () => ({ enabled: true, models: [] }),
      open: async (req: { streamId: string }) => ({ streamId: req.streamId }),
      drain: async () => ({ chunks: [{ type: 'finish', reason: { kind: 'stop' } }], done: true }),
      close: async () => undefined,
    }
    const adapter = new RemoteModelAdapter([hostA, hostB])

    const piReplay = {
      response: { kind: 'pi-ai', provider: 'lab', model: 'm-think', api: 'openai-responses' },
      blocks: [{ thinkingSignature: '{"type":"reasoning","reasoning_text":"step-1"}' }],
    }
    const opaqueReplay = { response: { opaque: 'v1' }, blocks: [{ sig: 'opaque-sig' }] }
    const foreignReplay = {
      response: { kind: 'pi-ai', provider: 'lab', model: 'm-think', api: 'openai-responses' },
      blocks: [{ thinkingSignature: 'from-host-b' }],
    }
    const localReplay = { response: { local: true } }

    const sameHostSameModel = Object.freeze({
      role: 'assistant',
      id: 'm1',
      content: [{ type: 'reasoning', text: 'plan' }],
      source: Object.freeze({
        kind: 'model',
        provider: REMOTE_HOST_PROVIDER_ID,
        model: 'host-a::lab::m-think',
        replayState: piReplay,
      }),
    })
    const sameHostOtherModel = Object.freeze({
      role: 'assistant',
      id: 'm2',
      content: [{ type: 'text', text: 'earlier' }],
      source: Object.freeze({
        kind: 'model',
        provider: REMOTE_HOST_PROVIDER_ID,
        model: 'host-a::lab::m-other',
        replayState: opaqueReplay,
      }),
    })
    const foreignHostMessage = Object.freeze({
      role: 'assistant',
      id: 'm3',
      content: [{ type: 'text', text: 'from b' }],
      source: Object.freeze({
        kind: 'model',
        provider: REMOTE_HOST_PROVIDER_ID,
        model: 'host-b::lab::m-think',
        replayState: foreignReplay,
      }),
    })
    const localProviderMessage = Object.freeze({
      role: 'assistant',
      id: 'm4',
      content: [{ type: 'text', text: 'from local' }],
      source: Object.freeze({
        kind: 'model',
        provider: 'lab',
        model: 'm-think',
        replayState: localReplay,
      }),
    })
    const bareRouteMessage = Object.freeze({
      role: 'assistant',
      id: 'm5',
      content: [{ type: 'text', text: 'bare route' }],
      source: Object.freeze({
        kind: 'model',
        provider: REMOTE_HOST_PROVIDER_ID,
        model: 'lab::m-think',
        replayState: foreignReplay,
      }),
    })
    const bareModelMessage = Object.freeze({
      role: 'assistant',
      id: 'm6',
      content: [{ type: 'text', text: 'bare model' }],
      source: Object.freeze({
        kind: 'model',
        provider: REMOTE_HOST_PROVIDER_ID,
        model: 'm-think',
        replayState: foreignReplay,
      }),
    })
    const messages = Object.freeze([
      { role: 'user', content: [{ type: 'text', text: 'hi' }] },
      sameHostSameModel,
      sameHostOtherModel,
      foreignHostMessage,
      localProviderMessage,
      bareRouteMessage,
      bareModelMessage,
    ])

    for await (const _chunk of adapter.stream({
      provider: REMOTE_HOST_PROVIDER_ID,
      model: 'host-a::lab::m-think',
      messages: messages as never,
    } as GenerateOptions)) { /* drain */ }

    expect(openedRequests).toHaveLength(1)
    expect(openedRequests[0]!.modelId).toBe('lab::m-think')
    const sent = openedRequests[0]!.messages as Array<{ source?: Record<string, unknown> }>
    expect(sent[1]!.source).toEqual({
      kind: 'model',
      provider: 'lab',
      model: 'm-think',
      replayState: piReplay,
    })
    expect(sent[2]!.source).toEqual({
      kind: 'model',
      provider: 'lab',
      model: 'm-other',
      replayState: opaqueReplay,
    })
    expect(sent[3]!.source).toEqual({
      kind: 'model',
      provider: REMOTE_HOST_PROVIDER_ID,
      model: 'host-b::lab::m-think',
    })
    expect('replayState' in sent[3]!.source!).toBe(false)
    expect(sent[4]!.source).toEqual({
      kind: 'model',
      provider: 'lab',
      model: 'm-think',
    })
    expect('replayState' in sent[4]!.source!).toBe(false)
    expect(sent[5]!.source).toEqual({
      kind: 'model',
      provider: REMOTE_HOST_PROVIDER_ID,
      model: 'lab::m-think',
    })
    expect('replayState' in sent[5]!.source!).toBe(false)
    expect(sent[6]!.source).toEqual({
      kind: 'model',
      provider: REMOTE_HOST_PROVIDER_ID,
      model: 'm-think',
    })
    expect('replayState' in sent[6]!.source!).toBe(false)

    // Input frozen messages stay untouched.
    expect(sameHostSameModel.source.provider).toBe(REMOTE_HOST_PROVIDER_ID)
    expect(foreignHostMessage.source.replayState).toBe(foreignReplay)
    expect(bareRouteMessage.source.replayState).toBe(foreignReplay)

    // Catalog churn: once Host A is gone and only Host B lends `lab::m-think`, bare-route
    // history without a Host prefix must still strip replayState (even on a bare-route call).
    const hostBRequests: Array<{ modelId: string; messages: unknown[] }> = []
    const soleHostB = new RemoteModelAdapter([{
      ...hostB,
      open: async (req: { modelId: string; streamId: string; messages: unknown[] }) => {
        hostBRequests.push({ modelId: req.modelId, messages: req.messages })
        return { streamId: req.streamId }
      },
    }])
    for await (const _chunk of soleHostB.stream({
      provider: REMOTE_HOST_PROVIDER_ID,
      model: 'lab::m-think',
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'after host-a removed' }] },
        bareRouteMessage,
        bareModelMessage,
      ] as never,
    } as GenerateOptions)) { /* drain */ }
    expect(hostBRequests).toHaveLength(1)
    const sentToB = hostBRequests[0]!.messages as Array<{ source?: Record<string, unknown> }>
    expect(sentToB[1]!.source).toEqual({ kind: 'model', provider: REMOTE_HOST_PROVIDER_ID, model: 'lab::m-think' })
    expect('replayState' in sentToB[1]!.source!).toBe(false)
    expect(sentToB[2]!.source).toEqual({ kind: 'model', provider: REMOTE_HOST_PROVIDER_ID, model: 'm-think' })
    expect('replayState' in sentToB[2]!.source!).toBe(false)
  })

  it('host unwraps only localHostId-prefixed sources and fails closed on foreign Hosts, bare routes, malformed routes, and missing localHostId', async () => {
    const store = await temporaryStore()
    await store.write({ ...DEFAULT_STORE, host: { ...DEFAULT_STORE.host, models: ['lab::m-think'] } })
    const observed: Array<unknown[]> = []
    const llm: LlmLike = {
      listProviders: () => [],
      listModels: async () => [],
      resolveModelInfo: async (_p, id) => ({ id }),
      stream: async function* (options) {
        observed.push(options.messages as unknown[])
        yield { type: 'finish', reason: { kind: 'stop' } } as StreamChunk
      },
    }

    const piReplay = {
      response: { kind: 'pi-ai', provider: 'lab', model: 'm-think', api: 'openai-responses' },
      blocks: [{ thinkingSignature: 'sig-pi' }],
    }
    const opaqueReplay = { response: { id: 'opaque-1' }, blocks: [{ sig: 'sig-opaque' }] }
    const otherModelReplay = {
      response: { kind: 'pi-ai', provider: 'lab', model: 'm-other', api: 'openai-responses' },
      blocks: [{ thinkingSignature: 'sig-other' }],
    }

    const sameHostPi = Object.freeze({
      role: 'assistant',
      content: [{ type: 'text', text: 'same host pi-ai' }],
      source: Object.freeze({ kind: 'model', provider: REMOTE_HOST_PROVIDER_ID, model: 'host-a::lab::m-think', replayState: piReplay }),
    })
    const legacyMessages = Object.freeze([
      sameHostPi,
      {
        role: 'assistant',
        content: [{ type: 'text', text: 'same host opaque' }],
        source: { kind: 'model', provider: REMOTE_HOST_PROVIDER_ID, model: 'host-a::lab::m-think', replayState: opaqueReplay },
      },
      {
        role: 'assistant',
        content: [{ type: 'text', text: 'same host other model' }],
        source: { kind: 'model', provider: REMOTE_HOST_PROVIDER_ID, model: 'host-a::lab::m-other', replayState: otherModelReplay },
      },
      {
        role: 'assistant',
        content: [{ type: 'text', text: 'foreign host same route' }],
        source: { kind: 'model', provider: REMOTE_HOST_PROVIDER_ID, model: 'host-b::lab::m-think', replayState: piReplay },
      },
      {
        role: 'assistant',
        content: [{ type: 'text', text: 'bare route without host prefix' }],
        source: { kind: 'model', provider: REMOTE_HOST_PROVIDER_ID, model: 'lab::m-think', replayState: piReplay },
      },
      {
        role: 'assistant',
        content: [{ type: 'text', text: 'bare model name without host prefix' }],
        source: { kind: 'model', provider: REMOTE_HOST_PROVIDER_ID, model: 'm-think', replayState: piReplay },
      },
      {
        role: 'assistant',
        content: [{ type: 'text', text: 'malformed route after host prefix' }],
        source: { kind: 'model', provider: REMOTE_HOST_PROVIDER_ID, model: 'host-a::not-a-route', replayState: piReplay },
      },
      {
        role: 'assistant',
        content: [{ type: 'text', text: 'already unwrapped by new borrower' }],
        source: { kind: 'model', provider: 'lab', model: 'm-think', replayState: piReplay },
      },
    ])

    const hostWithId = new ModelShareHost(llm, store, undefined, 'peer-1', { active: 0 }, () => true, 'host-a')
    const hostWithoutId = new ModelShareHost(llm, store, undefined, 'peer-1', { active: 0 }, () => true)
    const hostWithEmptyId = new ModelShareHost(llm, store, undefined, 'peer-1', { active: 0 }, () => true, '')
    try {
      await hostWithId.open('peer-1', { modelId: 'lab::m-think', streamId: 's-with-id', messages: legacyMessages })
      await vi.waitFor(() => expect(observed).toHaveLength(1))

      const withId = observed[0]! as Array<{ source?: Record<string, unknown> }>
      expect(withId[0]!.source).toEqual({ kind: 'model', provider: 'lab', model: 'm-think', replayState: piReplay })
      expect(withId[1]!.source).toEqual({ kind: 'model', provider: 'lab', model: 'm-think', replayState: opaqueReplay })
      expect(withId[2]!.source).toEqual({ kind: 'model', provider: 'lab', model: 'm-other', replayState: otherModelReplay })
      // Foreign host, bare route, bare model name, and malformed suffix fail closed and stay under remote-host.
      expect(withId[3]!.source).toEqual({ kind: 'model', provider: REMOTE_HOST_PROVIDER_ID, model: 'host-b::lab::m-think', replayState: piReplay })
      expect(withId[4]!.source).toEqual({ kind: 'model', provider: REMOTE_HOST_PROVIDER_ID, model: 'lab::m-think', replayState: piReplay })
      expect(withId[5]!.source).toEqual({ kind: 'model', provider: REMOTE_HOST_PROVIDER_ID, model: 'm-think', replayState: piReplay })
      expect(withId[6]!.source).toEqual({ kind: 'model', provider: REMOTE_HOST_PROVIDER_ID, model: 'host-a::not-a-route', replayState: piReplay })
      // Already unwrapped message stays untouched.
      expect(withId[7]!.source).toEqual({ kind: 'model', provider: 'lab', model: 'm-think', replayState: piReplay })
      // Frozen input message was not mutated.
      expect(sameHostPi.source.provider).toBe(REMOTE_HOST_PROVIDER_ID)

      // Without localHostId (or with empty localHostId), every remote-host message stays untouched.
      await hostWithoutId.open('peer-1', { modelId: 'lab::m-think', streamId: 's-without-id', messages: legacyMessages })
      await vi.waitFor(() => expect(observed).toHaveLength(2))
      const withoutId = observed[1]! as Array<{ source?: Record<string, unknown> }>
      expect(withoutId[0]!.source).toEqual({ kind: 'model', provider: REMOTE_HOST_PROVIDER_ID, model: 'host-a::lab::m-think', replayState: piReplay })
      expect(withoutId[1]!.source).toEqual({ kind: 'model', provider: REMOTE_HOST_PROVIDER_ID, model: 'host-a::lab::m-think', replayState: opaqueReplay })
      expect(withoutId[3]!.source).toEqual({ kind: 'model', provider: REMOTE_HOST_PROVIDER_ID, model: 'host-b::lab::m-think', replayState: piReplay })
      expect(withoutId[4]!.source).toEqual({ kind: 'model', provider: REMOTE_HOST_PROVIDER_ID, model: 'lab::m-think', replayState: piReplay })
      expect(withoutId[5]!.source).toEqual({ kind: 'model', provider: REMOTE_HOST_PROVIDER_ID, model: 'm-think', replayState: piReplay })

      await hostWithEmptyId.open('peer-1', { modelId: 'lab::m-think', streamId: 's-empty-id', messages: legacyMessages })
      await vi.waitFor(() => expect(observed).toHaveLength(3))
      const withEmptyId = observed[2]! as Array<{ source?: Record<string, unknown> }>
      expect(withEmptyId[0]!.source).toEqual({ kind: 'model', provider: REMOTE_HOST_PROVIDER_ID, model: 'host-a::lab::m-think', replayState: piReplay })

      // No-op plain messages keep original array content unchanged.
      await hostWithId.open('peer-1', {
        modelId: 'lab::m-think',
        streamId: 's-plain',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
      })
      await vi.waitFor(() => expect(observed).toHaveLength(4))
      expect(observed[3]).toEqual([{ role: 'user', content: [{ type: 'text', text: 'hello' }] }])
    } finally {
      hostWithId.closeAll()
      hostWithoutId.closeAll()
      hostWithEmptyId.closeAll()
    }
  })
})
