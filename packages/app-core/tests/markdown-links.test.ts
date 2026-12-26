import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const { openURLMock } = vi.hoisted(() => ({
  openURLMock: vi.fn(() => Promise.resolve(true)),
}))

vi.mock('react-native', () => ({
  Linking: {
    openURL: openURLMock,
    canOpenURL: vi.fn(() => Promise.resolve(true)),
  },
}))

import {
  createMarkdownParser,
  decodeSessionMentionUri,
  markdownFilePath,
  openSafeExternalUrl,
} from '../src/ui/link-helpers'
import { classifyDshFileType } from '../src/ui/file-glyph'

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

/** Mirror of the app-side encoder: base64/padded and base64url/unpadded. */
function mentionFromJson(json: string, unpadded = false): string {
  const base64 = Buffer.from(json, 'utf8').toString('base64')
  if (!unpadded) return `dsh-session:${base64}`
  return `dsh-session:${base64.replace(/=+$/u, '').replace(/\+/gu, '-').replace(/\//gu, '_')}`
}

function sessionMention(sessionId: string, unpadded = false): string {
  return mentionFromJson(JSON.stringify(sessionId), unpadded)
}

describe('openSafeExternalUrl', () => {
  beforeEach(() => {
    openURLMock.mockReset()
    openURLMock.mockImplementation(() => Promise.resolve(true))
  })

  it('opens supported schemes once with the normalized URL', async () => {
    const links = [
      ['https://example.com/docs', 'https://example.com/docs'],
      ['http://example.com', 'http://example.com'],
      ['HTTPS://EXAMPLE.COM/A', 'HTTPS://EXAMPLE.COM/A'],
      ['mailto:dev@example.com', 'mailto:dev@example.com'],
      ['www.example.com/docs', 'https://www.example.com/docs'],
      ['   https://example.com   ', 'https://example.com'],
    ] as const
    await runScenarios(links.map(([url, expected]) => ({
      name: JSON.stringify(url),
      run() {
        expect(openSafeExternalUrl(url)).toBe(true)
        expect(openURLMock).toHaveBeenCalledOnce()
        expect(openURLMock).toHaveBeenCalledWith(expected)
      },
    })), () => openURLMock.mockClear())
  })

  it('rejects unsafe or empty links without calling the opener', async () => {
    const blocked = [
      'javascript:alert(1)',
      'JavaScript:alert(1)',
      'data:text/html,<b>x</b>',
      'vbscript:msgbox(1)',
      'intent://scan#Intent;scheme=zxing;end',
      'file:///workspace/src/index.ts',
      'dsh-session:eyJhIjoxfQ==',
      '',
      '    ',
    ]
    await runScenarios(blocked.map(url => ({
      name: JSON.stringify(url),
      run() {
        expect(openSafeExternalUrl(url)).toBe(false)
        expect(openURLMock).not.toHaveBeenCalled()
      },
    })), () => openURLMock.mockClear())
  })

  it('reports "attempted" and swallows a rejected openURL promise', async () => {
    openURLMock.mockImplementationOnce(() => Promise.reject(new Error('no handler')))

    expect(openSafeExternalUrl('https://example.com')).toBe(true)

    await Promise.resolve()
    expect(openURLMock).toHaveBeenCalledTimes(1)
  })
})

