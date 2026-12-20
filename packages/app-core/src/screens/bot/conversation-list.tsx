import { useCallback, useEffect, useRef, useState } from 'react'
import {
  ActivityIndicator,
  FlatList,
  Pressable,
  Text,
  View,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
} from 'react-native'
import { ArrowDown } from 'lucide-react-native'
import { strings as s } from '../../locales/i18n'
import { object, objects, text, type BotEntry, type BotObject, type BotRemoteClient, type BotRoom, type BotState } from '../../services/bot-catalog'
import { pollRoomRows, preferredRoomRows, ROOM_ROWS_INTERVAL_MS, ROOM_ROWS_LEGACY_INTERVAL_MS, ROOM_ROWS_LEGACY_MISSES, type RoomRowsPoll } from '../../services/bot-room-rows'
import { browseKey, browseScope, saveGroupRound, useBrowseMemory } from '../../services/browse-memory'
import { useAppStore } from '../../state/store'
import type { UiArtifact } from '../../state/ui-artifacts'
import type { ChatItem, ToolActivity } from '../../types'
import { NativeMarkdown } from '../../ui/markdown'
import { useResponsiveLayout } from '../../ui/responsive'
import { useTheme } from '../../ui/theme-context'
import { useThemedStyles } from '../../ui/use-themed-styles'
import { ChatActivityGroup, ChatItemView } from '../chat/messages'
import { reachedHistoryEdge } from '../chat/history-gesture'
import { createStyles as createChatStyles } from '../chat/styles'
import { IntelligentUiCard } from '../intelligent-ui-card'
import { BotAsideCard } from './aside'
import { BotSettledCard, BotViewCard } from './cards'
import type { BotChatRow } from './conversation-rows'
import type { BotPerform } from './editor'
import { parseBotReplyPayload, parseRelayRange } from './replies'
import { BotReplies, BotViaPill, type BotMentionContext } from './reply-view'
import { createBotStyles } from './styles'

export interface ConversationScrollController {
  listRef: React.RefObject<FlatList<BotChatRow> | null>
  followEnd: () => void
  followEndIfAtEnd: () => void
  cancelFollowEnd: () => void
  scrollToEndAnimated: () => void
  awayFromEnd: boolean
  jumpToLatest: () => void
  markManualScroll: () => void
  clearHistoryGesture: () => void
  resetToEnd: () => void
  onScrollBeginDrag: (event: NativeSyntheticEvent<NativeScrollEvent>) => void
  onScrollEndDrag: (event: NativeSyntheticEvent<NativeScrollEvent>, onReachHistoryEdge?: () => void) => void
  onMomentumScrollBegin: () => void
  onMomentumScrollEnd: (event: NativeSyntheticEvent<NativeScrollEvent>, onReachHistoryEdge?: () => void) => void
  onScroll: (event: NativeSyntheticEvent<NativeScrollEvent>, onReachHistoryEdge?: () => void) => void
}

