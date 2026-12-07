import type { ServerResponse } from 'node:http'
import { DesktopWorkspaceDownload } from './desktop-workspace-download.js'
import { parseCodexSessionId } from './codex/session-id.js'
import { uploadRemoteBuffer } from './remote-file-upload.js'
import { workspaceUploadMaxBytes } from './workspace-transfer-limits.js'
import { uploadLocalMentions } from './local-mention-upload.js'
import type { ControlResult } from './control-result.js'
import { AgentAcpClient, CodexRemoteClient } from '@dsh-remote/client-core'
import { dshWebServicePortsSchema, type PluginRouteCallResult } from '@dsh-remote/protocol'
import type { RtcPeerConnectionFactory } from '@dsh-remote/webrtc'
import type { AcpVirtualWorkspaceView } from './acp/virtual-harness.js'
import { acpCwdWorkspaceId, AcpVirtualHarness, discoverAcpVirtualWorkspaces } from './acp/virtual-harness.js'
import type { HarnessMode } from './harness-target.js'
import { hasAcpFeature, probeRemoteHostFeatures, remoteHostFeatures } from './client-capabilities.js'
import { ClientCodexStreams } from './client-codex-streams.js'
import { ClientConnection, type ConnectionPhaseUpdate } from './client-connection.js'
import { ClientReconnect } from './client-reconnect.js'
import { ClientControl } from './client-control.js'
import type {
  CodexLoopbackStream,
  ConnectedRemote,
  ConnectionProgressState,
  HostAuthorizationControl,
  HostConnectionHandle,
  RemoteDeviceView,
  RemoteDirectoryListing,
  RemoteHostFeatures,
  RemoteWorkspaceSelection,
  RemoteWorkspaceView,
} from './client-runtime-contract.js'
import { ClientModeError, UploadSizeError, HOST_AUTHORIZATION_ERRORS, fail, record, shortId } from './client-runtime-contract.js'
import {
  readRemoteWorkspaceBaseline,
  remoteWorkspaceTitle,
  workspaceRecordId,
} from './client-workspace-queries.js'
import type { CodexVirtualWorkspaceView } from './codex/virtual-harness.js'
import {
  codexProjectWorkspaceId,
  CodexVirtualHarness,
  discoverCodexVirtualWorkspaces,
} from './codex/virtual-harness.js'
import type { ResolvedConfig } from './config.js'
import type { HostWebServerLike } from './control-route.js'
import { registerControlRoute } from './control-route.js'
import { harnessSessionGeneration } from './harness-version.js'
import type { HostIdentity, IdentityStore } from './identity-store.js'
import { uuidV7 } from './ids.js'
import type { SafeLogger } from './logging.js'
import { LoopbackPreview } from './loopback-preview.js'
import { RemoteTypertGateway } from './remote-typert-gateway.js'
import {
  AcpSessionHistoryCache,
  CodexSessionHistoryCache,
  RemoteSessionHistoryCache,
} from './session-history-cache.js'
import { safeErrorCode } from './safe-error.js'
import { RemoteSessionTools, type SessionToolOperation } from './remote-session-tools.js'
import type { AccountVerification, OAuthProvider } from './server-api.js'
import { ClientServerApi } from './server-api.js'
import type { TypertGatewayLike } from './typert-gateway-contract.js'
import { TypertGatewaySwitch } from './typert-gateway-switch.js'
import type { WeriftFactoryOptions } from './werift-rtc.js'
import { loadNodeRtcFactory } from './werift-rtc.js'
// sole import of the lending/borrowing module here.
// Borrowed-model transport types.
import type { BorrowTransport, SharedModel } from './model-share/index.js'
import {
  MODEL_SHARE_ATTACH_MAX_BYTES,
  modelShareChunkResponseSchema,
  modelShareListResponseSchema,
  modelShareOpenResponseSchema,
} from './model-share/protocol.js'

type PeerLeaseKind = 'ui' | 'borrow' | 'tools'

interface PeerDialAttempt {
  promise: Promise<ConnectedRemote>
  controller: AbortController
  waiters: Set<symbol>
  uiWaiters: Set<symbol>
  targetDeviceId: string
  // The latest physical phase of this attempt. Recorded even for background
  // dials so a foreground selection that joins later can read the real stage.
  progress?: ConnectionPhaseUpdate
  // The progress run currently displayed, only while a foreground selection is
  // attached. Undefined means this dial produces no UI progress.
  progressRunId?: number
  // Whether the dial promise has settled, and whether it produced a connection
  // that waiters still have to claim. A delivered connection stays owned by the
  // dial until every waiter has either taken a lease or left.
  settled: boolean
  delivered: boolean
}

interface PeerLeases {
  ui: boolean
  borrow: number
  tools: number
}

interface PeerConnectionSlot {
  remote?: ConnectedRemote
  dial?: PeerDialAttempt
  // Counters belong to the connection instance that was granted the lease.
  // A slot can be re-pointed at a replacement while older leases are still open.
  leases: Map<ConnectedRemote, PeerLeases>
}

function isRemoteAlive(remote: ConnectedRemote): boolean {
  return remote.client.getStats?.().connected !== false
}

function awaitWithSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    return Promise.reject(signal.reason instanceof Error
      ? signal.reason
      : new ClientModeError('CANCELLED', 'The Remote connection request was cancelled.'))
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(signal.reason instanceof Error
        ? signal.reason
        : new ClientModeError('CANCELLED', 'The Remote connection request was cancelled.'))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      value => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      error => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      },
    )
  })
}

export class ClientModeRuntime {
  private getOrCreatePeerSlot(hostId: string): PeerConnectionSlot {
    let slot = this.peerSlots.get(hostId)
    if (slot === undefined) {
      slot = { leases: new Map() }
      this.peerSlots.set(hostId, slot)
    }
    return slot
  }

  private hasActiveSlotLeases(slot: PeerConnectionSlot): boolean {
    for (const leases of slot.leases.values()) {
      if (leases.ui || leases.borrow > 0 || leases.tools > 0) return true
    }
    return false
  }

  private connectionHasLease(slot: PeerConnectionSlot, remote: ConnectedRemote): boolean {
    const leases = slot.leases.get(remote)
    return leases !== undefined && (leases.ui || leases.borrow > 0 || leases.tools > 0)
  }

  // Whether a single connection instance must stay open. Ownership is per
  // instance: another connection's leases in the slot never keep this one alive,
  // and this one's own leases never justify closing a sibling.
  private connectionOwned(slot: PeerConnectionSlot, remote: ConnectedRemote): boolean {
    return this.connectionHasLease(slot, remote)
      || this.connected === remote
      || (slot.dial !== undefined && slot.remote === remote && slot.dial.waiters.size > 0)
  }

  private hasBorrowLease(slot: PeerConnectionSlot | undefined): boolean {
    if (slot === undefined) return false
    for (const leases of slot.leases.values()) {
      if (leases.borrow > 0) return true
    }
    return false
  }

  private findLeaseSlot(remote: ConnectedRemote): PeerConnectionSlot | undefined {
    for (const slot of this.peerSlots.values()) {
      if (slot.leases.has(remote)) return slot
    }
    return undefined
  }

  private addSlotLease(slot: PeerConnectionSlot, remote: ConnectedRemote, lease: PeerLeaseKind): void {
    let leases = slot.leases.get(remote)
    if (leases === undefined) {
      leases = { ui: false, borrow: 0, tools: 0 }
      slot.leases.set(remote, leases)
    }
    if (lease === 'ui') leases.ui = true
    else if (lease === 'borrow') leases.borrow += 1
    else leases.tools += 1
  }

  private async connect(
    targetDeviceId: string,
    signal?: AbortSignal,
    options?: { background?: boolean; isBackground?: () => boolean; onProgress?: (update: ConnectionPhaseUpdate) => void },
  ): Promise<ConnectedRemote> {
    const connectionSignal = signal ?? this.remoteLifetime.signal
    connectionSignal.throwIfAborted()
    if (this.identity === undefined) await this.ensureIdentity()
    const background = options?.isBackground?.() ?? options?.background ?? false
    const remote = await this.connection.connect(targetDeviceId, connectionSignal, {
      onProgress: options?.onProgress,
    }).catch(error => {
      if (!connectionSignal.aborted && !background && !this.connected && this.gatewaySwitch.status().target?.deviceId === targetDeviceId) {
        this.noteClientAuthFailure(error)
      }
      throw error
    })
    if (connectionSignal.aborted || this.closed) {
      await remote.client.close().catch(() => undefined)
      throw new ClientModeError('CANCELLED', 'The Remote connection request was superseded or closed.')
    }
    if (!isRemoteAlive(remote)) {
      await remote.client.close().catch(() => undefined)
      throw new ClientModeError('TRANSPORT_CLOSED', 'The Remote connection closed before it became ready.', true)
    }
    remote.client.onClose?.(error => this.handleRemoteClose(remote, error))
    return remote
  }

  private startPeerDial(
    hostId: string,
    slot: PeerConnectionSlot,
    background: boolean,
    firstWaiter: symbol,
    firstWaiterWantsProgress: boolean,
  ): PeerDialAttempt {
    const controller = new AbortController()
    const sessionLifetime = this.sessionLifetime
    const onSessionAbort = () => controller.abort(sessionLifetime.signal.reason)
    sessionLifetime.signal.addEventListener('abort', onSessionAbort, { once: true })
    const dial: PeerDialAttempt = {
      controller,
      waiters: new Set([firstWaiter]),
      uiWaiters: firstWaiterWantsProgress ? new Set([firstWaiter]) : new Set(),
      targetDeviceId: hostId,
      settled: false,
      delivered: false,
      promise: undefined as never,
    }
    dial.promise = (async () => {
      try {
        const remote = await this.connect(hostId, controller.signal, {
          background,
          isBackground: () => background && dial.uiWaiters.size === 0,
          onProgress: update => {
            dial.progress = update
            this.publishDialProgress(dial)
          },
        })
        if (controller.signal.aborted || this.closed || dial.waiters.size === 0) {
          await remote.client.close().catch(() => undefined)
          throw new ClientModeError('CANCELLED', 'The Remote connection request was superseded or closed.')
        }
        if (!isRemoteAlive(remote)) {
          await remote.client.close().catch(() => undefined)
          throw new ClientModeError('TRANSPORT_CLOSED', 'The Remote connection closed before it became ready.', true)
        }
        slot.remote = remote
        dial.delivered = true
        return remote
      } finally {
        sessionLifetime.signal.removeEventListener('abort', onSessionAbort)
        dial.settled = true
        if (!dial.delivered) {
          // The dial produced no connection to hand off; release the slot now so
          // a later caller starts a fresh attempt instead of inheriting this error.
          if (slot.dial === dial) slot.dial = undefined
          await this.closeUnleasedSlotRemote(hostId, slot)
        } else {
          // A delivered connection stays owned by the dial until its waiters
          // finish claiming it. Only the last waiter to leave releases the slot.
          await this.settleDeliveredDial(hostId, slot, dial)
        }
      }
    })()
    // Keep background rejection observed when all callers cancel before settlement.
    void dial.promise.catch(() => undefined)
    return dial
  }

