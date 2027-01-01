import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import fixture from '../../protocol/fixtures/protocol/v1/negotiation/compact-history.json' with { type: 'json' }
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it, vi } from 'vitest'
import { createRpcRequest } from '@ds-harness-remote/protocol'
import { compactHistory } from '../src/compact-history.js'
import { RpcRouter } from '../src/rpc-router.js'
import { CodexPeerBridge } from '../src/codex/peer-bridge.js'

const output = 'sensitive tool output '.repeat(4000)
const MARKER = '\n[Compact history: output omitted]'
const v3FixturePath = join(dirname(fileURLToPath(import.meta.url)), 'fixtures/session-v3-snapshot.json')
const page = () => ({ cursor: 91, throughSeq: 91, hasMore: true, activeTurnId: 'turn-2', records: [
  { type: 'event', event: { type: 'user/message', seq: 40, data: { content: [{ type: 'text', text: output }] } } },
  { type: 'event', event: { type: 'tool/result', seq: 41, data: { callId: 'tool-1', turn: 2, failed: true, message: { source: { callId: 'tool-1' }, content: [{ type: 'tool-result', toolCallId: 'tool-1', isError: true, content: [{ type: 'text', text: output }] }] } } }, view: { for: 'result', view: { title: 'Read', output } } },
  { type: 'event', event: { type: 'turn/end', seq: 91, data: { reason: { kind: 'failed' } } } },
] })

// ds-bot writes one `{"replies":[...],"passed":N}` text per group round.
const groupReply = (text: string, name = 'Chief', time = 1) => ({ botId: 'session-1', name, colour: 'deepseek', text, time })
const groupRound = (replies: unknown[]) => JSON.stringify({ replies, passed: replies.length })
const groupRecord = (seq: number, content: unknown[]) => ({
  type: 'event',
  event: {
    type: 'tool/result', seq,
    data: {
      callId: `tool-${seq}`, turn: 2, name: 'group_relay',
      message: { source: { callId: `tool-${seq}` }, content },
    },
  },
  view: { for: 'result', view: { title: '群聊接力' } },
})
const groupResultRecord = (seq: number, text: string, isError = false) => groupRecord(seq, [
  { type: 'tool-result', toolCallId: `tool-${seq}`, ...(isError ? { isError: true } : {}), content: [{ type: 'text', text }] },
])
/** First text that reached the client inside one record's message content. */
const textIn = (value: unknown): string | undefined => {
  if (typeof value === 'string') return value
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = textIn(item)
      if (found !== undefined) return found
    }
    return undefined
  }
  if (value === null || typeof value !== 'object') return undefined
  const record = value as { text?: unknown; content?: unknown }
  if (typeof record.text === 'string') return record.text
  return textIn(record.content)
}
const messageText = (record: unknown): string => textIn((record as { event: { data: { message: { content: unknown } } } }).event.data.message.content)!
/** Plain text block at one position of the message content array. */
const blockText = (record: unknown, index: number): string =>
  (record as { event: { data: { message: { content: { text: string }[] } } } }).event.data.message.content[index]!.text
const parsedRound = (text: string) => JSON.parse(text) as { replies: { name?: string; text?: string; kind?: string }[]; truncated?: boolean }

const toolPair = (name = 'read', more = {}) => [
  { type: 'event', event: { type: 'tool/call', seq: 42, time: 1, data: { turn: 1, name, callId: 'c' } } },
  { type: 'event', event: { type: 'tool/result', seq: 43, time: 2, data: { turn: 1, message: {
    source: { callId: 'c' }, content: [{ type: 'tool-result', toolCallId: 'c', content: [{ type: 'text', text: output }] }],
  }, ...more } } },
]

