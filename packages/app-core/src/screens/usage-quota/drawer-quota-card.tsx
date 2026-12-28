import { memo } from 'react'
import { Pressable, StyleSheet, Text, View } from 'react-native'
import { ChevronRight } from 'lucide-react-native'
import { strings } from '../../locales/i18n'
import { useUsageQuotaStore } from '../../state/usage-quota-store'
import { QuotaProviderMark } from '../../ui/brand-icons'
import { radius, spacing, type } from '../../ui/theme'
import { useTheme, type ThemeColors } from '../../ui/theme-context'
import { useThemedStyles } from '../../ui/use-themed-styles'
import { formatCurrencyBalance, formatQuotaStatusText, isLowBalanceWallet } from './format'
import { UsageQuotaColumns } from './quota-columns'

export interface DrawerQuotaCardProps {
  onOpen?: () => void
  animate?: boolean
}

/**
 * Compact usage & quota overview card inside the session navigation drawer.
 * Displays compact liquid tubes for active subscription sources and a summary
 * line for the official DeepSeek balance; tapping opens the full overview.
 * Hidden automatically when the Host lacks `usage.quota.v1` and has no cached snapshot.
 */
export const DrawerQuotaCard = memo(function DrawerQuotaCard({
  onOpen,
  animate = true,
}: DrawerQuotaCardProps) {
  const supported = useUsageQuotaStore(state => state.supported)
  const snapshot = useUsageQuotaStore(state => state.snapshot)
  const stale = useUsageQuotaStore(state => state.stale)
  const { colors } = useTheme()
  const styles = useThemedStyles(createStyles)

  if (onOpen === undefined) return null
  if (!supported && snapshot === undefined) return null

  const sources = snapshot?.sources ?? []
  const subscriptions = sources.filter(source => source.kind === 'subscription' && source.status === 'ready')
  const balanceSource = sources.find(source => source.kind === 'balance')
  const primaryWallet = balanceSource?.status === 'ready' ? balanceSource.balances?.[0] : undefined
  const hasVisibleContent = subscriptions.length > 0 || balanceSource !== undefined
  if (!hasVisibleContent) return null

  const lowBalance = primaryWallet !== undefined && isLowBalanceWallet(primaryWallet)
  const balanceText = primaryWallet !== undefined
    ? formatCurrencyBalance(primaryWallet.currency, primaryWallet.totalBalance)
    : balanceSource !== undefined
      ? formatQuotaStatusText(balanceSource.status)
      : undefined

  return (
    <View style={styles.wrapper}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={strings.usageQuota.title}
        onPress={onOpen}
        style={({ pressed }) => [styles.card, pressed && styles.cardPressed]}
      >
        <View style={styles.headerRow}>
          <Text style={styles.title} numberOfLines={1}>{strings.usageQuota.title}</Text>
          <View style={styles.headerRight}>
            {stale && (
              <Text style={styles.staleBadge} numberOfLines={1}>
                {strings.usageQuota.staleBadge}
              </Text>
            )}
            <ChevronRight size={15} color={colors.muted} />
          </View>
        </View>

        {subscriptions.length > 0 && (
          <UsageQuotaColumns
            sources={subscriptions.slice(0, 4)}
            compact
            stale={stale}
            animate={animate}
          />
        )}

        {balanceSource !== undefined && balanceText !== undefined && (
          <View style={[styles.balanceStrip, subscriptions.length > 0 && styles.balanceDivider]}>
            <View style={styles.balanceLeft}>
              <QuotaProviderMark provider={balanceSource.provider} size={14} color={colors.ink} />
              <Text style={styles.balanceLabel} numberOfLines={1}>
                {balanceSource.provider === 'deepseek'
                  ? strings.usageQuota.deepSeekBalanceLabel
                  : balanceSource.name}
              </Text>
            </View>
            <View style={styles.balanceRight}>
              {lowBalance && (
                <View style={styles.lowPill}>
                  <Text style={styles.lowPillText}>{strings.usageQuota.lowBalanceBadge}</Text>
                </View>
              )}
              <Text
                numberOfLines={1}
                style={[
                  styles.balanceAmount,
                  primaryWallet === undefined && styles.balanceMuted,
                  lowBalance && { color: colors.warning },
                ]}
              >
                {balanceText}
              </Text>
            </View>
          </View>
        )}
      </Pressable>
    </View>
  )
})

const createStyles = (colors: ThemeColors) => StyleSheet.create({
  wrapper: {
    paddingHorizontal: spacing.md,
    paddingBottom: spacing.sm,
  },
  card: {
    backgroundColor: colors.card,
    borderRadius: radius.xl,
    borderWidth: colors.outlineWidth > 0 ? colors.outlineWidth : StyleSheet.hairlineWidth,
    borderColor: colors.outlineWidth > 0 ? colors.outline : colors.separator,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    gap: spacing.xs,
  },
  cardPressed: {
    backgroundColor: colors.surfaceStrong,
  },
  headerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.xs,
  },
  headerRight: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
    flexShrink: 1,
  },
  title: {
    ...type.caption,
    fontWeight: '600',
    color: colors.ink,
  },
  staleBadge: {
    ...type.caption,
    fontSize: 11,
    lineHeight: 14,
    color: colors.warning,
    fontWeight: '500',
  },
  balanceStrip: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.sm,
    paddingTop: 2,
  },
  balanceDivider: {
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: colors.separator,
    paddingTop: spacing.xs,
    marginTop: 2,
  },
  balanceLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    flexShrink: 1,
  },
  balanceLabel: {
    ...type.caption,
    color: colors.muted,
    flexShrink: 1,
  },
  balanceRight: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  balanceAmount: {
    ...type.bodyStrong,
    color: colors.ink,
    fontVariant: ['tabular-nums'],
  },
  balanceMuted: {
    ...type.caption,
    fontWeight: '400',
    color: colors.muted,
  },
  lowPill: {
    backgroundColor: colors.warningSoft,
    paddingHorizontal: 6,
    paddingVertical: 1,
    borderRadius: radius.pill,
  },
  lowPillText: {
    ...type.caption,
    fontSize: 11,
    lineHeight: 14,
    color: colors.warning,
    fontWeight: '600',
  },
})
