import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { describe, expect, it, vi } from 'vitest'
import { AcpRemoteGateway } from '../src/acp/gateway.js'
import { AntigravityAcpClient } from '../src/acp/adapters/antigravity-process.js'
import { cachedAgyModels, parseAgyModels } from '../src/acp/adapters/antigravity/models.js'
import { parseAcpCall } from '../src/acp/method-policy.js'
import type { SafeLogger } from '../src/logging.js'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import type { RemoteTerminalSpawner } from '../src/remote-terminal-provider.js'
import { createWorkspaceFixture } from './workspace-fixture.js'

const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } as unknown as SafeLogger

it('ACP reconfiguration stops changed backends despite failed cleanup and retries identical settings', async () => {
  await runScenarios(['terminal', 'backend'].flatMap(failure => ['command', 'disable'].map(action => ({ name: `${action}: ${failure} cleanup fails`, run: async () => {
    const temp = await mkdtemp(join(tmpdir(), 'acp-reconfigure-'))
    const cwd = await realpath(temp)
    const makeClient = () => ({ start: vi.fn(async () => {}), isReady: () => true,
      call: vi.fn(async () => ({ sessionId: 'native-1' })), respond: async () => {}, respondError: async () => {},
      onInbound: () => () => {}, onUnavailable: () => () => {}, close: vi.fn(async () => {}) })
    const old = makeClient(), replacement = makeClient(), other = makeClient()
    const factory = vi.fn((_binary, _logger, backend) => backend.id === 'antigravity' ? other : backend.command === 'old-cursor' ? old : replacement)
    let cleanupFails = true
    const terminalStop = vi.fn(async () => {
      if (failure === 'terminal' && cleanupFails) throw new Error('PTY cleanup unavailable')
    })
    old.close.mockImplementation(async () => {
      if (failure === 'backend' && cleanupFails) throw new Error('ACP cleanup unavailable')
    })
    const spawn: RemoteTerminalSpawner = Object.assign(async () => ({ output: (async function* () {})(),
      write: async () => {}, resize: async () => {}, terminate: terminalStop, completed: new Promise<{ exitCode: number | null }>(() => {}) }),
      { shells: async () => [{ path: '/verified/sh', args: ['-i'], name: 'sh' }] })
    const initial = { enabled: true, backends: [
      { id: 'cursor', enabled: true, command: 'old-cursor', args: ['acp'] },
      { id: 'antigravity', enabled: true, command: 'agy', args: [] },
    ] }
    const updated = { ...initial, backends: initial.backends.map(backend => backend.id === 'cursor'
      ? { ...backend, command: action === 'command' ? 'new-cursor' : backend.command, enabled: action !== 'disable' } : backend) }
    const gateway = new AcpRemoteGateway(initial, logger, factory, undefined, () => true, spawn)
    try {
      await gateway.start()
      const peer = gateway.createPeer({ connectionId: 'peer', peerDeviceId: 'device' }, async () => {})!
      await peer.call({ method: 'session/new', params: { backend: 'cursor', cwd } })
      await peer.call({ method: 'dsh/toolCall', params: { backend: 'cursor', sessionId: 'native-1',
        endpoint: 'terminal/create', args: { agentId: 'cursor:native-1', request: { id: 'term' } } } })
      await expect(gateway.reconfigure(updated)).rejects.toMatchObject({ code: failure === 'terminal' ? 'TERMINAL_CLEANUP_FAILED' : 'ACP_RECONFIGURE_FAILED' })
      expect(old.close).toHaveBeenCalledTimes(1)
      expect(other.close).not.toHaveBeenCalled()
      expect(gateway.availableBackends()).toEqual(['antigravity'])
      await expect(peer.call({ method: 'initialize', params: { backend: 'cursor' } })).rejects.toMatchObject({
        code: action === 'disable' ? 'ACP_BACKEND_DISABLED' : 'CURSOR_UNAVAILABLE',
      })
      await expect(peer.call({ method: 'initialize', params: { backend: 'antigravity' } })).resolves.toMatchObject({ backend: 'antigravity' })
      // Startup while cleanup remains pending cannot resurrect the old backend
      // or launch its replacement ahead of successful process cleanup.
      await gateway.start()
      expect(factory).toHaveBeenCalledTimes(2)
      cleanupFails = false
      await gateway.reconfigure(updated)
      expect(terminalStop).toHaveBeenCalledTimes(failure === 'terminal' ? 2 : 1)
      expect(old.close).toHaveBeenCalledTimes(failure === 'backend' ? 2 : 1)
      expect(other.close).not.toHaveBeenCalled()
      expect(gateway.availableBackends().sort()).toEqual(action === 'command' ? ['antigravity', 'cursor'] : ['antigravity'])
      expect(factory).toHaveBeenCalledTimes(action === 'command' ? 3 : 2)
      await gateway.reconfigure(updated)
      expect(old.close).toHaveBeenCalledTimes(failure === 'backend' ? 2 : 1)
      expect(factory).toHaveBeenCalledTimes(action === 'command' ? 3 : 2)
    } finally {
      cleanupFails = false
      try { await gateway.close() } finally { await rm(temp, { recursive: true, force: true }) }
    }
  } }))))
})

