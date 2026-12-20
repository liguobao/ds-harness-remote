import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react'
import { Dimensions, type View } from 'react-native'
import { Alert } from '../../ui/alert'
import { strings } from '../../locales/i18n'
import { useAppStore } from '../../state/store'
import type {
  RemoteSession,
  ScheduleCatalogEntry,
  ScheduleCreateRequest,
  ScheduleRecord,
  ScheduleTimingChange,
  ScheduleUpdateResult,
  SessionModels,
  WorkspaceView,
} from '../../types'
import { spacing } from '../../ui/theme'
import { DEFAULT_CRON_EXPRESSION, type SchedulePreset } from '../automation-schedule-logic'
import {
  buildCreateTaskRequest,
  buildEditFormState,
  buildPickerConfig,
  buildUpdateTaskPayload,
  computePickerAnchor,
  formatNextRunsLabel,
  getPresetLabel,
  getSendToLabel,
  presetToKind,
  resolveDefaultTargetSessionId,
  resolveLocalTimeZone,
  toggleWeekdaySelection,
  validateAutomationForm,
  type EditSnapshot,
  type FormMode,
  type ModelOption,
  type PickerAnchor,
  type PickerConfig,
  type PickerRow,
  type TargetMode,
  type TimingKind,
  type TriggerMode,
} from './model'

export interface UseAutomationFormParams {
  selectedSession: RemoteSession | undefined
  availableSessions: readonly RemoteSession[]
  workspaces: readonly WorkspaceView[]
  sessionModels: SessionModels | undefined
  createSession: (workspaceId?: string) => Promise<boolean>
  createScheduleTask: (sessionId: string, request: ScheduleCreateRequest) => Promise<unknown>
  updateScheduleTask: (
    sessionId: string,
    id: string,
    expected: ScheduleRecord,
    patch: { title: string; prompt: string; change?: ScheduleTimingChange },
  ) => Promise<ScheduleUpdateResult | null>
}

export interface AutomationFormController {
  formMode: FormMode
  formTitle: string
  setFormTitle: (value: string) => void
  formPrompt: string
  setFormPrompt: (value: string) => void
  formTargetSessionId: string
  setFormTargetSessionId: (value: string) => void
  formKind: TimingKind
  formPreset: SchedulePreset
  formTime: string
  formWeekdays: number[]
  formDelayMinutes: number
  formCronExpression: string
  submitting: boolean
  formTargetMode: TargetMode
  formTriggerMode: TriggerMode
  setFormTriggerMode: (mode: TriggerMode) => void
  effectiveKind: TimingKind
  currentModelLabel: string
  pickedWorkspace: WorkspaceView | undefined
  sendToLabel: string
  currentKindLabel: string
  nextRunsText: string
  showNextRuns: boolean
  picker: PickerConfig | null
  pickerAnchor: PickerAnchor | null
  modelRowRef: RefObject<View | null>
  projectRowRef: RefObject<View | null>
  sendToRowRef: RefObject<View | null>
  repeatRowRef: RefObject<View | null>
  timeRowRef: RefObject<View | null>
  openCreateForm: () => void
  openEditForm: (task: ScheduleCatalogEntry) => void
  closeForm: () => void
  resetForm: () => void
  openPickerAt: (row: PickerRow, ref: RefObject<View | null>) => void
  closePicker: () => void
  selectPickerOption: (key: string) => void
  handleToggleWeekday: (day: number) => void
  handleCronChange: (value: string) => void
  handleSaveForm: () => Promise<void>
}

