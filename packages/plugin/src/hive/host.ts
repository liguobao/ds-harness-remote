import { randomUUID } from 'node:crypto'
import { MAX_SECURE_MESSAGE_BYTES } from '@ds-harness-remote/protocol'
import { NotLive } from './not-live.js'
import type { AgentAcpFrameData, AgentAcpStreamClosedData, CodexAppFrameData, CodexAppStreamClosedData } from '@ds-harness-remote/protocol'
import { acpBackendLabel } from '../acp/virtual-catalog.js'
import type { SafeLogger } from '../logging.js'
import { array, record, string, type JsonRecord } from '../virtual-harness-core.js'
import { CODEX_HISTORY_PAGE_MAX_MESSAGES } from '../codex/virtual-values.js'
import { goAcpHistory, goCodexHistory, restorePromptIds } from './history.js'
import { HiveFeeds } from './feed.js'
import { ChooseWorkspace, dshWorkspaces, type DshCarrier } from './dsh.js'
import { acceptsMode, bypass, confirmedCodexMode, type DirectMode } from './modes.js'
import { Room, maxRoomMembers, type Guest } from './room.js'
import { GuestRooms, guestWorkspace, type VisitingSeat } from './guest.js'
import type { HiveChange } from './settings.js'

import { DraftDelivery } from '../codex/visible-drafts.js'
import { archivedCodexPrefix, CodexObservers } from './codex-observers.js'
import { CodexSubmissions, SubmissionUnknown, type Submission } from './codex-submissions.js'
import {
  hiveEnvelope,
  hiveKey,
  hiveSubscription,
  ModelChangeRefused,
  ModeUnavailable,
  ownerSubscription,
  rejectedRequest,
  RoomLimit,
  Session,
  type AcpPeer,
  type Agent,
  type Claim,
  type HiveRequest,
  type OpenTarget,
  type Peer,
  type RoomSeatChangeRequest,
} from './host-session.js'
import { openHiveSession, type SessionOpenContext } from './host-session-open.js'
import { dispatchHiveRequest, type DispatchContext } from './host-dispatch.js'

// Bound individual frames, not the transcript. A single larger event travels
// alone. The sender awaits the carrier between pages and observes cancellation.
function *ownerPages(prefix: readonly unknown[], tail: readonly unknown[], pageBytes: number) {
  const first = record(tail[0]).seq
  let page: unknown[] = []
  let bytes = 0
  for (const events of [prefix, tail]) {
    for (const event of events) {
      if (events === prefix && typeof first === 'number') {
        const seq = record(event).seq
        if (typeof seq !== 'number' || seq >= first) continue
      }
      const size = Buffer.byteLength(JSON.stringify(event)) + 1
      if (page.length && bytes + size > pageBytes) {
        yield page
        bytes = 0
        page = []
      }
      page.push(event)
      bytes += size
    }
  }
  yield page
}

export { NotLive } from './not-live.js'

// All seats use this authenticated connection's own Gateway or backend peers.
export class HiveHost {
  private readonly feeds: HiveFeeds
  private readonly guests: GuestRooms
  private observers: CodexObservers
  private readonly deletedRooms = new Set<string>()
  private readonly changingRooms = new Set<string>()
  private readonly rooms = new Map<string, Room>()
  private readonly sessions = new Map<string, Session>()
  private readonly streams = new Map<string, Session>()
  private readonly modelMenus = new Map<string, unknown>()
  private readonly lifetime = new AbortController()
  private opening = false
  private closed = false
  constructor(
    private readonly peer: Peer,
    private readonly available: () => boolean,
    private readonly acp?: AcpPeer,
    private readonly backends: () => string[] = () => [],
    private readonly dsh?: DshCarrier,
    private readonly codexRoots: () => Promise<string[]> = async () => [],
    private readonly submissions = new CodexSubmissions(),
    private readonly peerDeviceId = 'local',
    private goOwnerWatch = false,
  ) {
    this.feeds = new HiveFeeds(
      (room, host) => this.rooms.get(room)?.invited(host) ?? this.guests.follows(room, host),
      (room, host, body) => {
        const local = this.rooms.get(room)
        if (local) local.receive(host, body)
        else this.guests.receive(room, host, body)
      },
      (room, host, joined, deleted) => {
        if (!this.rooms.has(room)) this.guests.index(room, host, joined, deleted)
      },
      host => this.guests.disconnected(host),
    )
    this.guests = new GuestRooms(this.feeds, (seat, text) => this.visit(seat, text))
    this.feeds.setGoOwnerWatch(goOwnerWatch)
    this.observers = this.createObservers()
  }

