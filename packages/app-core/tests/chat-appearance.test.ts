import { describe, expect, it } from 'vitest'
import {
  CHAT_ACCENT_SWATCHES,
  COLOR_PALETTES,
  DARK_NEUTRAL_SURFACE,
  DEFAULT_CHAT_APPEARANCE,
  DEFAULT_THEME_PALETTE,
  LIGHT_NEUTRAL_SURFACE,
  THEME_PALETTE_IDS,
  TYPOGRAPHY_PRESETS,
  buildThemeFromPalette,
  getUserBubblePalettes,
  isThemePaletteId,
  normalizeChatAppearance,
  paletteHighlightTokens,
  parseThemePaletteId,
  resolveChatMetrics,
  resolveThemeColors,
  type ChatAccentPreset,
} from '../src/ui/theme'
import { formatCodeLanguageLabel, highlightCode, syntaxPaletteForTheme } from '../src/ui/syntax-highlight'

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

function blendRgbaOverHex(rgba: string, bgHex: string): string {
  const match = rgba.match(/^rgba\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*([\d.]+)\s*\)$/)
  if (!match) return rgba
  const fgR = Number(match[1])
  const fgG = Number(match[2])
  const fgB = Number(match[3])
  const alpha = Number(match[4])
  const bgR = Number.parseInt(bgHex.slice(1, 3), 16)
  const bgG = Number.parseInt(bgHex.slice(3, 5), 16)
  const bgB = Number.parseInt(bgHex.slice(5, 7), 16)
  const r = Math.round(fgR * alpha + bgR * (1 - alpha))
  const g = Math.round(fgG * alpha + bgG * (1 - alpha))
  const b = Math.round(fgB * alpha + bgB * (1 - alpha))
  return `#${[r, g, b].map(channel => channel.toString(16).padStart(2, '0')).join('')}`
}

