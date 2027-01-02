import { Pressable, Text, View } from 'react-native'
import {
  Bot,
  Cpu,
  Folder,
  MessageSquareShare,
  ShieldCheck,
  Sparkles,
  Terminal,
} from 'lucide-react-native'
import { strings as s } from '../../../locales/i18n'
import {
  object,
  objects,
  text,
  type BotEntry,
  type BotObject,
  type BotState,
} from '../../../services/bot-catalog'
import { GroupCard, GroupRow, SectionTitle } from '../../../ui/components'
import { useTheme } from '../../../ui/theme-context'
import { Toggle } from '../../../ui/toggle'
import { useThemedStyles } from '../../../ui/use-themed-styles'
import { WorkerSettings } from '../worker-settings'
import { BotAgentBadge } from '../agent-badge'
import { createDsBotSettingsSharedStyles } from '../ds-bot-settings-styles'
import {
  DS_BOT_LOCAL_SERVERS,
  DS_BOT_POPULAR_PROVIDERS,
} from '../ds-bot-usage-data'
import { folderBasename, type BotPerformFn } from '../panel-utils'
import {
  buildProviderGroups,
  KNOWN_LOCAL_AGENTS,
  type DsBotSettingsPrefs,
} from './model'

export interface DsBotGeneralSubpageProps {
  perform: BotPerformFn
  busy: boolean
  effectiveState: BotState
  isLiveState: boolean
  prefs: DsBotSettingsPrefs
  onSetPref: (patch: BotObject) => Promise<void>
  onOpenDefaultModelPicker: () => void
  onOpenApprovalModelPicker: () => void
  onOpenTeamFolderPicker: () => void
  onSelectBotFolderTarget: (bot: BotEntry) => void
}

const BACKGROUND_AFTER_OPTIONS = [
  [0, () => s.dsBotSettings.off],
  [30, () => '30s'],
  [60, () => '60s'],
  [180, () => '3m'],
  [300, () => '5m'],
] as const

