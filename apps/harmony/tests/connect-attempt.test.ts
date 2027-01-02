/** 使用真实 AppRuntime 验证连接尝试的边界隔离。 */
import { build } from 'esbuild'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import { classifyControlClose } from '../../../packages/protocol/src/close-semantics'

const here = dirname(fileURLToPath(import.meta.url))
const etsRoot = join(here, '..', 'entry', 'src', 'main', 'ets')
let directory: string
let Runtime: new () => any
let Relay: any
let Core: any
let Harness: any
let ImageLoad: any
let MarkdownImageCache: any
let parseHostImage: any
let parseLocalFileLink: any
let notifications: any

beforeAll(async () => {
  directory = mkdtempSync(join(here, '.connect-attempt-'))
  const output = join(directory, 'runtime.mjs')
  const result = await build({
    stdin: {
      contents: `export { ImageLoad } from "../entry/src/main/ets/util/ImageLoad.ets";
        export { MarkdownImageCache, parseHostImage } from "../entry/src/main/ets/util/MarkdownImage.ets";
        export { parseLocalFileLink } from "../entry/src/main/ets/util/LocalFileLink.ets";
        export { notificationManager } from "@kit.NotificationKit";
        export { AppRuntime } from ${JSON.stringify(join(etsRoot, 'services', 'AppRuntime.ets'))};\n` +
        `export { RelayTransport } from ${JSON.stringify(join(etsRoot, 'net', 'RelayTransport.ets'))};\n` +
        `export { RemoteClientCore } from ${JSON.stringify(join(etsRoot, 'net', 'RemoteClientCore.ets'))};\n` +
        `export { HarnessAlphaClient } from ${JSON.stringify(join(etsRoot, 'net', 'HarnessClient.ets'))};\n`,
      resolveDir: here,
      loader: 'ts'
    },
    bundle: true,
    format: 'esm',
    write: false,
    platform: 'neutral',
    loader: { '.ets': 'ts' },
    resolveExtensions: ['.ets', '.ts', '.js'],
    plugins: [{
      name: 'kit-stub',
      setup(pluginBuild) {
        pluginBuild.onResolve({ filter: /^@kit\./ }, () => ({ path: 'kit', namespace: 'kit-stub' }))
        pluginBuild.onLoad({ filter: /.*/, namespace: 'kit-stub' }, () => ({
          contents: `
            export const hilog = { info() {}, warn() {}, error() {} };
            let sequence = 0;
            export const cryptoFramework = { createRandom: () => ({ generateRandomSync: n => ({ data: new Uint8Array(n).fill(++sequence) }) }) };
            export const fileIo = {}; export const notificationManager = {
              SlotType: {}, ContentType: {}, addSlot: async () => {}
            };
            export const util = { Base64Helper: class {
              decodeSync(value) { return Buffer.from(value, 'base64') }
              encodeToStringSync(value) { return Buffer.from(value).toString('base64') }
            } };
            export const url = { URL }; export const http = {}; export const bundleManager = {};
            export const preferences = {}; export const asset = {}; export const i18n = {};
            export const webSocket = {}; export const webview = { WebviewController: class {} };
            export const connection = {}; export const backgroundTaskManager = {}; export const wantAgent = {};
          `,
          loader: 'js'
        }))
      }
    }]
  })
  writeFileSync(output, result.outputFiles[0].text)
  const mod = await import(pathToFileURL(output).href)
  ImageLoad = mod.ImageLoad
  MarkdownImageCache = mod.MarkdownImageCache
  parseHostImage = mod.parseHostImage
  parseLocalFileLink = mod.parseLocalFileLink
  notifications = mod.notificationManager
  Runtime = mod.AppRuntime
  Relay = mod.RelayTransport
  Core = mod.RemoteClientCore
  Harness = mod.HarnessAlphaClient
})

afterAll(() => {
  if (directory !== undefined) rmSync(directory, { recursive: true, force: true })
})

describe('AppRuntime session body search', () => {
  it('drops late search responses after switching query, closing search or replacing the client', async () => {
    await runScenarios(['query', 'clear', 'host'].map(change => ({
      name: change,
      run: async () => {
        const app = new Runtime()
        const old = deferred<object[]>()
        app.notify = vi.fn()
        app.harness = { sessionSearch: vi.fn().mockReturnValueOnce(old.promise).mockResolvedValue([{ sessionId: 'new' }]) }
        const pending = app.searchSessions('first')
        if (change === 'host') app.harness = {}
        else await app.searchSessions(change === 'clear' ? '' : 'second')
        old.resolve([{ sessionId: 'old' }])
        await pending
        expect(app.searchResults?.map((item: any) => item.sessionId)).toEqual(change === 'query' ? ['new'] : undefined)
      },
    })))
  })

  it('keeps the original compact boundary when all tools on a history page were removed', async () => {
    const app = new Runtime()
    const sessionPage = vi.fn().mockResolvedValueOnce({ entries: [], hasMore: true, compactOldestSeq: 12 })
      .mockResolvedValueOnce({ entries: [], hasMore: false, compactOldestSeq: 2 })
    app.harness = { sessionPage }
    app.currentSessionId = 's'
    app.historyHasMore = true
    app.oldestHistorySeq = 20
    await app.loadOlderHistory()
    expect(sessionPage.mock.calls.map(args => args[1])).toEqual([20, 12])
    expect(app.historyHasMore).toBe(false)
    expect(app.oldestHistorySeq).toBe(2)
  })

  it('prefers a matching snippet on an older page and stops when the cursor stalls', async () => {
    await runScenarios(['older', 'stalled'].map(mode => ({
      name: mode,
      run: async () => {
        const app = new Runtime()
        app.harness = {}
        app.phase = 'chat'
        app.currentSessionId = 'a'
        app.historyHasMore = true
        app.oldestHistorySeq = 20
        app.messages = [{ id: 'recent', kind: 'user', text: 'needle' }]
        app.loadOlderHistory = vi.fn(async () => {
          if (mode === 'older') {
            app.oldestHistorySeq = 10
            app.messages.unshift({ id: 'first', kind: 'assistant', text: 'old needle here' })
          }
        })
        expect(await app.openSearchResult('a', 'needle', '…old needle…')).toBe(mode === 'older' ? 'first' : 'recent')
        expect(app.loadOlderHistory).toHaveBeenCalledTimes(1)
      },
    })))
  })
})

