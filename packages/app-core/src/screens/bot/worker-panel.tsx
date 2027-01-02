import { useEffect, useRef, useState } from 'react'
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native'
import {
  Bot as BotIcon,
  Check,
  ChevronLeft,
  CircleAlert,
  CircleCheck,
  CircleDashed,
  CircleHelp,
  CirclePlay,
  CircleStop,
  CircleX,
  Clock,
  History,
  Layers,
  MessageCircleQuestion,
  MessageSquare,
  Plus,
  RefreshCw,
  Send,
  Settings2,
  Square,
  Wrench,
  X,
} from 'lucide-react-native'
import { strings as s } from '../../locales/i18n'
import { object, objects, text, type BotEntry, type BotObject, type BotRemoteClient, type BotRoom, type BotState } from '../../services/bot-catalog'
import { appendWorkerPage, type WorkerHistoryPage, workerRows, workerTarget, workerOrder, type Worker, type WorkerOwner } from '../../services/bot-workers'
import { useBotTeamStore } from '../../state/bot-store'
import { GroupCard, GroupRow, IconButton } from '../../ui/components'
import { SheetModal } from '../../ui/sheet'
import { spacing, type } from '../../ui/theme'
import { useTheme, type ThemeColors } from '../../ui/theme-context'
import { ThemedTextInput } from '../../ui/themed-text-input'
import { useThemedStyles } from '../../ui/use-themed-styles'
import { useResponsiveLayout } from '../../ui/responsive'
import { createBotStyles } from './styles'
import type { BotPerform } from './editor'
import { modeLabel, WorkerSettings } from './worker-settings'

function workerStatus(row: Worker, state: BotState) {
  if (state.approvals.some(entry => entry.workerId === row.id)) return s.bots.relayEvents.approval
  const live = object(state.work.workers?.[row.id])
  switch (row.status) {
    case 'running': return text(live.said) || text(live.note) || text(live.tool) || s.bots.delegationRunning
    case 'starting':
    case 'queued': return s.bots.delegationQueued
    case 'stopping': return s.chat.stopping
    case 'stopped': return s.bots.workerStopped
    case 'failed': return s.chat.failed
    case 'partial': return s.bots.workerPartial
    case 'needs_verification': return s.bots.workerVerify
    case 'reported':
    case 'completed': return s.chat.completed
    case 'blocked':
    case 'needs_input': return object(row.report).askRouter === true ? s.bots.delegationWaiting : s.bots.workerInput
    default: return s.common.unknown
  }
}

function statusIcon(row: Worker, state: BotState) {
  if (state.approvals.some(entry => entry.workerId === row.id)) return MessageCircleQuestion
  switch (row.status) {
    case 'running': return CirclePlay
    case 'starting':
    case 'queued': return Clock
    case 'stopping':
    case 'stopped': return CircleStop
    case 'failed': return CircleX
    case 'partial': return CircleDashed
    case 'needs_verification': return CircleAlert
    case 'reported':
    case 'completed': return CircleCheck
    case 'blocked':
    case 'needs_input': return MessageCircleQuestion
    default: return CircleHelp
  }
}

function historyRole(role: string) {
  switch (role) {
    case 'request': return { Icon: MessageSquare, label: s.trajectory.user }
    case 'tool': return { Icon: Wrench, label: s.trajectory.tool }
    case 'answer': return { Icon: BotIcon, label: s.trajectory.assistant }
    case 'unapplied': return { Icon: CircleAlert, label: s.bots.workerUnapplied }
    default: return { Icon: History, label: s.common.unknown }
  }
}

interface WorkerProps {
  bot?: BotEntry
  room?: BotRoom
  state: BotState
  client: BotRemoteClient
  disabled: boolean
  perform: BotPerform
}

