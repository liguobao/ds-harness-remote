import headless from '@xterm/headless'
import serialize from '@xterm/addon-serialize'
import type { Terminal } from '@xterm/headless'
import { RpcError } from './safe-error.js'
import type { TypertRpcResult } from './typert-gateway-contract.js'
import { discoverTerminalShells, type RemoteTerminalProcess, type RemoteTerminalSpawner, type TerminalShell } from './remote-terminal-provider.js'

const MAX_INPUT_BYTES = 64 * 1024
const MAX_COLS = 240
const MAX_ROWS = 100
const MAX_TERMINALS = 256
const MAX_SESSION_TERMINALS = 8
const SCROLLBACK = 1000
const MAX_SNAPSHOT_BYTES = 256 * 1024
const MAX_FOLLOWER_BYTES = 1024 * 1024
const OUTPUT_FRAME_OVERHEAD = 48
const SNAPSHOT_FRAME_OVERHEAD = 60
const FOLLOWER_COMPACT_HEAD = 64
const IDLE_TIMEOUT_MS = 2 * 60 * 60 * 1000
const POLL_MS = 30_000

type Frame = Record<string, unknown>
type ScopeError = (code: string, message: string) => RpcError

function jsonStringExtraBytes(text: string): number {
  let extra = 0
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index)
    if (code < 0x20) {
      extra += (code === 0x08 || code === 0x09 || code === 0x0a || code === 0x0c || code === 0x0d) ? 1 : 5
    } else if (code === 0x22 || code === 0x5c) {
      extra += 1
    } else if (code >= 0xd800 && code <= 0xdfff) {
      if (code <= 0xdbff && index + 1 < text.length) {
        const next = text.charCodeAt(index + 1)
        if (next >= 0xdc00 && next <= 0xdfff) {
          index++
          continue
        }
      }
      extra += 3
    }
  }
  return extra
}

function frameByteLength(value: Frame): number {
  if (value.type === 'output' && typeof value.data === 'string') {
    return Buffer.byteLength(value.data) + jsonStringExtraBytes(value.data) + OUTPUT_FRAME_OVERHEAD
  }
  if (value.type === 'snapshot' && typeof value.screen === 'string') {
    const infoBytes = value.info === undefined ? 0 : Buffer.byteLength(JSON.stringify(value.info))
    return Buffer.byteLength(value.screen) + jsonStringExtraBytes(value.screen) + infoBytes + SNAPSHOT_FRAME_OVERHEAD
  }
  return Buffer.byteLength(JSON.stringify(value))
}

function analyzeOutputChunk(text: string): { newlines: number; hasInPlaceOverwrite: boolean } {
  let newlines = 0
  let hasInPlaceOverwrite = false
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index)
    if (code === 0x0a) {
      newlines++
    } else if (code === 0x0d) {
      if (index + 1 >= text.length || text.charCodeAt(index + 1) !== 0x0a) {
        hasInPlaceOverwrite = true
      }
    } else if (!hasInPlaceOverwrite && code === 0x1b && index + 1 < text.length && text.charCodeAt(index + 1) === 0x5b) {
      let cursor = index + 2
      while (cursor < text.length) {
        const param = text.charCodeAt(cursor)
        if (param >= 0x30 && param <= 0x3f) cursor++
        else break
      }
      while (cursor < text.length) {
        const intermediate = text.charCodeAt(cursor)
        if (intermediate >= 0x20 && intermediate <= 0x2f) cursor++
        else break
      }
      if (cursor < text.length) {
        const final = text.charCodeAt(cursor)
        // CSI cursor movement (A-H, f) and erase (J, K) overwrite existing lines in place.
        if ((final >= 0x41 && final <= 0x48) || final === 0x4a || final === 0x4b || final === 0x66) {
          hasInPlaceOverwrite = true
        }
      }
    }
  }
  return { newlines, hasInPlaceOverwrite }
}

