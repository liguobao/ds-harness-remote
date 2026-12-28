import { constants } from 'node:fs'
import { z } from 'zod'

/**
 * Self-contained operations sent to a DSH 0.4 execution host through
 * `execHosts.define()`. The runner functions below are serialized by source:
 * they must not reference module imports, helpers, or host closures.
 */

export interface ExecHostRunnerStats {
  isFile(): boolean
  isDirectory(): boolean
  isSymbolicLink(): boolean
  size: number
  dev: number
  ino: number
  mtimeMs: number
}

export interface ExecHostRunnerHandle {
  stat(): Promise<ExecHostRunnerStats>
  read(buffer: Uint8Array, offset: number, length: number, position: number | null): Promise<{ bytesRead: number }>
  write(buffer: Uint8Array, offset: number, length: number, position: number | null): Promise<{ bytesWritten: number }>
  sync(): Promise<void>
  close(): Promise<void>
}

export interface ExecHostRunnerFs {
  stat(path: string): Promise<ExecHostRunnerStats>
  lstat(path: string): Promise<ExecHostRunnerStats>
  realpath(path: string): Promise<string>
  open(path: string, flags: number, mode?: number): Promise<ExecHostRunnerHandle>
  link(existingPath: string, newPath: string): Promise<void>
  unlink(path: string): Promise<void>
  statfs(path: string): Promise<{ bavail: number; bsize: number }>
}

export interface ExecHostRunnerEnv {
  readonly fs: ExecHostRunnerFs
  readonly path: { join(...parts: string[]): string; extname(path: string): string }
  readonly exec: (
    argv: readonly string[],
    options?: { readonly cwd?: string },
  ) => Promise<{
    exitCode: number | null
    signal: string | null
    stdout: string
    stderr: string
    stdoutTruncated: boolean
    stderrTruncated: boolean
  }>
  readonly platform: string
  readonly signal: AbortSignal
}

export interface ExecHostFsStat {
  readonly kind: 'file' | 'directory' | 'symlink' | 'other'
  readonly size: number
  readonly dev: number
  readonly ino: number
  readonly mtimeMs?: number
}

export interface ExecHostGitResult {
  readonly exitCode: number | null
  readonly signal: string | null
  readonly stdout: string
  readonly stderr: string
  readonly stdoutTruncated: boolean
  readonly stderrTruncated: boolean
}

export type ExecHostUploadRequest =
  | { readonly op: 'begin'; readonly root: string; readonly tempName: string; readonly flags: number }
  | { readonly op: 'validate'; readonly root: string }
  | {
    readonly op: 'write'
    readonly root: string
    readonly temp: string
    readonly rootDev: number
    readonly rootIno: number
    readonly tempDev: number
    readonly tempIno: number
    readonly offset: number
    readonly data: Uint8Array
    readonly flags: number
  }
  | {
    readonly op: 'commit'
    readonly root: string
    readonly temp: string
    readonly name: string
    readonly totalBytes: number
    readonly rootDev: number
    readonly rootIno: number
    readonly tempDev: number
    readonly tempIno: number
    readonly flags: number
  }
  | {
    readonly op: 'discard'
    readonly root: string
    readonly temp: string
    readonly rootDev: number
    readonly rootIno: number
    readonly tempDev: number
    readonly tempIno: number
  }

export interface ExecHostUploadResult {
  readonly ok: boolean
  readonly code?: string
  readonly op?: string
  readonly root?: string
  readonly temp?: string
  readonly dev?: number
  readonly ino?: number
  readonly tempDev?: number
  readonly tempIno?: number
  readonly freeBytes?: number
  readonly isDirectory?: boolean
  readonly written?: number
  readonly name?: string
  readonly bytes?: number
}

export interface ExecHostRunnerCall {
  readonly signal: AbortSignal
  readonly awaitStop?: boolean
}

export interface ExecHostRegistryLike {
  define<A, T>(
    fn: (args: A, env: ExecHostRunnerEnv) => unknown,
    options: { readonly result: z.ZodType<T> },
  ): (handle: string, args: A, call: ExecHostRunnerCall) => Promise<T>
}

