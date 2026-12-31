import { triggerSelectionHaptic } from '../ui/haptics'
import { friendlyError } from '../lib/errors'
import { beginCatalogRefresh, catalogMutationVersion, invalidateCatalogMetadata, mergeBackendPinnedSessionIds } from '../lib/session-backend'
import {
  filterVisibleAcpCatalog,
  isAcpManagedBackend,
  workspaceStableKey,
  type AcpCatalogFilterOptions,
} from '../lib/workspace-key'
import { getVisibleWorkspaceSessions, mergeHarnessActiveSessions } from '../lib/workspace-sessions'
import { strings as zhCN } from '../locales/i18n'
import { loadAcpBackendCatalog, mergeAcpBackendCatalog } from '../services/acp-backends'
import * as browseMemory from '../services/browse-memory'
import { createNativeRpcId } from '../services/rpc-id'
import { mergeCodexTitle } from './codex-session-state'
import { codexPermissionPreset, createCodexWorkspace, loadCodexCatalog, withCodexPermission } from '../services/codex'
import { createAcpWorkspace } from '../services/cursor'
import type { AndroidRemoteRuntime } from '../services/remote-runtime'
import type { RemoteSession, WorkspaceView } from '../types'
import { acpClientForBackend, acpUnavailableMessage, hasAcpBackendFor } from './acp-backend-helpers'
import type { AppState, StoreAccess } from './store-state'
import { AccountEffects } from './account-effects'

interface WorkspaceAccess extends StoreAccess {
  connection: AndroidRemoteRuntime
  getConnectionGeneration(): number
  closeActiveCursorStream(notifyRemote?: boolean): Promise<void>
  reconcileCodexSession?(session: RemoteSession, previousSelected?: RemoteSession): void
}

