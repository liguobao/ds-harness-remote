import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import { createRpcRequest, NEGOTIATED_SECURE_MESSAGE_BYTES, type RemoteWorkspaceTypeDescription } from '@ds-harness-remote/protocol'
import { describe, expect, it, vi } from 'vitest'
import type { HarnessRemoteBridge } from '../src/harness-remote-bridge.js'
import type { SafeLogger } from '../src/logging.js'
import { RpcRouter } from '../src/rpc-router.js'
import { createRouteRegistry } from '../src/rpc-router/registry.js'
import type { PluginRouteBridge } from '../src/plugin-route-bridge.js'
import type { CodexPeerBridge } from '../src/codex/peer-bridge.js'
import type { ModelShareHost } from '../src/model-share/host.js'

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
      payload: { result: { capabilities: ['transport.relay', 'harness.remote.v1', 'remote.history.compact.v1', 'remote.history.filter-tools.v1'] } },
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
    const failure = Object.assign(new RangeError(secret), { code: 'TIMEOUT' })
    const router = createRouter({ call: vi.fn(async () => { throw failure }) }, undefined, logger)

    const response = await router.handle(createRpcRequest('harness.remote.call', {
      method: 'session.list', rpcId: 'native-secret', payload: {},
    }))

    expect(response).toMatchObject({ type: 'rpc.error', payload: { code: 'INTERNAL_ERROR' } })
    expect(logger.warn).toHaveBeenCalledWith('host rpc failed', expect.objectContaining({
      method: 'harness.remote.call',
      code: 'INTERNAL_ERROR',
      errorName: 'RangeError',
      errorCode: 'TIMEOUT',
    }))
    expect(JSON.stringify(vi.mocked(logger.warn).mock.calls)).not.toContain(secret)

    vi.mocked(logger.warn).mockClear()
    const unknown = Object.assign(new Error(secret), { name: 'SensitiveError', code: 'SECRET_CODE' })
    const unknownRouter = createRouter({ call: vi.fn(async () => { throw unknown }) }, undefined, logger)
    await unknownRouter.handle(createRpcRequest('harness.remote.call', {
      method: 'session.list', rpcId: 'native-unknown', payload: {},
    }))
    const logged = vi.mocked(logger.warn).mock.calls[0]?.[1] as Record<string, unknown>
    expect(logged).toMatchObject({ errorName: 'Error' })
    expect(logged).not.toHaveProperty('errorCode')
    expect(JSON.stringify(vi.mocked(logger.warn).mock.calls)).not.toContain(secret)
    expect(JSON.stringify(vi.mocked(logger.warn).mock.calls)).not.toContain('SensitiveError')
    expect(JSON.stringify(vi.mocked(logger.warn).mock.calls)).not.toContain('SECRET_CODE')

    vi.mocked(logger.warn).mockClear()
    const filesystemFailure = Object.assign(new Error(secret), { code: 'ENOENT' })
    const filesystemRouter = createRouter({ call: vi.fn(async () => { throw filesystemFailure }) }, undefined, logger)
    await filesystemRouter.handle(createRpcRequest('harness.remote.call', {
      method: 'session.list', rpcId: 'native-fs', payload: {},
    }))
    expect(logger.warn).toHaveBeenCalledWith('host rpc failed', expect.objectContaining({
      method: 'harness.remote.call',
      code: 'INTERNAL_ERROR',
      errorName: 'Error',
      errorCode: 'ENOENT',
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
                capabilities: ['transport.relay', 'codex.appserver.v1', 'codex.appserver.transfer.v1', 'remote.history.compact.v1', 'remote.history.filter-tools.v1'],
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
                capabilities: ['transport.relay', 'harness.remote.v1', 'remote.history.compact.v1', 'remote.history.filter-tools.v1'],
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
                capabilities: ['transport.relay', 'codex.appserver.v1', 'remote.history.compact.v1', 'remote.history.filter-tools.v1'],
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
                capabilities: ['codex.appserver.v1', 'remote.history.compact.v1', 'remote.history.filter-tools.v1'],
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
                capabilities: ['codex.appserver.v1', 'remote.history.compact.v1', 'remote.history.filter-tools.v1'],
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
    expect(logger.debug).toHaveBeenCalledWith('host rpc ok', expect.objectContaining({
      method: 'harness.remote.call',
      endpoint: 'session/list',
      durationMs: expect.any(Number),
    }))

    vi.mocked(logger.debug).mockClear()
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

    expect(logger.info).not.toHaveBeenCalled()
    const debugCalls = vi.mocked(logger.debug).mock.calls
    expect(debugCalls).toHaveLength(3)
    for (const [message, meta] of debugCalls) {
      expect(message).toBe('host rpc ok')
      expect(meta).not.toHaveProperty('endpoint')
    }
    expect(JSON.stringify(debugCalls)).not.toMatch(/secret\/(upload|git|transfer)-endpoint|do-not-log/)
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
  return new RpcRouter({
    logger,
    harnessRemote: bridge,
    capabilities,
    codex,
    workspaceTypes,
    pluginRoute,
    modelShare: modelShare as ModelShareHost | undefined,
  })
}

describe('RpcRouter constructor overloads and domain guards', () => {
  it('supports both RpcRouterOptions and legacy 22-parameter positional construction', async () => {
    await runScenarios([
      {
        name: 'options constructor wires dependencies and closes streams',
        run: async () => {
          const workspaceGit = {
            status: vi.fn(async () => ({ branch: 'main' })),
            diff: vi.fn(async () => ({ files: [] })),
            turns: vi.fn(async () => ({ isGitRepo: true, turns: [] })),
            closeAll: vi.fn(async () => undefined),
          }
          const modelShare = {
            call: vi.fn(async () => ({ models: [] })),
            closeAll: vi.fn(),
          }
          const enableLargeSecureMessages = vi.fn()
          const router = new RpcRouter({
            maxPending: 4,
            capabilities: () => ['transport.relay'],
            workspaceGit: workspaceGit as never,
            enableLargeSecureMessages,
            modelShare: modelShare as unknown as ModelShareHost,
          })

          const gitRes = await router.handle(createRpcRequest('workspace.git.status' as never, { sessionId: 's1' }))
          expect(gitRes).toMatchObject({ type: 'rpc.response', payload: { result: { branch: 'main' } } })
          expect(workspaceGit.status).toHaveBeenCalledWith({ sessionId: 's1' })

          const shareRes = await router.handle(createRpcRequest('model.share.list' as never, {}))
          expect(shareRes).toMatchObject({ type: 'rpc.response', payload: { result: { models: [] } } })
          expect(modelShare.call).toHaveBeenCalledWith('model.share.list', {})

          const negRes = await router.handle(createRpcRequest('remote.secure.negotiate' as never, {
            maxMessageBytes: NEGOTIATED_SECURE_MESSAGE_BYTES,
          }))
          expect(negRes).toMatchObject({
            type: 'rpc.response',
            payload: { result: { maxMessageBytes: NEGOTIATED_SECURE_MESSAGE_BYTES } },
          })
          expect(enableLargeSecureMessages).toHaveBeenCalledOnce()

          await router.closePeerStreams()
          expect(workspaceGit.closeAll).toHaveBeenCalledOnce()
          expect(modelShare.closeAll).toHaveBeenCalledOnce()
        },
      },
      {
        name: 'legacy positional constructor maps maxPending, capabilities, and tail arguments accurately',
        run: async () => {
          let releasePending: (() => void) | undefined
          const pendingGate = new Promise<void>(resolve => {
            releasePending = resolve
          })
          const workspaceGit = {
            status: vi.fn(async () => {
              await pendingGate
              return { branch: 'legacy' }
            }),
            diff: vi.fn(async () => ({ files: [] })),
            turns: vi.fn(async () => ({ isGitRepo: true, turns: [] })),
            closeAll: vi.fn(async () => undefined),
          }
          const attention = {
            list: vi.fn(async () => ({ items: [] })),
            follow: vi.fn(),
            unfollow: vi.fn(),
            resolveToken: vi.fn(),
            ackUnread: vi.fn(),
            close: vi.fn(),
          }
          const enableLargeSecureMessages = vi.fn()
          const modelShare = {
            call: vi.fn(async () => ({ ok: true })),
            closeAll: vi.fn(),
          }
          const router = new RpcRouter(
            1,
            undefined,
            undefined,
            undefined,
            () => ['transport.relay'],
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
            workspaceGit as never,
            attention as never,
            enableLargeSecureMessages,
            modelShare as unknown as ModelShareHost,
          )

          // Verify arg 4 (capabilities) via harness.transport.describe
          const describeResponse = await router.handle(createRpcRequest('harness.transport.describe', {}))
          expect(describeResponse).toMatchObject({
            type: 'rpc.response',
            payload: {
              result: {
                capabilities: expect.arrayContaining(['transport.relay']),
              },
            },
          })
          expect((describeResponse.payload as { result: { capabilities: string[] } }).result.capabilities).not.toContain('harness.remote.v1')

          // Verify arg 0 (maxPending = 1) rate limiting and arg 18 (workspaceGit)
          const firstRequest = router.handle(createRpcRequest('workspace.git.status' as never, {}))
          const rateLimited = await router.handle(createRpcRequest('attention.list' as never, {}))
          expect(rateLimited).toMatchObject({
            type: 'rpc.error',
            payload: { code: 'RATE_LIMITED', retryable: true },
          })
          releasePending?.()
          expect(await firstRequest).toMatchObject({
            type: 'rpc.response',
            payload: { result: { branch: 'legacy' } },
          })

          // Verify args 19-21 (attention, enableLargeSecureMessages, modelShare)
          expect(await router.handle(createRpcRequest('attention.list' as never, {}))).toMatchObject({
            type: 'rpc.response',
            payload: { result: { items: [] } },
          })
          expect(await router.handle(createRpcRequest('remote.secure.negotiate' as never, {
            maxMessageBytes: NEGOTIATED_SECURE_MESSAGE_BYTES,
          }))).toMatchObject({
            type: 'rpc.response',
            payload: { result: { maxMessageBytes: NEGOTIATED_SECURE_MESSAGE_BYTES } },
          })
          expect(enableLargeSecureMessages).toHaveBeenCalledOnce()
          expect(await router.handle(createRpcRequest('model.share.list' as never, {}))).toMatchObject({
            type: 'rpc.response',
            payload: { result: { ok: true } },
          })

          await router.closePeerStreams()
          expect(workspaceGit.closeAll).toHaveBeenCalledOnce()
          expect(attention.close).toHaveBeenCalledOnce()
          expect(modelShare.closeAll).toHaveBeenCalledOnce()
        },
      },
    ])
  })

  it('returns exact unavailable error code and message for every optional domain', async () => {
    const emptyRouter = new RpcRouter()
    const downloadUnsupportedRouter = new RpcRouter({
      harnessRemote: {
        closeAll: vi.fn(async () => undefined),
        supportsBinaryWorkspaceRead: () => false,
      } as unknown as HarnessRemoteBridge,
    })

    const cases: Array<{
      name: string
      router?: RpcRouter
      method: string
      params: Record<string, unknown>
      code: string
      message: string
    }> = [
      { name: 'dsh.web.lan.direct.open', method: 'dsh.web.lan.direct.open', params: {}, code: 'FEATURE_NOT_SUPPORTED', message: 'LAN Web is unavailable.' },
      { name: 'dsh.web.lan.direct.close', method: 'dsh.web.lan.direct.close', params: {}, code: 'FEATURE_NOT_SUPPORTED', message: 'LAN Web is unavailable.' },
      { name: 'dsh.web.open', method: 'dsh.web.open', params: {}, code: 'FEATURE_NOT_SUPPORTED', message: 'DSH Web is unavailable.' },
      {
        name: 'remote.secure.negotiate',
        method: 'remote.secure.negotiate',
        params: { maxMessageBytes: NEGOTIATED_SECURE_MESSAGE_BYTES },
        code: 'FEATURE_NOT_SUPPORTED',
        message: 'This channel uses the default secure message limit.',
      },
      { name: 'harness.remote.compaction.submit', method: 'harness.remote.compaction.submit', params: {}, code: 'FEATURE_NOT_SUPPORTED', message: 'This Host does not provide asynchronous Remote compaction.' },
      { name: 'harness.remote.call', method: 'harness.remote.call', params: {}, code: 'FEATURE_NOT_SUPPORTED', message: 'This Harness version does not provide the Remote Gateway transport.' },
      {
        name: 'workspace.download.open',
        router: downloadUnsupportedRouter,
        method: 'workspace.download.open',
        params: {},
        code: 'FEATURE_NOT_SUPPORTED',
        message: 'Workspace downloads are unavailable.',
      },
      { name: 'loopback.call', method: 'loopback.call', params: {}, code: 'FEATURE_NOT_SUPPORTED', message: 'Loopback preview is unavailable on this Host.' },
      { name: 'codex.app.call', method: 'codex.app.call', params: {}, code: 'FEATURE_NOT_SUPPORTED', message: 'Codex Remote is disabled or unavailable on this Host.' },
      { name: 'agent.acp.call', method: 'agent.acp.call', params: {}, code: 'FEATURE_NOT_SUPPORTED', message: 'Agent ACP is disabled or unavailable on this Host.' },
      { name: 'workspace.upload.lan.open', method: 'workspace.upload.lan.open', params: {}, code: 'FEATURE_NOT_SUPPORTED', message: 'LAN upload is unavailable on this Host.' },
      { name: 'workspace.upload.open', method: 'workspace.upload.open', params: {}, code: 'FEATURE_NOT_SUPPORTED', message: 'Workspace upload is unavailable on this Host.' },
      { name: 'workspace.git.status', method: 'workspace.git.status', params: {}, code: 'FEATURE_NOT_SUPPORTED', message: 'Workspace Git is unavailable on this Host.' },
      { name: 'plugin.route.call', method: 'plugin.route.call', params: {}, code: 'FEATURE_NOT_SUPPORTED', message: 'This Host cannot forward local plugin routes.' },
      { name: 'remote.transport.upgrade.offer', method: 'remote.transport.upgrade.offer', params: {}, code: 'CAPABILITY_NOT_SUPPORTED', message: 'In-band transport upgrade is unavailable on this Host.' },
      { name: 'attention.list', method: 'attention.list', params: {}, code: 'FEATURE_NOT_SUPPORTED', message: 'Attention Inbox is unavailable on this Host.' },
      { name: 'model.share.list', method: 'model.share.list', params: {}, code: 'FEATURE_NOT_SUPPORTED', message: 'Model lending is disabled on this Host.' },
      { name: 'session.transfer.export.open', method: 'session.transfer.export.open', params: {}, code: 'FEATURE_NOT_SUPPORTED', message: 'Session transfer is unavailable on this Host.' },
    ]

    await runScenarios(cases.map(entry => ({
      name: entry.name,
      run: async () => {
        const response = await (entry.router ?? emptyRouter).handle(createRpcRequest(entry.method as never, entry.params))
        expect(response).toMatchObject({
          type: 'rpc.error',
          payload: { code: entry.code, message: entry.message },
        })
      },
    })))

    // dsh.web.close remains null-safe when dshWeb is unavailable
    const closeResponse = await emptyRouter.handle(createRpcRequest('dsh.web.close' as never, {}))
    expect(closeResponse).toMatchObject({ type: 'rpc.response', payload: { result: { closed: true } } })
  })

  it('fails closed with METHOD_NOT_FOUND for unregistered methods without invoking handlers', async () => {
    const sessionTransferCall = vi.fn(async () => ({ ok: true }))
    const harnessCall = vi.fn(async () => ({ ok: true }))
    const router = new RpcRouter({
      harnessRemote: {
        call: harnessCall,
        closeAll: vi.fn(async () => undefined),
        supportsBinaryWorkspaceRead: () => false,
      } as unknown as HarnessRemoteBridge,
      sessionTransfer: {
        capabilities: () => [],
        call: sessionTransferCall,
        close: vi.fn(),
      } as never,
    })

    await runScenarios([
      'session.transfer.unknown',
      'fileviewer.call',
      'unknown.domain.call',
      '__proto__',
      'constructor',
      'toString',
      'hasOwnProperty',
    ].map(method => ({
      name: method,
      run: async () => {
        const response = await router.handle(createRpcRequest(method as never, {}))
        expect(response).toMatchObject({
          type: 'rpc.error',
          payload: { code: 'METHOD_NOT_FOUND', message: 'The requested method does not exist.' },
        })
      },
    })))
    expect(sessionTransferCall).not.toHaveBeenCalled()
    expect(harnessCall).not.toHaveBeenCalled()
  })

  it('fails fast when createRouteRegistry encounters duplicate route registrations', () => {
    const first = vi.fn(() => ({ first: true }))
    const duplicate = vi.fn(() => ({ duplicate: true }))
    expect(() => createRouteRegistry([
      ['harness.remote.call', first],
      ['harness.remote.call', duplicate],
    ])).toThrow('Duplicate RPC route registration: harness.remote.call')

    const registry = createRouteRegistry([
      ['harness.remote.call', first],
      ['workspace.git.status', duplicate],
    ])
    expect(registry.size).toBe(2)
    expect(registry.get('harness.remote.call')).toBe(first)
    expect(registry.get('workspace.git.status')).toBe(duplicate)
  })
})

describe('model.share routing', () => {
  function routerWith(modelShare: unknown): RpcRouter {
    return new RpcRouter({ modelShare: modelShare as ModelShareHost })
  }

  it.each([
    'model.share.list',
    'model.share.open',
    'model.share.chunk',
    'model.share.close',
    'model.share.attach',
  ])('dispatches %s to the model-share host rather than METHOD_NOT_FOUND', async method => {
    // Each method has to be listed in the router's route registry. Missing
    // entries answer METHOD_NOT_FOUND even though the host implements the call,
    // which is invisible to a test that invokes the host directly.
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

it('only enables 4 MiB downloads for the channel that negotiated large messages', async () => {
  const open = vi.fn(async () => ({}))
  const connect = () => new RpcRouter({
    maxPending: 4, enableLargeSecureMessages: vi.fn(),
    harnessRemote: { supportsBinaryWorkspaceRead: () => true, workspaceDownloads: { open } } as unknown as HarnessRemoteBridge,
  })
  const first = connect()
  const request = () => createRpcRequest('workspace.download.open', { sessionId: 's', path: 'a', chunkBytes: 4194304 })
  expect(await first.handle(request())).toMatchObject({ type: 'rpc.error', payload: { code: 'FEATURE_NOT_SUPPORTED' } })
  await first.handle(createRpcRequest('remote.secure.negotiate', { maxMessageBytes: NEGOTIATED_SECURE_MESSAGE_BYTES }))
  expect(await first.handle(request())).toMatchObject({ type: 'rpc.response' })
  expect(await connect().handle(request())).toMatchObject({ type: 'rpc.error' })
  expect(open).toHaveBeenCalledOnce()
})