const statInfoSchema = z.object({
  kind: z.enum(['file', 'directory', 'symlink', 'other']),
  size: z.number(),
  dev: z.number(),
  ino: z.number(),
  mtimeMs: z.number().optional(),
})

const statResultSchema = z.union([
  z.object({ ok: z.literal(true), info: statInfoSchema }),
  z.object({ ok: z.literal(false), code: z.string().optional() }),
])

const realpathResultSchema = z.union([
  z.object({ ok: z.literal(true), path: z.string() }),
  z.object({ ok: z.literal(false), code: z.string().optional() }),
])

const readFileResultSchema = z.union([
  z.object({
    ok: z.literal(true),
    data: z.custom<Uint8Array>(value => value instanceof Uint8Array),
    exceededLimit: z.boolean(),
    size: z.number(),
  }),
  z.object({ ok: z.literal(false), code: z.string().optional() }),
])

const gitResultSchema = z.object({
  exitCode: z.number().int().nullable(),
  signal: z.string().nullable(),
  stdout: z.string(),
  stderr: z.string(),
  stdoutTruncated: z.boolean(),
  stderrTruncated: z.boolean(),
})

const platformResultSchema = z.object({ platform: z.string() })

const uploadResultSchema = z.union([
  z.object({ ok: z.literal(false), code: z.string().optional() }),
  z.object({
    ok: z.literal(true),
    op: z.string(),
    root: z.string().optional(),
    temp: z.string().optional(),
    dev: z.number().optional(),
    ino: z.number().optional(),
    tempDev: z.number().optional(),
    tempIno: z.number().optional(),
    freeBytes: z.number().optional(),
    isDirectory: z.boolean().optional(),
    written: z.number().optional(),
    name: z.string().optional(),
    bytes: z.number().optional(),
  }),
])

/** Stat or lstat one path on the execution host. Self-contained: sent as source. */
async function execHostStatRunner(
  request: { readonly path: string; readonly follow: boolean },
  env: ExecHostRunnerEnv,
): Promise<z.infer<typeof statResultSchema>> {
  const codeOf = (error: unknown): string | undefined => {
    if (typeof error === 'object' && error !== null && 'code' in error) {
      const code = (error as { code?: unknown }).code
      if (typeof code === 'string') return code
    }
    return undefined
  }
  try {
    const info = request.follow ? await env.fs.stat(request.path) : await env.fs.lstat(request.path)
    return {
      ok: true,
      info: {
        kind: info.isSymbolicLink() ? 'symlink' : info.isDirectory() ? 'directory' : info.isFile() ? 'file' : 'other',
        size: info.size,
        dev: info.dev,
        ino: info.ino,
        mtimeMs: info.mtimeMs,
      },
    }
  } catch (error) {
    return { ok: false, code: codeOf(error) }
  }
}

/** Resolve the canonical path on the execution host. Self-contained: sent as source. */
async function execHostRealpathRunner(
  request: { readonly path: string },
  env: ExecHostRunnerEnv,
): Promise<z.infer<typeof realpathResultSchema>> {
  const codeOf = (error: unknown): string | undefined => {
    if (typeof error === 'object' && error !== null && 'code' in error) {
      const code = (error as { code?: unknown }).code
      if (typeof code === 'string') return code
    }
    return undefined
  }
  try {
    return { ok: true, path: await env.fs.realpath(request.path) }
  } catch (error) {
    return { ok: false, code: codeOf(error) }
  }
}

