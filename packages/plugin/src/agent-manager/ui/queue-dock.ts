import type { Translate } from '../../client-locale.js'
import type { ClientReact } from '../../client/types.js'
import { uncertain, type AgentManager, type Tab } from '../model.js'
import { keyOf } from '../watch.js'
import type { IconSet } from './icons.js'

export type QueueDockProps = {
  model: AgentManager
  tab: Tab
  onFocusComposer?: () => void
}

type UnifiedQueueItem = {
  id: string
  text: string
  attachmentCount: number
  truncated?: boolean
  sending: boolean
  unconfirmed: boolean
  error?: string
  busyOp?: 'steer' | 'remove' | 'edit'
}

export function createQueueDock(
  React: ClientReact,
  t: Translate,
  icons: IconSet,
) {
  const h = React.createElement

  return function QueueDock(props: QueueDockProps) {
    const { model: m, tab } = props
    const { backend, sessionId } = tab.target
    const tabKey = keyOf(tab.target)
    const [editingId, setEditingId] = React.useState<string | null>(null)
    const [editText, setEditText] = React.useState('')
    const [savingEdit, setSavingEdit] = React.useState(false)
    const editRef = React.useRef<HTMLTextAreaElement | null>(null)
    const tabKeyRef = React.useRef(tabKey)
    tabKeyRef.current = tabKey
    const editingIdRef = React.useRef(editingId)
    editingIdRef.current = editingId
    const mountedRef = React.useRef(true)
    React.useEffect(() => {
      mountedRef.current = true
      return () => { mountedRef.current = false }
    }, [])

    const isHarness = backend === 'harness'
    const canSteer = isHarness || backend === 'codex'
    const items: UnifiedQueueItem[] = React.useMemo(() => {
      if (!sessionId) return []
      return isHarness
        ? (tab.serverQueue ?? []).map(item => ({
          id: item.id,
          text: item.text,
          attachmentCount: item.attachmentCount ?? 0,
          truncated: item.truncated === true,
          sending: false,
          unconfirmed: false,
          busyOp: tab.queueBusy?.[item.id],
        }))
        : (tab.localQueue ?? []).map(item => ({
          id: item.id,
          text: item.text,
          attachmentCount: item.uploads?.length ?? 0,
          sending: !!item.sending,
          unconfirmed: !!item.unconfirmed,
          error: item.error,
        }))
    }, [sessionId, isHarness, tab.serverQueue, tab.queueBusy, tab.localQueue])

    React.useEffect(() => {
      setEditingId(null)
      setEditText('')
      setSavingEdit(false)
    }, [tabKey])

    React.useEffect(() => {
      if (editingId && !items.some(item => item.id === editingId)) {
        setEditingId(null)
        setEditText('')
        setSavingEdit(false)
      }
    }, [editingId, items])

    React.useEffect(() => {
      if (editingId) {
        requestAnimationFrame(() => {
          const el = editRef.current
          if (el) {
            el.focus()
            el.setSelectionRange(el.value.length, el.value.length)
          }
        })
      }
    }, [editingId])

    if (!sessionId || items.length === 0) return null

    const tabFrozen = tab.busy || uncertain(tab.receipt) || m.loading.has('native')
    const showPaused = !isHarness && !!tab.queuePaused
    const hasLocalClearable = !isHarness && items.some(item => !item.sending && !item.unconfirmed)

    const cancelEdit = () => {
      setEditingId(null)
      setEditText('')
      setSavingEdit(false)
      props.onFocusComposer?.()
    }

    const saveEdit = (item: UnifiedQueueItem) => {
      if (savingEdit) return
      const canSaveEmpty = !isHarness && item.attachmentCount > 0
      if (!editText.trim() && !canSaveEmpty) return
      const originKey = tabKey
      const originId = item.id
      setSavingEdit(true)
      void m.editQueueItem(tab, item.id, editText).then(ok => {
        if (!mountedRef.current || tabKeyRef.current !== originKey || editingIdRef.current !== originId) return
        setSavingEdit(false)
        if (ok) {
          setEditingId(null)
          setEditText('')
          props.onFocusComposer?.()
        }
      }, () => {
        if (!mountedRef.current || tabKeyRef.current !== originKey || editingIdRef.current !== originId) return
        setSavingEdit(false)
      })
    }

    return h('div', { className: 'agQueueDock', role: 'region', 'aria-label': t('agentQueueTitle', { count: items.length }) },
      h('div', { className: 'agQueueHead' },
        h('div', { className: 'agQueueTitleWrap' },
          h('span', { className: 'agQueueTitle' }, t('agentQueueTitle', { count: items.length })),
          showPaused ? h('span', { className: 'agQueuePausedBadge' }, t('agentQueuePaused')) : null),
        !isHarness ? h('div', { className: 'agQueueHeadActions' },
          showPaused ? h('button', {
            type: 'button',
            className: 'agQueueHeadBtn isPrimary',
            disabled: tabFrozen,
            onClick: () => m.resumeQueue(tab),
          }, t('agentQueueResume')) : null,
          hasLocalClearable ? h('button', {
            type: 'button',
            className: 'agQueueHeadBtn',
            onClick: () => m.clearQueue(tab),
          }, t('agentQueueClear')) : null) : null),
      tab.queueError ? h('div', { className: 'agQueueRowError', role: 'alert' }, t('agentQueueActionFailed'), ` · ${tab.queueError}`) : null,
      h('div', { className: 'agQueueList' },
        ...items.map((item, idx) => {
          const isEditing = editingId === item.id
          const itemBusy = item.sending || !!item.busyOp || (isEditing && savingEdit)
          const editDisabled = itemBusy || item.unconfirmed || (isHarness && (tabFrozen || item.attachmentCount > 0 || !!item.truncated))
          const steerDisabled = itemBusy || item.unconfirmed || (!isHarness && tabFrozen)
          const removeDisabled = itemBusy || item.unconfirmed
          const displayPreview = item.text.replace(/\s+/gu, ' ').trim() || (item.attachmentCount > 0 ? `[${item.attachmentCount}]` : '…')

          if (isEditing) {
            return h('div', { key: item.id, className: 'agQueueRow isEditing' },
              h('span', { className: 'agQueueIndex' }, String(idx + 1)),
              h('div', { className: 'agQueueEditBox' },
                h('textarea', {
                  ref: editRef,
                  rows: 2,
                  maxLength: 65536,
                  className: 'agQueueEditInput',
                  'aria-label': t('agentQueueEdit'),
                  value: editText,
                  disabled: savingEdit,
                  onChange: (e: Event) => setEditText((e.target as HTMLTextAreaElement).value),
                  onKeyDown: (e: KeyboardEvent) => {
                    if (e.isComposing) return
                    if (e.key === 'Escape') {
                      e.preventDefault()
                      e.stopPropagation()
                      cancelEdit()
                    } else if (e.key === 'Enter' && !e.shiftKey && !e.metaKey && !e.ctrlKey) {
                      e.preventDefault()
                      saveEdit(item)
                    }
                  },
                }),
                isHarness && items.length > 1
                  ? h('div', { className: 'agQueueEditHint' }, t('agentQueueEditHarnessHint'))
                  : null),
              h('div', { className: 'agQueueActions' },
                h('button', {
                  type: 'button',
                  className: 'agIconBtn isSm',
                  title: t('save'),
                  'aria-label': t('save'),
                  disabled: savingEdit || (!editText.trim() && !(item.attachmentCount > 0 && !isHarness)),
                  onClick: () => saveEdit(item),
                }, icons.check(12)),
                h('button', {
                  type: 'button',
                  className: 'agIconBtn isSm',
                  title: t('close'),
                  'aria-label': t('close'),
                  disabled: savingEdit,
                  onClick: cancelEdit,
                }, icons.close(11))))
          }

          return h('div', {
            key: item.id,
            className: 'agQueueRow' + (item.unconfirmed ? ' isUnconfirmed' : item.error ? ' isErr' : ''),
          },
          h('span', { className: 'agQueueIndex' }, String(idx + 1)),
          h('span', { className: 'agQueueText', title: item.text || undefined }, displayPreview),
          item.attachmentCount > 0 ? h('span', { className: 'agQueueMeta' }, icons.paperclip(10), String(item.attachmentCount)) : null,
          item.sending ? h('span', { className: 'agQueueMeta isActive' }, t('agentQueueSending'))
            : item.unconfirmed ? h('span', { className: 'agQueueMeta isWarn' }, t('agentQueueUnconfirmed'))
              : item.error ? h('span', { className: 'agQueueMeta isErr', title: item.error }, '!') : null,
          h('div', { className: 'agQueueActions' },
            canSteer ? h('button', {
              type: 'button',
              className: 'agQueueSteerBtn',
              title: t('agentQueueSteer'),
              'aria-label': t('agentQueueSteer'),
              disabled: steerDisabled,
              onClick: () => void m.steerQueueItem(tab, item.id),
            }, icons.send(10), h('span', null, t('agentQueueSteer'))) : null,
            h('button', {
              type: 'button',
              className: 'agIconBtn isSm',
              title: t('agentQueueEdit'),
              'aria-label': t('agentQueueEdit'),
              disabled: editDisabled,
              onClick: () => {
                setEditingId(item.id)
                setEditText(item.text)
              },
            }, icons.edit(11)),
            h('button', {
              type: 'button',
              className: 'agIconBtn isSm',
              title: t('agentQueueRemove'),
              'aria-label': t('agentQueueRemove'),
              disabled: removeDisabled,
              onClick: () => void m.removeQueueItem(tab, item.id),
            }, icons.close(11))))
        })))
  }
}