  private createObservers(): CodexObservers {
    return new CodexObservers(this.feeds,
      (id, cwd, check) => this.codexHistory(id, cwd, undefined, false, false, check),
      threadId => this.peer.hiveRevision?.(threadId) ?? this.peer.call({ method: 'thread/read', params: { threadId, includeTurns: false } }),
      this.peer.probeHiveDesktop?.bind(this.peer))
  }

  private async guestRoots(agent: Agent) {
    if (agent.id === 'codex') return this.codexRoots()
    const rows = agent.acp
      ? array(await this.acp!.call({ method: 'dsh/workspaceList', params: { backend: agent.acp } })).map(record)
      : await dshWorkspaces(this.dsh!, this.lifetime.signal)
    return rows.flatMap(row => string(row.path) ?? [])
  }

  private async visit(seat: VisitingSeat, text: string) {
    let session = Array.from(this.sessions.values()).find(s => s.visitor === seat)
    if (!session) {
      if (this.occupied() >= maxRoomMembers) throw new RoomLimit()
      const pending = seat.pending
      const agent = this.agent(seat.agent)
      const cwd = guestWorkspace(await this.guestRoots(agent), seat.cwd)
      if (pending !== seat.pending || this.closed) return
      const created = await this.open(agent, { kind: 'create', cwd }, undefined, true)
      if (pending !== seat.pending || this.closed || !this.streams.has(created.streamId) || created.cwd !== cwd ||
        created.mode === 'full-access' || created.syntheticBypass || this.occupied() >= maxRoomMembers) {
        await this.releaseMember(created)
        throw new Error('seat-unavailable')
      }
      created.visitor = seat
      created.seat = seat.id
      seat.release = () => { void this.releaseMember(created) }
      this.sessions.set(created.key, created)
      session = created
    }
    if (session.mode === 'full-access' || session.syntheticBypass) throw new ModeUnavailable()
    const result = await this.dispatch({ op: 'submit', key: session.key, input: { text, clientMessageId: randomUUID() } }, seat)
    if (!record(result).accepted) throw new Error('not-accepted')
  }

  private occupied() {
    return Array.from(this.sessions.values()).filter(s => s.room || s.visitor).length
  }

  settingsRooms() {
    return Array.from(this.rooms.values(), room => room.settingsView())
  }

  applySettingsChange(target: HiveChange): Promise<unknown> | undefined {
    const room = this.rooms.get(target.room)
    if (!room?.matches(target)) return
    if (target.kind === 'mode') {
      const member = room.settingsView().members.find(item => item.seat === target.seat)
      const option = member?.options.find(item => item.id === target.mode)
      if (!option || (member?.mode ?? null) !== target.previous) return
      return this.dispatch({ op: 'room-seat-mode', room: target.room, seat: target.seat, mode: option.id })
    }
    return this.dispatch(target.kind === 'room'
      ? { op: 'room-delete', room: target.room }
      : { op: 'room-seat-remove', room: target.room, seat: target.seat })
  }

  private agents(): Agent[] {
    const agents: Agent[] = this.available() ? [{ id: 'codex', label: 'Codex' }] : []
    if (this.dsh) agents.unshift({ id: 'dsh', label: 'DSH' })
    if (this.acp) for (const acp of this.backends()) {
      agents.push({ id: acp === 'claude' ? acp : 'acp:' + acp, label: acpBackendLabel(acp), acp })
    }
    return agents
  }

  private agent(id: string) {
    const agent = this.agents().find(a => a.id === id)
    if (!agent) throw new Error('unavailable')
    return agent
  }

  async consumeDshApproval(clientId: string, frame: JsonRecord, signal: AbortSignal): Promise<boolean> {
    if (this.closed || frame.type !== 'waterfall' || frame.event !== 'approval/request' || typeof frame.agentId !== 'string') return false
    const session = this.sessions.get('dsh/' + frame.agentId)
    if (!session?.native || !session.syntheticBypass || !session.busy) return false
    const generation = session.bypassGeneration
    const previous = session.dshApproval
    const approval = this.resolveDshApproval(session, generation, previous, clientId, frame, signal)
    session.dshApproval = approval
    try { return await approval } finally {
      if (session.dshApproval === approval) session.dshApproval = undefined
    }
  }

  private async resolveDshApproval(session: Session, generation: number, previous: Promise<boolean> | undefined,
    clientId: string, frame: JsonRecord, signal: AbortSignal) {
    if (previous) await previous
    if (generation !== session.bypassGeneration || !session.syntheticBypass || this.closed) return false
    try {
      return await session.native!.allowOnce(clientId, frame, signal, () =>
        !this.closed && generation === session.bypassGeneration && session.syntheticBypass && this.sessions.get(session.key) === session)
    } catch {
      if (!this.closed && this.sessions.get(session.key) === session && session.syntheticBypass) {
        this.changeBypass(session, false)
        session.room?.recordMode(session)
      }
      return false
    }
  }

