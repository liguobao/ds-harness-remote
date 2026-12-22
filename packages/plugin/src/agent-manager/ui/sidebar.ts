import type { Translate } from '../../client-locale.js'
import type { ClientReact } from '../../client/types.js'
import { sessionCapabilities, uncertain, type AgentManager, type Workspace } from '../model.js'
import { keyOf, type Observation, type Target } from '../watch.js'
import type { IconSet } from './icons.js'
import type { PopoverMenuOption, PopoverMenuProps } from './popover.js'
import {
  formatUpdatedAt,
  SIDEBAR_THREADS_INITIAL,
  SIDEBAR_THREADS_STEP,
  sortThreadsForSidebar,
  WORKSPACE_GROUP_INITIAL,
  WORKSPACE_GROUP_STEP,
} from './shared.js'

export type SidebarProps = {
  model: AgentManager
  collapsed: boolean
  mobileDrawerOpen: boolean
  expandedHosts: ReadonlySet<string>
  expandedWorkspaces: ReadonlySet<string>
  onToggleHost: (hostId: string, open: boolean) => void
  onToggleWorkspace: (ws: Workspace) => void
  onOpenTarget: (target: Target, title: string) => void
  onOpenCmdK: () => void
  onCollapse: () => void
  onExpand: () => void
  onStartResize: (event: MouseEvent) => void
  onResetResize: () => void
  onOpenAddWorkspace: (hostId: string, hostLabel: string) => void
  onRequestRename: (target: { hostId: string; backend: string; workspaceId: string; sessionId: string }, currentTitle: string) => void
  onRequestArchive: (target: { hostId: string; backend: string; workspaceId: string; sessionId: string }, title: string) => void
  actionErrors: Record<string, string>
  onActionError: (tabKey: string, message?: string) => void
  onRemoteSettings: () => void
  hostLabel: (hostId: string) => string
  workspaceLabel: (target: Target) => string
}

