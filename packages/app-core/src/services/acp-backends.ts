import type { AgentAcpClient } from '@ds-harness-remote/client-core'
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
  copilot: 'Copilot',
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
  options?: { beforeSeq?: number; maxMessages?: number },
): Promise<unknown[]> {
  const pageParams = options !== undefined && client.supportsHistoryPagination?.() === true
    ? {
      ...(typeof options.beforeSeq === 'number' ? { beforeSeq: options.beforeSeq } : {}),
      ...(typeof options.maxMessages === 'number' ? { maxMessages: options.maxMessages } : {}),
    }
    : {}
  const params = { sessionId, backend, ...pageParams }
  const result = signal !== undefined || backend === 'antigravity'
    ? await client.transferCall('dsh/sessionHistory', params, signal)
    : await client.transferCall('dsh/sessionHistory', params)
  if (typeof result !== 'object' || result === null || Array.isArray(result) || !Array.isArray((result as { events?: unknown }).events)) {
    throw new Error(`Invalid ${acpBackendLabel(backend)} history response.`)
  }
  return (result as { events: unknown[] }).events
}
