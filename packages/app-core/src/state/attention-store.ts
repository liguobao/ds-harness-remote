import { create } from 'zustand'
import {
  attentionTokenSchema,
  type AttentionDigest,
  type AttentionFollowEvent,
  type AttentionItem,
  type AttentionListResult,
  type AttentionStatus,
  type AttentionTarget,
} from '@ds-harness-remote/protocol'
import {
  applyAttentionFollowEvent,
  createEmptyAttentionInboxState,
  type AttentionFollowSubscription,
  type RemoteAttentionClient,
} from '@ds-harness-remote/client-core'
import { deriveLegacyAttentionItems, type LegacyAttentionSources } from './attention-legacy'
import {
  deriveAttentionDigest,
  resolveHostAttentionOverview,
  selectAttentionCounts,
  selectAttentionGroups,
  selectCrossHostAttentionCounts,
  selectViewingUnreadItemIds,
  totalAttentionDigestCount,
  type AttentionCounts,
  type AttentionGroups,
  type CrossHostAttentionCounts,
  type HostAttentionFreshness,
  type HostAttentionOverview,
  type HostAttentionSnapshot,
} from './attention-selectors'
import { normalizeAttentionTitle, sanitizeAttentionItems } from './attention-text'

export {
  deriveAttentionDigest,
  deriveLegacyAttentionItems,
  normalizeAttentionTitle,
  resolveHostAttentionOverview,
  selectAttentionCounts,
  selectAttentionGroups,
  selectCrossHostAttentionCounts,
  selectViewingUnreadItemIds,
  totalAttentionDigestCount,
  type AttentionCounts,
  type AttentionGroups,
  type CrossHostAttentionCounts,
  type HostAttentionFreshness,
  type HostAttentionOverview,
  type HostAttentionSnapshot,
  type LegacyAttentionSources,
}

export interface AttachAttentionConnectionParams {
  hostId: string
  generation: number
  advertisedSupported: boolean
  client?: RemoteAttentionClient
  /**
   * When `advertisedSupported` is false but a `client` is available, safely probe
   * `attention.follow` once (default true). Older Hosts reject with METHOD_NOT_FOUND
   * / CAPABILITY_NOT_SUPPORTED and cleanly enter legacy fallback mode.
   */
  probeIfUnadvertised?: boolean
}

export interface AttentionStoreState {
  hostId?: string
  connectionGeneration: number
  items: AttentionItem[]
  digest: AttentionDigest | null
  revision: number
  supported: boolean
  loading: boolean
  inboxOpen: boolean
  localAckedIds: string[]
  cachedByHost: Readonly<Record<string, HostAttentionSnapshot>>
  setInboxOpen: (open: boolean) => void
  attachConnection: (params: AttachAttentionConnectionParams) => Promise<void>
  detachConnection: (generation?: number) => Promise<void>
  syncLegacyFallback: (sources: LegacyAttentionSources) => void
  ackUnread: (itemIds: readonly string[]) => Promise<void>
  ackAllUnread: () => Promise<void>
  resolveToken: (token: string) => Promise<AttentionTarget>
  evictHost: (hostId: string) => void
  reset: () => void
}

type AttentionStoreSetter = (
  partial:
    | Partial<AttentionStoreState>
    | ((state: AttentionStoreState) => AttentionStoreState | Partial<AttentionStoreState>),
) => void

const PROBE_FOLLOW_TIMEOUT_MS = 5_000
const MAX_CACHED_HOSTS = 16
const MAX_PENDING_FOLLOW_EVENTS = 512
const MAX_SNAPSHOT_RESYNC_ATTEMPTS = 3
const UNREAD_STATUSES: ReadonlySet<AttentionStatus> = new Set(['completed_unread', 'failed_unread'])

let activeGeneration = 0
let activeClient: RemoteAttentionClient | undefined
let activeSubscription: AttentionFollowSubscription | undefined
let activeAbort: AbortController | undefined
let activeAttachPromise: Promise<void> | undefined

function itemEqual(left: AttentionItem, right: AttentionItem): boolean {
  return left.id === right.id
    && left.status === right.status
    && left.sessionId === right.sessionId
    && left.sessionTitle === right.sessionTitle
    && left.summary === right.summary
    && left.updatedAt === right.updatedAt
    && left.detachedExpiresAt === right.detachedExpiresAt
    && left.backend === right.backend
    && left.acpAdapter === right.acpAdapter
    && left.mode === right.mode
}

