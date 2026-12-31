import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  createRemoteAttentionClient,
  type AttentionRpcTransport,
} from '@ds-harness-remote/client-core'
import {
  MAX_ATTENTION_ITEMS,
  MAX_ATTENTION_TITLE_CHARS,
  type AttentionDigest,
  type AttentionFollowEvent,
  type AttentionItem,
} from '@ds-harness-remote/protocol'
import {
  AttentionDeepLinkBuffer,
  buildAttentionDeepLinkUrl,
  buildConversationDeepLinkUrl,
  parseAttentionDeepLink,
} from '../src/lib/attention-deeplink'
import {
  filterAttentionItemsByBackend,
  resolveAttentionBackendIdentity,
  selectAttentionBackendFilters,
} from '../src/lib/attention-backend'
import { RemoteServerApi } from '../src/services/api'
import { reconcileTrustedDevices, type DeviceDirectoryApi } from '../src/services/device-directory'
import {
  createLiveSurfaceController,
  syncPushTokensIfSupported,
  type LiveSurfaceForegroundBridge,
} from '../src/services/live-surface'
import {
  deriveAttentionDigest,
  deriveLegacyAttentionItems,
  resolveHostAttentionOverview,
  selectAttentionCounts,
  selectAttentionGroups,
  selectCrossHostAttentionCounts,
  selectViewingUnreadItemIds,
  totalAttentionDigestCount,
  useAttentionStore,
  type HostAttentionOverview,
} from '../src/state/attention-store'
import type { BotState } from '../src/services/bot-catalog'
import { strings } from '../src/locales/i18n'
import { resolveCatalogAttentionTitle } from '../src/screens/session-title'
import {
  buildDigestBreakdownDescriptors,
  buildSortedHostEntries,
  computeNextCountdownDelayMs,
  formatDetachedCountdown,
  resolvePillPriority,
  resolveRemoteHintKind,
} from '../src/screens/attention-inbox/model'
import type { RemoteDevice } from '../src/types'

const VALID_TOKEN = '0123456789abcdef0123456789abcdef'

function makeDigest(overrides: Partial<AttentionDigest> = {}): AttentionDigest {
  return {
    revision: 1,
    pendingApprovals: 0,
    pendingQuestions: 0,
    runningSessions: 0,
    completedUnread: 0,
    urgentKind: null,
    urgency: 'silent',
    updatedAt: 1_700_000_000_000,
    ...overrides,
  }
}

function makeItem(overrides: Partial<AttentionItem> & Pick<AttentionItem, 'id' | 'sessionId' | 'status'>): AttentionItem {
  return {
    backend: 'harness',
    mode: 'agent',
    sessionTitle: 'Session',
    updatedAt: 1_700_000_000_000,
    ...overrides,
  }
}

function createFakeAttentionTransport() {
  const listeners = new Map<string, Set<(payload: unknown) => void>>()
  const calls: Array<{ method: string; params: unknown }> = []
  let callHandler: (method: string, params: unknown) => Promise<unknown> = async () => ({})

  const transport: AttentionRpcTransport = {
    call: async (method, params) => {
      calls.push({ method, params })
      return callHandler(method, params)
    },
    onEvent: (event, listener) => {
      let set = listeners.get(event)
      if (!set) {
        set = new Set()
        listeners.set(event, set)
      }
      set.add(listener)
      return () => set?.delete(listener)
    },
  }

  return {
    transport,
    calls,
    setHandler(fn: (method: string, params: unknown) => Promise<unknown>) {
      callHandler = fn
    },
    emit(event: string, payload: unknown) {
      for (const listener of listeners.get(event) ?? []) {
        listener(payload)
      }
    },
  }
}

afterEach(() => {
  useAttentionStore.getState().reset()
  vi.restoreAllMocks()
})

describe('attention deep link parser and cold-start buffer', () => {
  it('parses dshremote://attention with and without valid opaque token', () => {
    const withToken = parseAttentionDeepLink(buildAttentionDeepLinkUrl('host-1', VALID_TOKEN))
    expect(withToken).toEqual({
      kind: 'attention',
      hostId: 'host-1',
      token: VALID_TOKEN,
      rawUrl: `dshremote://attention?host=host-1&token=${VALID_TOKEN}`,
    })

    const withoutToken = parseAttentionDeepLink('dshremote://attention?host=host-2')
    expect(withoutToken).toEqual({
      kind: 'attention',
      hostId: 'host-2',
      rawUrl: 'dshremote://attention?host=host-2',
    })
  })

  it('rejects invalid attention tokens and untrusted schemes fail-closed', () => {
    expect(parseAttentionDeepLink('dshremote://attention?host=host-1&token=not-hex')).toBeNull()
    expect(parseAttentionDeepLink('dshremote://attention?host=host-1&token=ABCDEF0123456789ABCDEF0123456789')).toBeNull()
    expect(parseAttentionDeepLink('https://example.com/attention?host=host-1')).toBeNull()
    expect(parseAttentionDeepLink('dshremote://unknown?host=host-1')).toBeNull()
    expect(parseAttentionDeepLink('dshremote://attention')).toBeNull()
    expect(parseAttentionDeepLink('not a url')).toBeNull()
  })

  it('parses dshremote://conversation with mode=bot, mode=agent, and default mode', () => {
    expect(parseAttentionDeepLink(buildConversationDeepLinkUrl('host-1', 'bot-sess', 'bot'))).toEqual({
      kind: 'conversation',
      hostId: 'host-1',
      sessionId: 'bot-sess',
      mode: 'bot',
      rawUrl: 'dshremote://conversation?host=host-1&session=bot-sess&mode=bot',
    })
    expect(parseAttentionDeepLink('dshremote://conversation?host=host-1&session=s1&mode=agent')).toMatchObject({
      kind: 'conversation',
      hostId: 'host-1',
      sessionId: 's1',
      mode: 'agent',
    })
    expect(parseAttentionDeepLink('dshremote://conversation?host=host-1&session=s1')).toMatchObject({
      kind: 'conversation',
      hostId: 'host-1',
      sessionId: 's1',
      mode: 'agent',
    })
    expect(parseAttentionDeepLink('dshremote://conversation?host=host-1&session=s1&mode=admin')).toBeNull()
  })

  it('buffers and deduplicates duplicate cold-start links', () => {
    const buffer = new AttentionDeepLinkBuffer()
    const url = buildAttentionDeepLinkUrl('host-1', VALID_TOKEN)
    expect(buffer.enqueueUrl(url)).not.toBeNull()
    expect(buffer.enqueueUrl(url)).toBeNull()
    expect(buffer.peek()?.kind).toBe('attention')
    const taken = buffer.take()
    expect(taken?.kind).toBe('attention')
    expect(buffer.peek()).toBeUndefined()
  })
})

describe('cross-host presence attentionDigest parsing and reconciliation', () => {
  it('parses valid digest for online hosts, ignores invalid digests, and clears offline digests', async () => {
    const validDigest = makeDigest({
      revision: 4,
      pendingApprovals: 1,
      runningSessions: 2,
      urgentKind: 'approval_needed',
      urgency: 'critical',
      attentionToken: VALID_TOKEN,
    })

    const fetchMock = vi.fn(async (url: string) => {
      if (url.endsWith('/api/v1/devices')) {
        return new Response(JSON.stringify({
          items: [
            {
              deviceId: 'host-online',
              name: 'MacBook',
              platform: 'darwin',
              role: 'host',
              membershipId: 'm1',
              online: true,
              attentionDigest: validDigest,
            },
            {
              deviceId: 'host-bad-digest',
              name: 'Linux',
              platform: 'linux',
              role: 'host',
              membershipId: 'm2',
              online: true,
              attentionDigest: { ...validDigest, leakedPlaintext: 'secret' },
            },
            {
              deviceId: 'host-offline',
              name: 'Windows',
              platform: 'win32',
              role: 'host',
              membershipId: 'm3',
              online: false,
              attentionDigest: validDigest,
            },
          ],
        }), { status: 200 })
      }
      if (url.endsWith('/presence')) {
        return new Response(JSON.stringify({
          deviceId: 'host-online',
          online: true,
          attentionDigest: validDigest,
        }), { status: 200 })
      }
      return new Response('{}', { status: 404 })
    })

    const api = new RemoteServerApi('https://remote.example.com', 'access-token', fetchMock as unknown as typeof fetch)
    const listed = await api.listDevices()
    expect(listed.find(d => d.deviceId === 'host-online')?.attentionDigest).toEqual(validDigest)
    expect(listed.find(d => d.deviceId === 'host-bad-digest')?.attentionDigest).toBeUndefined()
    expect(listed.find(d => d.deviceId === 'host-offline')?.attentionDigest).toBeUndefined()

    const presence = await api.getPresence('host-online')
    expect(presence.attentionDigest).toEqual(validDigest)

    const trusted: RemoteDevice[] = [
      {
        deviceId: 'host-1',
        name: 'Desk',
        platform: 'linux',
        identityKey: 'k1',
        membershipId: 'm1',
        online: true,
        trusted: true,
        attentionDigest: validDigest,
      },
    ]
    const dirApi: DeviceDirectoryApi = {
      deviceDirectory: async () => ({
        items: [{ ...trusted[0]!, online: false, trusted: false }],
        unavailableDeviceIds: [],
      }),
    }
    const reconciled = await reconcileTrustedDevices(dirApi, trusted)
    expect(reconciled.devices[0]?.online).toBe(false)
    expect(reconciled.devices[0]?.attentionDigest).toBeUndefined()
  })
})

