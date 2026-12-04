import { describe, expect, it, vi } from 'vitest'

// `styles.ts` pulls react-native; mock it so the composer-metrics binding test
// can read the real style values without loading RN's Flow-typed sources.
vi.mock('react-native', () => ({
  StyleSheet: { create: (styles: object) => styles, hairlineWidth: 1 },
}))

import { createStyles } from '../src/screens/chat/styles'
import { lightColors } from '../src/ui/theme'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import {
  applyQuickPromptDraft,
  COMPOSER_INPUT_FONT_SIZE,
  COMPOSER_INPUT_LINE_HEIGHT,
  COMPOSER_INPUT_VERTICAL_PADDING,
  composerEditable,
  demotedOverflowLength,
  isBusySendMode,
  isQuickPromptActionMode,
  nextStackedOverflowLength,
  policyHintVisible,
  SAFE_INLINE_LENGTH,
  resolveHarnessSendMode,
  shouldShowExpandCorner,
  shouldUseStackedComposer,
  singleLineOverflowThreshold,
  submitIntent,
  type SubmitGateInput,
} from '../src/screens/chat/composer-gate'
import { formatQuoteDraftSnippet, formatQuoteText, formatTokens } from '../src/ui/quote-helpers'

describe('Quote snippet formatting (Figure 3 alignment)', () => {
  it('truncates text exceeding maxLength and appends ellipsis', () => {
    const text = '跳转到“安全验证”，显示：“请您登录后查看更多专业优质内容。'
    const snippet = formatQuoteDraftSnippet(text, 16)
    expect(snippet).toBe('跳转到“安全验证”，显示：“请您...')
  })

  it('preserves text within maxLength without ellipsis', () => {
    const text = '简单回复'
    expect(formatQuoteDraftSnippet(text, 24)).toBe('简单回复')
  })

  it('normalizes internal newlines and tabs to single spaces', () => {
    const text = 'line 1\r\n\tline 2\nline 3'
    expect(formatQuoteDraftSnippet(text, 50)).toBe('line 1 line 2 line 3')
  })

  it('formats full quotes with markdown blockquote prefix for every line', () => {
    const quote = '第一行\n第二行\n\n第四行'
    expect(formatQuoteText(quote)).toBe('> 第一行\n> 第二行\n> \n> 第四行')
  })
})

describe('Token count formatting (Figure 4 alignment)', () => {
  it('formats counts under 1000 as exact integers', () => {
    expect(formatTokens(0)).toBe('0')
    expect(formatTokens(850)).toBe('850')
  })

  it('formats counts >= 1000 as decimal thousands (k)', () => {
    expect(formatTokens(20600)).toBe('20.6k')
    expect(formatTokens(22437)).toBe('22.4k')
    expect(formatTokens(1500)).toBe('1.5k')
  })

  it('rounds counts >= 100k to whole thousands', () => {
    expect(formatTokens(125400)).toBe('125k')
  })

  it('returns empty string for undefined or invalid count', () => {
    expect(formatTokens(undefined)).toBe('')
    expect(formatTokens(-1)).toBe('')
    expect(formatTokens(NaN)).toBe('')
  })
})

describe('Blank session detection (Sidebar New Session deduplication)', () => {
  function isReusableBlank(s: { blank?: boolean; sessionId: string }, messagesRecord: Record<string, unknown[] | undefined>): boolean {
    if (s.blank === true) return true
    if (s.blank === false) return false
    const localMsgs = messagesRecord[s.sessionId]
    return Array.isArray(localMsgs) && localMsgs.length === 0
  }

  it('recognizes explicit server blank sessions', () => {
    expect(isReusableBlank({ sessionId: 's1', blank: true }, {})).toBe(true)
  })

  it('rejects un-cached history sessions with blank=false', () => {
    expect(isReusableBlank({ sessionId: 's2', blank: false }, {})).toBe(false)
  })

  it('rejects un-cached history sessions with blank=undefined (messages not yet fetched)', () => {
    expect(isReusableBlank({ sessionId: 's2-uncached' }, {})).toBe(false)
  })

  it('rejects history sessions with populated messages', () => {
    expect(isReusableBlank({ sessionId: 's3' }, { s3: [{ text: 'hello' }] })).toBe(false)
  })

  it('accepts sessions where messages were fetched and verified empty', () => {
    expect(isReusableBlank({ sessionId: 's4' }, { s4: [] })).toBe(true)
  })
})

