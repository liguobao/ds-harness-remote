import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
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
import { readTimeline } from '../../lib/harness-timeline'
import { TimelineDock } from './timeline-dock'
import { CodexGoalControls } from './codex-goal-controls'

const record = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)
type Todo = { content: string; status: 'pending' | 'in_progress' | 'completed' }
function todosFrom(value: unknown): Todo[] {
  return Array.isArray(value) ? value.filter((item): item is Todo => record(item) && typeof item.content === 'string'
    && ['pending', 'in_progress', 'completed'].includes(String(item.status))) : []
}
function jobsFrom(value: unknown, sessionId: string): BackgroundJob[] {
  return Array.isArray(value) ? value.filter((item): item is BackgroundJob => record(item)
    && typeof item.id === 'string' && typeof item.label === 'string'
    && (item.owner === undefined || item.owner === sessionId)
    && ['running', 'stopping', 'completed', 'killed', 'failed'].includes(String(item.status)))
    .sort((a, b) => Number(b.status === 'running' || b.status === 'stopping') - Number(a.status === 'running' || a.status === 'stopping')
      || (typeof b.startedAt === 'number' ? b.startedAt : 0) - (typeof a.startedAt === 'number' ? a.startedAt : 0)) : []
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
const EMPTY_JOBS: BackgroundJob[] = []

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
  const todos = todosFrom(values?.todos)
  const projection = record(values?.goal) ? values.goal : undefined
  const goal = record(projection?.goal) && typeof projection.goal.objective === 'string' ? projection.goal : undefined
  const scopeKey = `${session.sessionId}:${connectionGeneration ?? 0}`
  const panelScopeKey = `${scopeKey}:${effectiveMode}`
  const timelineValue = useAppStore(state => (session.backend ?? 'harness') === 'harness'
    && state.harnessTimeline?.sessionId === session.sessionId ? state.harnessTimeline.value : undefined)
  const timeline = useMemo(() => readTimeline(timelineValue), [timelineValue])
  const [expandedState, setExpandedState] = useState<{
    scope: string
    section: 'todos' | 'goal' | 'jobs' | 'subagents' | 'team' | undefined
  }>({ scope: panelScopeKey, section: undefined })
  const expanded = expandedState.scope === panelScopeKey ? expandedState.section : undefined
  const toggle = (section: 'todos' | 'goal' | 'jobs' | 'subagents' | 'team') =>
    setExpandedState(current => ({
      scope: panelScopeKey,
      section: current.scope === panelScopeKey && current.section === section ? undefined : section,
    }))
  const [activeModalState, setActiveModalState] = useState<{
    scope: string
    section: 'todos' | 'goal' | 'jobs' | 'subagents' | 'team' | undefined
  }>({ scope: panelScopeKey, section: undefined })
  const activeModal = activeModalState.scope === panelScopeKey ? activeModalState.section : undefined
  const setActiveModal = (section: 'todos' | 'goal' | 'jobs' | 'subagents' | 'team' | undefined) =>
    setActiveModalState({ scope: panelScopeKey, section })
  const { height } = useWindowDimensions()
  const detailsHeight = Math.min(180, height * 0.24)
  const modalDetailsHeight = Math.min(380, height * 0.52)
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
  const jobs = jobsState.scope === scopeKey ? jobsState.jobs : (initialJobs ?? EMPTY_JOBS)
  const jobError = jobsState.scope === scopeKey ? jobsState.error : false
  const jobsLoading = session.backend !== 'codex' && (jobsState.scope === scopeKey ? jobsState.loading : initialJobs === undefined)
  const [attempt, setAttempt] = useState(0)
  const [refreshing, setRefreshing] = useState(false)
  const phase = (value: unknown) => value === 'complete' || value === 'completed' ? copy.complete
    : value === 'usageLimited' ? copy.usageLimited : value === 'budgetLimited' ? copy.budgetLimited
      : value === 'paused' ? copy.paused : value === 'blocked' ? copy.blocked
      : value === 'failed' ? copy.failed : value === 'killed' ? copy.killed
        : value === 'stopping' ? copy.stopping : value === 'pending' ? copy.pending : copy.active

  useEffect(() => {
    // Codex goals and child threads share the dock, but have no Harness jobs.
    if (session.backend === 'codex') return
    const controller = new AbortController()
    let stream: RemoteGatewayStream | undefined
    const seedJobs = initialJobsRef.current
    setJobsState(prev => (
      prev.scope === scopeKey && prev.error === false && prev.loading === (seedJobs === undefined) && (seedJobs !== undefined ? prev.jobs === seedJobs : prev.jobs.length === 0)
        ? prev
        : { scope: scopeKey, jobs: seedJobs ?? EMPTY_JOBS, error: false, loading: seedJobs === undefined }
    ))
    void (async () => {
      try {
        const tools = requireSessionTools(session.sessionId)
        if (!tools.watchJobs) {
          setJobsState(prev => (prev.scope === scopeKey ? { ...prev, loading: false } : prev))
          setRefreshing(false)
          return
        }
        stream = await tools.watchJobs(session.sessionId, controller.signal)
        if (controller.signal.aborted) return
        for await (const frame of stream) {
          if (controller.signal.aborted) return
          if (!record(frame) || frame.type !== 'rows' || !Array.isArray(frame.jobs)) throw new Error('Invalid job roster')
          setJobsState({ scope: scopeKey, jobs: jobsFrom(frame.jobs, session.sessionId), error: false, loading: false })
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
        await stream?.close?.().catch(() => {})
      }
    })()
    return () => { controller.abort(); void stream?.close?.().catch(() => {}) }
  }, [session.backend, session.sessionId, connectionGeneration, scopeKey, attempt])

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

  const isTodosActive = todoStats.activeItem !== null
  const isGoalActive = hasGoal && (session.backend === 'codex' ? goal.phase === 'active'
    : !['complete', 'completed', 'paused', 'killed', 'failed'].includes(String(goal.phase ?? '')))
  const isJobsActive = jobStats.runningCount > 0
  const isSubagentsActive = subagentStats.runningCount > 0
  const isTeamActive = teamStats.activeCount > 0
  const hasRunningTeamMember = useMemo(
    () => (teamState?.members ?? []).some(member => sessions?.find(s => s.sessionId === member.id)?.running === true),
    [teamState?.members, sessions],
  )
  const teamActiveGlyphStatus = hasRunningTeamMember ? 'running' : 'provisioning'

  const openModal = effectiveMode === 'compact'
    && ((activeModal === 'todos' && hasTodos)
      || (activeModal === 'goal' && hasGoal)
      || (activeModal === 'jobs' && hasJobs)
      || (activeModal === 'subagents' && hasSubagents)
      || (activeModal === 'team' && hasTeam))
    ? activeModal
    : undefined

  const todosTitle = copy.taskChecklist || copy.todos
  const jobsTitle = copy.backgroundJobs || copy.jobs
  const subagentsTitle = copy.subagents || strings.chat.subagentsTitle(subagentStats.totalCount).split(' · ')[0]
  const teamTitle = copy.team || strings.chat.teamTitle(teamStats.totalCount).split(' · ')[0]
  const sheetOpen = openModal === 'todos' || openModal === 'goal'
  const cardModalOpen = openModal === 'jobs' || openModal === 'subagents' || openModal === 'team'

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
    {effectiveMode !== 'compact' && goal && <Disclosure title={`${copy.goal} · ${goal.objective}`} trailing={<Text style={styles.status}>{phase(goal.phase)}</Text>}
      icon={goal.phase === 'paused' ? <PauseCircle size={18} color={colors.muted} /> : <Flag size={18} color={colors.muted} />}
      open={expanded === 'goal'} onPress={() => toggle('goal')}>
      <ScrollView style={[styles.details, { maxHeight: detailsHeight }]} nestedScrollEnabled keyboardShouldPersistTaps="handled">
        <Text selectable selectionColor={colors.outlineWidth > 0 ? colors.selectionBg : undefined} style={styles.detailText}>{String(goal.objective)}</Text>
        <Text style={styles.muted}>{phase(goal.phase)}{typeof projection?.roundsStarted === 'number' && typeof goal.maxGoalRounds === 'number' ? ` · ${projection.roundsStarted}/${goal.maxGoalRounds}` : ''}</Text>
        {record(goal.blockedReason) && typeof goal.blockedReason.message === 'string' && <Text selectable selectionColor={colors.outlineWidth > 0 ? colors.selectionBg : undefined} style={styles.detailText}>{goal.blockedReason.message}</Text>}
        {session.backend === 'codex' && <CodexGoalControls key={panelScopeKey}
          sessionId={session.sessionId} objective={String(goal.objective)} status={String(goal.phase)} />}
      </ScrollView>
    </Disclosure>}

    {effectiveMode === 'compact' && session.backend === 'codex' && goal && (
      <View style={styles.goalRow}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`${copy.goal} · ${phase(goal.phase)} · ${String(goal.objective)}`}
          onPress={() => setActiveModal('goal')}
          style={({ pressed }) => [styles.goalLabel, pressed && styles.pressed]}
          testID="activity-pill-goal"
        >
          <Flag size={16} color={colors.muted} />
          <Text style={styles.goalStatus} numberOfLines={1} testID="activity-pill-goal-badge">
            {phase(goal.phase)}
          </Text>
          <Text style={styles.goalSummary} numberOfLines={1}>{String(goal.objective)}</Text>
        </Pressable>
        <CodexGoalControls key={panelScopeKey} sessionId={session.sessionId}
          objective={String(goal.objective)} status={String(goal.phase)}
          onEdit={() => setActiveModal('goal')} />
      </View>
    )}

    {effectiveMode === 'compact' && (timeline || hasTodos || (hasGoal && session.backend !== 'codex') || hasJobs || hasSubagents || hasTeam) && (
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
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`${todosTitle} · ${todoStats.progressText}`}
            onPress={() => setActiveModal('todos')}
            style={({ pressed }) => [
              styles.pill,
              isTodosActive && styles.pillActive,
              pressed && styles.pressed,
            ]}
            testID="activity-pill-todos"
          >
            {isTodosActive ? (
              <TaskStatusGlyph status="in_progress" colors={colors} size={14} />
            ) : (
              <IconChecklistOutline size={14} color={colors.muted} />
            )}
            <Text style={[styles.pillText, isTodosActive && styles.pillTextActive]} numberOfLines={1}>
              {todosTitle}
            </Text>
            <Text style={[styles.pillBadge, isTodosActive && styles.pillBadgeActive]} testID="activity-pill-todos-badge">
              {todoStats.progressText}
            </Text>
          </Pressable>
        )}

        {hasGoal && goal && session.backend !== 'codex' && (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`${copy.goal} · ${String(goal.objective)}`}
            onPress={() => setActiveModal('goal')}
            style={({ pressed }) => [
              styles.pill,
              isGoalActive && styles.pillActive,
              pressed && styles.pressed,
            ]}
            testID="activity-pill-goal"
          >
            {goal.phase === 'paused' ? (
              <PauseCircle size={14} color={colors.muted} />
            ) : (
              <Flag size={14} color={colors.muted} />
            )}
            <Text style={[styles.pillText, isGoalActive && styles.pillTextActive]} numberOfLines={1}>
              {copy.goal}
            </Text>
            <Text style={[styles.pillBadge, isGoalActive && styles.pillBadgeActive]} testID="activity-pill-goal-badge">
              {phase(goal.phase)}
            </Text>
          </Pressable>
        )}

        {hasJobs && (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`${jobsTitle} · ${jobStats.statsText}`}
            onPress={() => setActiveModal('jobs')}
            style={({ pressed }) => [
              styles.pill,
              isJobsActive && styles.pillActive,
              pressed && styles.pressed,
            ]}
            testID="activity-pill-jobs"
          >
            {isJobsActive ? (
              <JobStatusGlyph status={jobStats.activeJob?.status ?? 'running'} colors={colors} size={14} />
            ) : (
              <IconJobOutline size={14} color={colors.muted} />
            )}
            <Text style={[styles.pillText, isJobsActive && styles.pillTextActive]} numberOfLines={1}>
              {jobsTitle}
            </Text>
            <Text style={[styles.pillBadge, isJobsActive && styles.pillBadgeActive]} testID="activity-pill-jobs-badge">
              {jobStats.statsText}
            </Text>
          </Pressable>
        )}

        {hasSubagents && (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`${subagentsTitle} · ${subagentStats.statsText}`}
            onPress={() => setActiveModal('subagents')}
            style={({ pressed }) => [
              styles.pill,
              isSubagentsActive && styles.pillActive,
              pressed && styles.pressed,
            ]}
            testID="activity-pill-subagents"
          >
            {isSubagentsActive ? (
              <AgentStatusGlyph status="running" colors={colors} size={14} />
            ) : (
              <Layers size={14} color={colors.muted} />
            )}
            <Text style={[styles.pillText, isSubagentsActive && styles.pillTextActive]} numberOfLines={1}>
              {subagentsTitle}
            </Text>
            <Text style={[styles.pillBadge, isSubagentsActive && styles.pillBadgeActive]} testID="activity-pill-subagents-badge">
              {subagentStats.statsText}
            </Text>
          </Pressable>
        )}

        {hasTeam && (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`${teamTitle} · ${teamStats.statsText}`}
            onPress={() => setActiveModal('team')}
            style={({ pressed }) => [
              styles.pill,
              isTeamActive && styles.pillActive,
              pressed && styles.pressed,
            ]}
            testID="activity-pill-team"
          >
            {isTeamActive ? (
              <AgentStatusGlyph status={teamActiveGlyphStatus} colors={colors} size={14} />
            ) : (
              <Users size={14} color={colors.muted} />
            )}
            <Text style={[styles.pillText, isTeamActive && styles.pillTextActive]} numberOfLines={1}>
              {teamTitle}
            </Text>
            <Text style={[styles.pillBadge, isTeamActive && styles.pillBadgeActive]} testID="activity-pill-team-badge">
              {teamStats.statsText}
            </Text>
          </Pressable>
        )}
      </ScrollView>
    )}

    {effectiveMode === 'cards' && (
      <>
        {(jobsLoading || jobError || hasJobs) && (
          <BackgroundJobsCard
            jobs={jobs}
            sessionId={session.sessionId}
            expanded={expanded === 'jobs'}
            onToggle={() => toggle('jobs')}
            loading={jobsLoading}
            error={jobError}
            onRefresh={() => { setRefreshing(true); setAttempt(value => value + 1) }}
            refreshing={refreshing}
            maxHeight={detailsHeight}
          />
        )}
        {hasSubagents && childSessions && (
          <SubagentsCard
            sessions={childSessions}
            expanded={expanded === 'subagents'}
            onToggle={() => toggle('subagents')}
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
            onToggle={() => toggle('team')}
            onOpen={onOpenSession}
            maxHeight={detailsHeight}
          />
        )}
      </>
    )}

    <SheetModal
      visible={sheetOpen}
      avoidKeyboard
      onClose={() => setActiveModal(undefined)}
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
              onPress={() => setActiveModal(undefined)}
              style={({ pressed }) => [styles.sheetClose, pressed && styles.pressed]}
            >
              <X size={18} color={colors.muted} />
            </Pressable>
          </View>
          <TaskProgressChecklist
            todos={todos}
            expanded
            onToggle={() => setActiveModal(undefined)}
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
              onPress={() => setActiveModal(undefined)}
              style={({ pressed }) => [styles.sheetClose, pressed && styles.pressed]}
            >
              <X size={18} color={colors.muted} />
            </Pressable>
          </View>
          <ScrollView style={{ maxHeight: modalDetailsHeight }} nestedScrollEnabled keyboardShouldPersistTaps="handled">
            {session.backend !== 'codex' && <Text selectable selectionColor={colors.outlineWidth > 0 ? colors.selectionBg : undefined} style={styles.goalObjective}>{String(goal.objective)}</Text>}
            <Text style={styles.muted}>
              {phase(goal.phase)}
              {typeof projection?.roundsStarted === 'number' && typeof goal.maxGoalRounds === 'number'
                ? ` · ${projection.roundsStarted}/${goal.maxGoalRounds}`
                : ''}
            </Text>
            {record(goal.blockedReason) && typeof goal.blockedReason.message === 'string' && (
              <Text selectable selectionColor={colors.outlineWidth > 0 ? colors.selectionBg : undefined} style={styles.goalBlocked}>{goal.blockedReason.message}</Text>
            )}
            {session.backend === 'codex' && <CodexGoalControls key={panelScopeKey}
              initialEditing onDone={() => setActiveModal(undefined)}
              sessionId={session.sessionId} objective={String(goal.objective)} status={String(goal.phase)} />}
          </ScrollView>
        </View>
      )}
    </SheetModal>

    {cardModalOpen && (
      <Modal
        visible
        transparent
        animationType="fade"
        statusBarTranslucent
        onRequestClose={() => setActiveModal(undefined)}
      >
        <View style={styles.modalOverlay} testID="activity-card-modal">
          <Pressable
            style={StyleSheet.absoluteFill}
            accessibilityRole="button"
            accessibilityLabel={strings.common.close}
            onPress={() => setActiveModal(undefined)}
            testID="activity-card-modal-backdrop"
          />
          <View style={styles.modalContent} accessibilityViewIsModal>
            {openModal === 'jobs' && (
              <BackgroundJobsCard
                jobs={jobs}
                sessionId={session.sessionId}
                expanded
                onClose={() => setActiveModal(undefined)}
                loading={jobsLoading}
                error={jobError}
                onRefresh={() => { setRefreshing(true); setAttempt(value => value + 1) }}
                refreshing={refreshing}
                maxHeight={modalDetailsHeight}
              />
            )}
            {openModal === 'subagents' && childSessions && (
              <SubagentsCard
                sessions={childSessions}
                expanded
                onClose={() => setActiveModal(undefined)}
                onOpen={target => {
                  setActiveModal(undefined)
                  onOpenSession?.(target)
                }}
                maxHeight={modalDetailsHeight}
              />
            )}
            {openModal === 'team' && teamState?.members && (
              <AgentTeamCard
                members={teamState.members}
                tasks={teamState.tasks ?? []}
                sessions={sessions ?? []}
                expanded
                onClose={() => setActiveModal(undefined)}
                onOpen={target => {
                  setActiveModal(undefined)
                  onOpenSession?.(target)
                }}
                maxHeight={modalDetailsHeight}
              />
            )}
          </View>
        </View>
      </Modal>
    )}
  </View>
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
