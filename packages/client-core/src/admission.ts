import {
  canonicalConnectionAdmissionOrigin,
  connectionAdmissionApprovalParamsSchema,
  connectionAdmissionApprovalResultSchema,
  connectionAdmissionDescribeParamsSchema,
  connectionAdmissionDescribeResultSchema,
  connectionAdmissionPasswordParamsSchema,
  connectionAdmissionPasswordResultSchema,
  connectionAdmissionTokenParamsSchema,
  connectionAdmissionTokenResultSchema,
  type ConnectionAdmissionMethod,
  type ConnectionAdmissionPolicy,
} from '@ds-harness-remote/protocol'
import { RemoteClientError } from './errors.js'

export type AdmissionAttemptMethod = 'password' | 'approval'

/** Canonical, non-secret target coordinates used to isolate remembered credentials. */
export interface AdmissionTokenScope {
  origin: string
  hostDeviceId: string
  hostIdentityKey: string
  clientDeviceId: string
  clientIdentityKey: string
  passwordEpoch: string
}

/** Persistent implementations may be synchronous or asynchronous. Values are bearer secrets. */
export interface AdmissionTokenStore {
  get(key: string): string | undefined | Promise<string | undefined>
  set(key: string, token: string): void | Promise<void>
  delete(key: string): void | Promise<void>
}

export interface RemoteAdmissionTarget {
  origin: string
  hostDeviceId: string
  hostIdentityKey: string
  clientDeviceId: string
  clientIdentityKey: string
}

export interface AdmissionChoiceContext {
  readonly password: boolean
  readonly approval: boolean
  readonly passwordEpoch?: string
  /** A stored token for this exact scope was attempted and rejected during this connect. */
  readonly tokenRejected: boolean
  readonly signal: AbortSignal
}

export interface AdmissionPasswordContext {
  readonly passwordEpoch: string
  readonly tokenRejected: boolean
  /** True only when the policy has a password and a tokenStore is available. */
  readonly canRemember: boolean
  readonly signal: AbortSignal
}

export interface AdmissionPasswordChoice {
  password: string
  remember: boolean
}

/**
 * Platform UI adapter. Return undefined to cancel. Approval is requested automatically
 * only for approval-only policy; with both methods `choose` is mandatory.
 */
export interface RemoteAdmissionHandler {
  choose?(context: AdmissionChoiceContext): AdmissionAttemptMethod | undefined | Promise<AdmissionAttemptMethod | undefined>
  password?(context: AdmissionPasswordContext): AdmissionPasswordChoice | undefined | Promise<AdmissionPasswordChoice | undefined>
}

/** Pass as the third RemoteClientCore argument to opt into post-Noise admission. */
export interface RemoteClientAdmissionOptions {
  target: RemoteAdmissionTarget
  handler?: RemoteAdmissionHandler
  tokenStore?: AdmissionTokenStore
  /** Per-attempt encrypted RPC timeout; otherwise the core's existing timeout applies. */
  timeoutMs?: number
}

export interface AdmissionRpc {
  (method: ConnectionAdmissionMethod, params: unknown, signal: AbortSignal): Promise<unknown>
}

const scopeFields = ['origin', 'hostDeviceId', 'clientDeviceId', 'hostIdentityKey', 'clientIdentityKey', 'passwordEpoch'] as const

/**
 * Storage key for one canonical origin + both device identities/public keys + password epoch.
 * Platform stores receive only this key and must not reimplement any component of it.
 */
export function admissionTokenStorageKey(scope: AdmissionTokenScope): string {
  const canonical = canonicalConnectionAdmissionOrigin(scope.origin)
  const values = scopeFields.map(field => {
    const value = field === 'origin' ? canonical : scope[field]
    if (typeof value !== 'string' || value.length === 0 || value.length > 512 || /[\x00-\x20\x7f]/u.test(value)) {
      throw new TypeError(`Invalid admission token scope field: ${field}`)
    }
    return value
  })
  return `dsh-remote:connection-admission:v1:${JSON.stringify(values)}`
}

export interface RunConnectionAdmissionOptions {
  options: RemoteClientAdmissionOptions
  rpc: AdmissionRpc
  signal: AbortSignal
}

/**
 * Execute one admission decision after Noise is established. Every failure is terminal
 * for this connect; only a validated grant resolves. No secret is ever logged or echoed.
 */
