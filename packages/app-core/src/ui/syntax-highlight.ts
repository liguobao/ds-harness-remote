import {
  DARK_NEUTRAL_SURFACE,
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

const themeSyntaxCache = new WeakMap<ThemeColors, { light: SyntaxPalette; dark: SyntaxPalette }>()

/** Derives a code-block syntax palette anchored to the active theme palette and target scheme. */
export function syntaxPaletteForTheme(
  colors: ThemeColors,
  codeScheme: ColorScheme,
  paletteId?: ThemePaletteId,
): SyntaxPalette {
  const effectiveColors = paletteId !== undefined ? buildThemeFromPalette(paletteId, codeScheme) : colors
  let cached = themeSyntaxCache.get(effectiveColors)
  if (cached === undefined) {
    cached = {
      light: {
        ...LIGHT_CODE_PALETTE,
        background: effectiveColors.codeSurface ?? effectiveColors.background,
        headerBackground: effectiveColors.codeHeader ?? effectiveColors.surfaceMuted ?? effectiveColors.surfaceStrong,
        border: effectiveColors.separator,
        headerText: effectiveColors.muted,
        plain: effectiveColors.ink,
        function: effectiveColors.ink,
        operator: effectiveColors.ink,
      },
      dark: {
        ...DARK_CODE_PALETTE,
        background: effectiveColors.codeSurface ?? effectiveColors.background,
        headerBackground: effectiveColors.codeHeader ?? effectiveColors.surface,
        border: effectiveColors.separator,
        headerText: effectiveColors.muted,
        plain: effectiveColors.ink,
        function: effectiveColors.ink,
        operator: effectiveColors.ink,
      },
    }
    themeSyntaxCache.set(effectiveColors, cached)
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

function isIdentStart(ch: number): boolean {
  return (ch >= 65 && ch <= 90) || (ch >= 97 && ch <= 122) || ch === 95 || ch === 36
}

function isIdentPart(ch: number): boolean {
  return isIdentStart(ch) || (ch >= 48 && ch <= 57)
}

function isDigit(ch: number): boolean {
  return ch >= 48 && ch <= 57
}

function isHexDigit(ch: number): boolean {
  return isDigit(ch) || (ch >= 65 && ch <= 70) || (ch >= 97 && ch <= 102) || ch === 95
}

function isWhitespace(ch: number): boolean {
  return ch === 32 || ch === 9 || ch === 10 || ch === 13
}

function isOperatorChar(ch: number): boolean {
  return ch === 61 || ch === 43 || ch === 45 || ch === 42 || ch === 47 || ch === 37
    || ch === 60 || ch === 62 || ch === 33 || ch === 38 || ch === 124 || ch === 94
    || ch === 126 || ch === 63 || ch === 58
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

function supportsHashComments(lang: string): boolean {
  return lang === 'py' || lang === 'python' || lang === 'sh' || lang === 'bash'
    || lang === 'zsh' || lang === 'shell' || lang === 'yaml' || lang === 'yml'
    || lang === 'toml' || lang === 'ruby' || lang === 'rb' || lang === 'dockerfile'
    || lang === 'makefile' || lang === 'ini' || lang === 'env'
}

/**
 * Single-pass linear tokenizer for code blocks.
 * Guaranteed O(n) with no regex backtracking; falls back to plain text on huge blocks.
 */
export function highlightCode(code: string, language?: string): SyntaxToken[] {
  if (!code) return []
  if (code.length > MAX_HIGHLIGHT_CHARS) return [{ kind: 'plain', text: code }]
  let lines = 1
  for (let i = 0; i < code.length; i += 1) {
    if (code.charCodeAt(i) === 10 && ++lines > MAX_HIGHLIGHT_LINES) {
      return [{ kind: 'plain', text: code }]
    }
  }

  const lang = normalizeLang(language)
  const isJson = lang === 'json' || lang === 'jsonc' || lang === 'json5'
  const allowHashComment = supportsHashComments(lang) || lang === ''
  const allowSlashComment = !isJson || lang === 'jsonc' || lang === 'json5'
  const tokens: SyntaxToken[] = []
  const len = code.length
  let i = 0

  while (i < len) {
    const ch = code.charCodeAt(i)
    const next = i + 1 < len ? code.charCodeAt(i + 1) : 0

    // Line comments: // ... or -- ... (SQL) or # ...
    if ((allowSlashComment && ch === 47 && next === 47)
      || ((lang === 'sql' || lang === 'lua' || lang === 'haskell') && ch === 45 && next === 45)
      || (allowHashComment && ch === 35)) {
      let end = i + 1
      while (end < len && code.charCodeAt(end) !== 10) end += 1
      pushToken(tokens, 'comment', code.slice(i, end))
      i = end
      continue
    }

    // Block comments: /* ... */
    if (allowSlashComment && ch === 47 && next === 42) {
      let end = i + 2
      while (end + 1 < len && !(code.charCodeAt(end) === 42 && code.charCodeAt(end + 1) === 47)) {
        end += 1
      }
      end = end + 1 < len ? end + 2 : len
      pushToken(tokens, 'comment', code.slice(i, end))
      i = end
      continue
    }

    // Strings: ', ", `
    if (ch === 34 || ch === 39 || ch === 96) {
      const quote = ch
      let end = i + 1
      while (end < len) {
        const c = code.charCodeAt(end)
        if (c === 92) {
          end += 2
          continue
        }
        if (c === quote) {
          end += 1
          break
        }
        if (c === 10 && quote !== 96) {
          break
        }
        end += 1
      }
      const raw = code.slice(i, end)
      // Check if JSON / object property key followed by ':'
      let k = end
      while (k < len && (code.charCodeAt(k) === 32 || code.charCodeAt(k) === 9)) k += 1
      const isKey = isJson && code.charCodeAt(k) === 58
      pushToken(tokens, isKey ? 'property' : 'string', raw)
      i = end
      continue
    }

    // Numbers (only at token boundaries)
    if (isDigit(ch) || (ch === 46 && isDigit(next))) {
      let end = i
      if (ch === 48 && (next === 120 || next === 88 || next === 98 || next === 66 || next === 111 || next === 79)) {
        end += 2
        while (end < len && isHexDigit(code.charCodeAt(end))) end += 1
      } else {
        while (end < len && (isDigit(code.charCodeAt(end)) || code.charCodeAt(end) === 95)) end += 1
        if (end < len && code.charCodeAt(end) === 46 && end + 1 < len && isDigit(code.charCodeAt(end + 1))) {
          end += 1
          while (end < len && (isDigit(code.charCodeAt(end)) || code.charCodeAt(end) === 95)) end += 1
        }
        if (end < len && (code.charCodeAt(end) === 101 || code.charCodeAt(end) === 69)) {
          let exp = end + 1
          if (exp < len && (code.charCodeAt(exp) === 43 || code.charCodeAt(exp) === 45)) exp += 1
          if (exp < len && isDigit(code.charCodeAt(exp))) {
            end = exp
            while (end < len && isDigit(code.charCodeAt(end))) end += 1
          }
        }
      }
      pushToken(tokens, 'number', code.slice(i, end))
      i = end
      continue
    }

    // Identifiers, keywords, types, functions, properties
    if (isIdentStart(ch)) {
      let end = i + 1
      while (end < len && isIdentPart(code.charCodeAt(end))) end += 1
      const word = code.slice(i, end)

      let lookahead = end
      while (lookahead < len && (code.charCodeAt(lookahead) === 32 || code.charCodeAt(lookahead) === 9)) {
        lookahead += 1
      }
      const nextNonWs = lookahead < len ? code.charCodeAt(lookahead) : 0
      const prevChar = i > 0 ? code.charCodeAt(i - 1) : 0

      if (LITERAL_CONSTANTS.has(word)) {
        pushToken(tokens, 'number', word)
      } else if (COMMON_KEYWORDS.has(word)) {
        pushToken(tokens, 'keyword', word)
      } else if (BUILTIN_TYPES.has(word) || (ch >= 65 && ch <= 90 && word.length > 1 && word !== word.toUpperCase())) {
        pushToken(tokens, 'type', word)
      } else if (nextNonWs === 40) {
        // Followed by '(' -> function call or declaration
        pushToken(tokens, 'function', word)
      } else if (prevChar === 46 || (nextNonWs === 58 && !isJson)) {
        // Preceded by '.' or followed by ':' -> property / key
        pushToken(tokens, 'property', word)
      } else {
        pushToken(tokens, 'plain', word)
      }
      i = end
      continue
    }

    // Operators
    if (isOperatorChar(ch)) {
      let end = i + 1
      while (end < len && isOperatorChar(code.charCodeAt(end)) && end - i < 3) end += 1
      pushToken(tokens, 'operator', code.slice(i, end))
      i = end
      continue
    }

    // Whitespace or punctuation
    let end = i + 1
    if (isWhitespace(ch)) {
      while (end < len && isWhitespace(code.charCodeAt(end))) end += 1
    }
    pushToken(tokens, 'plain', code.slice(i, end))
    i = end
  }

  return tokens
}

export const ANDROID_MAX_STYLED_SPANS_PER_CHUNK = 16
export const ANDROID_MAX_LINES_PER_CHUNK = 4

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
