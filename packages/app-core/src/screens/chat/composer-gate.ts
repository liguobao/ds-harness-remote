/**
 * Composer availability rules for the chat input.
 *
 * Editing is a local operation: a dropped carrier must never lock the
 * `TextInput`, otherwise the draft cannot be continued while the Host is
 * unreachable. Sending still requires the authenticated channel, so an offline
 * tap must leave the draft untouched instead of entering the submit path that
 * clears it before `sendMessage` runs.
 */

/** Reason a send attempt must not start. */
export type SubmitIntent = 'submit' | 'offline' | 'ignore'

export type SubmitGateInput = {
  /** Authenticated Host channel (Harness/ACP/CodeX ready). */
  connected: boolean
  /** Connection plus per-backend readiness and no blocking session action. */
  sendReady: boolean
  permissionSelecting: boolean
  /** A prompt upload is already in flight. */
  uploading: boolean
  /** Live draft/quotes/images/files produced by the caller, not the render closure. */
  hasContent: boolean
}

export type ComposerEditGateInput = {
  permissionSelecting: boolean
  uploading: boolean
}

/**
 * Editing stays available while the Host is unreachable; only composer-local
 * blocking states (permission switch, in-flight upload) lock the input.
 */
export function composerEditable(input: ComposerEditGateInput): boolean {
  return !input.permissionSelecting && !input.uploading
}

/**
 * `offline` means the tap was deliberate but cannot be delivered: the caller
 * must return before clearing the draft or creating an optimistic row.
 */
export function submitIntent(input: SubmitGateInput): SubmitIntent {
  if (input.uploading || !input.hasContent) return 'ignore'
  if (!input.connected) return 'offline'
  if (!input.sendReady || input.permissionSelecting) return 'ignore'
  return 'submit'
}

/**
 * Blank sessions retain the data-policy note when vertical space allows,
 * while active chats keep the bottom bar compact without extra footer lines.
 */
export function policyHintVisible(input: { showPolicyHint: boolean; compactComposer: boolean }): boolean {
  return input.showPolicyHint && !input.compactComposer
}

export type QuickPromptActionMode = 'fill' | 'send'

export function isQuickPromptActionMode(value: unknown): value is QuickPromptActionMode {
  return value === 'fill' || value === 'send'
}

export type BusySendMode = 'queue' | 'steer'

export function isBusySendMode(value: unknown): value is BusySendMode {
  return value === 'queue' || value === 'steer'
}

export function resolveHarnessSendMode(input: {
  running: boolean
  preferredMode: BusySendMode
}): BusySendMode {
  return input.running ? input.preferredMode : 'queue'
}

/**
 * Composer input metrics, mirrored from `composerInput` in `screens/chat/styles.ts`
 * (`lineHeight: 22`, `paddingTop`/`paddingBottom: 7`). The line height is scaled by
 * the system font size (Android `toPixelFromSP`, iOS `effectiveFontSizeMultiplier`),
 * so a single line's content height must be derived at render time: a fixed
 * threshold reads one line as an overflow at large accessibility font sizes, which
 * latches the stacked layout for every non-empty draft.
 */
export const COMPOSER_INPUT_LINE_HEIGHT = 22
export const COMPOSER_INPUT_VERTICAL_PADDING = 14
export const COMPOSER_INPUT_FONT_SIZE = 16
/** Slack above the measured single-line height so fractional metrics do not trip the gate. */
const SINGLE_LINE_SLACK = 8

/**
 * Overflow threshold: the measured single-line content height (scaled line
 * height + vertical padding) plus a small slack. A measurement above it means
 * the draft needs more than one line.
 */
export function singleLineOverflowThreshold(fontScale: number): number {
  return Math.round(COMPOSER_INPUT_LINE_HEIGHT * fontScale)
    + COMPOSER_INPUT_VERTICAL_PADDING
    + SINGLE_LINE_SLACK
}

/**
 * Draft length that certainly fits one inline line whatever the content is:
 * 8 wide CJK glyphs at 16px are ~128dp, below the narrowest inline text width.
 *
 * A character-count bound derived from a measured wrap (`floor(L / N)`) is NOT
 * sound for mixed text: the widest line of a CJK + Latin draft can be filled
 * with narrow glyphs, so `floor(L / N)` may exceed how many wide characters
 * actually fit, and demoting at that length wraps the inline slot and
 * re-promotes — a visible blink right at the one-line boundary.
 *
 * Width budget: a 320dp window gives the inline slot 140dp of text
 * (320 - 32 wrap padding - 20 card padding - 40 left margin - 80 right reserve
 * - 8 slot padding), so 8 CJK glyphs at `fontSize` 16 leave 12dp of headroom.
 * Narrower windows (split screen, free-form) can fall below that; the
 * `blockedDemoteLength` guard then keeps the layout stable. Callers scale this
 * down with the platform font scale.
 */
