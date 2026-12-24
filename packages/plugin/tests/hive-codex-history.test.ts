import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type { CodexAppServerLike } from '../src/codex/app-server.js'
import { CodexRemoteDomain } from '../src/codex/domain.js'
import { goCodexThreadHistory } from '../src/hive/history.js'
import { SafeLogger } from '../src/logging.js'

const cwd = join(tmpdir(), 'go-codex-project')
const project = { id: 'chat', projectId: 'project', cwd, createdAt: 1_700_000_000, updatedAt: 1_700_001_000 }
const legacy = { id: 'legacy', cwd: homedir() }
const scratch = { id: 'scratch', cwd: join(tmpdir(), 'go-codex-scratch') }
const reply = (text: string) => ({ type: 'agentMessage', phase: 'final_answer', delivery: null, text })
const prompt = (text: string) => ({ type: 'userMessage', content: [{ type: 'text', text }] })

class HistoryDomain extends CodexRemoteDomain {
  get owners() { return this.turnOwners }
  get frames() { return this.recentFrames }
}

async function withPeer(
  list: (params: Record<string, unknown>) => Promise<unknown>,
  check: (peer: NonNullable<ReturnType<CodexRemoteDomain['createPeer']>>, methods: string[], domain: HistoryDomain) => Promise<void>,
) {
  const methods: string[] = []
  const server: CodexAppServerLike = {
    start: async () => undefined, close: async () => undefined, isReady: () => true,
    respond: async () => undefined, respondError: async () => undefined,
    onInbound: () => () => undefined, onUnavailable: () => () => undefined,
    call: async (method, input) => {
      methods.push(method)
      const params = input as Record<string, unknown>
      if (method === 'account/read') return { account: { type: 'chatgpt' }, requiresOpenaiAuth: false }
      if (method === 'project/list') return { data: [{ id: 'project', name: 'Project', roots: [{ path: cwd }] }] }
      if (method === 'thread/read') {
        const thread = [project, scratch, legacy].find(item => item.id === params.threadId)
        return { thread: thread ?? { ...scratch, id: params.threadId } }
      }
      if (method === 'thread/list') return { data: [project, scratch, legacy] }
      if (method === 'thread/turns/list') return list(params)
      throw new Error('unexpected call ' + method)
    },
  }
  const noop = () => undefined
  vi.stubEnv('DSH_REMOTE_CODEX_INCLUDE_PROJECTLESS', '1')
  const domain = new HistoryDomain(
    { enabled: true, binary: 'codex' },
    new SafeLogger({ info: noop, warn: noop, debug: noop, error: noop }),
    () => server,
  )
  try {
    await domain.start()
    const peer = domain.createPeer({ connectionId: 'go', peerDeviceId: 'device' } as never, async () => undefined)!
    await check(peer, methods, domain)
  } finally {
    vi.unstubAllEnvs()
    await domain.close()
  }
}