describe('AppRuntime directory backpressure and acknowledged writes', () => {
  function connected() {
    const app = new Runtime()
    app.phase = 'chat'
    app.config = { baseUrl: 'https://server.test', email: 'alice' }
    app.connectedDeviceId = 'host'
    app.connectedHostIdentity = 'host-key'
    app.currentSessionId = 'source'
    app.lastSessionCwd = '/workspace'
    app.notify = vi.fn()
    app.setBusy = vi.fn()
    app.refreshSessionsSoon = vi.fn()
    app.rememberRecentSession = vi.fn()
    app.refreshProjections = vi.fn(async () => {})
    app.scheduleImageHydration = vi.fn()
    return app
  }

  it('backs off a throttled list once without dropping the resumed chat or retrying writes', async () => {
    vi.useFakeTimers()
    try {
      const app = connected()
      const rpc = vi.fn(async () => ({ ok: false, error: { code: 'RATE_LIMITED', message: 'busy' } }))
      app.harness = new Harness({ rpc }, 1, () => {}, [])
      app.sessions = [{ sessionId: 'source' }]
      app.workspaces = [{ workspaceId: 'w' }]
      app.messages = [{ id: 'last' }]
      const loading = app.loadSessionsAfterConnect()
      await vi.advanceTimersByTimeAsync(1499)
      expect(rpc).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(1)
      await loading
      expect(rpc).toHaveBeenCalledTimes(2)
      expect(app.sessionsLoadFailed).toBe(true)
      expect(app.currentSessionId).toBe('source')
      expect(app.messages).toEqual([{ id: 'last' }])
      await expect(app.harness.sessionCreate('/workspace')).rejects.toMatchObject({ code: 'RATE_LIMITED' })
      expect(rpc).toHaveBeenCalledTimes(3)
    } finally {
      vi.useRealTimers()
    }
  })

  it('preserves the rate limit when the plugin inventory retry is also throttled', async () => {
    vi.useFakeTimers()
    try {
      const app = connected()
      const rpc = vi.fn(async () => ({ ok: false, error: { code: 'RATE_LIMITED', message: 'busy' } }))
      app.harness = new Harness({ rpc }, 1, () => {}, [])
      const loading = expect(app.hostPluginInventory()).rejects.toMatchObject({ code: 'RATE_LIMITED' })
      await vi.advanceTimersByTimeAsync(1499)
      expect(rpc).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(1)
      await loading
      expect(rpc).toHaveBeenCalledTimes(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it('recovers acknowledged creates and forks only for the same verified host and intent', async () => {
    await runScenarios(['create', 'fork'].flatMap(action => ['same', 'other', 'occupied', 'late'].map(mode => ({
      name: action + '-' + mode,
      run: async () => {
        const app = connected()
        const submit = vi.fn().mockResolvedValueOnce('child').mockResolvedValueOnce('other-child')
        const history = vi.fn().mockRejectedValueOnce(new Error('lost reply'))
          .mockImplementation(async (id: string) => ({
            entries: id === 'child' && mode === 'late' ? [{ event: { type: 'turn/start' } }] : [],
            hasMore: false,
          }))
        const list = vi.fn(async () => [{ sessionId: 'child', blank: true, running: mode === 'occupied' }])
        const client = { sessionCreate: submit, sessionFork: submit, sessionHistory: history, sessionList: list, close: vi.fn(async () => {}) }
        app.harness = client
        const act = () => action === 'fork' ? app.forkCurrentSession(3) : app.createNewSession()
        await Promise.all([act(), act()])
        expect(app.currentSessionId).toBe('source')
        expect(submit).toHaveBeenCalledOnce()
        expect(app.canRetry()).toBe(true)
        expect(history.mock.calls.map(args => args[0])).toEqual(['child', 'source'])
        app.teardownConnection()
        app.teardownConnection() // Another attempt failed before reaching the Host.
        app.connectedDeviceId = 'host'
        app.connectedHostIdentity = 'host-key'
        app.currentSessionId = 'source'
        app.harness = { ...client }
        if (mode === 'other') app.connectedHostIdentity = 'another-key'
        await act()
        expect(submit).toHaveBeenCalledTimes(mode === 'other' ? 2 : 1)
        expect(list).toHaveBeenCalledTimes(mode === 'other' ? 0 : 1)
        const blocked = ['occupied', 'late'].includes(mode) && action === 'create'
        expect(history).toHaveBeenCalledTimes(blocked ? mode === 'late' ? 4 : 2 : 3)
        expect(app.currentSessionId).toBe(blocked ? 'source' : mode === 'other' ? 'other-child' : 'child')
      }
    }))))
  })
})

describe('AppRuntime archived catalog read isolation', () => {
  it('refreshes stale archive reads after archive/unarchive/rename without replaying writes', async () => {
    await runScenarios(['archive', 'unarchive', 'rename'].map(operation => ({
      name: operation,
      run: async () => {
        const app = new Runtime()
        const a = { sessionId: 'a', updatedAt: 1 }, b = { sessionId: 'b', updatedAt: 2 }
        const oldRead = deferred<object[]>(), freshRead = deferred<object[]>()
        const harness = {
          supportsSessionListArchiveFilter: true,
          sessionList: vi.fn().mockReturnValueOnce(oldRead.promise).mockReturnValueOnce(freshRead.promise),
          sessionArchive: vi.fn(async () => ['a', 'b']),
          sessionUnarchive: vi.fn(async () => ['a']),
          sessionRename: vi.fn(async () => undefined),
        }
        app.harness = harness
        app.phase = 'chat'
        app.sessionFilterMode = 'all'
        app.sessions = [{ ...a }, { ...b }]
        app.archivedSessionIds = operation === 'archive' ? ['a'] : ['a', 'b']
        app.notify = vi.fn()
        app.rememberSessions = vi.fn()
        app.persistSessionSnapshot = vi.fn()
        const loading = app.ensureArchivedSessionsLoaded()
        if (operation === 'archive') await app.archiveSession('b')
        else if (operation === 'unarchive') {
          await app.unarchiveSession('b')
          app.sessions = [a, { ...b, title: 'Current active title' }]
        } else {
          app.currentSessionId = 'b'
          await app.renameCurrentSession('Renamed archived session')
        }
        await app.ensureArchivedSessionsLoaded()
        oldRead.resolve(operation === 'archive' ? [a] : [a, b])
        for (let i = 0; i < 12; i++) await Promise.resolve()
        expect(app.sessions.map((row: any) => row.sessionId)).toEqual(['a', 'b'])
        if (operation === 'unarchive') expect(app.sessions[1].title).toBe('Current active title')
        if (operation === 'rename') expect(app.sessions[1].title).toBe('Renamed archived session')
        expect(harness.sessionList).toHaveBeenCalledTimes(2)
        freshRead.resolve(operation === 'archive' ? [a, b] : operation === 'rename' ? [a, { ...b, title: 'Renamed archived session' }] : [a])
        await loading
        expect(app.sessions.map((row: any) => row.sessionId).sort()).toEqual(['a', 'b'])
        expect(app.archivedSessionsLoading).toBe(false)
        await app.ensureArchivedSessionsLoaded()
        expect(harness.sessionList).toHaveBeenCalledTimes(2)
        expect(operation === 'archive' ? harness.sessionArchive : operation === 'rename' ? harness.sessionRename : harness.sessionUnarchive).toHaveBeenCalledTimes(1)
      },
    })))
  })
})

describe('AppRuntime workspace snapshot isolation', () => {
  it('ignores a late workspace baseline after switching hosts and keeps the new host snapshot intact', async () => {
    const app = new Runtime()
    const old = deferred<any>()
    const fresh = deferred<any>()
    const oldHarness = { workspaceList: vi.fn(() => old.promise) }
    const freshHarness = { workspaceList: vi.fn(() => fresh.promise) }
    const save = vi.fn()
    app.store = { saveWorkspaceSnapshot: save }
    app.notify = vi.fn()
    app.ensureArchivedSessionsLoaded = vi.fn(async () => undefined)
    app.phase = 'chat'
    app.lastDeviceId = 'host-a'
    app.harness = oldHarness
    const oldLoad = app.loadWorkspaces()

    // 切主机：旧请求仍挂着，新主机先返回自己的 baseline。
    app.lastDeviceId = 'host-b'
    app.harness = freshHarness
    app.workspaces = []
    const freshLoad = app.loadWorkspaces()
    fresh.resolve({
      items: [{ workspaceId: 'b', title: 'Host B', path: '/b', sessionIds: ['s-b'], updatedAt: 2 }],
      archivedSessionIds: [],
      pinnedSessionIds: []
    })
    await freshLoad
    expect(app.workspaces.map((item: any) => item.workspaceId)).toEqual(['b'])

    // 旧主机晚到的响应必须被丢弃：不覆盖列表，也不按新主机写 snapshot。
    old.resolve({
      items: [{ workspaceId: 'a', title: 'Host A', path: '/a', sessionIds: ['s-a'], updatedAt: 1 }],
      archivedSessionIds: ['a-archive'],
      pinnedSessionIds: ['a-pin']
    })
    await oldLoad
    expect(app.workspaces.map((item: any) => item.workspaceId)).toEqual(['b'])
    expect(app.archivedSessionIds).toEqual([])
    expect(save).toHaveBeenCalledTimes(1)
    const saved = JSON.parse(save.mock.calls[0][0])
    expect(saved.host).toBe('host-b')
    expect(saved.items.map((item: any) => item.workspaceId)).toEqual(['b'])
  })

  it('clears workspace groups together with the old host connection state', () => {
    const app = new Runtime()
    app.workspaces = [{ workspaceId: 'a', title: 'Host A', path: '/a', sessionIds: [], updatedAt: 1 }]
    app.teardownConnection(false)
    expect(app.workspaces).toEqual([])
  })
})

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

function setupApp() {
  const app = new Runtime()
  app.phase = 'devices'
  app.config = { baseUrl: 'https://server.test', email: 'a@test' }
  app.identity = { deviceId: 'client', publicKey: 'client-key', privateKey: 'client-secret' }
  app.credentials = { accessToken: 'token', refreshToken: 'refresh', accessTokenExpiresAt: Date.now() + 3600000 }
  app.store = {
    loadHostGateway: vi.fn(() => 'https://gateway.test'),
    saveHostGateway: vi.fn(async () => undefined),
    saveLastHost: vi.fn(),
    saveHostInfo: vi.fn(),
    saveTransportPreference: vi.fn(),
    loadHostPins: vi.fn(() => ({})),
    saveHostPin: vi.fn(async () => undefined),
    loadHostInfo: vi.fn(() => '')
  }
  app.notify = vi.fn()
  app.ensureApi = vi.fn(async () => ({
    discoverHostGateway: vi.fn(async () => 'https://gateway.test'),
    iceServersJson: vi.fn(async () => '[]')
  }))
  app.deviceForWithRetry = vi.fn(async (deviceId: string) => ({
    deviceId,
    name: deviceId,
    platform: 'test',
    identityKey: 'host-key-' + deviceId,
    clientVersion: 'test',
    harnessVersion: 'test',
    online: true,
    presenceKnown: true
  }))
  app.enforceHostPin = vi.fn(async () => '')
  app.loadSessionsAfterConnect = vi.fn(async () => undefined)
  app.applyCompactHistory = vi.fn(async () => undefined)
  app.probeIceConfig = vi.fn(async () => undefined)
  return app
}

function installBoundaries(options: { failFirstCore?: boolean; holdHarness?: boolean } = {}) {
  const dials: string[] = []
  const pending = new Map<string, ReturnType<typeof deferred<void>>>()
  const coreInstances: any[] = []
  const relayInstances: any[] = []
  const harnessInstances: any[] = []
  const harnessRelease = deferred<void>()
  const originals = {
    relayConnect: Relay.prototype.connect,
    relayClose: Relay.prototype.close,
    coreConnect: Core.prototype.connect,
    coreClose: Core.prototype.close,
    coreRpc: Core.prototype.rpc,
    harnessStart: Harness.prototype.start,
    harnessClose: Harness.prototype.close
  }

  Relay.prototype.connect = vi.fn(function (this: any) {
    const target = this.options?.targetDeviceId ?? ''
    dials.push(target)
    relayInstances.push(this)
    const wait = deferred<void>()
    pending.set(target, wait)
    return wait.promise
  })
  Relay.prototype.close = vi.fn(function (this: any) {
    this.closedForTest = true
    const target = this.options?.targetDeviceId ?? ''
    pending.get(target)?.reject(new Error('closed by test boundary'))
    return undefined
  })
  Core.prototype.connect = vi.fn(async function (this: any) {
    coreInstances.push(this)
    if (options.failFirstCore && coreInstances.length === 1) {
      throw new Error('A core connect failed')
    }
  })
  Core.prototype.rpc = vi.fn(async function (method: string) {
    if (method === 'harness.transport.describe') {
      return { capabilities: ['harness.remote.v1'] }
    }
    return { items: [] }
  })
  Core.prototype.close = vi.fn(function (this: any) {
    this.closedForTest = true
    return undefined
  })
  Harness.prototype.start = vi.fn(async function (this: any) {
    harnessInstances.push(this)
    if (options.holdHarness) await harnessRelease.promise
  })
  Harness.prototype.close = vi.fn(async function (this: any) {
    this.closedForTest = true
  })

  return {
    dials,
    pending,
    coreInstances,
    relayInstances,
    harnessInstances,
    harnessRelease,
    restore() {
      Relay.prototype.connect = originals.relayConnect
      Relay.prototype.close = originals.relayClose
      Core.prototype.connect = originals.coreConnect
      Core.prototype.close = originals.coreClose
      Core.prototype.rpc = originals.coreRpc
      Harness.prototype.start = originals.harnessStart
      Harness.prototype.close = originals.harnessClose
    }
  }
}

describe('Harmony request delivery', () => {
  it('never falls back to a prompt after a failed or unconfirmed command', async () => {
    await runScenarios(['timeout', 'denied', 'empty', 'switched', 'success'].map(kind => ({
      name: kind,
      run: async () => {
        const app = setupApp()
        app.phase = 'chat'
        app.currentSessionId = 'A'
        const reply = deferred<object | undefined>()
        const harness = { commandsExecute: vi.fn(() => reply.promise), sessionPrompt: vi.fn() }
        app.harness = harness
        // turn/end arrived while the session list still says running.
        app.sessions = [{ sessionId: 'A', running: true, queued: [], hasQueueSnapshot: true }]
        const pending = app.sendPrompt('/compact')
        expect(app.queuedPrompts()).toEqual([])
        if (kind === 'switched') {
          app.currentSessionId = 'B'
          app.messages = []
          reply.resolve({ result: { kind: 'success', text: 'done' } })
        } else if (kind === 'success') reply.resolve({ result: { kind: 'success', text: 'done' } })
        else if (kind === 'empty') reply.resolve({})
        else reply.reject(new Error(kind))
        await pending
        app.reconcileQueuedWithInbox()
        expect(app.queuedPrompts()).toEqual([])
        expect(harness.commandsExecute).toHaveBeenCalledTimes(1)
        expect(harness.sessionPrompt).not.toHaveBeenCalled()
        if (kind === 'switched') expect(app.messages).toEqual([])
        else if (kind === 'success') expect(app.messages.at(-1)).toMatchObject({ kind: 'assistant', sessionId: 'A' })
        else expect(app.errorMsg).not.toBe('')
      },
    })))
  })

  it('keeps a manual prompt retry on its original host, session and request ID', async () => {
    await runScenarios(['host', 'session', 'late', 'confirmed', 'same'].map(change => ({
      name: change,
      run: async () => {
        const app = setupApp()
        app.phase = 'chat'
        app.currentSessionId = 'A'
        const send = vi.fn().mockRejectedValueOnce(new Error('timeout')).mockResolvedValue(undefined)
        app.harness = { sessionPrompt: send }
        const pending = app.sendPrompt('test')
        if (change === 'late') app.currentSessionId = 'B'
        if (change === 'confirmed') app.messages = [{ ...app.messages[0], id: 'acknowledged' }]
        await pending
        if (change === 'late' || change === 'confirmed') expect(app.retryLabel()).toBe('')
        if (change === 'session') app.currentSessionId = 'B'
        if (change === 'host') app.harness = { sessionPrompt: send }
        app.steerMode = !app.steerMode
        app.retryLastError()
        expect(send).toHaveBeenCalledTimes(change === 'same' ? 2 : 1)
        if (change === 'same') expect(send.mock.calls[1]).toEqual(send.mock.calls[0])
      },
    })))
  })

  it('does not resubmit an RPC or replay a relay frame after an uncertain send', async () => {
    vi.useFakeTimers()
    try {
      const send = vi.fn().mockRejectedValue(new Error('relay connection has not been authorized'))
      const core = new Core({ send })
      const failed = core.rpc('harness.remote.call', { endpoint: 'session/prompt' }).catch((e: Error) => e)
      const relay = new Relay('wss://server.test', { targetDeviceId: 'host' })
      const socket = {
        send: vi.fn((_data, cb) => cb(new Error('write failed'), false)),
        off: vi.fn(), close: vi.fn(),
      }
      relay.socket = socket
      relay.connectionId = 'connection'
      await relay.send(new Uint8Array([1]))
      await vi.advanceTimersByTimeAsync(1_000)
      expect(await failed).toMatchObject({ code: 'CONNECTION_FAILED' })
      expect(send).toHaveBeenCalledOnce()
      expect(socket.send).toHaveBeenCalledOnce()
      expect(relay.isAuthorized()).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('AppRuntime 连接尝试边界', () => {
  it('stops a replaced connection during warmup, handshake or chat, including after network recovery', async () => {
    await runScenarios(['warmup', 'handshake', 'chat'].map(stage => ({
      name: stage,
      run: async () => {
        vi.useFakeTimers()
        const boundary = installBoundaries()
        try {
          const app = setupApp()
          app.reconnecting = true
          app.reconnectAttempt = 1
          app.autoRecovering = true
          const attempt = app.connectDevice('A')
          await vi.advanceTimersByTimeAsync(1)
          const relay = boundary.relayInstances[0]
          const replace = () => relay.handleControlClose({ code: 4003, reason: 'replaced' })
          if (stage === 'warmup') {
            replace()
            boundary.pending.get('A')!.reject(new Error('replaced'))
          } else if (stage === 'handshake') {
            Core.prototype.connect.mockImplementationOnce(async () => {
              replace()
              throw new Error('replaced')
            })
            boundary.pending.get('A')!.resolve()
          } else {
            boundary.pending.get('A')!.resolve()
            await attempt
            expect(app.phase).toBe('chat')
            replace()
            app.handleDisconnect()
          }
          await attempt
          expect(app.phase).toBe('devices')
          expect(Core.prototype.connect).toHaveBeenCalledTimes(stage === 'warmup' ? 0 : 1)
          expect(app.reconnecting).toBe(false)
          expect(app.reconnectAttempt).toBe(0)
          expect(app.autoRecovering).toBe(false)
          app.recoverAfterNetwork()
          await vi.advanceTimersByTimeAsync(60_000)
          expect(boundary.dials).toEqual(['A'])
        } finally {
          boundary.restore()
          vi.useRealTimers()
        }
      },
    })))
  })

  it('matches the shared close policy for heartbeats, shutdowns and terminal application closes', async () => {
    const cases = [
      [4001, 'CONNECTION_FAILED'], [4001, ''], [4001, 'connection_failed'], [4001, 'OTHER_CONNECTION_FAILED'],
      [4001, 'AUTH_INVALID'], [4001, 'server shutdown'], [1013, 'server shutdown'],
      [4009, 'server shutdown'], [4009, 'heartbeat timeout'], [4009, 'unknown'], [4009, ''],
      [4003, 'server shutdown'], [4004, 'CONNECTION_FAILED'],
    ] as const
    await runScenarios(cases.map(([code, reason]) => ({
      name: `${code} ${reason}`,
      run: () => {
        const relay = new Relay('wss://server.test', {})
        relay.handleControlClose({ code, reason })
        expect(relay.closeVerdict.stopAutoReconnect).toBe(!classifyControlClose(code, reason).retryable)
      },
    })))
  })

  it('A 自动等桥，切到仅中继后由公开 API 重启且旧尝试不再拨号', async () => {
    const boundary = installBoundaries()
    try {
      let ready = false
      const app = setupApp()
      app.attachRtcBridge({ isReady: () => ready })
      const attemptA = app.connectDevice('A')
      await vi.waitFor(() => expect(app.phase).toBe('connecting'))
      const switching = app.setTransportPreference(2)
      await expect.poll(() => boundary.dials.length).toBe(1)
      expect(boundary.dials).toEqual(['A'])

      ready = true
      await attemptA
      boundary.pending.get('A')?.resolve()
      await switching
      expect(boundary.dials).toEqual(['A'])
    } finally {
      boundary.restore()
    }
  })

  it('A 的迟到失败不关闭 B，且不清掉 B 的 30 秒看门狗', async () => {
    vi.useFakeTimers()
    const boundary = installBoundaries()
    try {
      const app = setupApp()
      const attemptA = app.connectDevice('A')
      await vi.advanceTimersByTimeAsync(1)
      expect(boundary.dials).toEqual(['A'])
      app.cancelConnect()
      const attemptB = app.connectDevice('B')
      await vi.advanceTimersByTimeAsync(1)
      expect(boundary.dials).toEqual(['A', 'B'])

      boundary.pending.get('A')?.reject(new Error('A 延迟失败'))
      await vi.advanceTimersByTimeAsync(1)
      expect(app.phase).toBe('connecting')
      await vi.advanceTimersByTimeAsync(29990)
      expect(app.phase).toBe('connecting')
      await vi.advanceTimersByTimeAsync(10)
      expect(app.phase).toBe('devices')
      expect(app.errorMsg).toContain('30 秒')

      boundary.pending.get('B')?.resolve()
      await attemptA
      await attemptB
    } finally {
      boundary.restore()
      vi.useRealTimers()
    }
  })

  it('A catch 等待 saveHostGateway 时，不能清理已经建立的 B', async () => {
    vi.useFakeTimers()
    const boundary = installBoundaries({ failFirstCore: true, holdHarness: true })
    const saveGate = deferred<void>()
    const saveStarted = deferred<void>()
    try {
      const app = setupApp()
      app.store.saveHostGateway = vi.fn(() => {
        saveStarted.resolve()
        return saveGate.promise
      })
      const attemptA = app.connectDevice('A')
      await vi.advanceTimersByTimeAsync(1)
      expect(boundary.dials).toEqual(['A'])
      boundary.pending.get('A')?.resolve()
      await saveStarted.promise
      app.cancelConnect()
      const attemptB = app.connectDevice('B')
      await vi.advanceTimersByTimeAsync(1)
      expect(boundary.dials).toEqual(['A', 'B'])
      expect(app.phase).toBe('connecting')
      boundary.pending.get('B')?.resolve()
      await expect.poll(() => boundary.coreInstances.length).toBeGreaterThanOrEqual(2)
      const bCore = boundary.coreInstances[boundary.coreInstances.length - 1]
      const bRelay = boundary.relayInstances[boundary.relayInstances.length - 1]
      saveGate.resolve()
      await vi.advanceTimersByTimeAsync(1)
      expect(app.phase).toBe('connecting')
      expect(bCore.closedForTest).not.toBe(true)
      expect(bRelay.closedForTest).not.toBe(true)
      await vi.advanceTimersByTimeAsync(29000)
      expect(app.phase).toBe('connecting')
      expect(bCore.closedForTest).not.toBe(true)
      expect(bRelay.closedForTest).not.toBe(true)
      await vi.advanceTimersByTimeAsync(1000)
      expect(app.phase).toBe('devices')
      boundary.harnessRelease.resolve()
      await attemptA
      await attemptB
    } finally {
      boundary.restore()
      vi.useRealTimers()
    }
  })

  it('A 的迟到完成也不关闭 B，B 的看门狗仍按自身时刻判定', async () => {
    vi.useFakeTimers()
    const boundary = installBoundaries()
    try {
      const app = setupApp()
      const attemptA = app.connectDevice('A')
      await vi.advanceTimersByTimeAsync(1)
      expect(boundary.dials).toEqual(['A'])
      app.cancelConnect()
      const attemptB = app.connectDevice('B')
      await vi.advanceTimersByTimeAsync(1)
      expect(boundary.dials).toEqual(['A', 'B'])

      boundary.pending.get('A')?.resolve()
      await vi.advanceTimersByTimeAsync(1)
      expect(app.phase).toBe('connecting')
      await vi.advanceTimersByTimeAsync(29990)
      expect(app.phase).toBe('connecting')
      await vi.advanceTimersByTimeAsync(10)
      expect(app.phase).toBe('devices')
      expect(app.errorMsg).toContain('30 秒')

      boundary.pending.get('B')?.resolve()
      await attemptA
      await attemptB
    } finally {
      boundary.restore()
      vi.useRealTimers()
    }
  })
})

describe('Harmony chat resources', () => {
  it('only accepts explicit loopback hosts and application ports for Host image reads', () => {
    expect(parseHostImage('http://127.0.0.1:8080/path.png')).toEqual({ port: 8080, path: '/path.png' })
    expect(parseHostImage('http://localhost:8080/path.png')).toEqual({ port: 8080, path: '/path.png' })
    for (const src of ['http://127.0.0.1:80/a', 'http://localhost:65536/a', 'https://example.org/a',
      'http://localhost.example.org:8080/a', 'http://localhost@other:8080/a']) {
      expect(parseHostImage(src)).toBeUndefined()
    }
  })

  it('limits automatic image load churn and discards cached and pending images on a context change', () => {
    const cache = new MarkdownImageCache()
    const cancel = vi.fn()
    cache.markPending('pending', { cancel })
    for (let i = 0; i < 19; i++) cache.put(String(i), { i })
    expect(cache.defer('new')).toBe(true)
    cache.put('new', {})
    cache.put('latest', {})
    expect(cache.has('0')).toBe(false)
    expect(cache.defer('0')).toBe(true)
    cache.fail('bad', 'error')
    cache.clear()
    expect(cancel).toHaveBeenCalledTimes(1)
    expect(cache.has('new')).toBe(false)
    expect(cache.defer('bad')).toBe(false)
  })

  it('normalizes local links without treating remote URLs as Host files', async () => {
    await runScenarios([
      { url: 'file:///a%20b/%E4%B8%AD.ts#L42', expected: { path: '/a b/中.ts', line: 42 } },
      { url: 'file:///C:/a.ts:12:3', expected: { path: 'C:/a.ts', line: 12 } },
      { url: '/a%23L2:9', expected: { path: '/a#L2', line: 9 } },
      { url: 'https://example.org/x:1', expected: undefined }
    ].map(({ url, expected }) => ({
      name: url,
      run: async () => { expect(parseLocalFileLink(url)).toEqual(expected) }
    })))
  })

  it('keeps progressing transfers alive and closes a stalled or abandoned read once', async () => {
    await runScenarios(['progress', 'timeout', 'leave'].map(mode => ({
      name: mode,
      run: async () => {
        vi.useFakeTimers()
        try {
          const expired = vi.fn()
          const task = new ImageLoad(expired)
          const operations: string[] = []
          let reads = 0
          const rpc = async (_method: string, { op }: { op: string }) => {
            operations.push(op)
            if (op === 'http.open') return { status: 200 }
            if (op === 'http.read') {
              reads++
              await new Promise(resolve => setTimeout(resolve, mode === 'progress' ? 16000 : 70000))
              return { data: 'YQ==', done: reads === 4 }
            }
            return {}
          }
          const client = new Harness({ rpc }, 1, () => {}, [])
          const result = client.loopbackHttpGet(8000, '/image', task).finally(() => task.finish())
          await vi.advanceTimersByTimeAsync(1000)
          if (mode === 'progress') {
            await vi.advanceTimersByTimeAsync(64000)
            expect(await result).toBe('YWFhYQ==')
            expect(reads).toBe(4)
          } else {
            if (mode === 'leave') task.cancel()
            else await vi.advanceTimersByTimeAsync(60000)
            expect(operations).toEqual(['http.open', 'http.read', 'close'])
            const rejected = expect(result).rejects.toThrow('LOOPBACK_CANCELLED')
            await vi.advanceTimersByTimeAsync(70000)
            await rejected
            expect(reads).toBe(1)
          }
          expect(expired).toHaveBeenCalledTimes(mode === 'timeout' ? 1 : 0)
          expect(operations.filter(op => op === 'close')).toHaveLength(1)
        } finally {
          vi.useRealTimers()
        }
      }
    })))
  })

  it('withdraws only the resolved request after its pending publish finishes', async () => {
    const app = new Runtime()
    app.notificationsEnabled = true
    app.appBackground = true
    let finish!: () => void
    const delayed = new Promise<void>(resolve => { finish = resolve })
    notifications.publish = vi.fn(() => delayed)
    notifications.cancel = vi.fn(async () => {})
    for (const approvalId of ['Aa', 'BB']) {
      app.handleFrame({ rpcId: approvalId, payload: {
        type: 'approval/requested', sessionId: 'other', approvalId, toolName: 'private-tool', reason: 'private-path'
      } })
    }
    await Promise.resolve()
    expect(notifications.publish).toHaveBeenCalledTimes(2)
    const [first, second] = notifications.publish.mock.calls.map(([request]: any[]) => request)
    expect(first.id).not.toBe(second.id)
    expect(JSON.stringify(first.content)).not.toContain('private-')
    app.handleFrame({ rpcId: '', payload: { type: 'approval/resolved', approvalId: 'Aa', outcome: 'cancelled' } })
    await Promise.resolve()
    expect(notifications.cancel).not.toHaveBeenCalled()
    finish()
    await Promise.all(app.noticeOperations.values())
    expect(notifications.cancel.mock.calls).toEqual([[first.id]])
  })
})

describe('Harmony queue reconciliation', () => {
  function conversation() {
    const app = new Runtime()
    app.harness = { updateQueue: vi.fn().mockResolvedValue(undefined) }
    app.notify = vi.fn()
    app.refreshSessionsSoon = vi.fn()
    app.currentSessionId = 's'
    app.sessions = [{ sessionId: 's', hasQueueSnapshot: true, queued: [] }]
    app.messages = []
    return app
  }

  it('requires the Host occurrence ID and settles a successful mutation before the next snapshot', async () => {
    const app = conversation()
    app.messages = [{ kind: 'user', sessionId: 's', id: 'local:r', queued: true, queueItemId: '', requestRpcId: 'r' }]
    await app.removeQueued(app.queuedPrompts()[0])
    expect(app.harness.updateQueue).not.toHaveBeenCalled()
    expect(app.queuedPrompts()).toHaveLength(1)
    app.sessions[0].queued = [{ id: 'occurrence', rpcId: '', preview: 'scheduled' }]
    await app.removeQueued(app.queuedPrompts()[0])
    expect(app.harness.updateQueue).toHaveBeenCalledWith('s', 'occurrence', 'remove')
    expect(app.sessions[0].queued).toEqual([])
    expect(app.messages).toHaveLength(1)
  })

  it('preserves unacknowledged rows but removes a dropped occurrence after Host adoption', () => {
    const app = conversation()
    app.messages = [{ kind: 'user', id: 'local:r', queued: true, requestRpcId: 'r', queueItemId: '',
      questions: [], files: [], images: [], imageRefs: [], imageAttachmentIds: [], rev: 0 }]
    app.reconcileQueuedWithInbox()
    expect(app.queuedPrompts()).toHaveLength(1)
    app.sessions[0].queued = [{ id: 'q', rpcId: 'r', preview: 'x' }]
    app.reconcileQueuedWithInbox()
    expect(app.queuedPrompts()).toHaveLength(1)
    expect(app.queuedPrompts()[0].queueItemId).toBe('q')
    app.sessions[0].queued = []
    app.reconcileQueuedWithInbox()
    expect(app.queuedPrompts()).toHaveLength(0)
    expect(app.messages).toHaveLength(0)
  })

  it('keeps executed messages out of the queue even when a stale snapshot arrives', () => {
    const app = conversation()
    const snapshot = [{ id: 'q', rpcId: 'r', preview: 'x' }]
    app.sessions[0].queued = snapshot
    app.applySessionEventDirect({ type: 'user/message', time: 1, data: {
      id: 'message', source: { kind: 'user', rpcId: 'r' }, content: [{ type: 'text', text: 'x' }],
    } })
    expect(app.sessions[0].queued).toHaveLength(0)
    app.sessions[0].queued = snapshot
    app.reconcileQueuedWithInbox()
    expect(app.queuedPrompts()).toHaveLength(0)
    expect(app.messages).toMatchObject([{ id: 'message', text: 'x', queued: false }])
  })

  function ownedConversation() {
    const app = conversation()
    app.phase = 'chat'
    app.config = { baseUrl: 'https://host.test', email: 'alice' }
    app.connectedDeviceId = 'device'
    app.connectedHostIdentity = 'key'
    app.store = { saveDrafts: vi.fn(), saveDraftQuotes: vi.fn() }
    app.harness = { sessionPrompt: vi.fn(), commandsExecute: vi.fn(), close: vi.fn(async () => {}) }
    return app
  }

  function receiveImages(app: any, ids: string[], rpcId = 'r') {
    app.applySessionEventDirect({ type: 'user/message', time: 1, data: {
      id: 'message', source: { kind: 'user', rpcId },
      content: ids.map(attachmentId => ({ type: 'image', attachment: { attachmentId, mediaType: 'image/png' } })),
    } })
  }

  it('keeps local previews separate from Host bytes for repeated attachment IDs', async () => {
    const app = ownedConversation()
    app.scheduleImageHydration = vi.fn()
    app.harness.sessionAttachment = vi.fn(async (_session: string, id: string) => 'host-' + id)
    await app.sendPrompt('', ['a', 'a', 'b'].map(base64 => ({ base64 })))
    receiveImages(app, ['a', 'a', 'b'], app.messages[0].requestRpcId)
    expect(app.imageFor('b')).toBe('')
    await app.hydrateHistoryImages()
    expect(app.imageFor('b')).toBe('host-b')
    expect(app.harness.sessionAttachment).toHaveBeenCalledTimes(2)
    expect(app.messages[0].images).toEqual(['a', 'a', 'b'])
    expect(app.messages[0].imageAttachmentIds.map((id: string) => app.imageFor(id)))
      .toEqual(['host-a', 'host-a', 'host-b'])
  })

  it('isolates successful and in-flight attachment reads across sessions and connection replacements', async () => {
    await runScenarios(['session', 'account', 'host', 'reconnect'].map(kind => ({
      name: kind,
      run: async () => {
        const app = ownedConversation()
        app.scheduleImageHydration = vi.fn()
        let finish!: (body: string) => void
        const late = new Promise<string>(resolve => { finish = resolve })
        const read = vi.fn().mockResolvedValueOnce('old').mockReturnValueOnce(late)
        app.harness.sessionAttachment = read
        receiveImages(app, ['saved'])
        await app.hydrateHistoryImages()
        expect(app.imageFor('saved')).toBe('old')
        app.messages = []
        receiveImages(app, ['waiting'])
        const pending = app.hydrateHistoryImages()
        if (kind === 'reconnect') {
          app.teardownConnection(false)
          app.connectedDeviceId = 'device'
          app.connectedHostIdentity = 'key'
          app.currentSessionId = 's'
          app.harness = {}
        } else if (kind === 'session') app.currentSessionId = 'next'
        else if (kind === 'account') app.config.email = 'other'
        else app.connectedHostIdentity = 'another-key'
        expect(app.imageFor('saved')).toBe('')
        app.messages = []
        receiveImages(app, ['waiting', 'new'])
        finish('late')
        await pending
        expect(read).toHaveBeenCalledTimes(2)
        expect(app.imageFor('waiting')).toBe('')
        expect(app.messages[0].images).toEqual([])
        app.harness.sessionAttachment = vi.fn().mockResolvedValue('fresh')
        await app.hydrateHistoryImages()
        expect(app.imageFor('waiting')).toBe('fresh')
        expect(app.imageFor('new')).toBe('fresh')
      },
    })))
  })

  it('recovers each rejected message with its own RPC, mode and attachments in either response order', async () => {
    await runScenarios([false, true].map(reversed => ({
      name: reversed ? 'second rejects first' : 'first rejects first',
      run: async () => {
        const app = ownedConversation()
        const send = app.harness.sessionPrompt
        let first!: () => void
        let second!: () => void
        send.mockReturnValueOnce(new Promise<void>((_, reject) => { first = () => reject(new Error('rejected')) }))
          .mockReturnValueOnce(new Promise<void>((_, reject) => { second = () => reject(new Error('timeout')) }))
          .mockResolvedValue(undefined)
        const a = app.sendPrompt('first')
        app.steerMode = !app.steerMode
        const b = app.sendPrompt('second', [{ base64: 'preview', name: 'a.png', mediaType: 'image/png' }])
        if (reversed) { second(); await b; first(); await a } else { first(); await a; second(); await b }
        app.clearError()
        expect(app.messages).toHaveLength(0)
        expect(send).toHaveBeenCalledTimes(2)
        expect(app.failedPrompts()).toHaveLength(2)
        const image = app.failedPrompts().find((row: any) => row.imageCount === 1)
        expect(image.text).toBe('second')
        app.retryFailedPrompt(image.key)
        app.retryFailedPrompt(image.key)
        await Promise.resolve()
        expect(send).toHaveBeenCalledTimes(3)
        expect(send.mock.calls[2]).toEqual(send.mock.calls[1])
        expect(app.failedPrompts()).toMatchObject([{ text: 'first' }])
        app.retryLastError()
        expect(send.mock.calls[3]).toEqual(send.mock.calls[0])
        expect(app.failedPrompts()).toHaveLength(0)
      },
    })))
  })

  it('retires only the matching failed request on confirmation, Host adoption or explicit discard', async () => {
    await runScenarios(['message', 'queue', 'history', 'discard'].map(source => ({
      name: source,
      run: async () => {
        const app = ownedConversation()
        const send = app.harness.sessionPrompt.mockRejectedValue(new Error('timeout'))
        await app.sendPrompt('one')
        await app.sendPrompt('two')
        const [one, two] = app.failedPrompts()
        const rpcId = send.mock.calls[0][2]
        if (source === 'message') receiveImages(app, ['a'], rpcId)
        if (source === 'queue') {
          app.sessions[0].queued = [{ id: 'q', rpcId, preview: 'one' }]
          app.reconcileQueuedWithInbox()
          app.sessions[0].queued = []
        }
        if (source === 'history') app.rememberHistory('s', [{ kind: 'user', id: 'remote', requestRpcId: rpcId }])
        if (source === 'discard') app.discardFailedPrompt(one.key)
        app.retryFailedPrompt(one.key)
        expect(send).toHaveBeenCalledTimes(2)
        expect(app.failedPrompts()).toEqual([two])
        app.retryFailedPrompt(two.key)
        await Promise.resolve()
        app.discardFailedPrompt(two.key)
        app.retryFailedPrompt(two.key)
        expect(send).toHaveBeenCalledTimes(3)
        expect(app.failedPrompts()).toMatchObject([{ text: 'two' }])
      },
    })))
  })

  it('keeps failed prompts private to the originating account, Host, connection and chat', async () => {
    await runScenarios(['baseUrl', 'email', 'connectedDeviceId', 'connectedHostIdentity', 'currentSessionId', 'harness'].map(field => ({
      name: field,
      run: async () => {
        const app = ownedConversation()
        const send = app.harness.sessionPrompt.mockRejectedValue(new Error('rejected'))
        await app.sendPrompt('private')
        const row = app.failedPrompts()[0]
        const target = field === 'baseUrl' || field === 'email' ? app.config : app
        const before = target[field]
        target[field] = field === 'harness' ? { sessionPrompt: send } : 'different'
        expect(app.failedPrompts()).toHaveLength(0)
        app.retryFailedPrompt(row.key)
        app.discardFailedPrompt(row.key)
        expect(send).toHaveBeenCalledOnce()
        target[field] = before
        expect(app.failedPrompts()).toEqual([row])
      },
    })))
  })

  it('does not resurrect a confirmed or disconnected send after a late failure', async () => {
    await runScenarios(['message', 'queue', 'disconnect', 'switch'].map(source => ({
      name: source,
      run: async () => {
        const app = ownedConversation()
        let fail!: () => void
        const send = app.harness.sessionPrompt.mockReturnValueOnce(new Promise<void>((_, reject) => {
          fail = () => reject(new Error('timeout'))
        }))
        const pending = app.sendPrompt('first')
        const rpcId = send.mock.calls[0][2]
        if (source === 'message') receiveImages(app, ['a'], rpcId)
        if (source === 'queue') {
          app.sessions[0].queued = [{ id: 'q', rpcId, preview: 'first' }]
          app.reconcileQueuedWithInbox()
          app.sessions[0].queued = []
          app.reconcileQueuedWithInbox()
        }
        if (source === 'disconnect') app.teardownConnection()
        app.currentSessionId = 'other'
        app.messages = []
        fail()
        await pending
        expect(app.failedPrompts()).toHaveLength(0)
        app.currentSessionId = 's'
        expect(app.failedPrompts()).toHaveLength(source === 'switch' ? 1 : 0)
        expect(send).toHaveBeenCalledOnce()
      },
    })))
  })

  it('keeps the newer failed prompt retry when an older prompt succeeds late', async () => {
    const app = ownedConversation()
    let finish!: () => void
    app.harness.sessionPrompt.mockReturnValueOnce(new Promise<void>(resolve => { finish = resolve }))
      .mockRejectedValueOnce(new Error('rejected'))
    const first = app.sendPrompt('first')
    await app.sendPrompt('second', [{ base64: 'preview' }])
    expect(app.canRetry()).toBe(true)
    finish()
    await first
    expect(app.canRetry()).toBe(true)
    expect(app.harness.sessionPrompt).toHaveBeenCalledTimes(2)
    app.retryLastError()
    expect(app.harness.sessionPrompt.mock.calls[2]).toEqual(app.harness.sessionPrompt.mock.calls[1])
  })

  it('isolates pending pickers and flushes drafts to the previous owner across a target change', async () => {
    await runScenarios(['baseUrl', 'email', 'connectedDeviceId', 'connectedHostIdentity', 'currentSessionId'].map(field => ({
      name: field,
      run: () => {
        const app = ownedConversation()
        const before = app.currentComposer()
        expect(app.isCurrentComposer(before)).toBe(true)
        const owner = field === 'baseUrl' || field === 'email' ? app.config : app
        const original = owner[field]
        owner[field] = 'other'
        expect(app.isCurrentComposer(before)).toBe(false)
        app.saveComposerDraft(before, 'draft', ['quote'])
        expect(app.hasDraft(app.currentSessionId)).toBe(false)
        app.saveDraft(app.currentSessionId, 'new', ['other'])
        owner[field] = original
        expect(app.isCurrentComposer(before)).toBe(false)
        expect(app.draftOf('s')).toBe('draft')
        expect(app.draftQuotesOf('s')).toEqual(['quote'])
        expect(app.isCurrentComposer(app.currentComposer())).toBe(true)
      },
    })))
  })

  it('resumes only on the original authenticated Host after teardown', async () => {
    await runScenarios(['same', 'other'].map(kind => ({
      name: kind,
      run: () => {
        const app = ownedConversation()
        app.lastDeviceId = app.connectedDeviceId
        app.scheduleReconnect = vi.fn()
        app.handleDisconnect()
        expect(app.currentSessionId).toBe('')
        app.connectedDeviceId = 'device'
        app.connectedHostIdentity = kind === 'same' ? 'key' : 'another-key'
        expect(app.takePendingResume()).toBe(kind === 'same' ? 's' : '')
        expect(app.takePendingResume()).toBe('')
      },
    })))
  })

  const botState = (readOnly = '', id = 'bot') => ({
    status: 200, json: { ok: true, value: { bots: [{ id, sessionId: 's' }], rooms: [], readOnly } },
  })

  it('keeps Bot sessions off the ordinary route and requires a confirmed catalog after reconnect', async () => {
    await runScenarios(['writable', 'read-only', 'rotated', 'host-changed'].map(kind => ({
      name: kind,
      run: async () => {
        const app = ownedConversation()
        app.botRoute = vi.fn().mockResolvedValue(botState('readonly'))
        const ordinary = app.currentComposer()
        app.saveDraft('s', 'ordinary', ['not for Bot'])
        app.openBotSession({ ...(await app.loadBotCatalog()).rows[0] })
        const row = app.currentBot()
        expect(app.isCurrentComposer(ordinary)).toBe(false)
        expect(app.hasDraft('s')).toBe(false)
        await app.openSession('s')
        expect(app.canSendBotMessage(row)).toBe(false)
        await app.sendBotMessage(row, 'denied')
        await app.sendPrompt('image', [{ base64: 'pending' }])
        await app.sendPrompt('/compact')
        expect(app.harness.sessionPrompt).not.toHaveBeenCalled()
        expect(app.harness.commandsExecute).not.toHaveBeenCalled()
        expect(app.botRoute).toHaveBeenCalledTimes(1)
        const previous = app.currentComposer()
        app.saveDraft('s', 'draft', ['quote'])
        const harness = app.harness
        app.teardownConnection(false)
        app.harness = harness
        app.connectedDeviceId = 'device'
        app.connectedHostIdentity = kind === 'host-changed' ? 'new-key' : 'key'
        app.currentSessionId = 's'
        app.phase = 'chat'
        expect(app.isCurrentComposer(previous)).toBe(false)
        expect(app.canSendBotMessage(row)).toBe(false)
        if (kind === 'host-changed') {
          expect(app.currentBot()).toBeUndefined()
          expect(app.hasDraft('s')).toBe(false)
          await app.sendPrompt('ordinary')
          expect(harness.sessionPrompt).toHaveBeenCalledOnce()
          return
        }
        expect(app.currentBot()).toBe(row)
        expect(app.draftQuotesOf('s')).toEqual(['quote'])
        await app.sendPrompt('before catalog refresh')
        app.botRoute.mockResolvedValue(botState(kind === 'read-only' ? 'readonly' : '', kind === 'rotated' ? 'other' : 'bot'))
        await app.loadBotCatalog()
        expect(app.canSendBotMessage(row)).toBe(kind === 'writable')
        await app.sendPrompt('ordinary')
        await app.sendBotMessage(row, 'message')
        expect(harness.sessionPrompt).not.toHaveBeenCalled()
        expect(app.botRoute).toHaveBeenCalledTimes(kind === 'writable' ? 3 : 2)
      },
    })))
  })

  it('retains the Bot draft and quotes until acknowledged and never clears newer edits', async () => {
    await runScenarios(['stale', 'transport', 'edited', 'accepted', 'switched'].map(kind => ({
      name: kind,
      run: async () => {
        const app = ownedConversation()
        let finish!: (value: unknown) => void
        const reply = new Promise(resolve => { finish = resolve })
        app.botRoute = vi.fn().mockResolvedValueOnce(botState()).mockReturnValueOnce(reply)
        app.openBotSession((await app.loadBotCatalog()).rows[0])
        const row = app.currentBot()
        const pending = app.sendBotMessage(row, 'draft', ['quote'])
        expect(app.botSending()).toBe(true)
        expect(app.draftOf('s')).toBe('draft')
        expect(app.draftQuotesOf('s')).toEqual(['quote'])
        expect(await app.sendBotMessage(row, 'draft', ['quote'])).toBe(false)
        expect(app.botRoute).toHaveBeenCalledTimes(2)
        expect(app.botRoute).toHaveBeenLastCalledWith('send', { sessionId: 'bot', text: '> quote\n\ndraft' })
        if (kind === 'edited') app.saveDraft('s', 'next', ['new'])
        if (kind === 'switched') {
          app.currentSessionId = 'next'
          app.saveDraft('next', 'other', ['other quote'])
          expect(app.botSending()).toBe(false)
        }
        if (kind === 'stale') finish({ status: 409, json: { ok: false, error: { code: 'bot/stale' } } })
        else if (kind === 'transport') finish(Promise.reject(new Error('disconnected')))
        else finish({ status: 200, json: { ok: true } })
        expect(await pending).toBe(kind === 'accepted')
        expect(app.botSending()).toBe(false)
        if (kind === 'switched') {
          expect(app.draftOf('next')).toBe('other')
          expect(app.draftQuotesOf('next')).toEqual(['other quote'])
        }
        expect(app.draftOf('s')).toBe(kind === 'accepted' ? '' : kind === 'edited' ? 'next' : 'draft')
        expect(app.draftQuotesOf('s')).toEqual(kind === 'accepted' ? [] : kind === 'edited' ? ['new'] : ['quote'])
      },
    })))
  })

  it('lets only the Host event insert the Bot user message', async () => {
    const app = ownedConversation()
    app.botRoute = vi.fn().mockResolvedValueOnce(botState()).mockResolvedValue({ status: 200, json: { ok: true } })
    app.openBotSession((await app.loadBotCatalog()).rows[0])
    await app.sendBotMessage(app.currentBot(), 'hello')
    expect(app.botRoute).toHaveBeenLastCalledWith('send', { sessionId: 'bot', text: 'hello' })
    expect(app.messages).toHaveLength(0)
    app.applySessionEventDirect({ type: 'user/message', time: 1, data: {
      id: 'message', source: { kind: 'user' }, content: [{ type: 'text', text: 'hello' }],
    } })
    expect(app.messages).toMatchObject([{ id: 'message', text: 'hello' }])
  })
})
