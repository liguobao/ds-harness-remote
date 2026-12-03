import { useAccountVerification } from './account-verification.js'
import type {
  WorkspaceWorktreeCreateResult,
  WorkspaceWorktreeInspectResult,
  WorkspaceWorktreeListItem,
  WorkspaceWorktreeListResult,
  WorkspaceWorktreeRemoveResult,
  WorktreeBranchSpec,
  WorktreeTarget,
} from '@dsh-remote/protocol'
import { isNonRetryableControlError } from './control-result.js'
import { mountAccountEntry } from './account-entry.js'
import { watchFooterLane, type FooterForm } from './footer-lane.js'
import { createHostPairingPanel } from './pairing.js'
import { createServerNotice } from './server-notice.js'
import { renderBodyPortal } from './portal.js'
import QRCode from 'qrcode'
import type { Translate } from '../client-locale.js'
import type { OAuthProviderInfo } from '../server-api.js'
import type { StatusFeed } from '../status-stream.js'
import { compareVersions } from '../version-compare.js'
import { deepSeekWorkspaceIcon, gptWorkspaceIcon } from './icons.js'
import { pendingWorkspaceSelectionKey } from './navigation.js'
import { connectedClientModeLabel, connectedProgress, connectionErrorMessage, displayRemoteAccount, formatPlatform, messageOf, startupErrorMessage } from './presentation.js'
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
  SidebarEntryStyle,
} from './types.js'

const hostedServerUrl = 'https://dsh.r2049.cn'

