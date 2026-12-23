import { link, lstat, mkdir, open as openPrivateFile, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, join, resolve, sep } from 'node:path'
import { z } from 'zod'
import { GATEWAY_CACHE_MS, isGatewayOrigin } from '@ds-harness-remote/protocol'
import { uuidV7 } from './ids.js'
import { CREDENTIALS_LOCK_DIRECTORY_MESSAGE, CREDENTIALS_LOCK_UNSUPPORTED_MESSAGE, SafeCodedError } from './safe-error.js'

const credentialSchema = z.object({
  schemaVersion: z.literal(1),
  serverUrl: z.string().url(),
  deviceId: z.string().min(1),
  authorizationMethod: z.enum(['account', 'host_registration_code', 'owned_device', 'device_pairing']),
  accountKind: z.enum(['standard', 'device_only']).optional(),
  pairingRestricted: z.boolean().optional(),
  inboundOnly: z.boolean().optional(),
  account: z.string().min(1).max(254).optional(),
  accessToken: z.string().min(16),
  accessTokenExpiresAt: z.number().int().positive(),
  refreshToken: z.string().min(16),
  refreshTokenExpiresAt: z.number().int().positive(),
}).strict()

export interface ServerCredentials extends z.infer<typeof credentialSchema> {}

// Keep the on-disk v1 credential record readable by older plugins. The receipt
// belongs to the local save, including when two responses are byte-identical.
const revisions = new WeakMap<ServerCredentials, string | undefined>()
export function credentialGeneration(snapshot: ServerCredentials): string | undefined {
  return revisions.get(snapshot)
}

export function sameCredentialSnapshot(a: ServerCredentials | undefined, b: ServerCredentials): boolean {
  return a !== undefined && revisions.has(a) && revisions.has(b) && a.deviceId === b.deviceId && a.serverUrl === b.serverUrl
    && a.refreshToken === b.refreshToken && a.accessToken === b.accessToken
    && revisions.get(a) === revisions.get(b)
}

export interface AuthorizationReset {
  deviceId: string
  previous: string | undefined
  next: string
}

export class AuthorizationChangedError extends SafeCodedError<'CONNECTION_CLOSED'> {
  constructor() { super('CONNECTION_CLOSED', 'Authorization changed during the request.') }
}

export type CredentialLookupFailure = 'credentials_missing' | 'server_url_mismatch' | 'device_id_mismatch'

export class ServerCredentialStore {
  private readonly path: string
  private readonly generationPath: string
  private readonly legacyGenerationPath: string
  private readonly migrationGate?: string

  constructor(directory: string) {
    this.path = join(directory, 'server-credentials.json')
    this.legacyGenerationPath = join(directory, 'authorization-generation.json')
    const coordination = defaultCredentialCoordination(directory)
    this.migrationGate = coordination?.gate
    // Released plugins strictly enumerate role directories during migration.
    this.generationPath = coordination?.generation ?? this.legacyGenerationPath
  }

  private get gatewayCachePath(): string { return join(dirname(this.generationPath), 'host-gateway.json') }

  async cachedGateway(serverUrl: string, deviceId: string) {
    const cache = z.object({ serverUrl: z.string(), deviceId: z.string(), lane: z.enum(['standard', 'pro']),
      origin: z.string().optional(), savedAt: z.number() })
      .safeParse(await readPrivateJson(this.gatewayCachePath).catch(() => undefined))
    if (!cache.success || cache.data.serverUrl !== serverUrl || cache.data.deviceId !== deviceId) return undefined
    const { lane, origin, savedAt } = cache.data
    // Lane-only entries cannot identify an endpoint. Expire both lanes after a deployment change.
    const age = Date.now() - savedAt
    if (age < 0 || age >= GATEWAY_CACHE_MS || !isGatewayOrigin(serverUrl, origin)) return undefined
    return { lane, origin }
  }

  async saveGateway(serverUrl: string, deviceId: string, lane: 'standard' | 'pro', origin?: string): Promise<void> {
    await atomicWritePrivate(this.gatewayCachePath, JSON.stringify({ serverUrl, deviceId, lane, origin, savedAt: Date.now() }))
  }

