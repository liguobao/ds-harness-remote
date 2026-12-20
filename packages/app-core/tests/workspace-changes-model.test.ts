import { describe, expect, it } from 'vitest'
import type { WorkspaceGitFileEntry, WorkspaceGitTurnSummary } from '@ds-harness-remote/protocol'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import type { DiffReviewComment, ParsedDiffHunk, ParsedDiffLine } from '../src/lib/unified-diff'
import {
  buildHunkRenderSegments,
  defaultTurnIdFromResult,
  fileBasename,
  fileDirname,
  hunkRangeLabel,
  isAbortError,
  mapCommentsToHunks,
  matchCommentLineIndex,
  reconcileSelectedFile,
  resolveBackDismissalStep,
} from '../src/screens/workspace-changes/model'

function makeFile(path: string, overrides: Partial<WorkspaceGitFileEntry> = {}): WorkspaceGitFileEntry {
  return {
    path,
    status: 'modified',
    staged: false,
    unstaged: true,
    additions: 2,
    deletions: 1,
    isBinary: false,
    ...overrides,
  }
}

function makeTurn(turnId: string, turnIndex: number, files: WorkspaceGitFileEntry[]): WorkspaceGitTurnSummary {
  return {
    turnId,
    turnIndex,
    startedAt: 1_000,
    endedAt: 2_000,
    outcome: 'completed',
    totalFiles: files.length,
    totalAdditions: files.reduce((sum, f) => sum + (f.additions ?? 0), 0),
    totalDeletions: files.reduce((sum, f) => sum + (f.deletions ?? 0), 0),
    truncated: false,
    files,
  }
}

function makeComment(
  id: string,
  hunkHeader: string,
  anchor: DiffReviewComment['anchor'],
): DiffReviewComment {
  return {
    id,
    path: 'src/app.ts',
    hunkHeader,
    hunkSnippet: '+const x = 1',
    anchor,
    body: `comment ${id}`,
    createdAt: 1,
  }
}