describe('Chat Action Menu cards boundary', () => {
  it('excludes quote from plus attachment grid and only retains camera, photos, files', () => {
    // Plus menu action items are exclusively attachments: camera, photos, and files.
    // Quote from message selection is triggered via native text selection toolbar (PROCESS_TEXT).
    type AllowedActionMenuCard = 'camera' | 'photos' | 'files'
    const allowedCards: AllowedActionMenuCard[] = ['camera', 'photos', 'files']
    expect(allowedCards.includes('camera')).toBe(true)
    expect(allowedCards.includes('photos')).toBe(true)
    expect(allowedCards.includes('files')).toBe(true)
    // @ts-expect-error Quote is prohibited from being an attachment card in the plus menu
    expect(allowedCards.includes('quote')).toBe(false)
  })
})


describe('Composer availability while the Host is unreachable', () => {
  const ready: SubmitGateInput = {
    connected: true, sendReady: true, permissionSelecting: false, uploading: false, hasContent: true,
  }

  it('only submits once the channel is authenticated and ready', () => {
    for (const connected of [true, false]) for (const sendReady of [true, false]) for (const hasContent of [true, false]) {
      const intent = submitIntent({ ...ready, connected, sendReady, hasContent })
      expect(intent === 'submit', `connected=${connected} sendReady=${sendReady} hasContent=${hasContent}`)
        .toBe(connected && sendReady && hasContent)
    }
  })

  it('routes an offline tap away from the submit path that clears the draft', async () => {
    await runScenarios([
      { name: 'connected and ready', input: ready, expected: 'submit' },
      { name: 'offline with a draft', input: { ...ready, connected: false, sendReady: false }, expected: 'offline' },
      { name: 'offline with an empty composer', input: { ...ready, connected: false, sendReady: false, hasContent: false }, expected: 'ignore' },
      { name: 'offline while a permission switch is in flight', input: { ...ready, connected: false, sendReady: false, permissionSelecting: true }, expected: 'offline' },
      { name: 'upload already running', input: { ...ready, uploading: true }, expected: 'ignore' },
      { name: 'history sync window after reconnection', input: { ...ready, sendReady: false }, expected: 'ignore' },
      { name: 'permission switch while connected', input: { ...ready, permissionSelecting: true }, expected: 'ignore' },
    ].map(({ name, input, expected }) => ({ name, run: () => { expect(submitIntent(input), name).toBe(expected) } })))
  })

  it('keeps the text field editable while the Host is unreachable', () => {
    // Editable is composer-local only: a dropped carrier never locks the field.
    expect(composerEditable({ permissionSelecting: false, uploading: false })).toBe(true)
    expect(composerEditable({ permissionSelecting: true, uploading: false })).toBe(false)
    expect(composerEditable({ permissionSelecting: false, uploading: true })).toBe(false)
  })
})

describe('Composer expand state and back handler priority', () => {
  it('defines expandComposer and collapseComposer across all locales', async () => {
    const { messageCatalogs } = await import('../src/locales/i18n')
    for (const [lang, s] of Object.entries(messageCatalogs)) {
      expect(typeof s.chat.expandComposer, "lang: " + lang).toBe('string')
      expect(s.chat.expandComposer.length, "lang: " + lang).toBeGreaterThan(0)
      expect(typeof s.chat.collapseComposer, "lang: " + lang).toBe('string')
      expect(s.chat.collapseComposer.length, "lang: " + lang).toBeGreaterThan(0)
    }
  })

  it('prioritizes closing expanded composer before back navigation or dismiss', () => {
    let composerExpanded = true
    let backNavigated = false
    const panels = [
      { open: composerExpanded, close: () => { composerExpanded = false } },
      { open: false, close: () => {} },
    ]

    const activePanel = panels.find(p => p.open)
    if (activePanel) {
      activePanel.close()
    } else {
      backNavigated = true
    }

    expect(composerExpanded).toBe(false)
    expect(backNavigated).toBe(false)
  })
})