  consumeAcp(data: AgentAcpFrameData | AgentAcpStreamClosedData): boolean {
    // ACP uses session-scoped frame ids and the original stream id on close.
    const session = this.streams.get(data.streamId)
    if (!session?.agent.acp) return false
    if ('frame' in data) {
      const pending = session.approvals.size
      const busy = session.busy
      const mode = session.mode
      session.acpFrame(data.frame.method, record(data.frame.params))
      if (session.syntheticBypass && !session.canBypass) {
        this.changeBypass(session, false)
        return true
      }
      if (mode !== session.mode && session.modeChange === 'idle') session.room?.recordMode(session)
      if (session.syntheticBypass && session.eligible.size) void this.settleTools(session)
      if (mode !== session.mode || busy !== session.busy || pending !== session.approvals.size) this.publish()
    } else this.forget(session)
    return true
  }

  private publish() {
    const sessions = Array.from(this.sessions.values(), s => ({
      key: s.key, cwd: s.cwd, mode: s.mode, syntheticBypass: s.syntheticBypass, busy: s.busy, room: s.room?.id ?? s.visitor?.room, seat: s.seat, agent: s.agent.id, label: s.agent.label,
      waiting: s.approvals.size > 0, asks: Array.from(s.approvals.values()),
    }))
    const here = { id: this.feeds.id, name: 'Remote', agents: this.agents() }
    this.feeds.append(this.feeds.id + '/hive', { here: { ...here, sessions } }, 'here', { here: { ...here, sessions: [] } })
  }

  // The transport checks capacity immediately before publishing. If other
  // downloads hold both slots, use the existing inline protocol for this
  // private snapshot without restarting the watch or re-reading history.
  inlineSnapshot(value: unknown) {
    const snapshot = record(value)
    if (!this.directGo || !Array.isArray(snapshot.events) || !string(snapshot.key) || !string(snapshot.instanceId)) return
    const pages = ownerPages([], snapshot.events, MAX_SECURE_MESSAGE_BYTES - 256 * 1024)
    const signal = this.ownerLifetime.signal
    return (function *() {
      let first = true
      for (const events of pages) {
        if (signal.aborted) return
        yield first ? { ...snapshot, events }
          : { op: 'events', events, activeTurn: snapshot.activeTurn, instanceId: snapshot.instanceId }
        first = false
      }
    })()
  }

  private ownerLifetime = new AbortController()

  setGoOwnerWatch(enabled: boolean) {
    if (this.closed || enabled === this.goOwnerWatch) return
    this.goOwnerWatch = enabled
    this.feeds.setGoOwnerWatch(enabled)
    if (!enabled) {
      this.ownerLifetime.abort()
      this.observers.close()
    } else if (this.feeds.directRole() !== 'restricted') {
      this.ownerLifetime = new AbortController()
      this.observers = this.createObservers()
    }
  }

  private get directGo() {
    // A reconnect can restore watch({key}) without repeating the protocol
    // probe. The permission comes from the paired RPC, never a node id.
    return this.goOwnerWatch && !!this.peerDeviceId
      && this.peerDeviceId !== 'local' && !this.ownerLifetime.signal.aborted && this.feeds.directRole() !== 'restricted'
  }

  // Only the opt-in compatibility mode negotiates Go's native per-session protocol, on
  // the authenticated owner RPC. Guest frames cannot create this iterator.
  pairedWatch(payload: unknown, signal: AbortSignal, logger?: SafeLogger,
    mode?: () => string | undefined, transferFrames = false): AsyncIterable<unknown> {
    if (!this.directGo) {
      return this.watch(payload, signal)
    }
    const owner = ownerSubscription.safeParse(payload)
    if (owner.success) {
      const key = owner.data.args.request.key
      return this.ownerWatch(key, AbortSignal.any([signal, this.lifetime.signal, this.ownerLifetime.signal]), logger, mode, transferFrames)
    }
    const { hiveOnly } = hiveSubscription.parse(payload).args.request
    if (hiveOnly) return this.watch(payload, signal)
    logger?.info('Go chat channel negotiated')
    // No top-level node: the stock client cancels the probe and uses
    // watch({key}). No private feeds are ever granted to a Hive neighbour.
    return (async function *() {
      // Queue the stream-open reply before the probe can end.
      await new Promise<void>(resolve => setImmediate(resolve))
      if (!signal.aborted) yield { v: 0 }
    })()
  }

