import { memo } from 'react'
import { Pressable, Text, View } from 'react-native'
import { ChevronDown, ChevronRight, Folder, FolderOpen, Plus } from 'lucide-react-native'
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
    <View
      style={[
        styles.workspaceRow,
        isFirst && styles.workspaceRowFirst,
        depth > 0 && { paddingLeft: spacing.md + depth * 14 },
      ]}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={toggleLabel}
        accessibilityState={{ expanded }}
        accessibilityHint={workspace ? strings.workspaces.options : undefined}
        accessibilityActions={workspace ? [{ name: 'manageWorkspace', label: strings.workspaces.options }] : undefined}
        onAccessibilityAction={event => {
          if (workspace && event.nativeEvent.actionName === 'manageWorkspace') {
            onLongPress(workspace)
          }
        }}
        onPress={() => onToggle(sectionId)}
        onLongPress={() => {
          if (workspace) onLongPress(workspace)
        }}
        style={({ pressed }) => [
          styles.workspaceToggleBtn,
          pressed && styles.pressedBg,
        ]}
      >
        {expanded
          ? <ChevronDown size={14} color={colors.subtle} strokeWidth={2} />
          : <ChevronRight size={14} color={colors.subtle} strokeWidth={2} />}
        {expanded
          ? <FolderOpen size={15} color={colors.muted} strokeWidth={1.7} />
          : <Folder size={15} color={colors.muted} strokeWidth={1.7} />}
        <Text style={styles.workspaceRowTitle} numberOfLines={1} ellipsizeMode="tail">
          {title}
        </Text>
        {total > 0 && (
          <Text style={styles.workspaceCountText}>{total}</Text>
        )}
      </Pressable>

      {workspace !== undefined && (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={strings.workspaces.newSessionIn(title)}
          onPress={() => onCreateSession(workspace)}
          style={({ pressed }) => [styles.workspaceAddBtn, pressed && styles.pressedBg]}
        >
          <Plus size={16} color={colors.muted} strokeWidth={2} />
        </Pressable>
      )}
    </View>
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