describe('compact history recovery contract', () => {
  it('negotiates per peer and preserves an empty filtered page boundary across mode changes', async () => {
    const source = { records: toolPair(), hasMore: true }
    const domain = { call: vi.fn(async () => source), detachPeer: vi.fn(async () => undefined) }
    const peer = new CodexPeerBridge(domain as never, { connectionId: 'filtered' } as never, async () => undefined)
    const router = new RpcRouter(128, undefined, undefined, undefined, undefined, peer)
    const request = { method: 'dsh/sessionHistory', params: { threadId: 'thread' } }
    const configure = (params: unknown) => router.handle(createRpcRequest('remote.history.configure', params))
    expect(await configure(fixture.params)).toMatchObject({ type: 'rpc.response', payload: { result: fixture.params } })
    expect(await configure(fixture.invalid)).toMatchObject({ type: 'rpc.error' })
    expect(await peer.call(request)).toEqual(fixture.filteredPage)
    expect(await peer.call({ ...request, previewHistory: true })).toEqual(fixture.filteredPage)
    expect(await peer.call({ method: 'thread/read' })).toEqual(source)
    await configure(fixture.legacy)
    expect(await peer.call(request)).toEqual(compactHistory(source))
    expect(source.records).toHaveLength(2)
    await peer.closeAll()
  })

  it('filters V3 inline calls and dispatch while keeping usage, reasoning, final text and lifecycle', () => {
    const source = JSON.parse(readFileSync(v3FixturePath, 'utf8'))
    const filtered = compactHistory(source, true)
    expect(filtered.records.map((row: typeof source) => row.event.seq)).toEqual([10, 11, 12, 13, 14, 17, 18])
    expect(filtered.records[4].event.data.usage).toEqual(source.records[4].event.data.usage)
    expect(filtered.records[4].event.data.message.content).toEqual([source.records[4].event.data.message.content[0]])
    expect(filtered.records[5].event.data.message.content).toEqual(source.records[7].event.data.message.content)
    expect(source.records).toHaveLength(9)
  })

  it('compacts plugin tool events without dropping rows or breaking seq and field types', () => {
    const source = {
      type: 'snapshot', cursor: 12, throughSeq: 12, hasMore: false,
      records: [
        { type: 'event', event: { type: 'plugin:agent-bridge/tool', seq: 10, time: 1, data: {
          toolName: 'agent-bridge', callId: 'p1', status: 'completed',
          input: { command: output }, output, error: output,
          diffs: [{ path: 'src/app.ts', unifiedDiff: output, additions: 3 }, { path: 'meta.json', unifiedDiff: 'short' }],
        } } },
        { type: 'event', event: { type: 'plugin:agent-bridge/status', seq: 11, time: 2, data: { note: output } } },
        { type: 'event', event: { type: 'plugin:other/tool', seq: 12, time: 3, data: { output } } },
      ],
    }
    const snapshot = structuredClone(source)
    const result = compactHistory(source) as { records: Array<{ event: { seq: number; data: Record<string, unknown> } }> }
    expect(result.records.map(row => row.event.seq)).toEqual([10, 11, 12])
    const first = result.records[0]!.event.data
    expect(first).toMatchObject({ toolName: 'agent-bridge', callId: 'p1', status: 'completed' })
    expect((first.input as { summary: string }).summary).toBe(JSON.stringify({ command: output }).slice(0, 512) + MARKER)
    expect(first.output).toBe(output.slice(0, 512) + MARKER)
    expect(first.error).toBe(output.slice(0, 512) + MARKER)
    const diffs = first.diffs as Array<Record<string, unknown>>
    expect(diffs[0]).toMatchObject({ path: 'src/app.ts', additions: 3 })
    expect(diffs[0]!.unifiedDiff).toBe(output.slice(0, 512) + MARKER)
    expect(diffs[1]).toEqual({ path: 'meta.json', unifiedDiff: 'short' })
    expect(JSON.stringify(result.records[0]).length).toBeLessThan(5000)
    expect(result.records[1]!.event.data.note).toBe(output)
    expect(result.records[2]!.event.data.output).toBe(output.slice(0, 512) + MARKER)
    expect(compactHistory({ type: 'plugin:other/tool', data: { output, error: output } })).toEqual({
      type: 'plugin:other/tool',
      data: { output: output.slice(0, 512) + MARKER, error: output.slice(0, 512) + MARKER },
    })
    expect(source).toEqual(snapshot)
  })

  it('keeps ambiguous calls, special outputs, failures and live-turn tools while pruning ordinary pairs', async () => {
    await runScenarios([
      { name: 'duplicate ID', records: [toolPair()[0], ...toolPair()] },
      { name: 'mixed results', records: toolPair('read', { message: { source: { callId: 'c' }, content: [{ type: 'tool-result', toolCallId: 'other' }] } }) },
      { name: 'split call', records: toolPair().slice(0, 1) },
      { name: 'split result', records: toolPair().slice(1) },
      { name: 'error', records: toolPair('read', { failed: true }) },
      { name: 'nested error', records: toolPair('read', { message: { source: { callId: 'c' }, content: [{ type: 'tool-result', isError: true }] } }) },
      { name: 'image', records: toolPair('bash', { content: [{ type: 'image' }] }) },
      { name: 'group', records: toolPair('group_relay') },
      { name: 'embedded replies', records: toolPair('dispatch', { output: groupRound([groupReply('reply')]) }) },
      { name: 'file', records: toolPair('present_files') },
      { name: 'UI', records: toolPair('ui_render') },
      { name: 'question', records: toolPair('ask_user_question') },
      { name: 'active', records: toolPair(), activeTurnId: 'current' },
    ].map(({ name, ...page }) => ({ name, run: () => {
      expect(compactHistory(page, true)).toEqual(compactHistory(page))
    } })))
    const acp = { events: toolPair(), oldestSeq: 42, hasMore: true }
    expect(compactHistory(acp, true)).toEqual({ ...acp, events: [], compactOldestSeq: 42 })
  })

  it('preserves cursors, correlation, errors, text and lifecycle without mutating stored history', () => {
    const original = page(), snapshot = structuredClone(original)
    const result = compactHistory(original)
    expect(result).toMatchObject({ cursor: 91, throughSeq: 91, hasMore: true, activeTurnId: 'turn-2' })
    expect(result.records.map(row => row.event.seq)).toEqual([40, 41, 91])
    expect(result.records[0]).toEqual(original.records[0])
    expect(result.records[2]).toEqual(original.records[2])
    expect(result.records[1]).toMatchObject({ event: { data: { callId: 'tool-1', failed: true, message: { source: { callId: 'tool-1' }, content: [{ toolCallId: 'tool-1', isError: true }] } } } })
    expect(JSON.stringify(result.records[1]).length).toBeLessThan(2000)
    expect(original).toEqual(snapshot)
    const hiddenError = compactHistory({ type: 'tool/result', data: { message: { content: [
      { type: 'text', text: output }, { type: 'text', text: output },
      { type: 'text', text: output, isError: true },
      { type: 'tool-result', toolCallId: 'other-tool', isError: true, content: [{ type: 'text', text: output }] },
    ] } } })
    expect(hiddenError.data.message.content[0]).toMatchObject({ isError: true })
    expect(hiddenError.data.message.content.at(-1)).toMatchObject({ toolCallId: 'other-tool', isError: true })
  })

  it('isolates authenticated peer modes and restores complete responses when disabled', async () => {
    const source = page(), call = vi.fn(async () => source)
    const domain = { call, detachPeer: vi.fn(async () => undefined) }
    const a = new CodexPeerBridge(domain as never, { connectionId: 'a' } as never, async () => undefined)
    const b = new CodexPeerBridge(domain as never, { connectionId: 'b' } as never, async () => undefined)
    const router = new RpcRouter(128, undefined, undefined, undefined, undefined, a)
    const request = { method: 'dsh/sessionHistory', params: { threadId: 'thread' } }
    expect(await router.handle(createRpcRequest('remote.history.configure', { compact: true }))).toMatchObject({ type: 'rpc.response' })
    expect(await a.call(request)).toEqual(compactHistory(source))
    expect(await b.call(request)).toEqual(source)
    await router.handle(createRpcRequest('remote.history.configure', { compact: false }))
    expect(await a.call(request)).toEqual(source)
    expect(await router.handle(createRpcRequest('remote.history.configure', { compact: 'yes' }))).toMatchObject({ type: 'rpc.error' })
    expect(a.compactHistoryEnabled).toBe(false)
    expect(await a.call({ method: 'thread/read', params: { threadId: 'thread' } })).toEqual(source)
    await a.closeAll(); await b.closeAll()
  })
})

