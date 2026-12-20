import { Animated, Pressable, StyleSheet, Text, View } from 'react-native'
import { Check } from 'lucide-react-native'
import { strings } from '../../locales/i18n'
import type { SessionFilterMode, SessionGroupBy, SessionOrderBy } from '../../services/storage'
import type { ThemeColors } from '../../ui/theme-context'
import type { DrawerStyles } from './types'

export interface ViewConfigPopoverProps {
  visible: boolean
  popoverTop: number
  popoverRight: number
  configMotion: Animated.Value
  groupBy: SessionGroupBy
  orderBy: SessionOrderBy
  filterMode: SessionFilterMode
  colors: ThemeColors
  styles: DrawerStyles
  onSelectGroupBy: (next: SessionGroupBy) => void
  onSelectOrderBy: (next: SessionOrderBy) => void
  onSelectFilterMode: (next: SessionFilterMode) => void
  onClose: () => void
}

export function ViewConfigPopover({
  visible,
  popoverTop,
  popoverRight,
  configMotion,
  groupBy,
  orderBy,
  filterMode,
  colors,
  styles,
  onSelectGroupBy,
  onSelectOrderBy,
  onSelectFilterMode,
  onClose,
}: ViewConfigPopoverProps) {
  if (!visible) return null

  return (
    <View style={styles.popoverLayer} pointerEvents="box-none">
      {/* 全屏透明遮罩：点击关闭浮窗，不会穿透到下层 */}
      <Pressable
        style={StyleSheet.absoluteFill}
        accessibilityRole="button"
        accessibilityLabel={strings.common.close}
        onPress={onClose}
      />
      {/* 浮窗内容：位于遮罩之上，点击不会穿透 */}
      <Animated.View
        style={[
          styles.configPopover,
          { top: popoverTop, right: popoverRight },
          {
            opacity: configMotion,
            transform: [{ translateY: configMotion.interpolate({ inputRange: [0, 1], outputRange: [-6, 0] }) }],
          },
        ]}
      >
        <Text style={styles.modalSectionLabel}>{strings.sessions.groupBy}</Text>
        <Pressable style={styles.modalItem} onPress={() => { onSelectGroupBy('workspace'); onClose() }}>
          <Text style={styles.modalItemText}>{strings.sessions.groupByWorkspace}</Text>
          {groupBy === 'workspace' && <Check size={16} color={colors.primary} strokeWidth={2.2} />}
        </Pressable>
        <Pressable style={styles.modalItem} onPress={() => { onSelectGroupBy('workspace-tree'); onClose() }}>
          <Text style={styles.modalItemText}>{strings.sessions.groupByWorkspaceTree}</Text>
          {groupBy === 'workspace-tree' && <Check size={16} color={colors.primary} strokeWidth={2.2} />}
        </Pressable>
        <Pressable style={styles.modalItem} onPress={() => { onSelectGroupBy('list'); onClose() }}>
          <Text style={styles.modalItemText}>{strings.sessions.groupByList}</Text>
          {groupBy === 'list' && <Check size={16} color={colors.primary} strokeWidth={2.2} />}
        </Pressable>

        <View style={styles.modalDivider} />

        <Text style={styles.modalSectionLabel}>{strings.sessions.orderBy}</Text>
        <Pressable style={styles.modalItem} onPress={() => { onSelectOrderBy('manual'); onClose() }}>
          <Text style={styles.modalItemText}>{strings.sessions.orderManual}</Text>
          {orderBy === 'manual' && <Check size={16} color={colors.primary} strokeWidth={2.2} />}
        </Pressable>
        <Pressable style={styles.modalItem} onPress={() => { onSelectOrderBy('updated'); onClose() }}>
          <Text style={styles.modalItemText}>{strings.sessions.orderUpdated}</Text>
          {orderBy === 'updated' && <Check size={16} color={colors.primary} strokeWidth={2.2} />}
        </Pressable>
        <Pressable style={styles.modalItem} onPress={() => { onSelectOrderBy('windowNumber'); onClose() }}>
          <Text style={styles.modalItemText}>{strings.sessions.orderWindowNumber}</Text>
          {orderBy === 'windowNumber' && <Check size={16} color={colors.primary} strokeWidth={2.2} />}
        </Pressable>

        <View style={styles.modalDivider} />

        <Text style={styles.modalSectionLabel}>{strings.sessions.filterSessions}</Text>
        <Pressable style={styles.modalItem} onPress={() => { onSelectFilterMode('hideArchived'); onClose() }}>
          <Text style={styles.modalItemText}>{strings.sessions.filterHideArchived}</Text>
          {filterMode === 'hideArchived' && <Check size={16} color={colors.primary} strokeWidth={2.2} />}
        </Pressable>
        <Pressable style={styles.modalItem} onPress={() => { onSelectFilterMode('all'); onClose() }}>
          <Text style={styles.modalItemText}>{strings.sessions.filterAll}</Text>
          {filterMode === 'all' && <Check size={16} color={colors.primary} strokeWidth={2.2} />}
        </Pressable>
        <Pressable style={styles.modalItem} onPress={() => { onSelectFilterMode('archivedOnly'); onClose() }}>
          <Text style={styles.modalItemText}>{strings.sessions.filterArchivedOnly}</Text>
          {filterMode === 'archivedOnly' && <Check size={16} color={colors.primary} strokeWidth={2.2} />}
        </Pressable>
      </Animated.View>
    </View>
  )
}
