import { Component, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Animated, Easing, FlatList, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native'
import Svg, { Defs, LinearGradient, Rect, Stop } from 'react-native-svg'
import { ChevronDown, ChevronLeft, ChevronRight, ListTree, X } from 'lucide-react-native'
import {
  percent, readDiscussion, readHistory, readReports, readTree, visibleTasks,
  type Measure, type TimelineTarget, type TimelineTask, type TimelineView,
} from '../../lib/harness-timeline'
import { getActiveLanguage, strings } from '../../locales/i18n'
import { SheetModal } from '../../ui/sheet'
import { radius, spacing, type as font, type ThemeColors } from '../../ui/theme'
import { useTheme } from '../../ui/theme-context'
import { useReduceMotion } from '../../ui/use-reduce-motion'
import { useThemedStyles } from '../../ui/use-themed-styles'

type Props = { view: TimelineView; compact: boolean }
type Report = ReturnType<typeof readReports>[number]
type Plan = ReturnType<typeof readTree>

// A failed experimental view must not unmount chat. Retry only on a replacement view.
export class TimelineDock extends Component<Props, { view: TimelineView; failed: boolean }> {
  override state = { view: this.props.view, failed: false }

  static getDerivedStateFromProps(props: Props, state: { view: TimelineView }) {
    return props.view === state.view ? null : { view: props.view, failed: false }
  }

  static getDerivedStateFromError() { return { failed: true } }

  override render() { return this.state.failed ? null : <Dock {...this.props} /> }
}

function phase(status: TimelineTask['status']) {
  if (!status) return strings.common.unknown
  return strings.sessionActivity[status === 'done' ? 'complete' : status]
}

function Meter({ measure, flow = false }: { measure: Measure; flow?: boolean }) {
  const { colors } = useTheme()
  const styles = useThemedStyles(createStyles)
  const reduceMotion = useReduceMotion()
  const progress = useRef(new Animated.Value(0)).current
  const gradientId = 'meter-flow-' + useId().replace(/:/g, '')
  const [trackSize, setTrackSize] = useState({ width: 0, height: 0 })
  // Progress stays in the selected accent's scale: done takes the strong stop and
  // active the mid 500 stop, solid colors two stops apart in one hue. Only blocked
  // keeps its warning semantics.
  const palette = { done: colors.progressDone ?? colors.primaryStrong ?? colors.primary, active: colors.progressActive ?? colors.primary, blocked: colors.warning, pending: colors.border }
  // Shimmer (upstream `.timeline-progress-highlight[data-flow]`): only the dock
  // card and tree overview opt in via `flow`, only while active with begun work,
  // and never under reduced motion. The sweep covers just the done+active prefix.
  const work = measure.done + measure.active
  const total = work + measure.blocked + measure.pending
  const prefixWidth = trackSize.width * (total > 0 ? Math.min(1, work / total) : 0)
  const playing = flow && measure.status === 'active' && work > 0 && !reduceMotion && prefixWidth > 0
  useEffect(() => {
    progress.setValue(0)
    if (!playing) return
    const anim = Animated.loop(Animated.timing(progress, {
      toValue: 1, duration: 3000, easing: Easing.linear, useNativeDriver: true, isInteraction: false,
    }))
    anim.start()
    return () => anim.stop()
  }, [playing, progress])
  const sweep = progress.interpolate({ inputRange: [0, 1], outputRange: [-prefixWidth, prefixWidth] })
  // CSS `linear-gradient(100deg, ...)` axis in user space: 0deg points up and
  // angles run clockwise, so the direction is (sin θ, -cos θ) with y down.
  const dirX = Math.sin(100 * Math.PI / 180)
  const dirY = -Math.cos(100 * Math.PI / 180)
  const axis = Math.abs(prefixWidth * dirX) + Math.abs(trackSize.height * dirY)
  return <View style={styles.track} accessible accessibilityRole="progressbar"
    onLayout={event => {
      const { width, height } = event.nativeEvent.layout
      if (width !== trackSize.width || height !== trackSize.height) setTrackSize({ width, height })
    }}
    accessibilityLabel={strings.timeline.progress} accessibilityValue={{ text: percent(measure.done) }}>
    {(['done', 'active', 'blocked', 'pending'] as const).map(key => measure[key] > 0
      ? <View key={key} style={{ flex: measure[key] * 100, backgroundColor: palette[key] }} /> : null)}
    {playing && <View pointerEvents="none" accessible={false} importantForAccessibility="no-hide-descendants"
      style={[styles.flow, { width: prefixWidth }]}>
      <Animated.View style={{ width: prefixWidth, height: trackSize.height, transform: [{ translateX: sweep }] }}>
        <Svg width={prefixWidth} height={trackSize.height}>
          <Defs>
            <LinearGradient id={gradientId} gradientUnits="userSpaceOnUse"
              x1={prefixWidth / 2 - dirX * axis / 2} y1={trackSize.height / 2 - dirY * axis / 2}
              x2={prefixWidth / 2 + dirX * axis / 2} y2={trackSize.height / 2 + dirY * axis / 2}>
              <Stop offset="0.15" stopColor={colors.background} stopOpacity={0} />
              <Stop offset="0.5" stopColor={colors.background} stopOpacity={0.35} />
              <Stop offset="0.85" stopColor={colors.background} stopOpacity={0} />
            </LinearGradient>
          </Defs>
          <Rect x={0} y={0} width={prefixWidth} height={trackSize.height} fill={`url(#${gradientId})`} />
        </Svg>
      </Animated.View>
    </View>}
  </View>
}

function Dock({ view, compact }: Props) {
  const { colors } = useTheme()
  const styles = useThemedStyles(createStyles)
  const [open, setOpen] = useState(false)
  const plan = useMemo(() => readTree(view.active), [view.active])
  const copy = strings.timeline
  const unavailable = !plan && view.trees.length === 1 && !!view.active && !view.reports?.length && !view.error
  const summary = [plan?.measure && percent(plan.measure.done), plan?.blocked && strings.sessionActivity.blocked,
    unavailable && copy.unavailable].filter(Boolean).join(' · ')
  return <>
    <Pressable accessibilityRole="button" disabled={!!unavailable} accessibilityState={{ disabled: !!unavailable }}
      style={({ pressed }) => [compact ? styles.pill : styles.card, pressed && styles.pressed]}
      onPress={() => setOpen(true)}>
      <View style={styles.line}>
        <ListTree size={compact ? 14 : 18} color={colors.muted} />
        <Text numberOfLines={1} style={compact ? styles.label : styles.name}>{compact ? copy.title : view.active?.title ?? copy.title}</Text>
        {!!summary && <Text style={[styles.caption, plan?.blocked && styles.warning]}>{summary}</Text>}
        {!compact && !unavailable && <ChevronRight size={16} color={colors.muted} />}
      </View>
      {!compact && plan?.measure && <Meter flow measure={plan.measure} />}
    </Pressable>
    <SheetModal visible={open} onClose={() => setOpen(false)} sheetStyle={styles.sheet}>
      {open && <Panel view={view} activePlan={plan} close={() => setOpen(false)} />}
    </SheetModal>
  </>
}

function Panel({ view, activePlan, close }: { view: TimelineView; activePlan: Plan; close: () => void }) {
  const { colors } = useTheme()
  const styles = useThemedStyles(createStyles)
  const copy = strings.timeline
  const [reportsTab, setReportsTab] = useState(!view.trees.length)
  const [treeId, setTreeId] = useState<string>()
  const [target, setTarget] = useState<TimelineTarget>()
  // A live selection by the agent must not displace a task being read.
  const selected = target?.kind === 'task' ? target.tree : treeId
  const tree = view.trees.find(t => t.id === selected) ?? view.active
  const plan = useMemo(() => tree === view.active ? activePlan : readTree(tree), [tree, view.active, activePlan])
  const reports = useMemo(() => reportsTab && view.reports ? readReports(view.reports) : [], [view.reports, reportsTab])
  const report = target?.kind === 'report' ? reports.find(r => r.id === target.report) : undefined
  const task = target?.kind === 'task' && target.tree === tree?.id ? plan?.tasks.get(target.task) : undefined
  const detail = target && (report || task)
  if (target && !detail) setTarget(undefined)
  if (treeId && !view.trees.some(item => item.id === treeId)) setTreeId(undefined)
  const back = () => setTarget(undefined)
  return <View style={styles.body}>
    <View style={styles.line}>
      {detail && <Pressable accessibilityRole="button" accessibilityLabel={strings.common.back} style={styles.icon} onPress={back}>
        <ChevronLeft size={22} color={colors.ink} />
      </Pressable>}
      <Text numberOfLines={1} style={styles.heading}>{task?.title ?? (report ? copy.reports : copy.title)}</Text>
      <Pressable accessibilityRole="button" accessibilityLabel={strings.common.close} style={styles.icon} onPress={close}>
        <X size={22} color={colors.ink} />
      </Pressable>
    </View>
    {target && detail
      ? <Details target={target} view={view} task={task} report={report} />
      : <>
        <View style={styles.tabs}>
          {[copy.tasks, copy.reports].map((label, index) => {
            const selected = reportsTab === (index === 1)
            return <Pressable accessibilityRole="tab" accessibilityState={{ selected }} key={label}
              style={[styles.tab, selected && styles.selected]} onPress={() => { back(); setReportsTab(index === 1) }}>
              <Text style={selected ? styles.tabTextSelected : styles.tabText}>{label}</Text>
            </Pressable>
          })}
        </View>
        {reportsTab
          ? <Reports rows={reports} view={view} select={setTarget} />
          : tree ? <Tasks key={tree.id} tree={tree} plan={plan} view={view} select={setTarget}
              choose={id => { back(); setTreeId(id) }} />
            : <Text style={styles.hint}>{copy.noTasks}</Text>}
      </>}
  </View>
}

type Selection = { view: TimelineView; select: (target: TimelineTarget) => void }

function Choices({ items, selected, choose, revealSelected = false }: {
  items: { id: string; title: string }[]; selected: string; choose: (id: string) => void; revealSelected?: boolean
}) {
  const styles = useThemedStyles(createStyles)
  const strip = useRef<ScrollView>(null)
  const [viewport, setViewport] = useState(0)
  const [content, setContent] = useState(0)
  const [center, setCenter] = useState<number>()
  useLayoutEffect(() => {
    if (!viewport || !content || center === undefined) return
    const x = Math.max(0, Math.min(center - viewport / 2, content - viewport))
    strip.current?.scrollTo({ x, animated: false })
  }, [center, viewport, content])
  if (items.length < 2) return null
  return <ScrollView ref={strip} horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.line}
    onLayout={revealSelected ? e => setViewport(e.nativeEvent.layout.width) : undefined}
    onContentSizeChange={revealSelected ? width => setContent(width) : undefined}>
    {items.map(item => <Pressable key={item.id} accessibilityRole="button"
      onLayout={revealSelected && item.id === selected ? e => {
        const { x, width } = e.nativeEvent.layout
        setCenter(x + width / 2)
      } : undefined}
      accessibilityState={{ selected: item.id === selected }} onPress={() => choose(item.id)}
      style={[styles.chip, item.id === selected && styles.chosen]}>
      <Text style={[styles.small, item.id === selected && styles.chosenText]} numberOfLines={2}>{item.title}</Text>
    </Pressable>)}
  </ScrollView>
}

