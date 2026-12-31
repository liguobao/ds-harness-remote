import { isSubagentSession } from '../../lib/session-kind'
import { applyCodexSubagentItem, codexChildSessions } from '../../services/codex-subagents'
import { hasVisibleMessageText } from '../../state/event-reducer'
import {
  chatSections,
  inboxQueuedItems,
  inboxRpcIds,
  mergeReplyReasoning,
  type ChatSection,
  type InboxQueuedItem,
} from '../../state/message-helpers'
import { isUiTool, placeUiArtifacts, projectUiArtifacts, type UiArtifact } from '../../state/ui-artifacts'
import type { ChatItem, ChatMessage, RemoteSession, ToolActivity } from '../../types'
import type { MarkdownNode } from '../../ui/markdown-helpers'
import { aggregateTurnUsageByTurn, sameUsage } from '../chat-process'
import {
  chunkTranscriptSections,
  isSectionLive,
  type DisplayChatSection,
  type ReferencedFileEntry,
} from './transcript-chunks'
import {
  EMPTY_UI_BY_SECTION,
  EMPTY_UI_IDS,
  stabilizeSectionArtifacts,
  stabilizeVisibleUiIds,
  type SectionArtifacts,
} from './use-session-ui-artifacts'

export interface TranscriptDerivationOptions {
  hostId: string | undefined
  sessionId: string | undefined
  backend: RemoteSession['backend'] | undefined
  parseBlocks: (text: string) => MarkdownNode[]
  extractFiles: (nodes: MarkdownNode[]) => ReferencedFileEntry[]
}

export interface TranscriptDerivationInput {
  session: RemoteSession | undefined
  sessions: readonly RemoteSession[]
  messages: ChatItem[]
}

export interface TranscriptDerivationResult {
  visibleMessages: ChatItem[]
  visibleSections: ChatSection[]
  chunkedSections: DisplayChatSection[]
  turnUsageByTurn: Map<string, NonNullable<ChatMessage['usage']>>
  uiBySection: ReadonlyMap<string, SectionArtifacts>
  visibleUiIds: ReadonlySet<string>
  queueItems: InboxQueuedItem[]
  childSessions: RemoteSession[]
}

interface UsageSample {
  turn: string | undefined
  usage: NonNullable<ChatMessage['usage']>
}

interface PrefixSnapshot {
  anchorMessages: readonly ChatItem[]
  /** Index of the last visible `user` message; `0` means no split prefix. */
  prefixEnd: number
  hasSubmittedWhileIdle: boolean
  hasQueuedMessage: boolean
  replyGroups: ReadonlySet<string>
  visibleMessages: ChatItem[]
  visibleSections: ChatSection[]
  chunkedSections: DisplayChatSection[]
  usageByTurn: Map<string, NonNullable<ChatMessage['usage']>>
  uiTools: ToolActivity[]
  uiBySection: ReadonlyMap<string, SectionArtifacts>
  visibleUiIds: ReadonlySet<string>
  uiTurns: ReadonlySet<string>
  pendingQueueCandidates: ChatMessage[]
  codexParentKey: string | undefined
  codexChildrenMap: Map<string, RemoteSession>
  codexChildrenArray: RemoteSession[]
}

const EMPTY_STRING_SET: ReadonlySet<string> = new Set()
const EMPTY_QUEUE: InboxQueuedItem[] = []

function concatArrays<T>(prefix: readonly T[], tail: readonly T[]): T[] {
  if (prefix.length === 0) return tail.slice()
  if (tail.length === 0) return prefix.slice()
  const out = new Array<T>(prefix.length + tail.length)
  for (let i = 0; i < prefix.length; i += 1) out[i] = prefix[i]!
  for (let i = 0; i < tail.length; i += 1) out[prefix.length + i] = tail[i]!
  return out
}

function samePrefixSlice(a: readonly ChatItem[], b: readonly ChatItem[], length: number): boolean {
  if (a === b) return true
  if (a.length < length || b.length < length) return false
  for (let i = 0; i < length; i += 1) {
    if (a[i] !== b[i]) return false
  }
  return true
}

function sameRefArray<T>(a: readonly T[], b: readonly T[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false
  }
  return true
}

