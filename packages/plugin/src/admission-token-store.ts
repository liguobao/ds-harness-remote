import { createHash } from 'node:crypto'
import {
  admissionTokenStorageKey,
  type AdmissionTokenScope,
  type AdmissionTokenStore,
} from '@ds-harness-remote/client-core'

export const DSH_ADMISSION_CREDENTIAL_OWNER = 'ds-harness-remote'
const DSH_CREDENTIAL_SEGMENT = /^[a-z][a-z0-9-]*$/
const STORED_TOKEN_VERSION = 1

/** Structural subset of the DSH credential seam used by the desktop token store. */
export interface DshCredentialRecord {
  readonly kind: string
  readonly payload?: unknown
  readonly key?: unknown
}

export interface DshCredentialService {
  readRecord(key: string): Promise<DshCredentialRecord | undefined>
  modifyRecord(
    key: string,
    mutate: (current: DshCredentialRecord | undefined) => Promise<DshCredentialRecord | undefined>,
  ): Promise<DshCredentialRecord | undefined>
  deleteRecord(key: string): Promise<void>
}

export interface CredentialsServiceContext {
  get(name: string): unknown
}

/**
 * Build the DSH record key without exposing the shared canonical scope key as a
 * credential id. DSH ids allow only lowercase ASCII letters, digits and hyphens,
 * so the canonical admission storage key is hashed rather than re-encoded.
 */
export function admissionCredentialRecordKey(storageKey: string): string {
  if (typeof storageKey !== 'string' || storageKey.length === 0) throw new TypeError('An admission token storage key is required.')
  const digest = createHash('sha256').update(storageKey, 'utf8').digest('hex')
  const id = `admission-${digest}`
  if (!DSH_CREDENTIAL_SEGMENT.test(DSH_ADMISSION_CREDENTIAL_OWNER) || !DSH_CREDENTIAL_SEGMENT.test(id)) {
    throw new TypeError('Invalid DSH credential key.')
  }
  return `${DSH_ADMISSION_CREDENTIAL_OWNER}/${id}`
}

/** Scope overload for callers that already hold the six canonical admission fields. */
export function admissionCredentialRecordKeyForScope(scope: AdmissionTokenScope): string {
  return admissionCredentialRecordKey(admissionTokenStorageKey(scope))
}

function tokenFromRecord(record: DshCredentialRecord): string | undefined {
  if (record.kind !== 'grant' || typeof record.payload !== 'object' || record.payload === null || Array.isArray(record.payload)) return undefined
  const payload = record.payload as Record<string, unknown>
  if (payload.version !== STORED_TOKEN_VERSION || typeof payload.token !== 'string') return undefined
  return payload.token
}

function isCredentialService(value: unknown): value is DshCredentialService {
  if (typeof value !== 'object' || value === null) return false
  const candidate = value as Partial<DshCredentialService>
  return typeof candidate.readRecord === 'function'
    && typeof candidate.modifyRecord === 'function'
    && typeof candidate.deleteRecord === 'function'
}

/**
 * Resolve the optional DSH credentials service once. There is deliberately no
 * configuration, file or environment fallback when the service is unavailable.
 */
export function createDshAdmissionTokenStore(context: CredentialsServiceContext | undefined): DshAdmissionCredentialTokenStore | undefined {
  if (context === undefined) return undefined
  let service: unknown
  try { service = context.get('credentials') } catch { return undefined }
  return isCredentialService(service) ? new DshAdmissionCredentialTokenStore(service) : undefined
}

/**
 * Stores only the opaque admission bearer in a DSH grant record. The credential
 * provider owns the private file, serialized writes and deletion; this adapter
 * never logs values, writes configuration or keeps a plaintext fallback.
 */
export class DshAdmissionCredentialTokenStore implements AdmissionTokenStore {
  constructor(private readonly credentials: DshCredentialService) {}

  async get(storageKey: string): Promise<string | undefined> {
    const key = admissionCredentialRecordKey(storageKey)
    const record = await this.credentials.readRecord(key)
    if (record === undefined) return undefined
    const token = tokenFromRecord(record)
    if (token === undefined) {
      // A malformed local record is not evidence that the Host rejected a token.
      // It is never sent; remove it without asking the Host to validate it.
      await this.credentials.deleteRecord(key)
      return undefined
    }
    return token
  }

  async set(storageKey: string, token: string): Promise<void> {
    if (typeof token !== 'string' || token.length === 0) throw new TypeError('An admission token is required.')
    const key = admissionCredentialRecordKey(storageKey)
    await this.credentials.modifyRecord(key, async () => ({
      kind: 'grant',
      payload: { version: STORED_TOKEN_VERSION, token },
    }))
  }

  async delete(storageKey: string): Promise<void> {
    await this.credentials.deleteRecord(admissionCredentialRecordKey(storageKey))
  }
}