it('ACP tools enforce session authority, containment, terminal ownership and stream closure', async () => {
  await runScenarios((['cursor', 'antigravity', 'pi', 'opencode', 'claude', 'hermes', 'kimi', 'copilot'] as const).map(backend => ({ name: backend, run: async () => {
    const prefix = backend === 'antigravity' ? 'acp' : backend
    const scope = `${prefix}:native-1`
    const otherScope = `${prefix}:other`
    const wrongBackendScope = `${backend === 'cursor' ? 'opencode' : 'cursor'}:native-1`
    const temp = await mkdtemp(join(homedir(), 'dsh-acp-tools-'))
    const root = await realpath(temp)
    const cwd = join(root, 'workspace')
    const externalFile = join(root, 'outside.txt')
    await mkdir(cwd)
    await writeFile(externalFile, 'outside file')
    await writeFile(join(cwd, 'a.txt'), 'shared workspace')
    await symlink(tmpdir(), join(cwd, 'outside'))
    let enabled = true
    const writes: string[] = []
    const acp = { start: async () => {}, isReady: () => true, call: async () => ({ sessionId: 'native-1' }),
      respond: async () => {}, respondError: async () => {}, onInbound: () => () => {}, onUnavailable: () => () => {}, close: async () => {} }
    const gateway = new AcpRemoteGateway({ enabled: true, backends: [{ id: backend, enabled: true, command: 'agy', args: [] }] },
      logger, () => acp, undefined, () => enabled, async () => ({ output: (async function* () {})(),
        write: data => { writes.push(data) }, resize: () => {}, terminate: () => {}, completed: new Promise(() => {}) }))
    const frames: Array<{ event: string; data: unknown }> = []
    try {
      await gateway.start()
      const peer = gateway.createPeer({ connectionId: 'peer-1', peerDeviceId: 'device-1' }, async (event, data) => { frames.push({ event, data }) })!
      const other = gateway.createPeer({ connectionId: 'peer-2', peerDeviceId: 'device-2' }, async () => {})!
      await peer.call({ method: 'session/new', params: { backend, cwd } })
      const call = (endpoint: string, args: Record<string, unknown>) => peer.call({ method: 'dsh/toolCall', params: { backend, sessionId: 'native-1', endpoint, args } })
      await expect(call('workspaceFiles/list', { workspaceFileScopeId: scope, path: '.' })).resolves.toMatchObject({ path: '.', entries: expect.arrayContaining([expect.objectContaining({ name: 'a.txt' })]) })
      for (const [path, reason] of [
        ['..', 'outside-root'],
        ['outside', 'symlink'],
        ['missing.txt', 'not-found'],
        ['a.txt', 'not-regular-file'],
      ] as const) {
        await expect(call('workspaceFiles/list', { workspaceFileScopeId: scope, path })).rejects.toMatchObject({
          code: 'ACP_WORKSPACE_PATH_DENIED',
          details: { reason },
        })
      }
      const outsideArgs = { workspaceFileScopeId: scope, path: externalFile }
      const select = (preset: string) => peer.call({
        method: 'dsh/selectPermission', params: { backend, sessionId: 'native-1', preset },
      })
      const denied = { code: 'ACP_WORKSPACE_PATH_DENIED', details: { reason: 'outside-root' } }
      if (process.platform !== 'win32') {
        const sandbox = { workspaceFileScopeId: scope, path: '/mnt/data/' + randomUUID() + '.png' }
        await expect(call('workspaceFiles/readBytes', sandbox)).rejects.toMatchObject({ details: { reason: 'not-found' } })
        await expect(other.call({ method: 'dsh/toolCall', params: {
          backend, sessionId: 'native-1', endpoint: 'workspaceFiles/readBytes', args: sandbox,
        } })).rejects.toMatchObject({ code: 'CURSOR_SESSION_OWNED' })
      }
      await expect(call('workspaceFiles/stat', outsideArgs)).resolves.toMatchObject({ bytes: 12 })
      await expect(other.call({ method: 'dsh/toolCall', params: {
        backend, sessionId: 'native-1', endpoint: 'workspaceFiles/readAll', args: outsideArgs,
      } })).rejects.toMatchObject({ code: 'CURSOR_SESSION_OWNED' })
      await expect(select('danger-full-access')).resolves.toEqual({ preset: 'danger-full-access' })
      await expect(call('workspaceFiles/readAll', outsideArgs)).resolves.toMatchObject({ text: 'outside file' })
      await expect(call('workspaceFiles/readBytes', { ...outsideArgs, range: { offset: 0, length: 7 } }))
        .resolves.toMatchObject({ data: Buffer.from('outside').toString('base64'), eof: false })
      await expect(call('workspaceFiles/list', { ...outsideArgs, path: root })).rejects.toMatchObject(denied)
      await expect(call('workspaceFiles/readAll', { ...outsideArgs, path: '../outside.txt' })).rejects.toMatchObject(denied)
      await expect(select('workspace-write')).resolves.toEqual({ preset: 'workspace-write' })
      await expect(call('workspaceFiles/readBytes', outsideArgs)).resolves.toMatchObject({ bytes: 12 })
      await expect(call('workspaceFiles/list', { workspaceFileScopeId: otherScope })).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
      for (const args of [{}, { workspaceFileScopeId: wrongBackendScope }, { workspaceFileScopeId: scope, agentId: otherScope }]) {
        await expect(call('workspaceFiles/list', args)).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
      }
      await expect(peer.openStream({ streamId: 'wrong-scope', sessionId: 'native-1', tool: { backend, endpoint: 'workspaceFiles/changes', args: { workspaceFileScopeId: wrongBackendScope } } })).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
      await expect(other.call({ method: 'dsh/toolCall', params: { backend, sessionId: 'native-1', endpoint: 'terminal/list', args: { sessionId: scope } } })).rejects.toMatchObject({ code: 'CURSOR_SESSION_OWNED' })
      await peer.openStream({ streamId: 'files-1', sessionId: 'native-1', tool: { backend, endpoint: 'workspaceFiles/changes', args: { workspaceFileScopeId: scope } } })
      // macOS can miss a write made before the native watcher finishes starting.
      let revision = 0
      await vi.waitFor(async () => {
        await writeFile(join(cwd, 'a.txt'), `revision ${++revision}`)
        expect(frames).toContainEqual({
          event: 'agent.acp.frame',
          data: expect.objectContaining({
            streamId: 'files-1',
            frame: { method: 'dsh/workspaceTool', params: { value: expect.objectContaining({ kind: 'change' }) } },
          }),
        })
      })
      peer.closeStream({ streamId: 'files-1' })
      const termArgs = { agentId: scope, id: 'term-1', attachmentId: 'attachment-1' }
      await call('terminal/create', { agentId: scope, request: { id: 'term-1', cols: 80, rows: 24 } })
      await peer.openStream({ streamId: 'tool-1', sessionId: 'native-1', tool: { backend, endpoint: 'terminal/follow', args: termArgs } })
      await vi.waitFor(() => expect(frames).toContainEqual({ event: 'agent.acp.frame', data: expect.objectContaining({ streamId: 'tool-1', frame: expect.objectContaining({ method: 'dsh/workspaceTool' }) }) }))
      await expect(call('terminal/write', { ...termArgs, attachmentId: 'wrong', data: 'must not write' })).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
      await call('terminal/write', { ...termArgs, data: 'echo shared\n' })
      expect(writes).toEqual(['echo shared\n'])
      peer.closeStream({ streamId: 'tool-1' })
      enabled = false
      await expect(call('terminal/environment', { agentId: scope })).rejects.toMatchObject({ code: 'TERMINAL_DISABLED' })
      await expect(call('workspaceFiles/list', { workspaceFileScopeId: scope })).resolves.toBeTruthy()
      for (const endpoint of ['workspaceFiles/write', 'terminal/exec']) expect(() => parseAcpCall('dsh/toolCall', { sessionId: 'native-1', backend, endpoint, args: {} })).toThrow()
    } finally { await gateway.close(); await rm(temp, { recursive: true, force: true }) }
  } })))
})

