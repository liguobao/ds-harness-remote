/**
 * Structured composer quote helpers, selection extraction, send serialization,
 * and session-scoped draft persistence state.
 *
 * Pure ArkTS module (no @kit.* dependencies) so it can be unit-tested directly
 * alongside HarmonyOS runtime and UI layers.
 */

export const STREAMING_CURSOR: string = '▍';

export function normalizeQuoteText(text: string): string {
  return text.replace(/\r\n?/g, '\n').trim();
}

export function stripTrailingStreamingCursor(text: string): string {
  if (text.endsWith(STREAMING_CURSOR)) {
    return text.slice(0, text.length - STREAMING_CURSOR.length);
  }
  return text;
}

/**
 * Extract a trimmed quote from a text selection range.
 * Handles reversed drag ranges (start > end) and out-of-bounds indices safely.
 * When `stripTrailingCursor` is true, strips only the single synthetic trailing
 * streaming cursor ('▍') appended for display without touching user content.
 */
export function extractSelectedQuote(
  source: string,
  start: number,
  end: number,
  stripTrailingCursor: boolean = false
): string {
  const effectiveSource: string = stripTrailingCursor ? stripTrailingStreamingCursor(source) : source;
  if (effectiveSource.length === 0) {
    return '';
  }
  const safeStart: number = Number.isFinite(start) ? Math.floor(start) : 0;
  const safeEnd: number = Number.isFinite(end) ? Math.floor(end) : effectiveSource.length;
  const lo: number = Math.max(0, Math.min(effectiveSource.length, Math.min(safeStart, safeEnd)));
  const hi: number = Math.max(0, Math.min(effectiveSource.length, Math.max(safeStart, safeEnd)));
  if (lo >= hi) {
    return '';
  }
  return normalizeQuoteText(effectiveSource.slice(lo, hi));
}

export function pendingQuoteCardKey(quote: string, index: number, expanded: boolean): string {
  return index + ':' + (expanded ? '1' : '0') + ':' + quote.length + ':' + quote;
}

export function normalizeQuoteList(quotes: string[]): string[] {
  const out: string[] = [];
  for (let i: number = 0; i < quotes.length; i += 1) {
    const normalized: string = normalizeQuoteText(quotes[i]);
    if (normalized.length > 0) {
      out.push(normalized);
    }
  }
  return out;
}

export function appendPendingQuote(quotes: string[], rawText: string): string[] {
  const normalized: string = normalizeQuoteText(rawText);
  if (normalized.length === 0) {
    return quotes;
  }
  return quotes.concat([normalized]);
}

export function removePendingQuoteAt(quotes: string[], index: number): string[] {
  if (index < 0 || index >= quotes.length) {
    return quotes;
  }
  const next: string[] = [];
  for (let i: number = 0; i < quotes.length; i += 1) {
    if (i !== index) {
      next.push(quotes[i]);
    }
  }
  return next;
}

export function toggleExpandedQuoteIndex(expanded: number[], index: number): number[] {
  if (index < 0) {
    return expanded;
  }
  const next: number[] = [];
  let found: boolean = false;
  for (let i: number = 0; i < expanded.length; i += 1) {
    if (expanded[i] === index) {
      found = true;
    } else {
      next.push(expanded[i]);
    }
  }
  if (!found) {
    next.push(index);
  }
  return next;
}

export function removeExpandedQuoteIndex(expanded: number[], removedIndex: number): number[] {
  const next: number[] = [];
  for (let i: number = 0; i < expanded.length; i += 1) {
    const current: number = expanded[i];
    if (current < removedIndex) {
      next.push(current);
    } else if (current > removedIndex) {
      next.push(current - 1);
    }
  }
  return next;
}

export function formatQuoteSummary(text: string, maxLength: number = 80): string {
  const compact: string = text.replace(/\s+/g, ' ').trim();
  if (maxLength <= 0 || compact.length <= maxLength) {
    return compact;
  }
  return compact.slice(0, maxLength) + '…';
}

export function formatBlockquote(text: string): string {
  const normalized: string = normalizeQuoteText(text);
  if (normalized.length === 0) {
    return '';
  }
  const lines: string[] = normalized.split('\n');
  const out: string[] = [];
  for (let i: number = 0; i < lines.length; i += 1) {
    out.push('> ' + lines[i]);
  }
  return out.join('\n');
}

