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
      letterSpacing: Math.max(0, m.letterSpacing - 0.1),
      marginTop: m.headingTopGap,
      marginBottom: m.headingBottomGap,
    },
    h1: { fontSize: m.h1Size, lineHeight: m.h1LineHeight, includeFontPadding: false },
    h2: { fontSize: m.h2Size, lineHeight: m.h2LineHeight, includeFontPadding: false },
    h3: { fontSize: m.h3Size, lineHeight: m.h3LineHeight, includeFontPadding: false },
    h4: { fontSize: m.h4Size, lineHeight: m.h4LineHeight, includeFontPadding: false },
    strong: { fontWeight: '700' },
    emphasis: { fontStyle: 'italic' },
    strike: { textDecorationLine: 'line-through' },
    link: { color: colors.primary, fontWeight: '500' },
    linkExternal: { color: colors.primary, fontWeight: '500' },
    linkExternalIcon: { fontSize: 11, color: colors.primary, fontWeight: '600' },
    citationBadge: { backgroundColor: colors.surfaceStrong, borderRadius: 4, paddingHorizontal: 5, paddingVertical: 1, marginHorizontal: 2 },
    citationText: { fontSize: 11, fontWeight: '600', color: colors.primary },
    blockedLink: { color: colors.muted, textDecorationLine: 'line-through' },
    inlineCode: {
      fontFamily: monoFontFamily,
      fontSize: m.inlineCodeFontSize,
      fontWeight: '500',
      letterSpacing: 0,
      color: colors.ink,
      backgroundColor: colors.surfaceStrong,
      paddingHorizontal: 5,
      paddingVertical: 1.5,
      borderRadius: 5,
      includeFontPadding: false,
    },
    mentionCode: { color: colors.primary, backgroundColor: colors.primarySoft, borderRadius: 5, paddingHorizontal: 5 },
    imageAlt: { color: colors.muted, fontStyle: 'italic' },
    codeBlock: {
      alignSelf: 'stretch',
      borderRadius: 16,
      backgroundColor: colors.codeSurface ?? colors.surface,
      paddingHorizontal: 16,
      paddingVertical: 14,
      marginBottom: m.paragraphGap,
    },
    code: { fontFamily: monoFontFamily, fontSize: m.codeFontSize, lineHeight: m.codeLineHeight, color: colors.ink, includeFontPadding: false },
    blockquote: {
      borderLeftWidth: 3,
      borderLeftColor: colors.primary,
      backgroundColor: colors.toolSurface ?? colors.surfaceStrong,
      paddingLeft: 12,
      paddingRight: 10,
      paddingVertical: 8,
      borderRadius: 6,
      marginBottom: m.paragraphGap,
    },
    blockquotePreview: { backgroundColor: colors.surfaceStrong, borderColor: 'transparent', borderLeftWidth: 3, borderLeftColor: colors.primary, borderRadius: 6, marginVertical: m.listGap },
    calloutCard: { borderRadius: radius.md, borderWidth: 1, padding: 10, marginVertical: m.paragraphGap, alignSelf: 'stretch' },
    calloutHeader: { flexDirection: 'row', alignItems: 'center', gap: 8, marginBottom: 4 },
    calloutIconWrap: { width: 18, height: 18, borderRadius: 9, alignItems: 'center', justifyContent: 'center' },
    calloutTitle: { ...t.smallStrong, fontWeight: '600' },
    calloutBody: { ...t.body, fontSize: Math.max(13, m.bodyFontSize - 0.5), lineHeight: Math.round(Math.max(13, m.bodyFontSize - 0.5) * 1.5), letterSpacing: m.letterSpacing },
    calloutBodyContainer: { marginTop: 4 },
    list: { gap: m.listGap, marginBottom: m.paragraphGap },
    listItem: { flexDirection: 'row', alignItems: 'flex-start' },
    listMarker: { ...t.body, fontSize: m.bodyFontSize, lineHeight: m.bodyLineHeight, color: colors.muted, width: 22 },
    // `flex: 1` sets flexBasis to 0%, which collapses to zero width when the
    // bubble around it sizes itself to its content (user bubbles are
    // alignSelf: 'flex-end' + maxWidth percentage). Keep an auto basis so the
    // column reports its own content width while still filling wide parents.
    listContent: { flexGrow: 1, flexShrink: 1, minWidth: 0 },
    checkboxChecked: { width: 16, height: 16, borderRadius: 4, alignItems: 'center', justifyContent: 'center' as const, marginRight: 8, marginTop: Math.max(3, Math.round((m.bodyLineHeight - 16) / 2)) },
    checkboxUnchecked: { width: 16, height: 16, borderRadius: 4, borderWidth: 1.5, marginRight: 8, marginTop: Math.max(3, Math.round((m.bodyLineHeight - 16) / 2)) },
    rule: { height: StyleSheet.hairlineWidth, backgroundColor: colors.separator, marginVertical: m.headingTopGap },
    tableContainer: { alignSelf: 'stretch', marginVertical: m.paragraphGap },
    tableScrollContent: { minWidth: '100%' },
    table: { borderWidth: StyleSheet.hairlineWidth, borderColor: colors.border, borderRadius: radius.sm, overflow: 'hidden', minWidth: '100%' },
    tableRow: { flexDirection: 'row', minWidth: '100%' },
    tableCell: { minWidth: 80, paddingHorizontal: 9, paddingVertical: 7, borderRightWidth: StyleSheet.hairlineWidth, borderBottomWidth: StyleSheet.hairlineWidth, borderColor: colors.border, justifyContent: 'center' },
    tableHeader: { backgroundColor: colors.surfaceStrong },
    tableHeaderText: { ...t.smallStrong, fontSize: Math.max(12.5, m.bodyFontSize - 1.5), fontWeight: '600', color: colors.ink },
    tableText: { ...t.small, fontSize: Math.max(12.5, m.bodyFontSize - 1.5), lineHeight: Math.round(Math.max(12.5, m.bodyFontSize - 1.5) * 1.45), color: colors.ink },
  })
}
