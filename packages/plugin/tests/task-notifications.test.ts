import { afterEach, describe, expect, it, vi } from 'vitest'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import {
  attentionAlertKey,
  decideTaskNotifications,
  installTaskNotifications,
  readAttentionSnapshot,
  taskNotificationAckRequired,
  taskNotificationBody,
  type TaskNotificationItem,
  type TaskNotificationSnapshot,
  type TaskNotificationsPreference,
} from '../src/client/task-notifications.js'
import type { RemoteStatus } from '../src/client/types.js'
import type { StatusFeed } from '../src/status-stream.js'

const completed: TaskNotificationItem = {
  id: 'item-1',
  backend: 'harness',
  mode: 'agent',
  workspaceId: 'ws-1',
  sessionId: 'sess-1',
  sessionTitle: 'Fix login',
  status: 'completed_unread',
  summary: 'tests passed',
}

function snapshot(items: TaskNotificationItem[], hostId = 'host-a', revision = 1): TaskNotificationSnapshot {
  return { hostId, revision, items }
}

function status(attention: TaskNotificationSnapshot | undefined, extras: Partial<RemoteStatus> = {}): RemoteStatus {
  return {
    mode: 'remote',
    available: true,
    connected: true,
    hostAuthorizationAvailable: true,
    ...(attention === undefined ? {} : {
      attention: {
        hostId: attention.hostId,
        revision: attention.revision,
        items: attention.items.map(item => ({ ...item, updatedAt: item.updatedAt ?? 1 })),
      },
    }),
    ...extras,
  }
}

