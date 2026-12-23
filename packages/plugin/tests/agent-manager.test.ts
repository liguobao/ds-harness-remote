import { afterEach, describe, expect, it, vi } from 'vitest'
import { acpCwdWorkspaceId } from '../src/acp/virtual-catalog.js'
import { codexProjectWorkspaceId } from '../src/codex/virtual-catalog.js'
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import type { IncomingMessage, ServerResponse } from 'node:http'
import {
  buildTimeline,
  cacheHitRate,
  classifyToolKind,
  countDiffStats,
  extractEditToolDiff,
  extractLatestTodos,
  extractMentionQuery,
  extractSlashQuery,
  formatByteLimit,
  formatTokenCount,
  groupTimeline,
  hasVisibleAssistantReply,
  parseContextPressure,
  parseDiffLines,
  parseInlineMarkdown,
  parseMarkdownBlocks,
  parseTokenUsage,
  shortToolLabel,
  WORKSPACE_GIT_DIFF_MAX_LINES,
} from '../src/agent-manager/events.js'
import {
  clampDrawerWidth,
  DRAWER_WIDTH_DEFAULT,
  DRAWER_WIDTH_KEY,
  DRAWER_WIDTH_MAX,
  DRAWER_WIDTH_MIN,
  filterCommandPaletteItems,
  readDrawerWidth,
  sortThreadsForSidebar,
  writeDrawerWidth,
  type CommandPaletteItem,
} from '../src/agent-manager/ui/shared.js'
import { parseTeXToMathML } from '../src/agent-manager/math.js'
import { parseMermaidDiagram } from '../src/agent-manager/mermaid.js'
import { inferLangFromPath, tokenizeCode } from '../src/agent-manager/syntax.js'
import { AgentManager, formatWorkspaceFileRefs, sessionCapabilities, type AgentStreamFrame, type AgentStreamOpener, type Control } from '../src/agent-manager/model.js'
import { agentControl, agentStream } from '../src/agent-manager/service.js'
import {
  AGENT_HISTORY_DEFAULT_MESSAGES,
  AGENT_HISTORY_MAX_MESSAGES,
  applyLiveDelta,
  buildBoundedSnapshot,
  formatStreamRecord,
  isFatalStreamError,
  MAX_LIVE_DELTA_CHARS,
  MAX_STREAM_RECORDS,
  MAX_STREAM_SNAPSHOT_BUDGET,
  mergeStreamRecord,
  normalizeInboxQueue,
  parseAgentStreamFrame,
} from '../src/agent-manager/stream.js'
import { AgentAlerts, AgentWatch, keyOf } from '../src/agent-manager/watch.js'
import { ClientModeRuntime } from '../src/client-runtime.js'
import { AGENT_STREAM_ENDPOINT, CONTROL_RPC_PREFIX, registerControlRoute } from '../src/control-route.js'
import { exactSessionReady, mergePendingWorkspaceSelection } from '../src/client/navigation.js'
import type { RemoteStatus } from '../src/client/types.js'
import { boundedHistory, type SessionTarget } from '../src/remote-session-tools.js'

const target = (hostId: string, sessionId = 'same'): SessionTarget =>
  ({ hostId, backend: 'harness', workspaceId: 'project', sessionId })
const page = (seq: number) => ({
  status: 'idle',
  records: [{ type: 'assistant/message', seq, truncated: false,
    json: JSON.stringify({ event: { seq, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: `reply ${seq}` }] } } } }) }],
  nextCursor: null,
})

afterEach(() => vi.useRealTimers())

describe('Remote agent watch scheduling', () => {
  it('isolates slow hosts, splits nine targets and keeps idle sessions out of long waits', async () => {
    vi.useFakeTimers()
    const wait = vi.fn(async (targets: SessionTarget[], timeoutMs: number) => {
      if (targets[0].hostId === 'slow') return new Promise<never>(() => {})
      return { sessions: targets.map(t => ({ ...t, status: t.sessionId === '0' ? 'idle' as const :
        timeoutMs ? 'unknown' as const : 'running' as const })) }
    })
    const watch = new AgentWatch(wait, vi.fn())
    watch.follow(target('slow'))
    for (let i = 0; i < 9; i++) watch.follow(target('fast', String(i)))
    watch.follow(target('fast', '0'))
    await vi.advanceTimersByTimeAsync(10)
    expect(wait.mock.calls.map(([batch, ms]) => [batch.length, ms])).toEqual([[1, 0], [8, 0], [1, 0]])
    await vi.advanceTimersByTimeAsync(1000)
    expect(wait.mock.calls.at(-1)).toEqual([Array.from({ length: 8 }, (_, i) => target('fast', String(i + 1))), 30_000, expect.any(AbortSignal)])
    expect(watch.jobs.get(keyOf(target('fast', '1')))?.status).toBe('running')
    watch.close()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(wait).toHaveBeenCalledTimes(4)
  })

  it('keeps last confirmation across outages, backs off and ignores a removed target', async () => {
    vi.useFakeTimers()
    const t = target('a')
    const wait = vi.fn().mockResolvedValueOnce({ sessions: [{ ...t, status: 'idle' }] }).mockRejectedValue(new Error())
    const watch = new AgentWatch(wait, vi.fn())
    watch.follow(t)
    await vi.advanceTimersByTimeAsync(10)
    const confirmed = watch.jobs.get(keyOf(t))?.confirmed
    await vi.advanceTimersByTimeAsync(35_000)
    expect(watch.jobs.get(keyOf(t))).toMatchObject({ confirmed, offline: true, delay: 10_000 })
    watch.remove(t)
    await vi.advanceTimersByTimeAsync(100_000)
    expect(wait).toHaveBeenCalledTimes(3)
  })
})

describe('Manual session dispatch', () => {
  it('binds before sending, freezes on response loss and only reads to reconcile', async () => {
    vi.useFakeTimers()
    const calls: string[] = []
    const ids: string[] = []
    const storage = { setItem: vi.fn(), getItem: () => null }
    const control = vi.fn(async (endpoint, { args }) => {
      calls.push(endpoint)
      switch (endpoint) {
        case 'agents.sessions': return { sessions: [], nextOffset: null }
        case 'agents.create':
          ids.push(args.operationId)
          return { operationId: args.operationId, sessionId: 'new', status: 'accepted' }
        case 'agents.send':
          ids.push(args.operationId)
          expect(args.sessionId).toBe('new')
          throw new Error('lost')
        case 'agents.history': return page(3)
        case 'agents.receipt': return { operationId: args.operationId, status: 'not_found' }
        default: throw new Error('Unexpected route')
      }
    })
    const m = new AgentManager('scope', control as Control, vi.fn(), storage as unknown as Storage)
    const tab = m.open({ hostId: 'a', workspaceId: 'project', backend: 'claude' }, 'new')
    tab.draft = 'private task'
    await Promise.all([m.dispatch(tab), m.dispatch(tab)])
    expect(m.selected).toBe(keyOf({ ...target('a', 'new'), backend: 'claude' }))
    expect(new Set(ids).size).toBe(2)
    expect(tab.receipt).toEqual({ status: 'unknown', operationId: ids[1] })
    await m.reconcile(tab)
    await m.dispatch(tab)
    expect(calls).toEqual(['agents.sessions', 'agents.create', 'agents.send', 'agents.history', 'agents.receipt', 'agents.history'])
    expect(JSON.parse(storage.setItem.mock.calls.at(-1)![1])).toEqual({ favorites: [], watching: [tab.target] })
    m.close()
  })

  it('isolates identical session IDs and discards stale history after refresh and disposal', async () => {
    const pending: ((data: unknown) => void)[] = []
    const m = new AgentManager('scope', (() => new Promise<unknown>(resolve => pending.push(resolve))) as Control, vi.fn())
    const a = m.open(target('a'), 'A')
    a.draft = 'A only'
    const b = m.open(target('b'), 'B')
    const latest = m.read(a)
    pending[2](page(5))
    await latest
    pending[0](page(1))
    await Promise.resolve()
    expect(a.history?.records[0].seq).toBe(5)
    expect(m.selected).toBe(keyOf(target('b')))
    expect(b.draft).toBe('')
    m.close()
    pending[1](page(7))
    await Promise.resolve()
    expect(b.history).toBeUndefined()
    expect(m.tabs.size).toBe(0)
  })
})

it('baselines restored watches, alerts once per pending transition and tracks only new replies', async () => {
  vi.useFakeTimers()
  const item = target('other')
  const notify = vi.fn()
  let status = 'needs_user_input'
  let seq = 1
  const control = vi.fn(async (endpoint: string) => endpoint === 'agents.wait'
    ? { sessions: [{ ...item, status }] } : page(seq))
  const storage = { getItem: () => JSON.stringify({ watching: [item] }), setItem: vi.fn() }
  const m = new AgentManager('scope', control as Control, notify, storage as unknown as Storage)
  await vi.advanceTimersByTimeAsync(1)
  expect(notify).not.toHaveBeenCalled()
  status = 'idle'
  await vi.advanceTimersByTimeAsync(30_000)
  expect(m.unread.size).toBe(0)
  status = 'needs_user_input'
  seq++
  await vi.advanceTimersByTimeAsync(60_000)
  expect(notify).toHaveBeenCalledTimes(1)
  expect(notify).toHaveBeenCalledWith(item)
  expect(m.unread.has(keyOf(item))).toBe(true)
  m.setVisible(true)
  m.open(item, 'other')
  await vi.advanceTimersByTimeAsync(1)
  expect(m.unread.size).toBe(0)
  m.follow(item, false)
  m.close()
  expect(control.mock.calls.every(([route]) => route === 'agents.wait' || route === 'agents.history')).toBe(true)
})

it('queues ACP follow-ups while running, auto-drains on completion, and preserves unread replies while hidden', async () => {
  vi.useFakeTimers()
  const item = { ...target('a'), backend: 'claude' }
  let status = 'running'
  let seq = 1
  const control = vi.fn(async (endpoint: string, payload?: { args?: { operationId?: string } }) => {
    if (endpoint === 'agents.wait') return { sessions: [{ ...item, status }] }
    if (endpoint === 'agents.history') return { ...page(seq), status }
    return { operationId: payload?.args?.operationId, status: 'accepted' }
  })
  const m = new AgentManager('scope', control as Control, vi.fn())
  m.setVisible(true)
  const tab = m.open(item, 'Claude')
  m.follow(item, true)
  await vi.advanceTimersByTimeAsync(1)
  tab.draft = 'follow up'
  await m.dispatch(tab)
  expect(tab.draft).toBe('')
  expect(tab.localQueue?.map(row => row.text)).toEqual(['follow up'])
  expect(control.mock.calls.some(([route]) => route === 'agents.send')).toBe(false)
  status = 'idle'
  seq++
  await vi.advanceTimersByTimeAsync(1000)
  expect(tab.history).toEqual(page(2))
  expect(tab.localQueue).toBeUndefined()
  expect(control.mock.calls.filter(([route]) => route === 'agents.send')).toHaveLength(1)
  expect(m.unread.size).toBe(0)
  m.setVisible(false)
  seq++
  await vi.advanceTimersByTimeAsync(30_000)
  expect(tab.history).toEqual(page(2))
  expect(m.unread.has(keyOf(item))).toBe(true)
  m.setVisible(true)
  await vi.advanceTimersByTimeAsync(1)
  expect(tab.history).toEqual(page(3))
  expect(m.unread.size).toBe(0)
  tab.draft = 'second message'
  await m.dispatch(tab)
  expect(control.mock.calls.filter(([route]) => route === 'agents.send')).toHaveLength(2)
  m.close()
})

it('queues simultaneous requests once and retires foreground, resolved and removed targets', async () => {
  vi.useFakeTimers()
  const alerts = new AgentAlerts()
  const watch = new AgentWatch(async targets => ({ sessions: targets.map(t => ({ ...t, status: 'needs_user_input' })) }), vi.fn())
  const items = ['a', 'b', 'c', 'd'].map(id => target(id))
  for (const item of items) {
    watch.follow(item)
    alerts.add(item)
  }
  await vi.advanceTimersByTimeAsync(1)
  alerts.add(target('a'))
  expect(alerts.first()).toEqual(target('a'))
  alerts.dismiss(target('a'))
  expect(alerts.first()).toEqual(target('b'))
  watch.jobs.get(keyOf(target('c')))!.status = 'idle'
  alerts.prune(watch, 'b', true)
  expect(alerts.first()).toEqual(target('d'))
  watch.remove(target('d'))
  alerts.prune(watch, undefined, true)
  expect(alerts.first()).toBeUndefined()
  watch.close()
})

it('preserves earlier history across overlapping refreshes and ignores a retired watch response', async () => {
  vi.useFakeTimers()
  const item = target('a')
  let finish!: (value: unknown) => void
  const cursor = { throughSeq: 2, beforeSeq: 2 }
  const history = vi.fn()
    .mockResolvedValueOnce({ ...page(2), nextCursor: cursor })
    .mockResolvedValueOnce(page(1))
    .mockResolvedValueOnce({ records: [...page(2).records, ...page(3).records], status: 'idle', nextCursor: cursor })
    .mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    .mockResolvedValueOnce(page(4))
  const control = vi.fn(async (endpoint: string) => endpoint === 'agents.wait'
    ? { sessions: [{ ...item, status: 'idle' }] } : history())
  const m = new AgentManager('scope', control as Control, vi.fn())
  m.setVisible(true)
  const tab = m.open(item, 'Session')
  await vi.advanceTimersByTimeAsync(1)
  await m.read(tab, true)
  m.follow(item, true)
  await vi.advanceTimersByTimeAsync(1)
  expect(tab.history?.records.map(row => row.seq)).toEqual([1, 2, 3])
  expect(tab.history?.nextCursor).toBeNull()
  await vi.advanceTimersByTimeAsync(30_000)
  m.follow(item, false)
  m.follow(item, true)
  await vi.advanceTimersByTimeAsync(1)
  finish(page(99))
  await vi.advanceTimersByTimeAsync(1)
  expect(tab.history).toEqual(page(4))
  m.close()
})

it('requires current authority and workspace membership before opening the exact native session', () => {
  const pending = { targetDeviceId: 'a', workspaceId: 'project', backend: 'claude', sessionId: 'same', exact: true }
  const current: RemoteStatus = {
    mode: 'remote', available: true, connected: true, target: { deviceId: 'a', name: 'Host' },
    backend: 'claude', agentScope: 'login', workspaceSelection: pending, hostAuthorizationAvailable: true,
  }
  const workspaces = { phase: 'ready', items: [{ workspaceId: 'project', sessionIds: ['same'] }] }
  expect(mergePendingWorkspaceSelection(pending, { ...pending, sessionId: 'other' })).toEqual(pending)
  expect(exactSessionReady(pending, 'login', current, workspaces, ['same'])).toBe(true)
  expect(exactSessionReady(pending, 'previous', current, workspaces, ['same'])).toBe(false)
  expect(exactSessionReady(pending, 'login', current, workspaces, [])).toBe(false)
  expect(exactSessionReady(pending, 'login', current, {
    phase: 'ready', items: [{ workspaceId: 'project', sessionIds: [] }, { workspaceId: 'other', sessionIds: ['same'] }],
  }, ['same'])).toBe(false)
})

it('aborts shared observations only after the last target retires, including on shutdown', async () => {
  vi.useFakeTimers()
  const requests: AbortSignal[] = []
  const watch = new AgentWatch((_targets, _timeout, signal) => {
    requests.push(signal!)
    return new Promise((_resolve, reject) => signal!.addEventListener('abort', () => reject(new Error('closed'))))
  }, vi.fn())
  watch.follow(target('a'))
  watch.follow(target('a', 'second'))
  await vi.advanceTimersByTimeAsync(1)
  expect(requests).toHaveLength(1)
  watch.remove(target('a'))
  expect(requests[0].aborted).toBe(false)
  watch.follow(target('a', 'second'), true)
  expect(requests[0].aborted).toBe(true)
  await vi.advanceTimersByTimeAsync(1)
  expect(requests).toHaveLength(2)
  watch.close()
  expect(requests[1].aborted).toBe(true)
})

it('keeps a lost creation frozen on mismatched receipts and never sends during reconciliation', async () => {
  vi.useFakeTimers()
  let mismatch = true
  const control = vi.fn(async (route, { args }) => {
    if (route === 'agents.sessions') return { sessions: [], nextOffset: null }
    if (route === 'agents.create') throw new Error('response lost')
    if (route === 'agents.receipt') return {
      operationId: mismatch ? 'another' : args.operationId, status: 'accepted', sessionId: 'created',
    }
    if (route === 'agents.history') return page(0)
    throw new Error('unexpected')
  })
  const m = new AgentManager('scope', control as Control, vi.fn())
  const tab = m.open({ hostId: 'a', backend: 'harness', workspaceId: 'project' }, 'new')
  tab.draft = 'draft'
  await m.dispatch(tab)
  await m.reconcile(tab)
  expect(tab.target.sessionId).toBeUndefined()
  expect(m.canSend(tab)).toBe(false)
  m.closeTab(tab)
  expect(m.tabs.size).toBe(1)
  mismatch = false
  await m.reconcile(tab)
  expect(tab.target.sessionId).toBe('created')
  expect(tab.draft).toBe('draft')
  expect(control.mock.calls.map(([route]) => route)).toEqual([
    'agents.sessions', 'agents.create', 'agents.receipt', 'agents.sessions', 'agents.receipt', 'agents.history',
  ])
  m.close()
})

it('notifies about immediate approval after a new send, keeps watching closed tabs and interrupts only on request', async () => {
  vi.useFakeTimers()
  const item = target('a')
  const notify = vi.fn()
  const control = vi.fn(async (route, { args }) => {
    if (route === 'agents.wait') return { sessions: [{ ...item, status: 'needs_user_input' }] }
    if (route === 'agents.history') return page(1)
    return { status: 'accepted', operationId: args.operationId }
  })
  const m = new AgentManager('scope', control as Control, notify)
  const tab = m.open(item, 'one')
  await vi.advanceTimersByTimeAsync(1)
  tab.draft = 'one'
  await m.dispatch(tab)
  m.closeTab(tab)
  await vi.advanceTimersByTimeAsync(1)
  expect(notify.mock.calls).toEqual([[item]])
  expect(m.watch.jobs.size).toBe(1)
  expect(control.mock.calls.some(([route]) => route === 'agents.interrupt')).toBe(false)
  const reopened = m.open(item, 'one')
  await vi.advanceTimersByTimeAsync(1)
  await m.dispatch(reopened, true)
  m.follow(item, false)
  expect(control.mock.calls.filter(([route]) => route === 'agents.interrupt')).toHaveLength(1)
  expect(control.mock.calls.at(-1)?.[0]).toBe('agents.history')
  m.close()
})

it('refreshes settled and offline watches on refreshAll without cancelling active long waits', async () => {
  vi.useFakeTimers()
  const running = target('a', 'run')
  const idle = target('a', 'idle')
  let runningLongWaitSignal: AbortSignal | undefined
  const wait = vi.fn(async (targets: SessionTarget[], timeoutMs: number, signal?: AbortSignal) => {
    if (timeoutMs > 0 && targets.some(t => t.sessionId === 'run')) {
      runningLongWaitSignal = signal
      return new Promise<never>(() => {})
    }
    return { sessions: targets.map(t => ({ ...t, status: t.sessionId === 'run' ? 'running' as const : 'idle' as const })) }
  })
  const watch = new AgentWatch(wait, vi.fn())
  watch.follow(running)
  watch.follow(idle)
  await vi.advanceTimersByTimeAsync(10)
  const idleConfirmed = watch.jobs.get(keyOf(idle))?.confirmed
  await vi.advanceTimersByTimeAsync(1000)
  expect(runningLongWaitSignal).toBeDefined()
  expect(runningLongWaitSignal?.aborted).toBe(false)
  const before = wait.mock.calls.length
  watch.refreshAll()
  await vi.advanceTimersByTimeAsync(10)
  expect(runningLongWaitSignal?.aborted).toBe(false)
  expect(wait.mock.calls.length).toBe(before + 1)
  expect(wait.mock.calls.at(-1)?.[0]).toEqual([idle])
  expect(wait.mock.calls.at(-1)?.[1]).toBe(0)
  expect(watch.jobs.get(keyOf(idle))?.confirmed).toBeGreaterThanOrEqual(idleConfirmed!)
  watch.close()
})

it('deduplicates paginated session lists, tolerates corrupted saved entries and guards resetReceipt', async () => {
  const ws = { hostId: 'a', backend: 'harness', workspaceId: 'project' }
  const pages = [
    { sessions: [{ sessionId: 's1', title: 'Old 1' }, { sessionId: 's2', title: 'Keep 2' }], nextOffset: 2 },
    { sessions: [{ sessionId: 's2', title: 'Updated 2' }, { sessionId: 's3', title: 'New 3' }], nextOffset: null },
  ]
  const control = vi.fn(async (route: string, { args }: { args: { offset?: number } }) => {
    if (route === 'agents.sessions') return pages[args.offset ? 1 : 0]
    if (route === 'agents.wait') return { sessions: [] }
    throw new Error('unexpected')
  })
  const saved = {
    favorites: [
      { target: { hostId: '', backend: 'harness', workspaceId: 'bad' }, alias: 'Broken' },
      { target: ws, alias: 'Good' },
    ],
    watching: [
      { hostId: 'a', backend: 'harness', workspaceId: '', sessionId: 'bad' },
      { ...ws, sessionId: 'good' },
    ],
  }
  const storage = { getItem: () => JSON.stringify(saved), setItem: vi.fn() }
  const m = new AgentManager('scope', control as Control, vi.fn(), storage as unknown as Storage)
  expect([...m.favorites.values()].map(f => f.alias)).toEqual(['Good'])
  expect([...m.watch.jobs.values()].map(j => j.target.sessionId)).toEqual(['good'])

  await m.list(ws, 0)
  await m.list(ws, 2)
  expect(m.lists.get(keyOf(ws))?.sessions).toEqual([
    { sessionId: 's1', title: 'Old 1' },
    { sessionId: 's2', title: 'Updated 2' },
    { sessionId: 's3', title: 'New 3' },
  ])

  const tab = m.open({ ...ws, sessionId: 's1' }, 'S1')
  tab.draft = 'keep'
  tab.action = 'send'
  tab.receipt = { operationId: 'op', status: 'accepted' }
  m.resetReceipt(tab)
  expect(tab.receipt?.status).toBe('accepted')
  expect(tab.draft).toBe('keep')

  tab.receipt = { operationId: 'op', status: 'unknown' }
  tab.busy = true
  m.resetReceipt(tab)
  expect(tab.receipt?.status).toBe('unknown')

  tab.busy = false
  m.resetReceipt(tab)
  expect(tab.receipt).toBeUndefined()
  expect(tab.draft).toBe('')
  m.close()
})

describe('Timeline normalization and reply detection', () => {
  it('separates system reminders, injected context, reasoning, visible text and paired tool calls across backends', () => {
    const line = (seq: number, type: string, data: unknown, truncated = false) => ({
      seq, type, truncated, json: JSON.stringify({ type: 'event', event: { seq, type, data } }),
    })
    const records = [
      line(1, 'user/message', { source: { kind: 'agent-instructions' }, content: [{ type: 'text', text: 'AGENTS RULES' }] }),
      line(2, 'user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: '<system-reminder>internal note</system-reminder>\nFix bug' }] }),
      line(3, 'assistant/message', { message: { content: [{ type: 'reasoning', text: 'Plan first' }] } }),
      line(4, 'tool/call', { callId: 'c1', name: 'read_file', arguments: { path: 'a.ts' } }),
      line(5, 'tool/result', { message: { source: { callId: 'c1' }, content: [{ type: 'tool-result', toolCallId: 'c1', isError: true, content: [{ type: 'text', text: 'ENOENT' }] }] } }),
      line(6, 'assistant/message', { message: { content: [{ type: 'reasoning', text: 'Explain failure' }, { type: 'text', text: 'Missing **a.ts**' }] } }),
      { seq: 7, type: 'assistant/message', truncated: true, json: '{"event":{"data":{"message":{"content":[{"type":"text","text":"Partial answer"}]' },
      line(8, 'turn/end', { reason: { kind: 'error' } }),
    ]
    expect(hasVisibleAssistantReply(records[2]!)).toBe(false)
    expect(hasVisibleAssistantReply(records[5]!)).toBe(true)
    expect(hasVisibleAssistantReply(records[6]!)).toBe(true)

    const items = buildTimeline(records)
    expect(items.map(i => i.kind)).toEqual(['context', 'user', 'reasoning', 'tool', 'reasoning', 'assistant', 'assistant', 'turn'])
    expect(items[0]).toMatchObject({ kind: 'context', sourceKind: 'agent-instructions', text: 'AGENTS RULES' })
    expect(items[1]).toMatchObject({ kind: 'user', text: 'Fix bug', reminders: ['internal note'] })
    expect(items[3]).toMatchObject({ kind: 'tool', name: 'read_file', summary: 'a.ts', status: 'failed', outputText: 'ENOENT' })
    expect(items[6]).toMatchObject({ kind: 'assistant', text: 'Partial answer', truncated: true })
    expect(items[7]).toMatchObject({ kind: 'turn', phase: 'end', failed: true })

    expect(parseMarkdownBlocks('## Title\n\n- one\n- two\n\n```ts\nconst x = 1\n```').map(b => b.type)).toEqual(['heading', 'list', 'code'])
    expect(parseInlineMarkdown('Use `a.ts` and [docs](https://example.com) and [bad](javascript:alert(1))')).toEqual([
      { type: 'text', value: 'Use ' },
      { type: 'code', value: 'a.ts' },
      { type: 'text', value: ' and ' },
      { type: 'link', label: 'docs', href: 'https://example.com' },
      { type: 'text', value: ' and [bad](javascript:alert(1))' },
    ])
  })

  it('ignores reasoning-only assistant events for unread state, updates tab titles and sorts deduplicated older pages', async () => {
    vi.useFakeTimers()
    const item = target('a')
    const reasoningOnly = {
      status: 'idle',
      nextCursor: null,
      records: [{ seq: 2, type: 'assistant/message', truncated: false,
        json: JSON.stringify({ event: { seq: 2, type: 'assistant/message', data: { message: { content: [{ type: 'reasoning', text: 'thinking' }] } } } }) }],
    }
    const cursor = { throughSeq: 5, beforeSeq: 4 }
    const control = vi.fn(async (route: string, { args }: { args: { cursor?: unknown } }) => {
      if (route === 'agents.wait') return { sessions: [{ ...item, status: 'idle' }] }
      if (route === 'agents.history') {
        if (args.cursor) return { ...page(3), nextCursor: null }
        return { ...reasoningOnly, nextCursor: cursor }
      }
      throw new Error('unexpected')
    })
    const m = new AgentManager('scope', control as Control, vi.fn())
    const tab = m.open(item, item.sessionId)
    m.follow(item, true)
    await vi.advanceTimersByTimeAsync(1)
    expect(m.unread.size).toBe(0)
    m.open(item, 'Readable title')
    expect(tab.title).toBe('Readable title')
    await m.read(tab, true)
    expect(tab.history?.records.map(r => r.seq)).toEqual([2, 3])
    const readsBefore = control.mock.calls.filter(([r]) => r === 'agents.history').length
    await m.read(tab, true)
    expect(control.mock.calls.filter(([r]) => r === 'agents.history').length).toBe(readsBefore)
    m.close()
  })

  it('groups intermediate steps between user prompt and final reply, keeps live turns open and surfaces pending approvals', () => {
    const line = (seq: number, type: string, data: unknown) => ({
      seq, type, truncated: false, json: JSON.stringify({ type: 'event', event: { seq, type, data } }),
    })
    const items = buildTimeline([
      line(1, 'turn/start', {}),
      line(2, 'user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: 'Run checks' }] }),
      line(3, 'user/message', { source: { kind: 'agent-instructions' }, content: [{ type: 'text', text: 'rules' }] }),
      line(4, 'assistant/message', { message: { content: [{ type: 'reasoning', text: 'think 1' }, { type: 'text', text: 'Checking files...' }] } }),
      line(5, 'tool/call', { callId: 'c1', name: 'run', arguments: { command: 'test' } }),
      line(6, 'tool/result', { message: { source: { callId: 'c1' }, content: [{ type: 'tool-result', toolCallId: 'c1', isError: true, content: [{ type: 'text', text: 'fail' }] }] } }),
      line(7, 'other/debug', { info: true }),
      line(8, 'assistant/message', { message: { content: [{ type: 'reasoning', text: 'think 2' }] } }),
      line(9, 'assistant/message', { message: { content: [{ type: 'text', text: 'All done with findings.' }] } }),
      line(10, 'turn/end', { reason: 'done' }),
      line(11, 'user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: 'Next step' }] }),
      line(12, 'tool/call', { callId: 'c2', name: 'write', arguments: { path: 'x.ts' } }),
      line(13, 'approval/asked', { toolName: 'write' }),
    ])

    const grouped = groupTimeline(items, { isRunning: true, showRaw: false })
    expect(grouped.map(e => e.kind)).toEqual(['user', 'steps', 'assistant', 'user', 'steps', 'approval'])
    const firstSteps = grouped[1]
    expect(firstSteps).toMatchObject({
      kind: 'steps',
      completed: true,
      toolCount: 1,
      failedToolCount: 1,
      reasoningCount: 2,
      otherCount: 2, // context + intermediate assistant progress note
    })
    expect(grouped[2]).toMatchObject({ kind: 'assistant', text: 'All done with findings.' })
    const liveSteps = grouped[4]
    expect(liveSteps).toMatchObject({
      kind: 'steps',
      completed: false,
      toolCount: 1,
      failedToolCount: 0,
      reasoningCount: 0,
      otherCount: 0,
    })
    expect(grouped[5]).toMatchObject({ kind: 'approval', phase: 'asked', label: 'write' })

    const settled = groupTimeline(items, { isRunning: false, showRaw: true })
    expect(settled.map(e => e.kind)).toEqual(['steps', 'user', 'steps', 'assistant', 'turn', 'user', 'steps'])
    expect(settled[0]).toMatchObject({ kind: 'steps', completed: true, otherCount: 1 }) // turn/start
    expect(settled[2]).toMatchObject({ kind: 'steps', completed: true, otherCount: 3 }) // context + assistant note + other/debug
    expect(settled[6]).toMatchObject({ kind: 'steps', completed: true, toolCount: 1, otherCount: 1 }) // tool + approval
  })

  it('prefers tool descriptions over raw commands for object and JSON-string arguments and Harness view metadata', () => {
    const line = (seq: number, type: string, data: unknown, view?: unknown) => ({
      seq, type, truncated: false, json: JSON.stringify({ type: 'event', event: { seq, type, data }, ...(view ? { view } : {}) }),
    })
    const items = buildTimeline([
      line(1, 'tool/call', { callId: 'c1', name: 'Bash', arguments: { command: 'git status', description: 'Inspect working tree' } }),
      line(2, 'tool/call', { callId: 'c2', name: 'run_command', arguments: JSON.stringify({ CommandLine: 'ls -la', toolSummary: 'List workspace files' }) }),
      line(3, 'tool/call', { callId: 'c3', name: 'bash', arguments: JSON.stringify({ command: 'pnpm test' }) }, { for: 'call', view: { description: 'Run plugin test suite' } }),
      line(4, 'tool/call', { callId: 'c4', name: 'edit_file', arguments: JSON.stringify({ Path: '/repo/src/app.ts', Target: 'a', Replacement: 'b' }) }),
    ])
    expect(items.map(i => i.kind === 'tool' ? i.summary : '')).toEqual([
      'Inspect working tree',
      'List workspace files',
      'Run plugin test suite',
      '/repo/src/app.ts',
    ])
    expect(items[1]).toMatchObject({ kind: 'tool', argsText: '{\n  "CommandLine": "ls -la",\n  "toolSummary": "List workspace files"\n}' })
  })
})

describe('Model catalog and switching', () => {
  it('loads models for a non-codex session, switches model/effort and records failures cleanly', async () => {
    const item = { hostId: 'a', backend: 'harness', workspaceId: 'project', sessionId: 's1' }
    const catalog = {
      current: { provider: 'anthropic', model: 'claude-sonnet', reasoningEffort: 'medium' },
      routable: true,
      groups: [{
        id: 'anthropic',
        name: 'Anthropic',
        models: [{
          id: 'claude-sonnet',
          name: 'Claude Sonnet',
          reasoning: { efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }], defaultEffort: 'low' },
        }],
      }],
    }
    let failSelect = false
    const control = vi.fn(async (route: string, { args }: { args: Record<string, unknown> }) => {
      if (route === 'agents.history') return page(1)
      if (route === 'agents.models') return catalog
      if (route === 'agents.selectModel') {
        if (failSelect) throw new Error('MODEL_BUSY')
        return {
          provider: args.provider,
          model: args.model,
          ...(args.reasoningEffort ? { reasoningEffort: args.reasoningEffort } : {}),
        }
      }
      throw new Error(`unexpected ${route}`)
    })
    const m = new AgentManager('scope', control as Control, vi.fn())
    const tab = m.open(item, 'Chat')
    await m.loadModels(tab)
    expect(tab.models).toEqual(catalog)

    await m.selectModel(tab, { provider: 'anthropic', model: 'claude-sonnet', reasoningEffort: 'high' })
    expect(tab.models?.current).toEqual({ provider: 'anthropic', model: 'claude-sonnet', reasoningEffort: 'high' })
    expect(tab.modelError).toBeUndefined()
    expect(tab.selectingModel).toBe(false)

    failSelect = true
    await m.selectModel(tab, { provider: 'anthropic', model: 'claude-sonnet', reasoningEffort: 'low' })
    expect(tab.modelError).toBe('MODEL_BUSY')
    expect(tab.selectingModel).toBe(false)

    const codexTab = m.open({ ...item, backend: 'codex', sessionId: 'c1' }, 'Codex')
    await m.loadModels(codexTab)
    expect(codexTab.models?.current.model).toBe('claude-sonnet')
    expect(control.mock.calls.filter(([r, p]) => r === 'agents.models' && (p as { args: { backend: string } }).args.backend === 'codex')).toHaveLength(1)
    m.close()
  })

  it('routes agents.models and agents.selectModel through agentControl with strict validation', async () => {
    const getAgentSessionModels = vi.fn(async () => ({
      current: { provider: 'claude', model: 'sonnet' },
      routable: true,
      groups: [],
    }))
    const selectAgentSessionModel = vi.fn(async (_t, selection) => selection)
    const client = {
      devices: vi.fn(),
      discoverToolWorkspaces: vi.fn(),
      runSessionTool: vi.fn(),
      readAgentSessionHistory: vi.fn(),
      openAgentSession: vi.fn(),
      openAgentCodexWorkspace: vi.fn(),
      listAgentCodexSessions: vi.fn(),
      readAgentCodexHistory: vi.fn(),
      createAgentCodexSession: vi.fn(),
      sendAgentCodexMessage: vi.fn(),
      interruptAgentCodexSession: vi.fn(),
      getAgentCodexReceipt: vi.fn(),
      waitAgentCodexSessions: vi.fn(),
      listAgentDirectory: vi.fn(),
      createAgentWorkspace: vi.fn(),
      deleteAgentWorkspace: vi.fn(),
      renameAgentSession: vi.fn(),
      pinAgentSession: vi.fn(),
      archiveAgentSession: vi.fn(),
      forkAgentSession: vi.fn(),
      searchAgentSessions: vi.fn(),
      readAgentAttachment: vi.fn(),
      listAgentCommands: vi.fn(),
      compactAgentSession: vi.fn(),
      getAgentCompactionStatus: vi.fn(),
      listAgentFileReferences: vi.fn(),
      uploadAgentAttachment: vi.fn(),
      discardAgentStagedUpload: vi.fn(),
      sendAgentMessageWithAttachments: vi.fn(),
      getAgentAttachmentSendReceipt: vi.fn(),
      getAgentSessionModels,
      selectAgentSessionModel,
      getAgentSessionControls: vi.fn(),
      selectAgentSessionPermission: vi.fn(),
      selectAgentSessionMode: vi.fn(),
      selectAgentSessionPreset: vi.fn(),
      getAgentPendingInteractions: vi.fn(),
      respondAgentApproval: vi.fn(),
      answerAgentQuestion: vi.fn(),
      updateAgentQueue: vi.fn(),
      steerAgentCodexMessage: vi.fn(),
      uploadAgentWorkspaceFile: vi.fn(),
      holdAgentQuestionTimeout: vi.fn(),
      listAgentArchivedSessions: vi.fn(),
      getAgentGitStatus: vi.fn(),
      getAgentGitDiff: vi.fn(),
      getAgentGitTurns: vi.fn(),
      listAgentWorkspaceFiles: vi.fn(),
      readAgentWorkspaceFile: vi.fn(),
      downloadAgentWorkspaceFile: vi.fn(),
    }
    const signal = new AbortController().signal
    const valid = { hostId: 'h1', backend: 'claude', workspaceId: 'ws1', sessionId: 's1' }

    await expect(agentControl(client, 'agents.models', { scope: 's', args: valid }, () => 's', signal))
      .resolves.toMatchObject({ current: { provider: 'claude', model: 'sonnet' } })
    expect(getAgentSessionModels).toHaveBeenCalledWith(valid, signal)

    await expect(agentControl(client, 'agents.selectModel', {
      scope: 's',
      args: { ...valid, provider: 'claude', model: 'opus', reasoningEffort: 'high' },
    }, () => 's', signal)).resolves.toEqual({ provider: 'claude', model: 'opus', reasoningEffort: 'high' })
    expect(selectAgentSessionModel).toHaveBeenCalledWith(valid, { provider: 'claude', model: 'opus', reasoningEffort: 'high' }, signal)

    await expect(agentControl(client, 'agents.models', {
      scope: 's',
      args: { ...valid, backend: 'codex' },
    }, () => 's', signal)).rejects.toThrow()
    await expect(agentControl(client, 'agents.selectModel', {
      scope: 's',
      args: { ...valid, provider: 'claude', model: 'opus', extra: true },
    }, () => 's', signal)).rejects.toThrow()
  })
})

describe('Session controls (permission, mode, preset)', () => {
  it('validates agents.controls, selectPermission, selectMode and selectPreset strictly in agentControl', async () => {
    const getAgentSessionControls = vi.fn(async () => ({
      permissions: { current: 'workspace-write', options: [{ value: 'workspace-write', name: 'Workspace write' }] },
    }))
    const selectAgentSessionPermission = vi.fn(async (_t, preset: string) => ({ status: 'accepted' as const, value: preset }))
    const selectAgentSessionMode = vi.fn(async (_t, modeId: string) => ({ status: 'accepted' as const, value: modeId }))
    const selectAgentSessionPreset = vi.fn(async (_t, preset: string) => ({ status: 'accepted' as const, value: preset }))
    const client = {
      devices: vi.fn(),
      discoverToolWorkspaces: vi.fn(),
      runSessionTool: vi.fn(),
      readAgentSessionHistory: vi.fn(),
      openAgentSession: vi.fn(),
      openAgentCodexWorkspace: vi.fn(),
      listAgentCodexSessions: vi.fn(),
      readAgentCodexHistory: vi.fn(),
      createAgentCodexSession: vi.fn(),
      sendAgentCodexMessage: vi.fn(),
      interruptAgentCodexSession: vi.fn(),
      getAgentCodexReceipt: vi.fn(),
      waitAgentCodexSessions: vi.fn(),
      listAgentDirectory: vi.fn(),
      createAgentWorkspace: vi.fn(),
      deleteAgentWorkspace: vi.fn(),
      renameAgentSession: vi.fn(),
      pinAgentSession: vi.fn(),
      archiveAgentSession: vi.fn(),
      forkAgentSession: vi.fn(),
      searchAgentSessions: vi.fn(),
      readAgentAttachment: vi.fn(),
      listAgentCommands: vi.fn(),
      compactAgentSession: vi.fn(),
      getAgentCompactionStatus: vi.fn(),
      listAgentFileReferences: vi.fn(),
      uploadAgentAttachment: vi.fn(),
      discardAgentStagedUpload: vi.fn(),
      sendAgentMessageWithAttachments: vi.fn(),
      getAgentAttachmentSendReceipt: vi.fn(),
      getAgentSessionModels: vi.fn(),
      selectAgentSessionModel: vi.fn(),
      getAgentSessionControls,
      selectAgentSessionPermission,
      selectAgentSessionMode,
      selectAgentSessionPreset,
      getAgentPendingInteractions: vi.fn(),
      respondAgentApproval: vi.fn(),
      answerAgentQuestion: vi.fn(),
      updateAgentQueue: vi.fn(),
      steerAgentCodexMessage: vi.fn(),
      uploadAgentWorkspaceFile: vi.fn(),
      holdAgentQuestionTimeout: vi.fn(),
      listAgentArchivedSessions: vi.fn(),
      getAgentGitStatus: vi.fn(),
      getAgentGitDiff: vi.fn(),
      getAgentGitTurns: vi.fn(),
      listAgentWorkspaceFiles: vi.fn(),
      readAgentWorkspaceFile: vi.fn(),
      downloadAgentWorkspaceFile: vi.fn(),
    }
    const signal = new AbortController().signal
    const acp = { hostId: 'h1', backend: 'claude', workspaceId: 'ws1', sessionId: 's1' }
    const harness = { hostId: 'h1', backend: 'harness', workspaceId: 'ws1', sessionId: 's2' }

    await expect(agentControl(client, 'agents.controls', { scope: 's', args: acp }, () => 's', signal))
      .resolves.toMatchObject({ permissions: { current: 'workspace-write' } })
    expect(getAgentSessionControls).toHaveBeenCalledWith(acp, signal)
    await expect(agentControl(client, 'agents.controls', { scope: 's', args: harness }, () => 's', signal))
      .resolves.toMatchObject({ permissions: { current: 'workspace-write' } })
    await expect(agentControl(client, 'agents.controls', { scope: 's', args: { ...acp, backend: 'codex' } }, () => 's', signal))
      .rejects.toThrow()
    await expect(agentControl(client, 'agents.controls', { scope: 's', args: { ...acp, extra: 1 } }, () => 's', signal))
      .rejects.toThrow()

    await expect(agentControl(client, 'agents.selectPermission', {
      scope: 's', args: { ...acp, preset: 'workspace-write' },
    }, () => 's', signal)).resolves.toEqual({ status: 'accepted', value: 'workspace-write' })
    await expect(agentControl(client, 'agents.selectPermission', {
      scope: 's', args: { ...acp, preset: 'danger-full-access' },
    }, () => 's', signal)).resolves.toEqual({ status: 'accepted', value: 'danger-full-access' })
    await expect(agentControl(client, 'agents.selectPermission', {
      scope: 's', args: { ...acp, preset: 'read-only' },
    }, () => 's', signal)).rejects.toThrow()
    await expect(agentControl(client, 'agents.selectPermission', {
      scope: 's', args: { ...acp, preset: 'allow_session' },
    }, () => 's', signal)).rejects.toThrow()

    await expect(agentControl(client, 'agents.selectPermission', {
      scope: 's', args: { ...harness, preset: 'read-only' },
    }, () => 's', signal)).resolves.toEqual({ status: 'accepted', value: 'read-only' })
    await expect(agentControl(client, 'agents.selectPermission', {
      scope: 's', args: { ...harness, preset: 'custom' },
    }, () => 's', signal)).rejects.toThrow()
    await expect(agentControl(client, 'agents.selectPermission', {
      scope: 's', args: { ...harness, preset: 'read-only; rm -rf /' },
    }, () => 's', signal)).rejects.toThrow()
    await expect(agentControl(client, 'agents.selectPermission', {
      scope: 's', args: { ...harness, preset: 'foo bar' },
    }, () => 's', signal)).rejects.toThrow()

    await expect(agentControl(client, 'agents.selectMode', {
      scope: 's', args: { ...acp, modeId: 'plan' },
    }, () => 's', signal)).resolves.toEqual({ status: 'accepted', value: 'plan' })
    expect(selectAgentSessionMode).toHaveBeenCalledWith(acp, 'plan', signal)
    await expect(agentControl(client, 'agents.selectMode', {
      scope: 's', args: { ...harness, modeId: 'plan' },
    }, () => 's', signal)).rejects.toThrow()
    await expect(agentControl(client, 'agents.selectMode', {
      scope: 's', args: { ...acp, backend: 'codex', modeId: 'plan' },
    }, () => 's', signal)).rejects.toThrow()
    await expect(agentControl(client, 'agents.selectMode', {
      scope: 's', args: { ...acp, modeId: 'plan\nnext' },
    }, () => 's', signal)).rejects.toThrow()
    await expect(agentControl(client, 'agents.selectMode', {
      scope: 's', args: { ...acp, modeId: 'plan', extra: true },
    }, () => 's', signal)).rejects.toThrow()

    await expect(agentControl(client, 'agents.selectPreset', {
      scope: 's', args: { ...harness, preset: 'standard' },
    }, () => 's', signal)).resolves.toEqual({ status: 'accepted', value: 'standard' })
    expect(selectAgentSessionPreset).toHaveBeenCalledWith(harness, 'standard', signal)
    await expect(agentControl(client, 'agents.selectPreset', {
      scope: 's', args: { ...harness, preset: 'My_Preset' },
    }, () => 's', signal)).resolves.toEqual({ status: 'accepted', value: 'My_Preset' })
    await expect(agentControl(client, 'agents.selectPreset', {
      scope: 's', args: { ...acp, preset: 'standard' },
    }, () => 's', signal)).rejects.toThrow()
    await expect(agentControl(client, 'agents.selectPreset', {
      scope: 's', args: { ...harness, preset: 'bad\npreset' },
    }, () => 's', signal)).rejects.toThrow()
    await expect(agentControl(client, 'agents.selectPreset', {
      scope: 's', args: { ...harness, preset: '   ' },
    }, () => 's', signal)).rejects.toThrow()
  })

  it('loads controls safely, drops stale loads, blocks double submits, and preserves state on failure', async () => {
    const harnessItem = { hostId: 'a', backend: 'harness', workspaceId: 'project', sessionId: 's1' }
    const acpItem = { hostId: 'a', backend: 'claude', workspaceId: 'project', sessionId: 'c1' }
    const pendingLoads: Array<(v: unknown) => void> = []
    let releaseSelect!: (v: unknown) => void
    let selectCalls = 0
    const snapshot = {
      permissions: {
        current: 'read-only',
        options: [
          { value: 'read-only', name: 'Read only' },
          { value: 'workspace-write', name: 'Workspace write' },
        ],
      },
      presets: {
        current: 'standard',
        options: [
          { id: 'standard', name: 'Standard', isDefault: true },
          { id: 'ptc', name: 'PTC' },
        ],
      },
    }
    const control = vi.fn(async (route: string, { args }: { args: Record<string, unknown> }) => {
      if (route === 'agents.history') return page(1)
      if (route === 'agents.controls') {
        return new Promise(resolve => pendingLoads.push(resolve))
      }
      if (route === 'agents.selectPermission') {
        selectCalls++
        return new Promise(resolve => { releaseSelect = resolve })
      }
      if (route === 'agents.selectPreset') {
        return { status: 'rejected', reason: 'PRESET_LOCKED' }
      }
      if (route === 'agents.selectMode') {
        throw new Error('network down')
      }
      throw new Error(`unexpected ${route}: ${String(args.sessionId)}`)
    })

    const m = new AgentManager('scope', control as Control, vi.fn())
    const tab = m.open(harnessItem, 'Harness')
    tab.draft = 'keep this draft'

    // Out-of-order loadControls responses: older must be discarded.
    const first = m.loadControls(tab)
    const second = m.loadControls(tab)
    pendingLoads[1]!(snapshot)
    await second
    pendingLoads[0]!({ permissions: { current: 'stale', options: [] } })
    await first
    expect(tab.controls).toEqual(snapshot)

    // Codex sessions now load controls in Module D2.
    const codexTab = m.open({ ...harnessItem, backend: 'codex', sessionId: 'x1' }, 'Codex')
    const codexLoad = m.loadControls(codexTab)
    pendingLoads.at(-1)!(snapshot)
    await codexLoad
    expect(codexTab.controls).toEqual(snapshot)

    // Double submit is prevented and accepted result updates current + refreshes controls.
    const p1 = m.selectPermission(tab, 'workspace-write')
    const p2 = m.selectPermission(tab, 'danger-full-access')
    expect(selectCalls).toBe(1)
    releaseSelect({ status: 'accepted', value: 'workspace-write' })
    await Promise.all([p1, p2])
    expect(tab.controls?.permissions?.current).toBe('workspace-write')
    expect(tab.controlError).toBeUndefined()
    expect(tab.selectingControl).toBe(false)
    pendingLoads.at(-1)?.({
      ...snapshot,
      permissions: { ...snapshot.permissions, current: 'workspace-write' },
    })
    await Promise.resolve()

    // Rejected preset keeps previous state & draft and sets controlError.
    await m.selectPreset(tab, 'ptc')
    expect(tab.controls?.presets?.current).toBe('standard')
    expect(tab.draft).toBe('keep this draft')
    expect(tab.controlError).toBe('PRESET_LOCKED')
    expect(tab.selectingControl).toBe(false)

    // Thrown mode switch keeps previous state & draft and sets generic controlError.
    const acpTab = m.open(acpItem, 'Claude')
    acpTab.draft = 'acp draft'
    acpTab.controls = { modes: { current: 'agent', options: [{ id: 'agent', name: 'Agent' }, { id: 'plan', name: 'Plan' }] } }
    await m.selectMode(acpTab, 'plan')
    expect(acpTab.controls.modes?.current).toBe('agent')
    expect(acpTab.draft).toBe('acp draft')
    expect(acpTab.controlError).toBe('CONTROL_SELECT_FAILED')
    expect(acpTab.selectingControl).toBe(false)

    m.close()
  })

  function createRuntimeHarness(
    rpcImpl: (method: string, params: unknown, signal?: AbortSignal) => Promise<unknown>,
    features: Record<string, boolean> = { remoteGateway: true, acpSessionTools: true, claude: true },
  ) {
    const eventListeners = new Set<(event: { event: string; data: unknown }) => void>()
    const closeListeners = new Set<() => void>()
    const emit = (event: string, data: unknown) => {
      for (const listener of eventListeners) listener({ event, data })
    }
    const client = {
      rpc: vi.fn((method: string, params: unknown, signal?: AbortSignal) => rpcImpl(method, params, signal)),
      onEvent: (listener: (event: { event: string; data: unknown }) => void) => {
        eventListeners.add(listener)
        return () => { eventListeners.delete(listener) }
      },
      onClose: (listener: () => void) => {
        closeListeners.add(listener)
        return () => { closeListeners.delete(listener) }
      },
      getStats: () => ({ connected: true }),
    }
    const runtime = Object.create(ClientModeRuntime.prototype) as ClientModeRuntime
    ;(runtime as unknown as {
      withToolRemote: <T>(hostId: string, signal: AbortSignal, fn: (remote: unknown, active: AbortSignal) => Promise<T>) => Promise<T>
    }).withToolRemote = async (_hostId, signal, fn) => fn({ client, features }, signal)
    return { runtime, rpc: client.rpc, emit }
  }

  it('rejects ACP cross-workspace sessionId via dsh/sessionStatus before reading or mutating', async () => {
    const wsPath = '/repo/ws-a'
    const wsId = acpCwdWorkspaceId(wsPath, 'claude')
    const acpTarget = { hostId: 'h1', backend: 'claude', workspaceId: wsId, sessionId: 'claude:foreign-session' }
    const { runtime, rpc } = createRuntimeHarness(async (method, params) => {
      expect(method).toBe('agent.acp.call')
      const call = params as { method: string; params: Record<string, unknown> }
      if (call.method === 'dsh/workspaceList') return [{ path: wsPath, title: 'WS A' }]
      if (call.method === 'dsh/sessionStatus') {
        expect(call.params).toEqual({ backend: 'claude', workspacePath: wsPath, sessionId: 'foreign-session' })
        throw Object.assign(new Error('foreign workspace'), { code: 'ACP_WORKSPACE_UNAVAILABLE' })
      }
      throw new Error(`unexpected ACP method: ${call.method}`)
    })
    const signal = new AbortController().signal

    await expect(runtime.getAgentSessionControls(acpTarget, signal)).rejects.toMatchObject({ code: 'ACP_WORKSPACE_UNAVAILABLE' })
    await expect(runtime.selectAgentSessionPermission(acpTarget, 'workspace-write', signal)).rejects.toMatchObject({ code: 'ACP_WORKSPACE_UNAVAILABLE' })
    await expect(runtime.selectAgentSessionMode(acpTarget, 'plan', signal)).rejects.toMatchObject({ code: 'ACP_WORKSPACE_UNAVAILABLE' })
    const calledMethods = rpc.mock.calls.map(([, p]) => (p as { method: string }).method)
    expect(calledMethods).not.toContain('dsh/sessionModes')
    expect(calledMethods).not.toContain('dsh/selectPermission')
    expect(calledMethods).not.toContain('session/set_mode')
  })

  it('maps ACP remote RPC error codes, rethrows aborts, validates confirmed preset, and falls back to history modes', async () => {
    const wsPath = '/repo/ws-a'
    const wsId = acpCwdWorkspaceId(wsPath, 'claude')
    const acpTarget = { hostId: 'h1', backend: 'claude', workspaceId: wsId, sessionId: 'claude:s1' }
    let permOutcome: () => Promise<unknown> = async () => ({ preset: 'unexpected-preset' })
    let modeOutcome: () => Promise<unknown> = async () => ({ currentModeId: 'plan' })
    let modesCallOutcome: () => Promise<unknown> = async () => { throw new Error('modes unsupported') }
    let historyModes: unknown = { currentModeId: 'agent', availableModes: [{ id: 'agent', name: 'Agent' }, { id: 'plan', name: 'Plan' }] }
    const transferBuffers = new Map<string, string[]>()
    const { runtime } = createRuntimeHarness(async (method, params) => {
      if (method === 'agent.acp.transfer.open') {
        const { transferId } = params as { transferId: string }
        transferBuffers.set(transferId, [])
        return {}
      }
      if (method === 'agent.acp.transfer.chunk') {
        const { transferId, index, data } = params as { transferId: string; index: number; data: string }
        transferBuffers.get(transferId)![index] = data
        return {}
      }
      if (method === 'agent.acp.transfer.commit') {
        const { transferId } = params as { transferId: string }
        const raw = Buffer.concat((transferBuffers.get(transferId) ?? []).map(c => Buffer.from(c, 'base64'))).toString('utf8')
        const decoded = JSON.parse(raw) as { method: string; params: Record<string, unknown> }
        if (decoded.method === 'dsh/sessionHistory') {
          return { kind: 'inline', response: { events: [], permissionPreset: 'danger-full-access', modes: historyModes } }
        }
        throw new Error(`unexpected transfer ${decoded.method}`)
      }
      const call = params as { method: string; params: Record<string, unknown> }
      if (call.method === 'dsh/workspaceList') return [{ path: wsPath }]
      if (call.method === 'dsh/sessionStatus') return { status: 'idle' }
      if (call.method === 'dsh/sessionModes') return modesCallOutcome()
      if (call.method === 'dsh/selectPermission') return permOutcome()
      if (call.method === 'session/set_mode') return modeOutcome()
      throw new Error(`unexpected ${call.method}`)
    })
    const signal = new AbortController().signal

    // Fallback to history modes + permissionPreset.
    await expect(runtime.getAgentSessionControls(acpTarget, signal)).resolves.toMatchObject({
      permissions: { current: 'danger-full-access' },
      modes: { current: 'agent', options: [{ id: 'agent', name: 'Agent' }, { id: 'plan', name: 'Plan' }] },
    })

    // Omit modes when unavailable everywhere while preserving permissions.
    modesCallOutcome = async () => ({ availableModes: [] })
    historyModes = undefined
    const degraded = await runtime.getAgentSessionControls(acpTarget, signal)
    expect(degraded.modes).toBeUndefined()
    expect(degraded.permissions?.current).toBe('danger-full-access')

    // Non-allowlisted confirmed preset falls back to requested preset.
    await expect(runtime.selectAgentSessionPermission(acpTarget, 'workspace-write', signal))
      .resolves.toEqual({ status: 'accepted', value: 'workspace-write' })

    // Remote RPC plain Error+{code} mappings.
    for (const [code, expected] of [
      ['PROMPT_IN_PROGRESS', 'PROMPT_IN_PROGRESS'],
      ['CURSOR_SESSION_OWNED', 'PERMISSION_REJECTED'],
      ['METHOD_NOT_ALLOWED', 'PERMISSION_REJECTED'],
    ] as const) {
      permOutcome = async () => { throw Object.assign(new Error(code), { code }) }
      await expect(runtime.selectAgentSessionPermission(acpTarget, 'workspace-write', signal))
        .resolves.toEqual({ status: 'rejected', reason: expected })
    }
    for (const [code, expected] of [
      ['PROMPT_IN_PROGRESS', 'PROMPT_IN_PROGRESS'],
      ['METHOD_NOT_ALLOWED', 'MODE_UNAVAILABLE'],
      ['METHOD_NOT_FOUND', 'MODE_UNAVAILABLE'],
      ['CURSOR_UNAVAILABLE', 'MODE_UNAVAILABLE'],
    ] as const) {
      modeOutcome = async () => { throw Object.assign(new Error(code), { code }) }
      await expect(runtime.selectAgentSessionMode(acpTarget, 'plan', signal))
        .resolves.toEqual({ status: 'rejected', reason: expected })
    }

    // Aborted signals must rethrow instead of returning rejected CONTROL_SELECT_FAILED.
    const ac = new AbortController()
    permOutcome = async () => {
      ac.abort(new Error('cancelled'))
      throw Object.assign(new Error('cancelled'), { name: 'AbortError' })
    }
    await expect(runtime.selectAgentSessionPermission(acpTarget, 'workspace-write', ac.signal)).rejects.toThrow('cancelled')
  })

  it('verifies Harness workspace/follow ownership, executes /permission with readback, and maps agentPresets/select errors', async () => {
    const harnessTarget = { hostId: 'h1', backend: 'harness', workspaceId: 'ws1', sessionId: 's1' }
    let allowedSessionIds = ['s1']
    let readbackPermission = 'read-only'
    let commandCalls: Array<Record<string, unknown>> = []
    let presetDispatchResult: unknown = { ok: true, value: 'ptc' }
    const { runtime, emit } = createRuntimeHarness(async (method, params) => {
      if (method === 'harness.transport.describe') return { capabilities: [] }
      if (method === 'harness.remote.stream.close') return {}
      if (method === 'harness.remote.stream.open') {
        const { streamId } = params as { streamId: string }
        queueMicrotask(() => {
          emit('harness.remote.frame', {
            streamId,
            hasValue: true,
            value: { type: 'baseline', value: { items: [{ workspaceId: 'ws1', sessionIds: allowedSessionIds }] } },
          })
        })
        return {}
      }
      if (method === 'harness.remote.call') {
        const req = params as { endpoint: string; payload: { args: Record<string, unknown> } }
        if (req.endpoint === 'commands/execute') {
          commandCalls.push(req.payload.args)
          return { ok: true, value: { result: { kind: 'success' } } }
        }
        if (req.endpoint === 'session/list') {
          return {
            ok: true,
            value: {
              items: [{
                sessionId: 's1',
                projections: { values: { permissions: { currentValue: readbackPermission } } },
              }],
            },
          }
        }
        if (req.endpoint === 'agentPresets/select') {
          return presetDispatchResult
        }
      }
      throw new Error(`unexpected ${method}`)
    })
    const signal = new AbortController().signal

    // Foreign sessionId rejected by workspace/follow baseline.
    allowedSessionIds = ['other-session']
    await expect(runtime.selectAgentSessionPermission(harnessTarget, 'read-only', signal))
      .rejects.toMatchObject({ code: 'SESSION_NOT_IN_WORKSPACE' })
    expect(commandCalls).toHaveLength(0)

    // Matching sessionId executes /permission with submittedAttachments: [] (no images key) and confirms projection.
    allowedSessionIds = ['s1']
    readbackPermission = 'read-only'
    await expect(runtime.selectAgentSessionPermission(harnessTarget, 'read-only', signal))
      .resolves.toEqual({ status: 'accepted', value: 'read-only' })
    expect(commandCalls).toEqual([{ agentId: 's1', line: '/permission read-only', submittedAttachments: [] }])
    expect('images' in commandCalls[0]!).toBe(false)

    // Mismatched readback projection fails closed.
    readbackPermission = 'workspace-write'
    await expect(runtime.selectAgentSessionPermission(harnessTarget, 'read-only', signal))
      .resolves.toEqual({ status: 'rejected', reason: 'PERMISSION_REJECTED' })

    // agentPresets/select error mapping.
    for (const [code, expected] of [
      ['agent-preset/locked', 'PRESET_LOCKED'],
      ['agent-preset/invalid', 'PRESET_BROKEN'],
      ['agent-preset/not-found', 'PRESET_NOT_FOUND'],
      ['agent-preset/conflict', 'AGENT_PRESETS_UNAVAILABLE'],
      ['gateway/method-not-found', 'AGENT_PRESETS_UNAVAILABLE'],
      ['gateway/invocation-unavailable', 'AGENT_PRESETS_UNAVAILABLE'],
    ] as const) {
      presetDispatchResult = { ok: false, error: { code, message: code, details: {} } }
      await expect(runtime.selectAgentSessionPreset(harnessTarget, 'ptc', signal))
        .resolves.toEqual({ status: 'rejected', reason: expected })
    }
  })
})

describe('Active tab real-time streaming', () => {
  it('compacts, deduplicates, caps memory windows, applies deltas, and validates NDJSON frames', () => {
    const compacted = formatStreamRecord({
      type: 'event',
      event: {
        seq: 1,
        type: 'assistant/message',
        data: { stream: [{ type: 'text-delta', text: 'a' }], message: { content: [{ type: 'text', text: 'hi' }] } },
      },
    })
    expect(compacted?.truncated).toBe(false)
    expect(JSON.parse(compacted!.json).event.data.stream).toBeUndefined()

    const header = formatStreamRecord({
      type: 'event',
      event: {
        seq: 2,
        type: 'request/header',
        data: { header: { system: 'huge', tools: ['a'], model: 'x' } },
      },
    })
    expect(JSON.parse(header!.json).event.data.header).toEqual({ model: 'x' })

    let merged = mergeStreamRecord([compacted!], { ...compacted!, json: '{"v":2}' }, 2)
    expect(merged).toHaveLength(1)
    expect(merged[0]!.json).toBe('{"v":2}')
    merged = mergeStreamRecord(merged, header!, 2)
    merged = mergeStreamRecord(merged, { seq: 3, type: 'turn/end', json: '{}', truncated: false }, 2)
    expect(merged.map(r => r.seq)).toEqual([2, 3])

    let delta = applyLiveDelta(undefined, { textDelta: 'Hel' })
    delta = applyLiveDelta(delta, { textDelta: 'lo', reasoningDelta: 'think' })
    expect(delta).toEqual({ text: 'Hello', reasoning: 'think' })
    const capped = applyLiveDelta({ text: 'a'.repeat(MAX_LIVE_DELTA_CHARS - 2), reasoning: '' }, { textDelta: 'bcdef' })
    expect(capped?.text.length).toBe(MAX_LIVE_DELTA_CHARS)
    expect(applyLiveDelta(delta, { reset: true })).toBeUndefined()

    expect(parseAgentStreamFrame('{"type":"heartbeat"}')).toEqual({ type: 'heartbeat' })
    expect(parseAgentStreamFrame('{"type":"status","status":"running"}')).toEqual({ type: 'status', status: 'running' })
    expect(parseAgentStreamFrame('{"type":"status","status":"bogus"}')).toBeUndefined()
    expect(parseAgentStreamFrame('not-json')).toBeUndefined()
    expect(parseAgentStreamFrame('   ')).toBeUndefined()
  })

  it('rejects codex, extra keys, and stale authority mid-stream in agentStream', async () => {
    let authority: string | undefined = 's1'
    const emitted: AgentStreamFrame[] = []
    const client = {
      streamAgentSession: vi.fn(async (_t, emit: (f: AgentStreamFrame) => void) => {
        emit({ type: 'status', status: 'running' })
        authority = 's2'
        emit({ type: 'status', status: 'idle' })
      }),
    }
    const signal = new AbortController().signal
    const valid = { hostId: 'h1', backend: 'harness', workspaceId: 'ws1', sessionId: 's1' }

    await expect(agentStream(client, { scope: 's1', args: { ...valid, backend: 'codex' } }, () => authority, f => emitted.push(f), signal))
      .rejects.toThrow()
    await expect(agentStream(client, { scope: 's1', args: { ...valid, extra: true } }, () => authority, f => emitted.push(f), signal))
      .rejects.toThrow()
    await expect(agentStream(client, { scope: 's1', args: valid }, () => authority, f => emitted.push(f), signal))
      .rejects.toThrow('Authority changed')
    expect(emitted).toEqual([{ type: 'status', status: 'running' }])
  })

  it('routes POST agents.stream through registerControlRoute, aborts on close, and 404s when omitted', async () => {
    const invokeRoute = async (serveAgentStream?: (payload: unknown, res: ServerResponse, signal: AbortSignal) => Promise<void>) => {
      let registered!: (req: IncomingMessage, res: ServerResponse) => Promise<void>
      registerControlRoute(
        { requestRejection: () => undefined, rpc: {} },
        async () => ({ ok: true, value: null }),
        { register: route => { registered = route.handler as typeof registered; return () => undefined } },
        undefined,
        undefined,
        serveAgentStream,
      )
      const body = JSON.stringify({
        type: 'client-request',
        rpcId: 'r1',
        method: AGENT_STREAM_ENDPOINT,
        payload: { scope: 's1', args: { hostId: 'h1', backend: 'harness', workspaceId: 'ws1', sessionId: 's1' } },
      })
      const req = Object.assign(new EventEmitter(), {
        method: 'POST',
        url: `${CONTROL_RPC_PREFIX}/${AGENT_STREAM_ENDPOINT}`,
        headers: { 'content-type': 'application/json' },
        complete: true,
        async *[Symbol.asyncIterator]() { yield Buffer.from(body) },
      }) as unknown as IncomingMessage
      let statusCode = 0
      const res = Object.assign(new EventEmitter(), {
        headersSent: false,
        writableEnded: false,
        destroyed: false,
        writeHead(code: number) { statusCode = code; this.headersSent = true; return this },
        end() { this.writableEnded = true },
      }) as unknown as ServerResponse
      await registered(req, res)
      return { statusCode, res }
    }

    const missing = await invokeRoute(undefined)
    expect(missing.statusCode).toBe(404)

    let seenPayload: unknown
    const present = await invokeRoute(async (payload, res) => {
      seenPayload = payload
      res.writeHead(200)
      res.end()
    })
    expect(present.statusCode).toBe(200)
    expect(seenPayload).toEqual({ scope: 's1', args: { hostId: 'h1', backend: 'harness', workspaceId: 'ws1', sessionId: 's1' } })
  })

  it('aborts agents.stream signal when response closes prematurely', async () => {
    let registered!: (req: IncomingMessage, res: ServerResponse) => Promise<void>
    let aborted = false
    registerControlRoute(
      { requestRejection: () => undefined, rpc: {} },
      async () => ({ ok: true, value: null }),
      { register: route => { registered = route.handler as typeof registered; return () => undefined } },
      undefined,
      undefined,
      async (_payload, res, signal) => {
        res.writeHead(200)
        await new Promise<void>(resolve => {
          signal.addEventListener('abort', () => { aborted = true; resolve() }, { once: true })
        })
      },
    )
    const body = JSON.stringify({ type: 'client-request', rpcId: 'r1', method: AGENT_STREAM_ENDPOINT, payload: {} })
    const req = Object.assign(new EventEmitter(), {
      method: 'POST',
      url: `${CONTROL_RPC_PREFIX}/${AGENT_STREAM_ENDPOINT}`,
      headers: { 'content-type': 'application/json' },
      complete: true,
      async *[Symbol.asyncIterator]() { yield Buffer.from(body) },
    }) as unknown as IncomingMessage
    const res = Object.assign(new EventEmitter(), {
      headersSent: false,
      writableEnded: false,
      destroyed: false,
      writeHead() { this.headersSent = true; return this },
      end() { this.writableEnded = true },
    }) as unknown as ServerResponse
    const pending = registered(req, res)
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(aborted).toBe(false)
    res.emit('close')
    await pending
    expect(aborted).toBe(true)
  })

  it('streams Harness snapshot, assistant deltas, durable records, and status transitions', async () => {
    const harnessTarget = { hostId: 'h1', backend: 'harness', workspaceId: 'ws1', sessionId: 's1' }
    const listeners = new Set<(e: { event: string; data: unknown }) => void>()
    const emit = (event: string, data: unknown) => { for (const l of listeners) l({ event, data }) }
    const client = {
      rpc: vi.fn(async (method: string, params: unknown) => {
        if (method === 'harness.transport.describe') return { capabilities: [] }
        if (method === 'harness.remote.stream.close') return {}
        if (method === 'harness.remote.call') return { ok: true, value: { items: [{ sessionId: 's1', running: true }] } }
        if (method === 'harness.remote.stream.open') {
          const { streamId, endpoint } = params as { streamId: string; endpoint: string }
          queueMicrotask(() => {
            if (endpoint === 'workspace/follow') {
              emit('harness.remote.frame', {
                streamId, hasValue: true,
                value: { type: 'baseline', value: { items: [{ workspaceId: 'ws1', sessionIds: ['s1'] }] } },
              })
            } else if (endpoint === 'session/follow') {
              emit('harness.remote.frame', {
                streamId, hasValue: true,
                value: { type: 'snapshot', cursor: 1, hasMore: false, records: [{ type: 'event', event: { seq: 1, type: 'turn/start', data: {} } }] },
              })
              emit('harness.remote.frame', {
                streamId, hasValue: true,
                value: { type: 'assistant-stream', frame: { type: 'chunk', chunk: { type: 'text-delta', text: 'Hel' } } },
              })
              emit('harness.remote.frame', {
                streamId, hasValue: true,
                value: { type: 'event', event: { seq: 2, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Hello' }] } } } },
              })
              emit('harness.remote.frame', {
                streamId, hasValue: true,
                value: { type: 'event', event: { seq: 3, type: 'turn/end', data: { reason: 'completed' } } },
              })
              emit('harness.remote.stream.closed', { streamId, reason: 'done' })
            }
          })
          return {}
        }
        throw new Error(`unexpected ${method}`)
      }),
      onEvent: (l: (e: { event: string; data: unknown }) => void) => { listeners.add(l); return () => { listeners.delete(l) } },
      onClose: () => () => {},
      getStats: () => ({ connected: true }),
    }
    const runtime = Object.create(ClientModeRuntime.prototype) as ClientModeRuntime
    Object.assign(runtime, { agentInteractions: new Map(), agentInteractionOps: new Map() })
    ;(runtime as unknown as {
      withToolRemote: <T>(hostId: string, signal: AbortSignal, fn: (remote: unknown, active: AbortSignal) => Promise<T>) => Promise<T>
    }).withToolRemote = async (_hostId, signal, fn) => fn({ client, features: { remoteGateway: true } }, signal)

    const frames: AgentStreamFrame[] = []
    await runtime.streamAgentSession(harnessTarget, f => frames.push(f), new AbortController().signal)
    expect(frames[0]).toMatchObject({ type: 'snapshot', status: 'running' })
    expect(frames).toContainEqual({ type: 'delta', textDelta: 'Hel' })
    expect(frames).toContainEqual({ type: 'delta', reset: true })
    expect(frames).toContainEqual({ type: 'status', status: 'idle' })
    expect(frames.some(f => f.type === 'record' && f.record.seq === 2 && f.record.type === 'assistant/message')).toBe(true)
  })

  it('streams ACP snapshot, live chunks, tool calls, prompt completion, and closes on abort', async () => {
    const wsPath = '/repo/ws-a'
    const wsId = acpCwdWorkspaceId(wsPath, 'claude')
    const acpTarget = { hostId: 'h1', backend: 'claude', workspaceId: wsId, sessionId: 'claude:s1' }
    const listeners = new Set<(e: { event: string; data: unknown }) => void>()
    const emit = (event: string, data: unknown) => { for (const l of listeners) l({ event, data }) }
    const transferBuffers = new Map<string, string[]>()
    let closedStream = false
    const ac = new AbortController()
    const client = {
      rpc: vi.fn(async (method: string, params: unknown) => {
        if (method === 'agent.acp.transfer.open') {
          transferBuffers.set((params as { transferId: string }).transferId, [])
          return {}
        }
        if (method === 'agent.acp.transfer.chunk') {
          const { transferId, index, data } = params as { transferId: string; index: number; data: string }
          transferBuffers.get(transferId)![index] = data
          return {}
        }
        if (method === 'agent.acp.transfer.commit') {
          return { kind: 'inline', response: { events: [], hasMore: false } }
        }
        if (method === 'agent.acp.stream.open') {
          const { streamId, sessionId } = params as { streamId: string; sessionId: string }
          setTimeout(() => {
            emit('agent.acp.frame', { streamId, sessionId, frame: { method: 'session/update', params: { update: { sessionUpdate: 'agent_thought_chunk', content: { text: 'plan' } } } } })
            emit('agent.acp.frame', { streamId, sessionId, frame: { method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { text: 'Hi' } } } } })
            emit('agent.acp.frame', { streamId, sessionId, frame: { method: 'session/update', params: { update: { sessionUpdate: 'tool_call', toolCallId: 't1', title: 'Bash', status: 'in_progress' } } } })
            emit('agent.acp.frame', { streamId, sessionId, frame: { method: 'session/update', params: { update: { sessionUpdate: 'prompt_completed' } } } })
            setTimeout(() => ac.abort(), 5)
          }, 5)
          return {}
        }
        if (method === 'agent.acp.stream.close') {
          closedStream = true
          return {}
        }
        const call = params as { method: string; params: Record<string, unknown> }
        if (call.method === 'dsh/workspaceList') return [{ path: wsPath }]
        if (call.method === 'dsh/sessionStatus') return { status: 'idle' }
        throw new Error(`unexpected ${call.method}`)
      }),
      onEvent: (l: (e: { event: string; data: unknown }) => void) => { listeners.add(l); return () => { listeners.delete(l) } },
      onClose: () => () => {},
      getStats: () => ({ connected: true }),
    }
    const runtime = Object.create(ClientModeRuntime.prototype) as ClientModeRuntime
    Object.assign(runtime, { agentInteractions: new Map(), agentInteractionOps: new Map() })
    ;(runtime as unknown as {
      withToolRemote: <T>(hostId: string, signal: AbortSignal, fn: (remote: unknown, active: AbortSignal) => Promise<T>) => Promise<T>
    }).withToolRemote = async (_hostId, signal, fn) => fn({ client, features: { acpSessionTools: true, claude: true } }, signal)

    const frames: AgentStreamFrame[] = []
    await runtime.streamAgentSession(acpTarget, f => frames.push(f), ac.signal)
    expect(frames[0]).toMatchObject({ type: 'snapshot', status: 'idle' })
    expect(frames).toContainEqual({ type: 'delta', reasoningDelta: 'plan' })
    expect(frames).toContainEqual({ type: 'delta', textDelta: 'Hi' })
    expect(frames.some(f => f.type === 'record' && f.record.type === 'tool/call')).toBe(true)
    expect(frames).toContainEqual({ type: 'delta', reset: true })
    expect(frames.some(f => f.type === 'record' && f.record.type === 'turn/end')).toBe(true)
    expect(closedStream).toBe(true)
  })

  it('manages single active tab stream lifecycle, stale frames, merging, and backoff reconnect', async () => {
    vi.useFakeTimers()
    const opened: Array<{
      target: SessionTarget
      onFrame: (f: AgentStreamFrame) => void
      signal: AbortSignal
      fail: () => void
    }> = []
    const openStream: AgentStreamOpener = (payload, onFrame, signal) => new Promise((_resolve, reject) => {
      const fail = () => reject(new Error('stream dropped'))
      signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
      opened.push({ target: payload.args, onFrame, signal, fail })
    })
    const control = vi.fn(async (route: string) => route === 'agents.history' ? page(1) : { sessions: [] })
    const m = new AgentManager('scope', control as Control, vi.fn(), undefined, openStream)

    // Hidden: no stream opened.
    const tabA = m.open(target('a', 's1'), 'A')
    expect(opened).toHaveLength(0)

    // Visible: opens stream for active non-Codex tab.
    m.setVisible(true)
    expect(opened).toHaveLength(1)
    expect(opened[0]!.target.sessionId).toBe('s1')

    // Deliver delta + durable record + status idle clears liveDelta.
    opened[0]!.onFrame({ type: 'delta', textDelta: 'streaming…' })
    expect(tabA.liveDelta?.text).toBe('streaming…')
    opened[0]!.onFrame({ type: 'record', record: page(2).records[0]! })
    expect(tabA.liveDelta).toBeUndefined()
    expect(tabA.history?.records.some(r => r.seq === 2)).toBe(true)

    // Switching to Codex tab aborts old stream and opens a Codex stream (Module D2).
    const tabCodex = m.open({ hostId: 'a', backend: 'codex', workspaceId: 'ws', sessionId: 'c1' }, 'Codex')
    expect(opened[0]!.signal.aborted).toBe(true)
    expect(opened).toHaveLength(2)
    expect(opened[1]!.target.backend).toBe('codex')

    // Late frame on aborted stream is discarded.
    opened[0]!.onFrame({ type: 'delta', textDelta: 'STALE' })
    expect(tabA.liveDelta).toBeUndefined()

    // Switch back to tabA -> aborts Codex stream, opens new stream; disconnect triggers 1s -> 2s backoff, reset on valid frame.
    m.open(target('a', 's1'), 'A')
    expect(opened[1]!.signal.aborted).toBe(true)
    expect(opened).toHaveLength(3)
    opened[2]!.fail()
    await Promise.resolve()
    await vi.advanceTimersByTimeAsync(999)
    expect(opened).toHaveLength(3)
    await vi.advanceTimersByTimeAsync(1)
    expect(opened).toHaveLength(4)
    opened[3]!.fail()
    await Promise.resolve()
    await vi.advanceTimersByTimeAsync(1999)
    expect(opened).toHaveLength(4)
    await vi.advanceTimersByTimeAsync(1)
    expect(opened).toHaveLength(5)
    opened[4]!.onFrame({ type: 'status', status: 'running' })
    opened[4]!.fail()
    await Promise.resolve()
    await vi.advanceTimersByTimeAsync(1000)
    expect(opened).toHaveLength(6)

    // Hiding page aborts immediately.
    m.setVisible(false)
    expect(opened[5]!.signal.aborted).toBe(true)

    // Closing manager cleans up without errors.
    m.setVisible(true)
    expect(opened).toHaveLength(7)
    m.closeTab(tabCodex)
    m.close()
    expect(opened[6]!.signal.aborted).toBe(true)
  })

  it('deduplicates ACP tool_call_update rows, preserves content/terminal_output, and guards late prompt_completed reconcile', async () => {
    const wsPath = '/repo/ws-a'
    const wsId = acpCwdWorkspaceId(wsPath, 'claude')
    const acpTarget = { hostId: 'h1', backend: 'claude', workspaceId: wsId, sessionId: 'claude:s1' }
    const listeners = new Set<(e: { event: string; data: unknown }) => void>()
    const emit = (event: string, data: unknown) => { for (const l of listeners) l({ event, data }) }
    let historyCalls = 0
    let resolveLateReconcile!: (v: unknown) => void
    const ac = new AbortController()
    const client = {
      rpc: vi.fn(async (method: string, params: unknown) => {
        if (method === 'agent.acp.transfer.open' || method === 'agent.acp.transfer.chunk') return {}
        if (method === 'agent.acp.transfer.commit') {
          historyCalls++
          if (historyCalls === 1) return { kind: 'inline', response: { events: [], hasMore: false } }
          return new Promise(resolve => { resolveLateReconcile = resolve })
        }
        if (method === 'agent.acp.stream.open') {
          const { streamId, sessionId } = params as { streamId: string; sessionId: string }
          setTimeout(() => {
            emit('agent.acp.frame', { streamId, sessionId, frame: { method: 'session/update', params: { update: { sessionUpdate: 'tool_call', toolCallId: 't1', title: 'Bash', rawInput: { command: 'ls' }, status: 'in_progress' } } } })
            emit('agent.acp.frame', { streamId, sessionId, frame: { method: 'session/update', params: { update: { sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'in_progress' } } } })
            emit('agent.acp.frame', { streamId, sessionId, frame: { method: 'session/update', params: { update: { sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'pending' } } } })
            emit('agent.acp.frame', { streamId, sessionId, frame: { method: 'session/update', params: { update: { sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed', content: [{ type: 'text', text: 'ok-content' }], _meta: { terminal_output: { data: 'term-out' } } } } } })
            emit('agent.acp.frame', { streamId, sessionId, frame: { method: 'session/update', params: { update: { sessionUpdate: 'prompt_completed' } } } })
            setTimeout(() => {
              // Start a second turn BEFORE the first prompt_completed reconcile finishes.
              emit('agent.acp.frame', { streamId, sessionId, frame: { method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { text: 'turn-2' } } } } })
              resolveLateReconcile({ kind: 'inline', response: { events: [{ seq: 99, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'stale-turn-1' }] } } }], hasMore: false } })
              setTimeout(() => ac.abort(), 10)
            }, 5)
          }, 5)
          return {}
        }
        if (method === 'agent.acp.stream.close') return {}
        const call = params as { method: string }
        if (call.method === 'dsh/workspaceList') return [{ path: wsPath }]
        if (call.method === 'dsh/sessionStatus') return { status: 'idle' }
        throw new Error(`unexpected ${call.method}`)
      }),
      onEvent: (l: (e: { event: string; data: unknown }) => void) => { listeners.add(l); return () => { listeners.delete(l) } },
      onClose: () => () => {},
      getStats: () => ({ connected: true }),
    }
    const runtime = Object.create(ClientModeRuntime.prototype) as ClientModeRuntime
    Object.assign(runtime, { agentInteractions: new Map(), agentInteractionOps: new Map() })
    ;(runtime as unknown as {
      withToolRemote: <T>(hostId: string, signal: AbortSignal, fn: (remote: unknown, active: AbortSignal) => Promise<T>) => Promise<T>
    }).withToolRemote = async (_hostId, signal, fn) => fn({ client, features: { acpSessionTools: true, claude: true } }, signal)

    const frames: AgentStreamFrame[] = []
    await runtime.streamAgentSession(acpTarget, f => frames.push(f), ac.signal)

    const toolCalls = frames.filter(f => f.type === 'record' && f.record.type === 'tool/call')
    const toolResults = frames.filter(f => f.type === 'record' && f.record.type === 'tool/result')
    expect(toolCalls).toHaveLength(1)
    expect(toolResults).toHaveLength(1)
    const timeline = buildTimeline(frames.flatMap(f => f.type === 'record' ? [f.record] : []))
    expect(timeline.filter(i => i.kind === 'tool')).toEqual([
      expect.objectContaining({ name: 'Bash', status: 'done', outputText: 'ok-content' }),
    ])
    // The stale reconcile snapshot with seq 99 must be discarded because turn 2 already started.
    expect(frames.some(f => f.type === 'snapshot' && f.records.some(r => r.seq === 99))).toBe(false)
    expect(frames).toContainEqual({ type: 'delta', textDelta: 'turn-2' })
  })

  it('infers running from activeAttempt when session/list fails and stops heartbeat when agentScope changes', async () => {
    vi.useFakeTimers()
    const harnessTarget = { hostId: 'h1', backend: 'harness', workspaceId: 'ws1', sessionId: 's1' }
    const listeners = new Set<(e: { event: string; data: unknown }) => void>()
    const emit = (event: string, data: unknown) => { for (const l of listeners) l({ event, data }) }
    const client = {
      rpc: vi.fn(async (method: string, params: unknown) => {
        if (method === 'harness.transport.describe') return { capabilities: [] }
        if (method === 'harness.remote.stream.close') return {}
        if (method === 'harness.remote.call') throw new Error('session/list failed')
        if (method === 'harness.remote.stream.open') {
          const { streamId, endpoint } = params as { streamId: string; endpoint: string }
          queueMicrotask(() => {
            if (endpoint === 'workspace/follow') {
              emit('harness.remote.frame', {
                streamId, hasValue: true,
                value: { type: 'baseline', value: { items: [{ workspaceId: 'ws1', sessionIds: ['s1'] }] } },
              })
            } else if (endpoint === 'session/follow') {
              emit('harness.remote.frame', {
                streamId, hasValue: true,
                value: {
                  type: 'snapshot', cursor: 5, hasMore: true, records: [],
                  assistantStream: { activeAttempt: { attemptId: 'a1', stream: [{ chunk: { type: 'text-delta', text: 'live' } }] } },
                },
              })
            }
          })
          return {}
        }
        throw new Error(`unexpected ${method}`)
      }),
      onEvent: (l: (e: { event: string; data: unknown }) => void) => { listeners.add(l); return () => { listeners.delete(l) } },
      onClose: () => () => {},
      getStats: () => ({ connected: true }),
    }
    let scope: string | undefined = 'scope-1'
    const runtime = Object.create(ClientModeRuntime.prototype) as ClientModeRuntime
    Object.assign(runtime, {
      sessionLifetime: new AbortController(),
      agentLifetime: new AbortController(),
      agentInteractions: new Map(),
      agentInteractionOps: new Map(),
      agentScope: () => scope,
      withToolRemote: async (_hostId: string, signal: AbortSignal, fn: (remote: unknown, active: AbortSignal) => Promise<unknown>) =>
        fn({ client, features: { remoteGateway: true } }, signal),
    })

    const chunks: string[] = []
    let ended = false
    const responseObj = {
      headersSent: false,
      writableEnded: false,
      destroyed: false,
      writeHead() { responseObj.headersSent = true; return responseObj },
      write(chunk: string) { chunks.push(chunk); return true },
      end() { responseObj.writableEnded = true; ended = true },
    }
    const response = responseObj as unknown as ServerResponse

    const serving = runtime.serveAgentStream({ scope: 'scope-1', args: harnessTarget }, response, new AbortController().signal)
    await vi.advanceTimersByTimeAsync(10)
    const parsed = chunks.map(c => parseAgentStreamFrame(c))
    expect(parsed[0]).toMatchObject({ type: 'snapshot', status: 'running' })
    expect(parsed[1]).toEqual({ type: 'queue', items: [] })
    expect(parsed[2]).toEqual({ type: 'delta', textDelta: 'live' })

    // Flip scope and advance to the 15s heartbeat tick -> stream aborts cleanly without emitting heartbeat.
    scope = 'scope-2'
    await vi.advanceTimersByTimeAsync(15_000)
    await serving
    expect(ended).toBe(true)
    expect(parsed.some(f => f?.type === 'heartbeat')).toBe(false)
    expect(chunks.map(c => parseAgentStreamFrame(c)).some(f => f?.type === 'heartbeat')).toBe(false)
  })

  it('prevents stale read() from regressing streamed state, keeps cursor aligned when trimming, ignores heartbeat backoff reset, and stops on fatal errors', async () => {
    vi.useFakeTimers()
    const opened: Array<{
      onFrame: (f: AgentStreamFrame) => void
      fail: (err: unknown) => void
    }> = []
    const openStream: AgentStreamOpener = (_payload, onFrame, signal) => new Promise((_resolve, reject) => {
      const fail = (err: unknown) => reject(err)
      signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
      opened.push({ onFrame, fail })
    })
    let resolveRead!: (v: unknown) => void
    let rejectRead!: (e: unknown) => void
    let readCount = 0
    const control = vi.fn((route: string) => {
      if (route === 'agents.history') {
        readCount++
        if (readCount === 1) return new Promise(resolve => { resolveRead = resolve })
        return new Promise((_resolve, reject) => { rejectRead = reject })
      }
      return Promise.resolve({ sessions: [] })
    })
    const m = new AgentManager('scope', control as Control, vi.fn(), undefined, openStream)
    m.setVisible(true)
    const tab = m.open(target('a', 's1'), 'A')

    // Stream delivers newer snapshot BEFORE first read() resolves.
    opened[0]!.onFrame({ type: 'snapshot', status: 'running', records: page(10).records, nextCursor: { throughSeq: 10, beforeSeq: 10 } })
    resolveRead(page(1))
    await Promise.resolve()
    expect(tab.history?.records[0]!.seq).toBe(10)

    // Second read() fails AFTER a newer stream record -> must NOT set tab.error = true.
    const r2 = m.read(tab)
    opened[0]!.onFrame({ type: 'record', record: page(11).records[0]! })
    rejectRead(new Error('unary read timeout'))
    await r2
    expect(tab.error).toBe(false)
    expect(tab.history?.records.map(r => r.seq)).toEqual([10, 11])

    // Trimming past MAX_STREAM_RECORDS updates nextCursor.beforeSeq to records[0].seq.
    const many = Array.from({ length: MAX_STREAM_RECORDS }, (_, i) => ({
      seq: i + 100, type: 'assistant/message', json: '{}', truncated: false,
    }))
    opened[0]!.onFrame({ type: 'snapshot', status: 'idle', records: many, nextCursor: { throughSeq: 600, beforeSeq: 100 } })
    opened[0]!.onFrame({ type: 'record', record: { seq: MAX_STREAM_RECORDS + 100, type: 'turn/end', json: '{}', truncated: false } })
    expect(tab.history?.records).toHaveLength(MAX_STREAM_RECORDS)
    expect(tab.history?.records[0]!.seq).toBe(101)
    expect(tab.history?.nextCursor).toEqual({ throughSeq: 600, beforeSeq: 101 })

    // Heartbeat must NOT reset reconnect backoff (1s -> heartbeat -> 2s).
    opened[0]!.fail(new Error('drop 1'))
    await Promise.resolve()
    await vi.advanceTimersByTimeAsync(1_000)
    expect(opened).toHaveLength(2)
    opened[1]!.onFrame({ type: 'heartbeat' })
    opened[1]!.fail(new Error('drop 2'))
    await Promise.resolve()
    await vi.advanceTimersByTimeAsync(1_999)
    expect(opened).toHaveLength(2)
    await vi.advanceTimersByTimeAsync(1)
    expect(opened).toHaveLength(3)

    // Fatal error (HTTP 400/403/404) stops retrying permanently.
    const fatal = Object.assign(new Error('Stream unavailable (403)'), { fatal: true, status: 403 })
    expect(isFatalStreamError(fatal)).toBe(true)
    opened[2]!.fail(fatal)
    await Promise.resolve()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(opened).toHaveLength(3)

    m.close()
  })
})

describe('In-workbench approvals and user questions', () => {
  it('enforces single-use decisions, strict schemas, and scoped operationIds in agentControl', async () => {
    const getAgentPendingInteractions = vi.fn(async () => ({ items: [] }))
    const respondAgentApproval = vi.fn(async (_t: unknown, _h: string, _d: string, _op: string) => ({ status: 'accepted' as const }))
    const answerAgentQuestion = vi.fn(async () => ({ status: 'accepted' as const }))
    const client = {
      devices: vi.fn(),
      discoverToolWorkspaces: vi.fn(),
      runSessionTool: vi.fn(),
      readAgentSessionHistory: vi.fn(),
      openAgentSession: vi.fn(),
      openAgentCodexWorkspace: vi.fn(),
      listAgentCodexSessions: vi.fn(),
      readAgentCodexHistory: vi.fn(),
      createAgentCodexSession: vi.fn(),
      sendAgentCodexMessage: vi.fn(),
      interruptAgentCodexSession: vi.fn(),
      getAgentCodexReceipt: vi.fn(),
      waitAgentCodexSessions: vi.fn(),
      listAgentDirectory: vi.fn(),
      createAgentWorkspace: vi.fn(),
      deleteAgentWorkspace: vi.fn(),
      renameAgentSession: vi.fn(),
      pinAgentSession: vi.fn(),
      archiveAgentSession: vi.fn(),
      forkAgentSession: vi.fn(),
      searchAgentSessions: vi.fn(),
      readAgentAttachment: vi.fn(),
      listAgentCommands: vi.fn(),
      compactAgentSession: vi.fn(),
      getAgentCompactionStatus: vi.fn(),
      listAgentFileReferences: vi.fn(),
      uploadAgentAttachment: vi.fn(),
      discardAgentStagedUpload: vi.fn(),
      sendAgentMessageWithAttachments: vi.fn(),
      getAgentAttachmentSendReceipt: vi.fn(),
      getAgentSessionModels: vi.fn(),
      selectAgentSessionModel: vi.fn(),
      getAgentSessionControls: vi.fn(),
      selectAgentSessionPermission: vi.fn(),
      selectAgentSessionMode: vi.fn(),
      selectAgentSessionPreset: vi.fn(),
      getAgentPendingInteractions,
      respondAgentApproval,
      answerAgentQuestion,
      updateAgentQueue: vi.fn(),
      steerAgentCodexMessage: vi.fn(),
      uploadAgentWorkspaceFile: vi.fn(),
      holdAgentQuestionTimeout: vi.fn(),
      listAgentArchivedSessions: vi.fn(),
      getAgentGitStatus: vi.fn(),
      getAgentGitDiff: vi.fn(),
      getAgentGitTurns: vi.fn(),
      listAgentWorkspaceFiles: vi.fn(),
      readAgentWorkspaceFile: vi.fn(),
      downloadAgentWorkspaceFile: vi.fn(),
    }
    const signal = new AbortController().signal
    const valid = { hostId: 'h1', backend: 'claude', workspaceId: 'ws1', sessionId: 's1' }
    const opId = 'op_1234567890abcdef'

    await expect(agentControl(client, 'agents.pendingInteractions', { scope: 's', args: valid }, () => 's', signal))
      .resolves.toEqual({ items: [] })
    await expect(agentControl(client, 'agents.pendingInteractions', { scope: 's', args: { ...valid, backend: 'codex' } }, () => 's', signal))
      .rejects.toThrow()

    for (const decision of ['allow-once', 'reject-once', 'cancel'] as const) {
      await expect(agentControl(client, 'agents.respondApproval', {
        scope: 's', args: { ...valid, operationId: opId, requestHandle: 'req-1', decision },
      }, () => 's', signal)).resolves.toEqual({ status: 'accepted' })
    }
    const firstScoped = respondAgentApproval.mock.calls[0]![3]
    await agentControl(client, 'agents.respondApproval', {
      scope: 's2', args: { ...valid, operationId: opId, requestHandle: 'req-1', decision: 'allow-once' },
    }, () => 's2', signal)
    expect(respondAgentApproval.mock.calls[3]![3]).not.toBe(firstScoped)

    // Strictly reject persistent grants, codex, short opId, and extra keys.
    for (const bad of ['allow_session', 'allow-always', 'allow', 'auto']) {
      await expect(agentControl(client, 'agents.respondApproval', {
        scope: 's', args: { ...valid, operationId: opId, requestHandle: 'req-1', decision: bad },
      }, () => 's', signal)).rejects.toThrow()
    }
    await expect(agentControl(client, 'agents.respondApproval', {
      scope: 's', args: { ...valid, operationId: 'short', requestHandle: 'req-1', decision: 'allow-once' },
    }, () => 's', signal)).rejects.toThrow()
    await expect(agentControl(client, 'agents.respondApproval', {
      scope: 's', args: { ...valid, operationId: opId, requestHandle: 'req-1', decision: 'allow-once', extra: true },
    }, () => 's', signal)).rejects.toThrow()

    await expect(agentControl(client, 'agents.answerQuestion', {
      scope: 's', args: { ...valid, operationId: opId, requestId: 'q-1', answers: [{ id: 'a', selected: ['Yes'] }] },
    }, () => 's', signal)).resolves.toEqual({ status: 'accepted' })
    await expect(agentControl(client, 'agents.answerQuestion', {
      scope: 's', args: { ...valid, operationId: opId, requestId: 'q-1', answers: [] },
    }, () => 's', signal)).rejects.toThrow()
    await expect(agentControl(client, 'agents.answerQuestion', {
      scope: 's', args: { ...valid, backend: 'codex', operationId: opId, requestId: 'q-1', answers: [{ id: 'a', selected: ['Yes'] }] },
    }, () => 's', signal)).rejects.toThrow()
  })

  it('forwards Harness approvals and CUA-gated questions, blocks native-only replies, and routes open vs continued answers', async () => {
    const harnessTarget = { hostId: 'h1', backend: 'harness', workspaceId: 'ws1', sessionId: 's1' }
    const listeners = new Set<(e: { event: string; data: unknown }) => void>()
    const emit = (event: string, data: unknown) => { for (const l of listeners) l({ event, data }) }
    const rpcCalls: Array<{ endpoint: string; args: Record<string, unknown> }> = []
    const ac = new AbortController()
    const client = {
      rpc: vi.fn(async (method: string, params: unknown) => {
        if (method === 'harness.transport.describe') return { capabilities: [] }
        if (method === 'harness.remote.stream.close') return {}
        if (method === 'harness.remote.call') {
          const req = params as { endpoint: string; payload: { args: Record<string, unknown> } }
          rpcCalls.push({ endpoint: req.endpoint, args: req.payload.args })
          if (req.endpoint === 'session/list') return { ok: true, value: { items: [{ sessionId: 's1', running: true }] } }
          if (req.endpoint === '$events/result') return { ok: true, value: true }
          if (req.endpoint === 'userQuestions/answer') return { ok: true, value: true }
          return { ok: true, value: {} }
        }
        if (method === 'harness.remote.stream.open') {
          const { streamId, endpoint } = params as { streamId: string; endpoint: string }
          queueMicrotask(() => {
            if (endpoint === 'workspace/follow') {
              emit('harness.remote.frame', {
                streamId, hasValue: true,
                value: { type: 'baseline', value: { items: [{ workspaceId: 'ws1', sessionIds: ['s1'] }] } },
              })
            } else if (endpoint === 'session/follow') {
              emit('harness.remote.frame', {
                streamId, hasValue: true,
                value: {
                  type: 'snapshot', cursor: 1, hasMore: false, records: [],
                  projections: {
                    values: {
                      userQuestions: {
                        active: [{
                          callId: 'q-continued',
                          state: 'continued',
                          questions: [{ id: 'choice', prompt: 'Pick one', options: [{ label: 'A' }, { label: 'B' }] }],
                        }],
                      },
                    },
                  },
                },
              })
            } else if (endpoint === '$events') {
              emit('harness.remote.frame', { streamId, hasValue: true, value: { type: 'ready', clientId: 'cid-1' } })
              emit('harness.remote.frame', {
                streamId, hasValue: true,
                value: {
                  type: 'waterfall', event: 'approval/request', eventId: 'ap-1', agentId: 's1',
                  request: { toolName: 'Bash', arguments: { command: 'rm -rf dist', description: 'Clean build dir' } },
                },
              })
              emit('harness.remote.frame', {
                streamId, hasValue: true,
                value: {
                  type: 'waterfall', event: 'user-questions/request', eventId: 'q-cua', agentId: 's1',
                  request: { questions: [{ id: 'cua-app-access', prompt: 'Grant desktop access?' }] },
                },
              })
              emit('harness.remote.frame', {
                streamId, hasValue: true,
                value: {
                  type: 'waterfall', event: 'user-questions/request', eventId: 'q-open', agentId: 's1',
                  request: { questions: [{ id: 'confirm', prompt: 'Continue?' }] },
                },
              })
            }
          })
          return {}
        }
        throw new Error(`unexpected ${method}`)
      }),
      onEvent: (l: (e: { event: string; data: unknown }) => void) => { listeners.add(l); return () => { listeners.delete(l) } },
      onClose: () => () => {},
      getStats: () => ({ connected: true }),
    }
    const runtime = Object.create(ClientModeRuntime.prototype) as ClientModeRuntime
    Object.assign(runtime, {
      agentInteractions: new Map(),
      agentInteractionOps: new Map(),
      withToolRemote: async (_hostId: string, signal: AbortSignal, fn: (remote: unknown, active: AbortSignal) => Promise<unknown>) =>
        fn({ client, features: { remoteGateway: true } }, signal),
    })

    const frames: AgentStreamFrame[] = []
    const streaming = runtime.streamAgentSession(harnessTarget, f => frames.push(f), ac.signal)
    await new Promise(resolve => setTimeout(resolve, 25))

    const lastInteractions = [...frames].reverse().find(f => f.type === 'interactions')
    expect(lastInteractions?.type).toBe('interactions')
    if (lastInteractions?.type === 'interactions') {
      expect(lastInteractions.items.map(i => i.id)).toEqual(expect.arrayContaining(['ap-1', 'q-cua', 'q-open', 'q-continued']))
      expect(lastInteractions.items.find(i => i.id === 'q-cua')?.requiresNative).toBe(true)
      expect(lastInteractions.items.find(i => i.id === 'ap-1')?.summary).toBe('Clean build dir')
    }

    // Approval allowed-once routes to $events/result with outcome.value = 'allowed-once'.
    await expect(runtime.respondAgentApproval(harnessTarget, 'ap-1', 'allow-once', 'scoped-op-1', new AbortController().signal))
      .resolves.toEqual({ status: 'accepted' })
    expect(rpcCalls.some(c => c.endpoint === '$events/result' && c.args.eventId === 'ap-1')).toBe(true)

    // CUA question is refused locally without hitting Host RPC.
    await expect(runtime.answerAgentQuestion(harnessTarget, 'q-cua', [{ id: 'cua-app-access', selected: ['Allow'] }], 'scoped-op-2', new AbortController().signal))
      .resolves.toEqual({ status: 'rejected', reason: 'REQUIRES_NATIVE' })

    // Open question routes to $events/result; continued question routes to userQuestions/answer.
    await expect(runtime.answerAgentQuestion(harnessTarget, 'q-open', [{ id: 'confirm', selected: ['Yes'] }], 'scoped-op-3', new AbortController().signal))
      .resolves.toEqual({ status: 'accepted' })
    await expect(runtime.answerAgentQuestion(harnessTarget, 'q-continued', [{ id: 'choice', selected: ['A'] }], 'scoped-op-4', new AbortController().signal))
      .resolves.toEqual({ status: 'accepted' })
    expect(rpcCalls.some(c => c.endpoint === '$events/result' && c.args.eventId === 'q-open')).toBe(true)
    expect(rpcCalls.some(c => c.endpoint === 'userQuestions/answer' && c.args.callId === 'q-continued')).toBe(true)

    ac.abort()
    await streaming
  })

  it('deduplicates ACP approval submissions, maps expired/unknown outcomes, and freezes unknown cards until reconciled', async () => {
    const wsPath = '/repo/ws-a'
    const wsId = acpCwdWorkspaceId(wsPath, 'claude')
    const acpTarget = { hostId: 'h1', backend: 'claude', workspaceId: wsId, sessionId: 'claude:s1' }
    let respondCalls = 0
    let respondBehavior: () => Promise<unknown> = async () => ({ ok: true })
    const runtime = Object.create(ClientModeRuntime.prototype) as ClientModeRuntime
    Object.assign(runtime, {
      agentInteractions: new Map(),
      agentInteractionOps: new Map(),
      withToolRemote: async (_hostId: string, signal: AbortSignal, fn: (remote: unknown, active: AbortSignal) => Promise<unknown>) =>
        fn({
          client: {
            rpc: vi.fn(async (method: string, params: unknown) => {
              if (method === 'agent.acp.respond') {
                respondCalls++
                return respondBehavior()
              }
              const call = params as { method: string }
              if (call.method === 'dsh/workspaceList') return [{ path: wsPath }]
              if (call.method === 'dsh/sessionStatus') return { status: 'needs_user_input' }
              throw new Error(`unexpected ${method}`)
            }),
            onEvent: () => () => {},
            onClose: () => () => {},
          },
          features: { acpSessionTools: true, claude: true },
        }, signal),
    })

    const signal = new AbortController().signal
    await expect(runtime.respondAgentApproval(acpTarget, 'h-1', 'allow-once', 'op-dedupe', signal))
      .resolves.toEqual({ status: 'accepted' })
    // Same scopedOperationId must NOT replay agent.acp.respond.
    await expect(runtime.respondAgentApproval(acpTarget, 'h-1', 'allow-once', 'op-dedupe', signal))
      .resolves.toEqual({ status: 'accepted' })
    expect(respondCalls).toBe(1)

    respondBehavior = async () => { throw Object.assign(new Error('gone'), { code: 'CURSOR_APPROVAL_NOT_FOUND' }) }
    await expect(runtime.respondAgentApproval(acpTarget, 'h-2', 'reject-once', 'op-exp', signal))
      .resolves.toEqual({ status: 'expired' })

    respondBehavior = async () => { throw new Error('socket reset') }
    await expect(runtime.respondAgentApproval(acpTarget, 'h-3', 'allow-once', 'op-unk', signal))
      .resolves.toEqual({ status: 'unknown' })

    // AgentManager freezes unknown cards, blocks double-clicks & requiresNative, and clears on expired/reconcile.
    let releaseSubmit!: (v: unknown) => void
    let approvalCalls = 0
    const control = vi.fn(async (route: string) => {
      if (route === 'agents.history') return page(1)
      if (route === 'agents.pendingInteractions') {
        return { items: [{ id: 'ap-1', kind: 'approval', requestHandle: 'ap-1', toolName: 'Bash' }] }
      }
      if (route === 'agents.respondApproval') {
        approvalCalls++
        if (approvalCalls === 1) return new Promise(resolve => { releaseSubmit = resolve })
        return { status: 'expired' }
      }
      throw new Error(`unexpected ${route}`)
    })
    const m = new AgentManager('scope', control as Control, vi.fn())
    const tab = m.open(acpTarget, 'Claude')
    tab.interactions = [
      { id: 'ap-1', kind: 'approval', requestHandle: 'ap-1', toolName: 'Bash' },
      { id: 'cua-1', kind: 'question', requestHandle: 'cua-1', requiresNative: true, questions: [{ id: 'cua-app-access', question: 'Grant?' }] },
    ]

    // CUA native-only item is blocked from workbench submission.
    await m.answerQuestion(tab, 'cua-1', [{ id: 'cua-app-access', selected: ['Allow'] }])
    expect(control.mock.calls.some(([r]) => r === 'agents.answerQuestion')).toBe(false)

    // Double-click prevented; unknown response freezes the card.
    const p1 = m.respondApproval(tab, 'ap-1', 'allow-once')
    const p2 = m.respondApproval(tab, 'ap-1', 'reject-once')
    expect(approvalCalls).toBe(1)
    releaseSubmit({ status: 'unknown' })
    await Promise.all([p1, p2])
    expect(tab.interactionStates?.['ap-1']?.phase).toBe('unknown')

    // Retrying while frozen is blocked.
    await m.respondApproval(tab, 'ap-1', 'allow-once')
    expect(approvalCalls).toBe(1)

    // Reconcile unfreezes if still pending, then expired clears card + sets notice.
    await m.reconcileInteraction(tab, 'ap-1')
    expect(tab.interactionStates?.['ap-1']).toBeUndefined()
    await m.respondApproval(tab, 'ap-1', 'reject-once')
    expect(tab.interactionNotice).toBe('expired')
    expect(tab.interactions?.some(i => i.id === 'ap-1')).toBe(false)
    m.close()
  })

  it('backfills eventClientId on ready after early waterfall, protects harness-event from projection clobber, and keeps snapshot probes leak-free', async () => {
    const harnessTarget = { hostId: 'h1', backend: 'harness', workspaceId: 'ws1', sessionId: 's1' }
    const listeners = new Set<(e: { event: string; data: unknown }) => void>()
    const emit = (event: string, data: unknown) => { for (const l of listeners) l({ event, data }) }
    const rpcCalls: Array<{ endpoint: string; args: Record<string, unknown> }> = []
    const ac = new AbortController()
    let releaseFollow!: () => void
    const followWait = new Promise<void>(resolve => { releaseFollow = resolve })
    const client = {
      rpc: vi.fn(async (method: string, params: unknown) => {
        if (method === 'harness.transport.describe') return { capabilities: [] }
        if (method === 'harness.remote.stream.close') return {}
        if (method === 'harness.remote.call') {
          const req = params as { endpoint: string; payload: { args: Record<string, unknown> } }
          rpcCalls.push({ endpoint: req.endpoint, args: req.payload.args })
          if (req.endpoint === 'session/list') return { ok: true, value: { items: [{ sessionId: 's1', running: true }] } }
          if (req.endpoint === '$events/result') return { ok: true, value: true }
          return { ok: true, value: {} }
        }
        if (method === 'harness.remote.stream.open') {
          const { streamId, endpoint } = params as { streamId: string; endpoint: string }
          queueMicrotask(() => {
            if (endpoint === 'workspace/follow') {
              emit('harness.remote.frame', {
                streamId, hasValue: true,
                value: { type: 'baseline', value: { items: [{ workspaceId: 'ws1', sessionIds: ['s1'] }] } },
              })
            } else if (endpoint === 'session/follow') {
              emit('harness.remote.frame', {
                streamId, hasValue: true,
                value: {
                  type: 'snapshot', cursor: 1, hasMore: false, records: [],
                  projections: {
                    values: {
                      userQuestions: {
                        active: [{ callId: 'same-id', state: 'open', questions: [{ id: 'q1', prompt: 'From projection' }] }],
                      },
                    },
                  },
                },
              })
              void followWait.then(() => {
                emit('harness.remote.frame', {
                  streamId, hasValue: true,
                  value: { type: 'event', event: { seq: 2, type: 'turn/end', data: { reason: 'completed' } } },
                })
              })
            } else if (endpoint === '$events') {
              // Emit waterfall BEFORE ready so eventClientId must be backfilled.
              emit('harness.remote.frame', {
                streamId, hasValue: true,
                value: { type: 'waterfall', event: 'approval/request', eventId: 'ap-early', agentId: 's1', request: { toolName: 'Bash' } },
              })
              emit('harness.remote.frame', {
                streamId, hasValue: true,
                value: {
                  type: 'waterfall', event: 'user-questions/request', eventId: 'same-id', agentId: 's1',
                  request: { questions: [{ id: 'q1', prompt: 'From live event' }] },
                },
              })
              emit('harness.remote.frame', { streamId, hasValue: true, value: { type: 'ready', clientId: 'late-cid' } })
            }
          })
          return {}
        }
        throw new Error(`unexpected ${method}`)
      }),
      onEvent: (l: (e: { event: string; data: unknown }) => void) => { listeners.add(l); return () => { listeners.delete(l) } },
      onClose: () => () => {},
      getStats: () => ({ connected: true }),
    }
    const agentInteractions = new Map<string, unknown>()
    const runtime = Object.create(ClientModeRuntime.prototype) as ClientModeRuntime
    Object.assign(runtime, {
      agentInteractions,
      agentInteractionOps: new Map(),
      withToolRemote: async (_hostId: string, signal: AbortSignal, fn: (remote: unknown, active: AbortSignal) => Promise<unknown>) =>
        fn({ client, features: { remoteGateway: true } }, signal),
    })

    const streaming = runtime.streamAgentSession(harnessTarget, () => {}, ac.signal)
    await new Promise(resolve => setTimeout(resolve, 25))

    // Snapshot probe must NOT mutate agentInteractions or detach stream entries.
    const sizeBeforeProbe = agentInteractions.size
    const probed = await runtime.getAgentPendingInteractions(harnessTarget, new AbortController().signal)
    expect(agentInteractions.size).toBe(sizeBeforeProbe)
    expect(probed.items.some(i => i.id === 'ap-early')).toBe(true)

    // Backfilled eventClientId enables $events/result for early approval and live event with id === callId.
    await expect(runtime.respondAgentApproval(harnessTarget, 'ap-early', 'allow-once', 'op-early-ap', new AbortController().signal))
      .resolves.toEqual({ status: 'accepted' })
    await expect(runtime.answerAgentQuestion(harnessTarget, 'same-id', [{ id: 'q1', selected: ['ok'] }], 'op-same-id', new AbortController().signal))
      .resolves.toEqual({ status: 'accepted' })
    expect(rpcCalls.some(c => c.endpoint === '$events/result' && c.args.clientId === 'late-cid' && c.args.eventId === 'ap-early')).toBe(true)
    expect(rpcCalls.some(c => c.endpoint === '$events/result' && c.args.clientId === 'late-cid' && c.args.eventId === 'same-id')).toBe(true)

    releaseFollow()
    await new Promise(resolve => setTimeout(resolve, 20))
    ac.abort()
    await streaming
    expect(agentInteractions.size).toBe(0)
  })

  it('deduplicates concurrent in-flight approvals, keeps unknown frozen on failed reconcile, and emits ACP live interactions', async () => {
    const wsPath = '/repo/ws-a'
    const wsId = acpCwdWorkspaceId(wsPath, 'claude')
    const acpTarget = { hostId: 'h1', backend: 'claude', workspaceId: wsId, sessionId: 'claude:s1' }
    let respondCalls = 0
    let releaseRespond!: (v: unknown) => void
    const listeners = new Set<(e: { event: string; data: unknown }) => void>()
    const emit = (event: string, data: unknown) => { for (const l of listeners) l({ event, data }) }
    const ac = new AbortController()
    const runtime = Object.create(ClientModeRuntime.prototype) as ClientModeRuntime
    Object.assign(runtime, {
      agentInteractions: new Map(),
      agentInteractionOps: new Map(),
      withToolRemote: async (_hostId: string, signal: AbortSignal, fn: (remote: unknown, active: AbortSignal) => Promise<unknown>) =>
        fn({
          client: {
            rpc: vi.fn(async (method: string, params: unknown) => {
              if (method === 'agent.acp.respond') {
                respondCalls++
                return new Promise(resolve => { releaseRespond = resolve })
              }
              if (method === 'agent.acp.transfer.open' || method === 'agent.acp.transfer.chunk') return {}
              if (method === 'agent.acp.transfer.commit') return { kind: 'inline', response: { events: [], hasMore: false } }
              if (method === 'agent.acp.stream.open') {
                const { streamId, sessionId } = params as { streamId: string; sessionId: string }
                setTimeout(() => {
                  emit('agent.acp.frame', { streamId, sessionId, frame: { method: 'session/request_permission', params: { requestHandle: 'perm-1', toolName: 'Bash', toolCall: { rawInput: { command: 'ls' } } } } })
                  emit('agent.acp.frame', { streamId, sessionId, frame: { method: 'cursor/ask_question', params: { requestHandle: 'ask-1', title: 'Choice', questions: [{ id: 'q1', prompt: 'Pick', options: [{ label: 'A' }] }] } } })
                  emit('agent.acp.frame', { streamId, sessionId, frame: { method: 'cursor/create_plan', params: { requestHandle: 'plan-1', name: 'Plan', overview: 'Do X' } } })
                  setTimeout(() => ac.abort(), 5)
                }, 5)
                return {}
              }
              if (method === 'agent.acp.stream.close') return {}
              const call = params as { method: string }
              if (call.method === 'dsh/workspaceList') return [{ path: wsPath }]
              if (call.method === 'dsh/sessionStatus') return { status: 'idle' }
              throw new Error(`unexpected ${method}`)
            }),
            onEvent: (l: (e: { event: string; data: unknown }) => void) => { listeners.add(l); return () => { listeners.delete(l) } },
            onClose: () => () => {},
          },
          features: { acpSessionTools: true, claude: true },
        }, signal),
    })

    // Concurrent in-flight calls with identical scopedOperationId share one RPC.
    const p1 = runtime.respondAgentApproval(acpTarget, 'perm-1', 'allow-once', 'same-inflight-op', new AbortController().signal)
    const p2 = runtime.respondAgentApproval(acpTarget, 'perm-1', 'allow-once', 'same-inflight-op', new AbortController().signal)
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(respondCalls).toBe(1)
    releaseRespond({ ok: true })
    await expect(Promise.all([p1, p2])).resolves.toEqual([{ status: 'accepted' }, { status: 'accepted' }])

    // ACP stream emits structured interactions for permission, ask_question, and create_plan.
    const frames: AgentStreamFrame[] = []
    await runtime.streamAgentSession(acpTarget, f => frames.push(f), ac.signal)
    const interactionIds = frames.flatMap(f => f.type === 'interactions' ? f.items.map(i => `${i.kind}:${i.id}`) : [])
    expect(interactionIds).toEqual(expect.arrayContaining(['approval:perm-1', 'question:ask-1', 'approval:plan-1']))

    // reconcileInteraction keeps unknown frozen when loadInteractions fails.
    let failLoad = true
    const control = vi.fn(async (route: string) => {
      if (route === 'agents.history') return page(1)
      if (route === 'agents.pendingInteractions') {
        if (failLoad) throw new Error('offline')
        return { items: [{ id: 'ap-1', kind: 'approval', requestHandle: 'ap-1', toolName: 'Bash' }] }
      }
      return { status: 'unknown' }
    })
    const m = new AgentManager('scope', control as Control, vi.fn())
    const tab = m.open(acpTarget, 'Claude')
    tab.interactions = [{ id: 'ap-1', kind: 'approval', requestHandle: 'ap-1', toolName: 'Bash' }]
    await m.respondApproval(tab, 'ap-1', 'allow-once')
    expect(tab.interactionStates?.['ap-1']?.phase).toBe('unknown')

    await m.reconcileInteraction(tab, 'ap-1')
    expect(tab.interactionStates?.['ap-1']?.phase).toBe('unknown')

    failLoad = false
    await m.reconcileInteraction(tab, 'ap-1')
    expect(tab.interactionStates?.['ap-1']).toBeUndefined()
    m.close()
  })
})

describe('Module D1: Codex in-workbench read-only history', () => {
  const projectId = 'proj-a'
  const wsId = codexProjectWorkspaceId(projectId)
  const otherWsId = codexProjectWorkspaceId('proj-b')
  const sessionId = 'codex:thread-1'

  const makeCodexRuntime = (
    rpcImpl: (method: string, params: unknown) => Promise<unknown>,
    features: Record<string, unknown> = { codex: true },
  ) => {
    const codexHistoryCaches = new Map()
    const listeners = new Set<(e: { event: string; data: unknown }) => void>()
    const transfers = new Map<string, string[]>()
    const rpc = async (method: string, params: unknown): Promise<unknown> => {
      if (method === 'codex.app.transfer.open') {
        const { transferId } = params as { transferId: string }
        transfers.set(transferId, [])
        return {}
      }
      if (method === 'codex.app.transfer.chunk') {
        const { transferId, index, data } = params as { transferId: string; index: number; data: string }
        transfers.get(transferId)![index] = data
        return {}
      }
      if (method === 'codex.app.transfer.commit') {
        const { transferId } = params as { transferId: string }
        const raw = Buffer.concat((transfers.get(transferId) ?? []).map(c => Buffer.from(c, 'base64'))).toString('utf8')
        transfers.delete(transferId)
        const parsed = JSON.parse(raw) as unknown
        return { kind: 'inline', response: await rpcImpl('codex.app.call', parsed) }
      }
      if (method === 'codex.app.transfer.close') {
        const { transferId } = params as { transferId: string }
        transfers.delete(transferId)
        return {}
      }
      return rpcImpl(method, params)
    }
    const runtime = Object.create(ClientModeRuntime.prototype) as ClientModeRuntime
    Object.assign(runtime, {
      codexHistoryCaches,
      codexVirtual: undefined,
      agentInteractions: new Map(),
      agentInteractionOps: new Map(),
      agentCodexBlankThreads: new Map(),
      agentCodexModels: new Map(),
      agentCodexPermissions: new Map(),
      agentCodexActiveTurns: new Map(),
      agentCodexUsage: new Map(),
      agentWriteOps: new Map(),
      agentCompactionOps: new Map(),
      agentUploadOps: new Map(),
      agentStagedUploads: new Map(),
      withToolRemote: async (_hostId: string, signal: AbortSignal, fn: (remote: unknown, active: AbortSignal) => Promise<unknown>) =>
        fn({
          client: {
            rpc: vi.fn(rpc),
            onEvent: (l: (e: { event: string; data: unknown }) => void) => { listeners.add(l); return () => { listeners.delete(l) } },
            onClose: () => () => {},
          },
          features,
        }, signal),
    })
    const emit = (event: string, data: unknown) => { for (const l of listeners) l({ event, data }) }
    return { runtime, codexHistoryCaches, emit }
  }

  const baseProjects = [
    { id: projectId, name: 'Project A', roots: [{ path: '/repo/a' }], position: 0, createdAt: 1000, updatedAt: 2000 },
    { id: 'proj-b', name: 'Project B', roots: [{ path: '/repo/b' }], position: 1, createdAt: 1000, updatedAt: 2000 },
  ]
  const baseThreads = [
    { id: 'thread-1', name: 'Fix bug', cwd: '/repo/a', createdAt: 1000, updatedAt: 3000, status: { type: 'idle' } },
    { id: 'thread-2', name: 'Other', cwd: '/repo/b', createdAt: 1000, updatedAt: 3000, status: { type: 'idle' } },
  ]

  it('validates strict Codex agents.history payload and rejects invalid cursors, ids, and scope mismatch', async () => {
    const readAgentCodexHistory = vi.fn(async () => ({
      hostId: 'h1',
      backend: 'codex' as const,
      workspaceId: wsId,
      sessionId,
      status: 'idle' as const,
      records: [],
      hasMore: false,
      nextCursor: null,
    }))
    const fakeClient = { readAgentCodexHistory } as unknown as Parameters<typeof agentControl>[0]
    const ac = new AbortController()
    await agentControl(fakeClient, 'agents.history', {
      scope: 's1',
      args: { hostId: 'h1', backend: 'codex', workspaceId: wsId, sessionId, cursor: { throughSeq: 10, beforeSeq: 5 }, maxMessages: 15 },
    }, () => 's1', ac.signal)
    expect(readAgentCodexHistory).toHaveBeenCalledWith('h1', wsId, sessionId, { cursor: { throughSeq: 10, beforeSeq: 5 }, maxMessages: 15 }, ac.signal)

    // Omitting maxMessages defaults to AGENT_HISTORY_DEFAULT_MESSAGES (80).
    await agentControl(fakeClient, 'agents.history', {
      scope: 's1',
      args: { hostId: 'h1', backend: 'codex', workspaceId: wsId, sessionId },
    }, () => 's1', ac.signal)
    expect(readAgentCodexHistory).toHaveBeenLastCalledWith('h1', wsId, sessionId, { cursor: undefined, maxMessages: AGENT_HISTORY_DEFAULT_MESSAGES }, ac.signal)
    // maxMessages === 200 accepted.
    await agentControl(fakeClient, 'agents.history', {
      scope: 's1',
      args: { hostId: 'h1', backend: 'codex', workspaceId: wsId, sessionId, maxMessages: AGENT_HISTORY_MAX_MESSAGES },
    }, () => 's1', ac.signal)
    expect(readAgentCodexHistory).toHaveBeenLastCalledWith('h1', wsId, sessionId, { cursor: undefined, maxMessages: AGENT_HISTORY_MAX_MESSAGES }, ac.signal)
    // Unknown extra field rejected.
    await expect(agentControl(fakeClient, 'agents.history', {
      scope: 's1',
      args: { hostId: 'h1', backend: 'codex', workspaceId: wsId, sessionId, extra: true },
    }, () => 's1', ac.signal)).rejects.toThrow()
    // beforeSeq > throughSeq rejected.
    await expect(agentControl(fakeClient, 'agents.history', {
      scope: 's1',
      args: { hostId: 'h1', backend: 'codex', workspaceId: wsId, sessionId, cursor: { throughSeq: 3, beforeSeq: 5 } },
    }, () => 's1', ac.signal)).rejects.toThrow()
    // maxMessages > 200 rejected.
    await expect(agentControl(fakeClient, 'agents.history', {
      scope: 's1',
      args: { hostId: 'h1', backend: 'codex', workspaceId: wsId, sessionId, maxMessages: AGENT_HISTORY_MAX_MESSAGES + 1 },
    }, () => 's1', ac.signal)).rejects.toThrow()
    // Non-codex sessionId rejected.
    await expect(agentControl(fakeClient, 'agents.history', {
      scope: 's1',
      args: { hostId: 'h1', backend: 'codex', workspaceId: wsId, sessionId: 'plain-id' },
    }, () => 's1', ac.signal)).rejects.toThrow()
    // Scope mismatch rejected.
    await expect(agentControl(fakeClient, 'agents.history', {
      scope: 's1',
      args: { hostId: 'h1', backend: 'codex', workspaceId: wsId, sessionId },
    }, () => 's2', ac.signal)).rejects.toThrow('Authority changed')
  })

  it('reads Codex history via dsh/sessionHistory, maps status, and keeps memory ephemeral', async () => {
    const rpc = async (method: string, params: unknown) => {
      const p = params as { method?: string; params?: Record<string, unknown> }
      if (method === 'codex.app.call' && p.method === 'project/list') return { data: baseProjects }
      if (method === 'codex.app.call' && p.method === 'thread/list') {
        return { data: [{ ...baseThreads[0]!, status: { type: 'active', activeFlags: ['waitingOnApproval'] } }] }
      }
      if (method === 'codex.app.call' && p.method === 'dsh/sessionHistory') {
        return {
          header: { version: 1, id: sessionId, createdAt: 1000 },
          cursor: 4,
          nextTurn: 2,
          hasMore: true,
          records: [
            { type: 'event', event: { seq: 3, type: 'user/message', time: 1000, data: { message: { role: 'user', content: [{ type: 'text', text: 'hi' }] }, source: { kind: 'user' } } } },
            { type: 'event', event: { seq: 4, type: 'assistant/message', time: 1001, data: { message: { role: 'assistant', content: [{ type: 'text', text: 'hello' }] } } } },
          ],
        }
      }
      throw new Error(`unexpected ${method} ${p.method}`)
    }
    const { runtime, codexHistoryCaches } = makeCodexRuntime(rpc)
    const res = await runtime.readAgentCodexHistory('h1', wsId, sessionId, {}, new AbortController().signal)
    expect(res.status).toBe('needs_user_input')
    expect(res.hasMore).toBe(true)
    expect(res.nextCursor).toEqual({ throughSeq: 4, beforeSeq: 3 })
    expect(res.records.map(r => r.seq)).toEqual([3, 4])
    expect(codexHistoryCaches.size).toBe(0)
    expect((runtime as unknown as { codexVirtual?: unknown }).codexVirtual).toBeUndefined()

    // activeTurnId promotes idle catalog status to running; failed turn/end promotes idle to failed.
    const { runtime: activeRt } = makeCodexRuntime(async (method, params) => {
      const p = params as { method?: string }
      if (method === 'codex.app.call' && p.method === 'project/list') return { data: baseProjects }
      if (method === 'codex.app.call' && p.method === 'thread/list') return { data: baseThreads }
      if (method === 'codex.app.call' && p.method === 'dsh/sessionHistory') {
        return { header: { version: 1, id: sessionId, createdAt: 1000 }, cursor: 1, nextTurn: 1, hasMore: false, activeTurnId: 't1', records: [] }
      }
      throw new Error(`unexpected ${method} ${p.method}`)
    })
    expect((await activeRt.readAgentCodexHistory('h1', wsId, sessionId, {}, new AbortController().signal)).status).toBe('running')

    const { runtime: failedRt } = makeCodexRuntime(async (method, params) => {
      const p = params as { method?: string }
      if (method === 'codex.app.call' && p.method === 'project/list') return { data: baseProjects }
      if (method === 'codex.app.call' && p.method === 'thread/list') return { data: baseThreads }
      if (method === 'codex.app.call' && p.method === 'dsh/sessionHistory') {
        return {
          header: { version: 1, id: sessionId, createdAt: 1000 },
          cursor: 2,
          nextTurn: 1,
          hasMore: false,
          records: [{ type: 'event', event: { seq: 2, type: 'turn/end', time: 1002, data: { reason: { kind: 'error' } } } }],
        }
      }
      throw new Error(`unexpected ${method} ${p.method}`)
    })
    expect((await failedRt.readAgentCodexHistory('h1', wsId, sessionId, {}, new AbortController().signal)).status).toBe('failed')
  })

  it('falls back to thread/read on legacy unsupported dsh/sessionHistory and paginates in-memory', async () => {
    let threadReadCalls = 0
    const { runtime, codexHistoryCaches } = makeCodexRuntime(async (method, params) => {
      const p = params as { method?: string; params?: Record<string, unknown> }
      if (method === 'codex.app.call' && p.method === 'project/list') return { data: baseProjects }
      if (method === 'codex.app.call' && p.method === 'thread/list') return { data: baseThreads }
      if (method === 'codex.app.call' && p.method === 'dsh/sessionHistory') {
        throw Object.assign(new Error('Method not found'), { code: 'METHOD_NOT_FOUND' })
      }
      if (method === 'codex.app.call' && p.method === 'thread/read') {
        threadReadCalls++
        return {
          thread: {
            id: 'thread-1',
            cwd: '/repo/a',
            createdAt: 1000,
            turns: [
              { id: 't1', status: 'completed', items: [{ id: 'u1', type: 'userMessage', content: [{ type: 'text', text: 'first' }] }, { id: 'a1', type: 'agentMessage', content: [{ type: 'text', text: 'reply 1' }] }] },
              { id: 't2', status: 'completed', items: [{ id: 'u2', type: 'userMessage', content: [{ type: 'text', text: 'second' }] }, { id: 'a2', type: 'agentMessage', content: [{ type: 'text', text: 'reply 2' }] }] },
            ],
          },
        }
      }
      throw new Error(`unexpected ${method} ${p.method}`)
    })
    const first = await runtime.readAgentCodexHistory('h1', wsId, sessionId, { maxMessages: 2 }, new AbortController().signal)
    expect(threadReadCalls).toBe(1)
    expect(first.hasMore).toBe(true)
    expect(first.nextCursor).not.toBeNull()
    expect(codexHistoryCaches.size).toBe(0)

    const older = await runtime.readAgentCodexHistory('h1', wsId, sessionId, { cursor: first.nextCursor as { throughSeq: number; beforeSeq: number }, maxMessages: 2 }, new AbortController().signal)
    expect(older.records.every(r => r.seq < first.nextCursor!.beforeSeq)).toBe(true)
    expect(codexHistoryCaches.size).toBe(0)
  })

  it('rejects unsupported feature, unknown workspace, cross-workspace session, bad sessionId, and non-monotonic page', async () => {
    const { runtime: noCodex } = makeCodexRuntime(async () => ({}), { codex: false })
    await expect(noCodex.readAgentCodexHistory('h1', wsId, sessionId, {}, new AbortController().signal)).rejects.toThrow('CodeX workspaces')

    const { runtime } = makeCodexRuntime(async (method, params) => {
      const p = params as { method?: string }
      if (method === 'codex.app.call' && p.method === 'project/list') return { data: baseProjects }
      if (method === 'codex.app.call' && p.method === 'thread/list') return { data: baseThreads }
      if (method === 'codex.app.call' && p.method === 'dsh/sessionHistory') {
        return {
          header: { version: 1, id: sessionId, createdAt: 1000 },
          cursor: 10,
          nextTurn: 1,
          hasMore: false,
          records: [{ type: 'event', event: { seq: 5, type: 'assistant/message', time: 1000, data: { message: { role: 'assistant', content: [{ type: 'text', text: 'bad' }] } } } }],
        }
      }
      throw new Error(`unexpected ${method} ${p.method}`)
    })
    await expect(runtime.readAgentCodexHistory('h1', wsId, 'not-codex', {}, new AbortController().signal)).rejects.toThrow('identifier is invalid')
    await expect(runtime.readAgentCodexHistory('h1', codexProjectWorkspaceId('missing'), sessionId, {}, new AbortController().signal)).rejects.toThrow('no longer available')
    await expect(runtime.readAgentCodexHistory('h1', otherWsId, sessionId, {}, new AbortController().signal)).rejects.toThrow('does not belong')
    await expect(runtime.readAgentCodexHistory('h1', wsId, sessionId, { cursor: { throughSeq: 10, beforeSeq: 5 } }, new AbortController().signal)).rejects.toThrow('Invalid CodeX history page')
  })

  it('opens Codex session tabs, paginates older history, and enables streaming and watching in Module D2', async () => {
    const storageData = new Map<string, string>()
    storageData.set('dsh-remote:agents:scope', JSON.stringify({
      favorites: [],
      watching: [{ hostId: 'h1', backend: 'codex', workspaceId: wsId, sessionId }],
    }))
    const storage = {
      getItem: (k: string) => storageData.get(k) ?? null,
      setItem: (k: string, v: string) => { storageData.set(k, v) },
    } as unknown as Storage
    const openStream = vi.fn<AgentStreamOpener>(async () => new Promise<void>(() => {}))
    const control = vi.fn(async (route: string, payload: unknown) => {
      if (route === 'agents.wait') return { sessions: [{ hostId: 'h1', backend: 'codex', workspaceId: wsId, sessionId, status: 'idle' }] }
      if (route === 'agents.history') {
        const args = (payload as { args: { cursor?: { throughSeq: number; beforeSeq: number } } }).args
        if (args.cursor) {
          return { status: 'idle', records: [{ type: 'user/message', seq: 1, truncated: false, json: JSON.stringify({ event: { seq: 1, type: 'user/message', data: { message: { content: [{ type: 'text', text: 'old' }] }, source: { kind: 'user' } } } }) }], nextCursor: null }
        }
        return {
          status: 'idle',
          records: [{ type: 'assistant/message', seq: 2, truncated: false, json: JSON.stringify({ event: { seq: 2, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'new' }] } } } }) }],
          nextCursor: { throughSeq: 2, beforeSeq: 2 },
        }
      }
      throw new Error(`unexpected ${route}`)
    })
    const m = new AgentManager('scope.1', control as Control, vi.fn(), storage, openStream)
    expect(m.watch.jobs.size).toBe(1)

    const tab = m.open({ hostId: 'h1', backend: 'codex', workspaceId: wsId, sessionId }, 'Fix bug')
    m.setVisible(true)
    await vi.waitFor(() => expect(tab.history?.records.map(r => r.seq)).toEqual([2]))
    expect(openStream).toHaveBeenCalledTimes(1)
    tab.draft = 'continue'
    expect(m.canSend(tab)).toBe(true)

    await m.read(tab, true)
    expect(tab.history?.records.map(r => r.seq)).toEqual([1, 2])
    m.close()
  })

  it('uses Codex view.view.title as tool call summary when commandDescription is absent', () => {
    const items = buildTimeline([
      {
        seq: 1,
        type: 'tool/call',
        truncated: false,
        json: JSON.stringify({
          type: 'event',
          event: { seq: 1, type: 'tool/call', data: { callId: 'c1', name: 'codex.fileChange', arguments: JSON.stringify({ changes: [] }) } },
          view: { for: 'call', view: { description: '   ', title: 'Modify 2 files' } },
        }),
      },
      {
        seq: 2,
        type: 'tool/call',
        truncated: false,
        json: JSON.stringify({
          type: 'event',
          event: { seq: 2, type: 'tool/call', data: { callId: 'c2', name: 'bash', arguments: JSON.stringify({ description: 'Explicit desc', command: 'ls' }) } },
          view: { for: 'call', view: { title: 'Fallback title' } },
        }),
      },
    ])
    expect(items[0]).toMatchObject({ kind: 'tool', summary: 'Modify 2 files' })
    expect(items[1]).toMatchObject({ kind: 'tool', summary: 'Explicit desc' })
  })

  it('Module D2: validates Codex control routes, rejects unsupported operations, and merges mixed wait targets', async () => {
    const codexTarget = { hostId: 'h1', backend: 'codex' as const, workspaceId: wsId, sessionId }
    const harnessTarget = { hostId: 'h2', backend: 'harness' as const, workspaceId: 'ws-h', sessionId: 's-h' }
    const opId = 'op_1234567890abcdef'
    const getAgentSessionModels = vi.fn(async () => ({ current: { provider: 'codex', model: 'gpt-5' }, routable: true, groups: [] }))
    const selectAgentSessionModel = vi.fn(async (_t: unknown, s: unknown) => s)
    const getAgentSessionControls = vi.fn(async () => ({ permissions: { current: 'workspace-write', options: [] } }))
    const selectAgentSessionPermission = vi.fn(async () => ({ status: 'accepted' as const, value: 'danger-full-access' }))
    const getAgentPendingInteractions = vi.fn(async () => ({ items: [] }))
    const respondAgentApproval = vi.fn(async () => ({ status: 'accepted' as const }))
    const createAgentCodexSession = vi.fn(async (_h: string, _w: string, id: string) => ({ operationId: id, sessionId: 'codex:new-1', status: 'accepted' as const }))
    const sendAgentCodexMessage = vi.fn(async (_t: unknown, _m: string, id: string) => ({ operationId: id, sessionId, status: 'accepted' as const }))
    const interruptAgentCodexSession = vi.fn(async (_t: unknown, id: string) => ({ operationId: id, sessionId, status: 'accepted' as const }))
    const getAgentCodexReceipt = vi.fn(() => ({ operationId: 'scoped', sessionId, status: 'unknown' as const }))
    const waitAgentCodexSessions = vi.fn(async () => ({ sessions: [{ ...codexTarget, status: 'running' as const }] }))
    const runSessionTool = vi.fn(async () => ({ sessions: [{ ...harnessTarget, status: 'idle' as const }] }))
    const fakeClient = {
      getAgentSessionModels, selectAgentSessionModel, getAgentSessionControls, selectAgentSessionPermission,
      getAgentPendingInteractions, respondAgentApproval,
      createAgentCodexSession, sendAgentCodexMessage, interruptAgentCodexSession, getAgentCodexReceipt, waitAgentCodexSessions,
      runSessionTool,
    } as unknown as Parameters<typeof agentControl>[0]
    const ac = new AbortController()

    await expect(agentControl(fakeClient, 'agents.models', { scope: 's1', args: codexTarget }, () => 's1', ac.signal)).resolves.toMatchObject({ routable: true })
    await expect(agentControl(fakeClient, 'agents.selectModel', { scope: 's1', args: { ...codexTarget, provider: 'codex', model: 'gpt-5', reasoningEffort: 'high' } }, () => 's1', ac.signal))
      .resolves.toMatchObject({ provider: 'codex', model: 'gpt-5', reasoningEffort: 'high' })
    await expect(agentControl(fakeClient, 'agents.controls', { scope: 's1', args: codexTarget }, () => 's1', ac.signal)).resolves.toMatchObject({ permissions: { current: 'workspace-write' } })
    await expect(agentControl(fakeClient, 'agents.selectPermission', { scope: 's1', args: { ...codexTarget, preset: 'danger-full-access' } }, () => 's1', ac.signal))
      .resolves.toEqual({ status: 'accepted', value: 'danger-full-access' })
    await expect(agentControl(fakeClient, 'agents.selectPermission', { scope: 's1', args: { ...codexTarget, preset: 'read-only' } }, () => 's1', ac.signal)).rejects.toThrow()
    await expect(agentControl(fakeClient, 'agents.selectMode', { scope: 's1', args: { ...codexTarget, modeId: 'plan' } }, () => 's1', ac.signal)).rejects.toThrow()
    await expect(agentControl(fakeClient, 'agents.selectPreset', { scope: 's1', args: { ...codexTarget, preset: 'default' } }, () => 's1', ac.signal)).rejects.toThrow()
    await expect(agentControl(fakeClient, 'agents.answerQuestion', { scope: 's1', args: { ...codexTarget, operationId: opId, requestId: 'q1', answers: [{ id: 'q1', selected: ['a'] }] } }, () => 's1', ac.signal)).rejects.toThrow()
    await expect(agentControl(fakeClient, 'agents.respondApproval', { scope: 's1', args: { ...codexTarget, operationId: opId, requestHandle: 'rh-1', decision: 'allow-once' } }, () => 's1', ac.signal))
      .resolves.toEqual({ status: 'accepted' })
    await expect(agentControl(fakeClient, 'agents.respondApproval', { scope: 's1', args: { ...codexTarget, operationId: opId, requestHandle: 'rh-1', decision: 'allow_session' } }, () => 's1', ac.signal)).rejects.toThrow()
    await expect(agentControl(fakeClient, 'agents.create', { scope: 's1', args: { hostId: 'h1', backend: 'codex', workspaceId: wsId, operationId: opId } }, () => 's1', ac.signal))
      .resolves.toEqual({ operationId: opId, sessionId: 'codex:new-1', status: 'accepted' })
    await expect(agentControl(fakeClient, 'agents.create', { scope: 's1', args: { hostId: 'h1', backend: 'codex', workspaceId: wsId, operationId: opId, preset: 'foo' } }, () => 's1', ac.signal)).rejects.toThrow()
    await expect(agentControl(fakeClient, 'agents.send', { scope: 's1', args: { ...codexTarget, operationId: opId, message: 'hi' } }, () => 's1', ac.signal))
      .resolves.toEqual({ operationId: opId, sessionId, status: 'accepted' })
    await expect(agentControl(fakeClient, 'agents.interrupt', { scope: 's1', args: { ...codexTarget, operationId: opId } }, () => 's1', ac.signal))
      .resolves.toEqual({ operationId: opId, sessionId, status: 'accepted' })
    await expect(agentControl(fakeClient, 'agents.receipt', { scope: 's1', args: { operationId: opId } }, () => 's1', ac.signal))
      .resolves.toEqual({ operationId: opId, sessionId, status: 'unknown' })
    const mixed = await agentControl(fakeClient, 'agents.wait', { scope: 's1', args: { targets: [harnessTarget, codexTarget], timeoutMs: 0 } }, () => 's1', ac.signal)
    expect(mixed).toEqual({
      sessions: [
        { ...harnessTarget, status: 'idle' },
        { ...codexTarget, status: 'running' },
      ],
    })
  })

  it('Module D2: creates blank thread, sends once with anti-replay, interrupts, switches model/permission, streams live approvals, and cleans up', async () => {
    let listedThreads: Array<Record<string, unknown>> = [...baseThreads]
    let sendCalls = 0
    let failSend = false
    let resumePerm: 'workspace-write' | 'danger-full-access' = 'workspace-write'
    const respondCalls: unknown[] = []
    let interruptCalls = 0
    const { runtime, emit } = makeCodexRuntime(async (method, params) => {
      const p = params as { method?: string; params?: Record<string, unknown> }
      if (method === 'codex.app.respond') {
        respondCalls.push(params)
        if ((params as { requestHandle?: string }).requestHandle === 'expired-rh') {
          throw Object.assign(new Error('Not found'), { code: 'CODEX_APPROVAL_NOT_FOUND' })
        }
        return {}
      }
      if (method === 'codex.app.stream.open') {
        const { streamId, threadId } = params as { streamId: string; threadId: string }
        setTimeout(() => {
          emit('codex.app.frame', { streamId, threadId, frame: { method: 'turn/started', params: { turn: { id: 'turn-live' } } } })
          emit('codex.app.frame', { streamId, threadId, frame: { method: 'item/agentMessage/delta', params: { delta: 'Hel' } } })
          emit('codex.app.frame', { streamId, threadId, frame: { method: 'item/commandExecution/requestApproval', params: { requestHandle: 'cmd-1', command: 'npm test' } } })
          emit('codex.app.frame', { streamId, threadId, frame: { method: 'item/commandExecution/requestApproval', params: { requestHandle: 'expired-rh', command: 'rm -rf' } } })
        }, 5)
        return {}
      }
      if (method === 'codex.app.stream.close') return {}
      if (method === 'codex.app.call' && p.method === 'project/list') return { data: baseProjects }
      if (method === 'codex.app.call' && p.method === 'thread/list') return { data: listedThreads }
      if (method === 'codex.app.call' && p.method === 'model/list') {
        return {
          data: [{
            id: 'gpt-5',
            model: 'gpt-5',
            displayName: 'GPT-5',
            isDefault: true,
            supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'high' }],
            defaultReasoningEffort: 'low',
          }],
        }
      }
      if (method === 'codex.app.call' && p.method === 'thread/start') {
        return {
          thread: { id: 'blank-1', cwd: '/repo/a', createdAt: 2000, updatedAt: 2000, status: { type: 'idle' } },
          approvalPolicy: 'on-request',
          sandbox: 'workspace-write',
        }
      }
      if (method === 'codex.app.call' && p.method === 'thread/resume') {
        if (p.params?.permissionPreset === 'danger-full-access') {
          resumePerm = 'danger-full-access'
          return { approvalPolicy: 'never', sandbox: 'danger-full-access' }
        }
        return { approvalPolicy: 'on-request', sandbox: resumePerm }
      }
      if (method === 'codex.app.call' && p.method === 'turn/start') {
        sendCalls++
        if (failSend) throw new Error('network dropped')
        return { turn: { id: 't-1' } }
      }
      if (method === 'codex.app.call' && p.method === 'turn/interrupt') {
        interruptCalls++
        return {}
      }
      if (method === 'codex.app.call' && p.method === 'dsh/sessionHistory') {
        return { header: { version: 1, id: String(p.params?.threadId ? `codex:${p.params.threadId}` : sessionId), createdAt: 1000 }, cursor: 0, nextTurn: 1, hasMore: false, records: [] }
      }
      throw new Error(`unexpected ${method} ${p.method}`)
    })

    const ac = new AbortController()
    // Create blank thread -> immediately send before thread appears in thread/list.
    const created = await runtime.createAgentCodexSession('h1', wsId, 'op-create-1', ac.signal)
    expect(created).toEqual({ operationId: 'op-create-1', sessionId: 'codex:blank-1', status: 'accepted' })
    const blankTarget = { hostId: 'h1', backend: 'codex', workspaceId: wsId, sessionId: 'codex:blank-1' }
    const sent1 = await runtime.sendAgentCodexMessage(blankTarget, 'first prompt', 'op-send-1', ac.signal)
    expect(sent1.status).toBe('accepted')
    expect(sendCalls).toBe(1)

    // Duplicate operationId replays receipt without second RPC; conflicting message is rejected.
    expect((await runtime.sendAgentCodexMessage(blankTarget, 'first prompt', 'op-send-1', ac.signal)).status).toBe('accepted')
    expect(sendCalls).toBe(1)
    expect((await runtime.sendAgentCodexMessage(blankTarget, 'different', 'op-send-1', ac.signal)).reason).toBe('OPERATION_ID_CONFLICT')

    // Post-dispatch failure yields unknown and stays recorded in getAgentCodexReceipt.
    const existingTarget = { hostId: 'h1', backend: 'codex', workspaceId: wsId, sessionId }
    failSend = true
    const unknownSend = await runtime.sendAgentCodexMessage(existingTarget, 'boom', 'op-send-2', ac.signal)
    expect(unknownSend.status).toBe('unknown')
    expect(runtime.getAgentCodexReceipt('op-send-2')?.status).toBe('unknown')
    failSend = false

    // Model & permission switching.
    const models = await runtime.getAgentSessionModels(existingTarget, ac.signal)
    expect(models.current.model).toBe('gpt-5')
    await expect(runtime.selectAgentSessionModel(existingTarget, { provider: 'codex', model: 'gpt-5', reasoningEffort: 'high' }, ac.signal))
      .resolves.toEqual({ provider: 'codex', model: 'gpt-5', reasoningEffort: 'high' })
    await expect(runtime.selectAgentSessionModel(existingTarget, { provider: 'codex', model: 'gpt-5', reasoningEffort: 'invalid' }, ac.signal)).rejects.toThrow()
    expect(await runtime.selectAgentSessionPermission(existingTarget, 'danger-full-access', ac.signal))
      .toEqual({ status: 'accepted', value: 'danger-full-access' })

    // Live stream + approval decision mapping + expired error + interrupt active turn.
    const streamAc = new AbortController()
    const frames: AgentStreamFrame[] = []
    const streaming = runtime.streamAgentSession(existingTarget, f => frames.push(f), streamAc.signal)
    await vi.waitFor(() => expect(frames.some(f => f.type === 'interactions' && f.items.length === 2)).toBe(true))
    expect(frames.some(f => f.type === 'delta' && f.textDelta === 'Hel')).toBe(true)

    expect(await runtime.interruptAgentCodexSession(existingTarget, 'op-int-1', ac.signal)).toMatchObject({ status: 'accepted' })
    expect(interruptCalls).toBe(1)

    // Untracked approval handle cannot cross-respond to another session on the same Host.
    expect(await runtime.respondAgentApproval(existingTarget, 'foreign-rh', 'allow-once', 'op-ap-foreign', ac.signal)).toEqual({ status: 'expired' })
    expect(respondCalls).toHaveLength(0)

    expect(await runtime.respondAgentApproval(existingTarget, 'cmd-1', 'allow-once', 'op-ap-1', ac.signal)).toEqual({ status: 'accepted' })
    expect(respondCalls[0]).toEqual({ requestHandle: 'cmd-1', decision: 'accept' })
    expect(await runtime.respondAgentApproval(existingTarget, 'expired-rh', 'reject-once', 'op-ap-2', ac.signal)).toEqual({ status: 'expired' })
    expect(respondCalls[1]).toEqual({ requestHandle: 'expired-rh', decision: 'decline' })

    streamAc.abort()
    await streaming

    // Busy rejection when thread is active.
    listedThreads = [{ ...baseThreads[0]!, status: { type: 'active', activeFlags: [] } }]
    expect(await runtime.sendAgentCodexMessage(existingTarget, 'busy msg', 'op-send-busy', ac.signal))
      .toMatchObject({ status: 'rejected', reason: 'CODEX_SESSION_BUSY' })
  })
})

describe('Module E: Workspace and session management', () => {
  const wsId = codexProjectWorkspaceId('proj-a')
  const acpWsPath = '/repo/acp-a'
  const acpWsId = acpCwdWorkspaceId(acpWsPath, 'claude')
  const opencodeWsId = acpCwdWorkspaceId(acpWsPath, 'opencode')

  it('enforces strict Zod schemas and capability matrix across all 8 Module E routes', async () => {
    const mocks = {
      listAgentDirectory: vi.fn(async () => ({ path: '/repo', crumbs: [], entries: [], truncated: false })),
      createAgentWorkspace: vi.fn(async (hostId: string, backend: string, path: string) => ({ hostId, backend, workspaceId: 'ws-new', title: 'new', path })),
      deleteAgentWorkspace: vi.fn(async () => ({ deleted: true as const })),
      renameAgentSession: vi.fn(async (t: SessionTarget, title: string) => ({ sessionId: t.sessionId, title })),
      pinAgentSession: vi.fn(async (t: SessionTarget, pinned: boolean) => ({ sessionId: t.sessionId, pinned })),
      archiveAgentSession: vi.fn(async (t: SessionTarget, archived: boolean) => ({ sessionId: t.sessionId, archived })),
      forkAgentSession: vi.fn(async () => ({ sessionId: 'forked-1' })),
      searchAgentSessions: vi.fn(async () => ({ items: [], hasMore: false })),
    }
    const client = mocks as unknown as Parameters<typeof agentControl>[0]
    const ac = new AbortController()
    const hTarget = { hostId: 'h1', backend: 'harness', workspaceId: 'ws-1', sessionId: 's1' }
    const cTarget = { hostId: 'h1', backend: 'codex', workspaceId: wsId, sessionId: 'codex:t1' }
    const ocTarget = { hostId: 'h1', backend: 'opencode', workspaceId: opencodeWsId, sessionId: 'opencode:s1' }
    const clTarget = { hostId: 'h1', backend: 'claude', workspaceId: acpWsId, sessionId: 'claude:s1' }

    // Valid routes.
    await expect(agentControl(client, 'agents.listDirectory', { scope: 's', args: { hostId: 'h1', backend: 'harness', path: '/repo' } }, () => 's', ac.signal))
      .resolves.toMatchObject({ path: '/repo' })
    await expect(agentControl(client, 'agents.createWorkspace', { scope: 's', args: { hostId: 'h1', backend: 'harness', path: '/repo/new' } }, () => 's', ac.signal))
      .resolves.toMatchObject({ workspaceId: 'ws-new' })
    await expect(agentControl(client, 'agents.deleteWorkspace', { scope: 's', args: { hostId: 'h1', backend: 'harness', workspaceId: 'ws-1' } }, () => 's', ac.signal))
      .resolves.toEqual({ deleted: true })
    await expect(agentControl(client, 'agents.renameSession', { scope: 's', args: { ...cTarget, title: 'Renamed' } }, () => 's', ac.signal))
      .resolves.toEqual({ sessionId: 'codex:t1', title: 'Renamed' })
    await expect(agentControl(client, 'agents.pinSession', { scope: 's', args: { ...hTarget, pinned: true } }, () => 's', ac.signal))
      .resolves.toEqual({ sessionId: 's1', pinned: true })
    await expect(agentControl(client, 'agents.archiveSession', { scope: 's', args: { ...hTarget, archived: false } }, () => 's', ac.signal))
      .resolves.toEqual({ sessionId: 's1', archived: false })
    await expect(agentControl(client, 'agents.archiveSession', { scope: 's', args: { ...ocTarget, archived: true } }, () => 's', ac.signal))
      .resolves.toEqual({ sessionId: 'opencode:s1', archived: true })
    await expect(agentControl(client, 'agents.archiveSession', { scope: 's', args: { ...cTarget, archived: true } }, () => 's', ac.signal))
      .resolves.toEqual({ sessionId: 'codex:t1', archived: true })
    await expect(agentControl(client, 'agents.forkSession', { scope: 's', args: hTarget }, () => 's', ac.signal))
      .resolves.toEqual({ sessionId: 'forked-1' })
    await expect(agentControl(client, 'agents.searchSessions', { scope: 's', args: { hostId: 'h1', backend: 'harness', workspaceId: 'ws-1', query: 'auth' } }, () => 's', ac.signal))
      .resolves.toEqual({ items: [], hasMore: false })

    // Capability & schema rejections.
    // Codex project create & delete are now supported via Phase 3 M5.
    await expect(agentControl(client, 'agents.createWorkspace', { scope: 's', args: { hostId: 'h1', backend: 'codex', path: '/repo', operationId: 'op-create-codex-01' } }, () => 's', ac.signal))
      .resolves.toMatchObject({ workspaceId: 'ws-new', backend: 'codex' })
    expect(mocks.createAgentWorkspace).toHaveBeenLastCalledWith('h1', 'codex', '/repo', undefined, ac.signal, expect.stringMatching(/^[a-f0-9]{64}$/))
    await expect(agentControl(client, 'agents.deleteWorkspace', { scope: 's', args: { hostId: 'h1', backend: 'codex', workspaceId: wsId } }, () => 's', ac.signal))
      .resolves.toEqual({ deleted: true })
    await expect(agentControl(client, 'agents.pinSession', { scope: 's', args: { ...cTarget, pinned: true } }, () => 's', ac.signal)).rejects.toThrow()
    await expect(agentControl(client, 'agents.archiveSession', { scope: 's', args: { ...cTarget, archived: false } }, () => 's', ac.signal)).rejects.toThrow()
    await expect(agentControl(client, 'agents.archiveSession', { scope: 's', args: { ...clTarget, archived: true } }, () => 's', ac.signal)).rejects.toThrow()
    await expect(agentControl(client, 'agents.archiveSession', { scope: 's', args: { ...ocTarget, archived: false } }, () => 's', ac.signal)).rejects.toThrow()
    await expect(agentControl(client, 'agents.renameSession', { scope: 's', args: { ...hTarget, title: 'bad\ntitle' } }, () => 's', ac.signal)).rejects.toThrow()
    await expect(agentControl(client, 'agents.renameSession', { scope: 's', args: { ...hTarget, title: '   ' } }, () => 's', ac.signal)).rejects.toThrow()
    await expect(agentControl(client, 'agents.searchSessions', { scope: 's', args: { hostId: 'h1', backend: 'harness', workspaceId: 'ws-1', query: 'ok\0bad' } }, () => 's', ac.signal)).rejects.toThrow()
    await expect(agentControl(client, 'agents.searchSessions', { scope: 's', args: { hostId: 'h1', backend: 'harness', workspaceId: 'ws-1', query: 'ok\nbad' } }, () => 's', ac.signal)).rejects.toThrow()
    await expect(agentControl(client, 'agents.renameSession', { scope: 's', args: { ...hTarget, title: 'trailing\n' } }, () => 's', ac.signal)).rejects.toThrow()
    await expect(agentControl(client, 'agents.deleteWorkspace', { scope: 's', args: { hostId: 'h1', backend: 'harness', workspaceId: 'ws\nbad' } }, () => 's', ac.signal)).rejects.toThrow()
    await expect(agentControl(client, 'agents.createWorkspace', { scope: 's', args: { hostId: 'h1', backend: 'harness', path: '   ' } }, () => 's', ac.signal)).rejects.toThrow()
    await expect(agentControl(client, 'agents.listDirectory', { scope: 's', args: { hostId: 'h1', extra: true } }, () => 's', ac.signal)).rejects.toThrow()
    await expect(agentControl(client, 'agents.forkSession', { scope: 's', args: hTarget }, () => 'other', ac.signal)).rejects.toThrow('Authority changed')
  })

  it('enforces workspace isolation in Harness search, ACP deleteWorkspace, and Codex fork registration', async () => {
    // Harness search intersects session/search strictly with verified workspace.sessionIds.
    const harnessRt = Object.create(ClientModeRuntime.prototype) as ClientModeRuntime
    Object.assign(harnessRt, {
      withToolRemote: async (_h: string, signal: AbortSignal, fn: (remote: unknown, active: AbortSignal) => Promise<unknown>) =>
        fn({
          features: { remoteGateway: true },
          client: {
            rpc: vi.fn(async (method: string, params: unknown) => {
              const p = params as { method?: string; endpoint?: string }
              if (method === 'harness.stream.open' || p.endpoint === 'workspace/follow') {
                return { streamId: 'ws-stream-1' }
              }
              if (method === 'harness.rpc' || p.endpoint === 'session/search') {
                return {
                  ok: true,
                  value: {
                    items: [
                      { sessionId: 'allowed-1', title: 'Mine', snippet: 'auth fix' },
                      { sessionId: 'foreign-1', title: 'Secret', snippet: 'auth leak' },
                    ],
                    hasMore: false,
                  },
                }
              }
              throw new Error(`unexpected ${method}`)
            }),
            onEvent: () => () => {},
            onClose: () => () => {},
          },
        }, signal),
      verifyHarnessWorkspace: async () => ({ workspaceId: 'ws-1', path: '/repo/a', sessionIds: ['allowed-1'] }),
    })
    const searchRes = await harnessRt.searchAgentSessions({ hostId: 'h1', backend: 'harness', workspaceId: 'ws-1' }, 'auth', new AbortController().signal)
    expect(searchRes.items.map(i => i.sessionId)).toEqual(['allowed-1'])

    // ACP deleteWorkspace resolves path strictly from dsh/workspaceList and rejects missing workspace.
    const deletedPaths: string[] = []
    const acpRt = Object.create(ClientModeRuntime.prototype) as ClientModeRuntime
    Object.assign(acpRt, {
      withToolRemote: async (_h: string, signal: AbortSignal, fn: (remote: unknown, active: AbortSignal) => Promise<unknown>) =>
        fn({
          features: { acpSessionTools: true, claude: true },
          client: {
            rpc: vi.fn(async (_method: string, params: unknown) => {
              const p = params as { method: string; params: Record<string, unknown> }
              if (p.method === 'dsh/workspaceList') return [{ path: acpWsPath }]
              if (p.method === 'dsh/workspaceDelete') {
                deletedPaths.push(String(p.params.path))
                return {}
              }
              throw new Error(`unexpected ${p.method}`)
            }),
            onEvent: () => () => {},
            onClose: () => () => {},
          },
        }, signal),
    })
    await expect(acpRt.deleteAgentWorkspace('h1', 'claude', acpCwdWorkspaceId('/missing', 'claude'), new AbortController().signal))
      .rejects.toThrow('no longer available')
    expect(deletedPaths).toHaveLength(0)
    await expect(acpRt.deleteAgentWorkspace('h1', 'claude', acpWsId, new AbortController().signal)).resolves.toEqual({ deleted: true })
    expect(deletedPaths).toEqual([acpWsPath])

    // ACP searchAgentSessions uses prewarm:false and real { items: [{ conversationId, title, updatedAt }], hasMore } shape.
    let sawPrewarmFalse = false
    const acpSearchRt = Object.create(ClientModeRuntime.prototype) as ClientModeRuntime
    Object.assign(acpSearchRt, {
      withToolRemote: async (_h: string, signal: AbortSignal, fn: (remote: unknown, active: AbortSignal) => Promise<unknown>) =>
        fn({
          features: { acpSessionTools: true, claude: true, opencode: true, acpOpencodeArchive: false },
          client: {
            rpc: vi.fn(async (_method: string, params: unknown) => {
              const p = params as { method: string; params: Record<string, unknown> }
              if (p.method === 'dsh/workspaceList') return [{ path: acpWsPath }]
              if (p.method === 'dsh/sessionList') {
                sawPrewarmFalse = p.params.prewarm === false
                return {
                  items: [
                    { conversationId: 'conv-1', title: 'Auth refactor', updatedAt: 10 },
                    { conversationId: 'conv-2', title: 'Other task', updatedAt: 20 },
                  ],
                  hasMore: true,
                }
              }
              throw new Error(`unexpected ${p.method}`)
            }),
            onEvent: () => () => {},
            onClose: () => () => {},
          },
        }, signal),
    })
    const acpHits = await acpSearchRt.searchAgentSessions({ hostId: 'h1', backend: 'claude', workspaceId: acpWsId }, 'auth', new AbortController().signal)
    expect(sawPrewarmFalse).toBe(true)
    expect(acpHits).toEqual({
      items: [{ sessionId: 'claude:conv-1', title: 'Auth refactor', snippet: 'Auth refactor' }],
      hasMore: true,
    })

    // OpenCode archive requires acpOpencodeArchive capability and verifies response identity.
    await expect(acpSearchRt.archiveAgentSession({ hostId: 'h1', backend: 'opencode', workspaceId: opencodeWsId, sessionId: 'opencode:s1' }, true, new AbortController().signal))
      .rejects.toThrow('OpenCode native archiving')

    // Codex fork registers new thread in agentCodexBlankThreads scoped to (hostId, workspaceId).
    const blankThreads = new Map()
    const codexRt = Object.create(ClientModeRuntime.prototype) as ClientModeRuntime
    Object.assign(codexRt, {
      agentCodexBlankThreads: blankThreads,
      agentCodexModels: new Map(),
      agentCodexPermissions: new Map(),
      agentCodexActiveTurns: new Map(),
      withToolRemote: async (_h: string, signal: AbortSignal, fn: (remote: unknown, active: AbortSignal) => Promise<unknown>) =>
        fn({
          features: { codex: true },
          client: {
            rpc: vi.fn(async (_method: string, params: unknown) => {
              const p = params as { method: string }
              if (p.method === 'project/list') return { data: [{ id: 'proj-a', name: 'A', roots: [{ path: '/repo/a' }], position: 0, createdAt: 1, updatedAt: 1 }] }
              if (p.method === 'thread/list') return { data: [{ id: 't1', name: 'Orig', cwd: '/repo/a', createdAt: 1, updatedAt: 1, status: { type: 'idle' } }] }
              if (p.method === 'thread/fork') return { thread: { id: 't-fork', cwd: '/repo/a', createdAt: 2, updatedAt: 2, status: { type: 'idle' } } }
              throw new Error(`unexpected ${p.method}`)
            }),
            onEvent: () => () => {},
            onClose: () => () => {},
          },
        }, signal),
    })
    const forked = await codexRt.forkAgentSession({ hostId: 'h1', backend: 'codex', workspaceId: wsId, sessionId: 'codex:t1' }, new AbortController().signal)
    expect(forked).toEqual({ sessionId: 'codex:t-fork' })
    expect(blankThreads.get('h1\0codex:t-fork')).toMatchObject({ hostId: 'h1', workspaceId: wsId })
  })

  it('preserves drafts on rename/fork, updates pin/archive in place, and discards stale search responses', async () => {
    const resolveSearch: Array<(v: unknown) => void> = []
    const wsTarget = { hostId: 'h1', backend: 'harness', workspaceId: 'ws-1' }
    const s1 = { ...wsTarget, sessionId: 's1' }
    const s2 = { ...wsTarget, sessionId: 's2' }
    const control = vi.fn(async (route: string, payload: unknown) => {
      const args = (payload as { args: Record<string, unknown> }).args
      if (route === 'agents.history') return page(1)
      if (route === 'agents.sessions') return { sessions: [{ sessionId: 's1', title: 'One', updatedAt: 10 }, { sessionId: 's2', title: 'Two', updatedAt: 20 }], nextOffset: null }
      if (route === 'agents.renameSession') return { sessionId: args.sessionId, title: args.title }
      if (route === 'agents.pinSession') return { sessionId: args.sessionId, pinned: args.pinned }
      if (route === 'agents.archiveSession') return { sessionId: args.sessionId, archived: args.archived }
      if (route === 'agents.forkSession') return { sessionId: 's1-fork' }
      if (route === 'agents.deleteWorkspace') return { deleted: true }
      if (route === 'agents.workspaces') return { workspaces: [], unavailable: [] }
      if (route === 'agents.searchSessions') return new Promise(resolve => resolveSearch.push(resolve))
      throw new Error(`unexpected ${route}`)
    })
    const m = new AgentManager('scope', control as Control, vi.fn())
    await m.list(wsTarget)
    const t1 = m.open(s1, 'One')
    t1.draft = 'keep my draft'
    const t2 = m.open(s2, 'Two')
    t2.draft = 'other draft'

    // Rename updates tab & list title without touching draft.
    expect(await m.renameSession(s1, 'One Renamed')).toBe(true)
    expect(t1.title).toBe('One Renamed')
    expect(t1.draft).toBe('keep my draft')
    expect(m.lists.get(keyOf(wsTarget))?.sessions.find(s => s.sessionId === 's1')?.title).toBe('One Renamed')

    // Pin sorts pinned session to the front without disturbing tabs.
    expect(await m.pinSession(s1, true)).toBe(true)
    expect(m.lists.get(keyOf(wsTarget))?.sessions[0]?.sessionId).toBe('s1')
    expect(t2.draft).toBe('other draft')

    // Fork opens new tab while preserving source tab & draft.
    const forkedTab = await m.forkSession(s1)
    expect(forkedTab?.target.sessionId).toBe('s1-fork')
    expect(t1.draft).toBe('keep my draft')

    // Out-of-order search: stale response must be ignored.
    const p1 = m.searchSessions(wsTarget, 'old')
    const p2 = m.searchSessions(wsTarget, 'new')
    resolveSearch[1]!({ items: [{ sessionId: 's2', title: 'Two', snippet: 'new hit' }], hasMore: false })
    await p2
    resolveSearch[0]!({ items: [{ sessionId: 's1', title: 'One', snippet: 'stale hit' }], hasMore: false })
    await p1
    expect(m.searchResults.get(keyOf(wsTarget))?.query).toBe('new')
    expect(m.searchResults.get(keyOf(wsTarget))?.items.map(i => i.sessionId)).toEqual(['s2'])

    // Archive removes session from list, search, and closes non-busy tab.
    expect(await m.archiveSession(s2, true)).toBe(true)
    expect(m.lists.get(keyOf(wsTarget))?.sessions.some(s => s.sessionId === 's2')).toBe(false)
    expect(m.tabs.has(keyOf(s2))).toBe(false)

    // Delete workspace removes favorite, closes child session tabs, unfollows child watch, and refreshes only host catalog.
    m.favorite(wsTarget, 'Fav')
    m.follow(s1, true)
    expect(m.watch.jobs.has(keyOf(s1))).toBe(true)
    expect(await m.deleteWorkspace(wsTarget)).toBe(true)
    expect(m.favorites.has(keyOf(wsTarget))).toBe(false)
    expect(m.tabs.has(keyOf(s1))).toBe(false)
    expect(m.watch.jobs.has(keyOf(s1))).toBe(false)
    m.close()
  })
})

describe('Module G: Context pressure and Todo checklist', () => {
  it('parses Harness and ACP/Codex contextPressure, tokenUsage, cacheHitRate, and token counts', () => {
    expect(parseContextPressure({ used: 50_000, size: 100_000 })).toEqual({ used: 50_000, size: 100_000, ratio: 0.5 })
    expect(parseContextPressure({ used: 150_000, size: 100_000 })).toEqual({ used: 150_000, size: 100_000, ratio: 1 })
    expect(parseContextPressure({ contextWindow: 200_000, projectedTokens: 160_000, pressureTokens: 120_000 })).toEqual({
      used: 160_000, size: 200_000, ratio: 0.8,
    })
    expect(parseContextPressure({ contextWindow: 200_000, pressureTokens: 40_000 })).toEqual({
      used: 40_000, size: 200_000, ratio: 0.2,
    })
    expect(parseContextPressure({ used: 10, size: 0 })).toBeUndefined()
    expect(parseContextPressure({ used: -1, size: 100 })).toBeUndefined()
    expect(parseContextPressure({ used: Number.NaN, size: 100 })).toBeUndefined()
    expect(parseContextPressure(null)).toBeUndefined()

    const usage = parseTokenUsage({ uncachedInputTokens: 1000, outputTokens: 250, cacheReadTokens: 3000, cacheWriteTokens: 1000 })
    expect(usage).toEqual({ inputTokens: 5000, outputTokens: 250, cacheReadTokens: 3000, cacheWriteTokens: 1000 })
    expect(cacheHitRate(usage!)).toBe(0.6)
    expect(cacheHitRate({ inputTokens: 0, outputTokens: 10, cacheReadTokens: 0 })).toBeUndefined()
    expect(parseTokenUsage({ uncachedInputTokens: 10 })).toBeUndefined()
    expect(parseTokenUsage({ uncachedInputTokens: 10, outputTokens: 5, cacheReadTokens: -1 })).toBeUndefined()
    expect(parseTokenUsage({ uncachedInputTokens: Number.MAX_SAFE_INTEGER, outputTokens: 5, cacheReadTokens: 10 })).toBeUndefined()

    expect(formatTokenCount(500)).toBe('500')
    expect(formatTokenCount(1500)).toBe('1.5k')
    expect(formatTokenCount(128_400)).toBe('128k')
    expect(formatTokenCount(1_250_000)).toBe('1.3M')
  })

  it('extracts latest todos from tool/call, inline TodoWrite, and todo/write events and skips todo/write in timeline', () => {
    const rec = (seq: number, type: string, data: unknown) => ({
      seq,
      type,
      truncated: false,
      json: JSON.stringify({ type: 'event', event: { seq, type, data } }),
    })
    const records = [
      rec(1, 'tool/call', { name: 'todo_write', arguments: JSON.stringify({ todos: [{ content: 'Old', status: 'pending' }] }) }),
      rec(2, 'assistant/message', { message: { content: [{ type: 'tool-call', name: 'TodoWrite', arguments: { todos: [{ content: 'Mid', status: 'in_progress' }] } }] } }),
      rec(3, 'todo/write', { todos: [{ content: 'Step 1', status: 'completed' }, { content: 'Step 2', status: 'inProgress' }] }),
    ]
    expect(extractLatestTodos(records)).toEqual([
      { content: 'Step 1', status: 'completed' },
      { content: 'Step 2', status: 'in_progress' },
    ])
    // Explicit empty array clears prior list.
    expect(extractLatestTodos([...records, rec(4, 'todo/write', { todos: [] })])).toEqual([])
    // buildTimeline hides todo/write noise even when truncated.
    expect(buildTimeline([records[2]!])).toEqual([])
    expect(buildTimeline([{ seq: 5, type: 'todo/write', truncated: true, json: '{"event":{"type":"todo/write"' }])).toEqual([])
    expect(extractLatestTodos([...records, { seq: 5, type: 'todo/write', truncated: true, json: '{"broken' }])).toEqual([])
  })

  it('validates usage NDJSON frames, updates tab.usage, clears pressure on explicit null, and clears on closeTab', async () => {
    expect(parseAgentStreamFrame(JSON.stringify({
      type: 'usage',
      contextPressure: { used: 8000, size: 10000 },
      tokenUsage: { inputTokens: 12000, outputTokens: 800 },
    }))).toEqual({
      type: 'usage',
      contextPressure: { used: 8000, size: 10000, ratio: 0.8 },
      tokenUsage: { inputTokens: 12000, outputTokens: 800 },
    })
    expect(parseAgentStreamFrame(JSON.stringify({ type: 'usage', contextPressure: null }))).toEqual({
      type: 'usage',
      contextPressure: null,
    })
    expect(parseAgentStreamFrame(JSON.stringify({ type: 'usage', contextPressure: { used: -5, size: 10 } }))).toBeUndefined()
    expect(parseAgentStreamFrame(JSON.stringify({ type: 'usage' }))).toBeUndefined()

    const opened: Array<{ onFrame: (f: AgentStreamFrame) => void }> = []
    const openStream: AgentStreamOpener = async (_p, onFrame, signal) => {
      opened.push({ onFrame })
      await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
    }
    const control = vi.fn(async (route: string) => {
      if (route === 'agents.history') return page(1)
      throw new Error(`unexpected ${route}`)
    })
    const m = new AgentManager('scope', control as Control, vi.fn(), undefined, openStream)
    const tab = m.open(target('h1', 's1'), 'S1')
    m.setVisible(true)
    expect(opened).toHaveLength(1)
    opened[0]!.onFrame({
      type: 'usage',
      contextPressure: { used: 85_000, size: 100_000, ratio: 0.85 },
      tokenUsage: { inputTokens: 90_000, outputTokens: 5_000 },
    })
    expect(tab.usage?.contextPressure?.ratio).toBe(0.85)
    expect(tab.usage?.tokenUsage?.inputTokens).toBe(90_000)

    opened[0]!.onFrame({ type: 'usage', contextPressure: null })
    expect(tab.usage?.contextPressure).toBeNull()
    expect(tab.usage?.tokenUsage?.inputTokens).toBe(90_000)

    m.closeTab(tab)
    expect(tab.usage).toBeUndefined()
    m.close()
  })

  it('emits live usage frames and todo/write records for Codex and ACP streams', async () => {
    // ACP stream: usage_update + plan -> usage frame + todo/write record.
    const acpWsPath = '/repo/ws-g'
    const acpWsId = acpCwdWorkspaceId(acpWsPath, 'claude')
    const acpTarget = { hostId: 'h1', backend: 'claude', workspaceId: acpWsId, sessionId: 'claude:s1' }
    const acpListeners = new Set<(e: { event: string; data: unknown }) => void>()
    const acpAc = new AbortController()
    const acpRt = Object.create(ClientModeRuntime.prototype) as ClientModeRuntime
    Object.assign(acpRt, {
      agentInteractions: new Map(),
      agentInteractionOps: new Map(),
      withToolRemote: async (_h: string, signal: AbortSignal, fn: (remote: unknown, active: AbortSignal) => Promise<unknown>) =>
        fn({
          features: { acpSessionTools: true, claude: true },
          client: {
            rpc: vi.fn(async (method: string, params: unknown) => {
              if (method === 'agent.acp.transfer.open' || method === 'agent.acp.transfer.chunk') return {}
              if (method === 'agent.acp.transfer.commit') {
                return { kind: 'inline', response: { events: [], hasMore: false, contextUsage: { used: 1000, size: 10000 } } }
              }
              if (method === 'agent.acp.stream.open') {
                const { streamId, sessionId } = params as { streamId: string; sessionId: string }
                setTimeout(() => {
                  for (const l of acpListeners) {
                    l({ event: 'agent.acp.frame', data: { streamId, sessionId, frame: { method: 'session/update', params: { update: { sessionUpdate: 'usage_update', used: 4000, size: 10000 } } } } })
                    l({ event: 'agent.acp.frame', data: { streamId, sessionId, frame: { method: 'session/update', params: { update: { sessionUpdate: 'plan', entries: [{ content: 'Do A', status: 'completed' }] } } } } })
                  }
                  setTimeout(() => acpAc.abort(), 5)
                }, 5)
                return {}
              }
              if (method === 'agent.acp.stream.close') return {}
              const call = params as { method: string }
              if (call.method === 'dsh/workspaceList') return [{ path: acpWsPath }]
              if (call.method === 'dsh/sessionStatus') return { status: 'idle' }
              throw new Error(`unexpected ${method}`)
            }),
            onEvent: (l: (e: { event: string; data: unknown }) => void) => { acpListeners.add(l); return () => { acpListeners.delete(l) } },
            onClose: () => () => {},
          },
        }, signal),
    })
    const acpFrames: AgentStreamFrame[] = []
    await acpRt.streamAgentSession(acpTarget, f => acpFrames.push(f), acpAc.signal)
    expect(acpFrames.some(f => f.type === 'usage' && f.contextPressure?.ratio === 0.4)).toBe(true)
    expect(acpFrames.some(f => f.type === 'todos' && f.items[0]?.content === 'Do A')).toBe(true)

    // Codex stream: thread/tokenUsage/updated + turn/plan/updated.
    const cxWsId = codexProjectWorkspaceId('proj-g')
    const cxTarget = { hostId: 'h1', backend: 'codex', workspaceId: cxWsId, sessionId: 'codex:t1' }
    const cxListeners = new Set<(e: { event: string; data: unknown }) => void>()
    const cxAc = new AbortController()
    const cxUsage = new Map()
    const cxRt = Object.create(ClientModeRuntime.prototype) as ClientModeRuntime
    Object.assign(cxRt, {
      agentInteractions: new Map(),
      agentInteractionOps: new Map(),
      agentCodexBlankThreads: new Map(),
      agentCodexModels: new Map(),
      agentCodexPermissions: new Map(),
      agentCodexActiveTurns: new Map(),
      agentCodexUsage: cxUsage,
      agentWriteOps: new Map(),
      agentCompactionOps: new Map(),
      agentUploadOps: new Map(),
      agentStagedUploads: new Map(),
      withToolRemote: async (_h: string, signal: AbortSignal, fn: (remote: unknown, active: AbortSignal) => Promise<unknown>) =>
        fn({
          features: { codex: true },
          client: {
            rpc: vi.fn(async (method: string, params: unknown) => {
              if (method === 'codex.app.transfer.open' || method === 'codex.app.transfer.chunk') return {}
              if (method === 'codex.app.transfer.commit') {
                return { kind: 'inline', response: { header: { version: 1, id: 'codex:t1', createdAt: 1000 }, cursor: 0, nextTurn: 1, hasMore: false, records: [] } }
              }
              if (method === 'codex.app.stream.open') {
                const { streamId, threadId } = params as { streamId: string; threadId: string }
                setTimeout(() => {
                  for (const l of cxListeners) {
                    l({ event: 'codex.app.frame', data: { streamId, threadId, frame: { method: 'thread/tokenUsage/updated', params: { tokenUsage: { total: { inputTokens: 1000, cachedInputTokens: 400, outputTokens: 200 }, last: { inputTokens: 800, cachedInputTokens: 0, outputTokens: 100 }, modelContextWindow: 2000 } } } } })
                    l({ event: 'codex.app.frame', data: { streamId, threadId, frame: { method: 'turn/plan/updated', params: { plan: [{ step: 'Run tests', status: 'inProgress' }] } } } })
                  }
                  setTimeout(() => cxAc.abort(), 5)
                }, 5)
                return {}
              }
              if (method === 'codex.app.stream.close') return {}
              const p = params as { method?: string }
              if (p.method === 'project/list') return { data: [{ id: 'proj-g', name: 'G', roots: [{ path: '/repo/g' }], position: 0, createdAt: 1, updatedAt: 1 }] }
              if (p.method === 'thread/list') return { data: [{ id: 't1', name: 'T1', cwd: '/repo/g', createdAt: 1, updatedAt: 1, status: { type: 'idle' } }] }
              throw new Error(`unexpected ${method} ${p.method}`)
            }),
            onEvent: (l: (e: { event: string; data: unknown }) => void) => { cxListeners.add(l); return () => { cxListeners.delete(l) } },
            onClose: () => () => {},
          },
        }, signal),
    })
    const cxFrames: AgentStreamFrame[] = []
    await cxRt.streamAgentSession(cxTarget, f => cxFrames.push(f), cxAc.signal)
    expect(cxFrames.some(f => f.type === 'usage' && f.tokenUsage?.inputTokens === 1000)).toBe(true)
    expect(cxFrames.some(f => f.type === 'todos' && f.items[0]?.content === 'Run tests')).toBe(true)
    expect(cxUsage.size).toBe(1)
  })
})

describe('Module F1: GFM tables, Diff highlighting, and in-memory image preview', () => {
  it('parses GFM tables with alignment, escaped pipes, normalization, and paragraph splitting', () => {
    const md = [
      'Intro paragraph',
      '| Name | Value | Align |',
      '| :--- | :---: | ---: |',
      '| a\\|b | 1 | ok |',
      '| end\\\\|',
      '| short | 2 |',
    ].join('\n')
    const blocks = parseMarkdownBlocks(md)
    expect(blocks).toEqual([
      { type: 'paragraph', text: 'Intro paragraph' },
      {
        type: 'table',
        headers: ['Name', 'Value', 'Align'],
        alignments: ['left', 'center', 'right'],
        rows: [['a|b', '1', 'ok'], ['end\\', '', ''], ['short', '2', '']],
      },
    ])
    // Invalid separator stays paragraph.
    expect(parseMarkdownBlocks('| A | B |\n| foo | bar |')).toEqual([
      { type: 'paragraph', text: '| A | B |\n| foo | bar |' },
    ])
  })

  it('parses unified diffs, forced fenced diffs, edit_file args, and tool/result diff blocks', () => {
    const unified = 'diff --git a/x.ts b/x.ts\n@@ -1,2 +1,2 @@\n-old\n+new\n ctx'
    expect(parseDiffLines(unified)).toEqual([
      { kind: 'meta', text: 'diff --git a/x.ts b/x.ts' },
      { kind: 'hunk', text: '@@ -1,2 +1,2 @@' },
      { kind: 'del', text: '-old', oldLine: 1 },
      { kind: 'add', text: '+new', newLine: 1 },
      { kind: 'context', text: ' ctx', oldLine: 2, newLine: 2 },
    ])
    expect(parseDiffLines('plain text')).toBeUndefined()
    expect(parseDiffLines('+added', true)).toEqual([{ kind: 'add', text: '+added' }])

    const editDiff = extractEditToolDiff('edit_file', {
      Path: '/repo/a.ts',
      Edits: [{ Target: 'const x = 1', Replacement: 'const x = 2' }],
    })
    expect(editDiff).toEqual([
      { kind: 'meta', text: '/repo/a.ts' },
      { kind: 'del', text: '-const x = 1', oldLine: 1 },
      { kind: 'add', text: '+const x = 2', newLine: 1 },
    ])

    const items = buildTimeline([
      {
        seq: 1,
        type: 'tool/call',
        truncated: false,
        json: JSON.stringify({ event: { seq: 1, type: 'tool/call', data: { callId: 'e1', name: 'edit_file', arguments: { old_string: 'a', new_string: 'b' } } } }),
      },
      {
        seq: 2,
        type: 'user/message',
        truncated: false,
        json: JSON.stringify({
          event: {
            seq: 2,
            type: 'user/message',
            data: {
              source: { kind: 'user' },
              message: { content: [{ type: 'image', attachment: { attachmentId: 'img-1', mediaType: 'image/png', bytes: 120 } }] },
            },
          },
        }),
      },
    ])
    expect(items[0]).toMatchObject({ kind: 'tool', diffLines: [{ kind: 'del', text: '-a' }, { kind: 'add', text: '+b' }] })
    expect(items[1]).toMatchObject({ kind: 'user', images: 1, imageRefs: [{ attachmentId: 'img-1', mediaType: 'image/png', bytes: 120 }] })
  })

  it('tracks multi-hunk diff line numbers, git headers, comments, stats, tool classification, and palette filtering', () => {
    const multi = [
      'diff --git a/foo.ts b/foo.ts',
      'rename from a.ts',
      'rename to foo.ts',
      '--- a/a.ts',
      '+++ b/foo.ts',
      '@@ -10,3 +12,3 @@',
      '--- old comment',
      ' keep',
      '+new line',
      '\\ No newline at end of file',
      '@@ -30,1 +32,2 @@',
      ' tail',
      '+added',
      '',
    ].join('\n')
    const lines = parseDiffLines(multi)
    expect(lines).toEqual([
      { kind: 'meta', text: 'diff --git a/foo.ts b/foo.ts' },
      { kind: 'meta', text: 'rename from a.ts' },
      { kind: 'meta', text: 'rename to foo.ts' },
      { kind: 'meta', text: '--- a/a.ts' },
      { kind: 'meta', text: '+++ b/foo.ts' },
      { kind: 'hunk', text: '@@ -10,3 +12,3 @@' },
      { kind: 'del', text: '--- old comment', oldLine: 10 },
      { kind: 'context', text: ' keep', oldLine: 11, newLine: 12 },
      { kind: 'add', text: '+new line', newLine: 13 },
      { kind: 'meta', text: '\\ No newline at end of file' },
      { kind: 'hunk', text: '@@ -30,1 +32,2 @@' },
      { kind: 'context', text: ' tail', oldLine: 30, newLine: 32 },
      { kind: 'add', text: '+added', newLine: 33 },
    ])
    expect(countDiffStats(lines)).toEqual({ additions: 2, deletions: 1 })
    expect(countDiffStats(undefined)).toEqual({ additions: 0, deletions: 0 })

    expect(extractEditToolDiff('edit_file', { Path: '/a.ts', old_string: '', new_string: 'hi' })).toEqual([
      { kind: 'meta', text: '/a.ts' },
      { kind: 'add', text: '+hi', newLine: 1 },
    ])

    expect(classifyToolKind('read_file')).toBe('read')
    expect(classifyToolKind('edit_file')).toBe('edit')
    expect(classifyToolKind('run_command')).toBe('bash')
    expect(classifyToolKind('grep_search')).toBe('search')
    expect(classifyToolKind('mcp__github__list_issues')).toBe('mcp')
    // Ensure suffix false positives do not occur
    expect(classifyToolKind('refresh')).toBe('other')
    expect(classifyToolKind('get_thread')).toBe('other')
    expect(classifyToolKind('list_models')).toBe('other')
    expect(classifyToolKind('flush')).toBe('other')
    expect(shortToolLabel('run_command')).toBe('Bash')
    expect(shortToolLabel('mcp__github__issues')).toBe('github__issues')

    const sorted = sortThreadsForSidebar([
      { sessionId: 's1', title: 'older', updatedAt: 10 },
      { sessionId: 's2', title: 'running', running: true, updatedAt: 5 },
      { sessionId: 's3', title: 'pinned', pinned: true, updatedAt: 1 },
      { sessionId: 's4', title: 'newer', updatedAt: 20 },
    ])
    expect(sorted.map(s => s.sessionId)).toEqual(['s3', 's2', 's4', 's1'])

    const noop = () => undefined
    const palette: CommandPaletteItem[] = [
      { id: '1', group: 'sessions', title: 'Auth refactor', subtitle: 'us-vps', onSelect: noop },
      { id: '2', group: 'attention', title: 'Auth review', subtitle: 'eu-vps', onSelect: noop },
      { id: '3', group: 'commands', title: 'Refresh all hosts', keywords: 'reload', onSelect: noop },
    ]
    expect(filterCommandPaletteItems(palette, 'auth').map(i => i.id)).toEqual(['2', '1'])
    expect(filterCommandPaletteItems(palette, 'reload').map(i => i.id)).toEqual(['3'])
    expect(filterCommandPaletteItems(palette, 'auth eu').map(i => i.id)).toEqual(['2'])
  })

  it('validates agents.attachment strictly, enforces MIME/size caps, and revokes object URLs on close', async () => {
    const readAgentAttachment = vi.fn(async () => ({ mediaType: 'image/png', data: 'iVBORw0KGgo=' }))
    const fakeClient = { readAgentAttachment } as unknown as Parameters<typeof agentControl>[0]
    const ac = new AbortController()
    const hTarget = { hostId: 'h1', backend: 'harness', workspaceId: 'ws-1', sessionId: 's1' }

    await expect(agentControl(fakeClient, 'agents.attachment', {
      scope: 's1',
      args: { ...hTarget, attachmentId: 'att-1', attachment: { attachmentId: 'att-1', mediaType: 'image/png', bytes: 12 } },
    }, () => 's1', ac.signal)).resolves.toEqual({ mediaType: 'image/png', data: 'iVBORw0KGgo=' })

    // Rejects SVG, oversized bytes, control chars, extra keys, and scope mismatch.
    await expect(agentControl(fakeClient, 'agents.attachment', {
      scope: 's1',
      args: { ...hTarget, attachmentId: 'att-1', attachment: { attachmentId: 'att-1', mediaType: 'image/svg+xml' } },
    }, () => 's1', ac.signal)).rejects.toThrow()
    await expect(agentControl(fakeClient, 'agents.attachment', {
      scope: 's1',
      args: { ...hTarget, attachmentId: 'att-1', attachment: { attachmentId: 'att-1', bytes: 25 * 1024 * 1024 } },
    }, () => 's1', ac.signal)).rejects.toThrow()
    await expect(agentControl(fakeClient, 'agents.attachment', {
      scope: 's1',
      args: { ...hTarget, attachmentId: 'att-1', attachment: { attachmentId: 'att-2', mediaType: 'image/png' } },
    }, () => 's1', ac.signal)).rejects.toThrow()
    await expect(agentControl(fakeClient, 'agents.attachment', {
      scope: 's1',
      args: { ...hTarget, attachmentId: 'bad\nid' },
    }, () => 's1', ac.signal)).rejects.toThrow()
    await expect(agentControl(fakeClient, 'agents.attachment', {
      scope: 's1',
      args: { ...hTarget, attachmentId: 'att-1', extra: 1 },
    }, () => 's1', ac.signal)).rejects.toThrow()
    await expect(agentControl(fakeClient, 'agents.attachment', {
      scope: 's1',
      args: { ...hTarget, attachmentId: 'att-1' },
    }, () => 'other', ac.signal)).rejects.toThrow('Authority changed')

    // ACP attachment preview rejected; Harness rejects SVG response.
    const acpRt = Object.create(ClientModeRuntime.prototype) as ClientModeRuntime
    Object.assign(acpRt, {
      withToolRemote: async (_h: string, signal: AbortSignal, fn: (remote: unknown, active: AbortSignal) => Promise<unknown>) =>
        fn({ features: { remoteGateway: true }, client: { rpc: vi.fn(), onEvent: () => () => {}, onClose: () => () => {} } }, signal),
    })
    await expect(acpRt.readAgentAttachment({ hostId: 'h1', backend: 'claude', workspaceId: 'ws', sessionId: 'claude:1' }, 'att-1', undefined, ac.signal))
      .rejects.toThrow('not available for ACP')

    const harnessRt = Object.create(ClientModeRuntime.prototype) as ClientModeRuntime
    Object.assign(harnessRt, {
      verifyHarnessWorkspaceSession: async () => {},
      withToolRemote: async (_h: string, signal: AbortSignal, fn: (remote: unknown, active: AbortSignal) => Promise<unknown>) =>
        fn({
          features: { remoteGateway: true },
          client: {
            rpc: vi.fn(async () => ({ ok: true, value: { attachment: { mediaType: 'image/svg+xml' }, data: 'PHN2Zz4=' } })),
            onEvent: () => () => {},
            onClose: () => () => {},
          },
        }, signal),
    })
    await expect(harnessRt.readAgentAttachment(hTarget, 'att-1', undefined, ac.signal)).rejects.toThrow('Unsupported image media type')

    // Object URL lifecycle: create, revoke on closeTab, no leak when closed mid-fetch.
    const createSpy = vi.spyOn(URL, 'createObjectURL').mockImplementation(() => `blob:mock-${Math.random()}`)
    const revokeSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
    try {
      let releaseSlow!: (v: unknown) => void
      const control = vi.fn(async (route: string, payload: unknown) => {
        if (route === 'agents.history') return page(1)
        const id = (payload as { args: { attachmentId: string } }).args.attachmentId
        if (id === 'slow') return new Promise(resolve => { releaseSlow = resolve })
        return { mediaType: 'image/png', data: 'iVBORw0KGgo=' }
      })
      const m = new AgentManager('scope', control as Control, vi.fn())
      const tab = m.open(hTarget, 'H')
      await m.loadImageAttachment(tab, { attachmentId: 'att-1', mediaType: 'image/png', bytes: 8 })
      const createdUrl = tab.imageUrls?.get('att-1')?.url
      expect(createdUrl).toMatch(/^blob:mock-/)

      const slowLoad = m.loadImageAttachment(tab, { attachmentId: 'slow', mediaType: 'image/png', bytes: 8 })
      m.closeTab(tab)
      expect(revokeSpy).toHaveBeenCalledWith(createdUrl)
      const countBefore = createSpy.mock.calls.length
      releaseSlow({ mediaType: 'image/png', data: 'iVBORw0KGgo=' })
      await slowLoad
      expect(createSpy.mock.calls.length).toBe(countBefore)
      m.close()
    } finally {
      createSpy.mockRestore()
      revokeSpy.mockRestore()
    }
  })
})

describe('Module F2: composer enhancements', () => {
  const validPngBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='

  it('parses slash queries, mention tokens, and byte limits', () => {
    expect(extractSlashQuery('/')).toBe('')
    expect(extractSlashQuery('/comp')).toBe('comp')
    expect(extractSlashQuery('/COMPACT')).toBe('compact')
    expect(extractSlashQuery('/compact now')).toBeNull()
    expect(extractSlashQuery('hello /compact')).toBeNull()

    expect(extractMentionQuery('@src/a', 6)).toEqual({ start: 0, end: 6, query: 'src/a' })
    expect(extractMentionQuery('look @foo.ts', 12)).toEqual({ start: 5, end: 12, query: 'foo.ts' })
    expect(extractMentionQuery('look @', 6)).toEqual({ start: 5, end: 6, query: '' })
    expect(extractMentionQuery('email@domain.com', 16)).toBeNull()
    expect(extractMentionQuery('look @"bad', 10)).toBeNull()

    expect(formatByteLimit(512)).toBe('512 B')
    expect(formatByteLimit(4096)).toBe('4 KiB')
    expect(formatByteLimit(20 * 1024 * 1024)).toBe('20 MiB')
    expect(formatByteLimit(100 * 1024 * 1024)).toBe('100 MiB')
    expect(formatByteLimit(1.5 * 1024 * 1024)).toBe('1.5 MiB')
  })

  it('validates strict Zod routes for commands, compact, fileReferences, upload, and attachment sends', async () => {
    const hTarget = { hostId: 'h1', backend: 'harness', workspaceId: 'ws-1', sessionId: 's1' }
    const cxTarget = { hostId: 'h1', backend: 'codex', workspaceId: codexProjectWorkspaceId('/repo'), sessionId: 'codex:t1' }
    const opId = 'op_valid_0123456789'
    const fakeClient = {
      listAgentCommands: vi.fn(async () => ({ commands: [{ name: 'compact' }], supportsAsyncCompaction: true })),
      compactAgentSession: vi.fn(async () => ({ status: 'accepted', remoteOperationId: 'rop-1' })),
      getAgentCompactionStatus: vi.fn(async () => ({ status: 'running', remoteOperationId: 'rop-1' })),
      listAgentFileReferences: vi.fn(async () => ({ items: [{ path: 'src/index.ts', kind: 'file' }] })),
      uploadAgentAttachment: vi.fn(async () => ({ status: 'accepted', receiptId: 'r-1', bytes: 12 })),
      discardAgentStagedUpload: vi.fn(() => true),
      sendAgentMessageWithAttachments: vi.fn(async (_t, _m, _a, id) => ({ operationId: id, sessionId: 's1', status: 'accepted' })),
      getAgentAttachmentSendReceipt: vi.fn(() => undefined),
      getAgentCodexReceipt: vi.fn(() => undefined),
      sendAgentCodexMessage: vi.fn(async (_t, _m, id) => ({ operationId: id, sessionId: 'codex:t1', status: 'accepted' })),
      runSessionTool: vi.fn(async (_op, args) => ({ operationId: args.operationId, status: 'accepted' })),
    } as unknown as Parameters<typeof agentControl>[0]
    const ac = new AbortController()

    await expect(agentControl(fakeClient, 'agents.commands', { scope: 'sc', args: hTarget }, () => 'sc', ac.signal))
      .resolves.toEqual({ commands: [{ name: 'compact' }], supportsAsyncCompaction: true })

    await expect(agentControl(fakeClient, 'agents.compact', { scope: 'sc', args: { ...hTarget, operationId: opId } }, () => 'sc', ac.signal))
      .resolves.toMatchObject({ status: 'accepted', remoteOperationId: 'rop-1', operationId: opId })
    // Rejects non-harness and bad operationId.
    await expect(agentControl(fakeClient, 'agents.compact', { scope: 'sc', args: { ...cxTarget, operationId: opId } }, () => 'sc', ac.signal)).rejects.toThrow()
    await expect(agentControl(fakeClient, 'agents.compact', { scope: 'sc', args: { ...hTarget, operationId: 'short' } }, () => 'sc', ac.signal)).rejects.toThrow()

    await expect(agentControl(fakeClient, 'agents.compactStatus', { scope: 'sc', args: { ...hTarget, remoteOperationId: 'rop-1' } }, () => 'sc', ac.signal))
      .resolves.toEqual({ status: 'running', remoteOperationId: 'rop-1' })

    await expect(agentControl(fakeClient, 'agents.fileReferences', { scope: 'sc', args: { ...hTarget, query: 'src/' } }, () => 'sc', ac.signal))
      .resolves.toEqual({ items: [{ path: 'src/index.ts', kind: 'file' }] })
    await expect(agentControl(fakeClient, 'agents.fileReferences', { scope: 'sc', args: { ...hTarget, query: 'bad\nquery' } }, () => 'sc', ac.signal)).rejects.toThrow()
    await expect(agentControl(fakeClient, 'agents.fileReferences', { scope: 'sc', args: { ...cxTarget, query: 'src' } }, () => 'sc', ac.signal)).rejects.toThrow()

    await expect(agentControl(fakeClient, 'agents.uploadAttachment', {
      scope: 'sc',
      args: { ...hTarget, operationId: opId, mediaType: 'image/png', name: 'shot.png', data: validPngBase64 },
    }, () => 'sc', ac.signal)).resolves.toMatchObject({ status: 'accepted', receiptId: 'r-1', operationId: opId })
    await expect(agentControl(fakeClient, 'agents.uploadAttachment', {
      scope: 'sc',
      args: { ...hTarget, operationId: opId, mediaType: 'image/svg+xml', name: 'x.svg', data: validPngBase64 },
    }, () => 'sc', ac.signal)).rejects.toThrow()
    await expect(agentControl(fakeClient, 'agents.uploadAttachment', {
      scope: 'sc',
      args: { ...hTarget, operationId: opId, mediaType: 'image/png', name: '../evil.png', data: validPngBase64 },
    }, () => 'sc', ac.signal)).rejects.toThrow()
    for (const badName of ['.', '..', 'a:b.png', 'bad\u0007name.png']) {
      await expect(agentControl(fakeClient, 'agents.uploadAttachment', {
        scope: 'sc',
        args: { ...hTarget, operationId: opId, mediaType: 'image/png', name: badName, data: validPngBase64 },
      }, () => 'sc', ac.signal)).rejects.toThrow()
    }
    await expect(agentControl(fakeClient, 'agents.discardUpload', {
      scope: 'sc',
      args: { ...hTarget, receiptId: 'staged:abc-123' },
    }, () => 'sc', ac.signal)).resolves.toEqual({ discarded: true })
    await expect(agentControl(fakeClient, 'agents.discardUpload', {
      scope: 'sc',
      args: { ...hTarget, receiptId: 'not-staged-id' },
    }, () => 'sc', ac.signal)).rejects.toThrow()

    // Attachment send allows empty text and rejects duplicate receiptIds.
    await expect(agentControl(fakeClient, 'agents.send', {
      scope: 'sc',
      args: { ...hTarget, operationId: opId, message: '', attachments: [{ receiptId: 'r-1' }] },
    }, () => 'sc', ac.signal)).resolves.toMatchObject({ status: 'accepted', operationId: opId })
    await expect(agentControl(fakeClient, 'agents.send', {
      scope: 'sc',
      args: { ...hTarget, operationId: opId, message: 'hi', attachments: [{ receiptId: 'r-1' }, { receiptId: 'r-1' }] },
    }, () => 'sc', ac.signal)).rejects.toThrow()
    // Plain-text send stays on remote_send_message.
    await expect(agentControl(fakeClient, 'agents.send', {
      scope: 'sc',
      args: { ...hTarget, operationId: opId, message: 'hello' },
    }, () => 'sc', ac.signal)).resolves.toMatchObject({ status: 'accepted', operationId: opId })
    expect(fakeClient.runSessionTool).toHaveBeenCalledWith('remote_send_message', expect.any(Object), ac.signal)
  })

  it('handles async compaction, unconfirmed freeze, file references cap, and upload limits/staging in ClientModeRuntime', async () => {
    const ac = new AbortController()
    const hTarget = { hostId: 'h1', backend: 'harness', workspaceId: 'ws-1', sessionId: 's1' }
    const rpcMock = vi.fn(async (method: string): Promise<unknown> => {
      if (method === 'harness.remote.compaction.submit') return { operationId: 'rop-42', state: 'accepted' }
      if (method === 'harness.remote.compaction.status') return { operationId: 'rop-42', state: 'succeeded', message: 'Done' }
      return { ok: true, value: { receiptId: 'hr-1' } }
    })
    const rt = Object.create(ClientModeRuntime.prototype) as ClientModeRuntime
    const compactionOps = new Map()
    const uploadOps = new Map()
    const fileUploadOps = new Map()
    const attachSendOps = new Map()
    const staged = new Map()
    Object.assign(rt, {
      agentCompactionOps: compactionOps,
      agentUploadOps: uploadOps,
      agentFileUploadOps: fileUploadOps,
      agentWriteOps: attachSendOps,
      agentStagedUploads: staged,
      agentCodexBlankThreads: new Map(),
      agentCodexModels: new Map(),
      agentCodexPermissions: new Map(),
      agentCodexActiveTurns: new Map(),
      agentCodexUsage: new Map(),
      verifyHarnessWorkspaceSession: async () => {},
      verifyAcpWorkspace: async () => ({ acp: { call: vi.fn(async () => ({ status: 'idle' })), transferCall: vi.fn(async () => ({ accepted: true })) }, nativeId: 'n1', workspacePath: '/repo' }),
      verifyCodexWorkspace: async () => ({ codex: { request: vi.fn() }, parsed: { threadId: 't1' }, isBlank: true }),
      withToolRemote: async (_h: string, signal: AbortSignal, fn: (remote: unknown, active: AbortSignal) => Promise<unknown>) =>
        fn({
          features: { remoteGateway: true, remoteCompaction: true, sessionFormat: 3, memberRelayUpload: false },
          client: { rpc: rpcMock, getStats: () => ({ mode: 'Relay' }), onEvent: () => () => {}, onClose: () => () => {} },
        }, signal),
    })

    // Async submit + replay dedupe + status check + OPERATION_ID_CONFLICT + cancelling -> running.
    const c1 = await rt.compactAgentSession(hTarget, 'op-c1', ac.signal)
    expect(c1).toEqual({ status: 'accepted', remoteOperationId: 'rop-42' })
    const c1Replay = await rt.compactAgentSession(hTarget, 'op-c1', ac.signal)
    expect(c1Replay).toEqual(c1)
    expect(rpcMock.mock.calls.filter(c => c[0] === 'harness.remote.compaction.submit')).toHaveLength(1)
    await expect(rt.compactAgentSession({ ...hTarget, sessionId: 'other' }, 'op-c1', ac.signal))
      .rejects.toThrow('OPERATION_ID_CONFLICT')
    await expect(rt.getAgentCompactionStatus(hTarget, 'rop-42', ac.signal))
      .resolves.toEqual({ status: 'succeeded', remoteOperationId: 'rop-42', message: 'Done' })
    rpcMock.mockResolvedValueOnce({ operationId: 'rop-42', state: 'cancelling' })
    await expect(rt.getAgentCompactionStatus(hTarget, 'rop-42', ac.signal))
      .resolves.toEqual({ status: 'running', remoteOperationId: 'rop-42' })

    // Legacy synchronous /compact fallback when remoteCompaction capability is absent.
    const legacyRt = Object.create(ClientModeRuntime.prototype) as ClientModeRuntime
    const legacyRpc = vi.fn(async (): Promise<unknown> => ({ ok: true, value: { result: { kind: 'success', text: 'Compacted' } } }))
    Object.assign(legacyRt, {
      agentCompactionOps: new Map(),
      verifyHarnessWorkspaceSession: async () => {},
      withToolRemote: async (_h: string, signal: AbortSignal, fn: (remote: unknown, active: AbortSignal) => Promise<unknown>) =>
        fn({
          features: { remoteGateway: true, remoteCompaction: false, sessionFormat: 3, memberRelayUpload: false },
          client: { rpc: legacyRpc, getStats: () => ({ mode: 'Relay' }), onEvent: () => () => {}, onClose: () => () => {} },
        }, signal),
    })
    await expect(legacyRt.compactAgentSession(hTarget, 'op-leg-1', ac.signal))
      .resolves.toEqual({ status: 'succeeded', message: 'Compacted' })
    expect(legacyRpc).toHaveBeenCalledWith(
      'harness.remote.call',
      expect.objectContaining({ endpoint: 'commands/execute' }),
      expect.any(AbortSignal),
    )

    // Error after dispatch freezes as unconfirmed and refuses replay.
    rpcMock.mockRejectedValueOnce(new Error('network drop'))
    const c2 = await rt.compactAgentSession(hTarget, 'op-c2', ac.signal)
    expect(c2).toEqual({ status: 'unconfirmed' })
    const c2Replay = await rt.compactAgentSession(hTarget, 'op-c2', ac.signal)
    expect(c2Replay).toEqual({ status: 'unconfirmed' })
    expect(rpcMock.mock.calls.filter(c => c[0] === 'harness.remote.compaction.submit')).toHaveLength(2)

    // File references cap at 30 and drop invalid entries.
    rpcMock.mockResolvedValueOnce({
      ok: true,
      value: [
        ...Array.from({ length: 40 }, (_, i) => ({ path: `src/f${i}.ts`, kind: i % 2 === 0 ? 'file' : 'directory' })),
        { path: 'bad\npath.ts', kind: 'file' },
      ],
    })
    const refs = await rt.listAgentFileReferences(hTarget, 'src/', ac.signal)
    expect(refs.items).toHaveLength(30)
    expect(refs.items.some(r => r.path.includes('\n'))).toBe(false)

    // Invalid magic bytes rejected before dispatch.
    await expect(rt.uploadAgentAttachment(hTarget, { mediaType: 'image/png', name: 'fake.png', data: 'aGVsbG8=' }, 'op-u-fake', ac.signal))
      .resolves.toEqual({ status: 'rejected', reason: 'INVALID_IMAGE' })

    // Harness upload accepted + unknown on transport error (no auto-reupload).
    const u1 = await rt.uploadAgentAttachment(hTarget, { mediaType: 'image/png', name: 'a.png', data: validPngBase64 }, 'op-u1', ac.signal)
    expect(u1).toMatchObject({ status: 'accepted', receiptId: 'hr-1' })
    rpcMock.mockRejectedValueOnce(new Error('timeout'))
    const u2 = await rt.uploadAgentAttachment(hTarget, { mediaType: 'image/png', name: 'b.png', data: validPngBase64 }, 'op-u2', ac.signal)
    expect(u2).toEqual({ status: 'unknown' })
    expect(await rt.uploadAgentAttachment(hTarget, { mediaType: 'image/png', name: 'b.png', data: validPngBase64 }, 'op-u2', ac.signal)).toEqual({ status: 'unknown' })

    // Non-image ACP backend (claude) is rejected by acpImageLimits gating.
    const claudeTarget = { hostId: 'h1', backend: 'claude', workspaceId: acpCwdWorkspaceId('/repo', 'claude'), sessionId: 'claude:n1' }
    await expect(rt.uploadAgentAttachment(claudeTarget, { mediaType: 'image/png', name: 'c.png', data: validPngBase64 }, 'op-claude-u1', ac.signal))
      .resolves.toEqual({ status: 'rejected', reason: 'UNSUPPORTED_BACKEND' })

    // Supported ACP backend (antigravity) staged receipt: target-scoped, discardable, and consumed once.
    const acpTarget = { hostId: 'h1', backend: 'antigravity', workspaceId: acpCwdWorkspaceId('/repo', 'antigravity'), sessionId: 'antigravity:n1' }
    const acpDiscardable = await rt.uploadAgentAttachment(acpTarget, { mediaType: 'image/png', name: 'disc.png', data: validPngBase64 }, 'op-acp-u0', ac.signal)
    expect(acpDiscardable.status).toBe('accepted')
    expect(rt.discardAgentStagedUpload(claudeTarget, acpDiscardable.receiptId!)).toBe(false)
    expect(rt.discardAgentStagedUpload(acpTarget, acpDiscardable.receiptId!)).toBe(true)
    expect(staged.has(acpDiscardable.receiptId!)).toBe(false)

    const acpUp = await rt.uploadAgentAttachment(acpTarget, { mediaType: 'image/png', name: 'acp.png', data: validPngBase64 }, 'op-acp-u1', ac.signal)
    expect(acpUp.status).toBe('accepted')
    expect(acpUp.receiptId).toMatch(/^staged:/)
    const acpSend = await rt.sendAgentMessageWithAttachments(acpTarget, 'see img', [{ receiptId: acpUp.receiptId! }], 'op-acp-s1', ac.signal)
    expect(acpSend.status).toBe('accepted')
    expect(staged.has(acpUp.receiptId!)).toBe(false)
    const acpReuse = await rt.sendAgentMessageWithAttachments(acpTarget, 'again', [{ receiptId: acpUp.receiptId! }], 'op-acp-s2', ac.signal)
    expect(acpReuse).toMatchObject({ status: 'rejected', reason: 'ATTACHMENT_EXPIRED' })

    // clearAgentCodexState wipes all F2 state.
    ;(rt as unknown as { clearAgentCodexState(): void }).clearAgentCodexState()
    expect(compactionOps.size).toBe(0)
    expect(uploadOps.size).toBe(0)
    expect(fileUploadOps.size).toBe(0)
    expect(attachSendOps.size).toBe(0)
    expect(staged.size).toBe(0)
  })

  it('freezes compaction on unconfirmed and revokes upload object URLs in AgentManager', async () => {
    vi.useFakeTimers()
    const revokeSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
    try {
      let compactCalls = 0
      let statusChecks = 0
      const control = vi.fn(async (route: string, payload: unknown) => {
        const args = (payload as { args: Record<string, unknown> }).args
        if (route === 'agents.history') return page(1)
        if (route === 'agents.controls') return {}
        if (route === 'agents.compact') {
          compactCalls += 1
          return { operationId: args.operationId, status: 'unconfirmed' }
        }
        if (route === 'agents.compactStatus') {
          statusChecks += 1
          return { status: 'succeeded', remoteOperationId: args.remoteOperationId }
        }
        if (route === 'agents.uploadAttachment') {
          if (args.name === 'bad.png') throw new Error('lost')
          return { status: 'accepted', receiptId: 'rc-1' }
        }
        if (route === 'agents.send') {
          return { operationId: args.operationId, sessionId: 's1', status: 'accepted' }
        }
        return {}
      })
      const hTarget = { hostId: 'h1', backend: 'harness', workspaceId: 'ws-1', sessionId: 's1' }
      const m = new AgentManager('scope', control as Control, vi.fn())
      const tab = m.open(hTarget, 'H')
      await vi.advanceTimersByTimeAsync(10)

      // Compaction unconfirmed freezes re-submit & blocks send.
      await m.compact(tab)
      expect(tab.compaction?.status).toBe('unconfirmed')
      expect(m.canSend(tab)).toBe(false)
      await m.compact(tab)
      expect(compactCalls).toBe(1)
      await m.checkCompaction(tab)
      expect(compactCalls).toBe(1)
      expect(statusChecks).toBe(0)
      m.dismissCompaction(tab)
      expect(tab.compaction).toBeUndefined()

      // Upload ready -> sent -> preview URL revoked.
      const okUp = await m.uploadImage(tab, { name: 'ok.png', mediaType: 'image/png', bytes: 8, data: validPngBase64, previewUrl: 'blob:ok' })
      expect(okUp.ok).toBe(true)
      expect(m.canSend(tab)).toBe(true)
      await m.dispatch(tab)
      expect(revokeSpy).toHaveBeenCalledWith('blob:ok')
      expect(tab.uploads).toBeUndefined()

      // Unknown upload freezes further uploads and canSend until manually removed.
      const badUp = await m.uploadImage(tab, { name: 'bad.png', mediaType: 'image/png', bytes: 8, data: validPngBase64, previewUrl: 'blob:bad' })
      expect(badUp).toEqual({ ok: false, reason: 'UPLOAD_UNCONFIRMED' })
      expect(m.canSend(tab)).toBe(false)
      const blocked = await m.uploadImage(tab, { name: 'next.png', mediaType: 'image/png', bytes: 8, data: validPngBase64, previewUrl: 'blob:next' })
      expect(blocked).toEqual({ ok: false, reason: 'UPLOAD_UNCONFIRMED' })
      expect(revokeSpy).toHaveBeenCalledWith('blob:next')

      m.removeUpload(tab, tab.uploads![0]!.id)
      expect(revokeSpy).toHaveBeenCalledWith('blob:bad')
      m.close()
    } finally {
      revokeSpy.mockRestore()
    }
  })

  it('polls async compaction with backoff and cancels timers on closeTab', async () => {
    vi.useFakeTimers()
    let pollIdx = 0
    const statuses = ['running', 'succeeded'] as const
    let pollCalls = 0
    const control = vi.fn(async (route: string, payload: unknown) => {
      const args = (payload as { args: Record<string, unknown> }).args
      if (route === 'agents.history') return page(1)
      if (route === 'agents.controls') return {}
      if (route === 'agents.compact') return { operationId: args.operationId, status: 'accepted', remoteOperationId: 'rop-poll' }
      if (route === 'agents.compactStatus') {
        pollCalls += 1
        return { status: statuses[Math.min(pollIdx++, statuses.length - 1)], remoteOperationId: 'rop-poll' }
      }
      return {}
    })
    const hTarget = { hostId: 'h1', backend: 'harness', workspaceId: 'ws-1', sessionId: 's1' }
    const m = new AgentManager('scope', control as Control, vi.fn())
    const tab = m.open(hTarget, 'H')
    await vi.advanceTimersByTimeAsync(10)

    await m.compact(tab)
    expect(tab.compaction?.status).toBe('accepted')
    await vi.advanceTimersByTimeAsync(2_050)
    expect(pollCalls).toBe(1)
    expect(tab.compaction?.status).toBe('running')
    await vi.advanceTimersByTimeAsync(2_500)
    // Backoff step 2 is 5s, so no second poll yet at 4.5s.
    expect(pollCalls).toBe(1)
    await vi.advanceTimersByTimeAsync(2_600)
    expect(pollCalls).toBe(2)
    expect(tab.compaction?.status).toBe('succeeded')

    // Closing tab cancels pending poll timer.
    pollIdx = 0
    pollCalls = 0
    m.dismissCompaction(tab)
    await m.compact(tab)
    m.closeTab(tab)
    await vi.advanceTimersByTimeAsync(30_000)
    expect(pollCalls).toBe(0)
    m.close()
  })
})

describe('Regression: Codex concurrent open & ACP model selection', () => {
  it('coalesces concurrent Codex catalog/history reads and stays under transfer limit when opening a session', async () => {
    const projectId = 'proj-conc'
    const wsId = codexProjectWorkspaceId(projectId)
    const sessionId = 'codex:thread-conc'
    const baseProjects = [
      { id: projectId, name: 'Concurrent', roots: [{ path: '/repo/c' }], position: 0, createdAt: 1000, updatedAt: 2000 },
    ]
    const baseThreads = [
      { id: 'thread-conc', name: 'Open me', cwd: '/repo/c', createdAt: 1000, updatedAt: 3000, status: { type: 'idle' } },
    ]

    let activeTransfers = 0
    let maxActiveTransfers = 0
    let catalogCalls = 0
    let historyCalls = 0
    const transfers = new Map<string, string[]>()
    const codexHistoryCaches = new Map()

    const handleCodexCall = async (p: { method?: string; params?: Record<string, unknown> }) => {
      if (p.method === 'project/list') {
        catalogCalls++
        await new Promise(r => setTimeout(r, 10))
        return { data: baseProjects }
      }
      if (p.method === 'thread/list') {
        await new Promise(r => setTimeout(r, 10))
        return { data: baseThreads }
      }
      if (p.method === 'model/list') {
        return {
          data: [{
            id: 'gpt-5',
            model: 'gpt-5',
            displayName: 'GPT-5',
            isDefault: true,
            supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'high' }],
            defaultReasoningEffort: 'low',
          }],
        }
      }
      if (p.method === 'dsh/sessionHistory') {
        historyCalls++
        await new Promise(r => setTimeout(r, 15))
        return {
          header: { version: 1, id: sessionId, createdAt: 1000 },
          cursor: 2,
          nextTurn: 1,
          hasMore: false,
          permissionPreset: 'workspace-write',
          records: [
            { type: 'event', event: { seq: 1, type: 'user/message', time: 1000, data: { message: { role: 'user', content: [{ type: 'text', text: 'hello' }] }, source: { kind: 'user' } } } },
            { type: 'event', event: { seq: 2, type: 'assistant/message', time: 1001, data: { message: { role: 'assistant', content: [{ type: 'text', text: 'world' }] } } } },
          ],
        }
      }
      throw new Error(`unexpected ${p.method}`)
    }

    const rpc = async (method: string, params: unknown): Promise<unknown> => {
      if (method === 'codex.app.transfer.open') {
        if (activeTransfers >= 2) {
          throw Object.assign(new Error('Too many Codex transfers are active.'), { code: 'RATE_LIMITED' })
        }
        activeTransfers++
        maxActiveTransfers = Math.max(maxActiveTransfers, activeTransfers)
        const { transferId } = params as { transferId: string }
        transfers.set(transferId, [])
        return {}
      }
      if (method === 'codex.app.transfer.chunk') {
        const { transferId, index, data } = params as { transferId: string; index: number; data: string }
        transfers.get(transferId)![index] = data
        return {}
      }
      if (method === 'codex.app.transfer.commit') {
        const { transferId } = params as { transferId: string }
        const raw = Buffer.concat((transfers.get(transferId) ?? []).map(c => Buffer.from(c, 'base64'))).toString('utf8')
        transfers.delete(transferId)
        try {
          return { kind: 'inline', response: await handleCodexCall(JSON.parse(raw) as { method?: string; params?: Record<string, unknown> }) }
        } finally {
          activeTransfers--
        }
      }
      if (method === 'codex.app.transfer.close') {
        const { transferId } = params as { transferId: string }
        if (transfers.delete(transferId)) activeTransfers--
        return {}
      }
      if (method === 'codex.app.stream.open') return {}
      if (method === 'codex.app.stream.close') return {}
      return handleCodexCall(params as { method?: string; params?: Record<string, unknown> })
    }

    const runtime = Object.create(ClientModeRuntime.prototype) as ClientModeRuntime
    Object.assign(runtime, {
      codexHistoryCaches,
      codexVirtual: undefined,
      agentInteractions: new Map(),
      agentInteractionOps: new Map(),
      agentCodexBlankThreads: new Map(),
      agentCodexModels: new Map(),
      agentCodexPermissions: new Map(),
      agentCodexActiveTurns: new Map(),
      agentCodexUsage: new Map(),
      agentWriteOps: new Map(),
      withToolRemote: async (_hostId: string, signal: AbortSignal, fn: (remote: unknown, active: AbortSignal) => Promise<unknown>) =>
        fn({
          client: {
            rpc: vi.fn(rpc),
            onEvent: () => () => {},
            onClose: () => () => {},
          },
          features: { codex: true },
        }, signal),
    })

    const target = { hostId: 'h1', backend: 'codex', workspaceId: wsId, sessionId }
    const ac = new AbortController()
    const streamAc = new AbortController()
    const frames: AgentStreamFrame[] = []
    const streamPromise = runtime.streamAgentSession(target, f => {
      frames.push(f)
      if (f.type === 'snapshot') streamAc.abort()
    }, streamAc.signal)

    const [history, controls, models, commands] = await Promise.all([
      runtime.readAgentCodexHistory('h1', wsId, sessionId, {}, ac.signal),
      runtime.getAgentSessionControls(target, ac.signal),
      runtime.getAgentSessionModels(target, ac.signal),
      runtime.listAgentCommands(target, ac.signal),
    ])
    await streamPromise

    expect(history.records.map(r => r.seq)).toEqual([1, 2])
    expect(frames.some(f => f.type === 'snapshot')).toBe(true)
    expect(controls.permissions?.current).toBe('workspace-write')
    expect(models.current.model).toBe('gpt-5')
    expect(commands.commands.length).toBeGreaterThan(0)
    expect(maxActiveTransfers).toBeLessThanOrEqual(1)
    expect(catalogCalls).toBe(1)
    expect(historyCalls).toBeLessThanOrEqual(2)
    expect(codexHistoryCaches.size).toBe(0)
    expect((runtime as unknown as { codexVirtual?: unknown }).codexVirtual).toBeUndefined()
  })

  it('falls back to history models on CURSOR_SESSION_OWNED and loads session on ACP_SESSION_NOT_LOADED', async () => {
    const backend = 'claude'
    const wsPath = '/repo/acp'
    const wsId = acpCwdWorkspaceId(wsPath, backend)
    const nativeId = 's-acp-1'
    const target = { hostId: 'h1', backend, workspaceId: wsId, sessionId: `claude:${nativeId}` }
    const modelCatalog = {
      current: { provider: backend, model: 'claude-sonnet', reasoningEffort: 'medium' },
      routable: true,
      groups: [{
        id: backend,
        name: 'Claude',
        models: [
          {
            id: 'claude-sonnet',
            name: 'Sonnet',
            reasoning: { efforts: [{ id: 'low', name: 'Low' }, { id: 'medium', name: 'Medium' }, { id: 'high', name: 'High' }], defaultEffort: 'medium' },
          },
          {
            id: 'claude-haiku',
            name: 'Haiku',
          },
        ],
      }],
    }

    const makeAcpRuntime = (callImpl: (method: string, params: Record<string, unknown>) => Promise<unknown>) => {
      const rt = Object.create(ClientModeRuntime.prototype) as ClientModeRuntime
      Object.assign(rt, {
        withToolRemote: async (_hostId: string, signal: AbortSignal, fn: (remote: unknown, active: AbortSignal) => Promise<unknown>) =>
          fn({
            features: { acpSessionTools: true, claude: true, acpModelLoadsSession: true },
            client: {
              rpc: vi.fn(async (rpcMethod: string, envelope: unknown) => {
                const env = envelope as { method?: string; params?: Record<string, unknown> }
                if (rpcMethod === 'agent.acp.call') return callImpl(env.method ?? '', env.params ?? {})
                if (rpcMethod === 'agent.acp.transfer.open') return { opened: true }
                if (rpcMethod === 'agent.acp.transfer.chunk') return { accepted: true }
                if (rpcMethod === 'agent.acp.transfer.close') return { closed: true }
                if (rpcMethod === 'agent.acp.transfer.commit') {
                  return { kind: 'inline', response: await callImpl('dsh/sessionHistory', {}) }
                }
                throw new Error(`unexpected ${rpcMethod}`)
              }),
              onEvent: () => () => {},
              onClose: () => () => {},
            },
          }, signal),
      })
      return rt
    }

    // 1. Falls back to dsh/sessionHistory models when dsh/sessionModels throws CURSOR_SESSION_OWNED.
    const ownedCalls: string[] = []
    const ownedRt = makeAcpRuntime(async (method) => {
      ownedCalls.push(method)
      if (method === 'dsh/workspaceList') return [{ path: wsPath, title: 'ACP' }]
      if (method === 'dsh/sessionStatus') return { status: 'idle' }
      if (method === 'dsh/sessionModels') throw Object.assign(new Error('Owned'), { code: 'CURSOR_SESSION_OWNED' })
      if (method === 'dsh/sessionHistory') return { events: [], models: modelCatalog }
      throw new Error(`unexpected ${method}`)
    })
    const fromHistory = await ownedRt.getAgentSessionModels(target, new AbortController().signal)
    expect(fromHistory.current).toEqual({ provider: backend, model: 'claude-sonnet', reasoningEffort: 'medium' })
    expect(ownedCalls).toContain('dsh/sessionHistory')
    expect(ownedCalls).not.toContain('session/load')

    // 2. Loads session and retries once when dsh/sessionModels / dsh/selectModel throw ACP_SESSION_NOT_LOADED.
    let loaded = false
    const reloadCalls: string[] = []
    const reloadRt = makeAcpRuntime(async (method, params) => {
      reloadCalls.push(method)
      if (method === 'dsh/workspaceList') return [{ path: wsPath, title: 'ACP' }]
      if (method === 'dsh/sessionStatus') return { status: 'idle' }
      if (method === 'session/load') { loaded = true; return { sessionId: nativeId } }
      if (method === 'dsh/sessionModels') {
        if (!loaded) throw Object.assign(new Error('Not loaded'), { code: 'ACP_SESSION_NOT_LOADED' })
        return modelCatalog
      }
      if (method === 'dsh/sessionHistory') return { events: [] }
      if (method === 'dsh/selectModel') {
        if (!loaded) throw Object.assign(new Error('Not loaded'), { code: 'ACP_WORKSPACE_UNAVAILABLE' })
        return { selected: { provider: backend, model: params.model, reasoningEffort: params.reasoningEffort } }
      }
      throw new Error(`unexpected ${method}`)
    })
    const reloadedModels = await reloadRt.getAgentSessionModels(target, new AbortController().signal)
    expect(reloadedModels.current.model).toBe('claude-sonnet')
    expect(reloadCalls.filter(c => c === 'session/load')).toHaveLength(1)

    loaded = false
    reloadCalls.length = 0
    const selected = await reloadRt.selectAgentSessionModel(
      target,
      { provider: backend, model: 'claude-sonnet', reasoningEffort: 'high' },
      new AbortController().signal,
    )
    expect(selected).toEqual({ provider: backend, model: 'claude-sonnet', reasoningEffort: 'high' })
    expect(reloadCalls.filter(c => c === 'session/load')).toHaveLength(1)

    // 3. AgentManager.loadModels clears stale modelError on success.
    const control = vi.fn(async (route: string) => {
      if (route === 'agents.history') return page(1)
      if (route === 'agents.models') return modelCatalog
      return {}
    })
    const m = new AgentManager('scope', control as Control, vi.fn())
    const tab = m.open(target, 'Claude')
    tab.modelError = 'stale error'
    await m.loadModels(tab)
    expect(tab.modelError).toBeUndefined()
    expect(tab.models?.current.reasoningEffort).toBe('medium')
    m.close()
  })

  it('logs safe masked metadata on handleControl ok/fail and maps ZodError to INVALID_INPUT without leaking secrets', async () => {
    const infoLogs: Array<{ msg: string; fields?: Record<string, unknown> }> = []
    const warnLogs: Array<{ msg: string; fields?: Record<string, unknown> }> = []
    const rt = Object.create(ClientModeRuntime.prototype) as ClientModeRuntime
    Object.assign(rt, {
      sessionLifetime: new AbortController(),
      agentLifetime: new AbortController(),
      agentScope: () => 'scope-1',
      logger: {
        info: (msg: string, fields?: Record<string, unknown>) => infoLogs.push({ msg, fields }),
        warn: (msg: string, fields?: Record<string, unknown>) => warnLogs.push({ msg, fields }),
      },
      readAgentCodexHistory: vi.fn(async () => ({ records: [], hasMore: false, nextCursor: null, status: 'idle' })),
    })

    const longHostId = '01a29245-1111-2222-3333-44445555f172'
    const longSessionId = 'codex:thread-1234567890abcdef'
    const okRes = await rt.handleControl('agents.history', {
      scope: 'scope-1',
      args: { hostId: longHostId, backend: 'codex', workspaceId: 'codex-workspace:project:secret-ws', sessionId: longSessionId },
    }, new AbortController().signal)
    expect(okRes.ok).toBe(true)
    expect(infoLogs).toHaveLength(1)
    expect(infoLogs[0]?.msg).toBe('agent control ok')
    expect(infoLogs[0]?.fields).toMatchObject({
      endpoint: 'agents.history',
      backend: 'codex',
      hostId: '01a29245…f172',
      sessionId: 'codex:th…cdef',
    })
    expect(typeof infoLogs[0]?.fields?.durationMs).toBe('number')
    expect(JSON.stringify(infoLogs[0])).not.toContain('secret-ws')

    const badRes = await rt.handleControl('agents.send', {
      scope: 'scope-1',
      args: {
        hostId: longHostId,
        backend: 'codex',
        workspaceId: 'codex-workspace:project:secret-ws',
        sessionId: longSessionId,
        message: 'super-secret-prompt-text',
      },
    }, new AbortController().signal)
    expect(badRes.ok).toBe(false)
    expect(warnLogs).toHaveLength(1)
    expect(warnLogs[0]?.msg).toBe('agent control failed')
    expect(warnLogs[0]?.fields).toMatchObject({
      endpoint: 'agents.send',
      backend: 'codex',
      hostId: '01a29245…f172',
      sessionId: 'codex:th…cdef',
      code: 'INVALID_INPUT',
      errorName: 'ZodError',
    })
    expect(JSON.stringify(warnLogs[0])).not.toContain('super-secret-prompt-text')
    expect(JSON.stringify(warnLogs[0])).not.toContain('secret-ws')
  })

  it('routes non-Codex agents.history to readAgentSessionHistory with desktop limits and preserves 48 KB LLM default', async () => {
    const readAgentSessionHistory = vi.fn(async () => ({
      hostId: 'h1',
      backend: 'harness',
      workspaceId: 'ws1',
      sessionId: 's1',
      status: 'idle',
      records: [],
      hasMore: false,
      nextCursor: null,
    }))
    const fakeClient = { readAgentSessionHistory } as unknown as Parameters<typeof agentControl>[0]
    const ac = new AbortController()
    const base = { hostId: 'h1', backend: 'harness', workspaceId: 'ws1', sessionId: 's1' }

    await agentControl(fakeClient, 'agents.history', { scope: 's1', args: base }, () => 's1', ac.signal)
    expect(readAgentSessionHistory).toHaveBeenLastCalledWith(
      base,
      { cursor: undefined, maxMessages: AGENT_HISTORY_DEFAULT_MESSAGES },
      ac.signal,
    )

    await agentControl(fakeClient, 'agents.history', {
      scope: 's1',
      args: { ...base, backend: 'claude', maxMessages: AGENT_HISTORY_MAX_MESSAGES },
    }, () => 's1', ac.signal)
    expect(readAgentSessionHistory).toHaveBeenLastCalledWith(
      { ...base, backend: 'claude' },
      { cursor: undefined, maxMessages: AGENT_HISTORY_MAX_MESSAGES },
      ac.signal,
    )

    await expect(agentControl(fakeClient, 'agents.history', {
      scope: 's1',
      args: { ...base, maxMessages: AGENT_HISTORY_MAX_MESSAGES + 1 },
    }, () => 's1', ac.signal)).rejects.toThrow()
    await expect(agentControl(fakeClient, 'agents.history', {
      scope: 's1',
      args: { ...base, extra: true },
    }, () => 's1', ac.signal)).rejects.toThrow()

    // 10 records of ~10 KB each (~100 KB total): default boundedHistory caps at 48 KB,
    // desktop budget (MAX_STREAM_SNAPSHOT_BUDGET = 256 KB) keeps all 10.
    const bigRecords = Array.from({ length: 10 }, (_, idx) => ({
      type: 'event',
      event: { seq: idx + 1, type: 'assistant/message', data: { text: 'x'.repeat(10_000) } },
    }))
    const llmPage = boundedHistory(bigRecords, false, 10)
    const llmChars = llmPage.records.reduce((sum, r) => sum + r.json.length, 0)
    expect(llmChars).toBeLessThanOrEqual(48_000)
    expect(llmPage.records.length).toBeLessThan(bigRecords.length)

    const desktopPage = boundedHistory(bigRecords, false, 10, MAX_STREAM_SNAPSHOT_BUDGET)
    expect(desktopPage.records.length).toBe(bigRecords.length)
    expect(desktopPage.hasMore).toBe(false)

    const snapshot = buildBoundedSnapshot(bigRecords, false, 10)
    expect(snapshot.records.length).toBe(bigRecords.length)
    expect(snapshot.nextCursor).toBeNull()
  })
})

describe('Unified message queue (zero-config queue + Harness/Codex steer)', () => {
  it('normalizes Harness inbox next-turn items, filters bot relays, and validates queue stream frames', () => {
    const items = normalizeInboxQueue({
      'next-turn': [
        { id: 'q1', source: { kind: 'user', rpcId: 'r1' }, content: [{ type: 'text', text: 'First' }, { type: 'image' }] },
        { id: 'q-bot', source: { kind: 'bot', rpcId: 'r-bot' }, content: [{ type: 'text', text: 'ignore me' }] },
        { id: 'q2', source: { kind: 'schedule' }, content: [{ type: 'text', text: 'Scheduled' }, { type: 'file' }, { type: 'file' }] },
        { id: 'q3', source: { kind: 'user-question-reply' }, content: [{ type: 'text', text: 'Yes' }] },
        { source: { kind: 'user' }, content: [{ type: 'text', text: 'missing id' }] },
      ],
    })
    expect(items).toEqual([
      { id: 'q1', rpcId: 'r1', text: 'First', attachmentCount: 1 },
      { id: 'q2', text: 'Scheduled', attachmentCount: 2 },
      { id: 'q3', text: 'Yes' },
    ])

    expect(parseAgentStreamFrame(JSON.stringify({ type: 'queue', items }))).toEqual({ type: 'queue', items })
    expect(parseAgentStreamFrame(JSON.stringify({ type: 'queue', items: [{ id: '', text: 'bad' }] }))).toBeUndefined()
    expect(parseAgentStreamFrame(JSON.stringify({ type: 'queue', items: [{ id: 'x', text: 'bad', attachmentCount: -1 }] }))).toBeUndefined()
  })

  it('validates agents.queueAction (Harness only) and agents.steer (Codex only) strictly in agentControl', async () => {
    const updateAgentQueue = vi.fn(async () => ({ status: 'accepted' as const }))
    const steerAgentCodexMessage = vi.fn(async (_t, _msg, scopedOpId: string) => ({
      operationId: scopedOpId,
      sessionId: 'codex:thread-1',
      status: 'accepted' as const,
    }))
    const client = {
      updateAgentQueue,
      steerAgentCodexMessage,
    } as unknown as Parameters<typeof agentControl>[0]
    const ac = new AbortController()
    const harness = { hostId: 'h1', backend: 'harness', workspaceId: 'ws1', sessionId: 's1' }
    const codex = { hostId: 'h1', backend: 'codex', workspaceId: 'codex-workspace:proj:a', sessionId: 'codex:thread-1' }
    const opId = 'op_1234567890abcdef'

    await expect(agentControl(client, 'agents.queueAction', {
      scope: 's1',
      args: { ...harness, itemId: 'q1', action: 'steer' },
    }, () => 's1', ac.signal)).resolves.toEqual({ status: 'accepted' })
    expect(updateAgentQueue).toHaveBeenCalledWith(harness, 'q1', 'steer', ac.signal)

    // Non-harness or invalid action rejected.
    await expect(agentControl(client, 'agents.queueAction', {
      scope: 's1',
      args: { ...harness, backend: 'claude', itemId: 'q1', action: 'remove' },
    }, () => 's1', ac.signal)).rejects.toThrow()
    await expect(agentControl(client, 'agents.queueAction', {
      scope: 's1',
      args: { ...harness, itemId: 'q1', action: 'edit' },
    }, () => 's1', ac.signal)).rejects.toThrow()

    // Codex steer accepted and returns caller operationId.
    await expect(agentControl(client, 'agents.steer', {
      scope: 's1',
      args: { ...codex, operationId: opId, message: 'steer now' },
    }, () => 's1', ac.signal)).resolves.toMatchObject({ operationId: opId, status: 'accepted' })
    expect(steerAgentCodexMessage).toHaveBeenCalledTimes(1)

    // ACP & Harness rejected by agents.steer.
    await expect(agentControl(client, 'agents.steer', {
      scope: 's1',
      args: { ...harness, operationId: opId, message: 'nope' },
    }, () => 's1', ac.signal)).rejects.toThrow()
    await expect(agentControl(client, 'agents.steer', {
      scope: 's1',
      args: { ...harness, backend: 'claude', operationId: opId, message: 'nope' },
    }, () => 's1', ac.signal)).rejects.toThrow()
  })

  it('enqueues on running ACP/Codex, drains FIFO on idle, pauses on failed/interrupt, and rejects ACP steer', async () => {
    const calls: Array<{ route: string; args: Record<string, unknown> }> = []
    let emitStream!: (frame: AgentStreamFrame) => void
    const openStream: AgentStreamOpener = (_payload, onFrame, signal) => {
      emitStream = onFrame
      return new Promise<void>(resolve => { signal.addEventListener('abort', () => resolve(), { once: true }) })
    }
    const control = vi.fn(async (route: string, payload: { args: Record<string, unknown> }) => {
      calls.push({ route, args: payload.args })
      if (route === 'agents.history') return { status: 'running', records: [], nextCursor: null }
      if (route === 'agents.send') return { operationId: payload.args.operationId, status: 'accepted' }
      if (route === 'agents.interrupt') return { operationId: payload.args.operationId, status: 'accepted' }
      if (route === 'agents.discardUpload') return { discarded: true }
      if (route === 'agents.wait') return { sessions: [{ ...payload.args, status: 'running' }] }
      throw new Error(`unexpected ${route}`)
    })
    const m = new AgentManager('scope.1', control as Control, vi.fn(), undefined, openStream)
    const acpTarget: SessionTarget = { hostId: 'h1', backend: 'claude', workspaceId: 'ws1', sessionId: 'acp-1' }
    const tab = m.open(acpTarget, 'Claude')
    m.setVisible(true)
    await vi.waitFor(() => expect(tab.history?.status).toBe('running'))

    // Running ACP can send (queues locally instead of blocking).
    tab.draft = 'first follow-up'
    tab.uploads = [{ id: 'u1', operationId: 'op-u1', name: 'a.png', mediaType: 'image/png', bytes: 12, status: 'ready', receiptId: 'staged:1' }]
    expect(m.canSend(tab)).toBe(true)
    await m.dispatch(tab)
    expect(tab.draft).toBe('')
    expect(tab.uploads).toBeUndefined()
    expect(tab.localQueue).toHaveLength(1)
    expect(tab.localQueue?.[0]?.uploads?.[0]?.receiptId).toBe('staged:1')
    expect(calls.some(c => c.route === 'agents.send')).toBe(false)
    expect(calls.some(c => c.route === 'agents.discardUpload')).toBe(false)

    // Second item queued and edited in place preserving order.
    tab.draft = 'second follow-up'
    await m.dispatch(tab)
    expect(tab.localQueue).toHaveLength(2)
    await expect(m.editQueueItem(tab, tab.localQueue![0]!.id, 'first edited')).resolves.toBe(true)
    expect(tab.localQueue!.map(i => i.text)).toEqual(['first edited', 'second follow-up'])

    // ACP steer is strictly a no-op returning false.
    await expect(m.steerQueueItem(tab, tab.localQueue![0]!.id)).resolves.toBe(false)
    expect(calls.some(c => c.route === 'agents.steer' || c.route === 'agents.queueAction')).toBe(false)

    // Stream status -> idle auto-drains head item with its staged attachment.
    emitStream({ type: 'status', status: 'idle' })
    await vi.waitFor(() => expect(tab.localQueue?.map(i => i.text)).toEqual(['second follow-up']))
    expect(calls.filter(c => c.route === 'agents.send')).toHaveLength(1)
    expect(calls.find(c => c.route === 'agents.send')?.args).toMatchObject({
      message: 'first edited',
      attachments: [{ receiptId: 'staged:1' }],
    })

    // Turning failed pauses the queue and blocks auto-drain until resumeQueue.
    emitStream({ type: 'status', status: 'failed' })
    expect(tab.queuePaused).toBe(true)
    emitStream({ type: 'status', status: 'idle' })
    await Promise.resolve()
    expect(calls.filter(c => c.route === 'agents.send')).toHaveLength(1)

    // Pop last item back to draft via ArrowUp helper.
    await expect(m.popLastQueueToDraft(tab)).resolves.toBe(true)
    expect(tab.draft).toBe('second follow-up')
    expect(tab.localQueue).toBeUndefined()
    expect(tab.queuePaused).toBe(false)

    // Enqueue -> manual interrupt pauses queue; removing discards staged upload.
    tab.draft = 'after stop'
    tab.uploads = [{ id: 'u2', operationId: 'op-u2', name: 'b.png', mediaType: 'image/png', bytes: 20, status: 'ready', receiptId: 'staged:2' }]
    emitStream({ type: 'status', status: 'running' })
    await m.dispatch(tab)
    expect(tab.localQueue).toHaveLength(1)
    await m.dispatch(tab, true)
    expect(tab.queuePaused).toBe(true)
    await expect(m.removeQueueItem(tab, tab.localQueue![0]!.id)).resolves.toBe(true)
    expect(tab.localQueue).toBeUndefined()
    expect(calls.some(c => c.route === 'agents.discardUpload' && c.args.receiptId === 'staged:2')).toBe(true)
    m.close()
  })

  it('steers Codex local queue via agents.steer and edits/steers Harness server queue via agents.queueAction', async () => {
    const calls: Array<{ route: string; args: Record<string, unknown> }> = []
    let emitStream!: (frame: AgentStreamFrame) => void
    const openStream: AgentStreamOpener = (_payload, onFrame, signal) => {
      emitStream = onFrame
      return new Promise<void>(resolve => { signal.addEventListener('abort', () => resolve(), { once: true }) })
    }
    const control = vi.fn(async (route: string, payload: { args: Record<string, unknown> }) => {
      calls.push({ route, args: payload.args })
      if (route === 'agents.history') return { status: 'running', records: [], nextCursor: null }
      if (route === 'agents.steer') return { operationId: payload.args.operationId, status: 'accepted' }
      if (route === 'agents.queueAction') return { status: 'accepted' }
      if (route === 'agents.send') return { operationId: payload.args.operationId, status: 'accepted' }
      if (route === 'agents.wait') return { sessions: [{ ...payload.args, status: 'running' }] }
      throw new Error(`unexpected ${route}`)
    })
    const m = new AgentManager('scope.1', control as Control, vi.fn(), undefined, openStream)

    // Codex steer.
    const codexTarget: SessionTarget = { hostId: 'h1', backend: 'codex', workspaceId: 'codex-workspace:p:a', sessionId: 'codex:t1' }
    const codexTab = m.open(codexTarget, 'Codex')
    m.setVisible(true)
    await vi.waitFor(() => expect(codexTab.history?.status).toBe('running'))
    codexTab.draft = 'urgent steer'
    await m.dispatch(codexTab)
    expect(codexTab.localQueue).toHaveLength(1)
    await expect(m.steerQueueItem(codexTab, codexTab.localQueue![0]!.id)).resolves.toBe(true)
    expect(codexTab.localQueue).toBeUndefined()
    expect(calls.some(c => c.route === 'agents.steer' && c.args.message === 'urgent steer')).toBe(true)

    // Harness serverQueue steer + edit (remove + re-queue).
    const harnessTarget: SessionTarget = { hostId: 'h1', backend: 'harness', workspaceId: 'ws1', sessionId: 'hs1' }
    const harnessTab = m.open(harnessTarget, 'Harness')
    await vi.waitFor(() => expect(harnessTab.history?.status).toBe('running'))
    emitStream({
      type: 'queue',
      items: [
        { id: 'hq1', rpcId: 'r1', text: 'first' },
        { id: 'hq2', rpcId: 'r2', text: 'second' },
      ],
    })
    expect(harnessTab.serverQueue).toHaveLength(2)

    await expect(m.steerQueueItem(harnessTab, 'hq1')).resolves.toBe(true)
    expect(calls.some(c => c.route === 'agents.queueAction' && c.args.itemId === 'hq1' && c.args.action === 'steer')).toBe(true)
    expect(harnessTab.serverQueue?.map(i => i.id)).toEqual(['hq2'])

    await expect(m.editQueueItem(harnessTab, 'hq2', 'second edited')).resolves.toBe(true)
    expect(calls.some(c => c.route === 'agents.queueAction' && c.args.itemId === 'hq2' && c.args.action === 'remove')).toBe(true)
    expect(calls.some(c => c.route === 'agents.send' && c.args.message === 'second edited')).toBe(true)
    m.close()
  })

  it('handles ClientModeRuntime.updateAgentQueue and steerAgentCodexMessage fallback on ended turn', async () => {
    const rt = Object.create(ClientModeRuntime.prototype) as ClientModeRuntime
    Object.assign(rt, {
      withToolRemote: async (_hostId: string, signal: AbortSignal, fn: (remote: unknown, active: AbortSignal) => Promise<unknown>) =>
        fn({ features: { remoteGateway: true }, client: {} }, signal),
      verifyHarnessWorkspaceSession: vi.fn(async () => undefined),
    })
    await expect(rt.updateAgentQueue({ hostId: 'h1', backend: 'claude', workspaceId: 'ws', sessionId: 's' }, 'q1', 'steer', new AbortController().signal))
      .rejects.toThrow(/Harness/)

    // Verify Codex steer uses turn/steer when activeTurnId exists and falls back to turn/start when turn ended.
    const codexKey = JSON.stringify(['h1', 'codex', 'ws1', 'codex:t1'])
    const codexCalls: Array<{ method: string; params: Record<string, unknown> }> = []
    let failSteerOnce = true
    const codex = {
      request: vi.fn(async (method: string, params: Record<string, unknown>) => {
        codexCalls.push({ method, params })
        if (method === 'turn/steer' && failSteerOnce) {
          failSteerOnce = false
          throw new Error('expectedTurnId mismatch: turn already completed')
        }
        if (method === 'thread/resume') return { permissionPreset: 'workspace-write' }
        if (method === 'turn/start') return { turn: { id: 'turn-2' } }
        return {}
      }),
    }
    Object.assign(rt, {
      agentWriteOps: new Map(),
      agentCodexActiveTurns: new Map([[codexKey, 'turn-1']]),
      agentCodexModels: new Map([[codexKey, { provider: 'codex', model: 'gpt-5' }]]),
      agentCodexPermissions: new Map(),
      agentCodexBlankThreads: new Set(),
      agentStagedUploads: new Map(),
      verifyCodexWorkspace: vi.fn(async () => ({
        codex,
        parsed: { threadId: 't1' },
        isBlank: false,
        catalogSession: { status: 'running' },
      })),
      withToolRemote: async (_hostId: string, signal: AbortSignal, fn: (remote: unknown, active: AbortSignal) => Promise<unknown>) =>
        fn({ features: {}, client: {} }, signal),
    })
    const res = await rt.steerAgentCodexMessage(
      { hostId: 'h1', backend: 'codex', workspaceId: 'ws1', sessionId: 'codex:t1' },
      'follow up',
      'scoped_op_12345678',
      new AbortController().signal,
    )
    expect(res.status).toBe('accepted')
    expect(codexCalls.map(c => c.method)).toEqual(['turn/steer', 'thread/resume', 'turn/start'])

    // Verify running Codex with no readable activeTurnId rejects with CODEX_SESSION_BUSY instead of starting a turn.
    const busyRt = Object.create(ClientModeRuntime.prototype) as ClientModeRuntime
    const busyCodex = { request: vi.fn() }
    Object.assign(busyRt, {
      agentWriteOps: new Map(),
      agentCodexActiveTurns: new Map(),
      agentCodexModels: new Map([[codexKey, { provider: 'codex', model: 'gpt-5' }]]),
      agentCodexPermissions: new Map(),
      agentCodexBlankThreads: new Set(),
      agentStagedUploads: new Map(),
      readCodexPage: vi.fn(async () => { throw new Error('boom') }),
      verifyCodexWorkspace: vi.fn(async () => ({
        codex: busyCodex,
        parsed: { threadId: 't1' },
        isBlank: false,
        catalogSession: { status: 'running' },
      })),
      withToolRemote: async (_hostId: string, signal: AbortSignal, fn: (remote: unknown, active: AbortSignal) => Promise<unknown>) =>
        fn({ features: {}, client: {} }, signal),
    })
    const busyRes = await busyRt.steerAgentCodexMessage(
      { hostId: 'h1', backend: 'codex', workspaceId: 'ws1', sessionId: 'codex:t1' },
      'follow up',
      'scoped_op_busy_12345',
      new AbortController().signal,
    )
    expect(busyRes).toMatchObject({ status: 'rejected', reason: 'CODEX_SESSION_BUSY' })
    expect(busyCodex.request).not.toHaveBeenCalled()
  })

  it('prevents message loss/duplication on Harness edit/pop, clears unconfirmed queue items on reconcile/reset, and marks truncated queue text', async () => {
    const tooLong = normalizeInboxQueue({
      'next-turn': [{ id: 'long1', source: { kind: 'user' }, content: [{ type: 'text', text: 'a'.repeat(70_000) }] }],
    })
    expect(tooLong[0]?.truncated).toBe(true)
    expect(tooLong[0]?.text.length).toBe(64 * 1024)

    const calls: Array<{ route: string; args: Record<string, unknown> }> = []
    let queueActionMode: 'accepted' | 'not_found' = 'not_found'
    let sendMode: 'accepted' | 'rejected' | 'unknown' = 'rejected'
    let receiptStatus: 'accepted' | 'rejected' = 'accepted'
    const control = vi.fn(async (route: string, payload: { args: Record<string, unknown> }) => {
      calls.push({ route, args: payload.args })
      if (route === 'agents.history') return { status: 'idle', records: [], nextCursor: null }
      if (route === 'agents.queueAction') return { status: queueActionMode }
      if (route === 'agents.send') {
        if (sendMode === 'unknown') return { operationId: payload.args.operationId, status: 'unknown' }
        if (sendMode === 'rejected') return { operationId: payload.args.operationId, status: 'rejected', reason: 'BUSY' }
        return { operationId: payload.args.operationId, status: 'accepted' }
      }
      if (route === 'agents.receipt') return { operationId: payload.args.operationId, status: receiptStatus }
      throw new Error(`unexpected ${route}`)
    })
    const m = new AgentManager('scope.1', control as Control, vi.fn())

    // Harness: not_found on edit/pop does NOT duplicate or populate draft; send rejection restores draft.
    const hTab = m.open({ hostId: 'h1', backend: 'harness', workspaceId: 'ws1', sessionId: 'hs1' }, 'H')
    await vi.waitFor(() => expect(hTab.history?.status).toBe('idle'))
    hTab.serverQueue = [{ id: 'q1', text: 'orig' }]
    await expect(m.editQueueItem(hTab, 'q1', 'edited')).resolves.toBe(false)
    expect(calls.some(c => c.route === 'agents.send')).toBe(false)

    hTab.serverQueue = [{ id: 'q2', text: 'orig2' }]
    await expect(m.popLastQueueToDraft(hTab)).resolves.toBe(false)
    expect(hTab.draft).toBe('')

    queueActionMode = 'accepted'
    sendMode = 'rejected'
    hTab.serverQueue = [{ id: 'q3', text: 'orig3' }]
    await expect(m.editQueueItem(hTab, 'q3', 'saved edited')).resolves.toBe(false)
    expect(hTab.draft).toBe('saved edited')

    // ACP: unknown queued send pauses queue; clearQueue keeps unconfirmed; reconcile resolves and preserves draft.
    const aTab = m.open({ hostId: 'h1', backend: 'claude', workspaceId: 'ws1', sessionId: 'acp1' }, 'A')
    await vi.waitFor(() => expect(aTab.history?.status).toBe('idle'))
    sendMode = 'unknown'
    aTab.history = { status: 'running', records: [], nextCursor: null }
    aTab.draft = 'q-first'
    await m.dispatch(aTab)
    aTab.draft = 'q-second'
    await m.dispatch(aTab)
    aTab.draft = 'active draft'
    aTab.history = { status: 'idle', records: [], nextCursor: null }
    await m.read(aTab)
    await vi.waitFor(() => expect(aTab.localQueue?.[0]?.unconfirmed).toBe(true))
    expect(aTab.queuePaused).toBe(true)

    m.clearQueue(aTab)
    expect(aTab.localQueue).toHaveLength(1)
    expect(aTab.localQueue?.[0]?.text).toBe('q-first')

    receiptStatus = 'accepted'
    await m.reconcile(aTab)
    expect(aTab.localQueue).toBeUndefined()
    expect(aTab.queuePaused).toBe(false)
    expect(aTab.draft).toBe('active draft')

    // resetReceipt clears unconfirmed flag on queued item without wiping draft.
    aTab.localQueue = [{ id: 'lq-u', operationId: 'op-u', text: 'retryable', unconfirmed: true }]
    aTab.receipt = { operationId: 'op-u', status: 'unknown' }
    aTab.draft = 'keep me'
    m.resetReceipt(aTab)
    expect(aTab.localQueue[0]?.unconfirmed).toBe(false)
    expect(aTab.draft).toBe('keep me')
    m.close()
  })
})

describe('Phase 3 agent workbench modules', () => {
  it('M1: validates timed-question holdTimeout route, stream fields, and confirms hold only on held:true', async () => {
    const holdAgentQuestionTimeout = vi.fn(async () => ({ held: true }))
    const client = { holdAgentQuestionTimeout } as unknown as Parameters<typeof agentControl>[0]
    const ac = new AbortController()
    const hTarget = { hostId: 'h1', backend: 'harness', workspaceId: 'ws1', sessionId: 's1' }

    await expect(agentControl(client, 'agents.holdQuestionTimeout', { scope: 's', args: { ...hTarget, requestId: 'ev-1' } }, () => 's', ac.signal))
      .resolves.toEqual({ held: true })
    await expect(agentControl(client, 'agents.holdQuestionTimeout', { scope: 's', args: { ...hTarget, backend: 'claude', requestId: 'ev-1' } }, () => 's', ac.signal))
      .rejects.toThrow()
    await expect(agentControl(client, 'agents.holdQuestionTimeout', { scope: 's', args: { ...hTarget, requestId: 'bad\nid' } }, () => 's', ac.signal))
      .rejects.toThrow()
    await expect(agentControl(client, 'agents.holdQuestionTimeout', { scope: 's', args: { ...hTarget, requestId: 'ev-1' } }, () => 'other', ac.signal))
      .rejects.toThrow('Authority changed')

    // stream.ts validation for deadline & canHoldTimeout
    const valid = parseAgentStreamFrame(JSON.stringify({
      type: 'interactions',
      items: [{ id: 'q1', kind: 'question', requestHandle: 'q1', state: 'open', deadline: 1_800_000_000_000, canHoldTimeout: true }],
    }))
    expect(valid?.type).toBe('interactions')
    const invalidDeadline = parseAgentStreamFrame(JSON.stringify({
      type: 'interactions',
      items: [{ id: 'q1', kind: 'question', requestHandle: 'q1', state: 'open', deadline: -5 }],
    }))
    expect(invalidDeadline).toBeUndefined()

    // AgentManager.holdQuestionTimeout leaves deadline intact on held:false and clears on held:true
    let holdResp = false
    const control: Control = async endpoint => {
      if (endpoint === 'agents.history') return { status: 'needs_user_input', records: [], nextCursor: null } as never
      if (endpoint === 'agents.holdQuestionTimeout') return { held: holdResp } as never
      return {} as never
    }
    const m = new AgentManager('s', control, vi.fn())
    const tab = m.open(hTarget, 'Q')
    tab.interactions = [{ id: 'q1', kind: 'question', requestHandle: 'q1', state: 'open', deadline: Date.now() + 30_000, canHoldTimeout: true }]
    expect(await m.holdQuestionTimeout(tab, 'q1')).toBe(false)
    expect(tab.interactions[0]?.deadline).toBeDefined()
    expect(tab.interactions[0]?.canHoldTimeout).toBe(true)

    holdResp = true
    expect(await m.holdQuestionTimeout(tab, 'q1')).toBe(true)
    expect(tab.interactions[0]?.deadline).toBeUndefined()
    expect(tab.interactions[0]?.canHoldTimeout).toBeUndefined()
    m.close()
  })

  it('M2: parses retry frames strictly and clears modelRetry on snapshot and non-running status', async () => {
    expect(parseAgentStreamFrame(JSON.stringify({ type: 'retry', retry: { attempt: 2, maxAttempts: 5 } })))
      .toEqual({ type: 'retry', retry: { attempt: 2, maxAttempts: 5 } })
    expect(parseAgentStreamFrame(JSON.stringify({ type: 'retry', retry: { attempt: 1 } })))
      .toEqual({ type: 'retry', retry: { attempt: 1 } })
    expect(parseAgentStreamFrame(JSON.stringify({ type: 'retry', retry: null })))
      .toEqual({ type: 'retry', retry: null })
    expect(parseAgentStreamFrame(JSON.stringify({ type: 'retry', retry: { attempt: 0 } }))).toBeUndefined()
    expect(parseAgentStreamFrame(JSON.stringify({ type: 'retry', retry: { attempt: 4, maxAttempts: 2 } }))).toBeUndefined()

    let emitFrame!: (frame: AgentStreamFrame) => void
    const opener: AgentStreamOpener = async (_payload, onFrame, signal) => {
      emitFrame = onFrame
      await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
    }
    const control: Control = async endpoint => {
      if (endpoint === 'agents.history') return { status: 'running', records: [], nextCursor: null } as never
      return {} as never
    }
    const m = new AgentManager('s', control, vi.fn(), undefined, opener)
    m.setVisible(true)
    const tab = m.open(target('h1', 's-retry'), 'Retry')
    await vi.waitFor(() => expect(emitFrame).toBeDefined())
    emitFrame({ type: 'retry', retry: { attempt: 2, maxAttempts: 5 } })
    expect(tab.modelRetry).toEqual({ attempt: 2, maxAttempts: 5 })
    emitFrame({ type: 'status', status: 'idle' })
    expect(tab.modelRetry).toBeUndefined()
    emitFrame({ type: 'retry', retry: { attempt: 1 } })
    expect(tab.modelRetry).toEqual({ attempt: 1 })
    emitFrame({ type: 'snapshot', status: 'running', records: [], nextCursor: null })
    expect(tab.modelRetry).toBeUndefined()
    m.close()
  })

  it('M3: validates agents.uploadFile names, freezes unknown uploads, and formats workspace file refs on send', async () => {
    const uploadAgentWorkspaceFile = vi.fn(async () => ({ status: 'accepted' as const, name: 'a.txt', path: './a.txt', bytes: 3 }))
    const client = { uploadAgentWorkspaceFile } as unknown as Parameters<typeof agentControl>[0]
    const ac = new AbortController()
    const hTarget = { hostId: 'h1', backend: 'harness', workspaceId: 'ws1', sessionId: 's1' }
    const goodData = Buffer.from('abc').toString('base64')

    await expect(agentControl(client, 'agents.uploadFile', {
      scope: 's',
      args: { ...hTarget, operationId: 'op-upload-file-001', name: 'report.txt', data: goodData },
    }, () => 's', ac.signal)).resolves.toMatchObject({ status: 'accepted', path: './report.txt'.replace('report.txt', 'a.txt') })

    for (const badName of ['.git', '.dsh-upload-tmp', '../escape.txt', 'a/b.txt', 'CON.txt', 'bad.', 'bad ', 'a:b.txt']) {
      await expect(agentControl(client, 'agents.uploadFile', {
        scope: 's',
        args: { ...hTarget, operationId: 'op-upload-file-002', name: badName, data: goodData },
      }, () => 's', ac.signal)).rejects.toThrow()
    }

    // Format helper
    expect(formatWorkspaceFileRefs([{ path: './a.txt' }, { path: './b.log' }], 'Analyze these'))
      .toBe('Attached workspace files:\n- ./a.txt\n- ./b.log\n\nAnalyze these')
    expect(formatWorkspaceFileRefs([{ path: './only.json' }], '   '))
      .toBe('Attached workspace files:\n- ./only.json')

    // Client-runtime idempotency + conflict + unknown freeze
    const rt = Object.create(ClientModeRuntime.prototype) as ClientModeRuntime
    const rpc = vi.fn(async (method: string, params: Record<string, unknown>) => {
      if (method === 'workspace.upload.open') return { uploadId: params.uploadId, chunkBytes: 64 * 1024 }
      if (method === 'workspace.upload.chunk') return { uploadId: params.uploadId, receivedBytes: 3 }
      if (method === 'workspace.upload.commit') throw new Error('network dropped during commit')
      if (method === 'workspace.upload.abort') return { aborted: true }
      throw new Error(`unexpected ${method}`)
    })
    Object.assign(rt, {
      agentFileUploadOps: new Map(),
      withToolRemote: async (_h: string, s: AbortSignal, fn: (remote: unknown, sig: AbortSignal) => unknown) => fn({
        features: { remoteGateway: true, memberRelayUpload: false },
        client: { rpc, getStats: () => ({ mode: 'Relay' }) },
      }, s),
      verifyHarnessWorkspaceSession: vi.fn(async () => undefined),
    })
    const first = await rt.uploadAgentWorkspaceFile(hTarget, { name: 'a.txt', data: goodData }, 'scoped-1', ac.signal)
    expect(first).toEqual({ status: 'unknown' })
    const second = await rt.uploadAgentWorkspaceFile(hTarget, { name: 'a.txt', data: goodData }, 'scoped-1', ac.signal)
    expect(second).toEqual({ status: 'unknown' })
    expect(rpc.mock.calls.filter(c => c[0] === 'workspace.upload.commit')).toHaveLength(1)
    await expect(rt.uploadAgentWorkspaceFile(hTarget, { name: 'b.txt', data: goodData }, 'scoped-1', ac.signal))
      .rejects.toThrow('OPERATION_ID_CONFLICT')

    // AgentManager file-only send prepends remote path without using attachment receipts
    let sentPayload: Record<string, unknown> | undefined
    const control: Control = async (endpoint, payload) => {
      if (endpoint === 'agents.history') return { status: 'idle', records: [], nextCursor: null } as never
      if (endpoint === 'agents.uploadFile') return { status: 'accepted', name: 'log.txt', path: './log.txt', bytes: 3 } as never
      if (endpoint === 'agents.send') {
        sentPayload = (payload as { args: Record<string, unknown> }).args
        return { operationId: sentPayload.operationId, status: 'accepted', sessionId: 's1' } as never
      }
      return {} as never
    }
    const m = new AgentManager('s', control, vi.fn())
    const tab = m.open(hTarget, 'Files')
    await vi.waitFor(() => expect(tab.history?.status).toBe('idle'))
    expect(await m.uploadFile(tab, { name: '.git', bytes: 3, data: goodData })).toEqual({ ok: false, reason: 'INVALID_FILE_NAME' })
    expect(await m.uploadFile(tab, { name: 'CON.txt', bytes: 3, data: goodData })).toEqual({ ok: false, reason: 'INVALID_FILE_NAME' })
    expect(await m.uploadFile(tab, { name: '字'.repeat(80), bytes: 3, data: goodData })).toEqual({ ok: false, reason: 'INVALID_FILE_NAME' })
    expect(tab.uploads).toBeUndefined()
    expect(await m.uploadFile(tab, { name: 'log.txt', bytes: 3, data: goodData })).toEqual({ ok: true })
    expect(m.canSend(tab)).toBe(true)
    await m.dispatch(tab)
    expect(sentPayload?.message).toBe('Attached workspace files:\n- ./log.txt')
    expect(sentPayload?.attachments).toBeUndefined()
    expect(tab.uploads).toBeUndefined()
    m.close()
  })

  it('M4: parses display/inline math safely without matching prices and parses supported Mermaid diagrams', () => {
    const blocks = parseMarkdownBlocks('$$\nE = mc^2\n$$\n\nPrice is $5 and $10.\n\n\\[\\frac{a}{b}\\]')
    expect(blocks[0]).toEqual({ type: 'math', tex: 'E = mc^2' })
    expect(blocks[1]).toEqual({ type: 'paragraph', text: 'Price is $5 and $10.' })
    expect(blocks[2]).toEqual({ type: 'math', tex: '\\frac{a}{b}' })

    const inline = parseInlineMarkdown('Cost $100 and $200, escaped \\$x\\$, code `$y$`, math $x_1^2$ and \\(\\alpha + \\beta\\)')
    expect(inline.filter(t => t.type === 'math')).toEqual([
      { type: 'math', tex: 'x_1^2' },
      { type: 'math', tex: '\\alpha + \\beta' },
    ])
    expect(inline.some(t => t.type === 'code' && t.value === '$y$')).toBe(true)

    expect(parseTeXToMathML('\\frac{\\sqrt{x^2 + 1}}{2}', true)?.tag).toBe('mfrac')
    expect(parseTeXToMathML('\\sum_{i=1}^{n} i', true)?.tag).toBe('mrow')
    expect(parseTeXToMathML('\\begin{pmatrix} 1 & 2 \\\\ 3 & 4 \\end{pmatrix}', true)?.tag).toBe('mrow')
    expect(parseTeXToMathML('a'.repeat(5000))).toBeUndefined()
    expect(parseTeXToMathML('\\frac{1')).toBeUndefined()

    const fc = parseMermaidDiagram('flowchart LR\n  subgraph Core\n    A[Client] -->|Noise| B(Host)\n  end\n  B --> C{OK?}')
    expect(fc.ok).toBe(true)
    if (fc.ok && fc.diagram.kind === 'flowchart') {
      expect(fc.diagram.nodes).toHaveLength(3)
      expect(fc.diagram.edges).toHaveLength(2)
      expect(fc.diagram.subgraphs).toHaveLength(1)
    }

    const seq = parseMermaidDiagram('sequenceDiagram\n  participant C as Client\n  participant H as Host\n  C->>H: hello\n  H-->>C: world')
    expect(seq.ok).toBe(true)
    if (seq.ok && seq.diagram.kind === 'sequence') {
      expect(seq.diagram.participants).toHaveLength(2)
      expect(seq.diagram.participants.map(p => p.id)).toEqual(['C', 'H'])
      expect(seq.diagram.messages).toHaveLength(2)
      expect(seq.diagram.messages[1]?.dashed).toBe(true)
    }

    const st = parseMermaidDiagram('stateDiagram-v2\n  [*] --> Idle\n  Idle --> Running : start\n  Running --> [*]')
    expect(st.ok).toBe(true)

    const pie = parseMermaidDiagram('pie showData\n  title Usage\n  "A" : 40\n  "B" : 60')
    expect(pie.ok).toBe(true)
    if (pie.ok && pie.diagram.kind === 'pie') {
      expect(pie.diagram.slices).toHaveLength(2)
      expect(pie.diagram.showData).toBe(true)
    }

    expect(parseMermaidDiagram('gantt\n  title Unsupported').ok).toBe(false)
    expect(parseMermaidDiagram('flowchart TD\n  ' + 'A'.repeat(17_000)).ok).toBe(false)

    // Unclosed / empty streaming display-math delimiters must terminate cleanly without hanging.
    for (const sample of ['$$', '$$\nE = mc^2', '$$$$', '$$\n$$', '\\[a', '\\[\\]']) {
      const parsed = parseMarkdownBlocks(sample)
      expect(parsed.length).toBeGreaterThanOrEqual(1)
      expect(parsed.every(b => b.type === 'paragraph')).toBe(true)
    }

    // Inline math containing `*` and escaped `\\(` handling.
    const starMath = parseInlineMarkdown('Formula $a * b + c * d$ and escaped \\\\(x\\\\)')
    expect(starMath.filter(t => t.type === 'math')).toEqual([{ type: 'math', tex: 'a * b + c * d' }])

    // Unclosed matrix env must fail back to raw TeX source.
    expect(parseTeXToMathML('\\begin{pmatrix}')).toBeUndefined()
    expect(parseTeXToMathML('\\begin{pmatrix} 1 & 2')).toBeUndefined()

    // Partial streaming Mermaid fence parses safely as code and falls back cleanly.
    const partialFence = parseMarkdownBlocks('```mermaid\nflowchart TD\n  A -->')
    expect(partialFence).toEqual([{ type: 'code', lang: 'mermaid', code: 'flowchart TD\n  A -->' }])
    expect(parseMermaidDiagram('flowchart TD\n  A -->').ok).toBe(false)
  })

  it('M5: enables Codex workspace create/delete, rejects derived cwd-* deletions, and falls back directory listing', async () => {
    expect(sessionCapabilities('codex').createWorkspace).toBe(true)
    expect(sessionCapabilities('codex').deleteWorkspace).toBe(true)

    const calls: Array<{ method: string; params: Record<string, unknown> }> = []
    const rt = Object.create(ClientModeRuntime.prototype) as ClientModeRuntime
    const catalogCache = new Map([['h1', { catalog: {}, loadedAt: Date.now() }]])
    Object.assign(rt, {
      agentCodexCatalogCache: catalogCache,
      agentCodexBlankThreads: new Map([
        ['h1\0codex:t1', { hostId: 'h1', workspaceId: codexProjectWorkspaceId('proj-1'), cwd: '/repo', createdAt: 1 }],
      ]),
      withToolRemote: async (_h: string, s: AbortSignal, fn: (remote: unknown, sig: AbortSignal) => unknown) => fn({
        features: { codex: true, remoteGateway: true },
        client: {
          rpc: async (method: string, envelope: { method?: string; params?: Record<string, unknown>; endpoint?: string }) => {
            if (method === 'codex.app.call') {
              const m = envelope.method ?? ''
              const p = envelope.params ?? {}
              calls.push({ method: m, params: p })
              if (m === 'project/create') {
                return { project: { id: 'proj-new', name: p.name, roots: p.roots } }
              }
              if (m === 'project/list') {
                return { data: [{ id: 'proj-1', name: 'One', roots: [{ path: '/repo' }] }] }
              }
              if (m === 'project/delete') {
                return {}
              }
            }
            if (method === 'harness.remote.call' && envelope.endpoint === 'directoryPicker/list') {
              return { ok: true, value: { path: '/home/u', crumbs: [], entries: [], truncated: false } }
            }
            throw new Error(`unexpected ${method}`)
          },
        },
      }, s),
    })

    const ac = new AbortController()
    const created = await rt.createAgentWorkspace('h1', 'codex', '/repo/new', 'NewProj', ac.signal, 'idem-key-1234567890')
    expect(created).toEqual({
      hostId: 'h1',
      backend: 'codex',
      workspaceId: codexProjectWorkspaceId('proj-new'),
      title: 'NewProj',
      path: '/repo/new',
    })
    expect(calls[0]).toEqual({
      method: 'project/create',
      params: { name: 'NewProj', roots: [{ path: '/repo/new' }], idempotencyKey: 'idem-key-1234567890' },
    })
    expect(catalogCache.size).toBe(0)

    await expect(rt.deleteAgentWorkspace('h1', 'codex', codexProjectWorkspaceId('cwd-abc123'), ac.signal))
      .rejects.toThrow('Derived CodeX cwd workspaces cannot be deleted')
    await expect(rt.deleteAgentWorkspace('h1', 'codex', codexProjectWorkspaceId('proj-missing'), ac.signal))
      .rejects.toThrow('no longer available')
    await expect(rt.deleteAgentWorkspace('h1', 'codex', codexProjectWorkspaceId('proj-1'), ac.signal))
      .resolves.toEqual({ deleted: true })

    const dir = await rt.listAgentDirectory('h1', 'codex', undefined, ac.signal)
    expect(dir.path).toBe('/home/u')
  })
})

describe('Phase 4 agent workbench modules', () => {
  const hTarget = { hostId: 'h1', backend: 'harness' as const, workspaceId: 'w1', sessionId: 's1' }
  const cTarget = { hostId: 'h1', backend: 'codex' as const, workspaceId: codexProjectWorkspaceId('proj-1'), sessionId: 'codex:t1' }

  it('P4-B: allows forkSession atSeq only on Harness and highlights code safely with limits', async () => {
    const forkAgentSession = vi.fn(async () => ({ sessionId: 's2' }))
    const client = { forkAgentSession } as unknown as Parameters<typeof agentControl>[0]
    const ac = new AbortController()

    await expect(agentControl(client, 'agents.forkSession', {
      scope: 's',
      args: { ...hTarget, atSeq: 42 },
    }, () => 's', ac.signal)).resolves.toEqual({ sessionId: 's2' })
    expect(forkAgentSession).toHaveBeenCalledWith(hTarget, ac.signal, 42)

    await expect(agentControl(client, 'agents.forkSession', {
      scope: 's',
      args: { ...cTarget, atSeq: 42 },
    }, () => 's', ac.signal)).rejects.toThrow()

    // Syntax highlighter
    expect(inferLangFromPath('src/app/index.tsx')).toBe('tsx')
    expect(inferLangFromPath('Dockerfile')).toBe('bash')
    expect(inferLangFromPath('README.md')).toBe('markdown')
    expect(inferLangFromPath('notes.txt')).toBeUndefined()

    const tsLines = tokenizeCode('const x = 42 // hi\nreturn "ok"', 'ts')
    expect(tsLines).toBeDefined()
    expect(tsLines![0]!.some(tok => tok.kind === 'keyword' && tok.text === 'const')).toBe(true)
    expect(tsLines![0]!.some(tok => tok.kind === 'number' && tok.text === '42')).toBe(true)
    expect(tsLines![0]!.some(tok => tok.kind === 'comment')).toBe(true)
    expect(tsLines![1]!.some(tok => tok.kind === 'string' && tok.text === '"ok"')).toBe(true)

    const pyLines = tokenizeCode('# comment\ndef f(): return True', 'python')
    expect(pyLines![0]![0]).toEqual({ kind: 'comment', text: '# comment' })
    expect(pyLines![1]!.some(tok => tok.kind === 'keyword' && tok.text === 'def')).toBe(true)

    const jsonLines = tokenizeCode('{"key": 10}', 'json')
    expect(jsonLines![0]!.some(tok => tok.kind === 'property' && tok.text === '"key"')).toBe(true)
    const decUnit = tokenizeCode('const w = 10em', 'ts')
    expect(decUnit![0]!.some(tok => tok.kind === 'number' && tok.text === '10')).toBe(true)
    expect(tokenizeCode('const s = "abc\\', 'ts')).toBeDefined()
    expect(tokenizeCode('/* unclosed comment', 'ts')![0]![0]).toEqual({ kind: 'comment', text: '/* unclosed comment' })

    expect(tokenizeCode('const x = 1', 'unknown')).toBeUndefined()
    expect(tokenizeCode('a'.repeat(16_001), 'ts')).toBeUndefined()
    expect(tokenizeCode(Array(401).fill('const a = 1').join('\n'), 'ts')).toBeUndefined()
  })

  it('P4-B: filters Harness archived sessions by workspace intersection and restores via unarchive', async () => {
    const listeners = new Set<(event: { event: string; data: unknown }) => void>()
    const emit = (event: string, data: unknown) => {
      for (const listener of listeners) listener({ event, data })
    }
    const rt = Object.create(ClientModeRuntime.prototype) as ClientModeRuntime
    Object.assign(rt, {
      withToolRemote: async (_h: string, s: AbortSignal, fn: (remote: unknown, sig: AbortSignal) => unknown) => fn({
        features: { remoteGateway: true },
        client: {
          onEvent: (listener: (event: { event: string; data: unknown }) => void) => {
            listeners.add(listener)
            return () => { listeners.delete(listener) }
          },
          onClose: () => () => {},
          getStats: () => ({ connected: true }),
          rpc: async (method: string, payload: Record<string, unknown>) => {
            if (method === 'harness.transport.describe') return { capabilities: [] }
            if (method === 'harness.remote.stream.open' && payload.endpoint === 'workspace/follow') {
              const streamId = String(payload.streamId)
              queueMicrotask(() => {
                emit('harness.remote.frame', {
                  streamId,
                  hasValue: true,
                  value: {
                    type: 'baseline',
                    value: {
                      items: [{ workspaceId: 'w1', sessionIds: ['s1', 's2', 's3'] }],
                      archivedSessionIds: ['s2', 's3', 'other-ws-archived'],
                    },
                  },
                })
                emit('harness.remote.stream.closed', { streamId, reason: 'done' })
              })
              return {}
            }
            if (method === 'harness.remote.stream.close') return {}
            if (method === 'harness.remote.call' && payload.endpoint === 'session/list') {
              return {
                ok: true,
                value: {
                  items: [
                    { sessionId: 's1', title: 'Active', updatedAt: 100 },
                    { sessionId: 's2', title: 'Arch Old', updatedAt: 200 },
                    { sessionId: 's3', title: 'Arch New', updatedAt: 300, agentPreset: 'coder' },
                    { sessionId: 'other-ws-archived', title: 'Wrong WS', updatedAt: 999 },
                  ],
                },
              }
            }
            throw new Error(`unexpected ${method}`)
          },
        },
      }, s),
    })

    const ac = new AbortController()
    const listRes = await rt.listAgentArchivedSessions({ hostId: 'h1', backend: 'harness', workspaceId: 'w1' }, 0, 1, ac.signal)
    expect(listRes.sessions.map(s => s.sessionId)).toEqual(['s3'])
    expect(listRes.nextOffset).toBe(1)

    const control: Control = async (endpoint, payload) => {
      if (endpoint === 'agents.archivedSessions') {
        return { hostId: 'h1', backend: 'harness', workspaceId: 'w1', sessions: listRes.sessions, nextOffset: null } as never
      }
      if (endpoint === 'agents.archiveSession') {
        expect((payload as { args: Record<string, unknown> }).args.archived).toBe(false)
        return { sessionId: 's3', archived: false } as never
      }
      if (endpoint === 'agents.sessions') {
        return { sessions: [], nextOffset: null } as never
      }
      return {} as never
    }
    const m = new AgentManager('s', control, vi.fn())
    await m.loadArchivedSessions({ hostId: 'h1', backend: 'harness', workspaceId: 'w1' })
    expect(m.archivedLists.get(keyOf({ hostId: 'h1', backend: 'harness', workspaceId: 'w1' }))?.sessions).toHaveLength(1)
    expect(await m.archiveSession({ hostId: 'h1', backend: 'harness', workspaceId: 'w1', sessionId: 's3' }, false)).toBe(true)
    expect(m.archivedLists.get(keyOf({ hostId: 'h1', backend: 'harness', workspaceId: 'w1' }))?.sessions).toHaveLength(0)
    m.close()
  })

  it('P4-C: enforces relative paths on Git and Workspace Files routes, strips absolutePath, and validates chunked downloads', async () => {
    const getAgentGitDiff = vi.fn(async () => ({ isGitRepo: true, scope: 'all', diff: '', bytes: 0, lines: 0, additions: 0, deletions: 0, isBinary: false, truncated: false }))
    const listAgentWorkspaceFiles = vi.fn(async () => ({ path: '', entries: [], truncated: false }))
    const client = { getAgentGitDiff, listAgentWorkspaceFiles } as unknown as Parameters<typeof agentControl>[0]
    const ac = new AbortController()

    for (const badPath of ['../secret', '/etc/passwd', '-p', 'a\\b', 'C:foo', 'a\nb']) {
      await expect(agentControl(client, 'agents.gitDiff', {
        scope: 's',
        args: { ...hTarget, path: badPath },
      }, () => 's', ac.signal)).rejects.toThrow()
      await expect(agentControl(client, 'agents.workspaceFilesRead', {
        scope: 's',
        args: { ...hTarget, path: badPath },
      }, () => 's', ac.signal)).rejects.toThrow()
      await expect(agentControl(client, 'agents.workspaceFilesDownload', {
        scope: 's',
        args: { ...hTarget, path: badPath },
      }, () => 's', ac.signal)).rejects.toThrow()
    }

    await expect(agentControl(client, 'agents.gitDiff', {
      scope: 's',
      args: { ...hTarget, path: 'src/index.ts', scope: 'staged', contextLines: 3 },
    }, () => 's', ac.signal)).resolves.toMatchObject({ isGitRepo: true })
    expect(getAgentGitDiff).toHaveBeenCalledWith(hTarget, { path: 'src/index.ts', scope: 'staged', contextLines: 3, turnId: undefined }, ac.signal)

    // Verify read strips absolutePath and download verifies version + size + zero-byte handling.
    let statCalls = 0
    let mutateOnSecondStat = false
    let mutateAbsPathOnSecondStat = false
    let chunkOffsetOverride: number | undefined
    let chunkEofOverride: boolean | undefined
    let useUint8Chunk = false
    let remoteSize = 5
    const rt = Object.create(ClientModeRuntime.prototype) as ClientModeRuntime
    Object.assign(rt, {
      verifyHarnessWorkspaceSession: vi.fn(async () => undefined),
      withToolRemote: async (_h: string, s: AbortSignal, fn: (remote: unknown, sig: AbortSignal) => unknown) => fn({
        features: { remoteGateway: true, memberRelayUpload: false },
        client: {
          getStats: () => ({ mode: 'Relay' }),
          rpc: async (method: string, payload: Record<string, unknown>) => {
            if (method !== 'harness.remote.call') throw new Error(`unexpected ${method}`)
            if (payload.endpoint === 'workspaceFiles/list') {
              return {
                ok: true,
                value: {
                  entries: [
                    { name: 'z.txt', type: 'file', size: 12 },
                    { name: '../bad', type: 'file', size: 1 },
                    { name: 'src', type: 'directory' },
                  ],
                  truncated: false,
                },
              }
            }
            if (payload.endpoint === 'workspaceFiles/read') {
              return { ok: true, value: { absolutePath: '/secret/host/path/a.txt', version: 'v1', text: 'hello', offset: 1, lines: 1, eof: true } }
            }
            if (payload.endpoint === 'workspaceFiles/stat') {
              statCalls += 1
              const version = mutateOnSecondStat && statCalls >= 2 ? 'v2' : 'v1'
              const absPath = mutateAbsPathOnSecondStat && statCalls >= 2 ? '/other/path/a.txt' : '/secret/host/path/a.txt'
              return { ok: true, value: { absolutePath: absPath, version, bytes: remoteSize } }
            }
            if (payload.endpoint === 'workspaceFiles/readBytes') {
              return {
                ok: true,
                value: {
                  absolutePath: '/secret/host/path/a.txt',
                  version: 'v1',
                  bytes: remoteSize,
                  offset: chunkOffsetOverride ?? 0,
                  data: useUint8Chunk ? new Uint8Array(Buffer.from('hello')) : Buffer.from('hello').toString('base64'),
                  eof: chunkEofOverride ?? true,
                },
              }
            }
            throw new Error(`unexpected endpoint ${String(payload.endpoint)}`)
          },
        },
      }, s),
    })

    const listed = await rt.listAgentWorkspaceFiles(hTarget, '', ac.signal)
    expect(listed.entries.map(e => e.name)).toEqual(['src', 'z.txt'])

    const readRes = await rt.readAgentWorkspaceFile(hTarget, 'a.txt', 1, 200, ac.signal)
    expect(readRes).toEqual({ path: 'a.txt', text: 'hello', offset: 1, lines: 1, eof: true, version: 'v1' })
    expect('absolutePath' in readRes).toBe(false)

    const dlRes = await rt.downloadAgentWorkspaceFile(hTarget, 'dir/a.txt', ac.signal)
    expect(dlRes).toEqual({ name: 'a.txt', bytes: 5, data: Buffer.from('hello').toString('base64') })
    expect('absolutePath' in dlRes).toBe(false)

    useUint8Chunk = true
    await expect(rt.downloadAgentWorkspaceFile(hTarget, 'dir/a.txt', ac.signal))
      .resolves.toEqual({ name: 'a.txt', bytes: 5, data: Buffer.from('hello').toString('base64') })
    useUint8Chunk = false

    statCalls = 0
    mutateOnSecondStat = true
    await expect(rt.downloadAgentWorkspaceFile(hTarget, 'dir/a.txt', ac.signal))
      .rejects.toThrow('changed during download')

    statCalls = 0
    mutateOnSecondStat = false
    mutateAbsPathOnSecondStat = true
    await expect(rt.downloadAgentWorkspaceFile(hTarget, 'dir/a.txt', ac.signal))
      .rejects.toThrow('changed during download')
    mutateAbsPathOnSecondStat = false

    chunkOffsetOverride = 1
    await expect(rt.downloadAgentWorkspaceFile(hTarget, 'dir/a.txt', ac.signal))
      .rejects.toThrow('invalid chunk')
    chunkOffsetOverride = undefined

    chunkEofOverride = false
    await expect(rt.downloadAgentWorkspaceFile(hTarget, 'dir/a.txt', ac.signal))
      .rejects.toThrow('invalid chunk')
    chunkEofOverride = undefined

    mutateOnSecondStat = false
    remoteSize = 0
    await expect(rt.downloadAgentWorkspaceFile(hTarget, 'dir/empty.txt', ac.signal))
      .resolves.toEqual({ name: 'empty.txt', bytes: 0, data: '' })

    remoteSize = 17 * 1024 * 1024
    await expect(rt.downloadAgentWorkspaceFile(hTarget, 'dir/huge.bin', ac.signal))
      .rejects.toThrow('exceeds the download limit')
  })

  it('P4-D: closeTab selects the adjacent remaining tab', async () => {
    const control: Control = async endpoint => {
      if (endpoint === 'agents.history') return { status: 'idle', records: [], nextCursor: null } as never
      return {} as never
    }
    const m = new AgentManager('s', control, vi.fn())
    const t1 = m.open({ ...hTarget, sessionId: 's1' }, 'One')
    const t2 = m.open({ ...hTarget, sessionId: 's2' }, 'Two')
    const t3 = m.open({ ...hTarget, sessionId: 's3' }, 'Three')
    m.open(t2.target, t2.title)
    expect(m.selected).toBe(keyOf(t2.target))
    m.closeTab(t2)
    expect(m.selected).toBe(keyOf(t3.target))
    m.closeTab(t3)
    expect(m.selected).toBe(keyOf(t1.target))
    m.close()
  })

  it('P5: drawer width helpers clamp, validate, and tolerate failing storage', () => {
    expect(clampDrawerWidth(120)).toBe(DRAWER_WIDTH_MIN)
    expect(clampDrawerWidth(999)).toBe(DRAWER_WIDTH_MAX)
    expect(clampDrawerWidth(455.6)).toBe(456)

    const prevWindow = (globalThis as { window?: unknown }).window
    try {
      const store = new Map<string, string>()
      Object.defineProperty(globalThis, 'window', {
        configurable: true,
        writable: true,
        value: {
          localStorage: {
            getItem: (k: string) => store.get(k) ?? null,
            setItem: (k: string, v: string) => { store.set(k, v) },
          },
        },
      })

      expect(readDrawerWidth()).toBe(DRAWER_WIDTH_DEFAULT)
      store.set(DRAWER_WIDTH_KEY, 'not-a-number')
      expect(readDrawerWidth()).toBe(DRAWER_WIDTH_DEFAULT)
      store.set(DRAWER_WIDTH_KEY, '-10')
      expect(readDrawerWidth()).toBe(DRAWER_WIDTH_DEFAULT)
      store.set(DRAWER_WIDTH_KEY, '0')
      expect(readDrawerWidth()).toBe(DRAWER_WIDTH_DEFAULT)
      store.set(DRAWER_WIDTH_KEY, '120')
      expect(readDrawerWidth()).toBe(DRAWER_WIDTH_MIN)
      store.set(DRAWER_WIDTH_KEY, '1200')
      expect(readDrawerWidth()).toBe(DRAWER_WIDTH_MAX)

      writeDrawerWidth(512.4)
      expect(store.get(DRAWER_WIDTH_KEY)).toBe('512')
      expect(readDrawerWidth()).toBe(512)
      writeDrawerWidth(20)
      expect(store.get(DRAWER_WIDTH_KEY)).toBe(String(DRAWER_WIDTH_MIN))
      writeDrawerWidth(5000)
      expect(store.get(DRAWER_WIDTH_KEY)).toBe(String(DRAWER_WIDTH_MAX))

      Object.defineProperty(globalThis, 'window', {
        configurable: true,
        writable: true,
        value: {
          localStorage: {
            getItem: () => { throw new Error('denied') },
            setItem: () => { throw new Error('quota') },
          },
        },
      })
      expect(readDrawerWidth()).toBe(DRAWER_WIDTH_DEFAULT)
      expect(() => writeDrawerWidth(480)).not.toThrow()
    } finally {
      if (prevWindow === undefined) delete (globalThis as { window?: unknown }).window
      else Object.defineProperty(globalThis, 'window', { configurable: true, writable: true, value: prevWindow })
    }
  })

  it('PR1112: parseMarkdownBlocks handles c#, twoslash info strings, and empty headings/lists without looping', () => {
    const cs = parseMarkdownBlocks('```c#\nclass Foo {}\n```')
    expect(cs).toEqual([{ type: 'code', lang: 'c#', code: 'class Foo {}' }])

    const ts = parseMarkdownBlocks('```ts twoslash\nconst x = 1\n```')
    expect(ts).toEqual([{ type: 'code', lang: 'ts', code: 'const x = 1' }])

    const quad = parseMarkdownBlocks('````md\n```js\n1\n```\n````')
    expect(quad).toEqual([{ type: 'code', lang: 'md', code: '```js\n1\n```' }])

    for (const sample of ['# ', '- ', '* ', '1. ', '```']) {
      const blocks = parseMarkdownBlocks(sample)
      expect(blocks.length).toBeGreaterThanOrEqual(1)
    }
  })

  it('PR1112: parseMermaidDiagram accepts trailing semicolons in header and statements', () => {
    const graph = parseMermaidDiagram('graph TD;\nA-->B;\nB-->C;')
    expect(graph.ok).toBe(true)
    if (graph.ok && graph.diagram.kind === 'flowchart') {
      expect(graph.diagram.nodes.map(n => n.id)).toEqual(['A', 'B', 'C'])
      expect(graph.diagram.edges).toHaveLength(2)
    }
  })

  it('PR1112: syntax.ts maps .r files and keeps highlighting for 400-line files with trailing newline', () => {
    expect(inferLangFromPath('analysis.r')).toBe('r')
    expect(inferLangFromPath('plot.R')).toBe('r')
    const fourHundred = Array.from({ length: 400 }, (_, i) => `const v${i} = ${i}`).join('\n') + '\n'
    expect(tokenizeCode(fourHundred, 'ts')).toBeDefined()
    const fourHundredOne = Array.from({ length: 401 }, (_, i) => `const v${i} = ${i}`).join('\n') + '\n'
    expect(tokenizeCode(fourHundredOne, 'ts')).toBeUndefined()
  })

  it('PR1112: AgentWatch treats whole-batch unknown wait results as offline and AgentAlerts preserves offline alerts', async () => {
    vi.useFakeTimers()
    let sampleStatus: 'running' | 'unknown' = 'running'
    const watch = new AgentWatch(async targets => ({
      sessions: targets.map(t => ({ ...t, status: sampleStatus })),
    }), vi.fn())
    const t1 = target('a', 's1')
    watch.follow(t1)
    await vi.advanceTimersByTimeAsync(1)
    const job = watch.jobs.get(keyOf(t1))!
    expect(job.status).toBe('running')
    expect(job.waiting).toBe(true)
    expect(job.offline).toBe(false)
    // Next scheduled tick is a 30s long wait returning all `unknown` -> must go offline.
    sampleStatus = 'unknown'
    await vi.advanceTimersByTimeAsync(1000)
    expect(watch.jobs.get(keyOf(t1))!.offline).toBe(true)

    const alerts = new AgentAlerts()
    job.status = 'needs_user_input'
    job.offline = false
    alerts.add(t1)
    expect(alerts.first(watch)).toEqual(t1)
    job.offline = true
    alerts.prune(watch, undefined, true)
    expect(alerts.first(watch)).toBeUndefined()
    // Reconnecting without status change should resurface the alert.
    job.offline = false
    expect(alerts.first(watch)).toEqual(t1)
    // Resolved or foreground still removes the alert.
    alerts.prune(watch, 'a', true)
    expect(alerts.first(watch)).toBeUndefined()
    watch.close()
  })

  it('PR1112: mixed Codex + Harness agents.wait races when timeoutMs > 0 and marks slower side unknown', async () => {
    const hTargetWait = { hostId: 'h1', backend: 'harness', workspaceId: 'ws1', sessionId: 'hs1' }
    const cTargetWait = { hostId: 'h1', backend: 'codex', workspaceId: 'ws1', sessionId: 'codex:cs1' }
    let harnessAborted = false
    const client = {
      waitAgentCodexSessions: vi.fn(async () => ({ sessions: [{ ...cTargetWait, status: 'needs_user_input' }] })),
      runSessionTool: vi.fn(async (_op: string, _args: unknown, sig?: AbortSignal) => new Promise((_resolve, reject) => {
        sig?.addEventListener('abort', () => { harnessAborted = true; reject(new Error('aborted')) }, { once: true })
      })),
    } as unknown as Parameters<typeof agentControl>[0]

    const res = await agentControl(client, 'agents.wait', {
      scope: 'scope-race',
      args: { targets: [hTargetWait, cTargetWait], timeoutMs: 30_000 },
    }, () => 'scope-race', new AbortController().signal) as { sessions: Array<{ sessionId: string; status: string }> }

    expect(harnessAborted).toBe(true)
    expect(res.sessions.find(s => s.sessionId === 'codex:cs1')?.status).toBe('needs_user_input')
    expect(res.sessions.find(s => s.sessionId === 'hs1')?.status).toBe('unknown')
  })

  it('PR1112: Harness editQueueItem holds tab.busy and keeps draft/uploads safe on uncertain reconcile/reset', async () => {
    let releaseRemove!: () => void
    let sendMode: 'unknown' | 'rejected' = 'unknown'
    let receiptMode: 'accepted' | 'rejected' = 'accepted'
    const control = vi.fn(async (route: string, payload: { args: Record<string, unknown> }) => {
      if (route === 'agents.history') return { status: 'idle', records: [], nextCursor: null }
      if (route === 'agents.queueAction') {
        await new Promise<void>(resolve => { releaseRemove = resolve })
        return { status: 'accepted' }
      }
      if (route === 'agents.send') {
        if (sendMode === 'unknown') return { operationId: payload.args.operationId, status: 'unknown' }
        return { operationId: payload.args.operationId, status: 'rejected', reason: 'BUSY' }
      }
      if (route === 'agents.receipt') return { operationId: payload.args.operationId, status: receiptMode }
      throw new Error(`unexpected ${route}`)
    })
    const m = new AgentManager('scope.pr1112', control as Control, vi.fn())
    const tab = m.open({ hostId: 'h1', backend: 'harness', workspaceId: 'ws1', sessionId: 'hs1' }, 'H')
    await vi.waitFor(() => expect(tab.history?.status).toBe('idle'))
    tab.draft = 'unsent composer draft'
    tab.uploads = [{ id: 'u1', operationId: 'op-u1', name: 'pic.png', mediaType: 'image/png', bytes: 10, status: 'ready', receiptId: 'r1' }]
    tab.serverQueue = [{ id: 'q1', text: 'orig queue' }]

    const editPromise = m.editQueueItem(tab, 'q1', 'edited queue')
    expect(tab.busy).toBe(true)
    m.closeTab(tab)
    expect(m.tabs.has(keyOf(tab.target))).toBe(true)
    releaseRemove()
    await expect(editPromise).resolves.toBe(false)
    expect(tab.busy).toBe(false)
    expect(tab.action).toBe('queue_edit')
    expect(tab.receipt?.status).toBe('unknown')
    // Draft and staged uploads must remain untouched.
    expect(tab.draft).toBe('unsent composer draft')
    expect(tab.uploads).toHaveLength(1)

    // Reconcile accepted must NOT wipe composer draft or uploads.
    await m.reconcile(tab)
    expect(tab.draft).toBe('unsent composer draft')
    expect(tab.uploads).toHaveLength(1)
    expect(tab.pendingQueueText).toBeUndefined()

    // Uncertain resetReceipt must NOT wipe composer draft or uploads.
    tab.serverQueue = [{ id: 'q2', text: 'orig 2' }]
    const editPromise2 = m.editQueueItem(tab, 'q2', 'edited 2')
    releaseRemove()
    await expect(editPromise2).resolves.toBe(false)
    expect(tab.receipt?.status).toBe('unknown')
    m.resetReceipt(tab)
    expect(tab.draft).toBe('unsent composer draft')
    expect(tab.uploads).toHaveLength(1)

    // Reconcile rejected restores pendingQueueText without touching uploads.
    tab.serverQueue = [{ id: 'q3', text: 'orig 3' }]
    receiptMode = 'rejected'
    const editPromise3 = m.editQueueItem(tab, 'q3', 'edited 3')
    releaseRemove()
    await expect(editPromise3).resolves.toBe(false)
    await m.reconcile(tab)
    expect(tab.draft).toContain('unsent composer draft')
    expect(tab.draft).toContain('edited 3')
    expect(tab.uploads).toHaveLength(1)

    // popLastQueueToDraft freezes when user types mid-remove and re-enqueue is unknown.
    tab.draft = ''
    tab.uploads = undefined
    tab.serverQueue = [{ id: 'q4', text: 'popped text' }]
    const popPromise = m.popLastQueueToDraft(tab)
    expect(tab.busy).toBe(true)
    tab.draft = 'new typing'
    releaseRemove()
    await expect(popPromise).resolves.toBe(false)
    expect(tab.action).toBe('queue_edit')
    expect(tab.receipt?.status).toBe('unknown')
    expect(tab.draft).toBe('new typing')
    sendMode = 'rejected'
    m.close()
  })

  it('PR1112: localQueue resetReceipt rotates operationId and BUSY retries then pauses', async () => {
    vi.useFakeTimers()
    const sentOps: string[] = []
    let mode: 'unknown' | 'busy' = 'unknown'
    const control = vi.fn(async (route: string, payload: { args: Record<string, unknown> }) => {
      if (route === 'agents.history') return { status: 'idle', records: [], nextCursor: null }
      if (route === 'agents.send') {
        sentOps.push(String(payload.args.operationId))
        if (mode === 'unknown') return { operationId: payload.args.operationId, status: 'unknown' }
        return { operationId: payload.args.operationId, status: 'rejected', reason: 'ACP_SESSION_BUSY' }
      }
      throw new Error(`unexpected ${route}`)
    })
    const m = new AgentManager('scope.qrot', control as Control, vi.fn())
    const tab = m.open({ hostId: 'h1', backend: 'claude', workspaceId: 'ws1', sessionId: 'acp1' }, 'A')
    await vi.advanceTimersByTimeAsync(1)
    tab.history = { status: 'running', records: [], nextCursor: null }
    tab.draft = 'queued msg'
    await m.dispatch(tab)
    const origOpId = tab.localQueue![0]!.operationId

    tab.history = { status: 'idle', records: [], nextCursor: null }
    await m.read(tab)
    await vi.advanceTimersByTimeAsync(1)
    expect(tab.localQueue![0]!.unconfirmed).toBe(true)
    expect(sentOps[0]).toBe(origOpId)

    m.resetReceipt(tab)
    expect(tab.localQueue![0]!.operationId).not.toBe(origOpId)
    const rotatedOpId = tab.localQueue![0]!.operationId

    mode = 'busy'
    m.resumeQueue(tab)
    await vi.advanceTimersByTimeAsync(1)
    expect(sentOps[1]).toBe(rotatedOpId)
    expect(tab.queuePaused).toBeFalsy()
    // 5 retries * 1500ms => pauses after budget exhausted.
    for (let i = 0; i < 6; i++) {
      await vi.advanceTimersByTimeAsync(1500)
    }
    expect(tab.queuePaused).toBe(true)
    expect(tab.queueError).toBe('ACP_SESSION_BUSY')
    expect(sentOps.length).toBeGreaterThanOrEqual(7)
    // All retries used fresh operationIds.
    expect(new Set(sentOps).size).toBe(sentOps.length)
    m.close()
  })

  it('PR1112: runAgentInteractionOp enforces fingerprint conflict and allows retry after pre-dispatch abort', async () => {
    const rt = Object.create(ClientModeRuntime.prototype) as ClientModeRuntime
    const internal = rt as unknown as {
      agentInteractionOps: Map<string, { fingerprint: string; pending: Promise<unknown> }>
      agentInteractions: Map<string, unknown>
      withToolRemote: (hostId: string, signal: AbortSignal, fn: (remote: unknown, active: AbortSignal) => Promise<unknown>) => Promise<unknown>
      verifyCodexWorkspace: () => Promise<{ codex: { respond: ReturnType<typeof vi.fn> } }>
    }
    internal.agentInteractionOps = new Map()
    internal.agentInteractions = new Map()
    const targetKey = JSON.stringify(['h1', 'codex', 'ws1', 'codex:t1'])
    internal.agentInteractions.set(`${targetKey}\0req-1`, {
      targetKey,
      source: 'codex',
      item: { id: 'req-1', kind: 'approval', label: 'cmd' },
    })
    const respond = vi.fn(async () => undefined)
    internal.verifyCodexWorkspace = async () => ({ codex: { respond } })
    internal.withToolRemote = async (_hostId, signal, fn) => {
      signal.throwIfAborted()
      return fn({}, signal)
    }

    const aborted = new AbortController()
    aborted.abort(new Error('cancelled'))
    await expect(
      rt.respondAgentApproval({ hostId: 'h1', backend: 'codex', workspaceId: 'ws1', sessionId: 'codex:t1' }, 'req-1', 'allow-once', 'op-int-1', aborted.signal),
    ).rejects.toThrow('cancelled')
    expect(internal.agentInteractionOps.has('op-int-1')).toBe(false)

    // Retry with fresh AbortSignal succeeds.
    const ok = await rt.respondAgentApproval({ hostId: 'h1', backend: 'codex', workspaceId: 'ws1', sessionId: 'codex:t1' }, 'req-1', 'allow-once', 'op-int-1', new AbortController().signal)
    expect(ok).toEqual({ status: 'accepted' })

    // Same operationId with different decision fails with OPERATION_ID_CONFLICT.
    const conflict = await rt.respondAgentApproval({ hostId: 'h1', backend: 'codex', workspaceId: 'ws1', sessionId: 'codex:t1' }, 'req-1', 'reject-once', 'op-int-1', new AbortController().signal)
    expect(conflict).toEqual({ status: 'rejected', reason: 'OPERATION_ID_CONFLICT' })
  })

  it('PR1112: cross-ledger operationId reuse rejects with OPERATION_ID_CONFLICT', async () => {
    const rt = Object.create(ClientModeRuntime.prototype) as ClientModeRuntime
    const internal = rt as unknown as {
      agentWriteOps: Map<string, { fingerprint: string; receipt: { operationId: string; status: string }; pending: Promise<unknown> }>
      sessionTools: { hasOperation: (id: string) => boolean }
    }
    internal.agentWriteOps = new Map([
      ['scoped-dup', {
        fingerprint: 'fp-codex',
        receipt: { operationId: 'scoped-dup', status: 'rejected', reason: 'CODEX_SESSION_BUSY' },
        pending: Promise.resolve({ operationId: 'scoped-dup', status: 'rejected', reason: 'CODEX_SESSION_BUSY' }),
      }],
    ])
    internal.sessionTools = { hasOperation: () => false }

    const res = await rt.sendAgentMessageWithAttachments(
      { hostId: 'h1', backend: 'harness', workspaceId: 'ws1', sessionId: 's1' },
      'hello',
      [{ receiptId: 'r1' }],
      'scoped-dup',
      new AbortController().signal,
    )
    expect(res).toEqual({ operationId: 'scoped-dup', status: 'rejected', reason: 'OPERATION_ID_CONFLICT' })
    expect(rt.getAgentCodexReceipt('scoped-dup')?.status).toBe('rejected')
    expect(rt.getAgentAttachmentSendReceipt('scoped-dup')?.status).toBe('rejected')

    const runSessionTool = vi.fn()
    const svcClient = {
      getAgentCodexReceipt: (id: string) => rt.getAgentCodexReceipt(id),
      getAgentAttachmentSendReceipt: (id: string) => rt.getAgentAttachmentSendReceipt(id),
      runSessionTool,
    } as unknown as Parameters<typeof agentControl>[0]
    // Scoped id matching a preexisting agentWriteOps entry must be rejected in generic mutation path.
    const rawOpId = 'raw-operation-id-0001'
    const scopeHash = createHash('sha256').update(JSON.stringify(['s-x', rawOpId])).digest('hex')
    internal.agentWriteOps.set(scopeHash, {
      fingerprint: 'fp-other',
      receipt: { operationId: scopeHash, status: 'accepted' },
      pending: Promise.resolve({ operationId: scopeHash, status: 'accepted' }),
    })
    const svcRes = await agentControl(svcClient, 'agents.send', {
      scope: 's-x',
      args: { hostId: 'h1', backend: 'harness', workspaceId: 'ws1', sessionId: 's1', operationId: rawOpId, message: 'hi' },
    }, () => 's-x', new AbortController().signal)
    expect(svcRes).toEqual({ operationId: rawOpId, status: 'rejected', reason: 'OPERATION_ID_CONFLICT' })
    expect(runSessionTool).not.toHaveBeenCalled()
  })

  it('deduplicates inline V3 tool-call blocks with subsequent tool/call and tool/result events', () => {
    const records = [
      {
        type: 'assistant/message',
        seq: 1,
        truncated: false,
        json: JSON.stringify({
          event: {
            seq: 1,
            type: 'assistant/message',
            data: {
              message: {
                content: [
                  { type: 'tool-call', id: 'call_1', name: 'read_file', arguments: { path: 'a.ts' } },
                  { type: 'tool-call', callId: 'call_2', name: 'tool', arguments: {} },
                ],
              },
            },
          },
        }),
      },
      {
        type: 'tool/call',
        seq: 2,
        truncated: false,
        json: JSON.stringify({
          event: { seq: 2, type: 'tool/call', data: { callId: 'call_1', toolName: 'read_file', arguments: { path: 'a.ts' } } },
        }),
      },
      {
        type: 'tool/result',
        seq: 3,
        truncated: false,
        json: JSON.stringify({
          event: { seq: 3, type: 'tool/result', data: { callId: 'call_1', output: 'ok' } },
        }),
      },
      {
        type: 'tool/call',
        seq: 4,
        truncated: false,
        json: JSON.stringify({
          event: { seq: 4, type: 'tool/call', data: { callId: 'call_2', toolName: 'bash', arguments: { command: 'ls' }, status: 'finished' } },
        }),
      },
    ]
    const timeline = buildTimeline(records)
    const tools = timeline.filter(it => it.kind === 'tool')
    expect(tools).toHaveLength(2)
    expect(tools[0]).toMatchObject({ callId: 'call_1', name: 'read_file', status: 'done', outputText: 'ok' })
    expect(tools[1]).toMatchObject({ callId: 'call_2', name: 'bash', status: 'done' })
  })

  it('treats image-only assistant replies with valid attachment refs as visible replies', () => {
    const valid = {
      type: 'assistant/message',
      seq: 1,
      truncated: false,
      json: JSON.stringify({
        event: { seq: 1, type: 'assistant/message', data: { message: { content: [{ type: 'image', attachmentId: 'img-1' }] } } },
      }),
    }
    const invalid = {
      type: 'assistant/message',
      seq: 2,
      truncated: false,
      json: JSON.stringify({
        event: { seq: 2, type: 'assistant/message', data: { message: { content: [{ type: 'image' }] } } },
      }),
    }
    expect(hasVisibleAssistantReply(valid)).toBe(true)
    expect(hasVisibleAssistantReply(invalid)).toBe(false)
  })

  it('supports custom maxLines in parseDiffLines up to WORKSPACE_GIT_DIFF_MAX_LINES while keeping default cap', () => {
    const lines = ['@@ -1,500 +1,500 @@', ...Array.from({ length: 500 }, (_, i) => `+line ${i + 1}`)]
    const diff = lines.join('\n')
    expect(parseDiffLines(diff, true)).toHaveLength(400)
    expect(parseDiffLines(diff, true, WORKSPACE_GIT_DIFF_MAX_LINES)).toHaveLength(501)
  })

  it('parses Mermaid flowcharts and state diagrams with trailing %% comments and :::class suffixes', () => {
    const flow = parseMermaidDiagram('flowchart LR %% layout\nA[Start]:::primary --> B[End]:::done %% edge\n')
    expect(flow.ok).toBe(true)
    if (flow.ok && flow.diagram.kind === 'flowchart') {
      expect(flow.diagram.nodes.map(n => n.id).sort()).toEqual(['A', 'B'])
      expect(flow.diagram.edges).toHaveLength(1)
    }
    const state = parseMermaidDiagram('stateDiagram-v2\n[*] --> Idle:::ready %% init\nIdle:::ready --> Busy:::active : It\'s running %% go\n')
    expect(state.ok).toBe(true)
    if (state.ok && state.diagram.kind === 'state') {
      expect(state.diagram.edges).toHaveLength(2)
      expect(state.diagram.edges[1]?.label).toBe('It\'s running')
      expect(state.diagram.nodes.map(n => n.id)).toContain('Idle')
      expect(state.diagram.nodes.map(n => n.id)).toContain('Busy')
    }
    const quoted = parseMermaidDiagram('flowchart TD\nA["100%% done"]:::ok --> B[Next]\n')
    expect(quoted.ok).toBe(true)
    if (quoted.ok && quoted.diagram.kind === 'flowchart') {
      expect(quoted.diagram.nodes.find(n => n.id === 'A')?.label).toBe('100%% done')
    }
  })

  it('preserves draft on resetReceipt for interrupt/create and clears only for send', async () => {
    const item = target('h1', 's1')
    const control = vi.fn(async (endpoint: string) => {
      if (endpoint === 'agents.history') return page(1)
      if (endpoint === 'agents.interrupt' || endpoint === 'agents.create' || endpoint === 'agents.send') {
        throw new Error('timeout')
      }
      return {}
    })
    const m = new AgentManager('scope', control as Control, vi.fn())
    const tab = m.open(item, 'Session')
    await Promise.resolve()
    tab.draft = 'follow-up draft'
    await m.dispatch(tab, true)
    expect(tab.receipt?.status).toBe('unknown')
    expect(tab.action).toBe('interrupt')
    m.resetReceipt(tab)
    expect(tab.draft).toBe('follow-up draft')
    expect(tab.receipt).toBeUndefined()

    const wsTab = m.open({ hostId: 'h1', backend: 'harness', workspaceId: 'project' }, 'New')
    wsTab.draft = 'create draft'
    await m.dispatch(wsTab)
    expect(wsTab.receipt?.status).toBe('unknown')
    expect(wsTab.action).toBe('create')
    m.resetReceipt(wsTab)
    expect(wsTab.draft).toBe('create draft')

    tab.draft = 'send draft'
    await m.dispatch(tab)
    expect(tab.receipt?.status).toBe('unknown')
    expect(tab.action).toBe('send')
    m.resetReceipt(tab)
    expect(tab.draft).toBe('')
    m.close()
  })

  it('refuses to remove unconfirmed local queue items', async () => {
    const acpTarget: SessionTarget = { hostId: 'h1', backend: 'claude', workspaceId: 'w1', sessionId: 's1' }
    const control = vi.fn(async (endpoint: string) => {
      if (endpoint === 'agents.history') return { status: 'running', records: [], nextCursor: null }
      if (endpoint === 'agents.send') return { operationId: 'op', status: 'unknown' }
      return {}
    })
    const m = new AgentManager('scope', control as Control, vi.fn())
    const tab = m.open(acpTarget, 'ACP')
    await vi.waitFor(() => expect(tab.reading).toBeUndefined())
    tab.history = { status: 'running', records: [], nextCursor: null }
    tab.draft = 'queued message'
    await m.dispatch(tab)
    expect(tab.localQueue).toHaveLength(1)
    const item = tab.localQueue![0]!
    item.unconfirmed = true
    expect(await m.removeQueueItem(tab, item.id)).toBe(false)
    expect(tab.localQueue).toHaveLength(1)
    m.close()
  })

  it('refreshAll retries online hosts that previously failed expand or are passed in expandedHosts', async () => {
    const workspaces = vi.fn()
      .mockRejectedValueOnce(new Error('offline blip'))
      .mockResolvedValueOnce({ workspaces: [{ hostId: 'h1', backend: 'harness', workspaceId: 'w1', title: 'W1' }], unavailable: [] })
    const control = vi.fn(async (endpoint: string) => {
      if (endpoint === 'agents.hosts') return [{ hostId: 'h1', name: 'H1', online: true }, { hostId: 'h2', name: 'H2', online: false }]
      if (endpoint === 'agents.workspaces') return workspaces()
      return {}
    })
    const m = new AgentManager('scope', control as Control, vi.fn())
    await m.discover()
    await m.expand('h1')
    expect(m.errors.has('h1')).toBe(true)
    expect(m.catalogs.has('h1')).toBe(false)
    await m.refreshAll(['h2'])
    await Promise.resolve()
    expect(workspaces).toHaveBeenCalledTimes(2)
    expect(m.catalogs.has('h1')).toBe(true)
    expect(m.errors.has('h1')).toBe(false)
    m.close()
  })

  it('preserves earlier loaded history pages when re-opening or calling read(tab, false)', async () => {
    const item = target('h1', 's1')
    const cursor = { throughSeq: 2, beforeSeq: 2 }
    const history = vi.fn()
      .mockResolvedValueOnce({ ...page(2), nextCursor: cursor })
      .mockResolvedValueOnce(page(1))
      .mockResolvedValueOnce({ records: [...page(2).records, ...page(3).records], status: 'idle', nextCursor: cursor })
    const control = vi.fn(async (endpoint: string) => {
      if (endpoint === 'agents.history') return history()
      return {}
    })
    const m = new AgentManager('scope', control as Control, vi.fn())
    const tab = m.open(item, 'Session')
    await vi.waitFor(() => expect(tab.history?.records.map(r => r.seq)).toEqual([2]))
    await m.read(tab, true)
    expect(tab.history?.records.map(r => r.seq)).toEqual([1, 2])
    m.open(item, 'Session')
    await vi.waitFor(() => expect(tab.history?.records.map(r => r.seq)).toEqual([1, 2, 3]))
    expect(tab.history?.nextCursor).toBeNull()
    m.close()
  })

  it('allows workspace file upload on non-image ACP sessions while rejecting image upload', async () => {
    const acpTarget: SessionTarget = { hostId: 'h1', backend: 'claude', workspaceId: 'w1', sessionId: 's1' }
    const rt = Object.create(ClientModeRuntime.prototype) as unknown as {
      computeAgentUploadLimits: (remote: unknown, backend: string) => { supported: boolean; fileSupported: boolean; maxFiles: number; fileMaxBytes: number }
    }
    const limits = rt.computeAgentUploadLimits({
      client: { getStats: () => ({ mode: 'Relay' }) },
      features: { memberRelayUpload: false, maxUploadBytes: 1024 },
    }, 'claude')
    expect(limits.supported).toBe(false)
    expect(limits.fileSupported).toBe(true)
    expect(limits.maxFiles).toBe(4)
    expect(limits.fileMaxBytes).toBe(1024)

    const control = vi.fn(async (endpoint: string) => {
      if (endpoint === 'agents.history') return { status: 'idle', records: [], nextCursor: null }
      if (endpoint === 'agents.controls') return { uploadLimits: limits }
      if (endpoint === 'agents.uploadFile') return { status: 'accepted', name: 'note.txt', path: 'note.txt', bytes: 5 }
      return {}
    })
    const m = new AgentManager('scope', control as Control, vi.fn())
    const tab = m.open(acpTarget, 'ACP')
    await Promise.resolve()
    await m.loadControls(tab)
    const imgRes = await m.uploadImage(tab, { name: 'a.png', mediaType: 'image/png', bytes: 10, data: 'AAAA' })
    expect(imgRes).toEqual({ ok: false, reason: 'UPLOAD_UNAVAILABLE' })
    const fileRes = await m.uploadFile(tab, { name: 'note.txt', mediaType: 'text/plain', bytes: 5, data: 'aGVsbG8=' })
    expect(fileRes).toEqual({ ok: true })
    m.close()
  })

  it('validates Codex sessionId on agents.open and fails closed in selectCodexWorkspace when missing', async () => {
    const svcClient = {
      openAgentCodexWorkspace: vi.fn(),
    } as unknown as Parameters<typeof agentControl>[0]
    await expect(agentControl(svcClient, 'agents.open', {
      scope: 's1',
      args: { hostId: 'h1', backend: 'codex', workspaceId: 'codex-workspace:project:p1', sessionId: 'invalid-id' },
    }, () => 's1', new AbortController().signal)).rejects.toThrow()
    expect(svcClient.openAgentCodexWorkspace).not.toHaveBeenCalled()

    const rt = Object.create(ClientModeRuntime.prototype) as unknown as {
      closed: boolean
      connected: unknown
      codexOpenGeneration: number
      codexOpenedSessions: Map<string, string>
      gatewaySwitch: { supportsCarrier: () => boolean }
      host: undefined
      logger: { info: ReturnType<typeof vi.fn> }
      refreshRemoteFeatures: () => Promise<void>
      remoteTypertGateway: () => unknown
      codexHistoryCache: () => unknown
      closeCodexVirtual: () => Promise<void>
      closeCursorVirtual: () => Promise<void>
      selectCodexTarget: () => void
      status: () => Record<string, unknown>
      pendingWorkspaceSelection: Record<string, unknown> | undefined
      selectCodexWorkspace: (
        remote: unknown,
        workspaceId: string,
        generation: number,
        signal?: AbortSignal,
        borrowed?: boolean,
        assertAuthority?: () => void,
        requiredSessionId?: string,
      ) => Promise<Record<string, unknown>>
    }
    const { CodexVirtualHarness } = await import('../src/codex/virtual-harness.js')
    const fakeVirtual = {
      selectWorkspace: vi.fn(async () => ({ workspaceId: 'codex-workspace:project:p1', sessionIds: ['codex:thr_new'] })),
      preferredSessionId: vi.fn(async () => 'codex:thr_new'),
      close: vi.fn(async () => undefined),
    }
    const spy = vi.spyOn(CodexVirtualHarness, 'remote').mockReturnValue(fakeVirtual as unknown as ReturnType<typeof CodexVirtualHarness.remote>)
    try {
      rt.closed = false
      rt.codexOpenGeneration = 1
      rt.codexOpenedSessions = new Map()
      rt.gatewaySwitch = { supportsCarrier: () => true }
      rt.logger = { info: vi.fn() }
      rt.refreshRemoteFeatures = async () => undefined
      rt.remoteTypertGateway = () => ({})
      rt.codexHistoryCache = () => ({})
      rt.closeCodexVirtual = async () => undefined
      rt.closeCursorVirtual = async () => undefined
      rt.selectCodexTarget = () => undefined
      rt.status = () => ({ mode: 'remote' })
      const remote = { client: {}, target: { deviceId: 'h1', name: 'H1' }, features: { codex: true } }
      rt.connected = remote
      await expect(rt.selectCodexWorkspace(remote, 'codex-workspace:project:p1', 1, undefined, false, undefined, 'codex:thr_old'))
        .rejects.toThrow('Session unavailable.')
      expect(fakeVirtual.close).toHaveBeenCalledTimes(1)
      expect(rt.pendingWorkspaceSelection).toBeUndefined()

      await rt.selectCodexWorkspace(remote, 'codex-workspace:project:p1', 1, undefined, false, undefined, 'codex:thr_new')
      expect(rt.pendingWorkspaceSelection).toEqual({
        targetDeviceId: 'h1',
        workspaceId: 'codex-workspace:project:p1',
        backend: 'codex',
        exact: true,
        sessionId: 'codex:thr_new',
      })
    } finally {
      spy.mockRestore()
    }
  })
})
