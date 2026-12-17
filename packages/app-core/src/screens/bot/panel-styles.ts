import { StyleSheet } from 'react-native'
import { hexToRgba, radius } from '../../ui/theme'
import type { ThemeColors } from '../../ui/theme-context'

export const createSharedPanelStyles = (colors: ThemeColors) =>
  StyleSheet.create({
    browserContainer: {
      flex: 1,
      backgroundColor: colors.background,
    },
    browserBanner: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      paddingHorizontal: 14,
      paddingVertical: 9,
      backgroundColor: colors.grouped,
      borderBottomWidth: colors.outlineWidth > 0 ? colors.outlineWidth : StyleSheet.hairlineWidth,
      borderBottomColor: colors.outlineWidth > 0 ? colors.outline : colors.separator,
      gap: 10,
    },
    browserBannerHeld: {
      backgroundColor: colors.surfaceStrong,
    },
    browserBannerText: {
      flex: 1,
      fontSize: 13,
      fontWeight: '500',
      color: colors.ink,
    },
    browserBannerActions: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 8,
    },
    browserBannerBtn: {
      paddingHorizontal: 12,
      paddingVertical: 5,
      borderRadius: 8,
      backgroundColor: colors.surface,
      borderWidth: colors.outlineWidth > 0 ? colors.outlineWidth : StyleSheet.hairlineWidth,
      borderColor: colors.outlineWidth > 0 ? colors.outline : colors.separator,
    },
    browserBannerBtnText: {
      fontSize: 12,
      fontWeight: '600',
      color: colors.ink,
    },
    browserNavRow: {
      flexDirection: 'row',
      alignItems: 'center',
      paddingHorizontal: 8,
      paddingVertical: 8,
      gap: 4,
      backgroundColor: colors.background,
      borderBottomWidth: colors.outlineWidth > 0 ? colors.outlineWidth : StyleSheet.hairlineWidth,
      borderBottomColor: colors.outlineWidth > 0 ? colors.outline : colors.separator,
    },
    browserNavIconBtn: {
      width: 32,
      height: 32,
      borderRadius: 8,
      alignItems: 'center',
      justifyContent: 'center',
    },
    browserAddressBox: {
      flex: 1,
      flexDirection: 'row',
      alignItems: 'center',
      gap: 8,
      height: 36,
      paddingHorizontal: 12,
      borderRadius: 18,
      backgroundColor: colors.grouped,
    },
    browserAddressInput: {
      flex: 1,
      fontSize: 13,
      color: colors.ink,
      paddingVertical: 0,
    },
    browserViewport: {
      flex: 1,
      backgroundColor: colors.background,
    },
    browserBlankCanvas: {
      flex: 1,
      backgroundColor: colors.background,
    },
    groupCard: {
      backgroundColor: colors.cardOpaque,
      borderRadius: 16,
      overflow: 'hidden',
      borderWidth: colors.outlineWidth > 0 ? colors.outlineWidth : StyleSheet.hairlineWidth,
      borderColor: colors.outlineWidth > 0 ? colors.outline : colors.separator,
    },
    emptyCardRow: {
      paddingVertical: 22,
      paddingHorizontal: 16,
      alignItems: 'center',
      justifyContent: 'center',
    },
    listRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 12,
      paddingHorizontal: 15,
      paddingVertical: 13,
    },
    rowTitle: {
      fontSize: 15,
      fontWeight: '500',
      color: colors.ink,
    },
    rowSub: {
      fontSize: 12,
      color: colors.muted,
    },
    divider: {
      height: StyleSheet.hairlineWidth,
      backgroundColor: colors.separator,
      marginLeft: 15,
    },
    helperNote: {
      fontSize: 13,
      lineHeight: 19,
      color: colors.muted,
      paddingHorizontal: 4,
    },
    mutedText: {
      fontSize: 14,
      color: colors.muted,
    },
    errorText: {
      fontSize: 13,
      color: colors.danger,
      paddingHorizontal: 4,
    },
    softActionBtn: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 6,
      paddingHorizontal: 14,
      paddingVertical: 8,
      borderRadius: 10,
      backgroundColor: colors.cardOpaque,
      borderWidth: colors.outlineWidth > 0 ? colors.outlineWidth : StyleSheet.hairlineWidth,
      borderColor: colors.outlineWidth > 0 ? colors.outline : colors.separator,
    },
    softActionBtnText: {
      fontSize: 13,
      fontWeight: '600',
      color: colors.ink,
    },
    choicePill: {
      paddingHorizontal: 12,
      paddingVertical: 6,
      borderRadius: 999,
      backgroundColor: colors.grouped,
    },
    choicePillActive: {
      backgroundColor: colors.primary,
    },
    choicePillText: {
      fontSize: 13,
      fontWeight: '500',
      color: colors.ink,
    },
    choicePillTextActive: {
      color: colors.onPrimary ?? colors.white,
      fontWeight: '600',
    },
    input: {
      backgroundColor: colors.grouped,
      borderRadius: radius.md,
      paddingHorizontal: 12,
      paddingVertical: 10,
      fontSize: 14,
      color: colors.ink,
    },
    fieldLabel: {
      fontSize: 12,
      fontWeight: '600',
      color: colors.muted,
    },
    sectionSubHeader: {
      fontSize: 15,
      fontWeight: '600',
      color: colors.ink,
    },
    iconHit: {
      padding: 6,
    },
    dangerConfirmPill: {
      paddingHorizontal: 10,
      paddingVertical: 4,
      borderRadius: 999,
      backgroundColor: colors.dangerSoft,
      borderWidth: colors.outlineWidth > 0 ? colors.outlineWidth : StyleSheet.hairlineWidth,
      borderColor: colors.dangerBorder ?? hexToRgba(colors.danger, 0.65),
    },
    sheetHeader: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
    },
    sheetTitle: {
      fontSize: 17,
      fontWeight: '700',
      color: colors.ink,
    },
    memoryAskBar: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 10,
      paddingHorizontal: 16,
      paddingVertical: 10,
      borderTopWidth: colors.outlineWidth > 0 ? colors.outlineWidth : StyleSheet.hairlineWidth,
      borderTopColor: colors.outlineWidth > 0 ? colors.outline : colors.separator,
      backgroundColor: colors.background,
    },
    sendCircleBtn: {
      width: 38,
      height: 38,
      borderRadius: 19,
      backgroundColor: colors.primary,
      alignItems: 'center',
      justifyContent: 'center',
    },
    sendCircleBtnPressed: {
      backgroundColor: colors.primaryPressed,
      opacity: colors.outlineWidth > 0 ? 0.92 : 0.85,
    },
    sendCircleBtnDisabled: {
      backgroundColor: colors.surfaceStrong,
    },
  })

export type SharedPanelStyles = ReturnType<typeof createSharedPanelStyles>
