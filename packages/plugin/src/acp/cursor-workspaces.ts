import { constants } from 'node:fs'
import { lstat, open, readdir, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { catalogCwdCandidates } from './catalog-cwd.js'

const MAX_METADATA_BYTES = 64 * 1024
const MAX_WORKSPACES = 2048

export function cursorWorkspaceStorageDirectory(
  platform = process.platform,
  home = homedir(),
  env = process.env,
): string {
  const config = platform === 'darwin' ? join(home, 'Library', 'Application Support')
    : platform === 'win32' ? env.APPDATA || join(home, 'AppData', 'Roaming')
      : env.XDG_CONFIG_HOME || join(home, '.config')
  return join(config, 'Cursor', 'User', 'workspaceStorage')
}

async function readMetadata(path: string): Promise<Record<string, unknown> | undefined> {
  if (!(await lstat(path).catch(() => undefined))?.isFile()) return undefined
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW).catch(() => undefined)
  if (!file) return undefined
  try {
    const info = await file.stat()
    if (!info.isFile() || info.size > MAX_METADATA_BYTES) return undefined
    const buffer = Buffer.alloc(MAX_METADATA_BYTES + 1)
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0)
    if (bytesRead > MAX_METADATA_BYTES) return undefined
    const value: unknown = JSON.parse(buffer.subarray(0, bytesRead).toString('utf8'))
    return value !== null && typeof value === 'object' && !Array.isArray(value)
      ? value as Record<string, unknown> : undefined
  } catch { return undefined } finally { await file.close() }
}

/** Read directory metadata only; Cursor conversations continue to come from ACP. */
export async function discoverCursorWorkspaces(storage = cursorWorkspaceStorageDirectory()): Promise<string[]> {
  const entries = await readdir(storage, { withFileTypes: true }).catch(() => [])
  const root = await realpath(storage).catch(() => undefined)
  if (!root) return []
  const paths = new Set<string>()
  for (const entry of entries.filter(item => item.isDirectory()).slice(0, MAX_WORKSPACES)) {
    const directory = join(storage, entry.name)
    // Do not follow a replaced/symlinked metadata directory out of storage.
    const actual = await realpath(directory).catch(() => undefined)
    if (!actual || relative(root, actual) !== entry.name) continue
    const metadata = await readMetadata(join(actual, 'workspace.json'))
    const candidates: string[] = []
    if (typeof metadata?.folder === 'string' && metadata.folder.startsWith('file:')) {
      candidates.push(...catalogCwdCandidates(metadata.folder))
    }
    if (typeof metadata?.workspace === 'string' && metadata.workspace.startsWith('file:')) {
      for (const path of catalogCwdCandidates(metadata.workspace)) {
        if (!path.endsWith('.code-workspace')) continue
        const workspace = await readMetadata(path)
        if (!Array.isArray(workspace?.folders)) continue
        for (const folder of workspace.folders.slice(0, MAX_WORKSPACES)) {
          if (!folder || typeof folder !== 'object') continue
          if (typeof folder.path === 'string' && !folder.path.includes('\0') && !/^(?:\\\\|\/\/)/.test(folder.path)) {
            candidates.push(resolve(dirname(path), folder.path))
          } else if (typeof folder.uri === 'string' && folder.uri.startsWith('file:')) {
            candidates.push(...catalogCwdCandidates(folder.uri))
          }
        }
      }
    }
    for (const candidate of candidates) {
      if (!isAbsolute(candidate)) continue
      const canonical = await realpath(candidate).catch(() => undefined)
      if (canonical && (await stat(canonical).catch(() => undefined))?.isDirectory()) paths.add(canonical)
      if (paths.size >= MAX_WORKSPACES) return [...paths]
    }
  }
  return [...paths]
}
