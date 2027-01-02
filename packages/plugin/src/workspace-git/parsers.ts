import {
  isSafeWorkspaceGitRelativePath,
  type WorkspaceGitFileEntry,
  type WorkspaceGitFileStatus,
  type WorkspaceGitScope,
  type WorkspaceGitStatusResult,
} from '@ds-harness-remote/protocol'
import { RpcError } from '../safe-error.js'

export const EMPTY_TREE_SHA = '4b825dc642cb6eb9a060e54bf8d69288fbee4904'

const MAX_STDERR_BYTES = 16 * 1024

export interface ParsedPorcelainEntry {
  x: string
  y: string
  rawPath: string
  rawOldPath?: string
}

export interface TrackedNumstat {
  additions: number | null
  deletions: number | null
  isBinary: boolean
}

export function isAllowedWorkspaceGitPath(relPath: string): boolean {
  if (!isSafeWorkspaceGitRelativePath(relPath)) return false
  return !relPath.split('/').some(segment => segment.toLowerCase() === '.git')
}

export function isDubiousOwnershipStderr(stderr: string): boolean {
  return /dubious ownership/i.test(stderr)
}

export function isNotGitRepoStderr(stderr: string): boolean {
  return /not a git repository/i.test(stderr)
    || /must be run in a work tree/i.test(stderr)
    || /cannot use bare repository/i.test(stderr)
}

/**
 * A missing `git` binary is reported as a normal non-zero exit by the shell
 * wrappers (POSIX `/bin/sh` exits 127 with "not found"; PowerShell reports
 * "not recognized"), not as a rejected exec promise like local spawn ENOENT.
 */
export function isMissingGitOutput(exitCode: number | null, stderr: string): boolean {
  // Only a failed command can mean "git is missing"; a successful git command
  // may print warnings that mention file names or paths containing these words.
  if (exitCode === 0) return false
  if (exitCode === 127) return true
  return /^(?:[^\s/]*\/)?sh(?:: \d+)?: (?:exec: )?git: not found\s*$/m.test(stderr)
    || /^git: command not found\s*$/m.test(stderr)
    || /^(?:git\s*:\s*)?The term 'git' is not recognized\b/m.test(stderr)
}

export function emptyStatusResult(scope: WorkspaceGitScope): WorkspaceGitStatusResult {
  return {
    isGitRepo: false,
    hasHead: false,
    scope,
    files: [],
    totalFiles: 0,
    truncated: false,
    totalAdditions: 0,
    totalDeletions: 0,
  }
}

export function splitNulTerminated(buffer: Buffer): { tokens: string[]; hadTrailingRemainder: boolean } {
  const tokens: string[] = []
  let start = 0
  for (let index = 0; index < buffer.length; index += 1) {
    if (buffer[index] === 0) {
      tokens.push(buffer.subarray(start, index).toString('utf8'))
      start = index + 1
    }
  }
  return {
    tokens,
    hadTrailingRemainder: start < buffer.length,
  }
}

export function parsePorcelainZ(
  buffer: Buffer,
  stdoutTruncated: boolean,
): { entries: ParsedPorcelainEntry[]; truncated: boolean } {
  const { tokens, hadTrailingRemainder } = splitNulTerminated(buffer)
  let truncated = stdoutTruncated || hadTrailingRemainder
  const entries: ParsedPorcelainEntry[] = []

  let index = 0
  while (index < tokens.length) {
    const token = tokens[index++]!
    if (token.length < 4 || token[2] !== ' ') {
      if (stdoutTruncated) truncated = true
      continue
    }
    const x = token[0]!
    const y = token[1]!
    const rawPath = token.slice(3)
    if (x === 'R' || x === 'C' || y === 'R' || y === 'C') {
      const rawOldPath = tokens[index++]
      if (rawOldPath === undefined) {
        truncated = true
        break
      }
      entries.push({ x, y, rawPath, rawOldPath })
    } else {
      entries.push({ x, y, rawPath })
    }
  }

  return { entries, truncated }
}

