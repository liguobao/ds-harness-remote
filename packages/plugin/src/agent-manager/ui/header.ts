import type { Translate } from '../../client-locale.js'
import type { ClientReact } from '../../client/types.js'
import { sessionCapabilities, uncertain, type AgentManager, type Tab } from '../model.js'
import { keyOf, type State } from '../watch.js'
import type { IconSet } from './icons.js'
import type { PopoverMenuOption, PopoverMenuProps } from './popover.js'
import { stateLabelOf } from './shared.js'

export type HeaderProps = {
  model: AgentManager
  tab?: Tab
  status?: State
  hostLabel: string
  workspaceLabel: string
  requiresNativeCua: boolean
  sidebarCollapsed: boolean
  searchOpen: boolean
  outlineOpen: boolean
  drawerMode: 'changes' | 'files' | null
  onToggleSearch: () => void
  onToggleOutline: () => void
  onToggleDrawer: (mode: 'changes' | 'files') => void
  onExpandSidebar: () => void
  onOpenMobileDrawer: () => void
  onOpenWorkspaceHome: () => void
  onCloseTab: () => void
  onCopy: (id: string, value: string) => void
  onRequestNative: (meta: string, isNeeds: boolean) => void
  onRequestInterrupt: (meta: string) => void
  onRequestArchive: (meta: string) => void
  onRequestDeleteWorkspace: (meta: string) => void
  onRenameError: (tabKey: string, message?: string) => void
}

