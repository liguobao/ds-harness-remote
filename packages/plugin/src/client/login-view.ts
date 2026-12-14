import type { Translate } from '../client-locale.js'
import type { ClientReact, OAuthQrSession } from './types.js'

export function loginProgress(React: ClientReact, label: string, reserved = false): unknown {
  return React.createElement('div', { className: 'dshRemoteLoginProgress', role: 'status', 'aria-hidden': reserved },
    React.createElement('span', { className: 'dshRemoteLoginSpinner', 'aria-hidden': true }), label)
}

export function qrPlaceholder(React: ClientReact, t: Translate): unknown {
  return React.createElement('div', { className: 'dshRemoteQrPlaceholder', 'aria-busy': true },
    loginProgress(React, t('checkingConnection')))
}

export function oauthQr(React: ClientReact, t: Translate, session: OAuthQrSession | undefined, image: string | undefined, label: string): unknown {
  const ready = session !== undefined && image !== undefined
  return React.createElement(ready ? 'a' : 'div', {
    className: 'dshRemoteQrOpen',
    ...(ready ? { href: session.scanUrl, target: '_blank', rel: 'noopener noreferrer', 'aria-label': t('openInBrowser') } : {}),
  }, ready ? React.createElement('img', { src: image, width: 184, height: 184, alt: label }) : qrPlaceholder(React, t),
  React.createElement('span', { 'aria-hidden': !ready }, t('openInBrowser'), ' ↗'))
}
