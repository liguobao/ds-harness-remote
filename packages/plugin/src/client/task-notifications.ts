import type { Translate } from '../client-locale.js'
import { pendingWorkspaceSelectionKey } from './navigation.js'
import type {
  RemoteStatus,
  RemoteWorkspaceSelection,
  SessionsClientServiceLike,
  TaskNotificationsPreference,
  UiWorkspaceClientServiceLike,
  WorkspacesClientServiceLike,
} from './types.js'
import type { StatusFeed } from '../status-stream.js'
export type { TaskNotificationsPreference } from './types.js'

const ALERT_STATUSES = new Set(['waiting_approval', 'waiting_question', 'completed_unread', 'failed_unread'])
const ACK_UNREAD_STATUSES = new Set(['completed_unread', 'failed_unread'])
const BUILTIN_ACP = new Set(['cursor', 'antigravity', 'pi', 'opencode', 'claude', 'hermes', 'kimi', 'copilot'])

export interface TaskNotificationItem {
  id: string
  backend: string
  acpAdapter?: string
  mode: string
  workspaceId?: string
  sessionId: string
  sessionTitle: string
  status: string
  summary?: string
  updatedAt?: number
}

export interface TaskNotificationSnapshot {
  hostId: string
  revision: number
  items: TaskNotificationItem[]
}

export interface TaskNotificationDecisionInput {
  previousHostId: string | undefined
  previousSnapshot?: TaskNotificationSnapshot
  baselined: boolean
  seen: ReadonlySet<string>
  snapshot: TaskNotificationSnapshot | undefined
  enabled: boolean
  focused: boolean
  currentSessionId: string | undefined
}

export interface TaskNotificationDecision {
  hostId: string | undefined
  baselined: boolean
  seen: Set<string>
  alerts: TaskNotificationItem[]
  banner?: TaskNotificationItem
  clear: boolean
}

export function attentionAlertKey(hostId: string, item: Pick<TaskNotificationItem, 'id' | 'status'>): string {
  return `${hostId}:${item.id}:${item.status}`
}

/** Decide which newly arrived pending, completion, or failure rows should notify. */
export function decideTaskNotifications(input: TaskNotificationDecisionInput): TaskNotificationDecision {
  const snapshot = input.snapshot
  if (snapshot === undefined) {
    return { hostId: undefined, baselined: false, seen: new Set(), alerts: [], clear: input.previousHostId !== undefined }
  }
  const hostChanged = input.previousHostId !== undefined && input.previousHostId !== snapshot.hostId
  const seen = hostChanged || !input.baselined ? new Set<string>() : new Set(input.seen)
  const currentKeys = new Set<string>()
  const alerts: TaskNotificationItem[] = []
  let banner: TaskNotificationItem | undefined
  for (const item of snapshot.items) {
    if (!ALERT_STATUSES.has(item.status)) continue
    const key = attentionAlertKey(snapshot.hostId, item)
    currentKeys.add(key)
    if (!input.baselined || hostChanged) {
      seen.add(key)
      continue
    }
    if (seen.has(key)) {
      // The 1.5s status sampler can miss the entire running phase of a
      // second turn. A title refresh on the same unread row isn't a turn.
      const prior = input.previousSnapshot?.items.find(row => row.id === item.id)
      if (!ACK_UNREAD_STATUSES.has(item.status) || !prior || prior.status !== item.status
        || prior.sessionTitle !== item.sessionTitle || prior.summary !== item.summary
        || item.updatedAt === undefined || prior.updatedAt === undefined || item.updatedAt <= prior.updatedAt) continue
    }
    seen.add(key)
    if (!input.enabled) continue
    banner ??= item
    if (input.focused && input.currentSessionId === item.sessionId) continue
    alerts.push(item)
  }
  for (const key of [...seen]) {
    if (!currentKeys.has(key)) seen.delete(key)
  }
  return {
    hostId: snapshot.hostId,
    baselined: true,
    seen,
    alerts,
    banner,
    clear: hostChanged,
  }
}

