import type { SafeLogger } from '../../logging.js'
import type { AcpSessionRetentionOptions, CursorAcpOptions, SpawnCursorAcp } from './cursor-process.js'
import { ClaudeAcpClient } from './claude-process.js'

/** Default executable on PATH; a Host may override it through `acp.backends`. */
export const COPILOT_ACP_COMMAND = 'copilot'
export const COPILOT_ACP_ARGS = ['--acp'] as const

export interface CopilotAcpOptions extends Pick<CursorAcpOptions, 'args' | 'cwd'>, AcpSessionRetentionOptions {
  /** Declare `clientCapabilities._meta["github.com/copilot"].interactive = true` for human-driven sessions. */
  interactive?: boolean
}

/**
 * Host-local GitHub Copilot CLI (`copilot --acp`).
 *
 * Copilot speaks standard Agent Client Protocol over stdio (`session/new`, `session/list`,
 * `session/load`, `session/close`, `session/prompt`, `session/cancel`, `session/set_mode`,
 * and `session/set_config_option` for model and reasoning effort). Authentication is managed
 * on the Host via `copilot login` or BYOK provider settings, so `initialize` succeeds even
 * before credentials are verified; auth state therefore remains `unknown` until a session
 * operation confirms credentials or surfaces an auth/provider failure.
 */
export class CopilotAcpClient extends ClaudeAcpClient {
  constructor(
    binary: string = COPILOT_ACP_COMMAND,
    logger?: SafeLogger,
    spawnAcp?: SpawnCursorAcp,
    options: CopilotAcpOptions = {},
  ) {
    const interactive = options.interactive !== false
    super(
      binary,
      logger,
      spawnAcp,
      {
        ...options,
        args: options.args ?? [...COPILOT_ACP_ARGS],
        deferAuthConfirmation: true,
        enforceSafeSessionDefaults: true,
        ...(interactive ? { clientCapabilitiesMeta: { 'github.com/copilot': { interactive: true } } } : {}),
      },
      'copilot',
    )
  }
}
