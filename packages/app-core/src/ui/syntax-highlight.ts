import {
  DARK_HIGH_CONTRAST_NEUTRAL_SURFACE,
  DARK_NEUTRAL_SURFACE,
  LIGHT_HIGH_CONTRAST_NEUTRAL_SURFACE,
  LIGHT_NEUTRAL_SURFACE,
  buildThemeFromPalette,
  type ColorScheme,
  type ThemeColors,
  type ThemePaletteId,
} from './theme'

export type SyntaxTokenKind =
  | 'comment'
  | 'string'
  | 'keyword'
  | 'number'
  | 'type'
  | 'function'
  | 'property'
  | 'operator'
  | 'plain'

export interface SyntaxToken {
  kind: SyntaxTokenKind
  text: string
}

export interface SyntaxPalette {
  selectionBg?: string
  background: string
  headerBackground: string
  border: string
  headerText: string
  plain: string
  comment: string
  string: string
  keyword: string
  number: string
  type: string
  function: string
  property: string
  operator: string
}

export const LIGHT_CODE_PALETTE: SyntaxPalette = {
  background: LIGHT_NEUTRAL_SURFACE.codeSurface,
  headerBackground: LIGHT_NEUTRAL_SURFACE.codeHeader,
  border: LIGHT_NEUTRAL_SURFACE.separator,
  headerText: LIGHT_NEUTRAL_SURFACE.muted,
  plain: LIGHT_NEUTRAL_SURFACE.ink,
  comment: '#0F7A2E',
  string: '#C41A16',
  keyword: '#8B2FC9',
  number: '#1D4ED8',
  type: '#0E7490',
  function: LIGHT_NEUTRAL_SURFACE.ink,
  property: '#1E40AF',
  operator: LIGHT_NEUTRAL_SURFACE.ink,
}

export const DARK_CODE_PALETTE: SyntaxPalette = {
  background: DARK_NEUTRAL_SURFACE.codeSurface,
  headerBackground: DARK_NEUTRAL_SURFACE.codeHeader,
  border: DARK_NEUTRAL_SURFACE.separator,
  headerText: DARK_NEUTRAL_SURFACE.muted,
  plain: DARK_NEUTRAL_SURFACE.ink,
  comment: '#4ADE80',
  string: '#F87171',
  keyword: '#C084FC',
  number: '#60A5FA',
  type: '#2DD4BF',
  function: DARK_NEUTRAL_SURFACE.ink,
  property: '#93C5FD',
  operator: DARK_NEUTRAL_SURFACE.ink,
}

/**
 * Explicit AAA token palettes for the opt-in high-contrast themes. Each token
 * reaches >= 7:1 against the #F5F5F5 (light) / #0D0D0D (dark) code surface.
 * Android retains each token foreground on selection. Keep >= 4.5:1 there
 * and >= 3:1 between the highlight and the code surface.
 */
export const HIGH_CONTRAST_LIGHT_CODE_PALETTE: SyntaxPalette = {
  selectionBg: LIGHT_HIGH_CONTRAST_NEUTRAL_SURFACE.selectionBg,
  background: LIGHT_HIGH_CONTRAST_NEUTRAL_SURFACE.codeSurface,
  headerBackground: LIGHT_HIGH_CONTRAST_NEUTRAL_SURFACE.codeHeader,
  border: LIGHT_HIGH_CONTRAST_NEUTRAL_SURFACE.separator,
  headerText: LIGHT_HIGH_CONTRAST_NEUTRAL_SURFACE.muted,
  plain: LIGHT_HIGH_CONTRAST_NEUTRAL_SURFACE.ink,
  comment: '#002A11',
  string: '#510000',
  keyword: '#300070',
  number: '#001665',
  type: '#002839',
  function: LIGHT_HIGH_CONTRAST_NEUTRAL_SURFACE.ink,
  property: '#001665',
  operator: LIGHT_HIGH_CONTRAST_NEUTRAL_SURFACE.ink,
}

