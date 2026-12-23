import { installRemoteUploadCarrier, type UploadService } from './remote-upload-client.js'
import { renderBodyPortal } from './client/portal.js'
import type { LocaleKey, Translate } from './client-locale.js'
import { en, localeNamespace, ru, uk, zh } from './client-locale.js'
import { createRemoteSessionHeaderAction } from './client/header.js'
import { useAccountVerification } from './client/account-verification.js'
import { ControlRouteUnavailableError, coalesceControlReads, unwrapControlResult } from './client/control-result.js'
import { exactSessionReady, mergePendingWorkspaceSelection, pendingWorkspaceSelectionKey, storedWorkspaceSelection, workspacesReady } from './client/navigation.js'
import { connectedProgress, connectionErrorMessage, messageOf } from './client/presentation.js'
import { installRemoteHostMentionSource, type InputTriggersServiceLike } from './client/host-mention.js'
import { createRemoteProgressView, runConnectHostProgress } from './client/progress.js'
import { createRemotePluginOptions } from './client/settings.js'
import { installHeaderOverlayClearance } from './client/header-clearance.js'
import { installStyle, installTerminalAvailabilityNotice } from './client/shell.js'
import { acknowledgeOpenedNotification, installTaskNotifications, openListedSession, type TaskNotificationsPreference } from './client/task-notifications.js'
import type {
  ClientReact,
  ControlResult,
  PortalRenderer,
  RemoteConnectionProgress,
  RemoteDevice,
  RemoteStatus,
  RemoteToolsPreference,
  RemoteWorkspaceSelection,
  SessionsClientServiceLike,
  SidebarEntryPreference,
  UiWorkspaceClientServiceLike,
  WorkspacesClientServiceLike,
} from './client/types.js'
import { createRemoteWorkspaceAction } from './client/workspaces.js'
import { AGENT_STREAM_ENDPOINT, CONTROL_RPC_PREFIX, STATUS_STREAM_PATH } from './control-route.js'
import { parseAgentStreamFrame, type AgentStreamOpener } from './agent-manager/stream.js'
import { createPluginRouteCatalogGuard, createPluginRouteFetch } from './plugin-route-client.js'
import { DEFAULT_SIDEBAR_ENTRY, type SidebarEntryStyle } from './sidebar-entry.js'
import type { StatusFeed } from './status-stream.js'
import { createStatusFeed } from './status-stream.js'
import { installWorkspaceDownload, type WorkspaceDownloadMenus } from './client/workspace-download.js'
import { installMessageFilePreview, type MessageFileConversation, type MessageFileSidebar } from './client/message-file-preview.js'
import { createLanWebProbe } from './client/lan-web.js'
import { subscribeRemoteRecovery } from './client-recovery.js'
import { hostcPageCookie } from './dsh-web-page.js'

import { installAgents } from './agent-manager/install.js'

declare global {
  interface Window {
    __ModuleLoader__: {
      load(input: { id: string; factory: (require: (id: string) => unknown) => unknown }): void
    }
    __DS_HARNESS_REMOTE_CLIENT_ACTIVE__?: boolean
  }
}

declare const DSH_REMOTE_CLIENT_MODULE_ID: string | undefined

const clientModuleId = typeof DSH_REMOTE_CLIENT_MODULE_ID === 'string'
  ? DSH_REMOTE_CLIENT_MODULE_ID
  : 'ds-harness-remote'
const agentWorkbenchEnabled = false
const controlRouteBackoffStepsMs = [1_000, 2_000, 5_000, 10_000, 30_000] as const

// Install before ModuleLoader activation and React rendering: other plugins may
// fetch their roster as soon as their own apply() runs.
const isHostcTunnel = (() => {
  try {
    return document.cookie.split(';').some(cookie => cookie.trim() === hostcPageCookie)
  } catch {
    return false
  }
})()
const originalPluginFetch = window.fetch
const desktopWindow = window as Window & { __TAURI_INTERNALS__?: unknown; __TAURI__?: unknown }
const isDesktopShell = desktopWindow.__TAURI_INTERNALS__ !== undefined
  || desktopWindow.__TAURI__ !== undefined
  || (typeof document !== 'undefined'
    && typeof document.documentElement?.hasAttribute === 'function'
    && document.documentElement.hasAttribute('data-windows-titlebar'))
let readyPluginSessions: (sessions: SessionsClientServiceLike) => void
const pluginSessions = new Promise<SessionsClientServiceLike>(resolve => { readyPluginSessions = resolve })
// HostC already proxies the Host's own bot API and blocks loopback control.
const pluginRouteFetch = !isHostcTunnel && typeof originalPluginFetch === 'function' && typeof document !== 'undefined'
  ? createPluginRouteFetch(originalPluginFetch.bind(window), document.baseURI, {
    beforeResponse: createPluginRouteCatalogGuard(() => pluginSessions),
    isLanWeb: createLanWebProbe(originalPluginFetch.bind(window), window.location, { desktop: isDesktopShell }),
  })
  : undefined
