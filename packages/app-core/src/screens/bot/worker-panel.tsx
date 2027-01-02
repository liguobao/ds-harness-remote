import { useEffect, useRef, useState } from 'react'
import { Pressable, ScrollView, Text, View } from 'react-native'
import { ChevronLeft, Layers, X } from 'lucide-react-native'
import { strings as s } from '../../locales/i18n'
import { object, objects, text, type BotEntry, type BotObject, type BotRemoteClient, type BotRoom, type BotState } from '../../services/bot-catalog'
import { appendWorkerPage, type WorkerHistoryPage, workerRows, workerTarget, workerOrder, type Worker, type WorkerOwner } from '../../services/bot-workers'
import { useBotTeamStore } from '../../state/bot-store'
import { Button, IconButton } from '../../ui/components'
import { SheetModal } from '../../ui/sheet'
import { ThemedTextInput } from '../../ui/themed-text-input'
import { useThemedStyles } from '../../ui/use-themed-styles'
import { useResponsiveLayout } from '../../ui/responsive'
import { createBotStyles } from './styles'
import type { BotPerform } from './editor'
import { WorkerSettings } from './worker-settings'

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
    default: return row.status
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
  const owner: WorkerOwner | undefined = room ? { roomId: room.id } : bot ? { botId: bot.id } : undefined
  if (!owner || !state.workerRoutes) return null
  const rows = workerRows(owner, (room ?? bot)?.workers, room?.members)
  if (!rows.length && (room || bot?.engine)) return null
  const active = rows.filter(row => ['starting', 'running', 'queued', 'stopping'].includes(row.status))
  const waiting = rows.find(row => state.approvals.some(entry => entry.workerId === row.id)
    || (['blocked', 'needs_input'].includes(row.status) && object(row.report).askRouter !== true))
  const label = waiting ? 'Worker · ' + workerStatus(waiting, state)
    : active.length ? 'Worker · ' + active.length + ' · ' + workerStatus(active[0]!, state)
    : rows.length ? 'Worker · ' + rows.length : s.bots.workMode + ' · ' + (bot?.workMode === 'router' ? 'Router' : 'Direct')
  return <>
    <Pressable accessibilityRole="button" style={[styles.row, { paddingHorizontal: 16, paddingVertical: 8 }]}
      onPress={() => setOpen(true)}>
      <Layers size={16} color={styles.muted.color} />
      <Text style={[styles.body, styles.grow]} numberOfLines={1}>{label}</Text>
    </Pressable>
    <SheetModal visible={open} onClose={() => setOpen(false)} avoidKeyboard>
      {open && <WorkerBody key={scope} {...props} owner={owner} rows={rows} close={() => setOpen(false)} />}
    </SheetModal>
  </>
}

function WorkerBody({ bot, room, state, disabled, client, perform, owner, rows, close }: WorkerProps & {
  owner: WorkerOwner; rows: Worker[]; close: () => void
}) {
  const styles = useThemedStyles(createBotStyles)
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
      setHistory(appendWorkerPage(all, workerRows(owner, page, room?.members)))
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
  return <View style={[styles.field, { maxHeight: sheetMaxHeight * 0.85 }]}>
    <View style={styles.row}>
      {!!detail && <IconButton icon={ChevronLeft} label={s.common.back} onPress={back} />}
      <Text style={[styles.body, styles.grow]} numberOfLines={1}>
        {text(worker?.title) || (creating ? s.bots.newWorker : settings ? s.bots.workMode : 'Worker · ' + (room ?? bot)?.name)}
      </Text>
      <IconButton icon={X} label={s.common.close} onPress={close} />
    </View>
    {!!(error || actionError) && <Text style={styles.error}>{error || actionError}</Text>}
    <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={styles.field}>
      {!detail && <>
        {bot && !room && !bot.engine && <Button label={s.bots.workMode} variant="secondary" onPress={() => setSettings(true)} />}
        {bot?.workMode === 'router' && !room && <Button label={s.bots.newWorker} disabled={disabled} onPress={() => setCreating(true)} />}
        {all.map(row => <Pressable accessibilityRole="button" key={row.id} style={styles.card} onPress={() => setSelected(row)}>
          <Text style={styles.body} numberOfLines={2}>{text(row.title) || row.id}</Text>
          <Text style={styles.muted} numberOfLines={2}>{workerStatus(row, state)} · {text(row.model)}</Text>
        </Pressable>)}
        {cursor && <Button label={s.bots.olderWorkers} loading={loading} disabled={loading} variant="secondary" onPress={() => void more(cursor)} />}
      </>}
      {settings && bot && <WorkerSettings state={state} bot={bot} disabled={disabled} perform={perform} />}
      {worker && <WorkerHistory worker={worker} client={client} state={state} refresh={refresh} onRefresh={() => setRefresh(value => value + 1)} />}
      {worker && ['starting', 'queued', 'running', 'blocked', 'needs_input'].includes(worker.status) &&
        <Button label={s.bots.stop} variant="danger" disabled={disabled} onPress={() => void perform('worker-stop', {
          ...workerTarget(worker), revision: worker.revision,
        })} />}
    </ScrollView>
    {(creating || (worker && worker.status !== 'stopping' && router?.workMode === 'router')) && <>
      <ThemedTextInput style={styles.input} multiline value={draft} onChangeText={setDraft}
        editable={!disabled} placeholder={creating ? s.bots.workerGoal : s.bots.instructions} />
      <Button label={creating ? s.bots.create : s.bots.send} disabled={disabled || !draft.trim()} onPress={() => void send()} />
    </>}
  </View>
}

function WorkerHistory({ worker, client, state, refresh, onRefresh }: {
  worker: Worker; client: BotRemoteClient; state: BotState; refresh: number; onRefresh: () => void
}) {
  const styles = useThemedStyles(createBotStyles)
  const [lines, setLines] = useState<BotObject[]>([])
  const [error, setError] = useState('')
  const { id, botId, roomId, revision, status, updatedAt } = worker
  useEffect(() => {
    const control = new AbortController()
    setError('')
    void client.call('worker-inspect', { botId, workerId: id, ...(roomId ? { roomId } : {}) }, control.signal)
      .then(result => {
        if (!control.signal.aborted) setLines(objects(result))
      }).catch(reason => {
        if (!control.signal.aborted) setError(reason instanceof Error ? reason.message : s.bots.unavailable)
      })
    return () => control.abort()
  }, [client, id, botId, roomId, revision, status, updatedAt, refresh])
  const report = object(worker.report)
  return <>
    <Text style={styles.muted}>{workerStatus(worker, state)} · {text(worker.model)}</Text>
    {[report.summary, report.gap, report.artifacts, report.verification].map((part, i) =>
      text(part) ? <Text key={i} selectable style={styles.body}>{text(part)}</Text> : null)}
    <Button variant="secondary" label={s.bots.refresh} onPress={onRefresh} />
    {!!error && <Text style={styles.error}>{error}</Text>}
    {lines.map((line, i) => <View key={i} style={styles.card}>
      <Text style={styles.muted}>{text(line.role)}</Text>
      <Text selectable style={styles.body}>{text(line.text) || text(line.note)}</Text>
    </View>)}
  </>
}
