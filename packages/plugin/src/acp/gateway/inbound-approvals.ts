import { randomUUID } from 'node:crypto'
import { MAX_SECURE_MESSAGE_BYTES } from '@ds-harness-remote/protocol'
import { acpApprovalItemId } from '../../attention-tracker.js'
import { RpcError } from '../../safe-error.js'
import type { CursorAcpInbound, CursorAcpLike } from '../adapters/cursor-process.js'
import type { AcpPeerBridge } from '../peer-bridge.js'
import {
  acpApprovalSummary,
  acpDetachedBudgetKey,
  buildAcpApprovalFrameParams,
  isOversizedAcpFrame,
  isRecord,
  isResponseTooLarge,
  mapPermissionDecision,
  MAX_ACP_REPLAY_ENVELOPE_DELTA_BYTES,
  parseRespondEnvelope,
  permissionOptions,
  readNestedSessionId,
  readSessionId,
  shortSessionId,
} from './helpers.js'
import {
  ACP_BUFFER_GLOBAL_PRUNE_INTERVAL_MS,
  ACP_BUFFER_WARN_INTERVAL_MS,
  ACP_FRAME_BUFFER_TTL_MS,
  APPROVAL_TTL_MS,
  CATCH_UP_SESSION_UPDATES,
  DETACHED_ACP_APPROVAL_METHODS,
  MAX_BUFFERED_ACP_FRAMES,
  MAX_BUFFERED_ACP_SESSIONS,
  MAX_TURN_CATCH_UP_FRAMES,
  type BufferedAcpFrame,
  type BufferedAcpFrameOrigin,
  type GatewayHostContext,
  type PendingApproval,
  type PromptTask,
} from './types.js'

const SUPPORTED_APPROVAL_METHODS = new Set([
  'session/request_permission',
  'cursor/create_plan',
  'cursor/ask_question',
])

export function deleteApproval(host: GatewayHostContext, handle: string): boolean {
  const existing = host.approvals.get(handle)
  if (existing === undefined) return false
  host.approvals.delete(handle)
  host.detachedApprovalBudget.release(acpDetachedBudgetKey(existing.backend, handle))
  return true
}

export function pruneExpiredApprovals(host: GatewayHostContext, now = Date.now()): Array<[string, PendingApproval]> {
  const expired: Array<[string, PendingApproval]> = []
  for (const [handle, approval] of [...host.approvals.entries()]) {
    if (approval.expiresAt <= now) {
      host.deleteApproval(handle)
      host.attention?.onInteractionResolved(acpApprovalItemId(approval.backend, handle))
      expired.push([handle, approval])
    }
  }
  return expired
}

export function scheduleApprovalExpiry(host: GatewayHostContext): void {
  if (host.approvalExpiryTimer !== undefined) {
    clearTimeout(host.approvalExpiryTimer)
    host.approvalExpiryTimer = undefined
  }
  const next = [...host.approvals.values()].reduce<number | undefined>((min, item) => {
    if (min === undefined || item.expiresAt < min) return item.expiresAt
    return min
  }, undefined)
  if (next === undefined) return
  host.approvalExpiryTimer = setTimeout(() => {
    host.approvalExpiryTimer = undefined
    const expired = pruneExpiredApprovals(host)
    scheduleApprovalExpiry(host)
    for (const [, approval] of expired) {
      void approval.client.respondError(approval.upstreamId, -32800, 'Cursor approval expired.').catch(() => undefined)
    }
  }, Math.max(0, next - Date.now()))
  host.approvalExpiryTimer.unref?.()
}