describe('attentionStore', () => {
  it('follows Noise stream events, rejects stale connection generations, and acks unread items', async () => {
    const fake1 = createFakeAttentionTransport()
    const initialApproval = makeItem({
      id: 'item-approval',
      sessionId: 's-approval',
      status: 'waiting_approval',
      updatedAt: 200,
    })
    const completedItem = makeItem({
      id: 'item-done',
      sessionId: 's-done',
      status: 'completed_unread',
      updatedAt: 100,
    })
    fake1.setHandler(async method => {
      if (method === 'attention.follow') {
        return {
          revision: 1,
          digest: makeDigest({ revision: 1, pendingApprovals: 1, completedUnread: 1 }),
          items: [completedItem, initialApproval],
        }
      }
      if (method === 'attention.ackUnread') {
        return { ok: true, revision: 3 }
      }
      if (method === 'attention.resolveToken') {
        return {
          kind: 'session',
          backend: 'ds-bot',
          mode: 'bot',
          sessionId: 'bot-s1',
          itemId: 'item-approval',
        }
      }
      return {}
    })

    const client1 = createRemoteAttentionClient(fake1.transport)
    await useAttentionStore.getState().attachConnection({
      hostId: 'host-1',
      generation: 1,
      advertisedSupported: true,
      client: client1,
    })

    expect(useAttentionStore.getState().supported).toBe(true)
    expect(useAttentionStore.getState().items.map(i => i.id)).toEqual(['item-approval', 'item-done'])

    // Upsert a waiting_question -> jumps to top priority
    const questionItem = makeItem({
      id: 'item-q',
      sessionId: 's-q',
      status: 'waiting_question',
      updatedAt: 150,
    })
    fake1.emit('attention.follow.event', {
      type: 'upsert',
      revision: 2,
      digest: makeDigest({ revision: 2, pendingApprovals: 1, pendingQuestions: 1, completedUnread: 1 }),
      item: questionItem,
    } satisfies AttentionFollowEvent)

    expect(useAttentionStore.getState().items.map(i => i.id)).toEqual(['item-q', 'item-approval', 'item-done'])

    // ackUnread removes completed_unread locally and calls RPC
    await useAttentionStore.getState().ackUnread(['item-done'])
    expect(useAttentionStore.getState().items.map(i => i.id)).toEqual(['item-q', 'item-approval'])
    expect(fake1.calls.some(c => c.method === 'attention.ackUnread')).toBe(true)

    // resolveToken resolves valid token
    const resolved = await useAttentionStore.getState().resolveToken(VALID_TOKEN)
    expect(resolved).toMatchObject({ kind: 'session', mode: 'bot', sessionId: 'bot-s1' })
    expect(await useAttentionStore.getState().resolveToken('bad')).toEqual({ kind: 'inbox' })

    // Attach generation 2 -> stale callbacks from generation 1 MUST be ignored
    const fake2 = createFakeAttentionTransport()
    fake2.setHandler(async method => {
      if (method === 'attention.follow') {
        return {
          revision: 1,
          digest: makeDigest({ revision: 1 }),
          items: [],
        }
      }
      return {}
    })
    await useAttentionStore.getState().attachConnection({
      hostId: 'host-2',
      generation: 2,
      advertisedSupported: true,
      client: createRemoteAttentionClient(fake2.transport),
    })

    fake1.emit('attention.follow.event', {
      type: 'upsert',
      revision: 99,
      digest: makeDigest({ revision: 99, pendingApprovals: 1 }),
      item: makeItem({ id: 'stale-item', sessionId: 's-stale', status: 'waiting_approval', updatedAt: 999 }),
    } satisfies AttentionFollowEvent)

    expect(useAttentionStore.getState().items).toEqual([])
  })

  it('installs the initial snapshot before buffered follow events so revisions never regress and resolved approvals never reappear', async () => {
    const fake = createFakeAttentionTransport()
    let resolveFollow!: (value: unknown) => void
    fake.setHandler(async method => {
      if (method === 'attention.follow') {
        return new Promise(resolve => { resolveFollow = resolve })
      }
      return {}
    })

    const observed: Array<{ revision: number; ids: string[] }> = []
    const unsubscribe = useAttentionStore.subscribe(state => {
      observed.push({ revision: state.revision, ids: state.items.map(item => item.id) })
    })

    const attachPromise = useAttentionStore.getState().attachConnection({
      hostId: 'host-1',
      generation: 1,
      advertisedSupported: true,
      client: createRemoteAttentionClient(fake.transport),
    })

    await vi.waitFor(() => { expect(resolveFollow).toEqual(expect.any(Function)) })

    // Deterministic event order while attention.follow RPC is still in-flight:
    // stale rev 4, equal rev 5, rev 6 removing the approval in initial snapshot,
    // rev 7 adding a new question, and an out-of-order regressed rev 6.
    fake.emit('attention.follow.event', {
      type: 'upsert',
      revision: 4,
      digest: makeDigest({ revision: 4 }),
      item: makeItem({ id: 'stale-4', sessionId: 's-4', status: 'running', updatedAt: 400 }),
    } satisfies AttentionFollowEvent)
    fake.emit('attention.follow.event', {
      type: 'upsert',
      revision: 5,
      digest: makeDigest({ revision: 5 }),
      item: makeItem({ id: 'equal-5', sessionId: 's-5', status: 'running', updatedAt: 500 }),
    } satisfies AttentionFollowEvent)
    fake.emit('attention.follow.event', {
      type: 'remove',
      revision: 6,
      digest: makeDigest({ revision: 6, runningSessions: 1 }),
      itemId: 'approval-1',
    } satisfies AttentionFollowEvent)
    fake.emit('attention.follow.event', {
      type: 'upsert',
      revision: 7,
      digest: makeDigest({ revision: 7, pendingQuestions: 1, runningSessions: 1 }),
      item: makeItem({ id: 'question-7', sessionId: 's-7', status: 'waiting_question', updatedAt: 700 }),
    } satisfies AttentionFollowEvent)
    fake.emit('attention.follow.event', {
      type: 'upsert',
      revision: 6,
      digest: makeDigest({ revision: 6, pendingApprovals: 1 }),
      item: makeItem({ id: 'regressed-6', sessionId: 's-reg', status: 'waiting_approval', updatedAt: 600 }),
    } satisfies AttentionFollowEvent)

    resolveFollow({
      revision: 5,
      digest: makeDigest({ revision: 5, pendingApprovals: 1, runningSessions: 1 }),
      items: [
        makeItem({ id: 'approval-1', sessionId: 's-apr', status: 'waiting_approval', updatedAt: 200 }),
        makeItem({ id: 'running-1', sessionId: 's-run', status: 'running', updatedAt: 100 }),
      ],
    })

    await attachPromise
    unsubscribe()

    const state = useAttentionStore.getState()
    expect(state.revision).toBe(7)
    expect(state.loading).toBe(false)
    expect(state.items.map(item => item.id)).toEqual(['question-7', 'running-1'])
    expect(state.cachedByHost['host-1']?.revision).toBe(7)
    expect(state.cachedByHost['host-1']?.items.map(item => item.id)).toEqual(['question-7', 'running-1'])

    // Revision must never move backwards and the already-resolved approval must never surface.
    for (let i = 1; i < observed.length; i += 1) {
      expect(observed[i]!.revision).toBeGreaterThanOrEqual(observed[i - 1]!.revision)
    }
    expect(observed.some(entry => entry.ids.includes('approval-1'))).toBe(false)

    // Delayed older snapshot/upsert after live attach must also be ignored.
    fake.emit('attention.follow.event', {
      type: 'snapshot',
      revision: 5,
      digest: makeDigest({ revision: 5, pendingApprovals: 1 }),
      items: [makeItem({ id: 'approval-1', sessionId: 's-apr', status: 'waiting_approval', updatedAt: 200 })],
    } satisfies AttentionFollowEvent)
    fake.emit('attention.follow.event', {
      type: 'upsert',
      revision: 6,
      digest: makeDigest({ revision: 6, pendingApprovals: 1 }),
      item: makeItem({ id: 'late-rev-6', sessionId: 's-late', status: 'waiting_approval', updatedAt: 650 }),
    } satisfies AttentionFollowEvent)

    expect(useAttentionStore.getState().revision).toBe(7)
    expect(useAttentionStore.getState().items.map(item => item.id)).toEqual(['question-7', 'running-1'])
  })

  it('reconciles same-host reconnect snapshots with in-flight ackUnread and buffered removals without losing new items', async () => {
    const fake1 = createFakeAttentionTransport()
    fake1.setHandler(async method => method === 'attention.follow'
      ? {
          revision: 10,
          digest: makeDigest({ revision: 10, pendingApprovals: 1, completedUnread: 1 }),
          items: [
            makeItem({ id: 'approval-old', sessionId: 's-apr', status: 'waiting_approval', updatedAt: 200 }),
            makeItem({ id: 'done-old', sessionId: 's-done', status: 'completed_unread', updatedAt: 100 }),
          ],
        }
      : {})

    await useAttentionStore.getState().attachConnection({
      hostId: 'host-1',
      generation: 1,
      advertisedSupported: true,
      client: createRemoteAttentionClient(fake1.transport),
    })

    const fake2 = createFakeAttentionTransport()
    let resolveFollow2!: (value: unknown) => void
    fake2.setHandler(async method => {
      if (method === 'attention.follow') {
        return new Promise(resolve => { resolveFollow2 = resolve })
      }
      if (method === 'attention.ackUnread') {
        return { ok: true, revision: 11 }
      }
      return {}
    })

    const reconnectPromise = useAttentionStore.getState().attachConnection({
      hostId: 'host-1',
      generation: 2,
      advertisedSupported: true,
      client: createRemoteAttentionClient(fake2.transport),
    })
    await vi.waitFor(() => { expect(resolveFollow2).toEqual(expect.any(Function)) })

    // ackUnread settles with rev 11 BEFORE attention.follow returns initial rev 10.
    await useAttentionStore.getState().ackUnread(['done-old'])
    fake2.emit('attention.follow.event', {
      type: 'remove',
      revision: 11,
      digest: makeDigest({ revision: 11, pendingApprovals: 1, runningSessions: 1 }),
      itemId: 'done-old',
    } satisfies AttentionFollowEvent)
    fake2.emit('attention.follow.event', {
      type: 'remove',
      revision: 12,
      digest: makeDigest({ revision: 12, runningSessions: 1 }),
      itemId: 'approval-old',
    } satisfies AttentionFollowEvent)

    resolveFollow2({
      revision: 10,
      digest: makeDigest({ revision: 10, pendingApprovals: 1, runningSessions: 1, completedUnread: 1 }),
      items: [
        makeItem({ id: 'approval-old', sessionId: 's-apr', status: 'waiting_approval', updatedAt: 200 }),
        makeItem({ id: 'running-new', sessionId: 's-new', status: 'running', updatedAt: 300 }),
        makeItem({ id: 'done-old', sessionId: 's-done', status: 'completed_unread', updatedAt: 100 }),
      ],
    })

    await reconnectPromise
    const state = useAttentionStore.getState()
    expect(state.revision).toBe(12)
    expect(state.loading).toBe(false)
    expect(state.items.map(item => item.id)).toEqual(['running-new'])
  })

  it('does not advance revision from ackUnread RPC responses so earlier in-flight follow events are never dropped', async () => {
    const fake = createFakeAttentionTransport()
    fake.setHandler(async method => {
      if (method === 'attention.follow') {
        return {
          revision: 10,
          digest: makeDigest({ revision: 10, completedUnread: 1 }),
          items: [
            makeItem({ id: 'done-old', sessionId: 's-done', status: 'completed_unread', updatedAt: 100 }),
          ],
        }
      }
      if (method === 'attention.ackUnread') {
        // Host already processed rev 11 (approval-new) and rev 12 (remove done-old),
        // returning global revision 12 before the queued rev 11 follow event arrives.
        return { ok: true, revision: 12 }
      }
      return {}
    })

    await useAttentionStore.getState().attachConnection({
      hostId: 'host-1',
      generation: 1,
      advertisedSupported: true,
      client: createRemoteAttentionClient(fake.transport),
    })

    // ACK RPC resolves with revision 12 before rev 11 follow event arrives.
    await useAttentionStore.getState().ackUnread(['done-old'])
    expect(useAttentionStore.getState().items).toEqual([])
    expect(useAttentionStore.getState().revision).toBe(10)

    // Queued rev 11 approval arrives after ACK response, followed by rev 12 removal.
    fake.emit('attention.follow.event', {
      type: 'upsert',
      revision: 11,
      digest: makeDigest({ revision: 11, pendingApprovals: 1, completedUnread: 1 }),
      item: makeItem({ id: 'approval-new', sessionId: 's-apr-new', status: 'waiting_approval', updatedAt: 200 }),
    } satisfies AttentionFollowEvent)
    fake.emit('attention.follow.event', {
      type: 'remove',
      revision: 12,
      digest: makeDigest({ revision: 12, pendingApprovals: 1 }),
      itemId: 'done-old',
    } satisfies AttentionFollowEvent)

    const state = useAttentionStore.getState()
    expect(state.revision).toBe(12)
    expect(state.items.map(item => item.id)).toEqual(['approval-new'])
  })

  it('resyncs a full snapshot via attention.list when pre-live follow buffer overflows instead of dropping early removals', async () => {
    const fake = createFakeAttentionTransport()
    let resolveFollow!: (value: unknown) => void
    let resolveList!: (value: unknown) => void
    fake.setHandler(async method => {
      if (method === 'attention.follow') {
        return new Promise(resolve => { resolveFollow = resolve })
      }
      if (method === 'attention.list') {
        return new Promise(resolve => { resolveList = resolve })
      }
      return {}
    })

    const observedIds: string[][] = []
    const unsubscribe = useAttentionStore.subscribe(state => {
      observedIds.push(state.items.map(item => item.id))
    })

    const attachPromise = useAttentionStore.getState().attachConnection({
      hostId: 'host-1',
      generation: 1,
      advertisedSupported: true,
      client: createRemoteAttentionClient(fake.transport),
    })
    await vi.waitFor(() => { expect(resolveFollow).toEqual(expect.any(Function)) })

    // 512 handshake events fill client-core's buffer without overflowing it; rev 2 removes approval-old.
    fake.emit('attention.follow.event', {
      type: 'remove',
      revision: 2,
      digest: makeDigest({ revision: 2, runningSessions: 1 }),
      itemId: 'approval-old',
    } satisfies AttentionFollowEvent)
    for (let rev = 3; rev <= 513; rev += 1) {
      fake.emit('attention.follow.event', {
        type: 'upsert',
        revision: rev,
        digest: makeDigest({ revision: rev, runningSessions: 1 }),
        item: makeItem({ id: 'running', sessionId: 's-run', status: 'running', updatedAt: rev }),
      } satisfies AttentionFollowEvent)
    }

    // Resolve attention.follow so client-core replays all 512 events into store's pendingEvents,
    // then deliver the 513th event in the microtask before attachConnection installs the snapshot.
    resolveFollow({
      revision: 1,
      digest: makeDigest({ revision: 1, pendingApprovals: 1, runningSessions: 1 }),
      items: [
        makeItem({ id: 'approval-old', sessionId: 's-apr', status: 'waiting_approval', updatedAt: 1 }),
        makeItem({ id: 'running', sessionId: 's-run', status: 'running', updatedAt: 1 }),
      ],
    })
    queueMicrotask(() => {
      fake.emit('attention.follow.event', {
        type: 'upsert',
        revision: 514,
        digest: makeDigest({ revision: 514, runningSessions: 1 }),
        item: makeItem({ id: 'running', sessionId: 's-run', status: 'running', updatedAt: 514 }),
      } satisfies AttentionFollowEvent)
    })

    await vi.waitFor(() => { expect(resolveList).toEqual(expect.any(Function)) })

    // A follow event arriving while the resync snapshot is in flight must be applied on top of it.
    fake.emit('attention.follow.event', {
      type: 'upsert',
      revision: 515,
      digest: makeDigest({ revision: 515, pendingQuestions: 1, runningSessions: 1 }),
      item: makeItem({ id: 'question-after-resync', sessionId: 's-q', status: 'waiting_question', updatedAt: 515 }),
    } satisfies AttentionFollowEvent)

    resolveList({
      revision: 514,
      digest: makeDigest({ revision: 514, runningSessions: 1 }),
      items: [makeItem({ id: 'running', sessionId: 's-run', status: 'running', updatedAt: 514 })],
    })

    await attachPromise
    unsubscribe()

    const state = useAttentionStore.getState()
    expect(state.revision).toBe(515)
    expect(state.loading).toBe(false)
    expect(state.supported).toBe(true)
    expect(state.items.map(item => item.id)).toEqual(['question-after-resync', 'running'])
    expect(fake.calls.filter(c => c.method === 'attention.list')).toHaveLength(1)
    expect(observedIds.some(ids => ids.includes('approval-old'))).toBe(false)
  })

  it('stops the follow subscription and falls back safely when pre-live overflow resync fails', async () => {
    const fake = createFakeAttentionTransport()
    let resolveFollow!: (value: unknown) => void
    fake.setHandler(async method => {
      if (method === 'attention.follow') {
        return new Promise(resolve => { resolveFollow = resolve })
      }
      if (method === 'attention.list') {
        throw new Error('LIST_FAILED')
      }
      return {}
    })

    const attachPromise = useAttentionStore.getState().attachConnection({
      hostId: 'host-1',
      generation: 1,
      advertisedSupported: true,
      client: createRemoteAttentionClient(fake.transport),
    })
    await vi.waitFor(() => { expect(resolveFollow).toEqual(expect.any(Function)) })

    for (let rev = 2; rev <= 513; rev += 1) {
      fake.emit('attention.follow.event', {
        type: 'upsert',
        revision: rev,
        digest: makeDigest({ revision: rev, runningSessions: 1 }),
        item: makeItem({ id: 'running', sessionId: 's-run', status: 'running', updatedAt: rev }),
      } satisfies AttentionFollowEvent)
    }

    resolveFollow({
      revision: 1,
      digest: makeDigest({ revision: 1, pendingApprovals: 1 }),
      items: [makeItem({ id: 'approval-old', sessionId: 's-apr', status: 'waiting_approval', updatedAt: 1 })],
    })
    queueMicrotask(() => {
      fake.emit('attention.follow.event', {
        type: 'upsert',
        revision: 514,
        digest: makeDigest({ revision: 514, runningSessions: 1 }),
        item: makeItem({ id: 'running', sessionId: 's-run', status: 'running', updatedAt: 514 }),
      } satisfies AttentionFollowEvent)
    })

    await attachPromise

    const state = useAttentionStore.getState()
    expect(state.supported).toBe(false)
    expect(state.loading).toBe(false)
    expect(state.items).toEqual([])
    expect(fake.calls.some(c => c.method === 'attention.unfollow')).toBe(true)
  })

  it('drops in-flight follow resolutions, buffered events, and late events after switching Host or detaching', async () => {
    const fakeA = createFakeAttentionTransport()
    let resolveFollowA!: (value: unknown) => void
    fakeA.setHandler(async method => {
      if (method === 'attention.follow') {
        return new Promise(resolve => { resolveFollowA = resolve })
      }
      return {}
    })

    const attachA = useAttentionStore.getState().attachConnection({
      hostId: 'host-a',
      generation: 1,
      advertisedSupported: true,
      client: createRemoteAttentionClient(fakeA.transport),
    })
    await vi.waitFor(() => { expect(resolveFollowA).toEqual(expect.any(Function)) })

    fakeA.emit('attention.follow.event', {
      type: 'upsert',
      revision: 6,
      digest: makeDigest({ revision: 6, pendingApprovals: 1 }),
      item: makeItem({ id: 'host-a-buffered', sessionId: 'sa-buf', status: 'waiting_approval', updatedAt: 600 }),
    } satisfies AttentionFollowEvent)

    // Switch to Host B while Host A's attention.follow is still pending.
    const fakeB = createFakeAttentionTransport()
    fakeB.setHandler(async method => method === 'attention.follow'
      ? {
          revision: 2,
          digest: makeDigest({ revision: 2, runningSessions: 1 }),
          items: [makeItem({ id: 'host-b-run', sessionId: 'sb-1', status: 'running', updatedAt: 200 })],
        }
      : {})

    await useAttentionStore.getState().attachConnection({
      hostId: 'host-b',
      generation: 2,
      advertisedSupported: true,
      client: createRemoteAttentionClient(fakeB.transport),
    })

    // Host A's old follow RPC resolves late and emits another late event.
    resolveFollowA({
      revision: 5,
      digest: makeDigest({ revision: 5, pendingApprovals: 1 }),
      items: [makeItem({ id: 'host-a-stale', sessionId: 'sa-1', status: 'waiting_approval', updatedAt: 500 })],
    })
    await attachA
    fakeA.emit('attention.follow.event', {
      type: 'upsert',
      revision: 99,
      digest: makeDigest({ revision: 99, pendingQuestions: 1 }),
      item: makeItem({ id: 'host-a-late', sessionId: 'sa-late', status: 'waiting_question', updatedAt: 999 }),
    } satisfies AttentionFollowEvent)

    expect(useAttentionStore.getState().hostId).toBe('host-b')
    expect(useAttentionStore.getState().connectionGeneration).toBe(2)
    expect(useAttentionStore.getState().revision).toBe(2)
    expect(useAttentionStore.getState().items.map(item => item.id)).toEqual(['host-b-run'])
    expect(useAttentionStore.getState().cachedByHost['host-a']).toBeUndefined()

    // Synchronous attach followed immediately by detach must leave the store detached.
    const fakeC = createFakeAttentionTransport()
    fakeC.setHandler(async method => method === 'attention.follow'
      ? {
          revision: 1,
          digest: makeDigest({ revision: 1, runningSessions: 1 }),
          items: [makeItem({ id: 'host-c-run', sessionId: 'sc-1', status: 'running', updatedAt: 300 })],
        }
      : {})
    const attachC = useAttentionStore.getState().attachConnection({
      hostId: 'host-c',
      generation: 3,
      advertisedSupported: true,
      client: createRemoteAttentionClient(fakeC.transport),
    })
    const detachC = useAttentionStore.getState().detachConnection()
    await Promise.all([attachC, detachC])

    expect(useAttentionStore.getState().hostId).toBeUndefined()
    expect(useAttentionStore.getState().items).toEqual([])
    expect(useAttentionStore.getState().cachedByHost['host-c']).toBeUndefined()
  })

  it('falls back gracefully on legacy Hosts and includes DS-Bot approvals, questions, and work', async () => {
    const fake = createFakeAttentionTransport()
    fake.setHandler(async () => {
      throw Object.assign(new Error('Method not found'), { code: 'METHOD_NOT_FOUND' })
    })
    await useAttentionStore.getState().attachConnection({
      hostId: 'legacy-host',
      generation: 1,
      advertisedSupported: false,
      client: createRemoteAttentionClient(fake.transport),
    })

    expect(useAttentionStore.getState().supported).toBe(false)
    expect(await useAttentionStore.getState().resolveToken(VALID_TOKEN)).toEqual({ kind: 'inbox' })

    const botState: BotState = {
      bots: [{
        id: 'bot-1',
        sessionId: 'bot-sess-1',
        name: 'Research Bot',
        role: 'Analyst',
        instructions: '',
        model: 'ds',
        effort: 'medium',
        main: true,
      }],
      rooms: [{
        id: 'room-1',
        sessionId: 'room-sess-1',
        name: 'Core Room',
        members: ['bot-1'],
        notice: '',
        admin: 'bot-1',
      }],
      agents: [],
      exchangeTurns: {},
      btwCards: {},
      btwSupported: false,
      sideChats: {},
      activity: {},
      work: {
        bots: {},
        rooms: { 'room-1': { running: true, updatedAt: 500 } },
        waiting: {},
        turns: {},
        steered: {},
      },
      questions: {
        'bot-sess-1': { id: 'q-bot-1', question: 'Confirm deploy target?', updatedAt: 700 },
      },
      views: {},
      closedCards: {},
      imVia: {},
      connectorRequests: {},
      mailRequests: {},
      approvals: [
        { id: 'apr-bot-1', botId: 'bot-1', sessionId: 'bot-sess-2', answerable: true, toolName: 'bash', updatedAt: 600 },
      ],
      models: [],
    }

    const derived = deriveLegacyAttentionItems({
      sessions: [
        { sessionId: 's-codex', backend: 'codex', title: 'Fix tests', running: false, blank: false, updatedAt: 400 },
        { sessionId: 's-done', backend: 'harness', title: 'Build report', running: false, blank: false, updatedAt: 300 },
        { sessionId: 's-fail', backend: 'claude', title: 'Deploy', running: false, blank: false, updatedAt: 350 },
      ],
      sessionLifecycles: {
        's-done': { seq: 5, running: false, finished: 'completed' },
        's-fail': { seq: 6, running: false, finished: 'failed' },
      },
      messages: {
        's-codex': [{ id: 'a1', kind: 'approval', sessionId: 's-codex', createdAt: 400, approvalId: 'a1', toolName: 'shell' }],
      },
      botState,
      now: 1000,
    })

    const groups = selectAttentionGroups(derived)
    expect(groups.attention.map(i => i.status)).toEqual([
      'waiting_question',
      'waiting_approval',
      'waiting_approval',
      'failed_unread',
    ])
    expect(groups.attention[0]).toMatchObject({ backend: 'ds-bot', mode: 'bot', sessionTitle: 'Research Bot' })
    expect(groups.finished.map(i => i.sessionId)).toEqual(['s-done'])
    expect(groups.running.map(i => ({ backend: i.backend, sessionId: i.sessionId }))).toEqual([
      { backend: 'ds-bot', sessionId: 'room-sess-1' },
    ])

    const counts = selectAttentionCounts(derived)
    expect(counts).toEqual({
      pendingApprovals: 2,
      pendingQuestions: 1,
      runningSessions: 1,
      completedUnread: 1,
      failedUnread: 1,
      totalUrgent: 3,
      totalActive: 6,
    })
  })
})

