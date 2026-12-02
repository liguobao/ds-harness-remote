import type { AgentAcpClient } from '@dsh-remote/client-core'
import { strings as zhCN } from '../locales/i18n'
import type { ChatItem, RemoteSession } from '../types'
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
