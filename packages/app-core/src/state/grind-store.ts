import { create } from 'zustand'
import { strings } from '../locales/i18n'
import { browseScope } from '../services/browse-memory'
import {
  assertGrindOk,
  buildGrindStudyModelPayload,
  countGrindPendingItems,
  extractGrindPayload,
  parseGrindActivity,
  parseGrindCourseNotes,
  parseGrindCourseState,
  parseGrindLabArt,
  parseGrindLectureEfforts,
  parseGrindLectureJots,
  parseGrindLectureState,
  parseGrindModelSettings,
  parseGrindPictureDataUri,
  parseGrindPictureSettings,
  parseGrindReadonlyMediaState,
  parseGrindRecall,
  parseGrindTopics,
  parseGrindVoiceState,
  submitGrindMutationOnce,
  uploadGrindMaterialChunked,
  verifyGrindCourseSessionJump,
  type GrindActivityItem,
  type GrindCourseNote,
  type GrindCourseState,
  type GrindLabArtSummary,
  type GrindLectureEffort,
  type GrindLectureJot,
  type GrindLectureState,
  type GrindModelSettings,
  type GrindPictureMode,
  type GrindPictureSettings,
  type GrindReadonlyMediaState,
  type GrindRecallState,
  type GrindTopicAction,
  type GrindTopicSummary,
  type GrindTransportLike,
  type GrindUploadProgress,
  type GrindVoiceState,
} from '../services/grind-catalog'
import type { RemoteSession } from '../types'
import { getConnectionGeneration, requireGrindClient, requireProxy, useAppStore } from './store'

export const GRIND_RECALL_ITEM_ID = '__recall__'

export interface GrindExportFile {
  readonly name: string
  readonly mime: string
  readonly bytes: Uint8Array
  readonly size: number
}

export interface GrindModelUpdateInput {
  readonly provider: string
  readonly model: string
  readonly reasoningEffort?: string | null
  readonly answerEffort?: string | null
}

interface GrindStoreState {
  scope: string
  topics: readonly GrindTopicSummary[]
  archivedTopics: readonly GrindTopicSummary[]
  recall?: GrindRecallState
  activity: readonly GrindActivityItem[]
  selectedItemId?: string
  courseState?: GrindCourseState
  courseNotes: readonly GrindCourseNote[]
  lectureState?: GrindLectureState
  lectureJots: readonly GrindLectureJot[]
  lectureEfforts: readonly GrindLectureEffort[]
  lectureLabArt?: GrindLabArtSummary
  modelSettings?: GrindModelSettings
  pictureSettings?: GrindPictureSettings
  voiceState?: GrindVoiceState
  hearState?: GrindReadonlyMediaState
  loading: boolean
  topicLoading: boolean
  settingsLoading: boolean
  busy: boolean
  uploadProgress?: GrindUploadProgress
  error?: string
  actionError?: string
  lastSyncedAt?: number
  pendingCount: number
  ensureScope: (scope: string) => void
  setSelectedItemId: (itemId?: string) => void
  clearErrors: () => void
  refreshOverview: (force?: boolean, signal?: AbortSignal) => Promise<void>
  loadTopic: (sessionId: string, signal?: AbortSignal) => Promise<void>
  loadLecture: (sessionId?: string, signal?: AbortSignal) => Promise<void>
  loadSettings: (signal?: AbortSignal) => Promise<void>
  loadPicture: (pick: string, sessionId?: string, signal?: AbortSignal) => Promise<string | undefined>
  createTopic: (payload: Record<string, unknown>, signal?: AbortSignal) => Promise<{ ok: boolean; topicId?: string }>
  performTopicAction: (action: GrindTopicAction, sessionId: string, extra?: Record<string, unknown>, signal?: AbortSignal) => Promise<boolean>
  submitRecall: (payload: Record<string, unknown>, signal?: AbortSignal) => Promise<boolean>
  performCourseAction: (subpath: string, payload?: Record<string, unknown>, signal?: AbortSignal) => Promise<boolean>
  performApiAction: (subpath: string, payload?: Record<string, unknown>, signal?: AbortSignal) => Promise<boolean>
  performLectureAction: (subpath: string, payload?: Record<string, unknown>, signal?: AbortSignal) => Promise<boolean>
  updateModelSettings: (own: GrindModelUpdateInput | null, signal?: AbortSignal) => Promise<boolean>
  updatePictureMode: (mode: GrindPictureMode, signal?: AbortSignal) => Promise<boolean>
  openCourseSession: (sessionId: string, onSwitchToAgent: () => void, signal?: AbortSignal) => Promise<boolean>
  uploadMaterial: (params: {
    readonly name: string
    readonly bytes: Uint8Array
    readonly mime?: string
    readonly target?: 'book/add' | 'book/photos'
    readonly sessionId?: string
  }) => Promise<boolean>
  cancelUpload: () => void
  exportCourse: (sessionId: string, signal?: AbortSignal) => Promise<GrindExportFile | undefined>
  exportLessonHtml: (key: string, cover?: boolean, signal?: AbortSignal) => Promise<GrindExportFile | undefined>
  exportNotesHtml: (key: string, look: string, points?: string[], signal?: AbortSignal) => Promise<GrindExportFile | undefined>
  handleProjectionUpdate: (kind: 'wblecture' | 'dtutor') => void
  startPolling: (owner: symbol) => void
  stopPolling: (owner: symbol) => void
}

