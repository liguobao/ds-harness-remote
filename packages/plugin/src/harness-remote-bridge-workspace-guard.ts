import { lstat, realpath, stat } from 'node:fs/promises'
import { dirname, isAbsolute, join, parse, posix, relative, resolve, sep, win32 } from 'node:path'
import { MAX_COMPLETE_WORKSPACE_READ_BYTES, type HarnessRemoteCallParams } from '@ds-harness-remote/protocol'
import { z } from 'zod'
import type { CodexWorkspaceBridge } from './codex-workspace-bridge.js'
import { workspaceFileArgs, workspaceLocation } from './harness-carrier-compat.js'
import {
  isDshV022OrNewer,
  isDshV02OrNewer,
  isJsonRecord,
  isRecord,
  record,
  requiresWorkspaceChangePath,
  typertArgsEnvelope,
} from './harness-remote-bridge-helpers.js'
import { hasWorkspaceLocation } from './harness-version.js'
import { hostPathSyntax, isAbsoluteHostPath, type HostPathSyntax } from './host-path.js'
import { isMessageFilePath, type MessageFileAttachment, type MessageFileAttachments } from './message-file-attachment.js'
import { RpcError } from './rpc-router.js'
import { workspaceFileFailure } from './safe-error.js'
import { tmpFileRoot } from './tmp-file-root.js'
import type { LocalTypertGateway, TypertRpcResult } from './typert-gateway-contract.js'
import { ordinaryUserFile, userFileReadRoot, wslWorkspacePathAlias } from './workspace-file-policy.js'
import { inspectWorkspacePath } from './workspace-path-guard.js'
import { workspaceUploadMaxBytes } from './workspace-transfer-limits.js'

export type NativeWorkspaceResolver = (sessionId: string, signal: AbortSignal) => Promise<string | undefined>

/** One authorized (host, rootDir) binding of a Session, as resolved by DSH 0.4 `workspaceFiles.scopeOf`. */
export interface WorkspaceFileScopeRoot {
  readonly host: { readonly kind: 'local' } | { readonly kind: 'exec-host'; readonly id: string }
  readonly rootDir: string
}

/** The authorized Session scope other Host services use to address workspace files. */
export interface WorkspaceFileScopeLike {
  readonly roots: readonly WorkspaceFileScopeRoot[]
}

/** DSH 0.4 `workspaceFiles` service face needed to resolve a Session's execution host. */
export interface WorkspaceFileScopeService {
  scopeOf(sessionId: string, signal?: AbortSignal): Promise<WorkspaceFileScopeLike | undefined>
}

interface ResolvedWorkspaceRoot {
  readonly root: string
  readonly cwd: string
  /** Execution host identifier; absent for the local filesystem. */
  readonly hostId?: string
}

export interface WorkspaceReadTransportInfo {
  mode?: () => string | undefined
  member?: () => boolean
  maxUploadBytes?: () => number | undefined
}

export const WORKSPACE_FILE_READ_ENDPOINTS = new Set([
  'workspaceFiles/read',
  'workspaceFiles/readBytes',
  'workspaceFiles/readAll',
  'workspaceFiles/readRelated',
  'workspaceFiles/stat',
])

export const OFFICE_RENDER_ENDPOINTS = new Set([
  'officeToPdf/render',
  'officeKit/render',
])

const MAX_READ_BYTES = 4 * 1024 * 1024

const workspaceSearchPayloadSchema = z.object({ args: z.object({
  location: workspaceLocation.optional(),
  workspaceFileScopeId: z.string().min(1),
  request: z.object({
    query: z.string(),
    excludedPaths: z.array(z.string()),
    includeHidden: z.boolean(),
    respectGitignore: z.boolean(),
  }).strict(),
}).strict() }).strict()

export interface WorkspaceFileGuardOptions {
  readonly gateway: LocalTypertGateway
  readonly messageFiles: MessageFileAttachments
  readonly harnessVersion?: string
  readonly codexWorkspace?: CodexWorkspaceBridge
  readonly resolveWorkspaceRoot?: NativeWorkspaceResolver
  readonly attachmentHostPath?: (ref: MessageFileAttachment) => string | undefined
  readonly workspaceReadTransport?: WorkspaceReadTransportInfo
  readonly resolveWorkspaceFileScopes?: () => WorkspaceFileScopeService | undefined
}

/**
 * Enforces workspace containment, execution-host scope authorization, message
 * attachment resolution, and complete-read size limits for native workspace calls.
 */
export class WorkspaceFileGuard {
  constructor(private readonly options: WorkspaceFileGuardOptions) {}

  get hasAuthority(): boolean {
    return this.options.resolveWorkspaceRoot !== undefined || this.options.resolveWorkspaceFileScopes?.() !== undefined
  }

  supportsBinaryWorkspaceRead(): boolean {
    return isDshV022OrNewer(this.options.harnessVersion)
  }

