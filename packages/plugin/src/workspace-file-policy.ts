import { homedir } from 'node:os'
import { isAbsolute, parse as parsePath, relative, sep as pathSeparator } from 'node:path'

// Remote previews are read-only, independent of the thread's execution sandbox.
// Never turn the filesystem root into the default read scope for an authenticated peer.
export function ordinaryUserFile(path: string): boolean {
  const parts = path.split(pathSeparator)
  if (parts.some(part => part.startsWith('.') || /^(?:Library|AppData|Keychains)$/iu.test(part))) return false
  const name = parts.at(-1) ?? ''
  return !/^(?:id_(?:rsa|dsa|ecdsa|ed25519)(?:_sk)?|credentials(?:\.json)?|auth\.json)$/iu.test(name)
    && !/\.(?:key|pem|p12|pfx|kdbx|keychain-db)$/iu.test(name)
}

// The caller must authorize the session and check both the requested and canonical
// file against this root, including all symlink and private-storage guards.
export function userFileReadRoot(path: string, workspaceRoot: string, cwd = workspaceRoot): string | undefined {
  if (!isAbsolute(path) || path.includes('\0') || path.split(/[\\/]/u).includes('..')) return
  if (process.platform === 'win32' && !/^[a-z]:[/\\][^:]*$/iu.test(path)) return
  const outside = (root: string) => {
    const rel = relative(root, path)
    return rel === '..' || rel.startsWith(`..${pathSeparator}`) || isAbsolute(rel)
  }
  if (!outside(workspaceRoot) || !outside(cwd)) return
  // Sandbox artifacts use the same session and ordinary-file checks as Home reads.
  if (process.platform !== 'win32' && !outside('/mnt/data')) return '/mnt/data'
  const home = homedir()
  if (isAbsolute(home) && home !== parsePath(home).root) return home
}
