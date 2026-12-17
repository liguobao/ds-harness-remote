import { withCodexPermission } from '../services/codex'
import type { CodexPermissionPreset, RemoteSession } from '../types'
import type { AppState } from './store-state'

export function withCodexPermissionState(
  state: AppState,
  sessionId: string,
  preset: CodexPermissionPreset | undefined,
): Pick<AppState, 'sessions' | 'selectedSession'> {
  const update = (session: RemoteSession): RemoteSession => (
    session.sessionId === sessionId ? withCodexPermission(session, preset) : session
  )
  return {
    sessions: state.sessions.map(update),
    selectedSession: state.selectedSession === undefined ? undefined : update(state.selectedSession),
  }
}