  async forgetGateway(): Promise<void> {
    await rm(this.gatewayCachePath, { force: true })
  }

  /** Each process owns one queue record. A dead process cannot hold the queue. */
  async withRefreshLock<T>(operation: () => Promise<T>): Promise<T> {
    const gate = this.migrationGate
    const run = () => this.withRoleLock(operation)
    return gate === undefined ? run() : withQueueLock(gate, run)
  }

  withRoleLock<T>(operation: () => Promise<T>): Promise<T> {
    return withQueueLock(`${this.path}.refresh-lock`, operation)
  }

  async pairingHostOnly(): Promise<boolean> {
    const policy = await readPrivateJson(join(dirname(this.path), 'pairing-host-only.json'))
    if (policy === undefined) return false
    z.object({ hostOnly: z.literal(true) }).strict().parse(policy)
    return true
  }

  async restrictPairingHostOnly(): Promise<void> {
    await atomicWritePrivate(join(dirname(this.path), 'pairing-host-only.json'), '{"hostOnly":true}')
  }

  async load(serverUrl: string, deviceId: string, onMissing?: (reason: CredentialLookupFailure) => void): Promise<ServerCredentials | undefined> {
    const generation = await this.authorizationGeneration()
    let parsed: ServerCredentials
    try {
      const raw = await readPrivateJson(this.path)
      if (raw === undefined) {
        onMissing?.('credentials_missing')
        return undefined
      }
      parsed = credentialSchema.parse(raw)
    } catch (error) {
      if (error instanceof ServerCredentialsInvalidError) throw error
      throw new ServerCredentialsInvalidError(`server credentials are invalid: ${safeMessage(error)}`)
    }
    if (parsed.serverUrl === serverUrl && parsed.deviceId === deviceId) {
      revisions.set(parsed, generation)
      return parsed
    }
    onMissing?.(parsed.serverUrl !== serverUrl ? 'server_url_mismatch' : 'device_id_mismatch')
    return undefined
  }

  async save(credentials: Omit<ServerCredentials, 'schemaVersion'>, keepPairing = false): Promise<ServerCredentials> {
    const record = credentialSchema.parse({ schemaVersion: 1, ...credentials })
    // Enrollment, pairing and rotation hold the role lock across both writes.
    if (!keepPairing) await rm(join(dirname(this.path), 'host-pairing.json'), { force: true })
    const revision = await this.advanceGeneration()
    revisions.set(record, revision)
    await atomicWritePrivate(this.path, `${JSON.stringify(record, null, 2)}\n`)
    return record
  }

  private async advanceGeneration(revision = uuidV7()): Promise<string> {
    await atomicWritePrivate(this.generationPath, JSON.stringify(revision))
    if (this.legacyGenerationPath !== this.generationPath) await rm(this.legacyGenerationPath, { force: true })
    return revision
  }

  async authorizationGeneration(): Promise<string | undefined> {
    const legacy = this.legacyGenerationPath === this.generationPath ? undefined : await readPrivateJson(this.legacyGenerationPath)
    const value = legacy === undefined ? await readPrivateJson(this.generationPath) : legacy
    return z.string().optional().parse(value)
  }

  async requireGeneration(expected: string | undefined): Promise<void> {
    if (await this.authorizationGeneration() !== expected) throw new AuthorizationChangedError()
  }

  /** Enrollment precondition; caller holds the refresh lock. Reject any existing file, including invalid credentials. */
  async requireNoCredentials(): Promise<void> {
    try {
      await lstat(this.path)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
      throw error
    }
    throw new AuthorizationChangedError()
  }

  async requireIdentity(deviceId: string): Promise<void> {
    const path = join(dirname(this.path), 'device.json')
    if (!await exists(path)) return
    // device.json contains the public identity. Legacy installations only
    // require private permissions on device.key and the credential files.
    const identity = z.object({ deviceId: z.string() }).parse(JSON.parse(await readFile(path, 'utf8')))
    if (identity.deviceId !== deviceId) throw new AuthorizationChangedError()
  }

  async pendingPairingId(): Promise<string | undefined> {
    const saved = await readPrivateJson(join(dirname(this.path), 'host-pairing.json'))
    return saved === undefined ? undefined : z.object({ session: z.object({ sessionId: z.string() }) }).parse(saved).session.sessionId
  }

