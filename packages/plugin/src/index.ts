import type { MessageFileAttachment } from './message-file-attachment.js'
import { resolveDshWebRuntime } from './dsh-web-host.js'
import type { TransferServices } from './session-transfer.js'
import type { Context } from '@deepseek-ai/cordis'
// Type-only: pulls the `ctx.settings` Context merge and the rc.1 forms type.
import type { SettingsForms } from '@deepseek-ai/dsh-settings'
import { ClientModeRuntime, type HostConnectionHandle } from './client-runtime.js'
import {
  Config,
  entryConfigSchema,
  resolveConfig,
  type Config as ConfigShape,
  type ConfigInput,
  type EntryConfig,
  type ResolvedConfig,
} from './config.js'
import { observeWebRoutes } from './plugin-http.js'
import { RemoteRpcCatalog } from './remote-rpc-plugins.js'
import { storedRemoteRpcAllowlist } from './remote-rpc-allowlist.js'
import { PluginControlRuntime, type PluginSettingsBinding } from './control-runtime.js'
import type { HostWebServerLike } from './control-route.js'
import {
  IdentityStore,
  prepareDefaultIdentityDirectory,
  resetDefaultIdentityRoles,
  serverStorageDirectory,
} from './identity-store.js'
import { basename, dirname } from 'node:path'
import { HostLogStore, resolveHostLogPath } from './host-log-store.js'
import { SafeLogger, type LogLevel } from './logging.js'
import { safeStartupError } from './safe-error.js'
import { HostPluginRuntime } from './service.js'
import { bindHarnessTaskEvents } from './attention-tracker.js'
// Cross-device model sharing: the lending side plus the borrow coordinator.
import {
  ModelShareHost,
  ModelShareStoreFile,
  type LlmLike,
  type LlmRegistryLike,
  type HostLendingPolicy,
} from './model-share/index.js'
import { BorrowerCoordinator } from './model-share/borrower-coordinator.js'
import type { ScheduleCreateService } from './harness-remote-bridge.js'
import { ClientServerApi } from './server-api.js'
import { ServerCredentialStore } from './server-credentials.js'
import type { LocalTypertGateway, TypertGatewayLike } from './typert-gateway-contract.js'
import { subprocessTerminalSpawner, type HostSubprocessLike } from './codex-workspace-bridge.js'
import { TypertGatewaySwitch } from './typert-gateway-switch.js'
import { createPluginRouteDispatcher, type PluginRouteConnectionLike } from './plugin-route-dispatcher.js'
import { installRemoteDiscoveryTools } from './remote-tools.js'
import { runHmrSafe, type HmrContextLike } from './hmr-safe-settings.js'
import { harnessIdleGuard, harnessOnly } from './idle-upgrade.js'
import { PluginUpdateChecker } from './update-check.js'
import { LocalPluginUpgrade, type PluginManagerUpdate } from './plugin-self-update.js'
import { assertRemoteEventSource } from './tui-event-source.js'
import {
  createOwnerPeerFactory,
  ownerPeerConstructor,
  type OwnerPeerLike,
  type OwnerPeerServiceLike,
} from './owner-peer.js'

declare module '@deepseek-ai/cordis' {
  interface Context {
    dsHarnessRemote: HostPluginRuntime
    dsHarnessRemoteClient: ClientModeRuntime
    typertGateway: TypertGatewayLike
  }
}

export const name = 'ds-harness-remote'
export { Config }

// The unscoped dsh-remote package belongs to another publisher. A bare name
// cannot establish ownership of a legacy local alias, so leave it unchanged.
const legacyLoaderModuleNames = new Set(['@dsh-remote/plugin'])
// Settings-registry generation (≤0.1.6). The branded `SettingsNamespace` type
// was removed with the registry in rc.1, so the literals stay plain strings.
const pluginSettingsNamespace = 'ds-harness-remote'

/** Fallback entry id when the Loader cannot locate this plugin's entry. */
const DEFAULT_ENTRY_ID = 'ds-harness-remote'
/** Root include entry id prefixing every profile row's Loader path id. */
const INCLUDE_ENTRY_PREFIX = 'include:'

/**
 * ≤0.1.6 settings registry seam (removed by DSH 0.1.7-rc.1, DSH-0.1.7-RC1-04).
 * Kept structural so the plugin can still activate on the registry generation
 * while `ctx.settings` types only describe the rc.1 `SettingsForms` face.
 */
interface LegacySettingsScopeLike {
  get(): ConfigInput
  replace(section: Config): Promise<unknown>
}

interface LegacySettingsProviderLike {
  register(ns: string, schema: unknown, options: {
    base?: ConfigInput
    applies?: 'live' | 'restart'
    validate?: (value: ConfigInput) => void
  }): LegacySettingsScopeLike
}

/** Union of the two settings service generations this plugin must activate on. */
type SettingsServiceLike = SettingsForms | LegacySettingsProviderLike

interface LoaderEntryLike {
  id: string
  options: {
    id: string
    name?: string
    disabled?: boolean | null
  }
}

interface LoaderLike {
  entries(): Iterable<LoaderEntryLike>
  locate?(fiber?: unknown): string | undefined
  update(id: string, options: { disabled?: boolean | null }): unknown
}

interface DshWebServerPortLike {
  port?: number
}


