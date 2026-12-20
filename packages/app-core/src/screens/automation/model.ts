import { sanitizeHandoffDisplayTitle } from '../../lib/handoff-preview'
import { strings } from '../../locales/i18n'
import type { Messages } from '../../locales/types'
import type { BotState } from '../../services/bot-catalog'
import type {
  RemoteSession,
  ScheduleCatalogEntry,
  ScheduleCreateRequest,
  ScheduleKind,
  ScheduleRecord,
  ScheduleTimingChange,
  WorkspaceView,
} from '../../types'
import {
  DEFAULT_CRON_EXPRESSION,
  type SchedulePreset,
  monthlyCron,
  nextPresetRuns,
  parseMonthlyCron,
} from '../automation-schedule-logic'

export type StatusFilter = 'all' | 'active' | 'inactive'
export type FormMode = 'create' | 'edit' | null
export type TimingKind = 'daily' | 'every' | 'weekly' | 'at' | 'cron'
export type TargetMode = 'current' | 'existing' | 'new'
export type TriggerMode = 'scheduled' | 'now'
export type PickerRow = 'sendTo' | 'repeat' | 'time' | 'model' | 'project'

export interface EditSnapshot {
  expected: ScheduleRecord
  sessionId: string
  id: string
  timeZone: string
  originalKind: ScheduleKind
}

export interface PickerAnchor {
  top: number
  left: number
  width: number
}

export interface PickerOption {
  key: string
  label: string
  active: boolean
}

export interface PickerConfig {
  title: string
  options: PickerOption[]
}

export interface ModelOption {
  id: string
  name: string
}

export interface LocalizedWeekday {
  day: number
  label: string
}

export interface FormHydrationState {
  editSnapshot: EditSnapshot
  title: string
  prompt: string
  targetSessionId: string
  targetMode: TargetMode
  triggerMode: TriggerMode
  timeZone: string
  kind: TimingKind
  preset: SchedulePreset
  time: string
  weekdays: number[]
  delayMinutes: number
  intervalMinutes: number
  cronExpression: string
}

export interface AutomationFormInput {
  title: string
  prompt: string
  triggerMode: TriggerMode
  preset: SchedulePreset
  time: string
  timeZone: string
  weekdays: number[]
  intervalMinutes: number
  delayMinutes: number
  cronExpression: string
}

export type FormValidationError = 'title' | 'prompt' | 'time_invalid' | 'cron_required'

export function extractExpectedRecord(entry: ScheduleCatalogEntry): ScheduleRecord {
  const base = {
    id: entry.id,
    title: entry.title,
    prompt: entry.prompt,
    scheduledAt: entry.scheduledAt,
  }
  switch (entry.kind) {
    case 'after':
      return { ...base, kind: 'after', afterSeconds: entry.afterSeconds ?? 60 }
    case 'at':
      return { ...base, kind: 'at' }
    case 'every':
      return { ...base, kind: 'every', everySeconds: entry.everySeconds ?? 60 }
    case 'daily':
      return { ...base, kind: 'daily', time: entry.time ?? '09:00:00.000', timeZone: entry.timeZone ?? 'UTC' }
    case 'weekly':
      return {
        ...base,
        kind: 'weekly',
        time: entry.time ?? '09:00:00.000',
        timeZone: entry.timeZone ?? 'UTC',
        weekdays: entry.weekdays ?? [1, 2, 3, 4, 5],
      }
    case 'cron':
      return {
        ...base,
        kind: 'cron',
        expression: entry.expression ?? '* * * * *',
        timeZone: entry.timeZone ?? 'UTC',
      }
  }
}

/** Preset -> concrete Host selector kind. */
export function presetToKind(preset: SchedulePreset): TimingKind {
  if (preset === 'workdays' || preset === 'weekly') return 'weekly'
  if (preset === 'hourly' || preset === 'minutely') return 'every'
  if (preset === 'monthly' || preset === 'cron') return 'cron'
  if (preset === 'once') return 'at'
  return 'daily'
}

