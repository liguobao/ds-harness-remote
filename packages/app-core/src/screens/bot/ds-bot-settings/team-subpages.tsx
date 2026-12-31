import { Pressable, Text, View } from 'react-native'
import { Bot, ChevronRight, Plus, Trash2 } from 'lucide-react-native'
import { strings as s } from '../../../locales/i18n'
import {
  canDeleteBot,
  type BotEntry,
  type BotObject,
  type BotRoom,
  type BotState,
} from '../../../services/bot-catalog'
import { Alert } from '../../../ui/alert'
import { GroupCard, GroupRow, SectionTitle } from '../../../ui/components'
import { useTheme } from '../../../ui/theme-context'
import { useThemedStyles } from '../../../ui/use-themed-styles'
import { BotAvatarWithBadge, RoomAvatar } from '../avatar'
import { createDsBotSettingsSharedStyles } from '../ds-bot-settings-styles'
import type { BotPerformFn } from '../panel-utils'
import { createStyles } from './styles'
import type { DsBotEditorTarget } from './use-ds-bot-settings-controller'

export interface DsBotBotsSubpageProps {
  effectiveState: BotState
  isLiveState: boolean
  busy: boolean
  mainBotName: string
  motion: string
  onOpenMainBotPicker: () => void
  onSetPref: (patch: BotObject) => Promise<void>
  onOpenEditor: (target: DsBotEditorTarget) => void
  perform: BotPerformFn
}

const MOTION_OPTIONS = [
  ['lively', () => s.bots.animLively],
  ['normal', () => s.bots.animNormal],
  ['quiet', () => s.bots.animQuiet],
] as const

function BotListRow({
  bot,
  idx,
  effectiveState,
  isLiveState,
  busy,
  onOpenEditor,
  perform,
}: {
  bot: BotEntry
  idx: number
  effectiveState: BotState
  isLiveState: boolean
  busy: boolean
  onOpenEditor: (target: DsBotEditorTarget) => void
  perform: BotPerformFn
}) {
  const { colors } = useTheme()
  const styles = useThemedStyles(createStyles)
  const sharedStyles = useThemedStyles(createDsBotSettingsSharedStyles)

  return (
    <View style={[styles.botListRow, idx > 0 && sharedStyles.topHairline]}>
      <Pressable
        disabled={!isLiveState}
        onPress={() => onOpenEditor({ kind: 'bot', bot })}
        style={({ pressed }) => [
          styles.botListMain,
          pressed && { opacity: colors.outlineWidth > 0 ? 0.92 : 0.75 },
        ]}
      >
        <BotAvatarWithBadge
          bot={bot}
          size={42}
          showMainStar
          badgeBorderColor={colors.cardOpaque}
        />
        <View style={{ flex: 1, minWidth: 0 }}>
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
            <Text style={sharedStyles.rowTitle} numberOfLines={1}>{bot.name}</Text>
            {Boolean(bot.role) && (
              <Text style={sharedStyles.rowSub} numberOfLines={1}>{bot.role}</Text>
            )}
            {(bot.main || bot.id === effectiveState.mainBotId) && (
              <View style={[styles.statusBadge, styles.statusBadgeReady]}>
                <Text style={[styles.statusBadgeText, { color: colors.muted }]}>{s.dsBotSettings.mainBot}</Text>
              </View>
            )}
            {bot.private && (
              <View style={styles.statusBadge}>
                <Text style={styles.statusBadgeText}>{s.bots.privateBot}</Text>
              </View>
            )}
          </View>
          <Text style={sharedStyles.rowSub} numberOfLines={1}>
            {bot.instructions || (bot.model || effectiveState.defaultModel) || s.dsBotSettings.botCardHint}
          </Text>
        </View>
        <ChevronRight size={18} color={colors.subtle} />
      </Pressable>
      {isLiveState && canDeleteBot(effectiveState, bot) && (
        <View style={styles.rowActionWrap}>
          <View style={styles.rowActionDivider} />
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`${s.bots.delete} ${bot.name}`}
            disabled={busy}
            hitSlop={6}
            onPress={() => {
              Alert.alert(s.bots.delete, s.bots.deleteHint, [
                { text: s.bots.cancel, style: 'cancel' },
                {
                  text: s.bots.delete,
                  style: 'destructive',
                  onPress: () => void perform('delete-bot', { id: bot.id }),
                },
              ])
            }}
            style={({ pressed }) => [
              styles.rowDeleteBtn,
              pressed && styles.rowDeleteBtnPressed,
              busy && { opacity: colors.outlineWidth > 0 ? 0.85 : 0.4 },
            ]}
          >
            <Trash2 size={16} color={colors.muted} strokeWidth={1.8} />
          </Pressable>
        </View>
      )}
    </View>
  )
}

