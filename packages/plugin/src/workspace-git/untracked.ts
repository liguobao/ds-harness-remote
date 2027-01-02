import {
  WORKSPACE_GIT_MAX_DIFF_BYTES,
  WORKSPACE_GIT_MAX_DIFF_LINES,
  WORKSPACE_GIT_MAX_FILES,
  WORKSPACE_GIT_MAX_STATUS_STDOUT_BYTES,
  type WorkspaceGitDiffResult,
  type WorkspaceGitFileEntry,
  type WorkspaceGitScope,
} from '@ds-harness-remote/protocol'
import { workspaceFileFailure } from '../safe-error.js'
import type { ResolvedTurnDiffRepo } from '../workspace-turn-diff.js'
import {
  countBufferLines,
  countUnifiedDiffChanges,
  formatGitDiffPath,
  isBinaryBuffer,
  trimIncompleteUtf8Tail,
} from './diff.js'
import {
  classifyTrackedPorcelainItem,
  isAllowedWorkspaceGitPath,
  splitNulTerminated,
  stripRepoPrefix,
  stripUntrackedDirPrefix,
  type ParsedPorcelainEntry,
} from './parsers.js'
import {
  localWorkspaceGitFs,
  validateTargetPath,
  verifyDirectoryNoSymlinks,
  type GitRunResult,
  type TargetPathCheck,
  type WorkspaceGitFs,
} from './security.js'

export const UNTRACKED_STAT_LIMIT = 50
const UNTRACKED_MAX_BYTES = 256 * 1024

export function createUntrackedStatusEntry(relPath: string): WorkspaceGitFileEntry {
  return {
    path: relPath,
    status: 'untracked',
    staged: false,
    unstaged: true,
    additions: null,
    deletions: null,
    isBinary: false,
  }
}

export async function isRegularUntrackedFile(
  canonicalRoot: string,
  relPath: string,
  fs: WorkspaceGitFs = localWorkspaceGitFs,
): Promise<boolean> {
  try {
    const check = await validateTargetPath(canonicalRoot, relPath, fs)
    return check.exists && check.isFile
  } catch {
    return false
  }
}

async function handleUntrackedPorcelainItem(
  rawPath: string,
  canonicalRoot: string,
  prefix: string,
  scope: WorkspaceGitScope,
  seenPaths: Set<string>,
  untrackedDirRelPaths: string[],
  currentCount: number,
  truncated: boolean,
  fs: WorkspaceGitFs,
): Promise<{ entry?: WorkspaceGitFileEntry; truncated: boolean }> {
  if (scope === 'staged') return { truncated }
  if (rawPath.endsWith('/')) {
    const dirRel = stripUntrackedDirPrefix(rawPath, prefix)
    if (dirRel !== undefined) untrackedDirRelPaths.push(dirRel)
    return { truncated }
  }
  const relPath = stripRepoPrefix(rawPath, prefix)
  if (relPath === undefined || !isAllowedWorkspaceGitPath(relPath) || seenPaths.has(relPath)) {
    return { truncated }
  }
  if (currentCount >= WORKSPACE_GIT_MAX_FILES) {
    const shouldTruncate = !truncated && (await isRegularUntrackedFile(canonicalRoot, relPath, fs))
    return { truncated: truncated || shouldTruncate }
  }
  if (!(await isRegularUntrackedFile(canonicalRoot, relPath, fs))) return { truncated }
  seenPaths.add(relPath)
  return { entry: createUntrackedStatusEntry(relPath), truncated }
}

export async function collectStatusEntries(
  parsedEntries: readonly ParsedPorcelainEntry[],
  canonicalRoot: string,
  prefix: string,
  scope: WorkspaceGitScope,
  fs: WorkspaceGitFs,
  initialTruncated: boolean,
): Promise<{
  entries: WorkspaceGitFileEntry[]
  seenPaths: Set<string>
  untrackedDirRelPaths: string[]
  hasTrackedChanges: boolean
  truncated: boolean
}> {
  let truncated = initialTruncated
  const entries: WorkspaceGitFileEntry[] = []
  const seenPaths = new Set<string>()
  const untrackedDirRelPaths: string[] = []
  let hasTrackedChanges = false

  for (const item of parsedEntries) {
    if (item.x === '!' && item.y === '!') continue
    if (item.x === '?' && item.y === '?') {
      const result = await handleUntrackedPorcelainItem(
        item.rawPath,
        canonicalRoot,
        prefix,
        scope,
        seenPaths,
        untrackedDirRelPaths,
        entries.length,
        truncated,
        fs,
      )
      truncated = result.truncated
      if (result.entry !== undefined) entries.push(result.entry)
      continue
    }

    const trackedEntry = classifyTrackedPorcelainItem(item, prefix, scope, seenPaths)
    if (trackedEntry === undefined) continue
    seenPaths.add(trackedEntry.path)
    hasTrackedChanges = true
    entries.push(trackedEntry)
  }

  return { entries, seenPaths, untrackedDirRelPaths, hasTrackedChanges, truncated }
}