export function mergeAvailableSessions(
  sessions: readonly RemoteSession[],
  workspaces: readonly WorkspaceView[],
  botTeamState: BotState | undefined,
  now = Date.now(),
): RemoteSession[] {
  const base = sessions.filter(s => {
    const b = s.backend ?? workspaces.find(w => w.sessionIds.includes(s.sessionId))?.backend
    return b === undefined || b === 'harness'
  })
  const seen = new Set(base.map(item => item.sessionId))
  const botExtras: RemoteSession[] = []
  for (const b of botTeamState?.bots ?? []) {
    if (b.sessionId && !seen.has(b.sessionId)) {
      seen.add(b.sessionId)
      botExtras.push({
        sessionId: b.sessionId,
        title: `DS-Bot · ${b.name}`,
        running: false,
        blank: false,
        updatedAt: now,
      })
    }
  }
  for (const r of botTeamState?.rooms ?? []) {
    if (r.sessionId && !seen.has(r.sessionId)) {
      seen.add(r.sessionId)
      botExtras.push({
        sessionId: r.sessionId,
        title: `DS-Bot · ${r.name}`,
        running: false,
        blank: false,
        updatedAt: now,
      })
    }
  }
  return [...botExtras, ...base]
}

export function filterAndSortTasks(
  tasks: readonly ScheduleCatalogEntry[],
  search: string,
  statusFilter: StatusFilter,
): ScheduleCatalogEntry[] {
  const query = search.trim().toLowerCase()
  return tasks
    .filter(t => {
      if (statusFilter === 'active' && t.status !== 'active') return false
      if (statusFilter === 'inactive' && t.status === 'active') return false
      if (!query) return true
      return (
        (t.title || '').toLowerCase().includes(query) ||
        (t.prompt || '').toLowerCase().includes(query) ||
        (t.sessionId || '').toLowerCase().includes(query)
      )
    })
    .sort((a, b) => Date.parse(a.scheduledAt) - Date.parse(b.scheduledAt))
}

/** Sessions without a human title carry the raw id as their title. */
export function sessionLabel(
  sessionId: string,
  title: string | null | undefined,
  botTeamState: BotState | undefined,
  handoffTitle = strings.handoff.title,
): string {
  if (botTeamState) {
    const bot = botTeamState.bots.find(
      b => b.sessionId === sessionId || (b.parts ?? []).includes(sessionId) || b.id === sessionId,
    )
    if (bot) return `DS-Bot · ${bot.name}`
    const room = botTeamState.rooms.find(
      r => r.sessionId === sessionId || (r.ownParts ?? []).includes(sessionId) || r.id === sessionId,
    )
    if (room) return `DS-Bot · ${room.name}`
  }
  const cleanTitle = sanitizeHandoffDisplayTitle(title ?? undefined, handoffTitle)
  return cleanTitle !== undefined && cleanTitle !== sessionId
    ? cleanTitle
    : sessionId.slice(-8)
}

export function getLocalizedWeekdays(language: string): LocalizedWeekday[] {
  try {
    const locale = language === 'zh-CN' ? 'zh-CN' : language === 'en-US' ? 'en-US' : (language || 'zh-CN')
    const formatter = new Intl.DateTimeFormat(locale, { weekday: 'narrow' })
    return [1, 2, 3, 4, 5, 6, 7].map(day => {
      // 2026-01-04 is Sunday (day 0), 2026-01-05 is Monday (day 1)
      const d = new Date(2026, 0, 4 + day)
      return { day, label: formatter.format(d) }
    })
  } catch {
    return [
      { day: 1, label: '1' },
      { day: 2, label: '2' },
      { day: 3, label: '3' },
      { day: 4, label: '4' },
      { day: 5, label: '5' },
      { day: 6, label: '6' },
      { day: 7, label: '7' },
    ]
  }
}

