import { isAcpManagedBackend } from '../lib/workspace-key'
import { chatImageAttachmentReference, createChatImageLoader } from '../services/chat-image-loader'
import { connectionLog } from '../services/connection-log'
import { cursorNativeId, foldAcpHistory, readAcpHistory } from '../services/cursor'
import { loadWorkspacePreview } from '../services/workspace-file-preview'
import type { ChatImage, RemoteSession } from '../types'
import { create } from 'zustand'
import { getActiveLanguage } from '../locales/i18n'
import { DEFAULT_CHAT_APPEARANCE } from '../ui/theme'
import { createAccountActions } from './account-actions'
import { AccountEffects } from './account-effects'
import { reconcileCodexSessionIfNeeded } from './codex-reconcile'
import { createConnectionActions } from './connection-actions'
import { createPreferenceActions } from './preference-actions'
import { createPromptActions } from './prompt-actions'
import { hasPendingHarnessCommand } from './prompt-dispatch'
import { createScheduleActions } from './schedule-actions'
import { ACP_PAGE_SIZE, acpClientForBackend, createSessionActions, hasAcpBackendFor } from './session-actions'
import { createSessionEventActions } from './session-event-actions'
import { SessionRuntime } from './session-runtime'
import type { AppState } from './store-state'
import { disconnected } from './store-state'
import { createWorkspaceActions } from './workspace-actions'

const accountEffects = new AccountEffects()
const runtime: SessionRuntime = new SessionRuntime({
  get: (): AppState => useAppStore.getState(),
  set: partial => useAppStore.setState(partial),
}, listener => useAppStore.subscribe(listener), accountEffects)

/** Only exposes the authenticated native carrier of the current connection. */
export const requireProxy = () => runtime.connection.requireProxy()

// Only the device detail screen needs the descriptor. It can involve two RPCs.
export async function loadDeviceDescriptor(deviceId: string) {
  const state = useAppStore.getState()
  if (state.selectedDevice?.deviceId !== deviceId || state.connection.phase !== 'connected'
    || state.agentsOnly || state.hostDescriptor) return
  const generation = runtime.connectionGeneration
  const started = Date.now()
  const descriptor = await requireProxy().hostDescribe()
  const current = useAppStore.getState()
  if (generation !== runtime.connectionGeneration || current.connection.phase !== 'connected'
    || current.selectedDevice?.deviceId !== deviceId) return
  useAppStore.setState({ hostDescriptor: descriptor })
  connectionLog('route', { generation, hostDescribeMs: Date.now() - started })
}

export const requireSessionTools = (sessionId?: string) => runtime.connection.requireSessionTools(sessionId)
export const requireBotClient = () => runtime.connection.requireBotClient()
export const requireGrindClient = () => runtime.connection.requireGrindClient()
export const requireConnectionRpc = () => runtime.connection.createRpcCaller()
export const getConnectionGeneration = () => runtime.connectionGeneration
export const selectCommandRunning = (state: AppState) =>
  state.busyAction === 'command' || hasPendingHarnessCommand(state, runtime)
export const supportsPushWake = () => runtime.connection.supportsPushWake?.() === true

export const stopConnectionRecovery = () => runtime.connection.stopRecovery().catch(() => undefined)

