import { EventEmitter } from 'node:events'
import { Buffer } from 'node:buffer'
import { realpath } from 'node:fs/promises'
import { PassThrough } from 'node:stream'
import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { createRpcRequest } from '@ds-harness-remote/protocol'
import { describe, expect, it, vi } from 'vitest'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import { AntigravityAcpClient } from '../src/acp/adapters/antigravity-process.js'
import { CursorAcpClient } from '../src/acp/adapters/cursor-process.js'
import { OpencodeAcpClient } from '../src/acp/adapters/opencode-process.js'
import { AcpRemoteGateway } from '../src/acp/gateway.js'
import { piPromptOutcome } from '../src/acp/virtual-contract.js'
import { CodexAppServerClient } from '../src/codex/app-server.js'
import { CodexRemoteDomain } from '../src/codex/domain.js'
import { projectTurnError } from '../src/codex/turn-end-reason.js'
import type { SafeLogger } from '../src/logging.js'
import { RpcRouter } from '../src/rpc-router.js'
import {
  MAX_SESSION_UPSTREAM_FAILURE_BYTES,
  projectSessionUpstreamFailure,
  readSessionUpstreamFailure,
  redactDiagnosticText,
  sanitizeCodexTurnError,
} from '../src/session-upstream-failure.js'

function spyLogger(): { logger: SafeLogger; records: Array<{ level: string; message: string; meta: unknown }> } {
  const records: Array<{ level: string; message: string; meta: unknown }> = []
  const push = (level: string) => vi.fn((message: string, meta?: unknown) => {
    records.push({ level, message, meta })
  })
  return {
    records,
    logger: {
      debug: push('debug'),
      info: push('info'),
      warn: push('warn'),
      error: push('error'),
    } as unknown as SafeLogger,
  }
}

function fakeStdioProcess() {
  const child = new EventEmitter() as ChildProcessWithoutNullStreams
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const stderr = new PassThrough()
  const state = { killed: false, exitCode: null as number | null }
  Object.assign(child, {
    stdin,
    stdout,
    stderr,
    pid: 4242,
    signalCode: null,
    kill: vi.fn((signal?: NodeJS.Signals | number) => {
      state.killed = true
      queueMicrotask(() => {
        state.exitCode = 0
        child.emit('exit', 0, typeof signal === 'string' ? signal : null)
      })
      return true
    }),
  })
  Object.defineProperties(child, {
    killed: { get: () => state.killed },
    exitCode: { get: () => state.exitCode },
  })
  return { child, stdin, stdout, stderr }
}