export function createHeader(
  React: ClientReact,
  t: Translate,
  icons: IconSet,
  PopoverMenu: (props: PopoverMenuProps) => unknown,
) {
  const h = React.createElement

  return function Header(props: HeaderProps) {
    const { model: m, tab, status } = props
    const [editing, setEditing] = React.useState(false)
    const [draftTitle, setDraftTitle] = React.useState('')
    const [saving, setSaving] = React.useState(false)
    const inputRef = React.useRef<HTMLInputElement | null>(null)
    const settledRef = React.useRef(false)
    const tabKey = tab ? keyOf(tab.target) : ''
    const tabKeyRef = React.useRef(tabKey)
    tabKeyRef.current = tabKey

    React.useEffect(() => {
      settledRef.current = true
      setEditing(false)
      setSaving(false)
    }, [tabKey])

    React.useEffect(() => {
      if (editing) requestAnimationFrame(() => {
        inputRef.current?.focus()
        inputRef.current?.select()
      })
    }, [editing])

    if (!tab) {
      return h('header', { className: 'agHeader' },
        h('div', { className: 'agHeaderLeft' },
          h('button', {
            type: 'button',
            className: 'agIconBtn agHeaderMobileToggle',
            title: t('agentResources'),
            'aria-label': t('agentResources'),
            onClick: props.onOpenMobileDrawer,
          }, icons.panelLeftOpen(14)),
          props.sidebarCollapsed ? h('button', {
            type: 'button',
            className: 'agIconBtn',
            title: t('agentExpandResources'),
            'aria-label': t('agentExpandResources'),
            onClick: props.onExpandSidebar,
          }, icons.panelLeftOpen(14)) : null,
          h('span', { className: 'agHeaderTitle' }, t('agents'))))
    }

    const { hostId, backend, workspaceId, sessionId } = tab.target
    const caps = sessionCapabilities(backend)
    const job = sessionId ? m.watch.jobs.get(tabKey) : undefined
    const isFav = !sessionId && m.favorites.has(tabKey)
    const breadcrumb = `${props.hostLabel} / ${backend} / ${props.workspaceLabel}`
    const fullMeta = [breadcrumb, sessionId ? tab.title : t('agentNew'), hostId, workspaceId, sessionId].filter(Boolean).join('\n')

    const startRename = () => {
      if (!sessionId || !caps.rename || tab.busy || m.mutating.has(`rename:${tabKey}`)) return
      settledRef.current = false
      setDraftTitle(tab.title)
      setEditing(true)
    }

    const cancelRename = () => {
      if (settledRef.current) return
      settledRef.current = true
      setEditing(false)
    }

    const commitRename = () => {
      if (settledRef.current || saving) return
      settledRef.current = true
      const next = draftTitle.trim()
      if (!sessionId || !next || next === tab.title) {
        setEditing(false)
        return
      }
      const originKey = tabKey
      setSaving(true)
      props.onRenameError(originKey, undefined)
      void m.renameSession({ hostId, backend, workspaceId, sessionId }, next).then(ok => {
        if (tabKeyRef.current === originKey) {
          setSaving(false)
          setEditing(false)
        }
        if (!ok) props.onRenameError(originKey, t('agentActionFailed'))
      }, () => {
        if (tabKeyRef.current === originKey) {
          setSaving(false)
          setEditing(false)
        }
        props.onRenameError(originKey, t('agentActionFailed'))
      })
    }

    const stateDotClass = status === 'running' ? 'isRunning'
      : status === 'needs_user_input' ? 'isNeeds'
        : status === 'failed' ? 'isFailed'
          : status === 'unavailable' ? 'isUnavailable'
            : 'isIdle'

    const menuOptions: PopoverMenuOption[] = []
    if (sessionId) {
      if (caps.rename) {
        menuOptions.push({
          id: 'rename',
          label: t('agentRenameSession'),
          icon: icons.edit(12),
          disabled: tab.busy || m.mutating.has(`rename:${tabKey}`),
          onSelect: startRename,
        })
      }
      if (caps.fork) {
        menuOptions.push({
          id: 'fork',
          label: t('agentForkSession'),
          icon: icons.fork(12),
          disabled: tab.busy || m.mutating.has(`fork:${tabKey}`),
          onSelect: () => {
            const originKey = tabKey
            props.onRenameError(originKey, undefined)
            void m.forkSession({ hostId, backend, workspaceId, sessionId }).then(next => {
              if (!next) props.onRenameError(originKey, t('agentActionFailed'))
            }, () => props.onRenameError(originKey, t('agentActionFailed')))
          },
        })
      }
      if (status === 'running' || status === 'needs_user_input') {
        menuOptions.push({
          id: 'interrupt',
          label: t('agentInterrupt'),
          icon: icons.stop(11),
          danger: true,
          disabled: tab.busy || uncertain(tab.receipt) || m.loading.has('native'),
          onSelect: () => props.onRequestInterrupt(fullMeta),
        })
      }
      menuOptions.push(
        {
          id: 'copy-host',
          label: t('agentCopyIdHost'),
          icon: icons.copy(12),
          separatorBefore: menuOptions.length > 0,
          onSelect: () => props.onCopy(`hdr-host:${tabKey}`, hostId),
        },
        {
          id: 'copy-ws',
          label: t('agentCopyIdWorkspace'),
          icon: icons.copy(12),
          onSelect: () => props.onCopy(`hdr-ws:${tabKey}`, workspaceId),
        },
        {
          id: 'copy-session',
          label: t('agentCopyIdSession'),
          icon: icons.copy(12),
          onSelect: () => props.onCopy(`hdr-sess:${tabKey}`, sessionId),
        },
        {
          id: 'open-native',
          label: t('agentOpen'),
          icon: icons.external(12),
          separatorBefore: true,
          disabled: m.writing || m.loading.has('native'),
          onSelect: () => props.onRequestNative(fullMeta, status === 'needs_user_input'),
        },
      )
      if (caps.archive) {
        menuOptions.push({
          id: 'archive',
          label: t('agentArchiveSession'),
          icon: icons.archive(12),
          danger: true,
          disabled: tab.busy || uncertain(tab.receipt) || m.mutating.has(`archive:${tabKey}`),
          onSelect: () => props.onRequestArchive(fullMeta),
        })
      }
      menuOptions.push({
        id: 'close-tab',
        label: t('agentTabClose'),
        icon: icons.close(12),
        disabled: tab.busy || uncertain(tab.receipt),
        separatorBefore: true,
        onSelect: props.onCloseTab,
      })
    } else {
      menuOptions.push(
        {
          id: 'copy-host',
          label: t('agentCopyIdHost'),
          icon: icons.copy(12),
          onSelect: () => props.onCopy(`hdr-host:${tabKey}`, hostId),
        },
        {
          id: 'copy-ws',
          label: t('agentCopyIdWorkspace'),
          icon: icons.copy(12),
          onSelect: () => props.onCopy(`hdr-ws:${tabKey}`, workspaceId),
        },
      )
      if (caps.deleteWorkspace) {
        menuOptions.push({
          id: 'delete-ws',
          label: t('agentDeleteWorkspace'),
          icon: icons.trash(12),
          danger: true,
          separatorBefore: true,
          disabled: m.mutating.has(`ws:del:${tabKey}`),
          onSelect: () => props.onRequestDeleteWorkspace(fullMeta),
        })
      }
      menuOptions.push({
        id: 'close-tab',
        label: t('agentTabClose'),
        icon: icons.close(12),
        disabled: tab.busy || uncertain(tab.receipt),
        separatorBefore: true,
        onSelect: props.onCloseTab,
      })
    }

    const compactBreadcrumb = `${props.hostLabel} / ${props.workspaceLabel}`

    return h('header', { className: 'agHeader' },
      h('div', { className: 'agHeaderLeft' },
        h('button', {
          type: 'button',
          className: 'agIconBtn agHeaderMobileToggle',
          title: t('agentResources'),
          'aria-label': t('agentResources'),
          onClick: props.onOpenMobileDrawer,
        }, icons.panelLeftOpen(14)),
        sessionId
          ? h('button', {
            type: 'button',
            className: 'agCrumbBtn',
            title: breadcrumb,
            onClick: props.onOpenWorkspaceHome,
          }, compactBreadcrumb)
          : h('span', { className: 'agCrumb', title: breadcrumb }, compactBreadcrumb),
        backend !== 'harness' ? h('span', { className: 'agHeaderBackend' }, backend) : null,
        sessionId ? h(React.Fragment, null,
          h('span', { className: 'agCrumbSep' }, '/'),
          editing
            ? h('input', {
              ref: inputRef,
              type: 'text',
              className: 'agInlineRename',
              maxLength: 256,
              disabled: saving,
              value: draftTitle,
              onChange: (e: Event) => setDraftTitle((e.target as HTMLInputElement).value),
              onBlur: commitRename,
              onKeyDown: (e: KeyboardEvent) => {
                if (e.isComposing) return
                if (e.key === 'Enter') {
                  e.preventDefault()
                  commitRename()
                } else if (e.key === 'Escape') {
                  e.preventDefault()
                  e.stopPropagation()
                  cancelRename()
                }
              },
            })
            : h('span', {
              className: 'agHeaderTitle' + (caps.rename ? ' isEditable' : ''),
              title: caps.rename ? `${tab.title}\n${t('agentRenameInlineHint')}` : tab.title,
              onDoubleClick: startRename,
            }, tab.title),
          status ? h('span', {
            className: 'agHeaderState' + (
              status === 'needs_user_input' ? ' isNeeds'
                : status === 'running' ? ' isRunning'
                  : (status === 'failed' || status === 'unavailable') ? ' isFailed' : ''
            ),
          },
          h('span', { className: `agDot ${stateDotClass}` }),
          h('span', null, stateLabelOf(t, status))) : null) : null),
      h('div', { className: 'agHeaderRight' },
        sessionId && status === 'needs_user_input' && props.requiresNativeCua ? h('button', {
          type: 'button',
          className: 'agBtn isPrimary',
          style: { height: 26, padding: '0 9px', fontSize: 11.5 },
          disabled: m.writing || m.loading.has('native'),
          onClick: () => props.onRequestNative(fullMeta, true),
        }, icons.external(12), t('agentHandle')) : null,
        sessionId ? h(React.Fragment, null,
          h('button', {
            type: 'button',
            className: 'agIconBtn' + (props.searchOpen ? ' isActive' : ''),
            title: `${t('agentInThreadSearch')} (⌘⇧F)`,
            'aria-label': t('agentInThreadSearch'),
            'aria-pressed': props.searchOpen,
            onClick: props.onToggleSearch,
          }, icons.search(13)),
          h('button', {
            type: 'button',
            className: 'agIconBtn' + (props.outlineOpen ? ' isActive' : ''),
            title: t('agentTurnOutline'),
            'aria-label': t('agentTurnOutline'),
            'aria-pressed': props.outlineOpen,
            onClick: props.onToggleOutline,
          }, icons.listOutline(13))) : null,
        sessionId
          ? h('button', {
            type: 'button',
            className: 'agIconBtn' + (job ? ' isActive' : ''),
            title: t(job ? 'agentRemove' : 'agentFollow'),
            'aria-label': t(job ? 'agentRemove' : 'agentFollow'),
            onClick: () => m.follow({ hostId, backend, workspaceId, sessionId }, !job),
          }, icons.bell(13, !!job))
          : h('button', {
            type: 'button',
            className: 'agIconBtn' + (isFav ? ' isActive' : ''),
            title: t(isFav ? 'agentFavoriteRemove' : 'agentAddFavorite'),
            'aria-label': t(isFav ? 'agentFavoriteRemove' : 'agentAddFavorite'),
            onClick: () => {
              if (isFav) m.favorite({ hostId, backend, workspaceId })
              else m.favorite({ hostId, backend, workspaceId }, props.workspaceLabel)
            },
          }, icons.star(13, isFav)),
        h('button', {
          type: 'button',
          className: 'agIconBtn',
          title: t('refreshRemoteShort'),
          'aria-label': t('refreshRemoteShort'),
          disabled: tab.busy,
          onClick: () => {
            m.open(tab.target, tab.title)
            if (tab.target.sessionId) {
              void m.loadModels(tab)
              void m.loadControls(tab)
              void m.loadInteractions(tab)
            }
          },
        }, icons.refresh(13)),
        sessionId ? h(React.Fragment, null,
          h('span', { className: 'agHeaderSep', 'aria-hidden': 'true' }),
          h('div', { className: 'agHeaderInspector', role: 'group', 'aria-label': `${t('agentGitChanges')} / ${t('agentFilesTitle')}` },
            h('button', {
              type: 'button',
              className: 'agHeaderToolBtn' + (props.drawerMode === 'changes' ? ' isActive' : ''),
              title: t('agentGitChanges'),
              'aria-label': t('agentGitChanges'),
              'aria-pressed': props.drawerMode === 'changes',
              onClick: () => props.onToggleDrawer('changes'),
            }, icons.gitBranch(13), h('span', { className: 'agHeaderToolLabel' }, t('agentGitChanges'))),
            h('button', {
              type: 'button',
              className: 'agHeaderToolBtn' + (props.drawerMode === 'files' ? ' isActive' : ''),
              title: t('agentFilesTitle'),
              'aria-label': t('agentFilesTitle'),
              'aria-pressed': props.drawerMode === 'files',
              onClick: () => props.onToggleDrawer('files'),
            }, icons.folderTree(13), h('span', { className: 'agHeaderToolLabel' }, t('agentFilesTitle'))))) : null,
        h(PopoverMenu, {
          trigger: icons.more(14),
          triggerClassName: 'agIconBtn',
          triggerTitle: t('agentMoreActions'),
          placement: 'down',
          align: 'right',
          minWidth: 196,
          options: menuOptions,
        })))
  }
}
