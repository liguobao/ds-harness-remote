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

/** User choice for high contrast; `system` follows the OS accessibility setting. */
export type HighContrastPreference = 'system' | 'on' | 'off'

export function isHighContrastPreference(value: unknown): value is HighContrastPreference {
  return value === 'system' || value === 'on' || value === 'off'
}

/**
 * Parses the persisted preference. Legacy builds stored a bare boolean under
 * the same key (`true` meant on, `false` meant off); both stay valid so an
 * upgrade never silently flips a user's explicit choice. A missing or
 * unrecognized value defaults to following the system.
 */
export function parseHighContrastPreference(value: unknown): HighContrastPreference {
  if (value === true) return 'on'
  if (value === false) return 'off'
  return isHighContrastPreference(value) ? value : 'system'
}

export function resolveHighContrast(
  preference: HighContrastPreference,
  systemHighContrast: boolean | null | undefined,
): boolean {
  if (preference === 'on') return true
  if (preference === 'off') return false
  return systemHighContrast === true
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
  primaryMuted?: string
  primaryStrong?: string
  /** Segmented progress fills from the same scale: completed uses the strong stop, active the mid 500 stop. */
  progressDone?: string
  progressActive?: string
  accent: string
  /** @deprecated Use `primaryMuted`. */
  accentSoft?: string
  /** High-contrast fill for the main floating call to action (black in light, white in dark). */
  inverse: string
  onInverse: string
  onlineDot: string
  brand?: string
  brandSoft?: string
  success: string
  successSoft: string
  successBorder?: string
  warning: string
  warningSoft: string
  warningBorder?: string
  danger: string
  dangerSoft: string
  dangerBorder?: string
  /** Search match highlight colors across text, markdown, and user bubbles. */
  searchMatchBg?: string
  searchMatchFg?: string
  searchMatchActiveBg?: string
  searchMatchActiveFg?: string
  /**
   * Text-selection highlight fill. RN cannot recolor selected text, so the
   * background is a mid-tone amber tuned to keep >= 4.5:1 against the theme
   * ink on every palette (the accent `primary` fill failed this: ink on
   * primary measured only 1.09-2.72:1 in the high-contrast themes).
   */
  selectionBg: string
  /** Focus indicator color for shared controls; stronger than `primary` in high contrast. */
  focusRing?: string
  border: string
  separator: string
  /**
   * Structural boundary for shared controls and surfaces. It is transparent in
   * the normal themes and a strong neutral separator in the high-contrast themes.
   */
  outline: string
  /**
   * Stroke width paired with `outline`. It is 0 in the normal themes so their
   * layout is unchanged by the transparent boundary, and 1 in high contrast.
   */
  outlineWidth: number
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

/**
 * Picker order: neutral Paper, then ascending OKLCH hue of each light primary (600).
 * One warm neutral (`paper`) and one red
 * (`crimson`) are kept: `stone`, `graphite`, and `slate` differed negligibly
 * from `paper`, and `coral` overlapped `crimson` on light selection fills and
 * chat bubbles. Stored ids remain valid via `LEGACY_ACCENT_ALIASES`.
 */
export const THEME_PALETTE_IDS = [
  'paper',
  'crimson',
  'orange',
  'amber',
  'olive',
  'sage',
  'teal',
  'sky',
  'blue',
  'indigo',
  'violetPurple', // The legacy 'violet' preference still resolves to Indigo.
  'plum',
  'pink',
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
      50: '#F7F5F0',
      100: '#E9E6DF',
      200: '#D1CDC4',
      300: '#B7B2A7',
      400: '#9A958A',
      500: '#807B71',
      600: '#656158',
      700: '#4D4A42',
      800: '#35332E',
      900: '#1E1D1A',
    },
  },
  indigo: {
    id: 'indigo',
    name: 'Indigo',
    role: 'PRIMARY',
    anchorStop: 600,
    scale: {
      50: '#F3F4FE',
      100: '#DFE1F7',
      200: '#C5CAF6',
      300: '#AAB2FE',
      400: '#8E97FE',
      500: '#6C72F8',
      600: '#4F50DF',
      700: '#3C3AB4',
      800: '#2A2883',
      900: '#181755',
    },
  },
  sky: {
    id: 'sky',
    name: 'Sky',
    role: 'INFO',
    anchorStop: 500,
    scale: {
      50: '#EDF7FE',
      100: '#D0E7F4',
      200: '#A4D5F3',
      300: '#76C4F1',
      400: '#47AEE5',
      500: '#238FC7',
      600: '#18709F',
      700: '#0F567C',
      800: '#0A3D5A',
      900: '#052639',
    },
  },
  amber: {
    id: 'amber',
    name: 'Amber',
    role: 'WARNING',
    anchorStop: 400,
    scale: {
      50: '#FEF4E7',
      100: '#F7DEC0',
      200: '#F1C58D',
      300: '#ECAB5C',
      400: '#DA9030',
      500: '#BB7216',
      600: '#96580B',
      700: '#744309',
      800: '#542F06',
      900: '#341D06',
    },
  },
  sage: {
    id: 'sage',
    name: 'Sage',
    role: 'SUCCESS',
    anchorStop: 500,
    scale: {
      50: '#EEF8F0',
      100: '#D5E8D9',
      200: '#B6D7BD',
      300: '#97C8A2',
      400: '#79B287',
      500: '#5C956A',
      600: '#437651',
      700: '#325B3D',
      800: '#22412B',
      900: '#14281A',
    },
  },
  crimson: {
    id: 'crimson',
    name: 'Crimson',
    role: 'ACCENT',
    anchorStop: 600,
    scale: {
      50: '#FFF1F5',
      100: '#F8D9E3',
      200: '#F6BACE',
      300: '#F997BA',
      400: '#F2709E',
      500: '#DE4279',
      600: '#BA2058',
      700: '#931043',
      800: '#690E31',
      900: '#42091F',
    },
  },
  orange: {
    id: 'orange',
    name: 'Orange',
    role: 'ACCENT',
    anchorStop: 600,
    scale: {
      50: '#FFF2ED',
      100: '#FADBCF',
      200: '#F8BEA6',
      300: '#F9A07A',
      400: '#F78049',
      500: '#D85805',
      600: '#AC4300',
      700: '#863301',
      800: '#612301',
      900: '#3E1400',
    },
  },
  teal: {
    id: 'teal',
    name: 'Teal',
    role: 'ACCENT',
    anchorStop: 600,
    scale: {
      50: '#E8F9F9',
      100: '#C7EBEA',
      200: '#92DDDC',
      300: '#43D1D0',
      400: '#08BAB8',
      500: '#049998',
      600: '#047878',
      700: '#035D5C',
      800: '#024242',
      900: '#002929',
    },
  },
  violetPurple: {
    id: 'violetPurple',
    name: 'Violet',
    role: 'ACCENT',
    anchorStop: 600,
    scale: {
      50: '#F6F3FF',
      100: '#E5DEF9',
      200: '#D3C4F9',
      300: '#C3A9FB',
      400: '#B48CFF',
      500: '#9665E7',
      600: '#7945C5',
      700: '#5D349A',
      800: '#42266E',
      900: '#281744',
    },
  },
  plum: {
    id: 'plum',
    name: 'Plum',
    role: 'ACCENT',
    anchorStop: 600,
    scale: {
      50: '#F9F0FC',
      100: '#F0DCF7',
      200: '#E2C1ED',
      300: '#D3A5E1',
      400: '#C48CD5',
      500: '#A865BC',
      600: '#7F4B8F',
      700: '#673477',
      800: '#4D2459',
      900: '#341A3C',
    },
  },
  pink: {
    id: 'pink',
    name: 'Pink',
    role: 'ACCENT',
    anchorStop: 600,
    scale: {
      50: '#FFF1F8',
      100: '#F6D9E9',
      200: '#F2BADA',
      300: '#EF9ACC',
      400: '#EB78BF',
      500: '#CC50A0',
      600: '#AA2F82',
      700: '#842364',
      800: '#5F1A47',
      900: '#3B102C',
    },
  },
  olive: {
    id: 'olive',
    name: 'Olive',
    role: 'ACCENT',
    anchorStop: 600,
    scale: {
      50: '#F6F6E9',
      100: '#E4E5C8',
      200: '#D2D299',
      300: '#C1BF60',
      400: '#ABA836',
      500: '#8E8B05',
      600: '#706D04',
      700: '#565401',
      800: '#3D3C00',
      900: '#262400',
    },
  },
  blue: {
    id: 'blue',
    name: 'Blue',
    role: 'ACCENT',
    anchorStop: 600,
    scale: {
      50: '#EFF6FF',
      100: '#D2E3FB',
      200: '#B1D0FF',
      300: '#8FBCFF',
      400: '#6CA7FE',
      500: '#4186EA',
      600: '#0162D4',
      700: '#004CA7',
      800: '#03377A',
      900: '#05234D',
    },
  },
}

