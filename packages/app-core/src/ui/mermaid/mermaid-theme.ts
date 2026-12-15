import { chartSeriesPalette, hexRelativeLuminance, type ThemeColors } from '../theme'

/**
 * Pure theme contract between the app and the sandboxed Mermaid renderer.
 * Kept free of React Native imports so it can be tested directly.
 */
export interface MermaidTheme {
  dark: boolean
  highContrast: boolean
  background: string
  surface: string
  surfaceStrong: string
  primary: string
  primarySoft: string
  ink: string
  muted: string
  border: string
  /** Series colours the renderer assigns to pie slices, xy lines and cScale sections. */
  series: readonly string[]
  /** High-contrast only: label ink for each `series` fill, chosen from its luminance. */
  seriesLabels?: readonly string[]
  /** High-contrast only: one label ink that stays readable on every pie slice fill. */
  pieTextColor?: string
}

/** The historical Mermaid palette; normal mode must keep rendering the same colours. */
const NORMAL_SERIES = ['#4D6BFE', '#2BA89A', '#E8893A', '#8B63E8', '#3FAE6A', '#D9577E'] as const
const WHITE = '#FFFFFF'
const BLACK = '#000000'

function contrastRatio(fill: string, ink: string): number {
  const fillLuminance = hexRelativeLuminance(fill)
  const inkLuminance = hexRelativeLuminance(ink)
  return (Math.max(fillLuminance, inkLuminance) + 0.05) / (Math.min(fillLuminance, inkLuminance) + 0.05)
}

/** Label ink for a known fill. White is not assumed: the higher-contrast ink wins. */
export function mermaidLabelInk(fill: string): string {
  return contrastRatio(fill, WHITE) >= contrastRatio(fill, BLACK) ? WHITE : BLACK
}

/**
 * Pie sections share one text colour, so choose the ink with the best worst-case
 * contrast across all fills (the high-contrast palettes are mono-polar, so this
 * also equals the per-fill choice).
 */
export function mermaidPieTextColor(series: readonly string[]): string {
  if (series.length === 0) return WHITE
  const worstCase = (ink: string) => Math.min(...series.map(fill => contrastRatio(fill, ink)))
  return worstCase(WHITE) >= worstCase(BLACK) ? WHITE : BLACK
}

/** Normal mode keeps the existing six series; high contrast uses the chart palette. */
export function mermaidSeriesPalette(dark: boolean, highContrast: boolean): readonly string[] {
  return highContrast ? chartSeriesPalette(dark ? 'dark' : 'light', true) : NORMAL_SERIES
}

export function mermaidThemeFor(colors: ThemeColors, dark: boolean, highContrast = false): MermaidTheme {
  const series = mermaidSeriesPalette(dark, highContrast)
  return {
    dark,
    highContrast,
    background: colors.background,
    surface: colors.surface,
    surfaceStrong: colors.surfaceStrong,
    primary: colors.primary,
    primarySoft: colors.primarySoft,
    ink: colors.ink,
    muted: colors.muted,
    border: colors.border,
    series,
    ...(highContrast
      ? {
          seriesLabels: series.map(mermaidLabelInk),
          pieTextColor: mermaidPieTextColor(series),
        }
      : {}),
  }
}

/** The theme's serialized fields (including highContrast) are part of the cache identity. */
export function mermaidCacheKey(source: string, theme: MermaidTheme): string {
  return `${JSON.stringify(theme)}\n${source}`
}