  async clear(): Promise<void> {
    await this.withRefreshLock(() => this.clearWhileLocked())
  }

  async clearWhileLocked(revision?: string): Promise<void> {
    // An outstanding enrollment in another process must observe logout even
    // when there was no credential file to remove.
    await rm(join(dirname(this.path), 'host-pairing.json'), { force: true })
    await this.forgetGateway()
    await this.advanceGeneration(revision)
    await rm(this.path, { force: true })
  }

  async clearPairingArtifacts(): Promise<void> {
    const directory = dirname(this.path)
    await Promise.all([
      rm(join(directory, 'pairing-host-only.json'), { force: true }),
      rm(join(directory, 'host-pairing.json'), { force: true }),
    ])
  }
}

export function defaultCredentialCoordination(directory: string): { gate: string; generation: string } | undefined {
  const normalized = resolve(directory)
  const parts = normalized.split(sep)
  let rootIndex = -1
  for (let index = parts.length - 1; index >= 0; index--) {
    if ((parts[index] === 'remote' || parts[index] === 'ds-harness-remote')
      && (index === parts.length - 1 || parts[index + 1] === 'servers')) {
      rootIndex = index
      break
    }
  }
  if (rootIndex < 1) return undefined
  const suffix = parts.slice(rootIndex + 1)
  if (suffix.length !== 0 && (suffix.length !== 3 || suffix[0] !== 'servers'
    || !/^[a-f0-9]{24}$/.test(suffix[1]!) || !['host', 'client'].includes(suffix[2]!))) return undefined
  const basePrefix = parts.slice(0, rootIndex).join(sep)
  const baseDir = /^[A-Za-z]:$/u.test(basePrefix) ? basePrefix + sep : (basePrefix || sep)
  const coordination = join(baseDir, '.ds-harness-remote-migration')
  return { gate: join(coordination, 'credential-refresh-gate'), generation: join(coordination, 'authorization', ...suffix, 'generation.json') }
}

export function withDefaultCredentialMigrationGate<T>(home: string, operation: () => Promise<T>): Promise<T> {
  return withQueueLock(join(home, '.ds-harness-remote-migration', 'credential-refresh-gate'), operation)
}

export async function assertRefreshQueueIdle(directory: string): Promise<void> {
  const lock = join(directory, 'server-credentials.json.refresh-lock')
  const marker = await readQueueMarker(lock)
  if (marker === undefined) {
    if ((await readdir(directory)).some(name => name.startsWith(`${basename(lock)}.holder-`) && !name.endsWith('.tmp'))) {
      throw new ServerCredentialsBusyError()
    }
    return
  }
  if (marker !== SERVER_CREDENTIALS_QUEUE_MARKER) throw new ServerCredentialsBusyError()
  if ((await participants(lock)).length > 0) throw new ServerCredentialsBusyError()
}

async function withQueueLock<T>(lock: string, operation: () => Promise<T>): Promise<T> {
  await mkdir(dirname(lock), { recursive: true, mode: 0o700 })
  const deadline = Date.now() + 15_000
  await ensureQueueMarker(lock, deadline)
  const id = `${process.pid}-${uuidV7()}`
  const holder = `${lock}.holder-${id}`
  // Publish intent first. A later contender must see this record before it chooses a ticket.
  await publishExclusive(holder, `${id} choosing\n`)
  try {
    const ticket = 1 + (await participants(lock)).reduce((max, entry) => Math.max(max, entry.ticket ?? 0), 0)
    if (!Number.isSafeInteger(ticket)) throw new ServerCredentialsBusyError()
    await atomicWritePrivate(holder, `${id} ${ticket}\n`)
    for (;;) {
      const entries = await participants(lock)
      const preceding = entries.some(entry => entry.id !== id && (entry.ticket === undefined
        || entry.ticket < ticket || (entry.ticket === ticket && entry.id < id)))
      if (!preceding) break
      if (Date.now() >= deadline) throw new ServerCredentialsBusyError()
      await new Promise(resolve => setTimeout(resolve, 50))
    }
    return await operation()
  } finally {
    await rm(holder, { force: true })
  }
}