export async function inspectUntrackedFile(
  canonicalRoot: string,
  relPath: string,
  fs: WorkspaceGitFs = localWorkspaceGitFs,
): Promise<{ additions: number | null; deletions: number | null; isBinary: boolean } | undefined> {
  let check: TargetPathCheck
  try {
    check = await validateTargetPath(canonicalRoot, relPath, fs)
  } catch {
    return undefined
  }
  if (!check.exists || !check.isFile) return undefined

  try {
    const info = await fs.lstat(check.absolutePath)
    if (!info.isFile() || info.size > UNTRACKED_MAX_BYTES) return undefined
    const readResult = await fs.readFile(check.absolutePath, UNTRACKED_MAX_BYTES)
    if (readResult.exceededLimit) return undefined
    const data = readResult.data
    if (isBinaryBuffer(data)) {
      return { additions: null, deletions: null, isBinary: true }
    }
    return {
      additions: countBufferLines(data),
      deletions: 0,
      isBinary: false,
    }
  } catch {
    return undefined
  }
}

export async function sampleUntrackedFileStats(
  canonicalRoot: string,
  files: readonly WorkspaceGitFileEntry[],
  fs: WorkspaceGitFs = localWorkspaceGitFs,
): Promise<void> {
  let untrackedCounted = 0
  for (const entry of files) {
    if (entry.status !== 'untracked') continue
    if (untrackedCounted >= UNTRACKED_STAT_LIMIT) break
    untrackedCounted += 1
    const stats = await inspectUntrackedFile(canonicalRoot, entry.path, fs)
    if (stats !== undefined) {
      entry.additions = stats.additions
      entry.deletions = stats.deletions
      entry.isBinary = stats.isBinary
    }
  }
}

async function readUntrackedDiffSource(
  absolutePath: string,
  fs: WorkspaceGitFs,
): Promise<{ data: Buffer; exceededBytes: boolean }> {
  try {
    const readResult = await fs.readFile(absolutePath, WORKSPACE_GIT_MAX_DIFF_BYTES)
    return { data: readResult.data, exceededBytes: readResult.exceededLimit }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ELOOP') {
      throw workspaceFileFailure('WORKSPACE_PATH_DENIED', 'Symbolic links are not supported.', 'symlink')
    }
    if (code === 'EINVAL') {
      throw workspaceFileFailure('WORKSPACE_PATH_DENIED', 'The requested workspace path is not a regular file.', 'not-regular-file')
    }
    throw workspaceFileFailure('WORKSPACE_PATH_DENIED', 'The requested workspace path is unavailable.', 'io')
  }
}

function buildUntrackedCandidateLines(
  data: Buffer,
  exceededBytes: boolean,
  oldHeaderPath: string,
  newHeaderPath: string,
): string[] {
  let text = (exceededBytes ? trimIncompleteUtf8Tail(data) : data).toString('utf8')
  if (exceededBytes && !text.endsWith('\n')) {
    const lastNewline = text.lastIndexOf('\n')
    if (lastNewline >= 0) {
      text = text.slice(0, lastNewline + 1)
    }
  }

  const hasTrailingNewline = text.endsWith('\n')
  const contentLines = (hasTrailingNewline ? text.slice(0, -1) : text).split('\n')
  const candidateLines: string[] = [
    `diff --git ${oldHeaderPath} ${newHeaderPath}`,
    'new file mode 100644',
    '--- /dev/null',
    `+++ ${newHeaderPath}`,
    `@@ -0,0 +1,${contentLines.length} @@`,
    ...contentLines.map(line => `+${line}`),
  ]
  if (!hasTrailingNewline && !exceededBytes) {
    candidateLines.push('\\ No newline at end of file')
  }
  return candidateLines
}

