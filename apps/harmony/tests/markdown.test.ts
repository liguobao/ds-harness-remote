/**
 * Conformance tests for the HarmonyOS Markdown parser.
 *
 * The parser is pure, so the .ets source is bundled with esbuild exactly like the
 * session-visibility and crypto tests do. These cover the constructs the old
 * line-splitter silently destroyed (`**` and backticks inside code), the block
 * structures the renderer depends on (headings, lists with nesting and tasks,
 * tables with alignment, quotes and callouts), and the link trust boundary
 * (blocked schemes, workspace paths, autolinks).
 */
import { build } from 'esbuild'
import { writeFileSync, rmSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

const here = dirname(fileURLToPath(import.meta.url))
const etsRoot = join(here, '..', 'entry', 'src', 'main', 'ets')
const entryPath = join(here, '.markdown-entry.ts')
const bundlePath = join(here, '.markdown-bundle.mjs')

interface Span {
  text: string
  bold: boolean
  italic: boolean
  strike: boolean
  code: boolean
  mention: boolean
  linkKind: string
  linkHref: string
  imageSrc: string
  imageAlt: string
}

interface Cell { align: number; spans: Span[] }
interface Row { header: boolean; cells: Cell[] }
interface Item { marker: string; depth: number; task: number; blocks: Block[] }
interface Block {
  kind: string
  level: number
  spans: Span[]
  codeText: string
  lang: string
  quoteTitle: string
  quoteKind: string
  children: Block[]
  items: Item[]
  rows: Row[]
  widths: number[]
  codeVp: number
}

interface MarkdownModule {
  parseMarkdown(source: string, streaming: boolean): Block[]
  parseMarkdownCached(source: string, streaming: boolean): Block[]
  classifyLink(raw: string): string
  formatDisplayUrl(href: string, limit?: number): string
}

let md!: MarkdownModule

beforeAll(async () => {
  writeFileSync(entryPath,
    `export { parseMarkdown, parseMarkdownCached, classifyLink, formatDisplayUrl } from ${JSON.stringify(join(etsRoot, 'util', 'Markdown.ets'))}\n`,
    'utf8')
  try {
    const result = await build({
      entryPoints: [entryPath],
      bundle: true,
      format: 'esm',
      write: false,
      platform: 'neutral',
      loader: { '.ets': 'ts' },
      resolveExtensions: ['.ets', '.ts', '.js']
    })
    writeFileSync(bundlePath, result.outputFiles[0].text, 'utf8')
  } finally {
    rmSync(entryPath, { force: true })
  }
  md = (await import(`file://${bundlePath}`)) as MarkdownModule
})

afterAll(() => {
  rmSync(bundlePath, { force: true })
})

const kinds = (blocks: Block[]): string[] => blocks.map(block => block.kind)
const spanText = (spans: Span[]): string => spans.map(span => span.text).join('')

describe('inline formatting', () => {
  it('keeps bold and italic as styles instead of deleting the markers', () => {
    const blocks = md.parseMarkdown('这是 **粗体** 和 *斜体* 的混排', false)
    expect(kinds(blocks)).toEqual(['paragraph'])
    const spans = blocks[0].spans
    expect(spanText(spans)).toBe('这是 粗体 和 斜体 的混排')
    expect(spans.some(span => span.bold && span.text === '粗体')).toBe(true)
    expect(spans.some(span => span.italic && span.text === '斜体')).toBe(true)
  })

  it('handles bold+italic and strikethrough', () => {
    const spans = md.parseMarkdown('***全都要*** ~~删掉~~', false)[0].spans
    expect(spans.some(span => span.bold && span.italic && span.text === '全都要')).toBe(true)
    expect(spans.some(span => span.strike && span.text === '删掉')).toBe(true)
  })

  it('does not eat the markers inside inline code', () => {
    const spans = md.parseMarkdown('跑 `git **init** --all` 就好', false)[0].spans
    const code = spans.find(span => span.code)
    expect(code?.text).toBe('git **init** --all')
    // 整段里不该出现被抹掉标记后的残缺文本
    expect(spanText(spans)).not.toContain('git  --all')
  })

  it('keeps markers inside fenced code untouched', () => {
    const blocks = md.parseMarkdown('```js\nconst a = **b**\n# 不是标题\n```', false)
    expect(kinds(blocks)).toEqual(['code'])
    expect(blocks[0].lang).toBe('js')
    expect(blocks[0].codeText).toBe('const a = **b**\n# 不是标题')
  })

  it('marks slash commands and mentions inside code', () => {
    const spans = md.parseMarkdown('`/compact` 和 `@文件`', false)[0].spans
    expect(spans.filter(span => span.mention).map(span => span.text)).toEqual(['/compact', '@文件'])
  })

  it('leaves snake_case identifiers alone', () => {
    const spans = md.parseMarkdown('调用 user_profile_id 这个字段', false)[0].spans
    expect(spanText(spans)).toBe('调用 user_profile_id 这个字段')
    expect(spans.every(span => !span.italic)).toBe(true)
  })

  it('keeps an unterminated backtick literal while streaming', () => {
    const spans = md.parseMarkdown('正在 `未闭合', true)[0].spans
    expect(spanText(spans)).toContain('`未闭合')
  })
})

describe('blocks', () => {
  it('parses all six heading levels with distinct levels', () => {
    const blocks = md.parseMarkdown('# 一\n## 二\n### 三\n#### 四\n##### 五\n###### 六', false)
    expect(blocks.map(block => block.level)).toEqual([1, 2, 3, 4, 5, 6])
    expect(blocks.every(block => block.kind === 'heading')).toBe(true)
    expect(blocks[5].spans[0].text).toBe('六')
  })

  it('parses bullet and ordered lists with the right markers', () => {
    const blocks = md.parseMarkdown('- 甲\n- 乙\n\n1. 一\n2. 二', false)
    expect(kinds(blocks)).toEqual(['list', 'list'])
    expect(blocks[0].items.map(item => item.marker)).toEqual(['•', '•'])
    expect(blocks[1].items.map(item => item.marker)).toEqual(['1.', '2.'])
  })

  it('honours an ordered list start number', () => {
    const items = md.parseMarkdown('3. 三\n4. 四', false)[0].items
    expect(items.map(item => item.marker)).toEqual(['3.', '4.'])
  })

  it('keeps nested list structure', () => {
    const blocks = md.parseMarkdown('- 外层\n  - 内层', false)
    expect(blocks[0].items.length).toBe(1)
    const nested = blocks[0].items[0].blocks.find(block => block.kind === 'list')
    expect(nested?.items.length).toBe(1)
    expect(nested?.items[0].blocks[0].spans[0].text).toBe('内层')
  })

  it('detects GFM task items and strips the prefix', () => {
    const items = md.parseMarkdown('- [ ] 待办\n- [x] 完成', false)[0].items
    expect(items.map(item => item.task)).toEqual([0, 1])
    expect(items[0].blocks[0].spans[0].text).toBe('待办')
    expect(items[1].blocks[0].spans[0].text).toBe('完成')
  })

  it('does not treat a marker glued to inline styling as a task', () => {
    const items = md.parseMarkdown('- [x]**粗**', false)[0].items
    expect(items[0].task).toBe(-1)
  })

  it('parses a table with header, alignment and body rows', () => {
    const blocks = md.parseMarkdown('| 名称 | 数量 |\n| :--- | ---: |\n| 甲 | 1 |\n| 乙 | 2 |', false)
    expect(kinds(blocks)).toEqual(['table'])
    const rows = blocks[0].rows
    expect(rows.length).toBe(3)
    expect(rows[0].header).toBe(true)
    expect(rows[0].cells.map(cell => spanText(cell.spans))).toEqual(['名称', '数量'])
    expect(rows[0].cells.map(cell => cell.align)).toEqual([0, 2])
    expect(rows[2].cells.map(cell => spanText(cell.spans))).toEqual(['乙', '2'])
    expect(blocks[0].widths.length).toBe(2)
  })

  it('does not mistake a paragraph with a pipe for a table', () => {
    const blocks = md.parseMarkdown('a | b 只是普通文字', false)
    expect(kinds(blocks)).toEqual(['paragraph'])
  })

  it('renders escaped pipes inside table cells', () => {
    const blocks = md.parseMarkdown('| a | b |\n| --- | --- |\n| x \\| y | z |', false)
    expect(spanText(blocks[0].rows[1].cells[0].spans)).toBe('x | y')
  })

  it('parses blockquotes and callouts', () => {
    const quote = md.parseMarkdown('> 引用一句', false)
    expect(kinds(quote)).toEqual(['quote'])
    expect(spanText(quote[0].children[0].spans)).toBe('引用一句')

    const callout = md.parseMarkdown('> [!WARNING]\n> 小心这一点', false)
    expect(callout[0].kind).toBe('callout')
    expect(callout[0].quoteKind).toBe('WARNING')
    expect(callout[0].quoteTitle).toBe('警告')
    expect(spanText(callout[0].children[0].spans)).toBe('小心这一点')
  })

  it('keeps two quotes separated by a blank line apart', () => {
    // 空行不能把两段引用粘成一段：否则后一段的 [!WARNING] 永远轮不到被识别。
    const blocks = md.parseMarkdown('> 引用一句\n\n> [!WARNING]\n> 小心', false)
    expect(kinds(blocks)).toEqual(['quote', 'callout'])
    expect(blocks[1].quoteKind).toBe('WARNING')
  })

  it('parses thematic breaks without eating a following list', () => {
    const blocks = md.parseMarkdown('上面\n\n---\n\n- 下面', false)
    expect(kinds(blocks)).toEqual(['paragraph', 'rule', 'list'])
  })

  it('treats an unclosed fence as code to the end while streaming', () => {
    const blocks = md.parseMarkdown('说明\n\n```ts\nconst a = 1', true)
    // 流式时光标单独成段，所以末尾多一个 paragraph 是预期行为。
    expect(kinds(blocks)).toEqual(['paragraph', 'code', 'paragraph'])
    expect(blocks[1].codeText).toBe('const a = 1')
    expect(blocks[2].spans[0].text).toBe('▍')
  })

  it('puts the streaming cursor outside code blocks', () => {
    const blocks = md.parseMarkdown('```\nx\n```', true)
    const last = blocks[blocks.length - 1]
    expect(last.kind).toBe('paragraph')
    expect(last.spans[0].text).toBe('▍')
    expect(blocks[0].codeText).toBe('x')
  })
})

describe('links and images', () => {
  it('renders inline links as clickable spans', () => {
    const spans = md.parseMarkdown('见 [文档](https://example.com/a) 说明', false)[0].spans
    const link = spans.find(span => span.linkKind === 'external')
    expect(link?.text).toBe('文档')
    expect(link?.linkHref).toBe('https://example.com/a')
    // 整行不再是唯一可点的形态：链接前后的文字都还在同一段里
    expect(spanText(spans)).toBe('见 文档 说明')
  })

  it('blocks dangerous schemes', () => {
    expect(md.classifyLink('javascript:alert(1)')).toBe('blocked')
    expect(md.classifyLink('data:text/html,x')).toBe('blocked')
    expect(md.classifyLink('file:///etc/passwd')).toBe('blocked')
    const spans = md.parseMarkdown('[点我](javascript:alert(1))', false)[0].spans
    expect(spans.every(span => span.linkKind !== 'external')).toBe(true)
  })

  it('classifies workspace paths as file links', () => {
    expect(md.classifyLink('src/main.ts')).toBe('file')
    expect(md.classifyLink('./a/b.ts')).toBe('file')
    expect(md.classifyLink('workspace:docs/x.md')).toBe('file')
    expect(md.classifyLink('/etc/passwd')).toBe('blocked')
    expect(md.classifyLink('../secret')).toBe('blocked')
  })

  it('autolinks bare urls and shortens the display text', () => {
    const spans = md.parseMarkdown('参考 https://example.com/very/long/path/that/keeps/going/on/forever 谢谢', false)[0].spans
    const link = spans.find(span => span.linkKind === 'external')
    expect(link?.linkHref).toBe('https://example.com/very/long/path/that/keeps/going/on/forever')
    expect(link?.text).toContain('…')
    expect(link?.text.startsWith('example.com')).toBe(true)
  })

  it('autolinks bare e-mail addresses', () => {
    const spans = md.parseMarkdown('写信给 someone@example.com 就好', false)[0].spans
    const link = spans.find(span => span.linkKind === 'mailto')
    expect(link?.linkHref).toBe('mailto:someone@example.com')
  })

  it('parses images as their own span with alt text', () => {
    const spans = md.parseMarkdown('看图 ![截图](workspace:shot.png) 结束', false)[0].spans
    const image = spans.find(span => span.imageSrc.length > 0)
    expect(image?.imageSrc).toBe('workspace:shot.png')
    expect(image?.imageAlt).toBe('截图')
  })

  it('strips angle brackets around image paths with spaces', () => {
    const spans = md.parseMarkdown('![shot](<C:\\tmp\\shot image.png>)', false)[0].spans
    const image = spans.find(span => span.imageSrc.length > 0)
    expect(image?.imageSrc).toBe('C:\\tmp\\shot image.png')
  })
})

describe('resilience', () => {
  it('bounds work for a very long message', () => {
    const huge = 'x'.repeat(200000)
    const blocks = md.parseMarkdown(huge, false)
    expect(blocks.length).toBeGreaterThan(0)
    expect(blocks.length).toBeLessThanOrEqual(500)
  })

  it('does not loop forever on a line no rule recognises', () => {
    const blocks = md.parseMarkdown('普通一行\n\t制表符开头', false)
    expect(blocks.length).toBeGreaterThan(0)
  })

  it('caches repeated parses of the same text', () => {
    const first = md.parseMarkdownCached('**同一个** 片段', false)
    const second = md.parseMarkdownCached('**同一个** 片段', false)
    expect(second).toBe(first)
    const other = md.parseMarkdownCached('**同一个** 片段', true)
    expect(other).not.toBe(first)
  })
})

describe('Markdown budgets and host file links', () => {
  it('shares the budget across nested quotes, list items, rows and cells', () => {
    const blocks = md.parseMarkdown('x\n\n'.repeat(260) + '> body', false)
    expect(blocks.at(-1)?.children[0].spans[0].text).toBe('body')
    expect(md.parseMarkdown('- item\n'.repeat(12000), false)[0].items.length).toBeLessThanOrEqual(500)
    expect(md.parseMarkdown('|a|b|\n|-|-|\n' + '|a|b|\n'.repeat(12000), false)[0].rows.length).toBeLessThanOrEqual(500)
    expect(md.parseMarkdown('**a** '.repeat(6000), false)[0].spans.length).toBeLessThanOrEqual(512)
    expect(md.parseMarkdown('['.repeat(7000) + 'x' + '](a.md)'.repeat(7000), false)).toHaveLength(1)
  })

  it('preserves inline formatting inside a callout and skips nested code delimiters', () => {
    const block = md.parseMarkdown('> [!INFO]\n> **bold** `code` [doc](a.md)', false)[0]
    const spans = block.children[0].spans
    expect(spans[0]).toMatchObject({ text: 'bold', bold: true })
    expect(spans.some(span => span.code && span.text === 'code')).toBe(true)
    expect(spans.at(-1)).toMatchObject({ linkHref: 'a.md' })
    const nested = md.parseMarkdown('*outer **bold** `a*b` end*', false)[0].spans
    expect(nested.some(span => span.bold && span.italic && span.text === 'bold')).toBe(true)
    expect(nested.some(span => span.code && span.italic && span.text === 'a*b')).toBe(true)
  })

  it('accepts file targets with line numbers and rejects workspace escape paths after decoding', () => {
    for (const file of ['file:///home/alice/a.ts', '/Users/a/b.md', 'src/a.ts:12:2', 'notes.rst#L12']) {
      expect(md.classifyLink(file)).toBe('file')
    }
    for (const unsafe of ['workspace:/private/a.ts', 'workspace:C:/x.md', 'workspace:%2fetc/a.ts',
      'workspace:%2e%2e/x.ts', 'workspace:foo/../a.ts', 'file://host/a.ts', 'other://host/a.md']) {
      expect(md.classifyLink(unsafe)).toBe('blocked')
    }
    const links = md.parseMarkdown('[web](//example.org) [site](www.example.org)', false)[0].spans
    expect(links.filter(span => span.linkKind === 'external').map(span => span.linkHref))
      .toEqual(['https://example.org', 'https://www.example.org'])
  })

  it('keeps Host paths clickable without matching the drive letter inside a URL or inline code', () => {
    const spans = md.parseMarkdown('（<D:/a b/report.md>） D:\\docs\\x.ts https://example.org/file.pdf `D:/example.md`', false)[0].spans
    expect(spans.filter(span => span.linkKind === 'file').map(span => span.linkHref))
      .toEqual(['D:/a b/report.md', 'D:\\docs\\x.ts'])
    expect(spans.find(span => span.linkKind === 'external')?.linkHref).toBe('https://example.org/file.pdf')
    expect(spans.at(-1)).toMatchObject({ text: 'D:/example.md', code: true })
  })
})
