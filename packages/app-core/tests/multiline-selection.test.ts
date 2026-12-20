import fs from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import { describe, expect, it, vi } from 'vitest'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'

vi.hoisted(() => {
  ;(globalThis as { __DEV__?: boolean }).__DEV__ = false
})

vi.mock('react-native', () => ({
  AccessibilityInfo: {
    isReduceMotionEnabled: vi.fn(async () => false),
    addEventListener: vi.fn(() => ({ remove: () => undefined })),
    announceForAccessibility: vi.fn(),
  },
  ActivityIndicator: 'ActivityIndicator',
  Alert: { alert: vi.fn() },
  Animated: {
    Value: class {
      constructor(public value: number) {}
      interpolate() { return this.value }
    },
    View: 'Animated.View',
    Text: 'Animated.Text',
    loop: () => ({ start: () => undefined, stop: () => undefined }),
    sequence: () => ({}),
    timing: () => ({}),
  },
  DeviceEventEmitter: {
    addListener: vi.fn(() => ({ remove: () => undefined })),
  },
  Image: 'Image',
  Linking: { openURL: vi.fn(async () => true), canOpenURL: vi.fn(async () => true) },
  Modal: 'Modal',
  NativeModules: {},
  Platform: {
    OS: 'android',
    select: <T,>(spec: { default?: T; android?: T; ios?: T }) => spec.android ?? spec.default,
  },
  Pressable: 'Pressable',
  ScrollView: 'ScrollView',
  StyleSheet: {
    create: <T,>(styles: T) => styles,
    hairlineWidth: 1,
  },
  Text: 'Text',
  TextInput: 'TextInput',
  View: 'View',
  findNodeHandle: vi.fn(() => null),
  useColorScheme: () => 'light',
  useWindowDimensions: () => ({ width: 390, height: 844, scale: 3, fontScale: 1 }),
}))

vi.mock('react-native-svg', () => ({ default: 'Svg', Path: 'Path', SvgXml: 'SvgXml' }))
vi.mock('react-native-webview', () => ({ WebView: 'WebView' }))
vi.mock('react-native-safe-area-context', () => ({
  SafeAreaView: 'SafeAreaView',
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}))
vi.mock('expo-clipboard', () => ({ setStringAsync: vi.fn(async () => true) }))
vi.mock('expo-crypto', () => ({ getRandomBytes: (n: number) => new Uint8Array(n) }))
vi.mock('expo-file-system', () => ({}))
vi.mock('expo-file-system/legacy', () => ({}))
vi.mock('expo-secure-store', () => ({}))
vi.mock('expo-haptics', () => ({ ImpactFeedbackStyle: { Light: 'light' }, impactAsync: vi.fn(async () => undefined) }))
vi.mock('expo-system-ui', () => ({ setBackgroundColorAsync: vi.fn(async () => undefined) }))
vi.mock('expo-blur', () => ({ BlurView: 'BlurView' }))
vi.mock('expo-localization', () => ({ getLocales: () => [{ languageTag: 'zh-CN', languageCode: 'zh' }] }))
vi.mock('lucide-react-native', () => new Proxy({}, {
  get: (_target, prop) => (prop === '__esModule' ? true : prop === 'then' ? undefined : String(prop)),
  has: (_target, prop) => prop !== 'then',
}))
vi.mock('../src/ui/mermaid/mermaid-block', () => ({ MermaidBlock: 'MermaidBlock' }))
vi.mock('../src/state/store', () => ({
  useAppStore: Object.assign(
    (selector: (state: Record<string, unknown>) => unknown) => selector({}),
    { getState: () => ({}) },
  ),
}))

import type { ParsedDiffHunk } from '../src/lib/unified-diff'
import {
  ANDROID_SPLIT_LINE_COUNT_THRESHOLD,
  ANDROID_SPLIT_STYLED_SPAN_THRESHOLD,
  countRenderedStyledSpans,
  shouldSplitCodeBlockByLine,
} from '../src/ui/code-block'
import { parseMarkdownBlocks } from '../src/ui/markdown'
import {
  extractAndroidBlockSelection,
  markdownToSelectableText,
  projectDiffHunkSelectableText,
  projectSelectionParts,
  resolveSelectionAnchorRange,
  stripAndroidLinkGlyphs,
} from '../src/ui/selection-helpers'
import {
  DARK_CODE_PALETTE,
  LIGHT_CODE_PALETTE,
  highlightCode,
  partitionHighlightedCodeTokens,
} from '../src/ui/syntax-highlight'

