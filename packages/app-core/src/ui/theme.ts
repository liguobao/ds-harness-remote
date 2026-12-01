export type ColorScheme = 'light' | 'dark'

export type ThemePreference = 'system' | ColorScheme

export type ActivityDockMode = 'compact' | 'cards' | 'hidden'

export function isActivityDockMode(value: unknown): value is ActivityDockMode {
  return value === 'compact' || value === 'cards' || value === 'hidden'
}

export function isThemePreference(value: unknown): value is ThemePreference {
  return value === 'system' || value === 'light' || value === 'dark'
}

export function resolveColorScheme(
  preference: ThemePreference,
  systemScheme: ColorScheme | null | undefined,
): ColorScheme {
  if (preference === 'light' || preference === 'dark') return preference
  return systemScheme === 'dark' ? 'dark' : 'light'
}

export interface ThemeColors {
  /** Page canvas behind cards and grouped lists. */
  background: string
  /** Opaque sheets, inputs and the composer. */
  surface: string
  /** White card fill; alpha applies only to the background, never its children. */
  card: string
  /** Card composited over the canvas, for swipe rows that must hide actions underneath. */
  cardOpaque: string
  /** Pills, pressed rows and other fills drawn on a surface. */
  surfaceStrong: string
  /** Secondary fills inside cards (neutral buttons, input wells). */
  surfaceMuted?: string
  /** Inset grouped lists (settings-style sections) drawn on the canvas. */
  grouped: string
  /** Floating header chips and other controls that hover over content. */
  elevated: string
  ink: string
  muted: string
  subtle: string
  primary: string
  primaryPressed: string
  primarySoft: string
  accent: string
  accentSoft: string
  /** High-contrast fill for the main floating call to action (black in light, white in dark). */
  inverse: string
  onInverse: string
  onlineDot: string
  success: string
  successSoft: string
  warning: string
  warningSoft: string
  danger: string
  dangerSoft: string
  border: string
  separator: string
  disabled: string
  white: string
  scrim: string
  modalBackdrop: string
  menuDismiss: string
  shadow: string
  /** Palette-tinted user message bubble fill in standard 1:1 chats. */
  userBubble?: string
  /** Subtle nested surface for tool cards and reasoning bodies. */
  toolSurface?: string
  /** Elevated code block body surface and header fill. */
  codeSurface?: string
  codeHeader?: string
  /** Foreground text/icon color drawn on top of `primary`. */
  onPrimary?: string
  /** Foreground text/icon color drawn on top of `success`. */
  onSuccess?: string
  /** Foreground text/icon color drawn on top of `warning`. */
  onWarning?: string
  /** Foreground text/icon color drawn on top of `danger`. */
  onDanger?: string
}

export type PaletteStop = 50 | 100 | 200 | 300 | 400 | 500 | 600 | 700 | 800 | 900

export type PaletteScale = Readonly<Record<PaletteStop, string>>

export const PALETTE_STOPS = [50, 100, 200, 300, 400, 500, 600, 700, 800, 900] as const satisfies readonly PaletteStop[]

export const THEME_PALETTE_IDS = [
  'paper',
  'stone',
  'slate',
  'graphite',
  'indigo',
  'sky',
  'coral',
  'amber',
  'sage',
  'crimson',
] as const

export type ThemePaletteId = (typeof THEME_PALETTE_IDS)[number]

export interface ColorPaletteDefinition {
  id: ThemePaletteId
  name: string
  role: string
  anchorStop: PaletteStop
  scale: PaletteScale
}

