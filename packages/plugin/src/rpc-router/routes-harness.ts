import { WORKSPACE_DOWNLOAD_4M_BYTES, workspaceDownloadOpenSchema } from '@ds-harness-remote/protocol'
import { z } from 'zod'
import { RpcError } from '../safe-error.js'
import { requireFeature, type NormalizedRpcRouterDeps, type RouteEntries } from './types.js'

const compactionSessionSchema = z.string().min(1).max(128)
const compactionSubmitSchema = z.object({
  sessionId: compactionSessionSchema,
  requestId: z.string().min(1).max(128).regex(/^[A-Za-z0-9._:-]+$/),
  budgetMs: z.number().int().min(60_000).max(7_200_000).optional(),
}).strict()
const compactionOperationSchema = z.object({
  sessionId: compactionSessionSchema,
  operationId: z.string().uuid(),
}).strict()

function requireRemoteGateway(deps: NormalizedRpcRouterDeps) {
  return requireFeature(
    deps.harnessRemote,
    'This Harness version does not provide the Remote Gateway transport.',
  )
}

function requireCompaction(deps: NormalizedRpcRouterDeps) {
  return requireFeature(
    deps.compaction,
    'This Host does not provide asynchronous Remote compaction.',
  )
}

export function buildHarnessRoutes(deps: NormalizedRpcRouterDeps): RouteEntries {
  return [
    ['harness.remote.call', params => requireRemoteGateway(deps).call(params)],
    ['harness.remote.transfer.open', params => requireRemoteGateway(deps).openTransfer(params)],
    ['harness.remote.transfer.chunk', params => requireRemoteGateway(deps).appendTransfer(params)],
    ['harness.remote.transfer.commit', params => requireRemoteGateway(deps).commitTransfer(params)],
    ['harness.remote.transfer.read', params => requireRemoteGateway(deps).readTransfer(params)],
    ['harness.remote.transfer.close', params => requireRemoteGateway(deps).closeTransfer(params)],
    ['harness.remote.stream.open', params => requireRemoteGateway(deps).openStream(params)],
    ['harness.remote.stream.close', params => requireRemoteGateway(deps).closeStream(params)],
    ['workspace.read.binary.open', params => requireRemoteGateway(deps).openBinaryWorkspaceRead(params)],
    ['workspace.read.binary.chunk', params => requireRemoteGateway(deps).readBinaryWorkspaceChunk(params)],
    ['workspace.download.open', params => {
      const bridge = requireRemoteGateway(deps)
      if (!bridge.supportsBinaryWorkspaceRead()) {
        throw new RpcError('FEATURE_NOT_SUPPORTED', 'Workspace downloads are unavailable.')
      }
      if (!deps.largeMessagesNegotiated && workspaceDownloadOpenSchema.parse(params).chunkBytes === WORKSPACE_DOWNLOAD_4M_BYTES) {
        throw new RpcError('FEATURE_NOT_SUPPORTED', 'Negotiate large secure messages before requesting 4 MiB chunks.')
      }
      return bridge.workspaceDownloads.open(params)
    }],
    ['workspace.download.lan.open', params => {
      const bridge = requireRemoteGateway(deps)
      if (!bridge.supportsBinaryWorkspaceRead()) throw new RpcError('FEATURE_NOT_SUPPORTED', 'Workspace downloads are unavailable.')
      return requireFeature(deps.lanUpload, 'LAN download is unavailable.').openDownload(params, bridge.workspaceDownloads)
    }],
    ['workspace.download.chunk', params => requireRemoteGateway(deps).workspaceDownloads.chunk(params)],
    ['workspace.download.close', params => {
      const result = requireRemoteGateway(deps).workspaceDownloads.close(params)
      deps.lanUpload?.closeDownload((params as { transferId: string }).transferId)
      return result
    }],
    ['harness.remote.compaction.submit', params => {
      const route = requireCompaction(deps)
      return route.operations.submit(compactionSubmitSchema.parse(params), route.owner)
    }],
    ['harness.remote.compaction.status', params => {
      const route = requireCompaction(deps)
      return route.operations.status(compactionOperationSchema.parse(params), route.owner)
    }],
    ['harness.remote.compaction.cancel', params => {
      const route = requireCompaction(deps)
      return route.operations.cancel(compactionOperationSchema.parse(params), route.owner)
    }],
  ]
}
