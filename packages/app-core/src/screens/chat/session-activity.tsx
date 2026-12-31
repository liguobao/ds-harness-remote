import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Modal, Pressable, ScrollView, StyleSheet, Text, useWindowDimensions, View } from 'react-native'
import { ChevronDown, ChevronUp, Flag, Layers, PauseCircle, Users, X } from 'lucide-react-native'
import type { RemoteGatewayStream } from '@ds-harness-remote/client-core'
import type { BackgroundJob } from '../../services/session-tools'
import type { RemoteSession, TeamMemberSnapshot, TeamTaskSnapshot } from '../../types'
import { IconChecklistOutline, IconJobOutline } from '../../ui/dsh-icons'
import { requireSessionTools, useAppStore } from '../../state/store'
import { strings } from '../../locales/i18n'
import { radius, spacing, type as typography, type ActivityDockMode, type ThemeColors } from '../../ui/theme'
import { continuousRadius, monoFontFamily } from '../../ui/platform-style'
import { SheetModal } from '../../ui/sheet'
import { useTheme } from '../../ui/theme-context'
import { useThemedStyles } from '../../ui/use-themed-styles'
import { formatTaskProgress, TaskProgressChecklist, TaskStatusGlyph } from './task-progress-checklist'
import { BackgroundJobsCard, JobStatusGlyph, formatJobStats } from './background-jobs-card'
import { AgentStatusGlyph, AgentTeamCard, SubagentsCard, formatSubagentStats, formatTeamStats } from './agents'
import { readTimeline, type TimelineView } from '../../lib/harness-timeline'
import { TimelineDock } from './timeline-dock'
import { CodexGoalControls } from './codex-goal-controls'

const EMPTY_JOBS: BackgroundJob[] = []

type ActivitySection = 'todos' | 'goal' | 'jobs' | 'subagents' | 'team'
type GoalRecord = Record<string, unknown> & { objective: string }
type ActivityStyles = ReturnType<typeof createStyles>
type SessionActivityCopy = typeof strings.sessionActivity
type PhaseCopyKey =
  | 'complete'
  | 'usageLimited'
  | 'budgetLimited'
  | 'paused'
  | 'blocked'
  | 'failed'
  | 'killed'
  | 'stopping'
  | 'pending'

const PHASE_COPY_KEYS = new Map<string, PhaseCopyKey>([
  ['complete', 'complete'],
  ['completed', 'complete'],
  ['usageLimited', 'usageLimited'],
  ['budgetLimited', 'budgetLimited'],
  ['paused', 'paused'],
  ['blocked', 'blocked'],
  ['failed', 'failed'],
  ['killed', 'killed'],
  ['stopping', 'stopping'],
  ['pending', 'pending'],
])

const INACTIVE_HARNESS_GOAL_PHASES = new Set(['complete', 'completed', 'paused', 'killed', 'failed'])

const record = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)
export type Todo = { content: string; status: 'pending' | 'in_progress' | 'completed' }

export function todosFrom(value: unknown): Todo[] {
  return Array.isArray(value) ? value.filter((item): item is Todo => record(item) && typeof item.content === 'string'
    && ['pending', 'in_progress', 'completed'].includes(String(item.status))) : []
}

export function jobsFrom(value: unknown, sessionId: string): BackgroundJob[] {
  return Array.isArray(value) ? value.filter((item): item is BackgroundJob => record(item)
    && typeof item.id === 'string' && typeof item.label === 'string'
    && (item.owner === undefined || item.owner === sessionId)
    && ['running', 'stopping', 'completed', 'killed', 'failed'].includes(String(item.status)))
    .sort((a, b) => Number(b.status === 'running' || b.status === 'stopping') - Number(a.status === 'running' || a.status === 'stopping')
      || (typeof b.startedAt === 'number' ? b.startedAt : 0) - (typeof a.startedAt === 'number' ? a.startedAt : 0)) : []
}

function resolvePhaseLabel(value: unknown, copy: SessionActivityCopy): string {
  const key = typeof value === 'string' ? PHASE_COPY_KEYS.get(value) : undefined
  return key ? copy[key] : copy.active
}

function isGoalSectionActive(goal: GoalRecord | undefined, backend: RemoteSession['backend']): boolean {
  if (!goal) return false
  if (backend === 'codex') return goal.phase === 'active'
  return !INACTIVE_HARNESS_GOAL_PHASES.has(String(goal.phase ?? ''))
}

function resolveOpenModal(
  effectiveMode: ActivityDockMode,
  activeModal: ActivitySection | undefined,
  visible: Record<ActivitySection, boolean>,
): ActivitySection | undefined {
  if (effectiveMode !== 'compact' || !activeModal) return undefined
  return visible[activeModal] ? activeModal : undefined
}

export interface SessionJobsStreamState {
  jobs: BackgroundJob[]
  jobError: boolean
  jobsLoading: boolean
  refreshing: boolean
  refreshJobs: () => void
}