  private async *ownerWatch(key: string, signal: AbortSignal, logger?: SafeLogger, mode?: () => string | undefined, transferFrames = false) {
    // Let stream.open enqueue its small ACK before a warm snapshot, including
    // when no App Server round trip is needed for an already open writer.
    const started = Date.now()
    await new Promise<void>(resolve => setImmediate(resolve))
    if (signal.aborted || !this.directGo) return
    const view = record(await this.dispatch({ op: 'attach', key, feed: true }))
    const initial = this.sessions.get(key)
    if (signal.aborted || !this.directGo) return
    if (view.key !== key || typeof view.feed !== 'string' || initial?.visitor || initial?.room
      || (!initial && !this.observers.has(key))) throw new NotLive()
    const readMs = Date.now() - started
    logger?.info('Go chat snapshot ready', { readMs, relay: mode?.() === 'Relay' })
    let first = true
    let title = string(view.title)
    let turnState: string | undefined
    let modeState: string | undefined
    let drafts = !initial && key.startsWith('codex/') ? new DraftDelivery() : undefined
    for await (const change of this.feeds.ownerEvents(view.feed, signal)) {
      if (signal.aborted || change.reset) return // Go reattaches on stream loss.
      if (change.closed) {
        if (!first) yield { op: 'closed', reason: 'ended' }
        return
      }
      // Promotion deliberately retains the feed. A writer now owns its
      // deltas, including turn status, so stop projecting observer drafts.
      const session = this.sessions.get(key)
      if (session && (session.feed !== view.feed || session.visitor || session.room)) return
      if (session) drafts = undefined
      const status = record(change.state)
      const current = { ...view, ...status }
      const prefix = first ? session?.replay ?? this.observers.earlier(key) : []
      const snapshot = first
      const nextTitle = string(current.title)
      // Stock Go rebuilds and saves the whole transcript even for an empty
      // delta. Omit redundant idle state ticks but keep actual turn changes.
      const nextState = JSON.stringify([current.instanceId, current.activeTurn, current.status])
      let delivered = drafts ? drafts.project(change.events, this.observers.draft(key)) : change.events
      // Go consumes capabilities on the first frame only. Project later
      // native mode changes as the same event it accepts for a local bypass.
      const capabilities = record(current.capabilities)
      const modeId = string(record(capabilities.modes).current)
      const synthetic = capabilities.syntheticBypass === true
      const nextMode = JSON.stringify([modeId, synthetic])
      if (!snapshot && modeId && modeState !== nextMode && !delivered.some(event => {
        const row = record(event)
        return row.type === 'mode.changed' && row.modeId === modeId && row.synthetic === synthetic
      })) delivered = [...delivered, { type: 'mode.changed', modeId, synthetic }]
      modeState = nextMode
      if (!snapshot && !delivered.length && title === nextTitle && nextState === turnState) continue
      const stateChanged = nextState !== turnState
      turnState = nextState
      if (!first && nextTitle && nextTitle !== title) {
        yield { op: 'events', activeTurn: current.activeTurn, instanceId: current.instanceId,
          events: [{ type: 'session.title', title: nextTitle }] }
      }
      title = nextTitle
      let count = 0
      let pages = 0
      // Only the first logical frame populates the stock client's static
      // history. Subsequent frames animate on first scroll into view. Let
      // the wire layer fragment the snapshot and use its negotiated transfer
      // mechanism for larger histories. Additional pages are never dropped.
      const relay = mode?.() === 'Relay'
      const budget = snapshot
        ? transferFrames ? (relay ? 8 : 16) * 1024 * 1024 : MAX_SECURE_MESSAGE_BYTES - 256 * 1024
        : (relay ? 12 : 48) * 1024
      // Stock Go's transcript consumes inner status events. Keep a desktop
      // writer observational: never advertise an interrupt or approval target.
      const tail = !session && stateChanged && current.status === 'running'
        ? [...delivered, { type: 'session.status', status: 'running' }] : delivered
      for (const events of ownerPages(prefix, tail, budget)) {
        pages++
        if (signal.aborted || !this.directGo) return
        count += events.length
        if (first) {
          first = false
          yield { ...current, events }
          logger?.info('Go chat first page sent', { readMs, elapsedMs: Date.now() - started, count })
        } else {
          yield { op: 'events', events, activeTurn: current.activeTurn, instanceId: current.instanceId }
        }
      }
      if (snapshot && !signal.aborted) logger?.info('Go chat snapshot sent', { count, pages, readMs, elapsedMs: Date.now() - started })
    }
  }

  watch(payload: unknown, signal: AbortSignal) {
    const { node, hiveOnly } = hiveSubscription.parse(payload).args.request
    const stream = this.feeds.watch(node, signal, { hiveOnly: hiveOnly === true })
    if (this.feeds.directRole(node) === 'restricted') {
      this.ownerLifetime.abort()
      this.observers.close()
    }
    this.publish()
    return stream
  }

