import { WorkspaceWorktreeClient } from '@dsh-remote/client-core'
import {
  worktreeBranchNameSchema,
  worktreeDirNameSchema,
  type WorktreeBranchSpec,
  type WorkspaceWorktreeCreateResult,
} from '@dsh-remote/protocol'
import { RemoteSessionToolError } from './safe-error.js'
export { RemoteSessionToolError } from './safe-error.js'
import { setTimeout as delay } from 'node:timers/promises'
import { RemoteAcpToolWorkspace } from './remote-acp-session-tools.js'
import { isValidAcpBackendId } from './acp/method-policy.js'
import { uploadRemoteFile } from './remote-file-upload.js'
import { basename, isAbsolute } from 'node:path'
import { downloadRemoteFile } from './remote-file-download.js'
import { createHash } from 'node:crypto'
import { z } from 'zod'
import type { ConnectedRemote } from './client-runtime-contract.js'
import { RemoteTypertGateway } from './remote-typert-gateway.js'
import { uuidV7 } from './ids.js'
import { worktreeBranchSchema, worktreeNameSchema } from './worktree-input.js'

const id = z.string().min(1).max(256)
const presetId = z.string().min(1).max(128).refine(value => value.trim().length > 0 && !/[\u0000-\u001f\u007f]/u.test(value))
const MAX_REMOTE_WORKSPACES = 512
const MAX_REMOTE_SESSIONS = 2048
const MAX_SESSIONS_PER_WORKSPACE = 2048
const MAX_REMOTE_PRESETS = 256
const sequence = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER)
const hostTarget = z.object({ hostId: id, backend: z.literal('harness') }).strict()
const harnessWorkspace = hostTarget.extend({ workspaceId: id })
const harnessSession = harnessWorkspace.extend({ sessionId: id })
const workspace = harnessWorkspace.extend({
  backend: z.string().refine(value => value === 'harness' || (value === value.trim() && isValidAcpBackendId(value))),
  workspaceId: z.string().min(1).max(50_000),
})
const session = workspace.extend({ sessionId: z.string().min(1).max(290) })
const operationId = z.string().regex(/^[A-Za-z0-9_-]{16,128}$/)
const cursor = z.object({ throughSeq: sequence, beforeSeq: sequence }).strict().refine(value => value.beforeSeq <= value.throughSeq)
const worktreeOptionSchema = z.object({
  enabled: z.boolean().default(true),
  mode: z.enum(['auto', 'create', 'existing']).optional(),
  branch: worktreeBranchNameSchema.optional(),
  baseBranch: worktreeBranchNameSchema.optional(),
  name: worktreeDirNameSchema.optional(),
}).strict().superRefine((value, ctx) => {
  if (value.mode === 'existing' && value.branch === undefined) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'Existing worktree mode requires branch.',
      path: ['branch'],
    })
  }
  if (value.mode === 'existing' && value.baseBranch !== undefined) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'Existing worktree mode cannot specify baseBranch.',
      path: ['baseBranch'],
    })
  }
  if (value.mode === 'create' && value.branch === undefined) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'Create worktree mode requires branch.',
      path: ['branch'],
    })
  }
  if (value.mode === 'auto' && value.branch !== undefined) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'Auto worktree mode cannot specify branch.',
      path: ['branch'],
    })
  }
})
type WorktreeOption = z.infer<typeof worktreeOptionSchema>
const forkSessionId = z.string().min(1).max(290)
const forkInstructionSchema = z.string().min(1).max(16 * 1024).refine(value => value.trim().length > 0)
export const sessionToolInputs = {
  remote_upload_file: harnessSession.extend({ operationId, localPath: z.string().min(1).max(4096).refine(value => isAbsolute(value) && !value.includes('\0')),
    name: z.string().min(1).refine(value => Buffer.byteLength(value, 'utf8') <= 220 && value !== '.' && value !== '..' && !/[\\/:\x00-\x1f\x7f]/u.test(value)).optional() }),
  remote_download_file: harnessSession.extend({ path: z.string().min(1).max(4096).refine(value => !value.includes("\0") && !value.startsWith("/") && !value.includes("\\") && !value.includes(":") && value.split("/").every(part => part !== ".." && part !== "")) }),
  remote_list_presets: hostTarget.extend({ workspaceId: id.optional() }),
  remote_list_sessions: workspace.extend({ offset: sequence.max(100_000).default(0), limit: z.number().int().min(1).max(100).default(30) }),
  remote_read_session: session.extend({ cursor: cursor.optional(), maxMessages: z.number().int().min(1).max(50).default(20) }),
  remote_create_session: workspace.extend({
    operationId,
    preset: presetId.optional(),
    forkFromSessionId: forkSessionId.optional(),
    forkInstruction: forkInstructionSchema.optional(),
    worktree: worktreeOptionSchema.optional(),
  }).superRefine((args, ctx) => {
    if (args.backend !== 'harness' && args.preset !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Agent preset is only supported for Harness sessions.',
        path: ['preset'],
      })
    }
    if (args.forkInstruction !== undefined && args.forkFromSessionId === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'forkInstruction requires forkFromSessionId.',
        path: ['forkInstruction'],
      })
    }
    if (args.forkFromSessionId !== undefined && args.worktree?.enabled === false) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Forking a session requires an isolated Git worktree.',
        path: ['worktree', 'enabled'],
      })
    }
  }),
  remote_create_worktree: harnessWorkspace.extend({ operationId, branch: worktreeBranchSchema,
    name: worktreeNameSchema.optional(), cutout: z.boolean().optional() }),
  remote_select_preset: harnessSession.extend({ operationId, preset: presetId }),
  remote_send_message: session.extend({ operationId, message: z.string().min(1).max(64 * 1024).refine(value => value.trim().length > 0) }),
  remote_interrupt_session: session.extend({ operationId }),
  remote_wait_sessions: z.object({ targets: z.array(session).min(1).max(8), timeoutMs: z.number().int().min(0).max(60_000).default(30_000) }).strict(),
  remote_get_operation: z.object({ operationId }).strict(),
}
export type SessionToolOperation = keyof typeof sessionToolInputs
export type SessionTarget = z.infer<typeof session>
type WorkspaceTarget = z.infer<typeof workspace>
type Mutation = 'remote_create_session' | 'remote_select_preset' | 'remote_send_message' | 'remote_interrupt_session'
type Status = 'running' | 'idle' | 'needs_user_input' | 'failed' | 'unavailable' | 'unknown'
type WorktreeReceipt = {
  path: string
  branch: string
  baseBranch?: string
  mainRepoPath: string
  worktreeName: string
  created: boolean
}
type Receipt = WorkspaceTarget & {
  operationId: string
  status: 'pending' | 'accepted' | 'rejected' | 'unknown'
  sessionId?: string
  requestId?: string
  agentPreset?: string | null
  reason?: string
  path?: string
  created?: boolean
  worktree?: WorktreeReceipt
  forkedFromSessionId?: string
  handoffDelivered?: boolean
}
type PresetRow = {
  id: string
  isDefault: boolean
  name?: string
  description?: string
  broken?: string
}
type LedgerEntry = { fingerprint: string; receipt: Receipt; pending: Promise<Receipt> }
export type RemoteToolConnection = <T>(hostId: string, signal: AbortSignal,
  query: (remote: ConnectedRemote, signal: AbortSignal) => Promise<T>) => Promise<T>

