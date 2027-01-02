import { isDeepStrictEqual } from 'node:util'
import { record, string, type JsonRecord } from '../virtual-harness-core.js'
import { HiveFeeds, hiveId } from './feed.js'
import type { goCodexHistory } from './history.js'
import type { DesktopActivity } from '../codex/desktop-activity.js'

type History = ReturnType<typeof goCodexHistory>
type Reader = (id: string, cwd?: string, check?: () => void) => Promise<History>
type Revision = (id: string) => Promise<unknown>

export const archivedCodexPrefix = 'archived:'
const maxObservers = 8
const lingerMs = 45_000
const safetyReadMs = 30_000

// Nothing in a follow request may claim a writer, restore permissions or create
// an App Server thread. An observer is scoped to this authenticated Hive only.
interface Observer {
  key: string
  id: string
  feed: string
  instanceId: string
  cwd: string
  title?: string
  readOnly: boolean
  archived: boolean
  earlier: readonly JsonRecord[]
  lastSeq?: number
  signature: string[]
  active?: string
  desktopActivity?: DesktopActivity
  draft?: History['draft']
  turn?: number
  unlisten?: () => void
  lastState: number
  revision?: number
  lastRead: number
  lastReader: number
  quiet: number
  quietReads: number
  readMs: number
  errors: number
  promoting: boolean
  refreshPending?: boolean
  timer?: ReturnType<typeof setTimeout>
  pending?: Promise<void>
}

// Another App Server can keep updatedAt and status unchanged throughout a
// desktop turn. Only a private Go reader probes the actual history sooner.
// Count unchanged full reads, not cheap metadata checks, and budget for the
// cost of fetching and comparing a long transcript (including the prefix).
function ownerReadDelay(row: Observer, writing: boolean, newRevision = false) {
  const cost = Math.min(12_000, 3 * row.readMs)
  if (newRevision) return cost
  const size = row.earlier.length + row.signature.length
  const floor = size >= 5000 ? (writing ? 3000 : 10_000)
    : size >= 1000 || row.earlier.length ? (writing ? 1800 : 5000) : 0
  const cadence = writing || row.quietReads < 3 ? 900 : row.quietReads < 6 ? 1800 : 4000
  return Math.max(cost, floor, cadence)
}

// Only the bounded tail is published to Hive. After that window advances,
// align the previous tail by sequence number and verify every displaced
// event in the private prefix. A correction or unread gap needs a new epoch.
function previousTail(row: Observer, history: History) {
  if (!row.lastRead) return
  const earlier = history.earlierEvents ?? []
  if (earlier.length < row.earlier.length ||
    !row.earlier.every((event, i) => isDeepStrictEqual(event, earlier[i]))) return
  if (earlier.length === row.earlier.length) return row.signature
  const moved = earlier.length - row.earlier.length
  const overlap = row.signature.length - moved
  // Native text projections can skip tool events, so seq need not be dense.
  const first = history.events[0]?.seq
  if (overlap < 0 || row.lastSeq === undefined || typeof first !== 'number') return
  if (overlap ? history.events[overlap - 1]?.seq !== row.lastSeq : first <= row.lastSeq) return
  for (let i = 0; i < moved; i++) {
    if (JSON.stringify(earlier[row.earlier.length + i]) !== row.signature[i]) return
  }
  return row.signature.slice(moved)
}

// A separate App Server can report the current desktop turn as ended on
// every read, inserting more canonical replies immediately before the same
// end marker. Append the new messages and move the keyed closing boundary
// instead of resetting a scrolling reader. Any real correction still resets.
function lateDesktopReplies(row: Observer, history: History, signature: string[], previous: string[]) {
  const offset = previous.length - 1
  const end = history.events.at(-1)
  const kind = record(end?.reason).kind
  if (offset < 0 || row.signature.length < 2 || signature.length <= previous.length || row.active || history.activeTurnId
    || end?.type !== 'turn.end' || (kind !== 'completed' && kind !== 'cancelled')
    || typeof end.seq !== 'number' || typeof end.turn !== 'number') return
  const inserted = history.events.slice(offset, -1)
  const oldSeq = end.seq - inserted.length
  if (JSON.stringify({ ...end, seq: oldSeq }) !== previous[offset]
    || !inserted.every((event, i) => event.type === 'assistant.message' && event.canonical === true
      && event.turn === end.turn && event.seq === oldSeq + i)
    || !previous.every((value, i) => i === offset || value === signature[i])) return
  return [...inserted, end]
}