describe('selectCrossHostAttentionCounts', () => {
  it('excludes only the viewed agent completion while its read acknowledgement is pending', () => {
    const done = makeItem({ id: 'done', sessionId: 's1', status: 'completed_unread' })
    const chat = { devices: [], connectedHostId: 'host', viewingAgentSessionId: 's1' }
    expect(selectCrossHostAttentionCounts({ ...chat, activeItems: [done] }).totalActive).toBe(0)
    expect(selectCrossHostAttentionCounts({ devices: [], activeItems: [done] }).totalActive).toBe(1)
    expect(selectCrossHostAttentionCounts({
      ...chat,
      activeItems: [
        done,
        makeItem({ id: 'other', sessionId: 's2', status: 'completed_unread' }),
        makeItem({ id: 'bot', sessionId: 's1', status: 'completed_unread', backend: 'ds-bot', mode: 'bot' }),
        makeItem({ id: 'failed', sessionId: 's1', status: 'failed_unread' }),
        makeItem({ id: 'approval', sessionId: 's1', status: 'waiting_approval' }),
      ],
    })).toMatchObject({ totalActive: 4, completedUnread: 2, failedUnread: 1, pendingApprovals: 1 })
  })
})

describe('selectViewingUnreadItemIds', () => {
  it('selects completed and failed unread ids for the viewed session and mode only', () => {
    const items = [
      makeItem({ id: 'done', sessionId: 's1', status: 'completed_unread' }),
      makeItem({ id: 'failed', sessionId: 's1', status: 'failed_unread' }),
      makeItem({ id: 'running', sessionId: 's1', status: 'running' }),
      makeItem({ id: 'approval', sessionId: 's1', status: 'waiting_approval' }),
      makeItem({ id: 'other-session', sessionId: 's2', status: 'completed_unread' }),
      makeItem({ id: 'bot-mode', sessionId: 's1', status: 'completed_unread', backend: 'ds-bot', mode: 'bot' }),
    ]
    expect(selectViewingUnreadItemIds(items, { sessionId: 's1', mode: 'agent' })).toEqual(['done', 'failed'])
    expect(selectViewingUnreadItemIds(items, { sessionId: 's1', mode: 'bot' })).toEqual(['bot-mode'])
    expect(selectViewingUnreadItemIds(items, { sessionId: 's1' })).toEqual(['done', 'failed', 'bot-mode'])
    expect(selectViewingUnreadItemIds(items, { sessionId: '' })).toEqual([])
  })
})

