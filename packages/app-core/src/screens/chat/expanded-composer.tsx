import { BusySendActions, type BusyActions } from './busy-send-actions'
import { ArrowUp, CircleStop } from 'lucide-react-native'
import { memo, useEffect, useMemo, useRef, useState } from 'react'
import { ActivityIndicator, Animated, Easing, Pressable, StyleSheet, Text, TextInput, View } from 'react-native'
import { useInputFocus } from '../../ui/themed-text-input'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { strings } from '../../locales/i18n'
import type { RemoteSession } from '../../types'
import { CollapseCornerIcon } from '../../ui/composer-expand-icons'
import { triggerLightHaptic } from '../../ui/haptics'
import { splitDraftSegments } from '../../ui/mention-popover'
import { spacing } from '../../ui/theme'
import { useTheme } from '../../ui/theme-context'
import { useThemedStyles } from '../../ui/use-themed-styles'
import { easingCurve } from '../../ui/motion'
import { useReduceMotion } from '../../ui/use-reduce-motion'
import { type ComposerInputBridge } from './composer'
import { useComposerDraftMirror } from './composer-input-mirror'
import { ComposerQuoteList } from './composer-quote-list'
import { resolveHardwareEnterAction, useHardwareEnterSend } from './hardware-enter'
import { createStyles } from './styles'

type BackendChatTextKeys = Record<
  'generating' | 'messageLabel' | 'placeholder' | 'policyHint',
  { [Key in keyof typeof strings.chat]: typeof strings.chat[Key] extends string ? Key : never }[keyof typeof strings.chat]
>

const BACKEND_CHAT_TEXT_KEYS: Partial<Record<string, BackendChatTextKeys>> & { harness: BackendChatTextKeys } = {
  harness: { generating: 'generating', messageLabel: 'messageLabel', placeholder: 'placeholder', policyHint: 'policyHint' },
  codex: { generating: 'codexGenerating', messageLabel: 'codexMessageLabel', placeholder: 'codexPlaceholder', policyHint: 'codexPolicyHint' },
  cursor: { generating: 'cursorGenerating', messageLabel: 'cursorMessageLabel', placeholder: 'cursorPlaceholder', policyHint: 'cursorPolicyHint' },
  claude: { generating: 'claudeGenerating', messageLabel: 'claudeMessageLabel', placeholder: 'claudePlaceholder', policyHint: 'claudePolicyHint' },
  hermes: { generating: 'hermesGenerating', messageLabel: 'hermesMessageLabel', placeholder: 'hermesPlaceholder', policyHint: 'hermesPolicyHint' },
  kimi: { generating: 'kimiGenerating', messageLabel: 'kimiMessageLabel', placeholder: 'kimiPlaceholder', policyHint: 'kimiPolicyHint' },
  copilot: { generating: 'copilotGenerating', messageLabel: 'copilotMessageLabel', placeholder: 'copilotPlaceholder', policyHint: 'copilotPolicyHint' },
  opencode: { generating: 'opencodeGenerating', messageLabel: 'opencodeMessageLabel', placeholder: 'opencodePlaceholder', policyHint: 'opencodePolicyHint' },
  pi: { generating: 'piGenerating', messageLabel: 'piMessageLabel', placeholder: 'piPlaceholder', policyHint: 'piPolicyHint' },
  antigravity: { generating: 'antigravityGenerating', messageLabel: 'antigravityMessageLabel', placeholder: 'antigravityPlaceholder', policyHint: 'antigravityPolicyHint' },
}

export type ExpandedComposerProps = {
  visible: boolean
  onClose: () => void
  backend?: RemoteSession['backend']
  draft: string
  quotes?: string[]
  onRemoveQuote?: (index: number) => void
  hasAttachments?: boolean
  input: Pick<ComposerInputBridge, 'selection' | 'onChangeText' | 'onSelectionChange'>
  accessibilityLabel?: string
  placeholder?: string
  highlightMentionTokens?: boolean
  replyActive: boolean
  stopping: boolean
  sending?: boolean
  sendDisabled: boolean
  busyActions?: BusyActions
  onSubmit: () => void
  onStop: () => void
}

