import { textReplyOptions } from './chat/text-reply-options'
import { useAttentionStore } from '../state/attention-store'
import { ArrowDown, ArrowLeft, ArrowRightLeft, FileText, Film, Menu, MessageSquare, MoreHorizontal, RefreshCw, X } from 'lucide-react-native'
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type MutableRefObject, type ReactNode, type RefObject } from 'react'
import {
  AccessibilityInfo,
  ActivityIndicator,
  Animated,
  BackHandler,
  DeviceEventEmitter,
  Easing,
  FlatList,
  Image,
  Keyboard,
  Modal,
  NativeModules,
  PanResponder,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View
} from 'react-native'
import { Alert } from '../ui/alert'
import {
  computeDragProgress,
  computePreGrantDx,
  resolveDrawerSettleDuration,
  resolveSwipeStartX,
  shouldCommitDrawerOpen,
  shouldStartSwipeRightToOpen,
  shouldTranslateOverlayChat,
} from '../lib/gesture-swipe-rules'
import { isAndroidModalVisible, useAndroidModalBack } from '../ui/android-modal-back'
import { formatHandoffPayload, type PendingHandoffDraft } from '../lib/handoff-context'
import { codexParentSession } from '../services/codex-subagents'
import { isSubagentSession, supportsSessionArchive } from '../lib/session-kind'
import { applyChangeQuoteDraft, type DiffReviewComment } from '../lib/unified-diff'
import type { WorkspaceGitTurnSummary } from '@ds-harness-remote/protocol'
import { fetchWorkspaceGitTurns } from '../services/workspace-git'
import { isAcpManagedBackend, workspaceStableKey } from '../lib/workspace-key'
import { strings } from '../locales/i18n'
import { applyInboundShareToComposer } from '../services/inbound-share-apply'
import {
  appendSharedTextToDraft,
  confirmInboundShareSession,
  confirmInboundShareSessionIfPicking,
  consumePendingInboundShare,
  getInboundSharePickState,
  getPendingInboundShare,
  reopenInboundShareSessionPick,
  subscribeInboundShare,
  subscribeInboundSharePick,
  type InboundSharePickPhase,
} from '../services/inbound-share'
import { cancelPendingInboundShare } from '../services/share-intent'
import { sessionPermissions } from '../services/session-permissions'
import { sessionImageLimits } from './chat-images'
import type { CustomPrompt } from '../services/storage'
import { BUILT_IN_PROMPTS, saveWorkspaceBackend } from '../services/storage'
import type { ChatSection } from '../state/message-helpers'
import { isKnownBotSessionId, useBotTeamStore } from '../state/bot-store'
import { chatImageConnectionGeneration, requireConnectionRpc, requireSessionTools, selectCommandRunning, sessionChatImageLoader, useAppStore } from '../state/store'
import { selectCustomAcpBackends } from '../state/store-state'
import { type UiArtifact } from '../state/ui-artifacts'
import type {
  AgentBackend,
  ApprovalActivity,
  ChatFile,
  ChatItem,
  ModelCatalogModel,
  ModelProviderGroup,
  PermissionSelect,
  PromptImage,
  RemoteSession,
  WorkspaceView
} from '../types'
import { AnimatedEllipsis } from '../ui/animated-ellipsis'
import { BlurTargetView } from 'expo-blur'
import { ChatImageProvider } from '../ui/chat-image'
import { UndoRow } from '../ui/undo-row'
import { useTransientValue } from '../ui/use-transient-value'
import { BlurHeaderFrame, GlassBackdrop, HeaderBlurSuppressor, IconButton, TopBar } from '../ui/components'
import { KeyboardInset } from '../ui/keyboard-inset'
import { decodeSessionMentionUri, markdownFilePath, MarkdownLinkProvider, openSafeExternalUrl, parseMarkdownBlocks } from '../ui/markdown'
import { NavigationFocusProvider, useNavigationFocused } from '../ui/mention-popover'
import { OfficialMenuIcons } from '../ui/official-menu-icons'
import { resolveOverlayDrawerWidth, useResponsiveLayout } from '../ui/responsive'
import { spacing } from '../ui/theme'
import { useTheme } from '../ui/theme-context'
import { useThemedStyles } from '../ui/use-themed-styles'
import { easingCurve, resolveMotion, type Rect } from '../ui/motion'
import { triggerSelectionHaptic } from '../ui/haptics'
import { useReduceMotion } from '../ui/use-reduce-motion'
import { AutomationTasksModal } from './automation-tasks-modal'
import { ChatErrorBoundary } from './chat-error-boundary'
import {
  formatDurationMs,
  formatUploadLimit,
  formatFileBytes,
  formatUploadedFilesPrompt,
  formatUploadedFilesReferencePrompt,
  isDirectTransportMode,
  isVideoFile,
  uploadStagedFilesToWorkspace,
  workspaceUploadMaxBytes,
  type StagedFile,
  type UploadProgress
} from './chat-files'
import { ChatTrajectory } from './chat-trajectory'
import { ChatActionMenu } from './chat/action-menu'
import { shouldLoadAgentPresets } from './chat/agent-presets-gate'
import {
  buildChatSearchIndex,
  createChatSearchIndexer,
  clampSearchIndex,
  normalizeSearchQuery,
  resolveInitialSearchIndex,
  resolveNextSearchIndex,
  type SearchHighlightState,
} from './chat/chat-search'
import { createModalActionQueue } from './chat/modal-action-queue'
import { BACKEND_CHAT_TEXT_KEYS, ChatComposer } from './chat/composer'
import { applyQuickPromptDraft, composerEditable, remainingDraftQuotes, submitIntent } from './chat/composer-gate'
import { ExpandedComposer } from './chat/expanded-composer'
import { ChatInboxButton } from './attention-inbox/attention-inbox-pill'
import { ChatHeaderMenuPopover, type HeaderPopoverView } from './chat/header-menu-popover'
import {
  ApprovalCard,
  ChatImages,
  ChatItemView,
  QuestionForm,
  ChatProcessGroup,
  isActiveChatItem,
  MarkdownChunkRow,
  QueueDock,
  ReplyStatusBanner,
  TurnDiffProvider,
  WelcomeMessage
} from './chat/messages'
import type { DisplayChatSection } from './chat/transcript-chunks'
import {
  agentPresetName,
  builtinPresetName,
  ModelPicker,
  ModePicker,
  permissionDisplayName,
  PermissionPicker,
  PromptEditor,
  PromptsManager,
  PromptsPicker,
  ToolAccessPicker,
} from './chat/pickers'
import { sessionTitle } from './chat/presentation'
import { ChatSearchBar } from './chat/search-bar'
import { SessionActivityDock } from './chat/session-activity'
import { HandoffOriginBadge } from './chat/handoff-badge'
import { HandoffDraftPreviewModal, HandoffModal } from './chat/handoff-modal'
import { resolveSessionHandoffBadge } from './session-title'
import { harnessDisplayName } from '../lib/handoff-preview'
import { SessionInfo } from './chat/session-info'
import {
  replaceOrMoveSessionWorkspace,
  switchBlankSessionBackendAction,
  useDeferredComposerFocus,
} from './chat/new-session-actions'
import {
  NewSessionAgentPickerModal,
  NewSessionProjectPickerModal,
  NewSessionTargetBar,
  type NewSessionSwitchingSlot,
} from './chat/new-session-chrome'
import { createStyles } from './chat/styles'
import { formatUploadedChatFiles } from './chat/submitted-files'
import { useChatAttachments } from './chat/use-chat-attachments'
import { useChatBackHandler } from './chat/use-chat-back-handler'
import { useChatMentions } from './chat/use-chat-mentions'
import { useChatPrompts } from './chat/use-chat-prompts'
import { useChatScroll } from './chat/use-chat-scroll'
import { useChatTranscript } from './chat/use-chat-transcript'
import { BotModeScreen } from './bot-mode-screen'
import { useLiveSessionStatus } from './device-screens'
import { HostSessionsDrawer } from './host-sessions-drawer'
import { isDrawerBackendAvailable } from './host-sessions-drawer/use-drawer-store'
import { useOverlayDrawerMotionController } from './host-sessions-drawer/use-drawer-overlay-motion'
import { CreateWorkspaceModal } from './workspace-modals'
import { PluginsModal } from './plugins-modal'
import { ReferenceChatModal, ReferencedChatPills } from './bot/reference-chat-modal'
import type { ReferenceChatCandidate } from './bot/at-menu'
import { SessionToolsPanel, type SessionToolsMode } from './session-tools-panel'
import { FileViewerModal } from './workspace-file-viewer'

import { browseKey, browseScope, updateBrowseEntry, useBrowseMemory } from '../services/browse-memory'
import { setConversationDetailVisible } from '../services/browse-tracking'
import { formatQuoteText, QuotePreview } from '../ui/quote-preview'
import { hasInlineSelection, TextSelectionAskAgentContext } from '../ui/selectable-text'
const EMPTY_QUOTES: string[] = []
const EMPTY_IMAGES: PromptImage[] = []
const EMPTY_CHAT_ITEMS: ChatItem[] = []
const EMPTY_UI_ARTIFACTS: UiArtifact[] = []
const EMPTY_REVIEW_COMMENTS: DiffReviewComment[] = []
const EMPTY_TURN_DIFFS: WorkspaceGitTurnSummary[] = []

/** Hard cap mirroring the largest backend prompt budget (ACP/CodeX 256 KiB). */
const LONG_DRAFT_MAX = 256_000
const NOOP = () => {}
const FALSE_REF: RefObject<boolean> = { current: false }

interface EdgeSwipeHandlers {
  onDragStart: (dx: number) => void
  onDragMove: (dx: number) => void
  onDragEnd: (dx: number, vx: number) => void
  onDragCancel: () => void
}

function useEdgeSwipeOpen(
  splitNav: boolean,
  drawerOpenRef: RefObject<boolean>,
  trajectoryRef: RefObject<boolean>,
  handlers: EdgeSwipeHandlers,
) {
  const handlersRef = useRef(handlers)
  handlersRef.current = handlers
  const dragPhase = useRef<'idle' | 'dragging' | 'rejected'>('idle')
  const touchStartXRef = useRef<number | undefined>(undefined)
  const preGrantDxRef = useRef(0)
  const cancelDrag = useCallback((phase: 'idle' | 'rejected') => {
    if (dragPhase.current !== 'dragging') return
    dragPhase.current = phase
    touchStartXRef.current = undefined
    preGrantDxRef.current = 0
    handlersRef.current.onDragCancel()
  }, [])
  const edgeSwipeResponder = useMemo(
    () =>
      PanResponder.create({
        onStartShouldSetPanResponder: () => false,
        onStartShouldSetPanResponderCapture: evt => {
          if (dragPhase.current === 'rejected') dragPhase.current = 'idle'
          const pageX = evt.nativeEvent?.pageX
          touchStartXRef.current = Number.isFinite(pageX) ? pageX : undefined
          preGrantDxRef.current = 0
          return false
        },
        onMoveShouldSetPanResponder: (evt, g) => {
          if (dragPhase.current === 'rejected' || splitNav || drawerOpenRef.current || isAndroidModalVisible() || hasInlineSelection()) return false
          const startX = resolveSwipeStartX(touchStartXRef.current, evt.nativeEvent?.pageX, g.dx)
          return shouldStartSwipeRightToOpen({ dx: g.dx, dy: g.dy, x0: startX }, trajectoryRef.current)
        },
        onMoveShouldSetPanResponderCapture: (evt, g) => {
          if (dragPhase.current === 'rejected' || splitNav || drawerOpenRef.current || isAndroidModalVisible() || hasInlineSelection()) return false
          const startX = resolveSwipeStartX(touchStartXRef.current, evt.nativeEvent?.pageX, g.dx)
          return shouldStartSwipeRightToOpen({ dx: g.dx, dy: g.dy, x0: startX }, trajectoryRef.current)
        },
        onPanResponderTerminationRequest: () => false,
        onPanResponderGrant: (evt, g) => {
          if (dragPhase.current === 'rejected' || splitNav || drawerOpenRef.current || isAndroidModalVisible() || hasInlineSelection()) return
          dragPhase.current = 'dragging'
          const grantX = Number.isFinite(g.x0) && g.x0 !== 0 ? g.x0 : evt.nativeEvent?.pageX
          const preGrantDx = computePreGrantDx(touchStartXRef.current, grantX, g.dx)
          preGrantDxRef.current = preGrantDx
          handlersRef.current.onDragStart(preGrantDx)
        },
        onPanResponderMove: (_evt, g) => {
          if (dragPhase.current !== 'dragging') return
          handlersRef.current.onDragMove(preGrantDxRef.current + g.dx)
        },
        onPanResponderRelease: (_evt, g) => {
          if (dragPhase.current !== 'dragging') return
          dragPhase.current = 'idle'
          const totalDx = preGrantDxRef.current + g.dx
          touchStartXRef.current = undefined
          preGrantDxRef.current = 0
          handlersRef.current.onDragEnd(totalDx, g.vx)
        },
        // RN grants before asking the scroll view to yield. A rejected swipe
        // gets no release and can otherwise claim the same touch on every move.
        onPanResponderReject: () => cancelDrag('rejected'),
        onPanResponderTerminate: () => cancelDrag('idle'),
      }),
    [splitNav, drawerOpenRef, trajectoryRef, cancelDrag],
  )
  return edgeSwipeResponder.panHandlers
}

function ComposerFocusGate({ disabled, children }: { disabled: boolean; children: ReactNode }) {
  const parentFocused = useNavigationFocused()
  return <NavigationFocusProvider value={parentFocused && !disabled}>{children}</NavigationFocusProvider>
}

/** Keeps an unopened SheetModal picker completely unmounted until first requested. */
function LazySheetHost({ visible, render }: { visible: boolean; render: () => ReactNode }) {
  const openedRef = useRef(visible)
  if (visible) openedRef.current = true
  if (!openedRef.current) return null
  return <>{render()}</>
}

function BotChatImageProvider({ hostId, connected, children }: {
  hostId: string | undefined
  connected: boolean
  children: ReactNode
}) {
  const session = useAppStore(state => state.selectedSession)
  const imageGeneration = chatImageConnectionGeneration()
  const imageLoader = useMemo(
    () => session === undefined || !connected ? undefined : sessionChatImageLoader(session),
    [session?.sessionId, session?.backend, hostId, imageGeneration, connected],
  )
  return <ChatImageProvider value={imageLoader}>{children}</ChatImageProvider>
}

function BotModeBackHandler({
  active,
  splitNav,
  drawerOpenRef,
  drawerBackRef,
  onOpenSessionsDrawer,
  onBack,
}: {
  active: boolean
  splitNav: boolean
  drawerOpenRef: RefObject<boolean>
  drawerBackRef: RefObject<(() => boolean) | undefined>
  onOpenSessionsDrawer: () => void
  onBack: () => void
}) {
  const latestRef = useRef({ active, splitNav, onOpenSessionsDrawer, onBack })
  latestRef.current = { active, splitNav, onOpenSessionsDrawer, onBack }
  useEffect(() => {
    const subscription = BackHandler.addEventListener('hardwareBackPress', () => {
      const { active: isActive, splitNav: isSplit, onOpenSessionsDrawer: openDrawer, onBack: leave } = latestRef.current
      if (!isActive) return false
      if (!isSplit && drawerOpenRef.current) {
        return drawerBackRef.current?.() ?? false
      }
      if (!isSplit && !drawerOpenRef.current) {
        Keyboard.dismiss()
        openDrawer()
        return true
      }
      Keyboard.dismiss()
      leave()
      return true
    })
    return () => subscription.remove()
  }, [drawerOpenRef, drawerBackRef])
  return null
}

