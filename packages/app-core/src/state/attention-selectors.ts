import {
  MAX_ATTENTION_COUNT,
  compareAttentionItems,
  type AttentionDigest,
  type AttentionItem,
  type AttentionMode,
  type AttentionUrgency,
  type AttentionUrgentKind,
} from '@ds-harness-remote/protocol'
import type { RemoteDevice } from '../types'

export interface AttentionGroups {
  /** `waiting_question`, `waiting_approval`, `failed_unread` */
  attention: AttentionItem[]
  /** `completed_unread` */
  finished: AttentionItem[]
  /** `running` */
  running: AttentionItem[]
}

export interface AttentionCounts {
  pendingApprovals: number
  pendingQuestions: number
  runningSessions: number
  completedUnread: number
  failedUnread: number
  totalUrgent: number
  totalActive: number
}

export interface HostAttentionSnapshot {
  hostId: string
  items: AttentionItem[]
  digest: AttentionDigest | null
  revision: number
  supported: boolean
  syncedAt: number
}

export type HostAttentionFreshness =
  | 'live'
  | 'digest-match'
  | 'digest-stale'
  | 'digest-cleared'
  | 'digest-only'
  | 'offline-cache'
  | 'none'

export interface HostAttentionOverview {
  deviceId: string
  isConnectedHost: boolean
  pendingApprovals: number
  pendingQuestions: number
  runningSessions: number
  completedUnread: number
  failedUnread: number
  totalUrgent: number
  totalActive: number
  hasFailedSignal: boolean
  freshness: HostAttentionFreshness
  syncedAt?: number
  items: readonly AttentionItem[]
}

export interface CrossHostAttentionCounts extends AttentionCounts {
  otherHostsUrgent: number
  otherHostsActive: number
}

function capCount(value: number): number {
  return Math.max(0, Math.min(MAX_ATTENTION_COUNT, Math.floor(value)))
}

/**
 * Splits items into the three exclusive Attention Inbox buckets while preserving
 * deterministic `compareAttentionItems` priority ordering within each bucket.
 */
export function selectAttentionGroups(items: readonly AttentionItem[]): AttentionGroups {
  const sorted = [...items].sort(compareAttentionItems)
  const attention: AttentionItem[] = []
  const finished: AttentionItem[] = []
  const running: AttentionItem[] = []
  for (const item of sorted) {
    if (
      item.status === 'waiting_question'
      || item.status === 'waiting_approval'
      || item.status === 'failed_unread'
    ) {
      attention.push(item)
    } else if (item.status === 'completed_unread') {
      finished.push(item)
    } else if (item.status === 'running') {
      running.push(item)
    }
  }
  return { attention, finished, running }
}

/** Computes aggregate counts used by header pills, badges, and live surfaces. */
export function selectAttentionCounts(items: readonly AttentionItem[]): AttentionCounts {
  let pendingApprovals = 0
  let pendingQuestions = 0
  let runningSessions = 0
  let completedUnread = 0
  let failedUnread = 0
  for (const item of items) {
    switch (item.status) {
      case 'waiting_approval':
        pendingApprovals += 1
        break
      case 'waiting_question':
        pendingQuestions += 1
        break
      case 'running':
        runningSessions += 1
        break
      case 'completed_unread':
        completedUnread += 1
        break
      case 'failed_unread':
        failedUnread += 1
        break
    }
  }
  const totalUrgent = pendingApprovals + pendingQuestions
  return {
    pendingApprovals,
    pendingQuestions,
    runningSessions,
    completedUnread,
    failedUnread,
    totalUrgent,
    totalActive: items.length,
  }
}

/**
 * Ids of unread finished items (`completed_unread` / `failed_unread`) for the
 * session currently being viewed, so that watching a turn complete — or
 * opening the session — can mark those items read. Mirrors the live-surface
 * viewing definition: the session id must match, and the mode must match
 * when one is given.
 */
export function selectViewingUnreadItemIds(
  items: readonly AttentionItem[],
  viewing: { sessionId: string; mode?: AttentionMode },
): string[] {
  if (!viewing.sessionId) return []
  const ids: string[] = []
  for (const item of items) {
    if (item.sessionId !== viewing.sessionId) continue
    if (viewing.mode !== undefined && item.mode !== viewing.mode) continue
    if (item.status === 'completed_unread' || item.status === 'failed_unread') {
      ids.push(item.id)
    }
  }
  return ids
}

