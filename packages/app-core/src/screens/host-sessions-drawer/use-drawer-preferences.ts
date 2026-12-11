import { useCallback, useEffect, useMemo, useState } from 'react'
import { strings } from '../../locales/i18n'
import { useAppStore } from '../../state/store'
import {
  loadHostSessionsDrawerGroups,
  loadHostSessionsDrawerPreferences,
  saveHostSessionsDrawerGroup,
  saveHostSessionsDrawerPreferences,
  type SessionFilterMode,
  type SessionGroupBy,
  type SessionOrderBy,
} from '../../services/storage'

const EMPTY_EXPANDED_WORKSPACES: Readonly<Record<string, boolean>> = {}

/** 内存缓存每台设备的工作区展开状态，关闭/重开侧边栏或切换模式时保持上次离开状态 */
const memoryGroupsByDevice: Record<string, Record<string, boolean>> = {}

interface DrawerPreferencesMemory {
  groupBy: SessionGroupBy
  orderBy: SessionOrderBy
  filterMode: SessionFilterMode
  manualOrders: Record<string, string[]>
}

/** 内存缓存全局与每台设备的侧边栏偏好（分组方式、排序方式、筛选条件、手动排序顺序），关闭/重开抽屉或进入回话再返回时保持上次离开状态 */
const memoryPreferencesByDevice: Record<string, Partial<DrawerPreferencesMemory>> = {}
const memoryGlobalPreferences: Omit<DrawerPreferencesMemory, 'manualOrders'> = {
  groupBy: 'workspace',
  orderBy: 'updated',
  filterMode: 'hideArchived',
}

export function resetDrawerPreferencesMemoryForTesting(): void {
  for (const k of Object.keys(memoryPreferencesByDevice)) {
    delete memoryPreferencesByDevice[k]
  }
  memoryGlobalPreferences.groupBy = 'workspace'
  memoryGlobalPreferences.orderBy = 'updated'
  memoryGlobalPreferences.filterMode = 'hideArchived'
}

