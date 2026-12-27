import { useMemo } from 'react'
import {
  ActivityIndicator,
  Pressable,
  ScrollView,
  Text,
  View,
} from 'react-native'
import { CheckCheck, Inbox, X } from 'lucide-react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import type { AttentionItem } from '@ds-harness-remote/protocol'
import { strings } from '../locales/i18n'
import type { RemoteDevice } from '../types'
import { IconButton } from '../ui/components'
import { DIALOG_SHEET_MAX_WIDTH, useResponsiveLayout } from '../ui/responsive'
import { SheetModal } from '../ui/sheet'
import { spacing } from '../ui/theme'
import { useTheme } from '../ui/theme-context'
import { useThemedStyles } from '../ui/use-themed-styles'
import { AttentionHostBridgeCard } from './attention-inbox/attention-host-bridge-card'
import {
  AttentionInboxDropdownBar,
  AttentionInboxDropdownOverlay,
} from './attention-inbox/attention-inbox-dropdowns'
import { AttentionInboxSections } from './attention-inbox/attention-inbox-sections'
import { createStyles } from './attention-inbox/styles'
import { attentionSurfacePalette, hostToneFromOverview } from './attention-inbox/theme'
import { useAttentionInboxState } from './attention-inbox/use-attention-inbox-state'

export { AttentionInboxPill } from './attention-inbox/attention-inbox-pill'
export { formatBackendLabel, formatDetachedCountdown } from './attention-inbox/model'
export {
  attentionStatusVisual,
  attentionSurfacePalette,
  type AttentionSurfacePalette,
  type AttentionToneTokens,
} from './attention-inbox/theme'

export interface AttentionInboxSheetProps {
  visible: boolean
  onClose: () => void
  onSelectItem: (item: AttentionItem) => void
  onSwitchHost?: (device: RemoteDevice, targetItem?: AttentionItem) => void
  onOpenRemoteHosts?: () => void
}

