import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Keyboard, Pressable, ScrollView, Text, View } from 'react-native'
import { Image as ImageIcon, Paperclip, X } from 'lucide-react-native'
import { strings as s } from '../../locales/i18n'
import {
  botConversationInbox,
  filterVisibleBotMessages,
  objects,
  text,
  type BotEntry,
  type BotObject,
  type BotRemoteClient,
  type BotRoom,
  type BotState,
} from '../../services/bot-catalog'
import { browseScope } from '../../services/browse-memory'
import { downloadScope } from '../../services/download-cache'
import { useBotTeamStore } from '../../state/bot-store'
import { chatSections, type ChatSection } from '../../state/message-helpers'
import { useAppStore } from '../../state/store'
import type { ChatItem, RemoteSession } from '../../types'
import { decodeSessionMentionUri, markdownFilePath, MarkdownLinkProvider, openSafeExternalUrl } from '../../ui/markdown'
import { useResponsiveLayout } from '../../ui/responsive'
import { useTheme } from '../../ui/theme-context'
import { useThemedStyles } from '../../ui/use-themed-styles'
import { ChatComposer } from '../chat/composer'
import type { ExpandedComposerProps } from '../chat/expanded-composer'
import { QueueDock, type ChatItemView } from '../chat/messages'
import { createStyles as createChatStyles } from '../chat/styles'
import { useChatPrompts } from '../chat/use-chat-prompts'
import { useSessionUiArtifacts } from '../chat/use-session-ui-artifacts'
import { BotMessageActionsContext } from '../message-actions'
import { BotConversationList, useConversationScrollController } from './conversation-list'
import { BotConversationOverlays } from './conversation-overlays'
import { WorkerPanel } from './worker-panel'
import { BotConversationPendingDock, BotConversationStatusStrips } from './conversation-pending-dock'
import { buildBotChatRows, buildBotQueueItems, hasBotEarlierParts, isBotConversationRunning, selectBotPendingState, type BotPendingState } from './conversation-rows'
import type { BotPerform } from './editor'
import { botMentionTarget, linkBotMentions } from './mentions'
import { ReferencedChatPills } from './reference-chat-modal'
import { createBotStyles } from './styles'
import { useBotConversationComposer, type StagedBotFile, type StagedBotImage } from './use-bot-conversation-composer'
import { useBotConversationPolling } from './use-bot-conversation-polling'

const EMPTY: ChatItem[] = []

function handleBotMarkdownLink(params: {
  href: string
  ready: boolean
  connected: boolean
  bots: BotEntry[]
  currentBotId?: string
  sessions: readonly RemoteSession[]
  onSelectBot: (id: string) => void
  openSession: (session: RemoteSession) => Promise<unknown>
  setFileLinkPath: (path: string | undefined) => void
}) {
  const { href, ready, connected, bots, currentBotId, sessions, onSelectBot, openSession, setFileLinkPath } = params
  if (href.startsWith('https://bots.local/')) {
    if (!ready || !connected) return
    const target = botMentionTarget(href, bots)
    if (target !== undefined && target !== currentBotId) onSelectBot(target)
    return
  }
  // External URLs open in browser regardless of bot readiness or connection state
  if (openSafeExternalUrl(href)) return
  if (!ready) return
  const targetSessionId = decodeSessionMentionUri(href)
  if (targetSessionId !== undefined) {
    if (!connected) return
    const matchedBot = bots.find(
      entry => entry.sessionId === targetSessionId || entry.id === targetSessionId || entry.parts?.includes(targetSessionId),
    )
    if (matchedBot !== undefined) {
      if (matchedBot.id !== currentBotId) onSelectBot(matchedBot.id)
      return
    }
    const matchedSession = sessions.find(item => item.sessionId === targetSessionId)
    if (matchedSession !== undefined) void openSession(matchedSession)
    return
  }
  const path = markdownFilePath(href)
  if (path !== undefined) setFileLinkPath(path)
}

