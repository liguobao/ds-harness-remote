import { StyleSheet } from 'react-native'
import { compactType, DEFAULT_CHAT_APPEARANCE, radius, resolveChatMetrics } from './theme'
import type { ChatAppearance, ThemeColors } from './theme'
import { monoFontFamily } from './platform-style'
import type { Token } from 'markdown-it'

export interface MarkdownNode {
  key: number
  token: Token
  children: MarkdownNode[]
}

export interface TaskItemInfo {
  isTask: boolean
  checked: boolean
  children: MarkdownNode[]
}

function cloneToken(token: Token, patchProps: Partial<Token>): Token {
  return Object.assign(Object.create(Object.getPrototypeOf(token)), token, patchProps)
}

/**
 * Pure, non-mutating task list detector adhering strictly to GFM task list specification.
 * Inspects ONLY the very first text token of the first inline child.
 * Clones nodes/tokens if task prefix is stripped so the original parse tree is 100% immutable.
 */
export function getTaskInfo(node: MarkdownNode): TaskItemInfo {
  if (node.token.type !== 'list_item_open' || node.children.length === 0) {
    return { isTask: false, checked: false, children: node.children }
  }
  const firstChild = node.children[0]
  if (!firstChild) return { isTask: false, checked: false, children: node.children }

  let targetInline: MarkdownNode | null = null
  if (firstChild.token.type === 'paragraph_open' && firstChild.children.length > 0) {
    targetInline = firstChild.children[0] ?? null
  } else if (firstChild.token.type === 'inline') {
    targetInline = firstChild
  }
  if (!targetInline || targetInline.token.type !== 'inline' || !targetInline.token.children?.length) {
    return { isTask: false, checked: false, children: node.children }
  }
  const firstText = targetInline.token.children[0]
  if (!firstText || firstText.type !== 'text') {
    return { isTask: false, checked: false, children: node.children }
  }

  // Must match [ ] or [x]/[X] followed strictly by whitespace or line end
  const m = firstText.content.match(/^\[([ xX])\](\s+|$)/)
  if (!m) {
    return { isTask: false, checked: false, children: node.children }
  }

  // If there is no whitespace within the first text token and there are subsequent tokens,
  // ensure the next token is a line break (softbreak/hardbreak) rather than unspaced inline formatting
  // such as - [x]**suffix** or - [ ]`code`.
  if (m[2] === '' && targetInline.token.children.length > 1) {
    const nextToken = targetInline.token.children[1]
    if (nextToken && nextToken.type !== 'softbreak' && nextToken.type !== 'hardbreak') {
      return { isTask: false, checked: false, children: node.children }
    }
  }

  const checked = (m[1] ?? '').toLowerCase() === 'x'
  const prefixLen = m[0].length

  // Immutably clone without mutating original token content!
  const clonedFirstText = cloneToken(firstText, { content: firstText.content.slice(prefixLen) })
  const clonedInlineToken = cloneToken(targetInline.token, {
    children: [clonedFirstText, ...targetInline.token.children.slice(1)],
  })
  const clonedInlineNode: MarkdownNode = { ...targetInline, token: clonedInlineToken }

  let newChildren: MarkdownNode[]
  if (firstChild.token.type === 'paragraph_open') {
    const clonedP: MarkdownNode = { ...firstChild, children: [clonedInlineNode, ...firstChild.children.slice(1)] }
    newChildren = [clonedP, ...node.children.slice(1)]
  } else {
    newChildren = [clonedInlineNode, ...node.children.slice(1)]
  }

  return { isTask: true, checked, children: newChildren }
}

export function detectAndStripTask(node: MarkdownNode): { isTask: boolean; checked: boolean } {
  const info = getTaskInfo(node)
  return { isTask: info.isTask, checked: info.checked }
}

export interface CalloutInfo {
  isCallout: boolean
  type: 'NOTE' | 'TIP' | 'WARNING' | 'INFO' | 'IMPORTANT' | 'CAUTION'
  title: string
  body: string
}

export interface CalloutNodeInfo {
  isCallout: boolean
  type: CalloutInfo['type']
  title: string
  children: MarkdownNode[]
}

const CALLOUT_TITLES: Record<string, string> = {
  NOTE: '说明',
  TIP: '提示',
  INFO: '信息',
  IMPORTANT: '重要',
  WARNING: '警告',
  CAUTION: '注意',
}

export function parseCallout(text: string): CalloutInfo | null {
  const match = text.match(/^\[!(NOTE|TIP|WARNING|INFO|IMPORTANT|CAUTION)\][^\S\r\n]*(?:([^\r\n]+))?(?:\r?\n([\s\S]*))?$/i)
  if (!match) return null
  const type = (match[1] ?? 'NOTE').toUpperCase() as CalloutInfo['type']
  const customTitle = match[2]?.trim()
  const title = customTitle || CALLOUT_TITLES[type] || type
  const body = match[3]?.trim() ?? ''
  return { isCallout: true, type, title, body }
}

