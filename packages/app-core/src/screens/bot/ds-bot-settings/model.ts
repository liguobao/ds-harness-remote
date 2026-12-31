import { strings as s } from '../../../locales/i18n'
import {
  object,
  objects,
  parseBotState,
  text,
  type BotEntry,
  type BotObject,
  type BotState,
} from '../../../services/bot-catalog'
import type { PluginBundleView } from '../../../services/plugin-inventory'
import { BRAND_COLORS, type ColorScheme } from '../../../ui/theme'
import {
  buildDsBotUsageView,
  DS_BOT_CONNECTOR_CATALOG,
  type UsageRangeId,
  type UsageViewSummary,
} from '../ds-bot-usage-data'
import { folderBasename, formatCompactTokens } from '../panel-utils'

export type DsBotSettingsGroup = 'basics' | 'team' | 'channels' | 'permissions' | 'tasks'

export type DsBotSettingsTab =
  | 'general'
  | 'models'
  | 'local-agents'
  | 'bots'
  | 'groups'
  | 'connectors'
  | 'im'
  | 'capabilities'
  | 'browser'
  | 'computer'
  | 'schedules'
  | 'usage'
  | 'secrets'

export interface TabItem {
  id: DsBotSettingsTab
  label: string
  detail: string
}

export interface IndexGroupItem {
  key: DsBotSettingsGroup
  readonly title: string
  ids: readonly DsBotSettingsTab[]
  summaryTab: DsBotSettingsTab
}

export interface KnownLocalAgentItem {
  id: string
  name: string
  cmd: string
  readonly desc: string
}

export interface DsBotSettingsPrefs {
  showThinking: boolean
  memoryAutoRecall: boolean
  backgroundAfterSec: number
  motion: string
  enterToSend: boolean
  defaultBotModel: string
  approvalModelRef: string
}

export interface DsBotSettingsDerivedState {
  effectiveState: BotState
  isLiveState: boolean
  prefs: DsBotSettingsPrefs
  mainBot: BotEntry | undefined
  mainBotName: string
  connectedConnectorItems: BotObject[]
  connectedImList: BotObject[]
  totalBrowserGrants: number
  configuredProviderCount: number
  isPluginNotInstalled: boolean
  isPluginDisabled: boolean
}

export interface DsBotSettingsSummaryContext {
  effectiveState: BotState
  defaultBotModel: string
  configuredProviderCount: number
  localAgentsData: BotObject | null | undefined
  mainBotName: string
  connectedConnectorItems: BotObject[]
  connectedImList: BotObject[]
  totalBrowserGrants: number
  usageView: UsageViewSummary
}

export const KNOWN_LOCAL_AGENTS: readonly KnownLocalAgentItem[] = [
  { id: 'claude', name: 'Claude Code', cmd: 'claude-agent-acp', get desc() { return s.dsBotSettings.localAgentDescriptions.claude } },
  { id: 'codex', name: 'Codex', cmd: 'codex', get desc() { return s.dsBotSettings.localAgentDescriptions.codex } },
  { id: 'opencode', name: 'OpenCode', cmd: 'opencode', get desc() { return s.dsBotSettings.localAgentDescriptions.opencode } },
  { id: 'hermes', name: 'Hermes Agent', cmd: 'hermes', get desc() { return s.dsBotSettings.localAgentDescriptions.hermes } },
  { id: 'cursor', name: 'Cursor Agent', cmd: 'cursor-agent', get desc() { return s.dsBotSettings.localAgentDescriptions.cursor } },
  { id: 'pi', name: 'Pi', cmd: 'pi-acp', get desc() { return s.dsBotSettings.localAgentDescriptions.pi } },
]

export const FALLBACK_PREVIEW_STATE: BotState = parseBotState({
  bots: [
    {
      id: 'chief',
      sessionId: 'chief',
      name: 'Chief',
      role: 'Chief of Staff',
      main: true,
      color: BRAND_COLORS.light.fg,
    },
  ],
  rooms: [],
  mainBotId: 'chief',
  mainBotIds: ['chief'],
  defaultModel: 'deepseek/deepseek-chat',
  prefs: { motion: 'lively', thinking: true, enterToSend: true },
})

