/**
 * Pending inbound system-share buffer for mobile clients.
 * Android delivers ACTION_SEND payloads here; App routes device/session pick,
 * then ChatScreen applies into the composer tray after the user confirms a session.
 */

export interface InboundShareItem {
  uri: string
  mimeType?: string
  name?: string
  size?: number
}

export interface InboundSharePayload {
  id: string
  texts: string[]
  items: InboundShareItem[]
}

export interface NormalizedInboundShare {
  id: string
  texts: string[]
  images: InboundShareItem[]
  files: InboundShareItem[]
}

/** Share routing: pick a Host first when disconnected, then always pick a session. */
export type InboundSharePickPhase = 'idle' | 'pick-device' | 'pick-session'

export interface InboundSharePickState {
  phase: InboundSharePickPhase
  /** Bumps whenever pick routing should reopen HostSwitcher / session drawer. */
  revision: number
  /** Session the user explicitly confirmed; ChatScreen applies pending only for this id. */
  applySessionId?: string
  /** Host device the user confirmed with the session (share must not jump hosts). */
  applyDeviceId?: string
}

const IMAGE_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'webp', 'gif'])

let pending: InboundSharePayload | undefined
const seenIds = new Set<string>()
const listeners = new Set<(payload: InboundSharePayload | undefined) => void>()
let pickState: InboundSharePickState = { phase: 'idle', revision: 0 }
const pickListeners = new Set<(state: InboundSharePickState) => void>()

function notify(): void {
  for (const listener of listeners) listener(pending)
}

function notifyPick(): void {
  const snapshot = pickState
  for (const listener of pickListeners) listener(snapshot)
}

function setPickState(next: InboundSharePickState): void {
  pickState = next
  notifyPick()
}

/** Merge texts and items without inventing empty payloads. */
export function mergeInboundSharePayloads(
  current: InboundSharePayload | undefined,
  next: InboundSharePayload,
): InboundSharePayload {
  if (current === undefined || current.id === next.id) return next
  return {
    id: next.id,
    texts: [...current.texts, ...next.texts],
    items: [...current.items, ...next.items],
  }
}

export function isInboundImageItem(item: InboundShareItem): boolean {
  if (item.mimeType?.toLowerCase().startsWith('image/')) return true
  const name = item.name ?? item.uri
  const base = name.split(/[?#]/, 1)[0] ?? name
  const ext = base.split('.').at(-1)?.toLowerCase() ?? ''
  return IMAGE_EXTENSIONS.has(ext)
}

/** Split a raw share into text / image / file buckets for the composer. */
export function normalizeInboundShare(payload: InboundSharePayload): NormalizedInboundShare {
  const texts = payload.texts.map(text => text.trim()).filter(text => text.length > 0)
  const images: InboundShareItem[] = []
  const files: InboundShareItem[] = []
  for (const item of payload.items) {
    if (typeof item.uri !== 'string' || item.uri.trim().length === 0) continue
    if (isInboundImageItem(item)) images.push(item)
    else files.push(item)
  }
  return { id: payload.id, texts, images, files }
}

/** Append shared text to a composer draft without duplicating an identical trailing block. */
export function appendSharedTextToDraft(draft: string, texts: string[]): string {
  const block = texts.map(text => text.trim()).filter(text => text.length > 0).join('\n\n')
  if (block.length === 0) return draft
  const trimmed = draft.replace(/\s+$/u, '')
  if (trimmed.length === 0) return block
  if (trimmed.endsWith(block)) return trimmed
  return `${trimmed}\n\n${block}`
}

export function getPendingInboundShare(): InboundSharePayload | undefined {
  return pending
}

export function setPendingInboundShare(payload: InboundSharePayload): void {
  if (seenIds.has(payload.id) && pending?.id === payload.id) return
  seenIds.add(payload.id)
  while (seenIds.size > 32) {
    const first = seenIds.values().next().value
    if (first === undefined) break
    seenIds.delete(first)
  }
  pending = mergeInboundSharePayloads(pending, payload)
  notify()
}

/** Take and clear the pending share after a successful composer commit. */
export function consumePendingInboundShare(): InboundSharePayload | undefined {
  const current = pending
  if (current === undefined) return undefined
  pending = undefined
  notify()
  setPickState({ phase: 'idle', revision: pickState.revision })
  return current
}

export function clearPendingInboundShare(): void {
  if (pending === undefined && pickState.phase === 'idle' && pickState.applySessionId === undefined) return
  pending = undefined
  notify()
  setPickState({ phase: 'idle', revision: pickState.revision + 1 })
}

export function getInboundSharePickState(): InboundSharePickState {
  return pickState
}

/** Start or refresh share routing. Clears any prior applySessionId. */
export function beginInboundSharePick(phase: Exclude<InboundSharePickPhase, 'idle'>): InboundSharePickState {
  const next = { phase, revision: pickState.revision + 1 }
  setPickState(next)
  return next
}

/** After Host connect succeeds during a share, move to session picker. */
export function advanceInboundSharePickToSession(): InboundSharePickState {
  if (pickState.phase !== 'pick-device' && pickState.phase !== 'pick-session') {
    return beginInboundSharePick('pick-session')
  }
  const next = { phase: 'pick-session' as const, revision: pickState.revision + 1 }
  setPickState(next)
  return next
}

/** User explicitly confirmed a conversation; ChatScreen may apply the pending share. */
export function confirmInboundShareSession(sessionId: string, deviceId?: string): void {
  if (sessionId.trim().length === 0) return
  if (pending === undefined) return
  const trimmedDevice = deviceId?.trim()
  setPickState({
    phase: 'idle',
    revision: pickState.revision + 1,
    applySessionId: sessionId,
    ...(trimmedDevice !== undefined && trimmedDevice.length > 0 ? { applyDeviceId: trimmedDevice } : {}),
  })
}

/**
 * Confirm only while the session picker is open (explicit select / new-session from share flow).
 * Returns whether apply targeting was set.
 */
export function confirmInboundShareSessionIfPicking(sessionId: string, deviceId?: string): boolean {
  if (pickState.phase !== 'pick-session') return false
  confirmInboundShareSession(sessionId, deviceId)
  return pickState.applySessionId === sessionId
}

/** Drop apply targeting but keep pending so the user can pick again. */
export function reopenInboundShareSessionPick(): void {
  if (pending === undefined) {
    setPickState({ phase: 'idle', revision: pickState.revision + 1 })
    return
  }
  setPickState({ phase: 'pick-session', revision: pickState.revision + 1 })
}

export function clearInboundSharePick(): void {
  if (pickState.phase === 'idle' && pickState.applySessionId === undefined) return
  setPickState({ phase: 'idle', revision: pickState.revision })
}

export function subscribeInboundShare(listener: (payload: InboundSharePayload | undefined) => void): () => void {
  listeners.add(listener)
  listener(pending)
  return () => { listeners.delete(listener) }
}

export function subscribeInboundSharePick(listener: (state: InboundSharePickState) => void): () => void {
  pickListeners.add(listener)
  listener(pickState)
  return () => { pickListeners.delete(listener) }
}

/** Test-only reset so vitest cases do not leak across files. */
export function resetInboundShareForTests(): void {
  pending = undefined
  seenIds.clear()
  listeners.clear()
  pickState = { phase: 'idle', revision: 0 }
  pickListeners.clear()
}
