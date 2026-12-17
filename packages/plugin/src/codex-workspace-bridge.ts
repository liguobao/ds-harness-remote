import { homedir } from 'node:os'
import { isAbsolute, parse as parsePath, sep as pathSeparator } from 'node:path'
import { parseCodexSessionId } from './codex/session-id.js'
import { WorkspaceBridge, WorkspaceBridgeState, type WorkspaceCwdResolver, type RemoteTerminalSpawner, pipeTerminalSpawner } from './workspace-bridge.js'
export * from './workspace-bridge.js'
export { WorkspaceBridgeState as CodexWorkspaceState }
export type CodexCwdResolver = WorkspaceCwdResolver

// Remote previews are read-only, independent of the thread's execution sandbox.
// Never turn the filesystem root into the default read scope for an authenticated peer.
function ordinaryUserFile(path: string): boolean {
  const parts = path.split(pathSeparator)
  if (parts.some(part => part.startsWith('.') || /^(?:Library|AppData|Keychains)$/iu.test(part))) return false
  const name = parts.at(-1) ?? ''
  return !/^(?:id_(?:rsa|dsa|ecdsa|ed25519)(?:_sk)?|credentials(?:\.json)?|auth\.json)$/iu.test(name)
    && !/\.(?:key|pem|p12|pfx|kdbx|keychain-db)$/iu.test(name)
}

/** CodeX supplies thread authority to the shared workspace implementation. */
export class CodexWorkspaceBridge extends WorkspaceBridge {
  constructor(resolveCwd: WorkspaceCwdResolver, terminalEnabled: () => boolean,
    state = new WorkspaceBridgeState(), spawnTerminal: RemoteTerminalSpawner = pipeTerminalSpawner(), canReadOutside?: (threadId: string) => boolean) {
    const home = homedir()
    const hasUserRoot = isAbsolute(home) && home !== parsePath(home).root
    super(resolveCwd, terminalEnabled, state, spawnTerminal, {
      parse: value => { const parsed = parseCodexSessionId(value); return parsed ? { sessionId: parsed.sessionId, nativeId: parsed.threadId } : undefined }, domain: 'CODEX', owns: value => typeof value === 'string' && value.startsWith('codex:'),
      externalReadRoot: home,
      allowExternalFile: ordinaryUserFile,
      canReadOutside: sessionId => {
        const parsed = parseCodexSessionId(sessionId)
        return hasUserRoot && parsed !== undefined && canReadOutside?.(parsed.threadId) === true
      },
    })
  }
  isCodeXScope(value: unknown): boolean { return this.isScope(value) }
}