  async prepareNativeWorkspaceCall(
    endpoint: string,
    nativePayload: unknown,
    signal: AbortSignal,
    clientHostId?: string,
  ): Promise<{ payload: unknown; hostId?: string }> {
    let payload = nativePayload
    let workspaceHostId: string | undefined

    if (endpoint === 'workspaceFiles/search') {
      const prepared = await this.prepareWorkspaceSearchPayload(payload, signal)
      payload = prepared.payload
      workspaceHostId = prepared.hostId
    } else if (isWorkspaceReadOrOfficeEndpoint(endpoint) && isMessageFilePath(typertArgsEnvelope(record(payload)).path)) {
      if (clientHostId !== undefined) {
        throw workspaceFileFailure('WORKSPACE_PATH_DENIED', 'The requested execution host is not authorized for this session.', 'outside-root')
      }
      payload = await this.resolveMessageFilePayload(payload, endpoint, signal)
    } else if (this.hasAuthority && isNativeWorkspaceGuardedEndpoint(endpoint)) {
      const verified = await this.assertNativeWorkspaceFileCall(endpoint, payload, signal, clientHostId)
      payload = verified.payload
      workspaceHostId = verified.hostId
    }

    // A client-claimed execution host is usable only after a branch above
    // matched it against the Session scope. Never drop or forward an
    // unverified claim.
    if (clientHostId !== undefined && workspaceHostId === undefined) {
      throw workspaceFileFailure('WORKSPACE_PATH_DENIED', 'The requested execution host is not authorized for this session.', 'outside-root')
    }
    return workspaceHostId === undefined ? { payload } : { payload, hostId: workspaceHostId }
  }

  private async prepareWorkspaceSearchPayload(
    nativePayload: unknown,
    signal: AbortSignal,
  ): Promise<{ payload: unknown; hostId?: string }> {
    const search = workspaceSearchPayloadSchema.parse(nativePayload)
    const searchHostId = search.args.location?.hostId
    const workspace = await this.resolveWorkspaceRootForSession(search.args.workspaceFileScopeId, signal, searchHostId)
    if (!workspace) {
      throw workspaceFileFailure('WORKSPACE_UNAVAILABLE', 'The workspace is unavailable.', 'authority-unavailable')
    }
    const { location, ...args } = search.args
    const directory = location === undefined ? '.' : await this.verifyWorkspacePathForTarget(
      workspace, location.path, 'workspaceFiles/search', false, false,
    )
    const located = hasWorkspaceLocation(this.options.harnessVersion)
    if (!located && directory !== '.') {
      throw new RpcError('FEATURE_NOT_SUPPORTED', 'Directory-scoped search requires WorkspaceLocation.')
    }
    const payload = { args: located ? { ...args, path: resolveWorkspaceTargetPath(workspace, directory) } : args }
    return workspace.hostId === undefined ? { payload } : { payload, hostId: workspace.hostId }
  }

  completeWorkspaceResponseGuard(request: HarnessRemoteCallParams, response: TypertRpcResult): (() => void) | undefined {
    const office = OFFICE_RENDER_ENDPOINTS.has(request.endpoint)
    const readAll = request.endpoint === 'workspaceFiles/readAll'
    const args = typertArgsEnvelope(record(request.payload))
    if (!office && !readAll && (request.endpoint !== 'workspaceFiles/readBytes' || !isCompleteWorkspaceRead(args))) return
    // Before Harness 0.2.2, a path-based readBytes call without an explicit
    // range is rewritten into a bounded 4 MiB window, so its total file size
    // must not be treated as a complete-read quota check.
    if (request.endpoint === 'workspaceFiles/readBytes' && !isDshV022OrNewer(this.options.harnessVersion)
      && this.options.resolveWorkspaceRoot !== undefined && !this.options.codexWorkspace?.isCodeXScope(args.workspaceFileScopeId)) return
    if (!response.ok || !isJsonRecord(response.value)) return
    const dataBytes = extractResponsePayloadBytes(response.value, readAll)
    if (dataBytes === undefined) return
    const reportedBytes = typeof response.value.bytes === 'number' && Number.isSafeInteger(response.value.bytes) && response.value.bytes >= 0
      ? response.value.bytes : 0
    const bytes = Math.max(dataBytes, reportedBytes)
    return () => this.assertCompleteWorkspaceReadSize(bytes, office, readAll)
  }

  assertCompleteWorkspaceReadSize(bytes: number, office = false, readAll = false): void {
    const transport = this.options.workspaceReadTransport
    const networkLimit = workspaceUploadMaxBytes(transport?.mode?.(), transport?.member?.(), transport?.maxUploadBytes?.())
    const limit = office
      ? networkLimit
      : readAll ? Math.min(MAX_READ_BYTES, networkLimit) : Math.min(MAX_COMPLETE_WORKSPACE_READ_BYTES, networkLimit)
    if (bytes > limit) {
      throw workspaceFileFailure('WORKSPACE_TOO_LARGE', 'The requested workspace file is too large.', 'too-large')
    }
  }

  async resolveMessageFilePayload(payload: unknown, endpoint: string, signal: AbortSignal): Promise<unknown> {
    const deny = () => workspaceFileFailure('WORKSPACE_PATH_DENIED', 'The message attachment is unavailable.', 'outside-root')
    if (!isRecord(payload) || !isRecord(payload.args)) throw deny()
    const args = payload.args
    const sessionId = args.workspaceFileScopeId
    if (typeof sessionId !== 'string' || !isMessageFilePath(args.path)) throw deny()
    const reference = this.options.messageFiles.get(sessionId, args.path)
    if (reference === undefined || this.options.attachmentHostPath === undefined) throw deny()
    signal.throwIfAborted()

    const path = await resolveVerifiedAttachmentPath(this.options.attachmentHostPath, reference, deny)
    if (endpoint === 'workspaceFiles/readAll' && reference.bytes > MAX_READ_BYTES) {
      throw workspaceFileFailure('WORKSPACE_TOO_LARGE', 'The requested workspace file is too large.', 'too-large')
    }
    if (endpoint === 'workspaceFiles/readBytes') {
      return this.buildMessageFileReadBytesPayload(payload, args, path, reference.bytes, deny)
    }
    return { ...payload, args: { ...args, path } }
  }

