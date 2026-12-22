import type { ClientReact } from '../client/types.js'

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

export type SyntaxToken = {
  kind: SyntaxTokenKind
  text: string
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
  'SELECT', 'FROM', 'WHERE', 'JOIN', 'LEFT', 'RIGHT', 'INNER', 'ON', 'GROUP',
  'BY', 'ORDER', 'LIMIT', 'INSERT', 'INTO', 'VALUES', 'UPDATE', 'SET', 'DELETE',
  'CREATE', 'TABLE', 'ALTER', 'DROP', 'AS', 'AND', 'OR', 'NOT', 'NULL', 'DISTINCT',
  'echo', 'local', 'fi', 'then', 'done', 'esac', 'cd', 'grep', 'git',
])

const LITERAL_CONSTANTS = new Set([
  'true', 'false', 'null', 'undefined', 'nil', 'None', 'True', 'False', 'NaN', 'Infinity',
])

const BUILTIN_TYPES = new Set([
  'string', 'number', 'boolean', 'unknown', 'never', 'any', 'object', 'symbol', 'bigint',
  'int', 'float', 'double', 'char', 'bool', 'str', 'bytes', 'list', 'dict', 'set', 'tuple',
  'u8', 'u16', 'u32', 'u64', 'usize', 'i8', 'i16', 'i32', 'i64', 'isize', 'f32', 'f64',
  'Promise', 'Array', 'Record', 'Map', 'Set', 'Error', 'Date', 'RegExp', 'Uint8Array',
])

const SUPPORTED_LANGS = new Set([
  'js', 'jsx', 'mjs', 'cjs', 'javascript', 'ts', 'tsx', 'mts', 'cts', 'typescript',
  'py', 'python', 'go', 'golang', 'rs', 'rust', 'sh', 'bash', 'zsh', 'shell', 'fish',
  'json', 'jsonc', 'json5', 'yaml', 'yml', 'toml', 'ini', 'env',
  'css', 'scss', 'less', 'html', 'htm', 'xml', 'svg', 'sql',
  'c', 'h', 'cc', 'cpp', 'cxx', 'hpp', 'java', 'kt', 'kotlin', 'swift',
  'rb', 'ruby', 'php', 'lua', 'r', 'md', 'markdown', 'graphql', 'gql', 'prisma',
])

const EXT_TO_LANG: Readonly<Record<string, string>> = {
  ts: 'ts', tsx: 'tsx', mts: 'ts', cts: 'ts',
  js: 'js', jsx: 'jsx', mjs: 'js', cjs: 'js',
  py: 'python', pyi: 'python',
  go: 'go', rs: 'rust',
  sh: 'bash', bash: 'bash', zsh: 'zsh', fish: 'sh',
  json: 'json', jsonc: 'jsonc', json5: 'json5',
  yml: 'yaml', yaml: 'yaml', toml: 'toml', ini: 'ini', env: 'env',
  css: 'css', scss: 'scss', less: 'less',
  html: 'html', htm: 'html', xml: 'xml', svg: 'svg',
  sql: 'sql', c: 'c', h: 'c', cc: 'cpp', cpp: 'cpp', cxx: 'cpp', hpp: 'cpp',
  java: 'java', kt: 'kotlin', swift: 'swift', rb: 'ruby', php: 'php', lua: 'lua', r: 'r',
  md: 'markdown', graphql: 'graphql', gql: 'graphql', prisma: 'prisma',
}

function normalizeLang(raw?: string): string {
  if (!raw) return ''
  const first = raw.trim().toLowerCase().split(/\s+/)[0] ?? ''
  return first.replace(/^\./, '')
}