function truncateUntrackedDiffLines(
  candidateLines: readonly string[],
  exceededBytes: boolean,
): {
  keptLines: string[]
  endedWithNewline: boolean
  truncated: boolean
  truncatedReason: 'max-bytes' | 'max-lines' | undefined
} {
  const keptLines: string[] = []
  let keptBytes = 0
  let endedWithNewline = true
  let truncated = exceededBytes
  let truncatedReason: 'max-bytes' | 'max-lines' | undefined = exceededBytes ? 'max-bytes' : undefined

  for (const line of candidateLines) {
    if (keptLines.length >= WORKSPACE_GIT_MAX_DIFF_LINES) {
      truncated = true
      truncatedReason = 'max-lines'
      break
    }
    const lineBytes = Buffer.byteLength(line, 'utf8') + 1
    if (keptBytes + lineBytes > WORKSPACE_GIT_MAX_DIFF_BYTES) {
      const remaining = WORKSPACE_GIT_MAX_DIFF_BYTES - keptBytes
      const hasAddedContentLine = keptLines.some(existing => existing.startsWith('+') && !existing.startsWith('+++ '))
      if (remaining > 1 && line.startsWith('+') && !hasAddedContentLine) {
        const sliced = trimIncompleteUtf8Tail(Buffer.from(line, 'utf8').subarray(0, remaining)).toString('utf8')
        if (sliced.length > 0) {
          keptLines.push(sliced)
          keptBytes += Buffer.byteLength(sliced, 'utf8')
          endedWithNewline = false
        }
      }
      truncated = true
      truncatedReason = 'max-bytes'
      break
    }
    keptLines.push(line)
    keptBytes += lineBytes
  }

  return { keptLines, endedWithNewline, truncated, truncatedReason }
}

export async function synthesizeUntrackedFileDiff(
  absolutePath: string,
  relPath: string,
  scope: WorkspaceGitScope,
  fs: WorkspaceGitFs = localWorkspaceGitFs,
): Promise<WorkspaceGitDiffResult> {
  const { data, exceededBytes } = await readUntrackedDiffSource(absolutePath, fs)

  if (isBinaryBuffer(data)) {
    return {
      isGitRepo: true,
      path: relPath,
      scope,
      diff: '',
      bytes: 0,
      lines: 0,
      additions: 0,
      deletions: 0,
      isBinary: true,
      truncated: false,
    }
  }

  const oldHeaderPath = formatGitDiffPath('a/', relPath)
  const newHeaderPath = formatGitDiffPath('b/', relPath)

  if (data.length === 0) {
    const emptyDiff = `diff --git ${oldHeaderPath} ${newHeaderPath}\nnew file mode 100644\n`
    return {
      isGitRepo: true,
      path: relPath,
      scope,
      diff: emptyDiff,
      bytes: Buffer.byteLength(emptyDiff, 'utf8'),
      lines: 2,
      additions: 0,
      deletions: 0,
      isBinary: false,
      truncated: false,
    }
  }

  const candidateLines = buildUntrackedCandidateLines(data, exceededBytes, oldHeaderPath, newHeaderPath)
  const { keptLines, endedWithNewline, truncated, truncatedReason } = truncateUntrackedDiffLines(
    candidateLines,
    exceededBytes,
  )

  const diff = keptLines.length === 0
    ? ''
    : endedWithNewline ? `${keptLines.join('\n')}\n` : keptLines.join('\n')
  const { additions, deletions } = countUnifiedDiffChanges(keptLines)

  return {
    isGitRepo: true,
    path: relPath,
    scope,
    diff,
    bytes: Buffer.byteLength(diff, 'utf8'),
    lines: keptLines.length,
    additions,
    deletions,
    isBinary: false,
    truncated,
    ...(truncated && truncatedReason !== undefined ? { truncatedReason } : {}),
  }
}

async function collectVerifiedUntrackedDirTargets(
  canonicalRoot: string,
  dirRelPaths: readonly string[],
  fs: WorkspaceGitFs,
): Promise<string[]> {
  const verifiedDirs: string[] = []
  for (const dirRel of dirRelPaths) {
    if (dirRel.length === 0) return ['.']
    if (!isAllowedWorkspaceGitPath(dirRel)) continue
    if (dirRel.split('/').includes('node_modules')) continue
    const verified = await verifyDirectoryNoSymlinks(canonicalRoot, dirRel, fs)
    if (verified !== undefined) {
      verifiedDirs.push(dirRel)
    }
  }
  return verifiedDirs
}