function validatePendingApprovalForRespond(
  host: GatewayHostContext,
  connectionId: string,
  requestHandle: string,
  pending: PendingApproval,
): void {
  if (pending.expiresAt <= Date.now()) {
    host.deleteApproval(requestHandle)
    host.scheduleApprovalExpiry()
    host.attention?.onInteractionResolved(acpApprovalItemId(pending.backend, requestHandle))
    void pending.client.respondError(pending.upstreamId, -32800, 'Cursor approval expired.').catch(() => undefined)
    throw new RpcError('CURSOR_APPROVAL_NOT_FOUND', 'The Cursor approval is missing, expired, or belongs to another connection.')
  }
  if (pending.ownerConnectionId !== null) {
    if (pending.ownerConnectionId !== connectionId) {
      throw new RpcError('CURSOR_APPROVAL_NOT_FOUND', 'The Cursor approval is missing, expired, or belongs to another connection.')
    }
    if (host.sessionOwners.get(pending.sessionId) !== connectionId) {
      throw new RpcError('CURSOR_APPROVAL_NOT_FOUND', 'The ACP approval scope is no longer active.')
    }
  } else {
    const currentOwner = host.sessionOwners.get(pending.sessionId)
    if (currentOwner !== undefined && currentOwner !== connectionId && host.peers.has(currentOwner)) {
      throw new RpcError('REQUEST_CONFLICT', 'Another Remote connection currently owns this ACP session.')
    }
  }
  if (host.sessionBackends.get(pending.sessionId) !== pending.backend
    || host.requireAcp(pending.backend) !== pending.client) {
    throw new RpcError('CURSOR_APPROVAL_NOT_FOUND', 'The ACP approval scope is no longer active.')
  }
}

export async function handleRespond(
  host: GatewayHostContext,
  connectionId: string,
  input: unknown,
): Promise<{ resolved: true }> {
  const params = parseRespondEnvelope(input)
  if (!host.peers.has(connectionId)) {
    throw new RpcError('ACP_CONNECTION_CLOSED', 'The ACP connection is closed.')
  }
  const pending = host.approvals.get(params.requestHandle)
  if (pending === undefined) {
    throw new RpcError('CURSOR_APPROVAL_NOT_FOUND', 'The Cursor approval is missing, expired, or belongs to another connection.')
  }
  validatePendingApprovalForRespond(host, connectionId, params.requestHandle, pending)
  const result = mapPermissionDecision(params, pending)
  // True single-assignment: synchronously remove BEFORE the first await.
  host.deleteApproval(params.requestHandle)
  if (pending.ownerConnectionId === null) {
    host.sessionOwners.set(pending.sessionId, connectionId)
  }
  host.scheduleApprovalExpiry()
  host.attention?.onInteractionResolved(acpApprovalItemId(pending.backend, params.requestHandle))
  if (params.decision === 'cancel') {
    await pending.client.respondError(pending.upstreamId, -32800, 'Cancelled by Remote client.')
    return { resolved: true }
  }
  await pending.client.respond(pending.upstreamId, result)
  return { resolved: true }
}

export function detachPeerApprovals(
  host: GatewayHostContext,
  connectionId: string,
  disconnectReason: string,
  sessionId?: string,
): void {
  for (const [handle, approval] of [...host.approvals.entries()]) {
    if (approval.ownerConnectionId !== connectionId) continue
    if (sessionId !== undefined && approval.sessionId !== sessionId) continue
    if (
      !host.closed
      && host.detachedApprovalGraceMs > 0
      && DETACHED_ACP_APPROVAL_METHODS.has(approval.method)
      && host.detachedApprovalBudget.tryAcquire(acpDetachedBudgetKey(approval.backend, handle))
    ) {
      const detachedExpiresAt = Date.now() + host.detachedApprovalGraceMs
      approval.ownerConnectionId = null
      approval.detachedExpiresAt = detachedExpiresAt
      approval.expiresAt = detachedExpiresAt
      host.attention?.onInteractionDetached(acpApprovalItemId(approval.backend, handle), detachedExpiresAt)
    } else {
      host.deleteApproval(handle)
      host.attention?.onInteractionResolved(acpApprovalItemId(approval.backend, handle))
      void approval.client.respondError(approval.upstreamId, -32800, disconnectReason).catch(() => undefined)
    }
  }
  host.scheduleApprovalExpiry()
}

function isPendingApprovalStillDeliverable(
  host: GatewayHostContext,
  connectionId: string,
  requestHandle: string,
  approval: PendingApproval,
): boolean {
  return host.approvals.get(requestHandle) === approval
    && approval.expiresAt > Date.now()
    && (approval.ownerConnectionId === null || approval.ownerConnectionId === connectionId)
}

