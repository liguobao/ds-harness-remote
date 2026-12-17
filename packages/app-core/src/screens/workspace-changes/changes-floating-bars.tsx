import { ActivityIndicator, Animated, Pressable, Text, View } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { ChevronUp, MessageSquare, MessageSquarePlus, Send, X } from 'lucide-react-native'
import { strings as t } from '../../locales/i18n'
import { IconButton } from '../../ui/components'
import { triggerLightHaptic } from '../../ui/haptics'
import { motionTokens } from '../../ui/motion'
import { floatingShadow, spacing } from '../../ui/theme'
import { useTheme } from '../../ui/theme-context'
import { useEntranceAnimation } from './changes-drawer-shell'
import { styles } from './styles'

export interface ChangesFloatingBarsProps {
  showSelectionBar: boolean
  showDraftBar: boolean
  reduceMotion: boolean
  selectedAnchorLabel?: string
  selectedReference?: string
  reviewCommentsCount: number
  stagedFileCount: number
  submittingReview: boolean
  canQuoteToComposer: boolean
  canAddReviewComment: boolean
  canSubmitReviewComments: boolean
  onClearSelection: () => void
  onQuoteSelection: (reference: string) => void
  onOpenCreateComment: () => void
  onOpenDraftDrawer: () => void
  onSubmitReview: () => void
}

export function ChangesFloatingBars({
  showSelectionBar,
  showDraftBar,
  reduceMotion,
  selectedAnchorLabel,
  selectedReference,
  reviewCommentsCount,
  stagedFileCount,
  submittingReview,
  canQuoteToComposer,
  canAddReviewComment,
  canSubmitReviewComments,
  onClearSelection,
  onQuoteSelection,
  onOpenCreateComment,
  onOpenDraftDrawer,
  onSubmitReview,
}: ChangesFloatingBarsProps) {
  const { colors } = useTheme()
  const insets = useSafeAreaInsets()
  const onPrimaryColor = colors.onPrimary ?? colors.white
  const selectionBarAnim = useEntranceAnimation(showSelectionBar, 14, motionTokens.duration.micro, reduceMotion)
  const draftBarAnim = useEntranceAnimation(showDraftBar, 14, motionTokens.duration.micro, reduceMotion)

  return (
    <>
      {showSelectionBar && selectedAnchorLabel !== undefined && (
        <Animated.View
          style={[
            styles.floatingCapsule,
            {
              backgroundColor: colors.surface,
              borderColor: colors.outlineWidth > 0 ? colors.outline : colors.border,
              bottom: Math.max(spacing.sm, insets.bottom + spacing.xs),
              opacity: selectionBarAnim.opacity,
              transform: [{ translateY: selectionBarAnim.translateY }],
            },
            floatingShadow(colors, 'high'),
          ]}
        >
          <View style={styles.selectionHeaderRow}>
            <View style={[styles.selectionAnchorPill, { backgroundColor: colors.surfaceStrong }]}>
              <Text style={[styles.selectionRefText, { color: colors.ink }]} numberOfLines={1}>
                {selectedAnchorLabel}
              </Text>
            </View>
            <IconButton
              label={t.tools.changesSelectionClear}
              icon={X}
              dense
              onPress={() => {
                triggerLightHaptic()
                onClearSelection()
              }}
            />
          </View>
          <View style={styles.selectionActionRow}>
            {canQuoteToComposer && selectedReference !== undefined && (
              <Pressable
                accessibilityRole="button"
                onPress={() => {
                  triggerLightHaptic()
                  onQuoteSelection(selectedReference)
                }}
                style={({ pressed }) => [
                  styles.secondaryBarButton,
                  styles.selectionActionButton,
                  { backgroundColor: colors.surfaceStrong },
                  pressed && [styles.pressed, colors.outlineWidth > 0 && { opacity: 0.92 }],
                ]}
              >
                <MessageSquarePlus size={14} color={colors.ink} />
                <Text style={[styles.secondaryBarButtonText, { color: colors.ink, fontWeight: '600' }]} numberOfLines={1}>
                  {t.tools.changesQuoteShort}
                </Text>
              </Pressable>
            )}
            {canAddReviewComment && (
              <Pressable
                accessibilityRole="button"
                onPress={() => {
                  triggerLightHaptic()
                  onOpenCreateComment()
                }}
                style={({ pressed }) => [
                  styles.primaryBarButton,
                  styles.selectionActionPrimary,
                  { backgroundColor: colors.primary },
                  pressed && [styles.pressed, colors.outlineWidth > 0 && { opacity: 0.92 }],
                ]}
              >
                <MessageSquarePlus size={14} color={onPrimaryColor} />
                <Text style={[styles.primaryBarButtonText, { color: onPrimaryColor }]} numberOfLines={1}>
                  {t.tools.changesAddComment}
                </Text>
              </Pressable>
            )}
          </View>
        </Animated.View>
      )}

      {showDraftBar && (
        <Animated.View
          style={[
            styles.floatingCapsule,
            {
              backgroundColor: colors.surface,
              borderColor: colors.outlineWidth > 0 ? colors.outline : colors.border,
              bottom: Math.max(spacing.sm, insets.bottom + spacing.xs),
              opacity: draftBarAnim.opacity,
              transform: [{ translateY: draftBarAnim.translateY }],
            },
            floatingShadow(colors, 'high'),
          ]}
        >
          <View style={styles.draftBarRow}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`${t.tools.changesDraftOpen}: ${t.tools.changesDraftSummary(reviewCommentsCount, stagedFileCount)}`}
              onPress={() => {
                triggerLightHaptic()
                onOpenDraftDrawer()
              }}
              style={({ pressed }) => [
                styles.draftSummaryPill,
                { backgroundColor: colors.surfaceStrong },
                pressed && [styles.pressed, colors.outlineWidth > 0 && { opacity: 0.92 }],
              ]}
            >
              <MessageSquare size={14} color={colors.muted} />
              <Text style={[styles.draftSummaryText, { color: colors.ink }]} numberOfLines={1}>
                {t.tools.changesDraftSummary(reviewCommentsCount, stagedFileCount)}
              </Text>
              <ChevronUp size={14} color={colors.muted} />
            </Pressable>
            {canSubmitReviewComments && (
              <Pressable
                accessibilityRole="button"
                disabled={submittingReview}
                onPress={onSubmitReview}
                style={({ pressed }) => [
                  styles.primaryBarButton,
                  { backgroundColor: colors.primary },
                  submittingReview && styles.disabledButton,
                  pressed && !submittingReview && [styles.pressed, colors.outlineWidth > 0 && { opacity: 0.92 }],
                ]}
              >
                {submittingReview
                  ? <ActivityIndicator size="small" color={onPrimaryColor} style={{ transform: [{ scale: 0.75 }] }} />
                  : <Send size={14} color={onPrimaryColor} />}
                <Text style={[styles.primaryBarButtonText, { color: onPrimaryColor }]} numberOfLines={1}>
                  {submittingReview ? t.tools.changesSendingReview : t.tools.changesSendReview}
                </Text>
              </Pressable>
            )}
          </View>
        </Animated.View>
      )}
    </>
  )
}
