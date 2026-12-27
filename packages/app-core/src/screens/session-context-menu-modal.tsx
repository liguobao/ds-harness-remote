import { useRef, type ReactNode } from 'react'
import { Modal, Pressable, StyleSheet, Text, View } from 'react-native'
import { ArrowRightLeft } from 'lucide-react-native'
import { isAcpManagedBackend } from '../lib/workspace-key'
import { strings } from '../locales/i18n'
import type { RemoteSession } from '../types'
import { MenuActionRow } from '../ui/menu-row'
import { OfficialMenuIcons } from '../ui/official-menu-icons'
import { floatingShadow, radius, spacing, type } from '../ui/theme'
import { useTheme, type ThemeColors } from '../ui/theme-context'
import { useNativeModalDismiss } from '../ui/use-native-modal-dismiss'
import { useThemedStyles } from '../ui/use-themed-styles'

// Native `animationType="fade"` takes ~250-300ms on UIKit; cap wait time if
// the Modal never presented while still settling before `createModalActionQueue`'s 700ms fallback.
export const SESSION_CONTEXT_MENU_DISMISS_FALLBACK_MS = 500

interface SessionContextMenuAction {
  key: string
  label: string
  icon: ReactNode
  onPress: () => void
}

interface RetainedMenuSnapshot {
  session: RemoteSession
  sessionTitle: string
  isPinned: boolean
  isArchived: boolean
  canArchive: boolean
  canHandoff: boolean
}

export interface SessionContextMenuModalProps {
  session: RemoteSession | null
  sessionTitle: string
  isPinned: boolean
  isArchived: boolean
  canArchive: boolean
  canHandoff: boolean
  onClose: () => void
  onDismiss?: () => void
  runAfterClose: (action: () => void) => void
  onTogglePin: (session: RemoteSession, wasPinned: boolean) => void
  onRename: (session: RemoteSession) => void
  onFork: (session: RemoteSession) => void
  onHandoff: (session: RemoteSession) => void
  onToggleArchive: (session: RemoteSession, wasArchived: boolean) => void
  onCopySessionId: (session: RemoteSession) => void
}

