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
  hasItems,
  depth,
  workspace,
  language: _language,
  styles,
  colors,
  onToggle,
  onLongPress,
  onCreateSession,
}: WorkspaceSectionHeaderProps) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityHint={workspace ? strings.workspaces.options : undefined}
      onPress={() => onToggle(sectionId)}
      onLongPress={() => {
        if (workspace) onLongPress(workspace)
      }}
      style={({ pressed }) => [
        styles.workspaceRow,
        hasItems ? styles.workspaceRowCardTop : styles.workspaceRowCardSingle,
        pressed && styles.pressedBg,
        depth > 0 && { paddingLeft: spacing.md + depth * 14 },
      ]}
    >
      <View style={styles.workspaceRowLeft}>
        {expanded
          ? <FolderOpen size={18} color={colors.muted} strokeWidth={1.8} />
          : <Folder size={18} color={colors.muted} strokeWidth={1.8} />}
        <Text style={styles.workspaceRowTitle} numberOfLines={1}>
          {title}
        </Text>
        {total > 0 && (
          <Text style={styles.workspaceCountText}>{total}</Text>
        )}
      </View>
      <View style={styles.workspaceRowRight}>
        {workspace !== undefined && (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={strings.workspaces.newSessionIn(title)}
            hitSlop={8}
            onPress={e => {
              e.stopPropagation()
              onCreateSession(workspace)
            }}
            style={({ pressed }) => [styles.workspaceSmallBtn, pressed && styles.pressedBg]}
          >
            <Plus size={16} color={colors.muted} strokeWidth={2} />
          </Pressable>
        )}
        {expanded ? <ChevronDown size={16} color={colors.subtle} /> : <ChevronRight size={16} color={colors.subtle} />}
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
      style={[
        styles.showMoreRow,
        depth > 0 && { paddingLeft: styles.showMoreRow.paddingLeft + nestedSessionIndent(depth) },
      ]}
    >
      <Text style={styles.showMoreText}>{strings.sessions.showMoreSessions(remaining)}</Text>
    </Pressable>
  )
})
