import {
  Animated,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native'
import { Alert } from '../../ui/alert'
import { copyText } from '../../ui/copy-text'
import {
  ArrowLeftRight,
  ChevronLeft,
  Copy,
  CopyPlus,
  FolderOpen,
  Globe,
  MoreHorizontal,
  Plus,
  Settings,
  Square,
  Trash2,
} from 'lucide-react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { strings as s } from '../../locales/i18n'
import {
  canDeleteBot,
  object,
  text,
  type BotEntry,
  type BotObject,
  type BotOperation,
  type BotRemoteClient,
  type BotRoom,
  type BotState,
} from '../../services/bot-catalog'
import { useAppStore } from '../../state/store'
import { CONTENT_MAX_WIDTH } from '../../ui/responsive'
import { useTheme, type ThemeColors } from '../../ui/theme-context'
import { useThemedStyles } from '../../ui/use-themed-styles'
import { BotFloatingPopover, type BotPopoverAction } from './popover-menu'
import {
  buildUsageSummary,
  resolveBotModelPresentation,
} from './profile-data'
import {
  BotDetailSections,
  BotProfileHero,
  BotQuickModelPicker,
  RoomDetailSections,
} from './profile-sections'
import { BotProfileSubPageOverlay } from './profile-subpages'
import { BotBrowserPane } from './browser-pane'
import { BotFolderPickerModal } from './folder-picker-modal'
import { formatCompactTokens } from './panel-utils'
import { useBotProfileController } from './use-bot-profile-controller'

export type ProfileStyles = ReturnType<typeof createProfileStyles>

export function BotProfilePage({
  visible,
  covered = false,
  bot: propBot,
  room: propRoom,
  state,
  client,
  busy,
  error,
  runStats,
  onClose,
  onDismiss,
  onEdit,
  perform,
}: {
  visible: boolean
  covered?: boolean
  bot?: BotEntry
  room?: BotRoom
  state: BotState
  client?: BotRemoteClient
  busy: boolean
  error?: string
  runStats?: BotObject | null
  onClose: () => void
  onDismiss?: () => void
  onEdit: () => void
  perform: (operation: BotOperation, payload?: BotObject) => Promise<{ ok: boolean; value?: unknown }>
}) {
  const insets = useSafeAreaInsets()
  const { colors } = useTheme()
  const styles = useThemedStyles(createProfileStyles)
  const appSessions = useAppStore(store => store.sessions)

  const controller = useBotProfileController({
    visible,
    covered,
    bot: propBot,
    room: propRoom,
    state,
    client,
    onClose,
    onDismiss,
  })

  const {
    targetVisible,
    phase,
    bot,
    room,
    waitForNativeDismiss,
    settleNativeDismiss,
    topTab,
    setTopTab,
    mountedSubPage,
    schedulesStartCreating,
    moreOpen,
    setMoreOpen,
    modelPickerOpen,
    setModelPickerOpen,
    folderPickerOpen,
    setFolderPickerOpen,
    schedulesLoading,
    memoryCount,
    usageData,
    usageLoading,
    botSchedules,
    slideAnim,
    subSlideAnim,
    backdropOpacity,
    runAfterClose,
    openSubPage,
    closeSubPage,
    handleBack,
    reloadSchedules,
    loadFullUsage,
  } = controller

  if (phase === 'unmounted') return null
  if (phase === 'dismissing' || (!bot && !room)) {
    if (!waitForNativeDismiss) return null
    return (
      <Modal
        transparent
        visible={false}
        animationType="none"
        onRequestClose={() => {}}
        onDismiss={settleNativeDismiss}
        statusBarTranslucent
      >
        {null}
      </Modal>
    )
  }

  const mainCount = state.bots.filter(b => b.main).length
  const allParts = bot
    ? [bot.sessionId, ...(bot.parts ?? []).filter(id => id !== bot.sessionId).slice().reverse()]
    : []

  const confirmDelete = () => {
    const targetId = bot?.id ?? room?.id
    const deleteOp = bot ? 'delete-bot' : 'delete-room'
    if (!targetId) return
    Alert.alert(s.bots.delete, s.bots.deleteHint, [
      { text: s.bots.cancel, style: 'cancel' },
      {
        text: s.bots.delete,
        style: 'destructive',
        onPress: () => {
          runAfterClose(() => {
            void perform(deleteOp, { id: targetId })
          })
        },
      },
    ])
  }

  const popoverActions: BotPopoverAction[] = []
  if (bot) {
    popoverActions.push({
      key: 'browser',
      icon: Globe,
      label: s.bots.browser,
      onPress: () => setTopTab('browser'),
    })
    if (state.parallelSessionsSupported !== false) {
      popoverActions.push({
        key: 'sessions',
        icon: FolderOpen,
        label: `${s.bots.sessions} (${allParts.length})`,
        onPress: () => openSubPage('sessions'),
      })
      popoverActions.push({
        key: 'new-part',
        icon: Plus,
        label: s.bots.newSession,
        disabled: busy || Boolean(state.readOnly),
        onPress: () => {
          const botId = bot.id
          runAfterClose(() => {
            void perform('bot-new-part', { botId })
          })
        },
      })
    }
    if (!bot.main || mainCount > 1) {
      popoverActions.push({
        key: 'main',
        icon: ArrowLeftRight,
        label: bot.main ? s.bots.removeMain : s.bots.replaceMain,
        disabled: busy || Boolean(state.readOnly),
        onPress: () => void perform('set-main', { id: bot.id, main: !bot.main }),
      })
    }
    if (!bot.private) {
      popoverActions.push({
        key: 'duplicate',
        icon: CopyPlus,
        label: s.bots.duplicate,
        disabled: busy || Boolean(state.readOnly),
        onPress: () => {
          const botId = bot.id
          runAfterClose(() => {
            void perform('duplicate-bot', { id: botId })
          })
        },
      })
    }
    popoverActions.push({
      key: 'copy-id',
      icon: Copy,
      label: s.bots.copyId,
      onPress: () => void copyText(bot.id),
    })
    if (canDeleteBot(state, bot)) {
      popoverActions.push({
        key: 'delete',
        icon: Trash2,
        label: s.bots.delete,
        danger: true,
        disabled: busy || Boolean(state.readOnly),
        onPress: confirmDelete,
      })
    }
  } else if (room) {
    popoverActions.push({
      key: 'stop-room',
      icon: Square,
      label: s.bots.stop,
      disabled: busy || Boolean(state.readOnly),
      onPress: () => void perform('stop-room-work', { roomId: room.id }),
    })
    popoverActions.push({
      key: 'copy-id',
      icon: Copy,
      label: s.bots.copyId,
      onPress: () => void copyText(room.id),
    })
    popoverActions.push({
      key: 'delete',
      icon: Trash2,
      label: s.bots.delete,
      danger: true,
      disabled: busy || Boolean(state.readOnly),
      onPress: confirmDelete,
    })
  }

  const modelPresentation = resolveBotModelPresentation(bot, state, s.bots.defaultModel)
  const defaultPerm = text(state.permissions?.defaultPreset) || 'workspace-write'
  const currentPerm = bot?.permission || defaultPerm

  const usageSummary = buildUsageSummary(runStats, usageData, {
    id: bot?.id ?? room?.id,
    name: bot?.name ?? room?.name,
  })
  const usageInlineText =
    usageSummary.total <= 0
      ? '0 tok'
      : s.bots.usageSummary(formatCompactTokens(usageSummary.total), usageSummary.cacheHitPercent)

  const canvasBg = colors.background
  const cardBg = colors.cardOpaque
  const memoryCountLabel =
    memoryCount === null ? '…' : memoryCount === 0 ? s.bots.memoryEmpty : s.bots.memoryCount(memoryCount)

  return (
    <Modal
      transparent
      visible
      animationType="none"
      onRequestClose={() => {
        if (targetVisible) handleBack()
      }}
      onDismiss={settleNativeDismiss}
      statusBarTranslucent
    >
      <View style={styles.modalRoot} pointerEvents={targetVisible ? 'auto' : 'none'}>
        <Animated.View
          pointerEvents="none"
          style={[StyleSheet.absoluteFill, styles.modalBackdrop, { opacity: backdropOpacity }]}
        />
        <Animated.View
          style={[
            styles.page,
            { backgroundColor: canvasBg, transform: [{ translateX: slideAnim }] },
          ]}
        >
          <View style={styles.pageColumn}>
          {/* Top Action Bar (`<` on left, `⚙` Settings + `•••` More on right, matching Figure 1) */}
          <View style={[styles.topBar, { paddingTop: insets.top + 8 }]}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={s.common.back}
              onPress={onClose}
              hitSlop={8}
              style={({ pressed }) => [styles.circleBtn, { backgroundColor: cardBg }, pressed && styles.btnPressed]}
            >
              <ChevronLeft size={22} color={colors.ink} strokeWidth={2.1} />
            </Pressable>

            <View style={styles.topRightGroup}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={s.bots.botSettings}
                disabled={busy || Boolean(state.readOnly)}
                onPress={onEdit}
                hitSlop={8}
                style={({ pressed }) => [
                  styles.circleBtn,
                  { backgroundColor: cardBg },
                  pressed && styles.btnPressed,
                  (busy || Boolean(state.readOnly)) && { opacity: colors.outlineWidth > 0 ? 0.85 : 0.45 },
                ]}
              >
                <Settings size={19} color={colors.ink} strokeWidth={1.9} />
              </Pressable>

              <Pressable
                accessibilityRole="button"
                accessibilityLabel={s.sessions.moreActions}
                onPress={() => setMoreOpen(true)}
                hitSlop={8}
                style={({ pressed }) => [styles.circleBtn, { backgroundColor: cardBg }, pressed && styles.btnPressed]}
              >
                <MoreHorizontal size={20} color={colors.ink} strokeWidth={2} />
              </Pressable>
            </View>
          </View>

          <BotProfileHero
            bot={bot}
            room={room}
            state={state}
            topTab={topTab}
            onSelectTab={setTopTab}
            colors={colors}
            canvasBg={canvasBg}
            cardBg={cardBg}
            styles={styles}
          />

          {Boolean(error) && (
            <Text accessibilityRole="alert" style={styles.errorBanner}>
              {error}
            </Text>
          )}

          {bot && topTab === 'browser' ? (
            <View style={{ flex: 1, marginTop: 4 }}>
              <BotBrowserPane
                bot={bot}
                client={client}
                hold={object(state.browserHolds?.[bot.id] ?? state.browserHolds?.[bot.sessionId])}
                perform={perform}
              />
            </View>
          ) : (
            <ScrollView
              style={styles.scroll}
              contentContainerStyle={[styles.scrollContent, { paddingBottom: insets.bottom + 36 }]}
              showsVerticalScrollIndicator={false}
            >
              <View style={styles.scrollColumn}>
              {bot ? (
                <BotDetailSections
                  bot={bot}
                  state={state}
                  busy={busy}
                  modelPresentation={modelPresentation}
                  currentPerm={currentPerm}
                  memoryCountLabel={memoryCountLabel}
                  usageInlineText={usageInlineText}
                  schedulesLoading={schedulesLoading}
                  botSchedules={botSchedules}
                  allPartsCount={allParts.length}
                  colors={colors}
                  cardBg={cardBg}
                  styles={styles}
                  onOpenModelPicker={() => setModelPickerOpen(true)}
                  onOpenFolderPicker={() => setFolderPickerOpen(true)}
                  onEditInstructions={() => runAfterClose(onEdit)}
                  onOpenSubPage={openSubPage}
                  onOpenUsage={() => {
                    loadFullUsage()
                    openSubPage('usage')
                  }}
                  onConfirmDelete={confirmDelete}
                  perform={perform}
                />
              ) : room ? (
                <RoomDetailSections
                  room={room}
                  state={state}
                  busy={busy}
                  memoryCountLabel={memoryCountLabel}
                  botSchedules={botSchedules}
                  colors={colors}
                  cardBg={cardBg}
                  styles={styles}
                  onOpenSubPage={openSubPage}
                  onConfirmDelete={confirmDelete}
                  perform={perform}
                />
              ) : null}
              </View>
            </ScrollView>
          )}
          </View>

          {mountedSubPage !== null && (
            <BotProfileSubPageOverlay
              mountedSubPage={mountedSubPage}
              subSlideAnim={subSlideAnim}
              insetsTop={insets.top}
              insetsBottom={insets.bottom}
              bot={bot}
              room={room}
              state={state}
              client={client}
              busy={busy}
              allParts={allParts}
              appSessions={appSessions}
              schedulesStartCreating={schedulesStartCreating}
              usageLoading={usageLoading}
              runStats={runStats}
              usageData={usageData}
              usageInlineText={usageInlineText}
              colors={colors}
              canvasBg={canvasBg}
              cardBg={cardBg}
              styles={styles}
              onCloseSubPage={closeSubPage}
              onReloadSchedules={reloadSchedules}
              runAfterClose={runAfterClose}
              perform={perform}
            />
          )}
        </Animated.View>

        {targetVisible && bot && modelPickerOpen && (
          <BotQuickModelPicker
            bot={bot}
            models={state.models}
            colors={colors}
            styles={styles}
            onClose={() => setModelPickerOpen(false)}
            onSelectModel={model => {
              void perform('update-bot', { id: bot.id, model })
            }}
          />
        )}

        {bot && (
          <BotFolderPickerModal
            visible={folderPickerOpen}
            value={bot.workDir}
            client={client}
            onClose={() => setFolderPickerOpen(false)}
            onPick={workDir => {
              void perform('update-bot', { id: bot.id, workDir })
            }}
          />
        )}

        <BotFloatingPopover
          visible={moreOpen}
          actions={popoverActions}
          onClose={() => setMoreOpen(false)}
          anchor="top-right"
        />
      </View>
    </Modal>
  )
}

const createProfileStyles = (colors: ThemeColors) =>
  StyleSheet.create({
    modalRoot: {
      flex: 1,
    },
    modalBackdrop: {
      backgroundColor: colors.menuDismiss,
    },
    page: {
      flex: 1,
    },
    pageColumn: {
      flex: 1,
      width: '100%',
      maxWidth: CONTENT_MAX_WIDTH,
      alignSelf: 'center',
    },
    subPage: {
      zIndex: 10,
    },
    topBar: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      paddingHorizontal: 16,
      paddingBottom: 6,
    },
    topRightGroup: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 10,
    },
    circleBtn: {
      width: 40,
      height: 40,
      borderRadius: 20,
      alignItems: 'center',
      justifyContent: 'center',
      shadowColor: colors.shadow,
      shadowOpacity: 0.06,
      shadowRadius: 8,
      shadowOffset: { width: 0, height: 2 },
      elevation: 2,
    },
    circlePlaceholder: {
      width: 40,
      height: 40,
    },
    btnPressed: {
      opacity: colors.outlineWidth > 0 ? 0.92 : 0.72,
    },
    subPageTitle: {
      flex: 1,
      textAlign: 'center',
      fontSize: 17,
      fontWeight: '600',
      color: colors.ink,
      paddingHorizontal: 12,
    },
    scroll: {
      flex: 1,
    },
    scrollContent: {
      alignItems: 'center',
      paddingHorizontal: 16,
      paddingTop: 6,
    },
    scrollColumn: { width: '100%', maxWidth: CONTENT_MAX_WIDTH },
    heroCompactSection: {
      alignItems: 'center',
      paddingTop: 4,
      paddingBottom: 12,
      paddingHorizontal: 16,
    },
    roomHeroAvatar: {
      width: 76,
      height: 76,
      borderRadius: 24,
      alignItems: 'center',
      justifyContent: 'center',
      position: 'relative',
    },
    heroNameRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      gap: 6,
      marginTop: 10,
      paddingHorizontal: 20,
    },
    heroName: {
      fontSize: 20,
      fontWeight: '700',
      color: colors.ink,
      textAlign: 'center',
    },
    heroSubtitle: {
      fontSize: 13,
      lineHeight: 18,
      color: colors.muted,
      textAlign: 'center',
      marginTop: 2,
      paddingHorizontal: 28,
    },
    segmentedWrap: {
      flexDirection: 'row',
      alignSelf: 'stretch',
      marginTop: 14,
      padding: 3,
      borderRadius: 999,
      backgroundColor: colors.surfaceMuted ?? colors.surfaceStrong,
    },
    segmentedTab: {
      flex: 1,
      height: 34,
      borderRadius: 999,
      alignItems: 'center',
      justifyContent: 'center',
      borderWidth: colors.outlineWidth > 0 ? colors.outlineWidth : StyleSheet.hairlineWidth,
      borderColor: 'transparent',
    },
    segmentedTabActive: {
      backgroundColor: colors.primarySoft,
      borderColor: colors.primary,
    },
    segmentedTabText: {
      fontSize: 13.5,
      fontWeight: '500',
      color: colors.muted,
    },
    segmentedTabTextActive: {
      color: colors.primaryStrong ?? colors.primary,
      fontWeight: '600',
    },
    fieldSection: {
      gap: 7,
    },
    fieldSectionTitle: {
      fontSize: 12.5,
      fontWeight: '600',
      color: colors.muted,
      paddingHorizontal: 2,
    },
    selectorBox: {
      flexDirection: 'row',
      alignItems: 'center',
      minHeight: 48,
      paddingHorizontal: 14,
      paddingVertical: 10,
      borderRadius: 14,
      gap: 10,
      borderWidth: colors.outlineWidth > 0 ? colors.outlineWidth : StyleSheet.hairlineWidth,
      borderColor: colors.outlineWidth > 0 ? colors.outline : colors.separator,
    },
    selectorPrimaryText: {
      fontSize: 15,
      fontWeight: '600',
      color: colors.ink,
    },
    selectorSubText: {
      fontSize: 12.5,
      color: colors.muted,
    },
    permSegmented: {
      flexDirection: 'row',
      padding: 3,
      borderRadius: 12,
      backgroundColor: colors.surfaceMuted ?? colors.surfaceStrong,
    },
    permOption: {
      flex: 1,
      minHeight: 36,
      paddingHorizontal: 6,
      borderRadius: 9,
      alignItems: 'center',
      justifyContent: 'center',
      borderWidth: colors.outlineWidth > 0 ? colors.outlineWidth : StyleSheet.hairlineWidth,
      borderColor: 'transparent',
    },
    permOptionActive: {
      backgroundColor: colors.primarySoft,
      borderColor: colors.primary,
    },
    permOptionText: {
      fontSize: 12.5,
      fontWeight: '500',
      color: colors.muted,
    },
    permOptionTextActive: {
      color: colors.primaryStrong ?? colors.primary,
      fontWeight: '600',
    },
    centeredHintBtn: {
      alignItems: 'center',
      paddingVertical: 4,
    },
    centeredHintText: {
      fontSize: 13,
      color: colors.muted,
    },
    manageLinkText: {
      fontSize: 13,
      fontWeight: '500',
      color: colors.muted,
    },
    errorBanner: {
      fontSize: 13.5,
      color: colors.danger,
      textAlign: 'center',
      marginBottom: 8,
      paddingHorizontal: 12,
    },
    groupCard: {
      borderRadius: 16,
      overflow: 'hidden',
      borderWidth: colors.outlineWidth > 0 ? colors.outlineWidth : StyleSheet.hairlineWidth,
      borderColor: colors.outlineWidth > 0 ? colors.outline : colors.separator,
    },
    cardRow: {
      flexDirection: 'row',
      alignItems: 'center',
      minHeight: 50,
      paddingHorizontal: 14,
      paddingVertical: 11,
      gap: 10,
    },
    cardRowDivider: {
      borderTopWidth: colors.outlineWidth > 0 ? colors.outlineWidth : StyleSheet.hairlineWidth,
      borderTopColor: colors.outlineWidth > 0 ? colors.outline : colors.separator,
    },
    cardRowPressed: {
      backgroundColor: colors.grouped,
    },
    rowLabel: {
      flex: 1,
      fontSize: 15,
      fontWeight: '400',
      color: colors.ink,
    },
    rowValue: {
      fontSize: 14,
      color: colors.muted,
      marginRight: 2,
    },
    toggleRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      minHeight: 50,
      paddingHorizontal: 14,
      paddingVertical: 9,
      gap: 12,
    },
    subCardTitle: {
      fontSize: 16,
      fontWeight: '600',
      color: colors.ink,
    },
    goalBtnRow: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      gap: 8,
    },
    memberRow: {
      flexDirection: 'row',
      alignItems: 'center',
      minHeight: 56,
      paddingHorizontal: 14,
      paddingVertical: 10,
      gap: 12,
    },
    memberBody: {
      flex: 1,
      minWidth: 0,
      gap: 2,
    },
    memberRole: {
      fontSize: 12.5,
      lineHeight: 17,
      color: colors.muted,
    },
    partRow: {
      flexDirection: 'row',
      alignItems: 'center',
      minHeight: 52,
      paddingHorizontal: 14,
      paddingVertical: 10,
      gap: 10,
    },
    centeredEmptyWrap: {
      flex: 1,
      alignItems: 'center',
      justifyContent: 'center',
      paddingHorizontal: 36,
      paddingBottom: 64,
      gap: 12,
    },
  })
