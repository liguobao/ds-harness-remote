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
const META_TAG = /<meta\b(?:"[^"]*"|'[^']*'|[^'">])*>/gi
const LINK_TAG = /<link\b(?:"[^"]*"|'[^']*'|[^'">])*>/gi
const ANCHOR_TAG = /<(a|area)\b(?:"[^"]*"|'[^']*'|[^'">])*>/gi
const BLOCKED_ANCHOR_ATTRIBUTES = new Set(['href', 'xlink:href', 'ping', 'download'])

export function isHtmlPreviewPath(path: string): boolean {
  return /\.(?:html?)$/i.test(path)
}

/** Only the shell and its own srcdoc frame may load; links, redirects and data: navigations are denied. */
export function allowsHtmlPreviewNavigation(url: string): boolean {
  return url === 'about:blank' || url === 'about:srcdoc'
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
  // Neutralize at the document layer, not only in the WebView navigation
  // callback: react-native-webview's Android callback allows loads after 250ms
  // and its DownloadListener can fetch link targets without app consent.
  const cleaned = source
    .replace(META_TAG, '')
    .replace(LINK_TAG, '')
    .replace(ANCHOR_TAG, tag => stripAnchorAttributes(tag))
  const head = `${PREVIEW_META}${CHARSET_META}${VIEWPORT_META}`
  const doctype = /^\uFEFF?\s*<!doctype\b[^>]*>/i.exec(cleaned)
  if (doctype !== null) {
    const end = doctype[0].length
    return `${cleaned.slice(0, end)}${head}${cleaned.slice(end)}`
  }
  return `<!doctype html>${head}${cleaned.replace(/^\uFEFF/, '')}`
}

function escapeAttribute(value: string): string {
  return value.replace(/&/gu, '&amp;').replace(/"/gu, '&quot;')
}

interface ParsedAttribute {
  name: string
  start: number
  end: number
}

function parseAttributes(tag: string): ParsedAttribute[] | undefined {
  const attributes: ParsedAttribute[] = []
  let index = 1
  while (index < tag.length && !/[\s/>]/.test(tag[index]!)) index += 1
  while (index < tag.length) {
    while (index < tag.length && /\s/.test(tag[index]!)) index += 1
    if (index >= tag.length || tag[index] === '/' || tag[index] === '>') break
    const start = index
    while (index < tag.length && !/[\s=/>]/.test(tag[index]!)) index += 1
    const name = tag.slice(start, index).toLowerCase()
    if (name.length === 0) return undefined
    while (index < tag.length && /\s/.test(tag[index]!)) index += 1
    if (tag[index] === '=') {
      index += 1
      while (index < tag.length && /\s/.test(tag[index]!)) index += 1
      if (index >= tag.length) return undefined
      if (tag[index] === '"' || tag[index] === "'") {
        const end = tag.indexOf(tag[index]!, index + 1)
        if (end === -1) return undefined
        index = end + 1
      } else {
        while (index < tag.length && !/[\s>]/.test(tag[index]!)) index += 1
      }
    }
    attributes.push({ name, start, end: index })
  }
  return attributes
}

function stripAnchorAttributes(tag: string): string {
  const nameMatch = /^<([^\s/>]+)/.exec(tag)
  if (nameMatch === null) return tag
  const closing = /\/\s*>$/.test(tag) ? ' />' : '>'
  const attributes = parseAttributes(tag)
  if (attributes === undefined) return `<${nameMatch[1]}${closing}`
  const kept = attributes
    .filter(attribute => !BLOCKED_ANCHOR_ATTRIBUTES.has(attribute.name))
    .map(attribute => tag.slice(attribute.start, attribute.end))
  return `<${nameMatch[1]}${kept.length > 0 ? ` ${kept.join(' ')}` : ''}${closing}`
}
