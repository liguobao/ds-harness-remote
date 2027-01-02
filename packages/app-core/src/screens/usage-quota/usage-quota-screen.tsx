import { useCallback, useEffect, useMemo, useState } from 'react'
import { ActivityIndicator, StyleSheet, Text, View } from 'react-native'
import { AlertTriangle, ChartColumn, ChartBar, RefreshCw } from 'lucide-react-native'
import {
  computeQuotaPace,
  quotaCycleRemainingPercent,
  quotaLevelFromUsed,
  quotaRemainingPercent,
  type UsageQuotaSource,
} from '@ds-harness-remote/protocol'
import { strings } from '../../locales/i18n'
import { browsePreference, useBrowseMemory } from '../../services/browse-memory'
import { useAppStore } from '../../state/store'
import { useUsageQuotaStore } from '../../state/usage-quota-store'
import { QuotaProviderMark } from '../../ui/brand-icons'
import { BlurHeaderFrame, IconButton, Screen, TopBar } from '../../ui/components'
import { SETTINGS_DETAIL_MAX_WIDTH } from '../../ui/responsive'
import { radius, spacing, type } from '../../ui/theme'
import { useTheme, type ThemeColors } from '../../ui/theme-context'
import { useThemedStyles } from '../../ui/use-themed-styles'
import {
  aggregateSessionTokens,
  formatCompactTokens,
  formatCurrencyBalance,
  formatQuotaStatusText,
  formatResetAbsoluteTime,
  formatResetCountdownLine,
  formatUpdatedClock,
  formatWindowTitle,
  isLowBalanceWallet,
} from './format'
import { UsageQuotaColumns } from './quota-columns'
import { QuotaProgressBar } from './quota-tube'