export const INDEX_GROUPS: readonly IndexGroupItem[] = [
  { key: 'basics', get title() { return s.dsBotSettings.sectionBasics }, ids: ['general', 'models', 'local-agents'], summaryTab: 'general' },
  { key: 'team', get title() { return s.dsBotSettings.sectionTeam }, ids: ['bots', 'groups'], summaryTab: 'bots' },
  { key: 'channels', get title() { return s.dsBotSettings.sectionChannels }, ids: ['connectors', 'im'], summaryTab: 'connectors' },
  { key: 'permissions', get title() { return s.dsBotSettings.sectionPermissions }, ids: ['capabilities', 'browser', 'computer'], summaryTab: 'browser' },
  { key: 'tasks', get title() { return s.dsBotSettings.sectionTasks }, ids: ['schedules', 'usage', 'secrets'], summaryTab: 'usage' },
]

export function deriveDsBotSettingsPrefs(effectiveState: BotState): DsBotSettingsPrefs {
  const prefs = object(effectiveState.prefs)
  const backgroundAfterSec = typeof prefs.backgroundAfterSec === 'number' && Number.isFinite(prefs.backgroundAfterSec)
    ? prefs.backgroundAfterSec
    : 0
  return {
    showThinking: prefs.thinking !== false && prefs.showThinking !== false,
    memoryAutoRecall: prefs.memoryAutoRecall !== false,
    backgroundAfterSec,
    motion: text(prefs.motion) || text(prefs.animation) || 'lively',
    enterToSend: prefs.enterToSend !== false,
    defaultBotModel: text(prefs.defaultBotModel) || effectiveState.defaultModel || '',
    approvalModelRef: text(prefs.approvalModel),
  }
}

export function deriveDsBotSettingsState(input: {
  state: BotState | undefined
  providersData: BotObject[] | null | undefined
  connected: boolean
  loading: boolean
  checkingPlugin: boolean
  dsBotBundle: PluginBundleView | null
}): DsBotSettingsDerivedState {
  const effectiveState = input.state ?? FALLBACK_PREVIEW_STATE
  const isLiveState = input.state !== undefined
  const prefs = deriveDsBotSettingsPrefs(effectiveState)
  const mainBot =
    effectiveState.bots.find(b => b.id === effectiveState.mainBotId)
    ?? effectiveState.bots.find(b => b.main)
    ?? effectiveState.bots[0]
  const mainBotName = mainBot?.name ?? 'Chief'

  const connectedConnectorItems = objects(effectiveState.connectors?.connectors ?? effectiveState.connectors?.items).filter(
    it => it.connected === true || text(it.status) === 'connected' || text(it.state) === 'ready',
  )
  const connectedImList = objects(effectiveState.im?.connections ?? effectiveState.im?.bots)
  const totalBrowserGrants = effectiveState.bots.reduce(
    (sum, b) => sum + (b.browserGrants?.length ?? 0),
    0,
  )
  const configuredProviderCount =
    input.providersData && input.providersData.length > 0
      ? input.providersData.length
      : new Set(
          effectiveState.models
            .map(m => text(m.provider) || text(m.ref).split('/')[0])
            .filter(Boolean),
        ).size

  const isPluginNotInstalled =
    input.connected && !isLiveState && (input.dsBotBundle?.available === false || (!input.loading && !input.checkingPlugin))
  const isPluginDisabled =
    input.connected && input.dsBotBundle?.available === true && input.dsBotBundle.enabled === false

  return {
    effectiveState,
    isLiveState,
    prefs,
    mainBot,
    mainBotName,
    connectedConnectorItems,
    connectedImList,
    totalBrowserGrants,
    configuredProviderCount,
    isPluginNotInstalled,
    isPluginDisabled,
  }
}

export function buildDsBotSettingsTabs(language: string): TabItem[] {
  void language
  return [
    { id: 'general', label: s.bots.tabGeneral, detail: s.dsBotSettings.tabDetail.general },
    { id: 'models', label: s.bots.tabModels, detail: s.dsBotSettings.tabDetail.models },
    { id: 'local-agents', label: s.bots.tabLocalAgents, detail: s.dsBotSettings.tabDetail.localAgents },
    { id: 'bots', label: s.bots.tabBots, detail: s.dsBotSettings.tabDetail.bots },
    { id: 'groups', label: s.bots.tabGroups, detail: s.dsBotSettings.tabDetail.groups },
    { id: 'connectors', label: s.bots.tabConnectors, detail: s.dsBotSettings.tabDetail.connectors },
    { id: 'im', label: s.bots.tabIm, detail: s.dsBotSettings.tabDetail.im },
    { id: 'capabilities', label: s.bots.tabCapabilities, detail: s.dsBotSettings.tabDetail.capabilities },
    { id: 'browser', label: s.bots.tabBrowser, detail: s.dsBotSettings.tabDetail.browser },
    { id: 'computer', label: s.bots.tabComputer, detail: s.dsBotSettings.tabDetail.computer },
    { id: 'schedules', label: s.bots.tabSchedules, detail: s.dsBotSettings.tabDetail.schedules },
    { id: 'usage', label: s.bots.tabUsage, detail: s.dsBotSettings.tabDetail.usage },
    { id: 'secrets', label: s.bots.tabSecrets, detail: s.dsBotSettings.tabDetail.secrets },
  ]
}

