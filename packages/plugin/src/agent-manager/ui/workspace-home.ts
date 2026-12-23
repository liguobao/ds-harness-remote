import type { Translate } from '../../client-locale.js'
import type { ClientReact } from '../../client/types.js'
import { sessionCapabilities, uncertain, type AgentManager, type Tab } from '../model.js'
import { keyOf, type Target } from '../watch.js'
import type { IconSet } from './icons.js'
import {
  formatUpdatedAt,
  shortId,
  sortThreadsForSidebar,
  WORKSPACE_HOME_SESSIONS_INITIAL,
  WORKSPACE_HOME_SESSIONS_STEP,
} from './shared.js'

export type WorkspaceHomeProps = {
  model: AgentManager
  tab: Tab
  hostLabel: string
  workspaceLabel: string
  heroComposer: unknown
  onOpenSession: (target: Target, title: string) => void
  onRequestRename: (target: { hostId: string; backend: string; workspaceId: string; sessionId: string }, currentTitle: string) => void
  onRequestArchive: (target: { hostId: string; backend: string; workspaceId: string; sessionId: string }, title: string) => void
  actionError?: string
  onActionError: (message?: string) => void
}

export function createWorkspaceHome(React: ClientReact, t: Translate, icons: IconSet) {
  const h = React.createElement

  return function WorkspaceHome(props: WorkspaceHomeProps) {
    const { model: m, tab } = props
    const { hostId, backend, workspaceId } = tab.target
    const wsKey = keyOf(tab.target)
    const caps = sessionCapabilities(backend)
    const isFav = m.favorites.has(wsKey)
    const list = m.lists.get(wsKey)
    const archivedState = m.archivedLists.get(wsKey)
    const searchState = m.searchResults.get(wsKey)
    const [prevWsKey, setPrevWsKey] = React.useState(wsKey)
    const [filter, setFilter] = React.useState('')
    const [visibleCount, setVisibleCount] = React.useState(WORKSPACE_HOME_SESSIONS_INITIAL)
    const [archivedOpen, setArchivedOpen] = React.useState(false)

    if (prevWsKey !== wsKey) {
      setPrevWsKey(wsKey)
      setFilter('')
      setVisibleCount(WORKSPACE_HOME_SESSIONS_INITIAL)
      setArchivedOpen(false)
    }

    // Auto-reload when Archived panel is open and gets invalidated (e.g. after archiving a session here).
    React.useEffect(() => {
      if (prevWsKey === wsKey && caps.unarchive && archivedOpen && !archivedState && !m.archivedLists.get(wsKey)?.loading) {
        void m.loadArchivedSessions(tab.target, false)
      }
    }, [prevWsKey, caps.unarchive, archivedOpen, archivedState, m, tab.target, wsKey])

    const allSessions = list ? sortThreadsForSidebar(list.sessions) : []
    const q = filter.trim().toLowerCase()
    const filtered = q
      ? allSessions.filter(row =>
        (row.title ?? '').toLowerCase().includes(q)
        || row.sessionId.toLowerCase().includes(q)
        || (row.agentPreset ?? '').toLowerCase().includes(q))
      : allSessions
    const shown = filtered.slice(0, visibleCount)
    const hasRemoteMore = list?.nextOffset != null
    const canShowMore = filtered.length > visibleCount || hasRemoteMore
    const canShowLess = visibleCount > WORKSPACE_HOME_SESSIONS_INITIAL && filtered.length > WORKSPACE_HOME_SESSIONS_INITIAL

    return h('div', { className: 'agHomeScroll' },
      h('div', { className: 'agHomeInner' },
        h('div', { className: 'agHomeHero' },
          h('div', { className: 'agHomeBadge' },
            h('span', null, props.hostLabel),
            h('span', { className: 'agHomeBadgeSep', 'aria-hidden': 'true' }, '·'),
            h('span', { className: 'agBackendTag' }, backend)),
          h('h1', { className: 'agHomeTitle' }, props.workspaceLabel),
          h('div', { className: 'agHomeMeta' },
            h('span', { style: { fontFamily: 'var(--ag-mono)', fontSize: 11 } }, shortId(workspaceId))),
          h('div', { className: 'agHomeHeroActions' },
            h('button', {
              type: 'button',
              className: 'agBtn isGhost',
              onClick: () => {
                if (isFav) m.favorite({ hostId, backend, workspaceId })
                else m.favorite({ hostId, backend, workspaceId }, props.workspaceLabel)
              },
            }, icons.star(12, isFav), t(isFav ? 'agentFavoriteRemove' : 'agentAddFavorite')))),

        props.heroComposer,

        h('div', { className: 'agRecentSection' },
          h('div', { className: 'agRecentBar' },
            h('div', { className: 'agRecentLabel' },
              h('span', null, t('agentRecentSessions')),
              list ? h('span', { className: 'agNavBadge' }, `${filtered.length}${hasRemoteMore ? '+' : ''}`) : null),
            (allSessions.length > 0 || caps.search) ? h('div', { className: 'agSearchBar' },
              h('div', { className: 'agSearchWrap' },
                h('span', { className: 'agSearchIcon' }, icons.search(12)),
                h('input', {
                  type: 'search',
                  className: 'agSearchInput',
                  placeholder: t('agentFilterSessions'),
                  value: filter,
                  onChange: (e: Event) => {
                    const val = (e.target as HTMLInputElement).value
                    setFilter(val)
                    if (!val.trim() && searchState) m.clearSearch(tab.target)
                  },
                  onKeyDown: (e: KeyboardEvent) => {
                    if (e.isComposing) return
                    if (e.key === 'Enter' && caps.search && filter.trim() && !searchState?.loading) {
                      e.preventDefault()
                      void m.searchSessions(tab.target, filter)
                    }
                  },
                }),
                filter ? h('button', {
                  type: 'button',
                  className: 'agSearchClear',
                  title: t('agentClearSearch'),
                  'aria-label': t('agentClearSearch'),
                  onClick: () => {
                    setFilter('')
                    if (searchState) m.clearSearch(tab.target)
                  },
                }, icons.close(11)) : null),
              caps.search ? h('button', {
                type: 'button',
                className: 'agBtn',
                disabled: !filter.trim() || !!searchState?.loading,
                onClick: () => void m.searchSessions(tab.target, filter),
              }, t('agentRemoteSearch')) : null) : null),

          searchState ? h('div', { className: 'agRemoteSearchBox', role: 'region', 'aria-label': t('agentRemoteSearch') },
            h('div', { className: 'agRemoteSearchHead' },
              h('span', null, searchState.loading ? t('agentWaiting')
                : searchState.error ? t('agentActionFailed')
                  : `${t('agentRemoteSearch')}: "${searchState.query}" (${searchState.items.length}${searchState.hasMore ? '+' : ''})`),
              h('button', {
                type: 'button',
                className: 'agIconBtn isSm',
                title: t('agentClearSearch'),
                'aria-label': t('agentClearSearch'),
                onClick: () => m.clearSearch(tab.target),
              }, icons.close(11))),
            !searchState.loading && !searchState.error && searchState.items.length === 0
              ? h('div', { className: 'agRemoteSearchEmpty' }, t('agentRemoteSearchEmpty'))
              : searchState.items.length > 0
                ? h('div', { className: 'agRemoteSearchList' },
                  ...searchState.items.map(hit =>
                    h('button', {
                      key: `sr-${hit.sessionId}`,
                      type: 'button',
                      className: 'agRemoteSearchHit',
                      onClick: () => props.onOpenSession({ ...tab.target, sessionId: hit.sessionId }, hit.title || hit.sessionId),
                    },
                    h('div', { className: 'agRemoteSearchHitMain' },
                      h('span', { className: 'agRemoteSearchHitTitle' }, hit.title || hit.sessionId),
                      hit.snippet ? h('span', { className: 'agRemoteSearchSnippet' }, hit.snippet) : null),
                    h('span', { className: 'agRemoteSearchId' }, shortId(hit.sessionId)))))
                : null) : null,

          m.loading.has(wsKey) && !list ? h('div', { className: 'agSidebarEmpty' }, t('agentThreadsLoading')) : null,
          props.actionError ? h('div', { className: 'agInlineAlert', role: 'alert' }, props.actionError) : null,
          m.errors.has(wsKey) ? h('div', { className: 'agSidebarError' }, t('agentUnavailable')) : null,
          list && filtered.length === 0 ? h('div', { className: 'agSidebarEmpty', style: { padding: '12px 2px' } }, t('agentEmpty')) : null,

          shown.length > 0 ? h('div', { className: 'agRecentList' },
            ...shown.map(row => {
              const rowTarget = { hostId, backend, workspaceId, sessionId: row.sessionId }
              const rowKey = keyOf(rowTarget)
              const rowTitle = row.title || row.sessionId
              const rowTab = m.tabs.get(rowKey)
              const rowLocked = !!rowTab && (rowTab.busy || uncertain(rowTab.receipt))
              return h('div', { key: row.sessionId, className: 'agRecentRow' },
                h('button', {
                  type: 'button',
                  className: 'agRecentMain',
                  onClick: () => props.onOpenSession(rowTarget, rowTitle),
                },
                h('span', { className: 'agDot ' + (row.running ? 'isRunning' : 'isOffline') }),
                h('span', { className: 'agRecentTitle' }, rowTitle),
                row.pinned ? h('span', { className: 'agTag' }, t('agentPinSession')) : null,
                row.blank ? h('span', { className: 'agTag' }, t('agentBlankSession')) : null,
                row.agentPreset ? h('span', { className: 'agTag' }, row.agentPreset) : null,
                h('span', { className: 'agRecentMeta' },
                  row.updatedAt ? h('span', null, formatUpdatedAt(row.updatedAt)) : null,
                  h('span', { style: { fontFamily: 'var(--ag-mono)', fontSize: 10.5 } }, shortId(row.sessionId)))),
                h('div', { className: 'agRecentActions' },
                  caps.rename ? h('button', {
                    type: 'button',
                    className: 'agIconBtn isSm',
                    title: t('agentRenameSession'),
                    'aria-label': t('agentRenameSession'),
                    disabled: rowLocked || m.mutating.has(`rename:${rowKey}`),
                    onClick: (e: Event) => { e.stopPropagation(); props.onRequestRename(rowTarget, row.title || '') },
                  }, icons.edit(12)) : null,
                  caps.pin ? h('button', {
                    type: 'button',
                    className: 'agIconBtn isSm' + (row.pinned ? ' isActive' : ''),
                    title: t(row.pinned ? 'agentUnpinSession' : 'agentPinSession'),
                    'aria-label': t(row.pinned ? 'agentUnpinSession' : 'agentPinSession'),
                    disabled: m.mutating.has(`pin:${rowKey}`),
                    onClick: (e: Event) => {
                      e.stopPropagation()
                      props.onActionError(undefined)
                      void m.pinSession(rowTarget, !row.pinned).then(ok => {
                        if (!ok) props.onActionError(t('agentActionFailed'))
                      }, () => props.onActionError(t('agentActionFailed')))
                    },
                  }, icons.pin(12)) : null,
                  caps.fork ? h('button', {
                    type: 'button',
                    className: 'agIconBtn isSm',
                    title: t('agentForkSession'),
                    'aria-label': t('agentForkSession'),
                    disabled: rowLocked || m.mutating.has(`fork:${rowKey}`),
                    onClick: (e: Event) => {
                      e.stopPropagation()
                      props.onActionError(undefined)
                      void m.forkSession(rowTarget).then(next => {
                        if (!next) props.onActionError(t('agentActionFailed'))
                      }, () => props.onActionError(t('agentActionFailed')))
                    },
                  }, icons.fork(12)) : null,
                  caps.archive ? h('button', {
                    type: 'button',
                    className: 'agIconBtn isSm',
                    title: t('agentArchiveSession'),
                    'aria-label': t('agentArchiveSession'),
                    disabled: rowLocked || m.mutating.has(`archive:${rowKey}`),
                    onClick: (e: Event) => { e.stopPropagation(); props.onRequestArchive(rowTarget, rowTitle) },
                  }, icons.archive(12)) : null))
            })) : null,

          (canShowMore || canShowLess) ? h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', paddingTop: 2 } },
            h('span', { style: { fontSize: 11, color: 'var(--ag-dim)', fontVariantNumeric: 'tabular-nums' } },
              t('agentShowingCount', { shown: shown.length, total: `${filtered.length}${hasRemoteMore ? '+' : ''}` })),
            h('div', { style: { display: 'inline-flex', gap: 6 } },
              canShowLess ? h('button', {
                type: 'button',
                className: 'agBtn isGhost',
                onClick: () => setVisibleCount(WORKSPACE_HOME_SESSIONS_INITIAL),
              }, t('agentShowLess')) : null,
              canShowMore ? h('button', {
                type: 'button',
                className: 'agBtn',
                disabled: m.loading.has(wsKey),
                onClick: () => {
                  setVisibleCount(prev => prev + WORKSPACE_HOME_SESSIONS_STEP)
                  if (filtered.length <= visibleCount && hasRemoteMore && list?.nextOffset != null) {
                    void m.list(tab.target, list.nextOffset)
                  }
                },
              }, t('agentShowMore')) : null)) : null),

        caps.unarchive ? h('details', {
          className: 'agArchivedSection',
          open: archivedOpen,
          onToggle: (e: Event) => {
            const nextOpen = (e.currentTarget as HTMLDetailsElement).open
            setArchivedOpen(nextOpen)
            if (nextOpen && (!archivedState || archivedState.error) && !m.archivedLists.get(wsKey)?.loading) {
              void m.loadArchivedSessions(tab.target, false)
            }
          },
        },
        h('summary', { className: 'agArchivedSummary' },
          h('span', { className: 'agToolChevron' }, icons.chevronRight(11)),
          icons.archive(12),
          h('span', null, t('agentArchivedSessions')),
          archivedState && (archivedState.sessions.length > 0 || (!archivedState.loading && !archivedState.error))
            ? h('span', { className: 'agNavBadge' }, `${archivedState.sessions.length}${archivedState.nextOffset != null ? '+' : ''}`)
            : null),
        h('div', { className: 'agArchivedBody' },
          archivedState?.loading && archivedState.sessions.length === 0
            ? h('div', { className: 'agSidebarEmpty' }, t('agentWaiting'))
            : archivedState?.error && archivedState.sessions.length === 0
              ? h('div', { style: { display: 'flex', alignItems: 'center', gap: 8 } },
                h('span', { className: 'agSidebarError' }, t('agentActionFailed')),
                h('button', {
                  type: 'button',
                  className: 'agBtn isGhost isSm',
                  onClick: () => void m.loadArchivedSessions(tab.target, false),
                }, icons.refresh(11), t('refreshRemoteShort')))
              : archivedState && archivedState.sessions.length === 0
                ? h('div', { className: 'agSidebarEmpty' }, t('agentArchivedEmpty'))
                : archivedState && archivedState.sessions.length > 0
                  ? h(React.Fragment, null,
                    h('div', { className: 'agRecentList' },
                      ...archivedState.sessions.map(row => {
                        const rowTarget = { hostId, backend, workspaceId, sessionId: row.sessionId }
                        const rowKey = keyOf(rowTarget)
                        const rowTitle = row.title || row.sessionId
                        return h('div', { key: `arch-${row.sessionId}`, className: 'agRecentRow' },
                          h('div', { className: 'agRecentMain', style: { cursor: 'default' } },
                            h('span', { className: 'agDot isOffline' }),
                            h('span', { className: 'agRecentTitle' }, rowTitle),
                            row.agentPreset ? h('span', { className: 'agTag' }, row.agentPreset) : null,
                            h('span', { className: 'agRecentMeta' },
                              row.updatedAt ? h('span', null, formatUpdatedAt(row.updatedAt)) : null,
                              h('span', { style: { fontFamily: 'var(--ag-mono)', fontSize: 10.5 } }, shortId(row.sessionId)))),
                          h('div', { className: 'agRecentActions', style: { opacity: 1 } },
                            h('button', {
                              type: 'button',
                              className: 'agBtn isGhost isSm',
                              disabled: m.mutating.has(`archive:${rowKey}`),
                              onClick: () => {
                                props.onActionError(undefined)
                                void m.archiveSession(rowTarget, false).then(ok => {
                                  if (!ok) props.onActionError(t('agentActionFailed'))
                                }, () => props.onActionError(t('agentActionFailed')))
                              },
                            }, icons.restore(11), t('agentUnarchiveSession'))))
                      })),
                    archivedState.error
                      ? h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, paddingTop: 6 } },
                        h('span', { className: 'agSidebarError' }, t('agentActionFailed')),
                        h('button', {
                          type: 'button',
                          className: 'agBtn isGhost isSm',
                          onClick: () => void m.loadArchivedSessions(tab.target, true),
                        }, icons.refresh(11), t('refreshRemoteShort')))
                      : archivedState.nextOffset != null ? h('div', { style: { paddingTop: 6 } },
                        h('button', {
                          type: 'button',
                          className: 'agBtn',
                          disabled: !!archivedState.loading,
                          onClick: () => void m.loadArchivedSessions(tab.target, true),
                        }, archivedState.loading ? t('agentWaiting') : t('agentShowMore'))) : null)
                  : null)) : null))
  }
}
