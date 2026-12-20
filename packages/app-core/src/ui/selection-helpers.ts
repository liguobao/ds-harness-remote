import type { Token } from 'markdown-it'
import type { ParsedDiffHunk } from '../lib/unified-diff'
import { getTaskInfo, parseCalloutNode, type MarkdownNode } from './markdown-helpers'

/** Optional anchor describing where the user initiated cross-line selection. */
export interface SelectionAnchor {
  readonly blockText: string
  readonly messageRange?: SelectionRange
  readonly selStart?: number
  readonly selEnd?: number
  /** Pre-cleaned selected snippet hint (e.g. when switching between Plain/Markdown modes). */
  readonly selectedText?: string
}

export interface SelectionRange {
  readonly start: number
  readonly end: number
}

// Project each response independently, just as the inline Markdown renderer does.
export function projectSelectionParts(parts: string[], index: number, project: (text: string) => string) {
  const projected = parts.map(part => project(part))
  let start = 0
  for (let i = 0; i < index; i++) start += projected[i]!.length + 2
  return {
    raw: parts.join('\n\n'),
    plain: projected.join('\n\n'),
    messageRange: { start, end: start + projected[index]!.length },
  }
}

// Android renders Markdown link icons as private-use glyphs wrapped in LTR isolates
// (`\u2066[\uE000-\uE008]\u2069` followed by NBSP). Remove them when mapping text back
// to selectable plain text or Markdown source.
const ANDROID_LINK_GLYPH_RE = /\u2066[\uE000-\uE008]\u2069\u00a0?/gu

function normalizeNewlines(text: string): string {
  return text.includes('\r') ? text.replace(/\r\n?/gu, '\n') : text
}

/** Normalize CRLF/CR to LF and strip Android private-use link icon glyphs. */
export function stripAndroidLinkGlyphs(text: string): string {
  const normalized = normalizeNewlines(text)
  return normalized.replace(ANDROID_LINK_GLYPH_RE, '')
}

/**
 * Extract a cleaned block string and sub-selection range from an Android native
 * TextView selection. Slices using the original UTF-16 offsets BEFORE stripping
 * link glyphs so earlier icon sequences cannot drift later selection indices.
 */
export function extractAndroidBlockSelection(
  blockText: string,
  selStart?: number,
  selEnd?: number,
): {
  cleanBlock: string
  cleanSelected: string
  subStart: number
  subEnd: number
  hasSubSelection: boolean
} {
  // Slice using raw UTF-16 offsets BEFORE normalizing CRLF or stripping Android
  // link icon glyphs so neither `\r\n` nor icon sequences drift later indices.
  const cleanBlock = stripAndroidLinkGlyphs(blockText)
  if (selStart === undefined || selEnd === undefined || !Number.isFinite(selStart) || !Number.isFinite(selEnd)) {
    return {
      cleanBlock,
      cleanSelected: '',
      subStart: 0,
      subEnd: cleanBlock.length,
      hasSubSelection: false,
    }
  }
  const s = Math.max(0, Math.min(Math.trunc(selStart), Math.trunc(selEnd), blockText.length))
  const e = Math.max(0, Math.min(Math.max(Math.trunc(selStart), Math.trunc(selEnd)), blockText.length))
  if (s === e) {
    return {
      cleanBlock,
      cleanSelected: '',
      subStart: 0,
      subEnd: cleanBlock.length,
      hasSubSelection: false,
    }
  }
  const cleanPrefix = stripAndroidLinkGlyphs(blockText.slice(0, s))
  const cleanSelected = stripAndroidLinkGlyphs(blockText.slice(s, e))
  const subStart = cleanPrefix.length
  const subEnd = Math.min(cleanBlock.length, subStart + cleanSelected.length)
  return {
    cleanBlock,
    cleanSelected,
    subStart,
    subEnd,
    hasSubSelection: cleanSelected.length > 0,
  }
}

function findMatchingCloseIndex(tokens: readonly Token[], openIndex: number): number {
  const openToken = tokens[openIndex]
  if (!openToken) return -1
  const closeType = openToken.type.replace(/_open$/, '_close')
  let depth = 0
  for (let i = openIndex + 1; i < tokens.length; i += 1) {
    const t = tokens[i]!
    if (t.type === openToken.type) depth += 1
    else if (t.type === closeType) {
      if (depth === 0) return i
      depth -= 1
    }
  }
  return -1
}