/**
 * Parses blockquote node into a Callout representation while preserving
 * rich markdown children (bold, links, code, lists) and leaving original tokens immutable.
 * Entire declaration line and its trailing line break are cleanly consumed.
 */
export function parseCalloutNode(node: MarkdownNode): CalloutNodeInfo | null {
  if (node.token.type !== 'blockquote_open' || node.children.length === 0) return null
  const firstP = node.children[0]
  if (!firstP || firstP.token.type !== 'paragraph_open' || firstP.children.length === 0) return null
  const inline = firstP.children[0]
  if (!inline || inline.token.type !== 'inline' || !inline.token.children?.length) return null

  // The declaration MUST begin with a plain text token starting with [! (never inline code `[!NOTE]`)
  const firstToken = inline.token.children[0]
  if (!firstToken || firstToken.type !== 'text' || !firstToken.content.startsWith('[!')) {
    return null
  }

  // Declaration line ends at the first softbreak or hardbreak
  const breakIndex = inline.token.children.findIndex((t: Token) => t.type === 'softbreak' || t.type === 'hardbreak')
  const headerTokens = breakIndex >= 0 ? inline.token.children.slice(0, breakIndex) : inline.token.children

  const match = firstToken.content.match(/^\[!(NOTE|TIP|WARNING|INFO|IMPORTANT|CAUTION)\][^\S\r\n]*(.*)$/i)
  if (!match) return null

  const type = (match[1] ?? 'NOTE').toUpperCase() as CalloutInfo['type']
  const firstTokenTitlePart = match[2] || ''
  const remainingHeaderTokensText = headerTokens.slice(1).map((t: Token) => t.content).join('')
  const customTitle = (firstTokenTitlePart + remainingHeaderTokensText).trim()
  const title = customTitle || CALLOUT_TITLES[type] || type

  // Body tokens inside the first paragraph (cleanly stripped of declaration line and its trailing break!)
  const bodyTokens = breakIndex >= 0 ? inline.token.children.slice(breakIndex + 1) : []
  let newChildren: MarkdownNode[]
  if (bodyTokens.length > 0) {
    const clonedInlineToken = cloneToken(inline.token, { children: bodyTokens })
    const clonedInlineNode: MarkdownNode = { ...inline, token: clonedInlineToken }
    const clonedP: MarkdownNode = { ...firstP, children: [clonedInlineNode, ...firstP.children.slice(1)] }
    newChildren = [clonedP, ...node.children.slice(1)]
  } else {
    newChildren = node.children.slice(1)
  }

  return { isCallout: true, type, title, children: newChildren }
}

export function headingStyle(tag: string, styles: ReturnType<typeof createMarkdownStyles>) {
  if (tag === 'h1') return styles.h1
  if (tag === 'h2') return styles.h2
  if (tag === 'h3') return styles.h3
  return styles.h4
}