  private async settleDeliveredDial(hostId: string, slot: PeerConnectionSlot, dial: PeerDialAttempt): Promise<void> {
    if (slot.dial !== dial) return
    // A cancelled dial keeps ownership of the slot until its connect settles, so
    // no competing physical connection can start behind a half-finished attempt.
    if (!dial.settled) return
    if (dial.waiters.size > 0) return
    slot.dial = undefined
    await this.closeUnleasedSlotRemote(hostId, slot)
  }

  /** Attach a foreground selection to this dial's live progress and publish the stage it already reached. */
  private attachDialProgress(dial: PeerDialAttempt): number {
    const runId = this.connectionProgressRun + 1
    this.connectionProgressRun = runId
    dial.progressRunId = runId
    if (dial.progress !== undefined) {
      this.connectionProgress = {
        runId,
        targetDeviceId: dial.targetDeviceId,
        phase: dial.progress.phase,
        ...(dial.progress.activeTransports === undefined
          ? {}
          : { activeTransports: [...dial.progress.activeTransports] }),
      }
    }
    return runId
  }

  private publishDialProgress(dial: PeerDialAttempt): void {
    // Only the most recent foreground selection owns what `status` reports.
    if (dial.progressRunId === undefined || dial.progress === undefined) return
    if (dial.progressRunId !== this.connectionProgressRun) return
    this.connectionProgress = {
      runId: dial.progressRunId,
      targetDeviceId: dial.targetDeviceId,
      phase: dial.progress.phase,
      ...(dial.progress.activeTransports === undefined
        ? {}
        : { activeTransports: [...dial.progress.activeTransports] }),
    }
  }

  private detachDialProgress(dial: PeerDialAttempt, runId: number): void {
    if (dial.progressRunId === runId) dial.progressRunId = undefined
    if (this.connectionProgress?.runId === runId) this.connectionProgress = undefined
  }

  private clearConnectionProgress(runId: number | undefined): void {
    if (runId === undefined) return
    if (this.connectionProgress?.runId === runId) this.connectionProgress = undefined
  }

  private async acquirePeerSlot(
    hostId: string,
    lease: PeerLeaseKind,
    signal?: AbortSignal,
    options: { background?: boolean; uiProgress?: boolean } = {},
  ): Promise<ConnectedRemote> {
    const activeSignal = signal === undefined
      ? this.sessionLifetime.signal
      : AbortSignal.any([signal, this.sessionLifetime.signal])
    while (true) {
      activeSignal.throwIfAborted()
      if (this.closed) throw new ClientModeError('CANCELLED', 'The Remote runtime is closed.')
      const slot = this.getOrCreatePeerSlot(hostId)
      if (slot.remote !== undefined && !isRemoteAlive(slot.remote)) {
        slot.remote = undefined
      }
      const connected = this.connected
      if (slot.remote === undefined && connected?.target.deviceId === hostId && isRemoteAlive(connected)) {
        slot.remote = connected
        this.addSlotLease(slot, connected, 'ui')
      }
      if (slot.remote !== undefined) {
        this.addSlotLease(slot, slot.remote, lease)
        return slot.remote
      }
      let dial = slot.dial
      if (dial !== undefined && dial.controller.signal.aborted) {
        // A cancelled dial keeps ownership of the slot until its connect settles.
        // Wait for that cleanup instead of reusing the cancelled attempt or
        // starting a competing physical connection, but stay cancellable while
        // a superseded dial is still winding down.
        try {
          await awaitWithSignal(dial.promise.catch(() => undefined), activeSignal)
        } catch (error) {
          activeSignal.throwIfAborted()
          throw error
        }
        continue
      }
      const waiter = Symbol()
      if (dial === undefined) {
        dial = this.startPeerDial(hostId, slot, options.background ?? false, waiter, options.uiProgress === true)
        slot.dial = dial
      } else {
        dial.waiters.add(waiter)
        if (options.uiProgress) dial.uiWaiters.add(waiter)
      }
      // A foreground waiter observes the real dial stage, even when a background
      // task started the dial first.
      const uiRunId = options.uiProgress === true ? this.attachDialProgress(dial) : undefined
      let remote: ConnectedRemote
      try {
        remote = await awaitWithSignal(dial.promise, activeSignal)
      } catch (error) {
        dial.waiters.delete(waiter)
        dial.uiWaiters.delete(waiter)
        if (uiRunId !== undefined) this.detachDialProgress(dial, uiRunId)
        if (dial.waiters.size === 0 && !dial.controller.signal.aborted) dial.controller.abort(error)
        await this.settleDeliveredDial(hostId, slot, dial)
        throw error
      }
      dial.waiters.delete(waiter)
      dial.uiWaiters.delete(waiter)
      if (activeSignal.aborted || this.closed) {
        // This waiter left during the handoff window. A delivered connection
        // stays open for the waiters that remain; only the last one closes it.
        if (uiRunId !== undefined) this.detachDialProgress(dial, uiRunId)
        await this.settleDeliveredDial(hostId, slot, dial)
        throw activeSignal.reason instanceof Error
          ? activeSignal.reason
          : new ClientModeError('CANCELLED', 'The Remote connection request was cancelled.')
      }
      const delivered: ConnectedRemote = remote
      // The dial assigned slot.remote asynchronously; re-assert the current
      // pointer against the connection this waiter actually received.
      const currentRemote = slot.remote as ConnectedRemote | undefined
      if (currentRemote === delivered && isRemoteAlive(delivered)) {
        this.addSlotLease(slot, delivered, lease)
        // Leave this selection's progress published; the caller clears it once
        // the connection is promoted, so the "connected" cue survives the switch.
        if (uiRunId !== undefined) delivered.progressRunId = uiRunId
        await this.settleDeliveredDial(hostId, slot, dial)
        return delivered
      }
      if (uiRunId !== undefined) this.detachDialProgress(dial, uiRunId)
      await this.settleDeliveredDial(hostId, slot, dial)
    }
  }

  private async acquireUiCandidate(targetDeviceId: string, signal?: AbortSignal): Promise<ConnectedRemote> {
    const uiSignal = signal === undefined
      ? this.remoteLifetime.signal
      : AbortSignal.any([this.remoteLifetime.signal, signal])
    try {
      return await this.acquirePeerSlot(targetDeviceId, 'tools', uiSignal, { background: false, uiProgress: true })
    } catch (error) {
      // The failing waiter already withdrew its own progress run. Never clear a
      // newer selection's progress for the same host here.
      if (!uiSignal.aborted && !this.closed && !this.connected && this.gatewaySwitch.status().target?.deviceId === targetDeviceId) {
        this.noteClientAuthFailure(error)
      }
      throw error
    }
  }

  private async closeUnleasedSlotRemote(hostId: string, slot: PeerConnectionSlot): Promise<void> {
    // A dial still owns the delivered connection until every waiter has left.
    if (slot.dial !== undefined) return
    const idleRemote = slot.remote
    // Keep the slot's connection only while this instance still has users.
    // Sibling connections' leftover leases decide the slot registration below,
    // never whether this instance is retired.
    if (idleRemote !== undefined && this.connectionOwned(slot, idleRemote)) return
    slot.remote = undefined
    if (this.peerSlots.get(hostId) !== slot) {
      // The slot was replaced while this task was in flight; it must not remove
      // the newer registration, but its own idle remote still needs cleanup.
      if (idleRemote !== undefined && this.connected !== idleRemote) {
        await idleRemote.client.close().catch(() => undefined)
      }
      return
    }
    // The registration is needed only while some connection still holds a lease.
    if (!this.hasActiveSlotLeases(slot)) this.peerSlots.delete(hostId)
    if (idleRemote !== undefined) {
      await idleRemote.client.close().catch(() => undefined)
    }
  }

  private async releasePeerSlotLease(hostId: string, remote: ConnectedRemote, lease: PeerLeaseKind): Promise<void> {
    // Locate the slot by the connection instance that was granted the lease, so
    // a re-pointed slot cannot drop or double-count a newer connection's leases.
    const slot = this.findLeaseSlot(remote)
    if (slot === undefined) {
      // No slot owns this connection any more; the caller still needs the
      // close failure to surface from the teardown that triggered the release.
      if (this.connected !== remote) await remote.client.close()
      return
    }
    const leases = slot.leases.get(remote)
    if (leases !== undefined) {
      if (lease === 'ui') leases.ui = false
      else if (lease === 'borrow') leases.borrow = Math.max(0, leases.borrow - 1)
      else leases.tools = Math.max(0, leases.tools - 1)
      if (!leases.ui && leases.borrow === 0 && leases.tools === 0) slot.leases.delete(remote)
    }
    if (this.connectionOwned(slot, remote)) {
      // This connection instance still has users: a lease, the UI attachment,
      // or a delivered dial that a waiter has not claimed yet. A re-pointed
      // slot's other connections never decide whether this one stays open.
      return
    }
    // This connection instance has no users left. Retire the instance itself,
    // independently of what other connections the slot still tracks.
    if (slot.remote === remote) slot.remote = undefined
    if (slot.remote === undefined && slot.dial === undefined
      && !this.hasActiveSlotLeases(slot) && this.peerSlots.get(hostId) === slot) {
      this.peerSlots.delete(hostId)
    }
    if (this.connected !== remote) await remote.client.close()
  }

  private async releaseUiLease(previous: ConnectedRemote | undefined): Promise<void> {
    if (previous === undefined) return
    await this.releasePeerSlotLease(previous.target.deviceId, previous, 'ui')
  }

  private promoteUiConnection(next: ConnectedRemote): ConnectedRemote | undefined {
    const previous = this.connected
    this.connected = next
    const slot = this.getOrCreatePeerSlot(next.target.deviceId)
    slot.remote = next
    this.addSlotLease(slot, next, 'ui')
    return previous === next ? undefined : previous
  }

  private async closeAllPeerConnections(resetSessionLifetime: boolean): Promise<void> {
    this.sessionLifetime.abort(new ClientModeError('CANCELLED', 'The Remote session was closed.'))
    if (resetSessionLifetime) this.sessionLifetime = new AbortController()
    for (const notify of this.peerDropListeners.values()) {
      for (const listener of notify) listener()
    }
    this.peerDropListeners.clear()
    const closers: Promise<unknown>[] = [this.leaveRemote()]
    for (const [hostId, slot] of Array.from(this.peerSlots.entries())) {
      slot.dial?.controller.abort(new ClientModeError('CANCELLED', 'The Remote session was closed.'))
      const remote = slot.remote
      slot.remote = undefined
      /*
       * Close every connection the slot still knows about, not just its current
       * one. When a slot was re-pointed at a replacement, an older connection
       * that is still draining a borrowed stream stays in `leases` as a key
       * without being `slot.remote`; clearing the map first would drop it and
       * leak the underlying transport.
       */
      const closing = new Set<ConnectedRemote>(slot.leases.keys())
      if (remote !== undefined) closing.add(remote)
      slot.leases.clear()
      this.peerSlots.delete(hostId)
      for (const connection of closing) closers.push(connection.client.close().catch(() => undefined))
    }
    const results = await Promise.allSettled(closers)
    const failure = results.find(result => result.status === 'rejected')
    if (failure?.status === 'rejected') throw failure.reason
  }

