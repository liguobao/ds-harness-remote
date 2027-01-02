import type { ReactNode } from 'react'
import type {
  BotEntry,
  BotObject,
  BotRemoteClient,
  BotState,
} from '../../../services/bot-catalog'
import { BotBrowserGrantsSection } from '../browser-grants-section'
import {
  DsBotCapabilitiesSubpage,
  DsBotComputerSubpage,
  DsBotConnectorsSubpage,
  DsBotImSubpage,
  DsBotSecretsSubpage,
  DsBotUsageSubpage,
} from '../ds-bot-settings-subpages'
import type {
  ActivityYearSummary,
  UsageRangeId,
  UsageViewSummary,
} from '../ds-bot-usage-data'
import type { BotPerformFn } from '../panel-utils'
import { BotSchedulesPanel } from '../schedules-panel'
import {
  DsBotGeneralSubpage,
  DsBotLocalAgentsSubpage,
  DsBotModelsSubpage,
} from './general-models-subpages'
import type { DsBotSettingsPrefs, DsBotSettingsTab } from './model'
import { DsBotBotsSubpage, DsBotGroupsSubpage } from './team-subpages'
import type { DsBotEditorTarget } from './use-ds-bot-settings-controller'

export interface DsBotSettingsSubpageRouterProps {
  subpage: DsBotSettingsTab
  effectiveState: BotState
  isLiveState: boolean
  busy: boolean
  prefs: DsBotSettingsPrefs
  mainBotName: string
  clientInstance: BotRemoteClient | undefined
  providersData: BotObject[] | null | undefined
  localAgentsData: BotObject | null | undefined
  usageData: BotObject | null | undefined
  usageLoading: boolean
  usageRange: UsageRangeId
  onChangeUsageRange: (range: UsageRangeId) => void
  usageView: UsageViewSummary
  activityYear: ActivityYearSummary
  onSetPref: (patch: BotObject) => Promise<void>
  onOpenDefaultModelPicker: () => void
  onOpenApprovalModelPicker: () => void
  onOpenTeamFolderPicker: () => void
  onSelectBotFolderTarget: (bot: BotEntry) => void
  onOpenMainBotPicker: () => void
  onOpenEditor: (target: DsBotEditorTarget) => void
  perform: BotPerformFn
}

const SUBPAGE_RENDERERS: Record<
  DsBotSettingsTab,
  (props: DsBotSettingsSubpageRouterProps) => ReactNode
> = {
  general: props => (
    <DsBotGeneralSubpage
      perform={props.perform}
      busy={props.busy}
      effectiveState={props.effectiveState}
      isLiveState={props.isLiveState}
      prefs={props.prefs}
      onSetPref={props.onSetPref}
      onOpenDefaultModelPicker={props.onOpenDefaultModelPicker}
      onOpenApprovalModelPicker={props.onOpenApprovalModelPicker}
      onOpenTeamFolderPicker={props.onOpenTeamFolderPicker}
      onSelectBotFolderTarget={props.onSelectBotFolderTarget}
    />
  ),
  models: props => (
    <DsBotModelsSubpage
      effectiveState={props.effectiveState}
      providersData={props.providersData}
    />
  ),
  'local-agents': props => (
    <DsBotLocalAgentsSubpage
      effectiveState={props.effectiveState}
      isLiveState={props.isLiveState}
      busy={props.busy}
      localAgentsData={props.localAgentsData}
      perform={props.perform}
    />
  ),
  bots: props => (
    <DsBotBotsSubpage
      effectiveState={props.effectiveState}
      isLiveState={props.isLiveState}
      busy={props.busy}
      mainBotName={props.mainBotName}
      motion={props.prefs.motion}
      onOpenMainBotPicker={props.onOpenMainBotPicker}
      onSetPref={props.onSetPref}
      onOpenEditor={props.onOpenEditor}
      perform={props.perform}
    />
  ),
  groups: props => (
    <DsBotGroupsSubpage
      effectiveState={props.effectiveState}
      isLiveState={props.isLiveState}
      busy={props.busy}
      onOpenEditor={props.onOpenEditor}
      perform={props.perform}
    />
  ),
  connectors: props => (
    <DsBotConnectorsSubpage
      effectiveState={props.effectiveState}
      isLiveState={props.isLiveState}
      busy={props.busy}
      perform={props.perform}
    />
  ),
  im: props => (
    <DsBotImSubpage
      effectiveState={props.effectiveState}
      mainBotName={props.mainBotName}
    />
  ),
  capabilities: props => (
    <DsBotCapabilitiesSubpage
      effectiveState={props.effectiveState}
      isLiveState={props.isLiveState}
      perform={props.perform}
    />
  ),
  browser: props => (
    <BotBrowserGrantsSection
      bots={props.effectiveState.bots}
      perform={props.perform}
    />
  ),
  computer: props => (
    <DsBotComputerSubpage effectiveState={props.effectiveState} />
  ),
  schedules: props => (
    <BotSchedulesPanel
      state={props.effectiveState}
      client={props.clientInstance}
    />
  ),
  usage: props => (
    <DsBotUsageSubpage
      effectiveState={props.effectiveState}
      usageData={props.usageData ?? null}
      usageLoading={props.usageLoading}
      usageRange={props.usageRange}
      onChangeRange={props.onChangeUsageRange}
      usageView={props.usageView}
      activityYear={props.activityYear}
    />
  ),
  secrets: props => (
    <DsBotSecretsSubpage
      effectiveState={props.effectiveState}
      isLiveState={props.isLiveState}
      busy={props.busy}
      perform={props.perform}
    />
  ),
}

export function DsBotSettingsSubpageRouter(props: DsBotSettingsSubpageRouterProps) {
  return <>{SUBPAGE_RENDERERS[props.subpage](props)}</>
}