export function createSidebar(
  React: ClientReact,
  t: Translate,
  icons: IconSet,
  PopoverMenu: (props: PopoverMenuProps) => unknown,
) {
  const h = React.createElement

  return function Sidebar(props: SidebarProps) {
    const { model: m } = props
    const [wsGroupVisible, setWsGroupVisible] = React.useState<Record<string, number>>({})
    const [threadVisible, setThreadVisible] = React.useState<Record<string, number>>({})

    const onlineCount = m.hosts?.filter(row => row.online).length ?? 0
    const totalHosts = m.hosts?.length ?? 0
    const allJobs = [...m.watch.jobs.values()]

    const priorityOf = (job: Observation): number => {
      if (job.offline) return 5
      if (job.status === 'needs_user_input') return 0
      if (job.status === 'failed') return 1
      if (job.status === 'running') return 2
      if (m.unread.has(keyOf(job.target))) return 3
      return 4
    }

    const activeJobs = allJobs
      .filter(job => !job.offline && (
        job.status === 'needs_user_input'
        || job.status === 'failed'
        || job.status === 'running'
        || m.unread.has(keyOf(job.target))
      ))
      .sort((a, b) => priorityOf(a) - priorityOf(b) || (b.confirmed ?? 0) - (a.confirmed ?? 0))

    const needsCount = allJobs.filter(j => !j.offline && j.status === 'needs_user_input').length
    const failedCount = allJobs.filter(j => !j.offline && j.status === 'failed').length
    const runningCount = allJobs.filter(j => !j.offline && j.status === 'running').length
    const unreadCount = allJobs.filter(j => !j.offline && m.unread.has(keyOf(j.target))).length

    const resolveSessionTitle = (target: Target): string => {
      const key = keyOf(target)
      const tabTitle = m.tabs.get(key)?.title
      if (tabTitle && tabTitle !== target.sessionId) return tabTitle
      const wsKey = keyOf({ hostId: target.hostId, backend: target.backend, workspaceId: target.workspaceId })
      const listed = m.lists.get(wsKey)?.sessions.find(row => row.sessionId === target.sessionId)?.title
      return listed || tabTitle || target.sessionId || ''
    }

    if (props.collapsed && !props.mobileDrawerOpen) {
      return h('aside', { className: 'agSidebar isRail', 'aria-label': t('agentResources') },
        h('button', {
          type: 'button',
          className: 'agIconBtn',
          title: t('agentExpandResources'),
          'aria-label': t('agentExpandResources'),
          onClick: props.onExpand,
        }, icons.panelLeftOpen(14)),
        h('button', {
          type: 'button',
          className: 'agIconBtn',
          title: `${t('agentCmdKTrigger')} (⌘K)`,
          'aria-label': t('agentCmdKTrigger'),
          onClick: props.onOpenCmdK,
        }, icons.search(14)),
        h('div', { className: 'agRailStack' },
          needsCount > 0 ? h('button', {
            type: 'button',
            className: 'agRailBadge isWarn',
            title: t('agentNeedsCount', { count: needsCount }),
            onClick: props.onExpand,
          }, String(needsCount)) : null,
          failedCount > 0 ? h('button', {
            type: 'button',
            className: 'agRailBadge isDanger',
            title: `${t('agentFailed')}: ${failedCount}`,
            onClick: props.onExpand,
          }, String(failedCount)) : null,
          runningCount > 0 ? h('button', {
            type: 'button',
            className: 'agRailBadge isRunning',
            title: `${t('agentGroupRunning')}: ${runningCount}`,
            onClick: props.onExpand,
          }, String(runningCount)) : null,
          unreadCount > 0 ? h('button', {
            type: 'button',
            className: 'agRailBadge isRunning',
            title: `${t('agentUnread')}: ${unreadCount}`,
            onClick: props.onExpand,
          }, String(unreadCount)) : null,
          m.favorites.size > 0 ? h('button', {
            type: 'button',
            className: 'agRailBadge',
            title: `${t('agentFavorites')}: ${m.favorites.size}`,
            onClick: props.onExpand,
          }, `★${m.favorites.size}`) : null),
        h('div', { style: { marginTop: 'auto', display: 'flex', flexDirection: 'column', gap: 6, alignItems: 'center' } },
          h('button', {
            type: 'button',
            className: 'agIconBtn',
            title: t('refreshRemoteShort'),
            'aria-label': t('refreshRemoteShort'),
            onClick: () => void m.refreshAll(props.expandedHosts),
          }, icons.refresh(13)),
          h('button', {
            type: 'button',
            className: 'agIconBtn',
            title: t('remoteTitle'),
            'aria-label': t('remoteTitle'),
            onClick: props.onRemoteSettings,
          }, icons.settings(13))))
    }

    const renderThreadDot = (threadKey: string, listRunning?: boolean) => {
      const job = m.watch.jobs.get(threadKey)
      if (job) {
        if (job.offline) return h('span', { className: 'agDot isUnavailable' })
        if (job.status === 'needs_user_input') return h('span', { className: 'agDot isNeeds' })
        if (job.status === 'failed') return h('span', { className: 'agDot isFailed' })
        if (job.status === 'running') return h('span', { className: 'agDot isRunning' })
        if (job.status === 'unknown' && listRunning) return h('span', { className: 'agDot isRunning' })
        if (m.unread.has(threadKey)) return h('span', { className: 'agDot isUnread' })
        return h('span', { className: 'agDot', style: { opacity: 0.35 } })
      }
      if (listRunning) return h('span', { className: 'agDot isRunning' })
      if (m.unread.has(threadKey)) return h('span', { className: 'agDot isUnread' })
      return h('span', { className: 'agDot', style: { opacity: 0.35 } })
    }

    const renderWorkspaceBlock = (ws: Workspace) => {
      const wsKey = keyOf(ws)
      const isExpanded = props.expandedWorkspaces.has(wsKey)
      const list = m.lists.get(wsKey)
      const listLoading = m.loading.has(wsKey)
      const listError = m.errors.has(wsKey)
      const caps = sessionCapabilities(ws.backend)
      const isSelectedWs = m.selected === wsKey
      const wsTitle = props.workspaceLabel(ws)
      const isFav = m.favorites.has(wsKey)
      const threads = list ? sortThreadsForSidebar(list.sessions) : []
      const limit = threadVisible[wsKey] ?? SIDEBAR_THREADS_INITIAL
      const shownThreads = threads.slice(0, limit)
      const hasMoreLocal = threads.length > limit
      const hasMoreRemote = list?.nextOffset != null

      return h('div', { key: wsKey, className: 'agWsBlock' },
        h('div', { className: 'agWsRow' + (isSelectedWs ? ' isSelected' : '') },
          h('button', {
            type: 'button',
            className: 'agWsExpandBtn',
            title: wsTitle,
            'aria-expanded': isExpanded,
            'aria-label': wsTitle,
            onClick: (e: Event) => {
              e.stopPropagation()
              props.onToggleWorkspace(ws)
            },
          }, h('span', { className: 'agChevron' + (isExpanded ? ' isOpen' : '') }, icons.chevronRight(11))),
          h('button', {
            type: 'button',
            className: 'agWsMainBtn',
            title: `${wsTitle} · ${ws.backend}`,
            onClick: () => props.onOpenTarget(ws, t('agentNew')),
          },
          h('span', { className: 'agWsTitle' }, wsTitle),
          h('span', { className: 'agBackendTag' }, ws.backend)),
          h('button', {
            type: 'button',
            className: 'agIconBtn isSm agRowHoverAction',
            title: t('agentNew'),
            'aria-label': t('agentNew'),
            onClick: (e: Event) => {
              e.stopPropagation()
              props.onOpenTarget(ws, t('agentNew'))
            },
          }, icons.plus(12)),
          h('button', {
            type: 'button',
            className: 'agIconBtn isSm agRowHoverAction' + (isFav ? ' isActive' : ''),
            title: t(isFav ? 'agentFavoriteRemove' : 'agentAddFavorite'),
            'aria-label': t(isFav ? 'agentFavoriteRemove' : 'agentAddFavorite'),
            onClick: (e: Event) => {
              e.stopPropagation()
              if (isFav) m.favorite(ws)
              else m.favorite(ws, wsTitle)
            },
          }, icons.star(11, isFav))),
        isExpanded ? h('div', { className: 'agThreadsList' },
          listLoading && !list ? h('div', { className: 'agSidebarEmpty' }, t('agentThreadsLoading')) : null,
          listError ? h('div', { className: 'agSidebarError', style: { display: 'flex', alignItems: 'center', gap: 6 } },
            h('span', null, t('agentUnavailable')),
            h('button', {
              type: 'button',
              className: 'agThreadPager',
              style: { color: 'var(--ag-muted)' },
              onClick: () => void m.list(ws),
            }, t('refreshRemoteShort'))) : null,
          list && threads.length === 0 ? h('div', { className: 'agSidebarEmpty' }, t('agentEmpty')) : null,
          ...shownThreads.map(row => {
            const target = { hostId: ws.hostId, backend: ws.backend, workspaceId: ws.workspaceId, sessionId: row.sessionId }
            const rowKey = keyOf(target)
            const rowTitle = row.title || row.sessionId
            const rowTab = m.tabs.get(rowKey)
            const rowLocked = !!rowTab && (rowTab.busy || uncertain(rowTab.receipt))
            const menuOpts: PopoverMenuOption[] = []
            if (caps.rename) {
              menuOpts.push({
                id: 'rename',
                label: t('agentRenameSession'),
                icon: icons.edit(12),
                disabled: rowLocked || m.mutating.has(`rename:${rowKey}`),
                onSelect: () => props.onRequestRename(target, rowTitle),
              })
            }
            if (caps.pin) {
              menuOpts.push({
                id: 'pin',
                label: t(row.pinned ? 'agentUnpinSession' : 'agentPinSession'),
                icon: icons.pin(12),
                disabled: m.mutating.has(`pin:${rowKey}`),
                onSelect: () => {
                  props.onActionError(rowKey, undefined)
                  void m.pinSession(target, !row.pinned).then(ok => {
                    if (!ok) props.onActionError(rowKey, t('agentActionFailed'))
                  }, () => props.onActionError(rowKey, t('agentActionFailed')))
                },
              })
            }
            if (caps.fork) {
              menuOpts.push({
                id: 'fork',
                label: t('agentForkSession'),
                icon: icons.fork(12),
                disabled: rowLocked || m.mutating.has(`fork:${rowKey}`),
                onSelect: () => {
                  props.onActionError(rowKey, undefined)
                  void m.forkSession(target).then(next => {
                    if (!next) props.onActionError(rowKey, t('agentActionFailed'))
                  }, () => props.onActionError(rowKey, t('agentActionFailed')))
                },
              })
            }
            if (caps.archive) {
              menuOpts.push({
                id: 'archive',
                label: t('agentArchiveSession'),
                icon: icons.archive(12),
                danger: true,
                disabled: rowLocked || m.mutating.has(`archive:${rowKey}`),
                separatorBefore: menuOpts.length > 0,
                onSelect: () => props.onRequestArchive(target, rowTitle),
              })
            }
            const rowError = m.selected !== rowKey ? props.actionErrors[rowKey] : undefined
            const rowEl = h('div', { key: row.sessionId, className: 'agThreadRow' + (m.selected === rowKey ? ' isSelected' : '') },
              h('button', {
                type: 'button',
                className: 'agThreadBtn',
                title: rowTitle,
                onClick: () => props.onOpenTarget(target, rowTitle),
              },
              renderThreadDot(rowKey, row.running),
              h('span', { className: 'agThreadTitle' }, rowTitle),
              row.updatedAt ? h('span', { className: 'agThreadTime' }, formatUpdatedAt(row.updatedAt)) : null),
              menuOpts.length > 0 ? h('div', { className: 'agRowHoverAction' },
                h(PopoverMenu, {
                  trigger: icons.more(12),
                  triggerClassName: 'agIconBtn isSm',
                  triggerTitle: t('agentMoreActions'),
                  placement: 'down',
                  align: 'right',
                  fixed: true,
                  minWidth: 164,
                  options: menuOpts,
                })) : null)
            if (!rowError) return rowEl
            return h(React.Fragment, { key: row.sessionId },
              rowEl,
              h('div', { className: 'agSidebarError', role: 'alert', style: { display: 'flex', alignItems: 'center', gap: 6, paddingLeft: 18 } },
                h('span', { style: { flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis' } }, rowError),
                h('button', {
                  type: 'button',
                  className: 'agIconBtn isSm',
                  title: t('close'),
                  'aria-label': t('close'),
                  onClick: () => props.onActionError(rowKey, undefined),
                }, icons.close(10))))
          }),
          (hasMoreLocal || hasMoreRemote) ? h('button', {
            type: 'button',
            className: 'agThreadPager',
            disabled: listLoading,
            onClick: () => {
              const nextLimit = limit + SIDEBAR_THREADS_STEP
              setThreadVisible(prev => ({ ...prev, [wsKey]: nextLimit }))
              if (!hasMoreLocal && hasMoreRemote && list?.nextOffset != null) {
                void m.list(ws, list.nextOffset)
              }
            },
          }, hasMoreLocal ? `${t('agentShowMore')} (${threads.length - limit})` : t('agentMore')) : null) : null)
    }

    return h('aside', {
      className: 'agSidebar' + (props.mobileDrawerOpen ? ' isDrawer' : ''),
      'aria-label': t('agentResources'),
    },
    h('div', { className: 'agSidebarTop' },
      h('button', {
        type: 'button',
        className: 'agCmdTrigger',
        title: `${t('agentCmdKTrigger')} (⌘K)`,
        onClick: props.onOpenCmdK,
      },
      icons.search(12),
      h('span', { className: 'agCmdTriggerText' }, t('agentCmdKTrigger')),
      h('kbd', { className: 'agKbd' }, '⌘K')),
      !props.mobileDrawerOpen ? h('button', {
        type: 'button',
        className: 'agIconBtn isSm',
        style: { width: 28, height: 28 },
        title: t('agentCollapseResources'),
        'aria-label': t('agentCollapseResources'),
        onClick: props.onCollapse,
      }, icons.panelLeftClose(14)) : null),

    h('div', { className: 'agSidebarScroll' },
      // Attention / Inbox section
      h('div', { className: 'agNavSection' },
        h('span', null, t('agentInbox')),
        activeJobs.length > 0 ? h('span', {
          className: 'agNavBadge' + (needsCount > 0 ? ' isWarn' : failedCount > 0 ? ' isDanger' : runningCount > 0 ? ' isRunning' : ''),
        }, String(activeJobs.length)) : null),
      activeJobs.length === 0
        ? h('div', { className: 'agCalmPill' },
          h('span', { className: 'agDot isIdle', style: { opacity: 0.65 } }),
          h('span', null, t('agentInboxCalm')))
        : activeJobs.map(job => {
          const jobKey = keyOf(job.target)
          const title = resolveSessionTitle(job.target)
          const isNeeds = job.status === 'needs_user_input'
          const dotCls = isNeeds ? 'isNeeds'
            : job.status === 'failed' ? 'isFailed'
              : job.status === 'running' ? 'isRunning'
                : 'isUnread'
          return h('button', {
            key: jobKey,
            type: 'button',
            className: 'agInboxRow' + (m.selected === jobKey ? ' isSelected' : '') + (isNeeds ? ' isNeeds' : ''),
            onClick: () => props.onOpenTarget(job.target, title),
            title: `${title} · ${props.hostLabel(job.target.hostId)} · ${job.target.backend}`,
          },
          h('span', { className: `agDot ${dotCls}` }),
          h('div', { className: 'agInboxMain' },
            h('span', { className: 'agInboxTitle' }, title),
            h('span', { className: 'agInboxMeta' }, `${props.hostLabel(job.target.hostId)} · ${job.target.backend}`)),
          job.confirmed ? h('span', { className: 'agInboxTime' }, formatUpdatedAt(job.confirmed)) : null)
        }),

      // Favorites
      m.favorites.size > 0 ? h(React.Fragment, null,
        h('div', { className: 'agNavSection' },
          h('span', null, t('agentFavorites')),
          h('span', { className: 'agNavBadge' }, String(m.favorites.size))),
        ...Array.from(m.favorites.values(), fav => {
          const favKey = keyOf(fav.target)
          return h('div', { key: favKey, className: 'agFavRow' + (m.selected === favKey ? ' isSelected' : '') },
            h('button', {
              type: 'button',
              className: 'agWsMainBtn',
              style: { paddingLeft: 8 },
              title: `${fav.alias} · ${props.hostLabel(fav.target.hostId)} · ${fav.target.backend}`,
              onClick: () => props.onOpenTarget(fav.target, t('agentNew')),
            },
            icons.star(11, true),
            h('span', { className: 'agWsTitle' }, fav.alias),
            h('span', { className: 'agBackendTag' }, fav.target.backend)),
            h('button', {
              type: 'button',
              className: 'agIconBtn isSm agRowHoverAction',
              title: t('agentNew'),
              'aria-label': t('agentNew'),
              onClick: (e: Event) => {
                e.stopPropagation()
                props.onOpenTarget(fav.target, t('agentNew'))
              },
            }, icons.plus(12)),
            h('button', {
              type: 'button',
              className: 'agIconBtn isSm agRowHoverAction',
              title: t('agentFavoriteRemove'),
              'aria-label': t('agentFavoriteRemove'),
              onClick: (e: Event) => {
                e.stopPropagation()
                m.favorite(fav.target)
              },
            }, icons.close(11)))
        })) : null,

      // Hosts -> Workspaces -> Threads
      h('div', { className: 'agNavSection' },
        h('span', null, t('agentResources')),
        m.loading.has('hosts') ? h('span', null, '…') : null),
      m.errors.has('hosts') ? h('div', { className: 'agSidebarError' }, t('agentUnavailable')) : null,
      m.hosts?.length === 0 && !m.errors.has('hosts') ? h('div', { className: 'agSidebarEmpty' }, t('agentNoHosts')) : null,
      ...(m.hosts ?? []).map(({ hostId, online, name: label }) => {
        const isOpen = props.expandedHosts.has(hostId)
        const catalog = m.catalogs.get(hostId)
        const hostLoading = m.loading.has(hostId)
        const hostError = m.errors.has(hostId)
        const allWs = catalog?.workspaces ?? []
        const visibleLimit = wsGroupVisible[hostId] ?? WORKSPACE_GROUP_INITIAL
        const shownWs = allWs.slice(0, visibleLimit)
        const remainingWs = allWs.length - shownWs.length
        return h('div', { key: hostId, className: 'agHostBlock' },
          h('div', { className: 'agHostRow' },
            h('button', {
              type: 'button',
              className: 'agHostToggle',
              'aria-expanded': isOpen,
              onClick: () => props.onToggleHost(hostId, !isOpen),
            },
            h('span', { className: 'agChevron' + (isOpen ? ' isOpen' : '') }, icons.chevronRight(11)),
            h('span', { className: 'agDot ' + (online ? 'isOnline' : 'isOffline') }),
            h('span', { className: 'agHostName' }, label),
            !online ? h('span', { style: { fontSize: 10, color: 'var(--ag-dim)', flexShrink: 0, whiteSpace: 'nowrap' } }, t('agentOffline')) : null),
            online ? h('button', {
              type: 'button',
              className: 'agIconBtn isSm agRowHoverAction',
              title: t('agentAddWorkspace'),
              'aria-label': t('agentAddWorkspace'),
              onClick: (e: Event) => {
                e.stopPropagation()
                props.onOpenAddWorkspace(hostId, label)
              },
            }, icons.plus(12)) : null),
          isOpen ? h('div', { className: 'agHostChildren' },
            hostLoading && !catalog ? h('div', { className: 'agSidebarEmpty' }, t('agentThreadsLoading')) : null,
            !online ? h('div', { className: 'agSidebarError' }, t('agentUnavailable'))
              : hostError ? h('div', { className: 'agSidebarError', style: { display: 'flex', alignItems: 'center', gap: 6 } },
                h('span', null, t('agentUnavailable')),
                h('button', {
                  type: 'button',
                  className: 'agThreadPager',
                  style: { color: 'var(--ag-muted)' },
                  onClick: () => void m.expand(hostId),
                }, t('refreshRemoteShort'))) : null,
            ...shownWs.map(renderWorkspaceBlock),
            allWs.length > WORKSPACE_GROUP_INITIAL ? h('div', { style: { display: 'flex', gap: 6, paddingLeft: 4 } },
              remainingWs > 0 ? h('button', {
                type: 'button',
                className: 'agThreadPager',
                onClick: () => setWsGroupVisible(prev => ({ ...prev, [hostId]: visibleLimit + WORKSPACE_GROUP_STEP })),
              }, `${t('agentShowMore')} (${remainingWs})`) : null,
              visibleLimit > WORKSPACE_GROUP_INITIAL ? h('button', {
                type: 'button',
                className: 'agThreadPager',
                onClick: () => setWsGroupVisible(prev => ({ ...prev, [hostId]: WORKSPACE_GROUP_INITIAL })),
              }, t('agentShowLess')) : null) : null,
            ...(catalog?.unavailable ?? []).map(row =>
              h('div', { key: row.backend, className: 'agSidebarEmpty' }, `${row.backend} · ${t('agentUnavailable')}`))) : null)
      })),

    h('div', { className: 'agSidebarFooter' },
      h('span', { className: 'agHostStatusText' },
        h('span', { className: 'agDot ' + (onlineCount > 0 ? 'isOnline' : 'isOffline') }),
        h('span', null, m.hosts ? `${onlineCount}/${totalHosts}` : '…')),
      h('div', { style: { display: 'inline-flex', alignItems: 'center', gap: 2 } },
        h('button', {
          type: 'button',
          className: 'agIconBtn isSm',
          title: t('refreshRemoteShort'),
          'aria-label': t('refreshRemoteShort'),
          onClick: () => void m.refreshAll(props.expandedHosts),
        }, icons.refresh(12)),
        h('button', {
          type: 'button',
          className: 'agIconBtn isSm',
          title: t('remoteTitle'),
          'aria-label': t('remoteTitle'),
          onClick: props.onRemoteSettings,
        }, icons.settings(12)))),

    !props.mobileDrawerOpen ? h('div', {
      className: 'agResizeHandle',
      role: 'separator',
      'aria-orientation': 'vertical',
      title: t('agentResizeResources'),
      onMouseDown: props.onStartResize,
      onDoubleClick: props.onResetResize,
    }) : null)
  }
}