  async handleControl(endpoint: string, payload: unknown, signal: AbortSignal): Promise<ControlResult<unknown>> {
    if (endpoint === 'workspace.download.ticket') {
      try {
        return { ok: true, value: this.workspaceDownload.issue(payload) }
      } catch (error) {
        return fail(error)
      }
    }
    return this.control.handleControl(endpoint, payload, signal)
  }

  serveWorkspaceDownload(ticket: string, response: ServerResponse): Promise<void> {
    return this.workspaceDownload.serve(ticket, response)
  }

  private readonly workspaceDownload = new DesktopWorkspaceDownload(() => this.activeRemote())
  private readonly connection: ClientConnection
  private readonly control: ClientControl
  private readonly codexStreamBridge: ClientCodexStreams

  private preview?: LoopbackPreview
  private identity?: HostIdentity
  private identityLoadFlight?: Promise<HostIdentity>
  private started = false
  private defaultHostAuthorization?: Promise<void>
  private clientAuthorizationEpoch = 0
  private connected?: ConnectedRemote
  private pendingWorkspaceSelection?: RemoteWorkspaceSelection
  private codexVirtual?: CodexVirtualHarness
  private codexVirtualSelection?: { targetDeviceId: string; workspaceId: string }
  private readonly codexOpenedSessions = new Map<string, string>()
  private codexOpenGeneration = 0
  private cursorVirtual?: AcpVirtualHarness
  private cursorVirtualSelection?: { targetDeviceId: string; workspaceId: string; backend: string }
  private readonly acpOpenedSessions = new Map<string, string>()
  private acpVirtualBackend = 'cursor'
  private readonly remoteHistoryCaches = new Map<string, RemoteSessionHistoryCache>()
  private readonly codexHistoryCaches = new Map<string, CodexSessionHistoryCache>()
  private readonly acpHistoryCaches = new Map<string, AcpSessionHistoryCache>()
  private readonly gatewaySwitch: TypertGatewaySwitch
  private readonly codexStreams = new Map<string, CodexLoopbackStream>()
  private connectionProgress?: ConnectionProgressState
  private connectionProgressRun = 0
  private closed = false
  private sessionLifetime = new AbortController()
  private remoteLifetime = new AbortController()
  private selectionLifetime = new AbortController()
  private readonly peerSlots = new Map<string, PeerConnectionSlot>()
  private readonly peerDropListeners = new Map<ConnectedRemote, Set<() => void>>()
  private readonly reconnect: ClientReconnect
  private readonly featureProbePromises = new WeakMap<object, Promise<RemoteHostFeatures>>()
  private recoverable?: ConnectedRemote
  private recoveryGeneration = 0
  private clientAuthRequired = false

  private noteClientAuthFailure(error: unknown): void {
    if (error instanceof Error && 'code' in error && typeof error.code === 'string'
      && (error.code === 'AUTH_REQUIRED' || HOST_AUTHORIZATION_ERRORS.has(error.code))) {
      this.clientAuthRequired = true
    }
  }
  private readonly sessionTools = new RemoteSessionTools((hostId, signal, query) => this.withToolRemote(hostId, signal, query))

  modelShareImageReader?: (ref: { attachmentId: string; mediaType?: string }, signal?: AbortSignal) =>
    Promise<{ ref: { mediaType: string }; data: Uint8Array }>

  runSessionTool(operation: SessionToolOperation, args: unknown, signal: AbortSignal): Promise<unknown> {
    this.assertHostAuthorizationForDeviceDiscovery()
    if (this.closed) throw new ClientModeError('CANCELLED', 'The Remote runtime is closed.')
    return this.sessionTools.run(operation, args, signal)
  }

  createModelShareTransport(hostId: string, hostName: string): BorrowTransport {
    let held: { remote: ConnectedRemote; controller: AbortController; unsubscribeDrop: () => void } | undefined
    let acquiring: { promise: Promise<{ remote: ConnectedRemote; signal: AbortSignal }>; controller: AbortController } | undefined
    let generation = 0
    interface BorrowStreamEntry {
      connection: { remote: ConnectedRemote; signal: AbortSignal }
      closeSent: boolean
    }
    const streams = new Map<string, BorrowStreamEntry>()
    // A stream has several independent cancel paths (adapter abort, transport
    // release, generation change). They share one entry so the Host sees at
    // most one `model.share.close` per stream.
    const closeStream = async (streamId: string, entry: BorrowStreamEntry, signal = entry.connection.signal): Promise<void> => {
      if (entry.closeSent) return
      entry.closeSent = true
      await entry.connection.remote.client.rpc('model.share.close', { streamId }, signal).catch(() => undefined)
    }

    const releaseHeld = (remote?: ConnectedRemote, releaseSlot = true): void => {
      const target = remote ?? held?.remote
      if (held !== undefined && (remote === undefined || held.remote === remote)) {
        held.unsubscribeDrop()
        held.controller.abort(new ClientModeError('CANCELLED', 'The borrowed-stream connection was released.'))
        held = undefined
      }
      if (releaseSlot && target !== undefined) {
        void this.releasePeerSlotLease(hostId, target, 'borrow').catch(() => undefined)
      }
    }

    const acquire = async (expectedGeneration?: number): Promise<{ remote: ConnectedRemote; signal: AbortSignal }> => {
      const guardActive = (): void => {
        if (this.closed || this.sessionLifetime.signal.aborted
          || (expectedGeneration !== undefined && expectedGeneration !== generation)) {
          throw new ClientModeError('CANCELLED', 'The borrowed-stream connection was released.')
        }
      }
      guardActive()
      if (held !== undefined) {
        if (isRemoteAlive(held.remote) && this.peerSlots.get(hostId)?.remote === held.remote) {
          return {
            remote: held.remote,
            signal: AbortSignal.any([this.sessionLifetime.signal, held.controller.signal]),
          }
        }
        releaseHeld(held.remote, true)
      }
      if (acquiring !== undefined) {
        const current = await acquiring.promise
        guardActive()
        return current
      }
      const acquiredGeneration = generation
      const controller = new AbortController()
      const acquireSignal = AbortSignal.any([this.sessionLifetime.signal, controller.signal])
      const promise = (async () => {
        const remote = await this.acquirePeerSlot(hostId, 'borrow', acquireSignal, { background: true })
        if (generation !== acquiredGeneration || this.closed || this.sessionLifetime.signal.aborted) {
          await this.releasePeerSlotLease(hostId, remote, 'borrow')
          throw new ClientModeError('CANCELLED', 'The borrowed-stream connection was released.')
        }
        let listeners = this.peerDropListeners.get(remote)
        if (listeners === undefined) {
          listeners = new Set()
          this.peerDropListeners.set(remote, listeners)
        }
        const onDrop = () => {
          if (held?.remote === remote) releaseHeld(remote, false)
        }
        listeners.add(onDrop)
        const unsubscribeDrop = () => {
          const set = this.peerDropListeners.get(remote)
          if (set === undefined) return
          set.delete(onDrop)
          if (set.size === 0) this.peerDropListeners.delete(remote)
        }
        held = { remote, controller, unsubscribeDrop }
        return {
          remote,
          signal: AbortSignal.any([this.sessionLifetime.signal, controller.signal]),
        }
      })()
      acquiring = { promise, controller }
      try {
        const result = await promise
        guardActive()
        return result
      } finally {
        if (acquiring?.promise === promise) acquiring = undefined
      }
    }

    return {
      hostId,
      hostName,
      models: () => [],
      list: async () => {
        const callGeneration = generation
        const connection = await acquire(callGeneration)
        if (generation !== callGeneration) {
          throw new ClientModeError('CANCELLED', 'The borrowed-stream connection was released.')
        }
        const response = modelShareListResponseSchema.parse(
          await connection.remote.client.rpc('model.share.list', {}, connection.signal),
        )
        return response
      },
      copyImage: async (ref, streamId, signal) => {
        const callGeneration = generation
        const read = this.modelShareImageReader
        if (read === undefined) {
          throw new ClientModeError('CANCELLED', 'This machine has no attachment store to read the image from.')
        }
        const stored = await read(ref as never, signal)
        if (generation !== callGeneration) {
          throw new ClientModeError('CANCELLED', 'The borrowed-stream connection was released.')
        }
        if (stored.data.byteLength > MODEL_SHARE_ATTACH_MAX_BYTES) {
          const limitMb = (MODEL_SHARE_ATTACH_MAX_BYTES / 1024 ** 2).toFixed(1)
          throw new ClientModeError(
            'INVALID_MESSAGE',
            `This image is about ${(stored.data.byteLength / 1024 ** 2).toFixed(1)} MiB, over the ${limitMb} MiB per-image limit for borrowing a remote model. Compress or crop it, or use a local model for this image.`,
          )
        }

        const connection = await acquire(callGeneration)
        if (generation !== callGeneration) {
          throw new ClientModeError('CANCELLED', 'The borrowed-stream connection was released.')
        }
        let entry = streams.get(streamId)
        if (entry === undefined) {
          entry = { connection, closeSent: false }
          streams.set(streamId, entry)
        }
        const attachSignal = signal === undefined
          ? entry.connection.signal
          : AbortSignal.any([signal, entry.connection.signal])
        signal?.throwIfAborted()
        const result = await entry.connection.remote.client.rpc('model.share.attach', {
          streamId,
          attachmentId: `${streamId}:${String(ref.attachmentId)}`,
          mediaType: stored.ref.mediaType,
          data: Buffer.from(stored.data).toString('base64'),
        }, attachSignal) as { attachmentId?: unknown; code?: unknown; message?: unknown }
        if (generation !== callGeneration) {
          streams.delete(streamId)
          void closeStream(streamId, entry, this.sessionLifetime.signal)
          throw new ClientModeError('CANCELLED', 'The borrowed-stream connection was released.')
        }
        if (typeof result?.attachmentId !== 'string') {
          const detail = typeof result?.message === 'string' ? ` ${result.message}` : ''
          throw new ClientModeError('INVALID_MESSAGE', `The lending Host could not accept the image.${detail}`)
        }
        return {
          attachmentId: result.attachmentId,
          mediaType: stored.ref.mediaType,
          bytes: stored.data.byteLength,
        }
      },
      open: async (request, signal) => {
        const openGeneration = generation
        const connection = await acquire(openGeneration)
        if (generation !== openGeneration) throw new ClientModeError('CANCELLED', 'The borrowed-stream connection was released.')
        signal?.throwIfAborted()
        // Register before the RPC: a cancel arriving while the Host is still
        // reading policy or request attachments must be able to close this
        // pending stream instead of racing past it.
        let entry = streams.get(request.streamId)
        if (entry === undefined) {
          entry = { connection, closeSent: false }
          streams.set(request.streamId, entry)
        }
        const openSignal = signal === undefined
          ? entry.connection.signal
          : AbortSignal.any([entry.connection.signal, signal])
        let result: unknown
        try {
          result = await entry.connection.remote.client.rpc('model.share.open', request, openSignal)
        } catch (error) {
          streams.delete(request.streamId)
          void closeStream(request.streamId, entry, this.sessionLifetime.signal)
          throw error
        }
        if (generation !== openGeneration) {
          streams.delete(request.streamId)
          await closeStream(request.streamId, entry, this.sessionLifetime.signal)
          throw new ClientModeError('CANCELLED', 'The borrowed-stream connection was released.')
        }
        const parsed = modelShareOpenResponseSchema.safeParse(result)
        if (!parsed.success || parsed.data.streamId !== request.streamId) {
          streams.delete(request.streamId)
          void closeStream(request.streamId, entry, this.sessionLifetime.signal)
          throw new ClientModeError('INVALID_MESSAGE', 'The lending Host returned an unexpected stream id.')
        }
        return parsed.data
      },
      drain: async (streamId, waitMs) => {
        const entry = streams.get(streamId)
        if (entry === undefined) throw new ClientModeError('TRANSPORT_CLOSED', 'The borrowed-stream connection is unavailable.', true)
        const response = modelShareChunkResponseSchema.parse(await entry.connection.remote.client.rpc('model.share.chunk', { streamId, waitMs }, entry.connection.signal))
        if (response.streamId !== streamId) throw new ClientModeError('INVALID_MESSAGE', 'The lending Host returned an unexpected stream id.')
        return response
      },
      close: async streamId => {
        const entry = streams.get(streamId)
        streams.delete(streamId)
        if (entry !== undefined) await closeStream(streamId, entry)
      },
      release: () => {
        generation += 1
        acquiring?.controller.abort(new ClientModeError('CANCELLED', 'The borrowed-stream connection was released.'))
        for (const [streamId, entry] of streams) {
          void closeStream(streamId, entry, this.sessionLifetime.signal)
        }
        streams.clear()
        releaseHeld()
      },
    }
  }


