import { useState } from 'react'
import { Text, View } from 'react-native'
import { strings as s } from '../../locales/i18n'
import { object, objects, text, type BotEntry, type BotState } from '../../services/bot-catalog'
import { Button } from '../../ui/components'
import { useThemedStyles } from '../../ui/use-themed-styles'
import { BotChoice } from './controls'
import type { BotPerform } from './editor'
import { createBotStyles } from './styles'

type Mode = 'direct' | 'router'

export function ModeChoices({ value, disabled, onChange }: {
  value: Mode; disabled: boolean; onChange: (value: Mode) => void
}) {
  return <>
    <BotChoice label="Direct" description={s.bots.directMode} checked={value === 'direct'}
      disabled={disabled} onPress={() => onChange('direct')} />
    <BotChoice label="Router" description={s.bots.routerMode} checked={value === 'router'}
      disabled={disabled} onPress={() => onChange('router')} />
  </>
}

export function WorkerModelChoice({ state, value, disabled, onChange }: {
  state: BotState; value: string; disabled: boolean; onChange: (model: string) => void
}) {
  const [open, setOpen] = useState(false)
  const pick = (model: string) => {
    setOpen(false)
    onChange(model)
  }
  return <>
    <Button variant="secondary" label={s.bots.workerModel + ' · ' + (value || s.bots.defaultModel)}
      disabled={disabled} onPress={() => setOpen(!open)} />
    {open && <>
      <BotChoice label={s.bots.defaultModel} checked={!value} disabled={disabled} onPress={() => pick('')} />
      {state.models.map(model => {
        const ref = text(model.ref)
        return ref ? <BotChoice key={ref} label={ref} checked={value === ref} disabled={disabled} onPress={() => pick(ref)} /> : null
      })}
    </>}
  </>
}

// Mode changes can rotate the foreground part and must never be bundled with a profile save.
export function WorkerSettings({ state, bot, disabled, perform }: {
  state: BotState; bot?: BotEntry; disabled: boolean; perform: BotPerform
}) {
  const styles = useThemedStyles(createBotStyles)
  const [pending, setPending] = useState<Mode>()
  const [skipped, setSkipped] = useState<string[]>([])
  const mode = (bot ? bot.workMode : state.prefs?.defaultWorkMode) === 'router' ? 'router' : 'direct'
  const change = async (workMode: Mode) => {
    setPending(undefined)
    setSkipped([])
    const patch = { workMode, changeWorkMode: true }
    const result = bot
      ? await perform('update-bot', { id: bot.id, ...patch })
      : await perform('set-all-work-mode', patch)
    if (!bot && result.ok) setSkipped(objects(object(result.value).skipped).map(row => text(row.name) || text(row.id)))
  }
  return <View style={styles.field}>
    <Text style={styles.body}>{bot ? s.bots.workMode : s.bots.defaultWorkMode}</Text>
    <ModeChoices value={mode} disabled={disabled} onChange={next => {
      setPending(undefined)
      if (mode === next) return
      if (bot) setPending(next)
      else void perform('set-prefs', { defaultWorkMode: next })
    }} />
    {(!bot || mode === 'router') && <WorkerModelChoice state={state} disabled={disabled}
      value={bot ? bot.workerModel ?? '' : text(object(state.prefs?.workerConfig).defaultModel)}
      onChange={model => {
        if (bot) void perform('update-bot', { id: bot.id, workerModel: model || null })
        else void perform('set-prefs', { workerChange: { model } })
      }} />}
    {!bot && !pending && <Button label={s.bots.allWorkMode} variant="secondary" disabled={disabled} onPress={() => setPending(mode)} />}
    {pending && <>
      <Text style={styles.body}>{(bot?.name ?? s.bots.allWorkMode) + ' → ' + (pending === 'router' ? 'Router' : 'Direct')}</Text>
      <Text style={styles.muted}>{s.bots.changeWorkMode}</Text>
      <Button label={s.bots.confirm} disabled={disabled} onPress={() => void change(pending)} />
      <Button label={s.common.cancel} variant="quiet" onPress={() => setPending(undefined)} />
    </>}
    {skipped.length > 0 && <Text style={styles.error}>{s.bots.skippedBots + ' · ' + skipped.join(', ')}</Text>}
  </View>
}