  consume(data: CodexAppFrameData | CodexAppStreamClosedData): boolean {
    const session = this.streams.get(data.streamId)
    if (!session || session.native || session.agent.acp) return false
    if ('frame' in data) {
      const pending = session.approvals.size
      const busy = session.busy
      const mode = session.mode
      session.frame(data.frame.method, record(data.frame.params))
      if (busy && !session.busy && session.submission) {
        this.submissions.complete(session.key, session.submission)
        session.submission = undefined
      }
      if (session.mode !== mode || session.busy !== busy || pending !== session.approvals.size) this.publish()
    } else this.forget(session)
    return true
  }

  private forget(session: Session) {
    session.room?.disconnected(session)
    if (session.visitor) {
      session.visitor.ended(false)
      session.visitor.release = undefined
      session.visitor = undefined
    }
    session.syntheticBypass = false
    session.bypassGeneration++
    if (this.sessions.get(session.key) === session) this.sessions.delete(session.key)
    this.streams.delete(session.streamId)
    if (session.agent.acp && this.streams.get('session:' + session.sessionId) === session) {
      this.streams.delete('session:' + session.sessionId)
    }
    this.feeds.remove(session.feed)
    this.publish()
  }

  private changeBypass(session: Session, enabled: boolean) {
    if (session.syntheticBypass !== enabled) session.bypassGeneration++
    session.syntheticBypass = enabled
    session.emit('mode.changed', { modeId: session.mode, synthetic: enabled })
    session.state()
    this.publish()
  }

  private async settleTools(session: Session) {
    if (session.settling) return session.settling
    const drain = this.drainTools(session)
    session.settling = drain
    try { await drain } finally {
      session.settling = undefined
      if (session.syntheticBypass && session.busy && session.eligible.size && this.sessions.get(session.key) === session) {
        await this.settleTools(session)
      }
    }
  }

  private async drainTools(session: Session) {
    for (const handle of session.eligible) {
      if (!session.syntheticBypass || this.closed || this.sessions.get(session.key) !== session || !session.busy) break
      try {
        await this.answer(session, handle, true, true)
      } catch {
        if (!this.closed && this.sessions.get(session.key) === session && session.syntheticBypass) {
          this.changeBypass(session, false)
          session.room?.recordMode(session)
        }
        break
      }
    }
  }

  // Consume before awaiting the peer. Only a confirmed automatic answer can
  // acknowledge Go's follow-up Allow once without sending another decision.
  private async answer(session: Session, requestHandle: string, allow: boolean, automatic = false) {
    const ask = session.approvals.get(requestHandle)
    if (!ask?.options.some(option => option.id === (allow ? 'allow-once' : 'reject'))) throw new Error('unknown-approval')
    session.approvals.delete(requestHandle)
    session.eligible.delete(requestHandle)
    if (session.agent.acp) {
      // The gateway also consumes handles once. Bound the local deduplication cache.
      if (session.consumed.size >= 2048) session.consumed.delete(session.consumed.keys().next().value!)
      session.consumed.set(requestHandle, null)
    }
    this.publish()
    let outcome = 'cancelled'
    try {
      if (session.agent.acp) await this.acp!.respond({ requestHandle, decision: allow ? 'allow-once' : 'reject-once' })
      else await this.peer.respond({ requestHandle, decision: allow ? 'accept' : 'decline' })
      outcome = allow ? 'allowed' : 'rejected'
      if (automatic && session.consumed.has(requestHandle)) session.consumed.set(requestHandle, ask.id)
    } finally {
      if (!this.closed && this.sessions.get(session.key) === session) {
        session.emit('permission.settled', { requestId: requestHandle, outcome })
      }
    }
  }

  private async setMode(session: Session, mode: DirectMode) {
    if (this.closed || this.streams.get(session.streamId) !== session) throw new Error('closed')
    if (!acceptsMode(session.agent, mode)) throw new ModeUnavailable()
    if (mode === bypass) {
      if (!session.canBypass) throw new ModeUnavailable()
      if (session.modeChange !== 'idle') throw new Error('busy')
      this.changeBypass(session, true)
      await this.settleTools(session)
      if (!session.syntheticBypass || this.closed || this.streams.get(session.streamId) !== session) throw new Error('unconfirmed')
      return
    }
    if (session.syntheticBypass) {
      this.changeBypass(session, false)
      if (session.mode === mode) return
      session.room?.recordMode(session)
    }
    if (!session.options.some(option => option.id === mode)) throw new ModeUnavailable()
    if (session.busy || session.pendingSubmit || session.modeChange === 'pending' || session.approvals.size || this.closed) throw new Error('busy')
    session.modeChange = 'pending'
    try {
      const sessionId = session.sessionId
      if (session.agent.id === 'codex') {
        const result = await this.peer.call({ method: 'thread/resume', params: {
          threadId: sessionId, permissionPreset: mode === 'full-access' ? 'danger-full-access' : 'workspace-write',
        } })
        if (record(record(result).thread).id !== sessionId || confirmedCodexMode(result) !== mode) throw new Error('mode-unconfirmed')
      } else if (session.agent.acp) {
        const result = await this.acp!.callHive({ method: 'session/set_mode', params: {
          sessionId, backend: session.agent.acp, modeId: mode,
        } })
        if (record(result).currentModeId !== mode) throw new Error('mode-unconfirmed')
      } else throw new Error('mode-unavailable')
      if (this.closed || this.streams.get(session.streamId) !== session) throw new Error('closed')
      session.nativeMode = mode
      session.modeChange = 'idle'
      session.state()
      this.publish()
    } catch (error) {
      // A lost response may leave either policy active. Do not send until
      // the owner selects a mode again and the server confirms it.
      session.modeChange = 'unconfirmed'
      throw error
    }
  }