export function apply(ctx: Context, entry: EntryConfig | ConfigShape | undefined = undefined): void {
  ctx.inject(['webServer'], observeWebRoutes)
  const readConfig = (): ConfigInput => readEntryConfig(entry)
  const entryId = locateEntryId(ctx)
  // rc.1 (DSH-0.1.7-RC1-04): the settings-namespace registry is gone. The
  // plugin declares its editable fields as the entry's volatile Cordis Config
  // (config.ts) and only records its page policy here (`auto: false` — the
  // plugin ships its own card); values persist in the active profile's
  // `cordis.patch.yml` under this entry id.
  //
  // Only the rc.1 `SettingsForms` face has `configure`. On the ≤0.1.6 registry
  // generation `register` owns the page policy (see `activate`), so feature
  // detection keeps the retired call from throwing during activation.
  ctx.inject(['settings'], (settingsContext) => {
    const settings = settingsContext.settings
    if (isLegacySettingsProvider(settings)) return
    settingsContext.effect(() => settings.configure({ auto: false }, ctx.fiber))
  })
  // The default entry uses the browser/Desktop Host connection service.
  // The separate dsh-TUI entry starts through applyTuiHost.
  const activateWhenCarrierReady = async (runtimeContext: Context): Promise<void> => {
    const gateway = runtimeContext.get('typertGateway') as TypertGatewayLike
    const connection = runtimeContext.get('connection') as HostConnectionHandle | undefined
    let disposePendingControl: (() => Promise<void>) | undefined
    const installPendingControl = async (): Promise<void> => {
      if (connection === undefined || disposePendingControl !== undefined) return
      let identityDirectory = new IdentityStore().directory
      let storageError: unknown
      try {
        identityDirectory = await prepareDefaultIdentityDirectory()
      } catch (error) {
        storageError = error
      }
      if (!isFiberActive(runtimeContext)) return
      const pendingLogStore = createHostLogStore(runtimeContext)
      const pendingLogger = createSafeLogger(runtimeContext, pendingLogStore, () => readSafeLogLevel(readConfig, 'info'))
      let configError: unknown
      let pendingConfig: ResolvedConfig
      try {
        pendingConfig = resolveConfig(readConfig())
      } catch (error) {
        configError = error
        pendingConfig = resolveFallbackConfig(readConfig)
      }
      disposePendingControl = runtimeContext.effect(() => {
        const control = new PluginControlRuntime(
          pendingConfig,
          identityDirectory,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          true,
          pendingLogStore,
        )
        const failure = storageError ?? configError
        if (failure !== undefined) {
          pendingLogger.error('Remote plugin startup failed', safeStartupError(failure))
          control.setStartupFailure(failure, { storageAvailable: storageError === undefined })
        }
        const dispose = mountControlRoute(runtimeContext, control, connection, error => {
          pendingLogger.error('Remote control route registration failed', safeStartupError(error))
        })
        return async () => {
          await dispose()
          await pendingLogStore.flush()
        }
      }, 'ds-harness-remote pending control')
    }
    const startActiveRuntime = async (activeContext: Context): Promise<void> => {
      await disposePendingControl?.()
      disposePendingControl = undefined
      await activate(activeContext, readConfig, entryId, false, ctx)
    }
    if (new TypertGatewaySwitch(gateway).supportsCarrier()) {
      return startActiveRuntime(runtimeContext)
    }
    await installPendingControl()
  }

  ctx.inject(['settings', 'connection', 'typertGateway'], activateWhenCarrierReady)
}

/** Start the shared Host runtime from the separate dsh-TUI package. */
export function applyTuiHost(
  ctx: Context,
  entry: EntryConfig | ConfigShape | undefined,
): void {
  const readConfig = (): ConfigInput => readEntryConfig(entry)
  const entryId = locateEntryId(ctx)
  ctx.inject(['settings', 'typertGateway'], async runtimeContext => {
    const gateway = runtimeContext.get('typertGateway') as TypertGatewayLike
    if (!new TypertGatewaySwitch(gateway).supportsCarrier()) {
      throw new Error('dsh-TUI Remote requires the official Typert Gateway carrier.')
    }
    await activate(runtimeContext, readConfig, entryId, true, ctx)
  })
}