export const HIGH_CONTRAST_DARK_CODE_PALETTE: SyntaxPalette = {
  selectionBg: '#905000',
  background: DARK_HIGH_CONTRAST_NEUTRAL_SURFACE.codeSurface,
  headerBackground: DARK_HIGH_CONTRAST_NEUTRAL_SURFACE.codeHeader,
  border: DARK_HIGH_CONTRAST_NEUTRAL_SURFACE.separator,
  headerText: DARK_HIGH_CONTRAST_NEUTRAL_SURFACE.muted,
  plain: DARK_HIGH_CONTRAST_NEUTRAL_SURFACE.ink,
  comment: '#73F99B',
  string: '#FFD0D0',
  keyword: '#E8D2FF',
  number: '#C0DFFF',
  type: '#64F6EA',
  function: DARK_HIGH_CONTRAST_NEUTRAL_SURFACE.ink,
  property: '#D0E4FF',
  operator: DARK_HIGH_CONTRAST_NEUTRAL_SURFACE.ink,
}

interface ThemeSyntaxPalettes {
  light: SyntaxPalette
  dark: SyntaxPalette
}

const themeSyntaxCache = new WeakMap<ThemeColors, ThemeSyntaxPalettes>()
// Kept separate so a high-contrast call never leaks a stronger palette into
// the cached normal palette for the same ThemeColors instance (and vice versa).
const highContrastThemeSyntaxCache = new WeakMap<ThemeColors, ThemeSyntaxPalettes>()

/**
 * Derives a code-block syntax palette anchored to the active theme palette and
 * target scheme. When `highContrast` is true and `paletteId` is omitted, the
 * caller is expected to pass `colors` from the high-contrast theme (as
 * `CodeBlockView` does for a code theme matching the app scheme); only the
 * token ink comes from the high-contrast palette.
 */
export function syntaxPaletteForTheme(
  colors: ThemeColors,
  codeScheme: ColorScheme,
  paletteId?: ThemePaletteId,
  highContrast = false,
): SyntaxPalette {
  const effectiveColors = paletteId !== undefined
    ? buildThemeFromPalette(paletteId, codeScheme, highContrast)
    : colors
  const cache = highContrast ? highContrastThemeSyntaxCache : themeSyntaxCache
  let cached = cache.get(effectiveColors)
  if (cached === undefined) {
    const lightBase = highContrast ? HIGH_CONTRAST_LIGHT_CODE_PALETTE : LIGHT_CODE_PALETTE
    const darkBase = highContrast ? HIGH_CONTRAST_DARK_CODE_PALETTE : DARK_CODE_PALETTE
    cached = {
      light: {
        ...lightBase,
        background: effectiveColors.codeSurface ?? effectiveColors.background,
        headerBackground: effectiveColors.codeHeader ?? effectiveColors.surfaceMuted ?? effectiveColors.surfaceStrong,
        border: effectiveColors.separator,
        headerText: effectiveColors.muted,
        plain: effectiveColors.ink,
        function: effectiveColors.ink,
        operator: effectiveColors.ink,
      },
      dark: {
        ...darkBase,
        background: effectiveColors.codeSurface ?? effectiveColors.background,
        headerBackground: effectiveColors.codeHeader ?? effectiveColors.surface,
        border: effectiveColors.separator,
        headerText: effectiveColors.muted,
        plain: effectiveColors.ink,
        function: effectiveColors.ink,
        operator: effectiveColors.ink,
      },
    }
    cache.set(effectiveColors, cached)
  }
  return codeScheme === 'dark' ? cached.dark : cached.light
}

const MAX_HIGHLIGHT_CHARS = 16_000
const MAX_HIGHLIGHT_LINES = 400

const COMMON_KEYWORDS = new Set([
  'abstract', 'and', 'as', 'async', 'await', 'break', 'case', 'catch', 'class',
  'const', 'continue', 'debugger', 'def', 'default', 'defer', 'delete', 'do',
  'elif', 'else', 'enum', 'except', 'export', 'extends', 'extern', 'finally',
  'fn', 'for', 'from', 'fun', 'func', 'function', 'go', 'goto', 'if', 'impl',
  'import', 'in', 'instanceof', 'interface', 'is', 'lambda', 'let', 'loop',
  'match', 'mod', 'mut', 'namespace', 'new', 'not', 'of', 'or', 'override',
  'package', 'pass', 'private', 'protected', 'pub', 'public', 'raise', 'readonly',
  'return', 'select', 'self', 'static', 'struct', 'super', 'switch', 'this',
  'throw', 'throws', 'trait', 'try', 'type', 'typedef', 'typeof', 'use', 'using',
  'val', 'var', 'void', 'where', 'while', 'with', 'yield',
  // SQL & shell keywords
  'SELECT', 'FROM', 'WHERE', 'JOIN', 'LEFT', 'RIGHT', 'INNER', 'ON', 'GROUP',
  'BY', 'ORDER', 'LIMIT', 'INSERT', 'INTO', 'VALUES', 'UPDATE', 'SET', 'DELETE',
  'CREATE', 'TABLE', 'ALTER', 'DROP', 'AS', 'AND', 'OR', 'NOT', 'NULL', 'DISTINCT',
  'echo', 'export', 'local', 'fi', 'then', 'done', 'esac', 'cd', 'grep', 'git',
])

