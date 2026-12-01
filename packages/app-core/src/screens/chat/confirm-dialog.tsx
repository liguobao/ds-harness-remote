import { useEffect, useRef, useState } from 'react'
import { Animated, Easing, Modal, Platform, Pressable, ScrollView, StyleSheet, Text, View, useWindowDimensions } from 'react-native'
import { easingCurve, nextSheetPhase, sheetPhaseDuration, type SheetPhase } from '../../ui/motion'
import { androidRipple, continuousRadius, elevationStyle } from '../../ui/platform-style'
import { radius, spacing, uiType, controlSize } from '../../ui/theme'
import { useTheme, type ThemeColors } from '../../ui/theme-context'
import { useReduceMotion } from '../../ui/use-reduce-motion'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { useThemedStyles } from '../../ui/use-themed-styles'

export interface ConfirmDialogButton {
  label: string
  onPress?: () => void
  /** Destructive actions render as a filled red pill; cancel renders neutral. */
  danger?: boolean
  role?: 'cancel' | 'default' | 'destructive'
}

/**
 * How the dialog was closed: `action` picked a button, `dismiss` came from the
 * backdrop or the Android back button. Callers must keep them apart — React
 * Native's `Alert.onDismiss` only means "closed without choosing".
 */
export type ConfirmDialogCloseCause = 'action' | 'dismiss'

/**
 * Custom themed replacement for `Alert.alert` confirmations: a centered card
 * on a dimmed scrim, title + body + button row. Unlike the system AlertDialog,
 * colors, button order and wording are fully controlled by the app theme.
 */
export function ConfirmDialog({
  visible,
  title,
  message,
  buttons,
  onClose,
}: {
  visible: boolean
  title: string
  message?: string
  buttons: ConfirmDialogButton[]
  onClose: (cause: ConfirmDialogCloseCause) => void
}) {
  const { colors } = useTheme()
  const styles = useThemedStyles(createStyles)
  const reduceMotion = useReduceMotion()
  const { height, width, fontScale } = useWindowDimensions()
  const insets = useSafeAreaInsets()
  const stackButtons = fontScale >= 1.2 || width < 360 || buttons.length > 2
  const hasDestructive = buttons.some(button => button.danger || button.role === 'destructive')
  // iOS runs handlers after its dismiss fade. Android does not emit
  // Modal.onDismiss, so it must run the action when requesting the close.
  const pendingRef = useRef<(() => void) | undefined>(undefined)
  const runPending = () => {
    const pending = pendingRef.current
    pendingRef.current = undefined
    pending?.()
  }
  // iOS keeps the original native Modal fade (its `onDismiss` ordering and
  // Modal fade are already correct there). Android's native fade animates the
  // whole window in a few coarse steps, which reads as a hard white→gray jump
  // on light themes, so it is driven from JS instead: the transparent Modal
  // mounts first (`phase !== 'unmounted'`), then the scrim+card ease in/out.
  const isAndroid = Platform.OS === 'android'
  const [phase, setPhase] = useState<SheetPhase>(() => (isAndroid && visible ? 'open' : 'unmounted'))
  const fade = useRef(new Animated.Value(visible ? 1 : 0)).current

  useEffect(() => {
    if (!isAndroid) return
    setPhase(current => {
      if (reduceMotion) return visible ? 'open' : 'unmounted'
      return nextSheetPhase(current, visible)
    })
  }, [isAndroid, visible, reduceMotion])

  useEffect(() => {
    if (!isAndroid) return
    if (phase === 'unmounted') {
      fade.setValue(0)
      return
    }
    if (phase === 'open') {
      fade.setValue(1)
      return
    }
    const opening = phase === 'opening'
    const anim = Animated.timing(fade, {
      toValue: opening ? 1 : 0,
      duration: sheetPhaseDuration(phase, reduceMotion),
      easing: Easing.bezier(...easingCurve(opening ? 'expand' : 'retreat')),
      useNativeDriver: true,
    })
    anim.start(({ finished }) => {
      if (!finished) return
      setPhase(current => (current === 'opening' ? 'open' : current === 'closing' ? 'unmounted' : current))
    })
    return () => anim.stop()
  }, [isAndroid, phase, fade, reduceMotion])

  // The exit fade must not re-trigger destructive actions: ignore presses and
  // the Android back button while the dialog is animating out. Never clear
  // `pendingRef` when `!visible` — on iOS a valid action tap has already
  // flipped `visible` to false and is waiting for `Modal.onDismiss`.
  const modalVisible = isAndroid ? phase !== 'unmounted' : visible
  // Android elevation shadows render at full strength regardless of the view's
  // animated opacity, so the card's square shadow would pop in before the card
  // fades in and linger after it fades out. Only draw elevation while fully shown.
  const hideAndroidShadow = isAndroid && phase !== 'open'
  return (
    <Modal
      transparent
      visible={modalVisible}
      animationType={isAndroid || reduceMotion ? 'none' : 'fade'}
      onRequestClose={() => {
        if (!visible) return
        pendingRef.current = undefined
        onClose('dismiss')
      }}
      onDismiss={runPending}
      statusBarTranslucent
    >
      <Animated.View
        style={isAndroid ? [styles.backdrop, { opacity: fade }] : styles.backdrop}
        pointerEvents={visible ? 'auto' : 'none'}
      >
        <Pressable
          style={StyleSheet.absoluteFill}
          onPress={() => {
            if (!visible) return
            pendingRef.current = undefined
            onClose('dismiss')
          }}
          accessibilityLabel={title}
        />
        <View style={[styles.card, { maxHeight: Math.max(0, height - insets.top - insets.bottom - spacing.xl * 2) }, hideAndroidShadow ? styles.cardShadowless : null]} accessibilityViewIsModal>
          <ScrollView style={styles.scroll} contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
            <Text style={styles.title} accessibilityRole="header">{title}</Text>
            {message ? <Text style={styles.message}>{message}</Text> : null}
            <View style={[styles.buttons, stackButtons && styles.buttonsStacked]}>
              {buttons.map(button => {
                const role =
                  button.danger || button.role === 'destructive'
                    ? 'destructive'
                    : button.role === 'cancel' || (button.role === undefined && hasDestructive)
                      ? 'cancel'
                      : 'default'
                return (
                  <Pressable
                    key={button.label}
                    accessibilityRole="button"
                    accessibilityLabel={button.label}
                    android_ripple={androidRipple(colors)}
                    onPress={() => {
                      if (!visible) return
                      pendingRef.current = button.onPress
                      onClose('action')
                      if (Platform.OS !== 'ios') runPending()
                    }}
                    style={({ pressed }) => [
                      styles.button,
                      stackButtons && styles.buttonStacked,
                      role === 'destructive'
                        ? styles.buttonDanger
                        : role === 'cancel'
                          ? styles.buttonCancel
                          : styles.buttonDefault,
                      pressed && styles.buttonPressed,
                    ]}
                  >
                    <Text
                      style={[
                        styles.buttonLabel,
                        role === 'destructive'
                          ? styles.buttonLabelDanger
                          : role === 'cancel'
                            ? styles.buttonLabelCancel
                            : styles.buttonLabelDefault,
                      ]}
                    >
                      {button.label}
                    </Text>
                  </Pressable>
                )
              })}
            </View>
          </ScrollView>
        </View>
      </Animated.View>
    </Modal>
  )
}

