import {
  ActivityIndicator,
  Modal,
  Pressable,
  ScrollView,
  Text,
  View,
} from 'react-native'
import {
  Check,
  ChevronDown,
  ChevronRight,
  FileText,
  FolderOpen,
  Pause,
  Play,
  Square,
  Trash2,
  Users,
  X,
} from 'lucide-react-native'
import { strings as s } from '../../locales/i18n'
import {
  canDeleteBot,
  object,
  text,
  type BotEntry,
  type BotObject,
  type BotOperation,
  type BotRoom,
  type BotState,
} from '../../services/bot-catalog'
import { Button, IconButton } from '../../ui/components'
import type { ThemeColors } from '../../ui/theme-context'
import { Toggle } from '../../ui/toggle'
import { ModalSurface } from '../chat/modal'
import { BotAgentBadge, engineOfModel } from './agent-badge'
import { BotAvatar, BotAvatarWithBadge, RoomAvatar } from './avatar'
import {
  groupBotModels,
  isNonEmptyObject,
  type BotModelPresentation,
} from './profile-data'
import type { ProfileStyles } from './profile-page'
import { folderBasename, formatScheduleSummary } from './shared-panels'
import type { ProfileSubPage, ProfileTopTab } from './use-bot-profile-controller'

type PerformFn = (operation: BotOperation, payload?: BotObject) => Promise<{ ok: boolean; value?: unknown }>

export function BotProfileHero({
  bot,
  room,
  state,
  topTab,
  onSelectTab,
  colors,
  scheme,
  canvasBg,
  cardBg,
  styles,
}: {
  bot?: BotEntry
  room?: BotRoom
  state: BotState
  topTab: ProfileTopTab
  onSelectTab: (tab: ProfileTopTab) => void
  colors: ThemeColors
  scheme: 'light' | 'dark'
  canvasBg: string
  cardBg: string
  styles: ProfileStyles
}) {
  return (
    <View style={styles.heroCompactSection}>
      {bot ? (
        <BotAvatarWithBadge
          bot={bot}
          size={topTab === 'browser' ? 44 : 76}
          showMainStar
          badgeBorderColor={canvasBg}
        />
      ) : room ? (
        room.avatar?.image ? (
          <RoomAvatar members={room.members} bots={state.bots} avatar={room.avatar} size={68} />
        ) : (
          <View style={[styles.roomHeroAvatar, { backgroundColor: cardBg }]}>
            {room.members.slice(0, 3).map((id, idx) => {
              const member = state.bots.find(b => b.id === id)
              return member ? (
                <View key={id} style={{ position: 'absolute', left: 10 + idx * 13, top: 14 + (idx % 2) * 14 }}>
                  <BotAvatar bot={member} size={32} />
                </View>
              ) : null
            })}
            {room.members.length === 0 && <Users size={34} color={colors.muted} />}
          </View>
        )
      ) : null}

      <View style={styles.heroNameRow}>
        <Text style={[styles.heroName, topTab === 'browser' && { fontSize: 17 }]} numberOfLines={1}>
          {bot?.name ?? room?.name}
        </Text>
        {bot && (
          <BotAgentBadge
            engine={bot.engine ?? engineOfModel(bot.model || bot.appliedModel)}
            size={17}
          />
        )}
      </View>

      {topTab === 'details' && Boolean(bot?.role || room?.notice) && (
        <Text style={styles.heroSubtitle} numberOfLines={2}>
          {bot?.role ?? room?.notice}
        </Text>
      )}

      {/* Figure 1 Segmented Tabs: `详情 | 浏览器` */}
      {bot && (
        <View
          style={[
            styles.segmentedWrap,
            { backgroundColor: scheme === 'light' ? (colors.surfaceMuted ?? colors.surfaceStrong) : (colors.surfaceMuted ?? colors.grouped) },
          ]}
        >
          {([
            ['details', s.bots.details],
            ['browser', s.bots.browser],
          ] as const).map(([key, label]) => {
            const active = topTab === key
            return (
              <Pressable
                key={key}
                accessibilityRole="tab"
                accessibilityState={{ selected: active }}
                onPress={() => onSelectTab(key)}
                style={[
                  styles.segmentedTab,
                  active && [
                    styles.segmentedTabActive,
                    { backgroundColor: scheme === 'light' ? colors.surface : colors.surfaceStrong },
                  ],
                ]}
              >
                <Text style={[styles.segmentedTabText, active && styles.segmentedTabTextActive]}>
                  {label}
                </Text>
              </Pressable>
            )
          })}
        </View>
      )}
    </View>
  )
}

