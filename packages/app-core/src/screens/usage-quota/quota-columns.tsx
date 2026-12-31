import { memo, useEffect, useState } from 'react'
import { Pressable, StyleSheet, Text, View } from 'react-native'
import {
  quotaCycleRemainingPercent,
  quotaRemainingPercent,
  quotaResetTimeLevel,
  quotaWillLeaveUnused,
  type UsageQuotaSource,
} from '@ds-harness-remote/protocol'
import { summarizeSubscriptionSource } from '@ds-harness-remote/client-core'
import { strings } from '../../locales/i18n'
import { QuotaProviderMark } from '../../ui/brand-icons'
import { radius, spacing, type } from '../../ui/theme'
import { useTheme, type ThemeColors } from '../../ui/theme-context'
import { useThemedStyles } from '../../ui/use-themed-styles'
import { formatResetDuration } from './format'
import { CountUpPercent, QuotaTube, TUBE_STAGGER_MS } from './quota-tube'

export interface UsageQuotaColumnsProps {
  sources: readonly UsageQuotaSource[]
  compact?: boolean
  stale?: boolean
  animate?: boolean
  selectedId?: string
  onSelect?: (source: UsageQuotaSource) => void
}

/**
 * Multi-column grid of vertical liquid-filled quota tubes for subscription
 * providers (Codex, Claude, etc.), ticking reset countdowns once per minute.
 */
export const UsageQuotaColumns = memo(function UsageQuotaColumns({
  sources,
  compact = false,
  stale = false,
  animate = true,
  selectedId,
  onSelect,
}: UsageQuotaColumnsProps) {
  const { colors } = useTheme()
  const styles = useThemedStyles(createStyles)
  const [now, setNow] = useState(Date.now)

  const hasTickingReset = sources.some(source =>
    source.status === 'ready' && source.windows?.some(win => typeof win.resetsAt === 'number' && win.resetsAt > 0),
  )
  useEffect(() => {
    if (!hasTickingReset) return
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 60_000)
    return () => clearInterval(timer)
  }, [hasTickingReset])

  if (sources.length === 0) return null

  return (
    <View style={[styles.row, compact && styles.compactRow]}>
      {sources.map((source, index) => {
        const summary = summarizeSubscriptionSource(source, undefined, now)
        const binding = summary?.bindingWindow
        const remaining = summary ? Math.round(summary.remainingPercent) : null
        const level = summary?.level ?? 'normal'
        const cycleRemaining = binding ? quotaCycleRemainingPercent(binding, now) : null
        const shortRemaining = summary?.shortWindow ? quotaRemainingPercent(summary.shortWindow.usedPercent) : null
        const weekRemaining = summary?.weeklyWindow ? quotaRemainingPercent(summary.weeklyWindow.usedPercent) : null
        const sourceStale = stale || source.stale === true
        const when = binding ? formatResetDuration(binding.resetsAt, now, compact) : null
        const unusedAtReset = binding && !sourceStale ? quotaWillLeaveUnused(binding, now) : false
        const resetLevel = binding && typeof binding.resetsAt === 'number'
          ? quotaResetTimeLevel(binding.resetsAt - now, unusedAtReset)
          : 'normal'
        const isSelected = selectedId === source.id
        const valueColor = level === 'crit'
          ? colors.danger
          : level === 'warn'
            ? colors.warning
            : colors.ink

        const accessibilityLabel = [
          source.name,
          source.planLabel,
          remaining !== null ? strings.usageQuota.remainingPercent(remaining) : undefined,
          when,
        ].filter(Boolean).join(', ')

        const body = (
          <>
            {remaining !== null ? (
              <CountUpPercent
                percent={remaining}
                animate={animate}
                delayMs={index * TUBE_STAGGER_MS}
                style={[styles.value, compact && styles.compactValue, { color: valueColor }]}
              />
            ) : (
              <Text style={[styles.value, compact && styles.compactValue, { color: colors.muted }]}>—</Text>
            )}
            <QuotaTube
              remainingPercent={remaining}
              cycleRemainingPercent={cycleRemaining}
              shortRemainingPercent={shortRemaining}
              weekRemainingPercent={weekRemaining}
              level={level}
              compact={compact}
              selected={isSelected}
              stale={sourceStale}
              animate={animate}
              staggerIndex={index}
            />
            {!compact && shortRemaining !== null && weekRemaining !== null && (
              <Text numberOfLines={1} style={styles.dualLegend}>
                {`${strings.usageQuota.windowShortLabel} ${Math.round(shortRemaining)}% · ${strings.usageQuota.windowWeekLabel} ${Math.round(weekRemaining)}%`}
              </Text>
            )}
            <View style={[styles.identity, compact && styles.compactIdentity]}>
              <View style={styles.markRow}>
                <QuotaProviderMark provider={source.provider} size={compact ? 14 : 16} color={colors.ink} />
                <Text numberOfLines={1} style={[styles.name, compact && styles.compactName]}>
                  {source.name}
                </Text>
              </View>
              {!compact && source.planLabel && (
                <View style={[styles.planPill, { backgroundColor: colors.surfaceStrong }]}>
                  <Text numberOfLines={1} style={styles.planPillText}>{source.planLabel}</Text>
                </View>
              )}
            </View>
            {when !== null && (
              <Text
                numberOfLines={1}
                style={[
                  styles.when,
                  resetLevel !== 'normal' && { color: colors.success },
                ]}
              >
                {when}
              </Text>
            )}
          </>
        )

        if (onSelect !== undefined) {
          return (
            <Pressable
              key={source.id}
              accessibilityRole="button"
              accessibilityLabel={accessibilityLabel}
              accessibilityState={{ selected: isSelected, expanded: isSelected }}
              onPress={() => onSelect(source)}
              style={({ pressed }) => [
                styles.column,
                styles.interactiveColumn,
                isSelected && styles.selectedColumn,
                pressed && styles.pressedColumn,
              ]}
            >
              {body}
            </Pressable>
          )
        }

        return (
          <View
            key={source.id}
            accessible
            accessibilityLabel={accessibilityLabel}
            style={styles.column}
          >
            {body}
          </View>
        )
      })}
    </View>
  )
})

