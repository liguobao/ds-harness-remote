import { useCallback, useRef, useState, type RefObject } from 'react'
import * as Haptics from 'expo-haptics'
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
  const [dragState, setDragState] = useState<DragState | null>(null)
  const touchStartY = useRef(0)
  const justDraggedRef = useRef(false)

  const ctxRef = useRef({
    dragState,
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
    dragState,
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
    if (ctxRef.current.searchQuery.trim() || sectionId.startsWith('recent:')) {
      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium).catch(() => undefined)
      ctxRef.current.onOpenMenu(item)
      return
    }
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium).catch(() => undefined)
    setDragState({
      sessionId: item.sessionId,
      sectionId,
      accountKey,
      fromIndex: index,
      overIndex: index,
      isPinned,
    })
    dragActiveRef.current = true
  }, [dragActiveRef])

  const handleRowTouchStart = useCallback((pageY: number) => {
    touchStartY.current = pageY
  }, [])

  const handleRowTouchMove = useCallback((item: RemoteSession, sectionId: string, pageY: number) => {
    const ctx = ctxRef.current
    const activeDrag = ctx.dragState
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
  }, [dragActiveRef])

  const handleRowTouchEnd = useCallback((item: RemoteSession, sectionId: string, isPinned: boolean) => {
    const ctx = ctxRef.current
    const activeDrag = ctx.dragState
    if (dragActiveRef.current && activeDrag && activeDrag.sessionId === item.sessionId) {
      justDraggedRef.current = true
      setTimeout(() => { justDraggedRef.current = false }, 250)
      dragActiveRef.current = false
      setDragState(null)
      const { fromIndex, overIndex, accountKey: currentAccountKey } = activeDrag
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
        void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => undefined)
      }
    }
  }, [dragActiveRef])

  const handleRowTouchCancel = useCallback(() => {
    dragActiveRef.current = false
    if (ctxRef.current.dragState !== null) setDragState(null)
  }, [dragActiveRef])

  return {
    dragState,
    setDragState,
    justDraggedRef,
    handleRowLongPress,
    handleRowTouchStart,
    handleRowTouchMove,
    handleRowTouchEnd,
    handleRowTouchCancel,
  }
}
