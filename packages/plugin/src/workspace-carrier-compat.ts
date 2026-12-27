import { z } from 'zod'
import { isRecord, virtualWorkspaceEnvironment } from './virtual-harness-core.js'

const legacyWorkspace = z.object({
  workspaceId: z.string().min(1),
  path: z.string().min(1),
  title: z.string(),
  sessionIds: z.array(z.string()),
  createdAt: z.string(),
  updatedAt: z.string(),
}).passthrough()

function projectWorkspace(value: unknown) {
  if (!isRecord(value) || Object.hasOwn(value, 'defaultEnvironmentId')) return undefined
  const workspace = legacyWorkspace.parse(value)
  const environment = virtualWorkspaceEnvironment(workspace)
  return { workspace: { ...workspace, defaultEnvironmentId: environment.environmentId }, environment }
}

/** Only project Host-returned legacy records; never write an environment to either Host. */
export function workspaceResult(endpoint: string, value: unknown): unknown {
  if (!endpoint.startsWith('workspace/') || !isRecord(value)) return value
  if (endpoint === 'workspace/list') return workspaceBaseline(value)
  if (!Object.hasOwn(value, 'workspace')) return value
  const projected = projectWorkspace(value.workspace)
  return projected ? { ...value, workspace: projected.workspace } : value
}

function workspaceBaseline(value: Record<string, unknown>) {
  // An environment-aware Host owns the complete record, including any errors.
  if (Object.hasOwn(value, 'environments') || !Array.isArray(value.items)) return value
  const projected = value.items.map(projectWorkspace)
  if (projected.some(item => item === undefined)) return value
  return {
    ...value,
    items: projected.map(item => item!.workspace),
    environments: projected.map(item => item!.environment),
  }
}

export async function* workspaceFrames(source: AsyncIterable<unknown>): AsyncIterable<unknown> {
  const projectedIds = new Set<string>()
  for await (const frame of source) {
    if (!isRecord(frame)) { yield frame; continue }
    if ((frame.type === 'baseline' || frame.type === 'replace') && isRecord(frame.value)) {
      const value = workspaceBaseline(frame.value)
      projectedIds.clear()
      if (value !== frame.value && Array.isArray(value.items)) {
        for (const item of value.items) projectedIds.add((item as { workspaceId: string }).workspaceId)
      }
      yield { ...frame, value }
      continue
    }
    if (frame.type === 'upsert') {
      const projected = projectWorkspace(frame.workspace)
      if (projected) {
        projectedIds.add(projected.workspace.workspaceId)
        yield { type: 'environment', environment: projected.environment }
        yield { ...frame, workspace: projected.workspace }
        continue
      }
    }
    yield frame
    if (frame.type === 'remove' && typeof frame.workspaceId === 'string' && projectedIds.delete(frame.workspaceId)) {
      yield { type: 'environmentRemoved', environmentId: `${frame.workspaceId}:environment` }
    }
  }
}
