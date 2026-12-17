import React, { memo, useEffect, useRef, useState } from 'react'
import {
  Animated,
  Easing,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  View,
} from 'react-native'
import Svg, { Circle, Path, Rect } from 'react-native-svg'
import { ChevronDown, ChevronUp, X } from 'lucide-react-native'
import { radius, spacing, type as typography, type ThemeColors } from '../../ui/theme'
import { useTheme } from '../../ui/theme-context'
import { useThemedStyles } from '../../ui/use-themed-styles'

export type ActivityGlyphVisual = 'completed' | 'running' | 'warning-spin' | 'failed' | 'killed' | 'idle'

/** Shared animated/static status glyph used by tasks, subagents, team members and background jobs. */
export const ActivityStatusGlyph = memo(function ActivityStatusGlyph({
  visual,
  colors,
  size = 16,
  testID,
}: {
  visual: ActivityGlyphVisual
  colors: ThemeColors
  size?: number
  testID?: string
}) {
  const spinAnim = useRef(new Animated.Value(0)).current
  const isSpinning = visual === 'running' || visual === 'warning-spin'

  useEffect(() => {
    if (!isSpinning) return
    const animation = Animated.loop(
      Animated.timing(spinAnim, {
        toValue: 1,
        duration: visual === 'warning-spin' ? 2000 : 1500,
        easing: Easing.linear,
        useNativeDriver: Platform.OS !== 'web',
        isInteraction: false,
      }),
    )
    animation.start()
    return () => animation.stop()
  }, [isSpinning, visual, spinAnim])

  const boxStyle = { width: size, height: size, alignItems: 'center' as const, justifyContent: 'center' as const }

  if (visual === 'completed') {
    return (
      <View style={boxStyle} testID={testID}>
        <Svg width={size} height={size} viewBox="0 0 16 16" fill="none">
          <Circle cx="8" cy="8" r="7" fill={colors.success} />
          <Path
            d="M4.5 8.2L6.8 10.5L11.5 5.5"
            stroke={colors.onSuccess ?? colors.white}
            strokeWidth={1.6}
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </Svg>
      </View>
    )
  }

  if (isSpinning) {
    const spin = spinAnim.interpolate({ inputRange: [0, 1], outputRange: ['0deg', '360deg'] })
    const isWarn = visual === 'warning-spin'
    // Running borrows the mid accent stop used for active progress fills so
    // the live state is the same accent stop everywhere it appears.
    const stroke = isWarn ? colors.warning : (colors.progressActive ?? colors.primary)
    return (
      <Animated.View style={[boxStyle, { transform: [{ rotate: spin }] }]} testID={testID}>
        <Svg width={size} height={size} viewBox="0 0 16 16" fill="none">
          <Circle cx="8" cy="8" r="6" stroke={stroke} strokeWidth={1.8} opacity={isWarn ? 0.3 : 0.25} />
          <Circle
            cx="8"
            cy="8"
            r="6"
            stroke={stroke}
            strokeWidth={1.8}
            strokeDasharray={isWarn ? '8 24' : '10 30'}
            strokeLinecap="round"
          />
        </Svg>
      </Animated.View>
    )
  }

  if (visual === 'killed') {
    return (
      <View style={boxStyle} testID={testID}>
        <Svg width={size} height={size} viewBox="0 0 16 16" fill="none">
          <Circle cx="8" cy="8" r="7" fill={colors.muted} />
          <Rect x="5" y="5" width="6" height="6" rx="1" fill={colors.background} />
        </Svg>
      </View>
    )
  }

  if (visual === 'failed') {
    return (
      <View style={boxStyle} testID={testID}>
        <Svg width={size} height={size} viewBox="0 0 16 16" fill="none">
          <Circle cx="8" cy="8" r="7" fill={colors.danger} />
          <Path
            d="M5.5 5.5L10.5 10.5M10.5 5.5L5.5 10.5"
            stroke={colors.onDanger ?? colors.white}
            strokeWidth={1.6}
            strokeLinecap="round"
          />
        </Svg>
      </View>
    )
  }

  return (
    <View style={boxStyle} testID={testID}>
      <Svg width={size} height={size} viewBox="0 0 16 16" fill="none">
        <Circle cx="8" cy="8" r="6" stroke={colors.muted} strokeWidth={1.5} fill="none" />
      </Svg>
    </View>
  )
})