export function createMarkdownStyles(
  colors: ThemeColors,
  appearance: ChatAppearance = DEFAULT_CHAT_APPEARANCE,
) {
  // Android preserves inline span colors under the selection highlight.
  const highContrast = colors.outlineWidth > 0
  const link = { color: highContrast ? colors.ink : colors.primary }
  const secondaryInk = highContrast ? colors.ink : colors.muted
  const t = compactType
  const m = resolveChatMetrics(appearance)
  return StyleSheet.create({
    container: { alignSelf: 'stretch' },
    paragraph: {
      ...t.body,
      fontSize: m.bodyFontSize,
      lineHeight: m.bodyLineHeight,
      letterSpacing: m.letterSpacing,
      color: colors.ink,
      marginBottom: m.paragraphGap,
    },
    heading: {
      color: colors.ink,
      fontWeight: '700',
      marginTop: m.headingTopGap,
      marginBottom: m.headingBottomGap,
    },
    firstHeading: {
      marginTop: 0,
    },
    h1: { fontSize: m.h1Size, lineHeight: m.h1LineHeight, letterSpacing: m.displayLetterSpacing, includeFontPadding: false },
    h2: { fontSize: m.h2Size, lineHeight: m.h2LineHeight, letterSpacing: m.displayLetterSpacing, includeFontPadding: false },
    h3: { fontSize: m.h3Size, lineHeight: m.h3LineHeight, letterSpacing: m.headingLetterSpacing, includeFontPadding: false },
    h4: { fontSize: m.h4Size, lineHeight: m.h4LineHeight, letterSpacing: m.headingLetterSpacing, includeFontPadding: false },
    strong: { fontWeight: '700' },
    emphasis: { fontStyle: 'italic' },
    strike: { textDecorationLine: 'line-through' },
    link: { ...link, fontWeight: '500' },
    // Underline lives on a text-only wrapper (linkText/actionLinkText) so the
    // leading link icon glyph does not inherit the parent's underline.
    linkText: highContrast ? { textDecorationLine: 'underline' as const } : {},
    actionLink: {
      color: link.color,
      fontWeight: '600',
    },
    actionLinkText: { textDecorationLine: 'underline' },
    linkExternal: { ...link, fontWeight: '500' },
    linkExternalIcon: { fontSize: 11, color: link.color, fontWeight: '600' },
    citationBadge: { backgroundColor: colors.surfaceStrong, borderRadius: 4, paddingHorizontal: 5, paddingVertical: 1, marginHorizontal: 2 },
    citationText: { fontSize: 11, fontWeight: '600', color: link.color },
    blockedLink: { color: secondaryInk, textDecorationLine: 'line-through' },
    inlineCode: {
      fontFamily: monoFontFamily,
      fontSize: m.inlineCodeFontSize,
      fontWeight: '500',
      letterSpacing: m.codeLetterSpacing,
      color: colors.ink,
      backgroundColor: colors.surfaceStrong,
      paddingHorizontal: 5,
      paddingVertical: 1.5,
      borderRadius: 5,
      includeFontPadding: false,
    },
    mentionCode: { ...link, ...(highContrast ? { textDecorationLine: 'underline' as const } : {}), backgroundColor: colors.primarySoft, borderRadius: 5, paddingHorizontal: 5 },
    imageAlt: { color: secondaryInk, fontStyle: 'italic' },
    codeBlock: {
      alignSelf: 'stretch',
      borderRadius: 16,
      backgroundColor: colors.codeSurface ?? colors.surface,
      paddingHorizontal: 16,
      paddingVertical: 14,
      marginBottom: m.paragraphGap,
    },
    code: { fontFamily: monoFontFamily, fontSize: m.codeFontSize, lineHeight: m.codeLineHeight, letterSpacing: m.codeLetterSpacing, color: colors.ink, includeFontPadding: false },
    blockquote: {
      borderLeftWidth: 3,
      borderLeftColor: colors.outlineWidth > 0 ? colors.outline : colors.border,
      backgroundColor: colors.toolSurface ?? colors.surfaceStrong,
      paddingHorizontal: 12,
      paddingVertical: Math.max(8, Math.round(m.paragraphGap * 0.85)),
      borderRadius: 6,
      marginBottom: m.paragraphGap,
    },
    blockquoteContent: {
      marginBottom: -m.paragraphGap,
    },
    blockquotePreview: { backgroundColor: colors.surfaceStrong, borderColor: 'transparent', borderLeftWidth: 3, borderLeftColor: colors.outlineWidth > 0 ? colors.outline : colors.border, borderRadius: 6, marginVertical: m.listGap },
    calloutCard: { borderRadius: radius.md, borderWidth: 1, padding: 10, marginVertical: m.paragraphGap, alignSelf: 'stretch' },
    calloutHeader: { flexDirection: 'row', alignItems: 'center', gap: 8, marginBottom: 4 },
    calloutIconWrap: { width: 18, height: 18, borderRadius: 9, alignItems: 'center', justifyContent: 'center' },
    calloutTitle: { ...t.smallStrong, fontSize: m.calloutBodyFontSize, lineHeight: Math.round(m.calloutBodyFontSize * 1.35), fontWeight: '600' },
    calloutBody: { ...t.body, fontSize: m.calloutBodyFontSize, lineHeight: m.calloutBodyLineHeight, letterSpacing: m.letterSpacing },
    calloutBodyContainer: { marginTop: 4, marginBottom: -m.paragraphGap },
    list: { gap: m.listGap, marginBottom: m.paragraphGap },
    listItem: { flexDirection: 'row', alignItems: 'flex-start' },
    listMarker: { ...t.body, fontSize: m.bodyFontSize, lineHeight: m.bodyLineHeight, letterSpacing: m.letterSpacing, color: colors.muted, width: m.listMarkerWidth, includeFontPadding: false },
    // `flex: 1` sets flexBasis to 0%, which collapses to zero width when the
    // bubble around it sizes itself to its content (user bubbles are
    // alignSelf: 'flex-end' + maxWidth percentage). Keep an auto basis so the
    // column reports its own content width while still filling wide parents.
    listContent: { flexGrow: 1, flexShrink: 1, minWidth: 0 },
    checkboxChecked: { width: m.checkboxSize, height: m.checkboxSize, borderRadius: Math.max(4, Math.round(m.checkboxSize * 0.25)), alignItems: 'center', justifyContent: 'center' as const, marginRight: 8, marginTop: Math.max(2, Math.round((m.bodyLineHeight - m.checkboxSize) / 2)) },
    checkboxUnchecked: { width: m.checkboxSize, height: m.checkboxSize, borderRadius: Math.max(4, Math.round(m.checkboxSize * 0.25)), borderWidth: 1.5, marginRight: 8, marginTop: Math.max(2, Math.round((m.bodyLineHeight - m.checkboxSize) / 2)) },
    rule: { height: StyleSheet.hairlineWidth, backgroundColor: colors.separator, marginTop: m.headingTopGap, marginBottom: m.paragraphGap },
    tableContainer: { alignSelf: 'stretch', flexGrow: 0, flexShrink: 0, marginVertical: m.paragraphGap },
    tableScrollContent: { minWidth: '100%' },
    table: { borderWidth: colors.outlineWidth > 0 ? colors.outlineWidth : StyleSheet.hairlineWidth, borderColor: colors.outlineWidth > 0 ? colors.outline : colors.border, borderRadius: radius.sm, overflow: 'hidden', minWidth: '100%' },
    tableRow: { flexDirection: 'row', minWidth: '100%' },
    tableCell: { minWidth: 80, paddingHorizontal: 9, paddingVertical: 7, borderRightWidth: colors.outlineWidth > 0 ? colors.outlineWidth : StyleSheet.hairlineWidth, borderBottomWidth: colors.outlineWidth > 0 ? colors.outlineWidth : StyleSheet.hairlineWidth, borderColor: colors.outlineWidth > 0 ? colors.outline : colors.border, justifyContent: 'center' },
    tableHeader: { backgroundColor: colors.surfaceStrong },
    tableHeaderText: { ...t.smallStrong, fontSize: m.tableFontSize, lineHeight: m.tableLineHeight, letterSpacing: m.letterSpacing, fontWeight: '600', color: colors.ink },
    tableText: { ...t.small, fontSize: m.tableFontSize, lineHeight: m.tableLineHeight, letterSpacing: m.letterSpacing, color: colors.ink },
  })
}