function view(row: Observer) {
  // A desktop-owned turn has no interrupt/approval target on this connection.
  return { key: row.key, backendId: 'codex', sessionId: row.id, cwd: row.cwd,
    ...(row.title ? { title: row.title } : {}),
    instanceId: row.instanceId, feed: row.feed, status: row.active ? 'running' : 'idle',
    capabilities: {}, activeTurn: null }
}

export class CodexObservers {
  private readonly rows = new Map<string, Observer>()
  private readonly attaching = new Map<string, Promise<ReturnType<typeof view>>>()
  private closed = false

  constructor(private readonly feeds: HiveFeeds, private readonly read: Reader, private readonly revision: Revision,
    private readonly probe?: (id: string, cwd: string, cursor: DesktopActivity) => Promise<DesktopActivity | undefined>) {}

  has(key: string) { return this.rows.has(key) }

  watchingTurn(key: string) { return !!this.rows.get(key)?.active }

  draft(key: string) {
    const row = this.rows.get(key)
    if (!row?.active || row.promoting || row.readOnly || !row.turn || !row.draft) return
    const prefix = row.draft.read()
    if (prefix) return { ...prefix, turn: row.turn }
  }

  earlier(key: string): readonly unknown[] { return this.rows.get(key)?.earlier ?? [] }

  attach(key: string) {
    const pending = this.attaching.get(key)
    if (pending) return pending
    const work = this.open(key).finally(() => this.attaching.delete(key))
    this.attaching.set(key, work)
    return work
  }

  private async open(key: string) {
    const id = key.slice('codex/'.length)
    if (this.closed || !key.startsWith('codex/') || !id || id.includes('/')) throw new Error('invalid-thread')
    let row = this.rows.get(key)
    if (row?.promoting) throw new Error('busy')
    if (!row && this.rows.size + this.attaching.size >= maxObservers) {
      const unused = [...this.rows.values()].filter(item =>
        !item.promoting && !this.attaching.has(item.key) && !this.feeds.watched(item.feed))
        .sort((a, b) => a.lastReader - b.lastReader)[0]
      if (!unused) throw new Error('observer-limit')
      this.drop(unused.key)
    }
    if (row) {
      clearTimeout(row.timer)
      await row.pending
      if (this.rows.get(key) !== row) throw new Error('stale-observer')
    }
    try {
      // A reattach is an explicit refresh, even when the phone has a cached
      // transcript. Never serve another device's copy or reuse a stale grant.
      const started = Date.now()
      const check = () => {
        if (this.closed || (row && this.rows.get(key) !== row)) throw new Error('closed')
      }
      const history = await this.read(id, row?.cwd, check)
      check()
      const cwd = history.cwd || '~'
      const archived = id.startsWith(archivedCodexPrefix)
      if (!row) {
        const instanceId = 'codex/' + hiveId()
        row = { id, key, cwd, archived, readOnly: archived || !!history.historyOnly || cwd === '~',
          feed: this.feeds.id + '/s/' + instanceId, instanceId, earlier: [], signature: [], lastState: 0, lastRead: 0,
          lastReader: Date.now(), quiet: 0, quietReads: 0, readMs: 0, errors: 0, promoting: false }
        this.rows.set(key, row)
      }
      row.lastReader = Date.now()
      this.apply(row, history, 'attach')
      row.readMs = Math.max(0, Date.now() - started)
      row.errors = row.quiet = row.quietReads = 0
      this.schedule(row, row.desktopActivity ? 400 : 1500)
      this.feeds.allowAttachment(row.feed)
      return view(row)
    } catch (error) {
      if (row) this.drop(row.key)
      throw error
    }
  }

