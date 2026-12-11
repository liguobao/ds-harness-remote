import { useEffect, useMemo, useRef, useState } from 'react'
import { Modal, Platform, Pressable, Text, View } from 'react-native'
import { AlertCircle, ArrowLeft } from 'lucide-react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { Alert } from '../ui/alert'
import { strings } from '../locales/i18n'
import { useBotTeamStore } from '../state/bot-store'
import { useAppStore } from '../state/store'
import type { RemoteSession } from '../types'
import { resolveTopInset } from '../ui/responsive'
import { useTheme } from '../ui/theme-context'
import { useThemedStyles } from '../ui/use-themed-styles'
import {
  filterAndSortTasks,
  getEmptyListTitle,
  getLocalizedWeekdays,
  mergeAvailableSessions,
  type StatusFilter,
} from './automation/model'
import { createStyles } from './automation/styles'
import { TaskDetailView } from './automation/task-detail-view'
import { TaskFormView } from './automation/task-form-view'
import { TaskListView } from './automation/task-list-view'
import { useAutomationForm } from './automation/use-automation-form'

export interface AutomationTasksModalProps {
  visible: boolean
  onClose: () => void
  onOpenSession: (session: RemoteSession) => Promise<void>
  onNewTask?: () => Promise<void>
}

export function AutomationTasksModal({
  visible,
  onClose,
  onOpenSession,
}: AutomationTasksModalProps) {
  const { colors } = useTheme()
  const styles = useThemedStyles(createStyles)
  const insets = useSafeAreaInsets()
  const topInset = resolveTopInset(insets.top)

  const tasks = useAppStore(state => state.scheduleTasks)
  const loading = useAppStore(state => state.scheduleLoading)
  const error = useAppStore(state => state.scheduleError)
  const loadTasks = useAppStore(state => state.loadScheduleTasks)
  const deleteTask = useAppStore(state => state.deleteScheduleTask)
  const createScheduleTask = useAppStore(state => state.createScheduleTask)
  const updateScheduleTask = useAppStore(state => state.updateScheduleTask)
  const toggleScheduleTask = useAppStore(state => state.toggleScheduleTask)
  const sessions = useAppStore(state => state.sessions)
  const selectedSession = useAppStore(state => state.selectedSession)
  const workspaces = useAppStore(state => state.workspaces)
  const language = useAppStore(state => state.language)
  const sessionModels = useAppStore(state => state.sessionModels)
  const createSession = useAppStore(state => state.createSession)
  const botTeamState = useBotTeamStore(state => state.state)

  const [search, setSearch] = useState('')
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all')
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null)
  const [activeTab, setActiveTab] = useState<'rule' | 'records'>('rule')
  const [deleting, setDeleting] = useState(false)
  const [toggling, setToggling] = useState(false)

  const currentWorkspace = useMemo(() => {
    if (!selectedSession) return undefined
    return workspaces.find(w => w.sessionIds.includes(selectedSession.sessionId))
  }, [selectedSession, workspaces])

  const currentBackend = selectedSession?.backend ?? currentWorkspace?.backend
  const isNonNativeBackend = Boolean(currentBackend && currentBackend !== 'harness')

  const availableSessions = useMemo(
    () => mergeAvailableSessions(sessions, workspaces, botTeamState),
    [sessions, workspaces, botTeamState],
  )

  const localizedWeekdays = useMemo(() => getLocalizedWeekdays(language), [language])

  const rows = useMemo(
    () => filterAndSortTasks(tasks, search, statusFilter),
    [tasks, search, statusFilter],
  )

  const selectedTask = useMemo(
    () => tasks.find(t => t.id === selectedTaskId),
    [tasks, selectedTaskId],
  )

  const linkedSession = useMemo(() => {
    if (!selectedTask) return undefined
    return sessions.find(s => s.sessionId === selectedTask.sessionId)
  }, [selectedTask, sessions])

  const form = useAutomationForm({
    selectedSession,
    availableSessions,
    workspaces,
    sessionModels,
    createSession,
    createScheduleTask,
    updateScheduleTask,
  })
  const { resetForm } = form

  useEffect(() => {
    if (visible) {
      if (!isNonNativeBackend) {
        void loadTasks()
      }
    } else {
      setSelectedTaskId(null)
      setSearch('')
      setStatusFilter('all')
      resetForm()
    }
  }, [visible, isNonNativeBackend, loadTasks, resetForm])

  const emptyTitle = getEmptyListTitle(statusFilter, search, tasks.length)

  const togglingRef = useRef(false)
  const handleToggleActive = async () => {
    if (!selectedTask || togglingRef.current) return
    togglingRef.current = true
    setToggling(true)
    try {
      const ok = await toggleScheduleTask(selectedTask)
      if (ok) {
        Alert.alert(
          strings.automation.title,
          selectedTask.status === 'active' ? strings.automation.taskPaused : strings.automation.taskResumed,
        )
      } else {
        Alert.alert(strings.automation.title, strings.automation.saveFailed)
      }
    } finally {
      togglingRef.current = false
      setToggling(false)
    }
  }

  const deletingRef = useRef(false)
  const handleDelete = () => {
    if (!selectedTask || deletingRef.current) return
    Alert.alert(
      strings.automation.deleteConfirmTitle,
      strings.automation.deleteConfirmDesc,
      [
        { text: strings.common.cancel, style: 'cancel' },
        {
          text: strings.automation.deleteConfirm,
          style: 'destructive',
          onPress: () => {
            if (deletingRef.current) return
            deletingRef.current = true
            void (async () => {
              setDeleting(true)
              try {
                const ok = await deleteTask(selectedTask.sessionId, selectedTask.id)
                if (ok) {
                  setSelectedTaskId(null)
                  await loadTasks()
                } else {
                  Alert.alert(strings.common.unknown, strings.automation.deleteFailed)
                }
              } catch {
                Alert.alert(strings.common.unknown, strings.automation.deleteFailed)
              } finally {
                deletingRef.current = false
                setDeleting(false)
              }
            })()
          },
        },
      ],
    )
  }

  const openingLinkedRef = useRef(false)
  const handleOpenLinkedSession = async () => {
    if (!linkedSession || openingLinkedRef.current) return
    openingLinkedRef.current = true
    try {
      await onOpenSession(linkedSession)
    } finally {
      openingLinkedRef.current = false
    }
  }

  const handleRequestClose = () => {
    if (isNonNativeBackend) {
      onClose()
      return
    }
    if (form.formMode !== null) {
      form.closeForm()
      return
    }
    if (selectedTask !== undefined) {
      setSelectedTaskId(null)
      return
    }
    onClose()
  }

  return (
    <Modal visible={visible} animationType="slide" transparent={false} onRequestClose={handleRequestClose}>
      <View
        style={[
          styles.container,
          {
            paddingTop: Platform.OS === 'ios' && Platform.isPad ? Math.max(topInset, 44) : topInset,
            paddingBottom: insets.bottom,
          },
        ]}
      >
        {isNonNativeBackend ? (
          <View style={styles.flex}>
            <View style={styles.header}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={strings.common.close}
                onPress={onClose}
                hitSlop={8}
                style={styles.headerBtn}
              >
                <ArrowLeft size={20} color={colors.ink} />
              </Pressable>
              <Text style={styles.headerTitle}>{strings.automation.title}</Text>
              <View style={styles.headerRightSpacer} />
            </View>
            <View style={styles.centerContainer}>
              <AlertCircle size={52} color={colors.muted} style={styles.emptyIcon} />
              <Text style={styles.unsupportedHeading}>{strings.automation.unsupportedBackendTitle}</Text>
              <Text style={styles.unsupportedBody}>{strings.automation.unsupportedBackendDesc}</Text>
              <Pressable
                accessibilityRole="button"
                onPress={onClose}
                style={({ pressed }) => [styles.emptyActionBtn, pressed && styles.pressedBg]}
              >
                <Text style={styles.emptyActionBtnText}>{strings.common.back}</Text>
              </Pressable>
            </View>
          </View>
        ) : form.formMode !== null ? (
          <TaskFormView
            form={form}
            availableSessions={availableSessions}
            localizedWeekdays={localizedWeekdays}
            botTeamState={botTeamState}
            styles={styles}
            colors={colors}
          />
        ) : selectedTask !== undefined ? (
          <TaskDetailView
            task={selectedTask}
            linkedSession={linkedSession}
            activeTab={activeTab}
            onSelectTab={setActiveTab}
            onBack={() => setSelectedTaskId(null)}
            onEdit={form.openEditForm}
            onToggleActive={() => void handleToggleActive()}
            toggling={toggling}
            onOpenLinkedSession={() => void handleOpenLinkedSession()}
            onDelete={handleDelete}
            deleting={deleting}
            language={language}
            botTeamState={botTeamState}
            styles={styles}
            colors={colors}
          />
        ) : (
          <TaskListView
            tasksCount={tasks.length}
            rows={rows}
            loading={loading}
            error={error}
            search={search}
            onSearchChange={setSearch}
            statusFilter={statusFilter}
            onStatusFilterChange={setStatusFilter}
            emptyTitle={emptyTitle}
            language={language}
            onClose={onClose}
            onRefresh={() => void loadTasks()}
            onCreateTask={form.openCreateForm}
            onSelectTask={setSelectedTaskId}
            styles={styles}
            colors={colors}
          />
        )}
      </View>
    </Modal>
  )
}
