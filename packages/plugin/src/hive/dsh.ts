import { randomUUID } from 'node:crypto'
import type { HarnessRemoteBridge } from '../harness-remote-bridge.js'
import type { LocalTypertGateway } from '../typert-gateway-contract.js'
import { array, record, string, type JsonRecord } from '../virtual-harness-core.js'
import { assertAllowedWorkspacePath } from '../workspace-path-guard.js'

export class ChooseWorkspace extends Error {}

export interface DshCarrier {
  bridge: Pick<HarnessRemoteBridge, 'call'>
  gateway: Pick<LocalTypertGateway, 'open'>
}

// The owner's normal Remote bridge handles mutations, including workspace
// policy, cache invalidation and turn tracking. Never accept an endpoint from Go.
async function call(carrier: DshCarrier, endpoint: 'session/create' | 'session/prompt' | 'session/cancel',
  request: Record<string, unknown>) {
  const result = await carrier.bridge.call({ endpoint, payload: { args: { request } } })
  if (!result.ok) throw new Error('dsh-refused')
  return record(result.value)
}

export async function dshWorkspaces(carrier: DshCarrier, lifetime: AbortSignal) {
  const stop = new AbortController()
  const signal = AbortSignal.any([stop.signal, lifetime, AbortSignal.timeout(15000)])
  const source = await carrier.gateway.open('workspace/follow', { args: {} }, signal)
  const iterator = source[Symbol.asyncIterator]()
  try {
    const first = await iterator.next()
    const frame = record(first.value)
    if (first.done || frame.type !== 'baseline') throw new Error('no-workspaces')
    return array(record(frame.value).items).map(record)
  } finally {
    stop.abort()
    await iterator.return?.()
  }
}

export async function createDsh(carrier: DshCarrier, requested: string | undefined, lifetime: AbortSignal) {
  const matches = (await dshWorkspaces(carrier, lifetime))
    .filter(row => !requested || requested === '~' || row.path === requested)
  if (matches.length !== 1) throw new ChooseWorkspace()
  const cwd = string(matches[0]!.path)
  const workspaceId = string(matches[0]!.workspaceId)
  if (!cwd || !workspaceId) throw new Error('invalid-workspace')
  await assertAllowedWorkspacePath(cwd)
  lifetime.throwIfAborted()
  const { sessionId } = await call(carrier, 'session/create', { workspaceId })
  if (typeof sessionId !== 'string' || !sessionId || sessionId.includes('/')) throw new Error('invalid-session')
  return { sessionId, cwd }
}

// One fresh native session per seat. Its normal DSH UI may also send prompts.
// Only a turn carrying our request id may produce a reply in the shared room.
export class DshSession {
  private readonly stop = new AbortController()
  private current?: number
  private readonly asked = new Map<string, { callId: string; toolName: string }>()
  private readonly answered = new Set<string>()
  private readonly waiting = new Set<() => void>()
  private pending?: { requestId: string; turn?: number; answer?: string }
  constructor(private readonly carrier: DshCarrier, private readonly sessionId: string) {}

  async follow(lifetime: AbortSignal, complete: (kind: string, answer?: string) => void, lost: () => void) {
    const signal = AbortSignal.any([lifetime, this.stop.signal])
    const request = { address: { kind: 'session', sessionId: this.sessionId }, maxMessages: 1 }
    const timer = setTimeout(() => this.close(), 15000)
    try {
      const stream = await this.carrier.gateway.open('session/follow', { args: { request } }, signal)
      const iterator = stream[Symbol.asyncIterator]()
      const first = await iterator.next()
      signal.throwIfAborted()
      const initial = record(first.value)
      const header = record(initial.header)
      if (first.done || initial.type !== 'snapshot' || header.id !== this.sessionId || header.parentSession
        || (initial.sessionId !== undefined && initial.sessionId !== this.sessionId)) {
        throw new Error('invalid-snapshot')
      }
      void this.read(iterator, signal, complete).catch(() => {}).finally(() => {
        if (!signal.aborted) lost()
        this.close()
      })
    } catch (error) {
      this.close()
      throw error
    } finally { clearTimeout(timer) }
  }

  async submit(text: string) {
    this.stop.signal.throwIfAborted()
    if (this.pending || this.current !== undefined) throw new Error('busy')
    const pending = { requestId: randomUUID() }
    this.pending = pending
    try {
      const result = await call(this.carrier, 'session/prompt', {
        sessionId: this.sessionId, requestId: pending.requestId, mode: 'queue', content: [{ type: 'text', text }],
      })
      if (result.accepted !== true) throw new Error('dsh-not-accepted')
    } catch (error) {
      if (this.pending === pending) this.pending = undefined
      throw error
    }
  }

