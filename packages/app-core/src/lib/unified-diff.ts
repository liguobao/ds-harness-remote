export type DiffLineKind = 'add' | 'del' | 'context' | 'meta'

export interface ParsedDiffLine {
  kind: DiffLineKind
  content: string
  oldLine?: number
  newLine?: number
}

export interface ParsedDiffHunk {
  header: string
  oldStart: number
  oldCount: number
  newStart: number
  newCount: number
  context?: string
  lines: ParsedDiffLine[]
}

export interface ParsedDiffFile {
  path: string
  oldPath?: string
  newPath?: string
  isBinary: boolean
  isNew: boolean
  isDeleted: boolean
  isRenamed: boolean
  additions: number
  deletions: number
  hunks: ParsedDiffHunk[]
}

export interface DiffLineRange {
  start: number
  end: number
}

export interface DiffLineAnchor {
  readonly side: 'new' | 'old' | 'both'
  readonly oldRange?: DiffLineRange
  readonly newRange?: DiffLineRange
  readonly displayRange: DiffLineRange
}

export interface DiffReviewComment {
  readonly id: string
  readonly path: string
  readonly turnId?: string
  readonly turnLabel?: string
  readonly hunkHeader: string
  readonly hunkSnippet: string
  readonly anchor: DiffLineAnchor
  readonly body: string
  readonly createdAt: number
}

const HUNK_HEADER_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/
const COMBINED_HUNK_HEADER_RE = /^(@{3,}) ((?:-\d+(?:,\d+)? )+)\+(\d+)(?:,(\d+))? \1(.*)$/
const BINARY_FILES_RE = /^Binary files (.+) and (.+) differ$/

function readQuotedToken(raw: string, start: number): { token: string; nextIndex: number } | undefined {
  if (raw[start] !== '"') return undefined
  let index = start + 1
  while (index < raw.length) {
    const ch = raw[index]
    if (ch === '\\') {
      index += 2
      continue
    }
    if (ch === '"') {
      return { token: raw.slice(start, index + 1), nextIndex: index + 1 }
    }
    index += 1
  }
  return undefined
}

function unquoteGitPath(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed
      .slice(1, -1)
      .replace(/\\(["\\tnr])/g, (_, ch: string) => {
        if (ch === 't') return '\t'
        if (ch === 'n') return '\n'
        if (ch === 'r') return '\r'
        return ch
      })
  }
  return trimmed
}

function stripDiffPrefix(raw: string, prefix: 'a/' | 'b/'): string | undefined {
  const unquoted = unquoteGitPath(raw)
  if (unquoted === '/dev/null') return undefined
  if (unquoted.startsWith(prefix)) return unquoted.slice(prefix.length)
  if (unquoted.startsWith('a/') || unquoted.startsWith('b/')) return unquoted.slice(2)
  return unquoted
}

function parseDiffGitLine(line: string): { oldPath?: string; newPath?: string } {
  const rest = line.slice('diff --git '.length)
  if (rest.startsWith('"')) {
    const first = readQuotedToken(rest, 0)
    if (first !== undefined && rest[first.nextIndex] === ' ') {
      const secondRaw = rest.slice(first.nextIndex + 1)
      return {
        oldPath: stripDiffPrefix(first.token, 'a/'),
        newPath: stripDiffPrefix(secondRaw, 'b/'),
      }
    }
  }
  if (rest.endsWith('"')) {
    let searchFrom = rest.length - 1
    while (searchFrom > 0) {
      const split = rest.lastIndexOf(' "b/', searchFrom)
      if (split < 0) break
      const second = readQuotedToken(rest, split + 1)
      if (second !== undefined && second.nextIndex === rest.length) {
        return {
          oldPath: stripDiffPrefix(rest.slice(0, split), 'a/'),
          newPath: stripDiffPrefix(second.token, 'b/'),
        }
      }
      searchFrom = split - 1
    }
  }
  if (rest.startsWith('a/') && (rest.length - 1) % 2 === 0) {
    const half = (rest.length - 1) / 2
    if (rest[half] === ' ' && rest.slice(half + 1, half + 3) === 'b/' && rest.slice(2, half) === rest.slice(half + 3)) {
      const same = rest.slice(2, half)
      return { oldPath: same, newPath: same }
    }
  }
  const plain = /^a\/(.+?) b\/(.+)$/.exec(rest)
  if (plain !== null && plain[1] !== undefined && plain[2] !== undefined) {
    return { oldPath: plain[1], newPath: plain[2] }
  }
  return {}
}