function inlineTokensToPlainText(tokens: readonly Token[] | null | undefined): string {
  if (!tokens || tokens.length === 0) return ''
  let out = ''
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]!
    if (token.type === 'text' || token.type === 'code_inline' || token.type === 'math_inline') {
      out += token.content
    } else if (token.type === 'softbreak' || token.type === 'hardbreak') {
      out += '\n'
    } else if (token.type === 'image') {
      const alt = token.content || token.children?.map(child => child.content).join('') || ''
      out += alt ? `[${alt}]` : ''
    } else if (token.type === 'link_open') {
      const closeIndex = findMatchingCloseIndex(tokens, i)
      const href = token.attrGet('href') ?? ''
      if (closeIndex < 0) continue
      const inner = inlineTokensToPlainText(tokens.slice(i + 1, closeIndex))
      // Keep full URLs for bare links so copying plain text never loses the destination.
      if (/^https?:\/\//i.test(inner)) {
        out += inner
      } else if (inner.length > 0) {
        out += inner
      } else if (href.length > 0) {
        out += href
      }
      i = closeIndex
    } else if (token.nesting === 1) {
      const closeIndex = findMatchingCloseIndex(tokens, i)
      if (closeIndex < 0) continue
      out += inlineTokensToPlainText(tokens.slice(i + 1, closeIndex))
      i = closeIndex
    } else if (token.content.length > 0) {
      out += token.content
    }
  }
  return out
}

function inlineChildrenToPlainText(nodes: readonly MarkdownNode[]): string {
  return nodes
    .map(node => (
      node.token.type === 'inline'
        ? inlineTokensToPlainText(node.token.children)
        : nodeToPlainText(node, 0)
    ))
    .filter(part => part.length > 0)
    .join('\n')
}

function tableNodeToPlainText(node: MarkdownNode): string {
  const rows: string[] = []
  const collectRows = (list: readonly MarkdownNode[]) => {
    for (const child of list) {
      if (child.token.type === 'tr_open') {
        const cells = child.children
          .filter(cell => cell.token.type === 'th_open' || cell.token.type === 'td_open')
          .map(cell => inlineChildrenToPlainText(cell.children).replace(/\s*\n\s*/gu, ' '))
        if (cells.length > 0) rows.push(cells.join('\t'))
      } else if (child.children.length > 0) {
        collectRows(child.children)
      }
    }
  }
  collectRows(node.children)
  return rows.join('\n')
}

function listNodeToPlainText(node: MarkdownNode, depth: number): string {
  const ordered = node.token.type === 'ordered_list_open'
  const start = Number(node.token.attrGet('start') ?? '1')
  const indent = '  '.repeat(depth)
  const lines: string[] = []

  node.children.forEach((child, index) => {
    if (child.token.type !== 'list_item_open') {
      const fallback = nodeToPlainText(child, depth)
      if (fallback.length > 0) lines.push(fallback)
      return
    }
    const task = getTaskInfo(child)
    const prefix = task.isTask
      ? (task.checked ? '[x] ' : '[ ] ')
      : (ordered ? `${(Number.isFinite(start) ? start : 1) + index}. ` : '• ')
    const subIndent = `${indent}${' '.repeat(prefix.length)}`

    const parts: Array<{ text: string; isNestedList: boolean }> = []
    for (const itemChild of task.children) {
      const type = itemChild.token.type
      if (type === 'bullet_list_open' || type === 'ordered_list_open') {
        const nested = listNodeToPlainText(itemChild, depth + 1)
        if (nested.length > 0) parts.push({ text: nested, isNestedList: true })
      } else {
        const text = nodeToPlainText(itemChild, depth + 1)
        if (text.length > 0) parts.push({ text, isNestedList: false })
      }
    }

    if (parts.length === 0) {
      lines.push(`${indent}${prefix}`.trimEnd())
      return
    }
    const firstPart = parts[0]!
    const first = firstPart.isNestedList
      ? `${indent}${prefix.trimEnd()}\n${firstPart.text}`
      : firstPart.text.split('\n').map((line, lineIdx) => (
        lineIdx === 0 ? `${indent}${prefix}${line}` : `${subIndent}${line}`
      )).join('\n')
    const rest = parts.slice(1).map(part => {
      if (part.isNestedList) return part.text
      return part.text.split('\n').map(line => (line.length > 0 ? `${subIndent}${line}` : '')).join('\n')
    })
    lines.push([first, ...rest].join('\n'))
  })

  return lines.join('\n')
}