  private buildMessageFileReadBytesPayload(
    payload: Record<string, unknown>,
    args: Record<string, unknown>,
    path: string,
    referenceBytes: number,
    deny: () => RpcError,
  ): Record<string, unknown> {
    const options = isRecord(args.options) ? args.options : {}
    if ('baseFile' in args || 'baseFile' in options) throw deny()
    if (!isRecord(options.range) && !isRecord(args.range)) {
      if (this.supportsBinaryWorkspaceRead()) {
        this.assertCompleteWorkspaceReadSize(referenceBytes)
      } else if (referenceBytes > MAX_READ_BYTES) {
        throw workspaceFileFailure('WORKSPACE_TOO_LARGE', 'The requested workspace file is too large.', 'too-large')
      }
      return { ...payload, args: { ...args, path } }
    }
    const range = byteOrLineRange(args)
    const offset = typeof range.offset === 'number' && Number.isSafeInteger(range.offset) && range.offset >= 0 ? range.offset : 0
    const length = typeof range.length === 'number' && Number.isSafeInteger(range.length) && range.length > 0
      ? Math.min(range.length, MAX_READ_BYTES) : MAX_READ_BYTES
    return { ...payload, args: { ...args, path, options: { ...options, range: { offset, length } } } }
  }

  private async verifyWorkspacePathForTarget(
    workspace: ResolvedWorkspaceRoot,
    path: string,
    endpoint: string,
    completeByteRead: boolean,
    external: boolean,
  ): Promise<string> {
    if (workspace.hostId !== undefined) {
      return verifyExecHostWorkspacePathContainment(workspace.root, path)
    }
    return this.verifyWorkspacePathContainment(workspace.root, path, endpoint, workspace.cwd, completeByteRead, external)
  }

  /**
   * Apply the complete-read and readAll size limits before fetching an
   * exec-host file. The local verifier reads `stat` locally; for an execution
   * host the same metadata comes from the official workspaceFiles/stat RPC.
   * A failed probe is left to the actual read and the response guard.
   */
  private async assertExecHostReadSize(
    endpoint: string,
    sessionId: string,
    hostId: string,
    path: string,
    completeByteRead: boolean,
    signal: AbortSignal,
  ): Promise<void> {
    let result: TypertRpcResult
    try {
      result = await this.options.gateway.dispatch('workspaceFiles/stat', {
        args: { workspaceFileScopeId: sessionId, location: { hostId, path } },
      }, signal)
    } catch {
      return
    }
    if (!result.ok || !isRecord(result.value)) return
    const { bytes } = result.value
    if (typeof bytes !== 'number' || !Number.isSafeInteger(bytes) || bytes < 0) return
    if (endpoint === 'workspaceFiles/readAll' && bytes > MAX_READ_BYTES) {
      throw workspaceFileFailure('WORKSPACE_TOO_LARGE', 'The requested workspace file is too large.', 'too-large')
    }
    if (completeByteRead) this.assertCompleteWorkspaceReadSize(bytes)
  }

  async assertNativeWorkspaceFileCall(
    endpoint: string,
    payload: unknown,
    signal: AbortSignal,
    clientHostId?: string,
  ): Promise<{ payload: unknown; hostId?: string }> {
    const rootPayload = isRecord(payload) ? payload : {}
    const args = typertArgsEnvelope(rootPayload)
    const legacyPathlessChanges = endpoint === 'workspaceFiles/changes'
      && !requiresWorkspaceChangePath(this.options.harnessVersion)
      && !Object.hasOwn(args, 'path')
    if (!legacyPathlessChanges && (endpoint === 'workspaceFiles/list' || endpoint === 'workspaceFiles/changes') && typeof args.path !== 'string') {
      throw new RpcError('INVALID_MESSAGE', 'A workspace path is required.')
    }
    const sessionId = extractWorkspaceScopeId(args)
    if (sessionId === undefined) {
      throw workspaceFileFailure('WORKSPACE_UNAVAILABLE', 'The workspace identifier is missing.', 'scope-missing')
    }
    const sessionWorkspace = await this.resolveWorkspaceRootForSession(sessionId, signal, clientHostId)
    if (!sessionWorkspace) {
      throw workspaceFileFailure('WORKSPACE_UNAVAILABLE', 'The workspace is unavailable.', 'authority-unavailable')
    }
    if (legacyPathlessChanges) {
      return { payload }
    }

    const rawBaseFile = extractValidatedBaseFile(endpoint, args)
    // Recent Harness versions distinguish a complete binary read from a byte window.
    const completeByteRead = endpoint === 'workspaceFiles/readBytes'
      && isDshV022OrNewer(this.options.harnessVersion)
      && isCompleteWorkspaceRead(args)

    const execHost = sessionWorkspace.hostId !== undefined
    const inputPath = rawBaseFile ?? args.path
    const external = await resolveExternalReadRoot(
      execHost, endpoint, inputPath, args, sessionId, sessionWorkspace,
    )
    const verified = await this.verifyAndResolveTargetPath(
      sessionWorkspace, external, endpoint, args, rawBaseFile, completeByteRead,
    )

    signal.throwIfAborted()
    const verifiedPath = external || hasWorkspaceLocation(this.options.harnessVersion)
      ? verified.resolvedPath
      : verified.safeRel
    if (execHost && sessionWorkspace.hostId !== undefined && (completeByteRead || endpoint === 'workspaceFiles/readAll')) {
      await this.assertExecHostReadSize(endpoint, sessionId, sessionWorkspace.hostId, verifiedPath, completeByteRead, signal)
    }

    const finalArgs = buildNormalizedWorkspaceCallArgs(
      rootPayload, endpoint, verifiedPath, completeByteRead, this.options.harnessVersion,
    )
    return {
      payload: isRecord(rootPayload.args) ? { ...rootPayload, args: finalArgs } : finalArgs,
      ...(sessionWorkspace.hostId === undefined ? {} : { hostId: sessionWorkspace.hostId }),
    }
  }

