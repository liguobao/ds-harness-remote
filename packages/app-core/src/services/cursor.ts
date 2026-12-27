import type { AgentAcpClient } from '@ds-harness-remote/client-core'
import { acpReplyImages, type AgentAcpFrameData } from '@ds-harness-remote/protocol'
import type { AcpManagedBackend } from '../lib/workspace-key'
import type {
  AgentBackend,
  ApprovalActivity,
  AskUserQuestionItem,
  ChatImage,
  ChatItem,
  ChatMessage,
  HistoryEntry,
  NativeSessionEvent,
  QuestionActivity,
  RemoteSession,
  ToolActivity,
  WorkspaceView,
} from '../types'
import { reconcileAssistantOutcome } from '../state/session-ledger'
import { foldHistory, imageDataUri } from '../state/event-reducer'
import { commandDescription, isCommandTool } from '../lib/command-description'
import { strings } from '../locales/i18n'
import { createNativeRpcId } from './rpc-id'
import { insertTerminalLocalMessages, isSettledEphemeralInteraction, isTerminalLocalMessage } from '../state/message-helpers'

export function acpWorkspaceId(backend: AcpManagedBackend, path: string): string {
  return `${backend}:cwd:${encodeURIComponent(path)}`
}

export function acpWorkspacePath(backend: AcpManagedBackend, workspaceId: string): string | undefined {
  const prefix = `${backend}:cwd:`
  if (!workspaceId.startsWith(prefix)) return undefined
  try {
    return decodeURIComponent(workspaceId.slice(prefix.length))
  } catch {
    return undefined
  }
}

export function createAcpWorkspace(backend: AcpManagedBackend, path: string, title?: string): WorkspaceView {
  const now = new Date().toISOString()
  const label = title?.trim() || path.split(/[\\/]/).filter(Boolean).at(-1) || path
  return {
    workspaceId: acpWorkspaceId(backend, path),
    backend,
    path,
    title: label,
    sessionIds: [],
    createdAt: now,
    updatedAt: now,
  }
}

export function acpPermissionsValue(currentValue = 'workspace-write') {
  return {
    options: [
      { value: 'workspace-write', name: 'workspace-write', description: 'Interactive one-time approval for tool executions and commands.' },
      { value: 'danger-full-access', name: 'danger-full-access', description: 'Auto-approve tool requests for subsequent turns in this session.' },
    ],
    currentValue,
  }
}

const OPENCODE_DEFAULT_TITLE = /^(?:New|Child) session - \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/

export function normalizeAcpNativeTitle(backend: AgentBackend | undefined, title: string | undefined): string | undefined {
  const next = title?.trim()
  if (!next || next === 'Untitled Session' || (backend === 'opencode' && OPENCODE_DEFAULT_TITLE.test(next))) return undefined
  return next
}

function acpImageLimits() {
  return {
    maxImageBytes: 8 * 1024 * 1024,
    maxImagesPerMessage: 4,
    maxMessageImageBytes: 32 * 1024 * 1024,
    maxImagePixels: 40_000_000,
    maxImageDimension: 8192,
    mediaTypes: ['image/png', 'image/jpeg', 'image/webp', 'image/gif'],
  }
}

export async function opencodeImageLimits(client: AgentAcpClient, signal: AbortSignal) {
  if (typeof client.initialize !== 'function') return undefined
  const result = await client.initialize({ backend: 'opencode' }, signal).catch(() => undefined)
  if (!isRecord(result) || result.backend !== 'opencode' || !isRecord(result.capabilities)) return undefined
  const types = result.capabilities.promptTypes
  // Leave room for base64 expansion and the reply within OpenCode's 16 MiB history ceiling.
  return Array.isArray(types) && types.includes('image')
    ? { ...acpImageLimits(), maxMessageImageBytes: 8 * 1024 * 1024 }
    : undefined
}

export function createAcpSession(input: {
  backend: AcpManagedBackend
  acpSessionId: string
  cwd?: string
  title?: string
  titleOverridden?: boolean
}): RemoteSession {
  const supportsImages = input.backend === 'antigravity' || input.backend === 'hermes' || input.backend === 'kimi'
  return {
    sessionId: `${input.backend}:${input.acpSessionId}`,
    backend: input.backend,
    nativeId: input.acpSessionId,
    updatedAt: Date.now(),
    running: false,
    blank: input.title === undefined,
    ...(input.title === undefined ? {} : { title: input.title }),
    ...(input.titleOverridden ? { titleOverridden: true } : {}),
    ...(input.cwd === undefined ? {} : { cwd: input.cwd }),
    projections: {
      values: {
        backend: input.backend,
        permissions: acpPermissionsValue(),
        ...(supportsImages ? {
          imageLimits: acpImageLimits(),
        } : {}),
      },
    },
  }
}

export const ACP_BUILT_IN_BACKENDS = [
  'cursor',
  'antigravity',
  'pi',
  'opencode',
  'claude',
  'hermes',
  'kimi',
  'copilot',
] as const

export async function readAcpHistory(
  client: AgentAcpClient,
  sessionId: string,
  backend: AgentBackend,
  signal?: AbortSignal,
  options?: { beforeSeq?: number; maxMessages?: number },
): Promise<{
  events: unknown[]
  models?: unknown
  modes?: { currentModeId?: string; availableModes?: Array<{ id: string; name?: string; description?: string }> }
  availableCommands?: Array<{ name: string; description?: string; input?: { hint?: string } }>
  contextUsage?: { used: number; size: number }
  permissionPreset?: string
  running?: boolean
  hasMore?: boolean
  oldestSeq?: number
  compactOldestSeq?: number
}> {
  if (typeof client.loadSessionDetails === 'function') {
    const paginatedOptions = options !== undefined && client.supportsHistoryPagination?.() === true
      ? options
      : undefined
    const details = paginatedOptions !== undefined
      ? await client.loadSessionDetails(sessionId, backend, signal, paginatedOptions)
      : await client.loadSessionDetails(sessionId, backend, signal)
    return {
      events: details.events,
      ...(details.models !== undefined ? { models: details.models } : {}),
      ...(details.modes !== undefined ? { modes: details.modes } : {}),
      ...(details.commands !== undefined ? { availableCommands: details.commands } : {}),
      ...(details.contextUsage !== undefined ? { contextUsage: details.contextUsage } : {}),
      ...(details.permissionPreset !== undefined ? { permissionPreset: details.permissionPreset } : {}),
      ...(details.running !== undefined ? { running: details.running } : {}),
      ...(details.hasMore !== undefined ? { hasMore: details.hasMore } : {}),
      ...(details.compactOldestSeq !== undefined ? { compactOldestSeq: details.compactOldestSeq } : {}),
      ...(details.oldestSeq !== undefined ? { oldestSeq: details.oldestSeq } : {}),
    }
  }
  const events = await client.loadSessionHistory(sessionId, backend, signal)
  return { events }
}

