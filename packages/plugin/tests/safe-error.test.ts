import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { AccountTwoFactorRequired } from '../src/account-two-factor-required.js'
import { ClientModeError, UploadSizeError } from '../src/client-runtime-contract.js'
import { IdentityInvalidError } from '../src/identity-store.js'
import { RpcError } from '../src/rpc-router.js'
import { en, ru, uk, zh, type LocaleKey } from '../src/client-locale.js'
import { isForeignLegacyStorageConflict, messageOf, startupErrorMessage } from '../src/client/presentation.js'
import { safeErrorCode, safeStartupError, safeStartupErrorLog, workspaceFileFailure, workspaceFileFailureReason } from '../src/safe-error.js'
import { ServerApiError } from '../src/server-api.js'
import {
  AuthorizationChangedError,
  ServerCredentialsBusyError,
  ServerCredentialsInvalidError,
  ServerCredentialsLockDirectoryError,
  ServerCredentialsLockUnsupportedError,
} from '../src/server-credentials.js'

describe('safeErrorCode', () => {
  it('returns stable codes without reading error messages', () => {
    expect(safeErrorCode(new RpcError('METHOD_NOT_ALLOWED', 'prompt=secret'))).toBe('METHOD_NOT_ALLOWED')
    expect(safeErrorCode(Object.assign(new Error('prompt=secret'), { code: 'ENOENT' }))).toBe('INTERNAL_ERROR')
  })

  it('forwards validated codes from SafeCodedError subclasses while blocking untrusted or plain Error codes', () => {
    expect(safeErrorCode(new ClientModeError('DEVICE_SCOPE_REQUIRED', 'secret'))).toBe('DEVICE_SCOPE_REQUIRED')
    expect(safeErrorCode(new UploadSizeError(1024, false, 'too big'))).toBe('INVALID_MESSAGE')
    expect(safeErrorCode(new ServerApiError('AUTH_INVALID', 'revoked', false, 401))).toBe('AUTH_INVALID')
    expect(safeErrorCode(new ServerApiError('OAUTH_PROVIDER_UNAVAILABLE', 'unavailable', false))).toBe('OAUTH_PROVIDER_UNAVAILABLE')
    expect(safeErrorCode(new AuthorizationChangedError())).toBe('CONNECTION_CLOSED')
    expect(safeErrorCode(new IdentityInvalidError('locked', 'IDENTITY_LOCKED'))).toBe('IDENTITY_LOCKED')
    expect(safeErrorCode(new ServerCredentialsInvalidError('invalid'))).toBe('SERVER_CREDENTIALS_INVALID')
    expect(safeErrorCode(new ServerCredentialsBusyError())).toBe('SERVER_CREDENTIALS_BUSY')
    expect(safeErrorCode(new ServerCredentialsLockUnsupportedError())).toBe('SERVER_CREDENTIALS_LOCK_UNSUPPORTED')
    expect(safeErrorCode(new ServerCredentialsLockDirectoryError())).toBe('SERVER_CREDENTIALS_LOCK_DIRECTORY')
    expect(safeErrorCode(new AccountTwoFactorRequired('challenge', 'https://dsh.r2049.cn'))).toBe('TWO_FACTOR_REQUIRED')

    expect(safeErrorCode(new ServerApiError('bad code\nINJECT', 'msg', false))).toBe('INTERNAL_ERROR')
    expect(safeErrorCode(new ServerApiError('AB', 'msg', false))).toBe('INTERNAL_ERROR')
    expect(safeErrorCode(new ServerApiError('A'.repeat(65), 'msg', false))).toBe('INTERNAL_ERROR')
    expect(safeErrorCode(new ClientModeError('lowercase_code', 'msg'))).toBe('INTERNAL_ERROR')

    expect(safeErrorCode(Object.assign(new Error('missing'), { code: 'ENOENT' }))).toBe('INTERNAL_ERROR')
    expect(safeErrorCode(Object.assign(new Error('denied'), { code: 'EACCES' }))).toBe('INTERNAL_ERROR')
    expect(safeErrorCode(Object.assign(new Error('adapter failed'), { code: 'ANTIGRAVITY_TURN_FAILED' }))).toBe('INTERNAL_ERROR')
  })

  it('classifies schema, startup, and unknown errors without leaking raw messages or paths', () => {
    const schemaError = z.string().safeParse(1)
    expect(schemaError.success).toBe(false)
    if (schemaError.success) throw new Error('Expected schema validation to fail.')

    expect(safeErrorCode(schemaError.error)).toBe('INVALID_MESSAGE')
    expect(safeErrorCode(new Error('prompt=secret'))).toBe('INTERNAL_ERROR')
    expect(safeErrorCode('prompt=secret')).toBe('INTERNAL_ERROR')

    expect(safeStartupError(new IdentityInvalidError('device public and private keys do not match'))).toEqual({
      code: 'IDENTITY_INVALID',
      message: 'device public and private keys do not match',
    })
    expect(safeStartupError(new IdentityInvalidError('device identity is invalid: Unexpected token secret-key-material'))).toEqual({
      code: 'IDENTITY_INVALID',
      message: 'device identity is invalid',
    })
    expect(safeStartupError(new IdentityInvalidError('device identity is locked by another process; stop other DSH instances and retry', 'IDENTITY_LOCKED'))).toEqual({
      code: 'IDENTITY_LOCKED',
      message: 'device identity is locked by another process; stop other DSH instances and retry',
    })
    expect(safeStartupError(new IdentityInvalidError(
      'Remote storage ownership could not be verified; nothing was moved. Inspect the legacy directory manually. Unexpected entry "server-credentials.json.bak-1793870140999" was found.',
      'STORAGE_CONFLICT',
    ))).toEqual({
      code: 'STORAGE_CONFLICT',
      message: 'Remote storage ownership could not be verified; nothing was moved. Inspect the legacy directory manually. Unexpected entry "server-credentials.json.bak-1793870140999" was found.',
    })
    expect(safeStartupError(new ServerCredentialsInvalidError('server credentials are invalid: access-token-secret'))).toEqual({
      code: 'SERVER_CREDENTIALS_INVALID',
      message: 'Local Remote server credentials are invalid.',
    })
    expect(safeStartupError(new ServerCredentialsBusyError())).toMatchObject({
      code: 'SERVER_CREDENTIALS_BUSY',
    })
    const fsError = Object.assign(new Error('EACCES: permission denied, open C:\\Users\\secret\\device.key'), { code: 'EACCES' })
    expect(safeStartupError(fsError)).toEqual({
      code: 'INTERNAL_ERROR',
      message: 'Remote plugin failed to start.',
    })
  })

  it('extracts only known workspace file reasons from error details', () => {
    const denial = workspaceFileFailure('WORKSPACE_PATH_DENIED', 'The requested workspace path is unavailable.', 'symlink')
    expect(denial).toMatchObject({ code: 'WORKSPACE_PATH_DENIED', details: { reason: 'symlink' } })
    expect(workspaceFileFailureReason(denial)).toBe('symlink')
    expect(workspaceFileFailureReason(Object.assign(denial, { details: { reason: 'C:\\secret\\file.txt' } }))).toBeUndefined()
    expect(workspaceFileFailureReason(new RpcError('WORKSPACE_PATH_DENIED', 'denied'))).toBeUndefined()
    expect(workspaceFileFailureReason(null)).toBeUndefined()
  })

  it('preserves bounded multi-entry and foreign-plugin STORAGE_CONFLICT diagnostics across locales while stripping unsafe paths', () => {
    const tunnelConflict = new IdentityInvalidError(
      'Remote storage ownership could not be verified; nothing was moved. Legacy directory contains no Remote identity records and matches another Remote/tunnel plugin layout. Skip legacy migration in Remote settings to start with fresh ds-harness-remote storage. Unexpected entries "access.json", "bin", "machines.json" were found.',
      'STORAGE_CONFLICT',
    )
    expect(safeStartupError(tunnelConflict)).toEqual({
      code: 'STORAGE_CONFLICT',
      message: tunnelConflict.message,
    })
    expect(isForeignLegacyStorageConflict(safeStartupError(tunnelConflict))).toBe(true)

    const foreignOverflow = new IdentityInvalidError(
      'Remote storage ownership could not be verified; nothing was moved. Legacy directory contains no Remote identity records and may belong to another plugin. Skip legacy migration in Remote settings, or inspect it manually. Unexpected entries "a1", "a2", "a3", "a4", "a5", "a6", "a7", "a8" (and 3 more) were found.',
      'STORAGE_CONFLICT',
    )
    expect(safeStartupError(foreignOverflow)).toEqual({
      code: 'STORAGE_CONFLICT',
      message: foreignOverflow.message,
    })
    expect(isForeignLegacyStorageConflict(safeStartupError(foreignOverflow))).toBe(true)

    const mixedMulti = new IdentityInvalidError(
      'Remote storage ownership could not be verified; nothing was moved. Inspect the legacy directory manually. Unexpected entries "extra.txt", "foreign.txt" were found.',
      'STORAGE_CONFLICT',
    )
    expect(safeStartupError(mixedMulti)).toEqual({
      code: 'STORAGE_CONFLICT',
      message: mixedMulti.message,
    })
    expect(isForeignLegacyStorageConflict(safeStartupError(mixedMulti))).toBe(false)

    const unsafePathLeak = new IdentityInvalidError(
      'Remote storage ownership could not be verified; nothing was moved. Inspect the legacy directory manually. Unexpected entry "C:\\Users\\alice\\access.json" was found.',
      'STORAGE_CONFLICT',
    )
    expect(safeStartupError(unsafePathLeak)).toEqual({
      code: 'STORAGE_CONFLICT',
      message: 'Remote storage ownership could not be verified; nothing was moved. Inspect the legacy directory manually.',
    })

    for (const dict of [en, zh, ru, uk]) {
      expect(Object.keys(dict).sort()).toEqual(Object.keys(en).sort())
      const translate = (key: LocaleKey, params?: Record<string, string | number>) => {
        let template: string = dict[key]
        for (const [k, v] of Object.entries(params ?? {})) {
          template = template.replaceAll(`{${k}}`, String(v))
        }
        return template
      }
      const renderedTunnel = startupErrorMessage(safeStartupError(tunnelConflict), translate)
      expect(renderedTunnel).toContain('"access.json", "bin", "machines.json"')
      expect(renderedTunnel).toContain(dict.skipLegacyStorageMigration)

      const renderedOverflow = messageOf(
        { code: 'STORAGE_CONFLICT', message: foreignOverflow.message },
        translate,
      )
      expect(renderedOverflow).toContain('"a1"')
      expect(renderedOverflow).toContain('3')

      const renderedMixed = startupErrorMessage(safeStartupError(mixedMulti), translate)
      expect(renderedMixed).toContain('"extra.txt", "foreign.txt"')
    }
  })

  it('produces non-sensitive ZodError summaries in safeStartupError without leaking raw values or paths', () => {
    const fnParse = z.object({}).safeParse(() => {})
    expect(fnParse.success).toBe(false)
    if (fnParse.success) throw new Error('Expected function parse to fail.')
    expect(safeStartupError(fnParse.error)).toEqual({
      code: 'INVALID_MESSAGE',
      message: 'Remote plugin failed to start (ZodError: invalid_type, at $, expected object, received function).',
    })

    const urlParse = z.object({ serverUrl: z.string().url() }).safeParse({
      serverUrl: 'not a url https://user:pass@secret.local/path',
    })
    expect(urlParse.success).toBe(false)
    if (urlParse.success) throw new Error('Expected URL parse to fail.')
    const urlStartup = safeStartupError(urlParse.error)
    expect(urlStartup.code).toBe('INVALID_MESSAGE')
    expect(urlStartup.message).toContain('ZodError: invalid_format, at serverUrl')
    expect(urlStartup.message).toContain('format url')
    expect(urlStartup.message).not.toContain('user:pass')
    expect(urlStartup.message).not.toContain('secret.local')

    const crossBundleZod = Object.assign(new Error('C:\\Users\\alice\\secret'), {
      name: 'ZodError',
      issues: [{
        code: 'invalid_type',
        path: ['nested', 'accessToken'],
        expected: 'string',
        received: 'number',
        message: 'secret C:\\Users\\alice\\token=abc',
      }],
    })
    expect(safeErrorCode(crossBundleZod)).toBe('INVALID_MESSAGE')
    const crossStartup = safeStartupError(crossBundleZod)
    expect(crossStartup).toEqual({
      code: 'INVALID_MESSAGE',
      message: 'Remote plugin failed to start (ZodError: invalid_type, at nested.[redacted], expected string, received number).',
    })
    expect(crossStartup.message).not.toContain('alice')
    expect(crossStartup.message).not.toContain('token=abc')

    const refineParse = z.object({ deviceName: z.string() }).refine(() => false, {
      message: 'C:\\Users\\alice\\deviceName-secret-value',
    }).safeParse({ deviceName: 'host' })
    expect(refineParse.success).toBe(false)
    if (refineParse.success) throw new Error('Expected refine parse to fail.')
    const refineStartup = safeStartupError(refineParse.error)
    expect(refineStartup).toEqual({
      code: 'INVALID_MESSAGE',
      message: 'Remote plugin failed to start (ZodError: custom, at $).',
    })
    expect(refineStartup.message).not.toContain('alice')
    expect(refineStartup.message).not.toContain('deviceName-secret-value')
  })

  it('produces structured non-sensitive startup log fields in safeStartupErrorLog', () => {
    const fnParse = z.object({}).safeParse(() => {})
    expect(fnParse.success).toBe(false)
    if (fnParse.success) throw new Error('Expected function parse to fail.')
    expect(safeStartupErrorLog(fnParse.error, 'config')).toEqual({
      code: 'INVALID_MESSAGE',
      message: 'Remote plugin failed to start (ZodError: invalid_type, at $, expected object, received function).',
      stage: 'config',
      errorName: 'ZodError',
      zodIssueCount: 1,
      zodIssue: {
        code: 'invalid_type',
        path: '$',
        expected: 'object',
        received: 'function',
      },
    })

    const typeErr = new TypeError('serverUrl must not contain credentials: https://alice:pass@secret.example')
    const typeLog = safeStartupErrorLog(typeErr, 'config')
    expect(typeLog).toEqual({
      code: 'INTERNAL_ERROR',
      message: 'Remote plugin failed to start.',
      stage: 'config',
      errorName: 'TypeError',
    })
    expect(JSON.stringify(typeLog)).not.toContain('alice:pass')

    const eacces = Object.assign(new Error('EACCES: permission denied, open C:\\Users\\secret\\device.key'), { code: 'EACCES' })
    const eaccesLog = safeStartupErrorLog(eacces, 'storage')
    expect(eaccesLog).toEqual({
      code: 'INTERNAL_ERROR',
      message: 'Remote plugin failed to start.',
      stage: 'storage',
      errorName: 'Error',
      errno: 'EACCES',
    })
    expect(JSON.stringify(eaccesLog)).not.toContain('C:\\Users\\secret')

    const wrapped = new Error('outer secret C:\\Users\\bob', { cause: fnParse.error })
    const wrappedLog = safeStartupErrorLog(wrapped, 'settings')
    expect(wrappedLog).toEqual({
      code: 'INTERNAL_ERROR',
      message: 'Remote plugin failed to start.',
      stage: 'settings',
      errorName: 'Error',
      causeName: 'ZodError',
      zodIssueCount: 1,
      zodIssue: {
        code: 'invalid_type',
        path: '$',
        expected: 'object',
        received: 'function',
      },
    })
    expect(JSON.stringify(wrappedLog)).not.toContain('bob')

    expect(safeStartupErrorLog('secret-token', 'runtime-start')).toEqual({
      code: 'INTERNAL_ERROR',
      message: 'Remote plugin failed to start.',
      stage: 'runtime-start',
      errorType: 'string',
    })
    expect(safeStartupErrorLog(null, 'runtime-init')).toEqual({
      code: 'INTERNAL_ERROR',
      message: 'Remote plugin failed to start.',
      stage: 'runtime-init',
      errorType: 'null',
    })
    expect(safeStartupErrorLog([], 'control-route')).toEqual({
      code: 'INTERNAL_ERROR',
      message: 'Remote plugin failed to start.',
      stage: 'control-route',
      errorType: 'array',
    })
  })
})
