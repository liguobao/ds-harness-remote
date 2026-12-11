import { useAccountVerification } from './account-verification.js'
import { mountAccountEntry } from './account-entry.js'
import { watchFooterLane, type FooterForm } from './footer-lane.js'
import { useOAuthQrFlow } from './oauth-qr.js'
import { createHostPairingPanel } from './pairing.js'
import { createServerNotice } from './server-notice.js'
import { renderBodyPortal } from './portal.js'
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
  OAuthProvider,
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

type BuiltinAcpBackendId = 'cursor' | 'antigravity' | 'pi' | 'opencode' | 'hermes' | 'kimi' | 'claude'

const BUILTIN_ACP_BACKENDS: readonly {
  readonly id: BuiltinAcpBackendId
  readonly headingKey: string
  readonly addKey: string
  readonly emptyKey: string
  readonly showAllKey: string
}[] = [
  { id: 'cursor', headingKey: 'cursorVirtualWorkspace', addKey: 'addCursorWorkspace', emptyKey: 'noCursorWorkspaces', showAllKey: 'showAllCursorWorkspaces' },
  { id: 'antigravity', headingKey: 'antigravityVirtualWorkspace', addKey: 'addAntigravityWorkspace', emptyKey: 'noAntigravityWorkspaces', showAllKey: 'showAllAntigravityWorkspaces' },
  { id: 'pi', headingKey: 'piVirtualWorkspace', addKey: 'addPiWorkspace', emptyKey: 'noPiWorkspaces', showAllKey: 'showAllPiWorkspaces' },
  { id: 'opencode', headingKey: 'opencodeVirtualWorkspace', addKey: 'addOpencodeWorkspace', emptyKey: 'noOpencodeWorkspaces', showAllKey: 'showAllOpencodeWorkspaces' },
  { id: 'hermes', headingKey: 'hermesVirtualWorkspace', addKey: 'addHermesWorkspace', emptyKey: 'noHermesWorkspaces', showAllKey: 'showAllHermesWorkspaces' },
  { id: 'kimi', headingKey: 'kimiVirtualWorkspace', addKey: 'addKimiWorkspace', emptyKey: 'noKimiWorkspaces', showAllKey: 'showAllKimiWorkspaces' },
  { id: 'claude', headingKey: 'claudeVirtualWorkspace', addKey: 'addClaudeWorkspace', emptyKey: 'noClaudeWorkspaces', showAllKey: 'showAllClaudeWorkspaces' },
]

