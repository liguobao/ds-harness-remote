import { describe, expect, it } from 'vitest'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import {
  attentionAlertKey,
  decideTaskNotifications,
  readAttentionSnapshot,
  taskNotificationAckRequired,
  taskNotificationBody,
  type TaskNotificationItem,
  type TaskNotificationSnapshot,
} from '../src/client/task-notifications.js'
import type { RemoteStatus } from '../src/client/types.js'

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
        items: attention.items.map(item => ({ ...item, updatedAt: 1 })),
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
