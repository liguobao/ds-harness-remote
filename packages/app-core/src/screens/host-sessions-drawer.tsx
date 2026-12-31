import { memo, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Animated, AppState, Pressable, StyleSheet, View } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { GlassBackdrop } from '../ui/components'
import { useTheme } from '../ui/theme-context'
import { useThemedStyles } from '../ui/use-themed-styles'
import { WINDOW_SIZE_MEDIUM, resolveOverlayDrawerWidth, resolveTopInset, useResponsiveLayout } from '../ui/responsive'
import { createStoreGate, type StoreGate } from '../lib/gated-store'
import type { WorkspacePluginId } from '../plugins/types'
import { isDrawerHostHidden } from './bot/popover-menu'
import { BotModalsGate } from './bot-sidebar-section'
import { BotTeamLoadBridge } from './host-sessions-drawer/harness-picker-modal'
import { HostSessionsDrawerBody } from './host-sessions-drawer/host-sessions-drawer-body'
import { createStyles } from './host-sessions-drawer/styles'
import type { HostSessionsDrawerProps } from './host-sessions-drawer/types'
import { useDrawerOverlayMotion } from './host-sessions-drawer/use-drawer-overlay-motion'
import { resetDrawerPreferencesMemoryForTesting } from './host-sessions-drawer/use-drawer-preferences'

export { isDrawerHostHidden, resetDrawerPreferencesMemoryForTesting, type HostSessionsDrawerProps }