async function activate(
  ctx: Context,
  readConfig: () => ConfigInput,
  entryId: string,
  requireRemoteEvents = false,
  pluginCtx: Context = ctx,
): Promise<void> {
  const settings = ctx.get('settings') as SettingsServiceLike | undefined
  const connection = ctx.get('connection') as HostConnectionHandle | undefined
  const logStore = createHostLogStore(ctx)
  let settingsBinding: PluginSettingsBinding | undefined
  let fallbackLogLevel: LogLevel = 'info'
  const logger = createSafeLogger(ctx, logStore, () => readSafeLogLevel(
    () => settingsBinding?.get() ?? readConfig(),
    fallbackLogLevel,
  ))
  let defaultIdentityDirectory = new IdentityStore().directory
  let storageAvailable = false

  const handleEarlyFailure = async (failure: unknown): Promise<void> => {
    logger.error('Remote plugin startup failed', safeStartupError(failure))
    if (connection === undefined) {
      await logStore.flush()
      throw failure
    }
    if (!isFiberActive(ctx)) {
      await logStore.flush()
      return
    }
    const control = new PluginControlRuntime(
      resolveFallbackConfig(() => settingsBinding?.get() ?? readConfig()),
      defaultIdentityDirectory,
      settingsBinding,
      undefined,
      undefined,
      undefined,
      undefined,
      storageAvailable,
      logStore,
    )
    control.setStartupFailure(failure, { storageAvailable })
    mountControlEffect(ctx, control, connection, logStore, logger, 'ds-harness-remote startup failure control')
  }

  let config: ResolvedConfig
  let initialStorageError: unknown
  try {
    settingsBinding = await createSettingsBinding(ctx, settings, readConfig, entryId)
    // Reads resolve through the binding so the ≤0.1.6 scope's user layer (not the
    // raw composition seed) is honored; the rc.1 binding reads the live Config.
    config = resolveConfig(settingsBinding?.get() ?? readConfig())
    fallbackLogLevel = config.logLevel
    try {
      defaultIdentityDirectory = await prepareDefaultIdentityDirectory()
      storageAvailable = true
    } catch (error) {
      initialStorageError = error
    }
  } catch (error) {
    return handleEarlyFailure(error)
  }

  if (!config.enabled) {
    if (connection !== undefined && isFiberActive(ctx)) {
      const controlRuntime = new PluginControlRuntime(
        config,
        defaultIdentityDirectory,
        settingsBinding,
        undefined,
        undefined,
        undefined,
        undefined,
        true,
        logStore,
      )
      if (initialStorageError !== undefined) {
        logger.error('Remote plugin startup failed', safeStartupError(initialStorageError))
        controlRuntime.setStartupFailure(initialStorageError, { storageAvailable: false })
      }
      mountControlEffect(ctx, controlRuntime, connection, logStore, logger, 'ds-harness-remote disabled control')
    }
    return
  }

  // Delayed and periodic npm dist-tags lookup backing the client update notice.
  // Lives for the whole activation so Server switches keep its snapshot.
  const updatePreferences = () => {
    try {
      return resolveConfig(settingsBinding?.get() ?? readConfig()).updates
    } catch {
      return undefined
    }
  }
  const updateChecker = new PluginUpdateChecker(logger, fetch, () => updatePreferences()?.channel ?? 'stable')
  // Harness 0.2.2 updates a registry-installed third-party bundle in place.
  // The manager is a Host boot service, so it keeps running after this plugin
  // is removed and replaced. GitHub and path installs are left on the releases link.
  const pluginUpgrade = new LocalPluginUpgrade(
    updateChecker,
    () => readPluginManager(ctx),
    listener => {
      // The manager emits on its own context. Desktop puts that service on the
      // profile root; a nested context with its own bus still needs to hear it.
      const root = rootContext(ctx)
      const buses = root === undefined || ctx.events === root.events ? [ctx.events] : [root.events, ctx.events]
      const dispose = buses.map(events => events.on('plugin-manager/update-state', listener, { global: true }))
      return () => { for (const stop of dispose) stop() }
    },
  )
  // The official Typert gateway (`typertGateway` from dsh-api-gateway) is the
  // dispatch path behind `/api/commands/*` on the host. It is an explicit
  // activation dependency so a peer bridge never silently omits commands.
  let localTypertGateway!: LocalTypertGateway
  let runtime: HostPluginRuntime | undefined
  let clientRuntime: ClientModeRuntime | undefined
  let hostServiceProvided = false
  let clientServiceProvided = false
  let clientActive = false
  let closed = false
  let startup: Promise<void> | undefined
  let replacement: Promise<{ client: ClientModeRuntime | undefined; host: HostPluginRuntime }> | undefined
  let controlRuntime: PluginControlRuntime | undefined
  // Lending shares concurrency across connections; borrowing is owned by a
  // coordinator bound to the current Client runtime.
  const lendingConcurrency = { active: 0, retained: 0, pending: 0, stagedBytes: 0 }
  /**
   * Owns the borrow side for exactly one Client runtime: registrations,
   * transports, timer and file watcher. Replaced (and the previous one closed)
   * on a server switch so nothing outlives the runtime that created it.
   */
  let borrowCoordinator: BorrowerCoordinator | undefined
  let startInitialBorrowCoordinator: (() => void) | undefined
  let stopLendingWatch: (() => void) | undefined
  const teardownModelShareCoordinators = () => {
    try { borrowCoordinator?.close() } catch { /* best-effort */ }
    borrowCoordinator = undefined
    try { stopLendingWatch?.() } catch { /* best-effort */ }
    stopLendingWatch = undefined
  }
  /** Recreated on server switches, so the control layer resolves it lazily. */
  let modelShareStore: ModelShareStoreFile | undefined
  /**
   * Every lending host created for an authenticated peer, so switching lending
   * off (or withdrawing the ability to be controlled) can abort the streams
   * that are already running instead of letting them finish in the background.
   */
  const modelShareHosts = new Set<ModelShareHost>()
  let watchingActivity = false
  let ownerDisposed = false
  let scheduleRevision = 0
  const idleGuard = () => {
    const revision = scheduleRevision
    const host = runtime
    const client = clientRuntime
    if (!watchingActivity || !settingsBinding || !host?.supportsIdleUpgrade() || closed || replacement
      || !harnessOnly(resolveConfig(settingsBinding.get()))) return undefined
    return harnessIdleGuard(name => {
      try { return (ctx as { get(key: string): unknown }).get(name) } catch { return undefined }
    }, () => {
      if (closed || replacement || ownerDisposed || revision !== scheduleRevision || !isFiberActive(ctx) || !settingsBinding
        || runtime !== host || clientRuntime !== client || !controlRuntime?.idleForUpgrade()) return false
      const current = resolveConfig(settingsBinding.get())
      return current.updates?.autoUpgrade === true && harnessOnly(current)
        && current.serverUrl === config.serverUrl && host.idleForUpgrade()
        && (client ? clientActive && client.idleForUpgrade() : current.serverUrl === undefined)
        && modelShareHosts.size === 0 && Object.values(lendingConcurrency).every(count => count === 0)
    })
  }
  const scheduleUpdates = (): void => updateChecker.start(async version => {
    if (!updatePreferences()?.autoUpgrade) return
    const guard = idleGuard()
    if (guard) await pluginUpgrade.whenIdle(version, guard)
  })
  let liveHostControlEnabled: boolean | undefined
  let liveModelShareEnabled: boolean | undefined
  const isHostControlAllowed = (): boolean => {
    if (liveHostControlEnabled === false || liveModelShareEnabled === false) return false
    try {
      const current = resolveConfig(settingsBinding?.get() ?? readConfig())
      return current.hostControl?.enabled !== false && current.modelShare.enabled
    } catch {
      return (liveHostControlEnabled ?? true) && (liveModelShareEnabled ?? true)
    }
  }
  const revokeAllModelShare = (): number => {
    let revoked = 0
    for (const host of modelShareHosts) {
      try { revoked += host.revokeAll() } catch { /* best-effort */ }
    }
    return revoked
  }
  /**
   * Apply a policy to streams that are already running.
   *
   * One entry point for every path that can change the policy (settings write,
   * CLI, store watcher), so "what happens to open streams?" is answered in one
   * place. Streams on models that are still shared keep running; only the ones
   * that lost authorization are aborted.
   */
  const applyLendingPolicy = (policy: HostLendingPolicy): number => {
    if (!isHostControlAllowed()) return revokeAllModelShare()
    let revoked = 0
    for (const host of modelShareHosts) {
      try { revoked += host.applyPolicy(policy) } catch { /* best-effort */ }
    }
    return revoked
  }
  try {
    const nativeTypertGateway = ctx.get('typertGateway') as TypertGatewayLike
    // Only the authenticated ConnectionController callback creates per-connection
    // owner peers. Never share a browser Peer or accept a principal from the tunnel.
    let connectionExports: Record<string, unknown> = {}
    try {
      connectionExports = await import('@deepseek-ai/dsh-client-connection') as Record<string, unknown>
    } catch {
      // The peer is optional; the Connection Host service below provides Peer.
    }
    // Harness 0.2.2 dereferences `peer.signal` for forwarded Remote events. Prefer
    // the official Peer export, then the Connection Host service (resolved lazily),
    // and finally an isolated stand-in owner Peer when neither is available.
    const createOwnerPeer = createOwnerPeerFactory(
      ctx,
      ownerPeerConstructor(connectionExports),
      () => safeGetService(ctx, 'connection') as OwnerPeerServiceLike | undefined,
    )
    const hostConnectionPeer = createOwnerPeer()
    let fallbackPeer: OwnerPeerLike | undefined = hostConnectionPeer
    // The fallback Peer pairs with the Host connection service when that service
    // minted it; dispose it with the plugin even when no Remote client connects.
    ctx.effect(() => () => {
      const peer = fallbackPeer
      fallbackPeer = undefined
      return peer?.dispose?.()
    }, 'ds-harness-remote fallback owner peer')
    const hostGateway = new TypertGatewaySwitch(nativeTypertGateway, () => fallbackPeer)
    localTypertGateway = hostGateway.local()
    localTypertGateway.createPeer = (options) => {
      const peer = createOwnerPeer(options)
      if (peer === undefined) return undefined
      return {
        ...hostGateway.local(peer),
        dispose: async () => {
          await peer.dispose?.()
        },
      }
    }
    if (requireRemoteEvents) await assertRemoteEventSource(localTypertGateway)
    // The Host `subprocess` service owns PTY allocation, containment, and process
    // termination for remote terminals. Profiles without it fall back to the plain
    // pipe spawner inside the bridge.
    const subprocess = ctx.get('subprocess', false) as HostSubprocessLike | undefined
    // The official reminder service is optional in a Host composition; when it is
    // absent the bridge reports FEATURE_NOT_SUPPORTED instead of inventing one.
    // The reminder service is a sibling bundle service; resolve it from the root
    // when this plugin's own context cannot see it. Absent service = explicit
    // FEATURE_NOT_SUPPORTED from the bridge, never a fabricated one.
    const schedule = (safeGetService(ctx, 'schedule')
      ?? safeGetService(rootContext(ctx), 'schedule')) as ScheduleCreateService | undefined

    const createRuntimes = (nextConfig: ResolvedConfig) => {
      // A new Client runtime owns a fresh borrow coordinator; the previous one
      // was already closed by the caller, so start from a clean slot here.
      borrowCoordinator = undefined
      try { stopLendingWatch?.() } catch { /* best-effort */ }
      stopLendingWatch = undefined
      liveHostControlEnabled = nextConfig.hostControl?.enabled !== false
      liveModelShareEnabled = nextConfig.modelShare.enabled
      const hostIdentities = new IdentityStore({
        directory: nextConfig.serverUrl === undefined
          ? defaultIdentityDirectory
          : serverStorageDirectory(defaultIdentityDirectory, nextConfig.serverUrl, 'host'),
        role: 'host',
      })
      // One store for both directions, and one lending factory per connection
      // (bound to the authenticated peer device).
      const modelShareEnabled = nextConfig.modelShare.enabled
      const activeStore = new ModelShareStoreFile(defaultIdentityDirectory)
      modelShareStore = activeStore
      if (modelShareEnabled) {
        stopLendingWatch = activeStore.watch(next => {
          applyLendingPolicy(next.host)
        })
      }
      const lendingFactory = modelShareEnabled
        ? (deviceId: string, localHostId?: string) => {
            const llm = ctx.get('llm', false) as LlmLike | undefined
            if (llm === undefined) return undefined
            const host = new ModelShareHost(
              llm,
              activeStore,
              logger,
              deviceId,
              lendingConcurrency,
              isHostControlAllowed,
              localHostId,
            )
            // Track it so disabling lending can revoke streams already running,
            // and drop it again when the connection closes so the registry only
            // ever holds the live connections.
            modelShareHosts.add(host)
            host.setClosedHook(() => { modelShareHosts.delete(host) })
            return host
          }
        : undefined
      const nextRuntime = new HostPluginRuntime(
        nextConfig,
        hostIdentities,
        logger,
        localTypertGateway,
        undefined,
        subprocess === undefined ? undefined : subprocessTerminalSpawner(subprocess),
        peer => createPluginRouteDispatcher(
          () => ctx.get('connection') as PluginRouteConnectionLike | undefined,
          () => (ctx.get('webServer') as DshWebServerPortLike | undefined)?.port,
          peer,
        ),
        schedule,
        () => ({
          query: ctx.get('sessionQuery', false),
          sessions: ctx.get('sessions', false),
          sessionData: ctx.get('sessionData', false),
          persistence: ctx.get('sessionPersistence', false),
          workspaces: ctx.get('workspaceRegistry', false),
        }) as TransferServices,
        () => resolveDshWebRuntime(ctx, rootContext(ctx)),
        undefined,
        ref => {
          const attachments = (safeGetService(ctx, 'attachments') ?? safeGetService(rootContext(ctx), 'attachments')) as
            { fileHostPath?(ref: MessageFileAttachment): string | undefined } | undefined
          return attachments?.fileHostPath?.(ref)
        },
        // Lending factory for this Host connection.
        lendingFactory,
        () => {
          const registry = (safeGetService(ctx, 'workspaceRegistry')
            ?? safeGetService(rootContext(ctx), 'workspaceRegistry')) as { archivedSessionIds?: unknown } | undefined
          try {
            const ids = registry?.archivedSessionIds
            return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === 'string') : undefined
          } catch {
            return undefined
          }
        },
        entryId,
        new RemoteRpcCatalog(ctx),
      )

      let nextClientRuntime: ClientModeRuntime | undefined
      if (nextConfig.serverUrl !== undefined && connection !== undefined) {
        const clientIdentities = new IdentityStore({
          directory: serverStorageDirectory(defaultIdentityDirectory, nextConfig.serverUrl, 'client'),
          role: 'client',
        })
        nextClientRuntime = new ClientModeRuntime(
          nextConfig,
          clientIdentities,
          new ClientServerApi(nextConfig.serverUrl, new ServerCredentialStore(clientIdentities.directory), fetch, nextConfig.httpServerAllowlist),
          nativeTypertGateway,
          logger,
          nextRuntime,
        )
        // Model sharing copies an image's bytes to the lending Host, because
        // attachment ids are handles into one machine's storage. Resolve the
        // local store here, where the plugin context is reachable. `readImage`
        // takes the whole reference — it validates id, format, size and
        // dimensions — and answers with `{ ref, data }`, where `mediaType` lives
        // on `ref`.
        const attachmentReader = (safeGetService(ctx, 'attachments') ?? safeGetService(rootContext(ctx), 'attachments')) as
          { readImage?(ref: { attachmentId: string }, signal?: AbortSignal): Promise<{ ref: { mediaType: string }; data: Uint8Array }> } | undefined
        if (typeof attachmentReader?.readImage === 'function') {
          nextClientRuntime.modelShareImageReader = (ref, signal) => attachmentReader.readImage!(ref, signal)
        }
      }

      const startBorrowCoordinator = () => {
        if (closed) return
        const llmRegistry = ctx.get('llm', false) as LlmRegistryLike | undefined
        if (modelShareEnabled && llmRegistry !== undefined && nextClientRuntime !== undefined) {
          borrowCoordinator = new BorrowerCoordinator({
            llm: llmRegistry,
            store: activeStore,
            client: nextClientRuntime,
            logger,
            applyLendingPolicy,
            isClosed: () => closed,
          })
        }
      }

      return { runtime: nextRuntime, clientRuntime: nextClientRuntime, startBorrowCoordinator }
    }
    if (initialStorageError === undefined) {
      const created = createRuntimes(config)
      runtime = created.runtime
      clientRuntime = created.clientRuntime
      startInitialBorrowCoordinator = created.startBorrowCoordinator
    }
    const syncOptionalService = (
      serviceName: 'dsHarnessRemote' | 'dsHarnessRemoteClient',
      value: HostPluginRuntime | ClientModeRuntime,
      owned: boolean,
    ) => {
      try {
        if (serviceName === 'dsHarnessRemote') {
          if (owned) ctx.dsHarnessRemote = value as HostPluginRuntime
          else ctx.provide('dsHarnessRemote', value as HostPluginRuntime)
        } else if (owned) {
          ctx.dsHarnessRemoteClient = value as ClientModeRuntime
        } else {
          ctx.provide('dsHarnessRemoteClient', value as ClientModeRuntime)
        }
        return true
      } catch {
        logger.warn('failed to provide remote service', {
          service: serviceName,
          code: 'SERVICE_PROVIDE_CONFLICT',
        })
        return false
      }
    }
    const replaceServer = (next: ResolvedConfig) => {
      const previousReplacement = replacement
      const operation = async () => {
        await startup?.catch(() => undefined)
        await previousReplacement?.catch(() => undefined)
        if (closed) throw new Error('Remote plugin is closed')
        clientActive = false
        liveHostControlEnabled = next.hostControl?.enabled !== false
        liveModelShareEnabled = next.modelShare.enabled
        if (!liveModelShareEnabled || !liveHostControlEnabled) {
          revokeAllModelShare()
        }
        teardownModelShareCoordinators()
        // Stop both authorities before loading identities scoped to another Server.
        const shutdown = await Promise.allSettled([clientRuntime?.close(), runtime?.close()])
        const failure = shutdown.find(result => result.status === 'rejected')
        if (failure?.status === 'rejected') throw failure.reason
        if (closed) throw new Error('Remote plugin is closed')
        defaultIdentityDirectory = await prepareDefaultIdentityDirectory()
        controlRuntime?.setIdentityDirectory(defaultIdentityDirectory)
        const fresh = createRuntimes(next)
        try {
          await fresh.runtime.start()
          await fresh.clientRuntime?.start()
          if (closed) throw new Error('Remote plugin is closed')
        } catch (error) {
          teardownModelShareCoordinators()
          await Promise.allSettled([fresh.clientRuntime?.close(), fresh.runtime.close()])
          throw error
        }
        runtime = fresh.runtime
        clientRuntime = fresh.clientRuntime
        clientActive = clientRuntime !== undefined
        fresh.startBorrowCoordinator()
        controlRuntime?.clearStartupFailure()
        hostServiceProvided = syncOptionalService('dsHarnessRemote', runtime, hostServiceProvided)
        if (clientRuntime !== undefined) {
          clientServiceProvided = syncOptionalService('dsHarnessRemoteClient', clientRuntime, clientServiceProvided)
        }
        if (connection !== undefined) scheduleUpdates()
        return { client: clientRuntime, host: runtime }
      }
      replacement = operation()
      return replacement
    }

    controlRuntime = connection === undefined
      ? undefined
      : new PluginControlRuntime(
          config,
          defaultIdentityDirectory,
          settingsBinding,
          clientRuntime,
          runtime,
          replaceServer,
          {
            snapshot: () => pluginUpgrade.snapshot(),
            start: version => pluginUpgrade.start(version),
            check: () => updateChecker.check(),
            supportsAutoUpgrade: async () => {
              try { return idleGuard() !== undefined && await pluginUpgrade.canAuthorize() } catch { return false }
            },
          },
          true,
          logStore,
          () => modelShareStore === undefined ? undefined : {
            store: modelShareStore,
            llm: ctx.get('llm', false) as LlmLike | undefined,
            resync: () => borrowCoordinator?.resync() ?? Promise.resolve(),
            // A settings write can remove a shared model or switch sharing off.
            // Apply the resulting policy to streams already running: only those
            // that lost authorization are aborted, so removing one model does
            // not disturb a reply using another.
            applyPolicy: applyLendingPolicy,
            onHostControlChanged: (enabled: boolean) => {
              liveHostControlEnabled = enabled
              if (!enabled) revokeAllModelShare()
            },
            describe: () => ({
              // A Client runtime is the prerequisite for the borrow sync
              // transport; without it borrowed models can never appear.
              syncAvailable: clientActive,
              sources: borrowCoordinator?.describe() ?? [],
            }),
          },
        )
    if (initialStorageError !== undefined) {
      controlRuntime?.setStartupFailure(initialStorageError, { storageAvailable: false })
    }

    if (runtime !== undefined) {
      hostServiceProvided = syncOptionalService('dsHarnessRemote', runtime, hostServiceProvided)
    }
    if (clientRuntime !== undefined) {
      clientServiceProvided = syncOptionalService('dsHarnessRemoteClient', clientRuntime, clientServiceProvided)
    }
    await disableLegacyLoaderEntries(ctx, logger)
  } catch (error) {
    return handleEarlyFailure(error)
  }

  if (!isFiberActive(ctx)) {
    await logStore.flush()
    return
  }

  await ctx.effect(async () => {
    // Resolve the tracker on every event so a Server switch cannot retain the old inbox.
    const bus = rootContext(ctx)?.events ?? ctx.events
    // Agent teardown can outlive registry removal (including PTY cleanup).
    // Do not infer that detached work has drained from an empty roster.
    const disposeOwnerWatch = bus?.on?.('agent/disposed', () => { ownerDisposed = true }, { global: true })
    const disposeScheduleWatch = bus?.on?.('schedule/changed', () => { scheduleRevision++ }, { global: true })
    watchingActivity = !!disposeOwnerWatch && !!disposeScheduleWatch
    const disposeTaskEvents = bus?.on === undefined ? undefined
      : bindHarnessTaskEvents(bus, () => closed ? undefined : runtime?.attentionTracker())
    const disposeVolatileUpdate = (pluginCtx as {
      on?: (event: string, listener: () => void) => (() => void) | undefined
    }).on?.('loader/volatile-update', () => {
      let current: ResolvedConfig
      try {
        current = resolveConfig(settingsBinding?.get() ?? readConfig())
      } catch {
        runtime?.setRemoteRpcAllowlist?.([], [], false)
        return
      }
      liveHostControlEnabled = current.hostControl?.enabled !== false
      liveModelShareEnabled = current.modelShare.enabled
      runtime?.setRemoteRpcAllowlist?.(current.remoteRpcAllowlist, current.remoteRpcPluginGrants, current.dsBotEnabled, current.agentShareEnabled)
      if (!liveModelShareEnabled || !liveHostControlEnabled) {
        revokeAllModelShare()
        return
      }
      const activeStore = modelShareStore
      if (activeStore !== undefined) {
        void activeStore.read().then(next => applyLendingPolicy(next.host)).catch(() => undefined)
      }
    })
    const disposeControl = controlRuntime === undefined || connection === undefined
      ? undefined
      : mountControlRoute(ctx, controlRuntime, connection, error => {
          logger.error('Remote control route registration failed', safeStartupError(error))
        })
    if (initialStorageError !== undefined) {
      logger.error('Remote plugin startup failed', safeStartupError(initialStorageError))
    } else {
      try {
        startup = (async () => {
          await runtime!.start()
          if (clientRuntime !== undefined) {
            await clientRuntime.start()
            clientActive = true
            // Start the borrow coordinator only now: it needs a live Client
            // runtime to reach the lending Host, and a runtime created here is
            // the only one that ever syncs on first boot (server switches go
            // through the replacement path instead).
            startInitialBorrowCoordinator?.()
          } else {
            logger.warn('client remote mode is unavailable', {
              serverConfigured: config.serverUrl !== undefined,
              remoteGatewayAvailable: localTypertGateway.supportsCarrier,
              connectionAvailable: connection !== undefined,
            })
          }
        })()
        await startup
        // Only the browser/Desktop connection surfaces the update notice, so a
        // Host composition without it skips the registry calls.
        if (connection !== undefined) scheduleUpdates()
      } catch (error) {
        clientActive = false
        logger.error('Remote plugin startup failed', safeStartupError(error))
        controlRuntime?.setStartupFailure(error)
        await Promise.allSettled([clientRuntime?.close(), runtime?.close()])
      }
    }
    return async () => {
      closed = true
      clientActive = false
      disposeOwnerWatch?.()
      disposeScheduleWatch?.()
      disposeTaskEvents?.()
      updateChecker.stop()
      try { borrowCoordinator?.close() } catch { /* best-effort */ }
      borrowCoordinator = undefined
      try { stopLendingWatch?.() } catch { /* best-effort */ }
      stopLendingWatch = undefined
      try { disposeVolatileUpdate?.() } catch { /* best-effort */ }
      await disposeControl?.()
      await replacement?.catch(() => undefined)
      await clientRuntime?.close()
      await runtime?.close()
      await logStore.flush()
    }
  }, 'ds-harness-remote lifecycle')
  if (config.remoteTools?.enabled) installRemoteDiscoveryTools(ctx, () => closed || !clientActive ? undefined : clientRuntime)
}

