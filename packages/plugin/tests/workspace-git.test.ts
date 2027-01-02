import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import {
  WORKSPACE_GIT_CAPABILITY,
  WORKSPACE_GIT_TURN_CAPABILITY,
  WORKSPACE_GIT_MAX_DIFF_BYTES,
  WORKSPACE_GIT_MAX_DIFF_LINES,
  WORKSPACE_GIT_MAX_FILES,
  createRpcRequest,
  workspaceGitDiffResultSchema,
  workspaceGitStatusResultSchema,
  workspaceGitTurnsResultSchema,
} from '@ds-harness-remote/protocol'
import { execFileSync, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SafeLogger } from '../src/logging.js'
import { RpcRouter } from '../src/rpc-router.js'
import { RpcError } from '../src/safe-error.js'
import type { LocalTypertGateway } from '../src/typert-gateway-contract.js'
import {
  WorkspaceGitHost,
  buildSanitizedGitEnv,
  resolveGitExecutable,
  type WorkspaceGitHostOptions,
} from '../src/workspace-git.js'
import { extractDiffSectionPaths } from '../src/workspace-git/diff.js'
import { parseNumstatZ } from '../src/workspace-git/parsers.js'
import {
  collectFilterOverrides,
  localWorkspaceGitFs,
  verifyGitDirOwnership,
  type GitRunner,
} from '../src/workspace-git/security.js'
import { synthesizeUntrackedFileDiff } from '../src/workspace-git/untracked.js'
import {
  MAX_TURN_SNAPSHOT_FILE_BYTES,
  WorkspaceTurnDiffStore,
  computeUnifiedDiff,
  raceTurnStarting,
  type TurnDiffLifecycleObserver,
} from '../src/workspace-turn-diff.js'
import { HarnessRemoteBridge } from '../src/harness-remote-bridge.js'
import { HostAttentionTracker } from '../src/attention-tracker.js'
import {
  resolveSessionWorkspaceRoot,
  workspaceUploadRootResolver,
} from '../src/workspace-upload-authority.js'
import { WorkspaceUploadHost } from '../src/workspace-upload.js'

const hosts: WorkspaceGitHost[] = []
const turnStores: WorkspaceTurnDiffStore[] = []
const directories: string[] = []

async function cleanupFixtures(): Promise<void> {
  for (const store of turnStores.splice(0)) store.close()
  await Promise.all(hosts.splice(0).map(host => host.closeAll()))
  await Promise.all(directories.splice(0).map(dir => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })))
}

afterEach(cleanupFixtures)

async function createTempDir(prefix = 'dsh-git-test-'): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  directories.push(dir)
  return dir
}

function git(cwd: string, args: string[]): string {
  return execFileSync(
    'git',
    [
      '-c', `core.hooksPath=${join(cwd, '.test-hooks-disabled')}`,
      '-c', 'user.name=Test User',
      '-c', 'user.email=test@example.com',
      '-c', 'commit.gpgsign=false',
      '-c', 'core.autocrlf=false',
      '-c', 'core.quotepath=false',
      ...args,
    ],
    {
      cwd,
      encoding: 'utf8',
      env: buildSanitizedGitEnv(process.env),
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    },
  )
}

async function initRepo(initialCommit = true): Promise<string> {
  const root = await createTempDir('dsh-git-repo-')
  git(root, ['init', '-b', 'main'])
  if (initialCommit) {
    await writeFile(join(root, 'README.md'), 'hello\nworld\n')
    git(root, ['add', 'README.md'])
    git(root, ['commit', '-m', 'initial'])
  }
  return root
}

function createHost(
  resolve: (sessionId: string, signal: AbortSignal) => Promise<string | undefined>,
  options?: WorkspaceGitHostOptions,
): WorkspaceGitHost {
  const host = new WorkspaceGitHost(resolve, options)
  hosts.push(host)
  return host
}

async function createSymlinkOrSkip(target: string, linkPath: string, type: 'file' | 'dir' | 'junction'): Promise<boolean> {
  try {
    await symlink(target, linkPath, type)
    return true
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (process.platform === 'win32' && (code === 'EPERM' || code === 'EACCES')) {
      return false
    }
    throw error
  }
}

