import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import {
  BlockAssembler,
  LlmAdapter,
  LlmRuntime,
  type GenerateOptions,
  type LlmModelInfo,
  type LlmProviderInfo,
  type LlmResolvedModelInfo,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import { RemoteClientCore } from '@ds-harness-remote/client-core'
import { decodeMessage, encodeMessage, type RemoteMessage } from '@ds-harness-remote/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { remoteHostFeatures } from '../src/client-capabilities.js'
import { ClientModeRuntime } from '../src/client-runtime.js'
import { resolveConfig, type ResolvedConfig } from '../src/config.js'
import { ConnectionController } from '../src/connection-controller.js'
import { IdentityStore } from '../src/identity-store.js'
import { SafeLogger } from '../src/logging.js'
import { BorrowerCoordinator } from '../src/model-share/borrower-coordinator.js'
import { REMOTE_HOST_PROVIDER_ID } from '../src/model-share/adapter.js'
import { ModelShareHost, type HostLendingBudget } from '../src/model-share/host.js'
import { ModelShareStoreFile } from '../src/model-share/settings-store.js'
import { RpcRouter } from '../src/rpc-router.js'
import type { ClientServerApi } from '../src/server-api.js'
import type { AuthenticatedPeerChannel } from '../src/types.js'

const tempDirs: string[] = []

afterEach(async () => {
  vi.restoreAllMocks()
  await Promise.all(tempDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })))
})

function noopLogger(): SafeLogger {
  return new SafeLogger({ debug() {}, info() {}, warn() {}, error() {} }, 'error')
}

function clientConfig(): ResolvedConfig {
  return resolveConfig({
    serverUrl: 'https://example.invalid',
    deviceName: 'Borrower E2E',
    modelShare: { enabled: true },
    codex: { enabled: false },
    acp: { enabled: false },
    reconnect: { initialDelayMs: 100, maxDelayMs: 1_000, jitter: 0 },
  })
}

function gatewayStub() {
  const open = vi.fn(async () => (async function* () {})())
  return {
    invoke: vi.fn(async () => undefined),
    stream: vi.fn(async () => (async function* () {})()),
    dispatchRpc: vi.fn(async () => ({ ok: true as const })),
    openWireStream: open,
    wireStream: { open, failure: () => ({ code: 'internal', message: 'failed', details: {} }) },
  }
}

interface HostModelSpec {
  id: string
  name: string
  vision?: boolean
}

class MockHostAdapter extends LlmAdapter {
  constructor(
    private readonly getModels: () => readonly HostModelSpec[],
    private readonly runStream: (options: GenerateOptions) => AsyncIterable<StreamChunk>,
  ) {
    super()
  }

  override providerInfo(provider: string): LlmProviderInfo {
    return { id: provider, name: 'Lab Provider' }
  }

  override async listModels(provider: string): Promise<readonly LlmModelInfo[]> {
    return this.getModels().map(model => ({
      provider,
      id: model.id,
      name: model.name,
      inputModalities: model.vision ? ['text', 'image'] : ['text'],
    }))
  }

  override async resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    const found = this.getModels().find(item => item.id === model)
    return {
      provider,
      id: model,
      name: found?.name ?? model,
      inputModalities: found?.vision ? ['text', 'image'] : ['text'],
    }
  }

  override stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    return this.runStream(options)
  }
}