/**
 * Serialize structured pending quotes + composer body into outgoing Markdown prompt text:
 * - No quotes: returns body unchanged.
 * - Quotes + non-empty body: `> ...\n\n<body text>` (multiple quotes separated by `\n\n`).
 * - Quotes + empty/whitespace body: `> ...` (no dangling blank lines).
 */
export function composePromptWithQuotes(quotes: string[], body: string): string {
  const blocks: string[] = [];
  for (let i: number = 0; i < quotes.length; i += 1) {
    const block: string = formatBlockquote(quotes[i]);
    if (block.length > 0) {
      blocks.push(block);
    }
  }
  if (blocks.length === 0) {
    return body;
  }
  const quotedPrefix: string = blocks.join('\n\n');
  if (body.trim().length === 0) {
    return quotedPrefix;
  }
  return quotedPrefix + '\n\n' + body;
}

export function canSendComposer(body: string, quotes: string[], imageCount: number): boolean {
  if (body.trim().length > 0 || imageCount > 0) {
    return true;
  }
  for (let i: number = 0; i < quotes.length; i += 1) {
    if (normalizeQuoteText(quotes[i]).length > 0) {
      return true;
    }
  }
  return false;
}

// A new instance invalidates outstanding pickers even after A -> B -> A.
export class ComposerTarget {
  readonly key: string;
  constructor(key: string = '') {
    this.key = key;
  }
}

/**
 * Session-keyed draft store for both plain text and structured pending quotes.
 */
export class SessionDraftStore {
  private texts: Map<string, string> = new Map<string, string>();
  private quotes: Map<string, string[]> = new Map<string, string[]>();

  load(texts: Record<string, string>, quotes: Record<string, string[]>): void {
    const nextTexts: Map<string, string> = new Map<string, string>();
    const textKeys: string[] = Object.keys(texts);
    for (let i: number = 0; i < textKeys.length; i += 1) {
      const key: string = textKeys[i];
      const value: string = texts[key];
      if (key.length > 0 && typeof value === 'string' && value.trim().length > 0) {
        nextTexts.set(key, value);
      }
    }
    const nextQuotes: Map<string, string[]> = new Map<string, string[]>();
    const quoteKeys: string[] = Object.keys(quotes);
    for (let i: number = 0; i < quoteKeys.length; i += 1) {
      const key: string = quoteKeys[i];
      const rawList: string[] = quotes[key];
      if (key.length > 0 && Array.isArray(rawList)) {
        const normalized: string[] = normalizeQuoteList(rawList);
        if (normalized.length > 0) {
          nextQuotes.set(key, normalized);
        }
      }
    }
    this.texts = nextTexts;
    this.quotes = nextQuotes;
  }

  textOf(sessionId: string): string {
    const value: string | undefined = this.texts.get(sessionId);
    return value === undefined ? '' : value;
  }

  quotesOf(sessionId: string): string[] {
    const list: string[] | undefined = this.quotes.get(sessionId);
    return list === undefined ? [] : list.slice();
  }

  hasDraft(sessionId: string): boolean {
    return this.textOf(sessionId).trim().length > 0 || this.quotesOf(sessionId).length > 0;
  }

  saveText(sessionId: string, text: string): Record<string, string> {
    if (sessionId.length === 0) {
      return this.textSnapshot();
    }
    if (text.trim().length > 0) {
      this.texts.set(sessionId, text);
    } else {
      this.texts.delete(sessionId);
    }
    return this.textSnapshot();
  }

  saveQuotes(sessionId: string, quotes: string[]): Record<string, string[]> {
    if (sessionId.length === 0) {
      return this.quotesSnapshot();
    }
    const normalized: string[] = normalizeQuoteList(quotes);
    if (normalized.length > 0) {
      this.quotes.set(sessionId, normalized);
    } else {
      this.quotes.delete(sessionId);
    }
    return this.quotesSnapshot();
  }

  clear(): void {
    this.texts.clear();
    this.quotes.clear();
  }

  textSnapshot(): Record<string, string> {
    const out: Record<string, string> = {};
    this.texts.forEach((value: string, key: string) => {
      out[key] = value;
    });
    return out;
  }

  quotesSnapshot(): Record<string, string[]> {
    const out: Record<string, string[]> = {};
    this.quotes.forEach((value: string[], key: string) => {
      out[key] = value.slice();
    });
    return out;
  }
}