export function BotDetailSections({
  bot,
  state,
  busy,
  modelPresentation,
  currentPerm,
  memoryCountLabel,
  usageInlineText,
  schedulesLoading,
  botSchedules,
  allPartsCount,
  colors,
  scheme,
  cardBg,
  styles,
  onOpenModelPicker,
  onOpenFolderPicker,
  onEditInstructions,
  onOpenSubPage,
  onOpenUsage,
  onConfirmDelete,
  perform,
}: {
  bot: BotEntry
  state: BotState
  busy: boolean
  modelPresentation: BotModelPresentation
  currentPerm: string
  memoryCountLabel: string
  usageInlineText: string
  schedulesLoading: boolean
  botSchedules: BotObject[]
  allPartsCount: number
  colors: ThemeColors
  scheme: 'light' | 'dark'
  cardBg: string
  styles: ProfileStyles
  onOpenModelPicker: () => void
  onOpenFolderPicker: () => void
  onEditInstructions: () => void
  onOpenSubPage: (target: Exclude<ProfileSubPage, null>, createScheduleNow?: boolean) => void
  onOpenUsage: () => void
  onConfirmDelete: () => void
  perform: PerformFn
}) {
  const { title: modelTitle, provider: modelProvider, available: modelAvailable } = modelPresentation

  return (
    <View style={{ gap: 18 }}>
      {/* 1. 模型 (Model Selector Box, matching Figure 1) */}
      <View style={styles.fieldSection}>
        <Text style={styles.fieldSectionTitle}>{s.bots.model}</Text>
        <Pressable
          accessibilityRole="button"
          disabled={busy || Boolean(state.readOnly)}
          onPress={onOpenModelPicker}
          style={({ pressed }) => [
            styles.selectorBox,
            { backgroundColor: cardBg },
            pressed && styles.cardRowPressed,
          ]}
        >
          <View style={{ flex: 1, gap: 2 }}>
            <Text style={styles.selectorPrimaryText} numberOfLines={1}>
              {modelTitle}
            </Text>
            {(modelProvider || !modelAvailable || bot.effort) && (
              <Text
                style={[
                  styles.selectorSubText,
                  !modelAvailable && { color: colors.danger, fontWeight: '500' },
                ]}
                numberOfLines={1}
              >
                {[
                  modelProvider,
                  !modelAvailable ? s.bots.modelUnavailable : bot.effort ? `${s.bots.effort}: ${bot.effort}` : '',
                ]
                  .filter(Boolean)
                  .join(' · ')}
              </Text>
            )}
          </View>
          <ChevronDown size={18} color={colors.muted} />
        </Pressable>
      </View>

      {/* 2. 权限 (3-Segment Pill: 仅可查看 | 工作区内修改 | 完全权限, matching Figure 1) */}
      <View style={styles.fieldSection}>
        <Text style={styles.fieldSectionTitle}>{s.bots.permissions}</Text>
        <View
          style={[
            styles.permSegmented,
            { backgroundColor: scheme === 'light' ? (colors.surfaceMuted ?? colors.surfaceStrong) : (colors.surfaceMuted ?? colors.grouped) },
          ]}
        >
          {(
            [
              ['read-only', s.bots.permReadOnly, false],
              ['workspace-write', s.bots.permWorkspace, false],
              ...((currentPerm === 'review' || (
                Array.isArray(object(state.permissions).options)
                && (object(state.permissions).options as unknown[]).some(raw =>
                  (typeof raw === 'string' ? raw : text(object(raw).id)) === 'review')
              )) ? [['review', s.dsBotSettings.permReview, false] as const] : []),
              ['danger-full-access', s.bots.permFullAccess, true],
            ] as const
          ).map(([val, label, danger]) => {
            const active = currentPerm === val
            return (
              <Pressable
                key={val}
                accessibilityRole="radio"
                accessibilityState={{ checked: active }}
                disabled={busy || Boolean(state.readOnly)}
                onPress={() => {
                  if (val !== currentPerm) {
                    void perform('update-bot', { id: bot.id, permission: val })
                  }
                }}
                style={[
                  styles.permOption,
                  active && [
                    styles.permOptionActive,
                    { backgroundColor: scheme === 'light' ? colors.surface : colors.surfaceStrong },
                  ],
                ]}
              >
                <Text
                  numberOfLines={1}
                  style={[
                    styles.permOptionText,
                    active && styles.permOptionTextActive,
                    danger && { color: colors.danger },
                  ]}
                >
                  {label}
                </Text>
              </Pressable>
            )
          })}
        </View>
      </View>

      {/* 3. 工作文件夹 (Working Folder Selector Box: `总工作区 ∨`, matching Figure 1) */}
      <View style={styles.fieldSection}>
        <Text style={styles.fieldSectionTitle}>{s.bots.workingFolder}</Text>
        <Pressable
          accessibilityRole="button"
          disabled={busy || Boolean(state.readOnly)}
          onPress={onOpenFolderPicker}
          style={({ pressed }) => [
            styles.selectorBox,
            { backgroundColor: cardBg },
            pressed && styles.cardRowPressed,
          ]}
        >
          <View style={{ flex: 1 }}>
            <Text style={styles.selectorPrimaryText} numberOfLines={1}>
              {bot.workDir ? folderBasename(bot.workDir) : s.bots.teamWorkspace}
            </Text>
            {Boolean(bot.workDir) && (
              <Text style={styles.selectorSubText} numberOfLines={1}>
                {bot.workDir}
              </Text>
            )}
          </View>
          <ChevronDown size={18} color={colors.muted} />
        </Pressable>
      </View>

      {/* 4. Instructions / `在 Bot 设置里添加说明` (matching Figure 1) */}
      {bot.instructions.trim() ? (
        <Pressable
          onPress={onEditInstructions}
          style={[styles.selectorBox, { backgroundColor: cardBg }]}
        >
          <Text style={[styles.selectorSubText, { color: colors.ink, lineHeight: 19 }]} numberOfLines={3}>
            {bot.instructions.trim()}
          </Text>
        </Pressable>
      ) : (
        <Pressable
          accessibilityRole="button"
          onPress={onEditInstructions}
          style={styles.centeredHintBtn}
        >
          <Text style={styles.centeredHintText}>{s.bots.addInstructionsHint}</Text>
        </Pressable>
      )}

      {/* 5. 记忆 (Memory: `📄 3 条    管理 >`, matching Figure 1) */}
      {state.memory !== false && (
        <View style={styles.fieldSection}>
          <Text style={styles.fieldSectionTitle}>{s.bots.memory}</Text>
          <Pressable
            accessibilityRole="button"
            onPress={() => onOpenSubPage('memory')}
            style={({ pressed }) => [
              styles.selectorBox,
              { backgroundColor: cardBg },
              pressed && styles.cardRowPressed,
            ]}
          >
            <FileText size={17} color={colors.muted} />
            <Text style={[styles.selectorPrimaryText, { flex: 1, fontWeight: '400' }]} numberOfLines={1}>
              {memoryCountLabel}
            </Text>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 2 }}>
              <Text style={styles.manageLinkText}>{s.bots.memoryManage}</Text>
              <ChevronRight size={16} color={colors.muted} />
            </View>
          </Pressable>
        </View>
      )}

      {/* 6. 用量 (Usage: `Chief    600.9K tok · 缓存命中 74%`, matching Figure 1) */}
      <View style={styles.fieldSection}>
        <Text style={styles.fieldSectionTitle}>{s.bots.usage}</Text>
        <Pressable
          accessibilityRole="button"
          onPress={onOpenUsage}
          style={({ pressed }) => [
            styles.selectorBox,
            { backgroundColor: cardBg },
            pressed && styles.cardRowPressed,
          ]}
        >
          <Text style={[styles.selectorPrimaryText, { fontWeight: '500' }]} numberOfLines={1}>
            {bot.name}
          </Text>
          <Text style={[styles.selectorSubText, { flex: 1, textAlign: 'right' }]} numberOfLines={1}>
            {usageInlineText}
          </Text>
          <ChevronRight size={16} color={colors.muted} />
        </Pressable>
      </View>

      {/* 7. 定时任务 (Scheduled Tasks: `还没有定时任务，去添加` or task rows, matching Figure 1) */}
      <View style={styles.fieldSection}>
        <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
          <Text style={styles.fieldSectionTitle}>
            {botSchedules.length > 0
              ? `${s.bots.scheduledTasks} · ${botSchedules.length}`
              : s.bots.scheduledTasks}
          </Text>
          {botSchedules.length > 0 && (
            <Pressable onPress={() => onOpenSubPage('schedules', false)} hitSlop={8}>
              <Text style={styles.manageLinkText}>{s.bots.memoryManage}</Text>
            </Pressable>
          )}
        </View>

        {schedulesLoading ? (
          <View style={[styles.selectorBox, { backgroundColor: cardBg, justifyContent: 'center' }]}>
            <ActivityIndicator size="small" color={colors.primary} />
          </View>
        ) : botSchedules.length === 0 ? (
          <Pressable
            accessibilityRole="button"
            onPress={() => onOpenSubPage('schedules', true)}
            style={({ pressed }) => [
              styles.selectorBox,
              { backgroundColor: cardBg },
              pressed && styles.cardRowPressed,
            ]}
          >
            <Text style={[styles.selectorSubText, { flex: 1 }]}>{s.bots.schedulesNoneAdd}</Text>
            <ChevronRight size={16} color={colors.muted} />
          </Pressable>
        ) : (
          <Pressable
            accessibilityRole="button"
            onPress={() => onOpenSubPage('schedules', false)}
            style={({ pressed }) => [
              styles.groupCard,
              { backgroundColor: cardBg },
              pressed && styles.cardRowPressed,
            ]}
          >
            {botSchedules.slice(0, 3).map((task, idx) => (
              <View key={text(task.id) || idx} style={[styles.partRow, idx > 0 && styles.cardRowDivider]}>
                <View style={styles.memberBody}>
                  <Text style={styles.rowLabel} numberOfLines={1}>
                    {text(task.title) || s.bots.scheduledTasks}
                  </Text>
                  <Text style={styles.memberRole} numberOfLines={1}>
                    {formatScheduleSummary(task)}
                  </Text>
                </View>
                <ChevronRight size={16} color={colors.subtle} />
              </View>
            ))}
          </Pressable>
        )}
      </View>

      {/* 会话分段快捷入口 + 置顶开关 */}
      {(state.parallelSessionsSupported !== false || !bot.tile) && (
        <View style={[styles.groupCard, { backgroundColor: cardBg }]}>
          {state.parallelSessionsSupported !== false && (
            <Pressable
              accessibilityRole="button"
              onPress={() => onOpenSubPage('sessions')}
              style={({ pressed }) => [styles.cardRow, pressed && styles.cardRowPressed]}
            >
              <FolderOpen size={19} color={colors.ink} />
              <Text style={styles.rowLabel}>{s.bots.sessions}</Text>
              <Text style={styles.rowValue}>{s.bots.sessionsCount(allPartsCount)}</Text>
              <ChevronRight size={18} color={colors.subtle} />
            </Pressable>
          )}
          {!bot.tile && (
            <View style={[styles.toggleRow, state.parallelSessionsSupported !== false && styles.cardRowDivider]}>
              <Text style={styles.rowLabel}>{s.bots.pinChat}</Text>
              <Toggle
                value={Boolean(bot.pinned)}
                disabled={busy || Boolean(state.readOnly)}
                accessibilityLabel={s.bots.pinChat}
                onValueChange={() => void perform('set-flags', { id: bot.id, pinned: !bot.pinned })}
              />
            </View>
          )}
        </View>
      )}

      {canDeleteBot(state, bot) && (
        <View style={[styles.groupCard, { backgroundColor: cardBg }]}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={s.bots.delete}
            disabled={busy || Boolean(state.readOnly)}
            onPress={onConfirmDelete}
            style={({ pressed }) => [
              styles.cardRow,
              pressed && styles.cardRowPressed,
              (busy || Boolean(state.readOnly)) && { opacity: 0.45 },
            ]}
          >
            <Trash2 size={19} color={colors.danger} />
            <Text style={[styles.rowLabel, { color: colors.danger }]}>{s.bots.delete}</Text>
          </Pressable>
        </View>
      )}
    </View>
  )
}

