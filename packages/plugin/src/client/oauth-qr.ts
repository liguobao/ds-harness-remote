import QRCode from 'qrcode'
import type { OAuthProviderInfo } from '../server-api.js'
import { isNonRetryableControlError } from './control-result.js'
import type { ClientReact, LoginMethod, OAuthProvider, OAuthQrPollResult, OAuthQrSession } from './types.js'

export interface UseOAuthQrFlowOptions {
  readonly active: boolean
  readonly paused: boolean
  readonly serverUrl: string | undefined
  readonly preferredQrProvider: OAuthProvider | undefined
  readonly control: <T>(endpoint: string, payload?: unknown) => Promise<T>
  readonly onComplete: (isStillActive: () => boolean) => Promise<void> | void
  readonly onError: (reason: unknown) => void
  readonly onBusyChange?: (busy: boolean) => void
  readonly clearError: () => void
}

export interface OAuthQrFlowState {
  readonly loginMethod: LoginMethod | 'device_pairing'
  readonly oauthProviders: OAuthProviderInfo[]
  readonly orderedQrProviders: OAuthProviderInfo[]
  readonly selectedProvider: OAuthProviderInfo | undefined
  readonly providersLoading: boolean
  readonly providersFailed: boolean
  readonly pairingAvailable: boolean
  readonly passwordVisible: boolean
  readonly qrSession: OAuthQrSession | undefined
  readonly qrImage: string | undefined
  readonly qrExpired: boolean
  readonly qrFailed: boolean
  readonly qrBusy: boolean
  readonly qrCompleted: boolean
  selectLoginMethod(method: LoginMethod | 'device_pairing'): void
  reloadProviders(): void
  retryQr(): void
  refreshExpiredQr(): void
  resetFlow(keepMethod?: boolean): void
  invalidateRuns(): void
  clearCompleted(): void
}

/**
 * Shared browser-layer OAuth provider discovery + QR code start + 1.5s polling
 * state machine used by both the Remote workspace picker and Remote settings.
 */