export function useSessionJobsStream(
  sessionId: string,
  connectionGeneration = 0,
  initialJobs?: BackgroundJob[],
  backend?: RemoteSession['backend'],
): SessionJobsStreamState {
  const scopeKey = `${sessionId}:${connectionGeneration}`
  const initialJobsRef = useRef(initialJobs)
  initialJobsRef.current = initialJobs

  const [jobsState, setJobsState] = useState<{
    scope: string
    jobs: BackgroundJob[]
    error: boolean
    loading: boolean
  }>(() => ({
    scope: scopeKey,
    jobs: initialJobs ?? EMPTY_JOBS,
    error: false,
    loading: initialJobs === undefined,
  }))
  const [attempt, setAttempt] = useState(0)
  const [refreshing, setRefreshing] = useState(false)

  useEffect(() => {
    // Codex goals and child threads share the dock, but have no Harness jobs.
    if (backend === 'codex') return
    const controller = new AbortController()
    let stream: RemoteGatewayStream | undefined
    let closed = false
    const closeStream = () => {
      if (closed || !stream?.close) return
      closed = true
      return stream.close().catch(() => {})
    }
    const seedJobs = initialJobsRef.current
    setJobsState(prev => (
      prev.scope === scopeKey
        && prev.error === false
        && prev.loading === (seedJobs === undefined)
        && (seedJobs !== undefined ? prev.jobs === seedJobs : prev.jobs.length === 0)
        ? prev
        : { scope: scopeKey, jobs: seedJobs ?? EMPTY_JOBS, error: false, loading: seedJobs === undefined }
    ))
    void (async () => {
      try {
        const tools = requireSessionTools(sessionId)
        if (!tools.watchJobs) {
          setJobsState(prev => (prev.scope === scopeKey ? { ...prev, loading: false } : prev))
          setRefreshing(false)
          return
        }
        stream = await tools.watchJobs(sessionId, controller.signal)
        if (controller.signal.aborted) return
        for await (const frame of stream) {
          if (controller.signal.aborted) return
          if (!record(frame) || frame.type !== 'rows' || !Array.isArray(frame.jobs)) throw new Error('Invalid job roster')
          setJobsState({ scope: scopeKey, jobs: jobsFrom(frame.jobs, sessionId), error: false, loading: false })
        }
        if (!controller.signal.aborted) {
          setJobsState(prev => (prev.scope === scopeKey ? { ...prev, error: true } : prev))
        }
      } catch {
        if (!controller.signal.aborted) {
          setJobsState(prev => (prev.scope === scopeKey ? { ...prev, error: true } : prev))
        }
      } finally {
        if (!controller.signal.aborted) {
          setJobsState(prev => (prev.scope === scopeKey ? { ...prev, loading: false } : prev))
          setRefreshing(false)
        }
        await closeStream()
      }
    })()
    return () => {
      controller.abort()
      void closeStream()
    }
  }, [backend, sessionId, scopeKey, attempt])

  const refreshJobs = useCallback(() => {
    setRefreshing(true)
    setAttempt(value => value + 1)
  }, [])

  const jobs = jobsState.scope === scopeKey ? jobsState.jobs : (initialJobs ?? EMPTY_JOBS)
  const jobError = jobsState.scope === scopeKey ? jobsState.error : false
  const jobsLoading = backend !== 'codex' && (jobsState.scope === scopeKey ? jobsState.loading : initialJobs === undefined)

  return { jobs, jobError, jobsLoading, refreshing, refreshJobs }
}

export interface SessionActivityDockProps {
  session: RemoteSession
  connectionGeneration?: number
  childSessions?: RemoteSession[]
  teamState?: {
    members: TeamMemberSnapshot[]
    tasks: TeamTaskSnapshot[]
  }
  sessions?: RemoteSession[]
  onOpenSession?: (session: RemoteSession) => void
  mode?: ActivityDockMode
  initialJobs?: BackgroundJob[]
}