function Tasks({ tree, plan, view, select, choose }: Selection & {
  tree: TimelineView['trees'][number]; plan: Plan; choose: (id: string) => void
}) {
  const { colors } = useTheme()
  const styles = useThemedStyles(createStyles)
  const [collapsed, setCollapsed] = useState(new Set<string>())
  const rows = useMemo(() => plan ? visibleTasks(plan.roots, collapsed) : [], [plan, collapsed])
  const toggle = (id: string) => setCollapsed(before => {
    const next = new Set(before)
    if (next.has(id)) next.delete(id)
    else next.add(id)
    return next
  })
  const discussion = useMemo(() => readDiscussion(view.annotations ?? [], { kind: 'tree', tree: tree.id }), [view.annotations, tree.id])
  return <FlatList data={rows} keyExtractor={item => item.id}
    ListHeaderComponent={<View style={styles.section}>
      {view.trees.length > 1 && <Choices items={view.trees} selected={tree.id} choose={choose} revealSelected />}
      <View style={styles.line}>
        <Text selectable selectionColor={colors.outlineWidth > 0 ? colors.selectionBg : undefined} style={styles.name}>{tree.title}</Text>
        {plan?.measure && <Text style={styles.bold}>{percent(plan.measure.done)}</Text>}
      </View>
      {plan?.measure && <Meter flow measure={plan.measure} />}
      {!!tree.description && <Text selectable selectionColor={colors.outlineWidth > 0 ? colors.selectionBg : undefined} style={styles.small}>{tree.description}</Text>}
    </View>}
    ListEmptyComponent={<Text style={styles.hint}>{plan ? strings.timeline.noTasks : strings.timeline.unavailable}</Text>}
    ListFooterComponent={discussion.length ? <Discussion notes={discussion} /> : null}
    renderItem={({ item }) => {
      const expanded = !collapsed.has(item.id)
      const Indicator = expanded ? ChevronDown : ChevronRight
      const status = [item.priority, phase(item.status), item.measure && percent(item.measure.done)].filter(Boolean).join(' · ')
      return <View style={[styles.row, { marginLeft: Math.min(item.depth, 5) * spacing.sm }]}>
        {item.children.length > 0 && <Pressable accessibilityRole="button" accessibilityState={{ expanded }}
          accessibilityLabel={item.title} onPress={() => toggle(item.id)} style={styles.icon}>
          <Indicator size={18} color={colors.muted} />
        </Pressable>}
        <Pressable accessibilityRole="button" style={styles.action}
          onPress={() => select({ kind: 'task', tree: tree.id, task: item.id })}>
          <View style={styles.grow}>
            <Text style={styles.bold}>{item.title}</Text>
            <Text style={[styles.caption, item.status === 'blocked' && styles.warning]}>{status}</Text>
            {!!item.note && <Text numberOfLines={2} style={styles.small}>{item.note}</Text>}
          </View>
          <ChevronRight size={16} color={colors.muted} />
        </Pressable>
      </View>
    }}
  />
}

