import { localeNamespace, type Translate } from '../client-locale.js'
import type { ClientReact, RemoteStatus, TaskNotificationsPreference } from '../client/types.js'
import type { StatusFeed } from '../status-stream.js'
import { AgentManager, type AgentStreamOpener, type Control } from './model.js'
import { agentPage } from './view.js'
import { AgentAlerts, keyOf } from './watch.js'

const panel = 'ds-harness-remote.agents'

// Older foreground hosts have no attention feed. Keep watching those here too.
function notifyingHost(status?: RemoteStatus): string | undefined {
  return status?.mode === 'remote' && status.connected && status.attention?.hostId === status.target?.deviceId
    ? status.target?.deviceId : undefined
}

export function installAgents(ctx: {
  slots: {
    inject(name: string, factory: () => unknown): void
    register(options: Record<string, unknown>, component: unknown): unknown
  }
  get<T>(name: string): T | undefined
  effect(effect: () => () => void, label: string): void
}, React: ClientReact, control: Control, feed: StatusFeed<RemoteStatus>, t: Translate,
preference: TaskNotificationsPreference, remote: () => void, openStream?: AgentStreamOpener) {
  const h = React.createElement
  let scope: string | undefined
  let model: AgentManager | undefined
  let overlay = false
  let hasMainSlot = false
  const alerts = new AgentAlerts()
  let revision = 0
  const listeners = new Set<() => void>()
  const publish = () => {
    revision++
    for (const listener of listeners) listener()
  }
  const subscribe = (fn: () => void) => {
    listeners.add(fn)
    return () => { listeners.delete(fn) }
  }
  const snapshot = () => revision
  const useManager = () => {
    React.useSyncExternalStore(subscribe, snapshot)
    return model
  }
  const alertsEnabled = (status?: RemoteStatus) =>
    status?.taskNotificationsEnabled !== false && preference.read()
  const show = () => {
    if (hasMainSlot) {
      try {
        const layout = ctx.get<{ selectPanel(id: string): void }>('layout')
        if (layout?.selectPanel) { layout.selectPanel(panel); return }
      } catch { /* Older clients may lack the main slot. */ }
    }
    overlay = true
    publish()
  }
  ctx.effect(() => {
    let stop: (() => void) | undefined
    const reset = () => {
      stop?.()
      model?.close()
      model = undefined
      scope = undefined
      alerts.clear()
      overlay = false
    }
    const unsubscribe = feed.subscribe(status => {
      if (scope === status.agentScope) {
        if (model && alerts.prune(model.watch, notifyingHost(status), alertsEnabled(status))) publish()
        return
      }
      reset()
      scope = status.agentScope
      if (scope) {
        let storage: Storage | undefined
        try { storage = window.localStorage } catch { /* Optional. */ }
        model = new AgentManager(scope, control, target => {
          const current = feed.getSnapshot()
          // The foreground host already has its own attention notifications.
          if (notifyingHost(current) !== target.hostId && alertsEnabled(current)) alerts.add(target)
        }, storage, openStream)
        const active = model
        stop = active.subscribe(() => {
          alerts.prune(active.watch, notifyingHost(feed.getSnapshot()), alertsEnabled(feed.getSnapshot()))
          publish()
        })
      }
      publish()
    })
    const unlisten = preference.subscribe(() => { alerts.clear(); publish() })
    return () => { unsubscribe(); unlisten(); reset(); listeners.clear() }
  }, 'ds-harness-remote: agent watches')

  const Page = agentPage(React, t, () => { overlay = false; publish(); remote() })
  function Main() {
    const active = useManager()
    return active ? h(Page, { key: scope, model: active }) : h('div', {
      style: {
        height: '100%', display: 'grid', placeItems: 'center', padding: 24,
        background: 'var(--dsw-alias-bg-layer-1, Canvas)', color: 'var(--dsw-alias-label-primary, CanvasText)',
      },
    }, h('div', {
      style: {
        maxWidth: 380, textAlign: 'center', padding: '28px 24px', borderRadius: 16,
        border: '1px solid var(--dsw-alias-border-l2, #8883)',
        background: 'var(--dsw-alias-bg-layer-2, Canvas)', display: 'grid', gap: 12, justifyItems: 'center',
      },
    },
    h('svg', { width: 32, height: 32, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.5, style: { opacity: 0.7 } },
      h('rect', { x: 3, y: 4, width: 18, height: 14, rx: 3 }),
      h('path', { d: 'M8 9l3 2.5L8 14m5 0h3M12 18v3m-4 0h8' })),
    h('strong', { style: { fontSize: 16 } }, t('agents')),
    h('p', { style: { margin: 0, fontSize: 13, color: 'var(--dsw-alias-label-secondary, #666)', lineHeight: 1.5 } }, t('agentLogin')),
    h('button', {
      type: 'button',
      onClick: () => { overlay = false; publish(); remote() },
      style: {
        marginTop: 4, padding: '8px 16px', borderRadius: 8, border: 0, cursor: 'pointer', font: 'inherit', fontSize: 13, fontWeight: 500,
        background: 'var(--dsw-alias-brand-primary, #365fdb)', color: '#fff',
      },
    }, t('remoteTitle'))))
  }
  function Icon({ size }: { size: number }) {
    const active = useManager()
    const count = active ? [...active.watch.jobs.values()].filter(j => !j.offline && j.status === 'needs_user_input').length : 0
    const badgeText = count > 99 ? '99+' : String(count)
    return h('span', {
      title: count ? `${t('agents')} · ${t('agentNeedsCount', { count })}` : t('agents'),
      style: { position: 'relative', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', width: size, height: size },
    },
    h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round' },
      h('rect', { x: 3, y: 3, width: 18, height: 14, rx: 3 }),
      h('path', { d: 'M8 7l3 3-3 3m5 0h4M12 17v4m-5 0h10' })),
    count ? h('span', {
      'aria-label': t('agentNeedsCount', { count }),
      style: {
        position: 'absolute', top: -5, right: -7, minWidth: 15, height: 15, padding: '0 4px',
        boxSizing: 'border-box', borderRadius: 999, display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
        background: 'var(--dsw-alias-state-danger-primary, #c43f39)', color: '#fff',
        border: '1.5px solid var(--dsw-alias-bg-layer-2, Canvas)',
        fontSize: 10, fontWeight: 700, lineHeight: 1, fontVariantNumeric: 'tabular-nums',
      },
    }, badgeText) : null)
  }
  function Overlay() {
    const active = useManager()
    const isOpen = overlay
    React.useEffect(() => {
      if (!isOpen) return
      const onKey = (event: KeyboardEvent) => {
        if (event.key === 'Escape' && !event.defaultPrevented && !event.isComposing) {
          event.preventDefault()
          overlay = false
          publish()
        }
      }
      window.addEventListener('keydown', onKey)
      return () => window.removeEventListener('keydown', onKey)
    }, [isOpen])
    if (overlay) return h('div', {
      className: 'dshRemoteBackdrop',
      onMouseDown: (e: Event) => { if (e.target === e.currentTarget) { overlay = false; publish() } },
    }, h('div', {
      role: 'dialog',
      'aria-modal': 'true',
      'aria-label': t('agents'),
      style: {
        width: 'min(1280px, 95vw)', height: 'min(860px, 90vh)', display: 'flex', flexDirection: 'column',
        borderRadius: 14, overflow: 'hidden', border: '1px solid var(--dsw-alias-border-l2, #8883)',
        background: 'var(--dsw-alias-bg-layer-1, Canvas)', boxShadow: '0 24px 64px rgba(0,0,0,.35)',
      },
    },
    h('div', {
      style: {
        display: 'flex', alignItems: 'center', justifyContent: 'flex-end', padding: '6px 10px',
        borderBottom: '1px solid var(--dsw-alias-border-l2, #8883)', background: 'var(--dsw-alias-bg-layer-2, Canvas)',
      },
    }, h('button', {
      type: 'button',
      'aria-label': t('close'),
      onClick: () => { overlay = false; publish() },
      style: {
        width: 28, height: 28, border: 0, borderRadius: 7, background: 'transparent', cursor: 'pointer',
        color: 'var(--dsw-alias-label-secondary, #666)', fontSize: 18, lineHeight: 1,
      },
    }, '×')),
    h('div', { style: { flex: 1, minHeight: 0 } }, h(Main, null))))
    const item = alerts.first(active?.watch)
    if (!active || !item) return null
    const label = active.tabs.get(keyOf(item))?.title || item.sessionId
    return h('div', { className: 'dshRemoteTaskNotice dshRemoteAgentNotice', role: 'status' },
      h('style', null, ':has(.dshRemoteTaskNotice:not(.dshRemoteAgentNotice)) .dshRemoteAgentNotice{bottom:124px}'),
      h('strong', { style: { display: 'flex', alignItems: 'center', gap: 6 } },
        h('span', {
          style: {
            width: 8, height: 8, borderRadius: '50%', flex: '0 0 auto',
            background: 'var(--dsw-alias-state-warn-primary, #db8f2c)',
          },
        }),
        t('agentNeeds')),
      h('p', null, `${item.backend} · ${item.hostId} · ${label}`),
      h('div', null,
        h('button', {
          type: 'button',
          onClick: () => { alerts.dismiss(item); publish() },
        }, t('taskNotifyDismiss')),
        h('button', {
          type: 'button',
          style: {
            background: 'var(--dsw-alias-brand-primary, #365fdb)', color: '#fff', borderColor: 'transparent',
          },
          onClick: () => {
            alerts.dismiss(item)
            active.open(item, item.sessionId)
            show()
          },
        }, t('taskNotifyOpen'))))
  }
  ctx.slots.inject('main', () => {
    hasMainSlot = true
    return ctx.slots.register({ name: 'main', key: panel, locale: localeNamespace }, Main)
  })
  ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
    name: 'sidebar.panellist', id: panel, order: 20, locale: localeNamespace, label: () => t('agents'),
  }, Icon))
  ctx.slots.inject('shell.overlay', () => ctx.slots.register({ name: 'shell.overlay', id: panel }, Overlay))
  return show
}
