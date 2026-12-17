import type { Translate } from '../client-locale.js'
import type { ClientReact, OAuthQrSession } from './types.js'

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
