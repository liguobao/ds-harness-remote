import { memo, useEffect, useId, useMemo, useState } from 'react'
import { StyleSheet, Text, View, type StyleProp, type TextStyle, type ViewStyle } from 'react-native'
import Svg, { ClipPath, Defs, G, LinearGradient, Path, Rect, Stop } from 'react-native-svg'
import {
  clampQuotaPercent,
  quotaLevelFromRemaining,
  type UsageQuotaLevel,
} from '@ds-harness-remote/protocol'
import { radius } from '../../ui/theme'
import { useTheme, type ThemeColors } from '../../ui/theme-context'
import { useReduceMotion } from '../../ui/use-reduce-motion'

export const TUBE_STAGGER_MS = 70
const RISE_DURATION_MS = 680
const WAVE_TAIL_MS = 520

function easeOutCubic(t: number): number {
  const clamped = Math.max(0, Math.min(1, t))
  return 1 - (1 - clamped) ** 3
}

/**
 * Computes a smooth wavy liquid meniscus SVG path inside a vertical tube well.
 * When `settled` is true (or under reduced motion), draws a clean flat meniscus.
 */
function buildLiquidPath(opts: {
  x: number
  bottom: number
  width: number
  level: number
  phase: number
  amp: number
  tilt: number
}): string {
  const { x, bottom, width, level, phase, amp, tilt } = opts
  if (level <= 0.1) return ''
  const top = bottom - level
  const floor = bottom + 4
  const right = x + width
  const corner = Math.min(4, level / 2, width / 4)
  const yAt = (u: number) => {
    const wave = amp > 0.05
      ? amp * (0.65 * Math.sin(u * Math.PI * 2 + phase) + 0.35 * Math.sin(u * Math.PI * 3.4 - phase * 1.2))
      : 0
    return top + wave - tilt * (1 - 2 * u)
  }
  const n = (v: number) => v.toFixed(2)
  let d = `M${n(x)} ${n(floor)}L${n(x)} ${n(yAt(0) + corner)}Q${n(x)} ${n(yAt(0))} ${n(x + corner)} ${n(yAt(corner / width))}`
  const steps = 12
  for (let i = 1; i < steps; i += 1) {
    const u = (corner + (width - 2 * corner) * (i / steps)) / width
    d += `L${n(x + u * width)} ${n(yAt(u))}`
  }
  return `${d}L${n(right - corner)} ${n(yAt(1 - corner / width))}Q${n(right)} ${n(yAt(1))} ${n(right)} ${n(yAt(1) + corner)}L${n(right)} ${n(floor)}Z`
}

function resolveLiquidTint(
  level: UsageQuotaLevel,
  compact: boolean,
  colors: ThemeColors,
  scheme: 'light' | 'dark',
): { color: string; opacity: number } {
  if (level === 'crit') return { color: colors.danger, opacity: 1 }
  if (level === 'warn') return { color: colors.warning, opacity: 1 }
  if (compact) {
    return { color: colors.ink, opacity: scheme === 'dark' ? 0.72 : 0.48 }
  }
  return { color: colors.success, opacity: scheme === 'dark' ? 0.88 : 0.82 }
}

export interface QuotaTubeProps {
  remainingPercent: number | null
  cycleRemainingPercent?: number | null
  shortRemainingPercent?: number | null
  weekRemainingPercent?: number | null
  level: UsageQuotaLevel
  compact?: boolean
  selected?: boolean
  stale?: boolean
  animate?: boolean
  staggerIndex?: number
}

/**
 * Vertical liquid-filled glass capsule meter showing remaining subscription quota,
 * optional cycle-remaining hatched band, dual 5h/7d reference ticks, and calm
 * eased liquid rise motion on initial mount (honoring reduced-motion settings).
 */
