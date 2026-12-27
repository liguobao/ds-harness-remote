import type { CodexVirtualWorkspaceView } from './virtual-catalog.js'

/** Per-host display preferences. Only reorder members of the current authorized catalog. */
export class CodexManualOrder {
  workspaceIds?: string[]
  readonly sessions = new Map<string, string[]>()

  apply(items: CodexVirtualWorkspaceView[], workspaceIds = this.workspaceIds): void {
    if (workspaceIds) {
      const ranks = new Map(workspaceIds.map((id, i) => [id, i]))
      items.sort((a, b) => (ranks.get(a.workspaceId) ?? ranks.size) - (ranks.get(b.workspaceId) ?? ranks.size))
    }
    for (const workspace of items) {
      const order = this.sessions.get(workspace.workspaceId)
      if (!order) continue
      const ranks = new Map(order.map((id, i) => [id, i]))
      // Newly created threads remain at the top in source order.
      workspace.sessionIds.sort((a, b) => (ranks.get(a) ?? -1) - (ranks.get(b) ?? -1))
    }
  }
}
