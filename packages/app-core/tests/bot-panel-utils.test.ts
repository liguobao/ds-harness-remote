import { describe, expect, it } from 'vitest'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import { strings as s } from '../src/locales/i18n'
import type { BotEntry, BotObject, BotRoom } from '../src/services/bot-catalog'
import {
  buildMemoryOwnerPayload,
  buildSchedulePayloads,
  buildUpdatedBrowserGrants,
  computeGrantUntil,
  extractGrantActions,
  filterSchedulesForTarget,
  folderBasename,
  formatCompactTokens,
  formatGrantUntilLabel,
  formatScheduleSummary,
  isScheduleTaskPaused,
  normalizeGrantSite,
  parseFolderBrowseResponse,
  parseKnownFoldersResponse,
  resolveScheduleOwnerName,
} from '../src/screens/bot/panel-utils'

function makeBot(overrides: Partial<BotEntry> = {}): BotEntry {
  return {
    id: 'bot-1',
    sessionId: 'sess-bot-1',
    parts: ['sess-bot-1-part'],
    name: 'Chief',
    role: 'Lead',
    instructions: '',
    model: 'openai/gpt-5',
    effort: '',
    main: true,
    ...overrides,
  }
}

function makeRoom(overrides: Partial<BotRoom> = {}): BotRoom {
  return {
    id: 'room-1',
    sessionId: 'sess-room-1',
    ownParts: ['sess-room-1-part'],
    name: 'Design Room',
    members: ['bot-1'],
    notice: '',
    admin: '',
    ...overrides,
  }
}