const rowSchema = z.object({
  sessionId: id, title: z.string().optional(), running: z.boolean(), blank: z.boolean(), updatedAt: z.number(),
  parentSessionId: z.string().optional(), origin: z.string().optional(), agentPreset: z.union([z.string(), z.null()]).optional(), projections: z.unknown().optional(),
})
type SessionRow = z.infer<typeof rowSchema>
const workspaceRow = z.object({ workspaceId: id, path: z.string(), title: z.string(), sessionIds: z.array(id).max(MAX_SESSIONS_PER_WORKSPACE) })
const record = (value: unknown): Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
const fail = (code: string, explicit = false): never => { throw new RemoteSessionToolError(code, explicit) }

/** Fixed native operations over the existing carrier. No alternate Harness wire API. */
export class RemoteSessionTools {
  // Only hashes, target identifiers and receipts live here; never message bodies.
  // No eviction: dropping an old key would allow an uncertain mutation to replay.
  private readonly ledger = new Map<string, LedgerEntry>()
  private generation = 0
  constructor(private readonly connect: RemoteToolConnection) {}
  invalidate(): void { this.generation++; this.ledger.clear() }

  async run(operation: SessionToolOperation, input: unknown, signal: AbortSignal): Promise<unknown> {
    signal.throwIfAborted()
    const generation = this.generation
    const result = await this.execute(operation, input, signal)
    if (generation !== this.generation) fail('REMOTE_AUTHORITY_CHANGED: Inspect the remote state; do not replay mutations.')
    return result
  }