export function UsageQuotaScreen({
  active = true,
  onBack,
}: {
  active?: boolean
  onBack: () => void
}) {
  const { colors } = useTheme()
  const styles = useThemedStyles(createStyles)
  const language = useAppStore(state => state.language)
  const selectedDevice = useAppStore(state => state.selectedDevice)
  const connected = useAppStore(state => state.connection.phase === 'connected')
  const sessions = useAppStore(state => state.sessions)
  const messages = useAppStore(state => state.messages)

  const supported = useUsageQuotaStore(state => state.supported)
  const snapshot = useUsageQuotaStore(state => state.snapshot)
  const loading = useUsageQuotaStore(state => state.loading)
  const refreshing = useUsageQuotaStore(state => state.refreshing)
  const stale = useUsageQuotaStore(state => state.stale)
  const refresh = useUsageQuotaStore(state => state.refresh)

  const chartView = useBrowseMemory(state => state.quotaChartView)
  const [selectedSourceId, setSelectedSourceId] = useState<string | undefined>(undefined)
  const [now, setNow] = useState(Date.now)

  useEffect(() => {
    if (!active) return
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 60_000)
    return () => clearInterval(timer)
  }, [active])

  const handleManualRefresh = useCallback(() => {
    void refresh({ force: true })
  }, [refresh])

  const sources = useMemo(() => snapshot?.sources ?? [], [snapshot?.sources])
  const subscriptionSources = useMemo(
    () => sources.filter(source => source.kind === 'subscription'),
    [sources],
  )
  const readySubscriptions = useMemo(
    () => subscriptionSources.filter(source => source.status === 'ready'),
    [subscriptionSources],
  )
  const unreadySubscriptions = useMemo(
    () => subscriptionSources.filter(source => source.status !== 'ready'),
    [subscriptionSources],
  )
  const balanceSources = useMemo(
    () => sources.filter(source => source.kind === 'balance'),
    [sources],
  )

  const details = !chartView
    ? readySubscriptions
    : readySubscriptions.filter(source => source.id === selectedSourceId)

  const tokenOverview = useMemo(
    () => aggregateSessionTokens(sessions, messages),
    [sessions, messages],
  )

  const updatedTime = formatUpdatedClock(snapshot?.fetchedAt, language)
  const canRefresh = connected && supported

  return (
    <View style={styles.flex}>
      <BlurHeaderFrame
        header={
          <TopBar
            title={strings.usageQuota.title}
            subtitle={selectedDevice?.name}
            onBack={onBack}
            action={
              canRefresh ? (
                <IconButton
                  icon={RefreshCw}
                  label={refreshing ? strings.usageQuota.refreshing : strings.usageQuota.refresh}
                  disabled={refreshing}
                  onPress={handleManualRefresh}
                />
              ) : undefined
            }
          />
        }
      >
        <Screen
          refreshing={canRefresh && refreshing}
          onRefresh={canRefresh ? handleManualRefresh : undefined}
        >
          <View style={styles.column}>
          {stale && snapshot !== undefined && (
            <View accessibilityRole="alert" style={styles.staleBanner}>
              <AlertTriangle size={15} color={colors.warning} />
              <Text style={styles.staleBannerText}>{strings.usageQuota.staleBanner}</Text>
            </View>
          )}

          {!connected && snapshot === undefined ? (
            <View style={styles.emptyCard}>
              <Text style={styles.emptyTitle}>{strings.usageQuota.title}</Text>
              <Text style={styles.emptyBody}>{strings.usageQuota.connectHostHint}</Text>
            </View>
          ) : !supported && snapshot === undefined ? (
            <View style={styles.emptyCard}>
              <Text style={styles.emptyTitle}>{strings.usageQuota.hostUnsupportedTitle}</Text>
              <Text style={styles.emptyBody}>{strings.usageQuota.hostUnsupportedBody}</Text>
            </View>
          ) : loading && snapshot === undefined ? (
            <View style={styles.loadingBox}>
              <ActivityIndicator color={colors.muted} />
            </View>
          ) : (
            <>
              {subscriptionSources.length > 0 && (
                <View style={styles.card}>
                  <View style={styles.cardHeader}>
                    <View style={styles.planHeading}>
                      <Text style={styles.cardTitle}>{strings.usageQuota.plansSection}</Text>
                      {updatedTime !== null && (
                        <Text style={styles.metaText}>{strings.usageQuota.updatedAt(updatedTime)}</Text>
                      )}
                    </View>
                    {readySubscriptions.length > 0 && (
                      <IconButton
                        dense
                        icon={chartView ? ChartBar : ChartColumn}
                        label={chartView ? strings.usageQuota.showList : strings.usageQuota.showChart}
                        onPress={() => {
                          setSelectedSourceId(undefined)
                          browsePreference({ quotaChartView: !chartView })
                        }}
                      />
                    )}
                  </View>

                  {chartView && readySubscriptions.length > 0 && (
                    <>
                      <UsageQuotaColumns
                        sources={readySubscriptions}
                        stale={stale}
                        animate={active}
                        selectedId={selectedSourceId}
                        onSelect={source => setSelectedSourceId(id => id === source.id ? undefined : source.id)}
                      />
                      <Text style={styles.tapHint}>{strings.usageQuota.tapTubeHint}</Text>
                    </>
                  )}

                  {details.map(source => (
                    <SubscriptionDetailPanel
                      key={source.id}
                      source={source}
                      nowMs={now}
                      language={language}
                    />
                  ))}

                  {unreadySubscriptions.map(source => (
                    <View key={source.id} style={styles.unreadyRow}>
                      <View style={styles.providerHeaderLeft}>
                        <QuotaProviderMark provider={source.provider} size={15} color={colors.muted} />
                        <Text style={styles.unreadyName}>{source.name}</Text>
                      </View>
                      <Text style={styles.unreadyStatus}>{formatQuotaStatusText(source.status)}</Text>
                    </View>
                  ))}
                </View>
              )}

              {balanceSources.length > 0 && (
                <View style={styles.card}>
                  <View style={styles.cardHeader}>
                    <Text style={styles.cardTitle}>{strings.usageQuota.balancesSection}</Text>
                    {subscriptionSources.length === 0 && updatedTime !== null && (
                      <Text style={styles.metaText}>{strings.usageQuota.updatedAt(updatedTime)}</Text>
                    )}
                  </View>
                  {balanceSources.map((source, idx) => (
                    <BalanceSourceBlock key={source.id} source={source} divider={idx > 0} />
                  ))}
                  <Text style={styles.footnote}>{strings.usageQuota.officialOnlyNote}</Text>
                </View>
              )}

              {sources.length === 0 && (
                <View style={styles.emptyCard}>
                  <Text style={styles.emptyTitle}>{strings.usageQuota.emptyTitle}</Text>
                  <Text style={styles.emptyBody}>{strings.usageQuota.emptyBody}</Text>
                </View>
              )}
            </>
          )}

          <SessionTokenSummaryCard overview={tokenOverview} />
          </View>
        </Screen>
      </BlurHeaderFrame>
    </View>
  )
}