  private async verifyAndResolveTargetPath(
    sessionWorkspace: ResolvedWorkspaceRoot,
    external: { root: string; path: string } | undefined,
    endpoint: string,
    args: Record<string, unknown>,
    rawBaseFile: string | undefined,
    completeByteRead: boolean,
  ): Promise<{ safeRel: string; resolvedPath: string }> {
    const execHost = sessionWorkspace.hostId !== undefined
    const root = external?.root ?? sessionWorkspace.root
    const cwd = external?.root ?? sessionWorkspace.cwd
    const syntax = hostPathSyntax(root)
    const pathApi = hostPathApi(syntax)
    const verify = (path: string, complete = false): Promise<string> => execHost
      ? Promise.resolve(verifyExecHostWorkspacePathContainment(root, path))
      : this.verifyWorkspacePathContainment(root, path, endpoint, cwd, complete, external !== undefined)
    const resolveTarget = (rel: string): string => execHost ? resolveExecHostPath(root, rel) : resolve(root, rel)

    let safeRel: string
    if (rawBaseFile !== undefined) {
      const path = typeof args.path === 'string' ? args.path : ''
      const relInput = path.replaceAll('\\', '/')
      if (relInput.length === 0 || relInput.startsWith('/') || /^[a-z][a-z\d+.-]*:/iu.test(relInput) || relInput.includes('\x00')) {
        throw workspaceFileFailure('WORKSPACE_PATH_DENIED', 'The requested workspace path is outside the workspace.', 'outside-root')
      }
      assertNoParentTraversal(rawBaseFile, syntax)
      const safeBaseRel = await verify(external?.path ?? rawBaseFile)
      const baseCandidate = resolveTarget(safeBaseRel)
      const baseDir = execHost ? pathApi.dirname(baseCandidate) : dirname(baseCandidate)
      if (external && relInput.split('/').includes('..')) {
        throw workspaceFileFailure('WORKSPACE_PATH_DENIED', 'The requested workspace path is outside the workspace.', 'outside-root')
      }
      const targetCandidate = execHost ? pathApi.resolve(baseDir, path) : resolve(baseDir, path)
      safeRel = await verify(targetCandidate, completeByteRead)
    } else {
      const path = typeof args.path === 'string' ? args.path : '.'
      assertNoParentTraversal(path, syntax)
      safeRel = await verify(external?.path ?? path, completeByteRead)
    }
    return { safeRel, resolvedPath: resolveTarget(safeRel) }
  }

  private async resolveWorkspaceRootForSession(
    sessionId: string,
    signal: AbortSignal,
    clientHostId?: string,
  ): Promise<ResolvedWorkspaceRoot | undefined> {
    signal.throwIfAborted()
    const workspaceFileScopes = this.options.resolveWorkspaceFileScopes?.()
    if (workspaceFileScopes !== undefined) {
      const execRoot = await resolveExecHostScopeRoot(workspaceFileScopes, sessionId, signal, clientHostId)
      if (execRoot !== undefined) return execRoot
    }
    if (clientHostId !== undefined) {
      throw workspaceFileFailure('WORKSPACE_PATH_DENIED', 'The requested execution host is not authorized for this session.', 'outside-root')
    }
    if (this.options.resolveWorkspaceRoot === undefined) {
      return undefined
    }
    const cwd = await this.options.resolveWorkspaceRoot(sessionId, signal)
    if (!cwd) {
      throw workspaceFileFailure('WORKSPACE_UNAVAILABLE', 'The workspace is unavailable.', 'authority-unavailable')
    }
    try {
      const root = await realpath(cwd)
      const info = await stat(root)
      if (!info.isDirectory()) {
        throw workspaceFileFailure('WORKSPACE_UNAVAILABLE', 'The workspace is unavailable.', 'root-invalid')
      }
      return { root, cwd }
    } catch (error) {
      if (error instanceof RpcError) throw error
      throw workspaceFileFailure('WORKSPACE_UNAVAILABLE', 'The workspace is unavailable.', 'authority-unavailable')
    }
  }

