import { useEffect, useRef, useState } from 'react'

export type ComposerSelection = { start: number; end: number }

/** Cap on remembered locally-reported drafts so a lagging store echo is never mistaken for an external edit. */
const REPORTED_HISTORY_LIMIT = 16

/**
 * Display-layer mirror of the composer draft. The store round-trip
 * (`updateBrowseEntry` -> ChatScreen re-render -> `draft` prop) can land one
 * or more frames late; on Android a late commit carrying the pre-edit value
 * makes the controlled TextInput flash the deleted text back. Keeping the
 * visible value in local state that updates in the same event as the
 * keystroke removes that window, while the store stays the single source of
 * truth for sending and mention logic.
 *
 * Values the store may still re-deliver after this composer has moved on —
 * the prop it mounted with plus every value reported but not yet confirmed by
 * a matching store commit — are remembered and ignored as overrides. The set
 * is emptied as soon as the store catches up with the mirror, so a later
 * external reset that coincides with an older value (e.g. `sendMessage`
 * clearing the draft back to `""`) is still applied.
 */
export function useComposerDraftMirror(draft: string, onChangeText: (value: string) => void) {
  const [localDraft, setLocalDraft] = useState(draft)
  const localDraftRef = useRef(draft)
  const reportedRef = useRef<Set<string>>(new Set([draft]))

  const report = (next: string) => {
    localDraftRef.current = next
    setLocalDraft(next)
    const reported = reportedRef.current
    // Re-adding refreshes insertion order when the value is already tracked,
    // so re-typing a just-deleted value cannot get evicted as the "oldest"
    // entry while genuinely older echoes are still in flight.
    reported.delete(next)
    reported.add(next)
    if (reported.size > REPORTED_HISTORY_LIMIT) {
      // Set preserves insertion order; drop the oldest entries first.
      for (const value of reported) {
        if (reported.size <= REPORTED_HISTORY_LIMIT) break
        reported.delete(value)
      }
    }
    onChangeText(next)
  }

  useEffect(() => {
    if (draft === localDraftRef.current) {
      // The store has caught up with the mirror: nothing is in flight, so
      // later external writes must never be filtered by stale history.
      reportedRef.current.clear()
      return
    }
    const reported = reportedRef.current
    if (reported.has(draft)) {
      // Lagging echo of a value this composer already superseded. Consume it
      // so the same value arriving again as a genuine external write is
      // still accepted (each distinct prop value is delivered once).
      reported.delete(draft)
      return
    }
    // Genuine external edit (mention insert, sendMessage reset, backfill).
    // Re-seed with the store value it now holds, mirroring the mount state.
    reported.clear()
    reported.add(draft)
    localDraftRef.current = draft
    setLocalDraft(draft)
  }, [draft])

  return { localDraft, localDraftRef, report }
}

/**
 * Selection that is only forwarded to the TextInput when it is set
 * programmatically (mention insert, cursor placement). Native typing and
 * deleting never push a selection, so the controlled `selection` prop stays
 * `undefined` and can never race the controlled `value` prop on Android.
 */
export function useProgrammaticSelection() {
  const [selection, setSelection] = useState<ComposerSelection | undefined>(undefined)
  const selectionRef = useRef<ComposerSelection | undefined>(undefined)

  const push = (next: ComposerSelection) => {
    selectionRef.current = next
    setSelection(next)
  }
  const clear = () => {
    if (selectionRef.current === undefined) return
    selectionRef.current = undefined
    setSelection(undefined)
  }
  const trackNativeSelection = (next: ComposerSelection) => {
    // A native selection event means the native caret is authoritative now.
    // Keeping a stale placement pending would re-send it on the next
    // re-render and yank the user's caret back (Android may not emit further
    // selection events after it, so there is no "confirm then drop" window).
    void next
    clear()
  }

  return { selection, push, clear, trackNativeSelection }
}