function SubscriptionDetailPanel({
  source,
  nowMs,
  language,
}: {
  source: UsageQuotaSource
  nowMs: number
  language: string
}) {
  const { colors } = useTheme()
  const styles = useThemedStyles(createStyles)
  const windows = source.windows ?? []

  return (
    <View style={styles.detailPanel}>
      <View style={styles.detailHeader}>
        <View style={styles.providerHeaderLeft}>
          <QuotaProviderMark provider={source.provider} size={16} color={colors.ink} />
          <Text style={styles.detailTitle}>{source.name}</Text>
          {source.planLabel && (
            <View style={[styles.badge, { backgroundColor: colors.surfaceStrong }]}>
              <Text style={styles.badgeText}>{source.planLabel}</Text>
            </View>
          )}
        </View>
        {source.stale && (
          <Text style={[styles.metaText, { color: colors.warning }]}>{strings.usageQuota.staleBadge}</Text>
        )}
      </View>

      {windows.map(win => {
        const remaining = Math.round(quotaRemainingPercent(win.usedPercent))
        const level = quotaLevelFromUsed(win.usedPercent, win.limitReached)
        const cycleRemaining = quotaCycleRemainingPercent(win, nowMs)
        const countdown = formatResetCountdownLine(win.resetsAt, nowMs)
        const absReset = formatResetAbsoluteTime(win.resetsAt, nowMs, language)
        const pace = computeQuotaPace(win, nowMs)
        const paceLabel = pace === null
          ? null
          : pace.trend === 'fast'
            ? strings.usageQuota.paceFast
            : pace.trend === 'slow'
              ? strings.usageQuota.paceSlow
              : strings.usageQuota.paceNormal
        const percentColor = level === 'crit'
          ? colors.danger
          : level === 'warn'
            ? colors.warning
            : colors.ink

        return (
          <View key={win.id} style={styles.windowBlock}>
            <View style={styles.windowHeaderRow}>
              <Text style={styles.windowTitle} numberOfLines={1}>{formatWindowTitle(win)}</Text>
              <Text style={[styles.windowPercent, { color: percentColor }]}>
                {strings.usageQuota.remainingPercent(remaining)}
              </Text>
            </View>
            <QuotaProgressBar
              remainingPercent={remaining}
              cycleRemainingPercent={cycleRemaining}
              level={level}
              accessibilityLabel={`${formatWindowTitle(win)} ${strings.usageQuota.remainingPercent(remaining)}`}
            />
            <View style={styles.windowMetaRow}>
              <Text style={styles.metaText} numberOfLines={1}>
                {[countdown, absReset ? strings.usageQuota.resetAt(absReset) : null].filter(Boolean).join(' · ')}
              </Text>
              {paceLabel !== null && (
                <Text
                  style={[
                    styles.paceText,
                    pace?.trend === 'fast' && { color: colors.warning },
                    pace?.trend === 'slow' && { color: colors.success },
                  ]}
                >
                  {paceLabel}
                </Text>
              )}
            </View>
          </View>
        )
      })}

      {source.credits !== undefined && (
        <View style={styles.creditsRow}>
          <Text style={styles.metaText}>
            {source.provider === 'claude' ? strings.usageQuota.extraUsageLabel : strings.usageQuota.creditsLabel}
          </Text>
          <Text style={styles.creditsValue}>
            {source.credits.unlimited
              ? strings.usageQuota.creditsUnlimited
              : source.credits.balance !== undefined
                ? formatCurrencyBalance(source.credits.currency ?? 'USD', source.credits.balance)
                : source.credits.used !== undefined && source.credits.monthlyLimit !== undefined
                  ? `${formatCurrencyBalance(source.credits.currency ?? 'USD', source.credits.used.toFixed(2))} / ${formatCurrencyBalance(source.credits.currency ?? 'USD', source.credits.monthlyLimit.toFixed(2))}`
                  : '—'}
          </Text>
        </View>
      )}
    </View>
  )
}

