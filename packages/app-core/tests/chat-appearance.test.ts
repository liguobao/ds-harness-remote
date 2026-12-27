import { describe, expect, it, vi } from 'vitest'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'

const toggleHarness = vi.hoisted(() => ({
  colors: null as unknown as ThemeColors,
  scheme: 'light' as ColorScheme,
  platformOS: 'ios' as 'ios' | 'android',
}))

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>()
  return {
    ...actual,
    useRef: <T>(initial: T) => ({ current: initial }),
    useEffect: () => undefined,
  }
})

vi.mock('react-native', () => ({
  Platform: {
    get OS() {
      return toggleHarness.platformOS
    },
  },
  StyleSheet: {
    create: <T,>(styles: T) => styles,
    absoluteFill: { position: 'absolute', left: 0, right: 0, top: 0, bottom: 0 },
  },
  Animated: {
    Value: class {
      value: number
      constructor(value: number) {
        this.value = value
      }
      setValue(value: number) {
        this.value = value
      }
      interpolate() {
        return 0
      }
    },
    View: 'Animated.View',
    timing: () => ({ start: () => undefined, stop: () => undefined }),
  },
  Easing: {
    out: () => () => 0,
    cubic: () => 0,
  },
  Pressable: 'Pressable',
  Switch: 'Switch',
  View: 'View',
}))

vi.mock('../src/ui/haptics', () => ({
  triggerLightHaptic: vi.fn(),
}))

vi.mock('../src/ui/use-reduce-motion', () => ({
  useReduceMotion: () => true,
}))

vi.mock('../src/ui/theme-context', () => ({
  useTheme: () => ({ colors: toggleHarness.colors, scheme: toggleHarness.scheme }),
}))

vi.mock('../src/ui/use-themed-styles', () => ({
  useThemedStyles: <T,>(factory: (colors: ThemeColors) => T) => factory(toggleHarness.colors),
}))

vi.mock('lucide-react-native', () => ({
  Activity: 'Activity',
  AlertCircle: 'AlertCircle',
  CheckCircle2: 'CheckCircle2',
  HelpCircle: 'HelpCircle',
  ShieldAlert: 'ShieldAlert',
}))

import {
  ACTIVITY_HEATMAP_SCALES,
  BRAND_COLORS,
  CHART_SERIES_PALETTES,
  COLOR_PALETTES,
  DEFAULT_CHAT_APPEARANCE,
  DEFAULT_THEME_PALETTE,
  HIGH_CONTRAST_ACTIVITY_HEATMAP_SCALES,
  HIGH_CONTRAST_CHART_SERIES_PALETTES,
  PALETTE_STOPS,
  SEARCH_HIGHLIGHT_TOKENS,
  SEMANTIC_DANGER_TOKENS,
  SEMANTIC_INFO_TOKENS,
  SEMANTIC_RUNNING_TOKENS,
  SEMANTIC_SUCCESS_TOKENS,
  SEMANTIC_WARNING_TOKENS,
  THEME_PALETTE_IDS,
  activityHeatmapScale,
  buildThemeFromPalette,
  chartSeriesPalette,
  getUserBubblePalettes,
  isThemePaletteId,
  normalizeChatAppearance,
  paletteHighlightTokens,
  parseHighContrastPreference,
  parseThemePaletteId,
  resolveHighContrast,
  resolveThemeColors,
  resolveThemePaletteId,
  terminalAnsiPalette,
  type ChatAccentPreset,
  type ColorScheme,
  type ThemeColors,
} from '../src/ui/theme'
import { Toggle } from '../src/ui/toggle'
import { getDshCategoryTheme, type DshFileCategory } from '../src/ui/file-glyph'
import { resolveAttentionBackendIdentity } from '../src/lib/attention-backend'
import { attentionSurfacePalette } from '../src/screens/attention-inbox/theme'
import { buildDsBotUsageView } from '../src/screens/bot/ds-bot-usage-data'
import {
  DARK_CODE_PALETTE,
  HIGH_CONTRAST_DARK_CODE_PALETTE,
  HIGH_CONTRAST_LIGHT_CODE_PALETTE,
  LIGHT_CODE_PALETTE,
  highlightCode,
  syntaxPaletteForTheme,
} from '../src/ui/syntax-highlight'

function parseHexRgb(hex: string): [number, number, number] {
  const clean = hex.trim().replace(/^#/, '')
  return [
    Number.parseInt(clean.slice(0, 2), 16),
    Number.parseInt(clean.slice(2, 4), 16),
    Number.parseInt(clean.slice(4, 6), 16),
  ]
}

function compositeColor(fg: string, bg: string): [number, number, number] {
  const trimmed = fg.trim()
  if (trimmed.startsWith('#')) return parseHexRgb(trimmed)
  const match = /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*(?:,\s*([\d.]+)\s*)?\)$/i.exec(trimmed)
  if (!match) throw new Error(`Unsupported color format in test: ${fg}`)
  const alpha = match[4] === undefined ? 1 : Number(match[4])
  const [br, bgC, bb] = parseHexRgb(bg)
  return [
    Math.round(Number(match[1]) * alpha + br * (1 - alpha)),
    Math.round(Number(match[2]) * alpha + bgC * (1 - alpha)),
    Math.round(Number(match[3]) * alpha + bb * (1 - alpha)),
  ]
}

function relativeLuminance(rgb: [number, number, number]): number {
  const [r, g, b] = rgb.map(channel => {
    const srgb = channel / 255
    return srgb <= 0.03928 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4
  })
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!
}

function contrastRatio(fg: string, bg: string, backdrop = '#FFFFFF'): number {
  const bgRgb = compositeColor(bg, backdrop)
  const fgRgb = compositeColor(fg, `#${bgRgb.map(v => v.toString(16).padStart(2, '0')).join('')}`)
  const l1 = relativeLuminance(fgRgb)
  const l2 = relativeLuminance(bgRgb)
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)
}

function srgbToOklab(rgb: [number, number, number]): [number, number, number] {
  const [r, g, b] = rgb.map(channel => {
    const srgb = channel / 255
    return srgb <= 0.04045 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4
  }) as [number, number, number]
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b)
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b)
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b)
  return [
    0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s,
  ]
}

function oklabDistance(colorA: string, colorB: string, backdrop = '#FFFFFF'): number {
  const [l1, a1, b1] = srgbToOklab(compositeColor(colorA, backdrop))
  const [l2, a2, b2] = srgbToOklab(compositeColor(colorB, backdrop))
  return 100 * Math.hypot(l1 - l2, a1 - a2, b1 - b2)
}

interface RenderedNode {
  type?: unknown
  props?: Record<string, unknown>
}

function expandNode(node: unknown): unknown {
  if (node === null || node === undefined || typeof node !== 'object') return node
  if (Array.isArray(node)) return node.map(expandNode)
  const el = node as RenderedNode
  if (typeof el.type === 'function') {
    const rendered = (el.type as (props: Record<string, unknown>) => unknown)(el.props ?? {})
    return expandNode(rendered)
  }
  if (el.props && 'children' in el.props) {
    return {
      ...el,
      props: {
        ...el.props,
        children: expandNode(el.props.children),
      },
    }
  }
  return el
}

function flattenStyle(style: unknown): Record<string, unknown> {
  if (Array.isArray(style)) {
    return style.reduce<Record<string, unknown>>((acc, item) => ({ ...acc, ...flattenStyle(item) }), {})
  }
  if (style !== null && typeof style === 'object') {
    return style as Record<string, unknown>
  }
  return {}
}

function findNodes(node: unknown, targetType: unknown, out: RenderedNode[] = []): RenderedNode[] {
  if (node === null || node === undefined || typeof node !== 'object') return out
  if (Array.isArray(node)) {
    for (const child of node) findNodes(child, targetType, out)
    return out
  }
  const el = node as RenderedNode
  if (el.type === targetType) out.push(el)
  if (el.props && 'children' in el.props) {
    findNodes(el.props.children, targetType, out)
  }
  return out
}