export function cursorNativeId(session: RemoteSession): string {
  if (session.nativeId !== undefined && session.nativeId.length > 0) return session.nativeId
  if (session.backend && session.backend !== 'harness' && session.sessionId.startsWith(`${session.backend}:`)) {
    return session.sessionId.slice(session.backend.length + 1)
  }
  const matched = ACP_BUILT_IN_BACKENDS.find(backend => session.sessionId.startsWith(`${backend}:`))
  return matched !== undefined ? session.sessionId.slice(matched.length + 1) : session.sessionId
}

// Chat sections use the first item's ID as part of their key. Keep each
// assistant segment's ID stable and track its lifetime by the ACP stream state.
function isStreamingAcpAssistant(item: ChatItem): item is ChatMessage & { role: 'assistant'; streaming: true } {
  return item.kind === 'message' && item.role === 'assistant' && item.streaming === true
    && item.turnEnd === undefined && item.turn?.startsWith('acp-live:') === true
}

let acpTurnSeq = 0

/** ACP has no native turn number; scope activity to one prompt in this session's projection. */
function activeAcpTurn(messages: ChatItem[]): string | undefined {
  for (let index = messages.length - 1; index >= 0; index--) {
    const item = messages[index]!
    if (item.turnEnd !== undefined) return undefined
    if (item.kind === 'message' && item.role === 'user' && item.nativeSeq !== undefined) return undefined
    if (item.turn?.startsWith('acp-live:')) return item.turn
  }
  return undefined
}

function acpTurn(messages: ChatItem[]): string {
  return activeAcpTurn(messages) ?? `acp-live:${++acpTurnSeq}`
}

export async function createAcpWorkspaceSession(
  backend: AcpManagedBackend,
  client: AgentAcpClient,
  path: string,
  mode: 'agent' | 'plan' | 'ask' = 'agent',
): Promise<{ workspace: WorkspaceView; session: RemoteSession }> {
  const created = await client.createSession(path, mode, backend)
  const workspace = createAcpWorkspace(backend, path)
  const session = createAcpSession({
    backend,
    acpSessionId: created.sessionId,
    cwd: path,
  })
  return {
    workspace: { ...workspace, sessionIds: [session.sessionId], updatedAt: new Date().toISOString() },
    session,
  }
}

/** Apply a live Agent ACP frame onto the in-memory Cursor chat list. */
export function applyCursorFrame(messages: ChatItem[], sessionId: string, frame: AgentAcpFrameData): ChatItem[] {
  const method = frame.frame.method
  const params = isRecord(frame.frame.params) ? frame.frame.params : {}
  if (method === 'session/update') return applySessionUpdate(messages, sessionId, params)
  if (method === 'cursor/ask_question') {
    const questionCard = upsertAcpQuestion(messages, sessionId, params)
    if (questionCard !== undefined) return questionCard
  }
  if (method === 'session/request_permission' || method === 'cursor/ask_question' || method === 'cursor/create_plan') {
    return upsertApproval(messages, sessionId, params, method)
  }
  if (method === 'cursor/update_todos') {
    return messages
  }
  return messages
}

export interface ReconcileAcpCachedPromptsOptions {
  snapshotItems?: ReadonlySet<ChatItem> | WeakSet<ChatItem>
  historyRunning?: boolean
  historyHasMore?: boolean
}