export function useConversationScrollController(): ConversationScrollController {
  const listRef = useRef<FlatList<BotChatRow>>(null)
  const atEnd = useRef(true)
  const [awayFromEnd, setAwayFromEnd] = useState(false)
  const awayFromEndRef = useRef(false)
  const syncAwayFromEnd = useCallback((away: boolean) => {
    if (awayFromEndRef.current === away) return
    awayFromEndRef.current = away
    setAwayFromEnd(away)
  }, [])
  const scrolling = useRef(false)
  const historyGesture = useRef<number | null>(null)
  const scrollFrame = useRef<number | undefined>(undefined)

  const cancelFollowEnd = useCallback(() => {
    if (scrollFrame.current !== undefined) {
      cancelAnimationFrame(scrollFrame.current)
      scrollFrame.current = undefined
    }
  }, [])

  const followEnd = useCallback(() => {
    if (!atEnd.current || scrolling.current) return
    cancelFollowEnd()
    scrollFrame.current = requestAnimationFrame(() => {
      scrollFrame.current = undefined
      if (atEnd.current && !scrolling.current) listRef.current?.scrollToEnd({ animated: false })
    })
  }, [cancelFollowEnd])

  const followEndIfAtEnd = useCallback(() => {
    if (atEnd.current) followEnd()
  }, [followEnd])

  const scrollToEndAnimated = useCallback(() => {
    historyGesture.current = null
    cancelFollowEnd()
    atEnd.current = true
    syncAwayFromEnd(false)
    listRef.current?.scrollToEnd({ animated: true })
  }, [cancelFollowEnd, syncAwayFromEnd])

  // One-tap jump back to the newest row after reading history. Instant (not
  // animated) like the chat page's jumpToLatest: a long virtualized list
  // cannot reliably animate to a not-yet-rendered end on Android. The RAF
  // pass re-asserts the end once rows below finish re-measuring. Both calls
  // share scrollFrame, so a later followEnd cancels this frame and vice versa.
  const jumpToLatest = useCallback(() => {
    historyGesture.current = null
    cancelFollowEnd()
    atEnd.current = true
    scrolling.current = false
    syncAwayFromEnd(false)
    listRef.current?.scrollToEnd({ animated: false })
    scrollFrame.current = requestAnimationFrame(() => {
      scrollFrame.current = undefined
      if (atEnd.current) listRef.current?.scrollToEnd({ animated: false })
    })
  }, [cancelFollowEnd, syncAwayFromEnd])

  const markManualScroll = useCallback(() => {
    atEnd.current = false
    syncAwayFromEnd(true)
  }, [syncAwayFromEnd])

  const clearHistoryGesture = useCallback(() => {
    historyGesture.current = null
  }, [])

  const resetToEnd = useCallback(() => {
    historyGesture.current = null
    atEnd.current = true
    scrolling.current = false
    syncAwayFromEnd(false)
    followEnd()
  }, [followEnd, syncAwayFromEnd])

  const updateAtEnd = useCallback((nativeEvent: NativeScrollEvent, onReachHistoryEdge?: () => void) => {
    const { contentOffset, contentSize, layoutMeasurement } = nativeEvent
    atEnd.current = contentSize.height - contentOffset.y - layoutMeasurement.height < 90
    syncAwayFromEnd(!atEnd.current)
    if (scrolling.current && !atEnd.current && reachedHistoryEdge(historyGesture, contentOffset.y)) {
      onReachHistoryEdge?.()
    }
  }, [syncAwayFromEnd])

  const finishScroll = useCallback((event: NativeSyntheticEvent<NativeScrollEvent>, onReachHistoryEdge?: () => void) => {
    updateAtEnd(event.nativeEvent, onReachHistoryEdge)
    scrolling.current = false
    followEnd()
  }, [updateAtEnd, followEnd])

  const onScrollBeginDrag = useCallback((event: NativeSyntheticEvent<NativeScrollEvent>) => {
    historyGesture.current = event.nativeEvent.contentOffset.y
    scrolling.current = true
    cancelFollowEnd()
  }, [cancelFollowEnd])

  const onMomentumScrollBegin = useCallback(() => {
    scrolling.current = true
    cancelFollowEnd()
  }, [cancelFollowEnd])

  const onMomentumScrollEnd = useCallback((event: NativeSyntheticEvent<NativeScrollEvent>, onReachHistoryEdge?: () => void) => {
    finishScroll(event, onReachHistoryEdge)
    historyGesture.current = null
  }, [finishScroll])

  const onScroll = useCallback((event: NativeSyntheticEvent<NativeScrollEvent>, onReachHistoryEdge?: () => void) => {
    if (!scrolling.current) return
    updateAtEnd(event.nativeEvent, onReachHistoryEdge)
  }, [updateAtEnd])

  useEffect(() => () => {
    if (scrollFrame.current !== undefined) cancelAnimationFrame(scrollFrame.current)
  }, [])

  return {
    listRef,
    followEnd,
    followEndIfAtEnd,
    cancelFollowEnd,
    scrollToEndAnimated,
    awayFromEnd,
    jumpToLatest,
    markManualScroll,
    clearHistoryGesture,
    resetToEnd,
    onScrollBeginDrag,
    onScrollEndDrag: finishScroll,
    onMomentumScrollBegin,
    onMomentumScrollEnd,
    onScroll,
  }
}

