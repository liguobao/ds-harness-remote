import React, { memo, useMemo } from 'react'
import {
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  useWindowDimensions,
  View,
} from 'react-native'
import { ChevronRight, Layers, Users } from 'lucide-react-native'
import { strings } from '../../locales/i18n'
import type { RemoteSession, TeamMemberSnapshot, TeamTaskSnapshot } from '../../types'
import * as theme from '../../ui/theme'
import type { ThemeColors } from '../../ui/theme'
import { useTheme } from '../../ui/theme-context'
import { useThemedStyles } from '../../ui/use-themed-styles'
import { ActivityStatusGlyph, CollapsibleActivityCard, type ActivityGlyphVisual } from './activity-card-shared'

const { spacing } = theme
const typography = theme.type
import { resolveSessionDisplayTitle } from '../session-title'

/** Split a team member label into role and task ("你是X。任务：Y" / "You are X. Task: Y"). */
export function parseAgentLabel(raw: string | undefined): { role?: string; task: string } {
  const text = (raw ?? '').replace(/\s+/gu, ' ').trim()
  const zh = /^你是(.+?)(?:。|，|,|：)(?:你的任务|任务)[：:]\s*(.+)$/u.exec(text)
  if (zh?.[1] !== undefined && zh[2] !== undefined) return { role: zh[1].trim(), task: zh[2].trim() }
  const en = /^You are (?:an?|the)\s+(.+?)(?:\.|。)\s*(?:Your task|Task)[：:]\s*(.+)$/iu.exec(text)
  if (en?.[1] !== undefined && en[2] !== undefined) return { role: en[1].trim(), task: en[2].trim() }
  return { task: text }
}

/** Pure derivation of subagent statistics */
export function formatSubagentStats(sessions: readonly RemoteSession[]): {
  runningCount: number
  totalCount: number
  statsText: string
} {
  const runningCount = sessions.filter(s => s.running === true).length
  const totalCount = sessions.length
  return {
    runningCount,
    totalCount,
    statsText: runningCount > 0 ? `${runningCount}/${totalCount}` : `${totalCount}`,
  }
}

/** Pure derivation of agent-team statistics */
export function formatTeamStats(
  members: readonly TeamMemberSnapshot[],
  sessions: readonly RemoteSession[] = [],
): {
  activeCount: number
  totalCount: number
  statsText: string
} {
  const activeCount = members.filter(member => {
    if (member.phase === 'provisioning') return true
    const session = sessions.find(s => s.sessionId === member.id)
    return session?.running === true
  }).length
  const totalCount = members.length
  return {
    activeCount,
    totalCount,
    statsText: activeCount > 0 ? `${activeCount}/${totalCount}` : `${totalCount}`,
  }
}

export type AgentGlyphStatus = 'running' | 'provisioning' | 'failed' | 'completed' | 'idle' | 'pending'

/**
 * Status glyph matching TaskStatusGlyph / JobStatusGlyph visual semantics:
 * - running: blue animated rotating spinner
 * - provisioning: orange animated rotating pulse spinner
 * - failed: red circular badge with exclamation / cross
 * - completed: green circular badge with checkmark
 * - idle / pending: muted circular outline
 */
export const AgentStatusGlyph = memo(function AgentStatusGlyph({
  status,
  colors,
  size = 16,
  testID,
}: {
  status: AgentGlyphStatus | string
  colors: ThemeColors
  size?: number
  testID?: string
}) {
  const visual: ActivityGlyphVisual = status === 'completed' ? 'completed'
    : status === 'running' ? 'running'
      : status === 'provisioning' ? 'warning-spin'
        : status === 'failed' ? 'failed'
          : 'idle'
  const defaultTestId = status === 'completed' ? 'agent-glyph-completed'
    : status === 'running' ? 'agent-glyph-running'
      : status === 'provisioning' ? 'agent-glyph-provisioning'
        : status === 'failed' ? 'agent-glyph-failed'
          : 'agent-glyph-idle'
  return <ActivityStatusGlyph visual={visual} colors={colors} size={size} testID={testID ?? defaultTestId} />
})

export interface SubagentsCardProps {
  sessions: readonly RemoteSession[]
  expanded?: boolean
  onToggle?: () => void
  onClose?: () => void
  defaultExpanded?: boolean
  maxHeight?: number
  onOpen?: (session: RemoteSession) => void
  testID?: string
}

/**
 * Collapsible Subagents Card matching TaskProgressChecklist / BackgroundJobsCard style:
 * - Card container with border, rounded corners and card background
 * - Collapsible header (minHeight: 44) with Layers icon, title, running/total badge and chevron
 * - Expandable scroll view listing child sessions with glyphs, role/task parse and navigation chevron
 */
