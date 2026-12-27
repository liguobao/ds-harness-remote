import { useEffect, useRef } from 'react'
import { ActivityIndicator, Animated, Easing, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native'
import { Bot, Clock, Download, Info, Laptop, Puzzle, RotateCcw, Settings, ShieldCheck, SlidersHorizontal, type LucideIcon } from 'lucide-react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { useUpdateCheck } from '../services/app-update'
import { openMembershipPlan } from '../services/membership'
import { useAppStore } from '../state/store'
import { easingCurve, resolveMotion } from '../ui/motion'
import { resolveTopInset, useResponsiveLayout } from '../ui/responsive'
import { resolveHomeActionsMenuLayout, type HomeActionsMenuAnchor } from '../ui/home-menu-geometry'
import { floatingShadow, radius, spacing, type } from '../ui/theme'
import { useTheme, type ThemeColors } from '../ui/theme-context'
import { useReduceMotion } from '../ui/use-reduce-motion'
import { useThemedStyles } from '../ui/use-themed-styles'
import { strings as zhCN } from '../locales/i18n'

export type { HomeActionsMenuAnchor }

export function HomeActionsMenu({ visible, anchor, onClose, onSettings, onAbout, onDevices, onRemoteHosts, onSwitchServer, onPlugins, pluginsDisabled = false, onAutomationTasks, agentPlatformLabel, onSelectAgentPlatform }: {
  anchor?: HomeActionsMenuAnchor
  visible: boolean
  onClose: () => void
  onSettings?: () => void
  onAbout: () => void
  onDevices?: () => void
  onRemoteHosts?: () => void
  onSwitchServer?: () => void
  onPlugins?: () => void
  pluginsDisabled?: boolean
  onAutomationTasks?: () => void
  agentPlatformLabel?: string
  onSelectAgentPlatform?: () => void
}) {
  const language = useAppStore(state => state.language)
  const insets = useSafeAreaInsets()
  const styles = useThemedStyles(createStyles)
  const { phase, progress, checkForUpdates } = useUpdateCheck()
  const { width: windowWidth, height: windowHeight, landscape, compactHeight } = useResponsiveLayout()
  const reduceMotion = useReduceMotion()
  const motion = resolveMotion('micro', reduceMotion)
  // The menu is anchored under the toolbar chip; growing from that corner
  // avoids a card that pops in from nowhere.
  const entrance = useRef(new Animated.Value(1)).current
  useEffect(() => {
    if (!visible) return
    entrance.setValue(0)
    const animation = Animated.timing(entrance, {
      toValue: 1,
      duration: motion.duration,
      easing: Easing.bezier(...easingCurve('expand')),
      useNativeDriver: true,
    })
    animation.start()
    return () => animation.stop()
  }, [visible, entrance, motion.duration])

  if (!visible) return null

  const shortWindow = landscape || compactHeight
  const menuLayout = resolveHomeActionsMenuLayout({
    anchor,
    windowWidth,
    windowHeight,
    insetsLeft: insets.left,
    insetsRight: insets.right,
    insetsBottom: insets.bottom,
    topInset: resolveTopInset(insets.top),
    shortWindow,
    preferredWidth: /^(zh|ja)-/.test(language) ? 210 : 224,
    edgeMargin: spacing.md,
    verticalGap: spacing.xs,
  })

  return (
    <View style={styles.homeMenuLayer} pointerEvents="box-none">
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={zhCN.common.close}
        onPress={onClose}
        pointerEvents="box-only"
        style={styles.homeMenuDismiss}
      />
      <Animated.View
        accessibilityRole="menu"
        pointerEvents="box-none"
        style={[styles.homeMenuCard, {
          ...(menuLayout.isAboveAnchor
            ? { left: menuLayout.left, bottom: menuLayout.bottom, transformOrigin: menuLayout.transformOrigin }
            : { right: menuLayout.right, top: menuLayout.top, transformOrigin: menuLayout.transformOrigin }),
          width: menuLayout.width,
          maxHeight: menuLayout.maxHeight,
          opacity: entrance,
          transform: [
            { scale: entrance.interpolate({ inputRange: [0, 1], outputRange: [reduceMotion ? 1 : 0.96, 1] }) },
            { translateY: entrance.interpolate({ inputRange: [0, 1], outputRange: [menuLayout.isAboveAnchor ? motion.translate : -motion.translate, 0] }) },
          ],
        }]}
      >
        <ScrollView style={styles.homeMenuScroll} bounces={false} showsVerticalScrollIndicator={false} nestedScrollEnabled>
          {onSelectAgentPlatform !== undefined && (
            <HomeMenuRow
              icon={Bot}
              label={zhCN.sessions.agentPlatform}
              subtitle={agentPlatformLabel}
              onPress={onSelectAgentPlatform}
            />
          )}
          {onPlugins !== undefined && (
            <HomeMenuRow
              icon={Puzzle}
              label={zhCN.plugins.nav}
              subtitle={pluginsDisabled ? zhCN.plugins.connectHostFirst : undefined}
              disabled={pluginsDisabled}
              onPress={onPlugins}
            />
          )}
          {onAutomationTasks !== undefined && (
            <HomeMenuRow icon={Clock} label={zhCN.automation.nav} onPress={onAutomationTasks} />
          )}
          {(onSelectAgentPlatform !== undefined || onPlugins !== undefined || onAutomationTasks !== undefined) && (
            <View style={styles.homeMenuDivider} />
          )}
          {onDevices !== undefined && (
            <HomeMenuRow icon={Laptop} label={zhCN.devices.myDevices} onPress={onDevices} />
          )}
          {onRemoteHosts !== undefined && (
            <HomeMenuRow icon={SlidersHorizontal} label={zhCN.remoteHosts.title} onPress={onRemoteHosts} />
          )}
          {onSwitchServer !== undefined && <HomeMenuRow icon={RotateCcw} label={zhCN.setup.switchServer} onPress={onSwitchServer} />}
          <HomeMenuRow icon={ShieldCheck} label={zhCN.settings.membership.plan} onPress={() => {
            onClose()
            void openMembershipPlan()
          }} />
          {onSettings !== undefined && (
            <HomeMenuRow icon={Settings} label={zhCN.settings.title} onPress={onSettings} />
          )}
          <HomeMenuRow icon={Info} label={zhCN.settings.about} onPress={onAbout} />
          <HomeMenuRow
            icon={Download}
            label={zhCN.settings.checkUpdates}
            subtitle={phase === 'checking'
              ? zhCN.settings.checkingUpdates
              : phase === 'downloading'
                ? progress === null ? zhCN.settings.downloadingUpdate : `${zhCN.settings.downloadingUpdate} ${progress}%`
                : undefined}
            onPress={() => void checkForUpdates()}
            disabled={phase !== 'idle'}
            busy={phase !== 'idle'}
            last
          />
        </ScrollView>
      </Animated.View>
    </View>
  )
}

function HomeMenuRow({ icon: Icon, label, subtitle, onPress, disabled = false, busy = false, last = false }: {
  icon: LucideIcon
  label: string
  subtitle?: string
  onPress: () => void
  disabled?: boolean
  busy?: boolean
  last?: boolean
}) {
  const { colors } = useTheme()
  const styles = useThemedStyles(createStyles)
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={subtitle !== undefined ? `${label} · ${subtitle}` : label}
      accessibilityState={{ disabled, busy }}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => [
        styles.homeMenuRow,
        !last && styles.homeMenuRowBorder,
        pressed && !disabled && styles.homeMenuRowPressed,
        disabled && styles.homeMenuRowDisabled,
      ]}
    >
      <View style={styles.homeMenuRowIcon}><Icon size={20} color={disabled ? colors.muted : colors.ink} strokeWidth={1.8} /></View>
      <View style={styles.homeMenuRowCopy}>
        <Text style={[styles.homeMenuRowLabel, disabled && styles.homeMenuRowLabelDisabled]}>{label}</Text>
        {subtitle !== undefined && <Text style={styles.homeMenuRowSubtitle}>{subtitle}</Text>}
      </View>
      {busy
        ? <ActivityIndicator size="small" color={colors.muted} />
        : null}
    </Pressable>
  )
}

