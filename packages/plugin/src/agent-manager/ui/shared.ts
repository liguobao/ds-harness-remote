import type { Translate } from '../../client-locale.js'
import type { DirectoryListing, SessionSummary } from '../model.js'
import type { State } from '../watch.js'

export const SIDEBAR_COLLAPSED_KEY = 'dsh-remote:agents:tree-collapsed'
export const SIDEBAR_WIDTH_KEY = 'dsh-remote:agents:tree-width'
export const DRAWER_WIDTH_KEY = 'dsh-remote:agents:drawer-width'
export const SEND_KEY_MODE_KEY = 'dsh-remote:agents:send-key'
export const SIDEBAR_WIDTH_DEFAULT = 264
export const SIDEBAR_WIDTH_MIN = 220
export const SIDEBAR_WIDTH_MAX = 380
export const DRAWER_WIDTH_DEFAULT = 440
export const DRAWER_WIDTH_MIN = 300
export const DRAWER_WIDTH_MAX = 720

export const SIDEBAR_THREADS_INITIAL = 6
export const SIDEBAR_THREADS_STEP = 10
export const WORKSPACE_HOME_SESSIONS_INITIAL = 10
export const WORKSPACE_HOME_SESSIONS_STEP = 12
export const WORKSPACE_GROUP_INITIAL = 10
export const WORKSPACE_GROUP_STEP = 10

export type SendKeyMode = 'enter' | 'mod-enter'

export type ConfirmDialog = {
  kind: 'interrupt' | 'native' | 'reset' | 'permission' | 'deleteWorkspace' | 'archiveSession' | 'compact'
  title: string
  meta: string
  body?: string
  preview?: string
  confirmLabel: string
  tone: 'primary' | 'warning' | 'danger'
  tabKey?: string
  onConfirm: () => void
}

export type AddWorkspaceState = {
  hostId: string
  hostLabel: string
  backends: string[]
  backend: string
  path: string
  title: string
  listing?: DirectoryListing
  loading: boolean
  saving: boolean
  error?: string
}

export type RenameModalState = {
  hostId: string
  backend: string
  workspaceId: string
  sessionId: string
  title: string
  busy: boolean
  error?: string
}

export type CommandPaletteItem = {
  id: string
  group: 'attention' | 'favorites' | 'sessions' | 'workspaces' | 'commands'
  title: string
  subtitle?: string
  keywords?: string
  badge?: string
  state?: State
  shortcut?: string
  onSelect: () => void
}

export function isDangerousPermission(value: string): boolean {
  const lower = value.toLowerCase()
  return lower === 'danger-full-access'
    || lower.includes('danger')
    || lower.includes('full-access')
    || lower.includes('yolo')
    || lower.includes('bypass')
}

export function shortId(id: string): string {
  return id.length > 16 ? `${id.slice(0, 8)}…${id.slice(-4)}` : id
}

export function formatUpdatedAt(ts?: number): string {
  if (!ts || !Number.isFinite(ts)) return ''
  const delta = Date.now() - ts
  if (delta >= 0 && delta < 60_000) return '<1m'
  if (delta >= 0 && delta < 3_600_000) return `${Math.floor(delta / 60_000)}m`
  if (delta >= 0 && delta < 86_400_000) return `${Math.floor(delta / 3_600_000)}h`
  return new Date(ts).toLocaleDateString()
}

export function formatElapsed(seconds: number): string {
  const safe = Math.max(0, Math.floor(seconds))
  const m = Math.floor(safe / 60)
  const s = safe % 60
  return m > 0 ? `${m}:${String(s).padStart(2, '0')}` : `${s}s`
}

export function firstLine(text: string, limit = 72): string {
  const line = text.split('\n').map(s => s.trim()).find(Boolean) ?? ''
  return line.length > limit ? `${line.slice(0, limit)}…` : line
}

export function clampSidebarWidth(value: number): number {
  return Math.max(SIDEBAR_WIDTH_MIN, Math.min(SIDEBAR_WIDTH_MAX, Math.round(value)))
}

export function readBoolStorage(key: string): boolean {
  try {
    return window.localStorage?.getItem(key) === '1'
  } catch {
    return false
  }
}

export function writeBoolStorage(key: string, value: boolean): void {
  try {
    window.localStorage?.setItem(key, value ? '1' : '0')
  } catch {
    /* Optional */
  }
}

export function readSidebarWidth(): number {
  try {
    const raw = Number(window.localStorage?.getItem(SIDEBAR_WIDTH_KEY))
    return Number.isFinite(raw) && raw > 0 ? clampSidebarWidth(raw) : SIDEBAR_WIDTH_DEFAULT
  } catch {
    return SIDEBAR_WIDTH_DEFAULT
  }
}

