import { createManualStream } from './manual-stream.js'
import { runScenarios, scenarioName } from '../../../scripts/test-scenarios.mjs'
import { describe, expect, it, vi } from 'vitest'
import { mkdir, mkdtemp, open, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join, parse } from 'node:path'
import { legacyDesktopTarget } from '../src/harness-carrier-compat.js'
import { HarnessRemoteBridge } from '../src/harness-remote-bridge.js'
import { PeerTransferStore } from '../src/virtual-peer-transfer.js'
import { HostSessionListCache } from '../src/session-list-cache.js'
import { CodexWorkspaceBridge, type RemoteTerminalProcess, type RemoteTerminalSpawner } from '../src/codex-workspace-bridge.js'
import { TerminalPolicy } from '../src/terminal-policy.js'
import { RpcError, RpcRouter } from '../src/rpc-router.js'
import { RemoteTypertGateway } from '../src/remote-typert-gateway.js'
import type { RemoteClientCore } from '@ds-harness-remote/client-core'
import type { LocalTypertGateway } from '../src/typert-gateway-contract.js'
import { createRpcRequest, decodeMessage, encodeMessage, HARNESS_API_TRANSFER_CHUNK_BYTES, MAX_SECURE_MESSAGE_BYTES, type RpcMethod, type RpcResponsePayload } from '@ds-harness-remote/protocol'
import { createWorkspaceFixture } from './workspace-fixture.js'