function parseHeaderPath(line: string, marker: '--- ' | '+++ '): { path?: string; isDevNull: boolean } {
  let rest = line.slice(marker.length)
  if (rest.startsWith('"')) {
    const quoted = readQuotedToken(rest, 0)
    if (quoted !== undefined) {
      const unquoted = unquoteGitPath(quoted.token)
      if (unquoted === '/dev/null') return { path: undefined, isDevNull: true }
      const prefix = marker === '--- ' ? 'a/' : 'b/'
      return { path: stripDiffPrefix(unquoted, prefix), isDevNull: false }
    }
  }
  const tabIndex = rest.indexOf('\t')
  if (tabIndex >= 0) rest = rest.slice(0, tabIndex)
  const unquoted = unquoteGitPath(rest)
  if (unquoted === '/dev/null') {
    return { path: undefined, isDevNull: true }
  }
  const prefix = marker === '--- ' ? 'a/' : 'b/'
  return { path: stripDiffPrefix(unquoted, prefix), isDevNull: false }
}

function createFileRecord(oldPath?: string, newPath?: string): ParsedDiffFile {
  const path = newPath ?? oldPath ?? ''
  return {
    path,
    ...(oldPath === undefined ? {} : { oldPath }),
    ...(newPath === undefined ? {} : { newPath }),
    isBinary: false,
    isNew: false,
    isDeleted: false,
    isRenamed: oldPath !== undefined && newPath !== undefined && oldPath !== newPath,
    additions: 0,
    deletions: 0,
    hunks: [],
  }
}

interface DiffParserState {
  files: ParsedDiffFile[]
  currentFile: ParsedDiffFile | undefined
  currentHunk: ParsedDiffHunk | undefined
  combinedPrefixWidth: number
  sawPlusHeader: boolean
  inBinaryPatch: boolean
  curOldLine: number
  curNewLine: number
  remOld: number
  remNew: number
}

function createDiffParserState(): DiffParserState {
  return {
    files: [],
    currentFile: undefined,
    currentHunk: undefined,
    combinedPrefixWidth: 0,
    sawPlusHeader: false,
    inBinaryPatch: false,
    curOldLine: 0,
    curNewLine: 0,
    remOld: 0,
    remNew: 0,
  }
}

function startFile(state: DiffParserState, oldPath?: string, newPath?: string): ParsedDiffFile {
  const next = createFileRecord(oldPath, newPath)
  state.files.push(next)
  state.currentFile = next
  state.currentHunk = undefined
  state.combinedPrefixWidth = 0
  state.sawPlusHeader = false
  state.inBinaryPatch = false
  state.remOld = 0
  state.remNew = 0
  return next
}

function syncFileMeta(file: ParsedDiffFile): void {
  file.path = file.newPath ?? file.oldPath ?? file.path
  file.isRenamed = file.isRenamed || (
    !file.isNew
    && !file.isDeleted
    && file.oldPath !== undefined
    && file.newPath !== undefined
    && file.oldPath !== file.newPath
  )
}

function beginHunk(
  state: DiffParserState,
  header: string,
  oldStart: number,
  oldCount: number,
  newStart: number,
  newCount: number,
  rawContext: string,
  combinedPrefixWidth: number,
): void {
  const file = state.currentFile ?? startFile(state)
  const hunk: ParsedDiffHunk = {
    header,
    oldStart,
    oldCount,
    newStart,
    newCount,
    ...(rawContext.length > 0 ? { context: rawContext } : {}),
    lines: [],
  }
  file.hunks.push(hunk)
  state.currentHunk = hunk
  state.combinedPrefixWidth = combinedPrefixWidth
  state.inBinaryPatch = false
  state.curOldLine = oldStart
  state.curNewLine = newStart
  state.remOld = oldCount
  state.remNew = newCount
}