export class ServerCredentialsInvalidError extends SafeCodedError<'SERVER_CREDENTIALS_INVALID'> {
  constructor(message = '') { super('SERVER_CREDENTIALS_INVALID', message) }
}

export class ServerCredentialsBusyError extends SafeCodedError<'SERVER_CREDENTIALS_BUSY'> {
  constructor() {
    super('SERVER_CREDENTIALS_BUSY', 'Credential refresh is busy. Stop other instances. Remove a legacy refresh lock only after every instance stops.')
  }
}

export class ServerCredentialsLockUnsupportedError extends SafeCodedError<'SERVER_CREDENTIALS_LOCK_UNSUPPORTED'> {
  constructor() {
    super('SERVER_CREDENTIALS_LOCK_UNSUPPORTED', CREDENTIALS_LOCK_UNSUPPORTED_MESSAGE)
  }
}

export class ServerCredentialsLockDirectoryError extends SafeCodedError<'SERVER_CREDENTIALS_LOCK_DIRECTORY'> {
  constructor() { super('SERVER_CREDENTIALS_LOCK_DIRECTORY', CREDENTIALS_LOCK_DIRECTORY_MESSAGE) }
}

export const SERVER_CREDENTIALS_QUEUE_MARKER = 'DSH_REFRESH_LOCK_V2\n'

async function ensureQueueMarker(lock: string, deadline: number): Promise<void> {
  // Old versions use this path as their lock. Keep them outside the new queue.
  for (;;) {
    try {
      await publishExclusive(lock, SERVER_CREDENTIALS_QUEUE_MARKER)
      return
    } catch (error) {
      if (error instanceof ServerCredentialsLockUnsupportedError) {
        // On Windows a hard link to an occupied directory can fail with EPERM.
        await assertLockIsNotDirectory(lock)
        throw error
      }
      if (!(await isLockContention(error, lock))) throw error
      if (await readQueueMarker(lock) === SERVER_CREDENTIALS_QUEUE_MARKER) return
      if (Date.now() >= deadline) throw new ServerCredentialsBusyError()
      await new Promise(resolve => setTimeout(resolve, 50))
    }
  }
}

interface QueueParticipant { id: string; ticket?: number }

async function participants(lock: string): Promise<QueueParticipant[]> {
  const prefix = `${basename(lock)}.holder-`
  const entries = await readdir(dirname(lock))
  const result: QueueParticipant[] = []
  for (const name of entries) {
    if (!name.startsWith(prefix)) continue
    if (name.endsWith('.tmp')) continue
    const id = name.slice(prefix.length)
    if (!/^\d+-[0-9a-f-]{36}$/.test(id)) throw new ServerCredentialsBusyError()
    const path = join(dirname(lock), name)
    const record = await readLockRecord(path)
    if (record === undefined) continue
    const match = new RegExp(`^${id} (choosing|[1-9]\\d*)\\n$`).exec(record)
    // Android's exclusive reservation is visible until rename publishes the
    // complete intent. It blocks later tickets just like a choosing holder.
    const reserved = process.platform === 'android' && record === ''
    if (match === null && !reserved) throw new ServerCredentialsBusyError()
    const pid = Number(id.slice(0, id.indexOf('-')))
    // A unique path cannot become a new owner's record. Dead records can leave the queue.
    if (await ownerExited(pid)) {
      await rm(path, { force: true })
      continue
    }
    const ticket = match === null || match[1] === 'choosing' ? undefined : Number(match[1])
    if (ticket !== undefined && !Number.isSafeInteger(ticket)) throw new ServerCredentialsBusyError()
    result.push({ id, ...(ticket === undefined ? {} : { ticket }) })
  }
  return result
}

const HARD_LINK_UNSUPPORTED_CODES = new Set(['EXDEV', 'EOPNOTSUPP', 'ENOTSUP', 'ENOSYS'])
const HARD_LINK_PERMISSION_CODES = new Set(['EPERM', 'EACCES'])