function parseNumstatCount(raw: string, isBinary: boolean): number | null {
  if (isBinary) return null
  const parsed = Number.parseInt(raw, 10)
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null
}

function parseNumstatRecord(
  tokens: readonly string[],
  startIndex: number,
): { nextIndex: number; stop?: boolean; filePath?: string; stat?: TrackedNumstat } {
  const token = tokens[startIndex]!
  let nextIndex = startIndex + 1
  const firstTab = token.indexOf('\t')
  if (firstTab < 0) return { nextIndex }
  const secondTab = token.indexOf('\t', firstTab + 1)
  if (secondTab < 0) return { nextIndex }

  const addStr = token.slice(0, firstTab)
  const delStr = token.slice(firstTab + 1, secondTab)
  let filePath = token.slice(secondTab + 1)

  if (filePath.length === 0) {
    const oldPath = tokens[nextIndex++]
    const newPath = tokens[nextIndex++]
    if (oldPath === undefined || newPath === undefined) {
      return { nextIndex, stop: true }
    }
    filePath = newPath
  }

  if (!isAllowedWorkspaceGitPath(filePath)) return { nextIndex }
  const isBinary = addStr === '-' || delStr === '-'
  return {
    nextIndex,
    filePath,
    stat: {
      additions: parseNumstatCount(addStr, isBinary),
      deletions: parseNumstatCount(delStr, isBinary),
      isBinary,
    },
  }
}

export function parseNumstatZ(buffer: Buffer, _stdoutTruncated: boolean): Map<string, TrackedNumstat> {
  const { tokens } = splitNulTerminated(buffer)
  const map = new Map<string, TrackedNumstat>()

  let index = 0
  while (index < tokens.length) {
    const record = parseNumstatRecord(tokens, index)
    index = record.nextIndex
    if (record.stop) break
    if (record.filePath !== undefined && record.stat !== undefined) {
      map.set(record.filePath, record.stat)
    }
  }

  return map
}

export function stripRepoPrefix(repoRelativePath: string, prefix: string): string | undefined {
  if (prefix.length === 0) return repoRelativePath
  if (!repoRelativePath.startsWith(prefix)) return undefined
  return repoRelativePath.slice(prefix.length)
}

export function stripUntrackedDirPrefix(repoDirPath: string, prefix: string): string | undefined {
  if (prefix.length === 0) {
    const stripped = repoDirPath.replace(/\/+$/, '')
    return stripped.length === 0 ? undefined : stripped
  }
  if (repoDirPath === prefix) return ''
  if (!repoDirPath.startsWith(prefix)) return undefined
  const stripped = repoDirPath.slice(prefix.length).replace(/\/+$/, '')
  return stripped.length === 0 ? '' : stripped
}

export function isUnmergedPair(x: string, y: string): boolean {
  return x === 'U' || y === 'U' || (x === 'A' && y === 'A') || (x === 'D' && y === 'D')
}

function mapPorcelainChar(ch: string): WorkspaceGitFileStatus {
  switch (ch) {
    case 'A': return 'added'
    case 'D': return 'deleted'
    case 'R': return 'renamed'
    case 'C': return 'copied'
    default: return 'modified'
  }
}

export function classifyTrackedStatus(
  x: string,
  y: string,
  isUnmerged: boolean,
  scope: WorkspaceGitScope,
): WorkspaceGitFileStatus {
  if (isUnmerged) return 'unmerged'
  if (scope === 'staged') return mapPorcelainChar(x)
  if (scope === 'unstaged') return mapPorcelainChar(y)
  if (x === 'R') return 'renamed'
  if (x === 'C') return 'copied'
  if (x === 'D' || y === 'D') return 'deleted'
  if (x !== ' ') return mapPorcelainChar(x)
  return mapPorcelainChar(y)
}

function matchesScope(staged: boolean, unstaged: boolean, scope: WorkspaceGitScope): boolean {
  if (scope === 'staged') return staged
  if (scope === 'unstaged') return unstaged
  return staged || unstaged
}