/** Read a bounded regular file without following a final symlink. Self-contained: sent as source. */
async function execHostReadFileRunner(
  request: { readonly path: string; readonly maxBytes: number; readonly flags: number },
  env: ExecHostRunnerEnv,
): Promise<z.infer<typeof readFileResultSchema>> {
  const codeOf = (error: unknown): string | undefined => {
    if (typeof error === 'object' && error !== null && 'code' in error) {
      const code = (error as { code?: unknown }).code
      if (typeof code === 'string') return code
    }
    return undefined
  }
  let handle: ExecHostRunnerHandle | undefined
  try {
    handle = await env.fs.open(request.path, request.flags)
    const info = await handle.stat()
    if (!info.isFile()) return { ok: false, code: 'EINVAL' }
    const chunks: Uint8Array[] = []
    let total = 0
    let exceeded = false
    const buffer = new Uint8Array(32 * 1024)
    for (;;) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, total)
      if (bytesRead === 0) break
      if (total + bytesRead > request.maxBytes) {
        const keep = request.maxBytes - total
        if (keep > 0) chunks.push(buffer.slice(0, keep))
        total = request.maxBytes
        exceeded = true
        break
      }
      chunks.push(buffer.slice(0, bytesRead))
      total += bytesRead
    }
    const data = new Uint8Array(total)
    let offset = 0
    for (const chunk of chunks) {
      data.set(chunk, offset)
      offset += chunk.length
    }
    return { ok: true, data, exceededLimit: exceeded, size: info.size }
  } catch (error) {
    return { ok: false, code: codeOf(error) }
  } finally {
    if (handle !== undefined) await handle.close().catch(() => undefined)
  }
}

/** Run one git argv on the execution host without a shell. Self-contained: sent as source. */
async function execHostGitRunner(
  request: { readonly argv: readonly string[]; readonly cwd: string },
  env: ExecHostRunnerEnv,
): Promise<z.infer<typeof gitResultSchema>> {
  const argv = env.platform === 'win32'
    ? request.argv
    : [
      'env',
      'LC_ALL=C',
      'GIT_TERMINAL_PROMPT=0',
      'GIT_OPTIONAL_LOCKS=0',
      'GIT_NO_LAZY_FETCH=1',
      'GIT_ALLOW_PROTOCOL=',
      'GIT_PAGER=cat',
      ...request.argv,
    ]
  const result = await env.exec(argv, { cwd: request.cwd })
  return {
    exitCode: result.exitCode,
    signal: result.signal,
    stdout: result.stdout,
    stderr: result.stderr,
    stdoutTruncated: result.stdoutTruncated,
    stderrTruncated: result.stderrTruncated,
  }
}

/** Report the daemon platform. Self-contained: sent as source. */
async function execHostPlatformRunner(
  _request: Record<string, never>,
  env: ExecHostRunnerEnv,
): Promise<z.infer<typeof platformResultSchema>> {
  return { platform: env.platform }
}