export function RoomDetailSections({
  room,
  state,
  busy,
  memoryCountLabel,
  botSchedules,
  colors,
  cardBg,
  styles,
  onOpenSubPage,
  onConfirmDelete,
  perform,
}: {
  room: BotRoom
  state: BotState
  busy: boolean
  memoryCountLabel: string
  botSchedules: BotObject[]
  colors: ThemeColors
  cardBg: string
  styles: ProfileStyles
  onOpenSubPage: (target: Exclude<ProfileSubPage, null>, createScheduleNow?: boolean) => void
  onConfirmDelete: () => void
  perform: PerformFn
}) {
  return (
    <View style={{ gap: 16 }}>
      {room.goal && isNonEmptyObject(room.goal) && (
        <View style={[styles.groupCard, { backgroundColor: cardBg, padding: 16, gap: 10 }]}>
          <Text style={styles.subCardTitle}>
            {s.sessionActivity.goal}: {text(room.goal.title) || text(room.goal.status)}
          </Text>
          <View style={styles.goalBtnRow}>
            {(text(room.goal.status) === 'active' || text(room.goal.status) === 'running') ? (
              <Button
                variant="secondary"
                icon={Pause}
                label={s.automation.pauseTask}
                disabled={busy || Boolean(state.readOnly)}
                onPress={() => void perform('goal-control', { roomId: room.id, action: 'pause' })}
              />
            ) : text(room.goal.status) === 'paused' ? (
              <Button
                variant="secondary"
                icon={Play}
                label={s.automation.resumeTask}
                disabled={busy || Boolean(state.readOnly)}
                onPress={() => void perform('goal-control', { roomId: room.id, action: 'resume' })}
              />
            ) : null}
            <Button
              variant="secondary"
              icon={Square}
              label={s.bots.stop}
              disabled={busy || Boolean(state.readOnly)}
              onPress={() => void perform('goal-control', { roomId: room.id, action: 'stop' })}
            />
          </View>
        </View>
      )}

      {room.members.length > 0 && (
        <View style={styles.fieldSection}>
          <Text style={styles.fieldSectionTitle}>{s.bots.members}</Text>
          <View style={[styles.groupCard, { backgroundColor: cardBg }]}>
            {room.members.map((memberId, index) => {
              const memberBot = state.bots.find(entry => entry.id === memberId)
              return (
                <View key={memberId} style={[styles.memberRow, index > 0 && styles.cardRowDivider]}>
                  {memberBot ? <BotAvatar bot={memberBot} size={36} /> : <Users size={24} color={colors.muted} />}
                  <View style={styles.memberBody}>
                    <Text style={styles.rowLabel} numberOfLines={1}>
                      {memberBot?.name ?? memberId}
                    </Text>
                    {Boolean(memberBot?.role) && (
                      <Text style={styles.memberRole} numberOfLines={1}>
                        {memberBot?.role}
                      </Text>
                    )}
                  </View>
                  <IconButton
                    dense
                    label={s.bots.stop}
                    icon={Square}
                    disabled={busy || Boolean(state.readOnly)}
                    onPress={() => void perform('stop-member-work', { roomId: room.id, botId: memberId })}
                  />
                </View>
              )
            })}
          </View>
        </View>
      )}

      {state.memory !== false && (
        <View style={styles.fieldSection}>
          <Text style={styles.fieldSectionTitle}>{s.bots.memory}</Text>
          <Pressable
            accessibilityRole="button"
            onPress={() => onOpenSubPage('memory')}
            style={({ pressed }) => [styles.selectorBox, { backgroundColor: cardBg }, pressed && styles.cardRowPressed]}
          >
            <FileText size={17} color={colors.muted} />
            <Text style={[styles.selectorPrimaryText, { flex: 1, fontWeight: '400' }]}>{memoryCountLabel}</Text>
            <Text style={styles.manageLinkText}>{s.bots.memoryManage}</Text>
            <ChevronRight size={16} color={colors.muted} />
          </Pressable>
        </View>
      )}

      <View style={styles.fieldSection}>
        <Text style={styles.fieldSectionTitle}>{s.bots.scheduledTasks}</Text>
        <Pressable
          accessibilityRole="button"
          onPress={() => onOpenSubPage('schedules', botSchedules.length === 0)}
          style={({ pressed }) => [styles.selectorBox, { backgroundColor: cardBg }, pressed && styles.cardRowPressed]}
        >
          <Text style={[styles.selectorSubText, { flex: 1 }]}>
            {botSchedules.length > 0
              ? s.bots.schedulesEnabled(botSchedules.length)
              : s.bots.schedulesNoneAdd}
          </Text>
          <ChevronRight size={16} color={colors.muted} />
        </Pressable>
      </View>

      <View style={[styles.groupCard, { backgroundColor: cardBg }]}>
        <View style={styles.toggleRow}>
          <Text style={styles.rowLabel}>{s.bots.pinChat}</Text>
          <Toggle
            value={Boolean(room.pinned)}
            disabled={busy || Boolean(state.readOnly)}
            accessibilityLabel={s.bots.pinChat}
            onValueChange={() => void perform('set-flags', { id: room.id, pinned: !room.pinned })}
          />
        </View>
      </View>

      <View style={[styles.groupCard, { backgroundColor: cardBg }]}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={s.bots.delete}
          disabled={busy || Boolean(state.readOnly)}
          onPress={onConfirmDelete}
          style={({ pressed }) => [
            styles.cardRow,
            pressed && styles.cardRowPressed,
            (busy || Boolean(state.readOnly)) && { opacity: 0.45 },
          ]}
        >
          <Trash2 size={19} color={colors.danger} />
          <Text style={[styles.rowLabel, { color: colors.danger }]}>{s.bots.delete}</Text>
        </Pressable>
      </View>
    </View>
  )
}

