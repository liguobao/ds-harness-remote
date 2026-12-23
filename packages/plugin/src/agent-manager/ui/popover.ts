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
    const defaultActiveIdx = props.searchable ? 0 : -1
    const [open, setOpen] = React.useState(false)
    const [query, setQuery] = React.useState('')
    const [activeIdx, setActiveIdx] = React.useState(defaultActiveIdx)
    const [fixedStyle, setFixedStyle] = React.useState<Record<string, string | number> | undefined>(undefined)
    const wrapRef = React.useRef<HTMLDivElement | null>(null)
    const triggerRef = React.useRef<HTMLButtonElement | null>(null)
    const menuRef = React.useRef<HTMLDivElement | null>(null)
    const listRef = React.useRef<HTMLDivElement | null>(null)
    const inputRef = React.useRef<HTMLInputElement | null>(null)
    const cbOriginRef = React.useRef<{ left: number; top: number } | null>(null)
    const onOpenChangeRef = React.useRef(props.onOpenChange)
    onOpenChangeRef.current = props.onOpenChange

    const setOpenState = React.useCallback((next: boolean) => {
      setOpen(next)
      if (!next) {
        setQuery('')
        setActiveIdx(props.searchable ? 0 : -1)
        setFixedStyle(undefined)
        cbOriginRef.current = null
      } else {
        setActiveIdx(props.searchable ? 0 : -1)
        cbOriginRef.current = null
      }
      onOpenChangeRef.current?.(next)
    }, [props.searchable])

    React.useEffect(() => {
      if (props.disabled && open) setOpenState(false)
    }, [props.disabled, open, setOpenState])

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

    const updateFixedPosition = React.useCallback(() => {
      if (!props.fixed || !triggerRef.current || !menuRef.current) return
      const triggerRect = triggerRef.current.getBoundingClientRect()
      const menuRect = menuRef.current.getBoundingClientRect()
      // Measure the containing block origin once while positioned at (0, 0) so
      // ancestor containment (e.g. `.dshAgents { container-type: inline-size }`)
      // never shifts or clips the popover.
      if (!cbOriginRef.current) {
        cbOriginRef.current = { left: menuRect.left, top: menuRect.top }
      }
      const cb = cbOriginRef.current
      const rootEl = typeof triggerRef.current.closest === 'function'
        ? triggerRef.current.closest('.dshAgents') as HTMLElement | null
        : null
      const rootRect = rootEl?.getBoundingClientRect()
      const bLeft = rootRect ? rootRect.left : 0
      const bTop = rootRect ? rootRect.top : 0
      const bRight = rootRect ? rootRect.right : window.innerWidth
      const bBottom = rootRect ? rootRect.bottom : window.innerHeight
      const maxH = Math.max(120, bBottom - bTop - 16)
      const menuW = Math.max(menuRect.width || 0, props.minWidth ?? 180, 160)
      const menuH = Math.min(menuRect.height || 260, maxH)
      const openUp = props.placement === 'up' || (bBottom - triggerRect.bottom < menuH + 8 && triggerRect.top - bTop > menuH + 8)
      const alignRight = props.align === 'right'
      let vpLeft = alignRight ? triggerRect.right - menuW : triggerRect.left
      vpLeft = Math.max(bLeft + 8, Math.min(vpLeft, bRight - menuW - 8))
      const vpTop = openUp
        ? Math.max(bTop + 8, triggerRect.top - menuH - 4)
        : Math.min(triggerRect.bottom + 4, Math.max(bTop + 8, bBottom - menuH - 8))
      setFixedStyle({
        position: 'fixed',
        left: vpLeft - cb.left,
        top: vpTop - cb.top,
        bottom: 'auto',
        right: 'auto',
        maxHeight: maxH,
        visibility: 'visible',
        zIndex: 80,
      })
    }, [props.fixed, props.minWidth, props.placement, props.align])

    React.useEffect(() => {
      if (!open || !props.fixed) return
      updateFixedPosition()
    }, [open, props.fixed, updateFixedPosition, filtered.length])

    React.useEffect(() => {
      if (!open) return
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
    }, [open, props.fixed, setOpenState])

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

    const handleKeyNav = (event: KeyboardEvent, allowEnterSelect: boolean) => {
      if (event.isComposing || !enabledIndices.length) return
      if (event.key === 'ArrowDown') {
        event.preventDefault()
        setActiveIdx(prev => prev < 0 ? 0 : (prev + 1) % enabledIndices.length)
      } else if (event.key === 'ArrowUp') {
        event.preventDefault()
        setActiveIdx(prev => prev < 0 ? enabledIndices.length - 1 : (prev - 1 + enabledIndices.length) % enabledIndices.length)
      } else if ((allowEnterSelect || activeIdx >= 0) && activeIdx >= 0 && event.key === 'Enter') {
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
          if (open && (event.key === 'ArrowDown' || event.key === 'ArrowUp' || (event.key === 'Enter' && activeIdx >= 0))) {
            handleKeyNav(event, activeIdx >= 0)
          }
        },
      }, props.trigger),
      open ? h('div', {
        ref: menuRef,
        className: `agPopover ${props.fixed ? '' : `${placement === 'up' ? 'isUp' : 'isDown'} ${align === 'right' ? 'isRight' : 'isLeft'}`}`,
        role: 'menu',
        style: {
          ...(props.minWidth ? { minWidth: props.minWidth } : {}),
          ...(props.fixed
            ? (fixedStyle ?? { position: 'fixed', left: 0, top: 0, right: 'auto', bottom: 'auto', visibility: 'hidden', zIndex: 80 })
            : {}),
        },
        onClick: (event: Event) => event.stopPropagation(),
        onKeyDown: (event: KeyboardEvent) => {
          if (event.target === inputRef.current) return
          handleKeyNav(event, activeIdx >= 0)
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
            const isActive = activeIdx >= 0 && enabledPos >= 0 && enabledPos === (activeIdx % Math.max(1, enabledIndices.length))
            return h(React.Fragment, { key: opt.id },
              opt.separatorBefore ? h('div', { className: 'agPopSep', role: 'separator' }) : null,
              showGroup ? h('div', { className: 'agPopGroupLabel' }, opt.group) : null,
              h('button', {
                type: 'button',
                role: 'menuitem',
                disabled: opt.disabled,
                className: 'agPopItem'
                  + (isActive ? ' isActive' : '')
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
