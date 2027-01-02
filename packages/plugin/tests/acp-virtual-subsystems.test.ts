import { describe, expect, it, vi } from 'vitest'
import { AcpVirtualHarness, type AcpClientLike } from '../src/acp/virtual-harness.js'
import { isNativeEventEntry, normalizeNativeEventEntry } from '../src/acp/virtual-history.js'
import { parsePromptContent } from '../src/acp/virtual-prompt-commands.js'
import {
  ACP_VIRTUAL_RPC_HANDLERS,
  isAllowedHostCarrierDispatch,
  isAllowedHostCarrierOpen,
} from '../src/acp/virtual-rpc-router.js'
import { AcpSessionHistoryCache } from '../src/session-history-cache.js'

function createFakeClient(): AcpClientLike & {
  createSession: ReturnType<typeof vi.fn>
  listSessions: ReturnType<typeof vi.fn>
  prompt: ReturnType<typeof vi.fn>
  cancel: ReturnType<typeof vi.fn>
  listDirectory: ReturnType<typeof vi.fn>
  openStream: ReturnType<typeof vi.fn>
  respond: ReturnType<typeof vi.fn>
} {
  return {
    createSession: vi.fn(async (cwd: string) => ({ sessionId: 'acp_1', cwd })),
    listSessions: vi.fn(async () => []),
    prompt: vi.fn(async () => ({})),
    cancel: vi.fn(async () => ({})),
    listDirectory: vi.fn(async (path: string) => ({
      path,
      home: path,
      crumbs: [{ name: 'repo', path, hidden: false }],
      entries: [],
      truncated: false,
    })),
    openStream: vi.fn(async () => ({ close: async () => undefined })),
    respond: vi.fn(async () => ({})),
  }
}

