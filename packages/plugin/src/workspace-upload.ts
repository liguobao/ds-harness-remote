import { BINARY_UPLOAD_CHUNK_BYTES } from '@ds-harness-remote/protocol'
import { workspaceUploadMaxBytes } from './workspace-transfer-limits.js'
import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { link, lstat, open, realpath, stat, unlink, type FileHandle } from 'node:fs/promises'
import { extname, join } from 'node:path'
import { z } from 'zod'
import { RpcError } from './safe-error.js'
import { isAbsoluteHostPath } from './host-path.js'
import { WorkspaceUploadBudget, type UploadReservation } from './workspace-upload-budget.js'
import type { ExecHostWorkspaceClient } from './exec-host-workspace.js'
import type { ResolvedWorkspaceTarget, WorkspaceTargetResolver } from './workspace-upload-authority.js'

export const WORKSPACE_UPLOAD_BYTES = 20 * 1024 * 1024
export const WORKSPACE_UPLOAD_CHUNK = 64 * 1024
/** Bounded authority revalidation while chunks stream; publication always revalidates. */
export const WORKSPACE_UPLOAD_AUTHORITY_TTL_MS = 5_000
export const WORKSPACE_UPLOAD_AUTHORITY_BYTES = 4 * 1024 * 1024
const scope = z.object({ sessionId: z.string().min(1).max(512), uploadId: z.string().uuid() }).strict()
const openParams = scope.extend({ name: z.string().min(1), totalBytes: z.number().int().min(0).max(workspaceUploadMaxBytes("LAN")), encoding: z.literal('binary-v1').optional() }).strict()
const chunkParams = scope.extend({ offset: z.number().int().min(0), data: z.string().min(1).max(Math.ceil(WORKSPACE_UPLOAD_CHUNK / 3) * 4) }).strict()
const binaryChunkParams = scope.extend({ offset: z.number().int().min(0), data: z.instanceof(Uint8Array).refine(data => data.byteLength > 0 && data.byteLength <= BINARY_UPLOAD_CHUNK_BYTES) }).strict()
type Result = { name: string; path: string; bytes: number }
type Upload = {
  sessionId: string; name: string; totalBytes: number; received: number; touched: number
  root: string; sourceRoot: string; dev: number; ino: number; temp: string; handle?: FileHandle
  hostId?: string
  exec?: { hostId: string; rootDev: number; rootIno: number; tempDev: number; tempIno: number }
  authorityCheckedAt: number; authorityBytes: number; encoding?: 'binary-v1'
  reservation: UploadReservation
}

/** One authenticated peer owns this bounded, ephemeral upload service. */
export class WorkspaceUploadHost {
  private readonly uploads = new Map<string, Upload>()
  private readonly completed = new Map<string, { sessionId: string; result: Result; touched: number }>()
  private queue: Promise<unknown> = Promise.resolve()
  private readonly lifetime = new AbortController()
  private readonly timer: ReturnType<typeof setInterval>
  private closed = false

  constructor(
    private readonly resolveRoot: WorkspaceTargetResolver,
    private readonly ttlMs = 120_000,
    private readonly transportMode: () => string | undefined = () => undefined,
    private readonly now: () => number = Date.now,
    private readonly budget: WorkspaceUploadBudget = new WorkspaceUploadBudget(),
    private readonly memberRelayUpload: () => boolean = () => false,
    private readonly maxUploadBytes: () => number | undefined = () => undefined,
    private readonly execHostWorkspace?: ExecHostWorkspaceClient,
  ) {
    this.timer = setInterval(() => { void this.serialize(() => this.expire()).catch(() => undefined) }, Math.min(ttlMs, 30_000))
    this.timer.unref()
  }

  call(method: string, input: unknown): Promise<unknown> {
    return this.serialize(async () => {
      if (this.closed) throw failure('UPLOAD_CLOSED')
      await this.expire()
      try {
        switch (method) {
          case 'workspace.upload.open': return await this.begin(input)
          case 'workspace.upload.chunk': return await this.append(input)
          case 'workspace.upload.chunk.binary': return await this.append(input, true)
          case 'workspace.upload.commit': return await this.commit(input)
          case 'workspace.upload.abort': {
            const p = scope.parse(input)
            const upload = this.uploads.get(p.uploadId)
            if (upload && upload.sessionId !== p.sessionId) throw failure('UPLOAD_NOT_FOUND')
            if (upload) await this.discard(p.uploadId, upload)
            return { aborted: true }
          }
          default: throw failure('METHOD_NOT_FOUND')
        }
      } catch (error) {
        // Invalid transfer input cannot leave an active partial file indefinitely.
        const p = scope.safeParse(input && typeof input === 'object'
          ? { sessionId: (input as Record<string, unknown>).sessionId, uploadId: (input as Record<string, unknown>).uploadId } : input)
        const upload = p.success ? this.uploads.get(p.data.uploadId) : undefined
        if (p.success && upload?.sessionId === p.data.sessionId) await this.discard(p.data.uploadId, upload)
        if (error instanceof z.ZodError || error instanceof RpcError) throw error
        throw failure('UPLOAD_FAILED')
      }
    })
  }

