import React, { memo, useCallback, useEffect, useRef, useState } from 'react'
import {
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
  type StyleProp,
  type TextStyle,
  type ViewStyle,
} from 'react-native'
import { copyText } from './copy-text'
import { TextSelect } from 'lucide-react-native'
import { strings } from '../locales/i18n'
import { SelectableText, TextSelectionSheet } from './selectable-text'
import { useTheme } from './theme-context'
import {
  HIGH_CONTRAST_SEARCH_HIGHLIGHT_TOKENS,
  SEARCH_HIGHLIGHT_TOKENS,
  buildThemeFromPalette,
  resolveChatMetrics,
  type SearchHighlightTokens,
} from './theme'
import { monoFontFamily } from './platform-style'
import { formatCodeLanguageLabel, highlightCode, partitionHighlightedCodeTokens, syntaxPaletteForTheme, type SyntaxPalette, type SyntaxToken, type SyntaxTokenKind } from './syntax-highlight'
import { IconCopyOutline, IconCheckOutline } from './dsh-icons'
import { findMatchRanges, type TextMatchRange } from '../screens/chat/chat-search'

export interface CodeBlockSearchHighlight {
  query: string
  activeLocalIndex: number | null
  baseIndex: number
}

export interface CodeBlockProps {
  code: string
  language?: string
  style?: StyleProp<ViewStyle>
  searchHighlight?: CodeBlockSearchHighlight
}

const COPY_RESET_MS = 2000
export const MAX_HIGHLIGHT_CACHE_ENTRIES = 256
export const MAX_HIGHLIGHT_CACHE_CODE_LEN = 16_384

const highlightCache = new Map<string, SyntaxToken[]>()

export function highlightCodeCached(cleanCode: string, language?: string): SyntaxToken[] {
  if (cleanCode.length > MAX_HIGHLIGHT_CACHE_CODE_LEN) {
    return highlightCode(cleanCode, language)
  }
  const key = `${language ?? ''}\0${cleanCode}`
  const cached = highlightCache.get(key)
  if (cached !== undefined) {
    highlightCache.delete(key)
    highlightCache.set(key, cached)
    return cached
  }
  const tokens = highlightCode(cleanCode, language)
  if (highlightCache.size >= MAX_HIGHLIGHT_CACHE_ENTRIES) {
    const oldestKey = highlightCache.keys().next().value
    if (oldestKey !== undefined) highlightCache.delete(oldestKey)
  }
  highlightCache.set(key, tokens)
  return tokens
}

const paletteStylesCache = new WeakMap<SyntaxPalette, Record<SyntaxTokenKind, StyleProp<TextStyle>>>()

function getPaletteTokenStyles(palette: SyntaxPalette): Record<SyntaxTokenKind, StyleProp<TextStyle>> {
  const cached = paletteStylesCache.get(palette)
  if (cached !== undefined) return cached
  const map: Record<SyntaxTokenKind, StyleProp<TextStyle>> = {
    plain: undefined,
    comment: { color: palette.comment },
    string: { color: palette.string },
    keyword: { color: palette.keyword },
    number: { color: palette.number },
    type: { color: palette.type },
    function: { color: palette.function },
    property: { color: palette.property },
    operator: { color: palette.operator },
  }
  paletteStylesCache.set(palette, map)
  return map
}

/**
 * Returns true when a token requires a distinct foreground color span instead of
 * coalescing into surrounding plain text.
 */
function isDistinctColoredToken(token: SyntaxToken, palette: SyntaxPalette): boolean {
  if (token.kind === 'plain' || token.text.trim().length === 0) return false
  return palette[token.kind] !== palette.plain
}

/** Count rendered styled spans after folding tokens whose color equals `palette.plain`. */
export function countRenderedStyledSpans(tokens: readonly SyntaxToken[], palette: SyntaxPalette): number {
  let count = 0
  for (let i = 0; i < tokens.length; i += 1) {
    if (isDistinctColoredToken(tokens[i]!, palette)) count += 1
  }
  return count
}

