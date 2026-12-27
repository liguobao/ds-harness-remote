import { useEffect, useRef, useState } from 'react'
import { StyleSheet, Text, View } from 'react-native'
import { strings } from '../../locales/i18n'
import { useAppStore } from '../../state/store'
import { Button, Field } from '../../ui/components'
import { spacing, type as typography, type ThemeColors } from '../../ui/theme'
import { useThemedStyles } from '../../ui/use-themed-styles'

/** Mounted within the current session/connection's goal details. */
export function CodexGoalControls({ sessionId, objective, status }: {
  sessionId: string
  objective: string
  status: string
}) {
  const styles = useThemedStyles(createStyles)
  const copy = strings.sessionActivity
  const enabled = useAppStore(state => state.selectedSession?.sessionId === sessionId
    && state.connection.phase === 'connected' && state.codexReadySessionId === sessionId
    && state.busyAction === undefined)
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState(objective)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<string>()
  const inFlight = useRef(false)
  const mounted = useRef(true)
  useEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])
  const submit = async (update: { objective: string } | { status: 'active' | 'paused' }) => {
    if (inFlight.current || !enabled) return
    inFlight.current = true
    setPending(true)
    setError(undefined)
    try {
      const saved = await useAppStore.getState().updateCodexGoal(sessionId, update)
      if (!mounted.current) return
      if (saved) setEditing(false)
      else setError(useAppStore.getState().error ?? copy.goalUpdateFailed)
    } catch {
      if (mounted.current) setError(copy.goalUpdateFailed)
    } finally {
      inFlight.current = false
      if (mounted.current) setPending(false)
    }
  }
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
  actions: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.sm },
  input: { minHeight: 100, maxHeight: 180 },
  error: { ...typography.small, color: colors.danger },
})