export function getPresetLabel(
  preset: SchedulePreset,
  automationStrings: Messages['automation'] = strings.automation,
): string {
  if (preset === 'workdays') return automationStrings.presetWorkdays
  if (preset === 'weekly') return automationStrings.presetWeekly
  if (preset === 'monthly') return automationStrings.presetMonthly
  if (preset === 'hourly') return automationStrings.presetHourly
  if (preset === 'minutely') return automationStrings.presetMinutely
  if (preset === 'once') return automationStrings.presetOnce
  if (preset === 'cron') return 'Cron'
  return automationStrings.presetDaily
}

export function getSendToLabel(
  targetMode: TargetMode,
  automationStrings: Messages['automation'] = strings.automation,
): string {
  if (targetMode === 'new') return automationStrings.sendToNew
  if (targetMode === 'existing') return automationStrings.sendToExisting
  return automationStrings.sendToFixed
}

export function getEmptyListTitle(
  statusFilter: StatusFilter,
  search: string,
  totalTasks: number,
  automationStrings: Messages['automation'] = strings.automation,
): string {
  if (statusFilter === 'inactive' && search.trim() === '') {
    return automationStrings.emptyInactive
  }
  if (totalTasks === 0) {
    return automationStrings.empty
  }
  return automationStrings.noMatches
}

export interface BuildPickerConfigInput {
  expandedRow: PickerRow | null
  modelOptions: readonly ModelOption[]
  currentModelLabel: string
  workspaces: readonly WorkspaceView[]
  formWorkspaceId: string
  formTargetMode: TargetMode
  formPreset: SchedulePreset
  effectiveKind: TimingKind
  formDelayMinutes: number
  formTime: string
  automationStrings?: Messages['automation']
}

export function buildPickerConfig(input: BuildPickerConfigInput): PickerConfig | null {
  const {
    expandedRow,
    modelOptions,
    currentModelLabel,
    workspaces,
    formWorkspaceId,
    formTargetMode,
    formPreset,
    effectiveKind,
    formDelayMinutes,
    formTime,
    automationStrings = strings.automation,
  } = input

  if (expandedRow === 'model') {
    return {
      title: automationStrings.model,
      options: modelOptions.map(model => ({
        key: model.id,
        label: model.name,
        active: currentModelLabel === model.name,
      })),
    }
  }
  if (expandedRow === 'project') {
    return {
      title: automationStrings.selectProject,
      options: workspaces.map(workspace => ({
        key: workspace.workspaceId,
        label: workspace.title,
        active: formWorkspaceId === workspace.workspaceId,
      })),
    }
  }
  if (expandedRow === 'sendTo') {
    return {
      title: automationStrings.sendTo,
      options: ([
        { key: 'new', label: automationStrings.sendToNew },
        { key: 'current', label: automationStrings.sendToFixed },
        { key: 'existing', label: automationStrings.sendToExisting },
      ] as const).map(option => ({
        key: option.key,
        label: option.label,
        active: formTargetMode === option.key,
      })),
    }
  }
  if (expandedRow === 'repeat') {
    return {
      title: automationStrings.formFrequency,
      options: ([
        { key: 'daily', label: automationStrings.presetDaily },
        { key: 'workdays', label: automationStrings.presetWorkdays },
        { key: 'weekly', label: automationStrings.presetWeekly },
        { key: 'monthly', label: automationStrings.presetMonthly },
        { key: 'hourly', label: automationStrings.presetHourly },
        { key: 'minutely', label: automationStrings.presetMinutely },
        { key: 'once', label: automationStrings.presetOnce },
        { key: 'cron', label: 'Cron' },
      ] as const).map(option => ({
        key: option.key,
        label: option.label,
        active: formPreset === option.key,
      })),
    }
  }
  if (expandedRow === 'time') {
    if (effectiveKind === 'at') {
      return {
        title: automationStrings.timingOnce,
        options: [15, 30, 60, 120].map(value => ({
          key: String(value),
          label: value >= 60 ? `${value / 60} ${automationStrings.hourUnit}` : `${value} ${automationStrings.minuteUnit}`,
          active: formDelayMinutes === value,
        })),
      }
    }
    return {
      title: automationStrings.formTime,
      options: ['08:00', '09:00', '12:00', '18:00'].map(value => ({
        key: value,
        label: value,
        active: formTime === value,
      })),
    }
  }
  return null
}