function stamp(n: number) {
  return new Date(n).toLocaleString(getActiveLanguage(), { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })
}

function period(report: Report) {
  return ['L' + (report.level + 1), stamp(report.start) + ' – ' + stamp(report.end)].join(' · ')
}

function Reports({ rows, view, select }: Selection & { rows: Report[] }) {
  const { colors } = useTheme()
  const styles = useThemedStyles(createStyles)
  const copy = strings.timeline
  const [filter, setFilter] = useState('all')
  const levels = useMemo(() => Array.from(new Set(rows.map(r => r.level))).sort()
    .map(level => ({ id: String(level), title: 'L' + (level + 1) })), [rows])
  const selected = levels.some(l => l.id === filter) ? filter : 'all'
  const filtered = useMemo(() => selected === 'all' ? rows : rows.filter(r => String(r.level) === selected), [rows, selected])
  return <FlatList data={filtered} keyExtractor={item => item.id}
    ListHeaderComponent={<View style={styles.section}>
      {view.error && <Text style={styles.warning}>{copy.failed}</Text>}
      {levels.length > 1 && <Choices items={[{ id: 'all', title: copy.all }, ...levels]} selected={selected} choose={setFilter} />}
      {rows.length > 0 && rows.length !== view.reports?.length && <Text style={styles.hint}>{copy.unavailable}</Text>}
    </View>}
    ListEmptyComponent={<Text style={styles.hint}>{view.reports?.length === 0 ? copy.noReports : copy.unavailable}</Text>}
    renderItem={({ item }) => <Pressable accessibilityRole="button" style={styles.row}
      onPress={() => select({ kind: 'report', report: item.id })}>
      <View style={styles.entry}>
        <Text style={styles.caption}>{period(item)}</Text>
        <Text style={styles.bold} numberOfLines={3}>{item.progress.join(' ')}</Text>
        {!!item.userActions?.length && <Text style={styles.warning}>{copy.actions}</Text>}
      </View>
      <ChevronRight size={16} color={colors.muted} />
    </Pressable>}
  />
}

