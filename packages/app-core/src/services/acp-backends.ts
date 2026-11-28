import type { AgentAcpClient } from '@dsh-remote/client-core'
import { loadAcpModels, selectAcpModel } from './acp-models'
import {
  ACP_BUILT_IN_BACKENDS,
  acpPermissionsValue,
  acpWorkspaceId,
  acpWorkspacePath,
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

export type AcpBuiltInBackend = typeof ACP_BUILT_IN_BACKENDS[number]

const BACKEND_LABELS: Readonly<Record<string, string>> = {
  cursor: 'Cursor',
  antigravity: 'AGY',
  pi: 'Pi',
  opencode: 'OpenCode',
  claude: 'Claude',
  hermes: 'Hermes',
  kimi: 'Kimi',
}

export function acpBackendLabel(backend: string): string {
  return BACKEND_LABELS[backend] ?? backend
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
  return Array.isArray((result as { events?: unknown[] })?.events)
    ? (result as { events: unknown[] }).events
    : []
}

export {
  ACP_BUILT_IN_BACKENDS,
  acpPermissionsValue,
  acpWorkspaceId,
  acpWorkspacePath,
  createAcpSession,
  createAcpWorkspace,
  loadAcpModels,
  selectAcpModel,
}