  private async execute(operation: SessionToolOperation, input: unknown, signal: AbortSignal): Promise<unknown> {
    switch (operation) {
      case 'remote_upload_file': {
        const args = sessionToolInputs[operation].parse(input)
        const fingerprint = createHash('sha256').update(JSON.stringify([operation, args])).digest('hex')
        const old = this.ledger.get(args.operationId)
        if (old) {
          if (old.fingerprint !== fingerprint) fail('OPERATION_ID_CONFLICT')
          return old.pending
        }
        if (this.ledger.size >= 1024) fail('OPERATION_LIMIT')
        const generation = this.generation
        const receipt: Receipt = { ...target(args), sessionId: args.sessionId, operationId: args.operationId, status: 'pending' }
        let uploaderEntered = false
        const pending = Promise.resolve().then(() => this.connect(args.hostId, signal, async (remote, active) => {
          const gateway = new RemoteTypertGateway(remote.client)
          if (!remote.features.remoteGateway) fail('HARNESS_SESSIONS_UNAVAILABLE')
          await this.requireSession(gateway, args, active)
          const name = args.name ?? basename(args.localPath)
          sessionToolInputs.remote_upload_file.parse({ ...args, name })
          uploaderEntered = true
          return uploadRemoteFile(remote.client, args.sessionId, args.localPath, name, active, () => {
            if (generation !== this.generation) fail('REMOTE_AUTHORITY_CHANGED')
          }, remote.features)
        })).then(result => Object.assign(receipt, result), () => {
          // Before the uploader is entered, no upload RPC can have been sent.
          // Once entered, cleanup/transport failures may hide a publication.
          receipt.status = uploaderEntered ? 'unknown' : 'rejected'
          return receipt
        })
        this.ledger.set(args.operationId, { fingerprint, receipt, pending })
        return pending
      }
      case 'remote_download_file': {
        const args = sessionToolInputs[operation].parse(input)
        const generation = this.generation
        return this.onHost(args, signal, async (gateway, active) => {
          await this.requireSession(gateway, args, active)
          return downloadRemoteFile(gateway, args.sessionId, args.path, active, () => {
            if (generation !== this.generation) fail('REMOTE_AUTHORITY_CHANGED')
          })
        })
      }
      case 'remote_get_operation': {
        const args = sessionToolInputs[operation].parse(input)
        return this.ledger.get(args.operationId)?.receipt ?? { operationId: args.operationId, status: 'not_found',
          warning: 'No receipt in this runtime. This does not prove the operation was not executed. Inspect the remote session before sending again.' }
      }
      case 'remote_list_presets': {
        const args = sessionToolInputs[operation].parse(input)
        return this.onHost(args, signal, async (gateway, active) => {
          if (args.workspaceId !== undefined) {
            await this.requireWorkspace(gateway, { hostId: args.hostId, backend: args.backend, workspaceId: args.workspaceId }, active)
          }
          const presets = await this.listPresets(gateway, active)
          return {
            hostId: args.hostId,
            backend: 'harness' as const,
            ...(args.workspaceId === undefined ? {} : { workspaceId: args.workspaceId }),
            presets,
          }
        })
      }
      case 'remote_list_sessions': {
        const args = sessionToolInputs[operation].parse(input)
        if (args.backend !== 'harness') return this.connect(args.hostId, signal, async (remote, active) => {
          const workspace = await RemoteAcpToolWorkspace.open(remote, args, active)
          return { ...target(args), ...await workspace.list(args.offset, args.limit) }
        })
        return this.onHost(args, signal, async (gateway, active) => {
          const rows = await this.catalog(gateway, args, active)
          const sorted = rows.sort((a, b) => b.updatedAt - a.updatedAt || a.sessionId.localeCompare(b.sessionId))
          const items = sorted.slice(args.offset, args.offset + args.limit).map(summary)
          return { ...target(args), sessions: items,
            nextOffset: args.offset + items.length < sorted.length ? args.offset + items.length : null }
        })
      }
      case 'remote_read_session': {
        const args = sessionToolInputs[operation].parse(input)
        if (args.backend !== 'harness') return this.connect(args.hostId, signal, async (remote, active) => {
          const workspace = await RemoteAcpToolWorkspace.open(remote, args, active)
          const page = await workspace.read(args.sessionId, args.maxMessages, args.cursor?.beforeSeq)
          const records = historyRecords({ hasMore: page.hasMore, records: page.events.map(value => {
            const row = record(value)
            return row.type === 'event' || row.type === 'chunks' ? row : { type: 'event', event: row }
          }) })
          if (args.cursor && records.some(row => Number(record(row.event).seq) >= args.cursor!.beforeSeq)) fail('INVALID_HISTORY_PAGE')
          const throughSeq = args.cursor?.throughSeq ?? record(records.at(-1)?.event).seq ?? -1
          return { ...target(args), sessionId: args.sessionId, status: await workspace.status(args.sessionId),
            ...boundedHistory(records, page.hasMore, throughSeq) }
        })
        return this.onHost(args, signal, async (gateway, active) => {
          const row = await this.requireSession(gateway, args, active)
          const page = args.cursor === undefined
            ? await first(gateway, 'session/follow', { request: { address: address(args.sessionId), maxMessages: args.maxMessages } }, active)
            : record(await gateway.invoke({ namespace: 'session', method: 'page', args: { request: {
              address: address(args.sessionId), ...args.cursor, maxMessages: args.maxMessages,
            } }, signal: active }))
          const throughSeq = args.cursor?.throughSeq ?? page.cursor
          if (args.cursor === undefined && page.type !== 'snapshot') fail('INVALID_SESSION_SNAPSHOT')
          const records = historyRecords(page)
          if (args.cursor && records.some(row => Number(record(row.event).seq) >= args.cursor!.beforeSeq)) fail('INVALID_HISTORY_PAGE')
          const state = new ObservedState(row)
          if (args.cursor === undefined) state.snapshot(page)
          const agentPreset = args.cursor === undefined ? extractAgentPreset(page, row) : extractAgentPreset(row)
          return { ...target(args), sessionId: args.sessionId,
            ...(agentPreset === undefined ? {} : { agentPreset }),
            status: state.status,
            ...boundedHistory(records, page.hasMore === true, throughSeq) }
        })
      }
      case 'remote_wait_sessions': return this.wait(sessionToolInputs[operation].parse(input), signal)
      case 'remote_create_session': return this.mutate(operation, sessionToolInputs[operation].parse(input), signal)
      case 'remote_create_worktree': {
        const args = sessionToolInputs[operation].parse(input)
        const fingerprint = createHash('sha256').update(JSON.stringify([operation, args])).digest('hex')
        const old = this.ledger.get(args.operationId)
        if (old) {
          if (old.fingerprint !== fingerprint) fail('OPERATION_ID_CONFLICT')
          return old.pending
        }
        if (this.ledger.size >= 1024) fail('OPERATION_LIMIT')
        const receipt: Receipt = { ...target(args), operationId: args.operationId, status: 'pending' }
        let sent = false
        let knownRejected = false
        const entry: LedgerEntry = { fingerprint, receipt, pending: undefined! }
        entry.pending = Promise.resolve().then(() => this.connect(args.hostId, signal, async (remote, active) => {
          if (!remote.features.remoteGateway || !remote.features.pluginRoute) fail('WORKTREE_UNAVAILABLE')
          const gateway = new RemoteTypertGateway(remote.client)
          const source = await this.requireWorkspace(gateway, args, active)
          sent = true
          const result = await remote.client.rpc('plugin.route.call', { route: 'plugin/git-worktree/worktree', body: {
            workspaceId: args.workspaceId, repoPath: source.path, branch: args.branch,
            ...(args.name === undefined ? {} : { name: args.name }),
            ...(args.cutout === undefined ? {} : { cutout: args.cutout }),
          } }, active) as { status?: number; json?: { path?: unknown; created?: unknown } }
          const json = result.json
          if (result.status !== 200) {
            knownRejected = result.status === 404
            fail(result.status === 404 ? 'WORKTREE_PLUGIN_UNAVAILABLE' : 'WORKTREE_CREATE_FAILED')
          }
          if (typeof json?.path !== 'string' || typeof json?.created !== 'boolean') {
            fail('WORKTREE_CREATE_FAILED')
          }
          const path = json!.path as string
          receipt.path = path
          receipt.created = json!.created as boolean
          const registered = record(await gateway.invoke({ namespace: 'workspace', method: 'create',
            args: { request: { path } }, signal: active }))
          const row = record(registered.workspace)
          if (typeof row.workspaceId !== 'string' || row.workspaceId.length === 0) fail('WORKTREE_REGISTER_FAILED')
          return { workspaceId: row.workspaceId, path, created: json!.created as boolean }
        })).then(created => Object.assign(receipt, created, { status: 'accepted' as const }), error => {
          if (!sent) {
            if (this.ledger.get(args.operationId) === entry) this.ledger.delete(args.operationId)
            receipt.status = 'rejected'
            receipt.reason = error instanceof RemoteSessionToolError ? error.message : 'REMOTE_PREFLIGHT_FAILED'
            return receipt
          }
          const remoteCode = error instanceof Error && 'code' in error && typeof error.code === 'string' ? error.code : undefined
          // After a validated path is returned, registration errors cannot undo Git creation.
          const preDispatchRejected = receipt.path === undefined && (remoteCode === 'FEATURE_NOT_SUPPORTED'
            || remoteCode === 'INVALID_MESSAGE' || remoteCode === 'WORKSPACE_NOT_FOUND')
          receipt.status = knownRejected || preDispatchRejected ? 'rejected' : 'unknown'
          receipt.reason = receipt.status === 'unknown' ? 'Inspect the returned path and remote workspaces before retrying.'
            : error instanceof RemoteSessionToolError ? error.message : remoteCode ?? 'WORKTREE_CREATE_FAILED'
          return receipt
        })
        this.ledger.set(args.operationId, entry)
        return entry.pending
      }
      case 'remote_select_preset': return this.mutate(operation, sessionToolInputs[operation].parse(input), signal)
      case 'remote_send_message': return this.mutate(operation, sessionToolInputs[operation].parse(input), signal)
      case 'remote_interrupt_session': return this.mutate(operation, sessionToolInputs[operation].parse(input), signal)
    }
  }

  private onHost<T>(args: { hostId: string }, signal: AbortSignal,
    query: (gateway: RemoteTypertGateway, signal: AbortSignal) => Promise<T>): Promise<T> {
    return this.connect(args.hostId, signal, (remote, active) => {
      if (!remote.features.remoteGateway) fail('HARNESS_SESSIONS_UNAVAILABLE')
      return query(new RemoteTypertGateway(remote.client), active)
    })
  }

