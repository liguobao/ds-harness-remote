import { Component, type ErrorInfo, type ReactNode } from 'react'
import { Pressable, StyleSheet, Text, View } from 'react-native'
import { strings } from '../locales/i18n'
import type { ThemeColors } from '../ui/theme'
import { useThemedStyles } from '../ui/use-themed-styles'

/**
 * Contains a render crash to one row instead of the whole screen.
 *
 * ## Why
 *
 * React unmounts the entire tree when a render throws and no boundary catches
 * it. This app had no boundary at all, so a single malformed message (a table
 * that explodes into thousands of native views, a markup edge case, anything
 * that throws during render) took the whole conversation down: the window kept
 * its last frame, the process stayed alive, and nothing recovered until the app
 * was killed. On the device that looked like a freeze that survived repeated
 * task switches — 119 s with one frame painted, `seqId` never advancing.
 *
 * ## Placement
 *
 * The boundary wraps the message list, not the whole screen, so the header,
 * composer and navigation keep working while the transcript shows a
 * recoverable error for the row group that failed.
 *
 * `resetKey` clears the error when the user navigates to another session, so a
 * crash does not follow them into a healthy conversation.
 */

interface Props {
  children: ReactNode
  /** Change this to clear a caught error (e.g. the session id). */
  resetKey?: string
  /** Optional retry handler; the button is hidden when omitted. */
  onRetry?: () => void
}

interface State {
  message?: string
}

export class ChatErrorBoundary extends Component<Props, State> {
  state: State = {}

  static getDerivedStateFromError(error: unknown): State {
    return { message: error instanceof Error ? error.message : String(error) }
  }

  componentDidCatch(error: unknown, info: ErrorInfo): void {
    // Render crashes used to be invisible: the tree unmounted and the screen
    // simply stopped updating. Log once so the cause is discoverable later.
    console.error('[dsh-remote] chat render crashed:', error, info.componentStack)
  }

  componentDidUpdate(previous: Props): void {
    if (previous.resetKey !== this.props.resetKey && this.state.message !== undefined) {
      this.setState({ message: undefined })
    }
  }

  render(): ReactNode {
    if (this.state.message === undefined) return this.props.children
    return (
      <ChatErrorFallback
        message={this.state.message}
        onDismiss={() => this.setState({ message: undefined })}
        onRetry={this.props.onRetry}
      />
    )
  }
}

function ChatErrorFallback({
  message,
  onDismiss,
  onRetry,
}: {
  message: string
  onDismiss: () => void
  onRetry?: () => void
}) {
  const styles = useThemedStyles(createStyles)
  return (
    <View style={styles.container}>
      <Text style={styles.title}>{strings.chat.renderFailed}</Text>
      <Text style={styles.detail} numberOfLines={4}>{message}</Text>
      <Text style={styles.hint}>{strings.chat.renderFailedHint}</Text>
      <View style={styles.actions}>
        <Pressable accessibilityRole="button" style={styles.button} onPress={onDismiss}>
          <Text style={styles.buttonText}>{strings.common.retry}</Text>
        </Pressable>
        {onRetry === undefined ? null : (
          <Pressable accessibilityRole="button" style={styles.button} onPress={onRetry}>
            <Text style={styles.buttonText}>{strings.chat.reloadSession}</Text>
          </Pressable>
        )}
      </View>
    </View>
  )
}

function createStyles(colors: ThemeColors) {
  return StyleSheet.create({
    container: { padding: 20, gap: 8, backgroundColor: colors.background },
    title: { fontSize: 15, fontWeight: '600', color: colors.danger },
    detail: { fontSize: 12, color: colors.muted },
    hint: { fontSize: 12, color: colors.muted },
    actions: { flexDirection: 'row', gap: 12, marginTop: 4 },
    button: { paddingVertical: 8, paddingHorizontal: 16, borderRadius: 8, backgroundColor: colors.primary },
    buttonText: { color: colors.onPrimary ?? colors.white, fontSize: 13, fontWeight: '600' },
  })
}
