import type { PluginHttpCall } from '@ds-harness-remote/protocol'
import { dispatchHttp, httpOwners, resolveHttpRoute, type HttpRouteResolution } from './plugin-http.js'
import {
  BOT_ENDPOINT,
  isBuiltInPluginPackage,
  isGrantableBuiltInHttpEndpoint,
  TIMELINE_EDIT_ENDPOINT,
  validHttpEndpoint,
} from './plugin-http-policy.js'
import { isAgentShareStream } from './plugin-stream-policy.js'
import type { Context } from '@deepseek-ai/cordis'
import { z } from 'zod'
import { isValidAdditionalRemoteRpcEndpoint, MAX_ADDITIONAL_REMOTE_RPC_ENDPOINTS, RESERVED_REMOTE_RPC_NAMESPACES } from './remote-rpc-allowlist.js'

/** An explicit snapshot, never a grant for future methods of a package. */
export interface RemoteRpcPlugin {
  packageName: string
  endpoints: string[]
}

const packageName = z.string().max(214).regex(/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/)
  .refine(name => !isBuiltInPluginPackage(name))

function streamKey(key: string): boolean {
  return key.startsWith('stream ') && isValidAdditionalRemoteRpcEndpoint(key.slice(7))
}

const pluginGrants = z.array(z.object({
  packageName: z.string().max(214),
  endpoints: z.array(z.string()).min(1).max(MAX_ADDITIONAL_REMOTE_RPC_ENDPOINTS),
}).strict().refine(grant => {
  if (isBuiltInPluginPackage(grant.packageName)) {
    return grant.endpoints.every(key => isGrantableBuiltInHttpEndpoint(grant.packageName, key))
  }
  if (!packageName.safeParse(grant.packageName).success) return false
  return grant.endpoints.every(key =>
    key !== TIMELINE_EDIT_ENDPOINT
    && (isValidAdditionalRemoteRpcEndpoint(key) || validHttpEndpoint(key) || streamKey(key)))
})).max(MAX_ADDITIONAL_REMOTE_RPC_ENDPOINTS).refine(grants => {
  const endpoints = grants.flatMap(grant => grant.endpoints)
  return endpoints.length <= MAX_ADDITIONAL_REMOTE_RPC_ENDPOINTS
    && new Set(endpoints).size === endpoints.length
    && new Set(grants.map(grant => grant.packageName)).size === grants.length
})

export function storedRemoteRpcPlugins(input: unknown): RemoteRpcPlugin[] {
  const result = pluginGrants.safeParse(input)
  if (!result.success) return []
  // Older snapshots can include fixed default routes. Keep any additional
  // permissions, but never count fixed default routes against the manual limit.
  return result.data.flatMap(additionalPluginGrants)
}

export function additionalPluginGrants(plugin: RemoteRpcPlugin): RemoteRpcPlugin[] {
  const endpoints = plugin.endpoints.filter(key => key !== BOT_ENDPOINT && !isAgentShareStream(plugin.packageName, key))
  return endpoints.length ? [{ packageName: plugin.packageName, endpoints }] : []
}

interface Descriptor {
  id: string
  namespace: string
  method: string
  implementation?: string
  invocation: { kind: string }
  service: string
  mode?: string
  uplink?: unknown
}

interface Registry {
  local: { list(): readonly Descriptor[]; get(endpoint: string): Descriptor | undefined }
  getPackage?(name: string, face: 'host'): {
    model: { services: { key: string; members: { kind: string; name: string }[] }[] }
  } | undefined
}

interface Loader {
  locate(fiber: unknown): string | undefined
  resolve(id: string): { options: { name?: string; disabled?: boolean } }
}

/**
 * Only use metadata to suggest exact endpoints and narrow existing grants.
 * A service alone cannot identify the package that registered an invocation.
 * Require agreement between the generated id, Host method model and the
 * active service provider in the Gateway's own isolation scope.
 */
export class RemoteRpcCatalog {
  constructor(private readonly ctx: Context) {}

  readonly streams = new Map<string, { fiber: Context['fiber']; name: string; handler: import('../public.js').PluginStreamHandler }>()
  readonly streamChecks = new Set<() => void>()

  register(ctx: Context, endpoint: string, handler: import('../public.js').PluginStreamHandler) {
    const fiber = ctx.fiber
    // Loader.locate walks parent links. Only accept a real Fiber from this
    // Cordis registry, never a caller-supplied object with an entry id.
    if (![...this.ctx.registry.values()].some(runtime => [...runtime.fibers].includes(fiber))) {
      throw new Error('Unknown plugin stream provider')
    }
    const name = this.resolveStreamOwner(fiber)
    if (!name || !isValidAdditionalRemoteRpcEndpoint(endpoint) || typeof handler !== 'function' || this.streams.has(endpoint)) {
      throw new Error('Invalid plugin stream registration')
    }
    return fiber.effect(() => {
      this.streams.set(endpoint, { fiber, name, handler })
      return () => {
        this.streams.delete(endpoint)
        this.revalidateStreams()
      }
    })
  }

  private resolveStreamOwner(fiber: Context['fiber']) {
    try {
      if (fiber.uid === null || (fiber.state !== 1 && fiber.state !== 2)) return
      const loader = this.ctx.get('loader') as Loader
      const id = loader.locate(fiber)
      if (!id) return
      const { options } = loader.resolve(id)
      if (!options.disabled && packageName.safeParse(options.name).success) return options.name
    } catch { return }
  }

