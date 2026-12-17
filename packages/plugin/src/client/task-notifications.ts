import type { Translate } from '../client-locale.js'
import { pendingWorkspaceSelectionKey } from './navigation.js'
import type {
  RemoteStatus,
  SessionsClientServiceLike,
  UiWorkspaceClientServiceLike,
  WorkspacesClientServiceLike,
} from './types.js'
import type { StatusFeed } from '../status-stream.js'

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
}

export interface TaskNotificationSnapshot {
  hostId: string
  revision: number
  items: TaskNotificationItem[]
}

export interface TaskNotificationsPreference {
  read: () => boolean
  subscribe: (listener: () => void) => () => void
  publish: (enabled: boolean) => void
}

export interface TaskNotificationDecisionInput {
  previousHostId: string | undefined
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
  for (const item of snapshot.items) {
    if (!ALERT_STATUSES.has(item.status)) continue
    const key = attentionAlertKey(snapshot.hostId, item)
    currentKeys.add(key)
    if (!input.baselined || hostChanged) {
      seen.add(key)
      continue
    }
    if (seen.has(key)) continue
    seen.add(key)
    if (!input.enabled) continue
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
  control: <T>(endpoint: string, payload?: unknown) => Promise<T>
  sessions: SessionsClientServiceLike
  workspaces: WorkspacesClientServiceLike
  uiWorkspace?: UiWorkspaceClientServiceLike
}): Promise<void> {
  const { item, status, control, sessions, workspaces, uiWorkspace } = options
  const listed = sessions.list.getSnapshot().ids.includes(item.sessionId)
  if (status.mode === 'local' || listed || item.workspaceId === undefined) {
    openListedSession(item.sessionId, workspaces, sessions, uiWorkspace)
    return
  }
  const hostId = status.target?.deviceId
  if (hostId === undefined) return
  const selection = {
    targetDeviceId: hostId,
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
    if (workspace === undefined) return
    await control('workspace.open', { targetDeviceId: hostId, path: workspace.path })
  }
  window.sessionStorage.setItem(pendingWorkspaceSelectionKey, JSON.stringify(selection))
  window.location.reload()
}

function openListedSession(
  sessionId: string,
  workspaces: WorkspacesClientServiceLike,
  sessions: SessionsClientServiceLike,
  uiWorkspace: UiWorkspaceClientServiceLike | undefined,
): void {
  if (uiWorkspace !== undefined) {
    uiWorkspace.openSession(sessionId)
    return
  }
  if (typeof workspaces.openSession === 'function') {
    workspaces.openSession(sessionId)
    return
  }
  sessions.open?.(sessionId)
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
  t: Translate
}): () => void {
  const { statusFeed, control, sessions, workspaces, preference, t } = options
  let hostId: string | undefined
  let baselined = false
  let seen = new Set<string>()
  let disposed = false
  const notices = new Map<string, Notification>()
  let banner: HTMLElement | undefined

  const closeBanner = (): void => {
    banner?.remove()
    banner = undefined
  }

  const closeNotices = (): void => {
    for (const notice of notices.values()) notice.close()
    notices.clear()
    closeBanner()
  }

  const openItem = (item: TaskNotificationItem): void => {
    const status = statusFeed.getSnapshot()
    if (status === undefined) return
    window.focus()
    void (async () => {
      if (taskNotificationAckRequired(item)) {
        await control('attention.ackUnread', { itemIds: [item.id] }).catch(() => undefined)
      }
      await openTaskNotificationSession({
        item,
        status,
        control,
        sessions,
        workspaces,
        uiWorkspace: options.uiWorkspace?.(),
      })
    })().catch(() => undefined)
  }

  const showBanner = (item: TaskNotificationItem): void => {
    if (disposed) return
    closeBanner()
    banner = document.createElement('div')
    banner.className = 'dshRemoteTaskNotice'
    banner.setAttribute('role', 'status')
    const title = document.createElement('strong')
    title.textContent = item.sessionTitle
    const body = document.createElement('p')
    body.textContent = taskNotificationBody(item, t)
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
    const actions = document.createElement('div')
    actions.append(open, dismiss)
    banner.append(title, body, actions)
    document.body.append(banner)
  }

  const present = (item: TaskNotificationItem, key: string): void => {
    const title = item.sessionTitle
    const body = taskNotificationBody(item, t)
    const NotificationCtor = window.Notification
    if (typeof NotificationCtor !== 'function') {
      showBanner(item)
      return
    }
    const show = (): void => {
      if (disposed) return
      if (NotificationCtor.permission !== 'granted') {
        showBanner(item)
        return
      }
      try {
        const notice = new NotificationCtor(title, { body, tag: key })
        notices.set(key, notice)
        notice.onclick = () => {
          notice.close()
          notices.delete(key)
          openItem(item)
        }
      } catch {
        showBanner(item)
      }
    }
    if (NotificationCtor.permission === 'granted') {
      show()
      return
    }
    if (NotificationCtor.permission === 'denied') {
      showBanner(item)
      return
    }
    void NotificationCtor.requestPermission().then(permission => {
      if (disposed) return
      if (permission === 'granted') show()
      else showBanner(item)
    }).catch(() => {
      if (disposed) return
      showBanner(item)
    })
  }

  const observe = (status: RemoteStatus | undefined): void => {
    if (disposed) return
    if (typeof status?.taskNotificationsEnabled === 'boolean') preference.publish(status.taskNotificationsEnabled)
    const snapshot = readAttentionSnapshot(status)
    const decision = decideTaskNotifications({
      previousHostId: hostId,
      baselined,
      seen,
      snapshot,
      enabled: preference.read(),
      focused: document.visibilityState === 'visible' && document.hasFocus(),
      currentSessionId: currentDesktopSessionId(),
    })
    if (decision.clear) closeNotices()
    hostId = decision.hostId
    baselined = decision.baselined
    seen = decision.seen
    for (const item of decision.alerts) present(item, attentionAlertKey(snapshot!.hostId, item))
  }

  const unsubscribeStatus = statusFeed.subscribe(observe)
  const unsubscribePreference = preference.subscribe(() => observe(statusFeed.getSnapshot()))
  observe(statusFeed.getSnapshot())
  return () => {
    disposed = true
    unsubscribeStatus()
    unsubscribePreference()
    closeNotices()
  }
}
