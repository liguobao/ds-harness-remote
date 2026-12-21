import { createServerNotice } from './server-notice.js'
import { renderBodyPortal } from './portal.js'
import type { Translate } from '../client-locale.js'
import type { StatusFeed } from '../status-stream.js'
import { renderConnectionDetails } from './connection-details.js'
import type { ClientReact, PortalRenderer, RemoteStatus } from './types.js'

export function createRemoteSessionHeaderAction(React: ClientReact, portal?: PortalRenderer) {
  const ServerNotice = createServerNotice(React)
  function RemoteSessionHeaderAction(props: {
    control: <T>(endpoint: string, payload?: unknown) => Promise<T>
    statusFeed: StatusFeed<RemoteStatus>
    inline?: boolean
    onSignIn: () => void
    t: Translate
  }): unknown {
    const { t } = props
    const status = React.useSyncExternalStore(
      props.statusFeed.subscribe,
      props.statusFeed.getSnapshot,
      props.statusFeed.getSnapshot,
    )
    const [busy, setBusy] = React.useState(false)
    const [routeOpen, setRouteOpen] = React.useState(false)
    const connection = status?.mode === 'remote' ? status : status?.retainedConnection
    React.useEffect(() => {
      setRouteOpen(false)
    }, [status?.mode, connection?.target?.deviceId])
    const [hostReference, setHostReference] = React.useState<{ label: string; platform: string; deviceId: string; invocation: string } | undefined>(undefined)
    React.useEffect(() => {
      const onReference = (event: Event): void => {
        const detail = (event as CustomEvent).detail
        if (detail === null || typeof detail !== 'object') return
        if (typeof detail.label !== 'string' || typeof detail.platform !== 'string' || typeof detail.deviceId !== 'string' || typeof detail.invocation !== 'string') return
        setHostReference(detail)
      }
      window.addEventListener('dsh-remote-host-reference', onReference)
      return () => window.removeEventListener('dsh-remote-host-reference', onReference)
    }, [])

    React.useEffect(() => {
      if (status?.mode !== 'remote') return
      return hideLocalSessionActions()
    }, [status?.mode])

    React.useEffect(() => {
      document.documentElement.classList.toggle(
        'dshRemoteCodexTargetActive',
        status?.mode === 'remote' && status.backend === 'codex',
      )
      document.documentElement.classList.toggle(
        'dshRemoteCursorTargetActive',
        status?.mode === 'remote' && status.backend === 'cursor',
      )
      document.documentElement.classList.toggle(
        'dshRemoteAntigravityTargetActive',
        status?.mode === 'remote' && status.backend === 'antigravity',
      )
      document.documentElement.classList.toggle(
        'dshRemotePiTargetActive',
        status?.mode === 'remote' && status.backend === 'pi',
      )
      document.documentElement.classList.toggle(
        'dshRemoteOpencodeTargetActive',
        status?.mode === 'remote' && status.backend === 'opencode',
      )
      return () => {
        document.documentElement.classList.remove('dshRemoteCodexTargetActive')
        document.documentElement.classList.remove('dshRemoteCursorTargetActive')
        document.documentElement.classList.remove('dshRemoteAntigravityTargetActive')
        document.documentElement.classList.remove('dshRemotePiTargetActive')
        document.documentElement.classList.remove('dshRemoteOpencodeTargetActive')
      }
    }, [status?.mode, status?.backend])

    React.useEffect(() => {
      if (!routeOpen) return
      const closeOnEscape = (event: KeyboardEvent): void => {
        if (event.key === 'Escape') setRouteOpen(false)
      }
      document.addEventListener('keydown', closeOnEscape)
      return () => document.removeEventListener('keydown', closeOnEscape)
    }, [routeOpen])

    const renderHostReference = (): unknown => hostReference === undefined ? null : renderBodyPortal(portal, React.createElement('aside', { className: 'dshRemoteHostReferencePanel', role: 'dialog', 'aria-label': 'Remote Host' },
      React.createElement('header', null,
        React.createElement('strong', null, 'Remote Host'),
        React.createElement('button', { type: 'button', 'aria-label': t('close'), onClick: () => setHostReference(undefined) }, '×')),
      React.createElement('dl', null,
        React.createElement('div', null, React.createElement('dt', null, t('hostReferenceName')), React.createElement('dd', null, hostReference.label)),
        React.createElement('div', null, React.createElement('dt', null, t('hostReferenceSystem')), React.createElement('dd', null, hostReference.platform)),
        React.createElement('div', null, React.createElement('dt', null, t('hostReferenceDeviceId')), React.createElement('dd', { className: 'isMono' }, hostReference.deviceId)),
        React.createElement('div', null, React.createElement('dt', null, t('hostReferenceInvocation')), React.createElement('dd', { className: 'isMono' }, hostReference.invocation)))))
    if (!status || !connection) return renderHostReference()
    const exit = async (): Promise<void> => {
      setBusy(true)
      try {
        await props.control('mode.set', { mode: 'local' })
        if (status.mode === 'remote') window.location.reload()
      } finally {
        setBusy(false)
      }
    }
    const network = connection.network
    const transport = network?.webRtc?.mode ?? connection.transport ?? 'Disconnected'
    const networkLabel = transport === 'P2P'
      ? t('remoteNetworkP2p')
      : transport === 'TURN'
        ? t('remoteNetworkTurn')
        : transport === 'Relay'
          ? t('remoteNetworkRelay')
          : transport === 'LAN'
            ? t('remoteNetworkLan')
            : t('remoteNetworkOffline')
    const networkOnline = (status.mode === 'local' || status.connected === true) && transport !== 'Disconnected'
    const label = t(status.mode === 'remote' ? 'remoteModeLabel' : 'retainedConnectionLabel', { name: connection.target?.name ?? t('host') })
    return React.createElement('div', { className: `dshRemoteSessionHeader${props.inline ? ' dshRemoteHeaderSeat' : ''}`, role: 'status' },
      React.createElement('svg', {
        viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.7,
        strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true,
      }, React.createElement('rect', { x: 3, y: 4, width: 18, height: 13, rx: 2 }), React.createElement('path', { d: 'M8 21h8M12 17v4' })),
      React.createElement('span', { className: 'dshRemoteSessionTarget', title: label }, label),
      status.clientAuthRequired ? React.createElement('button', {
        type: 'button', className: 'dshRemoteNetwork isOffline', onClick: props.onSignIn,
      }, t('clientSignInAgain')) : React.createElement('button', {
        type: 'button',
        className: `dshRemoteNetwork${networkOnline ? ' isOnline' : ' isOffline'}`,
        title: networkLabel,
        'aria-haspopup': 'dialog',
        'aria-expanded': routeOpen,
        onClick: () => setRouteOpen(value => !value),
      }, React.createElement('i', { 'aria-hidden': true }), networkLabel),
      React.createElement(ServerNotice, {
        compact: true,
        offline: network !== undefined && network.controlChannelState !== 'open',
        linked: networkOnline, expiresAt: network?.recoveryExpiresAt, t,
      }),
      renderHostReference(),
      React.createElement('button', { type: 'button', className: 'dshRemoteHeaderExitLink', disabled: busy, onClick: () => void exit() },
        t(status.mode === 'remote' ? 'exitRemote' : 'disconnectRemote')),
      !routeOpen || !networkOnline ? null : renderBodyPortal(portal, React.createElement('div', {
        className: 'dshRemoteRouteBackdrop',
        role: 'presentation',
        onMouseDown: (event: MouseEvent) => { if (event.target === event.currentTarget) setRouteOpen(false) },
      }, React.createElement('section', {
        className: 'dshRemoteRoutePanel',
        role: 'dialog',
        'aria-label': t('connectionRouteTitle'),
      }, React.createElement('header', null,
        React.createElement('strong', null, t('connectionRouteTitle')),
        React.createElement('button', { type: 'button', 'aria-label': t('close'), onClick: () => setRouteOpen(false) }, '×')),
        React.createElement(ServerNotice, {
          offline: network !== undefined && network.controlChannelState !== 'open',
          linked: networkOnline, expiresAt: network?.recoveryExpiresAt, t,
          onReconnect: status.mode === 'remote' ? () => { void props.control('mode.set', { mode: 'remote', targetDeviceId: status.target?.deviceId }).catch(() => undefined) } : undefined,
        }),
        renderConnectionDetails(React, connection, t)))))
  }

  return RemoteSessionHeaderAction
}