export const DEFAULT_THEME_PALETTE: ThemePaletteId = 'blue'

/**
 * Semantic health green (online dots, success states). Fixed across schemes and
 * accent palettes on purpose: green always means healthy, never an accent choice.
 * `STATUS_GREEN` paints dots and dark-scheme success fills; `STATUS_GREEN_STRONG`
 * is the same hue deepened just enough for light-scheme fills that carry white
 * text to satisfy WCAG AA (plain `STATUS_GREEN` on white is only ~3.3:1).
 */
export const STATUS_GREEN = '#16A34A'
export const STATUS_GREEN_STRONG = '#15803D'

export interface SemanticDangerTokens {
  readonly danger: string
  readonly dangerSoft: string
  readonly dangerBorder: string
  readonly onDanger: string
  readonly inboxFg: string
  readonly inboxBg: string
  readonly inboxBorder: string
  readonly inboxDot: string
}

/**
 * Semantic danger palette decoupled from user-selectable `COLOR_PALETTES.crimson`
 * so customizing or selecting Crimson never alters destructive or error semantics.
 */
export const SEMANTIC_DANGER_TOKENS: Readonly<Record<ColorScheme, SemanticDangerTokens>> = {
  light: {
    danger: '#C81E1E',
    dangerSoft: '#FDE8E8',
    dangerBorder: '#D95353',
    onDanger: '#FFFFFF',
    inboxFg: '#C81E1E',
    inboxBg: '#FDE8E8',
    inboxBorder: '#D95353',
    inboxDot: '#C81E1E',
  },
  dark: {
    danger: '#F87171',
    dangerSoft: '#3B1515',
    dangerBorder: '#DC4C4C',
    onDanger: '#2B0808',
    inboxFg: '#F87171',
    inboxBg: '#3B1515',
    inboxBorder: '#DC4C4C',
    inboxDot: '#F87171',
  },
}

export interface SemanticSuccessTokens {
  readonly success: string
  readonly successSoft: string
  readonly successBorder: string
  readonly onSuccess: string
  readonly onlineDot: string
}

/** Semantic success/healthy palette decoupled from user-selectable `COLOR_PALETTES.sage`. */
export const SEMANTIC_SUCCESS_TOKENS: Readonly<Record<ColorScheme, SemanticSuccessTokens>> = {
  light: {
    success: STATUS_GREEN_STRONG,
    successSoft: '#ECFDF3',
    successBorder: STATUS_GREEN,
    onSuccess: '#FFFFFF',
    onlineDot: STATUS_GREEN,
  },
  dark: {
    success: '#22C55E',
    successSoft: '#0E2A19',
    successBorder: STATUS_GREEN,
    onSuccess: '#052E16',
    onlineDot: '#22C55E',
  },
}

export interface SemanticWarningTokens {
  readonly warning: string
  readonly warningSoft: string
  readonly warningBorder: string
  readonly onWarning: string
  readonly dot: string
}

/** Semantic warning/approval palette decoupled from user-selectable `COLOR_PALETTES.amber`. */
export const SEMANTIC_WARNING_TOKENS: Readonly<Record<ColorScheme, SemanticWarningTokens>> = {
  light: {
    warning: '#B45309',
    warningSoft: '#FFFBEB',
    warningBorder: '#CC6E05',
    onWarning: '#FFFFFF',
    dot: '#CC6E05',
  },
  dark: {
    warning: '#F59E0B',
    warningSoft: '#331A04',
    warningBorder: '#D97706',
    onWarning: '#291202',
    dot: '#F59E0B',
  },
}

export interface SemanticInfoTokens {
  readonly fg: string
  readonly bg: string
  readonly border: string
  readonly dot: string
}