export const QuotaTube = memo(function QuotaTube({
  remainingPercent,
  cycleRemainingPercent = null,
  shortRemainingPercent = null,
  weekRemainingPercent = null,
  level,
  compact = false,
  selected = false,
  stale = false,
  animate = true,
  staggerIndex = 0,
}: QuotaTubeProps) {
  const { colors, scheme } = useTheme()
  const reduceMotion = useReduceMotion()
  const uid = useId().replace(/[^a-zA-Z0-9]/g, '')

  const width = compact ? 24 : 36
  const height = compact ? 50 : 88
  const inset = 3
  const innerWidth = width - inset * 2
  const innerHeight = height - inset * 2
  const corner = Math.min(14, width / 2)
  const fraction = remainingPercent === null ? 0 : clampQuotaPercent(remainingPercent) / 100
  const targetLiquid = fraction <= 0 ? 0 : Math.max(4, innerHeight * fraction)

  const cycleFraction = typeof cycleRemainingPercent === 'number' && Number.isFinite(cycleRemainingPercent)
    ? clampQuotaPercent(cycleRemainingPercent) / 100
    : 0
  const cycleLiquid = cycleFraction > fraction + 0.015
    ? Math.max(targetLiquid + 2, innerHeight * cycleFraction)
    : 0
  const partialCycleCap = cycleFraction < 0.985

  const shouldAnimate = animate && !reduceMotion && targetLiquid > 0
  const [elapsedMs, setElapsedMs] = useState(shouldAnimate ? 0 : RISE_DURATION_MS + WAVE_TAIL_MS)

  useEffect(() => {
    if (!shouldAnimate) {
      setElapsedMs(RISE_DURATION_MS + WAVE_TAIL_MS)
      return
    }
    let frame = 0
    let startAt: number | undefined
    const delayMs = staggerIndex * TUBE_STAGGER_MS
    const totalMs = delayMs + RISE_DURATION_MS + WAVE_TAIL_MS
    setElapsedMs(0)
    const tick = (now: number) => {
      startAt ??= now
      const ms = now - startAt
      setElapsedMs(Math.max(0, ms - delayMs))
      if (ms < totalMs) {
        frame = requestAnimationFrame(tick)
      }
    }
    frame = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(frame)
  }, [shouldAnimate, staggerIndex, targetLiquid])

  const progress = easeOutCubic(elapsedMs / RISE_DURATION_MS)
  const currentLiquid = targetLiquid * progress
  const waveDecay = elapsedMs >= RISE_DURATION_MS + WAVE_TAIL_MS
    ? 0
    : Math.exp(-Math.max(0, elapsedMs - RISE_DURATION_MS * 0.45) / 260)
  const waveAmp = shouldAnimate ? Math.min(2.4, currentLiquid / 4) * waveDecay : 0
  const waveTilt = shouldAnimate ? 1.8 * waveDecay * Math.sin(elapsedMs / 110 + staggerIndex) : 0
  const phase = elapsedMs / 140 + staggerIndex * 1.4

  const liquidPath = useMemo(() => {
    if (currentLiquid <= 0.1) return ''
    if (!shouldAnimate || waveDecay < 0.02) {
      return buildLiquidPath({
        x: inset,
        bottom: height - inset,
        width: innerWidth,
        level: currentLiquid,
        phase: 0,
        amp: 0,
        tilt: 0,
      })
    }
    return buildLiquidPath({
      x: inset,
      bottom: height - inset,
      width: innerWidth,
      level: currentLiquid,
      phase,
      amp: waveAmp,
      tilt: waveTilt,
    })
  }, [currentLiquid, shouldAnimate, waveDecay, inset, height, innerWidth, phase, waveAmp, waveTilt])

  const { color: tint, opacity: tintOpacity } = resolveLiquidTint(level, compact, colors, scheme)
  const hatchLines = useMemo(() => {
    const count = Math.ceil((height + width) / 6)
    return Array.from({ length: count }, (_, idx) => `M${idx * 6 - height},${height} l${height},-${height}`).join(' ')
  }, [height, width])

  const markY = (pct: number) => {
    const clamped = clampQuotaPercent(pct) / 100
    return Math.max(inset + 1, Math.min(height - inset - 1, height - inset - innerHeight * clamped))
  }
  const hasDualMarks = !compact
    && typeof shortRemainingPercent === 'number'
    && typeof weekRemainingPercent === 'number'
  const tickWidth = innerWidth * 0.42
  const borderStroke = selected
    ? colors.primary
    : colors.outlineWidth > 0
      ? colors.outline
      : colors.border

  return (
    <Svg width={width} height={height} accessible={false} opacity={stale ? 0.5 : 1}>
      <Defs>
        <LinearGradient id={`well_${uid}`} x1="0%" y1="0%" x2="0%" y2="100%">
          <Stop offset="0" stopColor={colors.card} />
          <Stop offset="1" stopColor={colors.surfaceStrong} />
        </LinearGradient>
        <ClipPath id={`clip_${uid}`}>
          <Rect x={inset} y={inset} width={innerWidth} height={innerHeight} rx={Math.max(3, corner - inset)} />
        </ClipPath>
        {cycleLiquid > 0 && (
          <ClipPath id={`cycle_${uid}`}>
            <Rect
              x={inset}
              y={height - inset - cycleLiquid}
              width={innerWidth}
              height={cycleLiquid + 4}
              rx={Math.min(4, cycleLiquid / 2)}
            />
          </ClipPath>
        )}
      </Defs>
      <Rect
        x={0.75}
        y={0.75}
        width={width - 1.5}
        height={height - 1.5}
        rx={corner}
        fill={`url(#well_${uid})`}
        stroke={borderStroke}
        strokeWidth={selected ? 1.75 : colors.outlineWidth > 0 ? 1.25 : 1}
      />
      <G clipPath={`url(#clip_${uid})`}>
        {cycleLiquid > 0 && (
          <G clipPath={`url(#cycle_${uid})`}>
            <Rect
              x={inset}
              y={height - inset - cycleLiquid}
              width={innerWidth}
              height={cycleLiquid + 4}
              fill={colors.muted}
              fillOpacity={0.12}
            />
            <Path d={hatchLines} stroke={colors.muted} strokeOpacity={0.28} strokeWidth={1} />
            {partialCycleCap && (
              <Path
                d={`M${inset},${height - inset - cycleLiquid + 0.5} H${inset + innerWidth}`}
                stroke={colors.muted}
                strokeOpacity={0.65}
                strokeWidth={1}
                strokeDasharray="3 2.5"
              />
            )}
          </G>
        )}
        {liquidPath.length > 0 && (
          <Path d={liquidPath} fill={tint} fillOpacity={tintOpacity} />
        )}
        {hasDualMarks && (
          <>
            <Path
              d={`M${inset},${markY(shortRemainingPercent)} H${inset + tickWidth}`}
              stroke={colors.ink}
              strokeOpacity={0.85}
              strokeWidth={1.2}
              strokeLinecap="round"
            />
            <Path
              d={`M${width - inset - tickWidth},${markY(weekRemainingPercent)} H${width - inset}`}
              stroke={colors.muted}
              strokeOpacity={0.85}
              strokeWidth={1.2}
              strokeLinecap="round"
            />
          </>
        )}
      </G>
    </Svg>
  )
})

