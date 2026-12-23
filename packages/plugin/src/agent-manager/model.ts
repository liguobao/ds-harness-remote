import type { SessionTarget } from '../remote-session-tools.js'
import {
  hasVisibleAssistantReply,
  type ImageAttachmentRef,
  type SessionContextPressure,
  type SessionUsageSnapshot,
  type SessionUsageSummary,
  type TodoItem,
} from './events.js'
export type { ImageAttachmentRef, SessionContextPressure, SessionUsageSnapshot, SessionUsageSummary, TodoItem }
export type ImagePreviewState = { url?: string; loading?: boolean; error?: boolean }
const ALLOWED_IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])
const MAX_TAB_IMAGE_URLS = 40
import {
  AGENT_HISTORY_OLDER_MESSAGES,
  applyLiveDelta,
  isCuaConsentQuestion,
  isFatalStreamError,
  MAX_STREAM_RECORDS,
  mergeStreamRecord,
  type AgentStreamFrame,
  type AgentStreamOpener,
  type ApprovalDecision,
  type InteractionSubmitResult,
  type LiveDelta,
  type ModelRetryState,
  type PendingInteraction,
  type QuestionAnswer,
  type QueueActionResult,
  type QueuedPromptItem,
} from './stream.js'
import { AgentWatch, keyOf, type State, type Target } from './watch.js'

export type {
  AgentStreamFrame,
  AgentStreamOpener,
  ApprovalDecision,
  InteractionSubmitResult,
  LiveDelta,
  ModelRetryState,
  PendingInteraction,
  PendingQuestionField,
  QuestionAnswer,
  QueueActionResult,
  QueuedPromptItem,
} from './stream.js'

export type Control = <T>(endpoint: string, payload: unknown, signal?: AbortSignal) => Promise<T>
export type Workspace = Omit<SessionTarget, 'sessionId'>
type Line = { type: string; seq: number; json: string; truncated: boolean }
type History = { records: Line[]; nextCursor: { throughSeq: number; beforeSeq: number } | null; status: State }
type Receipt = { operationId: string; status: 'unknown' | 'pending' | 'accepted' | 'rejected' | 'not_found'; sessionId?: string; reason?: string }
export type ModelSelection = { provider: string; model: string; reasoningEffort?: string }
export type ModelEffortOption = { id: string; name: string; description?: string }
export type ModelOption = {
  id: string
  name: string
  description?: string
  reasoning?: { efforts: ModelEffortOption[]; defaultEffort?: string }
}
export type ModelProviderGroup = { id: string; name: string; models: ModelOption[] }
export type SessionModels = { current: ModelSelection; routable: boolean; groups: ModelProviderGroup[] }
export type PermissionOption = { value: string; name: string; description?: string }
export type SessionPermissionControls = { current?: string; options: PermissionOption[] }
export type SessionModeOption = { id: string; name: string; description?: string }
export type SessionModeControls = { current?: string; options: SessionModeOption[] }
export type SessionPresetOption = { id: string; name: string; description?: string; isDefault?: boolean; broken?: string }
export type SessionPresetControls = { current?: string | null; options: SessionPresetOption[] }
export type SlashCommand = { name: string; description?: string; hint?: string }
export type FileReferenceItem = { path: string; kind: 'file' | 'directory' }
export type UploadLimits = {
  maxFileBytes: number
  maxMessageBytes: number
  maxFiles: number
  fileMaxBytes?: number
  fileSupported?: boolean
  transportMode?: string
  memberRelayUpload?: boolean
  supported: boolean
}
export type CompactionState = {
  operationId: string
  remoteOperationId?: string
  status: 'submitting' | 'accepted' | 'running' | 'succeeded' | 'failed' | 'cancelled' | 'unconfirmed' | 'rejected'
  message?: string
  checking?: boolean
}
export type PendingUpload = {
  id: string
  operationId: string
  kind?: 'image' | 'file'
  name: string
  mediaType: string
  bytes: number
  previewUrl?: string
  status: 'uploading' | 'ready' | 'rejected' | 'unknown'
  receiptId?: string
  remotePath?: string
  reason?: string
}

/** Prepend uploaded workspace file paths to a prompt so the Agent reads them via host tools. */
export function formatWorkspaceFileRefs(files: readonly { path: string }[], message: string): string {
  const paths = files.map(f => f.path.trim()).filter(Boolean)
  if (!paths.length) return message
  const header = `Attached workspace files:\n${paths.map(p => `- ${p}`).join('\n')}`
  const body = message.trim()
  return body ? `${header}\n\n${body}` : header
}

function isWorkspaceFileUpload(u: PendingUpload): boolean {
  return u.kind === 'file'
}

function isReadyUpload(u: PendingUpload): boolean {
  return u.status === 'ready' && (isWorkspaceFileUpload(u) ? !!u.remotePath : !!u.receiptId)
}
export type LocalQueuedItem = {
  id: string
  operationId: string
  text: string
  uploads?: PendingUpload[]
  sending?: boolean
  error?: string
  unconfirmed?: boolean
}
export type SessionControls = {
  permissions?: SessionPermissionControls
  modes?: SessionModeControls
  presets?: SessionPresetControls
  usage?: SessionUsageSnapshot
  uploadLimits?: UploadLimits
}
export type ControlErrorCode =
  | 'PRESET_LOCKED'
  | 'PRESET_BROKEN'
  | 'PRESET_NOT_FOUND'
  | 'AGENT_PRESETS_UNAVAILABLE'
  | 'PROMPT_IN_PROGRESS'
  | 'PERMISSION_REJECTED'
  | 'MODE_UNAVAILABLE'
  | 'CONTROL_SELECT_FAILED'
export type ControlSelectResult =
  | { status: 'accepted'; value: string }
  | { status: 'rejected'; reason: ControlErrorCode }

export type Tab = {
  target: Target; title: string; draft: string; busy: boolean; error?: boolean
  action?: 'create' | 'send' | 'interrupt' | 'queue_edit'
  pendingQueueText?: string
  history?: History; reading?: AbortController; receipt?: Receipt; request: number
  liveDelta?: LiveDelta; modelRetry?: ModelRetryState; streamEpoch?: number
  models?: SessionModels; modelsLoading?: boolean; modelsError?: boolean
  selectingModel?: boolean; modelError?: string
  controls?: SessionControls; controlsLoading?: boolean; controlsError?: boolean
  controlsRequest?: number; selectingControl?: boolean; controlError?: string
  interactions?: PendingInteraction[]; interactionsLoading?: boolean; interactionsRequest?: number
  interactionStates?: Record<string, { phase: 'submitting' | 'unknown' | 'rejected'; reason?: string }>
  interactionNotice?: 'expired'
  usage?: SessionUsageSnapshot
  todos?: TodoItem[]
  imageUrls?: Map<string, ImagePreviewState>
  commands?: SlashCommand[]; commandsLoading?: boolean; commandsError?: boolean; supportsAsyncCompaction?: boolean
  compaction?: CompactionState
  uploads?: PendingUpload[]
  serverQueue?: QueuedPromptItem[]
  localQueue?: LocalQueuedItem[]
  queuePaused?: boolean
  queueBusy?: Record<string, 'steer' | 'remove' | 'edit'>
  queueError?: string
}
type Favorite = { target: Workspace; alias: string }
type Host = { hostId: string; name: string; online: boolean }
type Catalog = { workspaces: (Workspace & { title: string })[]; unavailable: { backend: string }[] }
export type SessionSummary = {
  sessionId: string
  title: string
  running?: boolean
  blank?: boolean
  updatedAt?: number
  agentPreset?: string | null
  pinned?: boolean
  archived?: boolean
}
export type DirectoryEntry = { name: string; path: string; hidden?: boolean }
export type DirectoryListing = {
  path: string
  home?: string
  crumbs: Array<{ name: string; path: string }>
  entries: DirectoryEntry[]
  truncated: boolean
}
export type SessionSearchResult = { sessionId: string; title?: string; snippet: string }
export type SessionSearchState = {
  query: string
  items: SessionSearchResult[]
  hasMore: boolean
  loading: boolean
  error?: boolean
}
export type SessionCapabilities = {
  createWorkspace: boolean
  deleteWorkspace: boolean
  rename: boolean
  pin: boolean
  archive: boolean
  unarchive: boolean
  fork: boolean
  search: boolean
}
export function sessionCapabilities(backend: string): SessionCapabilities {
  if (backend === 'harness') {
    return { createWorkspace: true, deleteWorkspace: true, rename: true, pin: true, archive: true, unarchive: true, fork: true, search: true }
  }
  if (backend === 'codex') {
    return { createWorkspace: true, deleteWorkspace: true, rename: true, pin: false, archive: true, unarchive: false, fork: true, search: true }
  }
  return {
    createWorkspace: true,
    deleteWorkspace: true,
    rename: true,
    pin: true,
    archive: backend === 'opencode',
    unarchive: false,
    fork: true,
    search: true,
  }
}
type List = { sessions: SessionSummary[]; nextOffset: number | null }
export const uncertain = (r?: Receipt) => r?.status === 'pending' || r?.status === 'unknown' || r?.status === 'not_found'

function utf8ByteLength(text: string): number {
  let bytes = 0
  for (let i = 0; i < text.length; i++) {
    const code = text.codePointAt(i)!
    if (code <= 0x7f) bytes += 1
    else if (code <= 0x7ff) bytes += 2
    else if (code <= 0xffff) bytes += 3
    else { bytes += 4; i += 1 }
  }
  return bytes
}

