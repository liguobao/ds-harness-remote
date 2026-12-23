import type { Translate } from '../client-locale.js'
import type { ClientReact } from '../client/types.js'
import { sessionCapabilities, uncertain, type AgentManager, type Tab, type Workspace } from './model.js'
import { keyOf, type Target } from './watch.js'
import { createCommandPalette, type CommandPaletteProps } from './ui/command-palette.js'
import { createComposer, type ComposerProps } from './ui/composer.js'
import { createHeader, type HeaderProps } from './ui/header.js'
import { createIcons } from './ui/icons.js'
import { createInteractions, type InteractionsProps } from './ui/interactions.js'
import { createModals, type ModalsProps } from './ui/modals.js'
import { createPopover } from './ui/popover.js'
import {
  clampDrawerWidth,
  clampSidebarWidth,
  DRAWER_WIDTH_DEFAULT,
  readBoolStorage,
  readDrawerWidth,
  readSendKeyMode,
  readSidebarWidth,
  SIDEBAR_COLLAPSED_KEY,
  SIDEBAR_WIDTH_DEFAULT,
  writeBoolStorage,
  writeDrawerWidth,
  writeSendKeyMode,
  writeSidebarWidth,
  type AddWorkspaceState,
  type CommandPaletteItem,
  type ConfirmDialog,
  type RenameModalState,
  type SendKeyMode,
} from './ui/shared.js'
import { createSidebar, type SidebarProps } from './ui/sidebar.js'
import { agentStylesCss } from './ui/styles.js'
import { createTabBar, type TabBarProps } from './ui/tab-bar.js'
import { createTimeline, type TimelineProps } from './ui/timeline.js'
import { createWorkspaceDrawer, type DrawerMode, type WorkspaceDrawerProps } from './ui/workspace-drawer.js'
import { createWorkspaceHome, type WorkspaceHomeProps } from './ui/workspace-home.js'

function isEditableElement(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null
  if (!el || typeof el.tagName !== 'string') return false
  const tag = el.tagName.toLowerCase()
  return tag === 'input' || tag === 'textarea' || tag === 'select' || el.isContentEditable
}

