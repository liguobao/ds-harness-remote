import { isAgentShareStream } from '../plugin-stream-policy.js'
import { createHiveRoomList } from './hive-settings.js'
import { useAccountVerification } from './account-verification.js'
import { ControlRouteUnavailableError, isNonRetryableControlError } from './control-result.js'
import { createHostPairingPanel } from './pairing.js'
import { handleLoginTabKeyDown, loginLoading, loginQr, orderedQrProviders, qrLoginTabs } from './login.js'
import { createServerNotice } from './server-notice.js'
// the settings section lives in its own module.
// Add the dedicated model-sharing settings section.
import { createModelSharingSection } from './model-sharing.js'
import QRCode from 'qrcode'
import type { LocalizedMessage, Translate } from '../client-locale.js'
import type { OAuthProviderInfo } from '../server-api.js'
import type { RemoteRpcPlugin } from '../remote-rpc-plugins.js'
import { BOT_ENDPOINT } from '../plugin-http-policy.js'
import { MAX_ADDITIONAL_REMOTE_RPC_ENDPOINTS } from '../remote-rpc-limits.js'
import { DEFAULT_SIDEBAR_ENTRY, type SidebarEntryStyle } from '../sidebar-entry.js'
import type { StatusFeed } from '../status-stream.js'
import {
  connectionErrorMessage,
  connectionStatusClass,
  connectionStatusLabel,
  formatLocalTime,
  displayRemoteAccount,
  isForeignLegacyStorageConflict,
  messageOf,
  startupErrorMessage,
} from './presentation.js'
import type {
  ClientReact,
  PortalRenderer,
  LoginMethod,
  OAuthProvider,
  OAuthQrPollResult,
  OAuthQrSession,
  PluginAssociation,
  PluginLogFilter,
  PluginLogView,
  PluginConfigureResult,
  PluginSettingsView,
  RemoteStatus,
  RemoteToolsPreference,
  SidebarEntryPreference,
  TaskNotificationsPreference,
} from './types.js'

type SettingsLoginMethod = LoginMethod | 'device_pairing'

const ACP_CHECK_MIN_VISIBLE_MS = 750
const acpCheckStatuses = {
  checking: { cls: 'isChecking', label: 'checkingAcp' },
  passed: { cls: 'isPassed', label: 'acpCheckPassed' },
  failed: { cls: 'isFailed', label: 'acpCheckFailed' },
} as const
type AcpCheckState = keyof typeof acpCheckStatuses

const sidebarEntryChoices: ReadonlyArray<{ value: SidebarEntryStyle; label: 'sidebarEntryStandard' | 'sidebarEntryCompact' }> = [
  { value: 'standard', label: 'sidebarEntryStandard' },
  { value: 'compact', label: 'sidebarEntryCompact' },
]

const BUILTIN_AGENT_BACKENDS: Record<string, { name: string; implementation: string }> = {
  codex: { name: 'CodeX', implementation: 'Codex CLI (codex app-server)' },
  cursor: { name: 'Cursor', implementation: 'Cursor CLI (agent acp)' },
  antigravity: { name: 'AGY', implementation: 'Antigravity CLI (agy)' },
  claude: { name: 'Claude', implementation: 'Claude Code (claude-agent-acp)' },
  pi: { name: 'Pi', implementation: 'Pi Coding Agent (pi-acp)' },
  opencode: { name: 'OpenCode', implementation: 'OpenCode CLI (opencode acp)' },
  hermes: { name: 'Hermes', implementation: 'Hermes Agent (hermes acp)' },
  kimi: { name: 'Kimi', implementation: 'Kimi Code CLI (kimi acp)' },
  copilot: { name: 'Copilot', implementation: 'GitHub Copilot CLI (copilot --acp)' },
}

const BUILTIN_ACP_SCAN_ONLY = new Set(['cursor', 'antigravity', 'hermes'])