describe('ACP virtual subsystems', () => {
  describe('virtual-rpc-router allowlists and fail-closed dispatch', () => {
    it('enforces host-carrier dispatch and open allowlists', () => {
      expect(isAllowedHostCarrierDispatch('settings/get')).toBe(true)
      expect(isAllowedHostCarrierDispatch('pluginInventory/list')).toBe(true)
      expect(isAllowedHostCarrierDispatch('speech/transcribe')).toBe(true)
      expect(isAllowedHostCarrierDispatch('workspace/list')).toBe(false)
      expect(isAllowedHostCarrierDispatch('session/prompt')).toBe(false)
      expect(isAllowedHostCarrierDispatch('internal/secret')).toBe(false)

      expect(isAllowedHostCarrierOpen('remoteAccess/follow')).toBe(true)
      expect(isAllowedHostCarrierOpen('speech/follow')).toBe(true)
      expect(isAllowedHostCarrierOpen('account/follow')).toBe(true)
      expect(isAllowedHostCarrierOpen('settings/follow')).toBe(true)
      expect(isAllowedHostCarrierOpen('session/follow')).toBe(false)
      expect(isAllowedHostCarrierOpen('internal/stream')).toBe(false)
    })

    it('fails closed on Object.prototype keys and unknown endpoints without invoking hostCarrier', async () => {
      const hostCarrier = {
        invoke: vi.fn(async () => undefined),
        dispatch: vi.fn(async () => ({ ok: true as const, value: 'forwarded' })),
        open: vi.fn(async () => (async function* () {})()),
      }
      const harness = new AcpVirtualHarness(createFakeClient(), { deviceId: 'host', name: 'Host' }, 'cursor', hostCarrier)
      const signal = new AbortController().signal
      try {
        for (const key of ['toString', 'constructor', '__proto__', 'valueOf', 'hasOwnProperty', 'unknown/method']) {
          const result = await harness.dispatch(key, { args: {} }, signal)
          expect(result).toMatchObject({ ok: false, error: { code: 'method-not-found' } })
        }
        expect(hostCarrier.dispatch).not.toHaveBeenCalled()

        // Allowlisted host-carrier endpoint still forwards.
        const forwarded = await harness.dispatch('settings/get', { args: {} }, signal)
        expect(forwarded).toEqual({ ok: true, value: 'forwarded' })
        expect(hostCarrier.dispatch).toHaveBeenCalledTimes(1)
        expect(Object.isFrozen(ACP_VIRTUAL_RPC_HANDLERS)).toBe(true)
      } finally {
        await harness.close()
      }
    })
  })

  describe('virtual-history native event validation and hydration', () => {
    it('validates finite seq/time and normalizes null/missing/non-finite event times to 0', () => {
      const valid = {
        type: 'event',
        event: { type: 'user/message', seq: 0, time: 123, data: { content: [] } },
      }
      expect(isNativeEventEntry(valid)).toBe(true)
      expect(normalizeNativeEventEntry(valid)).toBe(valid)

      expect(isNativeEventEntry(null)).toBe(false)
      expect(isNativeEventEntry({ type: 'other', event: { type: 'x', seq: 0, time: 1 } })).toBe(false)
      expect(isNativeEventEntry({ type: 'event', event: null })).toBe(false)
      expect(isNativeEventEntry({ type: 'event', event: { type: 42, seq: 0, time: 1 } })).toBe(false)
      expect(isNativeEventEntry({ type: 'event', event: { type: 'x', seq: '0', time: 1 } })).toBe(false)
      expect(isNativeEventEntry({ type: 'event', event: { type: 'x', seq: Number.NaN, time: 1 } })).toBe(false)
      expect(isNativeEventEntry({ type: 'event', event: { type: 'x', seq: Number.POSITIVE_INFINITY, time: 1 } })).toBe(false)
      expect(isNativeEventEntry({ type: 'event', event: { type: 'x', seq: 0 } })).toBe(false)
      expect(isNativeEventEntry({ type: 'event', event: { type: 'x', seq: 0, time: null } })).toBe(false)
      expect(isNativeEventEntry({ type: 'event', event: { type: 'x', seq: 0, time: Number.NaN } })).toBe(false)

      expect(normalizeNativeEventEntry({ type: 'event', event: { type: 'x', seq: Number.NaN, time: 1 } })).toBeUndefined()
      expect(normalizeNativeEventEntry({ type: 'event', event: { type: 'x', seq: Number.POSITIVE_INFINITY, time: 1 } })).toBeUndefined()

      const nullTime = {
        type: 'event',
        event: { type: 'user/message', seq: 1, time: null, data: { content: [{ type: 'text', text: 'hi' }] }, surfaceOp: 'append' },
      }
      expect(normalizeNativeEventEntry(nullTime)).toEqual({
        type: 'event',
        event: { type: 'user/message', seq: 1, time: 0, data: { content: [{ type: 'text', text: 'hi' }] }, surfaceOp: 'append' },
      })

      const omittedTime = {
        type: 'event',
        event: { type: 'assistant/message', seq: 2, data: { content: [{ type: 'text', text: 'ok' }] } },
      }
      expect(normalizeNativeEventEntry(omittedTime)).toEqual({
        type: 'event',
        event: { type: 'assistant/message', seq: 2, time: 0, data: { content: [{ type: 'text', text: 'ok' }] } },
      })

      const nanTime = {
        type: 'event',
        event: { type: 'turn/start', seq: 0, time: Number.NaN, data: { turn: 1 } },
      }
      expect(normalizeNativeEventEntry(nanTime)).toEqual({
        type: 'event',
        event: { type: 'turn/start', seq: 0, time: 0, data: { turn: 1 } },
      })
    })

    it('preserves time: null/missing events and drops seq: NaN across hydration and older-page pagination', async () => {
      const client = createFakeClient()
      client.listSessions.mockResolvedValueOnce([
        { conversationId: 'conv_time', title: 'Time Test', createdAt: 1000, updatedAt: 2000 },
      ])
      client.supportsHistoryPagination = () => true
      const loadSessionDetails = vi.fn(async (
        _sessionId: string,
        _backend?: string,
        _signal?: AbortSignal,
        options?: { beforeSeq?: number; maxMessages?: number },
      ) => {
        if (options?.beforeSeq !== undefined) {
          return {
            events: [
              { type: 'event', event: { type: 'turn/start', seq: Number.NaN, time: 10, data: { turn: 1 } } },
              { type: 'event', event: { type: 'user/message', seq: 0, time: null, data: { content: [{ type: 'text', text: 'older' }] } } },
            ],
            hasMore: false,
            oldestSeq: 0,
          }
        }
        return {
          events: [
            { type: 'event', event: { type: 'turn/start', seq: Number.NaN, time: 20, data: { turn: 2 } } },
            { type: 'event', event: { type: 'user/message', seq: 10, time: null, data: { content: [{ type: 'text', text: 'hello' }] } } },
            { type: 'event', event: { type: 'assistant/message', seq: 11, data: { content: [{ type: 'text', text: 'world' }] } } },
          ],
          hasMore: true,
          oldestSeq: 10,
        }
      })
      client.loadSessionDetails = loadSessionDetails

      const historyCache = new AcpSessionHistoryCache()
      const harness = new AcpVirtualHarness(client, { deviceId: 'host', name: 'Host' }, 'antigravity', undefined, historyCache)
      const signal = new AbortController().signal
      try {
        const workspace = await harness.selectOrCreateWorkspace('/repo')
        const sessionId = workspace.sessionIds[0]!

        const initial = await harness.dispatch('session/history', {
          args: { request: { sessionId } },
        }, signal) as { ok: true; value: { records: Array<{ event: { seq: number; time: number } }>; hasMore: boolean } }
        expect(initial.ok).toBe(true)
        expect(initial.value.records.map(r => ({ seq: r.event.seq, time: r.event.time }))).toEqual([
          { seq: 10, time: 0 },
          { seq: 11, time: 0 },
        ])
        expect(initial.value.hasMore).toBe(true)

        const older = await harness.dispatch('session/page', {
          args: { request: { sessionId, beforeSeq: 10, limit: 10 } },
        }, signal) as { ok: true; value: { records: Array<{ event: { seq: number; time: number } }>; hasMore: boolean } }
        expect(older.ok).toBe(true)
        expect(older.value.records.map(r => ({ seq: r.event.seq, time: r.event.time }))).toEqual([
          { seq: 0, time: 0 },
        ])
        expect(older.value.hasMore).toBe(false)
      } finally {
        await harness.close()
      }
    })

    it('does not mark a session hydrated or pollute historyCache when all hydrated events are malformed', async () => {
      const client = createFakeClient()
      client.listSessions.mockResolvedValueOnce([
        { conversationId: 'conv_bad', title: 'Bad Payload', createdAt: 1000, updatedAt: 2000 },
      ])
      const loadSessionHistory = vi.fn()
        .mockResolvedValueOnce([
          null,
          { type: 'event', event: { type: 'user/message', seq: Number.NaN, time: 10, data: {} } },
          { type: 'other', event: { type: 'user/message', seq: 0, time: 10, data: {} } },
        ])
        .mockResolvedValueOnce([
          { type: 'event', event: { type: 'user/message', seq: 0, time: null, data: { content: [{ type: 'text', text: 'recovered' }] } } },
        ])
      client.loadSessionHistory = loadSessionHistory

      const historyCache = new AcpSessionHistoryCache()
      const harness = new AcpVirtualHarness(client, { deviceId: 'host', name: 'Host' }, 'antigravity', undefined, historyCache)
      const signal = new AbortController().signal
      try {
        const workspace = await harness.selectOrCreateWorkspace('/repo')
        const sessionId = workspace.sessionIds[0]!

        const first = await harness.dispatch('session/history', {
          args: { request: { sessionId } },
        }, signal) as { ok: true; value: { records: unknown[] } }
        expect(first.ok).toBe(true)
        expect(first.value.records).toEqual([])
        expect(historyCache.getFresh(sessionId)).toBeUndefined()
        expect(historyCache.getStale(sessionId)).toBeUndefined()

        const second = await harness.dispatch('session/history', {
          args: { request: { sessionId } },
        }, signal) as { ok: true; value: { records: Array<{ event: { seq: number; time: number } }> } }
        expect(second.ok).toBe(true)
        expect(loadSessionHistory).toHaveBeenCalledTimes(2)
        expect(second.value.records.map(r => ({ seq: r.event.seq, time: r.event.time }))).toEqual([
          { seq: 0, time: 0 },
        ])
        expect(historyCache.getFresh(sessionId)?.hydrated).toBe(true)
      } finally {
        await harness.close()
      }
    })
  })

  describe('virtual-prompt-commands validation and rollback', () => {
    it('validates prompt content and image backend constraints', () => {
      expect(parsePromptContent([{ type: 'text', text: 'hello' }], 'cursor')).toEqual({
        ok: true,
        value: { text: 'hello', images: [], imageBlocks: [] },
      })
      expect(parsePromptContent([], 'cursor')).toMatchObject({
        ok: false,
        error: { ok: false, error: { code: 'attachment-error' } },
      })
      expect(parsePromptContent([{ type: 'audio', data: 'abc' }], 'antigravity')).toMatchObject({
        ok: false,
        error: { ok: false, error: { code: 'attachment-error' } },
      })
      const pngBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
      expect(parsePromptContent([{ type: 'image', mimeType: 'image/png', data: pngBase64 }], 'cursor')).toMatchObject({
        ok: false,
        error: { ok: false, error: { code: 'attachment-error' } },
      })
      const okImage = parsePromptContent([{ type: 'image', mimeType: 'image/png', data: pngBase64 }], 'antigravity')
      expect(okImage.ok).toBe(true)
    })

    it('rolls back cached image attachments if ensureFollow fails before prompt submission', async () => {
      const client = createFakeClient()
      client.openStream.mockRejectedValueOnce(new Error('stream unavailable'))
      const harness = new AcpVirtualHarness(client, { deviceId: 'host', name: 'Host' }, 'antigravity')
      const signal = new AbortController().signal
      try {
        const workspace = await harness.selectOrCreateWorkspace('/repo')
        const sessionId = workspace.sessionIds[0]!
        const pngBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
        const result = await harness.dispatch('session/prompt', {
          args: {
            request: {
              sessionId,
              content: [{ type: 'image', mimeType: 'image/png', data: pngBase64 }],
            },
          },
        }, signal)
        expect(result).toMatchObject({ ok: false })
        expect((harness as unknown as { imageAttachments: Map<string, unknown> }).imageAttachments.size).toBe(0)
        expect(client.prompt).not.toHaveBeenCalled()
      } finally {
        await harness.close()
      }
    })
  })

  describe('virtual-live snapshot projection and session update boundaries', () => {
    it('keeps session/follow snapshot projections consistent with session/projections across live metadata updates and re-follow', async () => {
      const client = createFakeClient()
      let onFrame!: (frame: { frame: { method: string; params: Record<string, unknown> } }) => void
      client.openStream.mockImplementation(async (_id, handler) => {
        onFrame = handler as typeof onFrame
        return { close: async () => undefined }
      })
      const harness = new AcpVirtualHarness(client, { deviceId: 'host', name: 'Host' }, 'cursor')
      const controller1 = new AbortController()
      const controller2 = new AbortController()
      let iter1: AsyncIterator<unknown> | undefined
      let iter2: AsyncIterator<unknown> | undefined
      try {
        const workspace = await harness.selectOrCreateWorkspace('/repo')
        const sessionId = workspace.sessionIds[0]!
        const stream1 = await harness.open('session/follow', { args: { request: { sessionId } } }, controller1.signal)
        iter1 = stream1[Symbol.asyncIterator]()
        const firstSnapshot = (await iter1.next()).value as { type: string; projections: Record<string, unknown>; assistantStream: Record<string, unknown> }
        expect(firstSnapshot.type).toBe('snapshot')

        const emit = (update: Record<string, unknown>, nativeSessionId = 'acp_1') => {
          onFrame({ frame: { method: 'session/update', params: { sessionId: nativeSessionId, update } } })
        }
        emit({ sessionUpdate: 'session_info_update', title: 'Refactored Live Title' })
        emit({ sessionUpdate: 'current_mode_update', currentModeId: 'plan' })
        emit({ sessionUpdate: 'usage_update', used: 2500, size: 10000 })
        emit({ sessionUpdate: 'plan', entries: [{ content: 'Verify snapshot parity', status: 'in_progress', priority: 'high' }] })
        emit({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'streaming ' } })
        emit({ sessionUpdate: 'agent_message', content: { type: 'text', text: 'streaming delta' } })

        const projectionsRes = await harness.dispatch('session/projections', { args: { request: { sessionId } } }, controller2.signal) as {
          ok: true
          value: { asOfSeq: number; values: Record<string, unknown> }
        }
        expect(projectionsRes.ok).toBe(true)

        // Re-follow while an assistant stream attempt is active.
        const stream2 = await harness.open('session/follow', { args: { request: { sessionId } } }, controller2.signal)
        iter2 = stream2[Symbol.asyncIterator]()
        const secondSnapshot = (await iter2.next()).value as {
          type: string
          projections: { asOfSeq: number; values: Record<string, unknown> }
          assistantStream: { revision: number; activeAttempt?: { stream: Array<{ chunk: Record<string, unknown> }> } }
        }

        expect(secondSnapshot.type).toBe('snapshot')
        expect(secondSnapshot.projections.asOfSeq).toBe(projectionsRes.value.asOfSeq)
        expect(secondSnapshot.projections.values).toEqual({
          ...projectionsRes.value.values,
          sessionListMetadata: { blank: false, lastPromptAt: null },
        })
        expect(secondSnapshot.projections.values).toMatchObject({
          title: 'Refactored Live Title',
          agentPreset: 'plan',
          todos: [{ content: 'Verify snapshot parity', status: 'in_progress', priority: 'high' }],
          contextPressure: { used: 2500, size: 10000, ratio: 0.25 },
        })
        expect(secondSnapshot.assistantStream.activeAttempt).toBeDefined()
        const textChunks = secondSnapshot.assistantStream.activeAttempt!.stream
          .map(entry => entry.chunk)
          .filter(chunk => chunk.type === 'text-delta')
          .map(chunk => chunk.text)
        expect(textChunks).toEqual(['streaming ', 'delta'])
      } finally {
        controller1.abort()
        controller2.abort()
        await iter1?.return?.()
        await iter2?.return?.()
        await harness.close()
      }
    })

    it('buffers non-Pi tool terminal output, enforces the 1 MiB overflow limit, and respects tool_call_update status gating', async () => {
      const client = createFakeClient()
      let onFrame!: (frame: { frame: { method: string; params: Record<string, unknown> } }) => void
      client.openStream.mockImplementation(async (_id, handler) => {
        onFrame = handler as typeof onFrame
        return { close: async () => undefined }
      })
      const harness = new AcpVirtualHarness(client, { deviceId: 'host', name: 'Host' }, 'cursor')
      const signal = new AbortController().signal
      try {
        const workspace = await harness.selectOrCreateWorkspace('/repo')
        const sessionId = workspace.sessionIds[0]!
        await harness.dispatch('session/prompt', {
          args: { request: { sessionId, content: [{ type: 'text', text: 'run tools' }] } },
        }, signal)

        const emit = (update: Record<string, unknown>) => {
          onFrame({ frame: { method: 'session/update', params: { sessionId: 'acp_1', update } } })
        }

        // Ignored non-active tool_call_update before tool_call start.
        emit({ sessionUpdate: 'tool_call_update', toolCallId: 'ignored-1', title: 'noop', status: 'queued' })

        // Incremental terminal output buffering (terminal frame carries status only).
        emit({ sessionUpdate: 'tool_call', toolCallId: 'term-1', title: 'run_cmd', status: 'in_progress', parameters: { cmd: 'echo hi' } })
        emit({ sessionUpdate: 'tool_call_update', toolCallId: 'term-1', status: 'in_progress', _meta: { terminal_output: { data: 'hello ' } } })
        emit({ sessionUpdate: 'tool_call_update', toolCallId: 'term-1', status: 'in_progress', _meta: { terminal_output: { data: 'world' } } })
        emit({ sessionUpdate: 'tool_call_update', toolCallId: 'term-1', status: 'completed' })

        // Overflow beyond 1 MiB during streamed updates triggers bounded preview fallback on completion.
        emit({ sessionUpdate: 'tool_call', toolCallId: 'term-big', title: 'big_cmd', status: 'in_progress' })
        emit({ sessionUpdate: 'tool_call_update', toolCallId: 'term-big', status: 'in_progress', _meta: { terminal_output: { data: 'a'.repeat(600_000) } } })
        emit({ sessionUpdate: 'tool_call_update', toolCallId: 'term-big', status: 'in_progress', _meta: { terminal_output: { data: 'b'.repeat(600_000) } } })
        emit({ sessionUpdate: 'tool_call_update', toolCallId: 'term-big', status: 'completed' })

        // rawOutput fallback when no content or terminal output is provided.
        emit({ sessionUpdate: 'tool_call', toolCallId: 'raw-1', title: 'raw_tool', status: 'completed', rawOutput: { ok: true } })
        emit({ sessionUpdate: 'prompt_completed', stopReason: 'end_turn' })

        const history = await harness.dispatch('session/history', { args: { request: { sessionId } } }, signal) as {
          ok: true
          value: { records: Array<{ event: { type: string; data: Record<string, unknown> } }> }
        }
        expect(history.ok).toBe(true)
        const calls = history.value.records.filter(r => r.event.type === 'tool/call').map(r => r.event.data)
        expect(calls.map(c => c.callId)).toEqual(['term-1', 'term-big', 'raw-1'])
        expect(calls[0]).toMatchObject({ arguments: JSON.stringify({ cmd: 'echo hi' }), status: 'running' })
        expect(calls[2]).toMatchObject({ status: 'finished' })

        const results = history.value.records
          .filter(r => r.event.type === 'tool/result')
          .map(r => (r.event.data.message as { content: unknown[] }).content[0])
        expect(results).toEqual([
          { type: 'tool-result', toolCallId: 'term-1', content: [{ type: 'text', text: 'hello world' }] },
          {
            type: 'tool-result',
            toolCallId: 'term-big',
            content: [{ type: 'text', text: '[Tool output exceeds the live preview limit; reload history to read the bounded persisted result.]' }],
          },
          { type: 'tool-result', toolCallId: 'raw-1', content: [{ type: 'text', text: JSON.stringify({ ok: true }) }] },
        ])
      } finally {
        await harness.close()
      }
    })
  })
})
