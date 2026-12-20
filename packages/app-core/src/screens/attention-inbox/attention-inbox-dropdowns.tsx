import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native'
import { Bot, Check, ChevronDown, ChevronUp } from 'lucide-react-native'
import type { AttentionBackendFilterOption } from '../../lib/attention-backend'
import { strings } from '../../locales/i18n'
import type { RemoteDevice } from '../../types'
import type { ColorScheme, ThemeColors } from '../../ui/theme'
import { BackendGlyphBadge } from './attention-inbox-sections'
import type { AttentionHostEntry } from './model'
import type { AttentionInboxStyles } from './styles'
import {
  hostToneFromOverview,
  type AttentionSurfacePalette,
  type HostTone,
} from './theme'
import type { AttentionInboxDropdown } from './use-attention-inbox-state'

export function AttentionInboxDropdownBar({
  inspectedHost,
  isConnectedHostView,
  inspectedTotal,
  inspectedTone,
  openDropdown,
  onToggleDropdown,
  selectedBackendOption,
  backendSelectorDisabled,
  activeBackendLabel,
  activeBackendCount,
  colors,
  scheme,
  styles,
}: {
  inspectedHost: RemoteDevice
  isConnectedHostView: boolean
  inspectedTotal: number
  inspectedTone: HostTone | undefined
  openDropdown: AttentionInboxDropdown
  onToggleDropdown: (target: 'host' | 'backend') => void
  selectedBackendOption: AttentionBackendFilterOption | undefined
  backendSelectorDisabled: boolean
  activeBackendLabel: string
  activeBackendCount: number
  colors: ThemeColors
  scheme: ColorScheme
  styles: AttentionInboxStyles
}) {
  return (
    <View style={styles.dropdownBar}>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: openDropdown === 'host' }}
        accessibilityLabel={[
          inspectedHost.name,
          isConnectedHostView ? strings.attention.hostCurrent : undefined,
          inspectedTotal > 0 ? String(inspectedTotal) : undefined,
        ].filter(Boolean).join(', ')}
        onPress={() => onToggleDropdown('host')}
        style={({ pressed }) => [
          styles.dropdownTrigger,
          styles.dropdownTriggerHost,
          openDropdown === 'host' && styles.dropdownTriggerOpen,
          pressed && styles.pressed,
        ]}
      >
        <View style={[styles.dropdownDot, { backgroundColor: inspectedTone?.dotColor ?? colors.muted }]} />
        <Text style={[styles.dropdownTriggerText, styles.dropdownTriggerTextActive]} numberOfLines={1}>
          {inspectedHost.name}
        </Text>
        {inspectedTotal > 0 && inspectedTone !== undefined && (
          <View
            style={[
              styles.dropdownCountBadge,
              { backgroundColor: inspectedTone.pillBg, borderColor: inspectedTone.pillBorder },
            ]}
          >
            <Text style={[styles.dropdownCountText, { color: inspectedTone.pillText }]}>
              {inspectedTotal > 99 ? '99+' : inspectedTotal}
            </Text>
          </View>
        )}
        {openDropdown === 'host'
          ? <ChevronUp size={14} color={colors.ink} strokeWidth={2.2} />
          : <ChevronDown size={14} color={colors.muted} strokeWidth={2.1} />}
      </Pressable>

      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: openDropdown === 'backend', disabled: backendSelectorDisabled }}
        accessibilityLabel={
          activeBackendCount > 0
            ? `${strings.sessions.agentPlatform}, ${activeBackendLabel}, ${activeBackendCount}`
            : `${strings.sessions.agentPlatform}, ${activeBackendLabel}`
        }
        disabled={backendSelectorDisabled}
        onPress={() => onToggleDropdown('backend')}
        style={({ pressed }) => [
          styles.dropdownTrigger,
          openDropdown === 'backend' && styles.dropdownTriggerOpen,
          backendSelectorDisabled && styles.dropdownTriggerDisabled,
          pressed && !backendSelectorDisabled && styles.pressed,
        ]}
      >
        {selectedBackendOption !== undefined ? (
          <BackendGlyphBadge
            accent={scheme === 'dark' ? selectedBackendOption.accentDark : selectedBackendOption.accentLight}
            shortBadge={selectedBackendOption.shortBadge}
            styles={styles}
          />
        ) : (
          <View style={styles.platformAllGlyph}>
            <Bot size={12.5} color={backendSelectorDisabled ? colors.muted : colors.ink} strokeWidth={2} />
          </View>
        )}
        <Text
          style={[
            styles.dropdownTriggerText,
            !backendSelectorDisabled && styles.dropdownTriggerTextActive,
          ]}
          numberOfLines={1}
        >
          {activeBackendLabel}
        </Text>
        {activeBackendCount > 0 && (
          <View style={styles.dropdownNeutralCountBadge}>
            <Text style={styles.dropdownNeutralCountText}>
              {activeBackendCount > 99 ? '99+' : activeBackendCount}
            </Text>
          </View>
        )}
        {openDropdown === 'backend'
          ? <ChevronUp size={14} color={colors.ink} strokeWidth={2.2} />
          : <ChevronDown size={14} color={colors.muted} strokeWidth={2.1} />}
      </Pressable>
    </View>
  )
}