export const COLOR_PALETTES: Readonly<Record<ThemePaletteId, ColorPaletteDefinition>> = {
  paper: {
    id: 'paper',
    name: 'Paper',
    role: 'CANVAS',
    anchorStop: 50,
    scale: {
      50: '#F3F1EC',
      100: '#EDEBE6',
      200: '#D9D7D2',
      300: '#BFBDB9',
      400: '#A3A19D',
      500: '#888681',
      600: '#6D6C67',
      700: '#54524E',
      800: '#3C3A36',
      900: '#252420',
    },
  },
  stone: {
    id: 'stone',
    name: 'Stone',
    role: 'SURFACE',
    anchorStop: 200,
    scale: {
      50: '#FBF6ED',
      100: '#EFEBE2',
      200: '#DAD6CD',
      300: '#C1BDB5',
      400: '#A5A199',
      500: '#89867E',
      600: '#6F6B63',
      700: '#56524B',
      800: '#3D3A33',
      900: '#27241D',
    },
  },
  slate: {
    id: 'slate',
    name: 'Slate',
    role: 'MUTED',
    anchorStop: 600,
    scale: {
      50: '#F3F7FE',
      100: '#E7EBF3',
      200: '#D3D8E0',
      300: '#B9BEC6',
      400: '#9DA2A9',
      500: '#82868E',
      600: '#6B6F76',
      700: '#4F5359',
      800: '#373B41',
      900: '#21242A',
    },
  },
  graphite: {
    id: 'graphite',
    name: 'Graphite',
    role: 'INK',
    anchorStop: 900,
    scale: {
      50: '#F8F7F4',
      100: '#ECEBE8',
      200: '#D9D7D4',
      300: '#BFBDBB',
      400: '#A3A19F',
      500: '#878683',
      600: '#6D6C69',
      700: '#535250',
      800: '#3B3A38',
      900: '#1F1E1C',
    },
  },
  indigo: {
    id: 'indigo',
    name: 'Indigo',
    role: 'PRIMARY',
    anchorStop: 600,
    scale: {
      50: '#F4F7FF',
      100: '#E4EBFE',
      200: '#C9D6FE',
      300: '#A5BBFF',
      400: '#7E9AFF',
      500: '#5B78FA',
      600: '#3A4FD1',
      700: '#3245AC',
      800: '#202E84',
      900: '#10175F',
    },
  },
  sky: {
    id: 'sky',
    name: 'Sky',
    role: 'INFO',
    anchorStop: 500,
    scale: {
      50: '#F0F8FE',
      100: '#DBEEFE',
      200: '#B5DDFF',
      300: '#8EC4F1',
      400: '#6BA8D9',
      500: '#4C93C9',
      600: '#3071A1',
      700: '#1E5780',
      800: '#0A3E60',
      900: '#01263F',
    },
  },
  coral: {
    id: 'coral',
    name: 'Coral',
    role: 'ACCENT',
    anchorStop: 500,
    scale: {
      50: '#FFF4F1',
      100: '#FFE4DE',
      200: '#FEC9BD',
      300: '#FFA28C',
      400: '#EC7E65',
      500: '#E2664B',
      600: '#B1432C',
      700: '#8D2E1A',
      800: '#6A1A08',
      900: '#470A01',
    },
  },
  amber: {
    id: 'amber',
    name: 'Amber',
    role: 'WARNING',
    anchorStop: 400,
    scale: {
      50: '#FFF5E8',
      100: '#FFE7C7',
      200: '#FCD090',
      300: '#E5B46C',
      400: '#E0A23A',
      500: '#B27901',
      600: '#906102',
      700: '#6F4A03',
      800: '#503400',
      900: '#332001',
    },
  },
  sage: {
    id: 'sage',
    name: 'Sage',
    role: 'SUCCESS',
    anchorStop: 500,
    scale: {
      50: '#EBFDE8',
      100: '#DEF2DB',
      200: '#CADFC6',
      300: '#AEC5AB',
      400: '#90AA8D',
      500: '#6E8A6A',
      600: '#5B7457',
      700: '#445941',
      800: '#2E402C',
      900: '#1A2818',
    },
  },
  crimson: {
    id: 'crimson',
    name: 'Crimson',
    role: 'DANGER',
    anchorStop: 600,
    scale: {
      50: '#FEF4F3',
      100: '#FFE4E1',
      200: '#FFC8C3',
      300: '#FFA099',
      400: '#F17771',
      500: '#D95450',
      600: '#C23B3B',
      700: '#912727',
      800: '#6D1216',
      900: '#4A0107',
    },
  },
}

export const DEFAULT_THEME_PALETTE: ThemePaletteId = 'indigo'

