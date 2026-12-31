import { Modal, Text, View } from 'react-native'
import { CircleAlert } from 'lucide-react-native'
import { strings as s } from '../../locales/i18n'
import {
  BlurHeaderFrame,
  GroupCard,
  GroupRow,
  RefreshAction,
  Screen,
  TopBar,
} from '../../ui/components'
import { SETTINGS_DETAIL_MAX_WIDTH, useResponsiveLayout } from '../../ui/responsive'
import { useTheme } from '../../ui/theme-context'
import { useThemedStyles } from '../../ui/use-themed-styles'
import { DsBotCategoryGroupPage, DsBotIndexPage } from './ds-bot-settings/index-pages'
import {
  INDEX_GROUPS,
  type DsBotSettingsGroup,
  type DsBotSettingsSummaryContext,
  type DsBotSettingsTab,
} from './ds-bot-settings/model'
import { DsBotSettingsOverlays } from './ds-bot-settings/overlays'
import { DsBotPrerequisiteNotice } from './ds-bot-settings/prerequisite-notice'
import { createStyles } from './ds-bot-settings/styles'
import { DsBotSettingsSubpageRouter } from './ds-bot-settings/subpage-router'
import { useDsBotSettingsController } from './ds-bot-settings/use-ds-bot-settings-controller'

export type { DsBotSettingsGroup, DsBotSettingsTab }

/**
 * Secondary Settings screen for DS Bot, matching `SettingsScreen`'s GroupCard/GroupRow design
 * with a level-1 index page, missing/disabled `ds-bot` plugin reminder card, and 13 level-2 subpages:
 * 通用 / 模型 / 本地 Agent / Bot / 群聊 / 连接器 / IM / 能力 / 浏览器 / 电脑操控 / 定时任务 / 用量 / 密钥
 */