  private async listPresets(gateway: RemoteTypertGateway, signal: AbortSignal): Promise<PresetRow[]> {
    const result = await gateway.dispatch('agentPresets/list', { args: {} }, signal)
    if (!result.ok) throw new RemoteSessionToolError('AGENT_PRESETS_UNAVAILABLE: This Host does not expose agent presets.', true)
    const rows = record(result.value).presets
    if (!Array.isArray(rows)) throw new RemoteSessionToolError('INVALID_AGENT_PRESET_LIST')
    return rows.slice(0, MAX_REMOTE_PRESETS).flatMap(item => {
      const row = record(item)
      if (typeof row.id !== 'string' || row.id.trim().length === 0) return []
      return [{
        id: row.id.slice(0, 128),
        isDefault: row.isDefault === true,
        ...(typeof row.name === 'string' && row.name.length > 0 ? { name: row.name.slice(0, 200) } : {}),
        ...(typeof row.description === 'string' && row.description.length > 0 ? { description: row.description.slice(0, 500) } : {}),
        ...(typeof row.broken === 'string' && row.broken.length > 0 ? { broken: row.broken.slice(0, 500) } : {}),
      }]
    })
  }

  private async requirePresetAvailable(gateway: RemoteTypertGateway, preset: string, signal: AbortSignal): Promise<PresetRow> {
    const roster = await this.listPresets(gateway, signal)
    const found = roster.find(item => item.id === preset)
    if (!found) fail('PRESET_NOT_FOUND: Requested agent preset does not exist on the Host. Use remote_list_presets to list available preset IDs.', true)
    if (found!.broken !== undefined) fail('PRESET_BROKEN: Requested agent preset failed activation on the Host and cannot be used.', true)
    return found!
  }

  private async selectPresetOnCreatedSession(
    gateway: RemoteTypertGateway,
    receipt: Receipt,
    sessionId: string,
    preset: string,
    signal: AbortSignal,
  ): Promise<Receipt> {
    const selected = await gateway.dispatch('agentPresets/select', { args: { agentId: sessionId, agentPreset: preset } }, signal)
    if (!selected.ok) {
      return { ...receipt, sessionId, status: 'rejected', reason: mapPresetFailureReason(selected.error?.code) }
    }
    const committed = typeof selected.value === 'string' && selected.value.length > 0 ? selected.value : preset
    return { ...receipt, sessionId, agentPreset: committed, status: 'accepted' }
  }

  private async requireWorkspace(gateway: RemoteTypertGateway, args: WorkspaceTarget, signal: AbortSignal) {
    const baseline = await first(gateway, 'workspace/follow', {}, signal)
    if (baseline.type !== 'baseline') fail('INVALID_WORKSPACE_BASELINE')
    const rows = z.array(workspaceRow).max(MAX_REMOTE_WORKSPACES).parse(record(baseline.value).items)
    const found = rows.find(row => row.workspaceId === args.workspaceId)
    if (!found) fail('WORKSPACE_NOT_FOUND')
    return found!
  }

  private async catalog(gateway: RemoteTypertGateway, args: WorkspaceTarget, signal: AbortSignal): Promise<SessionRow[]> {
    const found = await this.requireWorkspace(gateway, args, signal)
    const response = record(await gateway.invoke({ namespace: 'session', method: 'list', args: { _request: {} }, signal }))
    // The Host catalogue covers the whole account while one workspace owns a
    // small slice of it, so the row bound must apply after workspace ownership
    // and the subagent filter: bound-then-filter rejects a large account
    // outright (measured 5 431 rows against a 2 048 bound) instead of listing
    // the handful of sessions this workspace actually owns.
    const rows = z.array(rowSchema).parse(response.items)
    const allowed = new Set(found.sessionIds)
    // Workspace ownership comes from the official catalog, never a guessed cwd.
    const owned = rows.filter(row => allowed.has(row.sessionId) && row.parentSessionId === undefined && row.origin === undefined)
    return owned.length > MAX_REMOTE_SESSIONS ? owned.slice(0, MAX_REMOTE_SESSIONS) : owned
  }

  private async requireSession(gateway: RemoteTypertGateway, args: SessionTarget, signal: AbortSignal) {
    const row = (await this.catalog(gateway, args, signal)).find(row => row.sessionId === args.sessionId)
    if (!row) fail('SESSION_NOT_IN_WORKSPACE')
    return row!
  }