describe('desktop task notification decisions', () => {
  it('baselines the first snapshot and alerts only later unseen pending, completion, or failure rows', async () => {
    await runScenarios([
      {
        name: 'first snapshot does not replay historical unread rows',
        run: () => {
          const first = decideTaskNotifications({
            previousHostId: undefined,
            baselined: false,
            seen: new Set(),
            snapshot: snapshot([completed]),
            enabled: true,
            focused: false,
            currentSessionId: undefined,
          })
          expect(first).toMatchObject({ baselined: true, hostId: 'host-a', alerts: [], clear: false })
          expect([...first.seen]).toEqual([attentionAlertKey('host-a', completed)])
        },
      },
      {
        name: 'a later unseen completed row alerts when the window is in the background',
        run: () => {
          const first = decideTaskNotifications({
            previousHostId: undefined,
            baselined: false,
            seen: new Set(),
            snapshot: snapshot([]),
            enabled: true,
            focused: false,
            currentSessionId: undefined,
          })
          const next = decideTaskNotifications({
            previousHostId: first.hostId,
            baselined: first.baselined,
            seen: first.seen,
            snapshot: snapshot([completed], 'host-a', 2),
            enabled: true,
            focused: false,
            currentSessionId: 'sess-1',
          })
          expect(next.alerts).toEqual([completed])
        },
      },
      {
        name: 'focused current session suppresses the alert and marks it seen',
        run: () => {
          const first = decideTaskNotifications({
            previousHostId: undefined,
            baselined: false,
            seen: new Set(),
            snapshot: snapshot([]),
            enabled: true,
            focused: true,
            currentSessionId: 'sess-1',
          })
          const next = decideTaskNotifications({
            previousHostId: first.hostId,
            baselined: first.baselined,
            seen: first.seen,
            snapshot: snapshot([completed], 'host-a', 2),
            enabled: true,
            focused: true,
            currentSessionId: 'sess-1',
          })
          expect(next.alerts).toEqual([])
          expect(next.banner).toEqual(completed)
          const again = decideTaskNotifications({
            previousHostId: next.hostId,
            baselined: next.baselined,
            seen: next.seen,
            snapshot: snapshot([completed], 'host-a', 3),
            enabled: true,
            focused: false,
            currentSessionId: undefined,
          })
          expect(again.alerts).toEqual([])
        },
      },
      {
        name: 'disabled alerts still consume unseen rows',
        run: () => {
          const first = decideTaskNotifications({
            previousHostId: undefined,
            baselined: false,
            seen: new Set(),
            snapshot: snapshot([]),
            enabled: false,
            focused: false,
            currentSessionId: undefined,
          })
          const next = decideTaskNotifications({
            previousHostId: first.hostId,
            baselined: first.baselined,
            seen: first.seen,
            snapshot: snapshot([{ ...completed, status: 'failed_unread' }], 'host-a', 2),
            enabled: false,
            focused: false,
            currentSessionId: undefined,
          })
          expect(next.alerts).toEqual([])
        },
      },
      {
        name: 'host switch rebaselines and requests notice cleanup',
        run: () => {
          const first = decideTaskNotifications({
            previousHostId: undefined,
            baselined: false,
            seen: new Set(),
            snapshot: snapshot([completed]),
            enabled: true,
            focused: false,
            currentSessionId: undefined,
          })
          const switched = decideTaskNotifications({
            previousHostId: first.hostId,
            baselined: first.baselined,
            seen: first.seen,
            snapshot: snapshot([{ ...completed, id: 'item-2', sessionId: 'sess-2' }], 'host-b', 1),
            enabled: true,
            focused: false,
            currentSessionId: undefined,
          })
          expect(switched).toMatchObject({ hostId: 'host-b', alerts: [], clear: true, baselined: true })
        },
      },
      {
        name: 'disconnect clears notices and drops the baseline',
        run: () => {
          const cleared = decideTaskNotifications({
            previousHostId: 'host-a',
            baselined: true,
            seen: new Set([attentionAlertKey('host-a', completed)]),
            snapshot: undefined,
            enabled: true,
            focused: false,
            currentSessionId: undefined,
          })
          expect(cleared).toMatchObject({ hostId: undefined, baselined: false, alerts: [], clear: true })
          expect(cleared.seen.size).toBe(0)
        },
      },
      {
        name: 'running rows never alert, while a later approval or question does',
        run: () => {
          const first = decideTaskNotifications({
            previousHostId: undefined,
            baselined: false,
            seen: new Set(),
            snapshot: snapshot([]),
            enabled: true,
            focused: false,
            currentSessionId: undefined,
          })
          const running = decideTaskNotifications({
            previousHostId: first.hostId,
            baselined: first.baselined,
            seen: first.seen,
            snapshot: snapshot([{ ...completed, status: 'running' }], 'host-a', 2),
            enabled: true,
            focused: false,
            currentSessionId: undefined,
          })
          expect(running.alerts).toEqual([])
          const pending = decideTaskNotifications({
            previousHostId: running.hostId,
            baselined: running.baselined,
            seen: running.seen,
            snapshot: snapshot([
              { ...completed, status: 'waiting_approval' },
              { ...completed, id: 'item-2', sessionId: 'sess-2', status: 'waiting_question' },
            ], 'host-a', 3),
            enabled: true,
            focused: false,
            currentSessionId: undefined,
          })
          expect(pending.alerts.map(item => item.status)).toEqual(['waiting_approval', 'waiting_question'])
        },
      },
    ])
  })

  it('reads a local or connected remote attention snapshot and fail-closes invalid rows', async () => {
    await runScenarios([
      {
        name: 'connected remote snapshot is accepted',
        run: () => {
          expect(readAttentionSnapshot(status(snapshot([completed])))).toEqual({
            hostId: 'host-a',
            revision: 1,
            items: [{ ...completed, updatedAt: 1 }],
          })
        },
      },
      {
        name: 'local mode accepts the Host inbox, while a remote disconnect omits it',
        run: () => {
          expect(readAttentionSnapshot(status(snapshot([completed]), { mode: 'local', connected: false }))).toEqual({
            hostId: 'host-a',
            revision: 1,
            items: [{ ...completed, updatedAt: 1 }],
          })
          expect(readAttentionSnapshot(status(snapshot([completed]), { connected: false }))).toBeUndefined()
        },
      },
      {
        name: 'invalid item fields fail closed',
        run: () => {
          expect(readAttentionSnapshot(status({
            hostId: 'host-a',
            revision: 1,
            items: [{ ...completed, sessionTitle: 'x'.repeat(161) }],
          }))).toBeUndefined()
        },
      },
    ])
  })

  it('acks only completed or failed rows and names the pending or outcome state', () => {
    const t = (key: string) => key === 'taskNotifyFailed' ? 'Task failed'
      : key === 'taskNotifyApproval' ? 'Waiting for your approval'
      : key === 'taskNotifyQuestion' ? 'Waiting for your answer'
      : 'Task completed'
    expect(taskNotificationAckRequired(completed)).toBe(true)
    expect(taskNotificationAckRequired({ status: 'waiting_approval' })).toBe(false)
    expect(taskNotificationAckRequired({ status: 'waiting_question' })).toBe(false)
    expect(taskNotificationBody(completed, t as never)).toBe('harness · Task completed · tests passed')
    expect(taskNotificationBody({
      ...completed,
      backend: 'acp',
      acpAdapter: 'cursor',
      status: 'failed_unread',
      summary: undefined,
    }, t as never)).toBe('cursor · Task failed')
    expect(taskNotificationBody({ ...completed, status: 'waiting_approval', summary: undefined }, t as never))
      .toBe('harness · Waiting for your approval')
    expect(taskNotificationBody({ ...completed, status: 'waiting_question' }, t as never))
      .toBe('harness · Waiting for your answer · tests passed')
  })
})