function Discussion({ notes }: { notes: ReturnType<typeof readDiscussion> }) {
  const { colors } = useTheme()
  const styles = useThemedStyles(createStyles)
  const copy = strings.timeline
  // A single note + reply can contain 8,000 characters. Keep the embedded
  // section bounded even when a plan has hundreds of long discussions.
  const pageSize = 8
  const pages = Array.from({ length: Math.ceil(notes.length / pageSize) }, (_, i) => ({
    id: String(i), title: (i * pageSize + 1) + '–' + Math.min(notes.length, (i + 1) * pageSize),
  }))
  const [page, setPage] = useState('0')
  const start = pages[Number(page)] ? Number(page) * pageSize : 0
  return <View style={styles.section}>
    <Text style={styles.bold}>{copy.discussion}</Text>
    <Choices items={pages} selected={String(start / pageSize)} choose={setPage} />
    {notes.slice(start, start + pageSize).map((note, index) => <View key={index} style={styles.section}>
      <Text style={styles.caption}>{stamp(note.at)}</Text>
      <Text selectable selectionColor={colors.outlineWidth > 0 ? colors.selectionBg : undefined} style={styles.small}>{note.text}</Text>
      {!!note.reply && <Text selectable selectionColor={colors.outlineWidth > 0 ? colors.selectionBg : undefined} style={styles.small}>{copy.reply} · {note.reply}</Text>}
    </View>)}
  </View>
}