function itemsEqual(a: readonly AttentionItem[], b: readonly AttentionItem[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    if (!itemEqual(a[i]!, b[i]!)) return false
  }
  return true
}

function stopActiveSubscription(notifyRemote: boolean): Promise<void> {
  const sub = activeSubscription
  activeSubscription = undefined
  const abort = activeAbort
  activeAbort = undefined
  abort?.abort()
  if (sub === undefined || !notifyRemote) return Promise.resolve()
  return sub.stop().catch(() => undefined)
}

function withHostCache(
  current: Readonly<Record<string, HostAttentionSnapshot>>,
  snapshot: HostAttentionSnapshot,
): Record<string, HostAttentionSnapshot> {
  const next: Record<string, HostAttentionSnapshot> = {
    ...current,
    [snapshot.hostId]: snapshot,
  }
  const entries = Object.entries(next)
  if (entries.length <= MAX_CACHED_HOSTS) return next
  entries.sort((a, b) => b[1].syncedAt - a[1].syncedAt)
  return Object.fromEntries(entries.slice(0, MAX_CACHED_HOSTS))
}

function applyLiveFollowEvent(
  current: AttentionStoreState,
  hostId: string,
  generation: number,
  event: AttentionFollowEvent,
): AttentionStoreState | Partial<AttentionStoreState> {
  if (current.connectionGeneration !== generation) return current
  if (event.revision < current.revision) return current
  const next = applyAttentionFollowEvent(
    {
      revision: current.revision,
      digest: current.digest,
      items: current.items,
    },
    event,
  )
  const cleanItems = sanitizeAttentionItems(next.items)
  return {
    revision: next.revision,
    digest: next.digest,
    items: cleanItems,
    supported: true,
    loading: false,
    cachedByHost: withHostCache(current.cachedByHost, {
      hostId,
      items: cleanItems,
      digest: next.digest,
      revision: next.revision,
      supported: true,
      syncedAt: Date.now(),
    }),
  }
}

function commitInitialSnapshot(
  set: AttentionStoreSetter,
  hostId: string,
  generation: number,
  initial: AttentionListResult,
  pendingEvents: readonly AttentionFollowEvent[],
): void {
  let reconciled = applyAttentionFollowEvent(createEmptyAttentionInboxState(), {
    type: 'snapshot',
    revision: initial.revision,
    digest: initial.digest,
    items: initial.items,
  })
  for (const event of pendingEvents) {
    if (event.revision > initial.revision) {
      reconciled = applyAttentionFollowEvent(reconciled, event)
    }
  }
  const cleanItems = sanitizeAttentionItems(reconciled.items)

  set(current => {
    if (current.connectionGeneration !== generation) return current
    if (reconciled.revision < current.revision) return current
    return {
      hostId,
      connectionGeneration: generation,
      revision: reconciled.revision,
      digest: reconciled.digest,
      items: cleanItems,
      supported: true,
      loading: false,
      cachedByHost: withHostCache(current.cachedByHost, {
        hostId,
        items: cleanItems,
        digest: reconciled.digest,
        revision: reconciled.revision,
        supported: true,
        syncedAt: Date.now(),
      }),
    }
  })
}