async function collectExpandedUntrackedFiles(
  canonicalRoot: string,
  tokens: readonly string[],
  seenPaths: Set<string>,
  remainingBudget: number,
  assertLive: () => void,
  fs: WorkspaceGitFs,
): Promise<{ files: string[]; truncated: boolean }> {
  const collected: string[] = []
  let truncated = false

  for (const rawPath of tokens) {
    assertLive()
    if (rawPath.length === 0) continue
    const relPath = rawPath.replace(/\/+$/, '')
    if (!isAllowedWorkspaceGitPath(relPath) || relPath.split('/').includes('node_modules') || seenPaths.has(relPath)) {
      continue
    }
    if (!(await isRegularUntrackedFile(canonicalRoot, relPath, fs))) continue
    if (collected.length >= remainingBudget) {
      truncated = true
      break
    }
    seenPaths.add(relPath)
    collected.push(relPath)
  }

  return { files: collected, truncated }
}

export async function expandWorkspaceUntrackedDirs(
  canonicalRoot: string,
  dirRelPaths: readonly string[],
  seenPaths: Set<string>,
  remainingBudget: number,
  runGit: (
    args: readonly string[],
    options: { cwd: string; allowTruncate: boolean; maxStdoutBytes: number; deadlineMs?: number },
  ) => Promise<GitRunResult>,
  assertLive: () => void,
  deadlineMs?: number,
  fs: WorkspaceGitFs = localWorkspaceGitFs,
): Promise<{ files: string[]; truncated: boolean }> {
  const targets = await collectVerifiedUntrackedDirTargets(canonicalRoot, dirRelPaths, fs)
  if (targets.length === 0) {
    return { files: [], truncated: false }
  }

  const lsResult = await runGit(
    ['--literal-pathspecs', 'ls-files', '--others', '--exclude-standard', '-z', '--', ...targets],
    {
      cwd: canonicalRoot,
      allowTruncate: true,
      maxStdoutBytes: WORKSPACE_GIT_MAX_STATUS_STDOUT_BYTES,
      deadlineMs,
    },
  )
  if (lsResult.exitCode !== 0 && !lsResult.stdoutTruncated) {
    return { files: [], truncated: false }
  }

  const { tokens, hadTrailingRemainder } = splitNulTerminated(lsResult.stdout)
  const expanded = await collectExpandedUntrackedFiles(
    canonicalRoot,
    tokens,
    seenPaths,
    remainingBudget,
    assertLive,
    fs,
  )
  return {
    files: expanded.files,
    truncated: expanded.truncated || lsResult.stdoutTruncated || hadTrailingRemainder,
  }
}

export function buildExecHostTurnDiffCallbacks(
  canonicalRoot: string,
  fs: WorkspaceGitFs,
): Partial<ResolvedTurnDiffRepo> {
  return {
    readDiskFile: async (targetRoot: string, relPath: string, maxBytes: number) => {
      const check = await validateTargetPath(targetRoot, relPath, fs)
      if (!check.exists || !check.isFile) return undefined
      const info = await fs.lstat(check.absolutePath)
      const read = await fs.readFile(check.absolutePath, maxBytes)
      return {
        data: read.data,
        exceededLimit: read.exceededLimit,
        size: info.size,
        ...(info.mtimeMs === undefined ? {} : { mtimeMs: info.mtimeMs }),
      }
    },
    isRegularFile: (_root: string, relPath: string) => isRegularUntrackedFile(canonicalRoot, relPath, fs),
    expandUntrackedDirs: (
      targetRoot: string,
      dirRelPaths: readonly string[],
      seenPaths: Set<string>,
      remainingBudget: number,
      runGit: (args: readonly string[], opts: {
        cwd: string
        allowTruncate: boolean
        maxStdoutBytes: number
        deadlineMs?: number
      }) => Promise<GitRunResult>,
      assertLive: () => void,
      turnDeadlineMs?: number,
    ) => expandWorkspaceUntrackedDirs(
      targetRoot, dirRelPaths, seenPaths, remainingBudget, runGit, assertLive, turnDeadlineMs, fs,
    ),
  }
}