export const useAppStore = create<AppState>((set, get) => ({
  ...createConnectionActions({ set, get, runtime }, accountEffects),
  ...createSessionActions({ set, get, runtime }),
  ...createPromptActions({ set, get, runtime }),
  ...createSessionEventActions({ set, get, runtime }),
  ...createAccountActions({ set, get }, accountEffects),
  ...createPreferenceActions({ set, get, runtime }),
  ...createScheduleActions({
    set,
    get,
    runtime,
    getConnectionGeneration: () => runtime.connectionGeneration,
  }),
  ...createWorkspaceActions({
    set, get, connection: runtime.connection,
    getConnectionGeneration: () => runtime.connectionGeneration,
    closeActiveCursorStream: notifyRemote => runtime.closeActiveCursorStream(notifyRemote),
    reconcileCodexSession: (selected, previousSelected) =>
      reconcileCodexSessionIfNeeded({ get, set, runtime }, selected, previousSelected),
  }, accountEffects),
  bootPhase: 'loading',
  devices: [],
  connection: disconnected,
  connectionProbeOrder: [],
  hostSessionEvents: false,
  hostWorkspaceGit: false,
  hostWorkspaceGitTurns: false,
  hostPluginRouteSupported: false,
  hostGrindPluginSupported: false,
  hostPluginAccess: undefined,
  acpMessageForkSupported: false,
  codexAvailable: false,
  cursorAvailable: false,
  antigravityAvailable: false,
  piAvailable: false,
  opencodeAvailable: false,
  opencodeArchiveSupported: false,
  claudeAvailable: false,
  hermesAvailable: false,
  kimiAvailable: false,
  copilotAvailable: false,
  customAcpBackends: [],
  workspaceCatalog: undefined,
  workspaces: [],
  favoriteWorkspaces: [],
  recentWorkspaces: [],
  archivedSessionIds: [],
  archivedSessionsLoading: false,
  pinnedSessionIds: [],
  sessions: [],
  currentWorkSessionIds: [],
  messages: {},
  sessionLifecycles: {},
  sessionProjectionSeqs: {},
  feedbackBySession: {},
  modelSelecting: false,
  permissionSelecting: false,
  agentPresetOptions: undefined,
  agentPresetLoading: false,
  agentPresetSelecting: false,
  agentTeamToggling: false,
  historyHasMore: false,
  historyTurnIncomplete: false,
  historyLoadingOlder: false,
  previewImageUri: undefined,
  setPreviewImageUri(uri?: string) {
    set({ previewImageUri: uri })
  },
  scheduleTasks: [],
  scheduleLoading: false,
  scheduleError: undefined,
  transportPreference: 'auto',
  languagePreference: 'system',
  language: getActiveLanguage(),
  hapticsEnabled: false, // Stay quiet until local preferences are loaded.
  compactHistory: false,
  themePreference: 'system',
  highContrastPreference: 'system',
  chatAppearance: { ...DEFAULT_CHAT_APPEARANCE },
  activityDockMode: 'compact',
  quickPromptActionMode: 'fill',
  busySendMode: 'queue',
  memberShortcutScopes: [],
  membershipLinkHiddenUntil: 0,
  statusBarVisible: true,
  defaultPermissionPreset: 'default',
  authPhase: 'idle',
  refreshing: false,
  reauthRequired: false,
  clearError() {
    set({ error: undefined })
  },
}))

export const readToolHistoryDetail = async (params: {threadId: string; detailId: string}, signal: AbortSignal): Promise<unknown> => {
  return runtime.connection.requireCodex().request('dsh/historyDetail', params, signal)
}

export const chatImageConnectionGeneration = () => runtime.connectionGeneration

