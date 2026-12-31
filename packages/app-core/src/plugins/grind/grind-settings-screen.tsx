import { useCallback, useEffect, useState } from 'react'
import { BackHandler, Modal, Pressable, StyleSheet, Text, View } from 'react-native'
import {
  Check,
  Copy,
  Cpu,
  Image as ImageIcon,
  Mic,
  Puzzle,
  RefreshCw,
  ShieldAlert,
  Sparkles,
  Volume2,
} from 'lucide-react-native'
import { strings } from '../../locales/i18n'
import { PluginsModal } from '../../screens/plugins-modal'
import { browseScope, getCachedPluginAccess } from '../../services/browse-memory'
import type { GrindPictureMode } from '../../services/grind-catalog'
import { useGrindStore } from '../../state/grind-store'
import { useAppStore } from '../../state/store'
import {
  BlurHeaderFrame,
  ErrorBanner,
  GroupCard,
  GroupRow,
  RefreshAction,
  Screen,
  SectionFooter,
  SectionTitle,
  TopBar,
} from '../../ui/components'
import { copyText } from '../../ui/copy-text'
import { SETTINGS_DETAIL_MAX_WIDTH, useResponsiveLayout } from '../../ui/responsive'
import { radius, spacing, type } from '../../ui/theme'
import { useTheme, type ThemeColors } from '../../ui/theme-context'
import { useThemedStyles } from '../../ui/use-themed-styles'
import { getWorkspacePluginMetadata } from '../catalog'
import { resolvePluginReadiness } from '../readiness'
import { statusDescriptionForGrind } from './brand-icon'

const GRIND_META = getWorkspacePluginMetadata('grind')

