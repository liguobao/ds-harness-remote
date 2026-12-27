import { useEffect, useRef, useState } from 'react'
import { Alert, StyleSheet, Text, View } from 'react-native'
import { Pencil, Play, Pause } from 'lucide-react-native'
import { strings } from '../../locales/i18n'
import { useAppStore } from '../../state/store'
import { Button, Field, IconButton } from '../../ui/components'
import { spacing, type as typography, type ThemeColors } from '../../ui/theme'
import { useThemedStyles } from '../../ui/use-themed-styles'

/** Goal actions scoped to the current session and connection. */
export function CodexGoalControls({ sessionId, objective, status, onEdit, initialEditing = false }: {
  sessionId: string
  objective: string
  status: string
  onEdit?: () => void
  initialEditing?: boolean
}) {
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
      if (saved) setEditing(false)
      else reportError(useAppStore.getState().error ?? copy.goalUpdateFailed)
    } catch {
      if (mounted.current) reportError(copy.goalUpdateFailed)
    } finally {
      inFlight.current = false
      if (mounted.current) setPending(false)
    }
  }
  if (onEdit) return <View style={styles.inlineActions}>
    <IconButton label={copy.editGoal} icon={Pencil} dense disabled={!enabled || pending} onPress={onEdit} />
    <IconButton label={status === 'active' ? copy.pauseGoal : copy.resumeGoal}
      icon={status === 'active' ? Pause : Play} dense disabled={!enabled || pending}
      onPress={() => void submit({ status: status === 'active' ? 'paused' : 'active' })} />
  </View>
  return <View style={styles.controls}>
    {editing ? <>
      <Field label={copy.editGoal} value={draft} onChangeText={setDraft} multiline
        maxLength={64 * 1024} editable={enabled && !pending} textAlignVertical="top"
        style={styles.input} />
      <View style={styles.actions}>
        <Button label={copy.saveGoal} loading={pending} disabled={!enabled || !draft.trim()}
          onPress={() => void submit({ objective: draft })} />
        <Button label={strings.common.cancel} variant="quiet" disabled={pending}
          onPress={() => { setEditing(false); setError(undefined) }} />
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
  inlineActions: { flexDirection: 'row', alignItems: 'center', gap: spacing.xxs },
  actions: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.sm },
  input: { minHeight: 100, maxHeight: 180 },
  error: { ...typography.small, color: colors.danger },
})
