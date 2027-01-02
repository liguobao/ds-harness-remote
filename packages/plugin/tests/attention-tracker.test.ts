import { generateKeyPairSync } from 'node:crypto'
import {
  ATTENTION_INBOX_CAPABILITY,
  ATTENTION_SIGNAL_CAPABILITY,
  ATTENTION_TOKEN_PATTERN,
  MAX_ATTENTION_ITEMS,
  MAX_ATTENTION_SUMMARY_CHARS,
  MAX_ATTENTION_TITLE_CHARS,
  attentionDigestSchema,
  createControlFrame,
  createRpcRequest,
  type AttentionDigest,
  type AttentionFollowEvent,
  type RemoteMessage,
  type RpcResponsePayload,
} from '@ds-harness-remote/protocol'
import { createRemoteAttentionClient } from '@ds-harness-remote/client-core'
import { describe, expect, it, vi } from 'vitest'
import {
  bindHarnessTaskEvents,
  HostAttentionTracker,
  NORMAL_TURN_COMPLETED_MIN_MS,
} from '../src/attention-tracker.js'
import { resolveConfig } from '../src/config.js'
import { ConnectionController } from '../src/connection-controller.js'
import type { HostIdentity, IdentityStore } from '../src/identity-store.js'
import type { SafeLogger } from '../src/logging.js'
import { HarnessRemoteBridge } from '../src/harness-remote-bridge.js'
import { PluginRouteBridge } from '../src/plugin-route-bridge.js'
import { RpcRouter } from '../src/rpc-router.js'
import { HostServerConnection } from '../src/server-connection.js'
import type { HostServerApi } from '../src/server-api.js'
import { HostPluginRuntime } from '../src/service.js'
import type { LocalTypertGateway } from '../src/typert-gateway-contract.js'
import type { AuthenticatedPeerChannel } from '../src/types.js'

function silentLogger(): SafeLogger {
  return {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  } as unknown as SafeLogger
}

function createManualEventStream() {
  const queue: unknown[] = []
  let waiting: ((result: IteratorResult<unknown>) => void) | undefined
  let ended = false
  let returned = false
  const stream: AsyncIterable<unknown> = {
    [Symbol.asyncIterator](): AsyncIterator<unknown> {
      return {
        next() {
          if (queue.length > 0) return Promise.resolve({ done: false, value: queue.shift() })
          if (ended) return Promise.resolve({ done: true, value: undefined })
          return new Promise(resolve => { waiting = resolve })
        },
        return() {
          returned = true
          ended = true
          waiting?.({ done: true, value: undefined })
          waiting = undefined
          return Promise.resolve({ done: true, value: undefined })
        },
      }
    },
  }
  return {
    stream,
    push(frame: unknown) {
      if (ended) return
      if (waiting !== undefined) {
        const resolve = waiting
        waiting = undefined
        resolve({ done: false, value: frame })
      } else {
        queue.push(frame)
      }
    },
    end() {
      ended = true
      waiting?.({ done: true, value: undefined })
      waiting = undefined
    },
    wasReturned: () => returned,
  }
}

