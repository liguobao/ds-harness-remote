import { homedir } from 'node:os'
import { isAbsolute, parse as parsePath, posix, relative, sep as pathSeparator, win32 } from 'node:path'

const WSL_UNC_ROOT = /^\\\\(wsl\.localhost|wsl\$)\\([^\\]+)(?:\\(.*))?$/iu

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

/**
 * Translate a WSL distro POSIX file path into the Windows UNC path of the same
 * file, but only when it lies inside a WSL UNC workspace root. Remote runs in
 * the Windows host while its WSL sessions write local Markdown links in the
 * distro's spelling (`/home/me/project/a.png`): a Windows `path.resolve` would
 * read that as `C:\home\...` and reject an otherwise in-root file. The alias
 * keeps the root's share and distro; callers still run the canonical realpath
 * and symlink checks on the result.
 */
export function wslWorkspacePathAlias(path: string, workspaceRoot: string): string | undefined {
  if (!/^\/(?!\/)/u.test(path) || /[\\\u0000-\u001f\u007f]/u.test(path) || path.split('/').includes('..')) return undefined
  let root = win32.normalize(workspaceRoot)
  if (root.slice(0, 8).toUpperCase() === '\\\\?\\UNC\\') root = `\\\\${root.slice(8)}`
  const match = WSL_UNC_ROOT.exec(root)
  if (match === null) return undefined
  const rest = (match[3] ?? '').replace(/\\+$/u, '')
  const linuxRoot = rest === '' ? '/' : `/${rest.replace(/\\/gu, '/')}`
  const normalized = posix.normalize(path)
  if (linuxRoot !== '/' && normalized !== linuxRoot && !normalized.startsWith(`${linuxRoot}/`)) return undefined
  const rel = linuxRoot === '/' ? normalized : normalized.slice(linuxRoot.length)
  const prefix = `\\\\${match[1]}\\${match[2]}${rest === '' ? '' : `\\${rest}`}`
  return `${prefix}${rel.replace(/\//gu, '\\')}`
}