function BalanceSourceBlock({
  source,
  divider,
}: {
  source: UsageQuotaSource
  divider: boolean
}) {
  const { colors } = useTheme()
  const styles = useThemedStyles(createStyles)
  const wallets = source.balances ?? []

  return (
    <View style={[styles.balanceBlock, divider && styles.balanceBlockDivider]}>
      <View style={styles.balanceHeader}>
        <View style={styles.providerHeaderLeft}>
          <QuotaProviderMark provider={source.provider} size={17} color={colors.ink} />
          <Text style={styles.detailTitle}>{source.name}</Text>
        </View>
        {source.stale && (
          <Text style={[styles.metaText, { color: colors.warning }]}>{strings.usageQuota.staleBadge}</Text>
        )}
      </View>

      {source.status !== 'ready' || wallets.length === 0 ? (
        <Text style={styles.unreadyStatus}>{formatQuotaStatusText(source.status)}</Text>
      ) : (
        wallets.map(wallet => {
          const low = isLowBalanceWallet(wallet)
          return (
            <View key={wallet.currency} style={styles.walletCard}>
              <View style={styles.walletHeroRow}>
                <Text style={[styles.walletHeroAmount, low && { color: colors.warning }]}>
                  {formatCurrencyBalance(wallet.currency, wallet.totalBalance)}
                </Text>
                <View style={styles.walletBadges}>
                  <View style={[styles.badge, { backgroundColor: colors.surfaceStrong }]}>
                    <Text style={styles.badgeText}>{wallet.currency}</Text>
                  </View>
                  {low && (
                    <View style={[styles.badge, { backgroundColor: colors.warningSoft }]}>
                      <Text style={[styles.badgeText, { color: colors.warning }]}>
                        {strings.usageQuota.lowBalanceBadge}
                      </Text>
                    </View>
                  )}
                </View>
              </View>
              {(wallet.toppedUpBalance !== undefined || wallet.grantedBalance !== undefined) && (
                <View style={styles.walletSubRow}>
                  {wallet.toppedUpBalance !== undefined && (
                    <Text style={styles.metaText}>
                      {`${strings.usageQuota.rechargeWallet} ${formatCurrencyBalance(wallet.currency, wallet.toppedUpBalance)}`}
                    </Text>
                  )}
                  {wallet.grantedBalance !== undefined && (
                    <Text style={styles.metaText}>
                      {`${strings.usageQuota.bonusWallet} ${formatCurrencyBalance(wallet.currency, wallet.grantedBalance)}`}
                    </Text>
                  )}
                </View>
              )}
            </View>
          )
        })
      )}
    </View>
  )
}

