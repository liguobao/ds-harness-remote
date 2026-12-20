import { describe, expect, it } from 'vitest'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'

import type { BotState } from '../src/services/bot-catalog'
import type { RemoteSession, ScheduleCatalogEntry, WorkspaceView } from '../src/types'
import {
  buildCreateTaskRequest,
  buildEditFormState,
  buildUpdateTaskPayload,
  computePickerAnchor,
  extractExpectedRecord,
  filterAndSortTasks,
  formatNextRun,
  mergeAvailableSessions,
  presetToKind,
  resolveDefaultTargetSessionId,
  sessionLabel,
  toggleWeekdaySelection,
  validateAutomationForm,
} from '../src/screens/automation/model'

function makeTask(overrides: Partial<ScheduleCatalogEntry> = {}): ScheduleCatalogEntry {
  return {
    id: 'task-1',
    sessionId: 'sess-abcdef123456',
    title: 'Morning Report',
    prompt: 'Summarize overnight alerts',
    kind: 'daily',
    status: 'active',
    scheduledAt: '2026-06-01T09:00:00.000Z',
    time: '09:00:00.000',
    timeZone: 'Asia/Shanghai',
    ...overrides,
  }
}

function makeSession(overrides: Partial<RemoteSession> = {}): RemoteSession {
  return {
    sessionId: 'sess-1',
    title: 'Primary Session',
    running: false,
    blank: false,
    updatedAt: 1000,
    ...overrides,
  }
}

function makeWorkspace(overrides: Partial<WorkspaceView> = {}): WorkspaceView {
  return {
    workspaceId: 'ws-1',
    title: 'Main Repo',
    path: '/repo',
    sessionIds: ['sess-1'],
    createdAt: '2026-06-01T00:00:00.000Z',
    updatedAt: '2026-06-01T00:00:00.000Z',
    ...overrides,
  }
}

describe('extractExpectedRecord', () => {
  it('extracts expected records for every schedule kind with sensible defaults', async () => {
    const cases: Array<{ name: string; task: ScheduleCatalogEntry; expected: Record<string, unknown>; exact?: boolean }> = [
      {
        name: 'after with explicit seconds',
        task: makeTask({ kind: 'after', afterSeconds: 120 }),
        expected: { kind: 'after', afterSeconds: 120 },
      },
      {
        name: 'after defaults to 60s when missing',
        task: makeTask({ kind: 'after', afterSeconds: undefined }),
        expected: { kind: 'after', afterSeconds: 60 },
      },
      {
        name: 'at preserves base fields without timing extras',
        task: makeTask({ kind: 'at' }),
        expected: {
          id: 'task-1',
          title: 'Morning Report',
          prompt: 'Summarize overnight alerts',
          scheduledAt: '2026-06-01T09:00:00.000Z',
          kind: 'at',
        },
        exact: true,
      },
      {
        name: 'every preserves everySeconds',
        task: makeTask({ kind: 'every', everySeconds: 300 }),
        expected: { kind: 'every', everySeconds: 300 },
      },
      {
        name: 'daily preserves time and timeZone',
        task: makeTask({ kind: 'daily', time: '08:30:00.000', timeZone: 'UTC' }),
        expected: { kind: 'daily', time: '08:30:00.000', timeZone: 'UTC' },
      },
      {
        name: 'weekly preserves weekdays',
        task: makeTask({ kind: 'weekly', time: '10:00:00.000', timeZone: 'UTC', weekdays: [1, 3, 5] }),
        expected: { kind: 'weekly', time: '10:00:00.000', timeZone: 'UTC', weekdays: [1, 3, 5] },
      },
      {
        name: 'cron preserves expression and timeZone',
        task: makeTask({ kind: 'cron', expression: '0 9 * * 1', timeZone: 'UTC' }),
        expected: { kind: 'cron', expression: '0 9 * * 1', timeZone: 'UTC' },
      },
    ]

    await runScenarios(
      cases.map(({ name, task, expected, exact }) => ({
        name,
        run: () => {
          const actual = extractExpectedRecord(task)
          if (exact) expect(actual).toEqual(expected)
          else expect(actual).toMatchObject(expected)
        },
      })),
    )
  })
})

describe('presetToKind', () => {
  it('maps every UI preset to its concrete schedule timing kind', async () => {
    const matrix = [
      ['daily', 'daily'],
      ['workdays', 'weekly'],
      ['weekly', 'weekly'],
      ['hourly', 'every'],
      ['minutely', 'every'],
      ['monthly', 'cron'],
      ['cron', 'cron'],
      ['once', 'at'],
    ] as const

    await runScenarios(
      matrix.map(([preset, kind]) => ({
        name: `preset ${preset} -> ${kind}`,
        run: () => {
          expect(presetToKind(preset)).toBe(kind)
        },
      })),
    )
  })
})