/** Semantic informational/question palette decoupled from user-selectable `COLOR_PALETTES.sky`. */
export const SEMANTIC_INFO_TOKENS: Readonly<Record<ColorScheme, SemanticInfoTokens>> = {
  light: {
    fg: '#0369A1',
    bg: '#E0F2FE',
    border: '#0284C7',
    dot: '#0284C7',
  },
  dark: {
    fg: '#38BDF8',
    bg: '#0C354D',
    border: '#0284C7',
    dot: '#38BDF8',
  },
}

export interface SemanticRunningTokens {
  readonly fg: string
  readonly bg: string
  readonly border: string
  readonly dot: string
}

/**
 * Semantic running/live palette decoupled from user-selectable theme accents.
 * Uses electric indigo so active sessions stay distinct from sky
 * (`waiting_question`), green (`completed_unread`), amber (`waiting_approval`),
 * red (`failed_unread`), and plum while keeping a crisp live feel.
 */
export const SEMANTIC_RUNNING_TOKENS: Readonly<Record<ColorScheme, SemanticRunningTokens>> = {
  light: {
    fg: '#4338CA',
    bg: '#E0E7FF',
    border: '#4F46E5',
    dot: '#4F46E5',
  },
  dark: {
    fg: '#7C7FFF',
    bg: '#191B42',
    border: '#6E73FF',
    dot: '#7C7FFF',
  },
}

export interface SearchHighlightTokens {
  readonly bg: string
  readonly fg: string
  readonly activeBg: string
  readonly activeFg: string
}

/** Unified search match highlight colors per scheme. */
export const SEARCH_HIGHLIGHT_TOKENS: Readonly<Record<ColorScheme, SearchHighlightTokens>> = {
  light: {
    bg: '#FDE047',
    fg: '#1C1917',
    activeBg: '#F59E0B',
    activeFg: '#1C1917',
  },
  dark: {
    bg: 'rgba(245, 158, 11, 0.30)',
    fg: '#F5F5F5',
    activeBg: '#FBBF24',
    activeFg: '#1C1917',
  },
}

/** Fixed brand colors for the DeepSeek whale identity independent of user theme accent. */
export const BRAND_COLORS: Readonly<Record<ColorScheme, { readonly fg: string; readonly soft: string }>> = {
  light: { fg: '#3B5AFE', soft: '#EEF2FF' },
  dark: { fg: '#799BFF', soft: '#161F42' },
}

/** Strong semantic colors for the opt-in high-contrast light/dark themes. */
export const HIGH_CONTRAST_SEMANTIC_DANGER_TOKENS: Readonly<Record<ColorScheme, SemanticDangerTokens>> = {
  light: {
    danger: '#7F1D1D',
    dangerSoft: '#FFF1F1',
    dangerBorder: '#7F1D1D',
    onDanger: '#FFFFFF',
    inboxFg: '#7F1D1D',
    inboxBg: '#FFF1F1',
    inboxBorder: '#7F1D1D',
    inboxDot: '#7F1D1D',
  },
  dark: {
    danger: '#FCA5A5',
    dangerSoft: '#3B0A0A',
    dangerBorder: '#FCA5A5',
    onDanger: '#2B0808',
    inboxFg: '#FCA5A5',
    inboxBg: '#3B0A0A',
    inboxBorder: '#FCA5A5',
    inboxDot: '#FCA5A5',
  },
}

export const HIGH_CONTRAST_SEMANTIC_SUCCESS_TOKENS: Readonly<Record<ColorScheme, SemanticSuccessTokens>> = {
  light: {
    success: '#14532D',
    successSoft: '#F0FDF4',
    successBorder: '#15803D',
    onSuccess: '#FFFFFF',
    onlineDot: '#15803D',
  },
  dark: {
    success: '#86EFAC',
    successSoft: '#052E16',
    successBorder: '#4ADE80',
    onSuccess: '#052E16',
    onlineDot: '#4ADE80',
  },
}

export const HIGH_CONTRAST_SEMANTIC_WARNING_TOKENS: Readonly<Record<ColorScheme, SemanticWarningTokens>> = {
  light: {
    warning: '#78350F',
    warningSoft: '#FFFBEB',
    warningBorder: '#B45309',
    onWarning: '#FFFFFF',
    dot: '#B45309',
  },
  dark: {
    warning: '#FDE68A',
    warningSoft: '#3A2100',
    warningBorder: '#FBBF24',
    onWarning: '#3A1A02',
    dot: '#FBBF24',
  },
}

export const HIGH_CONTRAST_SEMANTIC_INFO_TOKENS: Readonly<Record<ColorScheme, SemanticInfoTokens>> = {
  light: {
    fg: '#075985',
    bg: '#F0F9FF',
    border: '#0369A1',
    dot: '#0369A1',
  },
  dark: {
    fg: '#7DD3FC',
    bg: '#0B2B40',
    border: '#38BDF8',
    dot: '#38BDF8',
  },
}

export const HIGH_CONTRAST_SEMANTIC_RUNNING_TOKENS: Readonly<Record<ColorScheme, SemanticRunningTokens>> = {
  light: {
    fg: '#312E81',
    bg: '#E0E7FF',
    border: '#3730A3',
    dot: '#3730A3',
  },
  dark: {
    fg: '#9EA4FF',
    bg: '#11133A',
    border: '#8187FF',
    dot: '#9EA4FF',
  },
}

export interface SemanticTokenSet {
  readonly danger: SemanticDangerTokens
  readonly success: SemanticSuccessTokens
  readonly warning: SemanticWarningTokens
  readonly info: SemanticInfoTokens
  readonly running: SemanticRunningTokens
}

const NORMAL_SEMANTIC_TOKENS: Readonly<Record<ColorScheme, SemanticTokenSet>> = {
  light: {
    danger: SEMANTIC_DANGER_TOKENS.light,
    success: SEMANTIC_SUCCESS_TOKENS.light,
    warning: SEMANTIC_WARNING_TOKENS.light,
    info: SEMANTIC_INFO_TOKENS.light,
    running: SEMANTIC_RUNNING_TOKENS.light,
  },
  dark: {
    danger: SEMANTIC_DANGER_TOKENS.dark,
    success: SEMANTIC_SUCCESS_TOKENS.dark,
    warning: SEMANTIC_WARNING_TOKENS.dark,
    info: SEMANTIC_INFO_TOKENS.dark,
    running: SEMANTIC_RUNNING_TOKENS.dark,
  },
}