  private async acpSessionPage(backend: string, cwd?: string, offset = 0) {
    const path = cwd && cwd !== '~' ? cwd : ''
    const page = record(await this.acp!.call({ method: 'dsh/sessionList', params: {
      backend, path, offset, limit: 100, prewarm: false,
    } }))
    if (this.closed || !Array.isArray(page.items)) throw new Error('unavailable')
    const sessions = page.items.flatMap(value => {
      const item = record(value)
      const id = string(item.conversationId)
      const folder = string(item.cwd)
      if (!id || !folder || (path && folder !== path)) return []
      // The ACP gateway already normalizes native dates to Unix milliseconds.
      const updatedAt = [item.updatedAt, item.createdAt].find((date): date is number =>
        typeof date === 'number' && Number.isSafeInteger(date) && date > 0)
      return [{ id, cwd: folder, title: string(item.title), updatedAt }]
    })
    // The gateway counts raw rows, including entries without a usable cwd.
    const firstId = string(record(page.items[0]).conversationId)
    const nextOffset = page.hasMore === true && page.items.length > 0 ? offset + page.items.length : undefined
    return { sessions, firstId, nextOffset }
  }

  private async acpHistoryCwd(backend: string, sessionId: string) {
    const seen = new Set<string>()
    // Stop at the gateway's offset limit or if the catalog ignores pagination.
    for (let offset = 0; offset <= 100_000;) {
      const { sessions, firstId, nextOffset } = await this.acpSessionPage(backend, undefined, offset)
      const match = sessions.find(item => item.id === sessionId)
      if (match) return match.cwd
      if (nextOffset === undefined || !firstId || seen.has(firstId)) break
      seen.add(firstId)
      offset = nextOffset
    }
    throw new Error('unavailable')
  }

  private async acpHistory(backend: string, sessionId: string, cwd?: string, limit = 100) {
    const workspacePath = cwd && cwd !== '~' ? cwd : await this.acpHistoryCwd(backend, sessionId)
    // The gateway verifies the backend and canonical directory against its own catalog.
    const page = await this.acp!.call({ method: 'dsh/sessionHistory', params: {
      backend, sessionId: backend + ':' + sessionId, workspacePath, maxMessages: Math.min(limit, 200),
    } })
    if (this.closed) throw new Error('closed')
    return goAcpHistory(page, workspacePath)
  }

  private async codexHistory(threadId: string, cwd?: string, limit?: number, prepareResume = false, room = false, check?: () => void) {
    const key = 'codex/' + threadId
    if (threadId.startsWith(archivedCodexPrefix)) {
      if (process.env.DSH_REMOTE_CODEX_ARCHIVED_PREVIEWS !== '1') throw new Error('unavailable')
      threadId = threadId.slice(archivedCodexPrefix.length)
    }
    if (this.directGo && !room && this.peer.readHiveHistory) {
      const current = () => {
        if (this.closed || !this.directGo) throw new Error('closed')
        check?.()
      }
      const history = await this.peer.readHiveHistory(threadId, cwd, limit, prepareResume, current)
      current()
      if (limit === undefined && !history.historyOnly && !history.activeTurnId && history.terminal) {
        const attempt = this.submissions.reconcile(key, history.terminal)
        const live = this.sessions.get(key)
        if (attempt && live?.submission === attempt && live.busy) {
          live.lastTerminal = history.terminal.id
          live.submission = undefined
          live.finish(history.terminal.kind)
          this.publish()
        }
      }
      return restorePromptIds(history, this.submissions.promptIds(this.peerDeviceId, key))
    }
    const page = await this.peer.call({ method: 'dsh/sessionHistory', params: { threadId, maxMessages: Math.min(limit ?? 100, CODEX_HISTORY_PAGE_MAX_MESSAGES) } })
    if (this.closed) throw new Error('closed')
    return goCodexHistory(page, threadId, cwd)
  }

