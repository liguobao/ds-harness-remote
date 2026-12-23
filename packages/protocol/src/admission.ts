import { z } from 'zod'

/** Encrypted post-Noise RPCs only; none of these names are Control frames. */
export const CONNECTION_ADMISSION_METHODS = [
  'connection.admission.describe',
  'connection.admission.password',
  'connection.admission.token',
  'connection.admission.approval',
] as const

export type ConnectionAdmissionMethod = typeof CONNECTION_ADMISSION_METHODS[number]
export type ConnectionAdmissionAttemptMethod = 'password' | 'token' | 'approval'
export const MAX_ADMISSION_PASSWORD_BYTES = 1024
export const MAX_ADMISSION_TOKEN_BYTES = 512
export const MIN_ADMISSION_TOKEN_BYTES = 16
export const MAX_ADMISSION_EPOCH_LENGTH = 128

const utf8Length = (value: string): number => new TextEncoder().encode(value).byteLength
const boundedUtf8 = (minimum: number, maximum: number) => z.string()
  .max(maximum)
  .refine(value => {
    const bytes = utf8Length(value)
    return bytes >= minimum && bytes <= maximum
  })

const admissionEpochSchema = z.string().min(1).max(MAX_ADMISSION_EPOCH_LENGTH)
  .regex(/^[\x21-\x7e]+$/u, 'Admission password epoch must be visible ASCII.')
const admissionPasswordSchema = boundedUtf8(1, MAX_ADMISSION_PASSWORD_BYTES)
const admissionTokenSchema = boundedUtf8(MIN_ADMISSION_TOKEN_BYTES, MAX_ADMISSION_TOKEN_BYTES)
  .regex(/^[\x21-\x7e]+$/u, 'Admission token must be visible ASCII without whitespace.')

export interface AdmissionDisabledPolicy {
  required: false
}

export interface AdmissionPasswordPolicy {
  required: true
  password: true
  approval: boolean
  /** Opaque Host generation; changing it invalidates remembered tokens. */
  passwordEpoch: string
}

export interface AdmissionApprovalPolicy {
  required: true
  password: false
  approval: true
}

export type ConnectionAdmissionPolicy = AdmissionDisabledPolicy | AdmissionPasswordPolicy | AdmissionApprovalPolicy
export type ConnectionAdmissionDescribeParams = Record<string, never>
export interface ConnectionAdmissionPasswordParams {
  password: string
  remember: boolean
}
export interface ConnectionAdmissionPasswordResult {
  admitted: true
  /** Only a successful password attempt may issue this value. */
  rememberToken?: string
}
export interface ConnectionAdmissionTokenParams { token: string }
export interface ConnectionAdmissionGrantResult { admitted: true }
export type ConnectionAdmissionApprovalParams = Record<string, never>
export type ConnectionAdmissionApprovalResult = ConnectionAdmissionGrantResult
export type ConnectionAdmissionTokenResult = ConnectionAdmissionGrantResult

export const connectionAdmissionDescribeParamsSchema: z.ZodType<ConnectionAdmissionDescribeParams> = z.object({}).strict()

export const connectionAdmissionDescribeResultSchema: z.ZodType<ConnectionAdmissionPolicy> = z.union([
  z.object({ required: z.literal(false) }).strict(),
  z.object({
    required: z.literal(true),
    password: z.literal(true),
    approval: z.boolean(),
    passwordEpoch: admissionEpochSchema,
  }).strict(),
  z.object({ required: z.literal(true), password: z.literal(false), approval: z.literal(true) }).strict(),
])

export const connectionAdmissionPasswordParamsSchema: z.ZodType<ConnectionAdmissionPasswordParams> = z.object({
  password: admissionPasswordSchema,
  remember: z.boolean(),
}).strict()

export const connectionAdmissionPasswordResultSchema: z.ZodType<ConnectionAdmissionPasswordResult> = z.object({
  admitted: z.literal(true),
  rememberToken: admissionTokenSchema.optional(),
}).strict()

export const connectionAdmissionTokenParamsSchema: z.ZodType<ConnectionAdmissionTokenParams> = z.object({
  token: admissionTokenSchema,
}).strict()

export const connectionAdmissionGrantResultSchema: z.ZodType<ConnectionAdmissionGrantResult> = z.object({
  admitted: z.literal(true),
}).strict()

export const connectionAdmissionApprovalParamsSchema: z.ZodType<ConnectionAdmissionApprovalParams> = z.object({}).strict()

/** The same strict grant shape is used by token and approval; neither can issue a remembered credential. */
export const connectionAdmissionTokenResultSchema: z.ZodType<ConnectionAdmissionTokenResult> = connectionAdmissionGrantResultSchema
export const connectionAdmissionApprovalResultSchema: z.ZodType<ConnectionAdmissionApprovalResult> = connectionAdmissionGrantResultSchema

export function isConnectionAdmissionMethod(method: string): method is ConnectionAdmissionMethod {
  return (CONNECTION_ADMISSION_METHODS as readonly string[]).includes(method)
}

/**
 * Single canonical namespace rule shared by every admission token store.
 * Origin only: no credentials, path, query, fragment or port zero. URL parsing
 * supplies scheme/host case folding, IDNA, IPv6 compression and default ports.
 */
export function canonicalConnectionAdmissionOrigin(value: string): string {
  if (typeof value !== 'string' || value.length === 0 || value !== value.trim()) {
    throw new TypeError('Admission origin must be a non-empty URL origin.')
  }
  let url: URL
  try { url = new URL(value) } catch { throw new TypeError('Admission origin must be a valid URL origin.') }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new TypeError('Admission origin must use HTTP or HTTPS.')
  }
  if (url.username !== '' || url.password !== '') {
    throw new TypeError('Admission origin must not contain credentials.')
  }
  if (url.port === '0') throw new TypeError('Admission origin must not use port zero.')
  if ((url.pathname !== '/' && url.pathname !== '') || url.search !== '' || url.hash !== ''
    || value.includes('?') || value.includes('#')) {
    throw new TypeError('Admission origin must not contain a path, query or fragment.')
  }
  if (url.origin === 'null' || url.hostname === '') throw new TypeError('Admission origin must have a host.')
  return url.origin
}
