import { useState } from 'react'
import {
  Pressable,
  StyleSheet,
  Text,
  View,
  type StyleProp,
  type ViewStyle,
} from 'react-native'
import Svg, { G, Path } from 'react-native-svg'
import { X } from 'lucide-react-native'
import { strings } from '../locales/i18n'
import { useTheme } from './theme-context'
import type { ThemeColors } from './theme'
import {
  formatQuoteDraftSnippet,
  formatQuoteText,
  formatTokens,
  messageQuoteRanges,
  parseMessageQuotes,
  quoteTextOf,
  type MessageQuoteRange,
  type ParsedMessageQuotes,
} from './quote-helpers'

export {
  formatQuoteDraftSnippet,
  formatQuoteText,
  formatTokens,
  messageQuoteRanges,
  parseMessageQuotes,
  quoteTextOf,
  type MessageQuoteRange,
  type ParsedMessageQuotes,
}

/** Exact upstream double-quote icon geometry from deepseek-harness QuotePreview. */
export function QuoteMarkIcon({ size = 14, color }: { readonly size?: number; readonly color?: string }) {
  const { colors } = useTheme()
  const iconColor = color ?? colors.muted
  return (
    <Svg width={size} height={size} viewBox="0 0 16 16" fill="none">
      <G transform="translate(4, 2)">
        <Path
          d="M2.8125 0.583008L3.2002 1.16602C2.43912 1.6713 1.88491 2.41238 1.60547 3.25684H2.98926V6.70605H0V4.52148C1.96593e-05 2.70313 0.9109 1.00575 2.42578 0L2.8125 0.583008Z"
          fill={iconColor}
        />
        <Path
          d="M7.50781 0.583008L7.89551 1.16602C7.13443 1.6713 6.58022 2.41238 6.30078 3.25684H7.68457V6.70605H4.69531V4.52148C4.69533 2.70313 5.60621 1.00575 7.12109 0L7.50781 0.583008Z"
          fill={iconColor}
        />
      </G>
    </Svg>
  )
}

export interface QuotePreviewRemoval {
  readonly label: string
  readonly onRemove: () => void
}

export interface QuotePreviewProps {
  readonly text: string
  readonly removal?: QuotePreviewRemoval
  readonly compact?: boolean
  readonly colors?: ThemeColors
  readonly style?: StyleProp<ViewStyle>
}

/**
 * Shared compact presentation for draft and sent text quotes.
 * Upstream deepseek-harness: packages/client/ui-primitives/src/QuotePreview.tsx
 */
export function QuotePreview({ text, removal, compact = true, colors: palette, style }: QuotePreviewProps) {
  const theme = useTheme()
  const colors = palette ?? theme.colors
  const [expanded, setExpanded] = useState(false)
  const isCompact = compact && !expanded

  return (
    <View style={[styles.container, { backgroundColor: colors.surfaceStrong, borderColor: colors.outlineWidth > 0 ? colors.outline : colors.border }, style]}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={text}
        accessibilityState={{ expanded }}
        accessibilityHint={isCompact ? strings.chat.expandQuote : strings.chat.collapseQuote}
        style={styles.contentPressable}
        onPress={() => setExpanded(prev => !prev)}
      >
        <View style={styles.marker} aria-hidden>
          <QuoteMarkIcon size={14} color={colors.muted} />
        </View>
        <Text
          numberOfLines={isCompact ? 1 : undefined}
          ellipsizeMode="tail"
          style={[styles.text, { color: colors.ink }]}
        >
          {text}
        </Text>
      </Pressable>
      {removal !== undefined && (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={removal.label}
          hitSlop={{ top: 12, bottom: 12, left: 12, right: 12 }}
          style={styles.removeButton}
          onPress={removal.onRemove}
        >
          <X size={14} color={colors.muted} />
        </Pressable>
      )}
    </View>
  )
}

const styles = StyleSheet.create({
  container: {
    flexDirection: 'row',
    alignItems: 'center',
    borderRadius: 8,
    borderWidth: 1,
    paddingHorizontal: 8,
    paddingVertical: 6,
    marginVertical: 3,
    maxWidth: '100%',
  },
  contentPressable: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    minHeight: 24,
  },
  marker: {
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
    width: 16,
    height: 16,
  },
  text: {
    flex: 1,
    fontSize: 13,
    lineHeight: 18,
  },
  removeButton: {
    width: 28,
    height: 28,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: 14,
    marginLeft: 4,
    flexShrink: 0,
  },
})