const HIGH_CONTRAST_SEMANTIC_TOKENS: Readonly<Record<ColorScheme, SemanticTokenSet>> = {
  light: {
    danger: HIGH_CONTRAST_SEMANTIC_DANGER_TOKENS.light,
    success: HIGH_CONTRAST_SEMANTIC_SUCCESS_TOKENS.light,
    warning: HIGH_CONTRAST_SEMANTIC_WARNING_TOKENS.light,
    info: HIGH_CONTRAST_SEMANTIC_INFO_TOKENS.light,
    running: HIGH_CONTRAST_SEMANTIC_RUNNING_TOKENS.light,
  },
  dark: {
    danger: HIGH_CONTRAST_SEMANTIC_DANGER_TOKENS.dark,
    success: HIGH_CONTRAST_SEMANTIC_SUCCESS_TOKENS.dark,
    warning: HIGH_CONTRAST_SEMANTIC_WARNING_TOKENS.dark,
    info: HIGH_CONTRAST_SEMANTIC_INFO_TOKENS.dark,
    running: HIGH_CONTRAST_SEMANTIC_RUNNING_TOKENS.dark,
  },
}

export function semanticTokensForScheme(
  scheme: ColorScheme,
  highContrast = false,
): SemanticTokenSet {
  return (highContrast ? HIGH_CONTRAST_SEMANTIC_TOKENS : NORMAL_SEMANTIC_TOKENS)[scheme]
}

export const HIGH_CONTRAST_SEARCH_HIGHLIGHT_TOKENS: Readonly<Record<ColorScheme, SearchHighlightTokens>> = {
  light: {
    bg: '#713F12',
    fg: '#FFFFFF',
    activeBg: '#000000',
    activeFg: '#FDE047',
  },
  dark: {
    bg: '#FDE047',
    fg: '#000000',
    activeBg: '#F59E0B',
    activeFg: '#000000',
  },
}

export const HIGH_CONTRAST_BRAND_COLORS: Readonly<Record<ColorScheme, { readonly fg: string; readonly soft: string }>> = {
  light: { fg: '#1E40AF', soft: '#EFF6FF' },
  dark: { fg: '#93C5FD', soft: '#0B1B3A' },
}

/** Independent categorical chart series palettes per scheme (>= 3:1 on card/background). */
export const CHART_SERIES_PALETTES: Readonly<Record<ColorScheme, readonly string[]>> = {
  light: ['#2563EB', '#15803D', '#C27803', '#7C3AED', '#DB2777', '#0E7490', '#EA580C', '#475569'],
  dark: ['#60A5FA', '#4ADE80', '#FBBF24', '#A78BFA', '#F472B6', '#2DD4BF', '#FB923C', '#94A3B8'],
}

/** Stronger categorical chart series for the opt-in high-contrast themes (>= 4.5:1 on card/background). */
export const HIGH_CONTRAST_CHART_SERIES_PALETTES: Readonly<Record<ColorScheme, readonly string[]>> = {
  light: ['#1D4ED8', '#166534', '#854D0E', '#6D28D9', '#BE185D', '#0E7490', '#C2410C', '#334155'],
  dark: ['#93C5FD', '#86EFAC', '#FBBF24', '#A78BFA', '#F472B6', '#2DD4BF', '#FB923C', '#94A3B8'],
}

export function chartSeriesPalette(scheme: ColorScheme, highContrast = false): readonly string[] {
  return (highContrast ? HIGH_CONTRAST_CHART_SERIES_PALETTES : CHART_SERIES_PALETTES)[scheme]
}

/** Independent 5-step sequential green heatmap scale per scheme (0..4). */
export const ACTIVITY_HEATMAP_SCALES: Readonly<
  Record<ColorScheme, readonly [string, string, string, string, string]>
> = {
  light: ['#EBEDF0', '#9BE9A8', '#40C463', '#30A14E', '#216E39'],
  dark: ['#2B2E33', '#0E4429', '#006D32', '#26A641', '#39D353'],
}

/**
 * Five-step sequential heatmap scales for high contrast. Level 0 stays neutral
 * so "no activity" never reads as a healthy green; every step keeps >= 3:1
 * against the high-contrast canvas and each adjacent pair differs by >= 1.5x
 * luminance, so the steps remain ordered without relying on hue alone.
 */
export const HIGH_CONTRAST_ACTIVITY_HEATMAP_SCALES: Readonly<
  Record<ColorScheme, readonly [string, string, string, string, string]>
> = {
  light: ['#8A8A8A', '#397D4F', '#165E32', '#004016', '#002300'],
  dark: ['#5F5F5F', '#46895A', '#70B482', '#92D7A4', '#BCFFD0'],
}

export function activityHeatmapScale(
  scheme: ColorScheme,
  highContrast = false,
): readonly [string, string, string, string, string] {
  return (highContrast ? HIGH_CONTRAST_ACTIVITY_HEATMAP_SCALES : ACTIVITY_HEATMAP_SCALES)[scheme]
}

/** The 16 ANSI colors consumed by xterm.js (`ITheme` fields). */
export interface TerminalAnsiPalette {
  readonly black: string
  readonly red: string
  readonly green: string
  readonly yellow: string
  readonly blue: string
  readonly magenta: string
  readonly cyan: string
  readonly white: string
  readonly brightBlack: string
  readonly brightRed: string
  readonly brightGreen: string
  readonly brightYellow: string
  readonly brightBlue: string
  readonly brightMagenta: string
  readonly brightCyan: string
  readonly brightWhite: string
}

/** ANSI colors tuned for the normal light/dark terminal canvases. */
export const TERMINAL_ANSI_PALETTES: Readonly<Record<ColorScheme, TerminalAnsiPalette>> = {
  light: {
    black: '#24292F',
    red: '#CF222E',
    green: '#116329',
    yellow: '#7D4E00',
    blue: '#0969DA',
    magenta: '#8250DF',
    cyan: '#0E7490',
    white: '#6B7280',
    brightBlack: '#111827',
    brightRed: '#A40E26',
    brightGreen: '#1A7F37',
    brightYellow: '#9A6700',
    brightBlue: '#0550AE',
    brightMagenta: '#6639BA',
    brightCyan: '#0B6470',
    brightWhite: '#374151',
  },
  dark: {
    black: '#9CA3AF',
    red: '#FF7B72',
    green: '#7EE787',
    yellow: '#F2CC60',
    blue: '#79C0FF',
    magenta: '#D2A8FF',
    cyan: '#56D4DD',
    white: '#D1D5DB',
    brightBlack: '#8B949E',
    brightRed: '#FFA198',
    brightGreen: '#A5F3A0',
    brightYellow: '#FFE08A',
    brightBlue: '#A5D6FF',
    brightMagenta: '#E2C5FF',
    brightCyan: '#A5F3FC',
    brightWhite: '#FFFFFF',
  },
}

