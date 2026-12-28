import {
  ActivityIndicator,
  Animated,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native'
import {
  Check,
  ChevronLeft,
  ChevronRight,
  Plus,
} from 'lucide-react-native'
import { strings as s } from '../../locales/i18n'
import type {
  BotEntry,
  BotObject,
  BotOperation,
  BotRemoteClient,
  BotRoom,
  BotState,
} from '../../services/bot-catalog'
import type { RemoteSession } from '../../types'
import type { ThemeColors } from '../../ui/theme-context'
import { buildUsageDetailRows } from './profile-data'
import type { ProfileStyles } from './profile-page'
import { BotMemoryPanel } from './memory-panel'
import { BotSchedulesPanel } from './schedules-panel'
import type { ProfileSubPage } from './use-bot-profile-controller'

export function BotProfileSubPageOverlay({
  mountedSubPage,
  subSlideAnim,
  insetsTop,
  insetsBottom,
  bot,
  room,
  state,
  client,
  busy,
  allParts,
  appSessions,
  schedulesStartCreating,
  usageLoading,
  runStats,
  usageData,
  usageInlineText,
  colors,
  canvasBg,
  cardBg,
  styles,
  onCloseSubPage,
  onReloadSchedules,
  runAfterClose,
  perform,
}: {
  mountedSubPage: Exclude<ProfileSubPage, null>
  subSlideAnim: Animated.Value
  insetsTop: number
  insetsBottom: number
  bot?: BotEntry
  room?: BotRoom
  state: BotState
  client?: BotRemoteClient
  busy: boolean
  allParts: string[]
  appSessions: RemoteSession[]
  schedulesStartCreating: boolean
  usageLoading: boolean
  runStats?: BotObject | null
  usageData: BotObject | null
  usageInlineText: string
  colors: ThemeColors
  canvasBg: string
  cardBg: string
  styles: ProfileStyles
  onCloseSubPage: () => void
  onReloadSchedules: () => void
  runAfterClose: (action: () => void) => void
  perform: (operation: BotOperation, payload?: BotObject) => Promise<{ ok: boolean; value?: unknown }>
}) {
  const usageRows =
    mountedSubPage === 'usage'
      ? buildUsageDetailRows(
          usageData,
          { id: bot?.id ?? room?.id, name: bot?.name ?? room?.name },
          s.bots.title,
        )
      : []

  return (
    <Animated.View
      style={[
        StyleSheet.absoluteFill,
        styles.subPage,
        { backgroundColor: canvasBg, transform: [{ translateX: subSlideAnim }] },
      ]}
    >
      <View style={styles.pageColumn}>
      <View style={[styles.topBar, { paddingTop: insetsTop + 8 }]}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={s.common.back}
          onPress={onCloseSubPage}
          hitSlop={8}
          style={({ pressed }) => [styles.circleBtn, { backgroundColor: cardBg }, pressed && styles.btnPressed]}
        >
          <ChevronLeft size={22} color={colors.ink} strokeWidth={2.1} />
        </Pressable>

        <Text style={styles.subPageTitle} numberOfLines={1}>
          {mountedSubPage === 'sessions'
            ? s.bots.sessions
            : mountedSubPage === 'memory'
              ? s.bots.memory
              : mountedSubPage === 'usage'
                ? s.bots.usage
                : s.bots.scheduledTasks}
        </Text>

        {mountedSubPage === 'sessions' && bot && state.parallelSessionsSupported !== false ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={s.bots.newSession}
            disabled={busy || Boolean(state.readOnly)}
            onPress={() => {
              const botId = bot.id
              runAfterClose(() => {
                void perform('bot-new-part', { botId })
              })
            }}
            hitSlop={8}
            style={({ pressed }) => [
              styles.circleBtn,
              { backgroundColor: cardBg },
              pressed && styles.btnPressed,
              (busy || Boolean(state.readOnly)) && { opacity: colors.outlineWidth > 0 ? 0.85 : 0.4 },
            ]}
          >
            <Plus size={20} color={colors.ink} strokeWidth={2.1} />
          </Pressable>
        ) : (
          <View style={styles.circlePlaceholder} />
        )}
      </View>

      {mountedSubPage === 'sessions' && bot && (
        <ScrollView
          style={styles.scroll}
          contentContainerStyle={[styles.scrollContent, { paddingTop: 12, paddingBottom: insetsBottom + 28 }]}
        >
          <View style={styles.scrollColumn}>
          <View style={[styles.groupCard, { backgroundColor: cardBg }]}>
            {allParts.map((partId, index) => {
              const current = index === 0
              const matched = appSessions.find(item => item.sessionId === partId)
              const label =
                matched?.title && matched.title.trim() !== ''
                  ? matched.title
                  : s.bots.sessionNumber(allParts.length - index)
              return (
                <Pressable
                  key={partId}
                  accessibilityRole="button"
                  accessibilityLabel={label}
                  disabled={current || busy || Boolean(state.readOnly)}
                  onPress={() => {
                    const botId = bot.id
                    runAfterClose(() => {
                      void perform('bot-open-part', { botId, sessionId: partId })
                    })
                  }}
                  style={({ pressed }) => [
                    styles.partRow,
                    index > 0 && styles.cardRowDivider,
                    pressed && !current && styles.cardRowPressed,
                  ]}
                >
                  <View style={styles.memberBody}>
                    <Text style={styles.rowLabel} numberOfLines={1}>
                      {label}
                    </Text>
                    <Text style={styles.memberRole} numberOfLines={1}>
                      {current ? s.bots.currentSession : s.bots.openEarlierSession}
                    </Text>
                  </View>
                  {current ? (
                    <Check size={18} color={colors.primary} strokeWidth={2.2} />
                  ) : (
                    <ChevronRight size={18} color={colors.subtle} />
                  )}
                </Pressable>
              )
            })}
          </View>
          </View>
        </ScrollView>
      )}

      {mountedSubPage === 'memory' && (
        <BotMemoryPanel
          ownerId={bot?.id ?? room?.id ?? ''}
          ownerName={bot?.name ?? room?.name ?? ''}
          isGroup={Boolean(room)}
          client={client}
        />
      )}

      {mountedSubPage === 'schedules' && (
        <ScrollView
          style={styles.scroll}
          contentContainerStyle={[styles.scrollContent, { paddingTop: 12, paddingBottom: insetsBottom + 28 }]}
        >
          <View style={styles.scrollColumn}>
            <BotSchedulesPanel
              state={state}
              client={client}
              fixedBotId={bot?.id}
              fixedRoomId={room?.id}
              initialCreating={schedulesStartCreating}
              onChanged={onReloadSchedules}
            />
          </View>
        </ScrollView>
      )}

      {mountedSubPage === 'usage' && (
        usageLoading && !runStats ? (
          <View style={styles.centeredEmptyWrap}>
            <ActivityIndicator color={colors.muted} />
          </View>
        ) : (
          <ScrollView
            style={styles.scroll}
            contentContainerStyle={[styles.scrollContent, { paddingTop: 12, paddingBottom: insetsBottom + 28 }]}
          >
            <View style={styles.scrollColumn}>
            <View style={[styles.groupCard, { backgroundColor: cardBg, padding: 16, marginBottom: 14, gap: 6 }]}>
              <Text style={styles.subCardTitle}>{bot?.name ?? room?.name ?? s.bots.usage}</Text>
              <Text style={styles.memberRole}>{usageInlineText}</Text>
            </View>
            {usageRows.length > 0 && (
              <View style={[styles.groupCard, { backgroundColor: cardBg }]}>
                {usageRows.map((row, i) => (
                  <View key={i} style={[styles.partRow, i > 0 && styles.cardRowDivider]}>
                    <View style={styles.memberBody}>
                      <Text style={styles.rowLabel}>
                        {row.primaryTitle}
                        {row.secondaryTitle ? ` · ${row.secondaryTitle}` : ''}
                      </Text>
                      <Text style={styles.memberRole}>
                        {s.bots.calls}: {row.calls.toLocaleString()} · {s.bots.inputTokens}:{' '}
                        {row.inputTokens.toLocaleString()} · {s.bots.outputTokens}:{' '}
                        {row.outputTokens.toLocaleString()}
                      </Text>
                    </View>
                  </View>
                ))}
              </View>
            )}
            </View>
          </ScrollView>
        )
      )}
      </View>
    </Animated.View>
  )
}