async function runAttachFollowTask(params: {
  hostId: string
  generation: number
  advertisedSupported: boolean
  client: RemoteAttentionClient
  abort: AbortController
  set: AttentionStoreSetter
}): Promise<void> {
  const { hostId, generation, advertisedSupported, client, abort, set } = params
  const pendingEvents: AttentionFollowEvent[] = []
  let pendingOverflowed = false
  let live = false
  let subscription: AttentionFollowSubscription | undefined
  const callOptions = {
    signal: abort.signal,
    ...(advertisedSupported ? {} : { timeoutMs: PROBE_FOLLOW_TIMEOUT_MS }),
  }
  try {
    subscription = await client.follow(
      {
        onEvent: event => {
          if (generation !== activeGeneration || abort.signal.aborted) return
          if (!live) {
            if (pendingOverflowed) return
            if (pendingEvents.length >= MAX_PENDING_FOLLOW_EVENTS) {
              pendingEvents.length = 0
              pendingOverflowed = true
              return
            }
            pendingEvents.push(event)
            return
          }
          set(current => applyLiveFollowEvent(current, hostId, generation, event))
        },
        onError: () => {
          // Keep last validated snapshot; never throw into transport receive path.
        },
      },
      callOptions,
    )

    if (generation !== activeGeneration || abort.signal.aborted) {
      pendingEvents.length = 0
      await subscription.stop().catch(() => undefined)
      return
    }

    activeSubscription = subscription
    let snapshot: AttentionListResult = subscription.initial
    let resyncAttempts = 0

    while (true) {
      while (pendingOverflowed) {
        if (resyncAttempts >= MAX_SNAPSHOT_RESYNC_ATTEMPTS) {
          throw new Error('Attention follow pending buffer overflowed repeatedly.')
        }
        resyncAttempts += 1
        pendingEvents.length = 0
        pendingOverflowed = false
        snapshot = await client.list(callOptions)
        if (generation !== activeGeneration || abort.signal.aborted) {
          pendingEvents.length = 0
          if (activeSubscription === subscription) activeSubscription = undefined
          await subscription.stop().catch(() => undefined)
          return
        }
      }

      const initialBatch = pendingEvents.splice(0, pendingEvents.length)
      commitInitialSnapshot(set, hostId, generation, snapshot, initialBatch)
      if (generation !== activeGeneration || abort.signal.aborted) {
        pendingEvents.length = 0
        return
      }

      while (!pendingOverflowed && pendingEvents.length > 0) {
        if (generation !== activeGeneration || abort.signal.aborted) {
          pendingEvents.length = 0
          return
        }
        const reentrant = pendingEvents.splice(0, pendingEvents.length)
        for (const event of reentrant) {
          if (generation !== activeGeneration || abort.signal.aborted) return
          if (pendingOverflowed) break
          set(current => applyLiveFollowEvent(current, hostId, generation, event))
        }
      }

      if (!pendingOverflowed) break
    }

    live = true
  } catch {
    pendingEvents.length = 0
    if (subscription !== undefined) {
      if (activeSubscription === subscription) activeSubscription = undefined
      await subscription.stop().catch(() => undefined)
    }
    if (generation !== activeGeneration) return
    if (activeAbort === abort) activeAbort = undefined
    set({
      supported: false,
      loading: false,
    })
  }
}

function buildOptimisticAckUpdate(
  current: AttentionStoreState,
  ids: readonly string[],
  idSet: ReadonlySet<string>,
): Partial<AttentionStoreState> {
  const nextAcked = [...new Set([...current.localAckedIds, ...ids])]
  const nextItems = current.items.filter(
    item => !(idSet.has(item.id) && UNREAD_STATUSES.has(item.status)),
  )
  const nextRevision = current.revision
  const nextDigest = current.digest === null
    ? null
    : {
        ...deriveAttentionDigest(nextItems, nextRevision),
        ...(current.digest.attentionToken !== undefined && nextItems.length > 0
          ? { attentionToken: current.digest.attentionToken }
          : {}),
      }
  return {
    localAckedIds: nextAcked,
    items: nextItems,
    digest: nextDigest,
    ...(current.hostId !== undefined
      ? {
          cachedByHost: withHostCache(current.cachedByHost, {
            hostId: current.hostId,
            items: nextItems,
            digest: nextDigest,
            revision: nextRevision,
            supported: current.supported,
            syncedAt: Date.now(),
          }),
        }
      : {}),
  }
}