/** Bounded upload primitive executed on the execution host. Self-contained: sent as source. */
async function execHostUploadRunner(
  request: ExecHostUploadRequest,
  env: ExecHostRunnerEnv,
): Promise<z.infer<typeof uploadResultSchema>> {
  const codeOf = (error: unknown): string | undefined => {
    if (typeof error === 'object' && error !== null && 'code' in error) {
      const code = (error as { code?: unknown }).code
      if (typeof code === 'string') return code
    }
    return undefined
  }
  const freeBytesOf = async (root: string): Promise<number> => {
    const disk = await env.fs.statfs(root)
    return disk.bavail * disk.bsize
  }
  try {
    if (request.op === 'begin') {
      const root = await env.fs.realpath(request.root)
      const directory = await env.fs.stat(root)
      if (!directory.isDirectory()) return { ok: false, code: 'ENOTDIR' }
      const temp = env.path.join(root, request.tempName)
      const handle = await env.fs.open(temp, request.flags, 0o600)
      let tempInfo
      try {
        tempInfo = await handle.stat()
      } finally {
        await handle.close().catch(() => undefined)
      }
      return {
        ok: true,
        op: 'begin',
        root,
        temp,
        dev: directory.dev,
        ino: directory.ino,
        tempDev: tempInfo.dev,
        tempIno: tempInfo.ino,
        freeBytes: await freeBytesOf(root),
      }
    }

    if (request.op === 'validate') {
      const root = await env.fs.realpath(request.root)
      const directory = await env.fs.stat(root)
      return {
        ok: true,
        op: 'validate',
        root,
        dev: directory.dev,
        ino: directory.ino,
        isDirectory: directory.isDirectory(),
        freeBytes: await freeBytesOf(root),
      }
    }

    if (request.op === 'write') {
      const root = await env.fs.realpath(request.root)
      const directory = await env.fs.stat(root)
      if (!directory.isDirectory() || directory.dev !== request.rootDev || directory.ino !== request.rootIno) {
        return { ok: false, code: 'UPLOAD_WORKSPACE_CHANGED' }
      }
      const tempInfo = await env.fs.lstat(request.temp)
      if (!tempInfo.isFile() || tempInfo.dev !== request.tempDev || tempInfo.ino !== request.tempIno) {
        return { ok: false, code: 'UPLOAD_WORKSPACE_CHANGED' }
      }
      const handle = await env.fs.open(request.temp, request.flags)
      let written = 0
      try {
        const result = await handle.write(request.data, 0, request.data.byteLength, request.offset)
        written = result.bytesWritten
      } finally {
        await handle.close().catch(() => undefined)
      }
      return { ok: true, op: 'write', written, freeBytes: await freeBytesOf(root) }
    }

    if (request.op === 'commit') {
      const root = await env.fs.realpath(request.root)
      const directory = await env.fs.stat(root)
      if (!directory.isDirectory() || directory.dev !== request.rootDev || directory.ino !== request.rootIno) {
        return { ok: false, code: 'UPLOAD_WORKSPACE_CHANGED' }
      }
      const tempInfo = await env.fs.lstat(request.temp)
      if (!tempInfo.isFile() || tempInfo.dev !== request.tempDev || tempInfo.ino !== request.tempIno) {
        return { ok: false, code: 'UPLOAD_WORKSPACE_CHANGED' }
      }
      const handle = await env.fs.open(request.temp, request.flags)
      let info
      try {
        await handle.sync()
        info = await handle.stat()
      } finally {
        await handle.close().catch(() => undefined)
      }
      if (!info.isFile() || info.size !== request.totalBytes || info.dev !== request.tempDev || info.ino !== request.tempIno) {
        return { ok: false, code: 'UPLOAD_WORKSPACE_CHANGED' }
      }
      const extension = env.path.extname(request.name)
      const stem = request.name.slice(0, request.name.length - extension.length)
      for (let suffix = 0; suffix < 10_000; suffix++) {
        const current = await env.fs.realpath(request.root)
        const currentDirectory = await env.fs.stat(current)
        if (!currentDirectory.isDirectory() || currentDirectory.dev !== request.rootDev || currentDirectory.ino !== request.rootIno) {
          return { ok: false, code: 'UPLOAD_WORKSPACE_CHANGED' }
        }
        const name = suffix === 0 ? request.name : `${stem} (${suffix})${extension}`
        try {
          await env.fs.link(request.temp, env.path.join(current, name))
        } catch (error) {
          if (codeOf(error) === 'EEXIST') continue
          return { ok: false, code: codeOf(error) ?? 'UPLOAD_FAILED' }
        }
        await env.fs.unlink(request.temp).catch(() => undefined)
        return { ok: true, op: 'commit', name, bytes: request.totalBytes }
      }
      return { ok: false, code: 'UPLOAD_NAME_CONFLICT' }
    }

    // discard
    try {
      const directory = await env.fs.stat(request.root)
      const tempInfo = await env.fs.lstat(request.temp)
      if (directory.isDirectory() && directory.dev === request.rootDev && directory.ino === request.rootIno
        && tempInfo.isFile() && tempInfo.dev === request.tempDev && tempInfo.ino === request.tempIno) {
        await env.fs.unlink(request.temp)
      }
    } catch {
      // Missing or replaced entries are never followed during cleanup.
    }
    return { ok: true, op: 'discard' }
  } catch (error) {
    return { ok: false, code: codeOf(error) }
  }
}