/** Total non-negative count reported by a blind Server AttentionDigest. */
export function totalAttentionDigestCount(digest?: AttentionDigest | null): number {
  if (digest === undefined || digest === null) return 0
  return Math.max(0, digest.pendingApprovals)
    + Math.max(0, digest.pendingQuestions)
    + Math.max(0, digest.runningSessions)
    + Math.max(0, digest.completedUnread)
}

function resolveConnectedHostOverview(
  deviceId: string,
  activeItems: readonly AttentionItem[],
  cachedSnapshot?: HostAttentionSnapshot,
): HostAttentionOverview {
  const counts = selectAttentionCounts(activeItems)
  return {
    deviceId,
    isConnectedHost: true,
    ...counts,
    hasFailedSignal: counts.failedUnread > 0,
    freshness: 'live',
    syncedAt: cachedSnapshot?.syncedAt,
    items: activeItems,
  }
}

function resolveDigestFreshness(
  totalActive: number,
  digest: AttentionDigest,
  cachedItems: readonly AttentionItem[],
  cachedSnapshot?: HostAttentionSnapshot,
): { freshness: HostAttentionFreshness; previewItems: readonly AttentionItem[] } {
  if (totalActive === 0) {
    return { freshness: 'digest-cleared', previewItems: [] }
  }
  if (cachedItems.length === 0) {
    return { freshness: 'digest-only', previewItems: [] }
  }
  if (cachedSnapshot?.digest?.revision === digest.revision) {
    return { freshness: 'digest-match', previewItems: cachedItems }
  }
  return { freshness: 'digest-stale', previewItems: cachedItems }
}

function resolveOnlineDigestOverview(
  deviceId: string,
  digest: AttentionDigest,
  cachedItems: readonly AttentionItem[],
  cachedSnapshot?: HostAttentionSnapshot,
): HostAttentionOverview {
  const pendingApprovals = Math.max(0, digest.pendingApprovals)
  const pendingQuestions = Math.max(0, digest.pendingQuestions)
  const runningSessions = Math.max(0, digest.runningSessions)
  const completedUnread = Math.max(0, digest.completedUnread)
  const totalUrgent = pendingApprovals + pendingQuestions
  const totalActive = totalAttentionDigestCount(digest)
  const { freshness, previewItems } = resolveDigestFreshness(
    totalActive,
    digest,
    cachedItems,
    cachedSnapshot,
  )

  return {
    deviceId,
    isConnectedHost: false,
    pendingApprovals,
    pendingQuestions,
    runningSessions,
    completedUnread,
    failedUnread: 0,
    totalUrgent,
    totalActive,
    hasFailedSignal: digest.urgentKind === 'turn_failed',
    freshness,
    syncedAt: cachedSnapshot?.syncedAt,
    items: previewItems,
  }
}

function resolveCachedHostOverview(
  deviceId: string,
  online: boolean,
  cachedItems: readonly AttentionItem[],
  cachedSnapshot?: HostAttentionSnapshot,
): HostAttentionOverview {
  const cachedCounts = selectAttentionCounts(cachedItems)
  return {
    deviceId,
    isConnectedHost: false,
    ...cachedCounts,
    hasFailedSignal: cachedCounts.failedUnread > 0,
    freshness: online ? 'digest-stale' : 'offline-cache',
    syncedAt: cachedSnapshot?.syncedAt,
    items: cachedItems,
  }
}

function emptyHostOverview(
  deviceId: string,
  cachedSnapshot?: HostAttentionSnapshot,
): HostAttentionOverview {
  return {
    deviceId,
    isConnectedHost: false,
    pendingApprovals: 0,
    pendingQuestions: 0,
    runningSessions: 0,
    completedUnread: 0,
    failedUnread: 0,
    totalUrgent: 0,
    totalActive: 0,
    hasFailedSignal: false,
    freshness: 'none',
    syncedAt: cachedSnapshot?.syncedAt,
    items: [],
  }
}

/**
 * Resolves display counts, freshness, and previewable E2EE items (live or
 * cached) for a given Host inside the multi-host Attention Inbox.
 */