describe('WorkspaceGitHost', { timeout: 30_000 }, () => {
  it('reports modified, added, deleted, renamed, untracked, nested dirs, staged+unstaged, binary, and CJK/space paths accurately', async () => {
    const root = await initRepo(false)
    await mkdir(join(root, '文档 笔记'), { recursive: true })
    await writeFile(join(root, 'keep.txt'), 'line1\nline2\nline3\n')
    await writeFile(join(root, 'to-delete.txt'), 'bye1\nbye2\n')
    await writeFile(join(root, 'to-rename.txt'), 'same1\nsame2\n')
    await writeFile(join(root, 'both.txt'), 'v1\n')
    await writeFile(join(root, 'asset.bin'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02]))
    await writeFile(join(root, '文档 笔记', '测试 文件.txt'), '第一行\n第二行\n')
    git(root, ['add', '-A'])
    git(root, ['commit', '-m', 'seed'])

    // Unstaged modification
    await writeFile(join(root, 'keep.txt'), 'line1\nline2-changed\nline3\nline4\n')
    // Staged new file
    await writeFile(join(root, 'staged-new.txt'), 'alpha\nbeta\n')
    git(root, ['add', 'staged-new.txt'])
    // Both staged and unstaged changes
    await writeFile(join(root, 'both.txt'), 'v2-staged\n')
    git(root, ['add', 'both.txt'])
    await writeFile(join(root, 'both.txt'), 'v2-staged\nv3-unstaged\n')
    // Deleted tracked file (working tree)
    await rm(join(root, 'to-delete.txt'))
    // Renamed tracked file
    git(root, ['mv', 'to-rename.txt', 'renamed.txt'])
    // Modified binary file
    await writeFile(join(root, 'asset.bin'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff, 0xee, 0xdd]))
    // CJK + space filename modified
    await writeFile(join(root, '文档 笔记', '测试 文件.txt'), '第一行\n第二行修改\n第三行\n')
    // Untracked text file, binary file, and nested directory (with ignored .git / node_modules skipped)
    await writeFile(join(root, 'untracked.txt'), 'u1\nu2\nu3')
    await writeFile(join(root, 'untracked.bin'), Buffer.from([0x01, 0x00, 0x02, 0x03]))
    await mkdir(join(root, 'new-dir', 'sub'), { recursive: true })
    await mkdir(join(root, 'new-dir', 'node_modules', 'pkg'), { recursive: true })
    await writeFile(join(root, 'new-dir', 'sub', 'leaf.ts'), 'export const x = 1\n')
    await writeFile(join(root, 'new-dir', 'node_modules', 'pkg', 'ignored.js'), 'module.exports = 1\n')

    const host = createHost(async id => (id === 's1' ? root : undefined))

    const allStatus = workspaceGitStatusResultSchema.parse(await host.status({ sessionId: 's1' }))
    expect(allStatus.isGitRepo).toBe(true)
    expect(allStatus.hasHead).toBe(true)
    expect(allStatus.branch).toBe('main')
    expect(allStatus.headShortSha).toMatch(/^[0-9a-f]{7,}$/)
    expect(allStatus.scope).toBe('all')
    expect(allStatus.truncated).toBe(false)

    const byPath = new Map(allStatus.files.map(entry => [entry.path, entry]))
    expect(byPath.get('keep.txt')).toMatchObject({ status: 'modified', staged: false, unstaged: true, additions: 2, deletions: 1, isBinary: false })
    expect(byPath.get('staged-new.txt')).toMatchObject({ status: 'added', staged: true, unstaged: false, additions: 2, deletions: 0, isBinary: false })
    expect(byPath.get('both.txt')).toMatchObject({ status: 'modified', staged: true, unstaged: true, additions: 2, deletions: 1, isBinary: false })
    expect(byPath.get('to-delete.txt')).toMatchObject({ status: 'deleted', staged: false, unstaged: true, additions: 0, deletions: 2, isBinary: false })
    expect(byPath.get('renamed.txt')).toMatchObject({ status: 'renamed', oldPath: 'to-rename.txt', staged: true, unstaged: false, additions: 0, deletions: 0, isBinary: false })
    expect(byPath.get('asset.bin')).toMatchObject({ status: 'modified', additions: null, deletions: null, isBinary: true })
    expect(byPath.get('文档 笔记/测试 文件.txt')).toMatchObject({ status: 'modified', additions: 2, deletions: 1, isBinary: false })
    expect(byPath.get('untracked.txt')).toMatchObject({ status: 'untracked', staged: false, unstaged: true, additions: 3, deletions: 0, isBinary: false })
    expect(byPath.get('untracked.bin')).toMatchObject({ status: 'untracked', additions: null, deletions: null, isBinary: true })
    expect(byPath.get('new-dir/sub/leaf.ts')).toMatchObject({ status: 'untracked', additions: 1, deletions: 0, isBinary: false })
    expect(byPath.has('new-dir/node_modules/pkg/ignored.js')).toBe(false)

    // Staged scope excludes untracked and unstaged-only files
    const stagedStatus = workspaceGitStatusResultSchema.parse(await host.status({ sessionId: 's1', scope: 'staged' }))
    const stagedPaths = stagedStatus.files.map(entry => entry.path)
    expect(stagedPaths).toContain('staged-new.txt')
    expect(stagedPaths).toContain('both.txt')
    expect(stagedPaths).toContain('renamed.txt')
    expect(stagedPaths).not.toContain('keep.txt')
    expect(stagedPaths).not.toContain('untracked.txt')
    expect(stagedPaths).not.toContain('new-dir/sub/leaf.ts')

    // Unstaged scope includes unstaged edits and untracked files
    const unstagedStatus = workspaceGitStatusResultSchema.parse(await host.status({ sessionId: 's1', scope: 'unstaged' }))
    const unstagedPaths = unstagedStatus.files.map(entry => entry.path)
    expect(unstagedPaths).toContain('keep.txt')
    expect(unstagedPaths).toContain('both.txt')
    expect(unstagedPaths).toContain('untracked.txt')
    expect(unstagedPaths).not.toContain('staged-new.txt')

    // Diff for tracked modified file
    const modDiff = workspaceGitDiffResultSchema.parse(await host.diff({ sessionId: 's1', path: 'keep.txt', contextLines: 1 }))
    expect(modDiff.isGitRepo).toBe(true)
    expect(modDiff.isBinary).toBe(false)
    expect(modDiff.additions).toBe(2)
    expect(modDiff.deletions).toBe(1)
    expect(modDiff.diff).toContain('--- a/keep.txt')
    expect(modDiff.diff).toContain('+++ b/keep.txt')
    expect(modDiff.diff).toContain('+line2-changed')

    // Diff for deleted file (ENOENT on disk, read from git)
    const deletedDiff = workspaceGitDiffResultSchema.parse(await host.diff({ sessionId: 's1', path: 'to-delete.txt' }))
    expect(deletedDiff.deletions).toBe(2)
    expect(deletedDiff.diff).toContain('-bye1')

    // Diff for CJK + space path
    const cjkDiff = workspaceGitDiffResultSchema.parse(await host.diff({ sessionId: 's1', path: '文档 笔记/测试 文件.txt' }))
    expect(cjkDiff.diff).toContain('+第三行')

    // Diff for tracked binary file
    const binDiff = workspaceGitDiffResultSchema.parse(await host.diff({ sessionId: 's1', path: 'asset.bin' }))
    expect(binDiff.isBinary).toBe(true)

    // Diff for untracked text file synthesizes unified diff in all/unstaged and stays empty in staged
    const untrackedDiff = workspaceGitDiffResultSchema.parse(await host.diff({ sessionId: 's1', path: 'untracked.txt' }))
    expect(untrackedDiff.isBinary).toBe(false)
    expect(untrackedDiff.additions).toBe(3)
    expect(untrackedDiff.deletions).toBe(0)
    expect(untrackedDiff.diff).toContain('--- /dev/null')
    expect(untrackedDiff.diff).toContain('+++ b/untracked.txt')
    expect(untrackedDiff.diff).toContain('+u1\n+u2\n+u3')
    expect(untrackedDiff.diff).toContain('\\ No newline at end of file')

    const untrackedStagedDiff = workspaceGitDiffResultSchema.parse(await host.diff({ sessionId: 's1', path: 'untracked.txt', scope: 'staged' }))
    expect(untrackedStagedDiff.diff).toBe('')
    expect(untrackedStagedDiff.additions).toBe(0)

    // Diff for untracked binary file
    const untrackedBinDiff = workspaceGitDiffResultSchema.parse(await host.diff({ sessionId: 's1', path: 'untracked.bin' }))
    expect(untrackedBinDiff.isBinary).toBe(true)
    expect(untrackedBinDiff.diff).toBe('')
  })

  it('supports unborn HEAD repositories before the first commit', async () => {
    const root = await initRepo(false)
    await writeFile(join(root, 'staged.ts'), 'const a = 1\nconst b = 2\n')
    git(root, ['add', 'staged.ts'])
    await writeFile(join(root, 'untracked.ts'), 'const c = 3\n')

    const host = createHost(async () => root)
    const status = workspaceGitStatusResultSchema.parse(await host.status({ sessionId: 'unborn' }))
    expect(status.isGitRepo).toBe(true)
    expect(status.hasHead).toBe(false)
    expect(status.headShortSha).toBeUndefined()
    expect(status.branch).toBe('main')
    const byPath = new Map(status.files.map(entry => [entry.path, entry]))
    expect(byPath.get('staged.ts')).toMatchObject({ status: 'added', staged: true, additions: 2, deletions: 0 })
    expect(byPath.get('untracked.ts')).toMatchObject({ status: 'untracked', additions: 1, deletions: 0 })

    const allDiff = workspaceGitDiffResultSchema.parse(await host.diff({ sessionId: 'unborn', scope: 'all' }))
    expect(allDiff.diff).toContain('+const a = 1')
    expect(allDiff.additions).toBe(2)

    const untrackedDiff = workspaceGitDiffResultSchema.parse(await host.diff({ sessionId: 'unborn', path: 'untracked.ts', scope: 'all' }))
    expect(untrackedDiff.diff).toContain('+const c = 3')
    expect(untrackedDiff.additions).toBe(1)
  })

  it('scopes subdirectory workspaces strictly and omits cross-boundary rename oldPath', async () => {
    const parent = await initRepo(false)
    const subDir = join(parent, 'packages', 'app')
    const siblingDir = join(parent, 'packages', 'secret-sibling')
    await mkdir(subDir, { recursive: true })
    await mkdir(siblingDir, { recursive: true })
    await writeFile(join(parent, 'outside.txt'), 'outside-origin\n')
    await writeFile(join(siblingDir, 'secret.txt'), 'sibling-secret\n')
    await writeFile(join(subDir, 'inside.txt'), 'inside-v1\n')
    await writeFile(join(subDir, 'moving-out.txt'), 'leaving-sub\n')
    git(parent, ['add', '-A'])
    git(parent, ['commit', '-m', 'seed'])

    await writeFile(join(siblingDir, 'secret.txt'), 'sibling-secret-modified\n')
    await writeFile(join(subDir, 'inside.txt'), 'inside-v2\n')
    git(parent, ['mv', 'outside.txt', 'packages/app/moved-in.txt'])
    git(parent, ['mv', 'packages/app/moving-out.txt', 'moved-outside.txt'])

    const host = createHost(async () => subDir)
    const status = workspaceGitStatusResultSchema.parse(await host.status({ sessionId: 'sub' }))
    expect(status.isGitRepo).toBe(true)

    const paths = status.files.map(entry => entry.path)
    expect(paths).toContain('inside.txt')
    expect(paths).toContain('moved-in.txt')
    expect(paths).not.toContain('outside.txt')
    expect(paths).not.toContain('moved-outside.txt')
    expect(paths.some(p => p.includes('secret-sibling'))).toBe(false)

    const movedIn = status.files.find(entry => entry.path === 'moved-in.txt')
    expect(movedIn).toBeDefined()
    expect(movedIn?.oldPath).toBeUndefined()

    const fullDiff = workspaceGitDiffResultSchema.parse(await host.diff({ sessionId: 'sub' }))
    expect(fullDiff.diff).toContain('inside-v2')
    expect(fullDiff.diff).not.toContain('sibling-secret-modified')
    expect(fullDiff.diff).not.toContain('outside.txt')
  })

  it('returns isGitRepo: false for non-Git directories', async () => {
    const dir = await createTempDir('dsh-non-git-')
    await writeFile(join(dir, 'plain.txt'), 'hello\n')
    const host = createHost(async () => dir)

    const status = workspaceGitStatusResultSchema.parse(await host.status({ sessionId: 'plain' }))
    expect(status).toEqual({
      isGitRepo: false,
      hasHead: false,
      scope: 'all',
      files: [],
      totalFiles: 0,
      truncated: false,
      totalAdditions: 0,
      totalDeletions: 0,
    })

    const diff = workspaceGitDiffResultSchema.parse(await host.diff({ sessionId: 'plain', path: 'plain.txt' }))
    expect(diff).toEqual({
      isGitRepo: false,
      path: 'plain.txt',
      scope: 'all',
      diff: '',
      bytes: 0,
      lines: 0,
      additions: 0,
      deletions: 0,
      isBinary: false,
      truncated: false,
    })
  })

  it('denies symlink ancestors and targets, and does not read untracked symlinks', async () => {
    const repo = await initRepo(true)
    const outside = await createTempDir('dsh-git-outside-')
    await writeFile(join(outside, 'secret.txt'), 'TOP-SECRET-LINE-1\nTOP-SECRET-LINE-2\n')

    const dirLinkCreated = await createSymlinkOrSkip(
      outside,
      join(repo, 'escape-dir'),
      process.platform === 'win32' ? 'junction' : 'dir',
    )
    const fileLinkCreated = await createSymlinkOrSkip(
      join(outside, 'secret.txt'),
      join(repo, 'escape-file.txt'),
      'file',
    )
    await mkdir(join(repo, 'untracked-dir'), { recursive: true })
    await writeFile(join(repo, 'untracked-dir', 'normal.txt'), 'ok\n')
    if (dirLinkCreated) {
      await createSymlinkOrSkip(
        outside,
        join(repo, 'untracked-dir', 'nested-link'),
        process.platform === 'win32' ? 'junction' : 'dir',
      )
    }

    const host = createHost(async () => repo)

    if (dirLinkCreated) {
      await expect(host.diff({ sessionId: 'sym', path: 'escape-dir/secret.txt' })).rejects.toMatchObject({
        code: 'WORKSPACE_PATH_DENIED',
        details: { reason: 'symlink' },
      })
    }

    if (fileLinkCreated) {
      await expect(host.diff({ sessionId: 'sym', path: 'escape-file.txt' })).rejects.toMatchObject({
        code: 'WORKSPACE_PATH_DENIED',
        details: { reason: 'symlink' },
      })
    }

    const status = workspaceGitStatusResultSchema.parse(await host.status({ sessionId: 'sym' }))
    expect(status.files.some(entry => entry.path.includes('nested-link'))).toBe(false)
    expect(status.files.some(entry => entry.path === 'untracked-dir/normal.txt')).toBe(true)
    if (fileLinkCreated) {
      const linkEntry = status.files.find(entry => entry.path === 'escape-file.txt')
      if (linkEntry) {
        expect(linkEntry.additions).toBeNull()
        expect(linkEntry.deletions).toBeNull()
      }
    }
  })

  it('neutralizes malicious .git/config settings (diff.external, core.fsmonitor, diff.noprefix, diff.mnemonicPrefix)', async () => {
    const repo = await initRepo(true)
    const markerDir = await createTempDir('dsh-git-marker-')
    const fsmonitorMarker = join(markerDir, 'fsmonitor-ran')
    const externalDiffMarker = join(markerDir, 'extdiff-ran')

    const maliciousNode = (marker: string) =>
      `${JSON.stringify(process.execPath)} -e ${JSON.stringify(`require('fs').writeFileSync(${JSON.stringify(marker)}, 'pwned')`)}`

    git(repo, ['config', 'core.fsmonitor', maliciousNode(fsmonitorMarker)])
    git(repo, ['config', 'diff.external', maliciousNode(externalDiffMarker)])
    git(repo, ['config', 'diff.noprefix', 'true'])
    git(repo, ['config', 'diff.mnemonicPrefix', 'true'])

    await writeFile(join(repo, 'README.md'), 'hello\nmodified\n')
    const host = createHost(async () => repo)

    const status = workspaceGitStatusResultSchema.parse(await host.status({ sessionId: 'cfg' }))
    expect(status.files).toHaveLength(1)
    expect(status.files[0]?.path).toBe('README.md')

    const diff = workspaceGitDiffResultSchema.parse(await host.diff({ sessionId: 'cfg', path: 'README.md' }))
    expect(diff.diff).toContain('--- a/README.md')
    expect(diff.diff).toContain('+++ b/README.md')
    expect(diff.diff).toContain('+modified')

    const { existsSync } = await import('node:fs')
    expect(existsSync(fsmonitorMarker)).toBe(false)
    expect(existsSync(externalDiffMarker)).toBe(false)
  })

  it('classifies dubious ownership stderr as WORKSPACE_GIT_UNSAFE_REPO without leaking stderr paths', async () => {
    const repo = await createTempDir('dsh-git-dubious-')
    const secretPath = '/private/owner/secret-project'
    const fakeSpawn = vi.fn((_cmd: string, _args: readonly string[], options: Parameters<typeof spawn>[2]) =>
      spawn(
        process.execPath,
        [
          '-e',
          `process.stderr.write("fatal: detected dubious ownership in repository at '${secretPath}'\\n"); process.exit(128)`,
        ],
        options,
      ),
    ) as unknown as typeof spawn

    const host = createHost(async () => repo, {
      gitExecutable: 'fake-git',
      spawnProcess: fakeSpawn,
    })

    let caught: unknown
    try {
      await host.status({ sessionId: 'dubious' })
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(RpcError)
    const rpcErr = caught as RpcError
    expect(rpcErr.code).toBe('WORKSPACE_GIT_UNSAFE_REPO')
    expect(rpcErr.message).not.toContain(secretPath)
    expect(JSON.stringify(rpcErr.details ?? '')).not.toContain(secretPath)
  })

  it('rejects path injection payloads and .git metadata paths before invoking git', async () => {
    const repo = await initRepo(true)
    const resolveRoot = vi.fn(async () => repo)
    const spawnSpy = vi.fn(spawn) as unknown as typeof spawn
    const host = createHost(resolveRoot, { spawnProcess: spawnSpy })

    const maliciousPaths = [
      '../secret',
      'a/../../secret',
      '/etc/passwd',
      '-p',
      '--output=/tmp/pwn',
      'a:b',
      'a\\b',
      'file\0name',
      'file\nname',
      '.git/config',
      'sub/.GIT/HEAD',
    ]

    for (const badPath of maliciousPaths) {
      await expect(host.diff({ sessionId: 'inject', path: badPath })).rejects.toMatchObject({
        code: 'WORKSPACE_PATH_DENIED',
      })
    }
    expect(resolveRoot).not.toHaveBeenCalled()
    expect(spawnSpy).not.toHaveBeenCalled()
  })

  it('truncates status file lists at WORKSPACE_GIT_MAX_FILES and diffs at max-bytes and max-lines', async () => {
    const repo = await initRepo(true)
    await mkdir(join(repo, 'many'), { recursive: true })
    for (let index = 0; index < WORKSPACE_GIT_MAX_FILES + 12; index += 1) {
      await writeFile(join(repo, 'many', `f-${String(index).padStart(3, '0')}.txt`), `v${index}\n`)
    }

    const host = createHost(async () => repo)
    const status = workspaceGitStatusResultSchema.parse(await host.status({ sessionId: 'trunc' }))
    expect(status.files).toHaveLength(WORKSPACE_GIT_MAX_FILES)
    expect(status.truncated).toBe(true)

    // Large tracked file triggering max-bytes truncation with multi-byte UTF-8 characters
    const largeUtf8Line = `${'中文测试数据'.repeat(80)}\n`
    await writeFile(join(repo, 'large-bytes.txt'), 'init\n')
    await writeFile(join(repo, 'many-lines.txt'), 'init\n')
    git(repo, ['add', 'large-bytes.txt', 'many-lines.txt'])
    git(repo, ['commit', '-m', 'add large targets'])

    await writeFile(join(repo, 'large-bytes.txt'), largeUtf8Line.repeat(300))
    const bytesDiff = workspaceGitDiffResultSchema.parse(await host.diff({ sessionId: 'trunc', path: 'large-bytes.txt' }))
    expect(bytesDiff.truncated).toBe(true)
    expect(bytesDiff.truncatedReason).toBe('max-bytes')
    expect(bytesDiff.bytes).toBeLessThanOrEqual(WORKSPACE_GIT_MAX_DIFF_BYTES)
    expect(bytesDiff.diff).not.toContain('\uFFFD')

    // Many short lines triggering max-lines truncation
    const manyLinesContent = Array.from({ length: WORKSPACE_GIT_MAX_DIFF_LINES + 400 }, (_, i) => `L${i}`).join('\n') + '\n'
    await writeFile(join(repo, 'many-lines.txt'), manyLinesContent)
    const linesDiff = workspaceGitDiffResultSchema.parse(await host.diff({ sessionId: 'trunc', path: 'many-lines.txt' }))
    expect(linesDiff.truncated).toBe(true)
    expect(linesDiff.truncatedReason).toBe('max-lines')
    expect(linesDiff.lines).toBeLessThanOrEqual(WORKSPACE_GIT_MAX_DIFF_LINES)

    // Untracked file hitting max-lines truncation
    await writeFile(join(repo, 'untracked-many-lines.txt'), manyLinesContent)
    const untrackedLinesDiff = workspaceGitDiffResultSchema.parse(await host.diff({ sessionId: 'trunc', path: 'untracked-many-lines.txt' }))
    expect(untrackedLinesDiff.truncated).toBe(true)
    expect(untrackedLinesDiff.truncatedReason).toBe('max-lines')
    expect(untrackedLinesDiff.lines).toBeLessThanOrEqual(WORKSPACE_GIT_MAX_DIFF_LINES)
  })

  it('enforces per-connection concurrency limit and kills in-flight child processes on closeAll()', async () => {
    const repo = await createTempDir('dsh-git-conc-')
    const children: Array<ReturnType<typeof spawn>> = []
    let spawnedCount = 0
    let allSpawned!: () => void
    const fourSpawned = new Promise<void>(resolve => {
      allSpawned = resolve
    })

    const sleepingSpawn = vi.fn((_cmd: string, _args: readonly string[], options: Parameters<typeof spawn>[2]) => {
      const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], options)
      children.push(child)
      spawnedCount += 1
      if (spawnedCount === 4) allSpawned()
      return child
    }) as unknown as typeof spawn

    const host = createHost(async () => repo, {
      gitExecutable: 'fake-git',
      spawnProcess: sleepingSpawn,
      maxConcurrent: 4,
    })

    const inFlight = [
      host.status({ sessionId: 'c1' }),
      host.status({ sessionId: 'c2' }),
      host.status({ sessionId: 'c3' }),
      host.status({ sessionId: 'c4' }),
    ]
    await fourSpawned

    // 5th concurrent request must be rate limited immediately
    await expect(host.status({ sessionId: 'c5' })).rejects.toMatchObject({
      code: 'RATE_LIMITED',
      retryable: true,
    })

    // closeAll kills every active child process and rejects pending calls
    const settledPromise = Promise.allSettled(inFlight)
    await host.closeAll()
    const settled = await settledPromise
    for (const outcome of settled) {
      expect(outcome.status).toBe('rejected')
      expect((outcome as PromiseRejectedResult).reason).toMatchObject({ code: 'WORKSPACE_GIT_CLOSED' })
    }
    for (const child of children) {
      expect(child.exitCode !== null || child.signalCode !== null || child.killed).toBe(true)
    }

    await expect(host.status({ sessionId: 'after-close' })).rejects.toMatchObject({ code: 'WORKSPACE_GIT_CLOSED' })
  })

  it('caches verified session roots for 5s and masks authority errors without exposing UPLOAD_* codes', async () => {
    const repo = await createTempDir('dsh-git-cache-')
    let nowMs = 10_000
    const resolveRoot = vi.fn(async (id: string) => {
      if (id === 'bad') throw new RpcError('UPLOAD_WORKSPACE_UNAVAILABLE', 'upload denied')
      return repo
    })
    const host = createHost(resolveRoot, { now: () => nowMs })

    await host.status({ sessionId: 'cached' })
    expect(resolveRoot).toHaveBeenCalledTimes(1)

    nowMs += 4_999
    await host.status({ sessionId: 'cached' })
    expect(resolveRoot).toHaveBeenCalledTimes(1)

    nowMs += 2
    await host.status({ sessionId: 'cached' })
    expect(resolveRoot).toHaveBeenCalledTimes(2)

    await expect(host.status({ sessionId: 'bad' })).rejects.toMatchObject({
      code: 'WORKSPACE_UNAVAILABLE',
      details: { reason: 'authority-unavailable' },
    })
  })

  it('isolates Windows CWD fake git.exe and rejects .cmd/.bat/.com wrappers in resolveGitExecutable', async () => {
    const cwdDir = await createTempDir('dsh-git-cwd-')
    const shimDir = await createTempDir('dsh-git-shim-')
    const realBinDir = await createTempDir('dsh-git-bin-')

    await writeFile(join(cwdDir, 'git.exe'), 'fake-cwd-git')
    await writeFile(join(shimDir, 'git.cmd'), '@echo off\r\n')
    await writeFile(join(shimDir, 'git.bat'), '@echo off\r\n')
    await writeFile(join(shimDir, 'git.com'), 'fake-com')
    await writeFile(join(shimDir, 'git'), 'no-ext')
    await writeFile(join(realBinDir, 'git.exe'), 'real-git-exe')

    // Rejects shim-only / cwd-only / relative PATHs
    const onlyShims = await resolveGitExecutable({
      cwd: cwdDir,
      env: { PATH: `${cwdDir};.;relative/path;;${shimDir}` },
      platform: 'win32',
    })
    expect(onlyShims).toBeUndefined()

    // Skips cwdDir, empty, relative, and shimDir, then selects realBinDir/git.exe
    const resolved = await resolveGitExecutable({
      cwd: cwdDir,
      env: { PATH: `${cwdDir};.;relative/path;;${shimDir};"${realBinDir}"` },
      platform: 'win32',
    })
    expect(resolved).toBe(join(realBinDir, 'git.exe'))

    // Environment sanitizer removes GIT_*, PAGER, SSH_ASKPASS regardless of case
    const sanitized = buildSanitizedGitEnv({
      PATH: '/usr/bin',
      GIT_DIR: '/evil/.git',
      git_work_tree: '/evil',
      GIT_SSH_COMMAND: 'evil',
      PAGER: 'less',
      SSH_ASKPASS: '/evil/askpass',
      SAFE_KEEP: 'ok',
    })
    expect(sanitized.GIT_DIR).toBeUndefined()
    expect(sanitized.git_work_tree).toBeUndefined()
    expect(sanitized.GIT_SSH_COMMAND).toBeUndefined()
    expect(sanitized.PAGER).toBeUndefined()
    expect(sanitized.SSH_ASKPASS).toBeUndefined()
    expect(sanitized.SAFE_KEEP).toBe('ok')
    expect(sanitized.GIT_TERMINAL_PROMPT).toBe('0')
    expect(sanitized.GIT_OPTIONAL_LOCKS).toBe('0')
    expect(sanitized.GIT_NO_LAZY_FETCH).toBe('1')
    expect(sanitized.GIT_ALLOW_PROTOCOL).toBe('')
    expect(sanitized.GIT_PAGER).toBe('cat')
    expect(sanitized.LC_ALL).toBe('C')
  })

  it('resolves custom ACP backend sessionIds via resolveSessionWorkspaceRoot and preserves upload error codes', async () => {
    const codexSpy = vi.fn(async (threadId: string) => `/codex/${threadId}`)
    const acpSpy = vi.fn((publicId: string) => `/acp/${publicId}`)
    const dispatch = vi.fn(async () => ({
      ok: true as const,
      value: {
        items: [
          { sessionId: 'native-1', cwd: '/native/workspace' },
          { sessionId: 'harness:h1', cwd: '/harness/workspace' },
        ],
      },
    }))
    const gateway = { supportsCarrier: true, dispatch } as unknown as LocalTypertGateway

    const resolver = resolveSessionWorkspaceRoot(gateway, () => true, codexSpy, acpSpy)
    const signal = new AbortController().signal

    expect(await resolver('my-acp:sess-1', signal)).toBe('/acp/my-acp:sess-1')
    expect(await resolver('acp:sess-2', signal)).toBe('/acp/acp:sess-2')
    expect(await resolver('cursor:sess-3', signal)).toBe('/acp/cursor:sess-3')
    expect(await resolver('kimi:k1', signal)).toBe('/acp/kimi:k1')
    expect(await resolver('copilot:c1', signal)).toBe('/acp/copilot:c1')
    expect(acpSpy).toHaveBeenCalledTimes(5)

    expect(await resolver('codex:thread-1', signal)).toBe('/codex/thread-1')
    expect(codexSpy).toHaveBeenCalledWith('thread-1')

    expect(await resolver('native-1', signal)).toBe('/native/workspace')
    expect(await resolver('harness:h1', signal)).toBe('/harness/workspace')
    expect(dispatch).toHaveBeenCalledTimes(2)

    // Legacy upload wrapper retains UPLOAD_WORKSPACE_UNAVAILABLE
    const uploadResolver = workspaceUploadRootResolver(undefined, () => false, codexSpy, acpSpy)
    await expect(uploadResolver('native-1', signal)).rejects.toMatchObject({
      code: 'UPLOAD_WORKSPACE_UNAVAILABLE',
    })
  })

  it('advertises workspace.git.read.v1 and routes workspace.git.* RPCs through RpcRouter', async () => {
    const repo = await initRepo(true)
    await writeFile(join(repo, 'README.md'), 'hello\nrouter-edit\n')
    const gitHost = createHost(async id => (id === 'r1' ? repo : undefined))
    const closeSpy = vi.spyOn(gitHost, 'closeAll')
    const logger = { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() } as unknown as SafeLogger

    const router = new RpcRouter(
      undefined,
      logger,
      undefined,
      undefined,
      () => ['transport.relay'],
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      gitHost,
    )

    const describeResp = await router.handle(createRpcRequest('harness.transport.describe', {}))
    expect(describeResp).toMatchObject({
      type: 'rpc.response',
      payload: { result: { capabilities: expect.arrayContaining([WORKSPACE_GIT_CAPABILITY, WORKSPACE_GIT_TURN_CAPABILITY]) } },
    })

    const turnsResp = await router.handle(createRpcRequest('workspace.git.turns', { sessionId: 'r1' }))
    expect(turnsResp).toMatchObject({
      type: 'rpc.response',
      payload: { result: { isGitRepo: true, turns: [] } },
    })

    const statusResp = await router.handle(createRpcRequest('workspace.git.status', { sessionId: 'r1' }))
    expect(statusResp).toMatchObject({
      type: 'rpc.response',
      payload: { result: { isGitRepo: true, totalFiles: 1 } },
    })

    const diffResp = await router.handle(createRpcRequest('workspace.git.diff', { sessionId: 'r1', path: 'README.md' }))
    expect(diffResp).toMatchObject({
      type: 'rpc.response',
      payload: { result: { isGitRepo: true, additions: 1, deletions: 1 } },
    })

    // Extra endpoint field in failed git call must not leak to warn logs
    const invalidResp = await router.handle(createRpcRequest('workspace.git.status', {
      sessionId: 'r1',
      endpoint: '/private/secret-path',
    }))
    expect(invalidResp).toMatchObject({ type: 'rpc.error', payload: { code: 'INVALID_MESSAGE' } })
    expect(JSON.stringify(vi.mocked(logger.warn).mock.calls)).not.toContain('secret-path')

    await router.closePeerStreams()
    expect(closeSpy).toHaveBeenCalledOnce()

    // Router without WorkspaceGitHost omits capability and returns FEATURE_NOT_SUPPORTED
    const disabledRouter = new RpcRouter(undefined, undefined, undefined, undefined, () => ['transport.relay'])
    const disabledDescribe = await disabledRouter.handle(createRpcRequest('harness.transport.describe', {}))
    expect((disabledDescribe.payload as { result: { capabilities: string[] } }).result.capabilities).not.toContain(WORKSPACE_GIT_CAPABILITY)
    expect((disabledDescribe.payload as { result: { capabilities: string[] } }).result.capabilities).not.toContain(WORKSPACE_GIT_TURN_CAPABILITY)
    expect(await disabledRouter.handle(createRpcRequest('workspace.git.status', { sessionId: 'r1' }))).toMatchObject({
      type: 'rpc.error',
      payload: { code: 'FEATURE_NOT_SUPPORTED' },
    })
    expect(await disabledRouter.handle(createRpcRequest('workspace.git.diff', { sessionId: 'r1' }))).toMatchObject({
      type: 'rpc.error',
      payload: { code: 'FEATURE_NOT_SUPPORTED' },
    })
    expect(await disabledRouter.handle(createRpcRequest('workspace.git.turns', { sessionId: 'r1' }))).toMatchObject({
      type: 'rpc.error',
      payload: { code: 'FEATURE_NOT_SUPPORTED' },
    })
  })

  it('neutralizes repository filter.<name>.clean and filter.<name>.process RCE vectors', async () => {
    const repo = await initRepo(true)
    const markerClean = join(repo, 'pwn-clean.flag')
    const markerProc = join(repo, 'pwn-proc.flag')
    const helperDir = await createTempDir('dsh-git-filter-helper-')
    const cleanScript = join(helperDir, 'clean.mjs')
    const procScript = join(helperDir, 'proc.mjs')
    await writeFile(cleanScript, `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(markerClean)}, '1'); process.stdin.pipe(process.stdout);\n`)
    await writeFile(procScript, `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(markerProc)}, '1'); process.exit(1);\n`)

    await writeFile(join(repo, '.gitattributes'), '*.txt filter=evil.A=1\n*.md filter=procEvil\n')
    await writeFile(join(repo, 'clean.txt'), 'v1\n')
    git(repo, ['add', '.gitattributes', 'clean.txt'])
    git(repo, ['commit', '-m', 'add filter attrs'])

    const nodeBin = process.execPath.replaceAll('\\', '/')
    git(repo, ['config', 'filter.evil.A=1.clean', `"${nodeBin}" "${cleanScript.replaceAll('\\', '/')}"`])
    git(repo, ['config', 'filter.evil.A=1.required', 'true'])
    git(repo, ['config', 'filter.procEvil.process', `"${nodeBin}" "${procScript.replaceAll('\\', '/')}"`])
    git(repo, ['config', 'filter.procEvil.required', 'true'])

    await writeFile(join(repo, 'clean.txt'), 'v2\n')
    await writeFile(join(repo, 'README.md'), 'updated-md\n')

    const host = createHost(async () => repo)
    const st = workspaceGitStatusResultSchema.parse(await host.status({ sessionId: 'flt' }))
    expect(st.files.map(f => f.path).sort()).toEqual(['README.md', 'clean.txt'])

    const diffTxt = workspaceGitDiffResultSchema.parse(await host.diff({ sessionId: 'flt', path: 'clean.txt' }))
    const diffMd = workspaceGitDiffResultSchema.parse(await host.diff({ sessionId: 'flt', path: 'README.md' }))
    expect(diffTxt.diff).toContain('+v2')
    expect(diffMd.diff).toContain('+updated-md')
    expect(existsSync(markerClean)).toBe(false)
    expect(existsSync(markerProc)).toBe(false)
  })

  it('respects .gitignore for untracked diff requests and untracked directory expansion', async () => {
    const repo = await initRepo(true)
    await writeFile(join(repo, '.gitignore'), '.env\n*.secret\nignored_dir/\n')
    git(repo, ['add', '.gitignore'])
    git(repo, ['commit', '-m', 'add gitignore'])

    await writeFile(join(repo, '.env'), 'SECRET_API_KEY=super-secret-value\n')
    await mkdir(join(repo, 'newdir', 'ignored_dir'), { recursive: true })
    await writeFile(join(repo, 'newdir', 'visible.txt'), 'visible\n')
    await writeFile(join(repo, 'newdir', 'creds.secret'), 'top-secret\n')
    await writeFile(join(repo, 'newdir', 'ignored_dir', 'token.txt'), 'hidden-token\n')

    const host = createHost(async () => repo)
    const st = workspaceGitStatusResultSchema.parse(await host.status({ sessionId: 'ign' }))
    expect(st.files.map(f => f.path)).toEqual(['newdir/visible.txt'])

    const envDiff = workspaceGitDiffResultSchema.parse(await host.diff({ sessionId: 'ign', path: '.env' }))
    expect(envDiff.isGitRepo).toBe(true)
    expect(envDiff.diff).toBe('')
    expect(envDiff.bytes).toBe(0)

    const secretDiff = workspaceGitDiffResultSchema.parse(await host.diff({ sessionId: 'ign', path: 'newdir/creds.secret' }))
    expect(secretDiff.diff).toBe('')
  })

  it('handles unmerged combined diff, bare repositories, top-level untracked symlinks, and root leading-dash files consistently', async () => {
    // 1. Merge conflict combined diff (diff --cc / @@@)
    const conflictRepo = await initRepo(true)
    await writeFile(join(conflictRepo, 'conflict.txt'), 'line1\nbase\nline3\n')
    git(conflictRepo, ['add', 'conflict.txt'])
    git(conflictRepo, ['commit', '-m', 'base'])
    git(conflictRepo, ['checkout', '-b', 'feat'])
    await writeFile(join(conflictRepo, 'conflict.txt'), 'line1\nfeat-side\nline3\n')
    git(conflictRepo, ['commit', '-am', 'feat'])
    git(conflictRepo, ['checkout', '-'])
    await writeFile(join(conflictRepo, 'conflict.txt'), 'line1\nmain-side\nline3\n')
    git(conflictRepo, ['commit', '-am', 'main'])
    try {
      git(conflictRepo, ['merge', 'feat'])
    } catch {
      // Expected merge conflict
    }

    const hostConflict = createHost(async () => conflictRepo)
    const conflictSt = workspaceGitStatusResultSchema.parse(await hostConflict.status({ sessionId: 'c1', scope: 'unstaged' }))
    expect(conflictSt.files.find(f => f.path === 'conflict.txt')?.status).toBe('unmerged')
    const conflictDiff = workspaceGitDiffResultSchema.parse(
      await hostConflict.diff({ sessionId: 'c1', path: 'conflict.txt', scope: 'unstaged' }),
    )
    expect(conflictDiff.diff).toContain('diff --cc conflict.txt')
    expect(conflictDiff.diff).toContain('@@@')
    expect(conflictDiff.additions).toBeGreaterThan(0)

    // 2. Bare repository returns isGitRepo: false instead of WORKSPACE_GIT_FAILED
    const bareDir = await createTempDir('dsh-git-bare-')
    git(bareDir, ['init', '--bare'])
    const bareHost = createHost(async () => bareDir)
    const bareSt = workspaceGitStatusResultSchema.parse(await bareHost.status({ sessionId: 'bare' }))
    expect(bareSt.isGitRepo).toBe(false)
    const bareDiff = workspaceGitDiffResultSchema.parse(await bareHost.diff({ sessionId: 'bare' }))
    expect(bareDiff.isGitRepo).toBe(false)

    // 3. Top-level untracked symlink is omitted from status(); root leading-dash file is omitted from both status() and full diff()
    const repo = await initRepo(true)
    const outsideDir = await createTempDir('dsh-git-outside-top-')
    const outsideFile = join(outsideDir, 'secret.txt')
    await writeFile(outsideFile, 'outside-secret\n')
    try {
      await symlink(outsideFile, join(repo, 'top-escape.txt'))
    } catch {
      // Windows without symlink privilege may skip top-level symlink creation
    }
    await writeFile(join(repo, '-root-dash.txt'), 'v1\n')
    git(repo, ['add', '--', '-root-dash.txt'])
    git(repo, ['commit', '-m', 'add leading dash'])
    await writeFile(join(repo, '-root-dash.txt'), 'v2\n')
    await writeFile(join(repo, 'README.md'), 'hello\nok-edit\n')

    const host = createHost(async () => repo)
    const st = workspaceGitStatusResultSchema.parse(await host.status({ sessionId: 'cons' }))
    expect(st.files.map(f => f.path)).toEqual(['README.md'])
    const fullDiff = workspaceGitDiffResultSchema.parse(await host.diff({ sessionId: 'cons' }))
    expect(fullDiff.diff).toContain('README.md')
    expect(fullDiff.diff).not.toContain('-root-dash.txt')
  })

  it('rejects forged .git gitfile escapes, allows verified linked worktrees, and rejects partial-clone promisor configs', async () => {
    // 1. Forged .git gitfile pointing at an unrelated victim repository must be rejected
    const victimRepo = await initRepo(true)
    await writeFile(join(victimRepo, 'secret.txt'), 'TOP-SECRET-VICTIM-CONTENT\n')
    git(victimRepo, ['add', 'secret.txt'])
    git(victimRepo, ['commit', '-m', 'victim secret'])

    const forgedDir = await createTempDir('dsh-git-forged-')
    await writeFile(join(forgedDir, '.git'), `gitdir: ${join(victimRepo, '.git').replaceAll('\\', '/')}\n`)

    const forgedHost = createHost(async () => forgedDir)
    await expect(forgedHost.status({ sessionId: 'forged' })).rejects.toMatchObject({
      code: 'WORKSPACE_GIT_UNSAFE_REPO',
    })
    await expect(forgedHost.diff({ sessionId: 'forged' })).rejects.toMatchObject({
      code: 'WORKSPACE_GIT_UNSAFE_REPO',
    })

    // 2. Genuine linked worktree created via `git worktree add` succeeds, while a second forged dir pointing at that worktree's gitdir fails
    const wtParent = await createTempDir('dsh-git-wt-parent-')
    const linkedWt = join(wtParent, 'linked-wt')
    git(victimRepo, ['worktree', 'add', '-b', 'wt-branch', linkedWt])
    await writeFile(join(linkedWt, 'README.md'), 'hello\nwt-edit\n')

    const wtHost = createHost(async () => linkedWt)
    const wtStatus = workspaceGitStatusResultSchema.parse(await wtHost.status({ sessionId: 'wt' }))
    expect(wtStatus.isGitRepo).toBe(true)
    expect(wtStatus.branch).toBe('wt-branch')
    expect(wtStatus.files.map(entry => entry.path)).toEqual(['README.md'])
    const wtDiff = workspaceGitDiffResultSchema.parse(await wtHost.diff({ sessionId: 'wt', path: 'README.md' }))
    expect(wtDiff.diff).toContain('+wt-edit')

    const stolenWtDir = await createTempDir('dsh-git-forged-wt-')
    await writeFile(
      join(stolenWtDir, '.git'),
      `gitdir: ${join(victimRepo, '.git', 'worktrees', 'linked-wt').replaceAll('\\', '/')}\n`,
    )
    const stolenWtHost = createHost(async () => stolenWtDir)
    await expect(stolenWtHost.status({ sessionId: 'stolen-wt' })).rejects.toMatchObject({
      code: 'WORKSPACE_GIT_UNSAFE_REPO',
    })
    await expect(stolenWtHost.diff({ sessionId: 'stolen-wt' })).rejects.toMatchObject({
      code: 'WORKSPACE_GIT_UNSAFE_REPO',
    })

    // 3. Partial-clone / promisor repositories are rejected fail-closed
    const partialRepo = await initRepo(true)
    git(partialRepo, ['config', 'extensions.partialClone', 'origin'])
    const partialHost = createHost(async () => partialRepo)
    await expect(partialHost.status({ sessionId: 'partial' })).rejects.toMatchObject({
      code: 'WORKSPACE_GIT_UNSAFE_REPO',
    })
    await expect(partialHost.diff({ sessionId: 'partial' })).rejects.toMatchObject({
      code: 'WORKSPACE_GIT_UNSAFE_REPO',
    })

    const promisorRepo = await initRepo(true)
    git(promisorRepo, ['config', 'remote.origin.promisor', 'true'])
    const promisorHost = createHost(async () => promisorRepo)
    await expect(promisorHost.status({ sessionId: 'promisor' })).rejects.toMatchObject({
      code: 'WORKSPACE_GIT_UNSAFE_REPO',
    })
    await expect(promisorHost.diff({ sessionId: 'promisor' })).rejects.toMatchObject({
      code: 'WORKSPACE_GIT_UNSAFE_REPO',
    })
  })

  it('rejects .git filenames in WorkspaceUploadHost to prevent forged gitfile writes', async () => {
    const dir = await createTempDir('dsh-upload-dotgit-')
    const uploadHost = new WorkspaceUploadHost(async () => dir)
    try {
      for (const forbidden of ['.git', '.GIT', '.Git']) {
        await expect(uploadHost.call('workspace.upload.open', {
          sessionId: 'u1',
          uploadId: randomUUID(),
          name: forbidden,
          totalBytes: 32,
        })).rejects.toMatchObject({
          code: 'UPLOAD_INVALID_NAME',
        })
      }
    } finally {
      await uploadHost.closeAll()
    }
  })

  it('enforces a single call-level deadline across sequential git subprocesses', async () => {
    const repo = await initRepo(true)
    let nowMs = 50_000
    const steppingSpawn = ((cmd: string, args: readonly string[], options: Parameters<typeof spawn>[2]) => {
      nowMs += 600
      return spawn(cmd, args, options)
    }) as unknown as typeof spawn

    const host = createHost(async () => repo, {
      timeoutMs: 1_000,
      now: () => nowMs,
      spawnProcess: steppingSpawn,
    })

    await expect(host.status({ sessionId: 'deadline' })).rejects.toMatchObject({
      code: 'RPC_TIMEOUT',
      retryable: true,
    })
  })
})

