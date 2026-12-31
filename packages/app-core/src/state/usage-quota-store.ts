import type { UsageQuotaSnapshot } from '@ds-harness-remote/protocol'
import type { RemoteUsageQuotaClient } from '@ds-harness-remote/client-core'
import { create } from 'zustand'
import { cachedUsageQuota, clearUsageQuotas, saveUsageQuota } from '../services/browse-memory'

export interface UsageQuotaAttachOptions {
  hostId: string
  scope: string
  generation: number
  supported: boolean
  client?: RemoteUsageQuotaClient
}

export interface UsageQuotaRefreshOptions {
  force?: boolean
  sources?: string[]
  silent?: boolean
}

export interface UsageQuotaStoreState {
  hostId?: string
  connectionGeneration: number
  supported: boolean
  snapshot?: UsageQuotaSnapshot
  scope?: string
  loading: boolean
  refreshing: boolean
  stale: boolean
  error?: string
  attachConnection(options: UsageQuotaAttachOptions): void
  detachConnection(generation?: number): void
  refresh(options?: UsageQuotaRefreshOptions): Promise<UsageQuotaSnapshot | undefined>
  evictHost(hostId: string): void
  reset(): void
}

let activeClient: RemoteUsageQuotaClient | undefined
let activeAbort: AbortController | undefined
let inFlightPromise: Promise<UsageQuotaSnapshot | undefined> | undefined
let inFlightGeneration = 0

function abortActiveRefresh(): void {
  activeAbort?.abort()
  activeAbort = undefined
  inFlightPromise = undefined
}

export const useUsageQuotaStore = create<UsageQuotaStoreState>((set, get) => ({
  hostId: undefined,
  connectionGeneration: 0,
  supported: false,
  snapshot: undefined,
  scope: undefined,
  loading: false,
  refreshing: false,
  stale: false,
  error: undefined,

  attachConnection({ hostId, scope, generation, supported, client }) {
    abortActiveRefresh()
    activeClient = supported ? client : undefined
    const cached = supported ? cachedUsageQuota(scope, hostId) : undefined
    set({
      scope,
      hostId,
      connectionGeneration: generation,
      supported,
      snapshot: cached,
      loading: supported && cached === undefined && client !== undefined,
      refreshing: false,
      stale: cached !== undefined && cached.sources.some(source => source.stale === true),
      error: undefined,
    })
    if (supported && client !== undefined && cached === undefined) {
      void get().refresh({ silent: true })
    }
  },

  detachConnection(generation) {
    const state = get()
    if (generation !== undefined && generation !== state.connectionGeneration) return
    abortActiveRefresh()
    activeClient = undefined
    set({
      supported: false,
      loading: false,
      refreshing: false,
      stale: state.snapshot !== undefined ? true : state.stale,
    })
  },

  async refresh(options = {}) {
    const state = get()
    const client = activeClient
    const hostId = state.hostId
    const scope = state.scope
    const generation = state.connectionGeneration
    if (!state.supported || client === undefined || hostId === undefined || scope === undefined) {
      return state.snapshot
    }
    if (!options.force && state.snapshot && !options.sources?.length) return state.snapshot
    if (inFlightPromise !== undefined && inFlightGeneration === generation && options.force !== true) {
      return inFlightPromise
    }
    if (options.force === true && inFlightPromise !== undefined) {
      abortActiveRefresh()
    }

    const controller = new AbortController()
    activeAbort = controller
    inFlightGeneration = generation
    const hasExisting = state.snapshot !== undefined
    set({
      loading: !hasExisting && options.silent !== true,
      refreshing: options.silent !== true || !hasExisting,
      ...(options.force ? { error: undefined } : {}),
    })

    const task = (async (): Promise<UsageQuotaSnapshot | undefined> => {
      try {
        const snapshot = await client.read(
          {
            ...(options.force ? { forceRefresh: true } : {}),
            ...(options.sources && options.sources.length > 0 ? { sources: options.sources } : {}),
          },
          { signal: controller.signal, timeoutMs: 20_000 },
        )
        const current = get()
        if (controller.signal.aborted || current.connectionGeneration !== generation || current.hostId !== hostId) {
          return undefined
        }
        const mergedSnapshot = options.sources && options.sources.length > 0 && current.snapshot !== undefined
          ? mergePartialSnapshot(current.snapshot, snapshot)
          : snapshot
        saveUsageQuota(scope, hostId, mergedSnapshot, Boolean(options.sources?.length))
        set({
          snapshot: mergedSnapshot,
          loading: false,
          refreshing: false,
          stale: mergedSnapshot.sources.some(source => source.stale === true),
          error: undefined,
        })
        return mergedSnapshot
      } catch (error) {
        const current = get()
        if (controller.signal.aborted || current.connectionGeneration !== generation || current.hostId !== hostId) {
          return undefined
        }
        const code = error instanceof Error && 'code' in error && typeof error.code === 'string'
          ? error.code
          : 'UNAVAILABLE'
        set({
          loading: false,
          refreshing: false,
          stale: current.snapshot !== undefined,
          error: code,
        })
        return current.snapshot
      } finally {
        if (activeAbort === controller) {
          activeAbort = undefined
          inFlightPromise = undefined
        }
      }
    })()

    inFlightPromise = task
    return task
  },

  evictHost(hostId) {
    const state = get()
    clearUsageQuotas(hostId)
    if (state.hostId === hostId) {
      abortActiveRefresh()
      activeClient = undefined
      set({
        hostId: undefined,
        supported: false,
        snapshot: undefined,
        scope: undefined,
        loading: false,
        refreshing: false,
        stale: false,
        error: undefined,
      })
    }
  },

  reset() {
    abortActiveRefresh()
    clearUsageQuotas()
    activeClient = undefined
    set({
      hostId: undefined,
      connectionGeneration: 0,
      supported: false,
      snapshot: undefined,
      scope: undefined,
      loading: false,
      refreshing: false,
      stale: false,
      error: undefined,
    })
  },
}))

function mergePartialSnapshot(
  previous: UsageQuotaSnapshot,
  partial: UsageQuotaSnapshot,
): UsageQuotaSnapshot {
  const updatedById = new Map(partial.sources.map(source => [source.id, source]))
  const nextSources = previous.sources.map(source => updatedById.get(source.id) ?? source)
  for (const source of partial.sources) {
    if (!previous.sources.some(item => item.id === source.id)) {
      nextSources.push(source)
    }
  }
  return {
    fetchedAt: partial.fetchedAt,
    sources: nextSources,
  }
}
