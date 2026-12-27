import { Platform, StyleSheet } from 'react-native'
import { continuousRadius, elevationStyle, tabularNumsStyle } from '../../ui/platform-style'
import { DRAWER_FULL_CONTENT_MAX_WIDTH } from '../../ui/responsive'
import { floatingShadow, hexToRgba, radius, spacing, type } from '../../ui/theme'
import type { ThemeColors } from '../../ui/theme-context'

// Android can ellipsize single-line text at its measured intrinsic width.
// Give names the space left after the fixed controls and counts.
const nameWidth = Platform.OS === 'android' ? { flex: 1, minWidth: 0 } : { flexShrink: 1 }

export const sessionIconSize = 16
export const nestedSessionIndent = (depth: number) => spacing.sm + depth * 14

export const createStyles = (colors: ThemeColors) => {
  const highContrast = colors.outlineWidth > 0
  const boundaryWidth = highContrast ? colors.outlineWidth : StyleSheet.hairlineWidth
  const boundaryColor = highContrast ? colors.outline : colors.separator
  const floatingPillBg = highContrast ? colors.elevated : hexToRgba(colors.elevated, 0.94)

  return StyleSheet.create({
    searchStatus: { color: colors.muted, paddingHorizontal: spacing.lg, paddingVertical: spacing.sm },
    searchResult: {
      paddingHorizontal: spacing.lg,
      paddingVertical: spacing.sm,
      gap: spacing.xs,
      borderBottomWidth: boundaryWidth,
      borderBottomColor: boundaryColor,
    },
    drawerHost: { zIndex: 20 },
    drawerHostHidden: { opacity: 0 },
    overlayContainer: { flex: 1 },
    overlay: { flex: 1, backgroundColor: colors.scrim },
    // With a real blur target the scrim comes from GlassBackdrop instead, so
    // the overlay itself stays clear and the frosted layer fades with it.
    overlayGlass: { backgroundColor: 'transparent' },
    overlayCapped: { backgroundColor: colors.modalBackdrop },
    drawer: { flex: 1, width: '100%', maxWidth: '100%', backgroundColor: colors.background, overflow: 'hidden' },
    overlayDrawerShell: { flex: 1, width: '100%', maxWidth: '100%', backgroundColor: colors.background },
    drawerEdgeBorder: {
      borderRightWidth: boundaryWidth,
      borderRightColor: boundaryColor,
    },
    drawerCapped: {
      borderTopRightRadius: radius.xl,
      borderBottomRightRadius: radius.xl,
      shadowColor: colors.shadow,
      shadowOffset: { width: 4, height: 0 },
      shadowOpacity: 0.14,
      shadowRadius: 16,
      elevation: 8,
    },
    drawerCappedDark: { backgroundColor: colors.surface },
    drawerHiddenShadow: { elevation: 0, shadowOpacity: 0 },
    drawerClip: { flex: 1, overflow: 'hidden' },
    drawerClipCapped: { borderTopRightRadius: radius.xl, borderBottomRightRadius: radius.xl },
    inlineDrawer: {
      width: '100%',
      maxWidth: '100%',
      borderRadius: 0,
      borderRightWidth: boundaryWidth,
      borderRightColor: boundaryColor,
    },
    container: { flex: 1 },
    centeredColumn: { width: '100%', maxWidth: DRAWER_FULL_CONTENT_MAX_WIDTH, alignSelf: 'center' },

    // 顶部栏：左侧品牌名，右侧 DS-Bot/DSH 切换与「筛选 + 设置 + 更多」悬浮胶囊
    topDeviceBar: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.xs,
      minHeight: 58,
      paddingLeft: spacing.lg,
      paddingRight: spacing.md,
      paddingTop: spacing.xs,
      paddingBottom: spacing.sm,
    },
    topDeviceBarInline: {
      paddingLeft: spacing.md,
      paddingRight: spacing.sm,
      gap: 6,
    },
    brandTitleSlot: {
      flex: 1,
      minWidth: 0,
      minHeight: 40,
      justifyContent: 'center',
    },
    brandTitle: {
      ...type.heading,
      fontSize: 19,
      lineHeight: 24,
      fontWeight: '700',
      letterSpacing: -0.2,
      color: colors.ink,
      textAlign: 'left',
    },
    deviceIconWrap: {
      width: 20,
      height: 20,
      alignItems: 'center',
      justifyContent: 'center',
      position: 'relative',
      flexShrink: 0,
    },
    popoverDeviceStatusDot: {
      position: 'absolute',
      top: -1,
      right: -2,
      width: 8,
      height: 8,
      borderRadius: 4,
      borderWidth: 1.5,
      borderColor: colors.surface,
    },
    topRightGroup: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 8,
      flexShrink: 0,
    },
    headerActionsPill: {
      flexDirection: 'row',
      alignItems: 'center',
      height: 40,
      paddingHorizontal: 3,
      ...continuousRadius(radius.pill),
      backgroundColor: colors.elevated,
      borderWidth: boundaryWidth,
      borderColor: boundaryColor,
      ...floatingShadow(colors),
    },
    headerActionsPillInline: {
      height: 40,
      paddingHorizontal: 2,
    },
    headerActionBtn: {
      width: 34,
      height: 34,
      borderRadius: radius.pill,
      alignItems: 'center',
      justifyContent: 'center',
    },
    headerActionBtnInline: {
      width: 32,
      height: 32,
    },

    drawerErrorBanner: { marginHorizontal: spacing.md, marginBottom: spacing.xs },
    favoritesWrap: {
      paddingHorizontal: spacing.md,
      paddingBottom: spacing.sm,
      gap: 2,
    },
    workspaceSmallBtn: {
      width: 32,
      height: 32,
      borderRadius: radius.pill,
      alignItems: 'center',
      justifyContent: 'center',
    },

    sectionList: { flex: 1 },
    // 列表底部留白，确保最后一条会话能滚出底部悬浮栏上方
    listContainer: {
      paddingTop: spacing.xxs,
      paddingBottom: 92,
    },

    // 扁平化工作区标题行
    workspaceRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      paddingHorizontal: spacing.md,
      paddingTop: spacing.sm,
      paddingBottom: spacing.xs,
      minHeight: 36,
      marginTop: spacing.xs,
    },
    workspaceRowLeft: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.xs,
      flex: 1,
      minWidth: 0,
    },
    workspaceRowTitle: {
      ...type.small,
      fontSize: 14,
      lineHeight: 20,
      fontWeight: '500',
      color: colors.muted,
      ...nameWidth,
    },
    workspaceCountText: {
      ...type.caption,
      fontSize: 12,
      color: colors.subtle,
      ...tabularNumsStyle,
    },
    workspaceRowRight: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      paddingLeft: spacing.xs,
      flexShrink: 0,
    },

    // 扁平化会话列表行
    sessionRow: {
      flexDirection: 'row',
      alignItems: 'center',
      paddingLeft: spacing.md,
      paddingRight: spacing.md,
      paddingVertical: 10,
      minHeight: 46,
      marginHorizontal: spacing.xs,
      ...continuousRadius(radius.lg),
      backgroundColor: 'transparent',
      borderTopWidth: 0,
      borderRightWidth: 0,
      borderBottomWidth: 0,
      borderLeftWidth: 0,
      borderColor: colors.outline,
      overflow: 'hidden',
    },
    sessionRowIndented: {
      paddingLeft: spacing.lg + spacing.xs,
    },
    sessionRowSelected: {
      backgroundColor: colors.primarySoft,
      ...(highContrast
        ? {
            borderTopWidth: colors.outlineWidth,
            borderRightWidth: colors.outlineWidth,
            borderBottomWidth: colors.outlineWidth,
            borderLeftWidth: colors.outlineWidth,
            borderColor: colors.outline,
          }
        : {}),
    },
    sessionRowDragging: {
      backgroundColor: colors.surfaceStrong,
      borderTopWidth: 1,
      borderRightWidth: 1,
      borderBottomWidth: 1,
      borderLeftWidth: 1,
      borderColor: colors.primary,
      borderTopColor: colors.primary,
      opacity: 0.9,
    },
    dropTargetAbove: {
      borderTopWidth: 2,
      borderTopColor: colors.primary,
    },
    dropTargetBelow: {
      borderBottomWidth: 2,
      borderBottomColor: colors.primary,
    },
    sessionText: {
      ...type.body,
      fontSize: 16,
      lineHeight: 22,
      fontWeight: '400',
      color: colors.ink,
      flex: 1,
      marginRight: spacing.sm,
    },
    sessionTextEmphasis: {
      fontWeight: '600',
    },
    sessionTextSelected: {
      color: colors.primary,
    },
    handoffBadgeSlot: { marginRight: spacing.xs, flexShrink: 0 },
    pinIndicator: { marginRight: spacing.xs, alignItems: 'center', justifyContent: 'center', flexShrink: 0 },
    trailingMetaSlot: {
      minWidth: 20,
      alignItems: 'flex-end',
      justifyContent: 'center',
      flexShrink: 0,
    },
    timeText: {
      ...type.caption,
      fontSize: 13,
      lineHeight: 18,
      color: colors.muted,
      ...tabularNumsStyle,
    },
    unreadDot: {
      width: 8,
      height: 8,
      borderRadius: 4,
    },
    runningGlyphGrid: {
      width: 12,
      height: 12,
      flexDirection: 'row',
      flexWrap: 'wrap',
      alignContent: 'space-between',
      justifyContent: 'space-between',
    },
    runningGlyphDot: {
      width: 4.5,
      height: 4.5,
      borderRadius: 2.25,
    },

    showMoreRow: {
      paddingLeft: spacing.lg + spacing.sm,
      paddingRight: spacing.md,
      paddingVertical: spacing.xs,
      minHeight: 36,
      marginHorizontal: spacing.xs,
      justifyContent: 'center',
      ...continuousRadius(radius.lg),
    },
    showMoreText: { ...type.caption, fontSize: 13, color: colors.muted, fontWeight: '500' },

    // 底部悬浮「新建会话 + 搜索」操作栏
    bottomFloatingBar: {
      position: 'absolute',
      left: 0,
      right: 0,
      bottom: 0,
      paddingHorizontal: spacing.md,
      paddingTop: spacing.xs,
      paddingBottom: spacing.md,
      zIndex: 15,
    },
    bottomFloatingBarWithInset: {
      paddingBottom: spacing.xs,
    },
    bottomActionStack: {
      position: 'relative',
      height: 50,
      justifyContent: 'center',
    },
    bottomActionRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.sm,
    },
    floatingSearchOverlay: {
      position: 'absolute',
      left: 0,
      right: 0,
      top: 0,
      bottom: 0,
      justifyContent: 'center',
    },
    newSessionPill: {
      flex: 1,
      minWidth: 0,
      height: 50,
      paddingHorizontal: 20,
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.xs,
      ...continuousRadius(radius.pill),
      backgroundColor: floatingPillBg,
      borderWidth: boundaryWidth,
      borderColor: boundaryColor,
      ...floatingShadow(colors, 'high'),
    },
    newSessionPillDisabled: {
      opacity: highContrast ? 0.85 : 0.6,
    },
    newSessionPillText: {
      ...type.body,
      fontSize: 15.5,
      lineHeight: 20,
      fontWeight: '500',
      color: colors.ink,
      flexShrink: 1,
      minWidth: 0,
    },
    newSessionPillTextDisabled: {
      color: colors.muted,
    },
    floatingCircleBtn: {
      width: 50,
      height: 50,
      borderRadius: 25,
      alignItems: 'center',
      justifyContent: 'center',
      flexShrink: 0,
      backgroundColor: floatingPillBg,
      borderWidth: boundaryWidth,
      borderColor: boundaryColor,
      ...floatingShadow(colors, 'high'),
    },
    floatingSearchPill: {
      flex: 1,
      minWidth: 0,
      height: 50,
      paddingHorizontal: spacing.md,
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.xs,
      ...continuousRadius(radius.pill),
      backgroundColor: colors.elevated,
      borderWidth: highContrast ? colors.outlineWidth : 1,
      borderColor: highContrast ? colors.outline : colors.border,
      ...floatingShadow(colors, 'high'),
    },
    floatingSearchInput: {
      flex: 1,
      ...type.body,
      fontSize: 15,
      color: colors.ink,
      paddingVertical: 0,
    },
    searchClearBtn: {
      width: 24,
      height: 24,
      borderRadius: 12,
      alignItems: 'center',
      justifyContent: 'center',
    },
    floatingPillPressed: {
      backgroundColor: colors.surfaceStrong,
      opacity: highContrast ? 0.94 : 0.9,
    },

    pressedBg: { backgroundColor: colors.surfaceStrong },
    pressedFade: { opacity: highContrast ? 0.92 : 0.72 },

    // 浮窗覆盖层：铺满抽屉内容区，作为唯一命中层，避免跨父级层级问题
    popoverLayer: {
      ...StyleSheet.absoluteFill,
      zIndex: 999,
    },
    configPopover: {
      position: 'absolute',
      width: 268,
      backgroundColor: colors.surface,
      borderRadius: radius.xl,
      padding: spacing.sm + 4,
      borderWidth: boundaryWidth,
      borderColor: boundaryColor,
      ...floatingShadow(colors, 'high'),
      zIndex: 1000,
    },
    popoverDeviceHeaderRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 4,
    },
    popoverDeviceSwitchBtn: {
      flex: 1,
      minWidth: 0,
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.xs,
      paddingVertical: 7,
      paddingHorizontal: 6,
      borderRadius: radius.md,
    },
    popoverDeviceInfoBtn: {
      width: 30,
      height: 30,
      borderRadius: 15,
      alignItems: 'center',
      justifyContent: 'center',
      flexShrink: 0,
    },
    popoverSegStack: {
      gap: 8,
      paddingVertical: 2,
    },
    popoverSegBlock: {
      gap: 4,
    },
    popoverSegLabel: {
      ...type.caption,
      fontSize: 11,
      lineHeight: 14,
      color: colors.muted,
      fontWeight: '600',
      paddingHorizontal: 2,
    },
    popoverSegTrack: {
      flexDirection: 'row',
      alignItems: 'center',
      padding: 2,
      borderRadius: radius.md,
      backgroundColor: colors.surfaceStrong,
      borderWidth: highContrast ? colors.outlineWidth : 0,
      borderColor: colors.outline,
      gap: 2,
    },
    popoverSegBtn: {
      flex: 1,
      minHeight: 28,
      paddingHorizontal: 6,
      borderRadius: radius.sm,
      alignItems: 'center',
      justifyContent: 'center',
    },
    popoverSegBtnActive: {
      backgroundColor: colors.elevated,
      borderWidth: highContrast ? colors.outlineWidth : StyleSheet.hairlineWidth,
      borderColor: highContrast ? colors.outline : colors.separator,
      ...floatingShadow(colors, 'low'),
    },
    popoverSegText: {
      ...type.caption,
      fontSize: 12,
      lineHeight: 16,
      fontWeight: '500',
      color: colors.muted,
      textAlign: 'center',
    },
    popoverSegTextActive: {
      color: colors.ink,
      fontWeight: '600',
    },
    popoverActionRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.xs,
      paddingVertical: 7,
      paddingHorizontal: 6,
      borderRadius: radius.md,
    },
    modalItemText: { ...type.small, color: colors.ink, flex: 1, minWidth: 0 },
    modalItemValue: { ...type.caption, color: colors.muted, flexShrink: 0 },
    modalDivider: { height: StyleSheet.hairlineWidth, backgroundColor: colors.separator, marginVertical: 7 },

    archivedText: { color: colors.muted, fontStyle: 'italic' },

    renameBackdrop: {
      flex: 1,
      backgroundColor: colors.modalBackdrop,
      justifyContent: 'center',
      alignItems: 'center',
      padding: spacing.md,
    },
    renameCard: {
      width: '85%',
      maxWidth: 340,
      backgroundColor: colors.surface,
      borderRadius: radius.xl,
      padding: spacing.lg,
      borderWidth: boundaryWidth,
      borderColor: boundaryColor,
      ...floatingShadow(colors, 'high'),
    },
    renameModalTitle: {
      ...type.heading,
      color: colors.ink,
      fontWeight: '600',
    },
    renameInput: {
      borderRadius: radius.lg,
      paddingHorizontal: spacing.md,
      paddingVertical: spacing.sm,
      marginVertical: spacing.md,
      ...type.body,
      color: colors.ink,
      backgroundColor: colors.surface,
      borderWidth: 1,
      borderColor: highContrast ? colors.outline : colors.border,
    },
    renameErrorText: {
      ...type.caption,
      color: colors.ink,
      fontWeight: '600',
      marginBottom: spacing.sm,
    },
    renameButtonRow: {
      flexDirection: 'row',
      justifyContent: 'flex-end',
      gap: spacing.sm,
    },
    renameCancelBtn: {
      paddingVertical: 10,
      paddingHorizontal: spacing.lg,
      borderRadius: radius.pill,
      backgroundColor: colors.surfaceStrong,
    },
    renameCancelText: {
      ...type.small,
      color: colors.ink,
    },
    renameConfirmBtn: {
      paddingVertical: 10,
      paddingHorizontal: spacing.lg,
      borderRadius: radius.pill,
      backgroundColor: colors.primary,
    },
    renameConfirmText: {
      ...type.small,
      color: colors.onPrimary ?? colors.white,
      fontWeight: '600',
    },
    btnDisabled: {
      opacity: highContrast ? 0.85 : 0.5,
    },

    toastContainer: {
      position: 'absolute',
      bottom: 84,
      alignSelf: 'center',
      backgroundColor: colors.inverse,
      paddingVertical: 10,
      paddingHorizontal: 18,
      borderRadius: radius.pill,
      zIndex: 9999,
      ...elevationStyle(colors, 3),
    },
    toastText: {
      ...type.small,
      color: colors.onInverse,
      fontWeight: '500',
    },
    harnessLabel: {
      flex: 1,
    },
    harnessTrailing: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 4,
      flexShrink: 0,
    },
    harnessTrailingText: {
      ...type.small,
      fontSize: 13,
      lineHeight: 18,
      color: colors.muted,
      maxWidth: 100,
    },
    harnessHeader: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      paddingLeft: spacing.xs,
    },
    harnessTitle: {
      ...type.heading,
      fontSize: 18,
      color: colors.ink,
      fontWeight: '700',
    },
    harnessList: {
      paddingBottom: spacing.md,
    },
    harnessOptionRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      paddingHorizontal: spacing.md,
      paddingVertical: spacing.md,
    },
    harnessOptionDivider: {
      borderTopWidth: boundaryWidth,
      borderTopColor: boundaryColor,
    },
    harnessOptionInfo: {
      flex: 1,
      gap: 2,
      marginRight: spacing.sm,
    },
    harnessOptionName: {
      ...type.body,
      fontSize: 16,
      color: colors.ink,
    },
    harnessOptionNameActive: {
      fontWeight: '600',
      color: colors.primary,
    },
    harnessOptionDesc: {
      ...type.small,
      fontSize: 13,
      lineHeight: 18,
      color: colors.muted,
    },
  })
}