  private openContext(): SessionOpenContext {
    return {
      feeds: this.feeds,
      peer: this.peer,
      acp: this.acp,
      dsh: this.dsh,
      sessions: this.sessions,
      streams: this.streams,
      signal: this.lifetime.signal,
      isClosed: () => this.closed,
      isDirectGo: () => this.directGo,
      isOpening: () => this.opening,
      setOpening: opening => { this.opening = opening },
      getObservers: () => this.observers,
      setMode: (session, mode) => this.setMode(session, mode),
      acpHistory: (backend, sessionId, cwd, limit) => this.acpHistory(backend, sessionId, cwd, limit),
      codexHistory: (threadId, cwd, limit, prepareResume, room, check) =>
        this.codexHistory(threadId, cwd, limit, prepareResume, room, check),
      forget: session => this.forget(session),
      closeStream: session => this.closeStream(session),
      publish: () => this.publish(),
    }
  }

  private dispatchContext(): DispatchContext {
    return {
      feeds: this.feeds,
      peer: this.peer,
      acp: this.acp,
      rooms: this.rooms,
      deletedRooms: this.deletedRooms,
      changingRooms: this.changingRooms,
      sessions: this.sessions,
      streams: this.streams,
      submissions: this.submissions,
      modelMenus: this.modelMenus,
      peerDeviceId: this.peerDeviceId,
      isClosed: () => this.closed,
      isDirectGo: () => this.directGo,
      getObservers: () => this.observers,
      agents: () => this.agents(),
      agent: id => this.agent(id),
      occupied: () => this.occupied(),
      open: (agent, target, mode, forRoom, claim) => this.open(agent, target, mode, forRoom, claim),
      dispatch: (req, visitor, trackedSubmit) => this.dispatch(req, visitor, trackedSubmit),
      acpSessionPage: (backend, cwd, offset) => this.acpSessionPage(backend, cwd, offset),
      acpHistory: (backend, sessionId, cwd, limit) => this.acpHistory(backend, sessionId, cwd, limit),
      codexHistory: (threadId, cwd, limit, prepareResume, room, check) =>
        this.codexHistory(threadId, cwd, limit, prepareResume, room, check),
      setMode: (session, mode) => this.setMode(session, mode),
      answer: (session, requestHandle, allow, automatic) => this.answer(session, requestHandle, allow, automatic),
      forget: session => this.forget(session),
      closeStream: session => this.closeStream(session),
      publish: () => this.publish(),
      deleteRoom: room => this.deleteRoom(room),
      replaceSeat: (room, req) => this.replaceSeat(room, req),
    }
  }

  private async open(agent: Agent, target: OpenTarget, mode?: DirectMode, forRoom = false, claim?: Claim) {
    const session = await openHiveSession(this.openContext(), agent, target, mode, forRoom, claim)
    if (session.agent.acp && session.models?.options.length) {
      this.modelMenus.set(session.agent.acp, session.modelMenu())
    }
    return session
  }

  async call(payload: unknown, logger?: SafeLogger): Promise<
    { ok: true; result: unknown; error?: never } | { ok: false; result?: never; error: { code: string; message: string } }
  > {
    // In the per-key protocol Go opens the writer, then starts its own
    // private watch. Never pass any caller-supplied fields past validation.
    if (this.directGo) {
      const envelope = record(payload)
      const args = record(envelope.args)
      const request = record(args.request)
      if (request.op === 'open' && !('feed' in request)) {
        payload = { ...envelope, args: { ...args, request: { ...request, feed: true } } }
      }
    }
    const parsed = hiveEnvelope.safeParse(payload)
    if (!parsed.success) return rejectedRequest(payload, parsed.error.issues[0]!, logger)
    try {
      const req = parsed.data.args.request
      if (this.directGo && req.op === 'submit' && req.key.startsWith('codex/')) {
        const result = await this.submissions.once(this.peerDeviceId, req.key, req.input.clientMessageId, attempt => this.dispatch(req, undefined, attempt))
        return { ok: true, result }
      }
      return { ok: true, result: await this.dispatch(req) }
    } catch (error) {
      if (error instanceof SubmissionUnknown) {
        return { ok: false, error: { code: 'submission-unknown', message: 'Delivery is unconfirmed. Check the conversation before sending again.' } }
      }
      if (error instanceof NotLive) {
        return { ok: false, error: { code: 'not-live', message: 'This session is not running on the Host.' } }
      }
      if (error instanceof RoomLimit) {
        return { ok: false, error: { code: 'busy', message: 'This connection has too many active room members. Remove a member or delete a room.' } }
      }
      const operation = parsed.data.args.request.op
      if (error instanceof ChooseWorkspace) {
        logger?.warn('hive request rejected', { operation, field: 'cwd', reason: 'choose-workspace' })
        return { ok: false, error: { code: 'choose-workspace', message: 'Select a workspace on the host. If none are available, add one first.' } }
      }
      if (error instanceof ModeUnavailable) {
        logger?.warn('hive request rejected', { operation, field: 'mode', reason: 'unavailable' })
        return { ok: false, error: { code: 'unsupported', message: 'This agent does not offer the selected mode. Choose its default mode.' } }
      }
      if (error instanceof ModelChangeRefused) {
        logger?.warn('hive request rejected', { operation, field: 'model', reason: error.reason })
        return error.reason === 'busy'
          ? { ok: false, error: { code: 'failed', message: 'Stop the current reply before changing the model.' } }
          : { ok: false, error: { code: 'unsupported', message: 'This agent does not offer the selected model or reasoning effort.' } }
      }
      logger?.warn('hive request failed', { operation })
      return { ok: false, error: { code: 'failed', message: 'Agent operation could not be confirmed.' } }
    }
  }

