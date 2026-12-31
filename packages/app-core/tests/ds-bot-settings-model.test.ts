import { afterEach, describe, expect, it } from 'vitest'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import { applyLanguagePreference, strings as s } from '../src/locales/i18n'
import { parseBotState, type BotObject, type BotState } from '../src/services/bot-catalog'
import type { PluginBundleView } from '../src/services/plugin-inventory'
import { buildDsBotUsageView, DS_BOT_CONNECTOR_CATALOG } from '../src/screens/bot/ds-bot-usage-data'
import {
  buildDsBotSettingsTabs,
  buildDsBotUsageViewForLanguage,
  buildProviderGroups,
  deriveDsBotSettingsPrefs,
  deriveDsBotSettingsState,
  FALLBACK_PREVIEW_STATE,
  INDEX_GROUPS,
  KNOWN_LOCAL_AGENTS,
  summarizeDsBotSettingsTab,
  type DsBotSettingsSummaryContext,
  type DsBotSettingsTab,
} from '../src/screens/bot/ds-bot-settings/model'

function makeState(overrides: Partial<BotState> = {}): BotState {
  return {
    ...parseBotState({
      bots: [
        { id: 'b1', sessionId: 's1', name: 'Alpha', role: 'Lead', main: false },
        { id: 'b2', sessionId: 's2', name: 'Beta', role: 'Ops', main: true },
      ],
      rooms: [{ id: 'r1', sessionId: 'rs1', name: 'Core', members: ['b1', 'b2'] }],
      mainBotId: 'b1',
      defaultModel: 'openai/gpt-5',
      models: [
        { ref: 'openai/gpt-5', provider: 'openai', providerName: 'OpenAI', name: 'GPT-5' },
        { ref: 'anthropic/claude-sonnet', name: 'Claude Sonnet' },
      ],
    }),
    ...overrides,
  }
}

function makeBundle(overrides: Partial<PluginBundleView> = {}): PluginBundleView {
  return {
    name: 'ds-bot',
    title: 'DS Bot',
    version: '1.0.0',
    category: 'remote',
    official: true,
    available: true,
    enabled: true,
    readOnly: false,
    rows: [],
    ...overrides,
  }
}

function makeSummaryCtx(overrides: Partial<DsBotSettingsSummaryContext> = {}): DsBotSettingsSummaryContext {
  const effectiveState = overrides.effectiveState ?? makeState()
  return {
    effectiveState,
    defaultBotModel: 'openai/gpt-5',
    configuredProviderCount: 0,
    localAgentsData: null,
    mainBotName: 'Alpha',
    connectedConnectorItems: [],
    connectedImList: [],
    totalBrowserGrants: 0,
    usageView: buildDsBotUsageView(null, '7d', 'light', false),
    ...overrides,
  }
}

afterEach(() => {
  applyLanguagePreference('zh-CN')
})