export const LEGACY_ACCENT_ALIASES: Readonly<Record<string, ThemePaletteId>> = {
  deepseek: 'paper',
  emerald: 'sage',
  violet: 'indigo',
  amber: 'amber',
  graphite: 'graphite',
}

export function isThemePaletteId(value: unknown): value is ThemePaletteId {
  return typeof value === 'string' && Object.hasOwn(COLOR_PALETTES, value)
}

export function parseThemePaletteId(value: unknown): ThemePaletteId | undefined {
  if (isThemePaletteId(value)) return value
  if (typeof value === 'string' && Object.hasOwn(LEGACY_ACCENT_ALIASES, value)) {
    return LEGACY_ACCENT_ALIASES[value]
  }
  return undefined
}

function parseHexRgb(hex: string): [number, number, number] | undefined {
  const clean = hex.trim().replace(/^#/, '')
  const normalized = clean.length === 3
    ? `${clean[0]}${clean[0]}${clean[1]}${clean[1]}${clean[2]}${clean[2]}`
    : clean
  if (!/^[0-9a-fA-F]{6}$/.test(normalized)) return undefined
  return [
    Number.parseInt(normalized.slice(0, 2), 16),
    Number.parseInt(normalized.slice(2, 4), 16),
    Number.parseInt(normalized.slice(4, 6), 16),
  ]
}

/** Converts a 3- or 6-digit hex color to an `rgba(...)` string with bounded opacity. */
export function hexToRgba(hex: string, alpha: number): string {
  const clamped = Math.max(0, Math.min(1, Number.isFinite(alpha) ? alpha : 1))
  const rgb = parseHexRgb(hex)
  if (rgb === undefined) {
    return `rgba(0, 0, 0, ${clamped})`
  }
  const [r, g, b] = rgb
  return `rgba(${r}, ${g}, ${b}, ${clamped})`
}

/** Computes WCAG relative luminance (0..1) for a 3- or 6-digit hex color; invalid hex falls back to 1. */
export function hexRelativeLuminance(hex: string): number {
  const rgb = parseHexRgb(hex)
  if (rgb === undefined) return 1
  const [r, g, b] = rgb.map((channel) => {
    const srgb = channel / 255
    return srgb <= 0.03928 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4
  })
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!
}

/** Returns whether a 3- or 6-digit hex color has dark relative luminance (< 0.5). */
export function isDarkHex(hex: string): boolean {
  return hexRelativeLuminance(hex) < 0.5
}

const builtThemeCache = new Map<string, ThemeColors>()

export const LIGHT_NEUTRAL_SURFACE = {
  background: '#FFFFFF',
  surface: '#FFFFFF',
  card: '#FFFFFF',
  cardOpaque: '#FFFFFF',
  elevated: '#FFFFFF',
  grouped: '#F7F7F8',
  surfaceStrong: '#F4F4F5',
  surfaceMuted: '#F5F5F7',
  toolSurface: '#F6F6F8',
  codeSurface: '#F7F7F8',
  codeHeader: '#EEEEF0',
  ink: '#0D0D0D',
  muted: '#525252',
  subtle: '#636366',
  border: '#D4D4D8',
  separator: '#E5E5EA',
  disabled: '#8E8E93',
  inverse: '#0D0D0D',
  onInverse: '#FFFFFF',
  white: '#FFFFFF',
  shadow: '#000000',
  scrim: 'rgba(0, 0, 0, 0.40)',
  modalBackdrop: 'rgba(0, 0, 0, 0.44)',
  menuDismiss: 'rgba(0, 0, 0, 0.14)',
} as const

export const DARK_NEUTRAL_SURFACE = {
  background: '#000000',
  surface: '#171717',
  card: '#171717',
  cardOpaque: '#171717',
  grouped: '#171717',
  elevated: '#1C1C1E',
  surfaceStrong: '#262626',
  surfaceMuted: '#222222',
  toolSurface: '#1D1D1F',
  codeSurface: '#111113',
  codeHeader: '#1D1D1F',
  ink: '#F5F5F5',
  muted: '#B4B4B4',
  subtle: '#9A9A9A',
  border: '#3A3A3C',
  separator: '#2C2C2E',
  disabled: '#737373',
  inverse: '#F5F5F5',
  onInverse: '#000000',
  white: '#FFFFFF',
  shadow: '#000000',
  scrim: 'rgba(0, 0, 0, 0.62)',
  modalBackdrop: 'rgba(0, 0, 0, 0.68)',
  menuDismiss: 'rgba(0, 0, 0, 0.45)',
} as const

export interface PaletteHighlightTokens {
  primary: string
  primaryPressed: string
  primarySoft: string
  accent: string
  accentSoft: string
  onPrimary: string
  userBubble: string
}

export function paletteHighlightTokens(
  paletteId: ThemePaletteId,
  scheme: ColorScheme,
): PaletteHighlightTokens {
  const scale = COLOR_PALETTES[paletteId].scale
  return scheme === 'dark'
    ? {
        primary: scale[400],
        primaryPressed: scale[300],
        primarySoft: scale[900],
        accent: scale[300],
        accentSoft: scale[800],
        onPrimary: scale[900],
        userBubble: scale[800],
      }
    : {
        primary: scale[600],
        primaryPressed: scale[700],
        primarySoft: scale[50],
        accent: scale[700],
        accentSoft: scale[100],
        onPrimary: '#FFFFFF',
        userBubble: scale[100],
      }
}

/**
 * Builds the full page `ThemeColors` by pairing pure white/black neutral canvas and chrome
 * (`LIGHT_NEUTRAL_SURFACE` / `DARK_NEUTRAL_SURFACE`) with palette highlights & `userBubble`
 * derived from the selected 10-stop palette (`50..900`) and Sage / Amber / Crimson semantic
 * status tokens; memoized by `(paletteId, scheme)`.
 */
export function buildThemeFromPalette(
  paletteId: ThemePaletteId = DEFAULT_THEME_PALETTE,
  scheme: ColorScheme = 'light',
): ThemeColors {
  const cacheKey = `${paletteId}:${scheme}`
  const cached = builtThemeCache.get(cacheKey)
  if (cached !== undefined) return cached

  const sage = COLOR_PALETTES.sage.scale
  const amber = COLOR_PALETTES.amber.scale
  const crimson = COLOR_PALETTES.crimson.scale
  const neutral = scheme === 'dark' ? DARK_NEUTRAL_SURFACE : LIGHT_NEUTRAL_SURFACE
  const highlight = paletteHighlightTokens(paletteId, scheme)

  const semantic = scheme === 'dark'
    ? {
        onlineDot: sage[400],
        success: sage[400],
        successSoft: sage[900],
        onSuccess: sage[900],
        warning: amber[400],
        warningSoft: amber[900],
        onWarning: amber[900],
        danger: crimson[400],
        dangerSoft: crimson[900],
        onDanger: crimson[900],
      }
    : {
        onlineDot: '#16A34A',
        success: sage[700],
        successSoft: sage[50],
        onSuccess: '#FFFFFF',
        warning: amber[700],
        warningSoft: amber[50],
        onWarning: '#FFFFFF',
        danger: crimson[700],
        dangerSoft: crimson[50],
        onDanger: '#FFFFFF',
      }

  const built: ThemeColors = {
    ...neutral,
    ...highlight,
    ...semantic,
  }

  builtThemeCache.set(cacheKey, built)
  return built
}

export const lightColors: ThemeColors = buildThemeFromPalette(DEFAULT_THEME_PALETTE, 'light')

export const darkColors: ThemeColors = buildThemeFromPalette(DEFAULT_THEME_PALETTE, 'dark')

export function colorsForScheme(scheme: ColorScheme): ThemeColors {
  return scheme === 'dark' ? darkColors : lightColors
}

export interface UserBubblePalettes {
  bubble: ThemeColors
  solid: ThemeColors
  soft: ThemeColors
}

const userBubblePaletteCache = new WeakMap<ThemeColors, UserBubblePalettes>()

/** Derives memoized markdown palettes for user speech bubbles across bubble styles. */
export function getUserBubblePalettes(colors: ThemeColors): UserBubblePalettes {
  const cached = userBubblePaletteCache.get(colors)
  if (cached !== undefined) return cached
  const solidText = colors.onPrimary ?? colors.white
  const softSurfaceStrong = isDarkHex(colors.background)
    ? hexToRgba(colors.shadow, 0.28)
    : hexToRgba(colors.ink, 0.08)
  const palettes: UserBubblePalettes = {
    bubble: { ...colors, ink: colors.onInverse, muted: colors.onInverse, subtle: colors.onInverse, surfaceStrong: colors.inverse },
    solid: { ...colors, ink: solidText, muted: solidText, subtle: solidText, primary: solidText, surfaceStrong: hexToRgba(solidText, 0.14) },
    soft: { ...colors, primary: colors.accent, surfaceStrong: softSurfaceStrong },
  }
  userBubblePaletteCache.set(colors, palettes)
  return palettes
}

export type ChatFontScale = 'sm' | 'md' | 'lg' | 'xl'
export type ChatAccentPreset = ThemePaletteId
export type ChatBubbleStyle = 'soft' | 'tinted' | 'solid' | 'minimal'
export type ChatCodeTheme = 'auto' | 'dark' | 'light'

export interface ChatAppearance {
  fontScale: ChatFontScale
  accent: ChatAccentPreset
  bubbleStyle: ChatBubbleStyle
  codeTheme: ChatCodeTheme
}

export const DEFAULT_CHAT_APPEARANCE: ChatAppearance = {
  fontScale: 'md',
  accent: DEFAULT_THEME_PALETTE,
  bubbleStyle: 'soft',
  codeTheme: 'auto',
}

export function isChatFontScale(value: unknown): value is ChatFontScale {
  return value === 'sm' || value === 'md' || value === 'lg' || value === 'xl'
}

export function isChatAccentPreset(value: unknown): value is ChatAccentPreset {
  return isThemePaletteId(value)
}

export function isChatBubbleStyle(value: unknown): value is ChatBubbleStyle {
  return value === 'soft' || value === 'tinted' || value === 'solid' || value === 'minimal'
}

export function isChatCodeTheme(value: unknown): value is ChatCodeTheme {
  return value === 'auto' || value === 'dark' || value === 'light'
}

export function normalizeChatAppearance(raw: unknown): ChatAppearance {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return { ...DEFAULT_CHAT_APPEARANCE }
  }
  const obj = raw as Record<string, unknown>
  return {
    fontScale: isChatFontScale(obj.fontScale) ? obj.fontScale : DEFAULT_CHAT_APPEARANCE.fontScale,
    accent: parseThemePaletteId(obj.accent) ?? DEFAULT_CHAT_APPEARANCE.accent,
    bubbleStyle: isChatBubbleStyle(obj.bubbleStyle) ? obj.bubbleStyle : DEFAULT_CHAT_APPEARANCE.bubbleStyle,
    codeTheme: isChatCodeTheme(obj.codeTheme) ? obj.codeTheme : DEFAULT_CHAT_APPEARANCE.codeTheme,
  }
}

