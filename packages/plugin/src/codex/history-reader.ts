import { desktopActivity, type DesktopActivity } from './desktop-activity.js'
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

// The native history RPC keeps its existing page budget. A private Go
// transcript can walk a longer cursor chain, but must recheck the connection
// for every page and discard tool/image bodies before retaining another page.
interface TextScan {
  check: () => void
  project: (item: Record<string, unknown>) => Record<string, unknown>
}

function nextPage(value: unknown, seen?: Set<string>) {
  const cursor = historyNextCursor(value)
  if (cursor !== undefined && seen) {
    if (seen.has(cursor)) throw new RpcError('CODEX_INVALID_RESPONSE', 'Codex history cursor did not advance.')
    seen.add(cursor)
  }
  return cursor
}

export class CodexHistoryReader {
  constructor(
    private readonly readKnownThread: (threadId: string) => Promise<KnownCodexThread>,
    private readonly callUpstream: (method: string, params: unknown, timeoutMs?: number) => Promise<unknown>,
    private readonly logger: SafeLogger,
  ) {}

  async revision(threadId: string) {
    const { thread } = await this.readKnownThread(threadId)
    // Polling needs the activity bit even when updatedAt has not ticked yet.
    // Do not project the rest of the native thread or its active flags.
    return { thread: { id: thread.id, cwd: thread.cwd, updatedAt: thread.updatedAt, archived: thread.archived,
      ...(isRecord(thread.status) && thread.status.type === 'active' ? { status: { type: 'active' } } : {}) } }
  }

  async probeDesktop(threadId: string, cwd: string, cursor: DesktopActivity, check: () => void) {
    const { thread } = await this.readKnownThread(threadId)
    check()
    if (thread.id !== threadId || thread.cwd !== cwd || thread.historyMode !== 'paginated' ||
      thread.archived === true || !isRecord(thread.status) || thread.status.type !== 'notLoaded') return
    return desktopActivity(this.callUpstream, check, threadId, cursor, cursor)
  }

  async readThreadForHistory(
    connectionId: string,
    threadId: string,
    onAuthorized?: () => void,
    projectTextItem?: TextScan['project'],
  ): Promise<Record<string, unknown>> {
    const { thread: metadata } = await this.readKnownThread(threadId)
    onAuthorized?.()
    const scan = onAuthorized && projectTextItem ? { check: onAuthorized, project: projectTextItem } : undefined
    try {
      return { ...metadata, turns: await this.readThreadTurns(connectionId, threadId, 'full', scan) }
    } catch (fullError) {
      if (!isHistoryFormatFallback(fullError)) throw fullError
      this.logHistoryFallback(connectionId, 'turns-full', fullError)
    }
    try {
      return { ...metadata, turns: await this.readThreadTurns(connectionId, threadId, 'summary', scan) }
    } catch (summaryError) {
      if (!isHistoryFormatFallback(summaryError)) throw summaryError
      this.logHistoryFallback(connectionId, 'turns-summary', summaryError)
    }
    try {
      scan?.check()
      const legacyResult = await this.callUpstream('thread/read', { threadId, includeTurns: true })
      scan?.check()
      const legacyThread = extractThread(legacyResult)
      if (legacyThread === undefined || legacyThread.id !== threadId || !Array.isArray(legacyThread.turns)) {
        throw new RpcError('CODEX_INVALID_RESPONSE', 'Codex App Server returned an invalid Thread history.')
      }
      if (scan && (metadata.cwd !== legacyThread.cwd || (metadata.archived === true) !== (legacyThread.archived === true))) {
        throw new RpcError('CODEX_THREAD_NOT_ALLOWED', 'Thread scope changed while reading history.')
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
    scan?: TextScan,
  ): Promise<Record<string, unknown>[]> {
    const turns: Record<string, unknown>[] = []
    const seen = scan ? new Set<string>() : undefined
    let cursor: string | undefined
    for (let page = 0; scan || page < MAX_CODEX_HISTORY_PAGES; page += 1) {
      scan?.check()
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
      scan?.check()
      if (!isRecord(result) || !Array.isArray(result.data)) {
        throw new RpcError('CODEX_INVALID_RESPONSE', 'Codex App Server returned an invalid Turn page.')
      }
      cursor = nextPage(result.nextCursor, seen)
      // Turn item pages are independent once the turn page is available. Fetch
      // them together to avoid making a long history wait for every prior turn;
      // Promise.all preserves the upstream turn order in the resulting array.
      // A Go scan has no item page cap. Stop siblings before starting a
      // compatibility fallback, even if the same peer is still connected.
      const stopped = new AbortController()
      const itemScan = scan && {
        project: scan.project,
        check() {
          stopped.signal.throwIfAborted()
          scan.check()
        },
      }
      const reads = result.data.map(async rawTurn => {
        if (!isRecord(rawTurn) || typeof rawTurn.id !== 'string' || rawTurn.id.length === 0
          || rawTurn.itemsView === 'full' && !Array.isArray(rawTurn.items)) {
          throw new RpcError('CODEX_INVALID_RESPONSE', 'Codex App Server returned an invalid history Turn.')
        }
        const inlineFull = rawTurn.itemsView === 'full'
          || rawTurn.itemsView === undefined && itemsView === 'full' && Array.isArray(rawTurn.items)
        const items = inlineFull ? rawTurn.items as unknown[] : await this.readThreadItems(threadId, rawTurn.id, itemScan)
        if (items.some(item => !isRecord(item))) {
          throw new RpcError('CODEX_INVALID_RESPONSE', 'Codex App Server returned an invalid history Item.')
        }
        return { ...rawTurn, items: inlineFull && scan ? items.map(item => scan.project(item as Record<string, unknown>)) : items }
      })
      const pageTurns = await Promise.all(reads).catch(async error => {
        if (scan) {
          stopped.abort(error)
          await Promise.allSettled(reads)
          scan.check()
        }
        throw error
      })
      scan?.check()
      turns.push(...pageTurns)
      if (cursor === undefined) return turns
    }
    throw new RpcError('PAYLOAD_TOO_LARGE', 'Codex history exceeds the Turn page limit.')
  }

  private async readThreadItems(threadId: string, turnId: string, scan?: TextScan): Promise<unknown[]> {
    const items: unknown[] = []
    const seen = scan ? new Set<string>() : undefined
    let cursor: string | undefined
    for (let page = 0; scan || page < MAX_CODEX_HISTORY_PAGES; page += 1) {
      scan?.check()
      const result = await this.callUpstream('thread/items/list', {
        threadId,
        turnId,
        limit: CODEX_HISTORY_PAGE_LIMIT,
        sortDirection: 'asc',
        ...(cursor === undefined ? {} : { cursor }),
      })
      scan?.check()
      if (!isRecord(result) || !Array.isArray(result.data)) {
        throw new RpcError('CODEX_INVALID_RESPONSE', 'Codex App Server returned an invalid Item page.')
      }
      for (const entry of result.data) {
        if (!isRecord(entry) || !isRecord(entry.item)) {
          throw new RpcError('CODEX_INVALID_RESPONSE', 'Codex App Server returned an invalid history Item.')
        }
        items.push(scan ? scan.project(entry.item) : entry.item)
      }
      cursor = nextPage(result.nextCursor, seen)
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
