import { useEffect, useMemo, useRef, useState } from 'react'
import {
  resolveAttentionBackendIdentity,
  filterAttentionItemsByBackend,
  selectAttentionBackendFilters,
} from '../../lib/attention-backend'
import { strings } from '../../locales/i18n'
import {
  selectAttentionGroups,
  useAttentionStore,
} from '../../state/attention-store'
import { useDownloadTasks, markDownloadsRead, type DownloadTask } from '../../state/download-tasks'
import { useAppStore } from '../../state/store'
import { resolveCatalogAttentionTitle } from '../session-title'
import {
  buildDigestBreakdownDescriptors,
  buildSortedHostEntries,
  resolveRemoteHintKind,
} from './model'

function downloadBackend({ backend }: DownloadTask) {
  return backend === 'harness' || backend === 'codex' ? { backend } as const : { backend: 'acp', acpAdapter: backend } as const
}

export type AttentionInboxDropdown = 'host' | 'backend' | null

export function useAttentionInboxState(visible: boolean) {
  useAppStore(state => state.language)
  const devices = useAppStore(state => state.devices)
  const selectedDevice = useAppStore(state => state.selectedDevice)
  const connectionPhase = useAppStore(state => state.connection.phase)
  const refreshDevices = useAppStore(state => state.refreshDevices)
  const items = useAttentionStore(state => state.items)
  const sessions = useAppStore(state => state.sessions)
  const loading = useAttentionStore(state => state.loading)
  const cachedByHost = useAttentionStore(state => state.cachedByHost)
  const ackAllUnread = useAttentionStore(state => state.ackAllUnread)

  const connectedHostId = connectionPhase === 'connected' ? selectedDevice?.deviceId : undefined

  const hostEntries = useMemo(
    () => buildSortedHostEntries({
      devices,
      selectedDevice,
      connectedHostId,
      activeItems: items,
      cachedByHost,
    }),
    [devices, selectedDevice, connectedHostId, items, cachedByHost],
  )

  const defaultHostId = connectedHostId ?? selectedDevice?.deviceId ?? hostEntries[0]?.device.deviceId
  const [inspectedHostId, setInspectedHostId] = useState<string | undefined>(defaultHostId)
  const [backendFilter, setBackendFilter] = useState<string>('all')
  const [openDropdown, setOpenDropdown] = useState<AttentionInboxDropdown>(null)

  const wasVisibleRef = useRef(false)
  const defaultHostIdRef = useRef<string | undefined>(defaultHostId)
  defaultHostIdRef.current = defaultHostId

  useEffect(() => {
    const wasVisible = wasVisibleRef.current
    wasVisibleRef.current = visible
    if (!visible) {
      setOpenDropdown(null)
      return
    }
    if (!wasVisible) {
      setOpenDropdown(null)
      setInspectedHostId(defaultHostIdRef.current)
      setBackendFilter('all')
      if (!useAppStore.getState().refreshing) {
        void refreshDevices('auto')
      }
    }
  }, [visible, refreshDevices])

  const activeHostEntry = useMemo(
    () => hostEntries.find(entry => entry.device.deviceId === inspectedHostId) ?? hostEntries[0],
    [hostEntries, inspectedHostId],
  )
  const inspectedHost = activeHostEntry?.device
  const activeOverview = activeHostEntry?.overview
  const isConnectedHostView = activeOverview?.isConnectedHost === true

  const displayItems = useMemo(() => {
    const base = activeOverview ? [...activeOverview.items] : isConnectedHostView || hostEntries.length === 0 ? items : []
    // The connected host's catalog knows specific titles (incl. subagent
    // roster names) for items that collapsed to the generic fallback.
    if (!activeOverview?.isConnectedHost) return base
    let changed = false
    const rescued = base.map(item => {
      const title = resolveCatalogAttentionTitle(item, sessions)
      if (title === undefined || title === item.sessionTitle) return item
      changed = true
      return { ...item, sessionTitle: title }
    })
    return changed ? rescued : base
  }, [activeOverview, isConnectedHostView, hostEntries.length, items, sessions])

  const tasks = useDownloadTasks(state => state.tasks)
  const downloads = useMemo(() => inspectedHost?.deviceId === selectedDevice?.deviceId ? tasks : [],
    [tasks, inspectedHost, selectedDevice])
  const filteredDownloads = downloads.filter(item => backendFilter === 'all' ||
    resolveAttentionBackendIdentity(downloadBackend(item)).key === backendFilter)
  const backendFilters = useMemo(
    () => selectAttentionBackendFilters([...displayItems, ...downloads.map(downloadBackend)]),
    [displayItems, downloads],
  )

  useEffect(() => {
    if (backendFilter === 'all') return
    if (!backendFilters.some(option => option.key === backendFilter)) {
      setBackendFilter('all')
    }
  }, [backendFilter, backendFilters])

  useEffect(() => {
    if (openDropdown === 'host' && hostEntries.length === 0) {
      setOpenDropdown(null)
    } else if (openDropdown === 'backend' && backendFilters.length === 0) {
      setOpenDropdown(null)
    }
  }, [openDropdown, hostEntries.length, backendFilters.length])

  const selectedBackendOption = useMemo(
    () => (backendFilter === 'all' ? undefined : backendFilters.find(option => option.key === backendFilter)),
    [backendFilter, backendFilters],
  )

  const filteredItems = useMemo(
    () => filterAttentionItemsByBackend(displayItems, backendFilter),
    [displayItems, backendFilter],
  )
  const groups = useMemo(() => selectAttentionGroups(filteredItems), [filteredItems])

  const hasUnread = isConnectedHostView && ((activeOverview?.completedUnread ?? 0) + (activeOverview?.failedUnread ?? 0) > 0)

  const sections = [
    { key: 'attention', title: strings.attention.sectionAttention, data: groups.attention },
    { key: 'running', title: strings.attention.sectionRunning, data: groups.running },
    { key: 'finished', title: strings.attention.sectionFinished, data: groups.finished },
  ].map(section => ({ ...section, downloads: filteredDownloads.filter(item => item.state === section.key) }))
    .filter(section => section.data.length + section.downloads.length > 0)

  const digestDescriptors = useMemo(
    () => buildDigestBreakdownDescriptors(activeOverview, isConnectedHostView),
    [activeOverview, isConnectedHostView],
  )

  const remoteHintKind = useMemo(
    () => resolveRemoteHintKind(activeOverview, inspectedHost, isConnectedHostView),
    [activeOverview, inspectedHost, isConnectedHostView],
  )

  return {
    selectedDevice,
    loading,
    downloadCount: downloads.length,
    ackAllUnread: () => {
      if (downloads.length) markDownloadsRead()
      if (hasUnread) return ackAllUnread()
    },
    hostEntries,
    inspectedHost,
    activeOverview,
    isConnectedHostView,
    displayItems,
    backendFilter,
    setBackendFilter,
    backendFilters,
    selectedBackendOption,
    openDropdown,
    setOpenDropdown,
    setInspectedHostId,
    hasUnread: hasUnread || downloads.some(task => task.state !== 'running' && !task.read),
    sections,
    digestDescriptors,
    remoteHintKind,
  }
}