  private apply(row: Observer, history: History, source: 'attach' | 'poll' | 'commit') {
    if ((history.cwd || '~') !== row.cwd || (history.historyOnly && !row.readOnly)) throw new Error('scope-changed')
    // A reader may have opened while the authorised read was awaiting I/O.
    // Re-read once it catches up, even if the thread timestamp did not change.
    if (source !== 'commit' && !this.feeds.drained(row.feed, { reattach: source === 'attach' })) {
      row.refreshPending = true
      return false
    }
    row.refreshPending = false
    const events = history.events
    const signature = events.map(event => JSON.stringify(event))
    const previous = previousTail(row, history)
    const appended = previous && previous.every((value, i) => value === signature[i])
      ? events.slice(previous.length)
      : previous && source === 'poll' ? lateDesktopReplies(row, history, signature, previous) : undefined
    const changed = !appended || appended.length > 0 || history.activeTurnId !== row.active || history.title !== row.title
    row.active = history.activeTurnId
    row.desktopActivity = history.desktopActivity
    row.unlisten?.()
    row.turn = history.turn
    row.draft = !row.readOnly && source !== 'commit' && row.active ? history.draft : undefined
    row.unlisten = row.draft?.listen(() => this.feeds.wakeOwner(row.feed))
    if (row.draft) this.feeds.wakeOwner(row.feed)
    row.title = history.title
    if (changed) {
      row.lastState = Date.now()
      const state = { type: 'host.state', ...view(row) }
      if (appended) {
        for (const event of appended) this.feeds.appendObserverEvent(row.feed, event)
        this.feeds.append(row.feed, state, 'state')
      } else this.feeds.replace(row.feed, events, state)
      row.quiet = 0
    }
    row.revision = history.revision ?? row.revision
    row.earlier = history.earlierEvents ?? []
    const lastSeq = events.at(-1)?.seq
    row.lastSeq = typeof lastSeq === 'number' ? lastSeq : undefined
    row.signature = signature
    row.lastRead = Date.now()
    return changed
  }

  private schedule(row: Observer, ms: number) {
    clearTimeout(row.timer)
    if (this.closed || this.rows.get(row.key) !== row || row.promoting) return
    row.timer = setTimeout(() => {
      if (this.attaching.has(row.key)) return
      row.pending = this.poll(row).finally(() => { row.pending = undefined })
    }, ms)
    row.timer.unref?.()
  }

