import { createContext, useContext, useEffect, useRef, useState } from 'react'
import {
  AccessibilityInfo,
  DeviceEventEmitter,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
  useWindowDimensions,
  type TextProps,
} from 'react-native'
import * as Clipboard from 'expo-clipboard'
import { Check, X } from 'lucide-react-native'
import { strings } from '../locales/i18n'
import { Alert } from './alert'
import { IconButton } from './components'
import { extractSelectedText, isFullTextSelection } from './quote-helpers'
import { SheetModal } from './sheet'
import { floatingShadow, radius, spacing } from './theme'
import { useTheme } from './theme-context'

export { extractSelectedText, isFullTextSelection }
export const TextSelectionAskAgentContext = createContext<((text: string) => void) | undefined>(undefined)

/** Mount with a stable text snapshot so a streaming update cannot move the selection. */
export function TextSelectionSheet({
  text,
  onClosed,
  onAskAgent,
}: {
  text: string
  onClosed: () => void
  onAskAgent?: (selectedText: string) => void
}) {
  const { colors, highContrast } = useTheme()
  const { height } = useWindowDimensions()
  const contextAskAgent = useContext(TextSelectionAskAgentContext)
  const resolvedAskAgent = onAskAgent ?? contextAskAgent
  const [snapshot] = useState(text)
  const [visible, setVisible] = useState(true)
  const [selection, setSelection] = useState({ start: 0, end: snapshot.length })
  const [copied, setCopied] = useState(false)
  const pendingAskAgentRef = useRef<string | undefined>(undefined)
  const selected = extractSelectedText(snapshot, selection)
  const trimmedSelected = selected.trim()
  const canAskAgent = resolvedAskAgent !== undefined && trimmedSelected.length > 0
  const canCopy = selected.length > 0
  const allSelected = isFullTextSelection(snapshot.length, selection)

  // If the user invokes Android's native ActionMode "Ask Agent" inside this sheet,
  // dismiss the sheet cleanly so the composer is revealed without double-quoting.
  useEffect(() => {
    if (Platform.OS !== 'android') return
    const sub = DeviceEventEmitter.addListener('onProcessText', () => {
      pendingAskAgentRef.current = undefined
      setVisible(false)
    })
    return () => sub.remove()
  }, [])

  const copy = async (content: string) => {
    try {
      await Clipboard.setStringAsync(content)
      setCopied(true)
      AccessibilityInfo.announceForAccessibility(strings.messageActions.copied)
    } catch {
      Alert.alert(strings.tools.copyContent, strings.tools.failed)
    }
  }
  const askAgent = () => {
    if (!canAskAgent) return
    pendingAskAgentRef.current = trimmedSelected
    setVisible(false)
  }
  const selectAll = () => {
    if (allSelected) return
    setSelection({ start: 0, end: snapshot.length })
    setCopied(false)
  }
  const handleClosed = () => {
    const pending = pendingAskAgentRef.current
    pendingAskAgentRef.current = undefined
    onClosed()
    if (pending !== undefined && pending.length > 0) {
      resolvedAskAgent?.(pending)
    }
  }
  return (
    <SheetModal visible={visible} onClose={() => setVisible(false)} onClosed={handleClosed}>
      <View style={[styles.container, { height: Math.min(540, height * 0.68) }]}>
        <View style={styles.header}>
          <Text style={[styles.title, { color: colors.ink }]}>{strings.messageActions.selectText}</Text>
          <IconButton label={strings.common.close} icon={X} onPress={() => setVisible(false)} />
        </View>
        <View
          style={[
            styles.textSurface,
            { backgroundColor: colors.surfaceStrong, borderColor: colors.outlineWidth > 0 ? colors.outline : colors.border },
          ]}
        >
          <TextInput
            selectionColor={colors.selectionBg}
            accessibilityLabel={strings.messageActions.selectText}
            value={snapshot}
            multiline
            editable={false}
            autoFocus
            showSoftInputOnFocus={false}
            contextMenuHidden={false}
            scrollEnabled
            textAlignVertical="top"
            selection={selection}
            onSelectionChange={event => {
              setSelection(event.nativeEvent.selection)
              setCopied(false)
            }}
            style={[styles.textInput, { color: colors.ink }]}
          />
        </View>
        <View style={styles.actionBarHost}>
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            keyboardShouldPersistTaps="handled"
            contentContainerStyle={styles.actionBarScrollContent}
          >
            <View
              style={[
                styles.floatingPill,
                {
                  backgroundColor: colors.elevated,
                  borderColor: colors.outlineWidth > 0 ? colors.outline : colors.border,
                },
                floatingShadow(colors, 'high'),
              ]}
            >
              {resolvedAskAgent !== undefined && (
                <>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={strings.tools.askAgent}
                    accessibilityState={{ disabled: !canAskAgent }}
                    disabled={!canAskAgent}
                    onPress={askAgent}
                    style={({ pressed }) => [
                      styles.pillAction,
                      pressed && canAskAgent && { backgroundColor: colors.surfaceStrong },
                      !canAskAgent && !highContrast && styles.disabledAction,
                    ]}
                  >
                    <Text numberOfLines={1} style={[styles.pillPrimaryText, { color: highContrast && !canAskAgent ? colors.disabled : colors.primary }]}>
                      {strings.tools.askAgent}
                    </Text>
                  </Pressable>
                  <View style={[styles.pillDivider, { backgroundColor: colors.separator }]} />
                </>
              )}
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={copied ? strings.messageActions.copied : strings.tools.copySelection}
                accessibilityState={{ disabled: !canCopy }}
                disabled={!canCopy}
                onPress={() => void copy(selected)}
                style={({ pressed }) => [
                  styles.pillAction,
                  pressed && canCopy && { backgroundColor: colors.surfaceStrong },
                  !canCopy && !highContrast && styles.disabledAction,
                ]}
              >
                {copied && <Check size={14} color={colors.muted} />}
                <Text numberOfLines={1} style={[styles.pillActionText, { color: highContrast && !canCopy ? colors.disabled : copied ? colors.muted : colors.ink }]}>
                  {copied ? strings.messageActions.copied : strings.tools.copySelection}
                </Text>
              </Pressable>
              <View style={[styles.pillDivider, { backgroundColor: colors.separator }]} />
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={strings.tools.selectAll}
                accessibilityState={{ disabled: allSelected }}
                disabled={allSelected}
                onPress={selectAll}
                style={({ pressed }) => [
                  styles.pillAction,
                  pressed && !allSelected && { backgroundColor: colors.surfaceStrong },
                  allSelected && !highContrast && styles.disabledAction,
                ]}
              >
                <Text numberOfLines={1} style={[styles.pillActionText, { color: highContrast && allSelected ? colors.disabled : colors.ink }]}>
                  {strings.tools.selectAll}
                </Text>
              </Pressable>
            </View>
          </ScrollView>
        </View>
      </View>
    </SheetModal>
  )
}