export async function deliverPendingApprovals(
  host: GatewayHostContext,
  connectionId: string,
  sessionId: string,
  isStreamCurrent: () => boolean = () => true,
): Promise<void> {
  const peer = host.peers.get(connectionId)
  if (peer === undefined) return
  const expired = pruneExpiredApprovals(host)
  if (expired.length > 0) {
    host.scheduleApprovalExpiry()
    for (const [, approval] of expired) {
      void approval.client.respondError(approval.upstreamId, -32800, 'Cursor approval expired.').catch(() => undefined)
    }
  }
  const currentOwner = host.sessionOwners.get(sessionId)
  if (currentOwner !== undefined && currentOwner !== connectionId && host.peers.has(currentOwner)) return
  const live = [...host.approvals.entries()].filter(([, approval]) =>
    approval.sessionId === sessionId
    && (approval.ownerConnectionId === null || approval.ownerConnectionId === connectionId))
  for (const [requestHandle, approval] of live) {
    if (host.closed || host.peers.get(connectionId) !== peer
      || host.sessionOwners.get(sessionId) !== connectionId || !isStreamCurrent()) return
    if (!isPendingApprovalStillDeliverable(host, connectionId, requestHandle, approval)) continue
    await peer.publishInbound(sessionId, {
      method: approval.method,
      params: buildAcpApprovalFrameParams(approval.params, requestHandle, sessionId, approval.method),
    })
  }
}

async function handleInboundNotification(
  host: GatewayHostContext,
  backend: string,
  message: CursorAcpInbound,
): Promise<void> {
  const sessionId = readSessionId(message.params) ?? readNestedSessionId(message.params)
  if (sessionId === undefined) return
  if (!host.sessionBackends.has(sessionId)) {
    host.sessionBackends.set(sessionId, backend)
  }
  if (message.method === 'session/update' && isRecord(message.params) && isRecord(message.params.update)) {
    const update = message.params.update
    if ((update.sessionUpdate === 'session_info_update' || update.type === 'session_info_update')
      && typeof update.title === 'string') {
      host.rememberSessionTitle(sessionId, update.title, { backend })
    }
  }
  await host.publishToSession(sessionId, { method: message.method, params: message.params })
}

async function tryAutoAllowPermission(
  host: GatewayHostContext,
  client: CursorAcpLike,
  sessionId: string,
  message: Extract<CursorAcpInbound, { kind: 'request' }>,
): Promise<{ handled: true } | { handled: false; options: PendingApproval['options'] }> {
  if (message.method !== 'session/request_permission') return { handled: false, options: [] }
  let options: PendingApproval['options']
  try {
    options = permissionOptions(message.params)
  } catch {
    await client.respondError(message.id, -32602, 'The ACP permission options are invalid.')
    return { handled: true }
  }
  const allowOption = options.find(item => item.kind === 'allow_once')
  if (host.sessionPermissions.get(sessionId) === 'danger-full-access' && allowOption) {
    await client.respond(message.id, { outcome: { outcome: 'selected', optionId: allowOption.optionId } })
    return { handled: true }
  }
  return { handled: false, options }
}

async function holdDetachedApproval(
  host: GatewayHostContext,
  backend: string,
  client: CursorAcpLike,
  sessionId: string,
  message: Extract<CursorAcpInbound, { kind: 'request' }>,
  options: PendingApproval['options'],
  requestHandle: string,
  interactionStatus: 'waiting_question' | 'waiting_approval',
  summary: string | undefined,
): Promise<void> {
  if (!host.detachedApprovalBudget.tryAcquire(acpDetachedBudgetKey(backend, requestHandle))) {
    await client.respondError(message.id, -32602, 'The ACP request has no active owner or supported method.')
    return
  }
  const detachedExpiresAt = Date.now() + host.detachedApprovalGraceMs
  host.approvals.set(requestHandle, {
    upstreamId: message.id,
    ownerConnectionId: null,
    sessionId,
    method: message.method,
    params: message.params,
    expiresAt: detachedExpiresAt,
    detachedExpiresAt,
    backend,
    client,
    options,
  })
  host.scheduleApprovalExpiry()
  host.attention?.onInteractionPending({
    ...host.attentionSessionInfo(backend, sessionId),
    id: acpApprovalItemId(backend, requestHandle),
    status: interactionStatus,
    detachedExpiresAt,
    ...(summary === undefined ? {} : { summary }),
  })
}

