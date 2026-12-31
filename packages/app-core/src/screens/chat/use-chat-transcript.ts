import { useMemo } from 'react'
import { extractReferencedFiles, parseMarkdownBlocks } from '../../ui/markdown'
import type { AgentTeamState, ChatItem, RemoteSession, TeamMemberSnapshot, TeamTaskSnapshot } from '../../types'
import { createTranscriptDeriver } from './transcript-derivation'

const parseBlocksForChunk = (text: string) => parseMarkdownBlocks(text)

export function useChatTranscript({ session, sessions, messages, hostId }: { session: RemoteSession | undefined; sessions: RemoteSession[]; messages: ChatItem[]; hostId: string | undefined }) {
  const derive = useMemo(() => createTranscriptDeriver({
    hostId,
    sessionId: session?.sessionId,
    backend: session?.backend,
    parseBlocks: parseBlocksForChunk,
    extractFiles: extractReferencedFiles,
  }), [hostId, session?.sessionId, session?.backend])
  const {
    visibleMessages,
    visibleSections,
    chunkedSections,
    turnUsageByTurn,
    uiBySection,
    visibleUiIds,
    queueItems,
    childSessions,
  } = useMemo(
    () => derive({ session, sessions, messages }),
    [derive, session, sessions, messages],
  )
  // Agent team: the `agentTeam` projection carries the durable roster
  // (member name + role description + phase) and the task board (subject +
  // status + owning member). This is the team view — distinct from the
  // subagent child-session list above.
  const teamState = useMemo((): AgentTeamState | undefined => {
    const raw = (session?.projections?.values as Record<string, unknown> | undefined)?.agentTeam
    if (typeof raw !== 'object' || raw === null) return undefined
    const record = raw as Record<string, unknown>
    const members = Array.isArray(record.members) ? record.members.filter((entry): entry is TeamMemberSnapshot =>
      typeof entry === 'object' && entry !== null && typeof (entry as Record<string, unknown>).id === 'string') : []
    const tasks = Array.isArray(record.tasks) ? record.tasks.filter((entry): entry is TeamTaskSnapshot =>
      typeof entry === 'object' && entry !== null && typeof (entry as Record<string, unknown>).id === 'string') : []
    return {
      ...(typeof record.id === 'string' ? { id: record.id } : {}),
      ...(typeof record.enabled === 'boolean' ? { enabled: record.enabled } : {}),
      members,
      tasks,
      ...(typeof record.failure === 'string' ? { failure: record.failure } : {}),
    }
  }, [session?.projections?.values])
  return { visibleMessages, visibleSections, chunkedSections, turnUsageByTurn, uiBySection, visibleUiIds, queueItems, childSessions, teamState }
}