  constructor(
    private readonly config: ResolvedConfig,
    private readonly identities: IdentityStore,
    private readonly server: ClientServerApi,
    typertGateway: TypertGatewayLike,
    private readonly logger: SafeLogger,
    private readonly host?: HostAuthorizationControl,
    private readonly rtcFactoryProvider: (options?: WeriftFactoryOptions) => Promise<RtcPeerConnectionFactory | undefined> = loadNodeRtcFactory,
  ) {
    const owner = this
    this.reconnect = new ClientReconnect(config.reconnect)
    this.connection = new ClientConnection({
      requireIdentity: (...args) => owner.requireIdentity(...args),
      get server() { return owner.server },
      get config() { return owner.config },
      get rtcFactoryProvider() { return owner.rtcFactoryProvider },
      get logger() { return owner.logger },
      get identities() { return owner.identities },
    })
    this.control = new ClientControl({
      detailedStatus: (...args) => owner.detailedStatus(...args),
      devices: (...args) => owner.devices(...args),
      get server() { return owner.server },
      authorizeClientWithAccount: (...args) => owner.authorizeClientWithAccount(...args),
      startClientOAuthQrLogin: (...args) => owner.startClientOAuthQrLogin(...args),
      pollClientOAuthQrLogin: (...args) => owner.pollClientOAuthQrLogin(...args),
      activeRemote: (...args) => owner.activeRemote(...args),
      get preview() { return owner.preview },
      set preview(value) { owner.preview = value },
      listRemoteDirectory: (...args) => owner.listRemoteDirectory(...args),
      listRemoteWorkspaces: (...args) => owner.listRemoteWorkspaces(...args),
      listCodexWorkspaces: (...args) => owner.listCodexWorkspaces(...args),
      openRemoteWorkspace: (...args) => owner.openRemoteWorkspace(...args),
      openCodexWorkspace: (...args) => owner.openCodexWorkspace(...args),
      createCodexWorkspace: (...args) => owner.createCodexWorkspace(...args),
      listCursorWorkspaces: (...args) => owner.listCursorWorkspaces(...args),
      openCursorWorkspace: (...args) => owner.openCursorWorkspace(...args),
      createCursorWorkspace: (...args) => owner.createCursorWorkspace(...args),
      consumeWorkspaceSelection: (...args) => owner.consumeWorkspaceSelection(...args),
      activeCodexRemote: (...args) => owner.codexStreamBridge.activeCodexRemote(...args),
      requireLocalCodex: (...args) => owner.codexStreamBridge.requireLocalCodex(...args),
      localCodexAvailable: (...args) => owner.codexStreamBridge.localCodexAvailable(...args),
      pluginRoute: (...args) => owner.pluginRoute(...args),
      openCodexStream: (...args) => owner.codexStreamBridge.openCodexStream(...args),
      nextCodexFrames: (...args) => owner.codexStreamBridge.nextCodexFrames(...args),
      closeCodexStream: (...args) => owner.codexStreamBridge.closeCodexStream(...args),
      get host() { return owner.host },
      setHostAuthorization: (...args) => owner.setHostAuthorization(...args),
      setMode: (...args) => owner.setMode(...args),
    })
    this.codexStreamBridge = new ClientCodexStreams({
      activeRemote: (...args) => owner.activeRemote(...args),
      get codexStreams() { return owner.codexStreams },
      get host() { return owner.host },
    })

    this.gatewaySwitch = new TypertGatewaySwitch(typertGateway)
  }

  async start(): Promise<void> {
    if (this.closed) throw new Error('client remote-mode runtime is closed')
    this.started = true
    if (this.host?.hostStatus().pairingHostOnly) { this.gatewaySwitch.install(); return }
    const identity = await this.ensureIdentity()
    this.gatewaySwitch.install()
    this.logger.info('client remote-mode identity ready', {
      deviceId: shortId(identity.deviceId),
      fingerprint: identity.fingerprint,
    })
    // A previously authorized Client should make the local Host controllable
    // on startup as well. Do not register an anonymous Client just to probe:
    // only persisted Client credentials opt into this default.
    if (this.config.hostControl?.enabled !== false
      && this.host !== undefined
      && this.server.hasStoredAuthorization !== undefined) {
      try {
        if (await this.server.hasStoredAuthorization()) {
          await this.authorizeHostByDefault()
        }
      } catch (error) {
        this.logger.warn('automatic Host authorization failed', { code: safeErrorCode(error) })
      }
    }
  }

  setHostControlEnabled(enabled: boolean): void {
    this.config.hostControl = { enabled }
  }

  authorizeHostByDefault(): Promise<void> {
    if (this.defaultHostAuthorization) return this.defaultHostAuthorization
    const pending = this.ensureHostAuthorization().finally(() => {
      if (this.defaultHostAuthorization === pending) this.defaultHostAuthorization = undefined
    })
    this.defaultHostAuthorization = pending
    return pending
  }

  private invalidateHostEnrollment(): void {
    this.clientAuthorizationEpoch++
    this.defaultHostAuthorization = undefined
  }

  private async ensureHostAuthorization(): Promise<void> {
    const epoch = this.clientAuthorizationEpoch
    try {
      if (this.host === undefined) return
      if (this.config.hostControl?.enabled === false) return
      const status = this.host.hostStatus()
      if (status.pairingHostOnly) return
      if (!status.accountRequired) {
        if (this.host.hasUsableStoredAuthorization) {
          if (await this.host.hasUsableStoredAuthorization()) return
        } else if (status.authorized || await this.host.hasStoredAuthorization?.()) return
      }
      if (epoch === this.clientAuthorizationEpoch) await this.enrollLocalHost(this.host, status.deviceId, true)
    } catch (error) {
      this.logger.warn('automatic Host authorization failed', { code: safeErrorCode(error) })
    }
  }

  registerControl(connection: HostConnectionHandle, webServer?: HostWebServerLike): () => Promise<void> {
    return registerControlRoute(connection, (endpoint, payload, signal) => this.handleControl(endpoint, payload, signal), webServer, undefined,
      (ticket, response) => this.serveWorkspaceDownload(ticket, response))
  }

  status(): Record<string, unknown> {
    const targetStatus = this.gatewaySwitch.status()
    return {
      available: this.config.serverUrl !== undefined,
      identityReady: this.identity !== undefined,
      deviceId: this.identity?.deviceId,
      deviceName: this.identity?.name,
      serverUrl: this.config.serverUrl,
      ...targetStatus,
      connected: this.connected !== undefined,
      binaryWorkspaceDownload: this.connected?.features.binaryWorkspaceDownload === true,
      recoveryGeneration: this.recoveryGeneration,
      ...(this.clientAuthRequired && !this.connected && targetStatus.mode === 'remote' ? { clientAuthRequired: true } : {}),
      transport: this.connected?.client.getStats().mode ?? 'Disconnected',
      connectedTargetDeviceId: this.connected?.target.deviceId,
      preferredTransports: this.config.forceRelay ? ['relay'] : ['lan', 'p2p', 'turn', 'relay'],
      ...(this.connectionProgress === undefined ? {} : {
        connectionProgress: {
          targetDeviceId: this.connectionProgress.targetDeviceId,
          phase: this.connectionProgress.phase,
          ...(this.connectionProgress.activeTransports === undefined
            ? {}
            : { activeTransports: [...this.connectionProgress.activeTransports] }),
        },
      }),
      remoteFeatures: this.connected?.features ?? remoteHostFeatures(),
      ...(this.pendingWorkspaceSelection === undefined
        ? {}
        : { workspaceSelection: { ...this.pendingWorkspaceSelection } }),
      backend: this.cursorVirtual !== undefined
        ? this.acpVirtualBackend
        : this.codexVirtual === undefined ? 'harness' : 'codex',
      hostAuthorizationAvailable: this.host !== undefined,
      ...(this.host === undefined ? {} : { host: this.host.hostStatus() }),
    }
  }

  private async closePreview(): Promise<void> {
    const preview = this.preview; this.preview = undefined
    await preview?.close()
  }

  private async detailedStatus(): Promise<Record<string, unknown>> {
    const connected = this.connected
    if (connected === undefined || this.identity === undefined) return this.status()
    const details = await connected.transport.connectionDetails()
    if (this.connected !== connected) return this.status()
    return {
      ...this.status(),
      network: {
        ...details,
        local: {
          deviceId: this.identity.deviceId,
          name: this.identity.name,
          platform: process.platform,
        },
        remote: {
          deviceId: connected.target.deviceId,
          name: connected.target.name,
          platform: connected.target.platform,
        },
      },
    }
  }

