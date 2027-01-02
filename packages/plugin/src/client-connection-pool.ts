import type { ClientConnection } from './client-connection.js'
import type { ConnectedRemote, ConnectionProgressState } from './client-runtime-contract.js'
import { ClientModeError } from './client-runtime-contract.js'
import type { HostIdentity } from './identity-store.js'

const DEFAULT_POOL_IDLE_TIMEOUT_MS = 45_000

export type CountedLeaseKind = 'tool' | 'borrow'
export type DialLeaseKind = CountedLeaseKind | 'none'

export interface PeerLeases {
  ui: boolean
  tools: number
  /**
   * Borrowed model streams holding this connection.
   *
   * Counted like `tools`, but held for the whole stream rather than one call:
   * the idle timer and every close decision must treat it as ownership, or a
   * borrowed reply would be closed out from under its provider.
   */
  borrow: number
}

export interface PeerDialWaiter {
  foreground: boolean
  leaseKind: DialLeaseKind
  resolve: (remote: ConnectedRemote) => void
  reject: (error: unknown) => void
  cleanup: () => void
}

export interface PeerDialAttempt {
  readonly targetDeviceId: string
  readonly controller: AbortController
  readonly waiters: Set<PeerDialWaiter>
  foreground: boolean
  progressRunId?: number
  attachProgress?: (runId: number | undefined) => void
  aborted: boolean
  settled: Promise<void>
}

export interface PeerConnectionSlot {
  readonly targetDeviceId: string
  remote?: ConnectedRemote
  dial?: PeerDialAttempt
  idleTimer?: ReturnType<typeof setTimeout>
  gatewayBaseUrl?: string
}

export interface GatewayPoolState {
  parallelConnections?: boolean
  probeFlight?: Promise<void>
  resolveProbe?: () => void
  legacyActiveHostId?: string
  readonly legacyWaiters: Set<() => void>
}

export function isRemoteAlive(remote: ConnectedRemote): boolean {
  return remote.client.getStats?.().connected !== false
}

function waitCancellable(promise: Promise<void>, signal?: AbortSignal): Promise<void> {
  if (signal === undefined) return promise
  if (signal.aborted) {
    return Promise.reject(new ClientModeError('CANCELLED', 'The Remote connection request was superseded or closed.'))
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => reject(new ClientModeError('CANCELLED', 'The Remote connection request was superseded or closed.'))
    signal.addEventListener('abort', onAbort, { once: true })
    void promise.then(
      () => { signal.removeEventListener('abort', onAbort); resolve() },
      error => { signal.removeEventListener('abort', onAbort); reject(error) },
    )
  })
}

/** Collaborates with one ClientModeRuntime; owns multi-Host peer pooling, leases, and legacy gateway serialization. */
export interface ClientConnectionPoolContext {
  readonly isClosed: () => boolean
  readonly sessionLifetimeSignal: () => AbortSignal
  readonly identity: () => HostIdentity | undefined
  readonly ensureIdentity: () => Promise<HostIdentity>
  readonly connection: ClientConnection
  readonly connect: (targetDeviceId: string, signal?: AbortSignal) => Promise<ConnectedRemote>
  readonly connected: () => ConnectedRemote | undefined
  readonly gatewayTargetDeviceId: () => string | undefined
  connectionProgressRun: number
  connectionProgress: ConnectionProgressState | undefined
  readonly noteClientAuthFailure: (error: unknown) => void
  readonly onRemoteClose: (remote: ConnectedRemote, error?: Error) => void
}

export class ClientConnectionPool {
  readonly peerSlots = new Map<string, PeerConnectionSlot>()
  readonly remoteLeases = new Map<ConnectedRemote, PeerLeases>()
  /** Borrowed streams listening for this connection dropping. */
  readonly peerDropListeners = new Map<ConnectedRemote, Set<() => void>>()
  readonly gatewayStates = new Map<string, GatewayPoolState>()
  poolIdleTimeoutMs = DEFAULT_POOL_IDLE_TIMEOUT_MS

  constructor(private readonly context: ClientConnectionPoolContext) {}