describe('legacy attention display titles', () => {
  it('never surfaces a bare session id for DS-Bot, ACP (<backend>:<nativeId> / acp:<backend>:<nativeId>), or truncated long ids', async () => {
    const longId = `session-${'a'.repeat(200)}`
    const cases: Array<{ sessionId: string; backend: string; title: string; expectedTitle: string }> = [
      { sessionId: 'session-bb1328c8', backend: 'ds-bot', title: '', expectedTitle: 'DS-Bot' },
      { sessionId: 'session-bb1328c8', backend: 'ds-bot', title: 'session-bb1328c8', expectedTitle: 'DS-Bot' },
      { sessionId: 'claude:0195a3', backend: 'claude', title: '0195a3', expectedTitle: strings.comfort.liveTaskDefaultTitle },
      { sessionId: 'claude:0195a3', backend: 'claude', title: 'claude:0195a3', expectedTitle: strings.comfort.liveTaskDefaultTitle },
      { sessionId: 'acp:claude:0195a3', backend: 'claude', title: '0195a3', expectedTitle: strings.comfort.liveTaskDefaultTitle },
      { sessionId: 'antigravity:session-123', backend: 'antigravity', title: ' session-123 ', expectedTitle: strings.comfort.liveTaskDefaultTitle },
      { sessionId: longId, backend: 'harness', title: longId.slice(0, MAX_ATTENTION_TITLE_CHARS), expectedTitle: strings.comfort.liveTaskDefaultTitle },
    ]
    for (const c of cases) {
      const derived = deriveLegacyAttentionItems({
        sessions: [{ sessionId: c.sessionId, backend: c.backend as never, title: c.title, running: true, blank: false, updatedAt: 100 }],
        botState: undefined,
        now: 1000,
      })
      expect(derived.find(item => item.status === 'running')?.sessionTitle).toBe(c.expectedTitle)
    }

    // Live attention.follow snapshots also normalize ACP bare nativeId titles
    const fake = createFakeAttentionTransport()
    fake.setHandler(async method => method === 'attention.follow'
      ? {
          revision: 1,
          digest: makeDigest({ revision: 1, runningSessions: 1 }),
          items: [makeItem({
            id: 'acp-1',
            backend: 'acp',
            acpAdapter: 'claude',
            sessionId: 'claude:0195a3',
            sessionTitle: '0195a3',
            status: 'running',
          })],
        }
      : {})
    await useAttentionStore.getState().attachConnection({
      hostId: 'host-acp',
      generation: 1,
      advertisedSupported: true,
      client: createRemoteAttentionClient(fake.transport),
    })
    expect(useAttentionStore.getState().items[0]?.sessionTitle).toBe(strings.comfort.liveTaskDefaultTitle)
  })

  it('falls back to DS-Bot when bot/room names are empty, whitespace, or bare session ids (including questions & part sessions)', () => {
    for (const badName of ['', '   ', 'bot-sess-1']) {
      const botState = {
        bots: [{ id: 'bot-1', sessionId: 'bot-sess-1', parts: ['bot-part-1'], name: badName, preview: '预览', role: 'Analyst', instructions: '', model: 'ds', effort: 'medium', main: true }],
        rooms: [{ id: 'room-1', sessionId: 'room-sess-1', name: badName === 'bot-sess-1' ? 'room-sess-1' : badName, members: ['bot-1'], notice: '', admin: 'bot-1' }],
        agents: [],
        exchangeTurns: {}, btwCards: {}, btwSupported: false, sideChats: {}, activity: {},
        work: {
          bots: { 'bot-1': { running: true, updatedAt: 500 } },
          rooms: { 'room-1': { running: true, updatedAt: 400 } },
          waiting: {}, turns: {}, steered: {},
        },
        questions: {
          'bot-part-1': { id: 'q-part-1', sessionId: 'bot-part-1', question: 'Continue?', updatedAt: 700 },
        },
        approvals: [{ id: 'apr-1', botId: 'bot-1', sessionId: 'bot-sess-2', answerable: true, toolName: 'bash', updatedAt: 600 }],
        views: {}, closedCards: {}, imVia: {}, connectorRequests: {}, mailRequests: {},
      } as unknown as BotState
      const derived = deriveLegacyAttentionItems({ botState, now: 1000 })
      expect(derived.find(i => i.id === 'legacy:bot:approval:apr-1')?.sessionTitle).toBe('DS-Bot')
      expect(derived.find(i => i.id === 'legacy:bot:question:q-part-1')?.sessionTitle).toBe('DS-Bot')
      expect(derived.find(i => i.id === 'legacy:bot:running:bot-sess-1')?.sessionTitle).toBe('DS-Bot')
      expect(derived.find(i => i.id === 'legacy:bot:running:room-sess-1')?.sessionTitle).toBe('DS-Bot')
    }
  })

  it('uses the bot preview as the summary of a running DS-Bot bot entry', () => {
    const botState = {
      bots: [{ id: 'bot-1', sessionId: 'bot-sess-1', name: 'Research Bot', preview: '最后一次回复摘要', role: 'Analyst', instructions: '', model: 'ds', effort: 'medium', main: true }],
      rooms: [],
      agents: [],
      exchangeTurns: {}, btwCards: {}, btwSupported: false, sideChats: {}, activity: {},
      work: { bots: { 'bot-1': { running: true, updatedAt: 500 } }, rooms: {}, waiting: {}, turns: {}, steered: {} },
      questions: {}, views: {}, closedCards: {}, imVia: {}, connectorRequests: {}, mailRequests: {},
    } as unknown as BotState
    const derived = deriveLegacyAttentionItems({
      sessions: [{ sessionId: 'bot-sess-1', backend: 'ds-bot', title: '', running: true, blank: false, updatedAt: 100 }],
      botState,
      now: 1000,
    })
    const running = derived.find(item => item.sessionId === 'bot-sess-1' && item.status === 'running')
    expect(running?.sessionTitle).toBe('Research Bot')
    expect(running?.summary).toBe('最后一次回复摘要')
  })

  it('uses subagent descriptor and parent roster names instead of the generic fallback', () => {
    const parent = {
      sessionId: 'parent-1',
      backend: 'harness' as const,
      title: 'Lead session',
      running: false,
      blank: false,
      updatedAt: 100,
      projections: {
        values: {
          subagentCatalog: [
            { id: 'child-descriptor', mode: 'continuable', label: 'Side: New thread' },
            { id: 'child-roster', mode: 'one-shot', name: 'login-audit', label: '审查登录模块' },
          ],
        },
      },
    }
    const sessions = [
      parent,
      {
        sessionId: 'child-descriptor',
        backend: 'harness' as const,
        title: '',
        running: true,
        blank: false,
        updatedAt: 100,
        parentSessionId: 'parent-1',
        origin: 'subagent' as const,
        projections: { values: { subagent: { mode: 'continuable', label: 'Side: New thread' } } },
      },
      {
        sessionId: 'child-roster',
        backend: 'harness' as const,
        title: '',
        running: true,
        blank: false,
        updatedAt: 100,
        parentSessionId: 'parent-1',
        origin: 'subagent' as const,
      },
    ]
    const derived = deriveLegacyAttentionItems({ sessions, botState: undefined, now: 1000 })
    expect(derived.find(item => item.sessionId === 'child-descriptor')?.sessionTitle).toBe('Side: New thread')
    expect(derived.find(item => item.sessionId === 'child-roster')?.sessionTitle).toBe('审查登录模块')

    // Host items that already collapsed to the generic fallback are rescued from the catalog.
    const collapsed = makeItem({
      id: 'run-child',
      sessionId: 'child-roster',
      sessionTitle: strings.comfort.liveTaskDefaultTitle,
      status: 'running',
    })
    expect(resolveCatalogAttentionTitle(collapsed, sessions)).toBe('审查登录模块')
    expect(resolveCatalogAttentionTitle({ ...collapsed, sessionTitle: '审查登录模块' }, sessions)).toBeUndefined()
    expect(resolveCatalogAttentionTitle({ ...collapsed, mode: 'bot' }, sessions)).toBeUndefined()
  })
})