interface BotConversationItemProps {
  item: ChatItem
  artifacts?: UiArtifact[]
  showActions?: boolean
  sessionId: string
  room?: BotRoom
  client?: BotRemoteClient
  closedCards: BotObject
  view: BotObject
  storeBusy?: string
  botById: (id: string) => BotEntry | undefined
  mentions: BotMentionContext
  onSendPrompt: (promptText: string) => Promise<boolean>
  onApproval: Parameters<typeof ChatItemView>[0]['onApproval']
  onQuestion: Parameters<typeof ChatItemView>[0]['onQuestion']
  onDownloadPresented: (file: BotObject, fallbackSessionId?: string) => Promise<void>
}

function renderAskUserTool(item: ToolActivity, closedCards: BotObject) {
  const closedStatus = text(closedCards[item.id])
  if (closedStatus === '') return undefined
  try {
    const args = object(JSON.parse(item.arguments ?? item.callDetail?.text ?? 'null'))
    return <BotSettledCard title={text(args.question) || text(args.header) || s.bots.question} closed={closedStatus} />
  } catch {
    return <BotSettledCard title={s.bots.question} closed={closedStatus} />
  }
}

function renderShowViewTool(item: ToolActivity, closedCards: BotObject, view: BotObject) {
  // Settled and display-only views live in tool history; only the current
  // pending view has authority to submit, and is rendered in the footer.
  if (view.callId === item.id) return null
  const closedStatus = text(closedCards[item.id])
  if (closedStatus !== '') {
    try {
      const args = object(JSON.parse(item.arguments ?? item.callDetail?.text ?? 'null'))
      return <BotSettledCard title={text(args.title) || s.bots.question} closed={closedStatus} />
    } catch {
      return <BotSettledCard title={s.bots.question} closed={closedStatus} />
    }
  }
  try {
    const args = object(JSON.parse(item.arguments ?? item.callDetail?.text ?? 'null'))
    if (args.view !== undefined) return <BotViewCard pending={args} busy reply={() => {}} />
  } catch { /* Retain the native tool row if its args are unavailable. */ }
  return undefined
}

function BotConversationItem({
  item,
  artifacts,
  showActions,
  sessionId,
  room,
  client,
  closedCards,
  view,
  storeBusy,
  botById,
  mentions,
  onSendPrompt,
  onApproval,
  onQuestion,
  onDownloadPresented,
}: BotConversationItemProps) {
  if (item.kind === 'tool' && item.toolKey === 'ask_user') {
    const rendered = renderAskUserTool(item, closedCards)
    if (rendered !== undefined) return rendered
  }
  if (item.kind === 'tool' && item.toolKey === 'show_view') {
    const rendered = renderShowViewTool(item, closedCards, view)
    if (rendered !== undefined) return rendered
  }
  if (item.kind === 'tool' && item.state === 'finished') {
    const range = parseRelayRange(item.resultDetail?.text)
    if (range) {
      return (
        <BotLedgerReplies
          key={`${sessionId}:${item.id}`}
          client={client}
          sessionId={sessionId}
          callId={item.id}
          range={range}
          botOf={botById}
          mentions={mentions}
          adminId={text(room?.admin)}
          onDownloadPresented={file => void onDownloadPresented(file, sessionId)}
          fallback={null}
        />
      )
    }
    const payload = parseBotReplyPayload(item.resultDetail?.text)
    if (payload !== undefined && payload.rows.length > 0) {
      return (
        <BotReplies
          rows={payload.rows}
          botOf={botById}
          mentions={mentions}
          adminId={text(room?.admin)}
          onDownloadPresented={file => void onDownloadPresented(file, sessionId)}
        />
      )
    }
  }
  if (item.kind === 'tool') return null
  return (
    <ChatItemView
      item={item}
      compact={false}
      showActions={showActions}
      artifacts={artifacts}
      onSendPrompt={onSendPrompt}
      busyAction={storeBusy}
      onApproval={onApproval}
      onQuestion={onQuestion}
      userBubble={room !== undefined}
    />
  )
}