/** Infer a syntax highlighter language tag from a workspace file path. */
export function inferLangFromPath(path: string): string | undefined {
  const base = path.split('/').at(-1)?.toLowerCase() ?? ''
  if (!base) return undefined
  if (base === 'dockerfile' || base.startsWith('dockerfile.')) return 'bash'
  if (base === 'makefile' || base === 'cmakelists.txt') return 'sh'
  if (base.startsWith('.env')) return 'env'
  const dot = base.lastIndexOf('.')
  if (dot < 0 || dot === base.length - 1) return undefined
  return EXT_TO_LANG[base.slice(dot + 1)]
}

function isIdentStart(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95 || code === 36
}

function isIdentPart(code: number): boolean {
  return isIdentStart(code) || (code >= 48 && code <= 57)
}

function isDigit(code: number): boolean {
  return code >= 48 && code <= 57
}

function pushToken(line: SyntaxToken[], kind: SyntaxTokenKind, text: string): void {
  if (!text) return
  const prev = line.at(-1)
  if (prev && prev.kind === kind) prev.text += text
  else line.push({ kind, text })
}

function isHashCommentLang(lang: string): boolean {
  return lang === 'py' || lang === 'python' || lang === 'sh' || lang === 'bash' || lang === 'zsh'
    || lang === 'shell' || lang === 'fish' || lang === 'yaml' || lang === 'yml' || lang === 'toml'
    || lang === 'ini' || lang === 'env' || lang === 'rb' || lang === 'ruby' || lang === 'r'
    || lang === 'graphql' || lang === 'gql'
}

function isSlashCommentLang(lang: string): boolean {
  return !isHashCommentLang(lang) && lang !== 'sql' && lang !== 'html' && lang !== 'htm'
    && lang !== 'xml' && lang !== 'svg' && lang !== 'lua' && lang !== 'md' && lang !== 'markdown'
    && lang !== 'json'
}

function isDashCommentLang(lang: string): boolean {
  return lang === 'sql' || lang === 'lua'
}

function isXmlLike(lang: string): boolean {
  return lang === 'html' || lang === 'htm' || lang === 'xml' || lang === 'svg'
}

/**
 * Zero-dependency, VM-safe character-code tokenizer for code blocks and file viewer.
 * Returns `undefined` when exceeding character/line bounds or for plain/unsupported text.
 */