describe('live-surface unified bridge', () => {
  it('normalizes bare session ids, ACP native ids, DS-Bot titles, handoff markers, and overlong titles across live tasks and alerts', async () => {
    const overlong = 'T'.repeat(MAX_ATTENTION_TITLE_CHARS + 20)
    const cases: Array<{ item: AttentionItem; expectedTitle: string }> = [
      {
        item: makeItem({ id: 'run-h', sessionId: 'session-bb1328c8', sessionTitle: 'session-bb1328c8', status: 'running' }),
        expectedTitle: strings.comfort.liveTaskDefaultTitle,
      },
      {
        item: makeItem({ id: 'run-acp', backend: 'acp', acpAdapter: 'claude', sessionId: 'claude:0195a3', sessionTitle: '0195a3', status: 'running' }),
        expectedTitle: strings.comfort.liveTaskDefaultTitle,
      },
      {
        item: makeItem({ id: 'run-bot', backend: 'ds-bot', mode: 'bot', sessionId: 'bot-sess-1', sessionTitle: 'bot-sess-1', status: 'running' }),
        expectedTitle: 'DS-Bot',
      },
      {
        item: makeItem({ id: 'run-bot-empty', backend: 'ds-bot', mode: 'bot', sessionId: 'bot-sess-2', sessionTitle: '   ', status: 'running' }),
        expectedTitle: 'DS-Bot',
      },
      {
        item: makeItem({ id: 'run-handoff', sessionId: 's-ho', sessionTitle: '<!-- dsh-handoff:v1 {"sourceBackend":"codex","targetBackend":"claude"} -->', status: 'running' }),
        expectedTitle: 'Codex → Claude',
      },
      {
        item: makeItem({ id: 'run-long', sessionId: 's-long', sessionTitle: overlong, status: 'running' }),
        expectedTitle: overlong.slice(0, MAX_ATTENTION_TITLE_CHARS),
      },
    ]
    for (const c of cases) {
      for (const useV2 of [false, true]) {
        const updates: unknown[][] = []
        const alerts: unknown[][] = []
        const foreground: LiveSurfaceForegroundBridge = {
          notifyTask(...args: unknown[]) { alerts.push(args) },
          ...(useV2 ? { notifyAttention(...args: unknown[]) { alerts.push(args) } } : {}),
          async updateLiveTask(...args: unknown[]) { updates.push(args) },
          ...(useV2 ? { async updateLiveTaskV2(...args: unknown[]) { updates.push(args) } } : {}),
          async clearLiveTask() {},
        }
        const controller = createLiveSurfaceController({ foreground, getReactNative: () => ({ Platform: { OS: 'android' } }) })
        await controller.sync({
          hostId: 'host', connected: true, notificationsEnabled: true, appState: 'background',
          items: [{ ...c.item, status: 'waiting_approval' }],
          digest: null,
        })
        expect(updates).toHaveLength(1)
        expect(updates[0]?.[3]).toBe(c.expectedTitle)
        expect(alerts).toHaveLength(1)
        expect(alerts[0]?.[useV2 ? 3 : 2]).toBe(c.expectedTitle)
      }
    }
  })

  it('clears a queued Android task when the Host disconnects before the first update settles', async () => {
    const calls: string[] = []
    const foreground: LiveSurfaceForegroundBridge = {
      notifyTask: vi.fn(),
      async updateLiveTask() { calls.push('update') },
      async clearLiveTask() { calls.push('clear') },
    }
    const controller = createLiveSurfaceController({ foreground, getReactNative: () => ({ Platform: { OS: 'android' } }) })
    const snapshot = { hostId: 'host', connected: true, notificationsEnabled: true, appState: 'active',
      items: [makeItem({ id: 'run', sessionId: 's', status: 'running' })], digest: null }
    await Promise.all([controller.sync(snapshot), controller.sync({ ...snapshot, connected: false })])
    expect(calls).toEqual(['update', 'clear'])
  })

  it('includes a failed unread turn in the local digest and iOS activity with or without that digest', async () => {
    const items = [makeItem({ id: 'fail', sessionId: 's', status: 'failed_unread' })]
    const digest = deriveAttentionDigest(items, 1)
    expect(digest).toMatchObject({ completedUnread: 1, urgentKind: 'turn_failed' })
    for (const snapshotDigest of [null, digest]) {
      const update = vi.fn()
      const controller = createLiveSurfaceController({ getReactNative: () => ({
        Platform: { OS: 'ios' }, NativeModules: { DshRemoteLiveActivity: { update } },
      }) })
      await controller.sync({ hostId: 'host', connected: true, notificationsEnabled: true, appState: 'background',
        items, digest: snapshotDigest })
      expect(update).toHaveBeenCalledWith(expect.objectContaining({ completedUnread: 1 }), expect.any(String))
    }
  })

  it('updates Android LiveTaskV2 with extraCount & deep link, deduplicates alerts, and clears alerts when approvals resolve', async () => {
    const foreground: LiveSurfaceForegroundBridge = {
      notifyTask: vi.fn(),
      notifyAttention: vi.fn(),
      clearAttentionAlerts: vi.fn(async () => undefined),
      updateLiveTask: vi.fn(async () => undefined),
      updateLiveTaskV2: vi.fn(async () => undefined),
      clearLiveTask: vi.fn(async () => undefined),
    }

    const controller = createLiveSurfaceController({
      foreground,
      getReactNative: () => ({ Platform: { OS: 'android' }, NativeModules: {} }),
    })

    const approval = makeItem({
      id: 'item-a1',
      sessionId: 's1',
      backend: 'codex',
      mode: 'agent',
      sessionTitle: 'PR Review',
      status: 'waiting_approval',
      summary: 'Run git push',
      updatedAt: 2000,
    })
    const running = makeItem({
      id: 'item-r1',
      sessionId: 's2',
      backend: 'ds-bot',
      mode: 'bot',
      sessionTitle: 'Research Bot',
      status: 'running',
      updatedAt: 1500,
    })
    const digest = makeDigest({
      revision: 2,
      pendingApprovals: 1,
      runningSessions: 1,
      urgentKind: 'approval_needed',
      urgency: 'critical',
      attentionToken: VALID_TOKEN,
    })

    // 1. Backgrounded -> fires notifyAttention once and updates LiveTaskV2 with extraCount=1 & token deep link
    await controller.sync({
      hostId: 'host-1',
      connected: true,
      appState: 'background',
      notificationsEnabled: true,
      activeSessionId: 's1',
      activeMode: 'agent',
      items: [running, approval],
      digest,
    })

    expect(foreground.updateLiveTaskV2).toHaveBeenCalledTimes(1)
    expect(foreground.updateLiveTaskV2).toHaveBeenCalledWith(
      'host-1',
      `dshremote://attention?host=host-1&token=${VALID_TOKEN}`,
      'X',
      'PR Review',
      expect.any(String),
      true,
      2000,
      'Run git push',
      1,
      expect.objectContaining({ phase: expect.any(String), startedAtMs: 0 }),
    )
    expect(foreground.notifyAttention).toHaveBeenCalledTimes(1)
    expect(foreground.notifyAttention).toHaveBeenCalledWith(
      'host-1',
      `dshremote://attention?host=host-1&token=${VALID_TOKEN}`,
      'attention:host-1:s1',
      'PR Review',
      expect.stringMatching(/^Codex · .*Run git push/),
    )

    // 2. Identical sync -> deduplicated (no duplicate alert or redundant LiveTaskV2 update)
    await controller.sync({
      hostId: 'host-1',
      connected: true,
      appState: 'background',
      notificationsEnabled: true,
      activeSessionId: 's1',
      activeMode: 'agent',
      items: [running, approval],
      digest,
    })
    expect(foreground.notifyAttention).toHaveBeenCalledTimes(1)
    expect(foreground.updateLiveTaskV2).toHaveBeenCalledTimes(1)

    // 3. Approval resolved on Desktop -> pending approvals drop to 0 -> clearAttentionAlerts(hostId) called!
    await controller.sync({
      hostId: 'host-1',
      connected: true,
      appState: 'background',
      notificationsEnabled: true,
      activeSessionId: 's1',
      activeMode: 'agent',
      items: [running],
      digest: makeDigest({ revision: 3, runningSessions: 1 }),
    })

    expect(foreground.clearAttentionAlerts).toHaveBeenCalledTimes(1)
    expect(foreground.clearAttentionAlerts).toHaveBeenCalledWith('host-1')
    expect(foreground.updateLiveTaskV2).toHaveBeenLastCalledWith(
      'host-1',
      'dshremote://conversation?host=host-1&session=s2&mode=bot',
      'B',
      'Research Bot',
      expect.any(String),
      false,
      1500,
      '',
      0,
      expect.objectContaining({ phase: expect.any(String), startedAtMs: 0 }),
    )

    // 4. Foregrounded on exact session -> suppresses new alert
    await controller.sync({
      hostId: 'host-1',
      connected: true,
      appState: 'active',
      notificationsEnabled: true,
      activeSessionId: 's2',
      activeMode: 'bot',
      items: [makeItem({
        id: 'item-done-s2',
        sessionId: 's2',
        backend: 'ds-bot',
        mode: 'bot',
        sessionTitle: 'Research Bot',
        status: 'completed_unread',
        updatedAt: 3000,
      })],
      digest: makeDigest({ revision: 4, completedUnread: 1 }),
    })
    expect(foreground.notifyAttention).toHaveBeenCalledTimes(1)

    await controller.dispose()
  })

  it('uses the leading conversation for the iOS activity and the triggering conversation for each alert', async () => {
    const update = vi.fn()
    const controller = createLiveSurfaceController({ getReactNative: () => ({
      Platform: { OS: 'ios' }, NativeModules: { DshRemoteLiveActivity: { update } },
    }) })
    const running = makeItem({ id: 'r', sessionId: 's1', sessionTitle: 's1', status: 'running' })
    const done = makeItem({ id: 'd', sessionId: 's2', sessionTitle: 'Completed review', status: 'completed_unread', workspaceLabel: 'C:\\private\\Beta' })
    const snapshot = {
      hostId: 'host-1', connected: true, appState: 'background', notificationsEnabled: true,
      activeSessionId: 's2', items: [done, running], digest: null,
      workspaces: [{ workspaceId: 'w1', title: '', path: '/private/Alpha', sessionIds: ['s1'], createdAt: '', updatedAt: '' }],
      conversationTitle: (item: AttentionItem) => item.sessionId === 's1' ? 'Running review' : undefined,
    }
    await controller.sync(snapshot)
    expect(update).toHaveBeenCalledWith(expect.objectContaining({
      workspaceLabel: 'Alpha', conversationTitle: 'Running review', alertTitle: 'Completed review',
    }), expect.stringMatching(/^Beta/))
    await controller.sync({ ...snapshot, items: [done] })
    expect(update).toHaveBeenLastCalledWith(expect.objectContaining({
      workspaceLabel: 'Beta', conversationTitle: 'Completed review',
    }), null)
    await controller.sync({ ...snapshot, items: [{ ...done, workspaceLabel: undefined }] })
    expect(update).toHaveBeenLastCalledWith(expect.objectContaining({ workspaceLabel: undefined }), null)
    expect(update).toHaveBeenCalledTimes(3)
    await controller.dispose()
  })

  it('guards iOS Live Activity safely when native module is absent and invokes it when linked', async () => {
    const foreground: LiveSurfaceForegroundBridge = {
      notifyTask: vi.fn(),
      notifyAttention: vi.fn(),
      clearAttentionAlerts: vi.fn(async () => undefined),
      updateLiveTask: vi.fn(async () => undefined),
      updateLiveTaskV2: vi.fn(async () => undefined),
      clearLiveTask: vi.fn(async () => undefined),
    }

    // Native iOS module absent -> zero crash!
    const absentController = createLiveSurfaceController({
      foreground,
      getReactNative: () => ({ Platform: { OS: 'ios' }, NativeModules: {} }),
    })
    await expect(absentController.sync({
      hostId: 'host-1',
      connected: true,
      appState: 'active',
      notificationsEnabled: true,
      items: [makeItem({ id: 'r1', sessionId: 's1', status: 'running', updatedAt: 100 })],
      digest: makeDigest({ runningSessions: 1 }),
    })).resolves.toBeUndefined()
    await expect(absentController.dispose()).resolves.toBeUndefined()

    // Native iOS module linked -> calls update and end
    const iosUpdate = vi.fn(async () => undefined)
    const iosEnd = vi.fn(async () => undefined)
    const linkedController = createLiveSurfaceController({
      foreground,
      getReactNative: () => ({
        Platform: { OS: 'ios' },
        NativeModules: {
          DshRemoteLiveActivity: { update: iosUpdate, end: iosEnd },
        },
      }),
    })
    await linkedController.sync({
      hostId: 'host-1',
      connected: true,
      appState: 'active',
      notificationsEnabled: true,
      taskDetail: () => ({ statusText: 'Thinking', startedAtMs: 42, isWaitingInput: false }),
      items: [makeItem({ id: 'r1', sessionId: 's1', status: 'running', updatedAt: 100 })],
      digest: makeDigest({ runningSessions: 1 }),
    })
    expect(iosUpdate).toHaveBeenCalledTimes(1)
    expect(iosUpdate).toHaveBeenCalledWith({
      hostId: 'host-1',
      hostName: 'host-1',
      conversationTitle: 'Session',
      pendingApprovals: 0,
      pendingQuestions: 0,
      runningSessions: 1,
      completedUnread: 0,
      attentionToken: undefined,
      phase: 'Thinking', startedAtMs: 42, paused: expect.any(String),
    }, null)
    await linkedController.sync({
      hostId: 'host-1',
      connected: true,
      appState: 'active',
      notificationsEnabled: true,
      items: [],
      digest: makeDigest(),
    })
    expect(iosEnd).toHaveBeenCalledWith('host-1')
  })

  it('gates push target sync strictly on push.wake.v1 capability', async () => {
    const fetchMock = vi.fn(async () => ({ ok: true, status: 204, body: null }))

    const skipped = await syncPushTokensIfSupported({
      baseUrl: 'https://remote.example.com',
      accessToken: 'token-123',
      pushWakeSupported: false,
      pushTarget: { platform: 'ios', pushToken: 'apns-token' },
      fetchImpl: fetchMock,
    })
    expect(skipped).toEqual({ skippedUnsupported: true })
    expect(fetchMock).not.toHaveBeenCalled()

    const synced = await syncPushTokensIfSupported({
      baseUrl: 'https://remote.example.com',
      accessToken: 'token-123',
      pushWakeSupported: true,
      hostId: 'host-1',
      pushTarget: { platform: 'ios', pushToken: 'apns-token', environment: 'production' },
      liveActivity: { activityPushToken: 'la-token', environment: 'production' },
      fetchImpl: fetchMock,
    })
    expect(synced.skippedUnsupported).toBe(false)
    expect(synced.pushTarget).toEqual({ ok: true })
    expect(synced.liveActivity).toEqual({ ok: true })
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })
})

