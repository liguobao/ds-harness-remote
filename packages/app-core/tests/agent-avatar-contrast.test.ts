import { describe, expect, it, vi } from 'vitest'

vi.mock('react-native', () => ({
  View: 'View',
}))

vi.mock('react-native-svg', () => ({
  default: 'Svg',
  G: 'G',
  Path: 'Path',
  Rect: 'Rect',
  Text: 'Text',
}))

vi.mock('../src/ui/theme-context', () => ({
  useTheme: () => ({ colors: {}, scheme: 'light', highContrast: true }),
}))

import {
  AGENT_AVATAR_LOGO_BACKGROUND,
  AGENT_BADGES,
  AGENT_LOGOS,
  agentAvatarGlyphTokens,
  avatarForegroundOn,
} from '../src/screens/bot/agent-badge'

// Independent WCAG contrast recomputation so the assertions do not reuse the
// helper's own luminance path.
function parseHexRgb(hex: string): [number, number, number] {
  const clean = hex.trim().replace(/^#/, '')
  return [
    Number.parseInt(clean.slice(0, 2), 16),
    Number.parseInt(clean.slice(2, 4), 16),
    Number.parseInt(clean.slice(4, 6), 16),
  ]
}

function relativeLuminance(hex: string): number {
  const [r, g, b] = parseHexRgb(hex).map(channel => {
    const srgb = channel / 255
    return srgb <= 0.03928 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4
  }) as [number, number, number]
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

function contrastRatio(foregroundHex: string, backgroundHex: string): number {
  const foreground = relativeLuminance(foregroundHex)
  const background = relativeLuminance(backgroundHex)
  return (Math.max(foreground, background) + 0.05) / (Math.min(foreground, background) + 0.05)
}

describe('BotAgentAvatar contrast', () => {
  it('keeps every brand logo readable on its avatar tile in both schemes and high contrast', () => {
    expect(AGENT_AVATAR_LOGO_BACKGROUND).toBe('#FFFFFF')
    expect(Object.keys(AGENT_LOGOS).length).toBeGreaterThan(0)
    for (const [engine, logo] of Object.entries(AGENT_LOGOS)) {
      const ratio = contrastRatio(`#${logo.hex}`, AGENT_AVATAR_LOGO_BACKGROUND)
      expect(ratio, `${engine} (#${logo.hex}) on ${AGENT_AVATAR_LOGO_BACKGROUND}`).toBeGreaterThanOrEqual(3.0)
    }
    // The previously failing tangerine mark must not regress below the non-text bar.
    expect(contrastRatio('#D97757', AGENT_AVATAR_LOGO_BACKGROUND)).toBeGreaterThanOrEqual(3.0)
  })

  it('gives every non-logo avatar glyph at least 4.5:1 contrast on its ink tile', () => {
    const inks = new Set(Object.values(AGENT_BADGES).map(([, ink]) => ink))
    // Unknown ACP engines use the custom rose badge.
    inks.add('rose')
    for (const ink of inks) {
      const tokens = agentAvatarGlyphTokens(ink)
      const foreground = tokens.foreground
      expect(['#000000', '#FFFFFF']).toContain(foreground)
      expect(contrastRatio(foreground, tokens.background), `${ink} glyph on ${tokens.background}`).toBeGreaterThanOrEqual(4.5)
      // It must be the better of the two options, not a fixed white foreground.
      const blackRatio = contrastRatio('#000000', tokens.background)
      const whiteRatio = contrastRatio('#FFFFFF', tokens.background)
      expect(foreground).toBe(blackRatio >= whiteRatio ? '#000000' : '#FFFFFF')
    }
    // Previously low-contrast white-glyph cases now flip to black ink.
    expect(avatarForegroundOn('#E7C36B')).toBe('#000000')
    expect(agentAvatarGlyphTokens('tangerine').foreground).toBe('#000000')
    expect(agentAvatarGlyphTokens('yellow').foreground).toBe('#000000')
    expect(agentAvatarGlyphTokens('cyan').foreground).toBe('#000000')
    expect(agentAvatarGlyphTokens('magenta').foreground).toBe('#000000')
    expect(avatarForegroundOn('#111827')).toBe('#FFFFFF')
  })
})
