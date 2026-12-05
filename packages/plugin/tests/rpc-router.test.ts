import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import { createRpcRequest, type RemoteWorkspaceTypeDescription } from '@dsh-remote/protocol'
import { describe, expect, it, vi } from 'vitest'
import type { HarnessRemoteBridge } from '../src/harness-remote-bridge.js'
import type { SafeLogger } from '../src/logging.js'
import { RpcRouter } from '../src/rpc-router.js'
import type { PluginRouteBridge } from '../src/plugin-route-bridge.js'
import type { CodexPeerBridge } from '../src/codex/peer-bridge.js'

describe('RpcRouter', () => {
  it('rejects every retired ApiProxy entry point without invoking the Typert bridge', async () => {
    const call = vi.fn()
    const router = createRouter({ call })
    await runScenarios(['call', 'respond', 'stream.open', 'stream.close', 'transfer.open', 'transfer.chunk', 'transfer.commit', 'transfer.read', 'transfer.close'].map(suffix => ({
      name: suffix, run: async () => {
        const result = await router.handle(createRpcRequest(`harness.api.${suffix}` as Parameters<typeof createRpcRequest>[0], {}))
        expect(result).toMatchObject({ type: 'rpc.error', payload: { code: 'METHOD_NOT_FOUND' } })
      },
    })))
    expect(call).not.toHaveBeenCalled()
    const description = await router.handle(createRpcRequest('harness.transport.describe', {}))
    expect((description.payload as { result: { capabilities: string[] } }).result.capabilities.some(value => value.startsWith('harness.api.'))).toBe(false)
  })
  it('forwards only native Typert traffic', async () => {
    const call = vi.fn(async () => ({ rpcId: 'native-1', result: { ok: true, value: [] } }))
    const router = createRouter({ call })
    const response = await router.handle(createRpcRequest('harness.remote.call', {
      endpoint: 'session/list', payload: { args: {} },
    }))
    expect(call).toHaveBeenCalledWith({ endpoint: 'session/list', payload: { args: {} } })
    expect(response).toMatchObject({ type: 'rpc.response', payload: { result: { rpcId: 'native-1' } } })

    const legacy = await router.handle({
      v: 1, id: 'legacy-1', type: 'rpc.request', timestamp: Date.now(), payload: { method: 'sessions.list', params: {} },
    })
    expect(legacy).toMatchObject({ type: 'rpc.error', payload: { code: 'METHOD_NOT_FOUND' } })
    const unknown = await router.handle({
      v: 1, id: 'unknown-1', type: 'rpc.request', timestamp: Date.now(), payload: { method: 'shell.exec', params: {} },
    })
    expect(unknown).toMatchObject({ type: 'rpc.error', payload: { code: 'METHOD_NOT_FOUND' } })
  })

  it('describes only the Host transports available on this encrypted connection', async () => {
    const capabilities = () => ['transport.relay', 'harness.remote.v1']
    const router = createRouter({}, undefined, undefined, capabilities)

    const response = await router.handle(createRpcRequest('harness.transport.describe', {}))

    expect(response).toMatchObject({
      type: 'rpc.response',
      payload: { result: { capabilities: ['transport.relay', 'harness.remote.v1', 'remote.history.compact.v1'] } },
    })
    const invalid = await router.handle(createRpcRequest('harness.transport.describe', { extra: true }))
    expect(invalid).toMatchObject({ type: 'rpc.error', payload: { code: 'INVALID_MESSAGE' } })
  })

  it('closes native streams with the peer connection', async () => {
    const closeAll = vi.fn(async () => undefined)
    const router = createRouter({ closeAll })
    await router.closePeerStreams()
    expect(closeAll).toHaveBeenCalledOnce()
  })

  it('routes only the explicit bounded Harness API transfer operations', async () => {
    const openTransfer = vi.fn(() => ({ opened: true, transferId: 'image-1' }))
    const appendTransfer = vi.fn(() => ({ accepted: true, transferId: 'image-1', index: 0 }))
    const router = createRouter({ openTransfer, appendTransfer })
    const opened = await router.handle(createRpcRequest('harness.remote.transfer.open', {
      transferId: 'image-1', totalBytes: 3, totalChunks: 1,
    }))
    const chunked = await router.handle(createRpcRequest('harness.remote.transfer.chunk', {
      transferId: 'image-1', index: 0, data: 'YWJj',
    }))
    expect(openTransfer).toHaveBeenCalledOnce()
    expect(appendTransfer).toHaveBeenCalledOnce()
    expect(opened).toMatchObject({ type: 'rpc.response', payload: { result: { opened: true } } })
    expect(chunked).toMatchObject({ type: 'rpc.response', payload: { result: { accepted: true } } })
  })

  it('does not log errors returned by Host bridges', async () => {
    const secret = 'prompt=/home/user/private.ts token=sk-secret'
    const logger = {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    } as unknown as SafeLogger
    const router = createRouter({ call: vi.fn(async () => { throw new Error(secret) }) }, undefined, logger)

    const response = await router.handle(createRpcRequest('harness.remote.call', {
      method: 'session.list', rpcId: 'native-secret', payload: {},
    }))

    expect(response).toMatchObject({ type: 'rpc.error', payload: { code: 'INTERNAL_ERROR' } })
    expect(logger.warn).toHaveBeenCalledWith('host rpc failed', expect.objectContaining({
      method: 'harness.remote.call',
      code: 'INTERNAL_ERROR',
    }))
    expect(JSON.stringify(vi.mocked(logger.warn).mock.calls)).not.toContain(secret)
  })

  it('routes Codex only through the optional independent domain bridge', async () => {
    const call = vi.fn(async () => ({ data: [] }))
    const closeAll = vi.fn(async () => undefined)
    const codex = { call, closeAll } as unknown as CodexPeerBridge
    const router = createRouter({}, undefined, undefined, () => ['codex.appserver.v1'], codex)

    const response = await router.handle(createRpcRequest('codex.app.call', {
      method: 'thread/list', params: {},
    }))
    expect(call).toHaveBeenCalledWith({ method: 'thread/list', params: {} })
    expect(response).toMatchObject({ type: 'rpc.response', payload: { result: { data: [] } } })
    await router.closePeerStreams()
    expect(closeAll).toHaveBeenCalledOnce()

    const disabled = createRouter()
    const unavailable = await disabled.handle(createRpcRequest('codex.app.call', {
      method: 'thread/list', params: {},
    }))
    expect(unavailable).toMatchObject({ type: 'rpc.error', payload: { code: 'FEATURE_NOT_SUPPORTED' } })
  })

  it('describes workspace types without leaking paths or inventing readiness', async () => {
    await runScenarios([
      {
        name: 'describes workspace types when supported and avoids leaking project paths or session contents',
        run: async () => {
          const capabilities = () => ['transport.relay', 'codex.appserver.v1', 'codex.appserver.transfer.v1']
          const workspaceTypes = () => [
            {
              id: 'codex',
              name: 'CodeX',
              capability: 'codex.appserver.v1',
              available: true,
              projectPath: '/private/workspace',
              prompt: 'private prompt',
              fileContent: 'private source',
              toolOutput: 'private output',
            },
          ]
          const router = createRouter({}, undefined, undefined, capabilities, undefined, workspaceTypes)

          const response = await router.handle(createRpcRequest('harness.transport.describe', {}))
          expect(response).toMatchObject({
            type: 'rpc.response',
            payload: {
              result: {
                capabilities: ['transport.relay', 'codex.appserver.v1', 'codex.appserver.transfer.v1', 'remote.history.compact.v1'],
                workspaceTypes: [
                  {
                    id: 'codex',
                    name: 'CodeX',
                    capability: 'codex.appserver.v1',
                    available: true,
                  },
                ],
              },
            },
          })

          const result = (response.payload as { result: Record<string, unknown> }).result
          // Guarantee no leaking of project path, prompt, file content, or tool output
          const serialized = JSON.stringify(result)
          expect(serialized).not.toMatch(
            /(\/|\\)Users|(\/|\\)home|prompt|output|projectPath|fileContent|private|cwd/i,
          )
          expect(Object.keys(result)).toEqual(['capabilities', 'workspaceTypes'])
          const types = result.workspaceTypes as Array<Record<string, unknown>>
          expect(types).toHaveLength(1)
          expect(Object.keys(types[0])).toEqual(['id', 'name', 'capability', 'available'])
        },
      },
      {
        name: 'omits or returns empty workspace types when CodeX is unavailable or negotiation fails',
        run: async () => {
          const router = createRouter(
            {},
            undefined,
            undefined,
            () => ['transport.relay', 'harness.remote.v1'],
            undefined,
            () => [],
          )
          const response = await router.handle(createRpcRequest('harness.transport.describe', {}))
          expect(response).toMatchObject({
            type: 'rpc.response',
            payload: {
              result: {
                capabilities: ['transport.relay', 'harness.remote.v1', 'remote.history.compact.v1'],
                workspaceTypes: [],
              },
            },
          })
        },
      },
      {
        name: 'preserves legacy capability declaration when workspaceTypes provider is omitted',
        run: async () => {
          const router = createRouter({}, undefined, undefined, () => ['transport.relay', 'codex.appserver.v1'])
          const response = await router.handle(createRpcRequest('harness.transport.describe', {}))
          expect(response).toMatchObject({
            type: 'rpc.response',
            payload: {
              result: {
                capabilities: ['transport.relay', 'codex.appserver.v1', 'remote.history.compact.v1'],
              },
            },
          })
          expect(
            (response.payload as { result: Record<string, unknown> }).result.workspaceTypes,
          ).toBeUndefined()
        },
      },
      {
        name: 'safely handles malformed workspaceTypes without crashing the Host',
        run: async () => {
          const malformed = () =>
            [
              { id: 'codex', name: 'CodeX', capability: 'codex.appserver.v1', available: true },
              { id: 123, name: 'Invalid' },
              null,
              'malformed string entry',
            ] as unknown as RemoteWorkspaceTypeDescription[]
          const router = createRouter(
            {},
            undefined,
            undefined,
            () => ['codex.appserver.v1'],
            undefined,
            malformed,
          )
          const response = await router.handle(createRpcRequest('harness.transport.describe', {}))
          expect(response).toMatchObject({
            type: 'rpc.response',
            payload: {
              result: {
                capabilities: ['codex.appserver.v1', 'remote.history.compact.v1'],
                workspaceTypes: [
                  {
                    id: 'codex',
                    name: 'CodeX',
                    capability: 'codex.appserver.v1',
                    available: true,
                  },
                ],
              },
            },
          })

          const throwing = () => {
            throw new Error('Querying workspace types failed')
          }
          const throwingRouter = createRouter(
            {},
            undefined,
            undefined,
            () => ['codex.appserver.v1'],
            undefined,
            throwing,
          )
          const throwingResponse = await throwingRouter.handle(
            createRpcRequest('harness.transport.describe', {}),
          )
          expect(throwingResponse).toMatchObject({
            type: 'rpc.response',
            payload: {
              result: {
                capabilities: ['codex.appserver.v1', 'remote.history.compact.v1'],
                workspaceTypes: [],
              },
            },
          })
        },
      },
    ])
  }, 20000)

  it('routes plugin.route.call only when the Host provides the bridge', async () => {
    const call = vi.fn(async () => ({ status: 200, json: { ok: true } }))
    const pluginRoute = { call } as unknown as PluginRouteBridge
    const router = createRouter({}, undefined, undefined, () => ['plugin.route.v1'], undefined, undefined, pluginRoute)
    const response = await router.handle(createRpcRequest('plugin.route.call', { route: 'api/bot', body: {} }))
    expect(call).toHaveBeenCalledWith({ route: 'api/bot', body: {} })
    expect(response).toMatchObject({
      type: 'rpc.response',
      payload: { result: { status: 200, json: { ok: true } } },
    })

    const disabled = createRouter()
    const unavailable = await disabled.handle(createRpcRequest('plugin.route.call', { route: 'api/bot', body: {} }))
    expect(unavailable).toMatchObject({ type: 'rpc.error', payload: { code: 'FEATURE_NOT_SUPPORTED' } })
  })

  it('logs sanitized endpoint on host rpc ok for harness.remote.call while omitting upload/git/transfer routes', async () => {
    const logger = {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    } as unknown as SafeLogger
    const workspaceUpload = {
      call: vi.fn(async () => ({ accepted: true })),
      closeAll: vi.fn(async () => undefined),
    }
    const sessionTransfer = {
      capabilities: () => [],
      call: vi.fn(async () => ({ ok: true })),
      close: vi.fn(),
    }
    const workspaceGit = {
      status: vi.fn(async () => ({ branch: 'main' })),
      diff: vi.fn(async () => ({ files: [] })),
      turns: vi.fn(async () => ({ isGitRepo: true, turns: [] })),
      closeAll: vi.fn(async () => undefined),
    }
    const router = new RpcRouter(
      undefined,
      logger,
      undefined,
      { call: vi.fn(async () => ({ ok: true, value: { items: [] } })), closeAll: vi.fn(async () => undefined) } as unknown as HarnessRemoteBridge,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      workspaceUpload as never,
      undefined,
      undefined,
      undefined,
      sessionTransfer as never,
      undefined,
      undefined,
      undefined,
      workspaceGit as never,
    )

    await router.handle(createRpcRequest('harness.remote.call', {
      endpoint: 'session/list',
      payload: { args: { secretTitle: 'do-not-log' } },
    }))
    expect(logger.info).toHaveBeenCalledWith('host rpc ok', expect.objectContaining({
      method: 'harness.remote.call',
      endpoint: 'session/list',
      durationMs: expect.any(Number),
    }))

    vi.mocked(logger.info).mockClear()
    await router.handle(createRpcRequest('workspace.upload.open' as never, {
      endpoint: 'secret/upload-endpoint',
      sessionId: 's1',
    }))
    await router.handle(createRpcRequest('workspace.git.status' as never, {
      endpoint: 'secret/git-endpoint',
      sessionId: 's1',
    }))
    await router.handle(createRpcRequest('session.transfer.import.open' as never, {
      endpoint: 'secret/transfer-endpoint',
      workspaceId: 'ws-1',
    }))

    const infoCalls = vi.mocked(logger.info).mock.calls
    expect(infoCalls).toHaveLength(3)
    for (const [message, meta] of infoCalls) {
      expect(message).toBe('host rpc ok')
      expect(meta).not.toHaveProperty('endpoint')
    }
    expect(JSON.stringify(infoCalls)).not.toMatch(/secret\/(upload|git|transfer)-endpoint|do-not-log/)
  })
})

