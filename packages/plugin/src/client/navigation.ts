import type { RemoteWorkspaceSelection, WorkspacesClientServiceLike } from './types.js'

export const pendingWorkspaceSelectionKey = 'dsh-remote:pending-workspace-selection'

/** Keep a stored target session when the Host pending selection omitted or replaced it. */
export function mergePendingWorkspaceSelection(
  host: RemoteWorkspaceSelection | undefined,
  stored: RemoteWorkspaceSelection | undefined,
): RemoteWorkspaceSelection | undefined {
  if (host === undefined) return stored
  if (stored === undefined) return host
  if (host.targetDeviceId !== stored.targetDeviceId || host.workspaceId !== stored.workspaceId) return host
  if (host.backend !== undefined && stored.backend !== undefined && host.backend !== stored.backend) return host
  if (typeof stored.sessionId !== 'string' || stored.sessionId.length === 0) return host
  return {
    ...host,
    sessionId: stored.sessionId,
    ...(stored.notification ? { notification: stored.notification } : {}),
    ...(host.backend === undefined && stored.backend !== undefined ? { backend: stored.backend } : {}),
  }
}

export function storedWorkspaceSelection(): RemoteWorkspaceSelection | undefined {
  const raw = window.sessionStorage.getItem(pendingWorkspaceSelectionKey)
  if (raw === null) return undefined
  try {
    const value = JSON.parse(raw) as Partial<RemoteWorkspaceSelection>
    if (typeof value.targetDeviceId !== 'string' || typeof value.workspaceId !== 'string') throw new Error('invalid')
    if (value.backend !== undefined
      && value.backend !== 'harness'
      && value.backend !== 'codex'
      && (typeof value.backend !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,31}$/i.test(value.backend) || value.backend.toLowerCase() === 'acp')) throw new Error('invalid')
    if (value.sessionId !== undefined && typeof value.sessionId !== 'string') throw new Error('invalid')
    const receipt = value.notification
    if (receipt !== undefined && (!receipt || typeof receipt.id !== 'string' || !receipt.id || receipt.id.length > 256
      || !value.sessionId || (receipt.updatedAt !== undefined && !Number.isSafeInteger(receipt.updatedAt)))) throw new Error('invalid')
    return value as RemoteWorkspaceSelection
  } catch {
    window.sessionStorage.removeItem(pendingWorkspaceSelectionKey)
    return undefined
  }
}

export function workspacesReady(snapshot: ReturnType<WorkspacesClientServiceLike['list']['getSnapshot']>): boolean {
  return snapshot.baselinesReady === true || snapshot.phase === 'ready'
}
