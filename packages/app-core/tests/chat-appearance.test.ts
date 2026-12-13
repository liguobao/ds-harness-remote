import { describe, expect, it, vi } from 'vitest'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'

vi.mock('lucide-react-native', () => ({
  Activity: 'Activity',
  AlertCircle: 'AlertCircle',
  CheckCircle2: 'CheckCircle2',
  HelpCircle: 'HelpCircle',
  ShieldAlert: 'ShieldAlert',
}))

import {
  COLOR_PALETTES,
  DEFAULT_CHAT_APPEARANCE,
  DEFAULT_THEME_PALETTE,
  SEMANTIC_DANGER_TOKENS,
  THEME_PALETTE_IDS,
  activityHeatmapScale,
  buildThemeFromPalette,
  chartSeriesPalette,
  getUserBubblePalettes,
  isThemePaletteId,
  normalizeChatAppearance,
  paletteHighlightTokens,
  parseThemePaletteId,
  resolveThemeColors,
  resolveThemePaletteId,
  type ChatAccentPreset,
  type ColorScheme,
} from '../src/ui/theme'
import { attentionSurfacePalette } from '../src/screens/attention-inbox/theme'
import { highlightCode } from '../src/ui/syntax-highlight'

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

describe('chat appearance settings and syntax highlighting', () => {
  it('normalizes invalid or legacy stored appearance payloads safely to the unified palette and typography system', () => {
    expect(normalizeChatAppearance(null)).toEqual(DEFAULT_CHAT_APPEARANCE)
    expect(normalizeChatAppearance([])).toEqual(DEFAULT_CHAT_APPEARANCE)
    expect(DEFAULT_THEME_PALETTE).toBe('indigo')
    expect(DEFAULT_CHAT_APPEARANCE.accent).toBe('indigo')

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

  it('folds retired stone/graphite/slate into paper and coral into crimson while preserving other appearance preferences', () => {
    expect(THEME_PALETTE_IDS).toEqual(['paper', 'indigo', 'sky', 'crimson', 'amber', 'sage'])
    for (const retired of ['stone', 'graphite', 'slate', 'coral'] as const) {
      expect(THEME_PALETTE_IDS).not.toContain(retired)
      expect(isThemePaletteId(retired)).toBe(false)
    }

    const migrations: Array<{ legacy: string; target: 'paper' | 'crimson' }> = [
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

  it('exposes 4-tier accent tokens, compatible aliases, WCAG contrast, and decoupled semantic/data colors across all 6 themes', async () => {
    const scenarios = THEME_PALETTE_IDS.flatMap(paletteId =>
      (['light', 'dark'] as const).map((scheme: ColorScheme) => ({
        name: `${paletteId}:${scheme}`,
        run: () => {
          const scale = COLOR_PALETTES[paletteId].scale
          const highlight = paletteHighlightTokens(paletteId, scheme)
          const expectedStops = scheme === 'dark'
            ? { soft: scale[900], muted: scale[800], base: scale[400], strong: scale[300], onPrimary: scale[900] }
            : { soft: scale[50], muted: scale[100], base: scale[600], strong: scale[700], onPrimary: '#FFFFFF' }

          expect(highlight.primarySoft).toBe(expectedStops.soft)
          expect(highlight.primaryMuted).toBe(expectedStops.muted)
          expect(highlight.primary).toBe(expectedStops.base)
          expect(highlight.primaryStrong).toBe(expectedStops.strong)
          expect(highlight.onPrimary).toBe(expectedStops.onPrimary)
          expect(highlight.primaryPressed).toBe(highlight.primaryStrong)
          expect(highlight.accent).toBe(highlight.primaryStrong)
          expect(highlight.accentSoft).toBe(highlight.primaryMuted)
          expect(highlight.userBubble).toBe(highlight.primaryMuted)

          const colors = buildThemeFromPalette(paletteId, scheme)
          const danger = SEMANTIC_DANGER_TOKENS[scheme]
          const attention = attentionSurfacePalette(colors, scheme)

          // Danger colors remain completely independent of the active accent palette.
          expect(colors.danger).toBe(danger.danger)
          expect(colors.dangerSoft).toBe(danger.dangerSoft)
          expect(colors.dangerBorder).toBe(danger.dangerBorder)
          expect(colors.onDanger).toBe(danger.onDanger)
          expect(attention.failed).toEqual({
            fg: danger.inboxFg,
            bg: danger.inboxBg,
            border: danger.inboxBorder,
            dot: danger.inboxDot,
          })

          // Primary & semantic WCAG AA checks.
          expect(contrastRatio(colors.onPrimary!, colors.primary, colors.background)).toBeGreaterThanOrEqual(4.5)
          expect(contrastRatio(colors.primary, colors.background)).toBeGreaterThanOrEqual(4.5)
          expect(contrastRatio(colors.primary, colors.card)).toBeGreaterThanOrEqual(4.5)
          expect(contrastRatio(colors.primary, colors.primarySoft)).toBeGreaterThanOrEqual(4.5)
          expect(contrastRatio(colors.primaryStrong!, colors.primarySoft)).toBeGreaterThanOrEqual(4.5)
          expect(contrastRatio(colors.primaryStrong!, colors.primaryMuted!)).toBeGreaterThanOrEqual(4.5)
          expect(contrastRatio(colors.ink, colors.primarySoft)).toBeGreaterThanOrEqual(4.5)

          expect(contrastRatio(colors.danger, colors.background)).toBeGreaterThanOrEqual(4.5)
          expect(contrastRatio(colors.danger, colors.card)).toBeGreaterThanOrEqual(4.5)
          expect(contrastRatio(colors.danger, colors.dangerSoft)).toBeGreaterThanOrEqual(4.5)
          expect(contrastRatio(colors.onDanger!, colors.danger)).toBeGreaterThanOrEqual(4.5)
          expect(contrastRatio(colors.dangerBorder!, colors.surface)).toBeGreaterThanOrEqual(3.0)
          expect(contrastRatio(colors.dangerBorder!, colors.dangerSoft)).toBeGreaterThanOrEqual(3.0)
          expect(contrastRatio(attention.failed.fg, attention.failed.bg, colors.card)).toBeGreaterThanOrEqual(4.5)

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
          }
          expect(contrastRatio(bubbles.soft.primary, bubbles.soft.primarySoft, colors.userBubble!)).toBeGreaterThanOrEqual(4.5)
          expect(contrastRatio(bubbles.soft.primary, bubbles.soft.primarySoft, colors.primarySoft)).toBeGreaterThanOrEqual(4.5)

          // Independent statusActive, chart series, and heatmap scales do not collide.
          expect(colors.statusActive).toBeDefined()
          expect(colors.statusActive).not.toBe(colors.warning)
          expect(colors.statusActive).not.toBe(colors.success)
          expect(colors.statusActive).not.toBe(colors.danger)
          expect(colors.statusActive).not.toBe(colors.border)
          expect(contrastRatio(colors.statusActive!, colors.card)).toBeGreaterThanOrEqual(3.0)

          const chart = chartSeriesPalette(scheme)
          expect(new Set(chart).size).toBe(chart.length)
          for (const seriesColor of chart) {
            expect(contrastRatio(seriesColor, colors.card)).toBeGreaterThanOrEqual(3.0)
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

  it('keeps built theme danger tokens and attention failed state invariant when the Crimson palette scale is modified', async () => {
    vi.resetModules()
    const freshTheme = await import('../src/ui/theme')
    const freshAttention = await import('../src/screens/attention-inbox/theme')

    const crimsonScale = freshTheme.COLOR_PALETTES.crimson.scale as Record<number, string>
    const original400 = crimsonScale[400]!
    const original700 = crimsonScale[700]!
    const original900 = crimsonScale[900]!

    try {
      crimsonScale[400] = '#112233'
      crimsonScale[700] = '#445566'
      crimsonScale[900] = '#010203'

      expect(freshTheme.paletteHighlightTokens('crimson', 'dark').primary).toBe('#112233')
      expect(freshTheme.paletteHighlightTokens('crimson', 'light').primaryStrong).toBe('#445566')

      for (const scheme of ['light', 'dark'] as const) {
        const expected = freshTheme.SEMANTIC_DANGER_TOKENS[scheme]
        const built = freshTheme.buildThemeFromPalette('crimson', scheme)
        expect(built.danger).toBe(expected.danger)
        expect(built.dangerSoft).toBe(expected.dangerSoft)
        expect(built.dangerBorder).toBe(expected.dangerBorder)
        expect(built.onDanger).toBe(expected.onDanger)
        expect(freshAttention.attentionSurfacePalette(built, scheme).failed).toEqual({
          fg: expected.inboxFg,
          bg: expected.inboxBg,
          border: expected.inboxBorder,
          dot: expected.inboxDot,
        })
      }
    } finally {
      crimsonScale[400] = original400
      crimsonScale[700] = original700
      crimsonScale[900] = original900
      vi.resetModules()
    }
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
