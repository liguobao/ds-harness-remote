import type { ClientReact } from '../../client/types.js'
import type { IconSet } from './icons.js'

export type PopoverMenuOption = {
  id: string
  label: string
  description?: string
  group?: string
  selected?: boolean
  disabled?: boolean
  danger?: boolean
  warn?: boolean
  icon?: unknown
  separatorBefore?: boolean
  onSelect: () => void
}

export type PopoverMenuProps = {
  trigger: unknown
  triggerClassName?: string
  triggerTitle?: string
  triggerAriaLabel?: string
  disabled?: boolean
  placement?: 'up' | 'down'
  align?: 'left' | 'right'
  fixed?: boolean
  searchable?: boolean
  searchPlaceholder?: string
  emptyText?: string
  options: PopoverMenuOption[]
  footer?: unknown
  minWidth?: number
  onOpenChange?: (open: boolean) => void
}

export function createPopover(React: ClientReact, icons: IconSet) {
  const h = React.createElement

  return function PopoverMenu(props: PopoverMenuProps) {
    const [open, setOpen] = React.useState(false)
    const [query, setQuery] = React.useState('')
    const [activeIdx, setActiveIdx] = React.useState(0)
    const [fixedStyle, setFixedStyle] = React.useState<Record<string, string | number> | undefined>(undefined)
    const wrapRef = React.useRef<HTMLDivElement | null>(null)
    const triggerRef = React.useRef<HTMLButtonElement | null>(null)
    const listRef = React.useRef<HTMLDivElement | null>(null)
    const inputRef = React.useRef<HTMLInputElement | null>(null)
    const onOpenChangeRef = React.useRef(props.onOpenChange)
    onOpenChangeRef.current = props.onOpenChange

    const setOpenState = React.useCallback((next: boolean) => {
      setOpen(next)
      if (!next) {
        setQuery('')
        setActiveIdx(0)
        setFixedStyle(undefined)
      }
      onOpenChangeRef.current?.(next)
    }, [])

    React.useEffect(() => {
      if (props.disabled && open) setOpenState(false)
    }, [props.disabled, open, setOpenState])

    const updateFixedPosition = React.useCallback(() => {
      if (!props.fixed || !triggerRef.current) return
      const rect = triggerRef.current.getBoundingClientRect()
      const menuW = Math.max(props.minWidth ?? 180, 160)
      const estH = 260
      const openUp = props.placement === 'up' || (window.innerHeight - rect.bottom < estH && rect.top > estH)
      const alignRight = props.align === 'right'
      let left = alignRight ? rect.right - menuW : rect.left
      left = Math.max(8, Math.min(left, window.innerWidth - menuW - 8))
      const style: Record<string, string | number> = {
        position: 'fixed',
        left,
        top: openUp ? 'auto' : Math.min(rect.bottom + 4, window.innerHeight - 60),
        bottom: openUp ? Math.max(8, window.innerHeight - rect.top + 4) : 'auto',
        right: 'auto',
        zIndex: 80,
      }
      setFixedStyle(style)
    }, [props.fixed, props.minWidth, props.placement, props.align])

    React.useEffect(() => {
      if (!open) return
      if (props.fixed) updateFixedPosition()
      const onDown = (event: MouseEvent) => {
        if (wrapRef.current && !wrapRef.current.contains(event.target as Node)) {
          setOpenState(false)
        }
      }
      const onKey = (event: KeyboardEvent) => {
        if (event.key === 'Escape' && !event.isComposing) {
          event.preventDefault()
          event.stopPropagation()
          setOpenState(false)
        }
      }
      const onScrollOrResize = () => {
        if (props.fixed) setOpenState(false)
      }
      document.addEventListener('mousedown', onDown)
      document.addEventListener('keydown', onKey, true)
      if (props.fixed) {
        window.addEventListener('resize', onScrollOrResize)
        window.addEventListener('scroll', onScrollOrResize, true)
      }
      return () => {
        document.removeEventListener('mousedown', onDown)
        document.removeEventListener('keydown', onKey, true)
        if (props.fixed) {
          window.removeEventListener('resize', onScrollOrResize)
          window.removeEventListener('scroll', onScrollOrResize, true)
        }
      }
    }, [open, props.fixed, updateFixedPosition, setOpenState])

    React.useEffect(() => {
      if (open && props.searchable) {
        requestAnimationFrame(() => inputRef.current?.focus())
      }
    }, [open, props.searchable])

    React.useEffect(() => {
      if (!open || !listRef.current) return
      const activeEl = listRef.current.querySelector('.isActive')
      if (activeEl && typeof (activeEl as HTMLElement).scrollIntoView === 'function') {
        ;(activeEl as HTMLElement).scrollIntoView({ block: 'nearest' })
      }
    }, [open, activeIdx])

    const trimmed = query.trim().toLowerCase()
    const filtered = trimmed
      ? props.options.filter(opt =>
        opt.label.toLowerCase().includes(trimmed)
        || (opt.description ?? '').toLowerCase().includes(trimmed)
        || (opt.group ?? '').toLowerCase().includes(trimmed)
        || opt.id.toLowerCase().includes(trimmed))
      : props.options

    const enabledIndices = filtered
      .map((opt, idx) => (opt.disabled ? -1 : idx))
      .filter(idx => idx >= 0)

    const handleKeyNav = (event: KeyboardEvent, allowEnterSelect: boolean) => {
      if (event.isComposing || !enabledIndices.length) return
      if (event.key === 'ArrowDown') {
        event.preventDefault()
        setActiveIdx(prev => (prev + 1) % enabledIndices.length)
      } else if (event.key === 'ArrowUp') {
        event.preventDefault()
        setActiveIdx(prev => (prev - 1 + enabledIndices.length) % enabledIndices.length)
      } else if (allowEnterSelect && event.key === 'Enter') {
        event.preventDefault()
        const targetIdx = enabledIndices[activeIdx % enabledIndices.length]
        const opt = targetIdx !== undefined ? filtered[targetIdx] : undefined
        if (opt && !opt.disabled) {
          setOpenState(false)
          opt.onSelect()
        }
      }
    }

    const placement = props.placement ?? 'down'
    const align = props.align ?? 'left'
    let lastGroup: string | undefined

    return h('div', { className: 'agPopWrap', ref: wrapRef },
      h('button', {
        ref: triggerRef,
        type: 'button',
        className: (props.triggerClassName ?? 'agIconBtn') + (open ? ' isOpen' : ''),
        title: props.triggerTitle,
        'aria-label': props.triggerAriaLabel ?? props.triggerTitle,
        'aria-haspopup': 'menu',
        'aria-expanded': open,
        disabled: props.disabled,
        onClick: (event: Event) => {
          event.stopPropagation()
          setOpenState(!open)
        },
        onKeyDown: (event: KeyboardEvent) => {
          if (open && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
            handleKeyNav(event, false)
          }
        },
      }, props.trigger),
      open ? h('div', {
        className: `agPopover ${props.fixed ? '' : `${placement === 'up' ? 'isUp' : 'isDown'} ${align === 'right' ? 'isRight' : 'isLeft'}`}`,
        role: 'menu',
        style: {
          ...(props.minWidth ? { minWidth: props.minWidth } : {}),
          ...(fixedStyle ?? {}),
        },
        onClick: (event: Event) => event.stopPropagation(),
        onKeyDown: (event: KeyboardEvent) => {
          if (event.target === inputRef.current) return
          handleKeyNav(event, false)
        },
      },
      props.searchable ? h('input', {
        ref: inputRef,
        type: 'text',
        className: 'agPopSearch',
        placeholder: props.searchPlaceholder ?? '',
        value: query,
        onChange: (event: Event) => {
          setQuery((event.target as HTMLInputElement).value)
          setActiveIdx(0)
        },
        onKeyDown: (event: KeyboardEvent) => handleKeyNav(event, true),
      }) : null,
      h('div', { className: 'agPopList', ref: listRef },
        filtered.length === 0
          ? h('div', { className: 'agSidebarEmpty', style: { padding: '10px 8px', textAlign: 'center' } }, props.emptyText ?? '—')
          : filtered.map((opt, idx) => {
            const showGroup = !!opt.group && opt.group !== lastGroup
            lastGroup = opt.group
            const enabledPos = enabledIndices.indexOf(idx)
            const isActive = enabledPos >= 0 && enabledPos === (activeIdx % Math.max(1, enabledIndices.length))
            return h(React.Fragment, { key: opt.id },
              opt.separatorBefore ? h('div', { className: 'agPopSep', role: 'separator' }) : null,
              showGroup ? h('div', { className: 'agPopGroupLabel' }, opt.group) : null,
              h('button', {
                type: 'button',
                role: 'menuitem',
                disabled: opt.disabled,
                className: 'agPopItem'
                  + (isActive && (props.searchable || activeIdx > 0) ? ' isActive' : '')
                  + (opt.selected ? ' isSelected' : '')
                  + (opt.danger ? ' isDanger' : '')
                  + (opt.warn ? ' isWarn' : ''),
                onClick: () => {
                  setOpenState(false)
                  opt.onSelect()
                },
              },
              opt.icon !== undefined
                ? h('span', { className: 'agPopCheck', style: { color: opt.danger ? 'var(--ag-danger)' : opt.warn ? 'var(--ag-warn)' : 'var(--ag-muted)' } }, opt.icon)
                : opt.selected !== undefined
                  ? h('span', { className: 'agPopCheck' }, opt.selected ? icons.check(12) : null)
                  : null,
              h('span', { className: 'agPopItemBody' },
                h('span', null, opt.label),
                opt.description ? h('span', { className: 'agPopItemDesc' }, opt.description) : null)))
          })),
      props.footer ?? null) : null)
  }
}
