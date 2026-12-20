import { ActivityIndicator, KeyboardAvoidingView, Modal, Platform, Pressable, Text, View } from 'react-native'
import { ThemedTextInput } from '../../ui/themed-text-input'
import { strings } from '../../locales/i18n'
import type { ThemeColors } from '../../ui/theme-context'
import type { DrawerStyles, RenameTarget } from './types'

export interface RenameSessionModalProps {
  target: RenameTarget | null
  draft: string
  error: string | null
  renaming: boolean
  colors: ThemeColors
  styles: DrawerStyles
  onChangeDraft: (text: string) => void
  onCancel: () => void
  onConfirm: () => void
}

export function RenameSessionModal({
  target,
  draft,
  error,
  renaming,
  colors,
  styles,
  onChangeDraft,
  onCancel,
  onConfirm,
}: RenameSessionModalProps) {
  if (!target) return null
  const disabled = renaming || !draft.trim()

  return (
    <Modal
      transparent
      animationType="fade"
      visible={true}
      onRequestClose={() => {
        if (!renaming) onCancel()
      }}
      statusBarTranslucent
    >
      <KeyboardAvoidingView
        behavior={Platform.OS === 'ios' ? 'padding' : undefined}
        style={styles.renameBackdrop}
      >
        <View style={styles.renameCard}>
          <Text style={styles.renameModalTitle}>{strings.sessions.renameSessionTitle}</Text>
          <ThemedTextInput
            value={draft}
            onChangeText={onChangeDraft}
            placeholder={strings.sessions.renamePlaceholder}
            placeholderTextColor={colors.muted}
            style={styles.renameInput}
            autoFocus
            selectTextOnFocus
            editable={!renaming}
            accessibilityLabel={strings.sessions.renameSessionTitle}
          />
          {error ? (
            <Text accessibilityRole="alert" style={styles.renameErrorText}>
              {error}
            </Text>
          ) : null}
          <View style={styles.renameButtonRow}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={strings.common.cancel}
              disabled={renaming}
              onPress={onCancel}
              style={({ pressed }) => [styles.renameCancelBtn, pressed && styles.pressedBg]}
            >
              <Text style={styles.renameCancelText}>{strings.common.cancel}</Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={strings.sessions.renameSession}
              disabled={disabled}
              onPress={onConfirm}
              style={({ pressed }) => [
                styles.renameConfirmBtn,
                disabled && styles.btnDisabled,
                pressed && styles.pressedBg,
              ]}
            >
              {renaming ? (
                <ActivityIndicator size="small" color={colors.surface} />
              ) : (
                <Text style={styles.renameConfirmText}>{strings.sessions.renameSession}</Text>
              )}
            </Pressable>
          </View>
        </View>
      </KeyboardAvoidingView>
    </Modal>
  )
}
