/**
 * Composer availability rules for the chat input.
 *
 * Editing is a local operation: a dropped carrier must never lock the
 * `TextInput`, otherwise the draft cannot be continued while the Host is
 * unreachable. Sending still requires the authenticated channel, so an offline
 * tap must leave the draft untouched instead of entering the submit path that
 * clears it before `sendMessage` runs.
 */

// While a file uploads, the submitted prefix is locked but Ask Agent may append
// quotes for the next draft. Never consume a replacement draft on completion.
export function remainingDraftQuotes(live: string[], submitted: readonly string[]): string[] {
  return submitted.every((text, i) => live[i] === text) ? live.slice(submitted.length) : live
}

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
 * Show the top-right corner expand trigger only once a draft reaches 5+ lines
 * inside the stacked composer so short 1–4 line pills remain uncluttered and
 * the trigger stays cleanly separated above the bottom action bar.
 */
export function shouldShowExpandCorner(input: { draft: string; contentHeight: number }): boolean {
  return input.draft.split('\n').length >= 5 || input.contentHeight > 110
}

export type HardwareEnterActionInput = {
  editable: boolean
  sendDisabled: boolean
  sending: boolean
  stopping: boolean
  /** Whether the dual busy-send actions (`steer` / `queue`) are currently active. */
  busyActionsActive: boolean
  /** Whether the `/` or `@` suggestion popover is open with a selectable item. */
  mentionOpen?: boolean
}

export type HardwareEnterAction = 'submit' | 'busy-preferred' | 'mention' | 'ignore'

/**
 * Resolve what a plain hardware-keyboard Enter press should do in the composer.
 * Never stops an active run when the composer is empty, and mirrors the disabled
 * gates of both the regular Send button and the dual busy-send actions.
 */
export function resolveHardwareEnterAction(input: HardwareEnterActionInput): HardwareEnterAction {
  if (!input.editable) return 'ignore'
  if (input.mentionOpen === true) return 'mention'
  if (input.sending || input.sendDisabled) return 'ignore'
  if (input.busyActionsActive) {
    return input.stopping ? 'ignore' : 'busy-preferred'
  }
  return 'submit'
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