export function agentPage(React: ClientReact, t: Translate, remote: () => void) {
  const h = React.createElement
  const icons = createIcons(React)
  const PopoverMenu = createPopover(React, icons)
  const Sidebar = createSidebar(React, t, icons, PopoverMenu)
  const TabBar = createTabBar(React, t, icons)
  const Header = createHeader(React, t, icons, PopoverMenu)
  const Timeline = createTimeline(React, t, icons)
  const WorkspaceDrawer = createWorkspaceDrawer(React, t, icons)
  const Interactions = createInteractions(React, t, icons)
  const Composer = createComposer(React, t, icons, PopoverMenu)
  const WorkspaceHome = createWorkspaceHome(React, t, icons)
  const CommandPalette = createCommandPalette(React, t, icons)
  const Modals = createModals(React, t, icons, PopoverMenu)

  return function Page({ model: m }: { model: AgentManager }) {
    const version = React.useSyncExternalStore(m.subscribe, m.snapshot)
    const [mobileDrawer, setMobileDrawer] = React.useState(false)
    const [cmdKOpen, setCmdKOpen] = React.useState(false)
    const [confirm, setConfirm] = React.useState<ConfirmDialog | null>(null)
    const [copiedKey, setCopiedKey] = React.useState('')
    const [expandedHosts, setExpandedHosts] = React.useState<Set<string>>(() => new Set())
    const [expandedWorkspaces, setExpandedWorkspaces] = React.useState<Set<string>>(() => new Set())
    const [sidebarCollapsed, setSidebarCollapsed] = React.useState<boolean>(() => readBoolStorage(SIDEBAR_COLLAPSED_KEY))
    const [sidebarWidth, setSidebarWidth] = React.useState<number>(() => readSidebarWidth())
    const [sidebarResizing, setSidebarResizing] = React.useState(false)
    const [drawerWidth, setDrawerWidth] = React.useState<number>(() => readDrawerWidth())
    const [drawerResizing, setDrawerResizing] = React.useState(false)
    const [sendKeyMode, setSendKeyMode] = React.useState<SendKeyMode>(() => readSendKeyMode())
    const [addWs, setAddWs] = React.useState<AddWorkspaceState | null>(null)
    const [renameDlg, setRenameDlg] = React.useState<RenameModalState | null>(null)
    const [lightbox, setLightbox] = React.useState<{ tabKey: string; attachmentId: string; url: string; alt: string } | null>(null)
    const [actionErrors, setActionErrors] = React.useState<Record<string, string>>({})
    const [searchOpen, setSearchOpen] = React.useState(false)
    const [outlineOpen, setOutlineOpen] = React.useState(false)
    const [drawerMode, setDrawerMode] = React.useState<DrawerMode | null>(null)
    const baseTitleRef = React.useRef<string | null>(null)
    const bypassUnloadRef = React.useRef(false)
    const dirReqRef = React.useRef(0)
    const sidebarResizeCleanupRef = React.useRef<(() => void) | null>(null)
    const drawerResizeCleanupRef = React.useRef<(() => void) | null>(null)
    const composerTextareaRef = React.useRef<HTMLTextAreaElement | null>(null)
    const autoExpanded = React.useRef(false)

    const setTabActionError = React.useCallback((tabKey: string, msg?: string) => {
      setActionErrors(prev => {
        if (!msg) {
          if (!(tabKey in prev)) return prev
          const next = { ...prev }
          delete next[tabKey]
          return next
        }
        return { ...prev, [tabKey]: msg }
      })
    }, [])

    const loadDirIntoModal = React.useCallback((hostId: string, backend: string, path?: string, fillPath = false) => {
      const reqId = ++dirReqRef.current
      setAddWs(prev => prev && prev.hostId === hostId ? { ...prev, loading: true, error: undefined } : prev)
      void m.listDirectory(hostId, backend, path).then(listing => {
        if (dirReqRef.current !== reqId) return
        setAddWs(prev => prev && prev.hostId === hostId
          ? { ...prev, loading: false, listing, path: (fillPath || !prev.path) ? (listing.path || prev.path) : prev.path }
          : prev)
      }, () => {
        if (dirReqRef.current !== reqId) return
        setAddWs(prev => prev && prev.hostId === hostId ? { ...prev, loading: false, error: t('agentUnavailable') } : prev)
      })
    }, [m])

    const openAddWorkspace = (hostId: string, hostLabel: string) => {
      const catalog = m.catalogs.get(hostId)
      const known = Array.from(new Set((catalog?.workspaces ?? []).map(w => w.backend).filter(b => sessionCapabilities(b).createWorkspace)))
      const backends = known.length > 0 ? known : ['harness']
      const initialBackend = backends[0]!
      setAddWs({ hostId, hostLabel, backends, backend: initialBackend, path: '', title: '', loading: true, saving: false })
      loadDirIntoModal(hostId, initialBackend)
    }

    const active = m.tabs.get(m.selected ?? '')
    const activeSessionId = active?.target.sessionId
    const activeJob = active && activeSessionId ? m.watch.jobs.get(keyOf(active.target)) : undefined
    const activeStatus = activeJob?.offline
      ? 'unavailable'
      : activeJob?.status === 'unknown' ? active?.history?.status : activeJob?.status ?? active?.history?.status

    // Reset session-scoped overlays when switching to workspace home or closing tabs.
    React.useEffect(() => {
      if (!activeSessionId) {
        setSearchOpen(false)
        setOutlineOpen(false)
        setDrawerMode(null)
      }
    }, [activeSessionId])

    // P4-A: Update browser tab title with online attention/failed/unread count (no desktop notifications or sound).
    const attentionJobs = [...m.watch.jobs.values()]
    const titleAttentionCount = attentionJobs.filter(j => !j.offline && (
      j.status === 'needs_user_input'
      || j.status === 'failed'
      || m.unread.has(keyOf(j.target))
    )).length
    React.useEffect(() => {
      if (typeof document === 'undefined') return
      if (baseTitleRef.current === null) baseTitleRef.current = document.title
      const base = baseTitleRef.current
      document.title = titleAttentionCount > 0 ? `(${titleAttentionCount}) ${base}` : base
    }, [titleAttentionCount])
    React.useEffect(() => () => {
      if (typeof document !== 'undefined' && baseTitleRef.current !== null) {
        document.title = baseTitleRef.current
      }
    }, [])

    const tabHasUnsavedUploads = (tab: Tab) =>
      tab.uploads?.some(u => u.status === 'uploading' || u.status === 'ready' || u.status === 'unknown') ?? false
    // P4-A: Warn before page unload when any open tab holds unsent draft, active upload, or queued messages (in-memory only).
    const hasUnsavedWork = [...m.tabs.values()].some(tab =>
      tab.draft.trim().length > 0
      || tabHasUnsavedUploads(tab)
      || ((tab.localQueue?.length ?? 0) > 0),
    )
    React.useEffect(() => {
      if (!hasUnsavedWork || typeof window === 'undefined') return
      const onBeforeUnload = (e: BeforeUnloadEvent) => {
        if (bypassUnloadRef.current) return
        e.preventDefault()
        e.returnValue = ''
      }
      window.addEventListener('beforeunload', onBeforeUnload)
      return () => window.removeEventListener('beforeunload', onBeforeUnload)
    }, [hasUnsavedWork])

    React.useEffect(() => {
      if (!active || !activeSessionId) return
      if (!active.models && !active.modelsLoading && !active.modelsError) void m.loadModels(active)
      if (!active.controls && !active.controlsLoading && !active.controlsError) void m.loadControls(active)
      if (!active.commands && !active.commandsLoading && !active.commandsError) void m.loadCommands(active)
      if (activeStatus === 'needs_user_input' && !active.interactionsLoading && (!active.interactions || active.interactions.length === 0)) {
        void m.loadInteractions(active)
      }
    }, [m, active, activeSessionId, activeStatus])

    React.useEffect(() => {
      const update = () => m.setVisible(!document.hidden)
      update()
      document.addEventListener('visibilitychange', update)
      void m.discover()
      return () => {
        document.removeEventListener('visibilitychange', update)
        m.setVisible(false)
      }
    }, [m])

    React.useEffect(() => {
      if (autoExpanded.current || !m.hosts?.length) return
      const firstOnline = m.hosts.find(row => row.online)
      if (firstOnline) {
        autoExpanded.current = true
        setExpandedHosts(new Set([firstOnline.hostId]))
        void m.expand(firstOnline.hostId)
      }
    }, [m, m.hosts, version])

    React.useEffect(() => {
      return () => {
        sidebarResizeCleanupRef.current?.()
        sidebarResizeCleanupRef.current = null
        drawerResizeCleanupRef.current?.()
        drawerResizeCleanupRef.current = null
      }
    }, [])

    const toggleSidebar = React.useCallback(() => {
      setSidebarCollapsed(prev => {
        const next = !prev
        writeBoolStorage(SIDEBAR_COLLAPSED_KEY, next)
        return next
      })
    }, [])

    const collapseSidebar = React.useCallback(() => {
      setSidebarCollapsed(true)
      writeBoolStorage(SIDEBAR_COLLAPSED_KEY, true)
    }, [])

    const expandSidebar = React.useCallback(() => {
      setSidebarCollapsed(false)
      writeBoolStorage(SIDEBAR_COLLAPSED_KEY, false)
    }, [])

    const toggleSendKeyMode = React.useCallback(() => {
      setSendKeyMode(prev => {
        const next: SendKeyMode = prev === 'enter' ? 'mod-enter' : 'enter'
        writeSendKeyMode(next)
        return next
      })
    }, [])

    const openTarget = React.useCallback((target: Target, title: string) => {
      setMobileDrawer(false)
      m.open(target, title)
    }, [m])

    // Global keyboard shortcuts: Cmd/Ctrl+K (palette), Cmd/Ctrl+Shift+F (in-thread search), Cmd/Ctrl+B (sidebar), Cmd/Ctrl+N (new thread), Alt+←/→ (tabs), Alt+W (close tab), Esc (dismiss)
    React.useEffect(() => {
      const onKey = (event: KeyboardEvent) => {
        if (event.isComposing) return
        const mod = (event.metaKey || event.ctrlKey) && !event.shiftKey && !event.altKey
        const modShift = (event.metaKey || event.ctrlKey) && event.shiftKey && !event.altKey
        const keyLower = event.key.toLowerCase()
        if (mod && keyLower === 'k') {
          event.preventDefault()
          setCmdKOpen(prev => !prev)
          return
        }
        if (modShift && keyLower === 'f') {
          const cur = m.tabs.get(m.selected ?? '')
          if (cur?.target.sessionId) {
            event.preventDefault()
            setOutlineOpen(false)
            setSearchOpen(true)
          }
          return
        }
        if (event.altKey && !event.metaKey && !event.ctrlKey && !isEditableElement(event.target)) {
          if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
            const keys = [...m.tabs.keys()]
            if (keys.length > 1) {
              event.preventDefault()
              const idx = keys.indexOf(m.selected ?? '')
              const step = event.key === 'ArrowRight' ? 1 : -1
              const nextKey = keys[(idx + step + keys.length) % keys.length]!
              const nextTab = m.tabs.get(nextKey)
              if (nextTab) openTarget(nextTab.target, nextTab.title)
            }
            return
          }
          if (!event.shiftKey && event.code === 'KeyW') {
            const cur = m.tabs.get(m.selected ?? '')
            if (cur && !cur.busy && !uncertain(cur.receipt)) {
              event.preventDefault()
              m.closeTab(cur)
            }
            return
          }
        }
        if (mod && keyLower === 'b' && !isEditableElement(event.target)) {
          event.preventDefault()
          toggleSidebar()
          return
        }
        if (mod && keyLower === 'n' && !isEditableElement(event.target)) {
          const cur = m.tabs.get(m.selected ?? '')
          if (cur) {
            event.preventDefault()
            openTarget({ hostId: cur.target.hostId, backend: cur.target.backend, workspaceId: cur.target.workspaceId }, t('agentNew'))
            requestAnimationFrame(() => composerTextareaRef.current?.focus())
          }
          return
        }
        if (event.key === 'Escape') {
          if (lightbox) { event.preventDefault(); event.stopPropagation(); setLightbox(null) }
          else if (confirm) { event.preventDefault(); event.stopPropagation(); setConfirm(null) }
          else if (cmdKOpen) { event.preventDefault(); event.stopPropagation(); setCmdKOpen(false) }
          else if (renameDlg && !renameDlg.busy) { event.preventDefault(); event.stopPropagation(); setRenameDlg(null) }
          else if (addWs && !addWs.saving) { event.preventDefault(); event.stopPropagation(); setAddWs(null) }
          else if (searchOpen) { event.preventDefault(); event.stopPropagation(); setSearchOpen(false) }
          else if (outlineOpen) { event.preventDefault(); event.stopPropagation(); setOutlineOpen(false) }
          else if (drawerMode) { event.preventDefault(); event.stopPropagation(); setDrawerMode(null) }
          else if (mobileDrawer) { event.preventDefault(); event.stopPropagation(); setMobileDrawer(false) }
        }
      }
      document.addEventListener('keydown', onKey)
      return () => document.removeEventListener('keydown', onKey)
    }, [m, lightbox, confirm, cmdKOpen, renameDlg, addWs, searchOpen, outlineOpen, drawerMode, mobileDrawer, toggleSidebar, openTarget])

    React.useEffect(() => {
      if (confirm?.tabKey && !m.tabs.has(confirm.tabKey)) setConfirm(null)
      if (lightbox && m.tabs.get(lightbox.tabKey)?.imageUrls?.get(lightbox.attachmentId)?.url !== lightbox.url) {
        setLightbox(null)
      }
    }, [confirm, lightbox, m, version])

    const hostLabel = (id: string) => m.hosts?.find(row => row.hostId === id)?.name || id
    const workspaceLabel = (target: Target) => {
      const { hostId, backend, workspaceId } = target
      return m.favorites.get(keyOf({ hostId, backend, workspaceId }))?.alias
        ?? m.catalogs.get(hostId)?.workspaces.find(w => w.backend === backend && w.workspaceId === workspaceId)?.title ?? workspaceId
    }

    const wrapConfirm = (dialog: ConfirmDialog) => {
      const inner = dialog.onConfirm
      setConfirm({
        ...dialog,
        onConfirm: () => {
          setConfirm(null)
          inner()
        },
      })
    }

    const toggleHost = (hostId: string, open: boolean) => {
      setExpandedHosts(prev => {
        const next = new Set(prev)
        if (open) next.add(hostId)
        else next.delete(hostId)
        return next
      })
      const host = m.hosts?.find(row => row.hostId === hostId)
      if (open && host?.online) void m.expand(hostId)
    }

    const toggleWorkspace = (ws: Workspace) => {
      const wsKey = keyOf(ws)
      const willOpen = !expandedWorkspaces.has(wsKey)
      setExpandedWorkspaces(prev => {
        const next = new Set(prev)
        if (willOpen) next.add(wsKey)
        else next.delete(wsKey)
        return next
      })
      if (willOpen && !m.lists.has(wsKey) && !m.loading.has(wsKey)) {
        void m.list(ws)
      }
    }

    const startSidebarResize = (event: MouseEvent) => {
      event.preventDefault()
      sidebarResizeCleanupRef.current?.()
      const startX = event.clientX
      const startW = sidebarWidth
      let latestW = startW
      setSidebarResizing(true)
      const onMove = (moveEvent: MouseEvent) => {
        latestW = clampSidebarWidth(startW + (moveEvent.clientX - startX))
        setSidebarWidth(latestW)
      }
      const cleanup = () => {
        document.removeEventListener('mousemove', onMove)
        document.removeEventListener('mouseup', onUp)
        window.removeEventListener('blur', onUp)
        if (sidebarResizeCleanupRef.current === cleanup) sidebarResizeCleanupRef.current = null
      }
      const onUp = () => {
        cleanup()
        setSidebarResizing(false)
        writeSidebarWidth(latestW)
      }
      sidebarResizeCleanupRef.current = cleanup
      document.addEventListener('mousemove', onMove)
      document.addEventListener('mouseup', onUp)
      window.addEventListener('blur', onUp)
    }

    const resetSidebarResize = () => {
      setSidebarWidth(SIDEBAR_WIDTH_DEFAULT)
      writeSidebarWidth(SIDEBAR_WIDTH_DEFAULT)
    }

    const startDrawerResize = (event: MouseEvent) => {
      event.preventDefault()
      drawerResizeCleanupRef.current?.()
      const startX = event.clientX
      const renderedW = (event.currentTarget as HTMLElement | null)?.parentElement?.getBoundingClientRect().width
      const startW = renderedW && renderedW > 0 ? renderedW : drawerWidth
      let latestW = startW
      setDrawerResizing(true)
      const onMove = (moveEvent: MouseEvent) => {
        // Left-edge handle: dragging left (smaller clientX) widens the right drawer.
        latestW = clampDrawerWidth(startW + (startX - moveEvent.clientX))
        setDrawerWidth(latestW)
      }
      const cleanup = () => {
        document.removeEventListener('mousemove', onMove)
        document.removeEventListener('mouseup', onUp)
        window.removeEventListener('blur', onUp)
        if (drawerResizeCleanupRef.current === cleanup) drawerResizeCleanupRef.current = null
      }
      const onUp = () => {
        cleanup()
        setDrawerResizing(false)
        writeDrawerWidth(latestW)
      }
      drawerResizeCleanupRef.current = cleanup
      document.addEventListener('mousemove', onMove)
      document.addEventListener('mouseup', onUp)
      window.addEventListener('blur', onUp)
    }

    const resetDrawerResize = () => {
      setDrawerWidth(DRAWER_WIDTH_DEFAULT)
      writeDrawerWidth(DRAWER_WIDTH_DEFAULT)
    }

    const copyText = (id: string, value: string) => {
      void navigator.clipboard?.writeText(value).then(() => {
        setCopiedKey(id)
        setTimeout(() => setCopiedKey(cur => cur === id ? '' : cur), 1400)
      }).catch(() => undefined)
    }

    const requestNativeOpen = (target: Target, meta: string, isNeeds: boolean) => {
      const unsaved = [...m.tabs.values()].some(item =>
        item.draft.trim().length > 0
        || tabHasUnsavedUploads(item)
        || (item.localQueue?.length ?? 0) > 0
        || uncertain(item.receipt),
      )
      const baseBody = t('agentJumpNativeConfirm')
      const body = unsaved ? `${baseBody}\n\n${t('agentLeave')}` : baseBody
      const targetKey = keyOf(target)
      wrapConfirm({
        kind: 'native',
        title: t(isNeeds ? 'agentHandle' : 'agentOpen'),
        meta,
        body,
        confirmLabel: t('agentConfirmRun'),
        tone: unsaved ? 'warning' : 'primary',
        tabKey: m.tabs.has(targetKey) ? targetKey : undefined,
        onConfirm: () => {
          bypassUnloadRef.current = true
          void m.native(target).then(reloaded => {
            if (!reloaded) bypassUnloadRef.current = false
          }, () => { bypassUnloadRef.current = false })
        },
      })
    }

    const requestArchiveSession = (
      target: { hostId: string; backend: string; workspaceId: string; sessionId: string },
      title: string,
      meta: string,
    ) => {
      const targetKey = keyOf(target)
      const errKey = m.tabs.has(targetKey) ? targetKey : (m.selected ?? targetKey)
      wrapConfirm({
        kind: 'archiveSession',
        title: t('agentArchiveSession'),
        meta: meta || title,
        body: t('agentArchiveConfirm'),
        confirmLabel: t('agentArchiveSession'),
        tone: 'warning',
        tabKey: m.tabs.has(targetKey) ? targetKey : undefined,
        onConfirm: () => {
          setTabActionError(errKey)
          void m.archiveSession(target, true).then(ok => {
            if (!ok) setTabActionError(errKey, t('agentActionFailed'))
          }, () => setTabActionError(errKey, t('agentActionFailed')))
        },
      })
    }

    const requestInterrupt = (tab: typeof active, meta: string) => {
      if (!tab) return
      const key = keyOf(tab.target)
      wrapConfirm({
        kind: 'interrupt',
        title: t('agentInterrupt'),
        meta,
        body: t('agentWarn'),
        confirmLabel: t('agentInterrupt'),
        tone: 'danger',
        tabKey: key,
        onConfirm: () => void m.dispatch(tab, true),
      })
    }

    const buildPaletteItems = (): CommandPaletteItem[] => {
      const items: CommandPaletteItem[] = []
      const seenKeys = new Set<string>()
      for (const job of m.watch.jobs.values()) {
        const key = keyOf(job.target)
        seenKeys.add(key)
        const isActive = !job.offline && (
          job.status === 'needs_user_input' || job.status === 'failed' || job.status === 'running' || m.unread.has(key)
        )
        const title = m.tabs.get(key)?.title
          || m.lists.get(keyOf({ hostId: job.target.hostId, backend: job.target.backend, workspaceId: job.target.workspaceId }))
            ?.sessions.find(r => r.sessionId === job.target.sessionId)?.title
          || job.target.sessionId
        items.push({
          id: `job:${key}`,
          group: isActive ? 'attention' : 'sessions',
          title,
          subtitle: `${hostLabel(job.target.hostId)} · ${job.target.backend}`,
          keywords: `${workspaceLabel(job.target)} ${job.target.sessionId}`,
          state: job.offline ? 'unavailable' : job.status,
          onSelect: () => openTarget(job.target, title),
        })
      }
      for (const fav of m.favorites.values()) {
        const key = keyOf(fav.target)
        items.push({
          id: `fav:${key}`,
          group: 'favorites',
          title: fav.alias,
          subtitle: `${hostLabel(fav.target.hostId)} · ${fav.target.backend}`,
          keywords: `${fav.target.workspaceId} favorite`,
          onSelect: () => openTarget(fav.target, t('agentNew')),
        })
      }
      for (const [tabKey, tab] of m.tabs) {
        if (!tab.target.sessionId || seenKeys.has(tabKey)) continue
        seenKeys.add(tabKey)
        items.push({
          id: `tab:${tabKey}`,
          group: 'sessions',
          title: tab.title,
          subtitle: `${hostLabel(tab.target.hostId)} · ${tab.target.backend}`,
          keywords: `${workspaceLabel(tab.target)} ${tab.target.sessionId}`,
          state: tab.history?.status,
          onSelect: () => openTarget(tab.target, tab.title),
        })
      }
      for (const [wsKey, list] of m.lists) {
        const sample = m.catalogs.values()
        let ws: Workspace | undefined
        for (const cat of sample) {
          const hit = cat.workspaces.find(w => keyOf(w) === wsKey)
          if (hit) { ws = hit; break }
        }
        if (!ws) continue
        for (const row of list.sessions) {
          const tTarget = { ...ws, sessionId: row.sessionId }
          const k = keyOf(tTarget)
          if (seenKeys.has(k)) continue
          seenKeys.add(k)
          const title = row.title || row.sessionId
          items.push({
            id: `list:${k}`,
            group: 'sessions',
            title,
            subtitle: `${hostLabel(ws.hostId)} · ${ws.backend}`,
            keywords: `${workspaceLabel(ws)} ${row.sessionId}`,
            state: row.running ? 'running' : 'idle',
            onSelect: () => openTarget(tTarget, title),
          })
        }
      }
      for (const catalog of m.catalogs.values()) {
        for (const ws of catalog.workspaces) {
          const wsKey = keyOf(ws)
          items.push({
            id: `ws:${wsKey}`,
            group: 'workspaces',
            title: workspaceLabel(ws),
            subtitle: `${hostLabel(ws.hostId)} · ${ws.backend}`,
            keywords: `${ws.workspaceId} workspace`,
            onSelect: () => openTarget(ws, t('agentNew')),
          })
        }
      }
      if (active) {
        items.push({
          id: 'cmd:new',
          group: 'commands',
          title: t('agentCmdKNewSession'),
          subtitle: workspaceLabel(active.target),
          shortcut: '⌘N',
          keywords: 'new session thread',
          onSelect: () => {
            openTarget({ hostId: active.target.hostId, backend: active.target.backend, workspaceId: active.target.workspaceId }, t('agentNew'))
            requestAnimationFrame(() => composerTextareaRef.current?.focus())
          },
        })
      }
      if (active?.target.sessionId && active.target.backend === 'harness') {
        const key = keyOf(active.target)
        const frozen = active.busy || uncertain(active.receipt) || m.loading.has('native')
        const compactBlocked = active.compaction !== undefined
          && (active.compaction.status === 'submitting' || active.compaction.status === 'accepted'
            || active.compaction.status === 'running' || active.compaction.status === 'unconfirmed')
        if (!frozen && !compactBlocked) {
          items.push({
            id: 'cmd:compact',
            group: 'commands',
            title: t('agentCmdKCompact'),
            keywords: 'compact summarize context',
            onSelect: () => wrapConfirm({
              kind: 'compact',
              title: t('agentCompactConfirmTitle'),
              meta: activeFullMeta,
              body: t('agentCompactConfirmBody'),
              confirmLabel: '/compact',
              tone: 'primary',
              tabKey: key,
              onConfirm: () => void m.compact(active),
            }),
          })
        }
      }
      if (active?.target.sessionId && !m.writing && !m.loading.has('native')) {
        items.push({
          id: 'cmd:native',
          group: 'commands',
          title: t('agentCmdKOpenNative'),
          keywords: 'native reload',
          onSelect: () => requestNativeOpen(active.target, activeFullMeta, activeStatus === 'needs_user_input'),
        })
      }
      items.push(
        {
          id: 'cmd:refresh',
          group: 'commands',
          title: t('agentCmdKRefreshAll'),
          keywords: 'refresh reload hosts',
          onSelect: () => void m.refreshAll(expandedHosts),
        },
        {
          id: 'cmd:sidebar',
          group: 'commands',
          title: t('agentCmdKToggleSidebar'),
          shortcut: '⌘B',
          keywords: 'sidebar collapse expand',
          onSelect: toggleSidebar,
        },
        {
          id: 'cmd:sendkey',
          group: 'commands',
          title: `${t('agentCmdKToggleSendKey')} (${sendKeyMode === 'enter' ? 'Enter' : '⌘/Ctrl+Enter'})`,
          keywords: 'shortcut enter send key',
          onSelect: toggleSendKeyMode,
        },
        {
          id: 'cmd:remote',
          group: 'commands',
          title: t('agentCmdKOpenRemote'),
          keywords: 'settings login pair remote',
          onSelect: remote,
        },
      )
      return items
    }

    const requiresNativeCua = !!active?.interactions?.some(item => item.requiresNative)
    const allJobs = [...m.watch.jobs.values()]
    const firstPriorityJob = allJobs.find(j => !j.offline && j.status === 'needs_user_input') ?? allJobs[0]
    const hasUrgentJob = !!firstPriorityJob && firstPriorityJob.status === 'needs_user_input' && !firstPriorityJob.offline
    const activeHostLabel = active ? hostLabel(active.target.hostId) : ''
    const activeWsLabel = active ? workspaceLabel(active.target) : ''
    const activeFullMeta = active
      ? [`${activeHostLabel} · ${active.target.backend} · ${activeWsLabel}`, active.target.sessionId ? active.title : t('agentNew'), active.target.hostId, active.target.workspaceId, active.target.sessionId].filter(Boolean).join('\n')
      : ''

    const quoteIntoComposer = (rawText: string) => {
      if (!active) return
      const fullTrimmed = rawText.trim()
      if (!fullTrimmed) return
      const truncatedChars = fullTrimmed.length > 1200
      const trimmed = fullTrimmed.slice(0, 1200)
      const splitLines = trimmed.split('\n')
      const lines = splitLines.slice(0, 12).map(l => `> ${l}`).join('\n')
      const suffix = (truncatedChars || splitLines.length > 12) ? '\n> …' : ''
      const block = `${lines}${suffix}\n\n`
      active.draft = active.draft.trim() ? `${active.draft.trimEnd()}\n\n${block}` : block
      m.emit()
      requestAnimationFrame(() => composerTextareaRef.current?.focus())
    }

    const quotePathIntoComposer = (path: string) => {
      if (!active) return
      const token = /\s/.test(path) ? `@"${path}" ` : `@${path} `
      active.draft = active.draft ? (/\s$/.test(active.draft) ? `${active.draft}${token}` : `${active.draft} ${token}`) : token
      m.emit()
      requestAnimationFrame(() => composerTextareaRef.current?.focus())
    }

    const mainBody = !active
      ? h('div', { className: 'agEmptyStage' },
        h('div', { className: 'agEmptyEmblem' }, icons.terminal(26)),
        h('h2', null, t('agents')),
        h('p', null, t('agentSelect')),
        allJobs.length > 0 ? h('p', { style: { fontSize: 11.5, color: 'var(--ag-dim)' } }, t('agentRestore')) : null,
        h('div', { className: 'agEmptyActions' },
          h('button', { type: 'button', className: hasUrgentJob ? 'agBtn' : 'agBtn isPrimary', onClick: () => setCmdKOpen(true) }, icons.search(13), t('agentCmdKTrigger'), h('kbd', { className: 'agKbd' }, '⌘K')),
          h('button', { type: 'button', className: 'agBtn', onClick: () => void m.refreshAll(expandedHosts) }, icons.refresh(13), t('refreshRemoteShort')),
          h('button', { type: 'button', className: 'agBtn', onClick: remote }, icons.settings(13), t('agentRemoteShort')),
          firstPriorityJob ? h('button', {
            type: 'button',
            className: hasUrgentJob ? 'agBtn isPrimary' : 'agBtn',
            onClick: () => openTarget(firstPriorityJob.target, m.tabs.get(keyOf(firstPriorityJob.target))?.title ?? firstPriorityJob.target.sessionId),
          }, hasUrgentJob ? t('agentHandle') : t('agentInbox')) : null))
      : !active.target.sessionId
        ? h(WorkspaceHome, {
          key: keyOf(active.target),
          ...({
            model: m,
            tab: active,
            hostLabel: activeHostLabel,
            workspaceLabel: activeWsLabel,
            heroComposer: h(Composer, {
              model: m,
              tab: active,
              status: activeStatus,
              hostLabel: activeHostLabel,
              workspaceLabel: activeWsLabel,
              sendKeyMode,
              isHero: true,
              onRequestConfirm: wrapConfirm,
              onRequestInterrupt: meta => requestInterrupt(active, meta),
              textareaRef: composerTextareaRef,
            } satisfies ComposerProps),
            onOpenSession: openTarget,
            onRequestRename: (target, currentTitle) => setRenameDlg({ ...target, title: currentTitle, busy: false }),
            onRequestArchive: (target, title) => requestArchiveSession(target, title, `${hostLabel(target.hostId)} / ${target.backend} / ${title}`),
            actionError: actionErrors[keyOf(active.target)],
            onActionError: msg => setTabActionError(keyOf(active.target), msg),
          } satisfies WorkspaceHomeProps),
        })
        : h('div', {
          className: 'agBodySplit' + (drawerMode ? ' hasDrawer' : '') + (drawerResizing ? ' isDrawerResizing' : ''),
          style: drawerMode ? ({ '--drawer-w': `${drawerWidth}px` } as Record<string, string>) : undefined,
        },
          h('div', { className: 'agBodyMain' },
            h(Timeline, {
              model: m,
              tab: active,
              status: activeStatus,
              copiedKey,
              actionError: actionErrors[keyOf(active.target)],
              searchOpen,
              outlineOpen,
              onCloseSearch: () => setSearchOpen(false),
              onCloseOutline: () => setOutlineOpen(false),
              onQuote: quoteIntoComposer,
              onForkAt: seq => {
                const sessId = active.target.sessionId
                if (!sessId) return
                const originKey = keyOf(active.target)
                setTabActionError(originKey, undefined)
                void m.forkSession({
                  hostId: active.target.hostId,
                  backend: active.target.backend,
                  workspaceId: active.target.workspaceId,
                  sessionId: sessId,
                }, seq).then(next => {
                  if (!next) setTabActionError(originKey, t('agentActionFailed'))
                }, () => setTabActionError(originKey, t('agentActionFailed')))
              },
              onCopy: copyText,
              onOpenLightbox: setLightbox,
            } satisfies TimelineProps),
            h(Composer, {
              model: m,
              tab: active,
              status: activeStatus,
              hostLabel: activeHostLabel,
              workspaceLabel: activeWsLabel,
              sendKeyMode,
              dockCards: h(Interactions, {
                model: m,
                tab: active,
                fullMeta: activeFullMeta,
                onRequestNative: (meta, isNeeds) => requestNativeOpen(active.target, meta, isNeeds),
                onRequestConfirm: wrapConfirm,
              } satisfies InteractionsProps),
              onRequestConfirm: wrapConfirm,
              onRequestInterrupt: meta => requestInterrupt(active, meta),
              textareaRef: composerTextareaRef,
            } satisfies ComposerProps)),
          drawerMode ? h(WorkspaceDrawer, {
            key: keyOf(active.target),
            ...({
              model: m,
              tab: active,
              mode: drawerMode,
              copiedKey,
              onChangeMode: setDrawerMode,
              onClose: () => setDrawerMode(null),
              onCopy: copyText,
              onQuotePath: quotePathIntoComposer,
              onStartResize: startDrawerResize,
              onResetResize: resetDrawerResize,
            } satisfies WorkspaceDrawerProps),
          }) : null)

    return h('div', { className: 'dshAgents' },
      h('style', null, agentStylesCss),
      h('div', {
        className: 'agShell' + (sidebarCollapsed ? ' isSidebarCollapsed' : '') + (sidebarResizing ? ' isResizing' : ''),
        style: { '--sidebar-w': `${sidebarWidth}px` } as Record<string, string>,
      },
      mobileDrawer ? h('div', { className: 'agDrawerScrim', onClick: () => setMobileDrawer(false) }) : null,
      h(Sidebar, {
        model: m,
        collapsed: sidebarCollapsed,
        mobileDrawerOpen: mobileDrawer,
        expandedHosts,
        expandedWorkspaces,
        onToggleHost: toggleHost,
        onToggleWorkspace: toggleWorkspace,
        onOpenTarget: openTarget,
        onOpenCmdK: () => setCmdKOpen(true),
        onCollapse: collapseSidebar,
        onExpand: expandSidebar,
        onStartResize: startSidebarResize,
        onResetResize: resetSidebarResize,
        onOpenAddWorkspace: openAddWorkspace,
        onRequestRename: (target, currentTitle) => setRenameDlg({ ...target, title: currentTitle, busy: false }),
        onRequestArchive: (target, title) => requestArchiveSession(target, title, `${hostLabel(target.hostId)} / ${target.backend} / ${title}`),
        actionErrors,
        onActionError: (targetKey, msg) => setTabActionError(targetKey, msg),
        onRemoteSettings: remote,
        hostLabel,
        workspaceLabel,
      } satisfies SidebarProps),
      h('main', { className: 'agMain' },
        h(TabBar, {
          model: m,
          hostLabel,
          workspaceLabel,
        } satisfies TabBarProps),
        h(Header, {
          model: m,
          tab: active,
          status: activeStatus,
          hostLabel: activeHostLabel,
          workspaceLabel: activeWsLabel,
          requiresNativeCua,
          sidebarCollapsed,
          searchOpen,
          outlineOpen,
          drawerMode,
          onToggleSearch: () => {
            setOutlineOpen(false)
            setSearchOpen(prev => !prev)
          },
          onToggleOutline: () => {
            setSearchOpen(false)
            setOutlineOpen(prev => !prev)
          },
          onToggleDrawer: mode => setDrawerMode(prev => prev === mode ? null : mode),
          onExpandSidebar: expandSidebar,
          onOpenMobileDrawer: () => setMobileDrawer(true),
          onOpenWorkspaceHome: () => {
            if (!active) return
            openTarget({ hostId: active.target.hostId, backend: active.target.backend, workspaceId: active.target.workspaceId }, t('agentNew'))
          },
          onCloseTab: () => {
            if (active && !active.busy && !uncertain(active.receipt)) m.closeTab(active)
          },
          onCopy: copyText,
          onRequestNative: (meta, isNeeds) => { if (active) requestNativeOpen(active.target, meta, isNeeds) },
          onRequestInterrupt: meta => requestInterrupt(active, meta),
          onRequestArchive: meta => {
            if (!active?.target.sessionId) return
            requestArchiveSession(
              { hostId: active.target.hostId, backend: active.target.backend, workspaceId: active.target.workspaceId, sessionId: active.target.sessionId },
              active.title,
              meta,
            )
          },
          onRequestDeleteWorkspace: meta => {
            if (!active) return
            const key = keyOf(active.target)
            wrapConfirm({
              kind: 'deleteWorkspace',
              title: t('agentDeleteWorkspace'),
              meta,
              body: t('agentDeleteWorkspaceConfirm'),
              confirmLabel: t('agentDeleteWorkspace'),
              tone: 'danger',
              tabKey: key,
              onConfirm: () => {
                setTabActionError(key)
                void m.deleteWorkspace(active.target).then(ok => {
                  if (!ok) setTabActionError(key, t('agentActionFailed'))
                }, () => setTabActionError(key, t('agentActionFailed')))
              },
            })
          },
          onRenameError: (originKey, msg) => setTabActionError(originKey, msg),
        } satisfies HeaderProps),
        mainBody)),
      h(CommandPalette, {
        open: cmdKOpen,
        items: cmdKOpen ? buildPaletteItems() : [],
        onClose: () => setCmdKOpen(false),
      } satisfies CommandPaletteProps),
      h(Modals, {
        model: m,
        confirm,
        onCloseConfirm: () => setConfirm(null),
        addWs,
        onUpdateAddWs: updater => setAddWs(updater),
        onLoadDir: loadDirIntoModal,
        onOpenCreatedWorkspace: (ws, title) => openTarget(ws, title),
        renameDlg,
        onUpdateRename: updater => setRenameDlg(updater),
        lightbox,
        onCloseLightbox: () => setLightbox(null),
      } satisfies ModalsProps))
  }
}