/** Slow followers fail; detaching never keeps an unbounded output journal. */
class TerminalFollower implements AsyncIterable<Frame> {
  private values: Array<{ value: Frame; bytes: number } | undefined> = []
  private head = 0
  private bytes = 0
  private wake?: () => void
  private finished = false
  private closed = false
  private failure?: Error
  constructor(private readonly detach: () => void) {}
  push(value: Frame, bytes = frameByteLength(value)): void {
    if (this.closed || this.finished) return
    if (this.bytes + bytes > MAX_FOLLOWER_BYTES) {
      this.failure = new RpcError('TERMINAL_BUFFER_EXCEEDED', 'Terminal output fell behind. Reconnect to recover the screen.')
      this.close()
      return
    }
    this.bytes += bytes
    this.values.push({ value, bytes })
    const wake = this.wake
    if (wake) {
      this.wake = undefined
      wake()
    }
  }
  finish(): void {
    this.finished = true
    const wake = this.wake
    if (wake) {
      this.wake = undefined
      wake()
    }
  }
  close(): void {
    if (this.closed) return
    this.closed = true
    this.values = []
    this.head = 0
    this.bytes = 0
    this.detach()
    const wake = this.wake
    if (wake) {
      this.wake = undefined
      wake()
    }
  }
  private dequeue(): { value: Frame; bytes: number } | undefined {
    if (this.head >= this.values.length) return undefined
    const next = this.values[this.head]
    this.values[this.head] = undefined
    this.head++
    if (this.head >= this.values.length) {
      this.values.length = 0
      this.head = 0
    } else if (this.head >= FOLLOWER_COMPACT_HEAD && this.head * 2 >= this.values.length) {
      this.values = this.values.slice(this.head)
      this.head = 0
    }
    return next
  }
  async *[Symbol.asyncIterator](): AsyncIterator<Frame> {
    try {
      while (!this.closed) {
        const next = this.dequeue()
        if (next) { this.bytes -= next.bytes; yield next.value }
        else if (this.finished) break
        else await new Promise<void>(resolve => { this.wake = resolve })
      }
      if (this.failure) throw this.failure
    } finally { this.close() }
  }
}

/** One Host-owned terminal. All screen/output/input transitions are serialized. */
class OwnedTerminal {
  readonly allocation = new AbortController()
  readonly screen: Terminal
  private readonly serializer = new serialize.SerializeAddon()
  readonly followers = new Set<TerminalFollower>()
  readonly holders = new Set<TerminalFollower>()
  pending?: Promise<void>
  process?: RemoteTerminalProcess
  shell?: TerminalShell
  title = ''
  controller?: TerminalFollower
  controllerId?: string
  sequence = 0
  state: 'running' | 'exited' | 'failed' = 'running'
  exitCode: number | null = null
  error?: string
  closing = false
  private disposed = false
  private operations = Promise.resolve()
  private cleanup?: Promise<void>
  private timer?: ReturnType<typeof setTimeout>
  private idle?: { since: number; revision: number; observedAt: number }
  private activityEpoch = 0
  private bytesPerRow = 0
  private cachedSnapshot?: { sequence: number; cols: number; rows: number; screen: string; bytes: number; jsonBytes?: number }

  constructor(readonly sessionId: string, readonly id: string, readonly cwd: string,
    public cols: number, public rows: number, private readonly removed: () => void,
    private readonly rosterChanged: () => void) {
    this.screen = new headless.Terminal({ cols, rows, scrollback: SCROLLBACK, allowProposedApi: true })
    this.screen.loadAddon(this.serializer)
  }

  info(): Frame {
    return { id: this.id, title: this.title, shell: this.shell && { ...this.shell, args: [...this.shell.args] },
      cwd: this.cwd, cols: this.cols, rows: this.rows, state: this.state, exitCode: this.exitCode,
      ...(this.error === undefined ? {} : { error: this.error }),
      ...(this.controllerId === undefined ? {} : { controllerId: this.controllerId }) }
  }

  enqueue<T>(operation: () => T | Promise<T>): Promise<T> {
    const result = this.operations.then(operation)
    this.operations = result.then(() => undefined, () => undefined)
    return result
  }

  emit(value: Frame, bytes?: number): void {
    if (this.followers.size > 0) {
      const frameBytes = bytes ?? frameByteLength(value)
      for (const follower of this.followers) follower.push(value, frameBytes)
    }
    if (value.type === 'state') this.rosterChanged()
  }
  invalidate(): void { this.activityEpoch++; this.idle = undefined }

  resize(cols: number, rows: number): void {
    this.screen.resize(cols, rows)
    this.cols = cols
    this.rows = rows
    this.cachedSnapshot = undefined
  }