describe('mergeAvailableSessions & resolveDefaultTargetSessionId', () => {
  it('filters out non-harness backends, prepends unique DS-Bot bots and rooms, and deduplicates sessionIds', () => {
    const sessions: RemoteSession[] = [
      makeSession({ sessionId: 'sess-native', backend: 'harness' }),
      makeSession({ sessionId: 'sess-default' }),
      makeSession({ sessionId: 'sess-external-direct', backend: 'codex' }),
      makeSession({ sessionId: 'sess-external-ws' }),
      makeSession({ sessionId: 'bot-sess-1', title: 'Already Listed Bot' }),
    ]
    const workspaces: WorkspaceView[] = [
      makeWorkspace({ workspaceId: 'ws-native', sessionIds: ['sess-native', 'sess-default'], backend: 'harness' }),
      makeWorkspace({ workspaceId: 'ws-ext', sessionIds: ['sess-external-ws'], backend: 'claude' }),
    ]
    const botTeamState = {
      bots: [
        { id: 'b1', name: 'OpsBot', sessionId: 'bot-sess-1' },
        { id: 'b2', name: 'ReleaseBot', sessionId: 'bot-sess-2' },
      ],
      rooms: [
        { id: 'r1', name: 'Standup', sessionId: 'room-sess-1' },
        { id: 'r2', name: 'Duplicate', sessionId: 'bot-sess-2' },
      ],
    } as unknown as BotState

    const merged = mergeAvailableSessions(sessions, workspaces, botTeamState, 12345)
    expect(merged.map(s => s.sessionId)).toEqual([
      'bot-sess-2',
      'room-sess-1',
      'sess-native',
      'sess-default',
      'bot-sess-1',
    ])
    expect(merged[0]).toMatchObject({ title: 'DS-Bot · ReleaseBot', updatedAt: 12345 })
    expect(merged[1]).toMatchObject({ title: 'DS-Bot · Standup', updatedAt: 12345 })
  })

  it('prefers harness selectedSession and falls back to the first available session', async () => {
    const available = [makeSession({ sessionId: 'fallback-1' })]
    await runScenarios([
      {
        name: 'explicit harness backend selectedSession',
        run: () => expect(resolveDefaultTargetSessionId(makeSession({ sessionId: 'sel-1', backend: 'harness' }), available)).toBe('sel-1'),
      },
      {
        name: 'implicit default backend selectedSession',
        run: () => expect(resolveDefaultTargetSessionId(makeSession({ sessionId: 'sel-2', backend: undefined }), available)).toBe('sel-2'),
      },
      {
        name: 'non-harness selectedSession falls back to first available',
        run: () => expect(resolveDefaultTargetSessionId(makeSession({ sessionId: 'sel-3', backend: 'codex' }), available)).toBe('fallback-1'),
      },
      {
        name: 'empty sessions returns empty string',
        run: () => expect(resolveDefaultTargetSessionId(undefined, [])).toBe(''),
      },
    ])
  })
})

describe('filterAndSortTasks', () => {
  const tasks: ScheduleCatalogEntry[] = [
    makeTask({ id: 'later', title: 'Beta Check', prompt: 'Inspect logs', sessionId: 'sess-222', status: 'active', scheduledAt: '2026-06-02T10:00:00.000Z' }),
    makeTask({ id: 'earlier', title: 'Alpha Sync', prompt: 'Sync metrics', sessionId: 'sess-111', status: 'active', scheduledAt: '2026-06-01T08:00:00.000Z' }),
    makeTask({ id: 'paused', title: 'Nightly Backup', prompt: 'Backup db', sessionId: 'sess-333', status: 'paused', scheduledAt: '2026-06-01T06:00:00.000Z' }),
    makeTask({ id: 'done', title: 'One-off Migration', prompt: 'Migrate rows', sessionId: 'sess-444', status: 'ended', scheduledAt: '2026-06-01T07:00:00.000Z' }),
  ]

  it('sorts ascending by scheduledAt and filters by status and search query', async () => {
    const cases: Array<{ name: string; query: string; filter: 'all' | 'active' | 'inactive'; ids: string[] }> = [
      { name: 'all tasks sorted ascending', query: '', filter: 'all', ids: ['paused', 'done', 'earlier', 'later'] },
      { name: 'active only', query: '', filter: 'active', ids: ['earlier', 'later'] },
      { name: 'inactive (paused + ended)', query: '', filter: 'inactive', ids: ['paused', 'done'] },
      { name: 'case-insensitive trimmed title match', query: '  ALPHA ', filter: 'all', ids: ['earlier'] },
      { name: 'prompt match', query: 'backup db', filter: 'all', ids: ['paused'] },
      { name: 'sessionId match', query: 'SESS-222', filter: 'all', ids: ['later'] },
    ]

    await runScenarios(
      cases.map(({ name, query, filter, ids }) => ({
        name,
        run: () => expect(filterAndSortTasks(tasks, query, filter).map(t => t.id)).toEqual(ids),
      })),
    )
  })
})

