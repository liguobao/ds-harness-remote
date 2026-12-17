import type { ReactNode } from 'react'
import { ActivityIndicator, Animated, FlatList, Pressable, Text, View } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { ChevronRight, CircleCheck, GitBranch, MessageSquare } from 'lucide-react-native'
import type {
  WorkspaceGitFileEntry,
  WorkspaceGitScope,
  WorkspaceGitStatusResult,
  WorkspaceGitTurnSummary,
  WorkspaceGitTurnsResult,
} from '@ds-harness-remote/protocol'
import { strings as t } from '../../locales/i18n'
import { Button } from '../../ui/components'
import { triggerLightHaptic } from '../../ui/haptics'
import { elevationStyle } from '../../ui/platform-style'
import { spacing } from '../../ui/theme'
import { useTheme } from '../../ui/theme-context'
import { fileBasename, fileDirname, statusBadgeMeta, type ChangesViewMode } from './model'
import { styles } from './styles'

export interface ChangesFileListProps {
  controlsBar?: ReactNode
  effectiveMode: ChangesViewMode
  scope: WorkspaceGitScope
  status?: WorkspaceGitStatusResult
  turnsResult?: WorkspaceGitTurnsResult
  activeTurn?: WorkspaceGitTurnSummary
  effectiveTurnId?: string
  listLoading: boolean
  listError?: string
  listIsGitRepo?: boolean
  listFiles: readonly WorkspaceGitFileEntry[]
  summaryTotalFiles?: number
  summaryAdditions?: number
  summaryDeletions?: number
  summaryTruncated: boolean
  fileCommentCounts: ReadonlyMap<string, number>
  hasBottomBar: boolean
  contentFade: Animated.Value
  contentShift: Animated.Value
  onScopeChange: (nextScope: WorkspaceGitScope) => void
  onSelectFile: (file: WorkspaceGitFileEntry) => void
  onRetry: () => void
}