async function fallbackApprovalToDetachedOrReject(
  host: GatewayHostContext,
  backend: string,
  client: CursorAcpLike,
  owner: string,
  sessionId: string,
  message: Extract<CursorAcpInbound, { kind: 'request' }>,
  requestHandle: string,
  error: unknown,
): Promise<void> {
  const current = host.approvals.get(requestHandle)
  // Guard against races where dropPeer/releaseSession/respond/cancel/reconfigure/close
  // already transitioned or resolved this approval while publishInbound was suspended.
  if (current === undefined || current.ownerConnectionId !== owner) return
  if (
    !host.closed
    && !host.pendingReconfiguration.has(backend)
    && host.backendInstances.get(backend)?.client === client
    && !host.cancelledSessions.has(sessionId)
    && !isResponseTooLarge(error)
    && host.detachedApprovalGraceMs > 0
    && DETACHED_ACP_APPROVAL_METHODS.has(message.method)
    && host.detachedApprovalBudget.tryAcquire(acpDetachedBudgetKey(backend, requestHandle))
  ) {
    const detachedExpiresAt = Date.now() + host.detachedApprovalGraceMs
    current.ownerConnectionId = null
    current.detachedExpiresAt = detachedExpiresAt
    current.expiresAt = detachedExpiresAt
    host.scheduleApprovalExpiry()
    host.attention?.onInteractionDetached(acpApprovalItemId(backend, requestHandle), detachedExpiresAt)
    return
  }
  if (host.deleteApproval(requestHandle)) {
    host.scheduleApprovalExpiry()
    host.attention?.onInteractionResolved(acpApprovalItemId(backend, requestHandle))
    await client.respondError(message.id, -32800, 'Remote approval delivery failed.')
  }
}

async function deliverLiveApproval(
  host: GatewayHostContext,
  backend: string,
  client: CursorAcpLike,
  owner: string,
  peer: AcpPeerBridge,
  sessionId: string,
  message: Extract<CursorAcpInbound, { kind: 'request' }>,
  options: PendingApproval['options'],
  requestHandle: string,
  interactionStatus: 'waiting_question' | 'waiting_approval',
  summary: string | undefined,
): Promise<void> {
  host.approvals.set(requestHandle, {
    upstreamId: message.id,
    ownerConnectionId: owner,
    sessionId,
    method: message.method,
    params: message.params,
    expiresAt: Date.now() + APPROVAL_TTL_MS,
    backend,
    client,
    options,
  })
  host.scheduleApprovalExpiry()
  host.attention?.onInteractionPending({
    ...host.attentionSessionInfo(backend, sessionId),
    id: acpApprovalItemId(backend, requestHandle),
    status: interactionStatus,
    ...(summary === undefined ? {} : { summary }),
  })
  try {
    await peer.publishInbound(sessionId, {
      method: message.method,
      params: buildAcpApprovalFrameParams(message.params, requestHandle, sessionId, message.method),
    })
  } catch (error) {
    await fallbackApprovalToDetachedOrReject(host, backend, client, owner, sessionId, message, requestHandle, error)
  }
}

function canHoldDetachedApproval(
  host: GatewayHostContext,
  owner: string | undefined,
  sessionId: string | undefined,
  method: string,
): boolean {
  return owner === undefined
    && sessionId !== undefined
    && host.promptsInProgress.has(sessionId)
    && !host.cancelledSessions.has(sessionId)
    && host.detachedApprovalGraceMs > 0
    && DETACHED_ACP_APPROVAL_METHODS.has(method)
    && host.detachedApprovalBudget.hasCapacity()
}

function resolveLiveApprovalOwner(
  host: GatewayHostContext,
  sessionId: string | undefined,
): { owner: string | undefined; peer: AcpPeerBridge | undefined } {
  const rawOwner = sessionId === undefined ? undefined : host.sessionOwners.get(sessionId)
  const peer = rawOwner === undefined ? undefined : host.peers.get(rawOwner)
  if (rawOwner !== undefined && peer === undefined && sessionId !== undefined) {
    host.sessionOwners.delete(sessionId)
  }
  return { owner: peer === undefined ? undefined : rawOwner, peer }
}

function isSupportedInboundApprovalMethod(backend: string, method: string): boolean {
  return SUPPORTED_APPROVAL_METHODS.has(method) && !(method.startsWith('cursor/') && backend !== 'cursor')
}