function createTunnelPair(
  hostId: string,
  controller: ConnectionController,
  connectionId: string,
  peerDeviceId: string,
) {
  let channelHandler: (message: RemoteMessage) => void = () => undefined
  let clientReceive: ((data: Uint8Array) => void) | undefined
  let clientCloseListener: ((error?: Error) => void) | undefined
  let connected = true

  const channel: AuthenticatedPeerChannel = {
    security: { protocol: 'Noise_IK_25519_ChaChaPoly_SHA256', connectionId, membershipId: 'mem-1' },
    peerDeviceId,
    peerIdentityKey: 'pk-borrower',
    mode: 'Relay',
    async send(message: RemoteMessage) {
      if (!connected) return
      clientReceive?.(encodeMessage(message))
    },
    async close() {
      connected = false
    },
    onMessage(handler) {
      channelHandler = handler
      return () => { channelHandler = () => undefined }
    },
  }

  const clientCore = new RemoteClientCore({
    async connect() {},
    async send(data: Uint8Array) {
      if (!connected) throw new Error('transport closed')
      channelHandler(decodeMessage(data))
    },
    onMessage(handler) {
      clientReceive = handler
      return () => { clientReceive = undefined }
    },
    onClose(handler) {
      clientCloseListener = handler
      return () => { clientCloseListener = undefined }
    },
    async close() {
      connected = false
      await controller.closeConnection(connectionId).catch(() => undefined)
    },
    getStats: () => ({ mode: connected ? 'Relay' : 'Disconnected', connected }),
  })

  return {
    channel,
    clientCore,
    async start() {
      await controller.accept(channel)
      await clientCore.connect()
      return {
        client: clientCore,
        target: {
          deviceId: hostId,
          name: 'Lending Host',
          platform: 'linux',
          publicKey: 'pk-host',
          fingerprint: 'HOST',
          trustedAt: 1,
        },
        transport: { connectionDetails: async () => ({}) } as never,
        features: { ...remoteHostFeatures(), remoteGateway: true, dshWebService: true, modelShare: true },
      }
    },
    async drop(error: Error) {
      if (!connected) return
      connected = false
      await controller.closeConnection(connectionId).catch(() => undefined)
      clientCloseListener?.(error)
    },
  }
}

async function createHostEnv(
  hostDir: string,
  options: {
    hostId?: string
    supportsRequestAttachments?: boolean
    runStream: (options: GenerateOptions) => AsyncIterable<StreamChunk>
    models: HostModelSpec[]

  },
) {
  const ctx = new Context()
  const hostLlm = new LlmRuntime(ctx)
  const updateModels = (nextModels: HostModelSpec[]) => {
    options.models.splice(0, options.models.length, ...nextModels)
  }
  const adapter = new MockHostAdapter(() => options.models, options.runStream)
  const handle = hostLlm.registerAdapter(['lab'], adapter)

  const identities = new IdentityStore({ directory: hostDir })
  await identities.loadOrCreate('Lending Host')
  await identities.trustPeer({
    deviceId: 'borrower-dev',
    name: 'Borrower E2E',
    platform: 'linux',
    publicKey: 'pk-borrower',
  })

  const hostStore = new ModelShareStoreFile(hostDir)
  await hostStore.write({
    version: 1,
    host: { enabled: true, models: options.models.map(model => `lab::${model.id}`), modelNames: {}, maxConcurrent: 2 },
    borrower: { sources: {} },
  })

  const concurrency: HostLendingBudget = { active: 0, retained: 0, pending: 0, stagedBytes: 0 }
  const hosts = new Set<ModelShareHost>()
  const controller = new ConnectionController(
    identities,
    context => {
      const llmLike = Object.assign(hostLlm, {
        supportsRequestAttachments: options.supportsRequestAttachments,
        deriveRequestImage: options.supportsRequestAttachments
          ? async (stored: { ref: { attachmentId: string; mediaType: string }; data: Uint8Array }) => ({
              variantId: stored.ref.attachmentId,
              attachment: stored.ref,
              data: stored.data,
              mediaType: stored.ref.mediaType,
              bytes: stored.data.byteLength,
              width: 4,
              height: 4,
              depth: 'uchar',
              space: 'srgb',
              hasAlpha: false,
            })
          : undefined,
      })
      const mh = new ModelShareHost(llmLike as never, hostStore, noopLogger(), context.peerDeviceId, concurrency, () => true, options.hostId)
      hosts.add(mh)
      return new RpcRouter(
        128,
        noopLogger(),
        undefined,
        {
          invoke: async () => ({ path: '/repo', parent: '/', entries: [] }),
          call: async (req: unknown) => {
            const endpoint = (req as { endpoint?: string }).endpoint
            if (endpoint === 'directoryPicker/list') return { ok: true, value: { path: '/repo', parent: '/', entries: [] } }
            return { ok: true, value: {} }
          },
        } as never,
        () => ['transport.relay', 'harness.remote.v1', 'model.share.v1'],
        undefined,
        undefined,
        { call: async () => ({ ports: [9090] }), closeAll: () => undefined } as never,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        mh,
      )
    },
    noopLogger(),
  )

  return {
    ctx,
    hostLlm,
    hostStore,
    controller,
    hosts,
    concurrency,
    updateModels,
    dispose: async () => {
      await controller.close()
      handle()
      await ctx.fiber.dispose()
    },
  }
}

