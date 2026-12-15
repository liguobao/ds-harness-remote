import { useCallback, useEffect, useMemo, useState } from 'react'
import { ActivityIndicator, Pressable, ScrollView, Text, TextInput, View } from 'react-native'
import { CalendarClock, Pause, Play, Plus, Trash2 } from 'lucide-react-native'
import { strings as s } from '../../locales/i18n'
import {
  object,
  objects,
  text,
  type BotObject,
  type BotRemoteClient,
  type BotState,
} from '../../services/bot-catalog'
import { useAppStore } from '../../state/store'
import type { ScheduleCreateRequest } from '../../types'
import { Button } from '../../ui/components'
import { useTheme, type ThemeColors } from '../../ui/theme-context'
import { useThemedStyles } from '../../ui/use-themed-styles'
import { createSharedPanelStyles, type SharedPanelStyles } from './panel-styles'
import {
  buildSchedulePayloads,
  filterSchedulesForTarget,
  formatScheduleSummary,
  isScheduleTaskPaused,
  resolveScheduleOwnerName,
  type ScheduleKind,
} from './panel-utils'

export interface UseBotSchedulesPanelOptions {
  state: BotState
  client?: BotRemoteClient
  fixedBotId?: string
  fixedRoomId?: string
  initialCreating?: boolean
  onChanged?: () => void
}

async function createScheduleWithFallback(params: {
  client?: BotRemoteClient
  state: BotState
  targetId: string
  title: string
  prompt: string
  timeZone: string
  whenPayload: BotObject
  fallbackReq: ScheduleCreateRequest
  createDeviceSchedule: (sessionId: string, req: ScheduleCreateRequest) => Promise<unknown>
}): Promise<boolean> {
  if (!params.client) return false
  try {
    await params.client.call('schedule-create', {
      target: params.targetId,
      title: params.title,
      prompt: params.prompt,
      timeZone: params.timeZone,
      when: params.whenPayload,
    })
    return true
  } catch {
    const resolvedSessionId =
      params.state.bots.find(b => b.id === params.targetId)?.sessionId
      ?? params.state.rooms.find(r => r.id === params.targetId)?.sessionId
    if (!resolvedSessionId) return false
    const rec = await params.createDeviceSchedule(resolvedSessionId, params.fallbackReq)
    return Boolean(rec)
  }
}

async function deleteScheduleWithFallback(params: {
  client?: BotRemoteClient
  sessionId: string
  id: string
  deleteDeviceSchedule: (sessionId: string, id: string) => Promise<boolean>
}): Promise<boolean> {
  if (!params.client) return false
  try {
    await params.client.call('schedule-delete', { sessionId: params.sessionId, id: params.id })
    return true
  } catch {
    return params.deleteDeviceSchedule(params.sessionId, params.id)
  }
}