function SessionTokenSummaryCard({
  overview,
}: {
  overview: ReturnType<typeof aggregateSessionTokens>
}) {
  const { colors } = useTheme()
  const styles = useThemedStyles(createStyles)
  const barColors = [colors.primary, colors.success, colors.warning, colors.muted]

  return (
    <View style={styles.card}>
      <View style={styles.cardHeader}>
        <Text style={styles.cardTitle}>{strings.usageQuota.tokensSection}</Text>
        {overview.totalTokens > 0 && (
          <Text style={styles.metaText}>{strings.usageQuota.sessionTokensTotal}</Text>
        )}
      </View>

      {overview.totalTokens === 0 ? (
        <Text style={styles.metaText}>{strings.usageQuota.sessionTokensEmpty}</Text>
      ) : (
        <>
          <Text style={styles.tokenHero}>{formatCompactTokens(overview.totalTokens)}</Text>
          <View style={styles.tokenStatsRow}>
            <View style={styles.tokenStatChip}>
              <Text style={styles.tokenStatValue}>{formatCompactTokens(overview.inputTokens)}</Text>
              <Text style={styles.tokenStatLabel}>{strings.usageQuota.sessionTokensSent}</Text>
            </View>
            <View style={styles.tokenStatChip}>
              <Text style={styles.tokenStatValue}>{formatCompactTokens(overview.outputTokens)}</Text>
              <Text style={styles.tokenStatLabel}>{strings.usageQuota.sessionTokensReceived}</Text>
            </View>
            {overview.cacheHitPercent !== undefined && (
              <View style={styles.tokenStatChip}>
                <Text style={styles.tokenStatValue}>{`${overview.cacheHitPercent}%`}</Text>
                <Text style={styles.tokenStatLabel}>{strings.usageQuota.sessionCacheHit}</Text>
              </View>
            )}
          </View>

          {overview.byBackend.length > 0 && (
            <View style={styles.backendBreakdown}>
              <View style={styles.stackedTrack}>
                {overview.byBackend.map((entry, idx) => (
                  <View
                    key={entry.backend}
                    style={[
                      styles.stackedSegment,
                      {
                        flex: Math.max(0.05, entry.ratio),
                        backgroundColor: barColors[idx % barColors.length],
                      },
                    ]}
                  />
                ))}
              </View>
              {overview.byBackend.map((entry, idx) => (
                <View key={entry.backend} style={styles.backendRow}>
                  <View style={styles.backendLeft}>
                    <View
                      style={[
                        styles.legendDot,
                        { backgroundColor: barColors[idx % barColors.length] },
                      ]}
                    />
                    <Text style={styles.metaText}>{entry.label}</Text>
                  </View>
                  <Text style={styles.backendValue}>
                    {`${Math.round(entry.ratio * 100)}% · ${formatCompactTokens(entry.tokens)}`}
                  </Text>
                </View>
              ))}
            </View>
          )}
        </>
      )}
    </View>
  )
}

