import { ChevronDown, ChevronUp, X } from 'lucide-react-native'
import { useEffect, useState } from 'react'
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native'
import { strings } from '../../locales/i18n'
import {
  clampQuoteExpandedIndices,
  formatCollapsedQuotePreview,
  formatQuoteDraftSnippet,
  removeQuoteExpandedIndex,
  toggleQuoteExpanded,
} from '../../ui/quote-helpers'
import { QuoteMarkIcon } from '../../ui/quote-preview'
import { radius } from '../../ui/theme'
import { useTheme } from '../../ui/theme-context'

export {
  clampQuoteExpandedIndices,
  formatCollapsedQuotePreview,
  removeQuoteExpandedIndex,
  toggleQuoteExpanded,
}

export interface ComposerQuoteListProps {
  readonly quotes: readonly string[]
  readonly onRemoveQuote?: (index: number) => void
  readonly maxListHeight?: number
}

/**
 * Shared collapsible/expandable quote preview list for inline and expanded composers.
 * Cards default to collapsed; tapping the card body toggles expansion and only the
 * dedicated × button deletes the quote.
 */
export function ComposerQuoteList({ quotes, onRemoveQuote, maxListHeight = 168 }: ComposerQuoteListProps) {
  const { colors } = useTheme()
  const [expandedIndices, setExpandedIndices] = useState<Set<number>>(() => new Set())

  useEffect(() => {
    setExpandedIndices(prev => {
      for (const idx of prev) {
        if (idx >= quotes.length) {
          return clampQuoteExpandedIndices(prev, quotes.length)
        }
      }
      return prev
    })
  }, [quotes.length])

  if (quotes.length === 0) return null

  const handleToggle = (index: number) => {
    setExpandedIndices(prev => toggleQuoteExpanded(prev, index))
  }

  const handleRemove = (index: number) => {
    setExpandedIndices(prev => removeQuoteExpandedIndex(prev, index))
    onRemoveQuote?.(index)
  }

  return (
    <ScrollView
      style={[styles.list, { maxHeight: maxListHeight }]}
      contentContainerStyle={styles.listContent}
      nestedScrollEnabled
      keyboardShouldPersistTaps="handled"
      showsVerticalScrollIndicator={quotes.length > 2}
    >
      {quotes.map((quoteText, index) => {
        const expanded = expandedIndices.has(index)
        const preview = formatCollapsedQuotePreview(quoteText)
        const toggleLabel = expanded ? strings.chat.collapseQuote : strings.chat.expandQuote
        return (
          <View
            key={`composer-quote-${index}`}
            style={[
              styles.card,
              {
                backgroundColor: colors.surfaceStrong,
                borderColor: colors.outlineWidth > 0 ? colors.outline : colors.border,
              },
            ]}
          >
            <View style={styles.headerRow}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={`${toggleLabel}: ${formatQuoteDraftSnippet(quoteText, 40)}`}
                accessibilityState={{ expanded }}
                onPress={() => handleToggle(index)}
                style={({ pressed }) => [styles.toggleArea, pressed && [styles.pressed, colors.outlineWidth > 0 && { opacity: 0.92 }]]}
              >
                <View style={styles.marker} aria-hidden>
                  <QuoteMarkIcon size={13} color={colors.muted} />
                </View>
                <Text
                  numberOfLines={1}
                  ellipsizeMode="tail"
                  style={[styles.previewText, { color: colors.ink }]}
                >
                  {preview}
                </Text>
                <View style={styles.chevron} aria-hidden>
                  {expanded
                    ? <ChevronUp size={14} color={colors.muted} />
                    : <ChevronDown size={14} color={colors.muted} />}
                </View>
              </Pressable>
              {onRemoveQuote !== undefined && (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={`${strings.chat.removeQuote}: ${formatQuoteDraftSnippet(quoteText, 40)}`}
                  hitSlop={6}
                  onPress={() => handleRemove(index)}
                  style={({ pressed }) => [styles.removeButton, pressed && [styles.pressed, colors.outlineWidth > 0 && { opacity: 0.92 }]]}
                >
                  <X size={14} color={colors.muted} />
                </Pressable>
              )}
            </View>
            {expanded && (
              <View style={[styles.expandedBody, { borderTopColor: colors.outlineWidth > 0 ? colors.outline : colors.separator }]}>
                <ScrollView
                  style={styles.expandedScroll}
                  contentContainerStyle={styles.expandedScrollContent}
                  nestedScrollEnabled
                  keyboardShouldPersistTaps="handled"
                >
                  <Text style={[styles.fullText, { color: colors.ink }]}>
                    {quoteText}
                  </Text>
                </ScrollView>
              </View>
            )}
          </View>
        )
      })}
    </ScrollView>
  )
}

const styles = StyleSheet.create({
  list: {
    width: '100%',
  },
  listContent: {
    gap: 6,
  },
  card: {
    width: '100%',
    borderRadius: radius.md,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
  },
  headerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    minHeight: 34,
  },
  toggleArea: {
    flex: 1,
    minWidth: 0,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingVertical: 7,
    paddingLeft: 10,
    paddingRight: 4,
  },
  marker: {
    width: 15,
    height: 15,
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
  },
  previewText: {
    flex: 1,
    minWidth: 0,
    fontSize: 13,
    lineHeight: 18,
    fontWeight: '500',
  },
  chevron: {
    width: 18,
    height: 18,
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
  },
  removeButton: {
    width: 30,
    height: 30,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: 15,
    marginRight: 4,
    flexShrink: 0,
  },
  pressed: {
    opacity: 0.65,
  },
  expandedBody: {
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  expandedScroll: {
    maxHeight: 140,
  },
  expandedScrollContent: {
    paddingHorizontal: 10,
    paddingVertical: 8,
  },
  fullText: {
    fontSize: 13,
    lineHeight: 19,
  },
})