export const SAFE_INLINE_LENGTH = 8

/**
 * Track whether the composer should promote from inline single-row mode
 * (`[+] [Input] [⚡] [↑]`) to the two-row stacked layout (`[Input]` above
 * `[+] ... [⚡] [↑]`).
 *
 * The inline slot is much narrower than the stacked slot, so the same draft
 * can wrap to three lines inline yet fit on one line stacked. A hysteresis
 * tied to the draft length at the promote point flips on every keystroke
 * while deleting: the stacked layout measures "one line", the gate drops back
 * to inline, the narrow slot wraps again and re-promotes. Instead:
 *
 * - any measurement that overflows one line (inline or newline/quote-forced
 *   stacked) latches the stacked layout;
 * - stacked → inline only once the draft is shorter than `demoteAtLength`,
 *   i.e. short enough that a single inline line is guaranteed;
 * - `blockedDemoteLength` guards the pathological case where even that short draft
 *   wraps (extremely narrow slot, huge font scale): the caller records the
 *   length whose demote proved wrong, so a promote triggered by that same
 *   measurement cannot immediately demote again (no same-length loop; a
 *   narrower slot may still probe once per keystroke until the draft fits).
 *
 * The latch never shrinks while deleting, so each promote cycle demotes at
 * most once.
 */
export function nextStackedOverflowLength(input: {
  draft: string
  /** Height of the latest content-size measurement. */
  contentHeight: number
  /** Overflow threshold at the current font scale (`singleLineOverflowThreshold`). */
  singleLineContentHeight: number
  /** Draft length below which one inline line is guaranteed. */
  demoteAtLength: number
  /** Length observed to wrap inline; lengths at or above it must not demote. */
  blockedDemoteLength: number | null
  currentOverflowLength: number | null
}): number | null {
  if (input.currentOverflowLength !== null) return demotedOverflowLength(input)
  if (input.draft.length === 0) return null
  return input.contentHeight > input.singleLineContentHeight ? input.demoteAtLength : null
}

/**
 * Text-only exit check, safe to run on every keystroke without a fresh
 * measurement. `onContentSizeChange` only fires when the content size actually
 * changes, so deleting characters inside an unchanged line emits nothing (on
 * both platforms). Also resets the latch synchronously when the draft empties
 * instead of waiting for an event that may never arrive.
 *
 * Returns the latch to keep (stacked) or `null` (demote to inline).
 */
export function demotedOverflowLength(input: {
  draft: string
  currentOverflowLength: number | null
  /** Length observed to wrap inline; lengths at or above it must not demote. */
  blockedDemoteLength: number | null
}): number | null {
  if (input.currentOverflowLength === null || input.draft.length === 0) return null
  // Strictly shorter than both the latch and the observed wrap length: at the
  // boundary keep the stacked layout, so a wrap caused by font metrics still
  // has one keystroke of margin and the same length is never retried.
  const demoteBelow = Math.min(input.currentOverflowLength, input.blockedDemoteLength ?? Number.POSITIVE_INFINITY)
  return input.draft.length < demoteBelow ? null : input.currentOverflowLength
}

export function shouldUseStackedComposer(input: {
  draft: string
  hasQuotes: boolean
  /** Non-null while the geometric gate in `nextStackedOverflowLength` holds the stacked layout. */
  overflowLength: number | null
}): boolean {
  if (input.hasQuotes) return true
  if (input.draft.length === 0) return false
  if (input.draft.includes('\n')) return true
  return input.overflowLength !== null
}

/**
 * Show the top-right corner expand trigger only once a draft reaches 5+ lines
 * inside the stacked composer so short 1–4 line pills remain uncluttered and
 * the trigger stays cleanly separated above the bottom action bar.
 */
export function shouldShowExpandCorner(input: { draft: string; contentHeight: number }): boolean {
  return input.draft.split('\n').length >= 5 || input.contentHeight > 110
}

/**
 * Insert a quick prompt into an existing or empty draft and place the caret at the end.
 */
export function applyQuickPromptDraft(
  currentDraft: string,
  promptText: string,
): { draft: string; cursor: number } {
  if (promptText.length === 0) {
    return { draft: currentDraft, cursor: currentDraft.length }
  }
  const separator =
    currentDraft.length === 0 || currentDraft.endsWith('\n') || currentDraft.endsWith(' ')
      ? ''
      : (currentDraft.includes('\n') || promptText.includes('\n') ? '\n' : ' ')
  const draft = `${currentDraft}${separator}${promptText}`
  return { draft, cursor: draft.length }
}
