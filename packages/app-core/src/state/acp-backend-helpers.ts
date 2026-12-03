import type { AgentAcpClient } from '@dsh-remote/client-core'
import { strings as zhCN } from '../locales/i18n'
import type { ChatItem, RemoteSession } from '../types'
import { prependHistory, reuseUnchangedChatItems } from './message-helpers'
import type { SessionAccess } from './session-runtime'

export const ACP_PAGE_SIZE = 60
export const acpOlderHistory = new Map<string, ChatItem[]>()

export function resolveAcpHistoryPage(
  sessionId: string,
  merged: ChatItem[],
  details: { hasMore?: boolean; oldestSeq?: number },
): { tail: ChatItem[]; historyHasMore: boolean; oldestLoadedSeq?: number } {
  if (details.hasMore !== undefined) {
    acpOlderHistory.delete(sessionId)
    const hasMore = details.hasMore === true && details.oldestSeq !== undefined
    return {
      tail: merged,
      historyHasMore: hasMore,
      ...(hasMore ? { oldestLoadedSeq: details.oldestSeq } : {}),
    }
  }
  return storeAcpPagedMessages(sessionId, merged)
}

function firstNativeSeq(items: readonly ChatItem[]): number | undefined {
  let oldest: number | undefined
  for (const item of items) {
    if (item.nativeSeq !== undefined && Number.isSafeInteger(item.nativeSeq)) {
      oldest = oldest === undefined ? item.nativeSeq : Math.min(oldest, item.nativeSeq)
    }
  }
  return oldest
}

export function reconcileAcpTailPage(
  sessionId: string,
  existing: ChatItem[],
  tailMerged: ChatItem[],
  details: { hasMore?: boolean; oldestSeq?: number },
  currentPagination: { historyHasMore: boolean; oldestLoadedSeq?: number },
): {
  messages: ChatItem[]
  snapshotTail: ChatItem[]
  historyHasMore: boolean
  oldestLoadedSeq?: number
} {
  if (details.hasMore !== undefined) {
    const paged = resolveAcpHistoryPage(sessionId, tailMerged, details)
    const tailStartSeq = details.oldestSeq ?? firstNativeSeq(paged.tail)
    if (tailStartSeq !== undefined) {
      const olderLoaded = existing.filter(item => item.nativeSeq !== undefined && item.nativeSeq < tailStartSeq)
      if (olderLoaded.length > 0) {
        const combined = prependHistory(olderLoaded, paged.tail)
        const hasEarlierBoundary = currentPagination.oldestLoadedSeq !== undefined
          && currentPagination.oldestLoadedSeq < tailStartSeq
        const allOlderLoaded = !currentPagination.historyHasMore && currentPagination.oldestLoadedSeq === undefined
        const historyHasMore = allOlderLoaded
          ? false
          : hasEarlierBoundary
            ? currentPagination.historyHasMore
            : paged.historyHasMore
        const oldestLoadedSeq = !historyHasMore
          ? undefined
          : hasEarlierBoundary
            ? currentPagination.oldestLoadedSeq
            : firstNativeSeq(olderLoaded)
        return {
          messages: reuseUnchangedChatItems(existing, combined),
          snapshotTail: paged.tail,
          historyHasMore,
          ...(oldestLoadedSeq !== undefined ? { oldestLoadedSeq } : {}),
        }
      }
    }
    return {
      messages: reuseUnchangedChatItems(existing, paged.tail),
      snapshotTail: paged.tail,
      historyHasMore: paged.historyHasMore,
      ...(paged.oldestLoadedSeq !== undefined ? { oldestLoadedSeq: paged.oldestLoadedSeq } : {}),
    }
  }

  if (existing.length > ACP_PAGE_SIZE) {
    const retainCount = Math.max(ACP_PAGE_SIZE, existing.length)
    const splitAt = Math.max(0, tailMerged.length - retainCount)
    const older = tailMerged.slice(0, splitAt)
    const visible = tailMerged.slice(splitAt)
    if (older.length > 0) acpOlderHistory.set(sessionId, older)
    else acpOlderHistory.delete(sessionId)
    const snapshotTail = tailMerged.slice(Math.max(0, tailMerged.length - ACP_PAGE_SIZE))
    return {
      messages: reuseUnchangedChatItems(existing, visible),
      snapshotTail,
      historyHasMore: older.length > 0,
      ...(older.length > 0 ? { oldestLoadedSeq: older.length } : {}),
    }
  }

  const paged = resolveAcpHistoryPage(sessionId, tailMerged, details)
  return {
    messages: reuseUnchangedChatItems(existing, paged.tail),
    snapshotTail: paged.tail,
    historyHasMore: paged.historyHasMore,
    ...(paged.oldestLoadedSeq !== undefined ? { oldestLoadedSeq: paged.oldestLoadedSeq } : {}),
  }
}