export function writeSidebarWidth(width: number): void {
  try {
    window.localStorage?.setItem(SIDEBAR_WIDTH_KEY, String(clampSidebarWidth(width)))
  } catch {
    /* Optional */
  }
}

export function clampDrawerWidth(value: number): number {
  return Math.max(DRAWER_WIDTH_MIN, Math.min(DRAWER_WIDTH_MAX, Math.round(value)))
}

export function readDrawerWidth(): number {
  try {
    const raw = Number(window.localStorage?.getItem(DRAWER_WIDTH_KEY))
    return Number.isFinite(raw) && raw > 0 ? clampDrawerWidth(raw) : DRAWER_WIDTH_DEFAULT
  } catch {
    return DRAWER_WIDTH_DEFAULT
  }
}

export function writeDrawerWidth(width: number): void {
  try {
    window.localStorage?.setItem(DRAWER_WIDTH_KEY, String(clampDrawerWidth(width)))
  } catch {
    /* Optional */
  }
}

export function readSendKeyMode(): SendKeyMode {
  try {
    const raw = window.localStorage?.getItem(SEND_KEY_MODE_KEY)
    return raw === 'mod-enter' ? 'mod-enter' : 'enter'
  } catch {
    return 'enter'
  }
}

export function writeSendKeyMode(mode: SendKeyMode): void {
  try {
    window.localStorage?.setItem(SEND_KEY_MODE_KEY, mode)
  } catch {
    /* Optional */
  }
}

export function sortThreadsForSidebar(sessions: readonly SessionSummary[]): SessionSummary[] {
  return [...sessions].sort((a, b) => {
    const pinDiff = Number(b.pinned === true) - Number(a.pinned === true)
    if (pinDiff !== 0) return pinDiff
    const runDiff = Number(b.running === true) - Number(a.running === true)
    if (runDiff !== 0) return runDiff
    return (b.updatedAt ?? 0) - (a.updatedAt ?? 0)
  })
}

export function filterCommandPaletteItems(
  items: readonly CommandPaletteItem[],
  query: string,
): CommandPaletteItem[] {
  const q = query.trim().toLowerCase()
  if (!q) return [...items]
  const terms = q.split(/\s+/).filter(Boolean)
  const scored: Array<{ item: CommandPaletteItem; score: number; index: number }> = []
  items.forEach((item, index) => {
    const title = item.title.toLowerCase()
    const hay = `${title} ${(item.subtitle ?? '').toLowerCase()} ${(item.keywords ?? '').toLowerCase()}`
    if (!terms.every(term => hay.includes(term))) return
    let score = 0
    if (title === q) score += 100
    else if (title.startsWith(q)) score += 60
    else if (title.includes(q)) score += 30
    if (item.group === 'attention') score += 12
    else if (item.group === 'favorites') score += 8
    scored.push({ item, score, index })
  })
  scored.sort((a, b) => b.score - a.score || a.index - b.index)
  return scored.map(entry => entry.item)
}

export function stateLabelOf(t: Translate, state: State): string {
  switch (state) {
    case 'unknown': return t('agentPending')
    case 'running': return t('agentRunning')
    case 'idle': return t('agentIdle')
    case 'failed': return t('agentFailed')
    case 'needs_user_input': return t('agentNeeds')
    case 'unavailable': return t('agentUnavailable')
  }
}

export function permissionLabelOf(t: Translate, value: string, fallback?: string): string {
  switch (value) {
    case 'read-only': return t('agentPermReadOnly')
    case 'workspace-write': return t('agentPermWorkspaceWrite')
    case 'danger-full-access': return t('agentPermFullAccess')
    default: return fallback || value
  }
}

export function controlErrorLabelOf(t: Translate, code: string): string {
  switch (code) {
    case 'PRESET_LOCKED': return t('agentPresetLocked')
    case 'PRESET_BROKEN': return t('agentPresetBroken')
    case 'PRESET_NOT_FOUND': return t('agentPresetNotFound')
    case 'AGENT_PRESETS_UNAVAILABLE': return t('agentPresetUnavailable')
    case 'PROMPT_IN_PROGRESS': return t('agentControlBusy')
    case 'PERMISSION_REJECTED': return t('agentPermissionRejected')
    case 'MODE_UNAVAILABLE': return t('agentModeUnavailable')
    default: return t('agentControlSwitchFailed')
  }
}