describe('ds-bot-settings model', () => {
  it('derives prefs and state across preview, live, plugin status, and provider fallback matrices', async () => {
    await runScenarios([
      {
        name: 'deriveDsBotSettingsPrefs normalizes booleans, finite backgroundAfterSec, motion, and model refs',
        run: () => {
          const defaultPrefs = deriveDsBotSettingsPrefs(FALLBACK_PREVIEW_STATE)
          expect(defaultPrefs).toEqual({
            showThinking: true,
            memoryAutoRecall: true,
            backgroundAfterSec: 0,
            motion: 'lively',
            enterToSend: true,
            defaultBotModel: 'deepseek/deepseek-chat',
            approvalModelRef: '',
          })

          const custom = deriveDsBotSettingsPrefs(
            makeState({
              defaultModel: 'fallback/model',
              prefs: {
                thinking: true,
                showThinking: false,
                memoryAutoRecall: false,
                backgroundAfterSec: 180,
                animation: 'quiet',
                enterToSend: false,
                defaultBotModel: 'anthropic/claude-opus',
                approvalModel: 'openai/gpt-5-mini',
              },
            }),
          )
          expect(custom).toEqual({
            showThinking: false,
            memoryAutoRecall: false,
            backgroundAfterSec: 180,
            motion: 'quiet',
            enterToSend: false,
            defaultBotModel: 'anthropic/claude-opus',
            approvalModelRef: 'openai/gpt-5-mini',
          })

          const nonFinite = deriveDsBotSettingsPrefs(
            makeState({ prefs: { backgroundAfterSec: Number.NaN } }),
          )
          expect(nonFinite.backgroundAfterSec).toBe(0)
        },
      },
      {
        name: 'deriveDsBotSettingsState falls back to preview state and computes plugin prerequisite flags',
        run: () => {
          const previewNotInstalled = deriveDsBotSettingsState({
            state: undefined,
            providersData: undefined,
            connected: true,
            loading: false,
            checkingPlugin: false,
            dsBotBundle: makeBundle({ available: false, enabled: false }),
          })
          expect(previewNotInstalled.isLiveState).toBe(false)
          expect(previewNotInstalled.effectiveState).toBe(FALLBACK_PREVIEW_STATE)
          expect(previewNotInstalled.mainBotName).toBe('Chief')
          expect(previewNotInstalled.isPluginNotInstalled).toBe(true)
          expect(previewNotInstalled.isPluginDisabled).toBe(false)

          const disabled = deriveDsBotSettingsState({
            state: makeState(),
            providersData: undefined,
            connected: true,
            loading: false,
            checkingPlugin: false,
            dsBotBundle: makeBundle({ available: true, enabled: false }),
          })
          expect(disabled.isLiveState).toBe(true)
          expect(disabled.isPluginNotInstalled).toBe(false)
          expect(disabled.isPluginDisabled).toBe(true)

          const disconnected = deriveDsBotSettingsState({
            state: undefined,
            providersData: undefined,
            connected: false,
            loading: false,
            checkingPlugin: false,
            dsBotBundle: makeBundle({ available: false, enabled: false }),
          })
          expect(disconnected.isPluginNotInstalled).toBe(false)
          expect(disconnected.isPluginDisabled).toBe(false)
        },
      },
      {
        name: 'deriveDsBotSettingsState resolves mainBot precedence, connectors, IM, browser grants, and provider counts',
        run: () => {
          const state = makeState({
            mainBotId: 'missing-id',
            bots: [
              { id: 'b1', sessionId: 's1', name: 'First', role: '', instructions: '', model: '', effort: '', main: false, browserGrants: [{ site: 'a.com' }] },
              { id: 'b2', sessionId: 's2', name: 'Primary', role: '', instructions: '', model: '', effort: '', main: true, browserGrants: [{ site: 'b.com' }, { site: 'c.com' }] },
            ],
            connectors: {
              items: [
                { id: 'c1', connected: true },
                { id: 'c2', status: 'connected' },
                { id: 'c3', state: 'ready' },
                { id: 'c4', status: 'disconnected' },
              ],
            },
            im: { bots: [{ id: 'im1' }, { id: 'im2' }] },
          })

          const derivedFromModels = deriveDsBotSettingsState({
            state,
            providersData: null,
            connected: true,
            loading: false,
            checkingPlugin: false,
            dsBotBundle: makeBundle(),
          })
          expect(derivedFromModels.mainBot?.id).toBe('b2')
          expect(derivedFromModels.mainBotName).toBe('Primary')
          expect(derivedFromModels.connectedConnectorItems).toHaveLength(3)
          expect(derivedFromModels.connectedImList).toHaveLength(2)
          expect(derivedFromModels.totalBrowserGrants).toBe(3)
          expect(derivedFromModels.configuredProviderCount).toBe(2)

          const derivedFromProviders = deriveDsBotSettingsState({
            state,
            providersData: [{ id: 'p1' }, { id: 'p2' }, { id: 'p3' }],
            connected: true,
            loading: false,
            checkingPlugin: false,
            dsBotBundle: makeBundle(),
          })
          expect(derivedFromProviders.configuredProviderCount).toBe(3)
        },
      },
      {
        name: 'buildProviderGroups prefers remote providersData and otherwise groups models by provider fallback chain',
        run: () => {
          const remote: BotObject[] = [{ id: 'custom', name: 'Custom', models: [] }]
          expect(buildProviderGroups(remote, [])).toBe(remote)

          const grouped = buildProviderGroups(null, [
            { ref: 'openai/gpt-5', provider: 'openai', providerName: 'OpenAI' },
            { ref: 'openai/gpt-4.1', provider: 'openai', providerName: 'OpenAI' },
            { ref: 'anthropic/claude' },
            { ref: '', providerName: 'LocalOne' },
            { ref: '' },
          ])
          expect(grouped.map(g => ({ id: g.id, name: g.name, count: (g.models as unknown[]).length }))).toEqual([
            { id: 'openai', name: 'OpenAI', count: 2 },
            { id: 'anthropic', name: 'anthropic', count: 1 },
            { id: 'LocalOne', name: 'LocalOne', count: 1 },
            { id: 'deepseek', name: 'deepseek', count: 1 },
          ])
        },
      },
    ])
  })

  it('summarizes all 13 tabs across empty and populated states and refreshes labels on language switch', async () => {
    await runScenarios([
      {
        name: 'summarizeDsBotSettingsTab covers general, models, local-agents, bots, groups',
        run: () => {
          expect(
            summarizeDsBotSettingsTab('general', makeSummaryCtx({
              effectiveState: makeState({ workspaceId: '/Users/dev/project-alpha/' }),
            })),
          ).toBe('project-alpha')
          expect(
            summarizeDsBotSettingsTab('general', makeSummaryCtx({
              effectiveState: makeState({ workspaceId: '' }),
              defaultBotModel: 'openai/gpt-5',
            })),
          ).toBe('gpt-5')
          expect(
            summarizeDsBotSettingsTab('general', makeSummaryCtx({
              effectiveState: makeState({ workspaceId: '' }),
              defaultBotModel: '',
            })),
          ).toBe(s.dsBotSettings.defaultValue)

          expect(summarizeDsBotSettingsTab('models', makeSummaryCtx({ configuredProviderCount: 3 }))).toBe(
            s.dsBotSettings.providersCount(3),
          )
          expect(summarizeDsBotSettingsTab('models', makeSummaryCtx({ configuredProviderCount: 0 }))).toBe(
            s.dsBotSettings.modelsCount(2),
          )

          expect(
            summarizeDsBotSettingsTab('local-agents', makeSummaryCtx({
              effectiveState: makeState({ agents: [{ id: 'a1', sessions: [] }] }),
              localAgentsData: {
                detected: [
                  { id: 'claude', installed: true },
                  { id: 'codex', available: true },
                  { id: 'pi', installed: false },
                ],
              },
            })),
          ).toBe(s.dsBotSettings.enabledCount(3))
          expect(
            summarizeDsBotSettingsTab('local-agents', makeSummaryCtx({
              effectiveState: makeState({ agents: [] }),
              localAgentsData: null,
            })),
          ).toBe(s.dsBotSettings.agentsCount(KNOWN_LOCAL_AGENTS.length))

          expect(summarizeDsBotSettingsTab('bots', makeSummaryCtx())).toBe(
            s.dsBotSettings.botsSummary('Alpha', 2),
          )
          expect(summarizeDsBotSettingsTab('groups', makeSummaryCtx())).toBe(
            s.dsBotSettings.groupsCount(1),
          )
        },
      },
      {
        name: 'summarizeDsBotSettingsTab covers connectors, im, capabilities, browser, computer, schedules, usage, secrets',
        run: () => {
          expect(
            summarizeDsBotSettingsTab('connectors', makeSummaryCtx({ connectedConnectorItems: [{ id: 'c1' }] })),
          ).toBe(s.dsBotSettings.connectedCount(1))
          expect(summarizeDsBotSettingsTab('connectors', makeSummaryCtx())).toBe(
            s.dsBotSettings.connectorsCount(DS_BOT_CONNECTOR_CATALOG.length),
          )

          expect(summarizeDsBotSettingsTab('im', makeSummaryCtx({ connectedImList: [{ id: 'i1' }, { id: 'i2' }] }))).toBe(
            s.dsBotSettings.connectedCount(2),
          )
          expect(summarizeDsBotSettingsTab('im', makeSummaryCtx())).toBe(s.dsBotSettings.platformsCount(8))

          expect(
            summarizeDsBotSettingsTab('capabilities', makeSummaryCtx({
              effectiveState: makeState({ capabilities: [{ id: 'cap1' }, { id: 'cap2' }] }),
            })),
          ).toBe(s.dsBotSettings.capabilitiesCount(2))
          expect(summarizeDsBotSettingsTab('capabilities', makeSummaryCtx())).toBe(s.dsBotSettings.perBotAccess)

          expect(summarizeDsBotSettingsTab('browser', makeSummaryCtx({ totalBrowserGrants: 4 }))).toBe(
            s.dsBotSettings.browserGrantsCount(4),
          )
          expect(summarizeDsBotSettingsTab('browser', makeSummaryCtx({ totalBrowserGrants: 0 }))).toBe(
            s.dsBotSettings.noBrowserGrants,
          )

          expect(
            summarizeDsBotSettingsTab('computer', makeSummaryCtx({
              effectiveState: makeState({ computer: { enabled: true } }),
            })),
          ).toBe(s.dsBotSettings.on)
          expect(summarizeDsBotSettingsTab('computer', makeSummaryCtx())).toBe(s.dsBotSettings.off)

          expect(summarizeDsBotSettingsTab('schedules', makeSummaryCtx())).toBe(s.dsBotSettings.manageTasks)

          const usageWithTokens = buildDsBotUsageView(null, '7d', 'light', false)
          usageWithTokens.current.tokens = 2500
          expect(summarizeDsBotSettingsTab('usage', makeSummaryCtx({ usageView: usageWithTokens }))).toBe('2.5K Token')
          expect(summarizeDsBotSettingsTab('usage', makeSummaryCtx())).toBe(s.dsBotSettings.viewStats)

          expect(
            summarizeDsBotSettingsTab('secrets', makeSummaryCtx({
              effectiveState: makeState({ secrets: [{ id: 'sec1' }, { id: 'sec2' }, { id: 'sec3' }] }),
            })),
          ).toBe(s.dsBotSettings.secretsCount(3))
        },
      },
      {
        name: 'buildDsBotSettingsTabs covers every INDEX_GROUPS tab and updates labels & usageView on language change',
        run: () => {
          applyLanguagePreference('zh-CN')
          const zhTabs = buildDsBotSettingsTabs('zh-CN')
          const zhUsage = buildDsBotUsageViewForLanguage(null, '7d', 'light', false, 'zh-CN')
          const indexTabIds = INDEX_GROUPS.flatMap(g => g.ids)
          expect(zhTabs.map(t => t.id)).toEqual<DsBotSettingsTab[]>(indexTabIds)
          expect(zhTabs).toHaveLength(13)

          applyLanguagePreference('en-US')
          const enTabs = buildDsBotSettingsTabs('en-US')
          const enUsage = buildDsBotUsageViewForLanguage(null, '7d', 'light', false, 'en-US')
          expect(enTabs[0]?.label).not.toBe(zhTabs[0]?.label)
          expect(enUsage.rangeLabel).not.toBe(zhUsage.rangeLabel)
        },
      },
    ])
  })
})
