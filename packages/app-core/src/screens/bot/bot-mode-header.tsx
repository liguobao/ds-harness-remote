import { Pressable, Text, View } from 'react-native'
import { ChevronLeft, Menu, MoreHorizontal, MoreVertical, Users } from 'lucide-react-native'
import { strings as s } from '../../locales/i18n'
import { objects, text, type BotEntry, type BotRoom, type BotState } from '../../services/bot-catalog'
import { IconButton, TopBar } from '../../ui/components'
import type { ThemeColors } from '../../ui/theme-context'
import { BotAgentBadge, engineOfModel } from './agent-badge'
import { BotAvatar, RoomAvatar } from './avatar'
import type { createBotStyles } from './styles'

export interface BotModeHeaderProps {
  selectedId?: string
  bot?: BotEntry
  room?: BotRoom
  state?: BotState
  deviceName?: string
  topInset: number
  navBack?: () => void
  hasDrawerTrigger: boolean
  splitView: boolean
  styles: ReturnType<typeof createBotStyles>
  colors: ThemeColors
  onOpenDetails: () => void
  onOpenChatMore: () => void
  onDeviceInfo: () => void
  onMore: () => void
}

function BotModeHeaderAvatar({
  bot,
  room,
  state,
  roomLeadBot,
  mutedColor,
}: {
  bot?: BotEntry
  room?: BotRoom
  state?: BotState
  roomLeadBot?: BotEntry
  mutedColor: string
}) {
  if (bot) return <BotAvatar bot={bot} size={26} />
  if (room && room.members.length > 0) return <RoomAvatar members={room.members} bots={state?.bots ?? []} size={26} />
  if (roomLeadBot) return <BotAvatar bot={roomLeadBot} size={26} />
  return <Users size={18} color={mutedColor} />
}

export function BotModeHeader({
  selectedId,
  bot,
  room,
  state,
  deviceName,
  topInset,
  navBack,
  hasDrawerTrigger,
  splitView,
  styles,
  colors,
  onOpenDetails,
  onOpenChatMore,
  onDeviceInfo,
  onMore,
}: BotModeHeaderProps) {
  if (!selectedId || (!bot && !room)) {
    return (
      <TopBar
        title={deviceName ?? s.bots.title}
        titleLines={1}
        centered={80}
        titleAccessory={null}
        backIcon={hasDrawerTrigger ? Menu : undefined}
        backLabel={hasDrawerTrigger ? s.chat.openHostSessions : undefined}
        onBack={navBack}
        onTitlePress={onDeviceInfo}
        action={splitView ? undefined : (
          <IconButton
            dense
            label={s.settings.more}
            icon={MoreVertical}
            onPress={onMore}
          />
        )}
      />
    )
  }

  const goalSteps = objects(room?.goal?.stages ?? room?.goal?.steps)
  const goalDoneCount = goalSteps.filter(step => text(step.status) === 'done').length
  const goalTitle = text(room?.goal?.title)
  const roomLeadBot = room && state ? state.bots.find(entry => entry.id === room.members[0]) : undefined
  const chipPressedOpacity = colors.outlineWidth > 0 ? 0.92 : 0.72
  const pillPressedOpacity = colors.outlineWidth > 0 ? 0.92 : 0.82

  return (
    <View style={[styles.headerBar, { paddingTop: topInset + 8, minHeight: 54 + topInset }]}>
      <View style={styles.headerSide}>
        {navBack !== undefined && (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={hasDrawerTrigger ? s.chat.openHostSessions : s.common.back}
            onPress={navBack}
            hitSlop={8}
            style={({ pressed }) => [styles.headerSideChip, pressed && { opacity: chipPressedOpacity }]}
          >
            <ChevronLeft size={22} color={colors.ink} strokeWidth={2.1} />
          </Pressable>
        )}
      </View>

      <Pressable
        accessibilityRole="button"
        accessibilityLabel={bot?.name ?? room?.name ?? s.bots.title}
        onPress={onOpenDetails}
        style={({ pressed }) => [styles.headerPill, pressed && { opacity: pillPressedOpacity, transform: [{ scale: 0.98 }] }]}
      >
        <BotModeHeaderAvatar
          bot={bot}
          room={room}
          state={state}
          roomLeadBot={roomLeadBot}
          mutedColor={colors.muted}
        />
        <Text numberOfLines={1} style={styles.headerPillName}>
          {goalTitle || (bot?.name ?? room?.name ?? s.bots.title)}
        </Text>
        {bot && <BotAgentBadge engine={bot.engine ?? engineOfModel(bot.model || bot.appliedModel)} size={14} />}
        {room?.goal !== undefined && goalSteps.length > 0 && (
          <Text style={styles.headerPillGoalCount}>
            {goalDoneCount}/{goalSteps.length}
          </Text>
        )}
      </Pressable>

      <View style={styles.headerSide}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={s.sessions.moreActions}
          onPress={onOpenChatMore}
          hitSlop={8}
          style={({ pressed }) => [styles.headerSideChip, pressed && { opacity: chipPressedOpacity }]}
        >
          <MoreHorizontal size={20} color={colors.ink} strokeWidth={2} />
        </Pressable>
      </View>
    </View>
  )
}
