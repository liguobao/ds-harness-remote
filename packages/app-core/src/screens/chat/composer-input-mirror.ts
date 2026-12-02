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
 * A store echo of a value this component itself reported must never be
 * treated as an external edit (that would re-introduce the rollback), so
 * recently reported values are remembered and ignored as overrides.
 */
export function useComposerDraftMirror(draft: string, onChangeText: (value: string) => void) {
  const [localDraft, setLocalDraft] = useState(draft)
  const localDraftRef = useRef(draft)
  const reportedRef = useRef<Set<string>>(new Set([draft]))

  const report = (next: string) => {
    localDraftRef.current = next
    setLocalDraft(next)
    const reported = reportedRef.current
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
    if (draft === localDraftRef.current) return
    // Known blind spot: an external injection whose value coincides with one
    // of the last REPORTED_HISTORY_LIMIT locally reported drafts is treated as
    // an echo and dropped (e.g. a quick-prompt re-inserting just-cleared
    // text). Session switches and expand/close cycles remount the composer,
    // which resets the mirror from the fresh prop.
    if (reportedRef.current.has(draft)) return
    reportedRef.current.add(draft)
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