export function hideLocalSessionActions(): () => void {
  const selector = 'button,a,[role="button"]'
  const hiddenAttribute = 'data-dsh-remote-hidden-action'
  const localAction = /(?:open|打开).{0,12}vs\s*code|vs\s*code.{0,12}(?:open|打开)|session\s*logs?|download.{0,12}session\s*logs?|会话日志|下载.{0,8}日志/i
  const inspect = (root: ParentNode): void => {
    const candidates = root instanceof Element && root.matches(selector)
      ? [root, ...Array.from(root.querySelectorAll(selector))]
      : Array.from(root.querySelectorAll(selector))
    for (const candidate of candidates) {
      if (candidate.closest('.dshRemoteSessionHeader') !== null) continue
      const label = [
        candidate.getAttribute('aria-label'),
        candidate.getAttribute('title'),
        candidate.getAttribute('data-tooltip'),
        candidate.textContent,
      ].filter(Boolean).join(' ')
      if (localAction.test(label)) candidate.setAttribute(hiddenAttribute, '')
    }
  }
  inspect(document.body)
  const observer = new MutationObserver(records => {
    for (const record of records) {
      if (record.type === 'attributes') inspect(record.target as Element)
      for (const node of Array.from(record.addedNodes)) {
        if (node instanceof Element) inspect(node)
      }
    }
  })
  observer.observe(document.body, {
    subtree: true,
    childList: true,
    attributes: true,
    attributeFilter: ['aria-label', 'title', 'data-tooltip'],
  })
  return () => {
    observer.disconnect()
    document.querySelectorAll(`[${hiddenAttribute}]`).forEach(element => element.removeAttribute(hiddenAttribute))
  }
}