function isVisibleItem(item: ChatItem, idleSubmissionIds: ReadonlySet<string>): boolean {
  return item.kind !== 'message' || (
    item.role !== 'system'
    && !item.context
    && !item.usageOnly
    && (item.sendState !== 'queued'
      || (item.requestRpcId !== undefined && idleSubmissionIds.has(item.requestRpcId)))
    && (
      hasVisibleMessageText(item.text)
      || hasVisibleMessageText(item.reasoning ?? '')
      || (item.images?.length ?? 0) > 0
      || (item.files?.length ?? 0) > 0
      || item.turnEnd !== undefined
    )
  )
}

function isVisibleUserItem(item: ChatItem, idleSubmissionIds: ReadonlySet<string>): item is ChatMessage {
  return item.kind === 'message' && item.role === 'user' && isVisibleItem(item, idleSubmissionIds)
}

function collectIdleSubmissionIds(items: readonly ChatItem[], start: number, running: boolean): Set<string> {
  const ids = new Set<string>()
  if (running) return ids
  for (let i = start; i < items.length; i += 1) {
    const item = items[i]!
    if (item.kind === 'message' && item.submittedWhileIdle && item.requestRpcId !== undefined) {
      ids.add(item.requestRpcId)
    }
  }
  return ids
}

function collectUsageSamples(items: readonly ChatItem[], start: number): UsageSample[] {
  const samples: UsageSample[] = []
  for (let i = start; i < items.length; i += 1) {
    const item = items[i]!
    if (item.kind === 'message' && item.role === 'assistant' && !item.context && item.usage !== undefined) {
      samples.push({ turn: item.turn ?? item.replyGroup, usage: item.usage })
    }
  }
  return samples
}

function sameUsageSamples(a: readonly UsageSample[], b: readonly UsageSample[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    if (a[i]!.turn !== b[i]!.turn || !sameUsage(a[i]!.usage, b[i]!.usage)) return false
  }
  return true
}

function collectUiTurns(artifacts: readonly UiArtifact[]): Set<string> {
  const turns = new Set<string>()
  for (const ui of artifacts) {
    if (ui.turn !== undefined) turns.add(ui.turn)
    if (ui.updatedTurn !== undefined) turns.add(ui.updatedTurn)
  }
  return turns
}

function codexParentScopeKey(session: RemoteSession | undefined): string | undefined {
  if (session?.backend !== 'codex') return undefined
  return `${session.sessionId}\0${session.parentSessionId ?? ''}\0${session.codexSubagent?.agentPath ?? '/root'}`
}

function buildQueueItems(
  inboxProjection: unknown,
  candidates: readonly ChatItem[],
  idleSubmissionIds: ReadonlySet<string>,
): InboxQueuedItem[] {
  const inboxItems = inboxProjection === undefined
    ? []
    : inboxQueuedItems(inboxProjection).filter(item => item.rpcId === undefined || !idleSubmissionIds.has(item.rpcId))
  const adopted = inboxRpcIds(inboxProjection)
  const pending: InboxQueuedItem[] = []
  for (const item of candidates) {
    if (
      item.kind === 'message' && item.role === 'user' && item.sendState === 'queued' && item.queuedAdopted !== true
      && (item.requestRpcId === undefined || (!idleSubmissionIds.has(item.requestRpcId) && !adopted.has(item.requestRpcId)))
    ) {
      pending.push({ preview: item.text })
    }
  }
  return inboxItems.length === 0 && pending.length === 0 ? EMPTY_QUEUE : [...inboxItems, ...pending]
}

/**
 * Incremental transcript derivation owned by one `(hostId, sessionId, backend)`
 * visit. Anchors the settled prefix before the last visible `user` message so
 * streaming deltas and active-turn tool updates only recompute the tail turn,
 * while verifying prefix referential equality directly without reducer coupling.
 */