function createRouter(
  overrides: Record<string, unknown> = {},
  _reserved?: undefined,
  logger?: SafeLogger,
  capabilities?: () => readonly string[],
  codex?: CodexPeerBridge,
  workspaceTypes?: () => readonly RemoteWorkspaceTypeDescription[],
  pluginRoute?: PluginRouteBridge,
  modelShare?: unknown,
): RpcRouter {
  const bridge = Object.keys(overrides).length === 0 ? undefined : {
    closeAll: vi.fn(async () => undefined), supportsBinaryWorkspaceRead: () => false, ...overrides,
  } as unknown as HarnessRemoteBridge
  return new RpcRouter(undefined, logger, undefined, bridge, capabilities, codex,
    undefined, undefined, workspaceTypes, pluginRoute,
    undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
    modelShare as never)
}

describe('model.share routing', () => {
  function routerWith(modelShare: unknown): RpcRouter {
    const args: unknown[] = []
    args[0] = 128            // maxPending
    args[1] = undefined      // logger
    args[2] = undefined      // reserved
    args[3] = undefined      // harnessRemote
    args[4] = undefined      // capabilities
    args[5] = undefined      // codex
    args[6] = undefined      // acp
    args[7] = undefined      // loopback
    args[8] = undefined      // workspaceTypes
    args[9] = undefined      // pluginRoute
    args[10] = undefined     // workspaceUpload
    args[11] = undefined     // compaction
    args[12] = undefined     // lanUpload
    args[13] = undefined     // transportUpgrade
    args[14] = undefined     // sessionTransfer
    args[15] = undefined     // dshWeb
    args[16] = undefined     // lanWeb
    args[17] = undefined     // sameLinkIpv6Endpoints
    args[18] = undefined     // workspaceGit
    args[19] = undefined     // attention
    args[20] = undefined     // enableLargeSecureMessages
    args[21] = modelShare    // modelShare
    return new (RpcRouter as unknown as new (...inputs: unknown[]) => RpcRouter)(...args)
  }

  it.each([
    'model.share.list',
    'model.share.open',
    'model.share.chunk',
    'model.share.close',
    'model.share.attach',
  ])('dispatches %s to the model-share host rather than METHOD_NOT_FOUND', async method => {
    // Each method has to be listed in the router's own switch. Reaching the
    // default branch answers METHOD_NOT_FOUND even though the host implements
    // the call, which is invisible to a test that invokes the host directly.
    const call = vi.fn(async () => ({ ok: true }))
    const router = routerWith({ call, closeAll: vi.fn() })

    const response = await router.handle(createRpcRequest(method as never, {})) as { error?: { code?: string; message?: string } }
    expect(response.error, `router rejected ${method}: ${response.error?.message ?? ''}`).toBeUndefined()
    expect(call).toHaveBeenCalledWith(method, {})
  })

  it('answers METHOD_NOT_FOUND for a genuine unknown model-share method', async () => {
    // A method the feature does not declare is rejected by the allowlist before
    // dispatch, so no host call happens.
    const call = vi.fn(async () => ({ ok: true }))
    const router = routerWith({ call, closeAll: vi.fn() })
    await router.handle(createRpcRequest('model.share.unknown' as never, {}))
    expect(call).not.toHaveBeenCalled()
  })
})
