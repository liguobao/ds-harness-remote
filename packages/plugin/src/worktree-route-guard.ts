import { execFile } from 'node:child_process'
import { lstat, realpath } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import type { LocalTypertGateway } from './typert-gateway-contract.js'
import type { WorktreeRouteBody } from './plugin-route-bridge.js'
import { RpcError } from './safe-error.js'

const exec = promisify(execFile)

export interface HarnessWorkspaceBaselineItem {
  workspaceId: string
  path: string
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
      ? [{ workspaceId: row.workspaceId, path: row.path }]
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
    if (resolve(path) !== canonical || (await lstat(path)).isSymbolicLink()
      || dirname(canonical) !== parent || !(await lstat(join(canonical, '.git'))).isFile()) {
      throw new Error('not a linked worktree')
    }
    const result = await exec('git', ['rev-parse', '--git-common-dir'], { cwd: canonical, timeout: 5_000, signal })
    const common = await realpath(resolve(canonical, result.stdout.trim()))
    signal.throwIfAborted()
    if (common === await realpath(join(root, '.git'))) return { path: canonical, created: response.created }
  } catch {
    signal.throwIfAborted()
    // Reject a missing or redirected worktree path.
  }
  throw new RpcError('WORKTREE_PATH_REJECTED', 'The worktree path is outside the source repository.')
}

async function assertSafeLayout(root: string): Promise<void> {
  for (const path of [join(root, '.dsh'), join(root, '.dsh', 'gitworktree')]) {
    try {
      if (!(await lstat(path)).isDirectory()) throw new Error('redirected worktree layout')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }
}

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}