describe('workspace-changes model helpers', () => {
  it('extracts file basename and dirname across nested and root paths', () => {
    expect(fileBasename('packages/app-core/src/index.ts')).toBe('index.ts')
    expect(fileDirname('packages/app-core/src/index.ts')).toBe('packages/app-core/src')
    expect(fileBasename('README.md')).toBe('README.md')
    expect(fileDirname('README.md')).toBe('')
  })

  it('distinguishes AbortError from other errors and values', () => {
    const abortErr = new Error('aborted')
    abortErr.name = 'AbortError'
    expect(isAbortError(abortErr)).toBe(true)
    expect(isAbortError(new Error('network failed'))).toBe(false)
    expect(isAbortError({ name: 'AbortError' })).toBe(false)
    expect(isAbortError(null)).toBe(false)
  })

  it('formats hunk range labels for modified, single-line, deleted, and header-fallback hunks', () => {
    const modified: ParsedDiffHunk = {
      header: '@@ -10,3 +12,4 @@ fn()',
      oldStart: 10,
      oldCount: 3,
      newStart: 12,
      newCount: 4,
      lines: [],
    }
    expect(hunkRangeLabel(modified, false)).toBe('L12–L15')
    expect(hunkRangeLabel(modified, true)).toBe('-L10–L12')

    const singleLine: ParsedDiffHunk = {
      header: '@@ -5,1 +5,1 @@',
      oldStart: 5,
      oldCount: 1,
      newStart: 5,
      newCount: 1,
      lines: [],
    }
    expect(hunkRangeLabel(singleLine, false)).toBe('L5')
    expect(hunkRangeLabel(singleLine, true)).toBe('-L5')

    const zeroCounts: ParsedDiffHunk = {
      header: '@@ -0,0 +0,0 @@',
      oldStart: 0,
      oldCount: 0,
      newStart: 0,
      newCount: 0,
      lines: [],
    }
    expect(hunkRangeLabel(zeroCounts, false)).toBe('@@ -0,0 +0,0 @@')
  })

  it('maps review comments to hunks by header match with fallback to line range and handles deleted files', () => {
    const hunkA: ParsedDiffHunk = {
      header: '@@ -1,3 +1,4 @@ a()',
      oldStart: 1,
      oldCount: 3,
      newStart: 1,
      newCount: 4,
      lines: [
        { kind: 'context', content: 'line 1', oldLine: 1, newLine: 1 },
        { kind: 'del', content: 'old 2', oldLine: 2 },
        { kind: 'add', content: 'new 2', newLine: 2 },
        { kind: 'add', content: 'new 3', newLine: 3 },
        { kind: 'meta', content: '\\ No newline at end of file' },
      ],
    }
    const hunkB: ParsedDiffHunk = {
      header: '@@ -20,2 +21,2 @@ b()',
      oldStart: 20,
      oldCount: 2,
      newStart: 21,
      newCount: 2,
      lines: [
        { kind: 'context', content: 'ctx', oldLine: 20, newLine: 21 },
        { kind: 'add', content: 'added', newLine: 22 },
      ],
    }

    const c1 = makeComment('c1', hunkA.header, {
      side: 'new',
      newRange: { start: 2, end: 3 },
      displayRange: { start: 2, end: 3 },
    })
    const c2 = makeComment('c2', '@@ stale header @@', {
      side: 'new',
      newRange: { start: 22, end: 22 },
      displayRange: { start: 22, end: 22 },
    })
    const cDeleted = makeComment('c3', hunkA.header, {
      side: 'old',
      oldRange: { start: 2, end: 2 },
      displayRange: { start: 2, end: 2 },
    })

    expect(matchCommentLineIndex(hunkA, c1, false)).toBe(3)
    expect(matchCommentLineIndex(hunkA, cDeleted, true)).toBe(1)

    const mapped = mapCommentsToHunks([hunkA, hunkB], [c1, c2], false)
    expect(mapped.get(0)?.get(3)?.map(c => c.id)).toEqual(['c1'])
    expect(mapped.get(1)?.get(1)?.map(c => c.id)).toEqual(['c2'])
  })

  it('splits hunk lines into render segments around inline comments', () => {
    const lines: ParsedDiffLine[] = [
      { kind: 'context', content: 'a', oldLine: 1, newLine: 1 },
      { kind: 'add', content: 'b', newLine: 2 },
      { kind: 'context', content: 'c', oldLine: 2, newLine: 3 },
    ]
    const comment = makeComment('c1', '@@ -1,2 +1,3 @@', {
      side: 'new',
      newRange: { start: 2, end: 2 },
      displayRange: { start: 2, end: 2 },
    })

    expect(buildHunkRenderSegments(lines, undefined)).toEqual([
      { startIndex: 0, lines, commentsAfter: [] },
    ])

    const byLine = new Map<number, DiffReviewComment[]>([[1, [comment]]])
    const segments = buildHunkRenderSegments(lines, byLine)
    expect(segments).toHaveLength(2)
    expect(segments[0]).toEqual({
      startIndex: 0,
      lines: [lines[0]!, lines[1]!],
      commentsAfter: [comment],
    })
    expect(segments[1]).toEqual({
      startIndex: 2,
      lines: [lines[2]!],
      commentsAfter: [],
    })
  })

  it('picks the latest non-empty turn or falls back to the last turn', () => {
    const empty1 = makeTurn('t1', 1, [])
    const nonEmpty = makeTurn('t2', 2, [makeFile('a.ts')])
    const empty3 = makeTurn('t3', 3, [])
    expect(defaultTurnIdFromResult([empty1, nonEmpty, empty3])).toBe('t2')
    expect(defaultTurnIdFromResult([empty1, empty3])).toBe('t3')
    expect(defaultTurnIdFromResult([])).toBeUndefined()
  })

  it('reconciles selectedFile against the next file list', async () => {
    const prevFile = makeFile('src/a.ts', { additions: 1 })
    const updatedFile = makeFile('src/a.ts', { additions: 7 })
    const otherFile = makeFile('src/b.ts')

    await runScenarios([
      {
        name: 'no selected file remains undefined without clearing diff',
        run: () => {
          expect(reconcileSelectedFile(undefined, [updatedFile])).toEqual({
            nextSelectedFile: undefined,
            clearDiff: false,
          })
        },
      },
      {
        name: 'matching path updates selectedFile entry without clearing diff',
        run: () => {
          expect(reconcileSelectedFile(prevFile, [otherFile, updatedFile])).toEqual({
            nextSelectedFile: updatedFile,
            clearDiff: false,
          })
        },
      },
      {
        name: 'missing path clears selectedFile and diff',
        run: () => {
          expect(reconcileSelectedFile(prevFile, [otherFile])).toEqual({
            nextSelectedFile: undefined,
            clearDiff: true,
          })
        },
      },
      {
        name: 'undefined next file list clears selectedFile and diff',
        run: () => {
          expect(reconcileSelectedFile(prevFile, undefined)).toEqual({
            nextSelectedFile: undefined,
            clearDiff: true,
          })
        },
      },
    ])
  })

  it('resolves back-stack dismissal priority for hardware and header sources', async () => {
    await runScenarios([
      {
        name: 'hardware: commentDrawer takes highest priority',
        run: () => {
          expect(resolveBackDismissalStep({
            commentDrawerOpen: true,
            draftDrawerOpen: true,
            turnDrawerOpen: true,
            hasSelection: true,
            hasSelectedFile: true,
            source: 'hardware',
          })).toBe('commentDrawer')
        },
      },
      {
        name: 'header: commentDrawer takes highest priority',
        run: () => {
          expect(resolveBackDismissalStep({
            commentDrawerOpen: true,
            draftDrawerOpen: true,
            turnDrawerOpen: true,
            hasSelection: true,
            hasSelectedFile: true,
            source: 'header',
          })).toBe('commentDrawer')
        },
      },
      {
        name: 'hardware: draftDrawer precedes turnDrawer',
        run: () => {
          expect(resolveBackDismissalStep({
            commentDrawerOpen: false,
            draftDrawerOpen: true,
            turnDrawerOpen: true,
            hasSelection: true,
            hasSelectedFile: true,
            source: 'hardware',
          })).toBe('draftDrawer')
        },
      },
      {
        name: 'header: turnDrawer precedes selectedFile',
        run: () => {
          expect(resolveBackDismissalStep({
            commentDrawerOpen: false,
            draftDrawerOpen: false,
            turnDrawerOpen: true,
            hasSelection: true,
            hasSelectedFile: true,
            source: 'header',
          })).toBe('turnDrawer')
        },
      },
      {
        name: 'hardware: selection is cleared before exiting selectedFile',
        run: () => {
          expect(resolveBackDismissalStep({
            commentDrawerOpen: false,
            draftDrawerOpen: false,
            turnDrawerOpen: false,
            hasSelection: true,
            hasSelectedFile: true,
            source: 'hardware',
          })).toBe('selection')
        },
      },
      {
        name: 'header: exits selectedFile directly even when selection is active',
        run: () => {
          expect(resolveBackDismissalStep({
            commentDrawerOpen: false,
            draftDrawerOpen: false,
            turnDrawerOpen: false,
            hasSelection: true,
            hasSelectedFile: true,
            source: 'header',
          })).toBe('selectedFile')
        },
      },
      {
        name: 'hardware: exits selectedFile when no selection is active',
        run: () => {
          expect(resolveBackDismissalStep({
            commentDrawerOpen: false,
            draftDrawerOpen: false,
            turnDrawerOpen: false,
            hasSelection: false,
            hasSelectedFile: true,
            source: 'hardware',
          })).toBe('selectedFile')
        },
      },
      {
        name: 'hardware: closes panel at root',
        run: () => {
          expect(resolveBackDismissalStep({
            commentDrawerOpen: false,
            draftDrawerOpen: false,
            turnDrawerOpen: false,
            hasSelection: false,
            hasSelectedFile: false,
            source: 'hardware',
          })).toBe('close')
        },
      },
      {
        name: 'header: closes panel at root',
        run: () => {
          expect(resolveBackDismissalStep({
            commentDrawerOpen: false,
            draftDrawerOpen: false,
            turnDrawerOpen: false,
            hasSelection: false,
            hasSelectedFile: false,
            source: 'header',
          })).toBe('close')
        },
      },
    ])
  })
})