  private async mutate(operation: Mutation,
    args: WorkspaceTarget & {
      operationId: string
      sessionId?: string
      message?: string
      preset?: string
      forkFromSessionId?: string
      forkInstruction?: string
      worktree?: WorktreeOption
    },
    signal: AbortSignal): Promise<Receipt> {
    const fingerprint = createHash('sha256').update(JSON.stringify([
      operation,
      args.hostId,
      args.backend,
      args.workspaceId,
      args.sessionId ?? null,
      args.message ?? null,
      args.preset ?? null,
      args.forkFromSessionId ?? null,
      args.forkInstruction ?? null,
      args.worktree ?? null,
    ])).digest('hex')
    const old = this.ledger.get(args.operationId)
    if (old) {
      if (old.fingerprint !== fingerprint) fail('OPERATION_ID_CONFLICT')
      return old.pending
    }
    if (this.ledger.size >= 512) fail('OPERATION_RECEIPT_LIMIT')
    const receipt: Receipt = { ...target(args), operationId: args.operationId, status: 'pending',
      ...(args.sessionId === undefined ? {} : { sessionId: args.sessionId }),
      ...(args.forkFromSessionId === undefined ? {} : { forkedFromSessionId: args.forkFromSessionId }),
      ...(operation === 'remote_send_message' ? { requestId: uuidV7() } : {}) }
    let dispatched = false
    const effectiveWorktree: WorktreeOption | undefined = operation === 'remote_create_session'
      ? (args.worktree ?? (args.forkFromSessionId !== undefined ? { enabled: true, mode: 'auto' } : undefined))
      : undefined
    // Defer preflight so the entry exists before any concurrent caller can enter.
    const entry: LedgerEntry = { fingerprint, receipt, pending: undefined! }
    entry.pending = Promise.resolve().then(async () => {
      try {
        if (args.backend !== 'harness') {
          await this.connect(args.hostId, signal, async (remote, active) => {
            const workspace = await RemoteAcpToolWorkspace.open(remote, args, active)
            if (args.sessionId !== undefined) {
              const state = await workspace.status(args.sessionId)
              if (operation === 'remote_send_message' && state !== 'idle') fail('ACP_SESSION_BUSY', true)
              if (operation === 'remote_interrupt_session' && state === 'idle') fail('ACP_SESSION_IDLE', true)
            }
            let forkPrompt: string | undefined
            if (operation === 'remote_create_session' && args.forkFromSessionId !== undefined) {
              const page = await workspace.read(args.forkFromSessionId, 20)
              const records = historyRecords({
                hasMore: page.hasMore,
                records: page.events.map(value => {
                  const row = record(value)
                  return row.type === 'event' || row.type === 'chunks' ? row : { type: 'event', event: row }
                }),
              })
              forkPrompt = buildRemoteForkHandoffPrompt({
                backend: args.backend,
                sourceSessionId: args.forkFromSessionId,
                cwd: workspace.path,
                records,
                instruction: args.forkInstruction,
              })
            }
            let worktreeCwd: string | undefined
            if (operation === 'remote_create_session' && effectiveWorktree !== undefined && effectiveWorktree.enabled !== false) {
              const createdWorktree = await createWorktreeForSession(remote, args, effectiveWorktree, active)
              worktreeCwd = createdWorktree.worktreePath
              if (createdWorktree.workspaceId !== undefined) {
                receipt.workspaceId = createdWorktree.workspaceId
              }
              receipt.worktree = toWorktreeReceipt(createdWorktree)
            }
            active.throwIfAborted()
            dispatched = true
            if (operation === 'remote_create_session') {
              receipt.sessionId = await workspace.create(worktreeCwd)
              if (forkPrompt !== undefined) {
                try {
                  receipt.handoffDelivered = await workspace.send(receipt.sessionId, forkPrompt, uuidV7())
                } catch {
                  receipt.handoffDelivered = false
                }
              }
            } else if (operation === 'remote_send_message') {
              if (!await workspace.send(args.sessionId!, args.message!, receipt.requestId!)) {
                receipt.status = 'rejected'
                return
              }
            } else await workspace.interrupt(args.sessionId!)
            receipt.status = 'accepted'
          })
          return receipt
        }
        await this.connect(args.hostId, signal, async (remote, active) => {
          if (!remote.features.remoteGateway) fail('HARNESS_SESSIONS_UNAVAILABLE')
          const gateway = new RemoteTypertGateway(remote.client)
          let targetWorkspaceId = args.workspaceId
          let forkPrompt: string | undefined
          if (operation === 'remote_create_session') {
            const sourceWorkspace = await this.requireWorkspace(gateway, args, active)
            if (args.preset !== undefined) await this.requirePresetAvailable(gateway, args.preset, active)
            if (args.forkFromSessionId !== undefined) {
              const sourceRow = await this.requireSession(gateway, { ...args, sessionId: args.forkFromSessionId }, active)
              const page = await first(
                gateway,
                'session/follow',
                { request: { address: address(args.forkFromSessionId), maxMessages: 20 } },
                active,
              )
              if (page.type !== 'snapshot') fail('INVALID_SESSION_SNAPSHOT')
              forkPrompt = buildRemoteForkHandoffPrompt({
                backend: 'harness',
                sourceSessionId: args.forkFromSessionId,
                sourceTitle: sourceRow.title,
                cwd: sourceWorkspace.path,
                records: historyRecords(page),
                instruction: args.forkInstruction,
              })
            }
            if (effectiveWorktree !== undefined && effectiveWorktree.enabled !== false) {
              const createdWorktree = await createWorktreeForSession(remote, args, effectiveWorktree, active)
              if (typeof createdWorktree.workspaceId !== 'string' || createdWorktree.workspaceId.length === 0) {
                fail('WORKTREE_REGISTER_FAILED', true)
              }
              targetWorkspaceId = createdWorktree.workspaceId!
              receipt.workspaceId = targetWorkspaceId
              receipt.worktree = toWorktreeReceipt(createdWorktree)
            }
          } else {
            const row = await this.requireSession(gateway, args as SessionTarget, active)
            if (operation === 'remote_select_preset') {
              if (!row.blank) fail('PRESET_LOCKED: Preset can only be selected before the session starts its first turn.', true)
              await this.requirePresetAvailable(gateway, args.preset!, active)
            }
          }
          active.throwIfAborted()
          if (operation === 'remote_create_session') {
            dispatched = true
            const createRequest = args.preset === undefined
              ? { workspaceId: targetWorkspaceId }
              : { workspaceId: targetWorkspaceId, agentPreset: args.preset }
            const result = await gateway.dispatch('session/create', { args: { request: createRequest } }, active)
            if (!result.ok) {
              if (args.preset !== undefined && result.error?.code === 'gateway/arguments-invalid') {
                // Older Host strictCodec rejects agentPreset on session/create; no session was created yet.
                const fallback = await gateway.dispatch('session/create', { args: { request: { workspaceId: targetWorkspaceId } } }, active)
                if (!fallback.ok) { entry.receipt = { ...receipt, status: 'rejected' }; return }
                const sessionId = id.parse(record(fallback.value).sessionId)
                receipt.sessionId = sessionId
                const selectedReceipt = await this.selectPresetOnCreatedSession(gateway, receipt, sessionId, args.preset, active)
                if (selectedReceipt.status === 'accepted' && forkPrompt !== undefined) {
                  selectedReceipt.handoffDelivered = await dispatchHarnessForkHandoff(gateway, sessionId, forkPrompt, active)
                }
                entry.receipt = selectedReceipt
                return
              }
              entry.receipt = {
                ...receipt,
                status: 'rejected',
                ...(args.preset === undefined ? {} : { reason: mapPresetFailureReason(result.error?.code) }),
              }
              return
            }
            const value = record(result.value)
            const sessionId = id.parse(value.sessionId)
            receipt.sessionId = sessionId
            const createdPreset = extractAgentPreset(value)
            if (args.preset === undefined) {
              const handoffDelivered = forkPrompt === undefined
                ? undefined
                : await dispatchHarnessForkHandoff(gateway, sessionId, forkPrompt, active)
              entry.receipt = {
                ...receipt,
                sessionId,
                ...(createdPreset === undefined ? {} : { agentPreset: createdPreset }),
                ...(handoffDelivered === undefined ? {} : { handoffDelivered }),
                status: 'accepted',
              }
              return
            }
            if (createdPreset === args.preset) {
              const handoffDelivered = forkPrompt === undefined
                ? undefined
                : await dispatchHarnessForkHandoff(gateway, sessionId, forkPrompt, active)
              entry.receipt = {
                ...receipt,
                sessionId,
                agentPreset: createdPreset,
                ...(handoffDelivered === undefined ? {} : { handoffDelivered }),
                status: 'accepted',
              }
              return
            }
            if (createdPreset !== undefined) {
              entry.receipt = { ...receipt, sessionId, agentPreset: createdPreset, status: 'rejected', reason: 'PRESET_MISMATCH' }
              return
            }
            // Older session/create decoders drop unknown fields silently and omit agentPreset.
            const selectedReceipt = await this.selectPresetOnCreatedSession(gateway, receipt, sessionId, args.preset, active)
            if (selectedReceipt.status === 'accepted' && forkPrompt !== undefined) {
              selectedReceipt.handoffDelivered = await dispatchHarnessForkHandoff(gateway, sessionId, forkPrompt, active)
            }
            entry.receipt = selectedReceipt
            return
          }
          if (operation === 'remote_select_preset') {
            dispatched = true
            const result = await gateway.dispatch('agentPresets/select', { args: { agentId: args.sessionId, agentPreset: args.preset } }, active)
            if (!result.ok) {
              entry.receipt = { ...receipt, status: 'rejected', reason: mapPresetFailureReason(result.error?.code) }
              return
            }
            const committed = typeof result.value === 'string' && result.value.length > 0 ? result.value : args.preset!
            entry.receipt = { ...receipt, agentPreset: committed, status: 'accepted' }
            return
          }
          const endpoint = operation === 'remote_send_message' ? 'session/prompt' : 'session/cancel'
          const request = operation === 'remote_send_message'
            ? { sessionId: args.sessionId, requestId: receipt.requestId, mode: 'queue', content: [{ type: 'text', text: args.message }] }
            : { sessionId: args.sessionId }
          dispatched = true
          const result = await gateway.dispatch(endpoint, { args: { request } }, active)
          if (!result.ok) { entry.receipt = { ...receipt, status: 'rejected' }; return }
          const value = record(result.value)
          if (operation === 'remote_interrupt_session' && value.accepted !== true) {
            entry.receipt = { ...receipt, status: 'unknown' }
          } else entry.receipt = { ...receipt, status: 'accepted' }
        })
      } catch (error) {
        if (!dispatched) {
          // Safe to retry only when no mutation reached the carrier.
          if (this.ledger.get(args.operationId) === entry) this.ledger.delete(args.operationId)
          if (error instanceof RemoteSessionToolError && error.explicit) throw error
          fail('REMOTE_PREFLIGHT_FAILED: No mutation was dispatched. Check login and target identifiers.')
        }
        // Preserve a confirmed reply even if carrier cleanup fails afterwards.
        if (entry.receipt.status === 'pending') entry.receipt = { ...receipt, status: 'unknown' }
      }
      return entry.receipt
    })
    this.ledger.set(args.operationId, entry)
    return entry.pending
  }