function mountControlEffect(
  ctx: Context,
  control: PluginControlRuntime,
  connection: HostConnectionHandle,
  logStore: HostLogStore,
  logger: SafeLogger,
  label: string,
): void {
  ctx.effect(() => {
    const disposeRoute = mountControlRoute(ctx, control, connection, error => {
      logger.error('Remote control route registration failed', safeStartupError(error))
    })
    return async () => {
      await disposeRoute()
      await logStore.flush()
    }
  }, label)
}

/**
 * Keep loopback control reachable from activation even when `webServer` is
 * provided after carrier readiness, and swap cleanly between RPC-only and
 * HTTP prefix routes across `webServer` reloads without restarting the Host.
 */
function mountControlRoute(
  ctx: Context,
  controlRuntime: PluginControlRuntime,
  connection: HostConnectionHandle,
  onError?: (error: unknown) => void,
): () => Promise<void> {
  let disposed = false
  let hasRegistered = false
  let pendingTransitions = 0
  let disposeRoute: (() => Promise<void>) | undefined
  let transition: Promise<void> = Promise.resolve()

  const swapRoute = (nextWebServer?: HostWebServerLike): void => {
    hasRegistered = true
    if (pendingTransitions === 0 && disposeRoute === undefined) {
      if (!disposed) {
        try {
          disposeRoute = controlRuntime.register(connection, nextWebServer)
        } catch (error) {
          onError?.(error)
        }
      }
      return
    }
    pendingTransitions += 1
    transition = transition.then(async () => {
      const previous = disposeRoute
      disposeRoute = undefined
      if (previous !== undefined) {
        try {
          await previous()
        } catch (error) {
          onError?.(error)
        }
      }
      if (disposed) return
      disposeRoute = controlRuntime.register(connection, nextWebServer)
    }).catch(error => {
      onError?.(error)
    }).finally(() => {
      pendingTransitions -= 1
    })
  }

  if (safeGetService(ctx, 'webServer') === undefined) {
    swapRoute(undefined)
  } else {
    void Promise.resolve().then(() => Promise.resolve()).then(() => {
      if (!disposed && !hasRegistered && safeGetService(ctx, 'webServer') === undefined) {
        swapRoute(undefined)
      }
    })
  }

  const webInjectFiber = ctx.inject(['webServer'], webCtx => {
    const nextWebServer = safeGetService(webCtx, 'webServer') as HostWebServerLike | undefined
    if (nextWebServer === undefined) return
    webCtx.effect(() => {
      swapRoute(nextWebServer)
      return () => {
        if (!disposed) swapRoute(undefined)
      }
    }, 'ds-harness-remote http control route')
  })

  return async () => {
    disposed = true
    await Promise.resolve(webInjectFiber.dispose()).catch(() => undefined)
    await transition
    const remaining = disposeRoute
    disposeRoute = undefined
    await remaining?.()
  }
}

