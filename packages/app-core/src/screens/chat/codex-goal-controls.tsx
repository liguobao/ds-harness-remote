import { useEffect, useRef, useState } from 'react'
import { Alert, Pressable, StyleSheet, Text, View } from 'react-native'
import { Pencil, Play, Pause } from 'lucide-react-native'
import { strings } from '../../locales/i18n'
import { useAppStore } from '../../state/store'
import { Button, Field } from '../../ui/components'
import { spacing, type as typography, type ThemeColors } from '../../ui/theme'
import { useTheme } from '../../ui/theme-context'
import { useThemedStyles } from '../../ui/use-themed-styles'

/** Goal actions scoped to the current session and connection. */
export function CodexGoalControls({ sessionId, objective, status, onEdit, initialEditing = false, onDone }: {
  sessionId: string
  objective: string
  status: string
  onEdit?: () => void
  initialEditing?: boolean
  onDone?: () => void
}) {
  const { colors } = useTheme()
  const styles = useThemedStyles(createStyles)
  const copy = strings.sessionActivity
  const enabled = useAppStore(state => state.selectedSession?.sessionId === sessionId
    && state.connection.phase === 'connected' && state.codexReadySessionId === sessionId
    && state.busyAction === undefined)
  const [editing, setEditing] = useState(initialEditing)
  const [draft, setDraft] = useState(objective)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<string>()
  const inFlight = useRef(false)
  const mounted = useRef(true)
  useEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])
  const reportError = (message: string) => {
    setError(message)
    if (onEdit) Alert.alert(copy.goal, message)
  }
  const submit = async (update: { objective: string } | { status: 'active' | 'paused' }) => {
    if (inFlight.current || !enabled) return
    inFlight.current = true
    setPending(true)
    setError(undefined)
    try {
      const saved = await useAppStore.getState().updateCodexGoal(sessionId, update)
      if (!mounted.current) return
      if (saved) {
        if (onDone) onDone()
        else setEditing(false)
      } else reportError(useAppStore.getState().error ?? copy.goalUpdateFailed)
    } catch {
      if (mounted.current) reportError(copy.goalUpdateFailed)
    } finally {
      inFlight.current = false
      if (mounted.current) setPending(false)
    }
  }
  if (onEdit) return <View style={styles.inlineActions}>
    <Pressable accessibilityRole="button"
      accessibilityLabel={status === 'active' ? copy.pauseGoal : copy.resumeGoal}
      accessibilityState={{ disabled: !enabled || pending, busy: pending }} disabled={!enabled || pending}
      hitSlop={4} onPress={() => void submit({ status: status === 'active' ? 'paused' : 'active' })}
      style={({ pressed }) => [styles.inlineAction, pressed && styles.pressed]}>
      {status === 'active'
        ? <Pause size={16} color={!enabled || pending ? colors.disabled : colors.muted} />
        : <Play size={16} color={!enabled || pending ? colors.disabled : colors.muted} />}
    </Pressable>
    <Pressable accessibilityRole="button" accessibilityLabel={copy.editGoal}
      accessibilityState={{ disabled: !enabled || pending }} disabled={!enabled || pending}
      hitSlop={4} onPress={onEdit}
      style={({ pressed }) => [styles.inlineAction, pressed && styles.pressed]}>
      <Pencil size={16} color={!enabled || pending ? colors.disabled : colors.muted} />
    </Pressable>
  </View>
  return <View style={styles.controls}>
    {editing ? <>
      <Field label={copy.editGoal} value={draft} onChangeText={setDraft} multiline autoFocus={initialEditing}
        maxLength={64 * 1024} editable={enabled && !pending} textAlignVertical="top"
        style={styles.input} />
      <View style={[styles.actions, styles.editorActions]}>
        <Button label={copy.saveGoal} loading={pending} disabled={!enabled || !draft.trim()}
          onPress={() => void submit({ objective: draft })} />
        <Button label={strings.common.cancel} variant="quiet" disabled={pending}
          onPress={() => {
            if (onDone) onDone()
            else { setEditing(false); setError(undefined) }
          }} />
      </View>
    </> : <View style={styles.actions}>
      <Button label={copy.editGoal} variant="secondary" disabled={!enabled || pending}
        onPress={() => { setDraft(objective); setError(undefined); setEditing(true) }} />
      <Button label={status === 'active' ? copy.pauseGoal : copy.resumeGoal}
        variant="secondary" loading={pending} disabled={!enabled}
        onPress={() => void submit({ status: status === 'active' ? 'paused' : 'active' })} />
    </View>}
    {error && <Text accessibilityRole="alert" style={styles.error}>{error}</Text>}
  </View>
}

const createStyles = (colors: ThemeColors) => StyleSheet.create({
  controls: { gap: spacing.sm, marginTop: spacing.md },
  inlineActions: { flexDirection: 'row', alignItems: 'center' },
  inlineAction: { minWidth: 44, minHeight: 44, alignItems: 'center', justifyContent: 'center' },
  pressed: { opacity: 0.6 },
  actions: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.sm },
  editorActions: { justifyContent: 'flex-end' },
  input: { minHeight: 100, maxHeight: 180 },
  error: { ...typography.small, color: colors.danger },
})