describe('sessionLabel', () => {
  const botTeamState = {
    bots: [{ id: 'bot-id', name: 'Helper', sessionId: 'bot-main', parts: ['bot-part-1'] }],
    rooms: [{ id: 'room-id', name: 'WarRoom', sessionId: 'room-main', ownParts: ['room-part-1'] }],
  } as unknown as BotState

  it('resolves DS-Bot bots/rooms by sessionId, part id, or entity id and falls back to short id', async () => {
    const cases: Array<{ name: string; id: string; title: string | null | undefined; state: BotState | undefined; expected: string }> = [
      { name: 'bot sessionId', id: 'bot-main', title: null, state: botTeamState, expected: 'DS-Bot · Helper' },
      { name: 'bot part id', id: 'bot-part-1', title: null, state: botTeamState, expected: 'DS-Bot · Helper' },
      { name: 'bot entity id', id: 'bot-id', title: null, state: botTeamState, expected: 'DS-Bot · Helper' },
      { name: 'room sessionId', id: 'room-main', title: null, state: botTeamState, expected: 'DS-Bot · WarRoom' },
      { name: 'room part id', id: 'room-part-1', title: null, state: botTeamState, expected: 'DS-Bot · WarRoom' },
      { name: 'room entity id', id: 'room-id', title: null, state: botTeamState, expected: 'DS-Bot · WarRoom' },
      { name: 'human title preserved', id: '1234567890abcdef', title: 'Release Chat', state: undefined, expected: 'Release Chat' },
      { name: 'title equal to id falls back to last 8 chars', id: '1234567890abcdef', title: '1234567890abcdef', state: undefined, expected: '90abcdef' },
      { name: 'missing title falls back to last 8 chars', id: '1234567890abcdef', title: undefined, state: undefined, expected: '90abcdef' },
    ]

    await runScenarios(
      cases.map(({ name, id, title, state, expected }) => ({
        name,
        run: () => expect(sessionLabel(id, title, state)).toBe(expected),
      })),
    )
  })
})

describe('buildEditFormState & toggleWeekdaySelection', () => {
  it('hydrates every schedule shape into edit form state', async () => {
    const cases: Array<{ name: string; task: ScheduleCatalogEntry; fallbackTz: string; expected: Record<string, unknown> }> = [
      {
        name: 'daily',
        task: makeTask({ kind: 'daily', time: '07:45:00.000', timeZone: 'UTC' }),
        fallbackTz: 'Asia/Shanghai',
        expected: { kind: 'daily', preset: 'daily', time: '07:45', timeZone: 'UTC', targetMode: 'existing', triggerMode: 'scheduled' },
      },
      {
        name: 'every -> hourly',
        task: makeTask({ kind: 'every', everySeconds: 7200 }),
        fallbackTz: 'UTC',
        expected: { kind: 'every', preset: 'hourly', intervalMinutes: 120 },
      },
      {
        name: 'every -> minutely',
        task: makeTask({ kind: 'every', everySeconds: 900 }),
        fallbackTz: 'UTC',
        expected: { kind: 'every', preset: 'minutely', intervalMinutes: 15 },
      },
      {
        name: 'weekly -> workdays',
        task: makeTask({ kind: 'weekly', weekdays: [1, 2, 3, 4, 5], time: '18:00:00.000' }),
        fallbackTz: 'UTC',
        expected: { kind: 'weekly', preset: 'workdays', time: '18:00', weekdays: [1, 2, 3, 4, 5] },
      },
      {
        name: 'weekly -> custom weekdays',
        task: makeTask({ kind: 'weekly', weekdays: [2, 4, 6], time: '12:30:00.000' }),
        fallbackTz: 'UTC',
        expected: { kind: 'weekly', preset: 'weekly', time: '12:30', weekdays: [2, 4, 6] },
      },
      {
        name: 'cron -> monthly preset',
        task: makeTask({ kind: 'cron', expression: '30 14 1 * *' }),
        fallbackTz: 'UTC',
        expected: { kind: 'cron', preset: 'monthly', time: '14:30', cronExpression: '30 14 1 * *' },
      },
      {
        name: 'cron -> raw expression',
        task: makeTask({ kind: 'cron', expression: '*/15 * * * *' }),
        fallbackTz: 'UTC',
        expected: { kind: 'cron', preset: 'cron', time: '09:00', cronExpression: '*/15 * * * *' },
      },
      {
        name: 'at -> once with fallback timezone',
        task: makeTask({ kind: 'at', timeZone: undefined }),
        fallbackTz: 'America/Los_Angeles',
        expected: { kind: 'at', preset: 'once', delayMinutes: 30, timeZone: 'America/Los_Angeles' },
      },
    ]

    await runScenarios(
      cases.map(({ name, task, fallbackTz, expected }) => ({
        name,
        run: () => expect(buildEditFormState(task, fallbackTz)).toMatchObject(expected),
      })),
    )
  })

  it('toggles weekdays in sorted order and prevents deselecting the last remaining day', () => {
    expect(toggleWeekdaySelection([1, 5], 3)).toEqual([1, 3, 5])
    expect(toggleWeekdaySelection([1, 3, 5], 3)).toEqual([1, 5])
    expect(toggleWeekdaySelection([5], 5)).toEqual([5])
  })
})