function countNewlinesInTokens(tokens: readonly SyntaxToken[]): number {
  let lines = 1
  for (let i = 0; i < tokens.length; i += 1) {
    const text = tokens[i]!.text
    for (let j = 0; j < text.length; j += 1) {
      if (text.charCodeAt(j) === 10) lines += 1
    }
  }
  return lines
}

function renderCoalescedCodeTokens(tokens: readonly SyntaxToken[], palette: SyntaxPalette) {
  const tokenStyles = getPaletteTokenStyles(palette)
  const out: React.ReactNode[] = []
  let plainBuffer = ''
  const flushPlain = () => {
    if (plainBuffer.length > 0) {
      out.push(plainBuffer)
      plainBuffer = ''
    }
  }
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]!
    if (!isDistinctColoredToken(token, palette)) {
      plainBuffer += token.text
      continue
    }
    flushPlain()
    out.push(
      <Text key={i} style={tokenStyles[token.kind]}>
        {token.text}
      </Text>,
    )
  }
  flushPlain()
  return out
}

function renderHighlightedLineTokens(
  lineTokens: readonly SyntaxToken[],
  ranges: readonly TextMatchRange[],
  baseIndex: number,
  activeLocalIndex: number | null,
  palette: SyntaxPalette,
  searchTokens: SearchHighlightTokens,
): React.ReactNode[] {
  const tokenStyles = getPaletteTokenStyles(palette)
  if (ranges.length === 0) {
    return renderCoalescedCodeTokens(lineTokens, palette)
  }
  const activeBg = searchTokens.activeBg
  const activeFg = searchTokens.activeFg
  const inactiveBg = searchTokens.bg
  const inactiveFg = searchTokens.fg
  const out: React.ReactNode[] = []
  let pos = 0
  let rangeIdx = 0
  let keyCounter = 0
  for (let i = 0; i < lineTokens.length; i += 1) {
    const token = lineTokens[i]!
    const tokenEnd = pos + token.text.length
    let cursor = pos
    while (rangeIdx < ranges.length && ranges[rangeIdx]!.end <= cursor) {
      rangeIdx += 1
    }
    while (cursor < tokenEnd) {
      const range = rangeIdx < ranges.length ? ranges[rangeIdx] : undefined
      if (range === undefined || range.start >= tokenEnd) {
        const chunk = token.text.slice(cursor - pos)
        if (chunk.length > 0) {
          out.push(token.kind === 'plain' ? chunk : <Text key={keyCounter++} style={tokenStyles[token.kind]}>{chunk}</Text>)
        }
        cursor = tokenEnd
      } else if (cursor < range.start) {
        const end = Math.min(tokenEnd, range.start)
        const chunk = token.text.slice(cursor - pos, end - pos)
        if (chunk.length > 0) {
          out.push(token.kind === 'plain' ? chunk : <Text key={keyCounter++} style={tokenStyles[token.kind]}>{chunk}</Text>)
        }
        cursor = end
      } else {
        const end = Math.min(tokenEnd, range.end)
        const chunk = token.text.slice(cursor - pos, end - pos)
        const isActive = activeLocalIndex === baseIndex + rangeIdx
        if (chunk.length > 0) {
          out.push(
            <Text
              key={keyCounter++}
              style={[
                tokenStyles[token.kind],
                {
                  backgroundColor: isActive ? activeBg : inactiveBg,
                  color: isActive ? activeFg : inactiveFg,
                  fontWeight: isActive ? '700' : undefined,
                },
              ]}
            >
              {chunk}
            </Text>,
          )
        }
        cursor = end
        if (cursor >= range.end) rangeIdx += 1
      }
    }
    pos = tokenEnd
  }
  return out
}

function splitHighlightedLines(
  tokens: readonly SyntaxToken[],
  palette: SyntaxPalette,
  searchTokens: SearchHighlightTokens,
  searchHighlight?: CodeBlockSearchHighlight,
): React.ReactNode[][] {
  const tokenChunks = partitionHighlightedCodeTokens(tokens)
  let lineBase = searchHighlight?.baseIndex ?? 0
  return tokenChunks.map(chunkTokens => {
    if (chunkTokens.length === 0) return [' ']
    if (searchHighlight !== undefined) {
      const lineText = chunkTokens.map(t => t.text).join('')
      const ranges = findMatchRanges(lineText, searchHighlight.query)
      const nodes = renderHighlightedLineTokens(
        chunkTokens,
        ranges,
        lineBase,
        searchHighlight.activeLocalIndex,
        palette,
        searchTokens,
      )
      lineBase += ranges.length
      return nodes
    }
    return renderCoalescedCodeTokens(chunkTokens, palette)
  })
}