describe('attention platform differentiation and cross-host switching state', () => {
  it('resolves distinct labels, glyphs, filters, and notification prefixes for every agent backend', async () => {
    const samples: Array<{
      item: AttentionItem
      expectedKey: string
      expectedLabel: string
      expectedBadge: string
    }> = [
      { item: makeItem({ id: '1', sessionId: 's1', backend: 'harness', status: 'running' }), expectedKey: 'harness', expectedLabel: 'DeepSeek Harness', expectedBadge: 'D' },
      { item: makeItem({ id: '2', sessionId: 's2', backend: 'codex', status: 'waiting_approval' }), expectedKey: 'codex', expectedLabel: 'Codex', expectedBadge: 'X' },
      { item: makeItem({ id: '3', sessionId: 's3', backend: 'acp', acpAdapter: 'antigravity', status: 'waiting_question' }), expectedKey: 'antigravity', expectedLabel: 'Antigravity', expectedBadge: 'A' },
      { item: makeItem({ id: '4', sessionId: 's4', backend: 'acp', acpAdapter: 'hermes', status: 'running' }), expectedKey: 'hermes', expectedLabel: 'Hermes', expectedBadge: 'H' },
      { item: makeItem({ id: '11', sessionId: 's11', backend: 'acp', acpAdapter: 'kimi', status: 'running' }), expectedKey: 'kimi', expectedLabel: 'Kimi', expectedBadge: 'K' },
      { item: makeItem({ id: '12', sessionId: 's12', backend: 'acp', acpAdapter: 'copilot', status: 'running' }), expectedKey: 'copilot', expectedLabel: 'Copilot', expectedBadge: 'G' },
      { item: makeItem({ id: '5', sessionId: 's5', backend: 'acp', acpAdapter: 'cursor', status: 'completed_unread' }), expectedKey: 'cursor', expectedLabel: 'Cursor', expectedBadge: 'U' },
      { item: makeItem({ id: '6', sessionId: 's6', backend: 'acp', acpAdapter: 'claude', status: 'running' }), expectedKey: 'claude', expectedLabel: 'Claude', expectedBadge: 'C' },
      { item: makeItem({ id: '7', sessionId: 's7', backend: 'acp', acpAdapter: 'opencode', status: 'running' }), expectedKey: 'opencode', expectedLabel: 'OpenCode', expectedBadge: 'O' },
      { item: makeItem({ id: '8', sessionId: 's8', backend: 'acp', acpAdapter: 'pi', status: 'running' }), expectedKey: 'pi', expectedLabel: 'Pi', expectedBadge: 'P' },
      { item: makeItem({ id: '9', sessionId: 's9', backend: 'ds-bot', mode: 'bot', status: 'running' }), expectedKey: 'ds-bot', expectedLabel: 'DS-Bot', expectedBadge: 'B' },
      { item: makeItem({ id: '10', sessionId: 's10', backend: 'acp', acpAdapter: 'my-custom-agent', status: 'running' }), expectedKey: 'acp:my-custom-agent', expectedLabel: 'My Custom Agent', expectedBadge: 'M' },
    ]

    for (const sample of samples) {
      const resolved = resolveAttentionBackendIdentity(sample.item)
      expect(resolved.key).toBe(sample.expectedKey)
      expect(resolved.label).toBe(sample.expectedLabel)
      expect(resolved.shortBadge).toBe(sample.expectedBadge)
    }

    const filters = selectAttentionBackendFilters(samples.map(s => s.item))
    expect(filters.map(f => f.label)).toEqual([
      'DeepSeek Harness',
      'Codex',
      'Antigravity',
      'Hermes',
      'Kimi',
      'Copilot',
      'Cursor',
      'Claude',
      'OpenCode',
      'Pi',
      'DS-Bot',
      'My Custom Agent',
    ])
    expect(filterAttentionItemsByBackend(samples.map(s => s.item), 'hermes').map(i => i.id)).toEqual(['4'])
    expect(filterAttentionItemsByBackend(samples.map(s => s.item), 'kimi').map(i => i.id)).toEqual(['11'])
    expect(filterAttentionItemsByBackend(samples.map(s => s.item), 'copilot').map(i => i.id)).toEqual(['12'])
    expect(filterAttentionItemsByBackend(samples.map(s => s.item), 'all')).toHaveLength(12)

    const foreground: LiveSurfaceForegroundBridge = {
      notifyTask: vi.fn(),
      notifyAttention: vi.fn(),
      updateLiveTask: vi.fn(async () => undefined),
      updateLiveTaskV2: vi.fn(async () => undefined),
      clearLiveTask: vi.fn(async () => undefined),
    }
    const controller = createLiveSurfaceController({
      foreground,
      getReactNative: () => ({ Platform: { OS: 'android' }, NativeModules: {} }),
    })
    await controller.sync({
      hostId: 'host-1',
      connected: true,
      appState: 'background',
      notificationsEnabled: true,
      items: [makeItem({ id: 'ag1', sessionId: 'agy:1', backend: 'acp', acpAdapter: 'antigravity', status: 'waiting_approval', summary: 'Run build' })],
      digest: makeDigest({ pendingApprovals: 1 }),
    })
    expect(foreground.notifyAttention).toHaveBeenCalledWith(
      'host-1',
      expect.any(String),
      expect.any(String),
      expect.any(String),
      expect.stringMatching(/^Antigravity · .*Run build/),
    )
    expect(foreground.updateLiveTaskV2).toHaveBeenCalledWith(
      'host-1',
      expect.any(String),
      'A',
      expect.any(String),
      expect.stringMatching(/^Antigravity · /),
      true,
      expect.any(Number),
      'Run build',
      0,
      expect.objectContaining({ phase: expect.any(String), startedAtMs: 0 }),
    )
    await controller.dispose()
  })

  it('retains per-host snapshots across host switches while respecting Server digest freshness and sign-out eviction', async () => {
    const fakeA = createFakeAttentionTransport()
    const itemA = makeItem({
      id: 'hermes-approval',
      backend: 'acp',
      acpAdapter: 'hermes',
      sessionId: 'hermes:s1',
      sessionTitle: 'Hermes task on Host A',
      status: 'waiting_approval',
      updatedAt: 500,
    })
    fakeA.setHandler(async method => {
      if (method === 'attention.follow') {
        return {
          revision: 4,
          digest: makeDigest({ revision: 4, pendingApprovals: 1, urgentKind: 'approval_needed', urgency: 'critical' }),
          items: [itemA],
        }
      }
      return {}
    })
    await useAttentionStore.getState().attachConnection({
      hostId: 'host-a',
      generation: 1,
      advertisedSupported: true,
      client: createRemoteAttentionClient(fakeA.transport),
    })

    // Switching away detaches host-a active items synchronously while keeping cachedByHost['host-a']
    const detachPromise = useAttentionStore.getState().detachConnection()
    expect(useAttentionStore.getState().hostId).toBeUndefined()
    expect(useAttentionStore.getState().items).toEqual([])
    await detachPromise
    expect(useAttentionStore.getState().cachedByHost['host-a']?.items.map(i => i.id)).toEqual(['hermes-approval'])

    const fakeB = createFakeAttentionTransport()
    const itemB = makeItem({
      id: 'cursor-run',
      backend: 'acp',
      acpAdapter: 'cursor',
      sessionId: 'cursor:s2',
      sessionTitle: 'Cursor task on Host B',
      status: 'running',
      updatedAt: 600,
    })
    fakeB.setHandler(async method => {
      if (method === 'attention.follow') {
        return {
          revision: 2,
          digest: makeDigest({ revision: 2, runningSessions: 1 }),
          items: [itemB],
        }
      }
      return {}
    })
    await useAttentionStore.getState().attachConnection({
      hostId: 'host-b',
      generation: 2,
      advertisedSupported: true,
      client: createRemoteAttentionClient(fakeB.transport),
    })

    const cachedA = useAttentionStore.getState().cachedByHost['host-a']
    const deviceA: RemoteDevice = {
      deviceId: 'host-a',
      name: 'Workstation-A',
      platform: 'darwin',
      identityKey: 'key-a',
      membershipId: 'm-a',
      online: true,
      trusted: true,
      attentionDigest: makeDigest({ revision: 4, pendingApprovals: 1, urgentKind: 'approval_needed', urgency: 'critical' }),
    }
    const deviceB: RemoteDevice = {
      deviceId: 'host-b',
      name: 'Lab-Linux',
      platform: 'linux',
      identityKey: 'key-b',
      membershipId: 'm-b',
      online: true,
      trusted: true,
      attentionDigest: makeDigest({ revision: 99, pendingQuestions: 9, runningSessions: 9 }),
    }
    const deviceC: RemoteDevice = {
      deviceId: 'host-c',
      name: 'Cloud-Worker',
      platform: 'linux',
      identityKey: 'key-c',
      membershipId: 'm-c',
      online: true,
      trusted: true,
      attentionDigest: makeDigest({ revision: 1, pendingQuestions: 1, urgentKind: 'question_needed', urgency: 'critical' }),
    }
    const deviceUntrusted: RemoteDevice = {
      deviceId: 'host-d',
      name: 'Untrusted',
      platform: 'linux',
      identityKey: 'key-d',
      membershipId: 'm-d',
      online: true,
      trusted: false,
      attentionDigest: makeDigest({ revision: 1, pendingApprovals: 5 }),
    }

    // Connected host B ignores spoofed/stale REST digest and uses live E2EE items
    expect(resolveHostAttentionOverview({
      device: deviceB,
      connectedHostId: 'host-b',
      activeItems: [itemB],
      cachedSnapshot: useAttentionStore.getState().cachedByHost['host-b'],
    })).toMatchObject({ freshness: 'live', totalActive: 1, runningSessions: 1 })

    // Other host A matches digest rev 4 -> digest-match with cached Hermes preview item
    expect(resolveHostAttentionOverview({
      device: deviceA,
      connectedHostId: 'host-b',
      activeItems: [itemB],
      cachedSnapshot: cachedA,
    })).toMatchObject({ freshness: 'digest-match', pendingApprovals: 1, items: [itemA] })

    // Newer server revision marks cached snapshot stale
    expect(resolveHostAttentionOverview({
      device: { ...deviceA, attentionDigest: makeDigest({ revision: 5, pendingApprovals: 2 }) },
      connectedHostId: 'host-b',
      activeItems: [itemB],
      cachedSnapshot: cachedA,
    })).toMatchObject({ freshness: 'digest-stale', pendingApprovals: 2, items: [itemA] })

    // Server cleared (0 active) suppresses stale cached preview cards
    expect(resolveHostAttentionOverview({
      device: { ...deviceA, attentionDigest: makeDigest({ revision: 6, urgentKind: 'clear' }) },
      connectedHostId: 'host-b',
      activeItems: [itemB],
      cachedSnapshot: cachedA,
    })).toMatchObject({ freshness: 'digest-cleared', totalActive: 0, items: [] })

    // Cross-host pill counts combine connected host-b + trusted online host-a + host-c (excluding untrusted host-d)
    expect(selectCrossHostAttentionCounts({
      devices: [deviceB, deviceA, deviceC, deviceUntrusted],
      connectedHostId: 'host-b',
      activeItems: [itemB],
    })).toEqual({
      pendingApprovals: 1,
      pendingQuestions: 1,
      runningSessions: 1,
      completedUnread: 0,
      failedUnread: 0,
      totalUrgent: 2,
      totalActive: 3,
      otherHostsUrgent: 2,
      otherHostsActive: 2,
    })

    // evictHost drops only that host; reset drops everything
    useAttentionStore.getState().evictHost('host-a')
    expect(useAttentionStore.getState().cachedByHost['host-a']).toBeUndefined()
    expect(useAttentionStore.getState().cachedByHost['host-b']).toBeDefined()
    useAttentionStore.getState().reset()
    expect(useAttentionStore.getState().cachedByHost).toEqual({})
  })

  it('ignores prototype property names when resolving custom ACP adapter metadata', () => {
    expect(resolveAttentionBackendIdentity({ backend: 'acp', acpAdapter: 'constructor' })).toMatchObject({
      key: 'acp:constructor',
      label: 'Constructor',
      shortBadge: 'C',
    })
    expect(resolveAttentionBackendIdentity({ backend: 'acp', acpAdapter: 'toString' })).toMatchObject({
      key: 'acp:tostring',
      label: 'toString',
      shortBadge: 'T',
    })
  })
})

function makeEmptyBotState(overrides: Partial<BotState> = {}): BotState {
  return {
    bots: [],
    rooms: [],
    agents: [],
    exchangeTurns: {},
    btwCards: {},
    btwSupported: false,
    sideChats: {},
    activity: {},
    work: { bots: {}, rooms: {}, waiting: {}, turns: {}, steered: {} },
    questions: {},
    views: {},
    closedCards: {},
    imVia: {},
    connectorRequests: {},
    mailRequests: {},
    approvals: [],
    models: [],
    ...overrides,
  }
}

