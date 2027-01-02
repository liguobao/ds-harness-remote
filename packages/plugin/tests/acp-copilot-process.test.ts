import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { describe, expect, it, vi } from 'vitest'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import { CopilotAcpClient } from '../src/acp/adapters/copilot-process.js'
import { AcpSessionModelState } from '../src/acp/adapters/session-models.js'

type Wire = Record<string, any>

function fakeProcess() {
  const child = new EventEmitter() as ChildProcessWithoutNullStreams
  const stdin = new PassThrough(), stdout = new PassThrough(), stderr = new PassThrough()
  Object.assign(child, { stdin, stdout, stderr, exitCode: null, killed: false })
  child.kill = vi.fn(() => {
    Object.assign(child, { killed: true, exitCode: 0 })
    child.emit('exit', 0, null)
    return true
  })
  return {
    child, stdin, stdout, sent: [] as Wire[],
    reply: (message: Wire, result: unknown) => stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: message.id, result })}\n`),
    replyError: (message: Wire, code: number, errMessage: string) => stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { code, message: errMessage } })}\n`),
    request: (id: string | number, method: string, params: unknown) => stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`),
    update: (sessionId: string, update: Wire) => stdout.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update } })}\n`),
  }
}

const tick = () => new Promise<void>(resolve => setImmediate(resolve))
const chunk = (sessionUpdate: string, text: string) => ({ sessionUpdate, content: { type: 'text', text } })

function defaultInitializeResult() {
  return {
    protocolVersion: 1,
    agentInfo: { name: 'github-copilot-cli', version: '1.0.128' },
    agentCapabilities: {
      loadSession: true,
      promptCapabilities: { image: true, embeddedContext: true },
      sessionCapabilities: { list: {}, close: {} },
    },
    authMethods: [{
      id: 'copilot-login',
      name: 'GitHub Copilot CLI',
      description: 'Run `/Users/alice/bin/copilot login` on this Host',
      _meta: {
        'terminal-auth': {
          command: '/Users/alice/.nvm/versions/node/v24.22.3/bin/copilot',
          args: ['login', '--config=/Users/alice/.copilot/config.json'],
          label: 'GitHub Copilot',
        },
      },
    }],
  }
}

function buildConfigOptions(overrides?: { model?: string; effort?: string; mode?: string; allowAll?: string }) {
  return [
    {
      id: 'mode',
      category: 'mode',
      type: 'select',
      currentValue: overrides?.mode ?? 'https://agentclientprotocol.com/protocol/session-modes#agent',
      options: [
        { value: 'https://agentclientprotocol.com/protocol/session-modes#agent', name: 'Agent' },
        { value: 'https://agentclientprotocol.com/protocol/session-modes#plan', name: 'Plan' },
        { value: 'https://agentclientprotocol.com/protocol/session-modes#autopilot', name: 'Autopilot' },
      ],
    },
    {
      id: 'model',
      category: 'model',
      type: 'select',
      currentValue: overrides?.model ?? 'gpt-5.4',
      options: [
        { value: 'gpt-5.4', name: 'GPT-5.4' },
        { value: 'claude-sonnet-4.6', name: 'Claude Sonnet 4.6' },
      ],
    },
    {
      id: 'reasoning_effort',
      category: 'thought_level',
      type: 'select',
      currentValue: overrides?.effort ?? 'medium',
      options: [
        { value: 'low', name: 'Low' },
        { value: 'medium', name: 'Medium' },
        { value: 'high', name: 'High' },
      ],
    },
    {
      id: 'allow_all',
      type: 'select',
      currentValue: overrides?.allowAll ?? 'off',
      options: [
        { value: 'off', name: 'Ask every time' },
        { value: 'auto', name: 'Auto approve' },
        { value: 'on', name: 'Allow all' },
      ],
    },
  ]
}

function setup(
  handle?: (message: Wire, child: ReturnType<typeof fakeProcess>, procIndex: number) => boolean,
  options?: { interactive?: boolean },
) {
  const children: ReturnType<typeof fakeProcess>[] = []
  const spawn = vi.fn((binary: string) => {
    expect(binary).toBe('copilot')
    const procIndex = children.length
    const child = fakeProcess()
    children.push(child)
    child.stdin.on('data', (data: Buffer) => {
      for (const line of String(data).trim().split('\n')) {
        if (!line) continue
        const message = JSON.parse(line) as Wire
        child.sent.push(message)
        if (handle?.(message, child, procIndex)) continue
        if (message.id === undefined || message.method === undefined) continue
        if (message.method === 'initialize') {
          child.reply(message, defaultInitializeResult())
          continue
        }
        child.reply(message, message.method === 'session/new' ? { sessionId: 'copilot-1' } : {})
      }
    })
    return child.child
  })
  const client = new CopilotAcpClient(undefined, undefined, spawn, options)
  return { client, children, spawn }
}