export const ANDROID_SPLIT_STYLED_SPAN_THRESHOLD = 128
export const ANDROID_SPLIT_LINE_COUNT_THRESHOLD = 48

export function shouldSplitCodeBlockByLine(tokens: readonly SyntaxToken[], palette: SyntaxPalette): boolean {
  return countRenderedStyledSpans(tokens, palette) > ANDROID_SPLIT_STYLED_SPAN_THRESHOLD
    || countNewlinesInTokens(tokens) > ANDROID_SPLIT_LINE_COUNT_THRESHOLD
}

export { formatCodeLanguageLabel }

export const CodeBlockView = memo(function CodeBlockView({ code, language, style, searchHighlight }: CodeBlockProps) {
  const { colors, scheme, paletteId, appearance, highContrast } = useTheme()
  const metrics = resolveChatMetrics(appearance)
  const useDarkCode = appearance.codeTheme === 'dark' || (appearance.codeTheme === 'auto' && scheme === 'dark')
  const codeScheme: 'light' | 'dark' = useDarkCode ? 'dark' : 'light'
  const palette = syntaxPaletteForTheme(colors, codeScheme, codeScheme === scheme ? undefined : paletteId, highContrast)
  const codeColors = codeScheme === scheme || paletteId === undefined
    ? colors
    : buildThemeFromPalette(paletteId, codeScheme, highContrast)
  const searchTokens = React.useMemo<SearchHighlightTokens>(() => {
    const fallback = (highContrast ? HIGH_CONTRAST_SEARCH_HIGHLIGHT_TOKENS : SEARCH_HIGHLIGHT_TOKENS)[codeScheme]
    return {
      bg: codeColors.searchMatchBg ?? fallback.bg,
      fg: codeColors.searchMatchFg ?? fallback.fg,
      activeBg: codeColors.searchMatchActiveBg ?? fallback.activeBg,
      activeFg: codeColors.searchMatchActiveFg ?? fallback.activeFg,
    }
  }, [codeColors, codeScheme, highContrast])
  const [copied, setCopied] = useState<boolean>(false)
  const [selectionSnapshot, setSelectionSnapshot] = useState<string>()
  const timeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const cleanCode = (code || '').replace(/\n+$/u, '')
  const label = formatCodeLanguageLabel(language)
  const tokens = React.useMemo(() => highlightCodeCached(cleanCode, language), [cleanCode, language])
  const splitByLine = Platform.OS === 'android' && shouldSplitCodeBlockByLine(tokens, palette)
  const tokenChildren = React.useMemo(() => {
    if (splitByLine) return null
    if (searchHighlight === undefined) return renderCoalescedCodeTokens(tokens, palette)
    const ranges = findMatchRanges(cleanCode, searchHighlight.query)
    return renderHighlightedLineTokens(
      tokens,
      ranges,
      searchHighlight.baseIndex,
      searchHighlight.activeLocalIndex,
      palette,
      searchTokens,
    )
  }, [splitByLine, tokens, palette, searchHighlight, cleanCode, searchTokens])
  const highlightedLines = React.useMemo(
    () => (splitByLine ? splitHighlightedLines(tokens, palette, searchTokens, searchHighlight) : null),
    [splitByLine, tokens, palette, searchHighlight, searchTokens],
  )

  useEffect(() => {
    return () => {
      if (timeoutRef.current) clearTimeout(timeoutRef.current)
    }
  }, [])

  const handleCopy = useCallback(async () => {
    try {
      await copyText(cleanCode)
      setCopied(true)
      if (timeoutRef.current) clearTimeout(timeoutRef.current)
      timeoutRef.current = setTimeout(() => setCopied(false), COPY_RESET_MS)
    } catch {
      // Ignore clipboard error on devices without permission
    }
  }, [cleanCode])

  const codeTextStyle: StyleProp<TextStyle> = [
    styles.codeText,
    {
      color: palette.plain,
      fontSize: metrics.codeFontSize,
      lineHeight: metrics.codeLineHeight,
      letterSpacing: metrics.codeLetterSpacing,
      flexShrink: 0,
    },
  ]

  const renderedTokens = highlightedLines !== null ? (
    <View style={styles.codeLinesScroll}>
      {highlightedLines.map((lineNodes, lineIdx) => (
        <Text key={lineIdx} selectable selectionColor={palette.selectionBg} style={codeTextStyle}>
          {lineNodes}
        </Text>
      ))}
    </View>
  ) : (
    <SelectableText selectionText={cleanCode} monospace selectionColor={palette.selectionBg} style={codeTextStyle}>
      {tokenChildren}
    </SelectableText>
  )

  return (
    <>
      <View
        style={[
          styles.container,
          {
            backgroundColor: palette.background,
            borderColor: palette.border,
            marginTop: Math.max(2, Math.round(metrics.paragraphGap * 0.25)),
            marginBottom: metrics.paragraphGap,
          },
          style,
        ]}
      >
        <View style={styles.header}>
          <Text numberOfLines={1} style={[styles.language, { color: palette.headerText }]}>
            {label}
          </Text>
          <View style={styles.headerActions}>
            {Platform.OS !== 'android' && cleanCode.length > 0 && (
              <Pressable
                onPress={() => setSelectionSnapshot(cleanCode)}
                accessibilityRole="button"
                accessibilityLabel={strings.messageActions.selectText}
                hitSlop={actionHitSlop}
                style={({ pressed }) => [
                  styles.actionButton,
                  { opacity: pressed ? (colors.outlineWidth > 0 ? 0.92 : 0.6) : 1 },
                ]}
              >
                <TextSelect size={15} color={palette.headerText} />
              </Pressable>
            )}
            <Pressable
              onPress={handleCopy}
              accessibilityRole="button"
              accessibilityLabel={copied ? strings.messageActions.copied : strings.tools.copyCode}
              hitSlop={actionHitSlop}
              style={({ pressed }) => [
                styles.actionButton,
                { opacity: pressed ? (colors.outlineWidth > 0 ? 0.92 : 0.6) : 1 },
              ]}
            >
              {copied ? (
                <IconCheckOutline size={16} color={codeColors.success} />
              ) : (
                <IconCopyOutline size={16} color={palette.headerText} />
              )}
            </Pressable>
          </View>
        </View>

        <ScrollView
          horizontal
          nestedScrollEnabled
          showsHorizontalScrollIndicator
          style={styles.scroll}
          contentContainerStyle={styles.scrollContent}
          keyboardShouldPersistTaps="handled"
        >
          {renderedTokens}
        </ScrollView>
      </View>
      {selectionSnapshot !== undefined && (
        <TextSelectionSheet
          text={selectionSnapshot}
          monospace
          onClosed={() => setSelectionSnapshot(undefined)}
        />
      )}
    </>
  )
})

const actionHitSlop = Platform.OS === 'ios' ? 0 : { top: 6, bottom: 6, left: 3, right: 3 }

const styles = StyleSheet.create({
  container: {
    borderRadius: 16,
    borderWidth: 1,
    overflow: 'hidden',
    alignSelf: 'stretch',
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 16,
    paddingTop: 10,
    paddingBottom: 4,
  },
  headerActions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Platform.OS === 'ios' ? 4 : 6,
  },
  language: {
    fontSize: 13,
    fontWeight: '400',
  },
  actionButton: {
    width: Platform.OS === 'ios' ? 36 : 28,
    height: Platform.OS === 'ios' ? 36 : 28,
    borderRadius: 6,
    alignItems: 'center',
    justifyContent: 'center',
  },
  scroll: {
    flexGrow: 0,
    flexShrink: 0,
  },
  scrollContent: {
    flexGrow: 1,
    paddingHorizontal: 16,
    paddingTop: 6,
    paddingBottom: 14,
  },
  codeLinesScroll: {
    alignItems: 'flex-start',
  },
  codeText: {
    fontFamily: monoFontFamily,
    includeFontPadding: false,
  },
})