interface ExecHostRunners {
  readonly git: (handle: string, args: { argv: readonly string[]; cwd: string }, call: ExecHostRunnerCall) => Promise<ExecHostGitResult>
  readonly platform: (handle: string, args: Record<string, never>, call: ExecHostRunnerCall) => Promise<z.infer<typeof platformResultSchema>>
  readonly stat: (handle: string, args: { path: string; follow: boolean }, call: ExecHostRunnerCall) => Promise<z.infer<typeof statResultSchema>>
  readonly realpath: (handle: string, args: { path: string }, call: ExecHostRunnerCall) => Promise<z.infer<typeof realpathResultSchema>>
  readonly readFile: (handle: string, args: { path: string; maxBytes: number; flags: number }, call: ExecHostRunnerCall) => Promise<z.infer<typeof readFileResultSchema>>
  readonly upload: (handle: string, args: ExecHostUploadRequest, call: ExecHostRunnerCall) => Promise<z.infer<typeof uploadResultSchema>>
}

/** Host-side client for the self-contained execution-host workspace runners. */
export class ExecHostWorkspaceClient {
  private readonly runners = new WeakMap<object, ExecHostRunners>()

  constructor(private readonly getRegistry: () => ExecHostRegistryLike | undefined) {}

  private requireRunners(): ExecHostRunners {
    const registry = this.getRegistry()
    if (registry === undefined) throw execHostUnavailable()
    const existing = this.runners.get(registry)
    if (existing !== undefined) return existing
    const created: ExecHostRunners = {
      git: registry.define(execHostGitRunner, { result: gitResultSchema }),
      platform: registry.define(execHostPlatformRunner, { result: platformResultSchema }),
      stat: registry.define(execHostStatRunner, { result: statResultSchema }),
      realpath: registry.define(execHostRealpathRunner, { result: realpathResultSchema }),
      readFile: registry.define(execHostReadFileRunner, { result: readFileResultSchema }),
      upload: registry.define(execHostUploadRunner, { result: uploadResultSchema }),
    }
    this.runners.set(registry, created)
    return created
  }

  async git(handle: string, argv: readonly string[], cwd: string, signal: AbortSignal): Promise<ExecHostGitResult> {
    return this.requireRunners().git(handle, { argv, cwd }, { signal, awaitStop: true })
  }

  async platform(handle: string, signal: AbortSignal): Promise<string> {
    return (await this.requireRunners().platform(handle, {}, { signal, awaitStop: true })).platform
  }

  async stat(handle: string, path: string, follow: boolean, signal: AbortSignal): Promise<ExecHostFsStat> {
    const result = await this.requireRunners().stat(handle, { path, follow }, { signal, awaitStop: true })
    if (!result.ok) throw fsError(result.code)
    return result.info
  }

  async lstat(handle: string, path: string, signal: AbortSignal): Promise<ExecHostFsStat> {
    return this.stat(handle, path, false, signal)
  }

  async realpath(handle: string, path: string, signal: AbortSignal): Promise<string> {
    const result = await this.requireRunners().realpath(handle, { path }, { signal, awaitStop: true })
    if (!result.ok) throw fsError(result.code)
    return result.path
  }

  async readFile(
    handle: string,
    path: string,
    maxBytes: number,
    signal: AbortSignal,
  ): Promise<{ data: Buffer; exceededLimit: boolean; size: number }> {
    const result = await this.requireRunners().readFile(handle, {
      path,
      maxBytes,
      flags: constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0),
    }, { signal, awaitStop: true })
    if (!result.ok) throw fsError(result.code)
    return { data: Buffer.from(result.data), exceededLimit: result.exceededLimit, size: result.size }
  }

  async upload(handle: string, request: ExecHostUploadRequest, signal: AbortSignal): Promise<ExecHostUploadResult> {
    return this.requireRunners().upload(handle, request, { signal, awaitStop: true })
  }
}

function fsError(code: string | undefined): NodeJS.ErrnoException {
  const error = new Error(code ?? 'EXEC_HOST_FS_FAILED') as NodeJS.ErrnoException
  if (code !== undefined) error.code = code
  return error
}

function execHostUnavailable(): Error & { code: string } {
  const error = new Error('The execution host workspace service is unavailable.') as Error & { code: string }
  error.code = 'EXEC_HOST_WORKSPACE_UNAVAILABLE'
  return error
}