export function formatFrequency(
  task: ScheduleCatalogEntry,
  automationStrings: Messages['automation'] = strings.automation,
): string {
  switch (task.kind) {
    case 'after':
    case 'at':
      return automationStrings.frequencyOnce
    case 'daily': {
      const time = (task.time || '').replace(/\.\d+$/, '').replace(/:00$/, '')
      return automationStrings.frequencyDaily(time, task.timeZone)
    }
    case 'weekly': {
      const weekdaysStr = (task.weekdays || []).join(', ')
      const time = (task.time || '').replace(/\.\d+$/, '').replace(/:00$/, '')
      return automationStrings.frequencyWeekly(weekdaysStr, time, task.timeZone)
    }
    case 'every': {
      const sec = task.everySeconds || 60
      if (sec % 3600 === 0) {
        const hours = sec / 3600
        return automationStrings.frequencyEvery(hours, automationStrings.hourUnit)
      }
      const mins = Math.round(sec / 60)
      return automationStrings.frequencyEvery(mins, automationStrings.minuteUnit)
    }
    case 'cron':
      return automationStrings.frequencyCron(task.expression || '')
    default:
      return automationStrings.frequencyOnce
  }
}

export function formatStatus(
  status: ScheduleCatalogEntry['status'],
  automationStrings: Messages['automation'] = strings.automation,
): string {
  if (status === 'active') return automationStrings.statusActive
  if (status === 'paused') return automationStrings.taskPaused
  return automationStrings.statusInactive
}