export const SubagentsCard = memo(function SubagentsCard({
  sessions,
  expanded,
  onToggle,
  onClose,
  defaultExpanded = false,
  maxHeight,
  onOpen,
  testID = 'subagents-card',
}: SubagentsCardProps) {
  const { colors } = useTheme()
  const styles = useThemedStyles(createCardStyles)
  const copy = strings.sessionActivity
  const { height } = useWindowDimensions()

  const { totalCount, statsText } = useMemo(() => formatSubagentStats(sessions ?? []), [sessions])

  if (!sessions || sessions.length === 0) return null

  const listMaxHeight = maxHeight ?? Math.min(260, height * 0.32)
  const title = copy.subagents || (strings.chat.subagentsTitle(totalCount).split(' · ')[0] ?? '')

  return (
    <CollapsibleActivityCard
      testID={testID}
      leadIcon={<Layers size={16} color={colors.muted} />}
      title={title}
      progressText={statsText}
      expanded={expanded}
      defaultExpanded={defaultExpanded}
      onToggle={onToggle}
      onClose={onClose}
    >
      <ScrollView
        style={[styles.list, { maxHeight: listMaxHeight }]}
        nestedScrollEnabled
        keyboardShouldPersistTaps="handled"
      >
        {sessions.map((item, index) => {
          const parsed = parseAgentLabel(resolveSessionDisplayTitle(item) ?? item.title)
          const role = (parsed.role && parsed.role.trim().length > 0) ? parsed.role.trim() : (item.title && item.title.trim().length > 0) ? item.title.trim() : strings.sessions.child
          const isRunning = item.running === true
          const activity = item.codexSubagent?.kind
          const glyphStatus = isRunning ? 'running' : activity === 'completed' ? 'completed' : 'idle'
          const stateLabel = isRunning ? strings.status.running
            : activity === 'completed' ? copy.complete
              : activity === 'interrupted' ? copy.killed : strings.sessions.child
          const task = activity && parsed.task === role ? '' : parsed.task

          return (
            <Pressable
              key={item.sessionId}
              accessibilityRole="button"
              accessibilityLabel={`${role} ${task} · ${stateLabel}`}
              onPress={() => onOpen?.(item)}
              style={({ pressed }) => [styles.row, pressed && styles.rowPressed]}
              testID={`${testID}-item-${index}`}
            >
              <View style={styles.glyphWrap}>
                <AgentStatusGlyph status={glyphStatus} colors={colors} />
              </View>
              <View style={styles.rowCopy}>
                <View style={styles.rowTitleLine}>
                  <Text style={styles.rowRole} numberOfLines={1}>{role}</Text>
                  <Text style={isRunning ? styles.statusRunning : styles.statusIdle}>{stateLabel}</Text>
                </View>
                {task.length > 0 && (
                  <Text style={styles.rowTask} numberOfLines={2}>{task}</Text>
                )}
              </View>
              <ChevronRight size={15} color={colors.subtle ?? colors.muted} />
            </Pressable>
          )
        })}
      </ScrollView>
    </CollapsibleActivityCard>
  )
})

export interface AgentTeamCardProps {
  members: readonly TeamMemberSnapshot[]
  tasks?: readonly TeamTaskSnapshot[]
  sessions?: readonly RemoteSession[]
  expanded?: boolean
  onToggle?: () => void
  onClose?: () => void
  defaultExpanded?: boolean
  maxHeight?: number
  onOpen?: (session: RemoteSession) => void
  testID?: string
}

/**
 * Collapsible Agent Team Card matching TaskProgressChecklist / BackgroundJobsCard style:
 * - Card container with border, rounded corners and card background
 * - Collapsible header (minHeight: 44) with Users icon, title, active/total badge and chevron
 * - Expandable scroll view listing members with glyphs, claimed tasks, error details and navigation chevron
 */
