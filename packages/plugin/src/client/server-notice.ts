import type { Translate } from '../client-locale.js'
import type { ClientReact } from './types.js'

/** Shared copy for the controlling Client and the controlled Host. */
export function createServerNotice(React: ClientReact) {
  return function ServerNotice(props: {
    /** A Host can be healthy without any connected Clients. */
    scope?: 'host' | 'client'
    offline: boolean
    /** An intentional connection attempt is not a confirmed outage. */
    connecting?: boolean
    linked: boolean
    expiresAt?: number
    countdownOnly?: boolean
    compact?: boolean
    onReconnect?: () => void
    t: Translate
  }): unknown {
    const { offline, linked, expiresAt, t, scope = 'client' } = props
    const wasOffline = React.useRef(false)
    const hadLink = React.useRef(linked)
    const [restored, setRestored] = React.useState(false)
    const [now, setNow] = React.useState(Date.now())
    React.useEffect(() => {
      if (scope === 'host' && !offline) hadLink.current = linked
      else if (linked) hadLink.current = true
    }, [scope, offline, linked])
    React.useEffect(() => {
      if (offline) {
        wasOffline.current = true
        setRestored(false)
        setNow(Date.now())
        const timer = setInterval(() => setNow(Date.now()), 1000)
        return () => clearInterval(timer)
      }
      if (!wasOffline.current) return
      wasOffline.current = false
      setRestored(true)
      const timer = setTimeout(() => setRestored(false), 4000)
      return () => clearTimeout(timer)
    }, [offline])
    const seconds = expiresAt === undefined ? undefined : Math.max(0, Math.ceil((expiresAt - now) / 1000))
    const lost = (scope === 'client' || offline) && hadLink.current && (!linked || (offline && seconds === 0))
    const text = props.connecting ? undefined : props.compact
      ? lost ? t('serverLinkDisconnected')
        : offline ? linked && seconds !== undefined
          ? t('serverUnavailableCountdown', { seconds }) : t('serverUnavailableShort')
        : linked ? t('remoteLinkEncrypted') : undefined
      : lost ? t('serverLinkDisconnected')
      : offline && linked && seconds !== undefined ? t(props.countdownOnly ? 'connectionHoldCountdown' : 'serverUnavailableCountdown', { seconds })
      : offline ? t('serverUnavailableShort')
      : restored ? t('serverRestored') : undefined
    return text === undefined ? null : React.createElement('span', {
      className: props.compact && !offline && !lost
        ? 'dshRemoteEncrypted'
        : `dshRemoteServerNotice${lost ? ' isError' : offline ? ' isWarning' : ' isRestored'}`,
      role: 'status', 'aria-live': 'polite',
    }, text, lost && props.onReconnect ? React.createElement('button', {
      type: 'button', onClick: props.onReconnect,
    }, t('reconnect')) : null)
  }
}
