import { useAccountVerification } from './account-verification.js'
import { isNonRetryableControlError } from './control-result.js'
import { mountAccountEntry } from './account-entry.js'
import { watchFooterLane, type FooterForm } from './footer-lane.js'
import { createHostPairingPanel } from './pairing.js'
import { handleLoginTabKeyDown, loginLoading, loginQr, orderedQrProviders, qrLoginTabs } from './login.js'
import { createServerNotice } from './server-notice.js'
import { renderBodyPortal } from './portal.js'
import QRCode from 'qrcode'
import type { Translate } from '../client-locale.js'
import type { OAuthProviderInfo } from '../server-api.js'
import { DEFAULT_SIDEBAR_ENTRY, type SidebarEntryStyle } from '../sidebar-entry.js'
import type { StatusFeed } from '../status-stream.js'
import { compareVersions } from '../version-compare.js'
import { backendWorkspaceIcon, customWorkspaceIcon } from './icons.js'
import { harnessWorkspaceIcon } from './harness-logo.js'
import { codexWorkspaceIcon } from './codex-logo.js'
import { pendingWorkspaceSelectionKey } from './navigation.js'
import { connectedClientModeLabel, connectedProgress, isRemoteWebDefaultBrowserName, connectionErrorMessage, displayRemoteAccount, formatPlatform, messageOf, startupErrorMessage } from './presentation.js'
import { settleLostUpgrade } from './plugin-upgrade.js'
import { createRemoteProgressView, runConnectHostProgress } from './progress.js'
import type {
  ClientReact,
  CodexWorkspaceView,
  CursorWorkspaceView,
  LoginMethod,
  OAuthProvider,
  OAuthQrPollResult,
  OAuthQrSession,
  RemoteConnectionProgress,
  RemoteDevice,
  RemoteDirectoryListing,
  RemoteStatus,
  RemoteWorkspaceView,
  PluginSettingsView,
  PortalRenderer,
  SidebarEntryPreference,
} from './types.js'

const hostedServerUrl = 'https://dsh.r2049.cn'

type DirectoryRequest = { kind: 'preview'; path: string } | { kind: 'browse' }

declare function createRemoteSwitch(React: ClientReact): (props: {
  label: string; checked: boolean; disabled: boolean; onChange: (next: boolean) => void
}) => unknown