export function resolveHostAttentionOverview(params: {
  device: Pick<RemoteDevice, 'deviceId' | 'online' | 'trusted' | 'attentionDigest'>
  connectedHostId?: string
  activeItems: readonly AttentionItem[]
  cachedSnapshot?: HostAttentionSnapshot
}): HostAttentionOverview {
  const { device, connectedHostId, activeItems, cachedSnapshot } = params
  if (connectedHostId === device.deviceId) {
    return resolveConnectedHostOverview(device.deviceId, activeItems, cachedSnapshot)
  }

  const cachedItems = cachedSnapshot?.items ?? []
  const digest = device.online ? device.attentionDigest : undefined
  if (device.online && digest !== undefined) {
    return resolveOnlineDigestOverview(device.deviceId, digest, cachedItems, cachedSnapshot)
  }
  if (cachedItems.length > 0) {
    return resolveCachedHostOverview(device.deviceId, device.online, cachedItems, cachedSnapshot)
  }
  return emptyHostOverview(device.deviceId, cachedSnapshot)
}

/**
 * Aggregates connected-host live counts with other online trusted hosts'
 * blind `attentionDigest` counts (avoiding double-counting the connected host).
 */
export function selectCrossHostAttentionCounts(params: {
  devices: readonly Pick<RemoteDevice, 'deviceId' | 'online' | 'trusted' | 'attentionDigest'>[]
  connectedHostId?: string
  activeItems: readonly AttentionItem[]
  viewingAgentSessionId?: string
}): CrossHostAttentionCounts {
  // The chat header can render before the foreground read acknowledgement.
  const { activeItems, viewingAgentSessionId } = params
  const base = selectAttentionCounts(viewingAgentSessionId
    ? activeItems.filter(item => !(item.mode === 'agent'
      && item.sessionId === viewingAgentSessionId && item.status === 'completed_unread'))
    : activeItems)
  let otherApprovals = 0
  let otherQuestions = 0
  let otherRunning = 0
  let otherCompleted = 0

  for (const device of params.devices) {
    if (device.deviceId === params.connectedHostId || !device.trusted || !device.online) continue
    const digest = device.attentionDigest
    if (digest === undefined) continue
    otherApprovals += Math.max(0, digest.pendingApprovals)
    otherQuestions += Math.max(0, digest.pendingQuestions)
    otherRunning += Math.max(0, digest.runningSessions)
    otherCompleted += Math.max(0, digest.completedUnread)
  }

  const otherHostsUrgent = otherApprovals + otherQuestions
  const otherHostsActive = otherHostsUrgent + otherRunning + otherCompleted
  return {
    pendingApprovals: base.pendingApprovals + otherApprovals,
    pendingQuestions: base.pendingQuestions + otherQuestions,
    runningSessions: base.runningSessions + otherRunning,
    completedUnread: base.completedUnread + otherCompleted,
    failedUnread: base.failedUnread,
    totalUrgent: base.totalUrgent + otherHostsUrgent,
    totalActive: base.totalActive + otherHostsActive,
    otherHostsUrgent,
    otherHostsActive,
  }
}

/** Derives a zero-plaintext `AttentionDigest` from an item list (used for legacy fallback & local ack updates). */
export function deriveAttentionDigest(
  items: readonly AttentionItem[],
  revision: number,
  now = Date.now(),
): AttentionDigest {
  const counts = selectAttentionCounts(items)
  let urgentKind: AttentionUrgentKind | null = null
  let urgency: AttentionUrgency = 'silent'

  if (counts.pendingApprovals > 0) {
    urgentKind = 'approval_needed'
    urgency = 'critical'
  } else if (counts.pendingQuestions > 0) {
    urgentKind = 'question_needed'
    urgency = 'critical'
  } else if (counts.failedUnread > 0) {
    urgentKind = 'turn_failed'
    urgency = 'normal'
  } else if (counts.completedUnread > 0) {
    urgentKind = 'turn_completed'
    urgency = 'normal'
  } else if (counts.runningSessions === 0) {
    urgentKind = 'clear'
    urgency = 'silent'
  }

  return {
    revision: Math.max(0, Math.floor(revision)),
    pendingApprovals: capCount(counts.pendingApprovals),
    pendingQuestions: capCount(counts.pendingQuestions),
    runningSessions: capCount(counts.runningSessions),
    completedUnread: capCount(counts.completedUnread + counts.failedUnread),
    urgentKind,
    urgency,
    updatedAt: Math.max(0, Math.floor(now)),
  }
}
