import { WorkspaceWorktreeClient } from '@dsh-remote/client-core'
import type {
  WorkspaceWorktreeCreateParams,
  WorkspaceWorktreeCreateResult,
  WorkspaceWorktreeInspectResult,
  WorkspaceWorktreeListItem,
  WorkspaceWorktreeListResult,
  WorkspaceWorktreeRemoveParams,
  WorkspaceWorktreeRemoveResult,
  WorktreeTarget,
} from '@dsh-remote/protocol'
import type { AgentBackend, RemoteSession, WorkspaceView } from '../types'

async function client(): Promise<WorkspaceWorktreeClient> {
  const { requireConnectionRpc } = await import('../state/store')
  const rpc = requireConnectionRpc()
  return new WorkspaceWorktreeClient({
    rpc: <T = unknown>(method: string, params: unknown, signal?: AbortSignal) => rpc(method, params, signal) as Promise<T>,
  })
}

export function worktreeTargetKey(backend: AgentBackend | string | undefined, workspaceId: string): string {
  return `${backend ?? 'harness'}:${workspaceId}`
}

export async function inspectWorkspaceWorktree(
  target: WorktreeTarget,
  signal?: AbortSignal,
): Promise<WorkspaceWorktreeInspectResult> {
  return (await client()).inspect({ target }, signal)
}

export async function listWorkspaceWorktrees(
  targets: WorktreeTarget[],
  includeDirty = true,
  signal?: AbortSignal,
): Promise<WorkspaceWorktreeListResult> {
  if (targets.length === 0) return { items: [] }
  return (await client()).list({ targets: targets.slice(0, 64), includeDirty }, signal)
}

export async function createWorkspaceWorktree(
  params: WorkspaceWorktreeCreateParams,
  signal?: AbortSignal,
): Promise<WorkspaceWorktreeCreateResult> {
  return (await client()).create(params, signal)
}

export async function removeWorkspaceWorktree(
  params: WorkspaceWorktreeRemoveParams,
  signal?: AbortSignal,
): Promise<WorkspaceWorktreeRemoveResult> {
  return (await client()).remove(params, signal)
}

/**
 * Resolve managed worktree metadata for a session from either its direct
 * `sessionWorktrees` entry or its owning workspace's `workspaceWorktrees` entry.
 */
export function resolveSessionWorktreeInfo(
  session: RemoteSession | undefined,
  workspaces: readonly WorkspaceView[],
  workspaceWorktrees: Readonly<Record<string, WorkspaceWorktreeListItem>>,
  sessionWorktrees: Readonly<Record<string, WorkspaceWorktreeListItem>>,
): WorkspaceWorktreeListItem | undefined {
  if (session === undefined) return undefined
  const direct = sessionWorktrees[session.sessionId]
  if (direct?.isManagedWorktree && direct.branch) return direct
  const backend = session.backend ?? 'harness'
  const owning = workspaces.find(
    ws => (ws.backend ?? 'harness') === backend && ws.sessionIds.includes(session.sessionId),
  )
  if (owning !== undefined) {
    const byWorkspace = workspaceWorktrees[worktreeTargetKey(backend, owning.workspaceId)]
    if (byWorkspace?.isManagedWorktree && byWorkspace.branch) return byWorkspace
  }
  if (session.cwd) {
    for (const item of Object.values(workspaceWorktrees)) {
      if (item.isManagedWorktree && item.branch && item.worktreePath === session.cwd) {
        return item
      }
    }
  }
  return undefined
}