export function DsBotBotsSubpage({
  effectiveState,
  isLiveState,
  busy,
  mainBotName,
  motion,
  onOpenMainBotPicker,
  onSetPref,
  onOpenEditor,
  perform,
}: DsBotBotsSubpageProps) {
  const { colors } = useTheme()
  const sharedStyles = useThemedStyles(createDsBotSettingsSharedStyles)

  return (
    <>
      <GroupCard>
        <GroupRow
          first
          icon={Bot}
          label={s.dsBotSettings.mainBot}
          detail={s.dsBotSettings.mainBotDetail}
          value={mainBotName}
          chevron
          disabled={!isLiveState}
          onPress={onOpenMainBotPicker}
        />
      </GroupCard>

      <GroupCard style={{ padding: 15, gap: 10 }}>
        <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
          <View style={{ flex: 1 }}>
            <Text style={sharedStyles.rowTitle}>{s.bots.botAnimation}</Text>
            <Text style={sharedStyles.rowSub}>{s.dsBotSettings.motionDetail}</Text>
          </View>
          <View style={sharedStyles.inlinePills}>
            {MOTION_OPTIONS.map(([id, getLabel]) => {
              const on = motion === id
              return (
                <Pressable
                  key={id}
                  disabled={!isLiveState}
                  onPress={() => void onSetPref({ motion: id })}
                  style={[sharedStyles.smallPill, on && sharedStyles.smallPillActive]}
                >
                  <Text style={[sharedStyles.smallPillText, on && sharedStyles.smallPillTextActive]}>{getLabel()}</Text>
                </Pressable>
              )
            })}
          </View>
        </View>
      </GroupCard>

      <SectionTitle
        action={
          <Pressable
            accessibilityRole="button"
            disabled={!isLiveState}
            onPress={() => onOpenEditor({ kind: 'bot' })}
            style={({ pressed }) => [
              sharedStyles.inlineCreateBtn,
              !isLiveState && { opacity: colors.outlineWidth > 0 ? 0.85 : 0.45 },
              pressed && { opacity: colors.outlineWidth > 0 ? 0.92 : 0.75 },
            ]}
          >
            <Plus size={15} color={colors.ink} />
            <Text style={sharedStyles.inlineCreateBtnText}>{s.bots.newBot}</Text>
          </Pressable>
        }
      >
        {`Bot · ${effectiveState.bots.length}`}
      </SectionTitle>

      <GroupCard>
        {effectiveState.bots.map((bot, idx) => (
          <BotListRow
            key={bot.id}
            bot={bot}
            idx={idx}
            effectiveState={effectiveState}
            isLiveState={isLiveState}
            busy={busy}
            onOpenEditor={onOpenEditor}
            perform={perform}
          />
        ))}
      </GroupCard>
    </>
  )
}

export interface DsBotGroupsSubpageProps {
  effectiveState: BotState
  isLiveState: boolean
  busy: boolean
  onOpenEditor: (target: DsBotEditorTarget) => void
  perform: BotPerformFn
}