  async devices(signal?: AbortSignal): Promise<RemoteDeviceView[]> {
    signal = signal === undefined ? this.remoteLifetime.signal : AbortSignal.any([signal, this.remoteLifetime.signal])
    signal?.throwIfAborted()
    if (this.closed) throw new ClientModeError('CANCELLED', 'The Remote runtime is closed.')
    this.assertHostAuthorizationForDeviceDiscovery()
    await this.ensureIdentity()
    const devices: RemoteDeviceView[] = []
    for await (const page of this.server.devicePages(signal)) {
      const remoteDevices = page.filter(device => device.deviceId !== this.host?.hostStatus().deviceId)
      const resolved: RemoteDeviceView[] = new Array(remoteDevices.length)
      let next = 0
      let failed = false
      // Bound authorization/presence fan-out even when an older Server ignores
      // pagination. Finish this page before fetching the next one.
      const workers = await Promise.allSettled(Array.from({ length: Math.min(8, remoteDevices.length) }, async () => {
        try {
          while (!failed && next < remoteDevices.length) {
            signal.throwIfAborted()
            this.assertHostAuthorizationForDeviceDiscovery()
            const index = next++
            const device = remoteDevices[index]!
            await this.connection.authorizeHostPeer(device, signal)
            const presence = await this.server.presenceFor(device.deviceId, signal).catch(() => ({ online: false }))
            signal.throwIfAborted()
            this.assertHostAuthorizationForDeviceDiscovery()
            resolved[index] = { ...device, ...presence }
          }
        } catch (error) { failed = true; throw error }
      }))
      signal.throwIfAborted()
      this.assertHostAuthorizationForDeviceDiscovery()
      const failure = workers.find(result => result.status === 'rejected')
      if (failure?.status === 'rejected') throw failure.reason
      devices.push(...resolved)
    }
    signal.throwIfAborted()
    this.assertHostAuthorizationForDeviceDiscovery()
    return devices
  }

  /**
   * Device discovery is exposed through the local app control route. When this
   * installation also runs a Host, keep that route closed after the Host's
   * Server credential has become terminally invalid. The Client credential can
   * remain usable for a short time after a revoke, so checking only
   * `ClientServerApi.listDevices()` would otherwise leak the device directory
   * from a Host that the user has already been told to re-authorize.
   */
  private assertHostAuthorizationForDeviceDiscovery(): void {
    const status = this.host?.hostStatus()
    if (status?.pairingHostOnly) throw new ClientModeError('DEVICE_SCOPE_REQUIRED', 'This Host only accepts incoming Remote connections.')
    if (status === undefined || status.error === undefined || !HOST_AUTHORIZATION_ERRORS.has(status.error)) return
    const message = status.error === 'DEVICE_REVOKED'
      ? 'The local Host was revoked on the Server. Sign out and authorize this Host again.'
      : 'The local Host authorization is no longer valid. Sign out and authorize this Host again.'
    throw new ClientModeError(status.error, message)
  }

  async authorizeClientWithAccount(email: string, password: string, verification?: AccountVerification): Promise<unknown> {
    const authorization = await this.server.authorizeWithAccount(await this.ensureIdentity(), email, password, async authorizationReset => {
      this.identity = await this.identities.reset(this.config.deviceName, { authorizationReset })
      return this.identity
    }, verification)
    this.invalidateHostEnrollment()
    await this.authorizeHostByDefault()
    this.clientAuthRequired = false
    this.logger.info('Client account authorized')
    return authorization
  }

  async startClientOAuthQrLogin(provider: OAuthProvider): Promise<unknown> {
    return this.server.startOAuthQrLogin(provider)
  }

  async pollClientOAuthQrLogin(qrId: string): Promise<unknown> {
    let result: Awaited<ReturnType<ClientServerApi['pollOAuthQrLogin']>>
    try {
      result = await this.server.pollOAuthQrLogin(await this.ensureIdentity(), qrId, async authorizationReset => {
        this.identity = await this.identities.reset(this.config.deviceName, { authorizationReset })
        this.server.bindIdentity(this.identity)
        this.logger.info('Rotated revoked Client identity before QR authorization retry')
        return this.identity
      })
    } catch (error) {
      this.logger.warn('Client QR login failed', { code: safeErrorCode(error) })
      throw error
    }
    if (result.status === 'complete') this.logger.info('Client account authorized with QR login')
    if (result.status === 'complete') {
      this.invalidateHostEnrollment()
      this.clientAuthRequired = false
      await this.authorizeHostByDefault()
    }
    return result
  }

  async clearClientAuthorization(): Promise<void> {
    this.invalidateHostEnrollment()
    const cleanup = this.closeAllPeerConnections(true)
    this.codexOpenedSessions.clear()
    this.acpOpenedSessions.clear()
    this.clearHistoryCaches()
    if (this.identity === undefined) {
      await Promise.all([cleanup, this.server.clearAuthorization()])
      if (this.started && !this.closed && !this.host?.hostStatus().pairingHostOnly) {
        await this.ensureIdentity()
      }
      return
    }
    const results = await Promise.allSettled([cleanup, this.server.revokeCurrentDevice()])
    // A Host-only installation never creates a Client identity on logout.
    if (this.host?.hostStatus().pairingHostOnly) this.identity = undefined
    else { this.identity = await this.identities.reset(this.config.deviceName); this.server.bindIdentity(this.identity) }
    const failure = results.find(result => result.status === 'rejected')
    if (failure?.status === 'rejected') throw failure.reason
  }

  async setHostAuthorization(enabled: boolean): Promise<unknown> {
    if (this.host === undefined) throw new ClientModeError('METHOD_NOT_ALLOWED', 'This plugin is not running as a Host.')
    if (!enabled) {
      await this.host.clearHostAuthorization()
      return this.status()
    }
    await this.enrollLocalHost(this.host, this.host.hostStatus().deviceId, false)
    return this.status()
  }

  private async enrollLocalHost(host: HostAuthorizationControl, hostId: string | undefined, automatic: boolean): Promise<void> {
    const epoch = this.clientAuthorizationEpoch
    const client = await this.ensureIdentity()
    let credentials = await this.server.authenticate(client)
    const assertCurrent = (): void => {
      const status = host.hostStatus()
      if (epoch !== this.clientAuthorizationEpoch || this.closed || this.identity?.deviceId !== client.deviceId || status.deviceId !== hostId
        || status.pairingHostOnly || (automatic && this.config.hostControl?.enabled === false)) {
        throw new ClientModeError('CONNECTION_CLOSED', 'Local authorization changed while enabling the Host.')
      }
    }
    assertCurrent()
    await host.authorizeHostAsOwned(credentials.accessToken, credentials.account, {
      assertCurrent: async () => {
        await this.server.requireCurrentAuthorization(credentials)
        assertCurrent()
      },
      refresh: async () => {
        assertCurrent()
        const next = await this.server.refreshCredentials(credentials.accessToken)
        assertCurrent()
        if (next.account !== credentials.account || next.deviceId !== credentials.deviceId) {
          throw new ClientModeError('CONNECTION_CLOSED', 'The authorizing Client changed.')
        }
        credentials = next
        return next.accessToken
      },
    })
  }

  async setMode(mode: HarnessMode, targetDeviceId?: string, signal?: AbortSignal): Promise<Record<string, unknown>> {
    if (mode === 'local') {
      await this.leaveRemote()
      this.logger.info('Harness target switched', { mode: 'local' })
      return this.status()
    }
    if (targetDeviceId === undefined || targetDeviceId.length === 0) {
      throw new ClientModeError('INVALID_MESSAGE', 'A targetDeviceId is required for remote mode.')
    }
    signal = this.beginSelection(signal)
    const lifetime = this.remoteLifetime.signal
    const next = await this.acquireUiCandidate(targetDeviceId, signal)
    let previous: ConnectedRemote | undefined
    try {
      this.assertRemoteCompatible(next)
      await this.closePreview()
      if (signal.aborted || lifetime.aborted || this.closed) {
        throw new ClientModeError('CANCELLED', 'The Remote connection request was superseded or closed.')
      }
      previous = this.promoteUiConnection(next)
      this.clearConnectionProgress(next.progressRunId)
      this.pendingWorkspaceSelection = undefined
      await this.closeCodexVirtual()
      this.assertRemoteCurrent(next, signal)
      await this.closeCursorVirtual()
      this.assertRemoteCurrent(next, signal)
      this.selectRemoteTarget(next)
    } catch (error) {
      this.clearConnectionProgress(next.progressRunId)
      throw error
    } finally {
      await this.releasePeerSlotLease(targetDeviceId, next, 'tools')
    }
    await this.codexStreamBridge.closeCodexStreams(previous?.client)
    await this.releaseUiLease(previous).catch(() => undefined)
    this.logger.info('Harness target switched', { mode: 'remote', targetDeviceId: shortId(next.target.deviceId) })
    return this.status()
  }

  async listRemoteDirectory(targetDeviceId: string, path?: string, signal?: AbortSignal): Promise<RemoteDirectoryListing> {
    const remote = await this.ensureConnected(targetDeviceId, signal)
    const value = await new RemoteTypertGateway(remote.client).invoke({
      namespace: 'directoryPicker', method: 'list',
      args: path === undefined ? {} : { path },
      ...(signal === undefined ? {} : { signal }),
    })
    return value as RemoteDirectoryListing
  }

  async listRemoteWorkspaces(targetDeviceId: string, signal?: AbortSignal): Promise<RemoteWorkspaceView[]> {
    const remote = await this.ensureConnected(targetDeviceId, signal)
    return readRemoteWorkspaceBaseline(new RemoteTypertGateway(remote.client), signal)
  }

  async discoverToolWebServices(targetDeviceId: string, signal: AbortSignal): Promise<{ ports: number[] }> {
    return this.withToolRemote(targetDeviceId, signal, async (remote, activeSignal) => {
      if (!remote.features.dshWebService) return { ports: [] }
      return dshWebServicePortsSchema.parse(await remote.client.rpc('loopback.call', { op: 'describe' }, activeSignal))
    })
  }

  /** Read-only Agent discovery owns a temporary carrier, never the UI selection. */
  async discoverToolWorkspaces(targetDeviceId: string, signal: AbortSignal): Promise<{
    workspaces: Array<RemoteWorkspaceView & { backend: string }>
    unavailable: Array<{ backend: string; code: string }>
  }> {
    return this.withToolRemote(targetDeviceId, signal, async (remote, activeSignal) => {
      const workspaces: Array<RemoteWorkspaceView & { backend: string }> = []
      const unavailable: Array<{ backend: string; code: string }> = []
      const read = async (backend: string, query: () => Promise<RemoteWorkspaceView[]>) => {
        activeSignal.throwIfAborted()
        try {
          for (const row of await query()) {
            workspaces.push({ backend, workspaceId: row.workspaceId, path: row.path, title: row.title })
          }
        } catch {
          activeSignal.throwIfAborted()
          unavailable.push({ backend, code: 'BACKEND_UNAVAILABLE' })
        }
      }
      if (remote.features.remoteGateway) {
        await read('harness', () => readRemoteWorkspaceBaseline(new RemoteTypertGateway(remote.client), activeSignal))
      }
      if (remote.features.codex) {
        await read('codex', () => discoverCodexVirtualWorkspaces(new CodexRemoteClient(remote.client), activeSignal))
      }
      const knownAcpBackends = new Set<string>(['cursor', 'antigravity', 'pi', 'opencode', 'claude', 'hermes', 'kimi'])
      for (const wt of remote.features.workspaceTypes ?? []) {
        if (wt.id !== 'codex' && wt.id !== 'harness' && wt.available) knownAcpBackends.add(wt.id)
      }
      for (const backend of knownAcpBackends) {
        if (!hasAcpFeature(remote.features, backend)) continue
        // Use the existing ACP catalog RPC directly: optional UI discovery swallows
        // backend errors, whereas a tool must distinguish unavailable from empty.
        await read(backend, async () => {
          const rows = await new AgentAcpClient(remote.client).call('dsh/workspaceList', { backend }, activeSignal)
          if (!Array.isArray(rows)) throw new ClientModeError('INVALID_MESSAGE', 'Invalid workspace catalog.')
          return rows.map(row => {
            if (typeof row?.path !== 'string' || !row.path.trim()
              || (row.title !== undefined && typeof row.title !== 'string')) {
              throw new ClientModeError('INVALID_MESSAGE', 'Invalid workspace catalog row.')
            }
            return { workspaceId: acpCwdWorkspaceId(row.path, backend), path: row.path, title: row.title ?? remoteWorkspaceTitle(row.path) }
          })
        })
      }
      return { workspaces, unavailable }
    })
  }