const LITERAL_CONSTANTS = new Set([
  'true', 'false', 'null', 'undefined', 'nil', 'None', 'True', 'False', 'NaN', 'Infinity',
])

const BUILTIN_TYPES = new Set([
  'string', 'number', 'boolean', 'unknown', 'never', 'any', 'object', 'symbol', 'bigint',
  'int', 'float', 'double', 'char', 'bool', 'str', 'bytes', 'list', 'dict', 'set', 'tuple',
  'u8', 'u16', 'u32', 'u64', 'usize', 'i8', 'i16', 'i32', 'i64', 'isize', 'f32', 'f64',
  'Promise', 'Array', 'Record', 'Map', 'Set', 'Error', 'Date', 'RegExp', 'View', 'Text', 'ReactNode',
])

const CH_TAB = 9
const CH_LF = 10
const CH_CR = 13
const CH_SPACE = 32
const CH_BANG = 33
const CH_DQUOTE = 34
const CH_HASH = 35
const CH_DOLLAR = 36
const CH_PERCENT = 37
const CH_AMP = 38
const CH_SQUOTE = 39
const CH_LPAREN = 40
const CH_STAR = 42
const CH_PLUS = 43
const CH_MINUS = 45
const CH_DOT = 46
const CH_SLASH = 47
const CH_0 = 48
const CH_9 = 57
const CH_COLON = 58
const CH_LT = 60
const CH_EQ = 61
const CH_GT = 62
const CH_QUESTION = 63
const CH_A = 65
const CH_B = 66
const CH_E = 69
const CH_F = 70
const CH_O = 79
const CH_X = 88
const CH_Z = 90
const CH_BACKSLASH = 92
const CH_CARET = 94
const CH_UNDERSCORE = 95
const CH_BACKTICK = 96
const CH_a = 97
const CH_b = 98
const CH_e = 101
const CH_f = 102
const CH_o = 111
const CH_x = 120
const CH_z = 122
const CH_PIPE = 124
const CH_TILDE = 126

const OPERATOR_CHAR_TABLE = new Uint8Array(128)
for (const code of [
  CH_EQ, CH_PLUS, CH_MINUS, CH_STAR, CH_SLASH, CH_PERCENT,
  CH_LT, CH_GT, CH_BANG, CH_AMP, CH_PIPE, CH_CARET,
  CH_TILDE, CH_QUESTION, CH_COLON,
]) {
  OPERATOR_CHAR_TABLE[code] = 1
}

const RADIX_PREFIX_CODES = new Set([CH_x, CH_X, CH_b, CH_B, CH_o, CH_O])

const HASH_COMMENT_LANGUAGES = new Set([
  'py', 'python', 'sh', 'bash', 'zsh', 'shell', 'yaml', 'yml',
  'toml', 'ruby', 'rb', 'dockerfile', 'makefile', 'ini', 'env',
])

const DASH_COMMENT_LANGUAGES = new Set(['sql', 'lua', 'haskell'])

const JSON_LANGUAGES = new Set(['json', 'jsonc', 'json5'])

function isIdentStart(ch: number): boolean {
  return (ch >= CH_A && ch <= CH_Z) || (ch >= CH_a && ch <= CH_z) || ch === CH_UNDERSCORE || ch === CH_DOLLAR
}

function isIdentPart(ch: number): boolean {
  return isIdentStart(ch) || (ch >= CH_0 && ch <= CH_9)
}

function isDigit(ch: number): boolean {
  return ch >= CH_0 && ch <= CH_9
}