/** Current Host projections only. No inferred goals or locally persisted task state. */
export function SessionActivityDock({
  session,
  connectionGeneration = 0,
  childSessions,
  teamState,
  sessions,
  onOpenSession,
  mode,
  initialJobs,
}: SessionActivityDockProps) {
  const { colors } = useTheme()
  const styles = useThemedStyles(createStyles)
  const copy = strings.sessionActivity
  const storeMode = useAppStore(state => state.activityDockMode)
  const effectiveMode: ActivityDockMode = mode ?? storeMode ?? 'compact'
  const values = session.projections?.values
  const todos = useMemo(() => todosFrom(values?.todos), [values?.todos])
  const projection = record(values?.goal) ? values.goal : undefined
  const goal: GoalRecord | undefined = record(projection?.goal) && typeof projection.goal.objective === 'string'
    ? projection.goal as GoalRecord
    : undefined
  const scopeKey = `${session.sessionId}:${connectionGeneration}`
  const panelScopeKey = `${scopeKey}:${effectiveMode}`
  const timelineValue = useAppStore(state => (session.backend ?? 'harness') === 'harness'
    && state.harnessTimeline?.sessionId === session.sessionId ? state.harnessTimeline.value : undefined)
  const timeline = useMemo(() => readTimeline(timelineValue), [timelineValue])
  const [expandedState, setExpandedState] = useState<{
    scope: string
    section: ActivitySection | undefined
  }>({ scope: panelScopeKey, section: undefined })
  const expanded = expandedState.scope === panelScopeKey ? expandedState.section : undefined
  const toggle = (section: ActivitySection) =>
    setExpandedState(current => ({
      scope: panelScopeKey,
      section: current.scope === panelScopeKey && current.section === section ? undefined : section,
    }))
  const [activeModalState, setActiveModalState] = useState<{
    scope: string
    section: ActivitySection | undefined
  }>({ scope: panelScopeKey, section: undefined })
  const activeModal = activeModalState.scope === panelScopeKey ? activeModalState.section : undefined
  const setActiveModal = (section: ActivitySection | undefined) =>
    setActiveModalState({ scope: panelScopeKey, section })
  const { height } = useWindowDimensions()
  const detailsHeight = Math.min(180, height * 0.24)
  const modalDetailsHeight = Math.min(380, height * 0.52)
  const { jobs, jobError, jobsLoading, refreshing, refreshJobs } = useSessionJobsStream(
    session.sessionId,
    connectionGeneration,
    initialJobs,
    session.backend,
  )

  const hasTodos = todos.length > 0
  const hasGoal = goal !== undefined
  const hasJobs = jobs.length > 0
  const hasSubagents = Boolean(childSessions && childSessions.length > 0)
  const hasTeam = Boolean(teamState !== undefined && teamState.members && teamState.members.length > 0)

  const todoStats = useMemo(() => formatTaskProgress(todos), [todos])
  const jobStats = useMemo(() => formatJobStats(jobs), [jobs])
  const subagentStats = useMemo(() => formatSubagentStats(childSessions ?? []), [childSessions])
  const teamStats = useMemo(
    () => formatTeamStats(teamState?.members ?? [], sessions ?? []),
    [teamState?.members, sessions],
  )
  const hasRunningTeamMember = useMemo(
    () => (teamState?.members ?? []).some(member => sessions?.find(s => s.sessionId === member.id)?.running === true),
    [teamState?.members, sessions],
  )

  const openModal = resolveOpenModal(effectiveMode, activeModal, {
    todos: hasTodos,
    goal: hasGoal,
    jobs: hasJobs,
    subagents: hasSubagents,
    team: hasTeam,
  })

  const todosTitle = copy.taskChecklist || copy.todos
  const jobsTitle = copy.backgroundJobs || copy.jobs
  const subagentsTitle = copy.subagents || strings.chat.subagentsTitle(subagentStats.totalCount).split(' · ')[0] || ''
  const teamTitle = copy.team || strings.chat.teamTitle(teamStats.totalCount).split(' · ')[0] || ''
  const phaseLabel = resolvePhaseLabel(goal?.phase, copy)

  return <View style={styles.dock}>
    {effectiveMode === 'cards' && timeline && <TimelineDock key={panelScopeKey} view={timeline} compact={false} />}
    {effectiveMode !== 'compact' && hasTodos && (
      <TaskProgressChecklist
        todos={todos}
        expanded={expanded === 'todos'}
        onToggle={() => toggle('todos')}
        maxHeight={detailsHeight}
      />
    )}
    {effectiveMode !== 'compact' && goal && (
      <GoalDisclosure
        goal={goal}
        projection={projection}
        phaseLabel={phaseLabel}
        backend={session.backend}
        sessionId={session.sessionId}
        panelScopeKey={panelScopeKey}
        open={expanded === 'goal'}
        onToggle={() => toggle('goal')}
        detailsHeight={detailsHeight}
        copy={copy}
        colors={colors}
        styles={styles}
      />
    )}

    {effectiveMode === 'compact' && session.backend === 'codex' && goal && (
      <CompactCodexGoalRow
        goal={goal}
        phaseLabel={phaseLabel}
        sessionId={session.sessionId}
        panelScopeKey={panelScopeKey}
        onOpenGoal={() => setActiveModal('goal')}
        copy={copy}
        colors={colors}
        styles={styles}
      />
    )}

    {effectiveMode === 'compact' && (
      <CompactPillBar
        panelScopeKey={panelScopeKey}
        timeline={timeline}
        hasTodos={hasTodos}
        hasGoal={hasGoal && session.backend !== 'codex'}
        goal={goal}
        phaseLabel={phaseLabel}
        hasJobs={hasJobs}
        hasSubagents={hasSubagents}
        hasTeam={hasTeam}
        todosTitle={todosTitle}
        jobsTitle={jobsTitle}
        subagentsTitle={subagentsTitle}
        teamTitle={teamTitle}
        todoStats={todoStats}
        jobStats={jobStats}
        subagentStats={subagentStats}
        teamStats={teamStats}
        isGoalActive={isGoalSectionActive(goal, session.backend)}
        teamActiveGlyphStatus={hasRunningTeamMember ? 'running' : 'provisioning'}
        onSelectModal={setActiveModal}
        copy={copy}
        colors={colors}
        styles={styles}
      />
    )}

    {effectiveMode === 'cards' && (
      <ExpandedCardsSection
        sessionId={session.sessionId}
        jobs={jobs}
        jobsLoading={jobsLoading}
        jobError={jobError}
        hasJobs={hasJobs}
        refreshing={refreshing}
        onRefreshJobs={refreshJobs}
        childSessions={childSessions}
        hasSubagents={hasSubagents}
        teamState={teamState}
        hasTeam={hasTeam}
        sessions={sessions}
        expanded={expanded}
        onToggle={toggle}
        onOpenSession={onOpenSession}
        detailsHeight={detailsHeight}
      />
    )}

    <ActivitySheetModal
      openModal={openModal}
      onClose={() => setActiveModal(undefined)}
      todos={todos}
      todosTitle={todosTitle}
      goal={goal}
      projection={projection}
      phaseLabel={phaseLabel}
      backend={session.backend}
      sessionId={session.sessionId}
      panelScopeKey={panelScopeKey}
      modalDetailsHeight={modalDetailsHeight}
      copy={copy}
      colors={colors}
      styles={styles}
    />

    <ActivityCardModal
      openModal={openModal}
      onClose={() => setActiveModal(undefined)}
      sessionId={session.sessionId}
      jobs={jobs}
      jobsLoading={jobsLoading}
      jobError={jobError}
      refreshing={refreshing}
      onRefreshJobs={refreshJobs}
      childSessions={childSessions}
      teamState={teamState}
      sessions={sessions}
      onOpenSession={onOpenSession}
      modalDetailsHeight={modalDetailsHeight}
      styles={styles}
    />
  </View>
}

