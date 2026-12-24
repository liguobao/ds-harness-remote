import { strings } from '../../locales/i18n'
import { useEffect, useMemo, useRef, useState } from 'react'
import { Animated, Modal, Platform, Pressable, StyleSheet, View } from 'react-native'
import { Check, type LucideIcon } from 'lucide-react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { MenuActionRow } from '../../ui/menu-row'
import { useTheme, type ThemeColors } from '../../ui/theme-context'
import { hexToRgba } from '../../ui/theme'
import { useNativeModalDismiss } from '../../ui/use-native-modal-dismiss'
import { usePopoverEntranceAnimation } from '../../ui/use-popover-entrance-animation'
import { useThemedStyles } from '../../ui/use-themed-styles'
import { createModalActionQueue } from '../chat/modal-action-queue'

/** Keep BotModalsHost alive briefly after store modals close so popover action delays and BotProfilePage slide-out + iOS native dismiss can finish cleanly. */
export const BOT_MODALS_LINGER_MS = 500

export function shouldRenderBotModalsHost(params: {
  visible: boolean
  hasStoreModal: boolean
  lingerMounted: boolean
}): boolean {
  if (params.visible) {
    return params.hasStoreModal || params.lingerMounted
  }
  // When the host container hides right after a modal closed, keep BotModalsHost
  // mounted until the linger timer expires so iOS Modal(visible=false) finishes
  // dismissing cleanly, while avoiding duplicate presentation if a store modal is open.
  return !params.hasStoreModal && params.lingerMounted
}

/**
 * Manages post-close linger mounting and visibility gating for `BotModalsHost`.
 * Keeps the host mounted for `BOT_MODALS_LINGER_MS` after modals close so iOS
 * native dismiss transitions complete cleanly, while immediately yielding if
 * the container hides with an active modal.
 */
export function useBotModalsGate({
  visible,
  hasStoreModal,
}: {
  visible: boolean
  hasStoreModal: boolean
}): {
  shouldRender: boolean
} {
  const [lingerMounted, setLingerMounted] = useState(false)

  useEffect(() => {
    if (hasStoreModal) {
      if (!visible) {
        if (lingerMounted) setLingerMounted(false)
        return
      }
      if (!lingerMounted) setLingerMounted(true)
      return
    }
    if (!lingerMounted) return
    const timer = setTimeout(() => setLingerMounted(false), BOT_MODALS_LINGER_MS)
    return () => clearTimeout(timer)
  }, [visible, hasStoreModal, lingerMounted])

  return {
    shouldRender: shouldRenderBotModalsHost({
      visible,
      hasStoreModal,
      lingerMounted,
    }),
  }
}

export function isDrawerHostHidden(inline: boolean, open: boolean, closing: boolean, dragging = false): boolean {
  return !inline && !open && !closing && !dragging
}

// `animationType="none"` dismisses on UIKit in 1-2 frames; this caps wait time if
// the native Modal never presented (e.g. closed before attaching to a window).
const NATIVE_DISMISS_FALLBACK_MS = 180

export interface BotPopoverAction {
  key: string
  label: string
  icon?: LucideIcon
  danger?: boolean
  selected?: boolean
  disabled?: boolean
  onPress: () => void
}

/**
 * Floating iOS-style frosted popover card anchored near a top/bottom corner,
 * with a clean borderless row layout and invisible tap-outside backdrop.
 */