function nodeToPlainText(node: MarkdownNode, listDepth: number): string {
  const { token, children } = node
  switch (token.type) {
    case 'paragraph_open':
    case 'heading_open':
      return inlineChildrenToPlainText(children)
    case 'inline':
      return inlineTokensToPlainText(token.children)
    case 'fence':
    case 'code_block':
    case 'math_block':
      return token.content.replace(/\n+$/u, '')
    case 'table_open':
      return tableNodeToPlainText(node)
    case 'bullet_list_open':
    case 'ordered_list_open':
      return listNodeToPlainText(node, listDepth)
    case 'blockquote_open': {
      const callout = parseCalloutNode(node)
      if (callout) {
        const body = markdownNodesToPlainText(callout.children, listDepth)
        return body.length > 0 ? `${callout.title}\n${body}` : callout.title
      }
      return markdownNodesToPlainText(children, listDepth)
    }
    case 'hr':
      return '---'
    default:
      if (children.length > 0) return markdownNodesToPlainText(children, listDepth)
      return token.content
  }
}

/** Project parsed Markdown AST blocks into readable multi-line plain text. */
export function markdownNodesToPlainText(nodes: readonly MarkdownNode[], listDepth = 0): string {
  const blocks: string[] = []
  for (const node of nodes) {
    const text = nodeToPlainText(node, listDepth).replace(/\n+$/u, '')
    if (text.length > 0) blocks.push(text)
  }
  return blocks.join('\n\n')
}

/** Project raw Markdown into readable multi-line plain text using the supplied block parser. */
export function markdownToSelectableText(
  rawMarkdown: string,
  parseBlocks: (text: string) => MarkdownNode[],
): string {
  if (rawMarkdown.length === 0) return ''
  const projected = markdownNodesToPlainText(parseBlocks(rawMarkdown))
  return projected.length > 0 ? projected : normalizeNewlines(rawMarkdown)
}

function clampRange(length: number, start: number, end: number): SelectionRange {
  const s = Math.max(0, Math.min(start, end, length))
  const e = Math.max(0, Math.min(Math.max(start, end), length))
  return { start: s, end: e }
}

/**
 * Locate the best selection range inside `fullText` for a given `anchor`.
 * Falls back cleanly from exact block + sub-selection offset -> selected text
 * snippet -> proportional block-relative offsets -> first/last non-empty block
 * lines (only when there is no sub-selection) -> full text selection.
 * A sub-selection is never widened to the whole block: rendered block text
 * (link glyphs stripped, list markers, table tabs) routinely fails the exact
 * match against the projected plain text, and widening made a two-character
 * drag preselect paragraphs.
 */
