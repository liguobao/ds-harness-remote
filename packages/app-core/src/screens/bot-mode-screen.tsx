import { useEffect, useMemo, useRef, useState } from 'react'
import { Animated, AppState, Easing, View } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { Bot } from 'lucide-react-native'
import { strings as s } from '../locales/i18n'
import { browseScope } from '../services/browse-memory'
import { resolveBotTargetSessionId } from '../services/bot-catalog'
import { getConnectionGeneration, requireBotClient, useAppStore } from '../state/store'
import { useBotTeamStore } from '../state/bot-store'
import { BlurHeaderFrame, EmptyState, ErrorBanner } from '../ui/components'
import { KeyboardInset } from '../ui/keyboard-inset'
import { resolveTopInset } from '../ui/responsive'
import { useTheme } from '../ui/theme-context'
import { useReduceMotion } from '../ui/use-reduce-motion'
import { useThemedStyles } from '../ui/use-themed-styles'
import { BotConversationContent } from './bot/bot-conversation-content'
import { BotModeHeader } from './bot/bot-mode-header'
import { buildBotHeaderMoreActions } from './bot/bot-mode-header-actions'
import { runBotConversationEnterMotion } from './bot/bot-mode-motion'
import { type BotPerform } from './bot/editor'
import { BotFloatingPopover } from './bot/popover-menu'
import { createBotStyles } from './bot/styles'
import { useBotSelectionSync } from './bot/use-bot-selection-sync'
import { ExpandedComposer, type ExpandedComposerProps } from './chat/expanded-composer'
import { BotModalsGate, BotSidebarSection, useBotTeamLoad } from './bot-sidebar-section'

export {
  BotConversationContent,
  BotModeHeader,
  buildBotHeaderMoreActions,
  runBotConversationEnterMotion,
  useBotSelectionSync,
}

function resolveBotClientForEpoch(
  connectionPhase: string,
  _connectionGen: number,
  _hostScope: string,
) {
  if (connectionPhase !== 'connected') {
    return { clientValue: undefined, clientInitError: undefined }
  }
  try {
    return { clientValue: requireBotClient(), clientInitError: undefined }
  } catch (reason) {
    return {
      clientValue: undefined,
      clientInitError: reason instanceof Error ? reason.message : s.bots.unavailable,
    }
  }
}

function resolveBotNavBack(
  splitView: boolean,
  onOpenDrawer: (() => void) | undefined,
  selectedId: string | undefined,
  onClearSelection: () => void,
  onBack: (() => void) | undefined,
): (() => void) | undefined {
  if (splitView) return undefined
  if (onOpenDrawer) return onOpenDrawer
  if (selectedId) return onClearSelection
  return onBack
}