export function WorkerPanel(props: WorkerProps) {
  const { bot, room, state } = props
  const [open, setOpen] = useState(false)
  const scope = useBotTeamStore(store => store.scope)
  const styles = useThemedStyles(createBotStyles)
  const localStyles = useThemedStyles(createWorkerStyles)
  const { colors } = useTheme()
  const owner: WorkerOwner | undefined = room ? { roomId: room.id } : bot ? { botId: bot.id } : undefined
  if (!owner || !state.workerRoutes) return null
  const rows = workerRows(owner, (room ?? bot)?.workers, room?.members)
  if (!rows.length && (room || bot?.engine)) return null
  const active = rows.filter(row => ['starting', 'running', 'queued', 'stopping'].includes(row.status))
  const waiting = rows.find(row => state.approvals.some(entry => entry.workerId === row.id)
    || (['blocked', 'needs_input'].includes(row.status) && object(row.report).askRouter !== true))
  const label = waiting ? 'Worker · ' + workerStatus(waiting, state)
    : active.length ? 'Worker · ' + active.length + ' · ' + workerStatus(active[0]!, state)
    : rows.length ? 'Worker · ' + rows.length
    : s.bots.workMode + ' · ' + modeLabel(bot?.workMode === 'router' ? 'router' : 'direct')
  return <>
    <View style={localStyles.entryRow}>
      <Pressable accessibilityRole="button" accessibilityLabel={label} hitSlop={10} onPress={() => setOpen(true)}
        style={({ pressed }) => [styles.pill, localStyles.entryPill, pressed && styles.pillPressed]}>
        <Layers size={13} color={colors.muted} />
        <Text style={[styles.pillText, localStyles.entryText]} numberOfLines={1}>{label}</Text>
      </Pressable>
    </View>
    <SheetModal visible={open} onClose={() => setOpen(false)} avoidKeyboard>
      {open && <WorkerBody key={scope} {...props} owner={owner} rows={rows} close={() => setOpen(false)} />}
    </SheetModal>
  </>
}

