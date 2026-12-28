import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ClientModeRuntime, remoteHostFeatures, type HostConnectionHandle } from '../src/client-runtime.js'
import type { ResolvedConfig } from '../src/config.js'
import { IdentityStore } from '../src/identity-store.js'
import type { SafeLogger } from '../src/logging.js'
import type { ClientServerApi } from '../src/server-api.js'
import type { TypertGatewayRequest, TypertRpcResult } from '../src/typert-gateway-contract.js'
import { CodexVirtualHarness, codexProjectWorkspaceId } from '../src/codex/virtual-harness.js'
import { AcpVirtualHarness } from '../src/acp/virtual-harness.js'

const directories: string[] = []
const runtimes: ClientModeRuntime[] = []

afterEach(async () => {
  for (const runtime of runtimes.splice(0)) await runtime.close()
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true })
})

function config(enabled: boolean): ResolvedConfig {
  return {
    modelShare: { enabled: true },
    terminal: { enabled: false },
    httpServerAllowlist: [],
    remoteRpcAllowlist: [],
    sidebar: { entry: 'standard' },
    loopback: { ports: [] },
    enabled: true,
    role: 'both',
    serverUrl: 'https://dsh.r2049.cn',
    deviceName: 'Local Harness',
    forceRelay: false,
    rotatePinnedPeerKey: false,
    logLevel: 'error',
    reconnect: { enabled: true, initialDelayMs: 100, maxDelayMs: 1_000, jitter: 0 },
    codex: { enabled: false, binary: 'codex' },
    cursor: { enabled: false, binary: 'agent' },
    sessionAggregation: { enabled },
  }
}

function logger(): SafeLogger {
  return { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } as unknown as SafeLogger
}

async function setup(enabled: boolean) {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-federated-runtime-'))
  directories.push(directory)
  const remoteList = {
    items: [{ sessionId: 's-remote', updatedAt: 200, running: false, blank: false, agentAvailable: true }],
  }
  const localList = {
    items: [{ sessionId: 's-local', updatedAt: 150, running: false, blank: false, agentAvailable: true }],
  }
  const rpc = vi.fn(async (method: string, request?: { endpoint?: string }): Promise<unknown> => {
    if (method === 'harness.remote.call' && request?.endpoint === 'workspace/create') {
      return { ok: true, value: { created: false, workspace: { workspaceId: 'ws-remote', path: '/srv/project', title: 'Project', sessionIds: [], createdAt: '', updatedAt: '' } } }
    }
    if (method === 'harness.remote.call' && request?.endpoint === 'session/list') {
      return { ok: true, value: remoteList }
    }
    if (method === 'harness.remote.call' && request?.endpoint === 'session/create') {
      return { ok: true, value: { sessionId: 'session-new' } }
    }
    throw new Error(`unexpected Remote RPC ${method} ${request?.endpoint ?? ''}`)
  })
  const remote = {
    target: { deviceId: 'host-b', name: 'Office PC', platform: 'linux', publicKey: 'pk', fingerprint: 'FP', trustedAt: 1 },
    client: {
      rpc,
      close: vi.fn(async () => undefined),
      getStats: () => ({ connected: true, mode: 'Relay' }),
      onClose: () => () => undefined,
      onEvent: () => () => undefined,
    },
    transport: {} as never,
    features: { ...remoteHostFeatures(), remoteGateway: true },
  }
  const localInvoke = vi.fn(async (request: TypertGatewayRequest) =>
    request.namespace === 'session' && request.method === 'list' ? localList : 'local')
  const open = vi.fn(async () => (async function* () {})())
  const gateway = {
    invoke: localInvoke,
    stream: vi.fn(async () => (async function* () {})()),
    dispatchRpc: vi.fn(async (..._args: unknown[]): Promise<TypertRpcResult> => ({ ok: true })),
    openWireStream: open,
    wireStream: { open, failure: () => ({ code: 'internal', message: 'failed', details: {} }) },
  }
  const runtime = new ClientModeRuntime(
    config(enabled),
    new IdentityStore({ directory }),
    { bindIdentity: vi.fn() } as unknown as ClientServerApi,
    gateway as never,
    logger(),
    undefined,
    async () => undefined,
  )
  runtimes.push(runtime)
  await runtime.start()
  const connection = (runtime as unknown as { connection: { connect: (...args: unknown[]) => Promise<unknown> } }).connection
  const connect = vi.spyOn(connection, 'connect').mockResolvedValue(remote)
  return { runtime, gateway, rpc, connect, localInvoke, localList, remote }
}