const createStyles = (colors: ThemeColors) => StyleSheet.create({
  row: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    justifyContent: 'space-around',
    gap: spacing.sm,
  },
  compactRow: {
    gap: spacing.xs,
  },
  column: {
    flex: 1,
    minWidth: 0,
    alignItems: 'center',
    paddingVertical: spacing.xs,
    paddingHorizontal: spacing.xxs,
    borderRadius: radius.lg,
  },
  interactiveColumn: {
    minHeight: 44,
  },
  selectedColumn: {
    backgroundColor: colors.surfaceStrong,
  },
  pressedColumn: {
    opacity: 0.78,
  },
  value: {
    ...type.heading,
    fontVariant: ['tabular-nums'],
    marginBottom: spacing.xs,
  },
  compactValue: {
    ...type.bodyStrong,
    fontVariant: ['tabular-nums'],
    marginBottom: spacing.xxs,
  },
  dualLegend: {
    ...type.caption,
    fontSize: 11,
    lineHeight: 14,
    color: colors.muted,
    fontVariant: ['tabular-nums'],
    marginTop: spacing.xs,
    textAlign: 'center',
  },
  identity: {
    alignItems: 'center',
    marginTop: spacing.xs,
    gap: 3,
    width: '100%',
  },
  compactIdentity: {
    marginTop: spacing.xxs,
    gap: 2,
  },
  markRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 4,
    maxWidth: '100%',
  },
  name: {
    ...type.caption,
    fontWeight: '600',
    color: colors.ink,
    flexShrink: 1,
  },
  compactName: {
    ...type.caption,
    fontSize: 11,
    lineHeight: 14,
    fontWeight: '500',
    color: colors.muted,
  },
  planPill: {
    paddingHorizontal: 6,
    paddingVertical: 1,
    borderRadius: radius.pill,
  },
  planPillText: {
    ...type.caption,
    fontSize: 11,
    lineHeight: 14,
    color: colors.muted,
    fontWeight: '500',
  },
  when: {
    ...type.caption,
    fontSize: 11,
    lineHeight: 14,
    color: colors.muted,
    fontVariant: ['tabular-nums'],
    marginTop: 2,
    textAlign: 'center',
  },
})