async function handleInboundRequest(
  host: GatewayHostContext,
  backend: string,
  boundBackend: string | undefined,
  sessionId: string | undefined,
  message: Extract<CursorAcpInbound, { kind: 'request' }>,
): Promise<void> {
  const { owner, peer } = resolveLiveApprovalOwner(host, sessionId)
  const client = host.requireAcp(backend)
  const hasLiveOwner = owner !== undefined && peer !== undefined
  if (
    sessionId === undefined
    || host.cancelledSessions.has(sessionId)
    || boundBackend !== backend
    || !isSupportedInboundApprovalMethod(backend, message.method)
    || (!hasLiveOwner && !canHoldDetachedApproval(host, owner, sessionId, message.method))
  ) {
    await client.respondError(message.id, -32602, 'The ACP request has no active owner or supported method.')
    return
  }
  const perm = await tryAutoAllowPermission(host, client, sessionId, message)
  if (perm.handled) return
  const requestHandle = randomUUID()
  const interactionStatus = message.method === 'cursor/ask_question' ? 'waiting_question' : 'waiting_approval'
  const summary = acpApprovalSummary(message.method, message.params)
  if (!hasLiveOwner) {
    await holdDetachedApproval(host, backend, client, sessionId, message, perm.options, requestHandle, interactionStatus, summary)
    return
  }
  await deliverLiveApproval(host, backend, client, owner, peer, sessionId, message, perm.options, requestHandle, interactionStatus, summary)
}

export async function handleInbound(
  host: GatewayHostContext,
  backend: string,
  message: CursorAcpInbound,
): Promise<void> {
  const incomingId = readSessionId(message.params) ?? readNestedSessionId(message.params)
  const boundBackend = incomingId === undefined ? undefined : host.sessionBackends.get(incomingId)
  if (boundBackend !== undefined && boundBackend !== backend) {
    if (message.kind === 'request') {
      await host.requireAcp(backend).respondError(message.id, -32602, 'The ACP session backend does not match.')
    }
    return
  }
  // session/update is a stream notification even if a buggy agent attaches an id.
  if (message.kind === 'notification' || message.method === 'session/update') {
    await handleInboundNotification(host, backend, message)
    return
  }
  await handleInboundRequest(host, backend, boundBackend, incomingId, message)
}

export function sessionMaxSecureMessageBytes(
  host: GatewayHostContext,
  sessionId: string,
  peer?: AcpPeerBridge,
): number {
  if (peer !== undefined) return peer.maxSecureMessageBytes?.() ?? MAX_SECURE_MESSAGE_BYTES
  const ownerId = host.sessionOwners.get(sessionId)
  const owner = ownerId === undefined ? undefined : host.peers.get(ownerId)
  return owner?.maxSecureMessageBytes?.() ?? MAX_SECURE_MESSAGE_BYTES
}

export function buildTerminalPromptFrame(
  host: GatewayHostContext,
  sessionId: string,
  baseUpdate: Record<string, unknown>,
  catchUp: Array<{ method: string; params: unknown }>,
  maxBytes = sessionMaxSecureMessageBytes(host, sessionId),
): { method: string; params: unknown } {
  const build = (items: Array<{ method: string; params: unknown }>) => ({
    method: 'session/update',
    params: {
      sessionId,
      update: {
        ...baseUpdate,
        ...(items.length > 0 ? { catchUp: items } : {}),
      },
    },
  })
  if (catchUp.length === 0) return build([])
  const full = build(catchUp)
  if (!isOversizedAcpFrame(sessionId, full, maxBytes)) return full
  let low = 1
  let high = catchUp.length - 1
  let best: { method: string; params: unknown } = build([])
  while (low <= high) {
    const mid = Math.floor((low + high) / 2)
    const candidate = build(catchUp.slice(catchUp.length - mid))
    if (!isOversizedAcpFrame(sessionId, candidate, maxBytes)) {
      best = candidate
      low = mid + 1
    } else {
      high = mid - 1
    }
  }
  host.logger.warn('Trimmed ACP turn catchUp to fit secure channel limit', {
    sessionId: shortSessionId(sessionId),
    originalCount: catchUp.length,
  })
  return best
}