/** ANSI colors with WCAG AAA contrast (>= 7:1) and distinct chromatic pairs on high-contrast canvases. */
export const HIGH_CONTRAST_TERMINAL_ANSI_PALETTES: Readonly<Record<ColorScheme, TerminalAnsiPalette>> = {
  light: {
    black: '#000000',
    red: '#8B0000',
    green: '#004C1B',
    yellow: '#4A3800',
    blue: '#003D99',
    magenta: '#6B1D83',
    cyan: '#004D58',
    white: '#404040',
    brightBlack: '#262626',
    brightRed: '#A40000',
    brightGreen: '#006329',
    brightYellow: '#6B5200',
    brightBlue: '#0050B3',
    brightMagenta: '#7E2A99',
    brightCyan: '#005F6B',
    brightWhite: '#525252',
  },
  dark: {
    black: '#A3A3A3',
    red: '#FCA5A5',
    green: '#86EFAC',
    yellow: '#FACC15',
    blue: '#93C5FD',
    magenta: '#F0ABFC',
    cyan: '#67E8F9',
    white: '#E5E7EB',
    brightBlack: '#D4D4D4',
    brightRed: '#FECACA',
    brightGreen: '#BBF7D0',
    brightYellow: '#FEF08A',
    brightBlue: '#BFDBFE',
    brightMagenta: '#F5D0FE',
    brightCyan: '#A5F3FC',
    brightWhite: '#FFFFFF',
  },
}

export function terminalAnsiPalette(scheme: ColorScheme, highContrast = false): TerminalAnsiPalette {
  return (highContrast ? HIGH_CONTRAST_TERMINAL_ANSI_PALETTES : TERMINAL_ANSI_PALETTES)[scheme]
}

/** Selection colors handed to the terminal WebView (xterm.js `ITheme`). */
export interface TerminalSelectionTokens {
  readonly background: string
  /** Omitted in normal themes so xterm keeps its existing selection ink. */
  readonly foreground?: string
}

export function terminalSelectionTokens(colors: ThemeColors, highContrast = false): TerminalSelectionTokens {
  if (!highContrast) return { background: colors.primarySoft }
  return { background: colors.primary, foreground: colors.onPrimary ?? colors.white }
}