export function ChatScreen({
  active = true,
  suppressAutoSelect = false,
  onBack = NOOP,
  onOpenDevices: _onOpenDevices,
  onNewSession,
  onOpenWorkspaces,
  onOpenDeviceInfo,
  onOpenHostSwitcher,
  onOpenAttentionInbox,
  onOpenUsageQuota,
  onOpenSettings,
  onOpenAbout,
  botMode = false,
  externalOpenRevision,
  inboundSharePickRevision,
  inboundSharePickPhase = 'idle',
  botConversationId,
  onBotModeChange,
  onSelectBot,
}: {
  active?: boolean
  suppressAutoSelect?: boolean
  onBack?: () => void
  onOpenDevices?: () => void
  onNewSession?: () => void
  onOpenWorkspaces?: (focusWorkspaceKey?: string) => void
  onOpenDeviceInfo?: () => void
  onOpenHostSwitcher?: () => void
  onOpenAttentionInbox?: () => void
  onOpenUsageQuota?: () => void
  onOpenSettings?: () => void
  onOpenAbout?: () => void
  botMode?: boolean
  externalOpenRevision?: number
  inboundSharePickRevision?: number
  inboundSharePickPhase?: InboundSharePickPhase
  botConversationId?: string
  onBotModeChange?: (botMode: boolean) => void
  onSelectBot?: (id?: string) => void
}) {
  const styles = useThemedStyles(createStyles)
  const { splitNav, width } = useResponsiveLayout()
  const reduceMotion = useReduceMotion()
  const reduceMotionRef = useRef(reduceMotion)
  reduceMotionRef.current = reduceMotion
  const hostId = useAppStore(state => state.selectedDevice?.deviceId)
  const pluginsAvailable = useAppStore(state => state.connection.phase === 'connected')

  const [sessionsOpen, setSessionsOpen] = useState(true)
  const [drawerEntrance, setDrawerEntrance] = useState<'immediate' | 'slide'>('immediate')
  // Cold start parks the sidebar full-screen before any page is chosen; swiping
  // or pressing back must not drop the user into an arbitrary conversation.
  const [drawerSwipeUnlocked, setDrawerSwipeUnlocked] = useState(false)
  const [drawerDraggingOpen, setDrawerDraggingOpen] = useState(false)
  const drawerMotion = useOverlayDrawerMotionController(sessionsOpen && !splitNav ? 1 : 0)
  const overlayDrawerWidth = resolveOverlayDrawerWidth(width, drawerSwipeUnlocked)
  const overlayDrawerWidthRef = useRef(overlayDrawerWidth)
  overlayDrawerWidthRef.current = overlayDrawerWidth
  const openDragStartProgressRef = useRef(0)
  const chatTranslateX = useMemo(
    () => drawerMotion.progress.interpolate({
      inputRange: [0, 1],
      outputRange: [0, overlayDrawerWidth],
      extrapolate: 'clamp',
    }),
    [drawerMotion.progress, overlayDrawerWidth],
  )
  const [pluginsOpen, setPluginsOpen] = useState(false)
  const [automationTasksOpen, setAutomationTasksOpen] = useState(false)
  const [handoffTarget, setHandoffTarget] = useState<{ session: RemoteSession; workspace?: WorkspaceView } | undefined>(undefined)

  const drawerBackRef = useRef<(() => boolean) | undefined>(undefined)
  const drawerCloseRef = useRef<((options?: { force?: boolean }) => void) | undefined>(undefined)
  const drawerOpenRef = useRef(sessionsOpen && !splitNav)
  drawerOpenRef.current = sessionsOpen && !splitNav
  const splitNavRef = useRef(splitNav)
  splitNavRef.current = splitNav
  const cancelScrollRef = useRef<(() => void) | undefined>(undefined)
  const onDrawerClosedRef = useRef<(() => void) | undefined>(undefined)
  const closeMentionRef = useRef<(() => void) | undefined>(undefined)
  const openFileLinkRef = useRef<((path: string) => void) | undefined>(undefined)
  const lastAgentSessionByScopeRef = useRef<Record<string, RemoteSession | undefined>>({})
  const selectRequestSeqRef = useRef(0)

  const onBackPropRef = useRef(onBack)
  onBackPropRef.current = onBack
  const onNewSessionRef = useRef(onNewSession)
  onNewSessionRef.current = onNewSession
  const onOpenWorkspacesRef = useRef(onOpenWorkspaces)
  onOpenWorkspacesRef.current = onOpenWorkspaces
  const onOpenDeviceInfoRef = useRef(onOpenDeviceInfo)
  onOpenDeviceInfoRef.current = onOpenDeviceInfo
  const onOpenHostSwitcherRef = useRef(onOpenHostSwitcher)
  onOpenHostSwitcherRef.current = onOpenHostSwitcher
  const onOpenUsageQuotaRef = useRef(onOpenUsageQuota)
  onOpenUsageQuotaRef.current = onOpenUsageQuota
  const onOpenSettingsRef = useRef(onOpenSettings)
  onOpenSettingsRef.current = onOpenSettings
  const onOpenAboutRef = useRef(onOpenAbout)
  onOpenAboutRef.current = onOpenAbout
  const onBotModeChangeRef = useRef(onBotModeChange)
  onBotModeChangeRef.current = onBotModeChange
  const onSelectBotRef = useRef(onSelectBot)
  onSelectBotRef.current = onSelectBot

  const markConversationChosen = useCallback(() => setDrawerSwipeUnlocked(true), [])
  const forceCloseOverlayDrawer = useCallback(() => {
    drawerMotion.clearOpenTransitionActive()
    drawerMotion.stopAnimation()
    drawerMotion.setProgress(0)
    setDrawerDraggingOpen(false)
    setSessionsOpen(false)
  }, [drawerMotion])

  const lastHostIdRef = useRef(hostId)
  useEffect(() => {
    if (hostId === lastHostIdRef.current) return
    lastHostIdRef.current = hostId
    closeMentionRef.current?.()
    cancelScrollRef.current?.()
    drawerMotion.clearOpenTransitionActive()
    drawerMotion.stopAnimation()
    drawerMotion.setProgress(splitNavRef.current ? 0 : 1)
    setDrawerDraggingOpen(false)
    setDrawerSwipeUnlocked(false)
    setDrawerEntrance('immediate')
    setSessionsOpen(true)
    setHandoffTarget(undefined)
  }, [hostId, drawerMotion])

  // Explicit navigation must also reveal an already selected conversation.
  // A revision (rather than session identity) handles repeated notification taps.
  useEffect(() => {
    if (externalOpenRevision === undefined) return
    setDrawerSwipeUnlocked(true)
    forceCloseOverlayDrawer()
  }, [externalOpenRevision, forceCloseOverlayDrawer])

  // Inbound share forces the session picker; do not auto-apply to the current chat.
  useEffect(() => {
    if (inboundSharePickRevision === undefined) return
    if (inboundSharePickPhase !== 'pick-session') return
    drawerMotion.clearOpenTransitionActive()
    drawerMotion.stopAnimation()
    drawerMotion.setProgress(splitNavRef.current ? 0 : 1)
    setDrawerDraggingOpen(false)
    setSessionsOpen(true)
    setDrawerEntrance('immediate')
  }, [inboundSharePickRevision, inboundSharePickPhase, drawerMotion])

  // splitNav (from useResponsiveLayout) keeps the session list visible beside
  // the conversation. Short landscape phone windows stay single-pane; a wide
  // tablet keeps the split even while the IME reduces the window height.
  useEffect(() => {
    if (!splitNav) return
    drawerMotion.clearOpenTransitionActive()
    drawerMotion.stopAnimation()
    drawerMotion.setProgress(0)
    setDrawerDraggingOpen(false)
    if (inboundSharePickPhase !== 'pick-session') setSessionsOpen(false)
  }, [splitNav, inboundSharePickPhase, drawerMotion])

  const prevOverlayDrawerOpenRef = useRef(sessionsOpen && !splitNav)
  useEffect(() => {
    const overlayOpen = sessionsOpen && !splitNav
    const wasOverlayOpen = prevOverlayDrawerOpenRef.current
    prevOverlayDrawerOpenRef.current = overlayOpen
    if (overlayOpen && !wasOverlayOpen) {
      cancelScrollRef.current?.()
    } else if (!overlayOpen && wasOverlayOpen) {
      onDrawerClosedRef.current?.()
    }
  }, [sessionsOpen, splitNav])

  // Report whether the conversation detail is actually on screen so
  // browse-tracking only marks finished turns read while the reply ending
  // is visible in the detail, not while the session list covers it.
  useEffect(() => {
    setConversationDetailVisible(active === true && (!sessionsOpen || splitNav))
    return () => setConversationDetailVisible(false)
  }, [active, sessionsOpen, splitNav])

  const openSessionsDrawer = useCallback(() => {
    if (typeof Keyboard.isVisible !== 'function' || Keyboard.isVisible()) Keyboard.dismiss()
    closeMentionRef.current?.()
    cancelScrollRef.current?.()
    // Reached from a conversation, so the sidebar may be swiped away again.
    setDrawerDraggingOpen(false)
    setDrawerSwipeUnlocked(true)
    setDrawerEntrance('slide')
    setSessionsOpen(true)
  }, [])

  const stableOnBack = useCallback(() => onBackPropRef.current(), [])
  const stableOnNewSession = useCallback(() => onNewSessionRef.current?.(), [])
  const stableOnOpenWorkspaces = useCallback((focusWorkspaceKey?: string) => onOpenWorkspacesRef.current?.(focusWorkspaceKey), [])
  const stableOnOpenHostSwitcher = useCallback(() => onOpenHostSwitcherRef.current?.(), [])
  const stableOnOpenAbout = useCallback(() => onOpenAboutRef.current?.(), [])
  const stableOnBotModeChange = useCallback((nextBotMode: boolean) => onBotModeChangeRef.current?.(nextBotMode), [])
  const handleBotSelect = useCallback((id?: string) => onSelectBotRef.current?.(id), [])
  const handleBotDeviceInfo = useCallback(() => onOpenDeviceInfoRef.current?.(), [])
  const handleBotMore = useCallback(() => onOpenSettingsRef.current?.(), [])

  const [composerFocusRevision, setComposerFocusRevision] = useState(0)
  const handleDrawerNewSession = useCallback((options?: { autoFocusComposer?: boolean }) => {
    markConversationChosen()
    if (options?.autoFocusComposer === true) {
      setComposerFocusRevision(n => n + 1)
    }
    onNewSessionRef.current?.()
  }, [markConversationChosen])
  const handleDrawerSelectBot = useCallback((id: string) => {
    markConversationChosen()
    onSelectBotRef.current?.(id)
  }, [markConversationChosen])
  const handleDrawerOpenDeviceInfo = useCallback(() => {
    Keyboard.dismiss()
    onOpenDeviceInfoRef.current?.()
  }, [])
  const handleDrawerOpenWorkspaces = useCallback(() => {
    Keyboard.dismiss()
    onOpenWorkspacesRef.current?.()
  }, [])
  const handleInlineDrawerClose = useCallback(() => {
    Keyboard.dismiss()
  }, [])
  const handleOverlayDrawerClose = useCallback(() => {
    // Closing the session picker without confirming abandons the inbound share.
    // After confirmInboundShareSession, phase is already idle so this is a no-op.
    if (getInboundSharePickState().phase === 'pick-session') {
      cancelPendingInboundShare()
    }
    setDrawerDraggingOpen(false)
    setDrawerSwipeUnlocked(true)
    setSessionsOpen(false)
  }, [])
  const handleDrawerOpenAutomationTasks = useCallback(() => {
    Keyboard.dismiss()
    setAutomationTasksOpen(true)
  }, [])
  const handleDrawerOpenPlugins = useCallback(() => {
    Keyboard.dismiss()
    setPluginsOpen(true)
  }, [])
  const handleDrawerOpenHostSwitcher = useCallback(() => {
    Keyboard.dismiss()
    onOpenHostSwitcherRef.current?.()
  }, [])
  const handleDrawerOpenSettings = useCallback(() => {
    Keyboard.dismiss()
    onOpenSettingsRef.current?.()
  }, [])
  const handleDrawerOpenUsageQuota = useCallback(() => {
    Keyboard.dismiss()
    onOpenUsageQuotaRef.current?.()
  }, [])

  const scheduleOverlayDrawerClose = useCallback((seq: number) => {
    requestAnimationFrame(() => {
      if (selectRequestSeqRef.current !== seq) return
      if (splitNavRef.current) return
      if (drawerCloseRef.current !== undefined) {
        drawerCloseRef.current({ force: true })
      } else {
        setDrawerSwipeUnlocked(true)
        forceCloseOverlayDrawer()
      }
    })
  }, [forceCloseOverlayDrawer])

  const confirmShareSessionTarget = useCallback((sessionId: string) => {
    const deviceId = useAppStore.getState().selectedDevice?.deviceId
    confirmInboundShareSession(sessionId, deviceId)
  }, [])

  const [bodySearchTarget, setBodySearchTarget] = useState<BodySearchTarget>()
  const clearBodySearchTarget = useCallback(() => setBodySearchTarget(undefined), [])
  const handleDrawerSelect = useCallback(async (next: RemoteSession, bodyMatch?: { query: string; snippet: string }) => {
    clearBodySearchTarget()
    const selection = useAppStore.getState()
    const selectedHost = selection.selectedDevice?.deviceId
    const scope = browseScope(selection)
    const seq = ++selectRequestSeqRef.current
    if (splitNavRef.current) markConversationChosen()
    if (getInboundSharePickState().phase === 'pick-session') {
      confirmShareSessionTarget(next.sessionId)
    }
    const pending = useAppStore.getState().openSession(next)
    onBotModeChangeRef.current?.(false)
    const visible = useAppStore.getState().selectedSession?.sessionId === next.sessionId
    if (!splitNavRef.current && visible) {
      scheduleOverlayDrawerClose(seq)
    }
    const opened = await pending
    if (opened && !splitNavRef.current && !visible) scheduleOverlayDrawerClose(seq)
    const current = useAppStore.getState()
    if (opened && bodyMatch !== undefined && seq === selectRequestSeqRef.current && selectedHost !== undefined
      && current.selectedDevice?.deviceId === selectedHost && browseScope(current) === scope
      && current.selectedSession?.sessionId === next.sessionId && (current.selectedSession.backend ?? 'harness') === 'harness') {
      setBodySearchTarget({ scope, hostId: selectedHost, sessionId: next.sessionId, ...bodyMatch })
    }
  }, [clearBodySearchTarget, confirmShareSessionTarget, markConversationChosen, scheduleOverlayDrawerClose])

  const handleInboundShareApplied = useCallback(() => {
    markConversationChosen()
    if (!splitNavRef.current) forceCloseOverlayDrawer()
  }, [markConversationChosen, forceCloseOverlayDrawer])

  const openLink = useCallback((href: string) => {
    // 1. Session reference navigation: dsh-session:<base64url>
    const targetSessionId = decodeSessionMentionUri(href)
    if (targetSessionId !== undefined) {
      const matchedBot = useBotTeamStore.getState().state?.bots.find(entry => entry.sessionId === targetSessionId)
      if (matchedBot !== undefined) {
        onBotModeChangeRef.current?.(true)
        onSelectBotRef.current?.(matchedBot.id)
        return
      }
      const storeState = useAppStore.getState()
      const targetSession = storeState.sessions.find(candidate => candidate.sessionId === targetSessionId)
      if (targetSession !== undefined) {
        void storeState.openSession(targetSession)
      }
      return
    }

    // 2. Safe external web URLs (http, https, mailto, www.*)
    if (openSafeExternalUrl(href)) return

    // 3. Workspace file link
    const path = markdownFilePath(href)
    if (path === undefined) return
    openFileLinkRef.current?.(path)
  }, [])

  const switchToAgentMode = useCallback(() => {
    const storeState = useAppStore.getState()
    const botTeamState = useBotTeamStore.getState().state
    const memoryScope = browseScope(storeState)
    const candidates = storeState.sessions.filter(
      item => !storeState.archivedSessionIds.includes(item.sessionId)
        && !isKnownBotSessionId(item.sessionId, botTeamState, memoryScope),
    )
    const remembered = lastAgentSessionByScopeRef.current[memoryScope]
    const preferred = remembered
      ? candidates.find(item => item.sessionId === remembered.sessionId && (item.backend ?? 'harness') === (remembered.backend ?? 'harness'))
      : undefined
    const target = preferred ?? [...candidates].sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))[0]
    if (target !== undefined) {
      void storeState.openSession(target)
    } else if (storeState.selectedSession !== undefined && isKnownBotSessionId(storeState.selectedSession.sessionId, botTeamState, memoryScope)) {
      useAppStore.setState({ selectedSession: undefined })
    }
    onBotModeChangeRef.current?.(false)
  }, [])

  const closePluginsModal = useCallback(() => setPluginsOpen(false), [])
  const closeAutomationTasksModal = useCallback(() => setAutomationTasksOpen(false), [])
  const handleOpenHandoff = useCallback((target: RemoteSession, workspace?: WorkspaceView) => {
    Keyboard.dismiss()
    setHandoffTarget({ session: target, workspace })
  }, [])
  const closeHandoffModal = useCallback(() => setHandoffTarget(undefined), [])
  const handleHandoffCompleted = useCallback(() => {
    markConversationChosen()
    if (!splitNavRef.current) forceCloseOverlayDrawer()
    onBotModeChangeRef.current?.(false)
  }, [markConversationChosen, forceCloseOverlayDrawer])
  const handleAutomationOpenSession = useCallback(async (targetSession: RemoteSession) => {
    markConversationChosen()
    const opened = await useAppStore.getState().openSession(targetSession)
    onBotModeChangeRef.current?.(false)
    if (opened && !splitNavRef.current) forceCloseOverlayDrawer()
    setAutomationTasksOpen(false)
  }, [markConversationChosen, forceCloseOverlayDrawer])
  const handleAutomationNewTask = useCallback(async () => {
    markConversationChosen()
    const storeState = useAppStore.getState()
    const currentSession = storeState.selectedSession
    const defaultTaskWorkspaceId =
      (currentSession === undefined
        ? undefined
        : storeState.workspaces.find(w => w.sessionIds.includes(currentSession.sessionId))?.workspaceId)
      ?? storeState.workspaces[0]?.workspaceId
    const created = await storeState.createSession(defaultTaskWorkspaceId)
    onBotModeChangeRef.current?.(false)
    if (created && !splitNavRef.current) forceCloseOverlayDrawer()
    setAutomationTasksOpen(false)
  }, [markConversationChosen, forceCloseOverlayDrawer])

  const handleOpenDragStart = useCallback((dx: number) => {
    if (typeof Keyboard.isVisible !== 'function' || Keyboard.isVisible()) Keyboard.dismiss()
    closeMentionRef.current?.()
    cancelScrollRef.current?.()
    drawerMotion.stopAnimation()
    const start = drawerMotion.getProgress()
    openDragStartProgressRef.current = start
    setDrawerDraggingOpen(true)
    drawerMotion.setProgress(computeDragProgress(start, dx, overlayDrawerWidthRef.current))
  }, [drawerMotion])

  const handleOpenDragMove = useCallback((dx: number) => {
    drawerMotion.setProgress(
      computeDragProgress(openDragStartProgressRef.current, dx, overlayDrawerWidthRef.current),
    )
  }, [drawerMotion])

  const handleOpenDragEnd = useCallback((dx: number, vx: number) => {
    const finalProgress = computeDragProgress(
      openDragStartProgressRef.current,
      dx,
      overlayDrawerWidthRef.current,
    )
    drawerMotion.setProgress(finalProgress)
    if (shouldCommitDrawerOpen(finalProgress, vx)) {
      drawerMotion.markOpenTransitionActive()
      const duration = resolveDrawerSettleDuration(
        finalProgress,
        1,
        vx,
        overlayDrawerWidthRef.current,
        reduceMotionRef.current,
      )
      drawerMotion.animateTo(
        1,
        { duration, easing: Easing.bezier(...easingCurve('expand')) },
        () => {
          drawerMotion.setProgress(1)
          drawerMotion.clearOpenTransitionActive()
        },
      )
      setDrawerDraggingOpen(false)
      setDrawerSwipeUnlocked(true)
      setDrawerEntrance('slide')
      setSessionsOpen(true)
    } else {
      const duration = resolveDrawerSettleDuration(
        finalProgress,
        0,
        vx,
        overlayDrawerWidthRef.current,
        reduceMotionRef.current,
      )
      drawerMotion.animateTo(
        0,
        { duration, easing: Easing.bezier(...easingCurve('expand')) },
        () => {
          drawerMotion.setProgress(0)
          setDrawerDraggingOpen(false)
        },
      )
    }
  }, [drawerMotion])

  const handleOpenDragCancel = useCallback(() => {
    const current = drawerMotion.getProgress()
    const duration = resolveDrawerSettleDuration(
      current,
      0,
      0,
      overlayDrawerWidthRef.current,
      reduceMotionRef.current,
    )
    drawerMotion.animateTo(
      0,
      { duration, easing: Easing.bezier(...easingCurve('expand')) },
      () => {
        drawerMotion.setProgress(0)
        setDrawerDraggingOpen(false)
      },
    )
  }, [drawerMotion])

  const openSwipeHandlers = useMemo<EdgeSwipeHandlers>(() => ({
    onDragStart: handleOpenDragStart,
    onDragMove: handleOpenDragMove,
    onDragEnd: handleOpenDragEnd,
    onDragCancel: handleOpenDragCancel,
  }), [handleOpenDragStart, handleOpenDragMove, handleOpenDragEnd, handleOpenDragCancel])

  const botSwipeRightTouchProps = useEdgeSwipeOpen(splitNav, drawerOpenRef, FALSE_REF, openSwipeHandlers)

  const hasOpenWorkspaces = onOpenWorkspaces !== undefined
  const hasOpenHostSwitcher = onOpenHostSwitcher !== undefined
  const hasOpenUsageQuota = onOpenUsageQuota !== undefined
  const hasOpenAbout = onOpenAbout !== undefined
  const hasNewSession = onNewSession !== undefined
  const hasBotModeChange = onBotModeChange !== undefined

  const openAttentionInbox = useCallback(() => {
    Keyboard.dismiss()
    if (onOpenAttentionInbox) onOpenAttentionInbox()
    else useAttentionStore.getState().setInboxOpen(true)
  }, [onOpenAttentionInbox])

  // Frosted drawer backdrop records the live chat layout (conversation plus
  // composer) so the overlay drawer can blur it instead of only dimming.
  const drawerGlassTarget = useRef<View>(null)

  const renderDrawer = (inlineMode: boolean) => (
    <HostSessionsDrawer
      key={inlineMode ? 'inline-navigation' : 'navigation-drawer'}
      inline={inlineMode}
      backdropBlurTarget={inlineMode ? undefined : drawerGlassTarget}
      open={inlineMode ? true : sessionsOpen}
      active={active}
      motionController={inlineMode ? undefined : drawerMotion}
      draggingOpen={inlineMode ? false : drawerDraggingOpen}
      errorBannerVisible={active}
      entrance={inlineMode ? 'immediate' : drawerEntrance}
      backRef={inlineMode ? undefined : drawerBackRef}
      closeRef={inlineMode ? undefined : drawerCloseRef}
      onUnlockDismissible={inlineMode ? undefined : markConversationChosen}
      botMode={botMode}
      onBotModeChange={hasBotModeChange ? stableOnBotModeChange : undefined}
      onSelectBot={handleDrawerSelectBot}
      dismissible={inlineMode || drawerSwipeUnlocked}
      onOpenDeviceInfo={handleDrawerOpenDeviceInfo}
      onOpenWorkspaces={handleDrawerOpenWorkspaces}
      onClose={inlineMode ? handleInlineDrawerClose : handleOverlayDrawerClose}
      onOpenAutomationTasks={handleDrawerOpenAutomationTasks}
      onOpenPlugins={pluginsAvailable ? handleDrawerOpenPlugins : undefined}
      onOpenUsageQuota={hasOpenUsageQuota ? handleDrawerOpenUsageQuota : undefined}
      onOpenHostSwitcher={hasOpenHostSwitcher ? handleDrawerOpenHostSwitcher : undefined}
      onOpenAbout={hasOpenAbout ? stableOnOpenAbout : undefined}
      onOpenAttentionInbox={openAttentionInbox}
      onOpenSettings={handleDrawerOpenSettings}
      onSelect={handleDrawerSelect}
      onNewSession={handleDrawerNewSession}
      onHandoffSession={handleOpenHandoff}
    />
  )

  return (
    <MarkdownLinkProvider onLinkPress={openLink} canStatFiles={pluginsAvailable}>
      <View style={styles.flex}>
        <NavigationFocusProvider value={active && (!sessionsOpen || splitNav)}>
          <KeyboardInset>
            <BlurTargetView ref={drawerGlassTarget} collapsable={false} style={styles.chatGlassFrame}>
            {/* While the overlay drawer records this subtree, every header inside it
                (empty state, bot mode, …) suspends its own BlurView. */}
            <HeaderBlurSuppressor active={!splitNav && (sessionsOpen || drawerDraggingOpen)}>
            <Animated.View
              key="chat-layout"
              collapsable={false}
              style={[
                styles.splitRoot,
                splitNav && styles.splitRootWide,
                shouldTranslateOverlayChat(splitNav, sessionsOpen, drawerDraggingOpen)
                  && { transform: [{ translateX: chatTranslateX }] },
              ]}
              pointerEvents={sessionsOpen && !splitNav ? 'none' : 'auto'}
              accessibilityElementsHidden={sessionsOpen && !splitNav}
              importantForAccessibility={sessionsOpen && !splitNav ? 'no-hide-descendants' : 'auto'}
            >
              {splitNav && <View style={[styles.splitSidebar, width >= 1000 && styles.splitSidebarWide]}>{renderDrawer(true)}</View>}
              {botMode ? (
                <BotChatImageProvider hostId={hostId} connected={pluginsAvailable}>
                  <BotModeBackHandler
                    active={active}
                    splitNav={splitNav}
                    drawerOpenRef={drawerOpenRef}
                    drawerBackRef={drawerBackRef}
                    onOpenSessionsDrawer={openSessionsDrawer}
                    onBack={switchToAgentMode}
                  />
                  <View style={styles.splitMain} {...botSwipeRightTouchProps}>
                    <BotModeScreen
                      selectedId={botConversationId}
                      onSelect={handleBotSelect}
                      onAgentMode={switchToAgentMode}
                      onOpenDrawer={openSessionsDrawer}
                      onDeviceInfo={handleBotDeviceInfo}
                      onMore={handleBotMore}
                      splitView={splitNav}
                      drawerOpen={sessionsOpen || splitNav}
                      screenActive={active && (!sessionsOpen || splitNav)}
                    />
                  </View>
                </BotChatImageProvider>
              ) : (
                <ChatConversationPane
                  bodySearchTarget={bodySearchTarget}
                  clearBodySearchTarget={clearBodySearchTarget}
                  active={active}
                  suppressAutoSelect={suppressAutoSelect}
                  splitNav={splitNav}
                  sessionsOpen={sessionsOpen}
                  onInboundShareApplied={handleInboundShareApplied}
                  drawerOpenRef={drawerOpenRef}
                  drawerBackRef={drawerBackRef}
                  cancelScrollRef={cancelScrollRef}
                  onDrawerClosedRef={onDrawerClosedRef}
                  closeMentionRef={closeMentionRef}
                  openFileLinkRef={openFileLinkRef}
                  lastAgentSessionByScopeRef={lastAgentSessionByScopeRef}
                  onOpenLink={openLink}
                  onOpenSessionsDrawer={openSessionsDrawer}
                  onOpenAttentionInbox={openAttentionInbox}
                  openSwipeHandlers={openSwipeHandlers}
                  onOpenHandoff={handleOpenHandoff}
                  onBack={stableOnBack}
                  onNewSession={hasNewSession ? stableOnNewSession : undefined}
                  composerFocusRevision={composerFocusRevision}
                  onOpenWorkspaces={hasOpenWorkspaces ? stableOnOpenWorkspaces : undefined}
                  onOpenHostSwitcher={hasOpenHostSwitcher ? stableOnOpenHostSwitcher : undefined}
                  onOpenUsageQuota={hasOpenUsageQuota ? handleDrawerOpenUsageQuota : undefined}
                />
              )}
            </Animated.View>
            </HeaderBlurSuppressor>
            </BlurTargetView>
          </KeyboardInset>
        </NavigationFocusProvider>
        {!splitNav && renderDrawer(false)}
        {pluginsOpen && <PluginsModal visible={pluginsOpen} onClose={closePluginsModal} />}
        {automationTasksOpen && (
          <AutomationTasksModal
            visible={automationTasksOpen}
            onClose={closeAutomationTasksModal}
            onOpenSession={handleAutomationOpenSession}
            onNewTask={handleAutomationNewTask}
          />
        )}
        {handoffTarget !== undefined && (
          <HandoffModal
            visible={handoffTarget !== undefined}
            sourceSession={handoffTarget?.session}
            sourceWorkspace={handoffTarget?.workspace}
            onClose={closeHandoffModal}
            onCompleted={handleHandoffCompleted}
          />
        )}
      </View>
    </MarkdownLinkProvider>
  )
}