function isHexDigit(ch: number): boolean {
  return isDigit(ch) || (ch >= CH_A && ch <= CH_F) || (ch >= CH_a && ch <= CH_f) || ch === CH_UNDERSCORE
}

function isWhitespace(ch: number): boolean {
  return ch === CH_SPACE || ch === CH_TAB || ch === CH_LF || ch === CH_CR
}

function isOperatorChar(ch: number): boolean {
  return ch < 128 && OPERATOR_CHAR_TABLE[ch] === 1
}

function isQuoteChar(ch: number): boolean {
  return ch === CH_DQUOTE || ch === CH_SQUOTE || ch === CH_BACKTICK
}

function isNumberStart(ch: number, next: number): boolean {
  return isDigit(ch) || (ch === CH_DOT && isDigit(next))
}

function isPascalCaseIdent(word: string, firstChar: number): boolean {
  return firstChar >= CH_A && firstChar <= CH_Z && word.length > 1 && word !== word.toUpperCase()
}

function pushToken(out: SyntaxToken[], kind: SyntaxTokenKind, text: string) {
  if (!text) return
  const prev = out[out.length - 1]
  if (prev && prev.kind === kind) {
    prev.text += text
  } else {
    out.push({ kind, text })
  }
}

function normalizeLang(language?: string): string {
  return (language || '').trim().toLowerCase()
}

const CODE_LANGUAGE_LABELS: Readonly<Record<string, string>> = {
  '': 'Plain text',
  code: 'Plain text',
  text: 'Plain text',
  plaintext: 'Plain text',
  txt: 'Plain text',
  py: 'Python',
  python: 'Python',
  js: 'JavaScript',
  javascript: 'JavaScript',
  mjs: 'JavaScript',
  cjs: 'JavaScript',
  ts: 'TypeScript',
  typescript: 'TypeScript',
  tsx: 'TSX',
  jsx: 'JSX',
  json: 'JSON',
  jsonc: 'JSONC',
  json5: 'JSON5',
  sh: 'Shell',
  shell: 'Shell',
  bash: 'Bash',
  zsh: 'Zsh',
  yml: 'YAML',
  yaml: 'YAML',
  sql: 'SQL',
  html: 'HTML',
  css: 'CSS',
  scss: 'SCSS',
  xml: 'XML',
  md: 'Markdown',
  markdown: 'Markdown',
  cpp: 'C++',
  c: 'C',
  cs: 'C#',
  csharp: 'C#',
  rs: 'Rust',
  rust: 'Rust',
  go: 'Go',
  java: 'Java',
  kt: 'Kotlin',
  kotlin: 'Kotlin',
  swift: 'Swift',
  rb: 'Ruby',
  ruby: 'Ruby',
  php: 'PHP',
  toml: 'TOML',
  ini: 'INI',
  mermaid: 'Mermaid',
  diff: 'Diff',
}

/** Formats raw markdown fence language info into a clean display title. */
export function formatCodeLanguageLabel(language?: string): string {
  const normalized = normalizeLang(language)
  const mapped = CODE_LANGUAGE_LABELS[normalized]
  if (mapped !== undefined) return mapped
  return normalized.charAt(0).toUpperCase() + normalized.slice(1)
}

interface LexOptions {
  isJson: boolean
  allowHashComment: boolean
  allowSlashComment: boolean
  allowDashComment: boolean
}

function resolveLexOptions(language?: string): LexOptions {
  const lang = normalizeLang(language)
  return {
    isJson: JSON_LANGUAGES.has(lang),
    allowHashComment: lang === '' || HASH_COMMENT_LANGUAGES.has(lang),
    allowSlashComment: lang !== 'json',
    allowDashComment: DASH_COMMENT_LANGUAGES.has(lang),
  }
}

function exceedsHighlightLimits(code: string): boolean {
  if (code.length > MAX_HIGHLIGHT_CHARS) return true
  let lines = 1
  for (let i = 0; i < code.length; i += 1) {
    if (code.charCodeAt(i) === CH_LF && ++lines > MAX_HIGHLIGHT_LINES) {
      return true
    }
  }
  return false
}

function isLineCommentStart(ch: number, next: number, options: LexOptions): boolean {
  if (options.allowHashComment && ch === CH_HASH) return true
  if (options.allowSlashComment && ch === CH_SLASH && next === CH_SLASH) return true
  return options.allowDashComment && ch === CH_MINUS && next === CH_MINUS
}