  streamOwner(endpoint: string) {
    const entry = this.streams.get(endpoint)
    if (entry && entry.fiber.state === 2 && this.resolveStreamOwner(entry.fiber) === entry.name) return entry.name
  }

  revalidateStreams() {
    for (const check of this.streamChecks) check()
  }

  private gatewayContext(): Context {
    const gateway = this.ctx.reflect._getImpl('typertGateway')
    if (!gateway) throw new Error('Gateway unavailable')
    return gateway.ctx
  }

  ownerOf(endpoint: string): string | undefined {
    if (!isValidAdditionalRemoteRpcEndpoint(endpoint)) return
    try {
      const ctx = this.gatewayContext()
      const registry = ctx.get('typert') as Registry
      const d = registry.local.get(endpoint)
      if (!d || d.mode !== undefined || d.uplink !== undefined || d.invocation.kind !== 'direct'
        || endpoint !== `${d.namespace}/${d.method}` || RESERVED_REMOTE_RPC_NAMESPACES.has(d.service.toLowerCase())) return
      const name = d.id.split('#', 1)[0]!
      if (d.id !== `${name}#${endpoint}` || !packageName.safeParse(name).success) return
      const model = registry.getPackage?.(name, 'host')?.model
      if (!model?.services.some(service => service.key === d.service && service.members.some(member =>
        member.kind === 'method' && member.name === (d.implementation ?? d.method)))) return
      const provider = ctx.reflect._getImpl(d.service)
      if (!provider?.ctx.fiber) return
      const loader = ctx.get('loader') as Loader
      const entryId = loader.locate(provider.ctx.fiber)
      if (!entryId) return
      const { options } = loader.resolve(entryId)
      if (options.name === name && !options.disabled) return name
    } catch {
      // Older Hosts and unloaded providers have no verifiable owner.
      return
    }
  }

  http(endpoint?: string): Map<string, string> {
    try {
      const owners = httpOwners(this.ctx, endpoint)
      for (const [key, name] of owners) {
        if (!packageName.safeParse(name).success && !isGrantableBuiltInHttpEndpoint(name, key)) {
          owners.delete(key)
        }
      }
      return owners
    } catch {
      return new Map()
    }
  }

  resolveHttp(endpoint: string): HttpRouteResolution {
    try {
      return resolveHttpRoute(this.ctx, endpoint, name => packageName.safeParse(name).success)
    } catch {
      return { kind: 'blocked' }
    }
  }

  dispatch(body: PluginHttpCall['body'], peer: unknown, allowed: () => boolean, signal: AbortSignal) {
    return dispatchHttp(this.ctx, body, peer, allowed, signal)
  }

  list(): RemoteRpcPlugin[] {
    const groups = new Map<string, string[]>()
    const add = (endpoint: string, name?: string) => {
      if (!name) return
      const endpoints = groups.get(name) ?? []
      endpoints.push(endpoint)
      groups.set(name, endpoints)
    }
    for (const endpoint of this.streams.keys()) add('stream ' + endpoint, this.streamOwner(endpoint))
    for (const [endpoint, name] of this.http()) add(endpoint, name)
    try {
      const registry = this.gatewayContext().get('typert') as Registry
      for (const d of registry.local.list()) {
        const endpoint = `${d.namespace}/${d.method}`
        add(endpoint, this.ownerOf(endpoint))
      }
    } catch {
      // A missing Typert registry must not hide independently verified HTTP routes.
    }
    return [...groups].map(([packageName, endpoints]) => ({ packageName, endpoints: endpoints.sort() }))
      .sort((a, b) => a.packageName.localeCompare(b.packageName))
  }
}

/** Check the live owner immediately before each dispatch, including on existing connections. */
export class RemoteRpcPolicy {
  private readonly owners = new Map<string, string | null>()

  constructor(
    manual: readonly string[],
    grants: readonly RemoteRpcPlugin[] = [],
    private readonly catalog?: RemoteRpcCatalog,
    private readonly dsBotEnabled = true,
    private readonly agentShareEnabled = true,
  ) {
    for (const endpoint of manual) if (!streamKey(endpoint)) this.owners.set(endpoint, null)
    for (const grant of grants) {
      for (const endpoint of grant.endpoints) this.owners.set(endpoint, grant.packageName)
    }
  }

  get size(): number { return this.owners.size }

  allowsHttp(name: string, endpoint: string): boolean {
    const allowed = endpoint === BOT_ENDPOINT
      ? this.dsBotEnabled && name === 'ds-bot'
      : this.owners.get(endpoint) === name
    return allowed && this.catalog?.http(endpoint).get(endpoint) === name
  }

  allowsStream(name: string, endpoint: string): boolean {
    const allowed = isAgentShareStream(name, 'stream ' + endpoint)
      ? this.agentShareEnabled
      : this.owners.get('stream ' + endpoint) === name
    return allowed && this.catalog?.streamOwner(endpoint) === name
  }

  has(endpoint: string): boolean {
    if (streamKey(endpoint)) return false
    const owner = this.owners.get(endpoint)
    return owner === null || (owner !== undefined && this.catalog?.ownerOf(endpoint) === owner)
  }
}