  /**
   * Containment is always evaluated against the canonical workspace root, not
   * the raw `cwd`: a symlinked parent, a `..` segment or a Windows case variant
   * must not turn an in-root file into a denial. The boundary itself is
   * unchanged: the canonical target must stay inside the canonical root.
   */
  private async verifyWorkspacePathContainment(
    root: string,
    path: string,
    endpoint: string,
    cwd: string,
    completeByteRead: boolean,
    external: boolean,
  ): Promise<string> {
    const candidate = resolveLocalCandidatePath(root, path, cwd)

    // Extra read roots never extend access to private storage.
    // Check both the base file and its resolved target before probing the file.
    const guard = await inspectWorkspacePath(candidate)
    if ((!guard.allowed && (external || guard.reason === 'dsh-home')) || (external && !ordinaryUserFile(candidate))) {
      throw workspaceFileFailure('WORKSPACE_PATH_DENIED', 'The requested workspace path is protected.', 'outside-root')
    }

    try {
      const rootLstat = await lstat(root)
      if (rootLstat.isSymbolicLink() || !rootLstat.isDirectory()) {
        throw workspaceFileFailure('WORKSPACE_PATH_DENIED', 'The workspace root is invalid or a symlink.', 'root-invalid')
      }

      if (endpoint === 'workspaceFiles/list' || endpoint === 'workspaceFiles/changes' || endpoint === 'workspaceFiles/search') {
        return await resolveCanonicalWorkspaceTreePath(root, candidate)
      }

      await verifyAncestorDirectoriesNoSymlink(root, candidate)
      return await this.verifyCanonicalRegularFile(root, candidate, endpoint, completeByteRead, external)
    } catch (error) {
      if (error instanceof RpcError) throw error
      const reason = (error as NodeJS.ErrnoException)?.code === 'ENOENT' ? 'not-found' as const : 'io' as const
      throw workspaceFileFailure('WORKSPACE_PATH_DENIED', 'The requested workspace path is unavailable.', reason)
    }
  }

  private async verifyCanonicalRegularFile(
    root: string,
    candidate: string,
    endpoint: string,
    completeByteRead: boolean,
    external: boolean,
  ): Promise<string> {
    const targetLstat = await lstat(candidate)
    if (targetLstat.isSymbolicLink()) {
      throw workspaceFileFailure('WORKSPACE_PATH_DENIED', 'The requested workspace path is not a regular file.', 'symlink')
    }

    const canonical = await realpath(candidate)
    assertSameWindowsDrive(root, canonical)
    const canonicalRel = relative(root, canonical)
    if (isPathOutside(canonicalRel)) {
      throw workspaceFileFailure('WORKSPACE_PATH_DENIED', 'The requested workspace path is outside the workspace.', 'outside-root')
    }

    if (external && (!ordinaryUserFile(canonical) || !(await inspectWorkspacePath(canonical)).allowed)) {
      throw workspaceFileFailure('WORKSPACE_PATH_DENIED', 'The requested workspace path is protected.', 'outside-root')
    }
    const info = await stat(canonical)
    if ((external || endpoint !== 'workspaceFiles/stat') && !info.isFile()) {
      throw workspaceFileFailure('WORKSPACE_PATH_DENIED', 'The requested workspace path is not a regular file.', 'not-regular-file')
    }

    if (completeByteRead) this.assertCompleteWorkspaceReadSize(info.size)
    if (endpoint === 'workspaceFiles/readAll' && info.size > MAX_READ_BYTES) {
      throw workspaceFileFailure('WORKSPACE_TOO_LARGE', 'The requested workspace file is too large.', 'too-large')
    }

    // On Windows normalize backslashes to slashes; on POSIX backslashes are valid filename characters and must not be mangled
    const safeRel = canonicalRel === '' ? '.' : (process.platform === 'win32' ? canonicalRel.replaceAll('\\', '/') : canonicalRel)

    // Validate the exact path passed to the gateway resolves within workspace
    const dispatchedCandidate = resolve(root, safeRel)
    const dispatchedCanonical = await realpath(dispatchedCandidate)
    if (isPathOutside(relative(root, dispatchedCanonical))) {
      throw workspaceFileFailure('WORKSPACE_PATH_DENIED', 'The requested workspace path is outside the workspace.', 'outside-root')
    }

    return safeRel
  }
}

function isWorkspaceReadOrOfficeEndpoint(endpoint: string): boolean {
  return WORKSPACE_FILE_READ_ENDPOINTS.has(endpoint) || OFFICE_RENDER_ENDPOINTS.has(endpoint)
}

function isNativeWorkspaceGuardedEndpoint(endpoint: string): boolean {
  return isWorkspaceReadOrOfficeEndpoint(endpoint)
    || endpoint === 'workspaceFiles/list'
    || endpoint === 'workspaceFiles/changes'
}

function extractResponsePayloadBytes(value: Record<string, unknown>, readAll: boolean): number | undefined {
  if (readAll) {
    return typeof value.text === 'string' ? Buffer.byteLength(value.text, 'utf8') : undefined
  }
  const { data } = value
  if (typeof data !== 'string' && !isBinary(data)) return undefined
  return typeof data === 'string' ? Buffer.byteLength(data, 'base64') : data.byteLength
}

async function resolveVerifiedAttachmentPath(
  attachmentHostPath: (ref: MessageFileAttachment) => string | undefined,
  reference: MessageFileAttachment,
  deny: () => RpcError,
): Promise<string> {
  let path: string | undefined
  try {
    path = attachmentHostPath(reference)
    if (path !== undefined && isAbsolute(path)) {
      const info = await lstat(path)
      path = !info.isSymbolicLink() && info.isFile() && info.size === reference.bytes
        ? await realpath(path)
        : undefined
    }
  } catch {
    throw deny()
  }
  if (path === undefined || !isAbsolute(path)) throw deny()
  return path
}

function extractWorkspaceScopeId(args: Record<string, unknown>): string | undefined {
  if (typeof args.workspaceFileScopeId === 'string') return args.workspaceFileScopeId
  if (typeof args.sessionId === 'string') return args.sessionId
  if (typeof args.agentId === 'string') return args.agentId
  return undefined
}