function isBlockCommentStart(ch: number, next: number, options: LexOptions): boolean {
  return options.allowSlashComment && ch === CH_SLASH && next === CH_STAR
}

function skipInlineSpaces(code: string, start: number): number {
  let pos = start
  while (pos < code.length && (code.charCodeAt(pos) === CH_SPACE || code.charCodeAt(pos) === CH_TAB)) {
    pos += 1
  }
  return pos
}

function scanLineComment(code: string, start: number): number {
  let end = start + 1
  while (end < code.length && code.charCodeAt(end) !== CH_LF) end += 1
  return end
}

function scanBlockComment(code: string, start: number): number {
  const len = code.length
  let end = start + 2
  while (end + 1 < len && !(code.charCodeAt(end) === CH_STAR && code.charCodeAt(end + 1) === CH_SLASH)) {
    end += 1
  }
  return end + 1 < len ? end + 2 : len
}

function scanStringToken(code: string, start: number, isJson: boolean): { kind: SyntaxTokenKind; end: number } {
  const len = code.length
  const quote = code.charCodeAt(start)
  let end = start + 1
  while (end < len) {
    const c = code.charCodeAt(end)
    if (c === CH_BACKSLASH) {
      end += 2
      continue
    }
    if (c === quote) {
      end += 1
      break
    }
    if (c === CH_LF && quote !== CH_BACKTICK) {
      break
    }
    end += 1
  }
  const afterSpaces = skipInlineSpaces(code, end)
  const isKey = isJson && afterSpaces < len && code.charCodeAt(afterSpaces) === CH_COLON
  return { kind: isKey ? 'property' : 'string', end }
}

function scanDecimalDigits(code: string, start: number): number {
  let end = start
  while (end < code.length && (isDigit(code.charCodeAt(end)) || code.charCodeAt(end) === CH_UNDERSCORE)) {
    end += 1
  }
  return end
}

function scanExponent(code: string, start: number): number {
  const len = code.length
  if (start >= len) return start
  const ch = code.charCodeAt(start)
  if (ch !== CH_e && ch !== CH_E) return start
  let exp = start + 1
  if (exp < len && (code.charCodeAt(exp) === CH_PLUS || code.charCodeAt(exp) === CH_MINUS)) {
    exp += 1
  }
  if (exp >= len || !isDigit(code.charCodeAt(exp))) return start
  let end = exp
  while (end < len && isDigit(code.charCodeAt(end))) end += 1
  return end
}

function scanNumber(code: string, start: number): number {
  const len = code.length
  const ch = code.charCodeAt(start)
  const next = start + 1 < len ? code.charCodeAt(start + 1) : 0
  if (ch === CH_0 && RADIX_PREFIX_CODES.has(next)) {
    let end = start + 2
    while (end < len && isHexDigit(code.charCodeAt(end))) end += 1
    return end
  }
  let end = scanDecimalDigits(code, start)
  if (end < len && code.charCodeAt(end) === CH_DOT && end + 1 < len && isDigit(code.charCodeAt(end + 1))) {
    end = scanDecimalDigits(code, end + 1)
  }
  return scanExponent(code, end)
}

function classifyIdentifier(
  word: string,
  firstChar: number,
  prevChar: number,
  nextNonWs: number,
  isJson: boolean,
): SyntaxTokenKind {
  if (LITERAL_CONSTANTS.has(word)) return 'number'
  if (COMMON_KEYWORDS.has(word)) return 'keyword'
  if (BUILTIN_TYPES.has(word) || isPascalCaseIdent(word, firstChar)) return 'type'
  if (nextNonWs === CH_LPAREN) return 'function'
  if (prevChar === CH_DOT || (nextNonWs === CH_COLON && !isJson)) return 'property'
  return 'plain'
}

function scanIdentifierToken(code: string, start: number, isJson: boolean): { kind: SyntaxTokenKind; end: number } {
  const len = code.length
  let end = start + 1
  while (end < len && isIdentPart(code.charCodeAt(end))) end += 1
  const word = code.slice(start, end)
  const lookahead = skipInlineSpaces(code, end)
  const nextNonWs = lookahead < len ? code.charCodeAt(lookahead) : 0
  const prevChar = start > 0 ? code.charCodeAt(start - 1) : 0
  const kind = classifyIdentifier(word, code.charCodeAt(start), prevChar, nextNonWs, isJson)
  return { kind, end }
}