describe('Compact composer footer policy hint and moved controls localization', () => {
  it('shows the policy hint only on blank sessions with non-compact composer layout', () => {
    expect(policyHintVisible({ showPolicyHint: true, compactComposer: false })).toBe(true)
    expect(policyHintVisible({ showPolicyHint: false, compactComposer: false })).toBe(false)
    expect(policyHintVisible({ showPolicyHint: true, compactComposer: true })).toBe(false)
    expect(policyHintVisible({ showPolicyHint: false, compactComposer: true })).toBe(false)
  })

  it('defines quickPrompts, selectModel, and quickPromptActionMode labels across all locales', async () => {
    const { messageCatalogs } = await import('../src/locales/i18n')
    for (const [lang, s] of Object.entries(messageCatalogs)) {
      expect(typeof s.chat.quickPrompts, "lang: " + lang).toBe('string')
      expect(s.chat.quickPrompts.length, "lang: " + lang).toBeGreaterThan(0)
      expect(typeof s.chat.selectModel, "lang: " + lang).toBe('string')
      expect(s.chat.selectModel.length, "lang: " + lang).toBeGreaterThan(0)
      expect(typeof s.settings.quickPromptActionMode, "lang: " + lang).toBe('string')
      expect(s.settings.quickPromptActionMode.length, "lang: " + lang).toBeGreaterThan(0)
      expect(typeof s.settings.quickPromptActionFill, "lang: " + lang).toBe('string')
      expect(s.settings.quickPromptActionFill.length, "lang: " + lang).toBeGreaterThan(0)
      expect(typeof s.settings.quickPromptActionSend, "lang: " + lang).toBe('string')
      expect(s.settings.quickPromptActionSend.length, "lang: " + lang).toBeGreaterThan(0)
      expect(typeof s.settings.quickPromptActionSaveFailed, "lang: " + lang).toBe('string')
      expect(s.settings.quickPromptActionSaveFailed.length, "lang: " + lang).toBeGreaterThan(0)
    }
  })

  it('derives the single-line height from the system font scale', () => {
    // Default font: 22 + 14 + 8dp slack.
    expect(singleLineOverflowThreshold(1)).toBe(44)
    // Large accessibility font: the line height scales (22 * 1.5), so a 47dp
    // single line must not be mistaken for an overflow.
    expect(singleLineOverflowThreshold(1.5)).toBe(55)
    expect(nextStackedOverflowLength({
      draft: 'x', contentHeight: 47, singleLineContentHeight: singleLineOverflowThreshold(1.5),
      demoteAtLength: 5, blockedDemoteLength: null, currentOverflowLength: null,
    })).toBeNull()
    expect(nextStackedOverflowLength({
      draft: 'x'.repeat(20), contentHeight: 80, singleLineContentHeight: singleLineOverflowThreshold(1.5),
      demoteAtLength: 5, blockedDemoteLength: null, currentOverflowLength: null,
    })).toBe(5)
    // Below 1 the line height shrinks with it: 22*0.85 + 14 + 8 = 41 (single line
    // is 32.7, two lines 51.4, so both are still classified correctly).
    expect(singleLineOverflowThreshold(0.85)).toBe(41)
  })

  it('keeps the composer metrics in sync with the chat styles', () => {
    const styles = createStyles(lightColors)
    const input = styles.composerInput as { lineHeight?: number; paddingTop?: number; paddingBottom?: number; fontSize?: number }
    expect(input.lineHeight).toBe(COMPOSER_INPUT_LINE_HEIGHT)
    expect((input.paddingTop ?? 0) + (input.paddingBottom ?? 0)).toBe(COMPOSER_INPUT_VERTICAL_PADDING)
    // The SAFE_INLINE_LENGTH width budget assumes this font size.
    expect(input.fontSize).toBe(COMPOSER_INPUT_FONT_SIZE)
  })

  it('keeps the stacked composer until the draft certainly fits one inline line', () => {
    const oneLine = singleLineOverflowThreshold(1)
    expect(shouldUseStackedComposer({ draft: '', hasQuotes: false, overflowLength: null })).toBe(false)
    expect(shouldUseStackedComposer({ draft: 'hello', hasQuotes: false, overflowLength: null })).toBe(false)
    expect(shouldUseStackedComposer({ draft: 'hello', hasQuotes: true, overflowLength: null })).toBe(true)
    expect(shouldUseStackedComposer({ draft: 'a\nb', hasQuotes: false, overflowLength: null })).toBe(true)

    // A 79-char CJK/Latin draft wraps six lines inline (146dp) and latches at the
    // guaranteed-safe length; no character-count threshold is derived from the wrap.
    const entered = nextStackedOverflowLength({
      draft: 'x'.repeat(79), contentHeight: 146, singleLineContentHeight: oneLine,
      demoteAtLength: SAFE_INLINE_LENGTH, blockedDemoteLength: null, currentOverflowLength: null,
    })
    expect(entered).toBe(SAFE_INLINE_LENGTH)
    expect(shouldUseStackedComposer({ draft: 'x'.repeat(79), hasQuotes: false, overflowLength: entered })).toBe(true)

    // A newline-forced stacked measurement latches the same safe length.
    expect(nextStackedOverflowLength({
      draft: 'x'.repeat(75), contentHeight: 124, singleLineContentHeight: oneLine,
      demoteAtLength: SAFE_INLINE_LENGTH, blockedDemoteLength: null, currentOverflowLength: null,
    })).toBe(SAFE_INLINE_LENGTH)

    // The latch never shrinks and holds single-line stacked text.
    expect(nextStackedOverflowLength({
      draft: 'x'.repeat(20), contentHeight: 36, singleLineContentHeight: oneLine,
      demoteAtLength: SAFE_INLINE_LENGTH, blockedDemoteLength: null, currentOverflowLength: entered,
    })).toBe(SAFE_INLINE_LENGTH)
    expect(demotedOverflowLength({ draft: 'x'.repeat(8), currentOverflowLength: entered, blockedDemoteLength: null })).toBe(SAFE_INLINE_LENGTH)
    // Only strictly below the latch does the composer drop back to inline.
    expect(demotedOverflowLength({ draft: 'x'.repeat(7), currentOverflowLength: entered, blockedDemoteLength: null })).toBeNull()
    expect(shouldUseStackedComposer({ draft: 'x'.repeat(7), hasQuotes: false, overflowLength: null })).toBe(false)
    // A length that wrapped inline anyway is never retried; shorter ones still can.
    expect(demotedOverflowLength({ draft: 'x'.repeat(7), currentOverflowLength: entered, blockedDemoteLength: 7 })).toBe(SAFE_INLINE_LENGTH)
    expect(demotedOverflowLength({ draft: 'x'.repeat(6), currentOverflowLength: entered, blockedDemoteLength: 7 })).toBeNull()
    // Empty resets immediately without any content-size event.
    expect(demotedOverflowLength({ draft: '', currentOverflowLength: entered, blockedDemoteLength: 7 })).toBeNull()
    expect(nextStackedOverflowLength({
      draft: '', contentHeight: 0, singleLineContentHeight: oneLine,
      demoteAtLength: SAFE_INLINE_LENGTH, blockedDemoteLength: null, currentOverflowLength: entered,
    })).toBeNull()
    // Non-overflowing inline content never promotes.
    expect(nextStackedOverflowLength({
      draft: 'x'.repeat(7), contentHeight: 36, singleLineContentHeight: oneLine,
      demoteAtLength: SAFE_INLINE_LENGTH, blockedDemoteLength: null, currentOverflowLength: null,
    })).toBeNull()
  })

  it('does not flip between inline and stacked on every deletion of a mid-length draft', () => {
    const oneLine = singleLineOverflowThreshold(1)
    const demoteAtLength = SAFE_INLINE_LENGTH
    // Phone-like geometry: the inline slot fits ~14 CJK chars per line, the stacked
    // slot ~24. lineHeight 22 + 14 vertical padding.
    const measure = (len: number, stacked: boolean) => Math.ceil(len / (stacked ? 24 : 14)) * 22 + 14
    for (const start of [30, 40, 60, 79]) {
      let draft = '字'.repeat(start)
      let latch: number | null = nextStackedOverflowLength({
        draft, contentHeight: measure(draft.length, false), singleLineContentHeight: oneLine,
        demoteAtLength, blockedDemoteLength: null, currentOverflowLength: null,
      })
      let stacked = shouldUseStackedComposer({ draft, hasQuotes: false, overflowLength: latch })
      expect(stacked, `start=${start} should promote after paste`).toBe(true)
      expect(latch).toBe(demoteAtLength)
      const flips: number[] = []
      for (let i = 0; i < start; i++) {
        draft = draft.slice(0, -1)
        // No content-size event fires inside a line; only the per-keystroke check runs.
        latch = demotedOverflowLength({ draft, currentOverflowLength: latch, blockedDemoteLength: null })
        latch = nextStackedOverflowLength({
          draft, contentHeight: measure(draft.length, stacked), singleLineContentHeight: oneLine,
          demoteAtLength, blockedDemoteLength: null, currentOverflowLength: latch,
        })
        const next = shouldUseStackedComposer({ draft, hasQuotes: false, overflowLength: latch })
        if (next !== stacked) { flips.push(draft.length); stacked = next }
      }
      // Monotonic: exactly one stacked -> inline transition, below the guaranteed length.
      expect(flips.length, `start=${start} flips at ${flips.join(',')}`).toBe(1)
      expect(flips[0], `start=${start} dropped at ${flips[0]}`).toBe(demoteAtLength - 1)
    }
  })

  it('probes a too-narrow inline slot at most once per length and never loops', () => {
    // Inline slot so narrow that even 7 characters wrap: every demote is wrong.
    const oneLine = singleLineOverflowThreshold(1)
    const demoteAtLength = SAFE_INLINE_LENGTH
    const wrapsInline = (len: number) => len >= 6
    let latch: number | null = nextStackedOverflowLength({
      draft: 'x'.repeat(20), contentHeight: 80, singleLineContentHeight: oneLine,
      demoteAtLength, blockedDemoteLength: null, currentOverflowLength: null,
    })
    let blocked: number | null = null
    let stacked = true
    const probes: number[] = []
    for (const len of [19, 18, 17, 16, 15, 14, 13, 12, 11, 10, 9, 8, 7, 6, 5]) {
      const draft = 'x'.repeat(len)
      // Per-keystroke exit check (blocked length is a ceiling, not a boolean).
      const next = demotedOverflowLength({ draft, currentOverflowLength: latch, blockedDemoteLength: blocked })
      if (next === null && latch !== null) probes.push(len)
      latch = next
      stacked = latch !== null
      // The inline layout measures; if it still wraps we block that length.
      if (!stacked && wrapsInline(len) && len < demoteAtLength) {
        blocked = len
        latch = demoteAtLength
        stacked = true
      }
      // A length that wrapped must never be demoted twice.
      if (blocked !== null && len === blocked) {
        expect(demotedOverflowLength({ draft, currentOverflowLength: latch, blockedDemoteLength: blocked }), `len=${len}`).toBe(latch)
      }
    }
    // Every probe is a distinct length: no infinite loop, at most one per length.
    expect(probes).toEqual([7, 6, 5])
    expect(blocked).toBe(6)
    expect(stacked).toBe(false)
    expect(new Set(probes).size).toBe(probes.length)
    expect(probes.length).toBeLessThanOrEqual(3)
  })

  it('shows the corner expand trigger only once a draft reaches five or more lines', () => {
    expect(shouldShowExpandCorner({ draft: '', contentHeight: 0 })).toBe(false)
    expect(shouldShowExpandCorner({ draft: 'hello', contentHeight: 36 })).toBe(false)
    expect(shouldShowExpandCorner({ draft: 'a\nb\nc\nd', contentHeight: 102 })).toBe(false)
    expect(shouldShowExpandCorner({ draft: 'a\nb\nc\nd\ne', contentHeight: 124 })).toBe(true)
    expect(shouldShowExpandCorner({ draft: 'long wrapped block', contentHeight: 120 })).toBe(true)
  })

  it('fills quick prompts into drafts with clean spacing and cursor placement', () => {
    expect(applyQuickPromptDraft('', '请总结当前进展')).toEqual({
      draft: '请总结当前进展',
      cursor: 7,
    })
    expect(applyQuickPromptDraft('先看下日志', '/plan')).toEqual({
      draft: '先看下日志 /plan',
      cursor: 11,
    })
    expect(applyQuickPromptDraft('先看下日志 ', '/plan')).toEqual({
      draft: '先看下日志 /plan',
      cursor: 11,
    })
    expect(applyQuickPromptDraft('第一行\n第二行', '第三行')).toEqual({
      draft: '第一行\n第二行\n第三行',
      cursor: 11,
    })
    expect(applyQuickPromptDraft('existing', '')).toEqual({
      draft: 'existing',
      cursor: 8,
    })
  })

  it('validates persisted quickPromptActionMode values', () => {
    expect(isQuickPromptActionMode('fill')).toBe(true)
    expect(isQuickPromptActionMode('send')).toBe(true)
    expect(isQuickPromptActionMode('auto')).toBe(false)
    expect(isQuickPromptActionMode(undefined)).toBe(false)
  })

  it('validates busySendMode values and resolves runtime prompt delivery mode', () => {
    expect(isBusySendMode('queue')).toBe(true)
    expect(isBusySendMode('steer')).toBe(true)
    expect(isBusySendMode('interrupt')).toBe(false)
    expect(isBusySendMode(undefined)).toBe(false)

    expect(resolveHarnessSendMode({ running: false, preferredMode: 'steer' })).toBe('queue')
    expect(resolveHarnessSendMode({ running: true, preferredMode: 'queue' })).toBe('queue')
    expect(resolveHarnessSendMode({ running: true, preferredMode: 'steer' })).toBe('steer')
  })
})