function tryStartHunk(state: DiffParserState, line: string): boolean {
  const hunkMatch = HUNK_HEADER_RE.exec(line)
  if (hunkMatch !== null && hunkMatch[1] !== undefined && hunkMatch[3] !== undefined) {
    const oldStart = Number.parseInt(hunkMatch[1], 10)
    const oldCount = hunkMatch[2] === undefined ? 1 : Number.parseInt(hunkMatch[2], 10)
    const newStart = Number.parseInt(hunkMatch[3], 10)
    const newCount = hunkMatch[4] === undefined ? 1 : Number.parseInt(hunkMatch[4], 10)
    const rawContext = (hunkMatch[5] ?? '').trim()
    beginHunk(state, line, oldStart, oldCount, newStart, newCount, rawContext, 0)
    return true
  }

  const combinedMatch = COMBINED_HUNK_HEADER_RE.exec(line)
  if (
    combinedMatch !== null
    && combinedMatch[1] !== undefined
    && combinedMatch[2] !== undefined
    && combinedMatch[3] !== undefined
  ) {
    const firstOldMatch = /^-(\d+)(?:,(\d+))?/.exec(combinedMatch[2])
    const oldStart = firstOldMatch?.[1] !== undefined ? Number.parseInt(firstOldMatch[1], 10) : 0
    const oldCount = firstOldMatch?.[2] !== undefined ? Number.parseInt(firstOldMatch[2], 10) : (oldStart > 0 ? 1 : 0)
    const newStart = Number.parseInt(combinedMatch[3], 10)
    const newCount = combinedMatch[4] === undefined ? 1 : Number.parseInt(combinedMatch[4], 10)
    const rawContext = (combinedMatch[5] ?? '').trim()
    beginHunk(state, line, oldStart, oldCount, newStart, newCount, rawContext, combinedMatch[1].length - 1)
    return true
  }

  return false
}

function isHunkBoundaryLine(state: DiffParserState, line: string): boolean {
  const exhausted = state.combinedPrefixWidth > 0
    ? state.remNew === 0
    : state.remOld === 0 && state.remNew === 0
  if (!exhausted) return false
  return line.startsWith('--- ')
    || line.startsWith('+++ ')
    || BINARY_FILES_RE.test(line)
    || line === 'GIT binary patch'
}

function consumeCombinedHunkLine(state: DiffParserState, line: string): boolean {
  const { currentHunk, currentFile, combinedPrefixWidth } = state
  if (currentHunk === undefined || currentFile === undefined) return false

  if (line.startsWith('\\')) {
    currentHunk.lines.push({ kind: 'meta', content: line })
    return true
  }
  if (line === '' && state.remNew > 0) {
    currentHunk.lines.push({
      kind: 'context',
      content: '',
      oldLine: state.curOldLine,
      newLine: state.curNewLine,
    })
    state.curOldLine += 1
    state.curNewLine += 1
    state.remNew = Math.max(0, state.remNew - 1)
    return true
  }
  if (line.length < combinedPrefixWidth) return false

  const prefix = line.slice(0, combinedPrefixWidth)
  if (!/^[ +-]+$/.test(prefix)) return false

  const content = line.slice(combinedPrefixWidth)
  if (prefix.includes('+')) {
    currentHunk.lines.push({
      kind: 'add',
      content,
      newLine: state.curNewLine,
    })
    state.curNewLine += 1
    state.remNew = Math.max(0, state.remNew - 1)
    currentFile.additions += 1
    return true
  }
  if (prefix.includes('-')) {
    const parentOld = prefix[0] === '-' ? state.curOldLine : undefined
    if (prefix[0] === '-') state.curOldLine += 1
    currentHunk.lines.push({
      kind: 'del',
      content,
      ...(parentOld === undefined ? {} : { oldLine: parentOld }),
    })
    currentFile.deletions += 1
    return true
  }
  currentHunk.lines.push({
    kind: 'context',
    content,
    oldLine: state.curOldLine,
    newLine: state.curNewLine,
  })
  state.curOldLine += 1
  state.curNewLine += 1
  state.remNew = Math.max(0, state.remNew - 1)
  return true
}