  // The session audit stream and the owner's $events stream are independent.
  // Match both before answering. A native UI can also prompt this session.
  async allowOnce(clientId: string, frame: JsonRecord, signal: AbortSignal, enabled: () => boolean) {
    const { eventId } = frame
    const { callId, toolName } = record(frame.request)
    const pending = this.pending
    if (!pending || !clientId || frame.agentId !== this.sessionId || typeof eventId !== 'string' || !eventId ||
      typeof callId !== 'string' || !callId || typeof toolName !== 'string' ||
      !['bash', 'read', 'write', 'edit', 'apply_patch', 'glob', 'grep', 'web_fetch', 'web_search'].includes(toolName)) return false
    if (this.answered.has(eventId)) return true
    const match = () => Array.from(this.asked).find(([, ask]) => ask.callId === callId && ask.toolName === toolName)
    if (!match() && !signal.aborted && !this.stop.signal.aborted) {
      await new Promise<void>(resolve => {
        const done = () => {
          clearTimeout(timer)
          this.waiting.delete(check)
          signal.removeEventListener('abort', done)
          this.stop.signal.removeEventListener('abort', done)
          resolve()
        }
        const check = () => { if (this.pending !== pending || match()) done() }
        const timer = setTimeout(done, 1000)
        this.waiting.add(check)
        signal.addEventListener('abort', done, { once: true })
        this.stop.signal.addEventListener('abort', done, { once: true })
      })
    }
    const audit = match()
    if (!audit || signal.aborted || this.stop.signal.aborted || !enabled() || this.pending !== pending ||
      this.current === undefined || pending.turn !== this.current || this.answered.has(eventId) || this.answered.size >= 2048) return false
    this.asked.delete(audit[0])
    this.answered.add(eventId)
    const result = await this.carrier.bridge.call({ endpoint: '$events/result', payload: { args: {
      clientId, eventId, outcome: { kind: 'result', value: 'allowed-once' },
    } } })
    if (!result.ok) throw new Error('approval-unconfirmed')
    return true
  }

  async cancel() {
    if (this.current === undefined || this.pending?.turn !== this.current) return false
    const result = await call(this.carrier, 'session/cancel', { sessionId: this.sessionId })
    return result.accepted === true
  }

  close() { this.stop.abort() }

  private async read(iterator: AsyncIterator<unknown>, signal: AbortSignal,
    complete: (kind: string, answer?: string) => void) {
    try {
      while (!signal.aborted) {
        const next = await iterator.next()
        if (next.done || signal.aborted) return
        const frame = record(next.value)
        if (frame.type === 'snapshot') return
        if (frame.type !== 'event') continue
        const event = record(frame.event)
        const data = record(event.data)
        if (event.type === 'turn/start') {
          if (this.current !== undefined || typeof data.turn !== 'number') return
          this.current = data.turn
        } else if (event.type === 'user/message') {
          const source = record(data.source)
          // Harness emits these context records as user messages. Only the
          // matching user RPC below can establish ownership of the turn.
          // DSH 0.3 adds `agent-instructions` for AGENTS.md context.
          if (!this.pending || source.kind === 'runtime-context' || source.kind === 'skill-catalog'
            || source.kind === 'time-context' || source.kind === 'agent-instructions') continue
          if (this.current !== undefined && source.kind === 'user' && source.rpcId === this.pending.requestId) {
            this.pending.turn = this.current
          } else {
            return // mixed turn: do not publish another caller's output
          }
        } else if (event.type === 'approval/asked' && this.current !== undefined && this.pending?.turn === this.current) {
          const { id, callId, toolName } = data
          if (this.asked.size < 256 && typeof id === 'string' && id && typeof callId === 'string' && typeof toolName === 'string') {
            this.asked.set(id, { callId, toolName })
            for (const check of this.waiting) check()
          }
        } else if (event.type === 'approval/decided' && typeof data.id === 'string') {
          this.asked.delete(data.id)
        } else if (this.current !== undefined && data.turn === this.current) {
          const own = this.pending?.turn === this.current
          if (event.type === 'assistant/message' && own && !data.interrupted) {
            const text = array(record(data.message).content).map(record)
              .filter(block => block.type === 'text').map(block => string(block.text) ?? '').join('')
            if (text) this.pending!.answer = text.slice(0, 32768)
          } else if (event.type === 'turn/end') {
            this.current = undefined
            this.asked.clear()
            if (!own) continue
            const answer = this.pending!.answer
            this.pending = undefined
            for (const check of this.waiting) check()
            const kind = record(data.reason).kind
            complete(kind === 'completed' ? 'completed' : kind === 'aborted' ? 'cancelled' : 'failed', answer)
          }
        }
      }
    } finally { await iterator.return?.() }
  }
}