export function AttentionInboxDropdownOverlay({
  openDropdown,
  onDismiss,
  dropdownMaxWidth,
  dropdownMaxHeight,
  hostEntries,
  inspectedHostId,
  onSelectHost,
  backendFilter,
  backendFilters,
  totalDisplayItems,
  onSelectBackend,
  colors,
  scheme,
  palette,
  styles,
}: {
  openDropdown: 'host' | 'backend'
  onDismiss: () => void
  dropdownMaxWidth: number
  dropdownMaxHeight: number
  hostEntries: readonly AttentionHostEntry[]
  inspectedHostId: string | undefined
  onSelectHost: (deviceId: string) => void
  backendFilter: string
  backendFilters: readonly AttentionBackendFilterOption[]
  totalDisplayItems: number
  onSelectBackend: (key: string) => void
  colors: ThemeColors
  scheme: ColorScheme
  palette: AttentionSurfacePalette
  styles: AttentionInboxStyles
}) {
  return (
    <View style={styles.dropdownOverlay} collapsable={false}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={strings.common.close}
        onPress={onDismiss}
        style={[
          StyleSheet.absoluteFill,
          { backgroundColor: colors.menuDismiss },
        ]}
      />
      <View
        style={[
          styles.dropdownMenuCard,
          openDropdown === 'host' ? styles.dropdownMenuLeft : styles.dropdownMenuRight,
          { maxWidth: dropdownMaxWidth },
        ]}
      >
        <ScrollView
          style={{ maxHeight: dropdownMaxHeight }}
          showsVerticalScrollIndicator={false}
          nestedScrollEnabled
          keyboardShouldPersistTaps="handled"
        >
          {openDropdown === 'host' ? (
            hostEntries.map((entry, index) => {
              const selected = entry.device.deviceId === inspectedHostId
              const tone = hostToneFromOverview(entry.overview, entry.device.online, colors, palette)
              const total = entry.overview.totalActive
              const statusDetail = entry.overview.isConnectedHost
                ? undefined
                : !entry.device.trusted
                  ? strings.attention.hostUntrusted
                  : !entry.device.online
                    ? strings.attention.hostOffline
                    : strings.attention.hostOnlineDigest
              return (
                <Pressable
                  key={entry.device.deviceId}
                  accessibilityRole="menuitem"
                  accessibilityState={{ selected }}
                  accessibilityLabel={[
                    entry.device.name,
                    entry.overview.isConnectedHost ? strings.attention.hostCurrent : statusDetail,
                    total > 0 ? String(total) : undefined,
                  ].filter(Boolean).join(', ')}
                  onPress={() => onSelectHost(entry.device.deviceId)}
                  style={({ pressed }) => [
                    styles.dropdownOptionRow,
                    index > 0 && styles.dropdownOptionBorder,
                    selected && styles.dropdownOptionSelected,
                    pressed && styles.pressed,
                  ]}
                >
                  <View style={[styles.dropdownMenuDot, { backgroundColor: tone.dotColor }]} />
                  <View style={styles.dropdownOptionTextCol}>
                    <View style={styles.dropdownOptionTitleRow}>
                      <Text
                        style={[styles.dropdownOptionTitle, selected && styles.dropdownOptionTitleSelected]}
                        numberOfLines={1}
                      >
                        {entry.device.name}
                      </Text>
                      {entry.overview.isConnectedHost && (
                        <View style={styles.dropdownCurrentBadge}>
                          <Text style={styles.dropdownCurrentBadgeText} numberOfLines={1}>
                            {strings.attention.hostCurrent}
                          </Text>
                        </View>
                      )}
                    </View>
                    {statusDetail !== undefined && (
                      <Text style={styles.dropdownOptionDetail} numberOfLines={1}>
                        {statusDetail}
                      </Text>
                    )}
                  </View>
                  {total > 0 && (
                    <View
                      style={[
                        styles.dropdownCountBadge,
                        { backgroundColor: tone.pillBg, borderColor: tone.pillBorder },
                      ]}
                    >
                      <Text style={[styles.dropdownCountText, { color: tone.pillText }]}>
                        {total > 99 ? '99+' : total}
                      </Text>
                    </View>
                  )}
                  <View style={styles.dropdownCheckSlot}>
                    {selected && <Check size={16} color={colors.primary} strokeWidth={2.3} />}
                  </View>
                </Pressable>
              )
            })
          ) : (
            <>
              <Pressable
                accessibilityRole="menuitem"
                accessibilityState={{ selected: backendFilter === 'all' }}
                accessibilityLabel={`${strings.attention.filterAllPlatforms}, ${totalDisplayItems}`}
                onPress={() => onSelectBackend('all')}
                style={({ pressed }) => [
                  styles.dropdownOptionRow,
                  backendFilter === 'all' && styles.dropdownOptionSelected,
                  pressed && styles.pressed,
                ]}
              >
                <View style={styles.platformAllGlyphMd}>
                  <Bot size={13.5} color={backendFilter === 'all' ? colors.primary : colors.ink} strokeWidth={2} />
                </View>
                <View style={styles.dropdownOptionTextCol}>
                  <Text
                    style={[
                      styles.dropdownOptionTitle,
                      backendFilter === 'all' && styles.dropdownOptionTitleSelected,
                    ]}
                    numberOfLines={1}
                  >
                    {strings.attention.filterAllPlatforms}
                  </Text>
                </View>
                <View style={styles.dropdownNeutralCountBadge}>
                  <Text style={styles.dropdownNeutralCountText}>
                    {totalDisplayItems > 99 ? '99+' : totalDisplayItems}
                  </Text>
                </View>
                <View style={styles.dropdownCheckSlot}>
                  {backendFilter === 'all' && <Check size={16} color={colors.primary} strokeWidth={2.3} />}
                </View>
              </Pressable>
              {backendFilters.map(option => {
                const selected = backendFilter === option.key
                const accent = scheme === 'dark' ? option.accentDark : option.accentLight
                return (
                  <Pressable
                    key={option.key}
                    accessibilityRole="menuitem"
                    accessibilityState={{ selected }}
                    accessibilityLabel={`${option.label}, ${option.count}`}
                    onPress={() => onSelectBackend(option.key)}
                    style={({ pressed }) => [
                      styles.dropdownOptionRow,
                      styles.dropdownOptionBorder,
                      selected && styles.dropdownOptionSelected,
                      pressed && styles.pressed,
                    ]}
                  >
                    <BackendGlyphBadge
                      accent={accent}
                      shortBadge={option.shortBadge}
                      size="md"
                      styles={styles}
                    />
                    <View style={styles.dropdownOptionTextCol}>
                      <Text
                        style={[styles.dropdownOptionTitle, selected && styles.dropdownOptionTitleSelected]}
                        numberOfLines={1}
                      >
                        {option.label}
                      </Text>
                    </View>
                    <View style={styles.dropdownNeutralCountBadge}>
                      <Text style={styles.dropdownNeutralCountText}>
                        {option.count > 99 ? '99+' : option.count}
                      </Text>
                    </View>
                    <View style={styles.dropdownCheckSlot}>
                      {selected && <Check size={16} color={colors.primary} strokeWidth={2.3} />}
                    </View>
                  </Pressable>
                )
              })}
            </>
          )}
        </ScrollView>
      </View>
    </View>
  )
}