function consumeStandardHunkLine(state: DiffParserState, line: string): boolean {
  const { currentHunk, currentFile } = state
  if (currentHunk === undefined || currentFile === undefined) return false

  if (line.startsWith('+')) {
    currentHunk.lines.push({
      kind: 'add',
      content: line.slice(1),
      newLine: state.curNewLine,
    })
    state.curNewLine += 1
    state.remNew = Math.max(0, state.remNew - 1)
    currentFile.additions += 1
    return true
  }
  if (line.startsWith('-')) {
    currentHunk.lines.push({
      kind: 'del',
      content: line.slice(1),
      oldLine: state.curOldLine,
    })
    state.curOldLine += 1
    state.remOld = Math.max(0, state.remOld - 1)
    currentFile.deletions += 1
    return true
  }
  if (line.startsWith(' ')) {
    currentHunk.lines.push({
      kind: 'context',
      content: line.slice(1),
      oldLine: state.curOldLine,
      newLine: state.curNewLine,
    })
    state.curOldLine += 1
    state.curNewLine += 1
    state.remOld = Math.max(0, state.remOld - 1)
    state.remNew = Math.max(0, state.remNew - 1)
    return true
  }
  if (line.startsWith('\\')) {
    currentHunk.lines.push({
      kind: 'meta',
      content: line,
    })
    return true
  }
  if (line === '' && (state.remOld > 0 || state.remNew > 0)) {
    currentHunk.lines.push({
      kind: 'context',
      content: '',
      oldLine: state.curOldLine,
      newLine: state.curNewLine,
    })
    state.curOldLine += 1
    state.curNewLine += 1
    state.remOld = Math.max(0, state.remOld - 1)
    state.remNew = Math.max(0, state.remNew - 1)
    return true
  }
  return false
}

function tryConsumeHunkLine(state: DiffParserState, line: string): boolean {
  if (state.currentHunk === undefined || state.currentFile === undefined) return false
  if (!isHunkBoundaryLine(state, line)) {
    const consumed = state.combinedPrefixWidth >= 2
      ? consumeCombinedHunkLine(state, line)
      : consumeStandardHunkLine(state, line)
    if (consumed) return true
  }
  state.currentHunk = undefined
  state.combinedPrefixWidth = 0
  return false
}

