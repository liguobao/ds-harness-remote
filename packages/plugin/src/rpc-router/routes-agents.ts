import { requireFeature, type NormalizedRpcRouterDeps, type RouteEntries } from './types.js'

interface AgentPeerBridge {
  call(params: unknown): unknown
  respond(params: unknown): unknown
  openStream(params: unknown): unknown
  closeStream(params: unknown): unknown
  openTransfer(params: unknown): unknown
  appendTransfer(params: unknown): unknown
  commitTransfer(params: unknown): unknown
  readTransfer(params: unknown): unknown
  closeTransfer(params: unknown): unknown
}

function buildAgentBridgeRoutes(prefix: string, getBridge: () => AgentPeerBridge): RouteEntries {
  return [
    [`${prefix}.call`, params => getBridge().call(params)],
    [`${prefix}.respond`, params => getBridge().respond(params)],
    [`${prefix}.stream.open`, params => getBridge().openStream(params)],
    [`${prefix}.stream.close`, params => getBridge().closeStream(params)],
    [`${prefix}.transfer.open`, params => getBridge().openTransfer(params)],
    [`${prefix}.transfer.chunk`, params => getBridge().appendTransfer(params)],
    [`${prefix}.transfer.commit`, params => getBridge().commitTransfer(params)],
    [`${prefix}.transfer.read`, params => getBridge().readTransfer(params)],
    [`${prefix}.transfer.close`, params => getBridge().closeTransfer(params)],
  ]
}

export function buildAgentRoutes(deps: NormalizedRpcRouterDeps): RouteEntries {
  return [
    ...buildAgentBridgeRoutes('codex.app', () => requireFeature(deps.codex, 'Codex Remote is disabled or unavailable on this Host.')),
    ...buildAgentBridgeRoutes('agent.acp', () => requireFeature(deps.acp, 'Agent ACP is disabled or unavailable on this Host.')),
  ]
}
