/**
 * Pure quote helpers and Markdown blockquote grammar.
 * Conforms to upstream deepseek-harness v0.2.2-alpha.2 contracts:
 * - packages/session/message-quotes/src/client/quote-text.ts
 * - packages/client/ui-primitives/src/markdown/quote-text.ts
 */

/**
 * Remove one blockquote marker from each explicitly quoted line.
 * Upstream deepseek-harness: packages/session/message-quotes/src/client/quote-text.ts
 */
export function quoteTextOf(text: string): string {
  return text.replace(/\r\n?/gu, '\n').replace(/^ {0,3}>[ \t]?/gmu, '')
}

/** One blockquote span in original UTF-16 text. */
export interface MessageQuoteRange {
  readonly start: number
  readonly end: number
}

/**
 * Recognize consecutive explicitly marked Markdown blockquote lines.
 * Upstream deepseek-harness: packages/session/message-quotes/src/client/quote-text.ts
 */
export function messageQuoteRanges(text: string): readonly MessageQuoteRange[] {
  const ranges: MessageQuoteRange[] = []
  for (const match of text.matchAll(/^ {0,3}>[^\r\n]*(?:\r?\n {0,3}>[^\r\n]*)*/gmu)) {
    if (quoteTextOf(match[0]).trim() !== '') {
      ranges.push({ start: match.index, end: match.index + match[0].length })
    }
  }
  return ranges
}

/**
 * Project selected visible text as an ordinary Markdown blockquote.
 * Upstream deepseek-harness: packages/client/ui-primitives/src/markdown/quote-text.ts
 */
export function formatQuoteText(text: string): string {
  return text.replace(/\r\n?/gu, '\n').split('\n').map(line => `> ${line}`).join('\n')
}

/**
 * Format a quote text snippet for inline composer preview (Figure 3).
 * Truncates cleanly and adds ellipsis if necessary.
 */
export function formatQuoteDraftSnippet(text: string, maxLength = 24): string {
  const normalized = text.replace(/[\s]+/gu, ' ').trim()
  if (normalized.length <= maxLength) return normalized
  return `${normalized.slice(0, maxLength)}...`
}

/**
 * Format a token count as compact readable string (Figure 4).
 * e.g. 20600 -> '20.6k', 850 -> '850'.
 */
export function formatTokens(count?: number): string {
  if (count === undefined || !Number.isFinite(count) || count < 0) return ''
  if (count < 1000) return `${count}`
  const k = count / 1000
  return `${k >= 100 ? Math.round(k) : k.toFixed(1)}k`
}

export interface ParsedMessageQuotes {
  readonly quotes: readonly string[]
  readonly body: string
}

/**
 * Separate leading Markdown blockquotes into compact quotes and remaining message body.
 */
export function parseMessageQuotes(text: string): ParsedMessageQuotes {
  const ranges = messageQuoteRanges(text)
  if (ranges.length === 0) return { quotes: [], body: text }

  const leadingWhitespace = text.match(/^\s*/)?.[0]?.length ?? 0
  if (ranges[0]!.start !== leadingWhitespace) {
    return { quotes: [], body: text }
  }

  const quotes: string[] = []
  let lastEnd = leadingWhitespace
  for (const range of ranges) {
    const gap = text.slice(lastEnd, range.start)
    if (lastEnd > leadingWhitespace && !/^\s*$/.test(gap)) {
      break
    }
    const rawQuote = text.slice(range.start, range.end)
    const decoded = quoteTextOf(rawQuote).trim()
    if (decoded.length > 0) {
      quotes.push(decoded)
    }
    lastEnd = range.end
  }

  const body = text.slice(lastEnd).trimStart()
  return { quotes, body }
}

/** Clamp and normalize a text selection range so reversed or out-of-bounds indices slice safely. */
export function extractSelectedText(text: string, selection: { start: number; end: number }): string {
  const start = Math.max(0, Math.min(selection.start, selection.end, text.length))
  const end = Math.max(0, Math.min(Math.max(selection.start, selection.end), text.length))
  return text.slice(start, end)
}

/** Return true when the selection covers the entire non-empty text (regardless of handle order). */
export function isFullTextSelection(textLength: number, selection: { start: number; end: number }): boolean {
  if (textLength <= 0) return true
  const start = Math.max(0, Math.min(selection.start, selection.end, textLength))
  const end = Math.max(0, Math.min(Math.max(selection.start, selection.end), textLength))
  return start === 0 && end === textLength
}

/** Normalize whitespace for a concise single-line collapsed quote preview. */
export function formatCollapsedQuotePreview(text: string): string {
  return text.replace(/\s+/gu, ' ').trim()
}

/** Toggle expanded state for a single quote index. */
export function toggleQuoteExpanded(expanded: ReadonlySet<number>, index: number): Set<number> {
  const next = new Set(expanded)
  if (next.has(index)) {
    next.delete(index)
  } else {
    next.add(index)
  }
  return next
}

/** Drop the removed quote index and shift higher expanded indices down by one. */
export function removeQuoteExpandedIndex(expanded: ReadonlySet<number>, removedIndex: number): Set<number> {
  const next = new Set<number>()
  for (const idx of expanded) {
    if (idx < removedIndex) {
      next.add(idx)
    } else if (idx > removedIndex) {
      next.add(idx - 1)
    }
  }
  return next
}

/** Drop any expanded indices that are out of bounds for the current quote count. */
export function clampQuoteExpandedIndices(expanded: ReadonlySet<number>, count: number): Set<number> {
  const next = new Set<number>()
  for (const idx of expanded) {
    if (idx >= 0 && idx < count) {
      next.add(idx)
    }
  }
  return next
}