export async function runConnectionAdmission(input: RunConnectionAdmissionOptions): Promise<void> {
  const { options, rpc, signal } = input
  const policy = await describePolicy(rpc, signal)
  if (!policy.required) return

  let tokenRejected = false
  let tokenKey: string | undefined
  if (policy.password) {
    const store = options.tokenStore
    if (store !== undefined) {
      try { tokenKey = admissionTokenStorageKey({ ...options.target, origin: options.target.origin, passwordEpoch: policy.passwordEpoch }) }
      catch { throw admissionFailed() }
      const stored = await readToken(store, tokenKey, signal)
      const token = connectionAdmissionTokenParamsSchema.safeParse({ token: stored })
      if (stored !== undefined && !token.success) {
        await discardToken(store, tokenKey)
        if (signal.aborted) throw admissionAborted(signal.reason)
      }
      if (token.success) {
        const outcome = await attemptToken(rpc, token.data.token, signal)
        if (outcome === 'admitted') return
        await discardToken(store, tokenKey)
        if (signal.aborted) throw admissionAborted(signal.reason)
        tokenRejected = true
      }
    }
  }

  const handler = options.handler
  if (handler === undefined) throw admissionRequired()
  const method = await selectMethod(handler, policy, tokenRejected, signal)
  if (method === 'password') {
    const canRemember = policy.password && tokenKey !== undefined && options.tokenStore !== undefined
    const selected = parsePasswordChoice(await askPassword(handler.password, policy, tokenRejected, canRemember, signal))
    if (selected === undefined) throw admissionFailed()
    const params = connectionAdmissionPasswordParamsSchema.safeParse({
      password: selected.password,
      remember: canRemember && selected.remember,
    })
    if (!params.success) throw admissionFailed()
    const granted = await passwordGrant(rpc, params.data, signal)
    if (params.data.remember) {
      if (granted.rememberToken === undefined) throw admissionFailed()
      await persistToken(options.tokenStore!, tokenKey!, granted.rememberToken)
    } else if (granted.rememberToken !== undefined) {
      throw admissionFailed()
    }
    return
  }
  const granted = await approvalGrant(rpc, signal)
  if (granted.admitted !== true) throw admissionFailed()
}

async function describePolicy(rpc: AdmissionRpc, signal: AbortSignal): Promise<ConnectionAdmissionPolicy> {
  const params = connectionAdmissionDescribeParamsSchema.parse({})
  let value: unknown
  try { value = await rpc('connection.admission.describe', params, signal) }
  catch (error) {
    if (error instanceof RemoteClientError) {
      if (error.code === 'RPC_ABORTED' || error.code === 'RPC_TIMEOUT'
        || error.code === 'TRANSPORT_CLOSED' || error.code === 'CLIENT_CLOSED') throw error
      throw admissionFailed()
    }
    if (rpcErrorCode(error) === 'METHOD_NOT_FOUND') return { required: false }
    throw admissionFailed()
  }
  const parsed = connectionAdmissionDescribeResultSchema.safeParse(value)
  if (!parsed.success) throw admissionFailed()
  return parsed.data
}

async function attemptToken(rpc: AdmissionRpc, token: string, signal: AbortSignal): Promise<'admitted' | 'rejected'> {
  let value: unknown
  try { value = await rpc('connection.admission.token', { token }, signal) }
  catch (error) {
    if (signal.aborted) throw admissionAborted(signal.reason)
    if (error instanceof RemoteClientError) throw error
    if (rpcErrorCode(error) === 'ADMISSION_REJECTED') return 'rejected'
    throw admissionFailed()
  }
  const parsed = connectionAdmissionTokenResultSchema.safeParse(value)
  if (!parsed.success) throw admissionFailed()
  return 'admitted'
}

async function selectMethod(
  handler: RemoteAdmissionHandler,
  policy: ConnectionAdmissionPolicy & { required: true },
  tokenRejected: boolean,
  signal: AbortSignal,
): Promise<AdmissionAttemptMethod> {
  if (policy.password && !policy.approval) return 'password'
  if (!policy.password && policy.approval) return 'approval'
  if (handler.choose === undefined) throw admissionRequired()
  let selected: unknown
  try {
    selected = await withSignal(Promise.resolve().then(() => handler.choose!({
      password: true,
      approval: true,
      passwordEpoch: policy.passwordEpoch,
      tokenRejected,
      signal,
    })), signal)
  } catch (error) {
    if (error instanceof RemoteClientError) throw error
    if (signal.aborted) throw admissionAborted(signal.reason)
    throw admissionFailed()
  }
  if (signal.aborted) throw admissionAborted(signal.reason)
  if (selected !== 'password' && selected !== 'approval') throw admissionFailed()
  if (selected === 'password' && !handler.password) throw admissionRequired()
  return selected
}

