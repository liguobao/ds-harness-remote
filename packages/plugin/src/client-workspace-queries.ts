import type { RemoteWorkspaceView } from './client-runtime-contract.js'
import { ClientModeError, isRecord } from './client-runtime-contract.js'
import { RemoteTypertGateway } from './remote-typert-gateway.js'

export async function readRemoteWorkspaceBaseline(
  gateway: RemoteTypertGateway,
  signal?: AbortSignal,
  order: 'source' | 'recent' = 'source',
): Promise<RemoteWorkspaceView[]> {
  const lifetime = new AbortController()
  const activeSignal = signal === undefined
    ? lifetime.signal
    : AbortSignal.any([signal, lifetime.signal])
  const source = await gateway.open('workspace/follow', { args: {} }, activeSignal)
  const iterator = source[Symbol.asyncIterator]()
  const activity = new Map<string, number>()
  const memberships = new Map<string, string[]>()
  let rows: RemoteWorkspaceView[]
  try {
    const first = await iterator.next()
    if (first.done || !isRecord(first.value) || first.value.type !== 'baseline'
      || !isRecord(first.value.value) || !Array.isArray(first.value.value.items)) {
      throw new ClientModeError('INVALID_MESSAGE', 'The remote Host returned an invalid Workspace baseline.')
    }
    rows = first.value.value.items.map((item: unknown) => {
      if (!isRecord(item) || typeof item.workspaceId !== 'string'
        || typeof item.path !== 'string' || typeof item.title !== 'string') {
        throw new ClientModeError('INVALID_MESSAGE', 'The remote Host returned an invalid Workspace row.')
      }
      if (order === 'recent') {
        const updatedAt = typeof item.updatedAt === 'string' ? Date.parse(item.updatedAt) : item.updatedAt
        activity.set(item.workspaceId, typeof updatedAt === 'number' && Number.isFinite(updatedAt) ? updatedAt : 0)
        if (Array.isArray(item.sessionIds)) {
          for (const id of item.sessionIds) {
            if (typeof id !== 'string') continue
            const ids = memberships.get(id) ?? []
            ids.push(item.workspaceId)
            memberships.set(id, ids)
          }
        }
      }
      return { workspaceId: item.workspaceId, path: item.path, title: item.title }
    })
  } finally {
    lifetime.abort('workspace-baseline-read')
    await iterator.return?.()
  }
  if (order === 'source' || rows.length < 2) return rows
  // A new turn need not change the workspace record. Bound the optional
  // catalog read and match only explicit memberships, never paths.
  if (memberships.size > 0) {
    const timeout = AbortSignal.timeout(1500)
    const readSignal = signal ? AbortSignal.any([signal, timeout]) : timeout
    const result = await gateway.dispatch('session/list', { args: { _request: {} } }, readSignal).catch(() => undefined)
    signal?.throwIfAborted()
    if (result?.ok && isRecord(result.value) && Array.isArray(result.value.items)) {
      for (const session of result.value.items) {
        if (!isRecord(session) || typeof session.sessionId !== 'string'
          || typeof session.updatedAt !== 'number' || !Number.isFinite(session.updatedAt)) continue
        for (const id of memberships.get(session.sessionId) ?? []) {
          activity.set(id, Math.max(activity.get(id) ?? 0, session.updatedAt))
        }
      }
    }
  }
  return rows.sort((a, b) => (activity.get(b.workspaceId) ?? 0) - (activity.get(a.workspaceId) ?? 0))
}

export function workspaceRecordId(value: unknown): string {
  if (typeof value !== 'object' || value === null || !('workspaceId' in value)
    || typeof value.workspaceId !== 'string' || value.workspaceId.length === 0) {
    throw new ClientModeError('INVALID_MESSAGE', 'The remote Host returned an invalid Workspace.')
  }
  return value.workspaceId
}

export function remoteWorkspaceTitle(path: string): string {
  const normalized = path.replace(/[\\/]+$/u, '')
  return normalized.split(/[\\/]+/u).filter(Boolean).at(-1) ?? path
}