export function BotFloatingPopover({
  visible,
  actions,
  onClose,
  onDismiss,
  anchor = 'top-right',
  topOffset = 54,
  bottomOffset = 72,
}: {
  visible: boolean
  actions: BotPopoverAction[]
  onClose: () => void
  onDismiss?: () => void
  anchor?: 'top-right' | 'top-left' | 'bottom-left'
  topOffset?: number
  bottomOffset?: number
}) {
  const insets = useSafeAreaInsets()
  const { colors, scheme } = useTheme()
  const styles = useThemedStyles(createPopoverStyles)
  const waitForNativeDismiss = Platform.OS === 'ios'
  const activeVisible = visible && actions.length > 0
  const retainedActionsRef = useRef<BotPopoverAction[]>(actions)
  if (activeVisible) {
    retainedActionsRef.current = actions
  }
  const actionQueue = useMemo(() => createModalActionQueue(waitForNativeDismiss), [waitForNativeDismiss])
  const { phase, mounted, interactive, handleModalDismiss } = useNativeModalDismiss({
    visible: activeVisible,
    fallbackMs: NATIVE_DISMISS_FALLBACK_MS,
    onDismiss,
    onNativeDismissSettled: () => actionQueue.onDismiss(),
  })
  const { opacity, scale } = usePopoverEntranceAnimation(activeVisible, phase, {
    durationMs: 160,
    initialScale: 0.92,
  })

  useEffect(() => () => {
    actionQueue.cancel()
  }, [actionQueue])

  if (!mounted) return null

  const displayActions = activeVisible ? actions : retainedActionsRef.current
  if (phase !== 'dismissing' && displayActions.length === 0) return null

  const positionStyle =
    anchor === 'top-left'
      ? { top: insets.top + topOffset, left: 16 }
      : anchor === 'bottom-left'
        ? { bottom: insets.bottom + bottomOffset, left: 16 }
        : { top: insets.top + topOffset, right: 16 }

  return (
    <Modal
      transparent
      visible={phase !== 'dismissing'}
      animationType="none"
      onRequestClose={() => {
        if (interactive) onClose()
      }}
      onDismiss={handleModalDismiss}
      statusBarTranslucent
    >
      {phase === 'dismissing' ? null : (
        <View style={styles.overlay} pointerEvents={interactive ? 'auto' : 'none'}>
          <Pressable
            style={StyleSheet.absoluteFill}
            disabled={!interactive}
            onPress={onClose}
            accessibilityRole="button"
            accessibilityLabel={strings.common.close}
          />
          <Animated.View
            style={[
              styles.card,
              scheme === 'light' ? styles.cardLight : styles.cardDark,
              positionStyle,
              { opacity, transform: [{ scale }] },
            ]}
          >
            {displayActions.map(action => {
              const Icon = action.icon
              const inkColor = action.danger ? colors.danger : action.selected ? colors.primary : colors.ink
              return (
                <MenuActionRow
                  key={action.key}
                  label={action.label}
                  icon={Icon ? <Icon size={19} color={inkColor} strokeWidth={1.9} /> : undefined}
                  trailing={action.selected ? <Check size={17} color={colors.primary} strokeWidth={2.3} /> : undefined}
                  danger={action.danger}
                  selected={action.selected}
                  disabled={action.disabled}
                  interactive={interactive}
                  onPress={() => {
                    actionQueue.run(onClose, action.onPress)
                  }}
                  style={styles.row}
                  selectedStyle={styles.rowSelected}
                  pressedStyle={styles.rowPressed}
                  disabledStyle={styles.rowDisabled}
                  labelStyle={[styles.label, action.selected && styles.labelSelected]}
                  dangerLabelStyle={styles.labelDanger}
                  numberOfLines={1}
                />
              )
            })}
          </Animated.View>
        </View>
      )}
    </Modal>
  )
}

const createPopoverStyles = (colors: ThemeColors) =>
  StyleSheet.create({
    overlay: {
      flex: 1,
    },
    card: {
      position: 'absolute',
      minWidth: 224,
      maxWidth: 276,
      borderRadius: 24,
      paddingVertical: 8,
      paddingHorizontal: 6,
      shadowColor: colors.shadow,
      shadowOpacity: 0.14,
      shadowRadius: 24,
      shadowOffset: { width: 0, height: 10 },
      elevation: 12,
    },
    cardLight: {
      backgroundColor: colors.outlineWidth > 0 ? colors.surface : hexToRgba(colors.surface, 0.96),
      borderWidth: colors.outlineWidth > 0 ? colors.outlineWidth : StyleSheet.hairlineWidth,
      borderColor: colors.outlineWidth > 0 ? colors.outline : colors.border,
    },
    cardDark: {
      backgroundColor: colors.surface,
      borderWidth: colors.outlineWidth > 0 ? colors.outlineWidth : StyleSheet.hairlineWidth,
      borderColor: colors.outlineWidth > 0 ? colors.outline : colors.border,
    },
    row: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 12,
      minHeight: 46,
      paddingHorizontal: 14,
      paddingVertical: 8,
      borderRadius: 16,
    },
    rowSelected: {
      backgroundColor: colors.primarySoft,
      borderWidth: colors.outlineWidth > 0 ? colors.outlineWidth : StyleSheet.hairlineWidth,
      borderColor: colors.primary,
    },
    rowPressed: {
      backgroundColor: colors.grouped,
    },
    rowDisabled: {
      opacity: colors.outlineWidth > 0 ? 0.8 : 0.4,
    },
    label: {
      flex: 1,
      fontSize: 16,
      fontWeight: '400',
      color: colors.ink,
    },
    labelSelected: {
      color: colors.primaryStrong ?? colors.primary,
      fontWeight: '600',
    },
    labelDanger: {
      color: colors.danger,
    },
  })