  subscribePeerDrop(remote: ConnectedRemote, onDrop: () => void): () => void {
    let listeners = this.peerDropListeners.get(remote)
    if (listeners === undefined) {
      listeners = new Set()
      this.peerDropListeners.set(remote, listeners)
    }
    listeners.add(onDrop)
    return () => {
      const set = this.peerDropListeners.get(remote)
      if (set === undefined) return
      set.delete(onDrop)
      if (set.size === 0) this.peerDropListeners.delete(remote)
    }
  }

  async acquireForegroundRemote(
    targetDeviceId: string,
    signal: AbortSignal,
  ): Promise<{ remote: ConnectedRemote; release: (closeIfUnused: boolean) => void }> {
    const remote = await this.context.connect(targetDeviceId, signal)
    let released = false
    return {
      remote,
      release: (closeIfUnused: boolean) => {
        if (released) return
        released = true
        if (!this.remoteLeases.has(remote)) {
          if (closeIfUnused) void remote.client.close().catch(() => undefined)
          return
        }
        this.releaseCountedLease(remote, 'tool', closeIfUnused)
      },
    }
  }

  async acquirePeerRemote(
    targetDeviceId: string,
    signal: AbortSignal,
    options: { foreground: boolean; leaseKind: DialLeaseKind },
  ): Promise<ConnectedRemote> {
    if (this.context.isClosed()) throw new ClientModeError('CANCELLED', 'The Remote runtime is closed.')
    signal.throwIfAborted()
    if (this.context.identity() === undefined) await this.context.ensureIdentity()
    signal.throwIfAborted()
    if (this.context.isClosed()) throw new ClientModeError('CANCELLED', 'The Remote runtime is closed.')

    while (true) {
      signal.throwIfAborted()
      if (this.context.isClosed()) throw new ClientModeError('CANCELLED', 'The Remote runtime is closed.')
      const slot = this.getOrCreateSlot(targetDeviceId)

      if (slot.remote !== undefined) {
        if (isRemoteAlive(slot.remote)) {
          this.clearSlotIdleTimer(slot)
          this.addRemoteLease(slot.remote, options.leaseKind)
          return slot.remote
        }
        // Stale dead remote still sitting in slot; purge before dialing.
        this.purgePooledRemote(slot.remote)
      }

      if (slot.dial !== undefined && slot.dial.aborted) {
        await waitCancellable(slot.dial.settled, signal)
        continue
      }

      if (slot.dial !== undefined) {
        return this.joinDial(slot.dial, signal, options)
      }

      return this.startDial(slot, signal, options)
    }
  }

  /**
   * Take the connection for one borrowed model stream.
   *
   * A borrow lease is held for the whole stream, so the pool must count it as
   * ownership: the idle timer and every close decision go through
   * `remoteLeaseHeld`, otherwise a reply would lose its connection mid-stream.
   */
  acquireBorrowRemote(hostId: string, signal: AbortSignal): Promise<ConnectedRemote> {
    return this.acquirePeerRemote(hostId, signal, { foreground: false, leaseKind: 'borrow' })
  }

  /** Release one borrowed-stream lease taken by `acquireBorrowRemote`. */
  releaseBorrowRemote(remote: ConnectedRemote): void {
    this.releaseCountedLease(remote, 'borrow')
  }

  releaseToolLease(remote: ConnectedRemote, closeIfUnused = false): void {
    this.releaseCountedLease(remote, 'tool', closeIfUnused)
  }

  /**
   * Release one counted lease (`tool` or `borrow`) using one unified reclaim policy.
   */
  releaseCountedLease(remote: ConnectedRemote, kind: CountedLeaseKind, closeIfUnused = false): void {
    const leases = this.remoteLeases.get(remote)
    if (leases === undefined) return
    if (kind === 'tool') leases.tools = Math.max(0, leases.tools - 1)
    else leases.borrow = Math.max(0, leases.borrow - 1)

    const slot = this.peerSlots.get(remote.target.deviceId)
    const gatewayBaseUrl = this.resolveRemoteGatewayUrl(remote, slot)
    const gw = gatewayBaseUrl === undefined ? undefined : this.gatewayStates.get(gatewayBaseUrl)

    if (leases.ui) {
      this.wakeLegacyWaitersIfPinnedUiDrained(leases, gw)
      return
    }
    if (this.remoteLeaseHeld(leases)) return
    if (this.shouldCloseReleasedRemote(slot, remote, gw, closeIfUnused)) {
      void this.closePooledRemote(remote)
      return
    }
    if (gatewayBaseUrl !== undefined) {
      this.releaseLegacyGatewayOwner(gatewayBaseUrl, remote.target.deviceId)
    }
    if (slot !== undefined) this.armSlotIdleTimer(slot, remote)
  }

