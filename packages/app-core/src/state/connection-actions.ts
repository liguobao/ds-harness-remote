import { browseScope, useBrowseMemory } from '../services/browse-memory'
import { friendlyError, isSessionAuthError } from '../lib/errors'
import { initialProbeTransports, type PreferredTransport } from '../lib/network-route'
import { invalidateCatalogMetadata, registerAcpBackendId } from '../lib/session-backend'
import { isAcpManagedBackend } from '../lib/workspace-key'
import { strings as zhCN } from '../locales/i18n'
import { isAppActive, resolveAutomaticPreferredTransports } from '../services/network-route'
import { checkCarrierHealth } from '../services/connection-recovery'
import { connectionFailure, connectionLog } from '../services/connection-log'
import { admissionFailureMessage, createAdmissionController, type AdmissionController } from '../services/admission'
import { serverSession } from '../services/server-session'
import { sessionFileStatCache } from '../services/file-stat-cache'
import { isGatewayOrigin } from '@ds-harness-remote/protocol'
import { gatewayLane } from '../lib/server-url'
import { loadHostGateway, saveHostGateway, saveLastConnectedDeviceId } from '../services/storage'
import { useAttentionStore } from './attention-store'
import { reconcileAcpStream } from './acp-reconcile'
import { reconcileActiveCodexSession } from './codex-reconcile'
import type { SessionAccess } from './session-runtime'
import type { AppState } from './store-state'
import { disconnected } from './store-state'

// Keep native SecureStore out of state tests that substitute the storage module.
async function loadAdmissionTokenStore() {
  try {
    const storage = await import('../services/storage')
    return typeof storage.resolveAdmissionTokenStore === 'function'
      ? await storage.resolveAdmissionTokenStore()
      : undefined
  } catch {
    return undefined
  }
}