describe('HarnessRemoteBridge', () => {
  it('selects one native search contract and requires the terminal frame before returning legacy results', async () => {
    const request = { query: 'needle' }
    const call = { endpoint: 'session/search', payload: { args: { request } } }
    const items = [{ sessionId: 'a', snippet: 'one' }, { sessionId: 'b', snippet: 'two' }]
    const result = { ok: true as const, value: { items, hasMore: true } }
    await runScenarios(['0.3.0-rc.5', '0.4.0-alpha.1', 'dsh-v0.4.0-alpha.2', 'dsh-v0.4.0-rc.1', '0.4.0', 'dsh-v0.4.1-alpha.1'].map(version => ({
      name: version,
      run: async () => {
        const dispatch = vi.fn(async () => result)
        const open = vi.fn(async () => (async function* () {
          for (const item of items) yield { type: 'matches', items: [{ ...item, highlights: [], field: 'prompt' }] }
          yield { type: 'done', hasMore: true, available: true, complete: true }
        })())
        const bridge = new HarnessRemoteBridge(gateway({ dispatch, open }), vi.fn(), undefined, version)
        await expect(bridge.call(call)).resolves.toEqual(result)
        if (version === '0.3.0-rc.5' || version === '0.4.0-alpha.1') {
          expect(dispatch).toHaveBeenCalledWith(call.endpoint, call.payload, expect.any(AbortSignal))
          expect(open).not.toHaveBeenCalled()
        } else {
          expect(open).toHaveBeenCalledWith('session/searchStream', { args: { request: { ...request, archived: 'include' } } }, expect.any(AbortSignal))
          expect(dispatch).not.toHaveBeenCalled()
        }
      },
    })))
    const dispatch = vi.fn(async () => result)
    const open = async () => (async function* () { yield { type: 'matches', items } })()
    const bridge = new HarnessRemoteBridge(gateway({ dispatch, open }), vi.fn(), undefined, '0.4.0-alpha.2')
    await expect(bridge.call(call)).rejects.toThrow('Incomplete session search stream')
    await expect(bridge.call({ ...call, endpoint: 'session/searchStream' })).rejects.toMatchObject({ code: 'METHOD_NOT_ALLOWED' })
    expect(dispatch).not.toHaveBeenCalled()
  })

  it('adapts legacy search rows to Desktop streams with archive and seen filters and closes the baseline', async () => {
    const items = ['archived', 'seen', 'active'].map(sessionId => ({ sessionId, snippet: sessionId }))
    const dispatch = vi.fn(async () => ({ ok: true as const, value: { items, hasMore: false } }))
    const closed = vi.fn()
    const open = vi.fn(async () => (async function* () {
      try { yield { type: 'baseline', value: { archivedSessionIds: ['archived'] } } } finally { closed() }
    })())
    const target = legacyDesktopTarget(gateway({ dispatch, open }))
    await runScenarios(['exclude', 'only', 'include'].map(archived => ({
      name: archived,
      run: async () => {
        const request = { query: 'one', seen: ['seen'], archived }
        const source = await target.open('session/searchStream', { args: { request } }, new AbortController().signal)
        const frames = []
        for await (const frame of source) frames.push(frame)
        const ids = archived === 'only' ? ['archived'] : archived === 'exclude' ? ['active'] : ['archived', 'active']
        expect(frames).toMatchObject([{ type: 'matches', items: ids.map(sessionId => ({ sessionId })) }, { type: 'done', available: true }])
        expect(dispatch).toHaveBeenLastCalledWith('session/search', { args: { request: { query: 'one' } } }, expect.any(AbortSignal))
      },
    })))
    expect(closed).toHaveBeenCalledTimes(2)
  })

  it('converts only verified local WorkspaceLocations and keeps Office on absolute path arguments', async () => {
    const root = await createWorkspaceFixture('.dsh-located-files-')
    const path = join(root, 'note.txt')
    await writeFile(path, 'hello')
    const dispatch = vi.fn(async () => ({ ok: true as const, value: {} }))
    const bridge = new HarnessRemoteBridge(gateway({ dispatch }), vi.fn(), undefined, '0.4.0-alpha.2',
      undefined, undefined, async () => root)
    const scope = { workspaceFileScopeId: 's1' }
    const endpoint = 'workspaceFiles/stat'
    const call = (args: unknown) => bridge.call({ endpoint, payload: { args } })
    await expect(call({ ...scope, location: { path, hostId: 'other' } })).rejects.toThrow()
    await expect(call({ ...scope, location: { path }, path: 'note.txt' })).rejects.toThrow()
    expect(dispatch).not.toHaveBeenCalled()
    await call({ ...scope, location: { path } })
    expect(dispatch).toHaveBeenLastCalledWith(endpoint, { args: { ...scope, location: { path } } }, expect.any(AbortSignal))
    await bridge.call({ endpoint: 'officeKit/render', payload: { args: { ...scope, path: 'note.txt' } } })
    expect(dispatch).toHaveBeenLastCalledWith('officeKit/render', { args: { ...scope, path } }, expect.any(AbortSignal))
  })

  it('uses the logged official proposal and returns Core receipts without a second mutation', async () => {
    const name = '@deepseek-ai/dsh-cua-bundle'
    const card = { cardId: 'msg', action: 'enable_official_plugin', details: { name } }
    const bundle = { name, official: true, optional: true, availability: 'installation', installed: false, rows: [] }
    const endpoint = 'actionCards/act'
    const args = { agentId: 's', cardId: 'msg', verb: 'enable' }
    const receipt = { ok: true as const, value: { status: 'settled', decision: { cardId: 'msg', phase: 'enabled' } } }
    function fixture(proposal: unknown, rows: unknown[], kind = 'sequenced') {
      const dispatch = vi.fn(async (method: string) => {
        if (method === 'session/projections') return {
          ok: true as const, value: { kind, asOfSeq: 4, values: { actionCards: { proposals: { msg: proposal } } } },
        }
        if (method === 'pluginManager/listBundles') return { ok: true as const, value: rows }
        return receipt
      })
      return { bridge: new HarnessRemoteBridge(gateway({ dispatch }), vi.fn()), dispatch }
    }
    await runScenarios([
      { name: 'installed official connector', run: async () => {
        const connector = { ...bundle, name: '@deepseek-ai/dsh-notion', optional: false, availability: 'profile', installed: true }
        const { bridge } = fixture({ ...card, details: { name: connector.name } }, [connector])
        await expect(bridge.call({ endpoint, payload: { args } })).resolves.toEqual(receipt)
      } },
      ...['enable', 'dismiss'].map(verb => ({ name: verb, run: async () => {
        const { bridge, dispatch } = fixture(card, verb === 'enable' ? [bundle] : [])
        const payload = { args: { ...args, verb } }
        await expect(bridge.call({ endpoint, payload })).resolves.toEqual(receipt)
        expect(dispatch).toHaveBeenNthCalledWith(1, 'session/projections', { args: { request: { sessionId: 's' } } }, expect.any(AbortSignal))
        expect(dispatch.mock.calls.map(([method]) => method)).toEqual(verb === 'enable'
          ? ['session/projections', 'pluginManager/listBundles', endpoint] : ['session/projections', endpoint])
        expect(dispatch).toHaveBeenLastCalledWith(endpoint, payload, expect.any(AbortSignal))
      } })),
      ...[
        { name: 'target override', payload: { args: { ...args, name } } },
        { name: 'nested args', payload: { args: { request: args } } },
        { name: 'extra payload', payload: { args: { ...args, payload: { name } } } },
        { name: 'approval', payload: { args: { ...args, verb: 'approve' } } },
        { name: 'unknown action', payload: { args: { ...args, verb: 'create' } } },
      ].map(({ name, payload }) => ({ name, run: async () => {
        const { bridge, dispatch } = fixture(card, [bundle])
        await expect(bridge.call({ endpoint, payload })).rejects.toMatchObject({ code: 'INVALID_MESSAGE' })
        expect(dispatch).not.toHaveBeenCalled()
      } })),
      ...[
        { name: 'absent card', proposal: null },
        { name: 'wrong id', proposal: { ...card, cardId: 'other' } },
        { name: 'different kind', proposal: { ...card, action: 'create_personalized_page' } },
        { name: 'cached hint', proposal: card, kind: 'hint' },
        { name: 'absent package', proposal: card, rows: [] },
        { name: 'uninstalled connector', proposal: card, rows: [{ ...bundle, optional: false, availability: 'missing' }] },
        { name: 'undeclared profile copy', proposal: card, rows: [{ ...bundle, optional: false, availability: 'profile' }] },
        { name: 'missing files', proposal: card, rows: [{ ...bundle, installed: true, availability: 'missing' }] },
        { name: 'load error', proposal: card, rows: [{ ...bundle, error: { code: 'load-error' } }] },
        { name: 'third party', proposal: card, rows: [{ ...bundle, official: false }] },
        { name: 'read only', proposal: card, rows: [{ ...bundle, readOnlyReason: 'protected' }] },
        { name: 'contains Remote', proposal: card, rows: [{ ...bundle, rows: [{ moduleName: 'ds-harness-remote' }] }] },
      ].map(({ name, proposal, rows, kind }) => ({ name, run: async () => {
        const { bridge, dispatch } = fixture(proposal, rows ?? [bundle], kind)
        await expect(bridge.call({ endpoint, payload: { args } })).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
        expect(dispatch.mock.calls.map(([method]) => method)).not.toContain(endpoint)
      } })),
    ])
  })

  it('keeps Core 0.3 calls and subscriptions on their declared transports', async () => {
    const payload = { args: {} }
    await runScenarios([
      ...['actionCards/act', 'goals/get', 'sessionStatus/mark', 'sessionAutoResume/decide', 'subagents/interruptByUser',
        'subagents/selectModelByUser', 'mcpManager/probe', 'mcpManager/restart', 'pluginRecommendations/describe']
        .map(endpoint => ({ name: endpoint, run: async () => {
          const dispatch = vi.fn(async () => ({ ok: true as const, value: null }))
          const bridge = new HarnessRemoteBridge(gateway({ dispatch }), vi.fn())
          await expect(bridge.openStream({ streamId: 'call', endpoint, payload })).rejects.toMatchObject({ code: 'METHOD_NOT_ALLOWED' })
          if (endpoint !== 'actionCards/act') {
            await bridge.call({ endpoint, payload })
            expect(dispatch).toHaveBeenCalledWith(endpoint, payload, expect.any(AbortSignal))
          }
        } })),
      ...['mcpManager/watch', 'sessionStatus/follow', 'sessionAutoResume/watch'].map(endpoint => ({
        name: endpoint, run: async () => {
          const open = vi.fn(async () => (async function* () { yield { status: 'ready' } })())
          const publish = vi.fn(async () => undefined)
          const bridge = new HarnessRemoteBridge(gateway({ open }), publish)
          await expect(bridge.call({ endpoint, payload })).rejects.toMatchObject({ code: 'METHOD_NOT_ALLOWED' })
          await bridge.openStream({ streamId: 'watch', endpoint, payload })
          await vi.waitFor(() => expect(publish).toHaveBeenCalledWith('harness.remote.stream.closed', {
            streamId: 'watch', reason: 'completed',
          }))
          expect(open).toHaveBeenCalledWith(endpoint, payload, expect.any(AbortSignal))
        },
      })),
    ])
  })


  it('forwards official plugin configuration and enablement with native outcomes', async () => {
    await runScenarios([
      { endpoint: 'pluginManager/listPlugins', args: {} },
      { endpoint: 'pluginManager/listBundles', args: {} },
      { endpoint: 'pluginManager/setPluginEnabled', args: { id: 'search-entry', enabled: false } },
      { endpoint: 'pluginManager/setBundleEnabled', args: { name: 'search-bundle', enabled: true } },
      { endpoint: 'settings/update', args: { ns: 'web-search', patch: { provider: 'example' } } },
    ].map(({ endpoint, args }) => ({ name: endpoint, run: async () => {
      const outcome = { ok: true as const, value: { status: 'restart-required' } }
      const dispatch = vi.fn(async (method: string) => method === endpoint ? outcome : {
        ok: true as const, value: [{ entryId: 'search-entry', moduleName: 'search', name: 'search-bundle', rows: [] }],
      })
      const bridge = new HarnessRemoteBridge(gateway({ dispatch }), vi.fn())
      await expect(bridge.call({ endpoint, payload: { args } })).resolves.toEqual(outcome)
      expect(dispatch).toHaveBeenLastCalledWith(endpoint, { args }, expect.any(AbortSignal))
    } })))
  })

  it('rejects plugin-management bypasses before native mutation', async () => {
    await runScenarios([
      { name: 'Remote entry', endpoint: 'pluginManager/setPluginEnabled', args: { id: 'remote', enabled: false }, rows: [{ entryId: 'remote', moduleName: 'ds-harness-remote' }] },
      { name: 'Remote alias entry', endpoint: 'pluginManager/setPluginEnabled', args: { id: 'remote', enabled: false }, rows: [{ entryId: 'remote', moduleName: 'ds-remote' }] },
      { name: 'Remote alias bundle', endpoint: 'pluginManager/setBundleEnabled', args: { name: 'ds-remote', enabled: false }, rows: [{ name: 'ds-remote', rows: [] }] },
      { name: 'bundle contains Remote alias', endpoint: 'pluginManager/setBundleEnabled', args: { name: 'bundle', enabled: true }, rows: [{ name: 'bundle', rows: [{ moduleName: 'ds-remote/client' }] }] },
      { name: 'bundle overrides Remote alias', endpoint: 'pluginManager/setBundleEnabled', args: { name: 'bundle', enabled: true }, rows: [{ name: 'bundle', rows: [], overrides: ['ds-remote'] }] },
      { name: 'Remote bundle', endpoint: 'pluginManager/setBundleEnabled', args: { name: 'ds-harness-remote', enabled: false }, rows: [{ name: 'ds-harness-remote', rows: [] }] },
      { name: 'bundle contains Remote', endpoint: 'pluginManager/setBundleEnabled', args: { name: 'bundle', enabled: true }, rows: [{ name: 'bundle', rows: [{ moduleName: 'ds-harness-remote/client' }] }] },
      { name: 'protected entry', endpoint: 'pluginManager/setPluginEnabled', args: { id: 'core', enabled: false }, rows: [{ entryId: 'core', moduleName: 'core', readOnlyReason: 'management-required' }] },
      { name: 'unknown entry', endpoint: 'pluginManager/setPluginEnabled', args: { id: 'missing', enabled: true }, rows: [] },
      { name: 'invalid boolean', endpoint: 'pluginManager/setPluginEnabled', args: { id: 'entry', enabled: 'false' }, rows: [] },
      { name: 'nested alias', endpoint: 'pluginManager/setPluginEnabled', args: { request: { id: 'entry', enabled: true } }, rows: [] },
      { name: 'install', endpoint: 'pluginManager/installBundle', args: { spec: 'package' }, rows: [] },
      { name: 'remove', endpoint: 'pluginManager/removeBundle', args: { name: 'package' }, rows: [] },
    ].map(({ name, endpoint, args, rows }) => ({ name, run: async () => {
      const dispatch = vi.fn(async (_method: string) => ({ ok: true as const, value: rows }))
      const open = vi.fn()
      const bridge = new HarnessRemoteBridge(gateway({ dispatch, open }), vi.fn())
      await expect(bridge.call({ endpoint, payload: { args } })).rejects.toBeInstanceOf(Error)
      expect(dispatch.mock.calls.every(([method]) => String(method).startsWith('pluginManager/list'))).toBe(true)
      await expect(bridge.openStream({ streamId: 'plugins', endpoint, payload: { args } })).rejects.toMatchObject({ code: 'METHOD_NOT_ALLOWED' })
      expect(open).not.toHaveBeenCalled()
    } })))
  })

  it('forwards the 0.2.2 client endpoints without widening unrelated authority', async () => {
    await runScenarios([
      { endpoint: 'pluginManager/listVersions', args: { name: 'third-party' } },
      { endpoint: 'pluginManager/readBundleDetail', args: { name: 'third-party', language: 'en' } },
      { endpoint: 'schedule/edit', args: { id: 'task', action: { kind: 'remove' } } },
      { endpoint: 'schedule/run', args: { id: 'task' } },
      { endpoint: 'schedule/deleteInactive', args: {} },
      { endpoint: 'schedule/deliveryLimits', args: {} },
      { endpoint: 'session/events', args: { request: { address: { sessionId: 's1' } } } },
    ].map(({ endpoint, args }) => ({ name: endpoint, run: async () => {
      const outcome = { ok: true as const, value: { status: 'ok' } }
      const dispatch = vi.fn(async () => outcome)
      const bridge = new HarnessRemoteBridge(gateway({ dispatch }), vi.fn())
      await expect(bridge.call({ endpoint, payload: { args } })).resolves.toEqual(outcome)
      expect(dispatch).toHaveBeenLastCalledWith(endpoint, { args }, expect.any(AbortSignal))
    } })))
    const opened = vi.fn(async () => (async function* () { return })())
    const bridge = new HarnessRemoteBridge(gateway({ open: opened }), vi.fn(async () => undefined))
    await expect(bridge.openStream({
      streamId: 'tool-results',
      endpoint: 'toolResults/watch',
      payload: { args: { sessionId: 's1', seq: 4 } },
    })).resolves.toEqual({ opened: true, streamId: 'tool-results' })
    expect(opened).toHaveBeenCalledWith('toolResults/watch', { args: { sessionId: 's1', seq: 4 } }, expect.any(AbortSignal))
  })

  it('allows third-party bundle updates but never updates this Remote plugin remotely', async () => {
    const update = vi.fn(async (method: string) => method === 'pluginManager/listBundles'
      ? {
        ok: true as const,
        value: [
          { name: 'third-party', updatable: true, rows: [{ moduleName: 'third-party' }] },
          { name: 'ds-harness-remote', updatable: true, rows: [] },
          { name: 'ds-remote', updatable: true, rows: [] },
          { name: 'remote-owned', updatable: true, rows: [{ moduleName: 'ds-harness-remote' }] },
          { name: 'static', updatable: false, rows: [{ moduleName: 'static' }] },
          { name: 'protected', updatable: true, readOnlyReason: 'management-required', rows: [] },
        ],
      }
      : { ok: true as const, value: { from: '1.0.0', to: '1.1.0' } })
    const bridge = new HarnessRemoteBridge(gateway({ dispatch: update }), vi.fn())
    await expect(bridge.call({
      endpoint: 'pluginManager/updateBundle',
      payload: { args: { name: 'third-party', version: '1.1.0' } },
    })).resolves.toEqual({ ok: true, value: { from: '1.0.0', to: '1.1.0' } })
    await runScenarios(['ds-harness-remote', 'ds-remote', 'remote-owned', 'static', 'protected', 'missing'].map(name => ({
      name, run: async () => {
        await expect(bridge.call({
          endpoint: 'pluginManager/updateBundle',
          payload: { args: { name, version: '1.1.0' } },
        })).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
      },
    })))
    await expect(bridge.call({
      endpoint: 'pluginManager/updateBundle',
      payload: { args: { name: 'third-party', version: '1.1.0', spec: 'x' } },
    })).rejects.toMatchObject({ code: 'INVALID_MESSAGE' })
  })

  it('reduces the 0.2.2 attachment reference for older Hosts only', async () => {
    const attachment = { attachmentId: 'a1', mediaType: 'image/png', bytes: 8, width: 4, height: 2, name: 'a.png' }
    const run = async (harnessVersion: string | undefined) => {
      const dispatch = vi.fn(async (_method: string, _payload: unknown) => ({ ok: true as const, value: { attachment, data: '' } }))
      const bridge = new HarnessRemoteBridge(gateway({ dispatch }), vi.fn(), undefined, harnessVersion)
      await expect(bridge.call({
        endpoint: 'session/attachment',
        payload: { args: { request: { sessionId: 's1', attachment } } },
      })).resolves.toEqual({ ok: true, value: { attachment, data: '' } })
      return dispatch.mock.lastCall?.[1] as unknown
    }
    await expect(run('0.2.1-rc.5')).resolves.toEqual({ args: { request: { sessionId: 's1', attachmentId: 'a1' } } })
    await expect(run('0.2.2-rc.1')).resolves.toEqual({ args: { request: { sessionId: 's1', attachment } } })
    await expect(run('0.2.2')).resolves.toEqual({ args: { request: { sessionId: 's1', attachment } } })
    await expect(run(undefined)).resolves.toEqual({ args: { request: { sessionId: 's1', attachmentId: 'a1' } } })
    // A legacy client talking to a 0.2.2 Host cannot supply the verified fields; the official Gateway rejects it.
    const legacyDispatch = vi.fn(async () => ({ ok: true as const, value: { attachment, data: '' } }))
    const legacyBridge = new HarnessRemoteBridge(gateway({ dispatch: legacyDispatch }), vi.fn(), undefined, '0.2.2-rc.1')
    await legacyBridge.call({ endpoint: 'session/attachment', payload: { args: { request: { sessionId: 's1', attachmentId: 'a1' } } } })
    expect(legacyDispatch).toHaveBeenLastCalledWith(
      'session/attachment',
      { args: { request: { sessionId: 's1', attachmentId: 'a1' } } },
      expect.any(AbortSignal),
    )
  })

  it('filters oversized or unknown third-party projections from session/list', async () => {
    const rawSessions = [
      {
        id: 's1',
        title: 'Session 1',
        projections: {
          asOfSeq: 1,
          values: {
            permissions: { currentValue: 'default' },
            remoteStatusKnown: true,
            codexStatus: 'idle',
            inbox: { 'next-turn': [] },
            agentTeam: ['lead', 'helper'],
            turnOutline: 'x'.repeat(5000), // whitelist key > 4KB, kept!
            imageLimits: { maxBytes: 1024 },
            turn: { id: 'turn-1' },
            turnState: 'running',
            model: 'gpt-5',
            status: 'active',
            activeTurnId: 'turn-1',
            smallUnknown: { data: 'third-party' }, // unknown key <= 4KB, kept!
            contextLens: 'x'.repeat(100 * 1024), // unknown key > 4KB, dropped!
            oversizedPlugin: { data: 'y'.repeat(5000) }, // unknown key > 4KB, dropped!
          },
        },
      },
    ]
    const dispatch = vi.fn(async () => ({ ok: true as const, value: { items: rawSessions } }))
    const bridge = new HarnessRemoteBridge(gateway({ dispatch }), vi.fn(async () => undefined))

    const result = await bridge.call({ endpoint: 'session/list', payload: { args: {} } })
    expect(result).toMatchObject({
      ok: true,
      value: {
        items: [
          {
            id: 's1',
            projections: {
              asOfSeq: 1,
              values: {
                permissions: { currentValue: 'default' },
                remoteStatusKnown: true,
                codexStatus: 'idle',
                inbox: { 'next-turn': [] },
                agentTeam: ['lead', 'helper'],
                turnOutline: 'x'.repeat(5000),
                imageLimits: { maxBytes: 1024 },
                turn: { id: 'turn-1' },
                turnState: 'running',
                model: 'gpt-5',
                status: 'active',
                activeTurnId: 'turn-1',
                smallUnknown: { data: 'third-party' },
              },
            },
          },
        ],
      },
    })
    const filteredSession = (result as { ok: boolean; value: { items: Array<{ projections: { values: Record<string, unknown> } }> } }).value.items[0]
    expect(filteredSession.projections.values.contextLens).toBeUndefined()
    expect(filteredSession.projections.values.oversizedPlugin).toBeUndefined()
    expect(filteredSession.projections.values.smallUnknown).toEqual({ data: 'third-party' })
    expect(filteredSession.projections.values.turnOutline).toBe('x'.repeat(5000))

    // Also verify direct array format
    dispatch.mockResolvedValueOnce({ ok: true as const, value: rawSessions as any })
    const arrayResult = await bridge.call({ endpoint: 'session/list', payload: { args: {} } })
    const arraySession = (arrayResult as { ok: boolean; value: Array<{ projections: { values: Record<string, unknown> } }> }).value[0]
    expect(arraySession.projections.values.contextLens).toBeUndefined()
    expect(arraySession.projections.values.oversizedPlugin).toBeUndefined()
    expect(arraySession.projections.values.smallUnknown).toEqual({ data: 'third-party' })
    expect(arraySession.projections.values.turnOutline).toBe('x'.repeat(5000))
  })

  it('prunes session catalog projections on list and search without changing detail responses', async () => {
    const session = { id: 's1', projections: { asOfSeq: 1, values: {
      permissions: { currentValue: 'default' },
      contextLens: '界'.repeat(2_000), // UTF-8 bytes, rather than JS string length.
    } } }
    await runScenarios(['session/list', 'session/search'].flatMap(endpoint => [
      { name: `${endpoint}: items`, value: { items: [session], nextCursor: 'next' } },
      { name: `${endpoint}: sessions`, value: { sessions: [session], nextCursor: 'next' } },
      { name: `${endpoint}: array`, value: [session] },
    ].map(({ name, value }) => ({ name, run: async () => {
      const dispatch = vi.fn(async () => ({ ok: true as const, value }))
      const bridge = new HarnessRemoteBridge(gateway({ dispatch }), vi.fn())
      const result = await bridge.call({ endpoint, payload: { args: {} } })
      const text = JSON.stringify(result)
      expect(text).not.toContain('contextLens')
      expect(text).toContain('permissions')
      if (!Array.isArray(value)) expect(text).toContain('nextCursor')
      expect(session.projections.values.contextLens).toHaveLength(2_000)
    } }))))
    const original = { ok: true as const, value: session }
    const bridge = new HarnessRemoteBridge(gateway({ dispatch: vi.fn(async () => original) }), vi.fn())
    await expect(bridge.call({ endpoint: 'session/projections', payload: { args: {} } })).resolves.toEqual(original)
  })

  it('keeps an oversized session catalogue listable by dropping non-root rows and lifting projected titles', async () => {
    const row = (index: number, extra: Record<string, unknown> = {}) => ({
      sessionId: `s${index}`,
      updatedAt: index,
      projections: { asOfSeq: 1, values: { title: `Titled ${index}` } },
      ...extra,
    })
    await runScenarios(['subagent rows dropped', 'roots over budget', 'within budget', 'search rows'].map(name => ({ name, run: async () => {
      const rows = name === 'within budget'
        ? [row(1), row(2, { parentSessionId: 's1' })]
        : name === 'subagent rows dropped'
          ? Array.from({ length: 2_100 }, (_, index) => index < 2_000 ? row(index) : row(index, { parentSessionId: 's0' }))
          : Array.from({ length: 2_100 }, (_, index) => row(index, name === 'roots over budget' ? {} : { parentSessionId: 's0' }))
      const endpoint = name === 'search rows' ? 'session/search' : 'session/list'
      const dispatch = vi.fn(async () => ({ ok: true as const, value: { items: rows } }))
      const bridge = new HarnessRemoteBridge(gateway({ dispatch }), vi.fn())
      const result = await bridge.call({ endpoint, payload: { args: {} } }) as {
        ok: true
        value: { items: Array<{ sessionId: string; title?: string; parentSessionId?: string }> }
      }
      const items = result.value.items
      if (name === 'subagent rows dropped') {
        expect(items).toHaveLength(2_000)
        expect(items.some(item => item.parentSessionId !== undefined)).toBe(false)
      }
      if (name === 'roots over budget') {
        expect(items).toHaveLength(2_048)
        expect(items[0]!.title).toBe('Titled 2099')
      }
      if (name === 'within budget') {
        expect(items).toHaveLength(2)
        expect(items.some(item => item.parentSessionId !== undefined)).toBe(true)
      }
      if (name === 'search rows') {
        expect(items).toHaveLength(2_100)
        return
      }
      expect(items.every(item => typeof item.title === 'string' && item.title !== '')).toBe(true)
    } })))
  })

  it('forwards only approved translation calls and preserves native outcomes', async () => {
    await runScenarios(['cotTranslation/limits', 'cotTranslation/translate'].flatMap(endpoint => [
      { ok: true as const, value: { text: 'translated' } },
      { ok: false as const, error: { code: 'gateway/lookup-not-found', message: 'Unavailable', details: {} } },
    ].map(outcome => ({ name: `${endpoint}/${outcome.ok ? 'success' : 'unavailable'}`, run: async () => {
      const dispatch = vi.fn(async () => outcome)
      const open = vi.fn()
      const bridge = new HarnessRemoteBridge(gateway({ dispatch, open }), vi.fn())
      const payload = { args: endpoint.endsWith('/limits') ? {} : { text: 'hello' } }
      await expect(bridge.call({ endpoint, payload })).resolves.toEqual(outcome)
      expect(dispatch).toHaveBeenCalledTimes(1)
      expect(dispatch).toHaveBeenCalledWith(endpoint, payload, expect.any(AbortSignal))
      await expect(bridge.openStream({ streamId: 'translation', endpoint, payload }))
        .rejects.toMatchObject({ code: 'METHOD_NOT_ALLOWED' })
      expect(open).not.toHaveBeenCalled()
      dispatch.mockClear()
      for (const rejected of ['cotTranslation/arbitrary', 'cotTranslation/translateExtra', 'otherPlugin/translate']) {
        await expect(bridge.call({ endpoint: rejected, payload })).rejects.toMatchObject({ code: 'METHOD_NOT_ALLOWED' })
      }
      expect(dispatch).not.toHaveBeenCalled()
    } }))))
  })

  it('keeps blocking deadline and read-only Computer Use endpoints on their declared carriers', async () => {
    const dispatch = vi.fn(async () => ({ ok: true as const, value: true }))
    const open = vi.fn(async () => (async function* () { yield { held: true } })())
    const bridge = new HarnessRemoteBridge(gateway({ dispatch, open }), vi.fn(async () => undefined))
    const deadline = { agentId: 'a', id: 't' }
    const cases = [
      ['userQuestions/watchTimeout', deadline, 'stream'],
      ['userQuestions/holdTimeout', deadline, 'call'],
      ['cuaAccess/sessionApps', { sessionId: 'a' }, 'stream'],
      ['cuaAccess/sessionAppIcon', { sessionId: 'a', id: 'app' }, 'call'],
      ['cuaAccess/previewAvailable', {}, 'call'],
      ['cuaAccess/animationsAvailable', {}, 'call'],
      ['cuaAccess/requestPermission', {}, 'deny'],
      ['cuaAccess/setSystemInputBlocked', { blocked: false }, 'deny'],
      ['cuaAccess/enablePersistentPtc', {}, 'deny'],
      ['appCast/open', {}, 'deny'],
    ] as const
    await runScenarios(cases.map(([endpoint, args, mode]) => ({ name: endpoint, run: async () => {
      dispatch.mockClear()
      open.mockClear()
      const payload = { args }
      const call = bridge.call({ endpoint, payload })
      if (mode === 'call') {
        await expect(call).resolves.toMatchObject({ ok: true })
        expect(dispatch).toHaveBeenCalledWith(endpoint, payload, expect.any(AbortSignal))
      } else {
        await expect(call).rejects.toMatchObject({ code: 'METHOD_NOT_ALLOWED' })
        expect(dispatch).not.toHaveBeenCalled()
      }
      const stream = bridge.openStream({ streamId: endpoint, endpoint, payload })
      if (mode === 'stream') {
        await expect(stream).resolves.toMatchObject({ opened: true })
        expect(open).toHaveBeenCalledWith(endpoint, payload, expect.any(AbortSignal))
      } else {
        await expect(stream).rejects.toMatchObject({ code: 'METHOD_NOT_ALLOWED' })
        expect(open).not.toHaveBeenCalled()
      }
    } })))
    await bridge.closeAll()
  })

  it('delegates session-wide CUA grants to local owners and still forwards the timed introduction', async () => {
    const dispatch = vi.fn(async () => ({ ok: true as const }))
    const open = async () => (async function* () {
      yield { type: 'ready', clientId: 'owner' }
      for (const id of ['cua-app-access', 'cua-system-input', 'cua-first-use']) {
        yield { type: 'waterfall', event: 'user-questions/request', eventId: id, agentId: 's',
          request: { questions: [{ id }], timeout: { id: 'deadline' } } }
      }
    })()
    const publish = vi.fn(async () => undefined)
    const bridge = new HarnessRemoteBridge(gateway({ dispatch, open }), publish)
    await bridge.openStream({ streamId: 'events', endpoint: '$events', payload: { args: {} } })
    await vi.waitFor(() => expect(publish).toHaveBeenCalledWith('harness.remote.stream.closed', { streamId: 'events', reason: 'completed' }))
    expect(dispatch).toHaveBeenCalledTimes(2)
    for (const eventId of ['cua-app-access', 'cua-system-input']) {
      expect(dispatch).toHaveBeenCalledWith('$events/result', {
        args: { clientId: 'owner', eventId, outcome: { kind: 'next' } },
      }, expect.any(AbortSignal))
    }
    expect(publish).toHaveBeenCalledTimes(3)
    expect(publish).toHaveBeenNthCalledWith(2, 'harness.remote.frame', expect.objectContaining({
      value: expect.objectContaining({ eventId: 'cua-first-use' }),
    }))
  })

  it('forwards the DSH 0.3 device and subagent endpoints with strict call-vs-stream separation', async () => {
    const dispatch = vi.fn(async () => ({ ok: true as const, value: { accepted: true } }))
    const open = vi.fn(async () => (async function* () { yield { recognition: 'recognized' } })())
    const publish = vi.fn(async () => undefined)
    const bridge = new HarnessRemoteBridge(gateway({ dispatch, open }), publish)
    for (const [endpoint, args] of [
      ['subagents/interruptByUser', { childSessionId: 'child-1' }],
      ['deviceHub/list', {}],
      ['deviceHub/requestLogout', { deviceId: 'device-1' }],
    ] as const) {
      const payload = { args }
      await expect(bridge.call({ endpoint, payload })).resolves.toMatchObject({ ok: true })
      expect(dispatch).toHaveBeenLastCalledWith(endpoint, payload, expect.any(AbortSignal))
      if (endpoint.startsWith('deviceHub/')) {
        await expect(bridge.openStream({ streamId: `unary-${endpoint}`, endpoint, payload }))
          .rejects.toMatchObject({ code: 'METHOD_NOT_ALLOWED' })
      }
    }
    expect(open).not.toHaveBeenCalled()

    const payload = { args: {} }
    await expect(bridge.openStream({ streamId: 'presence-1', endpoint: 'deviceHub/presence', payload }))
      .resolves.toEqual({ opened: true, streamId: 'presence-1' })
    expect(open).toHaveBeenCalledWith('deviceHub/presence', payload, expect.any(AbortSignal))
    await vi.waitFor(() => expect(publish).toHaveBeenCalledWith('harness.remote.stream.closed', {
      streamId: 'presence-1',
      reason: 'completed',
    }))
    dispatch.mockClear()
    await expect(bridge.call({ endpoint: 'deviceHub/presence', payload })).rejects.toMatchObject({ code: 'METHOD_NOT_ALLOWED' })
    await expect(bridge.call({ endpoint: 'deviceHub/arbitrary', payload })).rejects.toMatchObject({ code: 'METHOD_NOT_ALLOWED' })
    expect(dispatch).not.toHaveBeenCalled()
  })

  it('forwards only approved speech calls and streams with strict call-vs-stream separation', async () => {
    const unaryEndpoints = [
      'speech/catalog',
      'speech/transcribe',
      'speech/prepare',
      'speech/configure',
      'speech/cancelPreparation',
    ] as const
    await runScenarios([
      ...unaryEndpoints.flatMap(endpoint => [
        { ok: true as const, value: { status: 'ok' } },
        { ok: false as const, error: { code: 'gateway/lookup-not-found', message: 'Unavailable', details: {} } },
      ].map(outcome => ({
        name: `${endpoint}/${outcome.ok ? 'success' : 'unavailable'}`,
        run: async () => {
          const dispatch = vi.fn(async () => outcome)
          const open = vi.fn()
          const bridge = new HarnessRemoteBridge(gateway({ dispatch, open }), vi.fn())
          const payload = endpoint === 'speech/transcribe'
            ? { args: { request: { audioBase64: 'UklGRg==' } } }
            : endpoint === 'speech/prepare'
              ? { args: { providerId: 'sensevoice' } }
              : { args: {} }
          await expect(bridge.call({ endpoint, payload })).resolves.toEqual(outcome)
          expect(dispatch).toHaveBeenCalledTimes(1)
          expect(dispatch).toHaveBeenCalledWith(endpoint, payload, expect.any(AbortSignal))
          await expect(bridge.openStream({ streamId: 'speech-unary', endpoint, payload }))
            .rejects.toMatchObject({ code: 'METHOD_NOT_ALLOWED' })
          expect(open).not.toHaveBeenCalled()
        },
      }))),
      {
        name: 'speech/follow stream only',
        run: async () => {
          const publish = vi.fn(async () => undefined)
          const open = vi.fn(async () => (async function* () { yield { status: 'ready' } })())
          const dispatch = vi.fn()
          const bridge = new HarnessRemoteBridge(gateway({ dispatch, open }), publish)
          const payload = { args: {} }
          await expect(bridge.openStream({ streamId: 'speech-follow-1', endpoint: 'speech/follow', payload }))
            .resolves.toEqual({ opened: true, streamId: 'speech-follow-1' })
          expect(open).toHaveBeenCalledWith('speech/follow', payload, expect.any(AbortSignal))
          await vi.waitFor(() => expect(publish).toHaveBeenCalledWith('harness.remote.stream.closed', {
            streamId: 'speech-follow-1',
            reason: 'completed',
          }))
          expect(publish).toHaveBeenCalledWith('harness.remote.frame', {
            streamId: 'speech-follow-1',
            hasValue: true,
            value: { status: 'ready' },
          })
          await expect(bridge.call({ endpoint: 'speech/follow', payload })).rejects.toMatchObject({ code: 'METHOD_NOT_ALLOWED' })
          expect(dispatch).not.toHaveBeenCalled()
        },
      },
      {
        name: 'rejects unapproved speech endpoints in call and stream',
        run: async () => {
          const dispatch = vi.fn()
          const open = vi.fn()
          const bridge = new HarnessRemoteBridge(gateway({ dispatch, open }), vi.fn())
          const payload = { args: {} }
          for (const rejected of ['speech/arbitrary', 'speech/prepareExtra']) {
            await expect(bridge.call({ endpoint: rejected, payload })).rejects.toMatchObject({ code: 'METHOD_NOT_ALLOWED' })
            await expect(bridge.openStream({ streamId: 'speech-rejected', endpoint: rejected, payload }))
              .rejects.toMatchObject({ code: 'METHOD_NOT_ALLOWED' })
          }
          expect(dispatch).not.toHaveBeenCalled()
          expect(open).not.toHaveBeenCalled()
        },
      },
      {
        name: 'dispatches chunked transfer commit for speech/transcribe and rejects speech/follow transfer',
        run: async () => {
          const dispatch = vi.fn(async () => ({ ok: true as const, value: { text: 'hello' } }))
          const bridge = new HarnessRemoteBridge(gateway({ dispatch }), vi.fn())
          const transferId = '00000000-0000-4000-8000-000000000001'
          const payload = { args: { request: { audioBase64: 'UklGRg==' } } }
          const bytes = new TextEncoder().encode(JSON.stringify({
            endpoint: 'speech/transcribe',
            payload,
          }))
          expect(bridge.openTransfer({ transferId, totalBytes: bytes.byteLength, totalChunks: 1 }))
            .toEqual({ opened: true, transferId })
          expect(bridge.appendTransfer({ transferId, index: 0, data: Buffer.from(bytes).toString('base64') }))
            .toEqual({ accepted: true, transferId, index: 0 })
          await expect(bridge.commitTransfer({ transferId })).resolves.toEqual({
            kind: 'inline',
            response: { ok: true, value: { text: 'hello' } },
          })
          expect(dispatch).toHaveBeenCalledTimes(1)
          expect(dispatch).toHaveBeenCalledWith('speech/transcribe', payload, expect.any(AbortSignal))

          const followTransferId = '00000000-0000-4000-8000-000000000002'
          const followBytes = new TextEncoder().encode(JSON.stringify({
            endpoint: 'speech/follow',
            payload: { args: {} },
          }))
          bridge.openTransfer({ transferId: followTransferId, totalBytes: followBytes.byteLength, totalChunks: 1 })
          bridge.appendTransfer({ transferId: followTransferId, index: 0, data: Buffer.from(followBytes).toString('base64') })
          await expect(bridge.commitTransfer({ transferId: followTransferId })).rejects.toMatchObject({ code: 'METHOD_NOT_ALLOWED' })
          expect(dispatch).toHaveBeenCalledTimes(1)
        },
      },
    ])
  })

  it('applies a 3-minute call timeout to speech/transcribe, keeps 60s for other speech endpoints, and aborts in-flight calls on closeAll', async () => {
    await runScenarios([
      {
        name: 'speech/transcribe aborts at 180_000ms',
        endpoint: 'speech/transcribe',
        payload: { args: { request: { audioBase64: 'UklGRg==' } } },
        timeoutMs: 180_000,
      },
      {
        name: 'speech/prepare aborts at 60_000ms',
        endpoint: 'speech/prepare',
        payload: { args: { providerId: 'sensevoice' } },
        timeoutMs: 60_000,
      },
      {
        name: 'speech/catalog aborts at 60_000ms',
        endpoint: 'speech/catalog',
        payload: { args: {} },
        timeoutMs: 60_000,
      },
      {
        name: 'speech/transcribe clears timer on early completion',
        endpoint: 'speech/transcribe',
        payload: { args: { request: { audioBase64: 'UklGRg==' } } },
        immediate: true,
      },
      {
        name: 'closeAll aborts in-flight speech/transcribe unary call and clears its timer',
        endpoint: 'speech/transcribe',
        payload: { args: { request: { audioBase64: 'UklGRg==' } } },
        closeAll: true,
      },
    ].map(scenario => ({
      name: scenario.name,
      run: async () => {
        vi.useFakeTimers()
        try {
          if (scenario.immediate) {
            const dispatch = vi.fn(async () => ({ ok: true as const, value: { text: 'hello' } }))
            const bridge = new HarnessRemoteBridge(gateway({ dispatch }), vi.fn())
            await expect(bridge.call({ endpoint: scenario.endpoint, payload: scenario.payload }))
              .resolves.toEqual({ ok: true, value: { text: 'hello' } })
            expect(vi.getTimerCount()).toBe(0)
            return
          }
          let capturedSignal: AbortSignal | undefined
          let resolveDispatch!: (value: { ok: true; value: { text: string } }) => void
          let rejectDispatch!: (reason?: unknown) => void
          let markDispatched!: () => void
          const dispatched = new Promise<void>(resolve => { markDispatched = resolve })
          const dispatch = vi.fn((_endpoint: string, _payload: unknown, signal: AbortSignal) => {
            capturedSignal = signal
            markDispatched()
            return new Promise<{ ok: true; value: { text: string } }>((resolve, reject) => {
              resolveDispatch = resolve
              rejectDispatch = reject
            })
          })
          const bridge = new HarnessRemoteBridge(gateway({ dispatch }), vi.fn())
          const callPromise = bridge.call({ endpoint: scenario.endpoint, payload: scenario.payload })
          await dispatched
          if (scenario.closeAll) {
            expect(capturedSignal?.aborted).toBe(false)
            capturedSignal?.addEventListener('abort', () => {
              rejectDispatch(new DOMException('Aborted', 'AbortError'))
            }, { once: true })
            const settled = expect(callPromise).rejects.toMatchObject({ name: 'AbortError' })
            await bridge.closeAll('peer-disconnected')
            expect(capturedSignal?.aborted).toBe(true)
            expect(capturedSignal?.reason).toBe('peer-disconnected')
            await settled
            expect(vi.getTimerCount()).toBe(0)
            return
          }
          if (scenario.timeoutMs === 180_000) {
            await vi.advanceTimersByTimeAsync(60_000)
            expect(capturedSignal?.aborted).toBe(false)
            await vi.advanceTimersByTimeAsync(119_999)
            expect(capturedSignal?.aborted).toBe(false)
            await vi.advanceTimersByTimeAsync(1)
          } else {
            await vi.advanceTimersByTimeAsync(59_999)
            expect(capturedSignal?.aborted).toBe(false)
            await vi.advanceTimersByTimeAsync(1)
          }
          expect(capturedSignal?.aborted).toBe(true)
          expect((capturedSignal?.reason as Error | undefined)?.name).toBe('TimeoutError')
          resolveDispatch({ ok: true, value: { text: 'hello' } })
          await callPromise
          expect(vi.getTimerCount()).toBe(0)
        } finally {
          vi.useRealTimers()
        }
      },
    })))
  })

  it('forwards only the fixed alpha Gateway endpoint allowlist', async () => {
    const dispatch = vi.fn(async () => ({ ok: true as const, value: [{ id: 'session-1' }] }))
    const bridge = new HarnessRemoteBridge(gateway({ dispatch }), vi.fn(async () => undefined))

    await expect(bridge.call({ endpoint: 'session/list', payload: { args: {} } })).resolves.toEqual({
      ok: true,
      value: [{ id: 'session-1' }],
    })
    await expect(bridge.call({ endpoint: 'session/canOpenWorkspacePath', payload: { args: {} } })).resolves.toEqual({
      ok: true,
      value: true,
    })
    expect(dispatch).toHaveBeenCalledWith('session/list', { args: {} }, expect.any(AbortSignal))

    await expect(bridge.call({ endpoint: 'directoryPicker/pick', payload: { args: {} } }))
      .rejects.toMatchObject({ code: 'METHOD_NOT_ALLOWED' })
    await expect(bridge.call({ endpoint: 'session/openWorkspacePath', payload: { args: {} } }))
      .rejects.toMatchObject({ code: 'METHOD_NOT_ALLOWED' })
    await expect(bridge.call({ endpoint: 'settings/openConfigFile', payload: { args: {} } }))
      .rejects.toBeInstanceOf(RpcError)
    await expect(bridge.call({ endpoint: 'permissionPresets/catalog', payload: { args: {} } })).resolves.toMatchObject({ ok: true })
    expect(dispatch).toHaveBeenCalledWith('permissionPresets/catalog', { args: {} }, expect.any(AbortSignal))
    await expect(bridge.call({ endpoint: 'permissionPresets/select', payload: { args: {} } })).rejects.toMatchObject({ code: 'METHOD_NOT_ALLOWED' })
    expect(dispatch).toHaveBeenCalledTimes(2)
    for (const endpoint of ['session/projections', 'models/catalog', 'workspace/pinSession', 'workspace/unpinSession', 'userQuestions/answer', 'claudeCodeMods/pressBand', 'schedule/list', 'schedule/catalog']) {
      const payload = { args: { request: { sessionId: 'session-1' } } }
      await expect(bridge.call({ endpoint, payload })).resolves.toMatchObject({ ok: true })
      expect(dispatch).toHaveBeenLastCalledWith(endpoint, payload, expect.any(AbortSignal))
    }
    // Creating a reminder never reaches the native gateway: the Host schedule
    // service owns it, and a Host without that service answers explicitly.
    await expect(bridge.call({ endpoint: 'schedule/create', payload: { args: { request: { sessionId: 'session-1' } } } }))
      .resolves.toMatchObject({ ok: false, error: { code: 'FEATURE_NOT_SUPPORTED' } })
    for (const endpoint of ['schedule/arbitrary', 'schedule/updateAll']) {
      await expect(bridge.call({ endpoint, payload: { args: {} } })).rejects.toMatchObject({ code: 'METHOD_NOT_ALLOWED' })
    }
  })

  it('creates reminders through the Host schedule service and reports its refusals', async () => {
    const record = {
      id: 'task-1', kind: 'daily', title: 'A', prompt: 'B',
      time: '09:00:00.000', timeZone: 'UTC', scheduledAt: '2026-11-05T01:00:00.000Z',
    }
    const create = vi.fn(async () => record)
    const payload = {
      args: { request: { sessionId: 'session-1', title: 'A', prompt: 'B', daily: { time: '09:00:00.000', time_zone: 'UTC' } } },
    }
    const build = (schedule?: { create: (sessionId: string, request: unknown, signal?: AbortSignal) => Promise<unknown> }) =>
      new HarnessRemoteBridge(
        gateway({ dispatch: vi.fn() }), vi.fn(), undefined, undefined, undefined, undefined, undefined, schedule,
      )

    const withService = build({ create })
    await expect(withService.call({ endpoint: 'schedule/create', payload })).resolves.toEqual({ ok: true, value: record })
    expect(create).toHaveBeenCalledWith(
      'session-1',
      { title: 'A', prompt: 'B', daily: { time: '09:00:00.000', time_zone: 'UTC' } },
      expect.any(AbortSignal),
    )

    // Host compositions that omit the reminder service stay explicit.
    const withoutService = build()
    await expect(withoutService.call({ endpoint: 'schedule/create', payload }))
      .resolves.toMatchObject({ ok: false, error: { code: 'FEATURE_NOT_SUPPORTED' } })

    // Exactly one selector is required, and the request is validated before delegation.
    await expect(withService.call({
      endpoint: 'schedule/create',
      payload: { args: { request: { sessionId: 'session-1', title: 'A', prompt: 'B' } } },
    })).resolves.toMatchObject({ ok: false, error: { code: 'invalid_selector' } })
    await expect(withService.call({
      endpoint: 'schedule/create',
      payload: { args: { request: {
        sessionId: 'session-1', title: 'A', prompt: 'B',
        every_seconds: 3600, daily: { time: '09:00:00.000', time_zone: 'UTC' },
      } } },
    })).resolves.toMatchObject({ ok: false, error: { code: 'invalid_selector' } })
    await expect(withService.call({
      endpoint: 'schedule/create',
      payload: { args: { request: { sessionId: 'session-1', title: '', prompt: 'B', every_seconds: 3600 } } },
    })).resolves.toMatchObject({ ok: false, error: { code: 'invalid_rule' } })

    // A Host refusal keeps its published code instead of collapsing into a transport error.
    const refusing = build({ create: vi.fn(async () => { throw Object.assign(new Error('delegated child owns this session'), { code: 'subagent_session' }) }) })
    await expect(refusing.call({ endpoint: 'schedule/create', payload }))
      .resolves.toMatchObject({ ok: false, error: { code: 'subagent_session' } })

    // Internal faults must not leak their message or arbitrary code to the wire.
    const leaking = build({ create: vi.fn(async () => {
      throw Object.assign(new Error('cannot write /private/schedule.db'), { code: 'EACCES' })
    }) })
    const leaked = await leaking.call({ endpoint: 'schedule/create', payload })
    expect(leaked).toMatchObject({ ok: false, error: { code: 'FAILED' } })
    expect(JSON.stringify(leaked)).not.toContain('/private/schedule.db')

    // Malformed rules are rejected before the Host service sees them.
    for (const request of [
      { sessionId: 's', title: 'A', prompt: 'B', daily: { time: 'not-a-time', time_zone: 'UTC' } },
      { sessionId: 's', title: 'A', prompt: 'B', weekly: { time: '09:00', time_zone: 'UTC', weekdays: [1, 1] } },
      { sessionId: 's', title: '   ', prompt: 'B', every_seconds: 3600 },
    ]) {
      await expect(withService.call({ endpoint: 'schedule/create', payload: { args: { request } } }))
        .resolves.toMatchObject({ ok: false, error: { code: 'invalid_rule' } })
    }
  })

  it('preserves official schedule management requests, conflicts and missing-task results', async () => {
    await runScenarios([
      { endpoint: 'schedule/history', request: { sessionId: 'session-1', id: 'task-1', limit: 20, before: 'message-1' }, value: { id: 'task-1', records: [], earlierRecordsUnavailable: false, earlierRecordsPruned: false, retention: { days: 30, records: 100 } } },
      { endpoint: 'schedule/update', request: { sessionId: 'session-1', id: 'task-1', expected: { id: 'task-1', kind: 'at', title: 'Old', prompt: 'Check build', scheduledAt: '2026-10-23T00:00:00.000Z' }, title: 'New' }, value: { id: 'task-1', updated: false, code: 'schedule_conflict' } },
      { endpoint: 'schedule/edit', request: { id: 'task-1', action: 'update', patch: { active: false }, expectedUpdatedAt: null }, value: { id: 'task-1', code: 'schedule_conflict' } },
      { endpoint: 'schedule/delete', request: { sessionId: 'session-1', id: 'task-1' }, value: { id: 'task-1', deleted: false, code: 'schedule_not_found' } },
    ].map(({ endpoint, request, value }) => ({
      name: endpoint,
      run: async () => {
        const result = { ok: true as const, value }
        const dispatch = vi.fn(async () => result)
        const bridge = new HarnessRemoteBridge(gateway({ dispatch }), vi.fn(async () => undefined))
        const payload = { args: { request } }
        await expect(bridge.call({ endpoint, payload })).resolves.toEqual(result)
        expect(dispatch).toHaveBeenCalledTimes(1)
        expect(dispatch).toHaveBeenCalledWith(endpoint, payload, expect.any(AbortSignal))
      },
    })))
  })

  it('forwards the background-job roster and observation streams', async () => {
    await runScenarios(['job/list', 'job/follow'].map(endpoint => ({
      name: endpoint,
      run: async () => {
        const open = vi.fn(async () => (async function* () { yield { type: 'rows', jobs: [] } })())
        const publish = vi.fn(async () => undefined)
        const bridge = new HarnessRemoteBridge(gateway({ open }), publish)
        const payload = { args: { request: { sessionId: 'session-1' } } }
        await bridge.openStream({ streamId: 'jobs1', endpoint, payload } )
        expect(open).toHaveBeenCalledWith(endpoint, payload, expect.any(AbortSignal))
        await vi.waitFor(() => expect(publish).toHaveBeenCalledWith('harness.remote.stream.closed', { streamId: 'jobs1', reason: 'completed' }))
        await expect(bridge.call({ endpoint: endpoint.split('/')[0] + '/arbitrary', payload })).rejects.toMatchObject({ code: 'METHOD_NOT_ALLOWED' })
      },
    })))
  })

  it('forwards the background-job kill command', async () => {
    const result = { ok: true as const, value: { outcome: 'requested' } }
    const dispatch = vi.fn(async () => result)
    const bridge = new HarnessRemoteBridge(gateway({ dispatch }), vi.fn(async () => undefined))
    const payload = { args: { request: { sessionId: 'session-1', jobId: 'job-1' } } }
    const callResult = await bridge.call({ endpoint: 'job/kill', payload })
    expect(dispatch).toHaveBeenCalledWith('job/kill', payload, expect.any(AbortSignal))
    expect(callResult).toEqual(result)
  })

  it('forwards only fixed v0.2.1 question and Mods streams', async () => {
    await runScenarios(['userQuestions/attachWait', 'claudeCodeMods/watchBand'].map(endpoint => ({
      name: endpoint,
      run: async () => {
        const open = vi.fn(async () => (async function* () { yield { remainingMs: 1000 } })())
        const publish = vi.fn(async () => undefined)
        const bridge = new HarnessRemoteBridge(gateway({ open }), publish)
        const payload = { args: { agentId: 's1', callId: 'c1' } }
        await bridge.openStream({ streamId: 'claim1', endpoint, payload })
        expect(open).toHaveBeenCalledWith(endpoint, payload, expect.any(AbortSignal))
        await vi.waitFor(() => expect(publish).toHaveBeenCalledWith('harness.remote.stream.closed', { streamId: 'claim1', reason: 'completed' }))
        await expect(bridge.call({ endpoint: endpoint.split('/')[0] + '/arbitrary', payload })).rejects.toMatchObject({ code: 'METHOD_NOT_ALLOWED' })
      },
    })))
  })

  it('rejects invalid workspace creation paths before filesystem writes or native dispatch', async () => {
    await runScenarios([
      ['missing', undefined], ['blank', '  '], ['relative', 'relative/project'],
      ['root', parse(tmpdir()).root], ['NUL', join(tmpdir(), 'bad\0path')],
    ].map(([name, path]) => ({
      name: String(name),
      run: async () => {
        const dispatch = vi.fn()
        const bridge = new HarnessRemoteBridge(gateway({ dispatch }), vi.fn(async () => undefined))
        await expect(bridge.call({ endpoint: 'workspace/create', payload: { args: { request: { path } } } }))
          .rejects.toMatchObject({ code: 'INVALID_MESSAGE' })
        expect(dispatch).not.toHaveBeenCalled()
      },
    })))
  })

  it('rejects disallowed workspace paths and empty session creation', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-remote-guard-'))
    const customDshHome = join(root, 'custom-dsh-home')
    const projectDir = join(root, 'project')
    await mkdir(projectDir, { recursive: true })
    const prevDshHome = process.env.DSH_HOME
    process.env.DSH_HOME = customDshHome
    try {
      const home = homedir()
      const disallowedPaths = [
        { name: 'homedir', path: home },
        { name: 'default .dsh', path: join(home, '.dsh') },
        { name: 'default .dsh/skills', path: join(home, '.dsh', 'skills') },
        { name: 'custom DSH_HOME', path: customDshHome },
        { name: 'custom DSH_HOME child', path: join(customDshHome, 'storages') },
        ...(process.platform === 'win32' ? [] : [{ name: 'system /etc', path: '/etc' }]),
      ]
      await runScenarios([
        ...disallowedPaths.map(({ name, path }) => ({
          name: `workspace/create rejects ${name}`,
          run: async () => {
            const dispatch = vi.fn()
            const bridge = new HarnessRemoteBridge(gateway({ dispatch }), vi.fn(async () => undefined))
            await expect(bridge.call({ endpoint: 'workspace/create', payload: { args: { request: { path } } } }))
              .rejects.toMatchObject({ code: 'WORKSPACE_PATH_DENIED' })
            expect(dispatch).not.toHaveBeenCalled()
          },
        })),
        ...[
          { name: 'empty request', request: {} },
          { name: 'blank workspaceId', request: { workspaceId: '   ' } },
          { name: 'blank cwd', request: { cwd: '   ' } },
          { name: 'relative cwd', request: { cwd: 'relative/project' } },
          { name: 'root cwd', request: { cwd: parse(tmpdir()).root } },
        ].map(({ name, request }) => ({
          name: `session/create rejects ${name}`,
          run: async () => {
            const dispatch = vi.fn()
            const bridge = new HarnessRemoteBridge(gateway({ dispatch }), vi.fn(async () => undefined))
            await expect(bridge.call({ endpoint: 'session/create', payload: { args: { request } } }))
              .rejects.toMatchObject({ code: 'INVALID_MESSAGE' })
            expect(dispatch).not.toHaveBeenCalled()
          },
        })),
        ...disallowedPaths.map(({ name, path }) => ({
          name: `session/create rejects disallowed cwd (${name})`,
          run: async () => {
            const dispatch = vi.fn()
            const bridge = new HarnessRemoteBridge(gateway({ dispatch }), vi.fn(async () => undefined))
            await expect(bridge.call({ endpoint: 'session/create', payload: { args: { request: { cwd: path } } } }))
              .rejects.toMatchObject({ code: 'WORKSPACE_PATH_DENIED' })
            expect(dispatch).not.toHaveBeenCalled()
          },
        })),
        {
          name: 'session/create forwards valid workspaceId and valid cwd',
          run: async () => {
            const dispatch = vi.fn(async () => ({ ok: true as const, value: { sessionId: 's-1' } }))
            const bridge = new HarnessRemoteBridge(gateway({ dispatch }), vi.fn(async () => undefined))
            await expect(bridge.call({
              endpoint: 'session/create',
              payload: { args: { request: { workspaceId: 'ws-1' } } },
            })).resolves.toEqual({ ok: true, value: { sessionId: 's-1' } })
            await expect(bridge.call({
              endpoint: 'session/create',
              payload: { args: { request: { cwd: projectDir } } },
            })).resolves.toEqual({ ok: true, value: { sessionId: 's-1' } })
            expect(dispatch).toHaveBeenCalledTimes(2)
          },
        },
      ])
    } finally {
      if (prevDshHome === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = prevDshHome
      await rm(root, { recursive: true, force: true })
    }
  })

  it('creates missing Host folders before forwarding workspace/create', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-remote-workspace-create-'))
    // Windows normalizes trailing spaces; use an ordinary spaced name there.
    const name = process.platform === 'win32' ? 'admin folder' : 'admin '
    const folder = join(root, 'MarcoAgent', name)
    const dispatch = vi.fn(async (endpoint: string, payload: { args: Record<string, unknown> }) => {
      expect(endpoint).toBe('workspace/create')
      expect(payload.args).toEqual({ request: { path: folder } })
      const resolved = await realpath(folder)
      expect(resolved.endsWith(name)).toBe(true)
      return {
        ok: true as const,
        value: {
          workspace: {
            workspaceId: 'ws-admin',
            path: folder,
            title: 'admin',
            sessionIds: [],
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          },
          created: true,
        },
      }
    })
    const bridge = new HarnessRemoteBridge(gateway({ dispatch }), vi.fn(async () => undefined))
    try {
      await expect(bridge.call({
        endpoint: 'workspace/create',
        payload: { args: { request: { path: folder } } },
      })).resolves.toMatchObject({
        ok: true,
        value: { workspace: { workspaceId: 'ws-admin' }, created: true },
      })
      expect(dispatch).toHaveBeenCalledTimes(1)
      // Registration failure must not delete directories on the Host.
      dispatch.mockResolvedValueOnce({ ok: false, error: { code: 'FAILED' } } as never)
      await expect(bridge.call({ endpoint: 'workspace/create', payload: { args: { request: { path: folder } } } }))
        .resolves.toMatchObject({ ok: false })
      expect((await stat(folder)).isDirectory()).toBe(true)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('creates exactly one child directory without registering a workspace', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-picker-'))
    const dispatch = vi.fn()
    const bridge = new HarnessRemoteBridge(gateway({ dispatch }), vi.fn(async () => undefined))
    const create = (path: string, name: string) => bridge.call({
      endpoint: 'directoryPicker/createDirectory', payload: { args: { path, name } },
    })
    try {
      const result = await create(root, 'project')
      expect(result.ok).toBe(true)
      if (!result.ok || typeof result.value !== 'string') throw new Error('Expected a directory path')
      expect((await stat(result.value)).isDirectory()).toBe(true)
      await expect(create(result.value, 'nested')).resolves.toEqual({ ok: true, value: join(result.value, 'nested') })
      await expect(create(root, 'project')).rejects.toMatchObject({ code: 'ALREADY_EXISTS' })
      for (const name of ['', '.', '..', 'a/b', 'a\\b', 'bad\0name']) {
        await expect(create(root, name)).rejects.toMatchObject({ code: 'INVALID_MESSAGE' })
      }
      await expect(create('relative', 'child')).rejects.toMatchObject({ code: 'INVALID_MESSAGE' })
      await expect(create(join(root, 'missing'), 'child')).rejects.toMatchObject({ code: 'DIRECTORY_CREATE_FAILED' })
      expect(dispatch).not.toHaveBeenCalled()
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('falls back to Host directory metadata for the v0.1.2-rc.1 native-only picker failure', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-remote-alpha-directory-'))
    await mkdir(join(root, 'project'))
    const dispatch = vi.fn(async (endpoint: string) => {
      if (endpoint === 'directoryPicker/list') {
        return {
          ok: false as const,
          error: {
            code: 'directory-picker/unavailable',
            message: 'directoryPicker.list needs the browse capability; the composed picker serves "native"',
            details: { capability: 'native' },
          },
        }
      }
      return { ok: true as const }
    })
    const bridge = new HarnessRemoteBridge(gateway({ dispatch }), vi.fn(async () => undefined))

    try {
      await expect(bridge.call({
        endpoint: 'directoryPicker/list',
        payload: { args: { path: root } },
      })).resolves.toMatchObject({
        ok: true,
        value: {
          path: root,
          canCreateDirectory: true,
          entries: [{ name: 'project', path: join(root, 'project') }],
        },
      })
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('selects command attachment fields for modern Host versions', async () => {
    const rows = ['0.1.5-rc.1', '0.2.0-rc.1', '0.2.0-rc.2', '0.2.1-alpha.1', '0.2.2-rc.1', '0.3.0-alpha.1'] as const
    await runScenarios(
      rows.map((row, index) => {
        const version = row
        return {
          name: scenarioName('selects the renamed command attachment field for a %s Host', row, index),
          run: async () => {
            const dispatch = vi.fn(async (_endpoint: string, payload: { args: Record<string, unknown> }) => {
              expect(payload.args).toEqual({
                agentId: 'session-1',
                line: '/goal complete',
                submittedAttachments: [],
              })
              return { ok: true as const, value: { commandId: 'cmd-0.1.5' } }
            })
            const bridge = new HarnessRemoteBridge(
              gateway({ dispatch }),
              vi.fn(async () => undefined),
              undefined,
              version,
            )

            await expect(
              bridge.call({
                endpoint: 'commands/execute',
                payload: { args: { agentId: 'session-1', line: '/goal complete', images: [] } },
              }),
            ).resolves.toEqual({ ok: true, value: { commandId: 'cmd-0.1.5' } })
            expect(dispatch).toHaveBeenCalledWith(
              'commands/execute',
              {
                args: { agentId: 'session-1', line: '/goal complete', submittedAttachments: [] },
              },
              expect.any(AbortSignal),
            )
            expect(dispatch).toHaveBeenCalledOnce()
          },
        }
      }),
    )
  })

  it('publishes alpha stream frames and an explicit terminal event', async () => {
    const publish = vi.fn(async () => undefined)
    const open = vi.fn(async () => (async function* () {
      yield { type: 'baseline', value: { items: [] } }
      yield { type: 'upsert', value: { id: 'workspace-1' } }
      yield undefined
    })())
    const bridge = new HarnessRemoteBridge(gateway({ open }), publish)

    await expect(bridge.openStream({
      streamId: 'workspace-stream-1',
      endpoint: 'workspace/follow',
      payload: { args: {} },
    })).resolves.toEqual({ opened: true, streamId: 'workspace-stream-1' })

    await vi.waitFor(() => expect(publish).toHaveBeenCalledTimes(4))
    expect(open).toHaveBeenCalledWith('workspace/follow', { args: {} }, expect.any(AbortSignal))
    expect(publish.mock.calls[0]).toEqual([
      'harness.remote.frame',
      { streamId: 'workspace-stream-1', hasValue: true, value: { type: 'baseline', value: { items: [] } } },
    ])
    expect(publish.mock.calls[2]).toEqual([
      'harness.remote.frame',
      { streamId: 'workspace-stream-1', hasValue: true },
    ])
    expect(publish.mock.calls[3]).toEqual([
      'harness.remote.stream.closed',
      { streamId: 'workspace-stream-1', reason: 'completed' },
    ])
  })

  it('closes an oversized stream frame without dropping the peer connection', async () => {
    const publish = vi.fn(async () => undefined)
    const open = vi.fn(async () => (async function* () {
      yield { type: 'event', value: 'x'.repeat(MAX_SECURE_MESSAGE_BYTES) }
    })())
    const bridge = new HarnessRemoteBridge(gateway({ open }), publish)

    await expect(bridge.openStream({
      streamId: 'oversized-stream-1',
      endpoint: '$events',
      payload: { args: {} },
    })).resolves.toEqual({ opened: true, streamId: 'oversized-stream-1' })

    await vi.waitFor(() => expect(publish).toHaveBeenCalledWith('harness.remote.stream.closed', {
      streamId: 'oversized-stream-1',
      reason: 'failed',
      failure: { code: 'internal', message: 'Request failed.', details: {} },
    }))
    expect(publish).not.toHaveBeenCalledWith('harness.remote.frame', expect.anything())
  })

  it('adds the workspace root to legacy file-change subscriptions on compatible Hosts', async () => {
    const rows = ['0.1.7-rc.1', '0.2.0-rc.1'] as const
    await runScenarios(
      rows.map((row, index) => {
        const version = row
        return {
          name: scenarioName('adds the workspace root to legacy file-change subscriptions on %s', row, index),
          run: async () => {
            const open = vi.fn(async () =>
              (async function* () {
                yield { kind: 'ready' }
              })(),
            )
            const bridge = new HarnessRemoteBridge(
              gateway({ open }),
              vi.fn(async () => undefined),
              undefined,
              version,
            )

            await expect(
              bridge.openStream({
                streamId: 'file-changes-017',
                endpoint: 'workspaceFiles/changes',
                payload: { args: { workspaceFileScopeId: 'session-1' } },
              }),
            ).resolves.toEqual({ opened: true, streamId: 'file-changes-017' })
            expect(open).toHaveBeenCalledWith(
              'workspaceFiles/changes',
              { args: { workspaceFileScopeId: 'session-1', path: '.' } },
              expect.any(AbortSignal),
            )
          },
        }
      }),
    )
  })

  it('does not add the 0.1.7 path field to legacy Hosts', async () => {
    const open = vi.fn(async () => (async function* () {
      yield { kind: 'ready' }
    })())
    const bridge = new HarnessRemoteBridge(
      gateway({ open }),
      vi.fn(async () => undefined),
      undefined,
      '0.1.6-alpha.2',
    )

    await bridge.openStream({
      streamId: 'file-changes-016',
      endpoint: 'workspaceFiles/changes',
      payload: { args: { workspaceFileScopeId: 'session-1' } },
    })
    expect(open).toHaveBeenCalledWith(
      'workspaceFiles/changes',
      { args: { workspaceFileScopeId: 'session-1' } },
      expect.any(AbortSignal),
    )
  })

  it('confines alpha.3 workspace tree requests to the session root', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-remote-tree-'))
    try {
      const root = join(directory, 'workspace')
      const outside = join(directory, 'outside')
      await Promise.all([mkdir(join(root, 'inside'), { recursive: true }), mkdir(outside)])
      const linkType = process.platform === 'win32' ? 'junction' : 'dir'
      await Promise.all([
        symlink(outside, join(root, 'external-link'), linkType),
        symlink(join(root, 'inside'), join(root, 'internal-link'), linkType),
      ])
      await runScenarios(['workspaceFiles/list', 'workspaceFiles/changes'].map(endpoint => ({
        name: endpoint,
        run: async () => {
          const dispatch = vi.fn(async () => ({ ok: true as const, value: {} }))
          const open = vi.fn(async () => (async function* () { yield { kind: 'ready' } })())
          const bridge = new HarnessRemoteBridge(gateway({ dispatch, open }), vi.fn(async () => undefined), undefined, '0.2.3-alpha.3',
            undefined, undefined, async () => root)
          const request = (path?: string) => {
            const payload = { args: { workspaceFileScopeId: 'session-1', ...(path === undefined ? {} : { path }) } }
            return endpoint === 'workspaceFiles/list'
              ? bridge.call({ endpoint, payload })
              : bridge.openStream({ endpoint, payload, streamId: path ?? 'root' })
          }
          const native = endpoint === 'workspaceFiles/list' ? dispatch : open
          try {
            await expect(request('external-link')).rejects.toMatchObject({
              code: 'WORKSPACE_PATH_DENIED', details: { reason: 'outside-root' },
            })
            expect(native).not.toHaveBeenCalled()
            await request('internal-link')
            expect(native).toHaveBeenLastCalledWith(endpoint,
              { args: { workspaceFileScopeId: 'session-1', path: 'inside' } }, expect.any(AbortSignal))
            if (endpoint === 'workspaceFiles/changes') {
              await request()
              expect(open).toHaveBeenLastCalledWith(endpoint,
                { args: { workspaceFileScopeId: 'session-1', path: '.' } }, expect.any(AbortSignal))
            }
          } finally {
            await bridge.closeAll()
          }
        },
      })))
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('nests readBytes ranges for modern Host versions', async () => {
    const rows = ['0.1.7-rc.1', '0.2.0-rc.1'] as const
    await runScenarios(
      rows.map((row, index) => {
        const version = row
        return {
          name: scenarioName('nests readBytes ranges for a %s Host', row, index),
          run: async () => {
            const dispatch = vi.fn(async () => ({ ok: true as const, value: { bytes: '' } }))
            const bridge = new HarnessRemoteBridge(
              gateway({ dispatch }),
              vi.fn(async () => undefined),
              undefined,
              version,
            )

            await bridge.call({
              endpoint: 'workspaceFiles/readBytes',
              payload: {
                args: {
                  workspaceFileScopeId: 'session-1',
                  path: '/tmp/a.bin',
                  range: { offset: 0, length: 1024 },
                },
              },
            })
            expect(dispatch).toHaveBeenCalledWith(
              'workspaceFiles/readBytes',
              {
                args: {
                  workspaceFileScopeId: 'session-1',
                  path: '/tmp/a.bin',
                  options: { range: { offset: 0, length: 1024 } },
                },
              },
              expect.any(AbortSignal),
            )
          },
        }
      }),
    )
  })

  it('keeps the legacy readBytes range shape for older Hosts', async () => {
    const dispatch = vi.fn(async () => ({ ok: true as const, value: { bytes: '' } }))
    const bridge = new HarnessRemoteBridge(
      gateway({ dispatch }),
      vi.fn(async () => undefined),
      undefined,
      '0.1.6-alpha.2',
    )
    const payload = {
      args: {
        workspaceFileScopeId: 'session-1',
        path: '/tmp/a.bin',
        range: { offset: 0, length: 1024 },
      },
    }

    await bridge.call({ endpoint: 'workspaceFiles/readBytes', payload })
    expect(dispatch).toHaveBeenCalledWith('workspaceFiles/readBytes', payload, expect.any(AbortSignal))
  })

  it('encodes native binary workspace responses for the JSON remote carrier', async () => {
    await runScenarios([
      {
        endpoint: 'workspaceFiles/readBytes',
        args: { path: '/tmp/a.png', range: { offset: 0, length: 3 } },
        value: { absolutePath: '/tmp/a.png', version: 'v1', bytes: 3, offset: 0, data: new Uint8Array([0, 255, 16]), eof: true },
        expectedData: 'AP8Q',
      },
      {
        endpoint: 'officeToPdf/render',
        args: { path: '/tmp/a.docx' },
        value: { absolutePath: '/tmp/a.docx', version: 'v1', bytes: 3, offset: 0, data: new Uint8Array([37, 80, 68]), eof: true, generation: 'g1', missingFonts: [] },
        expectedData: 'JVBE',
      },
      {
        endpoint: 'officeKit/render',
        args: { path: '/tmp/a.docx' },
        value: { absolutePath: '/tmp/a.docx', version: 'v1', bytes: 3, offset: 0, data: new Uint8Array([37, 80, 68]), eof: true, generation: 'g1', missingFonts: [] },
        expectedData: 'JVBE',
      },
    ].map(({ endpoint, args, value, expectedData }) => ({
      name: endpoint,
      run: async () => {
        const dispatch = vi.fn(async () => ({ ok: true as const, value }))
        const bridge = new HarnessRemoteBridge(gateway({ dispatch }), vi.fn(async () => undefined), undefined, '0.2.2-rc.2')
        await expect(bridge.call({ endpoint, payload: { args } }))
          .resolves.toMatchObject({ ok: true, value: { data: expectedData } })
      },
    })))
  })

  it('carries a scoped Office attachment through the negotiated binary download router', async () => {
    const data = new Uint8Array(1024 * 1024 + 3).fill(0xfb)
    const source = { absolutePath: '/workspace/report.xlsx', version: 'v1', bytes: 500 }
    const dispatch = vi.fn(async (endpoint: string) => {
      if (endpoint === 'workspaceFiles/stat') return { ok: true as const, value: source }
      if (endpoint !== 'officeKit/render') throw new Error('Unexpected endpoint')
      return {
        ok: true as const,
        value: { ...source, data: null, offset: 0, bytes: data.length, eof: true, generation: 'g1', missingFonts: [] },
        attachments: [{ path: ['data'], bytes: data }],
      }
    })
    const bridge = new HarnessRemoteBridge(gateway({ dispatch }), vi.fn(), undefined, '0.2.2-rc.5')
    const router = new RpcRouter(undefined, undefined, undefined, bridge)
    const rpc = vi.fn(async (method: RpcMethod, params: unknown) => {
      const response = await router.handle(createRpcRequest(method, params))
      expect(response.type).toBe('rpc.response')
      const encoded = encodeMessage(response)
      expect(encoded.byteLength).toBeLessThan(1024 * 1024 + 4096)
      return (decodeMessage(encoded).payload as RpcResponsePayload).result
    })
    const client = new RemoteTypertGateway({ rpc, getStats: () => ({ mode: 'Relay' }) } as unknown as RemoteClientCore)
    const payload = { args: { workspaceFileScopeId: 's1', path: 'report.xlsx', priority: 'foreground' } }
    const result = await client.dispatch('officeKit/render', payload, new AbortController().signal)
    expect(result).toMatchObject({ ok: true, value: { bytes: data.length, generation: 'g1', eof: true } })
    expect(result.ok && Buffer.from((result.value as { data: Uint8Array }).data).equals(data)).toBe(true)
    expect(dispatch).toHaveBeenCalledWith('officeKit/render', payload, expect.any(AbortSignal))
    expect(rpc.mock.calls.map(([method]) => method)).toEqual([
      'harness.transport.describe', 'workspace.download.open', 'workspace.download.chunk', 'workspace.download.chunk', 'workspace.download.close',
    ])
  })

  it('negotiates desktop workspace binary reads with the Base64 fallback', async () => {
    await runScenarios([
      { name: 'new client and Host exchange raw chunks', newHost: true },
      { name: 'new client keeps JSON with an old Host', newHost: false },
    ].map(({ name, newHost }) => ({ name, run: async () => {
      const data = Uint8Array.from({ length: HARNESS_API_TRANSFER_CHUNK_BYTES + 3 }, (_, index) => index % 251)
      const dispatch = vi.fn(async () => ({
        ok: true as const,
        value: { data: null, bytes: data.byteLength, eof: true },
        attachments: [{ path: ['data'], bytes: data }],
      }))
      const bridge = new HarnessRemoteBridge(gateway({ dispatch }), vi.fn(), undefined, newHost ? '0.2.2-rc.5' : '0.2.0-rc.1')
      const router = new RpcRouter(undefined, undefined, undefined, bridge)
      const wireSizes: number[] = []
      const rpc = vi.fn(async (method: RpcMethod, params: unknown) => {
        const response = await router.handle(createRpcRequest(method, params))
        expect(response.type).toBe('rpc.response')
        const encoded = encodeMessage(response)
        if (method === 'workspace.read.binary.chunk') wireSizes.push(encoded.byteLength)
        return (decodeMessage(encoded).payload as RpcResponsePayload).result
      })
      const client = new RemoteTypertGateway({ rpc } as unknown as RemoteClientCore)
      await expect(client.dispatch('workspaceFiles/readBytes', { args: { path: 'preview.png', options: {} } }, new AbortController().signal))
        .resolves.toEqual({ ok: true, value: { data, bytes: data.byteLength, eof: true } })
      expect(dispatch).toHaveBeenCalledOnce()
      expect(rpc.mock.calls.map(([method]) => method)).toEqual(newHost
        ? ['harness.transport.describe', 'workspace.read.binary.open', 'workspace.read.binary.chunk', 'workspace.read.binary.chunk', 'harness.remote.transfer.close']
        : ['harness.transport.describe', 'harness.remote.call'])
      if (newHost) {
        expect(wireSizes[0]).toBeLessThan(HARNESS_API_TRANSFER_CHUNK_BYTES + 4096)
        expect(wireSizes[1]).toBeLessThan(4096)
        const payload = { args: { path: 'preview.png', options: {} } }
        const legacyResult = await rpc('harness.remote.call', { endpoint: 'workspaceFiles/readBytes', payload })
        expect(legacyResult).toMatchObject({ ok: true, value: { data: Buffer.from(data).toString('base64') } })
        const opened = await bridge.openBinaryWorkspaceRead({ payload })
        if (opened.kind !== 'chunked') throw new Error('Expected a binary transfer')
        const { transferId } = opened
        expect(() => bridge.readTransfer({ transferId, index: 0 })).toThrow(expect.objectContaining({ code: 'TRANSFER_NOT_FOUND' }))
        expect(() => bridge.readBinaryWorkspaceChunk({ transferId, index: 1 })).toThrow(expect.objectContaining({ code: 'INVALID_MESSAGE' }))
        expect(() => bridge.readBinaryWorkspaceChunk({ transferId, index: 0 })).toThrow(expect.objectContaining({ code: 'TRANSFER_NOT_FOUND' }))
      }
    } })))
  })

  it('revokes oversized binary previews when the connection loses its higher transfer limit', async () => {
    const data = new Uint8Array(20 * 1024 * 1024 + 1)
    let member = true
    const bridge = new HarnessRemoteBridge(
      gateway({ dispatch: vi.fn(async () => ({ ok: true as const, value: { data } })) }),
      vi.fn(), undefined, '0.2.2-rc.5', undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, undefined, undefined,
      { mode: () => 'Relay', member: () => member },
    )
    const opened = await bridge.openBinaryWorkspaceRead({ payload: { args: { path: 'preview.png', options: {} } } })
    if (opened.kind !== 'chunked') throw new Error('Expected a binary transfer')
    const { transferId } = opened
    expect(bridge.readBinaryWorkspaceChunk({ transferId, index: 0 }).data.byteLength).toBe(HARNESS_API_TRANSFER_CHUNK_BYTES)
    member = false
    expect(() => bridge.readBinaryWorkspaceChunk({ transferId, index: 1 })).toThrow(expect.objectContaining({ code: 'WORKSPACE_TOO_LARGE' }))
    expect(() => bridge.readBinaryWorkspaceChunk({ transferId, index: 1 })).toThrow(expect.objectContaining({ code: 'TRANSFER_NOT_FOUND' }))
  })

  it('materializes official Gateway binary attachments before crossing the JSON carrier', async () => {
    await runScenarios([
      { endpoint: 'workspaceFiles/readBytes', args: { path: '/tmp/a.png', range: { offset: 0, length: 3 } }, bytes: new Uint8Array([0, 255, 16]), expectedData: 'AP8Q' },
      { endpoint: 'officeToPdf/render', args: { path: '/tmp/a.docx' }, bytes: new Uint8Array([37, 80, 68]), expectedData: 'JVBE' },
      { endpoint: 'officeKit/render', args: { path: '/tmp/a.docx' }, bytes: new Uint8Array([37, 80, 68]), expectedData: 'JVBE' },
    ].map(({ endpoint, args, bytes, expectedData }) => ({
      name: endpoint,
      run: async () => {
        const dispatch = vi.fn(async () => ({
          ok: true as const,
          value: { absolutePath: args.path, version: 'v1', bytes: bytes.byteLength, offset: 0, data: null, eof: true },
          attachments: [{ path: ['data'], bytes }],
        }))
        const bridge = new HarnessRemoteBridge(gateway({ dispatch }), vi.fn(async () => undefined), undefined, '0.2.2-rc.2')
        const result = await bridge.call({ endpoint, payload: { args } })
        expect(result).toMatchObject({ ok: true, value: { data: expectedData } })
        expect(result).not.toHaveProperty('attachments')
      },
    })))
  })

  it.each(['session/modelCatalog', 'models/catalog'])('hides DS-Bot agents only in the remote Harness catalog via %s', async endpoint => {
    const ordinary = { id: 'local-ollama', models: [{ id: 'default' }] }
    const agents = ['local-codex-cli', 'local-antigravity', 'local-claude-code@work', 'local-acp-custom']
    const catalog = {
      default: { provider: 'local-codex-cli', model: 'default' },
      groups: [ordinary, ...agents.map(id => ({ id, models: [{ id: 'default' }] }))],
      routableProviders: [ordinary.id, ...agents],
      failures: [{ id: 'local-cursor-cli' }, { id: 'other' }],
    }
    const bridge = new HarnessRemoteBridge(gateway({ dispatch: async () => ({ ok: true, value: catalog }) }), vi.fn())
    await expect(bridge.call({ endpoint, payload: { args: {} } })).resolves.toEqual({
      ok: true,
      value: { default: catalog.default, groups: [ordinary], routableProviders: [ordinary.id], failures: [{ id: 'other' }] },
    })
    expect(catalog.groups).toHaveLength(agents.length + 1)
  })

  it('falls back between read-only endpoint aliases only on gateway/invocation-unavailable', async () => {
    const unavailable = (message = 'invocation unavailable') => ({
      ok: false as const,
      error: { code: 'gateway/invocation-unavailable', message, details: {} },
    })
    const taggedError = (code: string, message: string) => Object.assign(new Error(message), { code })
    const withFailureCode = (dispatch: LocalTypertGateway['dispatch']) => gateway({
      dispatch,
      failure: error => ({
        code: error instanceof Error && 'code' in error && typeof error.code === 'string' ? error.code : 'internal',
        message: 'Request failed.',
        details: {},
      }),
    })
    const cases = [
      { from: 'session/modelCatalog', to: 'models/catalog', value: { groups: [] } },
      { from: 'models/catalog', to: 'session/modelCatalog', value: { groups: [] } },
      { from: 'session/workspacePathApplications', to: 'desktopFiles/applications', value: [] },
      { from: 'desktopFiles/applications', to: 'session/workspacePathApplications', value: [] },
    ] as const

    for (const { from, to, value } of cases) {
      const dispatch = vi.fn<LocalTypertGateway['dispatch']>(async endpoint =>
        endpoint === from ? unavailable() : { ok: true as const, value })
      const bridge = new HarnessRemoteBridge(withFailureCode(dispatch), vi.fn(async () => undefined))
      const args = Array.isArray(value) ? { request: { path: '/workspace/document.md' } } : {}
      await expect(bridge.call({ endpoint: from, payload: { args } })).resolves.toEqual({ ok: true, value })
      expect(dispatch.mock.calls.map(([endpoint]) => endpoint)).toEqual([from, to])
    }

    const thrownDispatch = vi.fn(async (endpoint: string) => {
      if (endpoint === 'models/catalog') throw taggedError('gateway/invocation-unavailable', 'primary missing')
      return { ok: true as const, value: { groups: [] } }
    })
    const thrownBridge = new HarnessRemoteBridge(withFailureCode(thrownDispatch), vi.fn(async () => undefined))
    await expect(thrownBridge.call({ endpoint: 'models/catalog', payload: { args: {} } }))
      .resolves.toEqual({ ok: true, value: { groups: [] } })
    expect(thrownDispatch.mock.calls.map(([endpoint]) => endpoint)).toEqual(['models/catalog', 'session/modelCatalog'])

    const business = { ok: false as const, error: { code: 'models/provider-models-unavailable', message: 'provider down', details: {} } }
    const businessDispatch = vi.fn(async () => business)
    const businessBridge = new HarnessRemoteBridge(withFailureCode(businessDispatch), vi.fn(async () => undefined))
    await expect(businessBridge.call({ endpoint: 'models/catalog', payload: { args: {} } })).resolves.toBe(business)
    expect(businessDispatch).toHaveBeenCalledTimes(1)
  })

  it('preserves history cuts across the removal of session/page and never retries queue mutations', async () => {
    const payload = { args: { request: { address: { kind: 'session', sessionId: 's' }, throughSeq: 90, beforeSeq: 50, maxMessages: 10 } } }
    const page = { ok: true as const, value: { cursor: 90, records: [], hasMore: true } }
    const missing = { ok: false as const, error: { code: 'gateway/invocation-unavailable', message: 'missing', details: {} } }
    const denied = { ok: false as const, error: { ...missing.error, code: 'gateway/forbidden' } }
    await runScenarios([
      { version: '0.3.0-rc.4', calls: ['session/page'], result: page },
      { version: 'dsh-v0.4.0-alpha.1', calls: ['session/events'], result: page },
      { version: '0.4.0', calls: ['session/events'], result: denied },
      { version: undefined, calls: ['session/page', 'session/events'], result: page },
      { version: undefined, calls: ['session/page'], result: denied },
    ].map(({ version, calls, result }) => ({
      name: `${version} ${calls.join(',')}`,
      run: async () => {
        const dispatch = vi.fn<LocalTypertGateway['dispatch']>(async endpoint =>
          calls.length === 2 && endpoint === 'session/page' ? missing : result)
        const bridge = new HarnessRemoteBridge(gateway({ dispatch }), vi.fn(), undefined, version)
        await expect(bridge.call({ endpoint: 'session/page', payload })).resolves.toEqual(result)
        expect(dispatch.mock.calls).toEqual(calls.map(endpoint => [endpoint, payload, expect.any(AbortSignal)]))
      },
    })))
    const dispatch = vi.fn(async () => missing)
    const bridge = new HarnessRemoteBridge(gateway({ dispatch }), vi.fn(), undefined, '0.4.0-alpha.1')
    const resume = { endpoint: 'session/resumeQueue', payload: { args: { request: { sessionId: 's' } } } }
    await expect(bridge.call(resume)).resolves.toEqual(missing)
    await expect(bridge.openStream({ ...resume, streamId: 'queue' })).rejects.toMatchObject({ code: 'METHOD_NOT_ALLOWED' })
    expect(dispatch).toHaveBeenCalledTimes(1)
    expect(dispatch).toHaveBeenCalledWith(resume.endpoint, resume.payload, expect.any(AbortSignal))
  })

  it('sends default-model initialization once to the native endpoint for the Host version', async () => {
    const unavailable = { ok: false as const, error: { code: 'gateway/invocation-unavailable', message: 'Unavailable', details: {} } }
    const oldEndpoint = 'session/initializeDefaultModel'
    const newEndpoint = 'models/initializeDefaultModel'
    const payload = { args: {} }
    const cases = [
      { version: undefined, requested: oldEndpoint, native: oldEndpoint },
      { version: '0.2.3-alpha.3', requested: newEndpoint, native: oldEndpoint },
      { version: 'dsh-v0.2.3-alpha.4', requested: oldEndpoint, native: newEndpoint },
      { version: '0.2.3-alpha.10', requested: newEndpoint, native: newEndpoint },
      { version: '0.2.3+desktop.1', requested: oldEndpoint, native: newEndpoint },
      { version: '0.3.0-alpha.1', requested: oldEndpoint, native: newEndpoint },
    ]
    await runScenarios(cases.map(({ version, requested, native }) => ({
      name: `${version}: ${requested}`,
      run: async () => {
        const dispatch = vi.fn<LocalTypertGateway['dispatch']>(async () => unavailable)
        const bridge = new HarnessRemoteBridge(gateway({ dispatch }), vi.fn(async () => undefined), undefined, version)
        await expect(bridge.call({ endpoint: requested, payload })).resolves.toBe(unavailable)
        expect(dispatch).toHaveBeenCalledTimes(1)
        expect(dispatch).toHaveBeenCalledWith(native, payload, expect.any(AbortSignal))
        await expect(bridge.openStream({ streamId: 'models', endpoint: requested, payload })).rejects.toMatchObject({ code: 'METHOD_NOT_ALLOWED' })
      },
    })))
  })

  it('preserves the directory capability without allowing the native desktop opener', async () => {
    const dispatch = vi.fn<LocalTypertGateway['dispatch']>()
    const bridge = new HarnessRemoteBridge(gateway({ dispatch }), vi.fn(async () => undefined), undefined, '0.2.3-alpha.4')
    await expect(bridge.call({ endpoint: 'desktopFiles/canOpen', payload: { args: {} } })).resolves.toEqual({ ok: true, value: true })
    await expect(bridge.call({ endpoint: 'desktopFiles/open', payload: { args: { request: { path: '/workspace/file' } } } }))
      .rejects.toMatchObject({ code: 'METHOD_NOT_ALLOWED' })
    expect(dispatch).not.toHaveBeenCalled()
  })

  it('falls back between officeKit/* and officeToPdf/* only on gateway/invocation-unavailable', async () => {
    const unavailable = (message = 'invocation unavailable') => ({
      ok: false as const,
      error: { code: 'gateway/invocation-unavailable', message, details: {} },
    })
    const taggedError = (code: string, message: string) => Object.assign(new Error(message), { code })
    const withFailureCode = (dispatch: LocalTypertGateway['dispatch']) => gateway({
      dispatch,
      failure: error => ({
        code: error instanceof Error && 'code' in error && typeof error.code === 'string' ? error.code : 'internal',
        message: 'Request failed.',
        details: {},
      }),
    })

    await runScenarios([
      ...[
        { from: 'officeKit/render', to: 'officeToPdf/render', args: { workspaceFileScopeId: 's1', path: 'doc.docx', priority: 'foreground' }, value: { data: new Uint8Array([37, 80, 68]), generation: 'g1' }, expectedValue: { data: 'JVBE', generation: 'g1' } },
        { from: 'officeToPdf/render', to: 'officeKit/render', args: { workspaceFileScopeId: 's1', path: 'doc.docx', priority: 'foreground' }, value: { data: new Uint8Array([37, 80, 68]), generation: 'g1' }, expectedValue: { data: 'JVBE', generation: 'g1' } },
        { from: 'officeKit/generation', to: 'officeToPdf/generation', args: {}, value: 'g1', expectedValue: 'g1' },
        { from: 'officeToPdf/generation', to: 'officeKit/generation', args: {}, value: 'g1', expectedValue: 'g1' },
      ].map(({ from, to, args, value, expectedValue }) => ({
        name: `result fallback ${from} -> ${to}`,
        run: async () => {
          const dispatch = vi.fn<LocalTypertGateway['dispatch']>(async endpoint =>
            endpoint === from ? unavailable() : { ok: true as const, value })
          const bridge = new HarnessRemoteBridge(withFailureCode(dispatch), vi.fn(async () => undefined))
          await expect(bridge.call({ endpoint: from, payload: { args } })).resolves.toEqual({ ok: true, value: expectedValue })
          expect(dispatch.mock.calls.map(([endpoint, payload]) => [endpoint, payload])).toEqual([
            [from, { args }],
            [to, { args }],
          ])
        },
      })),
      ...[
        { from: 'officeKit/render', to: 'officeToPdf/render', args: { path: 'doc.docx' }, value: { data: new Uint8Array([37, 80, 68]) }, expectedValue: { data: 'JVBE' } },
        { from: 'officeToPdf/generation', to: 'officeKit/generation', args: {}, value: 'g2', expectedValue: 'g2' },
      ].map(({ from, to, args, value, expectedValue }) => ({
        name: `thrown invocation-unavailable fallback ${from} -> ${to}`,
        run: async () => {
          const dispatch = vi.fn(async (endpoint: string) => {
            if (endpoint === from) throw taggedError('gateway/invocation-unavailable', 'primary missing')
            return { ok: true as const, value }
          })
          const bridge = new HarnessRemoteBridge(withFailureCode(dispatch), vi.fn(async () => undefined))
          await expect(bridge.call({ endpoint: from, payload: { args } })).resolves.toEqual({ ok: true, value: expectedValue })
          expect(dispatch.mock.calls.map(([endpoint]) => endpoint)).toEqual([from, to])
        },
      })),
      {
        name: 'both return invocation-unavailable preserves primary result',
        run: async () => {
          const primary = unavailable('primary missing')
          const dispatch = vi.fn(async (endpoint: string) =>
            endpoint === 'officeKit/render' ? primary : unavailable('fallback missing'))
          const bridge = new HarnessRemoteBridge(withFailureCode(dispatch), vi.fn(async () => undefined))
          await expect(bridge.call({ endpoint: 'officeKit/render', payload: { args: { path: 'doc.docx' } } }))
            .resolves.toBe(primary)
          expect(dispatch).toHaveBeenCalledTimes(2)
        },
      },
      {
        name: 'primary return and fallback throw invocation-unavailable preserves primary result',
        run: async () => {
          const primary = unavailable('primary missing')
          const dispatch = vi.fn(async (endpoint: string) => {
            if (endpoint === 'officeKit/generation') return primary
            throw taggedError('gateway/invocation-unavailable', 'fallback missing')
          })
          const bridge = new HarnessRemoteBridge(withFailureCode(dispatch), vi.fn(async () => undefined))
          await expect(bridge.call({ endpoint: 'officeKit/generation', payload: { args: {} } }))
            .resolves.toBe(primary)
          expect(dispatch).toHaveBeenCalledTimes(2)
        },
      },
      {
        name: 'both throw invocation-unavailable preserves primary error',
        run: async () => {
          const primaryErr = taggedError('gateway/invocation-unavailable', 'primary missing')
          const fallbackErr = taggedError('gateway/invocation-unavailable', 'fallback missing')
          const dispatch = vi.fn(async (endpoint: string) => {
            throw endpoint === 'officeToPdf/render' ? primaryErr : fallbackErr
          })
          const bridge = new HarnessRemoteBridge(withFailureCode(dispatch), vi.fn(async () => undefined))
          await expect(bridge.call({ endpoint: 'officeToPdf/render', payload: { args: { path: 'doc.docx' } } }))
            .rejects.toBe(primaryErr)
          expect(dispatch).toHaveBeenCalledTimes(2)
        },
      },
      {
        name: 'primary throws and fallback returns invocation-unavailable preserves primary error',
        run: async () => {
          const primaryErr = taggedError('gateway/invocation-unavailable', 'primary missing')
          const dispatch = vi.fn(async (endpoint: string) => {
            if (endpoint === 'officeKit/generation') throw primaryErr
            return unavailable('fallback missing')
          })
          const bridge = new HarnessRemoteBridge(withFailureCode(dispatch), vi.fn(async () => undefined))
          await expect(bridge.call({ endpoint: 'officeKit/generation', payload: { args: {} } }))
            .rejects.toBe(primaryErr)
          expect(dispatch).toHaveBeenCalledTimes(2)
        },
      },
      {
        name: 'fallback business error replaces invocation-unavailable',
        run: async () => {
          const dispatch = vi.fn(async (endpoint: string) =>
            endpoint === 'officeKit/render'
              ? unavailable('primary missing')
              : { ok: false as const, error: { code: 'document-render/failed', message: 'corrupt', details: {} } })
          const bridge = new HarnessRemoteBridge(withFailureCode(dispatch), vi.fn(async () => undefined))
          await expect(bridge.call({ endpoint: 'officeKit/render', payload: { args: { path: 'doc.docx' } } }))
            .resolves.toEqual({ ok: false, error: { code: 'document-render/failed', message: 'corrupt', details: {} } })
          expect(dispatch).toHaveBeenCalledTimes(2)
        },
      },
      ...[
        { endpoint: 'officeKit/render', code: 'document-render/failed', throwError: false },
        { endpoint: 'officeToPdf/render', code: 'gateway/service-unavailable', throwError: false },
        { endpoint: 'officeKit/generation', code: 'gateway/service-unavailable', throwError: true },
        { endpoint: 'officeToPdf/render', code: 'document-render/failed', throwError: true },
      ].map(({ endpoint, code, throwError }) => ({
        name: `no fallback on ${endpoint} ${throwError ? 'thrown' : 'returned'} ${code}`,
        run: async () => {
          const failureErr = taggedError(code, 'non-fallback')
          const failureRes = { ok: false as const, error: { code, message: 'non-fallback', details: {} } }
          const dispatch = vi.fn(async () => {
            if (throwError) throw failureErr
            return failureRes
          })
          const bridge = new HarnessRemoteBridge(withFailureCode(dispatch), vi.fn(async () => undefined))
          const call = bridge.call({ endpoint, payload: { args: {} } })
          if (throwError) await expect(call).rejects.toBe(failureErr)
          else await expect(call).resolves.toBe(failureRes)
          expect(dispatch).toHaveBeenCalledTimes(1)
        },
      })),
    ])
  })

  it('normalizes alpha stream failures without exposing the original error', async () => {
    const publish = vi.fn(async () => undefined)
    const bridge = new HarnessRemoteBridge(gateway({
      open: async () => (async function* () {
        throw Object.assign(new Error('sensitive local failure'), { code: 'gateway-failed' })
      })(),
      failure: () => ({ code: 'gateway-failed', message: 'Request failed.', details: {} }),
    }), publish)

    await bridge.openStream({ streamId: 'events-stream-1', endpoint: '$events', payload: { args: {} } })

    await vi.waitFor(() => expect(publish).toHaveBeenCalledOnce())
    expect(publish).toHaveBeenCalledWith('harness.remote.stream.closed', {
      streamId: 'events-stream-1',
      reason: 'failed',
      failure: { code: 'gateway-failed', message: 'Request failed.', details: {} },
    })
  })

  it('keeps the event generation open when the Host has no Remote event source', async () => {
    const publish = vi.fn(async () => undefined)
    const warn = vi.fn()
    const missing = Object.assign(new Error('source unavailable'), { code: 'gateway/service-unavailable' })
    const open = vi.fn(async () => (async function* () { throw missing })())
    const dispatch = vi.fn(async () => ({ ok: true as const }))
    const bridge = new HarnessRemoteBridge(gateway({
      open,
      dispatch,
      failure: error => ({ code: (error as { code: string }).code, message: 'Request failed.', details: {} }),
    }), publish, { warn } as never)

    await bridge.openStream({ streamId: 'events-1', endpoint: '$events', payload: { args: {} } })
    await vi.waitFor(() => expect(publish).toHaveBeenCalledWith('harness.remote.frame', {
      streamId: 'events-1', hasValue: true,
      value: { type: 'ready', clientId: expect.any(String), host: { home: expect.any(String) } },
    }))
    expect(publish).not.toHaveBeenCalledWith('harness.remote.stream.closed', expect.anything())
    expect(warn).toHaveBeenCalledOnce()
    expect(dispatch).toHaveBeenCalledWith('session/list', { args: { _request: {} } }, expect.any(AbortSignal))
    await bridge.openStream({ streamId: 'events-2', endpoint: '$events', payload: { args: {} } })
    await vi.waitFor(() => expect(publish).toHaveBeenCalledWith('harness.remote.frame', expect.objectContaining({ streamId: 'events-2' })))
    expect(warn).toHaveBeenCalledOnce()
    bridge.closeStream({ streamId: 'events-1' })
    bridge.closeStream({ streamId: 'events-2' })
    await vi.waitFor(() => expect(publish).toHaveBeenCalledWith('harness.remote.stream.closed', {
      streamId: 'events-1', reason: 'cancelled',
    }))
    expect(open).toHaveBeenCalledTimes(2)
  })

  it('keeps other event source failures terminal', async () => {
    const publish = vi.fn(async () => undefined)
    const failure = Object.assign(new Error('stream failed'), { code: 'gateway/peer-disposed' })
    const bridge = new HarnessRemoteBridge(gateway({
      open: async () => (async function* () { throw failure })(),
      failure: error => ({ code: (error as { code: string }).code, message: 'Request failed.', details: {} }),
    }), publish)
    await bridge.openStream({ streamId: 'events-failed', endpoint: '$events', payload: { args: {} } })
    await vi.waitFor(() => expect(publish).toHaveBeenCalledWith('harness.remote.stream.closed', {
      streamId: 'events-failed', reason: 'failed',
      failure: { code: 'gateway/peer-disposed', message: 'Request failed.', details: {} },
    }))
  })

  it('does not report a ready generation when the Host Session API is missing', async () => {
    const publish = vi.fn(async () => undefined)
    const warn = vi.fn()
    const missing = Object.assign(new Error('source unavailable'), { code: 'gateway/service-unavailable' })
    const bridge = new HarnessRemoteBridge(gateway({
      dispatch: async () => ({ ok: false, error: { code: 'gateway/service-unavailable', message: 'Unavailable', details: {} } }),
      open: async () => (async function* () { throw missing })(),
      failure: error => ({ code: (error as { code: string }).code, message: 'Request failed.', details: {} }),
    }), publish, { warn } as never)
    await bridge.openStream({ streamId: 'events-no-api', endpoint: '$events', payload: { args: {} } })
    await vi.waitFor(() => expect(publish).toHaveBeenCalledWith('harness.remote.stream.closed', {
      streamId: 'events-no-api', reason: 'failed',
      failure: { code: 'gateway/service-unavailable', message: 'Request failed.', details: {} },
    }))
    expect(publish).not.toHaveBeenCalledWith('harness.remote.frame', expect.anything())
    expect(warn).toHaveBeenCalledOnce()
    expect(warn).toHaveBeenCalledWith('Cannot verify the Host Session API. Remote events cannot start.')
  })

  it('filters native terminal roster frames by device and enforces the stream mode', async () => {
    const entries = [{ id: 'mine' }, { id: 'other' }, { id: 'unclaimed' }]
    const open = vi.fn(async () => (async function* () {
      yield entries
      yield [...entries, { id: 'another-unclaimed' }]
      yield [{ id: 'mine', title: 'Updated' }]
    })())
    const publish = vi.fn(async () => undefined)
    const terminal = new TerminalPolicy(true, 'device-a', new Map([
      ['s1/mine', 'device-a'], ['s1/other', 'device-b'], ['s2/unclaimed', 'device-a'],
    ]))
    const bridge = new HarnessRemoteBridge(gateway({ open }), publish, undefined, '0.2.2-rc.5', terminal)
    const request = { endpoint: 'terminal/watch', payload: { args: { sessionId: 's1' } } }
    await expect(bridge.call(request)).rejects.toMatchObject({ code: 'METHOD_NOT_ALLOWED' })
    await expect(bridge.openStream({ ...request, streamId: 'mixed', payload: { args: { sessionId: 's1', agentId: 's2' } } })).rejects.toBeInstanceOf(Error)
    const disabled = new HarnessRemoteBridge(gateway({ open }), publish)
    await expect(disabled.openStream({ ...request, streamId: 'disabled' })).rejects.toMatchObject({ code: 'TERMINAL_DISABLED' })
    expect(open).not.toHaveBeenCalled()
    await bridge.openStream({ ...request, streamId: 'roster' })
    await vi.waitFor(() => expect(publish).toHaveBeenCalledWith('harness.remote.stream.closed', {
      streamId: 'roster', reason: 'completed',
    }))
    expect(publish.mock.calls).toEqual([
      ['harness.remote.frame', { streamId: 'roster', hasValue: true, value: [{ id: 'mine' }] }],
      ['harness.remote.frame', { streamId: 'roster', hasValue: true, value: [{ id: 'mine', title: 'Updated' }] }],
      ['harness.remote.stream.closed', { streamId: 'roster', reason: 'completed' }],
    ])
  })

  it('authorizes native file search by the exact Typert session scope', async () => {
    const dispatch = vi.fn(async () => ({ ok: true as const, value: { matches: [] } }))
    const resolveRoot = vi.fn(async (id: string) => id === 's1' ? tmpdir() : undefined)
    const bridge = new HarnessRemoteBridge(gateway({ dispatch }), vi.fn(), undefined, '0.2.2-rc.5',
      undefined, undefined, resolveRoot)
    const request = { query: 'src', excludedPaths: [], includeHidden: false, respectGitignore: true }
    const args = { workspaceFileScopeId: 's1', request }
    const endpoint = 'workspaceFiles/search'
    await expect(bridge.call({ endpoint, payload: { args: { ...args, workspaceFileScopeId: 'missing' } } }))
      .rejects.toMatchObject({ code: 'WORKSPACE_UNAVAILABLE' })
    await expect(bridge.call({ endpoint, payload: { args: { ...args, path: '/tmp' } } })).rejects.toBeInstanceOf(Error)
    await expect(bridge.openStream({ streamId: 'search', endpoint, payload: { args } }))
      .rejects.toMatchObject({ code: 'METHOD_NOT_ALLOWED' })
    expect(dispatch).not.toHaveBeenCalled()
    await expect(bridge.call({ endpoint, payload: { args } })).resolves.toEqual({ ok: true, value: { matches: [] } })
    expect(resolveRoot).toHaveBeenLastCalledWith('s1', expect.any(AbortSignal))
    expect(dispatch).toHaveBeenCalledOnce()
    expect(dispatch).toHaveBeenCalledWith(endpoint, { args }, expect.any(AbortSignal))
  })

  it('routes CodeX terminal calls to the CodeX carrier and keeps device ownership', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-remote-codex-terminal-'))
    const dispatch = vi.fn(async () => ({ ok: true as const }))
    const publish = vi.fn(async () => undefined)
    const bridge = new HarnessRemoteBridge(gateway({ dispatch }), publish, undefined, undefined,
      new TerminalPolicy(() => true, 'device-a', new Map()),
      new CodexWorkspaceBridge(async () => root, () => true, undefined, stubTerminalSpawner()))

    await expect(bridge.call({ endpoint: 'terminal/environment', payload: { args: { agentId: 'codex:one' } } }))
      .resolves.toMatchObject({ ok: true, value: { cwd: await realpath(root), scrollback: expect.any(Number) } })
    await bridge.openStream({ streamId: 'codex-roster', endpoint: 'terminal/watch', payload: { args: { sessionId: 'codex:one' } } })
    await vi.waitFor(() => expect(publish).toHaveBeenCalledWith('harness.remote.frame', {
      streamId: 'codex-roster', hasValue: true, value: [],
    }))
    await expect(bridge.call({ endpoint: 'terminal/create', payload: { args: { agentId: 'codex:one', request: { id: 't1', cols: 80, rows: 24 } } } }))
      .resolves.toMatchObject({ ok: true, value: { id: 't1', shell: { path: expect.any(String) } } })
    await vi.waitFor(() => expect(publish).toHaveBeenCalledWith('harness.remote.frame', {
      streamId: 'codex-roster', hasValue: true, value: [expect.objectContaining({ id: 't1' })],
    }))
    expect(dispatch).not.toHaveBeenCalled()

    // A Harness session still reaches the official Gateway.
    await bridge.call({ endpoint: 'terminal/environment', payload: { args: { agentId: 'session-1' } } })
    expect(dispatch).toHaveBeenCalledWith('terminal/environment', { args: { agentId: 'session-1' } }, expect.any(AbortSignal))

    // The terminal belongs to the creating device only.
    const other = new HarnessRemoteBridge(gateway(), vi.fn(async () => undefined), undefined, undefined,
      new TerminalPolicy(() => true, 'device-b', new Map()),
      new CodexWorkspaceBridge(async () => root, () => true, undefined, stubTerminalSpawner()))
    await expect(other.call({ endpoint: 'terminal/list', payload: { args: { sessionId: 'codex:one' } } }))
      .resolves.toEqual({ ok: true, value: [] })
    bridge.closeStream({ streamId: 'codex-roster' })
    await vi.waitFor(() => expect(publish).toHaveBeenCalledWith('harness.remote.stream.closed', {
      streamId: 'codex-roster', reason: 'cancelled',
    }))
    await bridge.closeAll(); await other.closeAll(); await rm(root, { recursive: true, force: true })
  })

  it('releases the device reservation when a CodeX terminal cannot start', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-remote-codex-terminal-'))
    const owners = new Map<string, string>()
    const failing = new HarnessRemoteBridge(gateway(), vi.fn(async () => undefined), undefined, undefined,
      new TerminalPolicy(() => true, 'device-a', owners),
      new CodexWorkspaceBridge(async () => root, () => true, undefined, async () => { throw new Error('no terminal provider') }))
    await expect(failing.call({ endpoint: 'terminal/create', payload: { args: { agentId: 'codex:one', request: { id: 't1', cols: 80, rows: 24 } } } }))
      .rejects.toMatchObject({ code: 'CODEX_TERMINAL_UNAVAILABLE' })

    // Another device can still claim that id because the failed attempt released it.
    const other = new HarnessRemoteBridge(gateway(), vi.fn(async () => undefined), undefined, undefined,
      new TerminalPolicy(() => true, 'device-b', owners),
      new CodexWorkspaceBridge(async () => root, () => true, undefined, stubTerminalSpawner()))
    await expect(other.call({ endpoint: 'terminal/create', payload: { args: { agentId: 'codex:one', request: { id: 't1', cols: 80, rows: 24 } } } }))
      .resolves.toMatchObject({ ok: true, value: { id: 't1' } })
    await failing.closeAll(); await other.closeAll(); await rm(root, { recursive: true, force: true })
  })

  it('confines native workspace file reads and rejects path traversal (issue #250)', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-native-ws-'))
    const outside = await createWorkspaceFixture('.dsh-native-outside-')
    try {
      const insideFile = join(root, 'inside.txt')
      const doubleDotFile = join(root, '..notes.txt')
      const doubleDotOtherFile = join(root, '..data.txt')
      const subDir = join(root, 'sub')
      const nestedFile = join(subDir, 'nested.txt')
      const outsideFile = join(outside, 'secret.txt')
      const symlinkOutside = join(root, 'symlink-outside.txt')
      const symlinkDirOutside = join(root, 'symlink-dir')
      const bigFile = join(root, 'big.bin')
      const growFile = join(root, 'grow.txt')
      const passwdFile = join(root, 'passwd')
      const siblingFile = join(subDir, 'sibling.txt')
      const outsideHostnameFile = join(outside, 'hostname')

      await writeFile(insideFile, 'inside content')
      await writeFile(doubleDotFile, 'double dot content')
      await writeFile(doubleDotOtherFile, 'nested content')
      await mkdir(subDir)
      await writeFile(nestedFile, 'nested content')
      await writeFile(outsideFile, 'secret outside')
      await writeFile(passwdFile, 'root passwd file in workspace')
      await writeFile(siblingFile, 'sibling content in sub')
      await writeFile(outsideHostnameFile, 'outside hostname')
      await symlink(outsideFile, symlinkOutside, 'file')
      await symlink(outside, symlinkDirOutside, process.platform === 'win32' ? 'junction' : 'dir')

      const bigHandle = await open(bigFile, 'w')
      await bigHandle.write(Buffer.from('bigfile-header'), 0, 14, 0)
      await bigHandle.truncate(5 * 1024 * 1024)
      await bigHandle.close()

      await writeFile(growFile, '1234')

      if (process.platform !== 'win32') {
        const posixEscapeFile = join(root, 'escape\\secret.txt')
        await writeFile(posixEscapeFile, 'posix backslash content')
        const posixDotDotBackslashFile = join(root, '..\\notes.txt')
        await writeFile(posixDotDotBackslashFile, 'posix dot dot backslash content')
        const escapeDirSymlink = join(root, 'escape')
        await symlink(outside, escapeDirSymlink, 'dir')
      }

      const endpoints = ['workspaceFiles/read', 'workspaceFiles/readBytes', 'workspaceFiles/readAll'] as const

      const dispatch = vi.fn(async (method?: string, payload?: unknown, _signal?: AbortSignal) => {
        const p = typeof (payload as any)?.args?.path === 'string' ? (payload as any).args.path : 'inside.txt'
        const full = join(root, p)
        if (method === 'workspaceFiles/readBytes') {
          const args = (payload as any)?.args ?? {}
          const range = args.options?.range ?? args.range ?? { offset: 0, length: 1024 }
          const offset = range.offset ?? 0
          const length = range.length ?? 1024
          const fh = await open(full, 'r')
          const buf = Buffer.alloc(length)
          const { bytesRead } = await fh.read(buf, 0, length, offset)
          await fh.close()
          const statInfo = await stat(full)
          return {
            ok: true as const,
            value: {
              absolutePath: full,
              bytes: statInfo.size,
              offset,
              data: new Uint8Array(buf.subarray(0, bytesRead)),
              eof: offset + bytesRead >= statInfo.size,
            },
          }
        }
        if (p === 'big.bin') {
          if (method === 'workspaceFiles/read') {
            return {
              ok: true as const,
              value: {
                absolutePath: full,
                bytes: 5 * 1024 * 1024,
                text: 'first page lines of big file',
                offset: 1,
                lines: 1,
                eof: false,
              },
            }
          }
          return { ok: true as const, value: { absolutePath: full, bytes: 5 * 1024 * 1024 } }
        }
        const text = await readFile(full, 'utf8').catch(() => 'inside content')
        return { ok: true as const, value: { text, absolutePath: full } }
      })

      const bridge = new HarnessRemoteBridge(
        gateway({ dispatch }),
        vi.fn(async () => undefined),
        undefined,
        undefined,
        undefined,
        undefined,
        async (sessionId) => (sessionId === 'missing-session' ? undefined : root),
      )

      const scenarios = [
        ...endpoints.flatMap(endpoint => [
          {
            name: `${endpoint}: reads regular workspace file via relative path`,
            run: async () => {
              await expect(
                bridge.call({
                  endpoint,
                  payload: { args: { workspaceFileScopeId: 'session-1', path: 'inside.txt' } },
                }),
              ).resolves.toMatchObject({ ok: true })
            },
          },
          {
            name: `${endpoint}: reads regular workspace file via absolute path`,
            run: async () => {
              await expect(
                bridge.call({
                  endpoint,
                  payload: { args: { workspaceFileScopeId: 'session-1', path: insideFile } },
                }),
              ).resolves.toMatchObject({ ok: true })
            },
          },
          {
            name: `${endpoint}: reads nested workspace file via relative path`,
            run: async () => {
              await expect(
                bridge.call({
                  endpoint,
                  payload: { args: { workspaceFileScopeId: 'session-1', path: 'sub/nested.txt' } },
                }),
              ).resolves.toMatchObject({ ok: true })
              if (endpoint === 'workspaceFiles/readBytes') {
                expect(dispatch).toHaveBeenLastCalledWith(
                  endpoint,
                  expect.objectContaining({ args: expect.objectContaining({ path: 'sub/nested.txt' }) }),
                  expect.any(AbortSignal),
                )
              }
            },
          },
          {
            name: `${endpoint}: reads nested workspace file via absolute path`,
            run: async () => {
              await expect(
                bridge.call({
                  endpoint,
                  payload: { args: { workspaceFileScopeId: 'session-1', path: nestedFile } },
                }),
              ).resolves.toMatchObject({ ok: true })
            },
          },
          {
            name: `${endpoint}: reads file with double dots in filename (..notes.txt)`,
            run: async () => {
              await expect(
                bridge.call({
                  endpoint,
                  payload: { args: { workspaceFileScopeId: 'session-1', path: '..notes.txt' } },
                }),
              ).resolves.toMatchObject({ ok: true })
            },
          },
          {
            name: `${endpoint}: rejects absolute path outside workspace`,
            run: async () => {
              await expect(
                bridge.call({
                  endpoint,
                  payload: { args: { workspaceFileScopeId: 'session-1', path: outsideFile } },
                }),
              ).rejects.toMatchObject({ code: 'WORKSPACE_PATH_DENIED' })
              expect(dispatch).not.toHaveBeenCalled()
            },
          },
          {
            name: `${endpoint}: rejects parent traversal (../secret.txt)`,
            run: async () => {
              await expect(
                bridge.call({
                  endpoint,
                  payload: { args: { workspaceFileScopeId: 'session-1', path: '../secret.txt' } },
                }),
              ).rejects.toMatchObject({ code: 'WORKSPACE_PATH_DENIED' })
              expect(dispatch).not.toHaveBeenCalled()
            },
          },
          {
            name: `${endpoint}: rejects nested parent traversal (sub/../../secret.txt)`,
            run: async () => {
              await expect(
                bridge.call({
                  endpoint,
                  payload: { args: { workspaceFileScopeId: 'session-1', path: 'sub/../../secret.txt' } },
                }),
              ).rejects.toMatchObject({ code: 'WORKSPACE_PATH_DENIED' })
              expect(dispatch).not.toHaveBeenCalled()
            },
          },
          {
            name: `${endpoint}: rejects file symlink pointing outside workspace`,
            run: async () => {
              await expect(
                bridge.call({
                  endpoint,
                  payload: { args: { workspaceFileScopeId: 'session-1', path: 'symlink-outside.txt' } },
                }),
              ).rejects.toMatchObject({ code: 'WORKSPACE_PATH_DENIED' })
              expect(dispatch).not.toHaveBeenCalled()
            },
          },
          {
            name: `${endpoint}: rejects directory symlink pointing outside workspace`,
            run: async () => {
              await expect(
                bridge.call({
                  endpoint,
                  payload: { args: { workspaceFileScopeId: 'session-1', path: 'symlink-dir/secret.txt' } },
                }),
              ).rejects.toMatchObject({ code: 'WORKSPACE_PATH_DENIED' })
              expect(dispatch).not.toHaveBeenCalled()
            },
          },
        ]),
        ...(process.platform !== 'win32'
          ? [
              {
                name: 'preserves POSIX backslashes in filename without path traversal',
                run: async () => {
                  await expect(
                    bridge.call({
                      endpoint: 'workspaceFiles/read',
                      payload: { args: { workspaceFileScopeId: 'session-1', path: 'escape\\secret.txt' } },
                    }),
                  ).resolves.toMatchObject({ ok: true })
                  expect(dispatch).toHaveBeenLastCalledWith(
                    'workspaceFiles/read',
                    expect.objectContaining({ args: expect.objectContaining({ path: 'escape\\secret.txt' }) }),
                    expect.any(AbortSignal),
                  )
                },
              },
              {
                name: 'permits legal POSIX backslash filename with leading dots (..\\notes.txt)',
                run: async () => {
                  await expect(
                    bridge.call({
                      endpoint: 'workspaceFiles/read',
                      payload: { args: { workspaceFileScopeId: 'session-1', path: '..\\notes.txt' } },
                    }),
                  ).resolves.toMatchObject({ ok: true })
                  expect(dispatch).toHaveBeenLastCalledWith(
                    'workspaceFiles/read',
                    expect.objectContaining({ args: expect.objectContaining({ path: '..\\notes.txt' }) }),
                    expect.any(AbortSignal),
                  )
                },
              },
            ]
          : []),
        ...(process.platform === 'win32'
          ? [
              {
                name: 'rejects Windows cross-drive access and accepts case-insensitive drive letter',
                run: async () => {
                  const rootParsed = parse(root)
                  const currentDrive = rootParsed.root.slice(0, 2)
                  const otherDrive = currentDrive.toUpperCase() === 'C:' ? 'D:' : 'C:'
                  const otherDrivePath = join(otherDrive + '\\', 'secret.txt')
                  await expect(
                    bridge.call({
                      endpoint: 'workspaceFiles/read',
                      payload: { args: { workspaceFileScopeId: 'session-1', path: otherDrivePath } },
                    }),
                  ).rejects.toMatchObject({ code: 'WORKSPACE_PATH_DENIED' })
                  expect(dispatch).not.toHaveBeenCalled()

                  const swappedDriveInside = (insideFile.startsWith(currentDrive.toLowerCase())
                    ? currentDrive.toUpperCase() + insideFile.slice(2)
                    : currentDrive.toLowerCase() + insideFile.slice(2))
                  await expect(
                    bridge.call({
                      endpoint: 'workspaceFiles/read',
                      payload: { args: { workspaceFileScopeId: 'session-1', path: swappedDriveInside } },
                    }),
                  ).resolves.toMatchObject({ ok: true })
                },
              },
            ]
          : []),
        {
          name: 'rejects missing workspace session identifier',
          run: async () => {
            await expect(
              bridge.call({
                endpoint: 'workspaceFiles/read',
                payload: { args: { path: 'inside.txt' } },
              }),
            ).rejects.toMatchObject({ code: 'WORKSPACE_UNAVAILABLE' })
          },
        },
        {
          name: 'rejects unresolvable workspace session scope',
          run: async () => {
            await expect(
              bridge.call({
                endpoint: 'workspaceFiles/read',
                payload: { args: { workspaceFileScopeId: 'missing-session', path: 'inside.txt' } },
              }),
            ).rejects.toMatchObject({ code: 'WORKSPACE_UNAVAILABLE' })
          },
        },
        {
          name: 'preserves official gateway dispatch semantics when file changes concurrently',
          run: async () => {
            const growDispatch = vi.fn(async () => {
              await writeFile(growFile, '123456789012345678901234')
              return {
                ok: true as const,
                value: { text: '123456789012345678901234', bytes: 24, absolutePath: growFile, eof: true },
              }
            })
            const growBridge = new HarnessRemoteBridge(
              gateway({ dispatch: growDispatch }),
              vi.fn(async () => undefined),
              undefined,
              undefined,
              undefined,
              undefined,
              async () => root,
            )
            const growResult = await growBridge.call({
              endpoint: 'workspaceFiles/read',
              payload: { args: { workspaceFileScopeId: 'session-1', path: 'grow.txt' } },
            })
            expect(growResult).toMatchObject({
              ok: true,
              value: {
                text: '123456789012345678901234',
                bytes: 24,
              },
            })
            expect(growDispatch).toHaveBeenCalled()
          },
        },
        {
          name: 'forwards official gateway errors without modification',
          run: async () => {
            const failingDispatch = vi.fn(async () => ({
              ok: false as const,
              error: { code: 'GATEWAY_ERROR', message: 'backend failed', details: {} },
            }))
            const failingBridge = new HarnessRemoteBridge(
              gateway({ dispatch: failingDispatch }),
              vi.fn(async () => undefined),
              undefined,
              undefined,
              undefined,
              undefined,
              async () => root,
            )
            await expect(
              failingBridge.call({
                endpoint: 'workspaceFiles/readBytes',
                payload: { args: { workspaceFileScopeId: 'session-1', path: 'inside.txt' } },
              }),
            ).resolves.toMatchObject({ ok: false, error: { code: 'GATEWAY_ERROR' } })
          },
        },
        {
          name: 'returns official gateway dispatch result for workspaceFiles/readAll',
          run: async () => {
            const readAllDispatch = vi.fn(async () => ({
              ok: true as const,
              value: { text: 'official text', absolutePath: insideFile },
            }))
            const readAllBridge = new HarnessRemoteBridge(
              gateway({ dispatch: readAllDispatch }),
              vi.fn(async () => undefined),
              undefined,
              undefined,
              undefined,
              undefined,
              async () => root,
            )
            const readAllResult = await readAllBridge.call({
              endpoint: 'workspaceFiles/readAll',
              payload: { args: { workspaceFileScopeId: 'session-1', path: 'inside.txt' } },
            })
            expect(readAllResult).toMatchObject({
              ok: true,
              value: {
                absolutePath: insideFile,
                text: 'official text',
              },
            })
          },
        },
        {
          name: 'materializes binary attachments and strips attachment wrapper for readBytes',
          run: async () => {
            const attachmentDispatch = vi.fn(async () => ({
              ok: true as const,
              value: { absolutePath: insideFile, data: null },
              attachments: [{ path: ['data'], bytes: Buffer.from('inside') }],
            }))
            const attachmentBridge = new HarnessRemoteBridge(
              gateway({ dispatch: attachmentDispatch }),
              vi.fn(async () => undefined),
              undefined,
              undefined,
              undefined,
              undefined,
              async () => root,
            )
            const attachmentResult = await attachmentBridge.call({
              endpoint: 'workspaceFiles/readBytes',
              payload: { args: { workspaceFileScopeId: 'session-1', path: 'inside.txt', range: { offset: 0, length: 6 } } },
            })
            expect(attachmentResult).toMatchObject({
              ok: true,
              value: {
                absolutePath: insideFile,
                data: Buffer.from('inside').toString('base64'),
              },
            })
            expect(attachmentResult).not.toHaveProperty('attachments')
          },
        },
        {
          name: 'rejects files exceeding MAX_READ_BYTES on readAll',
          run: async () => {
            await expect(
              bridge.call({
                endpoint: 'workspaceFiles/readAll',
                payload: { args: { workspaceFileScopeId: 'session-1', path: 'big.bin' } },
              }),
            ).rejects.toMatchObject({ code: 'WORKSPACE_TOO_LARGE' })
          },
        },
        {
          name: 'supports paginated reading on large files (> 4MB) via read',
          run: async () => {
            const pageResult = await bridge.call({
              endpoint: 'workspaceFiles/read',
              payload: { args: { workspaceFileScopeId: 'session-1', path: 'big.bin', range: { offset: 1, limit: 10 } } },
            })
            expect(pageResult).toMatchObject({
              ok: true,
              value: {
                absolutePath: bigFile,
                bytes: 5 * 1024 * 1024,
                text: 'first page lines of big file',
              },
            })
            expect(dispatch).toHaveBeenCalledWith(
              'workspaceFiles/read',
              expect.objectContaining({
                args: expect.objectContaining({ path: 'big.bin' }),
              }),
              expect.any(AbortSignal),
            )
          },
        },
        {
          name: 'resolves readBytes target relative to baseFile in sub-directory',
          run: async () => {
            dispatch.mockClear()
            const result = await bridge.call({
              endpoint: 'workspaceFiles/readBytes',
              payload: {
                args: {
                  workspaceFileScopeId: 'session-1',
                  path: 'sibling.txt',
                  options: { baseFile: 'sub/nested.txt' },
                },
              },
            })
            expect(result).toMatchObject({
              ok: true,
              value: {
                absolutePath: siblingFile,
                data: Buffer.from('sibling content in sub').toString('base64'),
              },
            })
            expect(dispatch).toHaveBeenCalledWith(
              'workspaceFiles/readBytes',
              expect.objectContaining({
                args: expect.objectContaining({ path: 'sub/sibling.txt' }),
              }),
              expect.any(AbortSignal),
            )
            const dispatchedArgs = (dispatch.mock.calls[0][1] as any)?.args
            expect(dispatchedArgs.options?.baseFile).toBeUndefined()
            expect(dispatchedArgs.baseFile).toBeUndefined()
          },
        },
        {
          name: 'resolves readBytes relative traversal (../inside.txt) using baseFile directory',
          run: async () => {
            dispatch.mockClear()
            const result = await bridge.call({
              endpoint: 'workspaceFiles/readBytes',
              payload: {
                args: {
                  workspaceFileScopeId: 'session-1',
                  path: '../inside.txt',
                  options: { baseFile: 'sub/nested.txt' },
                },
              },
            })
            expect(result).toMatchObject({
              ok: true,
              value: {
                absolutePath: insideFile,
                data: Buffer.from('inside content').toString('base64'),
              },
            })
            expect(dispatch).toHaveBeenCalledWith(
              'workspaceFiles/readBytes',
              expect.objectContaining({
                args: expect.objectContaining({ path: 'inside.txt' }),
              }),
              expect.any(AbortSignal),
            )
            const dispatchedArgs = (dispatch.mock.calls[0][1] as any)?.args
            expect(dispatchedArgs.options?.baseFile).toBeUndefined()
            expect(dispatchedArgs.baseFile).toBeUndefined()
          },
        },
        {
          name: 'rejects readBytes when baseFile is outside workspace (preventing target redirect)',
          run: async () => {
            dispatch.mockClear()
            await expect(
              bridge.call({
                endpoint: 'workspaceFiles/readBytes',
                payload: {
                  args: {
                    workspaceFileScopeId: 'session-1',
                    path: 'passwd',
                    options: { baseFile: outsideHostnameFile },
                  },
                },
              }),
            ).rejects.toMatchObject({ code: 'WORKSPACE_PATH_DENIED' })
            expect(dispatch).not.toHaveBeenCalled()
          },
        },
        {
          name: 'rejects readBytes when relative path escapes workspace via baseFile traversal',
          run: async () => {
            dispatch.mockClear()
            await expect(
              bridge.call({
                endpoint: 'workspaceFiles/readBytes',
                payload: {
                  args: {
                    workspaceFileScopeId: 'session-1',
                    path: '../../secret.txt',
                    options: { baseFile: 'sub/nested.txt' },
                  },
                },
              }),
            ).rejects.toMatchObject({ code: 'WORKSPACE_PATH_DENIED' })
            expect(dispatch).not.toHaveBeenCalled()
          },
        },
        {
          name: 'rejects readBytes when path is not relative when baseFile is provided',
          run: async () => {
            dispatch.mockClear()
            await expect(
              bridge.call({
                endpoint: 'workspaceFiles/readBytes',
                payload: {
                  args: {
                    workspaceFileScopeId: 'session-1',
                    path: '/secret.txt',
                    options: { baseFile: 'sub/nested.txt' },
                  },
                },
              }),
            ).rejects.toMatchObject({ code: 'WORKSPACE_PATH_DENIED' })
            expect(dispatch).not.toHaveBeenCalled()

            await expect(
              bridge.call({
                endpoint: 'workspaceFiles/readBytes',
                payload: {
                  args: {
                    workspaceFileScopeId: 'session-1',
                    path: 'file:///secret.txt',
                    options: { baseFile: 'sub/nested.txt' },
                  },
                },
              }),
            ).rejects.toMatchObject({ code: 'WORKSPACE_PATH_DENIED' })
            expect(dispatch).not.toHaveBeenCalled()
          },
        },
        {
          name: 'rejects readBytes when baseFile contains parent traversal segments (..)',
          run: async () => {
            dispatch.mockClear()
            await expect(
              bridge.call({
                endpoint: 'workspaceFiles/readBytes',
                payload: {
                  args: {
                    workspaceFileScopeId: 'session-1',
                    path: 'nested.txt',
                    options: { baseFile: '../secret.txt' },
                  },
                },
              }),
            ).rejects.toMatchObject({ code: 'WORKSPACE_PATH_DENIED' })
            expect(dispatch).not.toHaveBeenCalled()
          },
        },
        {
          name: 'supports bounded slice reading on large files (> 4MB) via readBytes',
          run: async () => {
            const bigFileResult = await bridge.call({
              endpoint: 'workspaceFiles/readBytes',
              payload: { args: { workspaceFileScopeId: 'session-1', path: 'big.bin', range: { offset: 0, length: 7 } } },
            })
            expect(bigFileResult).toMatchObject({
              ok: true,
              value: {
                absolutePath: bigFile,
                bytes: 5 * 1024 * 1024,
                data: Buffer.from('bigfile').toString('base64'),
              },
            })
          },
        },
        ...[
          { name: 'ordinary Relay', mode: 'Relay', member: false, limit: 20 },
          { name: 'member TURN', mode: 'TURN', member: true, limit: 32 },
          { name: 'direct LAN', mode: 'LAN', member: false, limit: 32 },
          { name: 'unknown transport', mode: undefined, member: true, limit: 20 },
        ].map(({ name, mode, member, limit }) => ({
          name: `preserves complete binary reads and enforces the ${name} limit`,
          run: async () => {
            const currentBridge = new HarnessRemoteBridge(
              gateway({ dispatch }),
              vi.fn(async () => undefined),
              undefined,
              '0.2.2-rc.5',
              undefined,
              undefined,
              async () => root,
              undefined, undefined, undefined, undefined, undefined, undefined,
              { mode: () => mode, member: () => member },
            )
            const preview = await open(join(root, 'preview.png'), 'w')
            try {
              await preview.truncate(limit * 1024 * 1024)
              const args = { workspaceFileScopeId: 'session-1', path: 'preview.png', options: {} }
              await currentBridge.call({ endpoint: 'workspaceFiles/readBytes', payload: { args } })
              expect(dispatch).toHaveBeenLastCalledWith('workspaceFiles/readBytes', { args }, expect.any(AbortSignal))
              await preview.truncate(limit * 1024 * 1024 + 1)
              await expect(currentBridge.call({
                endpoint: 'workspaceFiles/readBytes',
                payload: { args },
              })).rejects.toMatchObject({ code: 'WORKSPACE_TOO_LARGE' })
            } finally {
              await preview.close()
            }
          },
        })),
        {
          name: 'bounds oversized readBytes range.length to MAX_READ_BYTES',
          run: async () => {
            await bridge.call({
              endpoint: 'workspaceFiles/readBytes',
              payload: { args: { workspaceFileScopeId: 'session-1', path: 'big.bin', range: { offset: 0, length: 10 * 1024 * 1024 } } },
            })
            expect(dispatch).toHaveBeenCalledWith(
              'workspaceFiles/readBytes',
              expect.objectContaining({
                args: expect.objectContaining({
                  range: expect.objectContaining({ length: 4 * 1024 * 1024 }),
                }),
              }),
              expect.any(AbortSignal),
            )
          },
        },
        {
          name: 'bounds top-level length to MAX_READ_BYTES',
          run: async () => {
            await bridge.call({
              endpoint: 'workspaceFiles/readBytes',
              payload: { args: { workspaceFileScopeId: 'session-1', path: 'big.bin', offset: 0, length: 10 * 1024 * 1024 } },
            })
            expect(dispatch).toHaveBeenCalledWith(
              'workspaceFiles/readBytes',
              expect.objectContaining({
                args: expect.objectContaining({
                  length: 4 * 1024 * 1024,
                }),
              }),
              expect.any(AbortSignal),
            )
          },
        },
        {
          name: 'normalizes conflicting options.range and top-level length',
          run: async () => {
            await bridge.call({
              endpoint: 'workspaceFiles/readBytes',
              payload: { args: { workspaceFileScopeId: 'session-1', path: 'big.bin', options: { range: { offset: 0, length: 1 } }, length: 10 * 1024 * 1024 } },
            })
            expect(dispatch).toHaveBeenCalledWith(
              'workspaceFiles/readBytes',
              expect.objectContaining({
                args: expect.objectContaining({
                  length: 1,
                  options: expect.objectContaining({ range: expect.objectContaining({ length: 1 }) }),
                }),
              }),
              expect.any(AbortSignal),
            )
          },
        },
        {
          name: 'defaults omitted length to MAX_READ_BYTES',
          run: async () => {
            await bridge.call({
              endpoint: 'workspaceFiles/readBytes',
              payload: { args: { workspaceFileScopeId: 'session-1', path: 'big.bin', range: { offset: 0 } } },
            })
            expect(dispatch).toHaveBeenCalledWith(
              'workspaceFiles/readBytes',
              expect.objectContaining({
                args: expect.objectContaining({
                  range: expect.objectContaining({ length: 4 * 1024 * 1024 }),
                }),
              }),
              expect.any(AbortSignal),
            )
          },
        },
        {
          name: 'replaces string length with bounded numeric length',
          run: async () => {
            await bridge.call({
              endpoint: 'workspaceFiles/readBytes',
              payload: { args: { workspaceFileScopeId: 'session-1', path: 'big.bin', length: '99999999' } },
            })
            expect(dispatch).toHaveBeenCalledWith(
              'workspaceFiles/readBytes',
              expect.objectContaining({
                args: expect.objectContaining({
                  length: 4 * 1024 * 1024,
                }),
              }),
              expect.any(AbortSignal),
            )
          },
        },
        {
          name: 'rejects ancestor directory replaced with external symlink',
          run: async () => {
            const fakeAncestorDir = join(root, 'ancestor-link')
            await symlink(outside, fakeAncestorDir, process.platform === 'win32' ? 'junction' : 'dir')
            await expect(
              bridge.call({
                endpoint: 'workspaceFiles/read',
                payload: { args: { workspaceFileScopeId: 'session-1', path: 'ancestor-link/secret.txt' } },
              }),
            ).rejects.toMatchObject({ code: 'WORKSPACE_PATH_DENIED' })
          },
        },
        {
          name: 'rejects internal ancestor directory symlinks',
          run: async () => {
            const actualSubDir = join(root, 'actual-sub')
            await mkdir(actualSubDir)
            await writeFile(join(actualSubDir, 'sub.txt'), 'sub content')
            const internalSymlinkDir = join(root, 'internal-symlink-dir')
            await symlink(actualSubDir, internalSymlinkDir, process.platform === 'win32' ? 'junction' : 'dir')
            await expect(
              bridge.call({
                endpoint: 'workspaceFiles/read',
                payload: { args: { workspaceFileScopeId: 'session-1', path: 'internal-symlink-dir/sub.txt' } },
              }),
            ).rejects.toMatchObject({ code: 'WORKSPACE_PATH_DENIED' })
          },
        },
      ]

      await runScenarios(scenarios, async () => {
        dispatch.mockClear()
      })

      await bridge.closeAll()
    } finally {
      await rm(root, { recursive: true, force: true })
      await rm(outside, { recursive: true, force: true })
    }
  })
})

it('accepts absolute file paths through the trusted cwd alias without accepting other symlinks', async () => {
  const fixture = await createWorkspaceFixture('.remote-cwd-alias-')
  let bridge: HarnessRemoteBridge | undefined
  try {
    const workspace = join(fixture, 'workspace')
    await mkdir(workspace)
    const root = await realpath(workspace)
    const cwd = join(fixture, 'trusted-cwd')
    const otherAlias = join(fixture, 'untrusted-alias')
    await symlink(root, cwd, process.platform === 'win32' ? 'junction' : 'dir')
    await symlink(root, otherAlias, process.platform === 'win32' ? 'junction' : 'dir')
    await writeFile(join(root, 'inside.txt'), 'inside')
    await writeFile(join(fixture, 'outside.txt'), 'outside')
    await symlink(join(root, 'inside.txt'), join(root, 'internal-link.txt'), 'file')
    const dispatch = vi.fn(async () => ({ ok: true as const, value: {} }))
    bridge = new HarnessRemoteBridge(gateway({ dispatch }), vi.fn(async () => undefined),
      undefined, undefined, undefined, undefined, async () => cwd)
    for (const endpoint of ['workspaceFiles/read', 'workspaceFiles/readBytes', 'workspaceFiles/readAll']) {
      for (const path of [join(cwd, 'inside.txt'), join(root, 'inside.txt')]) {
        await expect(bridge.call({ endpoint, payload: { args: { workspaceFileScopeId: 'session-1', path } } }))
          .resolves.toMatchObject({ ok: true })
        expect(dispatch).toHaveBeenLastCalledWith(endpoint,
          expect.objectContaining({ args: expect.objectContaining({ path: 'inside.txt' }) }), expect.any(AbortSignal))
      }
      for (const path of [join(fixture, 'outside.txt'), join(otherAlias, 'inside.txt'), join(cwd, 'internal-link.txt')]) {
        dispatch.mockClear()
        await expect(bridge.call({ endpoint, payload: { args: { workspaceFileScopeId: 'session-1', path } } }))
          .rejects.toMatchObject({ code: 'WORKSPACE_PATH_DENIED' })
        expect(dispatch).not.toHaveBeenCalled()
      }
    }
  } finally {
    await bridge?.closeAll()
    await rm(fixture, { recursive: true, force: true })
  }
})

function stubTerminalSpawner(): RemoteTerminalSpawner {
  return async (): Promise<RemoteTerminalProcess> => ({
    output: (async function* () { return })(),
    write: () => undefined,
    resize: () => undefined,
    terminate: () => undefined,
    completed: Promise.resolve({ exitCode: 0 }),
  })
}

function gateway(overrides: Partial<LocalTypertGateway> = {}): LocalTypertGateway {
  return {
    invoke: async () => undefined,
    dispatch: async () => ({ ok: true }),
    open: async () => (async function* () { return })(),
    failure: () => ({ code: 'internal', message: 'Request failed.', details: {} }),
    supportsCarrier: true,
    ...overrides,
  }
}


describe('HarnessRemoteBridge 0.2.2 attachment reference recovery', () => {
  const reference = { attachmentId: 'a1', mediaType: 'image/png', bytes: 79, width: 1, height: 1, name: 'a.png' }

  it('fills request.attachment from persisted events for an id-only client', async () => {
    const events = [{ data: { message: { content: [{ type: 'image', attachment: reference }] } } }]
    const dispatch = vi.fn(async (method: string, _payload: unknown) => {
      if (method === 'session/events') return { ok: true as const, value: { events } }
      return { ok: true as const, value: { attachment: reference, data: '' } }
    })
    const bridge = new HarnessRemoteBridge(gateway({ dispatch }), vi.fn(), undefined, '0.2.2')
    await bridge.call({ endpoint: 'session/attachment', payload: { args: { request: { sessionId: 's1', attachmentId: 'a1' } } } })
    const attachmentCall = dispatch.mock.calls.find(([method]) => method === 'session/attachment')
    expect(attachmentCall?.[1]).toEqual({
      args: { request: { sessionId: 's1', attachmentId: 'a1', attachment: reference } },
    })
    expect(dispatch.mock.calls.some(([method]) => method === 'session/events')).toBe(true)
  })

  it('recovers an older attachment from 0.4 events using the earliest record as the exclusive boundary', async () => {
    const dispatch = vi.fn<LocalTypertGateway['dispatch']>()
      .mockResolvedValueOnce({ ok: true, value: { cursor: 30, records: [{ event: { seq: 12 } }], hasMore: true } })
      .mockResolvedValueOnce({ ok: true, value: { records: [{ event: { seq: 3, data: { content: [{ type: 'image', attachment: reference }] } } }] } })
      .mockResolvedValueOnce({ ok: true })
    const bridge = new HarnessRemoteBridge(gateway({ dispatch }), vi.fn(), undefined, '0.4.0-alpha.1')
    await bridge.call({ endpoint: 'session/attachment', payload: { args: { request: { sessionId: 's1', attachmentId: 'a1' } } } })
    expect(dispatch.mock.calls.map(([endpoint]) => endpoint)).toEqual(['session/events', 'session/events', 'session/attachment'])
    expect(dispatch.mock.calls[1]?.[1]).toMatchObject({ args: { request: { beforeSeq: 12 } } })
    expect(dispatch.mock.calls[2]?.[1]).toMatchObject({ args: { request: { attachment: reference } } })
  })

  it('keeps the id-only request unchanged when no persisted reference is found', async () => {
    const dispatch = vi.fn(async (_method: string, _payload: unknown) => ({ ok: true as const, value: { attachment: reference, data: '' } }))
    const bridge = new HarnessRemoteBridge(gateway({ dispatch }), vi.fn(), undefined, '0.2.2')
    await bridge.call({ endpoint: 'session/attachment', payload: { args: { request: { sessionId: 's1', attachmentId: 'a1' } } } })
    const attachmentCall = dispatch.mock.calls.filter(([method]) => method === 'session/attachment').at(-1)
    expect(attachmentCall?.[1]).toEqual({ args: { request: { sessionId: 's1', attachmentId: 'a1' } } })
  })

  it('falls back across event endpoints when the first one is unavailable', async () => {
    const records = [{ message: { content: [{ type: 'image', attachment: reference }] } }]
    const dispatch = vi.fn(async (method: string, _payload: unknown) => {
      if (method === 'session/events') return { ok: false as const, error: { code: 'unsupported', message: '', details: {} } }
      if (method === 'session/history') return { ok: true as const, value: { records } }
      return { ok: true as const, value: { attachment: reference, data: '' } }
    })
    const bridge = new HarnessRemoteBridge(gateway({ dispatch }), vi.fn(), undefined, '0.2.2-rc.1')
    await bridge.call({ endpoint: 'session/attachment', payload: { args: { request: { sessionId: 's1', attachmentId: 'a1' } } } })
    const attachmentCall = dispatch.mock.calls.find(([method]) => method === 'session/attachment')
    expect(attachmentCall?.[1]).toEqual({
      args: { request: { sessionId: 's1', attachmentId: 'a1', attachment: reference } },
    })
  })

  it('strips the attachment field for older Hosts without querying events', async () => {
    const dispatch = vi.fn(async (_method: string, _payload: unknown) => ({ ok: true as const, value: { attachment: reference, data: '' } }))
    const bridge = new HarnessRemoteBridge(gateway({ dispatch }), vi.fn(), undefined, '0.2.1-rc.5')
    await bridge.call({
      endpoint: 'session/attachment',
      payload: { args: { request: { sessionId: 's1', attachment: reference } } },
    })
    expect(dispatch).toHaveBeenCalledTimes(1)
    expect(dispatch.mock.lastCall?.[1]).toEqual({ args: { request: { sessionId: 's1', attachmentId: 'a1' } } })
  })
})

describe('HarnessRemoteBridge agentTeams/setEnabled allowlist', () => {
  it('forwards agentTeams/setEnabled unary calls and rejects streams or wider agentTeams methods', async () => {
    await runScenarios([
      {
        name: 'allows unary agentTeams/setEnabled true and false with args preserved',
        run: async () => {
          for (const enabled of [true, false]) {
            const dispatch = vi.fn(async () => ({ ok: true as const, value: undefined }))
            const bridge = new HarnessRemoteBridge(gateway({ dispatch }), vi.fn())
            const payload = { args: { agentId: 's1', enabled } }
            await expect(bridge.call({ endpoint: 'agentTeams/setEnabled', payload })).resolves.toEqual({ ok: true, value: undefined })
            expect(dispatch).toHaveBeenCalledWith('agentTeams/setEnabled', payload, expect.any(AbortSignal))
          }
        },
      },
      {
        name: 'preserves native gateway errors from agentTeams/setEnabled',
        run: async () => {
          const failure = { ok: false as const, error: { code: 'gateway/invocation-unavailable', message: 'Unavailable', details: {} } }
          const dispatch = vi.fn(async () => failure)
          const bridge = new HarnessRemoteBridge(gateway({ dispatch }), vi.fn())
          await expect(bridge.call({
            endpoint: 'agentTeams/setEnabled',
            payload: { args: { agentId: 's1', enabled: true } },
          })).resolves.toEqual(failure)
        },
      },
      {
        name: 'rejects agentTeams/setEnabled stream opens and non-allowlisted agentTeams endpoints',
        run: async () => {
          const dispatch = vi.fn()
          const open = vi.fn()
          const bridge = new HarnessRemoteBridge(gateway({ dispatch, open }), vi.fn())
          await expect(bridge.openStream({
            streamId: 'team-stream',
            endpoint: 'agentTeams/setEnabled',
            payload: { args: { agentId: 's1', enabled: true } },
          })).rejects.toMatchObject({ code: 'METHOD_NOT_ALLOWED' })
          for (const disallowed of ['agentTeams/list', 'agentTeams/create', 'agentTeams/delete']) {
            await expect(bridge.call({
              endpoint: disallowed,
              payload: { args: { agentId: 's1' } },
            })).rejects.toMatchObject({ code: 'METHOD_NOT_ALLOWED' })
          }
          expect(dispatch).not.toHaveBeenCalled()
          expect(open).not.toHaveBeenCalled()
        },
      },
    ])
  })
})

describe('HarnessRemoteBridge dsBot/* allowlist', () => {
  it('enforces unary dsBot/call and stream dsBot/feed separation and rejects other dsBot/* methods', async () => {
    const callPayload = { args: { endpoint: 'hello', payload: { api: [1] } } }
    const callOutcome = { ok: true as const, value: { ok: true, value: { api: 1, capabilities: ['rpc'] } } }
    const dispatch = vi.fn(async () => callOutcome)
    const open = vi.fn(async () => (async function* () {
      yield { event: 'hello', data: { revision: 1, api: 1, boot: 'b1', seq: 0 } }
      yield { event: 'live', data: { phone: { ssh: {} }, cloudAuth: {}, work: { workers: {} } } }
    })())
    const publish = vi.fn(async () => undefined)
    const bridge = new HarnessRemoteBridge(gateway({ dispatch, open }), publish)

    await expect(bridge.call({ endpoint: 'dsBot/call', payload: callPayload })).resolves.toEqual({
      ok: true, value: { ok: true, value: { api: 1, capabilities: ['rpc', 'remote-worker-routes'] } },
    })
    expect(dispatch).toHaveBeenCalledTimes(1)
    expect(dispatch).toHaveBeenCalledWith('dsBot/call', callPayload, expect.any(AbortSignal))
    await expect(bridge.openStream({ streamId: 'dsbot-call-stream', endpoint: 'dsBot/call', payload: callPayload }))
      .rejects.toMatchObject({ code: 'METHOD_NOT_ALLOWED' })
    expect(open).not.toHaveBeenCalled()

    const feedPayload = { args: {} }
    await expect(bridge.openStream({ streamId: 'dsbot-feed-1', endpoint: 'dsBot/feed', payload: feedPayload }))
      .resolves.toEqual({ opened: true, streamId: 'dsbot-feed-1' })
    expect(open).toHaveBeenCalledWith('dsBot/feed', feedPayload, expect.any(AbortSignal))
    await vi.waitFor(() => expect(publish).toHaveBeenCalledWith('harness.remote.stream.closed', {
      streamId: 'dsbot-feed-1',
      reason: 'completed',
    }))
    expect(publish).toHaveBeenCalledWith('harness.remote.frame', {
      streamId: 'dsbot-feed-1',
      hasValue: true,
      value: { event: 'hello', data: { revision: 1, api: 1, boot: 'b1', seq: 0 } },
    })
    expect(publish).toHaveBeenCalledWith('harness.remote.frame', {
      streamId: 'dsbot-feed-1', hasValue: true,
      value: { event: 'live', data: { phone: {}, work: { workers: {} } } },
    })
    await expect(bridge.call({ endpoint: 'dsBot/feed', payload: feedPayload }))
      .rejects.toMatchObject({ code: 'METHOD_NOT_ALLOWED' })
    expect(dispatch).toHaveBeenCalledTimes(1)

    for (const rejected of ['dsBot/other', 'dsBot/admin']) {
      await expect(bridge.call({ endpoint: rejected, payload: { args: {} } }))
        .rejects.toMatchObject({ code: 'METHOD_NOT_ALLOWED' })
      await expect(bridge.openStream({ streamId: 'dsbot-rejected', endpoint: rejected, payload: { args: {} } }))
        .rejects.toMatchObject({ code: 'METHOD_NOT_ALLOWED' })
    }

    const callTransferId = '00000000-0000-4000-8000-0000000000d1'
    const callBytes = new TextEncoder().encode(JSON.stringify({ endpoint: 'dsBot/call', payload: callPayload }))
    expect(bridge.openTransfer({ transferId: callTransferId, totalBytes: callBytes.byteLength, totalChunks: 1 }))
      .toEqual({ opened: true, transferId: callTransferId })
    expect(bridge.appendTransfer({ transferId: callTransferId, index: 0, data: Buffer.from(callBytes).toString('base64') }))
      .toEqual({ accepted: true, transferId: callTransferId, index: 0 })
    await expect(bridge.commitTransfer({ transferId: callTransferId })).resolves.toEqual({
      kind: 'inline',
      response: { ok: true, value: { ok: true, value: { api: 1, capabilities: ['rpc', 'remote-worker-routes'] } } },
    })

    const feedTransferId = '00000000-0000-4000-8000-0000000000d2'
    const feedBytes = new TextEncoder().encode(JSON.stringify({ endpoint: 'dsBot/feed', payload: feedPayload }))
    bridge.openTransfer({ transferId: feedTransferId, totalBytes: feedBytes.byteLength, totalChunks: 1 })
    bridge.appendTransfer({ transferId: feedTransferId, index: 0, data: Buffer.from(feedBytes).toString('base64') })
    await expect(bridge.commitTransfer({ transferId: feedTransferId }))
      .rejects.toMatchObject({ code: 'METHOD_NOT_ALLOWED' })

    await bridge.closeAll()
  })

  it('forwards successful dsBot/call responses to forwardedEventsObserver.onDsBotCall without disrupting RPC', async () => {
    const observed: Array<{ body: { endpoint: string; payload?: Record<string, unknown> | null }; result: unknown }> = []
    let shouldThrow = false
    const observer = {
      onFrame: vi.fn(),
      onDsBotCall: vi.fn((body: { endpoint: string; payload?: Record<string, unknown> | null }, result: unknown) => {
        observed.push({ body, result })
        if (shouldThrow) throw new Error('observer boom')
      }),
    }
    const dispatch = vi.fn(async (_method: string, payload: unknown) => {
      const endpoint = (payload as { args?: { endpoint?: string } })?.args?.endpoint
      if (endpoint === 'diagnostics') {
        return { ok: false as const, error: { code: 'gateway/invocation-unavailable', message: 'unavailable', details: {} } }
      }
      if (endpoint === 'efforts') {
        return { ok: true as const, value: 'plain-string' }
      }
      return { ok: true as const, value: { ok: true, value: { resolved: endpoint } } }
    })
    const bridge = new HarnessRemoteBridge(
      gateway({ dispatch }),
      vi.fn(async () => undefined),
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      observer,
    )

    // Direct unary call with object payload
    await expect(bridge.call({
      endpoint: 'dsBot/call',
      payload: { args: { endpoint: 'approval-answer', payload: { id: 'apr-1', choice: 'allow' } } },
    })).resolves.toEqual({ ok: true, value: { ok: true, value: { resolved: 'approval-answer' } } })

    // Direct unary call with omitted payload normalizes payload to null
    await bridge.call({ endpoint: 'dsBot/call', payload: { args: { endpoint: 'state' } } })

    // Failed native result, non-record value, and invalid/missing endpoint must be skipped
    await bridge.call({ endpoint: 'dsBot/call', payload: { args: { endpoint: 'diagnostics' } } })
    await bridge.call({ endpoint: 'dsBot/call', payload: { args: { endpoint: 'efforts' } } })
    await expect(bridge.call({ endpoint: 'dsBot/call', payload: { args: {} } }))
      .rejects.toMatchObject({ code: 'INVALID_MESSAGE' })

    // Observer exception must not disrupt RPC settlement (including chunked transfer commit)
    shouldThrow = true
    const transferId = '00000000-0000-4000-8000-0000000000d3'
    const transferBytes = new TextEncoder().encode(JSON.stringify({
      endpoint: 'dsBot/call',
      payload: { args: { endpoint: 'notices', payload: { since: 1 } } },
    }))
    bridge.openTransfer({ transferId, totalBytes: transferBytes.byteLength, totalChunks: 1 })
    bridge.appendTransfer({ transferId, index: 0, data: Buffer.from(transferBytes).toString('base64') })
    await expect(bridge.commitTransfer({ transferId })).resolves.toEqual({
      kind: 'inline',
      response: { ok: true, value: { ok: true, value: { resolved: 'notices' } } },
    })

    expect(observed).toEqual([
      {
        body: { endpoint: 'approval-answer', payload: { id: 'apr-1', choice: 'allow' } },
        result: { ok: true, value: { resolved: 'approval-answer' } },
      },
      {
        body: { endpoint: 'state', payload: null },
        result: { ok: true, value: { resolved: 'state' } },
      },
      {
        body: { endpoint: 'notices', payload: { since: 1 } },
        result: { ok: true, value: { resolved: 'notices' } },
      },
    ])

    await bridge.closeAll()
  })
})

describe('HarnessRemoteBridge HostSessionListCache integration', () => {
  it('caches and coalesces default session/list, bypasses parameterized requests, invalidates on mutations and $events, reuses cache in idle $events fallback, and logs redacted metrics', async () => {
    const info = vi.fn()
    const debug = vi.fn()
    const warn = vi.fn()
    const logger = { debug, info, warn, error: vi.fn() } as never

    let listCalls = 0
    const dispatch = vi.fn(async (endpoint: string, _payload: unknown) => {
      if (endpoint === 'session/list') {
        listCalls += 1
        return {
          ok: true as const,
          value: {
            items: [{
              sessionId: 'secret-session-id',
              cwd: '/private/user/secret-workspace',
              title: 'Secret Session Title',
              prompt: 'Secret prompt content',
              updatedAt: listCalls,
            }],
          },
        }
      }
      return { ok: true as const, value: { ok: true } }
    })

    const eventsStream = createManualStream([{ type: 'ready', clientId: 'c1', host: { home: '/tmp' } }])
    const open = vi.fn(async (_endpoint: string, _payload: unknown, signal?: AbortSignal) => eventsStream.open(signal))

    const rootGateway = gateway({ dispatch, open })
    const cache = new HostSessionListCache(rootGateway)
    const bridge = new HarnessRemoteBridge(
      rootGateway,
      vi.fn(async () => undefined),
      logger,
      '0.2.2',
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      cache,
    )

    try {
      // First default session/list -> miss + debug log without sensitive values
      await bridge.call({ endpoint: 'session/list', payload: { args: { _request: {} } } })
      expect(listCalls).toBe(1)
      expect(debug).toHaveBeenCalledWith('harness session/list completed', expect.objectContaining({
        cache: 'miss',
        scannedCount: 1,
        returnedCount: 1,
        ok: true,
        durationMs: expect.any(Number),
        scanDurationMs: expect.any(Number),
      }))
      const serializedLogs = JSON.stringify([...info.mock.calls, ...debug.mock.calls])
      expect(serializedLogs).not.toMatch(/Secret Session Title|secret-workspace|secret-session-id|Secret prompt/)

      // Second default session/list -> hit + debug log (no info log)
      expect(info).not.toHaveBeenCalled()
      await bridge.call({ endpoint: 'session/list', payload: { args: { _request: {} } } })
      expect(listCalls).toBe(1)
      expect(info).not.toHaveBeenCalled()
      expect(debug).toHaveBeenCalledWith('harness session/list completed', expect.objectContaining({
        cache: 'hit',
        scannedCount: 1,
        returnedCount: 1,
        ok: true,
      }))

      // Read-only dsBot/call must NOT invalidate the session/list cache
      await bridge.call({ endpoint: 'dsBot/call', payload: { args: { endpoint: 'state' } } })
      await bridge.call({ endpoint: 'session/list', payload: { args: { _request: {} } } })
      expect(listCalls).toBe(1)

      // Parameterized session/list bypasses cache
      await bridge.call({ endpoint: 'session/list', payload: { args: { projectId: 'proj-1' } } })
      expect(listCalls).toBe(2)

      // Mutation endpoints invalidate cache
      await bridge.call({ endpoint: 'session/rename', payload: { args: { request: { sessionId: 'secret-session-id', title: 'New' } } } })
      await bridge.call({ endpoint: 'session/list', payload: { args: { _request: {} } } })
      expect(listCalls).toBe(3)

      await bridge.call({ endpoint: 'agentTeams/setEnabled', payload: { args: { agentId: 'secret-session-id', enabled: true } } })
      await bridge.call({ endpoint: 'session/list', payload: { args: { _request: {} } } })
      expect(listCalls).toBe(4)

      await bridge.call({ endpoint: 'models/initializeDefaultModel', payload: { args: { request: {} } } })
      await bridge.call({ endpoint: 'session/list', payload: { args: { _request: {} } } })
      expect(listCalls).toBe(5)

      // $events stream invalidation: api-session/activity keeps cache, api-session/status and api-session/updated invalidate
      await bridge.openStream({ streamId: 'events-cache', endpoint: '$events', payload: { args: {} } })
      await vi.waitFor(() => expect(eventsStream.isOpened()).toBe(true))
      eventsStream.push({ type: 'emit', event: 'api-session/activity', args: ['secret-session-id', 100] })
      await new Promise(resolve => setTimeout(resolve, 20))
      await bridge.call({ endpoint: 'session/list', payload: { args: { _request: {} } } })
      expect(listCalls).toBe(5)

      eventsStream.push({ type: 'emit', event: 'api-session/status', args: ['secret-session-id', false] })
      await vi.waitFor(async () => {
        await bridge.call({ endpoint: 'session/list', payload: { args: { _request: {} } } })
        expect(listCalls).toBe(6)
      })

      eventsStream.push({ type: 'emit', event: 'api-session/updated', args: [{ sessionId: 'secret-session-id' }] })
      await vi.waitFor(async () => {
        await bridge.call({ endpoint: 'session/list', payload: { args: { _request: {} } } })
        expect(listCalls).toBe(7)
      })
      eventsStream.end()

      // Idle $events fallback reuses cache without extra disk scan
      const missing = Object.assign(new Error('unavailable'), { code: 'gateway/service-unavailable' })
      open.mockImplementationOnce(async () => (async function* () { throw missing })())
      await bridge.openStream({ streamId: 'events-idle', endpoint: '$events', payload: { args: {} } })
      await vi.waitFor(() => expect(open).toHaveBeenCalledTimes(2))
      expect(listCalls).toBe(7)
    } finally {
      eventsStream.end()
      await bridge.closeAll()
      await cache.close()
    }
  })

  it('preserves full 60s waiter budget when a late session/list call coalesces onto a slow in-flight scan', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] })
    const dispatch = vi.fn((endpoint: string, _payload: unknown, signal: AbortSignal) => {
      if (endpoint !== 'session/list') {
        return Promise.resolve({ ok: true as const, value: {} })
      }
      return new Promise<{ ok: true; value: { items: unknown[] } }>((resolve, reject) => {
        const done = setTimeout(() => {
          resolve({
            ok: true,
            value: { items: [{ sessionId: 's-bridge-late', cwd: '/repo', updatedAt: 1 }] },
          })
        }, 62_000)
        signal.addEventListener('abort', () => {
          clearTimeout(done)
          reject(signal.reason ?? new DOMException('aborted', 'AbortError'))
        }, { once: true })
      })
    })
    const rootGateway = gateway({ dispatch })
    const cache = new HostSessionListCache(rootGateway)
    const bridge = new HarnessRemoteBridge(
      rootGateway,
      vi.fn(async () => undefined),
      undefined,
      '0.2.2',
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      cache,
    )
    try {
      const firstOutcome = bridge.call({ endpoint: 'session/list', payload: { args: { _request: {} } } }).then(
        result => ({ ok: true as const, result }),
        (error: unknown) => ({ ok: false as const, error }),
      )

      await vi.advanceTimersByTimeAsync(59_000)
      const secondCall = bridge.call({ endpoint: 'session/list', payload: { args: { _request: {} } } })
      expect(dispatch).toHaveBeenCalledTimes(1)

      await vi.advanceTimersByTimeAsync(1_000)
      expect(await firstOutcome).toMatchObject({ ok: false, error: { name: 'TimeoutError' } })

      await vi.advanceTimersByTimeAsync(2_000)
      await expect(secondCall).resolves.toEqual({
        ok: true,
        value: { items: [{ sessionId: 's-bridge-late', cwd: '/repo', updatedAt: 1 }] },
      })
      expect(dispatch).toHaveBeenCalledTimes(1)
    } finally {
      await bridge.closeAll()
      await cache.close()
      vi.useRealTimers()
    }
  })

  it('defaults omitted archivedFilter to all across Relay and LAN for legacy compatibility while enforcing explicit archivedFilter, stripping archived projections, rejecting archivedFilter on non-list endpoints, and leaving session/search unfiltered', async () => {
    const info = vi.fn()
    const debug = vi.fn()
    const logger = { debug, info, warn: vi.fn(), error: vi.fn() } as never
    const dispatch = vi.fn(async () => ({
      ok: true as const,
      value: {
        items: [
          {
            sessionId: 'active-1',
            title: 'Active Secret',
            updatedAt: 2,
            projections: { asOfSeq: 2, values: { title: 'Active Secret', summary: 'Active details' } },
          },
          {
            sessionId: 'arch-1',
            title: 'Archived Secret',
            updatedAt: 1,
            projections: { asOfSeq: 1, values: { title: 'Archived Secret', summary: 'Heavy archived details', turnOutline: [{ turn: 1 }] } },
          },
        ],
      },
    }))
    const rootGateway = gateway({ dispatch })
    const readArchived = () => ['arch-1']
    const cache = new HostSessionListCache(rootGateway, { readArchivedSessionIds: readArchived })
    const makeBridge = (mode?: 'LAN' | 'P2P' | 'TURN' | 'Relay', withCache = true) => new HarnessRemoteBridge(
      rootGateway,
      vi.fn(async () => undefined),
      logger,
      '0.2.2',
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      withCache ? cache : undefined,
      undefined,
      mode === undefined ? undefined : { mode: () => mode },
      readArchived,
    )
    const relayBridge = makeBridge('Relay', true)
    const lanBridge = makeBridge('LAN', true)
    const uncachedRelayBridge = makeBridge('Relay', false)

    try {
      await expect(relayBridge.call({
        endpoint: 'session/search',
        payload: { args: { query: 'test' } },
        archivedFilter: 'active',
      })).rejects.toMatchObject({ code: 'INVALID_MESSAGE' })

      // Omitted archivedFilter on Relay defaults to all (preserving legacy/dsh-Go All/Archived views) with title-only archived rows.
      const relayDefault = await relayBridge.call({
        endpoint: 'session/list',
        payload: { args: { _request: {} } },
      })
      expect(relayDefault).toEqual({
        ok: true,
        value: {
          items: [
            {
              sessionId: 'active-1',
              title: 'Active Secret',
              updatedAt: 2,
              projections: { asOfSeq: 2, values: { title: 'Active Secret', summary: 'Active details' } },
            },
            {
              sessionId: 'arch-1',
              title: 'Archived Secret',
              updatedAt: 1,
              projections: { asOfSeq: 1, values: { title: 'Archived Secret' } },
            },
          ],
        },
      })
      expect(dispatch).toHaveBeenCalledWith('session/list', { args: { _request: {} } }, expect.any(AbortSignal))
      expect(debug).toHaveBeenCalledWith('harness session/list completed', expect.objectContaining({
        scannedCount: 2,
        returnedCount: 2,
        cache: 'miss',
      }))

      // Explicit archivedFilter='active' from capable clients excludes archived rows on Relay.
      const relayActive = await relayBridge.call({
        endpoint: 'session/list',
        payload: { args: { _request: {} } },
        archivedFilter: 'active',
      })
      expect(relayActive).toEqual({
        ok: true,
        value: {
          items: [
            {
              sessionId: 'active-1',
              title: 'Active Secret',
              updatedAt: 2,
              projections: { asOfSeq: 2, values: { title: 'Active Secret', summary: 'Active details' } },
            },
          ],
        },
      })

      // Omitted archivedFilter on LAN also defaults to all with title-only archived rows.
      const lanDefault = await lanBridge.call({
        endpoint: 'session/list',
        payload: { args: { _request: {} } },
      })
      expect(lanDefault).toEqual(relayDefault)

      // Explicit archivedFilter='active' excludes archived rows on LAN.
      const lanActive = await lanBridge.call({
        endpoint: 'session/list',
        payload: { args: { _request: {} } },
        archivedFilter: 'active',
      })
      expect((lanActive as { ok: true; value: { items: Array<{ sessionId: string }> } }).value.items.map(i => i.sessionId)).toEqual([
        'active-1',
      ])

      const archivedCached = await relayBridge.call({
        endpoint: 'session/list',
        payload: { args: { _request: {} } },
        archivedFilter: 'archived',
      })
      expect(archivedCached).toEqual({
        ok: true,
        value: {
          items: [
            {
              sessionId: 'arch-1',
              title: 'Archived Secret',
              updatedAt: 1,
              projections: { asOfSeq: 1, values: { title: 'Archived Secret' } },
            },
          ],
        },
      })
      expect(dispatch).toHaveBeenCalledTimes(1)

      // Parameterized session/list bypasses cache, defaults omitted filter to all on Relay, filters explicit active, and strips archivedFilter upstream.
      const parameterizedLegacyRelay = await relayBridge.call({
        endpoint: 'session/list',
        payload: { args: { projectId: 'proj-1' } },
      })
      expect(parameterizedLegacyRelay).toEqual(relayDefault)
      expect(dispatch).toHaveBeenLastCalledWith('session/list', { args: { projectId: 'proj-1' } }, expect.any(AbortSignal))

      const parameterized = await lanBridge.call({
        endpoint: 'session/list',
        payload: { args: { projectId: 'proj-1' } },
        archivedFilter: 'active',
      })
      expect(parameterized).toEqual({
        ok: true,
        value: {
          items: [
            {
              sessionId: 'active-1',
              title: 'Active Secret',
              updatedAt: 2,
              projections: { asOfSeq: 2, values: { title: 'Active Secret', summary: 'Active details' } },
            },
          ],
        },
      })
      expect(dispatch).toHaveBeenLastCalledWith('session/list', { args: { projectId: 'proj-1' } }, expect.any(AbortSignal))

      // Uncached bridge applies legacy default ('all' on Relay) + explicit filter + title-only stripping and leaves session/search unfiltered.
      const uncachedRelayDefault = await uncachedRelayBridge.call({
        endpoint: 'session/list',
        payload: { args: { _request: {} } },
      })
      expect(uncachedRelayDefault).toEqual(relayDefault)

      const uncachedArchived = await uncachedRelayBridge.call({
        endpoint: 'session/list',
        payload: { args: { _request: {} } },
        archivedFilter: 'archived',
      })
      expect(uncachedArchived).toEqual({
        ok: true,
        value: {
          items: [
            {
              sessionId: 'arch-1',
              title: 'Archived Secret',
              updatedAt: 1,
              projections: { asOfSeq: 1, values: { title: 'Archived Secret' } },
            },
          ],
        },
      })
      const searchResult = await uncachedRelayBridge.call({
        endpoint: 'session/search',
        payload: { args: { query: 'Secret' } },
      })
      expect((searchResult as { ok: true; value: { items: Array<{ sessionId: string }> } }).value.items.map(i => i.sessionId)).toEqual([
        'active-1',
        'arch-1',
      ])
    } finally {
      await relayBridge.closeAll()
      await lanBridge.closeAll()
      await uncachedRelayBridge.closeAll()
      await cache.close()
    }
  })

  it('rejects outside-root workspaceFiles/read without rescanning session/list after TTL expiry or prompt/status invalidations, and evicts roots on removal/workspace delete (#1287)', async () => {
    const workspaceDir = await createWorkspaceFixture('dsh-bridge-outside-root-')
    const outsideFile = join(parse(workspaceDir).root, 'outside-secret.txt')
    let now = 1_000
    let listCalls = 0
    let includeSession = true
    const eventsStream = createManualStream([{ type: 'ready', clientId: 'c1', host: { home: '/tmp' } }])
    const dispatch = vi.fn(async (endpoint: string) => {
      if (endpoint === 'session/list') {
        listCalls += 1
        return {
          ok: true as const,
          value: {
            items: includeSession ? [{ sessionId: 's-1287', cwd: workspaceDir, updatedAt: listCalls }] : [],
          },
        }
      }
      return { ok: true as const, value: { ok: true } }
    })
    const open = vi.fn(async (_endpoint: string, _payload: unknown, signal?: AbortSignal) => eventsStream.open(signal))
    const publish = vi.fn(async () => undefined)
    const rootGateway = gateway({ dispatch, open })
    const cache = new HostSessionListCache(rootGateway, { ttlMs: 30_000, now: () => now })
    const bridge = new HarnessRemoteBridge(
      rootGateway,
      publish,
      undefined,
      '0.4.0-rc.1',
      undefined,
      undefined,
      (sessionId, signal) => cache.resolveWorkspaceRoot(sessionId, signal),
      undefined,
      undefined,
      undefined,
      undefined,
      cache,
    )

    try {
      // Initial session/list warms the durable workspace root.
      await bridge.call({ endpoint: 'session/list', payload: { args: { _request: {} } } })
      expect(listCalls).toBe(1)

      // Expire the 30s session/list TTL and trigger prompt + $events status invalidations.
      now += 90_000
      await bridge.call({ endpoint: 'session/prompt', payload: { args: { sessionId: 's-1287', content: [] } } })
      await bridge.openStream({ streamId: 'events-1287', endpoint: '$events', payload: { args: {} } })
      await vi.waitFor(() => expect(eventsStream.isOpened()).toBe(true))
      const countBeforeStatus = publish.mock.calls.length
      eventsStream.push({ type: 'emit', event: 'api-session/status', args: ['s-1287', true] })
      await vi.waitFor(() => expect(publish.mock.calls.length).toBeGreaterThan(countBeforeStatus))

      // outside-root workspaceFiles/read must reject immediately without triggering any session/list scan.
      await expect(bridge.call({
        endpoint: 'workspaceFiles/read',
        payload: { args: { workspaceFileScopeId: 's-1287', path: outsideFile } },
      })).rejects.toMatchObject({ code: 'WORKSPACE_PATH_DENIED', details: { reason: 'outside-root' } })
      expect(listCalls).toBe(1)

      // api-session/added warms a brand-new session's workspace root with 0 session/list scans.
      const countBeforeAdded = publish.mock.calls.length
      eventsStream.push({ type: 'emit', event: 'api-session/added', args: [{ sessionId: 's-added', cwd: workspaceDir }] })
      await vi.waitFor(() => expect(publish.mock.calls.length).toBeGreaterThan(countBeforeAdded))
      await expect(bridge.call({
        endpoint: 'workspaceFiles/read',
        payload: { args: { workspaceFileScopeId: 's-added', path: outsideFile } },
      })).rejects.toMatchObject({ code: 'WORKSPACE_PATH_DENIED', details: { reason: 'outside-root' } })
      expect(listCalls).toBe(1)

      // api-session/removed evicts the session root so subsequent access re-verifies with Host authority.
      includeSession = false
      const countBeforeRemoved = publish.mock.calls.length
      eventsStream.push({ type: 'emit', event: 'api-session/removed', args: ['s-1287'] })
      await vi.waitFor(() => expect(publish.mock.calls.length).toBeGreaterThan(countBeforeRemoved))
      await expect(cache.resolveWorkspaceRoot('s-1287', new AbortController().signal)).resolves.toBeUndefined()
      expect(listCalls).toBe(2)

      // workspace/delete clears all cached workspace roots.
      await bridge.call({ endpoint: 'workspace/delete', payload: { args: { request: { workspaceId: 'ws-1' } } } })
      await expect(bridge.call({
        endpoint: 'workspaceFiles/read',
        payload: { args: { workspaceFileScopeId: 's-added', path: outsideFile } },
      })).rejects.toMatchObject({ code: 'WORKSPACE_UNAVAILABLE', details: { reason: 'authority-unavailable' } })
      expect(listCalls).toBe(3)

      // Parameterized (non-cached) session/list responses must not repopulate deleted workspace roots.
      includeSession = true
      await bridge.call({ endpoint: 'session/list', payload: { args: { projectId: 'proj-stale' } } })
      includeSession = false
      await expect(bridge.call({
        endpoint: 'workspaceFiles/read',
        payload: { args: { workspaceFileScopeId: 's-1287', path: outsideFile } },
      })).rejects.toMatchObject({ code: 'WORKSPACE_UNAVAILABLE', details: { reason: 'authority-unavailable' } })
    } finally {
      eventsStream.end()
      await bridge.closeAll()
      await cache.close()
    }
  })
})

describe('HarnessRemoteBridge strict Typert envelope validation', () => {
  it('rejects shadowed and malformed settings mutation envelopes before native dispatch', async () => {
    const endpoints = ['settings/update', 'settings/replace', 'settings/mutate'] as const
    const cases: Array<{ name: string; payload: unknown; code: string }> = [
      { name: 'remote ns shadowed by object request', payload: { args: { ns: 'ds-harness-remote', patch: { marker: 'inert-test' }, request: { ns: 'other' } } }, code: 'INVALID_MESSAGE' },
      { name: 'dsh-remote ns shadowed by _request', payload: { args: { ns: 'dsh-remote', ops: [], _request: { ns: 'other' } } }, code: 'INVALID_MESSAGE' },
      { name: 'remote ns shadowed by primitive request false', payload: { args: { ns: 'ds-harness-remote', patch: {}, request: false } }, code: 'INVALID_MESSAGE' },
      { name: 'remote ns shadowed by primitive request 0', payload: { args: { ns: 'ds-harness-remote', patch: {}, request: 0 } }, code: 'INVALID_MESSAGE' },
      { name: 'remote ns shadowed by primitive request empty string', payload: { args: { ns: 'ds-harness-remote', patch: {}, request: '' } }, code: 'INVALID_MESSAGE' },
      { name: 'remote ns shadowed by array request', payload: { args: { ns: 'ds-harness-remote', patch: {}, request: [] } }, code: 'INVALID_MESSAGE' },
      { name: 'benign ns with nested request', payload: { args: { ns: 'web-search', patch: {}, request: { ns: 'other' } } }, code: 'INVALID_MESSAGE' },
      { name: 'outer sibling key alongside args', payload: { args: { ns: 'web-search', patch: {} }, ns: 'ds-harness-remote' }, code: 'INVALID_MESSAGE' },
      { name: 'missing args', payload: {}, code: 'INVALID_MESSAGE' },
      { name: 'non-object args', payload: { args: null }, code: 'INVALID_MESSAGE' },
      { name: 'array args', payload: { args: [] }, code: 'INVALID_MESSAGE' },
      { name: 'missing ns', payload: { args: { patch: {} } }, code: 'INVALID_MESSAGE' },
      { name: 'empty ns', payload: { args: { ns: '', patch: {} } }, code: 'INVALID_MESSAGE' },
      { name: 'direct ds-harness-remote ns', payload: { args: { ns: 'ds-harness-remote', patch: {} } }, code: 'PERMISSION_DENIED' },
      { name: 'direct ds-remote ns', payload: { args: { ns: 'ds-remote', ops: [] } }, code: 'PERMISSION_DENIED' },
      { name: 'direct dsh-remote ns', payload: { args: { ns: 'dsh-remote', ops: [] } }, code: 'PERMISSION_DENIED' },
    ]
    await runScenarios(endpoints.flatMap(endpoint => cases.map(({ name, payload, code }) => ({
      name: `${endpoint}: ${name}`,
      run: async () => {
        const dispatch = vi.fn(async () => ({ ok: true as const, value: {} }))
        const bridge = new HarnessRemoteBridge(gateway({ dispatch }), vi.fn(async () => undefined))
        await expect(bridge.call({ endpoint, payload })).rejects.toMatchObject({ code })
        expect(dispatch).not.toHaveBeenCalled()
      },
    }))))

    const dispatch = vi.fn(async () => ({ ok: true as const, value: { revision: 4 } }))
    const bridge = new HarnessRemoteBridge(gateway({ dispatch }), vi.fn(async () => undefined))
    await expect(bridge.call({
      endpoint: 'settings/update',
      payload: { args: { ns: 'web-search', patch: { provider: 'duckduckgo' }, expectedRevision: 3 } },
    })).resolves.toEqual({ ok: true, value: { revision: 4 } })
    expect(dispatch).toHaveBeenCalledWith(
      'settings/update',
      { args: { ns: 'web-search', patch: { provider: 'duckduckgo' }, expectedRevision: 3 } },
      expect.any(AbortSignal),
    )
  })

  it('enforces strict request envelopes on workspace/create and session/create without side effects', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-remote-strict-create-'))
    const fileNotDir = join(root, 'existing-file')
    await writeFile(fileNotDir, 'not-a-dir')
    const validDir = join(root, 'new-workspace')
    const disallowedDir = join(homedir(), '.dsh')
    try {
      const workspaceBadPayloads: Array<{ name: string; payload: unknown }> = [
        { name: 'top-level path + request', payload: { args: { path: fileNotDir, request: { path: validDir } } } },
        { name: 'top-level valid path + disallowed request', payload: { args: { path: validDir, request: { path: disallowedDir } } } },
        { name: 'request + _request', payload: { args: { request: { path: validDir }, _request: { path: disallowedDir } } } },
        { name: '_request only', payload: { args: { _request: { path: validDir } } } },
        { name: 'flat args', payload: { args: { path: validDir } } },
        { name: 'outer sibling key', payload: { path: disallowedDir, args: { request: { path: validDir } } } },
        { name: 'primitive request', payload: { args: { request: false } } },
      ]
      await runScenarios(workspaceBadPayloads.map(({ name, payload }) => ({
        name: `workspace/create rejects ${name}`,
        run: async () => {
          const dispatch = vi.fn(async () => ({ ok: true as const, value: {} }))
          const bridge = new HarnessRemoteBridge(gateway({ dispatch }), vi.fn(async () => undefined))
          await expect(bridge.call({ endpoint: 'workspace/create', payload })).rejects.toMatchObject({ code: 'INVALID_MESSAGE' })
          expect(dispatch).not.toHaveBeenCalled()
          await expect(stat(validDir)).rejects.toMatchObject({ code: 'ENOENT' })
        },
      })))

      const wsDispatch = vi.fn(async () => ({ ok: true as const, value: { workspace: { workspaceId: 'ws-1' }, created: true } }))
      const wsBridge = new HarnessRemoteBridge(gateway({ dispatch: wsDispatch }), vi.fn(async () => undefined))
      await expect(wsBridge.call({
        endpoint: 'workspace/create',
        payload: { args: { request: { path: validDir, title: 'My Workspace' } } },
      })).resolves.toMatchObject({ ok: true })
      expect(wsDispatch).toHaveBeenCalledWith(
        'workspace/create',
        { args: { request: { path: validDir, title: 'My Workspace' } } },
        expect.any(AbortSignal),
      )

      const sessionBadPayloads: Array<{ name: string; payload: unknown }> = [
        { name: 'disallowed cwd + request workspaceId', payload: { args: { cwd: disallowedDir, request: { workspaceId: 'ws-valid' } } } },
        { name: 'outside cwd + request workspaceId', payload: { args: { cwd: '/outside-workspace', request: { workspaceId: 'ws-valid' } } } },
        { name: 'workspaceId + request disallowed cwd', payload: { args: { workspaceId: 'ws-valid', request: { cwd: disallowedDir } } } },
        { name: 'request + _request', payload: { args: { request: { workspaceId: 'ws-valid' }, _request: { cwd: disallowedDir } } } },
        { name: 'flat args', payload: { args: { workspaceId: 'ws-valid' } } },
        { name: 'outer sibling key', payload: { cwd: disallowedDir, args: { request: { workspaceId: 'ws-valid' } } } },
      ]
      await runScenarios(sessionBadPayloads.map(({ name, payload }) => ({
        name: `session/create rejects ${name}`,
        run: async () => {
          const dispatch = vi.fn(async () => ({ ok: true as const, value: {} }))
          const bridge = new HarnessRemoteBridge(gateway({ dispatch }), vi.fn(async () => undefined))
          await expect(bridge.call({ endpoint: 'session/create', payload })).rejects.toMatchObject({ code: 'INVALID_MESSAGE' })
          expect(dispatch).not.toHaveBeenCalled()
        },
      })))

      const sessionDispatch = vi.fn(async () => ({ ok: true as const, value: { sessionId: 's-1' } }))
      const sessionBridge = new HarnessRemoteBridge(gateway({ dispatch: sessionDispatch }), vi.fn(async () => undefined))
      await expect(sessionBridge.call({
        endpoint: 'session/create',
        payload: { args: { request: { workspaceId: 'ws-valid', agentPreset: 'default' } } },
      })).resolves.toEqual({ ok: true, value: { sessionId: 's-1' } })
      expect(sessionDispatch).toHaveBeenCalledWith(
        'session/create',
        { args: { request: { workspaceId: 'ws-valid', agentPreset: 'default' } } },
        expect.any(AbortSignal),
      )
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('enforces completeWorkspaceResponseGuard even when nested request.range or _request.range is attached', async () => {
    const oversized = new Uint8Array(20 * 1024 * 1024 + 1)
    const buildBridge = () => new HarnessRemoteBridge(
      gateway({ dispatch: vi.fn(async () => ({ ok: true as const, value: { data: oversized } })) }),
      vi.fn(async () => undefined),
      undefined,
      '0.2.2-rc.5',
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { mode: () => 'Relay', member: () => false },
    )
    const shadowedPayloads = [
      { name: 'nested request.range', transferId: '00000000-0000-4000-8000-000000000001', payload: { args: { path: 'big.bin', request: { range: { offset: 0, length: 16 } } } } },
      { name: 'nested _request.range', transferId: '00000000-0000-4000-8000-000000000002', payload: { args: { path: 'big.bin', _request: { range: { offset: 0, length: 16 } } } } },
    ]
    await runScenarios(shadowedPayloads.map(({ name, transferId, payload }) => ({
      name,
      run: async () => {
        const callBridge = buildBridge()
        await expect(callBridge.call({ endpoint: 'workspaceFiles/readBytes', payload })).rejects.toMatchObject({ code: 'WORKSPACE_TOO_LARGE' })

        const transferBridge = buildBridge()
        const body = Buffer.from(JSON.stringify({ endpoint: 'workspaceFiles/readBytes', payload }), 'utf8')
        const opened = transferBridge.openTransfer({ transferId, totalBytes: body.byteLength, totalChunks: 1 })
        transferBridge.appendTransfer({ transferId: opened.transferId, index: 0, data: body.toString('base64') })
        await expect(transferBridge.commitTransfer({ transferId: opened.transferId })).rejects.toMatchObject({ code: 'WORKSPACE_TOO_LARGE' })
      },
    })))
  })

  it('streams Codex windows without changing legacy encoding and rechecks thread authority', async () => {
    const root = await mkdtemp(join(tmpdir(), 'codex-download-'))
    try {
      const sessionId = 'codex:one', path = 'data.bin'
      const data = Buffer.alloc(2 * 1024 * 1024 + 1, 255)
      data[1024 * 1024] = 42
      await writeFile(join(root, path), data)
      let authorized = true
      const dispatch = vi.fn()
      const bridge = new HarnessRemoteBridge(gateway({ dispatch }), vi.fn(), undefined, '0.2.2', undefined,
        new CodexWorkspaceBridge(async id => authorized && id === 'one' ? root : undefined, () => false))
      expect(bridge.supportsCodexDownload()).toBe(true)
      const args = { workspaceFileScopeId: sessionId, path, range: { offset: 0, length: 1 } }
      await expect(bridge.call({ endpoint: 'workspaceFiles/readBytes', payload: { args } }))
        .resolves.toMatchObject({ ok: true, value: { data: '/w==' } })
      const peer = bridge.workspaceDownloads
      const chunkBytes = 2 * 1024 * 1024
      const { transferId } = await peer.open({ sessionId, path, window: 4, chunkBytes })
      const first = await peer.chunk({ transferId, index: 0 })
      expect(Buffer.from(first.data).equals(data.subarray(0, chunkBytes))).toBe(true)
      authorized = false
      await expect(peer.chunk({ transferId, index: 1 })).rejects.toMatchObject({ code: 'CODEX_WORKSPACE_UNAVAILABLE' })
      expect(dispatch).not.toHaveBeenCalled()
    } finally { await rm(root, { recursive: true, force: true }) }
  })

  it('enforces complete read limits for CodeX workspace reads and inline transfer responses', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-remote-codex-read-limit-'))
    try {
      const file = join(root, 'file.bin')
      for (const limit of [1024 * 1024, 5 * 1024 * 1024]) {
        await writeFile(file, Buffer.alloc(limit))
        const codexWorkspace = new CodexWorkspaceBridge(async () => root, () => false)
        const bridge = new HarnessRemoteBridge(
          gateway({ dispatch: vi.fn() }),
          vi.fn(async () => undefined),
          undefined,
          undefined,
          undefined,
          codexWorkspace,
          undefined, undefined, undefined, undefined, undefined, undefined, undefined,
          { mode: () => 'Relay', member: () => false, maxUploadBytes: () => limit },
        )
        const payload = { args: { workspaceFileScopeId: 'codex:one', path: 'file.bin' } }
        await expect(bridge.call({ endpoint: 'workspaceFiles/readBytes', payload }))
          .resolves.toMatchObject({ ok: true, value: { bytes: limit } })
        await writeFile(file, Buffer.alloc(limit + 1))
        await expect(bridge.call({ endpoint: 'workspaceFiles/readBytes', payload }))
          .rejects.toMatchObject({ code: 'WORKSPACE_TOO_LARGE' })
        await expect(bridge.call({
          endpoint: 'workspaceFiles/readBytes',
          payload: { args: { workspaceFileScopeId: 'codex:one', path: 'file.bin', limit: 1024 } },
        })).resolves.toMatchObject({ ok: true, value: { bytes: limit + 1, eof: false } })
        await bridge.closeAll()
      }

      const store = new PeerTransferStore({
        label: 'test', chunkBytes: 1024, maxBytes: 1024 * 1024, maxActiveTransfers: 4,
      })
      expect(() => store.encodeResponse('00000000-0000-4000-8000-000000000021', { ok: true }, () => {
        throw new RpcError('WORKSPACE_TOO_LARGE', 'The requested workspace file is too large.')
      })).toThrow(expect.objectContaining({ code: 'WORKSPACE_TOO_LARGE' }))
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('uses the actual gateway payload to decide complete read limits', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-remote-read-window-'))
    try {
      const totalBytes = 30 * 1024 * 1024
      await writeFile(join(root, 'large.bin'), Buffer.alloc(0))
      await open(join(root, 'large.bin'), 'r+').then(async file => {
        try { await file.truncate(totalBytes) } finally { await file.close() }
      })
      const window = Buffer.alloc(4 * 1024 * 1024)
      const dispatch = vi.fn(async () => ({
        ok: true as const,
        value: { absolutePath: join(root, 'large.bin'), version: 'v1', bytes: totalBytes, offset: 0,
          data: window.toString('base64'), eof: false },
      }))
      const build = (harnessVersion: string) => new HarnessRemoteBridge(
        gateway({ dispatch }),
        vi.fn(async () => undefined),
        undefined,
        harnessVersion,
        undefined, undefined, async () => root,
        undefined, undefined, undefined, undefined, undefined, undefined,
        { mode: () => 'Relay', member: () => false },
      )
      const payload = { args: { workspaceFileScopeId: 'session-1', path: 'large.bin' } }
      const oldBridge = build('0.2.1')
      await expect(oldBridge.call({ endpoint: 'workspaceFiles/readBytes', payload }))
        .resolves.toMatchObject({ ok: true, value: { bytes: totalBytes, eof: false } })
      expect(dispatch).toHaveBeenLastCalledWith(
        'workspaceFiles/readBytes',
        { args: { workspaceFileScopeId: 'session-1', path: 'large.bin', options: { range: { offset: 0, length: 4 * 1024 * 1024 } } } },
        expect.any(AbortSignal),
      )
      const newBridge = build('0.2.2-rc.5')
      await expect(newBridge.call({ endpoint: 'workspaceFiles/readBytes', payload }))
        .rejects.toMatchObject({ code: 'WORKSPACE_TOO_LARGE' })
      await oldBridge.closeAll()
      await newBridge.closeAll()
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('routes message-file detection using top-level args.path and ignores shadowed journalSessionId', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-remote-msgfile-strict-'))
    const workspaceRoot = join(root, 'workspace')
    await mkdir(workspaceRoot, { recursive: true })
    const attachmentFile = join(root, 'attachment.txt')
    await writeFile(attachmentFile, 'hello')
    const attachmentId = `sha256:${'a'.repeat(64)}`
    const msgPath = `.dsh-remote-message-file/${attachmentId}/attachment.txt`
    const attachmentRecord = {
      records: [{
        event: {
          type: 'user/message',
          data: {
            role: 'user',
            content: [{ type: 'file', attachment: { attachmentId, name: 'attachment.txt', bytes: 5 } }],
          },
        },
      }],
    }
    try {
      const attachmentHostPath = vi.fn(() => attachmentFile)
      const dispatch = vi.fn(async (endpoint: string) => endpoint === 'session/page'
        ? { ok: true as const, value: attachmentRecord }
        : { ok: true as const, value: { content: 'ok' } })
      const open = vi.fn(async () => (async function* () { yield attachmentRecord })())
      const bridge = new HarnessRemoteBridge(
        gateway({ dispatch, open }),
        vi.fn(async () => undefined),
        undefined,
        '0.2.2',
        undefined,
        undefined,
        async (sessionId) => sessionId === 's1' ? workspaceRoot : undefined,
        undefined,
        undefined,
        attachmentHostPath,
      )

      // Shadowed session/page and session/follow must NOT register message-file references for s1.
      await bridge.call({
        endpoint: 'session/page',
        payload: { args: { request: { address: { kind: 'session', sessionId: 's1' } }, extra: true } },
      })
      await bridge.openStream({
        streamId: 'follow-shadow',
        endpoint: 'session/follow',
        payload: { args: { _request: { address: { kind: 'session', sessionId: 's1' } } } },
      })
      await vi.waitFor(() => expect(open).toHaveBeenCalledTimes(1))
      await expect(bridge.call({
        endpoint: 'workspaceFiles/read',
        payload: { args: { workspaceFileScopeId: 's1', path: msgPath } },
      })).rejects.toMatchObject({ code: 'WORKSPACE_PATH_DENIED', details: { reason: 'outside-root' } })
      expect(attachmentHostPath).not.toHaveBeenCalled()

      // Canonical session/page registers the attachment.
      await bridge.call({
        endpoint: 'session/page',
        payload: { args: { request: { address: { kind: 'session', sessionId: 's1' } } } },
      })
      await expect(bridge.call({
        endpoint: 'workspaceFiles/read',
        payload: { args: { workspaceFileScopeId: 's1', path: msgPath } },
      })).resolves.toMatchObject({ ok: true })
      expect(attachmentHostPath).toHaveBeenCalledTimes(1)

      // Shadowed args.request.path on workspaceFiles/read, officeKit/render, and workspaceFiles/changes must use top-level args.path.
      const callsBefore = dispatch.mock.calls.length
      for (const endpoint of ['workspaceFiles/read', 'officeKit/render'] as const) {
        await expect(bridge.call({
          endpoint,
          payload: { args: { workspaceFileScopeId: 's1', path: '../attachment.txt', request: { path: msgPath } } },
        })).rejects.toMatchObject({ code: 'WORKSPACE_PATH_DENIED', details: { reason: 'outside-root' } })
      }
      expect(dispatch.mock.calls.length).toBe(callsBefore)

      const opensBefore = open.mock.calls.length
      await expect(bridge.openStream({
        streamId: 'changes-shadow',
        endpoint: 'workspaceFiles/changes',
        payload: { args: { workspaceFileScopeId: 's1', path: '../attachment.txt', request: { path: msgPath } } },
      })).rejects.toMatchObject({ code: 'WORKSPACE_PATH_DENIED', details: { reason: 'outside-root' } })
      expect(open.mock.calls.length).toBe(opensBefore)
      await bridge.closeAll()
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('rejects shadowed envelopes on directoryPicker, schedule/create, and openStream creation endpoints', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-remote-misc-strict-'))
    try {
      const createSchedule = vi.fn(async () => ({ id: 't1' }))
      const dispatch = vi.fn(async (endpoint: string) => {
        if (endpoint === 'directoryPicker/list') {
          return { ok: false as const, error: { code: 'directory-picker/unavailable', message: 'needs browse capability', details: {} } }
        }
        return { ok: true as const, value: {} }
      })
      const open = vi.fn()
      const bridge = new HarnessRemoteBridge(
        gateway({ dispatch, open }),
        vi.fn(async () => undefined),
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        { create: createSchedule },
      )

      // directoryPicker/createDirectory rejects shadowed/extra keys before creating directories.
      for (const payload of [
        { args: { path: root, name: 'child-a', request: { path: root, name: 'child-b' } } },
        { args: { request: { path: root, name: 'child-a' } } },
        { args: { path: root, name: 'child-a' }, extra: 1 },
      ]) {
        await expect(bridge.call({ endpoint: 'directoryPicker/createDirectory', payload })).rejects.toMatchObject({ code: 'INVALID_MESSAGE' })
      }
      await expect(stat(join(root, 'child-a'))).rejects.toMatchObject({ code: 'ENOENT' })
      await expect(stat(join(root, 'child-b'))).rejects.toMatchObject({ code: 'ENOENT' })

      // directoryPicker/list fallback rejects shadowed/malformed envelopes with INVALID_MESSAGE.
      for (const payload of [
        { args: { path: root, request: { path: root } } },
        { args: { request: { path: root } } },
        { extra: 1, args: { path: root } },
      ]) {
        await expect(bridge.call({ endpoint: 'directoryPicker/list', payload })).rejects.toMatchObject({ code: 'INVALID_MESSAGE' })
      }

      // schedule/create rejects flat, _request, shadowed, and outer-sibling envelopes before schedule.create.
      for (const payload of [
        { args: { sessionId: 's1', title: 'A', prompt: 'B', after_seconds: 60 } },
        { args: { _request: { sessionId: 's1', title: 'A', prompt: 'B', after_seconds: 60 } } },
        { args: { request: { sessionId: 's1', title: 'A', prompt: 'B', after_seconds: 60 }, _request: {} } },
        { extra: 1, args: { request: { sessionId: 's1', title: 'A', prompt: 'B', after_seconds: 60 } } },
      ]) {
        await expect(bridge.call({ endpoint: 'schedule/create', payload })).rejects.toMatchObject({ code: 'INVALID_MESSAGE' })
      }
      expect(createSchedule).not.toHaveBeenCalled()

      // openStream rejects creation endpoints with METHOD_NOT_ALLOWED.
      for (const endpoint of ['workspace/create', 'session/create', 'schedule/create'] as const) {
        await expect(bridge.openStream({
          streamId: `stream-${endpoint}`,
          endpoint,
          payload: { args: { request: {} } },
        })).rejects.toMatchObject({ code: 'METHOD_NOT_ALLOWED' })
      }
      expect(open).not.toHaveBeenCalled()
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('rejects shadowed settings, workspace, and session mutations end-to-end through RpcRouter.handle', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-remote-router-strict-'))
    const fileNotDir = join(root, 'not-a-dir')
    await writeFile(fileNotDir, 'content')
    const validDir = join(root, 'must-not-exist')
    const disallowedDir = join(homedir(), '.dsh')
    const dispatched: Array<{ endpoint: string; payload: unknown }> = []
    const bridge = new HarnessRemoteBridge(
      gateway({
        dispatch: vi.fn(async (endpoint: string, payload: unknown) => {
          dispatched.push({ endpoint, payload })
          return { ok: true as const, value: {} }
        }),
      }),
      vi.fn(async () => undefined),
    )
    const router = new RpcRouter(undefined, undefined, undefined, bridge)
    const sendRpc = async (id: string, endpoint: string, payload: unknown) => {
      const request = createRpcRequest('harness.remote.call', { endpoint, payload })
      return router.handle({ ...request, id })
    }
    try {
      const responses = [
        await sendRpc('test-1', 'settings/update', {
          args: { ns: 'ds-harness-remote', patch: { marker: 'inert-test' }, request: { ns: 'other' } },
        }),
        await sendRpc('test-2', 'settings/update', {
          args: { ns: 'ds-harness-remote', patch: { marker: 'inert-test' }, request: false },
        }),
        await sendRpc('test-3', 'workspace/create', {
          args: { path: fileNotDir, request: { path: validDir } },
        }),
        await sendRpc('test-4', 'session/create', {
          args: { cwd: disallowedDir, request: { workspaceId: 'ws-valid' } },
        }),
      ]
      for (const response of responses) {
        expect(response.type).toBe('rpc.error')
        expect(response.payload).toMatchObject({ code: 'INVALID_MESSAGE' })
      }
      expect(dispatched).toHaveLength(0)
      await expect(stat(validDir)).rejects.toMatchObject({ code: 'ENOENT' })
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('allows Host-configured additional third-party unary endpoints without widening streams or reserved namespaces', async () => {
    const dispatch = vi.fn(async (method: string) => ({ ok: true as const, value: { method } }))
    let additional: ReadonlySet<string> = new Set(['usageMonitor/getSettings'])
    const bridge = new HarnessRemoteBridge(
      gateway({ dispatch }),
      vi.fn(async () => undefined),
      undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, undefined, undefined,
      () => additional,
      'custom-remote-profile',
    )
    await expect(bridge.call({ endpoint: 'usageMonitor/getSettings', payload: { args: { id: 1 } } }))
      .resolves.toEqual({ ok: true, value: { method: 'usageMonitor/getSettings' } })
    expect(dispatch).toHaveBeenCalledWith('usageMonitor/getSettings', { args: { id: 1 } }, expect.any(AbortSignal))
    await expect(bridge.call({ endpoint: 'usageMonitor/other', payload: { args: {} } }))
      .rejects.toMatchObject({ code: 'METHOD_NOT_ALLOWED' })
    await expect(bridge.openStream({ streamId: 'additional', endpoint: 'usageMonitor/getSettings', payload: { args: {} } }))
      .rejects.toMatchObject({ code: 'METHOD_NOT_ALLOWED' })
    const transferId = '00000000-0000-4000-8000-0000000000e1'
    const transferBytes = new TextEncoder().encode(JSON.stringify({
      endpoint: 'usageMonitor/getSettings',
      payload: { args: {} },
    }))
    bridge.openTransfer({ transferId, totalBytes: transferBytes.byteLength, totalChunks: 1 })
    bridge.appendTransfer({ transferId, index: 0, data: Buffer.from(transferBytes).toString('base64') })
    await expect(bridge.commitTransfer({ transferId })).rejects.toMatchObject({ code: 'METHOD_NOT_ALLOWED' })
    expect(dispatch).toHaveBeenCalledTimes(1)
    await expect(bridge.call({ endpoint: 'usageMonitor/getSettings', payload: { args: {}, peer: {} } }))
      .rejects.toMatchObject({ code: 'INVALID_MESSAGE' })
    // A hand-edited reserved endpoint stays rejected even if it reaches the getter.
    additional = new Set(['settings/unknown', 'session/unknown', 'dynamicCordisRunner/getClientCode', 'account/login', 'pluginMarket/install'])
    for (const endpoint of ['usageMonitor/getSettings', 'dynamicCordisRunner/getClientCode', 'account/login', 'pluginMarket/install']) {
      await expect(bridge.call({ endpoint, payload: { args: {} } })).rejects.toMatchObject({ code: 'METHOD_NOT_ALLOWED' })
    }
    for (const endpoint of ['settings/update', 'settings/replace', 'settings/mutate']) {
      await expect(bridge.call({ endpoint, payload: { args: { ns: 'custom-remote-profile', patch: { remoteRpcAllowlist: ['other/run'] } } } }))
        .rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
    }
    expect(dispatch).toHaveBeenCalledTimes(1)
    await expect(bridge.call({ endpoint: 'settings/unknown', payload: { args: { ns: 'other' } } }))
      .rejects.toMatchObject({ code: 'METHOD_NOT_ALLOWED' })
    await expect(bridge.call({ endpoint: 'session/unknown', payload: { args: {} } }))
      .rejects.toMatchObject({ code: 'METHOD_NOT_ALLOWED' })
    // Existing connections observe new Host-local entries without reconnecting.
    additional = new Set(['usageMonitor/getSettings', 'usageMonitor/getUsage'])
    await expect(bridge.call({ endpoint: 'usageMonitor/getUsage', payload: { args: {} } }))
      .resolves.toEqual({ ok: true, value: { method: 'usageMonitor/getUsage' } })
    // Without a Host-local allowlist the same third-party endpoint stays closed.
    const closed = new HarnessRemoteBridge(gateway({ dispatch }), vi.fn())
    await expect(closed.call({ endpoint: 'usageMonitor/getSettings', payload: { args: {} } }))
      .rejects.toMatchObject({ code: 'METHOD_NOT_ALLOWED' })
  })

  it('rejects unverified execution host claims and workspace symlink escapes before gateway dispatch', async () => {
    const baseDir = await mkdtemp(join(tmpdir(), 'dsh-guard-contract-'))
    const workspaceDir = join(baseDir, 'workspace')
    const outsideFile = join(baseDir, 'outside.txt')
    const escapeLink = join(workspaceDir, 'escape.txt')
    try {
      await mkdir(workspaceDir, { recursive: true })
      await writeFile(outsideFile, 'secret', 'utf8')
      await symlink(outsideFile, escapeLink, 'file')

      const dispatch = vi.fn(async () => ({ ok: true as const, value: { text: 'unexpected' } }))
      const bridge = new HarnessRemoteBridge(
        gateway({ dispatch }),
        vi.fn(async () => undefined),
        undefined,
        '0.4.0',
        undefined,
        undefined,
        async () => workspaceDir,
      )

      await expect(bridge.call({
        endpoint: 'workspaceFiles/read',
        payload: { args: { workspaceFileScopeId: 's-1', location: { hostId: 'unverified-exec-host', path: 'readme.md' } } },
      })).rejects.toMatchObject({ code: 'WORKSPACE_PATH_DENIED', details: { reason: 'outside-root' } })

      await expect(bridge.call({
        endpoint: 'workspaceFiles/read',
        payload: { args: { workspaceFileScopeId: 's-1', path: 'escape.txt' } },
      })).rejects.toMatchObject({ code: 'WORKSPACE_PATH_DENIED', details: { reason: 'symlink' } })

      expect(dispatch).not.toHaveBeenCalled()
    } finally {
      await rm(baseDir, { recursive: true, force: true })
    }
  })

  it('enforces restricted write validation for dsBot/call upgrades and protected settings namespaces', async () => {
    const dispatch = vi.fn(async () => ({ ok: true as const, value: {} }))
    const bridge = new HarnessRemoteBridge(gateway({ dispatch }), vi.fn(async () => undefined))

    await expect(bridge.call({
      endpoint: 'dsBot/call',
      payload: { args: { endpoint: 'dsh-update-install', payload: null } },
    })).rejects.toMatchObject({ code: 'INVALID_MESSAGE' })

    await expect(bridge.call({
      endpoint: 'dsBot/call',
      payload: { args: { endpoint: 'unknown-remote-op', payload: null } },
    })).rejects.toMatchObject({ code: 'INVALID_MESSAGE' })

    for (const ns of ['ds-harness-remote', 'dsh-remote', 'ds-remote']) {
      await expect(bridge.call({
        endpoint: 'settings/update',
        payload: { args: { ns, patch: { enabled: false } } },
      })).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
    }

    expect(dispatch).not.toHaveBeenCalled()
  })

  it('aborts workspace guard resolution after await when the bridge closes before dispatch', async () => {
    const baseDir = await mkdtemp(join(tmpdir(), 'dsh-guard-abort-'))
    const targetFile = join(baseDir, 'note.txt')
    try {
      await writeFile(targetFile, 'ok', 'utf8')
      let resolveRoot!: (dir: string) => void
      const rootReady = new Promise<string>(resolve => { resolveRoot = resolve })
      const dispatch = vi.fn(async () => ({ ok: true as const, value: { text: 'ok' } }))
      const bridge = new HarnessRemoteBridge(
        gateway({ dispatch }),
        vi.fn(async () => undefined),
        undefined,
        '0.4.0',
        undefined,
        undefined,
        async () => rootReady,
      )

      const pendingCall = bridge.call({
        endpoint: 'workspaceFiles/read',
        payload: { args: { workspaceFileScopeId: 's-abort', path: 'note.txt' } },
      })
      await bridge.closeAll('peer-disconnected')
      resolveRoot(baseDir)

      await expect(pendingCall).rejects.toBeDefined()
      expect(dispatch).not.toHaveBeenCalled()
    } finally {
      await rm(baseDir, { recursive: true, force: true })
    }
  })
})