const BUILTIN_ACP_BACKEND_SET = new Set<string>(BUILTIN_ACP_BACKENDS.map(b => b.id))
const BUILTIN_WORKSPACE_ID_SET = new Set<string>(['harness', 'codex', ...BUILTIN_ACP_BACKEND_SET])
const BUILTIN_ACP_ADD_KEY: Record<string, string> = Object.fromEntries(BUILTIN_ACP_BACKENDS.map(b => [b.id, b.addKey]))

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
    const [virtualWorkspaces, setVirtualWorkspaces] = React.useState<Record<string, (CodexWorkspaceView | CursorWorkspaceView)[]>>({})
    const [workspaceBackend, setWorkspaceBackend] = React.useState<string>('harness')
    const [selectedVirtualWorkspaceIds, setSelectedVirtualWorkspaceIds] = React.useState<Record<string, string | undefined>>({})
    const [directory, setDirectory] = React.useState<RemoteDirectoryListing | undefined>(undefined)
    const [path, setPath] = React.useState('')
    const [previewPath, setPreviewPath] = React.useState<string | undefined>(undefined)
    const [addingWorkspace, setAddingWorkspace] = React.useState(false)
    const [showAllWorkspaces, setShowAllWorkspaces] = React.useState(false)
    const [showAllVirtualWorkspaces, setShowAllVirtualWorkspaces] = React.useState<Record<string, boolean>>({})
    const [devicesOpen, setDevicesOpen] = React.useState(false)
    const [upgradePhase, setUpgradePhase] = React.useState<'idle' | 'running' | 'verifying' | 'started' | 'failed' | 'unknown'>('idle')
    const [upgradeError, setUpgradeError] = React.useState<string | undefined>(undefined)
    const workspaceListId = 'dsh-remote-workspace-list'
    const resetHostWorkspaceView = (): void => {
      setSelectedHost(undefined)
      setWorkspaces([])
      setVirtualWorkspaces({})
      setShowAllWorkspaces(false)
      setShowAllVirtualWorkspaces({})
      setWorkspaceBackend('harness')
      setSelectedVirtualWorkspaceIds({})
      setPath('')
      setAddingWorkspace(false)
      setDirectory(undefined)
    }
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
    const [hostEmail, setHostEmail] = React.useState('')
    const [hostPassword, setHostPassword] = React.useState('')
    const [hostRegistrationCode, setHostRegistrationCode] = React.useState('')
    const [progress, setProgress] = React.useState<RemoteConnectionProgress | undefined>(undefined)
    const progressRun = React.useRef(0)
    const pageRef = React.useRef<HTMLElement | null>(null)
    const [notice, setNotice] = React.useState<string | undefined>(undefined)
    const [error, setError] = React.useState<string | undefined>(undefined)
    const [sidebarEntry, setSidebarEntry] = React.useState<SidebarEntryStyle>(() => props.sidebarEntry.read())
    const qrFlow = useOAuthQrFlow(React, {
      active: open && needsAuthorization === true,
      paused: savingServer || serverDirty,
      serverUrl: status?.serverUrl,
      preferredQrProvider: props.preferredQrProvider,
      control: props.control,
      onBusyChange: setBusy,
      clearError: () => setError(undefined),
      onError: reason => setError(messageOf(reason, t)),
      onComplete: async isStillActive => {
        setBusy(true)
        const [statusResult, devicesResult] = await Promise.allSettled([
          props.control<RemoteStatus>('status'),
          props.control<RemoteDevice[]>('devices'),
        ])
        if (isStillActive()) {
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
          // Flip authorization only after the completion reads. Flipping it
          // synchronously deactivates the QR polling effect and discards them.
          setNeedsAuthorization(false)
        }
      },
    })
    const {
      loginMethod, oauthProviders, orderedQrProviders, selectedProvider, providersLoading, providersFailed,
      pairingAvailable, passwordVisible, qrSession, qrImage, qrExpired, qrFailed, selectLoginMethod,
    } = qrFlow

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
        qrFlow.invalidateRuns()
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
    }, [status?.serverUrl])

    React.useEffect(() => {
      const remoteActive = status?.mode === 'remote'
      document.documentElement.classList.toggle('dshRemoteTargetActive', remoteActive)
      return () => {
        if (remoteActive) document.documentElement.classList.remove('dshRemoteTargetActive')
      }
    }, [status?.mode])

    const scanLabel = t('scanWithProvider', { provider: selectedProvider?.displayName ?? '' })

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
      setVirtualWorkspaces({})
      setShowAllWorkspaces(false)
      setShowAllVirtualWorkspaces({})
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
            const builtinVirtualIds = ['codex', ...BUILTIN_ACP_BACKENDS.map(b => b.id)]
            const [builtinEntries, nextStatus] = await Promise.all([
              Promise.all(builtinVirtualIds.map(async id => [
                id,
                await props.control<(CodexWorkspaceView | CursorWorkspaceView)[]>(`${id}.workspaces.list`, { targetDeviceId: host.deviceId }).catch(() => []),
              ] as const)),
              props.control<RemoteStatus>('status').catch(() => undefined),
            ])
            const customTypes = (nextStatus?.remoteFeatures?.workspaceTypes ?? []).filter(w => w.available && !BUILTIN_WORKSPACE_ID_SET.has(w.id))
            const nextCustomEntries = await Promise.all(customTypes.map(async wt => {
              const items = await props.control<CursorWorkspaceView[]>('acp.workspaces.list', { targetDeviceId: host.deviceId, backend: wt.id }).catch(() => [])
              return [wt.id, items] as const
            }))
            if (nextStatus !== undefined) setStatus(nextStatus)
            return {
              workspaces: nextWorkspaces,
              virtualWorkspaces: Object.fromEntries([...builtinEntries, ...nextCustomEntries]),
              status: nextStatus,
            }
          },
          result => connectedProgress(result.status),
        )
        setWorkspaces(result.workspaces)
        setVirtualWorkspaces(result.virtualWorkspaces)
        setWorkspaceBackend('harness')
        setSelectedVirtualWorkspaceIds({})
        setSelectedHost(host)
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
        setSelectedVirtualWorkspaceIds({})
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
      setSelectedVirtualWorkspaceIds({})
      setShowAllWorkspaces(false)
      setShowAllVirtualWorkspaces({})
      setDirectory(undefined)
      setPath('')
      void browseDirectory()
    }

    const cancelAddingWorkspace = (): void => {
      setAddingWorkspace(false)
      setWorkspaceBackend('harness')
      setSelectedVirtualWorkspaceIds({})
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
          resetHostWorkspaceView()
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
          resetHostWorkspaceView()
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
              resetHostWorkspaceView()
            } else {
              setSelectedHost(nextSelectedHost)
              void props.control<RemoteWorkspaceView[]>('workspaces.list', { targetDeviceId: nextSelectedHost.deviceId })
                .then(w => setWorkspaces(w)).catch(() => undefined)
              for (const id of ['codex', ...BUILTIN_ACP_BACKENDS.map(b => b.id)]) {
                void props.control<(CodexWorkspaceView | CursorWorkspaceView)[]>(`${id}.workspaces.list`, { targetDeviceId: nextSelectedHost.deviceId })
                  .then(w => setVirtualWorkspaces(prev => ({ ...prev, [id]: w }))).catch(() => undefined)
              }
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
            resetHostWorkspaceView()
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
      setShowAllVirtualWorkspaces({})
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
      resetHostWorkspaceView()
      setError(undefined)
    }

    const resetLoginFlow = (): void => {
      qrFlow.resetFlow()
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
        qrFlow.reloadProviders()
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
      qrFlow.invalidateRuns()
      progressRun.current += 1
      setBusy(true)
      setError(undefined)
      try {
        await props.control('settings.logout')
        setDevices([])
        setConnectingHost(undefined)
        resetHostWorkspaceView()
        setPassword('')
        setProgress(undefined)
        setNeedsAuthorization(true)
        qrFlow.invalidateRuns()
        setStatus(await props.control<RemoteStatus>('status'))
      } catch (reason) {
        setError(messageOf(reason, t))
      } finally {
        setBusy(false)
      }
    }

    const openWorkspace = async (selection?:
      | { backend: string; path: string; workspaceId?: string }): Promise<void> => {
      const targetBackend = selection?.backend ?? workspaceBackend
      const targetPath = (selection?.path ?? path).trim()
      const targetWorkspaceId = selection === undefined
        ? selectedVirtualWorkspaceIds[targetBackend]
        : selection.workspaceId
      const createWorkspace = selection === undefined && addingWorkspace
      if (selectedHost === undefined
        || targetPath === ''
        || !createWorkspace && targetBackend === 'codex' && targetWorkspaceId === undefined) return
      setBusy(true)
      setError(undefined)
      try {
        const nextStatus = await (targetBackend === 'harness'
          ? props.control<RemoteStatus>('workspace.open', {
            targetDeviceId: selectedHost.deviceId,
            path: targetPath,
          })
          : targetBackend === 'codex'
            ? createWorkspace
              ? props.control<RemoteStatus>('codex.workspace.create', {
                targetDeviceId: selectedHost.deviceId,
                path: targetPath,
              })
              : props.control<RemoteStatus>('codex.workspace.open', {
                targetDeviceId: selectedHost.deviceId,
                workspaceId: targetWorkspaceId,
              })
            : BUILTIN_ACP_BACKEND_SET.has(targetBackend)
              ? createWorkspace || targetWorkspaceId === undefined
                ? props.control<RemoteStatus>(`${targetBackend}.workspace.create`, { targetDeviceId: selectedHost.deviceId, path: targetPath })
                : props.control<RemoteStatus>(`${targetBackend}.workspace.open`, { targetDeviceId: selectedHost.deviceId, workspaceId: targetWorkspaceId })
              : createWorkspace || targetWorkspaceId === undefined
                ? props.control<RemoteStatus>('acp.workspace.create', { targetDeviceId: selectedHost.deviceId, backend: targetBackend, path: targetPath })
                : props.control<RemoteStatus>('acp.workspace.open', { targetDeviceId: selectedHost.deviceId, backend: targetBackend, workspaceId: targetWorkspaceId }))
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
    const visibleWorkspaces = showAllWorkspaces ? workspaces : workspaces.slice(0, 3)
    // Runtime features already validate both negotiated capabilities and
    // workspace readiness, including the existing CodeX legacy fallback.
    const codexAvailable = status?.remoteFeatures?.codex === true
    const customAcpBackends = (status?.remoteFeatures?.workspaceTypes ?? [])
      .filter(wt => wt.available && !BUILTIN_WORKSPACE_ID_SET.has(wt.id))
    const addWorkspacePlusIcon = React.createElement('svg', {
      className: 'dshRemoteAddWorkspaceIcon', viewBox: '0 0 16 16', 'aria-hidden': true, focusable: false,
    }, React.createElement('path', { d: 'M8 3v10M3 8h10', fill: 'none', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round' }))
    const renderVirtualWorkspaceGroup = (spec: {
      id: string
      heading: string
      addLabel: string
      emptyLabel: string
      showAllLabel?: string
      iconSrc?: string
      iconClassName?: string
    }): unknown => {
      const list = virtualWorkspaces[spec.id] ?? []
      const showAll = showAllVirtualWorkspaces[spec.id] === true
      const visible = showAll ? list : list.slice(0, 3)
      const selectedId = selectedVirtualWorkspaceIds[spec.id]
      const headingId = `dsh-remote-${spec.id}-workspace-heading`
      const listId = `dsh-remote-${spec.id}-workspace-list`
      return React.createElement('section', { key: spec.id, className: 'dshRemoteCodexWorkspaceGroup' },
        React.createElement('div', { id: headingId, className: 'dshRemoteWorkspaceSourceHeading' },
          React.createElement('span', { className: 'dshRemoteWorkspaceSourceText' }, React.createElement('strong', null, spec.heading)),
          React.createElement('button', {
            type: 'button',
            className: 'dshRemoteAddWorkspace',
            disabled: busy,
            title: spec.addLabel,
            'aria-label': spec.addLabel,
            onClick: () => startAddingWorkspace(spec.id),
          }, addWorkspacePlusIcon)),
        React.createElement('div', {
          id: listId,
          className: 'dshRemoteDirectoryList dshRemoteCodexWorkspaceList',
          'aria-labelledby': headingId,
        }, visible.length === 0
          ? React.createElement('p', null, spec.emptyLabel)
          : visible.map(workspace => React.createElement('button', {
            type: 'button',
            key: workspace.workspaceId,
            disabled: busy,
            className: workspaceBackend === spec.id && selectedId === workspace.workspaceId ? 'isSelected' : '',
            'aria-pressed': workspaceBackend === spec.id && selectedId === workspace.workspaceId,
            onClick: () => {
              setWorkspaceBackend(spec.id)
              setSelectedVirtualWorkspaceIds({ [spec.id]: workspace.workspaceId })
              setPath(workspace.path)
            },
            onDoubleClick: () => void openWorkspace({
              backend: spec.id,
              path: workspace.path,
              workspaceId: workspace.workspaceId,
            }),
          }, React.createElement('img', {
            className: spec.iconClassName ?? 'dshRemoteWorkspaceIcon',
            src: spec.iconSrc ?? deepSeekWorkspaceIcon,
            alt: '',
            'aria-hidden': true,
          }),
            React.createElement('span', null, workspace.title),
            React.createElement('small', null, `${workspace.path} · ${workspace.sessionCount}`)))),
        list.length <= 3 || showAll ? null : React.createElement('button', {
          type: 'button',
          className: 'dshRemoteWorkspaceMore',
          disabled: busy,
          'aria-controls': listId,
          ...(spec.showAllLabel === undefined ? {} : { 'aria-label': spec.showAllLabel }),
          onClick: () => setShowAllVirtualWorkspaces(prev => ({ ...prev, [spec.id]: true })),
        }, React.createElement('span', { 'aria-hidden': true }, '…')))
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
                  onClick: qrFlow.reloadProviders,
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
                          onClick: qrFlow.retryQr,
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
                      type: 'button', disabled: busy, onClick: qrFlow.refreshExpiredQr,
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
                  'aria-busy': refreshingHosts || connectingHost !== undefined,
                }, listedHosts.length === 0
                  ? (error !== undefined ? null : React.createElement('p', null, t(status?.host?.pairingHostOnly ? 'pairingHostOnlyDetail' : 'noRemoteHosts')))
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
                        : workspaceBackend === 'harness'
                          ? t('addRemoteWorkspace')
                          : BUILTIN_ACP_ADD_KEY[workspaceBackend] !== undefined
                            ? t(BUILTIN_ACP_ADD_KEY[workspaceBackend] as Parameters<Translate>[0])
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
                      }, addWorkspacePlusIcon)),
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
                          : visibleWorkspaces.map(workspace => React.createElement('button', {
                            type: 'button', key: workspace.workspaceId, disabled: busy,
                            className: workspaceBackend === 'harness' && path === workspace.path ? 'isSelected' : '',
                            'aria-pressed': workspaceBackend === 'harness' && path === workspace.path,
                            onClick: () => { setWorkspaceBackend('harness'); setSelectedVirtualWorkspaceIds({}); setPath(workspace.path) },
                            onDoubleClick: () => void openWorkspace({ backend: 'harness', path: workspace.path }),
                          }, React.createElement('img', { className: 'dshRemoteWorkspaceIcon', src: deepSeekWorkspaceIcon, alt: '', 'aria-hidden': true }),
                            React.createElement('span', null, workspace.title), React.createElement('small', null, workspace.path))),
                          workspaces.length <= 3 || showAllWorkspaces ? null : React.createElement('button', {
                            type: 'button',
                            className: 'dshRemoteWorkspaceMore',
                            disabled: busy,
                            'aria-controls': workspaceListId,
                            'aria-label': t('showAllWorkspaces'),
                            onClick: () => setShowAllWorkspaces(true),
                          }, React.createElement('span', { 'aria-hidden': true }, '…')))),
                      !codexAvailable ? null : renderVirtualWorkspaceGroup({
                        id: 'codex',
                        heading: t('codexVirtualWorkspace'),
                        addLabel: t('addCodexWorkspace'),
                        emptyLabel: t('noCodexWorkspaces'),
                        showAllLabel: t('showAllCodexWorkspaces'),
                        iconSrc: gptWorkspaceIcon,
                        iconClassName: 'dshRemoteWorkspaceIcon isGpt',
                      }),
                      ...BUILTIN_ACP_BACKENDS.map(spec => status?.remoteFeatures?.[spec.id] !== true ? null : renderVirtualWorkspaceGroup({
                        id: spec.id,
                        heading: t(spec.headingKey as Parameters<Translate>[0]),
                        addLabel: t(spec.addKey as Parameters<Translate>[0]),
                        emptyLabel: t(spec.emptyKey as Parameters<Translate>[0]),
                        showAllLabel: t(spec.showAllKey as Parameters<Translate>[0]),
                      })),
                      ...customAcpBackends.map(customBackend => renderVirtualWorkspaceGroup({
                        id: customBackend.id,
                        heading: t('customAcpWorkspaces', { name: customBackend.name }),
                        addLabel: t('addCustomAcpWorkspace', { name: customBackend.name }),
                        emptyLabel: t('noCustomAcpWorkspaces', { name: customBackend.name }),
                      }))),
                      React.createElement('footer', { className: 'dshRemoteOpenBar' },
                    React.createElement('div', null, React.createElement('span', null, t('currentDirectory')), React.createElement('strong', null, path || '—')),
                    React.createElement('button', {
                      type: 'button',
                      disabled: busy || path.trim() === ''
                        || !addingWorkspace && workspaceBackend === 'codex' && selectedVirtualWorkspaceIds.codex === undefined,
                      onClick: () => void openWorkspace(),
                    }, t(busy ? 'openingWorkspace' : addingWorkspace ? 'confirmAddWorkspace' : 'openWorkspace')))))),
          notice === undefined ? null : React.createElement('p', { className: 'dshRemoteNotice', role: 'status' }, notice),
              error === undefined || (serverUnavailable && error === t('serverUnavailableError')) ? null : React.createElement('p', { className: 'dshRemoteError', role: 'alert' }, error))))))
  }

  return RemoteWorkspaceAction
}
