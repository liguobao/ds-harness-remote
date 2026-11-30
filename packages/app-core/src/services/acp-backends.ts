import type { AgentAcpClient } from '@dsh-remote/client-core'
import {
  createAcpSession,
  createAcpWorkspace,
} from './cursor'
import {
  loadAcpDirectoryCatalog,
  mergeAcpDirectoryCatalog,
  type AcpCatalogFilterOptions,
  type AcpManagedBackend,
} from '../lib/workspace-key'
import type { RemoteSession, WorkspaceView } from '../types'

const BACKEND_LABELS: Readonly<Record<string, string>> = {
  cursor: 'Cursor',
  antigravity: 'AGY',
  pi: 'Pi',
  opencode: 'OpenCode',
  claude: 'Claude',
  hermes: 'Hermes',
  kimi: 'Kimi',
}

function acpBackendLabel(backend: string): string {
  return Object.hasOwn(BACKEND_LABELS, backend) ? BACKEND_LABELS[backend]! : backend
}

export function loadAcpBackendCatalog(
  backend: AcpManagedBackend,
  client: AgentAcpClient,
  remembered: WorkspaceView[] = [],
  warmPath?: string,
  options?: AcpCatalogFilterOptions,
): Promise<{ workspaces: WorkspaceView[]; sessions: RemoteSession[]; pinnedSessionIds?: string[] }> {
  return loadAcpDirectoryCatalog({
    backend,
    label: acpBackendLabel(backend),
    client,
    remembered,
    warmPath,
    options,
    createWorkspace: (path, title) => createAcpWorkspace(backend, path, title),
    createSession: input => createAcpSession({ backend, ...input }),
  })
}

export function mergeAcpBackendCatalog(
  backend: AcpManagedBackend,
  catalog: { workspaces: WorkspaceView[]; sessions: RemoteSession[]; pinnedSessionIds?: string[] },
  workspaces: WorkspaceView[],
  sessions: RemoteSession[],
  options?: AcpCatalogFilterOptions,
): { workspaces: WorkspaceView[]; sessions: RemoteSession[]; pinnedSessionIds?: string[] } {
  return mergeAcpDirectoryCatalog({
    backend,
    catalog,
    workspaces,
    sessions,
    options,
    ...(backend === 'opencode'
      ? {
        keepExistingSession: (item: RemoteSession, catalogIds: ReadonlySet<string>) => catalogIds.has(item.sessionId)
          || item.blank
          || item.running
          || item.projections?.values?.pendingCatalog === true,
      }
      : {}),
  })
}

export async function readAcpBackendHistory(
  backend: AcpManagedBackend,
  client: AgentAcpClient,
  sessionId: string,
  signal?: AbortSignal,
): Promise<unknown[]> {
  const result = backend === 'antigravity'
    ? await client.transferCall('dsh/sessionHistory', { sessionId, backend }, signal)
    : await client.transferCall('dsh/sessionHistory', { sessionId, backend })
  if (typeof result !== 'object' || result === null || Array.isArray(result) || !Array.isArray((result as { events?: unknown }).events)) {
    throw new Error(`Invalid ${acpBackendLabel(backend)} history response.`)
  }
  return (result as { events: unknown[] }).events
}