export const useAttentionStore = create<AttentionStoreState>((set, get) => ({
  hostId: undefined,
  connectionGeneration: 0,
  items: [],
  digest: null,
  revision: 0,
  supported: false,
  loading: false,
  inboxOpen: false,
  localAckedIds: [],
  cachedByHost: {},

  setInboxOpen(open: boolean) {
    set({ inboxOpen: open })
  },

  async attachConnection({
    hostId,
    generation,
    advertisedSupported,
    client,
    probeIfUnadvertised = true,
  }) {
    activeGeneration = generation
    activeClient = client
    void stopActiveSubscription(false)

    const sameHost = get().hostId === hostId
    const shouldTryFollow = client !== undefined && (advertisedSupported || probeIfUnadvertised)

    set({
      hostId,
      connectionGeneration: generation,
      items: sameHost ? get().items : [],
      digest: sameHost ? get().digest : null,
      revision: 0,
      supported: advertisedSupported && client !== undefined,
      loading: shouldTryFollow,
      ...(sameHost ? {} : { localAckedIds: [] }),
    })

    if (!shouldTryFollow || client === undefined) {
      set({ supported: false, loading: false })
      return
    }

    const abort = new AbortController()
    activeAbort = abort

    const attachTask = runAttachFollowTask({
      hostId,
      generation,
      advertisedSupported,
      client,
      abort,
      set,
    })

    activeAttachPromise = attachTask
    try {
      await attachTask
    } finally {
      if (activeAttachPromise === attachTask) activeAttachPromise = undefined
    }
  },

  async detachConnection(generation?: number) {
    if (generation !== undefined && generation !== activeGeneration) return
    activeGeneration += 1
    activeClient = undefined
    activeAttachPromise = undefined
    set({
      hostId: undefined,
      connectionGeneration: activeGeneration,
      items: [],
      digest: null,
      revision: 0,
      supported: false,
      loading: false,
      localAckedIds: [],
    })
    await stopActiveSubscription(false)
  },

  syncLegacyFallback(sources: LegacyAttentionSources) {
    const state = get()
    if (state.supported || state.loading) return
    const localAcked = new Set<string>(state.localAckedIds)
    const ackedSet = new Set<string>(localAcked)
    if (sources.ackedIds !== undefined) {
      for (const id of sources.ackedIds) ackedSet.add(id)
    }
    // Legacy completed/failed item ids are static per session, so an acked id
    // would suppress that session's unread items forever. Once a session is
    // running again (a new turn), drop its legacy finished ids so the next
    // finished turn can surface as unread again.
    let ackedPruned = false
    for (const session of sources.sessions ?? []) {
      const running = Boolean(sources.sessionLifecycles?.[session.sessionId]?.running ?? session.running)
      if (!running) continue
      for (const prefix of ['legacy:completed:', 'legacy:failed:']) {
        const legacyId = `${prefix}${session.sessionId}`
        ackedSet.delete(legacyId)
        if (localAcked.delete(legacyId)) ackedPruned = true
      }
    }
    const nextItems = deriveLegacyAttentionItems({
      ...sources,
      ackedIds: ackedSet,
    })
    if (itemsEqual(state.items, nextItems) && state.digest !== null) {
      if (ackedPruned) set({ localAckedIds: [...localAcked] })
      return
    }
    const nextRevision = state.revision + 1
    const nextDigest = deriveAttentionDigest(nextItems, nextRevision, sources.now)
    set(current => ({
      items: nextItems,
      digest: nextDigest,
      revision: nextRevision,
      ...(ackedPruned ? { localAckedIds: [...localAcked] } : {}),
      ...(current.hostId !== undefined
        ? {
            cachedByHost: withHostCache(current.cachedByHost, {
              hostId: current.hostId,
              items: nextItems,
              digest: nextDigest,
              revision: nextRevision,
              supported: false,
              syncedAt: sources.now ?? Date.now(),
            }),
          }
        : {}),
    }))
  },

  async ackUnread(itemIds: readonly string[]) {
    const ids = [...new Set(itemIds.filter(id => typeof id === 'string' && id.length > 0))]
    if (ids.length === 0) return

    const idSet = new Set(ids)
    const client = activeClient
    const supported = get().supported

    set(current => buildOptimisticAckUpdate(current, ids, idSet))

    if (supported && client !== undefined) {
      try {
        await client.ackUnread(ids)
      } catch {
        // Optimistic local ack already cleared unread items; server follow stream will reconcile.
      }
    }
  },

  async ackAllUnread() {
    const unreadIds = get().items
      .filter(item => UNREAD_STATUSES.has(item.status))
      .map(item => item.id)
    if (unreadIds.length === 0) return
    await get().ackUnread(unreadIds)
  },

  async resolveToken(token: string): Promise<AttentionTarget> {
    const parsed = attentionTokenSchema.safeParse(token)
    if (!parsed.success) return { kind: 'inbox' }
    if (activeAttachPromise !== undefined) {
      await activeAttachPromise.catch(() => undefined)
    }
    const state = get()
    const generation = activeGeneration
    const client = activeClient
    if (!state.supported || client === undefined) return { kind: 'inbox' }
    try {
      const target = await client.resolveToken(parsed.data)
      if (generation !== activeGeneration) return { kind: 'inbox' }
      return target
    } catch {
      return { kind: 'inbox' }
    }
  },

  evictHost(hostId: string) {
    set(current => {
      if (!(hostId in current.cachedByHost)) return current
      const next = { ...current.cachedByHost }
      delete next[hostId]
      return { cachedByHost: next }
    })
  },

  reset() {
    activeGeneration += 1
    activeClient = undefined
    activeAttachPromise = undefined
    void stopActiveSubscription(false)
    set({
      hostId: undefined,
      connectionGeneration: 0,
      items: [],
      digest: null,
      revision: 0,
      supported: false,
      loading: false,
      inboxOpen: false,
      localAckedIds: [],
      cachedByHost: {},
    })
  },
}))
