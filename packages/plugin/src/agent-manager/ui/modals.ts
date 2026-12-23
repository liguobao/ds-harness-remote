import type { Translate } from '../../client-locale.js'
import type { ClientReact } from '../../client/types.js'
import { uncertain, type AgentManager } from '../model.js'
import type { IconSet } from './icons.js'
import type { PopoverMenuProps } from './popover.js'
import type { AddWorkspaceState, ConfirmDialog, RenameModalState } from './shared.js'

export type ModalsProps = {
  model: AgentManager
  confirm: ConfirmDialog | null
  onCloseConfirm: () => void
  addWs: AddWorkspaceState | null
  onUpdateAddWs: (updater: (prev: AddWorkspaceState | null) => AddWorkspaceState | null) => void
  onLoadDir: (hostId: string, backend: string, path?: string, fillPath?: boolean) => void
  onOpenCreatedWorkspace: (ws: { hostId: string; backend: string; workspaceId: string }, title: string) => void
  renameDlg: RenameModalState | null
  onUpdateRename: (updater: (prev: RenameModalState | null) => RenameModalState | null) => void
  lightbox: { tabKey: string; attachmentId: string; url: string; alt: string } | null
  onCloseLightbox: () => void
}

export function createModals(
  React: ClientReact,
  t: Translate,
  icons: IconSet,
  PopoverMenu: (props: PopoverMenuProps) => unknown,
) {
  const h = React.createElement

  return function Modals(props: ModalsProps) {
    const { model: m, confirm, addWs, renameDlg, lightbox } = props

    return h(React.Fragment, null,
      confirm ? (() => {
        const confirmTab = confirm.tabKey ? m.tabs.get(confirm.tabKey) : undefined
        const confirmDisabled = (confirm.kind === 'compact' && (!confirmTab || confirmTab.busy || uncertain(confirmTab.receipt) || m.loading.has('native')
          || (confirmTab.compaction !== undefined && ['submitting', 'accepted', 'running', 'unconfirmed'].includes(confirmTab.compaction.status))))
          || (confirm.kind === 'permission' && (!confirmTab || !!confirmTab.selectingControl || confirmTab.busy || m.loading.has('native')))
          || (confirm.kind === 'interrupt' && (!confirmTab || confirmTab.busy || uncertain(confirmTab.receipt) || m.loading.has('native')))
          || (confirm.kind === 'reset' && (!confirmTab || confirmTab.busy || !uncertain(confirmTab.receipt)))
          || (confirm.kind === 'native' && (m.writing || m.loading.has('native')))
          || (confirm.kind === 'archiveSession' && ((confirmTab && (confirmTab.busy || uncertain(confirmTab.receipt))) || (confirm.tabKey ? m.mutating.has(`archive:${confirm.tabKey}`) : false)))
          || (confirm.kind === 'deleteWorkspace' && (confirm.tabKey ? m.mutating.has(`ws:del:${confirm.tabKey}`) : false))
        const toneClass = confirm.tone === 'danger' ? ' isDanger' : confirm.tone === 'warning' ? ' isWarning' : ''
        const btnClass = confirm.tone === 'danger' ? 'agBtn isDanger' : confirm.tone === 'warning' ? 'agBtn isWarning' : 'agBtn isPrimary'
        const confirmIcon = confirm.kind === 'native' ? icons.external(15)
          : confirm.tone === 'danger' || confirm.tone === 'warning' ? icons.alert(15) : icons.send(14)
        return h('div', {
          className: 'agBackdrop isCenter',
          onMouseDown: (e: Event) => { if (e.target === e.currentTarget) props.onCloseConfirm() },
        }, h('div', { className: 'agModal' + toneClass, role: 'dialog', 'aria-modal': 'true', 'aria-label': confirm.title },
          h('div', { className: 'agModalHead' }, confirmIcon, h('h3', null, confirm.title)),
          h('div', { className: 'agModalMeta' }, confirm.meta),
          confirm.body ? h('p', { className: 'agModalBody' }, confirm.body) : null,
          confirm.preview ? h('div', { className: 'agModalMeta' }, confirm.preview) : null,
          h('div', { className: 'agModalActions' },
            h('button', { type: 'button', className: 'agBtn', onClick: props.onCloseConfirm }, t('agentConfirmCancel')),
            h('button', { type: 'button', className: btnClass, disabled: confirmDisabled, onClick: confirm.onConfirm }, confirm.confirmLabel))))
      })() : null,
      addWs ? h('div', {
        className: 'agBackdrop isCenter',
        onMouseDown: (e: Event) => { if (e.target === e.currentTarget && !addWs.saving) props.onUpdateAddWs(() => null) },
      }, h('div', { className: 'agModal', role: 'dialog', 'aria-modal': 'true', 'aria-label': t('agentAddWorkspace') },
        h('div', { className: 'agModalHead' }, icons.folder(15), h('h3', null, t('agentAddWorkspace'))),
        h('div', { className: 'agModalMeta' }, `${addWs.hostLabel} · ${addWs.backend}`),
        addWs.backends.length > 1 ? h(PopoverMenu, {
          trigger: h(React.Fragment, null,
            h('span', { className: 'agPillBtnLabel' }, addWs.backend),
            icons.chevronDown(11)),
          triggerClassName: 'agBtn',
          triggerTitle: addWs.backend,
          disabled: addWs.saving,
          placement: 'down',
          align: 'left',
          minWidth: 160,
          options: addWs.backends.map(b => ({
            id: b,
            label: b,
            selected: b === addWs.backend,
            onSelect: () => {
              props.onUpdateAddWs(prev => prev ? { ...prev, backend: b, path: '', listing: undefined, error: undefined } : prev)
              props.onLoadDir(addWs.hostId, b, undefined, true)
            },
          })),
        }) : null,
        h('input', {
          type: 'text',
          className: 'agModalInput',
          placeholder: t('agentDirPathPlaceholder'),
          value: addWs.path,
          disabled: addWs.saving,
          autoFocus: true,
          onChange: (e: Event) => {
            const val = (e.target as HTMLInputElement).value
            props.onUpdateAddWs(prev => prev ? { ...prev, path: val } : prev)
          },
          onKeyDown: (e: KeyboardEvent) => {
            if (e.isComposing) return
            if (e.key === 'Enter' && addWs.path.trim()) {
              e.preventDefault()
              props.onLoadDir(addWs.hostId, addWs.backend, addWs.path.trim())
            }
          },
        }),
        addWs.backend !== 'harness' ? h('input', {
          type: 'text',
          className: 'agModalInput',
          placeholder: t('agentWorkspaceTitlePlaceholder'),
          value: addWs.title,
          maxLength: 256,
          disabled: addWs.saving,
          onChange: (e: Event) => {
            const val = (e.target as HTMLInputElement).value
            props.onUpdateAddWs(prev => prev ? { ...prev, title: val } : prev)
          },
        }) : null,
        addWs.listing?.crumbs?.length ? h('div', { className: 'agDirCrumbs' },
          ...addWs.listing.crumbs.map((c, idx) =>
            h('button', {
              key: `${c.path}-${idx}`,
              type: 'button',
              className: 'agDirCrumb',
              disabled: addWs.loading || addWs.saving,
              onClick: () => props.onLoadDir(addWs.hostId, addWs.backend, c.path, true),
            }, c.name || c.path))) : null,
        h('div', { className: 'agDirList', 'aria-label': t('agentSelectDirectory') },
          addWs.loading ? h('div', { className: 'agSidebarEmpty', style: { padding: 8 } }, t('agentWaiting'))
            : addWs.listing?.entries?.length
              ? addWs.listing.entries.map(entry =>
                h('button', {
                  key: entry.path,
                  type: 'button',
                  className: 'agDirEntry',
                  disabled: addWs.saving,
                  onClick: () => props.onLoadDir(addWs.hostId, addWs.backend, entry.path, true),
                }, icons.folder(12), h('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, entry.name)))
              : h('div', { className: 'agSidebarEmpty', style: { padding: 8 } }, t('agentEmpty'))),
        addWs.listing?.truncated ? h('div', { className: 'agSidebarEmpty', style: { padding: '4px 2px 0' } }, t('directoryTruncated')) : null,
        addWs.error ? h('div', { className: 'agInteractionErr' }, addWs.error) : null,
        h('div', { className: 'agModalActions' },
          h('button', { type: 'button', className: 'agBtn', disabled: addWs.saving, onClick: () => props.onUpdateAddWs(() => null) }, t('agentConfirmCancel')),
          h('button', {
            type: 'button',
            className: 'agBtn isPrimary',
            disabled: addWs.saving || !addWs.path.trim(),
            onClick: () => {
              const dirPath = addWs.path.trim()
              if (!dirPath) return
              props.onUpdateAddWs(prev => prev ? { ...prev, saving: true, error: undefined } : prev)
              void m.createWorkspace(addWs.hostId, addWs.backend, dirPath, addWs.title.trim() || undefined).then(ws => {
                if (ws) {
                  props.onUpdateAddWs(() => null)
                  props.onOpenCreatedWorkspace(ws, addWs.title.trim() || dirPath)
                } else {
                  props.onUpdateAddWs(prev => prev ? { ...prev, saving: false, error: t('agentActionFailed') } : prev)
                }
              }, () => {
                props.onUpdateAddWs(prev => prev ? { ...prev, saving: false, error: t('agentActionFailed') } : prev)
              })
            },
          }, t('agentAddWorkspace'))))) : null,
      renameDlg ? (() => {
        const submitRename = () => {
          const nextTitle = renameDlg.title.trim()
          if (!nextTitle || renameDlg.busy) return
          const target = {
            hostId: renameDlg.hostId,
            backend: renameDlg.backend,
            workspaceId: renameDlg.workspaceId,
            sessionId: renameDlg.sessionId,
          }
          props.onUpdateRename(prev => prev ? { ...prev, busy: true, error: undefined } : prev)
          void m.renameSession(target, nextTitle).then(ok => {
            if (ok) props.onUpdateRename(() => null)
            else props.onUpdateRename(prev => prev ? { ...prev, busy: false, error: t('agentActionFailed') } : prev)
          }, () => {
            props.onUpdateRename(prev => prev ? { ...prev, busy: false, error: t('agentActionFailed') } : prev)
          })
        }
        return h('div', {
          className: 'agBackdrop isCenter',
          onMouseDown: (e: Event) => { if (e.target === e.currentTarget && !renameDlg.busy) props.onUpdateRename(() => null) },
        }, h('div', { className: 'agModal', role: 'dialog', 'aria-modal': 'true', 'aria-label': t('agentRenameSession') },
          h('div', { className: 'agModalHead' }, icons.edit(14), h('h3', null, t('agentRenameSession'))),
          h('input', {
            type: 'text',
            className: 'agModalInput',
            placeholder: t('agentRenamePlaceholder'),
            value: renameDlg.title,
            maxLength: 256,
            disabled: renameDlg.busy,
            autoFocus: true,
            onFocus: (e: Event) => (e.target as HTMLInputElement).select(),
            onChange: (e: Event) => {
              const val = (e.target as HTMLInputElement).value
              props.onUpdateRename(prev => prev ? { ...prev, title: val } : prev)
            },
            onKeyDown: (e: KeyboardEvent) => {
              if (e.isComposing) return
              if (e.key === 'Enter') {
                e.preventDefault()
                submitRename()
              }
            },
          }),
          renameDlg.error ? h('div', { className: 'agInteractionErr' }, renameDlg.error) : null,
          h('div', { className: 'agModalActions' },
            h('button', { type: 'button', className: 'agBtn', disabled: renameDlg.busy, onClick: () => props.onUpdateRename(() => null) }, t('agentConfirmCancel')),
            h('button', {
              type: 'button',
              className: 'agBtn isPrimary',
              disabled: renameDlg.busy || !renameDlg.title.trim(),
              onClick: submitRename,
            }, t('agentRenameSession')))))
      })() : null,
      lightbox ? h('div', {
        className: 'agBackdrop isCenter',
        onMouseDown: (e: Event) => { if (e.target === e.currentTarget) props.onCloseLightbox() },
      }, h('div', { className: 'agLightbox', role: 'dialog', 'aria-modal': 'true', 'aria-label': t('agentImageLightbox') },
        h('img', { className: 'agLightboxImg', src: lightbox.url, alt: lightbox.alt }),
        h('div', { className: 'agModalActions' },
          h('button', { type: 'button', className: 'agBtn', onClick: props.onCloseLightbox }, t('close'))))) : null)
  }
}