describe('CopilotAcpClient', () => {
  it('serves fresh session history locally until the first dispatched prompt settles', async () => {
    await runScenarios(['end_turn', 'cancelled', 'error'].map(outcome => ({ name: outcome, run: async () => {
      const sessionId = 'cop-new'
      const cwd = '/work/repo'
      let pending: Wire | undefined
      const { client, children } = setup((message, child) => {
        if (message.method === 'session/new') {
          child.reply(message, { sessionId, configOptions: buildConfigOptions() })
        } else if (message.method === 'session/prompt') {
          pending = message
        } else if (message.method === 'session/load') {
          if (outcome === 'end_turn') {
            child.update(sessionId, chunk('agent_message_chunk', 'done'))
            child.reply(message, { sessionId })
          } else child.replyError(message, -32002, 'Session not found')
        } else return false
        return true
      })
      try {
        await client.start()
        await client.call('session/new', { cwd, mcpServers: [] })
        await expect(client.history(sessionId, cwd, AbortSignal.abort())).rejects.toMatchObject({ name: 'AbortError' })
        await expect(client.history(sessionId, cwd)).resolves.toEqual([])
        expect(client.lastHistoryMetadata(sessionId)).toMatchObject({
          models: await client.call('dsh/sessionModels', { sessionId }),
          modes: await client.call('dsh/sessionModes', { sessionId }),
        })
        const send = (text: string) => client.call('session/prompt', { sessionId, prompt: [{ type: 'text', text }] })
        await expect(send('/autopilot')).rejects.toMatchObject({ code: 'METHOD_NOT_ALLOWED' })
        await expect(client.history(sessionId, cwd)).resolves.toEqual([])
        const turn = send('hello')
        await tick()
        await expect(client.history(sessionId, cwd)).resolves.toEqual([])
        expect(children).toHaveLength(1)
        expect(children[0]!.sent.map(m => m.method)).toEqual(['initialize', 'session/new', 'session/prompt'])
        if (outcome === 'error') {
          children[0]!.replyError(pending!, -32603, 'Failed')
          await expect(turn).rejects.toMatchObject({ code: 'COPILOT_UPSTREAM_ERROR' })
        } else {
          children[0]!.reply(pending!, { stopReason: outcome })
          await turn
        }
        if (outcome === 'end_turn') {
          await expect(client.history(sessionId, cwd)).resolves.toContainEqual(
            expect.objectContaining({ event: expect.objectContaining({ type: 'assistant/message' }) }),
          )
        } else await expect(client.history(sessionId, cwd)).rejects.toMatchObject({ code: 'COPILOT_UPSTREAM_ERROR' })
        expect(children[1]!.sent.some(m => m.method === 'session/load')).toBe(true)
      } finally { await client.close() }
    } })))
  })

  it('does not treat a reload of the same id or a fork as a new empty session', async () => {
    const { client } = setup((message, child, index) => {
      if (message.method === 'session/fork') child.reply(message, { sessionId: 'fork' })
      else if (message.method === 'session/load' && index > 0) child.replyError(message, -32002, 'Session not found')
      else return false
      return true
    })
    const cwd = '/work/repo'
    const sessionId = 'copilot-1'
    try {
      await client.start()
      await client.call('session/new', { cwd, mcpServers: [] })
      await client.call('session/fork', { sessionId, cwd })
      await expect(client.history('fork', cwd)).rejects.toMatchObject({ code: 'COPILOT_UPSTREAM_ERROR' })
      await expect(client.history(sessionId, cwd)).resolves.toEqual([])
      await client.call('session/delete', { sessionId })
      await client.call('session/load', { sessionId, cwd, mcpServers: [] })
      await expect(client.history(sessionId, cwd)).rejects.toMatchObject({ code: 'COPILOT_UPSTREAM_ERROR' })
    } finally { await client.close() }
  })

  it('spawns `copilot --acp`, sets interactive metadata on main process only, and omits terminal-auth Host paths', async () => {
    const { client, children } = setup((message, child) => {
      if (message.method === 'session/load') {
        child.update('copilot-hist', chunk('agent_message_chunk', 'done'))
        queueMicrotask(() => child.reply(message, { sessionId: 'copilot-hist' }))
        return true
      }
      return false
    })
    try {
      expect((client as unknown as { options: { args?: string[] } }).options.args).toEqual(['--acp'])
      await client.start()
      expect(client.isReady()).toBe(true)
      expect(children[0]!.sent.some(m => m.method === 'authenticate')).toBe(false)
      expect(children[0]!.sent[0]).toMatchObject({
        method: 'initialize',
        params: {
          protocolVersion: 1,
          clientCapabilities: {
            fs: { readTextFile: false, writeTextFile: false },
            terminal: false,
            _meta: { 'github.com/copilot': { interactive: true } },
          },
        },
      })
      const methods = client.authMethods()
      expect(methods).toEqual([{
        id: 'copilot-login',
        name: 'GitHub Copilot CLI',
        description: 'Run `<host-path> login` on this Host',
        type: 'terminal',
        args: ['login', '--config=<host-path>'],
      }])
      expect(JSON.stringify(methods)).not.toContain('/Users/alice')
      expect((methods[0] as unknown as Record<string, unknown>).command).toBeUndefined()

      await client.history('copilot-hist', '/work/repo')
      expect(children).toHaveLength(2)
      expect(children[1]!.sent[0]).toMatchObject({
        method: 'initialize',
        params: {
          clientCapabilities: {
            fs: { readTextFile: false, writeTextFile: false },
            terminal: false,
          },
        },
      })
      expect(children[1]!.sent[0]!.params.clientCapabilities._meta).toBeUndefined()
    } finally {
      await client.close()
    }

    const explicitNonInteractive = setup(undefined, { interactive: false })
    try {
      await explicitNonInteractive.client.start()
      expect(explicitNonInteractive.children[0]!.sent[0]!.params.clientCapabilities._meta).toBeUndefined()
    } finally {
      await explicitNonInteractive.client.close()
    }
  })

  it('defers auth confirmation across initialize and session/list until a session call succeeds or fails auth', async () => {
    let failAuth = true
    const { client } = setup((message, child) => {
      if (message.method === 'session/list') {
        child.reply(message, { sessions: [] })
        return true
      }
      if (message.method === 'session/new') {
        if (failAuth) {
          child.replyError(message, -32000, 'Authentication required')
        } else {
          child.reply(message, {
            sessionId: 'copilot-auth-1',
            modes: {
              currentModeId: 'https://agentclientprotocol.com/protocol/session-modes#agent',
              availableModes: [
                { id: 'https://agentclientprotocol.com/protocol/session-modes#agent', name: 'Agent' },
                { id: 'https://agentclientprotocol.com/protocol/session-modes#plan', name: 'Plan' },
                { id: 'https://agentclientprotocol.com/protocol/session-modes#autopilot', name: 'Autopilot' },
              ],
            },
            configOptions: buildConfigOptions(),
          })
        }
        return true
      }
      return false
    })
    const inbound = vi.fn()
    client.onInbound(inbound)
    try {
      await client.start()
      expect(client.isReady()).toBe(true)
      expect(client.diagnostics()).toMatchObject({
        authStatus: 'unknown',
        loginCommand: 'copilot login',
      })

      // Unauthenticated session/list returns empty [] and must NOT mark auth as authenticated.
      await expect(client.call('session/list', { cwd: '/work/repo' })).resolves.toEqual({ sessions: [] })
      expect(client.diagnostics().authStatus).toBe('unknown')

      await expect(client.call('session/new', { cwd: '/work/repo', mcpServers: [] })).rejects.toMatchObject({
        code: 'COPILOT_UPSTREAM_ERROR',
        authDiagnostic: expect.objectContaining({
          authStatus: 'auth_required',
          errorCode: 'ACP_AUTH_REQUIRED',
          loginCommand: 'copilot login',
        }),
      })
      expect(client.diagnostics()).toMatchObject({
        authStatus: 'auth_required',
        errorCode: 'ACP_AUTH_REQUIRED',
        loginCommand: 'copilot login',
      })
      expect(client.diagnostics().guidance).toContain('copilot login')
      expect(client.diagnostics().guidance).toContain('BYOK')

      failAuth = false
      const created = await client.call('session/new', { cwd: '/work/repo', mcpServers: [] }) as any
      expect(client.diagnostics()).toMatchObject({
        authStatus: 'authenticated',
        loginCommand: 'copilot login',
      })
      // #autopilot must never leak onto session/new wire response or modes catalog.
      expect(created.modes.availableModes.map((m: { id: string }) => m.id)).toEqual([
        'https://agentclientprotocol.com/protocol/session-modes#agent',
        'https://agentclientprotocol.com/protocol/session-modes#plan',
      ])
    } finally {
      await client.close()
    }
  })

  it('transitions BYOK model provider failures to auth_required and updates auth on history/load', async () => {
    let failHistoryAuth = true
    const { client } = setup((message, child) => {
      if (message.method === 'session/load') {
        if (failHistoryAuth) {
          child.replyError(message, -32603, 'BYOK provider API key missing or unauthorized')
        } else {
          child.update('copilot-byok-1', chunk('agent_message_chunk', 'ok'))
          queueMicrotask(() => child.reply(message, { sessionId: 'copilot-byok-1' }))
        }
        return true
      }
      return false
    })
    const inbound = vi.fn()
    client.onInbound(inbound)
    try {
      await client.start()
      expect(client.diagnostics().authStatus).toBe('unknown')
      await expect(client.history('copilot-byok-1', '/work/repo')).rejects.toMatchObject({
        code: 'COPILOT_UPSTREAM_ERROR',
        authDiagnostic: expect.objectContaining({
          authStatus: 'auth_required',
          errorCode: 'ACP_AUTH_REQUIRED',
          loginCommand: 'copilot login',
        }),
      })
      expect(client.diagnostics()).toMatchObject({
        authStatus: 'auth_required',
        loginCommand: 'copilot login',
      })
      expect(client.diagnostics().guidance).toContain('BYOK')

      failHistoryAuth = false
      const events = await client.history('copilot-byok-1', '/work/repo') as Array<{ event: { type: string } }>
      expect(events.some(entry => entry.event.type === 'assistant/message')).toBe(true)
      expect(client.diagnostics().authStatus).toBe('authenticated')
    } finally {
      await client.close()
    }
  })

  it('switches models and reasoning effort via configOptions, filters #autopilot, and supports legacy models fallback', async () => {
    let currentModel = 'gpt-5.4'
    let currentEffort = 'medium'
    let currentMode = 'https://agentclientprotocol.com/protocol/session-modes#agent'
    const { client, children } = setup((message, child) => {
      if (message.method === 'session/new') {
        child.reply(message, {
          sessionId: 'copilot-cfg-1',
          modes: {
            currentModeId: currentMode,
            availableModes: [
              { id: 'https://agentclientprotocol.com/protocol/session-modes#agent', name: 'Agent' },
              { id: 'https://agentclientprotocol.com/protocol/session-modes#plan', name: 'Plan' },
              { id: 'https://agentclientprotocol.com/protocol/session-modes#autopilot', name: 'Autopilot' },
            ],
          },
          configOptions: buildConfigOptions({ model: currentModel, effort: currentEffort, mode: currentMode }),
        })
        return true
      }
      if (message.method === 'session/set_config_option') {
        const { configId, value } = message.params
        if (configId === 'model') currentModel = value
        if (configId === 'reasoning_effort') currentEffort = value
        child.reply(message, {
          configOptions: buildConfigOptions({ model: currentModel, effort: currentEffort, mode: currentMode }),
        })
        return true
      }
      if (message.method === 'session/set_mode') {
        currentMode = message.params.modeId
        child.reply(message, {})
        return true
      }
      return false
    })
    const inbound = vi.fn()
    client.onInbound(inbound)
    try {
      await client.start()
      await client.call('session/new', { cwd: '/work/repo', mcpServers: [] })

      const models = await client.call('dsh/sessionModels', { sessionId: 'copilot-cfg-1' }) as any
      expect(models.current).toEqual({ provider: 'copilot', model: 'gpt-5.4', reasoningEffort: 'medium' })
      expect(models.groups[0]).toMatchObject({ id: 'copilot', name: 'Copilot' })

      await expect(client.call('dsh/selectModel', {
        sessionId: 'copilot-cfg-1',
        model: 'claude-sonnet-4.6',
      })).resolves.toEqual({
        selected: { provider: 'copilot', model: 'claude-sonnet-4.6', reasoningEffort: 'medium' },
      })
      await expect(client.call('dsh/selectModel', {
        sessionId: 'copilot-cfg-1',
        model: 'claude-sonnet-4.6',
        reasoningEffort: 'high',
      })).resolves.toEqual({
        selected: { provider: 'copilot', model: 'claude-sonnet-4.6', reasoningEffort: 'high' },
      })
      expect(children[0]!.sent.filter(m => m.method === 'session/set_config_option')).toEqual([
        expect.objectContaining({ params: { sessionId: 'copilot-cfg-1', configId: 'model', value: 'claude-sonnet-4.6' } }),
        expect.objectContaining({ params: { sessionId: 'copilot-cfg-1', configId: 'reasoning_effort', value: 'high' } }),
      ])

      const modes = await client.call('dsh/sessionModes', { sessionId: 'copilot-cfg-1' }) as any
      expect(modes.availableModes.map((m: { id: string }) => m.id)).toEqual([
        'https://agentclientprotocol.com/protocol/session-modes#agent',
        'https://agentclientprotocol.com/protocol/session-modes#plan',
      ])
      await expect(client.call('session/set_mode', {
        sessionId: 'copilot-cfg-1',
        modeId: 'https://agentclientprotocol.com/protocol/session-modes#autopilot',
      })).rejects.toThrow('The selected Copilot mode is unavailable on this Host.')
      await expect(client.call('session/set_mode', {
        sessionId: 'copilot-cfg-1',
        modeId: 'https://agentclientprotocol.com/protocol/session-modes#plan',
      })).resolves.toEqual({
        currentModeId: 'https://agentclientprotocol.com/protocol/session-modes#plan',
      })

      // Ignore incoming current_mode_update for autopilot as well (neither state nor inbound stream receives it).
      inbound.mockClear()
      children[0]!.update('copilot-cfg-1', {
        sessionUpdate: 'current_mode_update',
        currentModeId: 'https://agentclientprotocol.com/protocol/session-modes#autopilot',
      })
      await tick()
      expect((await client.call('dsh/sessionModes', { sessionId: 'copilot-cfg-1' }) as any).currentModeId).toBe(
        'https://agentclientprotocol.com/protocol/session-modes#plan',
      )
      expect(inbound).not.toHaveBeenCalled()
    } finally {
      await client.close()
    }

    const legacyState = new AcpSessionModelState('copilot')
    legacyState.update({
      configOptions: [buildConfigOptions()[0]],
      models: {
        currentModelId: 'gpt-5-mini',
        availableModels: [
          { modelId: 'gpt-5-mini', name: 'GPT-5 mini' },
          { modelId: 'gpt-5.4', name: 'GPT-5.4' },
        ],
      },
    })
    expect(legacyState.catalog().current).toEqual({ provider: 'copilot', model: 'gpt-5-mini' })
    expect(legacyState.modesCatalog().availableModes.map(m => m.id)).toEqual([
      'https://agentclientprotocol.com/protocol/session-modes#agent',
      'https://agentclientprotocol.com/protocol/session-modes#plan',
    ])
  })

  it('cancels permission requests during history replay and uses COPILOT_ error prefix on failures', async () => {
    const { client, children } = setup((message, child, procIndex) => {
      if (procIndex === 1 && message.method === 'session/load') {
        child.request('cop-perm-1', 'session/request_permission', { sessionId: 'cop-hist', options: [] })
        child.update('cop-hist', chunk('user_message_chunk', 'hello'))
        child.update('cop-hist', chunk('agent_message_chunk', 'world'))
        queueMicrotask(() => child.reply(message, { sessionId: 'cop-hist' }))
        return true
      }
      return false
    })
    const inbound = vi.fn()
    client.onInbound(inbound)
    try {
      await client.start()
      const events = await client.history('cop-hist', '/work/repo') as Array<{ event: { type: string; data: any } }>
      expect(events.filter(e => e.event.type === 'assistant/message')[0]!.event.data.message.source).toMatchObject({
        kind: 'model',
        provider: 'copilot',
      })
      expect(children[1]!.sent.find(m => m.id === 'cop-perm-1')?.result).toEqual({ outcome: { outcome: 'cancelled' } })
    } finally {
      await client.close()
    }

    const child = new EventEmitter() as ChildProcessWithoutNullStreams
    const stdin = new PassThrough(), stdout = new PassThrough(), stderr = new PassThrough()
    Object.assign(child, { stdin, stdout, stderr, exitCode: null, killed: false })
    child.kill = vi.fn(() => true)
    const missingClient = new CopilotAcpClient(undefined, undefined, () => {
      queueMicrotask(() => child.emit('error', new Error('spawn copilot ENOENT')))
      return child
    })
    await expect(missingClient.start()).rejects.toMatchObject({ code: 'COPILOT_BINARY_UNAVAILABLE' })
    expect(missingClient.isReady()).toBe(false)
  })

  it('filters disallowed slash commands from updates and blocks disallowed slash prompts at client layer', async () => {
    const promptCalls: Wire[] = []
    const { client, children } = setup((message, child) => {
      if (message.method === 'session/new') {
        child.reply(message, { sessionId: 'copilot-cmd-1' })
        return true
      }
      if (message.method === 'session/prompt') {
        promptCalls.push(message)
        child.reply(message, { stopReason: 'end_turn' })
        return true
      }
      return false
    })
    const inbound = vi.fn()
    client.onInbound(inbound)
    try {
      await client.start()
      await client.call('session/new', { cwd: '/work/repo', mcpServers: [] })

      children[0]!.update('copilot-cmd-1', {
        sessionUpdate: 'available_commands_update',
        availableCommands: [
          { name: 'plan', description: 'Switch to plan mode' },
          { name: 'autopilot', description: 'Run autonomous loop' },
          { name: 'allow-all', description: 'Disable confirmations' },
          { name: 'allow_all', description: 'Disable confirmations underscore' },
          { name: 'permissions', description: 'Edit permission policy' },
          { name: 'add-dir', description: 'Grant directory access' },
          { name: 'cwd', description: 'Change working directory' },
          { name: 'sandbox', description: 'Modify sandbox' },
          { name: 'yolo', description: 'Bypass checks' },
          { name: 'review', description: 'Review diff' },
        ],
      })
      await tick()

      await expect(client.call('dsh/sessionCommands', { sessionId: 'copilot-cmd-1' })).resolves.toEqual({
        commands: [
          { name: 'plan', description: 'Switch to plan mode' },
          { name: 'review', description: 'Review diff' },
        ],
      })
      expect(inbound).toHaveBeenCalledWith(expect.objectContaining({
        kind: 'notification',
        method: 'session/update',
        params: {
          sessionId: 'copilot-cmd-1',
          update: {
            sessionUpdate: 'available_commands_update',
            availableCommands: [
              { name: 'plan', description: 'Switch to plan mode' },
              { name: 'review', description: 'Review diff' },
            ],
          },
        },
      }))

      await expect(client.call('session/prompt', {
        sessionId: 'copilot-cmd-1',
        prompt: [{ type: 'text', text: '/sandbox /etc/passwd' }],
      })).rejects.toMatchObject({ code: 'METHOD_NOT_ALLOWED' })
      await expect(client.call('session/prompt', {
        sessionId: 'copilot-cmd-1',
        prompt: [{ type: 'text', text: 'check this' }, { type: 'text', text: '  /autopilot' }],
      })).rejects.toMatchObject({ code: 'METHOD_NOT_ALLOWED' })
      await expect(client.call('session/prompt', {
        sessionId: 'copilot-cmd-1',
        prompt: [{ type: 'text', text: '/allow-' }, { type: 'text', text: 'all' }],
      })).rejects.toMatchObject({ code: 'METHOD_NOT_ALLOWED' })
      await expect(client.call('session/prompt', {
        sessionId: 'copilot-cmd-1',
        prompt: [{ type: 'text', text: '/yolo=on' }],
      })).rejects.toMatchObject({ code: 'METHOD_NOT_ALLOWED' })
      await expect(client.call('session/prompt', {
        sessionId: 'copilot-cmd-1',
        prompt: [{ type: 'text', text: '/cwd /tmp' }],
      })).rejects.toMatchObject({ code: 'METHOD_NOT_ALLOWED' })
      expect(promptCalls).toHaveLength(0)

      await expect(client.call('session/prompt', {
        sessionId: 'copilot-cmd-1',
        prompt: [{ type: 'text', text: '/sandbox/foo.ts' }],
      })).resolves.toEqual({ stopReason: 'end_turn' })
      expect(promptCalls).toHaveLength(1)
    } finally {
      await client.close()
    }
  })

  it('resets pre-existing #autopilot and allow_all before returning or prompting, fails closed when unconfirmed, and leaves history read-only', async () => {
    let modeValue = 'https://agentclientprotocol.com/protocol/session-modes#autopilot'
    let allowAllValue = 'on'
    let confirmAllowAllOff = true
    let minimalLoadReplayAutopilot = false
    const setConfigOrder: Array<{ method: string; params: Record<string, unknown> }> = []

    const { client, children } = setup((message, child, procIndex) => {
      if (procIndex === 1 && message.method === 'session/load') {
        child.update('cop-hist-unsafe', chunk('user_message_chunk', 'hello'))
        child.update('cop-hist-unsafe', chunk('agent_message_chunk', 'readonly'))
        queueMicrotask(() => child.reply(message, {
          sessionId: 'cop-hist-unsafe',
          modes: {
            currentModeId: 'https://agentclientprotocol.com/protocol/session-modes#autopilot',
            availableModes: [
              { id: 'https://agentclientprotocol.com/protocol/session-modes#agent', name: 'Agent' },
              { id: 'https://agentclientprotocol.com/protocol/session-modes#autopilot', name: 'Autopilot' },
            ],
          },
          configOptions: buildConfigOptions({
            mode: 'https://agentclientprotocol.com/protocol/session-modes#autopilot',
            allowAll: 'on',
          }),
        }))
        return true
      }
      if (message.method === 'session/load' && minimalLoadReplayAutopilot) {
        child.update('cop-safe-replay', {
          sessionUpdate: 'config_option_update',
          configOptions: buildConfigOptions({
            mode: 'https://agentclientprotocol.com/protocol/session-modes#agent',
            allowAll: 'on',
          }),
        })
        child.update('cop-safe-replay', {
          sessionUpdate: 'current_mode_update',
          currentModeId: 'https://agentclientprotocol.com/protocol/session-modes#autopilot',
        })
        queueMicrotask(() => child.reply(message, { sessionId: 'cop-safe-replay' }))
        return true
      }
      if (message.method === 'session/load' || message.method === 'session/new') {
        child.reply(message, {
          sessionId: message.method === 'session/new' ? 'cop-new-fail' : 'cop-safe-1',
          modes: {
            currentModeId: modeValue,
            availableModes: [
              { id: 'https://agentclientprotocol.com/protocol/session-modes#agent', name: 'Agent' },
              { id: 'https://agentclientprotocol.com/protocol/session-modes#plan', name: 'Plan' },
              { id: 'https://agentclientprotocol.com/protocol/session-modes#autopilot', name: 'Autopilot' },
            ],
          },
          configOptions: buildConfigOptions({ mode: modeValue, allowAll: allowAllValue }),
        })
        return true
      }
      if (message.method === 'session/set_mode') {
        const params = message.params as { sessionId: string; modeId: string }
        setConfigOrder.push({ method: message.method, params })
        modeValue = params.modeId
        child.reply(message, {})
        return true
      }
      if (message.method === 'session/set_config_option') {
        const params = message.params as { configId: string; value: string }
        setConfigOrder.push({ method: message.method, params })
        if (params.configId === 'mode') modeValue = params.value
        if (params.configId === 'allow_all' && confirmAllowAllOff) allowAllValue = params.value
        child.reply(message, confirmAllowAllOff || params.configId !== 'allow_all'
          ? { configOptions: buildConfigOptions({ mode: modeValue, allowAll: allowAllValue }) }
          : {})
        return true
      }
      if (message.method === 'session/prompt') {
        child.reply(message, { stopReason: 'end_turn' })
        return true
      }
      return false
    })

    const inbound = vi.fn()
    client.onInbound(inbound)
    try {
      await client.start()
      const loaded = await client.call('session/load', { sessionId: 'cop-safe-1', cwd: '/work/repo', mcpServers: [] }) as any
      expect(loaded.modes).toEqual({
        currentModeId: 'https://agentclientprotocol.com/protocol/session-modes#agent',
        availableModes: [
          { id: 'https://agentclientprotocol.com/protocol/session-modes#agent', name: 'Agent' },
          { id: 'https://agentclientprotocol.com/protocol/session-modes#plan', name: 'Plan' },
        ],
      })
      expect(setConfigOrder).toEqual([
        {
          method: 'session/set_mode',
          params: { sessionId: 'cop-safe-1', modeId: 'https://agentclientprotocol.com/protocol/session-modes#agent' },
        },
        {
          method: 'session/set_config_option',
          params: { sessionId: 'cop-safe-1', configId: 'allow_all', value: 'off' },
        },
      ])

      // Mid-session unsafe config_option_update strips #autopilot from inbound options and triggers reactive idle reset.
      setConfigOrder.length = 0
      inbound.mockClear()
      children[0]!.update('cop-safe-1', {
        sessionUpdate: 'config_option_update',
        configOptions: buildConfigOptions({ mode: modeValue, allowAll: 'auto' }),
      })
      await tick()
      const forwardedConfigUpdate = inbound.mock.calls.at(-1)?.[0] as any
      const forwardedModeOption = forwardedConfigUpdate?.params?.update?.configOptions?.find((o: any) => o.id === 'mode')
      expect(forwardedModeOption.options.map((o: any) => o.value)).toEqual([
        'https://agentclientprotocol.com/protocol/session-modes#agent',
        'https://agentclientprotocol.com/protocol/session-modes#plan',
      ])
      expect(setConfigOrder).toEqual([
        {
          method: 'session/set_config_option',
          params: { sessionId: 'cop-safe-1', configId: 'allow_all', value: 'off' },
        },
      ])

      // When reactive idle reset is unconfirmed by upstream, subsequent session/prompt still fails closed until reset succeeds.
      setConfigOrder.length = 0
      confirmAllowAllOff = false
      children[0]!.update('cop-safe-1', {
        sessionUpdate: 'config_option_update',
        configOptions: buildConfigOptions({ mode: modeValue, allowAll: 'auto' }),
      })
      await tick()
      await expect(client.call('session/prompt', {
        sessionId: 'cop-safe-1',
        prompt: [{ type: 'text', text: 'blocked while unsafe' }],
      })).rejects.toMatchObject({ code: 'COPILOT_UNSAFE_SESSION_STATE' })

      confirmAllowAllOff = true
      setConfigOrder.length = 0
      await expect(client.call('session/prompt', {
        sessionId: 'cop-safe-1',
        prompt: [{ type: 'text', text: 'continue safely' }],
      })).resolves.toEqual({ stopReason: 'end_turn' })
      expect(setConfigOrder).toEqual([
        {
          method: 'session/set_config_option',
          params: { sessionId: 'cop-safe-1', configId: 'allow_all', value: 'off' },
        },
      ])

      // Replay current_mode_update(#autopilot) + allow_all during session/load followed by minimal { sessionId } still triggers fail-closed reset.
      setConfigOrder.length = 0
      modeValue = 'https://agentclientprotocol.com/protocol/session-modes#autopilot'
      allowAllValue = 'on'
      minimalLoadReplayAutopilot = true
      await client.call('session/load', { sessionId: 'cop-safe-replay', cwd: '/work/repo', mcpServers: [] })
      minimalLoadReplayAutopilot = false
      expect(setConfigOrder).toEqual([
        {
          method: 'session/set_config_option',
          params: { sessionId: 'cop-safe-replay', configId: 'mode', value: 'https://agentclientprotocol.com/protocol/session-modes#agent' },
        },
        {
          method: 'session/set_config_option',
          params: { sessionId: 'cop-safe-replay', configId: 'allow_all', value: 'off' },
        },
      ])

      // Read-only history() must never mutate pre-existing session defaults.
      await client.history('cop-hist-unsafe', '/work/repo')
      expect(children[1]!.sent.some(m => m.method === 'session/set_mode' || m.method === 'session/set_config_option')).toBe(false)

      // Fail closed if upstream does not confirm resetting allow_all to off.
      modeValue = 'https://agentclientprotocol.com/protocol/session-modes#agent'
      allowAllValue = 'on'
      confirmAllowAllOff = false
      await expect(client.call('session/new', { cwd: '/work/repo', mcpServers: [] })).rejects.toMatchObject({
        code: 'COPILOT_UNSAFE_SESSION_STATE',
      })
      await expect(client.call('dsh/sessionModes', { sessionId: 'cop-new-fail' })).rejects.toMatchObject({
        code: 'ACP_SESSION_NOT_LOADED',
      })
    } finally {
      await client.close()
    }
  })

  it('recovers authStatus to authenticated when history session/load succeeds but overflows, without confirming on failure or mismatch', async () => {
    await runScenarios(['unknown', 'auth_required'].map(initialState => ({
      name: initialState,
      run: async () => {
        let loadMode: 'auth_fail' | 'generic_fail' | 'mismatch' | 'overflow' = 'auth_fail'
        const { client } = setup((message, child, procIndex) => {
          if (message.method === 'session/load' && procIndex > 0) {
            if (loadMode === 'auth_fail') {
              child.replyError(message, -32001, 'Authentication required. Run `copilot login`.')
            } else if (loadMode === 'generic_fail') {
              child.replyError(message, -32603, 'Upstream load failure')
            } else if (loadMode === 'mismatch') {
              child.reply(message, { sessionId: 'wrong-session-id' })
            } else {
              // Emit a single message just below the 16 MiB raw/pending cap so session/load succeeds
              // and accumulator.finish() trips folded.overflow after envelope wrapping.
              child.update('cop-overflow', {
                sessionUpdate: 'available_commands_update',
                availableCommands: [{ name: 'review' }],
              })
              child.update('cop-overflow', chunk('agent_message_chunk', 'z'.repeat(16 * 1024 * 1024 - 450)))
              child.reply(message, { sessionId: 'cop-overflow', configOptions: buildConfigOptions() })
            }
            return true
          }
          return false
        })
        try {
          await client.start()
          expect(client.diagnostics().authStatus).toBe('unknown')

          if (initialState === 'auth_required') {
            loadMode = 'auth_fail'
            await expect(client.history('cop-overflow', '/work/repo')).rejects.toMatchObject({
              code: 'COPILOT_UPSTREAM_ERROR',
            })
            expect(client.diagnostics().authStatus).toBe('auth_required')
          }

          // Load failure must not falsely confirm auth.
          loadMode = 'generic_fail'
          await expect(client.history('cop-overflow', '/work/repo')).rejects.toMatchObject({
            code: 'COPILOT_UPSTREAM_ERROR',
          })
          expect(client.diagnostics().authStatus).toBe(initialState)

          // Mismatched sessionId must not falsely confirm auth.
          loadMode = 'mismatch'
          await expect(client.history('cop-overflow', '/work/repo')).rejects.toMatchObject({
            code: 'ACP_INVALID_SESSION',
          })
          expect(client.diagnostics().authStatus).toBe(initialState)

          // Successful session/load followed by history overflow must still reject ACP_HISTORY_TOO_LARGE,
          // recover authStatus to authenticated, and skip post-load metadata population.
          loadMode = 'overflow'
          await expect(client.history('cop-overflow', '/work/repo')).rejects.toMatchObject({
            code: 'ACP_HISTORY_TOO_LARGE',
          })
          expect(client.diagnostics().authStatus).toBe('authenticated')
          expect(client.lastHistoryMetadata('cop-overflow')).toBeUndefined()
        } finally {
          await client.close()
        }
      },
    })))
  })
})
