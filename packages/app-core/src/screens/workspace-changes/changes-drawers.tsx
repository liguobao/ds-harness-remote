import { ActivityIndicator, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native'
import { ThemedTextInput } from '../../ui/themed-text-input'
import { Check, MessageSquarePlus, Pencil, Send, Trash2, X } from 'lucide-react-native'
import type { WorkspaceGitTurnSummary, WorkspaceGitTurnsResult } from '@ds-harness-remote/protocol'
import { formatDiffLineAnchorLabel, type DiffReviewComment } from '../../lib/unified-diff'
import { strings as t } from '../../locales/i18n'
import { IconButton } from '../../ui/components'
import { motionTokens } from '../../ui/motion'
import { useTheme } from '../../ui/theme-context'
import { ChangesDrawerShell } from './changes-drawer-shell'
import type { CommentDrawerState } from './model'
import { styles } from './styles'

export interface ChangesDrawersProps {
  reduceMotion: boolean
  commentDrawer?: CommentDrawerState
  draftDrawerOpen: boolean
  turnDrawerOpen: boolean
  reviewComments: readonly DiffReviewComment[]
  submittingReview: boolean
  turnsResult?: WorkspaceGitTurnsResult
  orderedTurns: readonly WorkspaceGitTurnSummary[]
  effectiveTurnId?: string
  canInsertDraftToComposer: boolean
  canSubmitReviewComments: boolean
  onCloseCommentDrawer: () => void
  onChangeCommentBody: (body: string) => void
  onSaveComment: () => void
  onDeleteReviewComment?: (id: string) => void
  onCloseDraftDrawer: () => void
  onClearReviewComments?: () => void
  onEditComment: (comment: DiffReviewComment) => void
  onInsertDraftToComposer: () => void
  onSubmitReview: () => void
  onCloseTurnDrawer: () => void
  onSelectTurn: (turn: WorkspaceGitTurnSummary) => void
}

export function ChangesDrawers({
  reduceMotion,
  commentDrawer,
  draftDrawerOpen,
  turnDrawerOpen,
  reviewComments,
  submittingReview,
  turnsResult,
  orderedTurns,
  effectiveTurnId,
  canInsertDraftToComposer,
  canSubmitReviewComments,
  onCloseCommentDrawer,
  onChangeCommentBody,
  onSaveComment,
  onDeleteReviewComment,
  onCloseDraftDrawer,
  onClearReviewComments,
  onEditComment,
  onInsertDraftToComposer,
  onSubmitReview,
  onCloseTurnDrawer,
  onSelectTurn,
}: ChangesDrawersProps) {
  const { colors } = useTheme()
  const codeSurfaceColor = colors.codeSurface ?? colors.surface
  const onPrimaryColor = colors.onPrimary ?? colors.white
  const showTurnDrawer = turnDrawerOpen && turnsResult?.isGitRepo === true && turnsResult.turns.length > 0

  return (
    <>
      <ChangesDrawerShell
        visible={commentDrawer !== undefined}
        reduceMotion={reduceMotion}
        travel={motionTokens.duration.micro > 0 ? 28 : 0}
        onDismiss={onCloseCommentDrawer}
      >
        {commentDrawer !== undefined && (
          <>
            <View style={styles.drawerHeader}>
              <Text style={[styles.drawerTitle, { color: colors.ink }]} numberOfLines={1}>
                {commentDrawer.mode === 'create' ? t.tools.changesAddComment : t.tools.changesEditComment}
              </Text>
              <IconButton
                label={t.common.close}
                icon={X}
                dense
                onPress={onCloseCommentDrawer}
              />
            </View>

            <View style={styles.drawerMetaRow}>
              <Text style={[styles.drawerPath, { color: colors.ink }]} numberOfLines={1} ellipsizeMode="middle">
                {commentDrawer.mode === 'create' ? commentDrawer.path : commentDrawer.comment.path}
              </Text>
              <View style={[styles.inlineTurnBadge, { backgroundColor: colors.surfaceStrong }]}>
                <Text style={[styles.inlineTurnBadgeText, { color: colors.muted }]} numberOfLines={1}>
                  {formatDiffLineAnchorLabel(commentDrawer.mode === 'create' ? commentDrawer.anchor : commentDrawer.comment.anchor)}
                </Text>
              </View>
              {(commentDrawer.mode === 'create' ? commentDrawer.turnLabel : commentDrawer.comment.turnLabel) !== undefined && (
                <View style={[styles.inlineTurnBadge, { backgroundColor: colors.surfaceStrong }]}>
                  <Text style={[styles.inlineTurnBadgeText, { color: colors.muted }]} numberOfLines={1}>
                    {commentDrawer.mode === 'create' ? commentDrawer.turnLabel : commentDrawer.comment.turnLabel}
                  </Text>
                </View>
              )}
            </View>

            <View style={[styles.snippetPreviewBox, { backgroundColor: codeSurfaceColor, borderColor: colors.outlineWidth > 0 ? colors.outline : colors.border }]}>
              {(commentDrawer.mode === 'create' ? commentDrawer.hunkSnippet : commentDrawer.comment.hunkSnippet)
                .split('\n')
                .slice(0, 4)
                .map((snippetLine, idx) => {
                  const lineColor = snippetLine.startsWith('+')
                    ? colors.success
                    : snippetLine.startsWith('-')
                      ? colors.danger
                      : snippetLine.startsWith('@@')
                        ? colors.muted
                        : colors.ink
                  return (
                    <Text
                      key={idx}
                      style={[styles.snippetPreviewText, { color: lineColor }]}
                      numberOfLines={1}
                    >
                      {snippetLine}
                    </Text>
                  )
                })}
            </View>

            <ThemedTextInput
              style={[
                styles.commentInput,
                {
                  backgroundColor: colors.background,
                  borderColor: colors.outlineWidth > 0 ? colors.outline : colors.border,
                  color: colors.ink,
                },
              ]}
              value={commentDrawer.body}
              onChangeText={onChangeCommentBody}
              placeholder={t.tools.changesCommentPlaceholder}
              placeholderTextColor={colors.muted}
              multiline
              autoFocus
              textAlignVertical="top"
            />

            <View style={styles.drawerFooter}>
              {commentDrawer.mode === 'edit' && onDeleteReviewComment !== undefined ? (
                <Pressable
                  accessibilityRole="button"
                  onPress={() => {
                    onDeleteReviewComment(commentDrawer.comment.id)
                    onCloseCommentDrawer()
                  }}
                  style={({ pressed }) => [
                    styles.secondaryBarButton,
                    { backgroundColor: colors.dangerSoft },
                    pressed && [styles.pressed, colors.outlineWidth > 0 && { opacity: 0.92 }],
                  ]}
                >
                  <Trash2 size={14} color={colors.danger} />
                  <Text style={[styles.secondaryBarButtonText, { color: colors.danger, fontWeight: '600' }]}>
                    {t.tools.changesCommentDelete}
                  </Text>
                </Pressable>
              ) : (
                <View />
              )}

              <View style={styles.drawerFooterRight}>
                <Pressable
                  accessibilityRole="button"
                  onPress={onCloseCommentDrawer}
                  style={({ pressed }) => [
                    styles.ghostBarButton,
                    pressed && [styles.pressed, colors.outlineWidth > 0 && { opacity: 0.92 }],
                  ]}
                >
                  <Text style={[styles.secondaryBarButtonText, { color: colors.muted }]}>
                    {t.common.cancel}
                  </Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  disabled={commentDrawer.body.trim().length === 0}
                  onPress={onSaveComment}
                  style={({ pressed }) => [
                    styles.primaryBarButton,
                    { backgroundColor: colors.primary },
                    commentDrawer.body.trim().length === 0 && [styles.disabledButton, colors.outlineWidth > 0 && { opacity: 0.85 }],
                    pressed && commentDrawer.body.trim().length > 0 && [styles.pressed, colors.outlineWidth > 0 && { opacity: 0.92 }],
                  ]}
                >
                  <Check size={14} color={onPrimaryColor} />
                  <Text style={[styles.primaryBarButtonText, { color: onPrimaryColor }]}>
                    {t.tools.changesCommentSave}
                  </Text>
                </Pressable>
              </View>
            </View>
          </>
        )}
      </ChangesDrawerShell>

      <ChangesDrawerShell
        visible={draftDrawerOpen}
        reduceMotion={reduceMotion}
        onDismiss={onCloseDraftDrawer}
      >
        {draftDrawerOpen && (
          <>
            <View style={styles.drawerHeader}>
          <Text style={[styles.drawerTitle, { color: colors.ink }]} numberOfLines={1}>
            {t.tools.changesDraftTitle(reviewComments.length)}
          </Text>
          <View style={styles.drawerHeaderRight}>
            {onClearReviewComments !== undefined && (
              <Pressable
                accessibilityRole="button"
                onPress={() => {
                  onClearReviewComments()
                  onCloseDraftDrawer()
                }}
                style={({ pressed }) => [
                  styles.clearDraftButton,
                  { backgroundColor: colors.dangerSoft },
                  pressed && [styles.pressed, colors.outlineWidth > 0 && { opacity: 0.92 }],
                ]}
              >
                <Text style={[styles.clearDraftText, { color: colors.danger }]}>
                  {t.tools.changesDraftClearAll}
                </Text>
              </Pressable>
            )}
            <IconButton
              label={t.common.close}
              icon={X}
              dense
              onPress={onCloseDraftDrawer}
            />
          </View>
        </View>

        <ScrollView style={styles.draftList} contentContainerStyle={styles.draftListContent}>
          {reviewComments.map(comment => (
            <View
              key={comment.id}
              style={[
                styles.draftItemCard,
                { backgroundColor: colors.background, borderColor: colors.outlineWidth > 0 ? colors.outline : colors.border },
              ]}
            >
              <View style={styles.draftItemTop}>
                <Pressable
                  accessibilityRole="button"
                  onPress={() => onEditComment(comment)}
                  style={styles.draftItemMain}
                >
                  <View style={styles.drawerMetaRow}>
                    <Text style={[styles.drawerPath, { color: colors.ink }]} numberOfLines={1} ellipsizeMode="middle">
                      {comment.path}
                    </Text>
                    <View style={[styles.inlineTurnBadge, { backgroundColor: colors.surfaceStrong }]}>
                      <Text style={[styles.inlineTurnBadgeText, { color: colors.muted }]} numberOfLines={1}>
                        {formatDiffLineAnchorLabel(comment.anchor)}
                      </Text>
                    </View>
                    {comment.turnLabel !== undefined && (
                      <View style={[styles.inlineTurnBadge, { backgroundColor: colors.surfaceStrong }]}>
                        <Text style={[styles.inlineTurnBadgeText, { color: colors.muted }]} numberOfLines={1}>
                          {comment.turnLabel}
                        </Text>
                      </View>
                    )}
                  </View>
                  <Text style={[styles.draftItemBody, { color: colors.ink }]}>
                    {comment.body}
                  </Text>
                </Pressable>
                <View style={styles.draftItemActions}>
                  <IconButton
                    label={t.tools.changesEditComment}
                    icon={Pencil}
                    dense
                    onPress={() => onEditComment(comment)}
                  />
                  {onDeleteReviewComment !== undefined && (
                    <IconButton
                      label={t.tools.changesCommentDelete}
                      icon={Trash2}
                      dense
                      tint={colors.danger}
                      onPress={() => onDeleteReviewComment(comment.id)}
                    />
                  )}
                </View>
              </View>
            </View>
          ))}
        </ScrollView>

        <View style={styles.drawerFooterRight}>
          {canInsertDraftToComposer && (
            <Pressable
              accessibilityRole="button"
              onPress={onInsertDraftToComposer}
              style={({ pressed }) => [
                styles.secondaryBarButton,
                { backgroundColor: colors.surfaceStrong },
                pressed && [styles.pressed, colors.outlineWidth > 0 && { opacity: 0.92 }],
              ]}
            >
              <MessageSquarePlus size={14} color={colors.ink} />
              <Text style={[styles.secondaryBarButtonText, { color: colors.ink }]}>
                {t.tools.changesInsertToComposer}
              </Text>
            </Pressable>
          )}
          {canSubmitReviewComments && (
            <Pressable
              accessibilityRole="button"
              disabled={submittingReview}
              onPress={onSubmitReview}
              style={({ pressed }) => [
                styles.primaryBarButton,
                { backgroundColor: colors.primary },
                submittingReview && [styles.disabledButton, colors.outlineWidth > 0 && { opacity: 0.85 }],
                pressed && !submittingReview && [styles.pressed, colors.outlineWidth > 0 && { opacity: 0.92 }],
              ]}
            >
              {submittingReview
                ? <ActivityIndicator size="small" color={onPrimaryColor} style={{ transform: [{ scale: 0.75 }] }} />
                : <Send size={14} color={onPrimaryColor} />}
              <Text style={[styles.primaryBarButtonText, { color: onPrimaryColor }]}>
                {submittingReview ? t.tools.changesSendingReview : t.tools.changesSendReview}
              </Text>
            </Pressable>
          )}
            </View>
          </>
        )}
      </ChangesDrawerShell>

      <ChangesDrawerShell
        visible={showTurnDrawer}
        reduceMotion={reduceMotion}
        onDismiss={onCloseTurnDrawer}
      >
        {showTurnDrawer && (
          <>
            <View style={styles.drawerHeader}>
              <View style={styles.turnDrawerHeaderLeft}>
                <Text style={[styles.drawerTitle, { color: colors.ink }]} numberOfLines={1}>
                  {t.tools.changesSelectTurn}
                </Text>
                <View style={[styles.turnDrawerCountPill, { backgroundColor: colors.surfaceStrong }]}>
                  <Text style={[styles.turnDrawerCountText, { color: colors.muted }]}>
                    {turnsResult.turns.length}
                  </Text>
                </View>
              </View>
              <IconButton
                label={t.common.close}
                icon={X}
                dense
                onPress={onCloseTurnDrawer}
              />
            </View>

            <ScrollView style={styles.turnDrawerList} contentContainerStyle={styles.turnDrawerListContent}>
              {orderedTurns.map(turn => {
                const active = turn.turnId === effectiveTurnId
                return (
                  <Pressable
                    key={turn.turnId}
                    accessibilityRole="button"
                    accessibilityLabel={t.tools.changesTurnPill(turn.turnIndex, turn.totalAdditions, turn.totalDeletions)}
                    accessibilityState={{ selected: active }}
                    onPress={() => onSelectTurn(turn)}
                    style={({ pressed }) => [
                      styles.turnDrawerRow,
                      {
                        backgroundColor: active ? colors.primarySoft : colors.background,
                        borderColor: active ? colors.primary : colors.separator,
                        borderWidth: active ? 1 : StyleSheet.hairlineWidth,
                      },
                      pressed && [styles.pressed, colors.outlineWidth > 0 && { opacity: 0.92 }],
                    ]}
                  >
                    <View style={styles.turnDrawerRowMain}>
                      <Text
                        numberOfLines={1}
                        style={[
                          styles.turnDrawerRowTitle,
                          { color: active ? (colors.primaryStrong ?? colors.primary) : colors.ink },
                        ]}
                      >
                        {t.tools.changesTurnLabel(turn.turnIndex)}
                      </Text>
                      <Text style={[styles.turnDrawerRowMeta, { color: colors.muted }]} numberOfLines={1}>
                        {t.tools.changesSummary(turn.totalFiles)}
                      </Text>
                    </View>
                    <View style={styles.turnDrawerRowRight}>
                      {(turn.totalAdditions > 0 || turn.totalDeletions > 0) && (
                        <View style={styles.turnTriggerStats}>
                          {turn.totalAdditions > 0 && (
                            <Text style={[styles.turnTriggerStat, { color: colors.success }]}>+{turn.totalAdditions}</Text>
                          )}
                          {turn.totalDeletions > 0 && (
                            <Text style={[styles.turnTriggerStat, { color: colors.danger }]}>-{turn.totalDeletions}</Text>
                          )}
                        </View>
                      )}
                      <View style={styles.turnDrawerCheckSlot}>
                        {active && <Check size={16} color={colors.primary} strokeWidth={2.4} />}
                      </View>
                    </View>
                  </Pressable>
                )
              })}
            </ScrollView>
          </>
        )}
      </ChangesDrawerShell>
    </>
  )
}