function ActivityPill({
  accessibilityLabel,
  onPress,
  active,
  icon,
  title,
  badge,
  testID,
  badgeTestID,
  styles,
}: {
  accessibilityLabel: string
  onPress: () => void
  active: boolean
  icon: ReactNode
  title: string
  badge: string
  testID: string
  badgeTestID: string
  styles: ActivityStyles
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      onPress={onPress}
      style={({ pressed }) => [
        styles.pill,
        active && styles.pillActive,
        pressed && styles.pressed,
      ]}
      testID={testID}
    >
      {icon}
      <Text style={[styles.pillText, active && styles.pillTextActive]} numberOfLines={1}>
        {title}
      </Text>
      <Text style={[styles.pillBadge, active && styles.pillBadgeActive]} testID={badgeTestID}>
        {badge}
      </Text>
    </Pressable>
  )
}

function GoalDisclosure({
  goal,
  projection,
  phaseLabel,
  backend,
  sessionId,
  panelScopeKey,
  open,
  onToggle,
  detailsHeight,
  copy,
  colors,
  styles,
}: {
  goal: GoalRecord
  projection: Record<string, unknown> | undefined
  phaseLabel: string
  backend: RemoteSession['backend']
  sessionId: string
  panelScopeKey: string
  open: boolean
  onToggle: () => void
  detailsHeight: number
  copy: SessionActivityCopy
  colors: ThemeColors
  styles: ActivityStyles
}) {
  const selectionColor = colors.outlineWidth > 0 ? colors.selectionBg : undefined
  const roundsSuffix = typeof projection?.roundsStarted === 'number' && typeof goal.maxGoalRounds === 'number'
    ? ` · ${projection.roundsStarted}/${goal.maxGoalRounds}`
    : ''
  const blockedMessage = record(goal.blockedReason) && typeof goal.blockedReason.message === 'string'
    ? goal.blockedReason.message
    : undefined

  return (
    <Disclosure
      title={`${copy.goal} · ${goal.objective}`}
      trailing={<Text style={styles.status}>{phaseLabel}</Text>}
      icon={goal.phase === 'paused' ? <PauseCircle size={18} color={colors.muted} /> : <Flag size={18} color={colors.muted} />}
      open={open}
      onPress={onToggle}
    >
      <ScrollView style={[styles.details, { maxHeight: detailsHeight }]} nestedScrollEnabled keyboardShouldPersistTaps="handled">
        <Text selectable selectionColor={selectionColor} style={styles.detailText}>{String(goal.objective)}</Text>
        <Text style={styles.muted}>{phaseLabel}{roundsSuffix}</Text>
        {blockedMessage && <Text selectable selectionColor={selectionColor} style={styles.detailText}>{blockedMessage}</Text>}
        {backend === 'codex' && (
          <CodexGoalControls
            key={panelScopeKey}
            sessionId={sessionId}
            objective={String(goal.objective)}
            status={String(goal.phase)}
          />
        )}
      </ScrollView>
    </Disclosure>
  )
}

