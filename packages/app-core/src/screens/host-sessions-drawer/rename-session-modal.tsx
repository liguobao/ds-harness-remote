import { useRef } from 'react'
import { ActivityIndicator, KeyboardAvoidingView, Modal, Platform, Pressable, Text, type TextInput, View } from 'react-native'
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
  const inputRef = useRef<TextInput | null>(null)
  if (!target) return null

  const handleSubmit = () => {
    if (renaming) return
    if (!draft.trim()) {
      inputRef.current?.focus()
    }
    onConfirm()
  }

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
        <View style={styles.renameCard} accessibilityViewIsModal>
          <Text style={styles.renameModalTitle} accessibilityRole="header">
            {strings.sessions.renameSessionTitle}
          </Text>
          <ThemedTextInput
            ref={inputRef}
            value={draft}
            onChangeText={onChangeDraft}
            placeholder={strings.sessions.renamePlaceholder}
            placeholderTextColor={colors.muted}
            style={styles.renameInput}
            invalid={Boolean(error)}
            autoFocus
            selectTextOnFocus
            editable={!renaming}
            returnKeyType="done"
            onSubmitEditing={handleSubmit}
            accessibilityLabel={strings.sessions.renameSessionTitle}
          />
          <View style={styles.renameErrorSlot}>
            {error ? (
              <Text accessibilityRole="alert" accessibilityLiveRegion="polite" style={styles.renameErrorText}>
                {error}
              </Text>
            ) : null}
          </View>
          <View style={styles.renameButtonRow}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={strings.common.cancel}
              accessibilityState={{ disabled: renaming }}
              disabled={renaming}
              onPress={onCancel}
              style={({ pressed }) => [styles.renameCancelBtn, renaming && styles.btnDisabled, pressed && !renaming && styles.pressedBg]}
            >
              <Text style={styles.renameCancelText}>{strings.common.cancel}</Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={strings.sessions.renameSession}
              accessibilityState={{ disabled: renaming, busy: renaming }}
              onPress={handleSubmit}
              style={({ pressed }) => [
                styles.renameConfirmBtn,
                renaming && styles.btnDisabled,
                pressed && !renaming && styles.pressedFade,
              ]}
            >
              <Text style={[styles.renameConfirmText, renaming && styles.hiddenLabel]}>
                {strings.sessions.renameSession}
              </Text>
              {renaming && (
                <View style={styles.btnSpinnerOverlay} pointerEvents="none">
                  <ActivityIndicator size="small" color={colors.onPrimary ?? colors.white} />
                </View>
              )}
            </Pressable>
          </View>
        </View>
      </KeyboardAvoidingView>
    </Modal>
  )
}