export function DsBotGeneralSubpage({
  perform,
  busy,
  effectiveState,
  isLiveState,
  prefs,
  onSetPref,
  onOpenDefaultModelPicker,
  onOpenApprovalModelPicker,
  onOpenTeamFolderPicker,
  onSelectBotFolderTarget,
}: DsBotGeneralSubpageProps) {
  const { colors } = useTheme()
  const sharedStyles = useThemedStyles(createDsBotSettingsSharedStyles)
  const switchColors = {
    trackColor: { false: colors.disabled, true: colors.primary },
    thumbColor: colors.white,
  } as const
  const archives = effectiveState.privateArchives ?? []

  return (
    <>
      <SectionTitle>{s.dsBotSettings.sectionBasics}</SectionTitle>
      <GroupCard>
        <GroupRow
          first
          icon={Cpu}
          label={s.bots.defaultModel}
          detail={s.dsBotSettings.defaultModelDetail}
          value={prefs.defaultBotModel ? prefs.defaultBotModel.split('/').pop() : s.dsBotSettings.defaultValue}
          chevron
          onPress={onOpenDefaultModelPicker}
        />
        <GroupRow
          icon={ShieldCheck}
          label={s.dsBotSettings.approvalModel}
          detail={s.dsBotSettings.approvalModelDetail}
          value={prefs.approvalModelRef ? prefs.approvalModelRef.split('/').pop() : s.dsBotSettings.defaultValue}
          chevron
          disabled={!isLiveState}
          onPress={onOpenApprovalModelPicker}
        />
        <GroupRow
          icon={Sparkles}
          label={s.bots.showThinking}
          detail={s.dsBotSettings.showThinkingDetail}
          chevron={false}
          accessory={
            <Toggle
              value={prefs.showThinking}
              disabled={!isLiveState}
              onValueChange={val => void onSetPref({ thinking: val })}
              accessibilityLabel={s.bots.showThinking}
              {...switchColors}
            />
          }
        />
        <GroupRow
          icon={Sparkles}
          label={s.dsBotSettings.memoryAutoRecall}
          detail={s.dsBotSettings.memoryAutoRecallDetail}
          chevron={false}
          accessory={
            <Toggle
              value={prefs.memoryAutoRecall}
              disabled={!isLiveState}
              onValueChange={val => void onSetPref({ memoryAutoRecall: val })}
              accessibilityLabel={s.dsBotSettings.memoryAutoRecall}
              {...switchColors}
            />
          }
        />
        <GroupRow
          icon={MessageSquareShare}
          label={s.bots.enterToSend}
          detail={s.dsBotSettings.enterToSendDetail}
          chevron={false}
          accessory={
            <Toggle
              value={prefs.enterToSend}
              disabled={!isLiveState}
              onValueChange={val => void onSetPref({ enterToSend: val })}
              accessibilityLabel={s.bots.enterToSend}
              {...switchColors}
            />
          }
        />
      </GroupCard>

      {isLiveState && effectiveState.workerRoutes && (
        <GroupCard style={{ padding: 15, gap: 10 }}>
          <WorkerSettings state={effectiveState} perform={perform} disabled={busy || !!effectiveState.readOnly} />
        </GroupCard>
      )}
      {!effectiveState.archivedTasks && <GroupCard style={{ padding: 15, gap: 10 }}>
        <View>
          <Text style={sharedStyles.rowTitle}>{s.dsBotSettings.backgroundAfter}</Text>
          <Text style={sharedStyles.rowSub}>{s.dsBotSettings.backgroundAfterDetail}</Text>
        </View>
        <View style={[sharedStyles.inlinePills, { flexWrap: 'wrap' }]}>
          {BACKGROUND_AFTER_OPTIONS.map(([sec, getLabel]) => {
            const on = prefs.backgroundAfterSec === sec
            return (
              <Pressable
                key={sec}
                disabled={!isLiveState}
                onPress={() => void onSetPref({ backgroundAfterSec: sec === 0 ? null : sec })}
                style={[sharedStyles.smallPill, on && sharedStyles.smallPillActive]}
              >
                <Text style={[sharedStyles.smallPillText, on && sharedStyles.smallPillTextActive]}>{getLabel()}</Text>
              </Pressable>
            )
          })}
        </View>
      </GroupCard>}

      <SectionTitle>{s.dsBotSettings.sectionLocation}</SectionTitle>
      <GroupCard>
        <GroupRow
          first
          icon={Folder}
          label={s.bots.teamWorkspace}
          detail={s.dsBotSettings.teamWorkspaceDetail}
          value={effectiveState.workspaceId ? folderBasename(effectiveState.workspaceId) : s.dsBotSettings.defaultValue}
          chevron
          disabled={!isLiveState}
          onPress={onOpenTeamFolderPicker}
        />
      </GroupCard>

      <SectionTitle>{s.dsBotSettings.sectionBotFolders}</SectionTitle>
      <GroupCard>
        {effectiveState.bots.map((bot, idx) => (
          <GroupRow
            key={bot.id}
            first={idx === 0}
            icon={Folder}
            label={bot.name}
            detail={bot.workDir ? folderBasename(bot.workDir) : s.dsBotSettings.followTeamWorkspace}
            value={bot.private ? s.bots.privateBot : undefined}
            chevron
            disabled={!isLiveState}
            onPress={() => onSelectBotFolderTarget(bot)}
          />
        ))}
      </GroupCard>

      {archives.length > 0 && (
        <>
          <SectionTitle>{s.dsBotSettings.protectedArchives(archives.length)}</SectionTitle>
          <GroupCard>
            {archives.map((arc, idx) => (
              <GroupRow
                key={text(arc.id) || `arc-${idx}`}
                first={idx === 0}
                icon={ShieldCheck}
                label={text(arc.name) || s.dsBotSettings.deletedPrivateBot}
                detail={s.dsBotSettings.protectedArchiveDetail}
                chevron={false}
              />
            ))}
          </GroupCard>
        </>
      )}
    </>
  )
}

export interface DsBotModelsSubpageProps {
  effectiveState: BotState
  providersData: BotObject[] | null | undefined
}

function ConfiguredProviderCard({ prov }: { prov: BotObject }) {
  const sharedStyles = useThemedStyles(createDsBotSettingsSharedStyles)
  const pid = text(prov.id)
  const pname = text(prov.name) || pid
  const pmodels = objects(prov.models)
  const configured = object(prov.key).configured !== false

  return (
    <GroupCard style={{ padding: 14, gap: 10 }}>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
        <BotAgentBadge engine={pid} size={22} />
        <View style={{ flex: 1 }}>
          <Text style={sharedStyles.rowTitle}>{pname}</Text>
          <Text style={sharedStyles.rowSub}>
            {`${s.dsBotSettings.modelsCount(pmodels.length)} · ${configured ? s.dsBotSettings.keyConfigured : s.dsBotSettings.apiKeyRequired}`}
          </Text>
        </View>
      </View>
      {pmodels.length > 0 && (
        <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6 }}>
          {pmodels.slice(0, 12).map(m => {
            const mname = text(m.name) || text(m.id) || text(m.ref)
            return (
              <View key={mname} style={sharedStyles.tagChip}>
                <Text style={sharedStyles.tagChipText}>{mname}</Text>
              </View>
            )
          })}
        </View>
      )}
    </GroupCard>
  )
}