export interface BotConversationListProps {
  bot?: BotEntry
  room?: BotRoom
  state: BotState
  client?: BotRemoteClient
  sessionId: string
  ready: boolean
  connected: boolean
  disabled: boolean
  rows: BotChatRow[]
  earlier: BotObject[]
  progress: BotObject[]
  speaking: string[]
  closedCards: BotObject
  view: BotObject
  viewId: string
  showLoadOlder: boolean
  hasMore: boolean
  olderLoading: boolean
  olderBusy: boolean
  storeBusy?: string
  scroll: ConversationScrollController
  botById: (id: string) => BotEntry | undefined
  mentions: BotMentionContext
  loadOlder: () => Promise<void>
  earlierPage: () => Promise<void>
  onSendPrompt: (promptText: string) => Promise<boolean>
  onApproval: Parameters<typeof ChatItemView>[0]['onApproval']
  onQuestion: Parameters<typeof ChatItemView>[0]['onQuestion']
  onDownloadPresented: (file: BotObject, fallbackSessionId?: string) => Promise<void>
  perform: BotPerform
}

export function BotConversationList({
  bot,
  room,
  state,
  client,
  sessionId,
  ready,
  connected,
  disabled,
  rows,
  earlier,
  progress,
  speaking,
  closedCards,
  view,
  viewId,
  showLoadOlder,
  hasMore,
  olderLoading,
  olderBusy,
  storeBusy,
  scroll,
  botById,
  mentions,
  loadOlder,
  earlierPage,
  onSendPrompt,
  onApproval,
  onQuestion,
  onDownloadPresented,
  perform,
}: BotConversationListProps) {
  const { colors } = useTheme()
  const styles = useThemedStyles(createBotStyles)
  const chatStyles = useThemedStyles(createChatStyles)
  const { contentMaxWidth } = useResponsiveLayout()
  // Same readable column as the chat page's jump-to-latest button (and this
  // screen's composer): without width 100% the column shrink-wraps the
  // button and the layer's alignItems centers it instead of pinning it to
  // the column's right edge.
  const readableColumn = { width: '100%' as const, maxWidth: contentMaxWidth, alignSelf: 'center' as const }
  const canLoadOlder = showLoadOlder && !olderLoading && !olderBusy && ready && connected
  const loadPreviousPage = () => {
    if (!canLoadOlder) return
    scroll.clearHistoryGesture()
    scroll.markManualScroll()
    if (hasMore) void loadOlder()
    else void earlierPage()
  }

  const conversationList = (
    <FlatList
      ref={scroll.listRef}
      style={{ flex: 1 }}
      data={ready ? rows : []}
      keyExtractor={item => item.key}
      renderItem={({ item, index }) => (
        <View style={{ paddingTop: index > 0 && rows[index - 1]?.kind !== 'activity' ? 8 : 0 }}>
          {item.kind === 'activity' ? (
            <ChatActivityGroup dense items={item.items} closed={item.closed} busyAction={storeBusy} onApproval={onApproval} onQuestion={onQuestion} />
          ) : item.kind === 'ui' ? (
            <IntelligentUiCard key={item.key} artifact={item.artifact} onSendPrompt={onSendPrompt} />
          ) : item.kind === 'ui-pointer' ? (
            <Text key={item.key} style={[styles.muted, { marginTop: 6, fontSize: 13 }]}>
              {item.artifact.title || 'Interactive UI'} updated to version {item.artifact.version}; see its original card above.
            </Text>
          ) : item.kind === 'ui-unavailable' ? (
            <Text key={item.key} style={[styles.error, { marginTop: 6, fontSize: 13 }]}>
              Interactive UI could not be restored from this Host result. Check the original tool output and history metadata.
            </Text>
          ) : (
            <BotConversationItem
              item={item.item}
              artifacts={item.artifacts}
              showActions={item.showActions}
              sessionId={sessionId}
              room={room}
              client={client}
              closedCards={closedCards}
              view={view}
              storeBusy={storeBusy}
              botById={botById}
              mentions={mentions}
              onSendPrompt={onSendPrompt}
              onApproval={onApproval}
              onQuestion={onQuestion}
              onDownloadPresented={onDownloadPresented}
            />
          )}
        </View>
      )}
      contentContainerStyle={styles.conversation}
      keyboardShouldPersistTaps="handled"
      keyboardDismissMode="on-drag"
      onLayout={scroll.followEnd}
      maintainVisibleContentPosition={olderLoading || olderBusy ? { minIndexForVisible: 1 } : undefined}
      onScrollBeginDrag={scroll.onScrollBeginDrag}
      onScrollEndDrag={event => scroll.onScrollEndDrag(event, loadPreviousPage)}
      onMomentumScrollBegin={scroll.onMomentumScrollBegin}
      onMomentumScrollEnd={event => scroll.onMomentumScrollEnd(event, loadPreviousPage)}
      onScroll={event => scroll.onScroll(event, loadPreviousPage)}
      scrollEventThrottle={32}
      onContentSizeChange={scroll.followEnd}
      ListEmptyComponent={null}
      ListHeaderComponent={(
        <View style={styles.section}>
          {showLoadOlder && (
            <View style={styles.earlierTop}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={s.bots.loadOlder}
                disabled={!canLoadOlder}
                onPress={loadPreviousPage}
                style={({ pressed }) => [styles.earlierPill, pressed && { opacity: colors.outlineWidth > 0 ? 0.92 : 0.72 }]}
              >
                <Text style={styles.earlierPillText}>{s.bots.loadOlder}</Text>
              </Pressable>
            </View>
          )}
          {earlier.map((entry, i) => (
            entry.kind === 'btw' ? (
              <BotAsideCard
                key={`btw:${text(entry.id)}`}
                card={entry}
                busy={disabled}
                cancel={() => void perform('btw-cancel', { sessionId: bot!.id, id: entry.id })}
                onDelete={() => void perform('btw-delete', { sessionId: bot!.id, cardId: entry.id })}
              />
            ) : entry.kind === 'closed' ? (
              <BotSettledCard
                key={i}
                title={text(entry.title) || text(object(entry.question).question) || s.bots.question}
                closed={text(entry.closed) || 'dismissed'}
              />
            ) : entry.kind === 'view' ? (
              <BotViewCard key={i} pending={entry} busy reply={() => {}} />
            ) : (
              <View key={i} style={styles.card}>
                <View style={styles.row}>
                  <Text style={[styles.muted, styles.grow]}>
                    {entry.kind === 'user' ? s.bots.yourAnswer : text(entry.name) || state.bots.find(b => b.id === text(entry.botId))?.name || bot?.name || room?.name}
                  </Text>
                  {text(entry.via) !== '' && <BotViaPill platform={text(entry.via)} />}
                </View>
                <NativeMarkdown text={text(entry.text)} />
              </View>
            )
          ))}
        </View>
      )}
      ListFooterComponent={(
        <View style={styles.section}>
          {room && progress.length > 0 && (
            <BotReplies
              rows={progress}
              botOf={botById}
              mentions={mentions}
              adminId={text(room?.admin)}
              onDownloadPresented={file => void onDownloadPresented(file, sessionId)}
            />
          )}
          {room && speaking.map(id => (
            <View key={id} style={styles.row}>
              <ActivityIndicator size="small" />
              <Text style={styles.muted}>{state.bots.find(entry => entry.id === id)?.name ?? id} · {s.bots.relayTyping}</Text>
            </View>
          ))}
          {bot && objects(state.btwCards[bot.id]).filter(card => card.botId === bot.id && card.partId === sessionId).slice().reverse().map(card => (
            <BotAsideCard
              key={text(card.id)}
              card={card}
              busy={disabled}
              cancel={() => void perform('btw-cancel', { sessionId: bot.id, id: card.id })}
              onDelete={() => void perform('btw-delete', { sessionId: bot.id, cardId: card.id })}
            />
          ))}
          {viewId !== '' && (
            <BotViewCard
              key={viewId}
              pending={view}
              busy={disabled}
              reply={(action, values) => void perform('view-reply', { sessionId, viewId: view.id, action, values })}
              dismiss={() => void perform('dismiss-view', { sessionId })}
            />
          )}
        </View>
      )}
    />
  )
  return (
    <View style={styles.flex}>
      {conversationList}
      {scroll.awayFromEnd && (
        <View pointerEvents="box-none" style={chatStyles.latestTurnLayer}>
          <View pointerEvents="box-none" style={[readableColumn, chatStyles.latestTurnColumn]}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={s.chat.jumpToLatest}
              onPress={scroll.jumpToLatest}
              hitSlop={6}
              style={({ pressed }) => [chatStyles.latestTurnButton, pressed && chatStyles.latestTurnButtonPressed]}
            >
              {/* Frosted scrim only: the list scrolls beneath this chip. */}
              <View style={chatStyles.latestTurnGlass} collapsable={false} pointerEvents="none" />
              <ArrowDown size={20} color={colors.ink} strokeWidth={2.4} />
            </Pressable>
          </View>
        </View>
      )}
    </View>
  )
}