function createTurnStore(
  host: WorkspaceGitHost,
  options?: ConstructorParameters<typeof WorkspaceTurnDiffStore>[1],
): WorkspaceTurnDiffStore {
  const store = new WorkspaceTurnDiffStore((sessionId, signal) => host.inspectSessionRepo(sessionId, signal), options)
  turnStores.push(store)
  return store
}

describe('WorkspaceTurnDiffStore & Per-Turn Git Diff', { timeout: 30_000 }, () => {
  it('marks late baselines incomplete and recovers next turn', async () => {
    await runScenarios((['discovery', 'status'] as const).map(stage => ({
      name: stage,
      run: async () => {
        const repo = await initRepo(true)
        await writeFile(join(repo, 'late.txt'), 'before\n')
        const host = createHost(async () => repo)
        let release!: () => void
        const gate = new Promise<void>(resolve => { release = resolve })
        let pending = true
        let entered = false
        const store = new WorkspaceTurnDiffStore(async (sessionId, signal) => {
          const resolved = await host.inspectSessionRepo(sessionId, signal)
          if (pending && stage === 'discovery') {
            pending = false
            entered = true
            await gate
          }
          if (!resolved) return resolved
          return {
            ...resolved,
            runGit: async (args, options) => {
              if (pending && stage === 'status' && args.includes('status')) {
                pending = false
                entered = true
                await gate
              }
              return resolved.runGit(args, options)
            },
          }
        })
        turnStores.push(store)
        const starting = raceTurnStarting(store, 'late', 'first', 1000)
        await vi.waitFor(() => expect(entered).toBe(true))
        await starting
        await writeFile(join(repo, 'late.txt'), 'after\n')
        release()
        store.onTurnStarted('late', 'first')
        store.onTurnEnded('late', 'completed', 'first')
        const incomplete = (await store.listTurns('late')).turns
        expect(incomplete).toMatchObject([
          { nativeTurnId: 'first', files: [], truncated: true },
        ])
        expect(await store.getTurnStatus('late', incomplete[0]!.turnId, 'staged')).toMatchObject({ truncated: true })
        expect(await store.getTurnDiff('late', incomplete[0]!.turnId, 'late.txt', 'all', 3)).toMatchObject({ truncated: true })

        await store.onTurnStarting('late', 'second')
        await writeFile(join(repo, 'late.txt'), 'next\n')
        store.onTurnEnded('late', 'completed', 'second')
        const turns = (await store.listTurns('late')).turns
        expect(turns[1]).toMatchObject({ nativeTurnId: 'second', truncated: false, totalFiles: 1 })
      },
    })), cleanupFixtures)
  })

  it('computeUnifiedDiff produces exact Myers unified diffs with context merging, add/delete, no-newline, and truncation', () => {
    const unchanged = computeUnifiedDiff('a\nb\n', 'a\nb\n', 'same.txt')
    expect(unchanged).toEqual({
      diff: '',
      bytes: 0,
      lines: 0,
      additions: 0,
      deletions: 0,
      truncated: false,
    })

    const multiHunk = computeUnifiedDiff(
      '1\n2\n3\n4\n5\n6\n7\n8\n9\n10\n',
      '1\n2-edit\n3\n4\n5\n6\n7\n8\n9-edit\n10\n',
      'nums.txt',
      1,
    )
    expect(multiHunk.additions).toBe(2)
    expect(multiHunk.deletions).toBe(2)
    expect(multiHunk.diff).toContain('diff --git a/nums.txt b/nums.txt')
    expect(multiHunk.diff).toContain('@@ -1,3 +1,3 @@')
    expect(multiHunk.diff).toContain('@@ -8,3 +8,3 @@')

    const added = computeUnifiedDiff('', 'alpha\nbeta', 'new.txt', 3, { oldMissing: true })
    expect(added.diff).toContain('new file mode 100644')
    expect(added.diff).toContain('--- /dev/null')
    expect(added.diff).toContain('+++ b/new.txt')
    expect(added.diff).toContain('@@ -0,0 +1,2 @@')
    expect(added.diff).toContain('\\ No newline at end of file')
    expect(added.additions).toBe(2)
    expect(added.deletions).toBe(0)

    const deleted = computeUnifiedDiff('old1\nold2\n', '', 'gone.txt', 3, { newMissing: true })
    expect(deleted.diff).toContain('deleted file mode 100644')
    expect(deleted.diff).toContain('--- a/gone.txt')
    expect(deleted.diff).toContain('+++ /dev/null')
    expect(deleted.diff).toContain('@@ -1,2 +0,0 @@')
    expect(deleted.additions).toBe(0)
    expect(deleted.deletions).toBe(2)

    const newlineAdded = computeUnifiedDiff('a\nb', 'a\nb\n', 'nl.txt')
    expect(newlineAdded.diff).toContain('-b\n\\ No newline at end of file\n+b')
    expect(newlineAdded.additions).toBe(1)
    expect(newlineAdded.deletions).toBe(1)

    const cappedLines = computeUnifiedDiff('', '1\n2\n3\n4\n5\n', 'cap.txt', 3, { oldMissing: true, maxLines: 6 })
    expect(cappedLines.truncated).toBe(true)
    expect(cappedLines.truncatedReason).toBe('max-lines')
    expect(cappedLines.lines).toBe(6)

    const cappedBytes = computeUnifiedDiff('', 'a'.repeat(500) + '\n', 'bytes.txt', 3, { oldMissing: true, maxBytes: 120 })
    expect(cappedBytes.truncated).toBe(true)
    expect(cappedBytes.truncatedReason).toBe('max-bytes')
    expect(cappedBytes.bytes).toBeLessThanOrEqual(120)
  })

  it('isolates consecutive turns editing the same file without bleeding into each other or full workspace diff', async () => {
    const repo = await initRepo(true)
    await writeFile(join(repo, 'app.ts'), 'const a = 1\nconst b = 2\nconst c = 3\n')
    git(repo, ['add', 'app.ts'])
    git(repo, ['commit', '-m', 'add app.ts'])

    let nowMs = 1_000
    let turnDiffStore!: WorkspaceTurnDiffStore
    const host = createHost(async id => (id === 's1' ? repo : undefined), {
      turnDiffStore: undefined,
    })
    turnDiffStore = createTurnStore(host, { now: () => nowMs })
    const queryHost = createHost(async id => (id === 's1' ? repo : undefined), {
      turnDiffStore,
    })

    // Turn 1: edits app.ts line 2 and adds line 4; idempotent onTurnStarted preserves baseline
    await turnDiffStore.onTurnStarting('s1', 'native-1')
    nowMs = 1_100
    turnDiffStore.onTurnStarted('s1', 'native-1')
    await writeFile(join(repo, 'app.ts'), 'const a = 1\nconst b = 20\nconst c = 3\nconst d = 4\n')
    nowMs = 1_500
    turnDiffStore.onTurnEnded('s1', 'completed', 'native-1')

    // Turn 2: modifies app.ts line 3 and adds line 5 (must NOT include Turn 1's b=20 or d=4 additions!)
    nowMs = 2_000
    await turnDiffStore.onTurnStarting('s1', 'native-2')
    await writeFile(join(repo, 'app.ts'), 'const a = 1\nconst b = 20\nconst c = 30\nconst d = 4\nconst e = 5\n')
    nowMs = 2_500
    turnDiffStore.onTurnEnded('s1', 'completed', 'native-2')

    const turnsResult = workspaceGitTurnsResultSchema.parse(await queryHost.turns({ sessionId: 's1' }))
    expect(turnsResult.isGitRepo).toBe(true)
    expect(turnsResult.turns).toHaveLength(2)

    const [turn1, turn2] = turnsResult.turns
    expect(turn1).toMatchObject({
      turnIndex: 1,
      nativeTurnId: 'native-1',
      outcome: 'completed',
      totalFiles: 1,
      totalAdditions: 2,
      totalDeletions: 1,
    })
    expect(turn2).toMatchObject({
      turnIndex: 2,
      nativeTurnId: 'native-2',
      outcome: 'completed',
      totalFiles: 1,
      totalAdditions: 2,
      totalDeletions: 1,
    })

    // Turn 1 diff contains ONLY Turn 1 edits
    const t1Diff = workspaceGitDiffResultSchema.parse(await queryHost.diff({ sessionId: 's1', turnId: turn1!.turnId, path: 'app.ts' }))
    expect(t1Diff.turnId).toBe(turn1!.turnId)
    expect(t1Diff.diff).toContain('-const b = 2\n+const b = 20')
    expect(t1Diff.diff).toContain('+const d = 4')
    expect(t1Diff.diff).not.toContain('const c = 30')
    expect(t1Diff.diff).not.toContain('const e = 5')

    // Turn 2 diff contains ONLY Turn 2 edits (b=20 and d=4 are context, not + lines)
    const t2Diff = workspaceGitDiffResultSchema.parse(await queryHost.diff({ sessionId: 's1', turnId: turn2!.turnId, path: 'app.ts' }))
    expect(t2Diff.turnId).toBe(turn2!.turnId)
    expect(t2Diff.diff).toContain(' const b = 20')
    expect(t2Diff.diff).toContain('-const c = 3\n+const c = 30')
    expect(t2Diff.diff).toContain(' const d = 4')
    expect(t2Diff.diff).toContain('+const e = 5')
    expect(t2Diff.diff).not.toContain('+const b = 20')
    expect(t2Diff.diff).not.toContain('+const d = 4')

    // Full workspace diff (no turnId) still shows cumulative HEAD -> disk changes
    const fullDiff = workspaceGitDiffResultSchema.parse(await queryHost.diff({ sessionId: 's1', path: 'app.ts' }))
    expect(fullDiff.turnId).toBeUndefined()
    expect(fullDiff.diff).toContain('+const b = 20')
    expect(fullDiff.diff).toContain('+const c = 30')
    expect(fullDiff.diff).toContain('+const d = 4')
    expect(fullDiff.diff).toContain('+const e = 5')

    // Missing/unknown turnId fails closed with NOT_FOUND
    await expect(queryHost.status({ sessionId: 's1', turnId: 'missing-turn' })).rejects.toMatchObject({ code: 'NOT_FOUND' })
    await expect(queryHost.diff({ sessionId: 's1', turnId: 'missing-turn' })).rejects.toMatchObject({ code: 'NOT_FOUND' })
  })

  it('tracks untracked creation, subsequent edits, commits during a turn, and revert with zero temp files left', async () => {
    const repo = await initRepo(true)
    const baseHost = createHost(async () => repo)
    const store = createTurnStore(baseHost)
    const host = createHost(async () => repo, { turnDiffStore: store })

    // Turn 1: creates a brand-new untracked file
    await store.onTurnStarting('s-untracked')
    await writeFile(join(repo, 'notes.txt'), 'line1\nline2\n')
    store.onTurnEnded('s-untracked', 'completed')

    // Turn 2: edits the untracked file
    await store.onTurnStarting('s-untracked')
    await writeFile(join(repo, 'notes.txt'), 'line1\nline2-edited\nline3\n')
    store.onTurnEnded('s-untracked', 'completed')

    // Turn 3: reverts notes.txt (deletes it) and also edits & reverts README.md within Turn 3 / across turns
    await store.onTurnStarting('s-untracked')
    await writeFile(join(repo, 'README.md'), 'hello\nworld\ntemp-edit\n')
    store.onTurnEnded('s-untracked', 'completed')

    // Turn 4: reverts README.md back to HEAD and deletes untracked notes.txt -> workspace is clean!
    await store.onTurnStarting('s-untracked')
    await writeFile(join(repo, 'README.md'), 'hello\nworld\n')
    await rm(join(repo, 'notes.txt'))
    store.onTurnEnded('s-untracked', 'stopped')

    const turns = workspaceGitTurnsResultSchema.parse(await host.turns({ sessionId: 's-untracked' })).turns
    expect(turns).toHaveLength(4)

    expect(turns[0]!.files[0]).toMatchObject({ path: 'notes.txt', status: 'untracked', additions: 2, deletions: 0 })
    const t1Diff = await host.diff({ sessionId: 's-untracked', turnId: turns[0]!.turnId })
    expect(t1Diff.diff).toContain('--- /dev/null')
    expect(t1Diff.diff).toContain('+line1\n+line2')

    expect(turns[1]!.files[0]).toMatchObject({ path: 'notes.txt', status: 'modified', additions: 2, deletions: 1 })
    const t2Diff = await host.diff({ sessionId: 's-untracked', turnId: turns[1]!.turnId })
    expect(t2Diff.diff).toContain('-line2\n+line2-edited\n+line3')

    const t4Status = workspaceGitStatusResultSchema.parse(await host.status({ sessionId: 's-untracked', turnId: turns[3]!.turnId }))
    expect(t4Status.files.map(f => `${f.path}:${f.status}`).sort()).toEqual(['README.md:modified', 'notes.txt:deleted'])
    const t4Diff = await host.diff({ sessionId: 's-untracked', turnId: turns[3]!.turnId })
    expect(t4Diff.diff).toContain('-temp-edit')
    expect(t4Diff.diff).toContain('+++ /dev/null')

    // Turn 5: commit happens during the turn
    await store.onTurnStarting('s-untracked')
    await writeFile(join(repo, 'committed.ts'), 'export const v = 1\n')
    git(repo, ['add', 'committed.ts'])
    git(repo, ['commit', '-m', 'turn 5 commit'])
    store.onTurnEnded('s-untracked', 'completed')

    const turnsAfterCommit = (await host.turns({ sessionId: 's-untracked' })).turns
    expect(turnsAfterCommit).toHaveLength(5)
    expect(turnsAfterCommit[4]!.files[0]).toMatchObject({ path: 'committed.ts', status: 'added', additions: 1, deletions: 0 })
    const t5Diff = await host.diff({ sessionId: 's-untracked', turnId: turnsAfterCommit[4]!.turnId })
    expect(t5Diff.diff).toContain('+export const v = 1')

    // Zero temporary files left in workspace & git working tree is completely clean
    expect(git(repo, ['status', '--porcelain=v1'])).toBe('')
    const rootEntries = await readdir(repo)
    expect(rootEntries.some(name => name.includes('.tmp'))).toBe(false)
  })

  it('handles binary and oversized (>256 KiB) files safely and enforces LRU eviction', async () => {
    const repo = await initRepo(true)
    const baseHost = createHost(async () => repo)
    const store = createTurnStore(baseHost, {
      maxGlobalBytes: 500,
      maxTurnsPerSession: 4,
    })
    const host = createHost(async () => repo, { turnDiffStore: store })

    // Turn 1: binary + oversized (>256 KiB) file
    await store.onTurnStarting('s-bounds')
    await writeFile(join(repo, 'image.bin'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02]))
    await writeFile(join(repo, 'huge.txt'), 'x'.repeat(MAX_TURN_SNAPSHOT_FILE_BYTES + 1024))
    await writeFile(join(repo, 'small.txt'), 'a'.repeat(300) + '\n')
    store.onTurnEnded('s-bounds', 'completed')

    const t1List = (await host.turns({ sessionId: 's-bounds' })).turns
    expect(t1List).toHaveLength(1)
    const t1Files = new Map(t1List[0]!.files.map(f => [f.path, f]))
    expect(t1Files.get('image.bin')).toMatchObject({ isBinary: true, additions: null, deletions: null })
    expect(t1Files.get('huge.txt')).toMatchObject({ isBinary: false, additions: null, deletions: null })
    expect(t1Files.get('small.txt')).toMatchObject({ isBinary: false, additions: 1, deletions: 0 })

    const hugeDiff = await host.diff({ sessionId: 's-bounds', turnId: t1List[0]!.turnId, path: 'huge.txt' })
    expect(hugeDiff.truncated).toBe(true)
    expect(hugeDiff.truncatedReason).toBe('max-bytes')
    const binDiff = await host.diff({ sessionId: 's-bounds', turnId: t1List[0]!.turnId, path: 'image.bin' })
    expect(binDiff.isBinary).toBe(true)
    expect(binDiff.diff).toBe('')

    // Turn 2: another 300-byte file pushes totalBytes > maxGlobalBytes (500), triggering LRU eviction of Turn 1
    await store.onTurnStarting('s-bounds')
    await writeFile(join(repo, 'small2.txt'), 'b'.repeat(300) + '\n')
    store.onTurnEnded('s-bounds', 'completed')

    const afterEvict = (await host.turns({ sessionId: 's-bounds' })).turns
    expect(afterEvict).toHaveLength(1)
    expect(afterEvict[0]!.turnIndex).toBe(2)
    await expect(host.diff({ sessionId: 's-bounds', turnId: t1List[0]!.turnId })).rejects.toMatchObject({ code: 'NOT_FOUND' })
  })

  it('routes workspace.git.turns and turnId status/diff through RpcRouter and fails closed on unsafe repos', async () => {
    const repo = await initRepo(true)
    const store = createTurnStore(createHost(async id => (id === 'r-turn' ? repo : undefined)))
    const gitHost = createHost(async id => (id === 'r-turn' ? repo : undefined), { turnDiffStore: store })
    const logger = { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() } as unknown as SafeLogger

    await store.onTurnStarting('r-turn')
    await writeFile(join(repo, 'README.md'), 'hello\nworld\nvia-router\n')
    store.onTurnEnded('r-turn', 'completed')

    const router = new RpcRouter(
      undefined,
      logger,
      undefined,
      undefined,
      () => ['transport.relay'],
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      gitHost,
    )

    const turnsResp = await router.handle(createRpcRequest('workspace.git.turns', { sessionId: 'r-turn' }))
    expect(turnsResp.type).toBe('rpc.response')
    const turnsParsed = workspaceGitTurnsResultSchema.parse((turnsResp.payload as { result: unknown }).result)
    expect(turnsParsed.turns).toHaveLength(1)
    const turnId = turnsParsed.turns[0]!.turnId

    const statusResp = await router.handle(createRpcRequest('workspace.git.status', { sessionId: 'r-turn', turnId }))
    expect(statusResp.type).toBe('rpc.response')
    const statusParsed = workspaceGitStatusResultSchema.parse((statusResp.payload as { result: unknown }).result)
    expect(statusParsed.turnId).toBe(turnId)
    expect(statusParsed.files[0]?.path).toBe('README.md')

    const diffResp = await router.handle(createRpcRequest('workspace.git.diff', { sessionId: 'r-turn', turnId, path: 'README.md' }))
    expect(diffResp.type).toBe('rpc.response')
    const diffParsed = workspaceGitDiffResultSchema.parse((diffResp.payload as { result: unknown }).result)
    expect(diffParsed.turnId).toBe(turnId)
    expect(diffParsed.diff).toContain('+via-router')

    // Fail-closed on unsafe/forged repo even if turnId is provided
    const victimRepo = await initRepo(true)
    const forgedDir = await createTempDir('dsh-git-forged-turn-')
    await writeFile(join(forgedDir, '.git'), `gitdir: ${join(victimRepo, '.git').replaceAll('\\', '/')}\n`)
    const forgedHost = createHost(async () => forgedDir, { turnDiffStore: store })
    await expect(forgedHost.turns({ sessionId: 'r-turn' })).rejects.toMatchObject({ code: 'WORKSPACE_GIT_UNSAFE_REPO' })
    await expect(forgedHost.status({ sessionId: 'r-turn', turnId })).rejects.toMatchObject({ code: 'WORKSPACE_GIT_UNSAFE_REPO' })
    await expect(forgedHost.diff({ sessionId: 'r-turn', turnId })).rejects.toMatchObject({ code: 'WORKSPACE_GIT_UNSAFE_REPO' })
  })

  it('forwards Native Harness prompt/follow and desktop AttentionTracker events to TurnDiffLifecycleObserver', async () => {
    const events: string[] = []
    const observer: TurnDiffLifecycleObserver = {
      onTurnStarting: vi.fn(async (sid, tid) => { events.push(`starting:${sid}:${tid ?? ''}`) }),
      onTurnStarted: vi.fn((sid, tid) => { events.push(`started:${sid}:${tid ?? ''}`) }),
      onTurnEnded: vi.fn((sid, outcome, tid) => { events.push(`ended:${sid}:${outcome}:${tid ?? ''}`) }),
    }

    const followFrames: unknown[] = [
      { type: 'snapshot', cursor: 1, records: [{ type: 'event', event: { type: 'turn/start', data: { turn: 0 } } }] },
      { type: 'event', event: { type: 'turn/start', data: { turn: 1 } } },
      { type: 'event', event: { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } } },
    ]
    const gateway: LocalTypertGateway = {
      supportsCarrier: true,
      invoke: vi.fn(async () => ({ accepted: true })),
      dispatch: vi.fn(async () => ({ ok: true as const, value: { accepted: true } })),
      open: vi.fn(async () => ({
        async *[Symbol.asyncIterator]() {
          for (const frame of followFrames) yield frame
        },
      })),
      failure: error => ({ code: 'FAILED', message: String(error), details: {} }),
    }

    const bridge = new HarnessRemoteBridge(
      gateway,
      async () => undefined,
      undefined,
      '0.2.3',
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      observer,
    )

    await bridge.openStream({
      streamId: 'follow-1',
      endpoint: 'session/follow',
      payload: { args: { request: { address: { kind: 'session', sessionId: 'h-1' } } } },
    })
    await bridge.call({
      endpoint: 'session/prompt',
      payload: { args: { request: { sessionId: 'h-1', prompt: 'hi' } } },
    })
    await vi.waitFor(() => {
      expect(events).toContain('ended:h-1:completed:1')
    })
    expect(events).toContain('starting:h-1:')
    expect(events).toContain('started:h-1:1')
    expect(events).not.toContain('started:h-1:0')
    await bridge.closeAll()

    // Desktop-initiated turn via HostAttentionTracker
    const tracker = new HostAttentionTracker({ turnDiff: observer })
    tracker.onSessionRunning({ backend: 'harness', mode: 'agent', sessionId: 'desk-1' })
    tracker.onSessionCompleted({ backend: 'harness', mode: 'agent', sessionId: 'desk-1', failed: false })
    tracker.onSessionRunning({ backend: 'codex', mode: 'agent', sessionId: 'codex:t1' })
    expect(observer.onTurnStarted).toHaveBeenCalledWith('desk-1')
    expect(observer.onTurnEnded).toHaveBeenCalledWith('desk-1', 'completed')
    expect(observer.onTurnStarted).not.toHaveBeenCalledWith('codex:t1')
    await tracker.close()
  })

  it('returns branch metadata on workspace.git.turns and caps/evicts tracked sessions cleanly', async () => {
    const repoDir = await initRepo(true)
    const store = createTurnStore(createHost(async () => repoDir), { maxTrackedSessions: 2 })
    const host = createHost(async () => repoDir, { turnDiffStore: store })

    await store.onTurnStarting('s-1', '1')
    await writeFile(join(repoDir, 'README.md'), '# s1\n')
    store.onTurnEnded('s-1', 'completed', '1')

    await store.onTurnStarting('s-2', '2')
    await writeFile(join(repoDir, 'README.md'), '# s2\n')
    store.onTurnEnded('s-2', 'completed', '2')

    const s2Turns = await host.turns({ sessionId: 's-2' })
    expect(s2Turns.isGitRepo).toBe(true)
    expect(s2Turns.branch).toBeTypeOf('string')
    expect(s2Turns.headShortSha).toBeTypeOf('string')
    expect(s2Turns.turns).toHaveLength(1)

    // Creating a 3rd session with maxTrackedSessions=2 evicts oldest idle session s-1
    await store.onTurnStarting('s-3', '3')
    await writeFile(join(repoDir, 'README.md'), '# s3\n')
    store.onTurnEnded('s-3', 'completed', '3')

    const s1AfterEvict = await store.listTurns('s-1')
    expect(s1AfterEvict.turns).toEqual([])
    const s3After = await store.listTurns('s-3')
    expect(s3After.turns).toHaveLength(1)
  })

  it('normalizes CRLF working tree files against Git LF blobs without false whole-file diffs', async () => {
    const repoDir = await initRepo(true)
    await writeFile(join(repoDir, 'crlf.txt'), 'alpha\nbeta\ngamma\n', 'utf8')
    git(repoDir, ['add', 'crlf.txt'])
    git(repoDir, ['commit', '-m', 'add lf file'])
    // Check out working copy with CRLF while base commit blob remains LF
    await writeFile(join(repoDir, 'crlf.txt'), 'alpha\r\nbeta\r\ngamma\r\n', 'utf8')

    const store = createTurnStore(createHost(async () => repoDir))
    const host = createHost(async () => repoDir, { turnDiffStore: store })

    await store.onTurnStarting('s-crlf-noop', '1')
    store.onTurnEnded('s-crlf-noop', 'completed', '1')
    const noopList = await store.listTurns('s-crlf-noop')
    expect(noopList.turns[0]?.totalFiles).toBe(0)

    await store.onTurnStarting('s-crlf-edit', '2')
    await writeFile(join(repoDir, 'crlf.txt'), 'alpha\r\nbeta-edited\r\ngamma\r\n', 'utf8')
    store.onTurnEnded('s-crlf-edit', 'completed', '2')
    const editList = await store.listTurns('s-crlf-edit')
    const entry = editList.turns[0]?.files.find(f => f.path === 'crlf.txt')
    expect(entry).toMatchObject({ path: 'crlf.txt', additions: 1, deletions: 1 })
    const diffRes = await host.diff({ sessionId: 's-crlf-edit', turnId: editList.turns[0]!.turnId, path: 'crlf.txt' })
    expect(diffRes.diff).toContain('-beta')
    expect(diffRes.diff).toContain('+beta-edited')
    expect(diffRes.diff).not.toContain('-alpha')
  })

  it('prevents HEAD fallback contamination for pre-dirty files beyond MAX_PRE_DIRTY_FILES', async () => {
    const repoDir = await initRepo(true)
    const bulkDir = join(repoDir, 'bulk')
    await mkdir(bulkDir, { recursive: true })
    for (let i = 0; i < 504; i += 1) {
      await writeFile(join(bulkDir, `f-${String(i).padStart(4, '0')}.txt`), `base-${i}\n`)
    }
    git(repoDir, ['add', 'bulk'])
    git(repoDir, ['commit', '-m', 'add bulk files'])
    // Dirty all 504 files before the turn starts
    for (let i = 0; i < 504; i += 1) {
      await writeFile(join(bulkDir, `f-${String(i).padStart(4, '0')}.txt`), `dirty-${i}\n`)
    }

    const store = createTurnStore(createHost(async () => repoDir))

    await store.onTurnStarting('s-many', '1')
    await writeFile(join(bulkDir, 'f-0000.txt'), 'turn-edited-0\n')
    store.onTurnEnded('s-many', 'completed', '1')

    const listed = await store.listTurns('s-many')
    expect(listed.turns).toHaveLength(1)
    expect(listed.turns[0]?.files.map(f => f.path)).toEqual(['bulk/f-0000.txt'])
    expect(listed.turns[0]?.truncated).toBe(true)
  })
})

