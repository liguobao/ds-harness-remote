import { StyleSheet } from 'react-native'
import { radius, spacing } from '../../../ui/theme'
import type { ThemeColors } from '../../../ui/theme-context'

export const createStyles = (colors: ThemeColors) =>
  StyleSheet.create({
    root: {
      flex: 1,
      backgroundColor: colors.background,
    },
    contentColumn: {
      width: '100%',
      alignSelf: 'center',
    },
    subpageColumn: {
      gap: spacing.sm,
    },
    botListRow: {
      flexDirection: 'row',
      alignItems: 'center',
      paddingLeft: spacing.md,
      paddingRight: spacing.xs,
      paddingVertical: 12,
    },
    botListMain: {
      flex: 1,
      flexDirection: 'row',
      alignItems: 'center',
      gap: 12,
      minWidth: 0,
      paddingRight: spacing.xs,
    },
    rowActionWrap: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.xs,
      marginLeft: spacing.xs,
    },
    rowActionDivider: {
      width: StyleSheet.hairlineWidth,
      height: 22,
      backgroundColor: colors.separator,
    },
    rowDeleteBtn: {
      width: 36,
      height: 36,
      borderRadius: radius.pill,
      alignItems: 'center',
      justifyContent: 'center',
    },
    rowDeleteBtnPressed: {
      backgroundColor: colors.surfaceStrong,
    },
    statusBadge: {
      paddingHorizontal: 8,
      paddingVertical: 3,
      borderRadius: radius.pill,
      backgroundColor: colors.grouped,
    },
    statusBadgeReady: {
      backgroundColor: colors.surfaceStrong,
    },
    statusBadgeText: {
      fontSize: 11.5,
      fontWeight: '600',
      color: colors.muted,
    },
    errorBanner: {
      fontSize: 13.5,
      lineHeight: 19,
      color: colors.danger,
      paddingHorizontal: 14,
      paddingVertical: 10,
      borderRadius: radius.md,
      backgroundColor: colors.dangerSoft,
    },
  })

export type DsBotSettingsStyles = ReturnType<typeof createStyles>