function extractValidatedBaseFile(endpoint: string, args: Record<string, unknown>): string | undefined {
  if (endpoint !== 'workspaceFiles/readBytes') return undefined
  const options = isRecord(args.options) ? args.options : undefined
  if (options !== undefined && 'baseFile' in options && options.baseFile !== undefined && typeof options.baseFile !== 'string') {
    throw workspaceFileFailure('WORKSPACE_PATH_DENIED', 'The requested workspace path is outside the workspace.', 'outside-root')
  }
  if ('baseFile' in args && args.baseFile !== undefined && typeof args.baseFile !== 'string') {
    throw workspaceFileFailure('WORKSPACE_PATH_DENIED', 'The requested workspace path is outside the workspace.', 'outside-root')
  }
  return typeof options?.baseFile === 'string'
    ? options.baseFile
    : (typeof args.baseFile === 'string' ? args.baseFile : undefined)
}

async function resolveExternalReadRoot(
  execHost: boolean,
  endpoint: string,
  inputPath: unknown,
  args: Record<string, unknown>,
  sessionId: string,
  sessionWorkspace: ResolvedWorkspaceRoot,
): Promise<{ root: string; path: string } | undefined> {
  // Additional local read roots are a Windows/POSIX local-host policy. The
  // execution host's filesystem cannot be inspected here, so exec-host reads
  // stay confined to the Session's authorized root and the official Host
  // performs the final containment and symlink checks there.
  if (execHost || typeof inputPath !== 'string' || !isWorkspaceReadOrOfficeEndpoint(endpoint)) {
    return undefined
  }
  const external = await tmpFileRoot(inputPath, sessionWorkspace.root, sessionWorkspace.cwd)
  if (external !== undefined) return external
  if (args.workspaceFileScopeId === sessionId) {
    const userRoot = userFileReadRoot(inputPath, sessionWorkspace.root, sessionWorkspace.cwd)
    if (userRoot) return { root: userRoot, path: inputPath }
  }
  return undefined
}

function assertNoParentTraversal(path: string, syntax: HostPathSyntax): void {
  const segments = syntax === 'win32' ? path.replaceAll('\\', '/').split('/') : path.split('/')
  if (segments.some(segment => segment === '..')) {
    throw workspaceFileFailure('WORKSPACE_PATH_DENIED', 'The requested workspace path is outside the workspace.', 'outside-root')
  }
}

function buildNormalizedWorkspaceCallArgs(
  rootPayload: Record<string, unknown>,
  endpoint: string,
  verifiedPath: string,
  completeByteRead: boolean,
  harnessVersion?: string,
): Record<string, unknown> {
  const finalArgs: Record<string, unknown> = isRecord(rootPayload.args)
    ? { ...rootPayload.args, path: verifiedPath }
    : { ...rootPayload, path: verifiedPath }

  if (isRecord(finalArgs.options)) {
    const { baseFile: _baseFile, ...restOptions } = finalArgs.options
    finalArgs.options = restOptions
  }
  delete finalArgs.baseFile

  if (endpoint === 'workspaceFiles/readBytes' && !completeByteRead) {
    normalizeReadBytesRangeArgs(finalArgs, harnessVersion)
  }
  return finalArgs
}

function normalizeReadBytesRangeArgs(finalArgs: Record<string, unknown>, harnessVersion?: string): void {
  const range = byteOrLineRange(finalArgs)
  const offset = typeof range.offset === 'number' && Number.isInteger(range.offset) && range.offset >= 0 ? range.offset : 0
  const rawLength = typeof range.length === 'number' && Number.isInteger(range.length) && range.length > 0 ? range.length : MAX_READ_BYTES
  const boundedLength = Math.min(rawLength, MAX_READ_BYTES)
  const normalizedRange = { offset, length: boundedLength }
  if (requiresWorkspaceChangePath(harnessVersion)) {
    finalArgs.options = { ...(isRecord(finalArgs.options) ? finalArgs.options : {}), range: normalizedRange }
    delete finalArgs.range
  } else {
    finalArgs.range = normalizedRange
    if (isRecord(finalArgs.options)) {
      finalArgs.options = { ...finalArgs.options, range: normalizedRange }
    }
  }
  if ('offset' in finalArgs || 'length' in finalArgs) {
    finalArgs.offset = offset
    finalArgs.length = boundedLength
  }
}

async function resolveExecHostScopeRoot(
  workspaceFileScopes: WorkspaceFileScopeService,
  sessionId: string,
  signal: AbortSignal,
  clientHostId?: string,
): Promise<ResolvedWorkspaceRoot | undefined> {
  const scope = await workspaceFileScopes.scopeOf(sessionId, signal)
  if (scope === undefined) return undefined
  const execRoots = scope.roots.filter((root): root is WorkspaceFileScopeRoot & { host: { kind: 'exec-host'; id: string } } =>
    root.host.kind === 'exec-host')
  const chosen = clientHostId === undefined
    ? execRoots[0]
    : execRoots.find(root => root.host.kind === 'exec-host' && root.host.id === clientHostId)
  if (clientHostId !== undefined && chosen === undefined) {
    throw workspaceFileFailure('WORKSPACE_PATH_DENIED', 'The requested execution host is not authorized for this session.', 'outside-root')
  }
  if (chosen !== undefined && chosen.host.kind === 'exec-host') {
    const root = normalizeHostRoot(chosen.rootDir)
    return { root, cwd: root, hostId: chosen.host.id }
  }
  return undefined
}

function assertSameWindowsDrive(root: string, target: string): void {
  if (process.platform !== 'win32') return
  if (parse(root).root.toLowerCase() !== parse(target).root.toLowerCase()) {
    throw workspaceFileFailure('WORKSPACE_PATH_DENIED', 'The requested workspace path is outside the workspace.', 'outside-root')
  }
}