/** Align pre-open prompts with their turns in the fresh transcript. */
export function reconcileAcpCachedPrompts(
  history: ChatItem[],
  cached: ChatItem[],
  options?: ReconcileAcpCachedPromptsOptions,
): {
  history: ChatItem[]
  confirmedIds: Set<string>
  retainedIds: Set<string>
  supersededIds: Set<string>
} {
  const confirmedIds = new Set<string>()
  const retainedIds = new Set<string>()
  const supersededIds = new Set<string>()
  if (!cached.some(item => item.id.startsWith('local:'))) return { history, confirmedIds, retainedIds, supersededIds }

  type ReconcileTurn = {
    prompt: ChatMessage
    index: number
    reply: string
    reasoning: string
    replyImages: number
    toolId?: string
    completed: boolean
    replyIds: string[]
  }
  const turns = (items: ChatItem[]) => {
    const result: ReconcileTurn[] = []
    let turn: ReconcileTurn | undefined
    for (const [index, item] of items.entries()) {
      if (item.kind === 'message' && item.role === 'user') {
        if (turn?.prompt.id.startsWith('local:') && item.id.startsWith('cursor-user:')
          && turn.replyIds.length === 0 && turn.prompt.text.trim() === item.text.trim()) continue
        turn = { prompt: item, index, reply: '', reasoning: '', replyImages: 0, completed: false, replyIds: [] }
        result.push(turn)
      } else if (turn && (item.kind === 'tool' || (item.kind === 'message' && item.role === 'assistant'))) {
        if (item.kind === 'tool') {
          const rawToolId = item.id.replace(/^cursor-tool:acp-live:\d+:/u, '')
          // AGY live tool calls use numeric step_index (`"5"`), while transcript replay appends `:<toolName>`.
          turn.toolId ??= /^\d+$/u.test(rawToolId) && item.toolName ? `${rawToolId}:${item.toolName}` : rawToolId
        } else {
          turn.reply += item.text
          turn.reasoning += item.reasoning ?? ''
          turn.replyImages += item.images?.length ?? 0
        }
        turn.replyIds.push(item.id)
        turn.completed ||= item.turnEnd?.reason === 'completed' || item.turnEnd?.reason === 'stopped' || item.turnEnd?.reason === 'failed'
      }
    }
    return result
  }
  const normalizeText = (value: string) => value.replace(/\s+/gu, '')
  const signature = (turn: ReconcileTurn) => {
    if (!turn.reply && !turn.reasoning && turn.replyImages === 0 && !turn.toolId) return undefined
    // AGY transcript hydration trims each response/thought segment individually and omits
    // thinking on tool-only steps, while live streaming emits raw chunks. Key tool-only
    // turns by normalized toolId so live thinking does not break signature matching.
    const reply = turn.completed ? normalizeText(turn.reply) : turn.reply
    const reasoning = turn.completed ? normalizeText(turn.reasoning) : turn.reasoning
    const hasReply = Boolean(reply || turn.replyImages > 0)
    return JSON.stringify([
      turn.prompt.text.trim(),
      turn.prompt.images?.length ?? 0,
      reply,
      turn.replyImages,
      !hasReply && !turn.toolId ? reasoning : '',
      !hasReply ? (turn.toolId ?? '') : '',
    ])
  }
  const samePrompt = (local: ChatMessage, saved: ChatMessage) => {
    const images = saved.images ?? []
    const sentImages = local.promptImages ?? []
    return local.text.trim() === saved.text.trim() && (local.images?.length ?? 0) === images.length
      && (images.length === 0 || sentImages.length === 0 || (sentImages.length === images.length && images.every((image, index) => {
        const sent = sentImages[index]!
        return image.uri === `data:${sent.mediaType};base64,${sent.data}`
      })))
  }

  const historyTurns = turns(history)
  const cachedTurns = turns(cached)
  const historyTurnsById = new Map(historyTurns.map(turn => [turn.prompt.id, turn]))
  const cachedTurnsById = new Map(cachedTurns.map(turn => [turn.prompt.id, turn]))
  const lastNativeTurnIndexInCached = cachedTurns.reduce((max, turn) =>
    turn.prompt.nativeSeq !== undefined ? Math.max(max, turn.index) : max, -1)
  const historyTail = historyTurns.at(-1)
  const candidates = new Map<string, ReconcileTurn[]>()
  for (const turn of historyTurns) {
    const key = signature(turn)
    if (key === undefined) continue
    const matches = candidates.get(key)
    if (matches) matches.push(turn)
    else candidates.set(key, [turn])
  }

  let lastMatchedIndex = -1
  const claimedHistoryPrompts = new Set<string>()
  const matchedHistoryTurnByCachedId = new Map<string, ReconcileTurn>()
  const unmatchedTail: ReconcileTurn[] = []
  // A later match places these completed turns before the live tail, even if
  // pagination excluded them. They are not individual delivery confirmations.
  const advanceHistory = (index: number) => {
    if (index <= lastMatchedIndex) return
    lastMatchedIndex = index
    for (const turn of unmatchedTail) supersededIds.add(turn.prompt.id)
    unmatchedTail.length = 0
  }
  const matchByAnchor = (turn: ReconcileTurn): ReconcileTurn | undefined => {
    const prompt = turn.prompt
    const after = prompt.acpPromptAfter
    if (after === undefined || prompt.sendState !== undefined) return undefined
    const anchor = after === null ? undefined : (historyTurnsById.get(after) ?? matchedHistoryTurnByCachedId.get(after))
    const cachedAnchor = after === null || after.startsWith('local:') ? undefined : cachedTurnsById.get(after)
    const anchorValid = after === null
      ? historyTurns[0]?.index === 0 && lastMatchedIndex < 0
      : anchor !== undefined && (
        cachedAnchor === undefined
        || (anchor.prompt.nativeSeq !== undefined
          && anchor.prompt.nativeTime === cachedAnchor.prompt.nativeTime
          && anchor.prompt.text.trim() === cachedAnchor.prompt.text.trim())
      )
    if (!anchorValid) return undefined
    const next = after === null
      ? historyTurns[0]
      : historyTurns.find(candidate => candidate.index > anchor!.index && candidate.index > lastMatchedIndex)
    if (!next) return undefined
    if ((next !== historyTail || next.completed || !turn.completed)
      && !claimedHistoryPrompts.has(next.prompt.id) && samePrompt(prompt, next.prompt)
      && !historyTurns.some(candidate => candidate.index > next.index && samePrompt(prompt, candidate.prompt))) {
      return next
    }
    return undefined
  }
  const earliestHistoryNativeTime = history.reduce<number | undefined>((min, item) =>
    item.nativeTime !== undefined && item.nativeTime > 0
      ? (min === undefined ? item.nativeTime : Math.min(min, item.nativeTime))
      : min,
    undefined)
  const firstTurnPagedOut = options?.historyHasMore === true
    || (historyTurns[0] !== undefined && historyTurns[0].index > 0)
  const hasPersistedPredecessorInCached = (turn: ReconcileTurn): boolean => {
    const prompt = turn.prompt
    const after = prompt.acpPromptAfter
    for (const earlier of cachedTurns) {
      if (earlier.index >= turn.index) break
      if (earlier.prompt.nativeSeq === undefined || !samePrompt(prompt, earlier.prompt)) continue
      if (after === null) return true
      if (after === undefined) {
        const predatesNative = earlier.prompt.nativeTime !== undefined && earlier.prompt.nativeTime > 0
          && prompt.createdAt > 0 && prompt.createdAt <= earlier.prompt.nativeTime
        const strandedBeforeLaterTurns = earlier.index < lastNativeTurnIndexInCached
        if (predatesNative || strandedBeforeLaterTurns) return true
        continue
      }
      const anchorInCached = cachedTurnsById.get(after)
      if (anchorInCached !== undefined && anchorInCached.index < earlier.index) return true
      const anchorInHistory = historyTurnsById.get(after) ?? matchedHistoryTurnByCachedId.get(after)
      const earlierInHistory = historyTurnsById.get(earlier.prompt.id)
      if (anchorInHistory !== undefined && earlierInHistory !== undefined && anchorInHistory.index < earlierInHistory.index) {
        return true
      }
    }
    return false
  }
  const isStaleSnapshotZombie = (turn: ReconcileTurn): boolean => {
    const prompt = turn.prompt
    if (prompt.sendState !== undefined) return false
    if (prompt.acpPromptAfter === null && firstTurnPagedOut && history.length > 0) return true
    if (!options?.snapshotItems?.has(prompt)) return false
    if (hasPersistedPredecessorInCached(turn)) return true
    if (turn.replyIds.length > 0) return false
    const after = prompt.acpPromptAfter
    if (options.historyHasMore === true && options.historyRunning === false && after === undefined
      && earliestHistoryNativeTime !== undefined && prompt.createdAt > 0
      && prompt.createdAt < earliestHistoryNativeTime - 60_000) {
      return true
    }
    if (historyTurns.length === 0) return false
    const anchor = typeof after === 'string'
      ? (historyTurnsById.get(after) ?? matchedHistoryTurnByCachedId.get(after))
      : undefined
    const matchingHistory = historyTurns.find(candidate =>
      (anchor === undefined || candidate.index > anchor.index)
      && !claimedHistoryPrompts.has(candidate.prompt.id)
      && samePrompt(prompt, candidate.prompt),
    )
    if (matchingHistory === undefined) return false
    if (anchor !== undefined && historyTurns.some(candidate => candidate.index > matchingHistory.index && samePrompt(prompt, candidate.prompt))) {
      return false
    }
    claimedHistoryPrompts.add(matchingHistory.prompt.id)
    return true
  }
  const nextCandidate = new Map<string, number>()
  for (const turn of cachedTurns) {
    const prompt = turn.prompt
    const key = signature(turn)
    if (!prompt.id.startsWith('local:')) {
      // Previously loaded turns reserve their places, including when a later
      // user turn has exactly the same prompt and reply.
      const previous = historyTurnsById.get(prompt.id)
      if (previous && (signature(previous) === key || previous.prompt.text.trim() === prompt.text.trim())) {
        matchedHistoryTurnByCachedId.set(prompt.id, previous)
        claimedHistoryPrompts.add(previous.prompt.id)
        advanceHistory(previous.index)
      }
      continue
    }
    if (prompt.sendState !== undefined || !turn.completed || key === undefined) {
      const anchored = matchByAnchor(turn)
      if (anchored) {
        advanceHistory(anchored.index)
        claimedHistoryPrompts.add(anchored.prompt.id)
        matchedHistoryTurnByCachedId.set(prompt.id, anchored)
        confirmedIds.add(prompt.id)
      } else if (isStaleSnapshotZombie(turn)) {
        supersededIds.add(prompt.id)
      }
      continue
    }
    const matches = candidates.get(key) ?? []
    let offset = nextCandidate.get(key) ?? 0
    while (offset < matches.length) {
      const candidate = matches[offset]!
      if (candidate.index > lastMatchedIndex && samePrompt(prompt, candidate.prompt)) break
      offset++
    }
    const match = matches[offset]
    if (!match) {
      const anchored = matchByAnchor(turn)
      if (anchored && anchored.completed) {
        advanceHistory(anchored.index)
        claimedHistoryPrompts.add(anchored.prompt.id)
        matchedHistoryTurnByCachedId.set(prompt.id, anchored)
        confirmedIds.add(prompt.id)
        continue
      }
      if (isStaleSnapshotZombie(turn)) {
        supersededIds.add(prompt.id)
        continue
      }
      unmatchedTail.push(turn)
      continue
    }
    nextCandidate.set(key, offset + 1)
    advanceHistory(match.index)
    claimedHistoryPrompts.add(match.prompt.id)
    matchedHistoryTurnByCachedId.set(prompt.id, match)
    confirmedIds.add(prompt.id)
  }
  const firstCachedTail = unmatchedTail[0]
  if (historyTail && firstCachedTail
    && lastMatchedIndex === (historyTurns.at(-2)?.index ?? -1)
    && samePrompt(firstCachedTail.prompt, historyTail.prompt)
    && firstCachedTail.reply.trimStart().startsWith(historyTail.reply.trimStart())
    && firstCachedTail.reasoning.trimStart().startsWith(historyTail.reasoning.trimStart())) {
    // The read reached the next user message before its full reply was persisted.
    // Keep the completed local reply in place of the unfinished history rows.
    confirmedIds.add(firstCachedTail.prompt.id)
    for (const id of firstCachedTail.replyIds) retainedIds.add(id)
    if (historyTail.replyIds.length > 0) {
      const unfinishedIds = new Set(historyTail.replyIds)
      history = history.filter(item => !unfinishedIds.has(item.id))
    }
    unmatchedTail.shift()
    lastMatchedIndex = historyTail.index
  }
  // A snapshot that ends at an earlier matched turn can lag the live stream.
  // Keep the completed local suffix so the next read still has its reply anchors.
  const anchoredAfterTail = (turn: ReconcileTurn) =>
    historyTail !== undefined && turn.prompt.acpPromptAfter === historyTail.prompt.id
  if (history.length === 0 || (historyTail && lastMatchedIndex === historyTail.index)
    || unmatchedTail.some(anchoredAfterTail)) {
    for (const turn of unmatchedTail) {
      retainedIds.add(turn.prompt.id)
      for (const id of turn.replyIds) retainedIds.add(id)
    }
  } else if (historyTurns.length > 0 && lastMatchedIndex >= 0) {
    // Another turn landed on Host after lastMatchedIndex, but these local turns
    // completed locally and still await replay — keep them with their replies.
    for (const turn of unmatchedTail) {
      retainedIds.add(turn.prompt.id)
      for (const id of turn.replyIds) retainedIds.add(id)
    }
  } else if (historyTurns.length > 0) {
    for (const turn of unmatchedTail) {
      if (isStaleSnapshotZombie(turn)) supersededIds.add(turn.prompt.id)
    }
  }
  return { history, confirmedIds, retainedIds, supersededIds }
}

