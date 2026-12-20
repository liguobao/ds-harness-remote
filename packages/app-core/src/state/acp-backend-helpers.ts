import type { AgentAcpClient } from '@ds-harness-remote/client-core'
import { strings as zhCN } from '../locales/i18n'
import type { RemoteSession } from '../types'
import type { SessionAccess } from './session-runtime'

type AcpConnection = SessionAccess['runtime']['connection']

const LEGACY_HAS_METHOD: Readonly<Record<string, keyof AcpConnection>> = {
  cursor: 'hasCursor',
  antigravity: 'hasAntigravity',
  pi: 'hasPi',
  opencode: 'hasOpencode',
  claude: 'hasClaude',
  hermes: 'hasHermes',
  kimi: 'hasKimi',
  copilot: 'hasCopilot',
}

const LEGACY_REQUIRE_METHOD: Readonly<Record<string, keyof AcpConnection>> = {
  cursor: 'requireCursor',
  antigravity: 'requireAntigravity',
  pi: 'requirePi',
  opencode: 'requireOpencode',
  claude: 'requireClaude',
  hermes: 'requireHermes',
  kimi: 'requireKimi',
  copilot: 'requireCopilot',
}

const UNAVAILABLE_MESSAGES: Readonly<Record<string, string>> = {
  claude: zhCN.runtime.claudeUnavailable,
  hermes: zhCN.runtime.hermesUnavailable,
  kimi: zhCN.runtime.kimiUnavailable,
  copilot: zhCN.runtime.copilotUnavailable,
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
