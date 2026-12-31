import {
  PLUGIN_GRIND_RPC_METHOD,
  grindRouteCallParamsSchema,
  grindRouteCallResultSchema,
  type GrindRouteCallParams,
  type GrindRouteCallResult,
  type RemotePluginAccessEntry,
  type RemotePluginAccessSummary,
  type RemotePluginEffectiveStatus,
} from '@ds-harness-remote/protocol'
import type { RemoteClientCore, RemoteRpcOptions } from './index.js'

export interface PluginAccessReadable {
  readonly pluginAccess?: RemotePluginAccessSummary
}

/**
 * Look up a plugin's read-only access entry from `harness.transport.describe`.
 * Returns `undefined` when the Host omitted `pluginAccess` (legacy Host) or
 * does not list the requested plugin id.
 */
export function getPluginAccessEntry(
  source: PluginAccessReadable | RemotePluginAccessSummary | undefined,
  pluginId: string,
): RemotePluginAccessEntry | undefined {
  const summary = extractPluginAccessSummary(source)
  if (summary === undefined) return undefined
  return summary.plugins.find(entry => entry.id === pluginId)
}

/**
 * Resolve the effective readiness status of a remote plugin without probing.
 * - Missing `pluginAccess` -> `'host-upgrade-required'` (legacy Host)
 * - Listed plugin -> its reported status (`ready` | `host-auth-required` | `disabled` | `not-installed`)
 * - Unlisted plugin on a Host that advertises `pluginAccess` -> `'not-installed'`
 */
export function getPluginAccessStatus(
  source: PluginAccessReadable | RemotePluginAccessSummary | undefined,
  pluginId: string,
): RemotePluginEffectiveStatus {
  const summary = extractPluginAccessSummary(source)
  if (summary === undefined) return 'host-upgrade-required'
  const entry = summary.plugins.find(item => item.id === pluginId)
  return entry === undefined ? 'not-installed' : entry.status
}

export function isPluginAccessReady(
  source: PluginAccessReadable | RemotePluginAccessSummary | undefined,
  pluginId: string,
): boolean {
  return getPluginAccessStatus(source, pluginId) === 'ready'
}

function extractPluginAccessSummary(
  source: PluginAccessReadable | RemotePluginAccessSummary | undefined,
): RemotePluginAccessSummary | undefined {
  if (source === undefined) return undefined
  if ('plugins' in source && Array.isArray(source.plugins)) return source
  if ('pluginAccess' in source) return source.pluginAccess
  return undefined
}

/**
 * Type-safe client wrapper for `plugin.grind.call`.
 * Never retries or replays requests — mutations are strictly single-shot.
 */
export class GrindRemoteClient {
  constructor(private readonly client: RemoteClientCore) {}

  async call(
    params: GrindRouteCallParams,
    signal?: AbortSignal,
    options?: RemoteRpcOptions,
  ): Promise<GrindRouteCallResult> {
    const validated = grindRouteCallParamsSchema.parse(params)
    const raw = await this.client.rpc<unknown>(PLUGIN_GRIND_RPC_METHOD, validated, signal, options)
    return grindRouteCallResultSchema.parse(raw)
  }

  async get(
    path: string,
    query?: Record<string, string>,
    signal?: AbortSignal,
    options?: RemoteRpcOptions,
  ): Promise<GrindRouteCallResult> {
    return await this.call(
      query === undefined ? { method: 'GET', path } : { method: 'GET', path, query },
      signal,
      options,
    )
  }

  async post(
    path: string,
    body?: Record<string, unknown> | null,
    query?: Record<string, string>,
    signal?: AbortSignal,
    options?: RemoteRpcOptions,
  ): Promise<GrindRouteCallResult> {
    return await this.call(
      {
        method: 'POST',
        path,
        ...(query === undefined ? {} : { query }),
        ...(body === undefined ? {} : { body }),
      },
      signal,
      options,
    )
  }
}
