import { execFile } from 'node:child_process'
import { lstat, readFile, realpath } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import type { LocalTypertGateway } from './typert-gateway-contract.js'
import type { WorktreeRouteBody } from './plugin-route-bridge.js'
import { RpcError } from './safe-error.js'
import { isPathOutside, normalizeDirForCompare } from './workspace-git.js'

const exec = promisify(execFile)
const MAX_GITDIR_BACKLINK_BYTES = 4096

export interface HarnessWorkspaceBaselineItem {
  workspaceId: string
  path: string
  sessionIds?: string[]
}

/** Read the authoritative `workspace/follow` baseline item list (capped at 512 entries). */
export async function readHarnessWorkspaceBaseline(
  gateway: LocalTypertGateway,
  signal: AbortSignal,
): Promise<HarnessWorkspaceBaselineItem[]> {
  signal.throwIfAborted()
  const stream = await gateway.open('workspace/follow', { args: {} }, signal)
  const iterator = stream[Symbol.asyncIterator]()
  let baseline: unknown
  try {
    baseline = (await iterator.next()).value
  } finally {
    await iterator.return?.()
  }
  const event = record(baseline)
  const value = record(event.value)
  const items = Array.isArray(value.items) ? value.items : []
  if (event.type !== 'baseline' || items.length > 512) {
    throw new RpcError('WORKSPACE_NOT_FOUND', 'The source workspace is unavailable.')
  }
  return items.flatMap(raw => {
    const row = record(raw)
    return typeof row.workspaceId === 'string' && typeof row.path === 'string'
      ? [{
          workspaceId: row.workspaceId,
          path: row.path,
          ...(Array.isArray(row.sessionIds) ? { sessionIds: row.sessionIds.filter((sid): sid is string => typeof sid === 'string') } : {}),
        }]
      : []
  })
}

/** Require an exact registered workspace path before the local plugin changes Git state. */
export async function guardWorktreeRoute(
  gateway: LocalTypertGateway | undefined,
  body: WorktreeRouteBody,
  signal: AbortSignal,
): Promise<string> {
  if (gateway?.supportsCarrier !== true) throw new RpcError('FEATURE_NOT_SUPPORTED', 'Harness workspaces are unavailable.')
  const items = await readHarnessWorkspaceBaseline(gateway, signal)
  const item = items.find(row => row.workspaceId === body.workspaceId)
  if (item === undefined || body.repoPath !== item.path) {
    throw new RpcError('WORKSPACE_NOT_FOUND', 'The source workspace is unavailable.')
  }
  try {
    const [registered, requested] = await Promise.all([realpath(item.path), realpath(body.repoPath)])
    signal.throwIfAborted()
    if (registered !== requested || (await lstat(item.path)).isSymbolicLink()) throw new Error('workspace path mismatch')
    const result = await exec('git', ['rev-parse', '--show-toplevel'], { cwd: registered, timeout: 5_000, signal })
    const root = await realpath(result.stdout.trim())
    if (root !== registered || !(await lstat(join(root, '.git'))).isDirectory()) throw new Error('source is not the main repository')
    await assertSafeLayout(root)
    return root
  } catch {
    signal.throwIfAborted()
    throw new RpcError('WORKSPACE_NOT_FOUND', 'The source workspace is not a registered Git directory.')
  }
}

export async function validateWorktreeResult(root: string, value: unknown, signal: AbortSignal): Promise<{ path: string; created: boolean }> {
  signal.throwIfAborted()
  const response = record(value)
  const path = response.path
  if (typeof path !== 'string' || typeof response.created !== 'boolean') {
    throw new RpcError('WORKTREE_RESULT_INVALID', 'The worktree plugin returned an invalid result.')
  }
  try {
    const canonical = await realpath(path)
    const parent = join(root, '.dsh', 'gitworktree')
    await assertSafeLayout(root)
    const dotGitPath = join(canonical, '.git')
    const [pathStat, dotGitStat] = await Promise.all([lstat(path), lstat(dotGitPath)])
    if (normalizeDirForCompare(resolve(path), process.platform) !== normalizeDirForCompare(canonical, process.platform)
      || pathStat.isSymbolicLink()
      || !pathStat.isDirectory()
      || normalizeDirForCompare(dirname(canonical), process.platform) !== normalizeDirForCompare(parent, process.platform)
      || dotGitStat.isSymbolicLink()
      || !dotGitStat.isFile()) {
      throw new Error('not a linked worktree')
    }
    const result = await exec('git', ['rev-parse', '--git-common-dir', '--absolute-git-dir'], { cwd: canonical, timeout: 5_000, signal })
    const lines = result.stdout.replace(/\r\n/g, '\n').trim().split('\n')
    const rawCommonDir = lines[0]?.trim() ?? ''
    const rawGitDir = lines[1]?.trim() ?? ''
    if (!rawCommonDir || !rawGitDir) throw new Error('missing git directories')
    const [common, canonicalRootGit, gitDirStat] = await Promise.all([
      realpath(resolve(canonical, rawCommonDir)),
      realpath(join(root, '.git')),
      lstat(rawGitDir),
    ])
    signal.throwIfAborted()
    if (normalizeDirForCompare(common, process.platform) !== normalizeDirForCompare(canonicalRootGit, process.platform)) {
      throw new Error('common git dir mismatch')
    }
    if (gitDirStat.isSymbolicLink() || !gitDirStat.isDirectory()) {
      throw new Error('invalid gitdir')
    }
    const canonicalGitDir = await realpath(rawGitDir)
    const backlinkPath = join(canonicalGitDir, 'gitdir')
    const backlinkStat = await lstat(backlinkPath)
    if (backlinkStat.isSymbolicLink() || !backlinkStat.isFile() || backlinkStat.size > MAX_GITDIR_BACKLINK_BYTES) {
      throw new Error('invalid gitdir backlink')
    }
    const backlinkRaw = (await readFile(backlinkPath, 'utf8')).trim()
    if (!backlinkRaw) throw new Error('empty gitdir backlink')
    const resolvedBacklink = resolve(canonicalGitDir, backlinkRaw)
    const backlinkName = process.platform === 'win32' ? basename(resolvedBacklink).toLowerCase() : basename(resolvedBacklink)
    if (backlinkName !== '.git') throw new Error('unexpected gitdir backlink target')
    const backlinkParent = await realpath(dirname(resolvedBacklink))
    if (normalizeDirForCompare(backlinkParent, process.platform) !== normalizeDirForCompare(canonical, process.platform)) {
      throw new Error('gitdir backlink parent mismatch')
    }
    if (normalizeDirForCompare(dirname(canonicalGitDir), process.platform) !== normalizeDirForCompare(join(common, 'worktrees'), process.platform)) {
      throw new Error('gitdir outside common worktrees')
    }
    return { path: canonical, created: response.created }
  } catch {
    signal.throwIfAborted()
    // Reject a missing or redirected worktree path.
  }
  throw new RpcError('WORKTREE_PATH_REJECTED', 'The worktree path is outside the source repository.')
}

export async function assertSafeLayout(root: string): Promise<void> {
  for (const path of [join(root, '.dsh'), join(root, '.dsh', 'gitworktree')]) {
    try {
      const info = await lstat(path)
      if (info.isSymbolicLink() || !info.isDirectory()) throw new Error('redirected worktree layout')
      const [canonical, expectedParent] = await Promise.all([realpath(path), realpath(dirname(path))])
      if (normalizeDirForCompare(canonical, process.platform) !== normalizeDirForCompare(join(expectedParent, basename(path)), process.platform)) {
        throw new Error('redirected worktree layout')
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }
}

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}
