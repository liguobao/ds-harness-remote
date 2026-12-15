import { describe, expect, it } from 'vitest'
import {
  DS_BOT_CONNECTOR_CATALOG,
  DS_BOT_IM_PLATFORMS,
  accessibleBrandBadgeTextColor,
  brandBadgeBackgroundColor,
} from '../src/screens/bot/ds-bot-usage-data'
import {
  THEME_PALETTE_IDS,
  buildThemeFromPalette,
  type ColorScheme,
} from '../src/ui/theme'

// Independent WCAG contrast recomputation (same formulas as
// tests/chat-appearance.test.ts) so the assertions do not reuse the
// helper's own luminance code path.

function parseHexRgb(hex: string): [number, number, number] {
  const clean = hex.trim().replace(/^#/, '')
  return [
    Number.parseInt(clean.slice(0, 2), 16),
    Number.parseInt(clean.slice(2, 4), 16),
    Number.parseInt(clean.slice(4, 6), 16),
  ]
}

function relativeLuminance(rgb: readonly [number, number, number]): number {
  const [r, g, b] = rgb.map(channel => {
    const srgb = channel / 255
    return srgb <= 0.03928 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4
  }) as [number, number, number]
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

/** Badge background as rendered: brand color at `18` alpha over the card. */
function badgeBackgroundRgb(brandColor: string, cardColor: string): [number, number, number] {
  const alpha = 0x18 / 255
  const brand = parseHexRgb(brandColor)
  const card = parseHexRgb(cardColor)
  return [
    Math.round(brand[0] * alpha + card[0] * (1 - alpha)),
    Math.round(brand[1] * alpha + card[1] * (1 - alpha)),
    Math.round(brand[2] * alpha + card[2] * (1 - alpha)),
  ]
}

function contrastRatio(foregroundHex: string, backgroundRgb: readonly [number, number, number]): number {
  const foreground = relativeLuminance(parseHexRgb(foregroundHex))
  const background = relativeLuminance(backgroundRgb)
  return (Math.max(foreground, background) + 0.05) / (Math.min(foreground, background) + 0.05)
}

describe('connector/IM brand badge contrast', () => {
  it('keeps every catalog badge ink at WCAG AA (>= 4.5:1) on its tinted badge background in both schemes and all accent palettes', () => {
    const entries = [
      ...DS_BOT_CONNECTOR_CATALOG.map(item => ({ kind: 'connector', id: item.id, color: item.color })),
      ...DS_BOT_IM_PLATFORMS.map(item => ({ kind: 'im', id: item.id, color: item.color })),
    ]
    expect(entries.length).toBeGreaterThan(0)

    for (const scheme of ['light', 'dark'] as const satisfies readonly ColorScheme[]) {
      let worstRatio = Number.POSITIVE_INFINITY
      let worstEntry = ''
      for (const paletteId of THEME_PALETTE_IDS) {
        const colors = buildThemeFromPalette(paletteId, scheme)
        for (const entry of entries) {
          const ink = accessibleBrandBadgeTextColor(entry.color, scheme, colors.card)
          const ratio = contrastRatio(ink, badgeBackgroundRgb(entry.color, colors.card))
          if (ratio < worstRatio) {
            worstRatio = ratio
            worstEntry = `${entry.kind}:${entry.id} (${entry.color} -> ${ink})`
          }
          expect(ratio, `${scheme}/${paletteId} ${entry.kind}:${entry.id} ${entry.color} -> ${ink}`).toBeGreaterThanOrEqual(4.5)
        }
      }
      // Guard against a vacuously passing loop: the worst real pair must pass too.
      expect(worstRatio, `worst ${scheme} pair: ${worstEntry}`).toBeGreaterThanOrEqual(4.5)
    }
  })

  it('composites the badge background from the brand tint over the card backdrop', () => {
    for (const scheme of ['light', 'dark'] as const) {
      const colors = buildThemeFromPalette('blue', scheme)
      for (const entry of [...DS_BOT_CONNECTOR_CATALOG, ...DS_BOT_IM_PLATFORMS]) {
        const expected = badgeBackgroundRgb(entry.color, colors.card)
          .map(channel => channel.toString(16).padStart(2, '0'))
          .join('')
        expect(brandBadgeBackgroundColor(entry.color, colors.card).toLowerCase()).toBe(`#${expected}`)
      }
    }
  })

  it('adjusts only failing brand colors and is deterministic', () => {
    const lightCard = buildThemeFromPalette('blue', 'light').card
    const darkCard = buildThemeFromPalette('blue', 'dark').card

    // Already-accessible brand colors keep their exact identity per scheme.
    expect(accessibleBrandBadgeTextColor('#24292F', 'light', lightCard)).toBe('#24292F')
    expect(accessibleBrandBadgeTextColor('#00C7B7', 'dark', darkCard)).toBe('#00C7B7')

    // Previously failing examples are adjusted in the failing scheme.
    const netlifyLight = accessibleBrandBadgeTextColor('#00C7B7', 'light', lightCard)
    expect(netlifyLight).not.toBe('#00C7B7')
    expect(contrastRatio(netlifyLight, badgeBackgroundRgb('#00C7B7', lightCard))).toBeGreaterThanOrEqual(4.5)

    const notionDark = accessibleBrandBadgeTextColor('#191919', 'dark', darkCard)
    expect(notionDark).not.toBe('#191919')
    expect(contrastRatio(notionDark, badgeBackgroundRgb('#191919', darkCard))).toBeGreaterThanOrEqual(4.5)

    // Deterministic across repeated calls.
    expect(accessibleBrandBadgeTextColor('#00C7B7', 'light', lightCard)).toBe(netlifyLight)
    expect(accessibleBrandBadgeTextColor('#191919', 'dark', darkCard)).toBe(notionDark)
  })

  it('falls back to a safe ink for malformed brand colors', () => {
    const lightCard = buildThemeFromPalette('blue', 'light').card
    const darkCard = buildThemeFromPalette('blue', 'dark').card
    expect(accessibleBrandBadgeTextColor('not-a-color', 'light', lightCard)).toBe('#000000')
    expect(accessibleBrandBadgeTextColor('not-a-color', 'dark', darkCard)).toBe('#FFFFFF')
  })
})