export function publishPromptTerminal(
  host: GatewayHostContext,
  sessionId: string,
  task: PromptTask,
  update: Record<string, unknown>,
  catchUp: Array<{ method: string; params: unknown }>,
): Promise<void> {
  const terminal = { ...update, turnId: task.turnId }
  const frame = buildTerminalPromptFrame(host, sessionId, terminal, catchUp)
  const { origin } = task
  // 只为原发起连接构造关联号，共享缓冲与跨连接重放不附带 clientRequestId。
  return host.publishToSession(sessionId, frame, origin && {
    origin,
    build: () => buildTerminalPromptFrame(host, sessionId, { ...terminal, clientRequestId: origin.clientRequestId }, catchUp),
  })
}

export function resolveReplayedFrame(
  host: GatewayHostContext,
  connectionId: string,
  peer: AcpPeerBridge,
  sessionId: string,
  frame: BufferedAcpFrame,
): { method: string; params: unknown } {
  const isOrigin = frame.origin !== undefined
    && frame.origin.connectionId === connectionId
    && (frame.origin.peer === undefined || frame.origin.peer === peer)
  const params = frame.params
  const update = isRecord(params) && isRecord(params.update) ? params.update : undefined
  const effectiveUpdate = update === undefined
    ? undefined
    : (isOrigin ? { ...update, clientRequestId: frame.origin!.clientRequestId } : update)
  const candidate = effectiveUpdate === undefined
    ? { method: frame.method, params: frame.params }
    : { method: frame.method, params: { ...(params as Record<string, unknown>), update: effectiveUpdate } }
  const maxBytes = sessionMaxSecureMessageBytes(host, sessionId, peer)
  if (!isOversizedAcpFrame(sessionId, candidate, maxBytes) || effectiveUpdate === undefined || !Array.isArray(effectiveUpdate.catchUp)) {
    return candidate
  }
  const catchUp = effectiveUpdate.catchUp.filter(
    (item): item is { method: string; params: unknown } => isRecord(item) && typeof item.method === 'string',
  )
  const { catchUp: _ignored, ...baseUpdate } = effectiveUpdate
  return buildTerminalPromptFrame(host, sessionId, baseUpdate, catchUp, maxBytes)
}

async function sendSingleReplayedFrame(
  host: GatewayHostContext,
  connectionId: string,
  peer: AcpPeerBridge,
  sessionId: string,
  frame: BufferedAcpFrame,
  maxBytes: number,
): Promise<void> {
  // Consume only this frame before sending. A replacement stream can drain
  // the remaining queue while this publish is suspended, without duplicates.
  const pending = host.recentFrames.get(sessionId)
  const index = pending?.indexOf(frame) ?? -1
  if (pending === undefined || index === -1) return
  pending.splice(index, 1)
  if (pending.length === 0) {
    host.recentFrames.delete(sessionId)
    host.bufferWarnState.delete(sessionId)
  }
  const resolved = resolveReplayedFrame(host, connectionId, peer, sessionId, frame)
  if (isOversizedAcpFrame(sessionId, resolved, maxBytes)) {
    host.logger.warn('Skipped oversized buffered ACP frame during replay', {
      sessionId: shortSessionId(sessionId),
      method: frame.method,
    })
    return
  }
  try {
    await peer.publishInbound(sessionId, resolved, true)
  } catch (error) {
    if (isResponseTooLarge(error)) {
      host.logger.warn('Skipped oversized buffered ACP frame during replay', {
        sessionId: shortSessionId(sessionId),
        method: frame.method,
      })
      return
    }
    throw error
  }
}

export async function replayBufferedFrames(
  host: GatewayHostContext,
  connectionId: string,
  sessionId: string,
  isStreamCurrent: () => boolean = () => true,
): Promise<void> {
  const peer = host.peers.get(connectionId)
  if (peer === undefined) return
  pruneFrameBuffer(host, sessionId)
  const buffered = [...(host.recentFrames.get(sessionId) ?? [])]
  if (buffered.length === 0) return
  host.logger.debug('Replaying buffered ACP frames', {
    sessionId: shortSessionId(sessionId),
    count: buffered.length,
  })
  const maxBytes = sessionMaxSecureMessageBytes(host, sessionId, peer)
  for (const frame of buffered) {
    if (host.closed || host.peers.get(connectionId) !== peer
      || host.sessionOwners.get(sessionId) !== connectionId || !isStreamCurrent()) return
    await sendSingleReplayedFrame(host, connectionId, peer, sessionId, frame, maxBytes)
  }
}