interface BodySearchTarget {
  scope: string
  hostId: string
  sessionId: string
  query: string
  snippet: string
}

interface ChatConversationPaneProps {
  bodySearchTarget?: BodySearchTarget
  clearBodySearchTarget: () => void
  active: boolean
  suppressAutoSelect: boolean
  splitNav: boolean
  sessionsOpen: boolean
  onInboundShareApplied: () => void
  drawerOpenRef: RefObject<boolean>
  drawerBackRef: RefObject<(() => boolean) | undefined>
  cancelScrollRef: MutableRefObject<(() => void) | undefined>
  onDrawerClosedRef: MutableRefObject<(() => void) | undefined>
  closeMentionRef: MutableRefObject<(() => void) | undefined>
  openFileLinkRef: MutableRefObject<((path: string) => void) | undefined>
  lastAgentSessionByScopeRef: MutableRefObject<Record<string, RemoteSession | undefined>>
  onOpenLink: (href: string) => void
  onOpenSessionsDrawer: () => void
  onOpenAttentionInbox: () => void
  openSwipeHandlers: EdgeSwipeHandlers
  onOpenHandoff: (session: RemoteSession, workspace?: WorkspaceView) => void
  onBack: () => void
  onNewSession?: () => void
  composerFocusRevision?: number
  onOpenWorkspaces?: (focusWorkspaceKey?: string) => void
  onOpenHostSwitcher?: () => void
  onOpenUsageQuota?: () => void
}