function pickAccentSwatch(tokens: PaletteHighlightTokens) {
  return {
    primary: tokens.primary,
    primaryPressed: tokens.primaryPressed,
    primarySoft: tokens.primarySoft,
    onPrimary: tokens.onPrimary,
  }
}

export const CHAT_ACCENT_SWATCHES: Record<ThemePaletteId, {
  light: { primary: string; primaryPressed: string; primarySoft: string; onPrimary: string }
  dark: { primary: string; primaryPressed: string; primarySoft: string; onPrimary: string }
}> = Object.fromEntries(
  THEME_PALETTE_IDS.map((id) => [
    id,
    {
      light: pickAccentSwatch(paletteHighlightTokens(id, 'light')),
      dark: pickAccentSwatch(paletteHighlightTokens(id, 'dark')),
    },
  ]),
) as Record<ThemePaletteId, {
  light: { primary: string; primaryPressed: string; primarySoft: string; onPrimary: string }
  dark: { primary: string; primaryPressed: string; primarySoft: string; onPrimary: string }
}>

export function resolveThemeColors(scheme: ColorScheme, accent: ChatAccentPreset = DEFAULT_THEME_PALETTE): ThemeColors {
  const paletteId = parseThemePaletteId(accent) ?? DEFAULT_THEME_PALETTE
  if (paletteId === DEFAULT_THEME_PALETTE) return colorsForScheme(scheme)
  return buildThemeFromPalette(paletteId, scheme)
}

