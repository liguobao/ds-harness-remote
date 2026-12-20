import type { SafeLogger } from '../logging.js'
import { RpcError } from '../safe-error.js'
import {
  errorCode,
  extractThread,
  historyNextCursor,
  isHistoryFormatFallback,
  isHistoryReadRecoverable,
  isRecord,
  isUnmaterializedThreadError,
  maskId,
} from './sanitizers.js'
import type { KnownCodexThread } from './workspace-authority.js'

const CODEX_HISTORY_PAGE_LIMIT = 25
const MAX_CODEX_HISTORY_PAGES = 64

export class CodexHistoryReader {
  constructor(
    private readonly readKnownThread: (threadId: string) => Promise<KnownCodexThread>,
    private readonly callUpstream: (method: string, params: unknown, timeoutMs?: number) => Promise<unknown>,
    private readonly logger: SafeLogger,
  ) {}

  async readThreadForHistory(
    connectionId: string,
    threadId: string,
    onAuthorized?: () => void,
  ): Promise<Record<string, unknown>> {
    const { thread: metadata } = await this.readKnownThread(threadId)
    onAuthorized?.()
    try {
      return { ...metadata, turns: await this.readThreadTurns(connectionId, threadId, 'full') }
    } catch (fullError) {
      if (!isHistoryFormatFallback(fullError)) throw fullError
      this.logHistoryFallback(connectionId, 'turns-full', fullError)
    }
    try {
      return { ...metadata, turns: await this.readThreadTurns(connectionId, threadId, 'summary') }
    } catch (summaryError) {
      if (!isHistoryFormatFallback(summaryError)) throw summaryError
      this.logHistoryFallback(connectionId, 'turns-summary', summaryError)
    }
    try {
      const legacyResult = await this.callUpstream('thread/read', { threadId, includeTurns: true })
      const legacyThread = extractThread(legacyResult)
      if (legacyThread === undefined || legacyThread.id !== threadId || !Array.isArray(legacyThread.turns)) {
        throw new RpcError('CODEX_INVALID_RESPONSE', 'Codex App Server returned an invalid Thread history.')
      }
      if (legacyThread.turns.some(turn => !isRecord(turn) || typeof turn.id !== 'string'
        || !Array.isArray(turn.items) || turn.items.some(item => !isRecord(item)))) {
        throw new RpcError('CODEX_INVALID_RESPONSE', 'Codex App Server returned invalid Thread history content.')
      }
      return legacyThread
    } catch (legacyError) {
      // Only a single legacy read happened here, so there is no earlier
      // baseline to protect: an unmaterialized Thread is empty history.
      if (isUnmaterializedThreadError(legacyError)) {
        this.logEmptyUnmaterializedHistory(connectionId, 'thread-read-full')
        return { ...metadata, turns: [] }
      }
      if (!isHistoryReadRecoverable(legacyError)) throw legacyError
      this.logHistoryFallback(connectionId, 'thread-read-full', legacyError)
      // A failed read is not an empty conversation. Let clients retry instead
      // of replacing a previously populated baseline with a successful blank.
      throw legacyError
    }
  }