  private dispatch(req: HiveRequest, visitor?: VisitingSeat, trackedSubmit?: Submission): Promise<unknown> {
    return dispatchHiveRequest(this.dispatchContext(), req, visitor, trackedSubmit)
  }

  private async deleteRoom(room: Room) {
    this.rooms.delete(room.id)
    this.deletedRooms.add(room.id)
    if (this.deletedRooms.size > 64) {
      const oldest = this.deletedRooms.values().next().value!
      this.deletedRooms.delete(oldest)
      this.feeds.remove(this.feeds.id + '/t/' + oldest)
    }
    room.delete()
    const members = Array.from(this.sessions.values()).filter(s => s.room === room)
    await Promise.all(members.map(s => this.releaseMember(s)))
  }

  private async releaseMember(session: Session) {
    // Start cancellation while the original key still resolves. Do not route
    // late approvals or stream events to a replacement with the same seat.
    const cancel = session.busy && this.sessions.get(session.key) === session
      ? this.dispatch({ op: 'cancel', key: session.key }) : undefined
    this.forget(session)
    await Promise.allSettled([cancel, this.closeStream(session)])
  }

  private async replaceSeat(room: Room, req: RoomSeatChangeRequest) {
    const old = room.member(req.seat)
    const bound = 'host' in old ? undefined : this.sessions.get(old.key)
    const local = bound === old ? bound : undefined
    let next: Session | Guest | undefined
    if (req.op === 'room-seat-rebind') {
      if (local && (local.busy || local.pendingSubmit || local.approvals.size || local.modeChange === 'pending')) throw new Error('busy')
      const address = req.agent ?? ('host' in old ? old.agent.id + '@' + old.host : old.agent.id)
      const [id, host] = address.split('@')
      const cwd = req.cwd ?? old.cwd
      if (host) {
        if (req.session || (req.mode && req.mode !== (id === 'codex' ? 'auto' : 'default'))) throw new ModeUnavailable()
        const remote = this.feeds.remoteAgent(host, id!)
        next = { host, agent: { id: remote.id, label: remote.label ?? remote.id }, cwd }
      } else {
        if (!local && this.occupied() >= maxRoomMembers) throw new RoomLimit()
        const agent = this.agent(id!)
        const prefix = agent.id + '/'
        if (req.session && !req.session.startsWith(prefix)) throw new Error('session-mismatch')
        const target = req.session
          ? { kind: 'resume' as const, sessionId: hiveKey.parse(req.session.slice(prefix.length)), cwd }
          : { kind: 'create' as const, cwd }
        next = await this.open(agent, target, req.mode, true)
      }
    }
    try {
      if (next && !('host' in next) && (this.closed || this.streams.get(next.streamId) !== next)) throw new Error('closed')
      room.replace(req.seat, next)
    } catch (error) {
      if (next && !('host' in next)) {
        this.forget(next)
        await this.closeStream(next).catch(() => {})
      }
      throw error
    }
    if (next && !('host' in next)) this.sessions.set(next.key, next)
    if (local) await this.releaseMember(local)
    this.publish()
    return {}
  }

  private async closeStream(session: Session) {
    if (session.native) return session.native.close()
    const peer = session.agent.acp ? this.acp! : this.peer
    return peer.closeStream({ streamId: session.streamId })
  }

  // A settings change keeps the parent peer alive. Release only Hive streams.
  disable() {
    const sessions = new Set(this.streams.values())
    this.close()
    for (const session of sessions) void this.closeStream(session).catch(() => {})
  }

  close() {
    this.closed = true
    this.guests.close()
    this.observers.close()
    this.lifetime.abort()
    for (const session of this.sessions.values()) session.syntheticBypass = false
    this.deletedRooms.clear()
    this.rooms.clear()
    this.sessions.clear()
    this.streams.clear()
  }
}