export function createWorkspaceActions({ set, get, connection, getConnectionGeneration, closeActiveCursorStream, reconcileCodexSession }: WorkspaceAccess, effects = new AccountEffects()): Pick<AppState,
  'refreshWorkspaces' | 'refreshPluginAccess' | 'workspaceRename' | 'workspaceDelete' | 'workspaceMove' | 'toggleFavoriteWorkspace' | 'removeFavoriteWorkspace' | 'openFavoriteWorkspaceSession' | 'hostCreateDirectory' | 'hostListDirectory' | 'workspaceCreate'> {
  let mutationGeneration = 0
  let refreshGeneration = 0

  function catalogOptions(): AcpCatalogFilterOptions {
    const state = get()
    const scope = browseMemory.browseScope?.(state)
    return {
      deletedKeys: scope ? browseMemory.getDeletedAcpWorkspaceKeys?.(scope) : undefined,
      platform: state.selectedDevice?.platform,
    }
  }

  function persistCatalogNow(): void {
    const state = get()
    if (!state.selectedDevice) return
    try {
      const scope = browseMemory.browseScope?.(state)
      if (!scope) return
      if (browseMemory.saveBrowseCatalog?.(scope, state.workspaces, state.sessions, {
        pinnedSessionIds: state.pinnedSessionIds,
        archivedSessionIds: state.archivedSessionIds,
      })) void Promise.resolve(browseMemory.flushBrowseMemory?.()).catch(() => undefined)
    } catch { /* ignore partial mock environments */ }
  }

  async function clearDeletedShortcuts(target: WorkspaceView | undefined): Promise<void> {
    const device = get().selectedDevice
    if (!target || !device) return
    const stableKey = workspaceStableKey(target, device.platform)
    const matchesTarget = (item: { deviceId: string; key: string; workspaceId: string }) =>
      item.deviceId === device.deviceId && (item.key === stableKey || item.workspaceId === target.workspaceId)
    // The remote mutation already succeeded: keep its local cleanup across
    // reauthentication, but never write into a different shortcut owner.
    const current = effects.captureCommittedShortcutOwner(get)
    await effects.run(() => effects.pruneCommittedShortcuts({ get, set }, item => !matchesTarget(item), current))
  }

  function captureConnection() {
    const generation = getConnectionGeneration()
    const deviceId = get().selectedDevice?.deviceId
    const { config, identity } = get()
    let sameBackend = () => true
    return {
      bind<T>(requireBackend: () => T): T {
        const client = requireBackend()
        const previous = sameBackend
        sameBackend = () => {
          try { return previous() && requireBackend() === client } catch { return false }
        }
        return client
      },
      current: () => generation === getConnectionGeneration()
        && get().config === config && get().identity === identity
        && get().connection.phase === 'connected'
        && get().selectedDevice?.deviceId === deviceId && sameBackend(),
    }
  }

  function beginMutation() {
    const scope = captureConnection()
    const operation = ++mutationGeneration
    const busyAction = get().busyAction
    return {
      bind: scope.bind,
      current: () => scope.current() && operation === mutationGeneration && get().busyAction === busyAction,
    }
  }

  return {
    async refreshPluginAccess() {
      if (get().connection.phase !== 'connected') return
      const scope = captureConnection()
      await connection.refreshBackends()
      if (!scope.current()) return
      const hostPluginAccess = connection.getPluginAccess?.()
      set({
        hostPluginRouteSupported: connection.hasPluginRoute?.() ?? false,
        hostGrindPluginSupported: connection.hasGrindPlugin?.() ?? false,
        hostPluginAccess,
      })
      if (hostPluginAccess !== undefined) {
        const memScope = browseMemory.browseScope?.(get())
        if (memScope) browseMemory.savePluginAccessSnapshot?.(memScope, hostPluginAccess)
      }
    },

    async refreshWorkspaces(backend = get().workspaceCatalog?.backend ?? 'harness') {
      if (get().connection.phase !== 'connected') return
      if (backend === 'harness' && get().agentsOnly) {
        const firstAgent = connection.hasCodex() ? 'codex' : connection.acpBackendIds()[0]
        if (!firstAgent) return
        backend = firstAgent
      }
      const scope = captureConnection()
      const refresh = ++refreshGeneration
      const metadataVersion = beginCatalogRefresh(connection, backend)
      const mutation = mutationGeneration
      // Cold start restores the last Codex thread concurrently with the drawer
      // refresh. Starting or finishing that read must not discard the catalog.
      const blockingAction = () => {
        const action = get().busyAction
        return backend === 'codex' && action?.startsWith('session:codex:') ? undefined : action
      }
      const busyAction = blockingAction()
      const current = () => scope.current() && refresh === refreshGeneration
        && mutation === mutationGeneration && blockingAction() === busyAction
        && (backend !== 'opencode' || metadataVersion === catalogMutationVersion(connection, backend))
      set({ workspaceCatalog: { backend, loading: true } })
      try {
        await connection.refreshBackends()
        if (!current()) return
        let catalog: { workspaces: WorkspaceView[]; sessions: RemoteSession[]; pinnedSessionIds?: string[] }
        let archivedSessionIds: string[] | undefined
        let pinnedSessionIds: string[] | undefined
        const filterOpts = catalogOptions()
        switch (backend) {
          case 'harness': {
            const proxy = scope.bind(() => connection.requireProxy())
            const [workspaces, sessions] = await Promise.all([proxy.workspaceList(), proxy.sessionList()])
            catalog = { workspaces: workspaces.items, sessions }
            archivedSessionIds = workspaces.archivedSessionIds
            pinnedSessionIds = workspaces.pinnedSessionIds
            break
          }
          case 'codex': {
            const titles = new Map(get().sessions.map(item => [item.sessionId, item.title]))
            catalog = await loadCodexCatalog(scope.bind(() => connection.requireCodex()))
            const previous = new Map(get().sessions.map(item => [item.sessionId, item]))
            catalog.sessions = catalog.sessions.map(item => {
              const latest = previous.get(item.sessionId)
              const incoming = latest?.title && latest.title !== titles.get(item.sessionId)
                ? { ...item, title: latest.title } : item
              // thread/list omits goals. Only a goal read/frame can replace or
              // explicitly clear the confirmed in-memory projection.
              const goal = latest?.projections?.values?.goal
              const merged = incoming.projections?.values?.goal === undefined && goal !== undefined
                ? { ...incoming, projections: {
                  ...incoming.projections,
                  values: { ...incoming.projections?.values, goal },
                } } : incoming
              return mergeCodexTitle(merged, latest)
            })
            const current = get().selectedSession
            if (current?.backend === 'codex' && get().codexReadySessionId === current.sessionId) {
              catalog.sessions = catalog.sessions.map(session => session.sessionId === current.sessionId
                ? withCodexPermission(session, codexPermissionPreset(current)) : session)
            }
            break
          }
          default: {
            if (isAcpManagedBackend(backend)) {
              const requireClient = backend === 'cursor'
                ? (connection as unknown as { requireCursor?: () => Parameters<typeof loadAcpBackendCatalog>[1] }).requireCursor
                : () => acpClientForBackend(connection, backend)
              if (typeof requireClient === 'function') {
                catalog = mergeAcpBackendCatalog(
                  backend,
                  await loadAcpBackendCatalog(backend, scope.bind(() => requireClient.call(connection)), get().workspaces, undefined, filterOpts),
                  get().workspaces,
                  get().sessions,
                  filterOpts,
                )
              } else {
                catalog = filterVisibleAcpCatalog(
                  backend,
                  get().workspaces.filter(item => item.backend === backend),
                  get().sessions.filter(item => item.backend === backend),
                  filterOpts.deletedKeys,
                  filterOpts.platform,
                )
              }
            } else {
              catalog = { workspaces: [], sessions: [] }
            }
            break
          }
        }
        if (!current()) return
        if (metadataVersion !== catalogMutationVersion(connection, backend)) {
          set({ workspaceCatalog: { backend, loading: false } })
          return
        }
        const previousSelected = get().selectedSession
        set(state => {
          const nextArchived = archivedSessionIds ?? state.archivedSessionIds ?? []
          const archivedSet = new Set(nextArchived)
          const currentPinned = state.pinnedSessionIds ?? []
          const rawBackendPinned = backend === 'harness' ? pinnedSessionIds : catalog.pinnedSessionIds
          const nextPinnedSessionIds = rawBackendPinned !== undefined
            ? mergeBackendPinnedSessionIds(currentPinned, backend, rawBackendPinned)
                .filter(id => !archivedSet.has(id))
            : archivedSessionIds !== undefined
              ? currentPinned.filter(id => !archivedSet.has(id))
              : undefined
          const hostPluginAccess = connection.getPluginAccess?.()
          if (hostPluginAccess !== undefined) {
            const memScope = browseMemory.browseScope?.(state)
            if (memScope) browseMemory.savePluginAccessSnapshot?.(memScope, hostPluginAccess)
          }
          return {
            hostWorkspaceGit: connection.hasWorkspaceGit?.() ?? false,
            hostWorkspaceGitTurns: connection.hasWorkspaceGitTurns?.() ?? false,
            hostPluginRouteSupported: connection.hasPluginRoute?.() ?? false,
            hostGrindPluginSupported: connection.hasGrindPlugin?.() ?? false,
            hostPluginAccess,
            acpMessageForkSupported: connection.hasAcpMessageFork?.() ?? false,
            codexAvailable: connection.hasCodex(),
            cursorAvailable: connection.hasCursor(),
            antigravityAvailable: connection.hasAntigravity(),
            piAvailable: connection.hasPi(),
            opencodeAvailable: connection.hasOpencode(),
            opencodeArchiveSupported: connection.hasOpencodeArchive?.() ?? false,
            claudeAvailable: connection.hasClaude(),
            hermesAvailable: connection.hasHermes(),
            kimiAvailable: connection.hasKimi(),
            copilotAvailable: connection.hasCopilot(),
            customAcpBackends: connection.customAcpBackends?.() ?? [],
            workspaces: [...state.workspaces.filter(item => (item.backend ?? 'harness') !== backend), ...catalog.workspaces],
            sessions: backend === 'harness'
              ? mergeHarnessActiveSessions(state.sessions, catalog.sessions, nextArchived)
              : [...state.sessions.filter(item => (item.backend ?? 'harness') !== backend), ...catalog.sessions],
            ...(archivedSessionIds === undefined ? {} : { archivedSessionIds }),
            ...(nextPinnedSessionIds === undefined ? {} : { pinnedSessionIds: nextPinnedSessionIds }),
            selectedSession: catalog.sessions.find(item => item.sessionId === state.selectedSession?.sessionId) ?? state.selectedSession,
            workspaceCatalog: { backend, loading: false },
          }
        })
        persistCatalogNow()
        if (
          backend === 'codex'
          && current()
          && !get().busyAction?.startsWith('session:')
          && get().busyAction !== 'send-message'
        ) {
          const selected = get().selectedSession
          if (selected?.backend === 'codex') {
            reconcileCodexSession?.(selected, previousSelected)
          }
        }
      } catch (error) {
        if (!current()) return
        // A category failure stays with that category, including late tab switches.
        set({ workspaceCatalog: { backend, loading: false, error: friendlyError(error) } })
      } finally {
        if (scope.current() && refresh === refreshGeneration && get().workspaceCatalog?.loading) {
          set({ workspaceCatalog: { backend, loading: false } })
        }
      }
    },

    async workspaceRename(workspaceId, title) {
      if (get().connection.phase !== 'connected') return false
      set({ busyAction: `rename-workspace:${workspaceId}`, error: undefined })
      const scope = beginMutation()
      try {
        const target = get().workspaces.find(item => item.workspaceId === workspaceId)
        if (target?.backend === 'codex') {
          throw new Error(zhCN.runtime.codexWorkspaceReadOnly)
        }
        if (target !== undefined && isAcpManagedBackend(target.backend)) {
          const nextTitle = title.trim()
          if (nextTitle.length === 0) throw new Error(zhCN.workspaces.namePlaceholder)
          const acpClient = acpClientFor(connection, target.backend)
          await ignoreMethodNotFound(() => acpClient?.renameWorkspace?.(target.path, target.backend!, nextTitle))
          if (!scope.current()) return false
          set(state => ({
            workspaces: state.workspaces.map(item => item.workspaceId === workspaceId
              ? { ...item, title: nextTitle, updatedAt: new Date().toISOString() }
              : item),
            busyAction: undefined,
          }))
          persistCatalogNow()
          return true
        }
        const proxy = scope.bind(() => connection.requireProxy())
        const workspace = await proxy.workspaceRename(workspaceId, title)
        if (!scope.current()) return false
        set(state => ({
          workspaces: state.workspaces.map(item => item.workspaceId === workspaceId ? workspace : item),
          busyAction: undefined,
        }))
        return true
      } catch (error) {
        if (!scope.current()) return false
        set({ busyAction: undefined, error: friendlyError(error) })
        return false
      }
    },

    async workspaceDelete(workspaceId) {
      if (get().connection.phase !== 'connected') return false
      set({ busyAction: `delete-workspace:${workspaceId}`, error: undefined })
      const scope = beginMutation()
      try {
        const target = get().workspaces.find(item => item.workspaceId === workspaceId)
        if (target?.backend === 'codex') {
          throw new Error(zhCN.runtime.codexWorkspaceReadOnly)
        }
        if (target !== undefined && isAcpManagedBackend(target.backend)) {
          const targetBackend = target.backend
          const targetPath = target.path
          const acpClient = acpClientFor(connection, targetBackend)
          await ignoreMethodNotFound(() => acpClient?.deleteWorkspace?.(targetPath, targetBackend))
          if (!scope.current()) return false
          const sessionIds = new Set(target.sessionIds)
          const selected = get().selectedSession
          if (selected !== undefined && sessionIds.has(selected.sessionId)) {
            await closeActiveCursorStream()
            if (!scope.current()) return false
          }
          const currentState = get()
          const memScope = browseMemory.browseScope?.(currentState)
          if (memScope) {
            browseMemory.markDeletedAcpWorkspace?.(memScope, targetBackend, targetPath, currentState.selectedDevice?.platform)
          }
          invalidateCatalogMetadata(connection, targetBackend)
          set(state => ({
            workspaces: state.workspaces.filter(item => item.workspaceId !== workspaceId),
            sessions: state.sessions.filter(session => !sessionIds.has(session.sessionId)),
            pinnedSessionIds: (state.pinnedSessionIds ?? []).filter(id => !sessionIds.has(id)),
            messages: Object.fromEntries(Object.entries(state.messages).filter(([id]) => !sessionIds.has(id))),
            selectedSession: state.selectedSession !== undefined && sessionIds.has(state.selectedSession.sessionId)
              ? undefined
              : state.selectedSession,
            sessionModels: state.selectedSession !== undefined && sessionIds.has(state.selectedSession.sessionId)
              ? undefined
              : state.sessionModels,
            busyAction: undefined,
          }))
          persistCatalogNow()
          await clearDeletedShortcuts(target)
          return true
        }
        const proxy = scope.bind(() => connection.requireProxy())
        await proxy.workspaceDelete(workspaceId)
        if (!scope.current()) return false
        const sessionIds = new Set(target?.sessionIds ?? [])
        invalidateCatalogMetadata(connection, 'harness')
        set(state => ({
          workspaces: state.workspaces.filter(item => item.workspaceId !== workspaceId),
          sessions: state.sessions.filter(session => !sessionIds.has(session.sessionId)),
          pinnedSessionIds: (state.pinnedSessionIds ?? []).filter(id => !sessionIds.has(id)),
          busyAction: undefined,
        }))
        persistCatalogNow()
        await clearDeletedShortcuts(target)
        return true
      } catch (error) {
        if (!scope.current()) return false
        set({ busyAction: undefined, error: friendlyError(error) })
        return false
      }
    },

    async workspaceMove(workspaceId, beforeWorkspaceId) {
      if (get().connection.phase !== 'connected') return false
      set({ busyAction: `move-workspace:${workspaceId}`, error: undefined })
      const scope = beginMutation()
      try {
        const target = get().workspaces.find(item => item.workspaceId === workspaceId)
        const before = beforeWorkspaceId === undefined
          ? undefined
          : get().workspaces.find(item => item.workspaceId === beforeWorkspaceId)
        if (target?.backend === 'codex' || before?.backend === 'codex') {
          throw new Error(zhCN.runtime.codexWorkspaceReadOnly)
        }
        if (isAcpManagedBackend(target?.backend) || isAcpManagedBackend(before?.backend)) {
          const reorderBackend = isAcpManagedBackend(target?.backend) ? target.backend : before?.backend
          let reorderedItems: WorkspaceView[] = []
          set(state => {
            const items = state.workspaces.slice()
            const from = items.findIndex(item => item.workspaceId === workspaceId)
            if (from < 0) return { busyAction: undefined }
            const [workspace] = items.splice(from, 1)
            if (workspace === undefined) return { busyAction: undefined }
            const to = beforeWorkspaceId === undefined
              ? items.length
              : items.findIndex(item => item.workspaceId === beforeWorkspaceId)
            items.splice(to < 0 ? items.length : to, 0, workspace)
            reorderedItems = items
            return { workspaces: items, busyAction: undefined }
          })
          if (reorderBackend !== undefined && isAcpManagedBackend(reorderBackend)) {
            const acpClient = acpClientFor(connection, reorderBackend)
            const paths = reorderedItems.filter(w => w.backend === reorderBackend).map(w => w.path)
            if (paths.length > 0) {
              await ignoreMethodNotFound(() => acpClient?.reorderWorkspaces?.(reorderBackend, paths))
            }
          }
          persistCatalogNow()
          return true
        }
        const proxy = scope.bind(() => connection.requireProxy())
        const workspaceIds = await proxy.workspaceInsertBefore(workspaceId, beforeWorkspaceId)
        if (!scope.current()) return false
        const byId = new Map(get().workspaces.map(item => [item.workspaceId, item]))
        set({
          workspaces: [
            ...workspaceIds.flatMap(id => byId.get(id) === undefined ? [] : [byId.get(id)!]),
            ...get().workspaces.filter(item => item.backend === 'codex' || isAcpManagedBackend(item.backend)),
          ],
          busyAction: undefined,
        })
        return true
      } catch (error) {
        if (!scope.current()) return false
        set({ busyAction: undefined, error: friendlyError(error) })
        return false
      }
    },

    async toggleFavoriteWorkspace(workspace) {
      const device = get().selectedDevice
      if (device === undefined) return false
      const key = workspaceStableKey(workspace, device.platform)
      const valid = effects.capture()
      return effects.run(async () => {
        if (!valid() || !effects.allowsHost(device.deviceId)) return false
        const current = get().favoriteWorkspaces.filter(item => effects.allowsHost(item.deviceId))
        const existing = current.some(item => item.deviceId === device.deviceId && item.key === key)
        const next = existing
          ? current.filter(item => !(item.deviceId === device.deviceId && item.key === key))
          : [...current, {
            deviceId: device.deviceId,
            deviceName: get().devices?.find(item => item.deviceId === device.deviceId)?.name ?? device.name,
            key,
            workspaceId: workspace.workspaceId,
            backend: workspace.backend ?? 'harness',
            title: workspace.title,
            path: workspace.path,
            addedAt: Date.now(),
          }]
        try {
          await effects.writeShortcuts('favorites', next, set)
        } catch (error) {
          if (valid()) {
            const message = friendlyError(error)
            if (effects.needsShortcutCleanup('favorites')) effects.reportShortcutCleanupError(message)
            set({ error: message })
          }
          return existing
        }
        if (valid()) triggerSelectionHaptic()
        return !existing
      })
    },

    async removeFavoriteWorkspace(deviceId, key) {
      const valid = effects.capture()
      return effects.run(async () => {
        if (!valid()) return false
        const current = get().favoriteWorkspaces
        const next = current.filter(item => effects.allowsHost(item.deviceId) && !(item.deviceId === deviceId && item.key === key))
        if (next.length === current.length) return false
        try {
          await effects.writeShortcuts('favorites', next, set)
        } catch (error) {
          if (valid()) {
            const message = friendlyError(error)
            if (effects.needsShortcutCleanup('favorites')) effects.reportShortcutCleanupError(message)
            set({ error: message })
          }
          return false
        }
        if (valid()) triggerSelectionHaptic()
        return true
      })
    },

    async openFavoriteWorkspaceSession(key) {
      let state = get()
      if (state.connection.phase !== 'connected') return undefined
      const scope = captureConnection()
      const shortcut = [...state.favoriteWorkspaces, ...state.recentWorkspaces]
        .find(item => item.deviceId === state.selectedDevice?.deviceId && item.key === key)
      const remembered = state.workspaces.find(item => workspaceStableKey(item, state.selectedDevice?.platform) === key)
      const backend = shortcut?.backend ?? remembered?.backend ?? 'harness'
      await state.refreshWorkspaces(backend)
      state = get()
      if (!scope.current() || state.workspaceCatalog?.backend !== backend || state.workspaceCatalog.error) return undefined
      const workspace = state.workspaces.find(item => workspaceStableKey(item, state.selectedDevice?.platform) === key)
      if (workspace === undefined) return undefined
      const session = latestWorkspaceSession(state.sessions, workspace, state.archivedSessionIds)
      if (session === undefined) return undefined
      return await state.openSession(session) ? session : undefined
    },

    async hostCreateDirectory(path, name) {
      if (get().connection.phase !== 'connected') return undefined
      const scope = captureConnection()
      const result = await scope.bind(() => connection.requireProxy()).hostCreateDirectory(path, name)
      return scope.current() ? result : undefined
    },

    async hostListDirectory(path) {
      if (get().connection.phase !== 'connected') return undefined
      const scope = captureConnection()
      try {
        const result = await scope.bind(() => connection.requireProxy()).hostListDirectory(path)
        return scope.current() ? result : undefined
      } catch (error) {
        if (!scope.current()) return undefined
        set({ error: friendlyError(error) })
        return undefined
      }
    },

    async workspaceCreate(path, backend = 'harness') {
      if (get().connection.phase !== 'connected') return undefined
      set({
        busyAction: backend === 'codex'
          ? 'create-codex-workspace'
          : backend === 'cursor'
            ? 'create-cursor-workspace'
            : backend === 'pi' ? 'create-pi-workspace'
              : backend === 'antigravity'
                ? 'create-antigravity-workspace'
                : backend === 'opencode'
                  ? 'create-opencode-workspace'
                  : backend === 'claude'
                    ? 'create-claude-workspace'
                    : backend === 'hermes'
                      ? 'create-hermes-workspace'
                      : backend === 'kimi'
                        ? 'create-kimi-workspace'
                        : backend === 'copilot'
                          ? 'create-copilot-workspace'
                          : 'create-workspace',
        error: undefined,
      })
      const scope = beginMutation()
      try {
        if (backend === 'codex') {
          const workspace = await createCodexWorkspace(scope.bind(() => connection.requireCodex()), path, createNativeRpcId())
          if (!scope.current()) return undefined
          set(state => ({
            workspaces: [...state.workspaces.filter(item => item.workspaceId !== workspace.workspaceId), workspace],
            busyAction: undefined,
          }))
          return workspace
        }
        if (backend === 'cursor') {
          if (!hasAcpBackendFor(connection, 'cursor')) throw new Error(acpUnavailableMessage('cursor'))
          const memScope = browseMemory.browseScope?.(get())
          const platform = get().selectedDevice?.platform
          if (memScope) browseMemory.unmarkDeletedAcpWorkspace?.(memScope, 'cursor', path, platform)
          const workspace = createAcpWorkspace('cursor', path)
          set(state => ({
            workspaces: [...state.workspaces.filter(item => item.workspaceId !== workspace.workspaceId), workspace],
            busyAction: undefined,
          }))
          persistCatalogNow()
          return workspace
        }
        if (isAcpManagedBackend(backend)) {
          if (!hasAcpBackendFor(connection, backend)) throw new Error(acpUnavailableMessage(backend))
          const memScope = browseMemory.browseScope?.(get())
          const platform = get().selectedDevice?.platform
          const wasDeleted = memScope
            ? browseMemory.isDeletedAcpWorkspace?.(browseMemory.getDeletedAcpWorkspaceKeys?.(memScope), backend, path, platform) ?? false
            : false
          if (memScope) browseMemory.unmarkDeletedAcpWorkspace?.(memScope, backend, path, platform)
          const workspace = createAcpWorkspace(backend, path)
          try {
            const client = acpClientForBackend(connection, backend) as Parameters<typeof loadAcpBackendCatalog>[1] & { createWorkspace?: (p: string, b: string, t?: string) => Promise<unknown> }
            if (typeof client.createWorkspace === 'function') {
              await ignoreMethodNotFound(() => client.createWorkspace!(path, backend, workspace.title))
            }
            const catalog = await loadAcpBackendCatalog(
              backend,
              scope.bind(() => acpClientForBackend(connection, backend)),
              [...get().workspaces, workspace],
              path,
              catalogOptions(),
            )
            if (!scope.current()) {
              if (wasDeleted && memScope) browseMemory.markDeletedAcpWorkspace?.(memScope, backend, path, platform)
              return undefined
            }
            let created = workspace
            set(state => {
              const merged = mergeAcpBackendCatalog(backend, catalog, state.workspaces, state.sessions, catalogOptions())
              created = merged.workspaces.find(item => item.workspaceId === workspace.workspaceId) ?? workspace
              return {
                workspaces: [...state.workspaces.filter(item => item.backend !== backend), ...merged.workspaces],
                sessions: [...state.sessions.filter(item => item.backend !== backend), ...merged.sessions],
                busyAction: undefined,
              }
            })
            if (memScope && created.path !== path) {
              browseMemory.unmarkDeletedAcpWorkspace?.(memScope, backend, created.path, platform)
            }
            persistCatalogNow()
            return created
          } catch (error) {
            if (wasDeleted && memScope) browseMemory.markDeletedAcpWorkspace?.(memScope, backend, path, platform)
            throw error
          }
        }
        const proxy = scope.bind(() => connection.requireProxy())
        const { workspace } = await proxy.workspaceCreate(path)
        if (!scope.current()) return undefined
        set(state => ({
          workspaces: [...state.workspaces.filter(item => item.workspaceId !== workspace.workspaceId), workspace],
          busyAction: undefined,
        }))
        return workspace
      } catch (error) {
        if (!scope.current()) return undefined
        set({ busyAction: undefined, error: friendlyError(error) })
        return undefined
      }
    },
  }
}

/** Best-effort Host ACP client resolver for optional persistence RPCs. */
function acpClientFor(connection: AndroidRemoteRuntime, backend?: string) {
  if (!backend) return undefined
  try {
    return acpClientForBackend(connection, backend)
  } catch {
    return undefined
  }
}

async function ignoreMethodNotFound<T>(fn: () => Promise<T> | undefined): Promise<T | undefined> {
  try {
    return await fn()
  } catch (error) {
    const code = typeof error === 'object' && error !== null && 'code' in error ? String((error as { code: unknown }).code) : ''
    if (code === 'METHOD_NOT_FOUND' || code === 'method-not-found') return undefined
    throw error
  }
}

/** Most recently updated conversation inside a workspace; undefined when it has none yet. */
function latestWorkspaceSession(sessions: RemoteSession[], workspace: WorkspaceView, archivedSessionIds: string[]): RemoteSession | undefined {
  let latest: RemoteSession | undefined
  for (const session of getVisibleWorkspaceSessions(workspace, sessions, archivedSessionIds)) {
    if (latest === undefined || session.updatedAt > latest.updatedAt) latest = session
  }
  return latest
}