export function GrindSettingsScreen({
  visible,
  onClose,
  embeddedTitle,
  active = true,
}: {
  visible: boolean
  onClose: () => void
  embeddedTitle?: string
  active?: boolean
}) {
  const styles = useThemedStyles(createStyles)
  const { colors } = useTheme()
  const { splitNav } = useResponsiveLayout()
  const connected = useAppStore(state => state.connection.phase === 'connected')
  const hostPluginAccess = useAppStore(state => state.hostPluginAccess)
  const hostPluginRouteSupported = useAppStore(state => state.hostPluginRouteSupported)
  const refreshPluginAccess = useAppStore(state => state.refreshPluginAccess)
  const scope = useAppStore(browseScope)
  const cachedPluginAccess = scope ? getCachedPluginAccess(scope) : undefined

  const modelSettings = useGrindStore(state => state.modelSettings)
  const pictureSettings = useGrindStore(state => state.pictureSettings)
  const voiceState = useGrindStore(state => state.voiceState)
  const hearState = useGrindStore(state => state.hearState)
  const settingsLoading = useGrindStore(state => state.settingsLoading)
  const busy = useGrindStore(state => state.busy)
  const actionError = useGrindStore(state => state.actionError)

  const [refreshing, setRefreshing] = useState(false)
  const [copied, setCopied] = useState(false)
  const [pluginsModalOpen, setPluginsModalOpen] = useState(false)

  const readiness = resolvePluginReadiness(GRIND_META, {
    connected,
    pluginAccess: hostPluginAccess,
    cachedPluginAccess,
    pluginRouteSupported: hostPluginRouteSupported,
  })
  const copy = statusDescriptionForGrind(readiness)
  const embedded = embeddedTitle !== undefined
  const shown = visible || embedded

  useEffect(() => {
    if (!shown || !active || !connected || readiness !== 'ready') return
    void useGrindStore.getState().loadSettings()
  }, [shown, active, connected, readiness, scope])

  useEffect(() => {
    if (!visible || embedded) return
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      if (pluginsModalOpen) {
        setPluginsModalOpen(false)
        return true
      }
      onClose()
      return true
    })
    return () => sub.remove()
  }, [visible, embedded, pluginsModalOpen, onClose])

  const handleRefresh = useCallback(async () => {
    if (!connected || refreshing) return
    setRefreshing(true)
    try {
      await refreshPluginAccess()
      if (readiness === 'ready') {
        await useGrindStore.getState().loadSettings()
      }
    } finally {
      setRefreshing(false)
    }
  }, [connected, refreshing, readiness, refreshPluginAccess])

  const handleCopyCommand = useCallback(() => {
    void copyText(GRIND_META.installCommand).then(() => {
      setCopied(true)
      setTimeout(() => setCopied(false), 1800)
    })
  }, [])

  const handleSelectModel = useCallback((modelId: string, provider?: string, reasoningEffort?: string) => {
    if (busy) return
    const resolvedProvider = provider ?? modelSettings?.provider ?? 'default'
    void useGrindStore.getState().updateModelSettings({
      provider: resolvedProvider,
      model: modelId,
      ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
      ...(modelSettings?.answerEffort !== undefined ? { answerEffort: modelSettings.answerEffort } : {}),
    })
  }, [busy, modelSettings?.provider, modelSettings?.answerEffort])

  const handleSelectPictureMode = useCallback((mode: GrindPictureMode) => {
    if (busy) return
    void useGrindStore.getState().updatePictureMode(mode)
  }, [busy])

  if (!shown) return null

  const currentModelChoice = modelSettings?.choices.find(c => c.id === modelSettings.model)
  const reasoningEfforts = currentModelChoice?.reasoningEfforts ?? []

  const body = (
    <BlurHeaderFrame
      inset
      header={
        <TopBar
          title={embeddedTitle ?? strings.extensions.grindSettingsTitle}
          onBack={embedded ? undefined : onClose}
          action={
            connected ? (
              <RefreshAction refreshing={refreshing || settingsLoading} onPress={() => void handleRefresh()} />
            ) : undefined
          }
        />
      }
    >
      <Screen>
        <View style={splitNav ? { maxWidth: SETTINGS_DETAIL_MAX_WIDTH, width: '100%', alignSelf: 'center' } : undefined}>
          {actionError !== undefined && (
            <ErrorBanner
              message={actionError}
              onDismiss={() => useGrindStore.getState().clearErrors()}
            />
          )}

          <SectionTitle>{strings.extensions.grindStatusSection}</SectionTitle>
          <GroupCard>
            <GroupRow
              first
              icon={readiness === 'ready' ? Sparkles : ShieldAlert}
              label="Grind"
              detail={copy.body}
              value={copy.pill}
            />
            <GroupRow
              icon={Puzzle}
              label={strings.extensions.installGuidePackage}
              value={GRIND_META.packageName}
            />
            {connected && (
              <GroupRow
                icon={RefreshCw}
                label={strings.extensions.refresh}
                disabled={refreshing || settingsLoading}
                onPress={() => void handleRefresh()}
              />
            )}
          </GroupCard>

          {readiness === 'ready' && (
            <>
              <SectionTitle>{strings.grind.modelSection}</SectionTitle>
              <GroupCard>
                <GroupRow
                  first
                  icon={Cpu}
                  label={strings.grind.currentModel}
                  value={modelSettings?.model || strings.common.unavailable}
                />
                {modelSettings !== undefined && modelSettings.choices.length > 0 ? (
                  modelSettings.choices.map(choice => {
                    const selected = choice.id === modelSettings.model
                    return (
                      <GroupRow
                        key={choice.id}
                        label={choice.label}
                        detail={choice.provider}
                        selected={selected}
                        disabled={busy}
                        onPress={() => handleSelectModel(choice.id, choice.provider, modelSettings.reasoningEffort)}
                      />
                    )
                  })
                ) : (
                  <View style={styles.noteBox}>
                    <Text style={styles.noteText}>{strings.grind.noModelChoices}</Text>
                  </View>
                )}
              </GroupCard>

              {reasoningEfforts.length > 0 && modelSettings !== undefined && (
                <>
                  <SectionTitle>{strings.grind.reasoningEffort}</SectionTitle>
                  <GroupCard>
                    {reasoningEfforts.map((effort, idx) => {
                      const selected = modelSettings.reasoningEffort === effort
                      return (
                        <GroupRow
                          key={effort}
                          first={idx === 0}
                          label={effort}
                          selected={selected}
                          disabled={busy}
                          onPress={() => handleSelectModel(modelSettings.model, modelSettings.provider, effort)}
                        />
                      )
                    })}
                  </GroupCard>
                </>
              )}

              <SectionTitle>{strings.grind.pictureSection}</SectionTitle>
              <GroupCard>
                {([
                  ['off', strings.grind.pictureOff],
                  ['wiki', strings.grind.pictureWiki],
                  ['web', strings.grind.pictureWeb],
                ] as const).map(([mode, label], idx) => (
                  <GroupRow
                    key={mode}
                    first={idx === 0}
                    icon={ImageIcon}
                    label={label}
                    selected={pictureSettings?.mode === mode}
                    disabled={busy}
                    onPress={() => handleSelectPictureMode(mode)}
                  />
                ))}
              </GroupCard>

              <SectionTitle>{strings.grind.mediaReadonlySection}</SectionTitle>
              <GroupCard>
                <GroupRow
                  first
                  icon={Volume2}
                  label={strings.grind.voiceStatus}
                  value={voiceState === undefined
                    ? strings.common.unavailable
                    : (voiceState.ready ? strings.grind.enabledLabel : strings.grind.disabledLabel)}
                />
                {voiceState?.deepseek !== undefined && (
                  <GroupRow
                    label="DeepSeek TTS"
                    value={voiceState.deepseek.ready ? strings.grind.enabledLabel : strings.grind.disabledLabel}
                  />
                )}
                {voiceState?.openai?.map(provider => (
                  <GroupRow
                    key={`oai-${provider.id}`}
                    label={provider.name}
                    detail={provider.voices.length > 0
                      ? provider.voices.map(v => v.name).join(', ')
                      : strings.grind.voiceNoVoices}
                    value={strings.grind.voiceCount(provider.voices.length)}
                  />
                ))}
                {voiceState?.gptsovits !== undefined && (
                  <GroupRow
                    label={voiceState.gptsovits.version ? `GPT-SoVITS (${voiceState.gptsovits.version})` : 'GPT-SoVITS'}
                    detail={voiceState.gptsovits.voices.length > 0
                      ? voiceState.gptsovits.voices.map(v => v.name).join(', ')
                      : strings.grind.voiceNoVoices}
                    value={strings.grind.voiceCount(voiceState.gptsovits.voices.length)}
                  />
                )}
                <GroupRow
                  icon={Mic}
                  label={strings.grind.hearStatus}
                  detail={hearState?.provider}
                  value={hearState === undefined
                    ? strings.common.unavailable
                    : (hearState.statusLabel ?? (hearState.enabled ? strings.grind.enabledLabel : strings.grind.disabledLabel))}
                />
              </GroupCard>
              <SectionFooter>{strings.grind.desktopOnlyNotice}</SectionFooter>
            </>
          )}

          <SectionTitle>{strings.extensions.grindAuthGuideTitle}</SectionTitle>
          <GroupCard>
            <View style={styles.guideBox}>
              <Text style={styles.guideBody}>{strings.extensions.grindAuthGuideBody}</Text>
              <Text style={styles.guideCommandLabel}>{strings.extensions.installGuideCommand}</Text>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={strings.extensions.installGuideCopy}
                onPress={handleCopyCommand}
                style={({ pressed }) => [styles.commandBox, pressed && styles.commandBoxPressed]}
              >
                <Text style={styles.commandText} selectable>
                  {GRIND_META.installCommand}
                </Text>
                <View style={styles.copyBadge}>
                  {copied ? <Check size={14} color={colors.success} /> : <Copy size={14} color={colors.muted} />}
                  <Text style={[styles.copyBadgeText, copied && { color: colors.success }]}>
                    {copied ? strings.extensions.installGuideCopied : strings.extensions.installGuideCopy}
                  </Text>
                </View>
              </Pressable>
            </View>
          </GroupCard>

          <SectionTitle>{strings.extensions.hostManagementSection}</SectionTitle>
          <GroupCard>
            <GroupRow
              first
              icon={Puzzle}
              label={strings.extensions.manageHostPlugins}
              detail={connected ? strings.extensions.manageHostPluginsSubtitle : strings.extensions.statusOffline}
              disabled={!connected}
              onPress={connected ? () => setPluginsModalOpen(true) : undefined}
            />
          </GroupCard>
        </View>
        <PluginsModal visible={active && pluginsModalOpen} onClose={() => setPluginsModalOpen(false)} />
      </Screen>
    </BlurHeaderFrame>
  )

  if (embedded) return body

  return (
    <Modal visible={visible} animationType="slide" presentationStyle="pageSheet" onRequestClose={onClose}>
      {body}
    </Modal>
  )
}

function createStyles(colors: ThemeColors) {
  return StyleSheet.create({
    noteBox: { padding: spacing.md },
    noteText: { ...type.caption, color: colors.muted },
    guideBox: { padding: spacing.md, gap: spacing.sm },
    guideBody: { ...type.caption, color: colors.muted, lineHeight: 19 },
    guideCommandLabel: { ...type.caption, color: colors.ink, fontWeight: '600', marginTop: spacing.xs },
    commandBox: {
      backgroundColor: colors.surfaceStrong,
      borderRadius: radius.md,
      padding: spacing.sm,
      gap: spacing.xs,
      borderWidth: colors.outlineWidth > 0 ? colors.outlineWidth : StyleSheet.hairlineWidth,
      borderColor: colors.outlineWidth > 0 ? colors.outline : colors.border,
    },
    commandBoxPressed: { opacity: 0.8 },
    commandText: { ...type.caption, color: colors.ink, fontFamily: 'monospace' },
    copyBadge: { flexDirection: 'row', alignItems: 'center', gap: 4, alignSelf: 'flex-end' },
    copyBadgeText: { ...type.caption, color: colors.muted, fontWeight: '600' },
  })
}
