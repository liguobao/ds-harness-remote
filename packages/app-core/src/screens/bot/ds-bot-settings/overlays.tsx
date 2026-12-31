import { Modal, ScrollView, Text, View } from 'react-native'
import { Bot, Check, X } from 'lucide-react-native'
import { strings as s } from '../../../locales/i18n'
import {
  text,
  type BotEntry,
  type BotObject,
  type BotRemoteClient,
  type BotState,
} from '../../../services/bot-catalog'
import { GroupCard, GroupRow, IconButton } from '../../../ui/components'
import { useTheme } from '../../../ui/theme-context'
import { useThemedStyles } from '../../../ui/use-themed-styles'
import { ModalSurface } from '../../chat/modal'
import { PluginsModal } from '../../plugins-modal'
import { engineOfModel } from '../agent-badge'
import { createDsBotSettingsSharedStyles } from '../ds-bot-settings-styles'
import { BotEditor } from '../editor'
import { BotFolderPickerModal } from '../folder-picker-modal'
import type { BotPerformFn } from '../panel-utils'
import type { DsBotEditorTarget } from './use-ds-bot-settings-controller'

export interface DsBotSettingsOverlaysProps {
  effectiveState: BotState
  isLiveState: boolean
  busy: boolean
  visibleError: string | undefined
  clientInstance: BotRemoteClient | undefined
  mainBot: BotEntry | undefined
  defaultBotModel: string
  approvalModelRef: string
  perform: BotPerformFn
  onSetPref: (patch: BotObject) => Promise<void>
  mainBotPickerOpen: boolean
  onCloseMainBotPicker: () => void
  defaultModelPickerOpen: boolean
  onCloseDefaultModelPicker: () => void
  approvalModelPickerOpen: boolean
  onCloseApprovalModelPicker: () => void
  teamFolderPickerOpen: boolean
  onCloseTeamFolderPicker: () => void
  botFolderTarget: BotEntry | null
  onCloseBotFolderTarget: () => void
  editorTarget: DsBotEditorTarget | null
  onCloseEditor: () => void
  pluginsModalOpen: boolean
  onClosePluginsModal: () => void
}

function MainBotPickerModal({
  effectiveState,
  mainBot,
  onClose,
  perform,
}: {
  effectiveState: BotState
  mainBot: BotEntry | undefined
  onClose: () => void
  perform: BotPerformFn
}) {
  const { colors } = useTheme()
  const sharedStyles = useThemedStyles(createDsBotSettingsSharedStyles)

  return (
    <Modal transparent animationType="fade" visible onRequestClose={onClose}>
      <ModalSurface onClose={onClose}>
        <View style={{ gap: 10 }}>
          <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
            <Text style={sharedStyles.sheetTitle}>{s.dsBotSettings.chooseMainBot}</Text>
            <IconButton label={s.common.close} icon={X} onPress={onClose} />
          </View>
          <GroupCard>
            {effectiveState.bots
              .filter(b => !b.private)
              .map((bot, idx) => {
                const on = bot.id === mainBot?.id
                return (
                  <GroupRow
                    key={bot.id}
                    first={idx === 0}
                    icon={Bot}
                    label={bot.name}
                    detail={bot.role || undefined}
                    selected={on}
                    chevron={false}
                    accessory={on ? <Check size={18} color={colors.primary} strokeWidth={2.2} /> : undefined}
                    onPress={() => {
                      onClose()
                      if (bot.id !== mainBot?.id) {
                        void perform('set-main', {
                          id: bot.id,
                          main: true,
                          primary: true,
                          ...(mainBot?.id ? { replace: mainBot.id } : {}),
                        })
                      }
                    }}
                  />
                )
              })}
          </GroupCard>
        </View>
      </ModalSurface>
    </Modal>
  )
}

function DefaultModelPickerModal({
  effectiveState,
  defaultBotModel,
  onClose,
  onSetPref,
}: {
  effectiveState: BotState
  defaultBotModel: string
  onClose: () => void
  onSetPref: (patch: BotObject) => Promise<void>
}) {
  const { colors } = useTheme()
  const sharedStyles = useThemedStyles(createDsBotSettingsSharedStyles)

  return (
    <Modal transparent animationType="fade" visible onRequestClose={onClose}>
      <ModalSurface onClose={onClose}>
        <View style={{ gap: 10 }}>
          <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
            <Text style={sharedStyles.sheetTitle}>{s.bots.defaultModel}</Text>
            <IconButton label={s.common.close} icon={X} onPress={onClose} />
          </View>
          <ScrollView style={{ maxHeight: 380 }}>
            <GroupCard>
              {effectiveState.models.length === 0 ? (
                <GroupRow
                  first
                  label={defaultBotModel || 'deepseek/deepseek-chat'}
                  selected
                  chevron={false}
                  accessory={<Check size={18} color={colors.primary} />}
                  onPress={onClose}
                />
              ) : (
                effectiveState.models.map((m, idx) => {
                  const ref = text(m.ref)
                  const label = text(m.name) || text(m.label) || ref
                  const on = defaultBotModel === ref
                  return (
                    <GroupRow
                      key={ref}
                      first={idx === 0}
                      label={label}
                      detail={ref}
                      selected={on}
                      chevron={false}
                      accessory={on ? <Check size={18} color={colors.primary} /> : undefined}
                      onPress={() => {
                        onClose()
                        void onSetPref({ defaultBotModel: ref })
                      }}
                    />
                  )
                })
              )}
            </GroupCard>
          </ScrollView>
        </View>
      </ModalSurface>
    </Modal>
  )
}

