import { BusySendActions, type BusyActions } from './busy-send-actions'
import { ArrowUp, CircleStop, Plus, Zap } from 'lucide-react-native'
import { useCallback, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react'
import { ActivityIndicator, Pressable, Text, TextInput, View } from 'react-native'
import { useInputFocus } from '../../ui/themed-text-input'
import { strings } from '../../locales/i18n'
import type { RemoteSession } from '../../types'
import { useComposerDraftMirror } from './composer-input-mirror'
import { ComposerQuoteList } from './composer-quote-list'
import { MentionPopover, splitDraftSegments, type MentionGroup } from '../../ui/mention-popover'
import { useTheme } from '../../ui/theme-context'
import { useThemedStyles } from '../../ui/use-themed-styles'
import { ExpandCornerIcon } from '../../ui/composer-expand-icons'
import { triggerLightHaptic } from '../../ui/haptics'
import { shouldShowExpandCorner } from './composer-gate'
import { resolveHardwareEnterAction, useHardwareEnterSend } from './hardware-enter'
import { createStyles } from './styles'

type BackendChatTextKeys = Record<
  'generating' | 'messageLabel' | 'placeholder' | 'policyHint',
  { [Key in keyof typeof strings.chat]: typeof strings.chat[Key] extends string ? Key : never }[keyof typeof strings.chat]
>

// Resolve these keys during rendering so language changes use the current catalog.
export const BACKEND_CHAT_TEXT_KEYS: Partial<Record<string, BackendChatTextKeys>> & { harness: BackendChatTextKeys } = {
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

/** Soft hint threshold; the composer accepts longer input instead of silently truncating. */
const LONG_DRAFT_HINT = 12_000

/** Shared input adapter so both Agent chat and DS-Bot reuse the same composer shell. */
export type ComposerInputBridge = {
  composerInputRef?: RefObject<TextInput | null>
  mentionType: string | null
  mentionGroups: MentionGroup[]
  selection?: { start: number; end: number }
  closeMention: () => void
  onChangeText: (value: string) => void
  onSelectionChange: (event: { nativeEvent: { selection: { start: number; end: number } } }) => void
}

type Props = {
  backend?: RemoteSession['backend']
  draft: string
  quotes?: string[]
  onRemoveQuote?: (index: number) => void
  /** Optional unified top tray content (images, files, upload status, referenced chats) mounted inside composerCard. */
  headerSlot?: ReactNode
  /** Forces the two-row stacked composer layout (input above actions bar, e.g. new-session screen). */
  alwaysStacked?: boolean
  /** Optional compact accessories mounted beside `+` in the stacked actions bar (e.g. model pill, permission icon). */
  leadingAccessories?: ReactNode
  input: ComposerInputBridge
  accessibilityLabel?: string
  placeholder?: string
  highlightMentionTokens?: boolean
  replyActive: boolean
  stopping: boolean
  sending?: boolean
  /** A tracked Host command (for example `/compact`) is running. */
  commandRunning?: boolean
  hasComposerContent: boolean
  connected: boolean
  /** Text editing is local, so a dropped carrier must not lock this field. */
  editable: boolean
  composerDisabled: boolean
  sendDisabled: boolean
  compactComposer: boolean
  composerInputMaxHeight: number
  onOpenExpand?: () => void
  onOpenActions: () => void
  onOpenPrompts?: () => void
  busyActions?: BusyActions
  onSubmit: () => void
  onStop: () => void
}

export function ChatComposer({ backend, draft, quotes, onRemoveQuote, headerSlot, alwaysStacked = false, leadingAccessories, input, accessibilityLabel, placeholder,
  highlightMentionTokens = true, replyActive, stopping, sending = false, commandRunning,
  hasComposerContent, connected, editable, composerDisabled, sendDisabled, compactComposer,
  composerInputMaxHeight, onOpenExpand, onOpenActions, onOpenPrompts, busyActions, onSubmit, onStop }: Props) {
  const { colors } = useTheme()
  const focus = useInputFocus({ cursorColor: colors.accent })
  const styles = useThemedStyles(createStyles)
  const { composerInputRef, mentionType, mentionGroups, selection, closeMention, onChangeText, onSelectionChange } = input
  const firstMentionItem = mentionGroups.find(group => group.items.length > 0)?.items[0]
  // Display mirror: the store round-trip can commit a frame late, and on
  // Android a late commit flashes the pre-edit text back into the field.
  const { localDraft, localDraftRef, report } = useComposerDraftMirror(draft, onChangeText)
  const draftSegments = useMemo(() => (highlightMentionTokens ? splitDraftSegments(localDraft) : []), [localDraft, highlightMentionTokens])
  const hasTokens = useMemo(
    () => highlightMentionTokens && draftSegments.some(segment => segment.token),
    [draftSegments, highlightMentionTokens],
  )
  const inputChildren = useMemo(
    () => (hasTokens
      ? (
        <Text style={{ fontSize: 16, lineHeight: 22 }}>
          {draftSegments.map((segment, index) => (
            <Text key={index} style={segment.token ? styles.draftReference : styles.draftText}>{segment.text}</Text>
          ))}
        </Text>
      )
      : undefined),
    [styles, draftSegments, hasTokens],
  )
  const backendTextKeys = BACKEND_CHAT_TEXT_KEYS[backend ?? 'harness'] ?? BACKEND_CHAT_TEXT_KEYS.harness
  const resolvedLabel = accessibilityLabel ?? strings.chat[backendTextKeys.messageLabel]
  const resolvedPlaceholder = placeholder ?? strings.chat[backendTextKeys.placeholder]
  const [contentHeight, setContentHeight] = useState(0)
  const [wrapsInline, setWrapsInline] = useState(false)
  const hasQuotes = quotes !== undefined && quotes.length > 0
  const effectiveContentHeight = localDraft.length === 0 ? 0 : contentHeight
  const dual = busyActions && hasComposerContent && !sending
  const localInputRef = useRef<TextInput | null>(null)
  const assignInputRef = useCallback((node: TextInput | null) => {
    localInputRef.current = node
    if (composerInputRef) composerInputRef.current = node
  }, [composerInputRef])
  const hardwareEnterActionRef = useRef({
    editable,
    sendDisabled,
    sending,
    stopping,
    dual: Boolean(dual),
    busyActions,
    mentionOpen: mentionType !== null && firstMentionItem !== undefined,
    onMentionEnter: () => firstMentionItem?.onPress(),
    onSubmit,
  })
  hardwareEnterActionRef.current = {
    editable,
    sendDisabled,
    sending,
    stopping,
    dual: Boolean(dual),
    busyActions,
    mentionOpen: mentionType !== null && firstMentionItem !== undefined,
    onMentionEnter: () => firstMentionItem?.onPress(),
    onSubmit,
  }
  const hardwareEnter = useHardwareEnterSend({
    inputRef: localInputRef,
    enabled: editable,
    onTrigger: () => {
      const state = hardwareEnterActionRef.current
      const action = resolveHardwareEnterAction({
        editable: state.editable,
        sendDisabled: state.sendDisabled,
        sending: state.sending,
        stopping: state.stopping,
        busyActionsActive: state.dual,
        mentionOpen: state.mentionOpen,
      })
      if (action === 'ignore') return
      if (action === 'mention') {
        state.onMentionEnter()
        return
      }
      if (action === 'busy-preferred' && state.busyActions) {
        void state.busyActions.submit(state.busyActions.preferred)
        return
      }
      state.onSubmit()
    },
  })
  const isStacked = alwaysStacked || dual || hasQuotes || localDraft.includes('\n') || (localDraft.length > 0 && wrapsInline)
  const showExpand = isStacked && onOpenExpand !== undefined && shouldShowExpandCorner({
    draft: localDraft,
    contentHeight: effectiveContentHeight,
  })
  const showStopAndSend = (replyActive || commandRunning) && hasComposerContent
  const showPromptsButton = onOpenPrompts !== undefined && !showStopAndSend && !dual
  const hasHeaderSlot = headerSlot !== undefined && headerSlot !== null && headerSlot !== false
  const rightInlineReserve = 40
    + (showPromptsButton ? 40 : 0)
    + (showStopAndSend ? 40 : 0)
  return <>
    <View style={{ position: 'relative', zIndex: 20 }}>
      {mentionType !== null && (
        <MentionPopover groups={mentionGroups} onDismiss={closeMention} emptyText={strings.mention.noMatches} />
      )}
      <View style={[styles.composerCard, (hasQuotes || hasHeaderSlot) && styles.composerCardWithQuotes, focus.frameStyle]}>
        {(hasHeaderSlot || hasQuotes) && (
          <View style={styles.composerTray}>
            {headerSlot}
            {hasQuotes && (
              <ComposerQuoteList
                quotes={quotes}
                onRemoveQuote={onRemoveQuote}
                maxListHeight={168}
              />
            )}
          </View>
        )}
        {/* Keep the TextInput and action bar in fixed React tree positions so inline <-> stacked promotion never unmounts the input or drops IME focus. */}
        <View style={styles.composerBody}>
          {/* Measure at the actual inline width even when the input is stacked.
              Changing layout therefore cannot feed back into the wrap decision. */}
          <Text
            accessible={false}
            importantForAccessibility="no-hide-descendants"
            accessibilityElementsHidden
            pointerEvents="none"
            numberOfLines={2}
            textBreakStrategy="simple"
            style={[styles.composerInput, { position: 'absolute', left: 44, right: rightInlineReserve + 4, opacity: 0 }]}
            onTextLayout={event => setWrapsInline(event.nativeEvent.lines.length > 1)}
          >{localDraft}</Text>
          <View
            style={[
              isStacked ? styles.composerInputSlotStacked : [styles.composerInputSlotInline, { marginLeft: 40, marginRight: rightInlineReserve }],
              showExpand && styles.composerInputSlotExpandPad,
            ]}
          >
            <TextInput
              ref={assignInputRef}
              textBreakStrategy="simple"
              accessibilityLabel={resolvedLabel}
              style={[
                styles.composerInput,
                isStacked && styles.composerInputStacked,
                localDraft.length === 0 && styles.composerInputEmpty,
                compactComposer && { maxHeight: composerInputMaxHeight },
              ]}
              value={!hasTokens ? localDraft : undefined}
              onChangeText={report}
              onSelectionChange={onSelectionChange}
              onContentSizeChange={event => setContentHeight(event.nativeEvent.contentSize.height)}
              onKeyPress={({ nativeEvent }) => {
                if (nativeEvent.key === 'Backspace' && localDraftRef.current.length === 0 && quotes && quotes.length > 0) {
                  onRemoveQuote?.(quotes.length - 1)
                }
              }}
              selection={selection}
              placeholder={resolvedPlaceholder}
              placeholderTextColor={colors.muted}
              multiline
              editable={editable}
              {...focus.inputProps}
              onFocus={event => {
                focus.inputProps.onFocus?.(event)
                hardwareEnter.onFocus()
              }}
              onBlur={event => {
                focus.inputProps.onBlur?.(event)
                hardwareEnter.onBlur()
              }}
              children={inputChildren}
            />
          </View>
          <View pointerEvents="box-none" style={isStacked ? [styles.composerActionsRow, dual && styles.busySendRow] : styles.composerActionsOverlay}>
            <View style={styles.composerLeadingGroup}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={strings.chat.moreActions}
                accessibilityState={{ disabled: composerDisabled }}
                disabled={composerDisabled}
                onPress={onOpenActions}
                hitSlop={6}
                style={({ pressed }) => [styles.plusButton, pressed && styles.plusPressed, composerDisabled && styles.plusDisabled]}
              >
                <Plus size={20} color={!composerDisabled ? colors.ink : colors.disabled} />
              </Pressable>
              {isStacked && leadingAccessories}
            </View>
            <View style={[styles.composerTrailing, dual && styles.busySendTrailing]}>
              {showPromptsButton && (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={strings.chat.quickPrompts}
                  accessibilityState={{ disabled: composerDisabled }}
                  disabled={composerDisabled}
                  onPress={onOpenPrompts}
                  hitSlop={6}
                  style={({ pressed }) => [styles.composerShortcutButton, pressed && styles.plusPressed, composerDisabled && styles.plusDisabled]}
                >
                  <Zap size={19} color={!composerDisabled ? colors.ink : colors.disabled} />
                </Pressable>
              )}
              {(replyActive || commandRunning) && !hasComposerContent && !sending
                ? <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={strings.chat.stop}
                  accessibilityState={{ disabled: stopping, busy: stopping }}
                  disabled={stopping}
                  onPress={() => {
                    triggerLightHaptic()
                    onStop()
                  }}
                  hitSlop={6}
                  style={({ pressed }) => [styles.stopButton, pressed && !stopping && styles.stopPressed]}
                >
                  {stopping
                    ? <ActivityIndicator size="small" color={colors.onInverse} />
                    : <CircleStop size={18} color={colors.onInverse} />}
                </Pressable>
                : <>
                  {/* With text in the composer the primary action is the send
                    (queueing) button — tapping where Send lives must never stop
                    the running task (official InputBar behaviour). Stop stays
                    available as its own secondary button. */}
                  {showStopAndSend && (
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={strings.chat.stop}
                      accessibilityState={{ disabled: stopping, busy: stopping }}
                      disabled={stopping}
                      onPress={() => {
                        triggerLightHaptic()
                        onStop()
                      }}
                      hitSlop={6}
                      style={({ pressed }) => [styles.stopButtonSmall, pressed && !stopping && styles.stopPressed]}
                    >
                      {stopping
                        ? <ActivityIndicator size="small" color={colors.onInverse} />
                        : <CircleStop size={16} color={colors.onInverse} />}
                    </Pressable>
                  )}
                  {dual ? (
                    <BusySendActions actions={busyActions} disabled={sendDisabled || stopping} />
                  ) : (
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={strings.chat.send}
                      accessibilityState={{ disabled: sendDisabled, busy: sending }}
                      disabled={sendDisabled}
                      onPress={onSubmit}
                      hitSlop={6}
                      style={({ pressed }) => [styles.sendButton, pressed && !sendDisabled && styles.sendPressed, !sending && sendDisabled && styles.sendDisabled]}
                    >
                      {sending
                        ? <ActivityIndicator size="small" color={colors.onPrimary ?? colors.white} />
                        : <ArrowUp size={18} color={sendDisabled ? colors.subtle : (colors.onPrimary ?? colors.white)} strokeWidth={2.4} />}
                    </Pressable>
                  )}
                </>}
            </View>
          </View>
          {showExpand && (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={strings.chat.expandComposer}
              onPress={onOpenExpand}
              hitSlop={6}
              style={({ pressed }) => [styles.composerExpandCorner, pressed && styles.plusPressed]}
            >
              <ExpandCornerIcon size={15} color={colors.muted} />
            </Pressable>
          )}
        </View>
      </View>
    </View>
    {localDraft.length > LONG_DRAFT_HINT && (
      <Text style={styles.composerHint}>{strings.chat.draftLong(localDraft.length)}</Text>
    )}
    {/* The draft survives a carrier drop; say so instead of silently
        swallowing an offline send tap (the primary action stays disabled). */}
    {!connected && (localDraft.length > 0 || hasComposerContent) && (
      <Text accessibilityLiveRegion="polite" style={[styles.composerHint, styles.composerHintWarning]}>{strings.chat.offlineSendBlocked}</Text>
    )}
  </>
}