/** Accent ids that older builds persisted; each maps to the palette that replaced it. */
export const LEGACY_ACCENT_ALIASES: Readonly<Record<string, ThemePaletteId>> = {
  deepseek: 'paper',
  emerald: 'sage',
  violet: 'indigo',
  amber: 'amber',
  stone: 'paper',
  graphite: 'paper',
  slate: 'paper',
  coral: 'crimson',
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

export function resolveThemePaletteId(value: unknown): ThemePaletteId {
  return parseThemePaletteId(value) ?? DEFAULT_THEME_PALETTE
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

/** Blends two hex colors; high-contrast bubble surfaces use the opaque result instead of translucent overlays. */
export function mixHexColors(foreground: string, background: string, foregroundWeight: number): string {
  const fg = parseHexRgb(foreground)
  const bg = parseHexRgb(background)
  if (fg === undefined || bg === undefined) return foreground
  const weight = Math.max(0, Math.min(1, Number.isFinite(foregroundWeight) ? foregroundWeight : 1))
  return `#${fg.map((channel, index) => (
    Math.round(channel * weight + bg[index]! * (1 - weight)).toString(16).padStart(2, '0')
  )).join('')}`
}

/**
 * Search tokens tuned for the surface behind the matched text. Normal bubbles keep
 * their established polarity; high-contrast bubbles use strong opaque stops so
 * matches remain distinguishable even against pure black/white inverse bubbles.
 */
function bubbleSearchTokensForBackdrop(backdrop: string, highContrast: boolean): SearchHighlightTokens {
  if (!highContrast) {
    return isDarkHex(backdrop) ? SEARCH_HIGHLIGHT_TOKENS.dark : SEARCH_HIGHLIGHT_TOKENS.light
  }
  return HIGH_CONTRAST_SEARCH_HIGHLIGHT_TOKENS[isDarkHex(backdrop) ? 'dark' : 'light']
}

export const LIGHT_NEUTRAL_SURFACE = {
  background: '#FFFFFF',
  surface: '#FFFFFF',
  card: '#FFFFFF',
  cardOpaque: '#FFFFFF',
  elevated: '#FFFFFF',
  grouped: '#F7F7F7',
  surfaceStrong: '#F3F3F3',
  surfaceMuted: '#F3F3F3',
  toolSurface: '#F7F7F7',
  codeSurface: '#F7F7F7',
  codeHeader: '#EBEBEB',
  ink: '#0D0D0D',
  muted: '#525252',
  subtle: '#666666',
  selectionBg: '#BD7F04',
  border: '#D4D4D4',
  separator: '#E5E5E5',
  outline: 'transparent',
  outlineWidth: 0,
  disabled: '#8E8E8E',
  inverse: '#0D0D0D',
  onInverse: '#FFFFFF',
  white: '#FFFFFF',
  shadow: '#000000',
  scrim: 'rgba(0, 0, 0, 0.40)',
  modalBackdrop: 'rgba(0, 0, 0, 0.44)',
  menuDismiss: 'rgba(0, 0, 0, 0.14)',
} as const

export const DARK_NEUTRAL_SURFACE = {
  // Near-black canvas plus a monotonically brightening pure-neutral surface ladder (see issue #735):
  // background < grouped < codeSurface < card < toolSurface/codeHeader < surfaceMuted <
  // surfaceStrong < elevated. Pure black is avoided to prevent halation and layer collapse.
  background: '#121212',
  surface: '#1E1E1E',
  card: '#1E1E1E',
  cardOpaque: '#1E1E1E',
  grouped: '#161616',
  elevated: '#333333',
  surfaceStrong: '#2D2D2D',
  surfaceMuted: '#282828',
  toolSurface: '#242424',
  codeSurface: '#1A1A1A',
  codeHeader: '#242424',
  ink: '#F5F5F5',
  muted: '#B4B4B4',
  subtle: '#9E9E9E',
  selectionBg: '#A16207',
  border: '#3F3F3F',
  separator: '#2E2E2E',
  outline: 'transparent',
  outlineWidth: 0,
  disabled: '#737373',
  inverse: '#F5F5F5',
  onInverse: '#000000',
  white: '#FFFFFF',
  shadow: '#000000',
  scrim: 'rgba(0, 0, 0, 0.62)',
  modalBackdrop: 'rgba(0, 0, 0, 0.68)',
  menuDismiss: 'rgba(0, 0, 0, 0.45)',
} as const

/** High-contrast light palette: pure white canvas, near-black text and strong control borders. */
export const LIGHT_HIGH_CONTRAST_NEUTRAL_SURFACE = {
  background: '#FFFFFF',
  surface: '#FFFFFF',
  card: '#FFFFFF',
  cardOpaque: '#FFFFFF',
  elevated: '#FFFFFF',
  grouped: '#F2F2F2',
  // #F4F4F4 (not #E8E8E8) keeps the #8C8C8C border at >= 3:1 on this fill;
  // darkening the border instead would break progressActive-vs-border.
  surfaceStrong: '#F4F4F4',
  surfaceMuted: '#F2F2F2',
  toolSurface: '#F2F2F2',
  codeSurface: '#F5F5F5',
  codeHeader: '#E0E0E0',
  ink: '#000000',
  muted: '#333333',
  subtle: '#404040',
  selectionBg: '#BD7F04',
  border: '#8C8C8C',
  separator: '#707070',
  outline: '#707070',
  outlineWidth: 1,
  disabled: '#525252',
  inverse: '#000000',
  onInverse: '#FFFFFF',
  white: '#FFFFFF',
  shadow: '#000000',
  scrim: 'rgba(0, 0, 0, 0.55)',
  modalBackdrop: 'rgba(0, 0, 0, 0.65)',
  menuDismiss: 'rgba(0, 0, 0, 0.25)',
} as const

/** High-contrast dark palette: pure black canvas, white text and visible neutral boundaries. */
export const DARK_HIGH_CONTRAST_NEUTRAL_SURFACE = {
  background: '#000000',
  surface: '#000000',
  card: '#000000',
  cardOpaque: '#000000',
  elevated: '#262626',
  grouped: '#0A0A0A',
  surfaceStrong: '#1F1F1F',
  surfaceMuted: '#1A1A1A',
  toolSurface: '#141414',
  codeSurface: '#0D0D0D',
  codeHeader: '#1F1F1F',
  ink: '#FFFFFF',
  muted: '#E6E6E6',
  subtle: '#D4D4D4',
  selectionBg: '#A16207',
  // #707070 keeps >= 3:1 on elevated (#262626 = 3.06) while staying >= 2.25:1
  // away from every palette's progressActive stop (#808080 fell to 1.87).
  border: '#707070',
  separator: '#8C8C8C',
  outline: '#8C8C8C',
  outlineWidth: 1,
  // #999999 keeps >= 4.5:1 on surfaceStrong/elevated (5.79/5.31) where #808080 fell to 4.17/3.83.
  disabled: '#999999',
  inverse: '#FFFFFF',
  onInverse: '#000000',
  white: '#FFFFFF',
  shadow: '#000000',
  scrim: 'rgba(0, 0, 0, 0.75)',
  modalBackdrop: 'rgba(0, 0, 0, 0.82)',
  menuDismiss: 'rgba(0, 0, 0, 0.55)',
} as const

export interface PaletteHighlightTokens {
  primarySoft: string
  primaryMuted: string
  primary: string
  primaryStrong: string
  primaryPressed: string
  accent: string
  accentSoft: string
  onPrimary: string
  userBubble: string
  progressDone: string
  progressActive: string
}

export function paletteHighlightTokens(
  paletteId: ThemePaletteId,
  scheme: ColorScheme,
  highContrast = false,
): PaletteHighlightTokens {
  const resolvedId = resolveThemePaletteId(paletteId)
  const scale = COLOR_PALETTES[resolvedId].scale
  if (resolvedId === 'paper') {
    if (scheme === 'dark') {
      return highContrast
        ? {
          primarySoft: scale[900],
          primaryMuted: scale[800],
          primary: scale[50],
          primaryStrong: scale[50],
          primaryPressed: scale[100],
          progressDone: scale[50],
          progressActive: scale[300],
          accent: scale[50],
          accentSoft: scale[800],
          onPrimary: scale[900],
          userBubble: scale[800],
        }
        : {
          primarySoft: scale[900],
          primaryMuted: scale[800],
          primary: scale[100],
          primaryStrong: scale[50],
          primaryPressed: scale[200],
          progressDone: scale[50],
          progressActive: scale[500],
          accent: scale[50],
          accentSoft: scale[800],
          onPrimary: scale[900],
          userBubble: scale[800],
        }
    }
    return highContrast
      ? {
        primarySoft: scale[50],
        primaryMuted: scale[100],
        primary: scale[900],
        primaryStrong: scale[900],
        primaryPressed: scale[800],
        progressDone: scale[900],
        progressActive: scale[700],
        accent: scale[900],
        accentSoft: scale[100],
        onPrimary: '#FFFFFF',
        userBubble: scale[100],
      }
      : {
          primarySoft: scale[50],
          primaryMuted: scale[100],
          primary: scale[900],
          primaryStrong: scale[800],
          primaryPressed: scale[800],
          progressDone: scale[800],
          progressActive: scale[500],
          accent: scale[800],
          accentSoft: scale[100],
          onPrimary: '#FFFFFF',
          userBubble: scale[100],
        }
  }
  if (scheme === 'dark') {
    return highContrast
      ? {
        primarySoft: scale[900],
        primaryMuted: scale[800],
        primary: scale[200],
        primaryStrong: scale[100],
        primaryPressed: scale[100],
        progressDone: scale[100],
        progressActive: scale[300],
        accent: scale[100],
        accentSoft: scale[800],
        onPrimary: scale[900],
        userBubble: scale[800],
      }
      : {
        primarySoft: scale[900],
        primaryMuted: scale[800],
        primary: scale[400],
        primaryStrong: scale[300],
        primaryPressed: scale[300],
        progressDone: scale[300],
        progressActive: scale[500],
        accent: scale[300],
        accentSoft: scale[800],
        onPrimary: scale[900],
        userBubble: scale[800],
      }
  }
  return highContrast
    ? {
      primarySoft: scale[50],
      primaryMuted: scale[100],
      primary: scale[700],
      primaryStrong: scale[800],
      primaryPressed: scale[800],
      progressDone: scale[800],
      progressActive: scale[700],
      accent: scale[800],
      accentSoft: scale[100],
      onPrimary: '#FFFFFF',
      userBubble: scale[100],
    }
    : {
        primarySoft: scale[50],
        primaryMuted: scale[100],
        primary: scale[600],
        primaryStrong: scale[700],
        primaryPressed: scale[700],
        progressDone: scale[700],
        progressActive: scale[500],
        accent: scale[700],
        accentSoft: scale[100],
        onPrimary: '#FFFFFF',
        userBubble: scale[100],
      }
}

/**
 * Builds the full page `ThemeColors` by pairing a near-black (dark) or white (light) neutral canvas and chrome
 * (`LIGHT_NEUTRAL_SURFACE` / `DARK_NEUTRAL_SURFACE`) with 4-tier palette highlights (`50/100/600/700` light,
 * `900/800/400/300` dark, plus progress strong/`500` stops; high-contrast monochrome stops for `paper`) and independent semantic status / danger / brand tokens;
 * the opt-in `highContrast` variant swaps in stronger neutral, semantic, search and brand tokens;
 * memoized by resolved `(paletteId, scheme, highContrast)`.
 */
export function buildThemeFromPalette(
  paletteId: ThemePaletteId = DEFAULT_THEME_PALETTE,
  scheme: ColorScheme = 'light',
  highContrast = false,
): ThemeColors {
  const resolvedId = resolveThemePaletteId(paletteId)
  const cacheKey = `${resolvedId}:${scheme}:${highContrast ? 'hc' : 'normal'}`
  const cached = builtThemeCache.get(cacheKey)
  if (cached !== undefined) return cached

  const semanticSet = semanticTokensForScheme(scheme, highContrast)
  const successTokens = semanticSet.success
  const warningTokens = semanticSet.warning
  const dangerTokens = semanticSet.danger
  const searchTokens = (highContrast ? HIGH_CONTRAST_SEARCH_HIGHLIGHT_TOKENS : SEARCH_HIGHLIGHT_TOKENS)[scheme]
  const brandTokens = (highContrast ? HIGH_CONTRAST_BRAND_COLORS : BRAND_COLORS)[scheme]
  const neutral = highContrast
    ? (scheme === 'dark' ? DARK_HIGH_CONTRAST_NEUTRAL_SURFACE : LIGHT_HIGH_CONTRAST_NEUTRAL_SURFACE)
    : (scheme === 'dark' ? DARK_NEUTRAL_SURFACE : LIGHT_NEUTRAL_SURFACE)
  const highlight = paletteHighlightTokens(resolvedId, scheme, highContrast)
  // The high-contrast progress bar uses pure ink for completed work so it remains
  // distinct from both coloured active segments and strong neutral borders.
  const effectiveHighlight = highContrast ? { ...highlight, progressDone: neutral.ink } : highlight

  const semantic = {
    onlineDot: successTokens.onlineDot,
    brand: brandTokens.fg,
    brandSoft: brandTokens.soft,
    success: successTokens.success,
    successSoft: successTokens.successSoft,
    successBorder: successTokens.successBorder,
    onSuccess: successTokens.onSuccess,
    warning: warningTokens.warning,
    warningSoft: warningTokens.warningSoft,
    warningBorder: warningTokens.warningBorder,
    onWarning: warningTokens.onWarning,
    danger: dangerTokens.danger,
    dangerSoft: dangerTokens.dangerSoft,
    dangerBorder: dangerTokens.dangerBorder,
    onDanger: dangerTokens.onDanger,
    searchMatchBg: searchTokens.bg,
    searchMatchFg: searchTokens.fg,
    searchMatchActiveBg: searchTokens.activeBg,
    searchMatchActiveFg: searchTokens.activeFg,
    focusRing: highContrast ? highlight.primaryStrong : highlight.primary,
  }

  const built: ThemeColors = {
    ...neutral,
    ...effectiveHighlight,
    ...semantic,
  }

  builtThemeCache.set(cacheKey, built)
  return built
}

export const lightColors: ThemeColors = buildThemeFromPalette(DEFAULT_THEME_PALETTE, 'light')

export const darkColors: ThemeColors = buildThemeFromPalette(DEFAULT_THEME_PALETTE, 'dark')

export function colorsForScheme(scheme: ColorScheme, highContrast = false): ThemeColors {
  return buildThemeFromPalette(DEFAULT_THEME_PALETTE, scheme, highContrast)
}

export interface UserBubblePalettes {
  bubble: ThemeColors
  solid: ThemeColors
  soft: ThemeColors
}

const userBubblePaletteCache = new WeakMap<ThemeColors, UserBubblePalettes>()
const highContrastUserBubblePaletteCache = new WeakMap<ThemeColors, UserBubblePalettes>()

/** Derives memoized markdown palettes for user speech bubbles across bubble styles. */
export function getUserBubblePalettes(colors: ThemeColors, highContrast = false): UserBubblePalettes {
  const paletteCache = highContrast ? highContrastUserBubblePaletteCache : userBubblePaletteCache
  const cached = paletteCache.get(colors)
  if (cached !== undefined) return cached
  const solidText = colors.onPrimary ?? colors.white
  const solidTextDark = isDarkHex(solidText)
  // Shift overlays away from `solidText` (lighten on light fills with dark ink; darken on saturated fills with white ink).
  const solidChipBg = highContrast
    ? mixHexColors(solidTextDark ? '#FFFFFF' : '#000000', colors.primary, solidTextDark ? 0.42 : 0.36)
    : solidTextDark ? hexToRgba('#FFFFFF', 0.28) : hexToRgba('#000000', 0.22)
  const solidQuoteBg = highContrast
    ? mixHexColors(solidTextDark ? '#FFFFFF' : '#000000', colors.primary, solidTextDark ? 0.30 : 0.28)
    : solidTextDark ? hexToRgba('#FFFFFF', 0.20) : hexToRgba('#000000', 0.16)
  const solidBorder = highContrast ? solidText : hexToRgba(solidText, 0.36)

  const invText = colors.onInverse
  const invTextDark = isDarkHex(invText)
  // Inverse bubbles sit on near-black or near-white, so overlays shift inward for surface separation.
  const invChipBg = highContrast
    ? mixHexColors(invTextDark ? '#000000' : '#FFFFFF', colors.inverse, invTextDark ? 0.18 : 0.24)
    : invTextDark ? hexToRgba('#000000', 0.08) : hexToRgba('#FFFFFF', 0.14)
  const invQuoteBg = highContrast
    ? mixHexColors(invTextDark ? '#000000' : '#FFFFFF', colors.inverse, invTextDark ? 0.12 : 0.18)
    : invTextDark ? hexToRgba('#000000', 0.06) : hexToRgba('#FFFFFF', 0.10)
  const invBorder = highContrast ? invText : hexToRgba(invText, 0.32)
  const bubbleSearch = highContrast
    ? bubbleSearchTokensForBackdrop(colors.inverse, true)
    : invTextDark ? SEARCH_HIGHLIGHT_TOKENS.light : SEARCH_HIGHLIGHT_TOKENS.dark
  const solidSearch = highContrast
    ? bubbleSearchTokensForBackdrop(colors.primary, true)
    : {
        bg: solidTextDark ? '#78350F' : '#FDE047',
        fg: solidTextDark ? '#FFFFFF' : '#1C1917',
        activeBg: solidTextDark ? '#1C1917' : '#FFFFFF',
        activeFg: solidTextDark ? '#FFFFFF' : '#1C1917',
      }

  const softBackdrop = colors.userBubble ?? colors.background
  const softBackgroundDark = isDarkHex(colors.background)
  const softSurfaceStrong = highContrast
    ? mixHexColors(softBackgroundDark ? colors.shadow : colors.ink, softBackdrop, softBackgroundDark ? 0.36 : 0.12)
    : softBackgroundDark
      ? hexToRgba(colors.shadow, 0.28)
      : hexToRgba(colors.ink, 0.08)
  const softSearch = highContrast ? bubbleSearchTokensForBackdrop(colors.background, true) : undefined
  const palettes: UserBubblePalettes = {
    bubble: {
      ...colors,
      ink: invText,
      muted: invText,
      subtle: invText,
      primary: invText,
      primaryStrong: invText,
      accent: invText,
      onPrimary: colors.inverse,
      primarySoft: invChipBg,
      surfaceStrong: invChipBg,
      toolSurface: invQuoteBg,
      border: invBorder,
      separator: invBorder,
      warning: invText,
      warningSoft: invQuoteBg,
      onWarning: colors.inverse,
      success: invText,
      successSoft: invQuoteBg,
      onSuccess: colors.inverse,
      searchMatchBg: bubbleSearch.bg,
      searchMatchFg: bubbleSearch.fg,
      searchMatchActiveBg: bubbleSearch.activeBg,
      searchMatchActiveFg: bubbleSearch.activeFg,
      // Selected text keeps the bubble ink, so the highlight must contrast with it.
      selectionBg: invTextDark ? '#BD7F04' : '#A16207',
      ...(highContrast ? { outline: invBorder } : {}),
    },
    solid: {
      ...colors,
      ink: solidText,
      muted: solidText,
      subtle: solidText,
      primary: solidText,
      primaryStrong: solidText,
      accent: solidText,
      onPrimary: colors.primary,
      primarySoft: solidChipBg,
      surfaceStrong: solidChipBg,
      toolSurface: solidQuoteBg,
      border: solidBorder,
      separator: solidBorder,
      warning: solidText,
      warningSoft: solidQuoteBg,
      onWarning: colors.primary,
      success: solidText,
      successSoft: solidQuoteBg,
      onSuccess: colors.primary,
      searchMatchBg: solidSearch.bg,
      searchMatchFg: solidSearch.fg,
      searchMatchActiveBg: solidSearch.activeBg,
      searchMatchActiveFg: solidSearch.activeFg,
      selectionBg: solidTextDark ? '#BD7F04' : '#A16207',
      ...(highContrast ? { outline: solidText } : {}),
    },
    soft: {
      ...colors,
      primary: colors.primaryStrong ?? colors.accent,
      primarySoft: softSurfaceStrong,
      surfaceStrong: softSurfaceStrong,
      ...(highContrast
        ? {
            border: colors.outline,
            separator: colors.outline,
            // Move the highlight away from the tinted fill while keeping
            // both black and white selected text at >= 4.5:1.
            selectionBg: '#A16B00',
            searchMatchBg: softSearch!.bg,
            searchMatchFg: softSearch!.fg,
            searchMatchActiveBg: softSearch!.activeBg,
            searchMatchActiveFg: softSearch!.activeFg,
          }
        : {}),
    },
  }
  paletteCache.set(colors, palettes)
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

export function resolveThemeColors(
  scheme: ColorScheme,
  accent: ChatAccentPreset = DEFAULT_THEME_PALETTE,
  highContrast = false,
): ThemeColors {
  const paletteId = resolveThemePaletteId(accent)
  if (paletteId === DEFAULT_THEME_PALETTE) return colorsForScheme(scheme, highContrast)
  return buildThemeFromPalette(paletteId, scheme, highContrast)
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
export function floatingShadow(colors: { shadow: string; outline?: string; outlineWidth?: number }, strength: 'low' | 'high' = 'low') {
  const base = strength === 'high'
    ? { shadowColor: colors.shadow, shadowOffset: { width: 0, height: 8 }, shadowOpacity: 0.14, shadowRadius: 20, elevation: 8 }
    : { shadowColor: colors.shadow, shadowOffset: { width: 0, height: 1 }, shadowOpacity: 0.06, shadowRadius: 4, elevation: 1 }
  // High-contrast canvases are flat black/white, where a shadow disappears;
  // the structural outline carries the boundary instead.
  if ((colors.outlineWidth ?? 0) > 0 && colors.outline !== undefined) {
    return { ...base, borderWidth: colors.outlineWidth, borderColor: colors.outline }
  }
  return base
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