  bindDialProgress(
    targetDeviceId: string,
    signal: AbortSignal | undefined,
    attach: (runId: number | undefined) => void,
    initialRunId?: number,
  ): () => void {
    const dial = this.peerSlots.get(targetDeviceId)?.dial
    if (dial === undefined || dial.controller.signal !== signal) return () => undefined
    dial.attachProgress = attach
    if (initialRunId !== undefined && dial.progressRunId === undefined) {
      dial.progressRunId = initialRunId
    }
    if (!dial.foreground) {
      if (initialRunId !== undefined || dial.progressRunId !== undefined) {
        dial.progressRunId = undefined
        attach(undefined)
      }
    } else if (dial.progressRunId !== undefined) {
      attach(dial.progressRunId)
    }
    return () => {
      if (dial.attachProgress === attach) dial.attachProgress = undefined
    }
  }

  pinUiRemote(remote: ConnectedRemote): void {
    let leases = this.remoteLeases.get(remote)
    if (leases === undefined) {
      leases = { ui: true, tools: 0, borrow: 0 }
      this.remoteLeases.set(remote, leases)
    } else {
      leases.ui = true
    }
    const slot = this.peerSlots.get(remote.target.deviceId)
    if (slot?.remote === remote) this.clearSlotIdleTimer(slot)
    const gatewayBaseUrl = this.resolveRemoteGatewayUrl(remote, slot)
    if (gatewayBaseUrl !== undefined) {
      const gw = this.gatewayStates.get(gatewayBaseUrl)
      if (gw !== undefined) this.wakeLegacyWaiters(gw)
    }
  }

  async unpinUiRemote(remote: ConnectedRemote, closeIfIdle: boolean): Promise<void> {
    const leases = this.remoteLeases.get(remote)
    if (leases === undefined) {
      // Untracked/injected remote (e.g. direct unit-test injection).
      await remote.client.close()
      return
    }
    leases.ui = false
    if (this.remoteLeaseHeld(leases)) return
    const slot = this.peerSlots.get(remote.target.deviceId)
    if (closeIfIdle || slot?.remote !== remote) {
      await this.closePooledRemote(remote)
      return
    }
    this.armSlotIdleTimer(slot, remote)
  }

  resetGatewayStates(): void {
    for (const state of this.gatewayStates.values()) {
      state.resolveProbe?.()
      for (const wake of state.legacyWaiters) wake()
      state.legacyWaiters.clear()
    }
    this.gatewayStates.clear()
  }

  async closeAllPooledConnections(): Promise<void> {
    const remotes = new Set<ConnectedRemote>(this.remoteLeases.keys())
    for (const slot of this.peerSlots.values()) {
      this.clearSlotIdleTimer(slot)
      if (slot.remote !== undefined) remotes.add(slot.remote)
      if (slot.dial !== undefined) {
        slot.dial.aborted = true
        slot.dial.controller.abort(new ClientModeError('CANCELLED', 'The Remote session was closed.'))
      }
    }
    this.peerSlots.clear()
    this.remoteLeases.clear()
    const results = await Promise.allSettled([...remotes].map(remote => remote.client.close()))
    const failure = results.find(result => result.status === 'rejected')
    if (failure?.status === 'rejected') throw failure.reason
  }

  onGatewayParallelConnections(gatewayBaseUrl: string, supported: boolean): void {
    const gw = this.getOrCreateGatewayState(gatewayBaseUrl)
    gw.parallelConnections = supported
    if (supported) gw.legacyActiveHostId = undefined
    const resolveProbe = gw.resolveProbe
    gw.probeFlight = undefined
    gw.resolveProbe = undefined
    resolveProbe?.()
    this.wakeLegacyWaiters(gw)
  }