/** A renderer cannot carry a Host/session image request across navigation or reconnection. */
export function sessionChatImageLoader(session: RemoteSession) {
  const generation = runtime.connectionGeneration
  const proxy = runtime.connection.requireProxy()
  const acpAttachments = new Map<string, ChatImage>()
  let acpHistoryExhausted = false
  let acpNextBeforeSeq: number | undefined
  let acpPageFlight: Promise<void> | undefined
  const fetchNextAcpAttachmentPage = (backend: string): Promise<void> => {
    if (acpPageFlight !== undefined) return acpPageFlight
    const acpClient = acpClientForBackend(runtime.connection, backend)
    const nativeId = cursorNativeId(session)
    const cursorBefore = acpNextBeforeSeq
    const pending = (async () => {
      let events: unknown[] = []
      if (typeof acpClient.loadSessionDetails === 'function') {
        const paginated = acpClient.supportsHistoryPagination?.() === true
        const details = paginated
          ? await readAcpHistory(acpClient, nativeId, backend, undefined, {
            maxMessages: ACP_PAGE_SIZE,
            ...(cursorBefore === undefined ? {} : { beforeSeq: cursorBefore }),
          })
          : await readAcpHistory(acpClient, nativeId, backend)
        events = details.events
        if (paginated && details.hasMore === true && typeof details.oldestSeq === 'number'
          && (cursorBefore === undefined || details.oldestSeq < cursorBefore)) {
          acpNextBeforeSeq = details.oldestSeq
        } else {
          acpHistoryExhausted = true
        }
      } else {
        const result = await acpClient.transferCall('dsh/sessionHistory', { sessionId: nativeId, backend })
        if (typeof result === 'object' && result !== null && Array.isArray((result as { events?: unknown }).events)) {
          events = (result as { events: unknown[] }).events
        }
        acpHistoryExhausted = true
      }
      for (const item of foldAcpHistory(events, session.sessionId)) {
        if (item.kind !== 'message' && item.kind !== 'tool') continue
        for (const candidate of item.images ?? []) {
          if (candidate.attachmentId !== undefined && candidate.uri?.startsWith('data:')) {
            acpAttachments.set(candidate.attachmentId, candidate)
          }
        }
      }
    })().finally(() => {
      if (acpPageFlight === pending) acpPageFlight = undefined
    })
    acpPageFlight = pending
    return pending
  }
  const loadAcpAttachment = async (backend: string, attachmentId: string): Promise<ChatImage | undefined> => {
    const cached = acpAttachments.get(attachmentId)
    if (cached !== undefined) return cached
    for (let page = 0; page < 100 && !acpHistoryExhausted; page += 1) {
      await fetchNextAcpAttachmentPage(backend)
      const hit = acpAttachments.get(attachmentId)
      if (hit !== undefined) return hit
    }
    return acpAttachments.get(attachmentId)
  }
  return createChatImageLoader({
    sessionId: session.sessionId,
    assertCurrent: () => {
      const state = useAppStore.getState()
      if (runtime.connectionGeneration !== generation || state.connection.phase !== 'connected'
        || runtime.connection.requireProxy() !== proxy
        || state.selectedSession?.sessionId !== session.sessionId) throw new Error('Image connection expired')
      // Cached ACP images must not outlive the Host capability that allowed
      // reading them in the first place.
      if (isAcpManagedBackend(session.backend) && !hasAcpBackendFor(runtime.connection, session.backend)) {
        throw new Error('Image attachment unavailable')
      }
    },
    attachment: async (sessionId, image, signal) => {
      if (session.backend === 'codex') {
        if (image.attachmentId === undefined) throw new Error('Image attachment unavailable')
        return runtime.connection.requireCodex().request('dsh/sessionAttachment', {
          threadId: sessionId.replace(/^codex:/u, ''), attachmentId: image.attachmentId,
        }, signal)
      }
      if (isAcpManagedBackend(session.backend)) {
        if (image.attachmentId === undefined || !hasAcpBackendFor(runtime.connection, session.backend)) {
          throw new Error('Image attachment unavailable')
        }
        const candidate = await loadAcpAttachment(session.backend, image.attachmentId)
        if (candidate?.uri === undefined) throw new Error('Image attachment unavailable')
        const comma = candidate.uri.indexOf(',')
        const match = /^data:(image\/(?:png|jpeg|webp|gif));base64$/u.exec(candidate.uri.slice(0, comma))
        if (comma < 0 || !match) throw new Error('Image attachment unavailable')
        return {
          attachment: {
            attachmentId: image.attachmentId,
            mediaType: candidate.mediaType ?? match[1],
            ...(candidate.bytes !== undefined ? { bytes: candidate.bytes } : {}),
            ...(candidate.width !== undefined ? { width: candidate.width } : {}),
            ...(candidate.height !== undefined ? { height: candidate.height } : {}),
            ...(candidate.name !== undefined ? { name: candidate.name } : {}),
          },
          data: candidate.uri.slice(comma + 1),
        }
      }
      if (session.backend !== undefined && session.backend !== 'harness') throw new Error('Image attachment unavailable')
      return runtime.connection.readSessionImageAttachment(sessionId, chatImageAttachmentReference(image), signal)
    },
    workspace: (path, signal) => {
      return loadWorkspacePreview(runtime.connection.requireSessionTools(session.sessionId), session.sessionId, path, 'image', signal)
    },
    statWorkspace: (path, signal) => {
      return runtime.connection.requireSessionTools(session.sessionId).statFile(session.sessionId, path, signal)
    },
  })
}