/**
 * ACP history and live have different synthetic IDs and no shared sequence cursor.
 * Only reconcile the contiguous history suffix / new-subscription prefix, never
 * globally dedupe identical answers (which may belong to separate turns).
 */
export function mergeAcpHistoryAndLive(history: ChatItem[], live: ChatItem[]): ChatItem[] {
  const historyIds = new Set(history.map(item => item.id))
  const terminalLocals: ChatItem[] = []
  const nonTerminalLive: ChatItem[] = []
  for (const item of live) {
    if (isTerminalLocalMessage(item)) {
      if (!historyIds.has(item.id)) terminalLocals.push(item)
    } else if (!isSettledEphemeralInteraction(item) || historyIds.has(item.id)) {
      nonTerminalLive.push(item)
    }
  }
  const sameMessageImages = (a?: ChatImage[], b?: ChatImage[]): boolean => {
    const left = a ?? []
    const right = b ?? []
    if (left.length !== right.length) return false
    return left.every((img, idx) => {
      const other = right[idx]!
      if (img.attachmentId !== undefined && other.attachmentId !== undefined) {
        return img.attachmentId === other.attachmentId
      }
      return true
    })
  }
  const same = (a: ChatItem, b: ChatItem): boolean => {
    if (a.kind !== b.kind) return false
    if (a.kind === 'message' && b.kind === 'message') {
      return a.role === b.role && a.text === b.text && (a.reasoning ?? '') === (b.reasoning ?? '')
        && sameMessageImages(a.images, b.images)
    }
    if (a.kind === 'tool' && b.kind === 'tool') {
      // ACP live tool IDs contain a local turn prefix; history uses the call ID.
      return b.id.endsWith(`:${a.id}`) && a.toolName === b.toolName
    }
    return a.id === b.id
  }
  for (let count = Math.min(history.length, nonTerminalLive.length); count > 0; count--) {
    const suffix = history.slice(history.length - count)
    const slice = nonTerminalLive.slice(0, count)
    // Text alone is not identity: two independent assistant replies can say the
    // same thing. Require a shared ID, a tool call anchor, a local optimistic
    // user prompt matching the history suffix, or a full user+assistant turn.
    const anchored = slice.some((item, index) => {
      const previous = suffix[index]!
      return previous.id === item.id
        || (previous.kind === 'tool' && item.kind === 'tool' && same(previous, item))
        || (previous.kind === 'message' && item.kind === 'message' && previous.role === 'user' && item.id.startsWith('local:'))
    }) || (
      count >= 2
      && slice.some((item, index) => suffix[index]!.kind === 'message' && item.kind === 'message' && item.role === 'user')
      && slice.some((item, index) => suffix[index]!.kind === 'message' && item.kind === 'message' && item.role === 'assistant')
    )
    if (anchored && slice.every((item, index) => same(suffix[index]!, item))) {
      // Prefer live rows at the boundary: preserve completion/stream state and
      // keep their IDs so subsequent chunks update rather than duplicate them.
      const overlap = slice.map((item, index) => {
        const previous = suffix[index]!
        const nativeTime = item.nativeTime ?? previous.nativeTime
        if (item.kind === 'tool' && previous.kind === 'tool') {
          return { ...previous, ...item,
            state: item.state === 'running' && previous.state !== 'running' ? previous.state : item.state,
            arguments: item.arguments ?? previous.arguments,
            callDetail: item.callDetail ?? previous.callDetail, resultDetail: item.resultDetail ?? previous.resultDetail }
        }
        if (item.kind === 'message' && previous.kind === 'message') {
          const preserveImages = previous.images !== undefined && previous.images.length > 0
            && (item.images === undefined || !item.images.some(img => img.attachmentId !== undefined || img.uri?.startsWith('data:')))
          const mergedFiles = item.files !== undefined && item.files.length > 0 ? item.files : previous.files
          const mergedAcpMessageId = item.acpMessageId ?? previous.acpMessageId
          if (preserveImages || mergedFiles !== item.files || mergedAcpMessageId !== item.acpMessageId) {
            return {
              ...item,
              ...(nativeTime === undefined ? {} : { nativeTime }),
              ...(preserveImages ? { images: previous.images } : {}),
              ...(mergedFiles === undefined ? {} : { files: mergedFiles }),
              ...(mergedAcpMessageId === undefined ? {} : { acpMessageId: mergedAcpMessageId }),
            }
          }
        }
        return nativeTime === undefined ? item : { ...item, nativeTime }
      })
      const merged = [...history.slice(0, history.length - count), ...overlap, ...nonTerminalLive.slice(count)]
      return insertTerminalLocalMessages(merged, terminalLocals)
    }
  }
  return insertTerminalLocalMessages([...history, ...nonTerminalLive], terminalLocals)
}

