import {
  WORKSPACE_GIT_MAX_DIFF_LINES,
  type WorkspaceGitDiffResult,
  type WorkspaceGitScope,
} from '@ds-harness-remote/protocol'
import { EMPTY_TREE_SHA, isAllowedWorkspaceGitPath } from './parsers.js'

const BINARY_SNIFF_BYTES = 8 * 1024
const COMBINED_HUNK_HEADER_RE = /^(@{3,}) (?:-\d+(?:,\d+)? )+\+\d+(?:,\d+)? \1/

export function emptyDiffResult(
  scope: WorkspaceGitScope,
  path: string | undefined,
  isGitRepo: boolean,
): WorkspaceGitDiffResult {
  return {
    isGitRepo,
    ...(path === undefined ? {} : { path }),
    scope,
    diff: '',
    bytes: 0,
    lines: 0,
    additions: 0,
    deletions: 0,
    isBinary: false,
    truncated: false,
  }
}

export function buildDiffArgs(
  scope: WorkspaceGitScope,
  hasHead: boolean,
  contextLines: number,
  requestedPath: string | undefined,
): string[] {
  const args = [
    '--literal-pathspecs',
    'diff',
    '--no-ext-diff',
    '--no-textconv',
    '--ignore-submodules=all',
    '--no-color',
    '--relative',
    '--src-prefix=a/',
    '--dst-prefix=b/',
    `--unified=${contextLines}`,
  ]
  if (scope === 'staged') {
    args.push('--cached')
  } else if (scope === 'all') {
    args.push(hasHead ? 'HEAD' : EMPTY_TREE_SHA)
  }
  args.push('--', requestedPath ?? '.')
  return args
}

export function isBinaryBuffer(data: Buffer): boolean {
  const sniffLength = Math.min(data.length, BINARY_SNIFF_BYTES)
  return data.subarray(0, sniffLength).includes(0)
}

export function countBufferLines(data: Buffer): number {
  if (data.length === 0) return 0
  let count = 0
  for (let index = 0; index < data.length; index += 1) {
    if (data[index] === 0x0a) count += 1
  }
  if (data[data.length - 1] !== 0x0a) count += 1
  return count
}

export function trimIncompleteUtf8Tail(buffer: Buffer): Buffer {
  if (buffer.length === 0) return buffer
  let index = buffer.length - 1
  let continuations = 0
  while (index >= 0 && continuations < 3 && (buffer[index]! & 0xc0) === 0x80) {
    index -= 1
    continuations += 1
  }
  if (index < 0) return buffer.subarray(0, 0)
  const lead = buffer[index]!
  let expectedLength = 1
  if ((lead & 0x80) === 0x00) {
    expectedLength = 1
  } else if ((lead & 0xe0) === 0xc0) {
    expectedLength = 2
  } else if ((lead & 0xf0) === 0xe0) {
    expectedLength = 3
  } else if ((lead & 0xf8) === 0xf0) {
    expectedLength = 4
  } else {
    return buffer.subarray(0, index)
  }
  const actualLength = buffer.length - index
  return actualLength < expectedLength ? buffer.subarray(0, index) : buffer
}