  private recordObservedDensity(writtenBytes: number, rowsProduced: number): void {
    if (rowsProduced <= 0 || writtenBytes <= 0) return
    const chunkDensity = writtenBytes / rowsProduced
    if (this.bytesPerRow <= 0) {
      this.bytesPerRow = chunkDensity
      return
    }
    const alpha = Math.min(1, rowsProduced / 128)
    this.bytesPerRow = this.bytesPerRow * (1 - alpha) + chunkDensity * alpha
  }

  private recordSerializedDensity(bytes: number, scrollbackLines: number): void {
    const serializedRows = Math.max(1, scrollbackLines + this.rows)
    this.bytesPerRow = bytes / serializedRows
  }

  async pump(): Promise<void> {
    const process = this.process!
    // Register the rejection handler immediately, even while output is still open.
    const outcome = process.completed.then(value => ({ value }), () => ({ value: undefined }))
    let failed = false
    try {
      for await (const chunk of process.output) {
        // Bound each wire frame and preserve UTF-16 surrogate pairs across splits.
        for (let start = 0; start < chunk.length;) {
          let end = Math.min(start + 16_384, chunk.length)
          if (end < chunk.length && /[\uD800-\uDBFF]/u.test(chunk[end - 1]!)) end--
          const data = chunk.slice(start, end); start = end
          await this.enqueue(async () => {
            if (this.disposed) return
            this.cachedSnapshot = undefined
            const prevBaseY = this.screen.buffer.active.baseY
            const prevCursorY = this.screen.buffer.active.cursorY
            await new Promise<void>(resolve => this.screen.write(data, resolve))
            const writtenBytes = Buffer.byteLength(data)
            const nextBaseY = this.screen.buffer.active.baseY
            const nextCursorY = this.screen.buffer.active.cursorY
            const { newlines, hasInPlaceOverwrite } = analyzeOutputChunk(data)
            if (!hasInPlaceOverwrite) {
              const rowsProduced = Math.max((nextBaseY - prevBaseY) + (nextCursorY - prevCursorY), newlines)
              this.recordObservedDensity(writtenBytes, rowsProduced)
            }
            this.sequence++
            this.emit(
              { type: 'output', sequence: this.sequence, data },
              this.followers.size > 0 ? writtenBytes + jsonStringExtraBytes(data) + OUTPUT_FRAME_OVERHEAD : 0,
            )
          })
        }
      }
    } catch { failed = true }
    if (failed) {
      await this.enqueue(() => {
        if (this.disposed) return
        this.state = 'failed'; this.error = 'The terminal output stream failed.'
        this.emit({ type: 'state', info: this.info() })
      })
      await this.close().catch(() => undefined)
      return
    }
    const ended = await outcome
    await this.enqueue(() => {
      if (this.disposed) return
      this.exitCode = ended.value?.exitCode ?? null
      if (failed || ended.value === undefined) { this.state = 'failed'; this.error = 'The terminal process or output stream failed.' }
      else this.state = 'exited'
      this.invalidate()
      this.emit({ type: 'state', info: this.info() })
      for (const follower of this.followers) follower.finish()
      this.monitor()
    })
  }