  private async readThreadTurns(
    connectionId: string,
    threadId: string,
    itemsView: 'full' | 'summary',
  ): Promise<Record<string, unknown>[]> {
    const turns: Record<string, unknown>[] = []
    let cursor: string | undefined
    for (let page = 0; page < MAX_CODEX_HISTORY_PAGES; page += 1) {
      let result: unknown
      try {
        result = await this.callUpstream('thread/turns/list', {
          threadId,
          limit: CODEX_HISTORY_PAGE_LIMIT,
          sortDirection: 'asc',
          itemsView,
          ...(cursor === undefined ? {} : { cursor }),
        })
      } catch (error) {
        // A Thread created in this App Server process has no turns until its
        // first user message materializes it. Only an empty first page is that
        // state; a later failure must not replace turns already read.
        if (page === 0 && isUnmaterializedThreadError(error)) {
          this.logEmptyUnmaterializedHistory(connectionId, `turns-${itemsView}`)
          return []
        }
        throw error
      }
      if (!isRecord(result) || !Array.isArray(result.data)) {
        throw new RpcError('CODEX_INVALID_RESPONSE', 'Codex App Server returned an invalid Turn page.')
      }
      const pageResult = result
      // Turn item pages are independent once the turn page is available. Fetch
      // them together to avoid making a long history wait for every prior turn;
      // Promise.all preserves the upstream turn order in the resulting array.
      const pageTurns = await Promise.all(result.data.map(async rawTurn => {
        if (!isRecord(rawTurn) || typeof rawTurn.id !== 'string' || rawTurn.id.length === 0
          || rawTurn.itemsView === 'full' && !Array.isArray(rawTurn.items)) {
          throw new RpcError('CODEX_INVALID_RESPONSE', 'Codex App Server returned an invalid history Turn.')
        }
        const inlineFull = rawTurn.itemsView === 'full'
          || rawTurn.itemsView === undefined && itemsView === 'full' && Array.isArray(rawTurn.items)
        const items = inlineFull ? rawTurn.items as unknown[] : await this.readThreadItems(threadId, rawTurn.id)
        if (items.some(item => !isRecord(item))) {
          throw new RpcError('CODEX_INVALID_RESPONSE', 'Codex App Server returned an invalid history Item.')
        }
        return { ...rawTurn, items }
      }))
      turns.push(...pageTurns)
      cursor = historyNextCursor(pageResult.nextCursor)
      if (cursor === undefined) return turns
    }
    throw new RpcError('PAYLOAD_TOO_LARGE', 'Codex history exceeds the Turn page limit.')
  }

  private async readThreadItems(threadId: string, turnId: string): Promise<unknown[]> {
    const items: unknown[] = []
    let cursor: string | undefined
    for (let page = 0; page < MAX_CODEX_HISTORY_PAGES; page += 1) {
      const result = await this.callUpstream('thread/items/list', {
        threadId,
        turnId,
        limit: CODEX_HISTORY_PAGE_LIMIT,
        sortDirection: 'asc',
        ...(cursor === undefined ? {} : { cursor }),
      })
      if (!isRecord(result) || !Array.isArray(result.data)) {
        throw new RpcError('CODEX_INVALID_RESPONSE', 'Codex App Server returned an invalid Item page.')
      }
      for (const entry of result.data) {
        if (!isRecord(entry) || !isRecord(entry.item)) {
          throw new RpcError('CODEX_INVALID_RESPONSE', 'Codex App Server returned an invalid history Item.')
        }
        items.push(entry.item)
      }
      cursor = historyNextCursor(result.nextCursor)
      if (cursor === undefined) return items
    }
    // Summary inline Items cannot replace a failed full read: tool output and
    // message content may be omitted. Never publish a truncated baseline.
    throw new RpcError('PAYLOAD_TOO_LARGE', 'Codex history exceeds the Item page limit.')
  }

  private logHistoryFallback(connectionId: string, stage: string, error: unknown): void {
    this.logger.warn('Codex history read fallback', {
      connectionId: maskId(connectionId),
      stage,
      code: errorCode(error),
    })
  }

  private logEmptyUnmaterializedHistory(connectionId: string, stage: string): void {
    // Empty history is a normal state for a new Thread; keep this at debug so
    // the reason is still observable without warning noise on every open.
    this.logger.debug('Codex history projected as empty unmaterialized thread', {
      connectionId: maskId(connectionId),
      stage,
    })
  }
}

export function findProjectedImageAttachment(
  entries: Array<{ event: { data: unknown } }>,
  attachmentId: string,
): { attachment: Record<string, unknown>; data: string } | undefined {
  for (const entry of entries) {
    const found = findImageBlock(entry.event.data, attachmentId)
    if (found !== undefined) return found
  }
  return undefined
}

export function findImageBlock(
  value: unknown,
  attachmentId: string,
): { attachment: Record<string, unknown>; data: string } | undefined {
  if (Array.isArray(value)) {
    for (const child of value) {
      const found = findImageBlock(child, attachmentId)
      if (found !== undefined) return found
    }
    return undefined
  }
  if (!isRecord(value)) return undefined
  if (value.type === 'image' && isRecord(value.attachment)
    && value.attachment.attachmentId === attachmentId && typeof value.data === 'string') {
    return { attachment: value.attachment, data: value.data }
  }
  for (const child of Object.values(value)) {
    const found = findImageBlock(child, attachmentId)
    if (found !== undefined) return found
  }
  return undefined
}
