import { memo, useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import {
  Animated,
  Easing,
  Pressable,
  StyleSheet,
  View,
  type AccessibilityRole,
  type AccessibilityState,
  type Insets,
  type LayoutChangeEvent,
  type StyleProp,
  type ViewStyle,
} from 'react-native'
import Svg, { Circle, Line, Path, Rect } from 'react-native-svg'
import { ChevronDown, ChevronRight, Sparkles, X } from 'lucide-react-native'
import {
  resolveToolDisclosureMotion,
  resolveToolEntranceMotion,
  resolveToolLiveEffect,
  resolveToolPressMotion,
  shouldAnimateStatusTransition,
  shouldAnimateToolEntrance,
  toolMotionTokens,
  type ToolLifecycleState,
} from '../../ui/motion'
import { hexToRgba, isDarkHex, mixHexColors, type ThemeColors } from '../../ui/theme'
import type { ToolSemanticArchetype } from './tool-semantics'

function getEnterEasing() {
  return Easing.bezier(...toolMotionTokens.curves.enter)
}

function getExitEasing() {
  return Easing.bezier(...toolMotionTokens.curves.exit)
}

/**
 * Phase 1 (Entrance): Live tool steps and activity groups settle in smoothly
 * (`opacity 0->1`, `translateY 6->0`, `scale 0.985->1`). Historical/settled
 * items mount statically with zero flicker.
 */
export const ToolLifecycleEntrance = memo(function ToolLifecycleEntrance({
  state,
  reduceMotion,
  children,
  style,
}: {
  state: ToolLifecycleState
  reduceMotion: boolean
  children: ReactNode
  style?: StyleProp<ViewStyle>
}) {
  const shouldEnter = useRef(shouldAnimateToolEntrance(state, reduceMotion)).current
  const motion = resolveToolEntranceMotion(reduceMotion)
  const opacity = useRef(new Animated.Value(shouldEnter ? 0 : 1)).current
  const translateY = useRef(new Animated.Value(shouldEnter ? motion.translateY : 0)).current
  const scale = useRef(new Animated.Value(shouldEnter ? motion.fromScale : 1)).current

  useEffect(() => {
    if (!shouldEnter || !motion.animated) {
      opacity.setValue(1)
      translateY.setValue(0)
      scale.setValue(1)
      return
    }
    const enterEasing = getEnterEasing()
    const anim = Animated.parallel([
      Animated.timing(opacity, {
        toValue: 1,
        duration: motion.duration,
        easing: enterEasing,
        useNativeDriver: true,
        isInteraction: false,
      }),
      Animated.timing(translateY, {
        toValue: 0,
        duration: motion.duration,
        easing: enterEasing,
        useNativeDriver: true,
        isInteraction: false,
      }),
      Animated.timing(scale, {
        toValue: 1,
        duration: motion.duration,
        easing: enterEasing,
        useNativeDriver: true,
        isInteraction: false,
      }),
    ])
    anim.start()
    return () => anim.stop()
  }, [motion.animated, motion.duration, opacity, scale, shouldEnter, translateY])

  return (
    <Animated.View
      style={[
        style,
        shouldEnter ? { opacity, transform: [{ translateY }, { scale }] } : undefined,
      ]}
    >
      {children}
    </Animated.View>
  )
})

/**
 * Critically damped pressable for tool-call and reasoning rows.
 * Preserves layout geometry and degrades to clean opacity press under reduced motion.
 */
export const ToolInteractivePressable = memo(function ToolInteractivePressable({
  children,
  onPress,
  disabled = false,
  reduceMotion,
  style,
  pressedStyle,
  hitSlop,
  accessibilityRole,
  accessibilityLabel,
  accessibilityState,
  testID,
}: {
  children: ReactNode
  onPress?: () => void
  disabled?: boolean
  reduceMotion: boolean
  style?: StyleProp<ViewStyle>
  pressedStyle?: StyleProp<ViewStyle>
  hitSlop?: Insets | number
  accessibilityRole?: AccessibilityRole
  accessibilityLabel?: string
  accessibilityState?: AccessibilityState
  testID?: string
}) {
  const scale = useRef(new Animated.Value(1)).current
  const opacity = useRef(new Animated.Value(1)).current
  const pressMotion = resolveToolPressMotion(reduceMotion)

  useEffect(() => {
    if (!pressMotion.animated) {
      scale.setValue(1)
      opacity.setValue(1)
    }
  }, [pressMotion.animated, scale, opacity])

  const handlePressIn = useCallback(() => {
    if (disabled || !pressMotion.animated) return
    Animated.parallel([
      Animated.spring(scale, {
        toValue: pressMotion.pressedScale,
        bounciness: pressMotion.spring.bounciness,
        speed: pressMotion.spring.speed,
        useNativeDriver: true,
        isInteraction: false,
      }),
      Animated.timing(opacity, {
        toValue: pressMotion.pressedOpacity,
        duration: 60,
        easing: Easing.out(Easing.quad),
        useNativeDriver: true,
        isInteraction: false,
      }),
    ]).start()
  }, [disabled, opacity, pressMotion, scale])

  const handlePressOut = useCallback(() => {
    if (!pressMotion.animated) return
    Animated.parallel([
      Animated.spring(scale, {
        toValue: 1,
        bounciness: pressMotion.spring.bounciness,
        speed: pressMotion.spring.speed,
        useNativeDriver: true,
        isInteraction: false,
      }),
      Animated.timing(opacity, {
        toValue: 1,
        duration: 110,
        easing: Easing.out(Easing.quad),
        useNativeDriver: true,
        isInteraction: false,
      }),
    ]).start()
  }, [opacity, pressMotion, scale])

  return (
    <Animated.View style={pressMotion.animated ? { transform: [{ scale }], opacity } : undefined}>
      <Pressable
        accessibilityRole={accessibilityRole}
        accessibilityLabel={accessibilityLabel}
        accessibilityState={accessibilityState}
        disabled={disabled}
        hitSlop={hitSlop}
        onPress={onPress}
        onPressIn={handlePressIn}
        onPressOut={handlePressOut}
        testID={testID}
        style={({ pressed }) => [
          style,
          pressed && !disabled && pressedStyle,
          pressed && !disabled && !pressMotion.animated && { opacity: pressMotion.pressedOpacity },
        ]}
      >
        {children}
      </Pressable>
    </Animated.View>
  )
})

/**
 * Critically damped spring-rotated chevron for accordion disclosures.
 */
export const ToolDisclosureChevron = memo(function ToolDisclosureChevron({
  expanded,
  reduceMotion,
  color,
  size = 14,
  variant = 'right',
}: {
  expanded: boolean
  reduceMotion: boolean
  color: string
  size?: number
  /** `'right'` rotates 0deg -> 90deg; `'down'` rotates 0deg -> 180deg. */
  variant?: 'right' | 'down'
}) {
  const progress = useRef(new Animated.Value(expanded ? 1 : 0)).current
  const motion = resolveToolDisclosureMotion(reduceMotion)

  useEffect(() => {
    const target = expanded ? 1 : 0
    if (!motion.animated) {
      progress.setValue(target)
      return
    }
    const anim = Animated.spring(progress, {
      toValue: target,
      bounciness: motion.spring.bounciness,
      speed: motion.spring.speed,
      useNativeDriver: true,
      isInteraction: false,
    })
    anim.start()
    return () => anim.stop()
  }, [expanded, motion.animated, motion.spring.bounciness, motion.spring.speed, progress])

  const rotate = progress.interpolate({
    inputRange: [0, 1],
    outputRange: variant === 'down' ? ['0deg', '180deg'] : ['0deg', '90deg'],
  })

  return (
    <Animated.View
      style={[localStyles.chevronBox, { transform: [{ rotate }] }]}
      importantForAccessibility="no-hide-descendants"
    >
      {variant === 'down'
        ? <ChevronDown size={size} color={color} strokeWidth={1.9} />
        : <ChevronRight size={size} color={color} strokeWidth={1.9} />}
    </Animated.View>
  )
})

/**
 * Phase 5 (Expand & Collapse):
 * Coordinated fade + vertical settle on expand (`200ms`, enter curve) AND
 * animated exit before unmount on collapse (`130ms`, exit curve).
 * Under reduced motion, mounts/unmounts synchronously with zero travel.
 */
export const ToolDisclosureBody = memo(function ToolDisclosureBody({
  expanded = true,
  children,
  reduceMotion,
  style,
}: {
  expanded?: boolean
  children: ReactNode
  reduceMotion: boolean
  style?: StyleProp<ViewStyle>
}) {
  const motion = resolveToolDisclosureMotion(reduceMotion)
  const [mounted, setMounted] = useState(expanded)
  const [collapsing, setCollapsing] = useState(false)
  const measuredHeightRef = useRef(0)
  const opacity = useRef(new Animated.Value(expanded ? (motion.animated ? 0 : 1) : 0)).current
  const translateY = useRef(new Animated.Value(expanded ? (motion.animated ? motion.translateY : 0) : motion.exitTranslateY)).current
  const collapseHeight = useRef(new Animated.Value(0)).current

  const handleLayout = useCallback((event: LayoutChangeEvent) => {
    if (!collapsing) {
      const nextHeight = event.nativeEvent.layout.height
      if (nextHeight > 0) measuredHeightRef.current = nextHeight
    }
  }, [collapsing])

  useEffect(() => {
    if (expanded) {
      setMounted(true)
      setCollapsing(false)
      if (!motion.animated) {
        opacity.setValue(1)
        translateY.setValue(0)
        return
      }
      opacity.setValue(0)
      translateY.setValue(motion.translateY)
      const enterEasing = getEnterEasing()
      const anim = Animated.parallel([
        Animated.timing(opacity, {
          toValue: 1,
          duration: motion.duration,
          easing: enterEasing,
          useNativeDriver: true,
          isInteraction: false,
        }),
        Animated.timing(translateY, {
          toValue: 0,
          duration: motion.duration,
          easing: enterEasing,
          useNativeDriver: true,
          isInteraction: false,
        }),
      ])
      anim.start()
      return () => anim.stop()
    }

    if (!mounted) return
    if (!motion.animated) {
      setCollapsing(false)
      setMounted(false)
      return
    }
    const exitEasing = getExitEasing()
    const currentHeight = measuredHeightRef.current
    const fadeAnim = Animated.parallel([
      Animated.timing(opacity, {
        toValue: 0,
        duration: motion.exitDuration,
        easing: exitEasing,
        useNativeDriver: true,
        isInteraction: false,
      }),
      Animated.timing(translateY, {
        toValue: motion.exitTranslateY,
        duration: motion.exitDuration,
        easing: exitEasing,
        useNativeDriver: true,
        isInteraction: false,
      }),
    ])
    let heightAnim: Animated.CompositeAnimation | undefined
    if (currentHeight > 0) {
      collapseHeight.setValue(currentHeight)
      setCollapsing(true)
      heightAnim = Animated.timing(collapseHeight, {
        toValue: 0,
        duration: motion.exitDuration,
        easing: exitEasing,
        useNativeDriver: false,
        isInteraction: false,
      })
      heightAnim.start()
    }
    fadeAnim.start(({ finished }) => {
      if (finished) {
        setCollapsing(false)
        setMounted(false)
      }
    })
    return () => {
      fadeAnim.stop()
      heightAnim?.stop()
    }
  }, [
    collapseHeight,
    expanded,
    mounted,
    motion.animated,
    motion.duration,
    motion.exitDuration,
    motion.exitTranslateY,
    motion.translateY,
    opacity,
    translateY,
  ])

  if (!mounted) return null

  return (
    <Animated.View
      onLayout={handleLayout}
      style={collapsing ? [localStyles.disclosureCollapseClip, { height: collapseHeight }] : undefined}
    >
      <Animated.View style={[style, { opacity, transform: [{ translateY }] }]}>
        {children}
      </Animated.View>
    </Animated.View>
  )
})

/**
 * Precision orbital spinner (hairline track + crisp 90° rotating rounded arc).
 * Degrades to a calm static ring + center dot under reduced motion.
 */
export const ToolOrbitalSpinner = memo(function ToolOrbitalSpinner({
  color,
  dark,
  highContrast = false,
  reduceMotion,
  size = 15,
}: {
  color: string
  dark: boolean
  highContrast?: boolean
  reduceMotion: boolean
  size?: number
}) {
  const rotation = useRef(new Animated.Value(0)).current
  const effect = resolveToolLiveEffect('running', reduceMotion)

  useEffect(() => {
    if (!effect.spinIcon) {
      rotation.setValue(0)
      return
    }
    rotation.setValue(0)
    const anim = Animated.loop(
      Animated.timing(rotation, {
        toValue: 1,
        duration: toolMotionTokens.orbital.duration,
        easing: Easing.linear,
        useNativeDriver: true,
        isInteraction: false,
      }),
    )
    anim.start()
    return () => anim.stop()
  }, [effect.spinIcon, rotation])

  const rotate = rotation.interpolate({
    inputRange: [0, 1],
    outputRange: ['0deg', '360deg'],
  })
  const trackColor = highContrast
    ? mixHexColors(color, dark ? '#000000' : '#FFFFFF', dark ? 0.45 : 0.35)
    : hexToRgba(color, dark ? 0.18 : 0.14)

  if (!effect.spinIcon) {
    return (
      <View
        style={[localStyles.iconBox, { width: size, height: size }]}
        importantForAccessibility="no-hide-descendants"
      >
        <Svg width={size} height={size} viewBox="0 0 16 16">
          <Circle cx="8" cy="8" r="5.75" stroke={trackColor} strokeWidth="1.5" fill="none" />
          <Circle cx="8" cy="8" r="2" fill={color} />
        </Svg>
      </View>
    )
  }

  return (
    <Animated.View
      style={[localStyles.iconBox, { width: size, height: size, transform: [{ rotate }] }]}
      importantForAccessibility="no-hide-descendants"
    >
      <Svg width={size} height={size} viewBox="0 0 16 16">
        <Circle cx="8" cy="8" r="5.75" stroke={trackColor} strokeWidth="1.5" fill="none" />
        <Path
          d="M 8 2.25 A 5.75 5.75 0 0 1 13.75 8"
          stroke={color}
          strokeWidth="1.75"
          strokeLinecap="round"
          fill="none"
        />
      </Svg>
    </Animated.View>
  )
})

/**
 * Tool-semantic active micro-motion glyphs while `state === 'running'`:
 * - `terminal` / `codeRun`: crisp `>_` prompt with calm blinking cursor
 * - `fileRead` / `imageRead`: miniature page frame with smooth vertical scan line
 * - `subagent`: dual-orbit concentric nodes representing delegated execution
 * - others: precision `ToolOrbitalSpinner`
 */
const ToolActiveArchetypeGlyph = memo(function ToolActiveArchetypeGlyph({
  archetype,
  color,
  dark,
  highContrast = false,
  reduceMotion,
  size,
}: {
  archetype?: ToolSemanticArchetype
  color: string
  dark: boolean
  highContrast?: boolean
  reduceMotion: boolean
  size: number
}) {
  const phase = useRef(new Animated.Value(0)).current
  const effect = resolveToolLiveEffect('running', reduceMotion)

  useEffect(() => {
    if (!effect.spinIcon) {
      phase.setValue(0)
      return
    }
    if (archetype === 'terminal' || archetype === 'codeRun' || archetype === 'fileRead' || archetype === 'imageRead') {
      phase.setValue(0)
      const anim = Animated.loop(
        Animated.sequence([
          Animated.timing(phase, {
            toValue: 1,
            duration: 560,
            easing: Easing.inOut(Easing.ease),
            useNativeDriver: true,
            isInteraction: false,
          }),
          Animated.timing(phase, {
            toValue: 0,
            duration: 560,
            easing: Easing.inOut(Easing.ease),
            useNativeDriver: true,
            isInteraction: false,
          }),
        ]),
      )
      anim.start()
      return () => anim.stop()
    }
    return undefined
  }, [archetype, effect.spinIcon, phase])

  if (archetype === 'terminal' || archetype === 'codeRun') {
    const cursorOpacity = phase.interpolate({
      inputRange: [0, 1],
      outputRange: [1, 0.22],
    })
    return (
      <View style={[localStyles.iconBox, { width: size, height: size }]}>
        <Svg width={size} height={size} viewBox="0 0 16 16">
          <Path
            d="M 3 5 L 6.5 8 L 3 11"
            stroke={color}
            strokeWidth="1.75"
            strokeLinecap="round"
            strokeLinejoin="round"
            fill="none"
          />
        </Svg>
        <Animated.View
          style={[
            localStyles.terminalCursor,
            {
              backgroundColor: color,
              opacity: effect.spinIcon ? cursorOpacity : 1,
            },
          ]}
        />
      </View>
    )
  }

  if (archetype === 'fileRead' || archetype === 'imageRead') {
    const scanY = phase.interpolate({
      inputRange: [0, 1],
      outputRange: [-3, 3],
    })
    const frameColor = highContrast ? color : hexToRgba(color, dark ? 0.42 : 0.34)
    return (
      <View style={[localStyles.iconBox, { width: size, height: size }]}>
        <Svg width={size} height={size} viewBox="0 0 16 16">
          <Rect x="3" y="2.25" width="10" height="11.5" rx="2" stroke={frameColor} strokeWidth="1.4" fill="none" />
          <Line x1="5.5" y1="6" x2="10.5" y2="6" stroke={frameColor} strokeWidth="1.2" strokeLinecap="round" />
          <Line x1="5.5" y1="9.5" x2="9" y2="9.5" stroke={frameColor} strokeWidth="1.2" strokeLinecap="round" />
        </Svg>
        <Animated.View
          style={[
            localStyles.scanLine,
            {
              backgroundColor: color,
              transform: [{ translateY: effect.spinIcon ? scanY : 0 }],
            },
          ]}
        />
      </View>
    )
  }

  if (archetype === 'subagent') {
    return (
      <View style={[localStyles.iconBox, { width: size, height: size }]}>
        <ToolOrbitalSpinner color={color} dark={dark} highContrast={highContrast} reduceMotion={reduceMotion} size={size} />
        <View style={[localStyles.subagentCoreDot, { backgroundColor: color }]} />
      </View>
    )
  }

  return <ToolOrbitalSpinner color={color} dark={dark} highContrast={highContrast} reduceMotion={reduceMotion} size={size} />
})

/**
 * Calm amber pulsing indicator for `pending` (waiting for user approval/question).
 */
const ToolPendingGlyph = memo(function ToolPendingGlyph({
  color,
  dark,
  highContrast = false,
  reduceMotion,
  size,
}: {
  color: string
  dark: boolean
  highContrast?: boolean
  reduceMotion: boolean
  size: number
}) {
  const pulse = useRef(new Animated.Value(0)).current
  const effect = resolveToolLiveEffect('pending', reduceMotion)

  useEffect(() => {
    if (!effect.pendingPulse) {
      pulse.setValue(0)
      return
    }
    const anim = Animated.loop(
      Animated.sequence([
        Animated.timing(pulse, {
          toValue: 1,
          duration: toolMotionTokens.pendingPulse.duration,
          easing: Easing.inOut(Easing.ease),
          useNativeDriver: true,
          isInteraction: false,
        }),
        Animated.timing(pulse, {
          toValue: 0,
          duration: toolMotionTokens.pendingPulse.duration,
          easing: Easing.inOut(Easing.ease),
          useNativeDriver: true,
          isInteraction: false,
        }),
      ]),
    )
    anim.start()
    return () => anim.stop()
  }, [effect.pendingPulse, pulse])

  const ringOpacity = pulse.interpolate({
    inputRange: [0, 1],
    outputRange: [0.95, toolMotionTokens.pendingPulse.minOpacity],
  })

  return (
    <Animated.View
      style={[
        localStyles.iconBox,
        {
          width: size,
          height: size,
          borderRadius: size / 2,
          backgroundColor: highContrast
            ? mixHexColors(color, dark ? '#000000' : '#FFFFFF', 0.35)
            : hexToRgba(color, dark ? 0.18 : 0.14),
          opacity: effect.pendingPulse ? ringOpacity : 1,
        },
      ]}
      importantForAccessibility="no-hide-descendants"
    >
      <View style={[localStyles.pendingDot, { backgroundColor: color }]} />
    </Animated.View>
  )
})

/**
 * Unified 4-state leading icon placed before every tool call and activity group:
 * - `pending`: calm amber waiting indicator
 * - `running`: tool-archetype-aware active micro-motion glyph
 * - `finished`: settled semantic icon + one-shot completion confirmation halo on live finish
 * - `failed`: soft danger circular badge with crisp `X`
 */
export const ToolLeadingGlyph = memo(function ToolLeadingGlyph({
  state,
  archetype,
  colors,
  reduceMotion,
  size = 16,
  settledIcon,
}: {
  state: ToolLifecycleState
  archetype?: ToolSemanticArchetype
  colors: ThemeColors
  reduceMotion: boolean
  size?: number
  settledIcon: ReactNode
}) {
  const prevStateRef = useRef<ToolLifecycleState | undefined>(undefined)
  const scale = useRef(new Animated.Value(1)).current
  const opacity = useRef(new Animated.Value(1)).current
  const haloScale = useRef(new Animated.Value(toolMotionTokens.completion.haloFromScale)).current
  const haloOpacity = useRef(new Animated.Value(0)).current
  const [showHalo, setShowHalo] = useState(false)

  useEffect(() => {
    const prev = prevStateRef.current
    prevStateRef.current = state
    if (!shouldAnimateStatusTransition(prev, state, reduceMotion)) {
      scale.setValue(1)
      opacity.setValue(1)
      setShowHalo(false)
      haloOpacity.setValue(0)
      haloScale.setValue(toolMotionTokens.completion.haloFromScale)
      return
    }
    scale.setValue(toolMotionTokens.statusMorph.fromScale)
    opacity.setValue(toolMotionTokens.statusMorph.fromOpacity)
    const enterEasing = getEnterEasing()
    const exitEasing = getExitEasing()
    const animations: Animated.CompositeAnimation[] = [
      Animated.spring(scale, {
        toValue: 1,
        bounciness: toolMotionTokens.statusMorph.spring.bounciness,
        speed: toolMotionTokens.statusMorph.spring.speed,
        useNativeDriver: true,
        isInteraction: false,
      }),
      Animated.timing(opacity, {
        toValue: 1,
        duration: toolMotionTokens.statusMorph.duration,
        easing: enterEasing,
        useNativeDriver: true,
        isInteraction: false,
      }),
    ]
    if (prev === 'running' && state === 'finished') {
      setShowHalo(true)
      haloScale.setValue(toolMotionTokens.completion.haloFromScale)
      haloOpacity.setValue(toolMotionTokens.completion.haloPeakOpacity)
      animations.push(
        Animated.parallel([
          Animated.timing(haloScale, {
            toValue: toolMotionTokens.completion.haloToScale,
            duration: toolMotionTokens.completion.haloDuration,
            easing: enterEasing,
            useNativeDriver: true,
            isInteraction: false,
          }),
          Animated.timing(haloOpacity, {
            toValue: 0,
            duration: toolMotionTokens.completion.haloDuration,
            easing: exitEasing,
            useNativeDriver: true,
            isInteraction: false,
          }),
        ]),
      )
    }
    const anim = Animated.parallel(animations)
    anim.start(({ finished }) => {
      if (finished) setShowHalo(false)
    })
    return () => anim.stop()
  }, [haloOpacity, haloScale, opacity, reduceMotion, scale, state])

  const dark = isDarkHex(colors.background)
  const highContrast = colors.outlineWidth > 0
  const failedIconSize = Math.max(11, size - 5)

  return (
    <View
      style={[localStyles.iconBox, { width: size, height: size }]}
      importantForAccessibility="no-hide-descendants"
    >
      {showHalo && (
        <Animated.View
          pointerEvents="none"
          style={[
            localStyles.completionHalo,
            {
              width: size,
              height: size,
              borderRadius: size / 2,
              borderColor: colors.success,
              opacity: haloOpacity,
              transform: [{ scale: haloScale }],
            },
          ]}
        />
      )}
      <Animated.View
        style={[
          localStyles.iconBox,
          { width: size, height: size, opacity, transform: [{ scale }] },
        ]}
      >
        {state === 'pending' ? (
          <ToolPendingGlyph color={colors.warning} dark={dark} highContrast={highContrast} reduceMotion={reduceMotion} size={size} />
        ) : state === 'running' ? (
          <ToolActiveArchetypeGlyph
            archetype={archetype}
            color={colors.ink}
            dark={dark}
            highContrast={highContrast}
            reduceMotion={reduceMotion}
            size={size}
          />
        ) : state === 'failed' ? (
          <View
            style={[
              localStyles.failedBadge,
              {
                width: size,
                height: size,
                borderRadius: size / 2,
                backgroundColor: colors.dangerSoft,
              },
            ]}
          >
            <X size={failedIconSize} color={colors.danger} strokeWidth={2.3} />
          </View>
        ) : (
          settledIcon
        )}
      </Animated.View>
    </View>
  )
})

/**
 * Subtle breathing Sparkles icon for active reasoning / thinking rows.
 * Renders statically in muted ink once reasoning completes or under reduced motion.
 */
export const ReasoningPulseIcon = memo(function ReasoningPulseIcon({
  active,
  colors,
  reduceMotion,
  size = 14.5,
}: {
  active: boolean
  colors: ThemeColors
  reduceMotion: boolean
  size?: number
}) {
  const pulse = useRef(new Animated.Value(0)).current
  const effect = resolveToolLiveEffect(active ? 'running' : 'finished', reduceMotion)

  useEffect(() => {
    if (!effect.labelPulse) {
      pulse.setValue(0)
      return
    }
    const anim = Animated.loop(
      Animated.sequence([
        Animated.timing(pulse, {
          toValue: 1,
          duration: toolMotionTokens.labelPulse.duration,
          easing: Easing.inOut(Easing.ease),
          useNativeDriver: true,
          isInteraction: false,
        }),
        Animated.timing(pulse, {
          toValue: 0,
          duration: toolMotionTokens.labelPulse.duration,
          easing: Easing.inOut(Easing.ease),
          useNativeDriver: true,
          isInteraction: false,
        }),
      ]),
    )
    anim.start()
    return () => anim.stop()
  }, [effect.labelPulse, pulse])

  const opacity = pulse.interpolate({
    inputRange: [0, 1],
    outputRange: [1, 0.56],
  })
  const scale = pulse.interpolate({
    inputRange: [0, 1],
    outputRange: [1, 0.93],
  })

  return (
    <Animated.View
      style={[
        localStyles.iconBox,
        { width: 16, height: 16 },
        effect.labelPulse ? { opacity, transform: [{ scale }] } : undefined,
      ]}
      importantForAccessibility="no-hide-descendants"
    >
      <Sparkles size={size} color={active ? colors.ink : colors.muted} strokeWidth={1.8} />
    </Animated.View>
  )
})

/**
 * Restrained luminance cadence for active tool-use and thinking labels.
 * Remains static at full opacity when inactive or when reduced motion is enabled.
 */
export const ToolLiveLabel = memo(function ToolLiveLabel({
  active,
  reduceMotion,
  children,
  style,
  accessibilityLiveRegion,
}: {
  active: boolean
  reduceMotion: boolean
  children: ReactNode
  style?: StyleProp<ViewStyle>
  accessibilityLiveRegion?: 'none' | 'polite' | 'assertive'
}) {
  const opacity = useRef(new Animated.Value(1)).current
  const effect = resolveToolLiveEffect(active ? 'running' : 'finished', reduceMotion)

  useEffect(() => {
    if (!effect.labelPulse) {
      opacity.setValue(1)
      return
    }
    const anim = Animated.loop(
      Animated.sequence([
        Animated.timing(opacity, {
          toValue: toolMotionTokens.labelPulse.minOpacity,
          duration: toolMotionTokens.labelPulse.duration,
          easing: Easing.inOut(Easing.ease),
          useNativeDriver: true,
          isInteraction: false,
        }),
        Animated.timing(opacity, {
          toValue: 1,
          duration: toolMotionTokens.labelPulse.duration,
          easing: Easing.inOut(Easing.ease),
          useNativeDriver: true,
          isInteraction: false,
        }),
      ]),
    )
    anim.start()
    return () => anim.stop()
  }, [effect.labelPulse, opacity])

  return (
    <Animated.View accessibilityLiveRegion={accessibilityLiveRegion} style={[style, effect.labelPulse ? { opacity } : undefined]}>
      {children}
    </Animated.View>
  )
})

const localStyles = StyleSheet.create({
  chevronBox: {
    width: 16,
    height: 16,
    alignItems: 'center',
    justifyContent: 'center',
  },
  iconBox: {
    alignItems: 'center',
    justifyContent: 'center',
  },
  disclosureCollapseClip: {
    overflow: 'hidden',
  },
  terminalCursor: {
    position: 'absolute',
    right: 2.5,
    bottom: 4.5,
    width: 4.5,
    height: 1.75,
    borderRadius: 1,
  },
  scanLine: {
    position: 'absolute',
    width: 7,
    height: 1.5,
    borderRadius: 1,
  },
  subagentCoreDot: {
    position: 'absolute',
    width: 3.5,
    height: 3.5,
    borderRadius: 2,
  },
  pendingDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
  },
  failedBadge: {
    alignItems: 'center',
    justifyContent: 'center',
  },
  completionHalo: {
    position: 'absolute',
    borderWidth: 1.5,
  },
})