export function buildDsBotUsageViewForLanguage(
  rawUsage: BotObject | null | undefined,
  rangeId: UsageRangeId,
  scheme: ColorScheme,
  highContrast: boolean,
  language: string,
): UsageViewSummary {
  void language
  return buildDsBotUsageView(rawUsage, rangeId, scheme, highContrast)
}

export function buildProviderGroups(
  providersData: BotObject[] | null | undefined,
  models: BotObject[],
): BotObject[] {
  if (providersData && providersData.length > 0) return providersData
  const map = new Map<string, BotObject[]>()
  for (const m of models) {
    const providerId = text(m.provider) || text(m.providerName) || text(m.ref).split('/')[0] || 'deepseek'
    const arr = map.get(providerId) ?? []
    arr.push(m)
    map.set(providerId, arr)
  }
  return [...map].map(([id, groupedModels]) => ({
    id,
    name: text(groupedModels[0]?.providerName) || id,
    models: groupedModels,
    key: { configured: true },
  }))
}

const TAB_SUMMARIZERS: Record<DsBotSettingsTab, (ctx: DsBotSettingsSummaryContext) => string> = {
  general: ctx =>
    ctx.effectiveState.workspaceId
      ? folderBasename(ctx.effectiveState.workspaceId)
      : ctx.defaultBotModel
        ? ctx.defaultBotModel.split('/').pop() ?? ''
        : s.dsBotSettings.defaultValue,
  models: ctx =>
    ctx.configuredProviderCount > 0
      ? s.dsBotSettings.providersCount(ctx.configuredProviderCount)
      : s.dsBotSettings.modelsCount(ctx.effectiveState.models.length),
  'local-agents': ctx => {
    const detList = objects(ctx.localAgentsData?.detected)
    const det = detList.filter(d => d.installed === true || d.available === true || d.route === true).length
    const dshCount = ctx.effectiveState.agents.length
    return det + dshCount > 0
      ? s.dsBotSettings.enabledCount(det + dshCount)
      : s.dsBotSettings.agentsCount(KNOWN_LOCAL_AGENTS.length)
  },
  bots: ctx => s.dsBotSettings.botsSummary(ctx.mainBotName, ctx.effectiveState.bots.length),
  groups: ctx => s.dsBotSettings.groupsCount(ctx.effectiveState.rooms.length),
  connectors: ctx =>
    ctx.connectedConnectorItems.length > 0
      ? s.dsBotSettings.connectedCount(ctx.connectedConnectorItems.length)
      : s.dsBotSettings.connectorsCount(DS_BOT_CONNECTOR_CATALOG.length),
  im: ctx =>
    ctx.connectedImList.length > 0
      ? s.dsBotSettings.connectedCount(ctx.connectedImList.length)
      : s.dsBotSettings.platformsCount(8),
  capabilities: ctx =>
    (ctx.effectiveState.capabilities ?? []).length > 0
      ? s.dsBotSettings.capabilitiesCount((ctx.effectiveState.capabilities ?? []).length)
      : s.dsBotSettings.perBotAccess,
  browser: ctx =>
    ctx.totalBrowserGrants > 0
      ? s.dsBotSettings.browserGrantsCount(ctx.totalBrowserGrants)
      : s.dsBotSettings.noBrowserGrants,
  computer: ctx => (ctx.effectiveState.computer?.enabled === true ? s.dsBotSettings.on : s.dsBotSettings.off),
  schedules: () => s.dsBotSettings.manageTasks,
  usage: ctx =>
    ctx.usageView.current.tokens > 0
      ? `${formatCompactTokens(ctx.usageView.current.tokens)} Token`
      : s.dsBotSettings.viewStats,
  secrets: ctx => s.dsBotSettings.secretsCount((ctx.effectiveState.secrets ?? []).length),
}

export function summarizeDsBotSettingsTab(
  id: DsBotSettingsTab,
  ctx: DsBotSettingsSummaryContext,
): string {
  return TAB_SUMMARIZERS[id](ctx)
}