  snapshot(): string {
    if (
      this.cachedSnapshot
      && this.cachedSnapshot.sequence === this.sequence
      && this.cachedSnapshot.cols === this.cols
      && this.cachedSnapshot.rows === this.rows
    ) {
      return this.cachedSnapshot.screen
    }

    const availableScrollback = Math.min(SCROLLBACK, Math.max(0, this.screen.buffer.active.baseY))
    let lines = availableScrollback
    if (this.bytesPerRow > 0 && lines > 0) {
      const estimatedBytes = (lines + this.rows) * this.bytesPerRow
      if (estimatedBytes > MAX_SNAPSHOT_BYTES) {
        const targetRows = Math.floor((MAX_SNAPSHOT_BYTES * 0.9) / this.bytesPerRow)
        lines = Math.max(0, Math.min(availableScrollback, targetRows - this.rows))
      }
    }
    const preTruncated = lines < availableScrollback

    let screen = this.serializer.serialize({ scrollback: lines })
    let bytes = Buffer.byteLength(screen)
    this.recordSerializedDensity(bytes, lines)

    if (preTruncated && bytes < MAX_SNAPSHOT_BYTES) {
      const actualBytesPerRow = bytes / Math.max(1, lines + this.rows)
      let expandedLines = lines
      if ((availableScrollback + this.rows) * actualBytesPerRow <= MAX_SNAPSHOT_BYTES) {
        expandedLines = availableScrollback
      } else if (bytes < MAX_SNAPSHOT_BYTES * 0.8) {
        const targetRows = Math.floor((MAX_SNAPSHOT_BYTES * 0.9) / Math.max(1, actualBytesPerRow))
        expandedLines = Math.min(availableScrollback, Math.max(lines, targetRows - this.rows))
      }
      if (expandedLines > lines) {
        lines = expandedLines
        screen = this.serializer.serialize({ scrollback: lines })
        bytes = Buffer.byteLength(screen)
        this.recordSerializedDensity(bytes, lines)
      }
    }

    let usedProportional = false
    while (bytes > MAX_SNAPSHOT_BYTES && lines > 0) {
      if (!usedProportional) {
        usedProportional = true
        lines = Math.max(0, Math.min(lines - 1, Math.floor((lines * MAX_SNAPSHOT_BYTES * 0.9) / bytes)))
      } else {
        lines = Math.floor(lines / 2)
      }
      screen = this.serializer.serialize({ scrollback: lines })
      bytes = Buffer.byteLength(screen)
      this.recordSerializedDensity(bytes, lines)
    }
    if (bytes > MAX_SNAPSHOT_BYTES) throw new RpcError('TERMINAL_BUFFER_EXCEEDED', 'The terminal screen exceeds the recovery limit.')
    this.cachedSnapshot = { sequence: this.sequence, cols: this.cols, rows: this.rows, screen, bytes }
    return screen
  }

  snapshotFrameBytes(screen: string, info: Frame): number {
    let screenJsonBytes: number
    if (this.cachedSnapshot?.screen === screen) {
      if (this.cachedSnapshot.jsonBytes === undefined) {
        this.cachedSnapshot.jsonBytes = this.cachedSnapshot.bytes + jsonStringExtraBytes(screen)
      }
      screenJsonBytes = this.cachedSnapshot.jsonBytes
    } else {
      screenJsonBytes = Buffer.byteLength(screen) + jsonStringExtraBytes(screen)
    }
    return screenJsonBytes + Buffer.byteLength(JSON.stringify(info)) + SNAPSHOT_FRAME_OVERHEAD
  }

  monitor(): void {
    if (this.timer || this.disposed || (!this.closing && this.state === 'running' && !this.process?.inspectActivity)) return
    this.timer = setTimeout(() => {
      this.timer = undefined
      void this.observe().finally(() => this.monitor())
    }, POLL_MS)
    this.timer.unref()
  }
  private async observe(): Promise<void> {
    if (this.closing) { await this.close().catch(() => undefined); return }
    if (this.holders.size || this.followers.size) { this.invalidate(); return }
    if (this.state !== 'running') {
      const now = performance.now()
      if (this.idle?.revision !== -1 || now - this.idle.observedAt > POLL_MS * 2) this.idle = { since: now, revision: -1, observedAt: now }
      else {
        this.idle.observedAt = now
        if (now - this.idle.since >= IDLE_TIMEOUT_MS) await this.close().catch(() => undefined)
      }
      return
    }
    if (!this.process?.inspectActivity) return
    const epoch = this.activityEpoch
    try {
      const activity = await this.process.inspectActivity()
      if (this.disposed || epoch !== this.activityEpoch) return
      if (activity.state !== 'idle') { this.idle = undefined; return }
      const now = performance.now()
      if (this.idle?.revision !== activity.revision || now - this.idle.observedAt > POLL_MS * 2) this.idle = { since: now, revision: activity.revision, observedAt: now }
      else {
        this.idle.observedAt = now
        if (now - this.idle.since >= IDLE_TIMEOUT_MS) await this.close().catch(() => undefined)
      }
    } catch { this.idle = undefined }
  }

