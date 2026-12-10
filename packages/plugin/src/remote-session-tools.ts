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
const workspaceBackend = z.string().refine(value => value === 'harness' || (value === value.trim() && isValidAcpBackendId(value)))
const workspace = harnessWorkspace.extend({
  backend: workspaceBackend,
  workspaceId: z.string().min(1).max(50_000),
})
const session = workspace.extend({ sessionId: z.string().min(1).max(290) })
const workspaceRef = z.object({
  hostId: id,
  backend: workspaceBackend.default('harness'),
  // ACP workspace ids encode the backend and cwd (`acp:cwd:<backend>:<path>`)
  // and routinely exceed the 256-character native identifier bound. The
  // pre-refactor `workspace` schema accepted up to 50_000 characters.
  workspaceId: z.string().min(1).max(50_000).optional(),
}).strict()
const sessionRef = workspaceRef.extend({ sessionId: z.string().min(1).max(290) })
// Session-addressed tools accept an omitted backend and fall back to Harness,
// matching remote_list_sessions/remote_send_message and their published schema.
const sessionTarget = session.extend({ backend: workspaceBackend.default('harness') })
const harnessSessionTarget = harnessSession.extend({ backend: z.literal('harness').default('harness') })
const operationId = z.string().regex(/^[A-Za-z0-9_-]{16,128}$/)
const cursor = z.object({ throughSeq: sequence, beforeSeq: sequence }).strict().refine(value => value.beforeSeq <= value.throughSeq)
export const sessionToolInputs = {
  remote_upload_file: harnessSession.extend({ operationId, localPath: z.string().min(1).max(4096).refine(value => isAbsolute(value) && !value.includes('\0')),
    name: z.string().min(1).refine(value => Buffer.byteLength(value, 'utf8') <= 220 && value !== '.' && value !== '..' && !/[\\/:\x00-\x1f\x7f]/u.test(value)).optional() }),
  remote_download_file: harnessSession.extend({ path: z.string().min(1).max(4096).refine(value => {
    const normalized = /^[a-z]:[/\\]/iu.test(value) ? value.slice(3).replaceAll('\\', '/') : value
    const path = value.startsWith('/') ? normalized.slice(1) : normalized
    return !/[\0\\:]/u.test(path) && path.split('/').every(part => part !== '..' && part !== '')
  }) }),
  remote_list_presets: hostTarget.extend({ workspaceId: id.optional() }),
  remote_list_sessions: workspaceRef.extend({ offset: sequence.max(100_000).default(0), limit: z.number().int().min(1).max(100).default(30) }),
  remote_read_session: sessionTarget.extend({ cursor: cursor.optional(), maxMessages: z.number().int().min(1).max(50).default(20) }),
  remote_create_session: workspace.extend({ operationId, preset: presetId.optional() }).refine(args => args.backend === 'harness' || args.preset === undefined),
  remote_create_worktree: harnessWorkspace.extend({ operationId, branch: worktreeBranchSchema,
    name: worktreeNameSchema.optional(), cutout: z.boolean().optional() }),
  remote_select_preset: harnessSessionTarget.extend({ operationId, preset: presetId }),
  remote_send_message: sessionRef.extend({ operationId, message: z.string().min(1).max(64 * 1024).refine(value => value.trim().length > 0) }),
  remote_interrupt_session: sessionTarget.extend({ operationId }),
  remote_wait_sessions: z.object({ targets: z.array(session).min(1).max(8), timeoutMs: z.number().int().min(0).max(60_000).default(30_000) }).strict(),
  remote_get_operation: z.object({ operationId }).strict(),
}
export type SessionToolOperation = keyof typeof sessionToolInputs
export type SessionTarget = z.infer<typeof session>
type WorkspaceTarget = z.infer<typeof workspace>
type MutationTarget = Omit<WorkspaceTarget, 'workspaceId'> & { workspaceId?: string }
type Mutation = 'remote_create_session' | 'remote_select_preset' | 'remote_send_message' | 'remote_interrupt_session'
type Status = 'running' | 'idle' | 'needs_user_input' | 'failed' | 'unavailable' | 'unknown'
type Receipt = Omit<WorkspaceTarget, 'workspaceId'> & {
  workspaceId?: string
  operationId: string
  status: 'pending' | 'accepted' | 'rejected' | 'unknown'
  sessionId?: string
  requestId?: string
  agentPreset?: string | null
  reason?: string
  path?: string
  created?: boolean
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
type WorkspaceRow = z.infer<typeof workspaceRow>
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
        if (args.backend !== 'harness') {
          if (args.workspaceId === undefined) fail('WORKSPACE_REQUIRED: Pass workspaceId for ACP backends.', true)
          return this.connect(args.hostId, signal, async (remote, active) => {
            const workspace = await RemoteAcpToolWorkspace.open(remote, args as WorkspaceTarget, active)
            return { ...target(args), ...await workspace.list(args.offset, args.limit) }
          })
        }
        return this.onHost(args, signal, async (gateway, active) => {
          const all = args.workspaceId === undefined ? await this.catalogAll(gateway, active) : undefined
          const rows = all?.rows ?? await this.catalog(gateway, args as WorkspaceTarget, active)
          const sorted = rows.sort((a, b) => b.updatedAt - a.updatedAt || a.sessionId.localeCompare(b.sessionId))
          const items = sorted.slice(args.offset, args.offset + args.limit)
            .map(row => all === undefined ? summary(row) : { ...summary(row), workspaceId: all.owners.get(row.sessionId) })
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

  private async workspaceBaseline(gateway: RemoteTypertGateway, signal: AbortSignal): Promise<WorkspaceRow[]> {
    const baseline = await first(gateway, 'workspace/follow', {}, signal)
    if (baseline.type !== 'baseline') fail('INVALID_WORKSPACE_BASELINE')
    return z.array(workspaceRow).max(MAX_REMOTE_WORKSPACES).parse(record(baseline.value).items)
  }

  private async requireWorkspace(gateway: RemoteTypertGateway, args: WorkspaceTarget, signal: AbortSignal, known?: WorkspaceRow) {
    if (known !== undefined) return known
    const rows = await this.workspaceBaseline(gateway, signal)
    const found = rows.find(row => row.workspaceId === args.workspaceId)
    if (!found) fail('WORKSPACE_NOT_FOUND')
    return found!
  }

  private async catalog(gateway: RemoteTypertGateway, args: WorkspaceTarget, signal: AbortSignal, known?: WorkspaceRow): Promise<SessionRow[]> {
    const found = await this.requireWorkspace(gateway, args, signal, known)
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

  private async catalogAll(gateway: RemoteTypertGateway, signal: AbortSignal): Promise<{ rows: SessionRow[]; owners: Map<string, string> }> {
    const owners = new Map<string, string>()
    for (const workspace of await this.workspaceBaseline(gateway, signal)) {
      for (const sessionId of workspace.sessionIds) owners.set(sessionId, workspace.workspaceId)
    }
    const response = record(await gateway.invoke({ namespace: 'session', method: 'list', args: { _request: {} }, signal }))
    const rows = z.array(rowSchema).parse(response.items)
    const owned = rows.filter(row => owners.has(row.sessionId) && row.parentSessionId === undefined && row.origin === undefined)
    return { owners, rows: owned.length > MAX_REMOTE_SESSIONS ? owned.slice(0, MAX_REMOTE_SESSIONS) : owned }
  }

  private async owningWorkspace(gateway: RemoteTypertGateway, sessionId: string, signal: AbortSignal): Promise<WorkspaceRow> {
    const owner = (await this.workspaceBaseline(gateway, signal)).find(row => row.sessionIds.includes(sessionId))
    if (!owner) fail('SESSION_NOT_IN_WORKSPACE', true)
    return owner!
  }

  private async requireSession(gateway: RemoteTypertGateway, args: SessionTarget, signal: AbortSignal, known?: WorkspaceRow) {
    const row = (await this.catalog(gateway, args, signal, known)).find(row => row.sessionId === args.sessionId)
    if (!row) fail('SESSION_NOT_IN_WORKSPACE')
    return row!
  }

  private async requireSendTarget(gateway: RemoteTypertGateway, sessionId: string, signal: AbortSignal): Promise<void> {
    const response = record(await gateway.invoke({ namespace: 'session', method: 'list', args: { _request: {} }, signal }))
    const rows = z.array(rowSchema).parse(response.items)
    const row = rows.find(item => item.sessionId === sessionId)
    if (row === undefined) {
      const roots = rows.filter(item => item.parentSessionId === undefined && item.origin === undefined)
      if (roots.length < MAX_REMOTE_SESSIONS || roots.length !== rows.length) fail('SESSION_NOT_IN_WORKSPACE')
      return
    }
    if (row.parentSessionId !== undefined || row.origin !== undefined) fail('SESSION_NOT_IN_WORKSPACE')
  }

  private async mutate(operation: Mutation,
    args: MutationTarget & { operationId: string; sessionId?: string; message?: string; preset?: string }, signal: AbortSignal): Promise<Receipt> {
    const fingerprint = createHash('sha256').update(JSON.stringify([operation, args.hostId, args.backend,
      args.workspaceId, args.sessionId ?? null, args.message ?? null, args.preset ?? null])).digest('hex')
    const old = this.ledger.get(args.operationId)
    if (old) {
      if (old.fingerprint !== fingerprint) fail('OPERATION_ID_CONFLICT')
      return old.pending
    }
    if (this.ledger.size >= 512) fail('OPERATION_RECEIPT_LIMIT')
    const receipt: Receipt = { ...target(args), operationId: args.operationId, status: 'pending',
      ...(args.sessionId === undefined ? {} : { sessionId: args.sessionId }),
      ...(operation === 'remote_send_message' ? { requestId: uuidV7() } : {}) }
    let dispatched = false
    // Defer preflight so the entry exists before any concurrent caller can enter.
    const entry: LedgerEntry = { fingerprint, receipt, pending: undefined! }
    entry.pending = Promise.resolve().then(async () => {
      try {
        if (args.backend !== 'harness') {
          if (args.workspaceId === undefined) fail('WORKSPACE_REQUIRED: Pass workspaceId for ACP backends.', true)
          await this.connect(args.hostId, signal, async (remote, active) => {
            const workspace = await RemoteAcpToolWorkspace.open(remote, args as WorkspaceTarget, active)
            if (args.sessionId !== undefined) {
              const state = await workspace.status(args.sessionId)
              if (operation === 'remote_send_message' && state !== 'idle') fail('ACP_SESSION_BUSY', true)
              if (operation === 'remote_interrupt_session' && state === 'idle') fail('ACP_SESSION_IDLE', true)
            }
            active.throwIfAborted()
            dispatched = true
            if (operation === 'remote_create_session') receipt.sessionId = await workspace.create()
            else if (operation === 'remote_send_message') {
              if (!await workspace.send(args.sessionId!, args.message!, receipt.requestId!)) {
                receipt.status = 'rejected'
                return
              }
            } else await workspace.interrupt(args.sessionId!)
            receipt.status = 'accepted'
          })
          return receipt
        }
        await this.onHost(args, signal, async (gateway, active) => {
          let owner: WorkspaceRow | undefined
          if (args.workspaceId === undefined) {
            owner = await this.owningWorkspace(gateway, args.sessionId!, active)
            receipt.workspaceId = owner.workspaceId
          }
          const resolved = { ...args, workspaceId: owner?.workspaceId ?? args.workspaceId! }
          if (operation === 'remote_create_session') {
            await this.requireWorkspace(gateway, resolved, active)
            if (resolved.preset !== undefined) await this.requirePresetAvailable(gateway, resolved.preset, active)
          } else if (operation === 'remote_send_message' && owner !== undefined) {
            await this.requireSendTarget(gateway, resolved.sessionId!, active)
          } else {
            const row = await this.requireSession(gateway, resolved as SessionTarget, active, owner)
            if (operation === 'remote_select_preset') {
              if (!row.blank) fail('PRESET_LOCKED: Preset can only be selected before the session starts its first turn.', true)
              await this.requirePresetAvailable(gateway, resolved.preset!, active)
            }
          }
          active.throwIfAborted()
          if (operation === 'remote_create_session') {
            dispatched = true
            const createRequest = resolved.preset === undefined
              ? { workspaceId: resolved.workspaceId }
              : { workspaceId: resolved.workspaceId, agentPreset: resolved.preset }
            const result = await gateway.dispatch('session/create', { args: { request: createRequest } }, active)
            if (!result.ok) {
              if (resolved.preset !== undefined && result.error?.code === 'gateway/arguments-invalid') {
                // Older Host strictCodec rejects agentPreset on session/create; no session was created yet.
                const fallback = await gateway.dispatch('session/create', { args: { request: { workspaceId: resolved.workspaceId } } }, active)
                if (!fallback.ok) { entry.receipt = { ...receipt, status: 'rejected' }; return }
                const sessionId = id.parse(record(fallback.value).sessionId)
                receipt.sessionId = sessionId
                entry.receipt = await this.selectPresetOnCreatedSession(gateway, receipt, sessionId, resolved.preset, active)
                return
              }
              entry.receipt = {
                ...receipt,
                status: 'rejected',
                ...(resolved.preset === undefined ? {} : { reason: mapPresetFailureReason(result.error?.code) }),
              }
              return
            }
            const value = record(result.value)
            const sessionId = id.parse(value.sessionId)
            receipt.sessionId = sessionId
            const createdPreset = extractAgentPreset(value)
            if (resolved.preset === undefined) {
              entry.receipt = { ...receipt, sessionId, ...(createdPreset === undefined ? {} : { agentPreset: createdPreset }), status: 'accepted' }
              return
            }
            if (createdPreset === resolved.preset) {
              entry.receipt = { ...receipt, sessionId, agentPreset: createdPreset, status: 'accepted' }
              return
            }
            if (createdPreset !== undefined) {
              entry.receipt = { ...receipt, sessionId, agentPreset: createdPreset, status: 'rejected', reason: 'PRESET_MISMATCH' }
              return
            }
            // Older session/create decoders drop unknown fields silently and omit agentPreset.
            entry.receipt = await this.selectPresetOnCreatedSession(gateway, receipt, sessionId, resolved.preset, active)
            return
          }
          if (operation === 'remote_select_preset') {
            dispatched = true
            const result = await gateway.dispatch('agentPresets/select', { args: { agentId: resolved.sessionId, agentPreset: resolved.preset } }, active)
            if (!result.ok) {
              entry.receipt = { ...receipt, status: 'rejected', reason: mapPresetFailureReason(result.error?.code) }
              return
            }
            const committed = typeof result.value === 'string' && result.value.length > 0 ? result.value : resolved.preset!
            entry.receipt = { ...receipt, agentPreset: committed, status: 'accepted' }
            return
          }
          const endpoint = operation === 'remote_send_message' ? 'session/prompt' : 'session/cancel'
          const request = operation === 'remote_send_message'
            ? { sessionId: resolved.sessionId, requestId: receipt.requestId, mode: 'queue', content: [{ type: 'text', text: resolved.message }] }
            : { sessionId: resolved.sessionId }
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

function target(args: { hostId: string; backend: string; workspaceId?: string }) {
  return { hostId: args.hostId, backend: args.backend, ...(args.workspaceId === undefined ? {} : { workspaceId: args.workspaceId }) }
}
function address(sessionId: string) { return { kind: 'session', sessionId } }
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