describe('model-share end-to-end integration', () => {
  it('streams over real LlmRuntime + RPC tunnel while sharing one slot across tools, directory lookup, and UI toggle', async () => {
    const hostDir = await mkdtemp(join(tmpdir(), 'dsh-ms-e2e-host-'))
    const borrowerDir = await mkdtemp(join(tmpdir(), 'dsh-ms-e2e-borrower-'))
    tempDirs.push(hostDir, borrowerDir)

    let releaseSecondChunk!: () => void
    const secondChunkGate = new Promise<void>(resolve => { releaseSecondChunk = resolve })
    const hostEnv = await createHostEnv(hostDir, {
      async *runStream(): AsyncIterable<StreamChunk> {
        yield { type: 'text-delta', index: 0, text: 'part-1 ' }
        await secondChunkGate
        yield { type: 'text-delta', index: 0, text: 'part-2' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
      models: [{ id: 'm-fast', name: 'Fast', vision: false }],
    })
    const borrowerCtx = new Context()
    const borrowerLlm = new LlmRuntime(borrowerCtx)
    const borrowerStore = new ModelShareStoreFile(borrowerDir)
    const clientRuntime = new ClientModeRuntime(
      clientConfig(),
      new IdentityStore({ directory: borrowerDir }),
      { bindIdentity: vi.fn() } as unknown as ClientServerApi,
      gatewayStub(),
      noopLogger(),
    )

    let connectCalls = 0
    vi.spyOn((clientRuntime as unknown as { connection: { connect: (...args: unknown[]) => Promise<unknown> } }).connection, 'connect')
      .mockImplementation(async () => {
        connectCalls += 1
        return await createTunnelPair('host-e2e', hostEnv.controller, `conn-${connectCalls}`, 'borrower-dev').start()
      })

    const coordinator = new BorrowerCoordinator({
      llm: borrowerLlm as never,
      store: borrowerStore,
      client: clientRuntime,
      isClosed: () => false,
      logger: noopLogger(),
    })

    try {
      await clientRuntime.start()
      await borrowerStore.update(cur => ({
        ...cur,
        borrower: { sources: { 'host-e2e': { enabled: true, hostName: 'Host E2E' } } },
      }))
      await coordinator.resync()

      const borrowedProvider = REMOTE_HOST_PROVIDER_ID
      const textChunks: string[] = []
      let doneReason: string | undefined
      const streamDone = (async () => {
        for await (const chunk of borrowerLlm.stream({
          provider: borrowedProvider,
          model: 'lab::m-fast',
          messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
        })) {
          if (chunk.type === 'text-delta') textChunks.push(chunk.text)
          if (chunk.type === 'finish') doneReason = chunk.reason.kind
        }
      })()

      await vi.waitFor(() => expect(textChunks.join('')).toBe('part-1 '), { timeout: 5_000 })

      await clientRuntime.listRemoteDirectory('host-e2e', '/repo')
      await expect(clientRuntime.discoverToolWebServices('host-e2e', new AbortController().signal)).resolves.toEqual({ ports: [9090] })
      await clientRuntime.setMode('remote', 'host-e2e')
      await clientRuntime.setMode('local')

      expect(connectCalls).toBe(1)
      expect(hostEnv.hosts.size).toBe(1)

      releaseSecondChunk()
      await streamDone
      expect(textChunks.join('')).toBe('part-1 part-2')
      expect(doneReason).toBe('stop')
      expect(hostEnv.concurrency).toEqual({ active: 0, retained: 0, pending: 0, stagedBytes: 0 })
    } finally {
      coordinator.close()
      await clientRuntime.close()
      await hostEnv.dispose()
      await borrowerCtx.fiber.dispose()
    }
  }, 15_000)

  it('fails closed for image calls on locked DSH runtimes and delivers isolated request attachments when supported without touching Host disk', async () => {
    const pngBytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 0])
    const attachmentId = `sha256:${'a'.repeat(64)}`
    const imageRef = { attachmentId, mediaType: 'image/png', bytes: pngBytes.byteLength, width: 4, height: 4 }

    const runImagePass = async (supportsRequestAttachments: boolean) => {
      const hostDir = await mkdtemp(join(tmpdir(), 'dsh-ms-img-host-'))
      const borrowerDir = await mkdtemp(join(tmpdir(), 'dsh-ms-img-borrower-'))
      tempDirs.push(hostDir, borrowerDir)
      const observedInAdapter: Array<{ bytes: number; hostPath: unknown; rejectedForged: boolean }> = []

      const hostEnv = await createHostEnv(hostDir, {
        supportsRequestAttachments,
        async *runStream(options: GenerateOptions): AsyncIterable<StreamChunk> {
          const att = (options as unknown as {
            attachments?: {
              readImageRequest: (ref: unknown, target: unknown, signal?: AbortSignal) => Promise<{ data: Uint8Array }>
              imageHostPath: (ref: unknown) => unknown
            }
          }).attachments
          const hasImage = options.messages.some(msg => Array.isArray((msg as unknown as { content?: unknown }).content)
            && ((msg as unknown as { content: readonly unknown[] }).content.some(block => (block as { type?: unknown }).type === 'image')))
          if (!hasImage) {
            expect(att).toBeUndefined()
            yield { type: 'text-delta', index: 0, text: 'host-local-ok' }
            yield { type: 'finish', reason: { kind: 'stop' } }
            return
          }
          // Resolve only the citation in this request's attachment store.
          const citedId = options.messages
            .flatMap(msg => Array.isArray((msg as unknown as { content?: unknown }).content)
              ? (msg as unknown as { content: readonly { type?: string; attachment?: { attachmentId?: string } }[] }).content
              : [])
            .find(block => block.type === 'image')?.attachment?.attachmentId ?? attachmentId
          const reader = att
          if (reader === undefined) throw new Error('no attachment channel')
          const target = { width: 512, height: 512, maxImageBytes: 1024 * 1024, imageTargetBytes: 1024 * 1024 }
          let read: { data: Uint8Array }
          let rejectedForged = false
          read = await reader.readImageRequest({ attachmentId: citedId }, target) as { data: Uint8Array }
          try {
            await reader.readImageRequest({ attachmentId: `sha256:${'b'.repeat(64)}` }, target)
          } catch (error) {
            rejectedForged = (error as { code?: string }).code === 'ATTACHMENT_NOT_FOUND'
          }
          observedInAdapter.push({
            bytes: read.data.byteLength,
            hostPath: att?.imageHostPath(imageRef),
            rejectedForged,
          })
          yield { type: 'text-delta', index: 0, text: `bytes=${read.data.byteLength}` }
          yield { type: 'finish', reason: { kind: 'stop' } }
        },
        models: [{ id: 'm-vis', name: 'Vision', vision: true }],
      })
      const filesBefore = await readdir(hostDir, { recursive: true })

      const borrowerCtx = new Context()
      const borrowerLlm = new LlmRuntime(borrowerCtx)
      const borrowerStore = new ModelShareStoreFile(borrowerDir)
      const clientRuntime = new ClientModeRuntime(
        clientConfig(),
        new IdentityStore({ directory: borrowerDir }),
        { bindIdentity: vi.fn() } as unknown as ClientServerApi,
        gatewayStub(),
        noopLogger(),
      )
      let readCalls = 0
      clientRuntime.modelShareImageReader = async () => {
        readCalls += 1
        return {
          ref: { mediaType: 'image/png' },
          data: new Uint8Array(pngBytes),
        }
      }

      vi.spyOn((clientRuntime as unknown as { connection: { connect: (...args: unknown[]) => Promise<unknown> } }).connection, 'connect')
        .mockImplementation(async () => createTunnelPair('host-img', hostEnv.controller, 'conn-img', 'borrower-dev').start())

      const coordinator = new BorrowerCoordinator({
        llm: borrowerLlm as never,
        store: borrowerStore,
        client: clientRuntime,
        isClosed: () => false,
        logger: noopLogger(),
      })

      try {
        await clientRuntime.start()
        await borrowerStore.update(cur => ({
          ...cur,
          borrower: { sources: { 'host-img': { enabled: true, hostName: 'Host Img' } } },
        }))
        await coordinator.resync()

        const collectResult = async (extraMessages: Array<Record<string, unknown>> = []): Promise<{ text: string; failureMessage?: string }> => {
          let text = ''
          let failureMessage: string | undefined
          for await (const chunk of borrowerLlm.stream({
            provider: REMOTE_HOST_PROVIDER_ID,
            model: 'lab::m-vis',
            messages: [
              { role: 'user', content: [{ type: 'image', attachment: imageRef as never }, { type: 'text', text: 'describe' }] },
              ...extraMessages as never[],
            ],
          })) {
            if (chunk.type === 'text-delta') text += chunk.text
            if (chunk.type === 'finish' && chunk.reason.kind === 'error') {
              failureMessage = chunk.reason.failure.message
            }
          }
          return { text, failureMessage }
        }

        if (!supportsRequestAttachments) {
          const resolved = await borrowerLlm.resolveModelInfo(REMOTE_HOST_PROVIDER_ID, 'lab::m-vis')
          expect(resolved.inputModalities).toEqual(['text'])
          const result = await collectResult()
          expect(result.failureMessage).toBeUndefined()
          expect(observedInAdapter).toEqual([])
          expect(readCalls).toBe(0)
        } else {
          // Send turn with repeated historical image + follow-up question after switching to remote vision model.
          const result = await collectResult([
            { role: 'assistant', id: 'msg-prev', source: { kind: 'model', provider: 'local', model: 'local-m' }, content: [{ type: 'text', text: 'previous local reply' }] },
            { role: 'user', content: [{ type: 'image', attachment: imageRef as never }, { type: 'text', text: 'what detail is in the corner?' }] },
          ])
          expect(result.failureMessage).toBeUndefined()
          expect(readCalls).toBe(1)
          expect(result.text).toBe(`bytes=${pngBytes.byteLength}`)
          expect(observedInAdapter).toEqual([{
            bytes: pngBytes.byteLength,
            hostPath: undefined,
            rejectedForged: true,
          }])
          // Host's own local stream call does not receive request-scoped borrowed attachments.
          let hostLocalText = ''
          let hostLocalFinish: string | undefined
          for await (const chunk of hostEnv.hostLlm.stream({
            provider: 'lab',
            model: 'm-vis',
            messages: [{ role: 'user', content: [{ type: 'text', text: 'host local' }] }],
          })) {
            if (chunk.type === 'text-delta') hostLocalText += chunk.text
            if (chunk.type === 'finish') hostLocalFinish = chunk.reason.kind
          }
          expect(hostLocalText).toBe('host-local-ok')
          expect(hostLocalFinish).toBe('stop')
          hostEnv.updateModels([{ id: 'm-vis', name: 'Vision', vision: false }])
          await coordinator.resync()
          const resolved = await borrowerLlm.resolveModelInfo(REMOTE_HOST_PROVIDER_ID, 'lab::m-vis')
          expect(resolved.inputModalities).toEqual(['text'])
        }

        const filesAfter = await readdir(hostDir, { recursive: true })
        expect(filesAfter).toEqual(filesBefore)
        expect(hostEnv.concurrency).toEqual({ active: 0, retained: 0, pending: 0, stagedBytes: 0 })
      } finally {
        coordinator.close()
        await clientRuntime.close()
        await hostEnv.dispose()
        await borrowerCtx.fiber.dispose()
      }
    }

    await runImagePass(false)
    await runImagePass(true)
  }, 15_000)

  it('prevents stale out-of-order sync overwrite, revokes parked streams, and skips model-share replay on UI reconnect', async () => {
    const hostDir = await mkdtemp(join(tmpdir(), 'dsh-ms-sync-host-'))
    const borrowerDir = await mkdtemp(join(tmpdir(), 'dsh-ms-sync-borrower-'))
    tempDirs.push(hostDir, borrowerDir)

    let gateRelease!: () => void
    const streamGate = new Promise<void>(resolve => { gateRelease = resolve })
    const hostEnv = await createHostEnv(hostDir, {
      async *runStream(options: GenerateOptions): AsyncIterable<StreamChunk> {
        yield { type: 'text-delta', index: 0, text: 'initial ' }
        await new Promise<void>(resolve => {
          if (options.signal?.aborted) { resolve(); return }
          const onAbort = () => resolve()
          options.signal?.addEventListener('abort', onAbort, { once: true })
          void streamGate.then(() => {
            options.signal?.removeEventListener('abort', onAbort)
            resolve()
          })
        })
        if (options.signal?.aborted) {
          yield { type: 'finish', reason: { kind: 'aborted', failure: { code: 'ABORTED', message: 'aborted' } } }
          return
        }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
      models: [{ id: 'm1', name: 'M1', vision: false }],
    })
    const borrowerCtx = new Context()
    const borrowerLlm = new LlmRuntime(borrowerCtx)
    const borrowerStore = new ModelShareStoreFile(borrowerDir)
    const clientRuntime = new ClientModeRuntime(
      clientConfig(),
      new IdentityStore({ directory: borrowerDir }),
      { bindIdentity: vi.fn() } as unknown as ClientServerApi,
      gatewayStub(),
      noopLogger(),
    )

    const tunnels: Array<ReturnType<typeof createTunnelPair>> = []
    let connectCount = 0
    vi.spyOn((clientRuntime as unknown as { connection: { connect: (...args: unknown[]) => Promise<unknown> } }).connection, 'connect')
      .mockImplementation(async () => {
        connectCount += 1
        const t = createTunnelPair('host-sync', hostEnv.controller, `conn-s-${connectCount}`, 'borrower-dev')
        tunnels.push(t)
        return await t.start()
      })

    const coordinator = new BorrowerCoordinator({
      llm: borrowerLlm as never,
      store: borrowerStore,
      client: clientRuntime,
      isClosed: () => false,
      logger: noopLogger(),
    })

    try {
      await clientRuntime.start()
      await clientRuntime.setMode('remote', 'host-sync')
      await borrowerStore.update(cur => ({
        ...cur,
        borrower: { sources: { 'host-sync': { enabled: true, hostName: 'Host Sync' } } },
      }))
      await coordinator.resync()

      const borrowedProvider = REMOTE_HOST_PROVIDER_ID
      let firstChunk = ''
      let revokedReason: string | undefined
      const revokedRun = (async () => {
        for await (const chunk of borrowerLlm.stream({
          provider: borrowedProvider,
          model: 'lab::m1',
          messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
        })) {
          if (chunk.type === 'text-delta') firstChunk += chunk.text
          if (chunk.type === 'finish') revokedReason = chunk.reason.kind
        }
      })()
      await vi.waitFor(() => expect(firstChunk).toBe('initial '), { timeout: 5_000 })

      const paused = await hostEnv.hostStore.update(current => ({
        ...current,
        host: { ...current.host, enabled: false },
      }))
      for (const host of hostEnv.hosts) host.applyPolicy(paused.host)
      await revokedRun
      expect(revokedReason).toBe('error')
      await vi.waitFor(() => expect(hostEnv.concurrency).toEqual({ active: 0, retained: 0, pending: 0, stagedBytes: 0 }), { timeout: 5_000 })

      const transport = clientRuntime.createModelShareTransport('host-sync', 'Host Sync')
      try {
        expect(await transport.list()).toEqual({ enabled: false, models: [] })
        await expect(transport.open({ modelId: 'lab::m1', streamId: 'paused', messages: [{}] }))
          .rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
        await hostEnv.hostStore.update(current => ({
          ...current,
          host: { ...current.host, enabled: true },
        }))
        expect(await transport.list()).toMatchObject({ enabled: true, models: [{ id: 'lab::m1' }] })
      } finally {
        transport.release?.()
      }
      await coordinator.resync()

      let droppedReason: string | undefined
      const droppedRun = (async () => {
        for await (const chunk of borrowerLlm.stream({
          provider: borrowedProvider,
          model: 'lab::m1',
          messages: [{ role: 'user', content: [{ type: 'text', text: 'hi again' }] }],
        })) {
          if (chunk.type === 'finish') droppedReason = chunk.reason.kind
        }
      })()
      await vi.waitFor(() => expect(hostEnv.concurrency.retained).toBe(1), { timeout: 5_000 })
      const rpcCountBeforeDrop = connectCount
      await tunnels[0]!.drop(new Error('network drop'))
      await droppedRun
      expect(droppedReason).toBe('error')
      await vi.waitFor(() => expect(connectCount).toBeGreaterThan(rpcCountBeforeDrop), { timeout: 5_000 })
      await vi.waitFor(() => expect(clientRuntime.status().connected).toBe(true), { timeout: 5_000 })
      await vi.waitFor(() => expect(hostEnv.concurrency.retained).toBe(0), { timeout: 5_000 })

      coordinator.close()
      expect(borrowerLlm.listProviders().some(provider => provider.id === borrowedProvider)).toBe(false)
    } finally {
      gateRelease()
      coordinator.close()
      await clientRuntime.close()
      await hostEnv.dispose()
      await borrowerCtx.fiber.dispose()
    }
  }, 15_000)

  it('preserves replayState across tool-call turns through real borrower and Host LlmRuntimes (including legacy borrowers)', async () => {
    const hostDir = await mkdtemp(join(tmpdir(), 'dsh-ms-replay-host-'))
    const borrowerDir = await mkdtemp(join(tmpdir(), 'dsh-ms-replay-borrower-'))
    tempDirs.push(hostDir, borrowerDir)

    const replayEnvelope = {
      response: { kind: 'pi-ai', provider: 'lab', model: 'm-think', api: 'openai-responses' },
      blocks: [
        { thinkingSignature: '{"type":"reasoning","reasoning_text":"internal-thought"}' },
        { id: 'fc_1' },
      ],
    }
    const foreignEnvelope = {
      response: { kind: 'pi-ai', provider: 'lab', model: 'm-think', api: 'openai-responses' },
      blocks: [{ thinkingSignature: '{"type":"reasoning","reasoning_text":"foreign-host"}' }],
    }

    const hostObservedCalls: GenerateOptions[] = []
    const hostEnv = await createHostEnv(hostDir, {
      hostId: 'host-replay',
      models: [{ id: 'm-think', name: 'Thinker' }],
      async *runStream(options: GenerateOptions): AsyncIterable<StreamChunk> {
        hostObservedCalls.push(options)
        if (hostObservedCalls.length === 1) {
          yield { type: 'block-start', index: 0, blockType: 'reasoning' }
          yield { type: 'reasoning-delta', index: 0, text: 'thinking...' }
          yield { type: 'block-end', index: 0, block: { type: 'reasoning', text: 'thinking...' } }
          yield { type: 'block-start', index: 1, blockType: 'tool-call' }
          yield { type: 'tool-call-delta', index: 1, id: 'call-1' as never, name: 'read_file', argumentsDelta: '{}' }
          yield { type: 'block-end', index: 1, block: { type: 'tool-call', id: 'call-1' as never, name: 'read_file', arguments: '{}' } }
          yield { type: 'finish', reason: { kind: 'tool-calls' }, replayState: replayEnvelope }
          return
        }
        yield { type: 'text-delta', index: 0, text: 'done' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    })

    const borrowerCtx = new Context()
    const borrowerLlm = new LlmRuntime(borrowerCtx)
    const borrowerStore = new ModelShareStoreFile(borrowerDir)
    const tunnel = createTunnelPair('host-replay', hostEnv.controller, 'conn-replay', 'borrower-dev')
    const clientRuntime = new ClientModeRuntime(
      clientConfig(),
      new IdentityStore({ directory: borrowerDir, role: 'client' }),
      { bindIdentity: vi.fn() } as unknown as ClientServerApi,
      gatewayStub(),
      noopLogger(),
    )
    vi.spyOn((clientRuntime as unknown as { connection: { connect: (...args: unknown[]) => Promise<unknown> } }).connection, 'connect')
      .mockImplementation(async () => await tunnel.start())
    const coordinator = new BorrowerCoordinator({
      llm: borrowerLlm as never,
      store: borrowerStore,
      client: clientRuntime,
      isClosed: () => false,
      logger: noopLogger(),
    })

    try {
      await clientRuntime.start()
      await borrowerStore.update(cur => ({
        ...cur,
        borrower: { sources: { 'host-replay': { enabled: true, hostName: 'Host Replay' } } },
      }))
      await coordinator.resync()

      const qualifiedModel = 'host-replay::lab::m-think'
      // Turn 1: Host emits reasoning + tool call + replayState; Borrower assembles the assistant message.
      const assembler = new BlockAssembler()
      for await (const chunk of borrowerLlm.stream({
        provider: REMOTE_HOST_PROVIDER_ID,
        model: qualifiedModel,
        messages: [{ role: 'user', content: [{ type: 'text', text: 'check repo' }] }],
      })) {
        assembler.push(chunk)
      }
      expect(assembler.replayState).toEqual(replayEnvelope)
      const assistantTurn1 = assembler.message({
        provider: REMOTE_HOST_PROVIDER_ID,
        model: qualifiedModel,
        ...(assembler.replayState === undefined ? {} : { replayState: assembler.replayState }),
      })

      // Turn 2: Borrower sends turn-1 assistant message + a foreign-host message + a bare-route message + tool result.
      const foreignAssistant = {
        role: 'assistant' as const,
        id: 'foreign-msg' as never,
        source: {
          kind: 'model' as const,
          provider: REMOTE_HOST_PROVIDER_ID,
          model: 'other-host::lab::m-think',
          replayState: foreignEnvelope,
        },
        content: [{ type: 'text' as const, text: 'from another host' }],
      }
      const bareRouteAssistant = {
        role: 'assistant' as const,
        id: 'bare-route-msg' as never,
        source: {
          kind: 'model' as const,
          provider: REMOTE_HOST_PROVIDER_ID,
          model: 'lab::m-think',
          replayState: foreignEnvelope,
        },
        content: [{ type: 'text' as const, text: 'missing host prefix' }],
      }
      for await (const _chunk of borrowerLlm.stream({
        provider: REMOTE_HOST_PROVIDER_ID,
        model: qualifiedModel,
        messages: [
          { role: 'user', content: [{ type: 'text', text: 'check repo' }] },
          foreignAssistant,
          bareRouteAssistant,
          assistantTurn1,
          { role: 'tool', id: 'tool-msg-1' as never, toolCallId: 'call-1' as never, source: { kind: 'tool', callId: 'call-1' as never }, content: [{ type: 'text', text: 'ok' }] },
        ],
      })) { /* drain */ }

      expect(hostObservedCalls).toHaveLength(2)
      const turn2Messages = hostObservedCalls[1]!.messages
      const receivedForeign = turn2Messages[1] as { source: Record<string, unknown> }
      const receivedBareRoute = turn2Messages[2] as { source: Record<string, unknown> }
      const receivedSameHost = turn2Messages[3] as { source: Record<string, unknown> }
      // Same-Host assistant message reaches Host adapter with native provider/model and intact replayState.
      expect(receivedSameHost.source).toEqual({
        kind: 'model',
        provider: 'lab',
        model: 'm-think',
        replayState: replayEnvelope,
      })
      // Foreign-Host and bare-route assistant messages have replayState stripped before reaching Host adapter.
      expect(receivedForeign.source.replayState).toBeUndefined()
      expect(receivedBareRoute.source.replayState).toBeUndefined()

      // Legacy borrower compatibility: raw `remote-host` sources sent directly over `model.share.open`
      // still survive Host's real `LlmRuntime.forAdapter()` for this Host, while foreign-Host and
      // bare-route sources without a Host prefix fail closed and get stripped.
      const transport = clientRuntime.createModelShareTransport('host-replay', 'Host Replay')
      try {
        await transport.open({
          modelId: 'lab::m-think',
          streamId: 'ms-legacy-borrower',
          messages: [
            { role: 'user', content: [{ type: 'text', text: 'legacy turn' }] },
            foreignAssistant,
            bareRouteAssistant,
            assistantTurn1,
          ],
        })
        for (;;) {
          const batch = await transport.drain('ms-legacy-borrower', 1_000)
          if (batch.done || batch.finished !== undefined) break
        }
      } finally {
        transport.release?.()
      }

      expect(hostObservedCalls).toHaveLength(3)
      const legacyMessages = hostObservedCalls[2]!.messages
      expect((legacyMessages[3] as { source: Record<string, unknown> }).source).toEqual({
        kind: 'model',
        provider: 'lab',
        model: 'm-think',
        replayState: replayEnvelope,
      })
      expect((legacyMessages[1] as { source: Record<string, unknown> }).source.replayState).toBeUndefined()
      expect((legacyMessages[2] as { source: Record<string, unknown> }).source.replayState).toBeUndefined()
    } finally {
      coordinator.close()
      await clientRuntime.close()
      await hostEnv.dispose()
      await borrowerCtx.fiber.dispose()
    }
  }, 15_000)
})