export function readAttentionSnapshot(status: RemoteStatus | undefined): TaskNotificationSnapshot | undefined {
  const attention = status?.attention
  const local = status?.mode === 'local'
  const remoteConnected = status?.mode === 'remote' && status.connected === true
  if ((!local && !remoteConnected) || attention === undefined) return undefined
  if (typeof attention.hostId !== 'string' || attention.hostId.length === 0) return undefined
  if (!Number.isSafeInteger(attention.revision) || attention.revision < 0) return undefined
  if (!Array.isArray(attention.items) || attention.items.length > 64) return undefined
  const items: TaskNotificationItem[] = []
  for (const item of attention.items) {
    if (!isAttentionItem(item)) return undefined
    items.push(item)
  }
  return { hostId: attention.hostId, revision: attention.revision, items }
}

export function currentDesktopSessionId(): string | undefined {
  try {
    const raw = window.localStorage.getItem('dsh.sessions.current')
    if (raw === null) return undefined
    const parsed = JSON.parse(raw) as { sessionId?: unknown }
    return typeof parsed.sessionId === 'string' && parsed.sessionId.length > 0 ? parsed.sessionId : undefined
  } catch {
    return undefined
  }
}

export function taskNotificationAckRequired(item: Pick<TaskNotificationItem, 'status'>): boolean {
  return ACK_UNREAD_STATUSES.has(item.status)
}

export function taskNotificationBody(item: TaskNotificationItem, t: Translate): string {
  const platform = item.acpAdapter ?? item.backend
  const action = item.status === 'failed_unread' ? t('taskNotifyFailed')
    : item.status === 'waiting_approval' ? t('taskNotifyApproval')
    : item.status === 'waiting_question' ? t('taskNotifyQuestion')
    : t('taskNotifyCompleted')
  const base = `${platform} · ${action}`
  return item.summary === undefined || item.summary.length === 0 ? base : `${base} · ${item.summary}`
}

export async function openTaskNotificationSession(options: {
  item: TaskNotificationItem
  status: RemoteStatus
  currentStatus: () => RemoteStatus | undefined
  control: <T>(endpoint: string, payload?: unknown) => Promise<T>
  sessions: SessionsClientServiceLike
  workspaces: WorkspacesClientServiceLike
  uiWorkspace?: UiWorkspaceClientServiceLike
}): Promise<void> {
  const { item, status, control, sessions, workspaces, uiWorkspace } = options
  const listed = sessions.list.getSnapshot().ids.includes(item.sessionId)
  const hostId = status.mode === 'local' ? status.attention?.hostId : status.target?.deviceId
  if (hostId === undefined) throw new Error('Host unavailable')
  const notification = taskNotificationAckRequired(item) ? { id: item.id, updatedAt: item.updatedAt } : undefined
  if (status.mode === 'local' || listed || item.workspaceId === undefined) {
    await openListedSession(item.sessionId, workspaces, sessions, uiWorkspace)
    await acknowledgeOpenedNotification(notification, hostId, item.sessionId, options.currentStatus(), control)
    return
  }
  const selection = {
    targetDeviceId: hostId,
    notification,
    workspaceId: item.workspaceId,
    sessionId: item.sessionId,
    ...(item.backend === 'codex' || item.backend === 'acp' ? { backend: item.backend === 'acp' ? item.acpAdapter : 'codex' } : {}),
  }
  if (item.backend === 'codex') {
    await control('codex.workspace.open', { targetDeviceId: hostId, workspaceId: item.workspaceId })
  } else if (item.backend === 'acp' && item.acpAdapter !== undefined) {
    if (BUILTIN_ACP.has(item.acpAdapter)) {
      await control(`${item.acpAdapter}.workspace.open`, { targetDeviceId: hostId, workspaceId: item.workspaceId })
    } else {
      await control('acp.workspace.open', { targetDeviceId: hostId, backend: item.acpAdapter, workspaceId: item.workspaceId })
    }
  } else {
    const rows = await control<Array<{ workspaceId: string; path: string }>>('workspaces.list', { targetDeviceId: hostId })
    const workspace = rows.find(row => row.workspaceId === item.workspaceId)
    if (workspace === undefined) throw new Error('Workspace unavailable')
    await control('workspace.open', { targetDeviceId: hostId, path: workspace.path })
  }
  window.sessionStorage.setItem(pendingWorkspaceSelectionKey, JSON.stringify(selection))
  window.location.reload()
}