function isBotInputDisabled(params: {
  active: boolean
  ready: boolean
  bot?: BotEntry
  room?: BotRoom
  sessionId: string
  readOnly?: string
}): boolean {
  const { active, ready, bot, room, sessionId, readOnly } = params
  return !active
    || !ready
    || (bot !== undefined && bot.sessionId !== sessionId)
    || (room !== undefined && (room.sessionId || room.id) !== sessionId)
    || readOnly !== undefined
}

function hasLiveFooterWorkFor(selectedRunning: boolean, pending: BotPendingState, room?: BotRoom): boolean {
  return Boolean(selectedRunning || pending.hasPendingBtw || pending.viewId !== '' || pending.hasDockContent || room !== undefined)
}

function shouldShowLoadOlder(params: {
  hasMore: boolean
  bot?: BotEntry
  room?: BotRoom
  sessionId: string
  cursor: unknown
  client?: BotRemoteClient
}): boolean {
  const { hasMore, bot, room, sessionId, cursor, client } = params
  return hasMore || (hasBotEarlierParts(bot, room, sessionId) && cursor !== null && client !== undefined)
}

function useBotConversationStore(sessionId: string, roomId?: string) {
  const messages = useAppStore(store => store.messages[sessionId] ?? EMPTY)
  const selected = useAppStore(store => store.selectedSession)
  const storeBusy = useAppStore(store => store.busyAction)
  const busySendMode = useAppStore(store => store.busySendMode)
  const quickPromptActionMode = useAppStore(store => store.quickPromptActionMode)
  const setQuickPromptActionMode = useAppStore(store => store.setQuickPromptActionMode)
  const hasMore = useAppStore(store => store.historyHasMore)
  const olderLoading = useAppStore(store => store.historyLoadingOlder)
  const loadOlder = useAppStore(store => store.loadOlderHistory)
  const respondApproval = useAppStore(store => store.respondApproval)
  const respondQuestion = useAppStore(store => store.respondQuestion)
  const stopSession = useAppStore(store => store.stopSession)
  const sessions = useAppStore(store => store.sessions)
  const openSession = useAppStore(store => store.openSession)
  const connected = useAppStore(store => store.connection.phase === 'connected')
  const hostId = useAppStore(store => store.selectedDevice?.deviceId)
  const memoryScope = useAppStore(browseScope)
  const fileDownloadScope = useAppStore(downloadScope)
  const refreshLive = useBotTeamStore(store => store.refreshLive)
  const feedConnected = useBotTeamStore(store => store.feedConnected)
  const roomFeedTick = useBotTeamStore(store => (roomId ? (store.roomFeedSeq[roomId] ?? 0) : 0))
  return {
    messages,
    selected,
    storeBusy,
    busySendMode,
    quickPromptActionMode,
    setQuickPromptActionMode,
    hasMore,
    olderLoading,
    loadOlder,
    respondApproval,
    respondQuestion,
    stopSession,
    sessions,
    openSession,
    connected,
    hostId,
    memoryScope,
    downloadScope: fileDownloadScope,
    refreshLive,
    feedConnected,
    roomFeedTick,
  }
}

function useBotConversationRows(params: {
  messages: readonly ChatItem[]
  hidden?: unknown
  session: RemoteSession
  hostId?: string
  closedCards: BotObject
  isSelectedRunning: boolean
  isStopping: boolean
}) {
  const { messages, hidden, session, hostId, closedCards, isSelectedRunning, isStopping } = params
  const visible = useMemo(() => filterVisibleBotMessages(messages, hidden), [messages, hidden])
  const previousSectionsRef = useRef<readonly ChatSection[]>([])
  useEffect(() => { previousSectionsRef.current = [] }, [session.sessionId])
  const visibleSections = useMemo(() => {
    const next = chatSections(visible, previousSectionsRef.current)
    previousSectionsRef.current = next
    return next
  }, [visible])
  const { uiBySection, visibleUiIds } = useSessionUiArtifacts({
    messages: visible,
    visibleSections,
    hostId,
    sessionId: session.sessionId,
    backend: session.backend,
  })
  return useMemo(() => buildBotChatRows({
    visibleSections,
    uiBySection,
    visibleUiIds,
    closedCards,
    isSelectedRunning,
    isStopping,
  }), [visibleSections, uiBySection, visibleUiIds, closedCards, isSelectedRunning, isStopping])
}