export interface TypographyPresetSpec {
  readonly bodyFontSize: number
  readonly bodyLineHeight: number
  readonly letterSpacing: number
  readonly displayLetterSpacing: number
  readonly headingLetterSpacing: number
  readonly codeLetterSpacing: number
  readonly codeFontSize: number
  readonly codeLineHeight: number
  readonly inlineCodeFontSize: number
  readonly calloutBodyFontSize: number
  readonly calloutBodyLineHeight: number
  readonly tableFontSize: number
  readonly tableLineHeight: number
  readonly listMarkerWidth: number
  readonly checkboxSize: number
  readonly bubblePaddingH: number
  readonly bubblePaddingV: number
  readonly bubbleRadius: number
  readonly h1Size: number
  readonly h1LineHeight: number
  readonly h2Size: number
  readonly h2LineHeight: number
  readonly h3Size: number
  readonly h3LineHeight: number
  readonly h4Size: number
  readonly h4LineHeight: number
  readonly paragraphGap: number
  readonly headingTopGap: number
  readonly headingBottomGap: number
  readonly listGap: number
  readonly turnTopGap: number
  readonly turnBottomGap: number
  readonly assistantGap: number
}

/**
 * Curated unified typography scale presets (`sm` / `md` / `lg` / `xl`).
 * Pairs integer font steps (+2 pt), optical line-height compensation (+3 pt),
 * proportional tracking, Gestalt vertical rhythm, and component alignment metrics.
 */