  private async wait(args: z.infer<typeof sessionToolInputs.remote_wait_sessions>, signal: AbortSignal) {
    const keys = args.targets.map(item => JSON.stringify(item))
    if (new Set(keys).size !== keys.length) fail('DUPLICATE_WAIT_TARGET')
    const stop = new AbortController()
    const active = AbortSignal.any([signal, stop.signal])
    const states = args.targets.map(item => ({ ...item, status: 'unknown' as Status }))
    let timedOut = false
    // A zero timeout is an immediate snapshot, not a zero-budget connection attempt.
    let timer: ReturnType<typeof setTimeout> | undefined
    if (args.timeoutMs > 0) timer = setTimeout(() => { timedOut = true; stop.abort() }, args.timeoutMs)
    // A device has one control connection. Share it across targets on that Host.
    const hostIds = new Set(states.map(item => item.hostId))
    const observe = async (remote: ConnectedRemote, current: AbortSignal, index: number) => {
      const item = states[index]!
      try {
        if (item.backend !== 'harness') {
          const workspace = await RemoteAcpToolWorkspace.open(remote, item, current)
          do {
            item.status = await workspace.status(item.sessionId)
            if (args.timeoutMs === 0 || item.status !== 'running') return
            await delay(1000, undefined, { signal: current })
          } while (!current.aborted)
          return
        }
        if (!remote.features.remoteGateway) fail('HARNESS_SESSIONS_UNAVAILABLE')
        const gateway = new RemoteTypertGateway(remote.client)
        const row = await this.requireSession(gateway, item, current)
        const source = await gateway.open('session/follow', { args: { request: { address: address(item.sessionId), maxMessages: 20 } } }, current)
        const iterator = source[Symbol.asyncIterator]()
        try {
          const observed = new ObservedState(row)
          const snapshot = await iterator.next()
          if (snapshot.done || record(snapshot.value).type !== 'snapshot') fail('INVALID_SESSION_SNAPSHOT')
          observed.snapshot(record(snapshot.value))
          states[index]!.status = observed.status
          if (args.timeoutMs === 0 || observed.status !== 'running') return
          while (!current.aborted) {
            const next = await iterator.next()
            if (next.done) { current.throwIfAborted(); fail('SESSION_STREAM_CLOSED') }
            observed.frame(record(next.value))
            states[index]!.status = observed.status
            if (observed.status !== 'running') return
          }
          current.throwIfAborted()
        } finally { await iterator.return?.() }
      } catch {
        if (!current.aborted) item.status = 'unavailable'
      }
    }
    const workers = [...hostIds].map(async hostId => {
      const entries = [...states.entries()].filter(([, item]) => item.hostId === hostId)
      try {
        await this.connect(hostId, active, async (remote, current) => {
          const groupStop = new AbortController()
          const observation = AbortSignal.any([current, groupStop.signal])
          const readers = entries.map(([index]) => observe(remote, observation, index))
          try {
            if (args.timeoutMs === 0) await Promise.all(readers)
            else await Promise.race(readers)
          } finally {
            groupStop.abort()
            await Promise.allSettled(readers)
          }
        })
      } catch {
        if (!active.aborted) for (const [, item] of entries) item.status = 'unavailable'
      }
    })
    try {
      if (args.timeoutMs === 0) await Promise.all(workers)
      else await Promise.race(workers)
    } finally {
      if (timer !== undefined) clearTimeout(timer)
      stop.abort()
      await Promise.allSettled(workers)
    }
    signal.throwIfAborted()
    return { sessions: states, timedOut }
  }
}

