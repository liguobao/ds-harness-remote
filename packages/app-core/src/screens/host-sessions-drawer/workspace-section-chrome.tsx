import { memo } from 'react'
import { Pressable, Text, View } from 'react-native'
import { ChevronDown, ChevronRight, Folder, FolderOpen } from 'lucide-react-native'
import type { WorkspaceView } from '../../types'
import { strings } from '../../locales/i18n'
import { spacing } from '../../ui/theme'
import type { ThemeColors } from '../../ui/theme-context'
import { nestedSessionIndent } from './styles'
import type { DrawerStyles } from './types'

export interface WorkspaceSectionHeaderProps {
  sectionId: string
  title: string
  total: number
  expanded: boolean
  hasItems: boolean
  isFirst?: boolean
  afterExpanded?: boolean
  depth: number
  workspace: WorkspaceView | undefined
  language: string
  styles: DrawerStyles
  colors: ThemeColors
  onToggle: (sectionId: string) => void
  onLongPress: (workspace: WorkspaceView) => void
  onCreateSession: (workspace: WorkspaceView) => void
}

export const WorkspaceSectionHeader = memo(function WorkspaceSectionHeader({
  sectionId,
  title,
  total,
  expanded,
  hasItems: _hasItems,
  isFirst = false,
  afterExpanded = false,
  depth,
  workspace,
  language: _language,
  styles,
  colors,
  onToggle,
  onLongPress,
  onCreateSession,
}: WorkspaceSectionHeaderProps) {
  const toggleLabel = total > 0 ? `${title}, ${total}` : title

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={toggleLabel}
      accessibilityState={{ expanded }}
      accessibilityHint={workspace ? strings.workspaces.options : undefined}
      accessibilityActions={workspace
        ? [
            { name: 'manageWorkspace', label: strings.workspaces.options },
            { name: 'newSession', label: strings.workspaces.newSessionIn(title) },
          ]
        : undefined}
      onAccessibilityAction={event => {
        if (!workspace) return
        if (event.nativeEvent.actionName === 'manageWorkspace') {
          onLongPress(workspace)
        } else if (event.nativeEvent.actionName === 'newSession') {
          onCreateSession(workspace)
        }
      }}
      hitSlop={{ top: 2, bottom: 2, left: 0, right: 0 }}
      onPress={() => onToggle(sectionId)}
      onLongPress={() => {
        if (workspace) onLongPress(workspace)
      }}
      style={({ pressed }) => [
        styles.workspaceRow,
        isFirst && styles.workspaceRowFirst,
        !isFirst && afterExpanded && styles.workspaceRowAfterExpanded,
        pressed && styles.pressedBg,
        depth > 0 && { paddingLeft: spacing.md + depth * 14 },
      ]}
    >
      <View style={styles.workspaceRowLeft}>
        {expanded
          ? <FolderOpen size={15} color={colors.muted} strokeWidth={1.7} />
          : <Folder size={15} color={colors.muted} strokeWidth={1.7} />}
        <Text style={styles.workspaceRowTitle} numberOfLines={1} ellipsizeMode="tail">
          {title}
        </Text>
      </View>
      <View style={styles.workspaceRowRight}>
        {expanded
          ? <ChevronDown size={15} color={colors.subtle} strokeWidth={1.8} />
          : <ChevronRight size={15} color={colors.subtle} strokeWidth={1.8} />}
      </View>
    </Pressable>
  )
})

export interface WorkspaceSectionFooterProps {
  countKey: string
  remaining: number
  depth: number
  language: string
  styles: DrawerStyles
  onShowMore: (countKey: string) => void
}

export const WorkspaceSectionFooter = memo(function WorkspaceSectionFooter({
  countKey,
  remaining,
  depth,
  language: _language,
  styles,
  onShowMore,
}: WorkspaceSectionFooterProps) {
  return (
    <Pressable
      accessibilityRole="button"
      onPress={() => onShowMore(countKey)}
      style={({ pressed }) => [
        styles.showMoreRow,
        pressed && styles.pressedBg,
        depth > 0 && { paddingLeft: spacing.lg + spacing.sm + nestedSessionIndent(depth) },
      ]}
    >
      <Text style={styles.showMoreText}>{strings.sessions.showMoreSessions(remaining)}</Text>
    </Pressable>
  )
})