function applyFileMetadataLine(state: DiffParserState, line: string): void {
  if (line.startsWith('--- ')) {
    const parsed = parseHeaderPath(line, '--- ')
    const current = state.currentFile
    const file = current === undefined || current.hunks.length > 0 || state.sawPlusHeader || current.isBinary
      ? startFile(state)
      : current
    state.inBinaryPatch = false
    if (parsed.isDevNull) {
      file.isNew = true
      delete file.oldPath
    } else if (parsed.path !== undefined) {
      file.oldPath = parsed.path
    }
    syncFileMeta(file)
    return
  }

  const binaryMatch = BINARY_FILES_RE.exec(line)
  if (binaryMatch !== null && binaryMatch[1] !== undefined && binaryMatch[2] !== undefined) {
    const oldPath = stripDiffPrefix(binaryMatch[1], 'a/')
    const newPath = stripDiffPrefix(binaryMatch[2], 'b/')
    const current = state.currentFile
    const file = current === undefined || current.isBinary || current.hunks.length > 0 || state.sawPlusHeader
      ? startFile(state, oldPath, newPath)
      : current
    state.inBinaryPatch = false
    if (oldPath === undefined) file.isNew = true
    else if (file.oldPath === undefined) file.oldPath = oldPath
    if (newPath === undefined) file.isDeleted = true
    else if (file.newPath === undefined) file.newPath = newPath
    file.isBinary = true
    syncFileMeta(file)
    return
  }

  if (line === 'GIT binary patch') {
    const file = state.currentFile ?? startFile(state)
    file.isBinary = true
    state.inBinaryPatch = true
    return
  }

  if (state.inBinaryPatch) {
    return
  }

  if (line.startsWith('new file mode ')) {
    const file = state.currentFile ?? startFile(state)
    file.isNew = true
    return
  }

  if (line.startsWith('deleted file mode ')) {
    const file = state.currentFile ?? startFile(state)
    file.isDeleted = true
    return
  }

  if (line.startsWith('rename from ')) {
    const file = state.currentFile ?? startFile(state)
    file.oldPath = unquoteGitPath(line.slice('rename from '.length))
    file.isRenamed = true
    syncFileMeta(file)
    return
  }

  if (line.startsWith('rename to ')) {
    const file = state.currentFile ?? startFile(state)
    file.newPath = unquoteGitPath(line.slice('rename to '.length))
    file.isRenamed = true
    syncFileMeta(file)
    return
  }

  if (line.startsWith('+++ ')) {
    const parsed = parseHeaderPath(line, '+++ ')
    const file = state.currentFile ?? startFile(state)
    state.sawPlusHeader = true
    if (parsed.isDevNull) {
      file.isDeleted = true
      delete file.newPath
    } else if (parsed.path !== undefined) {
      file.newPath = parsed.path
    }
    syncFileMeta(file)
  }
}

/**
 * Parse a standard Git/unified diff into structured files, hunks, and numbered lines.
 * Tolerates multi-file diffs, renames, binary notices, no-newline markers, and truncated tails.
 */
export function parseUnifiedDiff(raw: string): ParsedDiffFile[] {
  if (raw.length === 0) return []
  const normalized = raw.replace(/\r\n/g, '\n')
  const rawLines = normalized.split('\n')
  if (normalized.endsWith('\n')) {
    rawLines.pop()
  }

  const state = createDiffParserState()

  for (const line of rawLines) {
    if (line.startsWith('diff --git ')) {
      const { oldPath, newPath } = parseDiffGitLine(line)
      startFile(state, oldPath, newPath)
      continue
    }

    if (line.startsWith('diff --cc ') || line.startsWith('diff --combined ')) {
      const prefixLen = line.startsWith('diff --cc ') ? 'diff --cc '.length : 'diff --combined '.length
      const path = unquoteGitPath(line.slice(prefixLen))
      startFile(state, path, path)
      continue
    }

    if (tryStartHunk(state, line)) {
      continue
    }

    if (tryConsumeHunkLine(state, line)) {
      continue
    }

    applyFileMetadataLine(state, line)
  }

  return state.files
}

/**
 * Derive the default quote line range for a hunk:
 * 1. Span of all added (`+`) lines in the new file.
 * 2. Fallback to the hunk's new-file range when `newCount > 0`.
 * 3. For pure deletions (`newCount === 0`), anchor at `newStart` (when file still exists and `newStart > 0`),
 *    or the deleted old-file range when the entire file was deleted.
 */
export function hunkQuoteRange(hunk: ParsedDiffHunk, fileDeleted = false): DiffLineRange | undefined {
  let minAdd: number | undefined
  let maxAdd: number | undefined
  for (const line of hunk.lines) {
    if (line.kind !== 'add' || line.newLine === undefined || line.newLine <= 0) continue
    minAdd = minAdd === undefined ? line.newLine : Math.min(minAdd, line.newLine)
    maxAdd = maxAdd === undefined ? line.newLine : Math.max(maxAdd, line.newLine)
  }
  if (minAdd !== undefined && maxAdd !== undefined) {
    return { start: minAdd, end: maxAdd }
  }
  if (hunk.newCount > 0 && hunk.newStart > 0) {
    return { start: hunk.newStart, end: hunk.newStart + hunk.newCount - 1 }
  }
  if (fileDeleted) {
    if (hunk.oldCount > 0 && hunk.oldStart > 0) {
      return { start: hunk.oldStart, end: hunk.oldStart + hunk.oldCount - 1 }
    }
    return undefined
  }
  if (hunk.newStart > 0) {
    return { start: hunk.newStart, end: hunk.newStart }
  }
  return undefined
}