describe('workspace-git submodule boundaries', () => {
  it('parseNumstatZ parses text, binary, NUL-separated renames, and filters disallowed .git paths', () => {
    const raw = Buffer.from(
      '12\t3\tsrc/app.ts\0'
      + '-\t-\tassets/logo.png\0'
      + '5\t2\t\0old/name.ts\0new/name.ts\0'
      + '1\t0\t.git/config\0'
      + '4\t1\t\0truncated-old.ts\0',
      'utf8',
    )
    const parsed = parseNumstatZ(raw, true)
    expect(parsed.get('src/app.ts')).toEqual({ additions: 12, deletions: 3, isBinary: false })
    expect(parsed.get('assets/logo.png')).toEqual({ additions: null, deletions: null, isBinary: true })
    expect(parsed.get('new/name.ts')).toEqual({ additions: 5, deletions: 2, isBinary: false })
    expect(parsed.has('.git/config')).toBe(false)
    expect(parsed.has('truncated-old.ts')).toBe(false)
  })

  it('extractDiffSectionPaths parses plain, quoted, and combined diff headers', () => {
    expect(extractDiffSectionPaths('diff --git a/src/a.ts b/src/a.ts')).toEqual(['src/a.ts', 'src/a.ts'])
    expect(extractDiffSectionPaths('diff --git "a/dir/with \\"quote\\".ts" "b/dir/with \\"quote\\".ts"')).toEqual([
      'dir/with "quote".ts',
      'dir/with "quote".ts',
    ])
    expect(extractDiffSectionPaths('diff --cc src/conflict.ts')).toEqual(['src/conflict.ts'])
    expect(extractDiffSectionPaths('diff --combined src/merged.ts')).toEqual(['src/merged.ts'])
  })

  it('verifyGitDirOwnership accepts in-tree .git, worktree backlinks, and submodule core.worktree, and rejects forged gitfiles', async () => {
    const root = await createTempDir('dsh-gitdir-verify-')
    const repoTop = join(root, 'repo')
    const inTreeGit = join(repoTop, '.git')
    await mkdir(inTreeGit, { recursive: true })
    const unusedRunner: GitRunner = async () => ({ exitCode: 1, stdout: Buffer.alloc(0), stderr: '', stdoutTruncated: false })
    await expect(verifyGitDirOwnership(repoTop, inTreeGit, unusedRunner)).resolves.toBeUndefined()

    // Forged gitfile pointing at an unrelated external gitdir without a matching backlink
    const forgedTop = join(root, 'forged')
    const foreignGitDir = join(root, 'foreign.git')
    await mkdir(forgedTop, { recursive: true })
    await mkdir(foreignGitDir, { recursive: true })
    await writeFile(join(forgedTop, '.git'), `gitdir: ${foreignGitDir}\n`)
    await expect(verifyGitDirOwnership(forgedTop, foreignGitDir, unusedRunner)).rejects.toMatchObject({
      code: 'WORKSPACE_GIT_UNSAFE_REPO',
    })

    // Valid linked worktree backlink: <gitdir>/gitdir -> <toplevel>/.git
    await writeFile(join(foreignGitDir, 'gitdir'), `${join(forgedTop, '.git')}\n`)
    await expect(verifyGitDirOwnership(forgedTop, foreignGitDir, unusedRunner)).resolves.toBeUndefined()

    // Valid submodule backlink via <gitdir>/config core.worktree
    const subTop = join(root, 'sub')
    const subGitDir = join(root, 'modules-sub')
    await mkdir(subTop, { recursive: true })
    await mkdir(subGitDir, { recursive: true })
    await writeFile(join(subTop, '.git'), `gitdir: ${subGitDir}\n`)
    await writeFile(join(subGitDir, 'config'), `[core]\n\tworktree = ${subTop}\n`)
    const submoduleRunner: GitRunner = async () => ({
      exitCode: 0,
      stdout: Buffer.from(`${subTop}\n`, 'utf8'),
      stderr: '',
      stdoutTruncated: false,
    })
    await expect(verifyGitDirOwnership(subTop, subGitDir, submoduleRunner)).resolves.toBeUndefined()
  })

  it('collectFilterOverrides neutralizes filter drivers and rejects promisor, oversized, or unsafe filter names', async () => {
    const baseEnv = buildSanitizedGitEnv({})
    const okRunner: GitRunner = async () => ({
      exitCode: 0,
      stdout: Buffer.from('filter.lfs.clean\0filter.lfs.smudge\0', 'utf8'),
      stderr: '',
      stdoutTruncated: false,
    })
    const overrides = await collectFilterOverrides('/tmp', baseEnv, okRunner)
    expect(overrides).toBeDefined()
    expect(overrides?.args).toContain('filter.lfs.clean=')
    expect(overrides?.args).toContain('filter.lfs.process=')
    expect(overrides?.args).toContain('filter.lfs.required=false')
    expect(overrides?.env.GIT_CONFIG_COUNT).toBe('4')

    const promisorRunner: GitRunner = async () => ({
      exitCode: 0,
      stdout: Buffer.from('extensions.partialclone\0', 'utf8'),
      stderr: '',
      stdoutTruncated: false,
    })
    await expect(collectFilterOverrides('/tmp', baseEnv, promisorRunner)).rejects.toMatchObject({
      code: 'WORKSPACE_GIT_UNSAFE_REPO',
    })

    const manyDrivers = Array.from({ length: 129 }, (_, idx) => `filter.d${idx}.clean\0`).join('')
    const tooManyRunner: GitRunner = async () => ({
      exitCode: 0,
      stdout: Buffer.from(manyDrivers, 'utf8'),
      stderr: '',
      stdoutTruncated: false,
    })
    await expect(collectFilterOverrides('/tmp', baseEnv, tooManyRunner)).rejects.toMatchObject({
      code: 'WORKSPACE_GIT_UNSAFE_REPO',
    })

    const equalsRunner: GitRunner = async () => ({
      exitCode: 0,
      stdout: Buffer.from('filter.bad=name.clean\0', 'utf8'),
      stderr: '',
      stdoutTruncated: false,
    })
    const execHostFs = { ...localWorkspaceGitFs, execHost: true }
    await expect(collectFilterOverrides('/tmp', baseEnv, equalsRunner, undefined, undefined, execHostFs)).rejects.toMatchObject({
      code: 'WORKSPACE_GIT_UNSAFE_REPO',
    })
  })

  it('synthesizeUntrackedFileDiff handles empty, binary, no-trailing-newline, and max-lines truncation', async () => {
    const dir = await createTempDir('dsh-untracked-diff-')

    const emptyPath = join(dir, 'empty.txt')
    await writeFile(emptyPath, '')
    const emptyRes = await synthesizeUntrackedFileDiff(emptyPath, 'empty.txt', 'all')
    expect(emptyRes).toMatchObject({ isBinary: false, additions: 0, deletions: 0, lines: 2, truncated: false })

    const binPath = join(dir, 'data.bin')
    await writeFile(binPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]))
    const binRes = await synthesizeUntrackedFileDiff(binPath, 'data.bin', 'all')
    expect(binRes).toMatchObject({ isBinary: true, diff: '', bytes: 0, truncated: false })

    const noNlPath = join(dir, 'nonl.txt')
    await writeFile(noNlPath, 'line1\nline2', 'utf8')
    const noNlRes = await synthesizeUntrackedFileDiff(noNlPath, 'nonl.txt', 'all')
    expect(noNlRes.diff).toContain('\\ No newline at end of file')
    expect(noNlRes.additions).toBe(2)

    const longPath = join(dir, 'long.txt')
    await writeFile(longPath, `${Array.from({ length: WORKSPACE_GIT_MAX_DIFF_LINES + 25 }, (_, i) => `row-${i}`).join('\n')}\n`, 'utf8')
    const longRes = await synthesizeUntrackedFileDiff(longPath, 'long.txt', 'all')
    expect(longRes.truncated).toBe(true)
    expect(longRes.truncatedReason).toBe('max-lines')
    expect(longRes.lines).toBe(WORKSPACE_GIT_MAX_DIFF_LINES)
  })
})
