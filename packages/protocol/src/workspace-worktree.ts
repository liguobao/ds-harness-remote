import { z } from 'zod'

export const WORKSPACE_WORKTREE_CAPABILITY = 'workspace.worktree.v1' as const

export const WORKSPACE_WORKTREE_METHODS = [
  'workspace.worktree.inspect',
  'workspace.worktree.list',
  'workspace.worktree.create',
  'workspace.worktree.remove',
] as const

export type WorkspaceWorktreeMethod = typeof WORKSPACE_WORKTREE_METHODS[number]

export const WORKSPACE_WORKTREE_MAX_BRANCH_LENGTH = 128
export const WORKSPACE_WORKTREE_MAX_NAME_LENGTH = 128
export const WORKSPACE_WORKTREE_MAX_LIST_TARGETS = 64
export const WORKSPACE_WORKTREE_MAX_BRANCHES = 512
export const WORKSPACE_WORKTREE_MAX_WORKTREES = 256

export const WORKSPACE_WORKTREE_INSPECT_REASONS = [
  'not-git-repo',
  'bare-repo',
  'unsafe-repo',
  'git-unavailable',
] as const

export type WorkspaceWorktreeInspectReason = typeof WORKSPACE_WORKTREE_INSPECT_REASONS[number]

const GIT_BRANCH_FORBIDDEN_CHARS = /[\u0000-\u001f\u007f\s~^:?*[\\]/u
const WORKTREE_NAME_PATTERN = /^[A-Za-z0-9._-]+$/
const WORKTREE_OPERATION_ID_PATTERN = /^[A-Za-z0-9_-]{16,128}$/

/**
 * Lexical validation for a Git branch name accepted by worktree RPCs.
 * Rejects control characters, whitespace, git ref metacharacters, leading dashes
 * (flag injection), `.lock` components, and traversal-like sequences.
 */
export function isSafeGitBranchName(value: string): boolean {
  if (value.length === 0 || value.length > WORKSPACE_WORKTREE_MAX_BRANCH_LENGTH) return false
  if (value.trim() !== value || value.trim().length === 0) return false
  if (value === '@') return false
  if (GIT_BRANCH_FORBIDDEN_CHARS.test(value)) return false
  if (value.startsWith('-') || value.startsWith('/') || value.startsWith('.')) return false
  if (value.endsWith('/') || value.endsWith('.') || value.endsWith('.lock')) return false
  if (
    value.includes('//')
    || value.includes('..')
    || value.includes('@{')
    || value.includes('/.')
  ) {
    return false
  }
  const segments = value.split('/')
  for (const segment of segments) {
    if (segment.length === 0 || segment === '.' || segment === '..' || segment.endsWith('.lock')) {
      return false
    }
  }
  return true
}

/**
 * Lexical validation for a managed Git worktree directory name.
 * Restricts names to `[A-Za-z0-9._-]+` and rejects `.`, `..`, and leading `-` or `.`.
 */
export function isSafeWorktreeName(value: string): boolean {
  if (value.length === 0 || value.length > WORKSPACE_WORKTREE_MAX_NAME_LENGTH) return false
  if (value === '.' || value === '..') return false
  if (value.startsWith('-') || value.startsWith('.')) return false
  return WORKTREE_NAME_PATTERN.test(value)
}

export const worktreeBranchNameSchema = z.string()
  .min(1)
  .max(WORKSPACE_WORKTREE_MAX_BRANCH_LENGTH)
  .refine(isSafeGitBranchName, 'Invalid git branch name.')

export type WorktreeBranchName = z.infer<typeof worktreeBranchNameSchema>

export const worktreeDirNameSchema = z.string()
  .min(1)
  .max(WORKSPACE_WORKTREE_MAX_NAME_LENGTH)
  .refine(isSafeWorktreeName, 'Invalid worktree directory name.')

export type WorktreeDirName = z.infer<typeof worktreeDirNameSchema>

export const worktreeTargetSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('workspace'),
    backend: z.string().min(1).max(64),
    workspaceId: z.string().min(1).max(4096),
  }).strict(),
  z.object({
    kind: z.literal('session'),
    sessionId: z.string().min(1).max(512),
  }).strict(),
])

export type WorktreeTarget = z.infer<typeof worktreeTargetSchema>

export const worktreeBranchSpecSchema = z.discriminatedUnion('mode', [
  z.object({
    mode: z.literal('auto'),
    baseBranch: worktreeBranchNameSchema.optional(),
  }).strict(),
  z.object({
    mode: z.literal('create'),
    branch: worktreeBranchNameSchema,
    baseBranch: worktreeBranchNameSchema.optional(),
  }).strict(),
  z.object({
    mode: z.literal('existing'),
    branch: worktreeBranchNameSchema,
  }).strict(),
])

export type WorktreeBranchSpec = z.infer<typeof worktreeBranchSpecSchema>

export const workspaceWorktreeInspectParamsSchema = z.object({
  target: worktreeTargetSchema,
}).strict()

export type WorkspaceWorktreeInspectParams = z.infer<typeof workspaceWorktreeInspectParamsSchema>