function resolveLocalCandidatePath(root: string, rawPath: string, cwd: string): string {
  // WSL sessions author local Markdown links in the distro's POSIX spelling;
  // on this Windows host it only names the same file after the UNC alias.
  const path = process.platform === 'win32'
    ? (wslWorkspacePathAlias(rawPath, root) ?? wslWorkspacePathAlias(rawPath, cwd) ?? rawPath)
    : rawPath
  const supplied = isAbsolute(path) ? resolve(path) : resolve(root, path)
  const cwdRelative = relative(resolve(cwd), supplied)
  // Only the Host-authorized cwd is an accepted alias for the canonical root.
  // Do not realpath arbitrary inputs: internal symlinks must still be denied.
  const candidate = isAbsolute(path) && !isPathOutside(cwdRelative)
    ? resolve(root, cwdRelative)
    : supplied
  assertSameWindowsDrive(root, candidate)
  if (isPathOutside(relative(root, candidate))) {
    throw workspaceFileFailure('WORKSPACE_PATH_DENIED', 'The requested workspace path is outside the workspace.', 'outside-root')
  }
  return candidate
}

async function verifyAncestorDirectoriesNoSymlink(root: string, candidate: string): Promise<void> {
  const rel = relative(root, candidate)
  const parts = rel.split(sep).filter(p => p.length > 0 && p !== '.')
  let currentPath = root
  for (let i = 0; i < parts.length - 1; i++) {
    currentPath = join(currentPath, parts[i]!)
    if (isPathOutside(relative(root, currentPath))) {
      throw workspaceFileFailure('WORKSPACE_PATH_DENIED', 'The requested workspace path is outside the workspace.', 'outside-root')
    }
    const dirLstat = await lstat(currentPath)
    if (dirLstat.isSymbolicLink()) {
      throw workspaceFileFailure('WORKSPACE_PATH_DENIED', 'An ancestor directory is invalid or a symlink.', 'symlink')
    }
    if (!dirLstat.isDirectory()) {
      throw workspaceFileFailure('WORKSPACE_PATH_DENIED', 'An ancestor directory is invalid or a symlink.', 'not-regular-file')
    }
  }
}

function hostPathApi(syntax: HostPathSyntax): typeof posix {
  return syntax === 'posix' ? posix : win32
}

function stripHostTrailingSeparators(path: string, syntax: HostPathSyntax): string {
  const root = hostPathApi(syntax).parse(path).root
  let end = path.length
  while (end > root.length && (path[end - 1] === '/' || path[end - 1] === '\\')) end -= 1
  return path.slice(0, end)
}

/** Normalize an authoritative exec-host root without changing its path syntax. */
function normalizeHostRoot(root: string): string {
  if (root.includes('\0') || !isAbsoluteHostPath(root)) {
    throw workspaceFileFailure('WORKSPACE_UNAVAILABLE', 'The workspace is unavailable.', 'root-invalid')
  }
  const syntax = hostPathSyntax(root)
  return stripHostTrailingSeparators(hostPathApi(syntax).normalize(root), syntax)
}

/**
 * Lexically confine a Client path to an exec-host workspace root. Remote runs
 * on the Host machine and cannot lstat a file on the execution host, so this
 * check keeps the authorized boundary in the execution host's own path syntax;
 * the official DSH 0.4 workspaceFiles service still resolves and confines the
 * directory target on that host.
 */
function verifyExecHostWorkspacePathContainment(root: string, path: string): string {
  const outside = () => workspaceFileFailure(
    'WORKSPACE_PATH_DENIED', 'The requested workspace path is outside the workspace.', 'outside-root',
  )
  if (path.includes('\0')) throw outside()
  const syntax = hostPathSyntax(root)
  const api = hostPathApi(syntax)
  const segments = syntax === 'win32' ? path.split(/[\\/]/u) : path.split('/')
  if (segments.includes('..')) throw outside()
  // Win32 strips trailing spaces and dots from each component, so `.. `
  // resolves as `..` on the execution host. Refuse such spellings before
  // lexical normalization can treat them as an ordinary in-root name.
  if (syntax === 'win32' && segments.some(segment => segment !== '.' && segment !== '..' && /[ .]$/u.test(segment))) {
    throw outside()
  }
  const absolute = api.isAbsolute(path) ? api.normalize(path) : api.resolve(root, path)
  const rel = api.relative(root, absolute)
  if (rel === '..' || rel.startsWith(`..${api.sep}`) || api.isAbsolute(rel)) throw outside()
  return rel === '' ? '.' : syntax === 'win32' ? rel.replaceAll('\\', '/') : rel
}

function resolveExecHostPath(root: string, rel: string): string {
  const syntax = hostPathSyntax(root)
  const api = hostPathApi(syntax)
  return api.normalize(rel === '.' || rel === '' ? root : api.resolve(root, rel))
}

function resolveWorkspaceTargetPath(workspace: ResolvedWorkspaceRoot, rel: string): string {
  return workspace.hostId === undefined ? resolve(workspace.root, rel) : resolveExecHostPath(workspace.root, rel)
}

function isPathOutside(rel: string): boolean {
  if (rel === '..' || isAbsolute(rel)) return true
  if (process.platform === 'win32') {
    return rel.startsWith('..\\') || rel.startsWith('../')
  }
  return rel.startsWith('../')
}

export function isCompleteWorkspaceRead(args: Record<string, unknown>): boolean {
  const options = isRecord(args.options) ? args.options : undefined
  return !('range' in args || 'offset' in args || 'length' in args || 'limit' in args
    || (options !== undefined && 'range' in options))
}