function resolveTrackedOldPath(
  rawOldPath: string | undefined,
  prefix: string,
  scope: WorkspaceGitScope,
): string | undefined {
  if (rawOldPath === undefined || scope === 'unstaged') return undefined
  const strippedOld = stripRepoPrefix(rawOldPath, prefix)
  return strippedOld !== undefined && isAllowedWorkspaceGitPath(strippedOld) ? strippedOld : undefined
}

export function classifyTrackedPorcelainItem(
  item: ParsedPorcelainEntry,
  prefix: string,
  scope: WorkspaceGitScope,
  seenPaths: ReadonlySet<string>,
): WorkspaceGitFileEntry | undefined {
  const staged = item.x !== ' ' && item.x !== '?'
  const unstaged = item.y !== ' ' && item.y !== '?'
  if (!matchesScope(staged, unstaged, scope)) return undefined

  const relPath = stripRepoPrefix(item.rawPath, prefix)
  if (relPath === undefined || !isAllowedWorkspaceGitPath(relPath) || seenPaths.has(relPath)) {
    return undefined
  }

  const oldPath = resolveTrackedOldPath(item.rawOldPath, prefix, scope)
  return {
    path: relPath,
    ...(oldPath === undefined ? {} : { oldPath }),
    status: classifyTrackedStatus(item.x, item.y, isUnmergedPair(item.x, item.y), scope),
    staged,
    unstaged,
    additions: null,
    deletions: null,
    isBinary: false,
  }
}

export function mergeNumstatIntoEntries(
  files: readonly WorkspaceGitFileEntry[],
  statsMap: ReadonlyMap<string, TrackedNumstat>,
): void {
  for (const entry of files) {
    if (entry.status === 'untracked') continue
    const statEntry = statsMap.get(entry.path)
    if (statEntry !== undefined) {
      entry.additions = statEntry.additions
      entry.deletions = statEntry.deletions
      entry.isBinary = statEntry.isBinary
    }
  }
}

export function summarizeStatusTotals(
  files: readonly WorkspaceGitFileEntry[],
): { totalAdditions: number; totalDeletions: number } {
  let totalAdditions = 0
  let totalDeletions = 0
  for (const entry of files) {
    if (entry.additions !== null) totalAdditions += entry.additions
    if (entry.deletions !== null) totalDeletions += entry.deletions
  }
  return { totalAdditions, totalDeletions }
}

export function buildNumstatArgs(scope: WorkspaceGitScope, hasHead: boolean): string[] {
  const args = [
    '--literal-pathspecs',
    'diff',
    '--no-ext-diff',
    '--no-textconv',
    '--ignore-submodules=all',
    '--numstat',
    '-z',
    '-M',
    '--relative',
  ]
  if (scope === 'staged') {
    args.push('--cached')
  } else if (scope === 'all') {
    args.push(hasHead ? 'HEAD' : EMPTY_TREE_SHA)
  }
  args.push('--', '.')
  return args
}

export function parseRevParseToplevel(stdout: Buffer): { rawToplevel: string; rawGitDir: string } {
  const revLines = stdout
    .toString('utf8')
    .replace(/\r\n/g, '\n')
    .replace(/\n$/, '')
    .split('\n')
  return {
    rawToplevel: revLines[0] ?? '',
    rawGitDir: revLines[1] ?? '',
  }
}

export function parseHeadAndBranchInfo(
  headResult: { exitCode: number; stdout: Buffer },
  branchResult: { exitCode: number; stdout: Buffer } | undefined,
): { hasHead: boolean; headShortSha?: string; branch?: string } {
  const hasHead = headResult.exitCode === 0
  const rawSha = hasHead ? headResult.stdout.toString('utf8').replace(/\r?\n$/, '') : ''
  const headShortSha = rawSha.length > 0 ? rawSha.slice(0, 64) : undefined

  let branch: string | undefined
  if (branchResult !== undefined && branchResult.exitCode === 0) {
    const rawBranch = branchResult.stdout.toString('utf8').replace(/\r?\n$/, '')
    if (rawBranch.length > 0) branch = rawBranch.slice(0, 256)
  }
  return { hasHead, headShortSha, branch }
}

