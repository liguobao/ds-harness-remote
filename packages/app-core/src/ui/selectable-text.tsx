import { useState } from 'react'
import { Platform, Pressable, Text, TextInput, View, useWindowDimensions, type TextProps } from 'react-native'
import * as Clipboard from 'expo-clipboard'
import { X } from 'lucide-react-native'
import { strings } from '../locales/i18n'
import { Alert } from './alert'
import { IconButton } from './components'
import { SheetModal } from './sheet'
import { useTheme } from './theme-context'

/** Mount with a stable text snapshot so a streaming update cannot move the selection. */
export function TextSelectionSheet({ text, onClosed }: { text: string; onClosed: () => void }) {
  const { colors } = useTheme()
  const { height } = useWindowDimensions()
  const [visible, setVisible] = useState(true)
  const [selection, setSelection] = useState({ start: 0, end: text.length })
  const [copied, setCopied] = useState(false)
  const selected = text.slice(selection.start, selection.end)
  const copy = async (content: string) => {
    try {
      await Clipboard.setStringAsync(content)
      setCopied(true)
    } catch {
      Alert.alert(strings.tools.copyContent, strings.tools.failed)
    }
  }
  return (
    <SheetModal visible={visible} onClose={() => setVisible(false)} onClosed={onClosed}>
      <View style={{ height: Math.min(540, height * 0.65), flexShrink: 1 }}>
        <View style={{ flexDirection: 'row', alignItems: 'center' }}>
          <Text style={{ flex: 1, color: colors.ink, fontSize: 17, fontWeight: '600' }}>{strings.messageActions.selectText}</Text>
          <IconButton label={strings.common.close} icon={X} onPress={() => setVisible(false)} />
        </View>
        <Text style={{ color: colors.muted, fontSize: 12 }}>{strings.tools.selectionHelp}</Text>
        <TextInput
          accessibilityLabel={strings.messageActions.selectText}
          value={text}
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
          style={{ flex: 1, color: colors.ink, fontSize: 16, lineHeight: 24, paddingVertical: 12 }}
        />
        <View style={{ flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 16 }}>
          <Pressable accessibilityRole="button" disabled={selected.length === 0}
            onPress={() => void copy(selected)} style={{ minHeight: 44, justifyContent: 'center', opacity: selected.length === 0 ? 0.4 : 1 }}>
            <Text style={{ color: colors.ink, fontWeight: '600' }}>{strings.tools.copySelection}</Text>
          </Pressable>
          <Pressable accessibilityRole="button" onPress={() => void copy(text)} style={{ minHeight: 44, justifyContent: 'center' }}>
            <Text style={{ color: colors.ink }}>{strings.tools.copyContent}</Text>
          </Pressable>
          {copied && <Text accessibilityLiveRegion="polite" style={{ color: colors.muted }}>{strings.messageActions.copied}</Text>}
        </View>
      </View>
    </SheetModal>
  )
}

/** iOS Text's native copy menu has no visible range; open an actual text view instead. */
export function SelectableText({ selectionText, children, ...props }: TextProps & { selectionText: string }) {
  const [snapshot, setSnapshot] = useState<string>()
  return (
    <>
      <Text {...props} selectable={Platform.OS !== 'ios'}
        onLongPress={Platform.OS === 'ios' ? () => setSnapshot(selectionText) : props.onLongPress}>
        {children}
      </Text>
      {snapshot !== undefined && <TextSelectionSheet text={snapshot} onClosed={() => setSnapshot(undefined)} />}
    </>
  )
}