export const ExpandedComposer = memo(function ExpandedComposer(props: ExpandedComposerProps) {
  const [active, setActive] = useState(props.visible)
  if (props.visible && !active) {
    setActive(true)
  }
  if (!active) return null
  return <ExpandedComposerContent {...props} onExitComplete={() => setActive(false)} />
})

function ExpandedComposerContent({
  visible,
  onClose,
  onExitComplete,
  backend,
  draft,
  quotes,
  onRemoveQuote,
  hasAttachments,
  input,
  accessibilityLabel,
  placeholder,
  highlightMentionTokens = true,
  replyActive,
  stopping,
  sending = false,
  sendDisabled,
  busyActions,
  onSubmit,
  onStop,
}: ExpandedComposerProps & { onExitComplete: () => void }) {
  const { colors } = useTheme()
  const focus = useInputFocus({ cursorColor: colors.accent })
  const styles = useThemedStyles(createStyles)
  const insets = useSafeAreaInsets()
  // Same display mirror as the inline composer: the store round-trip can
  // commit a frame late and flash deleted text back on Android.
  const { localDraft, report } = useComposerDraftMirror(draft, input.onChangeText)
  const hasContent = localDraft.trim().length > 0 || (quotes?.length ?? 0) > 0 || Boolean(hasAttachments)
  const { selection, onChangeText: _onChangeText, onSelectionChange } = input
  void _onChangeText
  const showTokenHighlight = highlightMentionTokens !== false
  const draftSegments = useMemo(() => (showTokenHighlight ? splitDraftSegments(localDraft) : []), [localDraft, showTokenHighlight])
  const backendTextKeys = BACKEND_CHAT_TEXT_KEYS[backend ?? 'harness'] ?? BACKEND_CHAT_TEXT_KEYS.harness
  const resolvedLabel = accessibilityLabel ?? strings.chat[backendTextKeys.messageLabel]
  const resolvedPlaceholder = placeholder ?? strings.chat[backendTextKeys.placeholder]
  const reduceMotion = useReduceMotion()
  const [mounted, setMounted] = useState(visible)
  const entrance = useRef(new Animated.Value(visible ? 1 : 0)).current
  const inputRef = useRef<TextInput | null>(null)
  const dual = busyActions !== undefined && hasContent && !sending
  const hardwareEnterActionRef = useRef({
    visible,
    sendDisabled,
    sending,
    stopping,
    dual,
    busyActions,
    onSubmit,
    onClose,
  })
  hardwareEnterActionRef.current = {
    visible,
    sendDisabled,
    sending,
    stopping,
    dual,
    busyActions,
    onSubmit,
    onClose,
  }
  const hardwareEnter = useHardwareEnterSend({
    inputRef,
    enabled: visible,
    onTrigger: () => {
      const state = hardwareEnterActionRef.current
      const action = resolveHardwareEnterAction({
        editable: state.visible,
        sendDisabled: state.sendDisabled,
        sending: state.sending,
        stopping: state.stopping,
        busyActionsActive: state.dual,
      })
      if (action === 'ignore') return
      if (action === 'busy-preferred' && state.busyActions) {
        void state.busyActions.submit(state.busyActions.preferred).then(sent => {
          if (sent) state.onClose()
        })
        return
      }
      state.onSubmit()
      state.onClose()
    },
  })

  useEffect(() => {
    if (visible) {
      setMounted(true)
      entrance.stopAnimation()
      entrance.setValue(0)
      const animation = Animated.timing(entrance, {
        toValue: 1,
        duration: reduceMotion ? 110 : 240,
        easing: Easing.bezier(...easingCurve('expand')),
        useNativeDriver: true,
      })
      animation.start()
      return () => animation.stop()
    }
    if (!mounted) return
    entrance.stopAnimation()
    const animation = Animated.timing(entrance, {
      toValue: 0,
      duration: reduceMotion ? 90 : 170,
      easing: Easing.bezier(...easingCurve('retreat')),
      useNativeDriver: true,
    })
    animation.start(({ finished }) => {
      if (finished) {
        setMounted(false)
        onExitComplete()
      }
    })
    return () => animation.stop()
  }, [visible, mounted, entrance, reduceMotion, onExitComplete])

  if (!mounted) {
    return null
  }

  return (
    <View style={styles.expandedComposerOverlay} pointerEvents="box-none">
      <Animated.View style={[styles.expandedComposerBackdrop, { opacity: entrance }]}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={strings.chat.collapseComposer}
          onPress={onClose}
          style={StyleSheet.absoluteFill}
        />
      </Animated.View>
      <Animated.View
        style={[styles.expandedComposerCard, {
          marginTop: insets.top + spacing.md,
          paddingBottom: Math.max(spacing.sm, insets.bottom),
          opacity: entrance,
          transform: [
            {
              translateY: entrance.interpolate({
                inputRange: [0, 1],
                outputRange: [reduceMotion ? 0 : 28, 0],
              }),
            },
          ],
        }]}
      >
        <View style={styles.expandedComposerHeader}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={strings.chat.collapseComposer}
            onPress={onClose}
            hitSlop={8}
            style={({ pressed }) => [styles.expandedCollapseButton, pressed && styles.plusPressed]}
          >
            <CollapseCornerIcon size={18} color={colors.ink} />
          </Pressable>
        </View>

        {quotes && quotes.length > 0 && (
          <View style={styles.expandedQuotesWrap}>
            <ComposerQuoteList
              quotes={quotes}
              onRemoveQuote={onRemoveQuote}
              maxListHeight={220}
            />
          </View>
        )}

        <View style={[styles.expandedInputContainer, focus.frameStyle]}>
          <TextInput
            ref={inputRef}
            accessibilityLabel={resolvedLabel}
            style={styles.expandedTextInput}
            value={showTokenHighlight ? undefined : localDraft}
            onChangeText={report}
            onSelectionChange={onSelectionChange}
            selection={selection}
            placeholder={resolvedPlaceholder}
            placeholderTextColor={colors.muted}
            multiline
            autoFocus
            {...focus.inputProps}
            onFocus={event => {
              focus.inputProps.onFocus?.(event)
              hardwareEnter.onFocus()
            }}
            onBlur={event => {
              focus.inputProps.onBlur?.(event)
              hardwareEnter.onBlur()
            }}
          >
            {showTokenHighlight ? (
              <Text>
                {draftSegments.map((segment, index) => (
                  <Text key={index} style={segment.token ? styles.draftReference : styles.draftText}>
                    {segment.text}
                  </Text>
                ))}
              </Text>
            ) : undefined}
          </TextInput>
        </View>

        <View style={[styles.expandedFooter, busyActions && styles.busySendTrailing]}>
          {replyActive && (!hasContent || busyActions) && !sending && (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={strings.chat.stop}
              accessibilityState={{ disabled: stopping, busy: stopping }}
              disabled={stopping}
              onPress={() => {
                triggerLightHaptic()
                onStop()
              }}
              style={({ pressed }) => [styles.stopButton, pressed && !stopping && styles.stopPressed]}
            >
              {stopping ? (
                <ActivityIndicator size="small" color={colors.onInverse} />
              ) : (
                <CircleStop size={20} color={colors.onInverse} />
              )}
            </Pressable>
          )}
          {busyActions && hasContent && !sending ? (
            <BusySendActions actions={busyActions} disabled={sendDisabled || stopping} onClose={onClose} />
          ) : (!replyActive || hasContent || sending) && (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={strings.chat.send}
              accessibilityState={{ disabled: sendDisabled, busy: sending }}
              disabled={sendDisabled}
              onPress={() => {
                onSubmit()
                onClose()
              }}
              style={({ pressed }) => [styles.sendButton, pressed && !sendDisabled && styles.sendPressed, !sending && sendDisabled && styles.sendDisabled]}
            >
              {sending ? (
                <ActivityIndicator size="small" color={colors.onPrimary ?? colors.white} />
              ) : (
                <ArrowUp size={20} color={sendDisabled ? colors.subtle : (colors.onPrimary ?? colors.white)} strokeWidth={2.4} />
              )}
            </Pressable>
          )}
        </View>
      </Animated.View>
    </View>
  )
}