function WorkerBody({ bot, room, state, disabled, client, perform, owner, rows, close }: WorkerProps & {
  owner: WorkerOwner; rows: Worker[]; close: () => void
}) {
  const styles = useThemedStyles(createBotStyles)
  const localStyles = useThemedStyles(createWorkerStyles)
  const { colors } = useTheme()
  const { sheetMaxHeight } = useResponsiveLayout()
  const actionError = useBotTeamStore(store => store.actionError)
  const [history, setHistory] = useState<WorkerHistoryPage>()
  const [selected, setSelected] = useState<Worker>()
  const [refresh, setRefresh] = useState(0)
  const [creating, setCreating] = useState(false)
  const [settings, setSettings] = useState(false)
  const [draft, setDraft] = useState('')
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)
  const request = useRef<AbortController | undefined>(undefined)
  useEffect(() => () => request.current?.abort(), [client])
  const latest = new Map(rows.map(row => [row.id, row]))
  const all = [...rows, ...(history?.rows ?? []).filter(row => !latest.has(row.id))]
  const current = selected && latest.get(selected.id)
  const worker = current ?? selected
  const historicalId = current ? undefined : selected?.id
  const { botId, roomId } = owner
  const members = room?.members
  useEffect(() => {
    if (!historicalId) return
    const control = new AbortController()
    const address: WorkerOwner = roomId !== undefined ? { roomId } : { botId: botId! }
    void client.call('worker-page', { ...address, workerId: historicalId }, control.signal).then(result => {
      if (control.signal.aborted) return
      const row = workerRows(address, result, members).find(item => item.id === historicalId)
      if (!row) throw new Error(s.bots.invalid)
      setSelected(row)
      setHistory(previous => previous && ({
        ...previous, rows: previous.rows.map(item => item.id === row.id ? row : item),
      }))
      setError('')
    }).catch(reason => {
      if (!control.signal.aborted) setError(reason instanceof Error ? reason.message : s.bots.unavailable)
    })
    return () => control.abort()
  }, [client, historicalId, refresh, roomId, botId, members])
  const cursor = history ? history.cursor : rows.find(row => row.hasOlder)
  const router = worker ? state.bots.find(b => b.id === worker.botId) : bot
  const detail = worker || creating || settings
  const back = () => {
    setDraft('')
    setSelected(undefined)
    setCreating(false)
    setSettings(false)
    setError('')
  }
  const more = async (before: Worker) => {
    if (request.current) return
    const control = new AbortController()
    request.current = control
    setLoading(true)
    setError('')
    try {
      const page = await client.call('worker-page', {
        ...owner, before: { finishedAt: before.finishedAt, id: before.id },
      }, control.signal)
      if (control.signal.aborted) return
      if (!Array.isArray(page)) throw new Error(s.bots.invalid)
      const pageRows = workerRows(owner, page, room?.members)
      setHistory(previous => appendWorkerPage(previous?.rows ?? [], pageRows))
    } catch (reason) {
      if (!control.signal.aborted) setError(reason instanceof Error ? reason.message : s.bots.unavailable)
    } finally {
      request.current = undefined
      if (!control.signal.aborted) setLoading(false)
    }
  }
  const send = async () => {
    if (!draft.trim() || disabled || !router || router.workMode !== 'router') return
    const { endpoint, payload } = workerOrder(worker, router.id, draft)
    const result = await perform(endpoint, payload)
    if (result.ok) back()
  }
  const resource = room ?? bot
  const title = worker ? text(worker.title) || worker.id
    : creating ? s.bots.newWorker
    : settings ? s.bots.workMode
    : 'Worker'
  const subtitle = worker
    ? [workerStatus(worker, state), text(worker.model)].filter(Boolean).join(' · ')
    : text(resource?.name)
  const canStop = !!worker && ['starting', 'queued', 'running', 'blocked', 'needs_input'].includes(worker.status)
  const canCompose = creating || (!!worker && worker.status !== 'stopping' && router?.workMode === 'router')
  const canSend = !disabled && draft.trim().length > 0
  return <View style={[styles.field, { maxHeight: sheetMaxHeight * 0.85 }]}>
    <View style={localStyles.header}>
      {!!detail && <IconButton dense icon={ChevronLeft} label={s.common.back} onPress={back} />}
      <View style={localStyles.headerText}>
        <Text style={styles.title} numberOfLines={1}>{title}</Text>
        {!worker && !!subtitle && <Text style={styles.muted} numberOfLines={1}>{subtitle}</Text>}
      </View>
      {!detail && bot && !room && !bot.engine && (
        <IconButton dense icon={Settings2} label={s.bots.workMode} disabled={disabled} onPress={() => setSettings(true)} />
      )}
      {!detail && bot?.workMode === 'router' && !room && (
        <IconButton dense icon={Plus} label={s.bots.newWorker} disabled={disabled} onPress={() => setCreating(true)} />
      )}
      <IconButton dense icon={X} label={s.common.close} onPress={close} />
    </View>
    {!!worker && <View style={localStyles.detailBar}>
      <Text style={[styles.muted, localStyles.detailStatus]} numberOfLines={2}>{subtitle}</Text>
      <IconButton dense icon={RefreshCw} label={s.bots.refresh} onPress={() => setRefresh(value => value + 1)} />
      {canStop && (
        <IconButton dense icon={Square} label={s.bots.stop} tint={colors.danger} disabled={disabled}
          onPress={() => void perform('worker-stop', { ...workerTarget(worker), revision: worker.revision })} />
      )}
    </View>}
    {!!(error || actionError) && <Text style={styles.error}>{error || actionError}</Text>}
    <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={detail ? styles.sheetContent : localStyles.list}>
      {!detail && <>
        {all.length === 0
          ? <Text style={[styles.muted, localStyles.emptyText]}>{s.bots.none}</Text>
          : <GroupCard>
            {all.map((row, index) => (
              <GroupRow key={row.id} first={index === 0} icon={statusIcon(row, state)}
                label={text(row.title) || row.id}
                detail={[workerStatus(row, state), text(row.model)].filter(Boolean).join(' · ')}
                onPress={() => setSelected(row)} />
            ))}
          </GroupCard>}
        {cursor && (
          <View style={styles.earlierTop}>
            <Pressable accessibilityRole="button" accessibilityLabel={s.bots.olderWorkers} disabled={loading}
              hitSlop={10} onPress={() => void more(cursor)}
              style={({ pressed }) => [styles.earlierPill, localStyles.morePill, pressed && styles.pillPressed]}>
              {loading
                ? <ActivityIndicator size="small" color={colors.muted} />
                : <Text style={styles.earlierPillText}>{s.bots.olderWorkers}</Text>}
            </Pressable>
          </View>
        )}
      </>}
      {settings && bot && <WorkerSettings state={state} bot={bot} disabled={disabled} perform={perform} />}
      {worker && <WorkerHistory key={worker.id + ':' + (worker.roomId ?? '')} worker={worker} client={client} refresh={refresh} />}
    </ScrollView>
    {canCompose && <View style={localStyles.composer}>
      <ThemedTextInput style={[styles.input, localStyles.composerInput]} multiline value={draft} onChangeText={setDraft}
        editable={!disabled} placeholder={creating ? s.bots.workerGoal : s.bots.instructions} />
      <IconButton icon={creating ? Check : Send} label={creating ? s.bots.create : s.bots.send}
        filled={canSend} disabled={!canSend} onPress={() => void send()} />
    </View>}
  </View>
}

