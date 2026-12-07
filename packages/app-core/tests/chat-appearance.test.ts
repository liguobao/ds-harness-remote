import { describe, expect, it } from 'vitest'
import {
  DEFAULT_CHAT_APPEARANCE,
  DEFAULT_THEME_PALETTE,
  THEME_PALETTE_IDS,
  isThemePaletteId,
  isChatBubbleStyle,
  normalizeChatAppearance,
  parseThemePaletteId,
  resolveThemeColors,
  type ChatAccentPreset,
} from '../src/ui/theme'
import { highlightCode } from '../src/ui/syntax-highlight'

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

    // 'plain' (no fill, no border) is a persisted value; it must round-trip and unknown styles must fall back.
    expect(isChatBubbleStyle('plain')).toBe(true)
    expect(normalizeChatAppearance({ bubbleStyle: 'plain' }).bubbleStyle).toBe('plain')
    expect(isChatBubbleStyle('outline')).toBe(false)
    expect(normalizeChatAppearance({ bubbleStyle: 'outline' }).bubbleStyle).toBe(DEFAULT_CHAT_APPEARANCE.bubbleStyle)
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