export function createRemoteWorkspaceAction(React: ClientReact, portal?: PortalRenderer) {
  const ServerNotice = createServerNotice(React)
  const HostPairingPanel = createHostPairingPanel(React)
  const RemoteProgressView = createRemoteProgressView(React)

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
    const [node, setNode] = React.useState<HTMLElement | null>(null)
    React.useEffect(() => {
      if (node === null) return undefined
      return watchFooterLane(node, () => wide, next => setForm(previous => (previous === next ? previous : next)))
    }, [wide, node])
    return [setNode, wide ? form : 'icon']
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
    const [customAcpWorkspaces, setCustomAcpWorkspaces] = React.useState<Record<string, CursorWorkspaceView[]>>({})
    const [workspaceBackend, setWorkspaceBackend] = React.useState<string>('harness')
    const [codexWorkspaceId, setCodexWorkspaceId] = React.useState<string | undefined>(undefined)
    const [cursorWorkspaceId, setCursorWorkspaceId] = React.useState<string | undefined>(undefined)
    const [antigravityWorkspaceId, setAntigravityWorkspaceId] = React.useState<string | undefined>(undefined)
    const [piWorkspaceId, setPiWorkspaceId] = React.useState<string | undefined>(undefined)
    const [opencodeWorkspaceId, setOpencodeWorkspaceId] = React.useState<string | undefined>(undefined)
    const [claudeWorkspaceId, setClaudeWorkspaceId] = React.useState<string | undefined>(undefined)
    const [hermesWorkspaceId, setHermesWorkspaceId] = React.useState<string | undefined>(undefined)
    const [kimiWorkspaceId, setKimiWorkspaceId] = React.useState<string | undefined>(undefined)
    const [customAcpWorkspaceIds, setCustomAcpWorkspaceIds] = React.useState<Record<string, string | undefined>>({})
    const [directory, setDirectory] = React.useState<RemoteDirectoryListing | undefined>(undefined)
    const [path, setPath] = React.useState('')
    const [previewPath, setPreviewPath] = React.useState<string | undefined>(undefined)
    const [addingWorkspace, setAddingWorkspace] = React.useState(false)
    const [showAllWorkspaces, setShowAllWorkspaces] = React.useState(false)
    const [showAllCodexWorkspaces, setShowAllCodexWorkspaces] = React.useState(false)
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
    const [showAllCustomAcpWorkspaces, setShowAllCustomAcpWorkspaces] = React.useState<Record<string, boolean>>({})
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
    const antigravityWorkspaceListId = 'dsh-remote-antigravity-workspace-list'
    const piWorkspaceListId = 'dsh-remote-pi-workspace-list'
    const opencodeWorkspaceListId = 'dsh-remote-opencode-workspace-list'
    const claudeWorkspaceListId = 'dsh-remote-claude-workspace-list'
    const hermesWorkspaceListId = 'dsh-remote-hermes-workspace-list'
    const kimiWorkspaceListId = 'dsh-remote-kimi-workspace-list'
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
    const [notice, setNotice] = React.useState<string | undefined>(undefined)
    const [error, setError] = React.useState<string | undefined>(undefined)
    const [worktreeListMap, setWorktreeListMap] = React.useState<Record<string, WorkspaceWorktreeListItem>>({})
    const [useWorktree, setUseWorktree] = React.useState(false)
    const [worktreeMode, setWorktreeMode] = React.useState<'auto' | 'create' | 'existing'>('auto')
    const [worktreeBaseBranch, setWorktreeBaseBranch] = React.useState('')
    const [worktreeBranch, setWorktreeBranch] = React.useState('')
    const [worktreeInspect, setWorktreeInspect] = React.useState<WorkspaceWorktreeInspectResult | undefined>(undefined)
    const [worktreeInspecting, setWorktreeInspecting] = React.useState(false)
    const [dirtyConfirm, setDirtyConfirm] = React.useState<{
      target: WorktreeTarget
      branch: string
      changedFilesCount: number
    } | undefined>(undefined)
    const [removingWorktreeKey, setRemovingWorktreeKey] = React.useState<string | undefined>(undefined)
    const [sidebarEntry, setSidebarEntry] = React.useState<SidebarEntryStyle>(() => props.sidebarEntry.read())

    // The settings page publishes the saved style, so the entry moves without a
    // reload; the first fetch below seeds it for a fresh page.
    React.useEffect(
      () => props.sidebarEntry.subscribe(() => setSidebarEntry(props.sidebarEntry.read())),
      [props.sidebarEntry],
    )
    React.useEffect(() => {
      void props.control<PluginSettingsView>('settings.get')
        .then(view => props.sidebarEntry.publish(view.config.sidebar?.entry ?? 'standard'))
        .catch(() => undefined)
    }, [props.control, props.sidebarEntry])

    React.useEffect(() => {
      if (!open) {
        setDevicesOpen(false)
        qrFlowRun.current += 1
        setQrSession(undefined)
        setQrImage(undefined)
        setQrExpired(false)
        setQrFailed(false)
        setBusy(false)
      }
    }, [open])

    React.useEffect(() => {
      if (!open) return
      const frame = window.requestAnimationFrame(() => pageRef.current?.focus())
      return () => window.cancelAnimationFrame(frame)
    }, [open])

    React.useEffect(() => {
      if (!open) return
      const closeOnEscape = (event: KeyboardEvent): void => {
        if (event.key !== 'Escape') return
        if (devicesOpen) {
          event.stopPropagation()
          setDevicesOpen(false)
          return
        }
        setOpen(false)
      }
      window.addEventListener('keydown', closeOnEscape)
      return () => window.removeEventListener('keydown', closeOnEscape)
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
      if ((status?.host?.connectedClients?.length ?? 0) === 0) setDevicesOpen(false)
    }, [status?.host?.connectedClients?.length])

    React.useEffect(() => {
      void props.control<RemoteStatus>('status').then(setStatus).catch(() => undefined)
    }, [])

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
        const available = items.filter(item => item.qrStartUrl != null)
        setOAuthProviders(available)
        setLoginMethod(current => {
          if (loginMethodManuallySelected.current && (current === 'password' || current === 'device_pairing' && pairingSupported
            || available.some(item => `oauth:${item.id}` === current))) return current
          const preferred = available.find(item => item.id === props.preferredQrProvider) ?? available[0]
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
            setQrExpired(false)
            setQrFailed(false)
            setNeedsAuthorization(false)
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

    const orderedQrProviders = [...oauthProviders].sort((a, b) =>
      Number(b.id === props.preferredQrProvider) - Number(a.id === props.preferredQrProvider))
    const selectedProvider = oauthProviders.find(item => `oauth:${item.id}` === loginMethod)
    const scanLabel = t('scanWithProvider', { provider: selectedProvider?.displayName ?? '' })
    const passwordVisible = !savingServer && !serverDirty && loginMethod === 'password' && (
      loginMethodManuallySelected.current || (!providersLoading && oauthProviders.length === 0)
    )

    const qrLoginTab = (provider: OAuthProviderInfo): unknown => React.createElement('button', {
      key: provider.id, type: 'button', role: 'tab', id: `dsh-remote-oauth:${provider.id}-tab`,
      'aria-selected': loginMethod === `oauth:${provider.id}`, 'aria-controls': `dsh-remote-oauth:${provider.id}-panel`,
      className: loginMethod === `oauth:${provider.id}` ? 'isActive' : '', disabled: busy,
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
              nextPiWorkspaces, nextOpencodeWorkspaces, nextClaudeWorkspaces, nextHermesWorkspaces, nextKimiWorkspaces, nextStatus] = await Promise.all([
              props.control<CodexWorkspaceView[]>('codex.workspaces.list', { targetDeviceId: host.deviceId }).catch(() => []),
              props.control<CursorWorkspaceView[]>('cursor.workspaces.list', { targetDeviceId: host.deviceId }).catch(() => []),
              props.control<CursorWorkspaceView[]>('antigravity.workspaces.list', { targetDeviceId: host.deviceId }).catch(() => []),
              props.control<CursorWorkspaceView[]>('pi.workspaces.list', { targetDeviceId: host.deviceId }).catch(() => []),
              props.control<CursorWorkspaceView[]>('opencode.workspaces.list', { targetDeviceId: host.deviceId }).catch(() => []),
              props.control<CursorWorkspaceView[]>('claude.workspaces.list', { targetDeviceId: host.deviceId }).catch(() => []),
              props.control<CursorWorkspaceView[]>('hermes.workspaces.list', { targetDeviceId: host.deviceId }).catch(() => []),
              props.control<CursorWorkspaceView[]>('kimi.workspaces.list', { targetDeviceId: host.deviceId }).catch(() => []),
              props.control<RemoteStatus>('status').catch(() => undefined),
            ])
            const builtinIds = new Set(['harness', 'codex', 'cursor', 'antigravity', 'pi', 'opencode', 'claude', 'hermes', 'kimi'])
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
        setCustomAcpWorkspaceIds({})
        setSelectedHost(host)
        setPath('')
        setAddingWorkspace(false)
        setDirectory(undefined)
        setUseWorktree(false)
        setWorktreeMode('auto')
        setWorktreeBaseBranch('')
        setWorktreeBranch('')
        setWorktreeInspect(undefined)
        setDirtyConfirm(undefined)
        if (result.status?.remoteFeatures?.workspaceWorktree === true) {
          void refreshWorktreeMetadata(host.deviceId, [
            ...result.workspaces.map(w => ({ kind: 'workspace' as const, backend: 'harness', workspaceId: w.workspaceId })),
            ...result.codexWorkspaces.map(w => ({ kind: 'workspace' as const, backend: 'codex', workspaceId: w.workspaceId })),
            ...result.cursorWorkspaces.map(w => ({ kind: 'workspace' as const, backend: 'cursor', workspaceId: w.workspaceId })),
            ...result.antigravityWorkspaces.map(w => ({ kind: 'workspace' as const, backend: 'antigravity', workspaceId: w.workspaceId })),
            ...result.piWorkspaces.map(w => ({ kind: 'workspace' as const, backend: 'pi', workspaceId: w.workspaceId })),
            ...result.opencodeWorkspaces.map(w => ({ kind: 'workspace' as const, backend: 'opencode', workspaceId: w.workspaceId })),
            ...result.claudeWorkspaces.map(w => ({ kind: 'workspace' as const, backend: 'claude', workspaceId: w.workspaceId })),
            ...result.hermesWorkspaces.map(w => ({ kind: 'workspace' as const, backend: 'hermes', workspaceId: w.workspaceId })),
            ...result.kimiWorkspaces.map(w => ({ kind: 'workspace' as const, backend: 'kimi', workspaceId: w.workspaceId })),
            ...Object.entries(result.customAcpWorkspaces).flatMap(([customId, list]) =>
              list.map(w => ({ kind: 'workspace' as const, backend: customId, workspaceId: w.workspaceId }))),
          ])
        } else {
          setWorktreeListMap({})
        }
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
      if (!addingWorkspace || !previewPath || !targetDeviceId || busy) return
      let active = true
      const timer = window.setTimeout(() => {
        void props.control<RemoteDirectoryListing>('directory.list', { targetDeviceId, path: previewPath }).then(listing => {
          if (active) setDirectory(listing)
        }).catch(() => {
          // A typed path may be incomplete or name a directory the user intends to create.
          if (active) setDirectory(undefined)
        })
      }, 350)
      return () => { active = false; window.clearTimeout(timer) }
    }, [addingWorkspace, previewPath, selectedHost?.deviceId, busy, props.control])

    const browseDirectory = async (nextPath?: string): Promise<void> => {
      if (selectedHost === undefined) return
      setPreviewPath(undefined)
      setBusy(true)
      setError(undefined)
      try {
        const listing = await props.control<RemoteDirectoryListing>('directory.list', {
          targetDeviceId: selectedHost.deviceId,
          ...(nextPath === undefined ? {} : { path: nextPath }),
        })
        setDirectory(listing)
        setCodexWorkspaceId(undefined)
        setCursorWorkspaceId(undefined)
        setAntigravityWorkspaceId(undefined)
        setPiWorkspaceId(undefined)
        setOpencodeWorkspaceId(undefined)
        setClaudeWorkspaceId(undefined)
        setHermesWorkspaceId(undefined)
        setKimiWorkspaceId(undefined)
        setCustomAcpWorkspaceIds({})
        setPath(listing.path)
      } catch (reason) {
        setError(connectionErrorMessageFor(reason, t))
      } finally {
        setBusy(false)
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
      setShowAllCustomAcpWorkspaces({})
      setDirectory(undefined)
      setPath('')
      void browseDirectory()
    }

    const cancelAddingWorkspace = (): void => {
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
      setCustomAcpWorkspaceIds({})
      setDirectory(undefined)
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
          setShowAllWorkspaces(false)
          setShowAllCodexWorkspaces(false)
          setShowAllCursorWorkspaces(false)
          setShowAllAntigravityWorkspaces(false)
          setShowAllPiWorkspaces(false)
          setShowAllOpencodeWorkspaces(false)
          setShowAllClaudeWorkspaces(false)
          setShowAllHermesWorkspaces(false)
          setShowAllKimiWorkspaces(false)
          setWorkspaceBackend('harness')
          setCodexWorkspaceId(undefined)
          setCursorWorkspaceId(undefined)
          setAntigravityWorkspaceId(undefined)
          setPiWorkspaceId(undefined)
          setOpencodeWorkspaceId(undefined)
          setClaudeWorkspaceId(undefined)
          setHermesWorkspaceId(undefined)
          setKimiWorkspaceId(undefined)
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
          setShowAllWorkspaces(false)
          setShowAllCodexWorkspaces(false)
          setShowAllCursorWorkspaces(false)
          setShowAllAntigravityWorkspaces(false)
          setShowAllPiWorkspaces(false)
          setShowAllOpencodeWorkspaces(false)
          setShowAllClaudeWorkspaces(false)
          setShowAllHermesWorkspaces(false)
          setShowAllKimiWorkspaces(false)
          setWorkspaceBackend('harness')
          setCodexWorkspaceId(undefined)
          setCursorWorkspaceId(undefined)
          setAntigravityWorkspaceId(undefined)
          setPiWorkspaceId(undefined)
          setOpencodeWorkspaceId(undefined)
          setClaudeWorkspaceId(undefined)
          setHermesWorkspaceId(undefined)
          setKimiWorkspaceId(undefined)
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
              setShowAllWorkspaces(false)
              setShowAllCodexWorkspaces(false)
              setShowAllCursorWorkspaces(false)
              setShowAllAntigravityWorkspaces(false)
              setShowAllPiWorkspaces(false)
              setShowAllOpencodeWorkspaces(false)
              setShowAllClaudeWorkspaces(false)
              setShowAllHermesWorkspaces(false)
              setShowAllKimiWorkspaces(false)
              setWorkspaceBackend('harness')
              setCodexWorkspaceId(undefined)
              setCursorWorkspaceId(undefined)
              setAntigravityWorkspaceId(undefined)
              setPiWorkspaceId(undefined)
              setOpencodeWorkspaceId(undefined)
              setClaudeWorkspaceId(undefined)
              setHermesWorkspaceId(undefined)
              setKimiWorkspaceId(undefined)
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
            setShowAllWorkspaces(false)
            setShowAllCodexWorkspaces(false)
            setShowAllCursorWorkspaces(false)
            setShowAllAntigravityWorkspaces(false)
            setShowAllPiWorkspaces(false)
            setShowAllOpencodeWorkspaces(false)
            setShowAllClaudeWorkspaces(false)
            setShowAllHermesWorkspaces(false)
            setShowAllKimiWorkspaces(false)
            setWorkspaceBackend('harness')
            setCodexWorkspaceId(undefined)
            setCursorWorkspaceId(undefined)
            setAntigravityWorkspaceId(undefined)
            setPiWorkspaceId(undefined)
            setOpencodeWorkspaceId(undefined)
            setClaudeWorkspaceId(undefined)
            setHermesWorkspaceId(undefined)
            setKimiWorkspaceId(undefined)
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
      setOpen(true)
      await refreshRemote()
    }

    React.useEffect(() => props.subscribeOpen(() => { void show() }), [props.subscribeOpen, show])

    React.useEffect(() => {
      // The pushed status drives the sidebar entry (update badge, remote mode)
      // and the open modal alike; the subscription replays the latest status
      // immediately, so the entry reflects the startup registry check without
      // waiting for the modal to be opened.
      return props.statusFeed.subscribe(next => {
        setStatus(next)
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
    }, [props.statusFeed])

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
      setShowAllWorkspaces(false)
      setShowAllCodexWorkspaces(false)
      setShowAllCursorWorkspaces(false)
      setShowAllAntigravityWorkspaces(false)
      setShowAllPiWorkspaces(false)
      setShowAllOpencodeWorkspaces(false)
      setShowAllClaudeWorkspaces(false)
      setShowAllHermesWorkspaces(false)
      setShowAllKimiWorkspaces(false)
      setWorkspaceBackend('harness')
      setCodexWorkspaceId(undefined)
      setCursorWorkspaceId(undefined)
      setAntigravityWorkspaceId(undefined)
      setPiWorkspaceId(undefined)
      setOpencodeWorkspaceId(undefined)
      setClaudeWorkspaceId(undefined)
      setHermesWorkspaceId(undefined)
      setKimiWorkspaceId(undefined)
      setDirectory(undefined)
      setPath('')
      setAddingWorkspace(false)
      setUseWorktree(false)
      setWorktreeMode('auto')
      setWorktreeBaseBranch('')
      setWorktreeBranch('')
      setWorktreeInspect(undefined)
      setDirtyConfirm(undefined)
      setWorktreeListMap({})
      setError(undefined)
    }

    const worktreeKey = (backend: string, workspaceId: string): string => `${backend}:${workspaceId}`

    const refreshWorktreeMetadata = async (
      targetDeviceId: string,
      targets: WorktreeTarget[],
    ): Promise<void> => {
      if (targets.length === 0) {
        setWorktreeListMap({})
        return
      }
      try {
        const res = await props.control<WorkspaceWorktreeListResult>('worktree.list', {
          targetDeviceId,
          targets: targets.slice(0, 64),
          includeDirty: true,
        })
        const next: Record<string, WorkspaceWorktreeListItem> = {}
        for (const item of res.items) {
          if (item.target.kind === 'workspace') {
            next[worktreeKey(item.target.backend, item.target.workspaceId)] = item
          }
        }
        setWorktreeListMap(next)
      } catch {
        // Non-fatal decoration lookup.
      }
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
        setDirectory(undefined)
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
      | { backend: string; path: string; workspaceId?: string }): Promise<boolean> => {
      const targetBackend = selection?.backend ?? workspaceBackend
      const targetPath = (selection?.path ?? path).trim()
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
      const createWorkspace = selection === undefined && addingWorkspace
      if (selectedHost === undefined
        || targetPath === ''
        || !createWorkspace && targetBackend === 'codex' && targetCodexWorkspaceId === undefined && targetPath === ''
        || !createWorkspace && targetBackend === 'cursor' && targetCursorWorkspaceId === undefined && targetPath === ''
        || !createWorkspace && targetBackend === 'antigravity' && targetAntigravityWorkspaceId === undefined && targetPath === '') return false
      setBusy(true)
      setError(undefined)
      try {
        const nextStatus = await (targetBackend === 'codex'
          ? createWorkspace || (targetCodexWorkspaceId === undefined && targetPath !== '')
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
                hermes: targetHermesWorkspaceId, kimi: targetKimiWorkspaceId } as Record<string, string | undefined>)[targetBackend]
                ?? (selection?.workspaceId ?? (selection === undefined ? customAcpWorkspaceIds[targetBackend] : undefined))
              const isBuiltinAcp = ['cursor', 'antigravity', 'pi', 'opencode', 'claude', 'hermes', 'kimi'].includes(targetBackend)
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
                  }))
        setStatus(nextStatus)
        if (nextStatus.workspaceSelection !== undefined) {
          window.sessionStorage.setItem(pendingWorkspaceSelectionKey, JSON.stringify(nextStatus.workspaceSelection))
        }
        window.location.reload()
        return true
      } catch (reason) {
        setError(messageOf(reason, t))
        setBusy(false)
        return false
      }
    }

    const worktreeSupported = status?.remoteFeatures?.workspaceWorktree === true

    const selectedWorktreeWorkspaceId = (): string | undefined => {
      if (addingWorkspace || path.trim() === '') return undefined
      if (workspaceBackend === 'harness') return workspaces.find(w => w.path === path)?.workspaceId
      if (workspaceBackend === 'codex') return codexWorkspaceId
      if (workspaceBackend === 'cursor') return cursorWorkspaceId
      if (workspaceBackend === 'antigravity') return antigravityWorkspaceId
      if (workspaceBackend === 'pi') return piWorkspaceId
      if (workspaceBackend === 'opencode') return opencodeWorkspaceId
      if (workspaceBackend === 'claude') return claudeWorkspaceId
      if (workspaceBackend === 'hermes') return hermesWorkspaceId
      if (workspaceBackend === 'kimi') return kimiWorkspaceId
      return customAcpWorkspaceIds[workspaceBackend]
    }
    const activeSelectedWorkspaceId = selectedWorktreeWorkspaceId()
    const selectedWorktreeTarget: WorktreeTarget | undefined = activeSelectedWorkspaceId === undefined
      ? undefined
      : { kind: 'workspace', backend: workspaceBackend, workspaceId: activeSelectedWorkspaceId }
    const codexLegacyCwdOnly = workspaceBackend === 'codex'
      && activeSelectedWorkspaceId?.startsWith('codex-workspace:project:cwd-') === true

    React.useEffect(() => {
      setWorktreeInspect(undefined)
      setWorktreeInspecting(false)
      setWorktreeMode('auto')
      setWorktreeBaseBranch('')
      setWorktreeBranch('')
    }, [open, selectedHost?.deviceId, workspaceBackend, activeSelectedWorkspaceId])

    React.useEffect(() => {
      if (!open || !worktreeSupported || !useWorktree || selectedHost === undefined || selectedWorktreeTarget === undefined || codexLegacyCwdOnly) {
        setWorktreeInspect(undefined)
        setWorktreeInspecting(false)
        return
      }
      let active = true
      setWorktreeInspecting(true)
      setError(undefined)
      void props.control<WorkspaceWorktreeInspectResult>('worktree.inspect', {
        targetDeviceId: selectedHost.deviceId,
        target: selectedWorktreeTarget,
      }).then(res => {
        if (!active) return
        setWorktreeInspect(res)
        setWorktreeBaseBranch(current => (
          current && res.branches.some(branch => branch.name === current)
            ? current
            : (res.currentBranch ?? '')
        ))
      }).catch(reason => {
        if (!active) return
        setWorktreeInspect(undefined)
        setWorktreeBaseBranch('')
        setWorktreeBranch('')
        setError(messageOf(reason, t))
      }).finally(() => {
        if (active) setWorktreeInspecting(false)
      })
      return () => { active = false }
    }, [open, worktreeSupported, useWorktree, selectedHost?.deviceId, workspaceBackend, activeSelectedWorkspaceId, codexLegacyCwdOnly])

    const worktreeInspectErrorText = (res: WorkspaceWorktreeInspectResult): string | undefined => {
      if (res.isGitRepo) return undefined
      switch (res.reason) {
        case 'bare-repo': return t('worktreeBareRepo')
        case 'unsafe-repo': return t('worktreeUnsafeRepo')
        case 'git-unavailable': return t('worktreeUnavailable')
        default: return t('worktreeNotGitRepo')
      }
    }

    const createAndOpenWorktree = async (): Promise<void> => {
      if (selectedHost === undefined || selectedWorktreeTarget === undefined) return
      if (codexLegacyCwdOnly) {
        setError(t('worktreeCodexUnsupported'))
        return
      }
      if (!worktreeInspect?.isGitRepo) {
        setError(worktreeInspect ? (worktreeInspectErrorText(worktreeInspect) ?? t('worktreeNotGitRepo')) : t('worktreeNotGitRepo'))
        return
      }
      const trimmedBranch = worktreeBranch.trim()
      const branchSpec: WorktreeBranchSpec = worktreeMode === 'existing'
        ? { mode: 'existing', branch: trimmedBranch }
        : worktreeMode === 'create'
          ? {
            mode: 'create',
            branch: trimmedBranch,
            ...(worktreeBaseBranch.trim() ? { baseBranch: worktreeBaseBranch.trim() } : {}),
          }
          : {
            mode: 'auto',
            ...(worktreeBaseBranch.trim() ? { baseBranch: worktreeBaseBranch.trim() } : {}),
          }
      setBusy(true)
      setError(undefined)
      try {
        const created = await props.control<WorkspaceWorktreeCreateResult>('worktree.create', {
          targetDeviceId: selectedHost.deviceId,
          target: selectedWorktreeTarget,
          branchSpec,
          registerWorkspace: true,
          requireDedicatedWorkspace: true,
        })
        if (workspaceBackend === 'codex' && created.workspaceId === activeSelectedWorkspaceId) {
          throw new Error(t('worktreeCodexUnsupported'))
        }
        const opened = await openWorkspace({
          backend: workspaceBackend,
          path: created.worktreePath,
          ...(created.workspaceId === undefined
            ? {}
            : { workspaceId: created.workspaceId }),
        })
        if (!opened) {
          setError(t('remoteRequestFailed'))
          setBusy(false)
        }
      } catch (reason) {
        setError(messageOf(reason, t))
        setBusy(false)
      }
    }

    const removeManagedWorktree = async (
      backend: string,
      workspaceId: string,
      branch: string,
      force = false,
    ): Promise<void> => {
      if (selectedHost === undefined) return
      const key = worktreeKey(backend, workspaceId)
      const target: WorktreeTarget = { kind: 'workspace', backend, workspaceId }
      setRemovingWorktreeKey(key)
      setError(undefined)
      try {
        const removed = await props.control<WorkspaceWorktreeRemoveResult>('worktree.remove', {
          targetDeviceId: selectedHost.deviceId,
          target,
          force,
          deleteBranch: false,
          unregisterWorkspace: true,
        })
        setDirtyConfirm(undefined)
        setNotice(t('worktreeCleaned', { branch: removed.branch ?? branch }))
        if (backend === 'harness') {
          setWorkspaces(prev => prev.filter(item => item.workspaceId !== workspaceId))
        } else if (backend === 'codex') {
          setCodexWorkspaces(prev => prev.filter(item => item.workspaceId !== workspaceId))
        } else if (backend === 'cursor') {
          setCursorWorkspaces(prev => prev.filter(item => item.workspaceId !== workspaceId))
        } else if (backend === 'antigravity') {
          setAntigravityWorkspaces(prev => prev.filter(item => item.workspaceId !== workspaceId))
        } else if (backend === 'pi') {
          setPiWorkspaces(prev => prev.filter(item => item.workspaceId !== workspaceId))
        } else if (backend === 'opencode') {
          setOpencodeWorkspaces(prev => prev.filter(item => item.workspaceId !== workspaceId))
        } else if (backend === 'claude') {
          setClaudeWorkspaces(prev => prev.filter(item => item.workspaceId !== workspaceId))
        } else if (backend === 'hermes') {
          setHermesWorkspaces(prev => prev.filter(item => item.workspaceId !== workspaceId))
        } else if (backend === 'kimi') {
          setKimiWorkspaces(prev => prev.filter(item => item.workspaceId !== workspaceId))
        } else {
          setCustomAcpWorkspaces(prev => ({
            ...prev,
            [backend]: (prev[backend] ?? []).filter(item => item.workspaceId !== workspaceId),
          }))
        }
        setWorktreeListMap(prev => {
          const next = { ...prev }
          delete next[key]
          return next
        })
      } catch (reason) {
        const code = typeof reason === 'object' && reason !== null && 'code' in reason
          ? (reason as { code?: unknown }).code
          : undefined
        const details = typeof reason === 'object' && reason !== null && 'details' in reason
          ? (reason as { details?: Record<string, unknown> }).details
          : undefined
        if (!force && code === 'WORKTREE_DIRTY') {
          setDirtyConfirm({
            target,
            branch: typeof details?.branch === 'string' ? details.branch : branch,
            changedFilesCount: typeof details?.changedFilesCount === 'number' ? details.changedFilesCount : 1,
          })
        } else {
          setError(messageOf(reason, t))
        }
      } finally {
        setRemovingWorktreeKey(undefined)
      }
    }

    const renderWorkspaceRow = (params: {
      backend: string
      workspaceId: string
      title: string
      detail: string
      selected: boolean
      iconSrc: string
      iconClassName?: string
      onSelect: () => void
      onDoubleClick: () => void
    }): unknown => {
      const key = worktreeKey(params.backend, params.workspaceId)
      const wtInfo = worktreeListMap[key]
      const isManaged = wtInfo?.isManagedWorktree === true && typeof wtInfo.branch === 'string' && wtInfo.branch.length > 0
      const removing = removingWorktreeKey === key
      return React.createElement('div', { key: params.workspaceId, className: 'dshRemoteWorkspaceRow' },
        React.createElement('button', {
          type: 'button',
          disabled: busy || removing,
          className: `dshRemoteWorkspaceSelect${params.selected ? ' isSelected' : ''}`,
          'aria-pressed': params.selected,
          onClick: params.onSelect,
          onDoubleClick: params.onDoubleClick,
        },
        React.createElement('img', {
          className: params.iconClassName ?? 'dshRemoteWorkspaceIcon',
          src: params.iconSrc,
          alt: '',
          'aria-hidden': true,
        }),
        React.createElement('span', { className: 'dshRemoteWorkspaceTitleLine' },
          React.createElement('span', null, params.title),
          !isManaged ? null : React.createElement('span', {
            className: 'dshRemoteWorktreeBadge',
            title: wtInfo.branch,
          },
          wtInfo.dirty ? React.createElement('span', {
            className: 'dshRemoteWorktreeDirtyDot',
            title: t('worktreeDirtyBadge'),
          }) : null,
          React.createElement('span', null, wtInfo.branch))),
        React.createElement('small', null, params.detail)),
        !isManaged ? null : React.createElement('button', {
          type: 'button',
          className: 'dshRemoteWorktreeCleanBtn',
          disabled: busy || removing,
          onClick: () => void removeManagedWorktree(params.backend, params.workspaceId, wtInfo.branch!),
        }, t(removing ? 'worktreeCleaning' : 'worktreeCleanup')))
    }

    const reauth = status?.clientAuthRequired === true
    const remoteLabel = reauth ? t('clientSignInAgain') : status?.mode === 'remote'
      ? t('activeRemote', { name: status.target?.name ?? t('host') })
      : t('remoteEntry')
    const remoteActionLabel = !reauth && status?.mode === 'remote'
      ? `${remoteLabel} · ${t('exitRemote')}`
      : remoteLabel
    const visibleWorkspaces = showAllWorkspaces ? workspaces : workspaces.slice(0, 3)
    const visibleCodexWorkspaces = showAllCodexWorkspaces ? codexWorkspaces : codexWorkspaces.slice(0, 3)
    const visibleCursorWorkspaces = showAllCursorWorkspaces ? cursorWorkspaces : cursorWorkspaces.slice(0, 3)
    const visibleAntigravityWorkspaces = showAllAntigravityWorkspaces ? antigravityWorkspaces : antigravityWorkspaces.slice(0, 3)
    const visiblePiWorkspaces = showAllPiWorkspaces ? piWorkspaces : piWorkspaces.slice(0, 3)
    const visibleOpencodeWorkspaces = showAllOpencodeWorkspaces ? opencodeWorkspaces : opencodeWorkspaces.slice(0, 3)
    const visibleClaudeWorkspaces = showAllClaudeWorkspaces ? claudeWorkspaces : claudeWorkspaces.slice(0, 3)
    const visibleHermesWorkspaces = showAllHermesWorkspaces ? hermesWorkspaces : hermesWorkspaces.slice(0, 3)
    const visibleKimiWorkspaces = showAllKimiWorkspaces ? kimiWorkspaces : kimiWorkspaces.slice(0, 3)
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
    const customAcpBackends = (status?.remoteFeatures?.workspaceTypes ?? [])
      .filter(wt => wt.available && !['harness', 'codex', 'cursor', 'antigravity', 'pi', 'opencode', 'claude', 'hermes', 'kimi'].includes(wt.id))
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
    const connectedCount = connectedClients.length
    const connectedCountLabel = t('connectedClientCount', { count: connectedCount })
    const connectedMenu = !needsAuthorization && status?.hostAuthorizationAvailable === true
      ? React.createElement('div', {
        className: `dshRemoteConnectedMenu${devicesOpen ? ' isOpen' : ''}`,
      },
        React.createElement('a', {
          href: connectedCount > 0 ? '#connected-devices' : undefined,
          className: `dshRemoteConnectedCount${connectedCount > 0 ? ' isOnline isInteractive' : ''}`,
          'aria-expanded': connectedCount > 0 ? devicesOpen : undefined,
          'aria-haspopup': connectedCount > 0 ? 'dialog' : undefined,
          title: connectedCountLabel,
          'aria-label': connectedCountLabel,
          onClick: (event: Event) => {
            event.preventDefault()
            if (connectedCount === 0) return
            setDevicesOpen(current => !current)
          },
        }, connectedCountLabel),
        devicesOpen && connectedCount > 0
          ? React.createElement('div', {
            className: 'dshRemoteConnectedPanel',
            id: 'connected-devices',
            role: 'dialog',
            'aria-label': t('currentConnectedDevices'),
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
                  React.createElement('span', { className: 'dshRemoteHostNameLine' },
                    React.createElement('strong', null, client.name.trim() === '' ? t('unknownDevice') : client.name),
                    null),
                  React.createElement('small', null, [
                    client.platform === undefined ? undefined : formatPlatform(client.platform),
                    connectedClientModeLabel(client.mode, t),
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
    const labelled = props.wide && entryForm === 'label'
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
          React.createElement('div', { className: 'dshRemotePageIntro' },
            React.createElement('div', { className: 'dshRemotePageTitleRow' },
              React.createElement('strong', null, selectedHost?.name ?? t('remoteTitle')),
              selectedHost === undefined ? React.createElement('a', {
                className: 'dshRemoteStarLink',
                href: 'https://github.com/liguobao/ds-harness-remote',
                target: '_blank',
                rel: 'noreferrer',
              }, t('starProject')) : null),
            React.createElement('p', null, selectedHostDetails ?? t(status?.host?.pairingHostOnly ? 'pairingHostOnly' : 'remoteDescription'))),
          React.createElement('div', { className: 'dshRemotePageActions' },
            selectedHost === undefined ? null : React.createElement('button', {
              type: 'button',
              className: 'dshRemotePageBack',
              disabled: busy,
              title: t('backToHosts'),
              onClick: chooseAnotherHost,
            }, t('backToHosts')),
            React.createElement('button', {
              type: 'button',
              className: 'dshRemotePageRefresh',
              disabled: busy,
              title: t('refreshRemote'),
              'aria-label': t('refreshRemote'),
              onClick: () => void refreshRemote(),
            }, t('refreshRemoteShort')),
            React.createElement('button', { type: 'button', className: 'dshRemotePageClose', onClick: () => setOpen(false), 'aria-label': t('close') }, '×'))),
        React.createElement('main', { className: 'dshRemotePageBody' },
          status?.mode === 'remote' ? React.createElement('button', {
            type: 'button',
            className: 'dshRemoteLocalLink',
            disabled: busy,
            onClick: () => void openLocalWorkspaces(),
          }, t('openLocalWorkspaces')) : null,
          React.createElement(React.Fragment, null,
            needsAuthorization === undefined && busy
              ? React.createElement('p', null, t('checkingConnection')) : null,
            needsAuthorization ? React.createElement('section', { className: 'dshRemoteEnable' },
              React.createElement('div', { className: 'dshRemoteLoginHeading' },
                React.createElement('a', {
                  href: 'https://github.com/liguobao/ds-harness-remote',
                  target: '_blank', rel: 'noopener noreferrer',
                },
                  React.createElement('strong', { className: 'dshRemoteLoginTitle' }, t('signInClient')),
                  React.createElement('span', null, t('signInClientDescription')))),
              React.createElement('div', { className: 'dshRemoteLoginTabs', role: 'tablist' },
                pairingAvailable && status?.hostAuthorizationAvailable ? React.createElement('button', {
                  type: 'button', role: 'tab', id: 'dsh-remote-pairing-tab',
                  'aria-selected': loginMethod === 'device_pairing', 'aria-controls': 'dsh-remote-pairing-panel',
                  className: loginMethod === 'device_pairing' ? 'isActive' : '', disabled: busy || savingServer,
                  onClick: () => selectLoginMethod('device_pairing'),
                }, t('pairingLoginTab')) : null,
                ...orderedQrProviders.map(qrLoginTab),
                React.createElement('button', {
                  type: 'button', role: 'tab', id: 'dsh-remote-password-tab',
                  'aria-selected': passwordVisible, 'aria-controls': 'dsh-remote-password-panel',
                  className: passwordVisible ? 'isActive' : '', disabled: busy || savingServer || serverDirty,
                  onClick: () => selectLoginMethod('password'),
                }, t('accountPasswordLogin'))),
              React.createElement('div', { className: 'dshRemoteLoginContent' },
              providersLoading && loginMethod !== 'device_pairing' ? React.createElement('p', { role: 'status' }, t('loadingLoginProviders')) : null,
              providersFailed ? React.createElement('p', { role: 'status' },
                t('noLoginProviders'), ' ', React.createElement('button', {
                  type: 'button', disabled: busy || savingServer || serverDirty,
                  onClick: () => setProviderReload(value => value + 1),
                }, t('retryLoginProviders'))) : null,
              !savingServer && !serverDirty && !providersLoading && !providersFailed && oauthProviders.length === 0 && loginMethod !== 'device_pairing'
                ? React.createElement('p', { role: 'status' }, t('noLoginProviders')) : null,
              loginMethod === 'device_pairing' && pairingAvailable && status?.hostAuthorizationAvailable
                ? React.createElement('div', { role: 'tabpanel', id: 'dsh-remote-pairing-panel', 'aria-labelledby': 'dsh-remote-pairing-tab', className: 'dshRemotePanelPairing' },
                  React.createElement(HostPairingPanel, { key: status.serverUrl ?? '', control: props.control,
                    serverUrl: status.serverUrl ?? '', disabled: busy || savingServer || serverDirty, t,
                    onComplete: () => refreshRemote() }))
                : passwordVisible
                ? React.createElement('div', {
                  className: 'dshRemoteClientLogin', role: 'tabpanel', id: 'dsh-remote-password-panel',
                  'aria-labelledby': 'dsh-remote-password-tab',
                },
                  clientVerification.fields(t, busy, React.createElement('input', {
                    type: 'email', value: email, disabled: busy, autoComplete: 'username', placeholder: t('account'),
                    'aria-label': t('account'), onChange: (event: Event) => setEmail((event.target as HTMLInputElement).value),
                  }),
                  React.createElement('input', {
                    type: 'password', value: password, disabled: busy, autoComplete: 'current-password', placeholder: t('password'),
                    'aria-label': t('password'), onChange: (event: Event) => setPassword((event.target as HTMLInputElement).value),
                  })),
                  React.createElement('button', { type: 'button', disabled: busy || savingServer || serverDirty || loginServerUrl.trim() === '' || (clientVerification.pending ? !clientVerification.ready : email.trim() === '' || password === ''), onClick: () => void signInClient() }, t(busy ? 'signingIn' : 'startSignIn')),
                  React.createElement('p', { className: 'dshRemotePasswordHint' }, t('passwordHint')))
                : selectedProvider !== undefined
                  ? React.createElement('div', {
                    className: 'dshRemoteQrLogin', role: 'tabpanel', id: `dsh-remote-${loginMethod}-panel`,
                    'aria-labelledby': `dsh-remote-${loginMethod}-tab`,
                  },
                    qrFailed
                      ? React.createElement('div', { className: 'dshRemoteInlineSignInQrState' },
                        React.createElement('p', null, t('retryLoginProviders')),
                        React.createElement('button', {
                          type: 'button', className: 'dshRemoteReconnect', disabled: busy,
                          onClick: () => {
                            setError(undefined)
                            setQrFailed(false)
                            setQrExpired(false)
                            setQrSession(undefined)
                            setQrImage(undefined)
                          },
                        }, t('retryLoginProviders')))
                      : qrImage === undefined
                        ? React.createElement('div', { className: 'dshRemoteQrPlaceholder', 'aria-busy': busy },
                          qrExpired ? React.createElement('p', null, t('qrLoginExpired')) : React.createElement('span', null, t('checkingConnection')))
                        : qrSession !== undefined
                          ? React.createElement('a', {
                            className: 'dshRemoteQrOpen', href: qrSession.scanUrl,
                            target: '_blank', rel: 'noopener noreferrer',
                            'aria-label': t('openInBrowser'),
                          },
                            React.createElement('img', {
                              src: qrImage, width: 184, height: 184,
                              alt: scanLabel,
                            }),
                            React.createElement('span', null, t('openInBrowser'), ' ↗'))
                          : null,
                    React.createElement('strong', null, scanLabel),
                    React.createElement('p', null, t('scanLoginHint')),
                    !qrFailed && !qrExpired && (busy || qrSession !== undefined) ? React.createElement('div', {
                      className: 'dshRemoteLoginProgress', role: 'status', 'aria-live': 'polite',
                    }, React.createElement('span', { className: 'dshRemoteLoginSpinner', 'aria-hidden': true }),
                    t(busy && qrSession !== undefined ? 'loginLoadingDevices' : 'loginWaitingAuthorization')) : null,
                    qrExpired ? React.createElement('button', {
                      type: 'button', disabled: busy, onClick: () => setQrExpired(false),
                    }, t('refreshQrCode')) : null)
                  : null,
              ),
              React.createElement('div', { className: 'dshRemoteServiceAddress' },
                React.createElement('span', null, t('currentServiceAddress')),
                editingServer
                  ? React.createElement('form', {
                    className: 'dshRemoteLoginServer',
                    onSubmit: (event: Event) => { event.preventDefault(); void saveLoginServer() },
                  },
                    React.createElement('input', {
                      id: 'dsh-remote-login-server', type: 'url', required: true,
                      'aria-label': t('serverUrl'), value: loginServerUrl,
                      disabled: busy || savingServer, autoComplete: 'url',
                      placeholder: t('serverUrl'), onChange: (event: Event) => {
                        resetLoginFlow()
                        setLoginServerUrl((event.target as HTMLInputElement).value)
                      },
                    }),
                    React.createElement('button', {
                      type: 'submit', disabled: busy || savingServer || loginServerUrl.trim() === '',
                    }, t(savingServer ? 'saving' : 'save')),
                    React.createElement('button', {
                      type: 'button', disabled: busy || savingServer,
                      onClick: () => { resetLoginFlow(); setLoginServerUrl(hostedServerUrl); void saveLoginServer(hostedServerUrl) },
                    }, t('restoreDefaultServiceAddress')),
                    React.createElement('button', {
                      type: 'button', disabled: busy || savingServer,
                      onClick: () => {
                        setLoginServerUrl(status?.serverUrl ?? hostedServerUrl)
                        setEditingServer(false)
                      },
                    }, t('cancelServiceAddressEdit')))
                  : React.createElement(React.Fragment, null,
                    React.createElement('a', {
                      href: status?.serverUrl ?? loginServerUrl, target: '_blank', rel: 'noreferrer',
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
            needsAuthorization !== false ? null : React.createElement(React.Fragment, null,
              selectedHost === undefined ? React.createElement('section', { className: 'dshRemoteHosts', 'aria-label': t('chooseHost') },
                status?.hostAuthorizationAvailable && status.host?.accountRequired
                  ? React.createElement('section', { className: 'dshRemoteHostAccount' },
                    React.createElement('strong', null, t('thisMachineHost')),
                    React.createElement('p', null, t('hostSignInHint')),
                    React.createElement('div', { className: 'dshRemoteLogin' },
                      hostVerification.fields(t, busy, React.createElement('input', { type: 'email', value: hostEmail, disabled: busy, autoComplete: 'username', placeholder: t('serverAccountEmail'), 'aria-label': t('serverAccountEmail'), onChange: (event: Event) => setHostEmail((event.target as HTMLInputElement).value) }),
                      React.createElement('input', { type: 'password', value: hostPassword, disabled: busy, autoComplete: 'current-password', placeholder: t('serverAccountPassword'), 'aria-label': t('serverAccountPassword'), onChange: (event: Event) => setHostPassword((event.target as HTMLInputElement).value) })),
                      React.createElement('button', { type: 'button', disabled: busy || (hostVerification.pending ? !hostVerification.ready : hostEmail.trim() === '' || hostPassword === ''), onClick: () => void authorizeHost('account') }, t(busy ? 'signingIn' : 'signInRegisterHost')),
                      React.createElement('input', { value: hostRegistrationCode, disabled: busy, autoComplete: 'one-time-code', placeholder: t('hostRegistrationCode'), 'aria-label': t('hostRegistrationCode'), onChange: (event: Event) => setHostRegistrationCode((event.target as HTMLInputElement).value) }),
                      React.createElement('button', { type: 'button', disabled: busy || hostRegistrationCode.trim() === '', onClick: () => void authorizeHost('code') }, t(busy ? 'registering' : 'useRegistrationCode'))))
                  : null,
                React.createElement('div', { className: 'dshRemoteSectionHeading' },
                  React.createElement('div', { className: 'dshRemoteSectionTitle' },
                    React.createElement('strong', null, t(status?.host?.pairingHostOnly ? 'thisMachineHost' : 'chooseHost')),
                    status?.serverUrl !== undefined && !status.host?.pairingHostOnly ? React.createElement('a', {
                      className: 'dshRemoteManageHosts',
                      href: `${status.serverUrl}/app/hosts`,
                      target: '_blank',
                      rel: 'noreferrer',
                      title: t('manageHosts'),
                    }, t('manageHosts')) : null,
                    status?.hostAuthorizationAvailable ? React.createElement('div', { className: 'dshRemoteHostControlToggle' },
                      React.createElement('span', null, t('allowControlDevice')),
                      React.createElement('input', {
                        type: 'checkbox', role: 'switch', disabled: busy,
                        'aria-label': t('allowControlDevice'),
                        checked: status.host?.authorized === true,
                        onChange: (event: Event) => void setCurrentDeviceControl((event.target as HTMLInputElement).checked),
                      })) : null,
                    connectedMenu)),
                React.createElement('div', {
                  className: `dshRemoteHostList${connectingHost === undefined ? '' : ' isCollapsed'}`,
                  'aria-busy': connectingHost === undefined ? undefined : true,
                }, listedHosts.length === 0
                  ? (error !== undefined || refreshingHosts ? null : React.createElement('p', null, t(status?.host?.pairingHostOnly ? 'pairingHostOnlyDetail' : 'noRemoteHosts')))
                  : listedHosts.map(device => React.createElement('button', {
                    type: 'button',
                    key: device.deviceId,
                    disabled: busy || serverUnavailable || !device.online,
                    'aria-current': connectingHost?.deviceId === device.deviceId ? 'true' : undefined,
                    onClick: () => void selectHost(device),
                  }, React.createElement('span', null,
                    React.createElement('strong', null, device.name),
                    React.createElement('small', null, [
                      formatPlatform(device.platform),
                      device.harnessVersion === undefined ? undefined : t('harnessVersion', { version: device.harnessVersion }),
                      device.clientVersion === undefined ? undefined : t('pluginVersion', { version: device.clientVersion }),
                      deviceUpdateAvailable(device) ? t('updateAvailableTag') : undefined,
                    ].filter(Boolean).join(' · '))),
                    React.createElement('small', null, t(serverUnavailable ? 'unavailable' : device.online ? 'online' : 'offline')))))) : null,
              React.createElement(RemoteProgressView, { progress, t }),
              selectedHost === undefined
                ? (connectingHost === undefined ? React.createElement(React.Fragment, null,
                  status?.host?.pairingHostOnly ? null : React.createElement('p', { className: 'dshRemoteHint' }, t('selectHostHint')),
                  React.createElement('footer', { className: 'dshRemoteAccountFooter' },
                    refreshingHosts ? React.createElement('span', { className: 'dshRemoteHostLoading', role: 'status', 'aria-label': t('checkingConnection') },
                      React.createElement('span', { className: 'dshRemoteLoginSpinner', 'aria-hidden': true })) : null,
                    React.createElement('span', { className: 'dshRemoteHostNameLine' },
                      React.createElement('span', null, status?.target?.name ?? status?.deviceName ?? (status?.host?.account === undefined ? t('account') : displayRemoteAccount(status.host.account))),
                      React.createElement(ServerNotice, {
                        offline: discoveryUnavailable || (status?.host?.online === false && status.host.reconnecting),
                        linked: connectedCount > 0 || status?.connected === true,
                        expiresAt: status?.host?.recoveryExpiresAt ?? status?.network?.recoveryExpiresAt, t,
                      })),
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
                    props.openSettings === undefined ? null : React.createElement('button', {
                      type: 'button', className: 'dshRemoteAccountSettings',
                      onClick: props.openSettings,
                      'aria-label': t('settings'), title: t('settings'),
                    }, t('settings')),
                    React.createElement('div', { className: 'dshRemoteAccountActions' },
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
                      React.createElement('button', {
                        type: 'button', className: 'dshRemoteAccountExit', disabled: busy,
                        onClick: () => void logoutRemote(),
                      }, t('exitRemoteAccount'))))) : null)
                : React.createElement('section', { className: 'dshRemoteBrowser', 'aria-label': t('chooseDirectory') },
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
                              : workspaceBackend === 'claude' ? t('addClaudeWorkspace') : workspaceBackend === 'hermes' ? t('addHermesWorkspace') : workspaceBackend === 'kimi' ? t('addKimiWorkspace')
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
                        type: 'text', value: path, disabled: busy, spellCheck: false, autoComplete: 'off',
                        'aria-label': t('currentDirectory'),
                        onChange: (event: Event) => {
                          const value = (event.target as HTMLInputElement).value
                          setPath(value)
                          setPreviewPath(value.trim())
                          setDirectory(undefined)
                          setError(undefined)
                        },
                      }), React.createElement('button', {
                        type: 'submit', disabled: busy || !path.trim(),
                      }, t('browsePath'))),
                      directory === undefined
                        ? busy ? React.createElement('p', null, t('loadingDirectory')) : null
                        : React.createElement(React.Fragment, null,
                          React.createElement('nav', { className: 'dshRemoteCrumbs', 'aria-label': t('currentDirectory') },
                            directory.crumbs.map(crumb => React.createElement('button', {
                              type: 'button', key: crumb.path, disabled: busy || crumb.path === directory.path,
                              onClick: () => void browseDirectory(crumb.path),
                            }, crumb.path === directory.home ? '⌂' : crumb.name))),
                          React.createElement('div', { className: 'dshRemoteFolderList' }, directory.entries.filter(entry => !entry.hidden).length === 0
                            ? React.createElement('p', null, t('emptyDirectory'))
                            : directory.entries.filter(entry => !entry.hidden).map(entry => React.createElement('button', {
                              type: 'button', key: entry.path, disabled: busy, onClick: () => void browseDirectory(entry.path),
                            }, React.createElement('span', { 'aria-hidden': true }, '▱'), React.createElement('span', null, entry.name)))),
                          directory.truncated ? React.createElement('small', null, t('directoryTruncated')) : null))
                    : React.createElement('div', { className: 'dshRemoteWorkspaceLists' },
                      React.createElement(React.Fragment, null,
                        React.createElement('div', { id: workspaceListId, className: 'dshRemoteDirectoryList' }, workspaces.length === 0
                          ? React.createElement('p', null, t('noRemoteWorkspaces'))
                          : visibleWorkspaces.map(workspace => renderWorkspaceRow({
                            backend: 'harness',
                            workspaceId: workspace.workspaceId,
                            title: workspace.title,
                            detail: workspace.path,
                            selected: workspaceBackend === 'harness' && path === workspace.path,
                            iconSrc: deepSeekWorkspaceIcon,
                            onSelect: () => { setWorkspaceBackend('harness'); setCodexWorkspaceId(undefined); setCursorWorkspaceId(undefined); setPath(workspace.path) },
                            onDoubleClick: () => void openWorkspace({ backend: 'harness', path: workspace.path }),
                          }))),
                          workspaces.length <= 3 || showAllWorkspaces ? null : React.createElement('button', {
                            type: 'button',
                            className: 'dshRemoteWorkspaceMore',
                            disabled: busy,
                            'aria-controls': workspaceListId,
                            'aria-label': t('showAllWorkspaces'),
                            onClick: () => setShowAllWorkspaces(true),
                          }, React.createElement('span', { 'aria-hidden': true }, '…')))),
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
                          : visibleCodexWorkspaces.map(workspace => renderWorkspaceRow({
                            backend: 'codex',
                            workspaceId: workspace.workspaceId,
                            title: workspace.title,
                            detail: `${workspace.path} · ${workspace.sessionCount}`,
                            selected: workspaceBackend === 'codex' && codexWorkspaceId === workspace.workspaceId,
                            iconSrc: gptWorkspaceIcon,
                            iconClassName: 'dshRemoteWorkspaceIcon isGpt',
                            onSelect: () => {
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
                          }))),
                        codexWorkspaces.length <= 3 || showAllCodexWorkspaces ? null : React.createElement('button', {
                          type: 'button',
                          className: 'dshRemoteWorkspaceMore',
                          disabled: busy,
                          'aria-controls': codexWorkspaceListId,
                          'aria-label': t('showAllCodexWorkspaces'),
                          onClick: () => setShowAllCodexWorkspaces(true),
                        }, React.createElement('span', { 'aria-hidden': true }, '…'))),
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
                          : visibleCursorWorkspaces.map(workspace => renderWorkspaceRow({
                            backend: 'cursor',
                            workspaceId: workspace.workspaceId,
                            title: workspace.title,
                            detail: `${workspace.path} · ${workspace.sessionCount}`,
                            selected: workspaceBackend === 'cursor' && cursorWorkspaceId === workspace.workspaceId,
                            iconSrc: deepSeekWorkspaceIcon,
                            onSelect: () => {
                              setWorkspaceBackend('cursor')
                              setCursorWorkspaceId(workspace.workspaceId)
                              setCodexWorkspaceId(undefined)
                              setAntigravityWorkspaceId(undefined)
                              setPiWorkspaceId(undefined)
                              setOpencodeWorkspaceId(undefined)
                              setClaudeWorkspaceId(undefined)
                              setHermesWorkspaceId(undefined)
                              setKimiWorkspaceId(undefined)
                              setPath(workspace.path)
                            },
                            onDoubleClick: () => void openWorkspace({
                              backend: 'cursor',
                              path: workspace.path,
                              workspaceId: workspace.workspaceId,
                            }),
                          }))),
                        cursorWorkspaces.length <= 3 || showAllCursorWorkspaces ? null : React.createElement('button', {
                          type: 'button',
                          className: 'dshRemoteWorkspaceMore',
                          disabled: busy,
                          'aria-controls': cursorWorkspaceListId,
                          'aria-label': t('showAllCursorWorkspaces'),
                          onClick: () => setShowAllCursorWorkspaces(true),
                        }, React.createElement('span', { 'aria-hidden': true }, '…'))),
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
                          : visibleAntigravityWorkspaces.map(workspace => renderWorkspaceRow({
                            backend: 'antigravity',
                            workspaceId: workspace.workspaceId,
                            title: workspace.title,
                            detail: `${workspace.path} · ${workspace.sessionCount}`,
                            selected: workspaceBackend === 'antigravity' && antigravityWorkspaceId === workspace.workspaceId,
                            iconSrc: deepSeekWorkspaceIcon,
                            onSelect: () => {
                              setWorkspaceBackend('antigravity')
                              setAntigravityWorkspaceId(workspace.workspaceId)
                              setPiWorkspaceId(undefined)
                              setOpencodeWorkspaceId(undefined)
                              setClaudeWorkspaceId(undefined)
                              setHermesWorkspaceId(undefined)
                              setKimiWorkspaceId(undefined)
                              setCodexWorkspaceId(undefined)
                              setCursorWorkspaceId(undefined)
                              setPath(workspace.path)
                            },
                            onDoubleClick: () => void openWorkspace({
                              backend: 'antigravity',
                              path: workspace.path,
                              workspaceId: workspace.workspaceId,
                            }),
                          }))),
                        antigravityWorkspaces.length <= 3 || showAllAntigravityWorkspaces ? null : React.createElement('button', {
                          type: 'button',
                          className: 'dshRemoteWorkspaceMore',
                          disabled: busy,
                          'aria-controls': antigravityWorkspaceListId,
                          'aria-label': t('showAllAntigravityWorkspaces'),
                          onClick: () => setShowAllAntigravityWorkspaces(true),
                        }, React.createElement('span', { 'aria-hidden': true }, '…'))),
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
                          : visiblePiWorkspaces.map(workspace => renderWorkspaceRow({
                            backend: 'pi',
                            workspaceId: workspace.workspaceId,
                            title: workspace.title,
                            detail: `${workspace.path} · ${workspace.sessionCount}`,
                            selected: workspaceBackend === 'pi' && piWorkspaceId === workspace.workspaceId,
                            iconSrc: deepSeekWorkspaceIcon,
                            onSelect: () => {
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
                          }))),
                        piWorkspaces.length <= 3 || showAllPiWorkspaces ? null : React.createElement('button', {
                          type: 'button',
                          className: 'dshRemoteWorkspaceMore',
                          disabled: busy,
                          'aria-controls': piWorkspaceListId,
                          'aria-label': t('showAllPiWorkspaces'),
                          onClick: () => setShowAllPiWorkspaces(true),
                        }, React.createElement('span', { 'aria-hidden': true }, '…'))),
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
                          : visibleOpencodeWorkspaces.map(workspace => renderWorkspaceRow({
                            backend: 'opencode',
                            workspaceId: workspace.workspaceId,
                            title: workspace.title,
                            detail: `${workspace.path} · ${workspace.sessionCount}`,
                            selected: workspaceBackend === 'opencode' && opencodeWorkspaceId === workspace.workspaceId,
                            iconSrc: deepSeekWorkspaceIcon,
                            onSelect: () => {
                              setWorkspaceBackend('opencode')
                              setOpencodeWorkspaceId(workspace.workspaceId)
                              setPiWorkspaceId(undefined)
                              setClaudeWorkspaceId(undefined)
                              setHermesWorkspaceId(undefined)
                              setKimiWorkspaceId(undefined)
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
                          }))),
                        opencodeWorkspaces.length <= 3 || showAllOpencodeWorkspaces ? null : React.createElement('button', {
                          type: 'button',
                          className: 'dshRemoteWorkspaceMore',
                          disabled: busy,
                          'aria-controls': opencodeWorkspaceListId,
                          'aria-label': t('showAllOpencodeWorkspaces'),
                          onClick: () => setShowAllOpencodeWorkspaces(true),
                        }, React.createElement('span', { 'aria-hidden': true }, '…'))),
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
                          : visibleHermesWorkspaces.map(workspace => renderWorkspaceRow({
                            backend: 'hermes',
                            workspaceId: workspace.workspaceId,
                            title: workspace.title,
                            detail: `${workspace.path} · ${workspace.sessionCount}`,
                            selected: workspaceBackend === 'hermes' && hermesWorkspaceId === workspace.workspaceId,
                            iconSrc: deepSeekWorkspaceIcon,
                            onSelect: () => {
                              setWorkspaceBackend('hermes')
                              setClaudeWorkspaceId(undefined)
                              setHermesWorkspaceId(workspace.workspaceId)
                              setKimiWorkspaceId(undefined)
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
                          }))),
                        hermesWorkspaces.length <= 3 || showAllHermesWorkspaces ? null : React.createElement('button', {
                          type: 'button',
                          className: 'dshRemoteWorkspaceMore',
                          disabled: busy,
                          'aria-controls': hermesWorkspaceListId,
                          'aria-label': t('showAllHermesWorkspaces'),
                          onClick: () => setShowAllHermesWorkspaces(true),
                        }, React.createElement('span', { 'aria-hidden': true }, '…'))),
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
                          : visibleKimiWorkspaces.map(workspace => renderWorkspaceRow({
                            backend: 'kimi',
                            workspaceId: workspace.workspaceId,
                            title: workspace.title,
                            detail: `${workspace.path} · ${workspace.sessionCount}`,
                            selected: workspaceBackend === 'kimi' && kimiWorkspaceId === workspace.workspaceId,
                            iconSrc: deepSeekWorkspaceIcon,
                            onSelect: () => {
                              setWorkspaceBackend('kimi')
                              setClaudeWorkspaceId(undefined)
                              setHermesWorkspaceId(undefined)
                              setKimiWorkspaceId(workspace.workspaceId)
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
                          }))),
                        kimiWorkspaces.length <= 3 || showAllKimiWorkspaces ? null : React.createElement('button', {
                          type: 'button',
                          className: 'dshRemoteWorkspaceMore',
                          disabled: busy,
                          'aria-controls': kimiWorkspaceListId,
                          'aria-label': t('showAllKimiWorkspaces'),
                          onClick: () => setShowAllKimiWorkspaces(true),
                        }, React.createElement('span', { 'aria-hidden': true }, '…'))),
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
                          : visibleClaudeWorkspaces.map(workspace => renderWorkspaceRow({
                            backend: 'claude',
                            workspaceId: workspace.workspaceId,
                            title: workspace.title,
                            detail: `${workspace.path} · ${workspace.sessionCount}`,
                            selected: workspaceBackend === 'claude' && claudeWorkspaceId === workspace.workspaceId,
                            iconSrc: deepSeekWorkspaceIcon,
                            onSelect: () => {
                              setWorkspaceBackend('claude')
                              setClaudeWorkspaceId(workspace.workspaceId)
                              setHermesWorkspaceId(undefined)
                              setKimiWorkspaceId(undefined)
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
                          }))),
                        claudeWorkspaces.length <= 3 || showAllClaudeWorkspaces ? null : React.createElement('button', {
                          type: 'button',
                          className: 'dshRemoteWorkspaceMore',
                          disabled: busy,
                          'aria-controls': claudeWorkspaceListId,
                          'aria-label': t('showAllClaudeWorkspaces'),
                          onClick: () => setShowAllClaudeWorkspaces(true),
                        }, React.createElement('span', { 'aria-hidden': true }, '…'))),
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
                            : visible.map(workspace => renderWorkspaceRow({
                              backend: customBackend.id,
                              workspaceId: workspace.workspaceId,
                              title: workspace.title,
                              detail: `${workspace.path} · ${workspace.sessionCount}`,
                              selected: workspaceBackend === customBackend.id && selectedCustomId === workspace.workspaceId,
                              iconSrc: deepSeekWorkspaceIcon,
                              onSelect: () => {
                                setWorkspaceBackend(customBackend.id)
                                setCustomAcpWorkspaceIds({ [customBackend.id]: workspace.workspaceId })
                                setClaudeWorkspaceId(undefined)
                                setHermesWorkspaceId(undefined)
                                setKimiWorkspaceId(undefined)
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
                            }))),
                          list.length <= 3 || showAll ? null : React.createElement('button', {
                            type: 'button',
                            className: 'dshRemoteWorkspaceMore',
                            disabled: busy,
                            'aria-controls': listId,
                            onClick: () => setShowAllCustomAcpWorkspaces(prev => ({ ...prev, [customBackend.id]: true })),
                          }, React.createElement('span', { 'aria-hidden': true }, '…')))
                      })),
                      dirtyConfirm === undefined ? null : React.createElement('section', {
                        className: 'dshRemoteWorktreeDirtyCard',
                        role: 'alertdialog',
                        'aria-label': t('worktreeCleanupConfirmTitle'),
                      },
                      React.createElement('div', { className: 'dshRemoteWorktreeDirtyCopy' },
                        React.createElement('strong', null, t('worktreeCleanupConfirmTitle')),
                        React.createElement('small', null, t('worktreeCleanupConfirmBody', {
                          branch: dirtyConfirm.branch,
                          count: String(dirtyConfirm.changedFilesCount),
                        }))),
                      React.createElement('div', { className: 'dshRemoteWorktreeDirtyActions' },
                        React.createElement('button', {
                          type: 'button',
                          disabled: busy || removingWorktreeKey !== undefined,
                          onClick: () => setDirtyConfirm(undefined),
                        }, t('cancelAddWorkspace')),
                        React.createElement('button', {
                          type: 'button',
                          className: 'isDanger',
                          disabled: busy || removingWorktreeKey !== undefined,
                          onClick: () => {
                            if (dirtyConfirm.target.kind === 'workspace') {
                              void removeManagedWorktree(
                                dirtyConfirm.target.backend,
                                dirtyConfirm.target.workspaceId,
                                dirtyConfirm.branch,
                                true,
                              )
                            }
                          },
                        }, t('worktreeForceCleanup')))),
                      !worktreeSupported || addingWorkspace || selectedWorktreeTarget === undefined ? null : React.createElement('section', {
                        className: 'dshRemoteWorktreePanel',
                        'aria-label': t('worktreeToggleLabel'),
                      },
                      React.createElement('div', { className: 'dshRemoteWorktreeToggleRow' },
                        React.createElement('div', { className: 'dshRemoteWorktreeToggleText' },
                          React.createElement('strong', null, t('worktreeToggleLabel')),
                          React.createElement('small', null, t('worktreeToggleHint'))),
                        React.createElement('input', {
                          type: 'checkbox',
                          role: 'switch',
                          className: 'dshRemoteSwitch',
                          disabled: busy,
                          'aria-label': t('worktreeToggleLabel'),
                          checked: useWorktree,
                          onChange: (event: Event) => {
                            const checked = (event.target as HTMLInputElement).checked
                            setUseWorktree(checked)
                            setError(undefined)
                          },
                        })),
                      !useWorktree ? null : React.createElement('div', { className: 'dshRemoteWorktreeConfig' },
                        codexLegacyCwdOnly
                          ? React.createElement('p', { className: 'dshRemoteError', role: 'alert' }, t('worktreeCodexUnsupported'))
                          : worktreeInspecting
                          ? React.createElement('small', null, t('worktreeInspecting'))
                          : worktreeInspect !== undefined && !worktreeInspect.isGitRepo
                            ? React.createElement('p', { className: 'dshRemoteError', role: 'alert' }, worktreeInspectErrorText(worktreeInspect))
                            : React.createElement(React.Fragment, null,
                              React.createElement('div', { className: 'dshRemoteWorktreeModeTabs', role: 'tablist' },
                                (['auto', 'create', 'existing'] as const).map(mode => React.createElement('button', {
                                  type: 'button',
                                  key: mode,
                                  role: 'tab',
                                  'aria-selected': worktreeMode === mode,
                                  className: worktreeMode === mode ? 'isActive' : '',
                                  disabled: busy,
                                  onClick: () => setWorktreeMode(mode),
                                }, t(mode === 'auto' ? 'worktreeModeAuto' : mode === 'create' ? 'worktreeModeCreate' : 'worktreeModeExisting')))),
                              React.createElement('div', { className: 'dshRemoteWorktreeInputs' },
                                worktreeMode !== 'existing' ? React.createElement('label', null,
                                  React.createElement('span', null, t('worktreeBaseBranch')),
                                  React.createElement('select', {
                                    value: worktreeBaseBranch,
                                    disabled: busy,
                                    'aria-label': t('worktreeBaseBranch'),
                                    onChange: (event: Event) => setWorktreeBaseBranch((event.target as HTMLSelectElement).value),
                                  },
                                  worktreeInspect?.currentBranch
                                    ? React.createElement('option', { value: worktreeInspect.currentBranch }, t('worktreeCurrentHead', { branch: worktreeInspect.currentBranch }))
                                    : React.createElement('option', { value: '' }, worktreeInspect?.headShortSha
                                      ? `${t('worktreeCurrentDetachedHead')} (${worktreeInspect.headShortSha})`
                                      : t('worktreeCurrentDetachedHead')),
                                  ...(worktreeInspect?.branches ?? [])
                                    .filter(branch => branch.name !== worktreeInspect?.currentBranch)
                                    .map(branch => React.createElement('option', { key: branch.name, value: branch.name }, branch.name)))) : null,
                                worktreeMode === 'auto' ? null : React.createElement('label', null,
                                  React.createElement('span', null, t('worktreeBranchName')),
                                  worktreeMode === 'existing'
                                    ? React.createElement('select', {
                                      value: worktreeBranch,
                                      disabled: busy,
                                      'aria-label': t('worktreeBranchName'),
                                      onChange: (event: Event) => setWorktreeBranch((event.target as HTMLSelectElement).value),
                                    },
                                    React.createElement('option', { value: '' }, '—'),
                                    ...(worktreeInspect?.branches ?? [])
                                      .filter(branch => !branch.checkedOutInWorktree)
                                      .map(branch => React.createElement('option', { key: branch.name, value: branch.name }, branch.name)))
                                    : React.createElement('input', {
                                      type: 'text',
                                      value: worktreeBranch,
                                      disabled: busy,
                                      placeholder: t('worktreeBranchPlaceholder'),
                                      'aria-label': t('worktreeBranchName'),
                                      onChange: (event: Event) => setWorktreeBranch((event.target as HTMLInputElement).value),
                                    })))))),
                      React.createElement('footer', { className: 'dshRemoteOpenBar' },
                    React.createElement('div', null, React.createElement('span', null, t('currentDirectory')), React.createElement('strong', null, path || '—')),
                    React.createElement('button', {
                      type: 'button',
                      disabled: busy || path.trim() === ''
                        || !addingWorkspace && workspaceBackend === 'codex' && codexWorkspaceId === undefined
                        || !addingWorkspace && workspaceBackend === 'cursor' && cursorWorkspaceId === undefined && path === ''
                        || !addingWorkspace && workspaceBackend === 'antigravity' && antigravityWorkspaceId === undefined && path === ''
                        || !addingWorkspace && workspaceBackend === 'pi' && piWorkspaceId === undefined && path === ''
                        || !addingWorkspace && workspaceBackend === 'opencode' && opencodeWorkspaceId === undefined && path === ''
                        || !addingWorkspace && workspaceBackend === 'claude' && claudeWorkspaceId === undefined && path === ''
                        || !addingWorkspace && workspaceBackend === 'hermes' && hermesWorkspaceId === undefined && path === ''
                        || !addingWorkspace && workspaceBackend === 'kimi' && kimiWorkspaceId === undefined && path === ''
                        || (worktreeSupported && useWorktree && (
                          codexLegacyCwdOnly
                          || worktreeInspecting
                          || !worktreeInspect?.isGitRepo
                          || (worktreeMode !== 'auto' && worktreeBranch.trim() === '')
                        )),
                      onClick: () => void (worktreeSupported && useWorktree ? createAndOpenWorktree() : openWorkspace()),
                    }, t(busy
                      ? (worktreeSupported && useWorktree ? 'worktreeCreating' : 'openingWorkspace')
                      : addingWorkspace
                        ? 'confirmAddWorkspace'
                        : (worktreeSupported && useWorktree ? 'worktreeCreateAndOpen' : 'openWorkspace')))))),
          notice === undefined ? null : React.createElement('p', { className: 'dshRemoteNotice', role: 'status' }, notice),
              error === undefined || (serverUnavailable && error === t('serverUnavailableError')) ? null : React.createElement('p', { className: 'dshRemoteError', role: 'alert' }, error))))))
  }

  return RemoteWorkspaceAction
}