  private async withToolRemote<T>(
    targetDeviceId: string,
    signal: AbortSignal,
    query: (remote: ConnectedRemote, signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    this.assertHostAuthorizationForDeviceDiscovery()
    if (this.closed) throw new ClientModeError('CANCELLED', 'The Remote runtime is closed.')
    const activeSignal = AbortSignal.any([signal, this.sessionLifetime.signal])
    const wasUiAttached = this.connected?.target.deviceId === targetDeviceId
    const remote = await this.acquirePeerSlot(targetDeviceId, 'tools', activeSignal, { background: true })
    try {
      activeSignal.throwIfAborted()
      const result = await query(remote, activeSignal)
      activeSignal.throwIfAborted()
      if (wasUiAttached && !this.hasBorrowLease(this.peerSlots.get(targetDeviceId))) {
        this.assertRemoteCurrent(remote, activeSignal)
      }
      this.assertHostAuthorizationForDeviceDiscovery()
      return result
    } finally {
      await this.releasePeerSlotLease(targetDeviceId, remote, 'tools')
    }
  }

  async openRemoteWorkspace(targetDeviceId: string, path: string, signal?: AbortSignal): Promise<Record<string, unknown>> {
    if (path.trim() === '') throw new ClientModeError('INVALID_MESSAGE', 'A remote working directory is required.')
    const remote = await this.ensureConnected(targetDeviceId, signal)
    this.assertRemoteCompatible(remote)
    const workspace = await new RemoteTypertGateway(remote.client).invoke({
      namespace: 'workspace', method: 'create',
      args: { request: { path } },
      ...(signal === undefined ? {} : { signal }),
    }) as { workspace: unknown; created: boolean }
    this.assertRemoteCurrent(remote, signal)
    await this.closeCodexVirtual()
    this.assertRemoteCurrent(remote, signal)
    await this.closeCursorVirtual()
    this.assertRemoteCurrent(remote, signal)
    this.selectRemoteTarget(remote)
    const workspaceId = workspaceRecordId(workspace.workspace)
    this.pendingWorkspaceSelection = { targetDeviceId: remote.target.deviceId, workspaceId }
    this.logger.info('Remote workspace opened', { targetDeviceId: shortId(remote.target.deviceId) })
    return { ...this.status(), workspace }
  }

  async listCodexWorkspaces(targetDeviceId: string, signal?: AbortSignal): Promise<CodexVirtualWorkspaceView[]> {
    const remote = await this.ensureConnected(targetDeviceId, signal)
    await this.refreshRemoteFeatures(remote)
    if (!remote.features.codex) {
      throw new ClientModeError('FEATURE_NOT_SUPPORTED', 'The selected Host does not provide CodeX workspaces.')
    }
    return discoverCodexVirtualWorkspaces(new CodexRemoteClient(remote.client), signal)
  }

  async openCodexWorkspace(
    targetDeviceId: string,
    workspaceId: string,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const generation = ++this.codexOpenGeneration
    const remote = await this.ensureConnected(targetDeviceId, signal, () => this.codexOpenGeneration === generation)
    const assertCurrent = (): void => {
      signal?.throwIfAborted()
      if (this.closed || this.connected !== remote || this.codexOpenGeneration !== generation) {
        throw new ClientModeError('CANCELLED', 'The CodeX workspace selection was superseded or disconnected.')
      }
    }
    assertCurrent()
    await this.refreshRemoteFeatures(remote)
    assertCurrent()
    if (!remote.features.codex) {
      throw new ClientModeError('FEATURE_NOT_SUPPORTED', 'The selected Host does not provide CodeX workspaces.')
    }
    this.assertLocalHarnessCarrierAvailable()
    const virtual = CodexVirtualHarness.remote(remote.client, {
      deviceId: remote.target.deviceId,
      name: remote.target.name,
    }, harnessSessionGeneration(this.host?.localHarnessVersion?.()), this.remoteTypertGateway(remote), this.codexHistoryCache(remote.target.deviceId))
    try {
      let workspace: CodexVirtualWorkspaceView
      try {
        workspace = await virtual.selectWorkspace(workspaceId, signal)
      } catch {
        assertCurrent()
        throw new ClientModeError('WORKSPACE_NOT_FOUND', 'The selected CodeX workspace is no longer available.')
      }
      assertCurrent()
      await this.closeCodexVirtual(false)
      assertCurrent()
      await this.closeCursorVirtual()
      assertCurrent()
      const selectionKey = JSON.stringify([remote.target.deviceId, workspaceId])
      const preferredSessionId = await virtual.preferredSessionId(signal, this.codexOpenedSessions.get(selectionKey))
      assertCurrent()
      this.codexVirtual = virtual
      this.codexVirtualSelection = { targetDeviceId: remote.target.deviceId, workspaceId }
      this.selectCodexTarget(virtual, remote)
      this.pendingWorkspaceSelection = {
        targetDeviceId: remote.target.deviceId,
        workspaceId,
        backend: 'codex',
        ...(preferredSessionId === undefined ? {} : { sessionId: preferredSessionId }),
      }
      this.logger.info('CodeX virtual workspace opened', { targetDeviceId: shortId(remote.target.deviceId) })
      return { ...this.status(), workspace }
    } catch (error) {
      await virtual.close()
      throw error
    }
  }

  async createCodexWorkspace(
    targetDeviceId: string,
    path: string,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const trimmedPath = path.trim()
    if (trimmedPath === '') throw new ClientModeError('INVALID_MESSAGE', 'A CodeX project directory is required.')
    const remote = await this.ensureConnected(targetDeviceId, signal)
    await this.refreshRemoteFeatures(remote)
    if (!remote.features.codex) {
      throw new ClientModeError('FEATURE_NOT_SUPPORTED', 'The selected Host does not provide CodeX workspaces.')
    }
    this.assertLocalHarnessCarrierAvailable()
    const result = record(await new CodexRemoteClient(remote.client).request('project/create', {
      name: remoteWorkspaceTitle(trimmedPath),
      roots: [{ path: trimmedPath }],
      idempotencyKey: uuidV7(),
    }, signal))
    const project = record(result.project)
    this.assertRemoteCurrent(remote, signal)
    if (typeof project.id !== 'string' || project.id.length === 0) {
      throw new ClientModeError('INVALID_MESSAGE', 'The Host returned an invalid CodeX project.')
    }
    return this.openCodexWorkspace(targetDeviceId, codexProjectWorkspaceId(project.id), signal)
  }

  async listCursorWorkspaces(targetDeviceId: string, signal?: AbortSignal, backend = 'cursor'): Promise<AcpVirtualWorkspaceView[]> {
    const remote = await this.ensureConnected(targetDeviceId, signal)
    await this.refreshRemoteFeatures(remote)
    if (!hasAcpFeature(remote.features, backend)) {
      throw new ClientModeError('FEATURE_NOT_SUPPORTED', `The selected Host does not provide ${backend} workspaces.`)
    }
    if (this.cursorVirtual !== undefined && this.connected?.target.deviceId === targetDeviceId && this.acpVirtualBackend === backend) {
      return this.cursorVirtual.workspaces()
    }
    const acpClient = new AgentAcpClient(remote.client)
    const workspaces = await discoverAcpVirtualWorkspaces(acpClient, backend, signal)
    return workspaces
  }

  async openCursorWorkspace(
    targetDeviceId: string,
    workspaceId: string,
    signal?: AbortSignal,
    backend = 'cursor',
  ): Promise<Record<string, unknown>> {
    const remote = await this.ensureConnected(targetDeviceId, signal)
    await this.refreshRemoteFeatures(remote)
    if (!hasAcpFeature(remote.features, backend)) {
      throw new ClientModeError('FEATURE_NOT_SUPPORTED', `The selected Host does not provide ${backend} workspaces.`)
    }
    this.assertLocalHarnessCarrierAvailable()
    const virtual = AcpVirtualHarness.remote(
      remote.client,
      {
        deviceId: remote.target.deviceId,
        name: remote.target.name,
      },
      backend,
      remoteAcpCapabilities(remote.features),
      this.remoteTypertGateway(remote),
      this.acpHistoryCache(remote.target.deviceId, backend),
    )
    let workspace: AcpVirtualWorkspaceView
    try {
      try {
        workspace = await virtual.selectWorkspace(workspaceId)
      } catch {
        this.assertRemoteCurrent(remote, signal)
        throw new ClientModeError('WORKSPACE_NOT_FOUND', `The selected ${backend} workspace is no longer available.`)
      }
      this.assertRemoteCurrent(remote, signal)
      await this.closeCodexVirtual()
      this.assertRemoteCurrent(remote, signal)
      await this.closeCursorVirtual()
      this.assertRemoteCurrent(remote, signal)
      const selectionKey = JSON.stringify([remote.target.deviceId, backend, workspace.workspaceId])
      const rememberedSessionId = this.acpOpenedSessions.get(selectionKey)
      const preferredSessionId = rememberedSessionId === undefined
        ? await virtual.preferredSessionId()
        : await virtual.preferredSessionId(rememberedSessionId)
      this.assertRemoteCurrent(remote, signal)
      this.cursorVirtual = virtual
      this.cursorVirtualSelection = { targetDeviceId: remote.target.deviceId, workspaceId: workspace.workspaceId, backend }
      this.acpVirtualBackend = backend
      this.selectCursorTarget(virtual, remote)
      this.pendingWorkspaceSelection = {
        targetDeviceId: remote.target.deviceId,
        workspaceId: workspace.workspaceId,
        backend,
        ...(preferredSessionId === undefined ? {} : { sessionId: preferredSessionId }),
      }
    } catch (error) {
      await virtual.close()
      throw error
    }
    this.logger.info(`${backend} virtual workspace opened`, { targetDeviceId: shortId(remote.target.deviceId) })
    return { ...this.status(), workspace }
  }

  async createCursorWorkspace(
    targetDeviceId: string,
    path: string,
    signal?: AbortSignal,
    backend = 'cursor',
  ): Promise<Record<string, unknown>> {
    const trimmedPath = path.trim()
    if (trimmedPath === '') throw new ClientModeError('INVALID_MESSAGE', `A ${backend} project directory is required.`)
    const remote = await this.ensureConnected(targetDeviceId, signal)
    await this.refreshRemoteFeatures(remote)
    if (!hasAcpFeature(remote.features, backend)) {
      throw new ClientModeError('FEATURE_NOT_SUPPORTED', `The selected Host does not provide ${backend} workspaces.`)
    }
    this.assertLocalHarnessCarrierAvailable()
    const virtual = AcpVirtualHarness.remote(
      remote.client,
      {
        deviceId: remote.target.deviceId,
        name: remote.target.name,
      },
      backend,
      remoteAcpCapabilities(remote.features),
      this.remoteTypertGateway(remote),
      this.acpHistoryCache(remote.target.deviceId, backend),
    )
    try {
      const workspace = await virtual.selectOrCreateWorkspace(trimmedPath)
      this.assertRemoteCurrent(remote, signal)
      await this.closeCodexVirtual()
      this.assertRemoteCurrent(remote, signal)
      await this.closeCursorVirtual()
      this.assertRemoteCurrent(remote, signal)
      this.cursorVirtual = virtual
      this.cursorVirtualSelection = { targetDeviceId: remote.target.deviceId, workspaceId: workspace.workspaceId, backend }
      this.acpVirtualBackend = backend
      this.selectCursorTarget(virtual, remote)
      this.pendingWorkspaceSelection = {
        targetDeviceId: remote.target.deviceId,
        workspaceId: workspace.workspaceId,
        backend,
      }
      this.logger.info(`${backend} virtual workspace created`, { targetDeviceId: shortId(remote.target.deviceId) })
      return { ...this.status(), workspace }
    } catch (error) {
      await virtual.close()
      throw error
    }
  }

  private consumeWorkspaceSelection(selection: RemoteWorkspaceSelection): Record<string, unknown> {
    const pending = this.pendingWorkspaceSelection
    if (pending?.targetDeviceId === selection.targetDeviceId
      && pending.workspaceId === selection.workspaceId
      && (pending.backend ?? 'harness') === (selection.backend ?? 'harness')) {
      this.pendingWorkspaceSelection = undefined
    }
    return this.status()
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    this.started = false
    this.server.close?.()
    try {
      await this.closeAllPeerConnections(false)
    } finally {
      this.clearHistoryCaches()
      this.gatewaySwitch.restore()
    }
  }

  private async leaveRemote(): Promise<void> {
    this.clientAuthRequired = false
    this.beginSelection()
    this.sessionTools.invalidate()
    this.remoteLifetime.abort(new ClientModeError('CANCELLED', 'The Remote connection was closed.'))
    this.remoteLifetime = new AbortController()
    const previous = this.connected
    this.connected = undefined
    this.connectionProgressRun += 1
    this.connectionProgress = undefined
    this.pendingWorkspaceSelection = undefined
    this.gatewaySwitch.selectLocal()
    const results = await Promise.allSettled([
      this.closeCodexVirtual(),
      this.closeCursorVirtual(),
      this.closePreview(),
      this.codexStreamBridge.closeCodexStreams(previous?.client),
      this.releaseUiLease(previous),
    ])
    const failure = results.find(result => result.status === 'rejected')
    if (failure?.status === 'rejected') throw failure.reason
  }

  private async pluginRoute(route: string, body: unknown, signal: AbortSignal): Promise<PluginRouteCallResult> {
    const remote = this.connected
    if (remote === undefined || this.status().mode !== 'remote') {
      throw new ClientModeError('REMOTE_NOT_CONNECTED', 'No Remote Host is selected.', true)
    }
    if (route === 'api/session/uploadFileBinary' && this.codexVirtual !== undefined) {
      const virtual = this.codexVirtual
      const request = record(body)
      const payload = record(request.payload)
      const session = parseCodexSessionId(payload.sessionId)
      const data = typeof payload.data === 'string' ? payload.data : undefined
      const mode = remote.client.getStats().mode
      const limit = workspaceUploadMaxBytes(mode, remote.features.memberRelayUpload)
      if (session === undefined || data === undefined
        || (request.endpoint !== 'file' && request.endpoint !== 'image')) {
        throw new ClientModeError('INVALID_MESSAGE', 'The CodeX upload is invalid.')
      }
      const checkSize = (oversized: boolean) => {
        if (!oversized) return
        const size = limit === 1024 ** 3 ? '1 GiB' : `${limit / 1024 ** 2} MiB`
        const tiers = mode === 'Relay' || mode === 'TURN'
          ? ' Relay and TURN allow 20 MiB per file, or 100 MiB on connections with member upload support.' : ''
        throw new UploadSizeError(limit, mode === 'Relay' || mode === 'TURN', `The file exceeds the current upload limit of ${size}.${tiers}`)
      }
      checkSize(data.length > Math.ceil(limit / 3) * 4)
      const assertCurrent = () => {
        this.assertRemoteCurrent(remote, signal)
        if (this.codexVirtual !== virtual) throw new ClientModeError('REMOTE_NOT_CONNECTED', 'The selected CodeX workspace changed.')
      }
      assertCurrent()
      await virtual.assertDesktopUploadSession(session.sessionId, signal)
      assertCurrent()
      const bytes = Buffer.from(data, 'base64')
      checkSize(bytes.length > limit)
      if (bytes.toString('base64') !== data) {
        throw new ClientModeError('INVALID_MESSAGE', 'The CodeX upload is invalid.')
      }
      const name = typeof payload.name === 'string' && payload.name.length > 0 ? payload.name : 'attachment'
      const receiptId = uuidV7()
      if (request.endpoint === 'image') {
        const mediaType = payload.mediaType
        if (typeof mediaType !== 'string' || !['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(mediaType)
          || bytes.length === 0 || bytes.length > 20 * 1024 * 1024) {
          throw new ClientModeError('INVALID_MESSAGE', 'The CodeX image is unsupported or exceeds the image limit.')
        }
        virtual.registerDesktopUpload(session.sessionId, receiptId, { type: 'image', mediaType, data })
        return { status: 200, json: { ok: true, value: { receiptId, file: { attachmentId: receiptId, name, bytes: bytes.length } } } }
      }
      const uploaded = await uploadRemoteBuffer(remote.client, session.sessionId, name, bytes, signal, assertCurrent, remote.features)
      assertCurrent()
      virtual.registerDesktopUpload(session.sessionId, receiptId, {
        type: 'text', text: `\nAttached workspace file: ${JSON.stringify(uploaded.path)}\n`,
      })
      return { status: 200, json: { ok: true, value: {
        receiptId, file: { attachmentId: receiptId, name: uploaded.name, bytes: uploaded.bytes },
      } } }
    }
    if (!remote.features.pluginRoute) {
      throw new ClientModeError('FEATURE_NOT_SUPPORTED', 'The connected Host cannot forward plugin routes.')
    }
    if (route === 'api/session/uploadFileBinary') {
      const result = await this.remoteTypertGateway(remote).dispatch('remoteUploads/upload', { args: body }, signal)
      if (!result.ok) throw new ClientModeError(result.error.code, result.error.message)
      return result.value as PluginRouteCallResult
    }
    return remote.client.rpc('plugin.route.call', { route, body }, signal)
  }

  private activeRemote(): ConnectedRemote | undefined {
    return this.connected
  }

  private selectRemoteTarget(remote: ConnectedRemote): void {
    this.assertRemoteCompatible(remote)
    this.clientAuthRequired = false
    const target = { deviceId: remote.target.deviceId, name: remote.target.name }
    const gateway = this.remoteTypertGateway(remote)
    const selected = {
      invoke: async (request: Parameters<typeof gateway.invoke>[0]) => {
        if (`${request.namespace}/${request.method}` !== 'session/prompt') return gateway.invoke(request)
        const payload = await uploadLocalMentions({ args: request.args }, gateway, request.signal ?? new AbortController().signal)
        return gateway.invoke({ ...request, args: (payload as { args: typeof request.args }).args })
      },
      dispatch: async (endpoint: string, payload: unknown, signal: AbortSignal) => gateway.dispatch(endpoint,
        endpoint === 'session/prompt' ? await uploadLocalMentions(payload, gateway, signal) : payload, signal),
      open: (endpoint: string, payload: unknown, signal: AbortSignal) => gateway.open(endpoint, payload, signal),
    }
    this.gatewaySwitch.selectRemote(selected, undefined, target)
    this.recoverable = remote
  }

  private remoteTypertGateway(remote: ConnectedRemote): RemoteTypertGateway {
    const localSessionGeneration = harnessSessionGeneration(this.host?.localHarnessVersion?.())
    return new RemoteTypertGateway(
      remote.client,
      localSessionGeneration === 'v3' && remote.features.sessionFormat !== 3 ? 'legacy-to-v3' : undefined,
      remote.harnessVersion,
      true,
      this.remoteHistoryCache(remote.target.deviceId),
    )
  }

  private remoteHistoryCache(deviceId: string): RemoteSessionHistoryCache {
    let cache = this.remoteHistoryCaches.get(deviceId)
    if (cache === undefined) {
      cache = new RemoteSessionHistoryCache()
    } else {
      this.remoteHistoryCaches.delete(deviceId)
    }
    this.remoteHistoryCaches.set(deviceId, cache)
    while (this.remoteHistoryCaches.size > 16) {
      const oldest = this.remoteHistoryCaches.keys().next().value
      if (oldest === undefined) break
      this.remoteHistoryCaches.get(oldest)?.clear()
      this.remoteHistoryCaches.delete(oldest)
    }
    return cache
  }

  private codexHistoryCache(deviceId: string): CodexSessionHistoryCache {
    let cache = this.codexHistoryCaches.get(deviceId)
    if (cache === undefined) {
      cache = new CodexSessionHistoryCache()
    } else {
      this.codexHistoryCaches.delete(deviceId)
    }
    this.codexHistoryCaches.set(deviceId, cache)
    while (this.codexHistoryCaches.size > 16) {
      const oldest = this.codexHistoryCaches.keys().next().value
      if (oldest === undefined) break
      this.codexHistoryCaches.get(oldest)?.clear()
      this.codexHistoryCaches.delete(oldest)
    }
    return cache
  }

  private acpHistoryCache(deviceId: string, backend: string): AcpSessionHistoryCache {
    const key = `${deviceId}:${backend}`
    let cache = this.acpHistoryCaches.get(key)
    if (cache === undefined) {
      cache = new AcpSessionHistoryCache()
    } else {
      this.acpHistoryCaches.delete(key)
    }
    this.acpHistoryCaches.set(key, cache)
    while (this.acpHistoryCaches.size > 32) {
      const oldest = this.acpHistoryCaches.keys().next().value
      if (oldest === undefined) break
      this.acpHistoryCaches.get(oldest)?.clear()
      this.acpHistoryCaches.delete(oldest)
    }
    return cache
  }

  private clearHistoryCaches(): void {
    for (const cache of this.remoteHistoryCaches.values()) cache.clear()
    for (const cache of this.codexHistoryCaches.values()) cache.clear()
    for (const cache of this.acpHistoryCaches.values()) cache.clear()
    this.remoteHistoryCaches.clear()
    this.codexHistoryCaches.clear()
    this.acpHistoryCaches.clear()
  }

  private selectCodexTarget(virtual: CodexVirtualHarness, remote: ConnectedRemote): void {
    this.recoverable = undefined
    const target = { deviceId: remote.target.deviceId, name: remote.target.name }
    this.gatewaySwitch.selectRemote(virtual, undefined, target)
  }

  private async closeCodexVirtual(invalidatePending = true): Promise<void> {
    if (invalidatePending) this.codexOpenGeneration += 1
    const virtual = this.codexVirtual
    const selection = this.codexVirtualSelection
    this.codexVirtual = undefined
    this.codexVirtualSelection = undefined
    // Keep only navigation IDs in memory, scoped to the Host and Workspace.
    // Capture before the first await: transport close clears `connected` first.
    if (selection !== undefined && virtual !== undefined) {
      for (const [workspaceId, sessionId] of virtual.openedSessions) {
        const key = JSON.stringify([selection.targetDeviceId, workspaceId])
        this.codexOpenedSessions.delete(key)
        this.codexOpenedSessions.set(key, sessionId)
        if (this.codexOpenedSessions.size > 64) {
          this.codexOpenedSessions.delete(this.codexOpenedSessions.keys().next().value!)
        }
      }
    }
    await virtual?.close()
  }

  private async closeCursorVirtual(): Promise<void> {
    const virtual = this.cursorVirtual
    const selection = this.cursorVirtualSelection
    this.cursorVirtual = undefined
    this.cursorVirtualSelection = undefined
    if (selection !== undefined && virtual !== undefined && virtual.openedSessions !== undefined) {
      for (const [workspaceId, sessionId] of virtual.openedSessions) {
        const key = JSON.stringify([selection.targetDeviceId, selection.backend, workspaceId])
        this.acpOpenedSessions.delete(key)
        this.acpOpenedSessions.set(key, sessionId)
        if (this.acpOpenedSessions.size > 64) {
          this.acpOpenedSessions.delete(this.acpOpenedSessions.keys().next().value!)
        }
      }
    }
    await virtual?.close()
  }

  private selectCursorTarget(virtual: AcpVirtualHarness, remote: ConnectedRemote): void {
    this.recoverable = undefined
    const target = { deviceId: remote.target.deviceId, name: remote.target.name }
    this.gatewaySwitch.selectRemote(virtual, undefined, target)
  }

  private assertRemoteCompatible(remote: ConnectedRemote): void {
    const localRemoteGateway = this.gatewaySwitch.supportsCarrier()
    const localSessionGeneration = harnessSessionGeneration(this.host?.localHarnessVersion?.())
    if (localRemoteGateway && remote.features.remoteGateway) {
      if (localSessionGeneration === 'v3' || remote.features.sessionFormat !== 3) return
      throw new ClientModeError(
        'HARNESS_VERSION_INCOMPATIBLE',
        'The selected Host uses Harness Session V3, but this Client uses the legacy Typert Remote session format.',
      )
    }
    throw new ClientModeError(
      'HARNESS_VERSION_INCOMPATIBLE',
      'Both this Client and the selected Host must provide a compatible Harness Typert Remote Gateway transport.',
    )
  }

  private assertLocalHarnessCarrierAvailable(): void {
    if (this.gatewaySwitch.supportsCarrier()) return
    throw new ClientModeError(
      'HARNESS_VERSION_INCOMPATIBLE',
      'This Client does not provide a compatible Harness carrier for the selected remote workspace.',
    )
  }

  private async refreshRemoteFeatures(remote: ConnectedRemote): Promise<RemoteHostFeatures> {
    const key = remote.client as unknown as object
    let pending = this.featureProbePromises.get(key)
    if (pending === undefined) {
      pending = probeRemoteHostFeatures(remote.client, remote.clientVersion)
      this.featureProbePromises.set(key, pending)
      void pending.finally(() => {
        if (this.featureProbePromises.get(key) === pending) this.featureProbePromises.delete(key)
      }).catch(() => undefined)
    }
    const features = await pending
    remote.features = features
    return features
  }

  private async ensureConnected(
    targetDeviceId: string,
    signal?: AbortSignal,
    isCurrent?: () => boolean,
  ): Promise<ConnectedRemote> {
    const lifetime = this.remoteLifetime.signal
    if (this.connected?.target.deviceId === targetDeviceId && isRemoteAlive(this.connected)) return this.connected
    signal = this.beginSelection(signal)
    const next = await this.acquireUiCandidate(targetDeviceId, signal)
    const assertCurrent = (): void => {
      signal?.throwIfAborted()
      if (this.closed || lifetime.aborted || isCurrent?.() === false) {
        throw new ClientModeError('CANCELLED', 'The Remote connection request was superseded or closed.')
      }
    }
    let previous: ConnectedRemote | undefined
    try {
      assertCurrent()
      await this.closePreview()
      assertCurrent()
      previous = this.promoteUiConnection(next)
      this.clearConnectionProgress(next.progressRunId)
    } catch (error) {
      this.clearConnectionProgress(next.progressRunId)
      throw error
    } finally {
      await this.releasePeerSlotLease(targetDeviceId, next, 'tools')
    }
    await this.releaseUiLease(previous).catch(() => undefined)
    return next
  }

  private assertRemoteCurrent(remote: ConnectedRemote, signal?: AbortSignal): void {
    signal?.throwIfAborted()
    if (this.closed || this.connected !== remote) {
      throw new ClientModeError('CANCELLED', 'The Remote workspace request was superseded or closed.')
    }
  }

  async syncIdentityIfStarted(options?: { reload?: boolean }): Promise<void> {
    if (!this.started || this.closed || this.host?.hostStatus().pairingHostOnly) return
    if (options?.reload) {
      this.invalidateHostEnrollment()
      this.server.resetCachedCredentials?.()
      this.clientAuthRequired = false
    }
    await this.ensureIdentity(options)
  }

  async ensureIdentity(options?: { reload?: boolean }): Promise<HostIdentity> {
    if (this.host?.hostStatus().pairingHostOnly) {
      throw new ClientModeError('DEVICE_SCOPE_REQUIRED', 'This Host only accepts incoming Remote connections.')
    }
    if (!options?.reload && this.identityLoadFlight === undefined && this.identity !== undefined) return this.identity
    if (!this.started || this.closed) {
      throw new ClientModeError('IDENTITY_INVALID', 'The client identity is not ready.')
    }
    if (!options?.reload && this.identityLoadFlight !== undefined) return this.identityLoadFlight
    const previous = this.identityLoadFlight
    const flight = (async () => {
      if (previous !== undefined) await previous.catch(() => undefined)
      if (this.host?.hostStatus().pairingHostOnly) {
        throw new ClientModeError('DEVICE_SCOPE_REQUIRED', 'This Host only accepts incoming Remote connections.')
      }
      if (!this.started || this.closed) {
        throw new ClientModeError('IDENTITY_INVALID', 'The client identity is not ready.')
      }
      const identity = await this.identities.loadOrCreate(this.config.deviceName)
      if (this.host?.hostStatus().pairingHostOnly) {
        throw new ClientModeError('DEVICE_SCOPE_REQUIRED', 'This Host only accepts incoming Remote connections.')
      }
      if (!this.started || this.closed) {
        throw new ClientModeError('IDENTITY_INVALID', 'The client identity is not ready.')
      }
      this.identity = identity
      this.server.bindIdentity(identity)
      return identity
    })()
    this.identityLoadFlight = flight
    try {
      return await flight
    } finally {
      if (this.identityLoadFlight === flight) this.identityLoadFlight = undefined
    }
  }

  private requireIdentity(): HostIdentity {
    if (this.host?.hostStatus().pairingHostOnly) throw new ClientModeError('DEVICE_SCOPE_REQUIRED', 'This Host only accepts incoming Remote connections.')
    if (this.identity === undefined) throw new ClientModeError('IDENTITY_INVALID', 'The client identity is not ready.')
    return this.identity
  }

  private beginSelection(signal?: AbortSignal): AbortSignal {
    this.reconnect.cancel()
    this.recoverable = undefined
    this.selectionLifetime.abort(new ClientModeError('CANCELLED', 'The Remote connection request was superseded or closed.'))
    this.selectionLifetime = new AbortController()
    return AbortSignal.any([this.selectionLifetime.signal, this.remoteLifetime.signal, ...(signal === undefined ? [] : [signal])])
  }

  private handleRemoteClose(remote: ConnectedRemote, error?: Error): void {
    const slot = this.peerSlots.get(remote.target.deviceId)
    if (slot !== undefined) {
      // Only this connection instance is gone; a newer instance on the same slot
      // keeps its own leases.
      slot.leases.delete(remote)
      if (slot.remote === remote) slot.remote = undefined
      // Reclaim the slot even when a stale instance closed instead of the
      // current one: the slot is empty once no connection is leased and no dial
      // is still handing off.
      if (slot.remote === undefined && slot.dial === undefined
        && !this.hasActiveSlotLeases(slot) && this.peerSlots.get(remote.target.deviceId) === slot) {
        this.peerSlots.delete(remote.target.deviceId)
      }
    }
    const dropListeners = this.peerDropListeners.get(remote)
    if (dropListeners !== undefined) {
      this.peerDropListeners.delete(remote)
      for (const listener of Array.from(dropListeners)) listener()
    }
    if (this.connected !== remote) return
    const recover = this.recoverable === remote
    this.recoverable = undefined
    this.connected = undefined
    this.connectionProgressRun += 1
    this.connectionProgress = undefined
    this.pendingWorkspaceSelection = undefined
    this.gatewaySwitch.disconnectRemote()
    const cleanup = Promise.allSettled([
      this.closePreview(), this.closeCodexVirtual(), this.closeCursorVirtual(),
      this.codexStreamBridge.closeCodexStreams(remote.client), remote.client.close(),
    ])
    this.logger.warn('remote Harness transport closed', { targetDeviceId: shortId(remote.target.deviceId) })
    if (!this.closed && this.gatewaySwitch.status().mode === 'remote') this.noteClientAuthFailure(error)
    if (!recover || this.closed) return
    this.reconnect.start(async signal => {
      await cleanup
      signal.throwIfAborted()
      const next = await this.acquireUiCandidate(remote.target.deviceId, signal)
      try {
        signal.throwIfAborted()
        this.selectRemoteTarget(next)
        this.promoteUiConnection(next)
        this.clearConnectionProgress(next.progressRunId)
        this.recoveryGeneration += 1
      } finally {
        await this.releasePeerSlotLease(remote.target.deviceId, next, 'tools')
      }
    }, error)
  }
}

function remoteAcpCapabilities(features: RemoteHostFeatures): string[] {
  return [
    ...(features.acpModelLoadsSession ? ['agent.acp.antigravity.model-load.v1'] : []),
    ...(features.acpOpencodeArchive ? ['agent.acp.opencode.archive.v1'] : []),
    ...(features.acpHistoryPage ? ['agent.acp.history.page.v1'] : []),
  ]
}

export { probeRemoteHostFeatures, remoteHostFeatures } from './client-capabilities.js'
export { ClientModeError } from './client-runtime-contract.js'
export type { HostAuthorizationControl, HostConnectionHandle, HostConnectionRpc, RemoteDeviceView, RemoteDirectoryEntry, RemoteDirectoryListing, RemoteHostFeatures, RemoteWorkspaceView } from './client-runtime-contract.js'