export function useOAuthQrFlow(React: ClientReact, options: UseOAuthQrFlowOptions): OAuthQrFlowState {
  const [loginMethod, setLoginMethod] = React.useState<LoginMethod | 'device_pairing'>('password')
  const loginMethodManuallySelected = React.useRef(false)
  const [oauthProviders, setOAuthProviders] = React.useState<OAuthProviderInfo[]>([])
  const [providersLoading, setProvidersLoading] = React.useState(false)
  const [providersFailed, setProvidersFailed] = React.useState(false)
  const [pairingServerUrl, setPairingServerUrl] = React.useState<string | undefined>(undefined)
  const [providerReload, setProviderReload] = React.useState(0)
  const [qrSession, setQrSession] = React.useState<OAuthQrSession | undefined>(undefined)
  const [qrImage, setQrImage] = React.useState<string | undefined>(undefined)
  const [qrExpired, setQrExpired] = React.useState(false)
  const [qrFailed, setQrFailed] = React.useState(false)
  const [qrBusy, setQrBusy] = React.useState(false)
  const [qrCompleted, setQrCompleted] = React.useState(false)
  const providerRequestRun = React.useRef(0)
  const qrFlowRun = React.useRef(0)

  const pairingAvailable = pairingServerUrl !== undefined && pairingServerUrl === options.serverUrl

  const setBusy = (next: boolean): void => {
    setQrBusy(next)
    options.onBusyChange?.(next)
  }

  React.useEffect(() => {
    setPairingServerUrl(undefined)
    setLoginMethod(current => current === 'device_pairing' ? 'password' : current)
  }, [options.serverUrl])

  React.useEffect(() => {
    if (!options.active || options.paused) return
    let live = true
    const run = ++providerRequestRun.current
    qrFlowRun.current += 1
    setBusy(false)
    setQrSession(undefined)
    setQrImage(undefined)
    setQrExpired(false)
    setQrFailed(false)
    setQrCompleted(false)
    setOAuthProviders([])
    setProvidersLoading(true)
    setProvidersFailed(false)
    void options.control<OAuthProviderInfo[]>('client.account.providers').then(items => {
      if (!live || run !== providerRequestRun.current) return
      const pairingSupported = items.some(item => item.devicePairing === true)
      setPairingServerUrl(pairingSupported ? options.serverUrl : undefined)
      const available = items.filter(item => item.qrStartUrl != null)
      setOAuthProviders(available)
      setLoginMethod(current => {
        if (loginMethodManuallySelected.current && (current === 'password' || current === 'device_pairing' && pairingSupported
          || available.some(item => `oauth:${item.id}` === current))) return current
        const preferred = available.find(item => item.id === options.preferredQrProvider) ?? available[0]
        return preferred === undefined ? 'password' : `oauth:${preferred.id}`
      })
    }).catch(() => {
      if (!live || run !== providerRequestRun.current) return
      setProvidersFailed(true)
      setLoginMethod(current => loginMethodManuallySelected.current && current === 'device_pairing' ? current : 'password')
    }).finally(() => {
      if (live && run === providerRequestRun.current) setProvidersLoading(false)
    })
    return () => { live = false }
  }, [options.active, options.paused, options.serverUrl, options.preferredQrProvider, providerReload])

  React.useEffect(() => {
    if (!options.active || options.paused || providersLoading || !loginMethod.startsWith('oauth:')
      || !oauthProviders.some(item => `oauth:${item.id}` === loginMethod)
      || qrSession !== undefined || qrExpired || qrFailed || qrCompleted) return
    let live = true
    const run = ++qrFlowRun.current
    setBusy(true)
    setQrFailed(false)
    options.clearError()
    setQrExpired(false)
    void options.control<OAuthQrSession>('client.account.qr.start', { provider: loginMethod.slice(6) })
      .then(async session => {
        if (!live || run !== qrFlowRun.current) return
        const image = await QRCode.toDataURL(session.scanUrl, {
          width: 184,
          margin: 1,
          errorCorrectionLevel: 'L',
        })
        if (!live || run !== qrFlowRun.current) return
        setQrSession(session)
        setQrImage(image)
      })
      .catch(reason => {
        if (!live || run !== qrFlowRun.current) return
        setQrFailed(true)
        options.onError(reason)
      })
      .finally(() => {
        if (live && run === qrFlowRun.current) setBusy(false)
      })
    return () => { live = false }
  }, [options.active, options.paused, providersLoading, oauthProviders, loginMethod, qrSession, qrExpired, qrFailed, qrCompleted, providerReload])

  React.useEffect(() => {
    if (!options.active || options.paused || !loginMethod.startsWith('oauth:') || qrSession === undefined) return
    let live = true
    let polling = false
    let settled = false
    const run = qrFlowRun.current
    let timer: ReturnType<typeof setInterval> | undefined
    const poll = (): void => {
      if (polling || settled || !live || run !== qrFlowRun.current) return
      polling = true
      void options.control<OAuthQrPollResult>('client.account.qr.poll', { qrId: qrSession.qrId }).then(async result => {
        if (!live || settled || run !== qrFlowRun.current) return
        if (result.status === 'complete') {
          settled = true
          if (timer !== undefined) clearInterval(timer)
          options.clearError()
          setQrExpired(false)
          setQrFailed(false)
          setQrCompleted(true)
          try {
            await options.onComplete(() => live && run === qrFlowRun.current)
          } finally {
            if (run === qrFlowRun.current) {
              setQrSession(undefined)
              setQrImage(undefined)
              setBusy(false)
            }
          }
        } else if (result.status === 'expired') {
          settled = true
          if (timer !== undefined) clearInterval(timer)
          setQrExpired(true)
          setQrSession(undefined)
          setQrImage(undefined)
          setBusy(false)
        }
      }).catch(reason => {
        if (!live || settled || run !== qrFlowRun.current) return
        if (isNonRetryableControlError(reason)) {
          settled = true
          if (timer !== undefined) clearInterval(timer)
          setQrFailed(true)
          setQrSession(undefined)
          setQrImage(undefined)
          setBusy(false)
        }
        options.onError(reason)
      }).finally(() => {
        polling = false
      })
    }
    poll()
    timer = setInterval(poll, 1_500)
    return () => {
      live = false
      settled = true
      if (timer !== undefined) clearInterval(timer)
    }
  }, [options.active, options.paused, loginMethod, qrSession])

  const selectLoginMethod = (method: LoginMethod | 'device_pairing'): void => {
    loginMethodManuallySelected.current = true
    if (method === loginMethod) return
    qrFlowRun.current += 1
    // Invalidate an in-flight qr.start before switching tabs; its guarded
    // finally cannot clear busy after qrFlowRun advances.
    setBusy(false)
    setLoginMethod(method)
    setQrSession(undefined)
    setQrImage(undefined)
    setQrExpired(false)
    setQrFailed(false)
    setQrCompleted(false)
    options.clearError()
  }

  const orderedQrProviders = [...oauthProviders].sort((a, b) =>
    Number(b.id === options.preferredQrProvider) - Number(a.id === options.preferredQrProvider))
  const selectedProvider = oauthProviders.find(item => `oauth:${item.id}` === loginMethod)
  const passwordVisible = !options.paused && loginMethod === 'password' && (
    loginMethodManuallySelected.current || (!providersLoading && oauthProviders.length === 0)
  )

  return {
    loginMethod,
    oauthProviders,
    orderedQrProviders,
    selectedProvider,
    providersLoading,
    providersFailed,
    pairingAvailable,
    passwordVisible,
    qrSession,
    qrImage,
    qrExpired,
    qrFailed,
    qrBusy,
    qrCompleted,
    selectLoginMethod,
    reloadProviders: () => setProviderReload(value => value + 1),
    retryQr: () => {
      options.clearError()
      setQrFailed(false)
      setQrExpired(false)
      setQrCompleted(false)
      setQrSession(undefined)
      setQrImage(undefined)
    },
    refreshExpiredQr: () => setQrExpired(false),
    resetFlow: (keepMethod = false) => {
      providerRequestRun.current += 1
      qrFlowRun.current += 1
      setQrSession(undefined)
      setQrImage(undefined)
      setQrExpired(false)
      setQrFailed(false)
      setQrCompleted(false)
      setBusy(false)
      if (!keepMethod) {
        setOAuthProviders([])
        setPairingServerUrl(undefined)
        setProvidersFailed(false)
        setProvidersLoading(false)
        setLoginMethod('password')
        loginMethodManuallySelected.current = false
      }
    },
    invalidateRuns: () => {
      qrFlowRun.current += 1
      setQrSession(undefined)
      setQrImage(undefined)
      setQrExpired(false)
      setQrFailed(false)
      setQrCompleted(false)
      setBusy(false)
    },
    clearCompleted: () => setQrCompleted(false),
  }
}