function CompactCodexGoalRow({
  goal,
  phaseLabel,
  sessionId,
  panelScopeKey,
  onOpenGoal,
  copy,
  colors,
  styles,
}: {
  goal: GoalRecord
  phaseLabel: string
  sessionId: string
  panelScopeKey: string
  onOpenGoal: () => void
  copy: SessionActivityCopy
  colors: ThemeColors
  styles: ActivityStyles
}) {
  return (
    <View style={styles.goalRow}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${copy.goal} · ${phaseLabel} · ${String(goal.objective)}`}
        onPress={onOpenGoal}
        style={({ pressed }) => [styles.goalLabel, pressed && styles.pressed]}
        testID="activity-pill-goal"
      >
        <Flag size={16} color={colors.muted} />
        <Text style={styles.goalStatus} numberOfLines={1} testID="activity-pill-goal-badge">
          {phaseLabel}
        </Text>
        <Text style={styles.goalSummary} numberOfLines={1}>{String(goal.objective)}</Text>
      </Pressable>
      <CodexGoalControls
        key={panelScopeKey}
        sessionId={sessionId}
        objective={String(goal.objective)}
        status={String(goal.phase)}
        onEdit={onOpenGoal}
      />
    </View>
  )
}

function CompactPillBar({
  panelScopeKey,
  timeline,
  hasTodos,
  hasGoal,
  goal,
  phaseLabel,
  hasJobs,
  hasSubagents,
  hasTeam,
  todosTitle,
  jobsTitle,
  subagentsTitle,
  teamTitle,
  todoStats,
  jobStats,
  subagentStats,
  teamStats,
  isGoalActive,
  teamActiveGlyphStatus,
  onSelectModal,
  copy,
  colors,
  styles,
}: {
  panelScopeKey: string
  timeline: TimelineView | undefined
  hasTodos: boolean
  hasGoal: boolean
  goal: GoalRecord | undefined
  phaseLabel: string
  hasJobs: boolean
  hasSubagents: boolean
  hasTeam: boolean
  todosTitle: string
  jobsTitle: string
  subagentsTitle: string
  teamTitle: string
  todoStats: ReturnType<typeof formatTaskProgress>
  jobStats: ReturnType<typeof formatJobStats>
  subagentStats: ReturnType<typeof formatSubagentStats>
  teamStats: ReturnType<typeof formatTeamStats>
  isGoalActive: boolean
  teamActiveGlyphStatus: 'running' | 'provisioning'
  onSelectModal: (section: ActivitySection) => void
  copy: SessionActivityCopy
  colors: ThemeColors
  styles: ActivityStyles
}) {
  if (!timeline && !hasTodos && !hasGoal && !hasJobs && !hasSubagents && !hasTeam) {
    return null
  }
  const isTodosActive = todoStats.activeItem !== null
  const isJobsActive = jobStats.runningCount > 0
  const isSubagentsActive = subagentStats.runningCount > 0
  const isTeamActive = teamStats.activeCount > 0

  return (
    <ScrollView
      horizontal
      showsHorizontalScrollIndicator={false}
      style={styles.pillBarScroll}
      contentContainerStyle={styles.pillBar}
      keyboardShouldPersistTaps="handled"
      testID="activity-pill-bar"
    >
      {timeline && <TimelineDock key={panelScopeKey} view={timeline} compact />}
      {hasTodos && (
        <ActivityPill
          accessibilityLabel={`${todosTitle} · ${todoStats.progressText}`}
          onPress={() => onSelectModal('todos')}
          active={isTodosActive}
          icon={isTodosActive
            ? <TaskStatusGlyph status="in_progress" colors={colors} size={14} />
            : <IconChecklistOutline size={14} color={colors.muted} />}
          title={todosTitle}
          badge={todoStats.progressText}
          testID="activity-pill-todos"
          badgeTestID="activity-pill-todos-badge"
          styles={styles}
        />
      )}

      {hasGoal && goal && (
        <ActivityPill
          accessibilityLabel={`${copy.goal} · ${String(goal.objective)}`}
          onPress={() => onSelectModal('goal')}
          active={isGoalActive}
          icon={goal.phase === 'paused'
            ? <PauseCircle size={14} color={colors.muted} />
            : <Flag size={14} color={colors.muted} />}
          title={copy.goal}
          badge={phaseLabel}
          testID="activity-pill-goal"
          badgeTestID="activity-pill-goal-badge"
          styles={styles}
        />
      )}

      {hasJobs && (
        <ActivityPill
          accessibilityLabel={`${jobsTitle} · ${jobStats.statsText}`}
          onPress={() => onSelectModal('jobs')}
          active={isJobsActive}
          icon={isJobsActive
            ? <JobStatusGlyph status={jobStats.activeJob?.status ?? 'running'} colors={colors} size={14} />
            : <IconJobOutline size={14} color={colors.muted} />}
          title={jobsTitle}
          badge={jobStats.statsText}
          testID="activity-pill-jobs"
          badgeTestID="activity-pill-jobs-badge"
          styles={styles}
        />
      )}

      {hasSubagents && (
        <ActivityPill
          accessibilityLabel={`${subagentsTitle} · ${subagentStats.statsText}`}
          onPress={() => onSelectModal('subagents')}
          active={isSubagentsActive}
          icon={isSubagentsActive
            ? <AgentStatusGlyph status="running" colors={colors} size={14} />
            : <Layers size={14} color={colors.muted} />}
          title={subagentsTitle}
          badge={subagentStats.statsText}
          testID="activity-pill-subagents"
          badgeTestID="activity-pill-subagents-badge"
          styles={styles}
        />
      )}

      {hasTeam && (
        <ActivityPill
          accessibilityLabel={`${teamTitle} · ${teamStats.statsText}`}
          onPress={() => onSelectModal('team')}
          active={isTeamActive}
          icon={isTeamActive
            ? <AgentStatusGlyph status={teamActiveGlyphStatus} colors={colors} size={14} />
            : <Users size={14} color={colors.muted} />}
          title={teamTitle}
          badge={teamStats.statsText}
          testID="activity-pill-team"
          badgeTestID="activity-pill-team-badge"
          styles={styles}
        />
      )}
    </ScrollView>
  )
}

function ExpandedCardsSection({
  sessionId,
  jobs,
  jobsLoading,
  jobError,
  hasJobs,
  refreshing,
  onRefreshJobs,
  childSessions,
  hasSubagents,
  teamState,
  hasTeam,
  sessions,
  expanded,
  onToggle,
  onOpenSession,
  detailsHeight,
}: {
  sessionId: string
  jobs: BackgroundJob[]
  jobsLoading: boolean
  jobError: boolean
  hasJobs: boolean
  refreshing: boolean
  onRefreshJobs: () => void
  childSessions: RemoteSession[] | undefined
  hasSubagents: boolean
  teamState: SessionActivityDockProps['teamState']
  hasTeam: boolean
  sessions: RemoteSession[] | undefined
  expanded: ActivitySection | undefined
  onToggle: (section: ActivitySection) => void
  onOpenSession: ((session: RemoteSession) => void) | undefined
  detailsHeight: number
}) {
  return (
    <>
      {(jobsLoading || jobError || hasJobs) && (
        <BackgroundJobsCard
          jobs={jobs}
          sessionId={sessionId}
          expanded={expanded === 'jobs'}
          onToggle={() => onToggle('jobs')}
          loading={jobsLoading}
          error={jobError}
          onRefresh={onRefreshJobs}
          refreshing={refreshing}
          maxHeight={detailsHeight}
        />
      )}
      {hasSubagents && childSessions && (
        <SubagentsCard
          sessions={childSessions}
          expanded={expanded === 'subagents'}
          onToggle={() => onToggle('subagents')}
          onOpen={onOpenSession}
          maxHeight={detailsHeight}
        />
      )}
      {hasTeam && teamState && (
        <AgentTeamCard
          members={teamState.members}
          tasks={teamState.tasks ?? []}
          sessions={sessions ?? []}
          expanded={expanded === 'team'}
          onToggle={() => onToggle('team')}
          onOpen={onOpenSession}
          maxHeight={detailsHeight}
        />
      )}
    </>
  )
}

function ActivitySheetModal({
  openModal,
  onClose,
  todos,
  todosTitle,
  goal,
  projection,
  phaseLabel,
  backend,
  sessionId,
  panelScopeKey,
  modalDetailsHeight,
  copy,
  colors,
  styles,
}: {
  openModal: ActivitySection | undefined
  onClose: () => void
  todos: Todo[]
  todosTitle: string
  goal: GoalRecord | undefined
  projection: Record<string, unknown> | undefined
  phaseLabel: string
  backend: RemoteSession['backend']
  sessionId: string
  panelScopeKey: string
  modalDetailsHeight: number
  copy: SessionActivityCopy
  colors: ThemeColors
  styles: ActivityStyles
}) {
  const sheetOpen = openModal === 'todos' || openModal === 'goal'
  const selectionColor = colors.outlineWidth > 0 ? colors.selectionBg : undefined
  const roundsSuffix = goal && typeof projection?.roundsStarted === 'number' && typeof goal.maxGoalRounds === 'number'
    ? ` · ${projection.roundsStarted}/${goal.maxGoalRounds}`
    : ''
  const blockedMessage = goal && record(goal.blockedReason) && typeof goal.blockedReason.message === 'string'
    ? goal.blockedReason.message
    : undefined

  return (
    <SheetModal
      visible={sheetOpen}
      avoidKeyboard
      onClose={onClose}
      presentation="sheet"
    >
      {openModal === 'todos' && (
        <View style={styles.sheetBody} testID="activity-todos-sheet">
          <View style={styles.sheetHeader}>
            <Text style={styles.sheetTitle}>{todosTitle}</Text>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={strings.common.close}
              hitSlop={8}
              onPress={onClose}
              style={({ pressed }) => [styles.sheetClose, pressed && styles.pressed]}
            >
              <X size={18} color={colors.muted} />
            </Pressable>
          </View>
          <TaskProgressChecklist
            todos={todos}
            expanded
            onToggle={onClose}
            maxHeight={modalDetailsHeight}
          />
        </View>
      )}
      {openModal === 'goal' && goal && (
        <View style={styles.sheetBody} testID="activity-goal-sheet">
          <View style={styles.sheetHeader}>
            <View style={styles.sheetTitleGroup}>
              {goal.phase === 'paused' ? <PauseCircle size={18} color={colors.muted} /> : <Flag size={18} color={colors.muted} />}
              <Text style={styles.sheetTitle}>{copy.goal}</Text>
            </View>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={strings.common.close}
              hitSlop={8}
              onPress={onClose}
              style={({ pressed }) => [styles.sheetClose, pressed && styles.pressed]}
            >
              <X size={18} color={colors.muted} />
            </Pressable>
          </View>
          <ScrollView style={{ maxHeight: modalDetailsHeight }} nestedScrollEnabled keyboardShouldPersistTaps="handled">
            {backend !== 'codex' && <Text selectable selectionColor={selectionColor} style={styles.goalObjective}>{String(goal.objective)}</Text>}
            <Text style={styles.muted}>{phaseLabel}{roundsSuffix}</Text>
            {blockedMessage && (
              <Text selectable selectionColor={selectionColor} style={styles.goalBlocked}>{blockedMessage}</Text>
            )}
            {backend === 'codex' && (
              <CodexGoalControls
                key={panelScopeKey}
                initialEditing
                onDone={onClose}
                sessionId={sessionId}
                objective={String(goal.objective)}
                status={String(goal.phase)}
              />
            )}
          </ScrollView>
        </View>
      )}
    </SheetModal>
  )
}

function ActivityCardModal({
  openModal,
  onClose,
  sessionId,
  jobs,
  jobsLoading,
  jobError,
  refreshing,
  onRefreshJobs,
  childSessions,
  teamState,
  sessions,
  onOpenSession,
  modalDetailsHeight,
  styles,
}: {
  openModal: ActivitySection | undefined
  onClose: () => void
  sessionId: string
  jobs: BackgroundJob[]
  jobsLoading: boolean
  jobError: boolean
  refreshing: boolean
  onRefreshJobs: () => void
  childSessions: RemoteSession[] | undefined
  teamState: SessionActivityDockProps['teamState']
  sessions: RemoteSession[] | undefined
  onOpenSession: ((session: RemoteSession) => void) | undefined
  modalDetailsHeight: number
  styles: ActivityStyles
}) {
  if (openModal !== 'jobs' && openModal !== 'subagents' && openModal !== 'team') {
    return null
  }
  const openTargetSession = (target: RemoteSession) => {
    onClose()
    onOpenSession?.(target)
  }

  return (
    <Modal
      visible
      transparent
      animationType="fade"
      statusBarTranslucent
      onRequestClose={onClose}
    >
      <View style={styles.modalOverlay} testID="activity-card-modal">
        <Pressable
          style={StyleSheet.absoluteFill}
          accessibilityRole="button"
          accessibilityLabel={strings.common.close}
          onPress={onClose}
          testID="activity-card-modal-backdrop"
        />
        <View style={styles.modalContent} accessibilityViewIsModal>
          {openModal === 'jobs' && (
            <BackgroundJobsCard
              jobs={jobs}
              sessionId={sessionId}
              expanded
              onClose={onClose}
              loading={jobsLoading}
              error={jobError}
              onRefresh={onRefreshJobs}
              refreshing={refreshing}
              maxHeight={modalDetailsHeight}
            />
          )}
          {openModal === 'subagents' && childSessions && (
            <SubagentsCard
              sessions={childSessions}
              expanded
              onClose={onClose}
              onOpen={openTargetSession}
              maxHeight={modalDetailsHeight}
            />
          )}
          {openModal === 'team' && teamState?.members && (
            <AgentTeamCard
              members={teamState.members}
              tasks={teamState.tasks ?? []}
              sessions={sessions ?? []}
              expanded
              onClose={onClose}
              onOpen={openTargetSession}
              maxHeight={modalDetailsHeight}
            />
          )}
        </View>
      </View>
    </Modal>
  )
}

function Disclosure({ title, icon, open, onPress, children, trailing }: { trailing?: ReactNode; title: string; icon: ReactNode; open: boolean; onPress: () => void; children: ReactNode }) {
  const { colors } = useTheme()
  const styles = useThemedStyles(createStyles)
  return <View style={styles.group}>
    <Pressable accessibilityRole="button" accessibilityLabel={title} accessibilityState={{ expanded: open }} onPress={onPress}
      style={({ pressed }) => [styles.header, pressed && styles.pressed]}>
      {icon}<Text numberOfLines={1} style={styles.summary}>{title}</Text>{trailing}
      {open ? <ChevronUp size={16} color={colors.muted} /> : <ChevronDown size={16} color={colors.muted} />}
    </Pressable>
    {open && children}
  </View>
}

const createStyles = (colors: ThemeColors) => StyleSheet.create({
  dock: { gap: spacing.xxs, marginHorizontal: spacing.xs, marginBottom: spacing.xs },
  goalRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.xxs, marginHorizontal: -spacing.xs, paddingStart: 12 },
  goalLabel: { flex: 1, minWidth: 0, minHeight: 44, flexDirection: 'row', alignItems: 'center', gap: spacing.xs },
  goalStatus: { ...typography.small, color: colors.ink, flexShrink: 1 },
  goalSummary: { ...typography.small, color: colors.muted, flex: 1 },
  pillBarScroll: { flexGrow: 0, flexShrink: 0 },
  pillBar: { flexDirection: 'row', alignItems: 'center', gap: spacing.xs, paddingVertical: 2 },
  pill: {
    minHeight: 32,
    paddingHorizontal: spacing.sm,
    paddingVertical: 5,
    ...continuousRadius(radius.pill),
    backgroundColor: colors.surfaceMuted ?? colors.card,
    borderWidth: colors.outlineWidth > 0 ? colors.outlineWidth : StyleSheet.hairlineWidth,
    borderColor: colors.outlineWidth > 0 ? colors.outline : colors.separator,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  pillActive: {
    backgroundColor: colors.surfaceStrong,
    borderColor: colors.outlineWidth > 0 ? colors.outline : colors.border,
  },
  pillText: {
    ...typography.caption,
    color: colors.ink,
    fontWeight: '600',
  },
  pillTextActive: {
    color: colors.ink,
  },
  pillBadge: {
    ...typography.caption,
    color: colors.muted,
    fontVariant: ['tabular-nums'],
  },
  pillBadgeActive: {
    color: colors.ink,
    fontWeight: '600',
  },
  sheetBody: {
    gap: spacing.sm,
  },
  sheetHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.sm,
  },
  sheetTitleGroup: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
    flex: 1,
    minWidth: 0,
  },
  sheetTitle: {
    ...typography.heading,
    color: colors.ink,
    flexShrink: 1,
  },
  sheetClose: {
    width: 34,
    height: 34,
    borderRadius: radius.pill,
    alignItems: 'center',
    justifyContent: 'center',
  },
  goalObjective: {
    ...typography.body,
    color: colors.ink,
    marginBottom: spacing.xs,
  },
  goalBlocked: {
    ...typography.small,
    color: colors.danger,
    marginTop: spacing.xs,
  },
  modalOverlay: {
    flex: 1,
    backgroundColor: colors.modalBackdrop,
    justifyContent: 'center',
    paddingHorizontal: spacing.md,
  },
  modalContent: {
    width: '100%',
    maxWidth: 520,
    alignSelf: 'center',
    // Floating popup: must stay opaque (dark `card` is translucent and would let the
    // transcript bleed through). Inner cards composite their translucent fill over this.
    backgroundColor: colors.cardOpaque,
    borderRadius: radius.xl,
    overflow: 'hidden',
  },
  group: { borderRadius: radius.xl, backgroundColor: colors.card, overflow: 'hidden' },
  header: { minHeight: 44, paddingHorizontal: spacing.sm, flexDirection: 'row', alignItems: 'center', gap: spacing.xs },
  pressed: { backgroundColor: colors.surfaceStrong },
  title: { ...typography.smallStrong, color: colors.ink, flexShrink: 1 },
  summary: { ...typography.small, color: colors.ink, flex: 1 },
  status: { ...typography.caption, color: colors.muted, fontVariant: ['tabular-nums'] },
  inlineTrack: { width: 28, height: 3, borderRadius: 2, backgroundColor: colors.surfaceStrong },
  details: { maxHeight: 160, paddingHorizontal: spacing.sm, marginBottom: spacing.xs },
  jobs: { maxHeight: 220 },
  todo: { flexDirection: 'row', gap: spacing.xs, paddingVertical: spacing.xs, alignItems: 'flex-start' },
  todoText: { ...typography.small, color: colors.ink, flex: 1 },
  detailText: { ...typography.small, color: colors.ink, paddingBottom: spacing.xs },
  muted: { ...typography.caption, color: colors.muted },
  progressTrack: { height: 3, backgroundColor: colors.surfaceStrong, marginHorizontal: spacing.sm, marginBottom: spacing.xs, borderRadius: 2 },
  progressFill: { height: 3, backgroundColor: colors.muted, borderRadius: 2 },
  progressComplete: { backgroundColor: colors.success },
  jobHeader: { minHeight: 48, padding: spacing.sm, flexDirection: 'row', alignItems: 'center', gap: spacing.xs },
  jobCopy: { flex: 1, gap: spacing.xxs },
  output: { paddingHorizontal: spacing.sm, paddingBottom: spacing.sm },
  outputText: { ...typography.small, color: colors.ink, fontFamily: monoFontFamily },
  empty: { ...typography.small, color: colors.muted, padding: spacing.sm },
  jobActions: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
  retry: { minHeight: 44, paddingHorizontal: spacing.sm, justifyContent: 'center' },
  retryText: { ...typography.small, color: colors.ink },
})