describe('session upstream failure diagnostics', () => {
  it('enforces redaction, two-phase UTF-8 budget, and non-empty Codex turn error fallbacks', async () => {
    await runScenarios([
      {
        name: 'redacts credentials, URL userinfo/query, all host path shapes, stacks, hidden prompts, and sensitive keys',
        run: async () => {
          const text = [
            'Provider https://user:secretpass@api.openai.com/v1/responses?model=gpt-5&api_key=sk-proj-secret1234567890&token=tok_abc&sig=mysig failed.',
            'Auth: Bearer secret-bearer-12345678 Basic dXNlcjpwYXNz sk-ant-secret1234567890 ghp_abcdefghijklmnopqrstuv1234',
            'JWT: eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NSJ9.signaturepart1234',
            '-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\n-----END RSA PRIVATE KEY-----',
            'Paths: file:///Users/alice/app.ts file://C:/Users/alice/app.ts path:/var/lib/dsh/state.db [/opt/service/trace.js] {cwd:/Users/alice/repo} a,/etc/passwd',
            'Win: \\\\fileserver\\share\\secret.env C:\\Users\\alice\\secret.ts "/Users/alice/My Project/file.ts" ~/secret/.env',
            'Command: HTTP 429/401 /compact stayed intact.',
            '<system-reminder>HIDDEN_SYSTEM_PROMPT</system-reminder>',
            '<instructions>HIDDEN_INSTRUCTIONS</instructions>',
            '<system>HIDDEN_SYSTEM_TAG</system>',
            '    at runTurn (/Users/alice/project/src/turn.ts:42:10)',
            '  File "/Users/alice/app.py", line 19, in main',
          ].join('\n')
          const redacted = redactDiagnosticText(text)
          expect(redacted).toContain('https://api.openai.com/v1/responses?model=gpt-5&api_key=REDACTED&token=REDACTED&sig=REDACTED')
          expect(redacted).toContain('HTTP 429/401 /compact stayed intact.')
          for (const forbidden of [
            'secretpass',
            'sk-proj-secret1234567890',
            'tok_abc',
            'mysig',
            'secret-bearer-12345678',
            'dXNlcjpwYXNz',
            'sk-ant-secret1234567890',
            'ghp_abcdefghijklmnopqrstuv1234',
            'eyJhbGciOiJIUzI1NiJ9',
            'MIIEowIBAAKCAQEA',
            '/Users/alice',
            '/var/lib/dsh',
            '/opt/service/trace.js',
            '/etc/passwd',
            'fileserver\\share',
            'C:\\Users\\alice',
            '~/secret/.env',
            'HIDDEN_SYSTEM_PROMPT',
            'HIDDEN_INSTRUCTIONS',
            'HIDDEN_SYSTEM_TAG',
            'at runTurn',
            'app.py',
          ]) {
            expect(redacted).not.toContain(forbidden)
          }
          expect(redactDiagnosticText('Upstream 429\n<system>TRUNCATED_SYSTEM_PROMPT</system')).toBe('Upstream 429')
          expect(redactDiagnosticText('Upstream 429\n<system role="internal">TRUNCATED_SYSTEM_ATTR')).toBe('Upstream 429')
          expect(redactDiagnosticText('Provider reported <system-error> retry later')).toBe('Provider reported <system-error> retry later')

          const projected = projectSessionUpstreamFailure({
            code: 429,
            statusCode: 429,
            reason: 'rate_limit',
            message: 'Upstream 429 at /Users/alice/secret',
            authorization: 'Bearer secret',
            headers: { 'x-api-key': 'secret' },
            stack: 'Error: secret',
            cwd: '/Users/alice',
            env: { SECRET: '1' },
            prompt: 'user prompt',
            messages: ['secret'],
            data: {
              type: 'tokens',
              retryAfterMs: 1500,
              filePath: '/var/lib/secret',
            },
          })
          expect(projected).toEqual({
            code: 429,
            statusCode: 429,
            reason: 'rate_limit',
            message: 'Upstream 429 at [path]',
            data: {
              type: 'tokens',
              retryAfterMs: 1500,
            },
          })
        },
      },
      {
        name: 'two-phase UTF-8 byte budget never starves priority classification fields and respects 32 KiB limit',
        run: async () => {
          const bigChinese = '中文诊断🔥'.repeat(8000)
          const projected = projectSessionUpstreamFailure({
            data: { nested: bigChinese },
            details: { blob: 'x'.repeat(50_000) },
            message: bigChinese,
            code: -32042,
            reason: 'context_length_exceeded',
            codex_error_info: 'context_window_exceeded',
            codexErrorInfo: 'context_window_exceeded',
          })
          expect(projected).toBeDefined()
          expect(projected?.code).toBe(-32042)
          expect(projected?.reason).toBe('context_length_exceeded')
          expect(projected?.codex_error_info).toBe('context_window_exceeded')
          expect(projected?.codexErrorInfo).toBe('context_window_exceeded')
          const serialized = JSON.stringify(projected)
          expect(Buffer.byteLength(serialized, 'utf8')).toBeLessThanOrEqual(MAX_SESSION_UPSTREAM_FAILURE_BYTES)
          expect(() => decodeURIComponent(encodeURIComponent(serialized))).not.toThrow()
        },
      },
      {
        name: 'sanitizeCodexTurnError returns non-empty fallback when all fields are sensitive or empty',
        run: async () => {
          expect(sanitizeCodexTurnError(null)).toBeUndefined()
          expect(sanitizeCodexTurnError(undefined)).toBeUndefined()
          expect(sanitizeCodexTurnError({
            stack: 'Error: secret',
            cwd: '/Users/alice',
            message: '<system-reminder>secret</system-reminder>',
          })).toEqual({
            message: 'CodeX turn failed.',
            code: 'codex-turn-failed',
          })
          expect(sanitizeCodexTurnError({
            code: 0,
            codexErrorInfo: 'usage_limit_exceeded',
            message: 'Quota exceeded at /var/lib/dsh',
          })).toEqual({
            code: 0,
            codexErrorInfo: 'usage_limit_exceeded',
            message: 'Quota exceeded at [path]',
          })
        },
      },
      {
        name: 'prevents prototype pollution from __proto__, constructor, and prototype keys',
        run: async () => {
          const pollutedWithSafe = JSON.parse(
            '{"__proto__":{"code":"POLLUTED","message":"pwned"},"constructor":{"prototype":{"polluted":true}},"prototype":{"x":1},"code":429,"message":"Rate limited"}',
          ) as unknown
          const projected = projectSessionUpstreamFailure(pollutedWithSafe)
          expect(projected).toEqual({ code: 429, message: 'Rate limited' })
          expect(Object.getPrototypeOf(projected)).toBe(Object.prototype)
          expect(Object.prototype.hasOwnProperty.call(projected, '__proto__')).toBe(false)
          expect(Object.prototype.hasOwnProperty.call(projected, 'constructor')).toBe(false)
          expect(Object.prototype.hasOwnProperty.call(projected, 'prototype')).toBe(false)

          const onlyProto = JSON.parse('{"__proto__":{"code":"POLLUTED","message":"pwned"}}') as unknown
          expect(projectSessionUpstreamFailure(onlyProto)).toBeUndefined()
          expect(projectTurnError(onlyProto)).toEqual({
            message: 'CodeX turn failed.',
            code: 'codex-turn-failed',
          })
          expect(piPromptOutcome('prompt_failed', { sessionUpdate: 'prompt_failed', error: onlyProto })).toEqual({
            kind: 'error',
            error: {
              code: 'PI_PROMPT_FAILED',
              message: 'Pi reply failed.',
            },
          })
        },
      },
      {
        name: 'strips x-api-key, x-auth-token, x-access-token, x-session-token, x-secret-key, rawRequest, rawResponse, and response',
        run: async () => {
          const projected = projectSessionUpstreamFailure({
            code: 401,
            message: 'Unauthorized',
            'x-api-key': 'secret-x-api-key',
            'x-auth-token': 'secret-x-auth-token',
            x_access_token: 'secret-x-access-token',
            xSessionToken: 'secret-x-session-token',
            xSecretKey: 'secret-x-secret-key',
            rawRequest: { body: 'secret-req' },
            rawResponse: { body: 'secret-resp' },
            response: 'PARTIAL_RESPONSE',
            data: {
              reason: 'invalid_api_key',
              'x-api-key': 'nested-api-key',
              'x-auth-token': 'nested-auth-token',
              rawResponse: 'nested-raw',
              response: 'nested-resp',
            },
          })
          expect(projected).toEqual({
            code: 401,
            message: 'Unauthorized',
            data: { reason: 'invalid_api_key' },
          })
        },
      },
      {
        name: 'redactDiagnosticText is idempotent across repeated calls and preserves HTTPS URLs with api-key query params',
        run: async () => {
          const input = [
            'Authorization: Bearer secret-bearer-123456',
            'x-api-key: sk-secret-header-123456',
            'x-auth-token: tok-header-123456',
            'Cookie: session=abc; token=xyz',
            'URL1 https://api.example.com/v1/responses?api-key=secret123&model=gpt-5#frag',
            'URL2 https://api.example.com/v1/responses?x-api-key=secret123&model=gpt-5',
          ].join('\n')
          const once = redactDiagnosticText(input)
          const twice = redactDiagnosticText(once)
          const thrice = redactDiagnosticText(twice)
          expect(twice).toBe(once)
          expect(thrice).toBe(once)
          expect(once).not.toContain('[redacted]]')
          expect(once).toContain('Authorization: [redacted]')
          expect(once).toContain('x-api-key: [redacted]')
          expect(once).toContain('x-auth-token: [redacted]')
          expect(once).toContain('Cookie: [redacted]; token=[redacted]')
          expect(once).toContain('https://api.example.com/v1/responses?api-key=REDACTED&model=gpt-5#frag')
          expect(once).toContain('https://api.example.com/v1/responses?x-api-key=REDACTED&model=gpt-5')
        },
      },
    ])
  })

  it('preserves sanitized ACP JSON-RPC failures across prompt_failed, buffered replay, and authorized RPC boundaries', async () => {
    const cwd = await realpath(process.cwd())
    await runScenarios([
      {
        name: 'Cursor stdio JSON-RPC prompt error emits sanitized prompt_failed with turnId and connection-scoped clientRequestId',
        run: async () => {
          const { logger, records } = spyLogger()
          const outboundToChild: Array<Record<string, unknown>> = []
          let sessionCount = 0
          const spawnCursor = () => {
            const fake = fakeStdioProcess()
            fake.stdin.on('data', chunk => {
              for (const line of String(chunk).trim().split('\n')) {
                const msg = JSON.parse(line) as Record<string, unknown>
                outboundToChild.push(msg)
                if (msg.method === 'initialize' || msg.method === 'authenticate') {
                  fake.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} })}\n`)
                } else if (msg.method === 'session/new') {
                  fake.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: `sess_${++sessionCount}` } })}\n`)
                } else if (msg.method === 'session/prompt') {
                  fake.stdout.write(`${JSON.stringify({
                    jsonrpc: '2.0',
                    id: msg.id,
                    error: {
                      code: 429,
                      message: 'Provider HTTP 429 rate limit with Bearer secret-token-123456 at /Users/alice/app.ts\n<system-reminder>SECRET_PROMPT</system-reminder>',
                      data: {
                        reason: 'rate_limit_exceeded',
                        retryAfterMs: 2500,
                        headers: { authorization: 'Bearer secret' },
                      },
                    },
                  })}\n`)
                }
              }
            })
            return fake.child
          }

          const gateway = new AcpRemoteGateway(
            { enabled: true, backends: [{ id: 'cursor', enabled: true, command: 'agent', args: ['acp'] }] },
            logger,
            () => new CursorAcpClient('agent', logger, spawnCursor),
          )
          await gateway.start()
          try {
            const frames1: Array<{ event: string; data: unknown }> = []
            const frames2: Array<{ event: string; data: unknown }> = []
            let failOnceSess2 = true
            let failOnceSess3 = true
            const peer1 = gateway.createPeer({ connectionId: 'conn-1', peerDeviceId: 'dev-1' } as never, async (event, data) => {
              const raw = JSON.stringify(data)
              if (failOnceSess2 && raw.includes('sess_2') && raw.includes('prompt_failed')) {
                failOnceSess2 = false
                throw new Error('transient disconnect before stream open')
              }
              if (failOnceSess3 && raw.includes('sess_3') && raw.includes('prompt_failed')) {
                failOnceSess3 = false
                throw new Error('transient disconnect before handoff')
              }
              frames1.push({ event, data })
            })!
            const peer2 = gateway.createPeer({ connectionId: 'conn-2', peerDeviceId: 'dev-2' } as never, async (event, data) => {
              frames2.push({ event, data })
            })!
            const router1 = new RpcRouter(32, logger, undefined, undefined, undefined, undefined, peer1)

            // 1. Live stream open: prompt_failed carries turnId, clientRequestId, and sanitized error
            await router1.handle(createRpcRequest('agent.acp.call', {
              method: 'session/new',
              params: { backend: 'cursor', cwd },
            }))
            await router1.handle(createRpcRequest('agent.acp.stream.open', {
              streamId: 'stream-1',
              sessionId: 'sess_1',
            }))
            const promptResp = await router1.handle(createRpcRequest('agent.acp.call', {
              method: 'session/prompt',
              params: {
                backend: 'cursor',
                sessionId: 'sess_1',
                prompt: [{ type: 'text', text: 'hello' }],
                _meta: { 'openandroidintelligence/clientRequestId': 'client-req-1' },
              },
            }))
            expect(promptResp).toMatchObject({
              type: 'rpc.response',
              payload: { result: { accepted: true, stopReason: 'in_progress', turnId: expect.any(String) } },
            })
            const turnId1 = (promptResp.payload as { result: { turnId: string } }).result.turnId
            const forwardedPrompt = outboundToChild.find(m => m.method === 'session/prompt')!
            expect((forwardedPrompt.params as Record<string, unknown>)._meta).toBeUndefined()

            await vi.waitFor(() => expect(frames1.some(f => JSON.stringify(f).includes('prompt_failed'))).toBe(true))
            const failedFrame1 = frames1.find(f => JSON.stringify(f).includes('prompt_failed'))!.data as {
              frame: { params: { update: Record<string, unknown> } }
            }
            expect(failedFrame1.frame.params.update).toMatchObject({
              sessionUpdate: 'prompt_failed',
              code: 'CURSOR_UPSTREAM_ERROR',
              turnId: turnId1,
              clientRequestId: 'client-req-1',
              error: {
                code: 429,
                data: { reason: 'rate_limit_exceeded', retryAfterMs: 2500 },
              },
            })
            const serialized1 = JSON.stringify(failedFrame1)
            expect(serialized1).not.toContain('secret-token-123456')
            expect(serialized1).not.toContain('/Users/alice')
            expect(serialized1).not.toContain('SECRET_PROMPT')
            expect(serialized1).not.toContain('headers')

            // 2. Buffered before stream open -> same connection replay keeps clientRequestId; cross-connection replay strips it
            await peer1.call({ method: 'session/new', params: { backend: 'cursor', cwd } })
            const bufferedResp = await peer1.call({
              method: 'session/prompt',
              params: {
                backend: 'cursor',
                sessionId: 'sess_2',
                prompt: [{ type: 'text', text: 'buffered same conn' }],
                _meta: { 'openandroidintelligence/clientRequestId': 'client-req-2' },
              },
            }) as { turnId: string }
            await vi.waitFor(() => {
              const gw = gateway as unknown as { recentFrames: Map<string, unknown[]> }
              expect((gw.recentFrames.get('sess_2') ?? []).length).toBeGreaterThan(0)
            })
            frames1.length = 0
            await peer1.openStream({ streamId: 'stream-2', sessionId: 'sess_2' })
            const replayedSame = frames1.find(f => JSON.stringify(f).includes('prompt_failed'))!.data as {
              frame: { params: { update: Record<string, unknown> } }
            }
            expect(replayedSame.frame.params.update.turnId).toBe(bufferedResp.turnId)
            expect(replayedSame.frame.params.update.clientRequestId).toBe('client-req-2')

            await peer1.call({ method: 'session/new', params: { backend: 'cursor', cwd } })
            await peer1.call({
              method: 'session/prompt',
              params: {
                backend: 'cursor',
                sessionId: 'sess_3',
                prompt: [{ type: 'text', text: 'buffered cross conn' }],
                _meta: { 'openandroidintelligence/clientRequestId': 'client-req-3' },
              },
            })
            await vi.waitFor(() => {
              const gw = gateway as unknown as { recentFrames: Map<string, unknown[]> }
              expect((gw.recentFrames.get('sess_3') ?? []).length).toBeGreaterThan(0)
            })
            await peer1.closeAll()
            await peer2.openStream({ streamId: 'stream-3', sessionId: 'sess_3' })
            const replayedCross = frames2.find(f => JSON.stringify(f).includes('prompt_failed'))!.data as {
              frame: { params: { update: Record<string, unknown> } }
            }
            expect(replayedCross.frame.params.update.clientRequestId).toBeUndefined()

            // SafeLogger must never log raw secrets or upstream message fragments
            const logText = JSON.stringify(records)
            expect(logText).not.toContain('secret-token-123456')
            expect(logText).not.toContain('SECRET_PROMPT')
            expect(logText).not.toContain('/Users/alice')
          } finally {
            await gateway.close()
          }
        },
      },
      {
        name: 'prefixed ACP dsh/sessionHistory failure strips upstream details when owned by another connection',
        run: async () => {
          const { logger } = spyLogger()
          const spawnOpencode = () => {
            const fake = fakeStdioProcess()
            fake.stdin.on('data', chunk => {
              for (const line of String(chunk).trim().split('\n')) {
                const msg = JSON.parse(line) as Record<string, unknown>
                if (msg.method === 'initialize') {
                  fake.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } })}\n`)
                } else if (msg.method === 'session/list') {
                  fake.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessions: [{ sessionId: 'owned', cwd }], nextCursor: null } })}\n`)
                } else if (msg.method === 'session/load') {
                  fake.stdout.write(`${JSON.stringify({
                    jsonrpc: '2.0',
                    id: msg.id,
                    error: { code: -32001, message: 'Load failed with Bearer secret-abc at /var/lib/opencode' },
                  })}\n`)
                }
              }
            })
            return fake.child
          }

          const gateway = new AcpRemoteGateway(
            { enabled: true, backends: [{ id: 'opencode', enabled: true, command: 'opencode', args: ['acp'] }] },
            logger,
            () => new OpencodeAcpClient('opencode', logger, spawnOpencode, { nativeApiSupported: false }),
          )
          await gateway.start()
          try {
            const owner = gateway.createPeer({ connectionId: 'owner', peerDeviceId: 'dev-1' } as never, async () => undefined)!
            const other = gateway.createPeer({ connectionId: 'other', peerDeviceId: 'dev-2' } as never, async () => undefined)!
            const ownerRouter = new RpcRouter(32, logger, undefined, undefined, undefined, undefined, owner)
            const otherRouter = new RpcRouter(32, logger, undefined, undefined, undefined, undefined, other)

            await owner.openStream({ streamId: 's-owner', sessionId: 'owned' })

            const otherHistoryError = await otherRouter.handle(createRpcRequest('agent.acp.call', {
              method: 'dsh/sessionHistory',
              params: { backend: 'opencode', sessionId: 'opencode:owned' },
            }))
            expect(otherHistoryError).toMatchObject({
              type: 'rpc.error',
              payload: { code: 'OPENCODE_UPSTREAM_ERROR' },
            })
            expect((otherHistoryError.payload as { details?: unknown }).details).toBeUndefined()

            const ownerHistoryError = await ownerRouter.handle(createRpcRequest('agent.acp.call', {
              method: 'dsh/sessionHistory',
              params: { backend: 'opencode', sessionId: 'opencode:owned' },
            }))
            expect(ownerHistoryError).toMatchObject({
              type: 'rpc.error',
              payload: {
                code: 'OPENCODE_UPSTREAM_ERROR',
                details: {
                  upstream: {
                    code: -32001,
                    message: 'Load failed with Bearer [redacted] at [path]',
                  },
                },
              },
            })
          } finally {
            await gateway.close()
          }
        },
      },
      {
        name: 'piPromptOutcome preserves sanitized error diagnostics and code',
        run: async () => {
            expect(piPromptOutcome('prompt_failed', {
            sessionUpdate: 'prompt_failed',
            code: 'CURSOR_UPSTREAM_ERROR',
            error: {
              code: 429,
              message: 'HTTP 429 at /Users/alice with sk-proj-secret1234567890',
              reason: 'rate_limit',
            },
          })).toEqual({
            kind: 'error',
            error: {
              code: 'CURSOR_UPSTREAM_ERROR',
              message: 'HTTP 429 at [path] with [redacted]',
              reason: 'rate_limit',
            },
          })
        },
      },
      {
        name: 'session/new without optional backend returns sanitized details.upstream from default backend',
        run: async () => {
          const { logger } = spyLogger()
          const spawnCursor = () => {
            const fake = fakeStdioProcess()
            fake.stdin.on('data', chunk => {
              for (const line of String(chunk).trim().split('\n')) {
                const msg = JSON.parse(line) as Record<string, unknown>
                if (msg.method === 'initialize' || msg.method === 'authenticate') {
                  fake.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} })}\n`)
                } else if (msg.method === 'session/new') {
                  fake.stdout.write(`${JSON.stringify({
                    jsonrpc: '2.0',
                    id: msg.id,
                    error: {
                      code: -32010,
                      message: 'Cannot create session at /Users/alice/workspace with x-api-key: sk-secret-1234',
                    },
                  })}\n`)
                }
              }
            })
            return fake.child
          }

          const gateway = new AcpRemoteGateway(
            { enabled: true, backends: [{ id: 'cursor', enabled: true, command: 'agent', args: ['acp'] }] },
            logger,
            () => new CursorAcpClient('agent', logger, spawnCursor),
          )
          await gateway.start()
          try {
            const peer = gateway.createPeer({ connectionId: 'conn-default', peerDeviceId: 'dev-1' } as never, async () => undefined)!
            const router = new RpcRouter(32, logger, undefined, undefined, undefined, undefined, peer)
            const response = await router.handle(createRpcRequest('agent.acp.call', {
              method: 'session/new',
              params: { cwd },
            }))
            expect(response).toMatchObject({
              type: 'rpc.error',
              payload: {
                code: 'CURSOR_UPSTREAM_ERROR',
                details: {
                  upstream: {
                    code: -32010,
                    message: 'Cannot create session at [path] with x-api-key: [redacted]',
                  },
                },
              },
            })
          } finally {
            await gateway.close()
          }
        },
      },
      {
        name: 'unverified OpenCode session failing at catalogSessionCwd session/list does not leak details.upstream',
        run: async () => {
          const { logger } = spyLogger()
          const spawnOpencode = () => {
            const fake = fakeStdioProcess()
            fake.stdin.on('data', chunk => {
              for (const line of String(chunk).trim().split('\n')) {
                const msg = JSON.parse(line) as Record<string, unknown>
                if (msg.method === 'initialize') {
                  fake.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } })}\n`)
                } else if (msg.method === 'session/list') {
                  fake.stdout.write(`${JSON.stringify({
                    jsonrpc: '2.0',
                    id: msg.id,
                    error: { code: -32099, message: 'Catalog failed at /var/lib/opencode/secret.db' },
                  })}\n`)
                }
              }
            })
            return fake.child
          }

          const gateway = new AcpRemoteGateway(
            { enabled: true, backends: [{ id: 'opencode', enabled: true, command: 'opencode', args: ['acp'] }] },
            logger,
            () => new OpencodeAcpClient('opencode', logger, spawnOpencode, { nativeApiSupported: false }),
          )
          await gateway.start()
          try {
            const peer = gateway.createPeer({ connectionId: 'conn-1', peerDeviceId: 'dev-1' } as never, async () => undefined)!
            const router = new RpcRouter(32, logger, undefined, undefined, undefined, undefined, peer)

            const loadErr = await router.handle(createRpcRequest('agent.acp.call', {
              method: 'session/load',
              params: { backend: 'opencode', sessionId: 'unknown-session' },
            }))
            expect(loadErr).toMatchObject({ type: 'rpc.error', payload: { code: 'OPENCODE_UPSTREAM_ERROR' } })
            expect((loadErr.payload as { details?: unknown }).details).toBeUndefined()

            const archiveErr = await router.handle(createRpcRequest('agent.acp.call', {
              method: 'dsh/sessionArchive',
              params: { backend: 'opencode', sessionId: 'unknown-session' },
            }))
            expect(archiveErr).toMatchObject({ type: 'rpc.error', payload: { code: 'OPENCODE_UPSTREAM_ERROR' } })
            expect((archiveErr.payload as { details?: unknown }).details).toBeUndefined()
          } finally {
            await gateway.close()
          }
        },
      },
      {
        name: 'Antigravity result.status ERROR without result.error excludes response from attached upstream diagnostics',
        run: async () => {
          const { logger } = spyLogger()
          let sessionCount = 0
          const spawnAgy = () => {
            const fake = fakeStdioProcess()
            queueMicrotask(() => {
              fake.stdout.write(`${JSON.stringify({ event: 'init', conversation_id: `agy-${++sessionCount}` })}\n`)
            })
            fake.stdin.on('data', chunk => {
              for (const line of String(chunk).trim().split('\n')) {
                const msg = JSON.parse(line) as Record<string, unknown>
                if (msg.event === 'user') {
                  fake.stdout.write(`${JSON.stringify({
                    event: 'result',
                    result: {
                      status: 'ERROR',
                      code: 429,
                      message: 'Quota exceeded at /Users/alice/agy',
                      response: 'PARTIAL_SECRET_MODEL_OUTPUT',
                    },
                  })}\n`)
                }
              }
            })
            return fake.child
          }

          const client = new AntigravityAcpClient('agy', logger, spawnAgy, {
            cwd,
            brainDir: cwd,
            readModels: async () => ({ groups: [], variants: new Map() }),
          })
          await client.start()
          try {
            let caught: unknown
            try {
              await client.call('session/prompt', {
                sessionId: 'agy-1',
                prompt: [{ type: 'text', text: 'hello' }],
              })
            } catch (error) {
              caught = error
            }
            expect(caught).toBeDefined()
            const attached = readSessionUpstreamFailure(caught)
            expect(attached).toEqual({
              status: 'ERROR',
              code: 429,
              message: 'Quota exceeded at [path]',
            })
            expect(JSON.stringify(attached)).not.toContain('PARTIAL_SECRET_MODEL_OUTPUT')
          } finally {
            await client.close()
          }
        },
      },
    ])
  })

  it('preserves sanitized Codex JSON-RPC failures and enforces scope/ownership/turn-error boundaries', async () => {
    const cwd = await realpath(process.cwd())
    await runScenarios([
      {
        name: 'Codex stdio JSON-RPC errors attach sanitized details.upstream only for authorized session calls',
        run: async () => {
          const { logger, records } = spyLogger()
          const fake = fakeStdioProcess()
          let failTurnStart = true
          let failThreadList = false
          fake.stdin.on('data', chunk => {
            for (const line of String(chunk).trim().split('\n')) {
              const msg = JSON.parse(line) as Record<string, unknown>
              if (msg.method === 'initialize') {
                fake.stdout.write(`${JSON.stringify({ id: msg.id, result: {} })}\n`)
              } else if (msg.method === 'account/read') {
                fake.stdout.write(`${JSON.stringify({ id: msg.id, result: { requiresOpenaiAuth: false } })}\n`)
              } else if (msg.method === 'project/list') {
                fake.stdout.write(`${JSON.stringify({
                  id: msg.id,
                  result: { data: [{ id: 'proj-1', name: 'Workspace', roots: [{ path: cwd }] }], nextCursor: null },
                })}\n`)
              } else if (msg.method === 'thread/list') {
                if (failThreadList) {
                  fake.stdout.write(`${JSON.stringify({
                    id: msg.id,
                    error: { code: -32002, message: 'Catalog failure /var/lib/codex/db' },
                  })}\n`)
                } else {
                  fake.stdout.write(`${JSON.stringify({ id: msg.id, result: { data: [], nextCursor: null } })}\n`)
                }
              } else if (msg.method === 'thread/turns/list') {
                fake.stdout.write(`${JSON.stringify({
                  id: msg.id,
                  error: { code: -32601, message: 'Method not found' },
                })}\n`)
              } else if (msg.method === 'thread/goal/get') {
                fake.stdout.write(`${JSON.stringify({ id: msg.id, result: { goal: null } })}\n`)
              } else if (msg.method === 'thread/read') {
                const params = msg.params as { threadId?: string; includeTurns?: boolean }
                if (params.threadId === 'outside-thread') {
                  fake.stdout.write(`${JSON.stringify({
                    id: msg.id,
                    result: { thread: { id: 'outside-thread', cwd: '/etc/outside-root', turns: [] } },
                  })}\n`)
                } else if (params.threadId === 'unmat-thread') {
                  fake.stdout.write(`${JSON.stringify({
                    id: msg.id,
                    error: { code: -32600, message: 'Thread is not materialized yet' },
                  })}\n`)
                } else {
                  fake.stdout.write(`${JSON.stringify({
                    id: msg.id,
                    result: {
                      thread: {
                        id: 'thr-1',
                        projectId: 'proj-1',
                        cwd,
                        turns: params.includeTurns
                          ? [
                              {
                                id: 'turn-1',
                                status: 'failed',
                                error: {
                                  code: -32042,
                                  codexErrorInfo: 'context_window_exceeded',
                                  message: 'Context limit at /Users/alice/app.ts with Bearer secret-token-1234',
                                  stack: 'Error: secret',
                                },
                                items: [
                                  {
                                    id: 'err-1',
                                    type: 'error',
                                    text: 'Failed at file:///Users/alice/secret.ts <system-reminder>SECRET</system-reminder>',
                                    message: 'Authorization: Bearer secret-bearer-12345 at /Users/alice/msg.ts',
                                    content: [
                                      {
                                        type: 'text',
                                        text: 'Part failure with x-api-key: sk-secret-part at /var/lib/dsh',
                                        stack: 'Error: part stack',
                                      },
                                    ],
                                    reason: 'rate_limit',
                                    stack: 'Error: secret item stack',
                                    cwd: '/Users/alice/repo',
                                    headers: { 'x-api-key': 'secret-header-key' },
                                    prompt: 'HIDDEN_ITEM_PROMPT',
                                    'x-auth-token': 'secret-item-auth-token',
                                  },
                                ],
                              },
                              {
                                id: 'turn-2',
                                status: 'failed',
                                error: { stack: 'Error: only sensitive', cwd: '/Users/alice' },
                                items: [],
                              },
                            ]
                          : [],
                      },
                    },
                  })}\n`)
                }
              } else if (msg.method === 'turn/start') {
                if (failTurnStart) {
                  fake.stdout.write(`${JSON.stringify({
                    id: msg.id,
                    error: {
                      code: 429,
                      message: 'Upstream 429 Bearer secret-token-98765 at [/opt/service/trace.js]\n<instructions>HIDDEN</instructions>',
                      data: { codex_error_info: 'usage_limit_exceeded', retryAfter: 30 },
                    },
                  })}\n`)
                } else {
                  fake.stdout.write(`${JSON.stringify({ id: msg.id, result: { turn: { id: 'turn-live' } } })}\n`)
                }
              } else if (msg.id !== undefined) {
                fake.stdout.write(`${JSON.stringify({ id: msg.id, error: { code: -32601, message: 'Method not found' } })}\n`)
              }
            }
          })

          const domain = new CodexRemoteDomain(
            { enabled: true, binary: 'codex' },
            logger,
            () => new CodexAppServerClient('codex', logger, () => fake.child),
          )
          await domain.start()
          try {
            const frames: Array<{ event: string; data: unknown }> = []
            const peer1 = domain.createPeer({ connectionId: 'conn-1', peerDeviceId: 'dev-1' } as never, async (event, data) => {
              frames.push({ event, data })
            })!
            const peer2 = domain.createPeer({ connectionId: 'conn-2', peerDeviceId: 'dev-2' } as never, async () => undefined)!
            const router1 = new RpcRouter(32, logger, undefined, undefined, undefined, peer1)
            const router2 = new RpcRouter(32, logger, undefined, undefined, undefined, peer2)

            // 1. Authorized turn/start failure carries sanitized details.upstream
            const turnFail = await router1.handle(createRpcRequest('codex.app.call', {
              method: 'turn/start',
              params: { threadId: 'thr-1', input: [{ type: 'text', text: 'hello' }] },
            }))
            expect(turnFail).toMatchObject({
              type: 'rpc.error',
              payload: {
                code: 'CODEX_UPSTREAM_ERROR',
                details: {
                  upstream: {
                    code: 429,
                    message: 'Upstream 429 Bearer [redacted] at [[path]]',
                    data: { codex_error_info: 'usage_limit_exceeded', retryAfter: 30 },
                  },
                },
              },
            })
            expect(JSON.stringify(turnFail)).not.toContain('HIDDEN')
            expect(JSON.stringify(turnFail)).not.toContain('secret-token-98765')

            // 2. Unauthorized thread NEVER exposes details.upstream
            const notAllowed = await router1.handle(createRpcRequest('codex.app.call', {
              method: 'thread/read',
              params: { threadId: 'outside-thread', includeTurns: false },
            }))
            expect(notAllowed).toMatchObject({ type: 'rpc.error', payload: { code: 'CODEX_THREAD_NOT_ALLOWED' } })
            expect((notAllowed.payload as { details?: unknown }).details).toBeUndefined()

            // 3. Non-session call (thread/list) NEVER exposes details.upstream
            failThreadList = true
            const listError = await router1.handle(createRpcRequest('codex.app.call', {
              method: 'thread/list',
              params: {},
            }))
            expect(listError).toMatchObject({ type: 'rpc.error', payload: { code: 'CODEX_UPSTREAM_ERROR' } })
            expect((listError.payload as { details?: unknown }).details).toBeUndefined()
            failThreadList = false

            // 4. CODEX_TURN_OWNED never exposes details.upstream
            failTurnStart = false
            await router1.handle(createRpcRequest('codex.app.call', {
              method: 'turn/start',
              params: { threadId: 'thr-1', input: [{ type: 'text', text: 'start' }] },
            }))
            const turnOwned = await router2.handle(createRpcRequest('codex.app.call', {
              method: 'turn/start',
              params: { threadId: 'thr-1', input: [{ type: 'text', text: 'steal' }] },
            }))
            expect(turnOwned).toMatchObject({ type: 'rpc.error', payload: { code: 'CODEX_TURN_OWNED' } })
            expect((turnOwned.payload as { details?: unknown }).details).toBeUndefined()

            // 5. thread/read(includeTurns: true) sanitizes turns[*].error & error items, and guarantees non-empty fallback
            const readRes = await router1.handle(createRpcRequest('codex.app.call', {
              method: 'thread/read',
              params: { threadId: 'thr-1', includeTurns: true },
            }))
            const turns = ((readRes.payload as { result: { thread: { turns: Array<Record<string, unknown>> } } }).result.thread.turns)
            expect(turns[0]!.error).toEqual({
              code: -32042,
              codexErrorInfo: 'context_window_exceeded',
              message: 'Context limit at [path] with Bearer [redacted]',
            })
            expect(turns[0]!.items).toEqual([
              {
                id: 'err-1',
                type: 'error',
                text: 'Failed at [path]',
                message: 'Authorization: [redacted] at [path]',
                content: [
                  {
                    type: 'text',
                    text: 'Part failure with x-api-key: [redacted] at [path]',
                  },
                ],
                reason: 'rate_limit',
              },
            ])
            expect(turns[1]!.error).toEqual({
              message: 'CodeX turn failed.',
              code: 'codex-turn-failed',
            })

            // 6. dsh/sessionHistory attaches nativeTurnId on turn/start & turn/end and sanitizes error items
            const histRes = await router1.handle(createRpcRequest('codex.app.call', {
              method: 'dsh/sessionHistory',
              params: { threadId: 'thr-1' },
            }))
            const recordsList = (histRes.payload as { result: { records: Array<{ event: { type: string; data: Record<string, unknown> } }> } }).result.records
            expect(recordsList.find(r => r.event.type === 'turn/start')?.event.data).toMatchObject({ nativeTurnId: 'turn-1' })
            expect(recordsList.find(r => r.event.type === 'turn/end')?.event.data).toMatchObject({
              nativeTurnId: 'turn-1',
              reason: {
                kind: 'error',
                error: {
                  code: 'context_window_exceeded',
                  codexErrorInfo: 'context_window_exceeded',
                  message: 'Context limit at [path] with Bearer [redacted]',
                },
              },
            })
            expect(JSON.stringify(recordsList)).not.toContain('SECRET')
            expect(JSON.stringify(recordsList)).not.toContain('/Users/alice')

            // 7. Inbound item/completed and turn/completed sanitize turn.error & error items idempotently before leaving Host
            await peer1.openStream({ streamId: 'codex-stream-1', threadId: 'thr-1' })
            fake.stdout.write(`${JSON.stringify({
              method: 'item/completed',
              params: {
                threadId: 'thr-1',
                item: {
                  id: 'err-item-live',
                  type: 'error',
                  message: 'Authorization: Bearer secret-item-live at /Users/alice/item.ts',
                  content: [{ type: 'text', text: 'Nested at /var/lib/dsh', cwd: '/Users/alice' }],
                  reason: 'provider_error',
                  stack: 'Error: live stack',
                  cwd: '/Users/alice',
                  headers: { 'x-api-key': 'secret-live-key' },
                  prompt: 'LIVE_SECRET_PROMPT',
                  'x-auth-token': 'secret-live-auth-token',
                },
              },
            })}\n`)
            await vi.waitFor(() => expect(frames.some(f => JSON.stringify(f).includes('err-item-live'))).toBe(true))
            const itemCompleted = frames.find(f => JSON.stringify(f).includes('err-item-live'))!.data as {
              frame: { params: { item: Record<string, unknown> } }
            }
            expect(itemCompleted.frame.params.item).toEqual({
              id: 'err-item-live',
              type: 'error',
              message: 'Authorization: [redacted] at [path]',
              content: [{ type: 'text', text: 'Nested at [path]' }],
              reason: 'provider_error',
            })
            expect(JSON.stringify(itemCompleted)).not.toContain('[redacted]]')

            fake.stdout.write(`${JSON.stringify({
              method: 'turn/completed',
              params: {
                threadId: 'thr-1',
                turn: {
                  id: 'turn-live',
                  status: 'failed',
                  error: {
                    message: 'Authorization: Bearer secret-turn-live',
                    stack: 'Error: hidden',
                    cwd: '/Users/alice',
                  },
                  items: [
                    {
                      id: 'err-live',
                      type: 'error',
                      text: 'Live fail at /var/lib/codex',
                      message: 'x-api-key: sk-live-secret',
                      headers: { authorization: 'Bearer abc' },
                      stack: 'Error: turn item stack',
                    },
                  ],
                },
              },
            })}\n`)
            await vi.waitFor(() => expect(frames.some(f => JSON.stringify(f).includes('turn/completed'))).toBe(true))
            const completed = frames.find(f => JSON.stringify(f).includes('turn/completed'))!.data as {
              frame: { params: { turn: { error: unknown; items: Array<Record<string, unknown>> } } }
            }
            expect(completed.frame.params.turn.error).toEqual({
              message: 'Authorization: [redacted]',
            })
            expect(completed.frame.params.turn.items[0]).toEqual({
              id: 'err-live',
              type: 'error',
              text: 'Live fail at [path]',
              message: 'x-api-key: [redacted]',
            })
            expect(JSON.stringify(completed)).not.toContain('[redacted]]')

            const logText = JSON.stringify(records)
            expect(logText).not.toContain('secret-token-98765')
            expect(logText).not.toContain('HIDDEN')
            expect(logText).not.toContain('/Users/alice')
          } finally {
            await domain.close()
          }
        },
      },
      {
        name: 'changeThreadPermission fails closed without details.upstream if turnOwners changes mid-resume',
        run: async () => {
          const { logger } = spyLogger()
          const fake = fakeStdioProcess()
          let resumeMessageId: string | number | undefined
          fake.stdin.on('data', chunk => {
            for (const line of String(chunk).trim().split('\n')) {
              const msg = JSON.parse(line) as Record<string, unknown>
              if (msg.method === 'initialize') {
                fake.stdout.write(`${JSON.stringify({ id: msg.id, result: {} })}\n`)
              } else if (msg.method === 'account/read') {
                fake.stdout.write(`${JSON.stringify({ id: msg.id, result: { requiresOpenaiAuth: false } })}\n`)
              } else if (msg.method === 'project/list') {
                fake.stdout.write(`${JSON.stringify({
                  id: msg.id,
                  result: { data: [{ id: 'proj-1', name: 'Workspace', roots: [{ path: cwd }] }], nextCursor: null },
                })}\n`)
              } else if (msg.method === 'thread/read') {
                fake.stdout.write(`${JSON.stringify({
                  id: msg.id,
                  result: { thread: { id: 'thr-race', projectId: 'proj-1', cwd, turns: [] } },
                })}\n`)
              } else if (msg.method === 'thread/settings/update') {
                fake.stdout.write(`${JSON.stringify({
                  id: msg.id,
                  error: { code: -32601, message: 'Method not found' },
                })}\n`)
              } else if (msg.method === 'thread/resume') {
                resumeMessageId = msg.id as string | number
              }
            }
          })

          const domain = new CodexRemoteDomain(
            { enabled: true, binary: 'codex' },
            logger,
            () => new CodexAppServerClient('codex', logger, () => fake.child),
          )
          await domain.start()
          try {
            const peer1 = domain.createPeer({ connectionId: 'conn-1', peerDeviceId: 'dev-1' } as never, async () => undefined)!
            domain.createPeer({ connectionId: 'conn-2', peerDeviceId: 'dev-2' } as never, async () => undefined)
            const router1 = new RpcRouter(32, logger, undefined, undefined, undefined, peer1)

            const pending = router1.handle(createRpcRequest('codex.app.call', {
              method: 'thread/resume',
              params: { threadId: 'thr-race', permissionPreset: 'danger-full-access' },
            }))
            await vi.waitFor(() => expect(resumeMessageId).toBeDefined())

            // Another connection takes active turn ownership while thread/resume is in flight
            const internal = domain as unknown as { turnOwners: Map<string, { connectionId: string; peerDeviceId: string }> }
            internal.turnOwners.set('thr-race', { connectionId: 'conn-2', peerDeviceId: 'dev-2' })

            fake.stdout.write(`${JSON.stringify({
              id: resumeMessageId,
              error: { code: -32000, message: 'Resume failed with secret-leaked-path:/Users/alice/secret' },
            })}\n`)

            const res = await pending
            expect(res).toMatchObject({ type: 'rpc.error', payload: { code: 'CODEX_THREAD_BUSY' } })
            expect((res.payload as { details?: unknown }).details).toBeUndefined()
          } finally {
            await domain.close()
          }
        },
      },
    ])
  })
})