  closeAll(): Promise<void> {
    this.closed = true
    this.lifetime.abort()
    clearInterval(this.timer)
    return this.serialize(async () => {
      await Promise.all([...this.uploads].map(([id, upload]) => this.discard(id, upload)))
      this.completed.clear()
    })
  }

  private serialize<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.queue.then(operation)
    this.queue = next.catch(() => undefined)
    return next
  }

  private async begin(input: unknown) {
    const p = openParams.parse(input)
    if (p.totalBytes > workspaceUploadMaxBytes(this.transportMode(), this.memberRelayUpload(), this.maxUploadBytes())) throw failure('UPLOAD_LIMIT')
    if (!validName(p.name)) throw failure('UPLOAD_INVALID_NAME')
    if (this.uploads.has(p.uploadId) || this.completed.has(p.uploadId)) throw failure('UPLOAD_ID_IN_USE')
    if (this.uploads.size >= 2) throw failure('UPLOAD_LIMIT')
    const target = await this.sessionTarget(p.sessionId)
    this.assertLive()
    if (!target || !isAbsoluteHostPath(target.root)) throw failure('UPLOAD_WORKSPACE_UNAVAILABLE')
    if (target.hostId !== undefined) return this.beginExec(p, { ...target, hostId: target.hostId })
    const sourceRoot = target.root
    const root = await realpath(sourceRoot)
    const directory = await stat(root)
    if (!directory.isDirectory()) throw failure('UPLOAD_WORKSPACE_UNAVAILABLE')
    const reservation = await this.budget.reserve(root, directory.dev, p.sessionId, p.totalBytes)
    const temp = join(root, `.dsh-upload-${randomUUID()}.part`)
    let handle: FileHandle
    try { handle = await open(temp, constants.O_CREAT | constants.O_EXCL | constants.O_RDWR | (constants.O_NOFOLLOW ?? 0), 0o600) }
    catch (error) { reservation.release(); throw error }
    const upload: Upload = {
      sessionId: p.sessionId,
      name: p.name,
      totalBytes: p.totalBytes,
      encoding: p.encoding,
      received: 0,
      touched: this.now(),
      root,
      sourceRoot,
      dev: directory.dev,
      ino: directory.ino,
      temp,
      handle,
      authorityCheckedAt: 0,
      authorityBytes: 0,
      reservation,
    }
    this.uploads.set(p.uploadId, upload)
    await this.validateRoot(upload)
    return { uploadId: p.uploadId, chunkBytes: p.encoding ? BINARY_UPLOAD_CHUNK_BYTES : WORKSPACE_UPLOAD_CHUNK, ...(p.encoding ? { encoding: p.encoding } : {}) }
  }

  private async beginExec(p: z.infer<typeof openParams>, target: ResolvedWorkspaceTarget & { hostId: string }) {
    const client = this.execHostWorkspace
    if (client === undefined) throw failure('UPLOAD_FAILED')
    const begin = await client.upload(target.hostId, {
      op: 'begin',
      root: target.root,
      tempName: `.dsh-upload-${randomUUID()}.part`,
    }, this.operationSignal())
    if (!begin.ok || begin.root === undefined || begin.temp === undefined || begin.dev === undefined
      || begin.ino === undefined || begin.tempDev === undefined || begin.tempIno === undefined) {
      throw failure(execUploadFailure(begin.code))
    }
    const root = begin.root
    let reservation: UploadReservation
    try {
      reservation = await this.budget.reserve(root, begin.dev, p.sessionId, p.totalBytes, async () => {
        const current = await client.upload(target.hostId, { op: 'validate', root }, this.operationSignal())
        if (!current.ok || current.freeBytes === undefined) throw failure('UPLOAD_LIMIT')
        return current.freeBytes
      }, target.hostId)
    } catch (error) {
      // Cleanup must not inherit the aborted connection lifetime: the temp
      // file already exists on the execution host and must still be removed.
      await client.upload(target.hostId, {
        op: 'discard',
        root,
        temp: begin.temp,
        rootDev: begin.dev,
        rootIno: begin.ino,
        tempDev: begin.tempDev,
        tempIno: begin.tempIno,
      }, AbortSignal.timeout(15_000)).catch(() => undefined)
      throw error
    }
    const upload: Upload = {
      sessionId: p.sessionId,
      name: p.name,
      totalBytes: p.totalBytes,
      encoding: p.encoding,
      received: 0,
      touched: this.now(),
      root,
      sourceRoot: target.root,
      hostId: target.hostId,
      dev: begin.dev,
      ino: begin.ino,
      temp: begin.temp,
      exec: {
        hostId: target.hostId,
        rootDev: begin.dev,
        rootIno: begin.ino,
        tempDev: begin.tempDev,
        tempIno: begin.tempIno,
      },
      authorityCheckedAt: 0,
      authorityBytes: 0,
      reservation,
    }
    this.uploads.set(p.uploadId, upload)
    try {
      await this.validateRoot(upload)
    } catch (error) {
      await this.discard(p.uploadId, upload)
      throw error
    }
    return { uploadId: p.uploadId, chunkBytes: p.encoding ? BINARY_UPLOAD_CHUNK_BYTES : WORKSPACE_UPLOAD_CHUNK, ...(p.encoding ? { encoding: p.encoding } : {}) }
  }

  private async append(input: unknown, binary = false) {
    const p = binary ? binaryChunkParams.parse(input) : chunkParams.parse(input)
    const upload = this.requireUpload(p)
    if (binary !== (upload.encoding === 'binary-v1')) throw failure('UPLOAD_INVALID_CHUNK')
    const data = decodeChunk(p.data)
    if (p.offset !== upload.received) throw failure('UPLOAD_INVALID_CHUNK')
    if (data.length > upload.totalBytes - upload.received) throw failure('UPLOAD_INVALID_CHUNK')
    await this.validateRoot(upload, this.authorityExpired(upload))
    if (upload.exec !== undefined) {
      const client = this.execHostWorkspace
      if (client === undefined) throw failure('UPLOAD_FAILED')
      const result = await client.upload(upload.exec.hostId, {
        op: 'write',
        root: upload.root,
        temp: upload.temp,
        rootDev: upload.exec.rootDev,
        rootIno: upload.exec.rootIno,
        tempDev: upload.exec.tempDev,
        tempIno: upload.exec.tempIno,
        offset: upload.received,
        data,
      }, this.operationSignal())
      if (!result.ok || result.written !== data.length) throw failure(execUploadFailure(result.code))
      if (result.freeBytes !== undefined) {
        // The runner reports free space after writing this chunk; add the chunk
        // back so the check equals the local pre-write check and does not count
        // the already-written bytes again as still reserved.
        upload.reservation.checkDiskFree(result.freeBytes + data.length)
      }
      this.assertLive()
      upload.received += data.length
      upload.reservation.consume(data.length)
      upload.touched = this.now()
      return { uploadId: p.uploadId, receivedBytes: upload.received }
    }
    await upload.reservation.checkDisk()
    let written = 0
    const handle = upload.handle
    if (handle === undefined) throw failure('UPLOAD_FAILED')
    while (written < data.length) {
      const result = await handle.write(data, written, data.length - written, upload.received + written)
      if (!result.bytesWritten) throw failure('UPLOAD_FAILED')
      written += result.bytesWritten
    }
    this.assertLive()
    upload.received += data.length
    upload.reservation.consume(data.length)
    upload.touched = this.now()
    return { uploadId: p.uploadId, receivedBytes: upload.received }
  }

  private async commit(input: unknown): Promise<Result> {
    const p = scope.parse(input)
    const prior = this.completed.get(p.uploadId)
    if (prior) {
      if (prior.sessionId !== p.sessionId) throw failure('UPLOAD_NOT_FOUND')
      return prior.result
    }
    const upload = this.requireUpload(p)
    if (upload.received !== upload.totalBytes) throw failure('UPLOAD_INCOMPLETE')
    await this.validateRoot(upload)
    if (upload.exec !== undefined) {
      const client = this.execHostWorkspace
      if (client === undefined) throw failure('UPLOAD_FAILED')
      const result = await client.upload(upload.exec.hostId, {
        op: 'commit',
        root: upload.root,
        temp: upload.temp,
        name: upload.name,
        totalBytes: upload.totalBytes,
        rootDev: upload.exec.rootDev,
        rootIno: upload.exec.rootIno,
        tempDev: upload.exec.tempDev,
        tempIno: upload.exec.tempIno,
      }, this.operationSignal())
      if (!result.ok || result.name === undefined) throw failure(execUploadFailure(result.code))
      const committed = { name: result.name, path: `./${result.name}`, bytes: upload.totalBytes }
      this.completed.set(p.uploadId, { sessionId: p.sessionId, result: committed, touched: this.now() })
      if (this.completed.size > 64) this.completed.delete(this.completed.keys().next().value!)
      upload.reservation.commit()
      await this.discard(p.uploadId, upload)
      return committed
    }
    const handle = upload.handle
    if (handle === undefined) throw failure('UPLOAD_FAILED')
    await handle.sync()
    const original = await handle.stat()
    const temp = await lstat(upload.temp)
    if (!temp.isFile() || temp.dev !== original.dev || temp.ino !== original.ino || temp.size !== upload.totalBytes) throw failure('UPLOAD_WORKSPACE_CHANGED')
    const extension = extname(upload.name)
    const stem = upload.name.slice(0, upload.name.length - extension.length)
    for (let suffix = 0; suffix < 10_000; suffix++) {
      await this.validateRoot(upload)
      const name = suffix === 0 ? upload.name : `${stem} (${suffix})${extension}`
      try {
        // Hard-link publication is atomic and fails if *any* target entry exists.
        await link(upload.temp, join(upload.root, name))
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') continue
        throw error
      }
      const result = { name, path: `./${name}`, bytes: upload.totalBytes }
      // Publication is the commit point. Abort/disconnect may only remove the temp.
      this.completed.set(p.uploadId, { sessionId: p.sessionId, result, touched: this.now() })
      if (this.completed.size > 64) this.completed.delete(this.completed.keys().next().value!)
      upload.reservation.commit()
      await this.discard(p.uploadId, upload)
      return result
    }
    throw failure('UPLOAD_NAME_CONFLICT')
  }

  private requireUpload(p: { uploadId: string; sessionId: string }): Upload {
    const upload = this.uploads.get(p.uploadId)
    if (!upload || upload.sessionId !== p.sessionId) throw failure('UPLOAD_NOT_FOUND')
    return upload
  }

  private assertLive() { if (this.closed) throw failure('UPLOAD_CLOSED') }

  private async sessionTarget(sessionId: string): Promise<ResolvedWorkspaceTarget | undefined> {
    const signal = AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(15_000)])
    let onAbort!: () => void
    try {
      signal.throwIfAborted()
      const target = await Promise.race([
        this.resolveRoot(sessionId, signal),
        new Promise<never>((_, reject) => {
          onAbort = () => reject(failure(this.closed ? 'UPLOAD_CLOSED' : 'UPLOAD_TIMEOUT'))
          signal.addEventListener('abort', onAbort, { once: true })
          if (signal.aborted) onAbort()
        }),
      ])
      return typeof target === 'string' ? { root: target } : target
    } finally { if (onAbort) signal.removeEventListener('abort', onAbort) }
  }

  private operationSignal(): AbortSignal {
    return AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(15_000)])
  }

  /**
   * Chunks re-check the workspace root identity locally on every call. The
   * expensive session-authority lookup is bounded (TTL/bytes) and always runs
   * before publication; a revoked session can therefore never publish a file.
   */
  private authorityExpired(upload: Upload): boolean {
    return this.now() - upload.authorityCheckedAt >= WORKSPACE_UPLOAD_AUTHORITY_TTL_MS
      || upload.received - upload.authorityBytes >= WORKSPACE_UPLOAD_AUTHORITY_BYTES
  }

  private async validateRoot(upload: Upload, recheckAuthority = true) {
    if (upload.totalBytes > workspaceUploadMaxBytes(this.transportMode(), this.memberRelayUpload(), this.maxUploadBytes())) throw failure('UPLOAD_LIMIT')
    if (recheckAuthority) {
      const current = await this.sessionTarget(upload.sessionId)
      this.assertLive()
      if (current === undefined || current.hostId !== upload.hostId) throw failure('UPLOAD_WORKSPACE_CHANGED')
      if (upload.exec !== undefined) {
        if (current.root !== upload.sourceRoot) throw failure('UPLOAD_WORKSPACE_CHANGED')
        await this.validateExecRoot(upload)
      } else if (current.root !== upload.sourceRoot || await realpath(current.root) !== upload.root) {
        throw failure('UPLOAD_WORKSPACE_CHANGED')
      }
      upload.authorityCheckedAt = this.now()
      upload.authorityBytes = upload.received
    }
    if (upload.exec !== undefined) {
      await this.validateExecRoot(upload)
      return
    }
    if (await realpath(upload.root) !== upload.root) throw failure('UPLOAD_WORKSPACE_CHANGED')
    const directory = await stat(upload.root)
    if (!directory.isDirectory() || directory.dev !== upload.dev || directory.ino !== upload.ino) throw failure('UPLOAD_WORKSPACE_CHANGED')
  }

  private async validateExecRoot(upload: Upload) {
    const client = this.execHostWorkspace
    if (client === undefined || upload.exec === undefined) throw failure('UPLOAD_FAILED')
    const result = await client.upload(upload.exec.hostId, { op: 'validate', root: upload.root }, this.operationSignal())
    if (!result.ok || result.root !== upload.root || result.isDirectory !== true
      || result.dev !== upload.exec.rootDev || result.ino !== upload.exec.rootIno) {
      throw failure('UPLOAD_WORKSPACE_CHANGED')
    }
  }

  private async discard(id: string, upload: Upload) {
    this.uploads.delete(id)
    upload.reservation.release()
    if (upload.exec !== undefined) {
      const client = this.execHostWorkspace
      if (client !== undefined) {
        await client.upload(upload.exec.hostId, {
          op: 'discard',
          root: upload.root,
          temp: upload.temp,
          rootDev: upload.exec.rootDev,
          rootIno: upload.exec.rootIno,
          tempDev: upload.exec.tempDev,
          tempIno: upload.exec.tempIno,
        }, AbortSignal.timeout(15_000)).catch(() => undefined)
      }
      return
    }
    if (upload.handle === undefined) return
    const original = await upload.handle.stat().catch(() => undefined)
    await upload.handle.close().catch(() => undefined)
    // Do not follow a replaced root or remove a substituted temporary entry.
    try {
      const root = await lstat(upload.root)
      const temp = await lstat(upload.temp)
      if (original && root.isDirectory() && root.dev === upload.dev && root.ino === upload.ino
        && temp.isFile() && temp.dev === original.dev && temp.ino === original.ino) await unlink(upload.temp)
    } catch { /* Missing/replaced directories are never followed during cleanup. */ }
  }

  private async expire() {
    const cutoff = this.now() - this.ttlMs
    await Promise.all([...this.uploads].filter(([, u]) => u.touched <= cutoff).map(([id, u]) => this.discard(id, u)))
    for (const [id, entry] of this.completed) if (entry.touched <= cutoff) this.completed.delete(id)
  }
}