if (pluginRouteFetch !== undefined) window.fetch = pluginRouteFetch

function controlRouteUnavailableStatus(): RemoteStatus {
  return {
    mode: 'local',
    available: false,
    controlUnavailable: true,
    connected: false,
    transport: 'Disconnected',
    remoteFeatures: { commandList: false, terminal: false, codex: false, pluginRoute: false, cursor: false, antigravity: false, pi: false, opencode: false },
    hostAuthorizationAvailable: false,
  }
}

window.__ModuleLoader__.load({
  id: clientModuleId,
  factory: require => {
    const module = { exports: {} as Record<string, unknown> }
    const React = require('react') as ClientReact
    // Share the host renderer for floating panels and the Compact sidebar entry.
    const portal = (() => {
      try {
        const reactDom = require('react-dom') as { createPortal?: PortalRenderer }
        return typeof reactDom.createPortal === 'function' ? reactDom.createPortal.bind(reactDom) : undefined
      } catch {
        return undefined
      }
    })()
    const RemotePluginOptions = createRemotePluginOptions(React, portal)
    // Detail-page action beside the official Uninstall/Enable controls. The
    // 0.2.2 bundle page renders the official README before the configuration
    // section, so this jumps straight to the Remote card instead of requiring a
    // scroll through the whole document.
    function RemotePluginSettingsAction(props: { t: Translate; subject?: unknown }): unknown {
      if (pluginSubjectPackageName(props.subject) !== 'ds-harness-remote') return null
      const label = props.t('openPluginSettings')
      return React.createElement('button', {
        type: 'button',
        className: 'dshRemoteDetailSettingsAction',
        'aria-label': label,
        onClick: (event: Event) => {
          const button = event.currentTarget as Element | null
          const page = button?.closest('[data-plugin-detail],[data-plugin-row-detail]') ?? document
          const target = page.querySelector('[data-dsh-remote-settings]')
          target?.scrollIntoView({ behavior: 'smooth', block: 'start' })
        },
      }, label)
    }
    const RemoteWorkspaceAction = createRemoteWorkspaceAction(React, portal)
    const RemoteProgressView = createRemoteProgressView(React)
    const RemoteSessionHeaderAction = createRemoteSessionHeaderAction(React, portal)
    const inject = [
      'connection', 'slots', 'locale', 'workspaces', 'sessions',
    ]

    function RemoteModeAction(props: {
      wide: boolean
      control: <T>(endpoint: string, payload?: unknown) => Promise<T>
      statusFeed: StatusFeed<RemoteStatus>
      t: Translate
    }): unknown {
      const { t } = props
      const [open, setOpen] = React.useState(false)
      const [status, setStatus] = React.useState<RemoteStatus | undefined>(undefined)
      const [devices, setDevices] = React.useState<RemoteDevice[]>([])
      const [hostRegistrationCode, setHostRegistrationCode] = React.useState('')
      const [email, setEmail] = React.useState('')
      const [password, setPassword] = React.useState('')
      const hostVerification = useAccountVerification(React, status?.serverUrl)
      const [busy, setBusy] = React.useState(false)
      const [progress, setProgress] = React.useState<RemoteConnectionProgress | undefined>(undefined)
      const progressRun = React.useRef(0)
      const [error, setError] = React.useState<string | undefined>(undefined)
      const [supported, setSupported] = React.useState(true)

      const refresh = async (): Promise<void> => {
        const [nextStatus, nextDevices] = await Promise.all([
          props.control<RemoteStatus>('status'),
          props.control<RemoteDevice[]>('devices').catch(() => []),
        ])
        setStatus(nextStatus)
        setDevices(nextDevices)
      }

      const refreshStatus = async (): Promise<void> => {
        setStatus(await props.control<RemoteStatus>('status'))
      }

      React.useEffect(() => {
        void refresh().catch(reason => {
          setError(messageOf(reason, t))
          setSupported(false)
        })
      }, [])

      React.useEffect(() => {
        // While the chooser is open the pushed status keeps the Host account
        // line and the connection progress current; the subscription replays
        // the latest status immediately, so no initial read is needed.
        if (!open) return
        return props.statusFeed.subscribe(setStatus)
      }, [open])

      const switchMode = async (mode: 'local' | 'remote', targetDeviceId?: string): Promise<void> => {
        setBusy(true)
        setError(undefined)
        try {
          const action = (): Promise<RemoteStatus> => props.control<RemoteStatus>('mode.set', { mode, ...(targetDeviceId === undefined ? {} : { targetDeviceId }) })
          if (mode === 'remote' && targetDeviceId !== undefined) {
            setStatus(await runConnectHostProgress(
              status?.preferredTransports,
              targetDeviceId,
              props.control,
              { label: 'remoteProgressSwitchingWorkspace', detail: 'remoteProgressSwitchingWorkspaceDetail' },
              setProgress,
              progressRun,
              action,
              connectedProgress,
            ))
          } else {
            setStatus(await action())
          }
          window.location.reload()
        } catch (reason) {
          setError(messageOf(reason, t))
          setBusy(false)
        }
      }

      const loginHost = async (): Promise<void> => {
        if (hostVerification.pending ? !hostVerification.ready : email.trim() === '' || password === '') return
        setBusy(true)
        setError(undefined)
        try {
          await props.control('host.account.login', { email: email.trim(), password, verification: hostVerification.verification })
          hostVerification.clear()
          await refreshStatus()
        } catch (reason) {
          if (!hostVerification.handle(reason)) setError(messageOf(reason, t))
        } finally {
          setPassword('')
          setBusy(false)
        }
      }

      const registerHostWithCode = async (): Promise<void> => {
        if (hostRegistrationCode.trim() === '') return
        setBusy(true)
        setError(undefined)
        try {
          await props.control('host.registration-code.submit', { code: hostRegistrationCode.trim() })
          setHostRegistrationCode('')
          await refreshStatus()
        } catch (reason) {
          setError(messageOf(reason, t))
        } finally {
          setBusy(false)
        }
      }

      const label = status?.mode === 'remote'
        ? t('remoteTarget', { name: status.target?.name ?? t('host') })
        : t('local')
      if (!supported) return null
      return React.createElement(React.Fragment, null,
        React.createElement('button', {
          type: 'button',
          className: 'dshRemoteModeButton',
          title: t('switchTarget'),
          'aria-label': t('switchTarget'),
          onClick: () => setOpen(true),
        }, React.createElement('span', { 'aria-hidden': true }, '◎'), props.wide
          ? React.createElement('span', null, label)
          : null),
        open ? renderBodyPortal(portal, React.createElement('div', { className: 'dshRemoteBackdrop', role: 'presentation', onMouseDown: (event: MouseEvent) => { if (event.target === event.currentTarget) setOpen(false) } },
          React.createElement('section', {
            className: 'dshRemoteDialog',
            role: 'dialog',
            'aria-modal': true,
            'aria-label': t('harnessTarget'),
          },
          React.createElement('div', { className: 'dshRemoteHeader' },
            React.createElement('strong', null, t('harnessTarget')),
            React.createElement('button', { type: 'button', onClick: () => setOpen(false), 'aria-label': t('close') }, '×')),
          React.createElement('button', {
            type: 'button',
            disabled: busy || status?.mode === 'local',
            onClick: () => void switchMode('local'),
          }, t('thisMachineLocal')),
          React.createElement('div', { className: 'dshRemoteDevices' }, devices.length === 0
            ? React.createElement('p', null, t('noRemoteHosts'))
            : devices.map(device => React.createElement('button', {
              type: 'button',
              key: device.deviceId,
              disabled: busy || !device.online || status?.target?.deviceId === device.deviceId,
              onClick: () => void switchMode('remote', device.deviceId),
            }, `${device.name} · ${t(device.online ? 'online' : 'offline')}`))),
          React.createElement(RemoteProgressView, { progress, t }),
          status?.hostAuthorizationAvailable && status.host !== undefined
            ? React.createElement('div', { className: 'dshRemoteHostAccount' },
              React.createElement('strong', null, t('thisMachineHost')),
              React.createElement('p', null, status.host.online
                ? status.host.account === undefined ? t('connected') : t('connectedAs', { account: status.host.account })
                : status.host.accountRequired
                  ? t('hostSignInHint')
                  : status.host.error === undefined
                    ? t('checkingHost')
                    : t('hostUnavailable', { error: connectionErrorMessage(status.host.error, t) })),
              status.host.accountRequired ? React.createElement('div', { className: 'dshRemoteLogin' },
                hostVerification.fields(t, busy, React.createElement('input', {
                  type: 'email',
                  value: email,
                  disabled: busy,
                  autoComplete: 'username',
                  placeholder: t('serverAccountEmail'),
                  'aria-label': t('serverAccountEmail'),
                  onChange: (event: Event) => setEmail((event.target as HTMLInputElement).value),
                }),
                React.createElement('input', {
                  type: 'password',
                  value: password,
                  disabled: busy,
                  autoComplete: 'current-password',
                  placeholder: t('password'),
                  'aria-label': t('serverAccountPassword'),
                  onChange: (event: Event) => setPassword((event.target as HTMLInputElement).value),
                })),
                React.createElement('button', {
                  type: 'button',
                  disabled: busy || (hostVerification.pending ? !hostVerification.ready : email.trim() === '' || password === ''),
                  onClick: () => void loginHost(),
                }, t(busy ? 'signingIn' : 'signInRegisterHost')),
                React.createElement('input', {
                  value: hostRegistrationCode,
                  disabled: busy,
                  autoComplete: 'one-time-code',
                  placeholder: t('hostRegistrationCode'),
                  'aria-label': t('hostRegistrationCode'),
                  onChange: (event: Event) => setHostRegistrationCode((event.target as HTMLInputElement).value),
                }),
                React.createElement('button', {
                  type: 'button',
                  disabled: busy || hostRegistrationCode.trim() === '',
                  onClick: () => void registerHostWithCode(),
                }, t(busy ? 'registering' : 'useRegistrationCode'))) : null)
            : null,
          error === undefined ? null : React.createElement('p', { className: 'dshRemoteError', role: 'alert' }, error))))
          : null)
    }

    function apply(ctx: {
      connection: { rpc: { call(channel: string, endpoint: string, payload: unknown, signal?: AbortSignal): Promise<ControlResult> }; reconnect?(): void }
      effect(effect: () => (() => void), label: string): void
      inject(services: string[], callback: (ctx: {
        effect(effect: () => (() => void), label: string): void
        get<T = unknown>(name: string): T | undefined
      }) => void): void
      get<T = unknown>(name: string): T | undefined
      workspaces: WorkspacesClientServiceLike
      sessions: SessionsClientServiceLike
      locale: {
        bind(namespace: string): Translate
        getLocale(): { active: 'zh' | 'en' }
        register(namespace: string, dictionaries: { zh: typeof zh; en: typeof en } & Record<string, Record<LocaleKey, string>>): () => void
      }
      slots: {
        inject(name: string, factory: () => unknown): void
        register(options: Record<string, unknown>, component: unknown): unknown
      }
    }): void {
      if (window.__DS_HARNESS_REMOTE_CLIENT_ACTIVE__) return
      window.__DS_HARNESS_REMOTE_CLIENT_ACTIVE__ = true
      readyPluginSessions(ctx.sessions)
      ctx.effect(() => () => { window.__DS_HARNESS_REMOTE_CLIENT_ACTIVE__ = false }, 'ds-harness-remote: client singleton')
      ctx.effect(() => () => {
        if (pluginRouteFetch !== undefined && window.fetch === pluginRouteFetch) window.fetch = originalPluginFetch
      }, 'ds-harness-remote: plugin route fetch')

      const t = ctx.locale.bind(localeNamespace)
      const remoteOpenListeners = new Set<() => void>()
      const openRemote = (): void => { for (const listener of remoteOpenListeners) listener() }
      const subscribeOpen = (listener: () => void): (() => void) => {
        remoteOpenListeners.add(listener)
        return () => { remoteOpenListeners.delete(listener) }
      }
      // Entry style shared by the settings page and the sidebar entry, so the
      // toggle moves the entry without a reload.
      let sidebarEntryStyle: SidebarEntryStyle = DEFAULT_SIDEBAR_ENTRY
      const sidebarEntryListeners = new Set<() => void>()
      const sidebarEntry: SidebarEntryPreference = {
        read: () => sidebarEntryStyle,
        subscribe: (listener) => {
          sidebarEntryListeners.add(listener)
          return () => { sidebarEntryListeners.delete(listener) }
        },
        publish: (style) => {
          if (style === sidebarEntryStyle) return
          sidebarEntryStyle = style
          for (const listener of sidebarEntryListeners) listener()
        },
      }
      let taskNotificationsEnabled = true
      const taskNotificationListeners = new Set<() => void>()
      const taskNotifications: TaskNotificationsPreference = {
        read: () => taskNotificationsEnabled,
        subscribe: listener => {
          taskNotificationListeners.add(listener)
          return () => { taskNotificationListeners.delete(listener) }
        },
        publish: enabled => {
          if (enabled === taskNotificationsEnabled) return
          taskNotificationsEnabled = enabled
          for (const listener of [...taskNotificationListeners]) listener()
        },
      }
      let remoteToolsEnabled: boolean | undefined
      const remoteToolsListeners = new Set<() => void>()
      const remoteTools: RemoteToolsPreference = {
        read: () => remoteToolsEnabled,
        subscribe: (listener) => {
          remoteToolsListeners.add(listener)
          return () => { remoteToolsListeners.delete(listener) }
        },
        publish: (enabled) => {
          if (enabled === remoteToolsEnabled) return
          remoteToolsEnabled = enabled
          for (const listener of [...remoteToolsListeners]) listener()
        },
      }
      // Cross-plugin navigation to this bundle's configuration page exists
      // only while the current Peer may use the Plugins page, so the popup
      // gates its settings entry on live presence instead of dead-clicking.
      let pluginNavigationAvailable = false
      const pluginNavigationListeners = new Set<() => void>()
      const setPluginNavigationAvailable = (available: boolean): void => {
        if (pluginNavigationAvailable === available) return
        pluginNavigationAvailable = available
        for (const listener of [...pluginNavigationListeners]) listener()
      }
      ctx.inject(['pluginNavigation'], navigationContext => {
        navigationContext.effect(() => {
          setPluginNavigationAvailable(true)
          return () => setPluginNavigationAvailable(false)
        }, 'ds-harness-remote: plugin navigation presence')
      })
      let controlRouteRetryAfter = 0
      let controlRouteBackoffIndex = 0
      const shareControlRead = coalesceControlReads()
      const sharedControlReadKey = (endpoint: string, payload: unknown, signal?: AbortSignal): string | undefined => {
        if (signal !== undefined) return undefined
        if (endpoint !== 'status' && endpoint !== 'settings.get') return undefined
        if (payload === undefined) return endpoint
        if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return undefined
        return Object.keys(payload).length === 0 ? endpoint : undefined
      }
      const control = <T,>(endpoint: string, payload: unknown = {}, signal?: AbortSignal): Promise<T> => {
        // Components that mount together read the same startup state; one
        // in-flight read serves all of them instead of repeating the RPC.
        return shareControlRead(sharedControlReadKey(endpoint, payload, signal), async (): Promise<T> => {
          if (endpoint === 'status' && (isHostcTunnel || Date.now() < controlRouteRetryAfter)) {
            return controlRouteUnavailableStatus() as T
          }
          let result: ControlResult
          try {
            result = await ctx.connection.rpc.call(CONTROL_RPC_PREFIX, endpoint, payload, signal)
            controlRouteRetryAfter = 0
            controlRouteBackoffIndex = 0
          } catch (reason) {
            if (!isMissingControlRoute(reason)) throw reason
            const delayMs = controlRouteBackoffStepsMs[Math.min(controlRouteBackoffIndex, controlRouteBackoffStepsMs.length - 1)]!
            controlRouteBackoffIndex += 1
            controlRouteRetryAfter = Date.now() + delayMs
            if (endpoint === 'status') return controlRouteUnavailableStatus() as T
            throw new ControlRouteUnavailableError(t('remoteControlUnavailable'))
          }
          return unwrapControlResult(result, t('remoteRequestFailed')) as T
        })
      }
      // One pushed status stream feeds every Host-status render in this page.
      // Hosts without the event stream keep answering the unary status control
      // call, which the feed itself polls at the interval this replaced.
      const statusFeed: StatusFeed<RemoteStatus> = isHostcTunnel
        ? { getSnapshot: () => undefined, subscribe: () => () => {}, close: () => {} }
        : createStatusFeed<RemoteStatus>({
          url: STATUS_STREAM_PATH.slice(1),
          readStatus: () => control<RemoteStatus>('status'),
          onFallback: reason => {
            console.warn('ds-harness-remote: status event stream unavailable, polling status instead:', reason)
          },
        })
      ctx.inject(['fileUpload'], uploadContext => {
        const service = uploadContext.get<UploadService>('fileUpload')
        if (service === undefined || isHostcTunnel || typeof originalPluginFetch !== 'function') return
        uploadContext.effect(() => installRemoteUploadCarrier(service, statusFeed, originalPluginFetch.bind(window), document.baseURI, t),
          'ds-harness-remote: attachment upload carrier')
      })
      ctx.effect(() => () => statusFeed.close(), 'ds-harness-remote: status stream')
      ctx.effect(() => subscribeRemoteRecovery(statusFeed, () => ctx.connection.reconnect?.()), 'ds-harness-remote: carrier recovery')
      if (!isHostcTunnel) ctx.inject(['contextMenus'], menuContext => {
        const menus = menuContext.get<WorkspaceDownloadMenus>('contextMenus')
        if (typeof menus?.register !== 'function') return
        menuContext.effect(() => installWorkspaceDownload(menus, statusFeed, control, t), 'ds-harness-remote: stream original files')
      })
      ctx.inject(['uiConversation', 'sidebarRight'], previewContext => {
        const conversation = previewContext.get<MessageFileConversation>('uiConversation')
        const sidebar = previewContext.get<MessageFileSidebar>('sidebarRight')
        if (typeof conversation?.binding !== 'function' || typeof sidebar?.openResource !== 'function') return
        previewContext.effect(() => installMessageFilePreview(statusFeed, conversation, sidebar), 'ds-harness-remote: message file preview')
      })
      ctx.effect(() => {
        let disposed = false
        let unsubscribeWorkspaces: (() => void) | undefined
        let unsubscribeSessions: (() => void) | undefined
        let selection: RemoteWorkspaceSelection | undefined
        let selectionScope: string | undefined
        let opening = false

        const reconcile = (): void => {
          if (disposed || opening || selection === undefined) return
          const pending = selection
          const workspaceSnapshot = ctx.workspaces.list.getSnapshot()
          if (!workspacesReady(workspaceSnapshot)
            || !workspaceSnapshot.items.some(workspace => workspace.workspaceId === pending.workspaceId)) return
          const sessionSnapshot = ctx.sessions.list.getSnapshot()
          const listed = pending.sessionId !== undefined && sessionSnapshot.ids.includes(pending.sessionId)
          if (pending.sessionId !== undefined && !listed && sessionSnapshot.phase !== 'ready') return

          if (pending.exact && listed && !workspaceSnapshot.items.some(w => w.workspaceId === pending.workspaceId
            && pending.sessionId && w.sessionIds?.includes(pending.sessionId))) return
          opening = true
          unsubscribeWorkspaces?.()
          unsubscribeSessions?.()
          unsubscribeWorkspaces = undefined
          unsubscribeSessions = undefined
          // 0.2 separates Workspace data from UI navigation. Let its single
          // mainReference owner release the previous selection on every open.
          const navigation = ctx.get<UiWorkspaceClientServiceLike>('uiWorkspace')
          const connectWorkspace = (workspaceId: string): Promise<string> => navigation !== undefined
            ? navigation.connectWorkspace(workspaceId)
            : ctx.workspaces.connectWorkspace(workspaceId)
          const { notification, ...selectionToConsume } = pending
          // A workspace default must never stand in for the notification or exact target.
          const open = listed ? Promise.resolve(pending.sessionId!)
            : notification ? Promise.reject(new Error('Session unavailable'))
              : connectWorkspace(pending.workspaceId).then(connectedId => pending.exact ? pending.sessionId! : connectedId)
          void open.then(async sessionId => {
            if (disposed) return
            if (pending.exact) {
              const latest = await control<RemoteStatus>('status')
              if (disposed || !exactSessionReady(pending, selectionScope, latest,
                ctx.workspaces.list.getSnapshot(), ctx.sessions.list.getSnapshot().ids)) return
            }
            await openListedSession(sessionId, ctx.workspaces, ctx.sessions, navigation)
            if (disposed) return
            window.sessionStorage.removeItem(pendingWorkspaceSelectionKey)
            await acknowledgeOpenedNotification(notification, pending.targetDeviceId, sessionId, statusFeed.getSnapshot(), control)
            await control('workspace.selection.consume', selectionToConsume).catch(() => undefined)
          }).catch(() => {
            if (disposed) return
            if (notification) {
              window.sessionStorage.removeItem(pendingWorkspaceSelectionKey)
              window.alert(t('taskNotifyOpenFailed'))
            } else console.warn('remote workspace selection failed')
          })
        }

        let statusHandled = false
        const unsubscribeStatus = statusFeed.subscribe(status => {
          if (disposed || statusHandled || status.controlUnavailable === true) return
          statusHandled = true
          const pending = status.workspaceSelection?.exact ? status.workspaceSelection
            : mergePendingWorkspaceSelection(status.workspaceSelection, storedWorkspaceSelection())
          if (pending?.exact && (status.backend !== pending.backend || !pending.sessionId)) return
          if (disposed || status.mode !== 'remote' || pending === undefined
            || status.target?.deviceId !== pending.targetDeviceId) return
          selection = pending
          selectionScope = status.agentScope
          unsubscribeWorkspaces = ctx.workspaces.list.subscribe(reconcile)
          unsubscribeSessions = ctx.sessions.list.subscribe(reconcile)
          reconcile()
        })

        return () => {
          disposed = true
          unsubscribeStatus()
          unsubscribeWorkspaces?.()
          unsubscribeSessions?.()
        }
      }, 'ds-harness-remote: resume selected workspace')
      // Add Remote Hosts as an @ mention source through Harness' input-trigger
      // service. The source owns only discovery and target switching; it never
      // serializes a host into the prompt or writes session state.
      const RemoteMentionIcon = (props: { size?: number; color?: string }): unknown => React.createElement('svg', {
        width: props.size ?? 18,
        height: props.size ?? 18,
        viewBox: '0 0 16 16',
        fill: 'none',
        stroke: props.color ?? 'currentColor',
        strokeWidth: 1,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': true,
        className: 'dshRemoteComputerIcon',
      }, React.createElement('rect', { x: 1.5, y: 2.5, width: 13, height: 9, rx: 1.5 }),
        React.createElement('path', { d: 'M5 14h6M8 11.5v2.5' }))
      ctx.inject(['inputTriggers'], inputContext => {
        inputContext.effect(() => {
          const inputTriggers = inputContext.get<InputTriggersServiceLike>('inputTriggers')
            ?? (inputContext as unknown as { inputTriggers?: InputTriggersServiceLike }).inputTriggers
          if (typeof inputTriggers?.registerSource !== 'function') return () => {}
          return installRemoteHostMentionSource({
            inputTriggers,
            control,
            statusFeed,
            remoteTools,
            t,
            icon: RemoteMentionIcon,
            isHostcTunnel,
          })
        }, 'ds-harness-remote: host mention source')
      })
      ctx.effect(() => ctx.locale.register(localeNamespace, { zh, en, ru, uk }), 'ds-harness-remote: dictionaries')
      ctx.effect(() => installStyle(clientModuleId), 'ds-harness-remote: client styles')
      ctx.effect(() => installHeaderOverlayClearance(), 'ds-harness-remote: titlebar overlay clearance')
      ctx.effect(() => installTerminalAvailabilityNotice(statusFeed, t), 'ds-harness-remote: terminal availability notice')
      if (!isHostcTunnel) {
        ctx.effect(() => installTaskNotifications({
          statusFeed,
          control,
          sessions: ctx.sessions,
          workspaces: ctx.workspaces,
          uiWorkspace: () => ctx.get<UiWorkspaceClientServiceLike>('uiWorkspace'),
          preference: taskNotifications,
          t,
        }), 'ds-harness-remote: task notifications')
      }
      if (isHostcTunnel) {
        const linkProps = { target: '_blank', rel: 'noopener noreferrer' }
        const dismissedKey = 'ds-harness-remote.web-footer.dismissed'
        const dismissedCookie = '__Host-dsh-remote-web-footer-dismissed=1'
        const dismissalSeconds = 3 * 24 * 60 * 60
        function WebFooter(): unknown {
          const [dismissed, setDismissed] = React.useState(() => {
            try {
              if (document.cookie.split(';').some(value => value.trim() === dismissedCookie)) return true
            } catch { /* The browser may block cookies. */ }
            try {
              const stored = window.localStorage.getItem(dismissedKey)
              return stored === '1' || Number(stored) > Date.now()
            }
            catch { return false }
          })
          if (dismissed) return null
          const dismiss = (): void => {
            setDismissed(true)
            try {
              document.cookie = `${dismissedCookie}; Path=/; Max-Age=${dismissalSeconds}; Secure; SameSite=Strict`
            } catch { /* Fall back to this tunnel's local storage. */ }
            try { window.localStorage.setItem(dismissedKey, String(Date.now() + dismissalSeconds * 1000)) }
            catch { /* Storage is optional for dismissal in the current page. */ }
          }
          return renderBodyPortal(portal, React.createElement('footer', { className: 'dshRemoteWebFooter' },
            React.createElement('a', { ...linkProps, href: 'https://github.com/liguobao/ds-harness-remote' }, 'ds-harness-remote'),
            ' · ',
            React.createElement('a', { ...linkProps, href: 'https://dsh.r2049.cn' }, '会员计划'),
            React.createElement('button', { type: 'button', onClick: dismiss, 'aria-label': t('close') },
              React.createElement('svg', { width: 10, height: 10, viewBox: '0 0 12 12', 'aria-hidden': true },
                React.createElement('path', { d: 'M3 3l6 6m0-6L3 9', fill: 'none', stroke: 'currentColor', strokeWidth: 1.4, strokeLinecap: 'round' })))))
        }
        ctx.slots.inject('shell.overlay', () => ctx.slots.register({
          name: 'shell.overlay',
          id: 'ds-harness-remote-web-footer',
        }, WebFooter))
      }
      let agentStreamSeq = 0
      const openAgentStream: AgentStreamOpener | undefined = isHostcTunnel || typeof originalPluginFetch !== 'function' || typeof document === 'undefined'
        ? undefined
        : async (payload, onFrame, signal) => {
          const rpcId = `agents-stream-${++agentStreamSeq}`
          const response = await originalPluginFetch(
            new URL(`${CONTROL_RPC_PREFIX.slice(1)}/${AGENT_STREAM_ENDPOINT}`, document.baseURI),
            {
              method: 'POST',
              credentials: 'same-origin',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ type: 'client-request', rpcId, method: AGENT_STREAM_ENDPOINT, payload }),
              signal,
            },
          )
          if (!response.ok || !response.body) {
            const fatal = response.status === 400 || response.status === 403 || response.status === 404
            throw Object.assign(new Error(`Stream unavailable (${response.status})`), fatal ? { fatal: true, status: response.status } : { status: response.status })
          }
          const reader = response.body.getReader()
          const decoder = new TextDecoder()
          const MAX_NDJSON_BUFFER_CHARS = 2 * 1024 * 1024
          let buffer = ''
          try {
            while (!signal.aborted) {
              const { value, done } = await reader.read()
              if (done || signal.aborted) break
              buffer += decoder.decode(value, { stream: true })
              let newline = buffer.indexOf('\n')
              while (newline >= 0) {
                const line = buffer.slice(0, newline)
                buffer = buffer.slice(newline + 1)
                const frame = parseAgentStreamFrame(line)
                if (frame) onFrame(frame)
                newline = buffer.indexOf('\n')
              }
              if (buffer.length > MAX_NDJSON_BUFFER_CHARS) {
                throw new Error('Stream frame exceeded maximum line size')
              }
            }
          } finally {
            await reader.cancel().catch(() => undefined)
          }
        }
      const openAgents = agentWorkbenchEnabled && !isHostcTunnel
        ? installAgents(ctx, React, control, statusFeed, t, taskNotifications, openRemote, openAgentStream)
        : undefined
      const nativeTitlebar = document.documentElement.hasAttribute('data-windows-titlebar')
        || document.documentElement.dataset.platform === 'darwin'
      const headerSlot = nativeTitlebar ? 'shell.overlay' : 'conversation.session.header.utilities'
      ctx.slots.inject(headerSlot, () => ctx.slots.register({
        name: headerSlot,
        id: 'ds-harness-remote-global-context',
        order: 20,
        locale: localeNamespace,
        inject: () => ({ control, statusFeed, onSignIn: openRemote, inline: !nativeTitlebar }),
      }, RemoteSessionHeaderAction))
      ctx.slots.inject('sidebar.footer.action', () => ctx.slots.register({
        name: 'sidebar.footer.action',
        id: 'ds-harness-remote-workspace',
        // Shared footer ordering: integrations (chat import 20) and device
        // entries (mobile 40) sort after this workspace entry, which stays the
        // leftmost seat of the row.
        order: 0,
        locale: localeNamespace,
        inject: () => ({
          control,
          statusFeed,
          subscribeOpen,
          openAgents,
          openSettings: () => {
            ctx.get<{ openBundle?: (packageName: string) => void }>('pluginNavigation')?.openBundle?.('ds-harness-remote')
          },
          pluginNavigation: {
            available: () => pluginNavigationAvailable,
            subscribe: (listener: () => void) => {
              pluginNavigationListeners.add(listener)
              return () => { pluginNavigationListeners.delete(listener) }
            },
          },
          preferredQrProvider: ctx.locale.getLocale().active === 'zh' ? 'zhihu' : 'github',
          sidebarEntry,
          portal,
        }),
      }, RemoteWorkspaceAction))
      // rc.1 Plugins-page configuration surfaces. `plugins.item` is reserved
      // for the official settings companion packages (the Plugins page renders
      // its registrants inside the Official group, so a third-party card there
      // reads as an official plugin) — a bundle's configuration belongs in the
      // two config slots below instead.
      // Row-scoped: keyed `<package>#<row id>` from the bundle's own patch
      // (`cordis.patch.yml` row `ds-harness-remote`).
      ctx.slots.inject('plugins.row.config', () => ctx.slots.register({
        name: 'plugins.row.config',
        key: 'ds-harness-remote#ds-harness-remote',
        locale: localeNamespace,
        inject: () => ({
          control,
          statusFeed,
          onSignIn: openRemote,
          preferredQrProvider: ctx.locale.getLocale().active === 'zh' ? 'zhihu' : 'github',
          sidebarEntry,
          remoteTools,
          taskNotifications,
        }),
      }, RemotePluginOptions))
      // Bundle-scoped: installed-bundle details resolve configuration by
      // package name.
      ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
        name: 'plugins.bundle.config',
        key: 'ds-harness-remote',
        locale: localeNamespace,
        inject: () => ({
          control,
          statusFeed,
          onSignIn: openRemote,
          preferredQrProvider: ctx.locale.getLocale().active === 'zh' ? 'zhihu' : 'github',
          sidebarEntry,
          remoteTools,
          taskNotifications,
        }),
      }, RemotePluginOptions))
      // Top-of-page shortcut to the configuration card. Reused on a bundle's
      // and a single row's page (the bundle's README moved the card far down).
      ctx.slots.inject('plugins.detail.actions', () => ctx.slots.register({
        name: 'plugins.detail.actions',
        id: 'ds-harness-remote-settings-link',
        order: 30,
        locale: localeNamespace,
        inject: () => ({}),
      }, RemotePluginSettingsAction))
    }

    function pluginSubjectPackageName(subject: unknown): string | undefined {
      if (typeof subject !== 'object' || subject === null) return undefined
      const pkg = (subject as { pkg?: unknown }).pkg
      if (typeof pkg !== 'object' || pkg === null) return undefined
      const name = (pkg as { name?: unknown }).name
      return typeof name === 'string' ? name : undefined
    }

    function isMissingControlRoute(reason: unknown): boolean {
      return reason instanceof Error
        && reason.message.startsWith(`transport failure for ${CONTROL_RPC_PREFIX}/`)
        && (reason.message.endsWith(': HTTP 404') || reason.message.endsWith(': HTTP 405'))
    }

    module.exports.apply = apply
    module.exports.inject = inject
    return module.exports
  },
})