/** Fold Host ACP transcript events into the Android chat projection. */
export function foldAcpHistory(events: unknown[], sessionId: string, cached?: readonly ChatItem[]): ChatItem[] {
  const entries: HistoryEntry[] = []
  for (const [index, value] of events.entries()) {
    if (!isRecord(value) || !isRecord(value.event)) continue
    const raw = value.event
    if (typeof raw.type !== 'string' || !isRecord(raw.data)) continue
    const event: NativeSessionEvent = {
      type: raw.type,
      seq: typeof raw.seq === 'number' && Number.isSafeInteger(raw.seq) && raw.seq >= 0 ? raw.seq : index,
      time: typeof raw.time === 'number' && Number.isFinite(raw.time) && raw.time > 0 ? raw.time : 0,
      data: raw.data,
    }
    entries.push({ event })
  }
  const rows = foldHistory(entries, sessionId, true)
  if (!sessionId.startsWith('opencode:') || !cached?.length) return rows
  // A restarted Host no longer knows the outcome. Never match on text or position.
  const outcomes = new Map<string, ChatMessage>()
  for (const item of cached) {
    if (item.kind === 'message' && item.role === 'assistant' && item.sessionId === sessionId
      && item.acpMessageId && item.turnEnd) outcomes.set(item.acpMessageId, item)
  }
  if (!outcomes.size) return rows
  return rows.map(row => {
    if (row.kind !== 'message' || row.role !== 'assistant' || !row.acpMessageId) return row
    const live = outcomes.get(row.acpMessageId)
    return live ? reconcileAssistantOutcome(row, live) : row
  })
}