export function DsBotModelsSubpage({
  effectiveState,
  providersData,
}: DsBotModelsSubpageProps) {
  const providerList = buildProviderGroups(providersData, effectiveState.models)

  return (
    <>
      <SectionTitle>{s.dsBotSettings.sectionConfiguredProviders}</SectionTitle>
      {providerList.length === 0 ? (
        <GroupCard>
          <GroupRow
            first
            icon={Cpu}
            label={s.bots.noModel}
            detail={s.dsBotSettings.noProviderDetail}
            chevron={false}
          />
        </GroupCard>
      ) : (
        providerList.map(prov => <ConfiguredProviderCard key={text(prov.id)} prov={prov} />)
      )}

      <SectionTitle>{s.dsBotSettings.sectionPopularProviders}</SectionTitle>
      <GroupCard>
        {DS_BOT_POPULAR_PROVIDERS.map((prov, idx) => {
          const isConfigured =
            (providersData ?? []).some(p => text(p.id).toLowerCase() === prov.id)
            || effectiveState.models.some(
              m => text(m.provider).toLowerCase() === prov.id || text(m.ref).toLowerCase().startsWith(`${prov.id}/`),
            )
          return (
            <GroupRow
              key={prov.id}
              first={idx === 0}
              icon={Cpu}
              label={prov.name}
              detail={prov.desc}
              value={isConfigured ? s.dsBotSettings.ready : s.dsBotSettings.configureOnComputer}
              chevron={false}
            />
          )
        })}
      </GroupCard>

      <SectionTitle>{s.dsBotSettings.sectionLocalServers}</SectionTitle>
      <GroupCard>
        {DS_BOT_LOCAL_SERVERS.map((srv, idx) => (
          <GroupRow
            key={srv.id}
            first={idx === 0}
            icon={Terminal}
            label={srv.name}
            detail={srv.endpoint}
            value={s.dsBotSettings.localEndpoint}
            chevron={false}
          />
        ))}
      </GroupCard>
    </>
  )
}

export interface DsBotLocalAgentsSubpageProps {
  effectiveState: BotState
  isLiveState: boolean
  busy: boolean
  localAgentsData: BotObject | null | undefined
  perform: BotPerformFn
}

function DetectedLocalAgentRow({ entry, idx }: { entry: BotObject; idx: number }) {
  const id = text(entry.id) || `agent-${idx}`
  const label = text(entry.label) || text(entry.name) || id
  const matchedKnown = KNOWN_LOCAL_AGENTS.find(agent => agent.id === id)
  const cmd = text(entry.path) || text(entry.command) || matchedKnown?.cmd || id
  const ver = text(entry.version)
  const ready = Boolean(entry.available ?? entry.installed ?? entry.route)
  const signedMark = entry.signedIn === true ? ' · ✓' : ''

  return (
    <GroupRow
      first={idx === 0}
      icon={Terminal}
      label={label}
      detail={ver ? `${cmd} · ${ver}${signedMark}` : `${cmd}${signedMark}`}
      value={ready ? s.dsBotSettings.ready : s.dsBotSettings.notDetected}
      chevron={false}
    />
  )
}

export function DsBotLocalAgentsSubpage({
  effectiveState,
  isLiveState,
  busy,
  localAgentsData,
  perform,
}: DsBotLocalAgentsSubpageProps) {
  const sharedStyles = useThemedStyles(createDsBotSettingsSharedStyles)
  const detectedList = objects(localAgentsData?.detected)

  return (
    <>
      <Text style={sharedStyles.helperNote}>
        {s.dsBotSettings.localAgentsNote}
      </Text>

      <SectionTitle>{s.dsBotSettings.sectionNativeSessions}</SectionTitle>
      <GroupCard>
        <GroupRow
          first
          icon={Bot}
          label="DSH Agent"
          detail={s.dsBotSettings.dshAgentDetail}
          value={effectiveState.agents.length > 0 ? s.dsBotSettings.added : s.dsBotSettings.notAdded}
          disabled={!isLiveState || busy}
          onPress={() => {
            if (effectiveState.agents[0]) {
              void perform('remove-agent', { agentId: effectiveState.agents[0].id })
            } else {
              void perform('add-agent', {})
            }
          }}
        />
      </GroupCard>

      <SectionTitle>{s.dsBotSettings.sectionLocalAgents}</SectionTitle>
      <GroupCard>
        {detectedList.length > 0
          ? detectedList.map((entry, idx) => (
              <DetectedLocalAgentRow key={text(entry.id) || `agent-${idx}`} entry={entry} idx={idx} />
            ))
          : KNOWN_LOCAL_AGENTS.map((agent, idx) => {
              const hasModels = effectiveState.models.some(
                m => text(m.provider) === agent.id || text(m.ref).startsWith(`${agent.id}/`),
              )
              return (
                <GroupRow
                  key={agent.id}
                  first={idx === 0}
                  icon={Terminal}
                  label={agent.name}
                  detail={`${agent.desc} (${agent.cmd})`}
                  value={hasModels ? s.dsBotSettings.ready : s.dsBotSettings.notDetected}
                  chevron={false}
                />
              )
            })}
      </GroupCard>
    </>
  )
}
