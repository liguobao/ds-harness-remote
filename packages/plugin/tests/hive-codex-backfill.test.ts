import { describe, expect, it, vi } from 'vitest'
import { CodexHistoryReader } from '../src/codex/history-reader.js'
import { SafeLogger } from '../src/logging.js'
import { goCodexHistory, goCodexThreadHistory, goTextItem, restorePromptIds } from '../src/hive/history.js'

const prompt = (text: string) => ({ type: 'userMessage', text })
const answer = (text: string) => ({ type: 'agentMessage', text })
const header = { id: 'thread', cwd: '/work', createdAt: 1_700_000_000 }
const noop = () => undefined
const reader = (call: (method: string, params: Record<string, unknown>) => Promise<unknown>) =>
  new CodexHistoryReader(async () => ({ thread: header }),
    (method, params) => call(method, params as Record<string, unknown>),
    new SafeLogger({ debug: noop, info: noop, warn: noop, error: noop }))

describe('private Go history backfill', () => {
  it('retains activity at an unchanged timestamp without projecting native thread details', async () => {
    const thread = { ...header, updatedAt: 7, status: { type: 'active', activeFlags: ['private'] } }
    const history = new CodexHistoryReader(async () => ({ thread }), vi.fn(),
      new SafeLogger({ debug: noop, info: noop, warn: noop, error: noop }))
    expect((await history.revision('thread')).thread).toEqual({
      id: 'thread', cwd: '/work', updatedAt: 7, status: { type: 'active' },
    })
    thread.status.type = 'idle'
    expect((await history.revision('thread')).thread.status).toBeUndefined()
  })

  it('preserves a direct conversation title without a synthetic event or a preview field', () => {
    const thread = { ...header, name: '  Saved title  ', preview: 'Preview',
      turns: [{ id: 'turn', items: [prompt('First request'), answer('Answer')] }] }
    const history = goCodexThreadHistory(thread, 'thread')
    expect(history.title).toBe('Saved title')
    expect(history.events.map(e => e.type)).toEqual(['turn.start', 'user.message', 'assistant.message', 'turn.end'])
    expect(restorePromptIds(history, new Map([['turn', 'phone']])).title).toBe('Saved title')
    expect(goCodexThreadHistory({ ...thread, name: '' }, 'thread').title).toBe('Preview')
    expect(goCodexThreadHistory(thread, 'thread', undefined, 1).title).toBeUndefined()
    expect(JSON.stringify(history)).not.toContain('Saved title')
  })

  it('takes the first visible request instead of tool output, system envelopes, or automatic context', () => {
    const hidden = [
      prompt('<environment_context>private</environment_context>'),
      prompt('# AGENTS.md instructions for /private\n<INSTRUCTIONS>private</INSTRUCTIONS>'),
      prompt('Automation: status\nAutomation ID: internal'),
      { type: 'commandExecution', aggregatedOutput: 'private tool result' },
      answer('Assistant response'),
    ]
    const thread = { ...header, name: '<system>private</system>', preview: '# Files mentioned by the user:\nprivate',
      turns: [{ id: 'turn', items: hidden.map(goTextItem) }] }
    expect(goCodexThreadHistory(thread, 'thread').title).toBeUndefined()
    thread.turns[0]!.items.push(goTextItem(prompt(
      '# Files mentioned by the user:\nprivate\n## My request:\n  Fix this list  \nAdditional context',
    )))
    expect(goCodexThreadHistory(thread, 'thread').title).toBe('Fix this list')
    const long = 'x'.repeat(255) + '\u{1F642}' + 'y'.repeat(1000)
    expect(goCodexThreadHistory({ ...thread, name: long }, 'thread').title).toBe('x'.repeat(255))
  })

  it('recovers multiline requests from text blocks without including images or tools', () => {
    const items = [
      { ...prompt(''), content: [
        { type: 'text', content: 'First line' }, { type: 'input_text', text: '', content: '  second line' },
        { type: 'image', text: 'private', content: 'private' }, { type: 'text', text: '' },
        { type: 'tool-result', content: 'private' }, { type: 'output_text', text: 'last line' },
      ] },
      { ...prompt('  '), content: [], input: ['next', { type: 'text', text: 'line' }] },
      { ...prompt('fallback'), content: [{ type: 'image', text: 'private' }] },
      { ...prompt(''), content: 'plain' },
    ]
    const projected = items.map(goTextItem)
    expect(JSON.stringify(projected)).not.toContain('private')
    const direct = goCodexThreadHistory({ ...header, turns: [{ id: 'turn', items }] }, 'thread')
    const replay = goCodexThreadHistory({ ...header, turns: [{ id: 'turn', items: projected }] }, 'thread')
    expect(replay.events).toEqual(direct.events)
    expect(replay.title).toBe('First line')
    expect(replay.events.filter(e => e.anchor).map(e => e.text)).toEqual([
      'First line\n  second line\nlast line', 'next\nline', 'fallback', 'plain',
    ])
  })

  it('restores only the request ID after standalone context and empty input, even in a trimmed preview', () => {
    const context = [
      '<environment_context>private</environment_context>',
      '# AGENTS.md instructions for /private\n<INSTRUCTIONS>private</INSTRUCTIONS>',
      '# Context from my IDE:\n\n## Open tabs:\n- file.ts',
      'Automation: status\nAutomation ID: internal',
    ]
    const items = [
      ...context.map((text, i) => ({ ...prompt(text), id: 'context-' + i })),
      prompt(''), { type: 'userMessage', content: [{ type: 'image', url: 'private' }] },
      { ...prompt('Fix this list'), id: 'native' }, { ...prompt('steer'), id: 'steer' },
    ].map(goTextItem)
    const thread = { ...header, turns: [{ id: 'turn', items }] }
    const messages = (limit?: number) => restorePromptIds(goCodexThreadHistory(thread, 'thread', undefined, limit),
      new Map([['turn', 'phone']])).events.filter(e => e.type === 'user.message')
    expect(messages().map(e => e.text)).toEqual([...context, 'Fix this list', 'steer'])
    expect(messages().map(e => e.id)).toEqual(['context-0', 'context-1', 'context-2', 'context-3', 'phone', 'steer'])
    expect(messages(2)[0]).toMatchObject({ id: 'phone', anchor: 'phone', text: 'Fix this list' })
    expect(messages(1)[0]).toMatchObject({ id: 'steer', anchor: 'steer' })
  })

  it('keeps a request with embedded context eligible and never relabels later steers', () => {
    const context = '<environment_context>info</environment_context>'
    const turns = [
      { id: 'wrapped', items: [prompt(context + '\nPlease help'), prompt('later')] },
      { id: 'ide', items: [prompt('# Context from my IDE:\n## My request for Codex:\nFix it'), prompt('later')] },
      { id: 'mixed', items: [prompt(context + '\nMy real request\n' + context), prompt('later')] },
      { id: 'empty', items: [prompt(' '), prompt(context), answer('working'), prompt('later')] },
    ]
    const history = restorePromptIds(goCodexThreadHistory({ ...header, turns }, 'thread'),
      new Map(turns.map(t => [t.id, 'phone-' + t.id])))
    expect(history.events.filter(e => e.type === 'user.message').map(e => e.id)).toEqual([
      'phone-wrapped', 'history-wrapped-1', 'phone-ide', 'history-ide-1',
      'phone-mixed', 'history-mixed-1', 'history-empty-1', 'history-empty-3',
    ])
  })

  it('previews earlier messages past hundreds of empty turns without trimming a direct replay', () => {
    const turns = [
      { id: 'older', items: [prompt('older')] },
      { id: 'latest', items: [prompt('request'), answer('response')] },
      ...Array.from({ length: 501 }, (_, i) => ({
        id: 'tool-' + i, status: 'completed', items: [{ type: 'commandExecution', aggregatedOutput: 'private' }],
      })),
      { id: 'active', status: 'running', items: [] },
    ]
    const read = (limit?: number) => restorePromptIds(goCodexThreadHistory({ ...header, turns }, 'thread', undefined, limit, true),
      new Map([['older', 'phone-old'], ['latest', 'phone-new']]))
    const preview = read(2)
    expect(preview).toMatchObject({ seq: 1010, turn: 504, hasEarlier: true, activeTurnId: 'active' })
    expect(preview.events.length).toBeLessThanOrEqual(1000)
    expect(preview.events.filter(e => e.anchor).map(e => [e.seq, e.anchor])).toEqual([[5, 'phone-new'], [6, 'history-latest-1']])
    expect(preview.events.at(-1)).toMatchObject({ type: 'turn.start', seq: 1010, turn: 504 })
    expect(preview.earlierEvents).toBeUndefined()
    expect(preview.promptTurns?.has(2)).toBe(false)
    const wider = read(3)
    expect(wider.hasEarlier).toBe(false)
    expect(wider.events[1]).toMatchObject({ seq: 2, anchor: 'phone-old' })
    const full = read()
    expect(full.events).toHaveLength(1000)
    expect(full.earlierEvents).toHaveLength(10)
    expect(full.earlierEvents![4]).toMatchObject({ seq: 5, id: 'phone-new' })
    expect([...full.earlierEvents!, ...full.events].every((event, i) => event.seq === i + 1)).toBe(true)
  })

  it('keeps all 20,000+ events across turn pages but never serializes the earlier part', async () => {
    let pages = 0
    const source = reader(async (method, params) => {
      expect(method).toBe('thread/turns/list')
      const offset = Number(params.cursor ?? 0)
      const limit = Number(params.limit)
      pages++
      const data = Array.from({ length: Math.min(limit, 5001 - offset) }, (_, i) => ({
        id: 'turn-' + (i + offset),
        items: [
          prompt(i + offset ? 'question' : 'first-private-prompt'),
          { type: 'commandExecution', aggregatedOutput: 'private-tool-body' },
          answer('answer'),
        ],
      }))
      return { data, nextCursor: offset + data.length < 5001 ? String(offset + data.length) : null }
    })
    const raw = await source.readThreadForHistory('peer', 'thread', noop, goTextItem)
    expect(pages).toBeGreaterThan(64)
    expect(JSON.stringify(raw)).not.toContain('private-tool-body')
    const history = goCodexThreadHistory(raw, 'thread')
    const restored = restorePromptIds(history, new Map([['turn-0', 'phone-first'], ['turn-5000', 'phone-last']]))
    expect(restored.events).toHaveLength(1000)
    expect(restored.earlierEvents).toHaveLength(19004)
    const all = [...restored.earlierEvents!, ...restored.events]
    expect(all.every((event, i) => event.seq === i + 1 && event.turn === Math.floor(i / 4) + 1)).toBe(true)
    expect(all[1]).toMatchObject({ text: 'first-private-prompt', id: 'phone-first', anchor: 'phone-first' })
    expect(all.at(-3)).toMatchObject({ id: 'phone-last' })
    expect(history.earlierEvents![1]!.id).not.toBe('phone-first')
    expect(JSON.stringify(restored)).not.toContain('first-private-prompt')
    expect({ ...restored }).not.toHaveProperty('earlierEvents')
    const preview = goCodexThreadHistory(raw, 'thread', undefined, 2)
    expect(preview.earlierEvents).toBeUndefined()
    expect(preview.promptTurns?.has(2)).toBe(false)
    expect(JSON.stringify(preview)).not.toContain('first-private-prompt')
  })

  it('continues long item cursors on Go reads and keeps the native page budget', async () => {
    const source = reader(async (method, params) => {
      if (method === 'thread/turns/list') return { data: [{ id: 't', itemsView: 'summary' }] }
      expect(method).toBe('thread/items/list')
      const page = Number(params.cursor ?? 0)
      return {
        data: [{ item: answer('item ' + page) }],
        nextCursor: page < 70 ? String(page + 1) : undefined,
      }
    })
    await expect(source.readThreadForHistory('peer', 'thread', noop)).rejects.toMatchObject({ code: 'PAYLOAD_TOO_LARGE' })
    const raw = await source.readThreadForHistory('peer', 'thread', noop, goTextItem)
    const history = goCodexThreadHistory(raw, 'thread')
    expect(history.events).toHaveLength(73)
    expect(history.events.at(-2)).toMatchObject({ seq: 72, blocks: [{ text: 'item 70' }] })
  })

  it('fails closed on a looped cursor or a disconnected peer before loading another page', async () => {
    const loop = vi.fn(async () => ({ data: [], nextCursor: 'loop' }))
    await expect(reader(loop).readThreadForHistory('peer', 'thread', noop, goTextItem))
      .rejects.toMatchObject({ code: 'CODEX_INVALID_RESPONSE' })
    expect(loop).toHaveBeenCalledTimes(2)
    let closed = false
    const call = vi.fn(async () => {
      closed = true
      return { data: [{ id: 't', items: [prompt('old')] }], nextCursor: 'more' }
    })
    const check = () => { if (closed) throw new Error('disconnected') }
    await expect(reader(call).readThreadForHistory('peer', 'thread', check, goTextItem)).rejects.toThrow('disconnected')
    expect(call).toHaveBeenCalledTimes(1)
  })

  it('keeps oversized Unicode messages intact across independently replayable parts', () => {
    const text = 'x'.repeat(40959) + '\u{1F642}' + '\u4E2D\n\u0000'.repeat(100000)
    const thread = { ...header, turns: [{ id: 't', items: [prompt('question'), answer(text)] }] }
    const history = goCodexThreadHistory(thread, 'thread', undefined, undefined, true)
    const all = [...history.earlierEvents!, ...history.events]
    const parts = all.filter(e => e.type === 'assistant.message')
    expect(parts.length).toBeGreaterThan(1)
    expect(new Set(parts.map(e => e.anchor)).size).toBe(parts.length)
    expect(parts.map(e => (e.blocks as { text: string }[])[0]!.text).join('')).toBe(text)
    expect(parts.every(e => Buffer.byteLength(JSON.stringify(e)) < 48 * 1024)).toBe(true)
    expect(parts.every(e => !/[\uD800-\uDBFF]$/.test((e.blocks as { text: string }[])[0]!.text))).toBe(true)
    expect(Buffer.byteLength(JSON.stringify(history.events))).toBeLessThanOrEqual(768 * 1024)
    expect(all.every((event, i) => event.seq === i + 1)).toBe(true)
  })

  it('preserves original sequence gaps on a native-page fallback without exposing earlier messages to previews', () => {
    const records = Array.from({ length: 1003 }, (_, i) => ({
      event: { type: 'user/message', seq: 357 + i * 2, time: 0, data: { turn: i + 5, content: [{ type: 'text', text: 'entry ' + i }] } },
    }))
    const page = { header: { id: 'codex:thread', cwd: '/work' }, cursor: 2361, nextTurn: 1008, records, hasMore: true }
    const history = goCodexHistory(page, 'thread')
    expect(history.earlierEvents?.map(e => e.seq)).toEqual([358, 360, 362])
    expect(history.events[0]).toMatchObject({ seq: 364, turn: 8 })
    expect(goCodexHistory(page, 'thread', undefined, 3).earlierEvents).toBeUndefined()
  })
})
