import { AgentAcpClient } from '@dsh-remote/client-core'
import { z } from 'zod'
import { acpCwdWorkspaceId } from './acp/virtual-catalog.js'
import { nativeAcpId, sessionPrefix } from './acp/virtual-contract.js'
import { RemoteSessionToolError } from './safe-error.js'
import { hasAcpFeature } from './client-capabilities.js'
import type { ConnectedRemote } from './client-runtime-contract.js'

const nativeId = z.string().min(1).max(256)
const workspaceCatalog = z.array(z.object({ path: z.string().min(1) }))
const sessionCatalog = z.object({
  items: z.array(z.object({ conversationId: nativeId, title: z.string(), updatedAt: z.number() })).max(100),
  hasMore: z.boolean(),
})
const statusResult = z.object({ status: z.enum(['idle', 'running', 'needs_user_input']) })
const historyPage = z.object({ events: z.array(z.unknown()), hasMore: z.boolean() })

/** One explicitly catalogued ACP workspace on the authenticated tool connection. */
export class RemoteAcpToolWorkspace {
  private constructor(private readonly client: AgentAcpClient, private readonly backend: string,
    readonly path: string, private readonly signal: AbortSignal) {}

  static async open(remote: ConnectedRemote, target: { backend: string; workspaceId: string }, signal: AbortSignal) {
    if (!remote.features.acpSessionTools || !hasAcpFeature(remote.features, target.backend)) {
      throw new RemoteSessionToolError('ACP_SESSION_TOOLS_UNAVAILABLE: Select an enabled ACP backend on a Host with ACP session tools support.', true)
    }
    const client = new AgentAcpClient(remote.client)
    const rows = workspaceCatalog.parse(await client.call('dsh/workspaceList', { backend: target.backend }, signal))
    const workspace = rows.find(row => acpCwdWorkspaceId(row.path, target.backend) === target.workspaceId)
    if (!workspace) throw new RemoteSessionToolError('WORKSPACE_NOT_FOUND', true)
    return new RemoteAcpToolWorkspace(client, target.backend, workspace.path, signal)
  }

  private scope(publicId: string) {
    return { backend: this.backend, workspacePath: this.path, sessionId: nativeId.parse(nativeAcpId(publicId, this.backend)) }
  }

  async list(offset: number, limit: number) {
    const page = sessionCatalog.parse(await this.client.call('dsh/sessionList',
      { backend: this.backend, path: this.path, offset, limit, prewarm: false }, this.signal))
    return {
      sessions: page.items.map(row => ({
        sessionId: sessionPrefix(this.backend) + row.conversationId, title: row.title.slice(0, 500), updatedAt: row.updatedAt,
      })),
      nextOffset: page.hasMore ? offset + page.items.length : null,
    }
  }

  async status(publicId: string) {
    return statusResult.parse(await this.client.call('dsh/sessionStatus', this.scope(publicId), this.signal)).status
  }

  async read(publicId: string, maxMessages: number, beforeSeq?: number) {
    return historyPage.parse(await this.client.transferCall('dsh/sessionHistory', {
      ...this.scope(publicId), sessionId: publicId, maxMessages, ...(beforeSeq === undefined ? {} : { beforeSeq }),
    }, this.signal))
  }

  async create(cwdOverride?: string) {
    const result = await this.client.createSession(cwdOverride ?? this.path, undefined, this.backend, this.signal)
    return sessionPrefix(this.backend) + nativeId.parse(result.sessionId)
  }

  async send(publicId: string, text: string, requestId: string) {
    const response = await this.client.call('session/prompt', {
      ...this.scope(publicId), prompt: [{ type: 'text', text }],
      _meta: { 'openandroidintelligence/clientRequestId': requestId },
    }, this.signal)
    return z.object({ accepted: z.boolean() }).parse(response).accepted
  }

  async interrupt(publicId: string) {
    await this.client.call('session/cancel', this.scope(publicId), this.signal)
  }
}