/** Match the original unread row again after navigation. A newer turn can reuse its id. */
export async function acknowledgeOpenedNotification(
  receipt: RemoteWorkspaceSelection['notification'],
  hostId: string,
  sessionId: string,
  status: RemoteStatus | undefined,
  control: (endpoint: string, payload: unknown) => Promise<unknown>,
): Promise<void> {
  if (!receipt || (status?.mode === 'remote' && status.target?.deviceId !== hostId)) return
  const snapshot = readAttentionSnapshot(status)
  if (snapshot?.hostId !== hostId) return
  const row = snapshot.items.find(item => item.id === receipt.id && item.sessionId === sessionId)
  if (!row || row.updatedAt !== receipt.updatedAt || !taskNotificationAckRequired(row)) return
  await control('attention.ackUnread', { itemIds: [row.id] }).catch(() => undefined)
}

export async function openListedSession(
  sessionId: string,
  workspaces: WorkspacesClientServiceLike,
  sessions: SessionsClientServiceLike,
  uiWorkspace: UiWorkspaceClientServiceLike | undefined,
): Promise<void> {
  if (uiWorkspace !== undefined) return uiWorkspace.openSession(sessionId)
  if (typeof workspaces.openSession === 'function') return workspaces.openSession(sessionId)
  if (typeof sessions.open === 'function') return sessions.open(sessionId)
  throw new Error('Session navigation unavailable')
}

/** Desktop shells can replace window.Notification with a shim whose close() is missing or fails. */
function closeNotice(notice: Notification | undefined): void {
  try {
    if (typeof notice?.close === 'function') notice.close()
  } catch {
    // Dismissal is best effort; local cleanup and navigation must continue.
  }
}

function isAttentionItem(value: unknown): value is TaskNotificationItem {
  if (typeof value !== 'object' || value === null) return false
  const item = value as Record<string, unknown>
  return typeof item.id === 'string' && item.id.length > 0 && item.id.length <= 256
    && typeof item.backend === 'string'
    && (item.acpAdapter === undefined || typeof item.acpAdapter === 'string')
    && typeof item.mode === 'string'
    && (item.workspaceId === undefined || typeof item.workspaceId === 'string')
    && typeof item.sessionId === 'string' && item.sessionId.length > 0 && item.sessionId.length <= 256
    && typeof item.sessionTitle === 'string' && item.sessionTitle.length <= 160
    && typeof item.status === 'string'
    && (item.summary === undefined || (typeof item.summary === 'string' && item.summary.length <= 120))
}

