import { useCallback, useEffect, useRef, useState, type RefObject } from 'react'
import { Animated, Easing, Platform, type View } from 'react-native'
import type { RemoteSession, WorkspaceView } from '../../types'
import { easingCurve, motionTokens, resolveMotion } from '../../ui/motion'
import { createModalActionQueue } from '../chat/modal-action-queue'
import { POPOVER_OFFSET, POPOVER_RIGHT_INSET, type RenameTarget } from './types'

export interface UseDrawerOverlaysParams {
  searchScope: string
  connected: boolean
  reduceMotion: boolean
  containerRef: RefObject<View | null>
  toolbarRef: RefObject<View | null>
  onBackFromApp?: () => void
  backOverlayRef: RefObject<(() => boolean) | undefined>
}

export function useDrawerOverlays({
  searchScope,
  connected,
  reduceMotion,
  containerRef,
  toolbarRef,
  backOverlayRef,
  onBackFromApp,
}: UseDrawerOverlaysParams) {
  const [createWorkspaceOpen, setCreateWorkspaceOpen] = useState(false)
  const [createWorkspaceEverOpened, setCreateWorkspaceEverOpened] = useState(false)
  const [workspaceActionTarget, setWorkspaceActionTarget] = useState<WorkspaceView | undefined>(undefined)
  const [workspaceActionsEverOpened, setWorkspaceActionsEverOpened] = useState(false)
  const [renameWorkspaceTarget, setRenameWorkspaceTarget] = useState<WorkspaceView | undefined>(undefined)
  const [renameWorkspaceEverOpened, setRenameWorkspaceEverOpened] = useState(false)
  const [botSearchQuery, setBotSearchQuery] = useState('')
  const [menuSession, setMenuSession] = useState<RemoteSession | null>(null)
  const menuActions = useRef(createModalActionQueue(Platform.OS === 'ios')).current
  useEffect(() => () => menuActions.cancel(), [menuActions])
  const [renameTarget, setRenameTarget] = useState<RenameTarget | null>(null)
  const [renameDraft, setRenameDraft] = useState('')
  const [renameError, setRenameError] = useState<string | null>(null)
  const [renaming, setRenaming] = useState(false)
  const [toastMessage, setToastMessage] = useState<string | null>(null)
  const [harnessPickerOpen, setHarnessPickerOpen] = useState(false)
  const harnessPickerActions = useRef(createModalActionQueue(true)).current
  useEffect(() => () => harnessPickerActions.cancel(), [harnessPickerActions])
  const [harnessPickerEverOpened, setHarnessPickerEverOpened] = useState(false)
  const [showSearch, setShowSearch] = useState(false)
  const [search, setSearch] = useState<{ scope: string; text: string }>()
  const searchQuery = search?.scope === searchScope ? search.text : ''
  const setSearchQuery = useCallback((text: string) => {
    setSearch(text ? { scope: searchScope, text } : undefined)
  }, [searchScope])
  const [searchMounted, setSearchMounted] = useState(false)
  const searchMotion = useRef(new Animated.Value(0)).current
  const [showConfigModal, setShowConfigModal] = useState(false)
  const configMotion = useRef(new Animated.Value(0)).current
  const [appMenuOpen, setAppMenuOpen] = useState(false)
  const [popoverTop, setPopoverTop] = useState<number>(200)
  const [popoverRight, setPopoverRight] = useState<number>(POPOVER_RIGHT_INSET)

  useEffect(() => {
    setRenameDraft(renameTarget ? renameTarget.currentTitle : '')
    setRenameError(null)
    setRenaming(false)
  }, [renameTarget])

  useEffect(() => {
    if (!connected) {
      menuActions.cancel()
      harnessPickerActions.cancel()
      setMenuSession(null)
      setRenameTarget(null)
      setRenameError(null)
      setRenaming(false)
      setToastMessage(null)
    }
  }, [connected, menuActions, harnessPickerActions])

  useEffect(() => {
    if (!toastMessage) return
    const timer = setTimeout(() => setToastMessage(null), 2000)
    return () => clearTimeout(timer)
  }, [toastMessage])

  // 打开浮窗时测量工具栏位置，确保浮窗紧贴工具栏下方并对齐居中列右缘
  useEffect(() => {
    if (!showConfigModal) return
    const raf = requestAnimationFrame(() => {
      if (!containerRef.current || !toolbarRef.current) return
      containerRef.current.measureInWindow((cx, cy, cw) => {
        toolbarRef.current?.measureInWindow((tx, ty, tw, th) => {
          if (typeof cy !== 'number' || typeof ty !== 'number' || typeof th !== 'number') return
          setPopoverTop(ty - cy + th + POPOVER_OFFSET)
          if (typeof cx === 'number' && typeof cw === 'number' && typeof tx === 'number' && typeof tw === 'number') {
            setPopoverRight(Math.max(POPOVER_RIGHT_INSET, (cx + cw) - (tx + tw) + POPOVER_RIGHT_INSET))
          }
        })
      })
    })
    return () => cancelAnimationFrame(raf)
  }, [showConfigModal, containerRef, toolbarRef])

  const transientStateRef = useRef({
    menuSession,
    renameTarget,
    renameError,
    renaming,
    toastMessage,
    showConfigModal,
    harnessPickerOpen,
    appMenuOpen,
    showSearch,
    searchQuery,
    searchMounted,
    botSearchQuery,
    createWorkspaceOpen,
    workspaceActionTarget,
    renameWorkspaceTarget,
  })
  transientStateRef.current = {
    menuSession,
    renameTarget,
    renameError,
    renaming,
    toastMessage,
    showConfigModal,
    harnessPickerOpen,
    appMenuOpen,
    showSearch,
    searchQuery,
    searchMounted,
    botSearchQuery,
    createWorkspaceOpen,
    workspaceActionTarget,
    renameWorkspaceTarget,
  }

  const clearTransientOverlays = useCallback(() => {
    menuActions.cancel()
    harnessPickerActions.cancel()
    const state = transientStateRef.current
    if (state.menuSession !== null) setMenuSession(null)
    if (state.renameTarget !== null) setRenameTarget(null)
    if (state.renameError !== null) setRenameError(null)
    if (state.renaming) setRenaming(false)
    if (state.toastMessage !== null) setToastMessage(null)
  }, [menuActions, harnessPickerActions])

  const resetOverlays = useCallback(() => {
    clearTransientOverlays()
    const state = transientStateRef.current
    if (state.showConfigModal) setShowConfigModal(false)
    if (state.harnessPickerOpen) setHarnessPickerOpen(false)
    if (state.appMenuOpen) setAppMenuOpen(false)
    if (state.showSearch) setShowSearch(false)
    if (state.searchQuery !== '') setSearchQuery('')
    if (state.searchMounted) {
      setSearchMounted(false)
      searchMotion.setValue(0)
    } else if (state.showSearch) {
      searchMotion.setValue(0)
    }
    if (state.botSearchQuery !== '') setBotSearchQuery('')
    if (state.createWorkspaceOpen) setCreateWorkspaceOpen(false)
    if (state.workspaceActionTarget !== undefined) setWorkspaceActionTarget(undefined)
    if (state.renameWorkspaceTarget !== undefined) setRenameWorkspaceTarget(undefined)
  }, [clearTransientOverlays, searchMotion, setSearchQuery])

  backOverlayRef.current = () => {
    const state = transientStateRef.current
    if (state.showConfigModal) {
      setShowConfigModal(false)
      return true
    }
    if (state.showSearch) {
      setShowSearch(false)
      if (state.searchQuery !== '') setSearchQuery('')
      return true
    }
    if (state.botSearchQuery !== '') {
      setBotSearchQuery('')
      return true
    }
    // An app opened inside the drawer sits above the workspace list,
    // even when the drawer itself cannot be dismissed.
    if (onBackFromApp) {
      onBackFromApp()
      return true
    }
    return false
  }

  useEffect(() => () => {
    backOverlayRef.current = undefined
  }, [backOverlayRef])

  useEffect(() => {
    if (!showSearch && !transientStateRef.current.searchMounted) return
    if (showSearch) setSearchMounted(true)
    const animation = Animated.timing(searchMotion, {
      toValue: showSearch ? 1 : 0,
      duration: reduceMotion
        ? Math.min(motionTokens.duration.sheetExit, motionTokens.duration.reduced)
        : motionTokens.duration.sheetExit,
      easing: Easing.bezier(...easingCurve(showSearch ? 'expand' : 'retreat')),
      useNativeDriver: true,
    })
    animation.start(({ finished }) => {
      if (finished && !showSearch) setSearchMounted(false)
    })
    return () => animation.stop()
  }, [showSearch, searchMotion, reduceMotion])

  useEffect(() => {
    if (!showConfigModal) return
    configMotion.setValue(0)
    const animation = Animated.timing(configMotion, {
      toValue: 1,
      duration: resolveMotion('micro', reduceMotion).duration,
      easing: Easing.bezier(...easingCurve('expand')),
      useNativeDriver: true,
    })
    animation.start()
    return () => animation.stop()
  }, [showConfigModal, configMotion, reduceMotion])

  return {
    createWorkspaceOpen,
    setCreateWorkspaceOpen,
    createWorkspaceEverOpened,
    setCreateWorkspaceEverOpened,
    workspaceActionTarget,
    setWorkspaceActionTarget,
    workspaceActionsEverOpened,
    setWorkspaceActionsEverOpened,
    renameWorkspaceTarget,
    setRenameWorkspaceTarget,
    renameWorkspaceEverOpened,
    setRenameWorkspaceEverOpened,
    botSearchQuery,
    setBotSearchQuery,
    menuSession,
    setMenuSession,
    menuActions,
    renameTarget,
    setRenameTarget,
    renameDraft,
    setRenameDraft,
    renameError,
    setRenameError,
    renaming,
    setRenaming,
    toastMessage,
    setToastMessage,
    harnessPickerOpen,
    setHarnessPickerOpen,
    harnessPickerActions,
    harnessPickerEverOpened,
    setHarnessPickerEverOpened,
    showSearch,
    setShowSearch,
    searchQuery,
    setSearchQuery,
    searchMounted,
    searchMotion,
    showConfigModal,
    setShowConfigModal,
    configMotion,
    appMenuOpen,
    setAppMenuOpen,
    popoverTop,
    popoverRight,
    clearTransientOverlays,
    resetOverlays,
  }
}