const testDir = path.dirname(fileURLToPath(import.meta.url))

function loadMainActivityActionModePatch(): (contents: string) => string {
  const pluginPath = path.resolve(testDir, '../../../apps/android/plugins/with-remote-foreground-service.js')
  const source = fs.readFileSync(pluginPath, 'utf8')
  const pluginRequire = createRequire(pluginPath)
  const mod = { exports: {} as { applyMainActivityActionModePatch?: (contents: string) => string } }
  const fn = vm.runInThisContext(
    `(function(require, module, exports, __dirname, __filename) { ${source}\n})`,
    { filename: pluginPath },
  ) as (
    req: NodeRequire,
    m: typeof mod,
    exp: typeof mod.exports,
    dir: string,
    file: string,
  ) => void
  fn(pluginRequire, mod, mod.exports, path.dirname(pluginPath), pluginPath)
  if (typeof mod.exports.applyMainActivityActionModePatch !== 'function') {
    throw new Error('applyMainActivityActionModePatch export missing')
  }
  return mod.exports.applyMainActivityActionModePatch
}

const applyMainActivityActionModePatch = loadMainActivityActionModePatch()

describe('multiline text selection helpers', () => {
  it('keeps an Android sub-selection in the originating response after Markdown projection', () => {
    const parts = ['**同一句话**', '同一句话', '最后一段']
    const { raw, plain, messageRange } = projectSelectionParts(parts, 1, text => markdownToSelectableText(text, parseMarkdownBlocks))
    expect(raw).toBe(parts.join('\n\n'))
    expect(plain).toBe('同一句话\n\n同一句话\n\n最后一段')
    const range = resolveSelectionAnchorRange(plain, { blockText: '同一句话', selStart: 1, selEnd: 3, messageRange })
    expect(range).toEqual({ start: 7, end: 9 })
    expect(plain.slice(range.start)).toBe('一句话\n\n最后一段')
  })

  it('projects Markdown AST into clean readable plain text', async () => {
    await runScenarios([
      {
        name: 'headings, paragraphs, inline emphasis, named links, and bare URLs',
        run: () => {
          const md = [
            '# Title',
            '',
            'Visit [Docs](https://example.com/docs) and **bold** `code` https://example.com/full/path?a=1',
          ].join('\n')
          expect(markdownToSelectableText(md, parseMarkdownBlocks)).toBe([
            'Title',
            '',
            'Visit Docs and bold code https://example.com/full/path?a=1',
          ].join('\n'))
        },
      },
      {
        name: 'bullet, ordered, task, and nested lists including list-first nested items',
        run: () => {
          const md = [
            '- alpha',
            '  - nested',
            '- - nested first',
            '- [x] done',
            '- [ ] todo',
            '',
            '3. third',
            '4. fourth',
          ].join('\n')
          expect(markdownToSelectableText(md, parseMarkdownBlocks)).toBe([
            '• alpha',
            '  • nested',
            '•',
            '  • nested first',
            '[x] done',
            '[ ] todo',
            '',
            '3. third',
            '4. fourth',
          ].join('\n'))
        },
      },
      {
        name: 'tables omit delimiter row and separate columns by tab',
        run: () => {
          const md = [
            '| Name | Score |',
            '| --- | ---: |',
            '| Alice | 100 |',
            '| Bob | 95 |',
          ].join('\n')
          expect(markdownToSelectableText(md, parseMarkdownBlocks)).toBe([
            'Name\tScore',
            'Alice\t100',
            'Bob\t95',
          ].join('\n'))
        },
      },
      {
        name: 'fenced code blocks drop fences while preserving indentation and multiline breaks',
        run: () => {
          const md = [
            'Example:',
            '',
            '```ts',
            'function add(a: number, b: number) {',
            '  return a + b',
            '}',
            '```',
          ].join('\n')
          expect(markdownToSelectableText(md, parseMarkdownBlocks)).toBe([
            'Example:',
            '',
            'function add(a: number, b: number) {',
            '  return a + b',
            '}',
          ].join('\n'))
        },
      },
      {
        name: 'callouts and blockquotes preserve structure without leading > markers',
        run: () => {
          const md = [
            '> [!WARNING] Watch out',
            '> First line',
            '>',
            '> Second paragraph',
          ].join('\n')
          expect(markdownToSelectableText(md, parseMarkdownBlocks)).toBe([
            'Watch out',
            'First line',
            '',
            'Second paragraph',
          ].join('\n'))
        },
      },
    ])
  })

  it('strips Android link glyphs without drifting selection offsets and resolves anchors', async () => {
    const icon = '\u2066\uE008\u2069\u00a0'

    await runScenarios([
      {
        name: 'multiple link icons before selection keep exact cleaned sub-selection offsets',
        run: () => {
          const block = `See ${icon}Alpha and ${icon}Beta then target word.`
          const targetStart = block.indexOf('target word')
          const targetEnd = targetStart + 'target word'.length
          const extracted = extractAndroidBlockSelection(block, targetStart, targetEnd)
          expect(extracted.cleanBlock).toBe('See Alpha and Beta then target word.')
          expect(extracted.cleanSelected).toBe('target word')
          expect(extracted.cleanBlock.slice(extracted.subStart, extracted.subEnd)).toBe('target word')
          expect(stripAndroidLinkGlyphs(block)).toBe(extracted.cleanBlock)
        },
      },
      {
        name: 'reversed and out-of-bounds native selection indices clamp safely',
        run: () => {
          const block = `${icon}Hello world`
          const extracted = extractAndroidBlockSelection(block, 999, block.indexOf('world'))
          expect(extracted.cleanSelected).toBe('world')
          expect(extracted.cleanBlock.slice(extracted.subStart, extracted.subEnd)).toBe('world')
        },
      },
      {
        name: 'keeps both UTF-16 endpoints of an Android selection across blocks',
        run: () => {
          const blockText = 'one apple\n\ntwo pears'
          const fullText = 'intro\n\n' + blockText + '\n\nend'
          const range = resolveSelectionAnchorRange(fullText, { blockText, selStart: 4, selEnd: 14 })
          expect(fullText.slice(range.start, range.end)).toBe('apple\n\ntwo')
        },
      },
      {
        name: 'disambiguates repeated words across paragraphs via block anchor',
        run: () => {
          const fullText = 'First block value.\n\nSecond block value.\n\nThird block.'
          const block = 'Second block value.'
          const start = block.indexOf('value')
          const range = resolveSelectionAnchorRange(fullText, {
            blockText: block,
            selStart: start,
            selEnd: start + 'value'.length,
          })
          expect(fullText.slice(range.start, range.end)).toBe('value')
          expect(range.start).toBe(fullText.indexOf('Second block value.') + start)
        },
      },
      {
        name: 'falls back to selectedText hint when switching to Markdown source mode',
        run: () => {
          const rawMd = 'Intro\n\nUse **important phrase** here.'
          const range = resolveSelectionAnchorRange(rawMd, {
            blockText: 'Use important phrase here.',
            selectedText: 'important phrase',
          })
          expect(rawMd.slice(range.start, range.end)).toBe('important phrase')
        },
      },
      {
        name: 'CRLF newlines before selection do not drift raw UTF-16 offsets',
        run: () => {
          const block = `line1\r\n${icon}line2\r\ntarget`
          const start = block.indexOf('target')
          const extracted = extractAndroidBlockSelection(block, start, start + 'target'.length)
          expect(extracted.cleanBlock).toBe('line1\nline2\ntarget')
          expect(extracted.cleanSelected).toBe('target')
          expect(extracted.cleanBlock.slice(extracted.subStart, extracted.subEnd)).toBe('target')
        },
      },
      {
        name: 'identical first and last lines still span the full multiline block on fallback',
        run: () => {
          const fullText = 'Intro\n\n---\nmiddle content\n---\n\nOutro'
          const range = resolveSelectionAnchorRange(fullText, {
            blockText: '---\nmiddle modified\n---',
          })
          expect(fullText.slice(range.start, range.end)).toBe('---\nmiddle content\n---')
        },
      },
      {
        name: 'falls back to full text when anchor cannot match and when anchor is omitted',
        run: () => {
          const fullText = 'Line one\n\nLine two'
          expect(resolveSelectionAnchorRange(fullText)).toEqual({ start: 0, end: fullText.length })
          expect(resolveSelectionAnchorRange(fullText, { blockText: 'nonexistent text' })).toEqual({
            start: 0,
            end: fullText.length,
          })
        },
      },
      {
        name: 'does not widen a small sub-selection when rendered block misses the projection',
        run: () => {
          // Rendered list item text has no "1. " marker / different spacing than
          // the projected plain text, so exact block match fails. The user's
          // two-character drag must still land on those characters, not span
          // the whole block or the whole message.
          const fullText = 'Intro paragraph here.\n\n1. First task item\n2. Second task item\n\nClosing line.'
          const block = 'Second task item'
          const start = block.indexOf('task')
          const range = resolveSelectionAnchorRange(fullText, {
            blockText: block,
            selStart: start,
            selEnd: start + 2,
          })
          expect(fullText.slice(range.start, range.end)).toBe('ta')
          expect(range.start).toBe(fullText.indexOf('Second') + start)
        },
      },
      {
        name: 'resolves a repeated snippet to the occurrence inside the originating block',
        run: () => {
          const fullText = 'alpha beta gamma\n\ndelta epsilon zeta\n\neta theta beta kappa'
          const block = 'eta theta beta kappa'
          const start = block.indexOf('beta')
          const range = resolveSelectionAnchorRange(fullText, {
            blockText: `${block} (rendered suffix mismatch)`,
            selStart: start,
            selEnd: start + 'beta'.length,
          })
          expect(fullText.slice(range.start, range.end)).toBe('beta')
          expect(range.start).toBe(fullText.indexOf('eta theta beta') + start)
        },
      },
    ])
  })

  it('projects diff hunks cleanly without interleaving deleted and added lines', async () => {
    await runScenarios([
      {
        name: 'modified hunk emits only context + add lines in codeText and full unified lines in diffText',
        run: () => {
          const hunk: ParsedDiffHunk = {
            header: '@@ -1,4 +1,4 @@',
            oldStart: 1,
            oldCount: 4,
            newStart: 1,
            newCount: 4,
            context: 'fn demo()',
            lines: [
              { kind: 'context', content: 'const a = 1', oldLine: 1, newLine: 1 },
              { kind: 'del', content: 'const b = 2', oldLine: 2 },
              { kind: 'add', content: 'const b = 42', newLine: 2 },
              { kind: 'meta', content: '\\ No newline at end of file' },
            ],
          }
          const projected = projectDiffHunkSelectableText(hunk, false)
          expect(projected.codeText).toBe('const a = 1\nconst b = 42')
          expect(projected.diffText).toBe([
            '@@ -1,4 +1,4 @@ fn demo()',
            ' const a = 1',
            '-const b = 2',
            '+const b = 42',
            '\\ No newline at end of file',
          ].join('\n'))
        },
      },
      {
        name: 'deleted file or pure-deletion hunk emits context + del lines in codeText',
        run: () => {
          const pureDelHunk: ParsedDiffHunk = {
            header: '@@ -1,2 +0,0 @@',
            oldStart: 1,
            oldCount: 2,
            newStart: 0,
            newCount: 0,
            lines: [
              { kind: 'del', content: 'line one', oldLine: 1 },
              { kind: 'del', content: 'line two', oldLine: 2 },
            ],
          }
          expect(projectDiffHunkSelectableText(pureDelHunk, false).codeText).toBe('line one\nline two')

          const mixedDeletedFile: ParsedDiffHunk = {
            header: '@@ -1,2 +0,0 @@',
            oldStart: 1,
            oldCount: 2,
            newStart: 0,
            newCount: 0,
            lines: [
              { kind: 'context', content: 'kept', oldLine: 1, newLine: 1 },
              { kind: 'del', content: 'removed', oldLine: 2 },
              { kind: 'add', content: 'ignored', newLine: 2 },
            ],
          }
          expect(projectDiffHunkSelectableText(mixedDeletedFile, true).codeText).toBe('kept\nremoved')
        },
      },
    ])
  })

  it('folds plain-colored tokens and splits only large Android code blocks', async () => {
    await runScenarios([
      {
        name: 'function and operator tokens sharing plain ink are excluded from styled span counts',
        run: () => {
          const code = 'const sum = compute(a + b - c)'
          const tokens = highlightCode(code, 'ts')
          expect(tokens.some(t => t.kind === 'function')).toBe(true)
          expect(tokens.some(t => t.kind === 'operator')).toBe(true)
          const lightStyled = countRenderedStyledSpans(tokens, LIGHT_CODE_PALETTE)
          const darkStyled = countRenderedStyledSpans(tokens, DARK_CODE_PALETTE)
          const nonPlainRaw = tokens.filter(t => t.kind !== 'plain' && t.text.trim().length > 0).length
          expect(lightStyled).toBeLessThan(nonPlainRaw)
          expect(darkStyled).toBeLessThan(nonPlainRaw)
        },
      },
      {
        name: 'medium code block stays unsplit while oversized code block triggers lossless chunking',
        run: () => {
          const medium = Array.from({ length: 16 }, (_, i) => `const x${i} = helper(${i}) + 1`).join('\n')
          const mediumTokens = highlightCode(medium, 'ts')
          expect(mediumTokens.length).toBeGreaterThan(24)
          expect(shouldSplitCodeBlockByLine(mediumTokens, LIGHT_CODE_PALETTE)).toBe(false)

          const tallLines = Array.from(
            { length: ANDROID_SPLIT_LINE_COUNT_THRESHOLD + 5 },
            (_, i) => `const row${i} = ${i}`,
          )
          const tallCode = tallLines.join('\n')
          const tallTokens = highlightCode(tallCode, 'ts')
          expect(shouldSplitCodeBlockByLine(tallTokens, LIGHT_CODE_PALETTE)).toBe(true)
          expect(
            partitionHighlightedCodeTokens(tallTokens)
              .map(chunk => chunk.map(t => t.text).join(''))
              .join('\n'),
          ).toBe(tallCode)

          const denseCode = Array.from(
            { length: 20 },
            (_, i) => `const k${i}: string = "v${i}"`,
          ).join('\n')
          const denseTokens = highlightCode(denseCode, 'ts')
          expect(countRenderedStyledSpans(denseTokens, DARK_CODE_PALETTE)).toBeLessThanOrEqual(
            ANDROID_SPLIT_STYLED_SPAN_THRESHOLD,
          )
        },
      },
    ])
  })

  it('patches Android MainActivity ActionMode logic idempotently across legacy and repeated runs', () => {
    const legacyMainActivity = [
      'package io.github.liguobao.dshremote',
      'class MainActivity : ReactActivity() {',
      '  override fun getMainComponentName(): String = "main"',
      '  private fun reorderActionModeMenu(menu: android.view.Menu) {}',
      '  override fun onActionModeStarted(mode: android.view.ActionMode?) {',
      '    super.onActionModeStarted(mode)',
      '  }',
      '  override fun onWindowStartingActionMode(callback: android.view.ActionMode.Callback?, type: Int): android.view.ActionMode? {',
      '    return super.onWindowStartingActionMode(callback, type)',
      '  }',
      '}',
      '',
    ].join('\n')

    const once = applyMainActivityActionModePatch(legacyMainActivity)
    const twice = applyMainActivityActionModePatch(once)
    expect(once).toContain('EXPAND_SELECTION_MENU_ID')
    expect(twice).toBe(once)
    expect(once.match(/override fun onActionModeStarted/g)?.length).toBe(1)
    expect(once.match(/override fun onWindowStartingActionMode/g)?.length).toBe(1)
    // The expand item is only injected for floating ActionModes.
    expect(once).toContain('allowExpand: Boolean = false')
    expect(once).toContain('val allowExpand = currentMode.type == android.view.ActionMode.TYPE_FLOATING')
    expect(once).toContain('reorderActionModeMenu(it, actionModeOriginViewRef?.get(), allowExpand)')
    expect(once).toContain(
      'val shouldShowExpand = allowExpand && !isEditable && RemoteProcessTextModule.canExpandSelection',
    )
    expect(once).toContain('reorderActionModeMenu(menu, actionModeOriginViewRef?.get(), true)')
    // DecorView builds FloatingActionMode with its own wrapper around the
    // TextView callback, so the Activity-level callback wrapper never sees
    // clicks (super returns null for TYPE_FLOATING). The expand item must be
    // intercepted via OnMenuItemClickListener, which MenuItemImpl.invoke
    // consults before dispatching to the mode callback, and the active mode
    // must be retained so the click can finish it.
    expect(once).toContain('expandItem.setOnMenuItemClickListener')
    expect(once).toContain('emitExpandSelectionForCurrentSelection(origin)')
    expect(once).toContain('activeActionModeRef = java.lang.ref.WeakReference(currentMode)')
    expect(once).toContain('mode?.finish()')
    expect(once).toContain('RemoteProcessTextModule.emitExpandSelection(rawText, s, e)')
  })
})