function WorkerHistory({ worker, client, refresh }: {
  worker: Worker; client: BotRemoteClient; refresh: number
}) {
  const styles = useThemedStyles(createBotStyles)
  const localStyles = useThemedStyles(createWorkerStyles)
  const { colors } = useTheme()
  const [lines, setLines] = useState<BotObject[]>([])
  const [error, setError] = useState('')
  const [ready, setReady] = useState(false)
  const { id, botId, roomId, revision, status, updatedAt } = worker
  useEffect(() => {
    const control = new AbortController()
    setError('')
    void client.call('worker-inspect', { botId, workerId: id, ...(roomId ? { roomId } : {}) }, control.signal)
      .then(result => {
        if (!control.signal.aborted) {
          setLines(objects(result))
          setError('')
          setReady(true)
        }
      }).catch(reason => {
        if (!control.signal.aborted) {
          setError(reason instanceof Error ? reason.message : s.bots.unavailable)
          setReady(true)
        }
      })
    return () => control.abort()
  }, [client, id, botId, roomId, revision, status, updatedAt, refresh])
  const report = object(worker.report)
  const parts = [report.summary, report.gap, report.artifacts, report.verification].map(text).filter(Boolean)
  const selectionColor = colors.outlineWidth > 0 ? colors.selectionBg : undefined
  return <>
    {parts.length > 0 && <GroupCard style={localStyles.report}>
      {parts.map((part, index) => (
        <Text key={index} selectable selectionColor={selectionColor} style={styles.body}>{part}</Text>
      ))}
    </GroupCard>}
    {!!error && <Text style={styles.error}>{error}</Text>}
    {!ready
      ? <View style={localStyles.empty}><ActivityIndicator size="small" color={colors.muted} /></View>
      : lines.length === 0
        ? (error ? null : <Text style={[styles.muted, localStyles.emptyText]}>{s.bots.none}</Text>)
        : <GroupCard>
          {lines.map((line, index) => {
            const { Icon, label } = historyRole(text(line.role))
            return <View key={index} style={[localStyles.historyLine, index > 0 && localStyles.historyDivider]}>
              <View style={localStyles.historyRole}>
                <Icon size={13} color={colors.muted} />
                <Text style={localStyles.historyLabel}>{label}</Text>
              </View>
              <Text selectable selectionColor={selectionColor} style={styles.body}>{text(line.text) || text(line.note)}</Text>
            </View>
          })}
        </GroupCard>}
  </>
}

const createWorkerStyles = (colors: ThemeColors) => StyleSheet.create({
  entryRow: {
    flexDirection: 'row',
    paddingHorizontal: 14,
    paddingBottom: 4,
  },
  entryPill: {
    maxWidth: '100%',
  },
  entryText: {
    flexShrink: 1,
    minWidth: 0,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
    marginBottom: spacing.xs,
  },
  headerText: {
    flex: 1,
    minWidth: 0,
  },
  detailBar: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
    marginBottom: spacing.xs,
  },
  detailStatus: {
    flex: 1,
    minWidth: 0,
  },
  list: {
    gap: spacing.sm,
    paddingBottom: spacing.xs,
  },
  morePill: {
    minWidth: 96,
  },
  empty: {
    alignItems: 'center',
    paddingVertical: spacing.lg,
  },
  emptyText: {
    textAlign: 'center',
    paddingVertical: spacing.lg,
  },
  report: {
    padding: spacing.md,
    gap: spacing.sm,
  },
  historyLine: {
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    gap: spacing.xs,
  },
  historyDivider: {
    borderTopWidth: colors.outlineWidth > 0 ? colors.outlineWidth : StyleSheet.hairlineWidth,
    borderTopColor: colors.outlineWidth > 0 ? colors.outline : colors.separator,
  },
  historyRole: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xxs,
  },
  historyLabel: {
    ...type.caption,
    color: colors.muted,
    fontWeight: '600',
  },
  composer: {
    flexDirection: 'row',
    alignItems: 'flex-end',
    gap: spacing.xs,
    paddingTop: spacing.sm,
  },
  composerInput: {
    flex: 1,
    minHeight: 48,
    maxHeight: 120,
    textAlignVertical: 'top',
  },
})