let overviewRevision = 0
let topicRevision = 0
let lectureRevision = 0
let settingsRevision = 0
let mutationLocked = false
let activeUploadController: AbortController | undefined
const pollOwners = new Set<symbol>()
let pollTimer: ReturnType<typeof setInterval> | undefined
const POLL_INTERVAL_MS = 20_000

function getClient(): { value?: GrindTransportLike; error?: string } {
  try {
    return { value: requireGrindClient() }
  } catch (cause) {
    return { error: cause instanceof Error ? cause.message : strings.extensions.statusHostAuthRequired }
  }
}

function currentScope(): string {
  return browseScope(useAppStore.getState())
}

function resolveActiveHarnessWorkspaceId(): string | undefined {
  const app = useAppStore.getState()
  const selected = app.selectedSession
  if (selected !== undefined && (selected.backend === undefined || selected.backend === 'harness')) {
    const matched = app.workspaces.find(
      w => (w.backend === undefined || w.backend === 'harness')
        && (w.sessionIds.includes(selected.sessionId) || (selected.cwd !== undefined && w.path === selected.cwd)),
    )
    if (matched !== undefined) return matched.workspaceId
  }
  const harnessWorkspace = app.workspaces.find(w => w.backend === undefined || w.backend === 'harness')
  return harnessWorkspace?.workspaceId
}

function isStale(generation: number, scope: string, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true
  const app = useAppStore.getState()
  return app.connection.phase !== 'connected'
    || getConnectionGeneration() !== generation
    || browseScope(app) !== scope
}

function recomputePendingCount(state: Pick<GrindStoreState, 'recall' | 'topics' | 'courseState'>): number {
  return countGrindPendingItems({
    recall: state.recall,
    topics: state.topics,
    courseState: state.courseState,
  })
}

function extractHtmlString(payload: unknown): string | undefined {
  if (typeof payload === 'string' && payload.length > 0) return payload
  if (typeof payload === 'object' && payload !== null) {
    const rec = payload as Record<string, unknown>
    if (typeof rec.html === 'string' && rec.html.length > 0) return rec.html
    if (typeof rec.text === 'string' && rec.text.length > 0) return rec.text
    if (typeof rec.content === 'string' && rec.content.length > 0) return rec.content
  }
  return undefined
}