  async beforeGatewayConnect(
    gatewayBaseUrl: string,
    targetDeviceId: string,
    signal: AbortSignal | undefined,
    options: { background?: boolean },
  ): Promise<((succeeded: boolean) => void) | void> {
    const slot = this.peerSlots.get(targetDeviceId)
    if (slot !== undefined) slot.gatewayBaseUrl = gatewayBaseUrl

    while (true) {
      signal?.throwIfAborted()
      if (this.context.isClosed()) throw new ClientModeError('CANCELLED', 'The Remote runtime is closed.')
      const gw = this.getOrCreateGatewayState(gatewayBaseUrl)

      if (gw.parallelConnections === true) return undefined

      if (gw.parallelConnections === undefined) {
        if (gw.probeFlight !== undefined) {
          await waitCancellable(gw.probeFlight, signal)
          continue
        }
        return this.acquireLegacyGatewayProbe(gw, targetDeviceId)
      }

      // Confirmed legacy single-socket gateway (`parallelConnections === false`).
      await this.prepareLegacyGatewaySwitch(gatewayBaseUrl, targetDeviceId, slot, signal, options)

      if (this.isLegacyGatewayBusy(gw, gatewayBaseUrl, targetDeviceId)) {
        await this.waitForLegacyGatewaySlot(gw, signal)
        continue
      }

      await this.closeIdleHostsOnGateway(gatewayBaseUrl, targetDeviceId, false)
      signal?.throwIfAborted()
      if (this.isLegacyGatewayBusy(gw, gatewayBaseUrl, targetDeviceId)) continue
      return this.claimLegacyGatewaySlot(gw, targetDeviceId)
    }
  }

  private getOrCreateSlot(targetDeviceId: string): PeerConnectionSlot {
    let slot = this.peerSlots.get(targetDeviceId)
    if (slot === undefined) {
      slot = { targetDeviceId }
      this.peerSlots.set(targetDeviceId, slot)
    }
    return slot
  }

  private getOrCreateGatewayState(gatewayBaseUrl: string): GatewayPoolState {
    let state = this.gatewayStates.get(gatewayBaseUrl)
    if (state === undefined) {
      state = { legacyWaiters: new Set() }
      this.gatewayStates.set(gatewayBaseUrl, state)
    }
    return state
  }

  private resolveRemoteGatewayUrl(remote: ConnectedRemote, slot = this.peerSlots.get(remote.target.deviceId)): string | undefined {
    return remote.gatewayBaseUrl ?? slot?.gatewayBaseUrl
  }

  private clearSlotIdleTimer(slot: PeerConnectionSlot): void {
    if (slot.idleTimer !== undefined) {
      clearTimeout(slot.idleTimer)
      slot.idleTimer = undefined
    }
  }

  private armSlotIdleTimer(slot: PeerConnectionSlot, remote: ConnectedRemote): void {
    this.clearSlotIdleTimer(slot)
    if (this.context.isClosed() || this.context.sessionLifetimeSignal().aborted) {
      void this.closePooledRemote(remote)
      return
    }
    const timer = setTimeout(() => {
      if (slot.idleTimer === timer) slot.idleTimer = undefined
      if (slot.remote !== remote) return
      const leases = this.remoteLeases.get(remote)
      if (leases !== undefined && this.remoteLeaseHeld(leases)) return
      if (slot.dial !== undefined && slot.dial.waiters.size > 0) return
      void this.closePooledRemote(remote)
    }, this.poolIdleTimeoutMs)
    timer.unref?.()
    slot.idleTimer = timer
  }

  joinDial(
    dial: PeerDialAttempt,
    signal: AbortSignal,
    options: { foreground: boolean; leaseKind: DialLeaseKind },
  ): Promise<ConnectedRemote> {
    if (signal.aborted) {
      return Promise.reject(new ClientModeError('CANCELLED', 'The Remote connection request was superseded or closed.'))
    }
    if (options.foreground && !dial.foreground) {
      this.promoteDialToForeground(dial)
    }
    return new Promise<ConnectedRemote>((resolve, reject) => {
      const waiter: PeerDialWaiter = {
        foreground: options.foreground,
        leaseKind: options.leaseKind,
        resolve,
        reject,
        cleanup: () => signal.removeEventListener('abort', onAbort),
      }
      const onAbort = () => this.handleDialWaiterAbort(dial, waiter, reject)
      dial.waiters.add(waiter)
      signal.addEventListener('abort', onAbort, { once: true })
    })
  }

