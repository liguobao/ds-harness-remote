import { homedir } from 'node:os'
import { isAbsolute, parse as parsePath, posix, relative, sep as pathSeparator, win32 } from 'node:path'

const WSL_UNC_ROOT = /^\\\\(wsl\.localhost|wsl\$)\\([^\\]+)(?:\\(.*))?$/iu
const WIN_DRIVE_PATH = /^[a-z]:[/\\][^:]*$/iu
const WIN_PROTECTED_NON_HOME_TOP_DIRS = /^(?:windows|program files|program files \(x86\)|programdata|users|system volume information|windowsapps|recovery|perflogs|msocache|config\.msi)$/iu
const WIN_PROTECTED_SYSTEM_TOP_DIRS = /^(?:system volume information|windowsapps|recovery|perflogs|msocache|config\.msi)$/iu
const WIN_PROTECTED_ROOT_FILES = /^(?:pagefile\.sys|hiberfil\.sys|swapfile\.sys|dumpstack\.log\.tmp)$/iu

export interface WorkspaceFilePolicyOptions {
  platform?: NodeJS.Platform
  homedir?: () => string
  env?: NodeJS.ProcessEnv
}

function readWinEnv(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const direct = env[name]
  if (typeof direct === 'string' && direct.length > 0) return direct
  const lower = name.toLowerCase()
  for (const [key, value] of Object.entries(env)) {
    if (key.toLowerCase() === lower && typeof value === 'string' && value.length > 0) return value
  }
  return undefined
}

function windowsDriveRoot(rawPath: string | undefined): string | undefined {
  if (typeof rawPath !== 'string') return undefined
  const match = /^([a-z]):(?:[/\\]|$)/iu.exec(rawPath.trim())
  return match ? `${match[1]!.toUpperCase()}:\\` : undefined
}

function readHome(options?: WorkspaceFilePolicyOptions): string | undefined {
  try {
    const value = (options?.homedir ?? homedir)()
    return typeof value === 'string' && value.length > 0 ? value : undefined
  } catch {
    return undefined
  }
}

function windowsProtectedDriveRoots(home: string | undefined, env: NodeJS.ProcessEnv): Set<string> {
  const roots = new Set<string>()
  const systemDrive = windowsDriveRoot(readWinEnv(env, 'SystemDrive'))
    ?? windowsDriveRoot(readWinEnv(env, 'SystemRoot'))
    ?? windowsDriveRoot(readWinEnv(env, 'WINDIR'))
    ?? 'C:\\'
  roots.add(systemDrive)
  for (const candidate of [
    home,
    readWinEnv(env, 'USERPROFILE'),
    readWinEnv(env, 'HOMEDRIVE'),
    readWinEnv(env, 'SystemRoot'),
    readWinEnv(env, 'WINDIR'),
  ]) {
    const drive = windowsDriveRoot(candidate)
    if (drive !== undefined) roots.add(drive)
  }
  return roots
}

// Remote previews are read-only, independent of the thread's execution sandbox.
// Never turn the OS/system filesystem root into the default read scope for an authenticated peer.
export function ordinaryUserFile(path: string, options?: WorkspaceFilePolicyOptions): boolean {
  const platform = options?.platform ?? process.platform
  const isWin = platform === 'win32'
  const parts = isWin ? path.split(/[\\/]/u).filter(Boolean) : path.split(pathSeparator)
  const cleanPart = (part: string) => (isWin ? part.replace(/[. ]+$/u, '') : part)
  if (parts.some((part) => {
    const clean = cleanPart(part)
    return clean.startsWith('.') || /^(?:Library|AppData|Keychains)$/iu.test(clean)
  })) return false
  if (isWin && parts.length >= 2 && /^[a-z]:$/iu.test(parts[0]!)) {
    const top = cleanPart(parts[1]!)
    if (top.startsWith('$') || WIN_PROTECTED_ROOT_FILES.test(top) || WIN_PROTECTED_SYSTEM_TOP_DIRS.test(top)) {
      return false
    }
    const driveRoot = `${parts[0]![0]!.toUpperCase()}:\\`
    const env = options?.env ?? process.env
    const protectedDrives = windowsProtectedDriveRoots(readHome(options), env)
    if (!protectedDrives.has(driveRoot) && WIN_PROTECTED_NON_HOME_TOP_DIRS.test(top)) {
      return false
    }
  }
  const name = cleanPart(parts.at(-1) ?? '')
  return !/^(?:id_(?:rsa|dsa|ecdsa|ed25519)(?:_sk)?|credentials(?:\.json)?|auth\.json)$/iu.test(name)
    && !/\.(?:key|pem|p12|pfx|kdbx|keychain-db)$/iu.test(name)
}

// The caller must authorize the session and check both the requested and canonical
// file against this root, including all symlink and private-storage guards.
export function userFileReadRoot(
  path: string,
  workspaceRoot: string,
  cwd = workspaceRoot,
  options?: WorkspaceFilePolicyOptions,
): string | undefined {
  const platform = options?.platform ?? process.platform
  const isWin = platform === 'win32'
  const pathApi = isWin ? win32 : (options?.platform === undefined ? { isAbsolute, parse: parsePath, relative, sep: pathSeparator } : posix)
  if (!pathApi.isAbsolute(path) || path.includes('\0') || path.split(/[\\/]/u).includes('..')) return
  if (isWin && !WIN_DRIVE_PATH.test(path)) return
  const outside = (root: string) => {
    const rel = pathApi.relative(root, path)
    return rel === '..' || rel.startsWith(`..${pathApi.sep}`) || pathApi.isAbsolute(rel)
  }
  if (!outside(workspaceRoot) || !outside(cwd)) return
  // Sandbox artifacts use the same session and ordinary-file checks as Home reads.
  if (!isWin && !outside('/mnt/data')) return '/mnt/data'
  const home = readHome(options)
  if (isWin) {
    // On Windows, os.homedir() lives on the system/home drive (typically C:\Users\<user>),
    // while users commonly keep projects and media on secondary data drives (D:\, E:\, ...).
    // Keep system/home drives restricted to homedir(), and allow non-system data drives
    // subject to the same ordinary-file, protected-path, symlink and session guards.
    const targetDrive = windowsDriveRoot(path)
    const protectedDrives = windowsProtectedDriveRoots(home, options?.env ?? process.env)
    if (targetDrive !== undefined && !protectedDrives.has(targetDrive)) {
      return targetDrive
    }
  }
  if (home !== undefined && pathApi.isAbsolute(home) && home !== pathApi.parse(home).root) return home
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
