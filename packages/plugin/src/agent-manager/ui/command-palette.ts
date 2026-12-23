import type { Translate } from '../../client-locale.js'
import type { ClientReact } from '../../client/types.js'
import type { IconSet } from './icons.js'
import { filterCommandPaletteItems, type CommandPaletteItem } from './shared.js'

export type CommandPaletteProps = {
  open: boolean
  items: CommandPaletteItem[]
  onClose: () => void
}

const GROUP_ORDER: ReadonlyArray<CommandPaletteItem['group']> = [
  'attention',
  'favorites',
  'sessions',
  'workspaces',
  'commands',
]

export function createCommandPalette(React: ClientReact, t: Translate, icons: IconSet) {
  const h = React.createElement

  const groupLabel = (group: CommandPaletteItem['group']): string => {
    switch (group) {
      case 'attention': return t('agentCmdKGroupAttention')
      case 'favorites': return t('agentCmdKGroupFavorites')
      case 'sessions': return t('agentCmdKGroupSessions')
      case 'workspaces': return t('agentCmdKGroupWorkspaces')
      case 'commands': return t('agentCmdKGroupCommands')
    }
  }

  return function CommandPalette(props: CommandPaletteProps) {
    const [wasOpen, setWasOpen] = React.useState(props.open)
    const [query, setQuery] = React.useState('')
    const [activeIdx, setActiveIdx] = React.useState(0)
    const inputRef = React.useRef<HTMLInputElement | null>(null)
    const listRef = React.useRef<HTMLDivElement | null>(null)

    if (props.open !== wasOpen) {
      setWasOpen(props.open)
      setQuery('')
      setActiveIdx(0)
    }

    React.useEffect(() => {
      if (props.open) {
        requestAnimationFrame(() => inputRef.current?.focus())
      }
    }, [props.open])

    React.useEffect(() => {
      if (!props.open || !listRef.current) return
      const activeEl = listRef.current.querySelector('.isActive')
      if (activeEl && typeof (activeEl as HTMLElement).scrollIntoView === 'function') {
        ;(activeEl as HTMLElement).scrollIntoView({ block: 'nearest' })
      }
    }, [props.open, activeIdx])

    if (!props.open) return null

    const filtered = filterCommandPaletteItems(props.items, query)
    const ordered: CommandPaletteItem[] = []
    for (const group of GROUP_ORDER) {
      for (const item of filtered) {
        if (item.group === group) ordered.push(item)
      }
    }
    const clampedIdx = ordered.length ? Math.min(activeIdx, ordered.length - 1) : 0

    const stateDot = (item: CommandPaletteItem) => {
      if (item.group === 'commands') return icons.command(12)
      if (item.group === 'favorites') return icons.star(11, true)
      if (item.group === 'workspaces') return icons.folder(12)
      if (item.state === 'needs_user_input') return h('span', { className: 'agDot isNeeds' })
      if (item.state === 'failed') return h('span', { className: 'agDot isFailed' })
      if (item.state === 'running') return h('span', { className: 'agDot isRunning' })
      if (item.state === 'idle') return h('span', { className: 'agDot isIdle' })
      if (item.state === 'unknown') return h('span', { className: 'agDot' })
      if (item.state === 'unavailable') return h('span', { className: 'agDot isUnavailable' })
      return h('span', { className: 'agDot isOffline' })
    }

    let lastGroup: CommandPaletteItem['group'] | undefined

    return h('div', {
      className: 'agBackdrop',
      onMouseDown: (e: Event) => { if (e.target === e.currentTarget) props.onClose() },
    },
    h('div', {
      className: 'agPalette',
      role: 'dialog',
      'aria-modal': 'true',
      'aria-label': t('agentCmdKTrigger'),
    },
    h('div', { className: 'agPaletteHead' },
      icons.search(14),
      h('input', {
        ref: inputRef,
        type: 'text',
        className: 'agPaletteInput',
        placeholder: t('agentCmdKPlaceholder'),
        value: query,
        onChange: (e: Event) => {
          setQuery((e.target as HTMLInputElement).value)
          setActiveIdx(0)
        },
        onKeyDown: (e: KeyboardEvent) => {
          if (e.isComposing) return
          if (e.key === 'Escape') {
            e.preventDefault()
            e.stopPropagation()
            props.onClose()
          } else if (e.key === 'ArrowDown' && ordered.length > 0) {
            e.preventDefault()
            setActiveIdx(prev => (prev + 1) % ordered.length)
          } else if (e.key === 'ArrowUp' && ordered.length > 0) {
            e.preventDefault()
            setActiveIdx(prev => (prev - 1 + ordered.length) % ordered.length)
          } else if (e.key === 'Enter' && ordered.length > 0) {
            e.preventDefault()
            const chosen = ordered[clampedIdx]
            if (chosen) {
              props.onClose()
              chosen.onSelect()
            }
          }
        },
      }),
      h('kbd', { className: 'agKbd' }, 'Esc')),
    h('div', { className: 'agPaletteList', ref: listRef, role: 'listbox' },
      ordered.length === 0
        ? h('div', { className: 'agPaletteEmpty' }, t('agentCmdKNoResults'))
        : ordered.map((item, idx) => {
          const showGroup = item.group !== lastGroup
          lastGroup = item.group
          const isActive = idx === clampedIdx
          return h(React.Fragment, { key: item.id },
            showGroup ? h('div', { className: 'agPaletteGroup' }, groupLabel(item.group)) : null,
            h('button', {
              type: 'button',
              role: 'option',
              'aria-selected': isActive,
              className: 'agPaletteRow' + (isActive ? ' isActive' : ''),
              onMouseEnter: () => setActiveIdx(idx),
              onClick: () => {
                props.onClose()
                item.onSelect()
              },
            },
            stateDot(item),
            h('span', { className: 'agPaletteMain' }, item.title),
            item.subtitle ? h('span', { className: 'agPaletteSub' }, item.subtitle) : null,
            item.shortcut ? h('kbd', { className: 'agKbd' }, item.shortcut) : null))
        }))))
  }
}