export function isValidWorkspaceUploadName(name: string): boolean {
  return name.length >= 1
    && name.length <= 256
    && utf8ByteLength(name) <= 220
    && name !== '.'
    && name !== '..'
    && name.toLowerCase() !== '.git'
    && !name.startsWith('.dsh-upload-')
    && !/[/\\\u0000-\x1f\x7f<>:"|?*]/u.test(name)
    && !/[. ]$/u.test(name)
    && !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(name)
}

function targetOf(t: Target): Target {
  const { hostId, backend, workspaceId, sessionId } = t
  if (![hostId, backend, workspaceId].every(v => typeof v === 'string' && v.length)) throw new Error('Invalid target')
  return { hostId, backend, workspaceId, ...(sessionId ? { sessionId } : {}) }
}

/** One instance per authorization generation. No message bodies or history leave memory. */
export type GitScope = 'all' | 'staged' | 'unstaged'
export type GitFileStatus = 'modified' | 'added' | 'deleted' | 'renamed' | 'copied' | 'untracked' | 'unmerged'
export type GitFileEntry = {
  path: string
  oldPath?: string
  status: GitFileStatus
  staged: boolean
  unstaged: boolean
  additions: number | null
  deletions: number | null
  isBinary: boolean
}
export type GitStatus = {
  isGitRepo: boolean
  branch?: string
  headShortSha?: string
  hasHead: boolean
  scope: GitScope
  turnId?: string
  files: GitFileEntry[]
  totalFiles: number
  truncated: boolean
  totalAdditions: number
  totalDeletions: number
}
export type GitDiff = {
  isGitRepo: boolean
  path?: string
  scope: GitScope
  turnId?: string
  diff: string
  bytes: number
  lines: number
  additions: number
  deletions: number
  isBinary: boolean
  truncated: boolean
  truncatedReason?: 'max-bytes' | 'max-lines'
}
export type GitTurnSummary = {
  turnId: string
  nativeTurnId?: string
  turnIndex: number
  startedAt: number
  endedAt: number
  outcome: 'completed' | 'stopped' | 'failed'
  files: GitFileEntry[]
  totalFiles: number
  truncated: boolean
  totalAdditions: number
  totalDeletions: number
}
export type GitTurns = {
  isGitRepo: boolean
  branch?: string
  headShortSha?: string
  turns: GitTurnSummary[]
}
export type WorkspaceFileEntry = {
  name: string
  type: 'file' | 'directory' | 'other'
  size?: number
}
export type WorkspaceFileListing = {
  path: string
  entries: WorkspaceFileEntry[]
  truncated: boolean
}
export type WorkspaceFileRead = {
  path: string
  text: string
  offset: number
  lines: number
  eof: boolean
  version: string
}
export type WorkspaceFileDownload = {
  name: string
  bytes: number
  data: string
}
export type ArchivedListState = {
  sessions: SessionSummary[]
  nextOffset: number | null
  loading?: boolean
  error?: boolean
}

export class AgentManager {
  readonly watch: AgentWatch
  readonly tabs = new Map<string, Tab>()
  readonly favorites = new Map<string, Favorite>()
  readonly unread = new Set<string>()
  readonly archivedLists = new Map<string, ArchivedListState>()
  private visible = false
  private readonly dispatched = new Set<string>()
  private readonly replies = new Map<string, number>()
  private readonly storageKey: string
  private disposed = false
  private readonly lifetime = new AbortController()
  private readonly peeks = new Map<string, AbortController>()
  private readonly compactionTimers = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly compactionPolls = new Map<string, number>()
  private readonly holdingTimeouts = new Set<string>()
  private readonly queueRetryTimers = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly queueBusyRetries = new Map<string, number>()
  private streamId = 0
  private streamKey?: string
  private streamAbort?: AbortController
  private streamRetryTimer?: ReturnType<typeof setTimeout>
  private streamBackoffMs = 0
  private version = 0
  private readonly listeners = new Set<() => void>()
  readonly snapshot = () => this.version
  readonly subscribe = (fn: () => void) => {
    this.listeners.add(fn)
    return () => { this.listeners.delete(fn) }
  }
  readonly emit = () => {
    this.version++
    for (const listener of this.listeners) listener()
  }
  selected?: string
  hosts?: Host[]
  catalogs = new Map<string, Catalog>()
  lists = new Map<string, List>()
  loading = new Set<string>()
  errors = new Set<string>()
  mutating = new Set<string>()
  searchResults = new Map<string, SessionSearchState>()
  private readonly searchSeq = new Map<string, number>()

  constructor(private readonly scope: string, private readonly control: Control,
    private readonly notify: (target: SessionTarget) => void, private readonly storage?: Storage,
    private readonly openStream?: AgentStreamOpener) {
    this.storageKey = 'dsh-remote:agents:' + scope.split('.')[0]
    this.watch = new AgentWatch((targets, timeoutMs, signal) => this.call('wait', { targets, timeoutMs }, signal), (job, previous) => {
      const { target, offline, status } = job
      if (!offline) {
        const sent = this.dispatched.delete(keyOf(target))
        if (status === 'needs_user_input' && previous !== status && (previous !== 'unknown' || sent)) this.notify(target)
        if (status !== 'running' || previous === 'unknown' || this.viewing(keyOf(target))) void this.peek(target)
        const tab = this.tabs.get(keyOf(target))
        if (tab) {
          if (status !== 'running') tab.modelRetry = undefined
          if (status === 'failed' && tab.localQueue?.length) tab.queuePaused = true
          else if (status === 'idle') void this.maybeDrainQueue(tab)
        }
      }
      this.emit()
    })
    try {
      const saved = JSON.parse(storage?.getItem(this.storageKey) ?? '{}') as { favorites?: unknown[]; watching?: unknown[] }
      for (const row of Array.isArray(saved.favorites) ? saved.favorites : []) {
        try {
          const item = row as { target?: Target; alias?: unknown }
          if (!item?.target || typeof item.alias !== 'string') continue
          const target = targetOf(item.target)
          if (!target.sessionId) this.favorites.set(keyOf(target), { target, alias: item.alias })
        } catch { /* Skip corrupted favorite entries individually. */ }
      }
      for (const row of Array.isArray(saved.watching) ? saved.watching : []) {
        try {
          const item = row as Target
          if (item && typeof item.sessionId === 'string' && item.sessionId) {
            this.watch.follow({ ...targetOf(item), sessionId: item.sessionId })
          }
        } catch { /* Skip corrupted watch entries individually. */ }
      }
    } catch { /* Storage may be disabled or contain invalid JSON. */ }
  }

  close(): void {
    this.disposed = true
    for (const timer of this.queueRetryTimers.values()) clearTimeout(timer)
    this.queueRetryTimers.clear()
    this.queueBusyRetries.clear()
    this.stopStream()
    this.lifetime.abort()
    this.peeks.clear()
    for (const timer of this.compactionTimers.values()) clearTimeout(timer)
    this.compactionTimers.clear()
    this.compactionPolls.clear()
    this.holdingTimeouts.clear()
    this.watch.close()
    for (const tab of this.tabs.values()) {
      tab.liveDelta = undefined
      tab.modelRetry = undefined
      tab.interactions = undefined
      tab.interactionStates = undefined
      tab.usage = undefined
      tab.todos = undefined
      tab.commands = undefined
      tab.compaction = undefined
      tab.serverQueue = undefined
      tab.localQueue?.forEach(item => this.revokeUploadList(tab, item.uploads, false))
      tab.localQueue = undefined
      tab.queuePaused = undefined
      tab.queueBusy = undefined
      tab.queueError = undefined
      this.revokeTabImages(tab)
      this.revokeTabUploads(tab)
    }
    this.tabs.clear()
    this.dispatched.clear()
    this.replies.clear()
    this.unread.clear()
    this.hosts = undefined
    this.catalogs.clear()
    this.lists.clear()
    this.archivedLists.clear()
    this.favorites.clear()
    this.loading.clear()
    this.errors.clear()
    this.mutating.clear()
    this.searchResults.clear()
    this.searchSeq.clear()
    this.selected = undefined
    this.listeners.clear()
  }

  private async call<T>(route: string, args: unknown, signal?: AbortSignal): Promise<T> {
    if (this.disposed) throw new Error('Closed')
    const active = signal ? AbortSignal.any([signal, this.lifetime.signal]) : this.lifetime.signal
    const value = await this.control<T>('agents.' + route, { scope: this.scope, args }, active)
    active.throwIfAborted()
    if (this.disposed) throw new Error('Closed')
    return value
  }

  private save(): void {
    if (this.disposed) return
    try {
      this.storage?.setItem(this.storageKey, JSON.stringify({
        favorites: [...this.favorites.values()], watching: Array.from(this.watch.jobs.values(), j => targetOf(j.target)),
      }))
    } catch { /* Keep in-memory preferences. */ }
    this.emit()
  }

  favorite(target: Workspace, alias?: string): void {
    if (alias) this.favorites.set(keyOf(target), { target: targetOf(target), alias })
    else this.favorites.delete(keyOf(target))
    this.save()
  }

  follow(target: SessionTarget, enabled: boolean): void {
    if (this.disposed) return
    if (enabled) this.watch.follow(target, true)
    else {
      this.cancelPeek(keyOf(target))
      this.watch.remove(target)
      this.unread.delete(keyOf(target))
      this.dispatched.delete(keyOf(target))
      this.replies.delete(keyOf(target))
    }
    this.save()
  }

  private async load(id: string, run: () => Promise<void>): Promise<void> {
    if (this.loading.has(id)) return
    this.loading.add(id)
    this.errors.delete(id)
    this.emit()
    try { await run() } catch { if (!this.disposed) this.errors.add(id) }
    finally { this.loading.delete(id); this.emit() }
  }

  discover() {
    return this.load('hosts', async () => { this.hosts = await this.call<Host[]>('hosts', {}) })
  }

  refreshAll(expandedHosts?: Iterable<string>) {
    this.watch.refreshAll()
    const onlineById = new Map((this.hosts ?? []).map(row => [row.hostId, row.online]))
    const toExpand = new Set<string>(this.catalogs.keys())
    if (expandedHosts) {
      for (const hostId of expandedHosts) {
        if (onlineById.get(hostId) !== false) toExpand.add(hostId)
      }
    }
    for (const [hostId, online] of onlineById) {
      if (online && this.errors.has(hostId)) toExpand.add(hostId)
    }
    for (const hostId of toExpand) void this.expand(hostId)
    return this.discover()
  }

  expand(hostId: string) {
    return this.load(hostId, async () => {
      const catalog = await this.call<Catalog>('workspaces', { hostId })
      this.catalogs.set(hostId, { ...catalog, workspaces: catalog.workspaces.map(w => ({ ...w, hostId })) })
    })
  }

  list(target: Workspace, offset = 0) {
    const key = keyOf(target)
    return this.load(key, async () => {
      const page = await this.call<List>('sessions', { ...targetOf(target), offset })
      if (offset) {
        const existing = this.lists.get(key)?.sessions ?? []
        const merged = new Map<string, SessionSummary>()
        for (const row of existing) merged.set(row.sessionId, row)
        for (const row of page.sessions) merged.set(row.sessionId, row)
        page.sessions = [...merged.values()]
      }
      this.lists.set(key, page)
    })
  }

  private async runMutation<T>(lockKey: string, work: () => Promise<T>): Promise<T | undefined> {
    if (this.disposed || this.mutating.has(lockKey)) return undefined
    this.mutating.add(lockKey)
    this.emit()
    try {
      return await work()
    } finally {
      this.mutating.delete(lockKey)
      if (!this.disposed) this.emit()
    }
  }

  listDirectory(hostId: string, backend?: string, path?: string): Promise<DirectoryListing> {
    return this.call<DirectoryListing>('listDirectory', {
      hostId,
      ...(backend ? { backend } : {}),
      ...(path ? { path } : {}),
    })
  }

  async createWorkspace(hostId: string, backend: string, path: string, title?: string): Promise<Workspace | undefined> {
    if (!sessionCapabilities(backend).createWorkspace) return undefined
    return this.runMutation(`ws:create:${hostId}:${backend}`, async () => {
      const operationId = crypto.randomUUID()
      const created = await this.call<{ hostId: string; backend: string; workspaceId: string; title: string; path: string }>(
        'createWorkspace',
        { hostId, backend, path, operationId, ...(title?.trim() ? { title: title.trim() } : {}) },
      )
      if (this.disposed) return undefined
      await this.expand(hostId)
      return { hostId: created.hostId, backend: created.backend, workspaceId: created.workspaceId }
    })
  }

  async deleteWorkspace(target: Workspace): Promise<boolean> {
    if (!sessionCapabilities(target.backend).deleteWorkspace) return false
    const wsKey = keyOf(target)
    const res = await this.runMutation(`ws:del:${wsKey}`, async () => {
      await this.call('deleteWorkspace', targetOf(target))
      if (this.disposed) return false
      if (this.favorites.delete(wsKey)) this.save()
      this.lists.delete(wsKey)
      this.searchResults.delete(wsKey)
      this.searchSeq.delete(wsKey)
      const wsTab = this.tabs.get(wsKey)
      if (wsTab && !wsTab.busy && !uncertain(wsTab.receipt)) this.closeTab(wsTab)
      const isChild = (t: Target) => t.hostId === target.hostId && t.backend === target.backend && t.workspaceId === target.workspaceId
      for (const tab of [...this.tabs.values()]) {
        if (isChild(tab.target) && !tab.busy && !uncertain(tab.receipt)) this.closeTab(tab)
      }
      for (const job of [...this.watch.jobs.values()]) {
        if (isChild(job.target)) this.follow(job.target, false)
      }
      await this.expand(target.hostId)
      return true
    })
    return res === true
  }

  async renameSession(target: SessionTarget, title: string): Promise<boolean> {
    const trimmed = title.trim()
    if (!trimmed || !sessionCapabilities(target.backend).rename) return false
    const key = keyOf(target)
    const res = await this.runMutation(`rename:${key}`, async () => {
      const confirmed = await this.call<{ sessionId: string; title: string }>('renameSession', { ...targetOf(target), title: trimmed })
      if (this.disposed) return false
      const wsKey = keyOf({ hostId: target.hostId, backend: target.backend, workspaceId: target.workspaceId })
      const list = this.lists.get(wsKey)
      if (list) {
        this.lists.set(wsKey, {
          ...list,
          sessions: list.sessions.map(s => s.sessionId === target.sessionId ? { ...s, title: confirmed.title } : s),
        })
      }
      const tab = this.tabs.get(key)
      if (tab) tab.title = confirmed.title
      const search = this.searchResults.get(wsKey)
      if (search) {
        this.searchResults.set(wsKey, {
          ...search,
          items: search.items.map(item => item.sessionId === target.sessionId ? { ...item, title: confirmed.title } : item),
        })
      }
      return true
    })
    return res === true
  }

  async pinSession(target: SessionTarget, pinned: boolean): Promise<boolean> {
    if (!sessionCapabilities(target.backend).pin) return false
    const key = keyOf(target)
    const res = await this.runMutation(`pin:${key}`, async () => {
      await this.call<{ sessionId: string; pinned: boolean }>('pinSession', { ...targetOf(target), pinned })
      if (this.disposed) return false
      const wsKey = keyOf({ hostId: target.hostId, backend: target.backend, workspaceId: target.workspaceId })
      const list = this.lists.get(wsKey)
      if (list) {
        const updated = list.sessions.map(s => s.sessionId === target.sessionId ? { ...s, pinned } : s)
        updated.sort((a, b) => Number(b.pinned === true) - Number(a.pinned === true) || (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
        this.lists.set(wsKey, { ...list, sessions: updated })
      }
      return true
    })
    return res === true
  }

  async archiveSession(target: SessionTarget, archived: boolean): Promise<boolean> {
    const caps = sessionCapabilities(target.backend)
    if (archived ? !caps.archive : !caps.unarchive) return false
    const key = keyOf(target)
    const res = await this.runMutation(`archive:${key}`, async () => {
      await this.call<{ sessionId: string; archived: boolean }>('archiveSession', { ...targetOf(target), archived })
      if (this.disposed) return false
      const wsTarget: Workspace = { hostId: target.hostId, backend: target.backend, workspaceId: target.workspaceId }
      const wsKey = keyOf(wsTarget)
      if (archived) {
        const list = this.lists.get(wsKey)
        if (list) {
          this.lists.set(wsKey, { ...list, sessions: list.sessions.filter(s => s.sessionId !== target.sessionId) })
        }
        const search = this.searchResults.get(wsKey)
        if (search) {
          this.searchResults.set(wsKey, { ...search, items: search.items.filter(s => s.sessionId !== target.sessionId) })
        }
        if (this.watch.jobs.has(key)) this.follow(target, false)
        const tab = this.tabs.get(key)
        if (tab && !tab.busy && !uncertain(tab.receipt)) this.closeTab(tab)
        this.archivedLists.delete(wsKey)
      } else {
        const prev = this.archivedLists.get(wsKey)
        if (prev) {
          this.archivedLists.set(wsKey, { ...prev, sessions: prev.sessions.filter(s => s.sessionId !== target.sessionId) })
        }
        await this.list(wsTarget)
      }
      return true
    })
    return res === true
  }

  async loadArchivedSessions(target: Workspace, more = false): Promise<void> {
    if (!sessionCapabilities(target.backend).unarchive) return
    const wsKey = keyOf(target)
    const prev = this.archivedLists.get(wsKey)
    if (prev?.loading) return
    const offset = more ? (prev?.nextOffset ?? 0) : 0
    if (more && prev?.nextOffset == null) return
    this.archivedLists.set(wsKey, {
      sessions: more ? (prev?.sessions ?? []) : [],
      nextOffset: more ? (prev?.nextOffset ?? null) : null,
      loading: true,
    })
    this.emit()
    try {
      const res = await this.call<List>('archivedSessions', { ...targetOf(target), offset, limit: 30 })
      if (this.disposed) return
      const existing = more ? (prev?.sessions ?? []) : []
      const seen = new Set(existing.map(s => s.sessionId))
      const merged = [...existing, ...(res.sessions ?? []).filter(s => !seen.has(s.sessionId))]
      this.archivedLists.set(wsKey, {
        sessions: merged,
        nextOffset: res.nextOffset ?? null,
        loading: false,
      })
    } catch {
      if (this.disposed) return
      this.archivedLists.set(wsKey, {
        sessions: prev?.sessions ?? [],
        nextOffset: prev?.nextOffset ?? null,
        loading: false,
        error: true,
      })
    }
    this.emit()
  }

  async forkSession(target: SessionTarget, atSeq?: number): Promise<Tab | undefined> {
    if (!sessionCapabilities(target.backend).fork) return undefined
    if (atSeq !== undefined && target.backend !== 'harness') return undefined
    const key = keyOf(target)
    return this.runMutation(`fork:${key}`, async () => {
      const payload = atSeq !== undefined ? { ...targetOf(target), atSeq } : targetOf(target)
      const forked = await this.call<{ sessionId: string }>('forkSession', payload)
      if (this.disposed || !forked.sessionId) return undefined
      const wsTarget: Workspace = { hostId: target.hostId, backend: target.backend, workspaceId: target.workspaceId }
      const wsKey = keyOf(wsTarget)
      const srcTitle = this.tabs.get(key)?.title
        ?? this.lists.get(wsKey)?.sessions.find(s => s.sessionId === target.sessionId)?.title
        ?? target.sessionId
      const nextTab = this.open({ ...wsTarget, sessionId: forked.sessionId }, `${srcTitle} (fork)`)
      void this.list(wsTarget)
      return nextTab
    })
  }

  async getGitStatus(target: SessionTarget, opts?: { scope?: GitScope; turnId?: string }, signal?: AbortSignal): Promise<GitStatus> {
    return this.call<GitStatus>('gitStatus', {
      ...targetOf(target),
      ...(opts?.scope !== undefined ? { scope: opts.scope } : {}),
      ...(opts?.turnId !== undefined ? { turnId: opts.turnId } : {}),
    }, signal)
  }

  async getGitDiff(
    target: SessionTarget,
    opts?: { path?: string; scope?: GitScope; contextLines?: number; turnId?: string },
    signal?: AbortSignal,
  ): Promise<GitDiff> {
    return this.call<GitDiff>('gitDiff', {
      ...targetOf(target),
      ...(opts?.path !== undefined ? { path: opts.path } : {}),
      ...(opts?.scope !== undefined ? { scope: opts.scope } : {}),
      ...(opts?.contextLines !== undefined ? { contextLines: opts.contextLines } : {}),
      ...(opts?.turnId !== undefined ? { turnId: opts.turnId } : {}),
    }, signal)
  }

  async getGitTurns(target: SessionTarget, signal?: AbortSignal): Promise<GitTurns> {
    return this.call<GitTurns>('gitTurns', targetOf(target), signal)
  }

  async listWorkspaceFiles(target: SessionTarget, path: string, signal?: AbortSignal): Promise<WorkspaceFileListing> {
    return this.call<WorkspaceFileListing>('workspaceFilesList', { ...targetOf(target), path }, signal)
  }

  async readWorkspaceFile(
    target: SessionTarget,
    path: string,
    offset = 1,
    limit = 200,
    signal?: AbortSignal,
  ): Promise<WorkspaceFileRead> {
    return this.call<WorkspaceFileRead>('workspaceFilesRead', { ...targetOf(target), path, offset, limit }, signal)
  }

  async downloadWorkspaceFile(target: SessionTarget, path: string, signal?: AbortSignal): Promise<WorkspaceFileDownload> {
    return this.call<WorkspaceFileDownload>('workspaceFilesDownload', { ...targetOf(target), path }, signal)
  }

  async searchSessions(target: Workspace, query: string): Promise<void> {
    const trimmed = query.trim()
    const wsKey = keyOf(target)
    if (!trimmed) {
      this.clearSearch(target)
      return
    }
    const seq = (this.searchSeq.get(wsKey) ?? 0) + 1
    this.searchSeq.set(wsKey, seq)
    const prev = this.searchResults.get(wsKey)
    this.searchResults.set(wsKey, { query: trimmed, items: prev?.query === trimmed ? prev.items : [], hasMore: false, loading: true })
    this.emit()
    try {
      const res = await this.call<{ items: SessionSearchResult[]; hasMore: boolean }>('searchSessions', { ...targetOf(target), query: trimmed })
      if (this.disposed || this.searchSeq.get(wsKey) !== seq) return
      this.searchResults.set(wsKey, { query: trimmed, items: res.items ?? [], hasMore: res.hasMore === true, loading: false })
    } catch {
      if (this.disposed || this.searchSeq.get(wsKey) !== seq) return
      this.searchResults.set(wsKey, { query: trimmed, items: [], hasMore: false, loading: false, error: true })
    }
    this.emit()
  }

  clearSearch(target: Workspace): void {
    const wsKey = keyOf(target)
    this.searchSeq.set(wsKey, (this.searchSeq.get(wsKey) ?? 0) + 1)
    if (this.searchResults.delete(wsKey)) this.emit()
  }

  private cancelQueueRetry(key: string): void {
    const timer = this.queueRetryTimers.get(key)
    if (timer !== undefined) {
      clearTimeout(timer)
      this.queueRetryTimers.delete(key)
    }
  }

  closeTab(tab: Tab): void {
    const key = keyOf(tab.target)
    if (tab.busy || uncertain(tab.receipt) || this.tabs.get(key) !== tab) return
    tab.reading?.abort()
    this.cancelCompactionPoll(key)
    this.cancelQueueRetry(key)
    this.queueBusyRetries.delete(key)
    tab.liveDelta = undefined
    tab.modelRetry = undefined
    tab.interactions = undefined
    tab.interactionStates = undefined
    tab.interactionNotice = undefined
    tab.usage = undefined
    tab.todos = undefined
    tab.commands = undefined
    tab.compaction = undefined
    tab.serverQueue = undefined
    this.revokeLocalQueueUploads(tab, true)
    tab.localQueue = undefined
    tab.queuePaused = undefined
    tab.queueBusy = undefined
    tab.queueError = undefined
    this.revokeTabImages(tab)
    this.revokeTabUploads(tab, true)
    const prevKeys = [...this.tabs.keys()]
    const closedIdx = prevKeys.indexOf(key)
    this.tabs.delete(key)
    if (this.selected === key) {
      const remaining = [...this.tabs.keys()]
      this.selected = remaining.length > 0
        ? remaining[Math.min(Math.max(0, closedIdx), remaining.length - 1)]
        : undefined
      const next = this.tabs.get(this.selected ?? '')
      if (next) this.open(next.target, next.title)
    }
    this.syncStream()
    this.emit()
  }

  open(target: Target, title: string): Tab {
    const key = keyOf(target)
    const existing = this.tabs.get(key)
    const tab = existing ?? { target: targetOf(target), title, draft: '', busy: false, request: 0 }
    if (existing && title && title !== target.sessionId && existing.title === target.sessionId) {
      existing.title = title
    }
    this.tabs.set(key, tab)
    this.selected = key
    if (target.sessionId) {
      if (this.watch.jobs.has(key)) this.watch.follow({ ...tab.target, sessionId: target.sessionId }, true)
      void this.read(tab)
    } else void this.list(tab.target)
    this.syncStream()
    this.emit()
    return tab
  }

  private revokeTabImages(tab: Tab): void {
    if (!tab.imageUrls) return
    if (typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
      for (const entry of tab.imageUrls.values()) {
        if (entry.url) URL.revokeObjectURL(entry.url)
      }
    }
    tab.imageUrls.clear()
    tab.imageUrls = undefined
  }

  private revokeUploadList(tab: Tab, list: PendingUpload[] | undefined, discardRemote = false): void {
    if (!list) return
    for (const entry of list) {
      if (entry.previewUrl && typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
        URL.revokeObjectURL(entry.previewUrl)
      }
      if (discardRemote && !isWorkspaceFileUpload(entry) && entry.status === 'ready' && entry.receiptId?.startsWith('staged:') && tab.target.sessionId) {
        void this.call('discardUpload', { ...tab.target, receiptId: entry.receiptId }).catch(() => undefined)
      }
    }
  }

  private revokeLocalQueueUploads(tab: Tab, discardRemote = false): void {
    if (!tab.localQueue) return
    for (const item of tab.localQueue) this.revokeUploadList(tab, item.uploads, discardRemote)
  }

  private revokeTabUploads(tab: Tab, discardRemote = false): void {
    this.revokeUploadList(tab, tab.uploads, discardRemote)
    tab.uploads = undefined
  }

  private cancelCompactionPoll(key: string): void {
    const timer = this.compactionTimers.get(key)
    if (timer !== undefined) {
      clearTimeout(timer)
      this.compactionTimers.delete(key)
    }
    this.compactionPolls.delete(key)
  }

  private scheduleCompactionPoll(key: string, tab: Tab, opId: string, remoteOperationId: string): void {
    const count = (this.compactionPolls.get(key) ?? 0) + 1
    if (count > 20) {
      this.compactionPolls.delete(key)
      tab.compaction = { operationId: opId, remoteOperationId, status: 'unconfirmed' }
      this.emit()
      return
    }
    this.compactionPolls.set(key, count)
    const delays = [2_000, 5_000, 10_000, 15_000]
    const delayMs = delays[Math.min(count - 1, delays.length - 1)]!
    const timer = setTimeout(() => {
      this.compactionTimers.delete(key)
      if (!this.disposed && this.tabs.get(key) === tab && tab.compaction?.operationId === opId) {
        void this.checkCompaction(tab)
      }
    }, delayMs)
    this.compactionTimers.set(key, timer)
  }

  async loadCommands(tab: Tab): Promise<void> {
    const key = keyOf(tab.target)
    if (this.disposed || !tab.target.sessionId || this.tabs.get(key) !== tab) return
    tab.commandsLoading = true
    tab.commandsError = false
    this.emit()
    try {
      const res = await this.call<{ commands: SlashCommand[]; supportsAsyncCompaction?: boolean }>('commands', tab.target)
      if (this.disposed || this.tabs.get(key) !== tab) return
      tab.commands = Array.isArray(res?.commands) ? res.commands : []
      tab.supportsAsyncCompaction = res?.supportsAsyncCompaction === true
      tab.commandsError = false
    } catch {
      if (this.disposed || this.tabs.get(key) !== tab) return
      tab.commandsError = true
    } finally {
      if (!this.disposed && this.tabs.get(key) === tab) {
        tab.commandsLoading = false
        this.emit()
      }
    }
  }

  async compact(tab: Tab): Promise<void> {
    const key = keyOf(tab.target)
    if (this.disposed || tab.target.backend !== 'harness' || !tab.target.sessionId
      || this.loading.has('native') || tab.busy || uncertain(tab.receipt)
      || this.tabs.get(key) !== tab) return
    const cur = tab.compaction
    if (cur && (cur.status === 'submitting' || cur.status === 'accepted' || cur.status === 'running' || cur.status === 'unconfirmed')) {
      return
    }
    const operationId = crypto.randomUUID()
    this.cancelCompactionPoll(key)
    tab.compaction = { operationId, status: 'submitting' }
    this.emit()
    try {
      const res = await this.call<{
        operationId?: string
        remoteOperationId?: string
        status: 'accepted' | 'running' | 'succeeded' | 'failed' | 'cancelled' | 'unconfirmed' | 'rejected'
        message?: string
      }>('compact', { ...tab.target, operationId })
      if (this.disposed || this.tabs.get(key) !== tab || tab.compaction?.operationId !== operationId) return
      const status = res?.status ?? 'unconfirmed'
      const remoteOperationId = typeof res?.remoteOperationId === 'string' && res.remoteOperationId ? res.remoteOperationId : undefined
      tab.compaction = {
        operationId,
        ...(remoteOperationId ? { remoteOperationId } : {}),
        status,
        ...(res?.message ? { message: res.message } : {}),
      }
      if (status === 'succeeded') {
        if (tab.draft.trim() === '/compact') tab.draft = ''
        void this.read(tab)
        void this.loadControls(tab)
      } else if ((status === 'accepted' || status === 'running') && remoteOperationId) {
        this.scheduleCompactionPoll(key, tab, operationId, remoteOperationId)
      }
    } catch {
      if (this.disposed || this.tabs.get(key) !== tab || tab.compaction?.operationId !== operationId) return
      tab.compaction = { operationId, status: 'unconfirmed' }
    }
    if (!this.disposed && this.tabs.get(key) === tab) this.emit()
  }

  async checkCompaction(tab: Tab): Promise<void> {
    const key = keyOf(tab.target)
    const cur = tab.compaction
    if (this.disposed || !tab.target.sessionId || !cur || cur.checking || this.tabs.get(key) !== tab) return
    const timer = this.compactionTimers.get(key)
    if (timer !== undefined) {
      clearTimeout(timer)
      this.compactionTimers.delete(key)
    }
    const opId = cur.operationId
    tab.compaction = { ...cur, checking: true }
    this.emit()
    try {
      if (cur.remoteOperationId) {
        const res = await this.call<{
          remoteOperationId?: string
          status: 'accepted' | 'running' | 'succeeded' | 'failed' | 'cancelled' | 'unconfirmed' | 'rejected'
          message?: string
        }>('compactStatus', { ...tab.target, remoteOperationId: cur.remoteOperationId })
        if (this.disposed || this.tabs.get(key) !== tab || tab.compaction?.operationId !== opId) return
        const status = res?.status ?? 'unconfirmed'
        tab.compaction = {
          operationId: opId,
          remoteOperationId: cur.remoteOperationId,
          status,
          ...(res?.message ? { message: res.message } : {}),
        }
        if (status === 'succeeded') {
          this.compactionPolls.delete(key)
          if (tab.draft.trim() === '/compact') tab.draft = ''
          void this.read(tab)
          void this.loadControls(tab)
        } else if (status === 'accepted' || status === 'running') {
          this.scheduleCompactionPoll(key, tab, opId, cur.remoteOperationId)
        } else {
          this.compactionPolls.delete(key)
        }
      } else {
        await Promise.all([this.read(tab), this.loadControls(tab)])
        if (this.disposed || this.tabs.get(key) !== tab || tab.compaction?.operationId !== opId) return
        tab.compaction = { ...cur, checking: false }
      }
    } catch {
      if (this.disposed || this.tabs.get(key) !== tab || tab.compaction?.operationId !== opId) return
      this.compactionPolls.delete(key)
      tab.compaction = {
        operationId: opId,
        ...(cur.remoteOperationId ? { remoteOperationId: cur.remoteOperationId } : {}),
        status: 'unconfirmed',
      }
    }
    if (!this.disposed && this.tabs.get(key) === tab) this.emit()
  }

  dismissCompaction(tab: Tab): void {
    const key = keyOf(tab.target)
    const cur = tab.compaction
    if (this.disposed || this.tabs.get(key) !== tab || !cur) return
    if (cur.status === 'submitting' || cur.status === 'accepted' || cur.status === 'running') return
    this.cancelCompactionPoll(key)
    tab.compaction = undefined
    this.emit()
  }

  private uploadLimitsFor(tab: Tab): UploadLimits {
    if (tab.controls?.uploadLimits) return tab.controls.uploadLimits
    const isLarge = tab.target.backend === 'harness' || tab.target.backend === 'codex'
    return {
      maxFileBytes: (isLarge ? 20 : 8) * 1024 * 1024,
      maxMessageBytes: (isLarge ? 100 : 32) * 1024 * 1024,
      maxFiles: 4,
      fileMaxBytes: 20 * 1024 * 1024,
      fileSupported: true,
      supported: true,
    }
  }

  async uploadImage(
    tab: Tab,
    input: { name: string; mediaType: string; bytes: number; data: string; previewUrl?: string },
  ): Promise<{ ok: boolean; reason?: string }> {
    const revoke = (url?: string) => {
      if (url && typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') URL.revokeObjectURL(url)
    }
    const key = keyOf(tab.target)
    if (this.disposed || !tab.target.sessionId || tab.busy || uncertain(tab.receipt) || this.tabs.get(key) !== tab) {
      revoke(input.previewUrl)
      return { ok: false, reason: 'UPLOAD_UNAVAILABLE' }
    }
    const existing = tab.uploads ?? []
    if (existing.some(u => u.status === 'unknown')) {
      revoke(input.previewUrl)
      return { ok: false, reason: 'UPLOAD_UNCONFIRMED' }
    }
    if (!ALLOWED_IMAGE_MIMES.has(input.mediaType)) {
      revoke(input.previewUrl)
      return { ok: false, reason: 'UNSUPPORTED_MIME' }
    }
    const limits = this.uploadLimitsFor(tab)
    if (!limits.supported) {
      revoke(input.previewUrl)
      return { ok: false, reason: 'UPLOAD_UNAVAILABLE' }
    }
    const activeUploads = existing.filter(u => u.status === 'ready' || u.status === 'uploading')
    if (activeUploads.length >= limits.maxFiles) {
      revoke(input.previewUrl)
      return { ok: false, reason: 'UPLOAD_MAX_FILES' }
    }
    const totalBytes = activeUploads.reduce((sum, u) => sum + u.bytes, 0)
    if (!Number.isFinite(input.bytes) || input.bytes <= 0 || input.bytes > limits.maxFileBytes || totalBytes + input.bytes > limits.maxMessageBytes) {
      revoke(input.previewUrl)
      return { ok: false, reason: 'UPLOAD_TOO_LARGE' }
    }
    const operationId = crypto.randomUUID()
    const id = operationId
    const entry: PendingUpload = {
      id,
      operationId,
      kind: 'image',
      name: input.name,
      mediaType: input.mediaType,
      bytes: input.bytes,
      ...(input.previewUrl ? { previewUrl: input.previewUrl } : {}),
      status: 'uploading',
    }
    tab.uploads = [...existing, entry]
    this.emit()
    try {
      const res = await this.call<{ status: 'accepted' | 'rejected' | 'unknown'; receiptId?: string; reason?: string }>(
        'uploadAttachment',
        { ...tab.target, operationId, mediaType: input.mediaType, name: input.name, data: input.data },
      )
      if (this.disposed || this.tabs.get(key) !== tab || !tab.uploads?.some(u => u.id === id)) {
        revoke(input.previewUrl)
        return { ok: false, reason: 'CANCELLED' }
      }
      if (res?.status === 'accepted' && typeof res.receiptId === 'string' && res.receiptId) {
        tab.uploads = tab.uploads.map(u => u.id === id ? { ...u, status: 'ready', receiptId: res.receiptId } : u)
        this.emit()
        return { ok: true }
      }
      if (res?.status === 'rejected') {
        tab.uploads = tab.uploads.map(u => u.id === id ? { ...u, status: 'rejected', reason: res.reason } : u)
        this.emit()
        return { ok: false, reason: res.reason ?? 'UPLOAD_REJECTED' }
      }
      tab.uploads = tab.uploads.map(u => u.id === id ? { ...u, status: 'unknown' } : u)
      this.emit()
      return { ok: false, reason: 'UPLOAD_UNCONFIRMED' }
    } catch {
      if (this.disposed || this.tabs.get(key) !== tab || !tab.uploads?.some(u => u.id === id)) {
        revoke(input.previewUrl)
        return { ok: false, reason: 'CANCELLED' }
      }
      tab.uploads = tab.uploads.map(u => u.id === id ? { ...u, status: 'unknown' } : u)
      this.emit()
      return { ok: false, reason: 'UPLOAD_UNCONFIRMED' }
    }
  }

  async uploadFile(
    tab: Tab,
    input: { name: string; mediaType?: string; bytes: number; data: string },
  ): Promise<{ ok: boolean; reason?: string }> {
    const key = keyOf(tab.target)
    if (this.disposed || !tab.target.sessionId || tab.busy || uncertain(tab.receipt) || this.tabs.get(key) !== tab) {
      return { ok: false, reason: 'UPLOAD_UNAVAILABLE' }
    }
    const existing = tab.uploads ?? []
    if (existing.some(u => u.status === 'unknown')) {
      return { ok: false, reason: 'UPLOAD_UNCONFIRMED' }
    }
    const limits = this.uploadLimitsFor(tab)
    if (limits.fileSupported === false) {
      return { ok: false, reason: 'UPLOAD_UNAVAILABLE' }
    }
    if (!isValidWorkspaceUploadName(input.name)) {
      return { ok: false, reason: 'INVALID_FILE_NAME' }
    }
    const activeUploads = existing.filter(u => u.status === 'ready' || u.status === 'uploading')
    if (activeUploads.length >= limits.maxFiles) {
      return { ok: false, reason: 'UPLOAD_MAX_FILES' }
    }
    const maxFileBytes = limits.fileMaxBytes ?? Math.min(20 * 1024 * 1024, limits.maxMessageBytes)
    const totalBytes = activeUploads.reduce((sum, u) => sum + u.bytes, 0)
    if (!Number.isFinite(input.bytes) || input.bytes <= 0 || input.bytes > maxFileBytes || totalBytes + input.bytes > Math.max(limits.maxMessageBytes, maxFileBytes)) {
      return { ok: false, reason: 'UPLOAD_TOO_LARGE' }
    }
    const operationId = crypto.randomUUID()
    const id = operationId
    const entry: PendingUpload = {
      id,
      operationId,
      kind: 'file',
      name: input.name,
      mediaType: input.mediaType || 'application/octet-stream',
      bytes: input.bytes,
      status: 'uploading',
    }
    tab.uploads = [...existing, entry]
    this.emit()
    try {
      const res = await this.call<{ status: 'accepted' | 'rejected' | 'unknown'; name?: string; path?: string; bytes?: number; reason?: string }>(
        'uploadFile',
        { ...tab.target, operationId, name: input.name, data: input.data },
      )
      if (this.disposed || this.tabs.get(key) !== tab || !tab.uploads?.some(u => u.id === id)) {
        return { ok: false, reason: 'CANCELLED' }
      }
      if (res?.status === 'accepted' && typeof res.path === 'string' && res.path) {
        tab.uploads = tab.uploads.map(u => u.id === id
          ? { ...u, status: 'ready', remotePath: res.path, name: res.name || u.name }
          : u)
        this.emit()
        return { ok: true }
      }
      if (res?.status === 'rejected') {
        tab.uploads = tab.uploads.map(u => u.id === id ? { ...u, status: 'rejected', reason: res.reason } : u)
        this.emit()
        return { ok: false, reason: res.reason ?? 'UPLOAD_REJECTED' }
      }
      tab.uploads = tab.uploads.map(u => u.id === id ? { ...u, status: 'unknown' } : u)
      this.emit()
      return { ok: false, reason: 'UPLOAD_UNCONFIRMED' }
    } catch {
      if (this.disposed || this.tabs.get(key) !== tab || !tab.uploads?.some(u => u.id === id)) {
        return { ok: false, reason: 'CANCELLED' }
      }
      tab.uploads = tab.uploads.map(u => u.id === id ? { ...u, status: 'unknown' } : u)
      this.emit()
      return { ok: false, reason: 'UPLOAD_UNCONFIRMED' }
    }
  }

  removeUpload(tab: Tab, id: string): void {
    const key = keyOf(tab.target)
    if (this.disposed || this.tabs.get(key) !== tab || !tab.uploads) return
    const target = tab.uploads.find(u => u.id === id)
    if (!target || target.status === 'uploading') return
    if (target.previewUrl && typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
      URL.revokeObjectURL(target.previewUrl)
    }
    if (!isWorkspaceFileUpload(target) && target.status === 'ready' && target.receiptId?.startsWith('staged:') && tab.target.sessionId) {
      void this.call('discardUpload', { ...tab.target, receiptId: target.receiptId }).catch(() => undefined)
    }
    const next = tab.uploads.filter(u => u.id !== id)
    tab.uploads = next.length ? next : undefined
    this.emit()
  }

  async listFileReferences(tab: Tab, query: string, signal?: AbortSignal): Promise<FileReferenceItem[]> {
    const key = keyOf(tab.target)
    if (this.disposed || tab.target.backend !== 'harness' || !tab.target.sessionId || this.tabs.get(key) !== tab) {
      return []
    }
    const res = await this.call<{ items: FileReferenceItem[] }>('fileReferences', { ...tab.target, query }, signal)
    return Array.isArray(res?.items) ? res.items : []
  }

  async loadImageAttachment(tab: Tab, ref: ImageAttachmentRef): Promise<void> {
    const key = keyOf(tab.target)
    if (this.disposed || !tab.target.sessionId || this.tabs.get(key) !== tab) return
    tab.imageUrls ??= new Map()
    const existing = tab.imageUrls.get(ref.attachmentId)
    if (existing?.loading || existing?.url) return
    tab.imageUrls.set(ref.attachmentId, { loading: true })
    this.emit()
    try {
      const res = await this.call<{ mediaType: string; data: string }>('attachment', {
        ...tab.target,
        attachmentId: ref.attachmentId,
        ...(ref.mediaType && ref.bytes && ALLOWED_IMAGE_MIMES.has(ref.mediaType) ? { attachment: ref } : {}),
      })
      if (this.disposed || this.tabs.get(key) !== tab) return
      if (!ALLOWED_IMAGE_MIMES.has(res.mediaType) || typeof res.data !== 'string' || !res.data) {
        tab.imageUrls?.set(ref.attachmentId, { error: true })
        this.emit()
        return
      }
      if (typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') {
        tab.imageUrls?.set(ref.attachmentId, { error: true })
        this.emit()
        return
      }
      const binary = atob(res.data)
      const bytes = new Uint8Array(binary.length)
      for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i)
      const blob = new Blob([bytes], { type: res.mediaType })
      const url = URL.createObjectURL(blob)
      tab.imageUrls ??= new Map()
      if (tab.imageUrls.size >= MAX_TAB_IMAGE_URLS) {
        for (const [oldId, oldEntry] of tab.imageUrls) {
          if (oldId === ref.attachmentId || (oldEntry.loading && !oldEntry.url)) continue
          if (oldEntry.url && typeof URL.revokeObjectURL === 'function') URL.revokeObjectURL(oldEntry.url)
          tab.imageUrls.delete(oldId)
          break
        }
      }
      tab.imageUrls.set(ref.attachmentId, { url })
    } catch {
      if (!this.disposed && this.tabs.get(key) === tab) {
        tab.imageUrls?.set(ref.attachmentId, { error: true })
      }
    }
    if (!this.disposed && this.tabs.get(key) === tab) this.emit()
  }

  async loadModels(tab: Tab): Promise<void> {
    const key = keyOf(tab.target)
    if (this.disposed || !tab.target.sessionId || this.tabs.get(key) !== tab) return
    tab.modelsLoading = true
    tab.modelsError = false
    this.emit()
    try {
      const models = await this.call<SessionModels>('models', tab.target)
      if (this.disposed || this.tabs.get(key) !== tab) return
      tab.models = models
      tab.modelsError = false
      tab.modelError = undefined
    } catch {
      if (this.disposed || this.tabs.get(key) !== tab) return
      tab.modelsError = true
    } finally {
      if (!this.disposed && this.tabs.get(key) === tab) {
        tab.modelsLoading = false
        this.emit()
      }
    }
  }

  async selectModel(tab: Tab, selection: ModelSelection): Promise<void> {
    const key = keyOf(tab.target)
    if (this.disposed || !tab.target.sessionId
      || tab.selectingModel || this.loading.has('native') || this.tabs.get(key) !== tab) return
    tab.selectingModel = true
    tab.modelError = undefined
    this.emit()
    try {
      const selected = await this.call<ModelSelection>('selectModel', {
        ...tab.target,
        provider: selection.provider,
        model: selection.model,
        ...(selection.reasoningEffort === undefined ? {} : { reasoningEffort: selection.reasoningEffort }),
      })
      if (this.disposed || this.tabs.get(key) !== tab) return
      if (tab.models) tab.models = { ...tab.models, current: selected }
      else tab.models = { current: selected, routable: true, groups: [] }
      void this.loadModels(tab)
    } catch (error) {
      if (this.disposed || this.tabs.get(key) !== tab) return
      tab.modelError = error instanceof Error && error.message ? error.message.slice(0, 180) : 'MODEL_SELECT_FAILED'
    } finally {
      if (!this.disposed && this.tabs.get(key) === tab) {
        tab.selectingModel = false
        this.emit()
      }
    }
  }

  async loadControls(tab: Tab): Promise<void> {
    const key = keyOf(tab.target)
    if (this.disposed || !tab.target.sessionId || this.tabs.get(key) !== tab) return
    const req = (tab.controlsRequest ?? 0) + 1
    tab.controlsRequest = req
    tab.controlsLoading = true
    tab.controlsError = false
    this.emit()
    try {
      const controls = await this.call<SessionControls>('controls', tab.target)
      if (this.disposed || this.tabs.get(key) !== tab || tab.controlsRequest !== req) return
      tab.controls = controls
      tab.controlsError = false
      if (controls.usage) {
        tab.usage = {
          ...tab.usage,
          ...(controls.usage.contextPressure !== undefined ? { contextPressure: controls.usage.contextPressure } : {}),
          ...(controls.usage.tokenUsage !== undefined ? { tokenUsage: controls.usage.tokenUsage } : {}),
        }
      }
    } catch {
      if (this.disposed || this.tabs.get(key) !== tab || tab.controlsRequest !== req) return
      tab.controlsError = true
    } finally {
      if (!this.disposed && this.tabs.get(key) === tab && tab.controlsRequest === req) {
        tab.controlsLoading = false
        this.emit()
      }
    }
  }

  private async selectControl(
    tab: Tab,
    route: 'selectPermission' | 'selectMode' | 'selectPreset',
    payload: Record<string, unknown>,
    apply: (value: string) => void,
  ): Promise<void> {
    const key = keyOf(tab.target)
    if (this.disposed || !tab.target.sessionId
      || tab.busy || tab.selectingControl || this.loading.has('native') || this.tabs.get(key) !== tab) return
    tab.selectingControl = true
    tab.controlError = undefined
    this.emit()
    try {
      const res = await this.call<ControlSelectResult>(route, { ...tab.target, ...payload })
      if (this.disposed || this.tabs.get(key) !== tab) return
      if (res?.status === 'accepted' && typeof res.value === 'string' && res.value) {
        apply(res.value)
        tab.controlError = undefined
        void this.loadControls(tab)
      } else if (res?.status === 'rejected') {
        tab.controlError = res.reason || 'CONTROL_SELECT_FAILED'
      } else {
        tab.controlError = 'CONTROL_SELECT_FAILED'
      }
    } catch {
      if (this.disposed || this.tabs.get(key) !== tab) return
      tab.controlError = 'CONTROL_SELECT_FAILED'
    } finally {
      if (!this.disposed && this.tabs.get(key) === tab) {
        tab.selectingControl = false
        this.emit()
      }
    }
  }

  selectPermission(tab: Tab, preset: string): Promise<void> {
    return this.selectControl(tab, 'selectPermission', { preset }, value => {
      const prev = tab.controls?.permissions
      tab.controls = {
        ...tab.controls,
        permissions: { current: value, options: prev?.options ?? [] },
      }
    })
  }

  selectMode(tab: Tab, modeId: string): Promise<void> {
    if (tab.target.backend === 'harness' || tab.target.backend === 'codex') return Promise.resolve()
    return this.selectControl(tab, 'selectMode', { modeId }, value => {
      const prev = tab.controls?.modes
      tab.controls = {
        ...tab.controls,
        modes: { current: value, options: prev?.options ?? [] },
      }
    })
  }

  selectPreset(tab: Tab, preset: string): Promise<void> {
    if (tab.target.backend !== 'harness') return Promise.resolve()
    return this.selectControl(tab, 'selectPreset', { preset }, value => {
      const prev = tab.controls?.presets
      tab.controls = {
        ...tab.controls,
        presets: { current: value, options: prev?.options ?? [] },
      }
    })
  }

  private applyInteractions(tab: Tab, items: PendingInteraction[]): void {
    const ids = new Set(items.map(item => item.id))
    tab.interactions = items
    if (tab.interactionStates) {
      const nextStates: NonNullable<Tab['interactionStates']> = {}
      for (const [id, st] of Object.entries(tab.interactionStates)) {
        if (ids.has(id)) nextStates[id] = st
      }
      tab.interactionStates = Object.keys(nextStates).length ? nextStates : undefined
    }
  }

  async loadInteractions(tab: Tab): Promise<boolean> {
    const key = keyOf(tab.target)
    if (this.disposed || !tab.target.sessionId || this.tabs.get(key) !== tab) return false
    const req = (tab.interactionsRequest ?? 0) + 1
    tab.interactionsRequest = req
    tab.interactionsLoading = true
    this.emit()
    try {
      const res = await this.call<{ items: PendingInteraction[] }>('pendingInteractions', tab.target)
      if (this.disposed || this.tabs.get(key) !== tab || tab.interactionsRequest !== req) return false
      if (!Array.isArray(res?.items)) return false
      this.applyInteractions(tab, res.items)
      return true
    } catch {
      // Keep last known interaction list; stream or next refresh will reconcile.
      return false
    } finally {
      if (!this.disposed && this.tabs.get(key) === tab && tab.interactionsRequest === req) {
        tab.interactionsLoading = false
        this.emit()
      }
    }
  }

  private setInteractionState(
    tab: Tab,
    id: string,
    state: { phase: 'submitting' | 'unknown' | 'rejected'; reason?: string } | undefined,
  ): void {
    const next: NonNullable<Tab['interactionStates']> = { ...(tab.interactionStates ?? {}) }
    if (state) next[id] = state
    else delete next[id]
    tab.interactionStates = Object.keys(next).length ? next : undefined
  }

  private async submitInteraction(
    tab: Tab,
    id: string,
    route: 'respondApproval' | 'answerQuestion',
    payload: Record<string, unknown>,
  ): Promise<void> {
    const key = keyOf(tab.target)
    if (this.disposed || !tab.target.sessionId
      || this.loading.has('native') || this.tabs.get(key) !== tab) return
    const item = tab.interactions?.find(entry => entry.id === id)
    if (item?.requiresNative) return
    const current = tab.interactionStates?.[id]
    if (current?.phase === 'submitting' || current?.phase === 'unknown') return
    const operationId = crypto.randomUUID()
    this.setInteractionState(tab, id, { phase: 'submitting' })
    this.emit()
    try {
      const res = await this.call<InteractionSubmitResult>(route, { ...tab.target, operationId, ...payload })
      if (this.disposed || this.tabs.get(key) !== tab) return
      if (res?.status === 'accepted') {
        tab.interactions = (tab.interactions ?? []).filter(entry => entry.id !== id)
        this.setInteractionState(tab, id, undefined)
        tab.interactionNotice = undefined
        void this.loadInteractions(tab)
      } else if (res?.status === 'expired') {
        tab.interactions = (tab.interactions ?? []).filter(entry => entry.id !== id)
        this.setInteractionState(tab, id, undefined)
        tab.interactionNotice = 'expired'
        void this.loadInteractions(tab)
      } else if (res?.status === 'rejected') {
        this.setInteractionState(tab, id, { phase: 'rejected', reason: res.reason })
      } else {
        this.setInteractionState(tab, id, { phase: 'unknown' })
      }
    } catch {
      if (this.disposed || this.tabs.get(key) !== tab) return
      this.setInteractionState(tab, id, { phase: 'unknown' })
    }
    if (!this.disposed && this.tabs.get(key) === tab) this.emit()
  }

  respondApproval(tab: Tab, requestHandle: string, decision: ApprovalDecision): Promise<void> {
    return this.submitInteraction(tab, requestHandle, 'respondApproval', { requestHandle, decision })
  }

  answerQuestion(tab: Tab, requestId: string, answers: QuestionAnswer[]): Promise<void> {
    if (tab.target.backend === 'codex' || isCuaConsentQuestion(answers)) return Promise.resolve()
    return this.submitInteraction(tab, requestId, 'answerQuestion', { requestId, answers })
  }

  async holdQuestionTimeout(tab: Tab, requestId: string): Promise<boolean> {
    const key = keyOf(tab.target)
    if (this.disposed || tab.target.backend !== 'harness' || !tab.target.sessionId || this.tabs.get(key) !== tab) {
      return false
    }
    const item = tab.interactions?.find(entry => entry.id === requestId)
    if (!item || item.kind !== 'question' || item.requiresNative || !item.canHoldTimeout || item.deadline === undefined) {
      return false
    }
    const lockKey = `${key}\0${requestId}`
    if (this.holdingTimeouts.has(lockKey)) return false
    this.holdingTimeouts.add(lockKey)
    try {
      const res = await this.call<{ held: boolean }>('holdQuestionTimeout', { ...tab.target, requestId })
      if (this.disposed || this.tabs.get(key) !== tab) return false
      if (res?.held === true && tab.interactions) {
        tab.interactions = tab.interactions.map(entry => {
          if (entry.id !== requestId) return entry
          const { deadline: _d, canHoldTimeout: _c, ...rest } = entry
          return rest
        })
        this.emit()
        return true
      }
      return false
    } catch {
      return false
    } finally {
      this.holdingTimeouts.delete(lockKey)
    }
  }

  async reconcileInteraction(tab: Tab, id: string): Promise<void> {
    const key = keyOf(tab.target)
    if (this.disposed || this.tabs.get(key) !== tab || !tab.target.sessionId) return
    const [ok] = await Promise.all([this.loadInteractions(tab), this.read(tab)])
    if (!ok || this.disposed || this.tabs.get(key) !== tab) return
    if (tab.interactionStates?.[id]?.phase === 'unknown' && tab.interactions?.some(entry => entry.id === id)) {
      this.setInteractionState(tab, id, undefined)
      this.emit()
    }
  }

  private viewing(key: string): boolean {
    return this.visible && this.selected === key
  }

  setVisible(visible: boolean): void {
    if (this.visible === visible || this.disposed) return
    this.visible = visible
    const tab = this.tabs.get(this.selected ?? '')
    if (visible && tab?.target.sessionId && !tab.reading) void this.read(tab)
    this.syncStream()
  }

  private stopStream(): void {
    this.streamId++
    this.streamKey = undefined
    if (this.streamRetryTimer !== undefined) {
      clearTimeout(this.streamRetryTimer)
      this.streamRetryTimer = undefined
    }
    if (this.streamAbort) {
      this.streamAbort.abort()
      this.streamAbort = undefined
    }
    this.streamBackoffMs = 0
  }

  private syncStream(): void {
    const tab = this.visible && !this.disposed && this.openStream
      ? this.tabs.get(this.selected ?? '')
      : undefined
    const desiredKey = tab?.target.sessionId
      ? keyOf(tab.target)
      : undefined
    if (desiredKey === this.streamKey && (this.streamAbort || this.streamRetryTimer !== undefined)) return
    this.stopStream()
    if (!desiredKey || !tab?.target.sessionId) return
    this.startStream(desiredKey, { ...tab.target, sessionId: tab.target.sessionId })
  }

  private startStream(key: string, target: SessionTarget): void {
    if (this.disposed || !this.openStream || !this.visible) return
    const myId = ++this.streamId
    this.streamKey = key
    const controller = new AbortController()
    this.streamAbort = controller
    const active = AbortSignal.any([controller.signal, this.lifetime.signal])
    const scheduleReconnect = () => {
      if (this.disposed || this.streamId !== myId || this.streamKey !== key || !this.visible) return
      this.streamAbort = undefined
      this.streamBackoffMs = this.streamBackoffMs ? Math.min(30_000, this.streamBackoffMs * 2) : 1_000
      this.streamRetryTimer = setTimeout(() => {
        this.streamRetryTimer = undefined
        if (!this.disposed && this.streamId === myId && this.streamKey === key && this.visible) {
          this.startStream(key, target)
        }
      }, this.streamBackoffMs)
    }
    void this.openStream(
      { scope: this.scope, args: target },
      frame => this.handleStreamFrame(key, myId, frame),
      active,
    ).then(scheduleReconnect, error => {
      if (isFatalStreamError(error)) {
        if (!this.disposed && this.streamId === myId && this.streamKey === key) {
          this.streamAbort = undefined
        }
        return
      }
      scheduleReconnect()
    })
  }

  private handleStreamFrame(key: string, id: number, frame: AgentStreamFrame): void {
    if (this.disposed || id !== this.streamId || this.streamKey !== key) return
    const tab = this.tabs.get(key)
    if (!tab) return
    if (frame.type === 'heartbeat') return
    this.streamBackoffMs = 0
    if (frame.type === 'snapshot') {
      const nextPage: History = {
        records: frame.records.slice(),
        nextCursor: frame.nextCursor,
        status: frame.status,
      }
      const first = nextPage.records[0]?.seq
      const old = tab.history
      if (old && first !== undefined && nextPage.nextCursor && old.records.some(row => row.seq === first)) {
        nextPage.records.unshift(...old.records.filter(row => row.seq < first))
        nextPage.nextCursor = old.nextCursor
      }
      if (nextPage.records.length > MAX_STREAM_RECORDS) {
        nextPage.records = nextPage.records.slice(nextPage.records.length - MAX_STREAM_RECORDS)
        const firstSeq = nextPage.records[0]?.seq
        const throughSeq = nextPage.nextCursor?.throughSeq ?? nextPage.records.at(-1)?.seq
        nextPage.nextCursor = firstSeq !== undefined && firstSeq > 0 && throughSeq !== undefined && throughSeq >= firstSeq
          ? { throughSeq, beforeSeq: firstSeq }
          : null
      }
      tab.streamEpoch = (tab.streamEpoch ?? 0) + 1
      tab.liveDelta = undefined
      tab.modelRetry = undefined
      tab.history = nextPage
      tab.error = false
      this.recordReply(key, nextPage)
      const job = this.watch.jobs.get(key)
      if (job) {
        job.status = frame.status
        job.offline = false
        job.confirmed = Date.now()
      }
      if (frame.status === 'failed' && tab.localQueue?.length) tab.queuePaused = true
      this.emit()
      if (frame.status === 'idle') void this.maybeDrainQueue(tab)
      return
    }
    if (frame.type === 'record') {
      const base: History = tab.history ?? { records: [], nextCursor: null, status: 'running' }
      const records = mergeStreamRecord(base.records, frame.record, MAX_STREAM_RECORDS)
      let nextCursor = base.nextCursor
      if (base.records.length > 0 && records.length > 0 && records[0]!.seq > base.records[0]!.seq) {
        const firstSeq = records[0]!.seq
        const throughSeq = nextCursor?.throughSeq ?? records.at(-1)!.seq
        nextCursor = firstSeq > 0 && throughSeq >= firstSeq ? { throughSeq, beforeSeq: firstSeq } : null
      }
      if (frame.record.type === 'assistant/message' || frame.record.type === 'turn/end') {
        tab.liveDelta = undefined
      }
      tab.streamEpoch = (tab.streamEpoch ?? 0) + 1
      tab.history = { ...base, records, nextCursor }
      tab.error = false
      this.recordReply(key, tab.history)
      this.emit()
      return
    }
    if (frame.type === 'delta') {
      tab.liveDelta = applyLiveDelta(tab.liveDelta, frame)
      this.emit()
      return
    }
    if (frame.type === 'status') {
      if (tab.history) tab.history = { ...tab.history, status: frame.status }
      if (frame.status === 'idle' || frame.status === 'failed') tab.liveDelta = undefined
      if (frame.status !== 'running') tab.modelRetry = undefined
      const job = this.watch.jobs.get(key)
      if (job) {
        job.status = frame.status
        job.offline = false
        job.confirmed = Date.now()
      }
      if (frame.status === 'failed' && tab.localQueue?.length) tab.queuePaused = true
      this.emit()
      if (frame.status === 'idle') void this.maybeDrainQueue(tab)
      return
    }
    if (frame.type === 'projection' && frame.key === 'title' && frame.value.trim()) {
      tab.title = frame.value.trim()
      this.emit()
      return
    }
    if (frame.type === 'interactions') {
      this.applyInteractions(tab, frame.items)
      this.emit()
      if (frame.items.length === 0) void this.maybeDrainQueue(tab)
      return
    }
    if (frame.type === 'queue') {
      tab.serverQueue = frame.items.slice()
      if (tab.queueBusy) {
        const ids = new Set(frame.items.map(item => item.id))
        const nextBusy: NonNullable<Tab['queueBusy']> = {}
        for (const [busyId, op] of Object.entries(tab.queueBusy)) {
          if (ids.has(busyId)) nextBusy[busyId] = op
        }
        tab.queueBusy = Object.keys(nextBusy).length ? nextBusy : undefined
      }
      this.emit()
      return
    }
    if (frame.type === 'usage') {
      tab.usage = {
        ...tab.usage,
        ...(frame.contextPressure !== undefined ? { contextPressure: frame.contextPressure } : {}),
        ...(frame.tokenUsage !== undefined ? { tokenUsage: frame.tokenUsage } : {}),
      }
      this.emit()
      return
    }
    if (frame.type === 'todos') {
      tab.todos = frame.items
      this.emit()
      return
    }
    if (frame.type === 'retry') {
      tab.modelRetry = frame.retry ?? undefined
      this.emit()
    }
  }

  private cancelPeek(key: string): void {
    this.peeks.get(key)?.abort()
    this.peeks.delete(key)
  }

  private mergeHistoryTail(old: History | undefined, page: History): History {
    // Keep earlier pages only when the fresh tail overlaps the loaded window.
    const first = page.records[0]?.seq
    if (old && first !== undefined && page.nextCursor && old.records.some(row => row.seq === first)) {
      return {
        ...page,
        records: [...old.records.filter(row => row.seq < first), ...page.records],
        nextCursor: old.nextCursor,
      }
    }
    return page
  }

  private async peek(target: SessionTarget): Promise<void> {
    const key = keyOf(target)
    const job = this.watch.jobs.get(key)
    const tab = this.tabs.get(key)
    const request = tab?.request
    if (!job || tab?.reading || this.peeks.has(key) || (this.streamKey === key && this.streamAbort)) return
    const pending = new AbortController()
    this.peeks.set(key, pending)
    try {
      const page = await this.call<History>('history', target, pending.signal)
      if (this.watch.jobs.get(key) !== job || job.offline
        || this.tabs.get(key) !== tab || tab?.request !== request) return
      this.recordReply(key, page)
      if (tab && this.viewing(key)) {
        tab.history = this.mergeHistoryTail(tab.history, page)
        tab.error = false
      }
      if (tab && page.status === 'failed' && tab.localQueue?.length) tab.queuePaused = true
      this.emit()
      if (tab && page.status === 'idle') void this.maybeDrainQueue(tab)
    } catch { /* Next successful snapshot will reconcile. */ }
    finally { if (this.peeks.get(key) === pending) this.peeks.delete(key) }
  }

  private recordReply(key: string, page: History): void {
    const seq = page.records.filter(hasVisibleAssistantReply).at(-1)?.seq
    const previous = this.replies.get(key)
    if (this.viewing(key)) this.unread.delete(key)
    else if (seq !== undefined && previous !== undefined && seq > previous) this.unread.add(key)
    this.replies.set(key, Math.max(previous ?? -1, seq ?? -1))
  }

  async read(tab: Tab, older = false): Promise<void> {
    if (older && !tab.history?.nextCursor) return
    tab.reading?.abort()
    const reader = new AbortController()
    tab.reading = reader
    const request = ++tab.request
    const streamEpoch = tab.streamEpoch ?? 0
    const key = keyOf(tab.target)
    this.cancelPeek(key)
    this.emit()
    const current = () => this.tabs.get(key) === tab && request === tab.request
    const supersededByStream = () => !older && (tab.streamEpoch ?? 0) !== streamEpoch
    try {
      const page = await this.call<History>(
        'history',
        {
          ...tab.target,
          ...(older ? { cursor: tab.history?.nextCursor, maxMessages: AGENT_HISTORY_OLDER_MESSAGES } : {}),
        },
        reader.signal,
      )
      if (!current() || supersededByStream()) return
      if (older && tab.history) {
        const merged = new Map<number, Line>()
        for (const row of page.records) merged.set(row.seq, row)
        for (const row of tab.history.records) merged.set(row.seq, row)
        page.records = [...merged.values()].sort((a, b) => a.seq - b.seq)
        page.status = tab.history.status
        tab.history = page
      } else {
        this.recordReply(key, page)
        tab.history = this.mergeHistoryTail(tab.history, page)
      }
      tab.error = false
      if (tab.history.status === 'failed' && tab.localQueue?.length) tab.queuePaused = true
    } catch { if (current() && !supersededByStream()) tab.error = true }
    finally { if (current()) tab.reading = undefined }
    this.emit()
    if (current() && tab.history?.status === 'idle') void this.maybeDrainQueue(tab)
  }

  get writing(): boolean {
    return [...this.tabs.values()].some(tab => tab.busy)
  }

  async native(target: Target): Promise<boolean> {
    if (this.disposed || this.writing) return false
    let reloaded = false
    await this.load('native', async () => {
      await this.call('open', targetOf(target))
      reloaded = true
      window.location.reload()
    })
    return reloaded
  }

  private async write(tab: Tab, route: 'create' | 'send' | 'interrupt'): Promise<Receipt> {
    const operationId = crypto.randomUUID()
    const readyUploads = route === 'send' ? (tab.uploads ?? []).filter(isReadyUpload) : []
    const readyImages = readyUploads.filter(u => !isWorkspaceFileUpload(u) && u.receiptId)
    const readyFiles = readyUploads.filter(u => isWorkspaceFileUpload(u) && u.remotePath)
    const composedMessage = route === 'send'
      ? formatWorkspaceFileRefs(readyFiles.map(f => ({ path: f.remotePath! })), tab.draft)
      : ''
    tab.action = route
    tab.receipt = { operationId, status: 'pending' }
    this.emit()
    try {
      const receipt = await this.call<Receipt>(route, { ...tab.target, operationId,
        ...(route === 'send' ? {
          message: composedMessage,
          ...(readyImages.length > 0 ? { attachments: readyImages.map(u => ({ receiptId: u.receiptId! })) } : {}),
        } : {}) })
      tab.receipt = this.verifiedReceipt(tab, operationId, receipt)
    } catch { tab.receipt = { operationId, status: 'unknown' } }
    return tab.receipt
  }

  private verifiedReceipt(tab: Tab, operationId: string, receipt: Receipt): Receipt {
    if (receipt.operationId !== operationId
      || (receipt.sessionId && tab.target.sessionId && receipt.sessionId !== tab.target.sessionId)
      || (tab.action === 'create' && receipt.status === 'accepted' && !receipt.sessionId)) {
      return { operationId, status: 'unknown' }
    }
    return receipt
  }

  private bind(tab: Tab, sessionId: string): Tab {
    const old = keyOf(tab.target)
    const target = { ...tab.target, sessionId }
    const key = keyOf(target)
    this.tabs.delete(old)
    const bound = this.tabs.get(key) ?? tab
    bound.target = target
    if (bound === tab) bound.title = sessionId
    this.tabs.set(key, bound)
    if (this.selected === old) this.selected = key
    this.replies.set(key, this.replies.get(key) ?? -1)
    this.follow(target, true)
    this.syncStream()
    return bound
  }

  private consumeSentUploads(tab: Tab): void {
    if (!tab.uploads) return
    const revoke = (url?: string) => {
      if (url && typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') URL.revokeObjectURL(url)
    }
    const remaining: PendingUpload[] = []
    for (const u of tab.uploads) {
      if (isReadyUpload(u)) revoke(u.previewUrl)
      else remaining.push(u)
    }
    tab.uploads = remaining.length ? remaining : undefined
  }

  async reconcile(tab: Tab): Promise<void> {
    if (this.disposed || this.loading.has('native') || tab.busy || !uncertain(tab.receipt) || !tab.receipt) return
    tab.busy = true
    this.emit()
    try {
      const { operationId } = tab.receipt
      const receipt = this.verifiedReceipt(tab, operationId, await this.call<Receipt>('receipt', { operationId }))
      tab.receipt = receipt
      const queuedIdx = tab.localQueue?.findIndex(entry => entry.operationId === operationId) ?? -1
      if (queuedIdx >= 0 && tab.localQueue) {
        const queuedItem = tab.localQueue[queuedIdx]!
        if (receipt.status === 'accepted') {
          this.revokeUploadList(tab, queuedItem.uploads, false)
          const next = tab.localQueue.slice(0, queuedIdx).concat(tab.localQueue.slice(queuedIdx + 1))
          tab.localQueue = next.length > 0 ? next : undefined
          if (!tab.localQueue) tab.queuePaused = false
        } else if (receipt.status === 'rejected') {
          queuedItem.unconfirmed = false
          queuedItem.error = receipt.reason || 'SEND_FAILED'
          queuedItem.operationId = crypto.randomUUID()
        }
      } else if (tab.action === 'queue_edit') {
        if (receipt.status === 'accepted') {
          tab.pendingQueueText = undefined
        } else if (receipt.status === 'rejected') {
          if (tab.pendingQueueText) this.restoreTextToDraft(tab, tab.pendingQueueText)
          tab.pendingQueueText = undefined
        }
      } else if (receipt.status === 'accepted' && tab.action === 'send') {
        tab.draft = ''
        this.consumeSentUploads(tab)
      }
      if (!tab.target.sessionId && receipt.status === 'accepted' && receipt.sessionId) {
        const bound = this.bind(tab, receipt.sessionId)
        if (bound !== tab) return
      }
      if (tab.target.sessionId) await this.read(tab)
      else await this.list(tab.target)
    } catch { tab.error = true }
    finally { tab.busy = false; this.emit() }
  }

  resetReceipt(tab: Tab): void {
    const key = keyOf(tab.target)
    if (this.disposed || this.tabs.get(key) !== tab || tab.busy || !uncertain(tab.receipt) || !tab.receipt) return
    const { operationId } = tab.receipt
    const action = tab.action
    tab.receipt = undefined
    const queuedItem = tab.localQueue?.find(entry => entry.operationId === operationId)
    if (queuedItem) {
      queuedItem.unconfirmed = false
      queuedItem.error = undefined
      queuedItem.operationId = crypto.randomUUID()
    } else if (action === 'queue_edit') {
      tab.pendingQueueText = undefined
    } else if (action === 'send') {
      tab.draft = ''
      this.consumeSentUploads(tab)
    }
    this.emit()
  }

  canSend(tab: Tab): boolean {
    const { target, history } = tab
    const uploads = tab.uploads ?? []
    const hasReadyUpload = uploads.some(isReadyUpload)
    const uploadBlocked = uploads.some(u => u.status === 'uploading' || u.status === 'unknown')
    const compactBlocked = tab.compaction !== undefined
      && (tab.compaction.status === 'submitting' || tab.compaction.status === 'accepted'
        || tab.compaction.status === 'running' || tab.compaction.status === 'unconfirmed')
    if (this.disposed || this.loading.has('native') || tab.busy || tab.reading || uncertain(tab.receipt)
      || uploadBlocked || compactBlocked
      || this.tabs.get(keyOf(target)) !== tab) return false
    if (!target.sessionId) return !!tab.draft.trim() && !this.errors.has(keyOf(target))
    if (!tab.draft.trim() && !hasReadyUpload) return false
    const job = this.watch.jobs.get(keyOf(target))
    if (!history || tab.error || job?.offline || job?.status === 'needs_user_input') return false
    return ['idle', 'running', 'failed'].includes(history.status)
  }

  private setQueueBusy(tab: Tab, itemId: string, op?: 'steer' | 'remove' | 'edit'): void {
    const next: NonNullable<Tab['queueBusy']> = { ...(tab.queueBusy ?? {}) }
    if (op) next[itemId] = op
    else delete next[itemId]
    tab.queueBusy = Object.keys(next).length ? next : undefined
  }

  enqueueLocal(tab: Tab): LocalQueuedItem | undefined {
    const key = keyOf(tab.target)
    if (this.disposed || !tab.target.sessionId || tab.target.backend === 'harness' || this.tabs.get(key) !== tab) {
      return undefined
    }
    const readyUploads = (tab.uploads ?? []).filter(isReadyUpload)
    if (!tab.draft.trim() && readyUploads.length === 0) return undefined
    const item: LocalQueuedItem = {
      id: crypto.randomUUID(),
      operationId: crypto.randomUUID(),
      text: tab.draft,
      ...(readyUploads.length > 0 ? { uploads: readyUploads } : {}),
    }
    tab.draft = ''
    if (tab.uploads) {
      const remaining = tab.uploads.filter(u => !isReadyUpload(u))
      tab.uploads = remaining.length ? remaining : undefined
    }
    tab.localQueue = [...(tab.localQueue ?? []), item]
    tab.queueError = undefined
    this.emit()
    return item
  }

  private restoreTextToDraft(tab: Tab, text: string): void {
    if (!text) return
    tab.draft = tab.draft.length > 0 ? `${tab.draft}\n\n${text}` : text
  }

  private async removeHarnessQueueItem(tab: Tab, itemId: string, busyOp: 'remove' | 'edit'): Promise<'accepted' | 'not_found' | 'failed'> {
    const key = keyOf(tab.target)
    if (tab.queueBusy?.[itemId]) return 'failed'
    this.setQueueBusy(tab, itemId, busyOp)
    tab.queueError = undefined
    this.emit()
    try {
      const res = await this.call<QueueActionResult>('queueAction', {
        ...tab.target,
        itemId,
        action: 'remove',
      })
      if (this.disposed || this.tabs.get(key) !== tab) return 'failed'
      if (res.status === 'rejected') {
        tab.queueError = res.reason || 'QUEUE_ACTION_FAILED'
        return 'failed'
      }
      tab.serverQueue = (tab.serverQueue ?? []).filter(item => item.id !== itemId)
      return res.status
    } catch {
      if (!this.disposed && this.tabs.get(key) === tab) tab.queueError = 'QUEUE_ACTION_FAILED'
      return 'failed'
    } finally {
      if (!this.disposed && this.tabs.get(key) === tab && busyOp === 'remove') {
        this.setQueueBusy(tab, itemId, undefined)
        this.emit()
      }
    }
  }

  async editQueueItem(tab: Tab, itemId: string, nextText: string): Promise<boolean> {
    const key = keyOf(tab.target)
    if (this.disposed || !tab.target.sessionId || this.tabs.get(key) !== tab) return false
    if (tab.target.backend === 'harness') {
      if (tab.busy || uncertain(tab.receipt) || this.loading.has('native')) return false
      const targetItem = tab.serverQueue?.find(item => item.id === itemId)
      if (!targetItem || tab.queueBusy?.[itemId] || (targetItem.attachmentCount ?? 0) > 0 || targetItem.truncated || !nextText.trim()) return false
      tab.busy = true
      try {
        const removed = await this.removeHarnessQueueItem(tab, itemId, 'edit')
        if (removed !== 'accepted' || this.disposed || this.tabs.get(key) !== tab) return false
        const sendOpId = crypto.randomUUID()
        try {
          const sent = this.verifiedReceipt(tab, sendOpId, await this.call<Receipt>('send', {
            ...tab.target,
            operationId: sendOpId,
            message: nextText,
          }))
          if (this.disposed || this.tabs.get(key) !== tab) return false
          if (sent.status !== 'accepted') {
            if (uncertain(sent)) {
              tab.action = 'queue_edit'
              tab.receipt = sent
              tab.pendingQueueText = nextText
            } else {
              this.restoreTextToDraft(tab, nextText)
            }
            tab.queueError = sent.reason || 'QUEUE_ACTION_FAILED'
            return false
          }
          void this.read(tab)
          return true
        } catch {
          if (!this.disposed && this.tabs.get(key) === tab) {
            tab.action = 'queue_edit'
            tab.receipt = { operationId: sendOpId, status: 'unknown' }
            tab.pendingQueueText = nextText
            tab.queueError = 'QUEUE_ACTION_FAILED'
          }
          return false
        }
      } finally {
        tab.busy = false
        if (!this.disposed && this.tabs.get(key) === tab) {
          this.setQueueBusy(tab, itemId, undefined)
          this.emit()
        }
      }
    }
    const item = tab.localQueue?.find(entry => entry.id === itemId)
    if (!item || item.sending || item.unconfirmed) return false
    if (!nextText.trim() && !(item.uploads && item.uploads.length > 0)) return false
    item.text = nextText
    item.error = undefined
    tab.queueError = undefined
    this.emit()
    return true
  }

  async removeQueueItem(tab: Tab, itemId: string): Promise<boolean> {
    const key = keyOf(tab.target)
    if (this.disposed || !tab.target.sessionId || this.tabs.get(key) !== tab) return false
    if (tab.target.backend === 'harness') {
      const removed = await this.removeHarnessQueueItem(tab, itemId, 'remove')
      return removed !== 'failed'
    }
    const list = tab.localQueue ?? []
    const idx = list.findIndex(entry => entry.id === itemId)
    if (idx < 0) return false
    const item = list[idx]!
    if (item.sending || item.unconfirmed) return false
    this.revokeUploadList(tab, item.uploads, true)
    const next = list.slice(0, idx).concat(list.slice(idx + 1))
    tab.localQueue = next.length > 0 ? next : undefined
    if (!tab.localQueue) {
      this.cancelQueueRetry(key)
      this.queueBusyRetries.delete(key)
      tab.queuePaused = false
      tab.queueError = undefined
    }
    this.emit()
    return true
  }

  async steerQueueItem(tab: Tab, itemId: string): Promise<boolean> {
    const key = keyOf(tab.target)
    if (this.disposed || !tab.target.sessionId || this.tabs.get(key) !== tab) return false
    if (tab.target.backend === 'harness') {
      if (tab.queueBusy?.[itemId]) return false
      this.setQueueBusy(tab, itemId, 'steer')
      tab.queueError = undefined
      this.emit()
      try {
        const res = await this.call<QueueActionResult>('queueAction', {
          ...tab.target,
          itemId,
          action: 'steer',
        })
        if (this.disposed || this.tabs.get(key) !== tab) return false
        if (res.status === 'rejected') {
          tab.queueError = res.reason || 'QUEUE_ACTION_FAILED'
          return false
        }
        tab.serverQueue = (tab.serverQueue ?? []).filter(item => item.id !== itemId)
        void this.read(tab)
        return res.status === 'accepted'
      } catch {
        if (!this.disposed && this.tabs.get(key) === tab) tab.queueError = 'QUEUE_ACTION_FAILED'
        return false
      } finally {
        if (!this.disposed && this.tabs.get(key) === tab) {
          this.setQueueBusy(tab, itemId, undefined)
          this.emit()
        }
      }
    }
    if (tab.target.backend !== 'codex') return false
    if (tab.busy || uncertain(tab.receipt) || this.loading.has('native')) return false
    const item = tab.localQueue?.find(entry => entry.id === itemId)
    if (!item || item.sending || item.unconfirmed) return false
    const readyUploads = (item.uploads ?? []).filter(isReadyUpload)
    const readyImages = readyUploads.filter(u => !isWorkspaceFileUpload(u) && u.receiptId)
    const readyFiles = readyUploads.filter(u => isWorkspaceFileUpload(u) && u.remotePath)
    const composedMessage = formatWorkspaceFileRefs(readyFiles.map(f => ({ path: f.remotePath! })), item.text)
    item.sending = true
    item.error = undefined
    tab.busy = true
    tab.action = 'send'
    tab.receipt = { operationId: item.operationId, status: 'pending' }
    tab.queueError = undefined
    this.emit()
    try {
      this.dispatched.add(key)
      const receipt = this.verifiedReceipt(tab, item.operationId, await this.call<Receipt>('steer', {
        ...tab.target,
        operationId: item.operationId,
        message: composedMessage,
        ...(readyImages.length > 0 ? { attachments: readyImages.map(u => ({ receiptId: u.receiptId! })) } : {}),
      }))
      if (this.disposed || this.tabs.get(key) !== tab) return false
      tab.receipt = receipt
      if (receipt.status === 'accepted') {
        this.revokeUploadList(tab, item.uploads, false)
        const next = (tab.localQueue ?? []).filter(entry => entry.id !== itemId)
        tab.localQueue = next.length > 0 ? next : undefined
        if (!tab.localQueue) tab.queuePaused = false
        this.follow({ ...tab.target, sessionId: tab.target.sessionId! }, true)
        void this.read(tab)
        return true
      }
      if (receipt.status === 'rejected') {
        this.dispatched.delete(key)
        item.sending = false
        item.operationId = crypto.randomUUID()
        item.error = receipt.reason || 'STEER_FAILED'
        tab.queueError = item.error
        return false
      }
      item.sending = false
      item.unconfirmed = true
      tab.queuePaused = true
      return false
    } catch {
      if (!this.disposed && this.tabs.get(key) === tab) {
        item.sending = false
        item.unconfirmed = true
        tab.receipt = { operationId: item.operationId, status: 'unknown' }
        tab.queuePaused = true
      }
      return false
    } finally {
      if (!this.disposed && this.tabs.get(key) === tab) {
        tab.busy = false
        this.emit()
      }
    }
  }

  async popLastQueueToDraft(tab: Tab): Promise<boolean> {
    const key = keyOf(tab.target)
    if (this.disposed || !tab.target.sessionId || this.tabs.get(key) !== tab) return false
    if (tab.draft.length > 0 || (tab.uploads && tab.uploads.length > 0) || tab.busy || uncertain(tab.receipt)) return false
    if (tab.target.backend === 'harness') {
      const candidates = tab.serverQueue ?? []
      const last = [...candidates].reverse().find(item => !(item.attachmentCount ?? 0) && !item.truncated && !tab.queueBusy?.[item.id])
      if (!last) return false
      tab.busy = true
      try {
        const removed = await this.removeHarnessQueueItem(tab, last.id, 'remove')
        if (removed !== 'accepted' || this.disposed || this.tabs.get(key) !== tab) return false
        if (tab.draft.length > 0 || (tab.uploads && tab.uploads.length > 0)) {
          // User started typing or attached a file while removing: re-enqueue instead of losing text.
          const requeueOpId = crypto.randomUUID()
          try {
            const requeued = this.verifiedReceipt(tab, requeueOpId, await this.call<Receipt>('send', {
              ...tab.target,
              operationId: requeueOpId,
              message: last.text,
            }))
            if (this.disposed || this.tabs.get(key) !== tab) return false
            if (requeued.status === 'accepted') {
              void this.read(tab)
            } else {
              if (uncertain(requeued)) {
                tab.action = 'queue_edit'
                tab.receipt = requeued
                tab.pendingQueueText = last.text
              } else {
                this.restoreTextToDraft(tab, last.text)
              }
              tab.queueError = requeued.reason || 'QUEUE_ACTION_FAILED'
            }
          } catch {
            if (!this.disposed && this.tabs.get(key) === tab) {
              tab.action = 'queue_edit'
              tab.receipt = { operationId: requeueOpId, status: 'unknown' }
              tab.pendingQueueText = last.text
              tab.queueError = 'QUEUE_ACTION_FAILED'
            }
          }
          return false
        }
        tab.draft = last.text
        return true
      } finally {
        tab.busy = false
        if (!this.disposed && this.tabs.get(key) === tab) this.emit()
      }
    }
    const list = tab.localQueue ?? []
    for (let i = list.length - 1; i >= 0; i--) {
      const item = list[i]!
      if (item.sending || item.unconfirmed) continue
      const next = list.slice(0, i).concat(list.slice(i + 1))
      tab.localQueue = next.length > 0 ? next : undefined
      if (!tab.localQueue) tab.queuePaused = false
      tab.draft = item.text
      if (item.uploads && item.uploads.length > 0) tab.uploads = item.uploads
      this.emit()
      return true
    }
    return false
  }

  resumeQueue(tab: Tab): void {
    const key = keyOf(tab.target)
    if (this.disposed || tab.target.backend === 'harness' || this.tabs.get(key) !== tab) return
    this.cancelQueueRetry(key)
    this.queueBusyRetries.delete(key)
    tab.queuePaused = false
    tab.queueError = undefined
    if (tab.localQueue) {
      for (const item of tab.localQueue) {
        if (!item.unconfirmed) item.error = undefined
      }
    }
    this.emit()
    void this.maybeDrainQueue(tab)
  }

  clearQueue(tab: Tab): void {
    const key = keyOf(tab.target)
    if (this.disposed || tab.target.backend === 'harness' || this.tabs.get(key) !== tab) return
    this.cancelQueueRetry(key)
    this.queueBusyRetries.delete(key)
    const list = tab.localQueue ?? []
    if (!list.length) return
    const remaining: LocalQueuedItem[] = []
    for (const item of list) {
      if (item.sending || item.unconfirmed) remaining.push(item)
      else this.revokeUploadList(tab, item.uploads, true)
    }
    tab.localQueue = remaining.length > 0 ? remaining : undefined
    if (!tab.localQueue) {
      tab.queuePaused = false
      tab.queueError = undefined
    }
    this.emit()
  }

  private async maybeDrainQueue(tab: Tab): Promise<void> {
    const key = keyOf(tab.target)
    if (this.disposed || this.tabs.get(key) !== tab || !tab.target.sessionId || tab.target.backend === 'harness') return
    if (tab.queuePaused || tab.busy || uncertain(tab.receipt) || this.loading.has('native')) return
    if (!tab.localQueue || tab.localQueue.length === 0) return
    if (tab.interactions && tab.interactions.length > 0) return
    const job = this.watch.jobs.get(key)
    const status = tab.history?.status
    if (status !== 'idle' || job?.offline || job?.status === 'needs_user_input') return
    const item = tab.localQueue[0]!
    if (item.sending || item.unconfirmed) return
    this.cancelQueueRetry(key)
    const readyUploads = (item.uploads ?? []).filter(isReadyUpload)
    const readyImages = readyUploads.filter(u => !isWorkspaceFileUpload(u) && u.receiptId)
    const readyFiles = readyUploads.filter(u => isWorkspaceFileUpload(u) && u.remotePath)
    const composedMessage = formatWorkspaceFileRefs(readyFiles.map(f => ({ path: f.remotePath! })), item.text)
    item.sending = true
    item.error = undefined
    tab.busy = true
    tab.action = 'send'
    tab.receipt = { operationId: item.operationId, status: 'pending' }
    tab.queueError = undefined
    this.emit()
    try {
      this.dispatched.add(key)
      const receipt = this.verifiedReceipt(tab, item.operationId, await this.call<Receipt>('send', {
        ...tab.target,
        operationId: item.operationId,
        message: composedMessage,
        ...(readyImages.length > 0 ? { attachments: readyImages.map(u => ({ receiptId: u.receiptId! })) } : {}),
      }))
      if (this.disposed || this.tabs.get(key) !== tab) return
      tab.receipt = receipt
      if (receipt.status === 'accepted') {
        this.queueBusyRetries.delete(key)
        this.revokeUploadList(tab, item.uploads, false)
        const next = (tab.localQueue ?? []).filter(entry => entry.id !== item.id)
        tab.localQueue = next.length > 0 ? next : undefined
        if (!tab.localQueue) tab.queuePaused = false
        if (tab.history) tab.history = { ...tab.history, status: 'running' }
        this.follow({ ...tab.target, sessionId: tab.target.sessionId! }, true)
        void this.read(tab)
      } else if (receipt.status === 'rejected') {
        this.dispatched.delete(key)
        item.sending = false
        item.operationId = crypto.randomUUID()
        if (receipt.reason === 'CODEX_SESSION_BUSY' || receipt.reason === 'ACP_SESSION_BUSY') {
          const attempt = (this.queueBusyRetries.get(key) ?? 0) + 1
          if (attempt <= 5) {
            this.queueBusyRetries.set(key, attempt)
            const timer = setTimeout(() => {
              this.queueRetryTimers.delete(key)
              if (!this.disposed && this.tabs.get(key) === tab) void this.maybeDrainQueue(tab)
            }, 1500)
            this.queueRetryTimers.set(key, timer)
          } else {
            this.queueBusyRetries.delete(key)
            item.error = receipt.reason
            tab.queueError = receipt.reason
            tab.queuePaused = true
          }
        } else {
          this.queueBusyRetries.delete(key)
          item.error = receipt.reason || 'SEND_FAILED'
          tab.queueError = item.error
          tab.queuePaused = true
        }
      } else {
        this.queueBusyRetries.delete(key)
        item.sending = false
        item.unconfirmed = true
        tab.queuePaused = true
      }
    } catch {
      if (!this.disposed && this.tabs.get(key) === tab) {
        this.queueBusyRetries.delete(key)
        item.sending = false
        item.unconfirmed = true
        tab.receipt = { operationId: item.operationId, status: 'unknown' }
        tab.queuePaused = true
      }
    } finally {
      if (!this.disposed && this.tabs.get(key) === tab) {
        tab.busy = false
        this.emit()
      }
    }
  }

  async dispatch(tab: Tab, interrupt = false): Promise<void> {
    if (this.disposed || this.loading.has('native') || this.tabs.get(keyOf(tab.target)) !== tab || tab.busy || uncertain(tab.receipt)) return
    if (!interrupt && !this.canSend(tab)) return
    if (interrupt && !tab.target.sessionId) return
    if (interrupt && tab.target.backend !== 'harness' && tab.localQueue && tab.localQueue.length > 0) {
      tab.queuePaused = true
    }
    if (!interrupt && tab.target.sessionId && tab.target.backend !== 'harness') {
      const key = keyOf(tab.target)
      const effectiveStatus = tab.history?.status ?? this.watch.jobs.get(key)?.status
      if (effectiveStatus === 'running' || (tab.localQueue && tab.localQueue.length > 0)) {
        const queued = this.enqueueLocal(tab)
        if (queued && effectiveStatus === 'idle' && !tab.queuePaused && !tab.localQueue?.[0]?.sending && !tab.localQueue?.[0]?.unconfirmed) {
          void this.maybeDrainQueue(tab)
        }
        return
      }
    }
    tab.busy = true
    try {
      if (!tab.target.sessionId) {
        const created = await this.write(tab, 'create')
        if (this.disposed || created.status !== 'accepted' || !created.sessionId) return
        if (this.bind(tab, created.sessionId) !== tab) return
      }
      const key = keyOf(tab.target)
      if (!interrupt) this.dispatched.add(key)
      const result = await this.write(tab, interrupt ? 'interrupt' : 'send')
      if (this.disposed) return
      if (result.status === 'rejected') this.dispatched.delete(key)
      if (result.status === 'accepted' && !interrupt) {
        tab.draft = ''
        this.consumeSentUploads(tab)
      }
      if ((!interrupt && result.status !== 'rejected') || this.watch.jobs.has(keyOf(tab.target))) {
        this.follow({ ...tab.target, sessionId: tab.target.sessionId! }, true)
      }
      await this.read(tab)
    } finally { tab.busy = false; this.emit() }
  }
}
