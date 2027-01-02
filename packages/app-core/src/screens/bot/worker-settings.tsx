import { useState } from 'react'
import { Pressable, Text, View } from 'react-native'
import { Check, ChevronDown, ChevronUp, Cpu, Layers, Users } from 'lucide-react-native'
import { strings as s } from '../../locales/i18n'
import { object, objects, text, type BotEntry, type BotState } from '../../services/bot-catalog'
import { Button, GroupCard, GroupRow } from '../../ui/components'
import { spacing } from '../../ui/theme'
import { useTheme } from '../../ui/theme-context'
import { useThemedStyles } from '../../ui/use-themed-styles'
import { BotChoice } from './controls'
import type { BotPerform } from './editor'
import { createBotStyles } from './styles'

type Mode = 'direct' | 'router'
type Picker = 'mode' | 'model'

export function modeLabel(mode: Mode) {
  return mode === 'router' ? s.bots.routerMode : s.bots.directMode
}

export function workerModelLabel(state: BotState, ref: string) {
  const model = state.models.find(entry => text(entry.ref) === ref)
  return ref ? text(model?.name) || text(model?.label) || ref : s.bots.defaultModel
}

export function WorkerFields({ state, mode, model, disabled, onMode, onModel, editor, defaults, onApply }: {
  state: BotState; mode: Mode; model: string; disabled: boolean
  onMode: (mode: Mode) => void; onModel: (value: string) => void
  editor?: boolean; defaults?: boolean; onApply?: () => void
}) {
  const styles = useThemedStyles(createBotStyles)
  const { colors } = useTheme()
  const [open, setOpen] = useState<Picker>()
  function field(key: Picker, label: string, value: string) {
    const expanded = open === key
    const toggle = () => setOpen(expanded ? undefined : key)
    const Chevron = expanded ? ChevronUp : ChevronDown
    const accessibilityLabel = label + ', ' + value
    const control = editor ? <>
      <Text style={styles.heading}>{label}</Text>
      <Pressable accessibilityRole="button" accessibilityLabel={accessibilityLabel} accessibilityState={{ expanded, disabled }}
        style={[styles.input, styles.row]} disabled={disabled} onPress={toggle}>
        <Text style={[styles.body, styles.grow]} numberOfLines={1}>{value}</Text>
        <Chevron size={18} color={colors.muted} />
      </Pressable>
    </> : <GroupRow first={key === 'mode'} icon={key === 'mode' ? Layers : Cpu} label={label}
      accessibilityLabel={accessibilityLabel} value={value} disabled={disabled} onPress={toggle}
      expanded={expanded} accessory={<Chevron size={18} color={colors.muted} />} />
    if (!expanded) return control
    if (editor) {
      const options = key === 'mode' ? <>
        <BotChoice label={modeLabel('direct')} checked={mode === 'direct'} disabled={disabled}
          onPress={() => { setOpen(undefined); onMode('direct') }} />
        <BotChoice label={modeLabel('router')} checked={mode === 'router'} disabled={disabled}
          onPress={() => { setOpen(undefined); onMode('router') }} />
      </> : <>
        <BotChoice label={s.bots.defaultModel} checked={!model} disabled={disabled}
          onPress={() => { setOpen(undefined); onModel('') }} />
        {state.models.map((entry, index) => {
          const ref = text(entry.ref)
          const name = text(entry.name) || text(entry.label) || ref
          if (!ref) return null
          return <BotChoice key={ref || index} label={name} checked={model === ref} disabled={disabled}
            onPress={() => { setOpen(undefined); onModel(ref) }} />
        })}
      </>
      return <>{control}<View style={styles.field}>{options}</View></>
    }
    function option(keyName: string, title: string, selected: boolean, pick: () => void, detail?: string) {
      return <GroupRow key={keyName} iconSpace label={title} detail={detail} selected={selected}
        accessibilityLabel={detail ? title + ', ' + detail : title}
        chevron={false} accessory={selected ? <Check size={18} color={colors.primary} /> : undefined}
        disabled={disabled} onPress={() => { setOpen(undefined); pick() }} />
    }
    const options = key === 'mode' ? <>
      {option('direct', modeLabel('direct'), mode === 'direct', () => onMode('direct'))}
      {option('router', modeLabel('router'), mode === 'router', () => onMode('router'))}
    </> : <>
      {option('default', s.bots.defaultModel, !model, () => onModel(''))}
      {state.models.map(entry => {
        const ref = text(entry.ref)
        const name = text(entry.name) || text(entry.label) || ref
        return ref ? option(ref, name, model === ref, () => onModel(ref), name === ref ? undefined : ref) : null
      })}
    </>
    return <>{control}{options}</>
  }
  const fields = <>
    {field('mode', defaults ? s.bots.defaultWorkMode : s.bots.workMode, modeLabel(mode))}
    {(defaults || mode === 'router') && field('model', s.bots.workerModel, workerModelLabel(state, model))}
    {onApply && <GroupRow icon={Users} label={s.bots.allWorkMode} disabled={disabled}
      onPress={() => { setOpen(undefined); onApply() }} />}
  </>
  return editor ? fields : <GroupCard>{fields}</GroupCard>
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
  if (pending) return <GroupCard style={{ padding: spacing.md, gap: spacing.sm }}>
    <Text style={styles.heading}>{(bot?.name ?? s.bots.allWorkMode) + ' → ' + modeLabel(pending)}</Text>
    <Text style={styles.muted}>{s.bots.changeWorkMode}</Text>
    <View style={styles.actions}>
      <Button label={s.common.cancel} variant="quiet" onPress={() => setPending(undefined)} />
      <Button label={s.bots.confirm} disabled={disabled} onPress={() => void change(pending)} />
    </View>
  </GroupCard>
  return <>
    <WorkerFields state={state} mode={mode} defaults={!bot} disabled={disabled}
      model={bot ? bot.workerModel ?? '' : text(object(state.prefs?.workerConfig).defaultModel)}
      onMode={next => {
        if (mode === next) return
        setSkipped([])
        if (bot) setPending(next)
        else void perform('set-prefs', { defaultWorkMode: next })
      }}
      onModel={model => {
        if (bot) void perform('update-bot', { id: bot.id, workerModel: model || null })
        else void perform('set-prefs', { workerChange: { model } })
      }}
      onApply={bot ? undefined : () => setPending(mode)} />
    {skipped.length > 0 && <Text style={styles.error}>{s.bots.skippedBots + ' · ' + skipped.join(', ')}</Text>}
  </>
}
