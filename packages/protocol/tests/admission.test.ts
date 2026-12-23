import { describe, expect, it } from 'vitest'
import {
  canonicalConnectionAdmissionOrigin,
  CONNECTION_ADMISSION_METHODS,
  connectionAdmissionPasswordParamsSchema,
  connectionAdmissionApprovalParamsSchema,
  errorCodes,
  createRpcRequest,
  decodeMessage,
  encodeMessage,
  rpcRequestPayloadSchema,
} from '../src/index.js'

describe('connection admission protocol', () => {
  it('registers every admission method on the existing encrypted RPC envelope', () => {
    for (const method of CONNECTION_ADMISSION_METHODS) {
      const message = createRpcRequest(method, {})
      expect(rpcRequestPayloadSchema.parse(decodeMessage(encodeMessage(message)).payload)).toEqual({ method, params: {} })
    }
    expect(CONNECTION_ADMISSION_METHODS).toEqual([
      'connection.admission.describe',
      'connection.admission.password',
      'connection.admission.token',
      'connection.admission.approval',
    ])
  })

  it.each([
    ['https://Example.COM:443/', 'https://example.com'],
    ['https://example.com/path/../', 'https://example.com'],
    ['http://EXAMPLE.com:80/', 'http://example.com'],
    ['https://[2001:0db8:0:0::1]:8443/', 'https://[2001:db8::1]:8443'],
    ['http://127.0.0.1:8080/', 'http://127.0.0.1:8080'],
  ])('canonicalizes the single admission origin rule: %s', (input, expected) => {
    expect(canonicalConnectionAdmissionOrigin(input)).toBe(expected)
  })

  it.each([
    '', ' https://example.com', 'example.com', 'ftp://example.com', 'wss://example.com',
    'https://user:public-dummy@example.com', 'https://example.com:0',
    'https://example.com/path', 'https://example.com/?x=1', 'https://example.com/#x',
  ])('rejects a non-origin namespace value: %s', input => {
    expect(() => canonicalConnectionAdmissionOrigin(input)).toThrow(TypeError)
  })

  it('requires explicit boolean remember only on the password request', () => {
    expect(connectionAdmissionPasswordParamsSchema.safeParse({ password: 'public-dummy-password-1', remember: false }).success).toBe(true)
    expect(connectionAdmissionPasswordParamsSchema.safeParse({ password: 'public-dummy-password-1', remember: true }).success).toBe(true)
    for (const invalid of [
      { password: 'public-dummy-password-1' },
      { password: 'public-dummy-password-1', remember: 'true' },
      { password: 'public-dummy-password-1', remember: null },
      { password: 'public-dummy-password-1', remember: true, rememberApproval: true },
    ]) expect(connectionAdmissionPasswordParamsSchema.safeParse(invalid).success).toBe(false)
    expect(connectionAdmissionApprovalParamsSchema.safeParse({}).success).toBe(true)
    expect(connectionAdmissionApprovalParamsSchema.safeParse({ remember: true }).success).toBe(false)
    expect(connectionAdmissionApprovalParamsSchema.safeParse({ rememberApproval: true }).success).toBe(false)
  })

  it('registers ADMISSION_REJECTED as the only shared admission denial wire code', () => {
    expect(errorCodes).toContain('ADMISSION_REJECTED')
    expect(errorCodes.filter(code => code.startsWith('ADMISSION_'))).toEqual(['ADMISSION_REJECTED'])
  })
})