function failure(code: string) { return new RpcError(code, 'The workspace upload could not be completed.') }
function execUploadFailure(code: string | undefined): string {
  if (code === 'UPLOAD_WORKSPACE_CHANGED' || code === 'UPLOAD_LIMIT' || code === 'UPLOAD_NAME_CONFLICT') return code
  if (code === 'ENOTDIR' || code === 'ENOENT') return 'UPLOAD_WORKSPACE_CHANGED'
  return 'UPLOAD_FAILED'
}
function decodeChunk(value: string | Uint8Array): Buffer {
  const data = typeof value === 'string'
    ? Buffer.from(value, 'base64')
    : Buffer.from(value.buffer, value.byteOffset, value.byteLength)
  const limit = typeof value === 'string' ? WORKSPACE_UPLOAD_CHUNK : BINARY_UPLOAD_CHUNK_BYTES
  if (data.length === 0 || data.length > limit) throw failure('UPLOAD_INVALID_CHUNK')
  if (typeof value === 'string' && data.toString('base64') !== value) throw failure('UPLOAD_INVALID_CHUNK')
  return data
}
function validName(name: string): boolean {
  return Buffer.byteLength(name, 'utf8') <= 220 && name !== '.' && name !== '..'
    && name.toLowerCase() !== '.git'
    && !/[/\\\x00-\x1f\x7f<>:"|?*]/u.test(name) && !/[. ]$/u.test(name)
    && !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(name) && !name.startsWith('.dsh-upload-')
}
