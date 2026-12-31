import { useEffect, useMemo, useState } from 'react'
import { BackHandler, Modal, StyleSheet, Text, View } from 'react-native'
import { ChevronRight, Puzzle } from 'lucide-react-native'
import { Pressable } from 'react-native'
import { strings } from '../locales/i18n'
import { PluginsModal } from '../screens/plugins-modal'
import { browseScope, getCachedPluginAccess } from '../services/browse-memory'
import { useBotTeamStore } from '../state/bot-store'
import { useAppStore } from '../state/store'
import { BlurHeaderFrame, GroupCard, GroupRow, Screen, SectionTitle, TopBar } from '../ui/components'
import { SETTINGS_DETAIL_MAX_WIDTH, useResponsiveLayout } from '../ui/responsive'
import { spacing, type } from '../ui/theme'
import { useTheme, type ThemeColors } from '../ui/theme-context'
import { useThemedStyles } from '../ui/use-themed-styles'
import { resolveLauncherPlugins } from './readiness'
import { getAllWorkspacePlugins, getWorkspacePlugin, resolvePluginStatusLabel } from './registry'
import type { WorkspacePluginId } from './types'

export interface PluginSettingsIndexScreenProps {
  visible: boolean
  onClose: () => void
  embeddedTitle?: string
  active?: boolean
}

/**
 * Unified "Third-Party Plugins" settings index used by SettingsScreen (both as
 * a mobile subpage modal and as an embedded detail pane on wide screens).
 */
export function PluginSettingsIndexScreen({
  visible,
  onClose,
  embeddedTitle,
  active = true,
}: PluginSettingsIndexScreenProps) {
  const { colors } = useTheme()
  const styles = useThemedStyles(createStyles)
  const { splitNav } = useResponsiveLayout()
  const connected = useAppStore(state => state.connection.phase === 'connected')
  const hostPluginAccess = useAppStore(state => state.hostPluginAccess)
  const hostPluginRouteSupported = useAppStore(state => state.hostPluginRouteSupported)
  const scope = useAppStore(browseScope)
  const botStateLoaded = useBotTeamStore(state => state.state !== undefined)
  const cachedPluginAccess = scope ? getCachedPluginAccess(scope) : undefined

  const [activePluginSettingsId, setActivePluginSettingsId] = useState<WorkspacePluginId>()
  const [hostPluginsOpen, setHostPluginsOpen] = useState(false)

  const embedded = embeddedTitle !== undefined

  useEffect(() => {
    if (!visible && !embedded) {
      setActivePluginSettingsId(undefined)
      setHostPluginsOpen(false)
    }
  }, [visible, embedded])

  useEffect(() => {
    if (!visible || embedded) return
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      if (activePluginSettingsId !== undefined) {
        setActivePluginSettingsId(undefined)
        return true
      }
      if (hostPluginsOpen) {
        setHostPluginsOpen(false)
        return true
      }
      onClose()
      return true
    })
    return () => sub.remove()
  }, [visible, embedded, activePluginSettingsId, hostPluginsOpen, onClose])

  const readinessById = useMemo(() => {
    const resolved = resolveLauncherPlugins({
      connected,
      pluginAccess: hostPluginAccess,
      cachedPluginAccess,
      pluginRouteSupported: hostPluginRouteSupported,
      botStateLoaded,
    })
    const map = new Map<WorkspacePluginId, ReturnType<typeof resolveLauncherPlugins>[number]>()
    for (const item of resolved) map.set(item.metadata.id, item)
    return map
  }, [connected, hostPluginAccess, cachedPluginAccess, hostPluginRouteSupported, botStateLoaded])

  if (!visible && !embedded) return null

  const activePluginDef = activePluginSettingsId ? getWorkspacePlugin(activePluginSettingsId) : undefined

  const content = (
    <BlurHeaderFrame
      inset
      header={
        <TopBar
          title={embeddedTitle ?? strings.extensions.title}
          onBack={embedded ? undefined : onClose}
        />
      }
    >
      <Screen>
        <View style={splitNav ? { maxWidth: SETTINGS_DETAIL_MAX_WIDTH, width: '100%', alignSelf: 'center' } : undefined}>
          <SectionTitle>{strings.extensions.workspacePluginsSection}</SectionTitle>
          <GroupCard>
            {getAllWorkspacePlugins().map((plugin, index) => {
              const resolved = readinessById.get(plugin.id)
              const statusText = resolved
                ? resolvePluginStatusLabel(resolved.readiness, plugin.supportsOffline)
                : plugin.getDescription()
              return (
                <Pressable
                  key={plugin.id}
                  accessibilityRole="button"
                  accessibilityLabel={strings.extensions.openSettings(plugin.title)}
                  onPress={() => setActivePluginSettingsId(plugin.id)}
                  style={({ pressed }) => [
                    styles.pluginRow,
                    index > 0 && styles.pluginRowDivider,
                    pressed && styles.pluginRowPressed,
                  ]}
                >
                  <View style={styles.pluginIcon}>{plugin.renderIcon(24)}</View>
                  <View style={styles.pluginCopy}>
                    <Text style={styles.pluginTitle}>{plugin.title}</Text>
                    <Text style={styles.pluginDetail} numberOfLines={2}>
                      {statusText}
                    </Text>
                  </View>
                  <ChevronRight size={19} color={colors.subtle} />
                </Pressable>
              )
            })}
          </GroupCard>

          <SectionTitle>{strings.extensions.hostManagementSection}</SectionTitle>
          <GroupCard>
            <GroupRow
              first
              icon={Puzzle}
              label={strings.extensions.manageHostPlugins}
              detail={connected ? strings.extensions.manageHostPluginsSubtitle : strings.extensions.statusOffline}
              disabled={!connected}
              onPress={connected ? () => setHostPluginsOpen(true) : undefined}
            />
          </GroupCard>
        </View>

        {activePluginDef?.renderSettingsModal?.({
          visible: active && activePluginSettingsId !== undefined,
          onClose: () => setActivePluginSettingsId(undefined),
          active: active && activePluginSettingsId !== undefined,
        })}

        <PluginsModal
          visible={active && hostPluginsOpen}
          onClose={() => setHostPluginsOpen(false)}
        />
      </Screen>
    </BlurHeaderFrame>
  )

  if (embedded) return content

  return (
    <Modal visible={visible} animationType="slide" presentationStyle="pageSheet" onRequestClose={onClose}>
      {content}
    </Modal>
  )
}

function createStyles(colors: ThemeColors) {
  return StyleSheet.create({
    pluginRow: {
      flexDirection: 'row',
      alignItems: 'center',
      paddingHorizontal: spacing.md,
      paddingVertical: spacing.md,
      gap: spacing.sm,
    },
    pluginRowDivider: {
      borderTopWidth: colors.outlineWidth > 0 ? colors.outlineWidth : StyleSheet.hairlineWidth,
      borderTopColor: colors.outlineWidth > 0 ? colors.outline : colors.separator,
    },
    pluginRowPressed: { opacity: 0.72 },
    pluginIcon: { width: 30, height: 30, alignItems: 'center', justifyContent: 'center' },
    pluginCopy: { flex: 1, gap: 2 },
    pluginTitle: { ...type.body, fontWeight: '600', color: colors.ink },
    pluginDetail: { ...type.caption, color: colors.muted },
  })
}