export function createConnectionActions({ get, set, runtime }: SessionAccess): Pick<AppState,
  'connectDevice' | 'reconnect' | 'resumeConnection' | 'refreshConnectionNetworkDetails' | 'disconnect' | 'setOffline'
  | 'chooseAdmissionMethod' | 'submitAdmissionPassword' | 'cancelAdmission' | 'dismissAdmission'> {
  // A close can invalidate a route while the successful connection is still saving it.
  let resumeSequence = 0
  let gatewayWrite = Promise.resolve()
  const failedGatewayDeletes = new Set<string>()
  let admissionController: AdmissionController | undefined
  function persistGateway(key: string, origin: string | null) {
    gatewayWrite = gatewayWrite.then(async () => {
      try {
        await saveHostGateway(key, origin)
        failedGatewayDeletes.delete(key)
      } catch {
        if (origin === null) failedGatewayDeletes.add(key)
      }
    })
    return gatewayWrite
  }
  return {
    async connectDevice(device, options = {}) {
      const { config, identity } = get()
      if (config === undefined || identity === undefined) return false
      const routeKey = JSON.stringify([config.baseUrl, config.account, identity.deviceId, device.deviceId])
      const generation = ++runtime.connectionGeneration
      admissionController?.dispose()
      const controller = createAdmissionController({
        isCurrent: () => generation === runtime.connectionGeneration,
        onChange: prompt => {
          if (generation !== runtime.connectionGeneration || admissionController !== controller) return
          set({ admission: prompt })
        },
      })
      admissionController = controller
      const startedAt = Date.now()
      ++runtime.sessionLoadGeneration
      runtime.sessionReadAbort?.abort()
      runtime.clearHarnessCatalogSync()
      runtime.clearArchivedSessionsState?.()
      sessionFileStatCache.clear()
      const memory = useBrowseMemory.getState()
      const scope = browseScope({...get(), selectedDevice: device})
      const cached = device.trusted ? memory.catalogs[scope] : undefined
      // Register cached custom backend prefixes before the first Harness refresh.
      for (const item of [...(cached?.workspaces ?? []), ...(cached?.sessions ?? [])]) {
        if (item.backend !== undefined) registerAcpBackendId(item.backend)
      }
      const sameHost = get().selectedDevice?.deviceId === device.deviceId
      if (!sameHost) {
        runtime.offlineOnlySessionIds.clear()
        runtime.clearCompletedCodexTurns()
        void useAttentionStore.getState().detachConnection()
      }
      // reconnect() marks recovery before delegating here. A direct connect starts
      // a new usage lifecycle even when choosing the same Host again.
      const recovering = sameHost && get().connection.phase === 'reconnecting'
      // In-memory catalogs belong to one Host; keep them only across its reconnect.
      set(state => ({
        ...(!recovering ? { currentWorkSessionIds: [] } : {}),
        ...(!sameHost ? { selectedSession: undefined, messages: {}, feedbackBySession: {} } : {}),
        sessionLifecycles: {},
        sessionProjectionSeqs: {},
        harnessTimeline: undefined,
        permissionSelecting: false,
        modelSelecting: false,
        agentPresetSelecting: false,
        agentPresetLoading: false,
        agentTeamToggling: false,
        busyAction: undefined,
        codexReadySessionId: undefined,
        selectedDevice: device,
        connection: { phase: 'connecting', stats: { mode: 'Disconnected', connected: false } },
        admission: undefined,
        connectionStage: 'authenticating',
        connectionProbeOrder: [],
        connectionNetworkDetails: undefined,
        hostDescriptor: undefined,
        agentsOnly: false,
        hostSessionEvents: false,
        hostWorkspaceGit: false,
        hostWorkspaceGitTurns: false,
        acpMessageForkSupported: false,
        codexAvailable: false,
        cursorAvailable: false,
        antigravityAvailable: false,
        piAvailable: false,
        opencodeAvailable: false,
        claudeAvailable: false,
        hermesAvailable: false,
        kimiAvailable: false,
        copilotAvailable: false,
        workspaceCatalog: undefined,
        workspaces: sameHost ? state.workspaces : cached?.workspaces ?? [],
        sessions: sameHost ? state.sessions : cached?.sessions ?? [],
        archivedSessionIds: sameHost ? state.archivedSessionIds : cached?.archivedSessionIds ?? [],
        archivedSessionsLoading: false,
        pinnedSessionIds: sameHost ? state.pinnedSessionIds : cached?.pinnedSessionIds ?? [],
        sessionModels: undefined,
        error: undefined,
      }))
      try {
        await runtime.connection.prepareConnection(recovering)
        if (generation !== runtime.connectionGeneration) return false
        await runtime.closeActiveCodexStream(false)
        await runtime.closeActiveCursorStream(false)
        const { api, credentials } = await serverSession.authenticate(config.baseUrl, identity)
        await gatewayWrite
        const stored = failedGatewayDeletes.has(routeKey) ? null : await loadHostGateway(routeKey).catch(() => null)
        if (generation !== runtime.connectionGeneration) return false
        const gatewayCached = isGatewayOrigin(config.baseUrl, stored)
        const gateway = gatewayCached ? stored : await api.discoverHostGateway(device.deviceId)
        const preference = get().transportPreference
        // Only the current recovery attempt may bypass automatic selection.
        const quickRelay = preference === 'auto' && options.forceRelay === true
        const forceRelay = preference === 'relay' || quickRelay
        const preferredTransports: readonly PreferredTransport[] = forceRelay ? ['relay']
          : preference === 'turn' ? ['turn', 'relay'] : await resolveAutomaticPreferredTransports()
        if (generation !== runtime.connectionGeneration) return false
        const tokenStore = await loadAdmissionTokenStore()
        if (generation !== runtime.connectionGeneration) return false
        connectionLog('route', {
          generation, lane: gatewayLane(config.baseUrl, gateway), gatewayCached, forceRelay,
          reason: preference === 'relay' ? 'preference' : quickRelay ? 'recovery' : preference,
          durationMs: Date.now() - startedAt,
        }, { gateway })
        set(state => ({
          connectionStage: 'transport',
          connectionProbeOrder: initialProbeTransports(preferredTransports),
          ...(quickRelay ? { connection: { ...state.connection, quickRelay: true } } : {}),
        }))
        await runtime.connection.connect(
          gateway,
          identity,
          device,
          credentials.accessToken,
          frame => runtime.enqueueMuxFrame(generation, frame),
          {
            generation,
            admission: {
              origin: config.baseUrl,
              handler: controller.handler,
              ...(tokenStore === undefined ? {} : { tokenStore }),
            },
            onAdmissionReady: () => {
              if (generation === runtime.connectionGeneration && admissionController === controller) controller.begin()
            },
            onAdmissionComplete: () => {
              if (generation === runtime.connectionGeneration && admissionController === controller) controller.complete()
            },
            refreshAccessToken: async () => {
              const session = await serverSession.authenticate(config.baseUrl, identity)
              return session.credentials.accessToken
            },
            fetchIceServers: async connectionId => {
              const session = await serverSession.authenticate(config.baseUrl, identity)
              if (generation !== runtime.connectionGeneration) return []
              return session.api.turnCredentials(connectionId, gateway)
            },
            preferredTransports: [...preferredTransports],
            forceRelay,
            onFollowInterrupted: matches => {
              const selected = get().selectedSession
              if (generation !== runtime.connectionGeneration || !selected || !matches(selected.sessionId)
                || selected.backend === 'codex' || isAcpManagedBackend(selected.backend)) return
              runtime.scheduleSessionRestore(selected, 0, 0)
            },
            onOpencodeArchived: nativeId => {
              if (generation !== runtime.connectionGeneration) return
              const sessionId = `opencode:${nativeId}`
              invalidateCatalogMetadata(runtime.connection, 'opencode')
              set(state => ({
                sessions: state.sessions.filter(item => item.sessionId !== sessionId),
                workspaces: state.workspaces.map(workspace => ({ ...workspace, sessionIds: workspace.sessionIds.filter(id => id !== sessionId) })),
                pinnedSessionIds: (state.pinnedSessionIds ?? []).filter(id => id !== sessionId),
              }))
              if (get().workspaceCatalog?.backend === 'opencode') void get().refreshWorkspaces('opencode')
            },
            onSecureHandshake: () => {
              if (generation !== runtime.connectionGeneration) return
              set(state => ({
                connectionStage: 'secure', connection: {
                  ...state.connection, stats: runtime.connection.getStats() ?? state.connection.stats,
                }
              }))
            },
            onClose: closeOptions => {
              if (generation !== runtime.connectionGeneration) return
              const { connectionStage: stage, connection, connectionNetworkDetails } = get()
              const mode = connection.phase === 'connected' ? connection.stats.mode : undefined
              connectionLog('route', {
                generation, phase: 'closed', stage, transport: closeOptions?.lastTransport ?? mode,
                retryable: closeOptions?.retryable !== false, durationMs: Date.now() - startedAt,
              }, { gateway, relay: mode === 'Relay' ? connectionNetworkDetails?.relay : undefined })
              if (closeOptions?.rediscoverGateway || stage === 'transport' || stage === 'secure') void persistGateway(routeKey, null)
              // Drop local stream handles so reconnect opens a fresh stream.
              void useAttentionStore.getState().detachConnection(generation)
              void runtime.closeActiveCodexStream(false)
              runtime.flushPendingCursorFrames()
              void runtime.closeActiveCursorStream(false)
              runtime.clearHarnessCatalogSync()
              runtime.clearArchivedSessionsState?.()
              if (get().connection.phase !== 'disconnected') {
                ++runtime.connectionGeneration
                ++runtime.sessionLoadGeneration
                const lastTransport = closeOptions?.lastTransport
                set({
                  harnessTimeline: undefined,
                  connection: { phase: 'offline', stats: { mode: 'Disconnected', connected: false }, error: zhCN.runtime.hostClosed,
                    // Only a confirmed data-leg loss may skip gateway jitter.
                    ...(!lastTransport || lastTransport === 'relay' || closeOptions?.rediscoverGateway
                      ? { errorCode: 'CONNECTION_FAILED' } : {}),
                    retryable: closeOptions?.retryable !== false },
                  connectionStage: undefined,
                  hostSessionEvents: false,
                  hostWorkspaceGit: false,
                  hostWorkspaceGitTurns: false,
                  acpMessageForkSupported: false,
                  codexAvailable: false,
                  cursorAvailable: false,
                  antigravityAvailable: false,
                  piAvailable: false,
                  opencodeAvailable: false,
                  claudeAvailable: false,
                  hermesAvailable: false,
                  kimiAvailable: false,
                  copilotAvailable: false,
                  permissionSelecting: false,
                  modelSelecting: false,
                  agentPresetSelecting: false,
                  agentPresetLoading: false,
                  agentTeamToggling: false,
                  archivedSessionsLoading: false,
                  busyAction: undefined,
                })
              }
            },
          },
        )
        if (generation !== runtime.connectionGeneration) return false
        if (stored !== gateway) await persistGateway(routeKey, gateway)
        if (generation !== runtime.connectionGeneration) return false
        set({ connectionStage: 'loading' })
        // An agents-only connection has no Harness descriptor or session mux.
        const agentsOnly = runtime.connection.agentsOnly === true
        const hostDescriptor = agentsOnly ? undefined : await runtime.connection.requireProxy().hostDescribe()
        const connectionNetworkDetails = await runtime.connection.getNetworkDetails().catch(() => undefined)
        if (generation !== runtime.connectionGeneration) return false
        const connectedStats = runtime.connection.getStats() ?? { mode: 'Relay', connected: true }
        set({
          hostDescriptor,
          agentsOnly,
          hostSessionEvents: runtime.connection.hasSessionEvents(),
          hostWorkspaceGit: runtime.connection.hasWorkspaceGit?.() ?? false,
          hostWorkspaceGitTurns: runtime.connection.hasWorkspaceGitTurns?.() ?? false,
          acpMessageForkSupported: runtime.connection.hasAcpMessageFork?.() ?? false,
          codexAvailable: runtime.connection.hasCodex(),
          cursorAvailable: runtime.connection.hasCursor(),
          antigravityAvailable: runtime.connection.hasAntigravity(),
          piAvailable: runtime.connection.hasPi(),
          opencodeAvailable: runtime.connection.hasOpencode(),
          claudeAvailable: runtime.connection.hasClaude(),
          hermesAvailable: runtime.connection.hasHermes(),
          kimiAvailable: runtime.connection.hasKimi(),
          copilotAvailable: runtime.connection.hasCopilot(),
          customAcpBackends: runtime.connection.customAcpBackends?.() ?? [],
          connectionStage: 'ready',
          connectionNetworkDetails,
          lastConnectedDeviceId: device.deviceId,
          pendingAutoConnectDeviceId: undefined,
          connection: { phase: 'connected', stats: connectedStats },
        })
        runtime.connectionStartedAt = Date.now()
        connectionLog('route', { generation, phase: 'ready', transport: connectedStats.mode, durationMs: Date.now() - startedAt },
          { gateway, relay: connectedStats.mode === 'Relay' ? connectionNetworkDetails?.relay : undefined })
        void useAttentionStore.getState().attachConnection({
          hostId: device.deviceId,
          generation,
          advertisedSupported: runtime.connection.hasAttentionInbox?.() === true,
          client: runtime.connection.getAttentionClient?.(),
        })
        // A storage failure must not retire an authenticated, usable carrier.
        try { await saveLastConnectedDeviceId(device.deviceId) } catch { /* best-effort preference */ }
        if (generation !== runtime.connectionGeneration || get().connection.phase !== 'connected') return false
        if (!recovering) {
          const selected = get().selectedSession
          if (
            selected !== undefined
            && runtime.offlineOnlySessionIds.has(selected.sessionId)
            && !get().busyAction?.startsWith('session:')
            && get().busyAction !== 'send-message'
          ) {
            void get().openSession(selected)
          }
        }
        controller.dispose()
        if (admissionController === controller) admissionController = undefined
        return true
      } catch (error) {
        if (generation !== runtime.connectionGeneration) {
          controller.dispose()
          return false
        }
        const cancelled = controller.cancelled
        const admissionFailed = !cancelled && controller.started && !controller.completed
        controller.dispose()
        if (admissionController === controller) admissionController = undefined
        // Capture before close(): the carrier's close handler clears it.
        const failedStage = get().connectionStage
        const errorCode = error instanceof Error && 'code' in error && typeof error.code === 'string' ? error.code : undefined
        const retryable = error instanceof Error && 'retryable' in error && typeof error.retryable === 'boolean' ? error.retryable : undefined
        const message = cancelled
          ? zhCN.admission.cancelled
          : admissionFailed
            ? errorCode === 'RPC_TIMEOUT'
              ? friendlyError(error)
              : errorCode?.startsWith('ADMISSION_') === true ? admissionFailureMessage(errorCode) : zhCN.admission.failed
            : friendlyError(error)
        const connectionCode = cancelled ? 'ADMISSION_CANCELLED' : errorCode
        connectionLog('route', {
          generation, phase: 'failed', stage: failedStage, durationMs: Date.now() - startedAt,
          reason: cancelled ? 'admission-cancelled' : admissionFailed ? 'admission-failed' : connectionFailure(error),
          code: connectionCode, retryable,
        })
        if (failedStage === 'transport' || (failedStage === 'secure' && !controller.started)) {
          await persistGateway(routeKey, null)
        }
        if (generation !== runtime.connectionGeneration) return false
        await runtime.connection.close({
          preserveRecovery: recovering && !cancelled && !admissionFailed && !isSessionAuthError(error),
        })
        if (generation !== runtime.connectionGeneration) return false
        if (isSessionAuthError(error)) {
          await get().requireReauth(friendlyError(error))
          return false
        }
        set({
          connection: {
            phase: 'offline',
            stats: { mode: 'Disconnected', connected: false },
            error: message,
            ...(connectionCode !== undefined ? { errorCode: connectionCode } : {}),
            ...(cancelled || admissionFailed ? { retryable: false } : retryable !== undefined ? { retryable } : {}),
          },
          admission: admissionFailed ? { phase: 'failed', code: errorCode ?? 'ADMISSION_FAILED', message } : undefined,
          connectionStage: undefined,
          hostWorkspaceGit: false,
          hostWorkspaceGitTurns: false,
          acpMessageForkSupported: false,
          codexAvailable: false,
          cursorAvailable: false,
          antigravityAvailable: false,
          piAvailable: false,
          opencodeAvailable: false,
          claudeAvailable: false,
          hermesAvailable: false,
          kimiAvailable: false,
          copilotAvailable: false,
          error: message,
        })
        return false
      }
    },

    reconnect(options = {}) {
      if (runtime.reconnectFlight !== undefined) return runtime.reconnectFlight
      const device = get().selectedDevice
      const phase = get().connection.phase
      if (device === undefined || phase === 'connecting' || phase === 'reconnecting') return Promise.resolve(false)
      set(state => ({ connection: { ...state.connection, phase: 'reconnecting', error: undefined } }))
      const task = (async () => {
        if (!await get().connectDevice(device, options)) return false
        if (get().selectedDevice?.deviceId !== device.deviceId || get().connection.phase !== 'connected') return false
        const session = get().selectedSession
        if (options.restoreSession !== false && session !== undefined) {
          return get().openSession(session, { fillCompletedTurn: false, recoveryAttempt: 0 })
        }
        return true
      })()
      runtime.reconnectFlight = task
      void task.finally(() => { if (runtime.reconnectFlight === task) runtime.reconnectFlight = undefined })
      return task
    },

    chooseAdmissionMethod(method) {
      admissionController?.selectMethod(method)
    },

    submitAdmissionPassword(password, remember) {
      admissionController?.submitPassword(password, remember)
    },

    cancelAdmission() {
      const controller = admissionController
      if (controller === undefined || controller.completed || controller.cancelled) return
      controller.cancel()
      set({ admission: undefined })
      void runtime.connection.close().catch(() => undefined)
    },

    dismissAdmission() {
      if (get().admission?.phase === 'failed') set({ admission: undefined })
    },

    async resumeConnection(reason = 'foreground') {
      const sequence = ++resumeSequence
      const { selectedDevice, connection } = get()
      if (selectedDevice === undefined || get().reauthRequired || !isAppActive()) return
      if (connection.phase === 'offline') {
        if (connection.retryable === false) return
        await get().reconnect()
        return
      }
      if (connection.phase !== 'connected') return
      const generation = runtime.connectionGeneration
      const started = Date.now()
      const report = (outcome: 'kept' | 'reconnect', attempt: number) => connectionLog('carrier-check', {
        reason, outcome, attempt, transport: connection.stats.mode, durationMs: Math.max(0, Date.now() - started),
      })
      // onClose hands an offline carrier to the jittered recovery owner. A
      // late health result must not compete with it or bypass its budget.
      const stillCurrent = () => sequence === resumeSequence && generation === runtime.connectionGeneration && isAppActive()
        && !get().reauthRequired && get().selectedDevice?.deviceId === selectedDevice.deviceId
        && get().connection.phase === 'connected'
      const restoreHealthySessionState = async () => {
        await get().refreshConnectionNetworkDetails()
        if (!stillCurrent()) return
        const selected = get().selectedSession
        if (
          selected !== undefined
          && runtime.offlineOnlySessionIds.has(selected.sessionId)
          && !get().busyAction?.startsWith('session:')
          && get().busyAction !== 'send-message'
        ) {
          void get().openSession(selected)
        } else if (
          selected?.backend === 'codex'
          && !get().busyAction?.startsWith('session:')
          && (runtime.activeCodexStream === undefined || get().codexReadySessionId !== selected.sessionId)
        ) {
          void get().openSession(selected, { fillCompletedTurn: false })
        } else if (
          selected?.backend === 'codex'
          && runtime.activeCodexStream !== undefined
          && (selected.running || runtime.activeCodexTimeline?.activeTurnId !== undefined)
          && !get().busyAction?.startsWith('session:')
          && get().busyAction !== 'send-message'
        ) {
          void reconcileActiveCodexSession({ get, set, runtime }, selected, generation)
        } else if (
          isAcpManagedBackend(selected?.backend)
          && !get().busyAction?.startsWith('session:')
          && runtime.activeCursorStream === undefined
        ) {
          void get().openSession(selected, { fillCompletedTurn: false })
        } else if (selected && isAcpManagedBackend(selected.backend) && selected.running && runtime.activeCursorStream !== undefined
          && !get().busyAction?.startsWith('session:') && get().busyAction !== 'send-message') {
          // The live subscription is still open. Closing it via openSession drops
          // in-flight deltas, approvals and prompt_completed, and the reopen would
          // discard the already streamed reply. Reconcile read-only with Host truth.
          void reconcileAcpStream({ get, set, runtime }, selected).catch(() => undefined)
        }
      }
      const result = await checkCarrierHealth(runtime.connection, stillCurrent, reason !== 'foreground')
      if (!result || !stillCurrent()) return
      report(result.healthy ? 'kept' : 'reconnect', result.attempt)
      if (result.healthy) await restoreHealthySessionState()
      else await get().reconnect()
    },

    async refreshConnectionNetworkDetails() {
      if (get().connection.phase !== 'connected') return
      const generation = runtime.connectionGeneration
      const details = await runtime.connection.getNetworkDetails().catch(() => undefined)
      if (details !== undefined && generation === runtime.connectionGeneration && get().connection.phase === 'connected') {
        set(state => ({
          connectionNetworkDetails: details,
          connection: { ...state.connection, stats: runtime.connection.getStats() ?? state.connection.stats },
        }))
      }
    },

    async disconnect() {
      runtime.flushPendingMuxFrames()
      runtime.flushPendingCursorFrames()
      const generation = ++runtime.connectionGeneration
      admissionController?.dispose()
      admissionController = undefined
      ++runtime.sessionLoadGeneration
      runtime.reconnectFlight = undefined
      // Cancel pending recovery synchronously, before waiting on old streams.
      set({ connection: disconnected, selectedDevice: undefined, admission: undefined })
      runtime.clearPendingMuxFrames()
      runtime.clearHarnessCatalogSync()
      runtime.clearArchivedSessionsState?.()
      void useAttentionStore.getState().detachConnection()
      sessionFileStatCache.clear()
      await runtime.closeActiveCodexStream(false)
      if (generation !== runtime.connectionGeneration) return
      await runtime.closeActiveCursorStream(false)
      if (generation !== runtime.connectionGeneration) return
      await runtime.connection.close()
      if (generation !== runtime.connectionGeneration) return
      runtime.codexModelSelections.clear()
      runtime.offlineOnlySessionIds.clear()
      runtime.clearCompletedCodexTurns()
      set({
        connection: disconnected,
        connectionStage: undefined,
        connectionProbeOrder: [],
        connectionNetworkDetails: undefined,
        selectedDevice: undefined,
        hostDescriptor: undefined,
        agentsOnly: false,
        hostSessionEvents: false,
        hostWorkspaceGit: false,
        hostWorkspaceGitTurns: false,
        acpMessageForkSupported: false,
        codexAvailable: false,
        cursorAvailable: false,
        antigravityAvailable: false,
        piAvailable: false,
        opencodeAvailable: false,
        claudeAvailable: false,
        hermesAvailable: false,
        kimiAvailable: false,
        copilotAvailable: false,
        workspaceCatalog: undefined,
        workspaces: [],
        archivedSessionIds: [],
        archivedSessionsLoading: false,
        pinnedSessionIds: [],
        sessions: [],
        selectedSession: undefined,
        scheduleTasks: [],
        scheduleLoading: false,
        scheduleError: undefined,
        currentWorkSessionIds: [],
        sessionLifecycles: {},
        sessionProjectionSeqs: {},
        harnessTimeline: undefined,
        sessionModels: undefined,
        permissionSelecting: false,
        modelSelecting: false,
        agentPresetOptions: undefined,
        agentPresetLoading: false,
        agentPresetSelecting: false,
        agentTeamToggling: false,
        historyHasMore: false,
        historyTurnIncomplete: false,
        historyLoadingOlder: false,
        oldestLoadedSeq: undefined,
      })
    },

    setOffline() {
      if (get().connection.phase !== 'disconnected' && get().connection.phase !== 'offline') {
        const preserveRecovery = get().connection.phase === 'connected' || runtime.reconnectFlight !== undefined
        admissionController?.dispose()
        admissionController = undefined
        runtime.flushPendingMuxFrames()
        runtime.flushPendingCursorFrames()
        ++runtime.connectionGeneration
        ++runtime.sessionLoadGeneration
        runtime.reconnectFlight = undefined
        // Retire the dead carrier while keeping Android's existing service
        // under the bounded recovery owner's control during a network loss.
        void runtime.connection.close({ preserveRecovery }).catch(() => undefined)
        runtime.clearPendingMuxFrames()
        runtime.clearHarnessCatalogSync()
        runtime.clearArchivedSessionsState?.()
        void useAttentionStore.getState().detachConnection()
        sessionFileStatCache.clear()
        void runtime.closeActiveCodexStream(false)
        void runtime.closeActiveCursorStream(false)
        set(state => ({
          harnessTimeline: undefined,
          admission: undefined,
          connection: { phase: 'offline', stats: { mode: 'Disconnected', connected: false }, error: zhCN.runtime.networkUnavailable,
            ...(state.connection.retryable === false ? { retryable: false } : {}) },
          hostSessionEvents: false,
          hostWorkspaceGit: false,
          hostWorkspaceGitTurns: false,
          acpMessageForkSupported: false,
          codexAvailable: false,
          archivedSessionsLoading: false,
          busyAction: undefined,
          permissionSelecting: false,
          modelSelecting: false,
          agentPresetSelecting: false,
          agentPresetLoading: false,
          agentTeamToggling: false,
          cursorAvailable: false,
          antigravityAvailable: false,
          piAvailable: false,
          opencodeAvailable: false,
          claudeAvailable: false,
          hermesAvailable: false,
          kimiAvailable: false,
          copilotAvailable: false,
          sessions: state.sessions.map(item =>
            (isAcpManagedBackend(item.backend) || item.backend === 'codex') && item.running ? { ...item, running: false } : item,
          ),
          selectedSession: state.selectedSession !== undefined
            && (isAcpManagedBackend(state.selectedSession.backend) || state.selectedSession.backend === 'codex')
            && state.selectedSession.running
            ? { ...state.selectedSession, running: false }
            : state.selectedSession,
        }))
      }
    },
  }
}