it('compacts Harness snapshots and older pages while forwarding live events unchanged', async () => {
  const { HarnessRemoteBridge } = await import('../src/harness-remote-bridge.js')
  const snapshot = { type: 'snapshot', ...page() }
  const live = page().records[1]
  const publish = vi.fn(async () => undefined)
  const gateway = {
    dispatch: vi.fn(async () => ({ ok: true, value: page() })),
    open: vi.fn(async () => (async function* () { yield snapshot; yield live })()),
    failure: () => ({ code: 'FAILED', message: '', details: {} }),
    supportsCarrier: true,
  }
  const bridge = new HarnessRemoteBridge(gateway as never, publish)
  bridge.compactHistoryEnabled = true
  expect(await bridge.call({ endpoint: 'session/page', payload: { args: {} } })).toEqual({ ok: true, value: compactHistory(page()) })
  await bridge.openStream({ streamId: 'follow', endpoint: 'session/follow', payload: { args: {} } })
  await vi.waitFor(() => expect(publish).toHaveBeenCalledWith('harness.remote.stream.closed', { streamId: 'follow', reason: 'completed' }))
  expect(publish.mock.calls[0]).toEqual(['harness.remote.frame', { streamId: 'follow', hasValue: true, value: compactHistory(snapshot) }])
  expect(publish.mock.calls[1]).toEqual(['harness.remote.frame', { streamId: 'follow', hasValue: true, value: live }])
  await bridge.closeAll()
})