function target(args: WorkspaceTarget): WorkspaceTarget {
  return { hostId: args.hostId, backend: args.backend, workspaceId: args.workspaceId }
}
function address(sessionId: string) { return { kind: 'session', sessionId } }
async function createWorktreeForSession(
  remote: ConnectedRemote,
  args: { backend: string; workspaceId: string; operationId: string },
  worktree: WorktreeOption,
  signal: AbortSignal,
): Promise<WorkspaceWorktreeCreateResult> {
  if (remote.features.workspaceWorktree !== true) {
    fail('WORKTREE_UNAVAILABLE: This Host does not support isolated Git worktree sessions.', true)
  }
  const branchSpec: WorktreeBranchSpec = worktree.mode === 'existing'
    ? { mode: 'existing', branch: worktree.branch! }
    : worktree.mode === 'create' || (worktree.mode === undefined && worktree.branch !== undefined)
      ? {
          mode: 'create',
          branch: worktree.branch!,
          ...(worktree.baseBranch === undefined ? {} : { baseBranch: worktree.baseBranch }),
        }
      : {
          mode: 'auto',
          ...(worktree.baseBranch === undefined ? {} : { baseBranch: worktree.baseBranch }),
        }
  const client = new WorkspaceWorktreeClient(remote.client)
  try {
    return await client.create({
      target: { kind: 'workspace', backend: args.backend, workspaceId: args.workspaceId },
      branchSpec,
      ...(worktree.name === undefined ? {} : { name: worktree.name }),
      registerWorkspace: true,
      operationId: args.operationId,
    }, signal)
  } catch (error) {
    if (error instanceof RemoteSessionToolError) throw error
    const code = error instanceof Error && 'code' in error && typeof error.code === 'string'
      ? error.code
      : undefined
    if (
      code !== undefined
      && (code.startsWith('WORKTREE_')
        || code === 'REQUEST_CONFLICT'
        || code === 'RATE_LIMITED'
        || code === 'RPC_TIMEOUT'
        || code === 'FEATURE_NOT_SUPPORTED'
        || code === 'INVALID_MESSAGE')
    ) {
      fail(code, true)
    }
    fail('WORKTREE_CREATE_FAILED', true)
    throw new RemoteSessionToolError('WORKTREE_CREATE_FAILED', true)
  }
}
function toWorktreeReceipt(created: WorkspaceWorktreeCreateResult): WorktreeReceipt {
  return {
    path: created.worktreePath,
    branch: created.branch,
    ...(created.baseBranch === undefined ? {} : { baseBranch: created.baseBranch }),
    mainRepoPath: created.mainRepoPath,
    worktreeName: created.worktreeName,
    created: created.created,
  }
}

async function dispatchHarnessForkHandoff(
  gateway: RemoteTypertGateway,
  sessionId: string,
  handoffPrompt: string,
  signal: AbortSignal,
): Promise<boolean> {
  try {
    const res = await gateway.dispatch('session/prompt', {
      args: {
        request: {
          sessionId,
          requestId: uuidV7(),
          mode: 'queue',
          content: [{ type: 'text', text: handoffPrompt }],
        },
      },
    }, signal)
    return res.ok
  } catch {
    return false
  }
}

function escapeHandoffTags(text: string): string {
  return text
    .replace(/<(\/?handoff_context)/giu, '&lt;$1')
    .replace(/<!--(\s*dsh-handoff:)/giu, '&lt;!--$1')
}

function extractTextFromEventData(data: Record<string, unknown>): string {
  const parts: string[] = []
  const content = data.content ?? record(data.message).content
  if (typeof content === 'string') {
    parts.push(content)
  } else if (Array.isArray(content)) {
    for (const block of content) {
      const item = record(block)
      if (item.type === 'text' && typeof item.text === 'string') {
        parts.push(item.text)
      }
    }
  }
  if (parts.length === 0 && typeof data.text === 'string') {
    parts.push(data.text)
  }
  return parts.join('\n').trim()
}

function buildRemoteForkHandoffPrompt(input: {
  backend: string
  sourceSessionId: string
  sourceTitle?: string
  cwd?: string
  records: Record<string, unknown>[]
  instruction?: string
}): string {
  const entries: string[] = []
  for (const row of input.records) {
    const event = record(row.event)
    const type = String(event.type ?? '')
    const data = record(event.data)
    if (type === 'user/message' || type === 'user_message' || type === 'user') {
      const text = extractTextFromEventData(data)
      if (text.length > 0) entries.push(`[User]\n${escapeHandoffTags(text.slice(0, 2_000))}`)
    } else if (type === 'agent/message' || type === 'agent_message' || type === 'assistant/message' || type === 'assistant_message' || type === 'assistant') {
      const text = extractTextFromEventData(data)
      if (text.length > 0) entries.push(`[Assistant]\n${escapeHandoffTags(text.slice(0, 2_000))}`)
    }
  }

  const maxTranscriptChars = 18_000
  const selected: string[] = []
  let used = 0
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const block = entries[i]!
    if (selected.length > 0 && used + block.length + 2 > maxTranscriptChars) break
    selected.unshift(block.slice(0, maxTranscriptChars))
    used += block.length + 2
  }
  const omittedTurns = entries.length - selected.length
  const meta = {
    sourceBackend: input.backend,
    targetBackend: input.backend,
    ...(input.sourceTitle ? { sourceTitle: input.sourceTitle.slice(0, 200) } : {}),
    version: 1,
    sourceSessionId: input.sourceSessionId,
    ...(input.cwd ? { cwd: input.cwd.slice(0, 512) } : {}),
    preset: 'continue',
    turnsCount: selected.length,
    filesCount: 0,
    omittedTurns,
    createdAt: Date.now(),
  }
  const metaJson = JSON.stringify(meta)
    .replace(/--/gu, '\\u002d\\u002d')
    .replace(/</gu, '\\u003c')
    .replace(/>/gu, '\\u003e')
  const headerLines = [
    `Handoff from ${input.backend} to ${input.backend} (source session: ${input.sourceSessionId}${input.sourceTitle ? `, title: "${escapeHandoffTags(input.sourceTitle.replace(/\s+/gu, ' ').trim())}"` : ''}).`,
    `Workspace directory: ${input.cwd ? escapeHandoffTags(input.cwd.trim()) : '(unspecified)'}`,
    'Forked into an isolated Git worktree. Original session and main workspace remain isolated.',
    'Do NOT re-run completed steps, do NOT revert prior work unless instructed, and do NOT spawn another handoff or sub-thread. Proceed directly with the user instruction after this handoff context block.',
  ]
  const sections = [headerLines.join('\n')]
  if (selected.length > 0) {
    const omittedSuffix = omittedTurns > 0 ? `, ${omittedTurns} earlier items omitted` : ''
    sections.push(`Conversation history (${selected.length} turns${omittedSuffix}):\n\n${selected.join('\n\n')}`)
  }
  const envelope = `<!-- dsh-handoff:v1 ${metaJson} -->\n<handoff_context>\n${sections.join('\n\n')}\n</handoff_context>`
  const rawInstruction = input.instruction?.trim()
  const safeInstruction = rawInstruction && rawInstruction.length > 0
    ? (rawInstruction.startsWith('/') ? `Continue: ${rawInstruction}` : rawInstruction)
    : 'Continue from the forked session context above in this isolated Git worktree.'
  return `${envelope}\n\n${safeInstruction}`
}
function extractAgentPreset(...sources: unknown[]): string | null | undefined {
  for (const source of sources) {
    const obj = record(source)
    const values = record(record(obj.projections).values)
    if (Object.hasOwn(values, 'agentPreset')) {
      const value = values.agentPreset
      if (value === null) return null
      if (typeof value === 'string' && value.length > 0) return value.slice(0, 128)
    }
    const header = record(obj.header)
    const direct = Object.hasOwn(obj, 'agentPreset') ? obj.agentPreset
      : Object.hasOwn(header, 'agentPreset') ? header.agentPreset : undefined
    if (direct === null) return null
    if (typeof direct === 'string' && direct.length > 0) return direct.slice(0, 128)
  }
  return undefined
}
function mapPresetFailureReason(code: unknown): string {
  switch (code) {
    case 'agent-preset/not-found': return 'PRESET_NOT_FOUND'
    case 'agent-preset/invalid': return 'PRESET_BROKEN'
    case 'agent-preset/locked': return 'PRESET_LOCKED'
    case 'agent-preset/conflict':
    case 'gateway/method-not-found': return 'AGENT_PRESETS_UNAVAILABLE'
    case 'gateway/lookup-not-found':
    case 'session/not-found': return 'SESSION_NOT_FOUND'
    default: return 'PRESET_SELECT_FAILED'
  }
}
function summary(row: SessionRow) {
  const agentPreset = extractAgentPreset(row)
  return {
    sessionId: row.sessionId,
    title: (row.title ?? '').slice(0, 500),
    ...(agentPreset === undefined ? {} : { agentPreset }),
    running: row.running,
    blank: row.blank,
    updatedAt: row.updatedAt,
  }
}