function scanOperator(code: string, start: number): number {
  const len = code.length
  let end = start + 1
  while (end < len && isOperatorChar(code.charCodeAt(end)) && end - start < 3) end += 1
  return end
}

function scanPlain(code: string, start: number): number {
  const len = code.length
  let end = start + 1
  if (isWhitespace(code.charCodeAt(start))) {
    while (end < len && isWhitespace(code.charCodeAt(end))) end += 1
  }
  return end
}

/**
 * Single-pass linear tokenizer for code blocks.
 * Guaranteed O(n) with no regex backtracking; falls back to plain text on huge blocks.
 */
export function highlightCode(code: string, language?: string): SyntaxToken[] {
  if (!code) return []
  if (exceedsHighlightLimits(code)) return [{ kind: 'plain', text: code }]

  const options = resolveLexOptions(language)
  const tokens: SyntaxToken[] = []
  const len = code.length
  let i = 0

  while (i < len) {
    const ch = code.charCodeAt(i)
    const next = i + 1 < len ? code.charCodeAt(i + 1) : 0
    let kind: SyntaxTokenKind = 'plain'
    let end: number

    if (isLineCommentStart(ch, next, options)) {
      kind = 'comment'
      end = scanLineComment(code, i)
    } else if (isBlockCommentStart(ch, next, options)) {
      kind = 'comment'
      end = scanBlockComment(code, i)
    } else if (isQuoteChar(ch)) {
      const scanned = scanStringToken(code, i, options.isJson)
      kind = scanned.kind
      end = scanned.end
    } else if (isNumberStart(ch, next)) {
      kind = 'number'
      end = scanNumber(code, i)
    } else if (isIdentStart(ch)) {
      const scanned = scanIdentifierToken(code, i, options.isJson)
      kind = scanned.kind
      end = scanned.end
    } else if (isOperatorChar(ch)) {
      kind = 'operator'
      end = scanOperator(code, i)
    } else {
      end = scanPlain(code, i)
    }

    pushToken(tokens, kind, code.slice(i, end))
    i = end
  }

  return tokens
}

export const ANDROID_MAX_STYLED_SPANS_PER_CHUNK = 96
export const ANDROID_MAX_LINES_PER_CHUNK = 32

/**
 * Partition syntax-highlighted tokens along newline boundaries into bounded
 * chunks so Android Fabric builds small Spannables instead of one large O(S^2)
 * SpannableStringBuilder. Joining each chunk's concatenated text with `\n`
 * reproduces the exact input code.
 */
export function partitionHighlightedCodeTokens(
  tokens: readonly SyntaxToken[],
  maxStyledSpans = ANDROID_MAX_STYLED_SPANS_PER_CHUNK,
  maxLines = ANDROID_MAX_LINES_PER_CHUNK,
): SyntaxToken[][] {
  const chunks: SyntaxToken[][] = []
  let current: SyntaxToken[] = []
  let plainBuffer = ''
  let styledInChunk = 0
  let linesInChunk = 0

  const flushPlain = () => {
    if (plainBuffer.length > 0) {
      current.push({ kind: 'plain', text: plainBuffer })
      plainBuffer = ''
    }
  }

  const finishChunk = () => {
    flushPlain()
    chunks.push(current)
    current = []
    styledInChunk = 0
    linesInChunk = 0
  }

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]!
    const parts = token.text.split('\n')
    for (let p = 0; p < parts.length; p += 1) {
      const part = parts[p]!
      if (part.length > 0) {
        if (token.kind === 'plain' || part.trim().length === 0) {
          plainBuffer += part
        } else {
          flushPlain()
          current.push({ kind: token.kind, text: part })
          styledInChunk += 1
        }
      }
      if (p < parts.length - 1) {
        linesInChunk += 1
        if (styledInChunk >= maxStyledSpans || linesInChunk >= maxLines) {
          finishChunk()
        } else {
          plainBuffer += '\n'
        }
      }
    }
  }
  if (current.length > 0 || plainBuffer.length > 0 || chunks.length === 0) {
    finishChunk()
  }
  return chunks
}