describe('markdownFilePath', () => {
  it('normalizes relative, absolute, file and workspace references', async () => {
    const paths = [
      ['1000000161.png', '1000000161.png'],
      ['src/index.ts', 'src/index.ts'],
      ['docs/guide.md', 'docs/guide.md'],
      ['./src/index.ts', 'src/index.ts'],
      ['docs/My%20File.md', 'docs/My File.md'],
      ['./docs/a%23b.md', 'docs/a#b.md'],
      ['src/index.ts?view=raw', 'src/index.ts'],
      ['src/index.ts#L10', 'src/index.ts'],
      ['src/index.ts?view=raw#L10', 'src/index.ts'],
      ['/workspace/src/index.ts', '/workspace/src/index.ts'],
      ['/home/user/Downloads/My%20File.md#L2', '/home/user/Downloads/My File.md'],
      ['workspace:src/index.ts#L2', 'src/index.ts'],
      ['file:///workspace/src/index.ts', '/workspace/src/index.ts'],
      ['file:///C:/repo/src/index.ts', 'C:/repo/src/index.ts'],
      ['file:///workspace/My%20File.md', '/workspace/My File.md'],
      ['C:/repo/src/index.ts', 'C:/repo/src/index.ts'],
      ['C:/repo/docs/My%20File.md#L3', 'C:/repo/docs/My File.md'],
    ] as const
    await runScenarios(paths.map(([href, expected]) => ({
      name: href,
      run: () => expect(markdownFilePath(href)).toBe(expected),
    })))
  })

  it('rejects malformed paths, traversal, authorities and non-file schemes', async () => {
    const invalid = [
      './',
      'docs/%ZZ.md',
      'docs/%E0%A4%A.md',
      '#section',
      '//host/share/file.md',
      '',
      '   ',
      'file://server/share/a.md',
      'file:///home/user/%2e%2e/secret.txt',
      'workspace:/home/user/file.txt',
      'workspace:../file.txt',
      '../file.txt',
      '%2F%2Fserver/share/a.md',
      'content://host/path',
      'https://example.com/a.ts',
      'http://example.com',
      'mailto:dev@example.com',
      'data:text/plain,hello',
      'javascript:alert(1)',
      'dsh-session:eyJhIjoxfQ==',
    ]
    await runScenarios(invalid.map(href => ({
      name: JSON.stringify(href),
      run: () => expect(markdownFilePath(href)).toBeUndefined(),
    })))
  })
})

describe('classifyDshFileType', () => {
  it('classifies image and code files', () => {
    expect(classifyDshFileType('1000000161.png')).toBe('image')
    expect(classifyDshFileType('src/main.ts')).toBe('code')
    expect(classifyDshFileType('script.py')).toBe('code')
  })
})

describe('decodeSessionMentionUri', () => {
  it('decodes padded, unpadded, Unicode and whitespace-wrapped session IDs', async () => {
    const ids = [
      ['canonical', sessionMention('session-id-123'), 'session-id-123'],
      ['unpadded', sessionMention('session-id-123', true), 'session-id-123'],
      ['CJK', sessionMention('会话-123'), '会话-123'],
      ['emoji', sessionMention('séance-émoji-🚀'), 'séance-émoji-🚀'],
      ['whitespace', `  ${sessionMention('abc')}  `, 'abc'],
      ['unknown session', sessionMention('does-not-exist'), 'does-not-exist'],
    ] as const
    await runScenarios(ids.map(([name, href, expected]) => ({
      name,
      run: () => expect(decodeSessionMentionUri(href)).toBe(expected),
    })))
  })

  it('parses the JSON envelope instead of returning the raw payload', () => {
    const decoded = decodeSessionMentionUri(mentionFromJson('"abc"'))
    expect(decoded).toBe('abc')
    expect(decoded).not.toBe('"abc"')
  })

  it('rejects malformed mentions, unrelated links and invalid JSON payloads', async () => {
    const invalid = [
      'dsh-session:', 'dsh-session:   ', 'dsh-session:!!!!', 'dsh-session:a',
      'https://example.com', 'src/index.ts', '',
      ...['not json', '123', 'null', '{"id":"abc"}', '""'].map(json => mentionFromJson(json)),
    ]
    await runScenarios(invalid.map(href => ({
      name: JSON.stringify(href),
      run: () => expect(decodeSessionMentionUri(href)).toBeUndefined(),
    })))
  })

  it('returns undefined when the bytes are not valid UTF-8', () => {
    const invalidUtf8 = Buffer.from([0xff, 0xfe]).toString('base64')
    expect(decodeSessionMentionUri(`dsh-session:${invalidUtf8}`)).toBeUndefined()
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

  it('does not linkify URLs inside code', async () => {
    const cases = [
      ['inline', 'use `https://example.com` here'],
      ['fenced', '```\nhttps://example.com\n```'],
      ['indented', '    https://example.com'],
    ] as const
    await runScenarios(cases.map(([name, source]) => ({
      name,
      run: () => expect(collectLinkHrefs(source)).toEqual([]),
    })))
  })

  it('keeps markdown links inside code fences as code', () => {
    const source = 'Here is code:\n```markdown\n[example](./example.ts)\n```\nAnd a real link [real](1000000161.png)'
    const fence = parser.parse(source, {}).find(token => token.type === 'fence')
    expect(fence?.content.trim()).toBe('[example](./example.ts)')
    expect(collectLinkHrefs(source)).toEqual(['1000000161.png'])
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
