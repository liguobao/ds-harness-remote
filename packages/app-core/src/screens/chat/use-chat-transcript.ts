import { useMemo } from 'react'
import { codexChildSessions } from '../../services/codex-subagents'
import { isSubagentSession } from '../../lib/session-kind'
import { hasVisibleMessageText } from '../../state/event-reducer'
import { inboxQueuedItems, inboxRpcIds, mergeReplyReasoning } from '../../state/message-helpers'
import { extractReferencedFiles, parseMarkdownBlocks } from '../../ui/markdown'
import { createTurnUsageSelector } from '../chat-process'
import type { AgentTeamState, ChatItem, RemoteSession, TeamMemberSnapshot, TeamTaskSnapshot } from '../../types'
import { createTranscriptLayout } from './transcript-chunks'
import { useSessionUiArtifacts } from './use-session-ui-artifacts'

const parseBlocksForChunk = (text: string) => parseMarkdownBlocks(text)

export function useChatTranscript({ session, sessions, messages, hostId }: { session: RemoteSession | undefined; sessions: RemoteSession[]; messages: ChatItem[]; hostId: string | undefined }) {
  // An idle submission can briefly appear in next-turn before the Host claims it.
  const idleSubmissionIds = useMemo(() => new Set(session?.running === true ? [] : messages.flatMap(item =>
    item.kind === 'message' && item.submittedWhileIdle && item.requestRpcId !== undefined ? [item.requestRpcId] : [])),
  [messages, session?.running])
  const visibleMessages = useMemo(() => (session?.backend === 'codex' ? mergeReplyReasoning(messages) : messages).filter(item =>
    item.kind !== 'message' || (item.role !== 'system' && !item.context && !item.usageOnly && (item.sendState !== 'queued'
      || (item.requestRpcId !== undefined && idleSubmissionIds.has(item.requestRpcId)))
      && (
        hasVisibleMessageText(item.text)
        || hasVisibleMessageText(item.reasoning ?? '')
        || (item.images?.length ?? 0) > 0
        || (item.files?.length ?? 0) > 0
        // Output-less failure turns keep an empty assistant row carrying only the
        // turnEnd reason — it must stay visible so the failure is explainable.
        || item.turnEnd !== undefined))), [messages, session?.backend, idleSubmissionIds])
  const selectUsage = useMemo(createTurnUsageSelector, [hostId, session?.sessionId, session?.backend])
  const turnUsageByTurn = useMemo(() => selectUsage(messages), [selectUsage, messages])
  const layout = useMemo(() => createTranscriptLayout({
    backend: session?.backend,
    parseBlocks: parseBlocksForChunk,
    extractFiles: extractReferencedFiles,
  }), [hostId, session?.sessionId, session?.backend])
  const { visibleSections, chunkedSections } = useMemo(
    () => layout(visibleMessages, session?.running === true),
    [layout, visibleMessages, session?.running],
  )
  const { uiBySection, visibleUiIds } = useSessionUiArtifacts({
    messages,
    visibleSections,
    hostId,
    sessionId: session?.sessionId,
    backend: session?.backend,
  })
  // Queued prompts: the Host `inbox` projection is authoritative (includes
  // items queued from other devices); local `queued` rows are the fallback for
  // Hosts without projections. Rows in this state are hidden from the timeline.
  const inboxProjection = (session?.projections?.values as Record<string, unknown> | undefined)?.inbox
  const queueItems = useMemo(() => {
    const inboxItems = inboxProjection === undefined ? [] : inboxQueuedItems(inboxProjection)
      .filter(item => item.rpcId === undefined || !idleSubmissionIds.has(item.rpcId))
    const adopted = inboxRpcIds(inboxProjection)
    const pending = messages.flatMap(item => item.kind === 'message' && item.role === 'user' && item.sendState === 'queued'
      && (item.requestRpcId === undefined || !idleSubmissionIds.has(item.requestRpcId))
      && item.queuedAdopted !== true
      && (item.requestRpcId === undefined || !adopted.has(item.requestRpcId)) ? [{ preview: item.text }] : [])
    // Union (the official QueueDock's pendingQueue behaviour): inbox rows are
    // authoritative and local rows not yet adopted by the projection cover the
    // lag window, so a queued prompt is never invisible on both ends. Only
    // inbox rows carry the host item id needed for queue actions.
    return [...inboxItems, ...pending]
  }, [inboxProjection, messages, idleSubmissionIds])
  // Fork ancestry does not make a conversation a subagent child.
  const codexParent = session?.backend === 'codex' ? session : undefined
  const codexMessages = codexParent && messages
  const childSessions = useMemo(
    () => codexParent && codexMessages
      ? codexChildSessions(codexParent, codexMessages)
      : sessions.filter(item => isSubagentSession(item) && item.parentSessionId === session?.sessionId),
    [sessions, session?.sessionId, codexParent, codexMessages])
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