export const AgentTeamCard = memo(function AgentTeamCard({
  members,
  tasks = [],
  sessions = [],
  expanded,
  onToggle,
  onClose,
  defaultExpanded = false,
  maxHeight,
  onOpen,
  testID = 'agent-team-card',
}: AgentTeamCardProps) {
  const { colors } = useTheme()
  const styles = useThemedStyles(createCardStyles)
  const copy = strings.sessionActivity
  const { height } = useWindowDimensions()

  const { totalCount, statsText } = useMemo(
    () => formatTeamStats(members ?? [], sessions),
    [members, sessions],
  )

  if (!members || members.length === 0) return null

  const listMaxHeight = maxHeight ?? Math.min(260, height * 0.32)
  const title = copy.team || (strings.chat.teamTitle(totalCount).split(' · ')[0] ?? '')

  const taskStatusLabel = (status: TeamTaskSnapshot['status']) =>
    status === 'completed'
      ? strings.chat.teamTaskCompleted
      : status === 'in_progress'
        ? strings.chat.teamTaskInProgress
        : strings.chat.teamTaskPending

  return (
    <CollapsibleActivityCard
      testID={testID}
      leadIcon={<Users size={16} color={colors.muted} />}
      title={title}
      progressText={statsText}
      expanded={expanded}
      defaultExpanded={defaultExpanded}
      onToggle={onToggle}
      onClose={onClose}
    >
      <ScrollView
        style={[styles.list, { maxHeight: listMaxHeight }]}
        nestedScrollEnabled
        keyboardShouldPersistTaps="handled"
      >
        {members.map((member, index) => {
          const session = sessions.find(item => item.sessionId === member.id)
          const owned = tasks.filter(task => task.ownerId === member.id && task.status !== 'deleted')
          const active = owned.find(task => task.status === 'in_progress')
            ?? owned.find(task => task.status === 'pending')
            ?? owned[0]

          const liveRunning = session?.running === true
          let glyphStatus: AgentGlyphStatus = 'idle'
          let stateLabel = strings.chat.teamIdle
          let stateStyle = styles.statusIdle

          if (member.phase === 'failed') {
            glyphStatus = 'failed'
            stateLabel = strings.chat.teamPhaseFailed
            stateStyle = styles.statusFailed
          } else if (member.phase === 'provisioning') {
            glyphStatus = 'provisioning'
            stateLabel = strings.chat.teamPhaseProvisioning
            stateStyle = styles.statusProvisioning
          } else if (liveRunning) {
            glyphStatus = 'running'
            stateLabel = strings.status.running
            stateStyle = styles.statusRunning
          }

          const description = typeof member.description === 'string' ? member.description.trim() : ''
          const role = description.length > 0
            ? description
            : member.name === 'lead'
              ? strings.chat.teamLead
              : typeof member.name === 'string' && member.name.length > 0
                ? member.name
                : member.id

          const content = (
            <>
              <View style={styles.glyphWrap}>
                <AgentStatusGlyph status={glyphStatus} colors={colors} />
              </View>
              <View style={styles.rowCopy}>
                <View style={styles.rowTitleLine}>
                  <Text style={styles.rowRole} numberOfLines={1}>{role}</Text>
                  <Text style={stateStyle}>{stateLabel}</Text>
                </View>
                {active !== undefined && typeof active.subject === 'string' && (
                  <Text style={styles.rowTask} numberOfLines={2}>
                    {active.subject} · {taskStatusLabel(active.status)}
                  </Text>
                )}
                {owned.length > 1 && (
                  <Text style={styles.rowTask}>{strings.chat.teamMoreTasks(owned.length)}</Text>
                )}
                {member.phase === 'failed' && typeof member.error === 'string' && member.error.length > 0 && (
                  <Text style={[styles.rowTask, styles.errorText]} numberOfLines={2}>{member.error}</Text>
                )}
              </View>
              {session !== undefined ? (
                <ChevronRight size={15} color={colors.subtle ?? colors.muted} />
              ) : (
                <View style={{ width: 15 }} />
              )}
            </>
          )

          return session === undefined ? (
            <View
              key={member.id}
              style={styles.row}
              accessibilityLabel={`${role} ${active?.subject ?? ''} · ${stateLabel}`}
              testID={`${testID}-item-${index}`}
            >
              {content}
            </View>
          ) : (
            <Pressable
              key={member.id}
              accessibilityRole="button"
              accessibilityLabel={`${role} ${active?.subject ?? ''} · ${stateLabel}`}
              onPress={() => onOpen?.(session)}
              style={({ pressed }) => [styles.row, pressed && styles.rowPressed]}
              testID={`${testID}-item-${index}`}
            >
              {content}
            </Pressable>
          )
        })}
      </ScrollView>
    </CollapsibleActivityCard>
  )
})

const createCardStyles = (colors: ThemeColors) =>
  StyleSheet.create({
    list: {
      paddingHorizontal: spacing.sm,
    },
    row: {
      flexDirection: 'row',
      alignItems: 'flex-start',
      gap: spacing.xs,
      paddingVertical: spacing.xs,
      minHeight: 48,
      borderBottomWidth: colors.outlineWidth > 0 ? colors.outlineWidth : StyleSheet.hairlineWidth,
      borderBottomColor: colors.outlineWidth > 0 ? colors.outline : colors.separator,
    },
    rowPressed: {
      backgroundColor: colors.surfaceStrong,
    },
    glyphWrap: {
      width: 20,
      height: 20,
      alignItems: 'center',
      justifyContent: 'center',
      marginTop: 2,
    },
    rowCopy: {
      flex: 1,
      gap: 2,
    },
    rowTitleLine: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.xs,
    },
    rowRole: {
      ...typography.smallStrong,
      color: colors.ink,
      flexShrink: 1,
    },
    rowTask: {
      ...typography.small,
      color: colors.muted,
      lineHeight: 18,
    },
    statusRunning: {
      ...typography.caption,
      color: colors.muted,
    },
    statusProvisioning: {
      ...typography.caption,
      color: colors.warning,
    },
    statusFailed: {
      ...typography.caption,
      color: colors.danger,
    },
    statusIdle: {
      ...typography.caption,
      color: colors.muted,
    },
    errorText: {
      color: colors.danger,
    },
  })
