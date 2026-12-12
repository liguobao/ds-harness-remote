import type {
  WorkspaceGitFileEntry,
  WorkspaceGitFileStatus,
  WorkspaceGitTurnSummary,
} from '@ds-harness-remote/protocol'
import type {
  DiffLineAnchor,
  DiffReviewComment,
  ParsedDiffHunk,
  ParsedDiffLine,
} from '../../lib/unified-diff'
import type { ThemeColors } from '../../ui/theme'

export type ChangesViewMode = 'workspace' | 'turn'

export interface LineSelection {
  hunkIndex: number
  anchorIndex: number
  focusIndex: number
}

export type CommentDrawerState =
  | {
      mode: 'create'
      path: string
      hunkHeader: string
      hunkSnippet: string
      anchor: DiffLineAnchor
      turnId?: string
      turnLabel?: string
      body: string
    }
  | {
      mode: 'edit'
      comment: DiffReviewComment
      body: string
    }

export interface HunkRenderSegment {
  startIndex: number
  lines: ParsedDiffLine[]
  commentsAfter: DiffReviewComment[]
}

export type BackDismissalStep =
  | 'commentDrawer'
  | 'draftDrawer'
  | 'turnDrawer'
  | 'selection'
  | 'selectedFile'
  | 'close'

export type BackDismissalSource = 'hardware' | 'header'

export interface BackDismissalState {
  commentDrawerOpen: boolean
  draftDrawerOpen: boolean
  turnDrawerOpen: boolean
  hasSelection: boolean
  hasSelectedFile: boolean
  source: BackDismissalSource
}

export interface ReconcileSelectedFileResult {
  nextSelectedFile: WorkspaceGitFileEntry | undefined
  clearDiff: boolean
}

export const EMPTY_COMMENTS: readonly DiffReviewComment[] = []

export function fileBasename(filePath: string): string {
  const index = filePath.lastIndexOf('/')
  return index >= 0 ? filePath.slice(index + 1) : filePath
}

export function fileDirname(filePath: string): string {
  const index = filePath.lastIndexOf('/')
  return index >= 0 ? filePath.slice(0, index) : ''
}

export function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError'
}

export function statusBadgeMeta(
  status: WorkspaceGitFileStatus,
  colors: ThemeColors,
): { letter: string; background: string; foreground: string } {
  switch (status) {
    case 'modified':
      return { letter: 'M', background: colors.warningSoft, foreground: colors.warning }
    case 'added':
      return { letter: 'A', background: colors.successSoft, foreground: colors.success }
    case 'deleted':
      return { letter: 'D', background: colors.dangerSoft, foreground: colors.danger }
    case 'renamed':
      return { letter: 'R', background: colors.surfaceStrong, foreground: colors.muted }
    case 'copied':
      return { letter: 'C', background: colors.surfaceStrong, foreground: colors.muted }
    case 'untracked':
      return { letter: '?', background: colors.successSoft, foreground: colors.success }
    case 'unmerged':
      return { letter: 'U', background: colors.dangerSoft, foreground: colors.danger }
  }
}

export function hunkRangeLabel(hunk: ParsedDiffHunk, fileDeleted: boolean): string {
  if (!fileDeleted && hunk.newCount > 0 && hunk.newStart > 0) {
    const end = hunk.newStart + hunk.newCount - 1
    return hunk.newCount === 1 ? `L${hunk.newStart}` : `L${hunk.newStart}–L${end}`
  }
  if (hunk.oldCount > 0 && hunk.oldStart > 0) {
    const end = hunk.oldStart + hunk.oldCount - 1
    return hunk.oldCount === 1 ? `-L${hunk.oldStart}` : `-L${hunk.oldStart}–L${end}`
  }
  if (hunk.newStart > 0) {
    return `L${hunk.newStart}`
  }
  return hunk.header
}

export function matchCommentLineIndex(
  hunk: ParsedDiffHunk,
  comment: DiffReviewComment,
  fileDeleted: boolean,
): number | undefined {
  const targetRange = (fileDeleted ? comment.anchor.oldRange : comment.anchor.newRange)
    ?? comment.anchor.newRange
    ?? comment.anchor.oldRange
  if (targetRange === undefined) return undefined
  const start = Math.min(targetRange.start, targetRange.end)
  const end = Math.max(targetRange.start, targetRange.end)
  const useOld = fileDeleted || comment.anchor.newRange === undefined
  let matchedIndex: number | undefined
  for (let index = 0; index < hunk.lines.length; index += 1) {
    const line = hunk.lines[index]
    if (line === undefined || line.kind === 'meta') continue
    const num = useOld ? line.oldLine : line.newLine
    if (num !== undefined && num >= start && num <= end) {
      matchedIndex = index
    }
  }
  return matchedIndex
}