describe('installTaskNotifications', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('keeps an in-app fallback and alerts for another short turn between status samples', async () => {
    await runScenarios((['local', 'remote'] as const).map(mode => ({ name: mode, run: () => {
      const scene = createNoticeScene({ permission: 'granted' })
      const stop = installTaskNotifications(scene.options)
      const emit = (updatedAt: number, sessionTitle = completed.sessionTitle) => {
        scene.emit(status(snapshot([{ ...completed, updatedAt, sessionTitle }], 'host-a', updatedAt),
          { mode, connected: mode === 'remote' }))
      }
      try {
        emit(1)
        emit(2, 'Renamed')
        expect(scene.notices).toHaveLength(0)
        emit(4, 'Renamed')
        emit(4, 'Renamed')
        expect(scene.notices).toHaveLength(1)
        expect(scene.banners()).toHaveLength(1)
        emit(6, 'Renamed')
        expect(scene.notices).toHaveLength(2)
        expect(scene.notices[0]?.close).toHaveBeenCalledOnce()
        scene.emit(status(snapshot([]), { mode }))
        expect(scene.banners()).toHaveLength(0)
        expect(scene.notices[1]?.close).toHaveBeenCalledOnce()
      } finally { stop() }
    } })))
  })

  it('previews delivery without opening or acknowledging a session and discards a stale permission result', async () => {
    const scene = createNoticeScene({ permission: 'default' })
    const stop = installTaskNotifications(scene.options)
    scene.emit(status(snapshot([])))
    scene.options.preference.preview!()
    expect(scene.banners()).toHaveLength(1)
    expect(scene.permissionRequested).toBe(true)
    scene.emit(status(undefined, { connected: false }))
    scene.resolvePermission('granted')
    await vi.waitFor(() => expect(scene.banners()).toHaveLength(0))
    stop()
    expect(scene.options.preference.preview).toBeUndefined()
    expect(scene.notices).toHaveLength(0)
    expect(scene.control).not.toHaveBeenCalled()
  })

  it('does not mount a banner after dispose while notification permission is still pending', async () => {
    const scene = createNoticeScene({ permission: 'default' })
    const stop = installTaskNotifications(scene.options)
    scene.emit(status(snapshot([])))
    scene.emit(status(snapshot([completed]), { connected: true }))
    await Promise.resolve()
    expect(scene.permissionRequested).toBe(true)

    stop()
    scene.resolvePermission('denied')
    await Promise.resolve()
    expect(scene.banners()).toEqual([])
  })

  it('acknowledges unread rows before a cross-workspace reload', async () => {
    const scene = createNoticeScene({ permission: 'denied' })
    let releaseAck: (() => void) | undefined
    scene.control.mockImplementation(async (endpoint: string, _payload?: unknown) => {
      if (endpoint === 'attention.ackUnread') {
        await new Promise<void>(resolve => { releaseAck = resolve })
        return { ok: true }
      }
      if (endpoint === 'workspaces.list') return [{ workspaceId: 'ws-1', path: '/repo' }]
      if (endpoint === 'workspace.open') return {}
      throw new Error(endpoint)
    })
    const stop = installTaskNotifications(scene.options)
    scene.emit(status(snapshot([]), { target: { deviceId: 'host-a', name: 'Host A' } }))
    scene.emit(status(snapshot([completed]), { target: { deviceId: 'host-a', name: 'Host A' } }))
    const banner = scene.banners()[0]
    expect(banner).toBeDefined()
    const open = findButton(banner, 'taskNotifyOpen')
    expect(open).toBeDefined()
    open!.click()
    await vi.waitFor(() => { expect(releaseAck).toEqual(expect.any(Function)) })
    expect(scene.reload).not.toHaveBeenCalled()
    const endpoints = (): string[] => scene.control.mock.calls.map(call => String(call[0]))
    expect(endpoints()).toEqual(['attention.ackUnread'])

    releaseAck!()
    await vi.waitFor(() => { expect(scene.reload).toHaveBeenCalledTimes(1) })
    expect(endpoints()).toEqual([
      'attention.ackUnread',
      'workspaces.list',
      'workspace.open',
    ])
    stop()
  })
})