export function recordTurnCatchUp(
  host: GatewayHostContext,
  sessionId: string,
  frame: { method: string; params: unknown },
): void {
  const list = host.turnCatchUp.get(sessionId)
  if (list === undefined || frame.method !== 'session/update') return
  const params = isRecord(frame.params) ? frame.params : undefined
  const update = params !== undefined && isRecord(params.update) ? params.update : params
  const kind = update !== undefined && typeof update.sessionUpdate === 'string'
    ? update.sessionUpdate
    : undefined
  if (kind === undefined || !CATCH_UP_SESSION_UPDATES.has(kind)) return
  list.push({ method: frame.method, params: frame.params })
  while (list.length > MAX_TURN_CATCH_UP_FRAMES) list.shift()
}

function selectOutboundFrame(
  ownerId: string | undefined,
  owner: AcpPeerBridge | undefined,
  frame: { method: string; params: unknown },
  originFrame?: { origin: BufferedAcpFrameOrigin; build: () => { method: string; params: unknown } },
): { method: string; params: unknown } {
  if (
    owner !== undefined
    && originFrame !== undefined
    && ownerId === originFrame.origin.connectionId
    && (originFrame.origin.peer === undefined || owner === originFrame.origin.peer)
  ) {
    return originFrame.build()
  }
  return frame
}

function isPreparedFrameOversized(
  sessionId: string,
  frame: { method: string; params: unknown },
  maxBytes: number,
  prepared?: ReturnType<NonNullable<AcpPeerBridge['prepareInbound']>>,
): boolean {
  if (prepared === undefined) return isOversizedAcpFrame(sessionId, frame, maxBytes)
  const len = prepared.encoded.bytes.byteLength
  return len > maxBytes || (len + MAX_ACP_REPLAY_ENVELOPE_DELTA_BYTES > maxBytes && isOversizedAcpFrame(sessionId, frame, maxBytes))
}

export async function publishToSession(
  host: GatewayHostContext,
  sessionId: string,
  frame: { method: string; params: unknown },
  originFrame?: { origin: BufferedAcpFrameOrigin; build: () => { method: string; params: unknown } },
): Promise<void> {
  const ownerId = host.sessionOwners.get(sessionId)
  const owner = ownerId === undefined ? undefined : host.peers.get(ownerId)
  const maxBytes = sessionMaxSecureMessageBytes(host, sessionId, owner)
  const outbound = selectOutboundFrame(ownerId, owner, frame, originFrame)
  // Reuse one encoded ACP event on the live owner path. The replay envelope
  // differs from a live event by at most `hostTurnActive: true->false` (+1B)
  // and `,"replayed":true` (+16B), so only frames within that 17-byte window
  // need an exact replay-envelope size check.
  const prepared = owner !== undefined && outbound === frame && typeof owner.prepareInbound === 'function'
    ? owner.prepareInbound(sessionId, frame)
    : undefined
  const oversized = isPreparedFrameOversized(sessionId, frame, maxBytes, prepared)
  if (!oversized) recordTurnCatchUp(host, sessionId, frame)
  // A session belongs to exactly one connection (claimSession rejects a second
  // owner), so its live output must never reach another device. Unclaimed or
  // departed owners buffer for the next claimer instead of broadcasting.
  if (owner === undefined) {
    if (oversized) {
      host.logger.warn('Dropped oversized ACP frame without buffering', { sessionId: shortSessionId(sessionId), method: frame.method })
      return
    }
    bufferFrame(host, sessionId, frame, originFrame?.origin, true)
    return
  }
  try {
    await owner.publishInbound(sessionId, outbound, false, prepared)
  } catch (error) {
    if (oversized || isResponseTooLarge(error)) {
      const list = host.turnCatchUp.get(sessionId)
      if (list !== undefined && list.at(-1)?.params === frame.params) list.pop()
      host.logger.warn('Dropped oversized ACP frame without buffering', { sessionId: shortSessionId(sessionId), method: frame.method })
      return
    }
    bufferFrame(host, sessionId, frame, originFrame?.origin, true)
  }
}

