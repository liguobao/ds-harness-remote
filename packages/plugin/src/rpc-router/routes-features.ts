import {
  attentionAckUnreadRequestSchema,
  attentionFollowRequestSchema,
  attentionResolveTokenRequestSchema,
  sessionTransferMethods,
} from '@ds-harness-remote/protocol'
import { MODEL_SHARE_METHODS } from '../model-share/protocol.js'
import { emptyParamsSchema, requireFeature, type NormalizedRpcRouterDeps, type RouteEntries, type RouteHandler } from './types.js'

const WORKSPACE_UPLOAD_METHODS = [
  'workspace.upload.open',
  'workspace.upload.chunk',
  'workspace.upload.chunk.binary',
  'workspace.upload.commit',
  'workspace.upload.abort',
] as const

function requireWorkspaceGit(deps: NormalizedRpcRouterDeps) {
  return requireFeature(deps.workspaceGit, 'Workspace Git is unavailable on this Host.')
}

function requireAttention(deps: NormalizedRpcRouterDeps) {
  return requireFeature(deps.attention, 'Attention Inbox is unavailable on this Host.')
}

function buildUploadRoutes(deps: NormalizedRpcRouterDeps): RouteEntries {
  return [
    ['workspace.upload.lan.open', params => requireFeature(deps.lanUpload, 'LAN upload is unavailable on this Host.').open(params)],
    ...WORKSPACE_UPLOAD_METHODS.map((method): readonly [string, RouteHandler] => [
      method,
      params => requireFeature(deps.workspaceUpload, 'Workspace upload is unavailable on this Host.').call(method, params),
    ]),
  ]
}

function buildAttentionRoutes(deps: NormalizedRpcRouterDeps): RouteEntries {
  return [
    ['attention.list', params => {
      emptyParamsSchema.parse(params)
      return requireAttention(deps).list()
    }],
    ['attention.follow', params => {
      const parsed = attentionFollowRequestSchema.parse(params)
      return requireAttention(deps).follow(parsed.enabled ?? true)
    }],
    ['attention.unfollow', params => {
      emptyParamsSchema.parse(params)
      return requireAttention(deps).unfollow()
    }],
    ['attention.resolveToken', params => {
      const { token } = attentionResolveTokenRequestSchema.parse(params)
      return requireAttention(deps).resolveToken(token)
    }],
    ['attention.ackUnread', params => {
      const { itemIds } = attentionAckUnreadRequestSchema.parse(params)
      return requireAttention(deps).ackUnread(itemIds)
    }],
  ]
}

export function buildFeatureRoutes(deps: NormalizedRpcRouterDeps): RouteEntries {
  return [
    ...buildUploadRoutes(deps),
    ['workspace.git.status', params => requireWorkspaceGit(deps).status(params)],
    ['workspace.git.diff', params => requireWorkspaceGit(deps).diff(params)],
    ['workspace.git.turns', params => requireWorkspaceGit(deps).turns(params)],
    ...buildAttentionRoutes(deps),
    // Lending dispatch. Every branch re-checks the lending policy host-side;
    // a borrower can never widen its own access.
    ...MODEL_SHARE_METHODS.map((method): readonly [string, RouteHandler] => [
      method,
      params => requireFeature(deps.modelShare, 'Model lending is disabled on this Host.').call(method, params),
    ]),
    ...sessionTransferMethods.map((method): readonly [string, RouteHandler] => [
      method,
      params => requireFeature(deps.sessionTransfer, 'Session transfer is unavailable on this Host.').call(method, params),
    ]),
    ['usage.quota.read', params => requireFeature(deps.usageQuota, 'Usage quota overview is unavailable on this Host.').read(params)],
  ]
}
