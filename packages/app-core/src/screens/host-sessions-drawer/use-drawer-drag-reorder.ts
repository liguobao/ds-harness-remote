import { useCallback, useRef, useState, type RefObject } from 'react'
import { triggerLightHaptic, triggerMediumHaptic } from '../../ui/haptics'
import type { AgentBackend, RemoteSession, WorkspaceView } from '../../types'
import type { SessionGroupBy, SessionOrderBy } from '../../services/storage'
import { computeDragReorderedSessionIds, isSessionRowPinned } from './drawer-sections'
import type { DragState, DrawerSection } from './types'

export interface UseDrawerDragReorderParams {
  dragActiveRef: RefObject<boolean>
  searchQuery: string
  sections: DrawerSection[]
  pinnedSet: ReadonlySet<string>
  archivedSet: ReadonlySet<string>
  sessions: readonly RemoteSession[]
  backend: AgentBackend
  groupBy: SessionGroupBy
  backendWorkspaces: readonly WorkspaceView[]
  orderBy: SessionOrderBy
  manualOrders: Readonly<Record<string, string[]>>
  updateManualOrders: (accountKey: string, nextIds: string[], alsoSetManualOrder: boolean) => void
  onOpenMenu: (session: RemoteSession) => void
}

export function useDrawerDragReorder({
  dragActiveRef,
  searchQuery,
  sections,
  pinnedSet,
  archivedSet,
  sessions,
  backend,
  groupBy,
  backendWorkspaces,
  orderBy,
  manualOrders,
  updateManualOrders,
  onOpenMenu,
}: UseDrawerDragReorderParams) {
  const [dragState, setDragStateValue] = useState<DragState | null>(null)
  const activeDragRef = useRef<DragState | null>(null)
  const touchActiveRef = useRef(false)
  const touchStartY = useRef(0)
  const justDraggedRef = useRef(false)

  const setDragState = useCallback((next: DragState | null | ((curr: DragState | null) => DragState | null)) => {
    const resolved = typeof next === 'function' ? next(activeDragRef.current) : next
    activeDragRef.current = resolved
    if (resolved === null) {
      dragActiveRef.current = false
      touchActiveRef.current = false
    }
    setDragStateValue(resolved)
  }, [dragActiveRef])

  const ctxRef = useRef({
    searchQuery,
    sections,
    pinnedSet,
    archivedSet,
    sessions,
    backend,
    groupBy,
    backendWorkspaces,
    orderBy,
    manualOrders,
    updateManualOrders,
    onOpenMenu,
  })
  ctxRef.current = {
    searchQuery,
    sections,
    pinnedSet,
    archivedSet,
    sessions,
    backend,
    groupBy,
    backendWorkspaces,
    orderBy,
    manualOrders,
    updateManualOrders,
    onOpenMenu,
  }

  const handleRowLongPress = useCallback((
    item: RemoteSession,
    sectionId: string,
    accountKey: string,
    index: number,
    isPinned: boolean,
  ) => {
    if (!touchActiveRef.current || ctxRef.current.searchQuery.trim() || sectionId.startsWith('recent:')) {
      triggerLightHaptic()
      ctxRef.current.onOpenMenu(item)
      return
    }
    triggerMediumHaptic()
    setDragState({
      sessionId: item.sessionId,
      sectionId,
      accountKey,
      fromIndex: index,
      overIndex: index,
      isPinned,
    })
    dragActiveRef.current = true
  }, [dragActiveRef, setDragState])

  const handleRowTouchStart = useCallback((pageY: number) => {
    touchActiveRef.current = true
    touchStartY.current = pageY
  }, [])

  const handleRowTouchMove = useCallback((item: RemoteSession, sectionId: string, pageY: number) => {
    const ctx = ctxRef.current
    const activeDrag = activeDragRef.current
    if (!dragActiveRef.current || !activeDrag || activeDrag.sessionId !== item.sessionId) return
    const section = ctx.sections.find(s => s.id === sectionId)
    if (!section) return
    const dy = pageY - touchStartY.current
    const rowHeight = 46
    const deltaSlots = Math.round(dy / rowHeight)
    const pinnedCount = section.data.filter(s => isSessionRowPinned(s, ctx.pinnedSet, ctx.archivedSet)).length
    const minSlot = activeDrag.isPinned ? 0 : pinnedCount
    const maxSlot = activeDrag.isPinned ? Math.max(0, pinnedCount - 1) : Math.max(minSlot, section.data.length - 1)
    const newIndex = Math.max(minSlot, Math.min(maxSlot, activeDrag.fromIndex + deltaSlots))
    if (newIndex !== activeDrag.overIndex) {
      setDragState(curr => curr ? { ...curr, overIndex: newIndex } : null)
    }
  }, [dragActiveRef, setDragState])

  const handleRowTouchEnd = useCallback((item: RemoteSession, sectionId: string, isPinned: boolean) => {
    touchActiveRef.current = false
    const ctx = ctxRef.current
    const activeDrag = activeDragRef.current
    if (!dragActiveRef.current || !activeDrag || activeDrag.sessionId !== item.sessionId) return
    justDraggedRef.current = true
    setTimeout(() => { justDraggedRef.current = false }, 250)
    dragActiveRef.current = false
    setDragState(null)
    const { fromIndex, overIndex, accountKey: currentAccountKey } = activeDrag
    if (fromIndex === overIndex) {
      triggerLightHaptic()
      ctx.onOpenMenu(item)
      return
    }
    const section = ctx.sections.find(s => s.id === sectionId)
    if (!section) return
    const next = computeDragReorderedSessionIds({
      sessions: ctx.sessions,
      backend: ctx.backend,
      groupBy: ctx.groupBy,
      backendWorkspaces: ctx.backendWorkspaces,
      orderBy: ctx.orderBy,
      manualOrders: ctx.manualOrders,
      accountKey: currentAccountKey,
      section,
      draggedSessionId: item.sessionId,
      fromIndex,
      overIndex,
      isPinned,
      pinnedSet: ctx.pinnedSet,
      archivedSet: ctx.archivedSet,
    })
    if (next !== undefined) {
      ctx.updateManualOrders(currentAccountKey, next, ctx.orderBy === 'updated')
      triggerLightHaptic()
    }
  }, [dragActiveRef, setDragState])

  const handleRowTouchCancel = useCallback(() => {
    touchActiveRef.current = false
    dragActiveRef.current = false
    if (activeDragRef.current !== null) setDragState(null)
  }, [dragActiveRef, setDragState])

  const handleRowOpenMenu = useCallback((item: RemoteSession) => {
    touchActiveRef.current = false
    dragActiveRef.current = false
    if (activeDragRef.current !== null) setDragState(null)
    triggerLightHaptic()
    ctxRef.current.onOpenMenu(item)
  }, [dragActiveRef, setDragState])

  return {
    dragState,
    setDragState,
    justDraggedRef,
    handleRowLongPress,
    handleRowTouchStart,
    handleRowTouchMove,
    handleRowTouchEnd,
    handleRowTouchCancel,
    handleRowOpenMenu,
  }
}