export function resolveSelectionAnchorRange(fullText: string, anchor?: SelectionAnchor): SelectionRange {
  const len = fullText.length
  if (len === 0 || anchor === undefined) return { start: 0, end: len }

  if (anchor.messageRange) {
    const { messageRange: { start, end }, ...localAnchor } = anchor
    const local = resolveSelectionAnchorRange(fullText.slice(start, end), localAnchor)
    return { start: start + local.start, end: start + local.end }
  }

  const extracted = extractAndroidBlockSelection(anchor.blockText, anchor.selStart, anchor.selEnd)
  const cleanBlock = extracted.cleanBlock
  const trimmedBlock = cleanBlock.trim()

  // 1. Exact block match (preserving sub-selection offset when present).
  if (cleanBlock.length > 0) {
    const blockIdx = fullText.indexOf(cleanBlock)
    if (blockIdx >= 0) {
      if (extracted.hasSubSelection) {
        return clampRange(len, blockIdx + extracted.subStart, blockIdx + extracted.subEnd)
      }
      return clampRange(len, blockIdx, blockIdx + cleanBlock.length)
    }
  }

  if (trimmedBlock.length > 0 && trimmedBlock !== cleanBlock) {
    const leadingTrim = cleanBlock.length - cleanBlock.trimStart().length
    const trimmedIdx = fullText.indexOf(trimmedBlock)
    if (trimmedIdx >= 0) {
      if (extracted.hasSubSelection) {
        const relStart = Math.max(0, extracted.subStart - leadingTrim)
        const relEnd = Math.min(trimmedBlock.length, Math.max(relStart, extracted.subEnd - leadingTrim))
        if (relEnd > relStart) {
          return clampRange(len, trimmedIdx + relStart, trimmedIdx + relEnd)
        }
      }
      return clampRange(len, trimmedIdx, trimmedIdx + trimmedBlock.length)
    }
  }

  // 2. Fallback to the explicit selected snippet hint (e.g. mode switch or bare URL rewrite).
  //    With a sub-selection this must run before any block-span widening, and the
  //    search starts at the proportional block offset so a repeated snippet
  //    resolves to the occurrence inside the originating block, not the first
  //    one in the message.
  const hint = (anchor.selectedText ?? extracted.cleanSelected).trim()
  if (hint.length > 0) {
    const from = extracted.hasSubSelection && cleanBlock.length > 0
      ? Math.min(len, Math.round((extracted.subStart / cleanBlock.length) * len))
      : 0
    let hintIdx = fullText.indexOf(hint, from)
    if (hintIdx < 0 && from > 0) hintIdx = fullText.indexOf(hint)
    if (hintIdx >= 0) return clampRange(len, hintIdx, hintIdx + hint.length)
    // The rendered snippet itself may not exist verbatim in the projection
    // (bare URL expanded, whitespace normalized). Map the sub-selection
    // offsets proportionally onto the full text instead of widening.
    if (extracted.hasSubSelection && cleanBlock.length > 0) {
      const s = Math.round((extracted.subStart / cleanBlock.length) * len)
      const e = Math.round((extracted.subEnd / cleanBlock.length) * len)
      if (e > s) return clampRange(len, s, e)
    }
  }

  // 3. Fallback to first/last non-empty lines of the block. Only reached with
  //    no sub-selection; widening a real drag to the block span is the bug
  //    this guards against.
  const lines = cleanBlock
    .split('\n')
    .map(line => line.trim())
    .filter(line => line.length > 0)
  if (lines.length > 0) {
    const firstLine = lines[0]!
    const lastLine = lines[lines.length - 1]!
    const startIdx = fullText.indexOf(firstLine)
    if (startIdx >= 0) {
      if (lines.length === 1) {
        return clampRange(len, startIdx, startIdx + firstLine.length)
      }
      const endIdx = fullText.indexOf(lastLine, startIdx + firstLine.length)
      if (endIdx >= startIdx) {
        return clampRange(len, startIdx, endIdx + lastLine.length)
      }
      return clampRange(len, startIdx, startIdx + firstLine.length)
    }
  }

  // 4. Default to full text so the user is never dropped into an empty cursor.
  return { start: 0, end: len }
}

/**
 * Project a parsed git diff hunk into selectable code and full unified diff text.
 * Never interleaves deleted and added lines in `codeText`:
 * - Normal / modified hunks emit `context` + `add` lines (new file state).
 * - Deleted files or pure-deletion hunks emit `context` + `del` lines.
 */
export function projectDiffHunkSelectableText(
  hunk: ParsedDiffHunk,
  isDeletedFile: boolean,
): { codeText: string; diffText: string } {
  const hasAddOrContext = hunk.lines.some(line => line.kind === 'add' || line.kind === 'context')
  const useOldLines = isDeletedFile || !hasAddOrContext

  const codeLines: string[] = []
  const diffLines: string[] = [hunk.context ? `${hunk.header} ${hunk.context}` : hunk.header]

  for (const line of hunk.lines) {
    if (line.kind === 'meta') {
      diffLines.push(line.content)
      continue
    }
    const sigil = line.kind === 'add' ? '+' : line.kind === 'del' ? '-' : ' '
    diffLines.push(`${sigil}${line.content}`)

    if (useOldLines) {
      if (line.kind === 'context' || line.kind === 'del') {
        codeLines.push(line.content)
      }
    } else if (line.kind === 'context' || line.kind === 'add') {
      codeLines.push(line.content)
    }
  }

  return {
    codeText: codeLines.join('\n'),
    diffText: diffLines.join('\n'),
  }
}