  /** Failed cleanup remains owned and closed to input, allowing a later retry. */
  close(): Promise<void> {
    if (this.cleanup) return this.cleanup
    this.closing = true; this.cachedSnapshot = undefined; this.invalidate(); this.allocation.abort()
    this.cleanup = (async () => {
      await this.pending?.catch(() => undefined)
      await this.process?.terminate()
      await this.enqueue(() => {
        if (this.disposed) return
        this.disposed = true
        this.cachedSnapshot = undefined
        if (this.timer) clearTimeout(this.timer)
        this.state = 'exited'
        this.emit({ type: 'state', info: this.info() })
        for (const follower of [...this.followers, ...this.holders]) follower.finish()
        this.screen.dispose()
        this.removed()
      })
    })().catch(() => {
      this.cleanup = undefined
      this.state = 'failed'; this.error = 'Terminal cleanup failed. Close the terminal again to retry.'
      this.emit({ type: 'state', info: this.info() })
      this.monitor()
      throw new RpcError('TERMINAL_CLEANUP_FAILED', 'The terminal process could not be fully stopped. Retry closing it.')
    })
    return this.cleanup
  }
}

/** Shared across encrypted connections; backend disposal also fences pending creations. */
export class RemoteTerminalState {
  readonly terminals = new Map<string, OwnedTerminal>()
  readonly rosters = new Map<string, Set<() => void>>()
  revision = 0
  constructor(readonly onRemoved: (key: string) => void = () => {}) {}
  notifyRoster(sessionId: string): void {
    for (const listener of this.rosters.get(sessionId) ?? []) listener()
  }
  async dispose(matches: (sessionId: string) => boolean = () => true): Promise<void> {
    this.revision++
    const results = await Promise.allSettled([...this.terminals.values()].filter(terminal => matches(terminal.sessionId)).map(terminal => terminal.close()))
    if (results.some(result => result.status === 'rejected')) throw new RpcError('TERMINAL_CLEANUP_FAILED', 'Some terminal processes could not be stopped. Retry cleanup.')
  }
}

/** Official terminal shapes over backend-owned IDs, without creating Harness Agents. */
export class RemoteTerminalController {
  private readonly subscriptions = new Set<TerminalFollower>()
  private readonly rosterLifetime = new AbortController()
  constructor(private readonly shared: RemoteTerminalState, private readonly spawn: RemoteTerminalSpawner,
    private readonly enabled: () => boolean, private readonly scopeError: ScopeError) {}

  async call(endpoint: string, sessionId: string, cwd: string, args: Record<string, unknown>, signal: AbortSignal): Promise<TypertRpcResult> {
    this.check(signal)
    if (endpoint === 'terminal/environment') return { ok: true, value: { cwd, maxInputBytes: MAX_INPUT_BYTES, maxCols: MAX_COLS, maxRows: MAX_ROWS, scrollback: SCROLLBACK } }
    if (endpoint === 'terminal/shells') return { ok: true, value: await this.shells(signal) }
    if (endpoint === 'terminal/list') return { ok: true, value: this.roster(sessionId) }
    if (endpoint === 'terminal/create') return { ok: true, value: await this.create(sessionId, cwd, args, signal) }
    const id = identifier(args.id)
    if (endpoint === 'terminal/close') { await this.shared.terminals.get(`${sessionId}/${id}`)?.close(); return { ok: true } }
    const terminal = this.requireTerminal(sessionId, id)
    await terminal.enqueue(async () => {
      this.check(signal)
      if (terminal.closing) throw this.scopeError('TERMINAL_NOT_FOUND', 'The terminal is closing.')
      if (endpoint === 'terminal/rename') {
        if (typeof args.title !== 'string' || !args.title.trim() || args.title.length > 120) throw new RpcError('INVALID_MESSAGE', 'The terminal title is invalid.')
        terminal.title = args.title.trim()
        terminal.emit({ type: 'state', info: terminal.info() })
        return
      }
      if (endpoint !== 'terminal/write' && endpoint !== 'terminal/resize') throw new RpcError('METHOD_NOT_FOUND', 'The terminal method does not exist.')
      if (identifier(args.attachmentId) !== terminal.controllerId || !terminal.controller
        || !this.subscriptions.has(terminal.controller) || terminal.state !== 'running') throw new RpcError('PERMISSION_DENIED', 'This attachment does not own terminal input.')
      terminal.invalidate()
      if (endpoint === 'terminal/write') {
        if (typeof args.data !== 'string' || Buffer.byteLength(args.data) > MAX_INPUT_BYTES) throw new RpcError('INVALID_MESSAGE', 'Terminal input is invalid or too large.')
        await terminal.process!.write(args.data)
      } else {
        const cols = dimension(args.cols, MAX_COLS), rows = dimension(args.rows, MAX_ROWS)
        await terminal.process!.resize(cols, rows)
        terminal.resize(cols, rows)
        terminal.emit({ type: 'state', info: terminal.info() })
      }
    })
    return { ok: true }
  }