describe('chat appearance settings and syntax highlighting', () => {
  it('normalizes invalid or legacy stored appearance payloads safely to the unified palette and typography system', () => {
    expect(normalizeChatAppearance(null)).toEqual(DEFAULT_CHAT_APPEARANCE)
    expect(normalizeChatAppearance([])).toEqual(DEFAULT_CHAT_APPEARANCE)
    expect(DEFAULT_THEME_PALETTE).toBe('blue')
    expect(DEFAULT_CHAT_APPEARANCE.accent).toBe('blue')
    expect(normalizeChatAppearance({}).accent).toBe('blue')
    expect(normalizeChatAppearance({ accent: 'unknown' }).accent).toBe('blue')

    expect(normalizeChatAppearance({
      fontScale: 'huge',
      spacingScale: 'relaxed',
      letterSpacing: 'wider',
      accent: 'emerald',
      bubbleStyle: 'solid',
      codeTheme: 'dark',
    })).toEqual({
      fontScale: DEFAULT_CHAT_APPEARANCE.fontScale,
      accent: 'sage',
      bubbleStyle: 'solid',
      codeTheme: 'dark',
    })

    expect(normalizeChatAppearance({
      fontScale: 'lg',
      spacingScale: 'tight',
      letterSpacing: 'wide',
      accent: 'sky',
    })).toEqual({
      fontScale: 'lg',
      accent: 'sky',
      bubbleStyle: DEFAULT_CHAT_APPEARANCE.bubbleStyle,
      codeTheme: DEFAULT_CHAT_APPEARANCE.codeTheme,
    })

    expect(normalizeChatAppearance({ accent: 'deepseek' }).accent).toBe('paper')
    expect(normalizeChatAppearance({ accent: 'sky' }).accent).toBe('sky')
  })

  it('preserves current accents and migrates retired ids without changing other preferences', () => {
    expect(THEME_PALETTE_IDS).toEqual([
      'paper', 'crimson', 'orange', 'amber', 'olive', 'sage',
      'teal', 'sky', 'blue', 'indigo', 'violetPurple', 'plum', 'pink',
    ])
    for (const accent of THEME_PALETTE_IDS) {
      expect(normalizeChatAppearance({ accent }).accent).toBe(accent)
    }
    for (const retired of ['stone', 'graphite', 'slate', 'coral', 'violet'] as const) {
      expect(THEME_PALETTE_IDS).not.toContain(retired)
      expect(isThemePaletteId(retired)).toBe(false)
    }

    const migrations: Array<{ legacy: string; target: 'paper' | 'crimson' | 'indigo' }> = [
      { legacy: 'violet', target: 'indigo' },
      { legacy: 'stone', target: 'paper' },
      { legacy: 'graphite', target: 'paper' },
      { legacy: 'slate', target: 'paper' },
      { legacy: 'coral', target: 'crimson' },
    ]

    for (const { legacy, target } of migrations) {
      expect(parseThemePaletteId(legacy)).toBe(target)
      expect(resolveThemePaletteId(legacy)).toBe(target)
      expect(normalizeChatAppearance({
        fontScale: 'xl',
        accent: legacy,
        bubbleStyle: 'tinted',
        codeTheme: 'light',
      })).toEqual({
        fontScale: 'xl',
        accent: target,
        bubbleStyle: 'tinted',
        codeTheme: 'light',
      })
      const stored = legacy as ChatAccentPreset
      expect(resolveThemeColors('light', stored)).toBe(resolveThemeColors('light', target))
      expect(resolveThemeColors('dark', stored)).toBe(resolveThemeColors('dark', target))
      expect(buildThemeFromPalette(stored, 'light')).toBe(buildThemeFromPalette(target, 'light'))
      expect(buildThemeFromPalette(stored, 'dark')).toBe(buildThemeFromPalette(target, 'dark'))
    }
  })

  it('exposes 4-tier accent tokens, compatible aliases, WCAG contrast, and decoupled semantic/data colors across all themes', async () => {
    const scenarios = THEME_PALETTE_IDS.flatMap(paletteId =>
      (['light', 'dark'] as const).map((scheme: ColorScheme) => ({
        name: `${paletteId}:${scheme}`,
        run: () => {
          const scale = COLOR_PALETTES[paletteId].scale
          // Keep 50..900 perceptually monotonic without steep single-step lightness cliffs.
          if (scheme === 'light') {
            for (let i = 1; i < PALETTE_STOPS.length; i += 1) {
              const prevL = srgbToOklab(parseHexRgb(scale[PALETTE_STOPS[i - 1]!]))[0]
              const currL = srgbToOklab(parseHexRgb(scale[PALETTE_STOPS[i]!]))[0]
              expect(currL).toBeLessThan(prevL)
              expect(prevL - currL).toBeLessThanOrEqual(0.12)
            }
          }
          const highlight = paletteHighlightTokens(paletteId, scheme)
          const expectedStops = paletteId === 'paper'
            ? (scheme === 'dark'
                ? { soft: scale[900], muted: scale[800], base: scale[100], strong: scale[50], pressed: scale[200], pDone: scale[50], pActive: scale[500], onPrimary: scale[900] }
                : { soft: scale[50], muted: scale[100], base: scale[900], strong: scale[800], pressed: scale[800], pDone: scale[800], pActive: scale[500], onPrimary: '#FFFFFF' })
            : (scheme === 'dark'
                ? { soft: scale[900], muted: scale[800], base: scale[400], strong: scale[300], pressed: scale[300], pDone: scale[300], pActive: scale[500], onPrimary: scale[900] }
                : { soft: scale[50], muted: scale[100], base: scale[600], strong: scale[700], pressed: scale[700], pDone: scale[700], pActive: scale[500], onPrimary: '#FFFFFF' })

          expect(highlight.primarySoft).toBe(expectedStops.soft)
          expect(highlight.primaryMuted).toBe(expectedStops.muted)
          expect(highlight.primary).toBe(expectedStops.base)
          expect(highlight.primaryStrong).toBe(expectedStops.strong)
          expect(highlight.primaryPressed).toBe(expectedStops.pressed)
          expect(highlight.onPrimary).toBe(expectedStops.onPrimary)
          expect(highlight.accent).toBe(highlight.primaryStrong)
          expect(highlight.accentSoft).toBe(highlight.primaryMuted)
          expect(highlight.userBubble).toBe(highlight.primaryMuted)
          expect(highlight.progressDone).toBe(expectedStops.pDone)
          expect(highlight.progressActive).toBe(expectedStops.pActive)

          const colors = buildThemeFromPalette(paletteId, scheme)
          const danger = SEMANTIC_DANGER_TOKENS[scheme]
          const success = SEMANTIC_SUCCESS_TOKENS[scheme]
          const warning = SEMANTIC_WARNING_TOKENS[scheme]
          const info = SEMANTIC_INFO_TOKENS[scheme]
          const running = SEMANTIC_RUNNING_TOKENS[scheme]
          const searchTokens = SEARCH_HIGHLIGHT_TOKENS[scheme]
          const brandTokens = BRAND_COLORS[scheme]
          const attention = attentionSurfacePalette(colors, scheme)

          // Semantic, search, and brand tokens remain completely independent of the active accent palette.
          expect(colors.danger).toBe(danger.danger)
          expect(colors.dangerSoft).toBe(danger.dangerSoft)
          expect(colors.dangerBorder).toBe(danger.dangerBorder)
          expect(colors.onDanger).toBe(danger.onDanger)
          expect(colors.success).toBe(success.success)
          expect(colors.successSoft).toBe(success.successSoft)
          expect(colors.successBorder).toBe(success.successBorder)
          expect(colors.onSuccess).toBe(success.onSuccess)
          expect(colors.onlineDot).toBe(success.onlineDot)
          expect(colors.warning).toBe(warning.warning)
          expect(colors.warningSoft).toBe(warning.warningSoft)
          expect(colors.warningBorder).toBe(warning.warningBorder)
          expect(colors.onWarning).toBe(warning.onWarning)
          expect(colors.searchMatchBg).toBe(searchTokens.bg)
          expect(colors.searchMatchFg).toBe(searchTokens.fg)
          expect(colors.searchMatchActiveBg).toBe(searchTokens.activeBg)
          expect(colors.searchMatchActiveFg).toBe(searchTokens.activeFg)
          expect(colors.brand).toBe(brandTokens.fg)
          expect(colors.brandSoft).toBe(brandTokens.soft)

          expect(attention.approval).toEqual({
            fg: warning.warning,
            bg: warning.warningSoft,
            border: warning.warningBorder,
            dot: warning.dot,
          })
          expect(attention.question).toEqual({
            fg: info.fg,
            bg: info.bg,
            border: info.border,
            dot: info.dot,
          })
          expect(attention.running).toEqual({
            fg: running.fg,
            bg: running.bg,
            border: running.border,
            dot: running.dot,
          })
          expect(attention.completed).toEqual({
            fg: success.success,
            bg: success.successSoft,
            border: success.successBorder,
            dot: success.onlineDot,
          })
          expect(attention.failed).toEqual({
            fg: danger.inboxFg,
            bg: danger.inboxBg,
            border: danger.inboxBorder,
            dot: danger.inboxDot,
          })

          // Primary & semantic WCAG AA checks.
          expect(contrastRatio(colors.subtle, colors.elevated)).toBeGreaterThanOrEqual(4.5)
          expect(contrastRatio(colors.onPrimary!, colors.primary, colors.background)).toBeGreaterThanOrEqual(4.5)
          expect(contrastRatio(colors.primary, colors.background)).toBeGreaterThanOrEqual(4.5)
          expect(contrastRatio(colors.primary, colors.card)).toBeGreaterThanOrEqual(4.5)
          expect(contrastRatio(colors.primary, colors.surfaceStrong)).toBeGreaterThanOrEqual(4.5)
          expect(contrastRatio(colors.primary, colors.elevated)).toBeGreaterThanOrEqual(4.5)
          expect(contrastRatio(colors.primary, colors.primarySoft)).toBeGreaterThanOrEqual(4.5)
          expect(contrastRatio(colors.primaryStrong!, colors.primarySoft)).toBeGreaterThanOrEqual(4.5)
          expect(contrastRatio(colors.primaryStrong!, colors.primaryMuted!)).toBeGreaterThanOrEqual(4.5)
          expect(contrastRatio(colors.progressDone!, colors.progressActive!)).toBeGreaterThanOrEqual(1.75)
          expect(contrastRatio(colors.progressActive!, colors.border)).toBeGreaterThanOrEqual(2.25)
          expect(contrastRatio(colors.ink, colors.primarySoft)).toBeGreaterThanOrEqual(4.5)

          for (const semanticPair of [
            { fg: colors.danger, soft: colors.dangerSoft, border: colors.dangerBorder!, onSolid: colors.onDanger! },
            { fg: colors.success, soft: colors.successSoft, border: colors.successBorder!, onSolid: colors.onSuccess! },
            { fg: colors.warning, soft: colors.warningSoft, border: colors.warningBorder!, onSolid: colors.onWarning! },
          ] as const) {
            expect(contrastRatio(semanticPair.fg, colors.background)).toBeGreaterThanOrEqual(4.5)
            expect(contrastRatio(semanticPair.fg, colors.card)).toBeGreaterThanOrEqual(4.5)
            expect(contrastRatio(semanticPair.fg, colors.surfaceStrong)).toBeGreaterThanOrEqual(4.5)
            expect(contrastRatio(semanticPair.fg, colors.elevated)).toBeGreaterThanOrEqual(4.5)
            expect(contrastRatio(semanticPair.fg, semanticPair.soft)).toBeGreaterThanOrEqual(4.5)
            expect(contrastRatio(semanticPair.onSolid, semanticPair.fg)).toBeGreaterThanOrEqual(4.5)
            expect(contrastRatio(semanticPair.border, colors.surface)).toBeGreaterThanOrEqual(3.0)
            expect(contrastRatio(semanticPair.border, colors.grouped)).toBeGreaterThanOrEqual(3.0)
            expect(contrastRatio(semanticPair.border, semanticPair.soft)).toBeGreaterThanOrEqual(3.0)
          }

          for (const state of [attention.approval, attention.question, attention.running, attention.completed, attention.failed] as const) {
            expect(contrastRatio(state.fg, state.bg, colors.card)).toBeGreaterThanOrEqual(4.5)
            expect(contrastRatio(state.border, colors.grouped)).toBeGreaterThanOrEqual(3.0)
            expect(contrastRatio(state.border, state.bg, colors.card)).toBeGreaterThanOrEqual(3.0)
          }

          expect(contrastRatio(colors.brand!, colors.card)).toBeGreaterThanOrEqual(4.5)
          expect(contrastRatio(colors.brand!, colors.surfaceStrong)).toBeGreaterThanOrEqual(4.5)
          expect(contrastRatio(colors.brand!, colors.elevated)).toBeGreaterThanOrEqual(4.5)
          expect(contrastRatio(colors.brand!, colors.brandSoft!)).toBeGreaterThanOrEqual(4.5)

          if (paletteId === 'crimson') {
            expect(oklabDistance(colors.primary, colors.danger)).toBeGreaterThanOrEqual(6.0)
          }
          if (paletteId === 'paper') {
            expect(oklabDistance(colors.primary, colors.muted)).toBeGreaterThanOrEqual(15.0)
            expect(oklabDistance(colors.primary, colors.subtle)).toBeGreaterThanOrEqual(15.0)
          }

          expect(contrastRatio(searchTokens.fg, searchTokens.bg, colors.codeSurface)).toBeGreaterThanOrEqual(4.5)
          expect(contrastRatio(searchTokens.activeFg, searchTokens.activeBg, colors.codeSurface)).toBeGreaterThanOrEqual(4.5)
          for (const codeScheme of ['light', 'dark'] as const) {
            const codePalette = buildThemeFromPalette(paletteId, codeScheme)
            const codeSearch = SEARCH_HIGHLIGHT_TOKENS[codeScheme]
            expect(contrastRatio(codeSearch.fg, codeSearch.bg, codePalette.codeSurface)).toBeGreaterThanOrEqual(4.5)
            expect(contrastRatio(codeSearch.activeFg, codeSearch.activeBg, codePalette.codeSurface)).toBeGreaterThanOrEqual(4.5)
            expect(contrastRatio(SEMANTIC_SUCCESS_TOKENS[codeScheme].success, codePalette.codeSurface!)).toBeGreaterThanOrEqual(4.5)
            expect(contrastRatio(SEMANTIC_SUCCESS_TOKENS[codeScheme].success, codePalette.codeHeader!)).toBeGreaterThanOrEqual(3.0)
          }

          // Nested bubble contrast for solid, inverse, and soft user bubbles.
          const bubbles = getUserBubblePalettes(colors)
          const pairedBubbles = [
            { name: 'solid', palette: bubbles.solid, bg: colors.primary },
            { name: 'bubble', palette: bubbles.bubble, bg: colors.inverse },
          ] as const
          for (const entry of pairedBubbles) {
            expect(contrastRatio(entry.palette.ink, entry.bg)).toBeGreaterThanOrEqual(4.5)
            expect(contrastRatio(entry.palette.primary, entry.palette.primarySoft, entry.bg)).toBeGreaterThanOrEqual(4.5)
            expect(contrastRatio(entry.palette.ink, entry.palette.surfaceStrong, entry.bg)).toBeGreaterThanOrEqual(4.5)
            expect(contrastRatio(entry.palette.ink, entry.palette.toolSurface!, entry.bg)).toBeGreaterThanOrEqual(4.5)
            expect(contrastRatio(entry.palette.onPrimary!, entry.palette.primary, entry.bg)).toBeGreaterThanOrEqual(4.5)
            expect(contrastRatio(entry.palette.searchMatchFg!, entry.palette.searchMatchBg!, entry.bg)).toBeGreaterThanOrEqual(4.5)
            expect(contrastRatio(entry.palette.searchMatchActiveFg!, entry.palette.searchMatchActiveBg!, entry.bg)).toBeGreaterThanOrEqual(4.5)
          }
          expect(contrastRatio(bubbles.solid.searchMatchBg!, colors.primary)).toBeGreaterThanOrEqual(3.0)
          expect(oklabDistance(bubbles.solid.searchMatchBg!, colors.primary)).toBeGreaterThanOrEqual(25.0)
          expect(oklabDistance(bubbles.solid.searchMatchBg!, bubbles.solid.searchMatchActiveBg!)).toBeGreaterThanOrEqual(15.0)
          expect(contrastRatio(bubbles.solid.searchMatchActiveBg!, colors.primary)).toBeGreaterThanOrEqual(3.0)
          expect(oklabDistance(bubbles.bubble.searchMatchBg!, colors.inverse, colors.inverse)).toBeGreaterThanOrEqual(15.0)
          expect(oklabDistance(bubbles.bubble.searchMatchActiveBg!, colors.inverse)).toBeGreaterThanOrEqual(20.0)

          expect(contrastRatio(bubbles.soft.primary, bubbles.soft.primarySoft, colors.userBubble!)).toBeGreaterThanOrEqual(4.5)
          expect(contrastRatio(bubbles.soft.primary, bubbles.soft.primarySoft, colors.primarySoft)).toBeGreaterThanOrEqual(4.5)
          expect(oklabDistance(bubbles.soft.searchMatchBg!, colors.userBubble!, colors.userBubble!)).toBeGreaterThanOrEqual(12.0)
          for (const softBackdrop of [colors.userBubble!, colors.primarySoft] as const) {
            expect(contrastRatio(bubbles.soft.searchMatchFg!, bubbles.soft.searchMatchBg!, softBackdrop)).toBeGreaterThanOrEqual(4.5)
            expect(contrastRatio(bubbles.soft.searchMatchActiveFg!, bubbles.soft.searchMatchActiveBg!, softBackdrop)).toBeGreaterThanOrEqual(4.5)
          }

          // Progress strong stop, chart series, and heatmap scales do not collide with semantics.
          expect(colors.progressDone).toBeDefined()
          expect(colors.progressDone).not.toBe(colors.warning)
          expect(colors.progressDone).not.toBe(colors.success)
          expect(colors.progressDone).not.toBe(colors.danger)
          expect(colors.progressDone).not.toBe(colors.border)
          expect(contrastRatio(colors.progressDone!, colors.card)).toBeGreaterThanOrEqual(3.0)

          const chart = chartSeriesPalette(scheme)
          expect(chart).toHaveLength(8)
          expect(new Set(chart).size).toBe(chart.length)
          for (const seriesColor of chart) {
            expect(contrastRatio(seriesColor, colors.card)).toBeGreaterThanOrEqual(3.0)
            expect(contrastRatio(seriesColor, colors.background)).toBeGreaterThanOrEqual(3.0)
          }
          for (let i = 0; i < chart.length; i += 1) {
            for (let j = i + 1; j < chart.length; j += 1) {
              expect(oklabDistance(chart[i]!, chart[j]!)).toBeGreaterThanOrEqual(9.0)
            }
          }

          const heat = activityHeatmapScale(scheme)
          expect(new Set(heat).size).toBe(5)
          const heatLuminances = heat.map(hex => relativeLuminance(parseHexRgb(hex)))
          for (let i = 1; i < heatLuminances.length; i += 1) {
            if (scheme === 'light') expect(heatLuminances[i]!).toBeLessThan(heatLuminances[i - 1]!)
            else expect(heatLuminances[i]!).toBeGreaterThan(heatLuminances[i - 1]!)
          }
        },
      })),
    )

    await runScenarios(scenarios)
  })

  it('provides an optional AAA high-contrast variant across all palettes and both schemes', async () => {
    const scenarios = THEME_PALETTE_IDS.flatMap(paletteId =>
      (['light', 'dark'] as const).map((scheme: ColorScheme) => ({
        name: `${paletteId}:${scheme}:high-contrast`,
        run: () => {
          const normal = buildThemeFromPalette(paletteId, scheme)
          const colors = buildThemeFromPalette(paletteId, scheme, true)
          expect(colors).not.toBe(normal)
          expect(buildThemeFromPalette(paletteId, scheme, true)).toBe(colors)
          expect(resolveThemeColors(scheme, paletteId, true)).toBe(colors)
          expect(colors.border).not.toBe(normal.border)
          expect(colors.ink).not.toBe(normal.ink)
          expect(normal.outline).toBe('transparent')
          expect(colors.outline).toBe(colors.separator)
          expect(contrastRatio(colors.outline, colors.background)).toBeGreaterThanOrEqual(3.0)
          expect(contrastRatio(colors.outline, colors.card)).toBeGreaterThanOrEqual(3.0)
          expect(contrastRatio(colors.outline, colors.surfaceStrong)).toBeGreaterThanOrEqual(3.0)
          expect(contrastRatio(colors.ink, colors.background)).toBeGreaterThanOrEqual(7.0)
          expect(contrastRatio(colors.muted, colors.card)).toBeGreaterThanOrEqual(7.0)
          expect(contrastRatio(colors.subtle, colors.background)).toBeGreaterThanOrEqual(7.0)
          expect(contrastRatio(colors.primary, colors.background)).toBeGreaterThanOrEqual(7.0)
          expect(contrastRatio(colors.primary, colors.card)).toBeGreaterThanOrEqual(7.0)
          expect(contrastRatio(colors.primary, colors.surfaceStrong)).toBeGreaterThanOrEqual(4.5)
          expect(contrastRatio(colors.primary, colors.elevated)).toBeGreaterThanOrEqual(4.5)
          expect(contrastRatio(colors.primary, colors.primarySoft)).toBeGreaterThanOrEqual(4.5)
          expect(contrastRatio(colors.primaryStrong!, colors.primarySoft)).toBeGreaterThanOrEqual(4.5)
          expect(contrastRatio(colors.primaryStrong!, colors.primaryMuted!)).toBeGreaterThanOrEqual(4.5)
          expect(contrastRatio(colors.onPrimary!, colors.primary, colors.background)).toBeGreaterThanOrEqual(7.0)
          expect(contrastRatio(colors.onPrimary!, colors.primaryPressed, colors.background)).toBeGreaterThanOrEqual(7.0)
          expect(contrastRatio(colors.ink, colors.primarySoft)).toBeGreaterThanOrEqual(7.0)

          for (const semanticPair of [
            { fg: colors.danger, soft: colors.dangerSoft, border: colors.dangerBorder!, onSolid: colors.onDanger! },
            { fg: colors.success, soft: colors.successSoft, border: colors.successBorder!, onSolid: colors.onSuccess! },
            { fg: colors.warning, soft: colors.warningSoft, border: colors.warningBorder!, onSolid: colors.onWarning! },
          ] as const) {
            expect(contrastRatio(semanticPair.fg, colors.background)).toBeGreaterThanOrEqual(7.0)
            expect(contrastRatio(semanticPair.fg, colors.card)).toBeGreaterThanOrEqual(7.0)
            expect(contrastRatio(semanticPair.fg, semanticPair.soft)).toBeGreaterThanOrEqual(7.0)
            expect(contrastRatio(semanticPair.fg, colors.surfaceStrong)).toBeGreaterThanOrEqual(4.5)
            expect(contrastRatio(semanticPair.onSolid, semanticPair.fg)).toBeGreaterThanOrEqual(7.0)
            expect(contrastRatio(semanticPair.border, colors.surface)).toBeGreaterThanOrEqual(3.0)
            expect(contrastRatio(semanticPair.border, colors.grouped)).toBeGreaterThanOrEqual(3.0)
            expect(contrastRatio(semanticPair.border, semanticPair.soft)).toBeGreaterThanOrEqual(3.0)
          }

          expect(contrastRatio(colors.brand!, colors.background)).toBeGreaterThanOrEqual(7.0)
          expect(contrastRatio(colors.brand!, colors.card)).toBeGreaterThanOrEqual(7.0)
          expect(contrastRatio(colors.brand!, colors.brandSoft!)).toBeGreaterThanOrEqual(7.0)
          expect(contrastRatio(colors.searchMatchFg!, colors.searchMatchBg!)).toBeGreaterThanOrEqual(7.0)
          expect(contrastRatio(colors.searchMatchActiveFg!, colors.searchMatchActiveBg!)).toBeGreaterThanOrEqual(7.0)
          for (const backdrop of [colors.background, colors.codeSurface!, colors.surfaceStrong]) {
            expect(contrastRatio(colors.searchMatchBg!, backdrop)).toBeGreaterThanOrEqual(3.0)
            expect(contrastRatio(colors.searchMatchActiveBg!, backdrop)).toBeGreaterThanOrEqual(3.0)
          }
          expect(contrastRatio(colors.border, colors.background)).toBeGreaterThanOrEqual(3.0)
          expect(contrastRatio(colors.border, colors.surface)).toBeGreaterThanOrEqual(3.0)
          expect(contrastRatio(colors.border, colors.grouped)).toBeGreaterThanOrEqual(3.0)
          expect(contrastRatio(colors.border, colors.surfaceStrong)).toBeGreaterThanOrEqual(3.0)
          expect(contrastRatio(colors.border, colors.surfaceMuted!)).toBeGreaterThanOrEqual(3.0)
          expect(contrastRatio(colors.border, colors.elevated)).toBeGreaterThanOrEqual(3.0)
          expect(contrastRatio(colors.disabled, colors.background)).toBeGreaterThanOrEqual(4.5)
          expect(contrastRatio(colors.disabled, colors.surfaceMuted!)).toBeGreaterThanOrEqual(4.5)
          expect(contrastRatio(colors.disabled, colors.surfaceStrong)).toBeGreaterThanOrEqual(4.5)
          expect(contrastRatio(colors.disabled, colors.elevated)).toBeGreaterThanOrEqual(4.5)
          // Selected text keeps the ink color in RN, so the selection fill must
          // contrast with the ink itself (accent fills measured only 1.09-2.72).
          expect(contrastRatio(colors.ink, colors.selectionBg)).toBeGreaterThanOrEqual(4.5)
          expect(contrastRatio(colors.selectionBg, colors.surface)).toBeGreaterThanOrEqual(3.0)
          expect(contrastRatio(colors.selectionBg, colors.background)).toBeGreaterThanOrEqual(3.0)
          expect(contrastRatio(colors.focusRing!, colors.surface)).toBeGreaterThanOrEqual(4.5)
          expect(contrastRatio(normal.ink, normal.selectionBg)).toBeGreaterThanOrEqual(4.5)
          expect(contrastRatio(normal.selectionBg, normal.surface)).toBeGreaterThanOrEqual(3.0)
          expect(contrastRatio(colors.progressDone!, colors.progressActive!)).toBeGreaterThanOrEqual(1.75)
          expect(contrastRatio(colors.progressActive!, colors.border)).toBeGreaterThanOrEqual(2.25)

          const attention = attentionSurfacePalette(colors, scheme, true)
          for (const state of [attention.approval, attention.question, attention.running, attention.completed, attention.failed] as const) {
            expect(contrastRatio(state.fg, state.bg, colors.card)).toBeGreaterThanOrEqual(7.0)
            expect(contrastRatio(state.border, colors.grouped)).toBeGreaterThanOrEqual(3.0)
          }
        },
      })),
    )

    await runScenarios(scenarios)

    expect(paletteHighlightTokens('blue', 'light', true).primary).toBe(COLOR_PALETTES.blue.scale[700])
    expect(paletteHighlightTokens('blue', 'dark', true).primary).toBe(COLOR_PALETTES.blue.scale[200])
    expect(paletteHighlightTokens('blue', 'light').primary).toBe(COLOR_PALETTES.blue.scale[600])
    expect(paletteHighlightTokens('blue', 'dark').primary).toBe(COLOR_PALETTES.blue.scale[400])
  })

  it('derives opaque, AAA-readable high-contrast user bubble palettes without changing the normal cache path', async () => {
    const scenarios = THEME_PALETTE_IDS.flatMap(paletteId =>
      (['light', 'dark'] as const).map(scheme => ({
        name: `${paletteId}:${scheme}:bubble-high-contrast`,
        run: () => {
          const colors = buildThemeFromPalette(paletteId, scheme, true)
          const bubbles = getUserBubblePalettes(colors, true)
          expect(getUserBubblePalettes(colors, true)).toBe(bubbles)
          expect(getUserBubblePalettes(colors)).not.toBe(bubbles)
          expect(getUserBubblePalettes(colors)).toBe(getUserBubblePalettes(colors, false))

          for (const entry of [
            { name: 'solid', palette: bubbles.solid, backdrop: colors.primary },
            { name: 'bubble', palette: bubbles.bubble, backdrop: colors.inverse },
          ] as const) {
            const { palette, backdrop } = entry
            expect(palette.primarySoft, entry.name).toMatch(/^#[0-9a-f]{6}$/i)
            expect(palette.surfaceStrong, entry.name).toMatch(/^#[0-9a-f]{6}$/i)
            expect(palette.toolSurface, entry.name).toMatch(/^#[0-9a-f]{6}$/i)
            expect(palette.border, entry.name).toBe(palette.ink)
            expect(contrastRatio(palette.ink, backdrop), `${entry.name} ink`).toBeGreaterThanOrEqual(7.0)
            expect(contrastRatio(palette.ink, palette.primarySoft!, backdrop), `${entry.name} chip`).toBeGreaterThanOrEqual(7.0)
            expect(contrastRatio(palette.ink, palette.surfaceStrong!, backdrop), `${entry.name} strong surface`).toBeGreaterThanOrEqual(7.0)
            expect(contrastRatio(palette.ink, palette.toolSurface!, backdrop), `${entry.name} tool surface`).toBeGreaterThanOrEqual(7.0)
            expect(contrastRatio(palette.searchMatchFg!, palette.searchMatchBg!, backdrop), `${entry.name} search`).toBeGreaterThanOrEqual(7.0)
            expect(contrastRatio(palette.searchMatchActiveFg!, palette.searchMatchActiveBg!, backdrop), `${entry.name} active search`).toBeGreaterThanOrEqual(7.0)
            expect(contrastRatio(palette.searchMatchBg!, backdrop), `${entry.name} search fill`).toBeGreaterThanOrEqual(3.0)
            expect(contrastRatio(palette.searchMatchActiveBg!, backdrop), `${entry.name} active search fill`).toBeGreaterThanOrEqual(3.0)
            expect(oklabDistance(palette.searchMatchBg!, palette.searchMatchActiveBg!, backdrop), `${entry.name} search distinction`).toBeGreaterThanOrEqual(15.0)
            expect(contrastRatio(palette.ink, palette.selectionBg), `${entry.name} selected text`).toBeGreaterThanOrEqual(4.5)
          }

          const soft = bubbles.soft
          expect(soft.primarySoft).toMatch(/^#[0-9a-f]{6}$/i)
          expect(soft.surfaceStrong).toMatch(/^#[0-9a-f]{6}$/i)
          expect(soft.toolSurface).toMatch(/^#[0-9a-f]{6}$/i)
          expect(soft.border).toBe(colors.outline)
          expect(contrastRatio(soft.ink, soft.surfaceStrong!, colors.userBubble!)).toBeGreaterThanOrEqual(7.0)
          for (const backdrop of [colors.userBubble!, colors.primarySoft] as const) {
            expect(contrastRatio(soft.ink, backdrop)).toBeGreaterThanOrEqual(7.0)
            expect(contrastRatio(soft.primary, soft.primarySoft!, backdrop)).toBeGreaterThanOrEqual(4.5)
            expect(contrastRatio(soft.ink, soft.surfaceStrong!, backdrop)).toBeGreaterThanOrEqual(7.0)
            expect(contrastRatio(soft.searchMatchFg!, soft.searchMatchBg!, backdrop)).toBeGreaterThanOrEqual(7.0)
            expect(contrastRatio(soft.searchMatchActiveFg!, soft.searchMatchActiveBg!, backdrop)).toBeGreaterThanOrEqual(7.0)
            expect(contrastRatio(soft.searchMatchBg!, backdrop)).toBeGreaterThanOrEqual(3.0)
            expect(contrastRatio(soft.searchMatchActiveBg!, backdrop)).toBeGreaterThanOrEqual(3.0)
            expect(contrastRatio(soft.border, backdrop)).toBeGreaterThanOrEqual(3.0)
          }
          expect(contrastRatio(soft.ink, soft.selectionBg)).toBeGreaterThanOrEqual(4.5)

          // Normal-mode bubbles share the same selection fill derivation.
          const normalBubbles = getUserBubblePalettes(buildThemeFromPalette(paletteId, scheme))
          for (const palette of [normalBubbles.solid, normalBubbles.bubble, normalBubbles.soft]) {
            expect(contrastRatio(palette.ink, palette.selectionBg)).toBeGreaterThanOrEqual(4.5)
          }
        },
      })),
    )

    await runScenarios(scenarios)
  })

  it('applies high contrast when an explicit code theme targets the opposite scheme', () => {
    for (const paletteId of THEME_PALETTE_IDS) {
      for (const scheme of ['light', 'dark'] as const) {
        const appColors = buildThemeFromPalette(paletteId, scheme, true)
        const codeScheme = scheme === 'light' ? 'dark' : 'light'
        const expected = buildThemeFromPalette(paletteId, codeScheme, true)
        const high = syntaxPaletteForTheme(appColors, codeScheme, paletteId, true)
        const normal = syntaxPaletteForTheme(appColors, codeScheme, paletteId, false)

        expect(high.background).toBe(expected.codeSurface)
        expect(high.headerBackground).toBe(expected.codeHeader)
        expect(high.border).toBe(expected.separator)
        expect(high.headerText).toBe(expected.muted)
        expect(high.plain).toBe(expected.ink)
        expect(high).not.toEqual(normal)
        expect(high.background).not.toBe(normal.background)

        const direct = syntaxPaletteForTheme(appColors, scheme)
        expect(direct.background).toBe(appColors.codeSurface)
        expect(direct.plain).toBe(appColors.ink)
      }
    }
  })

  it('keeps high-contrast syntax tokens AAA readable for auto/light/dark code themes in both schemes', () => {
    const tokenKinds = ['comment', 'string', 'keyword', 'number', 'type', 'property'] as const
    // The normal-mode palettes are the pre-existing defaults; high contrast must not alter them.
    expect(LIGHT_CODE_PALETTE.comment).toBe('#0F7A2E')
    expect(LIGHT_CODE_PALETTE.keyword).toBe('#8B2FC9')
    expect(DARK_CODE_PALETTE.comment).toBe('#4ADE80')
    expect(DARK_CODE_PALETTE.string).toBe('#F87171')

    for (const paletteId of THEME_PALETTE_IDS) {
      for (const scheme of ['light', 'dark'] as const) {
        for (const highContrast of [false, true]) {
          for (const codeTheme of ['auto', 'light', 'dark'] as const) {
            const appColors = buildThemeFromPalette(paletteId, scheme, highContrast)
            const codeScheme = codeTheme === 'dark' || (codeTheme === 'auto' && scheme === 'dark')
              ? 'dark' as const
              : 'light' as const
            // Mirrors CodeBlockView: same-scheme code reuses the app theme colors,
            // a cross-scheme code theme rebuilds the target theme at that scheme.
            const palette = syntaxPaletteForTheme(
              appColors,
              codeScheme,
              codeScheme === scheme ? undefined : paletteId,
              highContrast,
            )
            const codeColors = codeScheme === scheme
              ? appColors
              : buildThemeFromPalette(paletteId, codeScheme, highContrast)
            const base = highContrast
              ? (codeScheme === 'dark' ? HIGH_CONTRAST_DARK_CODE_PALETTE : HIGH_CONTRAST_LIGHT_CODE_PALETTE)
              : (codeScheme === 'dark' ? DARK_CODE_PALETTE : LIGHT_CODE_PALETTE)

            expect(palette.background).toBe(codeColors.codeSurface)
            expect(palette.headerBackground).toBe(codeColors.codeHeader)
            expect(palette.border).toBe(codeColors.separator)
            expect(palette.headerText).toBe(codeColors.muted)
            expect(palette.plain).toBe(codeColors.ink)
            for (const kind of tokenKinds) {
              expect(palette[kind], `${paletteId}:${scheme}:${codeTheme}:${highContrast ? 'hc' : 'normal'} ${kind}`).toBe(base[kind])
              if (highContrast) {
                expect(contrastRatio(palette[kind], palette.selectionBg!), `${kind} selected in ${codeScheme}`).toBeGreaterThanOrEqual(4.5)
                expect(
                  contrastRatio(palette[kind], palette.background),
                  `${paletteId}:${scheme}:${codeTheme}:${kind} on ${palette.background}`,
                ).toBeGreaterThanOrEqual(7.0)
              }
            }
            if (highContrast) {
              expect(contrastRatio(palette.selectionBg!, palette.background)).toBeGreaterThanOrEqual(3.0)
              expect(contrastRatio(palette.plain, palette.selectionBg!)).toBeGreaterThanOrEqual(4.5)
              expect(contrastRatio(palette.plain, palette.background)).toBeGreaterThanOrEqual(7.0)
              expect(contrastRatio(palette.headerText, palette.headerBackground)).toBeGreaterThanOrEqual(7.0)
            }
          }
        }
      }
    }
  })

  it('keeps normal and high-contrast syntax palettes isolated in the shared ThemeColors cache', () => {
    const colors = buildThemeFromPalette(DEFAULT_THEME_PALETTE, 'light', true)
    const normal = syntaxPaletteForTheme(colors, 'light', undefined, false)
    const high = syntaxPaletteForTheme(colors, 'light', undefined, true)
    expect(normal.comment).toBe(LIGHT_CODE_PALETTE.comment)
    expect(high.comment).toBe(HIGH_CONTRAST_LIGHT_CODE_PALETTE.comment)
    expect(syntaxPaletteForTheme(colors, 'light', undefined, false).comment).toBe(LIGHT_CODE_PALETTE.comment)
    expect(syntaxPaletteForTheme(colors, 'light', undefined, true).comment).toBe(HIGH_CONTRAST_LIGHT_CODE_PALETTE.comment)
  })

  it('provides distinct high-contrast chart and heatmap palettes while keeping default outputs unchanged', () => {
    for (const scheme of ['light', 'dark'] as const) {
      const colors = buildThemeFromPalette(DEFAULT_THEME_PALETTE, scheme, true)
      expect(chartSeriesPalette(scheme)).toBe(CHART_SERIES_PALETTES[scheme])
      expect(chartSeriesPalette(scheme, false)).toBe(CHART_SERIES_PALETTES[scheme])

      const chart = chartSeriesPalette(scheme, true)
      expect(chart).toBe(HIGH_CONTRAST_CHART_SERIES_PALETTES[scheme])
      expect(chart).not.toEqual(CHART_SERIES_PALETTES[scheme])
      expect(chart).toHaveLength(8)
      expect(new Set(chart).size).toBe(chart.length)
      for (const seriesColor of chart) {
        expect(contrastRatio(seriesColor, colors.card)).toBeGreaterThanOrEqual(4.5)
        expect(contrastRatio(seriesColor, colors.background)).toBeGreaterThanOrEqual(4.5)
      }
      for (let i = 0; i < chart.length; i += 1) {
        for (let j = i + 1; j < chart.length; j += 1) {
          expect(oklabDistance(chart[i]!, chart[j]!)).toBeGreaterThanOrEqual(9.0)
        }
      }

      expect(activityHeatmapScale(scheme)).toBe(ACTIVITY_HEATMAP_SCALES[scheme])
      expect(activityHeatmapScale(scheme, false)).toBe(ACTIVITY_HEATMAP_SCALES[scheme])
      const heat = activityHeatmapScale(scheme, true)
      expect(heat).toBe(HIGH_CONTRAST_ACTIVITY_HEATMAP_SCALES[scheme])
      expect(heat).not.toEqual(ACTIVITY_HEATMAP_SCALES[scheme])
      expect(new Set(heat).size).toBe(5)
      const heatLuminances = heat.map(hex => relativeLuminance(parseHexRgb(hex)))
      // Level 0 stays neutral grey even in high contrast; green must mean activity.
      const [neutralR, neutralG, neutralB] = parseHexRgb(heat[0]!)
      expect(neutralR).toBe(neutralG)
      expect(neutralG).toBe(neutralB)
      for (let i = 0; i < heat.length; i += 1) {
        expect(contrastRatio(heat[i]!, colors.card)).toBeGreaterThanOrEqual(3.0)
        expect(contrastRatio(heat[i]!, colors.background)).toBeGreaterThanOrEqual(3.0)
        expect(contrastRatio(heat[i]!, colors.grouped)).toBeGreaterThanOrEqual(3.0)
        if (i > 0) {
          if (scheme === 'light') expect(heatLuminances[i]!).toBeLessThan(heatLuminances[i - 1]!)
          else expect(heatLuminances[i]!).toBeGreaterThan(heatLuminances[i - 1]!)
          expect(oklabDistance(heat[i]!, heat[i - 1]!)).toBeGreaterThanOrEqual(5.0)
          const adjacentLuminanceRatio = scheme === 'light'
            ? heatLuminances[i - 1]! / heatLuminances[i]!
            : heatLuminances[i]! / heatLuminances[i - 1]!
          expect(adjacentLuminanceRatio, `${scheme} heat step ${i - 1} -> ${i}`).toBeGreaterThanOrEqual(1.5)
        }
      }
    }
  })

  it('derives 16 distinct, readable ANSI colors for normal and high-contrast terminals', () => {
    const keys = [
      'black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white',
      'brightBlack', 'brightRed', 'brightGreen', 'brightYellow', 'brightBlue', 'brightMagenta', 'brightCyan', 'brightWhite',
    ] as const
    const hueFamilies: Array<{ keys: readonly string[]; matches: (channels: [number, number, number]) => boolean }> = [
      { keys: ['red', 'brightRed'], matches: ([r, g, b]) => r > g && r > b },
      { keys: ['green', 'brightGreen'], matches: ([r, g, b]) => g > r && g > b },
      { keys: ['yellow', 'brightYellow'], matches: ([r, g, b]) => r > b && g > b },
      { keys: ['blue', 'brightBlue'], matches: ([r, g, b]) => b > r && b > g },
      { keys: ['magenta', 'brightMagenta'], matches: ([r, g, b]) => r > g && b > g },
      { keys: ['cyan', 'brightCyan'], matches: ([r, g, b]) => g > r && b > r },
    ]

    for (const scheme of ['light', 'dark'] as const) {
      const normal = terminalAnsiPalette(scheme)
      const high = terminalAnsiPalette(scheme, true)
      expect(high).not.toEqual(normal)
      for (const [highContrast, ansi] of [[false, normal], [true, high]] as const) {
        const colors = buildThemeFromPalette(DEFAULT_THEME_PALETTE, scheme, highContrast)
        expect(Object.keys(ansi).sort()).toEqual([...keys].sort())
        expect(new Set(Object.values(ansi)).size).toBe(keys.length)
        const minimum = highContrast ? 7.0 : 4.5
        for (const key of keys) {
          expect(contrastRatio(ansi[key], colors.background), `${scheme}:${key}`).toBeGreaterThanOrEqual(minimum)
        }
        for (let i = 0; i < keys.length; i += 1) {
          for (let j = i + 1; j < keys.length; j += 1) {
            expect(oklabDistance(ansi[keys[i]!], ansi[keys[j]!])).toBeGreaterThanOrEqual(5.0)
          }
        }
        for (const family of hueFamilies) {
          for (const key of family.keys) {
            expect(family.matches(parseHexRgb(ansi[key as keyof typeof ansi])), `${scheme}:${key}`).toBe(true)
          }
        }
      }
    }
  })

  it('keeps built theme semantic tokens and attention states invariant when Crimson, Amber, Sky, or Sage scales are modified', async () => {
    vi.resetModules()
    const freshTheme = await import('../src/ui/theme')
    const freshAttention = await import('../src/screens/attention-inbox/theme')

    const crimsonScale = freshTheme.COLOR_PALETTES.crimson.scale as Record<number, string>
    const amberScale = freshTheme.COLOR_PALETTES.amber.scale as Record<number, string>
    const skyScale = freshTheme.COLOR_PALETTES.sky.scale as Record<number, string>
    const sageScale = freshTheme.COLOR_PALETTES.sage.scale as Record<number, string>

    const snapshots = [
      { scale: crimsonScale, stops: [400, 700, 900] as const, orig: {} as Record<number, string> },
      { scale: amberScale, stops: [400, 600, 900] as const, orig: {} as Record<number, string> },
      { scale: skyScale, stops: [400, 600, 900] as const, orig: {} as Record<number, string> },
      { scale: sageScale, stops: [400, 600, 900] as const, orig: {} as Record<number, string> },
    ]
    for (const entry of snapshots) {
      for (const stop of entry.stops) {
        entry.orig[stop] = entry.scale[stop]!
      }
    }

    try {
      crimsonScale[400] = '#112233'
      crimsonScale[700] = '#445566'
      crimsonScale[900] = '#010203'
      amberScale[400] = '#123456'
      amberScale[600] = '#234567'
      amberScale[900] = '#020406'
      skyScale[400] = '#223344'
      skyScale[600] = '#334455'
      skyScale[900] = '#030507'
      sageScale[400] = '#335544'
      sageScale[600] = '#224433'
      sageScale[900] = '#040605'

      expect(freshTheme.paletteHighlightTokens('crimson', 'dark').primary).toBe('#112233')
      expect(freshTheme.paletteHighlightTokens('crimson', 'light').primaryStrong).toBe('#445566')
      expect(freshTheme.paletteHighlightTokens('amber', 'dark').primary).toBe('#123456')
      expect(freshTheme.paletteHighlightTokens('sky', 'light').primary).toBe('#334455')
      expect(freshTheme.paletteHighlightTokens('sage', 'light').primary).toBe('#224433')

      for (const paletteId of ['crimson', 'amber', 'sky', 'sage'] as const) {
        for (const scheme of ['light', 'dark'] as const) {
          const danger = freshTheme.SEMANTIC_DANGER_TOKENS[scheme]
          const success = freshTheme.SEMANTIC_SUCCESS_TOKENS[scheme]
          const warning = freshTheme.SEMANTIC_WARNING_TOKENS[scheme]
          const info = freshTheme.SEMANTIC_INFO_TOKENS[scheme]
          const running = freshTheme.SEMANTIC_RUNNING_TOKENS[scheme]
          const built = freshTheme.buildThemeFromPalette(paletteId, scheme)
          const attention = freshAttention.attentionSurfacePalette(built, scheme)

          expect(built.danger).toBe(danger.danger)
          expect(built.dangerSoft).toBe(danger.dangerSoft)
          expect(built.dangerBorder).toBe(danger.dangerBorder)
          expect(built.onDanger).toBe(danger.onDanger)
          expect(built.success).toBe(success.success)
          expect(built.successSoft).toBe(success.successSoft)
          expect(built.successBorder).toBe(success.successBorder)
          expect(built.onSuccess).toBe(success.onSuccess)
          expect(built.onlineDot).toBe(success.onlineDot)
          expect(built.warning).toBe(warning.warning)
          expect(built.warningSoft).toBe(warning.warningSoft)
          expect(built.warningBorder).toBe(warning.warningBorder)
          expect(built.onWarning).toBe(warning.onWarning)

          expect(attention.approval).toEqual({
            fg: warning.warning,
            bg: warning.warningSoft,
            border: warning.warningBorder,
            dot: warning.dot,
          })
          expect(attention.question).toEqual({
            fg: info.fg,
            bg: info.bg,
            border: info.border,
            dot: info.dot,
          })
          expect(attention.running).toEqual({
            fg: running.fg,
            bg: running.bg,
            border: running.border,
            dot: running.dot,
          })
          expect(attention.completed).toEqual({
            fg: success.success,
            bg: success.successSoft,
            border: success.successBorder,
            dot: success.onlineDot,
          })
          expect(attention.failed).toEqual({
            fg: danger.inboxFg,
            bg: danger.inboxBg,
            border: danger.inboxBorder,
            dot: danger.inboxDot,
          })
        }
      }
    } finally {
      for (const entry of snapshots) {
        for (const stop of entry.stops) {
          entry.scale[stop] = entry.orig[stop]!
        }
      }
      vi.resetModules()
    }
  })

  it('threads scheme-aware chartSeriesPalette colors into buildDsBotUsageView and satisfies backend identity contrast', () => {
    const rawUsage = {
      now: '2026-12-13 12',
      owners: [
        { key: 'owner-a', name: 'Alpha', kind: 'bot' },
        { key: 'owner-b', name: 'Beta', kind: 'bot' },
      ],
      models: [
        { key: 'model-a', name: 'Model A', providerName: 'DeepSeek' },
        { key: 'model-b', name: 'Model B', providerName: 'OpenAI' },
      ],
      rows: [
        ['2026-12-13 12', 0, 0, 0, 200, 0, 0, 50, 2],
        ['2026-12-13 12', 1, 1, 0, 100, 0, 0, 20, 1],
      ],
    }

    for (const scheme of ['light', 'dark'] as const) {
      const expected = chartSeriesPalette(scheme)
      const view = buildDsBotUsageView(rawUsage, '24h', scheme)
      expect(view.byOwner.map(row => row.color)).toEqual([expected[0], expected[1]])
      expect(view.byModel.map(row => row.color)).toEqual([expected[0], expected[1]])

      const highContrastExpected = chartSeriesPalette(scheme, true)
      const highContrastView = buildDsBotUsageView(rawUsage, '24h', scheme, true)
      expect(highContrastView.byOwner.map(row => row.color)).toEqual([highContrastExpected[0], highContrastExpected[1]])
      expect(highContrastView.byModel.map(row => row.color)).toEqual([highContrastExpected[0], highContrastExpected[1]])
      const highContrastColors = buildThemeFromPalette(DEFAULT_THEME_PALETTE, scheme, true)
      for (const seriesColor of highContrastExpected) {
        expect(contrastRatio(seriesColor, highContrastColors.card)).toBeGreaterThanOrEqual(4.5)
        expect(contrastRatio(seriesColor, highContrastColors.background)).toBeGreaterThanOrEqual(4.5)
      }

      const surface = buildThemeFromPalette(DEFAULT_THEME_PALETTE, scheme)
      const backendSamples = [
        { backend: 'harness' as const },
        { backend: 'codex' as const },
        { backend: 'ds-bot' as const },
        ...(['antigravity', 'hermes', 'kimi', 'copilot', 'cursor', 'claude', 'opencode', 'pi', 'custom-agent'] as const).map(
          acpAdapter => ({ backend: 'acp' as const, acpAdapter }),
        ),
      ]
      for (const sample of backendSamples) {
        const identity = resolveAttentionBackendIdentity(sample)
        const accent = scheme === 'dark' ? identity.accentDark : identity.accentLight
        expect(contrastRatio(accent, surface.card)).toBeGreaterThanOrEqual(4.5)
        expect(contrastRatio(accent, surface.surfaceStrong)).toBeGreaterThanOrEqual(4.5)
      }
    }
  })

  it('maintains WCAG >= 3:1 Toggle thumb/track contrast on iOS and Android across all themes and schemes', async () => {
    const scenarios = THEME_PALETTE_IDS.flatMap(paletteId =>
      (['light', 'dark'] as const).flatMap(scheme =>
        ([false, true] as const).flatMap(highContrast => ([false, true] as const).flatMap(value =>
          (['ios', 'android'] as const).map(platformOS => ({
            name: `${paletteId}:${scheme}:${highContrast ? 'hc' : 'normal'}:${value ? 'on' : 'off'}:${platformOS}`,
            run: () => {
              const colors = buildThemeFromPalette(paletteId, scheme, highContrast)
              toggleHarness.colors = colors
              toggleHarness.scheme = scheme
              toggleHarness.platformOS = platformOS

              const tree = expandNode(Toggle({ value }))
              if (platformOS === 'ios') {
                const switches = findNodes(tree, 'Switch')
                expect(switches).toHaveLength(1)
                const props = switches[0]!.props ?? {}
                const trackColor = props.trackColor as { false: string; true: string }
                const thumbColor = props.thumbColor as string | undefined
                if (scheme === 'light') {
                  expect(thumbColor).toBeUndefined()
                } else {
                  expect(thumbColor).toBe(value ? colors.onPrimary : colors.white)
                }
                const effectiveTrack = value ? trackColor.true : trackColor.false
                const effectiveThumb = thumbColor ?? '#FFFFFF'
                expect(contrastRatio(effectiveThumb, effectiveTrack, colors.card)).toBeGreaterThanOrEqual(3.0)
              } else {
                const views = findNodes(tree, 'View')
                const animatedViews = findNodes(tree, 'Animated.View')
                expect(views).toHaveLength(1)
                expect(animatedViews).toHaveLength(3)
                const trackStyle = flattenStyle(views[0]!.props?.style)
                const trackActiveStyle = flattenStyle(animatedViews[0]!.props?.style)
                const thumbStyle = flattenStyle(animatedViews[1]!.props?.style)
                const thumbActiveStyle = flattenStyle(animatedViews[2]!.props?.style)

                expect(thumbStyle.overflow).not.toBe('hidden')
                const effectiveTrack = value
                  ? String(trackActiveStyle.backgroundColor)
                  : String(trackStyle.backgroundColor)
                const effectiveThumb = value
                  ? String(thumbActiveStyle.backgroundColor)
                  : String(thumbStyle.backgroundColor)
                expect(contrastRatio(effectiveThumb, effectiveTrack, colors.card)).toBeGreaterThanOrEqual(3.0)
              }
            },
          })),
        )),
      ),
    )

    await runScenarios(scenarios)
  })

  it('maintains WCAG >= 3:1 DshFileTypeIcon glyph and tile contrast across all categories and schemes', () => {
    const categories: readonly DshFileCategory[] = ['image', 'code', 'markdown', 'excel', 'pdf', 'ppt', 'word', 'other']
    for (const highContrast of [false, true] as const) {
      for (const scheme of ['light', 'dark'] as const) {
        const surface = buildThemeFromPalette(DEFAULT_THEME_PALETTE, scheme, highContrast)
        for (const category of categories) {
          const theme = getDshCategoryTheme(category, scheme, highContrast)
          expect(contrastRatio('#FFFFFF', theme.color), `${category}:${scheme}:${highContrast}`).toBeGreaterThanOrEqual(3.0)
          expect(contrastRatio(theme.color, surface.card)).toBeGreaterThanOrEqual(3.0)
          expect(contrastRatio(theme.color, theme.bgTint, surface.card)).toBeGreaterThanOrEqual(3.0)
          if (scheme === 'dark') {
            expect(contrastRatio(theme.color, surface.surfaceMuted!)).toBeGreaterThanOrEqual(3.0)
          }
        }
      }
    }
  })

  it('parses legacy boolean high-contrast storage and resolves the system preference', () => {
    // Legacy builds persisted a bare boolean under the same key.
    expect(parseHighContrastPreference(true)).toBe('on')
    expect(parseHighContrastPreference(false)).toBe('off')
    expect(parseHighContrastPreference('on')).toBe('on')
    expect(parseHighContrastPreference('off')).toBe('off')
    expect(parseHighContrastPreference('system')).toBe('system')
    expect(parseHighContrastPreference(undefined)).toBe('system')
    expect(parseHighContrastPreference('banana')).toBe('system')
    expect(parseHighContrastPreference(null)).toBe('system')

    expect(resolveHighContrast('on', false)).toBe(true)
    expect(resolveHighContrast('on', undefined)).toBe(true)
    expect(resolveHighContrast('off', true)).toBe(false)
    expect(resolveHighContrast('system', true)).toBe(true)
    expect(resolveHighContrast('system', false)).toBe(false)
    expect(resolveHighContrast('system', undefined)).toBe(false)
  })

  it('tokenizes code and falls back to plain text for oversized input', () => {
    const tokens = highlightCode('// note\nconst count = 42;\nfetchJson("https://example.invalid");', 'ts')
    expect(tokens.some(t => t.kind === 'comment' && t.text === '// note')).toBe(true)
    expect(tokens.some(t => t.kind === 'keyword' && t.text === 'const')).toBe(true)
    expect(tokens.some(t => t.kind === 'number' && t.text === '42')).toBe(true)
    expect(tokens.some(t => t.kind === 'function' && t.text === 'fetchJson')).toBe(true)
    expect(tokens.some(t => t.kind === 'string' && t.text === '"https://example.invalid"')).toBe(true)

    const oversized = 'const x = 1;\n'.repeat(500)
    expect(highlightCode(oversized, 'ts')).toEqual([{ kind: 'plain', text: oversized }])
  })
})
