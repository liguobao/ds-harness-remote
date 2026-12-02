import { StyleSheet, Text, View, type StyleProp, type ViewStyle } from 'react-native'
import { GitBranch } from 'lucide-react-native'
import { friendlyError } from '../../lib/errors'
import { strings } from '../../locales/i18n'
import { maskPersonalPath } from '../../ui/mention-helpers'
import { monoFontFamily } from '../../ui/platform-style'
import { radius, spacing, type, type ThemeColors } from '../../ui/theme'
import { useTheme } from '../../ui/theme-context'
import { useThemedStyles } from '../../ui/use-themed-styles'

export function extractWorktreeErrorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined
  const record = error as { code?: unknown; details?: unknown }
  if (typeof record.code === 'string' && record.code.length > 0) return record.code
  if (typeof record.details === 'object' && record.details !== null) {
    const remoteCode = (record.details as { remoteCode?: unknown }).remoteCode
    if (typeof remoteCode === 'string' && remoteCode.length > 0) return remoteCode
  }
  return undefined
}

export function worktreeReasonMessage(reasonOrCode: unknown): string {
  const code = typeof reasonOrCode === 'string' ? reasonOrCode : extractWorktreeErrorCode(reasonOrCode)
  if (code === 'not_git_repo' || code === 'WORKTREE_NOT_GIT_REPO') return strings.worktree.notGitRepo
  if (code === 'bare_repo' || code === 'WORKTREE_BARE_REPO') return strings.worktree.bareRepo
  if (code === 'unsafe_repo' || code === 'WORKTREE_UNSAFE_REPO') return strings.worktree.unsafeRepo
  if (code === 'git_unavailable' || code === 'WORKTREE_GIT_UNAVAILABLE') return strings.worktree.gitUnavailable
  if (code === 'WORKTREE_UNAVAILABLE' || code === 'FEATURE_NOT_SUPPORTED') return strings.worktree.unsupported
  return typeof reasonOrCode === 'string' ? reasonOrCode : friendlyError(reasonOrCode)
}

export function formatWorktreePreviewPath(repoRoot: string | undefined, branchOrName: string): string {
  const sanitized = branchOrName
    .trim()
    .replace(/[^A-Za-z0-9._-]+/gu, '-')
    .replace(/^-+|-+$/gu, '')
    || 'wt-auto'
  const suffix = `.dsh/gitworktree/${sanitized}`
  if (!repoRoot) return suffix
  const cleanRoot = repoRoot.replace(/[\\/]+$/u, '')
  const sep = cleanRoot.includes('\\') && !cleanRoot.includes('/') ? '\\' : '/'
  const displaySuffix = sep === '\\' ? `.dsh\\gitworktree\\${sanitized}` : suffix
  return maskPersonalPath(`${cleanRoot}${sep}${displaySuffix}`)
}

/** Minimal monospace pill displaying a managed Git worktree branch and dirty dot. */
export function WorktreeBranchBadge({
  branch,
  dirty = false,
  compact = false,
  selected = false,
  style,
}: {
  branch: string
  dirty?: boolean
  compact?: boolean
  selected?: boolean
  style?: StyleProp<ViewStyle>
}) {
  const { colors } = useTheme()
  const styles = useThemedStyles(createStyles)
  const foreground = selected ? colors.primary : colors.muted
  return (
    <View
      accessibilityLabel={dirty ? `${branch} (${strings.worktree.dirtyBadge})` : branch}
      style={[
        styles.pill,
        compact && styles.pillCompact,
        selected && styles.pillSelected,
        style,
      ]}
    >
      <GitBranch size={compact ? 11 : 12} color={foreground} strokeWidth={2.1} />
      <Text style={[styles.branchText, compact && styles.branchTextCompact, selected && styles.branchTextSelected]} numberOfLines={1}>
        {branch}
      </Text>
      {dirty && <View style={styles.dirtyDot} />}
    </View>
  )
}

const createStyles = (colors: ThemeColors) => StyleSheet.create({
  pill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    maxWidth: 168,
    paddingHorizontal: 7,
    paddingVertical: 3,
    borderRadius: radius.pill,
    backgroundColor: colors.surfaceStrong,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
  },
  pillCompact: {
    maxWidth: 132,
    paddingHorizontal: 6,
    paddingVertical: 2,
    gap: 3,
  },
  pillSelected: {
    backgroundColor: colors.primarySoft,
    borderColor: colors.primary,
  },
  branchText: {
    ...type.caption,
    fontSize: 11,
    lineHeight: 14,
    fontFamily: monoFontFamily,
    color: colors.ink,
    flexShrink: 1,
  },
  branchTextCompact: {
    fontSize: 10.5,
    lineHeight: 13,
  },
  branchTextSelected: {
    color: colors.primary,
    fontWeight: '600',
  },
  dirtyDot: {
    width: 5,
    height: 5,
    borderRadius: radius.pill,
    backgroundColor: colors.warning,
  },
})