function createHostLogStore(ctx: Context): HostLogStore {
  return new HostLogStore({ filePath: resolveHostLogPath({ profile: resolveLogProfileName(ctx) }) })
}

function createSafeLogger(ctx: Context, logStore: HostLogStore, threshold: () => LogLevel): SafeLogger {
  // Mirrors SafeLogger output to the process stdout/stderr as well as the DSH
  // logger: the web process stdout is captured by the Desktop shell into
  // desktop.log, so remote RPC/transport diagnostics stay greppable there.
  return new SafeLogger({
    debug: message => { logStore.record('debug', message); ctx.logger.debug(message); console.debug(message) },
    info: message => { logStore.record('info', message); ctx.logger.info(message); console.info(message) },
    warn: message => { logStore.record('warn', message); ctx.logger.warn(message); console.warn(message) },
    error: message => { logStore.record('error', message); ctx.logger.error(message); console.error(message) },
  }, threshold)
}

function readSafeLogLevel(readInput: () => ConfigInput, fallback: LogLevel): LogLevel {
  try {
    const raw = readInput().logLevel
    if (raw === 'debug' || raw === 'info' || raw === 'warn' || raw === 'error') return raw
  } catch { /* Keep logging with fallback level if live config cannot be read. */ }
  return fallback
}

