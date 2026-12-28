import { describe, expect, it, vi } from 'vitest'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import { ClientControl, type ClientControlContext } from '../src/client-control.js'
import type { ConnectedRemote, HostAuthorizationControl } from '../src/client-runtime-contract.js'

function createMockContext(overrides: Partial<ClientControlContext> = {}) {
  const host: HostAuthorizationControl = {
    hostStatus: vi.fn(() => ({ configured: true, online: true, reconnecting: false, authorized: true, accountRequired: false })),
    reconnectHost: vi.fn(),
    clearHostAuthorization: vi.fn(async () => undefined),
    authorizeHostAsOwned: vi.fn(async () => ({ ok: true })),
    authorizeHostWithAccount: vi.fn(async () => ({ hostAuthorized: true })),
    authorizeHostWithCode: vi.fn(async () => ({ registered: true })),
    codexCall: vi.fn(async () => ({ localCodex: true })),
    codexRespond: vi.fn(async () => ({ resolved: true as const })),
    codexOpenStream: vi.fn(async () => ({ streamId: 's1' })),
    codexCloseStream: vi.fn(async () => ({ closed: true })),
  }

  const context: ClientControlContext = {
    setCodexCommandLocale: vi.fn(),
    activeBackend: () => 'harness',
    detailedStatus: vi.fn(async () => ({ mode: 'local' })),
    devices: vi.fn(async () => []),
    server: {
      hasStoredAuthorization: vi.fn(async () => true),
      oauthProviders: vi.fn(async () => ['zhihu', 'github']),
    } as never,
    authorizeClientWithAccount: vi.fn(async () => ({ authorized: true })),
    startClientOAuthQrLogin: vi.fn(async () => ({ qrId: 'qr-session-0123456789' })),
    pollClientOAuthQrLogin: vi.fn(async () => ({ status: 'pending' })),
    activeRemote: vi.fn(() => undefined),
    preview: undefined,
    listRemoteDirectory: vi.fn(async () => ({ path: '/', home: '/', crumbs: [], entries: [], truncated: false })),
    listRemoteWorkspaces: vi.fn(async () => []),
    listCodexWorkspaces: vi.fn(async () => []),
    openRemoteWorkspace: vi.fn(async () => ({ opened: 'remote' })),
    openCodexWorkspace: vi.fn(async () => ({ opened: 'codex' })),
    createCodexWorkspace: vi.fn(async () => ({ created: 'codex' })),
    listCursorWorkspaces: vi.fn(async () => []),
    openCursorWorkspace: vi.fn(async () => ({ opened: 'acp' })),
    createCursorWorkspace: vi.fn(async () => ({ created: 'acp' })),
    consumeWorkspaceSelection: vi.fn((selection) => ({ ...selection })),
    ackAttentionUnread: vi.fn(async () => ({ ok: true as const })),
    activeCodexRemote: vi.fn(() => undefined),
    requireLocalCodex: vi.fn(() => host as Required<Pick<HostAuthorizationControl, 'codexCall' | 'codexRespond' | 'codexOpenStream' | 'codexCloseStream'>>),
    localCodexAvailable: vi.fn(() => false),
    pluginRoute: vi.fn(async () => ({ status: 200, json: { ok: true } })),
    openCodexStream: vi.fn(async () => ({ streamId: 'stream-1' })),
    nextCodexFrames: vi.fn(async () => ({ frames: [] })),
    closeCodexStream: vi.fn(async () => ({ closed: true })),
    host,
    setHostAuthorization: vi.fn(async () => ({ enabled: true })),
    setMode: vi.fn(async () => ({ mode: 'remote' })),
    ...overrides,
  }

  return { context, host }
}

