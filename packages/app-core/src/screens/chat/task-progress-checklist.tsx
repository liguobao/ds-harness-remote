import React, { memo, useMemo } from 'react'
import { ScrollView, StyleSheet, Text, useWindowDimensions, View } from 'react-native'
import { IconChecklistOutline } from '../../ui/dsh-icons'
import { strings } from '../../locales/i18n'
import { spacing, type as typography, type ThemeColors } from '../../ui/theme'
import { useTheme } from '../../ui/theme-context'
import { useThemedStyles } from '../../ui/use-themed-styles'
import { ActivityStatusGlyph, CollapsibleActivityCard } from './activity-card-shared'

export type TodoStatus = 'pending' | 'in_progress' | 'completed'

export interface TodoItem {
  content: string
  status: TodoStatus
}

export type TaskGlyphKind = 'hollow-circle' | 'blue-circle' | 'checkmark'

/** Map status to glyph visual semantic */
export function taskStatusGlyphKind(status: TodoStatus): TaskGlyphKind {
  switch (status) {
    case 'completed': return 'checkmark'
    case 'in_progress': return 'blue-circle'
    case 'pending': return 'hollow-circle'
  }
}

/** Pure progress derivation for task checklist */
export function formatTaskProgress(todos: readonly TodoItem[]): {
  done: number
  total: number
  progressText: string
  activeItem: TodoItem | null
} {
  const done = todos.filter(t => t.status === 'completed').length
  const total = todos.length
  const activeItem = todos.find(t => t.status === 'in_progress') ?? null
  return {
    done,
    total,
    progressText: `${done}/${total}`,
    activeItem,
  }
}

/** Localized status label matching sessionActivity dictionary */
export function taskStatusLabel(
  status: TodoStatus,
  copy: typeof strings.sessionActivity,
): string {
  switch (status) {
    case 'completed': return copy.complete
    case 'in_progress': return copy.active
    case 'pending': return copy.pending
  }
}

export interface TaskProgressChecklistProps {
  todos: readonly TodoItem[]
  expanded?: boolean
  onToggle?: () => void
  defaultExpanded?: boolean
  maxHeight?: number
  testID?: string
}

/**
 * Task status glyph matching DeepSeek Harness StateDot appearance="step":
 * - pending: hollow circle (空心圆)
 * - in_progress: blue circle with animated rotating spinner (蓝色圆圈)
 * - completed: green circular badge with checkmark (完成后显示勾选)
 */
export const TaskStatusGlyph = memo(function TaskStatusGlyph({
  status,
  colors,
  size = 16,
}: {
  status: TodoStatus
  colors: ThemeColors
  size?: number
}) {
  const visual = status === 'completed' ? 'completed' : status === 'in_progress' ? 'running' : 'idle'
  const testID = status === 'completed' ? 'glyph-completed' : status === 'in_progress' ? 'glyph-in-progress' : 'glyph-pending'
  return <ActivityStatusGlyph visual={visual} colors={colors} size={size} testID={testID} />
})

/**
 * 1:1 DeepSeek Harness Task Progress Checklist (TodoPanel) for mobile.
 */
export const TaskProgressChecklist = memo(function TaskProgressChecklist({
  todos,
  expanded,
  onToggle,
  defaultExpanded = false,
  maxHeight,
  testID = 'task-progress-checklist',
}: TaskProgressChecklistProps) {
  const { colors } = useTheme()
  const styles = useThemedStyles(createStyles)
  const copy = strings.sessionActivity
  const { height } = useWindowDimensions()

  const { progressText } = useMemo(() => formatTaskProgress(todos ?? []), [todos])

  if (!todos || todos.length === 0) return null

  const listMaxHeight = maxHeight ?? Math.min(220, height * 0.28)

  return (
    <CollapsibleActivityCard
      testID={testID}
      leadIcon={<IconChecklistOutline size={16} color={colors.muted} />}
      title={copy.taskChecklist || copy.todos}
      progressText={progressText}
      expanded={expanded}
      defaultExpanded={defaultExpanded}
      onToggle={onToggle}
    >
      <ScrollView
        style={[styles.list, { maxHeight: listMaxHeight }]}
        nestedScrollEnabled
        keyboardShouldPersistTaps="handled"
      >
        {todos.map((todo, index) => (
          <View
            key={`${index}:${todo.content}`}
            style={styles.item}
            accessible={true}
            accessibilityRole="text"
            accessibilityLabel={`${todo.content} · ${taskStatusLabel(todo.status, copy)}`}
            testID={`${testID}-item-${index}`}
          >
            <View style={styles.glyphWrap}>
              <TaskStatusGlyph status={todo.status} colors={colors} />
            </View>
            <Text style={styles.itemContent}>
              {todo.content}
            </Text>
          </View>
        ))}
      </ScrollView>
    </CollapsibleActivityCard>
  )
})

const createStyles = (colors: ThemeColors) =>
  StyleSheet.create({
    list: {
      paddingHorizontal: spacing.sm,
    },
    item: {
      flexDirection: 'row',
      alignItems: 'flex-start',
      gap: spacing.xs,
      paddingVertical: spacing.xs,
      minHeight: 32,
    },
    glyphWrap: {
      width: 20,
      height: 20,
      alignItems: 'center',
      justifyContent: 'center',
      marginTop: 1,
    },
    itemContent: {
      ...typography.small,
      color: colors.ink,
      flex: 1,
      lineHeight: 20,
    },
  })