const createStyles = (colors: ThemeColors) =>
  StyleSheet.create({
    backdrop: {
      flex: 1,
      backgroundColor: colors.modalBackdrop,
      alignItems: 'center',
      justifyContent: 'center',
      padding: 28,
    },
    card: {
      width: '100%',
      maxWidth: 340,
      ...continuousRadius(radius.xl),
      backgroundColor: colors.surface,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.border,
      ...elevationStyle(colors, 3),
    },
    scroll: { flexGrow: 0, flexShrink: 1 },
    content: { padding: spacing.lg },
    buttonsStacked: { flexDirection: 'column' },
    buttonStacked: { flexGrow: 0, flexBasis: 'auto', width: '100%' },
    title: {
      ...uiType.dialogTitle,
      color: colors.ink,
    },
    message: {
      marginTop: 8,
      ...uiType.supporting,
      color: colors.muted,
    },
    buttons: {
      flexDirection: 'row',
      justifyContent: 'flex-end',
      gap: 10,
      marginTop: 18,
    },
    button: {
      ...continuousRadius(14),
      minHeight: controlSize.touch,
      flexGrow: 1,
      flexBasis: 0,
      minWidth: 0,
      paddingVertical: spacing.xs,
      paddingHorizontal: 16,
      justifyContent: 'center',
    },
    buttonCancel: {
      backgroundColor: colors.surfaceMuted ?? colors.surfaceStrong,
    },
    buttonDefault: {
      backgroundColor: colors.primarySoft,
    },
    buttonDanger: {
      backgroundColor: colors.dangerSoft,
    },
    buttonPressed: {
      opacity: 0.7,
    },
    buttonLabel: {
      ...uiType.controlLabel,
      textAlign: 'center',
    },
    buttonLabelCancel: {
      color: colors.ink,
    },
    buttonLabelDefault: {
      color: colors.primary,
    },
    buttonLabelDanger: {
      color: colors.danger,
    },
    cardShadowless: {
      elevation: 0,
    },
  })