  async open(endpoint: string, sessionId: string, args: Record<string, unknown>, signal: AbortSignal): Promise<AsyncIterable<Frame | Frame[]>> {
    this.check(signal)
    if (endpoint === 'terminal/watch') return this.watch(sessionId, AbortSignal.any([signal, this.rosterLifetime.signal]))
    const terminal = this.requireTerminal(sessionId, identifier(args.id))
    let follower: TerminalFollower
    const abort = () => follower.close()
    follower = new TerminalFollower(() => {
      signal.removeEventListener('abort', abort)
      this.subscriptions.delete(follower); terminal.followers.delete(follower); terminal.holders.delete(follower)
      terminal.invalidate()
      if (terminal.controller === follower) {
        terminal.controller = undefined; terminal.controllerId = undefined
        terminal.emit({ type: 'state', info: terminal.info() })
      }
      terminal.monitor()
    })
    // Register before awaiting the serialized snapshot, so disconnect can also
    // revoke a follower whose open request has not returned yet.
    this.subscriptions.add(follower)
    signal.addEventListener('abort', abort, { once: true })
    if (signal.aborted) abort()
    try {
      if (endpoint === 'terminal/retain') {
        terminal.invalidate(); terminal.holders.add(follower)
        follower.push({ type: 'retained' })
      } else if (endpoint === 'terminal/follow') {
        const attachmentId = identifier(args.attachmentId)
        await terminal.enqueue(() => {
          this.check(signal)
          if (!this.subscriptions.has(follower)) throw new RpcError('TRANSPORT_CLOSED', 'The terminal attachment was disconnected.')
          if (terminal.closing) throw this.scopeError('TERMINAL_NOT_FOUND', 'The terminal is closing.')
          const screen = terminal.snapshot()
          terminal.invalidate(); terminal.controller = follower; terminal.controllerId = attachmentId
          const info = terminal.info()
          terminal.emit({ type: 'state', info })
          follower.push(
            { type: 'snapshot', sequence: terminal.sequence, screen, info },
            terminal.snapshotFrameBytes(screen, info),
          )
          terminal.followers.add(follower)
          if (terminal.state !== 'running') follower.finish()
        })
      } else throw new RpcError('METHOD_NOT_FOUND', 'The terminal stream does not exist.')
      this.check(signal)
      if (!this.subscriptions.has(follower)) throw new RpcError('TRANSPORT_CLOSED', 'The terminal attachment was disconnected.')
      return follower
    } catch (error) { follower.close(); throw error }
  }

  /** A connection only disposes its subscriptions; the Host still owns the shells. */
  closeAll(): void {
    this.rosterLifetime.abort()
    for (const subscription of [...this.subscriptions]) subscription.close()
  }

  private roster(sessionId: string): Frame[] {
    return [...this.shared.terminals.values()].filter(item => item.sessionId === sessionId && item.shell && item.process).map(item => item.info())
  }

  private async *watch(sessionId: string, signal: AbortSignal): AsyncIterable<Frame[]> {
    const listeners = this.shared.rosters.get(sessionId) ?? new Set<() => void>()
    let dirty = true
    let wake: (() => void) | undefined
    const notify = () => { dirty = true; wake?.() }
    listeners.add(notify)
    this.shared.rosters.set(sessionId, listeners)
    signal.addEventListener('abort', notify, { once: true })
    try {
      while (!signal.aborted) {
        this.check(signal)
        if (dirty) {
          dirty = false
          yield this.roster(sessionId)
        } else {
          await new Promise<void>(resolve => { wake = resolve })
          wake = undefined
        }
      }
    } finally {
      signal.removeEventListener('abort', notify)
      listeners.delete(notify)
      if (listeners.size === 0) this.shared.rosters.delete(sessionId)
    }
  }

