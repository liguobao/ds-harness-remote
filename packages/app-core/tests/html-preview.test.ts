import { parse, serialize } from 'parse5'
import { describe, expect, it } from 'vitest'
import {
  htmlSourceChunks,
  tryHtmlPreview,
  allowsHtmlPreviewNavigation,
  HTML_PREVIEW_CSP,
  isHtmlPreviewPath,
  prepareHtmlPreviewDocument,
} from '../src/services/html-preview'

function innerDocument(shell: string): string {
  const marker = 'srcdoc="'
  const start = shell.indexOf(marker)
  expect(start).toBeGreaterThan(-1)
  const valueStart = start + marker.length
  const end = shell.indexOf('"', valueStart)
  expect(end).toBeGreaterThan(valueStart)
  return shell.slice(valueStart, end).replace(/&quot;/g, '"').replace(/&amp;/g, '&')
}

describe('HTML static preview', () => {
  it('routes only HTML file paths through the static renderer', () => {
    expect(isHtmlPreviewPath('index.html')).toBe(true)
    expect(isHtmlPreviewPath('docs/page.HTM')).toBe(true)
    expect(isHtmlPreviewPath('docs/page.svg')).toBe(false)
    expect(isHtmlPreviewPath('docs/page.html.txt')).toBe(false)
    expect(isHtmlPreviewPath('docs/page.md')).toBe(false)
  })

  it('denies every navigation except the shell and its srcdoc frame', () => {
    expect(allowsHtmlPreviewNavigation('about:blank')).toBe(true)
    expect(allowsHtmlPreviewNavigation('about:srcdoc')).toBe(true)
    expect(allowsHtmlPreviewNavigation('https://example.com/')).toBe(false)
    expect(allowsHtmlPreviewNavigation('http://127.0.0.1/')).toBe(false)
    expect(allowsHtmlPreviewNavigation('file:///etc/passwd')).toBe(false)
    expect(allowsHtmlPreviewNavigation('javascript:alert(1)')).toBe(false)
    expect(allowsHtmlPreviewNavigation('data:text/html,<script>alert(1)</script>')).toBe(false)
    expect(allowsHtmlPreviewNavigation('about:blank#section')).toBe(false)
  })

  it('installs a deny-by-default policy before any source markup', () => {
    const source = '<img src="https://example.com/tracker.png"><p>hello</p>'
    const document = prepareHtmlPreviewDocument(source)
    expect(document.startsWith('<!doctype html><html><head><meta http-equiv="Content-Security-Policy"')).toBe(true)
    expect(document).toContain("frame-src about:")
    expect(document.slice(0, document.indexOf('<iframe'))).toContain("font-src 'none'")
    expect(HTML_PREVIEW_CSP).toContain("font-src 'none'")
    expect(document).toContain('sandbox=""')
    const inner = innerDocument(document)
    expect(inner.startsWith('<!doctype html><meta http-equiv="Content-Security-Policy"')).toBe(true)
    expect(inner.indexOf(HTML_PREVIEW_CSP)).toBeLessThan(inner.indexOf(source))
    expect(HTML_PREVIEW_CSP).toContain("default-src 'none'")
    expect(HTML_PREVIEW_CSP).toContain("script-src 'none'")
    expect(HTML_PREVIEW_CSP).toContain("style-src 'unsafe-inline'")
    expect(HTML_PREVIEW_CSP).toContain('img-src data:')
    expect(HTML_PREVIEW_CSP).toContain("frame-src 'none'")
    expect(HTML_PREVIEW_CSP).toContain("connect-src 'none'")
    expect(HTML_PREVIEW_CSP).toContain("form-action 'none'")
    expect(HTML_PREVIEW_CSP).toContain("base-uri 'none'")
    expect(HTML_PREVIEW_CSP).not.toContain('unsafe-eval')
    expect(HTML_PREVIEW_CSP).not.toContain('https:')
  })

  it('preserves a doctype and replaces every author meta tag with the preview policy and viewport', () => {
    const source = '<!DOCTYPE html>\n<html><head><meta name="viewport" content="width=1200"><meta http-equiv="re&#102;resh" content="0;url=https://example.com"></head><body>ok</body></html>'
    const document = prepareHtmlPreviewDocument(source)
    expect(document.startsWith('<!doctype html><html><head>')).toBe(true)
    const inner = innerDocument(document)
    expect(inner.startsWith('<!DOCTYPE html><meta http-equiv="Content-Security-Policy"')).toBe(true)
    expect(inner).not.toContain('re&#102;resh')
    expect(inner).not.toContain('width=1200')
    expect(inner.match(/name="viewport"/g)).toHaveLength(1)
    expect(inner).toContain('<meta charset="utf-8">')
    expect(inner).toContain('<meta name="viewport" content="width=device-width, initial-scale=1">')
  })

  it('strips resource hints and neutralizes anchors without touching quoted tag content', () => {
    const document = prepareHtmlPreviewDocument(
      '<link rel="preconnect" href="https://example.com"><a class="btn" href="https://example.com" ping="https://example.com/p" download="x">link</a><area href="/map"><svg><a href="https://example.com"/></svg><section>ready</section>',
    )
    const inner = innerDocument(document)
    expect(document).not.toContain('<link')
    expect(inner).not.toContain('href=')
    expect(inner).not.toContain('ping=')
    expect(inner).not.toContain('download=')
    expect(inner).toContain('<a class="btn">link</a>')
    expect(inner).toContain('<area>')
    expect(inner).toContain('<svg><a></a></svg>')
    expect(inner).toContain('<section>ready</section>')
  })

  it.each([
    '<a href=https://example.com x=a">link</a>',
    '<a href="https://example.com" download x=a">download</a>',
    "<area/href=/map x=a'>",
    '<svg><a xlink:href="/map" x=a"><text>link</text></a></svg>',
    '<meta http-equiv=refresh content=0;url=/go x=a">',
    '<link rel=preconnect href=https://example.com x=a">',
    '<a/href=/go ping=/track download>link</a>',
    '<svg><a><set attributeName="href" to="/go"/></a></svg>',
  ])('removes navigation before the WebView parses %s', source => {
    const inner = innerDocument(prepareHtmlPreviewDocument(source))
    const reparsed = serialize(parse(inner, { scriptingEnabled: false }))
    expect(reparsed).not.toMatch(/(?:href|ping|download)=|<link\b|http-equiv="refresh"|<set\b/i)
  })

  it('escapes the srcdoc attribute so source quotes cannot escape the sandboxed frame', () => {
    const document = prepareHtmlPreviewDocument('<p title="quoted">x & y</p>')
    expect(document).toContain('&quot;quoted&quot;')
    expect(document).toContain('x &amp;amp; y')
    expect(innerDocument(document)).toContain('<p title="quoted">x &amp; y</p>')
  })
})

it('bounds HTML parsing by UTF-8 bytes and markup density while preserving complete source', () => {
  expect(tryHtmlPreview('a'.repeat(256 * 1024))).toBeDefined()
  expect(tryHtmlPreview('界'.repeat(90_000))).toBeUndefined()
  expect(tryHtmlPreview('<br>'.repeat(4097))).toBeUndefined()
  const source = 'a'.repeat(4095) + '😀' + 'b'.repeat(4093) + '\r\n' + '界'.repeat(90_000)
  const chunks = htmlSourceChunks(source)
  expect(chunks.join('')).toBe(source)
  expect(chunks.every(chunk => chunk.length <= 4096 && !/[\uD800-\uDBFF\r]$/u.test(chunk))).toBe(true)
})