  private promoteDialToForeground(dial: PeerDialAttempt): void {
    dial.foreground = true
    const runId = ++this.context.connectionProgressRun
    dial.progressRunId = runId
    if (dial.attachProgress !== undefined) {
      dial.attachProgress(runId)
    } else {
      this.context.connectionProgress = { runId, targetDeviceId: dial.targetDeviceId, phase: 'checking-host' }
    }
    this.wakeSlotLegacyWaiters(dial.targetDeviceId)
  }

  private clearDialProgress(dial: PeerDialAttempt): void {
    const runId = dial.progressRunId
    dial.progressRunId = undefined
    dial.attachProgress?.(undefined)
    if (runId !== undefined) this.context.connection.clearConnectionProgress(runId)
  }

  private handleDialWaiterAbort(
    dial: PeerDialAttempt,
    waiter: PeerDialWaiter,
    reject: (error: unknown) => void,
  ): void {
    if (!dial.waiters.delete(waiter)) return
    waiter.cleanup()
    const hadForeground = dial.foreground
    if (dial.waiters.size === 0) {
      dial.aborted = true
      dial.foreground = false
      this.clearDialProgress(dial)
      dial.controller.abort(new ClientModeError('CANCELLED', 'The Remote connection request was superseded or closed.'))
    } else if (waiter.foreground && ![...dial.waiters].some(item => item.foreground)) {
      dial.foreground = false
      this.clearDialProgress(dial)
    }
    if (hadForeground && !dial.foreground) {
      this.wakeSlotLegacyWaiters(dial.targetDeviceId)
    }
    reject(new ClientModeError('CANCELLED', 'The Remote connection request was superseded or closed.'))
  }

  private wakeSlotLegacyWaiters(targetDeviceId: string): void {
    const gatewayBaseUrl = this.peerSlots.get(targetDeviceId)?.gatewayBaseUrl
    if (gatewayBaseUrl === undefined) return
    const gw = this.gatewayStates.get(gatewayBaseUrl)
    if (gw !== undefined) this.wakeLegacyWaiters(gw)
  }

  private startDial(
    slot: PeerConnectionSlot,
    signal: AbortSignal,
    options: { foreground: boolean; leaseKind: DialLeaseKind },
  ): Promise<ConnectedRemote> {
    const controller = new AbortController()
    const onSessionAbort = () => {
      dial.aborted = true
      controller.abort(new ClientModeError('CANCELLED', 'The Remote session was closed.'))
    }
    this.context.sessionLifetimeSignal().addEventListener('abort', onSessionAbort, { once: true })

    const dial: PeerDialAttempt = {
      targetDeviceId: slot.targetDeviceId,
      controller,
      waiters: new Set(),
      foreground: options.foreground,
      aborted: false,
      settled: Promise.resolve(),
    }
    slot.dial = dial

    const promise = this.joinDial(dial, signal, options)
    dial.settled = this.runDialAttempt(slot, dial, options.foreground, onSessionAbort)
    return promise
  }

  private async runDialAttempt(
    slot: PeerConnectionSlot,
    dial: PeerDialAttempt,
    foreground: boolean,
    onSessionAbort: () => void,
  ): Promise<void> {
    try {
      const remote = await this.context.connection.connect(
        slot.targetDeviceId,
        dial.controller.signal,
        foreground ? undefined : { background: true },
      )
      if (dial.aborted || dial.controller.signal.aborted || this.context.isClosed() || dial.waiters.size === 0) {
        await this.discardDialRemote(
          slot,
          dial,
          remote,
          new ClientModeError('CANCELLED', 'The Remote connection request was superseded or closed.'),
        )
        return
      }
      if (!isRemoteAlive(remote)) {
        await this.discardDialRemote(
          slot,
          dial,
          remote,
          new ClientModeError('TRANSPORT_CLOSED', 'The Remote connection closed before it became ready.', true),
        )
        return
      }
      this.settleDialSuccess(slot, dial, remote)
    } catch (error) {
      if (!dial.aborted && !dial.controller.signal.aborted && !this.context.connected()
        && this.context.gatewayTargetDeviceId() === slot.targetDeviceId) {
        this.context.noteClientAuthFailure(error)
      }
      this.rejectDialWaiters(dial, error)
    } finally {
      this.context.sessionLifetimeSignal().removeEventListener('abort', onSessionAbort)
      if (slot.dial === dial) slot.dial = undefined
      if (slot.remote === undefined && slot.dial === undefined && this.peerSlots.get(slot.targetDeviceId) === slot) {
        this.peerSlots.delete(slot.targetDeviceId)
      }
    }
  }