function applySessionUpdate(messages: ChatItem[], sessionId: string, params: Record<string, unknown>): ChatItem[] {
  const update = isRecord(params.update) ? params.update : params
  const kind = stringValue(update.sessionUpdate) ?? stringValue(update.type)
  const thought = kind === 'agent_thought_chunk' || kind === 'agent_thought'
  if (thought || kind === 'agent_message_chunk' || kind === 'agent_message') {
    const text = extractText(update) ?? ''
    const images = thought ? [] : inlineImages(acpReplyImages(update))
    const acpMessageId = sanitizeAcpMessageId(update.messageId)
    if (!text && !images.length) return messages
    return appendAssistantDelta(messages, sessionId, text, thought, images, acpMessageId)
  }
  if (kind === 'prompt_completed' || kind === 'prompt_failed') {
    let next = messages
    const live = next.findLast(isStreamingAcpAssistant)
    const hasLiveContent = live !== undefined && (live.text.length > 0 || !!live.images?.length || (live.reasoning?.length ?? 0) > 0)
    if (!hasLiveContent && Array.isArray(update.catchUp)) {
      for (const item of update.catchUp) {
        if (!isRecord(item) || typeof item.method !== 'string') continue
        next = applyCursorFrame(next, sessionId, {
          streamId: 'catch-up',
          frame: { method: item.method, params: item.params },
        })
      }
    }
    const reason: 'completed' | 'stopped' | 'failed' = kind === 'prompt_failed' ? 'failed'
      : update.stopReason === 'cancelled' || update.stopReason === 'aborted' || update.stopReason === 'interrupted'
        ? 'stopped' : 'completed'
    const turn = activeAcpTurn(next)
    const time = Date.now()
    const hostTurnId = stringValue(update.turnId)
    const turnEnd = {
      reason,
      time,
      ...(hostTurnId === undefined ? {} : { turnId: hostTurnId }),
    }
    const usage = normalizeAcpChatUsage(update.usage)
    const finalized = finalizeAssistantLive(next)
    const lastAssistantIdx = usage === undefined
      ? -1
      : finalized.reduce((acc, item, idx) => (item.kind === 'message' && item.role === 'assistant' && (turn === undefined || item.turn === turn) ? idx : acc), -1)
    return finalized.map((item, idx) => {
      const turnMatched = turn !== undefined && item.turn === turn
      const withUsage = idx === lastAssistantIdx && item.kind === 'message' && usage !== undefined
        ? { ...item, usage }
        : item
      if (!turnMatched) return withUsage
      if (withUsage.kind === 'tool') {
        return {
          ...withUsage,
          turnEnd,
          ...(withUsage.state === 'running' ? { state: reason === 'completed' ? 'finished' as const : 'failed' as const } : {}),
        }
      }
      if (withUsage.kind === 'approval') {
        return {
          ...withUsage,
          turnEnd,
          ...(withUsage.outcome === undefined ? { outcome: 'unavailable' as const } : {}),
        }
      }
      if (withUsage.kind === 'question') {
        return {
          ...withUsage,
          turnEnd,
          ...(withUsage.outcome === undefined ? { outcome: 'cancelled' as const } : {}),
        }
      }
      return { ...withUsage, turnEnd }
    })
  }
  if (kind === 'user_message_chunk') {
    const text = extractText(update)
    if (text === undefined || text.length === 0) return messages
    return appendUserDelta(messages, sessionId, text, 'cursor-user-live')
  }
  if (kind === 'tool_call' || kind === 'tool_call_update') {
    // A spoken reply closes the preceding activity range, as it does in DSH.
    // Retain its position when another tool starts instead of appending later text into it.
    const live = messages.findLast(isStreamingAcpAssistant)
    if (kind === 'tool_call' && live !== undefined && (live.text.trim() !== '' || !!live.images?.length)) {
      messages = finalizeAssistantLive(messages)
    }
    const callId = stringValue(update.toolCallId) ?? stringValue(update.callId) ?? stringValue(update.name) ?? 'tool'
    const turn = acpTurn(messages)
    const id = `cursor-tool:${turn}:${callId}`
    const existing = messages.findIndex(item => item.kind === 'tool' && item.id === id)
    const previous = existing < 0 ? undefined : messages[existing] as ToolActivity
    const toolName = stringValue(update.title) ?? stringValue(update.toolName) ?? stringValue(update.name) ?? previous?.toolName ?? 'tool'
    const meta = isRecord(update._meta) ? update._meta : {}
    const terminalOutput = isRecord(meta.terminal_output) ? meta.terminal_output : {}
    const terminalExit = isRecord(meta.terminal_exit) ? meta.terminal_exit : {}
    const exitCode = typeof terminalExit.exit_code === 'number' && Number.isInteger(terminalExit.exit_code)
      ? terminalExit.exit_code : undefined
    const statusStr = stringValue(update.status)
    const rawOutputError = isRecord(update.rawOutput) && update.rawOutput.isError === true
    const state = statusStr === 'failed' || rawOutputError || (exitCode !== undefined && exitCode !== 0)
      || previous?.state === 'failed' ? 'failed'
      : exitCode !== undefined || statusStr === 'completed' || (kind === 'tool_call_update' && update.output !== undefined) ? 'finished'
        : previous?.state ?? 'running'
    // OpenCode and native AGY send rawInput. AGY also mirrors it in args.
    // Keep parameters for compatible ACP adapters. Kimi streams JSON in content instead.
    const rawInput = update.rawInput ?? update.parameters ?? update.args
    const kimiInput = rawInput == null ? kimiCommandInput(sessionId, previous, update) : undefined
    const input = rawInput ?? kimiInput
    const argumentsText = boundedDetail(input)
    const toolKey = stringValue(update.toolName) ?? stringValue(update.name)
      ?? previous?.toolKey ?? (update.kind === 'execute' ? 'bash' : undefined)
    const description = update.kind === 'execute' || isCommandTool(toolKey ?? toolName)
      ? commandDescription(input) ?? commandDescription(update) : undefined
    const delta = typeof terminalOutput.data === 'string' ? terminalOutput.data : undefined
    const blocks = acpReplyImages(update)
    const images = inlineImages(blocks)
    const output = delta === undefined ? decodeAcpToolOutput(update, blocks.length > 0)
      : `${previous?.resultDetail?.text ?? ''}${delta}`.slice(-16_000)
    // pi-acp reports bash as an `execute` call whose title is the command line and
    // which carries no rawInput; keep that command visible as the call detail.
    // Same rule as the Host (`commandTitleArguments`): a bare label such as
    // `bash` is not a command line.
    const commandTitle = argumentsText === undefined && update.kind === 'execute'
      && typeof update.title === 'string' && /\s/.test(update.title.trim()) ? update.title.trim() : undefined
    const titleFallback = commandTitle !== undefined && previous?.callDetail === undefined
    const callArguments = titleFallback ? JSON.stringify({ command: commandTitle }) : argumentsText
    const callDetail = argumentsText !== undefined
      ? { text: argumentsText, format: 'code' as const }
      : titleFallback ? { text: `$ ${commandTitle}`, format: 'code' as const } : previous?.callDetail
    const next: ToolActivity = {
      ...previous,
      ...(description === undefined ? {} : { summary: description.slice(0, 16_000) }),
      kind: 'tool', id, sessionId, turn, toolName, state,
      ...(images.length ? { images } : {}),
      ...(toolKey === undefined ? {} : { toolKey }),
      createdAt: previous?.createdAt ?? Date.now(),
      ...(callDetail === undefined ? {} : { callDetail }),
      ...(callArguments === undefined ? {} : { arguments: callArguments }),
      // Once recognized, the streamed input no longer belongs in the result pane.
      ...(kimiInput !== undefined ? { resultDetail: undefined }
        : output === undefined ? {} : { resultDetail: { text: output, format: 'code' } }),
    }
    if (existing >= 0) {
      const copy = messages.slice()
      copy[existing] = next
      return copy
    }
    return [...messages, next]
  }
  return messages
}

function upsertAcpQuestion(
  messages: ChatItem[],
  sessionId: string,
  params: Record<string, unknown>,
): ChatItem[] | undefined {
  const requestHandle = stringValue(params.requestHandle)
  if (requestHandle === undefined || !Array.isArray(params.questions) || params.questions.length === 0) return undefined
  const title = stringValue(params.title)
  const questions: AskUserQuestionItem[] = []
  for (const [idx, raw] of params.questions.entries()) {
    if (!isRecord(raw)) continue
    const prompt = stringValue(raw.prompt) ?? stringValue(raw.question)
    if (prompt === undefined) continue
    const id = stringValue(raw.id) ?? `q-${idx + 1}`
    const header = stringValue(raw.header) ?? title
    const options = Array.isArray(raw.options)
      ? raw.options.flatMap(opt => {
          if (!isRecord(opt)) return []
          const label = stringValue(opt.label) ?? stringValue(opt.id)
          if (label === undefined) return []
          const description = stringValue(opt.description)
          return [{ label, ...(description === undefined ? {} : { description }) }]
        })
      : undefined
    const multiSelect = raw.multiSelect === true || raw.allowMultiple === true
    questions.push({
      id,
      question: prompt,
      ...(header === undefined ? {} : { header }),
      ...(options && options.length > 0 ? { options } : {}),
      ...(multiSelect ? { multiSelect: true } : {}),
    })
  }
  if (questions.length === 0) return undefined
  const id = `cursor-question:${requestHandle}`
  const item: QuestionActivity = {
    kind: 'question',
    id,
    sessionId,
    turn: acpTurn(messages),
    frameRpcId: requestHandle,
    questionState: 'open',
    questions,
    createdAt: Date.now(),
  }
  const existing = messages.findIndex(entry => entry.id === id)
  if (existing >= 0) {
    const copy = messages.slice()
    copy[existing] = item
    return copy
  }
  return [...messages, item]
}