export function storeAcpPagedMessages(
  sessionId: string,
  merged: ChatItem[],
): { tail: ChatItem[]; historyHasMore: boolean; oldestLoadedSeq?: number } {
  const splitAt = Math.max(0, merged.length - ACP_PAGE_SIZE)
  const older = merged.slice(0, splitAt)
  const tail = merged.slice(splitAt)
  if (older.length > 0) acpOlderHistory.set(sessionId, older)
  else acpOlderHistory.delete(sessionId)
  return {
    tail,
    historyHasMore: older.length > 0,
    oldestLoadedSeq: older.length > 0 ? older.length : undefined,
  }
}

type AcpConnection = SessionAccess['runtime']['connection']

const LEGACY_HAS_METHOD: Readonly<Record<string, keyof AcpConnection>> = {
  cursor: 'hasCursor',
  antigravity: 'hasAntigravity',
  pi: 'hasPi',
  opencode: 'hasOpencode',
  claude: 'hasClaude',
  hermes: 'hasHermes',
  kimi: 'hasKimi',
}

const LEGACY_REQUIRE_METHOD: Readonly<Record<string, keyof AcpConnection>> = {
  cursor: 'requireCursor',
  antigravity: 'requireAntigravity',
  pi: 'requirePi',
  opencode: 'requireOpencode',
  claude: 'requireClaude',
  hermes: 'requireHermes',
  kimi: 'requireKimi',
}

const UNAVAILABLE_MESSAGES: Readonly<Record<string, string>> = {
  claude: zhCN.runtime.claudeUnavailable,
  hermes: zhCN.runtime.hermesUnavailable,
  kimi: zhCN.runtime.kimiUnavailable,
  opencode: zhCN.runtime.opencodeUnavailable,
  pi: zhCN.runtime.piUnavailable,
  antigravity: zhCN.runtime.antigravityUnavailable,
  cursor: zhCN.runtime.cursorUnavailable,
}

/** Check whether the active Host connection advertises support for an ACP backend. */
export function hasAcpBackendFor(connection: AcpConnection, backend: string): boolean {
  const key = Object.hasOwn(LEGACY_HAS_METHOD, backend) ? LEGACY_HAS_METHOD[backend] : undefined
  const legacy = key ? connection[key] : undefined
  if (typeof legacy === 'function') return (legacy as () => boolean).call(connection)
  return connection.hasAcpBackend(backend)
}

/** Resolve the authenticated Host ACP client instance for a managed ACP backend. */
export function acpClientForBackend(connection: AcpConnection, backend: string): AgentAcpClient {
  const key = Object.hasOwn(LEGACY_REQUIRE_METHOD, backend) ? LEGACY_REQUIRE_METHOD[backend] : undefined
  const legacy = key ? connection[key] : undefined
  if (typeof legacy === 'function') return (legacy as () => AgentAcpClient).call(connection)
  return connection.requireAcpBackend(backend)
}

/** Localized fallback error text when an ACP backend stream or prompt fails without details. */
export function acpUnavailableMessage(backend?: RemoteSession['backend']): string {
  return (backend !== undefined && Object.hasOwn(UNAVAILABLE_MESSAGES, backend) ? UNAVAILABLE_MESSAGES[backend] : undefined) ?? zhCN.runtime.cursorUnavailable
}