async function first(gateway: RemoteTypertGateway, endpoint: string, args: Record<string, unknown>, signal: AbortSignal) {
  const stop = new AbortController()
  const source = await gateway.open(endpoint, { args }, AbortSignal.any([signal, stop.signal]))
  const iterator = source[Symbol.asyncIterator]()
  try {
    const next = await iterator.next()
    signal.throwIfAborted()
    if (next.done) fail('REMOTE_STREAM_CLOSED')
    return record(next.value)
  } finally {
    stop.abort()
    await iterator.return?.()
  }
}
function historyRecords(page: Record<string, unknown>): Record<string, unknown>[] {
  if (!Array.isArray(page.records) || typeof page.hasMore !== 'boolean') fail('INVALID_HISTORY_PAGE')
  return (page.records as unknown[]).map(value => {
    const row = record(value), event = record(row.event)
    if (!['event', 'chunks'].includes(String(row.type)) || !Number.isSafeInteger(event.seq)
      || Number(event.seq) < 0 || typeof event.type !== 'string') fail('INVALID_HISTORY_RECORD')
    return row
  })
}
function boundedHistory(records: Record<string, unknown>[], hasMore: boolean, throughSeq: unknown) {
  if (!Number.isSafeInteger(throughSeq) || Number(throughSeq) < -1) fail('INVALID_HISTORY_CURSOR')
  if (records.some(row => Number(record(row.event).seq) > Number(throughSeq))) fail('INVALID_HISTORY_CURSOR')
  const selected: Array<{ seq: number; type: string; json: string; truncated: boolean }> = []
  let budget = 48_000
  for (const row of [...records].reverse()) {
    const event = record(row.event), json = JSON.stringify(row)
    if (selected.length > 0 && json.length > budget) break
    const text = json.slice(0, Math.min(budget, 16_000))
    selected.unshift({ seq: Number(event.seq), type: String(event.type), json: text, truncated: text.length < json.length })
    budget -= text.length
    if (budget <= 0) break
  }
  const more = hasMore || selected.length < records.length
  if (more && selected.length === 0) fail('INVALID_HISTORY_PAGE')
  const beforeSeq = selected.length === 0 ? undefined : Math.min(...selected.map(row => row.seq))
  if (more && beforeSeq === 0) fail('INVALID_HISTORY_PAGE')
  return { records: selected, hasMore: more,
    nextCursor: more && beforeSeq !== undefined && beforeSeq > 0 ? { throughSeq, beforeSeq } : null }
}

/** Status is execution state, never a claim that the user's objective is complete. */
class ObservedState {
  status: Status
  private running: boolean
  private queued = false
  private failed = false
  private readonly approvals = new Set<string>()
  private readonly questions = new Set<string>()
  constructor(row: SessionRow) { this.running = row.running; this.status = row.running ? 'running' : 'idle'; this.projection('inbox', record(record(row.projections).values).inbox) }
  snapshot(value: Record<string, unknown>) {
    // The snapshot is newer than preflight catalog lookup. Its latest native
    // lifecycle event resolves a turn starting/ending between those requests.
    for (const row of historyRecords(value)) this.event(record(row.event), true)
    const values = record(record(value.projections).values)
    if ('inbox' in values) this.projection('inbox', values.inbox)
    this.update()
  }
  frame(value: Record<string, unknown>) {
    if (value.type === 'event' || value.type === 'chunks') this.event(record(value.event), true)
    else if (value.type === 'projection' && typeof value.key === 'string') this.projection(value.key, value.value)
    this.update()
  }
  private event(event: Record<string, unknown>, live: boolean) {
    const data = record(event.data), id = typeof data.id === 'string' ? data.id : undefined
    if (event.type === 'turn/start') { this.failed = false; this.approvals.clear(); this.questions.clear(); if (live) { this.running = true; this.queued = false } }
    if (event.type === 'turn/end') { this.failed = [data.reason, record(data.reason).kind].some(reason => reason === 'error' || reason === 'failed'); this.approvals.clear(); this.questions.clear(); if (live) this.running = false }
    if (event.type === 'approval/asked' && id) this.approvals.add(id)
    if (event.type === 'approval/decided' && id) this.approvals.delete(id)
    const callId = record(record(data.message).source).callId ?? data.callId ?? data.id
    if (event.type === 'tool/call' && (data.name ?? data.toolName) === 'ask_user_question' && typeof callId === 'string') this.questions.add(callId)
    if (event.type === 'tool/result' && typeof callId === 'string') this.questions.delete(callId)
  }
  private projection(key: string, value: unknown) {
    if (key === 'inbox') this.queued = Array.isArray(record(value)['next-turn']) && (record(value)['next-turn'] as unknown[]).length > 0
    this.update()
  }
  private update() {
    this.status = this.running && (this.approvals.size > 0 || this.questions.size > 0) ? 'needs_user_input'
      : this.running || this.queued ? 'running' : this.failed ? 'failed' : 'idle'
  }
}