describe('chat appearance normalization, metrics, 10-stop palettes and syntax highlighting', () => {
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

  it('folds the retired stone and graphite accents into paper without resetting stored settings', () => {
    expect(THEME_PALETTE_IDS).not.toContain('stone')
    expect(THEME_PALETTE_IDS).not.toContain('graphite')
    expect(THEME_PALETTE_IDS).toContain('paper')

    for (const legacy of ['stone', 'graphite'] as const) {
      expect(parseThemePaletteId(legacy)).toBe('paper')
      expect(normalizeChatAppearance({ accent: legacy })).toEqual({
        ...DEFAULT_CHAT_APPEARANCE,
        accent: 'paper',
      })
      // Stored ids reach the resolver as opaque strings, so exercise it past the narrow preset type.
      const stored = legacy as ChatAccentPreset
      expect(resolveThemeColors('light', stored)).toBe(resolveThemeColors('light', 'paper'))
      expect(resolveThemeColors('dark', stored)).toBe(resolveThemeColors('dark', 'paper'))
    }

    expect(isThemePaletteId('stone')).toBe(false)
    expect(isThemePaletteId('graphite')).toBe(false)
  })

  it('pairs pure white/black neutral chrome with 8-palette highlights and satisfies WCAG AA contrast', () => {
    for (const id of THEME_PALETTE_IDS) {
      const def = COLOR_PALETTES[id]

      for (const scheme of ['light', 'dark'] as const) {
        const theme = buildThemeFromPalette(id, scheme)
        const expectedNeutral = scheme === 'dark' ? DARK_NEUTRAL_SURFACE : LIGHT_NEUTRAL_SURFACE
        const expectedHighlight = paletteHighlightTokens(id, scheme)
        const swatch = CHAT_ACCENT_SWATCHES[id][scheme]

        expect(theme.background).toBe(scheme === 'dark' ? '#121212' : '#FFFFFF')
        expect(theme.card).toBe(expectedNeutral.card)
        expect(theme.surface).toBe(expectedNeutral.surface)
        expect(theme.grouped).toBe(expectedNeutral.grouped)
        expect(theme.codeSurface).toBe(expectedNeutral.codeSurface)
        if (scheme === 'dark') {
          expect(theme.card).not.toBe(theme.background)
          expect(theme.codeSurface).not.toBe(theme.background)
          expect(theme.codeSurface).not.toBe(theme.card)
        } else {
          expect(theme.grouped).not.toBe(theme.background)
          expect(theme.codeSurface).not.toBe(theme.background)
          expect(theme.surfaceStrong).not.toBe(theme.background)
        }

        expect(theme.primary).toBe(expectedHighlight.primary)
        expect(theme.primaryPressed).toBe(expectedHighlight.primaryPressed)
        expect(theme.primarySoft).toBe(expectedHighlight.primarySoft)
        expect(theme.accent).toBe(expectedHighlight.accent)
        expect(theme.accentSoft).toBe(expectedHighlight.accentSoft)
        expect(theme.onPrimary).toBe(expectedHighlight.onPrimary)
        expect(theme.userBubble).toBe(expectedHighlight.userBubble)
        expect(theme.userBubble).toBe(def.scale[scheme === 'dark' ? 800 : 100])
        expect(swatch).toEqual({
          primary: expectedHighlight.primary,
          primaryPressed: expectedHighlight.primaryPressed,
          primarySoft: expectedHighlight.primarySoft,
          onPrimary: expectedHighlight.onPrimary,
        })

        const paletteHexes = new Set(Object.values(def.scale))
        expect(paletteHexes.has(theme.primary)).toBe(true)
        expect(paletteHexes.has(theme.primaryPressed)).toBe(true)
        expect(paletteHexes.has(theme.primarySoft)).toBe(true)
        expect(paletteHexes.has(theme.accent)).toBe(true)
        expect(paletteHexes.has(theme.accentSoft)).toBe(true)
        expect(paletteHexes.has(theme.userBubble!)).toBe(true)

        expect(contrastRatio(theme.ink, theme.background)).toBeGreaterThanOrEqual(7)
        expect(contrastRatio(theme.ink, theme.card)).toBeGreaterThanOrEqual(7)
        expect(contrastRatio(theme.ink, theme.grouped)).toBeGreaterThanOrEqual(7)
        expect(contrastRatio(theme.ink, theme.surfaceStrong)).toBeGreaterThanOrEqual(4.5)
        expect(contrastRatio(theme.ink, theme.primarySoft)).toBeGreaterThanOrEqual(4.5)
        expect(contrastRatio(theme.ink, theme.userBubble!)).toBeGreaterThanOrEqual(4.5)
        expect(contrastRatio(theme.accent, theme.userBubble!)).toBeGreaterThanOrEqual(4.5)
        expect(contrastRatio(theme.muted, theme.userBubble!)).toBeGreaterThanOrEqual(4.5)
        expect(contrastRatio(theme.muted, theme.background)).toBeGreaterThanOrEqual(4.5)
        expect(contrastRatio(theme.muted, theme.card)).toBeGreaterThanOrEqual(4.5)
        expect(contrastRatio(theme.muted, theme.grouped)).toBeGreaterThanOrEqual(4.5)
        expect(contrastRatio(theme.muted, theme.surfaceStrong)).toBeGreaterThanOrEqual(4.5)
        expect(contrastRatio(theme.subtle, theme.background)).toBeGreaterThanOrEqual(4.5)
        expect(contrastRatio(theme.subtle, theme.card)).toBeGreaterThanOrEqual(4.5)
        expect(contrastRatio(theme.subtle, theme.grouped)).toBeGreaterThanOrEqual(4.5)
        expect(contrastRatio(theme.primary, theme.background)).toBeGreaterThanOrEqual(4.5)
        expect(contrastRatio(theme.primary, theme.card)).toBeGreaterThanOrEqual(4.5)
        expect(contrastRatio(theme.primary, theme.grouped)).toBeGreaterThanOrEqual(4.5)
        expect(contrastRatio(theme.primary, theme.primarySoft)).toBeGreaterThanOrEqual(4.5)
        expect(contrastRatio(theme.primary, theme.surfaceStrong)).toBeGreaterThanOrEqual(4.5)
        expect(contrastRatio(theme.accent, theme.accentSoft)).toBeGreaterThanOrEqual(4.5)
        expect(contrastRatio(theme.onPrimary!, theme.primary)).toBeGreaterThanOrEqual(4.5)
        expect(contrastRatio(theme.onPrimary!, theme.primaryPressed)).toBeGreaterThanOrEqual(4.5)
        expect(contrastRatio(theme.onInverse, theme.inverse)).toBeGreaterThanOrEqual(7)
        expect(contrastRatio(theme.onSuccess!, theme.success)).toBeGreaterThanOrEqual(4.5)
        expect(contrastRatio(theme.onWarning!, theme.warning)).toBeGreaterThanOrEqual(4.5)
        expect(contrastRatio(theme.onDanger!, theme.danger)).toBeGreaterThanOrEqual(4.5)
        expect(contrastRatio(theme.success, theme.background)).toBeGreaterThanOrEqual(4.5)
        expect(contrastRatio(theme.success, theme.card)).toBeGreaterThanOrEqual(4.5)
        expect(contrastRatio(theme.success, theme.successSoft)).toBeGreaterThanOrEqual(4.5)
        expect(contrastRatio(theme.warning, theme.background)).toBeGreaterThanOrEqual(4.5)
        expect(contrastRatio(theme.warning, theme.card)).toBeGreaterThanOrEqual(4.5)
        expect(contrastRatio(theme.warning, theme.warningSoft)).toBeGreaterThanOrEqual(4.5)
        expect(contrastRatio(theme.danger, theme.background)).toBeGreaterThanOrEqual(4.5)
        expect(contrastRatio(theme.danger, theme.card)).toBeGreaterThanOrEqual(4.5)
        expect(contrastRatio(theme.danger, theme.dangerSoft)).toBeGreaterThanOrEqual(4.5)
      }
    }

    const skyLight = resolveThemeColors('light', 'sky')
    const indigoLight = resolveThemeColors('light', 'indigo')
    const coralLight = resolveThemeColors('light', 'coral')
    expect(new Set([skyLight.primary, indigoLight.primary, coralLight.primary]).size).toBe(3)
    expect(skyLight.userBubble).not.toBe(coralLight.userBubble)
    expect(resolveThemeColors('dark', 'sky').userBubble).not.toBe(resolveThemeColors('dark', 'coral').userBubble)

    expect(skyLight.background).toBe('#FFFFFF')
    expect(skyLight.surface).toBe('#FFFFFF')
    expect(skyLight.primary).toBe('#3071A1')
    expect(skyLight.primarySoft).toBe('#F0F8FE')
    expect(skyLight.ink).toBe('#0D0D0D')

    const paperDark = resolveThemeColors('dark', 'paper')
    expect(paperDark.background).toBe('#121212')
    expect(paperDark.surface).toBe('#1E1E1E')
    expect(paperDark.primary).toBe('#A3A19D')
    expect(paperDark.onPrimary).toBe('#252420')
  })

  it('keeps switch thumbs and input boundaries identifiable across every palette and scheme', () => {
    for (const id of THEME_PALETTE_IDS) {
      for (const scheme of ['light', 'dark'] as const) {
        const theme = buildThemeFromPalette(id, scheme)

        // Android switch: on track is `primary`, off track is `disabled`; the
        // thumb uses `onPrimary` in both states.
        expect(contrastRatio(theme.onPrimary!, theme.primary)).toBeGreaterThanOrEqual(3)
        expect(contrastRatio(theme.onPrimary!, theme.disabled)).toBeGreaterThanOrEqual(3)

        // The composer fill is `elevated` on a `background` canvas, so its
        // border must be identifiable against both adjacent surfaces.
        expect(theme.controlBorder).toBeDefined()
        expect(theme.controlBorder).not.toBe(theme.separator)
        expect(contrastRatio(theme.controlBorder!, theme.elevated)).toBeGreaterThanOrEqual(3)
        expect(contrastRatio(theme.controlBorder!, theme.background)).toBeGreaterThanOrEqual(3)
      }
    }
  })

  it('keeps the dark neutral surface ladder monotonically brightening from canvas to elevated chrome', () => {
    const dark = DARK_NEUTRAL_SURFACE

    const ladder = [
      dark.background,
      dark.grouped,
      dark.codeSurface,
      dark.card,
      dark.toolSurface,
      dark.surfaceMuted,
      dark.surfaceStrong,
      dark.elevated,
    ] as const

    for (let i = 1; i < ladder.length; i += 1) {
      expect(relativeLuminance(ladder[i]!)).toBeGreaterThan(relativeLuminance(ladder[i - 1]!))
    }

    // Same-surface tokens must stay in lockstep with their ladder slot.
    expect(dark.surface).toBe(dark.card)
    expect(dark.cardOpaque).toBe(dark.card)
    expect(dark.codeHeader).toBe(dark.toolSurface)
    // The code surface must never sink back below the canvas (issue #735 regression guard).
    expect(relativeLuminance(dark.codeSurface)).toBeGreaterThan(relativeLuminance(dark.background))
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
    expect(skyDarkSyntax.background).toBe('#181A1E')
    expect(skyDarkSyntax.plain).toBe('#F5F5F5')

    const sm = resolveChatMetrics({ ...DEFAULT_CHAT_APPEARANCE, fontScale: 'sm' })
    const md = resolveChatMetrics({ ...DEFAULT_CHAT_APPEARANCE, fontScale: 'md' })
    const lg = resolveChatMetrics({ ...DEFAULT_CHAT_APPEARANCE, fontScale: 'lg' })
    const xl = resolveChatMetrics({ ...DEFAULT_CHAT_APPEARANCE, fontScale: 'xl' })

    expect([sm.bodyFontSize, md.bodyFontSize, lg.bodyFontSize, xl.bodyFontSize]).toEqual([14, 16, 18, 20])
    expect([sm.bodyLineHeight, md.bodyLineHeight, lg.bodyLineHeight, xl.bodyLineHeight]).toEqual([22, 25, 28, 31])
    expect(xl.bodyFontSize).toBeGreaterThan(sm.bodyFontSize)
    expect(xl.bodyLineHeight).toBeGreaterThan(sm.bodyLineHeight)
    expect(xl.paragraphGap).toBeGreaterThan(sm.paragraphGap)
    expect(xl.letterSpacing).toBeGreaterThan(sm.letterSpacing)

    for (const key of ['sm', 'md', 'lg', 'xl'] as const) {
      const m = TYPOGRAPHY_PRESETS[key]
      const ratio = m.bodyLineHeight / m.bodyFontSize
      expect(ratio).toBeGreaterThanOrEqual(1.5)
      expect(ratio).toBeLessThanOrEqual(1.65)
      expect(m.h1Size / m.bodyFontSize).toBe(1.5)
      expect(m.h1Size).toBeGreaterThan(m.h2Size)
      expect(m.h2Size).toBeGreaterThan(m.h3Size)
      expect(m.h3Size).toBeGreaterThan(m.h4Size)
      expect(m.h4Size).toBeGreaterThan(m.bodyFontSize)
      expect(m.headingTopGap).toBeGreaterThan(m.paragraphGap)
      expect(m.paragraphGap).toBeGreaterThan(m.headingBottomGap)
      expect(m.listGap).toBeLessThan(m.paragraphGap)
      expect(m.turnTopGap).toBeGreaterThan(m.turnBottomGap)
      expect(m.displayLetterSpacing).toBeLessThan(0)
      expect(m.headingLetterSpacing).toBeLessThan(0)
      expect(m.codeLetterSpacing).toBe(0)
    }
    expect(sm.bodyLineHeight / sm.bodyFontSize).toBeGreaterThan(xl.bodyLineHeight / xl.bodyFontSize)

    const tokens = highlightCode('// note\nconst count = 42;\nfetchJson("https://example.invalid");', 'ts')
    expect(tokens.some(t => t.kind === 'comment' && t.text === '// note')).toBe(true)
    expect(tokens.some(t => t.kind === 'keyword' && t.text === 'const')).toBe(true)
    expect(tokens.some(t => t.kind === 'number' && t.text === '42')).toBe(true)
    expect(tokens.some(t => t.kind === 'function' && t.text === 'fetchJson')).toBe(true)
    expect(tokens.some(t => t.kind === 'string' && t.text === '"https://example.invalid"')).toBe(true)

    const oversized = 'const x = 1;\n'.repeat(500)
    expect(highlightCode(oversized, 'ts')).toEqual([{ kind: 'plain', text: oversized }])
  })

  it('maintains high contrast for tonal soft user-bubble inline code and scales inlineCodeFontSize proportionally', () => {
    for (const id of THEME_PALETTE_IDS) {
      for (const scheme of ['light', 'dark'] as const) {
        const theme = buildThemeFromPalette(id, scheme)
        const soft = getUserBubblePalettes(theme).soft
        const blendedChipBg = blendRgbaOverHex(soft.surfaceStrong, theme.userBubble!)
        expect(contrastRatio(theme.ink, blendedChipBg)).toBeGreaterThanOrEqual(7)
        expect(contrastRatio(theme.accent, blendedChipBg)).toBeGreaterThanOrEqual(4.5)
      }
    }

    const defaultMetrics = resolveChatMetrics()
    expect(defaultMetrics.inlineCodeFontSize).toBe(14)
    expect(defaultMetrics.inlineCodeFontSize).toBeLessThan(defaultMetrics.bodyFontSize)
    expect(defaultMetrics.inlineCodeFontSize).toBeGreaterThanOrEqual(12)

    const scales = (['sm', 'md', 'lg', 'xl'] as const).map(fontScale =>
      resolveChatMetrics({ ...DEFAULT_CHAT_APPEARANCE, fontScale }),
    )
    for (const metrics of scales) {
      expect(metrics.inlineCodeFontSize).toBeLessThan(metrics.bodyFontSize)
      expect(metrics.inlineCodeFontSize).toBeGreaterThanOrEqual(12)
    }
    expect(scales[0]!.inlineCodeFontSize).toBeLessThanOrEqual(scales[1]!.inlineCodeFontSize)
    expect(scales[1]!.inlineCodeFontSize).toBeLessThanOrEqual(scales[2]!.inlineCodeFontSize)
    expect(scales[2]!.inlineCodeFontSize).toBeLessThanOrEqual(scales[3]!.inlineCodeFontSize)
  })

  it('formats code block language titles cleanly and keeps semantic syntax roles distinct', () => {
    expect(formatCodeLanguageLabel(undefined)).toBe('Plain text')
    expect(formatCodeLanguageLabel('')).toBe('Plain text')
    expect(formatCodeLanguageLabel('text')).toBe('Plain text')
    expect(formatCodeLanguageLabel('py')).toBe('Python')
    expect(formatCodeLanguageLabel('python')).toBe('Python')
    expect(formatCodeLanguageLabel('ts')).toBe('TypeScript')
    expect(formatCodeLanguageLabel('json')).toBe('JSON')
    expect(formatCodeLanguageLabel('rust')).toBe('Rust')
    expect(formatCodeLanguageLabel('elixir')).toBe('Elixir')

    const lightSyntax = syntaxPaletteForTheme(buildThemeFromPalette('paper', 'light'), 'light')
    const darkSyntax = syntaxPaletteForTheme(buildThemeFromPalette('paper', 'dark'), 'dark')
    for (const palette of [lightSyntax, darkSyntax]) {
      const roles = new Set([palette.keyword, palette.string, palette.number, palette.comment, palette.type])
      expect(roles.size).toBe(5)
      expect(palette.function).toBe(palette.plain)
      expect(palette.operator).toBe(palette.plain)
      expect(contrastRatio(palette.headerText, palette.background)).toBeGreaterThanOrEqual(4.5)
    }
  })
})