const ChatConversationPane = memo(function ChatConversationPane({
  bodySearchTarget,
  clearBodySearchTarget,
  active,
  suppressAutoSelect,
  splitNav,
  sessionsOpen,
  onInboundShareApplied,
  drawerOpenRef,
  drawerBackRef,
  cancelScrollRef,
  onDrawerClosedRef,
  closeMentionRef,
  openFileLinkRef,
  lastAgentSessionByScopeRef,
  onOpenLink,
  onOpenSessionsDrawer,
  onOpenAttentionInbox,
  openSwipeHandlers,
  onOpenHandoff,
  onBack,
  onNewSession,
  composerFocusRevision = 0,
  onOpenWorkspaces,
  onOpenHostSwitcher,
  onOpenUsageQuota,
}: ChatConversationPaneProps) {
  const reduceMotion = useReduceMotion()
  const session = useAppStore(state => state.selectedSession)
  const opencodeArchiveSupported = useAppStore(state => state.opencodeArchiveSupported)
  const archivedSessionIds = useAppStore(state => state.archivedSessionIds)
  const pinnedSessionIds = useAppStore(state => state.pinnedSessionIds)
  // Legacy Hosts keep the 8s poll; event-capable Hosts use `$events` + `session/control`.
  // Keep this mounted in chat so subagent/running updates still arrive when list screens unmount.
  useLiveSessionStatus(session !== undefined && (session.backend ?? 'harness') === 'harness')
  const hostId = useAppStore(state => state.selectedDevice?.deviceId)
  const hostName = useAppStore(state => state.selectedDevice?.name)
  const hostPlatform = useAppStore(state => state.selectedDevice?.platform)
  const agentsOnly = useAppStore(state => state.agentsOnly)
  const codexAvailable = useAppStore(state => state.codexAvailable)
  const cursorAvailable = useAppStore(state => state.cursorAvailable)
  const antigravityAvailable = useAppStore(state => state.antigravityAvailable)
  const piAvailable = useAppStore(state => state.piAvailable)
  const opencodeAvailable = useAppStore(state => state.opencodeAvailable)
  const claudeAvailable = useAppStore(state => state.claudeAvailable)
  const hermesAvailable = useAppStore(state => state.hermesAvailable)
  const kimiAvailable = useAppStore(state => state.kimiAvailable)
  const copilotAvailable = useAppStore(state => state.copilotAvailable)
  const customAcpBackends = useAppStore(selectCustomAcpBackends)
  const createWorkspace = useAppStore(state => state.workspaceCreate)
  const messages = useAppStore(state => session === undefined ? EMPTY_CHAT_ITEMS : state.messages[session.sessionId] ?? EMPTY_CHAT_ITEMS)
  const storeError = useAppStore(state => state.error)
  const clearError = useAppStore(state => state.clearError)
  const busy = useAppStore(state => state.busyAction)
  const checkingHost = useAppStore(state => state.startupHostName)
  const autoConnectHost = useBrowseMemory(state => state.autoConnectHost)
  const commandRunning = useAppStore(selectCommandRunning)
  const codexReadySessionId = useAppStore(state => state.codexReadySessionId)
  const acpReadOnly = useAppStore(state => state.acpReadOnlySessionId !== undefined
    && state.acpReadOnlySessionId === state.selectedSession?.sessionId)
  const connection = useAppStore(state => state.connection)
  const hostWorkspaceGit = useAppStore(state => state.hostWorkspaceGit)
  const hostWorkspaceGitTurns = useAppStore(state => state.hostWorkspaceGitTurns)
  const imageGeneration = chatImageConnectionGeneration()
  const imageLoader = useMemo(() => session === undefined || connection.phase !== 'connected'
    ? undefined : sessionChatImageLoader(session), [session?.sessionId, session?.backend, hostId, imageGeneration, connection.phase])
  const historyTurnIncomplete = useAppStore(state => state.historyTurnIncomplete)
  const historyHasMore = useAppStore(state => state.historyHasMore)
  const historyLoadingOlder = useAppStore(state => state.historyLoadingOlder)
  const oldestLoadedSeq = useAppStore(state => state.oldestLoadedSeq)
  const sessionModels = useAppStore(state => state.sessionModels)
  const modelSelecting = useAppStore(state => state.modelSelecting)
  const permissionSelecting = useAppStore(state => state.permissionSelecting)
  const sendMessage = useAppStore(state => state.sendMessage)
  const stopSession = useAppStore(state => state.stopSession)
  const reconnect = useAppStore(state => state.reconnect)
  const openSession = useAppStore(state => state.openSession)
  const respondApproval = useAppStore(state => state.respondApproval)
  const respondQuestion = useAppStore(state => state.respondQuestion)
  const loadOlderHistory = useAppStore(state => state.loadOlderHistory)
  const selectModel = useAppStore(state => state.selectModel)
  const selectPermission = useAppStore(state => state.selectPermission)
  const loadAgentPresets = useAppStore(state => state.loadAgentPresets)
  const selectAgentPreset = useAppStore(state => state.selectAgentPreset)
  const createSession = useAppStore(state => state.createSession)
  const refreshWorkspaces = useAppStore(state => state.refreshWorkspaces)
  const archiveSession = useAppStore(state => state.archiveSession)
  const unarchiveSession = useAppStore(state => state.unarchiveSession)
  const pinSession = useAppStore(state => state.pinSession)
  const unpinSession = useAppStore(state => state.unpinSession)
  const workspaces = useAppStore(state => state.workspaces)
  const sessions = useAppStore(state => state.sessions)
  const agentPresetOptions = useAppStore(state => state.agentPresetOptions)
  const agentPresetLoading = useAppStore(state => state.agentPresetLoading)
  const agentPresetSelecting = useAppStore(state => state.agentPresetSelecting)
  const agentTeamToggling = useAppStore(state => state.agentTeamToggling)
  const setAgentTeamEnabled = useAppStore(state => state.setAgentTeamEnabled)
  const quickPromptActionMode = useAppStore(state => state.quickPromptActionMode)
  const setQuickPromptActionMode = useAppStore(state => state.setQuickPromptActionMode)
  const previewImageUri = useAppStore(state => state.previewImageUri)
  const setPreviewImageUri = useAppStore(state => state.setPreviewImageUri)
  // Lightbox grows from the tap instead of a whole-screen cross fade.
  const lightboxMotion = useRef(new Animated.Value(0)).current
  useEffect(() => {
    if (previewImageUri === undefined) return
    lightboxMotion.setValue(0)
    const animation = Animated.timing(lightboxMotion, {
      toValue: 1,
      duration: resolveMotion('fullscreen', reduceMotion).duration,
      easing: Easing.bezier(...easingCurve('expand')),
      useNativeDriver: true,
    })
    animation.start()
    return () => animation.stop()
  }, [previewImageUri, lightboxMotion, reduceMotion])
  const memoryScope = browseScope(useAppStore.getState())
  const memoryKey = browseKey(memoryScope, session?.sessionId ?? '')
  const draft = useBrowseMemory(state => state.entries[memoryKey]?.draft ?? '')
  const memoryError = useBrowseMemory(state => state.error)
  const setDraft = (value: string) => updateBrowseEntry(memoryScope, session?.sessionId ?? '', {draft: value})
  const [trajectory, setTrajectory] = useState(false)
  const trajectoryRef = useRef(trajectory)
  trajectoryRef.current = trajectory
  // Enter-only motion for the transcript <-> trajectory swap. Both views keep
  // their own scroll state; only the incoming view moves.
  const trajectoryMotion = useRef(new Animated.Value(1)).current
  const trajectoryMountedRef = useRef(false)
  useEffect(() => {
    if (!trajectoryMountedRef.current) {
      trajectoryMountedRef.current = true
      return
    }
    trajectoryMotion.setValue(0)
    const animation = Animated.timing(trajectoryMotion, {
      toValue: 1,
      duration: resolveMotion('fullscreen', reduceMotion).duration,
      easing: Easing.bezier(...easingCurve('expand')),
      useNativeDriver: true,
    })
    animation.start()
    return () => animation.stop()
  }, [trajectory, trajectoryMotion, reduceMotion])

  const [pendingHandoffPreviewOpen, setPendingHandoffPreviewOpen] = useState(false)
  const [sessionInfoOpen, setSessionInfoOpen] = useState(false)

  // Web-style blue marks: `/` commands and `@` references render in accent blue.
  const images = useBrowseMemory(state => state.entries[memoryKey]?.images ?? EMPTY_IMAGES)
  const setImages = (value: PromptImage[] | ((previous: PromptImage[]) => PromptImage[])) => {
    const previous = useBrowseMemory.getState().entries[memoryKey]?.images ?? EMPTY_IMAGES
    updateBrowseEntry(memoryScope, session?.sessionId ?? '', {images: typeof value === 'function' ? value(previous) : value})
  }
  const quotes = useBrowseMemory(state => state.entries[memoryKey]?.quotes ?? EMPTY_QUOTES)
  const setQuotes = useCallback((value: string[] | ((previous: string[]) => string[])) => {
    const previous = useBrowseMemory.getState().entries[memoryKey]?.quotes ?? EMPTY_QUOTES
    updateBrowseEntry(memoryScope, session?.sessionId ?? '', {quotes: typeof value === 'function' ? value(previous) : value})
  }, [memoryKey, memoryScope, session?.sessionId])
  const pendingHandoff = useBrowseMemory(state => state.entries[memoryKey]?.handoff)
  const storedHandoffOrigin = useBrowseMemory(state =>
    session === undefined ? undefined : state.handoffOrigins[memoryScope]?.[session.sessionId],
  )
  const effectiveStoredOrigin = useMemo(
    () => storedHandoffOrigin ?? (pendingHandoff === undefined ? undefined : {
      sourceBackend: pendingHandoff.meta.sourceBackend,
      targetBackend: pendingHandoff.meta.targetBackend,
      sourceSessionId: pendingHandoff.meta.sourceSessionId,
      ...(pendingHandoff.meta.sourceTitle !== undefined ? { sourceTitle: pendingHandoff.meta.sourceTitle } : {}),
      preset: pendingHandoff.meta.preset,
      createdAt: pendingHandoff.meta.createdAt,
    }),
    [storedHandoffOrigin, pendingHandoff],
  )
  const setPendingHandoff = (value?: PendingHandoffDraft) => {
    updateBrowseEntry(memoryScope, session?.sessionId ?? '', { handoff: value })
  }
  useEffect(() => {
    if (pendingHandoff === undefined) setPendingHandoffPreviewOpen(false)
  }, [pendingHandoff, session?.sessionId, hostId])
  const [modelPickerOpen, setModelPickerOpen] = useState(false)
  const [permissionPickerOpen, setPermissionPickerOpen] = useState(false)
  const [reconnectingSession, setReconnectingSession] = useState(false)
  const connectionRetrying = reconnectingSession || connection.phase === 'connecting' || connection.phase === 'reconnecting'
  const loadingSession = session !== undefined && busy === `session:${session.sessionId}`
  const canOpenModelPicker = sessionModels !== undefined && !loadingSession && !connectionRetrying
  const canOpenPermissionPicker = session !== undefined && sessionPermissions(session) !== undefined
  const modelPickerVisible = modelPickerOpen && canOpenModelPicker
  const permissionPickerVisible = permissionPickerOpen && canOpenPermissionPicker
  useEffect(() => {
    if (!canOpenModelPicker) setModelPickerOpen(false)
  }, [canOpenModelPicker])
  useEffect(() => {
    if (!canOpenPermissionPicker) setPermissionPickerOpen(false)
  }, [canOpenPermissionPicker])
  const mentionInput = useChatMentions({
    session, sessions, workspaces, connectionPhase: connection.phase, draft, setDraft,
    setPermissionPickerOpen, setModelPickerOpen,
    canOpenModelPicker, canOpenPermissionPicker,
  })
  const { composerInputRef, draftRef, mentionType, setMentionType, applyDraft, closeMention, resetSelection } = mentionInput
  useEffect(() => {
    closeMentionRef.current = closeMention
    return () => {
      if (closeMentionRef.current === closeMention) closeMentionRef.current = undefined
    }
  }, [closeMentionRef, closeMention])
  const lastQuoteStateRef = useRef({ key: memoryKey, count: quotes.length })
  useEffect(() => {
    const previous = lastQuoteStateRef.current
    lastQuoteStateRef.current = { key: memoryKey, count: quotes.length }
    if (previous.key === memoryKey && quotes.length > previous.count) {
      const frame = requestAnimationFrame(() => composerInputRef.current?.focus())
      return () => cancelAnimationFrame(frame)
    }
    return undefined
  }, [memoryKey, quotes.length, composerInputRef])

  const acpReadOnlyRef = useRef(acpReadOnly)
  acpReadOnlyRef.current = acpReadOnly
  useEffect(() => {
    if (Platform.OS !== 'android') return
    const applyProcessText = (text: string | null | undefined) => {
      if (acpReadOnlyRef.current || !text) return
      const trimmed = text.trim()
      if (trimmed.length === 0) return
      setTrajectory(false)
      setSearchOpen(false)
      setToolsMode(undefined)
      setFilesInitialPath(undefined)
      setChangesInitialTurnId(undefined)
      setPreviewFilePath(undefined)
      setQuotes(current => [...current, trimmed])
    }
    if (NativeModules.DshProcessText?.getInitialText) {
      NativeModules.DshProcessText.getInitialText().then(applyProcessText).catch(() => {})
    }

    const sub = DeviceEventEmitter.addListener('onProcessText', applyProcessText)

    return () => {
      sub.remove()
    }
  }, [setQuotes])
  const [stagedFiles, setStagedFiles] = useState<StagedFile[]>([])
  const [uploadingFiles, setUploadingFiles] = useState(false)
  const [uploadProgress, setUploadProgress] = useState<UploadProgress>()
  const uploadingRef = useRef(false)
  const submittingRef = useRef<symbol | undefined>(undefined)
  const uploadControllerRef = useRef<AbortController | undefined>(undefined)
  const sessionGenerationRef = useRef(0)
  useLayoutEffect(() => {
    let lastSessionId = useAppStore.getState().selectedSession?.sessionId
    return useAppStore.subscribe((state) => {
      const currentId = state.selectedSession?.sessionId
      if (currentId !== lastSessionId) {
        lastSessionId = currentId
        sessionGenerationRef.current += 1
        uploadControllerRef.current?.abort()
        setUploadProgress(prev => (prev === undefined ? prev : undefined))
        setStagedFiles(prev => (prev.length === 0 ? prev : []))
      }
    })
  }, [])
  useEffect(() => () => { uploadControllerRef.current?.abort() }, [])
  useEffect(() => {
    if (connection.phase !== 'connected') uploadControllerRef.current?.abort()
  }, [connection.phase])
  const { attachmentPicking, pickImages, takePhoto, pickFiles } = useChatAttachments({
    session, memoryKey, images, setImages, stagedFiles, setStagedFiles, sessionGenerationRef,
  })
  const stagedFilesRef = useRef(stagedFiles)
  stagedFilesRef.current = stagedFiles
  const applyDraftRef = useRef(applyDraft)
  applyDraftRef.current = applyDraft
  const setImagesRef = useRef(setImages)
  setImagesRef.current = setImages
  const onInboundShareAppliedRef = useRef(onInboundShareApplied)
  onInboundShareAppliedRef.current = onInboundShareApplied
  const inboundShareApplyingRef = useRef(false)
  // Apply inbound share only after the user confirms a session (never the ambient chat).
  // Keep deps to session identity only: setImages/applyDraft are re-created each render and
  // must not abort an in-flight apply (pending is consumed only after a successful commit).
  useEffect(() => {
    if (session === undefined) return
    const targetSessionId = session.sessionId
    const targetMemoryKey = memoryKey
    let active = true
    const applyPending = async () => {
      if (inboundShareApplyingRef.current) return
      const pick = getInboundSharePickState()
      const pending = getPendingInboundShare()
      if (pending === undefined) return
      if (pick.applySessionId === undefined || pick.applySessionId !== targetSessionId) return
      const store = useAppStore.getState()
      const liveSession = store.selectedSession
      if (liveSession === undefined || liveSession.sessionId !== targetSessionId) return
      if (pick.applyDeviceId !== undefined && store.selectedDevice?.deviceId !== pick.applyDeviceId) return
      inboundShareApplyingRef.current = true
      try {
        const canAttachImages = sessionImageLimits(liveSession) !== undefined
          || liveSession.backend === 'antigravity' || liveSession.backend === 'hermes'
          || liveSession.backend === 'kimi' || liveSession.backend === 'codex'
        const transport = store.connection.stats
        const baselineDraft = useBrowseMemory.getState().entries[targetMemoryKey]?.draft ?? ''
        const baselineImages = useBrowseMemory.getState().entries[targetMemoryKey]?.images ?? EMPTY_IMAGES
        const baselineFiles = stagedFilesRef.current
        const staged = await applyInboundShareToComposer({
          payload: pending,
          session: liveSession,
          draft: baselineDraft,
          images: baselineImages,
          stagedFiles: baselineFiles,
          transportMode: transport.mode,
          memberRelayUpload: transport.memberRelayUpload,
          maxUploadBytes: transport.maxUploadBytes,
          canAttachImages,
        })
        const latest = useAppStore.getState()
        const latestPick = getInboundSharePickState()
        const stillTargeted = latest.selectedSession?.sessionId === targetSessionId
          && latestPick.applySessionId === targetSessionId
          && (latestPick.applyDeviceId === undefined || latest.selectedDevice?.deviceId === latestPick.applyDeviceId)
          && getPendingInboundShare()?.id === pending.id
        if (!stillTargeted) {
          // Left the confirmed Host/session while reading — keep pending and re-open session pick.
          if (getPendingInboundShare()?.id === pending.id) reopenInboundShareSessionPick()
          return
        }
        // Merge into the live composer so concurrent draft/attachment edits are preserved
        // and user-removed attachments are not restored from the pre-read snapshot.
        const liveDraft = useBrowseMemory.getState().entries[targetMemoryKey]?.draft ?? ''
        const liveImages = useBrowseMemory.getState().entries[targetMemoryKey]?.images ?? EMPTY_IMAGES
        const liveFiles = stagedFilesRef.current
        const nextDraft = appendSharedTextToDraft(liveDraft, staged.sharedTexts)
        const nextImages = staged.addedImages.length > 0 ? [...liveImages, ...staged.addedImages] : liveImages
        const nextFiles = staged.addedFiles.length > 0 ? [...liveFiles, ...staged.addedFiles] : liveFiles
        if (nextDraft !== liveDraft) applyDraftRef.current(nextDraft)
        if (nextImages !== liveImages) setImagesRef.current(nextImages)
        if (nextFiles !== liveFiles) setStagedFiles(nextFiles)
        consumePendingInboundShare()
        if (staged.applied || nextDraft !== liveDraft || nextImages !== liveImages || nextFiles !== liveFiles) {
          onInboundShareAppliedRef.current()
          requestAnimationFrame(() => composerInputRef.current?.focus())
        }
      } finally {
        inboundShareApplyingRef.current = false
      }
    }
    void applyPending()
    const stopShare = subscribeInboundShare(() => { if (active) void applyPending() })
    const stopPick = subscribeInboundSharePick(() => { if (active) void applyPending() })
    return () => {
      active = false
      stopShare()
      stopPick()
    }
  }, [session?.sessionId, memoryKey, composerInputRef])
  const [plusMenuOpen, setPlusMenuOpen] = useState(false)
  const plusMenuActions = useRef(createModalActionQueue(Platform.OS === 'ios')).current
  useEffect(() => () => plusMenuActions.cancel(), [plusMenuActions])
  const sessionInfoActions = useRef(createModalActionQueue(Platform.OS === 'ios')).current
  useEffect(() => () => sessionInfoActions.cancel(), [sessionInfoActions])
  const headerPopoverActions = useRef(createModalActionQueue(Platform.OS === 'ios')).current
  useEffect(() => () => headerPopoverActions.cancel(), [headerPopoverActions])
  const fileViewerActions = useRef(createModalActionQueue(Platform.OS === 'ios')).current
  useEffect(() => () => fileViewerActions.cancel(), [fileViewerActions])
  const newSessionAgentPickerActions = useRef(createModalActionQueue(Platform.OS === 'ios')).current
  useEffect(() => () => newSessionAgentPickerActions.cancel(), [newSessionAgentPickerActions])
  const newSessionProjectPickerActions = useRef(createModalActionQueue(Platform.OS === 'ios')).current
  useEffect(() => () => newSessionProjectPickerActions.cancel(), [newSessionProjectPickerActions])
  const blankSessionActionInFlightRef = useRef(false)
  const [blankSessionSwitchingSlot, setBlankSessionSwitchingSlot] = useState<NewSessionSwitchingSlot | undefined>(undefined)
  const blankSessionSwitching = blankSessionSwitchingSlot !== undefined
  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])
  const [recentSendKey, setRecentSendKey] = useState<string>()
  const sendGraceTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  useEffect(() => {
    setRecentSendKey(undefined)
    return () => clearTimeout(sendGraceTimer.current)
  }, [memoryKey])
  const quoteFocusTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const searchFocusTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  useEffect(() => () => {
    if (quoteFocusTimerRef.current !== undefined) {
      clearTimeout(quoteFocusTimerRef.current)
      quoteFocusTimerRef.current = undefined
    }
    if (searchFocusTimerRef.current !== undefined) {
      clearTimeout(searchFocusTimerRef.current)
      searchFocusTimerRef.current = undefined
    }
  }, [])
  const [sheetAnchor, setSheetAnchor] = useState<Rect>()
  const composerAnchorRef = useRef<View>(null)
  const [referenceChatOpen, setReferenceChatOpen] = useState(false)
  const [stagedReferences, setStagedReferences] = useState<ReferenceChatCandidate[]>([])
  // A cleared or replaced draft can be submitted even while /compact polls.
  // Keep the guard across unrelated renders to reject duplicate taps.
  useLayoutEffect(() => {
    submittingRef.current = undefined
  }, [memoryKey, draft, quotes, images, stagedFiles, stagedReferences, pendingHandoff])

  const [modePickerOpen, setModePickerOpen] = useState(false)
  const [newSessionAgentPickerOpen, setNewSessionAgentPickerOpen] = useState(false)
  const [newSessionProjectPickerOpen, setNewSessionProjectPickerOpen] = useState(false)
  const [newSessionCreateWorkspaceOpen, setNewSessionCreateWorkspaceOpen] = useState(false)
  const [headerPopoverView, setHeaderPopoverView] = useState<HeaderPopoverView | null>(null)
  const [searchOpen, setSearchOpen] = useState(false)
  const [searchQuery, setSearchQuery] = useState('')
  const [debouncedSearchQuery, setDebouncedSearchQuery] = useState('')
  const [activeMatchIndex, setActiveMatchIndex] = useState(-1)
  const searchInputRef = useRef<TextInput>(null)
  const prevSearchQueryRef = useRef('')
  const [toolPickerOpen, setToolPickerOpen] = useState(false)
  const toolPickerActions = useRef(createModalActionQueue(Platform.OS === 'ios')).current
  useEffect(() => () => toolPickerActions.cancel(), [toolPickerActions])
  const [toolsMode, setToolsMode] = useState<SessionToolsMode>()
  const [filesInitialPath, setFilesInitialPath] = useState<string>()
  const [changesInitialTurnId, setChangesInitialTurnId] = useState<string>()
  const [reviewCommentsBySession, setReviewCommentsBySession] = useState<Record<string, DiffReviewComment[]>>({})
  const [turnDiffsBySession, setTurnDiffsBySession] = useState<Record<string, WorkspaceGitTurnSummary[]>>({})
  const [previewFilePath, setPreviewFilePath] = useState<string>()
  const { promptsPickerOpen, setPromptsPickerOpen, customPrompts, promptEditing,
    setPromptEditing, promptsManagerOpen, setPromptsManagerOpen, promptsLoading, savePromptEdit, deletePrompt, undoPrompt } = useChatPrompts(connection.phase)
  const [permissionOptions, setPermissionOptions] = useState<PermissionSelect['options']>()
  const [permissionError, setPermissionError] = useState<string>()
  const [permissionRevision, setPermissionRevision] = useState(0)
  const [permissionLoading, setPermissionLoading] = useState(false)
  const inlinePermissionOptions = session?.projections?.values?.permissions
  useEffect(() => {
    setPermissionOptions(undefined)
    setPermissionError(undefined)
    setPermissionLoading(false)
    if (session === undefined || (session.backend !== undefined && session.backend !== 'harness') || connection.phase !== 'connected') return
    const projected = sessionPermissions(session)
    if (projected === undefined || projected.options.length > 0) return
    const controller = new AbortController()
    setPermissionLoading(true)
    void Promise.resolve().then(() => requireSessionTools(session.sessionId).permissionOptions(controller.signal))
      .then(options => { if (!controller.signal.aborted) setPermissionOptions(options) })
      .catch(() => { if (!controller.signal.aborted) setPermissionError(strings.tools.permissionUnavailable) })
      .finally(() => { if (!controller.signal.aborted) setPermissionLoading(false) })
    return () => controller.abort()
  }, [session?.sessionId, session?.backend, inlinePermissionOptions, connection.phase, permissionPickerOpen, permissionRevision])
  // A carrier drop must not close the full-screen editor: the draft stays
  // editable offline, so only a conversation change collapses it.
  useEffect(() => {
    setToolsMode(undefined)
    setPreviewFilePath(undefined)
    setFilesInitialPath(undefined)
    setChangesInitialTurnId(undefined)
  }, [session?.sessionId, connection.phase])
  const lastTurnDiffHostRef = useRef(hostId)
  useEffect(() => {
    if (hostId === lastTurnDiffHostRef.current) return
    lastTurnDiffHostRef.current = hostId
    setReviewCommentsBySession({})
    setTurnDiffsBySession({})
  }, [hostId])
  useEffect(() => { setComposerExpanded(false) }, [session?.sessionId])
  // Fetch mode options only when a non-Codex session is active.
  // ACP sessions already receive modes from dsh/sessionHistory during openSession,
  // so avoid racing openSession or re-querying once populated.
  const hasAgentPresets = agentPresetOptions !== undefined
  const isOpeningAcpSession = session !== undefined && isAcpManagedBackend(session.backend) && busy === `session:${session.sessionId}`
  useEffect(() => {
    if (!shouldLoadAgentPresets({
      phase: connection.phase,
      sessionId: session?.sessionId,
      backend: session?.backend,
      hasPresets: hasAgentPresets,
      isOpeningAcpSession,
      storeError: useAppStore.getState().error,
    })) return
    void loadAgentPresets()
  }, [connection.phase, session?.sessionId, session?.backend, hasAgentPresets, isOpeningAcpSession, loadAgentPresets])
  const [composerExpanded, setComposerExpanded] = useState(false)
  const [newSessionPending, setNewSessionPending] = useState(false)
  const creatingSessionRef = useRef(false)
  const lastNewSessionTimeRef = useRef(0)
  // Keep pending decisions outside both iOS scroll views. Leave the store
  // untouched so settled approvals reappear in their original transcript order.
  const { transcript, approval, approvalCount } = useMemo(() => {
    const isPending = (item: ChatItem): item is ApprovalActivity =>
      item.kind === 'approval' && item.outcome === undefined && item.sessionId === session?.sessionId
    const approval = Platform.OS === 'ios' ? messages.find(isPending) : undefined
    if (!approval) return { transcript: messages, approval, approvalCount: 0 }
    const transcript = messages.filter(item => !isPending(item))
    return { transcript, approval, approvalCount: messages.length - transcript.length }
  }, [messages, session?.sessionId])
  const { visibleMessages, chunkedSections, turnUsageByTurn, uiBySection, visibleUiIds, queueItems, childSessions, teamState } = useChatTranscript({ session, sessions, messages: transcript, hostId })
  const [dismissedQuestion, setDismissedQuestion] = useState<string>()
  const replyQuestion = useMemo(
    () => acpReadOnly ? undefined : textReplyOptions(messages),
    [messages, acpReadOnly],
  )
  const replyKey = replyQuestion && JSON.stringify([memoryKey, replyQuestion])
  const searchActive = searchOpen && !trajectory
  const panelOpen = composerExpanded || plusMenuOpen || modelPickerVisible || modePickerOpen || permissionPickerVisible
    || newSessionAgentPickerOpen || newSessionProjectPickerOpen || newSessionCreateWorkspaceOpen
    || headerPopoverView !== null || toolPickerOpen || toolsMode !== undefined || previewFilePath !== undefined || trajectory || mentionType !== null
    || promptsPickerOpen || promptsManagerOpen || promptEditing !== null || sessionInfoOpen
    || pendingHandoffPreviewOpen

  useEffect(() => {
    setHeaderPopoverView(null)
    setModelPickerOpen(false)
    setPermissionPickerOpen(false)
    setNewSessionAgentPickerOpen(false)
    setNewSessionProjectPickerOpen(false)
    setNewSessionCreateWorkspaceOpen(false)
    setSearchOpen(false)
    setSearchQuery('')
    setDebouncedSearchQuery('')
    setActiveMatchIndex(-1)
  }, [session?.sessionId, hostId])

  useEffect(() => {
    if (trajectory) {
      setSearchOpen(false)
      setSearchQuery('')
      setDebouncedSearchQuery('')
      setActiveMatchIndex(-1)
    }
  }, [trajectory])

  useEffect(() => {
    if (!searchOpen) {
      setDebouncedSearchQuery('')
      return
    }
    if (searchQuery.trim().length === 0) {
      setDebouncedSearchQuery('')
      return
    }
    const timer = setTimeout(() => {
      setDebouncedSearchQuery(searchQuery)
    }, 120)
    return () => clearTimeout(timer)
  }, [searchOpen, searchQuery])

  const { listRef, readingListKey, initialContentOffset, displaySections, initialNumToRender, windowSize, maintainVisibleContentPosition, viewability, awayFromLatest, newContent, jumpToLatest, scrollToSectionKey, onScrollToIndexFailed, beginSendScroll,
    onListLayout, onListContentSizeChange, onListScroll, onListDragEnd, onListMomentumEnd,
    onScrollBeginDrag, onMomentumScrollBegin, hasHiddenSections, showOlder } = useChatScroll({
    session, messages, visibleMessages, visibleSections: chunkedSections, memoryScope, memoryKey,
    panelOpen, searchActive, historyLoadingOlder, busy, setTrajectory,
    loadOlder: historyHasMore && connection.phase === 'connected' ? loadOlderHistory : undefined,
    drawerOpenRef, cancelScrollRef, onDrawerClosedRef,
  })

  const showCompleteTurn = historyTurnIncomplete && !hasHiddenSections
  const normalizedSearchQuery = searchActive ? normalizeSearchQuery(debouncedSearchQuery) : ''
  const indexSearch = useMemo(
    () => normalizedSearchQuery ? createChatSearchIndexer(normalizedSearchQuery, parseMarkdownBlocks) : undefined,
    [normalizedSearchQuery, hostId, session?.sessionId, session?.backend],
  )
  const searchIndex = useMemo(() => indexSearch?.(chunkedSections), [chunkedSections, indexSearch])
  const searchMatchCount = searchIndex?.matches.length ?? 0
  const handoffBadge = useMemo(
    () => (session === undefined ? undefined : resolveSessionHandoffBadge(session, effectiveStoredOrigin, visibleMessages)),
    [session, effectiveStoredOrigin, visibleMessages],
  )
  const chatSessionTitle = useMemo(
    () => (session === undefined ? strings.sessions.newSession : sessionTitle(session, handoffBadge?.origin, visibleMessages)),
    [session, handoffBadge?.origin, visibleMessages],
  )
  const handoffSourceLabel = handoffBadge === undefined
    ? undefined
    : handoffBadge.sourceBackend !== undefined
      ? harnessDisplayName(handoffBadge.sourceBackend)
      : ''

  useEffect(() => {
    if (!searchActive || searchIndex === undefined) {
      prevSearchQueryRef.current = normalizedSearchQuery
      setActiveMatchIndex(-1)
      return
    }
    if (prevSearchQueryRef.current !== normalizedSearchQuery) {
      prevSearchQueryRef.current = normalizedSearchQuery
      if (bodySearchTarget !== undefined) return
      const initialIdx = resolveInitialSearchIndex(searchIndex.matches.length)
      setActiveMatchIndex(initialIdx)
      const initialMatch = initialIdx >= 0 ? searchIndex.matches[initialIdx] : undefined
      if (initialMatch !== undefined) {
        scrollToSectionKey(initialMatch.sectionKey)
      }
      return
    }
    setActiveMatchIndex(prev => clampSearchIndex(prev, searchIndex.matches.length))
  }, [bodySearchTarget, searchActive, normalizedSearchQuery, searchIndex, scrollToSectionKey])

  const searchedHistory = useRef<{ target: typeof bodySearchTarget; cursor?: number }>({ target: undefined })
  useEffect(() => {
    if (bodySearchTarget === undefined || (!splitNav && sessionsOpen)) return
    if (bodySearchTarget.scope !== memoryScope || bodySearchTarget.hostId !== hostId || bodySearchTarget.sessionId !== session?.sessionId) {
      clearBodySearchTarget()
      return
    }
    if (searchedHistory.current.target !== bodySearchTarget) {
      searchedHistory.current = { target: bodySearchTarget }
      setTrajectory(false)
      setSearchOpen(true)
      setSearchQuery(bodySearchTarget.query)
      setDebouncedSearchQuery(bodySearchTarget.query)
      return
    }
    if (!searchActive || normalizedSearchQuery !== bodySearchTarget.query) return
    const matches = searchIndex?.matches ?? []
    const context = bodySearchTarget.snippet.replace(/^[…\s]+|[…\s]+$/gu, '')
    const contextKeys = context && context !== bodySearchTarget.query
      ? buildChatSearchIndex(chunkedSections, context, parseMarkdownBlocks).countBySectionKey
      : undefined
    const canPage = historyHasMore && oldestLoadedSeq !== undefined && connection.phase === 'connected'
      && searchedHistory.current.cursor !== oldestLoadedSeq
    let contextualIndex = -1
    if (contextKeys) {
      for (let index = matches.length - 1; index >= 0; index--) {
        if (contextKeys.has(matches[index]!.sectionKey)) {
          contextualIndex = index
          break
        }
      }
    }
    const matchIndex = contextualIndex >= 0 ? contextualIndex
      : contextKeys === undefined || (!canPage && !historyLoadingOlder) ? resolveInitialSearchIndex(matches.length) : -1
    const match = matches[matchIndex]
    if (match !== undefined) {
      setActiveMatchIndex(matchIndex)
      scrollToSectionKey(match.sectionKey)
      clearBodySearchTarget()
    } else if (!historyLoadingOlder) {
      if (!canPage) {
        clearBodySearchTarget()
        return
      }
      searchedHistory.current.cursor = oldestLoadedSeq
      void loadOlderHistory()
    }
  }, [bodySearchTarget, chunkedSections, clearBodySearchTarget, connection.phase, historyHasMore, historyLoadingOlder,
    hostId, loadOlderHistory, memoryScope, normalizedSearchQuery, oldestLoadedSeq, scrollToSectionKey, searchActive,
    searchIndex, session?.sessionId, sessionsOpen, splitNav])

  const activeMatch = searchIndex !== undefined && activeMatchIndex >= 0 && activeMatchIndex < searchIndex.matches.length
    ? searchIndex.matches[activeMatchIndex]
    : undefined

  const openSearchInChat = () => {
    if (trajectory || visibleMessages.length === 0) return
    setSearchOpen(true)
    if (searchFocusTimerRef.current !== undefined) clearTimeout(searchFocusTimerRef.current)
    searchFocusTimerRef.current = setTimeout(() => {
      searchFocusTimerRef.current = undefined
      searchInputRef.current?.focus()
    }, Platform.OS === 'ios' ? 60 : 40)
  }

  const closeSearchInChat = () => {
    clearBodySearchTarget()
    if (searchFocusTimerRef.current !== undefined) {
      clearTimeout(searchFocusTimerRef.current)
      searchFocusTimerRef.current = undefined
    }
    Keyboard.dismiss()
    setSearchOpen(false)
    setSearchQuery('')
    setDebouncedSearchQuery('')
    setActiveMatchIndex(-1)
  }

  const handleAskAgentSelection = useCallback((selectedText: string) => {
    const trimmed = selectedText.trim()
    if (trimmed.length === 0) return
    setTrajectory(false)
    setSearchOpen(false)
    setToolsMode(undefined)
    setFilesInitialPath(undefined)
    setChangesInitialTurnId(undefined)
    setPreviewFilePath(undefined)
    setQuotes(current => [...current, trimmed])
  }, [setQuotes])

  const stepSearch = (direction: 'prev' | 'next') => {
    if (searchIndex === undefined || searchIndex.matches.length === 0) return
    const nextIdx = resolveNextSearchIndex(activeMatchIndex, searchIndex.matches.length, direction)
    setActiveMatchIndex(nextIdx)
    const target = nextIdx >= 0 ? searchIndex.matches[nextIdx] : undefined
    if (target !== undefined) scrollToSectionKey(target.sectionKey)
  }

  const { colors } = useTheme()
  const styles = useThemedStyles(createStyles)
  // Blur target recording the live conversation list; consumed by the
  // mention backdrop's frosted scrim. All consumers keep it a sibling; it
  // must never contain a BlurView itself.
  const conversationGlassTarget = useRef<View>(null)
  // Landscape phones are short: keep the composer compact when the IME is up
  // and let the list use a readable centred column on wide windows.
  const { landscape, compactHeight, height, contentMaxWidth } = useResponsiveLayout()
  const compactComposer = landscape || compactHeight
  const composerInputMaxHeight = compactComposer ? Math.max(48, Math.min(96, Math.round(height * 0.22))) : 126
  const readableColumn = { width: '100%' as const, maxWidth: contentMaxWidth, alignSelf: 'center' as const }

  // Swipe right gesture to open sessions drawer
  const swipeRightTouchProps = useEdgeSwipeOpen(splitNav, drawerOpenRef, trajectoryRef, openSwipeHandlers)

  const stopping = busy === 'stop-session'
  const lastDisplaySectionKey = displaySections[displaySections.length - 1]?.key
  // Artifact changes must invalidate FlatList cells even when their section is
  // reused (a later turn can patch a card owned by an earlier turn).
  const renderChatItem = useCallback(({ item }: { item: DisplayChatSection }) => {
    const sectionHighlight: SearchHighlightState | undefined = searchIndex !== undefined
      && (searchIndex.countBySectionKey.get(item.key) ?? 0) > 0
      ? {
          query: searchIndex.query,
          activeLocalIndex: activeMatch?.sectionKey === item.key ? activeMatch.localIndex : null,
        }
      : undefined
    if (item.kind === 'markdown-chunk') {
      const uiEntry = uiBySection.get(item.sourceKey)
      return (
        <MarkdownChunkRow
          section={item}
          artifacts={uiEntry?.cards ?? EMPTY_UI_ARTIFACTS}
          updatedArtifacts={uiEntry?.pointers ?? EMPTY_UI_ARTIFACTS}
          availableUiIds={visibleUiIds}
          turnUsage={item.turn !== undefined ? turnUsageByTurn.get(item.turn) : undefined}
          searchHighlight={sectionHighlight}
        />
      )
    }
    if (item.kind === 'process-prefix') {
      return (
        <ChatProcessGroup
          items={item.items}
          turn={item.turn}
          artifacts={EMPTY_UI_ARTIFACTS}
          updatedArtifacts={EMPTY_UI_ARTIFACTS}
          availableUiIds={visibleUiIds}
          isTurnRunning={false}
          hiddenResponseItemId={item.hiddenResponseItemId}
          searchHighlight={sectionHighlight}
          onApproval={respondApproval}
          onQuestion={respondQuestion}
        />
      )
    }
    if (item.kind === 'process') {
      return (
        <ChatProcessGroup
          items={item.items}
          turn={item.turn}
          artifacts={uiBySection.get(item.key)?.cards ?? EMPTY_UI_ARTIFACTS}
          updatedArtifacts={uiBySection.get(item.key)?.pointers ?? EMPTY_UI_ARTIFACTS}
          availableUiIds={visibleUiIds}
          isTurnRunning={item.key === lastDisplaySectionKey && (session?.running === true || stopping)}
          turnUsage={turnUsageByTurn.get(item.turn)}
          searchHighlight={sectionHighlight}
          onApproval={respondApproval}
          onQuestion={respondQuestion}
        />
      )
    }
    return <ChatItemView item={item.item} compact={false} searchHighlight={sectionHighlight} onApproval={respondApproval} onQuestion={respondQuestion} />
  }, [activeMatch, lastDisplaySectionKey, respondApproval, respondQuestion, searchIndex, session?.running, stopping, turnUsageByTurn, uiBySection, visibleUiIds])

  // Keep chat's back action at the top of the Android responder stack. The
  // navigator also handles back globally, but a freshly mounted FlatList can
  // otherwise win the first dispatch while its cells are being measured.
  // Back inside a subagent child returns to its parent conversation (the
  // official subagent UI's navigation), instead of leaving the chat entirely.
  const backFromChat = () => {
    if (!splitNav && drawerOpenRef.current) {
      return drawerBackRef.current?.() ?? false
    }
    const parent = session?.backend === 'codex'
      ? codexParentSession(session, sessions)
      : session !== undefined && isSubagentSession(session)
        ? sessions.find(item => item.sessionId === session.parentSessionId)
        : undefined
    if (parent !== undefined) {
      Keyboard.dismiss()
      void openSession(parent)
      return true
    }
    if (!splitNav && !drawerOpenRef.current) {
      onOpenSessionsDrawer()
      return true
    }
    Keyboard.dismiss()
    onBack()
    return true
  }
  const onBackRef = useRef(backFromChat)
  onBackRef.current = backFromChat
  useChatBackHandler(composerInputRef, () => onBackRef.current(), [
    { open: pendingHandoffPreviewOpen, close: () => setPendingHandoffPreviewOpen(false) },
    { open: composerExpanded, close: () => setComposerExpanded(false) },
    { open: plusMenuOpen, close: () => { Keyboard.dismiss(); setPlusMenuOpen(false) } },
    { open: referenceChatOpen, close: () => setReferenceChatOpen(false) },
    { open: newSessionCreateWorkspaceOpen, close: () => setNewSessionCreateWorkspaceOpen(false) },
    { open: newSessionProjectPickerOpen, close: () => setNewSessionProjectPickerOpen(false) },
    { open: newSessionAgentPickerOpen, close: () => setNewSessionAgentPickerOpen(false) },
    { open: modelPickerVisible, close: () => setModelPickerOpen(false) },
    { open: modePickerOpen, close: () => setModePickerOpen(false) },
    { open: permissionPickerVisible, close: () => setPermissionPickerOpen(false) },
    {
      open: headerPopoverView !== null,
      close: () => {
        if (headerPopoverView === 'workspace-from-menu') setHeaderPopoverView('menu')
        else setHeaderPopoverView(null)
      },
    },
    { open: searchOpen, close: closeSearchInChat },
    { open: toolPickerOpen, close: () => setToolPickerOpen(false) },
    { open: promptEditing !== null, close: () => { setPromptEditing(null); setPromptsManagerOpen(true) } },
    { open: promptsManagerOpen, close: () => { setPromptsManagerOpen(false); setPromptsPickerOpen(true) } },
    { open: promptsPickerOpen, close: () => setPromptsPickerOpen(false) },
    { open: previewFilePath !== undefined, close: () => setPreviewFilePath(undefined) },
    { open: toolsMode !== undefined, close: () => { setToolsMode(undefined); setFilesInitialPath(undefined); setChangesInitialTurnId(undefined) } },
    { open: trajectory, close: () => setTrajectory(false) },
  ], active, () => (!splitNav && drawerOpenRef.current ? (drawerBackRef.current?.() ?? false) : false))

  const botTeamState = useBotTeamStore(state => state.state)
  const connected = connection.phase === 'connected' && !reconnectingSession

  const openWorkspaceFile = useCallback((path: string) => {
    setPreviewFilePath(path)
  }, [])

  useEffect(() => {
    openFileLinkRef.current = openWorkspaceFile
    return () => {
      if (openFileLinkRef.current === openWorkspaceFile) {
        openFileLinkRef.current = undefined
      }
    }
  }, [openFileLinkRef, openWorkspaceFile])

  const modelRetry = useAppStore(state => session === undefined || (session.backend ?? 'harness') !== 'harness'
    ? undefined : state.sessionLifecycles[session.sessionId]?.modelRetry)
  const hasActiveChatItem = approval !== undefined || visibleMessages.some(isActiveChatItem)
  const replyActive = connected && (busy === 'send-message' || busy === 'stop-session' || (session?.running ?? false) || hasActiveChatItem)

  const turnsFetchControllerRef = useRef<AbortController | undefined>(undefined)
  const prevTurnDiffTriggerRef = useRef<{
    sessionId?: string
    connected: boolean
    hostWorkspaceGitTurns: boolean
    replyActive: boolean
  }>({ connected: false, hostWorkspaceGitTurns: false, replyActive: false })

  useEffect(() => () => {
    turnsFetchControllerRef.current?.abort()
  }, [])

  useEffect(() => {
    const activeSessionId = session?.sessionId
    const prev = prevTurnDiffTriggerRef.current
    prevTurnDiffTriggerRef.current = {
      sessionId: activeSessionId,
      connected,
      hostWorkspaceGitTurns,
      replyActive,
    }
    if (!connected || !hostWorkspaceGitTurns || activeSessionId === undefined) {
      turnsFetchControllerRef.current?.abort()
      return
    }
    const shouldFetch = prev.sessionId !== activeSessionId
      || !prev.connected
      || !prev.hostWorkspaceGitTurns
      || (prev.sessionId === activeSessionId && prev.replyActive && !replyActive)
    if (!shouldFetch) return

    turnsFetchControllerRef.current?.abort()
    const controller = new AbortController()
    turnsFetchControllerRef.current = controller
    const targetSessionId = activeSessionId
    void fetchWorkspaceGitTurns(targetSessionId, controller.signal)
      .then(result => {
        if (controller.signal.aborted) return
        setTurnDiffsBySession(current => ({
          ...current,
          [targetSessionId]: result.isGitRepo ? result.turns : [],
        }))
      })
      .catch(() => undefined)
  }, [session?.sessionId, connected, hostWorkspaceGitTurns, replyActive])

  useEffect(() => {
    if (session !== undefined && !isKnownBotSessionId(session.sessionId, botTeamState, memoryScope)) {
      lastAgentSessionByScopeRef.current[memoryScope] = session
    }
  }, [session, botTeamState, memoryScope, lastAgentSessionByScopeRef])

  const findPreferredAgentSession = () => {
    const candidates = sessions.filter(
      item => !archivedSessionIds.includes(item.sessionId) && !isKnownBotSessionId(item.sessionId, botTeamState, memoryScope),
    )
    const remembered = lastAgentSessionByScopeRef.current[memoryScope]
    const preferred = remembered
      ? candidates.find(item => item.sessionId === remembered.sessionId && (item.backend ?? 'harness') === (remembered.backend ?? 'harness'))
      : undefined
    return preferred ?? [...candidates].sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))[0]
  }

  const autoSelectingRef = useRef(false)
  useEffect(() => {
    if (suppressAutoSelect) return
    const sessionIsBot = session !== undefined && isKnownBotSessionId(session.sessionId, botTeamState, memoryScope)
    if (sessionIsBot) {
      useAppStore.setState({ selectedSession: undefined })
    }
    if ((session !== undefined && !sessionIsBot) || busy !== undefined || autoSelectingRef.current) return
    const target = findPreferredAgentSession()
    if (target) {
      autoSelectingRef.current = true
      void openSession(target).finally(() => {
        autoSelectingRef.current = false
      })
    }
  }, [suppressAutoSelect, session, connected, busy, sessions, archivedSessionIds, openSession, botTeamState, memoryScope])

  const [recentArchive, setRecentArchive] = useTransientValue<{ scope: string; id: string; title: string }>()
  const undoArchive = recentArchive && active && connected && recentArchive.scope === memoryScope
    && archivedSessionIds.includes(recentArchive.id) ? (
    <UndoRow
      message={`${strings.chat.conversationArchived} · ${recentArchive.title}`}
      disabled={busy !== undefined}
      onUndo={() => {
        const state = useAppStore.getState()
        if (state.busyAction !== undefined || browseScope(state) !== recentArchive.scope
          || !state.archivedSessionIds.includes(recentArchive.id)) return
        setRecentArchive(undefined)
        void unarchiveSession(recentArchive.id, 'harness').then(ok => {
          if (!ok && useAppStore.getState().error === undefined) {
            Alert.alert(strings.sessions.unarchiveSession, strings.sessions.unarchiveFailed)
          }
        })
      }}
    />
  ) : null
  const storeErrorBanner = active && !splitNav && !sessionsOpen && storeError !== undefined ? (
    <Pressable
      style={styles.errorBanner}
      accessibilityRole="alert"
      accessibilityLabel={storeError}
      onPress={clearError}
    >
      <View style={styles.errorDot} />
      <Text style={styles.errorBannerText} numberOfLines={2}>
        {storeError}
      </Text>
      <X size={14} color={colors.danger} />
    </Pressable>
  ) : null

  const currentSessionId = session?.sessionId
  const acpTurnActive = busy === 'send-message' || busy === 'stop-session' || (session?.running ?? false)
  const sendReady = session !== undefined && connected && !acpReadOnly && !busy?.startsWith('session:')
    && (session.backend !== 'codex' || codexReadySessionId === session.sessionId)
    && !(acpTurnActive && isAcpManagedBackend(session.backend))
  const currentSessionReviewComments = currentSessionId !== undefined
    ? (reviewCommentsBySession[currentSessionId] ?? EMPTY_REVIEW_COMMENTS)
    : EMPTY_REVIEW_COMMENTS
  const currentSessionTurnDiffs = currentSessionId !== undefined
    ? (turnDiffsBySession[currentSessionId] ?? EMPTY_TURN_DIFFS)
    : EMPTY_TURN_DIFFS

  const openTurnDiff = useCallback((turnId?: string) => {
    if (!connected || !hostWorkspaceGit) return
    Keyboard.dismiss()
    setMentionType(null)
    setFilesInitialPath(undefined)
    setChangesInitialTurnId(turnId)
    setToolsMode('changes')
  }, [connected, hostWorkspaceGit, setMentionType])

  const addReviewComment = useCallback((draft: Omit<DiffReviewComment, 'id' | 'createdAt'>) => {
    if (currentSessionId === undefined) return
    const nextComment: DiffReviewComment = {
      ...draft,
      id: `review:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`,
      createdAt: Date.now(),
    }
    setReviewCommentsBySession(current => ({
      ...current,
      [currentSessionId]: [...(current[currentSessionId] ?? EMPTY_REVIEW_COMMENTS), nextComment],
    }))
  }, [currentSessionId])

  const updateReviewComment = useCallback((id: string, body: string) => {
    if (currentSessionId === undefined) return
    setReviewCommentsBySession(current => {
      const existing = current[currentSessionId]
      if (existing === undefined) return current
      return {
        ...current,
        [currentSessionId]: existing.map(item => (item.id === id ? { ...item, body } : item)),
      }
    })
  }, [currentSessionId])

  const deleteReviewComment = useCallback((id: string) => {
    if (currentSessionId === undefined) return
    setReviewCommentsBySession(current => {
      const existing = current[currentSessionId]
      if (existing === undefined) return current
      const filtered = existing.filter(item => item.id !== id)
      if (filtered.length === 0) {
        const next = { ...current }
        delete next[currentSessionId]
        return next
      }
      return { ...current, [currentSessionId]: filtered }
    })
  }, [currentSessionId])

  const clearReviewComments = useCallback(() => {
    if (currentSessionId === undefined) return
    setReviewCommentsBySession(current => {
      if (current[currentSessionId] === undefined) return current
      const next = { ...current }
      delete next[currentSessionId]
      return next
    })
  }, [currentSessionId])

  const insertReviewPromptToComposer = useCallback((prompt: string) => {
    const trimmed = prompt.trim()
    if (trimmed.length === 0) return
    const current = draftRef.current
    const nextDraft = current.trim().length === 0 ? trimmed : `${current.trimEnd()}\n\n${trimmed}`
    applyDraft(nextDraft)
    mentionInput.setCursor(nextDraft.length)
    setMentionType(null)
    const generation = sessionGenerationRef.current
    setToolsMode(undefined)
    setChangesInitialTurnId(undefined)
    if (quoteFocusTimerRef.current !== undefined) clearTimeout(quoteFocusTimerRef.current)
    quoteFocusTimerRef.current = setTimeout(() => {
      quoteFocusTimerRef.current = undefined
      if (sessionGenerationRef.current === generation) {
        composerInputRef.current?.focus()
      }
    }, Platform.OS === 'ios' ? 280 : 80)
  }, [applyDraft, composerInputRef, draftRef, mentionInput, setMentionType])

  const submitReviewComments = useCallback(async (prompt: string): Promise<boolean> => {
    if (currentSessionId === undefined) return false
    const trimmed = prompt.trim()
    if (trimmed.length === 0) return false
    if (!connected) {
      Alert.alert(strings.messageActions.failed, strings.chat.offlineNotice)
      return false
    }
    if (acpReadOnly || !sendReady) {
      Alert.alert(strings.messageActions.failed, strings.messageActions.unavailable)
      return false
    }
    if (trimmed.length > LONG_DRAFT_MAX) {
      Alert.alert(strings.chat.draftTooLongTitle, strings.chat.draftTooLong(LONG_DRAFT_MAX))
      return false
    }
    const restoreScroll = beginSendScroll()
    const outcome = await sendMessage(trimmed)
    if (outcome === 'sent' || outcome === 'kept') {
      setReviewCommentsBySession(current => {
        if (current[currentSessionId] === undefined) return current
        const next = { ...current }
        delete next[currentSessionId]
        return next
      })
      setToolsMode(undefined)
      setChangesInitialTurnId(undefined)
      if (outcome === 'sent') {
        const result = useAppStore.getState().commandResult
        if (result?.sessionId === currentSessionId && useAppStore.getState().selectedSession?.sessionId === currentSessionId) {
          Alert.alert(strings.mention.commandSection, result.text)
          useAppStore.setState({ commandResult: undefined })
        }
      }
      return true
    }
    restoreScroll()
    Alert.alert(strings.messageActions.failed, useAppStore.getState().error ?? strings.messageActions.unavailable)
    return false
  }, [acpReadOnly, beginSendScroll, connected, currentSessionId, sendMessage, sendReady])

  const sessionIsBot = session !== undefined && isKnownBotSessionId(session.sessionId, botTeamState, memoryScope)
  useDeferredComposerFocus({
    revision: composerFocusRevision,
    drawerCovering: !splitNav && sessionsOpen,
    blocked: !active
      || panelOpen
      || referenceChatOpen
      || searchOpen
      || previewImageUri !== undefined
      || session === undefined
      || sessionIsBot
      || acpReadOnly,
    sessionId: session?.sessionId,
    delayMs: Platform.OS === 'ios' ? 240 : 80,
    isModalOpen: isAndroidModalVisible,
    focus: () => composerInputRef.current?.focus(),
  })
  useAndroidModalBack(session !== undefined && !sessionIsBot && previewImageUri !== undefined, () => setPreviewImageUri(undefined))
  if (session === undefined || sessionIsBot) {
    const emptyHeader = (
      <>
        <TopBar
          title={strings.chat.newChat}
          titleLines={1}
          titleAlign="between"
          onBack={splitNav ? undefined : onOpenSessionsDrawer}
          backIcon={Menu}
          backAccessory={<ChatInboxButton onPress={onOpenAttentionInbox} />}
          backLabel={strings.chat.openHostSessions}
          action={
            <>
              <IconButton
                label={strings.chat.newChat}
                icon={OfficialMenuIcons.newChat}
                dense
                onPress={() => {
                  void createSession(workspaces[0]?.workspaceId).then(ok => {
                    if (!ok) return
                    const selected = useAppStore.getState().selectedSession
                    if (selected !== undefined) {
                      confirmInboundShareSessionIfPicking(selected.sessionId, useAppStore.getState().selectedDevice?.deviceId)
                    }
                  })
                }}
                disabled={!connected || busy !== undefined}
              />
              {!connected && (
                <IconButton
                  label={strings.chat.reconnect}
                  icon={RefreshCw}
                  dense
                  onPress={() => {
                    if (onOpenHostSwitcher) onOpenHostSwitcher()
                    else void reconnect()
                  }}
                />
              )}
            </>
          }
        />
        {undoArchive}
        {storeErrorBanner}
      </>
    )
    return (
      <ChatImageProvider value={imageLoader}>
        <MarkdownLinkProvider onLinkPress={onOpenLink} onFilePress={openWorkspaceFile} canStatFiles={connected}>
          <View style={styles.splitMain} {...swipeRightTouchProps}>
            <BlurHeaderFrame header={emptyHeader}>
              {headerHeight => (
                <View style={[styles.list, readableColumn, styles.emptyList, { paddingTop: headerHeight + spacing.xl }]}>
                  {busy !== undefined || (autoConnectHost && checkingHost !== undefined) ? (
                    <View style={{ padding: spacing.xl, alignItems: 'center' }}>
                      <ActivityIndicator size="large" color={colors.muted} />
                      {autoConnectHost && checkingHost !== undefined && (
                        <Text accessibilityLiveRegion="polite" numberOfLines={1} style={{ marginTop: spacing.sm, color: colors.muted }}>
                          {strings.devices.connectionSteps.authenticating.title}{checkingHost ? ' · ' + checkingHost : ''}
                        </Text>
                      )}
                    </View>
                  ) : (
                    <WelcomeMessage />
                  )}
                </View>
              )}
            </BlurHeaderFrame>
          </View>
        </MarkdownLinkProvider>
      </ChatImageProvider>
    )
  }

  const submit = async (answer?: string) => {
    if (session === undefined || submittingRef.current) return
    // Read the live ref: the render-closure `draft` can lag the last keystrokes
    // typed right before the tap, silently dropping the tail of the message.
    if (answer !== undefined && (draftRef.current.length > 0 || hasComposerContent)) return
    const submittedDraft = answer ?? draftRef.current
    const rawText = submittedDraft.trim()
    const submittedReferences = stagedReferences
    const refPrefix = submittedReferences.map(item => item.mentionText.trim()).join(' ')
    const text = [refPrefix, rawText].filter(Boolean).join(' ')
    const submittedQuotes = quotes
    const submittedImages = images
    const submittedFiles = stagedFiles
    const submittedHandoff = pendingHandoff
    // Everything below this gate clears the composer, so an offline tap has to
    // stop here: the draft stays, no optimistic row is created and the manual
    // send after reconnection is the only submission path.
    const intent = submitIntent({
      connected, sendReady, permissionSelecting, uploading: uploadingRef.current,
      hasContent: text.length > 0 || submittedQuotes.length > 0 || images.length > 0 || stagedFiles.length > 0 || submittedHandoff !== undefined,
    })
    if (intent !== 'submit') return
    const submission = Symbol()
    submittingRef.current = submission
    try {
    let promptWithQuotes = text
    if (submittedQuotes.length > 0) {
      const formattedQuotes = submittedQuotes.map(formatQuoteText).join('\n\n')
      promptWithQuotes = text.length > 0 ? `${formattedQuotes}\n\n${text}` : formattedQuotes
    }
    let userPromptBody = promptWithQuotes
    let uploadedFiles: ChatFile[] = []
    const targetSessionId = session.sessionId
    const sendSessionGen = sessionGenerationRef.current
    if (submittedFiles.length > 0) {
      const { mode: transportModeAtStart, memberRelayUpload, maxUploadBytes: serverMaxUploadBytes } = useAppStore.getState().connection.stats
      const maxBytesAtStart = workspaceUploadMaxBytes(transportModeAtStart, memberRelayUpload, serverMaxUploadBytes)
      const oversizedFile = submittedFiles.find(
        file => !(typeof file.remotePath === 'string' && file.remotePath.trim().length > 0)
          && typeof file.content !== 'string'
          && file.size > maxBytesAtStart,
      )
      if (oversizedFile) {
        Alert.alert(
          strings.messageActions.failed,
          strings.chat.fileTooLargeForTransport(
            oversizedFile.name,
            formatUploadLimit(maxBytesAtStart),
            isDirectTransportMode(transportModeAtStart),
            serverMaxUploadBytes === undefined,
          ),
        )
        return
      }
      let failingFile: StagedFile | undefined = submittedFiles[0]
      const controller = new AbortController()
      uploadControllerRef.current?.abort()
      uploadControllerRef.current = controller
      uploadingRef.current = true
      setUploadingFiles(true)
      setUploadProgress({
        fileIndex: 0,
        fileCount: submittedFiles.length,
        fileName: submittedFiles[0]?.name ?? '',
        bytesSent: 0,
        totalBytes: submittedFiles[0]?.size ?? 0,
      })
      try {
        const rpc = requireConnectionRpc()
        const uploaded = await uploadStagedFilesToWorkspace(
          rpc,
          session.sessionId,
          submittedFiles,
          controller.signal,
          progress => {
            failingFile = submittedFiles[progress.fileIndex] ?? failingFile
            if (!controller.signal.aborted && uploadControllerRef.current === controller) {
              setUploadProgress(progress)
            }
          },
        )
        // A navigation, session switch, reconnection or unmount during a long
        // upload must never leak the prompt into another conversation.
        if (controller.signal.aborted) return
        if (sessionGenerationRef.current !== sendSessionGen
          || useAppStore.getState().selectedSession?.sessionId !== targetSessionId) return
        if (useAppStore.getState().connection.phase !== 'connected') {
          Alert.alert(strings.messageActions.failed, strings.messageActions.unavailable)
          return
        }
        uploadedFiles = formatUploadedChatFiles(uploaded)
        userPromptBody = formatUploadedFilesReferencePrompt(promptWithQuotes, uploaded)
      } catch (uploadError) {
        // Aborted uploads already restored (or discarded) their composer state;
        // do not surface a cancellation as a failure.
        if (controller.signal.aborted || (uploadError as Error | undefined)?.name === 'AbortError') return
        const code = (uploadError as { code?: string })?.code
        const activeFile = failingFile ?? submittedFiles[0]
        const activeName = activeFile?.name ?? ''
        const { mode: transportMode, memberRelayUpload, maxUploadBytes: serverMaxUploadBytes } = useAppStore.getState().connection.stats
        const maxTransportBytes = workspaceUploadMaxBytes(transportMode, memberRelayUpload, serverMaxUploadBytes)
        let errorMsg: string
        if (code === 'FEATURE_NOT_SUPPORTED' || code === 'UPLOAD_WORKSPACE_UNAVAILABLE') {
          errorMsg = strings.chat.uploadUnavailable
        } else if (code === 'UPLOAD_LIMIT' && (activeFile?.size ?? 0) > maxTransportBytes) {
          errorMsg = strings.chat.fileTooLargeForTransport(
            activeName,
            formatUploadLimit(maxTransportBytes),
            isDirectTransportMode(transportMode),
            serverMaxUploadBytes === undefined,
          )
        } else {
          errorMsg = strings.chat.uploadFileFailed(activeName, (uploadError as Error).message)
        }
        Alert.alert(strings.messageActions.failed, errorMsg)
        return
      } finally {
        if (uploadControllerRef.current === controller) {
          uploadControllerRef.current = undefined
          uploadingRef.current = false
          setUploadingFiles(false)
          setUploadProgress(undefined)
        }
      }
    }
    const promptText = submittedHandoff !== undefined
      ? formatHandoffPayload(submittedHandoff, userPromptBody)
      : userPromptBody
    if (promptText.length > LONG_DRAFT_MAX) {
      Alert.alert(strings.chat.draftTooLongTitle, strings.chat.draftTooLong(LONG_DRAFT_MAX))
      return
    }
    clearTimeout(sendGraceTimer.current)
    setRecentSendKey(memoryKey)
    sendGraceTimer.current = setTimeout(() => setRecentSendKey(undefined), 1_500)
    applyDraft('')
    setQuotes(live => remainingDraftQuotes(live, submittedQuotes))
    setImages([])
    setStagedFiles([])
    setStagedReferences([])
    setPendingHandoff(undefined)
    setPendingHandoffPreviewOpen(false)
    setMentionType(null)
    resetSelection()
    const restoreScrollAfterRejectedSend = beginSendScroll()
    const outcome = await sendMessage(promptText, submittedImages, undefined, uploadedFiles)
    if (sessionGenerationRef.current !== sendSessionGen || useAppStore.getState().selectedSession?.sessionId !== targetSessionId) return
    if (outcome === 'rejected') {
      restoreScrollAfterRejectedSend()
      // Nothing was persisted (command failure): restore the draft without
      // clobbering input typed while the send was in flight.
      const inFlight = useBrowseMemory.getState().entries[memoryKey]?.draft ?? ''
      setDraft(inFlight.length === 0 ? submittedDraft : `${submittedDraft}\n${inFlight}`)
      setQuotes(previous => previous.length === 0 ? submittedQuotes : [...submittedQuotes, ...previous])
      setImages(previous => previous.length === 0 ? submittedImages : [...submittedImages, ...previous])
      setStagedReferences(previous => previous.length === 0 ? submittedReferences : [...submittedReferences, ...previous])
      if (submittedHandoff !== undefined && useBrowseMemory.getState().entries[memoryKey]?.handoff === undefined) {
        setPendingHandoff(submittedHandoff)
      }
      setStagedFiles(current => {
        const seen = new Set<string>()
        const restored: StagedFile[] = []
        for (const f of [...submittedFiles, ...current]) {
          if (seen.has(f.id)) continue
          seen.add(f.id)
          restored.push(f)
        }
        return restored
      })
      Alert.alert(strings.messageActions.failed, useAppStore.getState().error ?? strings.messageActions.unavailable)
    } else if (outcome === 'sent') {
      const result = useAppStore.getState().commandResult
      if (result?.sessionId === session.sessionId && useAppStore.getState().selectedSession?.sessionId === session.sessionId) {
        Alert.alert(strings.mention.commandSection, result.text)
        useAppStore.setState({ commandResult: undefined })
      }
    }
    // 'kept': the row stays in the timeline with an inline failed/unconfirmed
    // state and a retry affordance — no Alert and no draft restore.
    } finally {
      if (submittingRef.current === submission) submittingRef.current = undefined
    }
  }

  const openPlusMenu = () => {
    // When the IME is currently open, measuring composerAnchorRef before the
    // keyboard settles yields a mid-screen y coordinate that would launch the
    // bottom sheet from an elevated anchor.
    const imeOpen = typeof Keyboard.isVisible === 'function' && Keyboard.isVisible()
    Keyboard.dismiss()
    const node = composerAnchorRef.current
    if (node === null || imeOpen) {
      setSheetAnchor(undefined)
      setPlusMenuOpen(true)
      return
    }
    // One frame of measurement so the sheet can grow out of the composer
    // instead of the screen edge; a missing measurement falls back to a
    // bottom rise inside SheetModal.
    node.measureInWindow((x, y, width, height) => {
      setSheetAnchor(width > 0 && height > 0 ? { x, y, width, height } : undefined)
      setPlusMenuOpen(true)
    })
  }

  const closePlusMenu = () => {
    Keyboard.dismiss()
    setPlusMenuOpen(false)
  }

  const runAfterPlusMenu = (action: () => void) => {
    const generation = sessionGenerationRef.current
    plusMenuActions.run(closePlusMenu, () => {
      if (sessionGenerationRef.current === generation) action()
    })
  }

  const closeSessionInfo = () => {
    setSessionInfoOpen(false)
  }

  const runAfterSessionInfo = (action: () => void) => {
    const generation = sessionGenerationRef.current
    sessionInfoActions.run(closeSessionInfo, () => {
      if (sessionGenerationRef.current === generation) action()
    })
  }

  const openPromptsPicker = () => {
    Keyboard.dismiss()
    setMentionType(null)
    setPromptsPickerOpen(true)
  }

  const handleBack = () => {
    Keyboard.dismiss()
    if (trajectory) {
      setTrajectory(false)
      return
    }
    onBackRef.current()
  }

  const pickModel = async (group: ModelProviderGroup, model: ModelCatalogModel, reasoningEffort?: string) => {
    setModelPickerOpen(false)
    if (!canOpenModelPicker) return
    await selectModel({
      provider: group.id,
      model: model.id,
      ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
    })
  }

  const reconnectCurrentSession = async () => {
    if (reconnectingSession) return
    setReconnectingSession(true)
    try {
      await reconnect()
    } finally {
      setReconnectingSession(false)
    }
  }

  const supportsModeSelection = (session.backend ?? 'harness') === 'harness'
    || (session.backend !== 'codex' && agentPresetOptions !== undefined && agentPresetOptions.length > 0)
  const currentAgentPresetId = session.agentPreset ?? agentPresetOptions?.find(option => option.isDefault)?.id
  const codexChild = session.backend === 'codex' && isSubagentSession(session)
  const currentWorkspace = workspaces.find(workspace => workspace.sessionIds.includes(session.sessionId))
    ?? (codexChild ? workspaces.find(workspace => workspace.backend === 'codex'
      && workspace.sessionIds.includes(session.parentSessionId)) : undefined)
  const missingCodexWorkspace = session.backend === 'codex' && currentWorkspace === undefined
  const workspaceLabel = currentWorkspace?.title ?? strings.chat.workspaceNone
  const currentPresetRow = agentPresetOptions?.find(option => option.id === currentAgentPresetId)
  const modeLabel = currentAgentPresetId === undefined
    ? strings.chat.modeDefault
    : currentPresetRow === undefined
      ? builtinPresetName(currentAgentPresetId) ?? currentAgentPresetId
      : agentPresetName(currentPresetRow)

  const hasComposerContent = draft.trim().length > 0 || quotes.length > 0 || images.length > 0 || stagedFiles.length > 0 || stagedReferences.length > 0 || pendingHandoff !== undefined
  const sendGraceActive = recentSendKey === memoryKey && !hasComposerContent
  const removeQuote = (index: number) => {
    if (!uploadingRef.current) setQuotes(current => current.filter((_, i) => i !== index))
  }
  // Action entries (attachments, tools, prompts) still need the channel, but the
  // text field itself only blocks on composer-local states so an offline draft
  // can be typed, edited and kept for the manual send after reconnection.
  const inputEditable = composerEditable({ permissionSelecting, uploading: uploadingFiles })
  const composerDisabled = !connected || acpReadOnly || permissionSelecting || uploadingFiles
  const sendDisabled = !sendReady || permissionSelecting || !hasComposerContent || uploadingFiles
  const projectedPermissions = sessionPermissions(session)
  const permissions = projectedPermissions === undefined ? undefined : { ...projectedPermissions, options: permissionOptions ?? projectedPermissions.options }
  const currentPermission = permissions?.options.find(option => option.value === permissions.currentValue)
  const currentModel = sessionModels?.groups
    .find(group => group.id === sessionModels.current.provider)
    ?.models.find(model => model.id === sessionModels.current.model)
  const currentEffortId = sessionModels?.current.reasoningEffort ?? currentModel?.reasoning?.defaultEffort
  const currentEffortName = currentModel?.reasoning?.efforts.find(effort => effort.id === currentEffortId)?.name
    ?? currentEffortId
  const currentModelName = currentModel?.name ?? sessionModels?.current.model
  const currentModelLabel = currentEffortName === undefined
    ? currentModelName
    : `${currentModelName} · ${currentEffortName}`

  const pickMode = async (preset: string) => {
    setModePickerOpen(false)
    if (!connected || preset === session.agentPreset) return
    const applied = await selectAgentPreset(preset)
    if (!applied) {
      Alert.alert(
        strings.chat.modeLockedTitle,
        session.blank ? strings.chat.modeSelectFailedBody : strings.chat.modeLockedBody,
      )
    }
  }

  const pickToolMode = (mode: SessionToolsMode) => {
    const generation = sessionGenerationRef.current
    toolPickerActions.run(() => setToolPickerOpen(false), () => {
      if (sessionGenerationRef.current !== generation) return
      setFilesInitialPath(undefined)
      setChangesInitialTurnId(undefined)
      setToolsMode(mode)
    })
  }

  const quoteChangeToComposer = (reference: string) => {
    const { draft: nextDraft, cursor } = applyChangeQuoteDraft(
      draftRef.current,
      reference,
      strings.tools.changesQuotePrompt,
    )
    applyDraft(nextDraft)
    mentionInput.setCursor(cursor)
    setMentionType(null)
    const generation = sessionGenerationRef.current
    setToolsMode(undefined)
    setChangesInitialTurnId(undefined)
    if (quoteFocusTimerRef.current !== undefined) clearTimeout(quoteFocusTimerRef.current)
    quoteFocusTimerRef.current = setTimeout(() => {
      quoteFocusTimerRef.current = undefined
      if (sessionGenerationRef.current === generation) {
        composerInputRef.current?.focus()
      }
    }, Platform.OS === 'ios' ? 280 : 80)
  }

  const sessionBlank = approval === undefined && visibleMessages.length === 0 && session.blank !== false

  const startNewSession = async () => {
    if (!connected) {
      Alert.alert(strings.chat.newChatFailedTitle, strings.chat.offlineNotice)
      return
    }
    const now = Date.now()
    if (now - lastNewSessionTimeRef.current < 800) return
    if (missingCodexWorkspace || creatingSessionRef.current || newSessionPending || busy !== undefined) return

    if (sessionBlank) {
      Keyboard.dismiss()
      setMentionType(null)
      applyDraft('')
      setImages([])
      return
    }

    creatingSessionRef.current = true
    lastNewSessionTimeRef.current = now
    setNewSessionPending(true)
    try {
      const created = await createSession(currentWorkspace?.workspaceId, session.backend)
      if (created) {
        const selected = useAppStore.getState().selectedSession
        if (selected !== undefined) {
          confirmInboundShareSessionIfPicking(selected.sessionId, useAppStore.getState().selectedDevice?.deviceId)
        }
        onNewSession?.()
      } else {
        Alert.alert(strings.chat.newChatFailedTitle, strings.chat.newChatFailedBody)
      }
    } finally {
      creatingSessionRef.current = false
      setNewSessionPending(false)
    }
  }

  const pickQuickPrompt = async (prompt: CustomPrompt) => {
    setPromptsPickerOpen(false)
    if (quickPromptActionMode === 'fill') {
      const { draft: nextDraft, cursor } = applyQuickPromptDraft(draftRef.current, prompt.text)
      applyDraft(nextDraft)
      mentionInput.setCursor(cursor)
      setMentionType(null)
      requestAnimationFrame(() => composerInputRef.current?.focus())
      return
    }
    if (!connected) {
      Alert.alert(strings.chat.toolPromptSendFailed, strings.chat.offlineNotice)
      return
    }
    if (!sendReady) return
    const restoreScroll = beginSendScroll()
    const outcome = await sendMessage(prompt.text)
    if (outcome === 'sent') AccessibilityInfo.announceForAccessibility(strings.chat.toolPromptSent(prompt.title))
    else if (outcome === 'rejected') {
      restoreScroll()
      Alert.alert(strings.chat.toolPromptSendFailed, strings.chat.toolPromptSendFailed)
    }
  }

  const blankSessionActionDeps = {
    getState: () => useAppStore.getState(),
    setState: (updater: Parameters<typeof replaceOrMoveSessionWorkspace>[0]['deps']['setState'] extends (arg: infer U) => void ? U : never) => {
      useAppStore.setState(state => updater(state))
    },
    archiveSession,
    createSession,
    refreshWorkspaces,
    saveWorkspaceBackend,
    isBackendAvailable: isDrawerBackendAvailable,
    onAlert: (title: string, message: string) => Alert.alert(title, message),
  }

  const setBlankSwitchingSlotSafe = (slot: NewSessionSwitchingSlot) => (next: boolean) => {
    if (mountedRef.current) setBlankSessionSwitchingSlot(next ? slot : undefined)
  }

  const moveSessionToWorkspace = async (workspace: WorkspaceView) => {
    // A blank conversation carries nothing to lose: recreate it inside the
    // chosen workspace and archive or drop the old placeholder so it reads as a move.
    const result = await replaceOrMoveSessionWorkspace({
      workspace,
      previousId: session.sessionId,
      previousBackend: session.backend,
      initialBlank: sessionBlank,
      connected,
      expectedScope: memoryScope,
      expectedDeviceId: hostId,
      getDraft: () => draftRef.current,
      inFlightRef: blankSessionActionInFlightRef,
      onBusyChange: setBlankSwitchingSlotSafe('project'),
      alerts: {
        failedTitle: strings.chat.moveFailedTitle,
        offlineBody: strings.chat.offlineNotice,
        failedBody: strings.chat.moveFailedBody,
      },
      deps: blankSessionActionDeps,
    })
    if (result === 'moved') {
      AccessibilityInfo.announceForAccessibility(`${strings.chat.selectProject} · ${workspace.title}`)
    }
  }

  const switchBlankSessionBackend = async (targetBackend: AgentBackend) => {
    setNewSessionAgentPickerOpen(false)
    const result = await switchBlankSessionBackendAction({
      targetBackend,
      previousId: session.sessionId,
      previousBackend: session.backend,
      currentWorkspacePath: currentWorkspace?.path,
      initialBlank: sessionBlank,
      connected,
      expectedScope: memoryScope,
      expectedDeviceId: hostId,
      getDraft: () => draftRef.current,
      inFlightRef: blankSessionActionInFlightRef,
      onBusyChange: setBlankSwitchingSlotSafe('agent'),
      alerts: {
        failedTitle: strings.chat.newChatFailedTitle,
        offlineBody: strings.chat.offlineNotice,
        failedBody: strings.chat.newChatFailedBody,
        unavailableTitle: strings.common.unavailable,
        unavailableBody: strings.sessions.backendUnavailable(harnessDisplayName(targetBackend)),
      },
      deps: blankSessionActionDeps,
    })
    if (result === 'switched') {
      AccessibilityInfo.announceForAccessibility(`${strings.chat.selectAgent} · ${harnessDisplayName(targetBackend)}`)
    }
  }

  const pickWorkspace = (workspace: WorkspaceView) => {
    setHeaderPopoverView(null)
    setNewSessionProjectPickerOpen(false)
    void moveSessionToWorkspace(workspace)
  }

  const pickPermission = (preset: string) => {
    setPermissionPickerOpen(false)
    const apply = () => void selectPermission(preset)
    if (preset === 'danger-full-access') {
      Alert.alert(
        session.backend === 'codex' ? strings.chat.codexFullAccessTitle : strings.chat.fullAccessTitle,
        session.backend === 'codex' ? strings.chat.codexFullAccessBody : strings.chat.fullAccessBody,
        [
          { text: strings.common.cancel, style: 'cancel' },
          { text: strings.chat.enable, style: 'destructive', onPress: apply },
        ],
      )
    } else apply()
  }

  const sessionBackend: AgentBackend = session.backend ?? 'harness'
  const isNewSessionCanvas = sessionBlank && !trajectory && !searchActive && !isSubagentSession(session) && !acpReadOnly
  const availableNewSessionBackends: AgentBackend[] = [...new Set<AgentBackend>([
    ...([
      !agentsOnly && 'harness',
      codexAvailable && 'codex',
      cursorAvailable && 'cursor',
      antigravityAvailable && 'antigravity',
      piAvailable && 'pi',
      opencodeAvailable && 'opencode',
      claudeAvailable && 'claude',
      hermesAvailable && 'hermes',
      kimiAvailable && 'kimi',
      copilotAvailable && 'copilot',
      ...customAcpBackends,
    ].filter(Boolean) as AgentBackend[]),
    ...workspaces.map(workspace => workspace.backend ?? 'harness'),
    sessionBackend,
  ])].filter(id => !agentsOnly || id !== 'harness')
  const newSessionBackendWorkspaces = workspaces.filter(w => (w.backend ?? 'harness') === sessionBackend)
  const showBackArrow = trajectory || codexChild
  const canPinCurrentSession = !isSubagentSession(session)
    && (sessionBackend === 'harness' || isAcpManagedBackend(sessionBackend))
  const sessionPinned = canPinCurrentSession && pinnedSessionIds.includes(session.sessionId)
  const canArchiveSession = supportsSessionArchive(session, opencodeArchiveSupported)
  const sessionArchived = sessionBackend === 'harness' && archivedSessionIds.includes(session.sessionId)

  const runAfterHeaderPopover = (action: () => void) => {
    const generation = sessionGenerationRef.current
    headerPopoverActions.run(
      () => setHeaderPopoverView(null),
      () => {
        if (sessionGenerationRef.current === generation) action()
      },
    )
  }

  const togglePinCurrentSession = () => {
    if (!connected || busy !== undefined) return
    const targetId = session.sessionId
    const targetBackend = session.backend
    if (sessionPinned) {
      void unpinSession(targetId, targetBackend).then(ok => {
        if (!ok && useAppStore.getState().error === undefined) {
          Alert.alert(strings.sessions.unpinSession, strings.sessions.unpinFailed)
        }
      })
      return
    }
    void pinSession(targetId, targetBackend).then(ok => {
      if (!ok && useAppStore.getState().error === undefined) {
        Alert.alert(strings.sessions.pinSession, strings.sessions.pinFailed)
      }
    })
  }

  const toggleArchiveCurrentSession = () => {
    if (!connected || busy !== undefined) return
    const targetId = session.sessionId
    const targetBackend = session.backend
    if (sessionArchived) {
      void unarchiveSession(targetId, targetBackend).then(ok => {
        if (!ok && useAppStore.getState().error === undefined) {
          Alert.alert(strings.sessions.unarchiveSession, strings.sessions.unarchiveFailed)
        }
      })
      return
    }
    const archive = async () => {
      const state = useAppStore.getState()
      if (state.busyAction !== undefined || browseScope(state) !== memoryScope) return
      const ok = await archiveSession(targetId, sessionBackend)
      const current = useAppStore.getState()
      if (browseScope(current) !== memoryScope) return
      if (ok) {
        const selectedId = current.selectedSession?.sessionId
        if (selectedId === undefined || selectedId === targetId) setTrajectory(false)
        if (sessionBackend === 'harness') setRecentArchive({ scope: memoryScope, id: targetId, title: chatSessionTitle })
      } else if (current.error === undefined) {
        Alert.alert(strings.sessions.archiveSession, strings.sessions.archiveFailed)
      }
    }
    // Only Harness supports unarchive in this client.
    if (sessionBackend === 'harness') void archive()
    else Alert.alert(strings.sessions.archiveTitle, strings.sessions.archiveBody, [
      { text: strings.common.cancel, style: 'cancel' },
      { text: strings.sessions.archive, style: 'destructive', onPress: () => void archive() },
    ])
  }

  const canHandoffCurrentSession = connected && !isSubagentSession(session) && (messages.length > 0 || !session.blank)
  const agentTeamAvailable = connected && sessionBackend === 'harness' && !isSubagentSession(session)
  const agentTeamEnabled = teamState?.enabled === true
  const hasComposerTray = images.length > 0 || stagedFiles.length > 0 || uploadingFiles || stagedReferences.length > 0 || pendingHandoff !== undefined
  const composerHeaderSlot = hasComposerTray ? (
    <>
      {pendingHandoff !== undefined && (
        <View style={styles.handoffDraftRow}>
          <View style={styles.handoffDraftChip}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={strings.handoff.pendingChipTitle(
                harnessDisplayName(pendingHandoff.meta.sourceBackend),
                harnessDisplayName(pendingHandoff.meta.targetBackend),
              )}
              onPress={() => setPendingHandoffPreviewOpen(true)}
              style={styles.handoffDraftChipTrigger}
            >
              <ArrowRightLeft size={14} color={colors.muted} />
              <Text numberOfLines={1} style={styles.handoffDraftChipText}>
                {strings.handoff.pendingChipTitle(
                  harnessDisplayName(pendingHandoff.meta.sourceBackend),
                  harnessDisplayName(pendingHandoff.meta.targetBackend),
                )}
              </Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={strings.handoff.removePendingHandoff}
              hitSlop={8}
              onPress={() => setPendingHandoff(undefined)}
              style={styles.handoffDraftChipRemove}
            >
              <X size={13} color={colors.muted} />
            </Pressable>
          </View>
        </View>
      )}
      {images.length > 0 && (
        <ScrollView horizontal showsHorizontalScrollIndicator={false} keyboardShouldPersistTaps="always" contentContainerStyle={styles.imageTray}>
          {images.map((image, index) => (
            <View key={`${image.uri}:${index}`} style={styles.imagePreviewWrap}>
              <Image source={{ uri: image.uri }} style={styles.imagePreview} resizeMode="cover" />
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={strings.chat.removeImage(image.name ?? `${index + 1}`)}
                onPress={() => setImages(current => current.filter((_, imageIndex) => imageIndex !== index))}
                style={styles.removeImageButton}
              >
                <X size={12} color={colors.onInverse} />
              </Pressable>
            </View>
          ))}
        </ScrollView>
      )}
      {stagedFiles.length > 0 && (
        <ScrollView style={styles.fileList} keyboardShouldPersistTaps="always" contentContainerStyle={styles.fileTray}>
          {stagedFiles.map((file, index) => {
            const video = isVideoFile(file.name, file.mimeType)
            const progress = uploadProgress?.fileIndex === index ? uploadProgress : undefined
            const completed = uploadProgress !== undefined && index < uploadProgress.fileIndex
            const percent = completed ? 100 : progress && progress.totalBytes > 0
              ? Math.min(100, Math.floor(progress.bytesSent * 100 / progress.totalBytes))
              : undefined
            const sizeLine = progress && progress.totalBytes > 0
              ? `${formatFileBytes(progress.bytesSent)} / ${formatFileBytes(progress.totalBytes)}`
              : file.durationMs !== undefined
                ? `${formatFileBytes(file.size)} · ${formatDurationMs(file.durationMs)}`
                : formatFileBytes(file.size)
            return (
              <View key={file.id} style={styles.fileCard}>
                {video ? <Film size={18} color={colors.muted} /> : <FileText size={18} color={colors.muted} />}
                <View style={styles.fileCardMeta}>
                  <View style={styles.fileCardRow}>
                    <Text style={styles.fileCardName} numberOfLines={1}>{file.name}</Text>
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={uploadingFiles
                        ? `${strings.chat.cancelUpload}, ${strings.chat.removeFile(file.name)}`
                        : file.name ? strings.chat.removeFile(file.name) : strings.chat.unnamedFile}
                      hitSlop={10}
                      onPress={() => {
                        triggerSelectionHaptic()
                        // The batch shares a single prompt. Stop it before changing the draft.
                        uploadControllerRef.current?.abort()
                        setStagedFiles(current => current.filter(item => item.id !== file.id))
                      }}
                      style={styles.removeFileButton}
                    >
                      <X size={13} color={colors.muted} />
                    </Pressable>
                  </View>
                  <View style={styles.fileCardRow}>
                    <Text style={styles.fileCardSize}>{sizeLine}</Text>
                    {percent !== undefined && <Text style={styles.filePercent}>{percent}%</Text>}
                  </View>
                  {percent !== undefined && (
                    <View
                      accessibilityRole="progressbar"
                      accessibilityLabel={file.name}
                      accessibilityValue={{ min: 0, max: 100, now: percent }}
                      style={styles.fileTrack}
                    >
                      <View style={[styles.fileFill, { width: `${percent}%` }]} />
                    </View>
                  )}
                </View>
              </View>
            )
          })}
        </ScrollView>
      )}
      <ReferencedChatPills
        items={stagedReferences}
        onRemove={sid => setStagedReferences(current => current.filter(item => item.sessionId !== sid))}
      />
    </>
  ) : undefined

  const showCenterLoader = !trajectory && approval === undefined && displaySections.length === 0 && loadingSession
  const syncingHistory = !trajectory && connected && !sessionBlank && displaySections.length > 0 && loadingSession
  const statusLabel = connectionRetrying ? strings.chat.reconnecting : syncingHistory ? strings.chat.syncingHistory : undefined
  const header = <>
      {searchActive ? (
        <ChatSearchBar
          inputRef={searchInputRef}
          query={searchQuery}
          hasActiveQuery={normalizedSearchQuery.length > 0}
          matchCount={searchMatchCount}
          locating={bodySearchTarget !== undefined}
          activeIndex={clampSearchIndex(activeMatchIndex, searchMatchCount)}
          onChangeQuery={query => {
            clearBodySearchTarget()
            setSearchQuery(query)
          }}
          onPrev={() => stepSearch('prev')}
          onNext={() => stepSearch('next')}
          onSubmit={() => Keyboard.dismiss()}
          onClose={closeSearchInChat}
        />
      ) : (
        <TopBar
          title={chatSessionTitle}
          titleAccessory={handoffSourceLabel !== undefined
            ? <HandoffOriginBadge sourceLabel={handoffSourceLabel} compact />
            : undefined}
          onTitlePress={handoffBadge !== undefined
            ? () => { Keyboard.dismiss(); setMentionType(null); setSessionInfoOpen(true) }
            : undefined}
          reserveSubtitle
          subtitle={statusLabel ?? (sessionModels !== undefined ? (currentModelLabel || strings.chat.selectModel) : undefined)}
          subtitleLabel={statusLabel ?? strings.chat.selectModel}
          subtitleAccessory={!showCenterLoader && (statusLabel !== undefined || (modelSelecting && !loadingSession))
            ? <View style={{ width: 13, height: 13, alignItems: 'center', justifyContent: 'center' }}><ActivityIndicator size="small" color={colors.muted} style={{ transform: [{ scale: 0.65 }] }} /></View>
            : undefined}
          onSubtitlePress={canOpenModelPicker ? () => { Keyboard.dismiss(); setMentionType(null); setModelPickerOpen(true) } : undefined}
          titleLines={1}
          titleAlign="between"
          onBack={showBackArrow ? handleBack : (splitNav ? undefined : onOpenSessionsDrawer)}
          backIcon={showBackArrow ? ArrowLeft : Menu}
          backAccessory={showBackArrow ? undefined : <ChatInboxButton sessionId={session.sessionId} onPress={onOpenAttentionInbox} />}
          backLabel={showBackArrow ? strings.common.back : strings.chat.openHostSessions}
          action={<>
            {trajectory
              ? (
                <IconButton
                  label={strings.trajectory.close}
                  icon={MessageSquare}
                  dense
                  tint={colors.ink}
                  onPress={() => { Keyboard.dismiss(); setMentionType(null); setTrajectory(false) }}
                />
              )
              : isNewSessionCanvas && !hasComposerContent
                ? null
                : (
                  <IconButton
                    label={strings.chat.newChat}
                    icon={OfficialMenuIcons.newChat}
                    dense
                    onPress={() => void startNewSession()}
                    disabled={missingCodexWorkspace || (sessionBlank && !hasComposerContent) || newSessionPending || busy !== undefined}
                  />
                )}
            <IconButton
              label={strings.sessions.moreActions}
              icon={MoreHorizontal}
              dense
              onPress={() => { Keyboard.dismiss(); setMentionType(null); setHeaderPopoverView('menu') }}
            />
          </>}
        />
      )}
      {!connected && (!connectionRetrying || searchActive) && (
        <Pressable style={styles.connectionBanner} accessibilityRole="button"
          accessibilityLabel={connectionRetrying ? strings.chat.reconnecting : strings.chat.offline}
          accessibilityState={{ disabled: connectionRetrying, busy: connectionRetrying }}
          accessibilityLiveRegion="polite" disabled={connectionRetrying}
          onPress={() => void reconnectCurrentSession()}>
          <View style={styles.connectionDot} />
          <Text style={styles.connectionBannerText} numberOfLines={1}>
            {connectionRetrying ? <>{strings.chat.reconnecting.replace(/…$/, '')}<AnimatedEllipsis /></> : strings.chat.offline}
          </Text>
        </Pressable>
      )}
      {acpReadOnly && (
        <View style={styles.errorBanner} accessibilityRole="alert">
          <View style={styles.errorDot} />
          <Text style={styles.errorBannerText}>{strings.errors.CURSOR_SESSION_OWNED}</Text>
        </View>
      )}
      {undoArchive}
      {storeErrorBanner}
      {memoryError !== undefined && (
        <View style={styles.errorBanner} accessibilityRole="alert">
          <View style={styles.errorDot} />
          <Text style={styles.errorBannerText} numberOfLines={2}>
            {memoryError}
          </Text>
        </View>
      )}
    </>
  const expandedComposerInput = {
    selection: mentionInput.selection,
    onChangeText: (value: string) => {
      mentionInput.onChangeText(value)
      mentionInput.closeMention()
    },
    onSelectionChange: (event: Parameters<typeof mentionInput.onSelectionChange>[0]) => {
      mentionInput.onSelectionChange(event)
      mentionInput.closeMention()
    },
  }
  return (
    <ChatImageProvider value={imageLoader}>
      <MarkdownLinkProvider onLinkPress={onOpenLink} onFilePress={openWorkspaceFile} canStatFiles={connected}>
      <TurnDiffProvider turns={currentSessionTurnDiffs} onOpenTurnDiff={hostWorkspaceGit && hostWorkspaceGitTurns && connected ? openTurnDiff : undefined}>
      <View style={styles.splitMain} {...swipeRightTouchProps}>
        <TextSelectionAskAgentContext.Provider value={acpReadOnly ? undefined : handleAskAgentSelection}>
        {header}
        <ChatErrorBoundary resetKey={session.sessionId}><Animated.View style={[{ flex: 1 }, { opacity: trajectoryMotion, transform: [{ translateY: trajectoryMotion.interpolate({ inputRange: [0, 1], outputRange: [resolveMotion('fullscreen', reduceMotion).translate, 0] }) }] }]}>{trajectory ? <ChatTrajectory key={session.sessionId} items={transcript} renderImages={images => <ChatImages images={images} />} hasMore={historyHasMore} loading={historyLoadingOlder} loadOlder={() => void loadOlderHistory()} renderItem={item => <ChatItemView item={item} compact={false} busyAction={busy} onApproval={respondApproval} onQuestion={respondQuestion} />} /> : <>
        <BlurTargetView ref={conversationGlassTarget} collapsable={false} style={{ flex: 1 }}>
        <>
        <FlatList
          key={readingListKey}
          contentOffset={initialContentOffset}
          ref={listRef}
          style={[styles.list, readableColumn]}
          contentContainerStyle={[styles.listContent, visibleMessages.length === 0 ? styles.emptyList : styles.shortConversation]}
          data={displaySections}
          keyExtractor={item => item.key}
          renderItem={renderChatItem}
          initialNumToRender={initialNumToRender}
          maxToRenderPerBatch={1}
          updateCellsBatchingPeriod={32}
          windowSize={windowSize}
          removeClippedSubviews={false}
          keyboardShouldPersistTaps="handled"
          keyboardDismissMode="on-drag"
          onLayout={onListLayout}
          onContentSizeChange={onListContentSizeChange}
          onScroll={onListScroll}
          onViewableItemsChanged={viewability}
          onScrollToIndexFailed={onScrollToIndexFailed}
          maintainVisibleContentPosition={maintainVisibleContentPosition}
          scrollEventThrottle={16}
          onScrollBeginDrag={onScrollBeginDrag}
          onScrollEndDrag={onListDragEnd}
          onMomentumScrollBegin={onMomentumScrollBegin}
          onMomentumScrollEnd={onListMomentumEnd}
          ListEmptyComponent={approval !== undefined ? null : showCenterLoader
            ? <View style={{ padding: spacing.xl }}><ActivityIndicator accessibilityLabel={statusLabel ?? strings.chat.syncingHistory} size="large" color={colors.muted} /></View>
            : (
              <WelcomeMessage
                variant={isNewSessionCanvas ? 'new-session' : 'default'}
                policyHint={strings.chat[(BACKEND_CHAT_TEXT_KEYS[session.backend ?? 'harness'] ?? BACKEND_CHAT_TEXT_KEYS.harness).policyHint]}
              />
            )}
          ListFooterComponent={replyActive ? (
            <ReplyStatusBanner
              label={stopping
                ? strings.chat.stopping
                : modelRetry !== undefined ? strings.chat.modelRetry(modelRetry)
                : strings.chat[(BACKEND_CHAT_TEXT_KEYS[session.backend ?? 'harness'] ?? BACKEND_CHAT_TEXT_KEYS.harness).generating]}
              stopping={stopping}
            />
          ) : undefined}
          ListHeaderComponent={hasHiddenSections || historyHasMore ? (
            <View>
              {/* Preserve the header height through automatic history loads.
                  Replacing the buttons with a smaller spinner moves every row. */}
              <View
                style={historyLoadingOlder ? { opacity: 0 } : undefined}
                pointerEvents={historyLoadingOlder ? 'none' : 'auto'}
                accessibilityElementsHidden={historyLoadingOlder}
                importantForAccessibility={historyLoadingOlder ? 'no-hide-descendants' : 'auto'}
              >
                {showCompleteTurn && (
                  <Pressable accessibilityRole="button" onPress={() => void loadOlderHistory('turn')} style={styles.olderButton}>
                    <Text style={styles.olderText}>{strings.chat.completeTurn}</Text>
                  </Pressable>
                )}
                <Pressable accessibilityRole="button" onPress={() => showOlder(loadOlderHistory)} style={styles.olderButton}>
                  <Text style={styles.olderText}>{showCompleteTurn && session.backend !== 'codex' ? strings.chat.olderPage : strings.chat.older}</Text>
                </Pressable>
              </View>
              {historyLoadingOlder && (
                <ActivityIndicator style={StyleSheet.absoluteFill} accessibilityLabel={strings.chat.loadingHistory} size="small" color={colors.muted} />
              )}
            </View>
          ) : undefined}
        />
        </>
        </BlurTargetView>
        {/* Floats over the last row only while an older turn owns the viewport. */}
        {awayFromLatest && !trajectory && (
          <View pointerEvents="box-none" style={styles.latestTurnLayer}>
            <View pointerEvents="box-none" style={[readableColumn, styles.latestTurnColumn]}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={newContent ? strings.comfort.newContent : strings.chat.jumpToLatest}
                onPress={jumpToLatest}
                hitSlop={6}
                style={({ pressed }) => [styles.latestTurnButton, pressed && styles.latestTurnButtonPressed]}
              >
                {/* Frosted scrim only: the list scrolls beneath this chip, so
                    a real BlurView here would record on every scroll frame. */}
                <View style={styles.latestTurnGlass} collapsable={false} pointerEvents="none" />
                <ArrowDown size={20} color={colors.ink} strokeWidth={2.4} />
              </Pressable>
            </View>
          </View>
        )}
      </>}</Animated.View></ChatErrorBoundary>
        {approval !== undefined && (
          <View style={[readableColumn, styles.approvalDock]}>
            <ApprovalCard
              key={`${memoryKey}:${approval.id}`}
              item={approval}
              onRespond={respondApproval}
              dock={{ count: approvalCount, disabled: !connected || acpReadOnly, maxHeight: Math.min(200, height * 0.2) }}
            />
          </View>
        )}
        </TextSelectionAskAgentContext.Provider>

      {mentionType !== null && (
        <Pressable
          style={[styles.mentionBackdrop, styles.mentionBackdropGlass]}
          onPress={() => { closeMention(); Keyboard.dismiss() }}
          accessibilityRole="button"
          accessibilityLabel={strings.common.close}
        >
          {/* The conversation BlurTargetView is unmounted in trajectory mode, so there is
              nothing to sample; render the scrim alone instead of a target-less BlurView. */}
          <GlassBackdrop blurTarget={trajectory ? undefined : conversationGlassTarget} />
        </Pressable>
      )}
      {!searchActive && (
        <View ref={composerAnchorRef} collapsable={false} style={styles.composerWrap}>
          <View style={[styles.composerInner, readableColumn]}>
          {connected && (session.backend === undefined || session.backend === 'harness' || Boolean(session.projections?.values?.todos) || Boolean(session.projections?.values?.goal) || childSessions.length > 0 || (teamState !== undefined && teamState.members.length > 0)) && (
            <SessionActivityDock
              session={session}
              connectionGeneration={chatImageConnectionGeneration()}
              childSessions={childSessions}
              teamState={teamState}
              sessions={sessions}
              onOpenSession={targetSession => void openSession(targetSession)}
            />
          )}
          {queueItems.length > 0 && <QueueDock sessionId={session.sessionId} items={queueItems} />}
          {isNewSessionCanvas && (
            <NewSessionTargetBar
              deviceName={hostName}
              devicePlatform={hostPlatform}
              connectionPhase={connection.phase}
              backend={sessionBackend}
              workspaceTitle={currentWorkspace?.title}
              busy={busy !== undefined || blankSessionSwitching}
              switchingSlot={blankSessionSwitchingSlot}
              canSwitchDevice={onOpenHostSwitcher !== undefined}
              onPressDevice={onOpenHostSwitcher}
              onPressAgent={() => setNewSessionAgentPickerOpen(true)}
              onPressProject={() => setNewSessionProjectPickerOpen(true)}
            />
          )}
          {replyQuestion && replyKey !== dismissedQuestion && !hasComposerContent && draft === '' && !trajectory && (
            <ScrollView key={replyKey} keyboardShouldPersistTaps="handled"
              style={{ flexGrow: 0, maxHeight: height * 0.42 }}>
              <QuestionForm questions={[replyQuestion]} onClose={() => setDismissedQuestion(replyKey)}
                disabled={!sendReady || !inputEditable}
                onAnswer={async (selected, custom) => {
                  const live = useAppStore.getState()
                  if (live.selectedSession?.sessionId !== session.sessionId) return
                  const latest = textReplyOptions(live.messages[session.sessionId] ?? [])
                  if (!latest || JSON.stringify([memoryKey, latest]) !== replyKey) return
                  const answer = custom[replyQuestion.id]?.trim() || selected[replyQuestion.id]?.[0]
                  if (answer) await submit(answer)
                }} />
            </ScrollView>
          )}
          <ComposerFocusGate disabled={composerExpanded}>
            <ChatComposer
              // Remounting on session/expand changes resets the display
              // mirror from the current draft, so text typed in the expanded
              // editor is never mistaken for this composer's own echo.
              key={`${memoryKey}:${composerExpanded ? 'expanded' : 'inline'}`}
              backend={session.backend} draft={draft} input={mentionInput}
              quotes={quotes} onRemoveQuote={uploadingFiles ? undefined : removeQuote}
              headerSlot={composerHeaderSlot}
              replyActive={replyActive && !acpReadOnly} stopping={stopping} commandRunning={commandRunning}
              hasComposerContent={hasComposerContent} connected={connected} editable={inputEditable}
              composerDisabled={composerDisabled} sendDisabled={sendDisabled} sending={sendGraceActive}
              compactComposer={compactComposer} composerInputMaxHeight={composerInputMaxHeight}
              onOpenExpand={() => { closeMentionRef.current?.(); setComposerExpanded(true) }}
              onOpenActions={openPlusMenu}
              onOpenPrompts={openPromptsPicker}
              onSubmit={() => void submit()} onStop={() => void stopSession()}
            />
          </ComposerFocusGate>
          </View>
        </View>
      )}
      <ExpandedComposer
        key={memoryKey}
        visible={composerExpanded}
        onClose={() => setComposerExpanded(false)}
        backend={session.backend}
        draft={draft}
        quotes={quotes}
        onRemoveQuote={uploadingFiles ? undefined : removeQuote}
        hasAttachments={images.length > 0 || stagedFiles.length > 0 || stagedReferences.length > 0 || pendingHandoff !== undefined}
        input={expandedComposerInput}
        replyActive={replyActive && !acpReadOnly}
        stopping={stopping}
        sending={sendGraceActive}
        sendDisabled={sendDisabled}
        onSubmit={() => void submit()}
        onStop={() => void stopSession()}
      />
      </View>

      <LazySheetHost
        visible={plusMenuOpen}
        render={() => (
          <ChatActionMenu
            visible={plusMenuOpen} onClose={closePlusMenu} anchor={sheetAnchor}
            onDismiss={plusMenuActions.onDismiss} runAfterClose={runAfterPlusMenu}
            attachmentPicking={attachmentPicking}
            takePhoto={takePhoto} pickImages={pickImages} pickFiles={pickFiles}
            workspaceLabel={workspaceLabel} modeLabel={modeLabel}
            supportsModeSelection={supportsModeSelection} agentPresetSelecting={agentPresetSelecting}
            toolsAvailable={connected}
            permissionsAvailable={permissions !== undefined} permissionSelecting={permissionSelecting}
            permissionDisabled={permissionSelecting || (replyActive && !hasComposerContent)}
            permissionLabel={permissions === undefined ? undefined : permissionDisplayName(permissions.currentValue, currentPermission?.name)}
            onReferenceChat={(session.backend ?? 'harness') === 'harness' ? () => setReferenceChatOpen(true) : undefined}
            onOpenWorkspace={() => setHeaderPopoverView('workspace-standalone')} onOpenMode={() => setModePickerOpen(true)}
            onOpenTools={() => setToolPickerOpen(true)} onOpenPermissions={() => setPermissionPickerOpen(true)}
            agentTeamAvailable={agentTeamAvailable}
            agentTeamEnabled={agentTeamEnabled}
            agentTeamToggling={agentTeamToggling}
            onToggleAgentTeam={enabled => { void setAgentTeamEnabled(enabled) }}
          />
        )}
      />

      {referenceChatOpen && (
        <ReferenceChatModal
          visible={referenceChatOpen}
          currentSessionId={session.sessionId}
          botState={botTeamState}
          onClose={() => setReferenceChatOpen(false)}
          onPick={(_mentionText, candidate) => {
            setStagedReferences(current =>
              current.some(item => item.sessionId === candidate.sessionId)
                ? current
                : [...current, candidate],
            )
          }}
        />
      )}

      <LazySheetHost
        visible={newSessionAgentPickerOpen}
        render={() => (
          <NewSessionAgentPickerModal
            visible={newSessionAgentPickerOpen}
            backend={sessionBackend}
            backends={availableNewSessionBackends}
            customAcpBackends={customAcpBackends}
            onClose={() => setNewSessionAgentPickerOpen(false)}
            onDismiss={newSessionAgentPickerActions.onDismiss}
            onSelect={target => {
              const generation = sessionGenerationRef.current
              newSessionAgentPickerActions.run(
                () => setNewSessionAgentPickerOpen(false),
                () => {
                  if (sessionGenerationRef.current === generation) {
                    void switchBlankSessionBackend(target)
                  }
                },
              )
            }}
          />
        )}
      />
      <LazySheetHost
        visible={newSessionProjectPickerOpen}
        render={() => (
          <NewSessionProjectPickerModal
            visible={newSessionProjectPickerOpen}
            workspaces={newSessionBackendWorkspaces}
            currentWorkspaceId={currentWorkspace?.workspaceId}
            connected={connected}
            onClose={() => setNewSessionProjectPickerOpen(false)}
            onDismiss={newSessionProjectPickerActions.onDismiss}
            onSelect={workspace => {
              const generation = sessionGenerationRef.current
              newSessionProjectPickerActions.run(
                () => setNewSessionProjectPickerOpen(false),
                () => {
                  if (sessionGenerationRef.current === generation) {
                    pickWorkspace(workspace)
                  }
                },
              )
            }}
            onCreateWorkspace={() => {
              const generation = sessionGenerationRef.current
              newSessionProjectPickerActions.run(
                () => setNewSessionProjectPickerOpen(false),
                () => {
                  if (sessionGenerationRef.current === generation) {
                    setNewSessionCreateWorkspaceOpen(true)
                  }
                },
              )
            }}
          />
        )}
      />
      <LazySheetHost
        visible={newSessionCreateWorkspaceOpen}
        render={() => (
          <CreateWorkspaceModal
            visible={newSessionCreateWorkspaceOpen}
            codexAvailable={codexAvailable}
            cursorAvailable={cursorAvailable}
            antigravityAvailable={antigravityAvailable}
            piAvailable={piAvailable}
            opencodeAvailable={opencodeAvailable}
            claudeAvailable={claudeAvailable}
            hermesAvailable={hermesAvailable}
            kimiAvailable={kimiAvailable}
            copilotAvailable={copilotAvailable}
            customAcpBackends={customAcpBackends}
            initialBackend={sessionBackend}
            busy={busy !== undefined && busy.startsWith('create-') && busy.endsWith('-workspace')}
            onClose={() => setNewSessionCreateWorkspaceOpen(false)}
            onCreate={createWorkspace}
            onCreated={workspace => {
              setNewSessionCreateWorkspaceOpen(false)
              pickWorkspace(workspace)
            }}
          />
        )}
      />
      <LazySheetHost
        visible={modelPickerVisible}
        render={() => (
          <ModelPicker
            visible={modelPickerVisible}
            models={sessionModels}
            onClose={() => setModelPickerOpen(false)}
            onPick={pickModel}
          />
        )}
      />
      <TextSelectionAskAgentContext.Provider value={acpReadOnly ? undefined : handleAskAgentSelection}>
        {toolsMode !== undefined && connected && (
          <SessionToolsPanel
            key={`${session.sessionId}:${filesInitialPath ?? ''}`}
            mode={toolsMode}
            sessionId={session.sessionId}
            initialPath={toolsMode === 'files' ? filesInitialPath : undefined}
            initialTurnId={toolsMode === 'changes' ? changesInitialTurnId : undefined}
            turnsSupported={hostWorkspaceGitTurns}
            changesSupported={hostWorkspaceGit}
            onClose={() => { setToolsMode(undefined); setFilesInitialPath(undefined); setChangesInitialTurnId(undefined) }}
            onQuoteToComposer={quoteChangeToComposer}
            onInsertToComposer={insertReviewPromptToComposer}
            reviewComments={currentSessionReviewComments}
            onAddReviewComment={addReviewComment}
            onUpdateReviewComment={updateReviewComment}
            onDeleteReviewComment={deleteReviewComment}
            onClearReviewComments={clearReviewComments}
            onSubmitReviewComments={submitReviewComments}
          />
        )}
        <FileViewerModal
          visible={previewFilePath !== undefined}
          offline={!connected}
          sessionId={session.sessionId}
          file={previewFilePath ?? ''}
          onClose={() => setPreviewFilePath(undefined)}
          onDismiss={fileViewerActions.onDismiss}
          onOpenDirectory={dir => {
            const generation = sessionGenerationRef.current
            fileViewerActions.run(
              () => setPreviewFilePath(undefined),
              () => {
                if (sessionGenerationRef.current !== generation) return
                setFilesInitialPath(dir)
                setToolsMode('files')
              },
            )
          }}
        />
      </TextSelectionAskAgentContext.Provider>
      <LazySheetHost
        visible={permissionPickerVisible}
        render={() => (
          <PermissionPicker loading={permissionLoading} error={permissionError} onRetry={() => setPermissionRevision(v => v + 1)} visible={permissionPickerVisible} permissions={permissions} onClose={() => setPermissionPickerOpen(false)} onPick={pickPermission} />
        )}
      />
      <LazySheetHost
        visible={modePickerOpen}
        render={() => (
          <ModePicker visible={modePickerOpen} options={agentPresetOptions} current={currentAgentPresetId} loading={agentPresetLoading} selecting={agentPresetSelecting} onClose={() => setModePickerOpen(false)} onPick={pickMode} />
        )}
      />
      <ChatHeaderMenuPopover
        view={headerPopoverView}
        onChangeView={setHeaderPopoverView}
        onDismiss={headerPopoverActions.onDismiss}
        runAfterClose={runAfterHeaderPopover}
        sessionTitle={chatSessionTitle}
        sessionId={session.sessionId}
        workspaces={workspaces}
        sessionBackend={session.backend}
        busy={busy}
        connected={connected}
        canSearch={!trajectory && visibleMessages.length > 0}
        canPin={canPinCurrentSession}
        isPinned={sessionPinned}
        trajectory={trajectory}
        canHandoff={canHandoffCurrentSession}
        canArchive={canArchiveSession}
        archived={sessionArchived}
        onSearchInChat={openSearchInChat}
        onTogglePin={togglePinCurrentSession}
        onToggleTrajectory={() => {
          Keyboard.dismiss()
          setMentionType(null)
          setTrajectory(value => !value)
        }}
        onHandoff={() => onOpenHandoff(session, currentWorkspace)}
        onOpenSessionInfo={() => setSessionInfoOpen(true)}
        onToggleArchive={toggleArchiveCurrentSession}
        sessionBlank={sessionBlank}
        onPickWorkspace={pickWorkspace}
        onManageWorkspaces={() => {
          if (onOpenWorkspaces !== undefined) onOpenWorkspaces(currentWorkspace === undefined ? undefined : workspaceStableKey(currentWorkspace, hostPlatform))
          else onOpenSessionsDrawer()
        }}
      />
      <LazySheetHost
        visible={sessionInfoOpen}
        render={() => (
          <SessionInfo
            visible={sessionInfoOpen}
            session={session}
            workspace={currentWorkspace}
            handoffOrigin={handoffBadge?.origin}
            onClose={closeSessionInfo}
            onDismiss={sessionInfoActions.onDismiss}
            runAfterClose={runAfterSessionInfo}
            onOpenWorkspace={() => {
              if (onOpenWorkspaces !== undefined) onOpenWorkspaces(currentWorkspace === undefined ? undefined : workspaceStableKey(currentWorkspace, hostPlatform))
              else onOpenSessionsDrawer()
            }}
            onOpenSession={target => { void openSession(target) }}
            onOpenUsageQuota={onOpenUsageQuota}
          />
        )}
      />
      <LazySheetHost
        visible={toolPickerOpen}
        render={() => (
          <ToolAccessPicker visible={toolPickerOpen} supportsChanges={hostWorkspaceGit} onClose={() => setToolPickerOpen(false)} onDismiss={toolPickerActions.onDismiss} onPick={pickToolMode} />
        )}
      />
      <LazySheetHost
        visible={promptsPickerOpen}
        render={() => (
          <PromptsPicker
            visible={promptsPickerOpen}
            prompts={customPrompts ?? BUILT_IN_PROMPTS}
            actionMode={quickPromptActionMode}
            onToggleActionMode={mode => {
              void setQuickPromptActionMode(mode).catch(() => {
                Alert.alert(strings.settings.quickPromptActionMode, strings.settings.quickPromptActionSaveFailed)
              })
            }}
            onClose={() => setPromptsPickerOpen(false)}
            onPick={prompt => void pickQuickPrompt(prompt)}
            onManage={() => { setPromptsPickerOpen(false); setPromptsManagerOpen(true) }}
          />
        )}
      />
      <LazySheetHost
        visible={promptsManagerOpen}
        render={() => (
          <PromptsManager
            visible={promptsManagerOpen}
            prompts={customPrompts ?? BUILT_IN_PROMPTS}
            promptsLoading={promptsLoading}
            onBack={() => { setPromptsManagerOpen(false); setPromptsPickerOpen(true) }}
            onClose={() => setPromptsManagerOpen(false)}
            onAdd={() => { setPromptsManagerOpen(false); setPromptEditing('new') }}
            onEdit={prompt => { setPromptsManagerOpen(false); setPromptEditing(prompt) }}
            onDelete={deletePrompt}
            undoPrompt={undoPrompt}
          />
        )}
      />
      <LazySheetHost
        visible={promptEditing !== null}
        render={() => (
          <PromptEditor
            visible={promptEditing !== null}
            prompt={promptEditing === 'new' || promptEditing === null ? undefined : promptEditing}
            promptsLoading={promptsLoading}
            onBack={() => { setPromptEditing(null); setPromptsManagerOpen(true) }}
            onClose={() => setPromptEditing(null)}
            onSave={(title, text) => void savePromptEdit(title, text)}
          />
        )}
      />
      {previewImageUri !== undefined && (
        <Modal
          visible
          transparent
          animationType="none"
          onRequestClose={() => setPreviewImageUri(undefined)}
          statusBarTranslucent
        >
          <View style={styles.lightboxBackdrop}>
            <Pressable style={StyleSheet.absoluteFill} onPress={() => setPreviewImageUri(undefined)} />
            <Animated.Image
              source={{ uri: previewImageUri }}
              style={[styles.lightboxImage, {
                opacity: lightboxMotion,
                transform: [{ scale: lightboxMotion.interpolate({ inputRange: [0, 1], outputRange: [0.94, 1] }) }],
              }]}
              resizeMode="contain"
            />
            <Pressable
              style={styles.lightboxClose}
              onPress={() => setPreviewImageUri(undefined)}
              accessibilityRole="button"
              accessibilityLabel={strings.common.close}
              hitSlop={12}
            >
              <X size={24} color="#ffffff" />
            </Pressable>
          </View>
        </Modal>
      )}
      <HandoffDraftPreviewModal
        visible={pendingHandoffPreviewOpen && pendingHandoff !== undefined}
        draft={pendingHandoff}
        onClose={() => setPendingHandoffPreviewOpen(false)}
      />
      </TurnDiffProvider>
      </MarkdownLinkProvider>
    </ChatImageProvider>
  )
})

export { ModalSurface,usePickerListMaxHeight } from './chat/modal'