export function useBotSchedulesPanel({
  state,
  client,
  fixedBotId,
  fixedRoomId,
  initialCreating = false,
  onChanged,
}: UseBotSchedulesPanelOptions) {
  const loadDeviceSchedules = useAppStore(store => store.loadScheduleTasks)
  const createDeviceSchedule = useAppStore(store => store.createScheduleTask)
  const deleteDeviceSchedule = useAppStore(store => store.deleteScheduleTask)

  const [tasks, setTasks] = useState<BotObject[]>([])
  const [available, setAvailable] = useState(true)
  const [canPause, setCanPause] = useState(false)
  const [loading, setLoading] = useState(true)
  const [creating, setCreating] = useState(initialCreating)
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [confirmDeleteKey, setConfirmDeleteKey] = useState<string | null>(null)

  const defaultTargetId = fixedRoomId ?? fixedBotId ?? state.mainBotId ?? state.bots[0]?.id ?? ''
  const [targetId, setTargetId] = useState(defaultTargetId)
  const [title, setTitle] = useState('')
  const [prompt, setPrompt] = useState('')
  const [kind, setKind] = useState<ScheduleKind>('daily')
  const [timeText, setTimeText] = useState('09:00')
  const [weekdays, setWeekdays] = useState<number[]>([1, 2, 3, 4, 5])
  const [everyMinutes, setEveryMinutes] = useState('60')

  const reload = useCallback(async () => {
    if (!client) {
      setLoading(false)
      return
    }
    setLoading(true)
    setError(null)
    try {
      const res = await client.call('schedules')
      const obj = object(res)
      setAvailable(obj.available !== false)
      setCanPause(obj.canPause === true)
      setTasks(objects(obj.tasks))
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setLoading(false)
    }
  }, [client])

  useEffect(() => {
    void reload()
  }, [reload])

  const filteredTasks = useMemo(
    () => filterSchedulesForTarget(tasks, state.bots, state.rooms, fixedBotId, fixedRoomId),
    [tasks, fixedBotId, fixedRoomId, state.bots, state.rooms],
  )

  const ownerNameOf = useCallback(
    (task: BotObject) => resolveScheduleOwnerName(task, state.bots, state.rooms),
    [state.bots, state.rooms],
  )

  const handleCreate = useCallback(async () => {
    if (!title.trim() || !prompt.trim() || submitting) return
    setSubmitting(true)
    setError(null)
    const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai'
    const { whenPayload, fallbackReq } = buildSchedulePayloads({
      title,
      prompt,
      kind,
      timeText,
      weekdays,
      everyMinutes,
      timeZone,
    })

    try {
      const createdOk = await createScheduleWithFallback({
        client,
        state,
        targetId,
        title: title.trim(),
        prompt: prompt.trim(),
        timeZone,
        whenPayload,
        fallbackReq,
        createDeviceSchedule,
      })
      if (!createdOk) throw new Error(s.bots.unavailable)
      setTitle('')
      setPrompt('')
      setCreating(false)
      await Promise.all([reload(), loadDeviceSchedules()])
      onChanged?.()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setSubmitting(false)
    }
  }, [
    client,
    createDeviceSchedule,
    everyMinutes,
    kind,
    loadDeviceSchedules,
    onChanged,
    prompt,
    reload,
    state,
    submitting,
    targetId,
    timeText,
    title,
    weekdays,
  ])

  const handleTogglePause = useCallback(async (task: BotObject) => {
    if (!client) return
    const id = text(task.id)
    const sessionId = text(task.sessionId)
    const isPaused = isScheduleTaskPaused(task)
    setError(null)
    try {
      await client.call('schedule-pause', { sessionId, id, active: isPaused })
      await reload()
      onChanged?.()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }, [client, onChanged, reload])

  const handleDelete = useCallback(async (task: BotObject) => {
    const id = text(task.id)
    const sessionId = text(task.sessionId)
    const key = `${sessionId}:${id}`
    if (confirmDeleteKey !== key) {
      setConfirmDeleteKey(key)
      return
    }
    setConfirmDeleteKey(null)
    try {
      const deleted = await deleteScheduleWithFallback({
        client,
        sessionId,
        id,
        deleteDeviceSchedule,
      })
      if (deleted) {
        await Promise.all([reload(), loadDeviceSchedules()])
        onChanged?.()
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }, [client, confirmDeleteKey, deleteDeviceSchedule, loadDeviceSchedules, onChanged, reload])

  const toggleDay = useCallback((d: number) => {
    setWeekdays(prev => (prev.includes(d) ? prev.filter(x => x !== d) : [...prev, d].sort()))
  }, [])

  return {
    available,
    canPause,
    loading,
    creating,
    setCreating,
    submitting,
    error,
    confirmDeleteKey,
    targetId,
    setTargetId,
    title,
    setTitle,
    prompt,
    setPrompt,
    kind,
    setKind,
    timeText,
    setTimeText,
    weekdays,
    toggleDay,
    everyMinutes,
    setEveryMinutes,
    filteredTasks,
    ownerNameOf,
    reload,
    handleCreate,
    handleTogglePause,
    handleDelete,
  }
}

function ScheduleTargetPicker({
  state,
  targetId,
  styles,
  onSelectTarget,
}: {
  state: BotState
  targetId: string
  styles: SharedPanelStyles
  onSelectTarget: (id: string) => void
}) {
  return (
    <View style={{ gap: 6 }}>
      <Text style={styles.fieldLabel}>{s.bots.scheduleSendTo}</Text>
      <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 8 }}>
        {state.bots.map(b => {
          const on = targetId === b.id
          return (
            <Pressable key={b.id} onPress={() => onSelectTarget(b.id)} style={[styles.choicePill, on && styles.choicePillActive]}>
              <Text style={[styles.choicePillText, on && styles.choicePillTextActive]}>{b.name}</Text>
            </Pressable>
          )
        })}
        {state.rooms.map(r => {
          const on = targetId === r.id
          return (
            <Pressable key={r.id} onPress={() => onSelectTarget(r.id)} style={[styles.choicePill, on && styles.choicePillActive]}>
              <Text style={[styles.choicePillText, on && styles.choicePillTextActive]}>{r.name}</Text>
            </Pressable>
          )
        })}
      </ScrollView>
    </View>
  )
}

function ScheduleCreateForm({
  state,
  showTargetPicker,
  targetId,
  title,
  prompt,
  kind,
  timeText,
  weekdays,
  everyMinutes,
  submitting,
  colors,
  styles,
  onSelectTarget,
  onChangeTitle,
  onChangePrompt,
  onChangeKind,
  onToggleDay,
  onChangeEveryMinutes,
  onChangeTimeText,
  onCancel,
  onSubmit,
}: {
  state: BotState
  showTargetPicker: boolean
  targetId: string
  title: string
  prompt: string
  kind: ScheduleKind
  timeText: string
  weekdays: number[]
  everyMinutes: string
  submitting: boolean
  colors: ThemeColors
  styles: SharedPanelStyles
  onSelectTarget: (id: string) => void
  onChangeTitle: (value: string) => void
  onChangePrompt: (value: string) => void
  onChangeKind: (value: ScheduleKind) => void
  onToggleDay: (day: number) => void
  onChangeEveryMinutes: (value: string) => void
  onChangeTimeText: (value: string) => void
  onCancel: () => void
  onSubmit: () => void
}) {
  const kindOptions: ReadonlyArray<readonly [ScheduleKind, string]> = [
    ['daily', s.bots.scheduleDaily],
    ['weekly', s.bots.scheduleWeekly],
    ['every', s.bots.scheduleInterval],
    ['once', s.bots.scheduleOnce],
  ]

  return (
    <View style={[styles.groupCard, { padding: 14, gap: 12 }]}>
      <Text style={styles.sectionSubHeader}>{s.bots.newScheduledTask}</Text>
      <TextInput
        selectionColor={colors.selectionBg}
        value={title}
        onChangeText={onChangeTitle}
        placeholder={s.bots.name}
        placeholderTextColor={colors.muted}
        style={styles.input}
      />

      {showTargetPicker && (
        <ScheduleTargetPicker
          state={state}
          targetId={targetId}
          styles={styles}
          onSelectTarget={onSelectTarget}
        />
      )}

      <View style={{ gap: 6 }}>
        <Text style={styles.fieldLabel}>{s.bots.scheduleWhatToDo}</Text>
        <TextInput
          selectionColor={colors.selectionBg}
          value={prompt}
          onChangeText={onChangePrompt}
          placeholder={s.bots.scheduleWhatToDo}
          placeholderTextColor={colors.muted}
          multiline
          style={[styles.input, { minHeight: 72, textAlignVertical: 'top' }]}
        />
      </View>

      <View style={{ gap: 8 }}>
        <Text style={styles.fieldLabel}>{s.bots.scheduleWhen}</Text>
        <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
          {kindOptions.map(([id, label]) => {
            const on = kind === id
            return (
              <Pressable key={id} onPress={() => onChangeKind(id)} style={[styles.choicePill, on && styles.choicePillActive]}>
                <Text style={[styles.choicePillText, on && styles.choicePillTextActive]}>{label}</Text>
              </Pressable>
            )
          })}
        </View>

        {kind === 'weekly' && (
          <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6 }}>
            {s.dsBotSettings.weekdaysShort.map((label, i) => {
              const d = i + 1
              const on = weekdays.includes(d)
              return (
                <Pressable key={d} onPress={() => onToggleDay(d)} style={[styles.choicePill, on && styles.choicePillActive]}>
                  <Text style={[styles.choicePillText, on && styles.choicePillTextActive]}>{label}</Text>
                </Pressable>
              )
            })}
          </View>
        )}

        {kind === 'every' ? (
          <TextInput
            selectionColor={colors.selectionBg}
            value={everyMinutes}
            onChangeText={onChangeEveryMinutes}
            keyboardType="number-pad"
            placeholder="60 (min)"
            placeholderTextColor={colors.muted}
            style={styles.input}
          />
        ) : (
          <TextInput
            selectionColor={colors.selectionBg}
            value={timeText}
            onChangeText={onChangeTimeText}
            placeholder="09:00"
            placeholderTextColor={colors.muted}
            style={styles.input}
          />
        )}
      </View>

      <View style={{ flexDirection: 'row', justifyContent: 'flex-end', gap: 10 }}>
        <Button label={s.bots.cancel} variant="secondary" onPress={onCancel} />
        <Button
          label={s.bots.createScheduledTask}
          loading={submitting}
          disabled={!title.trim() || !prompt.trim() || submitting}
          onPress={onSubmit}
        />
      </View>
    </View>
  )
}