export function createRemoteWorkspaceAction(React: ClientReact, portal?: PortalRenderer) {
  const ServerNotice = createServerNotice(React)
  const HostPairingPanel = createHostPairingPanel(React)
  const RemoteProgressView = createRemoteProgressView(React)
  const Switch = typeof createRemoteSwitch === 'function' ? createRemoteSwitch(React)
    : ({ label, checked, disabled, onChange }: Parameters<ReturnType<typeof createRemoteSwitch>>[0]) => React.createElement('input', {
      type: 'checkbox', role: 'switch', 'aria-label': label, checked, disabled,
      onChange: (event: Event) => onChange((event.target as HTMLInputElement).checked),
    })

  function workspaceLabel(workspace: RemoteWorkspaceView & { sessionCount?: number }) {
    return React.createElement(React.Fragment, null,
      React.createElement('span', { title: workspace.title }, workspace.title),
      React.createElement('small', { title: workspace.path },
        React.createElement('span', { className: 'dshRemotePathTail' }, React.createElement('bdi', { dir: 'ltr' }, workspace.path)),
        workspace.sessionCount === undefined ? null : ` · ${workspace.sessionCount}`))
  }

  /**
   * The footer row is shared with every other `sidebar.footer.action` occupant,
   * and the host hands one occupant neither a row gap nor the peer count. The
   * form therefore comes from the shared capacity contract so that all
   * occupants reach the same answer without measuring a neighbour's choice:
   * a 42px labelled row while the row can hold one label box per occupant, and
   * the 36x36 icon target otherwise (see `footer-lane.ts`).
   */
  function useFooterLane(wide: boolean): [(node: HTMLElement | null) => void, FooterForm] {
    const [form, setForm] = React.useState<FooterForm>(wide ? 'label' : 'icon')
    // Release the observer synchronously when React removes the entry. A
    // passive effect cleanup can run after the slot's mutation notification.
    const stop = React.useRef<(() => void) | undefined>(undefined)
    const attach = React.useCallback((node: HTMLElement | null) => {
      stop.current?.()
      stop.current = node === null ? undefined : watchFooterLane(node, () => wide, setForm)
    }, [wide])
    return [attach, wide ? form : 'icon']
  }

  /**
   * Renders the Compact entry at the end of the host account row. The host
   * exposes no slot there, so the button is portalled into the account row
   * (the native `triggerRow`, or DS-Bot's `.bt-settings-row` when it owns the
   * settings seat). The Standard entry stays in place until that row exists,
   * and remains usable when no compatible row can be found.
   */
  function RemoteAccountEntry(props: {
    portal: PortalRenderer | undefined
    fallback: unknown
    children: unknown
  }): unknown {
    const [container, setContainer] = React.useState<Element | null>(null)
    const { portal } = props
    React.useEffect(
      () => (portal === undefined ? undefined : mountAccountEntry(setContainer)),
      [portal],
    )
    if (typeof portal !== 'function' || container === null) return props.fallback
    // The Compact entry is portalled into a host-owned row, so a stale or
    // detached container must not blank the sidebar; fall back in place.
    try {
      return portal(props.children, container)
    } catch {
      return props.fallback
    }
  }

  function RemoteWorkspaceAction(props: {
    wide: boolean
    control: <T>(endpoint: string, payload?: unknown) => Promise<T>
    statusFeed: StatusFeed<RemoteStatus>
    subscribeOpen: (listener: () => void) => () => void
    preferredQrProvider: OAuthProvider
    sidebarEntry: SidebarEntryPreference
    portal?: PortalRenderer
    t: Translate
    openSettings?: () => void
    pluginNavigation?: {
      available: () => boolean
      subscribe: (listener: () => void) => () => void
    }
  }): unknown {
    const { t } = props
    const [attachEntry, entryForm] = useFooterLane(props.wide)
    const connectionErrorMessageFor = (reason: unknown, translate: Translate): string => {
      if (typeof reason === 'object' && reason !== null && 'code' in reason) {
        const code = (reason as { code?: unknown }).code
        if (typeof code === 'string') return connectionErrorMessage(code, translate)
      }
      return messageOf(reason, translate)
    }
    const [open, setOpen] = React.useState(false)
    const [status, setStatus] = React.useState<RemoteStatus | undefined>(undefined)
    const [devices, setDevices] = React.useState<RemoteDevice[]>([])
    const [discoveryUnavailable, setDiscoveryUnavailable] = React.useState(false)
    const [selectedHost, setSelectedHost] = React.useState<RemoteDevice | undefined>(undefined)
    // The Host being connected right now: its row stays visible as a collapsed
    // summary so the progress panel below it is on screen without scrolling.
    const [connectingHost, setConnectingHost] = React.useState<RemoteDevice | undefined>(undefined)
    const [workspaces, setWorkspaces] = React.useState<RemoteWorkspaceView[]>([])
    const [codexWorkspaces, setCodexWorkspaces] = React.useState<CodexWorkspaceView[]>([])
    const [cursorWorkspaces, setCursorWorkspaces] = React.useState<CursorWorkspaceView[]>([])
    const [antigravityWorkspaces, setAntigravityWorkspaces] = React.useState<CursorWorkspaceView[]>([])
    const [piWorkspaces, setPiWorkspaces] = React.useState<CursorWorkspaceView[]>([])
    const [opencodeWorkspaces, setOpencodeWorkspaces] = React.useState<CursorWorkspaceView[]>([])
    const [claudeWorkspaces, setClaudeWorkspaces] = React.useState<CursorWorkspaceView[]>([])
    const [hermesWorkspaces, setHermesWorkspaces] = React.useState<CursorWorkspaceView[]>([])
    const [kimiWorkspaces, setKimiWorkspaces] = React.useState<CursorWorkspaceView[]>([])
    const [copilotWorkspaces, setCopilotWorkspaces] = React.useState<CursorWorkspaceView[]>([])
    const [customAcpWorkspaces, setCustomAcpWorkspaces] = React.useState<Record<string, CursorWorkspaceView[]>>({})
    const [harnessWorkspaceId, setHarnessWorkspaceId] = React.useState<string | undefined>(undefined)
    const [workspaceBackend, setWorkspaceBackend] = React.useState<string>('harness')
    const [codexWorkspaceId, setCodexWorkspaceId] = React.useState<string | undefined>(undefined)
    const [cursorWorkspaceId, setCursorWorkspaceId] = React.useState<string | undefined>(undefined)
    const [antigravityWorkspaceId, setAntigravityWorkspaceId] = React.useState<string | undefined>(undefined)
    const [piWorkspaceId, setPiWorkspaceId] = React.useState<string | undefined>(undefined)
    const [opencodeWorkspaceId, setOpencodeWorkspaceId] = React.useState<string | undefined>(undefined)
    const [claudeWorkspaceId, setClaudeWorkspaceId] = React.useState<string | undefined>(undefined)
    const [hermesWorkspaceId, setHermesWorkspaceId] = React.useState<string | undefined>(undefined)
    const [kimiWorkspaceId, setKimiWorkspaceId] = React.useState<string | undefined>(undefined)
    const [copilotWorkspaceId, setCopilotWorkspaceId] = React.useState<string | undefined>(undefined)
    const [customAcpWorkspaceIds, setCustomAcpWorkspaceIds] = React.useState<Record<string, string | undefined>>({})
    const [directory, setDirectory] = React.useState<RemoteDirectoryListing | undefined>(undefined)
    const [path, setPath] = React.useState('')
    const [directoryRequest, setDirectoryRequest] = React.useState<DirectoryRequest | undefined>(undefined)
    const browseRun = React.useRef(0)
    const workspaceLists = React.useRef<HTMLDivElement | null>(null)
    const [addingWorkspace, setAddingWorkspace] = React.useState(false)
    const [showAllWorkspaces, setShowAllWorkspaces] = React.useState(false)
    const [showAllCodexWorkspaces, setShowAllCodexWorkspaces] = React.useState(false)
    const connectedCountRef = React.useRef<HTMLButtonElement | null>(null)
    const [connectedPanelStyle, setConnectedPanelStyle] = React.useState<Record<string, string | number> | undefined>(undefined)
    const [devicesOpen, setDevicesOpen] = React.useState(false)
    const [upgradePhase, setUpgradePhase] = React.useState<'idle' | 'running' | 'verifying' | 'started' | 'failed' | 'unknown'>('idle')
    const [upgradeError, setUpgradeError] = React.useState<string | undefined>(undefined)
    const [showAllCursorWorkspaces, setShowAllCursorWorkspaces] = React.useState(false)
    const [showAllAntigravityWorkspaces, setShowAllAntigravityWorkspaces] = React.useState(false)
    const [showAllPiWorkspaces, setShowAllPiWorkspaces] = React.useState(false)
    const [showAllOpencodeWorkspaces, setShowAllOpencodeWorkspaces] = React.useState(false)
    const [showAllClaudeWorkspaces, setShowAllClaudeWorkspaces] = React.useState(false)
    const [showAllHermesWorkspaces, setShowAllHermesWorkspaces] = React.useState(false)
    const [showAllKimiWorkspaces, setShowAllKimiWorkspaces] = React.useState(false)
    const [showAllCopilotWorkspaces, setShowAllCopilotWorkspaces] = React.useState(false)
    const [showAllCustomAcpWorkspaces, setShowAllCustomAcpWorkspaces] = React.useState<Record<string, boolean>>({})
    const [draftDshWorkspaceIds, setDraftDshWorkspaceIds] = React.useState<string[] | undefined>(undefined)
    const [draftOptionalWorkspaceKeys, setDraftOptionalWorkspaceKeys] = React.useState<string[] | undefined>(undefined)
    React.useEffect(() => {
      setDraftDshWorkspaceIds(undefined)
      setDraftOptionalWorkspaceKeys(undefined)
    }, [selectedHost?.deviceId])
    const workspaceListId = 'dsh-remote-workspace-list'
    const codexWorkspaceHeadingId = 'dsh-remote-codex-workspace-heading'
    const codexWorkspaceListId = 'dsh-remote-codex-workspace-list'
    const cursorWorkspaceHeadingId = 'dsh-remote-cursor-workspace-heading'
    const cursorWorkspaceListId = 'dsh-remote-cursor-workspace-list'
    const antigravityWorkspaceHeadingId = 'dsh-remote-antigravity-workspace-heading'
    const piWorkspaceHeadingId = 'dsh-remote-pi-workspace-heading'
    const opencodeWorkspaceHeadingId = 'dsh-remote-opencode-workspace-heading'
    const claudeWorkspaceHeadingId = 'dsh-remote-claude-workspace-heading'
    const hermesWorkspaceHeadingId = 'dsh-remote-hermes-workspace-heading'
    const kimiWorkspaceHeadingId = 'dsh-remote-kimi-workspace-heading'
    const copilotWorkspaceHeadingId = 'dsh-remote-copilot-workspace-heading'
    const antigravityWorkspaceListId = 'dsh-remote-antigravity-workspace-list'
    const piWorkspaceListId = 'dsh-remote-pi-workspace-list'
    const opencodeWorkspaceListId = 'dsh-remote-opencode-workspace-list'
    const claudeWorkspaceListId = 'dsh-remote-claude-workspace-list'
    const hermesWorkspaceListId = 'dsh-remote-hermes-workspace-list'
    const kimiWorkspaceListId = 'dsh-remote-kimi-workspace-list'
    const copilotWorkspaceListId = 'dsh-remote-copilot-workspace-list'
    const [busy, setBusy] = React.useState(false)
    const [refreshingHosts, setRefreshingHosts] = React.useState(false)
    // Remain undecided until local credentials or an explicit auth rejection
    // establish that login is required. Network failures are not sign-outs.
    const [needsAuthorization, setNeedsAuthorization] = React.useState<boolean | undefined>(undefined)
    const [email, setEmail] = React.useState('')
    const [password, setPassword] = React.useState('')
    const [loginServerUrl, setLoginServerUrl] = React.useState(hostedServerUrl)
    const [editingServer, setEditingServer] = React.useState(false)
    const [savingServer, setSavingServer] = React.useState(false)
    const serverDirty = loginServerUrl.trim() !== (status?.serverUrl ?? '')
    const [loginMethod, setLoginMethod] = React.useState<LoginMethod | 'device_pairing'>('password')
    const loginMethodManuallySelected = React.useRef(false)
    const [oauthProviders, setOAuthProviders] = React.useState<OAuthProviderInfo[]>([])
    const [providersLoading, setProvidersLoading] = React.useState(false)
    const [providersFailed, setProvidersFailed] = React.useState(false)
    const [pairingServerUrl, setPairingServerUrl] = React.useState<string | undefined>(undefined)
    const pairingAvailable = pairingServerUrl !== undefined && pairingServerUrl === status?.serverUrl
    const [providerReload, setProviderReload] = React.useState(0)
    const providerRequestRun = React.useRef(0)
    const [qrSession, setQrSession] = React.useState<OAuthQrSession | undefined>(undefined)
    const [qrImage, setQrImage] = React.useState<string | undefined>(undefined)
    const [qrExpired, setQrExpired] = React.useState(false)
    const [qrFailed, setQrFailed] = React.useState(false)
    const [hostEmail, setHostEmail] = React.useState('')
    const [hostPassword, setHostPassword] = React.useState('')
    const [hostRegistrationCode, setHostRegistrationCode] = React.useState('')
    const [progress, setProgress] = React.useState<RemoteConnectionProgress | undefined>(undefined)
    const progressRun = React.useRef(0)
    const qrFlowRun = React.useRef(0)
    const pageRef = React.useRef<HTMLElement | null>(null)
    const restorePageFocusRef = React.useRef(true)
    const [notice, setNotice] = React.useState<string | undefined>(undefined)
    const [error, setError] = React.useState<string | undefined>(undefined)
    const [sidebarEntry, setSidebarEntry] = React.useState<SidebarEntryStyle>(() => props.sidebarEntry.read())

    const updateConnectedPanelLayout = (): void => {
      const anchor = connectedCountRef.current
      const page = pageRef.current
      if (anchor === null || page === null) return
      const button = anchor.getBoundingClientRect()
      const dialog = page.getBoundingClientRect()
      if (dialog.width === 0 || dialog.height === 0) return
      const gap = 8
      const below = Math.floor(window.innerHeight - button.bottom - gap - 12)
      const above = Math.floor(button.top - gap - 12)
      const openUp = below < 150 && above > below
      const maxHeight = Math.max(96, Math.min(280, openUp ? above : below))
      const panelWidth = Math.min(340, window.innerWidth - 16)
      const right = Math.max(8, Math.min(Math.round(window.innerWidth - button.right), Math.round(window.innerWidth - 8 - panelWidth)))
      setConnectedPanelStyle(openUp
        ? { top: 'auto', bottom: Math.round(window.innerHeight - button.top + gap), right, maxHeight }
        : { top: Math.round(button.bottom + gap), bottom: 'auto', right, maxHeight })
    }

    // The settings page publishes the saved style, so the entry moves without a
    // reload; the pushed status seeds it for a fresh page.
    React.useEffect(
      () => props.sidebarEntry.subscribe(() => setSidebarEntry(props.sidebarEntry.read())),
      [props.sidebarEntry],
    )
    const [pluginNavigationAvailable, setPluginNavigationAvailable] = React.useState(
      () => props.pluginNavigation?.available() ?? false,
    )
    React.useEffect(
      () => props.pluginNavigation?.subscribe(() => setPluginNavigationAvailable(props.pluginNavigation?.available() ?? false)),
      [props.pluginNavigation],
    )

    React.useEffect(() => {
      if (!open) {
        setDevicesOpen(false)
        qrFlowRun.current += 1
        browseRun.current += 1
        setDirectoryRequest(undefined)
        setQrSession(undefined)
        setQrImage(undefined)
        setQrExpired(false)
        setQrFailed(false)
        setBusy(false)
      }
    }, [open])

    React.useEffect(() => {
      if (!open) return
      const active = document.activeElement as HTMLElement | null | undefined
      const trigger = active != null && typeof active.focus === 'function' && pageRef.current?.contains(active) !== true ? active : null
      restorePageFocusRef.current = true
      const frame = window.requestAnimationFrame(() => pageRef.current?.focus())
      return () => {
        window.cancelAnimationFrame(frame)
        if (restorePageFocusRef.current && trigger !== null && trigger.isConnected) trigger.focus()
      }
    }, [open])

    React.useEffect(() => {
      if (!open) return
      const onKeyDown = (event: KeyboardEvent): void => {
        if (event.key === 'Escape') {
          if (devicesOpen) {
            event.stopPropagation()
            connectedCountRef.current?.focus()
            setDevicesOpen(false)
            return
          }
          setOpen(false)
          return
        }
        if (event.key !== 'Tab') return
        const page = pageRef.current
        if (page === null) return
        const focusable = Array.from(page.querySelectorAll<HTMLElement>('a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'))
          .filter(element => element.getClientRects().length > 0 && getComputedStyle(element).visibility !== 'hidden')
        if (focusable.length === 0) {
          event.preventDefault()
          page.focus()
          return
        }
        const first = focusable[0]
        const last = focusable[focusable.length - 1]
        if (first === undefined || last === undefined) return
        const active = document.activeElement
        if (event.shiftKey) {
          if (active === first || active === page || active === null || !page.contains(active)) {
            event.preventDefault()
            last.focus()
          }
        } else if (active === last || active === null || !page.contains(active)) {
          event.preventDefault()
          first.focus()
        }
      }
      window.addEventListener('keydown', onKeyDown)
      return () => window.removeEventListener('keydown', onKeyDown)
    }, [open, devicesOpen])

    React.useEffect(() => {
      if (!devicesOpen) return
      const closeOnPointer = (event: MouseEvent): void => {
        const target = event.target
        if (!(target instanceof Element)) return
        if (target.closest('.dshRemoteConnectedMenu') !== null) return
        setDevicesOpen(false)
      }
      window.addEventListener('mousedown', closeOnPointer)
      return () => window.removeEventListener('mousedown', closeOnPointer)
    }, [devicesOpen])

    React.useEffect(() => {
      if (!devicesOpen) return
      const reposition = (): void => updateConnectedPanelLayout()
      window.addEventListener('resize', reposition)
      window.addEventListener('scroll', reposition, true)
      return () => {
        window.removeEventListener('resize', reposition)
        window.removeEventListener('scroll', reposition, true)
      }
    }, [devicesOpen, status?.host?.connectedClients?.length])

    React.useEffect(() => {
      if ((status?.host?.connectedClients?.length ?? 0) === 0) setDevicesOpen(false)
    }, [status?.host?.connectedClients?.length])

    React.useEffect(() => {
      if (status?.serverUrl !== undefined) {
        setLoginServerUrl(status.serverUrl)
      }
      setPairingServerUrl(undefined)
      setLoginMethod(current => current === 'device_pairing' ? 'password' : current)
    }, [status?.serverUrl])

    React.useEffect(() => {
      const remoteActive = status?.mode === 'remote'
      document.documentElement.classList.toggle('dshRemoteTargetActive', remoteActive)
      return () => {
        if (remoteActive) document.documentElement.classList.remove('dshRemoteTargetActive')
      }
    }, [status?.mode])

    const startQrLogin = async (provider: OAuthProvider): Promise<void> => {
      const run = ++qrFlowRun.current
      setBusy(true)
      setError(undefined)
      setQrExpired(false)
      setQrFailed(false)
      try {
        const session = await props.control<OAuthQrSession>('client.account.qr.start', { provider })
        const image = await QRCode.toDataURL(session.scanUrl, {
          width: 184,
          margin: 1,
          errorCorrectionLevel: 'L',
        })
        if (run !== qrFlowRun.current) return
        setQrSession(session)
        setQrImage(image)
      } catch (reason) {
        if (run === qrFlowRun.current) {
          setQrFailed(true)
          setError(messageOf(reason, t))
        }
      } finally {
        if (run === qrFlowRun.current) setBusy(false)
      }
    }

    React.useEffect(() => {
      if (!open || !needsAuthorization || savingServer || serverDirty) return
      let active = true
      const run = ++providerRequestRun.current
      qrFlowRun.current += 1
      setBusy(false)
      setQrSession(undefined)
      setQrImage(undefined)
      setQrExpired(false)
      setQrFailed(false)
      setOAuthProviders([])
      setProvidersLoading(true)
      setProvidersFailed(false)
      void props.control<OAuthProviderInfo[]>('client.account.providers').then(items => {
        if (!active || run !== providerRequestRun.current) return
        const pairingSupported = items.some(item => item.devicePairing === true)
        setPairingServerUrl(pairingSupported ? status?.serverUrl : undefined)
        const available = orderedQrProviders(items, props.preferredQrProvider)
        setOAuthProviders(available)
        setLoginMethod(current => {
          if (loginMethodManuallySelected.current && (current === 'password' || current === 'device_pairing' && pairingSupported
            || available.some(item => `oauth:${item.id}` === current))) return current
          const preferred = available[0]
          return preferred === undefined ? 'password' : `oauth:${preferred.id}`
        })
      }).catch(() => {
        if (!active || run !== providerRequestRun.current) return
        setProvidersFailed(true)
        setLoginMethod(current => loginMethodManuallySelected.current && current === 'device_pairing' ? current : 'password')
      }).finally(() => {
        if (active && run === providerRequestRun.current) setProvidersLoading(false)
      })
      return () => { active = false }
    }, [open, needsAuthorization, status?.serverUrl, props.preferredQrProvider, providerReload, savingServer, serverDirty])

    React.useEffect(() => {
      if (!open || !needsAuthorization || savingServer || serverDirty || providersLoading || !loginMethod.startsWith('oauth:')
        || !oauthProviders.some(item => `oauth:${item.id}` === loginMethod) || qrSession !== undefined || qrExpired || qrFailed) return
      void startQrLogin(loginMethod.slice(6))
    }, [open, needsAuthorization, providersLoading, oauthProviders, loginMethod, qrSession, qrExpired, qrFailed, savingServer, serverDirty])

    React.useEffect(() => {
      if (!open || !needsAuthorization || savingServer || serverDirty || !loginMethod.startsWith('oauth:') || qrSession === undefined) return
      let active = true
      let polling = false
      let settled = false
      const run = qrFlowRun.current
      let timer: number | undefined
      const poll = (): void => {
        if (polling || settled) return
        polling = true
        void props.control<OAuthQrPollResult>('client.account.qr.poll', { qrId: qrSession.qrId }).then(async result => {
          if (!active || settled || run !== qrFlowRun.current) return
          if (result.status === 'complete') {
            settled = true
            if (timer !== undefined) window.clearInterval(timer)
            setBusy(true)
            setError(undefined)
            setNeedsAuthorization(false)
            setQrImage(undefined)
            setQrExpired(false)
            setQrFailed(false)
            try {
              const [statusResult, devicesResult] = await Promise.allSettled([
                props.control<RemoteStatus>('status'),
                props.control<RemoteDevice[]>('devices'),
              ])
              if (active && run === qrFlowRun.current) {
                if (statusResult.status === 'fulfilled') setStatus(statusResult.value)
                if (devicesResult.status === 'fulfilled') {
                  setDevices(devicesResult.value)
                  setDiscoveryUnavailable(false)
                } else {
                  const reason = devicesResult.reason
                  const code = typeof reason === 'object' && reason !== null && 'code' in reason
                    ? String((reason as { code: unknown }).code) : ''
                  if (code === 'CONNECTION_FAILED' || messageOf(reason, t) === t('serverUnavailableError')) {
                    setDiscoveryUnavailable(true)
                  } else {
                    setError(connectionErrorMessageFor(reason, t))
                  }
                }
              }
            } finally {
              if (run === qrFlowRun.current) {
                setQrSession(undefined)
                setQrImage(undefined)
                setBusy(false)
              }
            }
          } else if (result.status === 'expired') {
            settled = true
            if (timer !== undefined) window.clearInterval(timer)
            setQrExpired(true)
            setQrSession(undefined)
            setQrImage(undefined)
          }
        }).catch(reason => {
          if (!active || settled || run !== qrFlowRun.current) return
          if (isNonRetryableControlError(reason)) {
            settled = true
            if (timer !== undefined) window.clearInterval(timer)
            setQrFailed(true)
            setQrSession(undefined)
            setQrImage(undefined)
          }
          setError(messageOf(reason, t))
        }).finally(() => {
          polling = false
        })
      }
      poll()
      timer = window.setInterval(poll, 1_500)
      return () => {
        active = false
        if (timer !== undefined) window.clearInterval(timer)
      }
    }, [open, loginMethod, qrSession, savingServer, serverDirty])

    const selectLoginMethod = (method: LoginMethod | 'device_pairing'): void => {
      loginMethodManuallySelected.current = true
      if (method === loginMethod) return
      qrFlowRun.current += 1
      setLoginMethod(method)
      setQrSession(undefined)
      setQrImage(undefined)
      setQrExpired(false)
      setQrFailed(false)
      setError(undefined)
    }

    const selectedProvider = oauthProviders.find(item => `oauth:${item.id}` === loginMethod)
    const scanLabel = t('scanWithProvider', { provider: selectedProvider?.displayName ?? '' })
    const passwordVisible = !savingServer && !serverDirty && loginMethod === 'password' && (
      loginMethodManuallySelected.current || (!providersLoading && oauthProviders.length === 0)
    )
    const pairingTabAvailable = pairingAvailable && status?.hostAuthorizationAvailable === true
    const singlePasswordOnly = !providersLoading && !pairingTabAvailable && oauthProviders.length === 0
    const qrTabs = qrLoginTabs(oauthProviders, pairingTabAvailable)
    const loginTabs = [
      ...qrTabs.map(provider => provider === 'device_pairing'
        ? { id: 'dsh-remote-pairing-tab', disabled: busy || savingServer, select: () => selectLoginMethod('device_pairing') }
        : {
          id: `dsh-remote-oauth:${provider.id}-tab`, disabled: busy,
          select: () => selectLoginMethod(`oauth:${provider.id}`),
        }),
      ...(providersLoading ? [] : [{
        id: 'dsh-remote-password-tab', disabled: busy || savingServer || serverDirty,
        select: () => selectLoginMethod('password'),
      }]),
    ]
    const activeLoginTabId = loginMethod === 'device_pairing' && pairingTabAvailable ? 'dsh-remote-pairing-tab'
      : loginMethod.startsWith('oauth:') && selectedProvider !== undefined ? `dsh-remote-${loginMethod}-tab`
        : passwordVisible ? 'dsh-remote-password-tab' : undefined
    const onLoginTabKeyDown = (event: KeyboardEvent): void => handleLoginTabKeyDown(event, loginTabs, activeLoginTabId)

    const qrLoginTab = (provider: OAuthProviderInfo): unknown => React.createElement('button', {
      key: provider.id, type: 'button', role: 'tab', id: `dsh-remote-oauth:${provider.id}-tab`,
      'aria-selected': loginMethod === `oauth:${provider.id}`, 'aria-controls': `dsh-remote-oauth:${provider.id}-panel`,
      tabIndex: activeLoginTabId === `dsh-remote-oauth:${provider.id}-tab` ? 0 : -1,
      className: loginMethod === `oauth:${provider.id}` ? 'isActive' : '', disabled: busy,
      onKeyDown: onLoginTabKeyDown,
      onClick: () => selectLoginMethod(`oauth:${provider.id}`),
    }, t('providerLogin', { provider: provider.displayName }))

    const selectHost = async (host: RemoteDevice): Promise<void> => {
      setBusy(true)
      setError(undefined)
      setConnectingHost(host)
      setCodexWorkspaces([])
      setCursorWorkspaces([])
      setAntigravityWorkspaces([])
      setPiWorkspaces([])
      setOpencodeWorkspaces([])
      setClaudeWorkspaces([])
      setHermesWorkspaces([])
      setKimiWorkspaces([])
      setCopilotWorkspaces([])
      setCustomAcpWorkspaces({})
      setShowAllWorkspaces(false)
      setShowAllCodexWorkspaces(false)
      setShowAllCursorWorkspaces(false)
      setShowAllAntigravityWorkspaces(false)
      setShowAllPiWorkspaces(false)
      setShowAllOpencodeWorkspaces(false)
      setShowAllClaudeWorkspaces(false)
      setShowAllHermesWorkspaces(false)
      setShowAllKimiWorkspaces(false)
      setShowAllCopilotWorkspaces(false)
      setShowAllCustomAcpWorkspaces({})
      try {
        const result = await runConnectHostProgress(
          status?.preferredTransports,
          host.deviceId,
          props.control,
          { label: 'remoteProgressLoadingWorkspaces', detail: 'remoteProgressLoadingWorkspacesDetail' },
          setProgress,
          progressRun,
          async () => {
            // The first request establishes the selected Host connection.
            // Keep optional probes on that same connection instead of racing
            // multiple initial handshakes for one target.
            const nextWorkspaces = await props.control<RemoteWorkspaceView[]>('workspaces.list', {
              targetDeviceId: host.deviceId,
            })
            // The selected Host connection is established by workspaces.list.
            // Optional backend catalogs are independent reads; running them
            // together keeps an unavailable or slow ACP backend from delaying
            // CodeX discovery and the picker transition.
            const [nextCodexWorkspaces, nextCursorWorkspaces, nextAntigravityWorkspaces,
              nextPiWorkspaces, nextOpencodeWorkspaces, nextClaudeWorkspaces, nextHermesWorkspaces, nextKimiWorkspaces, nextCopilotWorkspaces, nextStatus] = await Promise.all([
              props.control<CodexWorkspaceView[]>('codex.workspaces.list', { targetDeviceId: host.deviceId }).catch(() => []),
              props.control<CursorWorkspaceView[]>('cursor.workspaces.list', { targetDeviceId: host.deviceId }).catch(() => []),
              props.control<CursorWorkspaceView[]>('antigravity.workspaces.list', { targetDeviceId: host.deviceId }).catch(() => []),
              props.control<CursorWorkspaceView[]>('pi.workspaces.list', { targetDeviceId: host.deviceId }).catch(() => []),
              props.control<CursorWorkspaceView[]>('opencode.workspaces.list', { targetDeviceId: host.deviceId }).catch(() => []),
              props.control<CursorWorkspaceView[]>('claude.workspaces.list', { targetDeviceId: host.deviceId }).catch(() => []),
              props.control<CursorWorkspaceView[]>('hermes.workspaces.list', { targetDeviceId: host.deviceId }).catch(() => []),
              props.control<CursorWorkspaceView[]>('kimi.workspaces.list', { targetDeviceId: host.deviceId }).catch(() => []),
              props.control<CursorWorkspaceView[]>('copilot.workspaces.list', { targetDeviceId: host.deviceId }).catch(() => []),
              props.control<RemoteStatus>('status').catch(() => undefined),
            ])
            const builtinIds = new Set(['harness', 'codex', 'cursor', 'antigravity', 'pi', 'opencode', 'claude', 'hermes', 'kimi', 'copilot'])
            const customTypes = (nextStatus?.remoteFeatures?.workspaceTypes ?? []).filter(w => w.available && !builtinIds.has(w.id))
            const nextCustomEntries = await Promise.all(customTypes.map(async wt => {
              const items = await props.control<CursorWorkspaceView[]>('acp.workspaces.list', { targetDeviceId: host.deviceId, backend: wt.id }).catch(() => [])
              return [wt.id, items] as const
            }))
            if (nextStatus !== undefined) setStatus(nextStatus)
            return {
              workspaces: nextWorkspaces,
              codexWorkspaces: nextCodexWorkspaces,
              cursorWorkspaces: nextCursorWorkspaces,
              antigravityWorkspaces: nextAntigravityWorkspaces,
              piWorkspaces: nextPiWorkspaces,
              opencodeWorkspaces: nextOpencodeWorkspaces,
              claudeWorkspaces: nextClaudeWorkspaces,
              hermesWorkspaces: nextHermesWorkspaces,
              kimiWorkspaces: nextKimiWorkspaces,
              copilotWorkspaces: nextCopilotWorkspaces,
              customAcpWorkspaces: Object.fromEntries(nextCustomEntries),
              status: nextStatus,
            }
          },
          result => connectedProgress(result.status),
        )
        setWorkspaces(result.workspaces)
        setCodexWorkspaces(result.codexWorkspaces)
        setCursorWorkspaces(result.cursorWorkspaces)
        setAntigravityWorkspaces(result.antigravityWorkspaces)
        setPiWorkspaces(result.piWorkspaces)
        setOpencodeWorkspaces(result.opencodeWorkspaces)
        setClaudeWorkspaces(result.claudeWorkspaces)
        setHermesWorkspaces(result.hermesWorkspaces)
        setKimiWorkspaces(result.kimiWorkspaces)
        setCopilotWorkspaces(result.copilotWorkspaces)
        setCustomAcpWorkspaces(result.customAcpWorkspaces)
        setWorkspaceBackend('harness')
        setCodexWorkspaceId(undefined)
        setCursorWorkspaceId(undefined)
        setAntigravityWorkspaceId(undefined)
        setPiWorkspaceId(undefined)
        setOpencodeWorkspaceId(undefined)
        setClaudeWorkspaceId(undefined)
        setHermesWorkspaceId(undefined)
        setKimiWorkspaceId(undefined)
        setCopilotWorkspaceId(undefined)
        setCustomAcpWorkspaceIds({})
        setSelectedHost(host)
        setHarnessWorkspaceId(undefined)
        setPath('')
        setAddingWorkspace(false)
        setDirectory(undefined)
      } catch (reason) {
        setError(connectionErrorMessageFor(reason, t))
      } finally {
        // A failed attempt expands the full Host list again; a successful one
        // is represented by `selectedHost`.
        setConnectingHost(undefined)
        setBusy(false)
      }
    }

    React.useEffect(() => {
      const targetDeviceId = selectedHost?.deviceId
      if (!open || !addingWorkspace || directoryRequest?.kind !== 'preview' || !targetDeviceId || busy) return
      let active = true
      const timer = window.setTimeout(() => {
        void props.control<RemoteDirectoryListing>('directory.list', { targetDeviceId, path: directoryRequest.path }).then(listing => {
          if (active) setDirectory(listing)
        }).catch(() => {
          // A typed path may be incomplete or name a directory the user intends to create.
          if (active) setDirectory(undefined)
        }).finally(() => {
          if (active) setDirectoryRequest(undefined)
        })
      }, 350)
      return () => { active = false; window.clearTimeout(timer) }
    }, [open, addingWorkspace, directoryRequest, selectedHost?.deviceId, busy, props.control])

    const browseDirectory = async (nextPath?: string): Promise<void> => {
      if (selectedHost === undefined) return
      const run = ++browseRun.current
      if (workspaceLists.current) workspaceLists.current.scrollTop = 0
      setDirectoryRequest({ kind: 'browse' })
      setBusy(true)
      setError(undefined)
      try {
        const listing = await props.control<RemoteDirectoryListing>('directory.list', {
          targetDeviceId: selectedHost.deviceId,
          ...(nextPath === undefined ? {} : { path: nextPath }),
        })
        if (run !== browseRun.current) return
        setDirectory(listing)
        setCodexWorkspaceId(undefined)
        setCursorWorkspaceId(undefined)
        setAntigravityWorkspaceId(undefined)
        setPiWorkspaceId(undefined)
        setOpencodeWorkspaceId(undefined)
        setClaudeWorkspaceId(undefined)
        setHermesWorkspaceId(undefined)
        setKimiWorkspaceId(undefined)
        setCopilotWorkspaceId(undefined)
        setCustomAcpWorkspaceIds({})
        setPath(listing.path)
      } catch (reason) {
        if (run === browseRun.current) setError(connectionErrorMessageFor(reason, t))
      } finally {
        if (run === browseRun.current) {
          setDirectoryRequest(undefined)
          setBusy(false)
        }
      }
    }

    const startAddingWorkspace = (backend: string): void => {
      setAddingWorkspace(true)
      setWorkspaceBackend(backend)
      setCodexWorkspaceId(undefined)
      setCursorWorkspaceId(undefined)
      setAntigravityWorkspaceId(undefined)
      setPiWorkspaceId(undefined)
      setOpencodeWorkspaceId(undefined)
      setClaudeWorkspaceId(undefined)
      setHermesWorkspaceId(undefined)
      setKimiWorkspaceId(undefined)
      setCopilotWorkspaceId(undefined)
      setCustomAcpWorkspaceIds({})
      setShowAllWorkspaces(false)
      setShowAllCodexWorkspaces(false)
      setShowAllCursorWorkspaces(false)
      setShowAllAntigravityWorkspaces(false)
      setShowAllPiWorkspaces(false)
      setShowAllOpencodeWorkspaces(false)
      setShowAllClaudeWorkspaces(false)
      setShowAllHermesWorkspaces(false)
      setShowAllKimiWorkspaces(false)
      setShowAllCopilotWorkspaces(false)
      setShowAllCustomAcpWorkspaces({})
      setDirectory(undefined)
      setHarnessWorkspaceId(undefined)
      setPath('')
      void browseDirectory()
    }

    const cancelAddingWorkspace = (): void => {
      setDirectoryRequest(undefined)
      setError(undefined)
      setAddingWorkspace(false)
      setWorkspaceBackend('harness')
      setCodexWorkspaceId(undefined)
      setCursorWorkspaceId(undefined)
      setAntigravityWorkspaceId(undefined)
      setPiWorkspaceId(undefined)
      setOpencodeWorkspaceId(undefined)
      setClaudeWorkspaceId(undefined)
      setHermesWorkspaceId(undefined)
      setKimiWorkspaceId(undefined)
      setCopilotWorkspaceId(undefined)
      setCustomAcpWorkspaceIds({})
      setDirectory(undefined)
      setHarnessWorkspaceId(undefined)
      setPath('')
    }

    const refreshRemote = async (): Promise<void> => {
      setBusy(true)
      setRefreshingHosts(true)
      setNotice(undefined)
      setError(undefined)
      try {
        const nextStatus = await props.control<RemoteStatus>('status')
        setStatus(nextStatus)
        if (nextStatus.controlUnavailable) {
          setNeedsAuthorization(undefined)
          setError(t('remoteControlUnavailable'))
          return
        }
        if (nextStatus.startupError !== undefined) {
          setDevices([])
          setNeedsAuthorization(undefined)
          setSelectedHost(undefined)
          setWorkspaces([])
          setCodexWorkspaces([])
          setCursorWorkspaces([])
          setAntigravityWorkspaces([])
          setPiWorkspaces([])
          setOpencodeWorkspaces([])
          setClaudeWorkspaces([])
          setHermesWorkspaces([])
          setKimiWorkspaces([])
          setCopilotWorkspaces([])
          setShowAllWorkspaces(false)
          setShowAllCodexWorkspaces(false)
          setShowAllCursorWorkspaces(false)
          setShowAllAntigravityWorkspaces(false)
          setShowAllPiWorkspaces(false)
          setShowAllOpencodeWorkspaces(false)
          setShowAllClaudeWorkspaces(false)
          setShowAllHermesWorkspaces(false)
          setShowAllKimiWorkspaces(false)
          setShowAllCopilotWorkspaces(false)
          setWorkspaceBackend('harness')
          setCodexWorkspaceId(undefined)
          setCursorWorkspaceId(undefined)
          setAntigravityWorkspaceId(undefined)
          setPiWorkspaceId(undefined)
          setOpencodeWorkspaceId(undefined)
          setClaudeWorkspaceId(undefined)
          setHermesWorkspaceId(undefined)
          setKimiWorkspaceId(undefined)
          setCopilotWorkspaceId(undefined)
          setHarnessWorkspaceId(undefined)
          setPath('')
          setAddingWorkspace(false)
          setDirectory(undefined)
          setError(startupErrorMessage(nextStatus.startupError, t))
          return
        }
        if (nextStatus.host?.pairingHostOnly) {
          // Host credentials establish an inbound-only signed-in view. Never
          // query/derive a Client identity or discover controllable Hosts here.
          setNeedsAuthorization(!nextStatus.host.authorized || nextStatus.host.accountRequired)
          setDevices([])
          setDiscoveryUnavailable(false)
          chooseAnotherHost()
          return
        }
        if (!nextStatus.available) {
          setDevices([])
          setNeedsAuthorization(false)
          setSelectedHost(undefined)
          setWorkspaces([])
          setCodexWorkspaces([])
          setCursorWorkspaces([])
          setAntigravityWorkspaces([])
          setPiWorkspaces([])
          setOpencodeWorkspaces([])
          setClaudeWorkspaces([])
          setHermesWorkspaces([])
          setKimiWorkspaces([])
          setCopilotWorkspaces([])
          setShowAllWorkspaces(false)
          setShowAllCodexWorkspaces(false)
          setShowAllCursorWorkspaces(false)
          setShowAllAntigravityWorkspaces(false)
          setShowAllPiWorkspaces(false)
          setShowAllOpencodeWorkspaces(false)
          setShowAllClaudeWorkspaces(false)
          setShowAllHermesWorkspaces(false)
          setShowAllKimiWorkspaces(false)
          setShowAllCopilotWorkspaces(false)
          setWorkspaceBackend('harness')
          setCodexWorkspaceId(undefined)
          setCursorWorkspaceId(undefined)
          setAntigravityWorkspaceId(undefined)
          setPiWorkspaceId(undefined)
          setOpencodeWorkspaceId(undefined)
          setClaudeWorkspaceId(undefined)
          setHermesWorkspaceId(undefined)
          setKimiWorkspaceId(undefined)
          setCopilotWorkspaceId(undefined)
          setHarnessWorkspaceId(undefined)
          setPath('')
          setAddingWorkspace(false)
          setDirectory(undefined)
          return
        }
        try {
          if (nextStatus.clientAuthRequired) {
            throw Object.assign(new Error('Sign in again.'), { code: 'AUTH_INVALID' })
          }
          const authorization = await props.control<{ hasCredentials: boolean }>('client.authorization.status')
          if (!authorization.hasCredentials) {
            throw Object.assign(new Error('Remote account authorization is required.'), { code: 'ACCOUNT_AUTH_REQUIRED' })
          }
          // Local credentials establish the signed-in view even when Server
          // discovery is unavailable. Local peer status remains authoritative.
          setNeedsAuthorization(false)
          const nextDevices = await props.control<RemoteDevice[]>('devices')
          setDevices(nextDevices)
          setDiscoveryUnavailable(false)
          if (selectedHost !== undefined) {
            const nextSelectedHost = nextDevices.find(device => device.deviceId === selectedHost.deviceId)
            if (nextSelectedHost === undefined) {
              setSelectedHost(undefined)
              setWorkspaces([])
              setCodexWorkspaces([])
              setCursorWorkspaces([])
              setAntigravityWorkspaces([])
              setPiWorkspaces([])
              setOpencodeWorkspaces([])
              setClaudeWorkspaces([])
              setHermesWorkspaces([])
              setKimiWorkspaces([])
              setCopilotWorkspaces([])
              setShowAllWorkspaces(false)
              setShowAllCodexWorkspaces(false)
              setShowAllCursorWorkspaces(false)
              setShowAllAntigravityWorkspaces(false)
              setShowAllPiWorkspaces(false)
              setShowAllOpencodeWorkspaces(false)
              setShowAllClaudeWorkspaces(false)
              setShowAllHermesWorkspaces(false)
              setShowAllKimiWorkspaces(false)
              setShowAllCopilotWorkspaces(false)
              setWorkspaceBackend('harness')
              setCodexWorkspaceId(undefined)
              setCursorWorkspaceId(undefined)
              setAntigravityWorkspaceId(undefined)
              setPiWorkspaceId(undefined)
              setOpencodeWorkspaceId(undefined)
              setClaudeWorkspaceId(undefined)
              setHermesWorkspaceId(undefined)
              setKimiWorkspaceId(undefined)
              setCopilotWorkspaceId(undefined)
              setHarnessWorkspaceId(undefined)
              setPath('')
              setAddingWorkspace(false)
              setDirectory(undefined)
            } else {
              setSelectedHost(nextSelectedHost)
              void props.control<RemoteWorkspaceView[]>('workspaces.list', { targetDeviceId: nextSelectedHost.deviceId })
                .then(w => setWorkspaces(w)).catch(() => undefined)
              void props.control<CodexWorkspaceView[]>('codex.workspaces.list', { targetDeviceId: nextSelectedHost.deviceId })
                .then(w => setCodexWorkspaces(w)).catch(() => undefined)
              void props.control<CursorWorkspaceView[]>('cursor.workspaces.list', { targetDeviceId: nextSelectedHost.deviceId })
                .then(w => setCursorWorkspaces(w)).catch(() => undefined)
              void props.control<CursorWorkspaceView[]>('antigravity.workspaces.list', { targetDeviceId: nextSelectedHost.deviceId })
                .then(w => setAntigravityWorkspaces(w)).catch(() => undefined)
              void props.control<CursorWorkspaceView[]>('pi.workspaces.list', { targetDeviceId: nextSelectedHost.deviceId })
                .then(w => setPiWorkspaces(w)).catch(() => undefined)
              void props.control<CursorWorkspaceView[]>('opencode.workspaces.list', { targetDeviceId: nextSelectedHost.deviceId })
                .then(w => setOpencodeWorkspaces(w)).catch(() => undefined)
              void props.control<CursorWorkspaceView[]>('claude.workspaces.list', { targetDeviceId: nextSelectedHost.deviceId })
                .then(w => setClaudeWorkspaces(w)).catch(() => undefined)
              void props.control<CursorWorkspaceView[]>('hermes.workspaces.list', { targetDeviceId: nextSelectedHost.deviceId })
                .then(w => setHermesWorkspaces(w)).catch(() => undefined)
              void props.control<CursorWorkspaceView[]>('kimi.workspaces.list', { targetDeviceId: nextSelectedHost.deviceId })
                .then(w => setKimiWorkspaces(w)).catch(() => undefined)
              void props.control<CursorWorkspaceView[]>('copilot.workspaces.list', { targetDeviceId: nextSelectedHost.deviceId })
                .then(w => setCopilotWorkspaces(w)).catch(() => undefined)
            }
          }
        } catch (reason) {
          // A transient Server outage is not a sign-out. Keep the last known
          // device/session view and only show login for explicit auth failures.
          const code = typeof reason === 'object' && reason !== null && 'code' in reason
            ? String((reason as { code: unknown }).code)
            : ''
          if (['ACCOUNT_AUTH_REQUIRED', 'AUTH_INVALID', 'AUTH_REQUIRED', 'TOKEN_EXPIRED', 'DEVICE_REVOKED', 'DEVICE_OWNERSHIP_REQUIRED'].includes(code)) {
            setDevices([])
            setNeedsAuthorization(true)
            setSelectedHost(undefined)
            setWorkspaces([])
            setCodexWorkspaces([])
            setCursorWorkspaces([])
            setAntigravityWorkspaces([])
            setPiWorkspaces([])
            setOpencodeWorkspaces([])
            setClaudeWorkspaces([])
            setHermesWorkspaces([])
            setKimiWorkspaces([])
            setCopilotWorkspaces([])
            setShowAllWorkspaces(false)
            setShowAllCodexWorkspaces(false)
            setShowAllCursorWorkspaces(false)
            setShowAllAntigravityWorkspaces(false)
            setShowAllPiWorkspaces(false)
            setShowAllOpencodeWorkspaces(false)
            setShowAllClaudeWorkspaces(false)
            setShowAllHermesWorkspaces(false)
            setShowAllKimiWorkspaces(false)
            setShowAllCopilotWorkspaces(false)
            setWorkspaceBackend('harness')
            setCodexWorkspaceId(undefined)
            setCursorWorkspaceId(undefined)
            setAntigravityWorkspaceId(undefined)
            setPiWorkspaceId(undefined)
            setOpencodeWorkspaceId(undefined)
            setClaudeWorkspaceId(undefined)
            setHermesWorkspaceId(undefined)
            setKimiWorkspaceId(undefined)
            setCopilotWorkspaceId(undefined)
            setHarnessWorkspaceId(undefined)
            setPath('')
            setAddingWorkspace(false)
            setDirectory(undefined)
          } else {
            const unavailable = code === 'CONNECTION_FAILED' || messageOf(reason, t) === t('serverUnavailableError')
            if (unavailable) {
              setDiscoveryUnavailable(true)
            } else setError(messageOf(reason, t))
          }
        }
      } catch (reason) {
        setError(connectionErrorMessageFor(reason, t))
      } finally {
        setRefreshingHosts(false)
        setBusy(false)
      }
    }

    const show = async (): Promise<void> => {
      setShowAllWorkspaces(false)
      setShowAllCodexWorkspaces(false)
      setShowAllCursorWorkspaces(false)
      setShowAllAntigravityWorkspaces(false)
      setShowAllPiWorkspaces(false)
      setShowAllOpencodeWorkspaces(false)
      setShowAllClaudeWorkspaces(false)
      setShowAllHermesWorkspaces(false)
      setShowAllKimiWorkspaces(false)
      setShowAllCopilotWorkspaces(false)
      setOpen(true)
      await refreshRemote()
    }

    React.useEffect(() => props.subscribeOpen(() => { void show() }), [props.subscribeOpen, show])

    React.useEffect(() => {
      // The pushed status drives the sidebar entry (update badge, remote mode)
      // and the open modal alike; the subscription replays the latest status
      // immediately, so the entry reflects the startup registry check without
      // waiting for the modal to be opened.
      let sidebarSeeded = false
      return props.statusFeed.subscribe(next => {
        setStatus(next)
        if (next.controlUnavailable !== true) {
          if (next.sidebarEntry !== undefined) {
            sidebarSeeded = true
            props.sidebarEntry.publish(next.sidebarEntry)
          } else if (!sidebarSeeded) {
            sidebarSeeded = true
            void props.control<PluginSettingsView>('settings.get')
              .then(view => props.sidebarEntry.publish(view.config.sidebar?.entry ?? DEFAULT_SIDEBAR_ENTRY))
              .catch(() => undefined)
          }
        }
        if (next.host?.pairingHostOnly) {
          setNeedsAuthorization(!next.host.authorized || next.host.accountRequired)
          setDevices([])
          setSelectedHost(undefined)
          setConnectingHost(undefined)
        }
        if (next.host?.online) {
          setDiscoveryUnavailable(false)
        }
      })
    }, [props.statusFeed, props.control, props.sidebarEntry])

    const chooseAnotherHost = (): void => {
      setSelectedHost(undefined)
      setWorkspaces([])
      setCodexWorkspaces([])
      setCursorWorkspaces([])
      setAntigravityWorkspaces([])
      setPiWorkspaces([])
      setOpencodeWorkspaces([])
      setClaudeWorkspaces([])
      setHermesWorkspaces([])
      setKimiWorkspaces([])
      setCopilotWorkspaces([])
      setShowAllWorkspaces(false)
      setShowAllCodexWorkspaces(false)
      setShowAllCursorWorkspaces(false)
      setShowAllAntigravityWorkspaces(false)
      setShowAllPiWorkspaces(false)
      setShowAllOpencodeWorkspaces(false)
      setShowAllClaudeWorkspaces(false)
      setShowAllHermesWorkspaces(false)
      setShowAllKimiWorkspaces(false)
      setShowAllCopilotWorkspaces(false)
      setWorkspaceBackend('harness')
      setCodexWorkspaceId(undefined)
      setCursorWorkspaceId(undefined)
      setAntigravityWorkspaceId(undefined)
      setPiWorkspaceId(undefined)
      setOpencodeWorkspaceId(undefined)
      setClaudeWorkspaceId(undefined)
      setHermesWorkspaceId(undefined)
      setKimiWorkspaceId(undefined)
      setCopilotWorkspaceId(undefined)
      setDirectory(undefined)
      setHarnessWorkspaceId(undefined)
      setPath('')
      setAddingWorkspace(false)
      setError(undefined)
    }

    const resetLoginFlow = (): void => {
      providerRequestRun.current += 1
      qrFlowRun.current += 1
      setQrSession(undefined)
      setQrImage(undefined)
      setQrExpired(false)
      setQrFailed(false)
      setOAuthProviders([])
      setPairingServerUrl(undefined)
      setProvidersFailed(false)
      setProvidersLoading(false)
      setLoginMethod('password')
      loginMethodManuallySelected.current = false
      setPassword('')
      setError(undefined)
      setNotice(undefined)
    }

    const saveLoginServer = async (serverUrlOverride?: string): Promise<void> => {
      const nextServerUrl = (serverUrlOverride ?? loginServerUrl).trim()
      if (nextServerUrl === '' || savingServer) return
      resetLoginFlow()
      setSavingServer(true)
      setBusy(true)
      try {
        const view = await props.control<PluginSettingsView>('settings.server.set', { serverUrl: nextServerUrl })
        if (view.applies !== 'live') {
          setNotice(t('serverSaved'))
          return
        }
        const nextStatus = await props.control<RemoteStatus>('status')
        setStatus(nextStatus)
        setLoginServerUrl(nextStatus.serverUrl ?? loginServerUrl.trim())
        setEditingServer(false)
        setProviderReload(value => value + 1)
      } catch (reason) {
        setError(messageOf(reason, t))
      } finally {
        setSavingServer(false)
        setBusy(false)
      }
    }

    const clientVerification = useAccountVerification(React, open && loginMethod === 'password' ? loginServerUrl : undefined)
    const hostVerification = useAccountVerification(React, open ? status?.serverUrl : undefined)

    const signInClient = async (): Promise<void> => {
      if (serverDirty || savingServer || loginServerUrl.trim() === '' || (clientVerification.pending ? !clientVerification.ready : email.trim() === '' || password === '')) return
      setBusy(true)
      setError(undefined)
      try {
        if (status?.clientAuthRequired) {
          await props.control('client.account.login', { email: email.trim(), password, verification: clientVerification.verification })
        } else {
          await props.control('settings.configure', {
            role: 'client',
            serverUrl: loginServerUrl.trim(),
            email: email.trim(),
            password,
            verification: clientVerification.verification,
          })
        }
        clientVerification.clear()
        setDevices(await props.control<RemoteDevice[]>('devices'))
        setStatus(await props.control<RemoteStatus>('status'))
        setNeedsAuthorization(false)
        setPassword('')
      } catch (reason) {
        if (clientVerification.handle(reason)) setPassword('')
        else setError(connectionErrorMessageFor(reason, t))
      } finally {
        setBusy(false)
      }
    }

    const authorizeHost = async (kind: 'account' | 'code'): Promise<void> => {
      if (kind === 'account' && (hostVerification.pending ? !hostVerification.ready : hostEmail.trim() === '' || hostPassword === '')) return
      if (kind === 'code' && hostRegistrationCode.trim() === '') return
      setBusy(true)
      setError(undefined)
      try {
        if (kind === 'account') {
          await props.control('host.account.login', { email: hostEmail.trim(), password: hostPassword, verification: hostVerification.verification })
          hostVerification.clear()
          setHostPassword('')
        } else {
          await props.control('host.registration-code.submit', { code: hostRegistrationCode.trim() })
          setHostRegistrationCode('')
        }
        setStatus(await props.control<RemoteStatus>('status'))
      } catch (reason) {
        if (kind === 'account' && hostVerification.handle(reason)) setHostPassword('')
        else setError(connectionErrorMessageFor(reason, t))
      } finally {
        setBusy(false)
      }
    }

    const openLocalWorkspaces = async (): Promise<void> => {
      setBusy(true)
      setError(undefined)
      try {
        await props.control('mode.set', { mode: 'local' })
        window.location.reload()
      } catch (reason) {
        setError(messageOf(reason, t))
        setBusy(false)
      }
    }

    const setCurrentDeviceControl = async (enabled: boolean): Promise<void> => {
      setBusy(true)
      setError(undefined)
      try {
        setStatus(await props.control<RemoteStatus>('host.authorization.set', { enabled }))
      } catch (reason) {
        setError(messageOf(reason, t))
      } finally {
        setBusy(false)
      }
    }

    const logoutRemote = async (): Promise<void> => {
      qrFlowRun.current += 1
      progressRun.current += 1
      setBusy(true)
      setError(undefined)
      try {
        await props.control('settings.logout')
        setDevices([])
        setSelectedHost(undefined)
        setConnectingHost(undefined)
        setWorkspaces([])
        setCodexWorkspaces([])
        setCursorWorkspaces([])
        setAntigravityWorkspaces([])
        setPiWorkspaces([])
        setOpencodeWorkspaces([])
        setClaudeWorkspaces([])
        setHermesWorkspaces([])
        setKimiWorkspaces([])
        setCopilotWorkspaces([])
        setDirectory(undefined)
        setHarnessWorkspaceId(undefined)
        setPath('')
        setPassword('')
        setProgress(undefined)
        setNeedsAuthorization(true)
        setQrSession(undefined)
        setQrImage(undefined)
        setQrExpired(false)
        setQrFailed(false)
        setStatus(await props.control<RemoteStatus>('status'))
      } catch (reason) {
        setError(messageOf(reason, t))
      } finally {
        setBusy(false)
      }
    }

    const openWorkspace = async (selection?:
      | { backend: string; path: string; workspaceId?: string }): Promise<void> => {
      // Aggregated Host edits are staged by the checkbox table and applied by
      // its single confirm action; legacy single-workspace shortcuts do not
      // connect immediately. Creating a new Workspace keeps the legacy path.
      if (status?.sessionAggregation === true && !addingWorkspace) return
      const targetBackend = selection?.backend ?? workspaceBackend
      const targetPath = (selection?.path ?? path).trim()
      const targetHarnessWorkspaceId = selection?.backend === 'harness'
        ? selection.workspaceId
        : selection === undefined ? harnessWorkspaceId : undefined
      const targetCodexWorkspaceId = selection?.backend === 'codex'
        ? selection.workspaceId
        : selection === undefined ? codexWorkspaceId : undefined
      const targetCursorWorkspaceId = selection?.backend === 'cursor'
        ? selection.workspaceId
        : selection === undefined ? cursorWorkspaceId : undefined
      const targetAntigravityWorkspaceId = selection?.backend === 'antigravity'
        ? selection.workspaceId
        : selection === undefined ? antigravityWorkspaceId : undefined
      const targetPiWorkspaceId = selection?.backend === 'pi'
        ? selection.workspaceId
        : selection === undefined ? piWorkspaceId : undefined
      const targetOpencodeWorkspaceId = selection?.backend === 'opencode'
        ? selection.workspaceId
        : selection === undefined ? opencodeWorkspaceId : undefined
      const targetClaudeWorkspaceId = selection?.backend === 'claude'
        ? selection.workspaceId
        : selection === undefined ? claudeWorkspaceId : undefined
      const targetHermesWorkspaceId = selection?.backend === 'hermes'
        ? selection.workspaceId
        : selection === undefined ? hermesWorkspaceId : undefined
      const targetKimiWorkspaceId = selection?.backend === 'kimi'
        ? selection.workspaceId
        : selection === undefined ? kimiWorkspaceId : undefined
      const targetCopilotWorkspaceId = selection?.backend === 'copilot'
        ? selection.workspaceId
        : selection === undefined ? copilotWorkspaceId : undefined
      const createWorkspace = selection === undefined && addingWorkspace
      if (selectedHost === undefined
        || targetPath === ''
        || !createWorkspace && targetBackend === 'harness' && targetHarnessWorkspaceId === undefined
        || !createWorkspace && targetBackend === 'codex' && targetCodexWorkspaceId === undefined
        || !createWorkspace && targetBackend === 'cursor' && targetCursorWorkspaceId === undefined && targetPath === ''
        || !createWorkspace && targetBackend === 'antigravity' && targetAntigravityWorkspaceId === undefined && targetPath === '') return
      setDirectoryRequest(undefined)
      setBusy(true)
      setError(undefined)
      try {
        const nextStatus = await (targetBackend === 'codex'
          ? createWorkspace
            ? props.control<RemoteStatus>('codex.workspace.create', {
              targetDeviceId: selectedHost.deviceId,
              path: targetPath,
            })
            : props.control<RemoteStatus>('codex.workspace.open', {
              targetDeviceId: selectedHost.deviceId,
              workspaceId: targetCodexWorkspaceId,
            })
          : targetBackend !== 'harness'
            ? (() => {
              const workspaceId = ({ cursor: targetCursorWorkspaceId, antigravity: targetAntigravityWorkspaceId,
                pi: targetPiWorkspaceId, opencode: targetOpencodeWorkspaceId, claude: targetClaudeWorkspaceId,
                hermes: targetHermesWorkspaceId, kimi: targetKimiWorkspaceId, copilot: targetCopilotWorkspaceId } as Record<string, string | undefined>)[targetBackend]
                ?? (selection?.workspaceId ?? (selection === undefined ? customAcpWorkspaceIds[targetBackend] : undefined))
              const isBuiltinAcp = ['cursor', 'antigravity', 'pi', 'opencode', 'claude', 'hermes', 'kimi', 'copilot'].includes(targetBackend)
              if (isBuiltinAcp) {
                return createWorkspace || workspaceId === undefined
                  ? props.control<RemoteStatus>(`${targetBackend}.workspace.create`, { targetDeviceId: selectedHost.deviceId, path: targetPath })
                  : props.control<RemoteStatus>(`${targetBackend}.workspace.open`, { targetDeviceId: selectedHost.deviceId, workspaceId })
              }
              return createWorkspace || workspaceId === undefined
                ? props.control<RemoteStatus>('acp.workspace.create', { targetDeviceId: selectedHost.deviceId, backend: targetBackend, path: targetPath })
                : props.control<RemoteStatus>('acp.workspace.open', { targetDeviceId: selectedHost.deviceId, backend: targetBackend, workspaceId })
            })()
                  : props.control<RemoteStatus>('workspace.open', {
                    targetDeviceId: selectedHost.deviceId,
                    path: targetPath,
                    ...(!createWorkspace && targetHarnessWorkspaceId !== undefined ? { workspaceId: targetHarnessWorkspaceId } : {}),
                  }))
        setStatus(nextStatus)
        if (nextStatus.workspaceSelection !== undefined) {
          window.sessionStorage.setItem(pendingWorkspaceSelectionKey, JSON.stringify(nextStatus.workspaceSelection))
        }
        window.location.reload()
      } catch (reason) {
        setError(messageOf(reason, t))
        setBusy(false)
      }
    }

    const reauth = status?.clientAuthRequired === true
    const remoteLabel = reauth ? t('clientSignInAgain') : status?.mode === 'remote'
      ? t('activeRemote', { name: status.target?.name ?? t('host') })
      : t('remoteEntry')
    const remoteActionLabel = !reauth && status?.mode === 'remote'
      ? `${remoteLabel} · ${t('exitRemote')}`
      : remoteLabel
    function showMoreWorkspaces(listId: string, label: string, onClick: () => void) {
      return React.createElement('button', {
        type: 'button',
        className: 'dshRemoteWorkspaceMore',
        disabled: busy,
        'aria-controls': listId,
        onClick,
      }, label)
    }

    const visibleFolders = directory?.entries.filter(entry => !entry.hidden) ?? []
    const visibleWorkspaces = showAllWorkspaces ? workspaces : workspaces.slice(0, 3)
    const visibleCodexWorkspaces = showAllCodexWorkspaces ? codexWorkspaces : codexWorkspaces.slice(0, 3)
    const visibleCursorWorkspaces = showAllCursorWorkspaces ? cursorWorkspaces : cursorWorkspaces.slice(0, 3)
    const visibleAntigravityWorkspaces = showAllAntigravityWorkspaces ? antigravityWorkspaces : antigravityWorkspaces.slice(0, 3)
    const visiblePiWorkspaces = showAllPiWorkspaces ? piWorkspaces : piWorkspaces.slice(0, 3)
    const visibleOpencodeWorkspaces = showAllOpencodeWorkspaces ? opencodeWorkspaces : opencodeWorkspaces.slice(0, 3)
    const visibleClaudeWorkspaces = showAllClaudeWorkspaces ? claudeWorkspaces : claudeWorkspaces.slice(0, 3)
    const visibleHermesWorkspaces = showAllHermesWorkspaces ? hermesWorkspaces : hermesWorkspaces.slice(0, 3)
    const visibleKimiWorkspaces = showAllKimiWorkspaces ? kimiWorkspaces : kimiWorkspaces.slice(0, 3)
    const visibleCopilotWorkspaces = showAllCopilotWorkspaces ? copilotWorkspaces : copilotWorkspaces.slice(0, 3)
    // Runtime features already validate both negotiated capabilities and
    // workspace readiness, including the existing CodeX legacy fallback.
    const codexAvailable = status?.remoteFeatures?.codex === true
    const cursorAvailable = status?.remoteFeatures?.cursor === true
    const antigravityAvailable = status?.remoteFeatures?.antigravity === true
    const piAvailable = status?.remoteFeatures?.pi === true
    const opencodeAvailable = status?.remoteFeatures?.opencode === true
    const claudeAvailable = status?.remoteFeatures?.claude === true
    const hermesAvailable = status?.remoteFeatures?.hermes === true
    const kimiAvailable = status?.remoteFeatures?.kimi === true
    const copilotAvailable = status?.remoteFeatures?.copilot === true
    const customAcpBackends = (status?.remoteFeatures?.workspaceTypes ?? [])
      .filter(wt => wt.available && !['harness', 'codex', 'cursor', 'antigravity', 'pi', 'opencode', 'claude', 'hermes', 'kimi', 'copilot'].includes(wt.id))
    const federationEditing = selectedHost !== undefined && status?.sessionAggregation === true && !addingWorkspace
    const connectedDshSelection = selectedHost === undefined ? undefined : status?.federatedDshWorkspaces?.[selectedHost.deviceId]
    const hostFederatedNative = selectedHost !== undefined
      && (status?.federatedHosts ?? []).some(host => host.deviceId === selectedHost.deviceId)
    const hostFederatedVirtual = selectedHost !== undefined
      && ((status?.federatedWorkspaces ?? []).some(workspace => workspace.targetDeviceId === selectedHost.deviceId)
        || (status?.federatedHosts ?? []).some(host => host.virtual === true
          && host.deviceId.startsWith(`${selectedHost.deviceId}#virtual#`)))
    const hostFederated = hostFederatedNative || hostFederatedVirtual
    // A virtual-only Host has no native DSH source, so it has no checked DSH
    // rows. Only a real native source may fall back to selecting all DSH Workspaces.
    const initialDshSelection = hostFederated
      ? connectedDshSelection ?? (hostFederatedNative ? workspaces.map(workspace => workspace.workspaceId) : [])
      : workspaces.map(workspace => workspace.workspaceId)
    const initialOptionalSelection = (status?.federatedWorkspaces ?? [])
      .filter(workspace => workspace.targetDeviceId === selectedHost?.deviceId && workspace.backend !== 'harness')
      .map(workspace => `${workspace.backend}\u0000${workspace.workspaceId}`)
    const selectedDshWorkspaceIds = draftDshWorkspaceIds ?? initialDshSelection
    const selectedOptionalWorkspaceKeys = draftOptionalWorkspaceKeys ?? initialOptionalSelection
    const selectedDshSet = new Set(selectedDshWorkspaceIds)
    const selectedOptionalSet = new Set(selectedOptionalWorkspaceKeys)
    const toggleFederatedWorkspace = (backend: string, workspaceId: string): void => {
      if (selectedHost === undefined || busy) return
      if (backend === 'harness') {
        const next = new Set(selectedDshWorkspaceIds)
        if (next.has(workspaceId)) next.delete(workspaceId)
        else next.add(workspaceId)
        setDraftDshWorkspaceIds([...next])
        return
      }
      const key = `${backend}\u0000${workspaceId}`
      const next = new Set(selectedOptionalWorkspaceKeys)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      setDraftOptionalWorkspaceKeys([...next])
    }
    const federationChoiceProps = (backend: string, workspaceId: string): Record<string, string | boolean> => {
      if (!federationEditing) return {}
      const checked = backend === 'harness'
        ? selectedDshSet.has(workspaceId)
        : selectedOptionalSet.has(`${backend}\u0000${workspaceId}`)
      return {
        'data-federation-backend': backend,
        'data-federation-workspace': workspaceId,
        'data-federation-checked': String(checked),
        'aria-pressed': checked,
      }
    }
    const handleFederationChoiceClick = (event: {
      target: EventTarget
      preventDefault(): void
      stopPropagation(): void
    }): void => {
      if (!federationEditing) return
      const target = event.target as Element | null
      const button = target?.closest?.('button[data-federation-backend]') as HTMLElement | null | undefined
      if (button === null || button === undefined) return
      event.preventDefault()
      event.stopPropagation()
      toggleFederatedWorkspace(button.dataset.federationBackend ?? '', button.dataset.federationWorkspace ?? '')
    }
    const applyFederationSelection = (): void => {
      if (!federationEditing || selectedHost === undefined || busy) return
      setBusy(true)
      setError(undefined)
      const workspacesToSync = selectedOptionalWorkspaceKeys.map(key => {
        const separator = key.indexOf('\u0000')
        return { backend: key.slice(0, separator), workspaceId: key.slice(separator + 1) }
      })
      void props.control<RemoteStatus>('federation.applySelection', {
        targetDeviceId: selectedHost.deviceId,
        dshWorkspaceIds: selectedDshWorkspaceIds,
        workspaces: workspacesToSync,
      }).then(nextStatus => {
        setStatus(nextStatus)
        window.location.reload()
      }).catch((reason: unknown) => {
        setError(messageOf(reason, t))
        setBusy(false)
      })
    }

    // The status payload crosses the loopback SSE wire; a malformed update
    // field reads as "no update info" rather than feeding render-time parsing.
    const rawUpdate = status?.update
    const updateInfo = rawUpdate !== undefined
      && typeof rawUpdate.currentVersion === 'string'
      && typeof rawUpdate.latestVersion === 'string'
      ? rawUpdate
      : undefined
    const localUpdateAvailable = updateInfo !== undefined
      && compareVersions(updateInfo.currentVersion, updateInfo.latestVersion) < 0
    const updateNotice = updateInfo !== undefined && localUpdateAvailable
      ? t('updateAvailable', { latest: updateInfo.latestVersion, current: updateInfo.currentVersion })
      : undefined
    const releasesUrl = 'https://github.com/liguobao/ds-harness-remote/releases'
    const canUpgradeInPlace = updateInfo?.upgrade === 'ready'
    const startLocalUpgrade = async (): Promise<void> => {
      if (!canUpgradeInPlace || updateInfo === undefined) return
      setUpgradePhase('running')
      setUpgradeError(undefined)
      try {
        const result = await props.control<{ status: string; message?: string }>('plugin.update', {
          version: updateInfo.latestVersion,
        })
        if (result.status === 'started') {
          setUpgradePhase('started')
          return
        }
        if (result.status === 'manual') {
          setUpgradePhase('idle')
          window.open(releasesUrl, '_blank', 'noopener')
          return
        }
        setUpgradePhase('failed')
        setUpgradeError(typeof result.message === 'string' && result.message !== '' ? result.message : t('pluginUpdateFailed'))
      } catch (reason) {
        // A lost response is ambiguous: the manager unloads this plugin once
        // installation starts, but a network error before the request reached
        // the Host looks identical. Decide from the Host's reported version.
        setUpgradePhase('verifying')
        const outcome = await settleLostUpgrade(
          () => props.control<RemoteStatus>('status'),
          updateInfo.latestVersion,
        )
        if (outcome === 'upgraded') {
          setUpgradePhase('started')
          return
        }
        setUpgradePhase('unknown')
        setUpgradeError(messageOf(reason, t))
      }
    }
    const deviceUpdateAvailable = (device: RemoteDevice): boolean =>
      updateInfo !== undefined
      && device.clientVersion !== undefined
      && compareVersions(device.clientVersion, updateInfo.latestVersion) < 0
    const selectedHostDetails = selectedHost === undefined ? undefined : [
      formatPlatform(selectedHost.platform),
      selectedHost.harnessVersion === undefined ? undefined : t('harnessVersion', { version: selectedHost.harnessVersion }),
      selectedHost.clientVersion === undefined ? undefined : t('pluginVersion', { version: selectedHost.clientVersion }),
      deviceUpdateAvailable(selectedHost) ? t('updateAvailableTag') : undefined,
    ].filter(Boolean).join(' · ')
    const connectedClients = status?.host?.connectedClients ?? []
    // Remote Web names each browser with its own default in the site's language at registration,
    // so a phone browser can show up in Chinese in a Russian Harness. Custom names stay as they are.
    const clientDisplayName = (client: { name: string; platform?: string }): string => {
      const name = client.name.trim()
      if (name === '') return t('unknownDevice')
      return client.platform === 'web' && isRemoteWebDefaultBrowserName(name) ? t('webBrowserDevice') : name
    }
    const connectedCount = connectedClients.length
    const connectedCountLabel = connectedCount === 0 ? t('noConnectedDevices') : t('connectedClientCount', { count: connectedCount })
    const connectedMenu = !needsAuthorization && status?.hostAuthorizationAvailable === true
      ? React.createElement('div', {
        className: 'dshRemoteConnectedMenu',
        onBlur: (event: FocusEvent) => {
          if (!(event.currentTarget as HTMLElement).contains(event.relatedTarget as Node | null)) setDevicesOpen(false)
        },
      },
        React.createElement('button', {
          type: 'button',
          className: 'dshRemoteConnectedCount',
          ref: connectedCountRef,
          disabled: connectedCount === 0,
          'aria-expanded': connectedCount > 0 ? devicesOpen : undefined,
          'aria-controls': devicesOpen ? 'connected-devices' : undefined,
          onClick: () => {
            if (devicesOpen) {
              setDevicesOpen(false)
              return
            }
            updateConnectedPanelLayout()
            setDevicesOpen(true)
          },
        }, connectedCountLabel),
        devicesOpen && connectedCount > 0
          ? React.createElement('div', {
            className: 'dshRemoteConnectedPanel',
            id: 'connected-devices',
            role: 'region',
            tabIndex: 0,
            'aria-label': t('currentConnectedDevices'),
            style: connectedPanelStyle,
          },
            React.createElement('div', { className: 'dshRemoteConnectedPanelHeader' },
              React.createElement('strong', { className: 'dshRemoteConnectedPanelTitle' }, t('currentConnectedDevices')),
              React.createElement(ServerNotice, {
                countdownOnly: true,
                offline: status?.host?.online === false && status.host.reconnecting,
                linked: connectedCount > 0, expiresAt: status?.host?.recoveryExpiresAt, t,
              })),
            React.createElement(
              'div',
              { className: 'dshRemoteClientList', 'aria-label': t('currentConnectedDevices') },
              ...connectedClients.map(client => React.createElement('div', {
                key: client.deviceId,
                className: 'dshRemoteClientRow',
              },
                React.createElement('span', null,
                  React.createElement('strong', null, clientDisplayName(client)),
                  React.createElement('small', null, [
                    client.platform === undefined ? undefined : formatPlatform(client.platform),
                    client.mode === undefined ? undefined : connectedClientModeLabel(client.mode, t),
                  ].filter(Boolean).join(' · '))),
                React.createElement('small', { className: 'dshRemoteClientOnline' }, t('connected')))),
            ))
          : null)
      : null

    // While a Host is connecting only that row stays listed, so the progress
    // panel below the list is visible without scrolling past every device.
    const serverUnavailable = discoveryUnavailable || (status?.host?.online === false
      && status.host.reconnecting && (status.host.lastActiveAt !== undefined || status.host.error === 'CONNECTION_FAILED'))
    const listedHosts = status?.host?.pairingHostOnly ? [] : connectingHost === undefined ? devices : [connectingHost]
    const showHeaderDescription = !(needsAuthorization === false && selectedHost === undefined && connectingHost === undefined)
    const computerIcon = React.createElement('svg', {
      className: 'dshRemoteComputerIcon',
      viewBox: '0 0 16 16',
      fill: 'none',
      stroke: 'currentColor',
      strokeWidth: 1,
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
      'aria-hidden': true,
    },
      React.createElement('rect', { x: 1.5, y: 2.5, width: 13, height: 9, rx: 1.5 }),
      React.createElement('path', { d: 'M5 14h6M8 11.5v2.5' }))
    const remoteActive = status?.mode === 'remote'
    // `wide` is the sidebar being expanded; the row decides whether the seat
    // also carries its label, so the two are kept apart here.
    // Never collapse the active Host and exit into an unlabelled shortcut on an expanded sidebar.
    const labelled = props.wide && (remoteActive || entryForm === 'label')
    // Wide entry: the button stretches full width and carries the update suffix
    // in the host's own update-indicator look. Rail/Compact entries are
    // icon-only, so they get the official 6px brand dot instead.
    const updateDot = localUpdateAvailable
      ? React.createElement('span', { className: 'dshRemoteUpdateDot', title: t('updateBadge'), 'aria-hidden': true })
      : null
    const renderEntry = (entryLabelled: boolean, options: {
      ref?: (node: HTMLElement | null) => void
      inAccountRow?: boolean
    } = {}) => {
      const updateSuffix = localUpdateAvailable && entryLabelled
        ? React.createElement('span', {
          className: 'dshRemoteUpdateSuffix',
          title: updateNotice, 'aria-hidden': true,
        }, t('updateShort', { version: updateInfo?.latestVersion ?? '' }))
        : null
      return React.createElement('div', {
        ...(options.ref === undefined ? {} : { ref: options.ref }),
        className: `dshRemoteSidebarEntry${remoteActive ? ' isActive' : ''}${entryLabelled ? ' isWide' : ' isRail'}${localUpdateAvailable ? ' hasUpdate' : ''}${options.inAccountRow ? ' isAccountRow' : ''}`,
      },
        React.createElement(remoteActive && entryLabelled && !reauth ? 'div' : 'button', {
          ...(remoteActive && entryLabelled && !reauth ? {} : {
            type: 'button',
            disabled: remoteActive && busy,
            onClick: () => void (remoteActive && !reauth ? openLocalWorkspaces() : show()),
          }),
          className: 'dshRemoteModeButton',
          title: entryLabelled ? remoteLabel : remoteActionLabel,
          'aria-label': entryLabelled ? remoteLabel : remoteActionLabel,
        }, computerIcon, entryLabelled
          ? React.createElement('span', { className: 'dshRemoteSidebarLabel' }, remoteLabel)
          : null, entryLabelled ? updateSuffix : updateDot),
        remoteActive && entryLabelled ? React.createElement('button', {
          type: 'button',
          className: 'dshRemoteExitLink',
          disabled: busy,
          onClick: () => void openLocalWorkspaces(),
        }, t('exitRemote')) : null)
    }
    const entry = renderEntry(labelled, { ref: attachEntry })
    // Compact stays in the account row, but remote mode must expose the Host
    // identity and the same explicit exit action as the standard entry. That
    // portalled entry sits in the host account row rather than the shared
    // footer lane, so it keeps `props.wide` instead of measuring account-row
    // siblings as footer occupants.
    const accountEntry = remoteActive ? renderEntry(props.wide, { inAccountRow: true }) : React.createElement('div', { className: `dshRemoteAccountEntry${remoteActive ? ' isActive' : ''}` },
      React.createElement('button', {
        type: 'button',
        className: 'dshRemoteAccountEntryButton',
        disabled: remoteActive && busy,
        title: remoteActionLabel,
        'aria-label': remoteActionLabel,
        onClick: () => void (remoteActive && !reauth ? openLocalWorkspaces() : show()),
      }, computerIcon, updateDot))
    const compact = sidebarEntry === 'compact' && props.wide && props.portal !== undefined
    const alert = error === undefined || (serverUnavailable && error === t('serverUnavailableError'))
      ? null : React.createElement('p', { className: 'dshRemoteError', role: 'alert' }, error)

    return React.createElement(React.Fragment, null,
      compact
        ? React.createElement(RemoteAccountEntry, { portal: props.portal, fallback: entry }, accountEntry)
        : entry,
      !open ? null : renderBodyPortal(portal, React.createElement('div', {
        className: 'dshRemoteBackdrop',
        role: 'presentation',
        onMouseDown: (event: MouseEvent) => { if (event.target === event.currentTarget) setOpen(false) },
      }, React.createElement('section', {
        className: `dshRemotePage${selectedHost === undefined ? '' : ' hasSelectedHost'}`,
        role: 'dialog',
        'aria-modal': true,
        'aria-label': selectedHost?.name ?? t('remoteTitle'),
        tabIndex: -1,
        ref: pageRef,
      },
        React.createElement('header', { className: 'dshRemotePageHeader' },
          React.createElement('div', { className: 'dshRemotePageTitleRow' },
            React.createElement('strong', { title: selectedHost?.name ?? t('remoteTitle') }, selectedHost?.name ?? t('remoteTitle')),
            selectedHost === undefined ? React.createElement('span', { className: 'dshRemoteStarSlot' },
              React.createElement('a', {
                className: 'dshRemoteStarLink',
                title: t('starProject'), 'aria-label': t('starProject'),
                href: 'https://github.com/liguobao/ds-harness-remote',
                target: '_blank',
                rel: 'noreferrer',
              }, React.createElement('span', null, t('starProject')),
              React.createElement('svg', { width: 16, height: 16, viewBox: '0 0 16 16', 'aria-hidden': true },
                React.createElement('path', { d: 'M8 1 10 5.5 15 6 11.3 9.4 12.3 14.4 8 12 3.7 14.4 4.7 9.4 1 6 6 5.5Z', stroke: 'currentColor', strokeLinejoin: 'round', fill: 'none' })))) : null),
          showHeaderDescription ? React.createElement('p', null, selectedHostDetails ?? t(status?.host?.pairingHostOnly ? 'pairingHostOnly' : 'remoteDescription')) : null,
          React.createElement('div', { className: 'dshRemotePageActions' },
            selectedHost === undefined ? null : React.createElement('button', {
              type: 'button',
              className: 'dshRemotePageBack',
              disabled: busy,
              title: t('backToHosts'),
              'aria-label': t('backToHosts'),
              onClick: chooseAnotherHost,
            }, React.createElement('svg', { width: 16, height: 16, viewBox: '0 0 16 16', 'aria-hidden': true },
              React.createElement('path', { d: 'M7 3 2 8l5 5M2 8h12', stroke: 'currentColor', strokeWidth: 1.5, fill: 'none', strokeLinecap: 'round', strokeLinejoin: 'round' })),
            React.createElement('span', null, t('backToHosts'))),
            React.createElement('button', {
              type: 'button',
              className: 'dshRemotePageRefresh',
              disabled: busy,
              title: t('refreshRemote'),
              'aria-label': t('refreshRemote'),
              onClick: () => void refreshRemote(),
              'aria-busy': refreshingHosts,
            }, React.createElement('svg', { width: 16, height: 16, viewBox: '0 0 16 16', 'aria-hidden': true },
              React.createElement('path', { d: 'M13.5 6A5.7 5.7 0 1 0 13.5 10M13.5 2v4h-4', stroke: 'currentColor', strokeWidth: 1.5, fill: 'none', strokeLinecap: 'round', strokeLinejoin: 'round' })),
            React.createElement('span', null, t('refreshRemoteShort'))),
            React.createElement('button', { type: 'button', className: 'dshRemotePageClose', onClick: () => setOpen(false), 'aria-label': t('close') },
              React.createElement('svg', { width: 16, height: 16, viewBox: '0 0 16 16', 'aria-hidden': true },
                React.createElement('path', { d: 'M3 3l10 10M3 13 13 3', stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round' }))))),
        React.createElement('main', { className: 'dshRemotePageBody' },
          status?.mode === 'remote' ? React.createElement('button', {
            type: 'button',
            className: 'dshRemoteLocalLink',
            disabled: busy,
            onClick: () => void openLocalWorkspaces(),
          }, t('openLocalWorkspaces')) : null,
          React.createElement(React.Fragment, null,
            needsAuthorization === undefined && busy ? loginLoading(React, t('checkingConnection')) : null,
            needsAuthorization ? React.createElement('section', { className: `dshRemoteEnable${singlePasswordOnly ? ' isSinglePassword' : ''}` },
              React.createElement('div', { className: 'dshRemoteLoginHeading' },
                React.createElement('a', {
                  href: 'https://github.com/liguobao/ds-harness-remote',
                  target: '_blank', rel: 'noopener noreferrer',
                }, t('signInClient'))),
              (providersLoading && !pairingTabAvailable) || singlePasswordOnly ? null : React.createElement('div', { className: 'dshRemoteLoginTabs', role: 'tablist' },
                ...qrTabs.map(provider => provider === 'device_pairing' ? React.createElement('button', {
                  key: 'device_pairing', type: 'button', role: 'tab', id: 'dsh-remote-pairing-tab',
                  'aria-selected': loginMethod === 'device_pairing', 'aria-controls': 'dsh-remote-pairing-panel',
                  tabIndex: activeLoginTabId === 'dsh-remote-pairing-tab' ? 0 : -1,
                  className: loginMethod === 'device_pairing' ? 'isActive' : '', disabled: busy || savingServer,
                  onKeyDown: onLoginTabKeyDown,
                  onClick: () => selectLoginMethod('device_pairing'),
                }, t('pairingLoginTab')) : qrLoginTab(provider)),
                providersLoading ? null : React.createElement('button', {
                  type: 'button', role: 'tab', id: 'dsh-remote-password-tab',
                  'aria-selected': passwordVisible, 'aria-controls': 'dsh-remote-password-panel',
                  tabIndex: activeLoginTabId === 'dsh-remote-password-tab' ? 0 : -1,
                  className: passwordVisible ? 'isActive' : '', disabled: busy || savingServer || serverDirty,
                  onKeyDown: onLoginTabKeyDown,
                  onClick: () => selectLoginMethod('password'),
                }, t('accountPasswordLogin'))),
              React.createElement('div', { key: loginMethod, className: 'dshRemoteLoginContent' },
                qrFailed && selectedProvider !== undefined && !serverDirty && !savingServer ? null : alert,
              savingServer ? loginLoading(React, t('saving'))
                : serverDirty && loginMethod !== 'device_pairing' ? React.createElement('p', { role: 'status' }, t('saveServerBeforeLogin'))
                : providersLoading && loginMethod !== 'device_pairing' ? loginLoading(React, t('loadingLoginProviders')) : null,
              providersFailed ? React.createElement('p', { role: 'status', className: 'dshRemoteLoginNote dshRemoteLoginFailure' },
                t('loginProvidersLoadFailed'), ' ', React.createElement('button', {
                  type: 'button', disabled: busy || savingServer || serverDirty,
                  onClick: () => setProviderReload(value => value + 1),
                }, t('retryLoginProviders'))) : null,
              !savingServer && !serverDirty && !providersLoading && !providersFailed && oauthProviders.length === 0 && loginMethod !== 'device_pairing'
                ? React.createElement('p', { role: 'status', className: 'dshRemoteLoginNote' }, t('noLoginProviders')) : null,
              loginMethod === 'device_pairing' && pairingAvailable && status?.hostAuthorizationAvailable
                ? React.createElement('div', { role: 'tabpanel', id: 'dsh-remote-pairing-panel', 'aria-labelledby': 'dsh-remote-pairing-tab', className: 'dshRemotePanelPairing' },
                  React.createElement(HostPairingPanel, { key: status.serverUrl ?? '', control: props.control,
                    serverUrl: status.serverUrl ?? '', disabled: busy || savingServer || serverDirty, t,
                    onComplete: () => refreshRemote() }))
                : providersLoading ? null : passwordVisible
                ? React.createElement('div', {
                  className: 'dshRemoteClientLogin', id: 'dsh-remote-password-panel',
                  role: singlePasswordOnly ? undefined : 'tabpanel',
                  'aria-labelledby': singlePasswordOnly ? undefined : 'dsh-remote-password-tab',
                },
                  clientVerification.pending
                    ? React.createElement(React.Fragment, null,
                      React.createElement('div', { className: 'dshRemoteSecondFactorHeader' },
                        React.createElement('strong', { className: 'dshRemoteSecondFactorTitle' }, t('twoFactorTitle')),
                        React.createElement('p', { className: 'dshRemoteSecondFactorHint' }, t('twoFactorHint'))),
                      React.createElement('input', {
                        value: clientVerification.code, disabled: busy, autoComplete: 'one-time-code', maxLength: 64,
                        placeholder: t('twoFactorCode'), 'aria-label': t('twoFactorCode'),
                        onChange: (event: Event) => clientVerification.setCode((event.target as HTMLInputElement).value),
                      }),
                      React.createElement('button', {
                        type: 'button', disabled: busy || savingServer || serverDirty || !clientVerification.ready,
                        onClick: () => void signInClient(),
                      }, t(busy ? 'signingIn' : 'confirmSignIn')),
                      React.createElement('button', {
                        type: 'button', className: 'dshRemoteSecondaryAction', disabled: busy,
                        onClick: () => clientVerification.clear(),
                      }, t('twoFactorRestart')))
                    : React.createElement(React.Fragment, null,
                      React.createElement('input', {
                        type: 'email', value: email, disabled: busy, autoComplete: 'username', placeholder: t('account'),
                        'aria-label': t('account'), onChange: (event: Event) => setEmail((event.target as HTMLInputElement).value),
                      }),
                      React.createElement('input', {
                        type: 'password', value: password, disabled: busy, autoComplete: 'current-password', placeholder: t('password'),
                        'aria-label': t('password'), onChange: (event: Event) => setPassword((event.target as HTMLInputElement).value),
                      }),
                      React.createElement('button', { type: 'button', disabled: busy || savingServer || serverDirty || loginServerUrl.trim() === '' || email.trim() === '' || password === '', onClick: () => void signInClient() }, t(busy ? 'signingIn' : 'startSignIn')),
                      React.createElement('p', { className: 'dshRemotePasswordHint' }, t('passwordHint'))))
                : selectedProvider === undefined ? null
                : loginQr(React, t, {
                  tab: `dsh-remote-${loginMethod}`, scanLabel, session: qrSession, image: qrImage,
                  failed: qrFailed, expired: qrExpired, disabled: busy, reason: error,
                  retry: () => {
                    setError(undefined)
                    setQrFailed(false)
                    setQrExpired(false)
                    setQrSession(undefined)
                    setQrImage(undefined)
                  },
                }),
              ),
              React.createElement('div', { className: 'dshRemoteServiceAddress' },
                React.createElement('span', null, t('currentServiceAddress')),
                editingServer
                  ? React.createElement('form', {
                    className: 'dshRemoteLoginServer',
                    onSubmit: (event: Event) => { event.preventDefault(); void saveLoginServer() },
                  },
                    React.createElement('input', {
                      id: 'dsh-remote-login-server', type: 'url', required: true, autoFocus: true,
                      'aria-label': t('serverUrl'), value: loginServerUrl,
                      disabled: busy || savingServer, autoComplete: 'url',
                      placeholder: t('serverUrl'), onChange: (event: Event) => {
                        resetLoginFlow()
                        setLoginServerUrl((event.target as HTMLInputElement).value)
                      },
                    }),
                    React.createElement('div', { className: 'dshRemoteLoginServerActions' },
                      React.createElement('button', {
                        type: 'submit', disabled: busy || savingServer || loginServerUrl.trim() === '',
                      }, t(savingServer ? 'saving' : 'save')),
                      React.createElement('button', {
                        type: 'button', disabled: busy || savingServer,
                        onClick: () => {
                          setLoginServerUrl(status?.serverUrl ?? hostedServerUrl)
                          setEditingServer(false)
                        },
                      }, t('cancelServiceAddressEdit')),
                      React.createElement('button', {
                        type: 'button', disabled: busy || savingServer,
                        onClick: () => { resetLoginFlow(); setLoginServerUrl(hostedServerUrl); void saveLoginServer(hostedServerUrl) },
                      }, t('restoreDefaultServiceAddress'))))
                  : React.createElement(React.Fragment, null,
                    React.createElement('a', {
                      href: status?.serverUrl ?? loginServerUrl, title: status?.serverUrl ?? loginServerUrl, target: '_blank', rel: 'noreferrer',
                    }, status?.serverUrl ?? loginServerUrl),
                    React.createElement('button', {
                      type: 'button', className: 'dshRemoteServiceAddressEdit',
                      disabled: busy || savingServer,
                      title: t('editServiceAddress'), 'aria-label': t('editServiceAddress'),
                      onClick: () => setEditingServer(true),
                    }, React.createElement('svg', {
                      viewBox: '0 0 24 24', width: 16, height: 16, fill: 'none',
                      stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round',
                      'aria-hidden': true,
                    }, React.createElement('path', { d: 'M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L8 18l-4 1 1-4L16.5 3.5Z' })))))) : null,
            needsAuthorization !== false ? null : qrSession !== undefined && busy
              ? React.createElement('div', { className: 'dshRemoteLoginContent' }, loginLoading(React, t('loginLoadingDevices')))
              : React.createElement(React.Fragment, null,
              selectedHost === undefined ? React.createElement('section', { className: 'dshRemoteHosts', 'aria-label': t('chooseHost') },
                status?.federatedHosts !== undefined && status.federatedHosts.length > 0 ? React.createElement('div', { className: 'dshRemoteFederation' },
                  React.createElement('div', { className: 'dshRemoteFederationText' },
                    React.createElement('strong', null, t('federatedHosts')),
                    React.createElement('p', null, t('federatedHostsHint')),
                    React.createElement('small', null, [...new Set(status.federatedHosts.map(host => host.name))].join(' · '))),
                  React.createElement('button', {
                    type: 'button',
                    disabled: busy,
                    onClick: () => {
                      setBusy(true)
                      setError(undefined)
                      void props.control<RemoteStatus>('federation.clear').then(nextStatus => {
                        setStatus(nextStatus)
                        window.location.reload()
                      }).catch((reason: unknown) => {
                        setError(messageOf(reason, t))
                        setBusy(false)
                      })
                    },
                  }, t('federatedClear'))) : null,
                status?.hostAuthorizationAvailable && status.host?.accountRequired
                  ? React.createElement('section', { className: 'dshRemoteHostAccount' },
                    React.createElement('strong', null, t('thisMachineHost')),
                    React.createElement('p', null, t('hostSignInHint')),
                    React.createElement('div', { className: 'dshRemoteHostRegister' },
                      hostVerification.fields(t, busy, React.createElement('input', { type: 'email', value: hostEmail, disabled: busy, autoComplete: 'username', placeholder: t('serverAccountEmail'), 'aria-label': t('serverAccountEmail'), onChange: (event: Event) => setHostEmail((event.target as HTMLInputElement).value) }),
                      React.createElement('input', { type: 'password', value: hostPassword, disabled: busy, autoComplete: 'current-password', placeholder: t('serverAccountPassword'), 'aria-label': t('serverAccountPassword'), onChange: (event: Event) => setHostPassword((event.target as HTMLInputElement).value) })),
                      React.createElement('button', { type: 'button', disabled: busy || (hostVerification.pending ? !hostVerification.ready : hostEmail.trim() === '' || hostPassword === ''), onClick: () => void authorizeHost('account') }, t(busy ? 'signingIn' : 'signInRegisterHost'))),
                    React.createElement('div', { className: 'dshRemoteHostRegister' },
                      React.createElement('input', { value: hostRegistrationCode, disabled: busy, autoComplete: 'one-time-code', placeholder: t('hostRegistrationCode'), 'aria-label': t('hostRegistrationCode'), onChange: (event: Event) => setHostRegistrationCode((event.target as HTMLInputElement).value) }),
                      React.createElement('button', { type: 'button', disabled: busy || hostRegistrationCode.trim() === '', onClick: () => void authorizeHost('code') }, t(busy ? 'registering' : 'useRegistrationCode'))))
                  : null,
                React.createElement('div', { className: 'dshRemoteHostToolbar' },
                  React.createElement('strong', { className: 'dshRemoteHostTitle' }, t(status?.host?.pairingHostOnly ? 'thisMachineHost' : 'chooseHost')),
                  status?.serverUrl !== undefined && !status.host?.pairingHostOnly ? React.createElement('a', {
                    className: 'dshRemoteManageHosts', href: `${status.serverUrl}/app/hosts`,
                    target: '_blank', rel: 'noreferrer', title: t('manageHosts'),
                  }, t('manageHosts'), React.createElement('span', { 'aria-hidden': true }, ' ↗')) : null,
                  status?.hostAuthorizationAvailable ? React.createElement('div', { className: 'dshRemoteHostControlToggle' },
                    React.createElement('span', null, t('allowControlDevice')),
                    React.createElement(Switch, {
                      label: t('allowControlDevice'), disabled: busy,
                      checked: status.host?.authorized === true,
                      onChange: (next: boolean) => void setCurrentDeviceControl(next),
                    })) : null,
                  connectedMenu),
                React.createElement('div', {
                  className: `dshRemoteHostList${connectingHost === undefined ? '' : ' isCollapsed'}`,
                  'aria-busy': refreshingHosts || connectingHost !== undefined,
                }, listedHosts.length === 0
                  ? (error !== undefined || refreshingHosts ? null : React.createElement('p', { role: 'status' },
                    t(status?.host?.pairingHostOnly ? 'pairingHostOnlyDetail' : serverUnavailable ? 'serverUnavailableShort' : 'noRemoteHosts')))
                  : listedHosts.map(device => React.createElement('button', {
                    type: 'button',
                    key: device.deviceId,
                    className: serverUnavailable || !device.online ? 'isOffline' : undefined,
                    disabled: busy || serverUnavailable || !device.online,
                    'aria-current': connectingHost?.deviceId === device.deviceId ? 'true' : undefined,
                    onClick: () => void selectHost(device),
                  }, React.createElement('span', { className: 'dshRemoteHostDetails' },
                    React.createElement('strong', { title: device.name.trim() === '' ? t('unknownDevice') : device.name }, device.name.trim() === '' ? t('unknownDevice') : device.name),
                    React.createElement('small', { className: 'dshRemoteHostMetadata' },
                      React.createElement('span', null, formatPlatform(device.platform)),
                      React.createElement('span', {
                        title: device.harnessVersion === undefined ? undefined : t('harnessVersion', { version: device.harnessVersion }),
                      }, device.harnessVersion === undefined ? null : `DSH ${device.harnessVersion}`),
                      React.createElement('span', { className: 'dshRemoteHostPluginVersion' },
                        device.clientVersion === undefined ? null : t('pluginVersion', { version: device.clientVersion }),
                        deviceUpdateAvailable(device) ? React.createElement('span', {
                          className: 'dshRemoteHostUpdate', title: t('updateAvailableTag'), 'aria-label': t('updateAvailableTag'),
                        }, '↑') : null))),
                    React.createElement('small', null, t(serverUnavailable ? 'unavailable' : device.online ? 'online' : 'offline')))))) : null,
              React.createElement(RemoteProgressView, { progress, t }),
              selectedHost === undefined
                ? (connectingHost === undefined ? React.createElement(React.Fragment, null,
                  connectingHost === undefined && !serverUnavailable && listedHosts.some(device => device.online)
                    ? React.createElement('p', { className: 'dshRemoteHint' }, t('selectHostHint')) : null,
                  alert,
                  React.createElement('footer', { className: 'dshRemoteAccountFooter' },
                    React.createElement('div', { className: 'dshRemoteAccountProfile' },
                      React.createElement('span', null, status?.target?.name ?? status?.deviceName ?? (status?.host?.account === undefined ? t('account') : displayRemoteAccount(status.host.account))),
                      status?.serverUrl === hostedServerUrl && !status.host?.pairingHostOnly
                        ? React.createElement('span', { className: 'dshRemoteAccountPlanHint' },
                          React.createElement('span', { className: 'dshRemoteAccountPlanCopy' }, t('membershipPlansIntro')),
                          React.createElement('a', {
                            className: 'dshRemoteAccountPlan',
                            href: `${hostedServerUrl}/pricing`,
                            target: '_blank',
                            rel: 'noreferrer',
                          }, t('membershipPlans')),
                          React.createElement('span', { className: 'dshRemoteAccountPlanCopy' }, t('membershipPlansOutro')))
                        : null,
                      React.createElement('span', { className: 'dshRemoteFooterStatus' },
                        React.createElement(ServerNotice, {
                          offline: discoveryUnavailable || (status?.host?.online === false && status.host.reconnecting),
                          linked: connectedCount > 0 || status?.connected === true,
                          expiresAt: status?.host?.recoveryExpiresAt ?? status?.network?.recoveryExpiresAt, t,
                        }),
                        refreshingHosts ? React.createElement('span', {
                          className: 'dshRemoteLoginSpinner', role: 'status', 'aria-label': t('checkingConnection'),
                        }) : null)),
                    React.createElement('div', { className: 'dshRemoteAccountActions' },
                      updateNotice === undefined ? null : canUpgradeInPlace
                        ? React.createElement(React.Fragment, null,
                          React.createElement('button', {
                            type: 'button',
                            className: 'dshRemoteAccountUpdate',
                            disabled: upgradePhase === 'running' || upgradePhase === 'verifying' || upgradePhase === 'started',
                            title: upgradePhase === 'failed' || upgradePhase === 'unknown' ? upgradeError ?? updateNotice : updateNotice,
                            onClick: () => void startLocalUpgrade(),
                          }, t(
                            upgradePhase === 'running' || upgradePhase === 'verifying' ? 'pluginUpdating'
                              : upgradePhase === 'started' ? 'pluginUpdateReload'
                                : upgradePhase === 'failed' ? 'pluginUpdateFailed'
                                  : upgradePhase === 'unknown' ? 'pluginUpdateUnknown'
                                    : 'updateAvailableShort',
                            { version: updateInfo?.latestVersion ?? '' },
                          )),
                          React.createElement('a', {
                            className: 'dshRemoteAccountUpdate',
                            href: releasesUrl,
                            target: '_blank',
                            rel: 'noreferrer',
                            title: updateNotice,
                          }, t('pluginUpdateManual')))
                        : React.createElement('a', {
                          className: 'dshRemoteAccountUpdate',
                          href: releasesUrl,
                          target: '_blank',
                          rel: 'noreferrer',
                          title: updateNotice,
                        }, t('updateAvailableShort', { version: updateInfo?.latestVersion ?? '' })),
                      props.openSettings === undefined || !pluginNavigationAvailable ? null : React.createElement('button', {
                        type: 'button', className: 'dshRemoteAccountSettings',
                        onClick: () => {
                          restorePageFocusRef.current = false
                          setOpen(false)
                          props.openSettings?.()
                        },
                        'aria-label': t('settings'), title: t('settings'),
                      }, t('settings')),
                      React.createElement('button', {
                        type: 'button', className: 'dshRemoteAccountExit', disabled: busy,
                        onClick: () => void logoutRemote(),
                      }, t('exitRemoteAccount'))))) : null)
                : React.createElement('section', { className: 'dshRemoteBrowser', 'aria-label': t('chooseDirectory') },
                  federationEditing ? React.createElement('div', { className: 'dshRemoteNotice dshRemoteFederationPickerHint' },
                    React.createElement('strong', null, t('federatedOptionalTitle')),
                    React.createElement('p', null, t('federatedOptionalHint'))) : null,
                  React.createElement('div', { className: 'dshRemoteWorkspaceLists', ref: workspaceLists, key: addingWorkspace ? 'folders' : 'workspaces', onClickCapture: handleFederationChoiceClick },
                    React.createElement('div', { className: 'dshRemoteSectionHeading dshRemoteWorkspaceHeading' },
                      React.createElement('strong', null, addingWorkspace
                        ? workspaceBackend === 'codex'
                          ? t('addCodexWorkspace')
                          : workspaceBackend === 'cursor'
                            ? t('addCursorWorkspace')
                            : workspaceBackend === 'antigravity'
                              ? t('addAntigravityWorkspace')
                              : workspaceBackend === 'pi'
                                ? t('addPiWorkspace')
                                : workspaceBackend === 'claude' ? t('addClaudeWorkspace') : workspaceBackend === 'hermes' ? t('addHermesWorkspace') : workspaceBackend === 'kimi' ? t('addKimiWorkspace') : workspaceBackend === 'copilot' ? t('addCopilotWorkspace')
                                : workspaceBackend === 'opencode'
                                  ? t('addOpencodeWorkspace')
                                  : workspaceBackend === 'harness'
                                    ? t('addRemoteWorkspace')
                                    : t('addCustomAcpWorkspace', { name: customAcpBackends.find(w => w.id === workspaceBackend)?.name ?? workspaceBackend })
                        : t('existingWorkspaces')),
                      addingWorkspace
                        ? React.createElement('button', {
                          type: 'button',
                          className: 'dshRemoteCancelWorkspace',
                          disabled: busy,
                          onClick: cancelAddingWorkspace,
                        }, t('cancelAddWorkspace'))
                        : React.createElement('button', {
                          type: 'button',
                          className: 'dshRemoteAddWorkspace',
                          disabled: busy,
                          title: t('addRemoteWorkspace'),
                          'aria-label': t('addRemoteWorkspace'),
                          onClick: () => startAddingWorkspace('harness'),
                        }, React.createElement('svg', {
                          className: 'dshRemoteAddWorkspaceIcon', viewBox: '0 0 16 16', 'aria-hidden': true, focusable: false,
                        }, React.createElement('path', { d: 'M8 3v10M3 8h10', fill: 'none', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round' })))),
                    addingWorkspace
                      ? React.createElement('div', { className: 'dshRemoteFolderBrowser' },
                        React.createElement('form', {
                          className: 'dshRemotePathBar',
                          onSubmit: (event: Event) => {
                            event.preventDefault()
                            if (!busy && path.trim()) void browseDirectory(path.trim())
                          },
                        }, React.createElement('input', {
                          type: 'text', value: path, disabled: busy, spellCheck: false, autoComplete: 'off', dir: 'ltr',
                          'aria-label': t('currentDirectory'),
                          onChange: (event: Event) => {
                            const value = (event.target as HTMLInputElement).value
                            setPath(value)
                            setDirectoryRequest(value.trim() ? { kind: 'preview', path: value.trim() } : undefined)
                            setDirectory(undefined)
                            setError(undefined)
                          },
                        }), React.createElement('button', {
                          type: 'submit', disabled: busy || !path.trim(),
                        }, t('browsePath'))),
                        alert,
                        directoryRequest === undefined ? null : React.createElement('p', { className: 'dshRemoteDirectoryLoading', role: 'status' },
                          React.createElement('span', { className: 'dshRemoteLoginSpinner', 'aria-hidden': true }), t('loadingDirectory')),
                        directory === undefined
                          ? directoryRequest || error ? null : React.createElement('p', null, t('remotePathHint'))
                          : React.createElement(React.Fragment, null,
                            React.createElement('nav', { className: 'dshRemoteCrumbs', 'aria-label': t('currentDirectory') },
                              directory.crumbs.map(crumb => React.createElement('button', {
                                type: 'button', key: crumb.path, disabled: busy || crumb.path === directory.path,
                                title: crumb.path, 'aria-label': crumb.path, 'aria-current': crumb.path === directory.path ? 'location' : undefined,
                                onClick: () => void browseDirectory(crumb.path),
                              }, crumb.path === directory.home ? '⌂' : crumb.name))),
                            React.createElement('div', { className: 'dshRemoteFolderList', key: directory.path }, visibleFolders.length === 0
                              ? React.createElement('p', null, t('emptyDirectory'))
                              : visibleFolders.map(entry => React.createElement('button', {
                                type: 'button', key: entry.path, title: entry.path, disabled: busy, onClick: () => void browseDirectory(entry.path),
                              }, React.createElement('svg', { viewBox: '0 0 20 20', width: 18, height: 18, 'aria-hidden': true },
                                React.createElement('path', { d: 'M2 5a1.5 1.5 0 0 1 1.5-1.5H8l2 2h6.5A1.5 1.5 0 0 1 18 7v8a1.5 1.5 0 0 1-1.5 1.5h-13A1.5 1.5 0 0 1 2 15Z', fill: 'none', stroke: 'currentColor', strokeWidth: 1.5 })),
                              React.createElement('span', null, entry.name)))),
                            directory.truncated ? React.createElement('small', null, t('directoryTruncated')) : null))
                    : React.createElement(React.Fragment, null,
                        React.createElement('div', { id: workspaceListId, className: 'dshRemoteDirectoryList' }, workspaces.length === 0
                          ? React.createElement('p', null, t('noRemoteWorkspaces'))
                          : visibleWorkspaces.map(workspace => React.createElement('button', {
                            type: 'button', key: workspace.workspaceId, disabled: busy,
                            className: !federationEditing && workspaceBackend === 'harness' && harnessWorkspaceId === workspace.workspaceId ? 'isSelected' : '',
                            'aria-pressed': !federationEditing && workspaceBackend === 'harness' && harnessWorkspaceId === workspace.workspaceId,
                            ...federationChoiceProps('harness', workspace.workspaceId),
                            onClick: () => { setHarnessWorkspaceId(workspace.workspaceId); setWorkspaceBackend('harness'); setCodexWorkspaceId(undefined); setCursorWorkspaceId(undefined); setPath(workspace.path) },
                            onDoubleClick: () => void openWorkspace({ backend: 'harness', path: workspace.path, workspaceId: workspace.workspaceId }),
                          }, harnessWorkspaceIcon(React),
                            workspaceLabel(workspace))),
                          workspaces.length <= 3 || showAllWorkspaces ? null : showMoreWorkspaces(
                            workspaceListId, t('showAllWorkspaces'),
                            () => setShowAllWorkspaces(true),
                          )),
                      !codexAvailable ? null : React.createElement('section', { className: 'dshRemoteCodexWorkspaceGroup' },
                        React.createElement('div', {
                          id: codexWorkspaceHeadingId,
                          className: 'dshRemoteWorkspaceSourceHeading',
                        }, React.createElement('span', { className: 'dshRemoteWorkspaceSourceText' },
                          React.createElement('strong', null, t('codexVirtualWorkspace'))),
                          !codexAvailable ? null : React.createElement('button', {
                            type: 'button',
                            className: 'dshRemoteAddWorkspace',
                            disabled: busy,
                            title: t('addCodexWorkspace'),
                            'aria-label': t('addCodexWorkspace'),
                            onClick: () => startAddingWorkspace('codex'),
                          }, React.createElement('svg', {
                            className: 'dshRemoteAddWorkspaceIcon', viewBox: '0 0 16 16', 'aria-hidden': true, focusable: false,
                          }, React.createElement('path', { d: 'M8 3v10M3 8h10', fill: 'none', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round' })))),
                        React.createElement('div', {
                          id: codexWorkspaceListId,
                          className: 'dshRemoteDirectoryList dshRemoteCodexWorkspaceList',
                          'aria-labelledby': codexWorkspaceHeadingId,
                        }, visibleCodexWorkspaces.length === 0
                          ? React.createElement('p', null, t('noCodexWorkspaces'))
                          : visibleCodexWorkspaces.map(workspace => React.createElement('button', {
                            type: 'button',
                            key: workspace.workspaceId,
                            disabled: busy,
                            className: !federationEditing && workspaceBackend === 'codex' && codexWorkspaceId === workspace.workspaceId ? 'isSelected' : '',
                            'aria-pressed': !federationEditing && workspaceBackend === 'codex' && codexWorkspaceId === workspace.workspaceId,
                            ...federationChoiceProps('codex', workspace.workspaceId),
                            onClick: () => {
                              setWorkspaceBackend('codex')
                              setCodexWorkspaceId(workspace.workspaceId)
                              setCursorWorkspaceId(undefined)
                              setPath(workspace.path)
                            },
                            onDoubleClick: () => void openWorkspace({
                              backend: 'codex',
                              path: workspace.path,
                              workspaceId: workspace.workspaceId,
                            }),
                          }, codexWorkspaceIcon(React),
                            workspaceLabel(workspace))),
                          codexWorkspaces.length <= 3 || showAllCodexWorkspaces ? null : showMoreWorkspaces(
                            codexWorkspaceListId, t('showAllCodexWorkspaces'),
                            () => setShowAllCodexWorkspaces(true),
                          ))),
                      !cursorAvailable ? null : React.createElement('section', { className: 'dshRemoteCodexWorkspaceGroup' },
                        React.createElement('div', {
                          id: cursorWorkspaceHeadingId,
                          className: 'dshRemoteWorkspaceSourceHeading',
                        }, React.createElement('span', { className: 'dshRemoteWorkspaceSourceText' },
                          React.createElement('strong', null, t('cursorVirtualWorkspace'))),
                          !cursorAvailable ? null : React.createElement('button', {
                            type: 'button',
                            className: 'dshRemoteAddWorkspace',
                            disabled: busy,
                            title: t('addCursorWorkspace'),
                            'aria-label': t('addCursorWorkspace'),
                            onClick: () => startAddingWorkspace('cursor'),
                          }, React.createElement('svg', {
                            className: 'dshRemoteAddWorkspaceIcon', viewBox: '0 0 16 16', 'aria-hidden': true, focusable: false,
                          }, React.createElement('path', { d: 'M8 3v10M3 8h10', fill: 'none', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round' })))),
                        React.createElement('div', {
                          id: cursorWorkspaceListId,
                          className: 'dshRemoteDirectoryList dshRemoteCodexWorkspaceList',
                          'aria-labelledby': cursorWorkspaceHeadingId,
                        }, visibleCursorWorkspaces.length === 0
                          ? React.createElement('p', null, t('noCursorWorkspaces'))
                          : visibleCursorWorkspaces.map(workspace => React.createElement('button', {
                            type: 'button',
                            key: workspace.workspaceId,
                            disabled: busy,
                            className: !federationEditing && workspaceBackend === 'cursor' && cursorWorkspaceId === workspace.workspaceId ? 'isSelected' : '',
                            'aria-pressed': !federationEditing && workspaceBackend === 'cursor' && cursorWorkspaceId === workspace.workspaceId,
                            ...federationChoiceProps('cursor', workspace.workspaceId),
                            onClick: () => {
                              setWorkspaceBackend('cursor')
                              setCursorWorkspaceId(workspace.workspaceId)
                              setCodexWorkspaceId(undefined)
                              setAntigravityWorkspaceId(undefined)
                              setPiWorkspaceId(undefined)
                              setOpencodeWorkspaceId(undefined)
                              setClaudeWorkspaceId(undefined)
                              setHermesWorkspaceId(undefined)
                              setKimiWorkspaceId(undefined)
                              setCopilotWorkspaceId(undefined)
                              setPath(workspace.path)
                            },
                            onDoubleClick: () => void openWorkspace({
                              backend: 'cursor',
                              path: workspace.path,
                              workspaceId: workspace.workspaceId,
                            }),
                          }, backendWorkspaceIcon(React, 'cursor'),
                            workspaceLabel(workspace))),
                          cursorWorkspaces.length <= 3 || showAllCursorWorkspaces ? null : showMoreWorkspaces(
                            cursorWorkspaceListId, t('showAllCursorWorkspaces'),
                            () => setShowAllCursorWorkspaces(true),
                          ))),
                      !antigravityAvailable ? null : React.createElement('section', { className: 'dshRemoteCodexWorkspaceGroup' },
                        React.createElement('div', {
                          id: antigravityWorkspaceHeadingId,
                          className: 'dshRemoteWorkspaceSourceHeading',
                        }, React.createElement('span', { className: 'dshRemoteWorkspaceSourceText' },
                          React.createElement('strong', null, t('antigravityVirtualWorkspace'))),
                          !antigravityAvailable ? null : React.createElement('button', {
                            type: 'button',
                            className: 'dshRemoteAddWorkspace',
                            disabled: busy,
                            title: t('addAntigravityWorkspace'),
                            'aria-label': t('addAntigravityWorkspace'),
                            onClick: () => startAddingWorkspace('antigravity'),
                          }, React.createElement('svg', {
                            className: 'dshRemoteAddWorkspaceIcon', viewBox: '0 0 16 16', 'aria-hidden': true, focusable: false,
                          }, React.createElement('path', { d: 'M8 3v10M3 8h10', fill: 'none', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round' })))),
                        React.createElement('div', {
                          id: antigravityWorkspaceListId,
                          className: 'dshRemoteDirectoryList dshRemoteCodexWorkspaceList',
                          'aria-labelledby': antigravityWorkspaceHeadingId,
                        }, visibleAntigravityWorkspaces.length === 0
                          ? React.createElement('p', null, t('noAntigravityWorkspaces'))
                          : visibleAntigravityWorkspaces.map(workspace => React.createElement('button', {
                            type: 'button',
                            key: workspace.workspaceId,
                            disabled: busy,
                            className: !federationEditing && workspaceBackend === 'antigravity' && antigravityWorkspaceId === workspace.workspaceId ? 'isSelected' : '',
                            'aria-pressed': !federationEditing && workspaceBackend === 'antigravity' && antigravityWorkspaceId === workspace.workspaceId,
                            ...federationChoiceProps('antigravity', workspace.workspaceId),
                            onClick: () => {
                              setWorkspaceBackend('antigravity')
                              setAntigravityWorkspaceId(workspace.workspaceId)
                              setPiWorkspaceId(undefined)
                              setOpencodeWorkspaceId(undefined)
                              setClaudeWorkspaceId(undefined)
                              setHermesWorkspaceId(undefined)
                              setKimiWorkspaceId(undefined)
                              setCopilotWorkspaceId(undefined)
                              setCodexWorkspaceId(undefined)
                              setCursorWorkspaceId(undefined)
                              setPath(workspace.path)
                            },
                            onDoubleClick: () => void openWorkspace({
                              backend: 'antigravity',
                              path: workspace.path,
                              workspaceId: workspace.workspaceId,
                            }),
                          }, backendWorkspaceIcon(React, 'antigravity'),
                            workspaceLabel(workspace))),
                          antigravityWorkspaces.length <= 3 || showAllAntigravityWorkspaces ? null : showMoreWorkspaces(
                            antigravityWorkspaceListId, t('showAllAntigravityWorkspaces'),
                            () => setShowAllAntigravityWorkspaces(true),
                          ))),
                      !piAvailable ? null : React.createElement('section', { className: 'dshRemoteCodexWorkspaceGroup' },
                        React.createElement('div', {
                          id: piWorkspaceHeadingId,
                          className: 'dshRemoteWorkspaceSourceHeading',
                        }, React.createElement('span', { className: 'dshRemoteWorkspaceSourceText' },
                          React.createElement('strong', null, t('piVirtualWorkspace'))),
                          !piAvailable ? null : React.createElement('button', {
                            type: 'button',
                            className: 'dshRemoteAddWorkspace',
                            disabled: busy,
                            title: t('addPiWorkspace'),
                            'aria-label': t('addPiWorkspace'),
                            onClick: () => startAddingWorkspace('pi'),
                          }, React.createElement('svg', {
                            className: 'dshRemoteAddWorkspaceIcon', viewBox: '0 0 16 16', 'aria-hidden': true, focusable: false,
                          }, React.createElement('path', { d: 'M8 3v10M3 8h10', fill: 'none', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round' })))),
                        React.createElement('div', {
                          id: piWorkspaceListId,
                          className: 'dshRemoteDirectoryList dshRemoteCodexWorkspaceList',
                          'aria-labelledby': piWorkspaceHeadingId,
                        }, visiblePiWorkspaces.length === 0
                          ? React.createElement('p', null, t('noPiWorkspaces'))
                          : visiblePiWorkspaces.map(workspace => React.createElement('button', {
                            type: 'button',
                            key: workspace.workspaceId,
                            disabled: busy,
                            className: !federationEditing && workspaceBackend === 'pi' && piWorkspaceId === workspace.workspaceId ? 'isSelected' : '',
                            'aria-pressed': !federationEditing && workspaceBackend === 'pi' && piWorkspaceId === workspace.workspaceId,
                            ...federationChoiceProps('pi', workspace.workspaceId),
                            onClick: () => {
                              setWorkspaceBackend('pi')
                              setPiWorkspaceId(workspace.workspaceId)
                              setAntigravityWorkspaceId(undefined)
                              setCodexWorkspaceId(undefined)
                              setCursorWorkspaceId(undefined)
                              setPath(workspace.path)
                            },
                            onDoubleClick: () => void openWorkspace({
                              backend: 'pi',
                              path: workspace.path,
                              workspaceId: workspace.workspaceId,
                            }),
                          }, backendWorkspaceIcon(React, 'pi'),
                            workspaceLabel(workspace))),
                          piWorkspaces.length <= 3 || showAllPiWorkspaces ? null : showMoreWorkspaces(
                            piWorkspaceListId, t('showAllPiWorkspaces'),
                            () => setShowAllPiWorkspaces(true),
                          ))),
                      !opencodeAvailable ? null : React.createElement('section', { className: 'dshRemoteCodexWorkspaceGroup' },
                        React.createElement('div', {
                          id: opencodeWorkspaceHeadingId,
                          className: 'dshRemoteWorkspaceSourceHeading',
                        },
                          React.createElement('span', { className: 'dshRemoteWorkspaceSourceText' }, React.createElement('strong', null, t('opencodeVirtualWorkspace'))),
                          React.createElement('button', {
                            type: 'button',
                            className: 'dshRemoteAddWorkspace',
                            disabled: busy,
                            title: t('addOpencodeWorkspace'),
                            'aria-label': t('addOpencodeWorkspace'),
                            onClick: () => startAddingWorkspace('opencode'),
                          }, React.createElement('svg', {
                            className: 'dshRemoteAddWorkspaceIcon', viewBox: '0 0 16 16', 'aria-hidden': true, focusable: false,
                          }, React.createElement('path', { d: 'M8 3v10M3 8h10', fill: 'none', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round' })))),
                        React.createElement('div', {
                          id: opencodeWorkspaceListId,
                          className: 'dshRemoteDirectoryList dshRemoteCodexWorkspaceList',
                          'aria-labelledby': opencodeWorkspaceHeadingId,
                        }, visibleOpencodeWorkspaces.length === 0
                          ? React.createElement('p', null, t('noOpencodeWorkspaces'))
                          : visibleOpencodeWorkspaces.map(workspace => React.createElement('button', {
                            type: 'button',
                            key: workspace.workspaceId,
                            disabled: busy,
                            className: !federationEditing && workspaceBackend === 'opencode' && opencodeWorkspaceId === workspace.workspaceId ? 'isSelected' : '',
                            'aria-pressed': !federationEditing && workspaceBackend === 'opencode' && opencodeWorkspaceId === workspace.workspaceId,
                            ...federationChoiceProps('opencode', workspace.workspaceId),
                            onClick: () => {
                              setWorkspaceBackend('opencode')
                              setOpencodeWorkspaceId(workspace.workspaceId)
                              setPiWorkspaceId(undefined)
                              setClaudeWorkspaceId(undefined)
                              setHermesWorkspaceId(undefined)
                              setKimiWorkspaceId(undefined)
                              setCopilotWorkspaceId(undefined)
                              setAntigravityWorkspaceId(undefined)
                              setCodexWorkspaceId(undefined)
                              setCursorWorkspaceId(undefined)
                              setPath(workspace.path)
                            },
                            onDoubleClick: () => void openWorkspace({
                              backend: 'opencode',
                              path: workspace.path,
                              workspaceId: workspace.workspaceId,
                            }),
                          }, backendWorkspaceIcon(React, 'opencode'),
                            workspaceLabel(workspace))),
                          opencodeWorkspaces.length <= 3 || showAllOpencodeWorkspaces ? null : showMoreWorkspaces(
                            opencodeWorkspaceListId, t('showAllOpencodeWorkspaces'),
                            () => setShowAllOpencodeWorkspaces(true),
                          ))),
                      !hermesAvailable ? null : React.createElement('section', { className: 'dshRemoteCodexWorkspaceGroup' },
                        React.createElement('div', {
                          id: hermesWorkspaceHeadingId,
                          className: 'dshRemoteWorkspaceSourceHeading',
                        },
                          React.createElement('span', { className: 'dshRemoteWorkspaceSourceText' }, React.createElement('strong', null, t('hermesVirtualWorkspace'))),
                          React.createElement('button', {
                            type: 'button',
                            className: 'dshRemoteAddWorkspace',
                            disabled: busy,
                            title: t('addHermesWorkspace'),
                            'aria-label': t('addHermesWorkspace'),
                            onClick: () => startAddingWorkspace('hermes'),
                          }, React.createElement('svg', {
                            className: 'dshRemoteAddWorkspaceIcon', viewBox: '0 0 16 16', 'aria-hidden': true, focusable: false,
                          }, React.createElement('path', { d: 'M8 3v10M3 8h10', fill: 'none', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round' })))),
                        React.createElement('div', {
                          id: hermesWorkspaceListId,
                          className: 'dshRemoteDirectoryList dshRemoteCodexWorkspaceList',
                          'aria-labelledby': hermesWorkspaceHeadingId,
                        }, visibleHermesWorkspaces.length === 0
                          ? React.createElement('p', null, t('noHermesWorkspaces'))
                          : visibleHermesWorkspaces.map(workspace => React.createElement('button', {
                            type: 'button',
                            key: workspace.workspaceId,
                            disabled: busy,
                            className: !federationEditing && workspaceBackend === 'hermes' && hermesWorkspaceId === workspace.workspaceId ? 'isSelected' : '',
                            'aria-pressed': !federationEditing && workspaceBackend === 'hermes' && hermesWorkspaceId === workspace.workspaceId,
                            ...federationChoiceProps('hermes', workspace.workspaceId),
                            onClick: () => {
                              setWorkspaceBackend('hermes')
                              setClaudeWorkspaceId(undefined)
                              setHermesWorkspaceId(workspace.workspaceId)
                              setKimiWorkspaceId(undefined)
                              setCopilotWorkspaceId(undefined)
                              setPiWorkspaceId(undefined)
                              setOpencodeWorkspaceId(undefined)
                              setAntigravityWorkspaceId(undefined)
                              setCodexWorkspaceId(undefined)
                              setCursorWorkspaceId(undefined)
                              setPath(workspace.path)
                            },
                            onDoubleClick: () => void openWorkspace({
                              backend: 'hermes',
                              path: workspace.path,
                              workspaceId: workspace.workspaceId,
                            }),
                          }, backendWorkspaceIcon(React, 'hermes'),
                            workspaceLabel(workspace))),
                          hermesWorkspaces.length <= 3 || showAllHermesWorkspaces ? null : showMoreWorkspaces(
                            hermesWorkspaceListId, t('showAllHermesWorkspaces'),
                            () => setShowAllHermesWorkspaces(true),
                          ))),
                      !kimiAvailable ? null : React.createElement('section', { className: 'dshRemoteCodexWorkspaceGroup' },
                        React.createElement('div', {
                          id: kimiWorkspaceHeadingId,
                          className: 'dshRemoteWorkspaceSourceHeading',
                        },
                          React.createElement('span', { className: 'dshRemoteWorkspaceSourceText' }, React.createElement('strong', null, t('kimiVirtualWorkspace'))),
                          React.createElement('button', {
                            type: 'button',
                            className: 'dshRemoteAddWorkspace',
                            disabled: busy,
                            title: t('addKimiWorkspace'),
                            'aria-label': t('addKimiWorkspace'),
                            onClick: () => startAddingWorkspace('kimi'),
                          }, React.createElement('svg', {
                            className: 'dshRemoteAddWorkspaceIcon', viewBox: '0 0 16 16', 'aria-hidden': true, focusable: false,
                          }, React.createElement('path', { d: 'M8 3v10M3 8h10', fill: 'none', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round' })))),
                        React.createElement('div', {
                          id: kimiWorkspaceListId,
                          className: 'dshRemoteDirectoryList dshRemoteCodexWorkspaceList',
                          'aria-labelledby': kimiWorkspaceHeadingId,
                        }, visibleKimiWorkspaces.length === 0
                          ? React.createElement('p', null, t('noKimiWorkspaces'))
                          : visibleKimiWorkspaces.map(workspace => React.createElement('button', {
                            type: 'button',
                            key: workspace.workspaceId,
                            disabled: busy,
                            className: !federationEditing && workspaceBackend === 'kimi' && kimiWorkspaceId === workspace.workspaceId ? 'isSelected' : '',
                            'aria-pressed': !federationEditing && workspaceBackend === 'kimi' && kimiWorkspaceId === workspace.workspaceId,
                            ...federationChoiceProps('kimi', workspace.workspaceId),
                            onClick: () => {
                              setWorkspaceBackend('kimi')
                              setClaudeWorkspaceId(undefined)
                              setHermesWorkspaceId(undefined)
                              setKimiWorkspaceId(workspace.workspaceId)
                              setCopilotWorkspaceId(undefined)
                              setPiWorkspaceId(undefined)
                              setOpencodeWorkspaceId(undefined)
                              setAntigravityWorkspaceId(undefined)
                              setCodexWorkspaceId(undefined)
                              setCursorWorkspaceId(undefined)
                              setPath(workspace.path)
                            },
                            onDoubleClick: () => void openWorkspace({
                              backend: 'kimi',
                              path: workspace.path,
                              workspaceId: workspace.workspaceId,
                            }),
                          }, backendWorkspaceIcon(React, 'kimi'),
                            workspaceLabel(workspace))),
                          kimiWorkspaces.length <= 3 || showAllKimiWorkspaces ? null : showMoreWorkspaces(
                            kimiWorkspaceListId, t('showAllKimiWorkspaces'),
                            () => setShowAllKimiWorkspaces(true),
                          ))),
                      !copilotAvailable ? null : React.createElement('section', { className: 'dshRemoteCodexWorkspaceGroup' },
                        React.createElement('div', {
                          id: copilotWorkspaceHeadingId,
                          className: 'dshRemoteWorkspaceSourceHeading',
                        },
                          React.createElement('span', { className: 'dshRemoteWorkspaceSourceText' }, React.createElement('strong', null, t('copilotVirtualWorkspace'))),
                          React.createElement('button', {
                            type: 'button',
                            className: 'dshRemoteAddWorkspace',
                            disabled: busy,
                            title: t('addCopilotWorkspace'),
                            'aria-label': t('addCopilotWorkspace'),
                            onClick: () => startAddingWorkspace('copilot'),
                          }, React.createElement('svg', {
                            className: 'dshRemoteAddWorkspaceIcon', viewBox: '0 0 16 16', 'aria-hidden': true, focusable: false,
                          }, React.createElement('path', { d: 'M8 3v10M3 8h10', fill: 'none', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round' })))),
                        React.createElement('div', {
                          id: copilotWorkspaceListId,
                          className: 'dshRemoteDirectoryList dshRemoteCodexWorkspaceList',
                          'aria-labelledby': copilotWorkspaceHeadingId,
                        }, visibleCopilotWorkspaces.length === 0
                          ? React.createElement('p', null, t('noCopilotWorkspaces'))
                          : visibleCopilotWorkspaces.map(workspace => React.createElement('button', {
                            type: 'button',
                            key: workspace.workspaceId,
                            disabled: busy,
                            className: !federationEditing && workspaceBackend === 'copilot' && copilotWorkspaceId === workspace.workspaceId ? 'isSelected' : '',
                            'aria-pressed': !federationEditing && workspaceBackend === 'copilot' && copilotWorkspaceId === workspace.workspaceId,
                            ...federationChoiceProps('copilot', workspace.workspaceId),
                            onClick: () => {
                              setWorkspaceBackend('copilot')
                              setClaudeWorkspaceId(undefined)
                              setHermesWorkspaceId(undefined)
                              setKimiWorkspaceId(undefined)
                              setCopilotWorkspaceId(workspace.workspaceId)
                              setPiWorkspaceId(undefined)
                              setOpencodeWorkspaceId(undefined)
                              setAntigravityWorkspaceId(undefined)
                              setCodexWorkspaceId(undefined)
                              setCursorWorkspaceId(undefined)
                              setPath(workspace.path)
                            },
                            onDoubleClick: () => void openWorkspace({
                              backend: 'copilot',
                              path: workspace.path,
                              workspaceId: workspace.workspaceId,
                            }),
                          }, backendWorkspaceIcon(React, 'copilot'),
                            workspaceLabel(workspace))),
                          copilotWorkspaces.length <= 3 || showAllCopilotWorkspaces ? null : showMoreWorkspaces(
                            copilotWorkspaceListId, t('showAllCopilotWorkspaces'),
                            () => setShowAllCopilotWorkspaces(true),
                          ))),
                      !claudeAvailable ? null : React.createElement('section', { className: 'dshRemoteCodexWorkspaceGroup' },
                        React.createElement('div', {
                          id: claudeWorkspaceHeadingId,
                          className: 'dshRemoteWorkspaceSourceHeading',
                        },
                          React.createElement('span', { className: 'dshRemoteWorkspaceSourceText' }, React.createElement('strong', null, t('claudeVirtualWorkspace'))),
                          React.createElement('button', {
                            type: 'button',
                            className: 'dshRemoteAddWorkspace',
                            disabled: busy,
                            title: t('addClaudeWorkspace'),
                            'aria-label': t('addClaudeWorkspace'),
                            onClick: () => startAddingWorkspace('claude'),
                          }, React.createElement('svg', {
                            className: 'dshRemoteAddWorkspaceIcon', viewBox: '0 0 16 16', 'aria-hidden': true, focusable: false,
                          }, React.createElement('path', { d: 'M8 3v10M3 8h10', fill: 'none', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round' })))),
                        React.createElement('div', {
                          id: claudeWorkspaceListId,
                          className: 'dshRemoteDirectoryList dshRemoteCodexWorkspaceList',
                          'aria-labelledby': claudeWorkspaceHeadingId,
                        }, visibleClaudeWorkspaces.length === 0
                          ? React.createElement('p', null, t('noClaudeWorkspaces'))
                          : visibleClaudeWorkspaces.map(workspace => React.createElement('button', {
                            type: 'button',
                            key: workspace.workspaceId,
                            disabled: busy,
                            className: !federationEditing && workspaceBackend === 'claude' && claudeWorkspaceId === workspace.workspaceId ? 'isSelected' : '',
                            'aria-pressed': !federationEditing && workspaceBackend === 'claude' && claudeWorkspaceId === workspace.workspaceId,
                            ...federationChoiceProps('claude', workspace.workspaceId),
                            onClick: () => {
                              setWorkspaceBackend('claude')
                              setClaudeWorkspaceId(workspace.workspaceId)
                              setHermesWorkspaceId(undefined)
                              setKimiWorkspaceId(undefined)
                              setCopilotWorkspaceId(undefined)
                              setPiWorkspaceId(undefined)
                              setOpencodeWorkspaceId(undefined)
                              setAntigravityWorkspaceId(undefined)
                              setCodexWorkspaceId(undefined)
                              setCursorWorkspaceId(undefined)
                              setPath(workspace.path)
                            },
                            onDoubleClick: () => void openWorkspace({
                              backend: 'claude',
                              path: workspace.path,
                              workspaceId: workspace.workspaceId,
                            }),
                          }, backendWorkspaceIcon(React, 'claude'),
                            workspaceLabel(workspace))),
                          claudeWorkspaces.length <= 3 || showAllClaudeWorkspaces ? null : showMoreWorkspaces(
                            claudeWorkspaceListId, t('showAllClaudeWorkspaces'),
                            () => setShowAllClaudeWorkspaces(true),
                          ))),
                      ...customAcpBackends.map(customBackend => {
                        const list = customAcpWorkspaces[customBackend.id] ?? []
                        const showAll = showAllCustomAcpWorkspaces[customBackend.id] === true
                        const visible = showAll ? list : list.slice(0, 3)
                        const selectedCustomId = customAcpWorkspaceIds[customBackend.id]
                        const headingId = `dsh-remote-${customBackend.id}-workspace-heading`
                        const listId = `dsh-remote-${customBackend.id}-workspace-list`
                        return React.createElement('section', { key: customBackend.id, className: 'dshRemoteCodexWorkspaceGroup' },
                          React.createElement('div', { id: headingId, className: 'dshRemoteWorkspaceSourceHeading' },
                            React.createElement('span', { className: 'dshRemoteWorkspaceSourceText' }, React.createElement('strong', null, t('customAcpWorkspaces', { name: customBackend.name }))),
                            React.createElement('button', {
                              type: 'button',
                              className: 'dshRemoteAddWorkspace',
                              disabled: busy,
                              title: t('addCustomAcpWorkspace', { name: customBackend.name }),
                              'aria-label': t('addCustomAcpWorkspace', { name: customBackend.name }),
                              onClick: () => startAddingWorkspace(customBackend.id),
                            }, React.createElement('svg', {
                              className: 'dshRemoteAddWorkspaceIcon', viewBox: '0 0 16 16', 'aria-hidden': true, focusable: false,
                            }, React.createElement('path', { d: 'M8 3v10M3 8h10', fill: 'none', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round' })))),
                          React.createElement('div', {
                            id: listId,
                            className: 'dshRemoteDirectoryList dshRemoteCodexWorkspaceList',
                            'aria-labelledby': headingId,
                          }, visible.length === 0
                            ? React.createElement('p', null, t('noCustomAcpWorkspaces', { name: customBackend.name }))
                            : visible.map(workspace => React.createElement('button', {
                              type: 'button',
                              key: workspace.workspaceId,
                              disabled: busy,
                              className: !federationEditing && workspaceBackend === customBackend.id && selectedCustomId === workspace.workspaceId ? 'isSelected' : '',
                              'aria-pressed': !federationEditing && workspaceBackend === customBackend.id && selectedCustomId === workspace.workspaceId,
                              ...federationChoiceProps(customBackend.id, workspace.workspaceId),
                              onClick: () => {
                                setWorkspaceBackend(customBackend.id)
                                setCustomAcpWorkspaceIds({ [customBackend.id]: workspace.workspaceId })
                                setClaudeWorkspaceId(undefined)
                                setHermesWorkspaceId(undefined)
                                setKimiWorkspaceId(undefined)
                                setCopilotWorkspaceId(undefined)
                                setPiWorkspaceId(undefined)
                                setOpencodeWorkspaceId(undefined)
                                setAntigravityWorkspaceId(undefined)
                                setCodexWorkspaceId(undefined)
                                setCursorWorkspaceId(undefined)
                                setPath(workspace.path)
                              },
                              onDoubleClick: () => void openWorkspace({
                                backend: customBackend.id,
                                path: workspace.path,
                                workspaceId: workspace.workspaceId,
                              }),
                            }, customWorkspaceIcon(React),
                              workspaceLabel(workspace))),
                            list.length <= 3 || showAll ? null : showMoreWorkspaces(
                              listId, t('showAllCustomAcpWorkspaces', { name: customBackend.name }),
                              () => setShowAllCustomAcpWorkspaces(prev => ({ ...prev, [customBackend.id]: true })),
                            )))
                      }))),
                  addingWorkspace ? null : alert,
                  React.createElement('footer', { className: 'dshRemoteOpenBar' },
                    React.createElement('div', null, React.createElement('span', null, t('currentDirectory')), React.createElement('strong', { title: path, dir: 'ltr' }, path || '—')),
                    React.createElement('button', {
                      type: 'button',
                      disabled: busy || (federationEditing
                        ? !hostFederated && selectedDshWorkspaceIds.length + selectedOptionalWorkspaceKeys.length === 0
                        : path.trim() === ''
                          || !addingWorkspace && workspaceBackend === 'codex' && codexWorkspaceId === undefined
                          || !addingWorkspace && workspaceBackend === 'cursor' && cursorWorkspaceId === undefined && path === ''
                          || !addingWorkspace && workspaceBackend === 'antigravity' && antigravityWorkspaceId === undefined && path === ''
                          || !addingWorkspace && workspaceBackend === 'pi' && piWorkspaceId === undefined && path === ''
                          || !addingWorkspace && workspaceBackend === 'opencode' && opencodeWorkspaceId === undefined && path === ''
                          || !addingWorkspace && workspaceBackend === 'claude' && claudeWorkspaceId === undefined && path === ''
                          || !addingWorkspace && workspaceBackend === 'hermes' && hermesWorkspaceId === undefined && path === ''
                          || !addingWorkspace && workspaceBackend === 'kimi' && kimiWorkspaceId === undefined && path === ''
                          || !addingWorkspace && workspaceBackend === 'copilot' && copilotWorkspaceId === undefined && path === ''),
                      onClick: () => { if (federationEditing) applyFederationSelection(); else void openWorkspace() },
                    }, t(busy && !refreshingHosts && directoryRequest?.kind !== 'browse' ? 'openingWorkspace' : addingWorkspace ? 'confirmAddWorkspace' : federationEditing ? 'federationApply' : 'openWorkspace')))))),
          notice === undefined ? null : React.createElement('p', { className: 'dshRemoteNotice', role: 'status' }, notice),
          needsAuthorization === undefined || connectingHost !== undefined ? alert : null)))))
  }

  return RemoteWorkspaceAction
}