describe('legacy attention derivation pipeline', () => {
  it('filters resolved or non-answerable DS-Bot approvals and resolves session/summary fallbacks', () => {
    const botState = makeEmptyBotState({
      bots: [{
        id: 'bot-1',
        sessionId: 'bot-sess-1',
        name: 'Ops Bot',
        role: 'Ops',
        instructions: '',
        model: 'ds',
        effort: 'medium',
        main: true,
      }],
      rooms: [{
        id: 'room-1',
        sessionId: 'room-sess-1',
        name: 'Release Room',
        members: ['bot-1'],
        notice: '',
        admin: 'bot-1',
      }],
      approvals: [
        { id: 'skip-resolved-flag', botId: 'bot-1', resolved: true, updatedAt: 100 },
        { id: 'skip-unanswerable', botId: 'bot-1', answerable: false, updatedAt: 100 },
        { id: 'skip-resolved', botId: 'bot-1', status: 'resolved', updatedAt: 100 },
        { id: 'skip-approved', botId: 'bot-1', status: 'approved', updatedAt: 100 },
        { id: 'skip-rejected', botId: 'bot-1', status: 'rejected', updatedAt: 100 },
        { id: 'skip-cancelled', botId: 'bot-1', status: 'cancelled', updatedAt: 100 },
        { id: 'skip-no-session', botId: 'missing-bot', updatedAt: 100 },
        { id: 'apr-room', roomId: 'room-1', botId: 'bot-1', reason: 'Deploy prod', updatedAt: 300 },
        { botId: 'bot-1', tool: 'shell_exec', updatedAt: 200 },
      ],
    })

    const derived = deriveLegacyAttentionItems({ botState, now: 1000 })
    expect(derived).toEqual([
      {
        id: 'legacy:bot:approval:apr-room',
        backend: 'ds-bot',
        mode: 'bot',
        sessionId: 'room-sess-1',
        sessionTitle: 'Release Room',
        status: 'waiting_approval',
        summary: 'Deploy prod',
        updatedAt: 300,
      },
      {
        id: 'legacy:bot:approval:bot-sess-1',
        backend: 'ds-bot',
        mode: 'bot',
        sessionId: 'bot-sess-1',
        sessionTitle: 'Ops Bot',
        status: 'waiting_approval',
        summary: 'shell exec',
        updatedAt: 200,
      },
    ])
  })

  it('preserves first-match-wins indexing and rooms.ownParts isolation between questions and titles/previews', () => {
    const botState = makeEmptyBotState({
      bots: [
        {
          id: 'dup-bot',
          sessionId: 'bot-sess-first',
          parts: ['shared-part'],
          name: 'First Bot',
          preview: 'First preview',
          role: 'Analyst',
          instructions: '',
          model: 'ds',
          effort: 'medium',
          main: true,
        },
        {
          id: 'dup-bot',
          sessionId: 'bot-sess-second',
          parts: ['shared-part'],
          name: 'Second Bot',
          preview: 'Second preview',
          role: 'Analyst',
          instructions: '',
          model: 'ds',
          effort: 'medium',
          main: false,
        },
      ],
      rooms: [
        {
          id: 'room-1',
          sessionId: 'room-sess-1',
          parts: ['room-part-1'],
          ownParts: ['room-own-part-1'],
          name: 'Primary Room',
          preview: 'Room preview text',
          members: ['dup-bot'],
          notice: '',
          admin: 'dup-bot',
        },
      ],
      questions: {
        empty: {},
        answered: { id: 'q-ans', answered: true, question: 'Ignore answered' },
        dismissed: { id: 'q-dis', dismissed: true, question: 'Ignore dismissed' },
        resolved: { id: 'q-res', resolved: true, question: 'Ignore resolved' },
        'shared-part': { id: 'q-shared', prompt: 'Pick option?', updatedAt: 500 },
        'room-own-part-1': { id: 'q-own', text: 'Own part question', updatedAt: 400 },
      },
    })

    const derived = deriveLegacyAttentionItems({
      botState,
      sessions: [
        { sessionId: 'room-own-part-1', backend: 'ds-bot', title: '', running: true, blank: false, updatedAt: 300 },
      ],
      now: 1000,
    })

    // shared-part resolves to first bot via first-match-wins
    expect(derived.find(i => i.id === 'legacy:bot:question:q-shared')).toMatchObject({
      sessionId: 'bot-sess-first',
      sessionTitle: 'First Bot',
      summary: 'Pick option?',
    })
    // rooms.ownParts does NOT remap question key to room.sessionId (stays 'room-own-part-1'),
    // while botSessionTitle still resolves the room name via rooms.ownParts
    expect(derived.find(i => i.id === 'legacy:bot:question:q-own')).toMatchObject({
      sessionId: 'room-own-part-1',
      sessionTitle: 'Primary Room',
      summary: 'Own part question',
    })
    // Because q-own covered 'room-own-part-1' and botSessionIds includes ownParts,
    // the agent session pass skips duplicating 'room-own-part-1' as running
    expect(derived.filter(i => i.sessionId === 'room-own-part-1')).toHaveLength(1)

    // Without a covering question, an ownParts session resolves both title and preview from the room
    const ownPartRunning = deriveLegacyAttentionItems({
      botState: makeEmptyBotState({ rooms: botState.rooms }),
      sessions: [
        { sessionId: 'room-own-part-1', backend: 'ds-bot', title: '', running: true, blank: false, updatedAt: 300 },
      ],
      now: 1000,
    })
    expect(ownPartRunning).toMatchObject([{
      id: 'legacy:running:room-own-part-1',
      sessionTitle: 'Primary Room',
      summary: 'Room preview text',
      status: 'running',
    }])
  })

  it('deduplicates DS-Bot work across approvals, questions, work.bots, work.rooms, and sessions in precedence order', () => {
    const botState = makeEmptyBotState({
      bots: [
        {
          id: 'bot-covered',
          sessionId: 'sess-covered',
          name: 'Covered Bot',
          preview: 'Covered preview',
          role: 'Dev',
          instructions: '',
          model: 'ds',
          effort: 'medium',
          main: true,
        },
        {
          id: 'bot-shared',
          sessionId: 'sess-shared',
          name: 'Bot Winner',
          preview: 'Bot wins over room',
          role: 'Dev',
          instructions: '',
          model: 'ds',
          effort: 'medium',
          main: false,
        },
        {
          id: 'bot-idle',
          sessionId: 'sess-idle',
          name: 'Idle Bot',
          role: 'Dev',
          instructions: '',
          model: 'ds',
          effort: 'medium',
          main: false,
        },
      ],
      rooms: [
        {
          id: 'room-shared',
          sessionId: 'sess-shared',
          name: 'Room Loser',
          preview: 'Room should be skipped',
          members: ['bot-shared'],
          notice: '',
          admin: 'bot-shared',
        },
        {
          id: 'room-active',
          sessionId: 'sess-room-active',
          name: 'Active Room',
          preview: 'Room running',
          members: ['bot-shared'],
          notice: '',
          admin: 'bot-shared',
        },
      ],
      approvals: [
        { id: 'apr-cov', botId: 'bot-covered', updatedAt: 600 },
      ],
      work: {
        bots: {
          'bot-covered': { running: true, updatedAt: 700 },
          'bot-shared': { status: 'working', updatedAt: 500 },
          'bot-idle': { status: 'idle', running: false, active: false },
        },
        rooms: {
          'room-shared': { running: true, updatedAt: 800 },
          'room-active': true,
        },
        waiting: {},
        turns: {},
        steered: {},
      },
    })

    const derived = deriveLegacyAttentionItems({
      botState,
      sessions: [
        { sessionId: 'sess-shared', backend: 'ds-bot', title: 'Should be skipped', running: true, blank: false, updatedAt: 900 },
      ],
      now: 1000,
    })

    expect(derived.map(i => ({ id: i.id, status: i.status, title: i.sessionTitle, summary: i.summary }))).toEqual([
      { id: 'legacy:bot:approval:apr-cov', status: 'waiting_approval', title: 'Covered Bot', summary: undefined },
      { id: 'legacy:bot:running:sess-room-active', status: 'running', title: 'Active Room', summary: 'Room running' },
      { id: 'legacy:bot:running:sess-shared', status: 'running', title: 'Bot Winner', summary: 'Bot wins over room' },
    ])
  })

  it('enforces agent status precedence, ackedIds suppression, and completedSessionIds', () => {
    const derived = deriveLegacyAttentionItems({
      sessions: [
        { sessionId: 's-q-over-a', backend: 'codex', title: 'Question Wins', running: true, blank: false, updatedAt: 500 },
        { sessionId: 's-a-over-r', backend: 'codex', title: 'Approval Wins', running: true, blank: false, updatedAt: 400 },
        { sessionId: 's-fail-acked', backend: 'harness', title: 'Acked Fail', running: false, blank: false, updatedAt: 300 },
        { sessionId: 's-done-acked', backend: 'harness', title: 'Acked Done', running: false, blank: false, updatedAt: 250 },
        { sessionId: 's-done-local', backend: 'harness', title: 'Local Done', running: false, blank: false, updatedAt: 200 },
      ],
      sessionLifecycles: {
        's-fail-acked': { seq: 1, running: false, finished: 'failed' },
        's-done-acked': { seq: 2, running: false, finished: 'completed' },
      },
      completedSessionIds: new Set(['s-done-local']),
      ackedIds: [
        'legacy:failed:s-fail-acked',
        'legacy:completed:s-done-acked',
        // Acking an active question/approval ID must NOT suppress urgent items
        'legacy:question:s-q-over-a:q1',
      ],
      messages: {
        's-q-over-a': [
          { id: 'a1', kind: 'approval', sessionId: 's-q-over-a', createdAt: 100, approvalId: 'a1', toolName: 'bash' },
          { id: 'q1', kind: 'question', sessionId: 's-q-over-a', createdAt: 200, questions: [{ id: 'qi-1', question: 'Proceed?' }] },
        ],
        's-a-over-r': [
          { id: 'a2', kind: 'approval', sessionId: 's-a-over-r', createdAt: 150, approvalId: 'a2', toolName: 'shell', reason: 'Run migrations' },
        ],
        's-done-local': [
          { id: 'm1', kind: 'message', role: 'assistant', sessionId: 's-done-local', createdAt: 180, text: 'All checks passed' },
          { id: 'm2', kind: 'message', role: 'assistant', sessionId: 's-done-local', createdAt: 190, text: '```ts\nconst x = 1\n```' },
        ],
      },
      now: 1000,
    })

    expect(derived.map(i => ({ id: i.id, status: i.status, summary: i.summary }))).toEqual([
      { id: 'legacy:question:s-q-over-a:q1', status: 'waiting_question', summary: 'Proceed?' },
      { id: 'legacy:approval:s-a-over-r:a2', status: 'waiting_approval', summary: 'Run migrations' },
      { id: 'legacy:completed:s-done-local', status: 'completed_unread', summary: 'All checks passed' },
    ])
  })

  it('caps derived items at MAX_ATTENTION_ITEMS while preserving priority ordering', () => {
    const total = MAX_ATTENTION_ITEMS + 10
    const sessions = Array.from({ length: total }, (_, index) => ({
      sessionId: `s-${index}`,
      backend: 'harness' as const,
      title: `Session ${index}`,
      running: true,
      blank: false,
      updatedAt: 100 + index,
    }))
    const urgentSessionId = `s-0`
    const derived = deriveLegacyAttentionItems({
      sessions,
      messages: {
        [urgentSessionId]: [
          { id: 'q-urgent', kind: 'question', sessionId: urgentSessionId, createdAt: 100, questions: [{ id: 'qi-urgent', question: 'Urgent?' }] },
        ],
      },
      now: 10_000,
    })

    expect(derived).toHaveLength(MAX_ATTENTION_ITEMS)
    expect(derived[0]).toMatchObject({
      id: `legacy:question:${urgentSessionId}:q-urgent`,
      status: 'waiting_question',
    })
  })

  it('prunes acked legacy finished ids once the session runs again so the next completion surfaces', async () => {
    const resetLegacyStore = () => useAttentionStore.setState({
      items: [],
      digest: null,
      localAckedIds: [],
      supported: false,
      loading: false,
    })
    try {
      resetLegacyStore()
      const session = { sessionId: 's-prune', backend: 'harness' as const, title: 'Prune', running: false, blank: false, updatedAt: 100 }
      const store = () => useAttentionStore.getState()
      store().syncLegacyFallback({
        sessions: [session],
        completedSessionIds: new Set(['s-prune']),
        messages: {},
        now: 1000,
      })
      expect(store().items.map(i => i.id)).toEqual(['legacy:completed:s-prune'])

      await store().ackUnread(['legacy:completed:s-prune'])
      expect(store().items).toEqual([])

      store().syncLegacyFallback({
        sessions: [{ ...session, running: true, updatedAt: 200 }],
        sessionLifecycles: { 's-prune': { running: true } },
        messages: {},
        now: 1001,
      })
      expect(store().localAckedIds).not.toContain('legacy:completed:s-prune')
      expect(store().items.map(i => i.id)).toEqual(['legacy:running:s-prune'])

      store().syncLegacyFallback({
        sessions: [{ ...session, running: false, updatedAt: 300 }],
        sessionLifecycles: { 's-prune': { running: false, finished: 'completed' } },
        completedSessionIds: new Set(['s-prune']),
        messages: {},
        now: 1002,
      })
      expect(store().items.map(i => i.id)).toEqual(['legacy:completed:s-prune'])
    } finally {
      resetLegacyStore()
    }
  })
})

