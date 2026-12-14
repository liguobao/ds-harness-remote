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
})