function ScheduleTaskRow({
  task,
  index,
  owner,
  canPause,
  confirming,
  colors,
  styles,
  onTogglePause,
  onDelete,
}: {
  task: BotObject
  index: number
  owner: string
  canPause: boolean
  confirming: boolean
  colors: ThemeColors
  styles: SharedPanelStyles
  onTogglePause: () => void
  onDelete: () => void
}) {
  const id = text(task.id) || `sched-${index}`
  const paused = isScheduleTaskPaused(task)
  const showPauseAction = canPause && text(task.status) !== 'ended'

  return (
    <View>
      {index > 0 && <View style={styles.divider} />}
      <View style={styles.listRow}>
        <CalendarClock size={18} color={colors.muted} />
        <View style={{ flex: 1, gap: 2 }}>
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
            <Text style={styles.rowTitle}>
              {text(task.title) || text(task.prompt) || id}
            </Text>
            {paused && (
              <Text style={[styles.rowSub, { color: colors.warning, fontWeight: '600' }]}>
                {s.bots.schedulePaused}
              </Text>
            )}
          </View>
          <Text style={styles.rowSub} numberOfLines={2}>
            {[owner, formatScheduleSummary(task), text(task.prompt)].filter(Boolean).join(' · ')}
          </Text>
        </View>
        {showPauseAction && (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={paused ? s.automation.resumeTask : s.automation.pauseTask}
            onPress={onTogglePause}
            style={styles.iconHit}
          >
            {paused ? <Play size={16} color={colors.ink} /> : <Pause size={16} color={colors.muted} />}
          </Pressable>
        )}
        <Pressable
          accessibilityRole="button"
          onPress={onDelete}
          style={[styles.iconHit, confirming && styles.dangerConfirmPill]}
        >
          {confirming ? (
            <Text style={{ fontSize: 12, fontWeight: '600', color: colors.danger }}>{s.bots.delete}</Text>
          ) : (
            <Trash2 size={16} color={colors.danger} />
          )}
        </Pressable>
      </View>
    </View>
  )
}