/** iOS Text's native copy menu has no visible range; open an actual text view instead. */
export function SelectableText({ selectionText, children, ...props }: TextProps & { selectionText: string }) {
  const { colors, highContrast } = useTheme()
  const [snapshot, setSnapshot] = useState<string>()
  return (
    <>
      <Text {...props} selectable={Platform.OS !== 'ios'}
        selectionColor={Platform.OS === 'android' && highContrast ? props.selectionColor ?? colors.selectionBg : undefined}
        onLongPress={Platform.OS === 'ios' ? () => setSnapshot(selectionText) : props.onLongPress}>
        {children}
      </Text>
      {snapshot !== undefined && <TextSelectionSheet text={snapshot} onClosed={() => setSnapshot(undefined)} />}
    </>
  )
}

const styles = StyleSheet.create({
  container: {
    flexShrink: 1,
    gap: spacing.sm,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  title: {
    flex: 1,
    fontSize: 16,
    fontWeight: '600',
  },
  textSurface: {
    flex: 1,
    borderRadius: radius.lg,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 14,
    paddingVertical: 4,
    overflow: 'hidden',
  },
  textInput: {
    flex: 1,
    fontSize: 15.5,
    lineHeight: 24,
    paddingVertical: 10,
  },
  actionBarHost: {
    paddingTop: 2,
    paddingBottom: 4,
  },
  actionBarScrollContent: {
    flexGrow: 1,
    justifyContent: 'center',
    paddingHorizontal: 4,
    paddingVertical: 4,
  },
  floatingPill: {
    flexDirection: 'row',
    alignItems: 'center',
    borderRadius: radius.pill,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
  },
  pillAction: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 5,
    minHeight: 44,
    paddingHorizontal: 16,
  },
  pillPrimaryText: {
    fontSize: 14.5,
    fontWeight: '600',
  },
  pillActionText: {
    fontSize: 14.5,
    fontWeight: '500',
  },
  pillDivider: {
    width: StyleSheet.hairlineWidth,
    height: 18,
  },
  disabledAction: {
    opacity: 0.38,
  },
})