export const useGrindStore = create<GrindStoreState>((set, get) => ({
  scope: '',
  topics: [],
  archivedTopics: [],
  recall: undefined,
  activity: [],
  selectedItemId: undefined,
  courseState: undefined,
  courseNotes: [],
  lectureState: undefined,
  lectureJots: [],
  lectureEfforts: [],
  lectureLabArt: undefined,
  modelSettings: undefined,
  pictureSettings: undefined,
  voiceState: undefined,
  hearState: undefined,
  loading: false,
  topicLoading: false,
  settingsLoading: false,
  busy: false,
  uploadProgress: undefined,
  error: undefined,
  actionError: undefined,
  lastSyncedAt: undefined,
  pendingCount: 0,

  ensureScope(scope) {
    if (get().scope === scope) return
    ++overviewRevision
    ++topicRevision
    ++lectureRevision
    ++settingsRevision
    activeUploadController?.abort()
    activeUploadController = undefined
    set({
      scope,
      topics: [],
      archivedTopics: [],
      recall: undefined,
      activity: [],
      selectedItemId: undefined,
      courseState: undefined,
      courseNotes: [],
      lectureState: undefined,
      lectureJots: [],
      lectureEfforts: [],
      lectureLabArt: undefined,
      modelSettings: undefined,
      pictureSettings: undefined,
      voiceState: undefined,
      hearState: undefined,
      loading: false,
      topicLoading: false,
      settingsLoading: false,
      busy: false,
      uploadProgress: undefined,
      error: undefined,
      actionError: undefined,
      lastSyncedAt: undefined,
      pendingCount: 0,
    })
  },

  setSelectedItemId(itemId) {
    set({ selectedItemId: itemId, actionError: undefined })
    if (itemId !== undefined && itemId !== GRIND_RECALL_ITEM_ID) {
      void get().loadTopic(itemId)
    }
  },

  clearErrors() {
    set({ error: undefined, actionError: undefined })
  },

  async refreshOverview(force = false, signal?: AbortSignal) {
    const scope = currentScope()
    get().ensureScope(scope)
    if (!force && get().loading) return
    const { value: client, error } = getClient()
    if (!client) {
      set({ error, loading: false })
      return
    }
    const gen = getConnectionGeneration()
    const rev = ++overviewRevision
    set({ loading: true, error: undefined })
    try {
      const [topicsRes, recallRes, activityRes] = await Promise.allSettled([
        client.get('/diagnostic-tutor/study/topics', undefined, signal),
        client.get('/diagnostic-tutor/study/recall', undefined, signal),
        client.get('/diagnostic-tutor/study/activity', undefined, signal),
      ])
      if (rev !== overviewRevision || isStale(gen, scope, signal)) return

      const nextTopics = topicsRes.status === 'fulfilled'
        ? parseGrindTopics(assertGrindOk(topicsRes.value))
        : { active: get().topics, archived: get().archivedTopics }
      const nextRecall = recallRes.status === 'fulfilled'
        ? parseGrindRecall(assertGrindOk(recallRes.value))
        : get().recall
      const nextActivity = activityRes.status === 'fulfilled'
        ? parseGrindActivity(assertGrindOk(activityRes.value))
        : get().activity

      const firstError = topicsRes.status === 'rejected'
        ? topicsRes.reason
        : recallRes.status === 'rejected'
          ? recallRes.reason
          : undefined

      const pendingCount = countGrindPendingItems({
        recall: nextRecall,
        topics: nextTopics.active,
        courseState: get().courseState,
      })

      set({
        topics: nextTopics.active,
        archivedTopics: nextTopics.archived,
        recall: nextRecall,
        activity: nextActivity,
        loading: false,
        lastSyncedAt: Date.now(),
        pendingCount,
        error: firstError instanceof Error ? firstError.message : undefined,
      })
    } catch (cause) {
      if (rev !== overviewRevision || isStale(gen, scope, signal)) return
      set({
        loading: false,
        error: cause instanceof Error ? cause.message : strings.common.unavailable,
      })
    }
  },

  async loadTopic(sessionId, signal) {
    const scope = currentScope()
    get().ensureScope(scope)
    const { value: client, error } = getClient()
    if (!client) {
      set({ error, topicLoading: false })
      return
    }
    const gen = getConnectionGeneration()
    const rev = ++topicRevision
    set({ topicLoading: true, actionError: undefined })
    try {
      const query = { sessionId }
      const [stateRes, notesRes] = await Promise.allSettled([
        client.get('/diagnostic-tutor/course/state', query, signal),
        client.get('/diagnostic-tutor/course/notes', query, signal),
      ])
      if (rev !== topicRevision || isStale(gen, scope, signal)) return

      const courseState = stateRes.status === 'fulfilled'
        ? parseGrindCourseState(assertGrindOk(stateRes.value), sessionId)
        : undefined
      const courseNotes = notesRes.status === 'fulfilled'
        ? parseGrindCourseNotes(assertGrindOk(notesRes.value))
        : []

      const nextPending = countGrindPendingItems({
        recall: get().recall,
        topics: get().topics,
        courseState,
      })

      set({
        courseState,
        courseNotes,
        topicLoading: false,
        pendingCount: nextPending,
        error: stateRes.status === 'rejected'
          ? (stateRes.reason instanceof Error ? stateRes.reason.message : strings.common.unavailable)
          : undefined,
      })

      if (courseState?.lectureActive) {
        void get().loadLecture(sessionId, signal)
      }
    } catch (cause) {
      if (rev !== topicRevision || isStale(gen, scope, signal)) return
      set({
        topicLoading: false,
        error: cause instanceof Error ? cause.message : strings.common.unavailable,
      })
    }
  },

  async loadLecture(sessionId, signal) {
    const scope = currentScope()
    const { value: client } = getClient()
    if (!client) return
    const gen = getConnectionGeneration()
    const rev = ++lectureRevision
    const targetSessionId = sessionId ?? get().selectedItemId
    const query = targetSessionId && targetSessionId !== GRIND_RECALL_ITEM_ID
      ? { sessionId: targetSessionId }
      : undefined
    try {
      const [stateRes, jotsRes, effortsRes, labArtRes] = await Promise.allSettled([
        client.get('/diagnostic-tutor/lecture/state', query, signal),
        client.get('/diagnostic-tutor/lecture/jots', query, signal),
        client.get('/diagnostic-tutor/lecture/efforts', query, signal),
        client.get('/diagnostic-tutor/lecture/lab-art', query, signal),
      ])
      if (rev !== lectureRevision || isStale(gen, scope, signal)) return
      const lectureState = stateRes.status === 'fulfilled'
        ? parseGrindLectureState(assertGrindOk(stateRes.value))
        : get().lectureState
      const lectureJots = jotsRes.status === 'fulfilled'
        ? parseGrindLectureJots(assertGrindOk(jotsRes.value))
        : get().lectureJots
      const lectureEfforts = effortsRes.status === 'fulfilled'
        ? parseGrindLectureEfforts(assertGrindOk(effortsRes.value))
        : get().lectureEfforts
      const lectureLabArt = labArtRes.status === 'fulfilled'
        ? parseGrindLabArt(assertGrindOk(labArtRes.value))
        : get().lectureLabArt
      set({ lectureState, lectureJots, lectureEfforts, lectureLabArt })
    } catch {
      // Non-fatal: keep previous lecture snapshot
    }
  },

  async loadSettings(signal) {
    const scope = currentScope()
    get().ensureScope(scope)
    const { value: client, error } = getClient()
    if (!client) {
      set({ error, settingsLoading: false })
      return
    }
    const gen = getConnectionGeneration()
    const rev = ++settingsRevision
    set({ settingsLoading: true, actionError: undefined })
    try {
      const [modelRes, choicesRes, picRes, voiceRes, hearRes] = await Promise.allSettled([
        client.get('/diagnostic-tutor/study/model', undefined, signal),
        client.get('/diagnostic-tutor/study/model/choices', undefined, signal),
        client.get('/diagnostic-tutor/picture/settings', undefined, signal),
        client.get('/diagnostic-tutor/voice/state', undefined, signal),
        client.get('/diagnostic-tutor/hear/state', undefined, signal),
      ])
      if (rev !== settingsRevision || isStale(gen, scope, signal)) return
      const modelPayload = modelRes.status === 'fulfilled' ? assertGrindOk(modelRes.value) : undefined
      const choicesPayload = choicesRes.status === 'fulfilled' ? assertGrindOk(choicesRes.value) : undefined
      const modelSettings = modelPayload !== undefined || choicesPayload !== undefined
        ? parseGrindModelSettings(modelPayload, choicesPayload)
        : get().modelSettings
      const pictureSettings = picRes.status === 'fulfilled'
        ? parseGrindPictureSettings(assertGrindOk(picRes.value))
        : get().pictureSettings
      const voiceState = voiceRes.status === 'fulfilled'
        ? parseGrindVoiceState(assertGrindOk(voiceRes.value))
        : get().voiceState
      const hearState = hearRes.status === 'fulfilled'
        ? parseGrindReadonlyMediaState(assertGrindOk(hearRes.value))
        : get().hearState
      set({
        modelSettings,
        pictureSettings,
        voiceState,
        hearState,
        settingsLoading: false,
      })
    } catch (cause) {
      if (rev !== settingsRevision || isStale(gen, scope, signal)) return
      set({
        settingsLoading: false,
        actionError: cause instanceof Error ? cause.message : strings.common.unavailable,
      })
    }
  },

  async loadPicture(pick, sessionId, signal) {
    const { value: client } = getClient()
    if (!client) return undefined
    try {
      const query: Record<string, string> = { pick }
      if (sessionId !== undefined && sessionId.length > 0) query.sessionId = sessionId
      const res = await client.get('/diagnostic-tutor/picture/one', query, signal)
      return parseGrindPictureDataUri(res)
    } catch {
      return undefined
    }
  },

  async createTopic(payload, signal) {
    if (mutationLocked) return { ok: false }
    const { value: client, error } = getClient()
    if (!client) {
      set({ actionError: error })
      return { ok: false }
    }
    const workspaceId = typeof payload.workspaceId === 'string' && payload.workspaceId.length > 0
      ? payload.workspaceId
      : resolveActiveHarnessWorkspaceId()
    const body: Record<string, unknown> = {
      ...payload,
      ...(workspaceId !== undefined ? { workspaceId } : {}),
    }
    mutationLocked = true
    set({ busy: true, actionError: undefined })
    try {
      const data = await submitGrindMutationOnce(client, '/diagnostic-tutor/study/room', body, undefined, signal)
      const rec = typeof data === 'object' && data !== null ? (data as Record<string, unknown>) : undefined
      const topicId = typeof rec?.sessionId === 'string'
        ? rec.sessionId
        : typeof rec?.id === 'string'
          ? rec.id
          : typeof rec?.topicId === 'string'
            ? rec.topicId
            : undefined
      set({ busy: false })
      await get().refreshOverview(true, signal)
      if (topicId !== undefined) {
        get().setSelectedItemId(topicId)
      }
      return { ok: true, topicId }
    } catch (cause) {
      set({ busy: false, actionError: cause instanceof Error ? cause.message : strings.common.unavailable })
      return { ok: false }
    } finally {
      mutationLocked = false
    }
  },

  async performTopicAction(action, sessionId, extra, signal) {
    if (mutationLocked) return false
    const { value: client, error } = getClient()
    if (!client) {
      set({ actionError: error })
      return false
    }
    const body: Record<string, unknown> = action === 'remove' || action === 'restore'
      ? { sessionId }
      : { sessionId, ...(extra ?? {}) }
    mutationLocked = true
    set({ busy: true, actionError: undefined })
    try {
      await submitGrindMutationOnce(client, `/diagnostic-tutor/study/${action}`, body, undefined, signal)
      set({ busy: false })
      await get().refreshOverview(true, signal)
      return true
    } catch (cause) {
      set({ busy: false, actionError: cause instanceof Error ? cause.message : strings.common.unavailable })
      return false
    } finally {
      mutationLocked = false
    }
  },

  async submitRecall(payload, signal) {
    if (mutationLocked) return false
    const { value: client, error } = getClient()
    if (!client) {
      set({ actionError: error })
      return false
    }
    mutationLocked = true
    set({ busy: true, actionError: undefined })
    try {
      await submitGrindMutationOnce(client, '/diagnostic-tutor/study/recall', payload, undefined, signal)
      set({ busy: false })
      await get().refreshOverview(true, signal)
      return true
    } catch (cause) {
      set({ busy: false, actionError: cause instanceof Error ? cause.message : strings.common.unavailable })
      return false
    } finally {
      mutationLocked = false
    }
  },

  async performCourseAction(subpath, payload, signal) {
    if (mutationLocked) return false
    const { value: client, error } = getClient()
    if (!client) {
      set({ actionError: error })
      return false
    }
    const sessionId = get().selectedItemId
    const body = sessionId && sessionId !== GRIND_RECALL_ITEM_ID
      ? { sessionId, ...(payload ?? {}) }
      : (payload ?? {})
    mutationLocked = true
    set({ busy: true, actionError: undefined })
    try {
      const response = await submitGrindMutationOnce(client, `/diagnostic-tutor/course/${subpath}`, body, undefined, signal)
      if (sessionId && sessionId !== GRIND_RECALL_ITEM_ID && typeof response === 'object' && response !== null) {
        const parsed = parseGrindCourseState(response, sessionId)
        set(state => ({
          courseState: parsed.stage !== 'unknown' ? parsed : state.courseState,
          pendingCount: recomputePendingCount({ ...state, courseState: parsed.stage !== 'unknown' ? parsed : state.courseState }),
        }))
      }
      set({ busy: false })
      if (sessionId && sessionId !== GRIND_RECALL_ITEM_ID) {
        await get().loadTopic(sessionId, signal)
      }
      return true
    } catch (cause) {
      set({ busy: false, actionError: cause instanceof Error ? cause.message : strings.common.unavailable })
      return false
    } finally {
      mutationLocked = false
    }
  },

  async performApiAction(subpath, payload, signal) {
    if (mutationLocked) return false
    const { value: client, error } = getClient()
    if (!client) {
      set({ actionError: error })
      return false
    }
    const sessionId = get().selectedItemId
    const body = sessionId && sessionId !== GRIND_RECALL_ITEM_ID
      ? { sessionId, ...(payload ?? {}) }
      : (payload ?? {})
    mutationLocked = true
    set({ busy: true, actionError: undefined })
    try {
      await submitGrindMutationOnce(client, `/diagnostic-tutor/api/${subpath}`, body, undefined, signal)
      set({ busy: false })
      if (sessionId && sessionId !== GRIND_RECALL_ITEM_ID) {
        await get().loadTopic(sessionId, signal)
      }
      return true
    } catch (cause) {
      set({ busy: false, actionError: cause instanceof Error ? cause.message : strings.common.unavailable })
      return false
    } finally {
      mutationLocked = false
    }
  },

  async performLectureAction(subpath, payload, signal) {
    if (mutationLocked) return false
    const { value: client, error } = getClient()
    if (!client) {
      set({ actionError: error })
      return false
    }
    const sessionId = get().selectedItemId
    const body = sessionId && sessionId !== GRIND_RECALL_ITEM_ID
      ? { sessionId, ...(payload ?? {}) }
      : (payload ?? {})
    mutationLocked = true
    set({ busy: true, actionError: undefined })
    try {
      await submitGrindMutationOnce(client, `/diagnostic-tutor/lecture/${subpath}`, body, undefined, signal)
      set({ busy: false })
      await get().loadLecture(sessionId, signal)
      return true
    } catch (cause) {
      set({ busy: false, actionError: cause instanceof Error ? cause.message : strings.common.unavailable })
      return false
    } finally {
      mutationLocked = false
    }
  },

  async updateModelSettings(own, signal) {
    if (mutationLocked) return false
    const { value: client, error } = getClient()
    if (!client) {
      set({ actionError: error })
      return false
    }
    mutationLocked = true
    set({ busy: true, actionError: undefined })
    try {
      await submitGrindMutationOnce(
        client,
        '/diagnostic-tutor/study/model',
        buildGrindStudyModelPayload(own),
        undefined,
        signal,
      )
      set({ busy: false })
      await get().loadSettings(signal)
      return true
    } catch (cause) {
      set({ busy: false, actionError: cause instanceof Error ? cause.message : strings.common.unavailable })
      return false
    } finally {
      mutationLocked = false
    }
  },

  async updatePictureMode(mode, signal) {
    if (mutationLocked) return false
    const { value: client, error } = getClient()
    if (!client) {
      set({ actionError: error })
      return false
    }
    mutationLocked = true
    set({ busy: true, actionError: undefined })
    try {
      await submitGrindMutationOnce(client, `/diagnostic-tutor/picture/${mode}`, {}, undefined, signal)
      set({ busy: false, pictureSettings: { mode } })
      return true
    } catch (cause) {
      set({ busy: false, actionError: cause instanceof Error ? cause.message : strings.common.unavailable })
      return false
    } finally {
      mutationLocked = false
    }
  },

  async openCourseSession(sessionId, onSwitchToAgent, signal) {
    const app = useAppStore.getState()
    const expectedHostId = app.selectedDevice?.deviceId
    if (app.connection.phase !== 'connected' || expectedHostId === undefined) {
      set({ actionError: strings.grind.courseSessionHostMismatch })
      return false
    }
    const { value: client, error } = getClient()
    if (!client) {
      set({ actionError: error })
      return false
    }
    const generation = getConnectionGeneration()
    set({ busy: true, actionError: undefined })
    try {
      const result = await verifyGrindCourseSessionJump({
        sessionId,
        expectedHostId,
        getCurrentHostId: () => {
          const cur = useAppStore.getState()
          if (cur.connection.phase !== 'connected' || getConnectionGeneration() !== generation) return undefined
          return cur.selectedDevice?.deviceId
        },
        client,
        listSessions: async () => await requireProxy().sessionList(),
        archivedSessionIds: app.archivedSessionIds,
        signal,
      })
      set({ busy: false })
      if (!result.ok) {
        const message = result.reason === 'host-changed'
          ? strings.grind.courseSessionHostMismatch
          : result.reason === 'topic-deleted' || result.reason === 'session-missing-or-archived'
            ? strings.grind.courseSessionUnavailable
            : strings.grind.courseSessionNotFound
        if (result.reason !== 'aborted') {
          set({ actionError: message })
        }
        return false
      }
      const existing = useAppStore.getState().sessions.find(s => s.sessionId === sessionId)
      const targetSession: RemoteSession = existing ?? {
        ...result.session,
        backend: 'harness',
      }
      onSwitchToAgent()
      await useAppStore.getState().openSession(targetSession)
      return true
    } catch (cause) {
      set({
        busy: false,
        actionError: cause instanceof Error ? cause.message : strings.grind.courseSessionUnavailable,
      })
      return false
    }
  },

  async uploadMaterial(params) {
    if (mutationLocked || activeUploadController !== undefined) return false
    const { value: client, error } = getClient()
    if (!client) {
      set({ actionError: error })
      return false
    }
    const controller = new AbortController()
    activeUploadController = controller
    mutationLocked = true
    set({
      busy: true,
      actionError: undefined,
      uploadProgress: {
        name: params.name,
        sentChunks: 0,
        totalChunks: Math.max(1, Math.ceil(params.bytes.byteLength / (768 * 1024))),
        sentBytes: 0,
        totalBytes: params.bytes.byteLength,
      },
    })
    try {
      await uploadGrindMaterialChunked({
        client,
        name: params.name,
        bytes: params.bytes,
        mime: params.mime,
        target: params.target,
        sessionId: params.sessionId,
        signal: controller.signal,
        onProgress: progress => set({ uploadProgress: progress }),
      })
      set({ busy: false, uploadProgress: undefined })
      await get().refreshOverview(true)
      return true
    } catch (cause) {
      const cancelled = controller.signal.aborted
      set({
        busy: false,
        uploadProgress: undefined,
        actionError: cancelled
          ? strings.grind.uploadCancelled
          : (cause instanceof Error ? cause.message : strings.grind.uploadFailed),
      })
      return false
    } finally {
      if (activeUploadController === controller) {
        activeUploadController = undefined
      }
      mutationLocked = false
    }
  },

  cancelUpload() {
    if (activeUploadController !== undefined) {
      activeUploadController.abort()
      activeUploadController = undefined
    }
  },

  async exportCourse(sessionId, signal) {
    const { value: client, error } = getClient()
    if (!client) {
      set({ actionError: error })
      return undefined
    }
    set({ busy: true, actionError: undefined })
    try {
      const res = await client.post('/diagnostic-tutor/course/share', { sessionId }, undefined, signal)
      const payload = assertGrindOk(res, strings.grind.exportFailed)
      const jsonText = typeof payload === 'string' ? payload : JSON.stringify(payload, null, 2)
      const bytes = new TextEncoder().encode(jsonText)
      set({ busy: false })
      return {
        name: `grind-course-${sessionId}.json`,
        mime: 'application/json',
        bytes,
        size: bytes.byteLength,
      }
    } catch (cause) {
      set({ busy: false, actionError: cause instanceof Error ? cause.message : strings.grind.exportFailed })
      return undefined
    }
  },

  async exportLessonHtml(key, cover, signal) {
    const { value: client, error } = getClient()
    if (!client) {
      set({ actionError: error })
      return undefined
    }
    set({ busy: true, actionError: undefined })
    try {
      const body: Record<string, unknown> = {
        key,
        ...(cover === undefined ? {} : { cover }),
      }
      const res = await client.post('/diagnostic-tutor/share/lesson', body, undefined, signal)
      assertGrindOk(res, strings.grind.exportFailed)
      const html = extractHtmlString(extractGrindPayload(res))
      if (html === undefined) {
        throw new Error(strings.grind.exportFailed)
      }
      const bytes = new TextEncoder().encode(html)
      set({ busy: false })
      return {
        name: `grind-lesson-${key}.html`,
        mime: 'text/html',
        bytes,
        size: bytes.byteLength,
      }
    } catch (cause) {
      set({ busy: false, actionError: cause instanceof Error ? cause.message : strings.grind.exportFailed })
      return undefined
    }
  },

  async exportNotesHtml(key, look, points, signal) {
    const { value: client, error } = getClient()
    if (!client) {
      set({ actionError: error })
      return undefined
    }
    set({ busy: true, actionError: undefined })
    try {
      const body: Record<string, unknown> = {
        key,
        look,
        ...(points === undefined ? {} : { points }),
      }
      const res = await client.post('/diagnostic-tutor/share/notes', body, undefined, signal)
      assertGrindOk(res, strings.grind.exportFailed)
      const html = extractHtmlString(extractGrindPayload(res))
      if (html === undefined) {
        throw new Error(strings.grind.exportFailed)
      }
      const bytes = new TextEncoder().encode(html)
      set({ busy: false })
      return {
        name: `grind-notes-${key}.html`,
        mime: 'text/html',
        bytes,
        size: bytes.byteLength,
      }
    } catch (cause) {
      set({ busy: false, actionError: cause instanceof Error ? cause.message : strings.grind.exportFailed })
      return undefined
    }
  },

  handleProjectionUpdate(kind) {
    const app = useAppStore.getState()
    if (app.connection.phase !== 'connected' || !app.hostGrindPluginSupported) return
    const selected = get().selectedItemId
    if (kind === 'wblecture') {
      void get().loadLecture(selected)
    } else {
      void get().refreshOverview(true)
      if (selected !== undefined && selected !== GRIND_RECALL_ITEM_ID) {
        void get().loadTopic(selected)
      }
    }
  },

  startPolling(owner) {
    pollOwners.add(owner)
    if (pollTimer !== undefined) return
    pollTimer = setInterval(() => {
      const app = useAppStore.getState()
      if (app.connection.phase !== 'connected' || !app.hostGrindPluginSupported) return
      void get().refreshOverview(false)
      const selected = get().selectedItemId
      if (selected !== undefined && selected !== GRIND_RECALL_ITEM_ID) {
        if (get().lectureState?.active) {
          void get().loadLecture(selected)
        }
      }
    }, POLL_INTERVAL_MS)
  },

  stopPolling(owner) {
    pollOwners.delete(owner)
    if (pollOwners.size === 0 && pollTimer !== undefined) {
      clearInterval(pollTimer)
      pollTimer = undefined
    }
  },
}))
