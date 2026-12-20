import { buildChatSearchIndex, createChatSearchIndexer } from '../src/screens/chat/chat-search'
import type { DisplayChatSection } from '../src/screens/chat/transcript-chunks'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.hoisted(() => {
  ;(globalThis as { __DEV__?: boolean }).__DEV__ = false
})

vi.mock('react-native', () => ({
  AccessibilityInfo: {
    isReduceMotionEnabled: vi.fn(async () => false),
    addEventListener: vi.fn(() => ({ remove: () => undefined })),
  },
  ActivityIndicator: 'ActivityIndicator',
  Alert: { alert: vi.fn() },
  Animated: {
    Value: class {
      constructor(public value: number) {}
      interpolate() {
        return this.value
      }
    },
    View: 'Animated.View',
    Text: 'Animated.Text',
    loop: () => ({ start: () => undefined, stop: () => undefined }),
    sequence: () => ({}),
    timing: () => ({}),
  },
  Image: 'Image',
  Linking: {
    openURL: vi.fn(async () => true),
    canOpenURL: vi.fn(async () => true),
  },
  Modal: 'Modal',
  NativeModules: {},
  Platform: {
    OS: 'ios',
    select: <T,>(spec: { default?: T; android?: T; ios?: T }) => spec.ios ?? spec.default,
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
  useColorScheme: () => 'light',
  useWindowDimensions: () => ({ width: 390, height: 844, scale: 3, fontScale: 1 }),
}))

vi.mock('react-native-svg', () => ({
  default: 'Svg',
  Path: 'Path',
  SvgXml: 'SvgXml',
}))

vi.mock('react-native-webview', () => ({
  WebView: 'WebView',
}))

vi.mock('react-native-safe-area-context', () => ({
  SafeAreaView: 'SafeAreaView',
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}))

vi.mock('expo-clipboard', () => ({
  setStringAsync: vi.fn(async () => true),
}))

vi.mock('expo-crypto', () => ({
  getRandomBytes: (n: number) => new Uint8Array(n),
}))

vi.mock('expo-file-system', () => ({}))
vi.mock('expo-file-system/legacy', () => ({}))
vi.mock('expo-secure-store', () => ({}))

vi.mock('expo-haptics', () => ({
  ImpactFeedbackStyle: { Light: 'light' },
  impactAsync: vi.fn(async () => undefined),
}))

vi.mock('expo-system-ui', () => ({
  setBackgroundColorAsync: vi.fn(async () => undefined),
}))

vi.mock('expo-blur', () => ({
  BlurView: 'BlurView',
}))

vi.mock('expo-localization', () => ({
  getLocales: () => [{ languageTag: 'en-US', languageCode: 'en' }],
}))

vi.mock('lucide-react-native', () => new Proxy({}, {
  get: (_target, prop) => {
    if (prop === '__esModule') return true
    if (prop === 'then') return undefined
    return String(prop)
  },
  has: (_target, prop) => prop !== 'then',
}))

vi.mock('../src/ui/mermaid/mermaid-block', () => ({
  MermaidBlock: 'MermaidBlock',
}))

vi.mock('../src/state/store', () => ({
  useAppStore: Object.assign(
    (selector: (state: Record<string, unknown>) => unknown) => selector({}),
    { getState: () => ({}) },
  ),
}))

import {
  MAX_MARKDOWN_CACHE_ENTRIES,
  parseMarkdownBlocks,
  parser,
  type BlockParseCache,
  type MarkdownNode,
} from '../src/ui/markdown'

interface SerializedToken {
  type: string
  tag: string
  content: string
  markup: string
  info: string
  attrs: [string, string][] | null
  inlineChildren: SerializedToken[] | null
}

interface SerializedNode {
  key: number
  token: SerializedToken
  children: SerializedNode[]
}

function serializeInlineTokens(tokens: MarkdownNode['token']['children']): SerializedToken[] | null {
  if (!tokens) return null
  return tokens.map(tok => ({
    type: tok.type,
    tag: tok.tag,
    content: tok.content,
    markup: tok.markup,
    info: tok.info,
    attrs: tok.attrs ? tok.attrs.map(([k, v]) => [k, v] as [string, string]) : null,
    inlineChildren: serializeInlineTokens(tok.children),
  }))
}

function serializeAst(nodes: readonly MarkdownNode[]): SerializedNode[] {
  return nodes.map(node => ({
    key: node.key,
    token: {
      type: node.token.type,
      tag: node.token.tag,
      content: node.token.content,
      markup: node.token.markup,
      info: node.token.info,
      attrs: node.token.attrs ? node.token.attrs.map(([k, v]) => [k, v] as [string, string]) : null,
      inlineChildren: serializeInlineTokens(node.token.children),
    },
    children: serializeAst(node.children),
  }))
}

function collectLinkHrefs(nodes: readonly MarkdownNode[]): string[] {
  const hrefs: string[] = []
  function walk(list: readonly MarkdownNode[]) {
    for (const node of list) {
      if (node.token.type === 'inline' && node.token.children) {
        for (const child of node.token.children) {
          if (child.type === 'link_open') {
            const href = child.attrGet('href')
            if (href !== null) hrefs.push(href)
          }
        }
      }
      if (node.children.length > 0) walk(node.children)
    }
  }
  walk(nodes)
  return hrefs
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('closed-block MarkdownNode identity reuse', () => {
  it('reuses closed block nodes after fenced code blocks containing `]:`', () => {
    const cacheRef: { current: BlockParseCache | undefined } = { current: undefined }
    const base = [
      'Intro paragraph.',
      '',
      '```ts',
      'type IndexMap = { [key: string]: number }',
      'const tuple: [string]: unknown = [] as never',
      '```',
      '',
      'Tail paragraph',
    ].join('\n')

    const initial = parseMarkdownBlocks(base, cacheRef)
    expect(initial).toHaveLength(3)
    expect(initial[1]!.token.type).toBe('fence')
    expect(cacheRef.current?.hasLinkRefDefs).toBe(false)
    expect(cacheRef.current?.hasUnclosedMathOpener).toBe(false)

    const parseSpy = vi.spyOn(parser, 'parse')
    const nextText = `${base} with more streaming tokens.`
    const next = parseMarkdownBlocks(nextText, cacheRef)

    expect(parseSpy).toHaveBeenCalledTimes(1)
    expect(parseSpy.mock.calls[0]![0]).toBe('Tail paragraph with more streaming tokens.')
    expect(next).toHaveLength(3)
    expect(next[0]).toBe(initial[0])
    expect(next[1]).toBe(initial[1])
    expect(next[2]).not.toBe(initial[2])
  })

  it('reuses closed block nodes after indented code blocks containing `]:` and `$$`', () => {
    const cacheRef: { current: BlockParseCache | undefined } = { current: undefined }
    const base = [
      'Before indented code.',
      '',
      '    const map: { [k: string]: string } = {}',
      '    const cost = "$$100"',
      '',
      'Streaming tail',
    ].join('\n')

    const initial = parseMarkdownBlocks(base, cacheRef)
    expect(initial).toHaveLength(3)
    expect(initial[1]!.token.type).toBe('code_block')
    expect(cacheRef.current?.hasLinkRefDefs).toBe(false)
    expect(cacheRef.current?.hasUnclosedMathOpener).toBe(false)

    const parseSpy = vi.spyOn(parser, 'parse')
    const next = parseMarkdownBlocks(`${base} continues.`, cacheRef)

    expect(parseSpy).toHaveBeenCalledTimes(1)
    expect(parseSpy.mock.calls[0]![0]).toBe('Streaming tail continues.')
    expect(next[0]).toBe(initial[0])
    expect(next[1]).toBe(initial[1])
  })

  it('reuses closed block nodes after closed `$$` and `\\[` display math blocks', () => {
    const cacheRef: { current: BlockParseCache | undefined } = { current: undefined }
    const base = [
      'First paragraph.',
      '',
      '$$',
      'E = mc^2',
      '$$',
      '',
      '\\[',
      '\\int_0^1 x^2 \\, dx = \\frac{1}{3}',
      '\\]',
      '',
      'Conclusion',
    ].join('\n')

    const initial = parseMarkdownBlocks(base, cacheRef)
    expect(initial).toHaveLength(4)
    expect(initial[1]!.token.type).toBe('math_block')
    expect(initial[2]!.token.type).toBe('math_block')
    expect(cacheRef.current?.hasUnclosedMathOpener).toBe(false)

    const parseSpy = vi.spyOn(parser, 'parse')
    const next = parseMarkdownBlocks(`${base} grows incrementally.`, cacheRef)

    expect(parseSpy).toHaveBeenCalledTimes(1)
    expect(parseSpy.mock.calls[0]![0]).toBe('Conclusion grows incrementally.')
    expect(next).toHaveLength(4)
    expect(next[0]).toBe(initial[0])
    expect(next[1]).toBe(initial[1])
    expect(next[2]).toBe(initial[2])
    expect(next[3]).not.toBe(initial[3])
  })
})

describe('AST equivalence with full-document parses', () => {
  it('matches fresh full-document parses across streaming chunks with code, math, and prose', () => {
    const chunks = [
      '# Title\n\n',
      'First paragraph.\n\n',
      '```ts\nexport type RecordMap = { [id: string]: { value: number } }\n',
      'const mathLike = "$$ not math \\\\[ neither"\n```\n\n',
      '$$\na^2 + b^2 = c^2\n$$\n\n',
      '\\[\n\\sum_{i=1}^{n} i = \\frac{n(n+1)}{2}\n\\]\n\n',
      'Final paragraph part 1',
      ' and part 2.\n\n',
      '- item one\n',
      '- item two\n',
    ]

    const streamCache: { current: BlockParseCache | undefined } = { current: undefined }
    let accumulated = ''
    for (const chunk of chunks) {
      accumulated += chunk
      const streamedNodes = parseMarkdownBlocks(accumulated, streamCache)
      const fullNodes = parseMarkdownBlocks(accumulated, { current: undefined })
      expect(serializeAst(streamedNodes)).toEqual(serializeAst(fullNodes))
    }
  })

  it('normalizes LF, CRLF, and CR inputs identically', () => {
    const lf = 'Line one\n\n$$\nx + y\n$$\n\nLine two'
    const crlf = lf.replace(/\n/g, '\r\n')
    const cr = lf.replace(/\n/g, '\r')

    const lfNodes = parseMarkdownBlocks(lf, { current: undefined })
    const crlfNodes = parseMarkdownBlocks(crlf, { current: undefined })
    const crNodes = parseMarkdownBlocks(cr, { current: undefined })

    expect(serializeAst(crlfNodes)).toEqual(serializeAst(lfNodes))
    expect(serializeAst(crNodes)).toEqual(serializeAst(lfNodes))
  })
})

describe('parsedBlocksCache non-eviction during streaming appends', () => {
  it('does not evict completed transcript entries during incremental or fallback streaming appends', () => {
    const completedCount = MAX_MARKDOWN_CACHE_ENTRIES - 1
    const completedMessages: { text: string; nodes: MarkdownNode[] }[] = []

    for (let i = 0; i < completedCount; i += 1) {
      const text = `completed-transcript-entry-${i}-unique`
      const nodes = parseMarkdownBlocks(text, { current: undefined })
      completedMessages.push({ text, nodes })
    }

    // Stream an incremental message past MAX_MARKDOWN_CACHE_ENTRIES ticks.
    const incrementalStreamCache: { current: BlockParseCache | undefined } = { current: undefined }
    let incrementalText = 'streaming-start-unique\n\n```ts\ntype A = { [k: string]: number }\n```\n\n'
    parseMarkdownBlocks(incrementalText, incrementalStreamCache)
    for (let tick = 0; tick < MAX_MARKDOWN_CACHE_ENTRIES + 25; tick += 1) {
      incrementalText += ` token-${tick}`
      parseMarkdownBlocks(incrementalText, incrementalStreamCache)
    }

    // Also stream a message that hits the full-parse fallback path on every append (link ref def).
    // Reuse a cacheRef already initialized with a non-cached prefix by seeding via the first append.
    const fallbackStreamCache: { current: BlockParseCache | undefined } = { current: undefined }
    // Seed with the same initial text as incrementalStreamCache so no extra cache slot is consumed.
    let fallbackText = 'streaming-start-unique\n\n```ts\ntype A = { [k: string]: number }\n```\n\n'
    parseMarkdownBlocks(fallbackText, fallbackStreamCache)
    fallbackText += '[ref]: https://example.com\n\nSee [ref].'
    parseMarkdownBlocks(fallbackText, fallbackStreamCache)
    expect(fallbackStreamCache.current?.hasLinkRefDefs).toBe(true)

    for (let tick = 0; tick < MAX_MARKDOWN_CACHE_ENTRIES + 25; tick += 1) {
      fallbackText += ` more-${tick}`
      parseMarkdownBlocks(fallbackText, fallbackStreamCache)
    }

    // All completed entries must still hit parsedBlocksCache without invoking parser.parse.
    const parseSpy = vi.spyOn(parser, 'parse')
    for (const entry of completedMessages) {
      const hit = parseMarkdownBlocks(entry.text, { current: undefined })
      expect(hit).toBe(entry.nodes)
    }
    expect(parseSpy).not.toHaveBeenCalled()
  })
})

describe('link reference definition fallback', () => {
  it('falls back to full reparse on top-level `[label]: url` definitions in the streaming tail', () => {
    const cacheRef: { current: BlockParseCache | undefined } = { current: undefined }
    const prefix = 'Read [docs] for details.\n\nSecond paragraph.'
    const before = parseMarkdownBlocks(prefix, cacheRef)
    expect(collectLinkHrefs(before)).toEqual([])
    expect(cacheRef.current?.hasLinkRefDefs).toBe(false)

    const withDef = `${prefix}\n\n[docs]: https://example.com/docs`
    const after = parseMarkdownBlocks(withDef, cacheRef)
    const full = parseMarkdownBlocks(withDef, { current: undefined })

    expect(cacheRef.current?.hasLinkRefDefs).toBe(true)
    expect(collectLinkHrefs(after)).toEqual(['https://example.com/docs'])
    expect(serializeAst(after)).toEqual(serializeAst(full))

    // Subsequent appends continue to resolve references to [docs].
    const extended = `${withDef}\n\nAlso check [docs] again.`
    const afterExtended = parseMarkdownBlocks(extended, cacheRef)
    const fullExtended = parseMarkdownBlocks(extended, { current: undefined })
    expect(collectLinkHrefs(afterExtended)).toEqual([
      'https://example.com/docs',
      'https://example.com/docs',
    ])
    expect(serializeAst(afterExtended)).toEqual(serializeAst(fullExtended))
  })

  it('falls back to full reparse on nested link reference definitions in blockquotes and lists', () => {
    const quoteCache: { current: BlockParseCache | undefined } = { current: undefined }
    const quotePrefix = 'See [quoted].\n\nParagraph.'
    parseMarkdownBlocks(quotePrefix, quoteCache)
    const quoteFullText = `${quotePrefix}\n\n> [quoted]: https://example.com/quote`
    const quoteNodes = parseMarkdownBlocks(quoteFullText, quoteCache)
    expect(quoteCache.current?.hasLinkRefDefs).toBe(true)
    expect(collectLinkHrefs(quoteNodes)).toEqual(['https://example.com/quote'])
    expect(serializeAst(quoteNodes)).toEqual(serializeAst(parseMarkdownBlocks(quoteFullText, { current: undefined })))

    const listCache: { current: BlockParseCache | undefined } = { current: undefined }
    const listPrefix = 'See [listed].\n\nParagraph.'
    parseMarkdownBlocks(listPrefix, listCache)
    const listFullText = `${listPrefix}\n\n- [listed]: https://example.com/list`
    const listNodes = parseMarkdownBlocks(listFullText, listCache)
    expect(listCache.current?.hasLinkRefDefs).toBe(true)
    expect(collectLinkHrefs(listNodes)).toEqual(['https://example.com/list'])
    expect(serializeAst(listNodes)).toEqual(serializeAst(parseMarkdownBlocks(listFullText, { current: undefined })))
  })

  it('falls back to full reparse on multiline `[label]:\\n  url` definitions streamed across chunks', () => {
    const cacheRef: { current: BlockParseCache | undefined } = { current: undefined }
    const tick1 = 'Check [multi].\n\n[multi]:'
    parseMarkdownBlocks(tick1, cacheRef)
    expect(cacheRef.current?.hasLinkRefDefs).toBe(false)

    const tick2 = `${tick1}\n  https://example.com/multi "Multiline"`
    const nodes = parseMarkdownBlocks(tick2, cacheRef)
    const full = parseMarkdownBlocks(tick2, { current: undefined })

    expect(cacheRef.current?.hasLinkRefDefs).toBe(true)
    expect(collectLinkHrefs(nodes)).toEqual(['https://example.com/multi'])
    expect(serializeAst(nodes)).toEqual(serializeAst(full))
  })
})

describe('unclosed display math fallback and resumption', () => {
  it('falls back during multi-paragraph unclosed `$$` blocks and resumes incremental reuse once closed', () => {
    const cacheRef: { current: BlockParseCache | undefined } = { current: undefined }

    const tick1 = 'Intro paragraph.\n\n$$\na + b'
    const nodes1 = parseMarkdownBlocks(tick1, cacheRef)
    expect(cacheRef.current?.hasUnclosedMathOpener).toBe(false)
    expect(serializeAst(nodes1)).toEqual(serializeAst(parseMarkdownBlocks(tick1, { current: undefined })))

    // Blank line closes the first paragraph containing `$$`, setting hasUnclosedMathOpener.
    const tick2 = `${tick1}\n\nc + d`
    const nodes2 = parseMarkdownBlocks(tick2, cacheRef)
    expect(cacheRef.current?.hasUnclosedMathOpener).toBe(true)
    expect(serializeAst(nodes2)).toEqual(serializeAst(parseMarkdownBlocks(tick2, { current: undefined })))

    // Closing `$$` triggers full reparse, forms a single math_block, and clears hasUnclosedMathOpener.
    const tick3 = `${tick2}\n$$`
    const nodes3 = parseMarkdownBlocks(tick3, cacheRef)
    expect(cacheRef.current?.hasUnclosedMathOpener).toBe(false)
    expect(nodes3).toHaveLength(2)
    expect(nodes3[1]!.token.type).toBe('math_block')
    expect(nodes3[1]!.token.content).toBe('a + b\n\nc + d')
    expect(serializeAst(nodes3)).toEqual(serializeAst(parseMarkdownBlocks(tick3, { current: undefined })))

    // Streaming after the closed math block resumes incremental parsing.
    const tick4 = `${tick3}\n\nAfter math`
    const nodes4 = parseMarkdownBlocks(tick4, cacheRef)
    expect(nodes4).toHaveLength(3)
    expect(nodes4[0]).toBe(nodes3[0])
    expect(nodes4[1]!.token.type).toBe('math_block')
    expect(cacheRef.current?.hasUnclosedMathOpener).toBe(false)

    const parseSpy = vi.spyOn(parser, 'parse')
    const tick5 = `${tick4} continues smoothly.`
    const nodes5 = parseMarkdownBlocks(tick5, cacheRef)
    expect(parseSpy).toHaveBeenCalledTimes(1)
    expect(parseSpy.mock.calls[0]![0]).toBe('After math continues smoothly.')
    expect(nodes5[0]).toBe(nodes4[0])
    expect(nodes5[1]).toBe(nodes4[1])
    expect(serializeAst(nodes5)).toEqual(serializeAst(parseMarkdownBlocks(tick5, { current: undefined })))
  })

  it('falls back during multi-paragraph unclosed `\\[` blocks and resumes incremental reuse once closed', () => {
    const cacheRef: { current: BlockParseCache | undefined } = { current: undefined }

    const tick1 = 'Lead paragraph.\n\n\\[\nx = 1'
    parseMarkdownBlocks(tick1, cacheRef)
    expect(cacheRef.current?.hasUnclosedMathOpener).toBe(false)

    const tick2 = `${tick1}\n\ny = 2`
    const nodes2 = parseMarkdownBlocks(tick2, cacheRef)
    expect(cacheRef.current?.hasUnclosedMathOpener).toBe(true)
    expect(serializeAst(nodes2)).toEqual(serializeAst(parseMarkdownBlocks(tick2, { current: undefined })))

    const tick3 = `${tick2}\n\\]`
    const nodes3 = parseMarkdownBlocks(tick3, cacheRef)
    expect(cacheRef.current?.hasUnclosedMathOpener).toBe(false)
    expect(nodes3).toHaveLength(2)
    expect(nodes3[1]!.token.type).toBe('math_block')
    expect(nodes3[1]!.token.content).toBe('x = 1\n\ny = 2')
    expect(serializeAst(nodes3)).toEqual(serializeAst(parseMarkdownBlocks(tick3, { current: undefined })))

    const tick4 = `${tick3}\n\nFollowing text`
    const nodes4 = parseMarkdownBlocks(tick4, cacheRef)
    expect(nodes4).toHaveLength(3)
    expect(nodes4[0]).toBe(nodes3[0])

    const parseSpy = vi.spyOn(parser, 'parse')
    const tick5 = `${tick4} keeps reusing blocks.`
    const nodes5 = parseMarkdownBlocks(tick5, cacheRef)
    expect(parseSpy).toHaveBeenCalledTimes(1)
    expect(parseSpy.mock.calls[0]![0]).toBe('Following text keeps reusing blocks.')
    expect(nodes5[0]).toBe(nodes4[0])
    expect(nodes5[1]).toBe(nodes4[1])
    expect(serializeAst(nodes5)).toEqual(serializeAst(parseMarkdownBlocks(tick5, { current: undefined })))
  })
})

describe('no-blank-line block interruption streaming AST equivalence', () => {
  const interruptionCases: { name: string; chunks: [string, string] }[] = [
    {
      name: 'single-line $$ interrupting a paragraph',
      chunks: ['Result:\n$$x$$', ' is positive'],
    },
    {
      name: 'multi-line $$ interrupting a paragraph',
      chunks: ['Here is the expression:\n$$\nx + y\n$$', ' + z'],
    },
    {
      name: 'single-line \\[...\\] interrupting a paragraph',
      chunks: ['Result:\n\\[x\\]', ' is positive'],
    },
    {
      name: '$$ interrupting a blockquote',
      chunks: ['> Quote\n$$x$$', ' continues'],
    },
    {
      name: '$$ interrupting a bullet list',
      chunks: ['- Item\n$$x$$', ' continues'],
    },
    {
      name: '$$ interrupting a table',
      chunks: ['| a | b |\n| - | - |\n| 1 | 2 |\n$$x$$', ' | 3 |'],
    },
    {
      name: 'unclosed $$ transiently closed by indented code line',
      chunks: ['Note\n$$\n\n    const s = "$$', '"'],
    },
    {
      name: ']: paragraph interrupted by fence invalidated by backtick info string',
      chunks: ['type M = { [k: string]: number }\n```', ' `'],
    },
    {
      name: ']: paragraph interrupted by fence followed by trailing space',
      chunks: ['type M = { [k: string]: number }\n```', ' '],
    },
  ]

  it.each(interruptionCases)('matches full parse on $name (standalone and after a blank-line-separated prefix)', ({ chunks: [first, append] }) => {
    for (const prefix of ['', 'Leading closed paragraph.\n\n']) {
      const streamCache: { current: BlockParseCache | undefined } = { current: undefined }
      const tick1 = `${prefix}${first}`
      const nodes1 = parseMarkdownBlocks(tick1, streamCache)
      const full1 = parseMarkdownBlocks(tick1, { current: undefined })
      expect(serializeAst(nodes1)).toEqual(serializeAst(full1))

      const tick2 = `${tick1}${append}`
      const nodes2 = parseMarkdownBlocks(tick2, streamCache)
      const full2 = parseMarkdownBlocks(tick2, { current: undefined })
      expect(serializeAst(nodes2)).toEqual(serializeAst(full2))

      // Follow up with a trailing block to verify subsequent block keys stay aligned.
      const tick3 = `${tick2}\n\nTrailing paragraph.`
      const nodes3 = parseMarkdownBlocks(tick3, streamCache)
      const full3 = parseMarkdownBlocks(tick3, { current: undefined })
      expect(serializeAst(nodes3)).toEqual(serializeAst(full3))
    }
  })

  it('reuses blank-line-separated prefix blocks while keeping unseparated tail blocks mutable', () => {
    const cacheRef: { current: BlockParseCache | undefined } = { current: undefined }
    const tick1 = 'Frozen intro.\n\nResult:\n$$x$$'
    const nodes1 = parseMarkdownBlocks(tick1, cacheRef)
    expect(nodes1).toHaveLength(3)
    expect(cacheRef.current?.closedCount).toBe(1)

    const parseSpy = vi.spyOn(parser, 'parse')
    const tick2 = `${tick1} is positive`
    const nodes2 = parseMarkdownBlocks(tick2, cacheRef)
    expect(parseSpy).toHaveBeenCalledTimes(1)
    expect(parseSpy.mock.calls[0]![0]).toBe('Result:\n$$x$$ is positive')
    expect(nodes2).toHaveLength(2)
    expect(nodes2[0]).toBe(nodes1[0])
    expect(serializeAst(nodes2)).toEqual(serializeAst(parseMarkdownBlocks(tick2, { current: undefined })))

    // Once a blank line separates a new trailing block, the merged paragraph containing
    // literal `$$` sets hasUnclosedMathOpener=true so a later closing `$$` still parses accurately.
    const tick3 = `${tick2}\n\nConclusion`
    const nodes3 = parseMarkdownBlocks(tick3, cacheRef)
    expect(nodes3).toHaveLength(3)
    expect(nodes3[0]).toBe(nodes1[0])
    expect(cacheRef.current?.closedCount).toBe(2)
    expect(cacheRef.current?.hasUnclosedMathOpener).toBe(true)
    expect(serializeAst(nodes3)).toEqual(serializeAst(parseMarkdownBlocks(tick3, { current: undefined })))

    // When instead a blank line follows the intact math_block, all 3 preceding blocks freeze
    // with hasUnclosedMathOpener=false and subsequent appends reuse them incrementally.
    const closedCache: { current: BlockParseCache | undefined } = { current: undefined }
    const step1 = 'Frozen intro.\n\nResult:\n$$x$$'
    const sNodes1 = parseMarkdownBlocks(step1, closedCache)
    expect(closedCache.current?.closedCount).toBe(1)

    const step2 = `${step1}\n\nConclusion`
    const sNodes2 = parseMarkdownBlocks(step2, closedCache)
    expect(sNodes2).toHaveLength(4)
    expect(sNodes2[0]).toBe(sNodes1[0])
    expect(closedCache.current?.closedCount).toBe(3)
    expect(closedCache.current?.hasUnclosedMathOpener).toBe(false)

    parseSpy.mockClear()
    const step3 = `${step2} grows.`
    const sNodes3 = parseMarkdownBlocks(step3, closedCache)
    expect(parseSpy).toHaveBeenCalledTimes(1)
    expect(parseSpy.mock.calls[0]![0]).toBe('Conclusion grows.')
    expect(sNodes3[0]).toBe(sNodes2[0])
    expect(sNodes3[1]).toBe(sNodes2[1])
    expect(sNodes3[2]).toBe(sNodes2[2])
    expect(serializeAst(sNodes3)).toEqual(serializeAst(parseMarkdownBlocks(step3, { current: undefined })))
  })
})

it('recounts replaced messages and moves existing search hits when older history arrives', () => {
  const row = (key: string, text: string): DisplayChatSection => ({
    key, kind: 'item',
    item: { id: key, kind: 'message', sessionId: 's', role: 'assistant', text, createdAt: 1 },
  })
  const parse = vi.fn((text: string) => parseMarkdownBlocks(text))
  const search = createChatSearchIndexer(' word ', parse)
  const head = row('a', 'no match')
  const reply = row('b', '**Word** and word')
  const first = search([head, reply])
  expect(first.matches.map(hit => hit.sectionIndex)).toEqual([1, 1])
  parse.mockClear()
  const paged = [row('older', 'word'), head, reply]
  expect(search(paged)).toEqual(buildChatSearchIndex(paged, 'word', parseMarkdownBlocks))
  expect(parse).toHaveBeenCalledTimes(1)
  const replaced = [head, row('b', 'new text')]
  expect(search(replaced).matches).toEqual([])
  expect(first.countBySectionKey.get('b')).toBe(2)
  expect(createChatSearchIndexer('match', parseMarkdownBlocks)(replaced).matches[0]?.sectionKey).toBe('a')
})