function decodeExecHostStdout(
  result: { stdout: string; stdoutTruncated: boolean; encoding?: string },
  maxStdoutBytes: number,
): { stdout: Buffer; truncated: boolean } {
  let truncated = result.stdoutTruncated
  if (result.encoding === 'base64') {
    if (result.stdoutTruncated) {
      return { stdout: Buffer.alloc(0), truncated }
    }
    let stdout = Buffer.from(result.stdout, 'base64')
    if (stdout.length > maxStdoutBytes) {
      stdout = stdout.subarray(0, maxStdoutBytes)
      truncated = true
    }
    return { stdout, truncated }
  }
  let stdoutText = result.stdout
  if (Buffer.byteLength(stdoutText, 'utf8') > maxStdoutBytes) {
    stdoutText = Buffer.from(stdoutText, 'utf8').subarray(0, maxStdoutBytes).toString('utf8')
    truncated = true
  }
  return { stdout: Buffer.from(stdoutText, 'utf8'), truncated }
}

export function normalizeExecHostGitOutput(
  result: { exitCode: number | null; stdout: string; stderr: string; stdoutTruncated: boolean; encoding?: string },
  maxStdoutBytes: number,
  allowTruncate: boolean,
): { exitCode: number; stdout: Buffer; stderr: string; stdoutTruncated: boolean } {
  const stderr = result.stderr.length > MAX_STDERR_BYTES
    ? result.stderr.slice(0, MAX_STDERR_BYTES)
    : result.stderr
  if (result.exitCode !== 0 && isDubiousOwnershipStderr(stderr)) {
    throw new RpcError(
      'WORKSPACE_GIT_UNSAFE_REPO',
      'Git rejected this workspace because of repository ownership checks.',
    )
  }
  if (isMissingGitOutput(result.exitCode, stderr)) {
    throw new RpcError('WORKSPACE_GIT_UNAVAILABLE', 'Git is unavailable on this execution host.')
  }
  const { stdout, truncated } = decodeExecHostStdout(result, maxStdoutBytes)
  if (truncated && !allowTruncate) {
    return { exitCode: 1, stdout, stderr, stdoutTruncated: true }
  }
  return {
    exitCode: result.exitCode ?? 1,
    stdout,
    stderr,
    stdoutTruncated: truncated,
  }
}

export function mapExecHostGitError(error: unknown, aborted: boolean, timedOut: boolean): RpcError {
  if (error instanceof RpcError) return error
  if (aborted) {
    return new RpcError('WORKSPACE_GIT_CLOSED', 'The workspace git service is closed.')
  }
  if (timedOut) {
    return new RpcError('RPC_TIMEOUT', 'The workspace git command timed out.', undefined, true)
  }
  const message = error instanceof Error ? error.message : String(error)
  if (/ENOENT|not found|not recognized|spawn/i.test(message)) {
    return new RpcError('WORKSPACE_GIT_UNAVAILABLE', 'Git is unavailable on this execution host.')
  }
  return new RpcError('WORKSPACE_GIT_FAILED', 'The workspace git command failed.')
}

export function readPathEnv(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string | undefined {
  if (platform !== 'win32') return env.PATH
  if (typeof env.PATH === 'string') return env.PATH
  if (typeof env.Path === 'string') return env.Path
  for (const [key, value] of Object.entries(env)) {
    if (key.toLowerCase() === 'path' && typeof value === 'string') return value
  }
  return undefined
}

export function stripOuterQuotes(value: string, platform: NodeJS.Platform): string {
  if (platform !== 'win32') return value
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
    return value.slice(1, -1)
  }
  return value
}

export function isStrictAbsolutePath(value: string, platform: NodeJS.Platform): boolean {
  if (platform === 'win32') {
    if (/^[A-Za-z]:[\\/]/.test(value) || value.startsWith('\\\\')) return true
    if (process.platform !== 'win32' && value.startsWith('/')) return true
    return false
  }
  return value.startsWith('/')
}
