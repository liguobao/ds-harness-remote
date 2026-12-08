import { realpath } from 'node:fs/promises'
import { isAbsolute, relative, resolve } from 'node:path'

/** Select the extra POSIX read root only for an explicit absolute file path. */
export async function tmpFileRoot(path: string, workspaceRoot: string, cwd = workspaceRoot) {
  if (process.platform === 'win32' || !isAbsolute(path) || path.split('/').includes('..')) return
  const inside = (root: string) => {
    const rel = relative(root, path)
    return rel !== '..' && !rel.startsWith('../') && !isAbsolute(rel)
  }
  if (inside(workspaceRoot) || inside(cwd)) return
  if (!inside('/tmp') && !(process.platform === 'darwin' && inside('/private/tmp'))) return
  const root = await realpath('/tmp')
  const alias = inside('/tmp') ? '/tmp' : root
  if (!inside(alias)) return
  return { root, path: resolve(root, relative(alias, path)) }
}