export function BotQuickModelPicker({
  bot,
  models,
  colors,
  styles,
  onClose,
  onSelectModel,
}: {
  bot: BotEntry
  models: BotObject[]
  colors: ThemeColors
  styles: ProfileStyles
  onClose: () => void
  onSelectModel: (modelRef: string) => void
}) {
  return (
    <Modal transparent animationType="fade" visible onRequestClose={onClose}>
      <ModalSurface onClose={onClose}>
        <View style={{ gap: 12 }}>
          <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
            <Text style={styles.subCardTitle}>{s.bots.model}</Text>
            <Pressable onPress={onClose} hitSlop={8}>
              <X size={20} color={colors.muted} />
            </Pressable>
          </View>
          <ScrollView style={{ maxHeight: 400 }} showsVerticalScrollIndicator={false}>
            <Pressable
              onPress={() => {
                onClose()
                onSelectModel('')
              }}
              style={styles.partRow}
            >
              <Text style={[styles.rowLabel, { flex: 1 }]}>{s.bots.defaultModel}</Text>
              {!bot.model && <Check size={18} color={colors.primary} />}
            </Pressable>
            {groupBotModels(models).map(group => (
              <View key={group.provider} style={{ marginTop: 8 }}>
                <Text style={[styles.fieldSectionTitle, { paddingHorizontal: 14, marginBottom: 4 }]}>
                  {group.label}
                </Text>
                {group.items.map(item => {
                  const ref = text(item.ref)
                  const label = text(item.name) || text(item.label) || ref
                  const selected = bot.model === ref
                  return (
                    <Pressable
                      key={ref}
                      onPress={() => {
                        onClose()
                        onSelectModel(ref)
                      }}
                      style={styles.partRow}
                    >
                      <BotAgentBadge engine={engineOfModel(ref)} size={16} />
                      <Text style={[styles.rowLabel, { flex: 1 }]} numberOfLines={1}>
                        {label}
                      </Text>
                      {selected && <Check size={18} color={colors.primary} />}
                    </Pressable>
                  )
                })}
              </View>
            ))}
          </ScrollView>
        </View>
      </ModalSurface>
    </Modal>
  )
}