export function DsBotSettingsModal({
  visible,
  initialTab,
  controlledGroup,
  onSelectGroup,
  controlledTab,
  onSelectTab,
  onClose,
  embeddedTitle,
  asScreen = false,
  active = true,
}: {
  visible: boolean
  initialTab?: DsBotSettingsTab
  controlledGroup?: DsBotSettingsGroup | null
  onSelectGroup?: (group: DsBotSettingsGroup) => void
  controlledTab?: DsBotSettingsTab | null
  onSelectTab?: (tab: DsBotSettingsTab) => void
  onClose: () => void
  embeddedTitle?: string
  asScreen?: boolean
  active?: boolean
}) {
  const { scheme, highContrast } = useTheme()
  const styles = useThemedStyles(createStyles)
  const { contentMaxWidth } = useResponsiveLayout()
  const embedded = embeddedTitle !== undefined

  const ctrl = useDsBotSettingsController({
    visible,
    initialTab,
    controlledGroup,
    onSelectGroup,
    controlledTab,
    onSelectTab,
    onClose,
    embedded,
    asScreen,
    active,
    scheme,
    highContrast,
  })

  if (!visible && !ctrl.contentMounted) return null

  const { derived, overlays } = ctrl
  const tabById = new Map(ctrl.tabs.map(item => [item.id, item]))
  const activeGroupItem = ctrl.activeGroup !== null
    ? INDEX_GROUPS.find(group => group.key === ctrl.activeGroup) ?? null
    : null
  const activeTabItem = ctrl.subpage ? ctrl.tabs.find(t => t.id === ctrl.subpage) ?? null : null
  const summaryCtx: DsBotSettingsSummaryContext = {
    effectiveState: derived.effectiveState,
    defaultBotModel: derived.prefs.defaultBotModel,
    configuredProviderCount: derived.configuredProviderCount,
    localAgentsData: ctrl.localAgentsData,
    mainBotName: derived.mainBotName,
    connectedConnectorItems: derived.connectedConnectorItems,
    connectedImList: derived.connectedImList,
    totalBrowserGrants: derived.totalBrowserGrants,
    usageView: ctrl.usageView,
  }

  const content = (
    <View style={styles.root}>
      <BlurHeaderFrame
        inset={embedded}
        hasHeaderChip
        header={
          <TopBar
            title={activeTabItem?.label ?? activeGroupItem?.title ?? embeddedTitle ?? s.bots.dsBotSettingsTitle}
            onBack={embedded && ctrl.activeGroup === null && ctrl.subpage === null ? undefined : ctrl.handleBack}
            action={<RefreshAction refreshing={ctrl.loading || ctrl.checkingPlugin} onPress={ctrl.handleRefresh} />}
          />
        }
      >
        <Screen key={ctrl.subpage ?? ctrl.activeGroup ?? 'index'}>
          <View
            style={[
              styles.contentColumn,
              ctrl.subpage !== null && styles.subpageColumn,
              embedded ? { maxWidth: SETTINGS_DETAIL_MAX_WIDTH } : { maxWidth: contentMaxWidth },
            ]}
          >
            {derived.isLiveState && ctrl.visibleError !== undefined && (
              <Text accessibilityRole="alert" style={styles.errorBanner}>{ctrl.visibleError}</Text>
            )}

            {ctrl.subpage === null && activeGroupItem === null && (
              <>
                <DsBotPrerequisiteNotice
                  isLiveState={derived.isLiveState}
                  connected={ctrl.connected}
                  selectedDevice={ctrl.selectedDevice}
                  isPluginDisabled={derived.isPluginDisabled}
                  enablingPlugin={ctrl.enablingPlugin}
                  loading={ctrl.loading}
                  checkingPlugin={ctrl.checkingPlugin}
                  isPluginNotInstalled={derived.isPluginNotInstalled}
                  visibleError={ctrl.visibleError}
                  onRetryAll={() => void ctrl.handleRetryAll()}
                  onEnableDsBot={() => void ctrl.handleEnableDsBot()}
                  onOpenPluginsModal={() => overlays.setPluginsModalOpen(true)}
                />
                <DsBotIndexPage
                  tabById={tabById}
                  summaryCtx={summaryCtx}
                  onSelectGroup={ctrl.selectGroup}
                />
              </>
            )}

            {ctrl.subpage === null && activeGroupItem !== null && (
              <DsBotCategoryGroupPage
                activeGroupItem={activeGroupItem}
                tabById={tabById}
                summaryCtx={summaryCtx}
                onSelectSubpage={ctrl.selectSubpage}
              />
            )}

            {ctrl.subpage !== null && !derived.isLiveState && (
              <GroupCard>
                <GroupRow
                  first
                  icon={CircleAlert}
                  label={ctrl.connected ? s.dsBotSettings.previewPluginMissing : s.dsBotSettings.previewNoHost}
                  detail={s.dsBotSettings.previewDetail}
                  chevron={false}
                />
              </GroupCard>
            )}

            {ctrl.subpage !== null && (
              <DsBotSettingsSubpageRouter
                subpage={ctrl.subpage}
                effectiveState={derived.effectiveState}
                isLiveState={derived.isLiveState}
                busy={ctrl.busy}
                prefs={derived.prefs}
                mainBotName={derived.mainBotName}
                clientInstance={ctrl.clientInstance}
                providersData={ctrl.providersData}
                localAgentsData={ctrl.localAgentsData}
                usageData={ctrl.usageData}
                usageLoading={ctrl.usageLoading}
                usageRange={ctrl.usageRange}
                onChangeUsageRange={ctrl.setUsageRange}
                usageView={ctrl.usageView}
                activityYear={ctrl.activityYear}
                onSetPref={ctrl.setPref}
                onOpenDefaultModelPicker={() => overlays.setDefaultModelPickerOpen(true)}
                onOpenApprovalModelPicker={() => overlays.setApprovalModelPickerOpen(true)}
                onOpenTeamFolderPicker={() => overlays.setTeamFolderPickerOpen(true)}
                onSelectBotFolderTarget={overlays.setBotFolderTarget}
                onOpenMainBotPicker={() => overlays.setMainBotPickerOpen(true)}
                onOpenEditor={overlays.setEditorTarget}
                perform={ctrl.perform}
              />
            )}
          </View>
        </Screen>
      </BlurHeaderFrame>

      <DsBotSettingsOverlays
        effectiveState={derived.effectiveState}
        isLiveState={derived.isLiveState}
        busy={ctrl.busy}
        visibleError={ctrl.visibleError}
        clientInstance={ctrl.clientInstance}
        mainBot={derived.mainBot}
        defaultBotModel={derived.prefs.defaultBotModel}
        approvalModelRef={derived.prefs.approvalModelRef}
        perform={ctrl.perform}
        onSetPref={ctrl.setPref}
        mainBotPickerOpen={overlays.mainBotPickerOpen}
        onCloseMainBotPicker={() => overlays.setMainBotPickerOpen(false)}
        defaultModelPickerOpen={overlays.defaultModelPickerOpen}
        onCloseDefaultModelPicker={() => overlays.setDefaultModelPickerOpen(false)}
        approvalModelPickerOpen={overlays.approvalModelPickerOpen}
        onCloseApprovalModelPicker={() => overlays.setApprovalModelPickerOpen(false)}
        teamFolderPickerOpen={overlays.teamFolderPickerOpen}
        onCloseTeamFolderPicker={() => overlays.setTeamFolderPickerOpen(false)}
        botFolderTarget={overlays.botFolderTarget}
        onCloseBotFolderTarget={() => overlays.setBotFolderTarget(null)}
        editorTarget={overlays.editorTarget}
        onCloseEditor={() => overlays.setEditorTarget(null)}
        pluginsModalOpen={overlays.pluginsModalOpen}
        onClosePluginsModal={() => overlays.setPluginsModalOpen(false)}
      />
    </View>
  )

  if (embedded || asScreen) return content
  return (
    <Modal visible={visible} transparent animationType="slide" onRequestClose={ctrl.handleBack} statusBarTranslucent>
      {content}
    </Modal>
  )
}