function resolveFallbackConfig(readInput: () => ConfigInput): ResolvedConfig {
  try {
    return resolveConfig(readInput())
  } catch {
    return resolveConfig({})
  }
}

function resolveLogProfileName(ctx: Context): string | undefined {
  const envProfile = process.env.DSH_PROFILE?.trim()
  if (envProfile) return envProfile
  const root = rootContext(ctx)
  const profileContext = (safeGetService(ctx, 'profileContext') ?? safeGetService(root, 'profileContext')) as { name?: unknown } | undefined
  if (typeof profileContext?.name === 'string' && profileContext.name.trim().length > 0) {
    return profileContext.name.trim()
  }
  return (
    extractProfileFromDirectoryPath(readOptionalProperty(root, 'baseDir'))
    ?? extractProfileFromDirectoryPath(readOptionalProperty(ctx, 'baseDir'))
    ?? extractProfileFromBaseUrl(readOptionalProperty(ctx, 'baseUrl'))
    ?? extractProfileFromBaseUrl(readOptionalProperty(root, 'baseUrl'))
  )
}

function extractProfileFromDirectoryPath(candidate: unknown): string | undefined {
  if (typeof candidate !== 'string') return undefined
  const trimmed = candidate.trim().replace(/[\\/]+$/, '')
  if (trimmed.length === 0) return undefined
  if (basename(dirname(trimmed)) === 'profiles') {
    const segment = basename(trimmed)
    if (segment.length > 0) return segment
  }
  return undefined
}