/** Shared collapsible activity card shell for checklist, subagents, team and background jobs. */
export const CollapsibleActivityCard = memo(function CollapsibleActivityCard({
  testID,
  leadIcon,
  title,
  progressText,
  progressAccessory,
  headerTrailingExtra,
  expanded,
  defaultExpanded = false,
  onToggle,
  onClose,
  children,
}: {
  testID: string
  leadIcon: React.ReactNode
  title: string
  progressText: string
  progressAccessory?: React.ReactNode
  headerTrailingExtra?: React.ReactNode
  expanded?: boolean
  defaultExpanded?: boolean
  onToggle?: () => void
  onClose?: () => void
  children: React.ReactNode
}) {
  const { colors } = useTheme()
  const styles = useThemedStyles(createActivityCardShellStyles)
  const [internalOpen, setInternalOpen] = useState(defaultExpanded)
  const isControlled = expanded !== undefined
  const isOpen = isControlled ? expanded : internalOpen

  const handleToggle = () => {
    if (!isControlled) setInternalOpen(prev => !prev)
    onToggle?.()
  }

  const chevronNode = (
    <View style={styles.chevron}>
      {onClose ? (
        <X size={16} color={colors.muted} />
      ) : isOpen ? (
        <ChevronUp size={16} color={colors.muted} />
      ) : (
        <ChevronDown size={16} color={colors.muted} />
      )}
    </View>
  )

  return (
    <View style={styles.card} testID={testID}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${title} · ${progressText}`}
        accessibilityState={{ expanded: isOpen }}
        onPress={onClose ?? handleToggle}
        style={({ pressed }) => [styles.header, pressed && styles.pressed]}
        testID={`${testID}-header`}
      >
        <View style={styles.leadIcon}>{leadIcon}</View>
        <Text style={styles.title} numberOfLines={1}>{title}</Text>
        <View style={styles.progressContainer}>
          <Text style={styles.progress} testID={`${testID}-progress`}>{progressText}</Text>
          {progressAccessory}
        </View>
        {headerTrailingExtra ? (
          <View style={styles.headerTrailing}>
            {headerTrailingExtra}
            {chevronNode}
          </View>
        ) : chevronNode}
      </Pressable>
      {isOpen && (
        <View style={styles.contentWrap} testID={`${testID}-content`}>
          <View style={styles.divider} />
          {children}
        </View>
      )}
    </View>
  )
})

const createActivityCardShellStyles = (colors: ThemeColors) =>
  StyleSheet.create({
    card: {
      borderRadius: radius.xl,
      backgroundColor: colors.card,
      borderWidth: 1,
      borderColor: colors.outlineWidth > 0 ? colors.outline : colors.border,
      overflow: 'hidden',
    },
    header: {
      minHeight: 44,
      paddingHorizontal: spacing.sm,
      paddingVertical: spacing.xs,
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.xs,
    },
    pressed: { backgroundColor: colors.surfaceStrong },
    leadIcon: { width: 20, height: 20, alignItems: 'center', justifyContent: 'center' },
    title: { ...typography.smallStrong, color: colors.ink, flexShrink: 1 },
    progressContainer: {
      flex: 1,
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.xs,
      paddingLeft: spacing.xxs,
    },
    progress: { ...typography.small, color: colors.muted, fontVariant: ['tabular-nums'] },
    headerTrailing: { flexDirection: 'row', alignItems: 'center', gap: spacing.xs },
    chevron: { width: 20, height: 20, alignItems: 'center', justifyContent: 'center' },
    contentWrap: { paddingBottom: spacing.xs },
    divider: {
      height: StyleSheet.hairlineWidth,
      backgroundColor: colors.separator,
      marginHorizontal: spacing.sm,
      marginBottom: spacing.xs,
    },
  })
