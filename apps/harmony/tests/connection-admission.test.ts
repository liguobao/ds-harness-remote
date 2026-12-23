import { build } from 'esbuild'
import { rmSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

const here = dirname(fileURLToPath(import.meta.url))
const etsRoot = join(here, '..', 'entry', 'src', 'main', 'ets')
const bundlePath = join(here, '.connection-admission-bundle.mjs')
const stubPath = join(here, '.connection-admission-kit-stub.ts')
let mod: any

beforeAll(async () => {
  writeFileSync(stubPath, [
    "export const url = { URL: { parseURL: (value: string) => new URL(value) } }",
    "export const hilog = { info: () => undefined, warn: () => undefined, error: () => undefined, debug: () => undefined }",
    "export const cryptoFramework = { createRandom: () => ({ generateRandomSync: (len: number) => ({ data: new Uint8Array(len).map((_, i) => (i * 37 + 11) & 0xff) }) }) }",
  ].join('\n'), 'utf8')
  const entry = [
    "export * from " + JSON.stringify(join(etsRoot, 'net', 'ConnectionAdmission.ets')),
    "export { RemoteClientCore } from " + JSON.stringify(join(etsRoot, 'net', 'RemoteClientCore.ets')),
    "export { RemoteClientError } from " + JSON.stringify(join(etsRoot, 'net', 'RemoteClientError.ets')),
    "export { decodeRemoteMessage, encodeRemoteMessage } from " + JSON.stringify(join(etsRoot, 'protocol', 'Protocol.ets')),
  ].join('\n')
  const result = await build({
    stdin: { contents: entry, resolveDir: here, sourcefile: 'admission-entry.ts', loader: 'ts' },
    bundle: true, format: 'esm', write: false, platform: 'neutral', loader: { '.ets': 'ts' },
    resolveExtensions: ['.ets', '.ts', '.js'],
    plugins: [{ name: 'kit-stub', setup(b) { b.onResolve({ filter: /^@kit\./ }, () => ({ path: stubPath })) } }],
  })
  writeFileSync(bundlePath, result.outputFiles[0].text, 'utf8')
  mod = await import('file://' + bundlePath)
})

afterAll(() => {
  rmSync(bundlePath, { force: true })
  rmSync(stubPath, { force: true })
})

const targetFields = {
  origin: 'HTTPS://Example.COM:443',
  hostDeviceId: 'host-device-A',
  hostIdentityKey: 'host-key-A',
  clientDeviceId: 'client-device-A',
  clientIdentityKey: 'client-key-A',
}

function target(overrides: Record<string, string> = {}) {
  const out = new mod.AdmissionTarget()
  Object.assign(out, targetFields, overrides)
  return out
}

function baseOptions(withStore = true) {
  const options = new mod.RemoteClientAdmissionOptions()
  options.target = target()
  if (withStore) options.tokenStore = memoryStore()
  return options
}

function memoryStore(seed: Record<string, string> = {}) {
  const rows = new Map<string, string>(Object.entries(seed))
  return {
    rows,
    gets: [] as string[], sets: [] as [string, string][], deletes: [] as string[],
    async get(key: string) { this.gets.push(key); return rows.get(key) },
    async set(key: string, token: string) { this.sets.push([key, token]); rows.set(key, token) },
    async delete(key: string) { this.deletes.push(key); rows.delete(key) },
  }
}

function scopeFor(epoch: string) {
  const scope = new mod.AdmissionTokenScope()
  Object.assign(scope, targetFields, { passwordEpoch: epoch })
  return scope
}

function handlerWith(passwordResult: any, selected?: string | ((ctx: any) => any)) {
  const handler = new mod.RemoteAdmissionHandler()
  const seen: { choose: any[]; password: any[] } = { choose: [], password: [] }
  handler.choose = async (ctx: any) => {
    seen.choose.push(ctx)
    if (typeof selected === 'function') return await selected(ctx)
    return selected ?? 'password'
  }
  handler.password = async (ctx: any) => {
    seen.password.push(ctx)
    return passwordResult
  }
  return { handler, seen }
}

function start(options: any, answer: (method: string, params: any) => any) {
  const calls: { method: string; params: any }[] = []
  const controller = new mod.AdmissionAbortController()
  const run = new mod.AdmissionRunOptions()
  run.options = options
  run.rpc = async (method: string, params: any) => {
    calls.push({ method, params })
    const value = await answer(method, params)
    if (value instanceof Error) throw value
    return value
  }
  run.signal = controller
  return { promise: mod.runConnectionAdmission(run), calls, controller }
}

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

class FakeTransport {
  onClosed?: () => void
  handler?: (data: Uint8Array) => void
  requests: any[] = []
  responder?: (request: any) => void
  async connect() {}
  setMessageHandler(handler: (data: Uint8Array) => void) { this.handler = handler }
  async send(data: Uint8Array) {
    const frame = mod.decodeRemoteMessage(data)
    const request = { id: frame.id, method: frame.payload.method, params: frame.payload.params }
    this.requests.push(request)
    if (this.responder !== undefined) this.responder(request)
  }
  push(data: Uint8Array) { this.handler?.(data) }
  ok(request: any, result: any) {
    this.push(mod.encodeRemoteMessage('rpc.response', { requestId: request.id, result }, 'response-' + request.id))
  }
  fail(request: any, code: string) {
    this.push(mod.encodeRemoteMessage('rpc.error', { requestId: request.id, code, message: 'must not be exposed' }, 'error-' + request.id))
  }
  disconnect() { this.onClosed?.() }
  close() { this.onClosed?.() }
}

describe('canonical admission token scope', () => {
  it('canonicalizes origin with URL rules and isolates every identity dimension and epoch', () => {
    const key = mod.admissionTokenStorageKey(scopeFor('epoch-1'))
    expect(key).toBe('dsh-remote:connection-admission:v1:' + JSON.stringify([
      'https://example.com', 'host-device-A', 'client-device-A', 'host-key-A', 'client-key-A', 'epoch-1',
    ]))
    const variants = [
      { origin: 'https://other.example' }, { hostDeviceId: 'host-B' }, { clientDeviceId: 'client-B' },
      { hostIdentityKey: 'host-key-B' }, { clientIdentityKey: 'client-key-B' }, { passwordEpoch: 'epoch-2' },
    ]
    for (const change of variants) {
      const scope = scopeFor('epoch-1')
      Object.assign(scope, change)
      expect(mod.admissionTokenStorageKey(scope)).not.toBe(key)
    }
    expect(mod.admissionTokenStorageKey(scopeFor('epoch-2'))).not.toBe(key)
  })

  it.each([
    '', ' https://example.com', 'https://example.com ', 'ftp://example.com', 'https://u:p@example.com',
    'https://example.com/path', 'https://example.com/?', 'https://example.com/#x', 'https://example.com//',
    'https://example.com:0', 'wss://example.com', '/relative',
  ])('rejects non-origin scope input %j', (origin) => {
    const scope = scopeFor('epoch-1')
    scope.origin = origin
    expect(() => mod.admissionTokenStorageKey(scope)).toThrow()
  })

  it('rejects control characters and oversized scope fields', () => {
    const scope = scopeFor('epoch-1')
    scope.passwordEpoch = 'bad epoch'
    expect(() => mod.admissionTokenStorageKey(scope)).toThrow()
    scope.passwordEpoch = 'x'.repeat(513)
    expect(() => mod.admissionTokenStorageKey(scope)).toThrow()
  })
})

describe('strict post-Noise admission state machine', () => {
  it('keeps disabled and legacy hosts compatible without any handler or store access', async () => {
    for (const answer of [() => ({ required: false }), () => new mod.RemoteClientError('METHOD_NOT_FOUND', 'old host')]) {
      const options = baseOptions(false)
      const harness = start(options, answer)
      await expect(harness.promise).resolves.toBeUndefined()
      expect(harness.calls).toEqual([{ method: 'connection.admission.describe', params: {} }])
    }
  })

  it.each([
    () => ({ required: true, password: false, approval: false }),
    () => ({ required: true, password: true, approval: false }),
    () => ({ required: true, password: true, approval: false, passwordEpoch: 'bad epoch' }),
    () => ({ required: false, extra: true }),
    () => ({ required: true, password: false, approval: true, passwordEpoch: 'e' }),
    () => ({ required: true, password: 'true', approval: true }),
    () => [true],
    () => new mod.RemoteClientError('RATE_LIMITED', 'must not leak'),
    () => new mod.RemoteClientError('INTERNAL_ERROR', 'must not leak'),
  ])('fails closed for malformed or failed describe result %#', async (answer) => {
    const options = baseOptions(false)
    const harness = start(options, answer)
    await expect(harness.promise).rejects.toMatchObject({ code: 'ADMISSION_FAILED' })
    expect(harness.calls).toHaveLength(1)
  })

  it('requires a handler and a real selector for password+approval policies', async () => {
    const policy = { required: true, password: true, approval: true, passwordEpoch: 'e1' }
    const none = start(baseOptions(false), () => policy)
    await expect(none.promise).rejects.toMatchObject({ code: 'ADMISSION_REQUIRED' })
    for (const selected of [undefined, 'sms', 'approval-disabled']) {
      const options = baseOptions(false)
      const built = handlerWith({ password: 'x', remember: false }, selected === undefined ? () => undefined : selected)
      options.handler = built.handler
      const harness = start(options, () => policy)
      await expect(harness.promise).rejects.toMatchObject({ code: 'ADMISSION_FAILED' })
      expect(harness.calls).toHaveLength(1)
      expect(built.seen.password).toHaveLength(0)
    }
  })

  it('sends an untrimmed Unicode password once and persists nothing when remember is false', async () => {
    const options = baseOptions()
    const built = handlerWith({ password: ' päss 密码 ', remember: false }, 'password')
    options.handler = built.handler
    const tokenStore = options.tokenStore
    const harness = start(options, (method) => method === mod.ADMISSION_METHOD_DESCRIBE
      ? { required: true, password: true, approval: true, passwordEpoch: 'e1' } : { admitted: true })
    await harness.promise
    expect(built.seen.choose).toHaveLength(1)
    expect(built.seen.password[0]).toMatchObject({ passwordEpoch: 'e1', tokenRejected: false, canRemember: true })
    expect(harness.calls).toEqual([
      { method: mod.ADMISSION_METHOD_DESCRIBE, params: {} },
      { method: mod.ADMISSION_METHOD_PASSWORD, params: { password: ' päss 密码 ', remember: false } },
    ])
    expect(tokenStore.sets).toHaveLength(0)
  })

  it('persists only a valid issued token under the captured scoped key for password remember=true', async () => {
    const options = baseOptions()
    const issued = 'issued-bearer_0123456789-ABCDEFGHIJKLMNOPQRSTUVWXYZ'
    options.handler = handlerWith({ password: 'correct horse', remember: true }, 'password').handler
    const store = options.tokenStore
    const harness = start(options, (method) => method === mod.ADMISSION_METHOD_DESCRIBE
      ? { required: true, password: true, approval: false, passwordEpoch: 'epoch-9' } : { admitted: true, rememberToken: issued })
    await harness.promise
    expect(harness.calls[1].params).toEqual({ password: 'correct horse', remember: true })
    const expectedKey = mod.admissionTokenStorageKey(scopeFor('epoch-9'))
    expect(store.sets).toEqual([[expectedKey, issued]])
    expect(store.rows.get(expectedKey)).toBe(issued)
  })

  it.each([
    [{ admitted: true }],
    [{ admitted: true, rememberToken: null }],
    [{ admitted: true, rememberToken: 'short' }],
    [{ admitted: true, rememberToken: 'has whitespace 123456789' }],
    [{ admitted: true, rememberToken: 'valid-token-0123456789', extra: true }],
    [{ admitted: true, admittedAgain: true }],
  ])('rejects malformed or missing rememberToken without saving %#', async (result) => {
    const options = baseOptions()
    options.handler = handlerWith({ password: 'pw', remember: true }, 'password').handler
    const store = options.tokenStore
    const harness = start(options, (method) => method === mod.ADMISSION_METHOD_DESCRIBE
      ? { required: true, password: true, approval: false, passwordEpoch: 'e1' } : result)
    await expect(harness.promise).rejects.toMatchObject({ code: 'ADMISSION_FAILED' })
    expect(store.sets).toHaveLength(0)
  })

  it('rejects an unrequested issued token and forces remember=false when no secure store exists', async () => {
    const withStore = baseOptions()
    withStore.handler = handlerWith({ password: 'pw', remember: false }, 'password').handler
    const unexpected = start(withStore, (method) => method === mod.ADMISSION_METHOD_DESCRIBE
      ? { required: true, password: true, approval: false, passwordEpoch: 'e1' } : { admitted: true, rememberToken: 'issued-token-0123456789' })
    await expect(unexpected.promise).rejects.toMatchObject({ code: 'ADMISSION_FAILED' })
    expect(withStore.tokenStore.sets).toHaveLength(0)

    const withoutStore = baseOptions(false)
    const built = handlerWith({ password: 'pw', remember: true }, 'password')
    withoutStore.handler = built.handler
    const noStore = start(withoutStore, (method) => method === mod.ADMISSION_METHOD_DESCRIBE
      ? { required: true, password: true, approval: false, passwordEpoch: 'e1' } : { admitted: true })
    await noStore.promise
    expect(built.seen.password[0].canRemember).toBe(false)
    expect(noStore.calls[1].params).toEqual({ password: 'pw', remember: false })
  })

  it('uses a valid remembered token silently without any handler or password prompt', async () => {
    const key = mod.admissionTokenStorageKey(scopeFor('e1'))
    const token = 'remembered-token-0123456789-abcdefghijklmnopqrstuvwxyz'
    const options = baseOptions()
    const store = memoryStore({ [key]: token })
    options.tokenStore = store
    const harness = start(options, (method, params) => {
      if (method === mod.ADMISSION_METHOD_DESCRIBE) return { required: true, password: true, approval: true, passwordEpoch: 'e1' }
      expect(params).toEqual({ token })
      return { admitted: true }
    })
    await harness.promise
    expect(harness.calls.map((call) => call.method)).toEqual([mod.ADMISSION_METHOD_DESCRIBE, mod.ADMISSION_METHOD_TOKEN])
    expect(store.deletes).toHaveLength(0)
    expect(store.sets).toHaveLength(0)
  })

  it('deletes only an explicitly rejected token, then allows single-attempt password fallback', async () => {
    const key = mod.admissionTokenStorageKey(scopeFor('e1'))
    const options = baseOptions()
    const store = memoryStore({ [key]: 'rejected-token-0123456789-abcdefghijklmnopqrstuvwxyz' })
    options.tokenStore = store
    const built = handlerWith({ password: 'new password', remember: false }, 'password')
    options.handler = built.handler
    const harness = start(options, (method) => {
      if (method === mod.ADMISSION_METHOD_DESCRIBE) return { required: true, password: true, approval: true, passwordEpoch: 'e1' }
      if (method === mod.ADMISSION_METHOD_TOKEN) return new mod.RemoteClientError('ADMISSION_REJECTED', 'host secret detail')
      return { admitted: true }
    })
    await harness.promise
    expect(store.deletes).toEqual([key])
    expect(built.seen.choose[0].tokenRejected).toBe(true)
    expect(built.seen.password[0].tokenRejected).toBe(true)
    expect(harness.calls.map((call) => call.method)).toEqual([
      mod.ADMISSION_METHOD_DESCRIBE, mod.ADMISSION_METHOD_TOKEN, mod.ADMISSION_METHOD_PASSWORD,
    ])
    expect(store.rows.has(key)).toBe(false)
  })

  it.each(['RPC_TIMEOUT', 'TRANSPORT_CLOSED', 'RATE_LIMITED', 'ADMISSION_FAILED']) ('retains a remembered token on non-rejection %s', async (code) => {
    const key = mod.admissionTokenStorageKey(scopeFor('e1'))
    const token = 'remembered-token-0123456789-abcdefghijklmnopqrstuvwxyz'
    const options = baseOptions()
    options.tokenStore = memoryStore({ [key]: token })
    const built = handlerWith({ password: 'pw', remember: true }, 'password')
    options.handler = built.handler
    const harness = start(options, (method) => method === mod.ADMISSION_METHOD_DESCRIBE
      ? { required: true, password: true, approval: true, passwordEpoch: 'e1' }
      : new mod.RemoteClientError(code, 'host detail'))
    const expectedCode = code === 'RPC_TIMEOUT' || code === 'TRANSPORT_CLOSED' ? code : 'ADMISSION_FAILED'
    await expect(harness.promise).rejects.toMatchObject({ code: expectedCode })
    expect(harness.calls).toHaveLength(2)
    expect(built.seen.choose).toHaveLength(0)
    expect(built.seen.password).toHaveLength(0)
    expect(options.tokenStore.deletes).toHaveLength(0)
    expect(options.tokenStore.rows.get(key)).toBe(token)
  })

  it('discards a locally malformed stored value without sending it or prompting a token rejection', async () => {
    const key = mod.admissionTokenStorageKey(scopeFor('e1'))
    const options = baseOptions()
    const store = memoryStore({ [key]: 'bad token' })
    options.tokenStore = store
    const built = handlerWith({ password: 'pw', remember: false }, 'password')
    options.handler = built.handler
    const harness = start(options, (method) => method === mod.ADMISSION_METHOD_DESCRIBE
      ? { required: true, password: true, approval: false, passwordEpoch: 'e1' } : { admitted: true })
    await harness.promise
    expect(store.deletes).toEqual([key])
    expect(harness.calls.map((call) => call.method)).not.toContain(mod.ADMISSION_METHOD_TOKEN)
    expect(built.seen.password[0].tokenRejected).toBe(false)
  })

  it('approval-only performs exactly one approval RPC and never reads or writes remembered credentials', async () => {
    const options = baseOptions()
    const store = options.tokenStore
    const built = handlerWith(undefined, 'password')
    options.handler = built.handler
    const harness = start(options, (method) => method === mod.ADMISSION_METHOD_DESCRIBE
      ? { required: true, password: false, approval: true } : { admitted: true })
    await harness.promise
    expect(harness.calls).toEqual([
      { method: mod.ADMISSION_METHOD_DESCRIBE, params: {} },
      { method: mod.ADMISSION_METHOD_APPROVAL, params: {} },
    ])
    expect(store.gets).toHaveLength(0)
    expect(store.sets).toHaveLength(0)
    expect(store.deletes).toHaveLength(0)
    expect(built.seen.choose).toHaveLength(0)
    expect(built.seen.password).toHaveLength(0)
  })

  it('rejects remembered or malformed approval grants and generic secret-bearing errors', async () => {
    for (const result of [{ admitted: true, rememberToken: 'should-never-exist-1234' }, { admitted: true, extra: true }, { admitted: false }]) {
      const options = baseOptions()
      options.handler = new mod.RemoteAdmissionHandler()
      const harness = start(options, (method) => method === mod.ADMISSION_METHOD_DESCRIBE
        ? { required: true, password: false, approval: true } : result)
      await expect(harness.promise).rejects.toMatchObject({ code: 'ADMISSION_FAILED' })
      expect(options.tokenStore.sets).toHaveLength(0)
    }
    const options = baseOptions()
    options.handler = new mod.RemoteAdmissionHandler()
    const harness = start(options, (method) => method === mod.ADMISSION_METHOD_DESCRIBE
      ? { required: true, password: false, approval: true } : new mod.RemoteClientError('RATE_LIMITED', 'do-not-echo'))
    await expect(harness.promise).rejects.toMatchObject({ code: 'ADMISSION_FAILED', message: expect.not.stringMatching(/do-not-echo/) })
  })

  it('preserves a terminal RPC error on password and never stores or retries', async () => {
    const options = baseOptions()
    const built = handlerWith({ password: 'pw', remember: true }, 'password')
    options.handler = built.handler
    const harness = start(options, (method) => method === mod.ADMISSION_METHOD_DESCRIBE
      ? { required: true, password: true, approval: false, passwordEpoch: 'e1' }
      : new mod.RemoteClientError('RPC_TIMEOUT', 'timed out'))
    await expect(harness.promise).rejects.toMatchObject({ code: 'RPC_TIMEOUT' })
    expect(harness.calls).toHaveLength(2)
    expect(built.seen.password).toHaveLength(1)
    expect(options.tokenStore.sets).toHaveLength(0)
  })

  it('aborts a pending platform password prompt without sending its late secret', async () => {
    const options = baseOptions()
    let releasePassword: (value: any) => void = () => undefined
    const waiting = new Promise<any>((resolve) => { releasePassword = resolve })
    const handler = new mod.RemoteAdmissionHandler()
    const phases: string[] = []
    options.onPhase = (phase: string) => phases.push(phase)
    handler.password = async (ctx: any) => {
      expect(ctx.signal.aborted).toBe(false)
      return await waiting
    }
    options.handler = handler
    const harness = start(options, (method) => method === mod.ADMISSION_METHOD_DESCRIBE
      ? { required: true, password: true, approval: false, passwordEpoch: 'e1' } : { admitted: true })
    await vi.waitFor(() => expect(phases).toContain(mod.ADMISSION_PHASE_PASSWORD))
    harness.controller.abort()
    await expect(harness.promise).rejects.toMatchObject({ code: 'RPC_ABORTED' })
    releasePassword({ password: 'late secret', remember: true })
    await tick()
    expect(harness.calls).toHaveLength(1)
    expect(options.tokenStore.sets).toHaveLength(0)
    expect(JSON.stringify(phases)).not.toContain('late secret')
  })
})

describe('RemoteClientCore admission gate', () => {
  it('keeps old two-argument callers unchanged and sends no admission probe', async () => {
    const transport = new FakeTransport()
    transport.responder = (request) => transport.ok(request, { value: 'ok' })
    const core = new mod.RemoteClientCore(transport)
    await core.connect()
    expect(transport.requests).toHaveLength(0)
    await expect(core.rpc('business.call', { value: 1 })).resolves.toEqual({ value: 'ok' })
    expect(transport.requests.map((request) => request.method)).toEqual(['business.call'])
  })

  it('rejects business RPCs before and throughout admission, shares connect, then releases the gate', async () => {
    const transport = new FakeTransport()
    const options = baseOptions(false)
    let releasePassword: (choice: any) => void = () => undefined
    const waiting = new Promise<any>((resolve) => { releasePassword = resolve })
    let passwordContext: any
    const handler = new mod.RemoteAdmissionHandler()
    handler.password = async (ctx: any) => {
      passwordContext = ctx
      return await waiting
    }
    options.handler = handler
    const core = new mod.RemoteClientCore(transport, 1000, options)
    await expect(core.rpc('business.early', {})).rejects.toMatchObject({ code: 'ADMISSION_PENDING' })
    const first = core.connect()
    const second = core.connect()
    expect(second).toBe(first)
    await tick()
    expect(transport.requests.map((request) => request.method)).toEqual([mod.ADMISSION_METHOD_DESCRIBE])
    await expect(core.rpc('business.duringDescribe', {})).rejects.toMatchObject({ code: 'ADMISSION_PENDING' })
    const describe = transport.requests[0]
    transport.ok(describe, { required: true, password: true, approval: false, passwordEpoch: 'e1' })
    await vi.waitFor(() => expect(passwordContext).toBeDefined())
    await expect(core.rpc('business.duringPrompt', {})).rejects.toMatchObject({ code: 'ADMISSION_PENDING' })
    expect(transport.requests).toHaveLength(1)
    const choice = new mod.AdmissionPasswordChoice()
    choice.password = 'correct secret'
    choice.remember = true
    releasePassword(choice)
    await vi.waitFor(() => expect(transport.requests).toHaveLength(2))
    const password = transport.requests[1]
    expect(password).toMatchObject({ method: mod.ADMISSION_METHOD_PASSWORD, params: { password: 'correct secret', remember: false } })
    await expect(core.rpc('business.duringPassword', {})).rejects.toMatchObject({ code: 'ADMISSION_PENDING' })
    transport.ok(password, { admitted: true })
    await expect(first).resolves.toBeUndefined()
    await expect(second).resolves.toBeUndefined()
    transport.responder = (request) => transport.ok(request, { done: true })
    await expect(core.rpc('business.after', {})).resolves.toEqual({ done: true })
    expect(transport.requests.map((request) => request.method)).toEqual([
      mod.ADMISSION_METHOD_DESCRIBE, mod.ADMISSION_METHOD_PASSWORD, 'business.after',
    ])
  })

  it('accepts an old Host METHOD_NOT_FOUND but keeps malformed enabled policy fail-closed', async () => {
    const oldTransport = new FakeTransport()
    const oldOptions = baseOptions(false)
    oldTransport.responder = (request) => {
      if (request.method === mod.ADMISSION_METHOD_DESCRIBE) oldTransport.fail(request, 'METHOD_NOT_FOUND')
      else oldTransport.ok(request, { ok: true })
    }
    const oldCore = new mod.RemoteClientCore(oldTransport, 1000, oldOptions)
    await oldCore.connect()
    await expect(oldCore.rpc('business.call', {})).resolves.toEqual({ ok: true })

    const badTransport = new FakeTransport()
    const badOptions = baseOptions(false)
    badTransport.responder = (request) => badTransport.ok(request, { required: true, password: false, approval: false })
    const badCore = new mod.RemoteClientCore(badTransport, 1000, badOptions)
    await expect(badCore.connect()).rejects.toMatchObject({ code: 'ADMISSION_FAILED' })
    expect(badTransport.requests.map((request) => request.method)).toEqual([mod.ADMISSION_METHOD_DESCRIBE])
    await expect(badCore.rpc('business.blocked', {})).rejects.toMatchObject({ code: 'ADMISSION_PENDING' })
    expect(badTransport.requests).toHaveLength(1)
  })

  it('silently admits with a stored scoped token and no interactive callbacks', async () => {
    const token = 'remembered-token-0123456789-abcdefghijklmnopqrstuvwxyz'
    const key = mod.admissionTokenStorageKey(scopeFor('e1'))
    const store = memoryStore({ [key]: token })
    const options = new mod.RemoteClientAdmissionOptions()
    options.target = target({ origin: 'https://example.com' })
    options.tokenStore = store
    const transport = new FakeTransport()
    transport.responder = (request) => {
      if (request.method === mod.ADMISSION_METHOD_DESCRIBE) {
        transport.ok(request, { required: true, password: true, approval: true, passwordEpoch: 'e1' })
      } else if (request.method === mod.ADMISSION_METHOD_TOKEN) {
        expect(request.params).toEqual({ token })
        transport.ok(request, { admitted: true })
      } else {
        transport.ok(request, { ok: true })
      }
    }
    const core = new mod.RemoteClientCore(transport, 1000, options)
    await core.connect()
    await expect(core.rpc('business.call', {})).resolves.toEqual({ ok: true })
    expect(transport.requests.map((request) => request.method)).toEqual([
      mod.ADMISSION_METHOD_DESCRIBE, mod.ADMISSION_METHOD_TOKEN, 'business.call',
    ])
    expect(store.sets).toHaveLength(0)
  })

  it('closes a pending approval without storing it or releasing business RPCs on a late grant', async () => {
    const transport = new FakeTransport()
    const options = baseOptions()
    options.handler = new mod.RemoteAdmissionHandler()
    const core = new mod.RemoteClientCore(transport, 1000, options)
    const connecting = core.connect()
    await tick()
    const describe = transport.requests[0]
    transport.ok(describe, { required: true, password: false, approval: true })
    await vi.waitFor(() => expect(transport.requests).toHaveLength(2))
    const approval = transport.requests[1]
    expect(approval).toMatchObject({ method: mod.ADMISSION_METHOD_APPROVAL, params: {} })
    await expect(core.rpc('business.pending', {})).rejects.toMatchObject({ code: 'ADMISSION_PENDING' })
    core.close()
    await expect(connecting).rejects.toMatchObject({ code: 'CLIENT_CLOSED' })
    transport.ok(approval, { admitted: true })
    await tick()
    await expect(core.rpc('business.late', {})).rejects.toMatchObject({ code: 'ADMISSION_PENDING' })
    expect(options.tokenStore.gets).toHaveLength(0)
    expect(options.tokenStore.sets).toHaveLength(0)
    expect(transport.requests.map((request) => request.method)).toEqual([
      mod.ADMISSION_METHOD_DESCRIBE, mod.ADMISSION_METHOD_APPROVAL,
    ])
  })

  it('times out describe once, preserves RPC_TIMEOUT, and buffers no business request', async () => {
    const transport = new FakeTransport()
    const options = baseOptions(false)
    let calls = 0
    const handler = new mod.RemoteAdmissionHandler()
    handler.password = async () => { calls++; return undefined }
    options.handler = handler
    const core = new mod.RemoteClientCore(transport, 1000, options)
    options.timeoutMs = 15
    await expect(core.connect()).rejects.toMatchObject({ code: 'RPC_TIMEOUT' })
    expect(transport.requests.map((request) => request.method)).toEqual([mod.ADMISSION_METHOD_DESCRIBE])
    expect(calls).toBe(0)
    await expect(core.rpc('business.blocked', {})).rejects.toMatchObject({ code: 'ADMISSION_PENDING' })
    expect(transport.requests).toHaveLength(1)
  })
})