  private async discardDialRemote(
    slot: PeerConnectionSlot,
    dial: PeerDialAttempt,
    remote: ConnectedRemote,
    error: Error,
  ): Promise<void> {
    await remote.client.close().catch(() => undefined)
    const gwUrl = this.resolveRemoteGatewayUrl(remote, slot)
    if (gwUrl !== undefined) this.releaseLegacyGatewayOwner(gwUrl, slot.targetDeviceId)
    this.rejectDialWaiters(dial, error)
  }

  private settleDialSuccess(slot: PeerConnectionSlot, dial: PeerDialAttempt, remote: ConnectedRemote): void {
    const leases: PeerLeases = { ui: false, tools: 0, borrow: 0 }
    this.remoteLeases.set(remote, leases)
    const previousSlotRemote = slot.remote
    if (previousSlotRemote !== undefined && previousSlotRemote !== remote) {
      this.clearSlotIdleTimer(slot)
      const prevLeases = this.remoteLeases.get(previousSlotRemote)
      if (prevLeases === undefined || !this.remoteLeaseHeld(prevLeases)) {
        void this.closePooledRemote(previousSlotRemote)
      }
    }
    slot.remote = remote
    if (remote.gatewayBaseUrl !== undefined) slot.gatewayBaseUrl = remote.gatewayBaseUrl
    if (typeof remote.client.onClose === 'function') {
      remote.client.onClose(error => this.handlePoolRemoteClose(remote, error))
    }
    const activeWaiters = [...dial.waiters]
    dial.waiters.clear()
    for (const waiter of activeWaiters) {
      waiter.cleanup()
      this.addRemoteLeaseTo(leases, waiter.leaseKind)
    }
    for (const waiter of activeWaiters) {
      waiter.resolve(remote)
    }
  }

  private rejectDialWaiters(dial: PeerDialAttempt, error: unknown): void {
    const activeWaiters = [...dial.waiters]
    dial.waiters.clear()
    for (const waiter of activeWaiters) {
      waiter.cleanup()
      waiter.reject(error)
    }
  }

  /** Whether these leases keep the connection open for any reason. */
  private remoteLeaseHeld(leases: PeerLeases): boolean {
    return leases.ui || leases.tools > 0 || leases.borrow > 0
  }

  /** Add one lease of the given kind to an existing counter. */
  private addRemoteLeaseTo(leases: PeerLeases, kind: DialLeaseKind): void {
    if (kind === 'tool') leases.tools += 1
    else if (kind === 'borrow') leases.borrow += 1
  }

  /** Take one lease on a live connection, creating its counters if needed. */
  private addRemoteLease(remote: ConnectedRemote, kind: DialLeaseKind): void {
    if (kind === 'none') return
    const leases = this.remoteLeases.get(remote) ?? { ui: false, tools: 0, borrow: 0 }
    this.addRemoteLeaseTo(leases, kind)
    this.remoteLeases.set(remote, leases)
  }

  private wakeLegacyWaitersIfPinnedUiDrained(leases: PeerLeases, gw: GatewayPoolState | undefined): void {
    // A foreground Host switch on a legacy gateway may be waiting for the
    // previous UI Host's background tool/borrow leases to drain before closing it.
    if (leases.tools === 0 && leases.borrow === 0 && gw?.parallelConnections === false && gw.legacyWaiters.size > 0) {
      this.wakeLegacyWaiters(gw)
    }
  }