function extractProfileFromBaseUrl(candidate: unknown): string | undefined {
  if (typeof candidate !== 'string' || candidate.trim().length === 0) return undefined
  try {
    const url = new URL(candidate.trim())
    if (url.protocol !== 'file:') return undefined
    const segments = decodeURIComponent(url.pathname).split('/').filter(Boolean)
    if (segments.length >= 2 && segments.at(-2) === 'profiles') {
      const segment = segments.at(-1)?.trim()
      return segment && segment.length > 0 ? segment : undefined
    }
  } catch { /* Ignore non-file or malformed base URLs. */ }
  return undefined
}

/**
 * Read the plugin entry's config. The Loader passes the resolved
 * {@link EntryConfig} (a live `Volatile` reference); a direct `ctx.plugin()`
 * caller passes the plain composition object instead.
 */
function readEntryConfig(entry: EntryConfig | ConfigShape | undefined): ConfigInput {
  if (entry === undefined) return {}
  const input = isEntryConfig(entry) ? entry.get() : entry
  // Some Host generations supply the raw snapshot without running the entry schema.
  return input.remoteRpcAllowlist === undefined ? input
    : { ...input, remoteRpcAllowlist: storedRemoteRpcAllowlist(input.remoteRpcAllowlist) }
}

/** Whether a config value is the Loader's live volatile reference. */
function isEntryConfig(value: EntryConfig | ConfigShape): value is EntryConfig {
  return typeof (value as { get?: unknown }).get === 'function'
}

function isFiberActive(ctx: Context): boolean {
  const fiber = readOptionalProperty(ctx, 'fiber') as { uid?: unknown; state?: unknown } | undefined
  return fiber !== undefined && fiber.uid !== null && fiber.state !== 5
}

/**
 * Read the application root context across Cordis generations. Published
 * Cordis 4.1 exposes `ctx.root`, whereas newer vendored builds store it at
 * `Symbol.for('cordis.root')` and throw when `root` is accessed directly.
 */
function rootContext(ctx: Context): Context | undefined {
  const bySymbol = readOptionalProperty(ctx, Symbol.for('cordis.root')) as Context | undefined
  if (bySymbol !== undefined) return bySymbol
  return readOptionalProperty(ctx, 'root') as Context | undefined
}

function safeGetService(ctx: Context | undefined, name: string): unknown {
  if (ctx === undefined) return undefined
  try {
    return (ctx as { get(service: string, required?: boolean): unknown }).get(name, false)
  } catch {
    return undefined
  }
}

function readOptionalProperty(target: unknown, key: string | symbol): unknown {
  if (typeof target !== 'object' || target === null) return undefined
  try {
    return (target as Record<string | symbol, unknown>)[key]
  } catch {
    return undefined
  }
}

/**
 * The official plugin manager lives on the profile context. A plugin-scoped
 * lookup misses it when the service is isolated to the root.
 */
function readPluginManager(ctx: Context): PluginManagerUpdate | undefined {
  const candidate = safeGetService(ctx, 'pluginManager') ?? safeGetService(rootContext(ctx), 'pluginManager')
  if (
    typeof candidate !== 'object'
    || candidate === null
    || typeof (candidate as { listBundles?: unknown }).listBundles !== 'function'
    || typeof (candidate as { updateBundle?: unknown }).updateBundle !== 'function'
  ) return undefined
  return candidate as PluginManagerUpdate
}

/** Entry id whose live Config backs this plugin instance's settings writes. */
function locateEntryId(ctx: Context): string {
  const loader = ctx.get('loader') as LoaderLike | undefined
  // `Entry.id` is the tree path (`include:<row>` for a direct profile row, or
  // `<include>:<group>:<row>` under a group), while `ctx.settings` and
  // configEditor address an entry by its own `options.id` (DSH-0.1.7-RC1-04).
  // Resolve the located path back through the Loader so a bundle-include mount
  // and a plain insert row both derive the same configurable id.
  const located = loader?.locate?.(ctx.fiber)
  if (located === undefined) return DEFAULT_ENTRY_ID
  if (typeof loader?.entries === 'function') {
    for (const entry of loader.entries()) {
      if (entry.id === located) return entry.options.id
    }
  }
  // Fallback for a tree whose entries are not enumerable: the root include's
  // path component is the only prefix a direct profile row carries.
  return located.startsWith(INCLUDE_ENTRY_PREFIX) ? located.slice(INCLUDE_ENTRY_PREFIX.length) : located
}

