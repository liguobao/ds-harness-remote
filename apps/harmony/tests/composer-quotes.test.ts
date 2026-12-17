/**
 * Unit tests for HarmonyOS structured composer quotes, selection extraction,
 * send serialization (`> ...\n\n<body>`), and session-scoped draft persistence.
 *
 * Bundles `util/ComposerQuotes.ets` with esbuild using the same pattern as
 * `session-visibility.test.ts`.
 */
import { build } from 'esbuild'
import { writeFileSync, rmSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const etsRoot = join(here, '..', 'entry', 'src', 'main', 'ets')
const entryPath = join(here, '.composer-quotes-entry.ts')
const bundlePath = join(here, '.composer-quotes-bundle.mjs')

interface SessionDraftStoreInstance {
  load(texts: Record<string, string>, quotes: Record<string, string[]>): void
  textOf(sessionId: string): string
  quotesOf(sessionId: string): string[]
  hasDraft(sessionId: string): boolean
  saveText(sessionId: string, text: string): Record<string, string>
  saveQuotes(sessionId: string, quotes: string[]): Record<string, string[]>
  clear(): void
  textSnapshot(): Record<string, string>
  quotesSnapshot(): Record<string, string[]>
}

interface ComposerQuotesModule {
  STREAMING_CURSOR: string
  normalizeQuoteText(text: string): string
  stripTrailingStreamingCursor(text: string): string
  extractSelectedQuote(source: string, start: number, end: number, stripTrailingCursor?: boolean): string
  pendingQuoteCardKey(quote: string, index: number, expanded: boolean): string
  normalizeQuoteList(quotes: string[]): string[]
  appendPendingQuote(quotes: string[], rawText: string): string[]
  removePendingQuoteAt(quotes: string[], index: number): string[]
  toggleExpandedQuoteIndex(expanded: number[], index: number): number[]
  removeExpandedQuoteIndex(expanded: number[], removedIndex: number): number[]
  formatQuoteSummary(text: string, maxLength?: number): string
  formatBlockquote(text: string): string
  composePromptWithQuotes(quotes: string[], body: string): string
  canSendComposer(body: string, quotes: string[], imageCount: number): boolean
  SessionDraftStore: new () => SessionDraftStoreInstance
}

let quotes!: ComposerQuotesModule

beforeAll(async () => {
  writeFileSync(
    entryPath,
    `export * from ${JSON.stringify(join(etsRoot, 'util', 'ComposerQuotes.ets'))}\n`,
    'utf8',
  )
  try {
    const result = await build({
      entryPoints: [entryPath],
      bundle: true,
      format: 'esm',
      write: false,
      platform: 'neutral',
      loader: { '.ets': 'ts' },
      resolveExtensions: ['.ets', '.ts', '.js'],
    })
    writeFileSync(bundlePath, result.outputFiles[0].text, 'utf8')
  } finally {
    rmSync(entryPath, { force: true })
  }
  quotes = (await import(`file://${bundlePath}`)) as ComposerQuotesModule
})

afterAll(() => {
  rmSync(bundlePath, { force: true })
})

describe('selection quote extraction', () => {
  it('handles normal, reversed, clamped, CRLF, and empty selection ranges', async () => {
    await runScenarios([
      {
        name: 'normal trimmed slice',
        run: () => {
          expect(quotes.extractSelectedQuote('Hello world\nsecond line', 0, 11)).toBe('Hello world')
        },
      },
      {
        name: 'reversed desktop drag selection (start > end)',
        run: () => {
          expect(quotes.extractSelectedQuote('Alpha Beta Gamma', 10, 6)).toBe('Beta')
        },
      },
      {
        name: 'out-of-bounds indices clamp cleanly',
        run: () => {
          expect(quotes.extractSelectedQuote('  trimmed  ', -5, 999)).toBe('trimmed')
        },
      },
      {
        name: 'CRLF line endings normalize to LF',
        run: () => {
          expect(quotes.extractSelectedQuote('line 1\r\nline 2\rline 3', 0, 21)).toBe('line 1\nline 2\nline 3')
        },
      },
      {
        name: 'empty or whitespace-only selection returns empty string',
        run: () => {
          expect(quotes.extractSelectedQuote('Hello   world', 5, 8)).toBe('')
          expect(quotes.extractSelectedQuote('Hello', 2, 2)).toBe('')
          expect(quotes.extractSelectedQuote('', 0, 4)).toBe('')
        },
      },
      {
        name: 'strips synthetic trailing streaming cursor without touching genuine body cursor',
        run: () => {
          const cursor = quotes.STREAMING_CURSOR
          // Selecting all or tail during streaming strips synthetic cursor
          expect(quotes.extractSelectedQuote(`Hello world${cursor}`, 0, 12, true)).toBe('Hello world')
          expect(quotes.extractSelectedQuote(`Hello world${cursor}`, 6, 12, true)).toBe('world')
          // Selecting only the synthetic cursor yields empty
          expect(quotes.extractSelectedQuote(`Hello world${cursor}`, 11, 12, true)).toBe('')
          // Genuine trailing cursor in body is preserved when streaming appends another synthetic cursor
          expect(quotes.extractSelectedQuote(`progress ${cursor}${cursor}`, 0, 11, true)).toBe(`progress ${cursor}`)
          // Non-streaming genuine cursor is never stripped
          expect(quotes.extractSelectedQuote(`progress ${cursor}`, 0, 10, false)).toBe(`progress ${cursor}`)
        },
      },
    ])
  })
})

describe('structured pendingQuotes state', () => {
  it('appends non-empty normalized quotes and ignores empty input without mutating', () => {
    const initial: string[] = []
    expect(quotes.appendPendingQuote(initial, '   \r\n  ')).toBe(initial)

    const one = quotes.appendPendingQuote(initial, '  first quote\r\nsecond line  ')
    expect(one).toEqual(['first quote\nsecond line'])
    expect(initial).toEqual([])

    const two = quotes.appendPendingQuote(one, 'another quote')
    expect(two).toEqual(['first quote\nsecond line', 'another quote'])
  })

  it('removes quotes by index and keeps expanded indices aligned', () => {
    const list = ['q0', 'q1', 'q2', 'q3']
    expect(quotes.removePendingQuoteAt(list, -1)).toBe(list)
    expect(quotes.removePendingQuoteAt(list, 4)).toBe(list)
    expect(quotes.removePendingQuoteAt(list, 1)).toEqual(['q0', 'q2', 'q3'])

    let expanded = quotes.toggleExpandedQuoteIndex([], 1)
    expanded = quotes.toggleExpandedQuoteIndex(expanded, 3)
    expect(expanded).toEqual([1, 3])
    // Removing index 1 drops 1 and shifts 3 -> 2
    expect(quotes.removeExpandedQuoteIndex(expanded, 1)).toEqual([2])
    // Toggling index 2 collapses it
    expect(quotes.toggleExpandedQuoteIndex([2], 2)).toEqual([])
  })

  it('generates distinct PendingQuotesTray keys for same-length same-prefix quotes after deletion', () => {
    const first = 'packages/app-core/src/screens/foo.ts'
    const second = 'packages/app-core/src/screens/bar.ts'
    expect(first.length).toBe(second.length)
    expect(first.slice(0, 24)).toBe(second.slice(0, 24))

    const keyBeforeDelete = quotes.pendingQuoteCardKey(first, 0, false)
    const remaining = quotes.removePendingQuoteAt([first, second], 0)
    expect(remaining).toEqual([second])
    const keyAfterDelete = quotes.pendingQuoteCardKey(remaining[0], 0, false)

    expect(keyAfterDelete).not.toBe(keyBeforeDelete)
    expect(quotes.pendingQuoteCardKey(second, 0, true)).not.toBe(keyAfterDelete)
    // Duplicate quotes at different indices also remain distinct
    expect(quotes.pendingQuoteCardKey(second, 0, false)).not.toBe(quotes.pendingQuoteCardKey(second, 1, false))
  })

  it('evaluates sendability across body, quotes, and images', async () => {
    await runScenarios([
      {
        name: 'all empty cannot send',
        run: () => expect(quotes.canSendComposer('   ', [], 0)).toBe(false),
      },
      {
        name: 'whitespace-only quotes cannot send',
        run: () => expect(quotes.canSendComposer('', ['   \n\t '], 0)).toBe(false),
      },
      {
        name: 'non-empty quote alone can send',
        run: () => expect(quotes.canSendComposer('', ['selected snippet'], 0)).toBe(true),
      },
      {
        name: 'body or image alone can send',
        run: () => {
          expect(quotes.canSendComposer('question', [], 0)).toBe(true)
          expect(quotes.canSendComposer('', [], 1)).toBe(true)
        },
      },
    ])
  })
})

describe('send serialization (> ...\\n\\n<body>)', () => {
  it('serializes single, multi-line, multiple, and quote-only prompts consistently', async () => {
    await runScenarios([
      {
        name: 'no quotes returns body unchanged',
        run: () => {
          expect(quotes.composePromptWithQuotes([], 'explain this')).toBe('explain this')
        },
      },
      {
        name: 'single quote + body',
        run: () => {
          expect(quotes.composePromptWithQuotes(['foo bar'], 'what does this mean?'))
            .toBe('> foo bar\n\nwhat does this mean?')
        },
      },
      {
        name: 'multi-line quote with CRLF + body',
        run: () => {
          expect(quotes.composePromptWithQuotes(['line 1\r\n\r\nline 3'], 'fix line 3'))
            .toBe('> line 1\n> \n> line 3\n\nfix line 3')
        },
      },
      {
        name: 'multiple quotes separated by blank line before body',
        run: () => {
          expect(quotes.composePromptWithQuotes(['first\npart', 'second'], 'compare both'))
            .toBe('> first\n> part\n\n> second\n\ncompare both')
        },
      },
      {
        name: 'quote-only with empty/whitespace body omits trailing blank lines',
        run: () => {
          expect(quotes.composePromptWithQuotes(['standalone quote'], '   '))
            .toBe('> standalone quote')
        },
      },
      {
        name: 'skips empty quotes in mixed list',
        run: () => {
          expect(quotes.composePromptWithQuotes(['  ', 'real quote', ''], 'ask'))
            .toBe('> real quote\n\nask')
        },
      },
    ])
  })
})

describe('SessionDraftStore persistence & session switching', () => {
  it('preserves independent text and quote drafts per session across switches and restores', () => {
    const store = new quotes.SessionDraftStore()
    store.saveText('session-a', 'draft for A')
    store.saveQuotes('session-a', ['quote A1', 'quote A2'])
    store.saveQuotes('session-b', ['quote-only B'])

    expect(store.textOf('session-a')).toBe('draft for A')
    expect(store.quotesOf('session-a')).toEqual(['quote A1', 'quote A2'])
    expect(store.hasDraft('session-a')).toBe(true)

    // Session B has only pending quotes (empty text) and still counts as a draft
    expect(store.textOf('session-b')).toBe('')
    expect(store.quotesOf('session-b')).toEqual(['quote-only B'])
    expect(store.hasDraft('session-b')).toBe(true)
    expect(store.hasDraft('session-c')).toBe(false)

    // Defensive copy: mutating returned array does not corrupt stored quotes
    const returned = store.quotesOf('session-a')
    returned.push('mutated')
    expect(store.quotesOf('session-a')).toEqual(['quote A1', 'quote A2'])

    // Round-trip restore into a fresh store instance (simulating app restart)
    const restored = new quotes.SessionDraftStore()
    restored.load(store.textSnapshot(), store.quotesSnapshot())
    expect(restored.textOf('session-a')).toBe('draft for A')
    expect(restored.quotesOf('session-a')).toEqual(['quote A1', 'quote A2'])
    expect(restored.quotesOf('session-b')).toEqual(['quote-only B'])

    // Clearing after send prunes the session entry cleanly
    const textsAfterSend = restored.saveText('session-a', '')
    const quotesAfterSend = restored.saveQuotes('session-a', [])
    expect(textsAfterSend['session-a']).toBeUndefined()
    expect(quotesAfterSend['session-a']).toBeUndefined()
    expect(restored.hasDraft('session-a')).toBe(false)
    expect(restored.hasDraft('session-b')).toBe(true)

    // clear() wipes all sessions
    restored.clear()
    expect(restored.textSnapshot()).toEqual({})
    expect(restored.quotesSnapshot()).toEqual({})
    expect(restored.hasDraft('session-b')).toBe(false)
  })

  it('handles Object.prototype property names safely without throwing or leaking functions', () => {
    const store = new quotes.SessionDraftStore()
    for (const key of ['toString', 'constructor', 'valueOf', 'hasOwnProperty', '__proto__']) {
      expect(store.textOf(key)).toBe('')
      expect(store.quotesOf(key)).toEqual([])
      expect(store.hasDraft(key)).toBe(false)
    }

    store.saveText('constructor', 'draft for constructor')
    store.saveQuotes('toString', ['quote for toString'])
    expect(store.textOf('constructor')).toBe('draft for constructor')
    expect(store.hasDraft('constructor')).toBe(true)
    expect(store.quotesOf('toString')).toEqual(['quote for toString'])
    expect(store.hasDraft('toString')).toBe(true)
    expect(store.hasDraft('valueOf')).toBe(false)

    store.clear()
    expect(store.hasDraft('constructor')).toBe(false)
    expect(store.hasDraft('toString')).toBe(false)
  })
})
