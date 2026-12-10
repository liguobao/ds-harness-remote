import { describe, expect, it } from 'vitest'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import type { BotEntry, BotObject, BotRoom } from '../src/services/bot-catalog'
import {
  buildUsageDetailRows,
  buildUsageSummary,
  filterBotSchedules,
  groupBotModels,
  isNonEmptyObject,
  parseUsageRows,
  resolveBotModelPresentation,
} from '../src/screens/bot/profile-data'

function makeBot(overrides: Partial<BotEntry> = {}): BotEntry {
  return {
    id: 'bot-1',
    sessionId: 'sess-main',
    parts: ['sess-part-1', 'sess-part-2'],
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
    sessionId: 'room-sess-main',
    ownParts: ['room-part-1'],
    name: 'Design Room',
    members: ['bot-1'],
    notice: '',
    admin: '',
    ...overrides,
  }
}

describe('bot profile data helpers', () => {
  it('parses official 9-column and legacy usageData.rows tuples and applies owner matching and runStats precedence', async () => {
    const officialUsage: BotObject = {
      owners: [
        { id: 'bot-1', name: 'Chief' },
        { id: 'bot-2', name: 'Scout' },
      ],
      models: [
        { name: 'GPT-5', model: 'gpt-5' },
        { model: 'claude-sonnet' },
      ],
      rows: [
        // [date, ownerIdx, modelIdx, cost, input, cacheRead, cacheWrite, output, calls]
        ['2026-12-01', 0, 0, 0.12, 1000, 3000, 500, 500, 12],
        ['2026-12-02', 0, 1, 0.08, 200, 800, 0, 100, 3],
        ['2026-12-02', 1, 0, 0.5, 9000, 1000, 0, 2000, 50],
      ],
    }

    const legacyUsage: BotObject = {
      rows: [
        // [owner, date, calls, input, output, cacheRead]
        ['Chief', '2026-12-01', 7, 400, 100, 600],
        ['bot-1', '2026-12-02', 2, 100, 50, 100],
        ['OtherBot', '2026-12-02', 99, 50000, 10000, 0],
      ],
    }

    await runScenarios([
      {
        name: 'official 9-column rows filter by owner id/name for summary and detail rows',
        run: () => {
          const summary = buildUsageSummary(null, officialUsage, { id: 'bot-1', name: 'Chief' })
          expect(summary).toEqual({
            input: 1200,
            cacheRead: 3800,
            cacheWrite: 500,
            output: 600,
            promptInput: 5500,
            total: 6100,
            cacheHitPercent: 69,
          })

          const details = buildUsageDetailRows(officialUsage, { id: 'bot-1', name: 'Chief' }, 'Fallback')
          expect(details).toEqual([
            {
              primaryTitle: 'GPT-5',
              secondaryTitle: '2026-12-01',
              calls: 12,
              inputTokens: 4500,
              outputTokens: 500,
            },
            {
              primaryTitle: 'claude-sonnet',
              secondaryTitle: '2026-12-02',
              calls: 3,
              inputTokens: 1000,
              outputTokens: 100,
            },
          ])
        },
      },
      {
        name: 'official 9-column rows match by ownerName when target id differs, and include all when target id is empty',
        run: () => {
          const byName = buildUsageSummary(null, officialUsage, { id: 'unknown-id', name: 'Scout' })
          expect(byName.total).toBe(12000)

          const allOwners = buildUsageSummary(null, officialUsage, {})
          expect(allOwners.total).toBe(18100)
          expect(buildUsageDetailRows(officialUsage, {}, 'Fallback')).toHaveLength(3)
        },
      },
      {
        name: 'legacy rows match by ownerName or targetId in summary and preserve all rows in detail breakdown',
        run: () => {
          const summary = buildUsageSummary(null, legacyUsage, { id: 'bot-1', name: 'Chief' })
          expect(summary).toEqual({
            input: 500,
            cacheRead: 700,
            cacheWrite: 0,
            output: 150,
            promptInput: 1200,
            total: 1350,
            cacheHitPercent: 58,
          })

          const details = buildUsageDetailRows(legacyUsage, { id: 'bot-1', name: 'Chief' }, 'Fallback')
          expect(details).toHaveLength(3)
          expect(details[0]).toEqual({
            primaryTitle: 'Chief',
            secondaryTitle: '2026-12-01',
            calls: 7,
            inputTokens: 400,
            outputTokens: 100,
          })
        },
      },
      {
        name: 'runStats.tokenUsage takes precedence over usageData.rows when non-zero, and falls back when zero',
        run: () => {
          const fromRunStats = buildUsageSummary(
            {
              tokenUsage: {
                uncachedInputTokens: 250,
                cachedInputTokens: 750,
                cacheWriteTokens: 0,
                outputTokens: 200,
              },
            },
            officialUsage,
            { id: 'bot-1', name: 'Chief' },
          )
          expect(fromRunStats).toEqual({
            input: 250,
            cacheRead: 750,
            cacheWrite: 0,
            output: 200,
            promptInput: 1000,
            total: 1200,
            cacheHitPercent: 75,
          })

          const zeroRunStats = buildUsageSummary(
            { tokenUsage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 } },
            officialUsage,
            { id: 'bot-1', name: 'Chief' },
          )
          expect(zeroRunStats.total).toBe(6100)
        },
      },
      {
        name: 'malformed rows, non-array entries, negative/NaN numbers, and out-of-bounds indices are handled safely',
        run: () => {
          const malformed: BotObject = {
            owners: [{ id: 'bot-1', name: 'Chief' }],
            models: [],
            rows: [
              null,
              'not-an-array',
              { bad: true },
              [],
              // Official tuple with out-of-bounds model index and bad numeric cells
              ['2026-12-03', 0, 99, 0, -50, 'NaN', undefined, null, 'bad'],
              // Official tuple with out-of-bounds owner index
              ['2026-12-04', 42, 0, 0, 100, 0, 0, 20, 1],
              // Legacy tuple with NaN and negative numbers
              ['', '2026-12-05', 'x', -10, Number.NaN, 'oops'],
            ],
          }

          const parsed = parseUsageRows(malformed, 'Untitled')
          expect(parsed).toHaveLength(4)
          expect(parsed[0]).toMatchObject({
            isOfficial: false,
            primaryTitle: 'Untitled',
            calls: 0,
            input: 0,
            output: 0,
          })
          expect(parsed[1]).toMatchObject({
            isOfficial: true,
            ownerId: 'bot-1',
            primaryTitle: 'Chief',
            secondaryTitle: '2026-12-03',
            calls: 0,
            input: 0,
            cacheRead: 0,
            cacheWrite: 0,
            output: 0,
            detailInputTokens: 0,
          })
          expect(parsed[2]).toMatchObject({
            isOfficial: true,
            ownerId: '',
            primaryTitle: '2026-12-04',
            calls: 1,
            input: 100,
            output: 20,
          })
          expect(parsed[3]).toMatchObject({
            isOfficial: false,
            primaryTitle: 'Untitled',
            secondaryTitle: '2026-12-05',
            calls: 0,
            input: 0,
            output: 0,
          })

          const summary = buildUsageSummary(null, malformed, { id: 'bot-1', name: 'Chief' })
          expect(summary.total).toBe(0)
          expect(summary.cacheHitPercent).toBe(0)
          expect(parseUsageRows(null)).toEqual([])
        },
      },
    ])
  })

  it('groups models, resolves model availability, filters schedules, and checks non-empty objects', async () => {
    await runScenarios([
      {
        name: 'groupBotModels groups by provider, providerName, ref prefix, or default in insertion order',
        run: () => {
          const grouped = groupBotModels([
            { ref: 'openai/gpt-5', provider: 'openai', providerName: 'OpenAI', name: 'GPT-5' },
            { ref: 'openai/gpt-4.1', provider: 'openai', providerName: 'OpenAI', name: 'GPT-4.1' },
            { ref: 'anthropic/claude', name: 'Claude' },
            { ref: '', providerName: 'CustomProvider', name: 'Custom' },
            { ref: '', name: 'Bare' },
          ])
          expect(grouped.map(g => ({ provider: g.provider, label: g.label, count: g.items.length }))).toEqual([
            { provider: 'openai', label: 'OpenAI', count: 2 },
            { provider: 'anthropic', label: 'anthropic', count: 1 },
            { provider: 'CustomProvider', label: 'CustomProvider', count: 1 },
            { provider: 'default', label: 'default', count: 1 },
          ])
        },
      },
      {
        name: 'filterBotSchedules matches botId/sessionId/parts for bots and roomId/sessionId/ownParts for rooms',
        run: () => {
          const bot = makeBot()
          const room = makeRoom()
          const tasks: BotObject[] = [
            { id: 't1', botId: 'bot-1' },
            { id: 't2', sessionId: 'sess-main' },
            { id: 't3', sessionId: 'sess-part-2' },
            { id: 't4', botId: 'bot-other', sessionId: 'sess-other' },
            { id: 't5', roomId: 'room-1' },
            { id: 't6', sessionId: 'room-sess-main' },
            { id: 't7', sessionId: 'room-part-1' },
          ]

          expect(filterBotSchedules(null, bot, undefined)).toEqual([])
          expect(filterBotSchedules(tasks, undefined, undefined)).toEqual([])
          expect(filterBotSchedules(tasks, bot, undefined).map(t => t.id)).toEqual(['t1', 't2', 't3'])
          expect(filterBotSchedules(tasks, undefined, room).map(t => t.id)).toEqual(['t5', 't6', 't7'])
        },
      },
      {
        name: 'resolveBotModelPresentation handles available, needsKey unavailable, empty catalog, and default model fallback',
        run: () => {
          const models: BotObject[] = [
            { ref: 'openai/gpt-5', name: 'GPT-5', providerName: 'OpenAI' },
            { ref: 'magpie/duty', label: 'Duty', provider: 'magpie', needsKey: true },
          ]

          expect(
            resolveBotModelPresentation(makeBot({ model: 'openai/gpt-5' }), { models }, 'Default'),
          ).toEqual({
            activeModelRef: 'openai/gpt-5',
            available: true,
            title: 'GPT-5',
            provider: 'OpenAI',
          })

          expect(
            resolveBotModelPresentation(makeBot({ model: 'magpie/duty' }), { models }, 'Default'),
          ).toEqual({
            activeModelRef: 'magpie/duty',
            available: false,
            title: 'Duty',
            provider: 'magpie',
          })

          expect(
            resolveBotModelPresentation(
              makeBot({ model: '', appliedModel: 'custom/alpha' }),
              { models: [] },
              'Default',
            ),
          ).toEqual({
            activeModelRef: 'custom/alpha',
            available: true,
            title: 'custom/alpha',
            provider: 'custom',
          })

          expect(
            resolveBotModelPresentation(
              makeBot({ model: 'anthropic/missing-model' }),
              { models },
              'Default',
            ),
          ).toEqual({
            activeModelRef: 'anthropic/missing-model',
            available: false,
            title: 'anthropic/missing-model',
            provider: 'anthropic',
          })

          expect(
            resolveBotModelPresentation(
              makeBot({ model: '', appliedModel: '' }),
              { models, defaultModel: 'openai/gpt-5' },
              'Default Model',
            ),
          ).toEqual({
            activeModelRef: 'openai/gpt-5',
            available: true,
            title: 'GPT-5',
            provider: 'OpenAI',
          })

          expect(
            resolveBotModelPresentation(
              makeBot({ model: '', appliedModel: '' }),
              { models, defaultModel: 'unknown/model-x' },
              'Default Model',
            ),
          ).toEqual({
            activeModelRef: 'unknown/model-x',
            available: false,
            title: 'unknown/model-x',
            provider: 'unknown',
          })

          expect(
            resolveBotModelPresentation(
              makeBot({ model: '', appliedModel: '' }),
              { models, defaultModel: '' },
              'Default Model',
            ),
          ).toEqual({
            activeModelRef: '',
            available: true,
            title: 'Default Model',
            provider: '',
          })
        },
      },
      {
        name: 'isNonEmptyObject distinguishes undefined, empty objects, and populated objects',
        run: () => {
          expect(isNonEmptyObject(undefined)).toBe(false)
          expect(isNonEmptyObject({})).toBe(false)
          expect(isNonEmptyObject({ title: 'Ship' })).toBe(true)
        },
      },
    ])
  })
})
