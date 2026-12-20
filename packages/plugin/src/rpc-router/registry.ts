import { buildAgentRoutes } from './routes-agents.js'
import { buildFeatureRoutes } from './routes-features.js'
import { buildHarnessRoutes } from './routes-harness.js'
import { buildTransportRoutes } from './routes-transport.js'
import type { NormalizedRpcRouterDeps, RouteEntries, RouteHandler } from './types.js'

export function createRouteRegistry(entries: RouteEntries): Map<string, RouteHandler> {
  const routes = new Map<string, RouteHandler>()
  for (const [method, handler] of entries) {
    if (routes.has(method)) {
      throw new Error(`Duplicate RPC route registration: ${method}`)
    }
    routes.set(method, handler)
  }
  return routes
}

export function buildRouteRegistry(deps: NormalizedRpcRouterDeps): Map<string, RouteHandler> {
  return createRouteRegistry([
    ...buildTransportRoutes(deps),
    ...buildHarnessRoutes(deps),
    ...buildAgentRoutes(deps),
    ...buildFeatureRoutes(deps),
  ])
}