function byteOrLineRange(args: Record<string, unknown>): Record<string, unknown> {
  const options = isRecord(args.options) ? args.options : undefined
  if (options !== undefined && isRecord(options.range)) return options.range
  return isRecord(args.range) ? args.range : args
}

/**
 * DSH 0.1.7 changed workspaceFiles/changes from a Session-wide feed to a
 * target-scoped feed that requires `path`. Older Web/Client bundles still
 * open the Session-wide form. Keep that request working on a 0.1.7 Host by
 * watching the workspace root; the legacy client continues filtering frames
 * by the file it has opened. Do not add the field to older Hosts, whose
 * generated Typert schema rejects unknown arguments.
 */
export function normalizeWorkspaceChangesPayload(endpoint: string, payload: unknown, harnessVersion?: string): unknown {
  if (endpoint !== 'workspaceFiles/changes' || !requiresWorkspaceChangePath(harnessVersion)) return payload
  if (!isRecord(payload) || !isRecord(payload.args) || Object.hasOwn(payload.args, 'path')) return payload
  return { ...payload, args: { ...payload.args, path: '.' } }
}

/**
 * DSH 0.1.7 nests the byte range under `options`, while older clients send
 * it directly on the request args. Keep the translation Host-version gated:
 * older generated descriptors reject the new `options` field.
 */
export function normalizeWorkspaceRequestPayload(endpoint: string, payload: unknown, harnessVersion?: string): unknown {
  if (!isRecord(payload) || !isRecord(payload.args)) return payload
  const args = payload.args
  if (endpoint === 'workspaceFiles/readBytes' && requiresWorkspaceChangePath(harnessVersion)) {
    if (!Object.hasOwn(args, 'range') || Object.hasOwn(args, 'options')) return payload
    const { range, ...rest } = args
    return { ...payload, args: { ...rest, options: { range } } }
  }
  // DSH 0.2 removes the first-use naming request; accept a legacy client
  // payload while keeping the generated 0.2 endpoint's zero-argument shape.
  if (endpoint === 'workspace/initializeDefault' && isDshV02OrNewer(harnessVersion) && Object.hasOwn(args, 'request')) {
    const { request: _request, ...rest } = args
    return { ...payload, args: rest }
  }
  return payload
}

export function normalizeWorkspaceBinaryResult(endpoint: string, result: TypertRpcResult, rawBytes = false): TypertRpcResult {
  if (result.ok !== true || (endpoint !== 'workspaceFiles/readBytes' && !OFFICE_RENDER_ENDPOINTS.has(endpoint))) return result
  if (!isJsonRecord(result.value)) return result
  const directBytes = isBinary(result.value.data) ? result.value.data : undefined
  const attachmentBytes = directBytes === undefined ? attachmentAt(result, ['data']) : undefined
  if (directBytes === undefined && attachmentBytes === undefined) return result
  const bytes = directBytes ?? attachmentBytes!
  return {
    ok: true,
    value: {
      ...result.value,
      data: rawBytes ? bytes : Buffer.from(bytes).toString('base64'),
    },
  }
}

function attachmentAt(result: TypertRpcResult, path: readonly string[]): Uint8Array | undefined {
  const attachments = (result as TypertRpcResult & { attachments?: unknown }).attachments
  if (!Array.isArray(attachments)) return undefined
  const attachment = attachments.find(item => {
    if (!isJsonRecord(item) || !Array.isArray(item.path) || item.path.length !== path.length) return false
    return item.path.every((part, index) => part === path[index])
  })
  return isJsonRecord(attachment) && isBinary(attachment.bytes) ? attachment.bytes : undefined
}

export function isBinary(value: unknown): value is Uint8Array {
  return value instanceof Uint8Array
}

async function canonicalRelativeInRoot(root: string, target: string): Promise<string> {
  const canonical = await realpath(target)
  assertSameWindowsDrive(root, canonical)
  const canonicalRel = relative(root, canonical)
  if (isPathOutside(canonicalRel)) {
    throw workspaceFileFailure('WORKSPACE_PATH_DENIED', 'The requested workspace path is outside the workspace.', 'outside-root')
  }
  return canonicalRel
}

async function resolveCanonicalWorkspaceTreePath(root: string, candidate: string): Promise<string> {
  const canonicalRel = await canonicalRelativeInRoot(root, candidate)
  const safeRel = canonicalRel === '' ? '.' : (process.platform === 'win32' ? canonicalRel.replaceAll('\\', '/') : canonicalRel)
  await canonicalRelativeInRoot(root, resolve(root, safeRel))
  return safeRel
}

export function workspaceFilePayload(endpoint: string, payload: unknown): { payload: unknown; hostId?: string } {
  if (!endpoint.startsWith('workspaceFiles/') || !isRecord(payload) || !isRecord(payload.args)) return { payload }
  const { args, hostId } = workspaceFileArgs(endpoint, payload.args)
  return { payload: { ...payload, args }, ...(hostId === undefined ? {} : { hostId }) }
}

export function locatedFilePayload(payload: unknown, hostId?: string): unknown {
  const { path, ...args } = typertArgsEnvelope(record(payload))
  if (typeof path !== 'string' || !isAbsoluteHostPath(path)) {
    throw new RpcError('WORKSPACE_UNAVAILABLE', 'A verified absolute workspace path is required.')
  }
  return { args: { ...args, location: hostId === undefined ? { path } : { hostId, path } } }
}