export const TYPOGRAPHY_PRESETS: Readonly<Record<ChatFontScale, TypographyPresetSpec>> = {
  sm: {
    bodyFontSize: 14,
    bodyLineHeight: 22,
    letterSpacing: 0,
    displayLetterSpacing: -0.35,
    headingLetterSpacing: -0.15,
    codeLetterSpacing: 0,
    codeFontSize: 12,
    codeLineHeight: 18,
    inlineCodeFontSize: 12,
    calloutBodyFontSize: 13,
    calloutBodyLineHeight: 19,
    tableFontSize: 12,
    tableLineHeight: 18,
    listMarkerWidth: 23,
    checkboxSize: 15,
    bubblePaddingH: 13,
    bubblePaddingV: 9,
    bubbleRadius: 17,
    h1Size: 21,
    h1LineHeight: 27,
    h2Size: 18,
    h2LineHeight: 24,
    h3Size: 16,
    h3LineHeight: 22,
    h4Size: 15,
    h4LineHeight: 21,
    paragraphGap: 8,
    headingTopGap: 15,
    headingBottomGap: 5,
    listGap: 5,
    turnTopGap: 14,
    turnBottomGap: 7,
    assistantGap: 6,
  },
  md: {
    bodyFontSize: 16,
    bodyLineHeight: 25,
    letterSpacing: 0.15,
    displayLetterSpacing: -0.4,
    headingLetterSpacing: -0.15,
    codeLetterSpacing: 0,
    codeFontSize: 14,
    codeLineHeight: 21,
    inlineCodeFontSize: 14,
    calloutBodyFontSize: 15,
    calloutBodyLineHeight: 22,
    tableFontSize: 14,
    tableLineHeight: 21,
    listMarkerWidth: 26,
    checkboxSize: 16,
    bubblePaddingH: 15,
    bubblePaddingV: 10,
    bubbleRadius: 18,
    h1Size: 24,
    h1LineHeight: 31,
    h2Size: 21,
    h2LineHeight: 28,
    h3Size: 19,
    h3LineHeight: 25,
    h4Size: 17,
    h4LineHeight: 23,
    paragraphGap: 10,
    headingTopGap: 18,
    headingBottomGap: 6,
    listGap: 6,
    turnTopGap: 16,
    turnBottomGap: 8,
    assistantGap: 7,
  },
  lg: {
    bodyFontSize: 18,
    bodyLineHeight: 28,
    letterSpacing: 0.25,
    displayLetterSpacing: -0.45,
    headingLetterSpacing: -0.2,
    codeLetterSpacing: 0,
    codeFontSize: 15,
    codeLineHeight: 22,
    inlineCodeFontSize: 16,
    calloutBodyFontSize: 17,
    calloutBodyLineHeight: 25,
    tableFontSize: 15,
    tableLineHeight: 22,
    listMarkerWidth: 30,
    checkboxSize: 18,
    bubblePaddingH: 16,
    bubblePaddingV: 11,
    bubbleRadius: 19,
    h1Size: 27,
    h1LineHeight: 34,
    h2Size: 24,
    h2LineHeight: 31,
    h3Size: 21,
    h3LineHeight: 28,
    h4Size: 19,
    h4LineHeight: 26,
    paragraphGap: 12,
    headingTopGap: 21,
    headingBottomGap: 7,
    listGap: 7,
    turnTopGap: 18,
    turnBottomGap: 9,
    assistantGap: 8,
  },
  xl: {
    bodyFontSize: 20,
    bodyLineHeight: 31,
    letterSpacing: 0.35,
    displayLetterSpacing: -0.5,
    headingLetterSpacing: -0.25,
    codeLetterSpacing: 0,
    codeFontSize: 17,
    codeLineHeight: 25,
    inlineCodeFontSize: 18,
    calloutBodyFontSize: 19,
    calloutBodyLineHeight: 28,
    tableFontSize: 17,
    tableLineHeight: 25,
    listMarkerWidth: 33,
    checkboxSize: 20,
    bubblePaddingH: 18,
    bubblePaddingV: 13,
    bubbleRadius: 20,
    h1Size: 30,
    h1LineHeight: 38,
    h2Size: 26,
    h2LineHeight: 34,
    h3Size: 23,
    h3LineHeight: 30,
    h4Size: 21,
    h4LineHeight: 28,
    paragraphGap: 14,
    headingTopGap: 24,
    headingBottomGap: 8,
    listGap: 8,
    turnTopGap: 20,
    turnBottomGap: 10,
    assistantGap: 9,
  },
}

