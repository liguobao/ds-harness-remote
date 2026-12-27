import type { Translate } from '../client-locale.js'
import type { OAuthProviderInfo } from '../server-api.js'
import type { ClientReact, OAuthQrSession } from './types.js'

export function orderedQrProviders(items: OAuthProviderInfo[], preferred?: string): OAuthProviderInfo[] {
  const order = preferred === 'zhihu'
    ? ['zhihu', 'qq', 'github', 'google', 'dsbot']
    : ['google', 'github', 'zhihu', 'qq', 'dsbot']
  const rank = (id: string): number => order.includes(id) ? order.indexOf(id) : order.length
  return items.filter(item => item.qrStartUrl != null).sort((a, b) => rank(a.id) - rank(b.id))
}

export function qrLoginTabs(providers: OAuthProviderInfo[], pairingAvailable: boolean): (OAuthProviderInfo | 'device_pairing')[] {
  if (!pairingAvailable) return providers
  const tabs: (OAuthProviderInfo | 'device_pairing')[] = [...providers]
  const bot = providers.findIndex(provider => provider.id === 'dsbot')
  tabs.splice(bot < 0 ? tabs.length : bot, 0, 'device_pairing')
  return tabs
}

export interface LoginTabTarget {
  id: string
  disabled?: boolean
  select(): void
}

/**
 * Roving focus for login tabs: Left/Right (and Up/Down) move to the previous
 * or next enabled tab, Home/End jump to the ends. Selection follows focus so
 * the active tab is the panel that Tab enters next.
 */
export function handleLoginTabKeyDown(
  event: { key: string; preventDefault(): void },
  tabs: LoginTabTarget[],
  activeId: string | undefined,
): void {
  if (tabs.length === 0) return
  const current = Math.max(0, tabs.findIndex(tab => tab.id === activeId))
  const enabled = tabs.filter(tab => tab.disabled !== true)
  if (enabled.length === 0) return
  let target: LoginTabTarget | undefined
  switch (event.key) {
    case 'ArrowRight':
    case 'ArrowDown':
      target = enabled[(enabled.findIndex(tab => tab.id === tabs[current]?.id) + 1 + enabled.length) % enabled.length]
      break
    case 'ArrowLeft':
    case 'ArrowUp':
      target = enabled[(Math.max(0, enabled.findIndex(tab => tab.id === tabs[current]?.id)) - 1 + enabled.length) % enabled.length]
      break
    case 'Home':
      target = enabled[0]
      break
    case 'End':
      target = enabled[enabled.length - 1]
      break
    default:
      return
  }
  if (target === undefined) return
  event.preventDefault()
  target.select()
  document.getElementById(target.id)?.focus()
}

export function loginLoading(React: ClientReact, label: string): unknown {
  return React.createElement('div', { className: 'dshRemoteLoginProgress', role: 'status' },
    React.createElement('span', { className: 'dshRemoteLoginLoader', 'aria-hidden': true }), label)
}

export function loginQrPlaceholder(React: ClientReact, label: string): unknown {
  return React.createElement('div', { className: 'dshRemoteQrPlaceholder' }, loginLoading(React, label))
}

export function loginQr(React: ClientReact, t: Translate, props: {
  tab: string
  scanLabel: string
  session: OAuthQrSession | undefined
  image: string | undefined
  expired: boolean
  failed: boolean
  reason: string | undefined
  disabled: boolean
  retry(): void
}): unknown {
  const { tab, scanLabel, session, image, failed, expired } = props
  const panel = { className: 'dshRemoteQrLogin', role: 'tabpanel', id: `${tab}-panel`, 'aria-labelledby': `${tab}-tab` }
  if (failed || expired) {
    return React.createElement('div', panel,
      React.createElement('div', { className: 'dshRemoteQrInstructions' },
        React.createElement('strong', null, scanLabel),
        React.createElement('p', { className: failed ? 'dshRemoteError' : undefined, role: failed ? 'alert' : 'status' },
          expired ? t('qrLoginExpired') : props.reason || t('qrLoginFailed'))),
      React.createElement('button', {
        type: 'button', className: 'dshRemoteReconnect dshRemoteSave', disabled: props.disabled, onClick: props.retry,
      }, t(expired ? 'refreshQrCode' : 'retryLoginProviders')))
  }
  const ready = session !== undefined && image !== undefined
  return React.createElement('div', panel,
    ready ? React.createElement('a', {
      className: 'dshRemoteQrOpen', href: session.scanUrl, target: '_blank', rel: 'noopener noreferrer',
      'aria-label': t('openInBrowser'),
    },
      React.createElement('img', { src: image, width: 200, height: 200, alt: scanLabel }),
      React.createElement('span', null, t('openInBrowser'), ' ↗'))
      : loginQrPlaceholder(React, t('checkingConnection')),
    React.createElement('div', { className: 'dshRemoteQrInstructions' },
      React.createElement('strong', null, scanLabel),
      React.createElement('p', null, t('scanLoginHint'))),
    React.createElement('div', { className: 'dshRemoteLoginProgress', role: 'status' },
      ready ? React.createElement('span', { className: 'dshRemoteLoginSpinner', 'aria-hidden': true }) : null,
      ready ? t('loginWaitingAuthorization') : null))
}
