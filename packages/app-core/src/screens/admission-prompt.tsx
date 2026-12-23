import { useEffect, useState } from 'react'
import { ActivityIndicator, KeyboardAvoidingView, Modal, Platform, Pressable, StyleSheet, Text, View } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { strings } from '../locales/i18n'
import { useAppStore } from '../state/store'
import { Button, Field } from '../ui/components'
import { continuousRadius, elevationStyle } from '../ui/platform-style'
import { radius, spacing } from '../ui/theme'
import { useTheme, type ThemeColors } from '../ui/theme-context'
import { useThemedStyles } from '../ui/use-themed-styles'
import { Toggle } from '../ui/toggle'

/**
 * Encrypted admission is driven by the live connection attempt, not a screen.
 * Mounting this once at the root keeps the prompt above navigation animations.
 */
export function AdmissionPrompt() {
  const prompt = useAppStore(state => state.admission)
  const hostName = useAppStore(state => state.selectedDevice?.name)
  const chooseMethod = useAppStore(state => state.chooseAdmissionMethod)
  const submitPassword = useAppStore(state => state.submitAdmissionPassword)
  const cancel = useAppStore(state => state.cancelAdmission)
  const dismiss = useAppStore(state => state.dismissAdmission)
  const reconnect = useAppStore(state => state.reconnect)
  const { colors } = useTheme()
  const styles = useThemedStyles(createStyles)
  const insets = useSafeAreaInsets()
  const [password, setPassword] = useState('')
  const [remember, setRemember] = useState(false)
  const phase = prompt?.phase

  useEffect(() => {
    // Do not retain a typed password after submission, cancellation or failure.
    setPassword('')
    setRemember(false)
  }, [phase])

  if (prompt === undefined) return null
  const text = strings.admission
  const passwordReady = password.length > 0
  const confirmPassword = () => {
    if (!passwordReady) return
    submitPassword(password, remember)
    setPassword('')
  }
  const cancelCurrent = () => { cancel() }
  const retry = () => {
    dismiss()
    void reconnect()
  }
  const close = prompt.phase === 'failed' ? dismiss : cancelCurrent
  const content = (() => {
    switch (prompt.phase) {
      case 'checking':
        return { title: text.checkingTitle, body: text.checkingBody, busy: true }
      case 'verifying-password':
        return { title: text.verifyingTitle, body: text.verifyingBody, busy: true }
      case 'approval-pending':
        return { title: text.approvalTitle, body: hostName === undefined ? text.approvalBody : text.approvalBodyHost(hostName), busy: true }
      case 'failed':
        return { title: text.failedTitle, body: prompt.message, busy: false }
      case 'choose':
        return { title: text.chooseTitle, body: prompt.tokenRejected ? text.tokenRejected : text.chooseBody, busy: false }
      case 'password':
        return { title: text.passwordTitle, body: prompt.tokenRejected ? text.passwordTokenRejected : text.passwordBody, busy: false }
    }
  })()

  return (
    <Modal transparent visible animationType="fade" statusBarTranslucent onRequestClose={close}>
      <KeyboardAvoidingView behavior={Platform.OS === 'ios' ? 'padding' : undefined} style={styles.keyboard}>
        <View style={styles.backdrop}>
          <Pressable style={StyleSheet.absoluteFill} onPress={close} accessibilityLabel={text.cancel} accessibilityRole="button" />
          <View
            accessibilityViewIsModal
            accessibilityLiveRegion="polite"
            style={[styles.card, { marginTop: insets.top + spacing.md, marginBottom: insets.bottom + spacing.md }]}
          >
            <Text style={styles.title}>{content.title}</Text>
            <Text style={styles.message}>{content.body}</Text>
            {content.busy && <ActivityIndicator style={styles.spinner} color={colors.primary} accessibilityLabel={content.title} />}
            {prompt.phase === 'choose' && (
              <View style={styles.actions}>
                <Button label={text.usePassword} onPress={() => { chooseMethod('password') }} />
                <Button label={text.requestApproval} variant="secondary" onPress={() => { chooseMethod('approval') }} />
                <Button label={text.cancel} variant="quiet" onPress={cancelCurrent} />
              </View>
            )}
            {prompt.phase === 'password' && (
              <>
                <View style={styles.form}>
                  <Field
                    label={text.passwordLabel}
                    value={password}
                    onChangeText={setPassword}
                    secureTextEntry
                    autoCapitalize="none"
                    autoCorrect={false}
                    textContentType="password"
                    placeholder={text.passwordPlaceholder}
                    returnKeyType="go"
                    onSubmitEditing={confirmPassword}
                  />
                  {prompt.canRemember ? (
                    <View style={styles.rememberRow}>
                      <View style={styles.rememberText}>
                        <Text style={styles.rememberLabel}>{text.remember}</Text>
                        <Text style={styles.hint}>{text.rememberHint}</Text>
                      </View>
                      <Toggle value={remember} onValueChange={setRemember} accessibilityLabel={text.remember} />
                    </View>
                  ) : (
                    <Text style={styles.hint}>{text.rememberUnavailable}</Text>
                  )}
                </View>
                <View style={styles.actions}>
                  <Button label={text.continue} onPress={confirmPassword} disabled={!passwordReady} />
                  <Button label={text.cancel} variant="quiet" onPress={cancelCurrent} />
                </View>
              </>
            )}
            {(prompt.phase === 'checking' || prompt.phase === 'verifying-password' || prompt.phase === 'approval-pending') && (
              <View style={styles.actions}>
                <Button label={text.cancel} variant="quiet" onPress={cancelCurrent} />
              </View>
            )}
            {prompt.phase === 'failed' && (
              <View style={styles.actions}>
                <Button label={text.retry} onPress={retry} />
                <Button label={text.close} variant="quiet" onPress={dismiss} />
              </View>
            )}
          </View>
        </View>
      </KeyboardAvoidingView>
    </Modal>
  )
}

const createStyles = (colors: ThemeColors) =>
  StyleSheet.create({
    keyboard: { flex: 1 },
    backdrop: {
      flex: 1,
      backgroundColor: colors.modalBackdrop,
      alignItems: 'center',
      justifyContent: 'center',
      paddingHorizontal: spacing.lg,
    },
    card: {
      width: '100%',
      maxWidth: 380,
      ...continuousRadius(radius.xl),
      backgroundColor: colors.surface,
      borderWidth: colors.outlineWidth > 0 ? colors.outlineWidth : StyleSheet.hairlineWidth,
      borderColor: colors.outlineWidth > 0 ? colors.outline : colors.border,
      paddingHorizontal: spacing.lg,
      paddingTop: spacing.lg,
      paddingBottom: spacing.md,
      ...elevationStyle(colors, 3),
    },
    title: { fontSize: 18, lineHeight: 24, fontWeight: '600', color: colors.ink },
    message: { marginTop: spacing.xs, fontSize: 14, lineHeight: 20, color: colors.muted },
    spinner: { marginTop: spacing.lg },
    form: { marginTop: spacing.md, gap: spacing.md },
    rememberRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
    rememberText: { flex: 1, gap: spacing.xxs },
    rememberLabel: { fontSize: 14, fontWeight: '600', color: colors.ink },
    hint: { fontSize: 12, lineHeight: 17, color: colors.muted },
    actions: { marginTop: spacing.md, gap: spacing.xs },
  })
