import { describe, expect, it } from 'vitest'
import {
  COLOR_PALETTES,
  DEFAULT_CHAT_APPEARANCE,
  PALETTE_STOPS,
  THEME_PALETTE_IDS,
  buildThemeFromPalette,
  normalizeChatAppearance,
  resolveChatMetrics,
  resolveThemeColors,
} from '../src/ui/theme'
import { highlightCode, syntaxPaletteForTheme } from '../src/ui/syntax-highlight'

function relativeLuminance(hex: string): number {
  const rgb = [1, 3, 5].map(offset => Number.parseInt(hex.slice(offset, offset + 2), 16) / 255)
  const [r, g, b] = rgb.map(channel => (channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4))
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!
}

function contrastRatio(fg: string, bg: string): number {
  const a = relativeLuminance(fg)
  const b = relativeLuminance(bg)
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)
}

describe('chat appearance normalization, metrics, 10-stop palettes and syntax highlighting', () => {
  it('normalizes invalid or legacy stored appearance payloads safely to the new palette system', () => {
    expect(normalizeChatAppearance(null)).toEqual(DEFAULT_CHAT_APPEARANCE)
    expect(normalizeChatAppearance([])).toEqual(DEFAULT_CHAT_APPEARANCE)
    expect(DEFAULT_CHAT_APPEARANCE.accent).toBe('paper')

    expect(normalizeChatAppearance({
      fontScale: 'huge',
      spacingScale: 'relaxed',
      letterSpacing: 'wider',
      accent: 'emerald',
      bubbleStyle: 'solid',
      codeTheme: 'dark',
    })).toEqual({
      fontScale: DEFAULT_CHAT_APPEARANCE.fontScale,
      spacingScale: 'relaxed',
      letterSpacing: 'wider',
      accent: 'sage',
      bubbleStyle: 'solid',
      codeTheme: 'dark',
    })

    expect(normalizeChatAppearance({ accent: 'deepseek' }).accent).toBe('paper')
    expect(normalizeChatAppearance({ accent: 'sky' }).accent).toBe('sky')
  })

  it('uses every stop (50..900) of each selected palette across Light and Dark themes and satisfies WCAG AA contrast', () => {
    for (const id of THEME_PALETTE_IDS) {
      const def = COLOR_PALETTES[id]
      const expectedStops = PALETTE_STOPS.map(stop => def.scale[stop])

      for (const scheme of ['light', 'dark'] as const) {
        const theme = buildThemeFromPalette(id, scheme)
        const themeValues = new Set([
          theme.background,
          theme.surface,
          theme.card,
          theme.surfaceStrong,
          theme.surfaceMuted,
          theme.ink,
          theme.muted,
          theme.subtle,
          theme.primary,
          theme.primaryPressed,
          theme.primarySoft,
          theme.accent,
          theme.inverse,
          theme.onInverse,
          theme.border,
          theme.separator,
          theme.disabled,
          theme.onPrimary,
        ])

        for (const hex of expectedStops) {
          expect(themeValues.has(hex)).toBe(true)
        }

        expect(contrastRatio(theme.ink, theme.background)).toBeGreaterThanOrEqual(7)
        expect(contrastRatio(theme.ink, theme.card)).toBeGreaterThanOrEqual(7)
        expect(contrastRatio(theme.ink, theme.surfaceStrong)).toBeGreaterThanOrEqual(4.5)
        expect(contrastRatio(theme.ink, theme.primarySoft)).toBeGreaterThanOrEqual(4.5)
        expect(contrastRatio(theme.ink, theme.userBubble!)).toBeGreaterThanOrEqual(4.5)
        expect(contrastRatio(theme.muted, theme.background)).toBeGreaterThanOrEqual(4.5)
        expect(contrastRatio(theme.muted, theme.card)).toBeGreaterThanOrEqual(4.5)
        expect(contrastRatio(theme.muted, theme.surfaceStrong)).toBeGreaterThanOrEqual(4.5)
        expect(contrastRatio(theme.subtle, theme.card)).toBeGreaterThanOrEqual(4.5)
        expect(contrastRatio(theme.subtle, theme.background)).toBeGreaterThanOrEqual(4.5)
        expect(contrastRatio(theme.primary, theme.card)).toBeGreaterThanOrEqual(4.5)
        expect(contrastRatio(theme.primary, theme.background)).toBeGreaterThanOrEqual(4.5)
        expect(contrastRatio(theme.primary, theme.primarySoft)).toBeGreaterThanOrEqual(4.5)
        expect(contrastRatio(theme.primary, theme.surfaceStrong)).toBeGreaterThanOrEqual(4.5)
        expect(contrastRatio(theme.accent, theme.accentSoft)).toBeGreaterThanOrEqual(4.5)
        expect(contrastRatio(theme.onPrimary!, theme.primary)).toBeGreaterThanOrEqual(4.5)
        expect(contrastRatio(theme.onPrimary!, theme.primaryPressed)).toBeGreaterThanOrEqual(4.5)
        expect(contrastRatio(theme.onInverse, theme.inverse)).toBeGreaterThanOrEqual(7)
        expect(contrastRatio(theme.onSuccess!, theme.success)).toBeGreaterThanOrEqual(4.5)
        expect(contrastRatio(theme.onWarning!, theme.warning)).toBeGreaterThanOrEqual(4.5)
        expect(contrastRatio(theme.onDanger!, theme.danger)).toBeGreaterThanOrEqual(4.5)
        expect(contrastRatio(theme.success, theme.card)).toBeGreaterThanOrEqual(4.5)
        expect(contrastRatio(theme.success, theme.successSoft)).toBeGreaterThanOrEqual(4.5)
        expect(contrastRatio(theme.warning, theme.card)).toBeGreaterThanOrEqual(4.5)
        expect(contrastRatio(theme.warning, theme.warningSoft)).toBeGreaterThanOrEqual(4.5)
        expect(contrastRatio(theme.danger, theme.card)).toBeGreaterThanOrEqual(4.5)
        expect(contrastRatio(theme.danger, theme.dangerSoft)).toBeGreaterThanOrEqual(4.5)
      }
    }

    const skyLight = resolveThemeColors('light', 'sky')
    expect(skyLight.background).toBe('#DBEEFE')
    expect(skyLight.surface).toBe('#F0F8FE')
    expect(skyLight.primary).toBe('#1E5780')
    expect(skyLight.ink).toBe('#01263F')

    const graphiteDark = resolveThemeColors('dark', 'graphite')
    expect(graphiteDark.background).toBe('#1F1E1C')
    expect(graphiteDark.surface).toBe('#3B3A38')
    expect(graphiteDark.primary).toBe('#D9D7D4')
    expect(graphiteDark.onPrimary).toBe('#1F1E1C')
  })

  it('derives syntax palettes from the active color palette with >=4.5:1 contrast, no comment collisions, and stable cache hits', () => {
    for (const id of THEME_PALETTE_IDS) {
      for (const appScheme of ['light', 'dark'] as const) {
        const theme = buildThemeFromPalette(id, appScheme)
        for (const codeScheme of ['light', 'dark'] as const) {
          const override = codeScheme === appScheme ? undefined : id
          const spA = syntaxPaletteForTheme(theme, codeScheme, override)
          const spB = syntaxPaletteForTheme(theme, codeScheme, override)
          expect(spB).toBe(spA)
          expect(contrastRatio(spA.headerText, spA.headerBackground)).toBeGreaterThanOrEqual(4.5)
          const tokenColors = [spA.string, spA.keyword, spA.number, spA.type, spA.function, spA.property]
          expect(tokenColors.includes(spA.comment)).toBe(false)
          for (const fg of [spA.plain, spA.comment, spA.operator, ...tokenColors]) {
            expect(contrastRatio(fg, spA.background)).toBeGreaterThanOrEqual(4.5)
          }
        }
      }
    }

    const skyLight = resolveThemeColors('light', 'sky')
    const skySyntax = syntaxPaletteForTheme(skyLight, 'light')
    expect(skySyntax.background).toBe(skyLight.codeSurface)
    expect(skySyntax.headerBackground).toBe(skyLight.codeHeader)
    expect(skySyntax.plain).toBe(skyLight.ink)

    const skyDarkSyntax = syntaxPaletteForTheme(skyLight, 'dark', 'sky')
    expect(skyDarkSyntax.background).toBe('#01263F')
    expect(skyDarkSyntax.plain).toBe('#DBEEFE')

    const smTight = resolveChatMetrics({ ...DEFAULT_CHAT_APPEARANCE, fontScale: 'sm', spacingScale: 'tight', letterSpacing: 'normal' })
    const xlRelaxed = resolveChatMetrics({ ...DEFAULT_CHAT_APPEARANCE, fontScale: 'xl', spacingScale: 'relaxed', letterSpacing: 'wider' })

    expect(xlRelaxed.bodyFontSize).toBeGreaterThan(smTight.bodyFontSize)
    expect(xlRelaxed.bodyLineHeight).toBeGreaterThan(smTight.bodyLineHeight)
    expect(xlRelaxed.paragraphGap).toBeGreaterThan(smTight.paragraphGap)
    expect(xlRelaxed.letterSpacing).toBeGreaterThan(smTight.letterSpacing)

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