/**
 * Format a file path and optional line range as `path`, `path:L42`, or `path:L42-L58`.
 * Paths containing whitespace are wrapped in backticks so they stay unambiguous in prompts.
 */
export function formatDiffReference(path: string, range?: DiffLineRange): string {
  let suffix = ''
  if (range !== undefined && Number.isInteger(range.start) && Number.isInteger(range.end)) {
    const start = Math.min(range.start, range.end)
    const end = Math.max(range.start, range.end)
    if (start > 0) {
      suffix = start === end ? `:L${start}` : `:L${start}-L${end}`
    }
  }
  const ref = `${path}${suffix}`
  return /\s/u.test(path) ? `\`${ref}\`` : ref
}

/**
 * Insert a diff reference into the chat draft.
 * Empty/whitespace-only drafts use `promptTemplate`; existing drafts append `${reference} ` cleanly.
 */
export function applyChangeQuoteDraft(
  currentDraft: string,
  reference: string,
  promptTemplate: (ref: string) => string,
): { draft: string; cursor: number } {
  if (reference.length === 0) {
    return { draft: currentDraft, cursor: currentDraft.length }
  }
  if (currentDraft.trim().length === 0) {
    const draft = promptTemplate(reference)
    return { draft, cursor: draft.length }
  }
  const separator = /\s$/u.test(currentDraft) ? '' : ' '
  const draft = `${currentDraft}${separator}${reference} `
  return { draft, cursor: draft.length }
}

const MAX_SNIPPET_CHARS = 2_000

function truncateBounded(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  let end = Math.max(0, maxChars - 1)
  if (end > 0) {
    const code = text.charCodeAt(end - 1)
    if (code >= 0xD800 && code <= 0xDBFF) {
      end -= 1
    }
  }
  return `${text.slice(0, end)}…`
}

function extendLineRange(current: DiffLineRange | undefined, lineNumber: number | undefined): DiffLineRange | undefined {
  if (lineNumber === undefined || !Number.isInteger(lineNumber) || lineNumber <= 0) return current
  if (current === undefined) return { start: lineNumber, end: lineNumber }
  return { start: Math.min(current.start, lineNumber), end: Math.max(current.end, lineNumber) }
}

/**
 * Resolve exact old/new line ranges and a bounded diff snippet for a selected
 * single-line or multi-line span inside one parsed diff hunk.
 */
export function resolveSelectedDiffAnchor(
  hunk: ParsedDiffHunk,
  anchorIndex: number,
  focusIndex: number,
  fileDeleted: boolean,
): { anchor: DiffLineAnchor; snippet: string } | undefined {
  if (hunk.lines.length === 0) return undefined
  const startIdx = Math.max(0, Math.min(anchorIndex, focusIndex))
  const endIdx = Math.min(hunk.lines.length - 1, Math.max(anchorIndex, focusIndex))
  if (startIdx > endIdx) return undefined

  let oldRange: DiffLineRange | undefined
  let newRange: DiffLineRange | undefined
  let hasAnnotatedLine = false
  const snippetLines: string[] = []

  for (let index = startIdx; index <= endIdx; index += 1) {
    const line = hunk.lines[index]
    if (line === undefined) continue
    if (line.kind === 'meta') {
      snippetLines.push(line.content)
      continue
    }
    if (line.kind === 'del' || line.kind === 'context') {
      oldRange = extendLineRange(oldRange, line.oldLine)
    }
    if (line.kind === 'add' || line.kind === 'context') {
      newRange = extendLineRange(newRange, line.newLine)
    }
    if (line.oldLine !== undefined || line.newLine !== undefined) {
      hasAnnotatedLine = true
    }
    const prefix = line.kind === 'add' ? '+' : line.kind === 'del' ? '-' : ' '
    snippetLines.push(`${prefix}${line.content}`)
  }

  if (!hasAnnotatedLine) return undefined
  const displayRange = (fileDeleted ? oldRange : newRange) ?? oldRange ?? newRange
  if (displayRange === undefined) return undefined

  const side: DiffLineAnchor['side'] = oldRange !== undefined && newRange !== undefined
    ? 'both'
    : newRange !== undefined
      ? 'new'
      : 'old'

  const anchor: DiffLineAnchor = {
    side,
    ...(oldRange === undefined ? {} : { oldRange }),
    ...(newRange === undefined ? {} : { newRange }),
    displayRange,
  }

  const rawSnippet = [hunk.header, ...snippetLines].join('\n')
  return {
    anchor,
    snippet: truncateBounded(rawSnippet, MAX_SNIPPET_CHARS),
  }
}

