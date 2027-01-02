import { isValidAcpBackendId } from './acp/method-policy.js'
import { parseCodexSessionId } from './codex/session-id.js'
import { workspaceScopeRoots, type WorkspaceFileScopeResult } from './workspace-file-scope.js'
import { RpcError } from './safe-error.js'
import type { LocalTypertGateway } from './typert-gateway-contract.js'

/** Authorized workspace root and, for DSH 0.4 Layer B, its execution host. */
export interface ResolvedWorkspaceTarget {
  readonly root: string
  readonly hostId?: string
}

export type WorkspaceTargetResolver = (
  sessionId: string,
  signal: AbortSignal,
) => Promise<string | ResolvedWorkspaceTarget | undefined>

export type { WorkspaceFileScopeRoot as WorkspaceFileScopeRootLike, WorkspaceFileScopeLike } from './workspace-file-scope.js'

export type WorkspaceFileScopeLookup = (
  sessionId: string,
  signal: AbortSignal,
) => Promise<WorkspaceFileScopeResult | undefined>

/** Resolve a session workspace root only through backend authority; never accept a Client cwd/path. */
export function resolveSessionWorkspaceRoot(
  gateway: LocalTypertGateway | undefined,
  supportsHarnessSessions: () => boolean,
  codex: (threadId: string) => Promise<string | undefined>,
  acp: (publicId: string, signal?: AbortSignal) => string | Promise<string | undefined>,
  unavailableError: () => RpcError = unavailable,
  lookupHarnessSessionRoot?: (sessionId: string, signal: AbortSignal) => Promise<string | undefined>,
): (sessionId: string, signal: AbortSignal) => Promise<string | undefined> {
  return async (sessionId, signal) => {
    signal.throwIfAborted()
    if (sessionId.startsWith('codex:')) {
      const parsed = parseCodexSessionId(sessionId)
      if (!parsed) throw unavailableError()
      return codex(parsed.threadId)
    }
    const colonIndex = sessionId.indexOf(':')
    if (colonIndex > 0) {
      const prefix = sessionId.slice(0, colonIndex)
      if (
        prefix === 'acp'
        || (
          prefix !== 'codex'
          && prefix !== 'harness'
          && prefix === prefix.trim()
          && isValidAcpBackendId(prefix)
        )
      ) {
        return acp(sessionId, signal)
      }
    }
    if (!gateway?.supportsCarrier || !supportsHarnessSessions()) throw unavailableError()
    if (lookupHarnessSessionRoot !== undefined) {
      const root = await lookupHarnessSessionRoot(sessionId, signal)
      signal.throwIfAborted()
      return root
    }
    // The official authenticated Peer filters this list by session visibility.
    const result = await gateway.dispatch('session/list', { args: { _request: {} } }, signal)
    signal.throwIfAborted()
    const value = result.ok ? result.value as { items?: { sessionId?: string; cwd?: string }[] } | undefined : undefined
    return value?.items?.find(item => item.sessionId === sessionId)?.cwd
  }
}

/** Resolve only through backend authority; never accept a Client cwd/path. */
export function workspaceUploadRootResolver(
  gateway: LocalTypertGateway | undefined,
  supportsHarnessSessions: () => boolean,
  codex: (threadId: string) => Promise<string | undefined>,
  acp: (publicId: string, signal?: AbortSignal) => string | Promise<string | undefined>,
  lookupHarnessSessionRoot?: (sessionId: string, signal: AbortSignal) => Promise<string | undefined>,
): (sessionId: string, signal: AbortSignal) => Promise<string | undefined> {
  return resolveSessionWorkspaceRoot(gateway, supportsHarnessSessions, codex, acp, unavailable, lookupHarnessSessionRoot)
}

/**
 * Resolve a Session workspace through DSH 0.4's authoritative scope first, so
 * an execution-host Session keeps its host id and POSIX/Windows root instead of
 * the local placeholder directory. Sessions without an exec-host binding keep
 * the existing local/CodeX/ACP resolution.
 */
export function resolveSessionWorkspaceTarget(
  gateway: LocalTypertGateway | undefined,
  supportsHarnessSessions: () => boolean,
  codex: (threadId: string) => Promise<string | undefined>,
  acp: (publicId: string, signal?: AbortSignal) => string | Promise<string | undefined>,
  unavailableError: () => RpcError = unavailable,
  lookupHarnessSessionRoot?: (sessionId: string, signal: AbortSignal) => Promise<string | undefined>,
  lookupScope?: WorkspaceFileScopeLookup,
  harnessVersion?: () => string | undefined,
): (sessionId: string, signal: AbortSignal) => Promise<ResolvedWorkspaceTarget | undefined> {
  const resolveLocal = resolveSessionWorkspaceRoot(
    gateway, supportsHarnessSessions, codex, acp, unavailableError, lookupHarnessSessionRoot,
  )
  return async (sessionId, signal) => {
    signal.throwIfAborted()
    if (lookupScope !== undefined) {
      const scope = await lookupScope(sessionId, signal)
      signal.throwIfAborted()
      const exec = workspaceScopeRoots(scope, sessionId, harnessVersion?.())?.find(root => root.host.kind === 'exec-host')
      if (exec !== undefined && exec.host.kind === 'exec-host') {
        return { root: exec.rootDir, hostId: exec.host.id }
      }
    }
    const root = await resolveLocal(sessionId, signal)
    return root === undefined ? undefined : { root }
  }
}

function unavailable() {
  return new RpcError('UPLOAD_WORKSPACE_UNAVAILABLE', 'The session workspace is unavailable.')
}