/**
 * Build the live read/write face for this instance's settings.
 *
 * DSH 0.1.7-rc.1 (DSH-0.1.7-RC1-04) replaced the namespace registry with
 * profile-owned `SettingsForms`: reads come from the entry's live volatile
 * Config and writes go to `settings.replace(entryId, section)`. The ≤0.1.6
 * registry generation still exposes `register(ns, Config, …)`, whose scope is
 * the read/write pair. Feature detection keeps both generations on one binding
 * seam so `PluginControlRuntime` never branches on the host version.
 */
async function createSettingsBinding(
  ctx: Context,
  settings: SettingsServiceLike | undefined,
  readConfig: () => ConfigInput,
  entryId: string,
): Promise<PluginSettingsBinding | undefined> {
  if (settings === undefined) return undefined
  const hmr = ctx.get('hmr', false) as HmrContextLike | undefined
  if (!isLegacySettingsProvider(settings)) {
    return {
      get: readConfig,
      replace: section => runHmrSafe<void>(async () => { await settings.replace(entryId, section) }, hmr),
    }
  }
  // `Config` is the volatile variant of the entry schema (the DSH 0.1.7-rc.1+
  // live entry reference). A registry that still exposes `register()` calls the
  // schema directly — `schema(mergeLayers(base, user))` — and a volatile schema
  // resolves to a `{ get }` accessor instead of a plain Config, so the `validate`
  // step below rejects activation on every host that has this registry
  // (observed on DSH 0.2.1-rc.3 with `unrecognized key: "get"`).
  //
  // That registry also returns `mergeLayers(base, user)` unchanged while no
  // section is stored (`user === undefined`), so the entry Config never reaches
  // the schema on a fresh install: `serverUrl`, `loopback.ports` and `acp` all
  // disappear. Resolve it inside the registered schema instead of merging on
  // every read, so a stored section — including an explicit reset — keeps the
  // registry's own precedence.
  const base = readConfig()
  const resolveRegistration = (input?: unknown) =>
    entryConfigSchema((input === undefined ? base : input) as Parameters<typeof entryConfigSchema>[0])
  const scope = settings.register(pluginSettingsNamespace, resolveRegistration, {
    base,
    applies: 'restart',
    validate: value => { resolveConfig(value) },
  })
  return {
    get: () => scope.get(),
    replace: section => runHmrSafe<void>(async () => { await scope.replace(section) }, hmr),
  }
}

/** Whether the settings service is the ≤0.1.6 registry generation. */
function isLegacySettingsProvider(value: unknown): value is LegacySettingsProviderLike {
  return typeof value === 'object' && value !== null
    && typeof (value as { register?: unknown }).register === 'function'
}

async function disableLegacyLoaderEntries(ctx: Context, logger: SafeLogger): Promise<void> {
  const loader = ctx.get('loader') as LoaderLike | undefined
  if (!isLoaderLike(loader)) return

  const currentEntryId = loader.locate?.(ctx.fiber)
  for (const entry of loader.entries()) {
    const moduleName = entry.options.name
    if (moduleName === undefined || !legacyLoaderModuleNames.has(moduleName)) continue
    if (entry.id === currentEntryId || entry.options.disabled === true) continue

    try {
      await loader.update(entry.id, { disabled: true })
      logger.warn('disabled legacy loader entry', { entryId: entry.id, moduleName })
    } catch {
      logger.warn('failed to disable legacy loader entry', {
        entryId: entry.id,
        moduleName,
        code: 'LOADER_UPDATE_FAILED',
      })
    }
  }
}

function isLoaderLike(value: unknown): value is LoaderLike {
  return typeof value === 'object' && value !== null
    && typeof (value as { entries?: unknown }).entries === 'function'
    && typeof (value as { update?: unknown }).update === 'function'
}

export type { ResolvedConfig } from './config.js'
export { resolveConfig } from './config.js'
export { ConnectionController, ConnectionRejectedError } from './connection-controller.js'
export type { PeerConnectionContext, RpcRouterFactory } from './connection-controller.js'
export {
  fingerprint,
  IdentityInvalidError,
  IdentityStore,
  prepareDefaultIdentityDirectory,
  resetDefaultIdentityRoles,
} from './identity-store.js'
export { serverStorageDirectory } from './identity-store.js'
export type { HostIdentity, IdentityErrorCode, RemoteDeviceRole, ResetIdentityOptions, TrustedPeer } from './identity-store.js'
export { ClientServerApi, HostServerApi, ServerApiError } from './server-api.js'
export { HostServerConnection } from './server-connection.js'
export type { WebSocketFactory } from './server-connection.js'
export { ServerCredentialStore, ServerCredentialsInvalidError } from './server-credentials.js'
export type { ServerCredentials } from './server-credentials.js'
export { HOST_CAPABILITIES, RpcError, RpcRouter } from './rpc-router.js'
export { HostAttentionTracker } from './attention-tracker.js'
export { HostPluginRuntime } from './service.js'
export { ClientModeError, ClientModeRuntime } from './client-runtime.js'
export { PluginControlRuntime } from './control-runtime.js'
export { ClientSecureTransport } from './client-secure-transport.js'
export { HARNESS_REMOTE_ALLOWLIST, HarnessRemoteBridge } from './harness-remote-bridge.js'
export { RemoteTypertGateway } from './remote-typert-gateway.js'
export { CodexRemoteDomain } from './codex/domain.js'
export { CodexPeerBridge } from './codex/peer-bridge.js'
export { CodexAppServerClient, CodexAppServerError } from './codex/app-server.js'
export { CODEX_APP_ALLOWLIST } from './codex/method-policy.js'
export { AcpRemoteGateway } from './acp/gateway.js'
export { AcpPeerBridge } from './acp/peer-bridge.js'
export { CursorAcpClient, CursorAcpError } from './acp/adapters/cursor-process.js'
export { ACP_METHOD_ALLOWLIST } from './acp/method-policy.js'
export { TypertGatewaySwitch } from './typert-gateway-switch.js'
export { runCli } from './cli.js'
export type { RemoteCliDependencies } from './cli.js'
export type {
  LocalTypertGateway,
  RemoteTypertGatewayTarget,
  TypertGatewayLike,
  TypertGatewayRequest,
  TypertGatewayWireStreamLike,
  TypertRpcResult,
} from './typert-gateway-contract.js'
export type { AuthenticatedPeerChannel } from './types.js'
export { AcpGateway } from './acp.js'
export type { AcpBackendAdapter } from './acp.js'
