import {
  WORKSPACE_WORKTREE_CAPABILITY,
  createRpcError,
  createRpcResponse,
  decodeMessage,
  encodeMessage,
  type WorkspaceWorktreeCreateParams,
  type WorkspaceWorktreeCreateResult,
  type WorkspaceWorktreeInspectParams,
  type WorkspaceWorktreeInspectResult,
  type WorkspaceWorktreeListParams,
  type WorkspaceWorktreeListResult,
  type WorkspaceWorktreeRemoveParams,
  type WorkspaceWorktreeRemoveResult,
} from '@dsh-remote/protocol'
import { BaseTransport } from '@dsh-remote/webrtc'
import { describe, expect, it } from 'vitest'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import {
  RemoteClientCore,
  WorkspaceWorktreeClient,
  probeRemoteHostFeatures,
  remoteHostFeatures,
} from '../src/index.js'

class LoopbackTransport extends BaseTransport {
  sent: Uint8Array[] = []
  onSend?: (data: Uint8Array) => void

  async connect() {}

  async send(data: Uint8Array) {
    this.sent.push(data)
    this.onSend?.(data)
  }

  async close() {}

  getStats() {
    return { mode: 'Relay' as const, connected: true }
  }

  push(data: Uint8Array) {
    this.emit(data)
  }
}

async function createConnectedWorktreeClient(
  responder: (method: string, params: unknown) => unknown,
) {
  const transport = new LoopbackTransport()
  const core = new RemoteClientCore(transport)
  const requests: Array<{ method: string; params: unknown }> = []
  transport.onSend = data => {
    const message = decodeMessage(data)
    if (message.type !== 'rpc.request') return
    const payload = message.payload as { method: string; params: unknown }
    requests.push(payload)
    queueMicrotask(() => {
      transport.push(encodeMessage(createRpcResponse(message.id, responder(payload.method, payload.params))))
    })
  }
  await core.connect()
  return {
    transport,
    core,
    client: new WorkspaceWorktreeClient(core),
    requests,
  }
}

describe('workspace worktree capability detection', () => {
  it('defaults workspaceWorktree to false in remoteHostFeatures()', () => {
    expect(remoteHostFeatures().workspaceWorktree).toBe(false)
    expect(remoteHostFeatures('v0.5.21').workspaceWorktree).toBe(false)
  })

  it('probes workspace.worktree.v1 capability and falls back to false on legacy Hosts', async () => {
    await runScenarios([
      {
        name: 'sets workspaceWorktree=true when workspace.worktree.v1 is advertised',
        run: async () => {
          const transport = new LoopbackTransport()
          const core = new RemoteClientCore(transport)
          await core.connect()

          const probing = probeRemoteHostFeatures(core)
          const request = JSON.parse(new TextDecoder().decode(transport.sent[0]!))
          transport.push(encodeMessage(createRpcResponse(request.id, {
            capabilities: ['harness.remote.v3', WORKSPACE_WORKTREE_CAPABILITY],
          })))

          const features = await probing
          expect(features.workspaceWorktree).toBe(true)
          expect(features.capabilities).toContain(WORKSPACE_WORKTREE_CAPABILITY)
        },
      },
      {
        name: 'sets workspaceWorktree=false when workspace.worktree.v1 is absent',
        run: async () => {
          const transport = new LoopbackTransport()
          const core = new RemoteClientCore(transport)
          await core.connect()

          const probing = probeRemoteHostFeatures(core)
          const request = JSON.parse(new TextDecoder().decode(transport.sent[0]!))
          transport.push(encodeMessage(createRpcResponse(request.id, {
            capabilities: ['harness.remote.v3', 'plugin.route.v1'],
          })))

          const features = await probing
          expect(features.workspaceWorktree).toBe(false)
        },
      },
      {
        name: 'falls back to workspaceWorktree=false on legacy METHOD_NOT_FOUND hosts',
        run: async () => {
          const transport = new LoopbackTransport()
          const core = new RemoteClientCore(transport)
          await core.connect()

          const probing = probeRemoteHostFeatures(core, 'v0.3.17')
          const request = JSON.parse(new TextDecoder().decode(transport.sent[0]!))
          transport.push(encodeMessage(createRpcError(request.id, 'METHOD_NOT_FOUND', 'not found')))

          const features = await probing
          expect(features.workspaceWorktree).toBe(false)
          expect(features.apiProxy).toBe(true)
        },
      },
    ])
  })
})