it('AGY model acknowledgement follows CLI resume with validated live model and effort flags', async () => {
  const children: Array<{ child: ChildProcessWithoutNullStreams; args: string[]; cwd?: string }> = []
  let next = 0
  const catalog = parseAgyModels('gemini-3.8-flash-high\tGemini 3.8 Flash (High)\ngemini-3.8-flash-low\tGemini 3.8 Flash (Low)\nclaude-opus-4-6-thinking\tClaude Opus 4.6 (Thinking)\n')
  const readModels = vi.fn(async () => catalog)
  const client = new AntigravityAcpClient('agy', logger, (_bin, args, cwd) => {
    const child = new EventEmitter() as ChildProcessWithoutNullStreams
    child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough()
    child.kill = vi.fn(() => { Object.assign(child, { killed: true }); child.emit('exit', 0, null); return true })
    Object.assign(child, { exitCode: null, killed: false })
    const id = args.includes('--conversation') ? args[args.indexOf('--conversation') + 1] : `conv-${++next}`
    children.push({ child, args, cwd })
    queueMicrotask(() => (child.stdout as PassThrough).write(`${JSON.stringify({ event: 'init', conversation_id: id })}\n`))
    child.stdin.on('data', () => (child.stdout as PassThrough).write(`${JSON.stringify({ event: 'result', result: { status: 'SUCCESS', conversation_id: id } })}\n`))
    return child
  }, { cwd: tmpdir(), readModels })
  try {
    await client.start()
    const created = await client.call('session/new', { cwd: tmpdir() }) as { sessionId: string }
    await expect(client.call('dsh/selectModel', { ...created, model: 'gemini-3.8-flash', reasoningEffort: 'wrong' })).rejects.toThrow('unavailable')
    const result = await client.call('dsh/selectModel', { ...created, model: 'gemini-3.8-flash', reasoningEffort: 'low' })
    expect(result).toMatchObject({ selected: { model: 'gemini-3.8-flash', reasoningEffort: 'low' } })
    const worker = children.find(item => item.args.includes('--model'))!
    expect(worker.args).toEqual(expect.arrayContaining(['--model', 'gemini-3.8-flash-low', '--effort', 'low', '--conversation', created.sessionId]))
    expect(worker.cwd).toBe(tmpdir())
    await expect(client.call('dsh/sessionModels', created)).resolves.toMatchObject({ current: { model: 'gemini-3.8-flash', reasoningEffort: 'low' }, groups: catalog.groups })
    await client.call('session/prompt', { ...created, prompt: [{ type: 'text', text: 'hello' }] })
    const second = await client.call('dsh/selectModel', { ...created, model: 'claude-opus-4-6', reasoningEffort: 'thinking' })
    expect(second).toMatchObject({ selected: { model: 'claude-opus-4-6', reasoningEffort: 'thinking' } })
    const thinking = children.at(-1)!.args
    expect(thinking).toEqual(expect.arrayContaining(['--model', 'claude-opus-4-6-thinking']))
    expect(thinking).not.toContain('--effort')
    const starts = children.length
    await client.call('dsh/selectModel', { ...created, model: 'claude-opus-4-6', reasoningEffort: 'thinking' })
    expect(children).toHaveLength(starts)
    // A Host-discovered session resumes once, directly in the target model.
    await client.call('dsh/selectModel', { sessionId: 'discovered', cwd: tmpdir(), model: 'gemini-3.8-flash', reasoningEffort: 'low' })
    expect(children).toHaveLength(starts + 1)
    expect(children.at(-1)!.args).toEqual(expect.arrayContaining(['--conversation', 'discovered', '--model', 'gemini-3.8-flash-low']))
    expect(readModels).toHaveBeenCalledTimes(1)
  } finally { await client.close() }
})