function normalizeAcpChatUsage(raw: unknown): ChatMessage['usage'] | undefined {
  if (!isRecord(raw)) return undefined
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined)
  const inputTokens = num(raw.inputTokens)
  const outputTokens = num(raw.outputTokens)
  const totalTokens = num(raw.totalTokens)
  const cacheReadTokens = num(raw.cacheReadTokens ?? raw.cachedReadTokens)
  const cacheWriteTokens = num(raw.cacheWriteTokens ?? raw.cachedWriteTokens)
  const reasoningTokens = num(raw.reasoningTokens ?? raw.thoughtTokens)
  if (inputTokens === undefined && outputTokens === undefined && totalTokens === undefined) return undefined
  return {
    inputTokens: inputTokens ?? 0,
    outputTokens: outputTokens ?? 0,
    ...(totalTokens !== undefined ? { totalTokens } : {}),
    ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
    ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
    ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
  }
}

export function normalizeAcpTodos(raw: unknown): Array<{ content: string; status: 'pending' | 'in_progress' | 'completed'; priority?: string }> | undefined {
  if (!Array.isArray(raw)) return undefined
  const items: Array<{ content: string; status: 'pending' | 'in_progress' | 'completed'; priority?: string }> = []
  for (const entry of raw) {
    if (!isRecord(entry)) continue
    const content = stringValue(entry.content) ?? stringValue(entry.title) ?? stringValue(entry.label)
    if (content === undefined) continue
    const rawStatus = stringValue(entry.status)
    const status = rawStatus === 'completed' || rawStatus === 'done'
      ? 'completed'
      : rawStatus === 'in_progress' || rawStatus === 'inProgress' || rawStatus === 'running'
        ? 'in_progress'
        : 'pending'
    const priority = stringValue(entry.priority)
    items.push({ content, status, ...(priority !== undefined ? { priority } : {}) })
  }
  return items
}

function upsertApproval(
  messages: ChatItem[],
  sessionId: string,
  params: Record<string, unknown>,
  method: string,
): ChatItem[] {
  const requestHandle = stringValue(params.requestHandle)
  if (requestHandle === undefined) return messages
  const id = `cursor-approval:${requestHandle}`
  const toolCall = isRecord(params.toolCall) ? params.toolCall : {}
  const rawInput = isRecord(toolCall.rawInput) ? toolCall.rawInput : {}
  const toolName = method === 'cursor/create_plan'
    ? (stringValue(params.name) ?? 'plan')
    : method === 'cursor/ask_question'
      ? (stringValue(params.title) ?? 'question')
      : (stringValue(params.toolName) ?? stringValue(toolCall.title) ?? 'permission')
  const autoReviewNotice = method === 'session/request_permission'
    ? extractAcpAutoReviewNotice(params, toolCall)
    : undefined
  const baseReason = method === 'cursor/create_plan'
    ? [stringValue(params.overview), stringValue(params.plan)].filter(Boolean).join('\n\n') || undefined
    : method === 'cursor/ask_question'
      ? summarizeQuestions(params)
      : (formatAcpApprovalDiff(toolCall) ?? boundedDetail(stringValue(params.reason) ?? stringValue(rawInput.message) ?? toolCall.rawInput))
  const reason = autoReviewNotice !== undefined
    ? (baseReason !== undefined ? `${autoReviewNotice}\n\n${baseReason}` : autoReviewNotice).slice(0, 16_000)
    : baseReason
  const item: ApprovalActivity = {
    kind: 'approval',
    id,
    sessionId,
    turn: acpTurn(messages),
    approvalId: requestHandle,
    toolName,
    ...(reason === undefined ? {} : { reason }),
    createdAt: Date.now(),
  }
  const existing = messages.findIndex(entry => entry.id === id)
  if (existing >= 0) {
    const copy = messages.slice()
    const previous = messages[existing]!
    copy[existing] = previous.kind === 'approval'
      ? { ...previous, ...item }
      : item
    return copy
  }
  return [...messages, item]
}

function inlineImages(blocks: Record<string, unknown>[]): ChatImage[] {
  return blocks.flatMap(block => {
    const uri = imageDataUri(block)
    return uri === undefined ? [] : [{ uri }]
  })
}

function appendAssistantDelta(
  messages: ChatItem[],
  sessionId: string,
  delta: string,
  thought: boolean,
  images: ChatImage[],
  acpMessageId?: string,
): ChatItem[] {
  const index = messages.findLastIndex(isStreamingAcpAssistant)
  if (index >= 0 && index === messages.length - 1) {
    const current = messages[index] as ChatMessage
    const nextMessageId = acpMessageId ?? current.acpMessageId
    const copy = messages.slice()
    copy[index] = thought
      ? {
          ...current,
          reasoning: (current.reasoning ?? '') + delta,
          streamingPhase: current.text ? 'text' : 'reasoning',
          ...(nextMessageId === undefined ? {} : { acpMessageId: nextMessageId }),
        }
      : {
          ...current,
          text: current.text + delta,
          streamingPhase: 'text',
          ...(images.length ? { images: [...(current.images ?? []), ...images] } : {}),
          ...(nextMessageId === undefined ? {} : { acpMessageId: nextMessageId }),
        }
    return copy
  }

  // Activity after a live message starts a new segment in the same turn.
  if (index >= 0) messages = finalizeAssistantLive(messages)
  return [...messages, {
    kind: 'message',
    id: `cursor-assistant:${createNativeRpcId()}`,
    sessionId,
    role: 'assistant',
    turn: acpTurn(messages),
    text: thought ? '' : delta,
    ...(acpMessageId === undefined ? {} : { acpMessageId }),
    ...(images.length ? { images } : {}),
    ...(thought ? { reasoning: delta } : {}),
    createdAt: Date.now(),
    streaming: true,
    streamingPhase: thought ? 'reasoning' : 'text',
  }]
}

export function finalizeAssistantLive(messages: ChatItem[]): ChatItem[] {
  let changed = false
  const next = messages.map(item => {
    if (item.kind !== 'message') return item
    const userEcho = item.id === 'cursor-user-live'
    if (!userEcho && !isStreamingAcpAssistant(item)) return item
    changed = true
    return {
      ...item,
      ...(userEcho ? { id: `cursor-user:${createNativeRpcId()}` } : {}),
      streaming: false,
      streamingPhase: undefined,
    }
  })
  return changed ? next : messages
}

function appendUserDelta(messages: ChatItem[], sessionId: string, text: string, id: string): ChatItem[] {
  const existing = messages.findIndex(item => item.kind === 'message' && item.id === id)
  if (existing >= 0) {
    const current = messages[existing] as ChatMessage
    const copy = messages.slice()
    copy[existing] = { ...current, text: `${current.text ?? ''}${text}` }
    return copy
  }
  return [...messages, {
    kind: 'message',
    id,
    sessionId,
    role: 'user',
    text,
    createdAt: Date.now(),
  }]
}