export function AttentionInboxSheet({
  visible,
  onClose,
  onSelectItem,
  onSwitchHost,
  onOpenRemoteHosts,
}: AttentionInboxSheetProps) {
  const { colors, scheme, highContrast } = useTheme()
  const palette = useMemo(
    () => attentionSurfacePalette(colors, scheme, highContrast),
    [colors, scheme, highContrast],
  )
  const styles = useThemedStyles(createStyles)
  const { width, sheetMaxHeight, sheetAsDialog } = useResponsiveLayout()
  const insets = useSafeAreaInsets()

  const state = useAttentionInboxState(visible)
  const { inspectedHost, activeOverview, isConnectedHostView, openDropdown, setOpenDropdown } = state

  const inspectedTone = useMemo(
    () => (activeOverview && inspectedHost
      ? hostToneFromOverview(activeOverview, inspectedHost.online, colors, palette)
      : undefined),
    [activeOverview, inspectedHost, colors, palette],
  )

  const canSwitchToInspected = Boolean(
    inspectedHost && !isConnectedHostView && inspectedHost.trusted && inspectedHost.online && onSwitchHost,
  )

  const steadySheetHeight = sheetAsDialog ? Math.min(sheetMaxHeight, 560) : sheetMaxHeight
  const sheetWidth = sheetAsDialog ? Math.min(width - spacing.xl, DIALOG_SHEET_MAX_WIDTH) : width
  const dropdownMaxWidth = Math.max(200, Math.min(316, sheetWidth - spacing.lg * 2))
  const dropdownMaxHeight = Math.max(160, Math.min(300, steadySheetHeight - 136))
  const inspectedTotal = (activeOverview?.totalActive ?? 0) + state.downloadCount
  const backendSelectorDisabled = state.backendFilters.length === 0
  const activeBackendLabel = state.selectedBackendOption?.label ?? strings.attention.filterAllPlatforms
  const activeBackendCount = state.selectedBackendOption?.count ?? state.displayItems.length + state.downloadCount

  return (
    <SheetModal
      visible={visible}
      onClose={onClose}
      onRequestClose={() => {
        if (openDropdown !== null) {
          setOpenDropdown(null)
          return
        }
        onClose()
      }}
      backdropStyle={styles.backdrop}
      sheetStyle={[
        styles.sheet,
        sheetAsDialog
          ? { height: steadySheetHeight, maxHeight: sheetMaxHeight, paddingHorizontal: 0, paddingTop: spacing.lg, paddingBottom: spacing.lg }
          : {
              height: steadySheetHeight,
              maxHeight: sheetMaxHeight,
              paddingLeft: insets.left,
              paddingRight: insets.right,
              paddingBottom: Math.max(spacing.xl, insets.bottom + spacing.sm),
            },
      ]}
    >
      <View style={styles.sheetHeader}>
        <View style={styles.titleColumn}>
          <Text style={styles.title} numberOfLines={1}>{strings.attention.title}</Text>
          {state.hostEntries.length === 0 && state.selectedDevice?.name ? (
            <Text style={styles.subtitle} numberOfLines={1}>{state.selectedDevice.name}</Text>
          ) : null}
        </View>
        <View style={styles.headerActions}>
          {state.hasUnread && (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={strings.attention.markAllRead}
              onPress={() => {
                setOpenDropdown(null)
                void state.ackAllUnread()
              }}
              hitSlop={6}
              style={({ pressed }) => [styles.markReadBtn, pressed && styles.pressed]}
            >
              <CheckCheck size={14} color={colors.muted} strokeWidth={2.1} />
              <Text style={styles.markReadText} numberOfLines={1}>{strings.attention.markAllRead}</Text>
            </Pressable>
          )}
          <IconButton
            label={strings.common.close}
            icon={X}
            onPress={() => {
              setOpenDropdown(null)
              onClose()
            }}
          />
        </View>
      </View>

      {state.hostEntries.length > 0 && inspectedHost !== undefined && (
        <AttentionInboxDropdownBar
          inspectedHost={inspectedHost}
          isConnectedHostView={isConnectedHostView}
          inspectedTotal={inspectedTotal}
          inspectedTone={inspectedTone}
          openDropdown={openDropdown}
          onToggleDropdown={target => setOpenDropdown(prev => (prev === target ? null : target))}
          selectedBackendOption={state.selectedBackendOption}
          backendSelectorDisabled={backendSelectorDisabled}
          activeBackendLabel={activeBackendLabel}
          activeBackendCount={activeBackendCount}
          colors={colors}
          scheme={scheme}
          styles={styles}
        />
      )}

      <View style={styles.bodyStage}>
        {isConnectedHostView && state.loading && !state.downloadCount && state.displayItems.length === 0 ? (
          <View style={styles.emptyState}>
            <ActivityIndicator size="small" color={colors.muted} />
          </View>
        ) : !isConnectedHostView && inspectedHost !== undefined ? (
          <ScrollView
            style={styles.scroll}
            contentContainerStyle={styles.scrollContent}
            showsVerticalScrollIndicator={false}
          >
            <AttentionHostBridgeCard
              host={inspectedHost}
              canSwitch={canSwitchToInspected}
              onSwitchHost={onSwitchHost ? device => onSwitchHost(device) : undefined}
              onOpenRemoteHosts={onOpenRemoteHosts}
              digestDescriptors={state.digestDescriptors}
              remoteHintKind={state.remoteHintKind}
              colors={colors}
              palette={palette}
              styles={styles}
            />
            <AttentionInboxSections
              sections={state.sections}
              disabled={!canSwitchToInspected}
              onPressItem={item => onSwitchHost?.(inspectedHost, item)}
              colors={colors}
              scheme={scheme}
              palette={palette}
              styles={styles}
            />
          </ScrollView>
        ) : state.sections.length === 0 ? (
          <View style={styles.emptyState}>
            <View style={styles.emptyIconWrap}>
              <Inbox size={24} color={colors.muted} strokeWidth={1.8} />
            </View>
            <Text style={styles.emptyTitle}>{strings.attention.emptyTitle}</Text>
            <Text style={styles.emptyBody}>{strings.attention.emptyBody}</Text>
          </View>
        ) : (
          <ScrollView
            style={styles.scroll}
            contentContainerStyle={styles.scrollContent}
            showsVerticalScrollIndicator={false}
          >
            <AttentionInboxSections
              sections={state.sections}
              onPressItem={onSelectItem}
              colors={colors}
              scheme={scheme}
              palette={palette}
              styles={styles}
            />
          </ScrollView>
        )}

        {openDropdown !== null && (
          <AttentionInboxDropdownOverlay
            openDropdown={openDropdown}
            onDismiss={() => setOpenDropdown(null)}
            dropdownMaxWidth={dropdownMaxWidth}
            dropdownMaxHeight={dropdownMaxHeight}
            hostEntries={state.hostEntries}
            inspectedHostId={inspectedHost?.deviceId}
            onSelectHost={deviceId => {
              state.setInspectedHostId(deviceId)
              state.setBackendFilter('all')
              setOpenDropdown(null)
            }}
            backendFilter={state.backendFilter}
            backendFilters={state.backendFilters}
            totalDisplayItems={state.displayItems.length}
            onSelectBackend={key => {
              state.setBackendFilter(key)
              setOpenDropdown(null)
            }}
            colors={colors}
            scheme={scheme}
            palette={palette}
            styles={styles}
          />
        )}
      </View>
    </SheetModal>
  )
}
