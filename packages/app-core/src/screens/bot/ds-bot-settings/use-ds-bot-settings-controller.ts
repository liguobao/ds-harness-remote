import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { BackHandler } from 'react-native'
import { useStore } from 'zustand'
import type {
  BotEntry,
  BotObject,
  BotRemoteClient,
  BotRoom,
} from '../../../services/bot-catalog'
import { useBotTeamStore } from '../../../state/bot-store'
import { requireBotClient, useAppStore } from '../../../state/store'
import type { ColorScheme } from '../../../ui/theme'
import { useSettingsReads } from '../../settings/settings-reads'
import {
  buildDsBotActivityYear,
  type UsageRangeId,
} from '../ds-bot-usage-data'
import { useDsBotPluginStatus, useUsageScanPolling } from './async-guards'
import {
  buildDsBotSettingsTabs,
  buildDsBotUsageViewForLanguage,
  deriveDsBotSettingsState,
  type DsBotSettingsGroup,
  type DsBotSettingsTab,
} from './model'

export interface UseDsBotSettingsControllerOptions {
  visible: boolean
  initialTab?: DsBotSettingsTab
  controlledGroup?: DsBotSettingsGroup | null
  onSelectGroup?: (group: DsBotSettingsGroup) => void
  controlledTab?: DsBotSettingsTab | null
  onSelectTab?: (tab: DsBotSettingsTab) => void
  onClose: () => void
  embedded: boolean
  asScreen: boolean
  active: boolean
  scheme: ColorScheme
  highContrast: boolean
}

export interface DsBotEditorTarget {
  kind: 'bot' | 'room'
  bot?: BotEntry
  room?: BotRoom
}

function resolveBotClient(): BotRemoteClient | undefined {
  try {
    return requireBotClient()
  } catch {
    return undefined
  }
}

function useDelayedContentMount(visible: boolean): boolean {
  const [contentMounted, setContentMounted] = useState(visible)
  useEffect(() => {
    if (visible) {
      setContentMounted(true)
      return
    }
    const timer = setTimeout(() => setContentMounted(false), 320)
    return () => clearTimeout(timer)
  }, [visible])
  return contentMounted
}

function useDsBotBackHandler(input: {
  isRouteControlled: boolean
  embedded: boolean
  asScreen: boolean
  visible: boolean
  active: boolean
  internalGroup: DsBotSettingsGroup | null
  internalSubpage: DsBotSettingsTab | null
  setInternalGroup: (next: DsBotSettingsGroup | null) => void
  setInternalSubpage: (next: DsBotSettingsTab | null) => void
}): void {
  const {
    isRouteControlled,
    embedded,
    asScreen,
    visible,
    active,
    internalGroup,
    internalSubpage,
    setInternalGroup,
    setInternalSubpage,
  } = input
  useEffect(() => {
    if (isRouteControlled || (!embedded && !asScreen) || !visible || !active) return
    if (internalSubpage === null && internalGroup === null) return
    const subscription = BackHandler.addEventListener('hardwareBackPress', () => {
      if (internalSubpage !== null) setInternalSubpage(null)
      else setInternalGroup(null)
      return true
    })
    return () => subscription.remove()
  }, [
    isRouteControlled,
    embedded,
    asScreen,
    visible,
    active,
    internalGroup,
    internalSubpage,
    setInternalGroup,
    setInternalSubpage,
  ])
}

