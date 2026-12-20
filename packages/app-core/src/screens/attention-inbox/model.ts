import type { AttentionItem } from '@ds-harness-remote/protocol'
import { resolveAttentionBackendIdentity } from '../../lib/attention-backend'
import {
  resolveHostAttentionOverview,
  type CrossHostAttentionCounts,
  type HostAttentionOverview,
  type HostAttentionSnapshot,
} from '../../state/attention-store'
import type { RemoteDevice } from '../../types'

export interface AttentionHostEntry {
  device: RemoteDevice
  overview: HostAttentionOverview
}

export interface BuildSortedHostEntriesParams {
  devices: readonly RemoteDevice[]
  selectedDevice?: RemoteDevice
  connectedHostId?: string
  activeItems: readonly AttentionItem[]
  cachedByHost: Readonly<Record<string, HostAttentionSnapshot>>
}

export function buildSortedHostEntries({
  devices,
  selectedDevice,
  connectedHostId,
  activeItems,
  cachedByHost,
}: BuildSortedHostEntriesParams): AttentionHostEntry[] {
  const candidateDevices = devices.length > 0
    ? devices
    : selectedDevice !== undefined
      ? [selectedDevice]
      : []
  const seen = new Set<string>()
  const entries: AttentionHostEntry[] = []
  for (const device of candidateDevices) {
    if (seen.has(device.deviceId)) continue
    seen.add(device.deviceId)
    const overview = resolveHostAttentionOverview({
      device,
      connectedHostId,
      activeItems,
      cachedSnapshot: cachedByHost[device.deviceId],
    })
    entries.push({ device, overview })
  }
  return entries.sort((left, right) => {
    if (left.overview.isConnectedHost !== right.overview.isConnectedHost) {
      return left.overview.isConnectedHost ? -1 : 1
    }
    if ((left.overview.totalUrgent > 0) !== (right.overview.totalUrgent > 0)) {
      return left.overview.totalUrgent > 0 ? -1 : 1
    }
    if (left.device.online !== right.device.online) {
      return left.device.online ? -1 : 1
    }
    if (left.overview.totalActive !== right.overview.totalActive) {
      return right.overview.totalActive - left.overview.totalActive
    }
    return left.device.name.localeCompare(right.device.name)
  })
}

export function formatBackendLabel(item: Pick<AttentionItem, 'backend' | 'acpAdapter'>): string {
  return resolveAttentionBackendIdentity(item).label
}

export function formatDetachedCountdown(expiresAt: number, now: number): string | undefined {
  const remainingSec = Math.max(0, Math.ceil((expiresAt - now) / 1000))
  if (remainingSec <= 0) return '0s'
  if (remainingSec < 60) return `${remainingSec}s`
  const mins = Math.ceil(remainingSec / 60)
  if (mins >= 60) {
    const hrs = Math.floor(mins / 60)
    const remMins = mins % 60
    return remMins > 0 ? `${hrs}h ${remMins}m` : `${hrs}h`
  }
  return `${mins}m`
}

export function computeNextCountdownDelayMs(expiresAt: number, now: number): number | undefined {
  const remainingMs = expiresAt - now
  if (remainingMs <= 0) return undefined
  return remainingMs <= 60_000
    ? Math.max(250, (remainingMs % 1000) || 1000)
    : Math.max(1000, ((remainingMs - 60_000) % 60_000) || 60_000)
}

export type DigestBreakdownKind = 'approval' | 'question' | 'running' | 'completed' | 'failed'

export interface DigestBreakdownDescriptor {
  key: 'approval' | 'question' | 'running' | 'completed'
  kind: DigestBreakdownKind
  count: number
}

export function buildDigestBreakdownDescriptors(
  overview: HostAttentionOverview | undefined,
  isConnectedHostView: boolean,
): DigestBreakdownDescriptor[] {
  if (!overview || isConnectedHostView) return []
  const descriptors: DigestBreakdownDescriptor[] = []
  if (overview.pendingApprovals > 0) {
    descriptors.push({ key: 'approval', kind: 'approval', count: overview.pendingApprovals })
  }
  if (overview.pendingQuestions > 0) {
    descriptors.push({ key: 'question', kind: 'question', count: overview.pendingQuestions })
  }
  if (overview.runningSessions > 0) {
    descriptors.push({ key: 'running', kind: 'running', count: overview.runningSessions })
  }
  if (overview.completedUnread > 0) {
    descriptors.push({
      key: 'completed',
      kind: overview.hasFailedSignal ? 'failed' : 'completed',
      count: overview.completedUnread,
    })
  }
  return descriptors
}

export type RemoteHintKind =
  | 'none'
  | 'untrusted'
  | 'offline'
  | 'snapshot-cleared'
  | 'snapshot-recent'
  | 'snapshot-stale'
  | 'blind'

export function resolveRemoteHintKind(
  overview: HostAttentionOverview | undefined,
  host: Pick<RemoteDevice, 'trusted' | 'online'> | undefined,
  isConnectedHostView: boolean,
): RemoteHintKind {
  if (!overview || !host || isConnectedHostView) return 'none'
  if (!host.trusted) return 'untrusted'
  if (!host.online) return 'offline'
  if (overview.freshness === 'digest-cleared') return 'snapshot-cleared'
  if (overview.freshness === 'digest-match' && overview.items.length > 0) {
    return 'snapshot-recent'
  }
  if (overview.freshness === 'digest-stale' && overview.items.length > 0) {
    return 'snapshot-stale'
  }
  return 'blind'
}

export type PillPrioritySeverity = 'approval' | 'question' | 'failed' | 'active' | 'idle'

export interface PillPriorityState {
  severity: PillPrioritySeverity
  displayCount: number
  hasAny: boolean
}

export function resolvePillPriority(
  counts: Pick<
    CrossHostAttentionCounts,
    'pendingApprovals' | 'pendingQuestions' | 'failedUnread' | 'totalUrgent' | 'totalActive'
  >,
): PillPriorityState {
  const hasApproval = counts.pendingApprovals > 0
  const hasQuestion = counts.pendingQuestions > 0
  const hasUrgent = counts.totalUrgent > 0
  const hasFailed = !hasUrgent && counts.failedUnread > 0
  const hasAny = counts.totalActive > 0
  const displayCount = hasUrgent
    ? counts.totalUrgent
    : hasFailed
      ? counts.failedUnread
      : counts.totalActive
  const severity: PillPrioritySeverity = hasApproval
    ? 'approval'
    : hasQuestion
      ? 'question'
      : hasFailed
        ? 'failed'
        : hasAny
          ? 'active'
          : 'idle'

  return { severity, displayCount, hasAny }
}