describe('validateAutomationForm', () => {
  const validBase: Parameters<typeof validateAutomationForm>[0] = {
    title: 'Daily Standup',
    prompt: 'Post updates',
    triggerMode: 'scheduled',
    preset: 'daily',
    time: '09:00',
    cronExpression: '0 9 * * *',
  }

  it('validates fields in order and skips schedule checks when triggerMode is now', async () => {
    const cases: Array<{ name: string; input: typeof validBase; expected: ReturnType<typeof validateAutomationForm> }> = [
      { name: 'valid scheduled daily', input: validBase, expected: null },
      { name: 'blank title rejected first', input: { ...validBase, title: '   ' }, expected: 'title' },
      { name: 'empty prompt rejected', input: { ...validBase, prompt: '' }, expected: 'prompt' },
      { name: 'invalid hour rejected', input: { ...validBase, time: '25:00' }, expected: 'time_invalid' },
      { name: 'unpadded HH:mm rejected for monthly', input: { ...validBase, preset: 'monthly', time: '9:00' }, expected: 'time_invalid' },
      { name: 'blank cron rejected for cron preset', input: { ...validBase, preset: 'cron', cronExpression: '  ' }, expected: 'cron_required' },
      { name: 'triggerMode now skips time check', input: { ...validBase, triggerMode: 'now', preset: 'daily', time: 'bad' }, expected: null },
      { name: 'triggerMode now skips cron check', input: { ...validBase, triggerMode: 'now', preset: 'cron', cronExpression: '' }, expected: null },
    ]

    await runScenarios(
      cases.map(({ name, input, expected }) => ({
        name,
        run: () => expect(validateAutomationForm(input)).toBe(expected),
      })),
    )
  })
})