describe('ClientControl', () => {
  it('opens existing Host workspaces by ID without treating invalid IDs as creation requests', async () => {
    const { context } = createMockContext()
    const control = new ClientControl(context)
    const signal = new AbortController().signal
    expect(await control.handleControl('workspace.open', { targetDeviceId: 'h1', workspaceId: 'home' }, signal))
      .toEqual({ ok: true, value: { opened: 'remote' } })
    expect(context.openRemoteWorkspace).toHaveBeenCalledWith('h1', '', signal, 'home')
    vi.mocked(context.openRemoteWorkspace).mockClear()
    await runScenarios([null, '', ' ', 1].map(workspaceId => ({ name: JSON.stringify(workspaceId), run: async () => {
      expect(await control.handleControl('workspace.open', { targetDeviceId: 'h1', path: '/home/remote', workspaceId }, signal))
        .toMatchObject({ ok: false, error: { details: { remoteCode: 'INVALID_MESSAGE' } } })
    } })))
    expect(context.openRemoteWorkspace).not.toHaveBeenCalled()
    await control.handleControl('workspace.open', { targetDeviceId: 'h1', path: '/srv/new' }, signal)
    expect(context.openRemoteWorkspace).toHaveBeenCalledWith('h1', '/srv/new', signal, undefined)
  })

  it('keeps the command locale on the local client and rejects malformed control payloads', async () => {
    const { context, host } = createMockContext()
    const control = new ClientControl(context)
    const set = (locale: unknown) => control.handleControl('codex.commands.locale', { locale }, new AbortController().signal)
    await expect(set('pt-BR')).resolves.toEqual({ ok: true, value: {} })
    await expect(set({})).resolves.toMatchObject({ ok: false, error: { code: 'internal', details: { remoteCode: 'INVALID_MESSAGE' } } })
    expect(context.setCodexCommandLocale).toHaveBeenCalledTimes(1)
    expect(context.setCodexCommandLocale).toHaveBeenCalledWith('pt-BR')
    expect(host.codexCall).not.toHaveBeenCalled()
  })

  it('preserves exact-route precedence for codex.* and acp.* over dynamic backend routes', async () => {
    const signal = new AbortController().signal

    await runScenarios([
      {
        name: 'codex.workspaces.list dispatches to listCodexWorkspaces only',
        run: async () => {
          const { context } = createMockContext()
          const control = new ClientControl(context)
          const res = await control.handleControl('codex.workspaces.list', { targetDeviceId: 'h1' }, signal)
          expect(res).toEqual({ ok: true, value: [] })
          expect(context.listCodexWorkspaces).toHaveBeenCalledWith('h1', signal)
          expect(context.listCursorWorkspaces).not.toHaveBeenCalled()
        },
      },
      {
        name: 'codex.workspace.open dispatches to openCodexWorkspace and keeps CodeX error message',
        run: async () => {
          const { context } = createMockContext()
          const control = new ClientControl(context)
          const bad = await control.handleControl('codex.workspace.open', { targetDeviceId: 'h1' }, signal)
          expect(bad).toMatchObject({
            ok: false,
            error: {
              message: 'A Host and CodeX Workspace are required.',
              details: { remoteCode: 'INVALID_MESSAGE' },
            },
          })
          const good = await control.handleControl('codex.workspace.open', { targetDeviceId: 'h1', workspaceId: 'ws-1' }, signal)
          expect(good).toEqual({ ok: true, value: { opened: 'codex' } })
          expect(context.openCodexWorkspace).toHaveBeenCalledWith('h1', 'ws-1', signal)
          expect(context.openCursorWorkspace).not.toHaveBeenCalled()
        },
      },
      {
        name: 'codex.workspace.create dispatches to createCodexWorkspace and keeps CodeX error message',
        run: async () => {
          const { context } = createMockContext()
          const control = new ClientControl(context)
          const bad = await control.handleControl('codex.workspace.create', { targetDeviceId: 'h1' }, signal)
          expect(bad).toMatchObject({
            ok: false,
            error: {
              message: 'A Host and CodeX project directory are required.',
              details: { remoteCode: 'INVALID_MESSAGE' },
            },
          })
          const good = await control.handleControl('codex.workspace.create', { targetDeviceId: 'h1', path: '/repo' }, signal)
          expect(good).toEqual({ ok: true, value: { created: 'codex' } })
          expect(context.createCodexWorkspace).toHaveBeenCalledWith('h1', '/repo', signal)
          expect(context.createCursorWorkspace).not.toHaveBeenCalled()
        },
      },
      {
        name: 'acp.workspaces.list requires explicit backend and trims it',
        run: async () => {
          const { context } = createMockContext()
          const control = new ClientControl(context)
          const bad = await control.handleControl('acp.workspaces.list', { targetDeviceId: 'h1', backend: '   ' }, signal)
          expect(bad).toMatchObject({
            ok: false,
            error: {
              message: 'A Host and ACP backend are required.',
              details: { remoteCode: 'INVALID_MESSAGE' },
            },
          })
          expect(context.listCursorWorkspaces).not.toHaveBeenCalled()

          const good = await control.handleControl('acp.workspaces.list', { targetDeviceId: 'h1', backend: ' kimi ' }, signal)
          expect(good).toEqual({ ok: true, value: [] })
          expect(context.listCursorWorkspaces).toHaveBeenCalledWith('h1', signal, 'kimi')
        },
      },
      {
        name: 'acp.workspace.open requires explicit backend and never passes backend="acp"',
        run: async () => {
          const { context } = createMockContext()
          const control = new ClientControl(context)
          const bad = await control.handleControl('acp.workspace.open', { targetDeviceId: 'h1', workspaceId: 'ws-1' }, signal)
          expect(bad).toMatchObject({
            ok: false,
            error: {
              message: 'A Host, ACP backend, and Workspace are required.',
              details: { remoteCode: 'INVALID_MESSAGE' },
            },
          })
          expect(context.openCursorWorkspace).not.toHaveBeenCalled()

          const good = await control.handleControl('acp.workspace.open', { targetDeviceId: 'h1', workspaceId: 'ws-1', backend: ' claude ' }, signal)
          expect(good).toEqual({ ok: true, value: { opened: 'acp' } })
          expect(context.openCursorWorkspace).toHaveBeenCalledWith('h1', 'ws-1', signal, 'claude')
        },
      },
      {
        name: 'acp.workspace.create requires explicit backend and never passes backend="acp"',
        run: async () => {
          const { context } = createMockContext()
          const control = new ClientControl(context)
          const bad = await control.handleControl('acp.workspace.create', { targetDeviceId: 'h1', path: '/repo' }, signal)
          expect(bad).toMatchObject({
            ok: false,
            error: {
              message: 'A Host, ACP backend, and project directory are required.',
              details: { remoteCode: 'INVALID_MESSAGE' },
            },
          })
          expect(context.createCursorWorkspace).not.toHaveBeenCalled()

          const good = await control.handleControl('acp.workspace.create', { targetDeviceId: 'h1', path: '/repo', backend: ' hermes ' }, signal)
          expect(good).toEqual({ ok: true, value: { created: 'acp' } })
          expect(context.createCursorWorkspace).toHaveBeenCalledWith('h1', '/repo', signal, 'hermes')
        },
      },
    ])
  })

  it('dispatches legacy and dynamic backend workspace routes with identical error contracts', async () => {
    const signal = new AbortController().signal
    const backends: Array<readonly [string, string]> = [
      ['cursor', 'Cursor'],
      ['antigravity', 'Antigravity'],
      ['pi', 'Pi'],
      ['opencode', 'OpenCode'],
      ['claude', 'Claude'],
      ['hermes', 'Hermes'],
      ['kimi', 'kimi'],
      ['copilot', 'Copilot'],
      ['custom-agent_1', 'custom-agent_1'],
    ]

    await runScenarios(backends.map(([backend, label]) => ({
      name: `${backend} workspace list/open/create`,
      run: async () => {
        const { context } = createMockContext()
        const control = new ClientControl(context)

        expect(await control.handleControl(`${backend}.workspaces.list`, {}, signal)).toMatchObject({
          ok: false,
          error: { message: 'A Host is required.', details: { remoteCode: 'INVALID_MESSAGE' } },
        })
        expect(await control.handleControl(`${backend}.workspaces.list`, { targetDeviceId: 'h1' }, signal)).toEqual({
          ok: true,
          value: [],
        })
        expect(context.listCursorWorkspaces).toHaveBeenCalledWith('h1', signal, backend)

        expect(await control.handleControl(`${backend}.workspace.open`, { targetDeviceId: 'h1' }, signal)).toMatchObject({
          ok: false,
          error: { message: `A Host and ${label} Workspace are required.`, details: { remoteCode: 'INVALID_MESSAGE' } },
        })
        expect(await control.handleControl(`${backend}.workspace.open`, { targetDeviceId: 'h1', workspaceId: 'ws-1' }, signal)).toEqual({
          ok: true,
          value: { opened: 'acp' },
        })
        expect(context.openCursorWorkspace).toHaveBeenCalledWith('h1', 'ws-1', signal, backend)

        expect(await control.handleControl(`${backend}.workspace.create`, { targetDeviceId: 'h1' }, signal)).toMatchObject({
          ok: false,
          error: { message: `A Host and ${label} project directory are required.`, details: { remoteCode: 'INVALID_MESSAGE' } },
        })
        expect(await control.handleControl(`${backend}.workspace.create`, { targetDeviceId: 'h1', path: '/repo' }, signal)).toEqual({
          ok: true,
          value: { created: 'acp' },
        })
        expect(context.createCursorWorkspace).toHaveBeenCalledWith('h1', '/repo', signal, backend)
      },
    })))
  })

  it('enforces plugin.route allowlist, upload device pinning, and object body checks', async () => {
    const signal = new AbortController().signal

    await runScenarios([
      {
        name: 'rejects disallowed plugin route',
        run: async () => {
          const { context } = createMockContext()
          const control = new ClientControl(context)
          const res = await control.handleControl('plugin.route', { route: 'api/evil', body: {} }, signal)
          expect(res).toMatchObject({
            ok: false,
            error: { message: 'A valid plugin route is required.', details: { remoteCode: 'INVALID_MESSAGE' } },
          })
          expect(context.pluginRoute).not.toHaveBeenCalled()
        },
      },
      {
        name: 'binds registered HTTP calls to the selected Host and strips control metadata',
        run: async () => {
          const { context } = createMockContext({
            activeRemote: vi.fn(() => ({ target: { deviceId: 'host-a' } }) as ConnectedRemote),
          })
          const control = new ClientControl(context)
          const body = { packageName: 'notes', endpoint: 'fetch POST /api/notes/list', payload: {} }
          const call = (targetDeviceId: string) => control.handleControl('plugin.route', {
            route: 'plugin.http', targetDeviceId, body,
          }, signal)
          expect(await call('host-b')).toMatchObject({ ok: false, error: { details: { remoteCode: 'REMOTE_NOT_CONNECTED' } } })
          expect(context.pluginRoute).not.toHaveBeenCalled()
          expect(await call('host-a')).toMatchObject({ ok: true })
          expect(context.pluginRoute).toHaveBeenCalledWith('plugin.http', body, signal)
        },
      },
      {
        name: 'rejects uploadFileBinary when active remote device mismatches or is missing',
        run: async () => {
          const { context } = createMockContext({
            activeRemote: vi.fn(() => ({ target: { deviceId: 'host-a' } }) as ConnectedRemote),
          })
          const control = new ClientControl(context)
          const mismatched = await control.handleControl('plugin.route', {
            route: 'api/session/uploadFileBinary',
            targetDeviceId: 'host-b',
            body: { endpoint: 'file', payload: {} },
          }, signal)
          expect(mismatched).toMatchObject({
            ok: false,
            error: {
              message: 'The selected upload Host changed. Select the file again.',
              details: { remoteCode: 'REMOTE_NOT_CONNECTED' },
            },
          })
          expect(context.pluginRoute).not.toHaveBeenCalled()
        },
      },
      {
        name: 'rejects non-object plugin.route body',
        run: async () => {
          const { context } = createMockContext()
          const control = new ClientControl(context)
          const res = await control.handleControl('plugin.route', { route: 'api/bot', body: ['not-an-object'] }, signal)
          expect(res).toMatchObject({
            ok: false,
            error: { message: 'A plugin route body object is required.', details: { remoteCode: 'INVALID_MESSAGE' } },
          })
          expect(context.pluginRoute).not.toHaveBeenCalled()
        },
      },
      {
        name: 'dispatches valid uploadFileBinary when targetDeviceId matches activeRemote',
        run: async () => {
          const { context } = createMockContext({
            activeRemote: vi.fn(() => ({ target: { deviceId: 'host-a' } }) as ConnectedRemote),
          })
          const control = new ClientControl(context)
          const body = { endpoint: 'file', payload: { sessionId: 's1' } }
          await expect(control.handleControl('plugin.route', {
            route: 'api/session/uploadFileBinary', targetDeviceId: 'host-a', backend: 'cursor', body,
          }, signal)).resolves.toMatchObject({ ok: false, error: { details: { remoteCode: 'REMOTE_NOT_CONNECTED' } } })
          expect(context.pluginRoute).not.toHaveBeenCalled()
          const res = await control.handleControl('plugin.route', {
            route: 'api/session/uploadFileBinary',
            targetDeviceId: 'host-a',
            body,
          }, signal)
          expect(res).toEqual({ ok: true, value: { status: 200, json: { ok: true } } })
          expect(context.pluginRoute).toHaveBeenCalledWith('api/session/uploadFileBinary', body, signal)
        },
      },
    ])
  })

  it('enforces host gating, mode.set allowlist, OAuth validation, and codex.probe fallback semantics', async () => {
    const signal = new AbortController().signal

    await runScenarios([
      {
        name: 'host.account.login and host.registration-code.submit fail closed when context.host is undefined',
        run: async () => {
          const { context } = createMockContext({ host: undefined })
          const control = new ClientControl(context)
          for (const endpoint of ['host.account.login', 'host.registration-code.submit']) {
            expect(await control.handleControl(endpoint, null, signal)).toMatchObject({
              ok: false,
              error: {
                message: 'This plugin is not running as a Host.',
                details: { remoteCode: 'METHOD_NOT_ALLOWED' },
              },
            })
          }
        },
      },
      {
        name: 'mode.set rejects values outside local|remote and dispatches valid modes',
        run: async () => {
          const { context } = createMockContext()
          const control = new ClientControl(context)
          expect(await control.handleControl('mode.set', { mode: 'hybrid' }, signal)).toMatchObject({
            ok: false,
            error: { message: 'Mode must be local or remote.', details: { remoteCode: 'INVALID_MESSAGE' } },
          })
          expect(context.setMode).not.toHaveBeenCalled()

          expect(await control.handleControl('mode.set', { mode: 'remote', targetDeviceId: 'h1' }, signal)).toEqual({
            ok: true,
            value: { mode: 'remote' },
          })
          expect(context.setMode).toHaveBeenCalledWith('remote', 'h1', signal)
        },
      },
      {
        name: 'client.account.qr.start validates provider regex and defaults to zhihu; qr.poll requires >=20 chars',
        run: async () => {
          const { context } = createMockContext()
          const control = new ClientControl(context)

          expect(await control.handleControl('client.account.qr.start', {}, signal)).toMatchObject({ ok: true })
          expect(context.startClientOAuthQrLogin).toHaveBeenCalledWith('zhihu')

          expect(await control.handleControl('client.account.qr.start', { provider: '../evil' }, signal)).toMatchObject({
            ok: false,
            error: { message: 'An OAuth provider ID is required.', details: { remoteCode: 'INVALID_MESSAGE' } },
          })

          expect(await control.handleControl('client.account.qr.poll', { qrId: 'short-id' }, signal)).toMatchObject({
            ok: false,
            error: { message: 'A QR login session is required.', details: { remoteCode: 'INVALID_MESSAGE' } },
          })
          expect(context.pollClientOAuthQrLogin).not.toHaveBeenCalled()
        },
      },
      {
        name: 'codex.probe rethrows remote probe failure when local is false and succeeds when local is true',
        run: async () => {
          const failingRemote = {
            client: {
              rpc: vi.fn(async () => { throw new Error('probe failed') }),
            },
            clientVersion: '0.6.10',
            features: { commandList: false, terminal: false, remoteGateway: false, codex: false, cursor: false, antigravity: false, opencode: false, pluginRoute: false },
          } as unknown as ConnectedRemote

          const remoteOnly = createMockContext({
            localCodexAvailable: vi.fn(() => false),
            activeRemote: vi.fn(() => failingRemote),
          })
          const remoteOnlyRes = await new ClientControl(remoteOnly.context).handleControl('codex.probe', {}, signal)
          expect(remoteOnlyRes).toMatchObject({
            ok: false,
            error: { message: 'probe failed' },
          })

          const withLocal = createMockContext({
            localCodexAvailable: vi.fn(() => true),
            activeRemote: vi.fn(() => failingRemote),
          })
          const withLocalRes = await new ClientControl(withLocal.context).handleControl('codex.probe', {}, signal)
          expect(withLocalRes).toEqual({
            ok: true,
            value: { supported: true, local: true, remote: false },
          })
        },
      },
    ])
  })

  it('forwards attention.ackUnread to the connected Remote follow', async () => {
    const signal = new AbortController().signal
    const { context } = createMockContext()
    const control = new ClientControl(context)
    await expect(control.handleControl('attention.ackUnread', { itemIds: ['item-1'] }, signal)).resolves.toEqual({
      ok: true,
      value: { ok: true },
    })
    expect(context.ackAttentionUnread).toHaveBeenCalledWith({ itemIds: ['item-1'] })
  })

  it('fails closed with METHOD_NOT_FOUND for unknown endpoints and Object.prototype keys', async () => {
    const signal = new AbortController().signal
    const { context } = createMockContext()
    const control = new ClientControl(context)

    const endpoints = [
      'unknown.endpoint',
      'toString',
      'constructor',
      '__proto__',
      'valueOf',
      'hasOwnProperty',
      '__proto__.workspaces.list',
      '_invalid.workspace.open',
      'UPPER.workspaces.list',
      'cursor.workspace.delete',
    ]

    await runScenarios(endpoints.map(endpoint => ({
      name: `rejects ${endpoint}`,
      run: async () => {
        const res = await control.handleControl(endpoint, { targetDeviceId: 'h1' }, signal)
        expect(res).toMatchObject({
          ok: false,
          error: {
            message: 'The remote-mode control method does not exist.',
            details: { remoteCode: 'METHOD_NOT_FOUND' },
          },
        })
      },
    })))
  })
})
