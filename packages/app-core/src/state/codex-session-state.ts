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

// thread/list and thread/read may omit different parts of the same title.
export function mergeCodexTitle(next: RemoteSession, previous?: RemoteSession, firstPrompt?: string): RemoteSession {
  if (next.backend !== 'codex') return next
  const prior = previous?.backend === 'codex' && previous.sessionId === next.sessionId ? previous : undefined
  const title = next.title?.trim() || prior?.title?.trim()
  const summary = next.projections?.values?.summary
  const cached = prior?.projections?.values?.summary
  const preview = (typeof summary === 'string' && summary.trim())
    || (typeof cached === 'string' && cached.trim())
    || firstPrompt?.replace(/\s+/g, ' ').trim().slice(0, 160)
  if (!title && !preview) return next
  return {
    ...next,
    blank: false,
    ...(title ? { title } : {}),
    ...(preview ? { projections: {
      ...next.projections,
      values: { ...next.projections?.values, summary: preview },
    } } : {}),
  }
}