// Kimi streams a progressively complete Bash input as text before the result.
// Never interpret a final output, a partial fragment, or a second payload as input.
function kimiCommandInput(sessionId: string, previous: ToolActivity | undefined, update: Record<string, unknown>) {
  if (!sessionId.startsWith('kimi:') || previous?.toolKey !== 'bash' || previous.arguments !== undefined
    || update.status !== 'in_progress' || update.output !== undefined || update.rawOutput !== undefined
    || !Array.isArray(update.content) || update.content.length !== 1) return
  const block: unknown = update.content[0]
  if (!isRecord(block) || block.type !== 'content' || !isRecord(block.content) || block.content.type !== 'text') return
  const text = block.content.text
  if (typeof text !== 'string' || text.length > 16_000 || !text.trimEnd().endsWith('}')) return
  try {
    const input: unknown = JSON.parse(text)
    if (isRecord(input) && typeof input.command === 'string' && input.command.trim()) return input
  } catch { /* Incomplete streamed JSON. */ }
}

function boundedDetail(value: unknown): string | undefined {
  if (value === undefined) return undefined
  try {
    const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2)
    return text?.slice(0, 16_000)
  } catch { return undefined }
}

function formatDiffBlock(item: Record<string, unknown>): string | undefined {
  if (
    item.type !== 'diff'
    || typeof item.path !== 'string'
    || typeof item.newText !== 'string'
    || (item.oldText !== null && item.oldText !== undefined && typeof item.oldText !== 'string')
  ) {
    return undefined
  }
  return `File: ${item.path}\n--- before\n${item.oldText ?? ''}\n+++ after\n${item.newText}`
}

function formatAcpApprovalDiff(toolCall: Record<string, unknown>): string | undefined {
  if (!Array.isArray(toolCall.content)) return undefined
  const limit = 16_000
  let combined = ''
  for (const entry of toolCall.content) {
    if (!isRecord(entry)) continue
    const formatted = formatDiffBlock(entry)
    if (formatted === undefined) continue
    const piece = combined.length > 0 ? `\n\n${formatted}` : formatted
    const remaining = limit - combined.length
    if (remaining <= 0) break
    combined += piece.length > remaining ? piece.slice(0, remaining) : piece
    if (combined.length >= limit) break
  }
  return combined.length > 0 ? combined : undefined
}

function extractAcpAutoReviewNotice(params: Record<string, unknown>, toolCall: Record<string, unknown>): string | undefined {
  const paramsMeta = isRecord(params._meta) ? params._meta : undefined
  const toolMeta = isRecord(toolCall._meta) ? toolCall._meta : undefined
  const candidates: unknown[] = [
    isRecord(paramsMeta?.antigravity) ? paramsMeta.antigravity.autoReview : undefined,
    paramsMeta?.autoReview,
    isRecord(toolMeta?.antigravity) ? toolMeta.antigravity.autoReview : undefined,
    toolMeta?.autoReview,
  ]
  for (const candidate of candidates) {
    if (candidate === undefined || candidate === null || candidate === false) continue
    if (typeof candidate === 'string') {
      const trimmed = candidate.trim()
      if (trimmed.length > 0) return strings.bots.autoReviewStatus(trimmed).slice(0, 2_000)
      continue
    }
    if (candidate === true) {
      return strings.bots.autoReviewStatus('escalated')
    }
    if (isRecord(candidate)) {
      const status = trimmedStringValue(candidate.status) ?? trimmedStringValue(candidate.decision)
      const detail = trimmedStringValue(candidate.reason) ?? trimmedStringValue(candidate.trigger)
      if (status === undefined && detail === undefined) continue
      const header = status !== undefined ? strings.bots.autoReviewStatus(status) : undefined
      return [header, detail].filter((part): part is string => part !== undefined && part.length > 0).join(' · ').slice(0, 2_000)
    }
  }
  return undefined
}

function sanitizeAcpMessageId(value: unknown): string | undefined {
  const trimmed = trimmedStringValue(value)
  if (trimmed === undefined || trimmed.length > 256 || /[\r\n\0]/u.test(trimmed)) return undefined
  return trimmed
}

function trimmedStringValue(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

function decodeAcpToolOutput(update: Record<string, unknown>, hasImageBlocks: boolean): string | undefined {
  if (Array.isArray(update.content)) {
    const decoded = update.content.flatMap(item => {
      if (!isRecord(item)) return []
      if (item.type === 'content' && isRecord(item.content) && item.content.type === 'text' && typeof item.content.text === 'string') {
        return [item.content.text]
      }
      const diff = formatDiffBlock(item)
      if (diff !== undefined) return [diff]
      if (item.type === 'text' && typeof item.text === 'string') {
        return [item.text]
      }
      return []
    })
    if (decoded.length > 0) return decoded.join('\n\n').slice(0, 16_000)
    // A bare `{ type: 'terminal' }` reference is a live-terminal handle, not
    // result text; its JSON dump must never leak into the result detail. An
    // empty array keeps falling through to rawOutput/output like before.
    if (update.content.length > 0 && update.content.every(item => isRecord(item) && item.type === 'terminal')) return undefined
  }
  if (isRecord(update.rawOutput) && Array.isArray(update.rawOutput.content)) {
    const textParts = update.rawOutput.content
      .filter(item => isRecord(item) && item.type === 'text' && typeof item.text === 'string')
      .map(item => (item as { text: string }).text)
    if (textParts.length > 0) return textParts.join('\n\n').slice(0, 16_000)
  }
  if (hasImageBlocks) return typeof update.output === 'string' ? boundedDetail(update.output) : undefined
  if (update.rawOutput !== undefined) return boundedDetail(update.rawOutput)
  if (update.output !== undefined) return boundedDetail(update.output)
  if (Array.isArray(update.content) && update.content.length === 0) return undefined
  return boundedDetail(update.content)
}

function extractText(update: Record<string, unknown>): string | undefined {
  const content = update.content
  if (typeof content === 'string') return content
  if (isRecord(content) && typeof content.text === 'string') return content.text
  if (Array.isArray(content)) {
    const parts = content
      .map(part => (isRecord(part) && typeof part.text === 'string' ? part.text : undefined))
      .filter((part): part is string => part !== undefined)
    return parts.length === 0 ? undefined : parts.join('')
  }
  return typeof update.text === 'string' ? update.text : undefined
}

function summarizeQuestions(params: Record<string, unknown>): string | undefined {
  if (!Array.isArray(params.questions)) return undefined
  const lines = params.questions
    .map(question => (isRecord(question) ? stringValue(question.prompt) : undefined))
    .filter((line): line is string => line !== undefined)
  return lines.length === 0 ? undefined : lines.join('\n')
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}