export function BotModeScreen({
  selectedId: propSelectedId,
  onSelect,
  onBack,
  onOpenDrawer,
  onDeviceInfo,
  onMore,
  splitView = false,
  drawerOpen = false,
  screenActive = true,
}: {
  selectedId?: string
  onSelect: (id?: string) => void
  onAgentMode: () => void
  onBack?: () => void
  onOpenDrawer?: () => void
  onDeviceInfo: () => void
  onMore: () => void
  splitView?: boolean
  drawerOpen?: boolean
  screenActive?: boolean
}) {
  const styles = useThemedStyles(createBotStyles)
  const { colors } = useTheme()
  const [expandedComposerProps, setExpandedComposerProps] = useState<ExpandedComposerProps | null>(null)
  const device = useAppStore(store => store.selectedDevice)
  const connectionPhase = useAppStore(store => store.connection.phase)
  const storeError = useAppStore(store => store.error)
  const clearStoreError = useAppStore(store => store.clearError)
  const hostScope = useAppStore(browseScope)
  const connectionGen = getConnectionGeneration()

  useBotTeamLoad(!drawerOpen)

  const state = useBotTeamStore(store => store.state)
  const session = useBotTeamStore(store => store.session)
  const openError = useBotTeamStore(store => store.openError)
  const openAttempt = useBotTeamStore(store => store.openAttempt)
  const loading = useBotTeamStore(store => store.loading)
  const busy = useBotTeamStore(store => store.busy)
  const error = useBotTeamStore(store => store.error)
  const actionError = useBotTeamStore(store => store.actionError)
  const storeSelectedId = useBotTeamStore(store => store.selectedId)
  const setSelectedId = useBotTeamStore(store => store.setSelectedId)
  const setEditor = useBotTeamStore(store => store.setEditor)
  const setDetailsOpen = useBotTeamStore(store => store.setDetailsOpen)
  const syncSelectedSession = useBotTeamStore(store => store.syncSelectedSession)
  const retryOpenSession = useBotTeamStore(store => store.retryOpenSession)
  const performStore = useBotTeamStore(store => store.perform)

  const { selectedId, handleSelect } = useBotSelectionSync({
    propSelectedId,
    storeSelectedId,
    setSelectedId,
    onSelect,
  })

  const [appActive, setAppActive] = useState(AppState.currentState === 'active')
  const active = appActive && screenActive
  const reduceMotion = useReduceMotion()
  const [rosterSearch, setRosterSearch] = useState('')
  const [chatMoreOpen, setChatMoreOpen] = useState(false)
  const enterAnim = useRef(new Animated.Value(1)).current

  useEffect(() => {
    const sub = AppState.addEventListener('change', next => setAppActive(next === 'active'))
    return () => sub.remove()
  }, [])

  useEffect(() => {
    return runBotConversationEnterMotion(
      enterAnim,
      onDone => {
        const anim = Animated.timing(enterAnim, {
          toValue: 1,
          duration: 210,
          easing: Easing.out(Easing.cubic),
          useNativeDriver: true,
        })
        anim.start(onDone)
        return anim
      },
      selectedId,
      reduceMotion,
    )
  }, [selectedId, enterAnim, reduceMotion])

  const { clientValue, clientInitError } = useMemo(
    () => resolveBotClientForEpoch(connectionPhase, connectionGen, hostScope),
    [connectionPhase, connectionGen, hostScope],
  )

  const bot = state?.bots.find(entry => entry.id === selectedId)
  const room = state?.rooms.find(entry => entry.id === selectedId)
  const targetSessionId = resolveBotTargetSessionId(state, selectedId)

  // Only resolve and open when session identity, Host/connection epoch, or explicit retry changes — never on roster array reference changes.
  useEffect(() => {
    if (connectionPhase !== 'connected') return
    void syncSelectedSession({ selectedId })
  }, [hostScope, connectionPhase, connectionGen, selectedId, targetSessionId, openAttempt, syncSelectedSession])

  const perform: BotPerform = (operation, payload) => performStore(operation, payload)
  const visibleError = actionError ?? openError ?? error ?? clientInitError

  const retry = () => {
    if (loading) return
    if (state === undefined) void useBotTeamStore.getState().refresh(true)
    else void retryOpenSession()
  }

  const insets = useSafeAreaInsets()
  const topInset = resolveTopInset(insets.top)
  const navBack = resolveBotNavBack(splitView, onOpenDrawer, selectedId, () => handleSelect(undefined), onBack)

  const headerMoreActions = buildBotHeaderMoreActions({
    bot,
    room,
    state,
    selectedId,
    busy,
    setDetailsOpen,
    setEditor,
    perform,
  })

  const header = (
    <BotModeHeader
      selectedId={selectedId}
      bot={bot}
      room={room}
      state={state}
      deviceName={device?.name}
      topInset={topInset}
      navBack={navBack}
      hasDrawerTrigger={onOpenDrawer !== undefined}
      splitView={splitView}
      styles={styles}
      colors={colors}
      onOpenDetails={() => setDetailsOpen(true)}
      onOpenChatMore={() => setChatMoreOpen(true)}
      onDeviceInfo={onDeviceInfo}
      onMore={onMore}
    />
  )

  const slideX = enterAnim.interpolate({ inputRange: [0, 1], outputRange: [22, 0] })
  const fadeOpacity = enterAnim.interpolate({ inputRange: [0, 1], outputRange: [0.65, 1] })

  const conversationReady = session !== undefined
    && state !== undefined
    && targetSessionId !== undefined
    && session.sessionId === targetSessionId

  const showStoreError = screenActive && !splitView && !drawerOpen && storeError !== undefined

  return (
    <KeyboardInset>
      <View style={styles.flex}>
        <BlurHeaderFrame header={header} inset>
          {showStoreError && (
            <ErrorBanner
              message={storeError}
              onDismiss={clearStoreError}
              style={styles.storeErrorBanner}
            />
          )}
          {selectedId === undefined ? (
            splitView ? (
              <View style={[styles.flex, { alignItems: 'center', justifyContent: 'center' }]}>
                <EmptyState icon={Bot} title={s.bots.title} body={s.bots.message} />
              </View>
            ) : (
              <BotSidebarSection
                searchQuery={rosterSearch}
                onSearchChange={setRosterSearch}
                onSelectBot={handleSelect}
              />
            )
          ) : (
            <BotConversationContent
              selectedId={selectedId}
              bot={bot}
              room={room}
              state={state}
              session={session}
              targetSessionId={targetSessionId}
              client={clientValue}
              connectionPhase={connectionPhase}
              openError={openError}
              visibleError={visibleError}
              loading={loading}
              busy={busy}
              active={active}
              fadeOpacity={fadeOpacity}
              slideX={slideX}
              styles={styles}
              colors={colors}
              perform={perform}
              onRetry={retry}
              onSelectBot={handleSelect}
              onOpenNewBot={setEditor}
              onExpandedComposerChange={setExpandedComposerProps}
            />
          )}
        </BlurHeaderFrame>
        <BotFloatingPopover
          visible={chatMoreOpen}
          actions={headerMoreActions}
          onClose={() => setChatMoreOpen(false)}
          anchor="top-right"
        />
        {conversationReady && expandedComposerProps !== null && (
          <ExpandedComposer
            key={`${selectedId}:${session.sessionId}`}
            {...expandedComposerProps}
          />
        )}
        <BotModalsGate visible={!drawerOpen} />
      </View>
    </KeyboardInset>
  )
}
