import { record, string, type JsonRecord } from '../virtual-harness-core.js'

// Only already-delivered public text can enter this cache. It never opens
// another stream, changes the writer or handles an approval.
interface Prefix {
  turnId: string
  id: string
  text: string
  at: number
}
export interface DraftSource {
  read(): Pick<Prefix, 'id' | 'text'> | undefined
  listen(wake: () => void): () => void
}

const maxChars = 128 * 1024
const ttlMs = 120_000
const maxThreads = 32
const silent = '<heartbeat>'

function visible(item: JsonRecord) {
  const moderation = record(item.moderation)
  return moderation.moderated !== true &&
    (moderation.display == null || record(moderation.display).mode === 'show')
}

export class CodexDrafts {
  private readonly latest = new Map<string, Prefix>()
  private readonly listeners = new Map<string, Set<() => void>>()
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>()

  private changed(id: string) {
    if (!this.listeners.has(id) || this.timers.has(id)) return
    const timer = setTimeout(() => {
      this.timers.delete(id)
      for (const wake of this.listeners.get(id) ?? []) wake()
    }, 40)
    timer.unref?.()
    this.timers.set(id, timer)
  }

  accept(thread: string, method: string, raw: unknown) {
    const params = record(raw)
    if (params.threadId !== thread) return
    const turnId = string(params.turnId) ?? string(record(params.turn).id)
    const row = this.latest.get(thread)
    if (method === 'thread/closed' || method === 'thread/archived' ||
      (method === 'turn/completed' && row && row.turnId === turnId) ||
      (method === 'turn/started' && row && row.turnId !== turnId)) {
      this.latest.delete(thread)
      return
    }
    if (!turnId) return
    const item = record(params.item)
    if (method === 'item/started' && item.type === 'agentMessage') {
      const id = string(item.id)
      if (row?.turnId === turnId && row.id === id && visible(item)) return
      this.latest.delete(thread)
      if (!id || !visible(item) || (typeof item.text === 'string' && item.text.length > maxChars)) return
      if (this.latest.size >= maxThreads) this.latest.delete(this.latest.keys().next().value!)
      this.latest.set(thread, { turnId, id, text: typeof item.text === 'string' ? item.text : '', at: Date.now() })
      this.changed(thread)
      return
    }
    if (!row || row.turnId !== turnId) return
    if (method === 'item/completed' && item.id === row.id) {
      this.latest.delete(thread)
      return // canonical text comes from the next authorized history read
    }
    if (method !== 'item/agentMessage/delta' || params.itemId !== row.id) return
    if (typeof params.delta !== 'string' || !visible(params) || row.text.length + params.delta.length > maxChars ||
      Date.now() - row.at > ttlMs) {
      this.latest.delete(thread)
      return
    }
    row.text += params.delta
    row.at = Date.now()
    this.changed(thread)
  }

  source(thread: string, turn: string, check: () => void): DraftSource {
    return {
      read: () => {
        check()
        const row = this.latest.get(thread)
        if (!row || row.turnId !== turn || Date.now() - row.at > ttlMs) return
        const text = row.text.trimStart()
        if (!text || silent.startsWith(text) || text.startsWith(silent)) return
        return { id: row.id, text: row.text }
      },
      listen: wake => {
        check()
        const set = this.listeners.get(thread) ?? new Set<() => void>()
        set.add(wake)
        this.listeners.set(thread, set)
        return () => {
          set.delete(wake)
          if (set.size || this.listeners.get(thread) !== set) return
          this.listeners.delete(thread)
          clearTimeout(this.timers.get(thread))
          this.timers.delete(thread)
        }
      },
    }
  }

  clear() {
    this.latest.clear()
    this.listeners.clear()
    for (const timer of this.timers.values()) clearTimeout(timer)
    this.timers.clear()
  }
}

// The stock client appends each delta verbatim. Keep a separate cursor per
// watch, and send the entire available prefix once when reattaching.
export class DraftDelivery {
  private sent?: { id: string; text: string; turn: number }
  private lastCanonical?: string

  project(events: unknown[], draft?: { id: string; text: string; turn: number }): unknown[] {
    const prev = this.sent
    let out = events
    const sealed = prev && events.some(value => {
      const e = record(value)
      return e.type === 'assistant.message' && e.attemptId === prev?.id && e.turn === prev?.turn
    })
    if (sealed) {
      this.sent = undefined
      this.lastCanonical = prev.id
    }
    if (prev && !sealed) {
      const end = events.findIndex(value => {
        const e = record(value)
        return e.type === 'turn.end' && e.turn === prev.turn
      })
      if (end !== -1) {
        out = [...events]
        out.splice(end, 0, { type: 'assistant.attempt.end', attemptId: prev.id, turn: prev.turn, outcome: 'cancelled' })
        this.sent = undefined
      }
    }
    if (!draft || !draft.text || draft.id === this.lastCanonical || events.some(value => {
      const e = record(value)
      return e.turn === draft.turn && (e.type === 'turn.end' || e.type === 'assistant.message' && e.attemptId === draft.id)
    })) return out
    const active = this.sent
    // If another item raced the history read, wait for canonical alignment.
    if (active && (active.id !== draft.id || active.turn !== draft.turn || !draft.text.startsWith(active.text))) return out
    const text = draft.text.slice(active?.text.length ?? 0)
    if (!text) return out
    const base = { turn: draft.turn, attemptId: draft.id }
    this.sent = draft
    return [...out,
      ...(active ? [] : [{ type: 'assistant.attempt.start', ...base, step: 1 }]),
      { type: 'assistant.delta', ...base, index: 0, delta: { kind: 'text', text } }]
  }
}