/**
 * DS-Bot Scheduled Tasks panel modeled on `schedules.js` (Figure 2 earlier: `+ 新建任务` + `还没有定时任务。`).
 * Synchronizes directly with DSH's device `scheduleTasks` so tasks created here immediately appear in `自动化任务`!
 */
export function BotSchedulesPanel({
  state,
  client,
  fixedBotId,
  fixedRoomId,
  initialCreating = false,
  onChanged,
}: UseBotSchedulesPanelOptions) {
  const { colors } = useTheme()
  const styles = useThemedStyles(createSharedPanelStyles)
  const controller = useBotSchedulesPanel({
    state,
    client,
    fixedBotId,
    fixedRoomId,
    initialCreating,
    onChanged,
  })

  const showOwner = !fixedBotId && !fixedRoomId

  return (
    <View style={{ gap: 12 }}>
      {controller.error ? <Text style={styles.errorText}>{controller.error}</Text> : null}

      {!controller.available && (
        <View style={[styles.groupCard, { padding: 14, gap: 6 }]}>
          <Text style={styles.rowTitle}>{s.dsBotSettings.automationUnavailable}</Text>
          <Text style={styles.rowSub}>{s.dsBotSettings.automationUnavailableDetail}</Text>
        </View>
      )}

      {!controller.creating && controller.available && (
        <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
          <Pressable
            accessibilityRole="button"
            onPress={() => controller.setCreating(true)}
            style={({ pressed }) => [styles.softActionBtn, pressed && { opacity: 0.8 }]}
          >
            <Plus size={15} color={colors.ink} />
            <Text style={styles.softActionBtnText}>{s.bots.newScheduledTask}</Text>
          </Pressable>
        </View>
      )}

      {controller.creating && (
        <ScheduleCreateForm
          state={state}
          showTargetPicker={showOwner}
          targetId={controller.targetId}
          title={controller.title}
          prompt={controller.prompt}
          kind={controller.kind}
          timeText={controller.timeText}
          weekdays={controller.weekdays}
          everyMinutes={controller.everyMinutes}
          submitting={controller.submitting}
          colors={colors}
          styles={styles}
          onSelectTarget={controller.setTargetId}
          onChangeTitle={controller.setTitle}
          onChangePrompt={controller.setPrompt}
          onChangeKind={controller.setKind}
          onToggleDay={controller.toggleDay}
          onChangeEveryMinutes={controller.setEveryMinutes}
          onChangeTimeText={controller.setTimeText}
          onCancel={() => controller.setCreating(false)}
          onSubmit={() => void controller.handleCreate()}
        />
      )}

      <View style={styles.groupCard}>
        {controller.loading ? (
          <View style={styles.emptyCardRow}>
            <ActivityIndicator color={colors.muted} />
          </View>
        ) : controller.filteredTasks.length === 0 ? (
          <View style={styles.emptyCardRow}>
            <Text style={styles.mutedText}>{s.bots.schedulesNone}</Text>
          </View>
        ) : (
          controller.filteredTasks.map((task, idx) => {
            const id = text(task.id) || `sched-${idx}`
            const sessionId = text(task.sessionId)
            const key = `${sessionId}:${id}`
            return (
              <ScheduleTaskRow
                key={key}
                task={task}
                index={idx}
                owner={showOwner ? controller.ownerNameOf(task) : ''}
                canPause={controller.canPause}
                confirming={controller.confirmDeleteKey === key}
                colors={colors}
                styles={styles}
                onTogglePause={() => void controller.handleTogglePause(task)}
                onDelete={() => void controller.handleDelete(task)}
              />
            )
          })
        )}
      </View>
    </View>
  )
}