describe('bot panel pure helpers', () => {
  it('handles folderBasename and formatCompactTokens across POSIX, Windows, and numeric boundary inputs', async () => {
    await runScenarios([
      {
        name: 'folderBasename handles POSIX, Windows, trailing slashes, and empty inputs',
        run: () => {
          expect(folderBasename('/Users/dev/project/')).toBe('project')
          expect(folderBasename('C:\\Users\\dev\\workspace\\\\')).toBe('workspace')
          expect(folderBasename('single')).toBe('single')
          expect(folderBasename('')).toBe('')
          expect(folderBasename(undefined)).toBe('')
          expect(folderBasename('///')).toBe('')
        },
      },
      {
        name: 'formatCompactTokens handles invalid, sub-thousand, thousand, and million totals',
        run: () => {
          expect(formatCompactTokens(0)).toBe('0')
          expect(formatCompactTokens(-42)).toBe('0')
          expect(formatCompactTokens(Number.NaN)).toBe('0')
          expect(formatCompactTokens(Number.POSITIVE_INFINITY)).toBe('0')
          expect(formatCompactTokens(42.6)).toBe('43')
          expect(formatCompactTokens(1_500)).toBe('1.5K')
          expect(formatCompactTokens(2_450_000)).toBe('2.5M')
        },
      },
    ])
  })

  it('formats schedule summaries across daily, weekly, interval, once, and fallback task shapes', async () => {
    const fixedDate = new Date(2026, 11, 10, 8, 5, 0)
    await runScenarios([
      {
        name: 'daily and weekly schedules strip trailing :00 seconds and support nested schedule objects',
        run: () => {
          expect(formatScheduleSummary({ kind: 'daily', time: '09:30:00' })).toBe(`${s.bots.scheduleDaily} 09:30`)
          expect(formatScheduleSummary({ schedule: { kind: 'daily' } })).toBe(s.bots.scheduleDaily)
          expect(formatScheduleSummary({ schedule: { kind: 'weekly', time: '14:00:00' } })).toBe(
            `${s.bots.scheduleWeekly} 14:00`,
          )
        },
      },
      {
        name: 'every and interval schedules format days, hours, minutes, and sub-minute fallback',
        run: () => {
          expect(formatScheduleSummary({ kind: 'every', everySeconds: 172_800 })).toBe('2d')
          expect(formatScheduleSummary({ kind: 'interval', schedule: { everyMs: 7_200_000 } })).toBe('2h')
          expect(formatScheduleSummary({ kind: 'every', everySeconds: 900 })).toBe('15m')
          expect(formatScheduleSummary({ kind: 'every', everySeconds: 30 })).toBe(s.bots.scheduleInterval)
        },
      },
      {
        name: 'once/at/after schedules format valid timestamps and fall back on missing or invalid dates',
        run: () => {
          expect(formatScheduleSummary({ kind: 'once', scheduledAt: fixedDate.toISOString() })).toBe(
            `${s.bots.scheduleOnce} · 12/10 08:05`,
          )
          expect(formatScheduleSummary({ kind: 'at', scheduledAt: 'not-a-date' })).toBe(s.bots.scheduleOnce)
          expect(formatScheduleSummary({ kind: 'after' })).toBe(s.bots.scheduleOnce)
        },
      },
      {
        name: 'unknown schedule kind falls back to cadence, expression, or default label',
        run: () => {
          expect(formatScheduleSummary({ cadence: 'weekdays' })).toBe('weekdays')
          expect(formatScheduleSummary({ expression: '0 9 * * 1-5' })).toBe('0 9 * * 1-5')
          expect(formatScheduleSummary({})).toBe(s.bots.scheduledTasks)
        },
      },
    ])
  })

  it('builds schedule payloads, filters by target, resolves owners, and detects paused state', async () => {
    const botA = makeBot({ id: 'bot-a', name: 'Alpha', sessionId: 'sess-a', parts: ['sess-a-p1'] })
    const botB = makeBot({ id: 'bot-b', name: 'Beta', sessionId: 'sess-b', parts: [] })
    const roomA = makeRoom({ id: 'room-a', name: 'Core Room', sessionId: 'sess-room-a', ownParts: ['sess-room-a-p1'] })
    const t1: BotObject = { id: 't1', botId: 'bot-a', status: 'active' }
    const t2: BotObject = { id: 't2', sessionId: 'sess-a-p1', status: 'paused' }
    const t3: BotObject = { id: 't3', roomId: 'room-a', state: 'paused' }
    const t4: BotObject = { id: 't4', sessionId: 'sess-room-a-p1', status: 'active' }
    const t5: BotObject = { id: 't5', botId: 'bot-unknown', botName: 'Ghost' }
    const t6: BotObject = { id: 't6', roomId: 'room-unknown' }
    const t7: BotObject = { id: 't7', sessionId: 'sess-b' }
    const t8: BotObject = { id: 't8', sessionId: 'sess-unmatched' }
    const tasks: BotObject[] = [t1, t2, t3, t4, t5, t6, t7, t8]

    await runScenarios([
      {
        name: 'buildSchedulePayloads constructs daily, weekly, clamped every, and once payloads',
        run: () => {
          const daily = buildSchedulePayloads({
            title: '  Standup  ',
            prompt: '  Summarize updates ',
            kind: 'daily',
            timeText: '08:30',
            weekdays: [],
            everyMinutes: '60',
            timeZone: 'UTC',
          })
          expect(daily.whenPayload).toEqual({ kind: 'daily', time: '08:30', timeZone: 'UTC' })
          expect(daily.fallbackReq).toEqual({
            title: 'Standup',
            prompt: 'Summarize updates',
            daily: { time: '08:30:00', time_zone: 'UTC' },
          })

          const weekly = buildSchedulePayloads({
            title: 'Weekly',
            prompt: 'Report',
            kind: 'weekly',
            timeText: 'bad-time',
            weekdays: [],
            everyMinutes: '60',
            timeZone: 'Asia/Shanghai',
          })
          expect(weekly.whenPayload).toEqual({
            kind: 'weekly',
            time: '09:00',
            weekdays: [1],
            timeZone: 'Asia/Shanghai',
          })
          expect(weekly.fallbackReq.weekly).toEqual({
            time: '09:00:00',
            time_zone: 'Asia/Shanghai',
            weekdays: [1],
          })

          const everyClamped = buildSchedulePayloads({
            title: 'Poll',
            prompt: 'Check',
            kind: 'every',
            timeText: '09:00',
            weekdays: [1],
            everyMinutes: '99999',
            timeZone: 'UTC',
          })
          expect(everyClamped.whenPayload).toEqual({ kind: 'every', minutes: 10_080, timeZone: 'UTC' })
          expect(everyClamped.fallbackReq.every_seconds).toBe(10_080 * 60)

          const everyDefault = buildSchedulePayloads({
            title: 'Poll',
            prompt: 'Check',
            kind: 'every',
            timeText: '09:00',
            weekdays: [1],
            everyMinutes: 'abc',
            timeZone: 'UTC',
          })
          expect(everyDefault.whenPayload).toEqual({ kind: 'every', minutes: 60, timeZone: 'UTC' })

          const now = new Date(2026, 11, 10, 7, 0, 0)
          const once = buildSchedulePayloads({
            title: 'Once',
            prompt: 'Ping',
            kind: 'once',
            timeText: '09:15',
            weekdays: [],
            everyMinutes: '60',
            timeZone: 'UTC',
            now,
          })
          expect(once.whenPayload.kind).toBe('at')
          expect(typeof once.whenPayload.at).toBe('string')
          expect(once.fallbackReq.at).toBe(once.whenPayload.at)
        },
      },
      {
        name: 'filterSchedulesForTarget matches direct id, sessionId, and parts/ownParts',
        run: () => {
          expect(filterSchedulesForTarget(tasks, [botA, botB], [roomA], 'bot-a').map(t => t.id)).toEqual(['t1', 't2'])
          expect(filterSchedulesForTarget(tasks, [botA, botB], [roomA], undefined, 'room-a').map(t => t.id)).toEqual([
            't3',
            't4',
          ])
          expect(filterSchedulesForTarget(tasks, [botA, botB], [roomA]).length).toBe(tasks.length)
        },
      },
      {
        name: 'resolveScheduleOwnerName and isScheduleTaskPaused resolve bot, room, fallback, and paused status',
        run: () => {
          expect(resolveScheduleOwnerName(t1, [botA, botB], [roomA])).toBe('Alpha')
          expect(resolveScheduleOwnerName(t2, [botA, botB], [roomA])).toBe('Alpha')
          expect(resolveScheduleOwnerName(t3, [botA, botB], [roomA])).toBe('Core Room')
          expect(resolveScheduleOwnerName(t4, [botA, botB], [roomA])).toBe('Core Room')
          expect(resolveScheduleOwnerName(t5, [botA, botB], [roomA])).toBe('Ghost')
          expect(resolveScheduleOwnerName(t6, [botA, botB], [roomA])).toBe('room-unknown')
          expect(resolveScheduleOwnerName(t7, [botA, botB], [roomA])).toBe('Beta')
          expect(resolveScheduleOwnerName(t8, [botA, botB], [roomA])).toBe('')

          expect(isScheduleTaskPaused(t1)).toBe(false)
          expect(isScheduleTaskPaused(t2)).toBe(true)
          expect(isScheduleTaskPaused(t3)).toBe(true)
        },
      },
    ])
  })

  it('normalizes browser grants, computes expiry labels, builds memory owner payloads, and parses folder responses', async () => {
    const baseMs = new Date(2026, 11, 10, 10, 0, 0).getTime()

    await runScenarios([
      {
        name: 'browser grant site normalization, expiry calculation, and grant list replacement',
        run: () => {
          expect(normalizeGrantSite('  HTTPS://Example.COM/path/to/page?q=1 ')).toBe('example.com')
          expect(normalizeGrantSite('http://sub.site.io/')).toBe('sub.site.io')
          expect(normalizeGrantSite('   ')).toBe('')

          expect(computeGrantUntil('hour', baseMs)).toBe(baseMs + 3_600_000)
          expect(computeGrantUntil('week', baseMs)).toBe(baseMs + 7 * 86_400_000)
          expect(computeGrantUntil('always', baseMs)).toBeNull()
          const todayEnd = computeGrantUntil('today', baseMs)
          expect(todayEnd).not.toBeNull()
          expect(new Date(todayEnd ?? 0).getHours()).toBe(23)
          expect(new Date(todayEnd ?? 0).getMinutes()).toBe(59)

          expect(formatGrantUntilLabel(null, baseMs)).toBe(s.bots.browserDurAlways)
          expect(formatGrantUntilLabel(0, baseMs)).toBe(s.bots.browserDurAlways)
          expect(formatGrantUntilLabel(baseMs - 1, baseMs)).toBe(s.dsBotSettings.grantExpired)
          expect(formatGrantUntilLabel(baseMs + 1_800_000, baseMs)).toBe(s.bots.browserDurHour)
          expect(formatGrantUntilLabel(baseMs + 10_000_000, baseMs)).toBe(s.bots.browserDurToday)
          expect(formatGrantUntilLabel(baseMs + 5 * 86_400_000, baseMs)).toBe(s.bots.browserDurWeek)

          expect(extractGrantActions({ kinds: ['post', 'upload'] })).toEqual(['post', 'upload'])
          expect(extractGrantActions({ actions: ['download'] })).toEqual(['download'])
          expect(extractGrantActions({})).toEqual([])

          const updated = buildUpdatedBrowserGrants(
            [{ site: 'example.com', kinds: ['post'] }, { site: 'other.org', kinds: ['download'] }],
            'example.com',
            ['post', 'delete'],
            baseMs + 3_600_000,
          )
          expect(updated).toEqual([
            { site: 'other.org', kinds: ['download'] },
            { site: 'example.com', kinds: ['post', 'delete'], until: baseMs + 3_600_000 },
          ])

          const alwaysGrant = buildUpdatedBrowserGrants([], 'always.dev', ['post'], null)
          expect(alwaysGrant).toEqual([{ site: 'always.dev', kinds: ['post'] }])
        },
      },
      {
        name: 'memory owner payload builder distinguishes direct bot vs group room',
        run: () => {
          expect(buildMemoryOwnerPayload('bot-1', false)).toEqual({ botId: 'bot-1' })
          expect(buildMemoryOwnerPayload('bot-1')).toEqual({ botId: 'bot-1' })
          expect(buildMemoryOwnerPayload('room-9', true)).toEqual({ roomId: 'room-9' })
        },
      },
      {
        name: 'folder response parsers filter empty/hidden items and resolve parent crumbs',
        run: () => {
          const known = parseKnownFoldersResponse({
            folders: [
              { path: '/work/alpha', title: 'Alpha Repo' },
              { path: '/work/beta/' },
              { path: '' },
              { title: 'Missing Path' },
            ],
          })
          expect(known).toEqual([
            { path: '/work/alpha', title: 'Alpha Repo' },
            { path: '/work/beta/', title: 'beta' },
          ])

          const browse = parseFolderBrowseResponse({
            path: '/work/alpha/src',
            crumbs: [
              { path: '/work' },
              { path: '/work/alpha' },
              { path: '/work/alpha/src' },
            ],
            entries: [
              { name: 'components', path: '/work/alpha/src/components' },
              { path: '/work/alpha/src/utils' },
              { name: '.git', path: '/work/alpha/src/.git', hidden: true },
              { name: 'blank', path: '   ' },
            ],
          })
          expect(browse).toEqual({
            path: '/work/alpha/src',
            parent: '/work/alpha',
            entries: [
              { name: 'components', path: '/work/alpha/src/components' },
              { name: 'utils', path: '/work/alpha/src/utils' },
            ],
          })

          const rootBrowse = parseFolderBrowseResponse({
            path: '/',
            crumbs: [{ path: '/' }],
            entries: [],
          })
          expect(rootBrowse).toEqual({ path: '/', parent: null, entries: [] })
        },
      },
    ])
  })
})
