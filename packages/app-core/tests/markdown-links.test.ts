import { describe, expect, it, vi } from 'vitest'

vi.mock('react-native', () => ({
  Linking: { openURL: vi.fn() },
}))

import { createMarkdownParser, markdownFilePath } from '../src/ui/link-helpers'

const parser = createMarkdownParser()

function collectLinkHrefs(source: string): string[] {
  const hrefs: string[] = []
  for (const token of parser.parse(source, {})) {
    for (const child of token.children ?? []) {
      if (child.type !== 'link_open') continue
      const href = child.attrGet('href')
      if (href !== null) hrefs.push(href)
    }
  }
  return hrefs
}

describe('markdownFilePath', () => {
  it('keeps workspace-relative paths', () => {
    expect(markdownFilePath('src/index.ts')).toBe('src/index.ts')
    expect(markdownFilePath('docs/guide.md')).toBe('docs/guide.md')
    expect(markdownFilePath('1000000161.png')).toBe('1000000161.png')
  })

  it('strips a leading ./', () => {
    expect(markdownFilePath('./src/index.ts')).toBe('src/index.ts')
    expect(markdownFilePath('./docs/report.pdf')).toBe('docs/report.pdf')
    expect(markdownFilePath('./')).toBeUndefined()
  })

  it('percent-decodes path segments', () => {
    expect(markdownFilePath('docs/My%20File.md')).toBe('docs/My File.md')
    expect(markdownFilePath('./docs/a%23b.md')).toBe('docs/a#b.md')
  })

  it('rejects malformed percent-encoding', () => {
    expect(markdownFilePath('docs/%ZZ.md')).toBeUndefined()
    expect(markdownFilePath('docs/%E0%A4%A.md')).toBeUndefined()
  })

  it('removes query strings and fragments', () => {
    expect(markdownFilePath('src/index.ts?view=raw')).toBe('src/index.ts')
    expect(markdownFilePath('src/index.ts#L10')).toBe('src/index.ts')
    expect(markdownFilePath('src/index.ts?view=raw#L10')).toBe('src/index.ts')
  })

  it('returns absolute paths unchanged', () => {
    expect(markdownFilePath('/workspace/src/index.ts')).toBe('/workspace/src/index.ts')
  })

  it('normalizes file: URLs', () => {
    expect(markdownFilePath('file:///workspace/src/index.ts')).toBe('/workspace/src/index.ts')
    expect(markdownFilePath('file:///C:/repo/src/index.ts')).toBe('C:/repo/src/index.ts')
    expect(markdownFilePath('file:///workspace/My%20File.md')).toBe('/workspace/My File.md')
  })

  it('accepts Windows drive paths without treating them as a scheme', () => {
    expect(markdownFilePath('C:/repo/src/index.ts')).toBe('C:/repo/src/index.ts')
    expect(markdownFilePath('C:/repo/docs/My%20File.md#L3')).toBe('C:/repo/docs/My File.md')
  })

  it('rejects anchors, protocol-relative paths, and empty input', () => {
    expect(markdownFilePath('#section')).toBeUndefined()
    expect(markdownFilePath('//host/share/file.md')).toBeUndefined()
    expect(markdownFilePath('')).toBeUndefined()
    expect(markdownFilePath('   ')).toBeUndefined()
  })

  it.each([
    'https://example.com/a.ts',
    'http://example.com',
    'mailto:dev@example.com',
    'data:text/plain,hello',
    'javascript:alert(1)',
    'dsh-session:eyJhIjoxfQ==',
  ])('does not classify %p as a workspace path', (href) => {
    expect(markdownFilePath(href)).toBeUndefined()
  })
})

describe('parser linkification', () => {
  it('linkifies bare URLs in prose', () => {
    const hrefs = collectLinkHrefs('see https://example.com/docs for details')
    expect(hrefs).toEqual(['https://example.com/docs'])
  })

  it('linkifies bare www hosts', () => {
    const hrefs = collectLinkHrefs('visit www.example.com for docs')
    expect(hrefs).toHaveLength(1)
    expect(hrefs[0] ?? '').toMatch(/^https?:\/\/www\.example\.com\/?$/u)
  })

  it('keeps explicit markdown links', () => {
    expect(collectLinkHrefs('[docs](https://example.com/docs)')).toEqual([
      'https://example.com/docs',
    ])
    expect(collectLinkHrefs('[session](dsh-session:eyJhIjoxfQ==)')).toEqual([
      'dsh-session:eyJhIjoxfQ==',
    ])
  })

  it('does not linkify inline code', () => {
    expect(collectLinkHrefs('use `https://example.com` here')).toEqual([])
  })

  it('does not linkify fenced or indented code blocks', () => {
    expect(collectLinkHrefs('```\nhttps://example.com\n```')).toEqual([])
    expect(collectLinkHrefs('    https://example.com')).toEqual([])
    const fenceSample = '```markdown\n[example](./example.ts)\n```\n[real](1000000161.png)'
    expect(collectLinkHrefs(fenceSample)).toEqual([
      '1000000161.png',
    ])
    const fenceToken = parser.parse(fenceSample, {}).find((token) => token.type === 'fence')
    expect(fenceToken?.content.trim()).toBe('[example](./example.ts)')
  })

  it('does not create duplicate link tokens', () => {
    expect(collectLinkHrefs('<https://example.com>')).toEqual(['https://example.com'])
  })

  it('keeps raw HTML disabled', () => {
    const tokens = parser.parse('<b>bold</b>', {})
    expect(tokens.some((token) => token.type === 'html_inline' || token.type === 'html_block')).toBe(
      false,
    )
  })
})