export function mapCommentsToHunks(
  hunks: readonly ParsedDiffHunk[],
  comments: readonly DiffReviewComment[],
  fileDeleted: boolean,
): Map<number, Map<number, DiffReviewComment[]>> {
  const result = new Map<number, Map<number, DiffReviewComment[]>>()
  if (hunks.length === 0 || comments.length === 0) return result

  const pushComment = (hunkIndex: number, lineIndex: number, comment: DiffReviewComment) => {
    let byLine = result.get(hunkIndex)
    if (byLine === undefined) {
      byLine = new Map()
      result.set(hunkIndex, byLine)
    }
    const list = byLine.get(lineIndex)
    if (list === undefined) {
      byLine.set(lineIndex, [comment])
    } else {
      list.push(comment)
    }
  }

  for (const comment of comments) {
    let placed = false
    for (let hunkIndex = 0; hunkIndex < hunks.length; hunkIndex += 1) {
      const hunk = hunks[hunkIndex]!
      if (hunk.header !== comment.hunkHeader) continue
      const lineIndex = matchCommentLineIndex(hunk, comment, fileDeleted)
      if (lineIndex !== undefined) {
        pushComment(hunkIndex, lineIndex, comment)
        placed = true
        break
      }
    }
    if (placed) continue
    for (let hunkIndex = 0; hunkIndex < hunks.length; hunkIndex += 1) {
      const lineIndex = matchCommentLineIndex(hunks[hunkIndex]!, comment, fileDeleted)
      if (lineIndex !== undefined) {
        pushComment(hunkIndex, lineIndex, comment)
        break
      }
    }
  }
  return result
}

export function buildHunkRenderSegments(
  lines: ParsedDiffLine[],
  commentsByLine: ReadonlyMap<number, DiffReviewComment[]> | undefined,
): HunkRenderSegment[] {
  if (commentsByLine === undefined || commentsByLine.size === 0) {
    return [{ startIndex: 0, lines, commentsAfter: [] }]
  }
  const segments: HunkRenderSegment[] = []
  let segmentStart = 0
  let buffer: ParsedDiffLine[] = []
  for (let index = 0; index < lines.length; index += 1) {
    buffer.push(lines[index]!)
    const comments = commentsByLine.get(index)
    if (comments !== undefined && comments.length > 0) {
      segments.push({ startIndex: segmentStart, lines: buffer, commentsAfter: comments })
      segmentStart = index + 1
      buffer = []
    }
  }
  if (buffer.length > 0) {
    segments.push({ startIndex: segmentStart, lines: buffer, commentsAfter: [] })
  }
  return segments
}

export function defaultTurnIdFromResult(turns: readonly WorkspaceGitTurnSummary[]): string | undefined {
  for (let index = turns.length - 1; index >= 0; index -= 1) {
    if (turns[index]!.totalFiles > 0) return turns[index]!.turnId
  }
  return turns.at(-1)?.turnId
}

export function reconcileSelectedFile(
  selectedFile: WorkspaceGitFileEntry | undefined,
  nextFiles: readonly WorkspaceGitFileEntry[] | undefined,
): ReconcileSelectedFileResult {
  if (selectedFile === undefined) {
    return { nextSelectedFile: undefined, clearDiff: false }
  }
  const matched = nextFiles?.find(file => file.path === selectedFile.path)
  if (matched !== undefined) {
    return { nextSelectedFile: matched, clearDiff: false }
  }
  return { nextSelectedFile: undefined, clearDiff: true }
}

export function resolveBackDismissalStep(state: BackDismissalState): BackDismissalStep {
  if (state.commentDrawerOpen) return 'commentDrawer'
  if (state.draftDrawerOpen) return 'draftDrawer'
  if (state.turnDrawerOpen) return 'turnDrawer'
  if (state.source === 'hardware' && state.hasSelection) return 'selection'
  if (state.hasSelectedFile) return 'selectedFile'
  return 'close'
}
