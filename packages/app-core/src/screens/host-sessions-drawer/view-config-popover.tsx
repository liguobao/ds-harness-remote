import { Animated, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native'
import { RotateCcw } from 'lucide-react-native'
import { strings } from '../../locales/i18n'
import type { SessionFilterMode, SessionGroupBy, SessionOrderBy } from '../../services/storage'
import type { ThemeColors } from '../../ui/theme-context'
import type { DrawerStyles } from './types'

interface SegmentOption<T extends string> {
  value: T
  label: string
  accessibilityLabel: string
}

function PopoverSegmentedControl<T extends string>({
  label,
  value,
  options,
  styles,
  onChange,
}: {
  label: string
  value: T
  options: readonly SegmentOption<T>[]
  styles: DrawerStyles
  onChange: (next: T) => void
}) {
  return (
    <View style={styles.popoverSegBlock}>
      <Text style={styles.popoverSegLabel}>{label}</Text>
      <View style={styles.popoverSegTrack} accessibilityRole="radiogroup" accessibilityLabel={label}>
        {options.map(option => {
          const active = option.value === value
          return (
            <Pressable
              key={option.value}
              accessibilityRole="radio"
              accessibilityLabel={option.accessibilityLabel}
              accessibilityState={{ checked: active }}
              hitSlop={{ top: 3, bottom: 3, left: 0, right: 0 }}
              onPress={() => onChange(option.value)}
              style={({ pressed }) => [
                styles.popoverSegBtn,
                active && styles.popoverSegBtnActive,
                pressed && !active && styles.pressedFade,
              ]}
            >
              <Text
                numberOfLines={1}
                ellipsizeMode="tail"
                style={[styles.popoverSegText, active && styles.popoverSegTextActive]}
              >
                {option.label}
              </Text>
            </Pressable>
          )
        })}
      </View>
    </View>
  )
}

export interface ViewConfigPopoverProps {
  visible: boolean
  popoverTop: number
  popoverRight: number
  popoverWidth: number
  maxHeight: number
  configMotion: Animated.Value
  groupBy: SessionGroupBy
  orderBy: SessionOrderBy
  filterMode: SessionFilterMode
  colors: ThemeColors
  styles: DrawerStyles
  onSelectGroupBy: (next: SessionGroupBy) => void
  onSelectOrderBy: (next: SessionOrderBy) => void
  onSelectFilterMode: (next: SessionFilterMode) => void
  onResetDefaults?: () => void
  onClose: () => void
}

export function ViewConfigPopover({
  visible,
  popoverTop,
  popoverRight,
  popoverWidth,
  maxHeight,
  configMotion,
  groupBy,
  orderBy,
  filterMode,
  colors,
  styles,
  onSelectGroupBy,
  onSelectOrderBy,
  onSelectFilterMode,
  onResetDefaults,
  onClose,
}: ViewConfigPopoverProps) {
  if (!visible) return null

  const hasCustomView = groupBy !== 'workspace' || orderBy !== 'updated' || filterMode !== 'hideArchived'

  const groupOptions: SegmentOption<SessionGroupBy>[] = [
    { value: 'workspace', label: strings.sessions.groupByWorkspaceShort, accessibilityLabel: strings.sessions.groupByWorkspace },
    { value: 'workspace-tree', label: strings.sessions.groupByWorkspaceTreeShort, accessibilityLabel: strings.sessions.groupByWorkspaceTree },
    { value: 'list', label: strings.sessions.groupByListShort, accessibilityLabel: strings.sessions.groupByList },
  ]
  const orderOptions: SegmentOption<SessionOrderBy>[] = [
    { value: 'manual', label: strings.sessions.orderManualShort, accessibilityLabel: strings.sessions.orderManual },
    { value: 'updated', label: strings.sessions.orderUpdatedShort, accessibilityLabel: strings.sessions.orderUpdated },
  ]
  const filterOptions: SegmentOption<SessionFilterMode>[] = [
    { value: 'hideArchived', label: strings.sessions.filterHideArchivedShort, accessibilityLabel: strings.sessions.filterHideArchived },
    { value: 'all', label: strings.sessions.filterAllShort, accessibilityLabel: strings.sessions.filterAll },
    { value: 'archivedOnly', label: strings.sessions.filterArchivedOnlyShort, accessibilityLabel: strings.sessions.filterArchivedOnly },
  ]

  return (
    <View style={styles.popoverLayer} pointerEvents="box-none">
      <Pressable
        style={StyleSheet.absoluteFill}
        accessibilityRole="button"
        accessibilityLabel={strings.common.close}
        onPress={onClose}
      />
      <Animated.View
        accessibilityViewIsModal
        accessibilityLabel={strings.sessions.viewOptions}
        style={[
          styles.configPopover,
          { top: popoverTop, right: popoverRight, width: popoverWidth, maxHeight },
          {
            opacity: configMotion,
            transform: [{ translateY: configMotion.interpolate({ inputRange: [0, 1], outputRange: [-6, 0] }) }],
          },
        ]}
      >
        <ScrollView bounces={false} showsVerticalScrollIndicator={false} nestedScrollEnabled>
          <View style={styles.popoverSegStack}>
            <PopoverSegmentedControl
              label={strings.sessions.groupBy}
              value={groupBy}
              options={groupOptions}
              styles={styles}
              onChange={onSelectGroupBy}
            />
            <PopoverSegmentedControl
              label={strings.sessions.orderBy}
              value={orderBy}
              options={orderOptions}
              styles={styles}
              onChange={onSelectOrderBy}
            />
            <PopoverSegmentedControl
              label={strings.sessions.filterSessions}
              value={filterMode}
              options={filterOptions}
              styles={styles}
              onChange={onSelectFilterMode}
            />
          </View>

          {hasCustomView && onResetDefaults !== undefined && (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={strings.plugins.reset}
              onPress={onResetDefaults}
              style={({ pressed }) => [styles.popoverResetBtn, pressed && styles.pressedBg]}
            >
              <RotateCcw size={14} color={colors.muted} strokeWidth={2} />
              <Text style={styles.popoverResetText} numberOfLines={1}>
                {strings.plugins.reset}
              </Text>
            </Pressable>
          )}
        </ScrollView>
      </Animated.View>
    </View>
  )
}