/**
 * Compact, visually subordinate markdown stylesheet for reasoning disclosures
 * and tool-detail markdown blocks so thinking text stays smaller than the main
 * assistant prose and inline code chips have comfortable vertical breathing room.
 */
export function createCompactMarkdownStyles(
  colors: ThemeColors,
  appearance: ChatAppearance = DEFAULT_CHAT_APPEARANCE,
) {
  const base = createMarkdownStyles(colors, appearance)
  const m = resolveChatMetrics(appearance)
  const bodySize = Math.min(12.5, Math.max(11.5, m.bodyFontSize - 3))
  const bodyLineHeight = Math.round(bodySize * 1.6)
  const inlineCodeSize = Math.max(10.5, bodySize - 1)
  const codeSize = Math.max(11, bodySize - 1)
  const codeLineHeight = Math.round(codeSize * 1.48)
  const gap = 6
  return {
    ...base,
    ...StyleSheet.create({
      paragraph: {
        ...base.paragraph,
        fontSize: bodySize,
        lineHeight: bodyLineHeight,
        color: colors.outlineWidth > 0 ? colors.ink : colors.muted,
        marginBottom: gap,
      },
      heading: {
        ...base.heading,
        color: colors.ink,
        marginTop: 8,
        marginBottom: 4,
      },
      h1: { ...base.h1, fontSize: bodySize + 2.5, lineHeight: bodyLineHeight + 2 },
      h2: { ...base.h2, fontSize: bodySize + 1.5, lineHeight: bodyLineHeight + 1 },
      h3: { ...base.h3, fontSize: bodySize + 0.5, lineHeight: bodyLineHeight },
      h4: { ...base.h4, fontSize: bodySize, lineHeight: bodyLineHeight },
      inlineCode: {
        ...base.inlineCode,
        fontSize: inlineCodeSize,
        paddingHorizontal: 4,
        paddingVertical: 1,
        borderRadius: 4,
        backgroundColor: colors.surfaceStrong,
      },
      codeBlock: {
        ...base.codeBlock,
        borderRadius: 10,
        paddingHorizontal: 10,
        paddingVertical: 8,
        marginBottom: gap,
      },
      code: {
        ...base.code,
        fontSize: codeSize,
        lineHeight: codeLineHeight,
      },
      list: {
        ...base.list,
        gap: 4,
        marginBottom: gap,
      },
      listMarker: {
        ...base.listMarker,
        fontSize: bodySize,
        lineHeight: bodyLineHeight,
        width: Math.max(16, m.listMarkerWidth - 4),
      },
      blockquote: {
        ...base.blockquote,
        paddingHorizontal: 10,
        paddingVertical: 6,
        marginBottom: gap,
      },
      blockquoteContent: {
        marginBottom: -gap,
      },
      rule: {
        ...base.rule,
        marginTop: 6,
        marginBottom: gap,
      },
    }),
  }
}