export function SessionContextMenuModal({
  session,
  sessionTitle,
  isPinned,
  isArchived,
  canArchive,
  canHandoff,
  onClose,
  onDismiss,
  runAfterClose,
  onTogglePin,
  onRename,
  onFork,
  onHandoff,
  onToggleArchive,
  onCopySessionId,
}: SessionContextMenuModalProps) {
  const { colors } = useTheme()
  const styles = useThemedStyles(createStyles)
  const visible = session !== null
  const retainedRef = useRef<RetainedMenuSnapshot | null>(
    session !== null ? { session, sessionTitle, isPinned, isArchived, canArchive, canHandoff } : null,
  )
  if (session !== null) {
    retainedRef.current = { session, sessionTitle, isPinned, isArchived, canArchive, canHandoff }
  }
  const { phase, mounted, interactive, handleModalDismiss } = useNativeModalDismiss({
    visible,
    fallbackMs: SESSION_CONTEXT_MENU_DISMISS_FALLBACK_MS,
    onDismiss,
  })

  if (!mounted || retainedRef.current === null) {
    return null
  }

  const snapshot = retainedRef.current
  const target = snapshot.session
  const menuBackend = target.backend ?? 'harness'
  const canUseHarnessActions = menuBackend === 'harness'
  const canPinSession = menuBackend === 'harness' || isAcpManagedBackend(menuBackend)

  const menuActions: SessionContextMenuAction[] = []
  if (canPinSession) {
    const wasPinned = snapshot.isPinned
    menuActions.push({
      key: 'pin',
      label: wasPinned ? strings.sessions.unpinSession : strings.sessions.pinSession,
      icon: wasPinned
        ? <OfficialMenuIcons.pinFill size={16} color={colors.ink} />
        : <OfficialMenuIcons.pin size={16} color={colors.ink} />,
      onPress: () => {
        if (!interactive) return
        runAfterClose(() => onTogglePin(target, wasPinned))
      },
    })
  }
  if (canUseHarnessActions || isAcpManagedBackend(menuBackend)) {
    menuActions.push({
      key: 'rename',
      label: strings.sessions.renameSession,
      icon: <OfficialMenuIcons.edit size={16} color={colors.ink} />,
      onPress: () => {
        if (!interactive) return
        runAfterClose(() => onRename(target))
      },
    })
  }
  menuActions.push({
    key: 'fork',
    label: strings.sessions.forkSession,
    icon: <OfficialMenuIcons.fork size={16} color={colors.ink} />,
    onPress: () => {
      if (!interactive) return
      runAfterClose(() => onFork(target))
    },
  })
  if (snapshot.canHandoff) {
    menuActions.push({
      key: 'handoff',
      label: strings.handoff.action,
      icon: <ArrowRightLeft size={16} color={colors.ink} />,
      onPress: () => {
        if (!interactive) return
        runAfterClose(() => onHandoff(target))
      },
    })
  }
  if (snapshot.canArchive) {
    const wasArchived = snapshot.isArchived
    menuActions.push({
      key: 'archive',
      label: wasArchived ? strings.sessions.unarchiveSession : strings.sessions.archiveSession,
      icon: wasArchived
        ? <OfficialMenuIcons.unarchive size={16} color={colors.ink} />
        : <OfficialMenuIcons.archive size={16} color={colors.ink} />,
      onPress: () => {
        if (!interactive) return
        runAfterClose(() => onToggleArchive(target, wasArchived))
      },
    })
  }
  // 复制 Session ID 对所有会话可用
  menuActions.push({
    key: 'copy-session-id',
    label: strings.sessions.copySessionId,
    icon: <OfficialMenuIcons.copy size={16} color={colors.ink} />,
    onPress: () => {
      if (!interactive) return
      runAfterClose(() => onCopySessionId(target))
    },
  })

  return (
    <Modal
      transparent
      animationType="fade"
      visible={phase !== 'dismissing'}
      onRequestClose={() => {
        if (!interactive) return
        onClose()
      }}
      onDismiss={handleModalDismiss}
      statusBarTranslucent
    >
      <Pressable
        style={styles.menuBackdrop}
        disabled={!interactive}
        pointerEvents={interactive ? 'auto' : 'none'}
        onPress={() => {
          if (!interactive) return
          onClose()
        }}
      >
        <View style={styles.contextMenuCard} onStartShouldSetResponder={() => true}>
          <View style={styles.menuHeader}>
            <Text style={styles.menuTitle} numberOfLines={1}>
              {snapshot.sessionTitle}
            </Text>
          </View>

          {menuActions.map(action => (
            <MenuActionRow
              key={action.key}
              label={action.label}
              icon={action.icon}
              interactive={interactive}
              onPress={action.onPress}
              style={styles.menuItem}
              pressedStyle={styles.pressedBg}
              labelStyle={styles.menuItemText}
            />
          ))}
        </View>
      </Pressable>
    </Modal>
  )
}

const createStyles = (colors: ThemeColors) =>
  StyleSheet.create({
    pressedBg: { backgroundColor: colors.surfaceStrong },
    menuBackdrop: {
      flex: 1,
      backgroundColor: colors.modalBackdrop,
      justifyContent: 'center',
      alignItems: 'center',
      padding: spacing.md,
    },
    contextMenuCard: {
      width: '80%',
      maxWidth: 280,
      backgroundColor: colors.surface,
      borderRadius: radius.xl,
      borderWidth: colors.outlineWidth > 0 ? colors.outlineWidth : StyleSheet.hairlineWidth,
      borderColor: colors.outlineWidth > 0 ? colors.outline : colors.separator,
      paddingVertical: spacing.xs,
      ...floatingShadow(colors, 'high'),
    },
    menuHeader: {
      paddingHorizontal: spacing.md,
      paddingVertical: spacing.sm,
      borderBottomWidth: colors.outlineWidth > 0 ? colors.outlineWidth : StyleSheet.hairlineWidth,
      borderBottomColor: colors.outlineWidth > 0 ? colors.outline : colors.separator,
      marginBottom: spacing.xxs,
    },
    menuTitle: {
      ...type.caption,
      fontWeight: '600',
      color: colors.muted,
    },
    menuItem: {
      flexDirection: 'row',
      alignItems: 'center',
      minHeight: 48,
      paddingHorizontal: spacing.lg,
      gap: spacing.md,
    },
    menuItemText: {
      ...type.body,
      color: colors.ink,
      flex: 1,
    },
  })