export function formatNextRun(
  scheduledAt: string | undefined,
  language: string,
  now = Date.now(),
  nowLabel = strings.time.now,
): { absolute: string; relative: string } {
  if (!scheduledAt) return { absolute: '', relative: '' }
  const time = Date.parse(scheduledAt)
  if (Number.isNaN(time)) return { absolute: scheduledAt, relative: '' }
  const diff = time - now

  let absolute = ''
  try {
    absolute = new Intl.DateTimeFormat(language === 'en-US' ? 'en-US' : 'zh-CN', {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(time)
  } catch {
    absolute = new Date(time).toLocaleString()
  }

  let relative = ''
  const absDiff = Math.abs(diff)
  if (absDiff < 60000) {
    relative = nowLabel
  } else {
    const mins = Math.round(absDiff / 60000)
    if (mins < 60) {
      relative = diff > 0 ? `+${mins}m` : `-${mins}m`
    } else {
      const hours = Math.round(mins / 60)
      if (hours < 24) {
        relative = diff > 0 ? `+${hours}h` : `-${hours}h`
      } else {
        const days = Math.round(hours / 24)
        relative = diff > 0 ? `+${days}d` : `-${days}d`
      }
    }
  }

  return { absolute, relative: `(${relative})` }
}

export function formatNextRunsLabel(input: {
  preset: SchedulePreset
  time: string
  weekdays: number[]
  delayMinutes?: number
  now?: Date
}): string {
  if (input.preset === 'cron') return '—'
  const stamps = nextPresetRuns({
    preset: input.preset,
    time: input.time,
    weekdays: input.weekdays,
    delayMinutes: input.delayMinutes ?? 15,
    now: input.now ?? new Date(),
  })
  if (stamps.length === 0) return '—'
  return stamps
    .map(
      at =>
        `${at.getMonth() + 1}/${at.getDate()} ${String(at.getHours()).padStart(2, '0')}:${String(at.getMinutes()).padStart(2, '0')}`,
    )
    .join(' · ')
}

export function resolveLocalTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai'
}

export function resolveDefaultTargetSessionId(
  selectedSession: RemoteSession | undefined,
  availableSessions: readonly RemoteSession[],
): string {
  if (selectedSession && (selectedSession.backend === undefined || selectedSession.backend === 'harness')) {
    return selectedSession.sessionId
  }
  return availableSessions[0]?.sessionId || ''
}

export function buildEditFormState(
  task: ScheduleCatalogEntry,
  fallbackTimeZone = resolveLocalTimeZone(),
): FormHydrationState {
  const expected = extractExpectedRecord(task)
  const tz = task.timeZone || fallbackTimeZone || 'Asia/Shanghai'
  const base: FormHydrationState = {
    editSnapshot: {
      expected,
      sessionId: task.sessionId,
      id: task.id,
      timeZone: tz,
      originalKind: task.kind,
    },
    title: task.title || '',
    prompt: task.prompt || '',
    targetSessionId: task.sessionId,
    targetMode: 'existing',
    triggerMode: 'scheduled',
    timeZone: tz,
    kind: 'at',
    preset: 'once',
    time: '09:00',
    weekdays: [1, 2, 3, 4, 5],
    delayMinutes: 30,
    intervalMinutes: 60,
    cronExpression: DEFAULT_CRON_EXPRESSION,
  }

  if (task.kind === 'daily') {
    return {
      ...base,
      kind: 'daily',
      preset: 'daily',
      time: (task.time || '09:00').substring(0, 5),
    }
  }
  if (task.kind === 'every') {
    const minutes = Math.round((task.everySeconds || 3600) / 60)
    return {
      ...base,
      kind: 'every',
      preset: minutes >= 60 ? 'hourly' : 'minutely',
      intervalMinutes: minutes,
    }
  }
  if (task.kind === 'weekly') {
    const days = task.weekdays && task.weekdays.length > 0 ? [...task.weekdays] : [1, 2, 3, 4, 5]
    const workdays = days.length === 5 && days.every(day => day <= 5)
    return {
      ...base,
      kind: 'weekly',
      preset: workdays ? 'workdays' : 'weekly',
      time: (task.time || '09:00').substring(0, 5),
      weekdays: days,
    }
  }
  if (task.kind === 'cron') {
    const expression = task.expression || DEFAULT_CRON_EXPRESSION
    const parsedTime = parseMonthlyCron(expression)
    return {
      ...base,
      kind: 'cron',
      cronExpression: expression,
      preset: parsedTime === null ? 'cron' : 'monthly',
      time: parsedTime ?? '09:00',
    }
  }
  return base
}

export function toggleWeekdaySelection(weekdays: readonly number[], day: number): number[] {
  if (weekdays.includes(day)) {
    if (weekdays.length <= 1) return [...weekdays]
    return weekdays.filter(d => d !== day).sort((a, b) => a - b)
  }
  return [...weekdays, day].sort((a, b) => a - b)
}

export function validateAutomationForm(
  input: Pick<AutomationFormInput, 'title' | 'prompt' | 'triggerMode' | 'preset' | 'time' | 'cronExpression'>,
): FormValidationError | null {
  if (!input.title.trim()) return 'title'
  if (!input.prompt.trim()) return 'prompt'
  if (input.triggerMode === 'scheduled' && ['daily', 'workdays', 'weekly', 'monthly'].includes(input.preset)) {
    if (!/^([01]\d|2[0-3]):([0-5]\d)$/.test(input.time.trim())) {
      return 'time_invalid'
    }
  }
  if (input.preset === 'cron' && input.triggerMode === 'scheduled' && !input.cronExpression.trim()) {
    return 'cron_required'
  }
  return null
}

export function buildCreateTaskRequest(
  input: AutomationFormInput,
  fallbackTimeZone = resolveLocalTimeZone(),
): ScheduleCreateRequest {
  const tz = input.timeZone || fallbackTimeZone || 'Asia/Shanghai'
  const expression = input.preset === 'monthly' ? monthlyCron(input.time.trim()) : input.cronExpression.trim()
  const req: ScheduleCreateRequest = {
    title: input.title.trim(),
    prompt: input.prompt.trim(),
  }

  if (input.triggerMode === 'now') {
    req.after_seconds = 2
  } else if (input.preset === 'daily') {
    req.daily = { time: `${input.time.trim()}:00.000`, time_zone: tz }
  } else if (input.preset === 'workdays') {
    req.weekly = { time: `${input.time.trim()}:00.000`, time_zone: tz, weekdays: [1, 2, 3, 4, 5] }
  } else if (input.preset === 'weekly') {
    req.weekly = {
      time: `${input.time.trim()}:00.000`,
      time_zone: tz,
      weekdays: input.weekdays.length > 0 ? input.weekdays : [1, 2, 3, 4, 5],
    }
  } else if (input.preset === 'monthly' || input.preset === 'cron') {
    req.cron = { expression, time_zone: tz }
  } else if (input.preset === 'hourly') {
    req.every_seconds = Math.max(60, (input.intervalMinutes || 60) * 60)
  } else if (input.preset === 'minutely') {
    req.every_seconds = 60
  } else {
    req.after_seconds = Math.max(60, input.delayMinutes * 60)
  }

  return req
}

export function buildTimingChange(
  input: Omit<AutomationFormInput, 'title' | 'prompt' | 'triggerMode'>,
  options?: { fallbackTimeZone?: string; now?: number },
): ScheduleTimingChange {
  const tz = input.timeZone || options?.fallbackTimeZone || resolveLocalTimeZone() || 'Asia/Shanghai'
  const expression = input.preset === 'monthly' ? monthlyCron(input.time.trim()) : input.cronExpression.trim()

  if (input.preset === 'daily') {
    return { kind: 'daily', daily: { time: `${input.time.trim()}:00.000`, time_zone: tz } }
  }
  if (input.preset === 'workdays') {
    return { kind: 'weekly', weekly: { time: `${input.time.trim()}:00.000`, time_zone: tz, weekdays: [1, 2, 3, 4, 5] } }
  }
  if (input.preset === 'weekly') {
    return {
      kind: 'weekly',
      weekly: {
        time: `${input.time.trim()}:00.000`,
        time_zone: tz,
        weekdays: input.weekdays.length > 0 ? input.weekdays : [1, 2, 3, 4, 5],
      },
    }
  }
  if (input.preset === 'monthly' || input.preset === 'cron') {
    return { kind: 'cron', cron: { expression, time_zone: tz } }
  }
  if (input.preset === 'hourly' || input.preset === 'minutely') {
    return {
      kind: 'every',
      every_seconds: input.preset === 'hourly' ? Math.max(60, (input.intervalMinutes || 60) * 60) : 60,
    }
  }
  const now = options?.now ?? Date.now()
  return { kind: 'at', at: new Date(now + input.delayMinutes * 60000).toISOString() }
}

export function buildUpdateTaskPayload(
  input: AutomationFormInput,
  timingDirty: boolean,
  options?: { fallbackTimeZone?: string; now?: number },
): { title: string; prompt: string; change?: ScheduleTimingChange } {
  const change = timingDirty ? buildTimingChange(input, options) : undefined
  return {
    title: input.title.trim(),
    prompt: input.prompt.trim(),
    ...(change ? { change } : {}),
  }
}

export function computePickerAnchor(
  rect: { x: number; y: number; width: number; height: number },
  windowHeight: number,
  minTop = 16,
): PickerAnchor {
  const maxTop = Math.max(minTop, windowHeight - 320)
  // Golden-ratio panel, right-aligned to the row so it sits under its control.
  const panelWidth = Math.max(168, Math.round(rect.width * 0.618))
  return {
    top: Math.min(rect.y + rect.height + 4, maxTop),
    left: rect.x + rect.width - panelWidth,
    width: panelWidth,
  }
}