describe('federated native Sessions in ClientModeRuntime', () => {
  it('adds a remote Host to the local view without selecting it as the Gateway target', async () => {
    const { runtime, gateway, connect, localInvoke, rpc } = await setup(true)
    const opened = await runtime.openRemoteWorkspace('host-b', '/srv/project')
    expect(opened.mode).toBe('local')
    expect(opened.workspaceSelection).toBeUndefined()
    expect(opened.federatedHosts).toEqual([{ deviceId: 'host-b', name: 'Office PC' }])
    expect(connect).toHaveBeenCalledWith('host-b', expect.any(AbortSignal), { background: true })
    expect(runtime.status().mode).toBe('local')
    expect(localInvoke).not.toHaveBeenCalled()

    const listed = await gateway.invoke({ namespace: 'session', method: 'list', args: {}, signal: new AbortController().signal })
    expect(listed).toEqual({
      items: [
        expect.objectContaining({ sessionId: 'remote~host-b~s-remote', updatedAt: 200 }),
        expect.objectContaining({ sessionId: 's-local', updatedAt: 150 }),
      ],
    })

    const created = await gateway.dispatchRpc('session/create', {
      args: { request: { workspaceId: 'remote~host-b~ws-remote' } },
    }, new AbortController().signal, {})
    expect(created).toEqual({ ok: true, value: { sessionId: 'remote~host-b~session-new' } })
    expect(rpc).toHaveBeenCalledWith('harness.remote.call', {
      endpoint: 'session/create',
      payload: { args: { request: { workspaceId: 'ws-remote' } } },
    }, expect.any(AbortSignal))

    expect(runtime.clearFederatedHosts().federatedHosts).toEqual([])
    await expect(gateway.invoke({ namespace: 'session', method: 'list', args: {}, signal: new AbortController().signal }))
      .resolves.toEqual({ items: [expect.objectContaining({ sessionId: 's-local' })] })
  })

  it('keeps the original whole-window mode when session aggregation is disabled', async () => {
    const { runtime, gateway, rpc } = await setup(false)
    const opened = await runtime.openRemoteWorkspace('host-b', '/srv/project')
    expect(opened.mode).toBe('remote')
    expect(opened.target).toEqual({ deviceId: 'host-b', name: 'Office PC' })
    expect(opened.federatedHosts).toEqual([])
    expect(rpc).toHaveBeenCalledWith('harness.remote.call', expect.objectContaining({ endpoint: 'workspace/create' }), expect.any(AbortSignal))
    // The selected authority still answers the official Gateway with the remote Host.
    await expect(gateway.invoke({ namespace: 'session', method: 'list', args: {}, signal: new AbortController().signal }))
      .resolves.toEqual({ items: [expect.objectContaining({ sessionId: 's-remote' })] })
  })

  it('opens an existing DSH Workspace by id in aggregation mode without recreating its directory', async () => {
    const { runtime, rpc } = await setup(true)
    const opened = await runtime.openRemoteWorkspace('host-b', '/stale/client/path', undefined, 'ws-remote')
    expect(opened.mode).toBe('local')
    expect(opened.federatedHosts).toEqual([{ deviceId: 'host-b', name: 'Office PC' }])
    expect(vi.mocked(rpc).mock.calls.some(([method, request]) =>
      method === 'harness.remote.call' && (request as { endpoint?: string } | undefined)?.endpoint === 'workspace/create')).toBe(false)
  })

  it('registers a checked Codex Workspace as a leased virtual source and removes it independently', async () => {
    const { runtime, remote } = await setup(true)
    remote.features.codex = true
    const probe = (runtime as unknown as { featureProbePromises: Map<object, Promise<unknown>> }).featureProbePromises
    probe.set(remote.client, Promise.resolve(remote.features))
    const fake = {
      selectWorkspace: vi.fn(async (workspaceId: string) => ({ workspaceId, title: 'Short Drama' })),
      invoke: vi.fn(async () => ({ items: [] })),
      dispatch: vi.fn(async () => ({ ok: true as const, value: undefined })),
      open: vi.fn(async () => (async function* () {})()),
      close: vi.fn(async () => undefined),
    }
    const factory = vi.spyOn(CodexVirtualHarness, 'remote').mockReturnValue(fake as never)
    try {
      await runtime.addFederatedWorkspace('host-b', 'codex', 'codex-ws')
      expect(factory).toHaveBeenCalledOnce()
      expect(fake.selectWorkspace).toHaveBeenCalledWith('codex-ws', expect.any(AbortSignal))
      expect(runtime.status().mode).toBe('local')
      expect(runtime.status().federatedWorkspaces).toEqual([
        { targetDeviceId: 'host-b', backend: 'codex', workspaceId: 'codex-ws' },
      ])
      const federatedHosts = runtime.status().federatedHosts as Array<{ deviceId: string }> | undefined
      expect(federatedHosts?.some(host => host.deviceId.includes('#virtual#codex#codex-ws'))).toBe(true)
      runtime.removeFederatedWorkspace('host-b', 'codex', 'codex-ws')
      expect(runtime.status().federatedWorkspaces).toEqual([])
      expect(runtime.status().federatedHosts).toEqual([])
      await Promise.resolve()
      expect(fake.close).toHaveBeenCalledOnce()

      await runtime.applyFederatedSelection('host-b', ['ws-remote'], [
        { backend: 'codex', workspaceId: 'codex-ws' },
      ], new AbortController().signal)
      expect(runtime.status().federatedDshWorkspaces).toEqual({ 'host-b': ['ws-remote'] })
      expect(runtime.status().federatedWorkspaces).toEqual([
        { targetDeviceId: 'host-b', backend: 'codex', workspaceId: 'codex-ws' },
      ])
      expect(fake.selectWorkspace).toHaveBeenCalledTimes(2)
      await runtime.applyFederatedSelection('host-b', [], [], new AbortController().signal)
      expect(runtime.status().federatedWorkspaces).toEqual([])
      expect(runtime.status().federatedHosts).toEqual([])
      await Promise.resolve()
      expect(fake.close).toHaveBeenCalledTimes(2)
    } finally {
      factory.mockRestore()
    }
  })

  it('discards a virtual source that finishes after the federation was cleared', async () => {
    const { runtime, remote } = await setup(true)
    remote.features.codex = true
    const probe = (runtime as unknown as { featureProbePromises: Map<object, Promise<unknown>> }).featureProbePromises
    probe.set(remote.client, Promise.resolve(remote.features))
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const fake = {
      selectWorkspace: vi.fn(async (workspaceId: string) => {
        await gate
        return { workspaceId, title: 'Late' }
      }),
      invoke: vi.fn(async () => ({ items: [] })),
      dispatch: vi.fn(async () => ({ ok: true as const, value: undefined })),
      open: vi.fn(async () => (async function* () {})()),
      close: vi.fn(async () => undefined),
    }
    const factory = vi.spyOn(CodexVirtualHarness, 'remote').mockReturnValue(fake as never)
    try {
      const adding = runtime.addFederatedWorkspace('host-b', 'codex', 'late-ws')
      await vi.waitFor(() => expect(fake.selectWorkspace).toHaveBeenCalledOnce())
      runtime.clearFederatedHosts()
      release()
      await expect(adding).rejects.toMatchObject({ code: 'CANCELLED' })
      expect(runtime.status().federatedWorkspaces).toEqual([])
      expect(runtime.status().federatedHosts).toEqual([])
      expect(fake.close).toHaveBeenCalledOnce()
    } finally {
      factory.mockRestore()
    }
  })

  it('does not resurrect a Host when a pending selection finishes after clear', async () => {
    const { runtime, remote } = await setup(true)
    remote.features.codex = true
    const probe = (runtime as unknown as { featureProbePromises: Map<object, Promise<unknown>> }).featureProbePromises
    probe.set(remote.client, Promise.resolve(remote.features))
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const fake = {
      selectWorkspace: vi.fn(async (workspaceId: string) => {
        await gate
        return { workspaceId, title: 'Late' }
      }),
      invoke: vi.fn(async () => ({ items: [] })),
      dispatch: vi.fn(async () => ({ ok: true as const, value: undefined })),
      open: vi.fn(async () => (async function* () {})()),
      close: vi.fn(async () => undefined),
    }
    const factory = vi.spyOn(CodexVirtualHarness, 'remote').mockReturnValue(fake as never)
    try {
      const applying = runtime.applyFederatedSelection('host-b', [], [
        { backend: 'codex', workspaceId: 'late-ws' },
      ], new AbortController().signal)
      await vi.waitFor(() => expect(fake.selectWorkspace).toHaveBeenCalledOnce())
      runtime.clearFederatedHosts()
      release()
      await expect(applying).rejects.toMatchObject({ code: 'CANCELLED' })
      expect(runtime.status().federatedHosts).toEqual([])
      expect(runtime.status().federatedWorkspaces).toEqual([])
      expect(fake.close).toHaveBeenCalledOnce()
    } finally {
      factory.mockRestore()
    }
  })

  it('keeps the previous DSH selection and virtual sources when the next selection fails', async () => {
    const { runtime, remote } = await setup(true)
    remote.features.codex = true
    const probe = (runtime as unknown as { featureProbePromises: Map<object, Promise<unknown>> }).featureProbePromises
    probe.set(remote.client, Promise.resolve(remote.features))
    const fakes: Array<{
      selectWorkspace: ReturnType<typeof vi.fn>
      invoke: ReturnType<typeof vi.fn>
      dispatch: ReturnType<typeof vi.fn>
      open: ReturnType<typeof vi.fn>
      close: ReturnType<typeof vi.fn>
    }> = []
    const factory = vi.spyOn(CodexVirtualHarness, 'remote').mockImplementation(() => {
      const fake = {
        selectWorkspace: vi.fn(async (workspaceId: string) => {
          if (workspaceId === 'bad-ws') throw new Error('Host offline')
          return { workspaceId, title: 'Workspace' }
        }),
        invoke: vi.fn(async () => ({ items: [] })),
        dispatch: vi.fn(async () => ({ ok: true as const, value: undefined })),
        open: vi.fn(async () => (async function* () {})()),
        close: vi.fn(async () => undefined),
      }
      fakes.push(fake)
      return fake as never
    })
    try {
      await runtime.applyFederatedSelection('host-b', ['ws-remote'], [
        { backend: 'codex', workspaceId: 'good-ws' },
      ], new AbortController().signal)
      await expect(runtime.applyFederatedSelection('host-b', ['ws-other'], [
        { backend: 'codex', workspaceId: 'good-ws' },
        { backend: 'codex', workspaceId: 'bad-ws' },
      ], new AbortController().signal)).rejects.toThrow('Host offline')
      expect(runtime.status().federatedDshWorkspaces).toEqual({ 'host-b': ['ws-remote'] })
      expect(runtime.status().federatedWorkspaces).toEqual([
        { targetDeviceId: 'host-b', backend: 'codex', workspaceId: 'good-ws' },
      ])
      expect(fakes).toHaveLength(2)
      expect(fakes[0]!.close).not.toHaveBeenCalled()
      expect(fakes[1]!.close).toHaveBeenCalledOnce()
      await runtime.applyFederatedSelection('host-b', [], [], new AbortController().signal)
    } finally {
      factory.mockRestore()
    }
  })

  it('serializes concurrent adds for the same virtual source', async () => {
    const { runtime, remote } = await setup(true)
    remote.features.codex = true
    const probe = (runtime as unknown as { featureProbePromises: Map<object, Promise<unknown>> }).featureProbePromises
    probe.set(remote.client, Promise.resolve(remote.features))
    let factoryCalls = 0
    const fake = {
      selectWorkspace: vi.fn(async (workspaceId: string) => ({ workspaceId, title: 'Workspace' })),
      invoke: vi.fn(async () => ({ items: [] })),
      dispatch: vi.fn(async () => ({ ok: true as const, value: undefined })),
      open: vi.fn(async () => (async function* () {})()),
      close: vi.fn(async () => undefined),
    }
    const factory = vi.spyOn(CodexVirtualHarness, 'remote').mockImplementation(() => {
      factoryCalls += 1
      return fake as never
    })
    try {
      await Promise.all([
        runtime.addFederatedWorkspace('host-b', 'codex', 'shared-ws'),
        runtime.addFederatedWorkspace('host-b', 'codex', 'shared-ws'),
      ])
      expect(factoryCalls).toBe(1)
      expect(fake.selectWorkspace).toHaveBeenCalledOnce()
      expect(runtime.status().federatedWorkspaces).toEqual([
        { targetDeviceId: 'host-b', backend: 'codex', workspaceId: 'shared-ws' },
      ])
      await runtime.applyFederatedSelection('host-b', [], [], new AbortController().signal)
    } finally {
      factory.mockRestore()
    }
  })

  it('drops a virtual source when the underlying remote transport closes', async () => {
    const { runtime, remote } = await setup(true)
    remote.features.codex = true
    const probe = (runtime as unknown as { featureProbePromises: Map<object, Promise<unknown>> }).featureProbePromises
    probe.set(remote.client, Promise.resolve(remote.features))
    const fake = {
      selectWorkspace: vi.fn(async (workspaceId: string) => ({ workspaceId, title: 'Workspace' })),
      invoke: vi.fn(async () => ({ items: [] })),
      dispatch: vi.fn(async () => ({ ok: true as const, value: undefined })),
      open: vi.fn(async () => (async function* () {})()),
      close: vi.fn(async () => undefined),
    }
    const factory = vi.spyOn(CodexVirtualHarness, 'remote').mockReturnValue(fake as never)
    try {
      await runtime.addFederatedWorkspace('host-b', 'codex', 'codex-ws')
      ;(runtime as unknown as { handleRemoteClose: (remote: unknown, error?: Error) => void })
        .handleRemoteClose(remote, new Error('transport lost'))
      expect(runtime.status().federatedWorkspaces).toEqual([])
      expect(runtime.status().federatedHosts).toEqual([])
      await vi.waitFor(() => expect(fake.close).toHaveBeenCalledOnce())
    } finally {
      factory.mockRestore()
    }
  })

  it('keeps native DSH Workspaces when unchecking the last virtual source closes the pooled transport', async () => {
    const { runtime, remote } = await setup(true)
    remote.features.codex = true
    const probe = (runtime as unknown as { featureProbePromises: Map<object, Promise<unknown>> }).featureProbePromises
    probe.set(remote.client, Promise.resolve(remote.features))
    let closeListener: ((error?: Error) => void) | undefined
    const client = remote.client as unknown as {
      onClose: (listener: (error?: Error) => void) => () => void
      close: () => Promise<void>
    }
    const originalClose = client.close
    client.onClose = listener => {
      closeListener = listener
      return () => { if (closeListener === listener) closeListener = undefined }
    }
    client.close = vi.fn(async () => {
      await originalClose()
      const listener = closeListener
      closeListener = undefined
      listener?.()
    })
    const fake = {
      selectWorkspace: vi.fn(async (workspaceId: string) => ({ workspaceId, title: 'Workspace' })),
      invoke: vi.fn(async () => ({ items: [] })),
      dispatch: vi.fn(async () => ({ ok: true as const, value: undefined })),
      open: vi.fn(async () => (async function* () {})()),
      close: vi.fn(async () => undefined),
    }
    const factory = vi.spyOn(CodexVirtualHarness, 'remote').mockReturnValue(fake as never)
    try {
      await runtime.applyFederatedSelection('host-b', ['ws-remote'], [
        { backend: 'codex', workspaceId: 'codex-ws' },
      ], new AbortController().signal)
      await runtime.applyFederatedSelection('host-b', ['ws-remote'], [], new AbortController().signal)
      await vi.waitFor(() => expect(client.close).toHaveBeenCalled())
      expect(runtime.status().federatedWorkspaces).toEqual([])
      expect(runtime.status().federatedDshWorkspaces).toEqual({ 'host-b': ['ws-remote'] })
      expect(runtime.status().federatedHosts).toEqual([{ deviceId: 'host-b', name: 'Office PC' }])
    } finally {
      factory.mockRestore()
    }
  })

  it('keeps the native DSH federation across an idle disconnect and reconnects on demand', async () => {
    const { runtime, remote, gateway, connect } = await setup(true)
    await runtime.applyFederatedSelection('host-b', ['ws-remote'], [], new AbortController().signal)
    const callsBeforeReconnect = connect.mock.calls.length
    ;(runtime as unknown as { handlePoolRemoteClose: (remote: unknown, error?: Error) => void })
      .handlePoolRemoteClose(remote, new Error('pool idle timeout'))
    expect(runtime.status().federatedDshWorkspaces).toEqual({ 'host-b': ['ws-remote'] })
    expect(runtime.status().federatedHosts).toEqual([{ deviceId: 'host-b', name: 'Office PC' }])
    await gateway.invoke({
      namespace: 'session', method: 'list', args: {}, signal: new AbortController().signal,
    })
    expect(connect.mock.calls.length).toBeGreaterThan(callsBeforeReconnect)
  })

  it('invalidates only the Host whose transport closed, not another pending selection', async () => {
    const { runtime, remote, connect } = await setup(true)
    remote.features.codex = true
    const remoteC = {
      ...remote,
      target: { ...remote.target, deviceId: 'host-c', name: 'Office C' },
      client: { ...remote.client },
      features: { ...remote.features, codex: true },
    }
    ;(connect as unknown as { mockImplementation: (implementation: (deviceId: string) => Promise<unknown>) => void })
      .mockImplementation(async (deviceId: string) => deviceId === 'host-c' ? remoteC : remote)
    const probe = (runtime as unknown as { featureProbePromises: Map<object, Promise<unknown>> }).featureProbePromises
    probe.set(remote.client, Promise.resolve(remote.features))
    probe.set(remoteC.client, Promise.resolve(remoteC.features))
    let releaseC!: () => void
    const gateC = new Promise<void>(resolve => { releaseC = resolve })
    const fakeB = {
      selectWorkspace: vi.fn(async (workspaceId: string) => ({ workspaceId, title: 'Workspace B' })),
      invoke: vi.fn(async () => ({ items: [] })),
      dispatch: vi.fn(async () => ({ ok: true as const, value: undefined })),
      open: vi.fn(async () => (async function* () {})()),
      close: vi.fn(async () => undefined),
    }
    const fakeC = {
      selectWorkspace: vi.fn(async (workspaceId: string) => {
        await gateC
        return { workspaceId, title: 'Workspace C' }
      }),
      invoke: vi.fn(async () => ({ items: [] })),
      dispatch: vi.fn(async () => ({ ok: true as const, value: undefined })),
      open: vi.fn(async () => (async function* () {})()),
      close: vi.fn(async () => undefined),
    }
    const factory = vi.spyOn(CodexVirtualHarness, 'remote').mockImplementation((_client, target) =>
      (target.deviceId === 'host-c' ? fakeC : fakeB) as never)
    try {
      await runtime.addFederatedWorkspace('host-b', 'codex', 'ws-b')
      const applyingC = runtime.applyFederatedSelection('host-c', [], [
        { backend: 'codex', workspaceId: 'ws-c' },
      ], new AbortController().signal)
      await vi.waitFor(() => expect(fakeC.selectWorkspace).toHaveBeenCalledOnce())
      ;(runtime as unknown as { handlePoolRemoteClose: (remote: unknown, error?: Error) => void })
        .handlePoolRemoteClose(remote, new Error('transport lost'))
      expect(runtime.status().federatedWorkspaces).toEqual([])
      releaseC()
      await expect(applyingC).resolves.toBeUndefined()
      expect(runtime.status().federatedWorkspaces).toEqual([
        { targetDeviceId: 'host-c', backend: 'codex', workspaceId: 'ws-c' },
      ])
      expect(fakeC.close).not.toHaveBeenCalled()
    } finally {
      releaseC()
      factory.mockRestore()
    }
  })

  it('keeps ACP workspace creation in the aggregated view instead of switching the whole window', async () => {
    const { runtime, remote } = await setup(true)
    remote.features.cursor = true
    const probe = (runtime as unknown as { featureProbePromises: Map<object, Promise<unknown>> }).featureProbePromises
    probe.set(remote.client, Promise.resolve(remote.features))
    const fake = {
      selectOrCreateWorkspace: vi.fn(async (path: string) => ({ workspaceId: 'new-cursor-ws', path, title: 'New' })),
      selectWorkspace: vi.fn(),
      invoke: vi.fn(async () => ({ items: [] })),
      dispatch: vi.fn(async () => ({ ok: true as const, value: undefined })),
      open: vi.fn(async () => (async function* () {})()),
      close: vi.fn(async () => undefined),
    }
    const factory = vi.spyOn(AcpVirtualHarness, 'remote').mockReturnValue(fake as never)
    try {
      const created = await runtime.createCursorWorkspace('host-b', '/srv/new', undefined, 'cursor')
      expect(created.mode).toBe('local')
      expect(factory).toHaveBeenCalledOnce()
      expect(fake.selectOrCreateWorkspace).toHaveBeenCalledWith('/srv/new', undefined, expect.any(AbortSignal))
      expect(created.federatedWorkspaces).toEqual([
        { targetDeviceId: 'host-b', backend: 'cursor', workspaceId: 'new-cursor-ws' },
      ])
      expect(fake.close).not.toHaveBeenCalled()
      await runtime.applyFederatedSelection('host-b', [], [], new AbortController().signal)
    } finally {
      factory.mockRestore()
    }
  })

  it('invalidates a pending virtual-source add when that Workspace is removed', async () => {
    const { runtime, remote } = await setup(true)
    remote.features.codex = true
    const probe = (runtime as unknown as { featureProbePromises: Map<object, Promise<unknown>> }).featureProbePromises
    probe.set(remote.client, Promise.resolve(remote.features))
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const fake = {
      selectWorkspace: vi.fn(async (workspaceId: string) => {
        await gate
        return { workspaceId, title: 'Late' }
      }),
      invoke: vi.fn(async () => ({ items: [] })),
      dispatch: vi.fn(async () => ({ ok: true as const, value: undefined })),
      open: vi.fn(async () => (async function* () {})()),
      close: vi.fn(async () => undefined),
    }
    const factory = vi.spyOn(CodexVirtualHarness, 'remote').mockReturnValue(fake as never)
    try {
      const adding = runtime.addFederatedWorkspace('host-b', 'codex', 'race-ws')
      await vi.waitFor(() => expect(fake.selectWorkspace).toHaveBeenCalledOnce())
      runtime.removeFederatedWorkspace('host-b', 'codex', 'race-ws')
      release()
      await expect(adding).rejects.toMatchObject({ code: 'CANCELLED' })
      expect(runtime.status().federatedWorkspaces).toEqual([])
      await vi.waitFor(() => expect(fake.close).toHaveBeenCalledOnce())
    } finally {
      release()
      factory.mockRestore()
    }
  })

  it('adapts federated virtual carrier requests before the virtual Harness sees them', async () => {
    const { runtime, gateway, remote } = await setup(true)
    remote.features.codex = true
    const probe = (runtime as unknown as { featureProbePromises: Map<object, Promise<unknown>> }).featureProbePromises
    probe.set(remote.client, Promise.resolve(remote.features))
    const fake = {
      selectWorkspace: vi.fn(async (workspaceId: string) => ({ workspaceId, title: 'Workspace' })),
      invoke: vi.fn(async () => ({ items: [] })),
      dispatch: vi.fn(async () => ({ ok: true as const, value: { absolutePath: '/srv/project/src' } })),
      open: vi.fn(async () => (async function* () {})()),
      close: vi.fn(async () => undefined),
    }
    const factory = vi.spyOn(CodexVirtualHarness, 'remote').mockReturnValue(fake as never)
    try {
      const virtualKey = 'host-b#virtual#codex#codex-ws'
      await runtime.addFederatedWorkspace('host-b', 'codex', 'codex-ws')
      const scopedSession = `remote~${encodeURIComponent(virtualKey)}~codex:s1`
      const result = await gateway.dispatchRpc('workspaceFiles/stat', {
        args: { workspaceFileScopeId: scopedSession, location: { path: 'src' } },
      }, new AbortController().signal)
      expect(fake.dispatch).toHaveBeenCalledWith('workspaceFiles/stat', {
        args: { workspaceFileScopeId: 'codex:s1', path: 'src' },
      }, expect.any(AbortSignal))
      expect(result).toEqual({ ok: true, value: { absolutePath: '/srv/project/src' } })
      await runtime.applyFederatedSelection('host-b', [], [], new AbortController().signal)
    } finally {
      factory.mockRestore()
    }
  })

  it('uploads local @file mentions before forwarding a federated DSH prompt', async () => {
    const { runtime, gateway, rpc } = await setup(true)
    const directory = await mkdtemp(join(tmpdir(), 'dsh-federated-mention-'))
    directories.push(directory)
    const file = join(directory, 'report.txt')
    await writeFile(file, 'hello')
    await runtime.applyFederatedSelection('host-b', ['ws-remote'], [], new AbortController().signal)
    const calls: Array<{ endpoint?: string; payload?: { args?: Record<string, unknown> } }> = []
    vi.mocked(rpc).mockImplementation(async (method: string, request?: { endpoint?: string }) => {
      if (method !== 'harness.remote.call') throw new Error(`unexpected Remote RPC ${method}`)
      const call = request as { endpoint?: string; payload?: { args?: Record<string, unknown> } }
      calls.push(call)
      if (call.endpoint === 'fileReferences/list') return { ok: true, value: [] }
      if (call.endpoint === 'fileUploads/upload') return { ok: true, value: { receiptId: 'receipt-1' } }
      if (call.endpoint === 'session/prompt') return { ok: true, value: { accepted: true } }
      throw new Error(`unexpected Remote endpoint ${call.endpoint ?? ''}`)
    })
    const result = await gateway.invoke({
      namespace: 'session', method: 'prompt',
      args: { request: {
        sessionId: 'remote~host-b~s-remote',
        content: [{ type: 'text', text: `@"${file}" summarize` }],
      } },
      signal: new AbortController().signal,
    })
    expect(result).toEqual({ accepted: true })
    const reference = calls.find(call => call.endpoint === 'fileReferences/list')
    expect(reference?.payload?.args).toEqual(expect.objectContaining({ agentId: 's-remote' }))
    const upload = calls.find(call => call.endpoint === 'fileUploads/upload')
    expect(upload?.payload?.args).toEqual(expect.objectContaining({
      agentId: 's-remote',
      request: expect.objectContaining({ name: 'report.txt' }),
    }))
    const prompt = calls.find(call => call.endpoint === 'session/prompt')
    expect(prompt?.payload?.args).toEqual({
      request: {
        sessionId: 's-remote',
        content: [{ type: 'file', receiptId: 'receipt-1' }, { type: 'text', text: ' summarize' }],
      },
    })
  })

  it('keeps an existing DSH Workspace filter when creating a new DSH Workspace in aggregation', async () => {
    const { runtime, rpc } = await setup(true)
    await runtime.applyFederatedSelection('host-b', ['ws-remote'], [], new AbortController().signal)
    vi.mocked(rpc).mockImplementation(async (method: string, request?: { endpoint?: string }) => {
      if (method === 'harness.remote.call' && (request as { endpoint?: string }).endpoint === 'workspace/create') {
        return { ok: true, value: { created: true, workspace: {
          workspaceId: 'ws-new', path: '/srv/new', title: 'New', sessionIds: [], createdAt: '', updatedAt: '',
        } } }
      }
      throw new Error(`unexpected Remote RPC ${method} ${request?.endpoint ?? ''}`)
    })
    await runtime.openRemoteWorkspace('host-b', '/srv/new')
    expect(runtime.status().federatedDshWorkspaces).toEqual({ 'host-b': ['ws-remote', 'ws-new'] })
  })

  it('creates a Codex workspace inside the aggregation mutation queue and keeps the window local', async () => {
    const { runtime, remote, rpc } = await setup(true)
    remote.features.codex = true
    const probe = (runtime as unknown as { featureProbePromises: Map<object, Promise<unknown>> }).featureProbePromises
    probe.set(remote.client, Promise.resolve(remote.features))
    const expectedId = codexProjectWorkspaceId('p-new')
    const fake = {
      selectWorkspace: vi.fn(async (workspaceId: string) => ({ workspaceId, title: 'New', path: '/srv/new', sessionIds: [] })),
      invoke: vi.fn(async () => ({ items: [] })),
      dispatch: vi.fn(async () => ({ ok: true as const, value: undefined })),
      open: vi.fn(async () => (async function* () {})()),
      close: vi.fn(async () => undefined),
    }
    const factory = vi.spyOn(CodexVirtualHarness, 'remote').mockReturnValue(fake as never)
    vi.mocked(rpc).mockImplementation(async (method: string, request?: { endpoint?: string }) => {
      if (method === 'codex.app.call'
        && (request as { method?: string } | undefined)?.method === 'project/create') return { project: { id: 'p-new' } }
      throw new Error(`unexpected Remote RPC ${method}`)
    })
    try {
      const created = await runtime.createCodexWorkspace('host-b', '/srv/new')
      expect(created.mode).toBe('local')
      expect(created.connected).toBe(false)
      expect(fake.selectWorkspace).toHaveBeenCalledWith(expectedId, expect.any(AbortSignal))
      expect(runtime.status().federatedWorkspaces).toEqual([
        { targetDeviceId: 'host-b', backend: 'codex', workspaceId: expectedId },
      ])
      await runtime.applyFederatedSelection('host-b', [], [], new AbortController().signal)
    } finally {
      factory.mockRestore()
    }
  })

  it('cancels a pending Codex workspace creation when federation is cleared', async () => {
    const { runtime, remote, rpc } = await setup(true)
    remote.features.codex = true
    const probe = (runtime as unknown as { featureProbePromises: Map<object, Promise<unknown>> }).featureProbePromises
    probe.set(remote.client, Promise.resolve(remote.features))
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const fake = {
      selectWorkspace: vi.fn(async (workspaceId: string) => ({ workspaceId, title: 'New' })),
      invoke: vi.fn(async () => ({ items: [] })),
      dispatch: vi.fn(async () => ({ ok: true as const, value: undefined })),
      open: vi.fn(async () => (async function* () {})()),
      close: vi.fn(async () => undefined),
    }
    const factory = vi.spyOn(CodexVirtualHarness, 'remote').mockReturnValue(fake as never)
    vi.mocked(rpc).mockImplementation(async (method: string, request?: { endpoint?: string }) => {
      if (method === 'codex.app.call'
        && (request as { method?: string } | undefined)?.method === 'project/create') {
        await gate
        return { project: { id: 'p-new' } }
      }
      throw new Error(`unexpected Remote RPC ${method}`)
    })
    try {
      const creating = runtime.createCodexWorkspace('host-b', '/srv/new')
      await vi.waitFor(() => expect(vi.mocked(rpc).mock.calls.some(([method, request]) =>
        method === 'codex.app.call' && (request as { method?: string } | undefined)?.method === 'project/create')).toBe(true))
      runtime.clearFederatedHosts()
      release()
      await expect(creating).rejects.toMatchObject({ code: 'CANCELLED' })
      expect(runtime.status().federatedWorkspaces).toEqual([])
      expect(fake.selectWorkspace).not.toHaveBeenCalled()
    } finally {
      release()
      factory.mockRestore()
    }
  })
})