function findButton(node: unknown, label: string): { click: () => void } | undefined {
  if (node === null || typeof node !== 'object') return undefined
  const element = node as { textContent?: string; children?: unknown[]; click?: () => void }
  if (element.textContent === label && typeof element.click === 'function') return element as { click: () => void }
  for (const child of element.children ?? []) {
    const found = findButton(child, label)
    if (found !== undefined) return found
  }
  return undefined
}

function createNoticeScene(options: { permission: NotificationPermission }) {
  const banners: Array<{ className: string; open: { click: () => void }; remove: () => void }> = []
  const make = (tag: string) => {
    const listeners = new Map<string, Array<() => void>>()
    const node = {
      tag,
      className: '',
      textContent: '',
      children: [] as unknown[],
      setAttribute() {},
      append(...nodes: unknown[]) { node.children.push(...nodes) },
      addEventListener(type: string, listener: () => void) {
        const list = listeners.get(type) ?? []
        list.push(listener)
        listeners.set(type, list)
      },
      click() {
        for (const listener of listeners.get('click') ?? []) listener()
      },
      remove() {
        const index = banners.indexOf(node as never)
        if (index >= 0) banners.splice(index, 1)
      },
    }
    return node
  }
  let resolvePermission: ((value: NotificationPermission) => void) | undefined
  let permissionRequested = false
  const notices: FakeNotification[] = []
  class FakeNotification {
    static permission = options.permission
    static requestPermission() {
      permissionRequested = true
      return new Promise<NotificationPermission>(resolve => { resolvePermission = resolve })
    }
    constructor() { notices.push(this) }
    close = vi.fn()
    onclick: (() => void) | null = null
  }
  const reload = vi.fn()
  const control = vi.fn(async (_endpoint: string, _payload?: unknown) => ({}))
  const preference: TaskNotificationsPreference = {
    read: () => true,
    subscribe: () => () => undefined,
    publish: () => undefined,
  }
  let current: RemoteStatus | undefined
  const listeners = new Set<(status: RemoteStatus) => void>()
  const statusFeed: StatusFeed<RemoteStatus> = {
    getSnapshot: () => current,
    subscribe: listener => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    close: () => { listeners.clear() },
  }
  vi.stubGlobal('document', {
    visibilityState: 'hidden',
    hasFocus: () => false,
    body: {
      append(node: { className: string }) {
        if (node.className === 'dshRemoteTaskNotice') banners.push(node as never)
      },
    },
    createElement: (tag: string) => make(tag),
  })
  vi.stubGlobal('window', {
    Notification: FakeNotification,
    focus: () => undefined,
    location: { reload },
    localStorage: { getItem: () => null },
    sessionStorage: { setItem: () => undefined },
  })
  return {
    notices,
    control,
    reload,
    get permissionRequested() { return permissionRequested },
    banners: () => banners,
    resolvePermission(value: NotificationPermission) { resolvePermission?.(value) },
    emit(next: RemoteStatus) {
      current = next
      for (const listener of [...listeners]) listener(next)
    },
    options: {
      statusFeed,
      control: control as never,
      sessions: { list: { getSnapshot: () => ({ ids: [], phase: 'ready' }), subscribe: () => () => undefined } },
      workspaces: {
        list: { getSnapshot: () => ({ items: [], baselinesReady: true }), subscribe: () => () => undefined },
        connectWorkspace: async () => 'sess-default',
      },
      preference,
      t: ((key: string) => key) as never,
    },
  }
}
