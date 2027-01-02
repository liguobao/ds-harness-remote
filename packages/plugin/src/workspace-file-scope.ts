import { harnessSessionGeneration, hasWorkspaceLocation } from './harness-version.js'
import { workspaceFileFailure } from './safe-error.js'

/** One authorized (host, rootDir) binding of a Session from DSH 0.4. */
export interface WorkspaceFileScopeRoot {
  readonly host: { readonly kind: 'local' } | { readonly kind: 'exec-host'; readonly id: string }
  readonly rootDir: string
}

export interface WorkspaceFileScopeLike {
  readonly roots: readonly WorkspaceFileScopeRoot[]
}

/** DSH 0.3 already exposes scopeOf, but only returns a local workspace root. */
export interface LegacyWorkspaceFileScopeLike {
  readonly sessionId: string
  readonly workspaceRoot: string
}

export type WorkspaceFileScopeResult = WorkspaceFileScopeLike | LegacyWorkspaceFileScopeLike

export function workspaceScopeRoots(
  scope: WorkspaceFileScopeResult | undefined,
  sessionId: string,
  harnessVersion: string | undefined,
): readonly WorkspaceFileScopeRoot[] | undefined {
  if (scope === undefined) return undefined
  if (scope !== null && typeof scope === 'object') {
    if ('roots' in scope && Array.isArray(scope.roots)) return scope.roots
    if (harnessSessionGeneration(harnessVersion) === 'v3' && !hasWorkspaceLocation(harnessVersion)
      && !('roots' in scope) && 'workspaceRoot' in scope
      && scope.sessionId === sessionId && typeof scope.workspaceRoot === 'string' && scope.workspaceRoot.length > 0) {
      // Keep the existing authenticated session-root resolver as the local
      // authority. The legacy root is not an additional permission grant.
      return undefined
    }
  }
  // A malformed modern result must never silently select the local placeholder.
  throw workspaceFileFailure('WORKSPACE_UNAVAILABLE', 'The workspace is unavailable.', 'authority-unavailable')
}