  private shouldCloseReleasedRemote(
    slot: PeerConnectionSlot | undefined,
    remote: ConnectedRemote,
    gw: GatewayPoolState | undefined,
    closeIfUnused: boolean,
  ): boolean {
    if (closeIfUnused || slot?.remote !== remote || this.context.isClosed() || this.context.sessionLifetimeSignal().aborted) {
      return true
    }
    return gw?.parallelConnections === false && gw.legacyWaiters.size > 0
  }

  private detachPooledRemote(remote: ConnectedRemote): string | undefined {
    this.remoteLeases.delete(remote)
    const slot = this.peerSlots.get(remote.target.deviceId)
    const gatewayBaseUrl = this.resolveRemoteGatewayUrl(remote, slot)
    if (slot?.remote === remote) {
      this.clearSlotIdleTimer(slot)
      slot.remote = undefined
      if (slot.dial === undefined && this.peerSlots.get(remote.target.deviceId) === slot) {
        this.peerSlots.delete(remote.target.deviceId)
      }
    }
    return gatewayBaseUrl
  }

  private purgePooledRemote(remote: ConnectedRemote): void {
    const gatewayBaseUrl = this.detachPooledRemote(remote)
    if (gatewayBaseUrl !== undefined) {
      this.releaseLegacyGatewayOwner(gatewayBaseUrl, remote.target.deviceId)
    }
  }

  private async closePooledRemote(remote: ConnectedRemote): Promise<void> {
    const gatewayBaseUrl = this.detachPooledRemote(remote)
    try {
      await remote.client.close()
    } finally {
      if (gatewayBaseUrl !== undefined) {
        this.releaseLegacyGatewayOwner(gatewayBaseUrl, remote.target.deviceId)
      }
    }
  }

  private handlePoolRemoteClose(remote: ConnectedRemote, error?: Error): void {
    this.purgePooledRemote(remote)
    this.context.onRemoteClose(remote, error)
  }

  private wakeLegacyWaiters(gw: GatewayPoolState): void {
    for (const wake of [...gw.legacyWaiters]) {
      gw.legacyWaiters.delete(wake)
      wake()
    }
  }

  private releaseLegacyGatewayOwner(gatewayBaseUrl: string, hostId: string): void {
    const gw = this.gatewayStates.get(gatewayBaseUrl)
    if (gw === undefined) return
    if (gw.legacyActiveHostId === hostId) {
      const slot = this.peerSlots.get(hostId)
      const leases = slot?.remote === undefined ? undefined : this.remoteLeases.get(slot.remote)
      const stillActive = slot?.remote !== undefined && leases !== undefined && this.remoteLeaseHeld(leases)
      if (!stillActive) {
        gw.legacyActiveHostId = undefined
      }
    }
    this.wakeLegacyWaiters(gw)
  }

  private isHostUiPinnedOnGateway(gatewayBaseUrl: string, excludeHostId: string): boolean {
    const connected = this.context.connected()
    if (connected !== undefined && connected.target.deviceId !== excludeHostId
      && this.resolveRemoteGatewayUrl(connected) === gatewayBaseUrl) {
      return true
    }
    if (this.hasPinnedUiLeaseOnGateway(gatewayBaseUrl, excludeHostId)) return true
    return this.hasForegroundDialOnGateway(gatewayBaseUrl, excludeHostId)
  }

  private hasPinnedUiLeaseOnGateway(gatewayBaseUrl: string, excludeHostId: string): boolean {
    for (const [remote, leases] of this.remoteLeases) {
      if (!leases.ui || remote.target.deviceId === excludeHostId) continue
      if (this.resolveRemoteGatewayUrl(remote) === gatewayBaseUrl) return true
    }
    return false
  }

  private hasForegroundDialOnGateway(gatewayBaseUrl: string, excludeHostId: string): boolean {
    for (const [hostId, slot] of this.peerSlots) {
      if (hostId === excludeHostId || slot.gatewayBaseUrl !== gatewayBaseUrl) continue
      if (slot.dial !== undefined && !slot.dial.aborted && slot.dial.foreground) return true
    }
    return false
  }