export const workspaceWorktreeInspectBranchSchema = z.object({
  name: z.string().min(1).max(256),
  current: z.boolean(),
  checkedOutInWorktree: z.boolean(),
}).strict()

export type WorkspaceWorktreeInspectBranch = z.infer<typeof workspaceWorktreeInspectBranchSchema>

export const workspaceWorktreeInspectEntrySchema = z.object({
  path: z.string().min(1).max(4096),
  branch: z.string().max(256).optional(),
  headShortSha: z.string().max(64).optional(),
  isMain: z.boolean(),
  managed: z.boolean(),
  isCurrent: z.boolean(),
}).strict()

export type WorkspaceWorktreeInspectEntry = z.infer<typeof workspaceWorktreeInspectEntrySchema>

export const workspaceWorktreeInspectReasonSchema = z.enum(WORKSPACE_WORKTREE_INSPECT_REASONS)

export const workspaceWorktreeInspectResultSchema = z.object({
  isGitRepo: z.boolean(),
  reason: workspaceWorktreeInspectReasonSchema.optional(),
  mainRepoPath: z.string().max(4096).optional(),
  workspacePath: z.string().max(4096).optional(),
  isWorktree: z.boolean(),
  isManagedWorktree: z.boolean(),
  currentBranch: z.string().max(256).optional(),
  headShortSha: z.string().max(64).optional(),
  hasHead: z.boolean(),
  dirty: z.boolean(),
  changedFilesCount: z.number().int().min(0),
  branches: z.array(workspaceWorktreeInspectBranchSchema).max(WORKSPACE_WORKTREE_MAX_BRANCHES),
  worktrees: z.array(workspaceWorktreeInspectEntrySchema).max(WORKSPACE_WORKTREE_MAX_WORKTREES),
}).strict()

export type WorkspaceWorktreeInspectResult = z.infer<typeof workspaceWorktreeInspectResultSchema>

export const workspaceWorktreeListParamsSchema = z.object({
  targets: z.array(worktreeTargetSchema).max(WORKSPACE_WORKTREE_MAX_LIST_TARGETS),
  includeDirty: z.boolean().optional(),
}).strict()

export type WorkspaceWorktreeListParams = z.infer<typeof workspaceWorktreeListParamsSchema>

export const workspaceWorktreeListItemSchema = z.object({
  target: worktreeTargetSchema,
  isGitRepo: z.boolean(),
  isWorktree: z.boolean(),
  isManagedWorktree: z.boolean(),
  mainRepoPath: z.string().max(4096).optional(),
  worktreePath: z.string().max(4096).optional(),
  branch: z.string().max(256).optional(),
  headShortSha: z.string().max(64).optional(),
  dirty: z.boolean().optional(),
  changedFilesCount: z.number().int().min(0).optional(),
}).strict()

export type WorkspaceWorktreeListItem = z.infer<typeof workspaceWorktreeListItemSchema>

export const workspaceWorktreeListResultSchema = z.object({
  items: z.array(workspaceWorktreeListItemSchema).max(WORKSPACE_WORKTREE_MAX_LIST_TARGETS),
}).strict()

export type WorkspaceWorktreeListResult = z.infer<typeof workspaceWorktreeListResultSchema>

export const workspaceWorktreeCreateParamsSchema = z.object({
  target: worktreeTargetSchema,
  branchSpec: worktreeBranchSpecSchema,
  name: worktreeDirNameSchema.optional(),
  registerWorkspace: z.boolean().optional(),
  requireDedicatedWorkspace: z.boolean().optional(),
  operationId: z.string().regex(WORKTREE_OPERATION_ID_PATTERN).optional(),
}).strict()

export type WorkspaceWorktreeCreateParams = z.infer<typeof workspaceWorktreeCreateParamsSchema>

export const workspaceWorktreeCreateResultSchema = z.object({
  backend: z.string().min(1).max(64),
  mainRepoPath: z.string().min(1).max(4096),
  worktreePath: z.string().min(1).max(4096),
  worktreeName: z.string().min(1).max(256),
  branch: z.string().min(1).max(256),
  baseBranch: z.string().min(1).max(256).optional(),
  headShortSha: z.string().max(64).optional(),
  created: z.boolean(),
  workspaceId: z.string().min(1).max(4096).optional(),
}).strict()

export type WorkspaceWorktreeCreateResult = z.infer<typeof workspaceWorktreeCreateResultSchema>

export const workspaceWorktreeRemoveParamsSchema = z.object({
  target: worktreeTargetSchema,
  force: z.boolean().optional(),
  deleteBranch: z.boolean().optional(),
  unregisterWorkspace: z.boolean().optional(),
}).strict()

export type WorkspaceWorktreeRemoveParams = z.infer<typeof workspaceWorktreeRemoveParamsSchema>

export const workspaceWorktreeRemoveResultSchema = z.object({
  removed: z.boolean(),
  worktreePath: z.string().min(1).max(4096),
  branch: z.string().min(1).max(256).optional(),
  branchDeleted: z.boolean(),
  workspaceUnregistered: z.boolean(),
}).strict()

export type WorkspaceWorktreeRemoveResult = z.infer<typeof workspaceWorktreeRemoveResultSchema>