function formatRangeLines(range: DiffLineRange): string {
  const start = Math.min(range.start, range.end)
  const end = Math.max(range.start, range.end)
  return start === end ? `L${start}` : `L${start}-L${end}`
}

/**
 * Format a human-readable line anchor label such as `New L12-L14 · Old L10-L12`,
 * `New L12`, or `Old L8`.
 */
export function formatDiffLineAnchorLabel(anchor: DiffLineAnchor): string {
  if (anchor.side === 'both' && anchor.newRange !== undefined && anchor.oldRange !== undefined) {
    return `New ${formatRangeLines(anchor.newRange)} · Old ${formatRangeLines(anchor.oldRange)}`
  }
  if (anchor.newRange !== undefined) {
    return `New ${formatRangeLines(anchor.newRange)}`
  }
  if (anchor.oldRange !== undefined) {
    return `Old ${formatRangeLines(anchor.oldRange)}`
  }
  return formatRangeLines(anchor.displayRange)
}

function safeBacktickFence(content: string): string {
  let longest = 2
  const matches = content.match(/`+/g)
  if (matches !== null) {
    for (const run of matches) {
      if (run.length > longest) longest = run.length
    }
  }
  return '`'.repeat(longest + 1)
}

function formatBoldCommentBody(body: string): string {
  const normalized = body.replace(/\r\n/g, '\n').trim()
  if (normalized.length === 0) return '**(empty)**'
  return normalized
    .split(/\n{2,}/)
    .map(paragraph => `**${paragraph.trim()}**`)
    .join('\n\n')
}

export interface ParsedDiffReviewCommentItem {
  index: number
  path: string
  anchorLabel: string
  turnLabel?: string
  hunkSnippet: string
  body: string
}

export interface ParsedDiffReviewPrompt {
  header: string
  items: ParsedDiffReviewCommentItem[]
}

const REVIEW_HEADING_RE = /^### (\d+)\. `([^`\n]+)` \(([^()\n]+)\)(?: \[([^\]\n]+)\])?$/u
const DIFF_FENCE_OPEN_RE = /^(`{3,})diff\s*$/u

function unboldReviewParagraph(paragraph: string): string {
  const trimmed = paragraph.trim()
  if (trimmed.length >= 4 && trimmed.startsWith('**') && trimmed.endsWith('**')) {
    return trimmed.slice(2, -2).trim()
  }
  return trimmed
}

/**
 * Parse a structured review prompt generated by `formatDiffReviewPrompt` back into
 * card-renderable items, returning `undefined` for normal prose or malformed input.
 */
export function parseDiffReviewPrompt(text: string): ParsedDiffReviewPrompt | undefined {
  const normalized = text.replace(/\r\n/g, '\n').trim()
  if (normalized.length === 0) return undefined

  const lines = normalized.split('\n')
  let firstHeadingIdx = -1
  for (let i = 0; i < lines.length; i += 1) {
    if (REVIEW_HEADING_RE.test(lines[i] ?? '')) {
      firstHeadingIdx = i
      break
    }
  }
  if (firstHeadingIdx < 0) return undefined

  const header = lines.slice(0, firstHeadingIdx).join('\n').trim()
  if (header.length > 400 || header.includes('```') || /^#{1,6}\s/mu.test(header)) {
    return undefined
  }

  const items: ParsedDiffReviewCommentItem[] = []
  let cursor = firstHeadingIdx
  let expectedIndex = 1

  while (cursor < lines.length) {
    while (cursor < lines.length && (lines[cursor] ?? '').trim().length === 0) {
      cursor += 1
    }
    if (cursor >= lines.length) break

    const headingMatch = REVIEW_HEADING_RE.exec(lines[cursor] ?? '')
    if (headingMatch === null) return undefined
    const indexNum = Number.parseInt(headingMatch[1] ?? '', 10)
    if (indexNum !== expectedIndex) return undefined
    expectedIndex += 1

    const path = (headingMatch[2] ?? '').trim()
    const anchorLabel = (headingMatch[3] ?? '').trim()
    const turnLabel = headingMatch[4]?.trim()
    if (path.length === 0 || anchorLabel.length === 0) return undefined

    cursor += 1
    while (cursor < lines.length && (lines[cursor] ?? '').trim().length === 0) {
      cursor += 1
    }

    const fenceOpenMatch = DIFF_FENCE_OPEN_RE.exec(lines[cursor] ?? '')
    if (fenceOpenMatch === null) return undefined
    const fence = fenceOpenMatch[1]!
    const fenceStart = cursor + 1
    let fenceEnd = -1
    for (let i = fenceStart; i < lines.length; i += 1) {
      if ((lines[i] ?? '').trim() === fence) {
        fenceEnd = i
        break
      }
    }
    if (fenceEnd < 0) return undefined

    const hunkSnippet = lines.slice(fenceStart, fenceEnd).join('\n')
    cursor = fenceEnd + 1

    const bodyLines: string[] = []
    while (cursor < lines.length && !REVIEW_HEADING_RE.test(lines[cursor] ?? '')) {
      bodyLines.push(lines[cursor] ?? '')
      cursor += 1
    }

    const rawBody = bodyLines.join('\n').trim()
    if (rawBody.length === 0) return undefined
    const body = rawBody
      .split(/\n{2,}/)
      .map(unboldReviewParagraph)
      .filter(p => p.length > 0)
      .join('\n\n')
    if (body.length === 0) return undefined

    items.push({
      index: indexNum,
      path,
      anchorLabel,
      ...(turnLabel === undefined || turnLabel.length === 0 ? {} : { turnLabel }),
      hunkSnippet,
      body,
    })
  }

  return items.length > 0 ? { header, items } : undefined
}

/**
 * Format staged multi-file line review comments into a structured Markdown prompt
 * ready to send to the coding agent.
 */
export function formatDiffReviewPrompt(
  comments: readonly DiffReviewComment[],
  headerText: string,
): string {
  if (comments.length === 0) return ''
  const sections: string[] = []
  const trimmedHeader = headerText.trim()
  if (trimmedHeader.length > 0) {
    sections.push(trimmedHeader)
  }
  for (let index = 0; index < comments.length; index += 1) {
    const comment = comments[index]!
    const lineLabel = formatDiffLineAnchorLabel(comment.anchor)
    const turnSuffix = comment.turnLabel !== undefined && comment.turnLabel.trim().length > 0
      ? ` [${comment.turnLabel.trim()}]`
      : ''
    const snippet = comment.hunkSnippet.trimEnd()
    const fence = safeBacktickFence(snippet)
    sections.push([
      `### ${index + 1}. \`${comment.path}\` (${lineLabel})${turnSuffix}`,
      `${fence}diff\n${snippet}\n${fence}`,
      formatBoldCommentBody(comment.body),
    ].join('\n\n'))
  }
  return sections.join('\n\n')
}