export function useDsBotSettingsController(options: UseDsBotSettingsControllerOptions) {
  const {
    visible,
    initialTab,
    controlledGroup,
    onSelectGroup,
    controlledTab,
    onSelectTab,
    onClose,
    embedded,
    asScreen,
    active,
    scheme,
    highContrast,
  } = options

  const language = useAppStore(store => store.language)
  const connected = useAppStore(store => store.connection.phase === 'connected')
  const selectedDevice = useAppStore(store => store.selectedDevice)
  const state = useBotTeamStore(store => store.state)
  const loading = useBotTeamStore(store => store.loading)
  const busy = useBotTeamStore(store => store.busy)
  const error = useBotTeamStore(store => store.error)
  const actionError = useBotTeamStore(store => store.actionError)
  const refresh = useBotTeamStore(store => store.refresh)
  const perform = useBotTeamStore(store => store.perform)

  const isGroupControlled = onSelectGroup !== undefined
  const isRouteControlled = onSelectTab !== undefined
  const [internalGroup, setInternalGroup] = useState<DsBotSettingsGroup | null>(null)
  const [internalSubpage, setInternalSubpage] = useState<DsBotSettingsTab | null>(initialTab ?? null)
  const activeGroup = isGroupControlled ? (controlledGroup ?? null) : internalGroup
  const subpage = isRouteControlled ? (controlledTab ?? null) : internalSubpage

  useDsBotBackHandler({
    isRouteControlled,
    embedded,
    asScreen,
    visible,
    active,
    internalGroup,
    internalSubpage,
    setInternalGroup,
    setInternalSubpage,
  })

  const [editorTarget, setEditorTarget] = useState<DsBotEditorTarget | null>(null)
  const [defaultModelPickerOpen, setDefaultModelPickerOpen] = useState(false)
  const [approvalModelPickerOpen, setApprovalModelPickerOpen] = useState(false)
  const [mainBotPickerOpen, setMainBotPickerOpen] = useState(false)
  const [teamFolderPickerOpen, setTeamFolderPickerOpen] = useState(false)
  const [botFolderTarget, setBotFolderTarget] = useState<BotEntry | null>(null)
  const [pluginsModalOpen, setPluginsModalOpen] = useState(false)
  const [usageRange, setUsageRange] = useState<UsageRangeId>('7d')

  const clientInstance = resolveBotClient()
  const reads = useSettingsReads().bots(clientInstance)
  const providersData = useStore(reads.providers, snapshot => snapshot.value)
  const localAgentsData = useStore(reads.localAgents, snapshot => snapshot.value)
  const { value: usageData, loading: usageLoading } = useStore(reads.usage)

  const pluginStatus = useDsBotPluginStatus(connected, refresh)
  const { checkDsBotPluginStatus, handleRetryAll } = pluginStatus

  const prevVisibleRef = useRef(false)
  const prevInitialTabRef = useRef(initialTab)
  const prevConnectedRef = useRef(connected)
  useEffect(() => {
    if (!visible) {
      prevVisibleRef.current = false
      prevConnectedRef.current = connected
      return
    }
    if (!active) return
    const justOpened = !prevVisibleRef.current
    const initialTabChanged = prevInitialTabRef.current !== initialTab
    const connectionChanged = prevConnectedRef.current !== connected
    prevVisibleRef.current = true
    prevInitialTabRef.current = initialTab
    prevConnectedRef.current = connected
    if (justOpened || initialTabChanged) {
      if (!isRouteControlled) setInternalSubpage(initialTab ?? null)
      if (!isGroupControlled) setInternalGroup(null)
    }
    if ((justOpened || connectionChanged) && activeGroup === null && subpage === null) {
      void checkDsBotPluginStatus()
    }
    if (connected && !state && !useBotTeamStore.getState().loading) {
      void refresh(true)
    }
  }, [
    visible,
    active,
    initialTab,
    connected,
    state,
    activeGroup,
    subpage,
    isRouteControlled,
    isGroupControlled,
    checkDsBotPluginStatus,
    refresh,
  ])

  useEffect(() => {
    if (visible && active) reads.load(activeGroup, subpage)
  }, [visible, active, activeGroup, subpage, reads])

  const derived = deriveDsBotSettingsState({
    state,
    providersData,
    connected,
    loading,
    checkingPlugin: pluginStatus.checkingPlugin,
    dsBotBundle: pluginStatus.dsBotBundle,
  })

  const setPref = useCallback(
    async (patch: BotObject) => {
      if (!derived.isLiveState) return
      await perform('set-prefs', patch)
    },
    [derived.isLiveState, perform],
  )

  const tabs = useMemo(() => buildDsBotSettingsTabs(language), [language])
  const usageView = useMemo(
    () => buildDsBotUsageViewForLanguage(usageData, usageRange, scheme, highContrast, language),
    [usageData, usageRange, scheme, highContrast, language],
  )
  const activityYear = useMemo(() => buildDsBotActivityYear(usageData, 53), [usageData])

  const setUsageValue = useCallback(
    (value: BotObject) => {
      reads.usage.setState({ value })
    },
    [reads],
  )

  useUsageScanPolling({
    visible,
    active,
    subpage,
    scanning: usageView.scanning,
    clientInstance,
    usageLoading,
    setUsageValue,
  })

  const contentMounted = useDelayedContentMount(visible)

  const handleBack = useCallback(() => {
    if (!isRouteControlled && subpage !== null) {
      setInternalSubpage(null)
      return
    }
    if (!isGroupControlled && activeGroup !== null) {
      setInternalGroup(null)
      return
    }
    onClose()
  }, [isRouteControlled, subpage, isGroupControlled, activeGroup, onClose])

  const handleRefresh = useCallback(() => {
    reads.load(activeGroup, subpage, true)
    void handleRetryAll()
  }, [reads, activeGroup, subpage, handleRetryAll])

  const selectGroup = useCallback(
    (group: DsBotSettingsGroup) => {
      if (onSelectGroup) onSelectGroup(group)
      else setInternalGroup(group)
    },
    [onSelectGroup],
  )

  const selectSubpage = useCallback(
    (tab: DsBotSettingsTab) => {
      if (onSelectTab) onSelectTab(tab)
      else setInternalSubpage(tab)
    },
    [onSelectTab],
  )

  return {
    connected,
    selectedDevice,
    loading,
    busy,
    visibleError: actionError ?? error,
    perform,
    activeGroup,
    subpage,
    contentMounted,
    clientInstance,
    providersData,
    localAgentsData,
    usageData,
    usageLoading,
    usageRange,
    setUsageRange,
    tabs,
    usageView,
    activityYear,
    derived,
    setPref,
    handleBack,
    handleRefresh,
    selectGroup,
    selectSubpage,
    ...pluginStatus,
    overlays: {
      editorTarget,
      setEditorTarget,
      defaultModelPickerOpen,
      setDefaultModelPickerOpen,
      approvalModelPickerOpen,
      setApprovalModelPickerOpen,
      mainBotPickerOpen,
      setMainBotPickerOpen,
      teamFolderPickerOpen,
      setTeamFolderPickerOpen,
      botFolderTarget,
      setBotFolderTarget,
      pluginsModalOpen,
      setPluginsModalOpen,
    },
  }
}