export function useDrawerPreferences(deviceId: string | undefined, hostScope: string) {
  const [groupBy, setGroupBy] = useState<SessionGroupBy>(() => {
    const devPrefs = deviceId ? memoryPreferencesByDevice[deviceId] : undefined
    return devPrefs?.groupBy ?? memoryGlobalPreferences.groupBy
  })
  const [orderBy, setOrderBy] = useState<SessionOrderBy>(() => {
    const devPrefs = deviceId ? memoryPreferencesByDevice[deviceId] : undefined
    return devPrefs?.orderBy ?? memoryGlobalPreferences.orderBy
  })
  const [manualOrders, setManualOrders] = useState<Record<string, string[]>>(() => {
    const devPrefs = deviceId ? memoryPreferencesByDevice[deviceId] : undefined
    return devPrefs?.manualOrders ?? {}
  })
  const [filterMode, setFilterMode] = useState<SessionFilterMode>(() => {
    const devPrefs = deviceId ? memoryPreferencesByDevice[deviceId] : undefined
    return devPrefs?.filterMode ?? memoryGlobalPreferences.filterMode
  })

  const updateGroupBy = useCallback((nextGroupBy: SessionGroupBy) => {
    setGroupBy(nextGroupBy)
    memoryGlobalPreferences.groupBy = nextGroupBy
    if (deviceId) {
      memoryPreferencesByDevice[deviceId] = {
        ...memoryPreferencesByDevice[deviceId],
        groupBy: nextGroupBy,
      }
    }
    void saveHostSessionsDrawerPreferences(deviceId, { groupBy: nextGroupBy }).catch(() => undefined)
  }, [deviceId])

  const updateOrderBy = useCallback((nextOrderBy: SessionOrderBy) => {
    setOrderBy(nextOrderBy)
    memoryGlobalPreferences.orderBy = nextOrderBy
    if (deviceId) {
      memoryPreferencesByDevice[deviceId] = {
        ...memoryPreferencesByDevice[deviceId],
        orderBy: nextOrderBy,
      }
    }
    void saveHostSessionsDrawerPreferences(deviceId, { orderBy: nextOrderBy }).catch(() => undefined)
  }, [deviceId])

  const updateFilterMode = useCallback((nextFilter: SessionFilterMode) => {
    setFilterMode(nextFilter)
    memoryGlobalPreferences.filterMode = nextFilter
    if (deviceId) {
      memoryPreferencesByDevice[deviceId] = {
        ...memoryPreferencesByDevice[deviceId],
        filterMode: nextFilter,
      }
    }
    void saveHostSessionsDrawerPreferences(deviceId, { filterMode: nextFilter }).catch(() => undefined)
  }, [deviceId])

  const updateManualOrders = useCallback((accountKey: string, nextIds: string[], alsoSetManualOrder: boolean) => {
    setManualOrders(prev => {
      const nextManualOrders = { ...prev, [accountKey]: nextIds }
      if (deviceId) {
        memoryPreferencesByDevice[deviceId] = {
          ...memoryPreferencesByDevice[deviceId],
          manualOrders: nextManualOrders,
          ...(alsoSetManualOrder ? { orderBy: 'manual' } : {}),
        }
      }
      void saveHostSessionsDrawerPreferences(deviceId, {
        manualOrders: nextManualOrders,
        ...(alsoSetManualOrder ? { orderBy: 'manual' } : {}),
      }).catch(() => undefined)
      return nextManualOrders
    })
    if (alsoSetManualOrder) {
      setOrderBy('manual')
      memoryGlobalPreferences.orderBy = 'manual'
    }
  }, [deviceId])

  useEffect(() => {
    const devPrefs = deviceId ? memoryPreferencesByDevice[deviceId] : undefined
    if (devPrefs) {
      if (devPrefs.groupBy !== undefined) setGroupBy(devPrefs.groupBy)
      if (devPrefs.orderBy !== undefined) setOrderBy(devPrefs.orderBy)
      if (devPrefs.filterMode !== undefined) setFilterMode(devPrefs.filterMode)
      if (devPrefs.manualOrders !== undefined) setManualOrders(devPrefs.manualOrders)
    }

    let cancelled = false
    void loadHostSessionsDrawerPreferences(deviceId).then(saved => {
      if (cancelled) return
      if (saved.groupBy !== undefined) {
        memoryGlobalPreferences.groupBy = saved.groupBy
        setGroupBy(() => {
          const activeMem = deviceId ? memoryPreferencesByDevice[deviceId]?.groupBy : undefined
          return activeMem ?? saved.groupBy!
        })
      }
      if (saved.orderBy !== undefined) {
        memoryGlobalPreferences.orderBy = saved.orderBy
        setOrderBy(() => {
          const activeMem = deviceId ? memoryPreferencesByDevice[deviceId]?.orderBy : undefined
          return activeMem ?? saved.orderBy!
        })
      }
      if (saved.filterMode !== undefined) {
        memoryGlobalPreferences.filterMode = saved.filterMode
        setFilterMode(() => {
          const activeMem = deviceId ? memoryPreferencesByDevice[deviceId]?.filterMode : undefined
          return activeMem ?? saved.filterMode!
        })
      }
      if (saved.manualOrders !== undefined) {
        setManualOrders(() => {
          const activeMem = deviceId ? memoryPreferencesByDevice[deviceId]?.manualOrders : undefined
          return activeMem ?? saved.manualOrders!
        })
      }
      if (deviceId) {
        memoryPreferencesByDevice[deviceId] = {
          ...(saved.groupBy !== undefined ? { groupBy: saved.groupBy } : {}),
          ...(saved.orderBy !== undefined ? { orderBy: saved.orderBy } : {}),
          ...(saved.filterMode !== undefined ? { filterMode: saved.filterMode } : {}),
          ...(saved.manualOrders !== undefined ? { manualOrders: saved.manualOrders } : {}),
          ...memoryPreferencesByDevice[deviceId],
        }
      }
    }).catch(() => undefined)
    return () => { cancelled = true }
  }, [deviceId])

  const groupScopeKey = deviceId ? `${hostScope}:${deviceId}` : undefined
  const [groupsByDevice, setGroupsByDevice] = useState<Record<string, Record<string, boolean>>>(() => ({ ...memoryGroupsByDevice }))
  const [loadedDeviceId, setLoadedDeviceId] = useState<string | undefined>(() => (groupScopeKey && memoryGroupsByDevice[groupScopeKey] ? deviceId : undefined))
  const [groupStorageError, setGroupStorageError] = useState<string>()
  const groupsReady = deviceId === undefined || loadedDeviceId === deviceId
  const expandedWorkspaces = useMemo(
    () => (groupScopeKey === undefined ? EMPTY_EXPANDED_WORKSPACES : groupsByDevice[groupScopeKey] ?? EMPTY_EXPANDED_WORKSPACES),
    [groupScopeKey, groupsByDevice],
  )

  useEffect(() => {
    if (deviceId === undefined || groupScopeKey === undefined) return
    let cancelled = false
    if (!memoryGroupsByDevice[groupScopeKey]) setLoadedDeviceId(undefined)
    setGroupStorageError(undefined)
    void loadHostSessionsDrawerGroups(deviceId).then(saved => {
      if (!cancelled) {
        const merged = { ...saved, ...memoryGroupsByDevice[groupScopeKey] }
        memoryGroupsByDevice[groupScopeKey] = merged
        setGroupsByDevice(current => ({
          ...current, [groupScopeKey]: { ...merged, ...current[groupScopeKey] },
        }))
      }
    }).catch(() => {
      if (!cancelled) setGroupStorageError(strings.comfort.cacheRestoreFailed)
    }).finally(() => {
      if (!cancelled) setLoadedDeviceId(deviceId)
    })
    return () => { cancelled = true }
  }, [deviceId, groupScopeKey])

  const toggleWorkspace = useCallback((id: string) => {
    if (deviceId === undefined || groupScopeKey === undefined) return
    const expanded = !(expandedWorkspaces[id] ?? false)
    memoryGroupsByDevice[groupScopeKey] = { ...memoryGroupsByDevice[groupScopeKey], [id]: expanded }
    setGroupsByDevice(current => ({
      ...current,
      [groupScopeKey]: { ...current[groupScopeKey], [id]: expanded },
    }))
    void saveHostSessionsDrawerGroup(deviceId, id, expanded).catch(() => {
      if (useAppStore.getState().selectedDevice?.deviceId === deviceId) {
        setGroupStorageError(strings.comfort.cacheSaveFailed)
      }
    })
  }, [deviceId, groupScopeKey, expandedWorkspaces])

  const markWorkspaceExpanded = useCallback((targetDeviceId: string | undefined, groupId: string) => {
    if (targetDeviceId === undefined || groupScopeKey === undefined) return
    memoryGroupsByDevice[groupScopeKey] = { ...memoryGroupsByDevice[groupScopeKey], [groupId]: true }
    setGroupsByDevice(current => ({
      ...current,
      [groupScopeKey]: { ...current[groupScopeKey], [groupId]: true },
    }))
    void saveHostSessionsDrawerGroup(targetDeviceId, groupId, true).catch(() => undefined)
  }, [groupScopeKey])

  return {
    groupBy,
    orderBy,
    filterMode,
    manualOrders,
    updateGroupBy,
    updateOrderBy,
    updateFilterMode,
    updateManualOrders,
    groupsReady,
    expandedWorkspaces,
    groupStorageError,
    setGroupStorageError,
    toggleWorkspace,
    markWorkspaceExpanded,
  }
}