export function useAutomationForm({
  selectedSession,
  availableSessions,
  workspaces,
  sessionModels,
  createSession,
  createScheduleTask,
  updateScheduleTask,
}: UseAutomationFormParams): AutomationFormController {
  const [formMode, setFormMode] = useState<FormMode>(null)
  const [editSnapshot, setEditSnapshot] = useState<EditSnapshot | null>(null)
  const [timingDirty, setTimingDirty] = useState(false)
  const [formTitle, setFormTitle] = useState('')
  const [formPrompt, setFormPrompt] = useState('')
  const [formTargetSessionId, setFormTargetSessionId] = useState('')
  const [formKind, setFormKind] = useState<TimingKind>('daily')
  const [formPreset, setFormPreset] = useState<SchedulePreset>('daily')
  const [formTime, setFormTime] = useState('09:00')
  const [formTimeZone, setFormTimeZone] = useState('')
  const [formIntervalMinutes, setFormIntervalMinutes] = useState(60)
  const [formWeekdays, setFormWeekdays] = useState<number[]>([1, 2, 3, 4, 5])
  const [formDelayMinutes, setFormDelayMinutes] = useState(30)
  const [formCronExpression, setFormCronExpression] = useState(DEFAULT_CRON_EXPRESSION)
  const [submitting, setSubmitting] = useState(false)
  const [formModel, setFormModel] = useState('')
  const [formWorkspaceId, setFormWorkspaceId] = useState('')
  const [formTargetMode, setFormTargetMode] = useState<TargetMode>('current')
  const [formTriggerMode, setFormTriggerMode] = useState<TriggerMode>('scheduled')
  const [expandedRow, setExpandedRow] = useState<PickerRow | null>(null)
  const [pickerAnchor, setPickerAnchor] = useState<PickerAnchor | null>(null)

  const formTokenRef = useRef(0)
  const pickerTokenRef = useRef(0)
  const submittingRef = useRef(false)
  const modelRowRef = useRef<View>(null)
  const projectRowRef = useRef<View>(null)
  const sendToRowRef = useRef<View>(null)
  const repeatRowRef = useRef<View>(null)
  const timeRowRef = useRef<View>(null)

  useEffect(
    () => () => {
      formTokenRef.current++
      pickerTokenRef.current++
      submittingRef.current = false
    },
    [],
  )

  const modelOptions = useMemo<ModelOption[]>(
    () => (sessionModels?.groups ?? []).flatMap(group => group.models.map(model => ({ id: model.id, name: model.name }))),
    [sessionModels],
  )
  const currentModelLabel =
    formModel !== '' ? formModel : sessionModels?.current.model ?? modelOptions[0]?.name ?? '—'
  const pickedWorkspace = workspaces.find(workspace => workspace.workspaceId === formWorkspaceId)
  const sendToLabel = getSendToLabel(formTargetMode)
  const effectiveKind: TimingKind = presetToKind(formPreset)
  const currentKindLabel = getPresetLabel(formPreset)

  const picker =
    formMode === null
      ? null
      : buildPickerConfig({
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
        })

  /** Preview of the next three local runs for the chosen preset. */
  const nextRunsLabel = useMemo(
    () =>
      formatNextRunsLabel({
        preset: formPreset,
        time: formTime,
        weekdays: formWeekdays,
        delayMinutes: formDelayMinutes,
      }),
    [formPreset, formTime, formWeekdays, formDelayMinutes],
  )

  const nextRunsText =
    formTriggerMode === 'now' ? strings.automation.triggerNowHint : nextRunsLabel
  const showNextRuns =
    formMode !== null
    && formPreset !== 'cron'
    && (formPreset !== 'monthly' || formTimeZone === Intl.DateTimeFormat().resolvedOptions().timeZone)

  const resetForm = useCallback(() => {
    formTokenRef.current++
    pickerTokenRef.current++
    submittingRef.current = false
    setFormMode(null)
    setEditSnapshot(null)
    setTimingDirty(false)
    setSubmitting(false)
    setExpandedRow(null)
    setPickerAnchor(null)
  }, [])

  const closeForm = useCallback(() => {
    formTokenRef.current++
    pickerTokenRef.current++
    submittingRef.current = false
    setSubmitting(false)
    setExpandedRow(null)
    setPickerAnchor(null)
    setFormMode(null)
  }, [])

  const closePicker = useCallback(() => {
    pickerTokenRef.current++
    setExpandedRow(null)
    setPickerAnchor(null)
  }, [])

  const openPickerAt = (row: PickerRow, ref: RefObject<View | null>): void => {
    if (expandedRow === row) {
      closePicker()
      return
    }
    const token = ++pickerTokenRef.current
    ref.current?.measureInWindow((x, y, width, height) => {
      if (pickerTokenRef.current !== token) return
      const currentWindowHeight = Dimensions.get('window').height
      setPickerAnchor(computePickerAnchor({ x, y, width, height }, currentWindowHeight, spacing.md))
      setExpandedRow(row)
    })
  }

  const selectPickerOption = (key: string): void => {
    if (expandedRow === 'model') {
      const found = modelOptions.find(model => model.id === key)
      if (found !== undefined) setFormModel(found.name)
    } else if (expandedRow === 'project') {
      setFormWorkspaceId(key)
    } else if (expandedRow === 'sendTo') {
      setFormTargetMode(key as TargetMode)
    } else if (expandedRow === 'repeat') {
      setTimingDirty(true)
      const nextPreset = key as SchedulePreset
      setFormPreset(nextPreset)
      setFormKind(presetToKind(nextPreset))
    } else if (expandedRow === 'time') {
      setTimingDirty(true)
      if (effectiveKind === 'at') {
        setFormDelayMinutes(Number(key))
      } else {
        setFormTime(key)
      }
    }
    closePicker()
  }

  const openCreateForm = () => {
    formTokenRef.current++
    pickerTokenRef.current++
    submittingRef.current = false
    setSubmitting(false)
    setFormTitle('')
    setFormPrompt('')
    setFormTargetSessionId(resolveDefaultTargetSessionId(selectedSession, availableSessions))
    setFormKind('daily')
    setFormPreset('daily')
    setFormTargetMode('current')
    setFormTriggerMode('scheduled')
    setFormModel('')
    setFormWorkspaceId('')
    setExpandedRow(null)
    setPickerAnchor(null)
    setFormTime('09:00')
    setFormTimeZone(resolveLocalTimeZone())
    setFormIntervalMinutes(60)
    setFormWeekdays([1, 2, 3, 4, 5])
    setFormDelayMinutes(30)
    setFormCronExpression(DEFAULT_CRON_EXPRESSION)
    setEditSnapshot(null)
    setTimingDirty(false)
    setFormMode('create')
  }

  const openEditForm = (task: ScheduleCatalogEntry) => {
    formTokenRef.current++
    pickerTokenRef.current++
    submittingRef.current = false
    setSubmitting(false)
    const hydrated = buildEditFormState(task)
    setEditSnapshot(hydrated.editSnapshot)
    setFormTitle(hydrated.title)
    setFormPrompt(hydrated.prompt)
    setFormTargetSessionId(hydrated.targetSessionId)
    setFormTargetMode(hydrated.targetMode)
    setFormTimeZone(hydrated.timeZone)
    setFormTriggerMode(hydrated.triggerMode)
    setExpandedRow(null)
    setPickerAnchor(null)
    setTimingDirty(false)
    setFormKind(hydrated.kind)
    setFormPreset(hydrated.preset)
    setFormTime(hydrated.time)
    setFormWeekdays(hydrated.weekdays)
    setFormDelayMinutes(hydrated.delayMinutes)
    setFormIntervalMinutes(hydrated.intervalMinutes)
    setFormCronExpression(hydrated.cronExpression)
    setFormMode('edit')
  }

  const handleToggleWeekday = (day: number) => {
    setTimingDirty(true)
    setFormWeekdays(prev => toggleWeekdaySelection(prev, day))
  }

  const handleCronChange = (value: string) => {
    setTimingDirty(true)
    setFormCronExpression(value)
  }

  const handleSaveForm = async () => {
    if (submittingRef.current) return
    const formInput = {
      title: formTitle,
      prompt: formPrompt,
      triggerMode: formTriggerMode,
      preset: formPreset,
      time: formTime,
      timeZone: formTimeZone,
      weekdays: formWeekdays,
      intervalMinutes: formIntervalMinutes,
      delayMinutes: formDelayMinutes,
      cronExpression: formCronExpression,
    }
    const validationError = validateAutomationForm(formInput)
    if (validationError === 'title') {
      Alert.alert(strings.automation.title, strings.automation.formTitle)
      return
    }
    if (validationError === 'prompt') {
      Alert.alert(strings.automation.title, strings.automation.formPrompt)
      return
    }
    if (validationError === 'time_invalid') {
      Alert.alert(strings.automation.title, strings.automation.formTimeInvalid)
      return
    }
    if (validationError === 'cron_required') {
      Alert.alert(strings.automation.title, strings.automation.formCronRequired)
      return
    }

    const currentToken = formTokenRef.current

    submittingRef.current = true
    setSubmitting(true)
    try {
      if (formMode === 'create') {
        let sid = formTargetSessionId
        if (formTargetMode === 'new') {
          const created = await createSession(formWorkspaceId || undefined)
          if (formTokenRef.current !== currentToken) return
          sid = created ? useAppStore.getState().selectedSession?.sessionId ?? '' : ''
        }
        if (!sid) {
          Alert.alert(strings.automation.title, strings.automation.sendTo)
          return
        }

        const req = buildCreateTaskRequest(formInput)
        const res = await createScheduleTask(sid, req)
        if (formTokenRef.current !== currentToken) return
        if (res) {
          setFormMode(null)
          Alert.alert(strings.automation.title, strings.automation.saveSuccess)
        } else {
          Alert.alert(strings.automation.title, strings.automation.saveFailed)
        }
      } else if (formMode === 'edit' && editSnapshot) {
        const patch = buildUpdateTaskPayload(formInput, timingDirty)
        const res = await updateScheduleTask(editSnapshot.sessionId, editSnapshot.id, editSnapshot.expected, patch)
        if (formTokenRef.current !== currentToken) return
        if (res && 'updated' in res && res.updated) {
          setFormMode(null)
          Alert.alert(strings.automation.title, strings.automation.saveSuccess)
        } else if (res && 'code' in res && res.code === 'schedule_conflict') {
          Alert.alert(
            strings.automation.title,
            '此任务已被其他会话或投递更新，请刷新重试以保留最新更改。',
          )
        } else {
          Alert.alert(strings.automation.title, strings.automation.saveFailed)
        }
      }
    } finally {
      if (formTokenRef.current === currentToken) {
        submittingRef.current = false
        setSubmitting(false)
      }
    }
  }

  return {
    formMode,
    formTitle,
    setFormTitle,
    formPrompt,
    setFormPrompt,
    formTargetSessionId,
    setFormTargetSessionId,
    formKind,
    formPreset,
    formTime,
    formWeekdays,
    formDelayMinutes,
    formCronExpression,
    submitting,
    formTargetMode,
    formTriggerMode,
    setFormTriggerMode,
    effectiveKind,
    currentModelLabel,
    pickedWorkspace,
    sendToLabel,
    currentKindLabel,
    nextRunsText,
    showNextRuns,
    picker,
    pickerAnchor,
    modelRowRef,
    projectRowRef,
    sendToRowRef,
    repeatRowRef,
    timeRowRef,
    openCreateForm,
    openEditForm,
    closeForm,
    resetForm,
    openPickerAt,
    closePicker,
    selectPickerOption,
    handleToggleWeekday,
    handleCronChange,
    handleSaveForm,
  }
}