function createStyles(colors: ThemeColors) {
  return StyleSheet.create({
    homeMenuLayer: { position: 'absolute', top: 0, right: 0, bottom: 0, left: 0, zIndex: 20 },
    homeMenuDismiss: { position: 'absolute', top: 0, right: 0, bottom: 0, left: 0, backgroundColor: colors.menuDismiss },
    homeMenuCard: { position: 'absolute', paddingHorizontal: spacing.xs, paddingVertical: spacing.xs, borderRadius: radius.xl, backgroundColor: colors.surface, borderWidth: colors.outlineWidth > 0 ? colors.outlineWidth : StyleSheet.hairlineWidth, borderColor: colors.outlineWidth > 0 ? colors.outline : colors.separator, zIndex: 1, ...floatingShadow(colors, 'high') },
    // flexGrow 0 keeps the card content-sized in portrait; flexShrink lets the
    // capped landscape card scroll instead of clipping its last row.
    homeMenuScroll: { flexGrow: 0, flexShrink: 1 },
    homeMenuDivider: { height: StyleSheet.hairlineWidth, backgroundColor: colors.separator, marginVertical: spacing.xxs, marginHorizontal: spacing.sm },
    homeMenuRow: { minHeight: 52, paddingHorizontal: spacing.sm, flexDirection: 'row', alignItems: 'center', gap: spacing.md, borderRadius: radius.lg },
    homeMenuRowBorder: {},
    homeMenuRowPressed: { backgroundColor: colors.surfaceStrong },
    homeMenuRowDisabled: { opacity: colors.outlineWidth > 0 ? 0.85 : 0.6 },
    homeMenuRowIcon: { width: 24, alignItems: 'center', justifyContent: 'center' },
    homeMenuRowCopy: { flex: 1 },
    homeMenuRowLabel: { ...type.body, color: colors.ink },
    homeMenuRowLabelDisabled: { color: colors.muted },
    homeMenuRowSubtitle: { ...type.caption, color: colors.muted, marginTop: 1 },
  })
}
