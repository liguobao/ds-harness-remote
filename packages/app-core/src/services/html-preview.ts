import { parse, serialize, type DefaultTreeAdapterTypes } from 'parse5'

/**
 * Static HTML preview hardening. The WebView disables JavaScript and file access;
 * this policy blocks every network load, form submission and nested frame, while
 * keeping inline CSS and data: images usable for self-contained documents.
 */
export const HTML_PREVIEW_CSP = "default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src 'none'; connect-src 'none'; frame-src 'none'; object-src 'none'; form-action 'none'; base-uri 'none'"

const SHELL_CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src 'none'; frame-src about:; child-src about:"
const SHELL_STYLE = 'html,body{margin:0;padding:0;width:100%;height:100%;overflow:hidden;background:#fff}iframe{display:block;width:100%;height:100%;border:0;background:#fff}'
const PREVIEW_META = `<meta http-equiv="Content-Security-Policy" content="${HTML_PREVIEW_CSP}">`
const CHARSET_META = '<meta charset="utf-8">'
const VIEWPORT_META = '<meta name="viewport" content="width=device-width, initial-scale=1">'
const BLOCKED_ELEMENTS = new Set([
  'base', 'meta', 'link', 'script', 'template', 'iframe', 'frame', 'object', 'embed',
  'noembed', 'noframes', 'plaintext', 'xmp',
  // SVG animations can write a new href after the document has been sanitized.
  'set', 'animate', 'animatemotion', 'animatetransform', 'animatecolor', 'discard',
])
const BLOCKED_ATTRIBUTES = new Set(['href', 'xlink:href', 'ping', 'download', 'action', 'formaction', 'srcdoc'])
const SAFE_NAME = /^[a-z][a-z0-9_.:-]*$/i

export function isHtmlPreviewPath(path: string): boolean {
  return /\.(?:html?)$/i.test(path)
}

/** Only the shell and its own srcdoc frame may load; links, redirects and data: navigations are denied. */
export function allowsHtmlPreviewNavigation(url: string): boolean {
  return url === 'about:blank' || url === 'about:srcdoc'
}

// Bound work before parse5 allocates a tree. Dense tables can exhaust the
// mobile JS heap well below the ordinary 8 MiB text reader limit.
const HTML_BYTES = 256 * 1024
const HTML_MARKERS = 4096

export function tryHtmlPreview(source: string): string | undefined {
  if (source.length > HTML_BYTES || new TextEncoder().encode(source).length > HTML_BYTES) return undefined
  let markers = 0
  for (let i = source.indexOf('<'); i !== -1; i = source.indexOf('<', i + 1)) {
    if (++markers > HTML_MARKERS) return undefined
  }
  try {
    return prepareHtmlPreviewDocument(source)
  } catch {
    // A deeply nested document can exceed the serializer's call stack.
    return undefined
  }
}

export function htmlSourceChunks(source: string): string[] {
  const chunks: string[] = []
  for (let start = 0; start < source.length;) {
    let end = Math.min(start + 4096, source.length)
    if (end < source.length) {
      const last = source.charCodeAt(end - 1)
      if ((last >= 0xd800 && last <= 0xdbff) || (last === 13 && source.charCodeAt(end) === 10)) end--
    }
    chunks.push(source.slice(start, end))
    start = end
  }
  return chunks
}

export function prepareHtmlPreviewDocument(source: string): string {
  const inner = prepareInnerDocument(source)
  return '<!doctype html><html><head>'
    + `<meta http-equiv="Content-Security-Policy" content="${SHELL_CSP}">`
    + `${CHARSET_META}${VIEWPORT_META}<style>${SHELL_STYLE}</style></head><body>`
    + `<iframe sandbox="" referrerpolicy="no-referrer" srcdoc="${escapeAttribute(inner)}"></iframe>`
    + '</body></html>'
}

function prepareInnerDocument(source: string): string {
  // Parse with the WebView's scripting flag. Its Android navigation callback
  // can time out, and downloads may bypass that callback entirely.
  const document = parse(source, { scriptingEnabled: false })
  const pending: DefaultTreeAdapterTypes.ParentNode[] = [document]
  while (pending.length > 0) {
    const parent = pending.pop()!
    parent.childNodes = parent.childNodes.filter(node => {
      if (!('tagName' in node)) return node.nodeName === '#text'
      const tag = node.tagName.toLowerCase()
      if (!SAFE_NAME.test(tag) || BLOCKED_ELEMENTS.has(tag)) return false
      node.attrs = node.attrs.filter(({ name }) =>
        SAFE_NAME.test(name) && !name.startsWith('on') && !BLOCKED_ATTRIBUTES.has(name.toLowerCase()))
      // Style is serialized as raw text. Do not let a second HTML parse
      // reinterpret its contents as markup, including across SVG boundaries.
      if (tag === 'style') {
        for (const child of node.childNodes) {
          if ('value' in child) child.value = child.value.replace(/</g, '\\3c ')
        }
      }
      pending.push(node)
      return true
    })
  }
  const doctype = /^\uFEFF?\s*(<!doctype html>)/i.exec(source)?.[1] ?? '<!doctype html>'
  return doctype + PREVIEW_META + CHARSET_META + VIEWPORT_META + serialize(document, { scriptingEnabled: false })
}

function escapeAttribute(value: string): string {
  return value.replace(/&/gu, '&amp;').replace(/"/gu, '&quot;')
}