export const HostSessionsDrawer = memo(function HostSessionsDrawer({
  onClose,
  onOpenWorkspaces: _onOpenWorkspaces,
  onOpenDeviceInfo,
  onSelect,
  onHandoffSession,
  onNewSession: _onNewSession,
  onOpenAutomationTasks,
  onOpenPlugins,
  onOpenHostSwitcher,
  onOpenAttentionInbox,
  onOpenSettings,
  onOpenAbout,
  activePluginId,
  onActivePluginChange,
  onSelectPluginItem,
  onOpenPluginSettings,
  inline = false,
  open = true,
  active = true,
  errorBannerVisible = true,
  dismissible = true,
  entrance = 'immediate',
  backRef,
  closeRef,
  onUnlockDismissible,
  backdropBlurTarget,
  motionController,
  draggingOpen = false,
}: HostSessionsDrawerProps) {
  const visible = inline || open || draggingOpen
  const [appForeground, setAppForeground] = useState(() => (AppState.currentState ?? 'active') === 'active')
  useEffect(() => {
    const subscription = AppState.addEventListener?.('change', nextState => {
      setAppForeground(nextState === 'active')
    })
    return () => {
      subscription?.remove()
    }
  }, [])
  const gateRef = useRef<StoreGate | null>(null)
  if (gateRef.current === null) {
    gateRef.current = createStoreGate(visible)
  }
  const gate = gateRef.current

  // React runs child layout effects before parent layout effects, so
  // `HostSessionsDrawerBody` must not assume store-derived values are already
  // refreshed inside a child `useLayoutEffect`; `useSyncExternalStore` forces a
  // synchronous pre-paint re-render here when `gate.setActive(true)` flushes.
  useLayoutEffect(() => {
    gate.setActive(visible)
  }, [gate, visible])

  const bodyResetRef = useRef<(() => void) | undefined>(undefined)
  const bodyBackRef = useRef<(() => boolean) | undefined>(undefined)
  const dragActiveRef = useRef(false)
  const [activeDrawerPlugin, setActiveDrawerPlugin] = useState<WorkspacePluginId | undefined>(activePluginId)

  const layout = useResponsiveLayout()
  const { scheme } = useTheme()
  const styles = useThemedStyles(createStyles)
  const insets = useSafeAreaInsets()
  const topInset = resolveTopInset(insets.top)

  // 手势与抽屉动画。宽窗口下抽屉宽度封顶（DRAWER_MAX_WIDTH），手机仍全宽。
  // 不可关闭态（冷启动/切 Host）保持全宽背景并用居中列限宽，避免右侧露出
  // 点不动的假遮罩，也不把列表行拉成超长白条。
  const screenWidth = layout.width
  const drawerWidth = resolveOverlayDrawerWidth(screenWidth, dismissible)
  const cappedDrawer = !inline && drawerWidth < screenWidth
  const fullWidthCentered = !inline && !dismissible && screenWidth >= WINDOW_SIZE_MEDIUM

  const motion = useDrawerOverlayMotion({
    inline,
    open,
    dismissible,
    immediateMount: entrance === 'immediate',
    drawerWidth,
    gate,
    onClose,
    onUnlockDismissible,
    backRef,
    closeRef,
    bodyResetRef,
    bodyBackRef,
    dragActiveRef,
    motionController,
    draggingOpen,
  })

  const animateVisible = active && appForeground && (inline || draggingOpen || (open && !motion.closing))

  const body = (
    <HostSessionsDrawerBody
      visible={visible}
      animateVisible={animateVisible}
      inline={inline}
      hasBottomInset={insets.bottom > 0}
      errorBannerVisible={errorBannerVisible && visible}
      gate={gate}
      fullWidthCentered={fullWidthCentered}
      screenWidth={screenWidth}
      drawerWidth={drawerWidth}
      insetsLeft={insets.left}
      insetsRight={insets.right}
      topInset={topInset}
      activePluginId={activePluginId}
      onClose={motion.stableOnClose}
      onOpenDeviceInfo={onOpenDeviceInfo}
      onHandoffSession={onHandoffSession}
      onSelect={onSelect}
      onOpenAutomationTasks={onOpenAutomationTasks}
      onOpenPlugins={onOpenPlugins}
      onOpenHostSwitcher={onOpenHostSwitcher}
      onOpenAttentionInbox={onOpenAttentionInbox}
      onOpenSettings={onOpenSettings}
      onOpenAbout={onOpenAbout}
      onActivePluginChange={onActivePluginChange}
      onSelectPluginItem={onSelectPluginItem}
      onOpenPluginSettings={onOpenPluginSettings}
      smoothClose={motion.smoothClose}
      releaseFreeze={motion.releaseFreeze}
      resetRef={bodyResetRef}
      backOverlayRef={bodyBackRef}
      dragActiveRef={dragActiveRef}
      onActiveDrawerPluginChange={setActiveDrawerPlugin}
    />
  )

  if (inline) {
    return (
      <View style={[styles.drawer, styles.inlineDrawer, { paddingTop: topInset, paddingBottom: insets.bottom }]}>
        {body}
        <BotTeamLoadBridge enabled={visible && activeDrawerPlugin === 'ds-bot'} />
        <BotModalsGate visible={visible} />
      </View>
    )
  }

  const drawerHidden = isDrawerHostHidden(inline, open, motion.closing, draggingOpen)
  const drawerInteractive = open && !motion.closing
  const showGlassBackdrop = Boolean(backdropBlurTarget && !drawerHidden)

  return (
    <Animated.View
      collapsable={false}
      style={[StyleSheet.absoluteFill, styles.drawerHost, { opacity: motion.hostOpacity }]}
      pointerEvents={drawerInteractive ? 'box-none' : 'none'}
      accessibilityElementsHidden={!drawerInteractive}
      importantForAccessibility={drawerInteractive ? 'auto' : 'no-hide-descendants'}
    >
      <View style={styles.overlayContainer} {...motion.drawerTouchProps}>
        <Animated.View
          pointerEvents={drawerInteractive ? 'auto' : 'none'}
          style={[
            StyleSheet.absoluteFill,
            styles.overlay,
            showGlassBackdrop && styles.overlayGlass,
            cappedDrawer && styles.overlayCapped,
            { opacity: motion.overlayOpacity },
          ]}
        >
          {showGlassBackdrop && <GlassBackdrop blurTarget={backdropBlurTarget} />}
          <Pressable style={StyleSheet.absoluteFill} accessibilityRole="button" onPress={motion.handleBackdropPress} />
        </Animated.View>
        <Animated.View
          accessibilityViewIsModal={drawerInteractive}
          pointerEvents={drawerInteractive ? 'auto' : 'none'}
          style={[
            styles.overlayDrawerShell,
            {
              width: drawerWidth,
              maxWidth: drawerWidth,
              transform: [{ translateX: motion.translateX }],
            },
            !cappedDrawer && styles.drawerEdgeBorder,
            // Capped overlay drawer floats above the dimmed conversation with
            // rounded trailing corners and a soft right-side shadow; keep
            // overflow unclipped on this shell so iOS preserves the shadow.
            // Dark mode lifts the floating surface to `colors.surface` so the
            // drawer edge stays distinct against the dark scrim without a border.
            cappedDrawer && styles.drawerCapped,
            cappedDrawer && scheme === 'dark' && styles.drawerCappedDark,
            cappedDrawer && drawerHidden && styles.drawerHiddenShadow,
          ]}
        >
          <View
            style={[
              styles.drawerClip,
              { paddingTop: topInset, paddingBottom: insets.bottom },
              cappedDrawer && styles.drawerClipCapped,
            ]}
          >
            {body}
          </View>
        </Animated.View>
      </View>
      <BotTeamLoadBridge enabled={visible && activeDrawerPlugin === 'ds-bot'} />
      <BotModalsGate visible={visible} />
    </Animated.View>
  )
})