async function askPassword(
  provider: RemoteAdmissionHandler['password'],
  policy: ConnectionAdmissionPolicy & { required: true },
  tokenRejected: boolean,
  canRemember: boolean,
  signal: AbortSignal,
): Promise<unknown> {
  if (provider === undefined) throw admissionRequired()
  try {
    const choice = await withSignal(Promise.resolve().then(() => provider({
      passwordEpoch: policy.password ? policy.passwordEpoch : '',
      tokenRejected,
      canRemember,
      signal,
    })), signal)
    if (signal.aborted) throw admissionAborted(signal.reason)
    return choice
  } catch (error) {
    if (error instanceof RemoteClientError) throw error
    if (signal.aborted) throw admissionAborted(signal.reason)
    throw admissionFailed()
  }
}

function parsePasswordChoice(value: unknown): AdmissionPasswordChoice | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const choice = value as Record<string, unknown>
  if (typeof choice.password !== 'string' || typeof choice.remember !== 'boolean') return undefined
  return { password: choice.password, remember: choice.remember }
}

async function passwordGrant(
  rpc: AdmissionRpc,
  params: { password: string; remember: boolean },
  signal: AbortSignal,
): Promise<{ admitted: true; rememberToken?: string }> {
  let value: unknown
  try { value = await rpc('connection.admission.password', params, signal) }
  catch (error) {
    if (signal.aborted) throw admissionAborted(signal.reason)
    if (error instanceof RemoteClientError) throw error
    if (rpcErrorCode(error) === 'ADMISSION_REJECTED') throw admissionRejected()
    throw admissionFailed()
  }
  const parsed = connectionAdmissionPasswordResultSchema.safeParse(value)
  if (!parsed.success) throw admissionFailed()
  return parsed.data
}

async function approvalGrant(
  rpc: AdmissionRpc,
  signal: AbortSignal,
): Promise<{ admitted: true }> {
  let value: unknown
  try { value = await rpc('connection.admission.approval', connectionAdmissionApprovalParamsSchema.parse({}), signal) }
  catch (error) {
    if (signal.aborted) throw admissionAborted(signal.reason)
    if (error instanceof RemoteClientError) throw error
    if (rpcErrorCode(error) === 'ADMISSION_REJECTED') throw admissionRejected()
    throw admissionFailed()
  }
  const parsed = connectionAdmissionApprovalResultSchema.safeParse(value)
  if (!parsed.success || parsed.data.admitted !== true) throw admissionFailed()
  return parsed.data
}

async function readToken(store: AdmissionTokenStore, key: string, signal: AbortSignal): Promise<string | undefined> {
  if (signal.aborted) throw admissionAborted(signal.reason)
  try {
    const value = await withSignal(Promise.resolve().then(() => store.get(key)), signal)
    return typeof value === 'string' ? value : undefined
  } catch (error) {
    if (signal.aborted) throw admissionAborted(signal.reason)
    if (error instanceof RemoteClientError) throw error
    return undefined
  }
}

async function persistToken(store: AdmissionTokenStore, key: string, token: string): Promise<void> {
  try { await store.set(key, token) } catch { /* The Host already granted this connection; never fall back to another storage medium. */ }
}

async function discardToken(store: AdmissionTokenStore, key: string): Promise<void> {
  try { await store.delete(key) } catch { /* An invalid credential remains unusable; the next connect retries deletion. */ }
}

function withSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(admissionAborted(signal.reason))
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => { reject(admissionAborted(signal.reason)) }
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(value => {
      signal.removeEventListener('abort', onAbort)
      resolve(value)
    }, error => {
      signal.removeEventListener('abort', onAbort)
      reject(error)
    })
  })
}

function rpcErrorCode(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string' ? error.code : undefined
}

function admissionAborted(reason: unknown): RemoteClientError {
  return new RemoteClientError('RPC_ABORTED', 'Remote connection admission was aborted.', reason === undefined ? undefined : { cause: reason })
}

function admissionRequired(): RemoteClientError {
  return new RemoteClientError('ADMISSION_REQUIRED', 'The Remote Host requires connection admission, but the client has no handler for an enabled method.')
}

function admissionFailed(): RemoteClientError {
  return new RemoteClientError('ADMISSION_FAILED', 'The Remote Host returned an invalid or unsupported connection admission response.')
}

function admissionRejected(): RemoteClientError {
  return new RemoteClientError('ADMISSION_REJECTED', 'The Remote Host rejected the connection admission.')
}