function Details({ target, task, report, view }: {
  target: TimelineTarget; task?: TimelineTask; report?: Report; view: TimelineView
}) {
  const { colors } = useTheme()
  const styles = useThemedStyles(createStyles)
  const copy = strings.timeline
  const history = useMemo(() => readHistory(task?.history ?? []), [task])
  const discussion = useMemo(() => readDiscussion(view.annotations ?? [], target), [view.annotations, target])
  const groups = report && [
    { title: copy.progress, items: report.progress },
    { title: copy.uncertainties, items: report.uncertainties },
    { title: copy.actions, items: report.userActions },
  ]
  return <FlatList data={history} keyExtractor={(_, index) => String(index)}
    ListHeaderComponent={<View style={styles.section}>
      {task && <>
        <Text selectable selectionColor={colors.outlineWidth > 0 ? colors.selectionBg : undefined} style={styles.bold}>{task.title}</Text>
        <Text style={styles.caption}>{[task.priority, phase(task.status), task.measure && percent(task.measure.done),
          task.steps?.join('/')].filter(Boolean).join(' · ')}</Text>
        {task.measure && <Meter measure={task.measure} />}
        {[task.description, task.note, task.details].map((line, index) => line
          ? <Text key={index} selectable selectionColor={colors.outlineWidth > 0 ? colors.selectionBg : undefined} style={styles.small}>{line}</Text> : null)}
      </>}
      {report && <Text style={styles.caption}>{period(report)}</Text>}
      {groups?.map(group => group.items?.length === 0 ? null : <View style={styles.section} key={group.title}>
        <Text style={styles.bold}>{group.title}</Text>
        {group.items?.map((line, index) => <Text key={index} selectable selectionColor={colors.outlineWidth > 0 ? colors.selectionBg : undefined} style={styles.small}>{line}</Text>)
          ?? <Text style={styles.hint}>{copy.unavailable}</Text>}
      </View>)}
      {!!discussion.length && <Discussion notes={discussion} />}
      {(!view.annotations || (task && !task.history)) && <Text style={styles.hint}>{copy.unavailable}</Text>}
      {!!history.length && <Text style={styles.bold}>{copy.history}</Text>}
    </View>}
    renderItem={({ item }) => <View style={styles.section}>
      <Text style={styles.caption}>{[stamp(item.at), item.progress, phase(item.status)].filter(Boolean).join(' · ')}</Text>
      <Text selectable selectionColor={colors.outlineWidth > 0 ? colors.selectionBg : undefined} style={styles.small}>{[item.title, item.note, item.details].filter(Boolean).join(' · ')}</Text>
    </View>}
  />
}

