import { useEffect, useRef, type ReactNode } from 'react'
import { Animated, Easing, Pressable, View } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { strings as t } from '../../locales/i18n'
import { easingCurve, motionTokens } from '../../ui/motion'
import { floatingShadow, spacing } from '../../ui/theme'
import { useTheme } from '../../ui/theme-context'
import { styles } from './styles'

export const EXPAND_EASING = Easing.bezier(...easingCurve('expand'))

export function useEntranceAnimation(
  visible: boolean,
  travel: number,
  duration: number,
  reduceMotion: boolean,
) {
  const opacity = useRef(new Animated.Value(visible ? 1 : 0)).current
  const translateY = useRef(new Animated.Value(visible || reduceMotion ? 0 : travel)).current

  useEffect(() => {
    if (!visible) {
      opacity.setValue(0)
      translateY.setValue(reduceMotion ? 0 : travel)
      return
    }
    opacity.setValue(0)
    translateY.setValue(reduceMotion ? 0 : travel)
    const effectiveDuration = reduceMotion ? motionTokens.duration.reduced : duration
    const anim = Animated.parallel([
      Animated.timing(opacity, {
        toValue: 1,
        duration: effectiveDuration,
        easing: EXPAND_EASING,
        useNativeDriver: true,
      }),
      ...(reduceMotion
        ? []
        : [
            Animated.timing(translateY, {
              toValue: 0,
              duration: effectiveDuration,
              easing: EXPAND_EASING,
              useNativeDriver: true,
            }),
          ]),
    ])
    anim.start()
    return () => anim.stop()
  }, [visible, travel, duration, reduceMotion, opacity, translateY])

  return { opacity, translateY }
}

export function useContentTransition(viewKey: string, reduceMotion: boolean) {
  const contentFade = useRef(new Animated.Value(1)).current
  const contentShift = useRef(new Animated.Value(0)).current
  const lastViewKeyRef = useRef(viewKey)

  useEffect(() => {
    if (lastViewKeyRef.current === viewKey) return
    lastViewKeyRef.current = viewKey
    if (reduceMotion) {
      contentFade.setValue(0.85)
      contentShift.setValue(0)
      const a = Animated.timing(contentFade, {
        toValue: 1,
        duration: motionTokens.duration.reduced,
        easing: EXPAND_EASING,
        useNativeDriver: true,
      })
      a.start()
      return () => a.stop()
    }
    contentFade.setValue(0.6)
    contentShift.setValue(4)
    const anim = Animated.parallel([
      Animated.timing(contentFade, {
        toValue: 1,
        duration: motionTokens.duration.micro,
        easing: EXPAND_EASING,
        useNativeDriver: true,
      }),
      Animated.timing(contentShift, {
        toValue: 0,
        duration: motionTokens.duration.micro,
        easing: EXPAND_EASING,
        useNativeDriver: true,
      }),
    ])
    anim.start()
    return () => anim.stop()
  }, [viewKey, reduceMotion, contentFade, contentShift])

  return { contentFade, contentShift }
}

export interface ChangesDrawerShellProps {
  visible: boolean
  reduceMotion: boolean
  onDismiss: () => void
  travel?: number
  children: ReactNode
}

export function ChangesDrawerShell({
  visible,
  reduceMotion,
  onDismiss,
  travel = 28,
  children,
}: ChangesDrawerShellProps) {
  const { colors } = useTheme()
  const insets = useSafeAreaInsets()
  const anim = useEntranceAnimation(visible, travel, motionTokens.duration.sheet, reduceMotion)

  if (!visible) return null

  return (
    <View style={styles.drawerOverlay} pointerEvents="box-none">
      <Animated.View style={[styles.drawerBackdropWrap, { opacity: anim.opacity }]}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t.common.close}
          style={[styles.drawerBackdrop, { backgroundColor: colors.menuDismiss }]}
          onPress={onDismiss}
        />
      </Animated.View>
      <Animated.View
        style={[
          styles.drawerCard,
          {
            backgroundColor: colors.surface,
            borderTopColor: colors.outlineWidth > 0 ? colors.outline : colors.border,
            paddingBottom: Math.max(spacing.md, insets.bottom + spacing.sm),
            opacity: anim.opacity,
            transform: [{ translateY: anim.translateY }],
          },
          floatingShadow(colors, 'high'),
        ]}
      >
        <View style={[styles.sheetHandle, { backgroundColor: colors.border }]} />
        {children}
      </Animated.View>
    </View>
  )
}