  private hasOtherActiveHostOnGateway(gatewayBaseUrl: string, excludeHostId: string): boolean {
    for (const [hostId, slot] of this.peerSlots) {
      if (hostId === excludeHostId || slot.gatewayBaseUrl !== gatewayBaseUrl) continue
      if (slot.remote !== undefined) {
        const leases = this.remoteLeases.get(slot.remote)
        if (leases !== undefined && this.remoteLeaseHeld(leases)) return true
      }
    }
    return false
  }

  private async closeIdleHostsOnGateway(gatewayBaseUrl: string, excludeHostId: string, includeUnleasedUi = false): Promise<void> {
    const toClose: ConnectedRemote[] = []
    for (const [hostId, slot] of this.peerSlots) {
      if (hostId === excludeHostId || slot.gatewayBaseUrl !== gatewayBaseUrl) continue
      if (slot.remote === undefined) continue
      const leases = this.remoteLeases.get(slot.remote)
      // A borrowed stream keeps its connection regardless of the UI lease: the
      // reply is still streaming and closing it would abort the call.
      if (leases === undefined || !this.remoteLeaseHeld(leases)
        || (includeUnleasedUi && leases.tools === 0 && leases.borrow === 0)) {
        toClose.push(slot.remote)
      }
    }
    if (toClose.length > 0) {
      await Promise.allSettled(toClose.map(remote => this.closePooledRemote(remote)))
    }
  }

  private acquireLegacyGatewayProbe(gw: GatewayPoolState, targetDeviceId: string): (succeeded: boolean) => void {
    let resolveProbe!: () => void
    const probeFlight = new Promise<void>(resolve => { resolveProbe = resolve })
    gw.probeFlight = probeFlight
    gw.resolveProbe = resolveProbe
    gw.legacyActiveHostId = targetDeviceId
    return (succeeded: boolean) => {
      if (gw.probeFlight === probeFlight) {
        gw.probeFlight = undefined
        gw.resolveProbe = undefined
        resolveProbe()
      }
      if (!succeeded && gw.legacyActiveHostId === targetDeviceId) {
        gw.legacyActiveHostId = undefined
      }
      this.wakeLegacyWaiters(gw)
    }
  }

  private async prepareLegacyGatewaySwitch(
    gatewayBaseUrl: string,
    targetDeviceId: string,
    slot: PeerConnectionSlot | undefined,
    signal: AbortSignal | undefined,
    options: { background?: boolean },
  ): Promise<void> {
    if (!this.isHostUiPinnedOnGateway(gatewayBaseUrl, targetDeviceId)) return
    const isForeground = !options.background || (slot?.dial?.foreground === true)
    if (!isForeground) {
      throw new ClientModeError(
        'PARALLEL_CONNECTIONS_UNSUPPORTED',
        'The connected Server does not support concurrent multi-Host connections while Remote UI is active. Switch Remote UI to Local mode or upgrade the Server.',
        false,
      )
    }
    // Foreground UI switch on a legacy gateway: close the previous UI Host
    // if it has no active background tool leases before opening the next socket.
    await this.closeIdleHostsOnGateway(gatewayBaseUrl, targetDeviceId, true)
    signal?.throwIfAborted()
  }

  private isLegacyGatewayBusy(gw: GatewayPoolState, gatewayBaseUrl: string, targetDeviceId: string): boolean {
    return (gw.legacyActiveHostId !== undefined && gw.legacyActiveHostId !== targetDeviceId)
      || this.hasOtherActiveHostOnGateway(gatewayBaseUrl, targetDeviceId)
  }

  private async waitForLegacyGatewaySlot(gw: GatewayPoolState, signal: AbortSignal | undefined): Promise<void> {
    let wake!: () => void
    const waitPromise = new Promise<void>(resolve => {
      wake = resolve
      gw.legacyWaiters.add(resolve)
    })
    try {
      await waitCancellable(waitPromise, signal)
    } finally {
      gw.legacyWaiters.delete(wake)
    }
  }

  private claimLegacyGatewaySlot(gw: GatewayPoolState, targetDeviceId: string): (succeeded: boolean) => void {
    gw.legacyActiveHostId = targetDeviceId
    return (succeeded: boolean) => {
      if (!succeeded && gw.legacyActiveHostId === targetDeviceId) {
        gw.legacyActiveHostId = undefined
      }
      this.wakeLegacyWaiters(gw)
    }
  }
}
