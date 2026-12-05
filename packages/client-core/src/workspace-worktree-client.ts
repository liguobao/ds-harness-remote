import {
  workspaceWorktreeCreateParamsSchema,
  workspaceWorktreeCreateResultSchema,
  workspaceWorktreeInspectParamsSchema,
  workspaceWorktreeInspectResultSchema,
  workspaceWorktreeListParamsSchema,
  workspaceWorktreeListResultSchema,
  workspaceWorktreeRemoveParamsSchema,
  workspaceWorktreeRemoveResultSchema,
  type WorkspaceWorktreeCreateParams,
  type WorkspaceWorktreeCreateResult,
  type WorkspaceWorktreeInspectParams,
  type WorkspaceWorktreeInspectResult,
  type WorkspaceWorktreeListParams,
  type WorkspaceWorktreeListResult,
  type WorkspaceWorktreeMethod,
  type WorkspaceWorktreeRemoveParams,
  type WorkspaceWorktreeRemoveResult,
} from '@dsh-remote/protocol'

export interface WorkspaceWorktreeRpcClient {
  rpc<T = unknown>(method: string, params: unknown, signal?: AbortSignal): Promise<T>
}

interface BoundarySchema<T> {
  parse(input: unknown): T
}

/**
 * Typed client for `workspace.worktree.*` RPCs over an encrypted Remote tunnel.
 * Validates both outgoing parameters and incoming Host payloads against the
 * authoritative `@dsh-remote/protocol` Zod schemas at the boundary.
 */
export class WorkspaceWorktreeClient {
  constructor(private readonly client: WorkspaceWorktreeRpcClient) {}

  async inspect(
    params: WorkspaceWorktreeInspectParams,
    signal?: AbortSignal,
  ): Promise<WorkspaceWorktreeInspectResult> {
    return this.callValidated(
      'workspace.worktree.inspect',
      params,
      workspaceWorktreeInspectParamsSchema,
      workspaceWorktreeInspectResultSchema,
      signal,
    )
  }

  async list(
    params: WorkspaceWorktreeListParams,
    signal?: AbortSignal,
  ): Promise<WorkspaceWorktreeListResult> {
    return this.callValidated(
      'workspace.worktree.list',
      params,
      workspaceWorktreeListParamsSchema,
      workspaceWorktreeListResultSchema,
      signal,
    )
  }

  async create(
    params: WorkspaceWorktreeCreateParams,
    signal?: AbortSignal,
  ): Promise<WorkspaceWorktreeCreateResult> {
    return this.callValidated(
      'workspace.worktree.create',
      params,
      workspaceWorktreeCreateParamsSchema,
      workspaceWorktreeCreateResultSchema,
      signal,
    )
  }

  async remove(
    params: WorkspaceWorktreeRemoveParams,
    signal?: AbortSignal,
  ): Promise<WorkspaceWorktreeRemoveResult> {
    return this.callValidated(
      'workspace.worktree.remove',
      params,
      workspaceWorktreeRemoveParamsSchema,
      workspaceWorktreeRemoveResultSchema,
      signal,
    )
  }

  private async callValidated<TParams, TResult>(
    method: WorkspaceWorktreeMethod,
    params: TParams,
    paramsSchema: BoundarySchema<TParams>,
    resultSchema: BoundarySchema<TResult>,
    signal?: AbortSignal,
  ): Promise<TResult> {
    const validatedParams = paramsSchema.parse(params)
    const rawResult = await this.client.rpc<unknown>(method, validatedParams, signal)
    return resultSchema.parse(rawResult)
  }
}