export function tokenizeCode(code: string, rawLang?: string): SyntaxToken[][] | undefined {
  const lang = normalizeLang(rawLang)
  if (!lang || !SUPPORTED_LANGS.has(lang)) return undefined
  if (!code || code.length > MAX_HIGHLIGHT_CHARS) return undefined
  const rawLines = code.split('\n')
  const effectiveLineCount = code.endsWith('\n') ? rawLines.length - 1 : rawLines.length
  if (effectiveLineCount > MAX_HIGHLIGHT_LINES) return undefined

  const allowHash = isHashCommentLang(lang)
  const allowSlash = isSlashCommentLang(lang)
  const allowDash = isDashCommentLang(lang)
  const allowXml = isXmlLike(lang)
  const isJson = lang === 'json' || lang === 'jsonc' || lang === 'json5'
  const isYaml = lang === 'yaml' || lang === 'yml' || lang === 'toml' || lang === 'ini' || lang === 'env'
  const isMd = lang === 'md' || lang === 'markdown'

  const result: SyntaxToken[][] = []
  let inBlockComment = false
  let inHtmlComment = false

  for (const line of rawLines) {
    const tokens: SyntaxToken[] = []
    let i = 0
    const n = line.length

    if (isMd) {
      if (/^#{1,6}\s/.test(line)) {
        pushToken(tokens, 'keyword', line)
        result.push(tokens)
        continue
      }
      if (/^\s*```/.test(line)) {
        pushToken(tokens, 'comment', line)
        result.push(tokens)
        continue
      }
      pushToken(tokens, 'plain', line)
      result.push(tokens)
      continue
    }

    while (i < n) {
      if (inBlockComment) {
        const end = line.indexOf('*/', i)
        if (end < 0) {
          pushToken(tokens, 'comment', line.slice(i))
          i = n
        } else {
          pushToken(tokens, 'comment', line.slice(i, end + 2))
          i = end + 2
          inBlockComment = false
        }
        continue
      }
      if (inHtmlComment) {
        const end = line.indexOf('-->', i)
        if (end < 0) {
          pushToken(tokens, 'comment', line.slice(i))
          i = n
        } else {
          pushToken(tokens, 'comment', line.slice(i, end + 3))
          i = end + 3
          inHtmlComment = false
        }
        continue
      }

      const ch = line.charCodeAt(i)

      // Comments
      if (allowXml && line.startsWith('<!--', i)) {
        const end = line.indexOf('-->', i + 4)
        if (end < 0) {
          pushToken(tokens, 'comment', line.slice(i))
          inHtmlComment = true
          i = n
        } else {
          pushToken(tokens, 'comment', line.slice(i, end + 3))
          i = end + 3
        }
        continue
      }
      if (allowSlash && ch === 47 && line.charCodeAt(i + 1) === 47) {
        pushToken(tokens, 'comment', line.slice(i))
        break
      }
      if (allowSlash && ch === 47 && line.charCodeAt(i + 1) === 42) {
        const end = line.indexOf('*/', i + 2)
        if (end < 0) {
          pushToken(tokens, 'comment', line.slice(i))
          inBlockComment = true
          break
        }
        pushToken(tokens, 'comment', line.slice(i, end + 2))
        i = end + 2
        continue
      }
      if (allowHash && ch === 35 && (i === 0 || line.charCodeAt(i - 1) <= 32)) {
        pushToken(tokens, 'comment', line.slice(i))
        break
      }
      if (allowDash && ch === 45 && line.charCodeAt(i + 1) === 45) {
        pushToken(tokens, 'comment', line.slice(i))
        break
      }

      // Strings
      if (ch === 34 || ch === 39 || ch === 96) {
        let j = i + 1
        while (j < n) {
          const cur = line.charCodeAt(j)
          if (cur === 92) { j += 2; continue }
          if (cur === ch) { j += 1; break }
          j += 1
        }
        const text = line.slice(i, Math.min(j, n))
        let k = Math.min(j, n)
        while (k < n && (line.charCodeAt(k) === 32 || line.charCodeAt(k) === 9)) k += 1
        const isProp = (isJson || isYaml) && line.charCodeAt(k) === 58
        pushToken(tokens, isProp ? 'property' : 'string', text)
        i = Math.min(j, n)
        continue
      }

      // Numbers
      if (isDigit(ch) && (i === 0 || !isIdentPart(line.charCodeAt(i - 1)))) {
        let j = i + 1
        const nextCode = line.charCodeAt(j)
        const isHex = ch === 48 && (nextCode === 120 || nextCode === 88)
        if (isHex || (ch === 48 && (nextCode === 98 || nextCode === 66 || nextCode === 111 || nextCode === 79))) {
          j += 1
        }
        while (j < n) {
          const c = line.charCodeAt(j)
          if (isDigit(c) || (isHex && ((c >= 65 && c <= 70) || (c >= 97 && c <= 102))) || c === 46 || c === 95) j += 1
          else break
        }
        pushToken(tokens, 'number', line.slice(i, j))
        i = j
        continue
      }

      // Identifiers / keywords / types / properties / functions
      if (isIdentStart(ch)) {
        let j = i + 1
        while (j < n && isIdentPart(line.charCodeAt(j))) j += 1
        const word = line.slice(i, j)
        let k = j
        while (k < n && (line.charCodeAt(k) === 32 || line.charCodeAt(k) === 9)) k += 1
        const nextCh = line.charCodeAt(k)
        let kind: SyntaxTokenKind = 'plain'
        if (COMMON_KEYWORDS.has(word) || (lang === 'sql' && COMMON_KEYWORDS.has(word.toUpperCase()))) {
          kind = 'keyword'
        } else if (LITERAL_CONSTANTS.has(word)) {
          kind = 'number'
        } else if (BUILTIN_TYPES.has(word)) {
          kind = 'type'
        } else if ((isYaml || lang === 'css' || lang === 'scss' || lang === 'less') && (nextCh === 58 || nextCh === 61)) {
          kind = 'property'
        } else if (nextCh === 40 && !isJson && !isYaml) {
          kind = 'function'
        } else if (ch >= 65 && ch <= 90 && word.length > 1 && !/^[A-Z0-9_]+$/.test(word)) {
          kind = 'type'
        } else if (allowXml && i > 0 && (line.charCodeAt(i - 1) === 60 || (line.charCodeAt(i - 1) === 47 && i > 1 && line.charCodeAt(i - 2) === 60))) {
          kind = 'keyword'
        }
        pushToken(tokens, kind, word)
        i = j
        continue
      }

      // XML tags / punctuation
      if (ch === 32 || ch === 9 || ch === 13) {
        let j = i + 1
        while (j < n && (line.charCodeAt(j) === 32 || line.charCodeAt(j) === 9)) j += 1
        pushToken(tokens, 'plain', line.slice(i, j))
        i = j
        continue
      }

      pushToken(tokens, 'operator', line[i]!)
      i += 1
    }

    result.push(tokens)
  }

  return result
}

const TOKEN_CLASS: Readonly<Record<SyntaxTokenKind, string>> = {
  comment: 'agTok isComment',
  string: 'agTok isString',
  keyword: 'agTok isKeyword',
  number: 'agTok isNumber',
  type: 'agTok isType',
  function: 'agTok isFunction',
  property: 'agTok isProperty',
  operator: 'agTok isOperator',
  plain: '',
}

/** Render syntax-highlighted code lines using pure `React.createElement` (no HTML injection). */
export function renderHighlightedCode(
  React: ClientReact,
  code: string,
  lang: string | undefined,
  keyPrefix: string,
): unknown[] | undefined {
  const lines = tokenizeCode(code, lang)
  if (!lines) return undefined
  const h = React.createElement
  const out: unknown[] = []
  for (let lIdx = 0; lIdx < lines.length; lIdx++) {
    const lineTokens = lines[lIdx]!
    for (let tIdx = 0; tIdx < lineTokens.length; tIdx++) {
      const tok = lineTokens[tIdx]!
      const cls = TOKEN_CLASS[tok.kind]
      if (!cls) out.push(tok.text)
      else out.push(h('span', { key: `${keyPrefix}-${lIdx}-${tIdx}`, className: cls }, tok.text))
    }
    if (lIdx < lines.length - 1) out.push('\n')
  }
  return out
}

/** Render 1-based line-numbered code rows (with optional syntax highlighting) via pure `React.createElement`. */
export function renderHighlightedLines(
  React: ClientReact,
  code: string,
  lang: string | undefined,
  startLine: number,
  keyPrefix: string,
): unknown[] {
  const h = React.createElement
  const tokenized = tokenizeCode(code, lang)
  const rawLines = code.endsWith('\n') ? code.slice(0, -1).split('\n') : code.split('\n')
  return rawLines.map((rawLine, lIdx) => {
    const lineTokens = tokenized?.[lIdx]
    const body = lineTokens
      ? lineTokens.map((tok, tIdx) => {
        const cls = TOKEN_CLASS[tok.kind]
        return cls ? h('span', { key: `${keyPrefix}-${lIdx}-${tIdx}`, className: cls }, tok.text) : tok.text
      })
      : [rawLine || ' ']
    return h('div', { key: `${keyPrefix}-ln-${lIdx}`, className: 'agFileLine' },
      h('span', { className: 'agFileLineNum', 'aria-hidden': 'true' }, String(startLine + lIdx)),
      h('span', { className: 'agFileLineCode' }, ...(body.length > 0 ? body : [' '])))
  })
}