function BotStagedMediaBar({
  images,
  files,
  onRemoveImage,
  onRemoveFile,
}: {
  images: readonly StagedBotImage[]
  files: readonly StagedBotFile[]
  onRemoveImage: (id: string) => void
  onRemoveFile: (id: string) => void
}) {
  const styles = useThemedStyles(createBotStyles)
  const { colors } = useTheme()
  if (images.length === 0 && files.length === 0) return null
  return (
    <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ flexDirection: 'row', gap: 6, paddingBottom: 6 }}>
      {images.map(img => (
        <View key={img.id} style={[styles.row, styles.pillSurface]}>
          <ImageIcon size={13} color={colors.muted} />
          <Text numberOfLines={1} style={[styles.muted, { maxWidth: 140 }]}>{img.name || s.chat.unnamedImage}</Text>
          <Pressable hitSlop={6} onPress={() => onRemoveImage(img.id)}>
            <X size={13} color={colors.muted} />
          </Pressable>
        </View>
      ))}
      {files.map(file => (
        <View key={file.id} style={[styles.row, styles.pillSurface]}>
          <Paperclip size={13} color={colors.muted} />
          <Text numberOfLines={1} style={[styles.muted, { maxWidth: 140 }]}>{file.name}</Text>
          <Pressable hitSlop={6} onPress={() => onRemoveFile(file.id)}>
            <X size={13} color={colors.muted} />
          </Pressable>
        </View>
      ))}
    </ScrollView>
  )
}

function BotConversationComposerArea({
  queue,
  logicalOwnerId,
  composer,
  connected,
  inputDisabled,
  disabled,
  busy,
  stopping,
  onOpenPrompts,
  onStop,
}: {
  logicalOwnerId: string
  queue?: React.ReactNode
  composer: ReturnType<typeof useBotConversationComposer>
  connected: boolean
  inputDisabled: boolean
  disabled: boolean
  busy: boolean
  stopping: boolean
  onOpenPrompts: () => void
  onStop: () => void
}) {
  const chatStyles = useThemedStyles(createChatStyles)
  const { compactHeight, height, landscape, contentMaxWidth } = useResponsiveLayout()
  const compactComposer = landscape || compactHeight
  const composerInputMaxHeight = compactComposer ? Math.max(48, Math.min(96, Math.round(height * 0.22))) : 126
  const readableColumn = { width: '100%' as const, maxWidth: contentMaxWidth, alignSelf: 'center' as const }

  return (
    <View style={chatStyles.composerWrap}>
      <View style={[chatStyles.composerInner, readableColumn]}>
        <ReferencedChatPills
          items={composer.stagedReferences}
          onRemove={sid => composer.setStagedReferences(current => current.filter(item => item.sessionId !== sid))}
        />
        <BotStagedMediaBar
          images={composer.stagedImages}
          files={composer.stagedFiles}
          onRemoveImage={id => composer.setStagedImages(cur => cur.filter(item => item.id !== id))}
          onRemoveFile={id => composer.setStagedFiles(cur => cur.filter(item => item.id !== id))}
        />
        <ChatComposer
          key={logicalOwnerId}
          draft={composer.draft}
          input={composer.composerInputBridge}
          accessibilityLabel={composer.composerLabel}
          placeholder={composer.placeholder}
          headerSlot={queue}
          busyActions={composer.busyActions}
          highlightMentionTokens={false}
          replyActive={composer.replyActive}
          stopping={stopping}
          sending={busy || composer.submitting}
          hasComposerContent={composer.hasComposerContent}
          connected={connected}
          editable={!inputDisabled}
          composerDisabled={disabled}
          sendDisabled={composer.composerSendDisabled}
          compactComposer={compactComposer}
          composerInputMaxHeight={composerInputMaxHeight}
          onOpenExpand={() => {
            composer.setAtQuery(null)
            composer.setComposerExpanded(true)
          }}
          onOpenActions={() => {
            Keyboard.dismiss()
            composer.setAtQuery(null)
            composer.setPlusMenuOpen(true)
          }}
          onOpenPrompts={() => {
            Keyboard.dismiss()
            composer.setAtQuery(null)
            onOpenPrompts()
          }}
          onSubmit={() => void composer.send()}
          onStop={onStop}
        />
      </View>
    </View>
  )
}

