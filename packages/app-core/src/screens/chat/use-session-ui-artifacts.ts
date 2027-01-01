import { useMemo, useRef } from 'react'
import { createUiArtifactProjector, placeUiArtifacts, type UiArtifact } from '../../state/ui-artifacts'
import type { ChatItem } from '../../types'
import type { ChatSection } from '../../state/message-helpers'

export type SectionArtifacts = { cards: UiArtifact[]; pointers: UiArtifact[] }

export const EMPTY_UI_BY_SECTION: ReadonlyMap<string, SectionArtifacts> = new Map<string, SectionArtifacts>()
export const EMPTY_UI_IDS: ReadonlySet<string> = new Set<string>()

function sameArtifacts(a: readonly UiArtifact[], b: readonly UiArtifact[]): boolean {
  if (a === b) return true
  if (a.length !== b.length) return false
  for (let index = 0; index < a.length; index += 1) {
    const left = a[index]
    const right = b[index]
    if (left === right) continue
    if (left === undefined || right === undefined) return false
    if (
      left.hostId !== right.hostId
      || left.sessionId !== right.sessionId
      || left.uiId !== right.uiId
      || left.version !== right.version
    ) return false
  }
  return true
}

/** Preserve bucket and map references across renders when placed UI artifacts are unchanged. */
export function stabilizeSectionArtifacts(
  next: Map<string, SectionArtifacts>,
  previous: ReadonlyMap<string, SectionArtifacts>,
): ReadonlyMap<string, SectionArtifacts> {
  if (next.size === 0) return EMPTY_UI_BY_SECTION
  if (previous.size === 0) return next
  let changed = next.size !== previous.size
  const stable = new Map<string, SectionArtifacts>()
  for (const [key, bucket] of next) {
    const old = previous.get(key)
    if (old !== undefined && sameArtifacts(old.cards, bucket.cards) && sameArtifacts(old.pointers, bucket.pointers)) {
      stable.set(key, old)
    } else {
      stable.set(key, bucket)
      changed = true
    }
  }
  return changed ? stable : previous
}

/** Preserve visible UI id set identity when the rendered card set is unchanged. */
export function stabilizeVisibleUiIds(
  uiBySection: ReadonlyMap<string, SectionArtifacts>,
  previous: ReadonlySet<string>,
): ReadonlySet<string> {
  if (uiBySection.size === 0) return EMPTY_UI_IDS
  const next = new Set<string>()
  for (const value of uiBySection.values()) {
    for (const card of value.cards) next.add(card.uiId)
  }
  if (previous.size === next.size) {
    let identical = true
    for (const id of next) {
      if (!previous.has(id)) { identical = false; break }
    }
    if (identical) return previous
  }
  return next
}

export function useSessionUiArtifacts({
  messages,
  visibleSections,
  hostId,
  sessionId,
  backend,
}: {
  messages: readonly ChatItem[]
  visibleSections: readonly ChatSection[]
  hostId: string | undefined
  sessionId: string | undefined
  backend?: string
}) {
  const uiBySectionCache = useRef<ReadonlyMap<string, SectionArtifacts>>(EMPTY_UI_BY_SECTION)
  const visibleUiIdsCache = useRef<ReadonlySet<string>>(EMPTY_UI_IDS)
  const scopeRef = useRef<{ hostId?: string; sessionId?: string }>({ hostId, sessionId })

  // Synchronously invalidate caches when the scope changes during render,
  // before memoized calculations can mistakenly reuse the prior session's data.
  if (scopeRef.current.hostId !== hostId || scopeRef.current.sessionId !== sessionId) {
    scopeRef.current = { hostId, sessionId }
    uiBySectionCache.current = EMPTY_UI_BY_SECTION
    visibleUiIdsCache.current = EMPTY_UI_IDS
  }

  const project = useMemo(() => {
    void hostId
    void sessionId
    void backend
    return createUiArtifactProjector()
  }, [hostId, sessionId, backend])
  const rawArtifacts = useMemo(() => {
    if (hostId === undefined || sessionId === undefined
      || (backend !== undefined && backend !== 'harness')) return []
    return project(messages, hostId, sessionId)
  }, [messages, hostId, sessionId, backend, project])

  const uiBySection = useMemo<ReadonlyMap<string, SectionArtifacts>>(() => {
    if (hostId === undefined || sessionId === undefined
      || (backend !== undefined && backend !== 'harness')) return EMPTY_UI_BY_SECTION
    const next = stabilizeSectionArtifacts(placeUiArtifacts(rawArtifacts, visibleSections), uiBySectionCache.current)
    uiBySectionCache.current = next
    return next
  }, [rawArtifacts, visibleSections, hostId, sessionId, backend])

  const visibleUiIds = useMemo(() => {
    const next = stabilizeVisibleUiIds(uiBySection, visibleUiIdsCache.current)
    visibleUiIdsCache.current = next
    return next
  }, [uiBySection])

  return {
    rawArtifacts,
    uiBySection,
    visibleUiIds,
  }
}