export function createTranscriptDeriver(options: TranscriptDerivationOptions) {
  const { hostId, sessionId, backend, parseBlocks, extractFiles } = options
  const supportsUi = hostId !== undefined && sessionId !== undefined && (backend === undefined || backend === 'harness')
  const liveTurnKeys = new Set<string>()
  const chunkCache = new WeakMap<ChatSection, readonly DisplayChatSection[]>()

  let prefix: PrefixSnapshot | undefined
  let prevFullVisibleSections: ChatSection[] = []
  let prevTailVisibleSections: ChatSection[] = []
  let prevRunning: boolean | undefined
  let prevUsageSamples: UsageSample[] | undefined
  let prevTurnUsage = new Map<string, NonNullable<ChatMessage['usage']>>()
  let prevTailUsageSamples: UsageSample[] = []
  let prevUiTools: ToolActivity[] = []
  let prevRawArtifacts: UiArtifact[] = []
  let prevUiBySection: ReadonlyMap<string, SectionArtifacts> = EMPTY_UI_BY_SECTION
  let prevVisibleUiIds: ReadonlySet<string> = EMPTY_UI_IDS
  let prevTailCodexTools: ToolActivity[] = []
  let prevCodexChildren: RemoteSession[] = []
  let prevResult: TranscriptDerivationResult | undefined
  let prevInputMessages: readonly ChatItem[] | undefined
  let prevInboxProjection: unknown
  let prevSessions: readonly RemoteSession[] | undefined
  let prevCodexParentKey: string | undefined

  function markLiveSections(sections: readonly ChatSection[], running: boolean) {
    for (let i = 0; i < sections.length; i += 1) {
      const section = sections[i]!
      if (isSectionLive(section, i === sections.length - 1, running)) liveTurnKeys.add(section.key)
    }
  }

  function placeAndStabilizeUi(
    allUiTools: ToolActivity[],
    sections: readonly ChatSection[],
  ): { uiBySection: ReadonlyMap<string, SectionArtifacts>; visibleUiIds: ReadonlySet<string> } {
    if (!supportsUi || hostId === undefined || sessionId === undefined) {
      prevUiBySection = EMPTY_UI_BY_SECTION
      prevVisibleUiIds = EMPTY_UI_IDS
      return { uiBySection: EMPTY_UI_BY_SECTION, visibleUiIds: EMPTY_UI_IDS }
    }
    if (!sameRefArray(allUiTools, prevUiTools)) {
      prevUiTools = allUiTools
      prevRawArtifacts = projectUiArtifacts(allUiTools, hostId, sessionId)
    }
    prevUiBySection = stabilizeSectionArtifacts(placeUiArtifacts(prevRawArtifacts, sections), prevUiBySection)
    prevVisibleUiIds = stabilizeVisibleUiIds(prevUiBySection, prevVisibleUiIds)
    return { uiBySection: prevUiBySection, visibleUiIds: prevVisibleUiIds }
  }

  function fullRecompute(input: TranscriptDerivationInput): TranscriptDerivationResult {
    const { session, sessions, messages } = input
    const running = session?.running === true
    const idleSubmissionIds = collectIdleSubmissionIds(messages, 0, running)
    const processed = backend === 'codex' ? mergeReplyReasoning(messages) : messages
    const visibleMessages = processed.filter(item => isVisibleItem(item, idleSubmissionIds))

    let split = 0
    for (let i = messages.length - 1; i > 0; i -= 1) {
      if (isVisibleUserItem(messages[i]!, idleSubmissionIds)) { split = i; break }
    }

    const visibleSections = chatSections(visibleMessages, prevFullVisibleSections)
    markLiveSections(visibleSections, running)
    const chunkedSections = chunkTranscriptSections(visibleSections, {
      backend, parseBlocks, extractFiles, liveTurnKeys, isSessionRunning: running, cache: chunkCache,
    })

    const usageSamples = collectUsageSamples(messages, 0)
    if (prevUsageSamples === undefined || !sameUsageSamples(usageSamples, prevUsageSamples)) {
      prevUsageSamples = usageSamples
      prevTurnUsage = aggregateTurnUsageByTurn(messages)
    }

    const allUiTools = supportsUi && sessionId !== undefined
      ? messages.filter((item): item is ToolActivity => isUiTool(item, sessionId))
      : []
    const { uiBySection, visibleUiIds } = placeAndStabilizeUi(allUiTools, visibleSections)

    const inboxProjection = (session?.projections?.values as Record<string, unknown> | undefined)?.inbox
    const queueItems = buildQueueItems(inboxProjection, messages, idleSubmissionIds)
    const codexParent = backend === 'codex' ? session : undefined
    const childSessions = codexParent !== undefined
      ? (prevCodexChildren = codexChildSessions(codexParent, messages))
      : sessions.filter(item => isSubagentSession(item) && item.parentSessionId === session?.sessionId)

    prefix = undefined
    prevTailVisibleSections = []
    prevTailUsageSamples = []
    prevTailCodexTools = []

    if (split > 0) {
      const boundaryUser = messages[split]!
      const prefixVisibleCount = visibleMessages.lastIndexOf(boundaryUser)
      let prefixSectionCount = -1
      for (let i = visibleSections.length - 1; i >= 0; i -= 1) {
        const s = visibleSections[i]!
        if (s.kind === 'item' && s.item === boundaryUser) { prefixSectionCount = i; break }
      }
      let prefixChunkCount = -1
      for (let i = chunkedSections.length - 1; i >= 0; i -= 1) {
        const s = chunkedSections[i]!
        if (s.kind === 'item' && s.item === boundaryUser) { prefixChunkCount = i; break }
      }

      if (prefixVisibleCount >= 0 && prefixSectionCount >= 0 && prefixChunkCount >= 0) {
        let hasSubmittedWhileIdle = false
        let hasQueuedMessage = false
        const replyGroups = new Set<string>()
        const pendingQueueCandidates: ChatMessage[] = []
        const prefixUiTools: ToolActivity[] = []
        const prefixCodexChildrenMap = new Map<string, RemoteSession>()
        const codexParentPath = codexParent?.codexSubagent?.agentPath ?? '/root'
        const prefixUsageRaw: ChatItem[] = []

        for (let i = 0; i < split; i += 1) {
          const item = messages[i]!
          if (item.kind === 'message') {
            if (item.submittedWhileIdle && item.requestRpcId !== undefined) hasSubmittedWhileIdle = true
            if (item.sendState === 'queued') {
              hasQueuedMessage = true
              if (item.role === 'user' && item.queuedAdopted !== true) pendingQueueCandidates.push(item)
            }
            if (backend === 'codex' && item.role === 'assistant' && item.replyGroup !== undefined) replyGroups.add(item.replyGroup)
            if (item.role === 'assistant' && !item.context && item.usage !== undefined) prefixUsageRaw.push(item)
          } else if (supportsUi && sessionId !== undefined && isUiTool(item, sessionId)) {
            prefixUiTools.push(item)
          }
          if (codexParent !== undefined) applyCodexSubagentItem(codexParent, codexParentPath, item, prefixCodexChildrenMap)
        }

        const prefixVisibleSections = visibleSections.slice(0, prefixSectionCount)
        const tailVisibleSections = visibleSections.slice(prefixSectionCount)
        const tailUsageSamples = collectUsageSamples(messages, split)

        let prefixUiBySection: ReadonlyMap<string, SectionArtifacts> = EMPTY_UI_BY_SECTION
        let prefixVisibleUiIds: ReadonlySet<string> = EMPTY_UI_IDS
        let prefixUiTurns: ReadonlySet<string> = EMPTY_STRING_SET
        if (supportsUi && hostId !== undefined && sessionId !== undefined) {
          if (prefixUiTools.length === allUiTools.length) {
            prefixUiTurns = collectUiTurns(prevRawArtifacts)
            const tailTouchesPrefixUiTurn = prefixUiTurns.size > 0
              && tailVisibleSections.some(s => s.kind === 'process' && prefixUiTurns.has(s.turn))
            prefixUiBySection = tailTouchesPrefixUiTurn ? placeUiArtifacts(prevRawArtifacts, prefixVisibleSections) : uiBySection
            prefixVisibleUiIds = tailTouchesPrefixUiTurn ? stabilizeVisibleUiIds(prefixUiBySection, EMPTY_UI_IDS) : visibleUiIds
          } else if (prefixUiTools.length > 0) {
            const prefixArtifacts = projectUiArtifacts(prefixUiTools, hostId, sessionId)
            prefixUiTurns = collectUiTurns(prefixArtifacts)
            prefixUiBySection = placeUiArtifacts(prefixArtifacts, prefixVisibleSections)
            prefixVisibleUiIds = stabilizeVisibleUiIds(prefixUiBySection, EMPTY_UI_IDS)
          }
        }

        const tailCodexTools = codexParent === undefined
          ? []
          : messages.slice(split).filter((item): item is ToolActivity => item.kind === 'tool' && item.toolKey === 'codex.subagent')

        prefix = {
          anchorMessages: messages,
          prefixEnd: split,
          hasSubmittedWhileIdle,
          hasQueuedMessage,
          replyGroups,
          visibleMessages: visibleMessages.slice(0, prefixVisibleCount),
          visibleSections: prefixVisibleSections,
          chunkedSections: chunkedSections.slice(0, prefixChunkCount),
          usageByTurn: tailUsageSamples.length === 0 ? prevTurnUsage : aggregateTurnUsageByTurn(prefixUsageRaw),
          uiTools: prefixUiTools,
          uiBySection: prefixUiBySection,
          visibleUiIds: prefixVisibleUiIds,
          uiTurns: prefixUiTurns,
          pendingQueueCandidates,
          codexParentKey: codexParentScopeKey(codexParent),
          codexChildrenMap: prefixCodexChildrenMap,
          codexChildrenArray: tailCodexTools.length === 0 ? childSessions : [...prefixCodexChildrenMap.values()],
        }
        prevTailVisibleSections = tailVisibleSections
        prevTailUsageSamples = tailUsageSamples
        prevTailCodexTools = tailCodexTools
      }
    }

    prevFullVisibleSections = visibleSections
    prevRunning = running
    prevInputMessages = messages
    prevInboxProjection = inboxProjection
    prevSessions = sessions
    prevCodexParentKey = codexParentScopeKey(codexParent)
    prevResult = {
      visibleMessages, visibleSections, chunkedSections, turnUsageByTurn: prevTurnUsage,
      uiBySection, visibleUiIds, queueItems, childSessions,
    }
    return prevResult
  }

  function tryIncremental(input: TranscriptDerivationInput): TranscriptDerivationResult | undefined {
    const snap = prefix
    if (snap === undefined || snap.prefixEnd <= 0) return undefined
    const { session, sessions, messages } = input
    if (messages.length <= snap.prefixEnd || !samePrefixSlice(snap.anchorMessages, messages, snap.prefixEnd)) {
      return undefined
    }

    const running = session?.running === true
    if (snap.hasSubmittedWhileIdle && (!running || running !== prevRunning)) return undefined

    const codexParent = backend === 'codex' ? session : undefined
    const parentKey = codexParentScopeKey(codexParent)
    if (codexParent !== undefined && parentKey !== snap.codexParentKey) return undefined

    const idleSubmissionIds = collectIdleSubmissionIds(messages, snap.prefixEnd, running)
    if (idleSubmissionIds.size > 0 && snap.hasQueuedMessage) return undefined

    if (!isVisibleUserItem(messages[snap.prefixEnd]!, idleSubmissionIds)) return undefined
    for (let i = snap.prefixEnd + 1; i < messages.length; i += 1) {
      if (isVisibleUserItem(messages[i]!, idleSubmissionIds)) return undefined
    }

    const tail = messages.slice(snap.prefixEnd)
    if (backend === 'codex' && snap.replyGroups.size > 0) {
      for (const item of tail) {
        if (item.kind === 'message' && item.role === 'assistant'
          && item.replyGroup !== undefined && snap.replyGroups.has(item.replyGroup)) {
          return undefined
        }
      }
    }

    const tailVisible = (backend === 'codex' ? mergeReplyReasoning(tail) : tail)
      .filter(item => isVisibleItem(item, idleSubmissionIds))
    const visibleMessages = concatArrays(snap.visibleMessages, tailVisible)

    const tailVisibleSections = chatSections(tailVisible, prevTailVisibleSections)
    markLiveSections(tailVisibleSections, running)
    const tailChunkedSections = chunkTranscriptSections(tailVisibleSections, {
      backend, parseBlocks, extractFiles, liveTurnKeys, isSessionRunning: running, cache: chunkCache,
    })
    const visibleSections = concatArrays(snap.visibleSections, tailVisibleSections)
    const chunkedSections = concatArrays(snap.chunkedSections, tailChunkedSections)

    const tailUsageSamples = collectUsageSamples(tail, 0)
    if (!sameUsageSamples(tailUsageSamples, prevTailUsageSamples)) {
      prevTailUsageSamples = tailUsageSamples
      if (tailUsageSamples.length === 0) {
        prevTurnUsage = snap.usageByTurn
      } else if (tailUsageSamples.some(s => s.turn !== undefined && snap.usageByTurn.has(s.turn))) {
        prevTurnUsage = aggregateTurnUsageByTurn(messages)
      } else {
        const merged = new Map(snap.usageByTurn)
        for (const [turn, usage] of aggregateTurnUsageByTurn(tail)) merged.set(turn, usage)
        prevTurnUsage = merged
      }
      prevUsageSamples = undefined
    }

    const tailUiTools = supportsUi && sessionId !== undefined
      ? tail.filter((item): item is ToolActivity => isUiTool(item, sessionId))
      : []
    const touchesPrefixUiTurn = snap.uiTurns.size > 0
      && tailVisibleSections.some(s => s.kind === 'process' && snap.uiTurns.has(s.turn))
    const { uiBySection, visibleUiIds } = tailUiTools.length === 0 && !touchesPrefixUiTurn
      ? { uiBySection: (prevUiBySection = snap.uiBySection), visibleUiIds: (prevVisibleUiIds = snap.visibleUiIds) }
      : placeAndStabilizeUi(concatArrays(snap.uiTools, tailUiTools), visibleSections)

    const inboxProjection = (session?.projections?.values as Record<string, unknown> | undefined)?.inbox
    const queueItems = buildQueueItems(
      inboxProjection,
      snap.pendingQueueCandidates.length === 0 ? tail : concatArrays(snap.pendingQueueCandidates, tail),
      idleSubmissionIds,
    )

    let childSessions: RemoteSession[]
    if (codexParent !== undefined) {
      const tailCodexTools = tail.filter((item): item is ToolActivity => item.kind === 'tool' && item.toolKey === 'codex.subagent')
      if (tailCodexTools.length === 0) {
        prevTailCodexTools = tailCodexTools
        childSessions = prevCodexChildren = snap.codexChildrenArray
      } else if (sameRefArray(tailCodexTools, prevTailCodexTools)) {
        childSessions = prevCodexChildren
      } else {
        const merged = new Map(snap.codexChildrenMap)
        const parentPath = codexParent.codexSubagent?.agentPath ?? '/root'
        for (const item of tailCodexTools) applyCodexSubagentItem(codexParent, parentPath, item, merged)
        prevTailCodexTools = tailCodexTools
        childSessions = prevCodexChildren = [...merged.values()]
      }
    } else {
      childSessions = sessions.filter(item => isSubagentSession(item) && item.parentSessionId === session?.sessionId)
    }

    snap.anchorMessages = messages
    prevTailVisibleSections = tailVisibleSections
    prevFullVisibleSections = visibleSections
    prevRunning = running
    prevInputMessages = messages
    prevInboxProjection = inboxProjection
    prevSessions = sessions
    prevCodexParentKey = parentKey
    prevResult = {
      visibleMessages, visibleSections, chunkedSections, turnUsageByTurn: prevTurnUsage,
      uiBySection, visibleUiIds, queueItems, childSessions,
    }
    return prevResult
  }

  return (input: TranscriptDerivationInput): TranscriptDerivationResult => {
    const running = input.session?.running === true
    const inboxProjection = (input.session?.projections?.values as Record<string, unknown> | undefined)?.inbox
    const codexParentKey = codexParentScopeKey(backend === 'codex' ? input.session : undefined)
    if (
      prevResult !== undefined
      && input.messages === prevInputMessages
      && running === prevRunning
      && inboxProjection === prevInboxProjection
      && (backend === 'codex' ? codexParentKey === prevCodexParentKey : input.sessions === prevSessions)
    ) {
      return prevResult
    }
    return tryIncremental(input) ?? fullRecompute(input)
  }
}
