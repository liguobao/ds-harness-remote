import { useCallback, useEffect, useRef } from 'react'

export interface UseBotSelectionSyncParams {
  propSelectedId?: string
  storeSelectedId?: string
  setSelectedId: (id?: string) => void
  onSelect: (id?: string) => void
}

export interface UseBotSelectionSyncResult {
  selectedId: string | undefined
  handleSelect: (id?: string) => void
}

export function useBotSelectionSync({
  propSelectedId,
  storeSelectedId,
  setSelectedId,
  onSelect,
}: UseBotSelectionSyncParams): UseBotSelectionSyncResult {
  const prevPropRef = useRef(propSelectedId)
  const prevStoreRef = useRef(storeSelectedId)
  const pendingStoreTargetRef = useRef<{ active: boolean; value: string | undefined }>({
    active: false,
    value: undefined,
  })
  const pendingPropAcksRef = useRef<Array<string | undefined>>([])
  const mountedSyncRef = useRef(false)

  const emitOnSelect = useCallback((nextId: string | undefined) => {
    const queue = pendingPropAcksRef.current
    if (queue.length === 0 || queue[queue.length - 1] !== nextId) {
      queue.push(nextId)
    }
    onSelect(nextId)
  }, [onSelect])

  useEffect(() => {
    if (!mountedSyncRef.current) {
      mountedSyncRef.current = true
      prevPropRef.current = propSelectedId
      prevStoreRef.current = storeSelectedId
      if (propSelectedId !== undefined && propSelectedId !== storeSelectedId) {
        pendingStoreTargetRef.current = { active: true, value: propSelectedId }
        setSelectedId(propSelectedId)
      } else if (propSelectedId === undefined && storeSelectedId !== undefined) {
        emitOnSelect(storeSelectedId)
      }
      return
    }
    const propChanged = propSelectedId !== prevPropRef.current
    const storeChanged = storeSelectedId !== prevStoreRef.current
    prevPropRef.current = propSelectedId
    prevStoreRef.current = storeSelectedId

    let externalPropChange = propChanged
    if (propChanged) {
      const ackIdx = pendingPropAcksRef.current.indexOf(propSelectedId)
      if (ackIdx !== -1) {
        pendingPropAcksRef.current.splice(0, ackIdx + 1)
        externalPropChange = false
      } else {
        pendingPropAcksRef.current.length = 0
      }
    }

    if (pendingStoreTargetRef.current.active) {
      if (storeSelectedId === pendingStoreTargetRef.current.value) {
        pendingStoreTargetRef.current = { active: false, value: undefined }
        if (externalPropChange && propSelectedId !== undefined && propSelectedId !== storeSelectedId) {
          pendingStoreTargetRef.current = { active: true, value: propSelectedId }
          setSelectedId(propSelectedId)
        } else if (pendingPropAcksRef.current.length === 0 && storeSelectedId !== propSelectedId) {
          emitOnSelect(storeSelectedId)
        }
        return
      }
      if (!externalPropChange && !storeChanged) {
        setSelectedId(pendingStoreTargetRef.current.value)
        return
      }
      pendingStoreTargetRef.current = { active: false, value: undefined }
    }

    if (storeChanged) {
      if (storeSelectedId !== propSelectedId) {
        emitOnSelect(storeSelectedId)
      }
      return
    }
    if (externalPropChange && propSelectedId !== undefined && propSelectedId !== storeSelectedId) {
      pendingStoreTargetRef.current = { active: true, value: propSelectedId }
      setSelectedId(propSelectedId)
    } else if (!externalPropChange && propChanged && pendingPropAcksRef.current.length === 0 && storeSelectedId !== propSelectedId) {
      emitOnSelect(storeSelectedId)
    }
  }, [propSelectedId, storeSelectedId, setSelectedId, emitOnSelect])

  const isPendingPropAckInRender = propSelectedId !== prevPropRef.current
    && pendingPropAcksRef.current.includes(propSelectedId)
  const propChangedInRender = mountedSyncRef.current
    ? propSelectedId !== prevPropRef.current
      && !isPendingPropAckInRender
      && (storeSelectedId === prevStoreRef.current
        || (pendingStoreTargetRef.current.active && storeSelectedId === pendingStoreTargetRef.current.value))
    : propSelectedId !== undefined && propSelectedId !== storeSelectedId
  const selectedId = propChangedInRender && propSelectedId !== undefined
    ? propSelectedId
    : storeSelectedId

  const handleSelect = useCallback((id?: string) => {
    pendingStoreTargetRef.current = { active: false, value: undefined }
    setSelectedId(id)
    emitOnSelect(id)
  }, [setSelectedId, emitOnSelect])

  return { selectedId, handleSelect }
}