export function formatGitDiffPath(prefix: 'a/' | 'b/', relPath: string): string {
  const full = `${prefix}${relPath}`
  if (!/[\x00-\x1f\x7f"\\]/.test(relPath)) return full
  let escaped = ''
  for (const ch of full) {
    const code = ch.charCodeAt(0)
    if (ch === '\\') escaped += '\\\\'
    else if (ch === '"') escaped += '\\"'
    else if (ch === '\t') escaped += '\\t'
    else if (ch === '\n') escaped += '\\n'
    else if (ch === '\r') escaped += '\\r'
    else if (code < 0x20 || code === 0x7f) escaped += `\\${code.toString(8).padStart(3, '0')}`
    else escaped += ch
  }
  return `"${escaped}"`
}

function unquoteGitHeaderPath(raw: string): string {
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

function stripDiffHeaderPrefix(raw: string, prefix: 'a/' | 'b/'): string {
  const unquoted = unquoteGitHeaderPath(raw)
  return unquoted.startsWith(prefix) ? unquoted.slice(prefix.length) : unquoted
}

function extractQuotedDiffPaths(rest: string): string[] | undefined {
  if (rest.startsWith('"')) {
    let idx = 1
    while (idx < rest.length) {
      if (rest[idx] === '\\') { idx += 2; continue }
      if (rest[idx] === '"') { idx += 1; break }
      idx += 1
    }
    const paths: string[] = []
    const left = rest.slice(0, idx)
    const right = rest.slice(idx + 1)
    if (left.length > 0) paths.push(stripDiffHeaderPrefix(left, 'a/'))
    if (right.length > 0) paths.push(stripDiffHeaderPrefix(right, 'b/'))
    return paths
  }
  if (rest.endsWith('"')) {
    const split = rest.indexOf(' "b/')
    if (split > 0) {
      return [
        stripDiffHeaderPrefix(rest.slice(0, split), 'a/'),
        stripDiffHeaderPrefix(rest.slice(split + 1), 'b/'),
      ]
    }
  }
  return undefined
}

function extractUnquotedDiffPaths(rest: string): string[] {
  if (rest.startsWith('a/') && (rest.length - 1) % 2 === 0) {
    const half = (rest.length - 1) / 2
    if (rest[half] === ' ' && rest.slice(half + 1, half + 3) === 'b/' && rest.slice(2, half) === rest.slice(half + 3)) {
      const same = rest.slice(2, half)
      return [same, same]
    }
  }
  const plain = /^a\/(.+?) b\/(.+)$/.exec(rest)
  if (plain !== null && plain[1] !== undefined && plain[2] !== undefined) {
    return [plain[1], plain[2]]
  }
  return []
}

export function extractDiffSectionPaths(headerLine: string): string[] {
  if (headerLine.startsWith('diff --cc ')) {
    const p = unquoteGitHeaderPath(headerLine.slice('diff --cc '.length))
    return p.length > 0 ? [p] : []
  }
  if (headerLine.startsWith('diff --combined ')) {
    const p = unquoteGitHeaderPath(headerLine.slice('diff --combined '.length))
    return p.length > 0 ? [p] : []
  }
  if (!headerLine.startsWith('diff --git ')) return []
  const rest = headerLine.slice('diff --git '.length)
  return extractQuotedDiffPaths(rest) ?? extractUnquotedDiffPaths(rest)
}

function isDiffFileHeaderLine(line: string): boolean {
  return line.startsWith('diff --git ') || line.startsWith('diff --cc ') || line.startsWith('diff --combined ')
}

function filterAllowedDiffSections(lines: readonly string[]): string[] {
  const result: string[] = []
  let keepCurrent = true
  for (const line of lines) {
    if (isDiffFileHeaderLine(line)) {
      const paths = extractDiffSectionPaths(line)
      keepCurrent = paths.length > 0 && paths.every(p => isAllowedWorkspaceGitPath(p))
    }
    if (keepCurrent) result.push(line)
  }
  return result
}

function decodeDiffLines(
  rawStdout: Buffer,
  stdoutTruncated: boolean,
): { text: string; linesList: string[] } {
  const cleanBuffer = stdoutTruncated ? trimIncompleteUtf8Tail(rawStdout) : rawStdout
  let text = cleanBuffer.toString('utf8')

  if (stdoutTruncated && !text.endsWith('\n')) {
    const lastNewline = text.lastIndexOf('\n')
    if (lastNewline >= 0) {
      text = text.slice(0, lastNewline + 1)
    }
  }

  const linesList = text.length === 0
    ? []
    : (text.endsWith('\n') ? text.slice(0, -1).split('\n') : text.split('\n'))
  return { text, linesList }
}

export function formatDiffOutput(
  rawStdout: Buffer,
  stdoutTruncated: boolean,
  scope: WorkspaceGitScope,
  path: string | undefined,
): WorkspaceGitDiffResult {
  let truncated = stdoutTruncated
  let truncatedReason: 'max-bytes' | 'max-lines' | undefined = stdoutTruncated ? 'max-bytes' : undefined

  let { text, linesList } = decodeDiffLines(rawStdout, stdoutTruncated)

  if (path === undefined && linesList.length > 0) {
    const filtered = filterAllowedDiffSections(linesList)
    if (filtered.length !== linesList.length) {
      linesList = filtered
      text = linesList.length === 0 ? '' : `${linesList.join('\n')}\n`
    }
  }

  if (linesList.length > WORKSPACE_GIT_MAX_DIFF_LINES) {
    linesList = linesList.slice(0, WORKSPACE_GIT_MAX_DIFF_LINES)
    text = `${linesList.join('\n')}\n`
    truncated = true
    truncatedReason = 'max-lines'
  }

  const isBinary = linesList.some(
    line => /^Binary files .* differ$/.test(line) || line === 'GIT binary patch',
  )
  const { additions, deletions } = countUnifiedDiffChanges(linesList)

  return {
    isGitRepo: true,
    ...(path === undefined ? {} : { path }),
    scope,
    diff: text,
    bytes: Buffer.byteLength(text, 'utf8'),
    lines: linesList.length,
    additions,
    deletions,
    isBinary,
    truncated,
    ...(truncated && truncatedReason !== undefined ? { truncatedReason } : {}),
  }
}

function parseHunkPrefixWidth(line: string): number | undefined {
  if (isDiffFileHeaderLine(line)) return 0
  if (line.startsWith('@@ ')) return 1
  const combinedMatch = COMBINED_HUNK_HEADER_RE.exec(line)
  if (combinedMatch !== null && combinedMatch[1] !== undefined) {
    return combinedMatch[1].length - 1
  }
  return undefined
}

function classifyCombinedHunkLine(line: string, width: number): 'add' | 'del' | 'context' | 'end' {
  if (line.length < width) return 'end'
  const prefix = line.slice(0, width)
  if (!/^[ +-]+$/.test(prefix)) return 'end'
  if (prefix.includes('+')) return 'add'
  if (prefix.includes('-')) return 'del'
  return 'context'
}

export function countUnifiedDiffChanges(lines: readonly string[]): { additions: number; deletions: number } {
  let additions = 0
  let deletions = 0
  let hunkPrefixWidth = 0
  for (const line of lines) {
    const nextWidth = parseHunkPrefixWidth(line)
    if (nextWidth !== undefined) {
      hunkPrefixWidth = nextWidth
      continue
    }
    if (hunkPrefixWidth === 0 || line.startsWith('\\')) continue
    if (hunkPrefixWidth === 1) {
      if (line.startsWith('+')) additions += 1
      else if (line.startsWith('-')) deletions += 1
      else if (!line.startsWith(' ')) hunkPrefixWidth = 0
      continue
    }
    const kind = classifyCombinedHunkLine(line, hunkPrefixWidth)
    if (kind === 'add') additions += 1
    else if (kind === 'del') deletions += 1
    else if (kind === 'end') hunkPrefixWidth = 0
  }
  return { additions, deletions }
}
