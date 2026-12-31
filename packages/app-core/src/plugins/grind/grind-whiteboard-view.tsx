import { useCallback, useEffect, useState } from 'react'
import { Image, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native'
import {
  ArrowRight,
  Bookmark,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  FlaskConical,
  HelpCircle,
  MessageSquare,
  Monitor,
  NotebookPen,
  Play,
  Send,
  Sparkles,
} from 'lucide-react-native'
import { strings } from '../../locales/i18n'
import type {
  GrindLabArtSummary,
  GrindLectureEffort,
  GrindLectureJot,
  GrindLectureNode,
  GrindLectureState,
} from '../../services/grind-catalog'
import { useGrindStore } from '../../state/grind-store'
import { Button } from '../../ui/components'
import { radius, spacing, type } from '../../ui/theme'
import { useTheme, type ThemeColors } from '../../ui/theme-context'
import { useThemedStyles } from '../../ui/use-themed-styles'

export interface GrindWhiteboardViewProps {
  topicId: string
  lectureState?: GrindLectureState
  jots: readonly GrindLectureJot[]
  efforts: readonly GrindLectureEffort[]
  labArt?: GrindLabArtSummary
  busy: boolean
}

type InteractionMode = 'guess' | 'reply' | 'question' | 'retell'

function RestrictedLectureImage({ pick, topicId }: { pick: string; topicId: string }) {
  const styles = useThemedStyles(createStyles)
  const [uri, setUri] = useState<string>()

  useEffect(() => {
    let active = true
    const controller = new AbortController()
    void useGrindStore.getState().loadPicture(pick, topicId, controller.signal).then(dataUri => {
      if (active && dataUri !== undefined) setUri(dataUri)
    })
    return () => {
      active = false
      controller.abort()
    }
  }, [pick, topicId])

  if (uri === undefined) return null

  return (
    <View style={styles.pictureBox}>
      <Image
        source={{ uri }}
        style={styles.pictureImage}
        resizeMode="contain"
        accessibilityLabel={strings.grind.pictureRestrictedLabel}
      />
      <Text style={styles.pictureCaption}>{strings.grind.pictureRestrictedLabel}</Text>
    </View>
  )
}

function Tier2LabFallbackCard({
  node,
  labArt,
  busy,
  onContinue,
}: {
  node: GrindLectureNode
  labArt?: GrindLabArtSummary
  busy: boolean
  onContinue: () => void
}) {
  const styles = useThemedStyles(createStyles)
  const { colors } = useTheme()
  const goal = node.labGoal ?? labArt?.goal ?? node.title ?? strings.grind.tier2Title
  const params = node.labParams.length > 0 ? node.labParams : (labArt?.params ?? [])
  const findings = node.labFindings ?? labArt?.findings ?? (node.content.length > 0 ? node.content : undefined)

  return (
    <View style={styles.tier2Card}>
      <View style={styles.tier2Header}>
        <View style={styles.tier2Badge}>
          <FlaskConical size={13} color={colors.warning} />
          <Text style={styles.tier2BadgeText}>{strings.grind.tier2Badge}</Text>
        </View>
        <Text style={styles.tier2Title}>{node.title ?? labArt?.title ?? strings.grind.tier2Title}</Text>
      </View>

      <View style={styles.tier2Section}>
        <Text style={styles.tier2Label}>{strings.grind.tier2GoalLabel}</Text>
        <Text style={styles.tier2Value}>{goal}</Text>
      </View>

      {params.length > 0 && (
        <View style={styles.tier2Section}>
          <Text style={styles.tier2Label}>{strings.grind.tier2ParamsLabel}</Text>
          {params.map((item, idx) => (
            <Text key={`${idx}-${item}`} style={styles.tier2Bullet}>• {item}</Text>
          ))}
        </View>
      )}

      {findings !== undefined && (
        <View style={styles.tier2Section}>
          <Text style={styles.tier2Label}>{strings.grind.tier2FindingsLabel}</Text>
          <Text style={styles.tier2Value}>{findings}</Text>
        </View>
      )}

      <View style={styles.desktopNoticeBox}>
        <Monitor size={15} color={colors.muted} />
        <Text style={styles.desktopNoticeText}>{strings.grind.tier2DesktopNotice}</Text>
      </View>

      <Button
        label={strings.grind.tier2ContinueButton}
        icon={ArrowRight}
        variant="primary"
        loading={busy}
        disabled={busy}
        onPress={onContinue}
      />
    </View>
  )
}

export function GrindWhiteboardView({
  topicId,
  lectureState,
  jots,
  efforts,
  labArt,
  busy,
}: GrindWhiteboardViewProps) {
  const styles = useThemedStyles(createStyles)
  const { colors } = useTheme()
  const [interactionMode, setInteractionMode] = useState<InteractionMode>('question')
  const [interactionInput, setInteractionInput] = useState('')
  const [jotInput, setJotInput] = useState('')

  const performLectureAction = useCallback(async (subpath: string, payload?: Record<string, unknown>) => {
    return await useGrindStore.getState().performLectureAction(subpath, payload)
  }, [])

  const handleSubmitInteraction = useCallback(async () => {
    const text = interactionInput.trim()
    if (text.length === 0 || busy) return
    const ok = await performLectureAction(interactionMode, { text, content: text, message: text })
    if (ok) setInteractionInput('')
  }, [interactionInput, interactionMode, busy, performLectureAction])

  const handleAddJot = useCallback(async () => {
    const text = jotInput.trim()
    if (text.length === 0 || busy) return
    const ok = await performLectureAction('jots', { text, content: text })
    if (ok) setJotInput('')
  }, [jotInput, busy, performLectureAction])

  if (!lectureState || !lectureState.active) {
    return (
      <View style={styles.emptyCard}>
        <Sparkles size={24} color={colors.primary} />
        <Text style={styles.emptyTitle}>{strings.grind.whiteboardTitle}</Text>
        <Button
          label={strings.grind.startLecture}
          icon={Play}
          variant="primary"
          loading={busy}
          disabled={busy}
          onPress={() => void performLectureAction('start', {})}
        />
      </View>
    )
  }

  const totalSteps = Math.max(1, lectureState.totalSteps)
  const currentStep = Math.min(totalSteps, lectureState.cursor + 1)
  const visibleNodes = lectureState.nodes.length > 0
    ? lectureState.nodes.slice(0, Math.max(1, lectureState.cursor + 1))
    : []

  return (
    <View style={styles.container}>
      <View style={styles.stepBar}>
        <Text style={styles.stepLabel}>{strings.grind.stepProgress(currentStep, totalSteps)}</Text>
        <View style={styles.stepActions}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={strings.grind.prevStep}
            disabled={busy || lectureState.cursor <= 0}
            onPress={() => void performLectureAction('cursor', { cursor: Math.max(0, lectureState.cursor - 1) })}
            style={({ pressed }) => [
              styles.stepButton,
              (busy || lectureState.cursor <= 0) && styles.disabled,
              pressed && styles.pressed,
            ]}
          >
            <ChevronLeft size={16} color={colors.ink} />
            <Text style={styles.stepButtonText}>{strings.grind.prevStep}</Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={strings.grind.nextStep}
            disabled={busy || lectureState.cursor + 1 >= totalSteps}
            onPress={() => void performLectureAction('cursor', { cursor: Math.min(totalSteps - 1, lectureState.cursor + 1) })}
            style={({ pressed }) => [
              styles.stepButton,
              (busy || lectureState.cursor + 1 >= totalSteps) && styles.disabled,
              pressed && styles.pressed,
            ]}
          >
            <Text style={styles.stepButtonText}>{strings.grind.nextStep}</Text>
            <ChevronRight size={16} color={colors.ink} />
          </Pressable>
        </View>
      </View>

      {lectureState.anchors.length > 0 && (
        <View style={styles.anchorSection}>
          <Text style={styles.subLabel}>{strings.grind.anchorsTitle}</Text>
          <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.anchorRow}>
            {lectureState.anchors.map(anchor => (
              <Pressable
                key={anchor.id}
                accessibilityRole="button"
                accessibilityState={{ selected: anchor.active === true }}
                disabled={busy}
                onPress={() => void performLectureAction('anchor', { anchor: anchor.id, anchorId: anchor.id })}
                style={({ pressed }) => [
                  styles.anchorChip,
                  anchor.active && styles.anchorChipActive,
                  pressed && styles.pressed,
                ]}
              >
                <Bookmark size={12} color={anchor.active ? colors.primary : colors.muted} />
                <Text style={[styles.anchorText, anchor.active && styles.anchorTextActive]}>{anchor.label}</Text>
              </Pressable>
            ))}
          </ScrollView>
        </View>
      )}

      <View style={styles.nodeList}>
        {visibleNodes.map(node => {
          if (node.tier === 'tier2') {
            return (
              <Tier2LabFallbackCard
                key={node.id}
                node={node}
                labArt={labArt}
                busy={busy}
                onContinue={() => void performLectureAction('continue', {})}
              />
            )
          }

          return (
            <View key={node.id} style={styles.tier1Card}>
              {node.title !== undefined && <Text style={styles.nodeTitle}>{node.title}</Text>}
              {node.content.length > 0 && (
                <Text style={styles.nodeBody} selectable>{node.content}</Text>
              )}
              {node.formula !== undefined && (
                <View style={styles.formulaBox}>
                  <Text style={styles.formulaLabel}>{strings.grind.formulaLabel}</Text>
                  <Text style={styles.formulaText} selectable>{node.formula}</Text>
                </View>
              )}
              {node.keypoints.length > 0 && (
                <View style={styles.keypointsBox}>
                  <Text style={styles.subLabel}>{strings.grind.keypointsTitle}</Text>
                  {node.keypoints.map((point, idx) => (
                    <Text key={`${node.id}-kp-${idx}`} style={styles.keypointItem}>• {point}</Text>
                  ))}
                </View>
              )}
              {node.picturePick !== undefined && (
                <RestrictedLectureImage pick={node.picturePick} topicId={topicId} />
              )}
            </View>
          )
        })}
      </View>

      <Button
        label={strings.grind.continueStep}
        icon={ArrowRight}
        variant="primary"
        loading={busy}
        disabled={busy}
        onPress={() => void performLectureAction('continue', {})}
      />

      <View style={styles.panelCard}>
        <View style={styles.modeChipRow}>
          {(['guess', 'reply', 'question', 'retell'] as const).map(mode => {
            const active = interactionMode === mode
            const label = mode === 'guess'
              ? strings.grind.interactionGuess
              : mode === 'reply'
                ? strings.grind.interactionReply
                : mode === 'question'
                  ? strings.grind.interactionQuestion
                  : strings.grind.interactionRetell
            return (
              <Pressable
                key={mode}
                accessibilityRole="button"
                accessibilityState={{ selected: active }}
                onPress={() => setInteractionMode(mode)}
                style={[styles.modeChip, active && styles.modeChipActive]}
              >
                <Text style={[styles.modeChipText, active && styles.modeChipTextActive]}>{label}</Text>
              </Pressable>
            )
          })}
        </View>
        <View style={styles.inputRow}>
          <TextInput
            value={interactionInput}
            onChangeText={setInteractionInput}
            placeholder={strings.grind.inputPlaceholder}
            placeholderTextColor={colors.subtle}
            style={styles.textInput}
            editable={!busy}
            multiline
          />
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={strings.grind.send}
            disabled={busy || interactionInput.trim().length === 0}
            onPress={() => void handleSubmitInteraction()}
            style={({ pressed }) => [
              styles.sendBtn,
              (busy || interactionInput.trim().length === 0) && styles.disabled,
              pressed && styles.pressed,
            ]}
          >
            <Send size={16} color={colors.onInverse} />
          </Pressable>
        </View>
      </View>

      <View style={styles.panelCard}>
        <View style={styles.panelHeader}>
          <NotebookPen size={15} color={colors.ink} />
          <Text style={styles.panelTitle}>{strings.grind.jotsTitle}</Text>
        </View>
        {jots.map(jot => (
          <View key={jot.id} style={styles.listItem}>
            <Text style={styles.listItemText}>{jot.text}</Text>
          </View>
        ))}
        <View style={styles.inputRow}>
          <TextInput
            value={jotInput}
            onChangeText={setJotInput}
            placeholder={strings.grind.addJotPlaceholder}
            placeholderTextColor={colors.subtle}
            style={styles.textInput}
            editable={!busy}
          />
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={strings.grind.addJot}
            disabled={busy || jotInput.trim().length === 0}
            onPress={() => void handleAddJot()}
            style={({ pressed }) => [
              styles.sendBtn,
              (busy || jotInput.trim().length === 0) && styles.disabled,
              pressed && styles.pressed,
            ]}
          >
            <MessageSquare size={15} color={colors.onInverse} />
          </Pressable>
        </View>
      </View>

      {efforts.length > 0 && (
        <View style={styles.panelCard}>
          <View style={styles.panelHeader}>
            <HelpCircle size={15} color={colors.ink} />
            <Text style={styles.panelTitle}>{strings.grind.effortsTitle}</Text>
          </View>
          {efforts.map(effort => (
            <View key={effort.id} style={styles.effortItem}>
              {effort.response !== undefined && (
                <Text style={styles.effortResponse}>{effort.response}</Text>
              )}
              {effort.feedback !== undefined && (
                <View style={styles.effortFeedbackRow}>
                  {effort.correct === true && <CheckCircle2 size={14} color={colors.success} />}
                  <Text style={styles.effortFeedback}>{effort.feedback}</Text>
                </View>
              )}
            </View>
          ))}
        </View>
      )}
    </View>
  )
}