describe('WorkspaceWorktreeClient', () => {
  it('completes inspect, list, create, and remove RPC round-trips with schema-validated payloads', async () => {
    const inspectParams: WorkspaceWorktreeInspectParams = {
      target: { kind: 'workspace', backend: 'codex', workspaceId: '/repo/main' },
    }
    const inspectResult: WorkspaceWorktreeInspectResult = {
      isGitRepo: true,
      mainRepoPath: '/repo/main',
      workspacePath: '/repo/main',
      isWorktree: false,
      isManagedWorktree: false,
      currentBranch: 'main',
      headShortSha: 'abc1234',
      hasHead: true,
      dirty: false,
      changedFilesCount: 0,
      branches: [
        { name: 'main', current: true, checkedOutInWorktree: true },
        { name: 'wt/feat-auth', current: false, checkedOutInWorktree: false },
      ],
      worktrees: [
        {
          path: '/repo/main',
          branch: 'main',
          headShortSha: 'abc1234',
          isMain: true,
          managed: false,
          isCurrent: true,
        },
      ],
    }

    const listParams: WorkspaceWorktreeListParams = {
      targets: [
        { kind: 'workspace', backend: 'codex', workspaceId: '/repo/main' },
        { kind: 'session', sessionId: 'ses_123' },
      ],
      includeDirty: true,
    }
    const listResult: WorkspaceWorktreeListResult = {
      items: [
        {
          target: { kind: 'workspace', backend: 'codex', workspaceId: '/repo/main' },
          isGitRepo: true,
          isWorktree: false,
          isManagedWorktree: false,
          mainRepoPath: '/repo/main',
          worktreePath: '/repo/main',
          branch: 'main',
          headShortSha: 'abc1234',
          dirty: false,
          changedFilesCount: 0,
        },
        {
          target: { kind: 'session', sessionId: 'ses_123' },
          isGitRepo: true,
          isWorktree: true,
          isManagedWorktree: true,
          mainRepoPath: '/repo/main',
          worktreePath: '/repo/.dsh-worktrees/feat-auth',
          branch: 'wt/feat-auth',
          headShortSha: 'def5678',
          dirty: true,
          changedFilesCount: 2,
        },
      ],
    }

    const createParams: WorkspaceWorktreeCreateParams = {
      target: { kind: 'workspace', backend: 'codex', workspaceId: '/repo/main' },
      branchSpec: { mode: 'create', branch: 'wt/feat-auth', baseBranch: 'main' },
      name: 'feat-auth',
      registerWorkspace: true,
      operationId: 'op_0123456789abcdef',
    }
    const createResult: WorkspaceWorktreeCreateResult = {
      backend: 'codex',
      mainRepoPath: '/repo/main',
      worktreePath: '/repo/.dsh-worktrees/feat-auth',
      worktreeName: 'feat-auth',
      branch: 'wt/feat-auth',
      baseBranch: 'main',
      headShortSha: 'abc1234',
      created: true,
      workspaceId: '/repo/.dsh-worktrees/feat-auth',
    }

    const removeParams: WorkspaceWorktreeRemoveParams = {
      target: { kind: 'workspace', backend: 'codex', workspaceId: '/repo/.dsh-worktrees/feat-auth' },
      unregisterWorkspace: true,
    }
    const removeResult: WorkspaceWorktreeRemoveResult = {
      removed: true,
      worktreePath: '/repo/.dsh-worktrees/feat-auth',
      branch: 'wt/feat-auth',
      workspaceUnregistered: true,
    }

    const responses = new Map<string, unknown>([
      ['workspace.worktree.inspect', inspectResult],
      ['workspace.worktree.list', listResult],
      ['workspace.worktree.create', createResult],
      ['workspace.worktree.remove', removeResult],
    ])

    const { client, requests, core } = await createConnectedWorktreeClient(method => responses.get(method))

    try {
      await expect(client.inspect(inspectParams)).resolves.toEqual(inspectResult)
      await expect(client.list(listParams)).resolves.toEqual(listResult)
      await expect(client.create(createParams)).resolves.toEqual(createResult)
      await expect(client.remove(removeParams)).resolves.toEqual(removeResult)

      expect(requests).toEqual([
        { method: 'workspace.worktree.inspect', params: inspectParams },
        { method: 'workspace.worktree.list', params: listParams },
        { method: 'workspace.worktree.create', params: createParams },
        { method: 'workspace.worktree.remove', params: removeParams },
      ])
    } finally {
      await core.close()
    }
  })

  it('forwards AbortSignal to the underlying RPC transport', async () => {
    const transport = new LoopbackTransport()
    const core = new RemoteClientCore(transport)
    await core.connect()
    const client = new WorkspaceWorktreeClient(core)

    const controller = new AbortController()
    controller.abort(new Error('cancelled'))

    await expect(
      client.inspect({ target: { kind: 'session', sessionId: 'ses_1' } }, controller.signal),
    ).rejects.toMatchObject({ code: 'RPC_ABORTED' })
    expect(transport.sent).toHaveLength(0)

    await core.close()
  })

  it('rejects malformed Host responses with strict Zod boundary validation', async () => {
    await runScenarios([
      {
        name: 'rejects inspect response with unexpected extra field or invalid count',
        run: async () => {
          const { client, core } = await createConnectedWorktreeClient(() => ({
            isGitRepo: true,
            isWorktree: false,
            isManagedWorktree: false,
            hasHead: true,
            dirty: false,
            changedFilesCount: -1,
            branches: [],
            worktrees: [],
            unexpected: true,
          }))
          try {
            await expect(
              client.inspect({ target: { kind: 'session', sessionId: 'ses_1' } }),
            ).rejects.toThrow()
          } finally {
            await core.close()
          }
        },
      },
      {
        name: 'rejects list response with malformed item target',
        run: async () => {
          const { client, core } = await createConnectedWorktreeClient(() => ({
            items: [{ target: { kind: 'unknown' }, isGitRepo: true, isWorktree: false, isManagedWorktree: false }],
          }))
          try {
            await expect(
              client.list({ targets: [{ kind: 'session', sessionId: 'ses_1' }] }),
            ).rejects.toThrow()
          } finally {
            await core.close()
          }
        },
      },
      {
        name: 'rejects create response missing required worktreePath',
        run: async () => {
          const { client, core } = await createConnectedWorktreeClient(() => ({
            backend: 'codex',
            mainRepoPath: '/repo/main',
            worktreeName: 'feat-auth',
            branch: 'wt/feat-auth',
            created: true,
          }))
          try {
            await expect(
              client.create({
                target: { kind: 'workspace', backend: 'codex', workspaceId: '/repo/main' },
                branchSpec: { mode: 'auto' },
              }),
            ).rejects.toThrow()
          } finally {
            await core.close()
          }
        },
      },
      {
        name: 'rejects remove response with unexpected fields under strict schema',
        run: async () => {
          const { client, core } = await createConnectedWorktreeClient(() => ({
            removed: true,
            worktreePath: '/repo/.dsh-worktrees/feat-auth',
            workspaceUnregistered: false,
            extraField: 'should-fail',
          }))
          try {
            await expect(
              client.remove({
                target: { kind: 'session', sessionId: 'ses_1' },
              }),
            ).rejects.toThrow()
          } finally {
            await core.close()
          }
        },
      },
    ])
  })

  it('rejects invalid outgoing params before sending RPCs over the transport', async () => {
    const { client, requests, core } = await createConnectedWorktreeClient(() => ({}))
    try {
      await expect(
        client.inspect({
          target: { kind: 'workspace', backend: 'codex', workspaceId: '' },
        }),
      ).rejects.toThrow()

      await expect(
        client.create({
          target: { kind: 'workspace', backend: 'codex', workspaceId: '/repo/main' },
          branchSpec: { mode: 'create', branch: '--orphan' },
        }),
      ).rejects.toThrow()

      await expect(
        client.create({
          target: { kind: 'workspace', backend: 'codex', workspaceId: '/repo/main' },
          branchSpec: { mode: 'auto' },
          name: '../escape',
        }),
      ).rejects.toThrow()

      await expect(
        client.list({
          targets: [{ kind: 'session', sessionId: '' }],
        }),
      ).rejects.toThrow()

      await expect(
        client.remove({
          target: { kind: 'session', sessionId: 'ses_1' },
          force: true,
        } as unknown as WorkspaceWorktreeRemoveParams),
      ).rejects.toThrow()

      await expect(
        client.remove({
          target: { kind: 'session', sessionId: 'ses_1' },
          deleteBranch: true,
        } as unknown as WorkspaceWorktreeRemoveParams),
      ).rejects.toThrow()

      await expect(
        client.remove({
          target: { kind: 'session', sessionId: 'ses_1' },
          extra: true,
        } as unknown as WorkspaceWorktreeRemoveParams),
      ).rejects.toThrow()

      expect(requests).toHaveLength(0)
    } finally {
      await core.close()
    }
  })
})