function logBufferedFrameWarning(
  host: GatewayHostContext,
  sessionId: string,
  method: string,
  bufferedCount: number,
  now: number,
): void {
  const warnState = host.bufferWarnState.get(sessionId)
  if (warnState === undefined || now - warnState.at >= ACP_BUFFER_WARN_INTERVAL_MS || now < warnState.at) {
    const suppressed = warnState?.suppressed ?? 0
    host.bufferWarnState.set(sessionId, { at: now, suppressed: 0 })
    host.logger.warn('Buffered ACP frame for later replay', {
      sessionId: shortSessionId(sessionId),
      method,
      buffered: bufferedCount,
      ...(suppressed > 0 ? { suppressed } : {}),
    })
  } else {
    warnState.suppressed += 1
  }
}

export function bufferFrame(
  host: GatewayHostContext,
  sessionId: string,
  frame: { method: string; params: unknown },
  origin?: BufferedAcpFrameOrigin,
  sizeChecked = false,
): void {
  if (!sizeChecked && isOversizedAcpFrame(sessionId, frame, sessionMaxSecureMessageBytes(host, sessionId))) {
    host.logger.warn('Dropped oversized ACP frame without buffering', {
      sessionId: shortSessionId(sessionId),
      method: frame.method,
    })
    return
  }
  const now = Date.now()
  pruneFrameBuffer(host, sessionId, now)
  if (now - host.lastBufferGlobalPruneAt >= ACP_BUFFER_GLOBAL_PRUNE_INTERVAL_MS || now < host.lastBufferGlobalPruneAt) {
    pruneAllFrameBuffers(host, now)
  }
  const list = host.recentFrames.get(sessionId) ?? []
  host.recentFrames.delete(sessionId)
  const previous = list.at(-1)
  let unordered = host.unorderedFrameLists.has(list)
  if (previous !== undefined && now < previous.at) unordered = true
  list.push({ method: frame.method, params: frame.params, at: now, ...(origin ? { origin } : {}) })
  const bounded = list.length > MAX_BUFFERED_ACP_FRAMES
    ? list.slice(list.length - MAX_BUFFERED_ACP_FRAMES)
    : list
  if (unordered) host.unorderedFrameLists.add(bounded)
  host.recentFrames.set(sessionId, bounded)
  evictExcessBufferedSessions(host, now)
  logBufferedFrameWarning(host, sessionId, frame.method, bounded.length, now)
}

export function pruneFrameBuffer(host: GatewayHostContext, sessionId: string, now = Date.now()): void {
  const list = host.recentFrames.get(sessionId)
  if (list === undefined) return
  if (list.length === 0) {
    host.recentFrames.delete(sessionId)
    host.bufferWarnState.delete(sessionId)
    return
  }
  const validAfter = now - ACP_FRAME_BUFFER_TTL_MS
  if (!host.unorderedFrameLists.has(list)) {
    if (list[0]!.at >= validAfter) return
    if (list[list.length - 1]!.at < validAfter) {
      host.recentFrames.delete(sessionId)
      host.bufferWarnState.delete(sessionId)
      return
    }
    let firstValid = 1
    while (firstValid < list.length && list[firstValid]!.at < validAfter) firstValid += 1
    host.recentFrames.set(sessionId, list.slice(firstValid))
    return
  }
  const next = list.filter(frame => frame.at >= validAfter)
  if (next.length === 0) {
    host.recentFrames.delete(sessionId)
    host.bufferWarnState.delete(sessionId)
  } else {
    host.unorderedFrameLists.add(next)
    host.recentFrames.set(sessionId, next)
  }
}

export function pruneAllFrameBuffers(host: GatewayHostContext, now: number): void {
  host.lastBufferGlobalPruneAt = now
  for (const sessionId of [...host.recentFrames.keys()]) {
    pruneFrameBuffer(host, sessionId, now)
  }
}

export function evictExcessBufferedSessions(host: GatewayHostContext, now: number): void {
  if (host.recentFrames.size <= MAX_BUFFERED_ACP_SESSIONS) return
  pruneAllFrameBuffers(host, now)
  while (host.recentFrames.size > MAX_BUFFERED_ACP_SESSIONS) {
    const oldest = host.recentFrames.keys().next().value
    if (oldest === undefined) break
    host.recentFrames.delete(oldest)
    host.bufferWarnState.delete(oldest)
  }
}