export type ChatMetrics = TypographyPresetSpec

export function resolveChatMetrics(
  appearance: ChatAppearance = DEFAULT_CHAT_APPEARANCE,
): ChatMetrics {
  const fontScale = isChatFontScale(appearance.fontScale)
    ? appearance.fontScale
    : DEFAULT_CHAT_APPEARANCE.fontScale
  return TYPOGRAPHY_PRESETS[fontScale]
}

export const spacing = {
  xxs: 4,
  xs: 8,
  sm: 12,
  md: 16,
  lg: 20,
  xl: 24,
  xxl: 32,
  xxxl: 40,
} as const

export const radius = {
  sm: 8,
  md: 12,
  lg: 16,
  /** Grouped lists, cards and sheets. */
  xl: 22,
  /** The composer and other large floating surfaces. */
  xxl: 28,
  pill: 999,
} as const

/** Soft lift for floating controls (header chips, cards, composer). */
export function surfaceShadow(colors: { shadow: string }, level: 0 | 1 | 2 | 3) {
  const spec = [
    { y: 0, opacity: 0, radius: 0, elevation: 0 },
    { y: 1, opacity: 0.06, radius: 4, elevation: 1 },
    { y: 3, opacity: 0.09, radius: 10, elevation: 3 },
    { y: 8, opacity: 0.14, radius: 20, elevation: 8 },
  ][level]!
  return { shadowColor: colors.shadow, shadowOffset: { width: 0, height: spec.y }, shadowOpacity: spec.opacity, shadowRadius: spec.radius, elevation: spec.elevation }
}

export function floatingShadow(colors: { shadow: string }, strength: 'low' | 'high' = 'low') {
  return surfaceShadow(colors, strength === 'high' ? 3 : 1)
}

export function floatingControlTokens(colors: ThemeColors) {
  return { minWidth: controlSize.floating, minHeight: controlSize.floating, borderRadius: radius.pill, backgroundColor: colors.elevated, ...surfaceShadow(colors, 1) }
}

