import type { Translate } from '../../client-locale.js'
import type { ClientReact } from '../../client/types.js'
import { uncertain, type AgentManager } from '../model.js'
import type { Target } from '../watch.js'
import type { IconSet } from './icons.js'

export type TabBarProps = {
  model: AgentManager
  hostLabel: (hostId: string) => string
  workspaceLabel: (target: Target) => string
}

export function createTabBar(React: ClientReact, t: Translate, icons: IconSet) {
  const h = React.createElement

  return function TabBar(props: TabBarProps) {
    const { model: m } = props
    if (m.tabs.size <= 1) return null

    const entries = [...m.tabs.entries()]
    return h('div', { className: 'agTabBar', role: 'tablist', 'aria-label': t('agentTabs') },
      ...entries.map(([key, tab]) => {
        const isActive = m.selected === key
        const isSession = !!tab.target.sessionId
        const job = isSession ? m.watch.jobs.get(key) : undefined
        const dotCls = !isSession
          ? ''
          : job?.offline
            ? 'isUnavailable'
            : job?.status === 'needs_user_input'
              ? 'isNeeds'
              : job?.status === 'failed'
                ? 'isFailed'
                : job?.status === 'running'
                  ? 'isRunning'
                  : m.unread.has(key)
                    ? 'isUnread'
                    : 'isIdle'
        const label = isSession ? tab.title : props.workspaceLabel(tab.target)
        const locked = tab.busy || uncertain(tab.receipt)
        const tooltip = `${props.hostLabel(tab.target.hostId)} · ${tab.target.backend} · ${props.workspaceLabel(tab.target)}\n${label}`
        return h('div', {
          key,
          role: 'tab',
          'aria-selected': isActive,
          className: 'agTab' + (isActive ? ' isActive' : ''),
          title: tooltip,
          onClick: () => { if (!isActive) m.open(tab.target, tab.title) },
          onMouseDown: (e: MouseEvent) => {
            if (e.button === 1 && !locked) {
              e.preventDefault()
              m.closeTab(tab)
            }
          },
        },
        dotCls ? h('span', { className: `agDot ${dotCls}`, 'aria-hidden': 'true' })
          : h('span', { className: 'agTabIcon', 'aria-hidden': 'true' }, icons.folder(11)),
        h('span', { className: 'agTabLabel' }, label),
        !locked ? h('button', {
          type: 'button',
          className: 'agTabClose',
          title: t('agentTabClose'),
          'aria-label': `${t('agentTabClose')}: ${label}`,
          onClick: (e: Event) => {
            e.stopPropagation()
            m.closeTab(tab)
          },
        }, icons.close(10)) : null)
      }))
  }
}
