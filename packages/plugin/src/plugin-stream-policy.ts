import type { AGENT_SHARE_SCOPE } from '@ds-harness-remote/protocol'

const DEFAULT_AGENT_SHARE_ENDPOINT: typeof AGENT_SHARE_SCOPE = 'dsh-agent-share/sshDevice'

/** The only Agent Share stream enabled by default; future endpoints need approval. */
export function isAgentShareStream(packageName: unknown, key: unknown): boolean {
  return packageName === 'dsh-agent-share' && key === 'stream ' + DEFAULT_AGENT_SHARE_ENDPOINT
}