  private async poll(row: Observer) {
    const current = () => !this.closed && this.rows.get(row.key) === row && !row.promoting
    const check = () => { if (!current()) throw new Error('stale-observer') }
    if (!current()) return
    if (!this.feeds.watched(row.feed)) {
      if (Date.now() - row.lastReader >= lingerMs) this.drop(row.key)
      else this.schedule(row, 4000)
      return
    }
    const owner = this.feeds.ownerWatched(row.feed)
    row.lastReader = Date.now()
    // Do not race a slow replay with polling, heartbeats or epoch changes.
    if (!this.feeds.drained(row.feed)) { this.schedule(row, 1000); return }
    // A coalescible state event exercises the conversation feed on idle
    // links. It carries no transcript, commands or synthetic turns.
    if (!row.refreshPending && row.lastReader - row.lastState >= 20_000) {
      this.feeds.append(row.feed, { type: 'host.state', ...view(row) }, 'state')
      row.lastState = row.lastReader
      if (!owner) { this.schedule(row, 1000); return }
    }
    // Archived/home entries cannot be resumed. Do not probe them via thread/read.
    if (row.readOnly && !row.refreshPending) { this.schedule(row, 5000); return }
    // A detached owner must not publish a late accelerated read into a
    // surviving ordinary feed. The next attach always rechecks authorization.
    const canPublish = () => {
      if (!current()) return false
      if (!owner || this.feeds.ownerWatched(row.feed)) return true
      this.schedule(row, 1500)
      return false
    }
    try {
      if (owner && row.desktopActivity && this.probe && !row.refreshPending) {
        const started = Date.now()
        const activity = Date.now() - row.lastRead < safetyReadMs
          ? await this.probe(row.id, row.cwd, row.desktopActivity) : undefined
        if (!canPublish()) return
        if (activity) {
          row.desktopActivity = activity
          row.errors = 0
          this.schedule(row, Math.min(2500, Math.max(400, (Date.now() - started) * 4)))
          return
        }
        row.refreshPending = true
      }
      if (row.refreshPending) {
        const started = Date.now()
        const history = await this.read(row.id, row.cwd, check)
        if (!canPublish()) return
        this.apply(row, history, 'poll')
        row.readMs = Math.max(0, Date.now() - started)
        row.errors = row.quietReads = 0
        this.schedule(row, row.desktopActivity ? 400 : 1500)
        return
      }
      const info = record(record(await this.revision(row.id)).thread)
      if (!canPublish()) return
      if (info.id !== row.id || info.cwd !== row.cwd || info.archived === true) { this.drop(row.key); return }
      const stamp = typeof info.updatedAt === 'number' ? info.updatedAt : undefined
      const writing = record(info.status).type === 'active' || !!row.active
      const age = Date.now() - row.lastRead
      const full = owner
        ? age >= ownerReadDelay(row, writing, stamp !== undefined && stamp !== row.revision)
        : writing || stamp === undefined || stamp !== row.revision || age >= safetyReadMs
      let changed = false
      if (full) {
        const started = Date.now()
        const history = await this.read(row.id, row.cwd, check)
        if (!canPublish()) return
        changed = this.apply(row, history, 'poll')
        row.readMs = Math.max(0, Date.now() - started)
        row.quietReads = changed ? 0 : row.quietReads + 1
        if (row.refreshPending) { this.schedule(row, 1000); return }
        row.revision = history.revision ?? stamp
      }
      row.errors = 0
      if (!changed) row.quiet++
      if (owner) {
        if (row.desktopActivity) { this.schedule(row, 400); return }
        const due = ownerReadDelay(row, writing) - (Date.now() - row.lastRead)
        this.schedule(row, Math.max(750, Math.min(row.quietReads < 3 ? 1500 : 2500, due)))
      } else this.schedule(row, writing || changed ? 1500 : row.quiet < 4 ? 2500 : 6000)
    } catch (error) {
      if (!current()) return
      const code = string(record(error).code)
      if (code === 'CODEX_THREAD_NOT_ALLOWED' || code === 'CODEX_PATH_NOT_ALLOWED' ||
        code === 'CODEX_AUTH_REQUIRED' || code === 'CODEX_CONNECTION_CLOSED' || code === 'CODEX_CLOSED' || ++row.errors >= 4) {
        this.drop(row.key)
      } else this.schedule(row, 1000 * 2 ** row.errors)
    }
  }

  // Only called as a result of an explicit user submit. Pause polling until the
  // normal writer has revalidated the thread and its working directory.
  claim(key: string) {
    const row = this.rows.get(key)
    if (!row || row.promoting || row.readOnly || row.active || this.attaching.has(key)) return
    row.promoting = true
    clearTimeout(row.timer)
    return {
      sessionId: row.id, cwd: row.cwd, feed: row.feed,
      current: () => !this.closed && this.rows.get(key) === row && row.promoting,
      commit: (history: History) => {
        if (this.closed || this.rows.get(key) !== row || !row.promoting) throw new Error('stale-observer')
        this.apply(row, history, 'commit')
        this.rows.delete(key)
      },
      release: () => { row.promoting = false; this.schedule(row, 1500) },
    }
  }

  drop(key: string) {
    const row = this.rows.get(key)
    if (row) {
      this.rows.delete(key)
      row.unlisten?.()
      clearTimeout(row.timer)
      this.feeds.remove(row.feed)
    }
  }

  close() {
    this.closed = true
    for (const key of this.rows.keys()) this.drop(key)
  }
}