describe('attention-inbox model', () => {
  function makeDevice(overrides: Partial<RemoteDevice> & Pick<RemoteDevice, 'deviceId' | 'name'>): RemoteDevice {
    return {
      platform: 'darwin',
      identityKey: `key-${overrides.deviceId}`,
      membershipId: `mem-${overrides.deviceId}`,
      role: 'host',
      online: true,
      trusted: true,
      ...overrides,
    }
  }

  function makeOverview(overrides: Partial<HostAttentionOverview> = {}): HostAttentionOverview {
    return {
      deviceId: 'host-1',
      isConnectedHost: false,
      pendingApprovals: 0,
      pendingQuestions: 0,
      runningSessions: 0,
      completedUnread: 0,
      failedUnread: 0,
      totalUrgent: 0,
      totalActive: 0,
      hasFailedSignal: false,
      freshness: 'none',
      items: [],
      ...overrides,
    }
  }

  describe('buildSortedHostEntries', () => {
    it('enforces the 5-level host sort order and deduplicates by deviceId', () => {
      const devices: RemoteDevice[] = [
        makeDevice({ deviceId: 'offline-idle', name: 'Alpha Offline', online: false }),
        makeDevice({
          deviceId: 'online-active-low',
          name: 'Beta Online',
          online: true,
          attentionDigest: makeDigest({ runningSessions: 1 }),
        }),
        makeDevice({
          deviceId: 'online-active-high',
          name: 'Gamma Online',
          online: true,
          attentionDigest: makeDigest({ runningSessions: 3 }),
        }),
        makeDevice({
          deviceId: 'online-tie-b',
          name: 'Zeta Tie',
          online: true,
          attentionDigest: makeDigest({ runningSessions: 2 }),
        }),
        makeDevice({
          deviceId: 'online-tie-a',
          name: 'Delta Tie',
          online: true,
          attentionDigest: makeDigest({ runningSessions: 2 }),
        }),
        makeDevice({
          deviceId: 'offline-urgent',
          name: 'Urgent Offline',
          online: false,
        }),
        makeDevice({
          deviceId: 'online-urgent',
          name: 'Urgent Online',
          online: true,
          attentionDigest: makeDigest({ pendingQuestions: 1, urgentKind: 'question_needed', urgency: 'critical' }),
        }),
        makeDevice({ deviceId: 'connected-host', name: 'Zulu Connected', online: true }),
        // Duplicate deviceId with different name must be ignored (first occurrence wins)
        makeDevice({ deviceId: 'connected-host', name: 'Duplicate Connected', online: true }),
      ]

      const entries = buildSortedHostEntries({
        devices,
        connectedHostId: 'connected-host',
        activeItems: [],
        cachedByHost: {
          'offline-urgent': {
            hostId: 'offline-urgent',
            items: [makeItem({ id: 'u1', sessionId: 's-u1', status: 'waiting_approval' })],
            digest: null,
            revision: 1,
            supported: true,
            syncedAt: 1_700_000_000_000,
          },
        },
      })

      expect(entries.map(e => e.device.deviceId)).toEqual([
        'connected-host',
        'online-urgent',
        'offline-urgent',
        'online-active-high',
        'online-tie-a',
        'online-tie-b',
        'online-active-low',
        'offline-idle',
      ])
      expect(entries[0]?.device.name).toBe('Zulu Connected')
    })

    it('falls back to selectedDevice when devices list is empty', () => {
      const selected = makeDevice({ deviceId: 'solo', name: 'Solo Host' })
      const entries = buildSortedHostEntries({
        devices: [],
        selectedDevice: selected,
        connectedHostId: 'solo',
        activeItems: [makeItem({ id: 'i1', sessionId: 's1', status: 'running' })],
        cachedByHost: {},
      })

      expect(entries).toHaveLength(1)
      expect(entries[0]?.device.deviceId).toBe('solo')
      expect(entries[0]?.overview.isConnectedHost).toBe(true)
      expect(entries[0]?.overview.runningSessions).toBe(1)

      expect(buildSortedHostEntries({
        devices: [],
        activeItems: [],
        cachedByHost: {},
      })).toEqual([])
    })
  })

  describe('formatDetachedCountdown', () => {
    it('formats expired, seconds, minutes, exact hours, and hours+minutes boundaries', () => {
      const now = 1_000_000
      expect(formatDetachedCountdown(now - 5_000, now)).toBe('0s')
      expect(formatDetachedCountdown(now, now)).toBe('0s')
      expect(formatDetachedCountdown(now + 1, now)).toBe('1s')
      expect(formatDetachedCountdown(now + 59_000, now)).toBe('59s')
      expect(formatDetachedCountdown(now + 59_001, now)).toBe('1m')
      expect(formatDetachedCountdown(now + 60_000, now)).toBe('1m')
      expect(formatDetachedCountdown(now + 61_000, now)).toBe('2m')
      expect(formatDetachedCountdown(now + 59 * 60_000, now)).toBe('59m')
      expect(formatDetachedCountdown(now + 60 * 60_000, now)).toBe('1h')
      expect(formatDetachedCountdown(now + (2 * 60 + 5) * 60_000, now)).toBe('2h 5m')
    })
  })

  describe('computeNextCountdownDelayMs', () => {
    it('returns undefined when expired and aligns delays at second and minute boundaries', () => {
      const now = 1_000_000
      expect(computeNextCountdownDelayMs(now, now)).toBeUndefined()
      expect(computeNextCountdownDelayMs(now - 100, now)).toBeUndefined()

      // Under or equal to 60s: tick on second boundaries with 250ms minimum floor
      expect(computeNextCountdownDelayMs(now + 100, now)).toBe(250)
      expect(computeNextCountdownDelayMs(now + 450, now)).toBe(450)
      expect(computeNextCountdownDelayMs(now + 1_000, now)).toBe(1_000)
      expect(computeNextCountdownDelayMs(now + 60_000, now)).toBe(1_000)

      // Over 60s: tick on minute boundaries with 1000ms minimum floor
      expect(computeNextCountdownDelayMs(now + 60_200, now)).toBe(1_000)
      expect(computeNextCountdownDelayMs(now + 65_000, now)).toBe(5_000)
      expect(computeNextCountdownDelayMs(now + 120_000, now)).toBe(60_000)
    })
  })

  describe('buildDigestBreakdownDescriptors', () => {
    it('returns empty for connected host or missing overview', () => {
      expect(buildDigestBreakdownDescriptors(undefined, false)).toEqual([])
      expect(buildDigestBreakdownDescriptors(makeOverview({ pendingApprovals: 2 }), true)).toEqual([])
    })

    it('emits non-zero breakdown descriptors in canonical order and distinguishes failed signal', () => {
      expect(buildDigestBreakdownDescriptors(
        makeOverview({
          pendingApprovals: 2,
          pendingQuestions: 1,
          runningSessions: 3,
          completedUnread: 4,
          hasFailedSignal: false,
        }),
        false,
      )).toEqual([
        { key: 'approval', kind: 'approval', count: 2 },
        { key: 'question', kind: 'question', count: 1 },
        { key: 'running', kind: 'running', count: 3 },
        { key: 'completed', kind: 'completed', count: 4 },
      ])

      expect(buildDigestBreakdownDescriptors(
        makeOverview({
          completedUnread: 2,
          hasFailedSignal: true,
        }),
        false,
      )).toEqual([
        { key: 'completed', kind: 'failed', count: 2 },
      ])
    })
  })

  describe('resolveRemoteHintKind', () => {
    const sampleItem = makeItem({ id: 'i1', sessionId: 's1', status: 'running' })

    it('selects the right hint kind based on trust, online status, freshness, and cached items', () => {
      expect(resolveRemoteHintKind(undefined, { trusted: true, online: true }, false)).toBe('none')
      expect(resolveRemoteHintKind(makeOverview(), undefined, false)).toBe('none')
      expect(resolveRemoteHintKind(makeOverview(), { trusted: true, online: true }, true)).toBe('none')

      // Untrusted takes precedence over offline
      expect(resolveRemoteHintKind(makeOverview(), { trusted: false, online: false }, false)).toBe('untrusted')
      expect(resolveRemoteHintKind(makeOverview(), { trusted: true, online: false }, false)).toBe('offline')

      expect(resolveRemoteHintKind(
        makeOverview({ freshness: 'digest-cleared' }),
        { trusted: true, online: true },
        false,
      )).toBe('snapshot-cleared')

      expect(resolveRemoteHintKind(
        makeOverview({ freshness: 'digest-match', items: [sampleItem] }),
        { trusted: true, online: true },
        false,
      )).toBe('snapshot-recent')
      expect(resolveRemoteHintKind(
        makeOverview({ freshness: 'digest-match', items: [] }),
        { trusted: true, online: true },
        false,
      )).toBe('blind')

      expect(resolveRemoteHintKind(
        makeOverview({ freshness: 'digest-stale', items: [sampleItem] }),
        { trusted: true, online: true },
        false,
      )).toBe('snapshot-stale')
      expect(resolveRemoteHintKind(
        makeOverview({ freshness: 'digest-stale', items: [] }),
        { trusted: true, online: true },
        false,
      )).toBe('blind')

      expect(resolveRemoteHintKind(
        makeOverview({ freshness: 'digest-only' }),
        { trusted: true, online: true },
        false,
      )).toBe('blind')
    })
  })

  describe('resolvePillPriority', () => {
    it('resolves severity precedence and displayCount across all states', () => {
      expect(resolvePillPriority({
        pendingApprovals: 0,
        pendingQuestions: 0,
        failedUnread: 0,
        totalUrgent: 0,
        totalActive: 0,
      })).toEqual({ severity: 'idle', displayCount: 0, hasAny: false })

      expect(resolvePillPriority({
        pendingApprovals: 0,
        pendingQuestions: 0,
        failedUnread: 0,
        totalUrgent: 0,
        totalActive: 4,
      })).toEqual({ severity: 'active', displayCount: 4, hasAny: true })

      expect(resolvePillPriority({
        pendingApprovals: 0,
        pendingQuestions: 0,
        failedUnread: 2,
        totalUrgent: 0,
        totalActive: 5,
      })).toEqual({ severity: 'failed', displayCount: 2, hasAny: true })

      expect(resolvePillPriority({
        pendingApprovals: 0,
        pendingQuestions: 3,
        failedUnread: 2,
        totalUrgent: 3,
        totalActive: 7,
      })).toEqual({ severity: 'question', displayCount: 3, hasAny: true })

      expect(resolvePillPriority({
        pendingApprovals: 1,
        pendingQuestions: 3,
        failedUnread: 2,
        totalUrgent: 4,
        totalActive: 8,
      })).toEqual({ severity: 'approval', displayCount: 4, hasAny: true })
    })
  })
})

describe('attention digest count and host cache LRU boundaries', () => {
  it('handles nullish digests and clamps negative counts in totalAttentionDigestCount', () => {
    expect(totalAttentionDigestCount(undefined)).toBe(0)
    expect(totalAttentionDigestCount(null)).toBe(0)
    expect(totalAttentionDigestCount(makeDigest({
      pendingApprovals: 2,
      pendingQuestions: 1,
      runningSessions: 3,
      completedUnread: 4,
    }))).toBe(10)
    expect(totalAttentionDigestCount(makeDigest({
      pendingApprovals: -5,
      pendingQuestions: 2,
      runningSessions: -1,
      completedUnread: 3,
    }))).toBe(5)
  })

  it('evicts the oldest synced hosts once cachedByHost exceeds 16 entries', async () => {
    const store = useAttentionStore.getState()
    for (let i = 1; i <= 18; i += 1) {
      await store.attachConnection({
        hostId: `host-${i}`,
        generation: i,
        advertisedSupported: false,
        probeIfUnadvertised: false,
      })
      store.syncLegacyFallback({
        sessions: [
          {
            sessionId: `sess-${i}`,
            backend: 'harness',
            title: `Session ${i}`,
            running: true,
            blank: false,
            updatedAt: 1_000 + i,
          },
        ],
        now: 10_000 + i,
      })
    }

    const cached = useAttentionStore.getState().cachedByHost
    const cachedIds = Object.keys(cached)
    expect(cachedIds).toHaveLength(16)
    expect(cached['host-1']).toBeUndefined()
    expect(cached['host-2']).toBeUndefined()
    expect(cached['host-3']?.syncedAt).toBe(10_003)
    expect(cached['host-18']?.syncedAt).toBe(10_018)
  })
})