const createStyles = (colors: ThemeColors) => StyleSheet.create({
  flex: { flex: 1, backgroundColor: colors.background },
  column: {
    width: '100%',
    maxWidth: SETTINGS_DETAIL_MAX_WIDTH,
    alignSelf: 'center',
    gap: spacing.md,
  },
  staleBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
    backgroundColor: colors.warningSoft,
    borderRadius: radius.lg,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    borderWidth: colors.outlineWidth > 0 ? colors.outlineWidth : StyleSheet.hairlineWidth,
    borderColor: colors.warningBorder ?? colors.warning,
  },
  staleBannerText: {
    ...type.caption,
    color: colors.ink,
    flex: 1,
  },
  loadingBox: {
    paddingVertical: spacing.xxl,
    alignItems: 'center',
  },
  emptyCard: {
    backgroundColor: colors.card,
    borderRadius: radius.xl,
    borderWidth: colors.outlineWidth > 0 ? colors.outlineWidth : StyleSheet.hairlineWidth,
    borderColor: colors.outlineWidth > 0 ? colors.outline : colors.separator,
    padding: spacing.lg,
    gap: spacing.xs,
    alignItems: 'center',
  },
  emptyTitle: {
    ...type.bodyStrong,
    color: colors.ink,
    textAlign: 'center',
  },
  emptyBody: {
    ...type.small,
    color: colors.muted,
    textAlign: 'center',
  },
  card: {
    backgroundColor: colors.card,
    borderRadius: radius.xl,
    borderWidth: colors.outlineWidth > 0 ? colors.outlineWidth : StyleSheet.hairlineWidth,
    borderColor: colors.outlineWidth > 0 ? colors.outline : colors.separator,
    padding: spacing.md,
    gap: spacing.md,
  },
  cardHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.sm,
  },
  planHeading: {
    flex: 1,
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: spacing.xs,
  },
  cardTitle: {
    ...type.bodyStrong,
    color: colors.ink,
  },
  metaText: {
    ...type.caption,
    color: colors.muted,
    fontVariant: ['tabular-nums'],
  },
  tapHint: {
    ...type.caption,
    fontSize: 11,
    lineHeight: 14,
    color: colors.subtle,
    textAlign: 'center',
    marginTop: -spacing.xs,
  },
  detailPanel: {
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: colors.separator,
    paddingTop: spacing.md,
    gap: spacing.md,
  },
  detailHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.sm,
  },
  providerHeaderLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
    flexShrink: 1,
  },
  detailTitle: {
    ...type.bodyStrong,
    color: colors.ink,
  },
  badge: {
    paddingHorizontal: 7,
    paddingVertical: 2,
    borderRadius: radius.pill,
  },
  badgeText: {
    ...type.caption,
    fontSize: 11,
    lineHeight: 14,
    color: colors.muted,
    fontWeight: '600',
  },
  windowBlock: {
    gap: 6,
  },
  windowHeaderRow: {
    flexDirection: 'row',
    alignItems: 'baseline',
    justifyContent: 'space-between',
    gap: spacing.sm,
  },
  windowTitle: {
    ...type.small,
    color: colors.ink,
    fontWeight: '500',
    flexShrink: 1,
  },
  windowPercent: {
    ...type.small,
    fontWeight: '600',
    fontVariant: ['tabular-nums'],
  },
  windowMetaRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.sm,
  },
  paceText: {
    ...type.caption,
    fontSize: 11,
    lineHeight: 14,
    color: colors.muted,
    fontWeight: '500',
  },
  creditsRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: colors.separator,
    paddingTop: spacing.sm,
  },
  creditsValue: {
    ...type.small,
    color: colors.ink,
    fontWeight: '600',
    fontVariant: ['tabular-nums'],
  },
  unreadyRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.sm,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: colors.separator,
    paddingTop: spacing.sm,
  },
  unreadyName: {
    ...type.small,
    color: colors.muted,
    fontWeight: '500',
  },
  unreadyStatus: {
    ...type.caption,
    color: colors.muted,
  },
  balanceBlock: {
    gap: spacing.sm,
  },
  balanceBlockDivider: {
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: colors.separator,
    paddingTop: spacing.md,
  },
  balanceHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  walletCard: {
    backgroundColor: colors.surfaceStrong,
    borderRadius: radius.lg,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    gap: 6,
  },
  walletHeroRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.sm,
  },
  walletHeroAmount: {
    ...type.title,
    color: colors.ink,
    fontVariant: ['tabular-nums'],
  },
  walletBadges: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  walletSubRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: spacing.md,
  },
  footnote: {
    ...type.caption,
    fontSize: 11,
    lineHeight: 16,
    color: colors.subtle,
  },
  tokenHero: {
    ...type.title,
    color: colors.ink,
    fontVariant: ['tabular-nums'],
  },
  tokenStatsRow: {
    flexDirection: 'row',
    gap: spacing.xs,
  },
  tokenStatChip: {
    flex: 1,
    backgroundColor: colors.surfaceStrong,
    borderRadius: radius.md,
    paddingHorizontal: spacing.sm,
    paddingVertical: spacing.xs,
    gap: 2,
  },
  tokenStatValue: {
    ...type.small,
    fontWeight: '600',
    color: colors.ink,
    fontVariant: ['tabular-nums'],
  },
  tokenStatLabel: {
    ...type.caption,
    fontSize: 11,
    lineHeight: 14,
    color: colors.muted,
  },
  backendBreakdown: {
    gap: spacing.xs,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: colors.separator,
    paddingTop: spacing.sm,
  },
  stackedTrack: {
    flexDirection: 'row',
    height: 8,
    borderRadius: radius.pill,
    overflow: 'hidden',
    gap: 2,
    marginBottom: 4,
  },
  stackedSegment: {
    height: '100%',
    borderRadius: 2,
  },
  backendRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.sm,
  },
  backendLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  legendDot: {
    width: 8,
    height: 8,
    borderRadius: radius.pill,
  },
  backendValue: {
    ...type.caption,
    color: colors.ink,
    fontWeight: '500',
    fontVariant: ['tabular-nums'],
  },
})