export function ChangesFileList({
  controlsBar,
  effectiveMode,
  scope,
  status,
  turnsResult,
  activeTurn,
  effectiveTurnId,
  listLoading,
  listError,
  listIsGitRepo,
  listFiles,
  summaryTotalFiles,
  summaryAdditions,
  summaryDeletions,
  summaryTruncated,
  fileCommentCounts,
  hasBottomBar,
  contentFade,
  contentShift,
  onScopeChange,
  onSelectFile,
  onRetry,
}: ChangesFileListProps) {
  const { colors, scheme } = useTheme()
  const insets = useSafeAreaInsets()
  const canvasBg = scheme === 'dark' ? colors.background : colors.grouped

  const scopeOptions: ReadonlyArray<{ id: WorkspaceGitScope; label: string }> = [
    { id: 'all', label: t.tools.changesScopeAll },
    { id: 'unstaged', label: t.tools.changesScopeUnstaged },
    { id: 'staged', label: t.tools.changesScopeStaged },
  ]

  const renderFileRow = ({ item, index }: { item: WorkspaceGitFileEntry; index: number }) => {
    const badge = statusBadgeMeta(item.status, colors)
    const dir = fileDirname(item.path)
    const subtitle = item.oldPath !== undefined ? `${item.oldPath} → ${item.path}` : dir
    const commentCount = fileCommentCounts.get(item.path) ?? 0
    const isLast = index === listFiles.length - 1
    return (
      <Pressable
        accessibilityRole="button"
        onPress={() => {
          triggerLightHaptic()
          onSelectFile(item)
        }}
        style={({ pressed }) => [
          styles.fileRow,
          pressed && { backgroundColor: colors.surfaceStrong },
        ]}
      >
        <View style={[styles.statusBadge, { backgroundColor: badge.background }]}>
          <Text style={[styles.statusBadgeText, { color: badge.foreground }]}>{badge.letter}</Text>
        </View>
        <View style={styles.fileCopy}>
          <View style={styles.fileNameRow}>
            <Text style={[styles.fileName, { color: colors.ink }]} numberOfLines={1} ellipsizeMode="middle">
              {fileBasename(item.path)}
            </Text>
            {effectiveMode === 'workspace' && scope === 'all' && item.staged && (
              <View style={[styles.stagedTag, { backgroundColor: colors.surfaceStrong }]}>
                <Text style={[styles.stagedTagText, { color: colors.muted }]}>{t.tools.changesStagedBadge}</Text>
              </View>
            )}
            {commentCount > 0 && (
              <View style={[styles.fileCommentBadge, { backgroundColor: colors.surfaceStrong }]}>
                <MessageSquare size={10} color={colors.muted} />
                <Text style={[styles.fileCommentBadgeText, { color: colors.muted }]}>{commentCount}</Text>
              </View>
            )}
          </View>
          {subtitle.length > 0 && (
            <Text style={[styles.fileDir, { color: colors.muted }]} numberOfLines={1} ellipsizeMode="middle">
              {subtitle}
            </Text>
          )}
        </View>
        <View style={styles.fileStats}>
          {item.isBinary ? (
            <View style={[styles.binTag, { backgroundColor: colors.surfaceStrong }]}>
              <Text style={[styles.binTagText, { color: colors.muted }]}>BIN</Text>
            </View>
          ) : (
            <>
              {item.additions !== null && item.additions > 0 && (
                <Text style={[styles.statAdd, { color: colors.success }]}>+{item.additions}</Text>
              )}
              {item.deletions !== null && item.deletions > 0 && (
                <Text style={[styles.statDel, { color: colors.danger }]}>-{item.deletions}</Text>
              )}
            </>
          )}
          <ChevronRight size={15} color={colors.subtle} />
        </View>
        {!isLast && (
          <View pointerEvents="none" style={[styles.fileRowSeparator, { backgroundColor: colors.separator }]} />
        )}
      </Pressable>
    )
  }

  return (
    <View style={[styles.container, { backgroundColor: canvasBg }]}>
      {controlsBar != null && (
        <View
          style={[
            styles.heroHeaderSurface,
            {
              backgroundColor: scheme === 'dark' ? colors.background : colors.surface,
              borderBottomColor: colors.outlineWidth > 0 ? colors.outline : colors.separator,
            },
          ]}
        >
          {controlsBar}
        </View>
      )}

      {((effectiveMode === 'workspace' && status?.isGitRepo)
        || (effectiveMode === 'turn' && turnsResult?.isGitRepo && activeTurn !== undefined)) && (
        <View style={styles.sectionHeaderBlock}>
          <View style={styles.sectionMetaRow}>
            <View style={styles.sectionSummaryLeft}>
              {summaryTotalFiles !== undefined && (
                <Text style={[styles.sectionSummaryText, { color: colors.muted }]} numberOfLines={1}>
                  {t.tools.changesSummary(summaryTotalFiles)}
                </Text>
              )}
              {summaryAdditions !== undefined && summaryDeletions !== undefined && (
                <View style={styles.sectionStats}>
                  <Text style={[styles.sectionStatAdd, { color: colors.success }]}>+{summaryAdditions}</Text>
                  <Text style={[styles.sectionStatDel, { color: colors.danger }]}>-{summaryDeletions}</Text>
                </View>
              )}
            </View>
            {effectiveMode === 'workspace' && status?.isGitRepo && (
              <View style={[styles.scopeMiniTrack, { backgroundColor: colors.surfaceStrong }]}>
                {scopeOptions.map(option => {
                  const active = scope === option.id
                  return (
                    <Pressable
                      key={option.id}
                      accessibilityRole="button"
                      accessibilityState={{ selected: active }}
                      onPress={() => onScopeChange(option.id)}
                      style={({ pressed }) => [
                        styles.scopeMiniPill,
                        active && [{ backgroundColor: colors.card }, elevationStyle(colors, 1)],
                        pressed && !active && [styles.pressed, colors.outlineWidth > 0 && { opacity: 0.92 }],
                      ]}
                    >
                      <Text
                        numberOfLines={1}
                        style={[
                          styles.scopeMiniText,
                          { color: active ? colors.primary : colors.muted },
                          active && styles.scopeMiniTextActive,
                        ]}
                      >
                        {option.label}
                      </Text>
                    </Pressable>
                  )
                })}
              </View>
            )}
          </View>

          {summaryTruncated && (
            <View style={[styles.banner, { backgroundColor: colors.warningSoft }]}>
              <Text style={[styles.bannerText, { color: colors.warning }]}>{t.tools.changesTruncated}</Text>
            </View>
          )}
        </View>
      )}

      {listLoading && (
        <View style={styles.centerNotice}>
          <ActivityIndicator color={colors.muted} />
          <Text style={[styles.noticeText, { color: colors.muted }]}>{t.tools.changesLoading}</Text>
        </View>
      )}

      {!listLoading && listError !== undefined && (
        <View style={styles.centerNotice}>
          <Text accessibilityRole="alert" style={[styles.errorText, { color: colors.danger }]}>
            {listError}
          </Text>
          <Button label={t.tools.retry} onPress={onRetry} />
        </View>
      )}

      {!listLoading && listError === undefined && listIsGitRepo === false && (
        <View style={styles.emptyWrap}>
          <View style={[styles.emptyIconBox, { backgroundColor: colors.surfaceStrong }]}>
            <GitBranch size={24} color={colors.muted} />
          </View>
          <Text style={[styles.emptyTitle, { color: colors.ink }]}>{t.tools.changesNotGitRepo}</Text>
        </View>
      )}

      {!listLoading && listError === undefined && listIsGitRepo === true && (
        <Animated.View
          style={[
            styles.container,
            {
              paddingBottom: hasBottomBar
                ? Math.max(96, insets.bottom + 84)
                : Math.max(spacing.lg, insets.bottom + spacing.md),
              opacity: contentFade,
              transform: [{ translateY: contentShift }],
            },
          ]}
        >
          {listFiles.length === 0 ? (
            <View style={styles.emptyWrap}>
              <View style={[styles.emptyIconBox, { backgroundColor: colors.successSoft }]}>
                <CircleCheck size={24} color={colors.success} />
              </View>
              <Text style={[styles.emptyTitle, { color: colors.ink }]}>
                {effectiveMode === 'turn'
                  ? (turnsResult !== undefined && turnsResult.turns.length === 0
                    ? t.tools.changesTurnsEmpty
                    : t.tools.changesTurnClean)
                  : t.tools.changesClean}
              </Text>
            </View>
          ) : (
            <FlatList
              data={listFiles}
              keyExtractor={item => item.path}
              renderItem={renderFileRow}
              extraData={`${effectiveMode}:${effectiveTurnId ?? ''}:${scope}:${listFiles.length}`}
              style={[
                styles.insetListCard,
                { backgroundColor: colors.card, borderColor: colors.outlineWidth > 0 ? colors.outline : colors.separator },
              ]}
              contentContainerStyle={styles.listContent}
            />
          )}
        </Animated.View>
      )}
    </View>
  )
}