const createStyles = (colors: ThemeColors) => StyleSheet.create({
  line: { flexDirection: 'row', alignItems: 'center', gap: spacing.xs },
  grow: { flex: 1, gap: spacing.xxs },
  pill: { backgroundColor: colors.surfaceMuted ?? colors.card, paddingHorizontal: spacing.sm,
    paddingVertical: 5, borderRadius: radius.pill, minHeight: 32, justifyContent: 'center',
    borderColor: colors.outlineWidth > 0 ? colors.outline : colors.separator, borderWidth: colors.outlineWidth > 0 ? colors.outlineWidth : StyleSheet.hairlineWidth },
  card: { backgroundColor: colors.card, borderRadius: radius.lg, borderWidth: colors.outlineWidth, borderColor: colors.outline, padding: spacing.sm, gap: spacing.xs },
  label: { ...font.caption, color: colors.ink, fontWeight: '600' },
  pressed: { opacity: colors.outlineWidth > 0 ? 0.92 : 0.65 },
  body: { flex: 1, gap: spacing.xs },
  sheet: { height: '82%' },
  heading: { ...font.heading, flex: 1, color: colors.ink },
  name: { ...font.bodyStrong, flex: 1, color: colors.ink },
  warning: { ...font.small, color: colors.warning },
  small: { ...font.small, color: colors.ink },
  bold: { ...font.smallStrong, color: colors.ink },
  hint: { ...font.small, color: colors.muted, textAlign: 'center', paddingVertical: spacing.md },
  caption: { ...font.caption, color: colors.muted, fontVariant: ['tabular-nums'] },
  track: { height: 6, borderRadius: radius.pill, overflow: 'hidden', backgroundColor: colors.border, flexDirection: 'row' },
  flow: { position: 'absolute', left: 0, top: 0, bottom: 0, overflow: 'hidden' },
  icon: { width: 44, minHeight: 44, alignItems: 'center', justifyContent: 'center' },
  row: { flexDirection: 'row', alignItems: 'center', borderTopWidth: colors.outlineWidth > 0 ? colors.outlineWidth : StyleSheet.hairlineWidth, borderTopColor: colors.outlineWidth > 0 ? colors.outline : colors.separator },
  action: { flex: 1, flexDirection: 'row', alignItems: 'center', paddingVertical: spacing.sm, gap: spacing.xs },
  entry: { flex: 1, gap: spacing.xs, paddingVertical: spacing.sm },
  tabs: { flexDirection: 'row', backgroundColor: colors.surfaceStrong, padding: spacing.xxs, borderRadius: radius.md },
  tab: { flex: 1, minHeight: 40, alignItems: 'center', justifyContent: 'center', borderRadius: radius.sm },
  selected: { backgroundColor: colors.surface },
  tabText: { ...font.small, color: colors.muted },
  tabTextSelected: { ...font.smallStrong, color: colors.primary },
  section: { gap: spacing.xs, paddingVertical: spacing.xs },
  chip: { maxWidth: 220, borderRadius: radius.md, justifyContent: 'center', paddingHorizontal: spacing.sm, minHeight: 44 },
  chosen: { backgroundColor: colors.primarySoft },
  chosenText: { color: colors.primaryStrong ?? colors.primary, fontWeight: '600' },
})