function BotLedgerReplies({ client, sessionId, callId, range, botOf, mentions, adminId, onDownloadPresented, fallback }: {
  client?: BotRemoteClient
  sessionId: string
  callId: string
  range: { from: number; to?: number; anchor?: string }
  botOf?: (botId: string) => BotEntry | undefined
  mentions?: BotMentionContext
  adminId?: string
  onDownloadPresented?: (file: BotObject) => void
  fallback: React.ReactNode
}) {
  const scope = useAppStore(browseScope)
  const canCache = useAppStore(state => Boolean(state.config?.baseUrl && state.selectedDevice?.identityKey))
  const { from, to, anchor } = range
  const round = JSON.stringify([from, to, anchor])
  const liveRows = useBrowseMemory(state => canCache ? state.entries[browseKey(scope, sessionId)]?.groupRounds?.[`call:${callId}`] : undefined)
  const cachedRows = useBrowseMemory(state => canCache ? state.entries[browseKey(scope, sessionId)]?.groupRounds?.[round] : undefined)
  const [loadError, setLoadError] = useState<string>()
  const [rows, setRows] = useState<BotObject[]>()
  const shown = preferredRoomRows(liveRows ?? cachedRows, rows)
  useEffect(() => {
    const control = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    setLoadError(undefined)
    setRows(undefined)
    if (!client) return
    let misses = 0
    const rangePayload = {
      from,
      ...(to !== undefined ? { to } : {}),
      ...(anchor !== undefined ? { anchor } : {}),
    }
    const tick = async () => {
      let poll: RoomRowsPoll
      try {
        poll = await pollRoomRows(
          (endpoint, payload, signal) => client.call(endpoint, payload, signal),
          { roomId: sessionId, callId, range: rangePayload },
          control.signal,
        )
      } catch (error) {
        if (control.signal.aborted) return
        setLoadError(error instanceof Error ? error.message : s.bots.unavailable)
        return
      }
      if (control.signal.aborted) return
      if (poll.rows !== undefined) {
        misses = 0
        setRows(poll.rows)
        if (canCache) saveGroupRound(scope, sessionId, round, poll.rows)
      } else if (poll.legacy) {
        // An older Host only knows the rounds still running; a settled one is gone.
        // A Host that did not answer at all gets retried instead of counted.
        if (poll.answered) misses += 1
      }
      if (!poll.open) return
      if (poll.legacy && misses >= ROOM_ROWS_LEGACY_MISSES) return
      timer = setTimeout(() => void tick(), poll.legacy ? ROOM_ROWS_LEGACY_INTERVAL_MS : ROOM_ROWS_INTERVAL_MS)
    }
    void tick()
    return () => {
      control.abort()
      if (timer) clearTimeout(timer)
    }
  }, [client, sessionId, callId, scope, canCache, round, from, to, anchor])
  return (
    <View>
      {shown.length ? <BotReplies rows={shown} botOf={botOf} mentions={mentions} adminId={adminId} onDownloadPresented={onDownloadPresented} /> : fallback}
      {loadError && <Text accessibilityRole="alert">{loadError}</Text>}
    </View>
  )
}