describe('compact group round preservation', () => {
  it('keeps completed group rounds readable in pages, snapshots and failed results', async () => {
    const longRound = groupRound([
      groupReply('甲'.repeat(500), 'Chief'),
      groupReply('乙'.repeat(500), 'Monitor'),
      { kind: 'user', text: '丙'.repeat(400), time: 3 },
    ])
    const pageWithRounds = (record: unknown) => ({ cursor: 7, throughSeq: 7, hasMore: false, records: [record] })
    const scenarios = [
      { name: 'session/page', wrap: (record: unknown) => pageWithRounds(record) },
      { name: 'session/follow snapshot', wrap: (record: unknown) => ({ type: 'snapshot', ...pageWithRounds(record) }) },
    ]
    for (const scenario of scenarios) {
      const result = compactHistory(scenario.wrap(groupResultRecord(2, longRound))) as { records: unknown[] }
      const text = messageText(result.records[0])
      const round = parsedRound(text)
      expect(round.replies.map(reply => reply.name ?? reply.kind)).toEqual(['Chief', 'Monitor', 'user'])
      expect(round.replies.map(reply => reply.text?.[0])).toEqual(['甲', '乙', '丙'])
      expect(round.truncated).toBeUndefined()
      expect(JSON.stringify(result).length).toBeLessThan(16 * 1024)
      // No storage mutation and idempotent re-projection.
      const source = scenario.wrap(groupResultRecord(2, longRound))
      const snapshot = structuredClone(source)
      const once = compactHistory(source)
      expect(source).toEqual(snapshot)
      expect(compactHistory(once)).toEqual(once)
    }

    const failed = compactHistory(pageWithRounds(groupResultRecord(3, longRound, true))) as { records: { event: { data: { message: { content: { isError?: boolean }[] } } } }[] }
    expect(failed.records[0]!.event.data.message.content[0]!.isError).toBe(true)
    expect(parsedRound(messageText(failed.records[0])).replies).toHaveLength(3)
  })

  it('keeps a round that falls outside the two-preview budget', () => {
    const record = groupRecord(4, [
      { type: 'text', text: 'first preview' },
      { type: 'text', text: 'second preview' },
      { type: 'text', text: groupRound([groupReply('丁'.repeat(400), 'Chief'), groupReply('戊'.repeat(400), 'Monitor')]) },
    ])
    const result = compactHistory({ cursor: 4, throughSeq: 4, hasMore: false, records: [record] }) as { records: unknown[] }
    const text = blockText(result.records[0], 2)
    expect(parsedRound(text).replies.map(reply => reply.name)).toEqual(['Chief', 'Monitor'])
  })

  it('bounds preserved round growth and keeps the truncation fallback for the rest', () => {
    const text = '己'.repeat(2000)
    const records = Array.from({ length: 40 }, (_, index) => groupResultRecord(index + 1, groupRound([
      groupReply(text, 'Chief', index), groupReply(text, 'Monitor', index),
      groupReply(text, 'Scribe', index), groupReply(text, 'Reviewer', index),
    ])))
    const result = compactHistory({ cursor: 40, throughSeq: 40, hasMore: true, records }) as { records: unknown[] }
    const texts = result.records.map(record => messageText(record))
    expect(JSON.stringify(result).length).toBeLessThan(200 * 1024)
    expect(texts.every(value => value.startsWith('{"replies"'))).toBe(true)
    const preserved = texts.filter(value => !value.endsWith(MARKER))
    const fallbacks = texts.filter(value => value.endsWith(MARKER))
    expect(preserved.length).toBeGreaterThan(5)
    expect(fallbacks.length).toBeGreaterThan(0)
    const first = parsedRound(preserved[0]!)
    expect(first.replies).toHaveLength(3)
    expect(first.truncated).toBe(true)
    expect(first.replies.every(reply => reply.text!.length === 2000)).toBe(true)
  })

  it('leaves ordinary and already truncated tool text on the 512-character fallback', () => {
    const cases: Array<{ name: string; text: string }> = [
      { name: 'ordinary output', text: output },
      { name: 'already truncated source', text: groupRound([groupReply('庚'.repeat(2000))]).slice(0, 600) },
    ]
    for (const row of cases) {
      const result = compactHistory({ cursor: 2, throughSeq: 2, hasMore: false, records: [groupResultRecord(8, row.text)] }) as { records: unknown[] }
      const text = messageText(result.records[0])
      expect(text).toBe(row.text.slice(0, 512) + MARKER)
      expect(JSON.stringify(result).length).toBeLessThan(2000)
    }
  })

  it('does not grow an empty replies array', () => {
    const empty = groupRound([])
    const result = compactHistory({ cursor: 2, throughSeq: 2, hasMore: false, records: [groupResultRecord(9, empty)] }) as { records: unknown[] }
    expect(messageText(result.records[0])).toBe(empty)
  })

  it('never truncates human user prompts containing literal <system-reminder> tags (with or without source metadata)', () => {
    const literalReminder = '<system-reminder>\n' + 'Human pasted prompt '.repeat(80) + '</system-reminder>'
    const longJsonReply = JSON.stringify({ action: 'form', fields: { summary: 'A'.repeat(900) } })
    const longBotPost = 'Bot report body '.repeat(60)
    const longSchedulePrompt = 'Daily briefing task '.repeat(60)
    const cases = [
      { source: { kind: 'user', rpcId: 'r1' }, content: [{ type: 'text', text: literalReminder }] },
      { source: { kind: 'user-question-reply', callId: 'c1' }, content: [{ type: 'text', text: longJsonReply }] },
      { source: { kind: 'bot', botId: 'b1' }, content: [{ type: 'text', text: longBotPost }] },
      { source: { kind: 'schedule', id: 's1' }, content: [{ type: 'text', text: longSchedulePrompt }] },
      { message: { role: 'user', source: { kind: 'user', requestId: 'req-1' }, content: [{ type: 'text', text: literalReminder }] } },
      { content: [{ type: 'text', text: literalReminder }] },
    ]
    const expectedTexts = [literalReminder, longJsonReply, longBotPost, longSchedulePrompt, literalReminder, literalReminder]
    for (const [idx, data] of cases.entries()) {
      const projected = compactHistory({
        type: 'snapshot',
        records: [{ type: 'event', event: { type: 'user/message', seq: 1, time: 1, data } }],
      })
      const d = (projected.records[0]!.event as { data: Record<string, unknown> }).data
      const content = Array.isArray(d.content)
        ? d.content
        : ((d.message as { content: unknown[] }).content)
      expect((content[0] as { text: string }).text).toBe(expectedTexts[idx])
    }
  })

  it('compacts oversized group round payloads inside preserved user/bot/schedule/question-reply records within ROUND_BUDGET', () => {
    const bigRound = groupRound([
      groupReply('辛'.repeat(2500), 'Chief'),
      groupReply('壬'.repeat(2500), 'Monitor'),
      groupReply('癸'.repeat(2500), 'Scribe'),
      groupReply('戌'.repeat(2500), 'Reviewer'),
    ])
    const preserved = compactHistory({
      type: 'snapshot',
      records: [
        { type: 'event', event: { type: 'user/message', seq: 1, time: 1, data: { source: { kind: 'bot', botId: 'b1' }, content: [{ type: 'text', text: bigRound }] } } },
        { type: 'event', event: { type: 'user/message', seq: 2, time: 2, data: { source: { kind: 'schedule', id: 's1' }, content: [{ type: 'text', text: bigRound }] } } },
        { type: 'event', event: { type: 'user/message', seq: 3, time: 3, data: { source: { kind: 'user-question-reply', callId: 'c1' }, content: [{ type: 'text', text: bigRound }] } } },
      ],
    }) as { records: Array<{ event: { data: { content: Array<{ text: string }> } } }> }
    for (const row of preserved.records) {
      const round = parsedRound(row.event.data.content[0]!.text)
      expect(round.replies).toHaveLength(3)
      expect(round.truncated).toBe(true)
      expect(round.replies[0]!.text!.length).toBe(2048)
    }

    // Exhausting ROUND_BUDGET falls back to bounded truncation instead of leaving huge rounds uncompressed.
    const huge = groupRound([
      groupReply('子'.repeat(2000), 'Chief'),
      groupReply('丑'.repeat(2000), 'Monitor'),
      groupReply('寅'.repeat(2000), 'Scribe'),
      groupReply('卯'.repeat(2000), 'Reviewer'),
    ])
    const records = Array.from({ length: 40 }, (_, index) => ({
      type: 'event',
      event: { type: 'user/message', seq: index + 1, time: index + 1, data: { source: { kind: 'bot', botId: 'b1' }, content: [{ type: 'text', text: huge }] } },
    }))
    const bounded = compactHistory({ type: 'snapshot', records }) as { records: Array<{ event: { data: { content: Array<{ text: string }> } } }> }
    expect(JSON.stringify(bounded).length).toBeLessThan(200 * 1024)
    expect(bounded.records.some(r => r.event.data.content[0]!.text.endsWith(MARKER))).toBe(true)
  })

  it('projects a Session V3 snapshot fixture while preserving seq continuity, human attachments, model/usage metadata and final markdown', () => {
    const rawJson = readFileSync(v3FixturePath, 'utf8')
    const rawSnapshot = JSON.parse(rawJson) as {
      type: string
      cursor: number
      throughSeq: number
      hasMore: boolean
      header: Record<string, unknown>
      assistantStream: Record<string, unknown>
      records: Array<{ type: string; event: Record<string, unknown> }>
    }
    const projected = compactHistory(rawSnapshot)

    expect(projected.cursor).toBe(rawSnapshot.cursor)
    expect(projected.throughSeq).toBe(rawSnapshot.throughSeq)
    expect(projected.hasMore).toBe(true)
    expect(projected.header).toEqual(rawSnapshot.header)
    expect(projected.assistantStream).toEqual(rawSnapshot.assistantStream)
    expect(projected.records.map(r => r.event.seq)).toEqual([10, 11, 12, 13, 14, 15, 16, 17, 18])

    // Seq 11: human prompt with <system-reminder> literal + image attachment is 100% intact.
    expect(projected.records[1]).toEqual(rawSnapshot.records[1])

    // Seq 12: injected skill-catalog user/message drops source.entries and summarizes text.
    const injected = projected.records[2]!.event.data as { source: Record<string, unknown>; content: Array<{ text: string }> }
    expect(injected.source).toEqual({ kind: 'skill-catalog', form: 'catalog' })
    expect(injected.content[0]!.text).toContain(MARKER)

    // Seq 13: request/header keeps config, omits tools/system schemas.
    expect(projected.records[3]!.event.data).toEqual({
      reason: 'step',
      header: { config: { provider: 'openai', model: 'gpt-test', reasoningEffort: 'medium' } },
    })

    // Seq 14 & 17: assistant/message keeps usage, reasoning, surfaceOp, tool-call correlation, model, and full final markdown, while omitting stream & replayState.
    const step1 = projected.records[4]!.event as { surfaceOp: unknown; data: Record<string, unknown> }
    expect(step1.surfaceOp).toEqual({ op: 'append' })
    expect(step1.data).not.toHaveProperty('stream')
    expect(step1.data.usage).toEqual({ inputTokens: 4200, outputTokens: 350, cacheReadTokens: 3000 })
    const step1Msg = step1.data.message as { id: string; role: string; source: unknown; content: Array<Record<string, unknown>> }
    expect(step1Msg.source).toEqual({ kind: 'model', provider: 'openai', model: 'gpt-test' })
    expect(step1Msg.content[0]).toEqual({ type: 'reasoning', text: 'Checking workspace files' })
    expect(step1Msg.content[1]!.id).toBe('call_1')
    expect(step1Msg.content[1]!.name).toBe('run_code')
    expect(String(step1Msg.content[1]!.arguments)).toContain(MARKER)

    const step2 = projected.records[7]!.event.data as { message: { content: Array<{ text: string }>; source: unknown }; usage: unknown }
    expect(step2.message.content[0]!.text).toBe((rawSnapshot.records[7]!.event.data as typeof step2).message.content[0]!.text)
    expect(step2.message.source).toEqual({ kind: 'model', provider: 'openai', model: 'gpt-test' })
    expect(step2.usage).toEqual({ inputTokens: 4800, outputTokens: 180 })

    // Seq 15: tool/ptc-dispatch summarizes code & output while keeping callId.
    const ptc = projected.records[5]!.event.data as { callId: string; code: string; output: string }
    expect(ptc.callId).toBe('call_1')
    expect(ptc.code).toContain(MARKER)
    expect(ptc.output).toContain(MARKER)

    expect(JSON.stringify(projected).length).toBeLessThan(JSON.stringify(rawSnapshot).length * 0.2)
  })

  it('lifts the last stream usage chunk into data.usage before omitting a V3 stream', () => {
    const usageChunk = (inputTokens: number, outputTokens: number) => ({ type: 'chunk', time: 1, chunk: { type: 'usage', usage: { inputTokens, outputTokens } } })
    const textChunk = { type: 'chunk', time: 1, chunk: { type: 'text-delta', text: 'answer' } }
    const assistant = (data: Record<string, unknown>) => ({
      type: 'snapshot', cursor: 1, throughSeq: 1, hasMore: false,
      records: [{ type: 'event', event: { type: 'assistant/message', seq: 1, time: 1, data: {
        message: { id: 'm1', role: 'assistant', content: [{ type: 'text', text: 'answer' }] }, ...data,
      } } }],
    })
    const dataOf = (value: unknown) => (value as { records: Array<{ event: { data: Record<string, unknown> } }> }).records[0]!.event.data

    // No top-level data.usage: the last usage chunk of the stream survives the projection.
    const streamOnly = assistant({ stream: [usageChunk(1, 1), textChunk, usageChunk(42, 7)] })
    const snapshot = structuredClone(streamOnly)
    const projected = compactHistory(streamOnly)
    expect(dataOf(projected)).not.toHaveProperty('stream')
    expect(dataOf(projected).usage).toEqual({ inputTokens: 42, outputTokens: 7 })
    expect(streamOnly).toEqual(snapshot)
    expect(compactHistory(projected)).toEqual(projected)

    // Top-level usage keeps priority; a null one falls back like `data.usage ?? stream`.
    expect(dataOf(compactHistory(assistant({ usage: { inputTokens: 5, outputTokens: 2 }, stream: [usageChunk(42, 7)] }))).usage)
      .toEqual({ inputTokens: 5, outputTokens: 2 })
    expect(dataOf(compactHistory(assistant({ usage: null, stream: [usageChunk(42, 7)] }))).usage)
      .toEqual({ inputTokens: 42, outputTokens: 7 })
    // Without a usage chunk nothing is invented.
    expect(dataOf(compactHistory(assistant({ stream: [textChunk] })))).not.toHaveProperty('usage')
  })

  it('keeps the full Session V3 envelope, including data.stream, for connections that never enable compact mode', async () => {
    const { HarnessRemoteBridge } = await import('../src/harness-remote-bridge.js')
    const v3 = JSON.parse(readFileSync(v3FixturePath, 'utf8')) as { records: Array<{ event: { type: string; data: Record<string, unknown> } }> }
    expect(v3.records.filter(record => record.event.type === 'assistant/message').every(record => Array.isArray(record.event.data.stream))).toBe(true)
    const publish = vi.fn(async () => undefined)
    const gateway = {
      dispatch: vi.fn(async () => ({ ok: true, value: structuredClone(v3) })),
      open: vi.fn(async () => (async function* () { yield structuredClone(v3) })()),
      failure: () => ({ code: 'FAILED', message: '', details: {} }),
      supportsCarrier: true,
    }
    const bridge = new HarnessRemoteBridge(gateway as never, publish)
    expect(bridge.compactHistoryEnabled).toBe(false)
    expect(await bridge.call({ endpoint: 'session/page', payload: { args: {} } })).toEqual({ ok: true, value: v3 })
    await bridge.openStream({ streamId: 'follow', endpoint: 'session/follow', payload: { args: {} } })
    await vi.waitFor(() => expect(publish).toHaveBeenCalledWith('harness.remote.stream.closed', { streamId: 'follow', reason: 'completed' }))
    expect(publish.mock.calls[0]).toEqual(['harness.remote.frame', { streamId: 'follow', hasValue: true, value: v3 }])
    await bridge.closeAll()
  })
})