it('AGY model catalog coalesces concurrent reads and retries failed discovery', async () => {
  const catalog = parseAgyModels('live-model\tLive model\n')
  let complete!: (value: typeof catalog) => void
  const load = vi.fn().mockRejectedValueOnce(new Error('Unavailable')).mockImplementationOnce(() => new Promise(resolve => { complete = resolve }))
  const read = cachedAgyModels(load)
  await expect(read()).rejects.toThrow('Unavailable')
  const first = read()
  const second = read()
  expect(first).toBe(second)
  complete(catalog)
  expect(await first).toBe(catalog)
  expect(await read()).toBe(catalog)
  expect(load).toHaveBeenCalledTimes(2)
})

describe('ACP WorkspaceBridge external read path guard', () => {
  it('blocks protected DSH_HOME, ~/.dsh, symlinked, and system paths under danger-full-access while allowing ordinary external files', async () => {
    const fixture = await createWorkspaceFixture('dsh-acp-guard-')
    const root = await realpath(fixture)
    const cwd = join(root, 'workspace')
    const dshHome = join(root, 'dsh-home')
    const dshCanary = join(dshHome, 'canary.txt')
    const dshMissing = join(dshHome, 'missing-key.pem')
    const dshLink = join(root, 'dsh-link')
    const ordinaryFile = join(root, 'outside.txt')
    const dotDshMissing = join(homedir(), '.dsh', `acp-guard-nonexistent-${process.pid}.key`)
    const systemPath = process.platform === 'win32'
      ? 'C:\\Windows\\System32\\drivers\\etc\\hosts'
      : '/etc/hosts'

    await mkdir(cwd, { recursive: true })
    await mkdir(dshHome, { recursive: true })
    await writeFile(join(cwd, 'a.txt'), 'inside workspace')
    await writeFile(dshCanary, 'dsh-secret-canary')
    await writeFile(ordinaryFile, 'ordinary-outside-file')
    await symlink(dshHome, dshLink, process.platform === 'win32' ? 'junction' : 'dir')

    vi.stubEnv('DSH_HOME', dshHome)
    const acp = {
      start: async () => {},
      isReady: () => true,
      call: async () => ({ sessionId: 'native-1' }),
      respond: async () => {},
      respondError: async () => {},
      onInbound: () => () => {},
      onUnavailable: () => () => {},
      close: async () => {},
    }
    const gateway = new AcpRemoteGateway(
      { enabled: true, backends: [{ id: 'cursor', enabled: true, command: 'cursor', args: ['acp'] }] },
      logger,
      () => acp,
      undefined,
      () => true,
      async () => ({
        output: (async function* () {})(),
        write: () => {},
        resize: () => {},
        terminate: () => {},
        completed: new Promise(() => {}),
      }),
    )

    const endpoints = ['workspaceFiles/stat', 'workspaceFiles/read', 'workspaceFiles/readBytes', 'workspaceFiles/readAll'] as const
    try {
      await gateway.start()
      const peer = gateway.createPeer({ connectionId: 'peer-1', peerDeviceId: 'device-1' }, async () => {})!
      await peer.call({ method: 'session/new', params: { backend: 'cursor', cwd } })
      await expect(peer.call({
        method: 'dsh/selectPermission',
        params: { backend: 'cursor', sessionId: 'native-1', preset: 'danger-full-access' },
      })).resolves.toEqual({ preset: 'danger-full-access' })

      const call = (endpoint: typeof endpoints[number], path: string) => peer.call({
        method: 'dsh/toolCall',
        params: {
          backend: 'cursor',
          sessionId: 'native-1',
          endpoint,
          args: {
            workspaceFileScopeId: 'cursor:native-1',
            path,
            ...(endpoint === 'workspaceFiles/read' ? { range: { offset: 1, limit: 10 } } : {}),
            ...(endpoint === 'workspaceFiles/readBytes' ? { range: { offset: 0, length: 64 } } : {}),
          },
        },
      })

      await runScenarios([
        ...([
          { label: 'DSH_HOME canary file', path: dshCanary, reason: 'dsh-home' },
          { label: 'DSH_HOME missing file', path: dshMissing, reason: 'dsh-home' },
          { label: 'symlink/junction to DSH_HOME', path: join(dshLink, 'canary.txt'), reason: 'dsh-home' },
          { label: '~/.dsh protected path', path: dotDshMissing, reason: 'dsh-home' },
          { label: 'disallowed system path', path: systemPath, reason: 'system' },
        ] as const).flatMap(({ label, path, reason }) =>
          endpoints.map(endpoint => ({
            name: `rejects ${endpoint} for ${label}`,
            run: async () => {
              await expect(call(endpoint, path)).rejects.toMatchObject({
                code: 'ACP_WORKSPACE_PATH_DENIED',
                details: { reason },
              })
            },
          })),
        ),
        ...endpoints.map(endpoint => ({
          name: `allows ${endpoint} for ordinary external file`,
          run: async () => {
            const res = await call(endpoint, ordinaryFile)
            expect(res).toBeTruthy()
          },
        })),
      ])
    } finally {
      vi.unstubAllEnvs()
      await gateway.close()
    }
  })

  it.skipIf(process.platform === 'win32')('blocks DSH_HOME under /tmp via tmpFileRoot regardless of danger-full-access while allowing ordinary /tmp files', async () => {
    const cwd = await createWorkspaceFixture('.dsh-acp-tmp-cwd-')
    const tmpBase = await mkdtemp(join('/tmp', 'dsh-acp-tmp-guard-'))
    const dshHome = join(tmpBase, 'dsh-home')
    const dshCanary = join(dshHome, 'identity.json')
    const dshMissing = join(dshHome, 'missing-key.pem')
    const ordinaryTmpFile = join(tmpBase, 'ordinary.txt')

    await mkdir(dshHome, { recursive: true })
    await writeFile(dshCanary, '{"privateKey":"secret"}')
    await writeFile(ordinaryTmpFile, 'ordinary-tmp-preview')

    vi.stubEnv('DSH_HOME', dshHome)
    const acp = {
      start: async () => {},
      isReady: () => true,
      call: async () => ({ sessionId: 'native-1' }),
      respond: async () => {},
      respondError: async () => {},
      onInbound: () => () => {},
      onUnavailable: () => () => {},
      close: async () => {},
    }
    const gateway = new AcpRemoteGateway(
      { enabled: true, backends: [{ id: 'cursor', enabled: true, command: 'cursor', args: ['acp'] }] },
      logger,
      () => acp,
      undefined,
      () => true,
      async () => ({
        output: (async function* () {})(),
        write: () => {},
        resize: () => {},
        terminate: () => {},
        completed: new Promise(() => {}),
      }),
    )

    const endpoints = ['workspaceFiles/stat', 'workspaceFiles/read', 'workspaceFiles/readBytes', 'workspaceFiles/readAll'] as const
    try {
      await gateway.start()
      const peer = gateway.createPeer({ connectionId: 'peer-1', peerDeviceId: 'device-1' }, async () => {})!
      await peer.call({ method: 'session/new', params: { backend: 'cursor', cwd } })

      const call = (endpoint: typeof endpoints[number], path: string) => peer.call({
        method: 'dsh/toolCall',
        params: {
          backend: 'cursor',
          sessionId: 'native-1',
          endpoint,
          args: {
            workspaceFileScopeId: 'cursor:native-1',
            path,
            ...(endpoint === 'workspaceFiles/read' ? { range: { offset: 1, limit: 10 } } : {}),
            ...(endpoint === 'workspaceFiles/readBytes' ? { range: { offset: 0, length: 64 } } : {}),
          },
        },
      })

      const makeScenarios = (modeLabel: string) => [
        ...([
          { label: 'existing file in /tmp DSH_HOME', path: dshCanary },
          { label: 'missing file in /tmp DSH_HOME', path: dshMissing },
        ] as const).flatMap(({ label, path }) =>
          endpoints.map(endpoint => ({
            name: `${modeLabel} rejects ${endpoint} for ${label}`,
            run: async () => {
              await expect(call(endpoint, path)).rejects.toMatchObject({
                code: 'ACP_WORKSPACE_PATH_DENIED',
                details: { reason: 'dsh-home' },
              })
            },
          })),
        ),
        ...endpoints.map(endpoint => ({
          name: `${modeLabel} allows ${endpoint} for ordinary /tmp file`,
          run: async () => {
            const res = await call(endpoint, ordinaryTmpFile)
            expect(res).toBeTruthy()
          },
        })),
      ]

      await runScenarios(makeScenarios('default preset'))

      await expect(peer.call({
        method: 'dsh/selectPermission',
        params: { backend: 'cursor', sessionId: 'native-1', preset: 'danger-full-access' },
      })).resolves.toEqual({ preset: 'danger-full-access' })

      await runScenarios(makeScenarios('danger-full-access'))
    } finally {
      vi.unstubAllEnvs()
      await gateway.close()
      await rm(tmpBase, { recursive: true, force: true })
    }
  })
})