function createStyles(colors: ThemeColors) {
  return StyleSheet.create({
    container: { gap: spacing.md },
    emptyCard: {
      backgroundColor: colors.card,
      borderRadius: radius.lg,
      borderWidth: colors.outlineWidth > 0 ? colors.outlineWidth : StyleSheet.hairlineWidth,
      borderColor: colors.outlineWidth > 0 ? colors.outline : colors.border,
      padding: spacing.xl,
      alignItems: 'center',
      gap: spacing.md,
    },
    emptyTitle: { ...type.title, fontSize: 16, color: colors.ink },
    stepBar: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      backgroundColor: colors.card,
      borderRadius: radius.md,
      borderWidth: colors.outlineWidth > 0 ? colors.outlineWidth : StyleSheet.hairlineWidth,
      borderColor: colors.outlineWidth > 0 ? colors.outline : colors.border,
      paddingHorizontal: spacing.md,
      paddingVertical: spacing.xs + 2,
    },
    stepLabel: { ...type.caption, fontWeight: '600', color: colors.ink },
    stepActions: { flexDirection: 'row', alignItems: 'center', gap: spacing.xs },
    stepButton: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 2,
      paddingHorizontal: spacing.sm,
      paddingVertical: 4,
      borderRadius: radius.sm,
      backgroundColor: colors.surfaceStrong,
    },
    stepButtonText: { ...type.caption, fontWeight: '600', color: colors.ink },
    anchorSection: { gap: spacing.xs },
    subLabel: { ...type.caption, fontWeight: '600', color: colors.muted },
    anchorRow: { gap: spacing.xs },
    anchorChip: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 4,
      paddingHorizontal: spacing.sm,
      paddingVertical: 5,
      borderRadius: radius.pill,
      backgroundColor: colors.surfaceStrong,
      borderWidth: colors.outlineWidth > 0 ? colors.outlineWidth : StyleSheet.hairlineWidth,
      borderColor: colors.outlineWidth > 0 ? colors.outline : colors.border,
    },
    anchorChipActive: { backgroundColor: colors.primarySoft, borderColor: colors.primary },
    anchorText: { ...type.caption, color: colors.ink },
    anchorTextActive: { color: colors.primary, fontWeight: '600' },
    nodeList: { gap: spacing.sm },
    tier1Card: {
      backgroundColor: colors.card,
      borderRadius: radius.lg,
      borderWidth: colors.outlineWidth > 0 ? colors.outlineWidth : StyleSheet.hairlineWidth,
      borderColor: colors.outlineWidth > 0 ? colors.outline : colors.border,
      padding: spacing.md,
      gap: spacing.sm,
    },
    nodeTitle: { ...type.title, fontSize: 16, color: colors.ink },
    nodeBody: { ...type.body, color: colors.ink, lineHeight: 22 },
    formulaBox: {
      backgroundColor: colors.surfaceStrong,
      borderRadius: radius.md,
      padding: spacing.sm,
      gap: 4,
    },
    formulaLabel: { ...type.caption, fontWeight: '600', color: colors.muted },
    formulaText: { ...type.body, fontFamily: 'monospace', color: colors.ink },
    keypointsBox: { gap: 4, paddingTop: spacing.xs },
    keypointItem: { ...type.body, fontSize: 14, color: colors.ink, lineHeight: 20 },
    pictureBox: {
      borderRadius: radius.md,
      overflow: 'hidden',
      backgroundColor: colors.surfaceStrong,
      padding: spacing.xs,
      gap: 4,
    },
    pictureImage: { width: '100%', height: 180, borderRadius: radius.sm },
    pictureCaption: { ...type.caption, color: colors.muted, textAlign: 'center' },
    tier2Card: {
      backgroundColor: colors.card,
      borderRadius: radius.lg,
      borderWidth: colors.outlineWidth > 0 ? colors.outlineWidth : 1,
      borderColor: colors.warning,
      padding: spacing.md,
      gap: spacing.sm,
    },
    tier2Header: { gap: spacing.xs },
    tier2Badge: {
      alignSelf: 'flex-start',
      flexDirection: 'row',
      alignItems: 'center',
      gap: 4,
      backgroundColor: colors.warningSoft,
      paddingHorizontal: spacing.sm,
      paddingVertical: 3,
      borderRadius: radius.pill,
    },
    tier2BadgeText: { ...type.caption, fontWeight: '700', color: colors.warning },
    tier2Title: { ...type.title, fontSize: 16, color: colors.ink },
    tier2Section: { gap: 2 },
    tier2Label: { ...type.caption, fontWeight: '600', color: colors.muted },
    tier2Value: { ...type.body, fontSize: 14, color: colors.ink, lineHeight: 20 },
    tier2Bullet: { ...type.body, fontSize: 14, color: colors.ink, lineHeight: 20 },
    desktopNoticeBox: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.xs,
      backgroundColor: colors.surfaceStrong,
      borderRadius: radius.md,
      padding: spacing.sm,
    },
    desktopNoticeText: { ...type.caption, color: colors.muted, flex: 1, lineHeight: 18 },
    panelCard: {
      backgroundColor: colors.card,
      borderRadius: radius.lg,
      borderWidth: colors.outlineWidth > 0 ? colors.outlineWidth : StyleSheet.hairlineWidth,
      borderColor: colors.outlineWidth > 0 ? colors.outline : colors.border,
      padding: spacing.md,
      gap: spacing.sm,
    },
    panelHeader: { flexDirection: 'row', alignItems: 'center', gap: spacing.xs },
    panelTitle: { ...type.caption, fontWeight: '700', color: colors.ink },
    modeChipRow: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.xs },
    modeChip: {
      paddingHorizontal: spacing.sm,
      paddingVertical: 5,
      borderRadius: radius.pill,
      backgroundColor: colors.surfaceStrong,
    },
    modeChipActive: { backgroundColor: colors.primarySoft },
    modeChipText: { ...type.caption, color: colors.muted, fontWeight: '600' },
    modeChipTextActive: { color: colors.primary },
    inputRow: { flexDirection: 'row', alignItems: 'flex-end', gap: spacing.xs },
    textInput: {
      flex: 1,
      minHeight: 38,
      maxHeight: 100,
      backgroundColor: colors.surface,
      borderRadius: radius.md,
      borderWidth: colors.outlineWidth > 0 ? colors.outlineWidth : StyleSheet.hairlineWidth,
      borderColor: colors.outlineWidth > 0 ? colors.outline : colors.border,
      paddingHorizontal: spacing.sm,
      paddingVertical: spacing.xs + 2,
      ...type.caption,
      color: colors.ink,
    },
    sendBtn: {
      width: 38,
      height: 38,
      borderRadius: radius.md,
      backgroundColor: colors.primary,
      alignItems: 'center',
      justifyContent: 'center',
    },
    listItem: {
      backgroundColor: colors.surfaceStrong,
      borderRadius: radius.sm,
      paddingHorizontal: spacing.sm,
      paddingVertical: spacing.xs + 2,
    },
    listItemText: { ...type.caption, color: colors.ink, lineHeight: 18 },
    effortItem: {
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: colors.separator,
      paddingTop: spacing.xs,
      gap: 4,
    },
    effortResponse: { ...type.caption, color: colors.muted },
    effortFeedbackRow: { flexDirection: 'row', alignItems: 'flex-start', gap: 6 },
    effortFeedback: { ...type.caption, color: colors.ink, flex: 1, lineHeight: 18 },
    disabled: { opacity: 0.45 },
    pressed: { opacity: 0.8 },
  })
}
