import { historyConfigureSchema, NEGOTIATED_SECURE_MESSAGE_BYTES, PLUGIN_GRIND_RPC_METHOD } from '@ds-harness-remote/protocol'
import { z } from 'zod'
import { describeTransport } from './transport-describe.js'
import { emptyParamsSchema, requireFeature, type NormalizedRpcRouterDeps, type RouteEntries } from './types.js'

const dshWebOpenSchema = z.object({ port: z.number().int().min(1024).max(65535).optional() }).strict()
const secureNegotiateSchema = z.object({ maxMessageBytes: z.literal(NEGOTIATED_SECURE_MESSAGE_BYTES) }).strict()

function requireTransportUpgrade(deps: NormalizedRpcRouterDeps) {
  return requireFeature(
    deps.transportUpgrade,
    'In-band transport upgrade is unavailable on this Host.',
    'CAPABILITY_NOT_SUPPORTED',
  )
}

export function buildTransportRoutes(deps: NormalizedRpcRouterDeps): RouteEntries {
  return [
    ['harness.transport.describe', params => describeTransport(deps, params)],
    ['remote.secure.negotiate', params => {
      secureNegotiateSchema.parse(params)
      const enable = requireFeature(deps.enableLargeSecureMessages, 'This channel uses the default secure message limit.')
      enable()
      deps.largeMessagesNegotiated = true
      return { maxMessageBytes: NEGOTIATED_SECURE_MESSAGE_BYTES }
    }],
    ['remote.history.configure', params => {
      const mode = historyConfigureSchema.parse(params)
      for (const bridge of [deps.harnessRemote, deps.codex, deps.acp]) {
        if (bridge === undefined) continue
        bridge.compactHistoryEnabled = mode.compact
        bridge.filterHistoryTools = 'filterTools' in mode
      }
      return mode
    }],
    ['dsh.web.open', params => {
      const { port } = dshWebOpenSchema.parse(params)
      return requireFeature(deps.dshWeb, 'DSH Web is unavailable.').open(port)
    }],
    ['dsh.web.close', async params => {
      emptyParamsSchema.parse(params)
      await deps.dshWeb?.close()
      return { closed: true }
    }],
    ['dsh.web.lan.direct.open', params => requireFeature(deps.lanWeb, 'LAN Web is unavailable.').open(params)],
    ['dsh.web.lan.direct.close', params => requireFeature(deps.lanWeb, 'LAN Web is unavailable.').close(params)],
    ['loopback.call', params => requireFeature(deps.loopback, 'Loopback preview is unavailable on this Host.').call(params)],
    ['plugin.stream', params => requireFeature(deps.pluginStream, 'Plugin streams unavailable.').call(params)],
    ['plugin.route.call', params => requireFeature(deps.pluginRoute, 'This Host cannot forward local plugin routes.').call(params)],
    [PLUGIN_GRIND_RPC_METHOD, params => requireFeature(deps.grindRoute, 'This Host cannot forward Grind plugin routes.').call(params)],
    ['remote.transport.upgrade.offer', params => requireTransportUpgrade(deps).offer(params)],
    ['remote.transport.upgrade.ice', params => requireTransportUpgrade(deps).addIce(params)],
    ['remote.transport.upgrade.activate', params => requireTransportUpgrade(deps).activate(params)],
    ['remote.transport.upgrade.drain', params => requireTransportUpgrade(deps).drain(params)],
    ['remote.transport.upgrade.abort', params => requireTransportUpgrade(deps).abort(params)],
  ]
}
