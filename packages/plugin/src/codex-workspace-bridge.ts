import { parseCodexSessionId } from './codex/session-id.js'
import { WorkspaceBridge, WorkspaceBridgeState, type WorkspaceCwdResolver, type RemoteTerminalSpawner, pipeTerminalSpawner } from './workspace-bridge.js'
export * from './workspace-bridge.js'
export { WorkspaceBridgeState as CodexWorkspaceState }
export type CodexCwdResolver = WorkspaceCwdResolver

/** Resolve the active Host default, not just the presence of a built-in option. */
export function codexExternalReadEnabled(service: unknown): boolean {
  const presets = service as { defaultPreset?: string; resolve?(name: string): { sandbox?: string } } | undefined
  try {
    const name = presets?.defaultPreset
    return typeof name === 'string' && name.length > 0 && presets?.resolve?.(name)?.sandbox === 'danger-full-access'
  } catch {
    return false
  }
}

/** CodeX supplies thread authority to the shared workspace implementation. */
export class CodexWorkspaceBridge extends WorkspaceBridge {
  constructor(resolveCwd: WorkspaceCwdResolver, terminalEnabled: () => boolean,
    state = new WorkspaceBridgeState(), spawnTerminal: RemoteTerminalSpawner = pipeTerminalSpawner(), canReadOutside?: (threadId: string) => boolean) {
    super(resolveCwd, terminalEnabled, state, spawnTerminal, {
      parse: value => { const parsed = parseCodexSessionId(value); return parsed ? { sessionId: parsed.sessionId, nativeId: parsed.threadId } : undefined }, domain: 'CODEX', owns: value => typeof value === 'string' && value.startsWith('codex:'),
      canReadOutside: sessionId => {
        const parsed = parseCodexSessionId(sessionId)
        return parsed !== undefined && canReadOutside?.(parsed.threadId) === true
      },
    })
  }
  isCodeXScope(value: unknown): boolean { return this.isScope(value) }
}