describe('Go Codex text history', () => {
  it('reads an authorized revision without dispatching a resume or touching replay', async () => {
    await withPeer(async () => ({ data: [] }), async (peer, methods, domain) => {
      const frame = { method: 'turn/started', params: { turnId: 'current' } }
      domain.rebufferOpeningFrames('chat', [frame], false)
      await expect(peer.hiveRevision('chat')).resolves.toMatchObject({
        thread: { id: 'chat', cwd, updatedAt: project.updatedAt },
      })
      await expect(peer.hiveRevision('unknown')).rejects.toMatchObject({ code: 'CODEX_THREAD_NOT_ALLOWED' })
      expect(domain.frames.get('chat')?.frames).toMatchObject([frame])
      expect(methods).not.toContain('thread/resume')
      expect(methods).not.toContain('thread/turns/list')
    })
  })

  it('keeps the first prompt across pages and hundreds of private items in a running turn', async () => {
    const firstPage = Array.from({ length: 25 }, (_, i) => ({
      id: 't' + i, status: 'completed', items: [prompt('ask ' + i), reply('answer ' + i)],
    }))
    const last = { id: 'live', status: 'inProgress', startedAt: 1_700_001_000, items: [
      { type: 'userMessage', id: 'question', content: [
        { type: 'text', text: 'continue' }, { type: 'image', url: 'private' },
        { type: 'reasoning', text: 'private' }, { type: 'localImage', path: 'private' },
      ] },
      ...Array.from({ length: 400 }, () => ({ type: 'commandExecution', aggregatedOutput: 'private'.repeat(500) })),
      { type: 'reasoning', text: 'private' }, { type: 'plan', text: 'private' },
      { type: 'mcpToolCall', result: { content: 'private' } },
      { ...reply('private'), moderation: { display: { mode: 'hide' } } },
      { ...reply('private'), moderation: { moderated: true } },
      { ...reply('writing'), id: 'answer', phase: 'commentary' },
    ] }
    await withPeer(async params => {
      expect(params).toMatchObject({ threadId: 'chat', sortDirection: 'asc', itemsView: 'full' })
      return params.cursor ? { data: [last] } : { data: firstPage, nextCursor: 'next' }
    }, async (peer, calls) => {
      const history = await peer.readHiveHistory('chat', cwd)
      expect(calls.filter(method => method === 'thread/turns/list')).toHaveLength(2)
      expect(history).toMatchObject({ activeTurnId: 'live', cwd, turn: 26, seq: 103, hasEarlier: false, revision: 1_700_001_000 })
      expect(history.events[1]).toMatchObject({ type: 'user.message', text: 'ask 0', seq: 2, time: 1_700_000_000_000 })
      expect(history.events.at(-1)).toMatchObject({
        seq: 103, turn: 26, time: 1_700_001_000_000, anchor: 'answer', blocks: [{ type: 'text', text: 'writing' }],
      })
      expect(JSON.stringify(history)).not.toContain('private')
      const tail = await peer.readHiveHistory('chat', cwd, 2)
      expect(tail).toMatchObject({ hasEarlier: true, seq: 103, turn: 26 })
      expect(tail.events.slice(-3)).toEqual(history.events.slice(-3))
      expect(tail.events.filter(event => event.anchor)).toHaveLength(2)
      expect(calls).not.toContain('thread/resume')
    })
  })

  it('checks the current catalog for non-project chats and masks read-only home history', async () => {
    await withPeer(async () => ({ data: [] }), async (peer, calls) => {
      await expect(peer.readHiveHistory('unknown')).rejects.toMatchObject({ code: 'CODEX_THREAD_NOT_ALLOWED' })
      expect(calls).not.toContain('thread/turns/list')
      await expect(peer.readHiveHistory('legacy', '~')).resolves.toMatchObject({ historyOnly: true, cwd: '~' })
      await expect(peer.readHiveHistory('scratch')).resolves.toMatchObject({ cwd: scratch.cwd })
      await expect(peer.readHiveHistory('scratch', cwd)).rejects.toThrow('history-mismatch')
      expect(calls).not.toContain('thread/resume')
    })
  })

  it('preserves a newly accepted turn and buffered frames when observing before persistence', async () => {
    await withPeer(async () => ({ data: [{ id: 'old', status: 'completed', items: [prompt('old')] }] }),
      async (peer, _calls, domain) => {
        domain.rebufferOpeningFrames('chat', [{ method: 'turn/started', params: { turnId: 'new' } }], false)
        domain.owners.set('chat', { connectionId: 'other', peerDeviceId: 'desktop', turnId: 'new' })
        await expect(peer.readHiveHistory('chat')).resolves.toMatchObject({ activeTurnId: 'new' })
        await expect(peer.readHiveHistory('chat', cwd, undefined, true)).resolves.toMatchObject({ activeTurnId: 'new' })
        expect(domain.frames.get('chat')?.frames).toHaveLength(1)
      })
  })

  it('removes only settled replay frames from before a writer read, never while observing', async () => {
    const frame = (turnId: string) => ({ method: 'turn/completed', params: { turnId } })
    let duringRead = () => {}
    await withPeer(async () => {
      duringRead()
      return { data: [{ id: 'old', status: 'completed', items: [reply('done')] }] }
    }, async (peer, _calls, domain) => {
      domain.rebufferOpeningFrames('chat', [frame('old')], false)
      await peer.readHiveHistory('chat')
      expect(domain.frames.get('chat')?.frames).toHaveLength(1)
      domain.rebufferOpeningFrames('legacy', [frame('old')], false)
      await peer.readHiveHistory('legacy', '~', undefined, true)
      expect(domain.frames.get('legacy')?.frames).toHaveLength(1)
      duringRead = () => domain.rebufferOpeningFrames('chat', [frame('new')], false)
      await peer.readHiveHistory('chat', cwd, undefined, true)
      expect(domain.frames.get('chat')?.frames).toMatchObject([frame('new')])
    })
  })

  it('does not deliver late history after the requesting peer closes', async () => {
    let release!: () => void
    let started!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const waiting = new Promise<void>(resolve => { started = resolve })
    await withPeer(async () => {
      started()
      await gate
      return { data: [] }
    }, async peer => {
      const pending = peer.readHiveHistory('chat')
      await waiting
      await peer.closeAll()
      release()
      await expect(pending).rejects.toMatchObject({ code: 'CODEX_CONNECTION_CLOSED' })
    })
  })

  it('filters only a complete silent automation answer, preserving user and quoted examples', () => {
    const control = '<heartbeat>\n<automation_id>01234567-89ab-cdef-0123-456789abcdef</automation_id>\n'
      + '<decision>DONT_NOTIFY</decision>\n<message>all clear\nno update</message>\n</heartbeat>'
    const items = [
      prompt(control), reply('  ' + control + '\n'), reply('quoted ' + control), reply('~~~\n' + control + '\n~~~'),
      reply(control.replace('DONT_NOTIFY', 'NOTIFY')), reply(control.replace('01234567', 'not-an-id')),
      { ...reply(control), phase: 'commentary' }, { ...reply(control), delivery: 'async' }, reply('end'),
    ]
    const result = goCodexThreadHistory({ ...project, turns: [{ id: 't', items }] }, 'chat')
    expect(result.events.filter(e => e.anchor).map(e => e.anchor)).toEqual([
      'history-t-0', 'history-t-2', 'history-t-3', 'history-t-4', 'history-t-5', 'history-t-8',
    ])
    expect(result.events[1]?.text).toBe(control)
  })

  it('keeps a native archive read-only even when the supplied key has no archive marker', () => {
    const result = goCodexThreadHistory({ ...project, archived: true, turns: [{ id: 't', items: [reply('old')] }] }, 'chat')
    expect(result).toMatchObject({ historyOnly: true, cwd: '~' })
  })

  it('bounds visible events and UTF-8 bytes without renumbering the tail', () => {
    const items = Array.from({ length: 1100 }, (_, i) => reply('answer ' + i))
    const result = goCodexThreadHistory({ ...project, turns: [{ id: 't', items }] }, 'chat')
    expect(result).toMatchObject({ seq: 1102, hasEarlier: true })
    expect(result.events).toHaveLength(1000)
    expect(result.events[0]?.seq).toBe(103)
    const wide = reply('\u4e2d'.repeat(140_000))
    const bytes = goCodexThreadHistory({ ...project, turns: [{ items: [wide, wide] }] }, 'chat')
    expect(bytes.hasEarlier).toBe(true)
    expect(bytes.events[0]?.seq).toBe(3)
    expect(Buffer.byteLength(JSON.stringify(bytes.events))).toBeLessThanOrEqual(768 * 1024)
    const oversized = { ...project, turns: [{ items: [reply('a'.repeat(768 * 1024))] }] }
    expect(() => goCodexThreadHistory(oversized, 'chat')).toThrow('history-too-large')
  })
})