  private async shells(signal: AbortSignal): Promise<TerminalShell[]> {
    try {
      const result = await (this.spawn.shells?.(signal) ?? discoverTerminalShells(undefined, signal))
      this.check(signal)
      if (!result.length) throw new Error()
      return result
    } catch (error) {
      if (signal.aborted) throw error
      if (error instanceof RpcError && error.code === 'TERMINAL_DISABLED') throw error
      throw this.scopeError('TERMINAL_UNAVAILABLE', 'The Host terminal shells could not be discovered.')
    }
  }

  private async create(sessionId: string, cwd: string, args: Record<string, unknown>, signal: AbortSignal): Promise<Frame> {
    const request = typeof args.request === 'object' && args.request !== null ? args.request as Record<string, unknown> : {}
    const id = identifier(request.id), key = `${sessionId}/${id}`
    const existing = this.shared.terminals.get(key)
    if (existing) {
      if (existing.closing) throw this.scopeError('TERMINAL_NOT_FOUND', 'The terminal is closing.')
      await existing.pending
      this.check(signal)
      if (existing.closing) throw this.scopeError('TERMINAL_NOT_FOUND', 'The terminal is closing.')
      return existing.info()
    }
    if (this.shared.terminals.size >= MAX_TERMINALS || [...this.shared.terminals.values()].filter(item => item.sessionId === sessionId).length >= MAX_SESSION_TERMINALS) throw new RpcError('RATE_LIMITED', 'Too many remote terminals are active.')
    const terminal = new OwnedTerminal(sessionId, id, cwd,
      dimension(request.cols ?? 80, MAX_COLS), dimension(request.rows ?? 24, MAX_ROWS),
      () => {
        if (this.shared.terminals.get(key) === terminal) {
          this.shared.terminals.delete(key)
          this.shared.onRemoved(key)
          this.shared.notifyRoster(sessionId)
        }
      }, () => this.shared.notifyRoster(sessionId))
    this.shared.terminals.set(key, terminal)
    const allocationSignal = AbortSignal.any([signal, terminal.allocation.signal])
    terminal.pending = (async () => {
      const shells = await this.shells(allocationSignal)
      const shell = request.shellPath === undefined ? shells[0]! : shells.find(shell => shell.path === request.shellPath)
      if (!shell) throw new RpcError('INVALID_MESSAGE', 'The requested shell is not available for this workspace.')
      terminal.shell = shell; terminal.title = shell.name
      terminal.process = await this.spawn({ argv: [shell.path, ...shell.args], cwd,
        cols: terminal.cols, rows: terminal.rows, terminalType: 'xterm-256color', env: { DSH_SESSION_ID: sessionId }, signal: allocationSignal })
      this.check(allocationSignal)
      this.shared.notifyRoster(sessionId)
      void terminal.pump()
      terminal.monitor()
    })()
    try {
      await terminal.pending
      // pending resolves only after allocation has been checked and committed.
      // Returning failure for later request cancellation would also release
      // its device claim while the committed shell is still alive.
      if (terminal.closing) throw this.scopeError('TERMINAL_NOT_FOUND', 'The terminal is closing.')
      return terminal.info()
    }
    catch (error) {
      await terminal.close()
      if (error instanceof RpcError || signal.aborted) throw error
      throw this.scopeError('TERMINAL_UNAVAILABLE', 'The Host terminal could not be started.')
    }
  }

  private check(signal: AbortSignal): void {
    signal.throwIfAborted()
    if (!this.enabled()) throw new RpcError('TERMINAL_DISABLED', 'Remote terminal is disabled on this Host.')
  }
  private requireTerminal(sessionId: string, id: string): OwnedTerminal {
    const terminal = this.shared.terminals.get(`${sessionId}/${id}`)
    if (!terminal?.process || terminal.closing) throw this.scopeError('TERMINAL_NOT_FOUND', 'The terminal is no longer available.')
    return terminal
  }
}

function identifier(value: unknown): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/u.test(value)) throw new RpcError('INVALID_MESSAGE', 'The terminal identifier is invalid.')
  return value
}
function dimension(value: unknown, max: number): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > max) throw new RpcError('INVALID_MESSAGE', 'Terminal dimensions exceed the allowed limits.')
  return value
}