function ApprovalModelPickerModal({
  effectiveState,
  approvalModelRef,
  onClose,
  onSetPref,
}: {
  effectiveState: BotState
  approvalModelRef: string
  onClose: () => void
  onSetPref: (patch: BotObject) => Promise<void>
}) {
  const { colors } = useTheme()
  const sharedStyles = useThemedStyles(createDsBotSettingsSharedStyles)

  return (
    <Modal transparent animationType="fade" visible onRequestClose={onClose}>
      <ModalSurface onClose={onClose}>
        <View style={{ gap: 10 }}>
          <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
            <Text style={sharedStyles.sheetTitle}>{s.dsBotSettings.approvalModel}</Text>
            <IconButton label={s.common.close} icon={X} onPress={onClose} />
          </View>
          <ScrollView style={{ maxHeight: 380 }}>
            <GroupCard>
              <GroupRow
                first
                label={s.dsBotSettings.defaultValue}
                selected={approvalModelRef === ''}
                chevron={false}
                accessory={approvalModelRef === '' ? <Check size={18} color={colors.primary} /> : undefined}
                onPress={() => {
                  onClose()
                  void onSetPref({ approvalModel: null })
                }}
              />
              {effectiveState.models
                .filter(m => engineOfModel(text(m.ref)) === undefined)
                .map(m => {
                  const ref = text(m.ref)
                  const label = text(m.name) || text(m.label) || ref
                  const on = approvalModelRef === ref
                  return (
                    <GroupRow
                      key={ref}
                      label={label}
                      detail={ref}
                      selected={on}
                      chevron={false}
                      accessory={on ? <Check size={18} color={colors.primary} /> : undefined}
                      onPress={() => {
                        onClose()
                        void onSetPref({ approvalModel: ref })
                      }}
                    />
                  )
                })}
            </GroupCard>
          </ScrollView>
        </View>
      </ModalSurface>
    </Modal>
  )
}

export function DsBotSettingsOverlays({
  effectiveState,
  isLiveState,
  busy,
  visibleError,
  clientInstance,
  mainBot,
  defaultBotModel,
  approvalModelRef,
  perform,
  onSetPref,
  mainBotPickerOpen,
  onCloseMainBotPicker,
  defaultModelPickerOpen,
  onCloseDefaultModelPicker,
  approvalModelPickerOpen,
  onCloseApprovalModelPicker,
  teamFolderPickerOpen,
  onCloseTeamFolderPicker,
  botFolderTarget,
  onCloseBotFolderTarget,
  editorTarget,
  onCloseEditor,
  pluginsModalOpen,
  onClosePluginsModal,
}: DsBotSettingsOverlaysProps) {
  return (
    <>
      {mainBotPickerOpen && (
        <MainBotPickerModal
          effectiveState={effectiveState}
          mainBot={mainBot}
          onClose={onCloseMainBotPicker}
          perform={perform}
        />
      )}

      {defaultModelPickerOpen && (
        <DefaultModelPickerModal
          effectiveState={effectiveState}
          defaultBotModel={defaultBotModel}
          onClose={onCloseDefaultModelPicker}
          onSetPref={onSetPref}
        />
      )}

      {approvalModelPickerOpen && (
        <ApprovalModelPickerModal
          effectiveState={effectiveState}
          approvalModelRef={approvalModelRef}
          onClose={onCloseApprovalModelPicker}
          onSetPref={onSetPref}
        />
      )}

      <BotFolderPickerModal
        visible={teamFolderPickerOpen}
        value={effectiveState.workspaceId}
        teamMode
        client={clientInstance}
        onClose={onCloseTeamFolderPicker}
        onPick={folder => {
          if (folder) void perform('team-workspace', { path: folder })
        }}
      />

      <BotFolderPickerModal
        visible={botFolderTarget !== null}
        value={botFolderTarget?.workDir}
        client={clientInstance}
        onClose={onCloseBotFolderTarget}
        onPick={folder => {
          if (botFolderTarget) {
            void perform('update-bot', { id: botFolderTarget.id, workDir: folder })
          }
        }}
      />

      {isLiveState && editorTarget && clientInstance && (
        <BotEditor
          kind={editorTarget.kind}
          bot={editorTarget.bot}
          room={editorTarget.room}
          state={effectiveState}
          client={clientInstance}
          busy={busy}
          error={visibleError}
          perform={perform}
          onClose={onCloseEditor}
        />
      )}

      <PluginsModal visible={pluginsModalOpen} onClose={onClosePluginsModal} />
    </>
  )
}