describe('buildCreateTaskRequest & buildUpdateTaskPayload', () => {
  const baseInput: Parameters<typeof buildCreateTaskRequest>[0] = {
    title: '  Digest  ',
    prompt: '  Send digest  ',
    triggerMode: 'scheduled',
    preset: 'daily',
    time: '08:15',
    timeZone: 'UTC',
    weekdays: [1, 4],
    intervalMinutes: 120,
    delayMinutes: 45,
    cronExpression: '0 8 * * 1',
  }

  it('builds create payloads for now trigger and every schedule preset', async () => {
    const cases: Array<{ name: string; input: typeof baseInput; expected: Record<string, unknown> }> = [
      {
        name: 'triggerMode=now',
        input: { ...baseInput, triggerMode: 'now' },
        expected: { title: 'Digest', prompt: 'Send digest', after_seconds: 2 },
      },
      {
        name: 'daily',
        input: baseInput,
        expected: { title: 'Digest', prompt: 'Send digest', daily: { time: '08:15:00.000', time_zone: 'UTC' } },
      },
      {
        name: 'workdays',
        input: { ...baseInput, preset: 'workdays' },
        expected: { title: 'Digest', prompt: 'Send digest', weekly: { time: '08:15:00.000', time_zone: 'UTC', weekdays: [1, 2, 3, 4, 5] } },
      },
      {
        name: 'weekly',
        input: { ...baseInput, preset: 'weekly' },
        expected: { title: 'Digest', prompt: 'Send digest', weekly: { time: '08:15:00.000', time_zone: 'UTC', weekdays: [1, 4] } },
      },
      {
        name: 'monthly',
        input: { ...baseInput, preset: 'monthly' },
        expected: { title: 'Digest', prompt: 'Send digest', cron: { expression: '15 8 1 * *', time_zone: 'UTC' } },
      },
      {
        name: 'cron',
        input: { ...baseInput, preset: 'cron' },
        expected: { title: 'Digest', prompt: 'Send digest', cron: { expression: '0 8 * * 1', time_zone: 'UTC' } },
      },
      {
        name: 'hourly',
        input: { ...baseInput, preset: 'hourly' },
        expected: { title: 'Digest', prompt: 'Send digest', every_seconds: 7200 },
      },
      {
        name: 'minutely',
        input: { ...baseInput, preset: 'minutely' },
        expected: { title: 'Digest', prompt: 'Send digest', every_seconds: 60 },
      },
      {
        name: 'once clamps delayMinutes>=1',
        input: { ...baseInput, preset: 'once', delayMinutes: 0 },
        expected: { title: 'Digest', prompt: 'Send digest', after_seconds: 60 },
      },
    ]

    await runScenarios(
      cases.map(({ name, input, expected }) => ({
        name,
        run: () => expect(buildCreateTaskRequest(input)).toEqual(expected),
      })),
    )
  })

  it('omits timing change when timingDirty is false and includes it when true', async () => {
    const fixedNow = Date.parse('2026-06-01T10:00:00.000Z')
    await runScenarios([
      {
        name: 'timingDirty=false omits change',
        run: () => expect(buildUpdateTaskPayload(baseInput, false)).toEqual({
          title: 'Digest',
          prompt: 'Send digest',
        }),
      },
      {
        name: 'timingDirty=true computes once at timestamp from now',
        run: () => expect(buildUpdateTaskPayload({ ...baseInput, preset: 'once', delayMinutes: 30 }, true, { now: fixedNow })).toEqual({
          title: 'Digest',
          prompt: 'Send digest',
          change: { kind: 'at', at: '2026-06-01T10:30:00.000Z' },
        }),
      },
      {
        name: 'timingDirty=true computes monthly cron change',
        run: () => expect(buildUpdateTaskPayload({ ...baseInput, preset: 'monthly' }, true)).toEqual({
          title: 'Digest',
          prompt: 'Send digest',
          change: { kind: 'cron', cron: { expression: '15 8 1 * *', time_zone: 'UTC' } },
        }),
      },
    ])
  })
})

describe('formatNextRun & computePickerAnchor', () => {
  it('handles missing/invalid timestamps and relative offset math', async () => {
    const now = Date.parse('2026-06-01T10:00:00.000Z')
    await runScenarios([
      {
        name: 'undefined timestamp',
        run: () => expect(formatNextRun(undefined, 'en-US', now, 'now')).toEqual({ absolute: '', relative: '' }),
      },
      {
        name: 'invalid timestamp preserved as absolute',
        run: () => expect(formatNextRun('not-a-date', 'en-US', now, 'now')).toEqual({ absolute: 'not-a-date', relative: '' }),
      },
      {
        name: 'within 1 minute rounds to now',
        run: () => expect(formatNextRun('2026-06-01T10:00:20.000Z', 'en-US', now, 'now').relative).toBe('(now)'),
      },
      {
        name: 'minutes offset',
        run: () => expect(formatNextRun('2026-06-01T10:25:00.000Z', 'en-US', now, 'now').relative).toBe('(+25m)'),
      },
      {
        name: 'hours offset',
        run: () => expect(formatNextRun('2026-06-01T13:00:00.000Z', 'en-US', now, 'now').relative).toBe('(+3h)'),
      },
      {
        name: 'negative days offset',
        run: () => expect(formatNextRun('2026-05-30T10:00:00.000Z', 'en-US', now, 'now').relative).toBe('(-2d)'),
      },
    ])
  })

  it('computes golden-ratio right-aligned picker anchor geometry with clamping and minimum width', () => {
    expect(computePickerAnchor({ x: 20, y: 100, width: 300, height: 48 }, 800, 16)).toEqual({
      top: 152,
      left: 135,
      width: 185,
    })
    // Clamps top to windowHeight - 320 and enforces minimum panel width of 168.
    expect(computePickerAnchor({ x: 10, y: 700, width: 200, height: 48 }, 800, 16)).toEqual({
      top: 480,
      left: 42,
      width: 168,
    })
  })
})
