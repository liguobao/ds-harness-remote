import { codexSubagentActivity, codexTaskName } from '@ds-harness-remote/client-core'
import type { ChatItem, RemoteSession } from '../types'

/** Apply one chat item to an in-progress Codex child-session map. Returns true when the map changed. */
export function applyCodexSubagentItem(
  parent: RemoteSession,
  parentPath: string,
  message: ChatItem,
  children: Map<string, RemoteSession>,
): boolean {
  if (message.sessionId !== parent.sessionId || message.kind !== 'tool'
    || message.toolKey !== 'codex.subagent' || typeof message.arguments !== 'string') return false
  let args: unknown
  try { args = JSON.parse(message.arguments) } catch { return false }
  const activity = codexSubagentActivity(args)
  if (!activity) return false
  const { agentThreadId, agentPath, kind } = activity
  const sessionId = `codex:${agentThreadId}`
  if (sessionId === parent.sessionId || sessionId === parent.parentSessionId
    || agentPath.slice(0, agentPath.lastIndexOf('/')) !== parentPath) return false
  // A replayed spawn can follow a history page containing only completion.
  // Subsequent work on this same thread is signalled by interacted.
  if (kind === 'started' && children.has(sessionId)) return false
  children.set(sessionId, {
    sessionId, backend: 'codex', nativeId: agentThreadId,
    origin: 'subagent', parentSessionId: parent.sessionId,
    codexSubagent: { agentPath, kind },
    title: codexTaskName(agentPath),
    running: kind === 'started' || kind === 'interacted',
    blank: false, updatedAt: message.createdAt,
  })
  return true
}

/** Only follow native activity records from this thread. A tool completing its
 * spawn operation is distinct from the child completing its own work. */
export function codexChildSessions(parent: RemoteSession, messages: readonly ChatItem[]): RemoteSession[] {
  if (parent.backend !== 'codex') return []
  const parentPath = parent.codexSubagent?.agentPath ?? '/root'
  const children = new Map<string, RemoteSession>()
  for (const message of messages) {
    applyCodexSubagentItem(parent, parentPath, message, children)
  }
  return [...children.values()]
}

/** Nested parents need not be in thread/list. Opening the reference still goes
 * through the same authorized thread/read and history calls as any Codex row. */
export function codexParentSession(child: RemoteSession, sessions: readonly RemoteSession[]): RemoteSession | undefined {
  const id = child.parentSessionId
  if (child.backend !== 'codex' || child.origin !== 'subagent' || !id?.startsWith('codex:')
    || id === child.sessionId || id === 'codex:') return undefined
  const parent = sessions.find(row => row.backend === 'codex' && row.sessionId === id)
  if (parent) return parent
  const path = child.codexSubagent?.agentPath
  const title = path && codexTaskName(path.slice(0, path.lastIndexOf('/')))
  return {
    sessionId: id, backend: 'codex', nativeId: id.slice('codex:'.length),
    title, updatedAt: 0, running: false, blank: false,
  }
}