export function CountUpPercent({
  percent,
  animate = true,
  delayMs = 0,
  style,
}: {
  percent: number
  animate?: boolean
  delayMs?: number
  style?: StyleProp<TextStyle>
}) {
  const reduceMotion = useReduceMotion()
  const target = Math.round(clampQuotaPercent(percent))
  const shouldAnimate = animate && !reduceMotion && target > 0
  const [shown, setShown] = useState(shouldAnimate ? 0 : target)

  useEffect(() => {
    if (!shouldAnimate) {
      setShown(target)
      return
    }
    let frame = 0
    let startAt: number | undefined
    const tick = (now: number) => {
      startAt ??= now + delayMs
      const progress = Math.max(0, Math.min(1, (now - startAt) / RISE_DURATION_MS))
      setShown(Math.round(target * easeOutCubic(progress)))
      if (progress < 1) frame = requestAnimationFrame(tick)
    }
    frame = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(frame)
  }, [shouldAnimate, target, delayMs])

  return <Text style={style}>{`${shown}%`}</Text>
}

export interface QuotaProgressBarProps {
  remainingPercent: number
  cycleRemainingPercent?: number | null
  level?: UsageQuotaLevel
  size?: 'regular' | 'mini'
  accessibilityLabel?: string
  style?: StyleProp<ViewStyle>
}

/**
 * Horizontal pill quota bar used inside detail breakdown rows, SessionInfo,
 * and ModelPicker rows. Shows remaining percentage with optional cycle marker.
 */
export const QuotaProgressBar = memo(function QuotaProgressBar({
  remainingPercent,
  cycleRemainingPercent = null,
  level: levelOverride,
  size = 'regular',
  accessibilityLabel,
  style,
}: QuotaProgressBarProps) {
  const { colors } = useTheme()
  const clamped = clampQuotaPercent(remainingPercent)
  const level = levelOverride ?? quotaLevelFromRemaining(clamped)
  const cycle = typeof cycleRemainingPercent === 'number' && Number.isFinite(cycleRemainingPercent)
    ? clampQuotaPercent(cycleRemainingPercent)
    : null
  const showCycleLayer = cycle !== null && cycle > clamped + 1
  const fillColor = level === 'crit'
    ? colors.danger
    : level === 'warn'
      ? colors.warning
      : size === 'mini'
        ? colors.muted
        : colors.success
  const isMini = size === 'mini'

  return (
    <View
      accessibilityRole="progressbar"
      accessibilityLabel={accessibilityLabel}
      accessibilityValue={{ min: 0, max: 100, now: Math.round(clamped) }}
      style={[
        barStyles.track,
        isMini ? barStyles.miniTrack : barStyles.regularTrack,
        { backgroundColor: colors.surfaceStrong },
        colors.outlineWidth > 0 && { borderWidth: StyleSheet.hairlineWidth, borderColor: colors.outline },
        style,
      ]}
    >
      {showCycleLayer && (
        <View
          style={[
            barStyles.cycleLayer,
            { width: `${cycle}%`, backgroundColor: colors.muted },
            cycle < 98.5 && { borderRightWidth: 1, borderRightColor: colors.ink },
          ]}
        />
      )}
      <View
        style={[
          barStyles.fill,
          {
            width: `${clamped}%`,
            minWidth: clamped > 0 ? (isMini ? 3 : 6) : 0,
            backgroundColor: fillColor,
          },
        ]}
      />
    </View>
  )
})

const barStyles = StyleSheet.create({
  track: {
    borderRadius: radius.pill,
    overflow: 'hidden',
    position: 'relative',
  },
  regularTrack: {
    height: 7,
    width: '100%',
  },
  miniTrack: {
    height: 4,
    width: 28,
  },
  cycleLayer: {
    bottom: 0,
    left: 0,
    opacity: 0.25,
    position: 'absolute',
    top: 0,
  },
  fill: {
    borderRadius: radius.pill,
    height: '100%',
  },
})