function GroupListRow({
  room,
  idx,
  effectiveState,
  isLiveState,
  busy,
  onOpenEditor,
  perform,
}: {
  room: BotRoom
  idx: number
  effectiveState: BotState
  isLiveState: boolean
  busy: boolean
  onOpenEditor: (target: DsBotEditorTarget) => void
  perform: BotPerformFn
}) {
  const { colors } = useTheme()
  const styles = useThemedStyles(createStyles)
  const sharedStyles = useThemedStyles(createDsBotSettingsSharedStyles)
  const memberNames = room.members
    .map(id => effectiveState.bots.find(b => b.id === id)?.name ?? id)
    .join('、')

  return (
    <View style={[styles.botListRow, idx > 0 && sharedStyles.topHairline]}>
      <Pressable
        disabled={!isLiveState}
        onPress={() => onOpenEditor({ kind: 'room', room })}
        style={({ pressed }) => [
          styles.botListMain,
          pressed && { opacity: colors.outlineWidth > 0 ? 0.92 : 0.75 },
        ]}
      >
        <RoomAvatar
          members={room.members}
          bots={effectiveState.bots}
          avatar={room.avatar}
          size={36}
        />
        <View style={{ flex: 1, minWidth: 0 }}>
          <Text style={sharedStyles.rowTitle} numberOfLines={1}>{room.name}</Text>
          <Text style={sharedStyles.rowSub} numberOfLines={1}>
            {memberNames || `${room.members.length} ${s.bots.members}`}
          </Text>
        </View>
        <Text style={sharedStyles.rowSub}>{s.dsBotSettings.membersCount(room.members.length)}</Text>
        <ChevronRight size={18} color={colors.subtle} />
      </Pressable>
      {isLiveState && !effectiveState.readOnly && (
        <View style={styles.rowActionWrap}>
          <View style={styles.rowActionDivider} />
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`${s.bots.delete} ${room.name}`}
            disabled={busy}
            hitSlop={6}
            onPress={() => {
              Alert.alert(s.bots.delete, s.bots.deleteHint, [
                { text: s.bots.cancel, style: 'cancel' },
                {
                  text: s.bots.delete,
                  style: 'destructive',
                  onPress: () => void perform('delete-room', { id: room.id }),
                },
              ])
            }}
            style={({ pressed }) => [
              styles.rowDeleteBtn,
              pressed && styles.rowDeleteBtnPressed,
              busy && { opacity: colors.outlineWidth > 0 ? 0.85 : 0.4 },
            ]}
          >
            <Trash2 size={16} color={colors.muted} strokeWidth={1.8} />
          </Pressable>
        </View>
      )}
    </View>
  )
}

export function DsBotGroupsSubpage({
  effectiveState,
  isLiveState,
  busy,
  onOpenEditor,
  perform,
}: DsBotGroupsSubpageProps) {
  const { colors } = useTheme()
  const sharedStyles = useThemedStyles(createDsBotSettingsSharedStyles)

  return (
    <>
      <SectionTitle
        action={
          <Pressable
            accessibilityRole="button"
            disabled={!isLiveState || effectiveState.bots.length < 2}
            onPress={() => onOpenEditor({ kind: 'room' })}
            style={({ pressed }) => [
              sharedStyles.inlineCreateBtn,
              (!isLiveState || effectiveState.bots.length < 2) && { opacity: colors.outlineWidth > 0 ? 0.85 : 0.45 },
              pressed && { opacity: colors.outlineWidth > 0 ? 0.92 : 0.75 },
            ]}
          >
            <Plus size={15} color={colors.ink} />
            <Text style={sharedStyles.inlineCreateBtnText}>{s.bots.newGroup}</Text>
          </Pressable>
        }
      >
        {s.dsBotSettings.groupsTitle(effectiveState.rooms.length)}
      </SectionTitle>

      <GroupCard>
        {effectiveState.rooms.length === 0 ? (
          <View style={sharedStyles.emptyCardBox}>
            <Text style={sharedStyles.rowTitle}>{s.dsBotSettings.noGroups}</Text>
            <Text style={sharedStyles.mutedText}>{s.dsBotSettings.noGroupsHint}</Text>
          </View>
        ) : (
          effectiveState.rooms.map((room, idx) => (
            <GroupListRow
              key={room.id}
              room={room}
              idx={idx}
              effectiveState={effectiveState}
              isLiveState={isLiveState}
              busy={busy}
              onOpenEditor={onOpenEditor}
              perform={perform}
            />
          ))
        )}
      </GroupCard>
    </>
  )
}