export function BotConversation({ bot, room, state, client, session, busy, active, perform, onSelectBot, onExpandedComposerChange }: {
  bot?: BotEntry; room?: BotRoom; state: BotState; client?: BotRemoteClient; session: RemoteSession
  busy: boolean; active: boolean; perform: BotPerform; onSelectBot: (id: string) => void
  onExpandedComposerChange?: (props: ExpandedComposerProps | null) => void
}) {
  const styles = useThemedStyles(createBotStyles)
  const { height } = useResponsiveLayout()
  const store = useBotConversationStore(session.sessionId, room?.id)

  const [sideChatOpen, setSideChatOpen] = useState(false)
  const [selectedTaskId, setSelectedTaskId] = useState<string | undefined>(undefined)
  const [fileLinkPath, setFileLinkPath] = useState<string>()
  const [error, setError] = useState<string>()

  const prompts = useChatPrompts(store.connected ? 'connected' : 'disconnected')
  const logicalOwnerId = bot?.id ?? room?.id ?? session.sessionId
  const ready = store.selected?.sessionId === session.sessionId
  const selectedRunning = store.selected?.running === true
  const sessionRunning = ready && selectedRunning
  const stopping = store.storeBusy === 'stop-session'
  const botRunning = isBotConversationRunning(bot, room, state)
  const inputDisabled = isBotInputDisabled({ active, ready, bot, room, sessionId: session.sessionId, readOnly: state.readOnly })
  const disabled = busy || inputDisabled || !store.connected || client === undefined

  const transformText = useCallback((value: string) => linkBotMentions(value, state.bots, bot?.id), [state.bots, bot?.id])
  const botById = useCallback((id: string) => state.bots.find(entry => entry.id === id), [state.bots])
  const mentions = useMemo(() => ({ bots: state.bots, selfId: bot?.id, onPress: onSelectBot }), [state.bots, bot?.id, onSelectBot])
  const selectedTask = useMemo(
    () => (selectedTaskId ? objects(bot?.tasks).find(t => text(t.id) === selectedTaskId) : undefined),
    [bot?.tasks, selectedTaskId],
  )

  const scroll = useConversationScrollController()
  const { followEndIfAtEnd, resetToEnd, markManualScroll, scrollToEndAnimated } = scroll

  const pending = useMemo(
    () => selectBotPendingState({ bot, room, state, sessionId: session.sessionId, logicalOwnerId }),
    [bot, room, state, session.sessionId, logicalOwnerId],
  )

  const polling = useBotConversationPolling({
    bot,
    room,
    client,
    sessionId: session.sessionId,
    downloadScope: store.downloadScope,
    active,
    connected: store.connected,
    ready,
    messages: store.messages,
    selectedRunning,
    pendingWaits: pending.pendingWaits,
    hasLiveFooterWork: hasLiveFooterWorkFor(selectedRunning, pending, room),
    hasPendingBtw: pending.hasPendingBtw,
    feedConnected: store.feedConnected,
    roomFeedTick: store.roomFeedTick,
    refreshLive: store.refreshLive,
    setError,
    onSessionReset: resetToEnd,
    onMarkManualScroll: markManualScroll,
  })

  const onResetOwnerOverlays = useCallback(() => {
    setFileLinkPath(undefined)
    setSideChatOpen(false)
    setSelectedTaskId(undefined)
  }, [])

  const composer = useBotConversationComposer({
    bot,
    room,
    state,
    client,
    sessionId: session.sessionId,
    logicalOwnerId,
    memoryScope: store.memoryScope,
    connected: store.connected,
    disabled,
    busy,
    botRunning,
    sessionRunning,
    stopping,
    busySendMode: store.busySendMode,
    quickPromptActionMode: store.quickPromptActionMode,
    mountedRef: polling.mountedRef,
    requestRef: polling.requestRef,
    perform,
    stopSession: store.stopSession,
    setError,
    onFollowEnd: resetToEnd,
    setPromptsPickerOpen: prompts.setPromptsPickerOpen,
    onResetOwnerOverlays,
    onExpandedComposerChange,
  })

  const approvalsKey = pending.approvals.map(entry => text(entry.id)).join(',')
  const btwKey = pending.activeBtwCards.map(card => `${text(card.id)}:${text(card.status)}`).join(',')
  useEffect(() => {
    followEndIfAtEnd()
  }, [followEndIfAtEnd, pending.questionId, pending.viewId, approvalsKey, btwKey, room?.paused, pending.hasDesktopPendingRequest])

  const onLinkPress = useCallback((href: string) => {
    handleBotMarkdownLink({
      href,
      ready,
      connected: store.connected,
      bots: state.bots,
      currentBotId: bot?.id,
      sessions: store.sessions,
      onSelectBot,
      openSession: store.openSession,
      setFileLinkPath,
    })
  }, [ready, store.connected, state.bots, bot?.id, store.sessions, onSelectBot, store.openSession])

  const inboxProjection = botConversationInbox(session.sessionId, store.selected)
  const queueItems = useMemo(() => buildBotQueueItems(inboxProjection, store.messages), [inboxProjection, store.messages])
  const rows = useBotConversationRows({
    messages: store.messages,
    hidden: state.exchangeTurns[session.sessionId],
    session,
    hostId: store.hostId,
    closedCards: pending.closedCards,
    isSelectedRunning: selectedRunning,
    isStopping: stopping,
  })

  const onApproval: Parameters<typeof ChatItemView>[0]['onApproval'] = async (...args) => {
    if (disabled) return
    await store.respondApproval(...args)
    void store.refreshLive({ forceFull: true })
  }
  const onQuestion: Parameters<typeof ChatItemView>[0]['onQuestion'] = async (...args) => {
    if (disabled) return
    await store.respondQuestion(...args)
    void store.refreshLive({ forceFull: true })
  }

  return (
    <BotMessageActionsContext.Provider value={true}>
      <MarkdownLinkProvider onLinkPress={onLinkPress} transformText={transformText}>
        <View style={styles.flex}>
          <BotConversationList
            bot={bot}
            room={room}
            state={state}
            client={client}
            sessionId={session.sessionId}
            ready={ready}
            connected={store.connected}
            disabled={disabled}
            rows={rows}
            earlier={polling.earlier}
            progress={polling.progress}
            speaking={polling.speaking}
            closedCards={pending.closedCards}
            view={pending.view}
            viewId={pending.viewId}
            showLoadOlder={shouldShowLoadOlder({ hasMore: store.hasMore, bot, room, sessionId: session.sessionId, cursor: polling.cursor, client })}
            hasMore={store.hasMore}
            olderLoading={store.olderLoading}
            olderBusy={polling.olderBusy}
            storeBusy={store.storeBusy}
            scroll={scroll}
            botById={botById}
            mentions={mentions}
            loadOlder={store.loadOlder}
            earlierPage={polling.earlierPage}
            onSendPrompt={composer.onSendPrompt}
            onApproval={onApproval}
            onQuestion={onQuestion}
            onDownloadPresented={polling.onDownloadPresented}
            perform={perform}
          />
          {error && <Text accessibilityRole="alert" style={styles.error}>{error}</Text>}
          <BotConversationPendingDock
            bot={bot}
            room={room}
            state={state}
            sessionId={session.sessionId}
            pending={pending}
            waitNow={polling.waitNow}
            maxHeight={Math.round(height * 0.44)}
            disabled={disabled}
            onJumpToView={scrollToEndAnimated}
            perform={perform}
          />
          {client && active && <WorkerPanel
            key={JSON.stringify([bot?.id, room?.id, room?.members, session.sessionId])}
            bot={bot} room={room} state={state} client={client} disabled={disabled} perform={perform}
          />}
          <BotConversationStatusStrips
            bot={bot}
            room={room}
            state={state}
            sessionId={session.sessionId}
            botRunning={botRunning}
            sessionRunning={sessionRunning}
            disabled={disabled}
            queueItems={queueItems}
            onSelectTask={setSelectedTaskId}
            onOpenSideChat={() => setSideChatOpen(true)}
            onSteerQueueItem={composer.steerQueueItem}
            perform={perform}
          />
          <BotConversationComposerArea
            queue={bot !== undefined && queueItems.length > 0 && (
              <QueueDock
                key={session.sessionId}
                sessionId={session.sessionId}
                collapsible
                items={queueItems}
                showSteer={botRunning || sessionRunning}
                disabled={disabled}
                onSteer={composer.steerQueueItem}
              />
            )}
            logicalOwnerId={logicalOwnerId}
            composer={composer}
            connected={store.connected}
            inputDisabled={inputDisabled}
            disabled={disabled}
            busy={busy}
            stopping={stopping}
            onOpenPrompts={() => prompts.setPromptsPickerOpen(true)}
            onStop={() => void store.stopSession()}
          />
          <BotConversationOverlays
            bot={bot}
            state={state}
            client={client}
            sessionId={session.sessionId}
            active={active}
            connected={store.connected}
            ready={ready}
            disabled={disabled}
            downloadScope={store.downloadScope}
            perform={perform}
            plusMenuOpen={composer.plusMenuOpen}
            onClosePlusMenu={() => composer.setPlusMenuOpen(false)}
            onOpenReferenceChat={() => composer.setReferenceChatOpen(true)}
            onPickImages={() => void composer.pickBotImages()}
            onPickFiles={() => void composer.pickBotFiles()}
            sideChatOpen={sideChatOpen}
            onOpenSideChat={() => setSideChatOpen(true)}
            onCloseSideChat={() => setSideChatOpen(false)}
            selectedTask={selectedTask}
            onCloseTaskDetail={() => setSelectedTaskId(undefined)}
            referenceChatOpen={composer.referenceChatOpen}
            onCloseReferenceChat={() => composer.setReferenceChatOpen(false)}
            onPickReferencedChat={composer.handlePickReferencedChat}
            promptsPickerOpen={prompts.promptsPickerOpen}
            setPromptsPickerOpen={prompts.setPromptsPickerOpen}
            promptsManagerOpen={prompts.promptsManagerOpen}
            setPromptsManagerOpen={prompts.setPromptsManagerOpen}
            promptEditing={prompts.promptEditing}
            setPromptEditing={prompts.setPromptEditing}
            customPrompts={prompts.customPrompts}
            promptsLoading={prompts.promptsLoading}
            quickPromptActionMode={store.quickPromptActionMode}
            setQuickPromptActionMode={store.setQuickPromptActionMode}
            onPickQuickPrompt={prompt => void composer.pickQuickPrompt(prompt)}
            onSavePromptEdit={(title, promptText) => void prompts.savePromptEdit(title, promptText)}
            undoPrompt={prompts.undoPrompt}
            onDeletePrompt={prompt => void prompts.deletePrompt(prompt)}
            fileLinkPath={fileLinkPath}
            onCloseFileLink={() => setFileLinkPath(undefined)}
            savedFile={polling.savedFile}
            onClearSavedFile={() => polling.setSavedFile(undefined)}
            onRefreshSavedFile={(file, fileSessionId) => void polling.onDownloadPresented(file, fileSessionId, true)}
          />
        </View>
      </MarkdownLinkProvider>
    </BotMessageActionsContext.Provider>
  )
}