export function createRemotePluginOptions(React: ClientReact, portal?: PortalRenderer) {
  const HiveRoomList = createHiveRoomList(React)
  const ServerNotice = createServerNotice(React)
  const HostPairingPanel = createHostPairingPanel(React)
  // section component, built once per options factory.
  // 独立配置区块，沿用 ACP 卡片的视觉样式。
  const ModelSharingSection = createModelSharingSection(React, portal)
  function RemotePluginOptions(props: {
    control: <T>(endpoint: string, payload?: unknown) => Promise<T>
    statusFeed: StatusFeed<RemoteStatus>
    onSignIn?: () => void
    preferredQrProvider?: string
    sidebarEntry?: SidebarEntryPreference
    remoteTools?: RemoteToolsPreference
    taskNotifications?: TaskNotificationsPreference
    t: Translate
    view?: 'summary' | 'page'
  }): unknown {
    const { t } = props
    const subscribeStatus = typeof props.statusFeed?.subscribe === 'function'
      ? props.statusFeed.subscribe
      : () => () => {}
    const getStatusSnapshot = typeof props.statusFeed?.getSnapshot === 'function'
      ? props.statusFeed.getSnapshot
      : () => undefined
    const modeStatus = React.useSyncExternalStore(
      subscribeStatus, getStatusSnapshot, getStatusSnapshot,
    )
    const [open, setOpen] = React.useState(props.view === 'page')
    const [serverUrl, setServerUrl] = React.useState('')
    const [savingServer, setSavingServer] = React.useState(false)
    const [editingServer, setEditingServer] = React.useState(false)
    const serverDraftEdited = React.useRef(false)
    const [remoteToolsBusy, setRemoteToolsBusy] = React.useState(false)
    const [remoteToolsEnabled, setRemoteToolsEnabled] = React.useState(() => props.remoteTools?.read?.() ?? true)
    const [remoteRpcAllowlist, setRemoteRpcAllowlist] = React.useState<string[]>([])
    const [remoteRpcAllowlistDraft, setRemoteRpcAllowlistDraft] = React.useState('')
    const [remoteRpcAllowlistBusy, setRemoteRpcAllowlistBusy] = React.useState(false)
    const [rpcError, setRpcError] = React.useState<string | undefined>(undefined)
    const remoteRpcAllowlistDraftEdited = React.useRef(false)
    const [associations, setAssociations] = React.useState<Partial<Record<'host' | 'client', PluginAssociation>>>({})
    const [loaded, setLoaded] = React.useState(false)
    const [writable, setWritable] = React.useState(false)
    const [busy, setBusy] = React.useState(false)
    const [terminalEnabled, setTerminalEnabled] = React.useState(false)
    const [debugBusy, setDebugBusy] = React.useState(false)
    const [debugLogging, setDebugLogging] = React.useState(false)
    const [logsOpen, setLogsOpen] = React.useState(false)
    const [logsFilter, setLogsFilter] = React.useState<PluginLogFilter>('all')
    const [logsLoading, setLogsLoading] = React.useState(false)
    const [logsClearing, setLogsClearing] = React.useState(false)
    const [logsSnapshot, setLogsSnapshot] = React.useState<PluginLogView | undefined>(undefined)
    const [logsError, setLogsError] = React.useState<string | undefined>(undefined)
    const [logsCopyState, setLogsCopyState] = React.useState<'idle' | 'copied' | 'failed'>('idle')
    const logsRequestRun = React.useRef(0)
    const logsCopyTimer = React.useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
    const logsViewportRef = React.useRef<{ scrollTop: number; scrollHeight: number } | null>(null)
    const [resetBusy, setResetBusy] = React.useState(false)
    const [retryStartupBusy, setRetryStartupBusy] = React.useState(false)
    const [terminalBusy, setTerminalBusy] = React.useState(false)
    const [hiveOpen, setHiveOpen] = React.useState(false)
    const [hiveBusy, setHiveBusy] = React.useState(false)
    const [sidebarEntry, setSidebarEntry] = React.useState<SidebarEntryStyle>(() => props.sidebarEntry?.read?.() ?? DEFAULT_SIDEBAR_ENTRY)
    const [updatesBusy, setUpdatesBusy] = React.useState(false)
    const [checkFailed, setCheckFailed] = React.useState(false)
    const [taskNotifications, setTaskNotifications] = React.useState(() => props.taskNotifications?.read?.() ?? true)
    const [taskNotificationsBusy, setTaskNotificationsBusy] = React.useState(false)
    const [sidebarEntryBusy, setSidebarEntryBusy] = React.useState(false)
    const [acpBackends, setAcpBackends] = React.useState<Array<{ id: string; enabled: boolean }>>([])
    const [acpAvailability, setAcpAvailability] = React.useState<Record<string, boolean>>({})
    const [acpDiagnostics, setAcpDiagnostics] = React.useState<PluginSettingsView['acpDiagnostics']>({})
    const [acpChecks, setAcpChecks] = React.useState<Record<string, AcpCheckState | undefined>>({})
    const acpCheckTimers = React.useRef(new Map<string, ReturnType<typeof setTimeout>>())
    const [acpInstalling, setAcpInstalling] = React.useState<Record<string, boolean>>({})
    const [newAcpId, setNewAcpId] = React.useState('')
    const [newAcpCommand, setNewAcpCommand] = React.useState('')
    const [newAcpArgs, setNewAcpArgs] = React.useState('acp')
    const [addingAcp, setAddingAcp] = React.useState(false)
    const [addAcpFormOpen, setAddAcpFormOpen] = React.useState(false)
    const [reconnectBusy, setReconnectBusy] = React.useState(false)
    const [hostStatus, setHostStatus] = React.useState<RemoteStatus['host'] | undefined>(undefined)
    const [hostName, setHostName] = React.useState('')
    const [hostDeviceId, setHostDeviceId] = React.useState('')
    const [notice, setNotice] = React.useState<LocalizedMessage | undefined>(undefined)
    const [failure, setError] = React.useState<string | ControlRouteUnavailableError | undefined>(undefined)
    const error = failure instanceof ControlRouteUnavailableError ? t('remoteControlUnavailable') : failure
    const reportError = (reason: unknown): void => {
      setError(reason instanceof ControlRouteUnavailableError ? reason : messageOf(reason, t))
    }
    const [settingsView, setSettingsView] = React.useState<PluginSettingsView | undefined>(undefined)

    // Inline Sign-In state (folds/unfolds inside the settings card without modal dialog)
    const [signInOpen, setSignInOpen] = React.useState(false)
    const [loginEmail, setLoginEmail] = React.useState('')
    const [loginPassword, setLoginPassword] = React.useState('')
    const [loginMethod, setLoginMethod] = React.useState<SettingsLoginMethod>('password')
    const [oauthProviders, setOAuthProviders] = React.useState<OAuthProviderInfo[]>([])
    const [providersLoading, setProvidersLoading] = React.useState(false)
    const [providersFailed, setProvidersFailed] = React.useState(false)
    const [pairingServerUrl, setPairingServerUrl] = React.useState<string | undefined>(undefined)
    const [qrSession, setQrSession] = React.useState<OAuthQrSession | undefined>(undefined)
    const [qrImage, setQrImage] = React.useState<string | undefined>(undefined)
    const [qrExpired, setQrExpired] = React.useState(false)
    const [qrFailed, setQrFailed] = React.useState(false)
    const [qrBusy, setQrBusy] = React.useState(false)
    const [qrCompleted, setQrCompleted] = React.useState(false)
    const [completionFailed, setCompletionFailed] = React.useState(false)
    const [providerReload, setProviderReload] = React.useState(0)
    const [completionReload, setCompletionReload] = React.useState(0)
    const qrFlowRun = React.useRef(0)
    const providerRequestRun = React.useRef(0)
    const loginMethodManuallySelected = React.useRef(false)

    const associationReadRun = React.useRef(0)
    const association = associations.client ?? associations.host
    React.useEffect(() => { if (association !== undefined) setSignInOpen(false) }, [association])
    const savedServerUrl = settingsView?.config.serverUrl
    const pairingAvailable = pairingServerUrl !== undefined && pairingServerUrl === savedServerUrl
    const serverDirty = savedServerUrl === undefined || serverUrl.trim() !== savedServerUrl
    React.useEffect(() => {
      setPairingServerUrl(undefined)
      setLoginMethod(current => current === 'device_pairing' ? 'password' : current)
    }, [savedServerUrl])

    const applyAssociations = (view: PluginSettingsView): void => {
      setAssociations(view.associations ?? (view.association === undefined ? {} : { host: view.association }))
    }

    const applyView = (view: PluginSettingsView, updateAssociations = true): void => {
      setError(current => current instanceof ControlRouteUnavailableError ? undefined : current)
      setSettingsView(view)
      if (!serverDraftEdited.current) setServerUrl(view.config.serverUrl ?? 'https://dsh.r2049.cn')
      setTerminalEnabled(view.config.terminal?.enabled ?? true)
      setDebugLogging(view.config.logLevel === 'debug')
      const nextRemoteToolsEnabled = view.config.remoteTools?.enabled !== false
      setRemoteToolsEnabled(nextRemoteToolsEnabled)
      props.remoteTools?.publish(nextRemoteToolsEnabled)
      const nextRemoteRpcAllowlist = view.config.remoteRpcAllowlist ?? []
      setRemoteRpcAllowlist(nextRemoteRpcAllowlist)
      if (!remoteRpcAllowlistDraftEdited.current) setRemoteRpcAllowlistDraft(nextRemoteRpcAllowlist.join('\n'))
      const nextSidebarEntry = view.config.sidebar?.entry ?? DEFAULT_SIDEBAR_ENTRY
      setSidebarEntry(nextSidebarEntry)
      props.sidebarEntry?.publish(nextSidebarEntry)
      const nextTaskNotifications = view.config.notifications?.enabled !== false
      setTaskNotifications(nextTaskNotifications)
      props.taskNotifications?.publish(nextTaskNotifications)
      setAcpBackends((view.config.acp?.backends ?? []).map(item => ({ id: item.id, enabled: item.enabled !== false })))
      setAcpAvailability(view.acpAvailability ?? {})
      setAcpDiagnostics(view.acpDiagnostics ?? {})
      if (updateAssociations) applyAssociations(view)
      setWritable(view.writable)
      setLoaded(true)
    }

    // SSE can report an online Host before the settings RPC route is registered.
    // Confirm recovery with a read, even if no further status change arrives.
    React.useEffect(() => {
      if (!(failure instanceof ControlRouteUnavailableError)) return
      let active = true
      let delay = 1_000
      const scheduleRetry = () => setTimeout(() => { void retry() }, delay)
      let timer = scheduleRetry()
      async function retry(): Promise<void> {
        const run = associationReadRun.current
        try {
          const view = await props.control<PluginSettingsView>('settings.get')
          if (active && run === associationReadRun.current) applyView(view)
          else if (active) timer = scheduleRetry()
        } catch (reason) {
          if (!active) return
          if (!(reason instanceof ControlRouteUnavailableError)) {
            setError(current => current === failure ? messageOf(reason, t) : current)
            return
          }
          delay = Math.min(delay * 2, 30_000)
          timer = scheduleRetry()
        }
      }
      return () => { active = false; clearTimeout(timer) }
    }, [failure, props.control])

    const load = async (): Promise<void> => {
      const run = ++associationReadRun.current
      const [view, status] = await Promise.all([
        props.control<PluginSettingsView>('settings.get'),
        props.control<RemoteStatus>('status').catch(() => undefined),
      ])
      applyView(view, run === associationReadRun.current)
      setHostStatus(status?.host)
      setHostName(status?.deviceName ?? '')
      setHostDeviceId(status?.host?.deviceId ?? '')
    }

    React.useEffect(() => {
      void load().catch(reason => reportError(reason))
    }, [])

    React.useEffect(() => {
      let active = true
      let authorizationKey: string | undefined
      const unsubscribe = props.statusFeed.subscribe(status => {
        setHostStatus(status.host)
        setHostName(status.deviceName ?? '')
        setHostDeviceId(status.host?.deviceId ?? '')
        // Either account entry point rotates these identities on sign-out.
        // Refresh the read-only settings snapshot on that change without
        // fetching settings for ordinary connection/statistics updates.
        const key = JSON.stringify([status.serverUrl, status.deviceId, status.host?.deviceId,
          status.host?.authorized, status.host?.account, status.startupError?.code])
        if (key === authorizationKey) return
        authorizationKey = key
        const run = ++associationReadRun.current
        void props.control<PluginSettingsView>('settings.get').then(view => {
          if (active && run === associationReadRun.current) applyView(view)
        }).catch(() => undefined)
      })
      return () => { active = false; unsubscribe() }
    }, [props.statusFeed])

    React.useEffect(() => {
      if (!signInOpen || savingServer || serverDirty) return
      let active = true
      const run = ++providerRequestRun.current
      qrFlowRun.current += 1
      setQrSession(undefined)
      setQrImage(undefined)
      setQrExpired(false)
      setQrFailed(false)
      setQrBusy(false)
      setQrCompleted(false)
      setOAuthProviders([])
      setProvidersLoading(true)
      setProvidersFailed(false)
      void props.control<OAuthProviderInfo[]>('client.account.providers').then(items => {
        if (!active || run !== providerRequestRun.current) return
        const pairingSupported = items.some(item => item.devicePairing === true)
        setPairingServerUrl(pairingSupported ? savedServerUrl : undefined)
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
    }, [signInOpen, props.preferredQrProvider, providerReload, savingServer, serverDirty, savedServerUrl])

    React.useEffect(() => {
      if (!signInOpen || savingServer || serverDirty || providersLoading || !loginMethod.startsWith('oauth:')
        || !oauthProviders.some(item => `oauth:${item.id}` === loginMethod)
        || qrSession !== undefined || qrExpired || qrFailed || qrCompleted) return
      let active = true
      const run = ++qrFlowRun.current
      setQrBusy(true)
      setQrFailed(false)
      setError(undefined)
      setQrExpired(false)
      void props.control<OAuthQrSession>('client.account.qr.start', { provider: loginMethod.slice(6) })
        .then(async session => {
          if (!active || run !== qrFlowRun.current) return
          const image = await QRCode.toDataURL(session.scanUrl, {
            width: 184,
            margin: 1,
            errorCorrectionLevel: 'L',
          })
          if (!active || run !== qrFlowRun.current) return
          setQrBusy(false)
          setQrSession(session)
          setQrImage(image)
        })
        .catch(reason => {
          if (!active || run !== qrFlowRun.current) return
          setQrBusy(false)
          setQrFailed(true)
          reportError(reason)
        })
      return () => { active = false }
    }, [signInOpen, providersLoading, oauthProviders, loginMethod, qrSession, qrExpired, qrFailed, providerReload, savingServer, serverDirty])

    React.useEffect(() => {
      if (!signInOpen || savingServer || serverDirty || !loginMethod.startsWith('oauth:') || qrSession === undefined) return
      let active = true
      let polling = false
      let settled = false
      const run = qrFlowRun.current
      let timer: ReturnType<typeof setInterval> | undefined
      const poll = (): void => {
        if (polling || settled || !active || run !== qrFlowRun.current) return
        polling = true
        void props.control<OAuthQrPollResult>('client.account.qr.poll', { qrId: qrSession.qrId }).then(result => {
          if (!active || settled || run !== qrFlowRun.current) return
          if (result.status === 'complete') {
            settled = true
            if (timer !== undefined) clearInterval(timer)
            setError(undefined)
            setQrExpired(false)
            setQrCompleted(true)
            setQrSession(undefined)
            setQrImage(undefined)
            setQrBusy(false)
          } else if (result.status === 'expired') {
            settled = true
            if (timer !== undefined) clearInterval(timer)
            setQrExpired(true)
            setQrSession(undefined)
            setQrImage(undefined)
            setQrBusy(false)
          }
        }).catch(reason => {
          if (!active || settled || run !== qrFlowRun.current) return
          if (isNonRetryableControlError(reason)) {
            settled = true
            if (timer !== undefined) clearInterval(timer)
            setQrFailed(true)
            setQrSession(undefined)
            setQrImage(undefined)
            setQrBusy(false)
          }
          reportError(reason)
        }).finally(() => {
          polling = false
        })
      }
      poll()
      timer = setInterval(poll, 1_500)
      return () => {
        active = false
        settled = true
        if (timer !== undefined) clearInterval(timer)
      }
    }, [signInOpen, loginMethod, qrSession, savingServer, serverDirty])

    // Dedicated settings refresh effect on QR authorization completion
    React.useEffect(() => {
      if (!signInOpen || savingServer || serverDirty || !qrCompleted) return
      let active = true
      setCompletionFailed(false)
      setError(undefined)
      void props.control<PluginSettingsView>('settings.get')
        .then(view => {
          if (!active) return
          applyView(view)
          setSignInOpen(false)
          setQrCompleted(false)
          setLoginPassword('')
          setNotice({ key: 'authorizationComplete' })
        })
        .catch(reason => {
          if (!active) return
          setCompletionFailed(true)
          reportError(reason)
        })
      return () => {
        active = false
      }
    }, [signInOpen, qrCompleted, completionReload, savingServer, serverDirty])

    const saveLoginServer = async (serverUrlOverride?: string): Promise<void> => {
      const nextServerUrl = (serverUrlOverride ?? serverUrl).trim()
      if (busy || savingServer || !writable || nextServerUrl === '' || serverUrlOverride === undefined && !serverDirty) return
      setSavingServer(true)
      setBusy(true)
      setError(undefined)
      setNotice(undefined)
      qrFlowRun.current += 1
      providerRequestRun.current += 1
      setQrSession(undefined)
      setQrImage(undefined)
      setQrCompleted(false)
      setQrFailed(false)
      setQrExpired(false)
      setQrBusy(false)
      try {
        const view = await props.control<PluginSettingsView>('settings.server.set', { serverUrl: nextServerUrl })
        serverDraftEdited.current = false
        setEditingServer(false)
        applyView(view)
        setLoginPassword('')
        setLoginEmail('')
        setHostStatus(undefined)
        setProviderReload(value => value + 1)
        setNotice({ key: view.applies === 'live' ? 'serverSavedLive' : 'serverSaved' })
      } catch (reason) {
        reportError(reason)
      } finally {
        setSavingServer(false)
        setBusy(false)
      }
    }

    const verification = useAccountVerification(React, signInOpen && loginMethod === 'password' ? serverUrl : undefined)

    const signInClient = async (): Promise<void> => {
      if (savingServer || serverDirty || (verification.pending ? !verification.ready : loginEmail.trim() === '' || loginPassword === '')) return
      setBusy(true)
      setError(undefined)
      try {
        const result = await props.control<PluginConfigureResult>('settings.configure', {
          role: 'client',
          serverUrl: serverUrl.trim() || 'https://dsh.r2049.cn',
          email: loginEmail.trim(),
          password: loginPassword,
          verification: verification.verification,
        })
        verification.clear()
        applyView(result.settings)
        setSignInOpen(false)
        setLoginPassword('')
        setNotice({ key: 'authorizationComplete' })
      } catch (reason) {
        if (verification.handle(reason)) setLoginPassword('')
        else reportError(reason)
      } finally {
        setBusy(false)
      }
    }

    const selectLoginMethod = (method: SettingsLoginMethod): void => {
      loginMethodManuallySelected.current = true
      if (method === loginMethod) return
      qrFlowRun.current += 1
      setLoginMethod(method)
      setQrSession(undefined)
      setQrImage(undefined)
      setQrExpired(false)
      setQrFailed(false)
      setQrBusy(false)
      setQrCompleted(false)
      setError(undefined)
    }

    const logout = async (): Promise<void> => {
      const run = ++associationReadRun.current
      setBusy(true)
      setError(undefined)
      setNotice(undefined)
      try {
        const view = await props.control<PluginSettingsView>('settings.logout')
        applyView(view, run === associationReadRun.current)
        setSignInOpen(false)
        setNotice({ key: 'signedOut' })
      } catch (reason) {
        reportError(reason)
      } finally {
        setBusy(false)
      }
    }

    const reconnectHost = async (): Promise<void> => {
      setReconnectBusy(true)
      setError(undefined)
      setNotice(undefined)
      try {
        const status = await props.control<RemoteStatus>('host.reconnect')
        setHostStatus(status.host)
        setNotice({ key: 'reconnectStarted' })
      } catch (reason) {
        reportError(reason)
      } finally {
        setReconnectBusy(false)
      }
    }

    const setCurrentDeviceControl = async (enabled: boolean): Promise<void> => {
      setBusy(true)
      setError(undefined)
      setNotice(undefined)
      try {
        const status = await props.control<RemoteStatus>('host.authorization.set', { enabled })
        setHostStatus(status.host)
      } catch (reason) {
        reportError(reason)
      } finally {
        setBusy(false)
      }
    }

    const setTerminalRemote = async (enabled: boolean): Promise<void> => {
      const previous = terminalEnabled
      setTerminalEnabled(enabled)
      setTerminalBusy(true)
      setError(undefined)
      setNotice(undefined)
      try {
        const view = await props.control<PluginSettingsView>('settings.development.set', { terminalEnabled: enabled })
        applyView(view)
        setNotice({ key: 'terminalSaved' })
      } catch (reason) {
        setTerminalEnabled(previous)
        reportError(reason)
      } finally {
        setTerminalBusy(false)
      }
    }

    const setSidebarEntryStyle = async (entry: SidebarEntryStyle): Promise<void> => {
      if (entry === sidebarEntry) return
      const previous = sidebarEntry
      setSidebarEntry(entry)
      setSidebarEntryBusy(true)
      setError(undefined)
      setNotice(undefined)
      try {
        const view = await props.control<PluginSettingsView>('settings.appearance.set', { sidebarEntry: entry })
        applyView(view)
        setNotice({ key: 'sidebarEntrySaved' })
      } catch (reason) {
        setSidebarEntry(previous)
        reportError(reason)
      } finally {
        setSidebarEntryBusy(false)
      }
    }

    const setTaskNotificationAlerts = async (enabled: boolean): Promise<void> => {
      const previous = taskNotifications
      setTaskNotifications(enabled)
      props.taskNotifications?.publish(enabled)
      setTaskNotificationsBusy(true)
      setError(undefined)
      setNotice(undefined)
      try {
        const view = await props.control<PluginSettingsView>('settings.notifications.set', { enabled })
        applyView(view)
        setNotice({ key: 'taskNotificationsSaved' })
      } catch (reason) {
        setTaskNotifications(previous)
        props.taskNotifications?.publish(previous)
        reportError(reason)
      } finally {
        setTaskNotificationsBusy(false)
      }
    }

    const setRemoteTools = async (enabled: boolean): Promise<void> => {
      setRemoteToolsBusy(true); setError(undefined); setNotice(undefined)
      try {
        // Include the terminal value for compatibility with older Hosts whose
        // development settings endpoint requires one of the legacy fields.
        const view = await props.control<PluginSettingsView>('settings.development.set', { remoteToolsEnabled: enabled, terminalEnabled })
        applyView(view)
        setNotice({ key: 'remoteToolsSaved' })
      }
      catch (reason) { setRemoteToolsEnabled(!enabled); reportError(reason) }
      finally { setRemoteToolsBusy(false) }
    }

    React.useEffect(() => {
      const timers = acpCheckTimers.current
      return () => {
        for (const timer of timers.values()) clearTimeout(timer)
        timers.clear()
      }
    }, [])

    const clearAcpCheck = (backend: string): void => {
      const timers = acpCheckTimers.current
      clearTimeout(timers.get(backend))
      timers.delete(backend)
      setAcpChecks(current => ({ ...current, [backend]: undefined }))
    }

    const checkAcp = async (backend: string): Promise<void> => {
      if (acpChecks[backend] === 'checking') return
      const timers = acpCheckTimers.current
      clearTimeout(timers.get(backend))
      setAcpChecks(current => ({ ...current, [backend]: 'checking' }))
      setError(undefined)
      setNotice(undefined)
      // Run the check immediately. Only the visible feedback has a minimum duration.
      const minimumVisible = new Promise<void>(resolve => {
        timers.set(backend, setTimeout(resolve, ACP_CHECK_MIN_VISIBLE_MS))
      })
      let outcome: { available: boolean } | { error: unknown }
      try {
        const view = await props.control<PluginSettingsView>('settings.acp.check', { backend })
        applyView(view)
        const available = view.acpAvailability?.[backend] === true
        if (!available && view.writable && view.config.acp?.backends?.some(item => item.id === backend && item.enabled !== false)) {
          applyView(await props.control<PluginSettingsView>('settings.acp.set', { backend, enabled: false }))
        }
        outcome = { available }
      } catch (reason) {
        outcome = { error: reason }
      }
      await minimumVisible
      if (!timers.has(backend)) return
      const passed = 'available' in outcome && outcome.available
      setAcpChecks(current => ({ ...current, [backend]: passed ? 'passed' : 'failed' }))
      if ('error' in outcome) reportError(outcome.error)
      else setNotice({ key: passed ? 'acpAvailable' : 'acpUnavailable' })
      timers.set(backend, setTimeout(() => clearAcpCheck(backend), 5_000))
    }

    const removeAcp = async (backend: string): Promise<void> => {
      setBusy(true)
      setError(undefined)
      try {
        const view = await props.control<PluginSettingsView>('settings.acp.remove', { id: backend })
        clearAcpCheck(backend)
        applyView(view)
      } catch (reason) {
        reportError(reason)
      } finally {
        setBusy(false)
      }
    }

    const addCustomAcp = async (): Promise<void> => {
      const id = newAcpId.trim().toLowerCase()
      const command = newAcpCommand.trim()
      const args = newAcpArgs.trim() ? newAcpArgs.trim().split(/\s+/) : []
      if (!id || !command || addingAcp) return
      setAddingAcp(true)
      setError(undefined)
      try {
        const view = await props.control<PluginSettingsView>('settings.acp.add', { id, command, args, enabled: true })
        applyView(view)
        setNewAcpId('')
        setNewAcpCommand('')
        setNewAcpArgs('acp')
        setAddAcpFormOpen(false)
        setNotice({ key: 'acpAddedNotice' })
      } catch (reason) {
        reportError(reason)
      } finally {
        setAddingAcp(false)
      }
    }

    const installOrConfigureAcp = async (backend: string): Promise<void> => {
      if (acpInstalling[backend]) return
      clearAcpCheck(backend)
      setAcpInstalling(current => ({ ...current, [backend]: true }))
      setError(undefined)
      setNotice(undefined)
      try {
        const view = await props.control<PluginSettingsView>('settings.acp.installOrConfigure', { backend })
        applyView(view)
        if (view.acpInstallResult?.action === 'download_required' && view.acpInstallResult.downloadUrl) {
          const name = backend === 'cursor' ? 'Cursor' : backend === 'antigravity' ? 'Antigravity' : backend === 'hermes' ? 'Hermes' : backend === 'kimi' ? 'Kimi' : backend === 'copilot' ? 'Copilot' : backend
          setNotice({
            key: 'acpDownloadRequired',
            params: { backend: name, url: view.acpInstallResult.downloadUrl },
          })
        } else if (view.acpInstallResult?.action === 'installed') {
          setNotice({ key: 'acpInstalledNotice' })
        } else {
          setNotice({ key: 'acpConfiguredNotice' })
        }
      } catch (reason) {
        reportError(reason)
      } finally {
        setAcpInstalling(current => ({ ...current, [backend]: false }))
      }
    }

    const loadLogs = async (filter: PluginLogFilter = logsFilter): Promise<void> => {
      const run = ++logsRequestRun.current
      setLogsLoading(true)
      setLogsError(undefined)
      try {
        const next = await props.control<PluginLogView>('settings.logs.get', { filter, limit: 500 })
        if (run !== logsRequestRun.current) return
        setLogsSnapshot(next)
      } catch (reason) {
        if (run !== logsRequestRun.current) return
        setLogsError(messageOf(reason, t))
      } finally {
        if (run === logsRequestRun.current) setLogsLoading(false)
      }
    }

    const toggleLogsDrawer = (): void => {
      const nextOpen = !logsOpen
      setLogsOpen(nextOpen)
      if (nextOpen) void loadLogs(logsFilter)
    }

    const changeLogsFilter = (filter: PluginLogFilter): void => {
      if (filter === logsFilter && logsSnapshot !== undefined) return
      setLogsFilter(filter)
      void loadLogs(filter)
    }

    const copyLogs = async (): Promise<void> => {
      const lines = logsSnapshot?.entries.map(entry => entry.line).join('\n') ?? ''
      if (!lines) return
      try {
        if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
          await navigator.clipboard.writeText(lines)
          setLogsCopyState('copied')
        } else {
          setLogsCopyState('failed')
        }
      } catch {
        setLogsCopyState('failed')
      }
      if (logsCopyTimer.current !== undefined) clearTimeout(logsCopyTimer.current)
      logsCopyTimer.current = setTimeout(() => {
        logsCopyTimer.current = undefined
        setLogsCopyState('idle')
      }, 2000)
    }

    const exportLogs = (): void => {
      const lines = logsSnapshot?.entries.map(entry => entry.line).join('\n') ?? ''
      if (!lines || typeof document === 'undefined' || typeof Blob === 'undefined' || typeof URL === 'undefined') return
      const blob = new Blob([lines + '\n'], { type: 'text/plain;charset=utf-8' })
      const href = URL.createObjectURL(blob)
      try {
        const link = document.createElement('a')
        link.href = href
        link.download = 'ds-harness-remote-' + new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19) + '.log'
        document.body?.appendChild(link)
        link.click()
        link.remove()
      } finally {
        URL.revokeObjectURL(href)
      }
    }

    const clearLogs = async (): Promise<void> => {
      if (logsClearing) return
      const run = ++logsRequestRun.current
      setLogsLoading(false)
      setLogsClearing(true)
      setLogsError(undefined)
      try {
        const cleared = await props.control<PluginLogView>('settings.logs.clear', {})
        if (run !== logsRequestRun.current) return
        setLogsSnapshot(cleared)
      } catch (reason) {
        if (run !== logsRequestRun.current) return
        setLogsError(messageOf(reason, t))
      } finally {
        setLogsClearing(false)
      }
    }

    React.useEffect(() => () => {
      if (logsCopyTimer.current !== undefined) clearTimeout(logsCopyTimer.current)
    }, [])

    React.useEffect(() => {
      if (!logsOpen) return
      const viewport = logsViewportRef.current
      if (viewport && typeof viewport.scrollHeight === 'number') {
        viewport.scrollTop = viewport.scrollHeight
      }
    }, [logsOpen, logsSnapshot])

    const setDebug = async (enabled: boolean): Promise<void> => {
      if (debugBusy) return
      setDebugBusy(true)
      setError(undefined)
      try {
        applyView(await props.control<PluginSettingsView>('settings.development.set', { debugLogging: enabled }))
        if (logsOpen) void loadLogs(logsFilter)
      } catch (reason) { reportError(reason) }
      finally { setDebugBusy(false) }
    }

    const draftEndpoints = remoteRpcAllowlistDraft.split(/\r?\n/).map(line => line.trim()).filter(Boolean)
    const remoteRpcAllowlistDirty = draftEndpoints.join('\n') !== remoteRpcAllowlist.join('\n')
    const rpcDisabled = busy || remoteRpcAllowlistBusy || !writable
    const updateRemoteRpc = async (action: 'save' | 'refresh' | { plugin: RemoteRpcPlugin; enabled: boolean; stream?: string }): Promise<void> => {
      if (busy || remoteRpcAllowlistBusy || (action !== 'refresh' && !writable)) return
      setRemoteRpcAllowlistBusy(true)
      setRpcError(undefined)
      setNotice(undefined)
      try {
        const view = action === 'refresh' ? await props.control<PluginSettingsView>('settings.get')
          : action === 'save' ? await props.control<PluginSettingsView>('settings.remoteRpcAllowlist.set', { remoteRpcAllowlist: draftEndpoints })
          : await props.control<PluginSettingsView>('settings.remoteRpcPlugin.set', { ...action.plugin, enabled: action.enabled, stream: action.stream })
        if (action !== 'refresh' || !remoteRpcAllowlistDirty) remoteRpcAllowlistDraftEdited.current = false
        applyView(view)
        if (action === 'save') setNotice({ key: 'remoteRpcAllowlistSaved' })
      } catch (reason) {
        const code = reason instanceof Error && 'code' in reason ? reason.code : undefined
        setRpcError(code === 'RPC_PLUGIN_CHANGED' ? t('remoteRpcChanged')
          : code === 'RPC_PLUGIN_CONFLICT' ? t('remoteRpcConflict') : messageOf(reason, t))
      } finally {
        setRemoteRpcAllowlistBusy(false)
      }
    }

    const settingsChevron =
      React.createElement('span', { className: 'dshRemoteAcpChevron', 'aria-hidden': true },
        React.createElement('svg', {
          viewBox: '0 0 16 16', width: 16, height: 16, fill: 'none',
          stroke: 'currentColor', strokeWidth: 1.75, strokeLinecap: 'round', strokeLinejoin: 'round',
        }, React.createElement('path', { d: 'M4 6l4 4 4-4' })))

    const settingsSummary = (title: string, hint: unknown, count?: string, action?: unknown) =>
      React.createElement('summary', null,
        React.createElement('div', { className: 'dshRemoteAcpSummaryText' },
          React.createElement('strong', null, title),
          React.createElement('p', null, hint)),
        React.createElement('span', { className: 'dshRemoteAcpSummaryMeta' },
          count === undefined ? null : React.createElement('span', { className: 'dshRemoteAcpCountText' }, count),
          action, settingsChevron))

    const grants = settingsView?.config.remoteRpcPluginGrants ?? []
    const plugins = [...(settingsView?.remoteRpcPlugins ?? [])]
    // Keep a revocation control when a plugin is unloaded or loses its metadata.
    for (const grant of grants) {
      if (!plugins.some(item => item.packageName === grant.packageName)) {
        plugins.push({ packageName: grant.packageName, endpoints: [] })
      }
    }
    const rpcCount = remoteRpcAllowlist.length + grants.reduce((count, grant) => count + grant.endpoints.length, 0)
    let enabledPlugins = 0
    const rpcPluginRows = plugins.flatMap(item => {
      const saved = grants.find(grant => grant.packageName === item.packageName)?.endpoints ?? []
      const streams = [...new Set([...item.endpoints, ...saved].filter(key => key.startsWith('stream ')))]
      const ordinary = (key: string) => !key.startsWith('stream ')
      const scopes: (string | undefined)[] = streams
      if (item.endpoints.some(ordinary) || saved.some(ordinary)) scopes.unshift(undefined)
      return scopes.map(stream => ({ item, stream }))
    }).map(({ item, stream }) => {
      const selected = (key: string) => stream === undefined ? !key.startsWith('stream ') : key === stream
      const plugin = { packageName: item.packageName, endpoints: item.endpoints.filter(selected) }
      const { packageName, endpoints } = plugin
      const saved = grants.find(item => item.packageName === packageName)?.endpoints.filter(selected)
      const grant = saved?.length ? { endpoints: saved } : undefined
      const label = stream ? packageName + ' · ' + stream : packageName
      const allowed = endpoints.filter(endpoint =>
        (endpoint === BOT_ENDPOINT && packageName === 'ds-bot' && settingsView?.config.dsBotEnabled === true)
        || (isAgentShareStream(packageName, endpoint) && settingsView?.config.agentShareEnabled === true)
        || grant?.endpoints.includes(endpoint) || remoteRpcAllowlist.includes(endpoint))
      const pending = endpoints.filter(endpoint => !allowed.includes(endpoint))
      const inactive = grant?.endpoints.filter(endpoint => !endpoints.includes(endpoint)) ?? []
      const enabled = grant !== undefined || allowed.length > 0
      const visible = enabled ? allowed : endpoints
      const counts = new Map<string, number>()
      for (const key of visible) {
        const kind = stream ? 'Stream' : key.startsWith('fetch ') ? 'Fetch' : key.startsWith('web ') ? 'WebServer' : 'RPC'
        counts.set(kind, (counts.get(kind) ?? 0) + 1)
      }
      if (enabled) enabledPlugins++
      const disabled = rpcDisabled || remoteRpcAllowlistDirty
      return React.createElement('div', { className: 'dshRemoteRpcRow', key: label },
        React.createElement('div', { className: 'dshRemoteRpcMethods' },
          React.createElement('strong', null, label),
          visible.length > 0
            ? React.createElement('details', { className: 'dshRemoteRpcAdvanced' },
              React.createElement('summary', null, settingsChevron,
                [...counts].map(([label, count]) => `${label} ${count}`).join(' · ')),
              ...visible.map(key => React.createElement('div', { key }, React.createElement('code', null, key))))
            : null,
          inactive.length > 0 ? React.createElement('p', null, t('remoteRpcInactive'), ' ',
            React.createElement('code', null, inactive.join(' · '))) : null,
          enabled && pending.length > 0 ? React.createElement('div', { className: 'dshRemoteRpcPending' },
            React.createElement('span', null, t('remoteRpcPending')),
            React.createElement('code', null, pending.join(' · ')),
            React.createElement('button', {
              type: 'button', className: 'dshRemoteAcpActionBtn isConfigure', disabled,
              onClick: () => void updateRemoteRpc({ plugin, stream, enabled: true }),
            }, t('remoteRpcGrantAll'))) : null),
        React.createElement('input', {
          type: 'checkbox', role: 'switch', className: 'dshRemoteSwitch',
          'aria-label': label, checked: enabled, disabled,
          onChange: (event: Event) => void updateRemoteRpc({ plugin, stream, enabled: (event.target as HTMLInputElement).checked }),
        }))
    })

    const manualRpcSetting = React.createElement('details', { className: 'dshRemoteRpcAdvanced' },
      React.createElement('summary', null, settingsChevron, t('remoteRpcAdvanced')),
      React.createElement('div', { className: 'dshRemoteRpcAllowlist' },
        React.createElement('div', null,
          React.createElement('strong', null, t('remoteRpcManual')),
          React.createElement('span', { className: 'dshRemoteAcpCountText' }, ` · ${rpcCount}/${MAX_ADDITIONAL_REMOTE_RPC_ENDPOINTS}`),
          React.createElement('p', null, t('remoteRpcManualHint'))),
        React.createElement('textarea', {
          rows: 4,
          placeholder: t('remoteRpcAllowlistPlaceholder'),
          'aria-label': t('remoteRpcAllowlist'),
          disabled: rpcDisabled,
          value: remoteRpcAllowlistDraft,
          onChange: (event: Event) => {
            remoteRpcAllowlistDraftEdited.current = true
            setRemoteRpcAllowlistDraft((event.target as HTMLTextAreaElement).value)
          },
          spellCheck: false,
          autoCapitalize: 'off',
          autoCorrect: 'off',
        }),
        React.createElement('div', { className: 'dshRemoteRpcActions' },
          remoteRpcAllowlistDirty ? React.createElement('button', {
            type: 'button', className: 'dshRemoteDiscard', disabled: rpcDisabled,
            onClick: () => {
              remoteRpcAllowlistDraftEdited.current = false
              setRemoteRpcAllowlistDraft(remoteRpcAllowlist.join('\n'))
              setRpcError(undefined)
            },
          }, t('discard')) : null,
          React.createElement('button', {
            type: 'button', className: 'dshRemoteSave', disabled: rpcDisabled || !remoteRpcAllowlistDirty,
            onClick: () => void updateRemoteRpc('save'),
          }, remoteRpcAllowlistBusy ? t('saving') : t('remoteRpcAllowlistSave')))))

    const remoteRpcAllowlistSetting = React.createElement('details', { className: 'dshRemoteAuthorizationSetting dshRemoteAcpSetting' },
      settingsSummary(t('remoteRpcPlugins'), t('remoteRpcPluginHint'),
        rpcPluginRows.length ? `${enabledPlugins}/${rpcPluginRows.length}` : undefined),
      React.createElement('div', { className: 'dshRemoteRpcAccess' },
        React.createElement('div', { className: 'dshRemoteRpcFooter' },
          React.createElement('p', { role: 'note' }, t('remoteRpcAllowlistRisk')),
          React.createElement('button', {
            type: 'button', className: 'dshRemoteAcpActionBtn', disabled: busy || remoteRpcAllowlistBusy,
            onClick: () => void updateRemoteRpc('refresh'),
          }, t('refreshRemoteShort'))),
        rpcPluginRows.length > 0
          ? React.createElement('div', { className: 'dshRemoteAgentList' }, rpcPluginRows)
          : React.createElement('p', null, t('remoteRpcEmpty')),
        rpcError ? React.createElement('div', { role: 'alert', className: 'dshRemoteError' }, rpcError) : null,
        remoteRpcAllowlistDirty
          ? React.createElement('span', { className: 'dshRemoteNotice', role: 'status' }, t('remoteRpcAllowlistUnsaved'))
          : null,
        manualRpcSetting))

    const channel = settingsView?.config.updates?.channel ?? 'stable'
    const autoUpgrade = settingsView?.config.updates?.autoUpgrade === true
    const checked = modeStatus?.update
    const updateSettings = async (preferences?: { channel: 'stable' | 'preview'; autoUpgrade: boolean }): Promise<void> => {
      setUpdatesBusy(true)
      setCheckFailed(false)
      try {
        if (preferences) applyView(await props.control<PluginSettingsView>('settings.updates.set', preferences))
        if (!preferences || preferences.channel !== channel) {
          const result = await props.control<{ checked: boolean }>('plugin.check')
          setCheckFailed(!result.checked)
        }
      } catch (reason) {
        reportError(reason)
      } finally {
        setUpdatesBusy(false)
      }
    }
    const updateSetting = React.createElement('section', { className: 'dshRemoteDevelopmentSettings' },
      React.createElement('div', { className: 'dshRemoteAuthorizationSetting' },
        React.createElement('div', null,
          React.createElement('strong', null, t('pluginVersion', { version: modeStatus?.pluginVersion ?? '—' })),
          React.createElement('p', { role: 'status' }, t('updateChecked', {
            time: checked ? formatLocalTime(checked.checkedAt) : '—', version: checked?.latestVersion ?? '—',
          })),
          checkFailed && React.createElement('p', { role: 'alert' }, t('updateCheckFailed')),
          React.createElement('a', {
            href: 'https://github.com/liguobao/ds-harness-remote/releases', target: '_blank', rel: 'noreferrer',
          }, t('pluginUpdateManual'))),
        React.createElement('button', {
          type: 'button', className: 'dshRemoteAcpActionBtn', disabled: busy || updatesBusy,
          onClick: () => void updateSettings(),
        }, updatesBusy ? '…' : t('updateCheck'))),
      React.createElement('label', { className: 'dshRemoteAuthorizationSetting' },
        t('updateChannel'),
        React.createElement('select', {
          value: channel, disabled: busy || updatesBusy || !writable,
          onChange: (event: Event) => void updateSettings({
            channel: (event.target as HTMLSelectElement).value === 'preview' ? 'preview' : 'stable',
            autoUpgrade: false,
          }),
        }, React.createElement('option', { value: 'stable' }, t('updateStable')),
        React.createElement('option', { value: 'preview' }, t('updatePreview')))),
      React.createElement('label', { className: 'dshRemoteAuthorizationSetting' },
        React.createElement('div', null,
          React.createElement('strong', null, t('updateIdle')),
          React.createElement('p', null, t(settingsView?.supportsAutoUpgrade ? 'updateIdleHint' : 'updateIdleBlocked'))),
        React.createElement('input', {
          type: 'checkbox', role: 'switch', checked: autoUpgrade,
          disabled: busy || updatesBusy || !writable || (!autoUpgrade && !settingsView?.supportsAutoUpgrade),
          onChange: (event: Event) => void updateSettings({ channel, autoUpgrade: (event.target as HTMLInputElement).checked }),
        })))

    const taskNotificationSetting = React.createElement('div', { className: 'dshRemoteAuthorizationSetting' },
      React.createElement('div', null,
        React.createElement('strong', null, t('taskNotifications')),
        React.createElement('p', null, t('taskNotificationsHint'))),
      React.createElement('input', {
        type: 'checkbox', role: 'switch', checked: taskNotifications,
        disabled: taskNotificationsBusy || !writable, 'aria-label': t('taskNotifications'),
        onChange: (event: Event) => void setTaskNotificationAlerts((event.target as HTMLInputElement).checked),
      }))

    const visibleSwitches = association === undefined
      ? [remoteToolsEnabled, taskNotifications]
      : [hostStatus?.authorized === true, terminalEnabled, remoteToolsEnabled, taskNotifications]
    const developmentSetting = React.createElement('section', { className: 'dshRemoteDevelopmentSettings' },
      React.createElement('div', { className: 'dshRemoteDebugLogGroup' },
        React.createElement('div', { className: 'dshRemoteDebugLogHeader' },
          React.createElement('button', {
            type: 'button',
            className: 'dshRemoteDebugLogTrigger',
            'aria-expanded': logsOpen,
            onClick: toggleLogsDrawer,
          },
            React.createElement('span', { className: 'dshRemoteDebugLogTitleRow' },
              React.createElement('strong', null, t('debugLogging')),
              React.createElement('span', {
                className: debugLogging ? 'dshRemoteDebugLogLevelBadge isDebug' : 'dshRemoteDebugLogLevelBadge',
              }, debugLogging ? t('debugLoggingLevelDebug') : t('debugLoggingLevelInfo'))),
            React.createElement('p', null, t('debugLoggingHint'))),
          React.createElement('div', { className: 'dshRemoteDebugLogControls' },
            React.createElement('button', {
              type: 'button',
              className: 'dshRemoteLogToggleBtn',
              'aria-expanded': logsOpen,
              onClick: toggleLogsDrawer,
            },
              React.createElement('span', null, logsOpen ? t('debugLogsToggleClose') : t('debugLogsToggleOpen')),
              React.createElement('svg', {
                className: 'dshRemoteLogToggleChevron',
                viewBox: '0 0 16 16', width: 14, height: 14, fill: 'none',
                stroke: 'currentColor', strokeWidth: 1.75, strokeLinecap: 'round', strokeLinejoin: 'round',
                'aria-hidden': true,
              }, React.createElement('path', { d: 'M4 6l4 4 4-4' }))),
            React.createElement('input', {
              type: 'checkbox', role: 'switch', checked: debugLogging,
              disabled: busy || debugBusy || !writable, 'aria-label': t('debugLogging'),
              onChange: (event: Event) => void setDebug((event.target as HTMLInputElement).checked),
            }))),
        logsOpen && React.createElement('div', { className: 'dshRemoteLogDrawer', role: 'region', 'aria-label': t('debugLogging') },
          React.createElement('div', { className: 'dshRemoteLogToolbar' },
            React.createElement('div', { className: 'dshRemoteLogFilterGroup', role: 'group' },
              React.createElement('button', {
                type: 'button',
                className: logsFilter === 'all' ? 'dshRemoteLogFilterBtn isActive' : 'dshRemoteLogFilterBtn',
                'aria-pressed': logsFilter === 'all',
                onClick: () => changeLogsFilter('all'),
              }, t('debugLogsFilterAll')),
              React.createElement('button', {
                type: 'button',
                className: logsFilter === 'warn' ? 'dshRemoteLogFilterBtn isActive' : 'dshRemoteLogFilterBtn',
                'aria-pressed': logsFilter === 'warn',
                onClick: () => changeLogsFilter('warn'),
              }, t('debugLogsFilterWarn'))),
            React.createElement('div', { className: 'dshRemoteLogActions' },
              React.createElement('button', {
                type: 'button',
                className: 'dshRemoteLogActionBtn',
                disabled: logsLoading,
                onClick: () => void loadLogs(logsFilter),
              }, logsLoading ? t('debugLogsRefreshing') : t('debugLogsRefresh')),
              React.createElement('button', {
                type: 'button',
                className: 'dshRemoteLogActionBtn',
                disabled: !logsSnapshot?.entries.length,
                onClick: () => void copyLogs(),
              }, logsCopyState === 'copied' ? t('debugLogsCopied') : logsCopyState === 'failed' ? t('debugLogsCopyFailed') : t('debugLogsCopy')),
              React.createElement('button', {
                type: 'button',
                className: 'dshRemoteLogActionBtn',
                disabled: !logsSnapshot?.entries.length,
                onClick: exportLogs,
              }, t('debugLogsExport')),
              React.createElement('button', {
                type: 'button',
                className: 'dshRemoteLogActionBtn',
                disabled: logsClearing || !logsSnapshot?.totalBuffered,
                onClick: () => void clearLogs(),
              }, t('debugLogsClear')))),
          (logsSnapshot?.filePath || logsSnapshot?.fileError || logsSnapshot) && React.createElement('div', { className: 'dshRemoteLogMeta' },
            logsSnapshot?.filePath && React.createElement('span', null, t('debugLogsFileLabel'), ' ', React.createElement('code', null, logsSnapshot.filePath)),
            logsSnapshot?.fileError && React.createElement('span', { className: 'dshRemoteLogFallback' }, t('debugLogsFileFallback', { error: logsSnapshot.fileError })),
            logsSnapshot && React.createElement('span', null, t('debugLogsCount', { count: logsSnapshot.entries.length }))),
          logsError && React.createElement('p', { className: 'dshRemoteError', role: 'alert' }, logsError),
          logsLoading && !logsSnapshot
            ? React.createElement('p', { className: 'dshRemoteLogEmpty' }, t('debugLogsLoading'))
            : !logsSnapshot || logsSnapshot.entries.length === 0
              ? React.createElement('p', { className: 'dshRemoteLogEmpty' }, t('debugLogsEmpty'))
              : React.createElement('div', { className: 'dshRemoteLogViewport', ref: logsViewportRef },
                  logsSnapshot.entries.map(entry => React.createElement('span', {
                    key: entry.seq,
                    className: entry.level === 'error'
                      ? 'dshRemoteLogLine isError'
                      : entry.level === 'warn'
                        ? 'dshRemoteLogLine isWarn'
                        : entry.level === 'debug'
                          ? 'dshRemoteLogLine isDebug'
                          : 'dshRemoteLogLine',
                  }, entry.line))))),
      React.createElement('details', { className: 'dshRemoteAuthorizationSetting dshRemoteAcpSetting', open: true },
        settingsSummary(t('featureSwitches'), t('featureSwitchesHint'),
          `${visibleSwitches.filter(Boolean).length}/${visibleSwitches.length}`),
        React.createElement('div', { className: 'dshRemoteAgentList dshRemoteSwitchCard' },
          association === undefined ? null : React.createElement(React.Fragment, null,
            React.createElement('div', { className: 'dshRemoteAuthorizationSetting' },
              React.createElement('div', null,
                React.createElement('strong', null, t('allowControlCurrentDevice')),
                React.createElement('p', null, t('thisMachineHost'))),
              React.createElement('input', {
                type: 'checkbox', role: 'switch', disabled: busy,
                'aria-label': t('allowControlCurrentDevice'),
                checked: hostStatus?.authorized === true,
                onChange: (event: Event) => void setCurrentDeviceControl((event.target as HTMLInputElement).checked),
              })),
            React.createElement('div', { className: 'dshRemoteAuthorizationSetting' },
              React.createElement('div', null,
                React.createElement('strong', null, t('terminalRemote')),
                React.createElement('p', null, t('terminalRemoteHint'))),
              React.createElement('input', {
                type: 'checkbox', role: 'switch', checked: terminalEnabled,
                disabled: busy || terminalBusy || !writable, 'aria-label': t('terminalRemote'),
                onChange: (event: Event) => void setTerminalRemote((event.target as HTMLInputElement).checked),
              }))),
          React.createElement('div', { className: 'dshRemoteAuthorizationSetting' },
            React.createElement('div', null,
              React.createElement('strong', null, t('remoteTools')),
              React.createElement('p', null, t('remoteToolsHint'))),
            React.createElement('input', {
              type: 'checkbox', role: 'switch', checked: remoteToolsEnabled,
              disabled: remoteToolsBusy || !writable, 'aria-label': t('remoteTools'),
              onChange: (event: Event) => {
                const enabled = (event.target as HTMLInputElement).checked
                setRemoteToolsEnabled(enabled)
                void setRemoteTools(enabled)
              },
            })),
          taskNotificationSetting)),
    )

    const resetIdentity = async (): Promise<void> => {
      if (!window.confirm(t('resetIdentityConfirm'))) return
      const run = ++associationReadRun.current
      setResetBusy(true)
      setError(undefined)
      setNotice(undefined)
      try {
        const view = await props.control<PluginSettingsView>('settings.identity.reset', {})
        const status = await props.control<RemoteStatus>('status').catch(() => undefined)
        applyView(view, run === associationReadRun.current)
        if (status !== undefined) {
          setHostStatus(status.host)
          setHostName(status.deviceName ?? '')
          setHostDeviceId(status.host?.deviceId ?? '')
        }
        setSignInOpen(false)
        setNotice({ key: 'resetIdentitySuccess' })
      } catch (reason) {
        reportError(reason)
      } finally {
        setResetBusy(false)
      }
    }

    const resetDisabledByStartupState = settingsView?.startupError?.code === 'STORAGE_CONFLICT'
      || settingsView?.startupError?.code === 'IDENTITY_LOCKED'

    const retryStartup = async (): Promise<void> => {
      if (retryStartupBusy) return
      const run = ++associationReadRun.current
      setRetryStartupBusy(true)
      setError(undefined)
      setNotice(undefined)
      try {
        const view = await props.control<PluginSettingsView>('settings.startup.retry', {})
        const status = await props.control<RemoteStatus>('status').catch(() => undefined)
        applyView(view, run === associationReadRun.current)
        setHostStatus(status?.host)
        setHostName(status?.deviceName ?? '')
        setHostDeviceId(status?.host?.deviceId ?? '')
        setNotice({ key: 'retryStartupSuccess' })
      } catch (reason) {
        reportError(reason)
        void load().catch(() => undefined)
      } finally {
        setRetryStartupBusy(false)
      }
    }

    const skipLegacyStorageMigration = async (): Promise<void> => {
      if (busy || resetBusy || retryStartupBusy || !writable) return
      const run = ++associationReadRun.current
      setRetryStartupBusy(true)
      setError(undefined)
      setNotice(undefined)
      try {
        const view = await props.control<PluginSettingsView>('settings.legacyStorage.skip', {})
        const status = await props.control<RemoteStatus>('status').catch(() => undefined)
        applyView(view, run === associationReadRun.current)
        if (status !== undefined) {
          setHostStatus(status.host)
          setHostName(status.deviceName ?? '')
          setHostDeviceId(status.host?.deviceId ?? '')
        }
        setSignInOpen(false)
        if (view.startupError === undefined) {
          setNotice({ key: 'retryStartupSuccess' })
        }
      } catch (reason) {
        reportError(reason)
        void load().catch(() => undefined)
      } finally {
        setRetryStartupBusy(false)
      }
    }

    const resetIdentitySetting = React.createElement('div', { className: 'dshRemoteAuthorizationSetting' },
      React.createElement('div', null,
        React.createElement('strong', null, t('resetIdentity')),
        React.createElement('p', null, t('resetIdentityHint'))),
      React.createElement('button', {
        type: 'button',
        className: 'dshRemoteDiscard',
        disabled: busy || resetBusy || retryStartupBusy || !writable || resetDisabledByStartupState,
        onClick: () => void resetIdentity(),
      }, t(resetBusy ? 'resettingAction' : 'resetIdentity')),
    )

    const reconnectButton = React.createElement('button', {
      type: 'button',
      className: 'dshRemoteReconnect',
      disabled: reconnectBusy || hostStatus?.configured === false,
      onClick: () => void reconnectHost(),
    }, t(reconnectBusy ? 'reconnectingAction' : 'reconnect'))

    const canSkipLegacyStorageMigration = writable
      && isForeignLegacyStorageConflict(settingsView?.startupError)

    const startupErrorBanner = settingsView?.startupError !== undefined
      ? React.createElement('div', { className: 'dshRemoteError', role: 'alert' },
          React.createElement('p', null, startupErrorMessage(settingsView.startupError, t)),
          canSkipLegacyStorageMigration
            ? React.createElement('button', {
                type: 'button',
                className: 'dshRemoteSave',
                disabled: busy || resetBusy || retryStartupBusy,
                onClick: () => void skipLegacyStorageMigration(),
              }, t('skipLegacyStorageMigration'))
            : null,
          React.createElement('button', {
            type: 'button',
            className: 'dshRemoteDiscard',
            disabled: busy || resetBusy || retryStartupBusy,
            onClick: () => void retryStartup(),
          }, t('retryStartup')))
      : null

    const sidebarEntrySetting = React.createElement('div', { className: 'dshRemoteAuthorizationSetting' },
      React.createElement('div', null,
        React.createElement('strong', null, t('sidebarEntry')),
        React.createElement('p', null, t('sidebarEntryHint'))),
      React.createElement('div', {
        className: 'dshRemoteEntryStyleChoices',
        role: 'radiogroup',
        'aria-label': t('sidebarEntry'),
      }, sidebarEntryChoices.map(choice => React.createElement('button', {
        key: choice.value,
        type: 'button',
        role: 'radio',
        'aria-checked': sidebarEntry === choice.value,
        className: sidebarEntry === choice.value ? 'isSelected' : undefined,
        disabled: sidebarEntryBusy || !writable,
        onClick: () => void setSidebarEntryStyle(choice.value),
      }, t(choice.label)))))

    const saveHive = async (enabled: boolean): Promise<void> => {
      if (busy || hiveBusy || !writable) return
      setHiveBusy(true)
      setError(undefined)
      setNotice(undefined)
      try {
        applyView(await props.control<PluginSettingsView>('settings.development.set', { hiveEnabled: enabled }))
      } catch (reason) { reportError(reason) }
      finally { setHiveBusy(false) }
    }

    const hiveEnabled = settingsView?.config.hive?.enabled === true
    const hiveSetting = React.createElement('details', {
      className: 'dshRemoteAuthorizationSetting dshRemoteAcpSetting',
      onToggle: (event: Event) => {
        if (event.target === event.currentTarget) setHiveOpen((event.currentTarget as HTMLDetailsElement).open)
      },
    },
      settingsSummary(t('hiveTitle'), t('hiveHint'), undefined,
        React.createElement('input', {
          type: 'checkbox', role: 'switch', className: 'dshRemoteSwitch', checked: hiveEnabled,
          disabled: busy || hiveBusy || !writable, 'aria-label': t('hiveTitle'),
          onChange: (event: Event) => void saveHive((event.target as HTMLInputElement).checked),
        })),
      !hiveOpen ? null : !hiveEnabled ? React.createElement('p', { className: 'dshRemoteSettingsState' }, t('hiveOff'))
        : React.createElement(HiveRoomList, {
          key: savedServerUrl, control: props.control, disabled: busy || hiveBusy || !writable, t,
          hostName: hostName || settingsView?.deviceName || hostDeviceId, chevron: settingsChevron,
        }))

    const acpEnabledCount = settingsView?.config.acp?.enabled === true
      ? acpBackends.filter(item => item.enabled && acpAvailability[item.id] === true).length
      : 0
    const acpSummaryCount = acpBackends.length > 0 ? `${acpEnabledCount}/${acpBackends.length}` : undefined
    const acpDocEndPunctuation = t('acpHint').includes('，') ? '。' : '.'

    const acpSetting = React.createElement('details', { className: 'dshRemoteAuthorizationSetting dshRemoteAcpSetting' },
      settingsSummary(t('agentBackends'), React.createElement(React.Fragment, null,
        t('acpHint'),
        React.createElement('a', {
          className: 'dshRemoteDocLink',
          href: 'https://github.com/liguobao/ds-harness-remote/blob/main/docs/acp-remote.md',
          target: '_blank', rel: 'noopener noreferrer',
          onClick: (event: Event) => event.stopPropagation(),
        }, t('acpDocumentation')),
        acpDocEndPunctuation), acpSummaryCount),
      acpBackends.length === 0 ? null : React.createElement('div', { className: 'dshRemoteAcpList dshRemoteAgentList' }, acpBackends.map(item => {
        const diag = acpDiagnostics?.[item.id]
        const builtin = Object.hasOwn(BUILTIN_AGENT_BACKENDS, item.id) ? BUILTIN_AGENT_BACKENDS[item.id] : undefined
        const implementation = builtin && t('backendImplementation', { implementation: builtin.implementation })
        const available = acpAvailability[item.id] === true
        const checkResult = acpChecks[item.id]
        const checking = checkResult === 'checking'
        const installing = acpInstalling[item.id] === true
        const showConfigure = writable && !busy && !checking && !available && builtin !== undefined
        const statusMeta = checkResult === undefined ? undefined : acpCheckStatuses[checkResult]
        const diagDetail = !checking && diag && (diag.auth.authStatus === 'auth_required' || diag.state === 'unavailable')
          ? [
              diag.auth.authStatus === 'auth_required' ? `${t('acpAuthRequired')}: ` : '',
              diag.auth.guidance ?? diag.errorCode ?? '',
              diag.auth.loginCommand ? ` · ${t('acpLoginCommand', { command: diag.auth.loginCommand })}` : '',
            ].join('').replace(/^ · /, '').trim()
          : ''
        return React.createElement('div', { key: item.id, className: 'dshRemoteAcpRow' },
          React.createElement('div', { className: 'dshRemoteAcpRowMain' },
            React.createElement('div', { className: 'dshRemoteAcpRowInfo' },
              React.createElement('strong', { className: 'dshRemoteAcpName' }, builtin?.name ?? item.id),
              implementation && React.createElement('span', { className: 'dshRemoteAcpImplementation', title: implementation }, implementation)),
            React.createElement('div', { className: 'dshRemoteAcpResult', role: 'status' },
              statusMeta === undefined ? null : React.createElement('span', { className: `dshRemoteAcpStatus ${statusMeta.cls}` }, t(statusMeta.label)),
              diagDetail === '' ? null : React.createElement('span', { className: 'dshRemoteAcpDiag' }, diagDetail)),
            React.createElement('div', { className: 'dshRemoteAcpRowActions' },
              builtin ? null : React.createElement('button', {
                type: 'button',
                className: 'dshRemoteAcpRemoveBtn',
                disabled: busy || !writable || checking,
                onClick: () => void removeAcp(item.id),
              }, t('removeAcp')),
              showConfigure
                ? React.createElement('button', {
                  type: 'button',
                  className: `dshRemoteAcpActionBtn isConfigure${installing ? ' isInstalling' : ''}`,
                  disabled: installing,
                  onClick: () => void installOrConfigureAcp(item.id),
                }, installing ? t('installingAcp') : (BUILTIN_ACP_SCAN_ONLY.has(item.id) ? t('configureAcp') : t('installAcp')))
                : React.createElement('button', {
                  type: 'button',
                  className: 'dshRemoteAcpActionBtn',
                  disabled: checking,
                  onClick: () => void checkAcp(item.id),
                }, t('checkAcp'))),
            React.createElement('input', {
              type: 'checkbox', role: 'switch', className: 'dshRemoteSwitch',
              checked: settingsView?.config.acp?.enabled === true && item.enabled && available,
              'aria-label': item.id,
              disabled: busy || !writable || checking || !available,
              onChange: (event: Event) => void props.control<PluginSettingsView>('settings.acp.set', { backend: item.id, enabled: (event.target as HTMLInputElement).checked }).then(view => { applyView(view); setAcpBackends((view.config.acp?.backends ?? []).map(v => ({ id: v.id, enabled: v.enabled !== false }))) }).catch(reason => reportError(reason)),
            })))
      })),
      !writable ? null : !addAcpFormOpen
        ? React.createElement('button', {
          type: 'button',
          className: 'dshRemoteAcpAddTrigger',
          disabled: busy,
          onClick: () => setAddAcpFormOpen(true),
        }, `+ ${t('addCustomAcp')}`)
        : React.createElement('div', { className: 'dshRemoteAcpAddForm' },
          React.createElement('div', { className: 'dshRemoteAcpAddInputs' },
            React.createElement('input', {
              type: 'text',
              placeholder: t('acpIdHint'),
              'aria-label': t('acpName'),
              disabled: busy || addingAcp,
              value: newAcpId,
              onChange: (event: Event) => setNewAcpId((event.target as HTMLInputElement).value),
            }),
            React.createElement('input', {
              type: 'text',
              placeholder: t('acpCommand'),
              'aria-label': t('acpCommand'),
              disabled: busy || addingAcp,
              value: newAcpCommand,
              onChange: (event: Event) => setNewAcpCommand((event.target as HTMLInputElement).value),
            }),
            React.createElement('input', {
              type: 'text',
              placeholder: t('acpArguments'),
              'aria-label': t('acpArguments'),
              disabled: busy || addingAcp,
              value: newAcpArgs,
              onChange: (event: Event) => setNewAcpArgs((event.target as HTMLInputElement).value),
            }),
            React.createElement('button', {
              type: 'button',
              disabled: busy || addingAcp || newAcpId.trim() === '' || newAcpCommand.trim() === '',
              onClick: () => void addCustomAcp(),
            }, t('addAcp')),
            React.createElement('button', {
              type: 'button',
              className: 'isGhost',
              disabled: addingAcp,
              onClick: () => setAddAcpFormOpen(false),
            }, t('cancelServiceAddressEdit')))),
        )

    if (props.view === 'summary') return React.createElement('span', null, t('pluginDescription'))

    const selectedProvider = oauthProviders.find(item => `oauth:${item.id}` === loginMethod)
    const scanLabel = t('scanWithProvider', { provider: selectedProvider?.displayName ?? '' })
    const passwordVisible = !savingServer && !serverDirty && loginMethod === 'password' && (
      loginMethodManuallySelected.current || (!providersLoading && oauthProviders.length === 0)
    )
    const singlePasswordOnly = !providersLoading && !pairingAvailable && oauthProviders.length === 0

    const qrTabs = qrLoginTabs(oauthProviders, pairingAvailable)
    const loginTabs = [
      ...qrTabs.map(provider => provider === 'device_pairing'
        ? { id: 'dsh-remote-settings-device-pairing-tab', disabled: busy, select: () => selectLoginMethod('device_pairing') }
        : {
          id: `dsh-remote-settings-oauth:${provider.id}-tab`, disabled: busy,
          select: () => selectLoginMethod(`oauth:${provider.id}`),
        }),
      ...(providersLoading ? [] : [{
        id: 'dsh-remote-settings-password-tab', disabled: busy, select: () => selectLoginMethod('password'),
      }]),
    ]
    const activeLoginTabId = loginMethod === 'device_pairing' && pairingAvailable ? 'dsh-remote-settings-device-pairing-tab'
      : loginMethod.startsWith('oauth:') && selectedProvider !== undefined ? `dsh-remote-settings-${loginMethod}-tab`
        : passwordVisible ? 'dsh-remote-settings-password-tab' : undefined
    const onLoginTabKeyDown = (event: KeyboardEvent): void => handleLoginTabKeyDown(event, loginTabs, activeLoginTabId)

    const qrLoginTab = (provider: OAuthProviderInfo): unknown => React.createElement('button', {
      key: provider.id, type: 'button', role: 'tab', id: `dsh-remote-settings-oauth:${provider.id}-tab`,
      'aria-selected': loginMethod === `oauth:${provider.id}`, 'aria-controls': `dsh-remote-settings-oauth:${provider.id}-panel`,
      tabIndex: activeLoginTabId === `dsh-remote-settings-oauth:${provider.id}-tab` ? 0 : -1,
      className: loginMethod === `oauth:${provider.id}` ? 'isActive' : '', disabled: busy,
      onKeyDown: onLoginTabKeyDown,
      onClick: () => selectLoginMethod(`oauth:${provider.id}`),
    }, provider.displayName)

    const inlineSignIn = !signInOpen || association !== undefined ? null : React.createElement('div', {
      id: 'dsh-remote-inline-signin',
      className: `dshRemoteInlineSignIn${singlePasswordOnly ? ' isSinglePassword' : ''}`,
    },
      (providersLoading && !pairingAvailable) || singlePasswordOnly ? null : React.createElement('div', { className: 'dshRemoteLoginTabs', role: 'tablist', 'aria-label': t('signInAccount') },
        ...qrTabs.map(provider => provider === 'device_pairing' ? React.createElement('button', {
          key: 'device_pairing', type: 'button', role: 'tab', id: 'dsh-remote-settings-device-pairing-tab',
          'aria-selected': loginMethod === 'device_pairing', 'aria-controls': 'dsh-remote-settings-device-pairing-panel',
          tabIndex: activeLoginTabId === 'dsh-remote-settings-device-pairing-tab' ? 0 : -1,
          className: loginMethod === 'device_pairing' ? 'isActive' : '', disabled: busy,
          onKeyDown: onLoginTabKeyDown,
          onClick: () => selectLoginMethod('device_pairing'),
        }, t('pairingLoginTab')) : qrLoginTab(provider)),
        providersLoading ? null : React.createElement('button', {
          type: 'button', role: 'tab', id: 'dsh-remote-settings-password-tab',
          'aria-selected': passwordVisible, 'aria-controls': 'dsh-remote-settings-password-panel',
          tabIndex: activeLoginTabId === 'dsh-remote-settings-password-tab' ? 0 : -1,
          className: passwordVisible ? 'isActive' : '', disabled: busy,
          onKeyDown: onLoginTabKeyDown,
          onClick: () => selectLoginMethod('password'),
        }, t('accountPasswordLogin'))),
      React.createElement('div', { key: loginMethod, className: 'dshRemoteLoginContent' },
      savingServer ? loginLoading(React, t('saving'))
        : serverDirty && loginMethod !== 'device_pairing' ? React.createElement('p', { role: 'status' }, t('saveServerBeforeLogin'))
        : providersLoading && loginMethod !== 'device_pairing' ? loginLoading(React, t('loadingLoginProviders')) : null,
      providersFailed && !savingServer && !serverDirty ? React.createElement('p', { role: 'status', className: 'dshRemoteLoginNote dshRemoteLoginFailure' },
        t('loginProvidersLoadFailed'), ' ', React.createElement('button', {
          type: 'button', disabled: busy || savingServer || serverDirty,
          onClick: () => setProviderReload(value => value + 1),
        }, t('retryLoginProviders'))) : null,
      !savingServer && !serverDirty && !providersLoading && !providersFailed && oauthProviders.length === 0 && loginMethod !== 'device_pairing'
        ? React.createElement('p', { role: 'status', className: 'dshRemoteLoginNote' }, t('noLoginProviders')) : null,
      loginMethod === 'device_pairing' && pairingAvailable
        ? React.createElement('div', { role: 'tabpanel', id: 'dsh-remote-settings-device-pairing-panel', 'aria-labelledby': 'dsh-remote-settings-device-pairing-tab' },
          React.createElement(HostPairingPanel, { key: settingsView?.config.serverUrl ?? '', control: props.control, serverUrl: settingsView?.config.serverUrl ?? '', disabled: busy || !writable || serverDirty, t, onComplete: async () => { const view = await props.control<PluginSettingsView>('settings.get'); applyView(view); setSignInOpen(false); props.onSignIn?.() } }))
        : providersLoading ? null : passwordVisible
        ? React.createElement('div', {
          className: 'dshRemoteClientLogin', id: 'dsh-remote-settings-password-panel',
          role: singlePasswordOnly ? undefined : 'tabpanel',
          'aria-labelledby': singlePasswordOnly ? undefined : 'dsh-remote-settings-password-tab',
        },
          verification.pending
            ? React.createElement(React.Fragment, null,
              React.createElement('div', { className: 'dshRemoteSecondFactorHeader' },
                React.createElement('strong', { className: 'dshRemoteSecondFactorTitle' }, t('twoFactorTitle')),
                React.createElement('p', { className: 'dshRemoteSecondFactorHint' }, t('twoFactorHint'))),
              React.createElement('input', {
                value: verification.code, disabled: busy, autoComplete: 'one-time-code', maxLength: 64,
                placeholder: t('twoFactorCode'), 'aria-label': t('twoFactorCode'),
                onChange: (event: Event) => verification.setCode((event.target as HTMLInputElement).value),
              }),
              React.createElement('button', {
                type: 'button', disabled: busy || !verification.ready,
                onClick: () => void signInClient(),
              }, t(busy ? 'signingIn' : 'confirmSignIn')),
              React.createElement('button', {
                type: 'button', className: 'dshRemoteSecondaryAction', disabled: busy,
                onClick: () => verification.clear(),
              }, t('twoFactorRestart')))
            : React.createElement(React.Fragment, null,
              React.createElement('input', {
                type: 'email', value: loginEmail, disabled: busy, autoComplete: 'username', placeholder: t('account'),
                'aria-label': t('account'), onChange: (event: Event) => setLoginEmail((event.target as HTMLInputElement).value),
              }),
              React.createElement('input', {
                type: 'password', value: loginPassword, disabled: busy, autoComplete: 'current-password', placeholder: t('password'),
                'aria-label': t('password'), onChange: (event: Event) => setLoginPassword((event.target as HTMLInputElement).value),
              }),
              React.createElement('button', {
                type: 'button', disabled: busy || loginEmail.trim() === '' || loginPassword === '',
                onClick: () => void signInClient(),
              }, t(busy ? 'signingIn' : 'startSignIn')),
              React.createElement('p', { className: 'dshRemotePasswordHint' }, t('passwordHint'))))
        : savingServer || serverDirty || selectedProvider === undefined ? null
        : qrCompleted ? React.createElement('div', {
          className: 'dshRemoteQrLogin', role: 'tabpanel', id: `dsh-remote-settings-${loginMethod}-panel`,
          'aria-labelledby': `dsh-remote-settings-${loginMethod}-tab`,
        }, !completionFailed ? loginLoading(React, t('loginLoadingSettings')) : React.createElement('div', { className: 'dshRemoteQrReload' },
          React.createElement('p', { className: 'dshRemoteError', role: 'alert' }, error ?? ''),
          React.createElement('button', {
            type: 'button', className: 'dshRemoteReconnect dshRemoteSave', disabled: busy,
            onClick: () => { setError(undefined); setCompletionReload(v => v + 1) },
          }, t('reloadSettings'))))
        : loginQr(React, t, {
          tab: `dsh-remote-settings-${loginMethod}`, scanLabel, session: qrSession, image: qrImage,
          failed: qrFailed, expired: qrExpired, disabled: qrBusy, reason: error,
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
                      id: 'dsh-remote-settings-server', type: 'url', required: true, autoFocus: true,
                      'aria-label': t('serverUrl'), value: serverUrl,
                      disabled: busy || savingServer || !writable, autoComplete: 'url',
                      placeholder: t('serverUrl'), onChange: (event: Event) => {
                        serverDraftEdited.current = true
                        setServerUrl((event.target as HTMLInputElement).value)
                      },
                    }),
                    React.createElement('div', { className: 'dshRemoteLoginServerActions' },
                      React.createElement('button', {
                        type: 'submit', disabled: busy || savingServer || !writable || !serverDirty || serverUrl.trim() === '',
                      }, t(savingServer ? 'saving' : 'save')),
                      React.createElement('button', {
                        type: 'button', disabled: busy || savingServer || !writable,
                        onClick: () => {
                          serverDraftEdited.current = false
                          setServerUrl(savedServerUrl ?? 'https://dsh.r2049.cn')
                          setEditingServer(false)
                        },
                      }, t('cancelServiceAddressEdit')),
                      React.createElement('button', {
                        type: 'button', disabled: busy || savingServer || !writable,
                        onClick: () => { serverDraftEdited.current = true; setServerUrl('https://dsh.r2049.cn'); void saveLoginServer('https://dsh.r2049.cn') },
                      }, t('restoreDefaultServiceAddress'))))
                  : React.createElement(React.Fragment, null,
                    React.createElement('a', {
                      href: savedServerUrl ?? serverUrl, title: savedServerUrl ?? serverUrl, target: '_blank', rel: 'noreferrer',
                    }, savedServerUrl ?? serverUrl),
                    React.createElement('button', {
                      type: 'button', className: 'dshRemoteServiceAddressEdit',
                      disabled: busy || savingServer || !writable,
                      title: t('editServiceAddress'), 'aria-label': t('editServiceAddress'),
                      onClick: () => setEditingServer(true),
                    }, React.createElement('svg', {
                      viewBox: '0 0 24 24', width: 16, height: 16, fill: 'none',
                      stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round',
                      'aria-hidden': true,
                    }, React.createElement('path', { d: 'M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L8 18l-4 1 1-4L16.5 3.5Z' }))))),
    )

    return React.createElement(props.view === 'page' ? 'div' : 'li', {
      className: `dshRemotePluginCard${open ? ' isOpen' : ''}${props.view === 'page' ? ' dshRemotePluginModern' : ''}`,
      ...(props.view === 'page' ? { 'data-dsh-remote-settings': '' } : {}),
    },
      React.createElement('div', { className: 'dshRemotePluginCardHeader' },
        React.createElement('button', {
          type: 'button',
          className: 'dshRemotePluginCardToggle',
          'aria-expanded': open,
          'aria-label': t(open ? 'collapseSettings' : 'expandSettings', { name: t('pluginTitle') }),
          onClick: () => setOpen(current => !current),
        },
          React.createElement('span', { className: 'dshRemotePluginCardHeading' },
            React.createElement('strong', null, t('pluginTitle')),
            React.createElement('span', null, t('pluginDescription'))),
          association === undefined ? null : React.createElement('span', {
            className: `dshRemotePluginCardStatus${connectionStatusClass(hostStatus)}`,
          }, hostStatus?.authorized && !hostStatus.accountRequired && !hostStatus.online
            && (hostStatus.error !== undefined || hostStatus.lastActiveAt !== undefined)
            ? React.createElement(ServerNotice, {
              offline: true,
              linked: (hostStatus.connectedClients?.length ?? 0) > 0,
              expiresAt: hostStatus.recoveryExpiresAt, t,
            })
            : modeStatus?.mode === 'remote'
              ? t('remoteTarget', { name: modeStatus.target?.name ?? t('host') })
              : t('local')),
          React.createElement('span', { className: 'dshRemotePluginCardChevron', 'aria-hidden': true }, '⌄'))),
      !open ? null : React.createElement('div', { className: 'dshRemotePluginCardBody' },
        !loaded
          ? React.createElement('p', { className: 'dshRemoteSettingsState' }, error ?? t('loadingSettings'))
          : association !== undefined
            ? React.createElement('div', { className: 'dshRemoteSettings' },
              React.createElement('div', { className: 'dshRemoteSettingsTop' },
                React.createElement('div', { className: 'dshRemoteAssociation' },
                  React.createElement('span', null, t(association.account === undefined ? 'authorization' : 'account')),
                  React.createElement('strong', null, association.account === undefined ? t('authorizationComplete') : displayRemoteAccount(association.account)),
                  React.createElement('p', null, association.account === undefined
                    ? serverUrl
                    : t('authorizedOn', { role: 'Remote', serverUrl })))),
              React.createElement('div', { className: 'dshRemoteHostIdentity' },
                React.createElement('div', null,
                  React.createElement('span', null, t('hostName')),
                  React.createElement('strong', null, hostName || '—')),
                React.createElement('div', null,
                  React.createElement('span', null, t('deviceId')),
                  React.createElement('code', null, hostDeviceId || '—'))),
              startupErrorBanner,
              updateSetting,
              developmentSetting,
              sidebarEntrySetting,
              hiveSetting,
              acpSetting,
              remoteRpcAllowlistSetting,
              React.createElement(ModelSharingSection, {
                control: props.control,
                t,
                available: writable,
              }),
              React.createElement('div', { className: 'dshRemoteConnection', 'aria-live': 'polite' },
                React.createElement('div', { className: 'dshRemoteConnectionSummary' },
                  React.createElement('span', null, t('connection')),
                  React.createElement('strong', null,
                    React.createElement('span', {
                      className: `dshRemoteConnectionDot${connectionStatusClass(hostStatus)}`,
                      'aria-hidden': true,
                    }),
                    connectionStatusLabel(hostStatus, t)),
                  React.createElement('p', null, hostStatus === undefined
                    ? t('checkingConnection')
                    : hostStatus.lastActiveAt === undefined
                      ? t('neverConnected')
                      : t('lastActive', { time: formatLocalTime(hostStatus.lastActiveAt) }))),
                reconnectButton),
              hostStatus?.authorized && !hostStatus.accountRequired ? React.createElement(ServerNotice, {
                scope: 'host',
                offline: !hostStatus.online,
                connecting: !hostStatus.online && hostStatus.reconnecting && hostStatus.error === undefined,
                linked: (hostStatus.connectedClients?.length ?? 0) > 0,
                expiresAt: hostStatus.recoveryExpiresAt, t,
              }) : null,
              hostStatus?.error === undefined || hostStatus.online || (hostStatus.reconnecting && hostStatus.error === 'CONNECTION_FAILED')
                ? null
                : React.createElement('p', { className: 'dshRemoteConnectionIssue', role: 'status' }, connectionErrorMessage(hostStatus.error, t)),
              !writable ? React.createElement('p', { className: 'dshRemoteError' }, t('readOnly')) : null,
              resetIdentitySetting,
              React.createElement('div', { className: 'dshRemoteSettingsFooter' },
                React.createElement('p', {
                  className: error !== undefined ? 'dshRemoteError' : 'dshRemoteNotice',
                  role: error !== undefined ? 'alert' : 'status',
                }, error ?? (notice === undefined ? '' : t(notice.key, notice.params))),
                React.createElement('button', {
                  type: 'button',
                  className: 'dshRemoteDiscard',
                  disabled: busy || !writable,
                  onClick: () => void logout(),
                }, t(busy ? 'signingOut' : 'signOut'))),
              inlineSignIn)
            : React.createElement('div', { className: 'dshRemoteSettings' },
              startupErrorBanner,
              hostStatus?.error !== undefined && !hostStatus.online && !hostStatus.accountRequired
                && !(hostStatus.reconnecting && hostStatus.error === 'CONNECTION_FAILED')
                ? React.createElement('div', { className: 'dshRemoteConnectionIssue', role: 'status' },
                  React.createElement('p', null, connectionErrorMessage(hostStatus.error, t)), reconnectButton)
                : null,
              React.createElement('div', { className: 'dshRemoteHostIdentity' },
                React.createElement('div', null,
                  React.createElement('span', null, t('hostName')),
                  React.createElement('strong', null, hostName || '—')),
                React.createElement('div', null,
                  React.createElement('span', null, t('deviceId')),
                  React.createElement('code', null, hostDeviceId || '—'))),
              updateSetting,
              developmentSetting,
              sidebarEntrySetting,
              hiveSetting,
              acpSetting,
              remoteRpcAllowlistSetting,
              React.createElement(ModelSharingSection, {
                control: props.control,
                t,
                available: writable,
              }),
              resetIdentitySetting,
              React.createElement('div', { className: 'dshRemoteSettingsSignIn' },
                React.createElement('p', { className: 'dshRemoteSettingsState' }, t('authorizeFromRemote')),
                React.createElement('button', {
                  type: 'button',
                  className: signInOpen ? 'dshRemoteDiscard' : 'dshRemoteSave',
                  disabled: busy || resetBusy || retryStartupBusy || !loaded || settingsView?.startupError !== undefined,
                  'aria-expanded': signInOpen,
                  'aria-controls': 'dsh-remote-inline-signin',
                  onClick: () => {
                    setError(undefined)
                    setSignInOpen(current => !current)
                  },
                }, t(signInOpen ? 'close' : 'signInAccount'))),
              inlineSignIn,
              !writable ? React.createElement('p', { className: 'dshRemoteError' }, t('readOnly')) : null,
               (error !== undefined || notice !== undefined) && !(inlineSignIn && !serverDirty && !savingServer
                 && ((qrFailed && selectedProvider !== undefined) || (qrCompleted && completionFailed))) ? React.createElement('div', { className: 'dshRemoteSettingsFooter' },
                React.createElement('p', {
                  className: error !== undefined ? 'dshRemoteError' : 'dshRemoteNotice',
                  role: error !== undefined ? 'alert' : 'status',
                }, error ?? t(notice!.key, notice!.params))) : null)))
  }

  return RemotePluginOptions
}