/** Soft brand glow for prominent floating call-to-action pills (e.g. create session). */
export function brandGlowShadow(colors: { primary: string; shadow: string }) {
  return {
    shadowColor: colors.primary,
    shadowOffset: { width: 0, height: 6 },
    shadowOpacity: 0.35,
    shadowRadius: 14,
    elevation: 4,
  }
}

export const standardType = {
  hero: { fontSize: 32, lineHeight: 38, fontWeight: '700' as const, letterSpacing: -0.6, includeFontPadding: false },
  title: { fontSize: 24, lineHeight: 30, fontWeight: '700' as const, letterSpacing: -0.3, includeFontPadding: false },
  heading: { fontSize: 18, lineHeight: 24, fontWeight: '600' as const, includeFontPadding: false },
  body: { fontSize: 16, lineHeight: 22, fontWeight: '400' as const, includeFontPadding: false },
  bodyStrong: { fontSize: 16, lineHeight: 22, fontWeight: '600' as const, includeFontPadding: false },
  small: { fontSize: 14, lineHeight: 19, fontWeight: '400' as const, includeFontPadding: false },
  smallStrong: { fontSize: 14, lineHeight: 19, fontWeight: '600' as const, includeFontPadding: false },
  caption: { fontSize: 12, lineHeight: 16, fontWeight: '500' as const, includeFontPadding: false },
} as const

export const compactType = {
  hero: { fontSize: 30, lineHeight: 36, fontWeight: '700' as const, letterSpacing: -0.6, includeFontPadding: false },
  title: { fontSize: 22, lineHeight: 28, fontWeight: '700' as const, letterSpacing: -0.3, includeFontPadding: false },
  heading: { fontSize: 17, lineHeight: 22, fontWeight: '600' as const, includeFontPadding: false },
  body: { fontSize: 15, lineHeight: 20, fontWeight: '400' as const, includeFontPadding: false },
  bodyStrong: { fontSize: 15, lineHeight: 20, fontWeight: '600' as const, includeFontPadding: false },
  small: { fontSize: 13, lineHeight: 17, fontWeight: '400' as const, includeFontPadding: false },
  smallStrong: { fontSize: 13, lineHeight: 17, fontWeight: '600' as const, includeFontPadding: false },
  caption: { fontSize: 11, lineHeight: 15, fontWeight: '500' as const, includeFontPadding: false },
} as const

export const type = standardType

/** App chrome follows system text scaling; only conversation prose follows ChatAppearance.fontScale. */
export const uiType = {
  navigationTitle: { ...standardType.heading, fontSize: 17, lineHeight: 22, fontWeight: '700' as const, letterSpacing: -0.2 },
  navigationSubtitle: standardType.caption,
  dialogTitle: standardType.heading,
  controlLabel: standardType.bodyStrong,
  listBody: standardType.body,
  supporting: standardType.small,
} as const

export const controlSize = { touch: 48, floating: 48 } as const

/** Conversation surfaces shared by Agent messages, Bot replies and appearance previews. */
export function userBubbleTokens(colors: ThemeColors, appearance: ChatAppearance) {
  const metrics = resolveChatMetrics(appearance)
  const style = appearance.bubbleStyle
  return {
    backgroundColor: style === 'solid' ? colors.primary
      : style === 'tinted' ? colors.primarySoft
        : style === 'minimal' ? 'transparent' : colors.userBubble ?? colors.surfaceStrong,
    borderColor: colors.border,
    borderWidth: style === 'minimal' || style === 'tinted' ? 1 : 0,
    borderRadius: metrics.bubbleRadius,
    borderTopRightRadius: 6,
    paddingHorizontal: metrics.bubblePaddingH,
    paddingVertical: metrics.bubblePaddingV,
  }
}

export function conversationBodyType(appearance: ChatAppearance) {
  const metrics = resolveChatMetrics(appearance)
  return { fontSize: metrics.bodyFontSize, lineHeight: metrics.bodyLineHeight, letterSpacing: metrics.letterSpacing, includeFontPadding: false }
}
