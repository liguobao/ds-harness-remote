import { createManualStream } from './manual-stream.js'
import { runScenarios, scenarioName } from '../../../scripts/test-scenarios.mjs'
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { gzip } from 'node:zlib'
import { createRpcRequest, type LoopbackRead, type LoopbackWsRead, type RemoteMessage, type RpcErrorPayload, type RpcResponsePayload } from '@ds-harness-remote/protocol'
import { describe, expect, it, vi } from 'vitest'
import { WebSocketServer } from 'ws'
import type { ResolvedConfig } from '../src/config.js'
import { IdentityStore, type HostIdentity } from '../src/identity-store.js'
import type { SafeLogger } from '../src/logging.js'
import { HostPluginRuntime } from '../src/service.js'
import { probeRemoteHostFeatures } from '../src/client-capabilities.js'
import { HostServerConnection } from '../src/server-connection.js'
import { ServerCredentialStore } from '../src/server-credentials.js'
import { CodexRemoteDomain } from '../src/codex/domain.js'
import { CodexAppServerError, type CodexAppServerLike } from '../src/codex/app-server.js'
import type { AuthenticatedPeerChannel } from '../src/types.js'
import type { LocalTypertGateway, TypertRpcResult } from '../src/typert-gateway-contract.js'

describe('HostPluginRuntime multi-Client routing', () => {
  it('preserves the Host identity when owned registration rejects the authorizing Client', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'remote-owned-role-revoked-'))
    const store = new IdentityStore({ directory })
    const host = await store.loadOrCreate('Host')
    const credentials = new ServerCredentialStore(directory)
    const saved = await credentials.save({
      serverUrl: 'https://server.example', deviceId: host.deviceId, authorizationMethod: 'account',
      accessToken: 'current-host-access', refreshToken: 'current-host-refresh',
      accessTokenExpiresAt: Date.now() + 600_000, refreshTokenExpiresAt: Date.now() + 86_400_000,
    })
    const fetcher = vi.fn(async () => Response.json({ error: { code: 'DEVICE_REVOKED', message: 'device revoked', retryable: false } }, { status: 401 }))
    vi.stubGlobal('fetch', fetcher)
    const runtime = new HostPluginRuntime({ ...config(), serverUrl: 'https://server.example', hostControl: { enabled: false } }, store, logger())
    try {
      await runtime.start()
      const before = runtime.currentIdentity()
      await expect(runtime.authorizeHostAsOwned('revoked-client-token')).rejects.toMatchObject({ code: 'DEVICE_REVOKED' })
      expect(runtime.currentIdentity().deviceId).toBe(before.deviceId)
      expect((await new IdentityStore({ directory }).loadExisting())?.publicKey).toBe(before.publicKey)
      expect(await credentials.load(saved.serverUrl, host.deviceId)).toEqual(saved)
      expect(fetcher).toHaveBeenCalledTimes(1)
    } finally {
      await runtime.close()
      vi.unstubAllGlobals()
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('controls inbound Host server connection startup according to hostControl and pairingHostOnly policy', async () => {
    const start = vi.spyOn(HostServerConnection.prototype, 'start').mockImplementation(() => undefined)
    try {
      await runScenarios([
        { name: 'hostControl=false without pairing policy skips startup', enabled: false, pairingHostOnly: false },
        { name: 'hostControl=false with pairingHostOnly self-heals startup', enabled: false, pairingHostOnly: true },
        { name: 'hostControl=true starts normally', enabled: true, pairingHostOnly: false },
      ].map(({ name, enabled, pairingHostOnly }) => ({ name, run: async () => {
        start.mockClear()
        const directory = await mkdtemp(join(tmpdir(), 'dsh-host-startup-'))
        const log = logger()
        if (pairingHostOnly) await new ServerCredentialStore(directory).restrictPairingHostOnly()
        const runtime = new HostPluginRuntime(
          { ...config(), serverUrl: 'https://server.example', hostControl: { enabled } },
          Object.assign(identities(), { directory }),
          log,
        )
        try {
          await runtime.start()
          const shouldStart = enabled || pairingHostOnly
          expect(start).toHaveBeenCalledTimes(shouldStart ? 1 : 0)
          if (!enabled && !pairingHostOnly) {
            expect(runtime.hostStatus()).toMatchObject({ online: false, authorized: false, accountRequired: false, pairingHostOnly: false })
            expect(log.info).toHaveBeenCalledWith('host control disabled; skipping server control connection')
          } else if (!enabled && pairingHostOnly) {
            expect(runtime.hostStatus()).toMatchObject({ pairingHostOnly: true })
            expect(log.info).toHaveBeenCalledWith('pairing host-only policy overrides disabled hostControl; starting server control connection')
          } else {
            expect(log.info).not.toHaveBeenCalledWith('host control disabled; skipping server control connection')
            expect(log.info).not.toHaveBeenCalledWith('pairing host-only policy overrides disabled hostControl; starting server control connection')
          }
        } finally {
          await runtime.close()
          await rm(directory, { recursive: true, force: true })
        }
      } })))
    } finally { start.mockRestore() }
  })

  it('delays cold-start connection for authorized Hosts, skips delay on reconnectHost, cancels on close, deduplicates start, and avoids network calls when unauthorized', async () => {
    await runScenarios([
      {
        name: 'authorized Host delays initial connect, ignores duplicate start, and reconnectHost skips delay',
        run: async () => {
          const directory = await mkdtemp(join(tmpdir(), 'dsh-host-delay-auth-'))
          const store = new IdentityStore({ directory, role: 'host' })
          const host = await store.loadOrCreate('Host')
          await new ServerCredentialStore(directory).save({
            serverUrl: 'https://server.example',
            deviceId: host.deviceId,
            authorizationMethod: 'account',
            account: 'owner@example.com',
            accessToken: 'host-access-token',
            refreshToken: 'host-refresh-token',
            accessTokenExpiresAt: Date.now() + 600_000,
            refreshTokenExpiresAt: Date.now() + 86_400_000,
          })
          const startSpy = vi.spyOn(HostServerConnection.prototype, 'start')
          const fetcher = vi.fn(async () => new Response(JSON.stringify({ error: { code: 'NOT_FOUND', message: 'not found', retryable: false } }), {
            status: 404,
            headers: { 'content-type': 'application/json' },
          }))
          vi.stubGlobal('fetch', fetcher)
          const runtime = new HostPluginRuntime(
            { ...config(), serverUrl: 'https://server.example', startupConnectDelayMs: 60_000 },
            store,
            logger(),
          )
          try {
            await Promise.all([runtime.start(), runtime.start()])
            await runtime.start()
            expect(startSpy).toHaveBeenCalledTimes(1)
            expect(startSpy).toHaveBeenCalledWith({ delayMs: 60_000 })
            expect(fetcher).not.toHaveBeenCalled()
            expect(runtime.hostStatus()).toMatchObject({ authorized: true, online: false, reconnecting: true })

            runtime.reconnectHost()
            await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1))
          } finally {
            await runtime.close()
            startSpy.mockRestore()
            vi.unstubAllGlobals()
            await rm(directory, { recursive: true, force: true })
          }
        },
      },
      {
        name: 'closing an authorized Host during startup delay cancels timer even while attention.close() is blocked',
        run: async () => {
          const directory = await mkdtemp(join(tmpdir(), 'dsh-host-delay-close-'))
          const store = new IdentityStore({ directory, role: 'host' })
          const host = await store.loadOrCreate('Host')
          await new ServerCredentialStore(directory).save({
            serverUrl: 'https://server.example',
            deviceId: host.deviceId,
            authorizationMethod: 'account',
            account: 'owner@example.com',
            accessToken: 'host-access-token',
            refreshToken: 'host-refresh-token',
            accessTokenExpiresAt: Date.now() + 600_000,
            refreshTokenExpiresAt: Date.now() + 86_400_000,
          })
          const fetcher = vi.fn(async () => new Response('{}', { status: 404 }))
          vi.stubGlobal('fetch', fetcher)
          const runtime = new HostPluginRuntime(
            { ...config(), serverUrl: 'https://server.example', startupConnectDelayMs: 60 },
            store,
            logger(),
          )
          let releaseAttentionClose!: () => void
          const attentionBlocked = new Promise<void>(resolve => { releaseAttentionClose = resolve })
          const attention = runtime.attentionTracker()
          const realAttentionClose = attention.close.bind(attention)
          vi.spyOn(attention, 'close').mockImplementation(async () => {
            await attentionBlocked
            await realAttentionClose()
          })
          try {
            await runtime.start()
            expect(fetcher).not.toHaveBeenCalled()
            const closing = runtime.close()
            // Advance well past startupConnectDelayMs while attention.close() is still pending.
            await new Promise(resolve => setTimeout(resolve, 140))
            expect(fetcher).not.toHaveBeenCalled()
            releaseAttentionClose()
            await closing
            await new Promise(resolve => setTimeout(resolve, 80))
            expect(fetcher).not.toHaveBeenCalled()
          } finally {
            releaseAttentionClose()
            await runtime.close()
            vi.unstubAllGlobals()
            await rm(directory, { recursive: true, force: true })
          }
        },
      },
      {
        name: 'unattended authorized Host automatically connects once startupConnectDelayMs elapses',
        run: async () => {
          const directory = await mkdtemp(join(tmpdir(), 'dsh-host-delay-unattended-'))
          const store = new IdentityStore({ directory, role: 'host' })
          const host = await store.loadOrCreate('Host')
          await new ServerCredentialStore(directory).save({
            serverUrl: 'https://server.example',
            deviceId: host.deviceId,
            authorizationMethod: 'account',
            account: 'owner@example.com',
            accessToken: 'host-access-token-value',
            refreshToken: 'host-refresh-token-value',
            accessTokenExpiresAt: Date.now() + 600_000,
            refreshTokenExpiresAt: Date.now() + 86_400_000,
          })
          const fetcher = vi.fn(async () => new Response(JSON.stringify({ error: { code: 'NOT_FOUND', message: 'not found', retryable: false } }), {
            status: 404,
            headers: { 'content-type': 'application/json' },
          }))
          vi.stubGlobal('fetch', fetcher)
          const runtime = new HostPluginRuntime(
            { ...config(), serverUrl: 'https://server.example', startupConnectDelayMs: 60 },
            store,
            logger(),
          )
          try {
            await runtime.start()
            expect(fetcher).not.toHaveBeenCalled()
            await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1), { timeout: 1_000 })
          } finally {
            await runtime.close()
            vi.unstubAllGlobals()
            await rm(directory, { recursive: true, force: true })
          }
        },
      },
      {
        name: 'unauthorized Host does not delay or issue invalid network requests on startup',
        run: async () => {
          for (const expired of [false, true]) {
            const directory = await mkdtemp(join(tmpdir(), 'dsh-host-delay-unauth-'))
            const store = new IdentityStore({ directory, role: 'host' })
            const host = await store.loadOrCreate('Host')
            if (expired) {
              await new ServerCredentialStore(directory).save({
                serverUrl: 'https://server.example',
                deviceId: host.deviceId,
                authorizationMethod: 'account',
                account: 'expired@example.com',
                accessToken: 'expired-access-token-value',
                refreshToken: 'expired-refresh-token-value',
                accessTokenExpiresAt: 1,
                refreshTokenExpiresAt: 1,
              })
            }
            const startSpy = vi.spyOn(HostServerConnection.prototype, 'start')
            const fetcher = vi.fn(async () => new Response('{}', { status: 500 }))
            vi.stubGlobal('fetch', fetcher)
            const runtime = new HostPluginRuntime(
              { ...config(), serverUrl: 'https://server.example', startupConnectDelayMs: 60_000 },
              store,
              logger(),
            )
            try {
              await runtime.start()
              expect(startSpy).toHaveBeenCalledWith({ delayMs: 0 })
              await vi.waitFor(() => expect(runtime.hostStatus()).toMatchObject({
                authorized: false,
                online: false,
                reconnecting: false,
                accountRequired: true,
                error: 'ACCOUNT_AUTH_REQUIRED',
              }))
              expect(fetcher).not.toHaveBeenCalled()
            } finally {
              await runtime.close()
              startSpy.mockRestore()
              vi.unstubAllGlobals()
              await rm(directory, { recursive: true, force: true })
            }
          }
        },
      },
    ])
  })

  it('advertises CodeX readiness over the authenticated channel', async () => {
    const rows = [
      'ready',
      'disabled',
      'protocol-failure',
      'permission-denied',
      'signed-out',
      'account-failure',
      'not-ready',
    ] as const
    await runScenarios(
      rows.map((row, index) => {
        const scenario = row
        return {
          name: scenarioName(
            'advertises CodeX workspace types over the authenticated channel only when %s',
            row,
            index,
          ),
          run: async () => {
            const settings = { ...config(), codex: { enabled: scenario !== 'disabled', binary: '/test/codex' } }
            const runtime = new HostPluginRuntime(settings, identities(), logger())
            let ready = false
            const app: CodexAppServerLike = {
              start: vi.fn(async () => {
                if (scenario === 'protocol-failure' || scenario === 'permission-denied') {
                  throw new CodexAppServerError('CODEX_START_FAILED', scenario)
                }
                ready = scenario !== 'not-ready'
              }),
              isReady: () => ready,
              call: vi.fn(async (method) => {
                if (method !== 'account/read')
                  throw new Error('Capability discovery must not query projects or sessions.')
                if (scenario === 'account-failure')
                  throw new CodexAppServerError('CODEX_REQUEST_TIMEOUT', 'account unavailable')
                return {
                  requiresOpenaiAuth: true,
                  account: scenario === 'signed-out' ? null : { type: 'chatgpt' },
                  projectPath: '/private/workspace',
                  prompt: 'private prompt',
                  fileContent: 'private source',
                  toolOutput: 'private output',
                }
              }),
              respond: vi.fn(async () => undefined),
              respondError: vi.fn(async () => undefined),
              onInbound: () => () => undefined,
              onUnavailable: () => () => undefined,
              close: vi.fn(async () => {
                ready = false
              }),
            }
            const factory = vi.fn(() => app)
            // Exercise the real domain startup/auth state machine with a controlled upstream.
            ;(runtime as unknown as { codex: CodexRemoteDomain }).codex = new CodexRemoteDomain(
              settings.codex,
              logger(),
              factory,
            )
            const channel = fakeChannel('workspace-types', 'client-phone')
            const describe = async () => {
              const request = createRpcRequest('harness.transport.describe', {})
              channel.push(request)
              let response: RemoteMessage | undefined
              await vi.waitFor(() => {
                response = channel
                  .sent()
                  .find(
                    (message) =>
                      message.type === 'rpc.response' &&
                      (message.payload as RpcResponsePayload).requestId === request.id,
                  )
                expect(response).toBeDefined()
              })
              return (response!.payload as RpcResponsePayload).result as {
                capabilities: string[]
                workspaceTypes: unknown[]
              }
            }
            try {
              await runtime.start()
              await runtime.acceptAuthenticatedPeer(channel)
              const result = await describe()
              expect(result.capabilities).toEqual(
                scenario === 'ready'
                  ? [
                      'workspace.upload.v1',
                      'codex.appserver.v1',
                      'codex.appserver.transfer.v1',
                      'codex.project.manage.v1',
                      'codex.commands.v1',
                      'remote.history.compact.v1', 'remote.history.filter-tools.v1',
                      'remote.compaction.async.v1',
                      'workspace.upload.binary.v1',
                      'workspace.upload.lan.v1',
                      'workspace.git.read.v1',
                      'workspace.git.turn.v1',
                      'attention.inbox.v1',
                      'usage.quota.v1',
                    ]
                  : ['workspace.upload.v1', 'remote.history.compact.v1', 'remote.history.filter-tools.v1', 'remote.compaction.async.v1', 'workspace.upload.binary.v1', 'workspace.upload.lan.v1', 'workspace.git.read.v1', 'workspace.git.turn.v1', 'attention.inbox.v1', 'usage.quota.v1'],
              )
              expect(result.workspaceTypes).toEqual(
                scenario === 'ready'
                  ? [{ id: 'codex', name: 'CodeX', capability: 'codex.appserver.v1', available: true }]
                  : [],
              )
              expect(JSON.stringify(result)).not.toMatch(/private|projectPath|prompt|fileContent|toolOutput/)
              if (scenario === 'disabled') expect(factory).not.toHaveBeenCalled()
              if (scenario === 'ready') {
                expect(app.call).toHaveBeenCalledWith('account/read', { refreshToken: false }, 15_000)
                // The advertisement must reflect a lost upstream immediately, without cached readiness.
                ready = false
                const disconnected = await describe()
                expect(disconnected.workspaceTypes).toEqual([])
                expect(disconnected.capabilities).not.toContain('codex.appserver.v1')
                expect(disconnected.capabilities).not.toContain('codex.appserver.transfer.v1')
              }
            } finally {
              await runtime.close()
            }
          },
        }
      }),
    )
  })

  it('starts the Harness Host without waiting for ACP and advertises enabled backend support during warmup', async () => {
    const settings = { ...config(), serverUrl: 'https://example.invalid', acp: { enabled: true, backends: [
      { id: 'antigravity', enabled: true, command: 'agy', args: [] },
      { id: 'cursor', enabled: false, command: 'agent', args: ['acp'] },
    ] } }
    const runtime = new HostPluginRuntime(settings, { ...identities(), directory: '/tmp/dsh-remote-startup-test' } as IdentityStore, logger(), localGateway())
    let release!: () => void
    const pending = new Promise<void>(resolve => { release = resolve })
    const start = vi.fn()
    const stop = vi.fn(async () => undefined)
    const internal = runtime as unknown as {
      acp: { start(): Promise<void> }
      readHarnessVersion(): Promise<string>
      createServerConnection(): unknown
    }
    vi.spyOn(internal.acp, 'start').mockReturnValue(pending)
    vi.spyOn(internal, 'readHarnessVersion').mockResolvedValue('0.2.0-rc.1')
    vi.spyOn(internal, 'createServerConnection').mockReturnValue({ start, stop, isOnline: () => true, lastError: () => undefined })
    try {
      await runtime.start()
      expect(start).toHaveBeenCalledTimes(1)
      const capabilities = runtime.diagnostics().capabilities
      expect(capabilities).toContain('harness.remote.v3')
      expect(capabilities).toContain('agent.acp.antigravity.v1')
      expect(capabilities).not.toContain('agent.acp.cursor.v1')
      expect(runtime.diagnostics().workspaceTypes).toEqual([{
        id: 'antigravity', name: 'Antigravity', capability: 'agent.acp.antigravity.v1', available: false,
      }])
    } finally {
      await runtime.close()
      release()
      await pending
    }
    expect(stop).toHaveBeenCalledTimes(1)
  })

  it('withholds Harness transport when the Host Session API is absent', async () => {
    const gateway = localGateway()
    const dispatch = vi.mocked(gateway.dispatch)
    dispatch.mockResolvedValueOnce({ ok: false, error: {
      code: 'gateway/invocation-unavailable', message: 'Unavailable', details: {},
    } })
    const log = logger()
    const runtime = new HostPluginRuntime(config(), identities(), log, gateway)
    const channel = fakeChannel('missing-host-api', 'client-phone')
    try {
      await runtime.start()
      await runtime.acceptAuthenticatedPeer(channel)
      const describe = async (): Promise<string[]> => {
        const request = createRpcRequest('harness.transport.describe', {})
        channel.push(request)
        let response: RemoteMessage | undefined
        await vi.waitFor(() => {
          response = channel.sent().find(message => message.type === 'rpc.response'
            && (message.payload as RpcResponsePayload).requestId === request.id)
          expect(response).toBeDefined()
        })
        return ((response!.payload as RpcResponsePayload).result as { capabilities: string[] }).capabilities
      }
      const missing = await describe()
      expect(dispatch).toHaveBeenCalledWith('session/list', { args: { __remoteCapabilityProbe: true } }, expect.any(AbortSignal))
      expect(missing.some(value => value.startsWith('harness.remote.'))).toBe(false)
      expect(missing).not.toContain('harness.remote.stream.transfer.v1')
      await expect(probeRemoteHostFeatures({ rpc: async () => ({ capabilities: missing }) } as never))
        .rejects.toMatchObject({ code: 'FEATURE_NOT_SUPPORTED' })
      expect(log.warn).toHaveBeenCalledOnce()
      const recovered = await describe()
      expect(recovered.some(value => value === 'harness.remote.v1' || value === 'harness.remote.v3')).toBe(true)
      expect(recovered).toContain('harness.remote.stream.transfer.v1')
      expect(recovered).toContain('harness.remote.core03.v1')
    } finally { await runtime.close() }
  })

  it('discovers capabilities for concurrent Clients without reading persisted sessions', async () => {
    const gateway = localGateway()
    const readSessions = vi.fn(() => new Promise<TypertRpcResult>(() => {}))
    vi.mocked(gateway.dispatch).mockImplementation(async (endpoint, payload) => {
      if (endpoint === 'session/list' && (payload as { args: object }).args
        && '__remoteCapabilityProbe' in (payload as { args: object }).args) {
        return { ok: false, error: { code: 'gateway/arguments-invalid', message: 'Unknown argument', details: {} } }
      }
      return readSessions()
    })
    const runtime = new HostPluginRuntime(config(), identities(), logger(), gateway)
    const channels = [fakeChannel('slow-history-phone', 'phone'), fakeChannel('slow-history-tablet', 'tablet')]
    try {
      await runtime.start()
      for (const channel of channels) await runtime.acceptAuthenticatedPeer(channel)
      const requests = channels.map(channel => {
        const request = createRpcRequest('harness.transport.describe', {})
        channel.push(request)
        return request
      })
      await vi.waitFor(() => {
        for (const [index, channel] of channels.entries()) {
          const response = channel.sent().find(row => row.type === 'rpc.response'
            && (row.payload as RpcResponsePayload).requestId === requests[index]!.id)
          expect(response).toBeDefined()
          const capabilities = ((response!.payload as RpcResponsePayload).result as { capabilities: string[] }).capabilities
          expect(capabilities.some(value => value === 'harness.remote.v1' || value === 'harness.remote.v3')).toBe(true)
        }
      })
      expect(readSessions).not.toHaveBeenCalled()
    } finally { await runtime.close() }
  })

  it('runs /compact as a Host-owned operation with idempotent submission and status', async () => {
    const gateway = localGateway()
    let release!: (value: TypertRpcResult) => void
    vi.mocked(gateway.dispatch).mockImplementation(async (endpoint: string) => {
      if (endpoint === 'session/list') return { ok: false as const, error: { code: 'gateway/arguments-invalid', message: 'Unknown argument', details: {} } }
      if (endpoint === 'commands/execute') {
        return await new Promise(resolve => { release = resolve })
      }
      return { ok: true as const }
    })
    const runtime = new HostPluginRuntime(config(), identities(), logger(), gateway)
    const channel = fakeChannel('compaction-client', 'client-phone')
    const rpc = async (method: string, params: unknown): Promise<Record<string, unknown>> => {
      const request = createRpcRequest(method as never, params)
      channel.push(request)
      let response: RemoteMessage | undefined
      await vi.waitFor(() => {
        response = channel.sent().find(message => message.type === 'rpc.response'
          && (message.payload as RpcResponsePayload).requestId === request.id)
        expect(response).toBeDefined()
      })
      return (response!.payload as RpcResponsePayload).result as Record<string, unknown>
    }
    try {
      await runtime.start()
      await runtime.acceptAuthenticatedPeer(channel)

      const submitted = await rpc('harness.remote.compaction.submit', { sessionId: 'session-1', requestId: 'request-1' })
      expect(submitted.state).toBe('accepted')
      const duplicate = await rpc('harness.remote.compaction.submit', { sessionId: 'session-1', requestId: 'request-1' })
      expect(duplicate.operationId).toBe(submitted.operationId)
      expect(vi.mocked(gateway.dispatch).mock.calls.filter(([endpoint]) => endpoint === 'commands/execute')).toHaveLength(1)

      const first = await rpc('harness.remote.compaction.status', {
        sessionId: 'session-1', operationId: submitted.operationId,
      })
      expect(['accepted', 'running']).toContain(first.state)

      release({ ok: true, value: { result: { kind: 'success', text: 'Compacted.' } } })
      await vi.waitFor(async () => {
        const status = await rpc('harness.remote.compaction.status', {
          sessionId: 'session-1', operationId: submitted.operationId,
        })
        expect(status).toMatchObject({ state: 'succeeded', message: 'Compacted.' })
      })
    } finally { await runtime.close() }
  })


  it('reports an unready or unverified Session API as a retryable discovery failure', async () => {
    await runScenarios([
      { name: 'service unavailable', answer: { ok: false as const, error: {
        code: 'gateway/service-unavailable', message: 'Service unavailable', details: {},
      } }, message: 'The Host Session API is not ready.' },
      { name: 'internal failure', answer: { ok: false as const, error: {
        code: 'gateway/internal', message: 'Internal failure', details: {},
      } }, message: 'Cannot verify the Host Session API.' },
      { name: 'unexpected success', answer: { ok: true as const }, message: 'The Host Gateway did not reject the Session API probe.' },
      { name: 'timeout', answer: new DOMException('Timed out', 'TimeoutError'), message: 'Cannot verify the Host Session API.' },
    ].map(({ name, answer, message }) => ({ name, run: async () => {
      const gateway = localGateway()
      const dispatch = vi.mocked(gateway.dispatch)
      if (answer instanceof Error) dispatch.mockRejectedValueOnce(answer)
      else dispatch.mockResolvedValueOnce(answer)
      const log = logger()
      const runtime = new HostPluginRuntime(config(), identities(), log, gateway)
      const channel = fakeChannel(`unverified-${name}`, 'client-phone')
      try {
        await runtime.start()
        await runtime.acceptAuthenticatedPeer(channel)
        const request = createRpcRequest('harness.transport.describe', {})
        channel.push(request)
        await vi.waitFor(() => expect(channel.sent().find(row => row.type === 'rpc.error'
          && (row.payload as RpcErrorPayload).requestId === request.id)).toBeDefined())
        const response = channel.sent().find(row => row.type === 'rpc.error'
          && (row.payload as RpcErrorPayload).requestId === request.id)!
        expect(response.payload).toMatchObject({ code: 'CONNECTION_FAILED', message, retryable: true })
        expect(log.warn).not.toHaveBeenCalledWith(expect.stringContaining('Install @deepseek-ai/dsh-api-remotes'))
        const recovered = createRpcRequest('harness.transport.describe', {})
        channel.push(recovered)
        await vi.waitFor(() => expect(channel.sent().find(row => row.type === 'rpc.response'
          && (row.payload as RpcResponsePayload).requestId === recovered.id)).toBeDefined())
        const restored = channel.sent().find(row => row.type === 'rpc.response'
          && (row.payload as RpcResponsePayload).requestId === recovered.id)!
        const capabilities = ((restored.payload as RpcResponsePayload).result as { capabilities: string[] }).capabilities
        expect(capabilities.some(value => value === 'harness.remote.v1' || value === 'harness.remote.v3')).toBe(true)
      } finally { await runtime.close() }
    } })))
  })

  it('advertises ApiProxy alongside compatible Session V3 versions', async () => {
    const rows = ['0.1.5-rc.1', '0.2.0-rc.1'] as const
    await runScenarios(
      rows.map((row, index) => {
        const version = row
        return {
          name: scenarioName('advertises ApiProxy alongside Session V3 on %s', row, index),
          run: async () => {
            const runtime = new HostPluginRuntime(
              config(),
              identities(),
              logger(),
              localGateway(),
            )
            await runtime.start()
            ;(runtime as unknown as { harnessVersion: string }).harnessVersion = version

            expect(runtime.diagnostics()).toMatchObject({
              capabilities: expect.arrayContaining([
                'harness.remote.v3',
                'harness.remote.transfer.v1',
              ]),
            })
            await runtime.close()
          },
        }
      }),
    )
  })

  it('advertises remote.session.events.v1 only when DSH >= 0.2.0 and $events opens live', async () => {
    await runScenarios([
      {
        name: 'live DSH 0.2.2 host',
        version: '0.2.2-rc.1',
        open: async () => (async function* () {
          yield { type: 'ready', clientId: 'c1', host: { home: '/tmp' } }
        })(),
        expected: true,
      },
      {
        name: 'missing dsh-api-remotes ($events service unavailable)',
        version: '0.2.2-rc.1',
        open: async () => { throw Object.assign(new Error('unavailable'), { code: 'gateway/service-unavailable' }) },
        expected: false,
      },
      {
        name: 'older 0.1.5 host',
        version: '0.1.5-rc.1',
        open: async () => (async function* () {
          yield { type: 'ready', clientId: 'c1', host: { home: '/tmp' } }
        })(),
        expected: false,
      },
    ].map(({ name, version, open, expected }) => ({
      name,
      run: async () => {
        const gateway = localGateway()
        gateway.open = vi.fn(open) as unknown as LocalTypertGateway['open']
        const runtime = new HostPluginRuntime(config(), identities(), logger(), gateway)
        const internal = runtime as unknown as {
          readHarnessVersion(): Promise<string>
          createServerConnection(): unknown
        }
        vi.spyOn(internal, 'readHarnessVersion').mockResolvedValue(version)
        vi.spyOn(internal, 'createServerConnection').mockReturnValue({ start: vi.fn(), stop: vi.fn(async () => undefined), isOnline: () => true, lastError: () => undefined })
        const channel = fakeChannel('events-cap-' + name, 'client-phone')
        try {
          await runtime.start()
          ;(runtime as unknown as { harnessVersion: string }).harnessVersion = version
          await runtime.acceptAuthenticatedPeer(channel)
          const request = createRpcRequest('harness.transport.describe', {})
          channel.push(request)
          let response: RemoteMessage | undefined
          await vi.waitFor(() => {
            response = channel.sent().find(row => row.type === 'rpc.response'
              && (row.payload as RpcResponsePayload).requestId === request.id)
            expect(response).toBeDefined()
          })
          const capabilities = ((response!.payload as RpcResponsePayload).result as { capabilities: string[] }).capabilities
          expect(capabilities.includes('remote.session.events.v1')).toBe(expected)
        } finally {
          await runtime.close()
        }
      },
    })))
  })

  it('allows identical stream ids on different Client connections without crossing frames', async () => {
    const streamSignals: AbortSignal[] = []
    const gateway = localGateway()
    gateway.open = async (_endpoint, payload, signal) => (async function* () {
      streamSignals.push(signal)
      yield { marker: (payload as { args: { sessionId: string } }).args.sessionId }
      await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
    })()
    const runtime = new HostPluginRuntime(
      config(),
      identities(),
      logger(),
      gateway,
    )
    await runtime.start()

    const phone = fakeChannel('connection-phone', 'client-phone')
    const desktop = fakeChannel('connection-desktop', 'client-desktop')
    await runtime.acceptAuthenticatedPeer(phone)
    await runtime.acceptAuthenticatedPeer(desktop)

    phone.push(streamRequest('phone-open'))
    desktop.push(streamRequest('desktop-open'))

    await vi.waitFor(() => {
      expect(streamSignals).toHaveLength(2)
      expect(phone.sent()).toContainEqual(expect.objectContaining({ type: 'rpc.response' }))
      expect(desktop.sent()).toContainEqual(expect.objectContaining({ type: 'rpc.response' }))
      expect(streamFrameRpcIds(phone.sent())).toEqual(['phone-open'])
      expect(streamFrameRpcIds(desktop.sent())).toEqual(['desktop-open'])
    })
    expect(runtime.diagnostics()).toMatchObject({
      online: true,
      activeConnections: 2,
    })
    expect(runtime.connections.peerDeviceIds()).toEqual(['client-phone', 'client-desktop'])
    expect(runtime.hostStatus().connectedClients).toEqual([
      { deviceId: 'client-phone', name: 'Phone', platform: 'android', mode: 'LAN' },
      { deviceId: 'client-desktop', name: 'Laptop', platform: 'darwin', mode: 'P2P' },
    ])
    expect(phone.sent()).not.toContainEqual(expect.objectContaining({ type: 'rpc.error' }))
    expect(desktop.sent()).not.toContainEqual(expect.objectContaining({ type: 'rpc.error' }))

    await runtime.close()
    expect(streamSignals.every(signal => signal.aborted)).toBe(true)
  })

  it('isolates HTTP preview handles and keeps previews working after another Client disconnects or reconnects', async () => {
    const server = createServer((request, response) => {
      response.writeHead(200)
      response.write(request.url!)
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const port = (server.address() as { port: number }).port
    const settings = config()
    settings.loopback.ports = [port]
    const runtime = new HostPluginRuntime(settings, identities(), logger())
    try {
      await runtime.start()
      const phone = fakeChannel('connection-phone', 'client-phone')
      const desktop = fakeChannel('connection-desktop', 'client-desktop')
      await runtime.acceptAuthenticatedPeer(phone)
      await runtime.acceptAuthenticatedPeer(desktop)
      const id = randomUUID()
      const open = { op: 'http.open', id, port, path: '/phone', method: 'GET', headers: [] }
      await peerRpc(phone, open)
      await expect(peerRpc(desktop, { op: 'http.read', id })).rejects.toMatchObject({ code: 'LOOPBACK_CLOSED' })
      // Identical ids must be usable independently on different connections.
      await peerRpc(desktop, { ...open, path: '/desktop' })
      expect(await runtime.connections.closeConnection('connection-desktop')).toBe(true)
      const phoneRead = await peerRpc<LoopbackRead>(phone, { op: 'http.read', id })
      expect(Buffer.from(phoneRead.data, 'base64').toString()).toBe('/phone')

      const reconnected = fakeChannel('connection-desktop-2', 'client-desktop')
      await runtime.acceptAuthenticatedPeer(reconnected)
      await expect(peerRpc(reconnected, { op: 'http.read', id })).rejects.toMatchObject({ code: 'LOOPBACK_CLOSED' })
      await peerRpc(reconnected, { ...open, path: '/reconnected' })
      const reconnectRead = await peerRpc<LoopbackRead>(reconnected, { op: 'http.read', id })
      expect(Buffer.from(reconnectRead.data, 'base64').toString()).toBe('/reconnected')
      expect(await peerRpc(phone, { op: 'describe' })).toEqual({ ports: [port] })
    } finally {
      await runtime.close()
      server.closeAllConnections()
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  })

  it('isolates WebSocket previews across browser tabs and devices and closes sockets on Host shutdown', async () => {
    const server = createServer()
    const upstream = new WebSocketServer({ server })
    upstream.on('connection', socket => socket.on('message', (data, binary) => socket.send(data, { binary })))
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const port = (server.address() as { port: number }).port
    const settings = config()
    settings.loopback.ports = [port]
    const runtime = new HostPluginRuntime(settings, identities(), logger())
    try {
      await runtime.start()
      const phone = fakeChannel('connection-phone', 'client-phone')
      const desktop = fakeChannel('connection-desktop', 'client-desktop')
      await runtime.acceptAuthenticatedPeer(phone)
      await runtime.acceptAuthenticatedPeer(desktop)
      const id = randomUUID()
      const open = { op: 'ws.open', id, port, path: '/', headers: [], protocols: [] }
      await peerRpc(phone, open)
      await peerRpc(desktop, open)
      const replacement = fakeChannel('connection-desktop-2', 'client-desktop')
      await runtime.acceptAuthenticatedPeer(replacement)
      await peerRpc(replacement, open)
      await vi.waitFor(() => expect(upstream.clients.size).toBe(3))
      expect(await runtime.connections.closeConnection('connection-desktop')).toBe(true)
      await vi.waitFor(() => expect(upstream.clients.size).toBe(2))
      await peerRpc(phone, { op: 'ws.send', id, data: Buffer.from('phone still connected').toString('base64'), binary: false })
      const echo = await peerRpc<LoopbackWsRead>(phone, { op: 'ws.read', id })
      expect(echo.closed).toBe(false)
      expect(echo.messages.map(message => Buffer.from(message.data, 'base64').toString())).toEqual(['phone still connected'])
      await peerRpc(replacement, { op: 'ws.send', id, data: Buffer.from('tab').toString('base64'), binary: false })
      const tabEcho = await peerRpc<LoopbackWsRead>(replacement, { op: 'ws.read', id })
      expect(tabEcho.messages.map(message => Buffer.from(message.data, 'base64').toString())).toEqual(['tab'])
      await runtime.close()
      await vi.waitFor(() => expect(upstream.clients.size).toBe(0))
    } finally {
      await runtime.close()
      for (const socket of upstream.clients) socket.terminate()
      upstream.close()
      server.closeAllConnections()
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  })

  it('applies changed preview ports to current and reconnected Clients', async () => {
    const settings = config()
    settings.loopback.ports = [5173]
    const runtime = new HostPluginRuntime(settings, identities(), logger())
    try {
      await runtime.start()
      const phone = fakeChannel('connection-phone', 'client-phone')
      const desktop = fakeChannel('connection-desktop', 'client-desktop')
      await runtime.acceptAuthenticatedPeer(phone)
      await runtime.acceptAuthenticatedPeer(desktop)
      runtime.setLoopbackPorts([8080])
      for (const client of [phone, desktop]) {
        expect(await peerRpc(client, { op: 'describe' })).toEqual({ ports: [8080] })
        await expect(peerRpc(client, { op: 'http.open', id: randomUUID(), port: 5173, path: '/', method: 'GET', headers: [] }))
          .rejects.toMatchObject({ code: 'LOOPBACK_PORT_DENIED' })
      }
      const replacement = fakeChannel('connection-desktop-2', 'client-desktop')
      await runtime.acceptAuthenticatedPeer(replacement)
      expect(await peerRpc(replacement, { op: 'describe' })).toEqual({ ports: [8080] })
      runtime.setLoopbackPorts([])
      expect(runtime.diagnostics().capabilities).not.toContain('loopback.http-ws.v1')
      expect(await peerRpc(phone, { op: 'describe' })).toEqual({ ports: [] })
      expect(await peerRpc(replacement, { op: 'describe' })).toEqual({ ports: [] })
    } finally {
      await runtime.close()
    }
  })

  it('revokes preview ports for every connected Client while retaining allowed sockets', async () => {
    const servers = [createServer(), createServer()]
    const upstreams = servers.map(server => new WebSocketServer({ server }))
    const runtime = new HostPluginRuntime(config(), identities(), logger())
    try {
      const ports = await Promise.all(servers.map(async server => {
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
        return (server.address() as { port: number }).port
      }))
      runtime.setLoopbackPorts(ports)
      await runtime.start()
      const phone = fakeChannel('connection-phone', 'client-phone')
      const desktop = fakeChannel('connection-desktop', 'client-desktop')
      await runtime.acceptAuthenticatedPeer(phone)
      await runtime.acceptAuthenticatedPeer(desktop)
      const call = async (channel: typeof phone, params: unknown): Promise<unknown> => {
        const request = createRpcRequest('loopback.call', params)
        channel.push(request)
        let response: RemoteMessage | undefined
        await vi.waitFor(() => {
          response = channel.sent().find(message => (message.type === 'rpc.response' || message.type === 'rpc.error')
            && (message.payload as RpcResponsePayload | RpcErrorPayload).requestId === request.id)
          expect(response).toBeDefined()
        })
        if (response!.type === 'rpc.error') throw response!.payload
        return (response!.payload as RpcResponsePayload).result
      }
      const open = { op: 'ws.open', path: '/', headers: [], protocols: [] }
      const revokedIds = [randomUUID(), randomUUID()]; const keptId = randomUUID()
      await call(phone, { ...open, id: revokedIds[0], port: ports[0] })
      await call(desktop, { ...open, id: revokedIds[1], port: ports[0] })
      await call(desktop, { ...open, id: keptId, port: ports[1] })
      expect(upstreams[0]!.clients.size).toBe(2)
      runtime.setLoopbackPorts([ports[1]!])
      await vi.waitFor(() => expect(upstreams[0]!.clients.size).toBe(0))
      expect(upstreams[1]!.clients.size).toBe(1)
      for (const [index, channel] of [phone, desktop].entries()) {
        await expect(call(channel, { op: 'ws.send', id: revokedIds[index], data: '', binary: false }))
          .rejects.toMatchObject({ code: 'LOOPBACK_CLOSED' })
        await expect(call(channel, { ...open, id: randomUUID(), port: ports[0] }))
          .rejects.toMatchObject({ code: 'LOOPBACK_PORT_DENIED' })
      }
      await expect(call(desktop, { op: 'ws.send', id: keptId, data: '', binary: false })).resolves.toEqual({ sent: true })
    } finally {
      await runtime.close()
      for (const upstream of upstreams) { for (const socket of upstream.clients) socket.terminate(); upstream.close() }
      await Promise.all(servers.map(server => new Promise<void>(resolve => server.close(() => resolve()))))
    }
  })

  it('resolves runtime.start() after codexStartupGraceMs without unhandled rejection while fast startup still advertises codex.appserver.v1', async () => {
    await runScenarios(['slow-resolves-after-grace', 'slow-rejects-after-grace', 'fast-startup'].map(mode => ({
      name: mode,
      run: async () => {
        const settings = { ...config(), codex: { enabled: true, binary: '/test/codex' } }
        const log = logger()
        const runtime = new HostPluginRuntime(
          settings,
          identities(),
          log,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          50,
        )
        let ready = false
        let releaseAppStart!: () => void
        const appStartGate = new Promise<void>(resolve => { releaseAppStart = resolve })
        const app: CodexAppServerLike = {
          start: vi.fn(async () => {
            if (mode === 'slow-resolves-after-grace') await appStartGate
            ready = true
          }),
          isReady: () => ready,
          call: vi.fn(async method => {
            if (method === 'account/read') return { requiresOpenaiAuth: true, account: { type: 'chatgpt' } }
            throw new Error(`Unexpected Codex call: ${method}`)
          }),
          respond: vi.fn(async () => undefined),
          respondError: vi.fn(async () => undefined),
          onInbound: () => () => undefined,
          onUnavailable: () => () => undefined,
          close: vi.fn(async () => { ready = false }),
        }
        const codexDomain = new CodexRemoteDomain(settings.codex, log, () => app)
        ;(runtime as unknown as { codex: CodexRemoteDomain }).codex = codexDomain
        let rejectCodexStart!: (error: Error) => void
        if (mode === 'slow-rejects-after-grace') {
          vi.spyOn(codexDomain, 'start').mockImplementation(
            () => new Promise<void>((_resolve, reject) => { rejectCodexStart = reject }),
          )
        }

        const unhandled: unknown[] = []
        const onUnhandled = (reason: unknown) => { unhandled.push(reason) }
        process.on('unhandledRejection', onUnhandled)
        const channel = fakeChannel(`grace-${mode}`, 'client-phone')
        const describe = async () => {
          const request = createRpcRequest('harness.transport.describe', {})
          channel.push(request)
          for (let i = 0; i < 10; i += 1) {
            const response = channel.sent().find(message => message.type === 'rpc.response'
              && (message.payload as RpcResponsePayload).requestId === request.id)
            if (response !== undefined) {
              return (response.payload as RpcResponsePayload).result as {
                capabilities: string[]
                workspaceTypes: unknown[]
              }
            }
            await Promise.resolve()
          }
          throw new Error('harness.transport.describe response not received')
        }

        vi.useFakeTimers()
        try {
          let startSettled = false
          const startPromise = runtime.start().then(() => { startSettled = true })
          if (mode === 'fast-startup') {
            await vi.advanceTimersByTimeAsync(0)
            await startPromise
            expect(startSettled).toBe(true)
            expect(log.info).not.toHaveBeenCalledWith('Codex initialization continuing in background after startup grace')
            await runtime.acceptAuthenticatedPeer(channel)
            const initial = await describe()
            expect(initial.capabilities).toContain('codex.appserver.v1')
            expect(initial.capabilities).toContain('codex.appserver.transfer.v1')
          } else {
            await vi.advanceTimersByTimeAsync(49)
            expect(startSettled).toBe(false)
            await vi.advanceTimersByTimeAsync(1)
            await startPromise
            expect(startSettled).toBe(true)
            expect(log.info).toHaveBeenCalledWith('Codex initialization continuing in background after startup grace')

            await runtime.acceptAuthenticatedPeer(channel)
            const beforeReady = await describe()
            expect(beforeReady.capabilities).not.toContain('codex.appserver.v1')

            if (mode === 'slow-resolves-after-grace') {
              releaseAppStart()
              await vi.advanceTimersByTimeAsync(0)
              const afterReady = await describe()
              expect(afterReady.capabilities).toContain('codex.appserver.v1')
              expect(afterReady.capabilities).toContain('codex.appserver.transfer.v1')
            } else {
              rejectCodexStart(new CodexAppServerError('CODEX_START_FAILED', 'background start failed'))
              await vi.advanceTimersByTimeAsync(0)
              expect(unhandled).toEqual([])
            }
          }
        } finally {
          releaseAppStart()
          await runtime.close()
          vi.useRealTimers()
          process.off('unhandledRejection', onUnhandled)
        }
      },
    })))
  })

  it('triggers codex.tryRecoverOnDemand on reconnectHost only after verifying serverConnection is configured', async () => {
    const runtime = new HostPluginRuntime({ ...config(), codex: { enabled: true, binary: '/test/codex' } }, identities(), logger())
    const recoverSpy = vi.spyOn((runtime as unknown as { codex: CodexRemoteDomain }).codex, 'tryRecoverOnDemand')
    const reconnect = vi.fn()
    try {
      expect(() => runtime.reconnectHost()).toThrow('Configure serverUrl before reconnecting.')
      expect(recoverSpy).not.toHaveBeenCalled()

      ;(runtime as unknown as { serverConnection: { reconnect: () => void; stop: () => Promise<void> } }).serverConnection = {
        reconnect,
        stop: async () => undefined,
      }
      runtime.reconnectHost()
      expect(recoverSpy).toHaveBeenCalledTimes(1)
      expect(reconnect).toHaveBeenCalledTimes(1)
    } finally {
      await runtime.close()
    }
  })

  it('defers ACP background startup until after serverConnection.start() and respects startup grace timer ordering', async () => {
    await runScenarios([
      {
        name: 'serverConnection.start runs before deferred acp.start and immediate close cancels pending acp.start',
        run: async () => {
          const dir = await mkdtemp(join(tmpdir(), 'dsh-remote-acp-defer-'))
          try {
            const settings = {
              ...config(),
              serverUrl: 'https://example.invalid',
              acp: {
                enabled: true,
                backends: [{ id: 'cursor', enabled: true, command: 'agent', args: ['acp'] }],
              },
            }
            const store = Object.assign(identities(), { directory: dir }) as IdentityStore
            const events: string[] = []
            const runtime = new HostPluginRuntime(
              settings,
              store,
              logger(),
              localGateway(),
              undefined,
              undefined,
              undefined,
              undefined,
              undefined,
              undefined,
              50,
            )
            const internal = runtime as unknown as {
              acp: { start(): Promise<void> }
              readHarnessVersion(): Promise<string>
              createServerConnection(): unknown
            }
            const acpStart = vi.spyOn(internal.acp, 'start').mockImplementation(async () => {
              events.push('acp.start')
            })
            vi.spyOn(internal, 'readHarnessVersion').mockResolvedValue('0.2.0-rc.1')
            vi.spyOn(internal, 'createServerConnection').mockReturnValue({
              start: () => { events.push('serverConnection.start') },
              stop: async () => undefined,
              isOnline: () => true,
              lastError: () => undefined,
            })

            try {
              await runtime.start()
              expect(events).toEqual(['serverConnection.start'])
              expect(acpStart).not.toHaveBeenCalled()
              await new Promise<void>(resolve => setImmediate(resolve))
              expect(events).toEqual(['serverConnection.start', 'acp.start'])
            } finally {
              await runtime.close()
            }

            const cancelEvents: string[] = []
            const closingRuntime = new HostPluginRuntime(settings, store, logger(), localGateway())
            const closingInternal = closingRuntime as unknown as {
              acp: { start(): Promise<void> }
              readHarnessVersion(): Promise<string>
              createServerConnection(): unknown
            }
            const cancelledAcpStart = vi.spyOn(closingInternal.acp, 'start').mockImplementation(async () => {
              cancelEvents.push('acp.start')
            })
            vi.spyOn(closingInternal, 'readHarnessVersion').mockResolvedValue('0.2.0-rc.1')
            vi.spyOn(closingInternal, 'createServerConnection').mockReturnValue({
              start: () => { cancelEvents.push('serverConnection.start') },
              stop: async () => undefined,
              isOnline: () => true,
              lastError: () => undefined,
            })
            await closingRuntime.start()
            await closingRuntime.close()
            await new Promise<void>(resolve => setImmediate(resolve))
            expect(cancelEvents).toEqual(['serverConnection.start'])
            expect(cancelledAcpStart).not.toHaveBeenCalled()
          } finally {
            await rm(dir, { recursive: true, force: true })
          }
        },
      },
      {
        name: 'waitForStartupGrace registers grace timer before invoking synchronous-throwing codex.start',
        run: async () => {
          const settings = { ...config(), codex: { enabled: true, binary: '/test/codex' } }
          const runtime = new HostPluginRuntime(
            settings,
            identities(),
            logger(),
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            50,
          )
          const internal = runtime as unknown as { codex: CodexRemoteDomain }
          const syncError = new CodexAppServerError('CODEX_START_FAILED', 'sync boom')
          vi.spyOn(internal.codex, 'start').mockImplementation(() => {
            throw syncError
          })
          const unhandled: unknown[] = []
          const onUnhandled = (reason: unknown) => { unhandled.push(reason) }
          process.on('unhandledRejection', onUnhandled)
          try {
            await expect(runtime.start()).rejects.toThrow('sync boom')
            await new Promise<void>(resolve => setImmediate(resolve))
            expect(unhandled).toEqual([])
          } finally {
            await runtime.close()
            process.off('unhandledRejection', onUnhandled)
          }
        },
      },
      {
        name: 'starts serverConnection before waitForStartupGrace even when codex.start exceeds grace',
        run: async () => {
          const dir = await mkdtemp(join(tmpdir(), 'dsh-remote-grace-order-'))
          try {
            const settings = {
              ...config(),
              serverUrl: 'https://example.invalid',
              codex: { enabled: true, binary: '/test/codex' },
              acp: {
                enabled: true,
                backends: [{ id: 'cursor', enabled: true, command: 'agent', args: ['acp'] }],
              },
            }
            const store = Object.assign(identities(), { directory: dir }) as IdentityStore
            const events: string[] = []
            const runtime = new HostPluginRuntime(
              settings,
              store,
              logger(),
              localGateway(),
              undefined,
              undefined,
              undefined,
              undefined,
              undefined,
              undefined,
              50,
            )
            let releaseCodex!: () => void
            const codexPending = new Promise<void>(resolve => { releaseCodex = resolve })
            const internal = runtime as unknown as {
              codex: { start(): Promise<void> }
              acp: { start(): Promise<void> }
              readHarnessVersion(): Promise<string>
              createServerConnection(): unknown
            }
            vi.spyOn(internal, 'readHarnessVersion').mockResolvedValue('0.2.0-rc.1')
            let resolveServerStart!: () => void
            const serverStarted = new Promise<void>(resolve => { resolveServerStart = resolve })
            vi.spyOn(internal, 'createServerConnection').mockReturnValue({
              start: () => {
                events.push('serverConnection.start')
                resolveServerStart()
              },
              stop: async () => undefined,
              isOnline: () => true,
              lastError: () => undefined,
            })
            let resolveCodexStart!: () => void
            const codexStarted = new Promise<void>(resolve => { resolveCodexStart = resolve })
            vi.spyOn(internal.codex, 'start').mockImplementation(() => {
              events.push('codex.start')
              resolveCodexStart()
              return codexPending
            })
            vi.spyOn(internal.acp, 'start').mockImplementation(async () => {
              events.push('acp.start')
            })

            vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
            try {
              let startSettled = false
              const startPromise = runtime.start().then(() => { startSettled = true })
              await serverStarted
              expect(events).toEqual(['serverConnection.start'])
              expect(startSettled).toBe(false)

              await codexStarted
              expect(events).toEqual(['serverConnection.start', 'codex.start'])
              expect(startSettled).toBe(false)

              await vi.advanceTimersByTimeAsync(49)
              expect(startSettled).toBe(false)

              await vi.advanceTimersByTimeAsync(1)
              await startPromise
              expect(startSettled).toBe(true)
              expect(events).toEqual(['serverConnection.start', 'codex.start'])

              await new Promise<void>(resolve => setImmediate(resolve))
              expect(events).toEqual(['serverConnection.start', 'codex.start', 'acp.start'])
            } finally {
              vi.useRealTimers()
              releaseCodex()
              await runtime.close()
            }
          } finally {
            await rm(dir, { recursive: true, force: true })
          }
        },
      },
      {
        name: 'stops start() before serverConnection, codex, and acp when closed while reading harness version',
        run: async () => {
          const dir = await mkdtemp(join(tmpdir(), 'dsh-remote-close-midstart-'))
          try {
            const settings = {
              ...config(),
              serverUrl: 'https://example.invalid',
              codex: { enabled: true, binary: '/test/codex' },
              acp: {
                enabled: true,
                backends: [{ id: 'cursor', enabled: true, command: 'agent', args: ['acp'] }],
              },
            }
            const store = Object.assign(identities(), { directory: dir }) as IdentityStore
            const runtime = new HostPluginRuntime(settings, store, logger(), localGateway())
            let releaseVersion!: (version: string) => void
            const versionPending = new Promise<string>(resolve => { releaseVersion = resolve })
            const serverStart = vi.fn()
            const internal = runtime as unknown as {
              codex: { start(): Promise<void> }
              acp: { start(): Promise<void> }
              readHarnessVersion(): Promise<string>
              createServerConnection(): unknown
            }
            vi.spyOn(internal, 'readHarnessVersion').mockReturnValue(versionPending)
            const createConn = vi.spyOn(internal, 'createServerConnection').mockReturnValue({
              start: serverStart,
              stop: async () => undefined,
              isOnline: () => false,
              lastError: () => undefined,
            })
            const codexStart = vi.spyOn(internal.codex, 'start').mockResolvedValue()
            const acpStart = vi.spyOn(internal.acp, 'start').mockResolvedValue()

            try {
              const startPromise = runtime.start()
              await vi.waitFor(() => expect(internal.readHarnessVersion).toHaveBeenCalledTimes(1))
              await runtime.close()
              releaseVersion('0.2.0-rc.1')
              await startPromise
              await new Promise<void>(resolve => setImmediate(resolve))

              expect(createConn).not.toHaveBeenCalled()
              expect(serverStart).not.toHaveBeenCalled()
              expect(codexStart).not.toHaveBeenCalled()
              expect(acpStart).not.toHaveBeenCalled()
            } finally {
              await runtime.close()
            }
          } finally {
            await rm(dir, { recursive: true, force: true })
          }
        },
      },
    ])
  })

  it('persists negative binary probe cache across HostPluginRuntime restarts and bypasses it on reconnectHost', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-remote-probe-cache-'))
    const missingCodex = '/nonexistent/dsh-missing-codex-818/codex'
    const missingPi = '/nonexistent/dsh-missing-pi-818/pi-acp'
    const settings: ResolvedConfig = {
      ...config(),
      codex: { enabled: true, binary: missingCodex },
      acp: {
        enabled: true,
        backends: [{ id: 'pi', enabled: true, command: missingPi, args: [] }],
      },
    }
    const makeStore = () => Object.assign(identities(), { directory: dir }) as IdentityStore
    try {
      const log1 = logger()
      const runtime1 = new HostPluginRuntime(settings, makeStore(), log1)
      try {
        await runtime1.start()
        await new Promise<void>(resolve => setImmediate(resolve))
        await vi.waitFor(() => {
          expect(runtime1.codexStatus()).toMatchObject({ state: 'unavailable', error: 'CODEX_BINARY_UNAVAILABLE' })
          expect(runtime1.acpStatus()).toMatchObject({ state: 'unavailable', error: 'PI_BINARY_UNAVAILABLE' })
          expect(runtime1.acpDiagnostics().pi).toMatchObject({ state: 'unavailable', errorCode: 'PI_BINARY_UNAVAILABLE' })
        })
      } finally {
        await runtime1.close()
      }

      const persistedRaw = await readFile(join(dir, 'backend-probe-cache.json'), 'utf8')
      expect(persistedRaw).not.toContain('dsh-missing-codex-818')
      expect(persistedRaw).not.toContain('dsh-missing-pi-818')
      expect(persistedRaw).not.toContain(process.env.PATH ?? '__unused__')
      const persisted = JSON.parse(persistedRaw) as {
        version: number
        entries: Record<string, { fingerprint: string; code: string; cachedAt: number }>
      }
      expect(persisted.version).toBe(1)
      expect(persisted.entries.codex?.code).toBe('CODEX_BINARY_UNAVAILABLE')
      expect(persisted.entries.pi?.code).toBe('PI_BINARY_UNAVAILABLE')

      const log2 = logger()
      const runtime2 = new HostPluginRuntime(settings, makeStore(), log2)
      const internal2 = runtime2 as unknown as {
        codex: CodexRemoteDomain
        acp: { tryRecoverOnDemand(options?: { bypassNegativeCache?: boolean }): void; launchBackendCandidate?: (...args: unknown[]) => unknown }
      }
      const codexLaunchSpy = vi.spyOn(internal2.codex as unknown as { launchAppServer(): Promise<void> }, 'launchAppServer')
      const acpLaunchSpy = vi.spyOn(internal2.acp as unknown as { launchBackendCandidate(): Promise<void> }, 'launchBackendCandidate')
      try {
        await runtime2.start()
        await new Promise<void>(resolve => setImmediate(resolve))
        await vi.waitFor(() => {
          expect(runtime2.codexStatus()).toMatchObject({ state: 'unavailable', error: 'CODEX_BINARY_UNAVAILABLE' })
          expect(runtime2.acpDiagnostics().pi).toMatchObject({ state: 'unavailable', errorCode: 'PI_BINARY_UNAVAILABLE' })
        })
        expect(codexLaunchSpy).not.toHaveBeenCalled()
        expect(acpLaunchSpy).not.toHaveBeenCalled()
        expect(log2.info).not.toHaveBeenCalledWith('Codex initialization continuing in background after startup grace')
        expect(log2.warn).not.toHaveBeenCalled()

        const codexRecoverSpy = vi.spyOn(internal2.codex, 'tryRecoverOnDemand')
        const acpRecoverSpy = vi.spyOn(internal2.acp, 'tryRecoverOnDemand')
        ;(runtime2 as unknown as { serverConnection: { reconnect: () => void; stop: () => Promise<void> } }).serverConnection = {
          reconnect: vi.fn(),
          stop: async () => undefined,
        }
        runtime2.reconnectHost()
        expect(codexRecoverSpy).toHaveBeenCalledWith({ bypassNegativeCache: true })
        expect(acpRecoverSpy).toHaveBeenCalledWith({ bypassNegativeCache: true })
        await vi.waitFor(() => {
          expect(codexLaunchSpy).toHaveBeenCalledTimes(1)
          expect(acpLaunchSpy).toHaveBeenCalledTimes(1)
        })
      } finally {
        await runtime2.close()
      }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('shares HostSessionListCache across concurrent clients, reconnect replacement, workspace authorities, attention invalidation, and session import', async () => {
    const workspaceDir = await mkdtemp(join(tmpdir(), 'dsh-remote-runtime-cache-'))
    await writeFile(join(workspaceDir, 'note.txt'), 'hello')
    let fullScans = 0
    let probeCalls = 0
    let releaseFirstScan!: (value: TypertRpcResult) => void
    const peerDisposals: Array<{ interactions?: string; disposed: boolean }> = []
    const controlStream = createManualStream([
      { type: 'baseline', value: { projections: { s1: { asOfSeq: 1, values: { title: 'Initial', status: 'running' } } } } },
    ])

    const makePeer = (interactions?: 'answer' | 'none'): LocalTypertGateway => {
      const record = { interactions, disposed: false }
      peerDisposals.push(record)
      return {
        invoke: vi.fn(async () => undefined),
        dispatch: vi.fn(async (endpoint: string, payload: unknown, signal?: AbortSignal) => {
          if (endpoint === 'session/list') {
            const args = (payload as { args?: Record<string, unknown> })?.args
            if (args && '__remoteCapabilityProbe' in args) {
              probeCalls += 1
              return { ok: false as const, error: { code: 'gateway/arguments-invalid', message: 'Unknown argument', details: {} } }
            }
            fullScans += 1
            if (fullScans === 1) {
              return await new Promise<TypertRpcResult>((resolve, reject) => {
                if (signal?.aborted) {
                  reject(signal.reason ?? new DOMException('The operation was aborted.', 'AbortError'))
                  return
                }
                const onAbort = () => {
                  signal?.removeEventListener('abort', onAbort)
                  reject(signal?.reason ?? new DOMException('The operation was aborted.', 'AbortError'))
                }
                signal?.addEventListener('abort', onAbort, { once: true })
                releaseFirstScan = value => {
                  signal?.removeEventListener('abort', onAbort)
                  resolve(value)
                }
              })
            }
            return {
              ok: true as const,
              value: {
                items: [{ sessionId: 's1', cwd: workspaceDir, updatedAt: fullScans }],
              },
            }
          }
          if (endpoint === 'workspaceFiles/stat') {
            return { ok: true as const, value: { exists: true } }
          }
          return { ok: true as const }
        }),
        open: vi.fn(async (endpoint: string, _payload?: unknown, signal?: AbortSignal) => {
          if (endpoint === 'session/control') {
            return controlStream.open(signal)
          }
          return (async function* () { return })()
        }),
        failure: vi.fn(() => ({ code: 'internal', message: 'failed', details: {} })),
        supportsCarrier: true,
        dispose: vi.fn(async () => { record.disposed = true }),
      }
    }

    const rootGateway: LocalTypertGateway = {
      ...makePeer(),
      createPeer: vi.fn((options?: { interactions?: 'answer' | 'none' }) => makePeer(options?.interactions)),
    }
    const attached: string[] = []
    const runtime = new HostPluginRuntime(
      config(),
      identities(),
      logger(),
      rootGateway,
      undefined,
      undefined,
      undefined,
      undefined,
      () => ({
        persistence: {
          create: async () => ({
            append: async () => undefined,
            flush: async () => undefined,
            close: async () => undefined,
          }),
        },
        sessions: {
          prepare: id => ({ header: { id, version: 3, createdAt: 1, cwd: workspaceDir, isSeeded: false } }),
        },
        workspaces: {
          get: id => id === 'ws-1'
            ? { path: workspaceDir, sessionIds: [], attachSession: async sid => { attached.push(sid) } }
            : undefined,
        },
      }),
    )

    const sendRpc = async (channel: ReturnType<typeof fakeChannel>, method: string, params: unknown) => {
      const request = createRpcRequest(method as never, params)
      channel.push(request)
      let response: RemoteMessage | undefined
      await vi.waitFor(() => {
        response = channel.sent().find(m => (m.type === 'rpc.response' || m.type === 'rpc.error')
          && (m.payload as RpcResponsePayload | RpcErrorPayload).requestId === request.id)
        expect(response).toBeDefined()
      })
      if (response!.type === 'rpc.error') throw response!.payload
      return (response!.payload as RpcResponsePayload).result
    }

    try {
      ;(runtime as unknown as { harnessVersion: string }).harnessVersion = '0.2.2'
      await runtime.start()

      const phone = fakeChannel('conn-phone', 'client-phone')
      const desktop1 = fakeChannel('conn-desktop-1', 'client-desktop')
      await runtime.acceptAuthenticatedPeer(phone)
      await runtime.acceptAuthenticatedPeer(desktop1)

      // Capability discovery uses __remoteCapabilityProbe and triggers 0 full scans.
      await sendRpc(phone, 'harness.transport.describe', {})
      expect(probeCalls).toBe(1)
      expect(fullScans).toBe(0)

      // Phone and desktop1 request session/list concurrently -> single shared scan.
      const phoneListPromise = sendRpc(phone, 'harness.remote.call', { endpoint: 'session/list', payload: { args: {} } })
      const desktop1Req = createRpcRequest('harness.remote.call', { endpoint: 'session/list', payload: { args: {} } })
      desktop1.push(desktop1Req)
      await vi.waitFor(() => expect(fullScans).toBe(1))

      expect(await runtime.connections.closeConnection('conn-desktop-1')).toBe(true)
      // Reconnect replaces desktop1 (disposing desktop1's peerGateway), while desktop2 joins the still-running Host scan.
      const desktop2 = fakeChannel('conn-desktop-2', 'client-desktop')
      await runtime.acceptAuthenticatedPeer(desktop2)
      const desktop2ListPromise = sendRpc(desktop2, 'harness.remote.call', { endpoint: 'session/list', payload: { args: {} } })

      releaseFirstScan({ ok: true, value: { items: [{ sessionId: 's1', cwd: workspaceDir, updatedAt: 1 }] } })
      await expect(phoneListPromise).resolves.toEqual({ ok: true, value: { items: [{ sessionId: 's1', cwd: workspaceDir, updatedAt: 1 }] } })
      await expect(desktop2ListPromise).resolves.toEqual({ ok: true, value: { items: [{ sessionId: 's1', cwd: workspaceDir, updatedAt: 1 }] } })
      expect(fullScans).toBe(1)

      // Workspace authorities reuse the cached session/list without extra scans.
      const upload = await sendRpc(phone, 'workspace.upload.open', {
        sessionId: 's1',
        uploadId: randomUUID(),
        name: 'upload.txt',
        totalBytes: 4,
      }) as { uploadId: string }
      await sendRpc(phone, 'workspace.upload.abort', { sessionId: 's1', uploadId: upload.uploadId })
      await sendRpc(phone, 'workspace.git.status', { sessionId: 's1' })
      await sendRpc(phone, 'harness.remote.call', {
        endpoint: 'workspaceFiles/stat',
        payload: { args: { workspaceFileScopeId: 's1', path: 'note.txt' } },
      })
      expect(fullScans).toBe(1)

      // High-frequency runtime session/control projections and unchanged status do not invalidate cache.
      await vi.waitFor(() => expect(controlStream.isOpened()).toBe(true))
      controlStream.push({
        type: 'projection',
        sessionId: 's1',
        seq: 2,
        changes: [
          { key: 'turn', val: { id: 't1' } },
          { key: 'tokenUsage', val: { total: 100 } },
        ],
      })
      controlStream.push({ type: 'projection', sessionId: 's1', seq: 3, key: 'status', value: 'running' })
      await new Promise(resolve => setTimeout(resolve, 20))
      await sendRpc(phone, 'harness.remote.call', { endpoint: 'session/list', payload: { args: {} } })
      expect(fullScans).toBe(1)

      // Turn-completion status transition invalidates cache.
      controlStream.push({ type: 'projection', sessionId: 's1', seq: 4, key: 'status', value: 'idle' })
      await vi.waitFor(async () => {
        await sendRpc(phone, 'harness.remote.call', { endpoint: 'session/list', payload: { args: {} } })
        expect(fullScans).toBe(2)
      })

      // Catalog metadata session/control projection update invalidates cache.
      controlStream.push({ type: 'projection', sessionId: 's1', seq: 5, changes: [{ key: 'title', val: 'Updated' }] })
      await vi.waitFor(async () => {
        await sendRpc(phone, 'harness.remote.call', { endpoint: 'session/list', payload: { args: {} } })
        expect(fullScans).toBe(3)
      })

      // SessionTransfer import invalidates cache.
      const gz = await promisify(gzip)(Buffer.from(JSON.stringify({
        formatVersion: 1,
        version: 3,
        createdAt: 1,
        inheritedEventCount: 0,
        events: [{ seq: 0, time: 1, type: 'turn/end', data: {} }],
      })))
      const opened = await sendRpc(phone, 'session.transfer.import.open', {
        workspaceId: 'ws-1',
        batchId: 'batch-1',
        sourceSessionId: 'src-1',
        formatVersion: 1,
      }) as { handle: string }
      await sendRpc(phone, 'session.transfer.import.chunk', {
        handle: opened.handle,
        offset: 0,
        data: gz.toString('base64'),
      })
      await sendRpc(phone, 'session.transfer.import.commit', {
        handle: opened.handle,
        requestId: 'req-1',
        totalBytes: gz.length,
        sha256: createHash('sha256').update(gz).digest('hex'),
      })
      expect(attached).toHaveLength(1)

      await sendRpc(phone, 'harness.remote.call', { endpoint: 'session/list', payload: { args: {} } })
      expect(fullScans).toBe(4)
    } finally {
      controlStream.end()
      await runtime.close()
      await rm(workspaceDir, { recursive: true, force: true })
    }

    const readOnlyPeers = peerDisposals.filter(entry => entry.interactions === 'none')
    expect(readOnlyPeers.length).toBeGreaterThanOrEqual(2)
    expect(readOnlyPeers.every(entry => entry.disposed)).toBe(true)
  })

  it('advertises remote.session.list.archive-filter.v1 only when archivedSessionIds reader returns an array, defaults omitted archivedFilter to all across Relay and LAN for legacy clients, and shares one Host scan', async () => {
    let fullScans = 0
    const rootGateway: LocalTypertGateway = {
      invoke: vi.fn(async () => undefined),
      dispatch: vi.fn(async (endpoint: string, payload: unknown) => {
        if (endpoint === 'session/list' && (payload as { args?: { __remoteCapabilityProbe?: boolean } }).args?.__remoteCapabilityProbe) {
          return { ok: false as const, error: { code: 'gateway/arguments-invalid', message: 'Unknown argument', details: {} } }
        }
        if (endpoint === 'session/list') {
          fullScans += 1
          return {
            ok: true as const,
            value: {
              items: [
                {
                  sessionId: 'active-1',
                  updatedAt: 2,
                  projections: { values: { title: 'Active', summary: 'Active summary' } },
                },
                {
                  sessionId: 'arch-1',
                  updatedAt: 1,
                  projections: { values: { title: 'Archived', summary: 'Heavy archived summary' } },
                },
              ],
            },
          }
        }
        return { ok: true as const, value: {} }
      }),
      open: vi.fn(async () => (async function* () { return })()),
      failure: vi.fn(() => ({ code: 'internal', message: 'failed', details: {} })),
      supportsCarrier: true,
    }

    const sendRpc = async (channel: ReturnType<typeof fakeChannel>, method: string, params: unknown) => {
      const request = createRpcRequest(method as never, params)
      channel.push(request)
      let response: RemoteMessage | undefined
      await vi.waitFor(() => {
        response = channel.sent().find(m => (m.type === 'rpc.response' || m.type === 'rpc.error')
          && (m.payload as RpcResponsePayload | RpcErrorPayload).requestId === request.id)
        expect(response).toBeDefined()
      })
      if (response!.type === 'rpc.error') throw response!.payload
      return (response!.payload as RpcResponsePayload).result
    }

    const withoutReader = new HostPluginRuntime(config(), identities(), logger(), rootGateway)
    const withReader = new HostPluginRuntime(
      config(),
      identities(),
      logger(),
      rootGateway,
      undefined,
      undefined,
      undefined,
      undefined,
      () => ({ workspaces: { get: () => undefined } }),
      undefined,
      undefined,
      undefined,
      undefined,
      () => ['arch-1'],
    )

    try {
      await withoutReader.start()
      const c1 = fakeChannel('conn-no-reader', 'client-phone')
      await withoutReader.acceptAuthenticatedPeer(c1)
      const desc1 = await sendRpc(c1, 'harness.transport.describe', {}) as { capabilities: string[] }
      expect(desc1.capabilities).not.toContain('remote.session.list.archive-filter.v1')
      expect(desc1.capabilities).not.toContain('remote.session.list.scope.v1')

      await withReader.start()
      const relayPhone = fakeChannel('conn-relay', 'client-phone', 'Relay')
      const lanDesktop = fakeChannel('conn-lan', 'client-desktop', 'LAN')
      await withReader.acceptAuthenticatedPeer(relayPhone)
      await withReader.acceptAuthenticatedPeer(lanDesktop)

      const desc2 = await sendRpc(relayPhone, 'harness.transport.describe', {}) as { capabilities: string[] }
      expect(desc2.capabilities).toContain('remote.session.list.archive-filter.v1')
      expect(desc2.capabilities).toContain('remote.session.list.scope.v1')
      expect(desc2.capabilities).toContain('remote.session.list.pagination.v1')
      expect(desc1.capabilities).not.toContain('remote.session.list.pagination.v1')

      const [relayLegacyRes, relayExplicitActiveRes, lanLegacyRes, lanExplicitActiveRes, archivedRes] = await Promise.all([
        sendRpc(relayPhone, 'harness.remote.call', { endpoint: 'session/list', payload: { args: {} } }),
        sendRpc(relayPhone, 'harness.remote.call', { endpoint: 'session/list', payload: { args: {} }, archivedFilter: 'active' }),
        sendRpc(lanDesktop, 'harness.remote.call', { endpoint: 'session/list', payload: { args: {} } }),
        sendRpc(lanDesktop, 'harness.remote.call', { endpoint: 'session/list', payload: { args: {} }, archivedFilter: 'active' }),
        sendRpc(lanDesktop, 'harness.remote.call', { endpoint: 'session/list', payload: { args: {} }, archivedFilter: 'archived' }),
      ])
      expect(relayLegacyRes).toEqual({
        ok: true,
        value: {
          items: [
            {
              sessionId: 'active-1',
              title: 'Active',
              updatedAt: 2,
              projections: { values: { title: 'Active', summary: 'Active summary' } },
            },
            {
              sessionId: 'arch-1',
              title: 'Archived',
              updatedAt: 1,
              projections: { values: { title: 'Archived' } },
            },
          ],
        },
      })
      expect(relayExplicitActiveRes).toEqual({
        ok: true,
        value: {
          items: [
            {
              sessionId: 'active-1',
              title: 'Active',
              updatedAt: 2,
              projections: { values: { title: 'Active', summary: 'Active summary' } },
            },
          ],
        },
      })
      expect(lanLegacyRes).toEqual(relayLegacyRes)
      expect(lanExplicitActiveRes).toEqual(relayExplicitActiveRes)
      expect(archivedRes).toEqual({
        ok: true,
        value: {
          items: [
            {
              sessionId: 'arch-1',
              title: 'Archived',
              updatedAt: 1,
              projections: { values: { title: 'Archived' } },
            },
          ],
        },
      })
      const page = { endpoint: 'session/list', payload: { args: {} }, sessionListScope: { limit: 1 } }
      const first = await sendRpc(relayPhone, 'harness.remote.call', page) as { value: { nextCursor: string } }
      expect(first).toMatchObject({ ok: true, value: { items: [{ sessionId: 'active-1' }], truncated: true, nextCursor: expect.any(String) } })
      await expect(sendRpc(relayPhone, 'harness.remote.call', {
        ...page, payload: { args: { _request: { cursor: first.value.nextCursor } } },
      })).resolves.toMatchObject({ ok: true, value: { items: [{ sessionId: 'arch-1' }], truncated: false } })
      const list = { endpoint: 'session/list', payload: { args: {} }, archivedFilter: 'active' }
      await expect(sendRpc(relayPhone, 'harness.remote.call', { ...list, sessionListScope: {} }))
        .resolves.toMatchObject({ ok: true, value: { items: [{ sessionId: 'active-1' }], truncated: false } })
      await expect(sendRpc(lanDesktop, 'harness.remote.call', { ...list, sessionListScope: { workspaceId: 'missing' } }))
        .resolves.toEqual({ ok: true, value: { items: [], truncated: false } })
      expect(fullScans).toBe(1)
    } finally {
      await withoutReader.close()
      await withReader.close()
    }
  })
})

async function peerRpc<T = unknown>(channel: ReturnType<typeof fakeChannel>, params: unknown): Promise<T> {
  const request = createRpcRequest('loopback.call', params)
  channel.push(request)
  let response: RemoteMessage | undefined
  await vi.waitFor(() => {
    response = channel.sent().find(message => (message.type === 'rpc.response' || message.type === 'rpc.error')
      && (message.payload as RpcResponsePayload | RpcErrorPayload).requestId === request.id)
    expect(response).toBeDefined()
  })
  if (response!.type === 'rpc.error') {
    const error = response!.payload as RpcErrorPayload
    throw Object.assign(new Error(error.message), { code: error.code })
  }
  return (response!.payload as RpcResponsePayload).result as T
}

function streamRequest(rpcId: string): RemoteMessage {
  return createRpcRequest('harness.remote.stream.open', {
    streamId: 'same-client-stream-id',
    endpoint: 'session/follow',
    payload: { args: { sessionId: rpcId } },
  })
}

function streamFrameRpcIds(messages: RemoteMessage[]): unknown[] {
  return messages
    .filter(message => message.type === 'event'
      && (message.payload as { event?: string }).event === 'harness.remote.frame')
    .map(message => (
      message.payload as { data: { value: { marker: unknown } } }
    ).data.value.marker)
}

function identities(): IdentityStore {
  const identity: HostIdentity = {
    schemaVersion: 1,
    deviceId: 'host-1',
    name: 'Host',
    publicKey: 'host-public-key',
    privateKey: 'host-private-key',
    fingerprint: 'HOST',
  }
  const peers = new Map([
    ['client-phone', { deviceId: 'client-phone', name: 'Phone', platform: 'android' }],
    ['client-desktop', { deviceId: 'client-desktop', name: 'Laptop', platform: 'darwin' }],
  ])
  return {
    loadOrCreate: vi.fn(async () => identity),
    isTrusted: vi.fn(() => true),
    listTrustedPeers: vi.fn(() => [...peers.values()]),
    trustedPeer: vi.fn((deviceId: string) => peers.get(deviceId)),
  } as unknown as IdentityStore
}

function localGateway(): LocalTypertGateway {
  return {
    invoke: vi.fn(async () => undefined),
    dispatch: vi.fn(async (endpoint: string) => endpoint === 'session/list'
      ? { ok: false as const, error: { code: 'gateway/arguments-invalid', message: 'Unknown argument', details: {} } }
      : { ok: true as const }),
    open: vi.fn(async () => (async function* () { return })()),
    failure: vi.fn(() => ({ code: 'internal', message: 'failed', details: {} })),
    supportsCarrier: true,
  }
}

function fakeChannel(
  connectionId: string,
  peerDeviceId: string,
  mode: AuthenticatedPeerChannel['mode'] = peerDeviceId === 'client-desktop' ? 'P2P' : 'LAN',
): AuthenticatedPeerChannel & { push(message: RemoteMessage): void; sent(): RemoteMessage[] } {
  let handler: (message: RemoteMessage) => void = () => undefined
  const sentMessages: RemoteMessage[] = []
  const send = vi.fn(async (message: RemoteMessage) => { sentMessages.push(message) })
  return {
    security: { protocol: 'Noise_IK_25519_ChaChaPoly_SHA256', connectionId, membershipId: 'membership-1' },
    peerDeviceId,
    peerIdentityKey: `key-${peerDeviceId}`,
    mode,
    send,
    close: vi.fn(async () => undefined),
    onMessage: vi.fn(next => { handler = next; return () => { handler = () => undefined } }),
    push: message => handler(message),
    sent: () => [...sentMessages],
  }
}

function config(): ResolvedConfig {
  return {
    modelShare: { enabled: true },
    terminal: { enabled: false },
    httpServerAllowlist: [],
    remoteRpcAllowlist: [],
    sidebar: { entry: 'standard' },
    loopback: { ports: [] },
    enabled: true,
    role: 'host',
    serverUrl: undefined,
    deviceName: 'Host',
    forceRelay: true,
    rotatePinnedPeerKey: false,
    logLevel: 'error',
    reconnect: { enabled: false, initialDelayMs: 100, maxDelayMs: 1_000, jitter: 0 },
    codex: { enabled: false, binary: 'codex' },
    cursor: { enabled: false, binary: 'agent' },
  }
}

function logger(): SafeLogger {
  return { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } as unknown as SafeLogger
}