describe('HostAttentionTracker', () => {
  function createRealisticGateway(options: {
    controlStream?: AsyncIterable<unknown>
    eventsStream?: AsyncIterable<unknown> | (() => AsyncIterable<unknown>)
    onControlOpen?: (signal: AbortSignal) => void
    onDispose?: (interactions: 'answer' | 'none') => void
    onDispatch?: (endpoint: string, payload: unknown, interactions: 'answer' | 'none') => { ok: true; value: unknown } | { ok: false; error: { code: string; message: string; details: Record<string, unknown> } }
  } = {}) {
    const openedEndpoints: Array<{ endpoint: string; interactions: 'answer' | 'none' }> = []
    const createdPeers: Array<{ interactions: 'answer' | 'none'; gateway: LocalTypertGateway }> = []
    const rootDispatch = vi.fn()
    const rootOpen = vi.fn()

    const makePeerGateway = (interactions: 'answer' | 'none'): LocalTypertGateway => {
      const peerGateway: LocalTypertGateway = {
        supportsCarrier: true,
        invoke: vi.fn(),
        dispatch: vi.fn(async (endpoint, payload) => {
          if (options.onDispatch !== undefined) return options.onDispatch(endpoint, payload, interactions)
          if (endpoint === '$events/result') {
            // Mirrors real Gateway: accepts result without sending `cancel` back to the answering client.
            return { ok: true as const, value: undefined }
          }
          return { ok: true as const, value: undefined }
        }),
        open: vi.fn(async (endpoint, _payload, signal) => {
          openedEndpoints.push({ endpoint, interactions })
          // Mirrors @deepseek-ai/dsh-api-gateway requireInteractions(peer, endpoint)
          if (endpoint === '$events' && interactions !== 'answer') {
            throw Object.assign(
              new Error('forwarded Remote events require interactions=answer'),
              { code: 'gateway/interactions-forbidden' },
            )
          }
          if (endpoint === 'session/control') {
            options.onControlOpen?.(signal)
            if (options.controlStream === undefined) {
              throw Object.assign(new Error('not found'), { code: 'gateway/not-found' })
            }
            return options.controlStream
          }
          if (endpoint === '$events') {
            const stream = typeof options.eventsStream === 'function' ? options.eventsStream() : options.eventsStream
            if (stream === undefined) {
              throw Object.assign(new Error('service unavailable'), { code: 'gateway/service-unavailable' })
            }
            return stream
          }
          throw Object.assign(new Error(`unexpected endpoint ${endpoint}`), { code: 'gateway/not-found' })
        }),
        failure: error => ({
          code: error instanceof Error && 'code' in error ? String((error as { code: unknown }).code) : 'internal',
          message: error instanceof Error ? error.message : 'fail',
          details: {},
        }),
        dispose: vi.fn(async () => {
          options.onDispose?.(interactions)
        }),
      }
      createdPeers.push({ interactions, gateway: peerGateway })
      return peerGateway
    }

    const rootGateway: LocalTypertGateway = {
      supportsCarrier: true,
      invoke: vi.fn(),
      dispatch: rootDispatch,
      open: rootOpen,
      failure: error => ({
        code: error instanceof Error && 'code' in error ? String((error as { code: unknown }).code) : 'internal',
        message: error instanceof Error ? error.message : 'fail',
        details: {},
      }),
      createPeer: vi.fn((peerOptions?: { interactions?: 'answer' | 'none' }) => (
        makePeerGateway(peerOptions?.interactions ?? 'answer')
      )),
    }

    return { rootGateway, openedEndpoints, createdPeers, rootDispatch, rootOpen }
  }

  it('tracks local Session controller events without a remote client and publishes the same outcomes to followers', async () => {
    const tracker = new HostAttentionTracker()
    const listeners = new Map<string, (...args: unknown[]) => void>()
    const stop = bindHarnessTaskEvents({
      on(name, listener) {
        listeners.set(name, listener)
        return () => listeners.delete(name)
      },
    }, () => tracker)
    const status = (running: boolean) => listeners.get('api-session/status')!('local', running)
    const updates: AttentionFollowEvent[] = []
    try {
      status(false)
      expect(tracker.list().items).toEqual([])
      status(true)
      status(false)
      expect(tracker.list().items).toMatchObject([{ sessionId: 'local', status: 'completed_unread' }])
      tracker.follow('desktop', async event => { updates.push(event) })
      status(true)
      tracker.onHarnessEventStreamOpened()
      tracker.onHarnessEventStreamClosed()
      listeners.get('api-session/error')!('local', 'sensitive error')
      status(false)
      expect(tracker.list().items).toMatchObject([{ sessionId: 'local', status: 'failed_unread' }])
      expect(tracker.list().items[0]?.summary).toBeUndefined()
      await vi.waitFor(() => expect(updates.map(event => event.type === 'upsert' ? event.item.status : event.type))
        .toEqual(['snapshot', 'running', 'failed_unread']))
      listeners.get('api-session/removed')!('local')
      expect(tracker.list().items).toEqual([])
    } finally {
      stop()
      await tracker.close()
    }
    expect(listeners.size).toBe(0)
  })

  it('opens passive session/control (never $events) on interactions:"none", tracks title + userQuestions, and cleans up abort -> iterator.return -> peer.dispose', async () => {
    const lifecycle: string[] = []
    const manual = createManualEventStream()
    let observedSignal: AbortSignal | undefined

    const wrappedControlStream: AsyncIterable<unknown> = {
      [Symbol.asyncIterator]() {
        const inner = manual.stream[Symbol.asyncIterator]()
        return {
          next: () => inner.next(),
          return: async () => {
            lifecycle.push('iterator.return')
            return inner.return!()
          },
        }
      },
    }

    const realistic = createRealisticGateway({
      controlStream: wrappedControlStream,
      onControlOpen: signal => {
        observedSignal = signal
        signal.addEventListener('abort', () => { lifecycle.push('abort') }, { once: true })
      },
      onDispose: interactions => {
        if (interactions === 'none') lifecycle.push('peer.dispose')
      },
    })

    const digests: AttentionDigest[] = []
    const tracker = new HostAttentionTracker({
      localGateway: realistic.rootGateway,
      onDigest: digest => { digests.push(digest) },
      logger: silentLogger(),
      debounceMs: 50,
    })

    tracker.start('0.2.2')
    await vi.waitFor(() => { expect(realistic.openedEndpoints).toHaveLength(1) })
    expect(realistic.openedEndpoints).toEqual([{ endpoint: 'session/control', interactions: 'none' }])
    // Never reuse rootGateway/fallbackPeer and never scan session/list!
    expect(realistic.rootOpen).not.toHaveBeenCalled()
    expect(realistic.rootDispatch).not.toHaveBeenCalled()
    expect(realistic.createdPeers[0]!.gateway.dispatch).not.toHaveBeenCalled()

    // Baseline populates title metadata and an active durable userQuestion
    manual.push({
      type: 'baseline',
      value: {
        projections: {
          'sess-1': {
            asOfSeq: 10,
            values: {
              title: 'Release Pipeline',
              userQuestions: {
                active: [{
                  callId: 'call-1',
                  state: 'open',
                  questions: [{ question: 'Deploy to staging?' }],
                }],
                settled: [],
              },
            },
          },
        },
      },
    })
    await vi.waitFor(() => {
      expect(tracker.list().items).toHaveLength(1)
    })
    expect(tracker.list().items[0]).toMatchObject({
      backend: 'harness',
      mode: 'agent',
      sessionId: 'sess-1',
      sessionTitle: 'Release Pipeline',
      status: 'waiting_question',
      summary: 'Deploy to staging?',
    })
    const qDigest = digests.find(d => d.urgentKind === 'question_needed')!
    expect(qDigest).toBeDefined()
    expect(attentionDigestSchema.parse(qDigest)).toEqual(qDigest)
    expect(qDigest.urgency).toBe('critical')
    expect(qDigest.pendingQuestions).toBe(1)
    expect(qDigest.attentionToken).toMatch(ATTENTION_TOKEN_PATTERN)
    expect(JSON.stringify(qDigest)).not.toContain('sess-1')
    expect(JSON.stringify(qDigest)).not.toContain('Release Pipeline')

    // Projection `changes[]` format updates title + resolves settled question -> emits clear
    manual.push({
      type: 'projection',
      sessionId: 'sess-1',
      seq: 11,
      changes: [
        { key: 'title', val: 'Release Pipeline v2' },
        {
          key: 'userQuestions',
          val: {
            active: [],
            settled: [{ callId: 'call-1' }],
          },
        },
      ],
    })
    await vi.waitFor(() => {
      expect(tracker.list().items).toHaveLength(0)
    })
    const clearDigest = digests.find(d => d.urgentKind === 'clear')!
    expect(clearDigest).toMatchObject({
      pendingQuestions: 0,
      pendingApprovals: 0,
      urgency: 'silent',
    })

    // Projection `{ key, value }` single-field format also adds and clears a question
    manual.push({
      type: 'projection',
      sessionId: 'sess-1',
      seq: 12,
      key: 'userQuestions',
      value: {
        active: [{
          callId: 'call-2',
          state: 'continued',
          questions: [{ header: 'Approve rollout window?' }],
        }],
        settled: [],
      },
    })
    await vi.waitFor(() => {
      expect(tracker.list().items).toHaveLength(1)
    })
    expect(tracker.list().items[0]).toMatchObject({
      sessionId: 'sess-1',
      sessionTitle: 'Release Pipeline v2',
      status: 'waiting_question',
      summary: 'Approve rollout window?',
    })

    manual.push({
      type: 'projection',
      sessionId: 'sess-1',
      seq: 13,
      key: 'userQuestions',
      value: null,
    })
    await vi.waitFor(() => {
      expect(tracker.list().items).toHaveLength(0)
    })

    await tracker.close()
    expect(observedSignal?.aborted).toBe(true)
    expect(manual.wasReturned()).toBe(true)
    expect(realistic.createdPeers[0]!.gateway.dispose).toHaveBeenCalledTimes(1)
    expect(lifecycle.indexOf('abort')).toBeLessThan(lifecycle.indexOf('peer.dispose'))
    expect(lifecycle.indexOf('iterator.return')).toBeLessThan(lifecycle.indexOf('peer.dispose'))
  })

  it('refreshes a running subagent item when its title arrives late, and learns roster/descriptor names', async () => {
    const manual = createManualEventStream()
    const realistic = createRealisticGateway({ controlStream: manual.stream })
    const tracker = new HostAttentionTracker({
      localGateway: realistic.rootGateway,
      logger: silentLogger(),
      debounceMs: 5,
    })
    tracker.start('0.2.2')
    await vi.waitFor(() => { expect(realistic.openedEndpoints).toHaveLength(1) })

    // Child starts running before any title exists: host item falls back to the bare id.
    tracker.observeHarnessEventFrame({ type: 'emit', event: 'api-session/status', args: ['child-1', true] })
    expect(tracker.list().items.find(item => item.sessionId === 'child-1')?.sessionTitle).toBe('child-1')

    // The generated title arrives afterwards on the control stream.
    manual.push({ type: 'projection', sessionId: 'child-1', seq: 2, key: 'title', value: '审查登录模块' })
    await vi.waitFor(() => {
      expect(tracker.list().items.find(item => item.sessionId === 'child-1')?.sessionTitle).toBe('审查登录模块')
    })

    // A parent upsert carrying only subagentCatalog names the already-running child.
    tracker.observeHarnessEventFrame({ type: 'emit', event: 'api-session/status', args: ['child-2', true] })
    tracker.observeHarnessEventFrame({
      type: 'emit',
      event: 'api-session/added',
      args: [{
        sessionId: 'parent-1',
        running: false,
        projections: {
          values: {
            subagentCatalog: [{ id: 'child-2', mode: 'one-shot', name: 'login-audit', label: '审查登录模块' }],
          },
        },
      }],
    })
    await vi.waitFor(() => {
      expect(tracker.list().items.find(item => item.sessionId === 'child-2')?.sessionTitle).toBe('审查登录模块')
    })

    // A child spawned with only a subagent descriptor gets the descriptor label.
    tracker.observeHarnessEventFrame({
      type: 'emit',
      event: 'api-session/added',
      args: [{
        sessionId: 'child-3',
        running: true,
        projections: { values: { subagent: { mode: 'continuable', label: 'Side: New thread' } } },
      }],
    })
    expect(tracker.list().items.find(item => item.sessionId === 'child-3')?.sessionTitle).toBe('Side: New thread')

    // Baseline block carrying both a generated title and a descriptor: title wins.
    tracker.observeHarnessEventFrame({ type: 'emit', event: 'api-session/status', args: ['child-b1', true] })
    manual.push({
      type: 'baseline',
      value: {
        projections: {
          'child-b1': {
            asOfSeq: 3,
            values: { title: '生成标题', subagent: { mode: 'continuable', label: 'Side: New thread' } },
          },
        },
      },
    })
    await vi.waitFor(() => {
      expect(tracker.list().items.find(item => item.sessionId === 'child-b1')?.sessionTitle).toBe('生成标题')
    })

    // Parent roster entry in the same baseline must not overwrite the child's own title.
    tracker.observeHarnessEventFrame({ type: 'emit', event: 'api-session/status', args: ['child-b2', true] })
    manual.push({
      type: 'baseline',
      value: {
        projections: {
          'parent-b2': {
            asOfSeq: 3,
            values: { subagentCatalog: [{ id: 'child-b2', mode: 'one-shot', name: 'login-audit', label: '名单标签' }] },
          },
          'child-b2': { asOfSeq: 3, values: { title: '子级生成标题' } },
        },
      },
    })
    await vi.waitFor(() => {
      expect(tracker.list().items.find(item => item.sessionId === 'child-b2')?.sessionTitle).toBe('子级生成标题')
    })

    // changes[] list order must not flip own-title priority: title beats descriptor.
    tracker.observeHarnessEventFrame({ type: 'emit', event: 'api-session/status', args: ['child-c1', true] })
    manual.push({
      type: 'projection',
      sessionId: 'child-c1',
      seq: 4,
      changes: [
        { key: 'title', val: '生成标题' },
        { key: 'subagent', val: { mode: 'continuable', label: 'Side: New thread' } },
      ],
    })
    await vi.waitFor(() => {
      expect(tracker.list().items.find(item => item.sessionId === 'child-c1')?.sessionTitle).toBe('生成标题')
    })

    // agentTeam members on a parent upsert name the running child (description first).
    tracker.observeHarnessEventFrame({ type: 'emit', event: 'api-session/status', args: ['child-t1', true] })
    tracker.observeHarnessEventFrame({
      type: 'emit',
      event: 'api-session/added',
      args: [{
        sessionId: 'parent-t1',
        running: false,
        projections: {
          values: {
            agentTeam: { members: [{ id: 'child-t1', name: 'checker', description: '你是审查员。任务：审查登录' }] },
          },
        },
      }],
    })
    await vi.waitFor(() => {
      expect(tracker.list().items.find(item => item.sessionId === 'child-t1')?.sessionTitle).toBe('你是审查员。任务：审查登录')
    })

    // External catalog entries are never learned, even for a running item.
    tracker.observeHarnessEventFrame({ type: 'emit', event: 'api-session/status', args: ['child-ext', true] })
    tracker.observeHarnessEventFrame({
      type: 'emit',
      event: 'api-session/added',
      args: [{
        sessionId: 'parent-ext',
        running: false,
        projections: {
          values: {
            subagentCatalog: [{ id: 'child-ext', mode: 'external', label: '外部条目标签' }],
          },
        },
      }],
    })
    expect(tracker.list().items.find(item => item.sessionId === 'child-ext')?.sessionTitle).toBe('child-ext')

    await tracker.close()
  })

  it.each([
    'gateway/interactions-forbidden',
    'gateway/not-found',
    'gateway/invocation-unavailable',
  ])('exits immediately and disposes observer peer without retrying on terminal error %s', async terminalCode => {
    const logger = silentLogger()
    let openAttempts = 0
    const observerPeer: LocalTypertGateway = {
      supportsCarrier: true,
      invoke: vi.fn(),
      dispatch: vi.fn(),
      open: vi.fn(async () => {
        openAttempts += 1
        throw Object.assign(new Error(terminalCode), { code: terminalCode })
      }),
      failure: error => ({ code: (error as { code?: string }).code ?? 'internal', message: terminalCode, details: {} }),
      dispose: vi.fn(async () => undefined),
    }
    const rootGateway: LocalTypertGateway = {
      supportsCarrier: true,
      invoke: vi.fn(),
      dispatch: vi.fn(),
      open: vi.fn(),
      failure: () => ({ code: 'internal', message: 'fail', details: {} }),
      createPeer: () => observerPeer,
    }
    const tracker = new HostAttentionTracker({
      localGateway: rootGateway,
      logger,
      observerBackoffMs: [5, 5, 5],
    })
    tracker.start('0.2.2')
    await vi.waitFor(() => { expect(observerPeer.dispose).toHaveBeenCalledTimes(1) })
    await new Promise(resolve => setTimeout(resolve, 25))
    expect(openAttempts).toBe(1)
    expect(logger.warn).not.toHaveBeenCalled()
    expect(logger.error).not.toHaveBeenCalled()
    await tracker.close()
    // Must not double-dispose on close after terminal exit
    expect(observerPeer.dispose).toHaveBeenCalledTimes(1)
  })

  it('live-taps authenticated client $events frames through HarnessRemoteBridge into HostAttentionTracker', async () => {
    const eventsStream = createManualEventStream()
    const controlStream = createManualEventStream()
    let rejectNextResult = false
    const realistic = createRealisticGateway({
      controlStream: controlStream.stream,
      eventsStream: eventsStream.stream,
      onDispatch: endpoint => {
        if (endpoint === '$events/result' && rejectNextResult) {
          rejectNextResult = false
          return { ok: false, error: { code: 'gateway/interactions-forbidden', message: 'denied', details: {} } }
        }
        return { ok: true, value: undefined }
      },
    })

    let now = 1_000_000
    const digests: AttentionDigest[] = []
    const tracker = new HostAttentionTracker({
      localGateway: realistic.rootGateway,
      onDigest: digest => { digests.push(digest) },
      logger: silentLogger(),
      now: () => now,
      debounceMs: 50,
    })
    tracker.start('0.2.2')

    // Authenticated remote client receives its own legitimate `interactions: 'answer'` peer
    const clientPeer = realistic.rootGateway.createPeer!({ interactions: 'answer' })!
    const forwardedFrames: unknown[] = []
    const bridge = new HarnessRemoteBridge(
      clientPeer,
      async (event, data) => {
        if (event === 'harness.remote.frame') forwardedFrames.push(data)
      },
      silentLogger(),
      '0.2.2',
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      tracker.createHarnessBridgeObserver(),
    )

    try {
      await bridge.openStream({ streamId: 'ev-1', endpoint: '$events', payload: { args: {} } })
      expect(realistic.openedEndpoints).toContainEqual({ endpoint: '$events', interactions: 'answer' })

      eventsStream.push({ type: 'ready', clientId: 'cli-1', host: { home: '/home/dev' } })
      eventsStream.push({
        type: 'emit',
        event: 'api-session/added',
        args: [{ sessionId: 'sess-1', title: 'Build API', workspaceId: 'ws-1', workspaceLabel: 'repo' }],
      })
      eventsStream.push({ type: 'emit', event: 'api-session/status', args: ['sess-1', true] })
      await vi.waitFor(() => { expect(tracker.list().items).toHaveLength(1) })
      expect(tracker.list().items[0]).toMatchObject({
        backend: 'harness',
        mode: 'agent',
        sessionId: 'sess-1',
        sessionTitle: 'Build API',
        workspaceId: 'ws-1',
        workspaceLabel: 'repo',
        status: 'running',
      })

      // Approval waterfall emits immediate critical digest with opaque token
      eventsStream.push({
        type: 'waterfall',
        event: 'approval/request',
        eventId: 'ev-apr-1',
        agentId: 'sess-1',
        request: { toolName: 'bash', reason: 'Run tests' },
      })
      await vi.waitFor(() => {
        expect(digests.some(d => d.urgentKind === 'approval_needed')).toBe(true)
      })
      const approvalDigest = digests.find(d => d.urgentKind === 'approval_needed')!
      expect(approvalDigest).toMatchObject({ urgency: 'critical', pendingApprovals: 1 })
      expect(approvalDigest.attentionToken).toMatch(ATTENTION_TOKEN_PATTERN)

      // Question waterfall
      eventsStream.push({
        type: 'waterfall',
        event: 'user-questions/request',
        eventId: 'ev-q-1',
        agentId: 'sess-1',
        request: { questions: [{ question: 'Deploy to staging?' }] },
      })
      await vi.waitFor(() => {
        expect(digests.some(d => d.urgentKind === 'question_needed')).toBe(true)
      })
      expect(tracker.list().items.map(i => i.status)).toEqual(['waiting_question', 'waiting_approval', 'running'])

      // Realistic Gateway semantics: answering via `$events/result` does NOT push `cancel`
      // back to the answering client; the bridge must settle the item on `{ ok: true }`.
      const aprResult = await bridge.call({
        endpoint: '$events/result',
        payload: {
          args: {
            clientId: 'cli-1',
            eventId: 'ev-apr-1',
            outcome: { kind: 'result', value: { decision: 'allow_once' } },
          },
        },
      })
      expect(aprResult.ok).toBe(true)
      expect(tracker.list().items.map(i => i.status)).toEqual(['waiting_question', 'running'])

      // A failed `$events/result` must NOT clear the pending interaction.
      rejectNextResult = true
      const failedQ = await bridge.call({
        endpoint: '$events/result',
        payload: {
          args: {
            clientId: 'cli-1',
            eventId: 'ev-q-1',
            outcome: { kind: 'result', value: { answers: {} } },
          },
        },
      })
      expect(failedQ.ok).toBe(false)
      expect(tracker.list().items.map(i => i.status)).toEqual(['waiting_question', 'running'])

      // Settling the last blocking item via `$events/result` (without `cancel`) emits immediate `clear`.
      const qResult = await bridge.call({
        endpoint: '$events/result',
        payload: {
          args: {
            clientId: 'cli-1',
            eventId: 'ev-q-1',
            outcome: { kind: 'rejected', error: { message: 'dismissed' } },
          },
        },
      })
      expect(qResult.ok).toBe(true)
      expect(digests.some(d => d.urgentKind === 'clear')).toBe(true)
      expect(digests.find(d => d.urgentKind === 'clear')).toMatchObject({
        pendingApprovals: 0,
        pendingQuestions: 0,
        urgency: 'silent',
      })

      // Long turn (>= 15s) completion emits immediate normal turn_completed
      now += NORMAL_TURN_COMPLETED_MIN_MS + 1_000
      eventsStream.push({ type: 'emit', event: 'api-session/status', args: ['sess-1', false] })
      await vi.waitFor(() => {
        expect(digests.some(d => d.urgentKind === 'turn_completed' && d.urgency === 'normal')).toBe(true)
      })

      // Error event produces failed_unread and immediate turn_failed
      eventsStream.push({ type: 'emit', event: 'api-session/error', args: ['sess-2', 'Model quota exceeded'] })
      await vi.waitFor(() => {
        expect(digests.some(d => d.urgentKind === 'turn_failed' && d.urgency === 'normal')).toBe(true)
      })
      expect(forwardedFrames.length).toBeGreaterThanOrEqual(6)
    } finally {
      await bridge.closeAll()
      await tracker.close()
    }
  })

  it('purges transient $events approvals, non-projected questions, and running items only when the last forwarded stream closes', async () => {
    const controlStream = createManualEventStream()
    const streamA = createManualEventStream()
    const streamB = createManualEventStream()
    const streamC = createManualEventStream()
    const streamQueue = [streamA.stream, streamB.stream, streamC.stream]
    const realistic = createRealisticGateway({
      controlStream: controlStream.stream,
      eventsStream: () => streamQueue.shift()!,
    })

    const digests: AttentionDigest[] = []
    const tracker = new HostAttentionTracker({
      localGateway: realistic.rootGateway,
      onDigest: digest => { digests.push(digest) },
      logger: silentLogger(),
      debounceMs: 50,
    })
    tracker.start('0.2.2')

    const makeBridge = () => new HarnessRemoteBridge(
      realistic.rootGateway.createPeer!({ interactions: 'answer' })!,
      async () => undefined,
      silentLogger(),
      '0.2.2',
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      tracker.createHarnessBridgeObserver(),
    )

    const bridgeA = makeBridge()
    const bridgeB = makeBridge()
    const bridgeC = makeBridge()
    try {
      await vi.waitFor(() => { expect(realistic.openedEndpoints).toHaveLength(1) })
      // Durable projected userQuestion via passive session/control must survive $events disconnects.
      controlStream.push({
        type: 'projection',
        sessionId: 'sess-proj',
        seq: 1,
        key: 'userQuestions',
        value: {
          active: [{ callId: 'call-keep', state: 'open', questions: [{ question: 'Persist across disconnect?' }] }],
          settled: [],
        },
      })
      await vi.waitFor(() => {
        expect(tracker.list().items.some(i => i.id === 'harness:question:sess-proj:call-keep')).toBe(true)
      })

      await bridgeA.openStream({ streamId: 'ev-a', endpoint: '$events', payload: { args: {} } })
      await bridgeB.openStream({ streamId: 'ev-b', endpoint: '$events', payload: { args: {} } })

      streamA.push({ type: 'emit', event: 'api-session/status', args: ['sess-run', true] })
      streamA.push({ type: 'emit', event: 'api-session/error', args: ['sess-err', 'Tool failed'] })
      streamA.push({
        type: 'waterfall',
        event: 'approval/request',
        eventId: 'ev-apr-transient',
        agentId: 'sess-run',
        request: { toolName: 'bash', reason: 'Deploy' },
      })
      streamA.push({
        type: 'waterfall',
        event: 'user-questions/request',
        eventId: 'ev-q-transient',
        agentId: 'sess-run',
        request: { questions: [{ question: 'Transient prompt?' }] },
      })
      await vi.waitFor(() => {
        expect(tracker.list().items.map(i => i.id)).toEqual(expect.arrayContaining([
          'harness:question:sess-proj:call-keep',
          'harness:question:ev-q-transient',
          'harness:approval:ev-apr-transient',
          'harness:session:sess-run',
          'harness:session:sess-err',
        ]))
      })

      // Returning `outcome: { kind: 'next' }` on bridgeA while bridgeB still holds `$events` must NOT clear the approval.
      await bridgeA.call({
        endpoint: '$events/result',
        payload: { args: { clientId: 'cli-a', eventId: 'ev-apr-transient', outcome: { kind: 'next' } } },
      })
      expect(tracker.list().items.some(i => i.id === 'harness:approval:ev-apr-transient')).toBe(true)

      // Closing bridgeA while bridgeB remains open keeps transient items alive.
      await bridgeA.closeAll()
      expect(tracker.list().items.map(i => i.id)).toEqual(expect.arrayContaining([
        'harness:approval:ev-apr-transient',
        'harness:question:ev-q-transient',
        'harness:session:sess-run',
      ]))

      // Closing the last `$events` bridge purges transient approval/question/running items,
      // while preserving durable session/control userQuestions and unread completions.
      await bridgeB.closeAll()
      const remainingIds = tracker.list().items.map(i => i.id)
      expect(remainingIds).not.toContain('harness:approval:ev-apr-transient')
      expect(remainingIds).not.toContain('harness:question:ev-q-transient')
      expect(remainingIds).not.toContain('harness:session:sess-run')
      expect(remainingIds).toContain('harness:question:sess-proj:call-keep')
      expect(remainingIds).toContain('harness:session:sess-err')
      expect(tracker.list().digest).toMatchObject({
        pendingApprovals: 0,
        pendingQuestions: 1,
        runningSessions: 0,
        completedUnread: 1,
      })

      // Reconnecting a client re-delivers a still-pending waterfall with the same eventId cleanly.
      const beforeApprovalCount = digests.filter(d => d.urgentKind === 'approval_needed').length
      await bridgeC.openStream({ streamId: 'ev-c', endpoint: '$events', payload: { args: {} } })
      streamC.push({
        type: 'waterfall',
        event: 'approval/request',
        eventId: 'ev-apr-transient',
        agentId: 'sess-run',
        request: { toolName: 'bash', reason: 'Deploy' },
      })
      await vi.waitFor(() => {
        expect(tracker.list().items.some(i => i.id === 'harness:approval:ev-apr-transient')).toBe(true)
      })
      expect(digests.filter(d => d.urgentKind === 'approval_needed').length).toBe(beforeApprovalCount + 1)
    } finally {
      await bridgeA.closeAll()
      await bridgeB.closeAll()
      await bridgeC.closeAll()
      await tracker.close()
    }
  })

  it('deduplicates timed userQuestions observed on both session/control and live $events', async () => {
    const controlStream = createManualEventStream()
    const realistic = createRealisticGateway({ controlStream: controlStream.stream })
    const digests: AttentionDigest[] = []
    const tracker = new HostAttentionTracker({
      localGateway: realistic.rootGateway,
      onDigest: digest => { digests.push(digest) },
      logger: silentLogger(),
      debounceMs: 50,
    })
    tracker.start('0.2.2')
    try {
      await vi.waitFor(() => { expect(realistic.openedEndpoints).toHaveLength(1) })
      controlStream.push({
        type: 'projection',
        sessionId: 'sess-timed',
        seq: 1,
        key: 'userQuestions',
        value: {
          active: [{ callId: 'call-9', state: 'open', questions: [{ question: 'Continue?' }] }],
          settled: [],
        },
      })
      await vi.waitFor(() => { expect(tracker.list().items).toHaveLength(1) })

      // Matching $events waterfall for the same callId must NOT create a duplicate item or second critical push
      tracker.observeHarnessEventFrame({
        type: 'waterfall',
        event: 'user-questions/request',
        eventId: 'ev-timed-1',
        agentId: 'sess-timed',
        request: { wait: { timed: true, callId: 'call-9' }, questions: [{ question: 'Continue?' }] },
      })
      expect(tracker.list().items).toHaveLength(1)
      expect(digests.filter(d => d.urgency === 'critical')).toHaveLength(1)

      // Foreground $events cancel while question stays active (`continued`) in projection keeps the item alive
      tracker.observeHarnessEventFrame({ type: 'cancel', eventId: 'ev-timed-1' })
      expect(tracker.list().items).toHaveLength(1)

      // Settling via session/control clears it
      controlStream.push({
        type: 'projection',
        sessionId: 'sess-timed',
        seq: 2,
        key: 'userQuestions',
        value: { active: [], settled: [{ callId: 'call-9' }] },
      })
      await vi.waitFor(() => { expect(tracker.list().items).toHaveLength(0) })
    } finally {
      await tracker.close()
    }
  })

  it('never starts Harness observer when createPeer returns undefined/fallback or version < 0.2, and degrades silently on service-unavailable', async () => {
    const openRoot = vi.fn()
    const fallbackOnly: LocalTypertGateway = {
      supportsCarrier: true,
      invoke: vi.fn(),
      dispatch: vi.fn(),
      open: openRoot,
      failure: () => ({ code: 'internal', message: 'fail', details: {} }),
      createPeer: vi.fn(() => undefined),
    }
    const t1 = new HostAttentionTracker({ localGateway: fallbackOnly })
    t1.start('0.2.2')
    expect(openRoot).not.toHaveBeenCalled()
    await t1.close()

    const legacyGateway: LocalTypertGateway = {
      supportsCarrier: true,
      invoke: vi.fn(),
      dispatch: vi.fn(),
      open: openRoot,
      failure: () => ({ code: 'internal', message: 'fail', details: {} }),
      createPeer: vi.fn(),
    }
    const t2 = new HostAttentionTracker({ localGateway: legacyGateway })
    t2.start('0.1.7')
    expect(legacyGateway.createPeer).not.toHaveBeenCalled()
    await t2.close()

    // Bounded backoff on gateway/service-unavailable without warn spam
    const logger = silentLogger()
    let openAttempts = 0
    const unavailableObserver: LocalTypertGateway = {
      supportsCarrier: true,
      invoke: vi.fn(),
      dispatch: vi.fn(),
      open: vi.fn(async () => {
        openAttempts += 1
        throw Object.assign(new Error('unavailable'), { code: 'gateway/service-unavailable' })
      }),
      failure: error => ({ code: (error as { code?: string }).code ?? 'internal', message: 'unavailable', details: {} }),
      dispose: vi.fn(async () => undefined),
    }
    const gatewayWithUnavailable: LocalTypertGateway = {
      supportsCarrier: true,
      invoke: vi.fn(),
      dispatch: vi.fn(),
      open: vi.fn(),
      failure: () => ({ code: 'internal', message: 'fail', details: {} }),
      createPeer: () => unavailableObserver,
    }
    const t3 = new HostAttentionTracker({
      localGateway: gatewayWithUnavailable,
      logger,
      observerBackoffMs: [5, 5],
    })
    t3.start('0.2.2')
    await vi.waitFor(() => { expect(openAttempts).toBe(3) })
    expect(logger.warn).not.toHaveBeenCalled()
    expect(logger.error).not.toHaveBeenCalled()
    await t3.close()
    expect(unavailableObserver.dispose).toHaveBeenCalledTimes(1)
  })

  it('restores waiting Workers without reporting a completion or resurrecting them from late steps', async () => {
    const tracker = new HostAttentionTracker({ logger: silentLogger(), debounceMs: 50 })
    const observe = (value: unknown) => tracker.observeBotResponse('api/bot', { endpoint: 'state' },
      { status: 200, json: { ok: true, value } })
    const work = { bots: {}, rooms: {}, workers: {} }
    const snapshot = (status: string, askRouter = false) => ({
      bots: [{ id: 'b', sessionId: 's', workers: [{ id: 'w', status, report: { askRouter } }] }], rooms: [], work,
    })
    observe(snapshot('running'))
    observe(snapshot('needs_input'))
    observe(snapshot('needs_input'))
    expect(tracker.list().items.map(item => item.status)).toEqual(['waiting_question'])
    observe(snapshot('blocked', true))
    expect(tracker.list().items).toEqual([])
    // A waiting Worker must not swallow the next independent foreground completion.
    observe({ work: { ...work, bots: { b: { active: true } } } })
    observe(snapshot('blocked', true))
    expect(tracker.list().items.map(item => item.status)).toEqual(['completed_unread'])
    observe(snapshot('running'))
    observe(snapshot('stopped'))
    observe({ work: { ...work, workers: { w: { since: 1 } } } })
    expect(tracker.list().items).toEqual([])
    observe(snapshot('running'))
    observe(snapshot('needs_verification'))
    expect(tracker.list().items.map(item => item.status)).toEqual(['failed_unread'])
    await tracker.close()
  })

  it('aggregates Worker activity by Bot and room, ignoring stale failures and premature notices', async () => {
    const tracker = new HostAttentionTracker({ logger: silentLogger(), debounceMs: 50 })
    const observe = (value: unknown, endpoint = 'state') => tracker.observeBotResponse(
      'api/bot', { endpoint }, { status: 200, json: { ok: true, value } },
    )
    const snapshot = (status: string) => ({
      bots: [{ id: 'b', sessionId: 'bot', workers: [{ id: 'a', status }, { id: 'old', status: 'failed' }] }],
      rooms: [{ id: 'r', sessionId: 'room', workers: [{ id: 'c', status: 'running' }] }],
      work: { bots: {}, rooms: {}, workers: { c: { since: 1 } } },
    })
    observe(snapshot('queued'))
    observe({ notices: [{ kind: 'done', botId: 'b' }] }, 'notices')
    observe({ work: { bots: {}, rooms: {}, workers: { a: { since: 1 } } } })
    expect(tracker.list().items.map(i => i.status)).toEqual(['running', 'running'])
    observe(snapshot('failed'))
    observe(snapshot('failed'))
    expect(tracker.list().items).toEqual(expect.arrayContaining([
      expect.objectContaining({ sessionId: 'bot', status: 'failed_unread' }),
      expect.objectContaining({ sessionId: 'room', status: 'running' }),
    ]))
    await tracker.close()
  })

  it('observes DS-Bot PluginRouteBridge responses with zero idle polling', async () => {
    const tracker = new HostAttentionTracker({ logger: silentLogger(), debounceMs: 50 })
    const dispatch = vi.fn(async (_route: string, body: unknown) => {
      const endpoint = (body as { endpoint: string }).endpoint
      if (endpoint === 'state') {
        return {
          status: 200,
          json: {
            ok: true,
            value: {
              workspaceId: 'bot-ws',
              bots: [{ id: 'b1', sessionId: 'bot-sess-1', name: 'Ops Bot' }],
              rooms: [],
              work: {
                bots: { b1: { active: true } },
                rooms: {},
                approvals: [{ id: 'apr-1', botId: 'b1', tool: 'shell', reason: 'Restart worker' }],
              },
              questions: {
                'bot-sess-1': { id: 'q-1', question: 'Confirm rollout?' },
              },
            },
          },
        }
      }
      return { status: 200, json: { ok: true, value: { resolved: true } } }
    })

    const bridge = new PluginRouteBridge(dispatch, silentLogger(), (route, body, result) => {
      tracker.observeBotResponse(route, body, result)
    })

    // Zero polling until a real client call traverses PluginRouteBridge.
    expect(dispatch).not.toHaveBeenCalled()
    expect(tracker.list().items).toEqual([])

    await bridge.call({ route: 'api/bot', body: { endpoint: 'state', payload: null } })
    expect(tracker.list().items.map(item => [item.backend, item.mode, item.status])).toEqual([
      ['ds-bot', 'bot', 'waiting_question'],
      ['ds-bot', 'bot', 'waiting_approval'],
      ['ds-bot', 'bot', 'running'],
    ])

    await bridge.call({ route: 'api/bot', body: { endpoint: 'approval-answer', payload: { id: 'apr-1', choice: 'allow' } } })
    expect(tracker.list().items.some(item => item.status === 'waiting_approval')).toBe(false)

    await bridge.call({ route: 'api/bot', body: { endpoint: 'answer-question', payload: { sessionId: 'bot-sess-1', questionId: 'q-1', answer: 'yes' } } })
    expect(tracker.list().items.some(item => item.status === 'waiting_question')).toBe(false)

    await tracker.close()
  })

  it('observes DS-Bot HarnessRemoteBridge dsBot/call responses and clears PluginRouteBridge items across clients', async () => {
    const tracker = new HostAttentionTracker({ logger: silentLogger(), debounceMs: 50 })
    const botStateValue = {
      workspaceId: 'bot-ws',
      bots: [{ id: 'b1', sessionId: 'bot-sess-1', name: 'Ops Bot' }],
      rooms: [],
      work: {
        bots: { b1: { active: true } },
        rooms: {},
        approvals: [{ id: 'apr-1', botId: 'b1', tool: 'shell', reason: 'Restart worker' }],
      },
      questions: {
        'bot-sess-1': { id: 'q-1', question: 'Confirm rollout?' },
      },
    }

    const pluginRoute = new PluginRouteBridge(
      vi.fn(async () => ({ status: 200, json: { ok: true, value: botStateValue } })),
      silentLogger(),
      (route, body, result) => { tracker.observeBotResponse(route, body, result) },
    )
    const gateway: LocalTypertGateway = {
      invoke: async () => undefined,
      dispatch: vi.fn(async (_method: string, payload: unknown) => {
        const endpoint = (payload as { args?: { endpoint?: string } })?.args?.endpoint
        if (endpoint === 'state') {
          return { ok: true as const, value: { ok: true, value: botStateValue } }
        }
        return { ok: true as const, value: { ok: true, value: { resolved: true } } }
      }),
      open: async () => (async function* () { return })(),
      failure: () => ({ code: 'internal', message: 'Request failed.', details: {} }),
      supportsCarrier: true,
    }
    const harnessBridge = new HarnessRemoteBridge(
      gateway,
      vi.fn(async () => undefined),
      silentLogger(),
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      tracker.createHarnessBridgeObserver(),
    )

    // Client A observes pending approval/question via PluginRouteBridge
    await pluginRoute.call({ route: 'api/bot', body: { endpoint: 'state', payload: null } })
    expect(tracker.list().items.map(item => [item.backend, item.mode, item.status])).toEqual([
      ['ds-bot', 'bot', 'waiting_question'],
      ['ds-bot', 'bot', 'waiting_approval'],
      ['ds-bot', 'bot', 'running'],
    ])

    // Client B resolves both via HarnessRemoteBridge dsBot/call -> tracker clears them immediately
    await harnessBridge.call({
      endpoint: 'dsBot/call',
      payload: { args: { endpoint: 'approval-answer', payload: { id: 'apr-1', choice: 'allow' } } },
    })
    expect(tracker.list().items.some(item => item.status === 'waiting_approval')).toBe(false)

    await harnessBridge.call({
      endpoint: 'dsBot/call',
      payload: { args: { endpoint: 'answer-question', payload: { sessionId: 'bot-sess-1', questionId: 'q-1', answer: 'yes' } } },
    })
    expect(tracker.list().items.some(item => item.status === 'waiting_question')).toBe(false)

    // Pure dsBot/call state snapshot also populates tracker directly
    await harnessBridge.call({
      endpoint: 'dsBot/call',
      payload: { args: { endpoint: 'state', payload: null } },
    })
    expect(tracker.list().items.map(item => [item.backend, item.mode, item.status])).toEqual([
      ['ds-bot', 'bot', 'waiting_question'],
      ['ds-bot', 'bot', 'waiting_approval'],
      ['ds-bot', 'bot', 'running'],
    ])

    await harnessBridge.closeAll()
    await tracker.close()
  })

  it('suppresses harness session items for DS-Bot-owned sessions so one turn yields one attention item', async () => {
    const tracker = new HostAttentionTracker({ logger: silentLogger(), debounceMs: 50 })
    const botState = {
      workspaceId: 'bot-ws',
      bots: [{
        id: 'b1',
        sessionId: 'bot-sess-1',
        name: 'Ops Bot',
        tasks: [{ sessionId: 'task-sess-1' }],
      }],
      rooms: [{ id: 'room-1', sessionId: 'room-sess-1', name: 'War Room' }],
      work: { bots: { b1: { active: true } }, rooms: {} },
    }
    tracker.observeBotResponse('api/bot', { endpoint: 'state', payload: null }, {
      status: 200,
      json: { ok: true, value: botState },
    })
    expect(tracker.list().items.map(item => [item.backend, item.sessionId])).toContainEqual(['ds-bot', 'bot-sess-1'])

    // Harness-side events for the bot session and its task session are suppressed.
    tracker.observeHarnessEventFrame({
      type: 'emit',
      event: 'api-session/added',
      args: [{ sessionId: 'bot-sess-1', running: true }],
    })
    tracker.observeHarnessEventFrame({ type: 'emit', event: 'api-session/status', args: ['bot-sess-1', true] })
    tracker.observeHarnessEventFrame({
      type: 'emit',
      event: 'api-session/error',
      args: ['task-sess-1', 'boom'],
    })
    tracker.observeHarnessEventFrame({ type: 'emit', event: 'api-session/status', args: ['room-sess-1', true] })
    expect(tracker.list().items.filter(item => item.backend === 'harness')).toEqual([])

    // api-session/error must not leak harnessTurnFailed: after the bot mapping is
    // cleared, a plain completed transition must not resurface a stale failed item.
    tracker.observeBotResponse('api/bot', { endpoint: 'state', payload: null }, {
      status: 200,
      json: { ok: true, value: { workspaceId: 'bot-ws', bots: [], rooms: [] } },
    })
    tracker.observeHarnessEventFrame({ type: 'emit', event: 'api-session/status', args: ['task-sess-1', false] })
    expect(tracker.list().items.filter(item => item.backend === 'harness')).toEqual([])

    // With ownership gone, ordinary harness reporting resumes.
    tracker.observeHarnessEventFrame({
      type: 'emit',
      event: 'api-session/added',
      args: [{ sessionId: 'bot-sess-1', running: true }],
    })
    tracker.observeHarnessEventFrame({ type: 'emit', event: 'api-session/status', args: ['bot-sess-1', false] })
    const resumed = tracker.list().items.filter(item => item.backend === 'harness')
    expect(resumed.map(item => item.sessionId)).toEqual(['bot-sess-1'])

    await tracker.close()
  })

  it('prunes cold-start harness items once the DS-Bot channel claims the session', async () => {
    const tracker = new HostAttentionTracker({ logger: silentLogger(), debounceMs: 50 })
    const events: AttentionFollowEvent[] = []
    tracker.follow('conn-1', async event => { events.push(event) })

    // Harness completes a turn before any bot state is known: a harness item appears.
    tracker.observeHarnessEventFrame({
      type: 'emit',
      event: 'api-session/added',
      args: [{ sessionId: 'bot-sess-1', running: true }],
    })
    tracker.observeHarnessEventFrame({ type: 'emit', event: 'api-session/status', args: ['bot-sess-1', false] })
    expect(tracker.list().items.map(item => [item.backend, item.status])).toContainEqual(['harness', 'completed_unread'])

    // Bot state arrives: the running harness item is pruned outright…
    tracker.observeBotResponse('api/bot', { endpoint: 'state', payload: null }, {
      status: 200,
      json: {
        ok: true,
        value: { workspaceId: 'bot-ws', bots: [{ id: 'b1', sessionId: 'bot-sess-1', name: 'Ops Bot' }], rooms: [] },
      },
    })
    expect(tracker.list().items.filter(item => item.backend === 'harness').map(item => item.status))
      .toEqual(['completed_unread'])

    // …and once the ds-bot completion notice lands, the duplicate unread item goes
    // too — broadcasting a remove event to followers.
    tracker.observeBotResponse('api/bot', { endpoint: 'notices', payload: null }, {
      status: 200,
      json: {
        ok: true,
        value: [{ kind: 'done', botId: 'b1', sessionId: 'bot-sess-1', title: 'Ops Bot', summary: 'All done' }],
      },
    })
    expect(tracker.list().items.filter(item => item.backend === 'harness')).toEqual([])
    expect(tracker.list().items.filter(item => item.backend === 'ds-bot').map(item => item.status))
      .toEqual(['completed_unread'])
    await new Promise(resolve => { setTimeout(resolve, 50) })
    expect(events.some(event => event.type === 'remove' && event.itemId.includes('harness'))).toBe(true)

    // With the bot mapping in place, further harness events stay suppressed.
    tracker.observeHarnessEventFrame({
      type: 'emit',
      event: 'api-session/added',
      args: [{ sessionId: 'bot-sess-1', running: true }],
    })
    tracker.observeHarnessEventFrame({ type: 'emit', event: 'api-session/status', args: ['bot-sess-1', false] })
    expect(tracker.list().items.filter(item => item.backend === 'harness')).toEqual([])

    await tracker.close()
  })

  it('keeps harness waterfall approvals for bot sessions independent of ds-bot approval items', async () => {
    const tracker = new HostAttentionTracker({ logger: silentLogger(), debounceMs: 50 })
    tracker.observeBotResponse('api/bot', { endpoint: 'state', payload: null }, {
      status: 200,
      json: {
        ok: true,
        value: {
          workspaceId: 'bot-ws',
          bots: [{ id: 'b1', sessionId: 'bot-sess-1', name: 'Ops Bot' }],
          rooms: [],
          work: { bots: {}, rooms: {}, approvals: [{ id: 'apr-bot-1', botId: 'b1', tool: 'shell', reason: 'Restart' }] },
        },
      },
    })

    // Deliberate current behavior: harness waterfall approvals for bot-owned
    // sessions are NOT suppressed — only session status items are deduplicated.
    tracker.observeHarnessEventFrame({
      type: 'waterfall',
      event: 'approval/request',
      eventId: 'ev-attn-1',
      agentId: 'bot-sess-1',
      request: { toolName: 'shell', reason: 'Restart worker' },
    })
    const approvals = tracker.list().items.filter(item => item.status === 'waiting_approval')
    expect(approvals.map(item => item.id).sort()).toEqual([
      'ds-bot:approval:apr-bot-1',
      'harness:approval:ev-attn-1',
    ])

    await tracker.close()
  })

  it('handles DS-Bot v0.4.1 incremental unchanged polls, review/answerable filtering, room/task approvals, inbox, botId questions, and mobile.js notices', async () => {
    const digests: AttentionDigest[] = []
    const tracker = new HostAttentionTracker({
      logger: silentLogger(),
      onDigest: digest => { digests.push(digest) },
      debounceMs: 20,
    })

    // 1. Initial full state with bot, task, room, filtered approvals, and inbox items
    tracker.observeBotResponse('api/bot', { endpoint: 'state', payload: null }, {
      status: 200,
      json: {
        ok: true,
        value: {
          workspaceId: 'bot-ws',
          bots: [
            {
              id: 'b1',
              sessionId: 'bot-sess-1',
              name: 'Ops Bot',
              tasks: [{ id: 't1', sessionId: 'task-sess-1', status: 'running' }],
            },
          ],
          rooms: [
            { id: 'r1', sessionId: 'room-sess-1', name: 'Core Room' },
          ],
          work: {
            bots: { b1: { active: true } },
            rooms: {},
            approvals: [
              { id: 'apr-non-answerable', botId: 'b1', sessionId: 'bot-sess-1', tool: 'bash', reason: 'hidden', answerable: false },
              { id: 'apr-reviewing', botId: 'b1', sessionId: 'bot-sess-1', tool: 'bash', reason: 'auto', answerable: true, review: { status: 'reviewing' } },
              { id: 'apr-task', botId: 'b1', sessionId: 'task-sess-1', tool: 'write', reason: 'task write', answerable: true },
              { id: 'apr-room', botId: 'b1', roomId: 'r1', sessionId: 'hidden-member-sess', tool: 'bash', reason: 'room cmd', answerable: true },
            ],
          },
          questions: {
            'bot-sess-1': { id: 'q-1', question: 'Confirm?' },
          },
          inbox: {
            items: [
              { kind: 'view', id: 'v-1', botId: 'b1', sessionId: 'bot-sess-1', title: 'Select option' },
              { kind: 'secret', id: 'sec-1', botId: 'b1', reason: 'Need API key' },
            ],
          },
        },
      },
    })

    const initialItems = tracker.list().items
    expect(initialItems.some(i => i.id === 'ds-bot:approval:apr-non-answerable')).toBe(false)
    expect(initialItems.some(i => i.id === 'ds-bot:approval:apr-reviewing')).toBe(false)
    expect(initialItems.find(i => i.id === 'ds-bot:approval:apr-task')).toMatchObject({
      sessionId: 'bot-sess-1',
      sessionTitle: 'Ops Bot',
      status: 'waiting_approval',
    })
    expect(initialItems.find(i => i.id === 'ds-bot:approval:apr-room')).toMatchObject({
      sessionId: 'room-sess-1',
      sessionTitle: 'Core Room',
      status: 'waiting_approval',
    })
    expect(initialItems.find(i => i.id === 'ds-bot:inbox:view:v-1')).toMatchObject({
      sessionId: 'bot-sess-1',
      sessionTitle: 'Ops Bot',
      status: 'waiting_question',
    })
    expect(initialItems.find(i => i.id === 'ds-bot:inbox:secret:sec-1')).toMatchObject({
      sessionId: 'bot-sess-1',
      sessionTitle: 'Ops Bot',
      status: 'waiting_approval',
    })

    // 2. Incremental `unchanged: true` poll preserves bot/room mappings and does NOT fire false completion or phantom `b1` session
    tracker.observeBotResponse('api/bot', { endpoint: 'state', payload: { since: 1, live: 'k1' } }, {
      status: 200,
      json: {
        ok: true,
        value: {
          unchanged: true,
          revision: 1,
          liveKey: 'k1',
          work: {
            bots: { b1: { active: true } },
            rooms: {},
            approvals: [
              { id: 'apr-task', botId: 'b1', sessionId: 'task-sess-1', tool: 'write', reason: 'task write', answerable: true },
              { id: 'apr-room', botId: 'b1', roomId: 'r1', sessionId: 'hidden-member-sess', tool: 'bash', reason: 'room cmd', answerable: true },
            ],
          },
        },
      },
    })
    const runningItems = tracker.list().items.filter(i => i.status === 'running')
    expect(runningItems).toHaveLength(1)
    expect(runningItems[0]).toMatchObject({ sessionId: 'bot-sess-1', sessionTitle: 'Ops Bot' })
    expect(tracker.list().items.some(i => i.status === 'completed_unread')).toBe(false)

    // 3. `answer-question` with `botId` and `view-reply` resolve matching items
    tracker.observeBotResponse('api/bot', { endpoint: 'answer-question', payload: { botId: 'b1', questionId: 'q-1', answer: 'yes' } }, {
      status: 200,
      json: { ok: true, value: true },
    })
    expect(tracker.list().items.some(i => i.id === 'ds-bot:question:bot-sess-1:q-1')).toBe(false)

    tracker.observeBotResponse('api/bot', { endpoint: 'view-reply', payload: { sessionId: 'bot-sess-1', viewId: 'v-1' } }, {
      status: 200,
      json: { ok: true, value: true },
    })
    expect(tracker.list().items.some(i => i.id === 'ds-bot:inbox:view:v-1')).toBe(false)

    // 4. `mobile.js` notices use `entry.name`, `done`, `blocked`, and do not create orphan duplicates for existing state-backed approvals
    tracker.observeBotResponse('api/bot', { endpoint: 'notices', payload: null }, {
      status: 200,
      json: {
        ok: true,
        value: {
          notices: [
            { kind: 'approval', botId: 'b1', sessionId: 'bot-sess-1', name: 'Ops Bot', text: 'Run cmd' },
            { kind: 'done', botId: 'b1', sessionId: 'bot-sess-1', name: 'Ops Bot', text: 'Finished task' },
          ],
        },
      },
    })
    expect(tracker.list().items.some(i => i.id === 'ds-bot:approval:bot-sess-1')).toBe(false)
    expect(tracker.list().items.find(i => i.status === 'completed_unread')).toMatchObject({
      sessionId: 'bot-sess-1',
      sessionTitle: 'Ops Bot',
      summary: 'Finished task',
    })

    await tracker.close()
  })

  it('enforces priority ordering, truncation, 64-item cap, opaque token TTL/resolve/LRU, ackUnread, and digest debounce/dedupe', async () => {
    vi.useFakeTimers()
    try {
      let now = 10_000
      const digests: AttentionDigest[] = []
      const tracker = new HostAttentionTracker({
        onDigest: digest => { digests.push(digest) },
        now: () => now,
        tokenTtlMs: 5_000,
        maxTokens: 3,
        debounceMs: 1_500,
        normalTurnMinMs: 15_000,
      })

      // Truncation checks
      tracker.onInteractionPending({
        id: 'codex:approval:long',
        backend: 'codex',
        mode: 'agent',
        sessionId: 'codex:thr-1',
        sessionTitle: 'A'.repeat(240),
        status: 'waiting_approval',
        summary: 'B'.repeat(200),
      })
      const item = tracker.list().items[0]!
      expect(item.sessionTitle.length).toBe(MAX_ATTENTION_TITLE_CHARS)
      expect(item.summary?.length).toBe(MAX_ATTENTION_SUMMARY_CHARS)

      // Per-item dedupe: updating detachedExpiresAt must NOT emit critical a second time
      expect(digests.filter(d => d.urgency === 'critical')).toHaveLength(1)
      const token = digests[0]!.attentionToken!
      expect(token).toMatch(ATTENTION_TOKEN_PATTERN)
      expect(tracker.resolveToken(token)).toEqual({
        kind: 'session',
        backend: 'codex',
        mode: 'agent',
        sessionId: 'codex:thr-1',
        itemId: 'codex:approval:long',
      })
      tracker.onInteractionDetached('codex:approval:long', now + 60_000)
      expect(digests.filter(d => d.urgency === 'critical')).toHaveLength(1)

      // Resolving the approval invalidates its token -> fallback to inbox
      tracker.onInteractionResolved('codex:approval:long')
      expect(tracker.resolveToken(token)).toEqual({ kind: 'inbox' })

      // Short turn (< 15s) emits debounced silent turn_completed; running churn is debounced 1500ms
      digests.length = 0
      tracker.onSessionRunning({ backend: 'codex', mode: 'agent', sessionId: 'codex:s1', sessionTitle: 'S1' })
      now += 2_000
      tracker.onSessionCompleted({ backend: 'codex', mode: 'agent', sessionId: 'codex:s1', sessionTitle: 'S1' })
      expect(digests).toHaveLength(0)
      await vi.advanceTimersByTimeAsync(1_500)
      expect(digests).toHaveLength(1)
      expect(digests[0]).toMatchObject({ urgentKind: 'turn_completed', urgency: 'silent', completedUnread: 1 })
      const completedToken = digests[0]!.attentionToken!
      expect(tracker.resolveToken(completedToken)).toMatchObject({ kind: 'session', sessionId: 'codex:s1' })

      // Token TTL expiry falls back to inbox
      now += 6_000
      expect(tracker.resolveToken(completedToken)).toEqual({ kind: 'inbox' })

      // New turn replaces completed_unread with running
      tracker.onSessionRunning({ backend: 'codex', mode: 'agent', sessionId: 'codex:s1', sessionTitle: 'S1' })
      expect(tracker.list().items.find(i => i.sessionId === 'codex:s1')?.status).toBe('running')

      // ackUnread only clears completed_unread / failed_unread, not running
      tracker.onSessionCompleted({ backend: 'codex', mode: 'agent', sessionId: 'codex:s2', sessionTitle: 'S2', failed: true })
      const runningId = tracker.list().items.find(i => i.sessionId === 'codex:s1')!.id
      const failedId = tracker.list().items.find(i => i.sessionId === 'codex:s2')!.id
      tracker.ackUnread([runningId, failedId])
      expect(tracker.list().items.some(i => i.id === runningId)).toBe(true)
      expect(tracker.list().items.some(i => i.id === failedId)).toBe(false)

      // 64-item cap keeps highest-priority items
      for (let i = 0; i < MAX_ATTENTION_ITEMS + 10; i += 1) {
        now += 1
        tracker.onSessionCompleted({
          backend: 'acp',
          acpAdapter: 'cursor',
          mode: 'agent',
          sessionId: `cursor:s-${i}`,
          sessionTitle: `Session ${i}`,
        })
      }
      expect(tracker.list().items).toHaveLength(MAX_ATTENTION_ITEMS)

      // Unknown token falls back to inbox
      expect(tracker.resolveToken('0'.repeat(32))).toEqual({ kind: 'inbox' })

      await tracker.close()
    } finally {
      vi.useRealTimers()
    }
  })

  it('truncates titles and summaries without splitting an emoji', () => {
    const tracker = new HostAttentionTracker({ onDigest: () => undefined, now: () => 0 })
    const title = 'A'.repeat(MAX_ATTENTION_TITLE_CHARS - 1)
    const summary = 'B'.repeat(MAX_ATTENTION_SUMMARY_CHARS - 1)
    tracker.onInteractionPending({
      id: 'codex:approval:emoji',
      backend: 'codex',
      mode: 'agent',
      sessionId: 'codex:thr-1',
      sessionTitle: `${title}😀 and more`,
      workspaceLabel: `${title}😀 and more`,
      status: 'waiting_approval',
      summary: `${summary}😀 and more`,
    })
    const item = tracker.list().items[0]!
    expect(item.sessionTitle).toBe(title)
    expect(item.workspaceLabel).toBe(title)
    expect(item.summary).toBe(summary)
  })

  it('wires Noise attention.* RPCs, attention.follow.event streaming, disconnect cleanup, and capability advertisement', async () => {
    const tracker = new HostAttentionTracker({ debounceMs: 50 })
    const sentA: AttentionFollowEvent[] = []
    const routerA = new RpcRouter(
      undefined,
      silentLogger(),
      undefined,
      undefined,
      () => ['harness.remote.v3'],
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
      undefined, // workspaceGit
      tracker.createPeerRoute('conn-a', async event => { sentA.push(event) }),
    )

    const describe = await routerA.handle(createRpcRequest('harness.transport.describe', {}))
    expect((describe.payload as RpcResponsePayload).result).toMatchObject({
      capabilities: expect.arrayContaining([ATTENTION_INBOX_CAPABILITY]),
    })

    const followRes = await routerA.handle(createRpcRequest('attention.follow', { enabled: true }))
    expect(followRes.type).toBe('rpc.response')
    await vi.waitFor(() => { expect(sentA).toHaveLength(1) })
    expect(sentA[0]!.type).toBe('snapshot')

    tracker.onInteractionPending({
      id: 'codex:approval:h1',
      backend: 'codex',
      mode: 'agent',
      sessionId: 'codex:thr-9',
      sessionTitle: 'Fix bug',
      status: 'waiting_approval',
    })
    await vi.waitFor(() => { expect(sentA).toHaveLength(2) })
    expect(sentA[1]).toMatchObject({ type: 'upsert', item: { id: 'codex:approval:h1' } })

    const listRes = await routerA.handle(createRpcRequest('attention.list', {}))
    expect(((listRes.payload as RpcResponsePayload).result as { items: unknown[] }).items).toHaveLength(1)

    const token = tracker.currentDigest().attentionToken!
    const resolveRes = await routerA.handle(createRpcRequest('attention.resolveToken', { token }))
    expect((resolveRes.payload as RpcResponsePayload).result).toMatchObject({
      kind: 'session',
      backend: 'codex',
      sessionId: 'codex:thr-9',
    })

    // Invalid token format fails closed
    const badToken = await routerA.handle(createRpcRequest('attention.resolveToken', { token: 'not-a-32-hex-token' }))
    expect(badToken).toMatchObject({ type: 'rpc.error', payload: { code: 'INVALID_MESSAGE' } })

    // Disconnect cleans up follower
    await routerA.closePeerStreams()
    tracker.onInteractionResolved('codex:approval:h1')
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(sentA).toHaveLength(2)

    await tracker.close()
  })

  it('gates HostServerConnection.publishAttentionDigest strictly on negotiated attention.signal.v1', async () => {
    const keys = generateKeyPairSync('x25519')
    const identity: HostIdentity = {
      schemaVersion: 1,
      deviceId: 'host-att-1',
      name: 'Host',
      publicKey: Buffer.from(keys.publicKey.export({ format: 'der', type: 'spki' }).subarray(-32)).toString('base64url'),
      privateKey: Buffer.from(keys.privateKey.export({ format: 'der', type: 'pkcs8' }).subarray(-32)).toString('base64url'),
      fingerprint: 'fp',
    }
    const makeSocket = () => {
      const sent: string[] = []
      const socket = {
        readyState: 0,
        onopen: null as ((e: unknown) => void) | null,
        onmessage: null as ((e: { data: unknown }) => void) | null,
        onerror: null as ((e: unknown) => void) | null,
        onclose: null as ((e: { code: number; reason: string }) => void) | null,
        send(data: string) { sent.push(data) },
        close(code = 1000, reason = '') {
          socket.readyState = 3
          socket.onclose?.({ code, reason })
        },
        open() {
          socket.readyState = 1
          socket.onopen?.({})
        },
        receive(frame: unknown) {
          socket.onmessage?.({ data: JSON.stringify(frame) })
        },
        sent,
      }
      return socket
    }

    const digest: AttentionDigest = {
      revision: 1,
      pendingApprovals: 1,
      pendingQuestions: 0,
      runningSessions: 1,
      completedUnread: 0,
      urgentKind: 'approval_needed',
      urgency: 'critical',
      attentionToken: 'a'.repeat(32),
      updatedAt: Date.now(),
    }

    const api = {
      baseUrl: 'https://server.example',
      forgetHostGateway: async () => {}, discoverHostGateway: async () => undefined,
      authenticate: vi.fn(async () => ({ accessToken: 'tok', refreshToken: 'ref', expiresAt: Date.now() + 60_000 })),
      deviceFor: vi.fn(),
      refreshCredentials: vi.fn(),
      clearAuthorization: vi.fn(),
    } as unknown as HostServerApi
    const identities = { isTrusted: () => true, trustedPeer: () => undefined } as unknown as IdentityStore
    const connections = new ConnectionController(identities, () => new RpcRouter())

    // Case 1: Server does NOT negotiate attention.signal.v1 -> must NOT send host.attention.signal
    const legacySocket = makeSocket()
    const legacyConn = new HostServerConnection(
      resolveConfig({ serverUrl: 'https://server.example', forceRelay: true, reconnect: false }),
      identity,
      identities,
      api,
      connections,
      silentLogger(),
      () => legacySocket,
    )
    legacyConn.start()
    await vi.waitFor(() => { expect(api.authenticate).toHaveBeenCalledTimes(1) })
    legacySocket.open()
    expect(JSON.parse(legacySocket.sent[0]!).payload.capabilities).toContain(ATTENTION_SIGNAL_CAPABILITY)
    legacySocket.receive(createControlFrame('hello.ack', {
      protocol: 1,
      serverVersion: '0.5.0',
      connectionSessionId: 'legacy-1',
      heartbeatIntervalMs: 25_000,
      maxControlFrameBytes: 65_536,
      maxRelayFrameBytes: 1_048_576,
      capabilities: ['transport.relay'],
    }))
    await vi.waitFor(() => { expect(legacyConn.isOnline()).toBe(true) })
    legacyConn.publishAttentionDigest(digest)
    expect(legacySocket.sent.filter(raw => JSON.parse(raw).type === 'host.attention.signal')).toHaveLength(0)
    await legacyConn.stop()

    // Case 2: Server negotiates attention.signal.v1 -> sends strict zero-plaintext frame
    const modernSocket = makeSocket()
    const modernConn = new HostServerConnection(
      resolveConfig({ serverUrl: 'https://server.example', forceRelay: true, reconnect: false }),
      identity,
      identities,
      api,
      connections,
      silentLogger(),
      () => modernSocket,
    )
    modernConn.start()
    await vi.waitFor(() => { expect(api.authenticate).toHaveBeenCalledTimes(2) })
    modernSocket.open()
    modernSocket.receive(createControlFrame('hello.ack', {
      protocol: 1,
      serverVersion: '0.6.6',
      connectionSessionId: 'modern-1',
      heartbeatIntervalMs: 25_000,
      maxControlFrameBytes: 65_536,
      maxRelayFrameBytes: 1_048_576,
      capabilities: ['transport.relay', ATTENTION_SIGNAL_CAPABILITY],
    }))
    await vi.waitFor(() => { expect(modernConn.isOnline()).toBe(true) })
    modernConn.publishAttentionDigest(digest)
    const signalFrames = modernSocket.sent.map(raw => JSON.parse(raw)).filter(f => f.type === 'host.attention.signal')
    expect(signalFrames).toHaveLength(1)
    expect(signalFrames[0]!.payload).toEqual({ digest })

    // Extra plaintext field fails closed
    expect(() => modernConn.publishAttentionDigest({ ...digest, sessionId: 'leak' } as unknown as AttentionDigest)).toThrow()
    await modernConn.stop()
  })

  it('exposes attention.inbox.v1 on HostPluginRuntime authenticated channels', async () => {
    const runtime = new HostPluginRuntime(
      resolveConfig({ codex: { enabled: false }, acp: { enabled: false } }),
      {
        directory: '/tmp/dsh-attention-runtime-test',
        loadOrCreate: vi.fn(async () => ({
          deviceId: 'host-1', name: 'Host', role: 'host', publicKey: 'pk', privateKey: 'sk', fingerprint: 'fp', createdAt: 1,
        })),
        isTrusted: () => true,
        trustedPeer: () => undefined,
        listTrustedPeers: () => [],
      } as unknown as IdentityStore,
      silentLogger(),
    )
    const handlers = new Set<(message: RemoteMessage) => void>()
    const sent: RemoteMessage[] = []
    const channel: AuthenticatedPeerChannel = {
      security: { protocol: 'Noise_IK_25519_ChaChaPoly_SHA256', connectionId: 'conn-rt-1', membershipId: 'mem-1' },
      peerDeviceId: 'client-1',
      peerIdentityKey: 'client-pk',
      mode: 'Relay',
      send: async message => { sent.push(message) },
      onMessage: handler => { handlers.add(handler); return () => { handlers.delete(handler) } },
      close: async () => undefined,
    }
    try {
      await runtime.start()
      await runtime.acceptAuthenticatedPeer(channel)
      const req = createRpcRequest('harness.transport.describe', {})
      for (const h of handlers) h(req)
      await vi.waitFor(() => {
        expect(sent.some(m => m.type === 'rpc.response' && (m.payload as RpcResponsePayload).requestId === req.id)).toBe(true)
      })
      const desc = sent.find(m => m.type === 'rpc.response' && (m.payload as RpcResponsePayload).requestId === req.id)!
      expect(((desc.payload as RpcResponsePayload).result as { capabilities: string[] }).capabilities).toContain(ATTENTION_INBOX_CAPABILITY)
    } finally {
      await runtime.close()
    }
  })

  it('interoperates end-to-end with @ds-harness-remote/client-core RemoteAttentionClient over RpcRouter', async () => {
    const tracker = new HostAttentionTracker({ debounceMs: 20 })
    const eventListeners = new Set<(payload: unknown) => void>()
    const router = new RpcRouter(
      undefined,
      silentLogger(),
      undefined,
      undefined,
      () => ['harness.remote.v3'],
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
      undefined, // workspaceGit
      tracker.createPeerRoute('conn-interop', async event => {
        for (const listener of eventListeners) listener(event)
      }),
    )
    tracker.onInteractionPending({
      id: 'harness:approval:ap-interop',
      backend: 'harness',
      mode: 'agent',
      sessionId: 'sess-interop',
      sessionTitle: 'Interop Session',
      status: 'waiting_approval',
      summary: 'run_command: vitest',
    })
    const client = createRemoteAttentionClient({
      async call(method, params) {
        const res = await router.handle(createRpcRequest(method as never, params ?? {}))
        if (res.type === 'rpc.error') throw new Error(String((res.payload as { message?: string }).message ?? 'rpc error'))
        return (res.payload as RpcResponsePayload).result
      },
      onEvent(event, listener) {
        if (event !== 'attention.follow.event') return () => undefined
        eventListeners.add(listener)
        return () => { eventListeners.delete(listener) }
      },
    })
    const received: AttentionFollowEvent[] = []
    const sub = await client.follow({ onEvent: event => received.push(event) })
    expect(sub.initial.items).toHaveLength(1)
    expect(sub.initial.items[0]!.sessionId).toBe('sess-interop')
    const token = sub.initial.digest.attentionToken
    expect(token).toMatch(ATTENTION_TOKEN_PATTERN)
    expect(await client.resolveToken(token!)).toMatchObject({ kind: 'session', sessionId: 'sess-interop' })
    tracker.onInteractionResolved('harness:approval:ap-interop')
    await vi.waitFor(() => {
      expect(received.some(e => e.type === 'remove' && e.itemId === 'harness:approval:ap-interop')).toBe(true)
    })
    await sub.stop()
    await tracker.close()
  })

  it('tracks desktop turns without a client and reconciles running sessions on control reconnect', async () => {
    const manual = createManualEventStream()
    const gateway = createRealisticGateway({ controlStream: manual.stream })
    const turnDiff = { onTurnStarting: vi.fn(), onTurnStarted: vi.fn(), onTurnEnded: vi.fn() }
    const tracker = new HostAttentionTracker({ localGateway: gateway.rootGateway, logger: silentLogger(), turnDiff })
    const states = () => Object.fromEntries(tracker.list().items.map(item => [item.sessionId, item.status]))
    try {
      tracker.start('0.2.2')
      await vi.waitFor(() => expect(gateway.openedEndpoints).toHaveLength(1))
      manual.push({ type: 'baseline', value: { projections: {
        history: { values: { status: 'idle' } },
        oldFailure: { values: { turnState: 'failed' } },
        desktop: { values: { status: 'running', turnState: 'running' } },
        removed: { values: { turnState: 'running' } },
      } } })
      await vi.waitFor(() => expect(states()).toEqual({ desktop: 'running', removed: 'running' }))
      expect(turnDiff.onTurnStarted).not.toHaveBeenCalled()
      tracker.onHarnessEventStreamOpened()
      tracker.observeHarnessEventFrame({ type: 'emit', event: 'api-session/status', args: ['removed', true] })
      tracker.onHarnessEventStreamClosed()
      expect(states()).toEqual({ desktop: 'running', removed: 'running' })

      manual.push({ type: 'projection', sessionId: 'new', changes: [{ key: 'status', val: 'running' }] })
      manual.push({ type: 'projection', sessionId: 'new', key: 'status', value: 'idle' })
      manual.push({ type: 'baseline', value: { projections: {
        desktop: { values: { status: 'idle' } },
        new: { values: { status: 'idle' } },
      } } })
      await vi.waitFor(() => expect(states()).toEqual({ desktop: 'completed_unread', new: 'completed_unread' }))
      expect(turnDiff.onTurnStarted).toHaveBeenCalledTimes(1)
      expect(turnDiff.onTurnStarted).toHaveBeenCalledWith('removed')
      expect(turnDiff.onTurnEnded).toHaveBeenCalledWith('removed', 'stopped')
    } finally {
      await tracker.close()
    }
  })

  it('preserves a live failure when control reports idle and accepts the next offline turn', async () => {
    const manual = createManualEventStream()
    const gateway = createRealisticGateway({ controlStream: manual.stream })
    const tracker = new HostAttentionTracker({ localGateway: gateway.rootGateway, logger: silentLogger() })
    try {
      tracker.start('0.2.2')
      await vi.waitFor(() => expect(gateway.openedEndpoints).toHaveLength(1))
      const project = (value: string) => manual.push({ type: 'projection', sessionId: 's', key: 'turnState', value })
      project('running')
      await vi.waitFor(() => expect(tracker.list().items[0]?.status).toBe('running'))
      tracker.onHarnessEventStreamOpened()
      tracker.observeHarnessEventFrame({ type: 'emit', event: 'api-session/error', args: ['s', 'failed'] })
      tracker.onHarnessEventStreamClosed()
      project('idle')
      manual.push({ type: 'projection', sessionId: 's', key: 'title', value: 'After idle' })
      await vi.waitFor(() => expect(tracker.list().items[0]).toMatchObject({
        status: 'failed_unread', sessionTitle: 'After idle',
      }))
      project('running')
      await vi.waitFor(() => expect(tracker.list().items[0]?.status).toBe('running'))
      project('failed')
      await vi.waitFor(() => expect(tracker.list().items[0]?.status).toBe('failed_unread'))

      project('running')
      project('idle')
      await vi.waitFor(() => expect(tracker.list().items[0]?.status).toBe('completed_unread'))
      project('failed')
      await vi.waitFor(() => expect(tracker.list().items[0]?.status).toBe('failed_unread'))
    } finally {
      await tracker.close()
    }
  })

  it('triggers onHarnessSessionCatalogChanged on session set changes, catalog metadata, and status/turnState transitions while bounding control history', async () => {
    const manual = createManualEventStream()
    const realistic = createRealisticGateway({ controlStream: manual.stream })
    const onHarnessSessionCatalogChanged = vi.fn()
    const tracker = new HostAttentionTracker({
      localGateway: realistic.rootGateway,
      onHarnessSessionCatalogChanged,
      logger: silentLogger(),
      debounceMs: 20,
    })

    try {
      tracker.start('0.2.2')
      await vi.waitFor(() => { expect(realistic.openedEndpoints).toHaveLength(1) })

      // Pre-baseline incremental projection must be cleared when initial baseline arrives.
      manual.push({ type: 'projection', sessionId: 'pre-baseline-only', seq: 1, key: 'turn', value: { id: 't0' } })
      await vi.waitFor(() => expect(onHarnessSessionCatalogChanged).toHaveBeenCalledTimes(1))
      onHarnessSessionCatalogChanged.mockClear()

      // Initial baseline seeds known sessions and initial status/turnState without invalidating.
      manual.push({
        type: 'baseline',
        value: { projections: { s1: { asOfSeq: 1, values: { title: 'Initial', status: 'idle', turnState: 'idle' } } } },
      })
      await new Promise(resolve => setTimeout(resolve, 20))
      expect(onHarnessSessionCatalogChanged).not.toHaveBeenCalled()

      // High-frequency runtime projections and unchanged status/turnState on s1 must not invalidate.
      manual.push({
        type: 'projection',
        sessionId: 's1',
        seq: 2,
        changes: [
          { key: 'turn', val: { id: 't1' } },
          { key: 'turnState', val: 'idle' },
          { key: 'activeTurnId', val: 't1' },
          { key: 'turnOutline', val: [] },
          { key: 'tokenUsage', val: { total: 42 } },
          { key: 'sessionStats', val: { turns: 1 } },
          { key: 'userQuestions', val: { active: [], settled: [] } },
          { key: 'status', val: 'idle' },
          { key: 'inbox', val: [] },
        ],
      })
      manual.push({ type: 'projection', sessionId: 's1', seq: 3, key: 'turn', value: { id: 't2' } })
      manual.push({ type: 'projection', sessionId: 's1', seq: 4, key: 'tokenUsage', value: { total: 99 } })
      manual.push({
        type: 'baseline',
        value: { projections: { s1: { asOfSeq: 4, values: { title: 'Initial', status: 'idle', turnState: 'idle' } } } },
      })
      await new Promise(resolve => setTimeout(resolve, 20))
      expect(onHarnessSessionCatalogChanged).not.toHaveBeenCalled()

      // Status / turnState transitions invalidate on state changes only, not repeated identical states.
      manual.push({
        type: 'projection',
        sessionId: 's1',
        seq: 5,
        changes: [{ key: 'status', val: 'running' }, { key: 'turnState', val: 'running' }],
      })
      await vi.waitFor(() => expect(onHarnessSessionCatalogChanged).toHaveBeenCalledTimes(1))
      manual.push({ type: 'projection', sessionId: 's1', seq: 6, key: 'status', value: 'running' })
      await new Promise(resolve => setTimeout(resolve, 20))
      expect(onHarnessSessionCatalogChanged).toHaveBeenCalledTimes(1)
      manual.push({
        type: 'projection',
        sessionId: 's1',
        seq: 7,
        changes: [{ key: 'status', val: 'idle' }, { key: 'turnState', val: 'idle' }],
      })
      await vi.waitFor(() => expect(onHarnessSessionCatalogChanged).toHaveBeenCalledTimes(2))

      // Catalog metadata keys (including permissions and agentTeam) on known session invalidate.
      for (const [index, key] of ['title', 'modelSelection', 'agentPreset', 'sessionListMetadata', 'permissions', 'agentTeam', 'subagent', 'descriptor', 'subagentCatalog'].entries()) {
        manual.push({
          type: 'projection',
          sessionId: 's1',
          seq: 10 + index,
          changes: [{ key, val: `v-${index}` }],
        })
      }
      await vi.waitFor(() => expect(onHarnessSessionCatalogChanged).toHaveBeenCalledTimes(11))

      // Pre-baseline-only sessionId was cleared on baseline, so a runtime projection for it invalidates again.
      manual.push({ type: 'projection', sessionId: 'pre-baseline-only', seq: 1, key: 'turn', value: { id: 't1' } })
      await vi.waitFor(() => expect(onHarnessSessionCatalogChanged).toHaveBeenCalledTimes(12))

      // Unseen sessionId invalidates even with a runtime projection key.
      manual.push({ type: 'projection', sessionId: 's2', seq: 1, key: 'turn', value: { id: 't1' } })
      await vi.waitFor(() => expect(onHarnessSessionCatalogChanged).toHaveBeenCalledTimes(13))

      // Subsequent baseline with changed session set invalidates.
      manual.push({
        type: 'baseline',
        value: {
          projections: {
            s1: { asOfSeq: 15, values: { title: 'Initial', status: 'idle', turnState: 'idle' } },
            s2: { asOfSeq: 2, values: { title: 'Second' } },
            s3: { asOfSeq: 1, values: { title: 'Third' } },
          },
        },
      })
      await vi.waitFor(() => expect(onHarnessSessionCatalogChanged).toHaveBeenCalledTimes(14))

      // Bounded observedControlSessionIds (MAX_TRACKED_TITLES = 2048) evicts the oldest entry.
      onHarnessSessionCatalogChanged.mockClear()
      for (let i = 0; i < 2049; i += 1) {
        manual.push({ type: 'projection', sessionId: `cap-${i}`, seq: 1, key: 'turn', value: { id: `t-${i}` } })
      }
      await vi.waitFor(() => expect(onHarnessSessionCatalogChanged).toHaveBeenCalledTimes(2049))

      onHarnessSessionCatalogChanged.mockClear()
      manual.push({ type: 'projection', sessionId: 'cap-2048', seq: 2, key: 'turn', value: { id: 't-latest' } })
      await new Promise(resolve => setTimeout(resolve, 20))
      expect(onHarnessSessionCatalogChanged).not.toHaveBeenCalled()

      manual.push({ type: 'projection', sessionId: 'cap-0', seq: 2, key: 'turn', value: { id: 't-evicted' } })
      await vi.waitFor(() => expect(onHarnessSessionCatalogChanged).toHaveBeenCalledTimes(1))
    } finally {
      manual.end()
      await tracker.close()
    }
  })

  it('subscribes to in-process dsBot/feed on 0 connected clients and ingests live state and notices', async () => {
    const feedStream = createManualEventStream()
    let livePoll = 0
    const digests: AttentionDigest[] = []
    const tracker = new HostAttentionTracker({
      onDigest: digest => { digests.push(digest) },
      logger: silentLogger(),
      debounceMs: 20,
      observerBackoffMs: [5, 5],
      localGateway: {
        supportsCarrier: true,
        invoke: vi.fn(),
        dispatch: vi.fn(),
        open: vi.fn(),
        failure: error => ({ code: (error as { code?: string }).code ?? 'internal', message: 'fail', details: {} }),
        createPeer: () => ({
          supportsCarrier: true,
          invoke: vi.fn(),
          dispatch: vi.fn(async (endpoint, payload) => {
            if (endpoint !== 'dsBot/call') {
              return { ok: false as const, error: { code: 'gateway/not-found', message: 'missing', details: {} } }
            }
            const args = (payload as { args?: { endpoint?: string; payload?: Record<string, unknown> } })?.args
            if (args?.endpoint === 'hello') {
              return { ok: true as const, value: { ok: true, value: { api: 1, capabilities: ['rpc', 'feed'], rpc: { call: 'dsBot/call', feed: 'dsBot/feed' } } } }
            }
            if (args?.endpoint === 'state') {
              livePoll += 1
              if (livePoll === 1) {
                return {
                  ok: true as const,
                  value: {
                    ok: true,
                    value: {
                      revision: 1,
                      liveKey: 'lk-1',
                      bots: [{ id: 'bot-a', sessionId: 'sess-bot-a', name: 'Ops Bot' }],
                      rooms: [],
                      work: { bots: {}, rooms: {}, approvals: [], waiting: {}, turns: {}, steered: {} },
                      inbox: { items: [{ id: 'in-1', kind: 'secret', botId: 'bot-a', sessionId: 'sess-bot-a', summary: 'Approve token' }] },
                    },
                  },
                }
              }
              return {
                ok: true as const,
                value: {
                  ok: true,
                  value: {
                    revision: 1,
                    unchanged: true,
                    liveKey: 'lk-2',
                    bots: [{ id: 'bot-a', sessionId: 'sess-bot-a', name: 'Ops Bot' }],
                    rooms: [],
                    work: { bots: {}, rooms: {}, approvals: [], waiting: {}, turns: {}, steered: {} },
                    inbox: { items: [] },
                  },
                },
              }
            }
            return { ok: false as const, error: { code: 'gateway/not-found', message: 'missing', details: {} } }
          }),
          open: vi.fn(async endpoint => {
            if (endpoint === 'session/control') {
              throw Object.assign(new Error('not found'), { code: 'gateway/not-found' })
            }
            if (endpoint === 'dsBot/feed') return feedStream.stream
            throw Object.assign(new Error('not found'), { code: 'gateway/not-found' })
          }),
          failure: error => ({ code: (error as { code?: string }).code ?? 'internal', message: 'fail', details: {} }),
          dispose: vi.fn(async () => undefined),
        }),
      },
    })

    tracker.start('0.2.2')
    tracker.startBotFeed()
    try {
      await vi.waitFor(() => {
        expect(tracker.list().items.some(i => i.id === 'ds-bot:inbox:secret:in-1')).toBe(true)
      })
      feedStream.push({ event: 'live', data: {} })
      await vi.waitFor(() => {
        expect(livePoll).toBeGreaterThanOrEqual(2)
        expect(tracker.list().items.some(i => i.id === 'ds-bot:inbox:secret:in-1')).toBe(false)
      })
      feedStream.push({
        event: 'notice',
        data: { kind: 'blocked', botId: 'bot-a', sessionId: 'sess-bot-a', name: 'Ops Bot', text: 'Needs model key' },
      })
      await vi.waitFor(() => {
        expect(tracker.list().items.some(i => i.id === 'ds-bot:session:sess-bot-a' && i.status === 'failed_unread')).toBe(true)
      })
      expect(digests.length).toBeGreaterThan(0)
    } finally {
      await tracker.close()
      expect(feedStream.wasReturned()).toBe(true)
    }
  })

  it('handles revision frames, ref-based inbox resolution, startup retry, and mid-sync live frames on dsBot/feed', async () => {
    const feedStream = createManualEventStream()
    let mounted = false
    let stateCalls = 0
    let releaseSecondSync!: () => void
    const secondSyncGate = new Promise<void>(resolve => {
      releaseSecondSync = resolve
    })
    const tracker = new HostAttentionTracker({
      logger: silentLogger(),
      debounceMs: 10,
      observerBackoffMs: [10, 20],
      localGateway: {
        supportsCarrier: true,
        invoke: vi.fn(),
        dispatch: vi.fn(),
        open: vi.fn(),
        failure: error => ({ code: (error as { code?: string }).code ?? 'internal', message: 'fail', details: {} }),
        createPeer: () => ({
          supportsCarrier: true,
          invoke: vi.fn(),
          dispatch: vi.fn(async (endpoint, payload) => {
            if (endpoint !== 'dsBot/call') {
              return { ok: false as const, error: { code: 'gateway/not-found', message: 'missing', details: {} } }
            }
            const args = (payload as { args?: { endpoint?: string; payload?: Record<string, unknown> } })?.args
            if (args?.endpoint === 'hello') {
              if (!mounted) {
                return { ok: false as const, error: { code: 'gateway/invocation-unavailable', message: 'mounting', details: {} } }
              }
              return { ok: true as const, value: { ok: true, value: { api: 1, capabilities: ['rpc', 'feed'], rpc: { call: 'dsBot/call', feed: 'dsBot/feed' } } } }
            }
            if (args?.endpoint === 'state') {
              stateCalls += 1
              if (stateCalls === 2) {
                await secondSyncGate
              }
              return {
                ok: true as const,
                value: {
                  ok: true,
                  value: {
                    revision: stateCalls,
                    liveKey: `lk-${stateCalls}`,
                    bots: [{ id: 'bot-a', sessionId: 'sess-a', name: 'Alpha' }],
                    rooms: [],
                    work: { bots: {}, rooms: {}, approvals: [], waiting: {}, turns: {}, steered: {} },
                    inbox: {
                      items: stateCalls === 1
                        ? [
                            { id: 'view:v-1', kind: 'view', ref: 'v-1', botId: 'bot-a', sessionId: 'sess-a', summary: 'Form' },
                            { id: 'learning:lp-1', kind: 'learning', ref: 'lp-1', botId: 'bot-a', sessionId: 'sess-a', summary: 'skills/helper/SKILL.md' },
                          ]
                        : stateCalls === 2
                          ? [{ id: 'secret:s-1', kind: 'secret', ref: 's-1', botId: 'bot-a', sessionId: 'sess-a', summary: 'API key' }]
                          : [],
                    },
                  },
                },
              }
            }
            return { ok: false as const, error: { code: 'gateway/not-found', message: 'missing', details: {} } }
          }),
          open: vi.fn(async endpoint => {
            if (endpoint === 'dsBot/feed') return feedStream.stream
            throw Object.assign(new Error('not found'), { code: 'gateway/not-found' })
          }),
          failure: error => ({ code: (error as { code?: string }).code ?? 'internal', message: 'fail', details: {} }),
          dispose: vi.fn(async () => undefined),
        }),
      },
    })

    setTimeout(() => { mounted = true }, 15)
    tracker.startBotFeed()
    try {
      await vi.waitFor(() => {
        expect(stateCalls).toBeGreaterThanOrEqual(1)
        expect(tracker.list().items.some(i => i.id === 'ds-bot:inbox:view:v-1')).toBe(true)
        expect(tracker.list().items.some(i => i.id === 'ds-bot:inbox:learning:lp-1')).toBe(true)
      })
      // View reply and learning answer resolve prefixed inbox items via stripped `ref`.
      tracker.observeBotResponse('api/bot', { endpoint: 'view-reply', payload: { sessionId: 'sess-a', viewId: 'v-1' } }, { status: 200, json: { ok: true, value: true } })
      expect(tracker.list().items.some(i => i.id === 'ds-bot:inbox:view:v-1')).toBe(false)
      tracker.observeBotResponse('api/bot', { endpoint: 'learning-answer', payload: { id: 'lp-1', approve: true } }, { status: 200, json: { ok: true, value: true } })
      expect(tracker.list().items.some(i => i.id === 'ds-bot:inbox:learning:lp-1')).toBe(false)

      // DS-Bot emits `'revision'` on rt.save() instead of `'state'`.
      feedStream.push({ event: 'revision', data: { revision: 2 } })
      await vi.waitFor(() => {
        expect(stateCalls).toBe(2)
      })
      // Push `'live'` while sync #2 is still in flight; follow-up sync #3 must run once #2 settles.
      feedStream.push({ event: 'live', data: {} })
      await new Promise(resolve => setTimeout(resolve, 180))
      releaseSecondSync()
      await vi.waitFor(() => {
        expect(stateCalls).toBeGreaterThanOrEqual(3)
        expect(tracker.list().items.some(i => i.id === 'ds-bot:inbox:secret:s-1')).toBe(false)
      })
    } finally {
      await tracker.close()
    }
  })

  it('preserves omitted DS-Bot snapshot sections while pruning stale items and reconciling top-level approvals and active rooms', async () => {
    const tracker = new HostAttentionTracker({ logger: silentLogger(), debounceMs: 50 })

    // Seed catalog, top-level state.approvals, questions, inbox, and active room work.
    tracker.observeBotResponse('api/bot', { endpoint: 'state', payload: null }, {
      status: 200,
      json: {
        ok: true,
        value: {
          workspaceId: 'bot-ws',
          bots: [{ id: 'b1', sessionId: 'bot-sess-1', name: 'Ops Bot' }],
          rooms: [{ id: 'r1', sessionId: 'room-sess-1', name: 'Core Room' }],
          approvals: [{ id: 'apr-top', botId: 'b1', tool: 'shell', reason: 'Run check' }],
          questions: { 'bot-sess-1': { id: 'q-keep', question: 'Proceed?' } },
          inbox: { items: [{ id: 'secret:sec-keep', kind: 'secret', botId: 'b1', summary: 'API token' }] },
          work: { rooms: { r1: { active: true } } },
        },
      },
    })

    expect(tracker.list().items.map(i => i.id).sort()).toEqual([
      'ds-bot:approval:apr-top',
      'ds-bot:inbox:secret:sec-keep',
      'ds-bot:question:bot-sess-1:q-keep',
      'ds-bot:session:room-sess-1',
    ])
    expect(tracker.list().items.find(i => i.id === 'ds-bot:session:room-sess-1')).toMatchObject({
      status: 'running',
      sessionTitle: 'Core Room',
      workspaceId: 'bot-ws',
    })

    // Partial snapshot omitting approvals, questions, inbox, and work.{bots,rooms} leaves all existing items intact.
    tracker.observeBotResponse('api/bot', { endpoint: 'state', payload: null }, {
      status: 200,
      json: {
        ok: true,
        value: { unchanged: true, work: {} },
      },
    })
    expect(tracker.list().items.map(i => i.id).sort()).toEqual([
      'ds-bot:approval:apr-top',
      'ds-bot:inbox:secret:sec-keep',
      'ds-bot:question:bot-sess-1:q-keep',
      'ds-bot:session:room-sess-1',
    ])

    // Explicitly empty sections prune stale approvals/questions/inbox and complete inactive room work.
    tracker.observeBotResponse('api/bot', { endpoint: 'state', payload: null }, {
      status: 200,
      json: {
        ok: true,
        value: {
          approvals: [],
          questions: {},
          inbox: { items: [] },
          work: { rooms: {} },
        },
      },
    })
    expect(tracker.list().items.map(i => [i.id, i.status])).toEqual([
      ['ds-bot:session:room-sess-1', 'completed_unread'],
    ])

    await tracker.close()
  })

  it('keeps running subagents and provisioning team members active when the parent session is idle', async () => {
    const manual = createManualEventStream()
    const gateway = createRealisticGateway({ controlStream: manual.stream })
    const turnDiff = { onTurnStarting: vi.fn(), onTurnStarted: vi.fn(), onTurnEnded: vi.fn() }
    const tracker = new HostAttentionTracker({
      localGateway: gateway.rootGateway,
      logger: silentLogger(),
      turnDiff,
      debounceMs: 20,
    })
    try {
      tracker.start('0.2.2')
      await vi.waitFor(() => expect(gateway.openedEndpoints).toHaveLength(1))

      manual.push({
        type: 'baseline',
        value: {
          projections: {
            'parent-1': {
              asOfSeq: 1,
              values: {
                title: 'Release Coordinator',
                status: 'running',
                subagentCatalog: [
                  { id: 'child-direct', mode: 'one-shot', label: 'Lint Worker' },
                  { id: 'child-ext', mode: 'external', label: 'External Worker', running: true },
                ],
                agentTeam: {
                  members: [
                    { id: 'member-prov', name: 'builder', description: 'Build Agent', phase: 'provisioning' },
                    { id: 'member-idle', name: 'reviewer', description: 'Review Agent', phase: 'active' },
                  ],
                },
              },
            },
            'child-direct': {
              asOfSeq: 1,
              values: { status: 'running' },
            },
          },
        },
      })

      await vi.waitFor(() => expect(tracker.list().items).toHaveLength(3))
      expect(tracker.list().items.map(i => [i.sessionId, i.sessionTitle, i.status]).sort()).toEqual([
        ['child-direct', 'Lint Worker', 'running'],
        ['member-prov', 'Build Agent', 'running'],
        ['parent-1', 'Release Coordinator', 'running'],
      ])
      expect(turnDiff.onTurnStarted).not.toHaveBeenCalled()

      // Parent finishes and is acknowledged while child-direct and member-prov are still working.
      manual.push({ type: 'projection', sessionId: 'parent-1', seq: 2, key: 'status', value: 'idle' })
      await vi.waitFor(() => {
        expect(tracker.list().items.find(i => i.sessionId === 'parent-1')?.status).toBe('completed_unread')
      })
      tracker.ackUnread(['harness:session:parent-1'])
      expect(tracker.list().digest.runningSessions).toBe(2)
      expect(tracker.observability().status).toBe('active')
      expect(tracker.observability().backends.harness.status).toBe('active')

      // Closing the last client $events stream must keep both control-running and roster-provisioning children.
      tracker.onHarnessEventStreamOpened()
      tracker.onHarnessEventStreamClosed()
      expect(tracker.list().items.map(i => [i.sessionId, i.status]).sort()).toEqual([
        ['child-direct', 'running'],
        ['member-prov', 'running'],
      ])

      // Provisioning finishes into idle `active` without starting a turn: cancel without bogus completed_unread.
      manual.push({
        type: 'projection',
        sessionId: 'parent-1',
        seq: 3,
        key: 'agentTeam',
        value: {
          members: [
            { id: 'member-prov', name: 'builder', description: 'Build Agent', phase: 'active' },
            { id: 'member-idle', name: 'reviewer', description: 'Review Agent', phase: 'active' },
          ],
        },
      })
      await vi.waitFor(() => expect(tracker.list().items.map(i => i.sessionId)).toEqual(['child-direct']))
      expect(tracker.list().digest.runningSessions).toBe(1)

      // Finishing and acking the last running child transitions confirmed Harness observability to idle.
      manual.push({ type: 'projection', sessionId: 'child-direct', seq: 4, key: 'status', value: 'idle' })
      await vi.waitFor(() => {
        expect(tracker.list().items.find(i => i.sessionId === 'child-direct')?.status).toBe('completed_unread')
      })
      tracker.ackUnread(['harness:session:child-direct'])
      expect(tracker.list().items).toEqual([])
      expect(tracker.observability().backends.harness).toMatchObject({
        observation: 'live',
        passiveSubscription: true,
        status: 'idle',
      })
      expect(tracker.observability().status).toBe('idle')
    } finally {
      await tracker.close()
    }
  })

  it('surfaces independent subagent and team member failures without resurrecting historical or acked failures', async () => {
    const manual = createManualEventStream()
    const gateway = createRealisticGateway({ controlStream: manual.stream })
    const digests: AttentionDigest[] = []
    const tracker = new HostAttentionTracker({
      localGateway: gateway.rootGateway,
      onDigest: digest => { digests.push(digest) },
      logger: silentLogger(),
      debounceMs: 20,
    })
    try {
      tracker.start('0.2.2')
      await vi.waitFor(() => expect(gateway.openedEndpoints).toHaveLength(1))

      // Historical failures present in the initial baseline must not create unread alerts.
      manual.push({
        type: 'baseline',
        value: {
          projections: {
            'parent-hist': {
              asOfSeq: 1,
              values: {
                status: 'idle',
                agentTeam: {
                  members: [
                    { id: 'old-member', description: 'Old Member', phase: 'failed', error: 'historical error' },
                    { id: 'member-1', description: 'Security Auditor', phase: 'active' },
                  ],
                },
              },
            },
            'old-child': { asOfSeq: 1, values: { turnState: 'failed' } },
          },
        },
      })
      await vi.waitFor(() => expect(tracker.observability().backends.harness.observation).toBe('live'))
      expect(tracker.list().items).toEqual([])

      // Team member fails independently while parent remains idle.
      manual.push({
        type: 'projection',
        sessionId: 'parent-hist',
        seq: 2,
        key: 'agentTeam',
        value: {
          members: [
            { id: 'old-member', description: 'Old Member', phase: 'failed', error: 'historical error' },
            { id: 'member-1', description: 'Security Auditor', phase: 'failed', error: 'sandbox denied' },
          ],
        },
      })
      await vi.waitFor(() => expect(tracker.list().items).toHaveLength(1))
      expect(tracker.list().items[0]).toMatchObject({
        sessionId: 'member-1',
        sessionTitle: 'Security Auditor',
        status: 'failed_unread',
        summary: 'sandbox denied',
      })
      const failDigest = digests.find(d => d.urgentKind === 'turn_failed')!
      expect(attentionDigestSchema.parse(failDigest)).toEqual(failDigest)
      expect(JSON.stringify(failDigest)).not.toContain('sandbox denied')

      // Acking member-1 must survive repeated projections carrying the same failed phase.
      tracker.ackUnread(['harness:session:member-1'])
      expect(tracker.list().items).toEqual([])
      manual.push({
        type: 'projection',
        sessionId: 'parent-hist',
        seq: 3,
        key: 'agentTeam',
        value: {
          members: [
            { id: 'old-member', description: 'Old Member', phase: 'failed', error: 'historical error' },
            { id: 'member-1', description: 'Security Auditor', phase: 'failed', error: 'sandbox denied' },
          ],
        },
      })
      await new Promise(resolve => setTimeout(resolve, 20))
      expect(tracker.list().items).toEqual([])

      // Retrying member-1 and failing again surfaces the new failure.
      manual.push({
        type: 'projection',
        sessionId: 'parent-hist',
        seq: 4,
        key: 'agentTeam',
        value: { members: [{ id: 'member-1', description: 'Security Auditor', phase: 'provisioning' }] },
      })
      await vi.waitFor(() => expect(tracker.list().items[0]?.status).toBe('running'))
      manual.push({
        type: 'projection',
        sessionId: 'parent-hist',
        seq: 5,
        key: 'agentTeam',
        value: { members: [{ id: 'member-1', description: 'Security Auditor', phase: 'failed', error: 'retry failed' }] },
      })
      await vi.waitFor(() => expect(tracker.list().items[0]).toMatchObject({
        sessionId: 'member-1',
        status: 'failed_unread',
        summary: 'retry failed',
      }))
      tracker.ackUnread(['harness:session:member-1'])

      // A fast-failing child projection without a prior `running` frame surfaces once and does not resurrect after ack.
      manual.push({ type: 'projection', sessionId: 'child-fast-fail', seq: 6, key: 'turnState', value: 'failed' })
      await vi.waitFor(() => expect(tracker.list().items).toMatchObject([
        { sessionId: 'child-fast-fail', status: 'failed_unread' },
      ]))
      tracker.ackUnread(['harness:session:child-fast-fail'])
      manual.push({ type: 'projection', sessionId: 'child-fast-fail', seq: 7, key: 'turnState', value: 'failed' })
      await new Promise(resolve => setTimeout(resolve, 20))
      expect(tracker.list().items).toEqual([])

      // A child started via live $events settles to failed_unread when session/control reports failed, and ignores trailing idle.
      tracker.onHarnessEventStreamOpened()
      tracker.observeHarnessEventFrame({ type: 'emit', event: 'api-session/status', args: ['child-live', true] })
      expect(tracker.list().items).toMatchObject([{ sessionId: 'child-live', status: 'running' }])
      manual.push({ type: 'projection', sessionId: 'child-live', seq: 8, key: 'status', value: 'failed' })
      await vi.waitFor(() => expect(tracker.list().items).toMatchObject([
        { sessionId: 'child-live', status: 'failed_unread' },
      ]))
      manual.push({ type: 'projection', sessionId: 'child-live', seq: 9, key: 'status', value: 'idle' })
      await new Promise(resolve => setTimeout(resolve, 20))
      expect(tracker.list().items).toMatchObject([{ sessionId: 'child-live', status: 'failed_unread' }])
    } finally {
      await tracker.close()
    }
  })

  it('recovers completed, cleared-turnState, failed, and answered-question states across an offline control reconnect', async () => {
    const stream1 = createManualEventStream()
    const stream2 = createManualEventStream()
    let opens = 0
    const observerPeer: LocalTypertGateway = {
      supportsCarrier: true,
      invoke: vi.fn(),
      dispatch: vi.fn(),
      open: vi.fn(async () => {
        opens += 1
        return opens === 1 ? stream1.stream : stream2.stream
      }),
      failure: error => ({ code: (error as { code?: string }).code ?? 'internal', message: 'fail', details: {} }),
      dispose: vi.fn(async () => undefined),
    }
    const rootGateway: LocalTypertGateway = {
      supportsCarrier: true,
      invoke: vi.fn(),
      dispatch: vi.fn(),
      open: vi.fn(),
      failure: () => ({ code: 'internal', message: 'fail', details: {} }),
      createPeer: () => observerPeer,
    }
    let now = 10_000
    const tracker = new HostAttentionTracker({
      localGateway: rootGateway,
      logger: silentLogger(),
      now: () => now,
      observerBackoffMs: [10],
      debounceMs: 20,
    })
    try {
      tracker.start('0.2.2')
      await vi.waitFor(() => expect(opens).toBe(1))

      stream1.push({
        type: 'baseline',
        value: {
          projections: {
            'parent-off': {
              asOfSeq: 1,
              values: {
                title: 'Offline Parent',
                status: 'running',
                agentTeam: {
                  members: [{ id: 'member-off', description: 'Offline Worker', phase: 'provisioning' }],
                },
                userQuestions: {
                  active: [{ callId: 'q-answered', state: 'open', questions: [{ question: 'Proceed?' }] }],
                  settled: [],
                },
              },
            },
            'child-cleared': { asOfSeq: 1, values: { title: 'Cleared Child', turnState: 'running' } },
            'child-fail': { asOfSeq: 1, values: { title: 'Failing Child', status: 'idle' } },
            'old-fail': { asOfSeq: 1, values: { turnState: 'failed' } },
          },
        },
      })
      await vi.waitFor(() => expect(tracker.observability().backends.harness.observation).toBe('live'))
      expect(tracker.list().items.map(i => [i.id, i.status]).sort()).toEqual([
        ['harness:question:parent-off:q-answered', 'waiting_question'],
        ['harness:session:child-cleared', 'running'],
        ['harness:session:member-off', 'running'],
        ['harness:session:parent-off', 'running'],
      ])

      // Simulate control stream drop while tasks finish/fail and another client answers the question.
      stream1.end()
      await vi.waitFor(() => expect(tracker.observability().backends.harness).toMatchObject({
        observation: 'connecting',
        reason: 'reconnecting',
      }))
      await vi.waitFor(() => expect(opens).toBe(2))

      now += 20_000
      stream2.push({
        type: 'baseline',
        value: {
          projections: {
            'parent-off': {
              asOfSeq: 2,
              values: {
                title: 'Offline Parent',
                status: 'idle',
                agentTeam: {
                  members: [{ id: 'member-off', description: 'Offline Worker', phase: 'failed', error: 'timed out' }],
                },
                userQuestions: { active: [], settled: [{ callId: 'q-answered' }] },
              },
            },
            // turnState cleared on completion while session remains present in baseline
            'child-cleared': { asOfSeq: 2, values: { title: 'Cleared Child' } },
            'child-fail': { asOfSeq: 2, values: { title: 'Failing Child', turnState: 'failed' } },
            'old-fail': { asOfSeq: 2, values: { turnState: 'failed' } },
          },
        },
      })

      await vi.waitFor(() => expect(tracker.observability().backends.harness.observation).toBe('live'))
      expect(tracker.list().items.map(i => [i.sessionId, i.status, i.summary]).sort()).toEqual([
        ['child-cleared', 'completed_unread', undefined],
        ['child-fail', 'failed_unread', undefined],
        ['member-off', 'failed_unread', 'timed out'],
        ['parent-off', 'completed_unread', undefined],
      ])
      // Answered question is gone and will not reappear for a reconnecting follower.
      const followEvents: AttentionFollowEvent[] = []
      const initial = tracker.follow('reconnected-client', async event => { followEvents.push(event) })
      expect(initial.items.some(i => i.status === 'waiting_question')).toBe(false)
      expect(initial.digest.runningSessions).toBe(0)
      expect(initial.digest.pendingQuestions).toBe(0)
      await vi.waitFor(() => expect(followEvents[0]?.type).toBe('snapshot'))
    } finally {
      await tracker.close()
    }
  })

  it('distinguishes unknown from confirmed idle when passive status subscription is missing, reconnecting, or degraded', async () => {
    // 1. Not started -> unknown across all backends
    const unstarted = new HostAttentionTracker({ logger: silentLogger() })
    expect(unstarted.observability()).toMatchObject({
      status: 'unknown',
      backends: {
        harness: { observation: 'unavailable', passiveSubscription: false, status: 'unknown', reason: 'not_started' },
        'ds-bot': { observation: 'unavailable', passiveSubscription: false, status: 'unknown', reason: 'not_started' },
        codex: { observation: 'unavailable', passiveSubscription: false, status: 'unknown', reason: 'unsupported' },
        acp: { observation: 'unavailable', passiveSubscription: false, status: 'unknown', reason: 'unsupported' },
      },
    })
    await unstarted.close()

    // 2. Unsupported Harness version -> unknown even when 0 items, active while $events item exists, back to unknown when cleared
    const legacyGateway = createRealisticGateway()
    const legacy = new HostAttentionTracker({ localGateway: legacyGateway.rootGateway, logger: silentLogger() })
    legacy.start('0.1.7')
    expect(legacy.observability().status).toBe('unknown')
    expect(legacy.observability().backends.harness).toMatchObject({
      observation: 'unavailable',
      passiveSubscription: false,
      status: 'unknown',
      reason: 'unsupported_version',
    })
    legacy.observeHarnessEventFrame({ type: 'emit', event: 'api-session/status', args: ['s1', true] })
    expect(legacy.observability().status).toBe('active')
    expect(legacy.observability().backends.harness.status).toBe('active')
    legacy.onSessionCancelled('harness', 's1')
    expect(legacy.observability().status).toBe('unknown')
    expect(legacy.observability().backends.harness.status).toBe('unknown')
    await legacy.close()

    // 3. No carrier & missing observer peer -> unknown with explicit reason
    const noCarrier = new HostAttentionTracker({
      localGateway: { ...legacyGateway.rootGateway, supportsCarrier: false },
      logger: silentLogger(),
    })
    noCarrier.start('0.2.2')
    expect(noCarrier.observability().backends.harness).toMatchObject({ status: 'unknown', reason: 'no_carrier' })
    await noCarrier.close()

    const noPeer = new HostAttentionTracker({
      localGateway: { ...legacyGateway.rootGateway, createPeer: () => undefined },
      logger: silentLogger(),
    })
    noPeer.start('0.2.2')
    expect(noPeer.observability().backends.harness).toMatchObject({ status: 'unknown', reason: 'no_observer_peer' })
    await noPeer.close()

    // 4. Terminal session/control error -> unknown (terminal_error)
    const terminalGateway = createRealisticGateway()
    const terminal = new HostAttentionTracker({ localGateway: terminalGateway.rootGateway, logger: silentLogger() })
    terminal.start('0.2.2')
    await vi.waitFor(() => expect(terminal.observability().backends.harness.reason).toBe('terminal_error'))
    expect(terminal.observability().status).toBe('unknown')
    expect(terminal.observability().backends.harness).toMatchObject({
      observation: 'unavailable',
      passiveSubscription: false,
      status: 'unknown',
      reason: 'terminal_error',
    })
    await terminal.close()

    // 5. Live transitions: awaiting_baseline (unknown) -> baseline (idle) -> reconnecting (unknown) -> re-synced (idle) -> closed (unknown)
    const s1 = createManualEventStream()
    const s2 = createManualEventStream()
    const botFeed = createManualEventStream()
    let controlOpens = 0
    const peer: LocalTypertGateway = {
      supportsCarrier: true,
      invoke: vi.fn(),
      dispatch: vi.fn(async (endpoint, payload) => {
        if (endpoint === 'dsBot/call') {
          const ep = (payload as { args?: { endpoint?: string } }).args?.endpoint
          if (ep === 'hello') return { ok: true as const, value: { ok: true, value: { api: 1 } } }
          if (ep === 'state') return { ok: true as const, value: { ok: true, value: { revision: 1, liveKey: 'k1', work: { bots: {}, rooms: {} } } } }
        }
        return { ok: true as const, value: undefined }
      }),
      open: vi.fn(async endpoint => {
        if (endpoint === 'session/control') {
          controlOpens += 1
          return controlOpens === 1 ? s1.stream : s2.stream
        }
        if (endpoint === 'dsBot/feed') return botFeed.stream
        throw Object.assign(new Error('not found'), { code: 'gateway/not-found' })
      }),
      failure: error => ({ code: (error as { code?: string }).code ?? 'internal', message: 'fail', details: {} }),
      dispose: vi.fn(async () => undefined),
    }
    const root: LocalTypertGateway = {
      supportsCarrier: true,
      invoke: vi.fn(),
      dispatch: vi.fn(),
      open: vi.fn(),
      failure: () => ({ code: 'internal', message: 'fail', details: {} }),
      createPeer: () => peer,
    }
    const liveTracker = new HostAttentionTracker({
      localGateway: root,
      logger: silentLogger(),
      observerBackoffMs: [10],
    })
    liveTracker.start('0.2.2')
    expect(liveTracker.observability().status).toBe('unknown')
    expect(liveTracker.observability().backends.harness).toMatchObject({
      observation: 'connecting',
      passiveSubscription: true,
      status: 'unknown',
      reason: 'awaiting_baseline',
    })

    s1.push({ type: 'baseline', value: { projections: {} } })
    await vi.waitFor(() => expect(liveTracker.observability().status).toBe('idle'))
    expect(liveTracker.observability().backends.harness).toMatchObject({
      observation: 'live',
      passiveSubscription: true,
      status: 'idle',
    })
    expect(liveTracker.observability().backends.codex.status).toBe('unknown')
    expect(liveTracker.observability().backends.acp.status).toBe('unknown')

    // Starting dsBot/feed keeps overall unknown while ds-bot sync is connecting, then confirmed idle once synced.
    liveTracker.startBotFeed()
    expect(liveTracker.observability().backends['ds-bot'].observation).toBe('connecting')
    expect(liveTracker.observability().status).toBe('unknown')
    await vi.waitFor(() => expect(liveTracker.observability().backends['ds-bot']).toMatchObject({
      observation: 'live',
      passiveSubscription: true,
      status: 'idle',
    }))
    expect(liveTracker.observability().status).toBe('idle')

    // Transient Harness control disconnect downgrades overall from idle back to unknown until reconnect baseline arrives.
    s1.end()
    await vi.waitFor(() => expect(liveTracker.observability().backends.harness).toMatchObject({
      observation: 'connecting',
      status: 'unknown',
      reason: 'reconnecting',
    }))
    expect(liveTracker.observability().status).toBe('unknown')

    await vi.waitFor(() => expect(controlOpens).toBe(2))
    s2.push({ type: 'baseline', value: { projections: {} } })
    await vi.waitFor(() => expect(liveTracker.observability().status).toBe('idle'))

    await liveTracker.close()
    expect(liveTracker.observability()).toMatchObject({
      status: 'unknown',
      backends: {
        harness: { observation: 'unavailable', status: 'unknown', reason: 'closed' },
        'ds-bot': { observation: 'unavailable', status: 'unknown', reason: 'closed' },
      },
    })
  })

  it('deduplicates cross-source child failures after ack and clears stale failure history when reconnect baseline drops the field', async () => {
    const stream1 = createManualEventStream()
    const stream2 = createManualEventStream()
    let opens = 0
    const peer: LocalTypertGateway = {
      supportsCarrier: true,
      invoke: vi.fn(),
      dispatch: vi.fn(),
      open: vi.fn(async () => {
        opens += 1
        return opens === 1 ? stream1.stream : stream2.stream
      }),
      failure: error => ({ code: (error as { code?: string }).code ?? 'internal', message: 'fail', details: {} }),
      dispose: vi.fn(async () => undefined),
    }
    const root: LocalTypertGateway = {
      supportsCarrier: true,
      invoke: vi.fn(),
      dispatch: vi.fn(),
      open: vi.fn(),
      failure: () => ({ code: 'internal', message: 'fail', details: {} }),
      createPeer: () => peer,
    }
    const tracker = new HostAttentionTracker({
      localGateway: root,
      logger: silentLogger(),
      observerBackoffMs: [10],
      debounceMs: 20,
    })
    try {
      tracker.start('0.2.2')
      await vi.waitFor(() => expect(opens).toBe(1))
      stream1.push({
        type: 'baseline',
        value: {
          projections: {
            'parent-1': { asOfSeq: 1, values: { status: 'idle' } },
            'hist-fail': { asOfSeq: 1, values: { turnState: 'failed' } },
          },
        },
      })
      await vi.waitFor(() => expect(tracker.observability().backends.harness.observation).toBe('live'))
      expect(tracker.list().items).toEqual([])

      // Child reports status=failed -> user ACKs -> parent roster reports the same failure -> must NOT resurrect.
      stream1.push({ type: 'projection', sessionId: 'child-1', seq: 2, key: 'status', value: 'failed' })
      await vi.waitFor(() => expect(tracker.list().items).toMatchObject([{ sessionId: 'child-1', status: 'failed_unread' }]))
      tracker.ackUnread(['harness:session:child-1'])
      expect(tracker.list().items).toEqual([])

      stream1.push({
        type: 'projection',
        sessionId: 'parent-1',
        seq: 3,
        key: 'subagentCatalog',
        value: [{ id: 'child-1', mode: 'one-shot', label: 'Worker 1', phase: 'failed', error: 'boom' }],
      })
      await new Promise(resolve => setTimeout(resolve, 20))
      expect(tracker.list().items).toEqual([])

      // Reverse order: parent roster reports failure -> user ACKs -> child status=failed -> must NOT resurrect.
      stream1.push({
        type: 'projection',
        sessionId: 'parent-1',
        seq: 4,
        key: 'agentTeam',
        value: { members: [{ id: 'child-2', description: 'Worker 2', phase: 'failed', error: 'denied' }] },
      })
      await vi.waitFor(() => expect(tracker.list().items).toMatchObject([{ sessionId: 'child-2', status: 'failed_unread' }]))
      tracker.ackUnread(['harness:session:child-2'])
      stream1.push({ type: 'projection', sessionId: 'child-2', seq: 5, key: 'turnState', value: 'failed' })
      await new Promise(resolve => setTimeout(resolve, 20))
      expect(tracker.list().items).toEqual([])

      // Starting a new turn resets failure dedup so a new failure IS reported.
      stream1.push({ type: 'projection', sessionId: 'child-1', seq: 6, key: 'status', value: 'running' })
      await vi.waitFor(() => expect(tracker.list().items).toMatchObject([{ sessionId: 'child-1', status: 'running' }]))
      stream1.push({
        type: 'projection',
        sessionId: 'parent-1',
        seq: 7,
        key: 'subagentCatalog',
        value: [{ id: 'child-1', mode: 'one-shot', label: 'Worker 1', phase: 'failed', error: 'second fail' }],
      })
      await vi.waitFor(() => expect(tracker.list().items).toMatchObject([
        { sessionId: 'child-1', status: 'failed_unread', summary: 'second fail' },
      ]))
      tracker.ackUnread(['harness:session:child-1'])

      // Reconnect baseline drops `turnState` from `hist-fail` -> next fast-fail MUST surface a new failed_unread.
      stream1.end()
      await vi.waitFor(() => expect(opens).toBe(2))
      stream2.push({
        type: 'baseline',
        value: {
          projections: {
            'parent-1': { asOfSeq: 8, values: { status: 'idle' } },
            'hist-fail': { asOfSeq: 8, values: { title: 'Recovered Session' } },
          },
        },
      })
      await vi.waitFor(() => expect(tracker.observability().backends.harness.observation).toBe('live'))
      expect(tracker.list().items).toEqual([])

      stream2.push({ type: 'projection', sessionId: 'hist-fail', seq: 9, key: 'turnState', value: 'failed' })
      await vi.waitFor(() => expect(tracker.list().items).toMatchObject([
        { sessionId: 'hist-fail', sessionTitle: 'Recovered Session', status: 'failed_unread' },
      ]))
    } finally {
      await tracker.close()
    }
  })

  it('tracks $events roster lifecycle transitions and retains running state until all overlapping roster sources release it', async () => {
    const controlStream = createManualEventStream()
    const gateway = createRealisticGateway({ controlStream: controlStream.stream })
    const tracker = new HostAttentionTracker({
      localGateway: gateway.rootGateway,
      logger: silentLogger(),
      debounceMs: 20,
    })
    try {
      tracker.start('0.2.2')
      await vi.waitFor(() => expect(gateway.openedEndpoints).toHaveLength(1))
      controlStream.push({ type: 'baseline', value: { projections: {} } })
      await vi.waitFor(() => expect(tracker.observability().backends.harness.observation).toBe('live'))

      // $events-only roster: running -> completed finishes into completed_unread; provisioning -> active cancels cleanly.
      tracker.onHarnessEventStreamOpened()
      tracker.observeHarnessEventFrame({
        type: 'emit',
        event: 'api-session/updated',
        args: [{
          sessionId: 'p-ev',
          running: false,
          projections: {
            values: {
              subagentCatalog: [{ id: 'c-ev-run', mode: 'one-shot', label: 'Event Child', phase: 'running' }],
              agentTeam: { members: [{ id: 'c-ev-prov', description: 'Event Member', phase: 'provisioning' }] },
            },
          },
        }],
      })
      expect(tracker.list().items.map(i => [i.sessionId, i.status]).sort()).toEqual([
        ['c-ev-prov', 'running'],
        ['c-ev-run', 'running'],
      ])

      tracker.observeHarnessEventFrame({
        type: 'emit',
        event: 'api-session/updated',
        args: [{
          sessionId: 'p-ev',
          running: false,
          projections: {
            values: {
              subagentCatalog: [{ id: 'c-ev-run', mode: 'one-shot', label: 'Event Child', phase: 'completed' }],
              agentTeam: { members: [{ id: 'c-ev-prov', description: 'Event Member', phase: 'active' }] },
            },
          },
        }],
      })
      expect(tracker.list().items.map(i => [i.sessionId, i.status])).toEqual([
        ['c-ev-run', 'completed_unread'],
      ])
      tracker.ackUnread(['harness:session:c-ev-run'])

      // Two overlapping roster sources (subagentCatalog + agentTeam) hold the same child: releasing only one keeps it running.
      controlStream.push({
        type: 'projection',
        sessionId: 'p-shared',
        seq: 1,
        changes: [
          { key: 'subagentCatalog', val: [{ id: 'c-shared', mode: 'one-shot', label: 'Shared Child', phase: 'running' }] },
          { key: 'agentTeam', val: { members: [{ id: 'c-shared', description: 'Shared Child', phase: 'provisioning' }] } },
        ],
      })
      await vi.waitFor(() => expect(tracker.list().items).toMatchObject([{ sessionId: 'c-shared', status: 'running' }]))

      // First source releases c-shared -> must remain running because agentTeam still holds provisioning.
      controlStream.push({
        type: 'projection',
        sessionId: 'p-shared',
        seq: 2,
        key: 'subagentCatalog',
        value: [{ id: 'c-shared', mode: 'one-shot', label: 'Shared Child', phase: 'completed' }],
      })
      await new Promise(resolve => setTimeout(resolve, 20))
      expect(tracker.list().items).toMatchObject([{ sessionId: 'c-shared', status: 'running' }])

      // Second source releases c-shared -> now cleanly cancelled.
      controlStream.push({
        type: 'projection',
        sessionId: 'p-shared',
        seq: 3,
        key: 'agentTeam',
        value: { members: [{ id: 'c-shared', description: 'Shared Child', phase: 'active' }] },
      })
      await vi.waitFor(() => expect(tracker.list().items).toEqual([]))

      // $events-only running roster item is purged when the last $events stream closes.
      tracker.observeHarnessEventFrame({
        type: 'emit',
        event: 'api-session/updated',
        args: [{
          sessionId: 'p-ev',
          running: false,
          projections: {
            values: {
              subagentCatalog: [{ id: 'c-ev-transient', mode: 'one-shot', label: 'Transient', phase: 'running' }],
            },
          },
        }],
      })
      expect(tracker.list().items).toMatchObject([{ sessionId: 'c-ev-transient', status: 'running' }])
      tracker.onHarnessEventStreamClosed()
      expect(tracker.list().items).toEqual([])
    } finally {
      await tracker.close()
    }
  })

  it('never marks DS-Bot live when feed disconnects before state sync fires, and keeps overall unknown on DS-Bot terminal_error', async () => {
    const controlStream = createManualEventStream()
    const feed1 = createManualEventStream()
    const feed2 = createManualEventStream()
    let feedOpens = 0
    let stateCalls = 0
    let failSecondFeed = false

    const peer: LocalTypertGateway = {
      supportsCarrier: true,
      invoke: vi.fn(),
      dispatch: vi.fn(async (endpoint, payload) => {
        if (endpoint === 'dsBot/call') {
          const ep = (payload as { args?: { endpoint?: string } }).args?.endpoint
          if (ep === 'hello') return { ok: true as const, value: { ok: true, value: { api: 1 } } }
          if (ep === 'state') {
            stateCalls += 1
            return { ok: true as const, value: { ok: true, value: { revision: stateCalls, liveKey: `k${stateCalls}`, work: { bots: {}, rooms: {} } } } }
          }
        }
        return { ok: true as const, value: undefined }
      }),
      open: vi.fn(async endpoint => {
        if (endpoint === 'session/control') return controlStream.stream
        if (endpoint === 'dsBot/feed') {
          feedOpens += 1
          if (feedOpens === 1) return feed1.stream
          if (failSecondFeed) {
            throw Object.assign(new Error('forbidden'), { code: 'gateway/interactions-forbidden' })
          }
          return feed2.stream
        }
        throw Object.assign(new Error('not found'), { code: 'gateway/not-found' })
      }),
      failure: error => ({ code: (error as { code?: string }).code ?? 'internal', message: 'fail', details: {} }),
      dispose: vi.fn(async () => undefined),
    }
    const root: LocalTypertGateway = {
      supportsCarrier: true,
      invoke: vi.fn(),
      dispatch: vi.fn(),
      open: vi.fn(),
      failure: () => ({ code: 'internal', message: 'fail', details: {} }),
      createPeer: () => peer,
    }

    // Use a long backoff so the 150ms state sync timer would have fired during reconnect if not cancelled!
    const tracker = new HostAttentionTracker({
      localGateway: root,
      logger: silentLogger(),
      observerBackoffMs: [400],
    })
    try {
      tracker.start('0.2.2')
      controlStream.push({ type: 'baseline', value: { projections: {} } })
      await vi.waitFor(() => expect(tracker.observability().backends.harness.observation).toBe('live'))

      tracker.startBotFeed()
      await vi.waitFor(() => expect(feedOpens).toBe(1))

      // Drop feed1 immediately before the 150ms state sync timer fires.
      failSecondFeed = true
      feed1.end()
      await vi.waitFor(() => expect(tracker.observability().backends['ds-bot']).toMatchObject({
        observation: 'connecting',
        reason: 'reconnecting',
      }))

      // Wait past the 150ms timer window: stale timer must NOT dispatch state sync or flip ds-bot to live!
      await new Promise(resolve => setTimeout(resolve, 220))
      expect(stateCalls).toBe(0)
      expect(tracker.observability().backends['ds-bot']).toMatchObject({
        observation: 'connecting',
        status: 'unknown',
        reason: 'reconnecting',
      })
      expect(tracker.observability().status).toBe('unknown')

      // When feed2 fails terminally after DS-Bot hello had succeeded, overall must stay unknown (never idle).
      await vi.waitFor(() => expect(tracker.observability().backends['ds-bot']).toMatchObject({
        observation: 'unavailable',
        status: 'unknown',
        reason: 'terminal_error',
      }), { timeout: 2000 })
      expect(tracker.observability().backends.harness.status).toBe('idle')
      expect(tracker.observability().status).toBe('unknown')
    } finally {
      await tracker.close()
    }

    // Contrast: a plain Harness Host without DS-Bot installed (`hello` -> gateway/not-found -> reason: unsupported) still reports idle.
    const plainControl = createManualEventStream()
    const plainPeer: LocalTypertGateway = {
      supportsCarrier: true,
      invoke: vi.fn(),
      dispatch: vi.fn(async endpoint => {
        if (endpoint === 'dsBot/call') {
          return { ok: false as const, error: { code: 'gateway/not-found', message: 'not found', details: {} } }
        }
        return { ok: true as const, value: undefined }
      }),
      open: vi.fn(async endpoint => {
        if (endpoint === 'session/control') return plainControl.stream
        throw Object.assign(new Error('not found'), { code: 'gateway/not-found' })
      }),
      failure: error => ({ code: (error as { code?: string }).code ?? 'internal', message: 'fail', details: {} }),
      dispose: vi.fn(async () => undefined),
    }
    const plainTracker = new HostAttentionTracker({
      localGateway: { ...root, createPeer: () => plainPeer },
      logger: silentLogger(),
    })
    try {
      plainTracker.start('0.2.2')
      plainTracker.startBotFeed()
      plainControl.push({ type: 'baseline', value: { projections: {} } })
      await vi.waitFor(() => expect(plainTracker.observability().backends['ds-bot']).toMatchObject({
        observation: 'unavailable',
        status: 'unknown',
        reason: 'unsupported',
      }))
      await vi.waitFor(() => expect(plainTracker.observability().backends.harness.status).toBe('idle'))
      expect(plainTracker.observability().status).toBe('idle')
    } finally {
      await plainTracker.close()
    }
  })

  it('preserves failure deduplication when a failed child is removed from its parent roster after ack', async () => {
    const controlStream = createManualEventStream()
    const gateway = createRealisticGateway({ controlStream: controlStream.stream })
    const tracker = new HostAttentionTracker({
      localGateway: gateway.rootGateway,
      logger: silentLogger(),
      debounceMs: 20,
    })
    try {
      tracker.start('0.2.2')
      await vi.waitFor(() => expect(gateway.openedEndpoints).toHaveLength(1))
      controlStream.push({ type: 'baseline', value: { projections: { 'parent-1': { asOfSeq: 1, values: { status: 'idle' } } } } })
      await vi.waitFor(() => expect(tracker.observability().backends.harness.observation).toBe('live'))

      // Roster reports child-1 running, then child-1 fails and is acknowledged.
      controlStream.push({
        type: 'projection',
        sessionId: 'parent-1',
        seq: 2,
        key: 'subagentCatalog',
        value: [{ id: 'child-1', mode: 'one-shot', label: 'Worker 1', phase: 'running' }],
      })
      await vi.waitFor(() => expect(tracker.list().items).toMatchObject([{ sessionId: 'child-1', status: 'running' }]))

      controlStream.push({ type: 'projection', sessionId: 'child-1', seq: 3, key: 'status', value: 'failed' })
      await vi.waitFor(() => expect(tracker.list().items).toMatchObject([{ sessionId: 'child-1', status: 'failed_unread' }]))
      tracker.ackUnread(['harness:session:child-1'])
      expect(tracker.list().items).toEqual([])

      // Parent clears its roster (invoking cancellation cleanup) and a repeated failed projection arrives: must NOT resurrect!
      controlStream.push({ type: 'projection', sessionId: 'parent-1', seq: 4, key: 'subagentCatalog', value: [] })
      controlStream.push({ type: 'projection', sessionId: 'child-1', seq: 5, key: 'status', value: 'failed' })
      await new Promise(resolve => setTimeout(resolve, 25))
      expect(tracker.list().items).toEqual([])
    } finally {
      await tracker.close()
    }
  })

  it('does not let a slow in-flight DS-Bot state RPC from a previous attempt block reconnect sync', async () => {
    const controlStream = createManualEventStream()
    const feed1 = createManualEventStream()
    const feed2 = createManualEventStream()
    let feedOpens = 0
    let stateCalls = 0
    let releaseFirstStateRpc: (() => void) | undefined
    const firstStateDispatched = new Promise<void>(resolve => {
      releaseFirstStateRpc = resolve
    })
    let finishFirstStateRpc: (() => void) | undefined
    const firstStateGate = new Promise<void>(resolve => {
      finishFirstStateRpc = resolve
    })

    const peer: LocalTypertGateway = {
      supportsCarrier: true,
      invoke: vi.fn(),
      dispatch: vi.fn(async (endpoint, payload) => {
        if (endpoint === 'dsBot/call') {
          const ep = (payload as { args?: { endpoint?: string } }).args?.endpoint
          if (ep === 'hello') return { ok: true as const, value: { ok: true, value: { api: 1 } } }
          if (ep === 'state') {
            stateCalls += 1
            const callNum = stateCalls
            if (callNum === 1) {
              releaseFirstStateRpc?.()
              // Intentionally hang across disconnect/reconnect without rejecting on signal.
              await firstStateGate
              return { ok: true as const, value: { ok: true, value: { revision: 1, liveKey: 'stale', work: { bots: { b1: { active: true } }, rooms: {} } } } }
            }
            return { ok: true as const, value: { ok: true, value: { revision: 2, liveKey: 'fresh', work: { bots: {}, rooms: {} } } } }
          }
        }
        return { ok: true as const, value: undefined }
      }),
      open: vi.fn(async endpoint => {
        if (endpoint === 'session/control') return controlStream.stream
        if (endpoint === 'dsBot/feed') {
          feedOpens += 1
          return feedOpens === 1 ? feed1.stream : feed2.stream
        }
        throw Object.assign(new Error('not found'), { code: 'gateway/not-found' })
      }),
      failure: error => ({ code: (error as { code?: string }).code ?? 'internal', message: 'fail', details: {} }),
      dispose: vi.fn(async () => undefined),
    }
    const root: LocalTypertGateway = {
      supportsCarrier: true,
      invoke: vi.fn(),
      dispatch: vi.fn(),
      open: vi.fn(),
      failure: () => ({ code: 'internal', message: 'fail', details: {} }),
      createPeer: () => peer,
    }

    const tracker = new HostAttentionTracker({
      localGateway: root,
      logger: silentLogger(),
      observerBackoffMs: [10],
    })
    try {
      tracker.start('0.2.2')
      controlStream.push({ type: 'baseline', value: { projections: {} } })
      await vi.waitFor(() => expect(tracker.observability().backends.harness.observation).toBe('live'))

      tracker.startBotFeed()
      await firstStateDispatched
      expect(stateCalls).toBe(1)

      // Drop feed1 while attempt #1's state RPC is still pending, then reconnect feed2 quickly.
      feed1.end()
      await vi.waitFor(() => expect(feedOpens).toBe(2))

      // Attempt #2's 150ms timer must NOT be blocked by attempt #1's still-in-flight RPC!
      await vi.waitFor(() => expect(stateCalls).toBe(2), { timeout: 1000 })
      await vi.waitFor(() => expect(tracker.observability().backends['ds-bot']).toMatchObject({
        observation: 'live',
        status: 'idle',
      }))
      expect(tracker.observability().status).toBe('idle')

      // Letting attempt #1's stale RPC resolve afterwards must NOT inject stale bot work or disrupt attempt #2.
      finishFirstStateRpc?.()
      await new Promise(resolve => setTimeout(resolve, 25))
      expect(tracker.list().items).toEqual([])
      expect(tracker.observability().backends['ds-bot']).toMatchObject({
        observation: 'live',
        status: 'idle',
      })
      expect(tracker.observability().status).toBe('idle')
    } finally {
      finishFirstStateRpc?.()
      await tracker.close()
    }
  })
})