export function installTaskNotifications(options: {
  statusFeed: StatusFeed<RemoteStatus>
  control: <T>(endpoint: string, payload?: unknown) => Promise<T>
  sessions: SessionsClientServiceLike
  workspaces: WorkspacesClientServiceLike
  uiWorkspace?: () => UiWorkspaceClientServiceLike | undefined
  preference: TaskNotificationsPreference
  /** Keep in-app banners off for this release, independently of system notifications. */
  inAppBanners?: boolean
  t: Translate
}): () => void {
  const { statusFeed, control, sessions, workspaces, preference, t } = options
  let hostId: string | undefined
  let baselined = false
  let seen = new Set<string>()
  let disposed = false
  let previousSnapshot: TaskNotificationSnapshot | undefined
  let generation = 0
  let permission: Promise<NotificationPermission> | undefined
  let bannerTimer: ReturnType<typeof setTimeout> | undefined
  let bannerKey: string | undefined
  const notices = new Map<string, Notification>()
  let banner: HTMLElement | undefined

  const closeBanner = (): void => {
    clearTimeout(bannerTimer)
    bannerKey = undefined
    banner?.remove()
    banner = undefined
  }

  const closeNotices = (): void => {
    generation += 1
    for (const notice of notices.values()) closeNotice(notice)
    notices.clear()
    closeBanner()
  }

  const openItem = (item: TaskNotificationItem): void => {
    const status = statusFeed.getSnapshot()
    if (disposed || !preference.read() || status === undefined) return
    const openedAt = generation
    window.focus()
    void openTaskNotificationSession({
      item, status, control, sessions, workspaces,
      currentStatus: () => disposed || openedAt !== generation ? undefined : statusFeed.getSnapshot(),
      uiWorkspace: options.uiWorkspace?.(),
    }).catch(() => {
      if (!disposed && openedAt === generation && preference.read()) showBanner(item, true)
    })
  }

  const showBanner = (item: TaskNotificationItem, failed = false): void => {
    if (!options.inAppBanners) return
    closeBanner()
    if (hostId) bannerKey = attentionAlertKey(hostId, item)
    banner = document.createElement('div')
    banner.className = 'dshRemoteTaskNotice'
    banner.setAttribute('role', 'status')
    const heading = document.createElement('strong')
    heading.textContent = item.sessionTitle
    const detail = document.createElement('p')
    detail.textContent = failed ? t('taskNotifyOpenFailed') : taskNotificationBody(item, t)
    const actions = document.createElement('div')
    const open = document.createElement('button')
    open.type = 'button'
    open.textContent = t('taskNotifyOpen')
    open.addEventListener('click', () => {
      closeBanner()
      openItem(item)
    })
    const dismiss = document.createElement('button')
    dismiss.type = 'button'
    dismiss.textContent = t('taskNotifyDismiss')
    dismiss.addEventListener('click', closeBanner)
    actions.append(open, dismiss)
    banner.append(heading, detail, actions)
    document.body.append(banner)
    if (document.visibilityState === 'visible' && document.hasFocus()) {
      bannerTimer = setTimeout(closeBanner, 8_000)
    }
  }

  const notify = async (item: TaskNotificationItem, key: string): Promise<void> => {
    const at = generation
    try {
      const NotificationCtor = window.Notification
      if (typeof NotificationCtor !== 'function' || NotificationCtor.permission === 'denied') return
      if (NotificationCtor.permission !== 'granted') {
        permission ??= NotificationCtor.requestPermission().finally(() => { permission = undefined })
        if (await permission !== 'granted') return
      }
      if (disposed || at !== generation || !preference.read() || !seen.has(key)) return
      closeNotice(notices.get(key))
      const notice = new NotificationCtor(item.sessionTitle, { body: taskNotificationBody(item, t), tag: key })
      notices.set(key, notice)
      const forget = () => {
        if (notices.get(key) === notice) notices.delete(key)
      }
      notice.onclose = forget
      notice.onerror = forget
      notice.onclick = () => {
        if (at !== generation || notices.get(key) !== notice) return
        forget()
        closeNotice(notice)
        closeBanner()
        openItem(item)
      }
    } catch {
      // Permission requests and native delivery can both fail. Leave the item unread.
    }
  }

  const observe = (status: RemoteStatus | undefined): void => {
    if (disposed) return
    if (typeof status?.taskNotificationsEnabled === 'boolean') preference.publish(status.taskNotificationsEnabled)
    const snapshot = readAttentionSnapshot(status)
    const decision = decideTaskNotifications({
      previousHostId: hostId,
      previousSnapshot,
      baselined,
      seen,
      snapshot,
      enabled: preference.read(),
      focused: document.visibilityState === 'visible' && document.hasFocus(),
      currentSessionId: currentDesktopSessionId(),
    })
    if (decision.clear || !preference.read()) closeNotices()
    previousSnapshot = snapshot
    hostId = decision.hostId
    baselined = decision.baselined
    seen = decision.seen
    if (bannerKey && !seen.has(bannerKey)) closeBanner()
    for (const [key, notice] of notices) {
      if (!seen.has(key)) {
        closeNotice(notice)
        notices.delete(key)
      }
    }
    if (decision.banner) showBanner(decision.banner)
    for (const item of decision.alerts) {
      void notify(item, attentionAlertKey(snapshot!.hostId, item))
    }
  }

  const unsubscribeStatus = statusFeed.subscribe(observe)
  const unsubscribePreference = preference.subscribe(() => {
    if (!preference.read()) closeNotices()
  })
  observe(statusFeed.getSnapshot())
  return () => {
    disposed = true
    unsubscribeStatus()
    unsubscribePreference()
    closeNotices()
  }
}