async function publishExclusive(path: string, record: string): Promise<void> {
  const temporary = `${path}.${process.pid}.${uuidV7()}.tmp`
  await writeFile(temporary, record, { mode: 0o600, flag: 'wx' })
  try {
    try { await link(temporary, path) } catch (error) {
      if (error instanceof Error && 'code' in error) {
        const code = String(error.code)
        if (HARD_LINK_UNSUPPORTED_CODES.has(code)) {
          throw new ServerCredentialsLockUnsupportedError()
        }
        if (HARD_LINK_PERMISSION_CODES.has(code)) {
          // On Windows, link() onto an already-existing queue marker or directory
          // can reject with EPERM/EACCES instead of EEXIST. Treat only a missing
          // target as lack of hard-link support so existing markers enter normal
          // contention handling instead of permanently halting Host reconnects.
          const metadata = await lstat(path).catch(reason => {
            if (reason instanceof Error && 'code' in reason && reason.code === 'ENOENT') return undefined
            throw reason
          })
          if (metadata?.isDirectory()) throw new ServerCredentialsLockDirectoryError()
          if (metadata === undefined) {
            if (process.platform !== 'android') throw new ServerCredentialsLockUnsupportedError()
            // SELinux can deny link() even in Termux's private home. Reserve
            // the name exclusively before replacing our own empty file.
            const reservation = await openPrivateFile(path, 'wx', 0o600)
            try {
              await reservation.close()
              await rename(temporary, path)
            } catch (failure) {
              await rm(path, { force: true })
              throw failure
            }
            return
          }
        }
      }
      throw error
    }
  } finally { await rm(temporary, { force: true }) }
}

async function isLockContention(error: unknown, path: string): Promise<boolean> {
  if (!(error instanceof Error) || !('code' in error)) return false
  if (error.code === 'EEXIST') return true
  if (error.code !== 'EPERM' && error.code !== 'EACCES') return false
  return exists(path)
}

async function readLockRecord(path: string): Promise<string | undefined> {
  try { return await readFile(path, 'utf8') } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined
    throw error
  }
}

async function readQueueMarker(lock: string): Promise<string | undefined> {
  await assertLockIsNotDirectory(lock)
  try { return await readLockRecord(lock) } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'EISDIR') throw new ServerCredentialsLockDirectoryError()
    throw error
  }
}

async function assertLockIsNotDirectory(lock: string): Promise<void> {
  const metadata = await lstat(lock).catch(error => {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined
    throw error
  })
  if (metadata?.isDirectory()) throw new ServerCredentialsLockDirectoryError()
}

async function ownerExited(pid: number): Promise<boolean> {
  if (pid < 1 || pid > 2147483647 || pid === process.pid) return false
  try { process.kill(pid, 0); return false } catch (error) {
    return error instanceof Error && 'code' in error && error.code === 'ESRCH'
  }
}

export async function atomicWritePrivate(path: string, contents: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  const temporary = `${path}.${process.pid}.${uuidV7()}.tmp`
  const file = await openPrivateFile(temporary, 'wx', 0o600)
  try {
    try {
      await file.writeFile(contents, 'utf8')
      await file.chmod(0o600)
      await file.sync()
    } finally {
      await file.close()
    }
    await rename(temporary, path)
  } catch (error) {
    await rm(temporary, { force: true })
    throw error
  }
  // Win32 cannot open directory handles with fs.open. The file itself is
  // already flushed before publication on every platform.
  if (process.platform !== 'win32') {
    const directory = await openPrivateFile(dirname(path), 'r')
    try {
      await directory.sync()
    } catch (error) {
      // Some filesystems support file fsync but reject it on directories.
      if (!['EINVAL', 'ENOTSUP', 'EOPNOTSUPP'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error
    } finally {
      await directory.close()
    }
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path)
    return true
  } catch (error: unknown) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return false
    throw error
  }
}

function safeMessage(error: unknown): string { return error instanceof Error ? error.message : 'invalid credential data' }

export async function readPrivateJson(path: string): Promise<unknown | undefined> {
  const file = await openPrivateFile(path, 'r').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined
    throw error
  })
  if (!file) return undefined
  try {
    if (process.platform !== 'win32' && ((await file.stat()).mode & 0o077) !== 0) {
      throw new ServerCredentialsInvalidError('server credentials permissions must be 0600')
    }
    return JSON.parse(await file.readFile('utf8')) as unknown
  } finally {
    await file.close()
  }
}
