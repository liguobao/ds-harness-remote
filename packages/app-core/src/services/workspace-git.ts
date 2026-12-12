import {
  workspaceGitDiffResultSchema,
  workspaceGitStatusResultSchema,
  workspaceGitTurnsResultSchema,
  type WorkspaceGitDiffResult,
  type WorkspaceGitScope,
  type WorkspaceGitStatusResult,
  type WorkspaceGitTurnsResult,
} from '@ds-harness-remote/protocol'
import { requireConnectionRpc } from '../state/store'

export async function fetchWorkspaceGitStatus(
  sessionId: string,
  scope: WorkspaceGitScope,
  signal?: AbortSignal,
  turnId?: string,
): Promise<WorkspaceGitStatusResult> {
  const rpc = requireConnectionRpc()
  const payload = {
    sessionId,
    scope,
    ...(turnId === undefined ? {} : { turnId }),
  }
  const raw = await rpc('workspace.git.status', payload, signal)
  const parsed = workspaceGitStatusResultSchema.safeParse(raw)
  if (!parsed.success) {
    throw Object.assign(new Error('Invalid workspace git status response.'), { code: 'INVALID_MESSAGE' })
  }
  return parsed.data
}

export async function fetchWorkspaceGitDiff(
  params: {
    sessionId: string
    path?: string
    scope: WorkspaceGitScope
    contextLines?: number
    turnId?: string
  },
  signal?: AbortSignal,
): Promise<WorkspaceGitDiffResult> {
  const rpc = requireConnectionRpc()
  const payload = {
    sessionId: params.sessionId,
    scope: params.scope,
    ...(params.path === undefined ? {} : { path: params.path }),
    ...(params.contextLines === undefined ? {} : { contextLines: params.contextLines }),
    ...(params.turnId === undefined ? {} : { turnId: params.turnId }),
  }
  const raw = await rpc('workspace.git.diff', payload, signal)
  const parsed = workspaceGitDiffResultSchema.safeParse(raw)
  if (!parsed.success) {
    throw Object.assign(new Error('Invalid workspace git diff response.'), { code: 'INVALID_MESSAGE' })
  }
  return parsed.data
}

export async function fetchWorkspaceGitTurns(
  sessionId: string,
  signal?: AbortSignal,
): Promise<WorkspaceGitTurnsResult> {
  const rpc = requireConnectionRpc()
  const raw = await rpc('workspace.git.turns', { sessionId }, signal)
  const parsed = workspaceGitTurnsResultSchema.safeParse(raw)
  if (!parsed.success) {
    throw Object.assign(new Error('Invalid workspace git turns response.'), { code: 'INVALID_MESSAGE' })
  }
  return parsed.data
}
