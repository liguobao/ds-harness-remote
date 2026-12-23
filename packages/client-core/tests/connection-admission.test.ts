import { afterEach, describe, expect, it, vi } from 'vitest'
import { createRpcError, createRpcResponse, decodeMessage, encodeMessage } from '@ds-harness-remote/protocol'
import { BaseTransport } from '@ds-harness-remote/webrtc'
import {
  RemoteClientCore,
  RemoteClientError,
  admissionTokenStorageKey,
  type AdmissionAttemptMethod,
  type AdmissionChoiceContext,
  type AdmissionPasswordContext,
  type AdmissionTokenScope,
  type AdmissionTokenStore,
  type RemoteAdmissionTarget,
  type RemoteClientAdmissionOptions,
} from '../src/index.js'

const PASSWORD = 'public-dummy-password-1'
const REMEMBERED = 'public-dummy-token-0001'
const STORED = 'public-dummy-token-0002'
const OTHER_TOKEN = 'public-dummy-token-0003'
const EPOCH = 'epoch-public-1'
const NO_REMEMBER = { password: PASSWORD, remember: false } as const
const REMEMBER_PASSWORD = { password: PASSWORD, remember: true } as const

class LoopbackTransport extends BaseTransport {
  sent: Uint8Array[] = []
  connects = 0
  async connect() { this.connects += 1 }
  async send(data: Uint8Array) { this.sent.push(data) }
  async close() {}
  getStats() { return { mode: 'Relay' as const, connected: true } }
  push(data: Uint8Array) { this.emit(data) }
  drop(error?: Error) { this.emitClose(error) }
}

interface SentRequest { id: string; method: string; params: any }
function requests(transport: LoopbackTransport): SentRequest[] {
  return transport.sent.map(data => {
    const message = decodeMessage(data)
    if (message.type !== 'rpc.request') throw new Error('Expected an encrypted RPC request')
    return { id: message.id, ...(message.payload as { method: string; params: any }) }
  })
}

async function waitForRequests(transport: LoopbackTransport, count: number): Promise<void> {
  await vi.waitFor(() => { expect(requests(transport).length).toBeGreaterThanOrEqual(count) })
}

function reply(transport: LoopbackTransport, index: number, result: unknown): void {
  const request = requests(transport)[index]
  if (request === undefined) throw new Error(`Missing request ${index}`)
  transport.push(encodeMessage(createRpcResponse(request.id, result)))
}

function rejectRpc(transport: LoopbackTransport, index: number, code: string, message = 'Host refused the request'): void {
  const request = requests(transport)[index]
  if (request === undefined) throw new Error(`Missing request ${index}`)
  transport.push(encodeMessage(createRpcError(request.id, code, message)))
}

async function flush(): Promise<void> {
  for (let turn = 0; turn < 10; turn += 1) await Promise.resolve()
}

type Outcome = { ok: true } | { ok: false; error: unknown }
function observe(promise: Promise<void>): Promise<Outcome> {
  return promise.then(() => ({ ok: true as const }), error => ({ ok: false as const, error }))
}
function failure(outcome: Outcome): RemoteClientError {
  if (outcome.ok) throw new Error('Expected connection admission to fail')
  return outcome.error as RemoteClientError
}

function target(): RemoteAdmissionTarget {
  return {
    origin: 'https://remote.example',
    hostDeviceId: 'host-public-0001',
    hostIdentityKey: 'host-public-key-0001',
    clientDeviceId: 'client-public-0001',
    clientIdentityKey: 'client-public-key-0001',
  }
}

function scopeFor(value = target(), passwordEpoch = EPOCH): AdmissionTokenScope {
  return { ...value, passwordEpoch }
}

class MemoryStore implements AdmissionTokenStore {
  data = new Map<string, string>()
  events: string[] = []
  failGet = false
  failSet = false
  failDelete = false
  getCalls: Array<[string]> = []
  setCalls: Array<[string, string]> = []
  deleteCalls: Array<[string]> = []
  async get(key: string) {
    this.events.push('get')
    this.getCalls.push([key])
    if (this.failGet) throw new Error('public-dummy-store-read-failure')
    return this.data.get(key)
  }
  async set(key: string, token: string) {
    this.events.push('set')
    this.setCalls.push([key, token])
    if (this.failSet) throw new Error('public-dummy-store-write-failure')
    this.data.set(key, token)
  }
  async delete(key: string) {
    this.events.push('delete')
    this.deleteCalls.push([key])
    if (this.failDelete) throw new Error('public-dummy-store-delete-failure')
    this.data.delete(key)
  }
}

const PASSWORD_ONLY = { required: true as const, password: true as const, approval: false, passwordEpoch: EPOCH }
const APPROVAL_ONLY = { required: true as const, password: false as const, approval: true as const }
const BOTH = { required: true as const, password: true as const, approval: true, passwordEpoch: EPOCH }

function admissionOptions(overrides: Partial<RemoteClientAdmissionOptions> = {}): RemoteClientAdmissionOptions {
  return { target: target(), handler: {}, ...overrides }
}

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('RemoteClientCore connection admission', () => {
  it('keeps the old no-option sequence unchanged and sends no admission probe', async () => {
    const transport = new LoopbackTransport()
    const client = new RemoteClientCore(transport)
    await client.connect()
    expect(requests(transport)).toHaveLength(0)
    const call = client.rpc('harness.api.call', {})
    expect(requests(transport).map(request => request.method)).toEqual(['harness.api.call'])
    reply(transport, 0, { ok: true })
    await expect(call).resolves.toEqual({ ok: true })
  })

  it('treats METHOD_NOT_FOUND from an old Host as no admission policy without a handler', async () => {
    const transport = new LoopbackTransport()
    const client = new RemoteClientCore(transport, 30_000, { target: target() })
    const connecting = client.connect()
    await waitForRequests(transport, 1)
    expect(requests(transport)[0]).toMatchObject({ method: 'connection.admission.describe', params: {} })
    rejectRpc(transport, 0, 'METHOD_NOT_FOUND')
    await expect(connecting).resolves.toBeUndefined()
    const call = client.rpc('harness.api.call', {})
    expect(requests(transport).map(request => request.method)).toEqual(['connection.admission.describe', 'harness.api.call'])
    reply(transport, 1, { ok: true })
    await expect(call).resolves.toEqual({ ok: true })
  })

  it('accepts an explicit disabled policy without invoking a handler', async () => {
    const transport = new LoopbackTransport()
    const client = new RemoteClientCore(transport, 30_000, { target: target() })
    const connecting = client.connect()
    await waitForRequests(transport, 1)
    reply(transport, 0, { required: false })
    await expect(connecting).resolves.toBeUndefined()
    expect(requests(transport)).toHaveLength(1)
  })

  it('fails closed for malformed or failed describe responses and never releases business RPCs', async () => {
    const cases: Array<{ name: string; respond: (transport: LoopbackTransport) => void }> = [
      { name: 'null', respond: t => reply(t, 0, null) },
      { name: 'no enabled method', respond: t => reply(t, 0, { required: true, password: false, approval: false }) },
      { name: 'password without epoch', respond: t => reply(t, 0, { required: true, password: true, approval: false }) },
      { name: 'approval with unknown remember field', respond: t => reply(t, 0, { required: true, password: false, approval: true, rememberApproval: true }) },
      { name: 'unsupported RPC failure', respond: t => rejectRpc(t, 0, 'RATE_LIMITED', 'public-dummy-host-error') },
    ]
    for (const testCase of cases) {
      const transport = new LoopbackTransport()
      const store = new MemoryStore()
      const client = new RemoteClientCore(transport, 30_000, admissionOptions({ tokenStore: store, handler: { password: () => NO_REMEMBER } }))
      const result = observe(client.connect())
      await waitForRequests(transport, 1)
      testCase.respond(transport)
      expect(failure(await result).code, testCase.name).toBe('ADMISSION_FAILED')
      await expect(client.rpc('harness.api.call', {})).rejects.toMatchObject({ code: 'ADMISSION_FAILED' })
      expect(requests(transport), testCase.name).toHaveLength(1)
      expect(store.events, testCase.name).toEqual([])
    }
  })

  it('rejects an enabled policy clearly when no handler exists', async () => {
    const transport = new LoopbackTransport()
    const client = new RemoteClientCore(transport, 30_000, { target: target() })
    const result = observe(client.connect())
    await waitForRequests(transport, 1)
    reply(transport, 0, APPROVAL_ONLY)
    const error = failure(await result)
    expect(error).toBeInstanceOf(RemoteClientError)
    expect(error.code).toBe('ADMISSION_REQUIRED')
    expect(error.message).toMatch(/no handler/i)
    await expect(client.rpc('harness.api.call', {})).rejects.toMatchObject({ code: 'ADMISSION_REQUIRED' })
  })

  it('rejects a required password provider or a both-method selector that is missing', async () => {
    for (const setup of [
      { policy: PASSWORD_ONLY, handler: {} },
      { policy: BOTH, handler: { password: () => NO_REMEMBER } },
    ]) {
      const transport = new LoopbackTransport()
      const client = new RemoteClientCore(transport, 30_000, admissionOptions({ handler: setup.handler }))
      const result = observe(client.connect())
      await waitForRequests(transport, 1)
      reply(transport, 0, setup.policy)
      expect(failure(await result).code).toBe('ADMISSION_REQUIRED')
      expect(requests(transport)).toHaveLength(1)
    }
  })

  it('admits with password-only policy and sends only the public dummy password over RPC', async () => {
    const transport = new LoopbackTransport()
    const contexts: AdmissionPasswordContext[] = []
    const store = new MemoryStore()
    const client = new RemoteClientCore(transport, 30_000, admissionOptions({
      tokenStore: store,
      handler: { password: context => { contexts.push(context); return NO_REMEMBER } },
    }))
    const connecting = client.connect()
    await waitForRequests(transport, 1)
    reply(transport, 0, PASSWORD_ONLY)
    await waitForRequests(transport, 2)
    expect(requests(transport)[1]).toMatchObject({ method: 'connection.admission.password', params: { password: PASSWORD, remember: false } })
    expect(contexts).toHaveLength(1)
    expect(contexts[0]).toMatchObject({ passwordEpoch: EPOCH, tokenRejected: false, canRemember: true })
    reply(transport, 1, { admitted: true })
    await expect(connecting).resolves.toBeUndefined()
    expect(store.events).toEqual(['get'])
    const call = client.rpc('harness.api.call', {})
    expect(requests(transport).map(request => request.method)).toEqual([
      'connection.admission.describe', 'connection.admission.password', 'harness.api.call',
    ])
    reply(transport, 2, { ok: true })
    await expect(call).resolves.toEqual({ ok: true })
  })

  it('persists a valid rememberToken only under the password attempt captured key', async () => {
    const transport = new LoopbackTransport()
    const store = new MemoryStore()
    const options = admissionOptions({ tokenStore: store, handler: { password: () => REMEMBER_PASSWORD } })
    const key = admissionTokenStorageKey(scopeFor())
    const client = new RemoteClientCore(transport, 30_000, options)
    const connecting = client.connect()
    await waitForRequests(transport, 1)
    reply(transport, 0, PASSWORD_ONLY)
    await waitForRequests(transport, 2)
    options.target.hostIdentityKey = 'host-public-key-changed'
    reply(transport, 1, { admitted: true, rememberToken: REMEMBERED })
    await expect(connecting).resolves.toBeUndefined()
    expect(store.setCalls).toEqual([[key, REMEMBERED]])
    expect(store.data.get(key)).toBe(REMEMBERED)
    expect(store.events).toEqual(['get', 'set'])
  })

  it('forces remember=false without a store even when the platform asks to remember', async () => {
    const transport = new LoopbackTransport()
    const contexts: AdmissionPasswordContext[] = []
    const client = new RemoteClientCore(transport, 30_000, admissionOptions({
      handler: { password: context => { contexts.push(context); return REMEMBER_PASSWORD } },
    }))
    const connecting = client.connect()
    await waitForRequests(transport, 1)
    reply(transport, 0, PASSWORD_ONLY)
    await waitForRequests(transport, 2)
    expect(contexts[0]).toMatchObject({ canRemember: false })
    expect(requests(transport)[1]).toMatchObject({
      method: 'connection.admission.password',
      params: { password: PASSWORD, remember: false },
    })
    reply(transport, 1, { admitted: true })
    await expect(connecting).resolves.toBeUndefined()
    expect(requests(transport).map(request => request.method)).toEqual(['connection.admission.describe', 'connection.admission.password'])
  })

  it('rejects remember=true without a valid issued rememberToken and never saves it', async () => {
    for (const rememberToken of [undefined, null, '']) {
      const transport = new LoopbackTransport()
      const store = new MemoryStore()
      const client = new RemoteClientCore(transport, 30_000, admissionOptions({ tokenStore: store, handler: { password: () => REMEMBER_PASSWORD } }))
      const result = observe(client.connect())
      await waitForRequests(transport, 1)
      reply(transport, 0, PASSWORD_ONLY)
      await waitForRequests(transport, 2)
      expect(requests(transport)[1]).toMatchObject({ method: 'connection.admission.password', params: { remember: true } })
      const response = rememberToken === undefined ? { admitted: true } : { admitted: true, rememberToken }
      reply(transport, 1, response)
      const error = failure(await result)
      expect(error.code).toBe('ADMISSION_FAILED')
      expect(store.events).toEqual(['get'])
      expect(store.setCalls).toEqual([])
      await expect(client.rpc('harness.api.call', {})).rejects.toMatchObject({ code: 'ADMISSION_FAILED' })
    }
  })

  it.each([['without a store', false], ['with a store', true]] as const)('rejects an unexpected rememberToken when remember=false %s', async (_label, withStore) => {
    const transport = new LoopbackTransport()
    const store = new MemoryStore()
    const client = new RemoteClientCore(transport, 30_000, admissionOptions({
      ...(withStore ? { tokenStore: store } : {}),
      handler: { password: () => NO_REMEMBER },
    }))
    const result = observe(client.connect())
    await waitForRequests(transport, 1)
    reply(transport, 0, PASSWORD_ONLY)
    await waitForRequests(transport, 2)
    expect(requests(transport)[1]).toMatchObject({ method: 'connection.admission.password', params: { remember: false } })
    reply(transport, 1, { admitted: true, rememberToken: REMEMBERED })
    const error = failure(await result)
    expect(error.code).toBe('ADMISSION_FAILED')
    expect(error.message).not.toContain(REMEMBERED)
    expect(store.setCalls).toEqual([])
    if (withStore) expect(store.events).toEqual(['get'])
    await expect(client.rpc('harness.api.call', {})).rejects.toMatchObject({ code: 'ADMISSION_FAILED' })
  })

  it('rejects a malformed rememberToken instead of storing or admitting it', async () => {
    for (const bad of ['', 'short', 'contains whitespace public-dummy-token', 'x'.repeat(513)]) {
      const transport = new LoopbackTransport()
      const store = new MemoryStore()
      const client = new RemoteClientCore(transport, 30_000, admissionOptions({ tokenStore: store, handler: { password: () => REMEMBER_PASSWORD } }))
      const result = observe(client.connect())
      await waitForRequests(transport, 1)
      reply(transport, 0, PASSWORD_ONLY)
      await waitForRequests(transport, 2)
      reply(transport, 1, { admitted: true, rememberToken: bad })
      const error = failure(await result)
      expect(error.code).toBe('ADMISSION_FAILED')
      if (bad.length > 0) expect(error.message).not.toContain(bad)
      expect(store.setCalls).toEqual([])
      await expect(client.rpc('harness.api.call', {})).rejects.toMatchObject({ code: 'ADMISSION_FAILED' })
    }
  })

  it('automatically requests approval for approval-only policy and never reads or writes a remembered credential', async () => {
    const transport = new LoopbackTransport()
    const store = new MemoryStore()
    store.data.set(admissionTokenStorageKey(scopeFor()), STORED)
    const choose = vi.fn()
    const password = vi.fn()
    const client = new RemoteClientCore(transport, 30_000, admissionOptions({ tokenStore: store, handler: { choose, password } }))
    const connecting = client.connect()
    await waitForRequests(transport, 1)
    reply(transport, 0, APPROVAL_ONLY)
    await waitForRequests(transport, 2)
    expect(requests(transport)[1]).toMatchObject({ method: 'connection.admission.approval', params: {} })
    reply(transport, 1, { admitted: true })
    await expect(connecting).resolves.toBeUndefined()
    expect(choose).not.toHaveBeenCalled()
    expect(password).not.toHaveBeenCalled()
    expect(store.events).toEqual([])
    expect(store.setCalls).toEqual([])
  })

  it.each([
    ['ADMISSION_REJECTED', 'ADMISSION_REJECTED'],
    ['PERMISSION_DENIED', 'ADMISSION_FAILED'],
    ['RATE_LIMITED', 'ADMISSION_FAILED'],
    ['INTERNAL_ERROR', 'ADMISSION_FAILED'],
  ] as const)('classifies approval RPC error %s as %s and never stores a token', async (hostCode, expected) => {
    const transport = new LoopbackTransport()
    const store = new MemoryStore()
    const client = new RemoteClientCore(transport, 30_000, admissionOptions({ tokenStore: store }))
    const result = observe(client.connect())
    await waitForRequests(transport, 1)
    reply(transport, 0, APPROVAL_ONLY)
    await waitForRequests(transport, 2)
    expect(requests(transport)[1]).toMatchObject({ method: 'connection.admission.approval', params: {} })
    rejectRpc(transport, 1, hostCode, `public dummy approval detail ${PASSWORD} ${REMEMBERED}`)
    const error = failure(await result)
    expect(error.code).toBe(expected)
    expect(error.message).not.toContain(PASSWORD)
    expect(error.message).not.toContain(REMEMBERED)
    expect(String(error.cause ?? '')).toBe('')
    expect(store.events).toEqual([])
    expect(store.setCalls).toEqual([])
    expect(requests(transport).map(request => request.method)).toEqual(['connection.admission.describe', 'connection.admission.approval'])
    await expect(client.rpc('harness.api.call', {})).rejects.toMatchObject({ code: expected })
  })

  it.each(['password', 'approval'] as const)('lets the platform callback choose %s when both methods are offered', async (selected: AdmissionAttemptMethod) => {
    const transport = new LoopbackTransport()
    const contexts: AdmissionChoiceContext[] = []
    const choose = vi.fn((context: AdmissionChoiceContext): AdmissionAttemptMethod => { contexts.push(context); return selected })
    const password = vi.fn(() => NO_REMEMBER)
    const client = new RemoteClientCore(transport, 30_000, admissionOptions({ handler: { choose, password } }))
    const connecting = client.connect()
    await waitForRequests(transport, 1)
    reply(transport, 0, BOTH)
    await waitForRequests(transport, 2)
    expect(requests(transport)[1]).toMatchObject({
      method: selected === 'password' ? 'connection.admission.password' : 'connection.admission.approval',
      params: selected === 'password' ? { password: PASSWORD, remember: false } : {},
    })
    expect(choose).toHaveBeenCalledOnce()
    expect(contexts[0]).toMatchObject({ password: true, approval: true, passwordEpoch: EPOCH, tokenRejected: false })
    expect(contexts[0]!.signal).toBeInstanceOf(AbortSignal)
    expect(password).toHaveBeenCalledTimes(selected === 'password' ? 1 : 0)
    if (selected === 'password') expect(password).toHaveBeenCalledWith(expect.objectContaining({ canRemember: false }))
    reply(transport, 1, { admitted: true })
    await expect(connecting).resolves.toBeUndefined()
  })

  it('fails closed on an invalid or throwing both-method selector without leaking its error', async () => {
    for (const choose of [(async () => 'sms') as any, async () => { throw new Error(`public-dummy-selector ${PASSWORD}`) }]) {
      const transport = new LoopbackTransport()
      const client = new RemoteClientCore(transport, 30_000, admissionOptions({ handler: { choose, password: () => NO_REMEMBER } }))
      const result = observe(client.connect())
      await waitForRequests(transport, 1)
      reply(transport, 0, BOTH)
      const error = failure(await result)
      expect(error.code).toBe('ADMISSION_FAILED')
      expect(error.message).not.toContain(PASSWORD)
      expect(String(error.cause ?? '')).not.toContain(PASSWORD)
      expect(requests(transport)).toHaveLength(1)
    }
    const transport = new LoopbackTransport()
    const client = new RemoteClientCore(transport, 30_000, admissionOptions({ handler: { choose: () => 'password' } }))
    const result = observe(client.connect())
    await waitForRequests(transport, 1)
    reply(transport, 0, BOTH)
    expect(failure(await result).code).toBe('ADMISSION_REQUIRED')
    expect(requests(transport)).toHaveLength(1)
  })

  it('maps an explicit ADMISSION_REJECTED password denial to a generic rejection with no secret in the error or cause', async () => {
    const transport = new LoopbackTransport()
    const store = new MemoryStore()
    const client = new RemoteClientCore(transport, 30_000, admissionOptions({ tokenStore: store, handler: { password: () => REMEMBER_PASSWORD } }))
    const result = observe(client.connect())
    await waitForRequests(transport, 1)
    reply(transport, 0, PASSWORD_ONLY)
    await waitForRequests(transport, 2)
    rejectRpc(transport, 1, 'ADMISSION_REJECTED', `Wrong password ${PASSWORD}; token ${REMEMBERED}; stored ${STORED}`)
    const error = failure(await result)
    expect(error.code).toBe('ADMISSION_REJECTED')
    expect(error.message).not.toContain(PASSWORD)
    expect(error.message).not.toContain(REMEMBERED)
    expect(error.message).not.toContain(STORED)
    expect(String(error.cause ?? '')).toBe('')
    expect(store.events).toEqual(['get'])
    expect(requests(transport).map(request => request.method)).toEqual(['connection.admission.describe', 'connection.admission.password'])
  })

  it.each(['AUTH_INVALID', 'RATE_LIMITED', 'INTERNAL_ERROR'])('distinguishes non-explicit password failure %s from an admission denial', async (code) => {
    const transport = new LoopbackTransport()
    const store = new MemoryStore()
    const client = new RemoteClientCore(transport, 30_000, admissionOptions({ tokenStore: store, handler: { password: () => REMEMBER_PASSWORD } }))
    const result = observe(client.connect())
    await waitForRequests(transport, 1)
    reply(transport, 0, PASSWORD_ONLY)
    await waitForRequests(transport, 2)
    rejectRpc(transport, 1, code, `public dummy password ${PASSWORD}; token ${REMEMBERED}`)
    const error = failure(await result)
    expect(error.code).toBe('ADMISSION_FAILED')
    expect(error.message).not.toContain(PASSWORD)
    expect(error.message).not.toContain(REMEMBERED)
    expect(String(error.cause ?? '')).toBe('')
    expect(store.events).toEqual(['get'])
    expect(store.setCalls).toEqual([])
    expect(requests(transport).map(request => request.method)).toEqual(['connection.admission.describe', 'connection.admission.password'])
  })

  it('preserves RPC_TIMEOUT on a pending password and does not store or retry', async () => {
    vi.useFakeTimers()
    const transport = new LoopbackTransport()
    const store = new MemoryStore()
    const password = vi.fn(() => REMEMBER_PASSWORD)
    const client = new RemoteClientCore(transport, 1_000, admissionOptions({ tokenStore: store, handler: { password } }))
    const result = observe(client.connect())
    await flush()
    reply(transport, 0, PASSWORD_ONLY)
    await vi.advanceTimersByTimeAsync(0)
    expect(requests(transport).map(request => request.method)).toEqual(['connection.admission.describe', 'connection.admission.password'])
    await vi.advanceTimersByTimeAsync(1_000)
    expect(failure(await result).code).toBe('RPC_TIMEOUT')
    reply(transport, 1, { admitted: true, rememberToken: REMEMBERED })
    await flush()
    expect(password).toHaveBeenCalledOnce()
    expect(store.events).toEqual(['get'])
    expect(store.setCalls).toEqual([])
    expect(requests(transport)).toHaveLength(2)
  })

  it('fails closed without sending an invalid or cancelled platform password choice', async () => {
    const invalidChoices: unknown[] = [
      undefined, PASSWORD, { password: PASSWORD }, { password: '', remember: false },
      { password: PASSWORD, remember: 'yes' }, { password: 42, remember: false },
    ]
    for (const supplied of invalidChoices) {
      const transport = new LoopbackTransport()
      const client = new RemoteClientCore(transport, 30_000, admissionOptions({ handler: { password: () => supplied as any } }))
      const result = observe(client.connect())
      await waitForRequests(transport, 1)
      reply(transport, 0, PASSWORD_ONLY)
      const error = failure(await result)
      expect(error.code).toBe('ADMISSION_FAILED')
      expect(error.message).not.toContain(PASSWORD)
      await flush()
      expect(requests(transport)).toHaveLength(1)
    }
  })

  it('tries a stored token silently first and skips every interactive handler on success', async () => {
    const transport = new LoopbackTransport()
    const store = new MemoryStore()
    const key = admissionTokenStorageKey(scopeFor())
    store.data.set(key, STORED)
    const choose = vi.fn()
    const password = vi.fn()
    const client = new RemoteClientCore(transport, 30_000, admissionOptions({ tokenStore: store, handler: { choose, password } }))
    const connecting = client.connect()
    await waitForRequests(transport, 1)
    reply(transport, 0, BOTH)
    await waitForRequests(transport, 2)
    expect(requests(transport)[1]).toMatchObject({ method: 'connection.admission.token', params: { token: STORED } })
    reply(transport, 1, { admitted: true })
    await expect(connecting).resolves.toBeUndefined()
    expect(choose).not.toHaveBeenCalled()
    expect(password).not.toHaveBeenCalled()
    expect(store.events).toEqual(['get'])
    expect(store.data.get(key)).toBe(STORED)
  })

  it('admits a valid silent token with no handler at all', async () => {
    const transport = new LoopbackTransport()
    const store = new MemoryStore()
    const key = admissionTokenStorageKey(scopeFor())
    store.data.set(key, STORED)
    const client = new RemoteClientCore(transport, 30_000, { target: target(), tokenStore: store })
    const connecting = client.connect()
    await waitForRequests(transport, 1)
    reply(transport, 0, BOTH)
    await waitForRequests(transport, 2)
    expect(requests(transport)[1]).toMatchObject({ method: 'connection.admission.token', params: { token: STORED } })
    reply(transport, 1, { admitted: true })
    await expect(connecting).resolves.toBeUndefined()
    expect(store.events).toEqual(['get'])
    expect(store.data.get(key)).toBe(STORED)
    const call = client.rpc('harness.api.call', {})
    expect(requests(transport).map(request => request.method)).toEqual([
      'connection.admission.describe', 'connection.admission.token', 'harness.api.call',
    ])
    reply(transport, 2, { ok: true })
    await expect(call).resolves.toEqual({ ok: true })
  })

  it('requires a handler only after an explicitly rejected token has been deleted', async () => {
    const transport = new LoopbackTransport()
    const store = new MemoryStore()
    const key = admissionTokenStorageKey(scopeFor())
    store.data.set(key, STORED)
    const client = new RemoteClientCore(transport, 30_000, { target: target(), tokenStore: store })
    const result = observe(client.connect())
    await waitForRequests(transport, 1)
    reply(transport, 0, BOTH)
    await waitForRequests(transport, 2)
    rejectRpc(transport, 1, 'ADMISSION_REJECTED')
    expect(failure(await result).code).toBe('ADMISSION_REQUIRED')
    expect(store.events).toEqual(['get', 'delete'])
    expect(store.data.has(key)).toBe(false)
    expect(requests(transport).map(request => request.method)).toEqual(['connection.admission.describe', 'connection.admission.token'])
  })

  it('deletes a rejected token before selecting approval and never exposes the Host error', async () => {
    const transport = new LoopbackTransport()
    const store = new MemoryStore()
    const key = admissionTokenStorageKey(scopeFor())
    store.data.set(key, STORED)
    const contexts: AdmissionChoiceContext[] = []
    const choose = vi.fn((context: AdmissionChoiceContext): AdmissionAttemptMethod => { contexts.push(context); return 'approval' })
    const password = vi.fn(() => NO_REMEMBER)
    const client = new RemoteClientCore(transport, 30_000, admissionOptions({ tokenStore: store, handler: { choose, password } }))
    const result = observe(client.connect())
    await waitForRequests(transport, 1)
    reply(transport, 0, BOTH)
    await waitForRequests(transport, 2)
    rejectRpc(transport, 1, 'ADMISSION_REJECTED', `Token ${STORED} is wrong for ${PASSWORD}; secret detail ${REMEMBERED}`)
    await waitForRequests(transport, 3)
    expect(requests(transport)[2]).toMatchObject({ method: 'connection.admission.approval', params: {} })
    expect(store.data.has(key)).toBe(false)
    expect(store.events).toEqual(['get', 'delete'])
    expect(choose).toHaveBeenCalledOnce()
    expect(contexts[0]).toMatchObject({ tokenRejected: true, password: true, approval: true })
    expect(password).not.toHaveBeenCalled()
    reply(transport, 2, { admitted: true })
    await expect(result).resolves.toEqual({ ok: true })
    expect(store.setCalls).toEqual([])
  })

  it('falls back from a rejected token to a password and stores the newly issued token', async () => {
    const transport = new LoopbackTransport()
    const store = new MemoryStore()
    const key = admissionTokenStorageKey(scopeFor())
    store.data.set(key, STORED)
    const password = vi.fn((_context: AdmissionPasswordContext) => REMEMBER_PASSWORD)
    const choose = vi.fn((): AdmissionAttemptMethod => 'password')
    const client = new RemoteClientCore(transport, 30_000, admissionOptions({ tokenStore: store, handler: { choose, password } }))
    const connecting = client.connect()
    await waitForRequests(transport, 1)
    reply(transport, 0, BOTH)
    await waitForRequests(transport, 2)
    rejectRpc(transport, 1, 'ADMISSION_REJECTED', `Expired public dummy ${STORED}`)
    await waitForRequests(transport, 3)
    expect(store.events).toEqual(['get', 'delete'])
    expect(store.data.has(key)).toBe(false)
    expect(requests(transport)[2]).toMatchObject({ method: 'connection.admission.password', params: { password: PASSWORD, remember: true } })
    expect(password).toHaveBeenCalledWith(expect.objectContaining({ tokenRejected: true, passwordEpoch: EPOCH, canRemember: true }))
    expect(choose).toHaveBeenCalledWith(expect.objectContaining({ tokenRejected: true }))
    reply(transport, 2, { admitted: true, rememberToken: OTHER_TOKEN })
    await expect(connecting).resolves.toBeUndefined()
    expect(store.events).toEqual(['get', 'delete', 'set'])
    expect(store.setCalls).toEqual([[key, OTHER_TOKEN]])
    expect(store.data.get(key)).toBe(OTHER_TOKEN)
  })

  it.each(['AUTH_INVALID', 'TOKEN_EXPIRED', 'RATE_LIMITED', 'INTERNAL_ERROR', 'ADMISSION_FAILED'])('preserves the token on non-explicit token RPC failure %s and does not fall back', async (code) => {
    const transport = new LoopbackTransport()
    const store = new MemoryStore()
    const key = admissionTokenStorageKey(scopeFor())
    store.data.set(key, STORED)
    const choose = vi.fn()
    const password = vi.fn(() => NO_REMEMBER)
    const client = new RemoteClientCore(transport, 30_000, admissionOptions({ tokenStore: store, handler: { choose, password } }))
    const result = observe(client.connect())
    await waitForRequests(transport, 1)
    reply(transport, 0, BOTH)
    await waitForRequests(transport, 2)
    rejectRpc(transport, 1, code, `public dummy secrets ${PASSWORD} ${STORED} ${REMEMBERED}`)
    const error = failure(await result)
    expect(error.code).toBe('ADMISSION_FAILED')
    expect(error.message).not.toContain(PASSWORD)
    expect(error.message).not.toContain(STORED)
    expect(error.message).not.toContain(REMEMBERED)
    expect(String(error.cause ?? '')).toBe('')
    expect(store.events).toEqual(['get'])
    expect(store.deleteCalls).toEqual([])
    expect(store.data.get(key)).toBe(STORED)
    expect(choose).not.toHaveBeenCalled()
    expect(password).not.toHaveBeenCalled()
    expect(requests(transport).map(request => request.method)).toEqual(['connection.admission.describe', 'connection.admission.token'])
    reply(transport, 1, { admitted: true })
    await flush()
    expect(store.data.get(key)).toBe(STORED)
    await expect(client.rpc('harness.api.call', {})).rejects.toMatchObject({ code: 'ADMISSION_FAILED' })
  })

  it.each([{}, null, { admitted: false }, { admitted: true, extra: true }, { admitted: 'true' }])('preserves the token on malformed token success %j and fails closed', async (response) => {
    const transport = new LoopbackTransport()
    const store = new MemoryStore()
    const key = admissionTokenStorageKey(scopeFor())
    store.data.set(key, STORED)
    const choose = vi.fn()
    const password = vi.fn(() => NO_REMEMBER)
    const client = new RemoteClientCore(transport, 30_000, admissionOptions({ tokenStore: store, handler: { choose, password } }))
    const result = observe(client.connect())
    await waitForRequests(transport, 1)
    reply(transport, 0, BOTH)
    await waitForRequests(transport, 2)
    reply(transport, 1, response)
    expect(failure(await result).code).toBe('ADMISSION_FAILED')
    expect(store.events).toEqual(['get'])
    expect(store.deleteCalls).toEqual([])
    expect(store.setCalls).toEqual([])
    expect(store.data.get(key)).toBe(STORED)
    expect(choose).not.toHaveBeenCalled()
    expect(password).not.toHaveBeenCalled()
    expect(requests(transport).map(request => request.method)).toEqual(['connection.admission.describe', 'connection.admission.token'])
  })

  it('treats an unusable or failing token store as no remembered token and still allows password', async () => {
    const transport = new LoopbackTransport()
    const store = new MemoryStore()
    store.failGet = true
    store.failSet = true
    const client = new RemoteClientCore(transport, 30_000, admissionOptions({ tokenStore: store, handler: { password: () => REMEMBER_PASSWORD } }))
    const connecting = client.connect()
    await waitForRequests(transport, 1)
    reply(transport, 0, PASSWORD_ONLY)
    await waitForRequests(transport, 2)
    reply(transport, 1, { admitted: true, rememberToken: REMEMBERED })
    await expect(connecting).resolves.toBeUndefined()
    expect(requests(transport).map(request => request.method)).toEqual(['connection.admission.describe', 'connection.admission.password'])
    expect(store.events).toEqual(['get', 'set'])
  })

  it('continues to fallback authentication when deleting a rejected token fails', async () => {
    const transport = new LoopbackTransport()
    const store = new MemoryStore()
    store.data.set(admissionTokenStorageKey(scopeFor()), STORED)
    store.failDelete = true
    const client = new RemoteClientCore(transport, 30_000, admissionOptions({ tokenStore: store, handler: { choose: () => 'approval' } }))
    const connecting = client.connect()
    await waitForRequests(transport, 1)
    reply(transport, 0, BOTH)
    await waitForRequests(transport, 2)
    rejectRpc(transport, 1, 'ADMISSION_REJECTED')
    await waitForRequests(transport, 3)
    expect(requests(transport)[2]!.method).toBe('connection.admission.approval')
    expect(store.events).toEqual(['get', 'delete'])
    reply(transport, 2, { admitted: true })
    await expect(connecting).resolves.toBeUndefined()
  })

  it.each([
    ['token', { admitted: true, rememberToken: REMEMBERED }],
    ['approval', { admitted: true, rememberToken: REMEMBERED }],
  ] as const)('rejects an out-of-contract rememberToken in a %s success response', async (owner, response) => {
    const transport = new LoopbackTransport()
    const store = new MemoryStore()
    if (owner === 'token') store.data.set(admissionTokenStorageKey(scopeFor()), STORED)
    const client = new RemoteClientCore(transport, 30_000, admissionOptions({
      tokenStore: store,
      handler: owner === 'approval' ? {} : { password: () => NO_REMEMBER },
    }))
    const result = observe(client.connect())
    await waitForRequests(transport, 1)
    reply(transport, 0, owner === 'token' ? PASSWORD_ONLY : APPROVAL_ONLY)
    await waitForRequests(transport, 2)
    expect(requests(transport)[1]!.method).toBe(owner === 'token' ? 'connection.admission.token' : 'connection.admission.approval')
    reply(transport, 1, response)
    const error = failure(await result)
    expect(error.code).toBe('ADMISSION_FAILED')
    expect(error.message).not.toContain(REMEMBERED)
    expect(store.setCalls).toEqual([])
    expect(store.events.includes('set')).toBe(false)
    if (owner === 'token') {
      expect(store.events).toEqual(['get'])
      expect(store.deleteCalls).toEqual([])
      expect(store.data.get(admissionTokenStorageKey(scopeFor()))).toBe(STORED)
    } else {
      expect(store.events).toEqual([])
    }
  })

  it('rejects business RPCs immediately before and throughout admission without buffering them', async () => {
    const transport = new LoopbackTransport()
    const client = new RemoteClientCore(transport, 30_000, admissionOptions({ handler: { password: () => NO_REMEMBER } }))
    await expect(client.rpc('harness.api.call', { early: true })).rejects.toMatchObject({ code: 'ADMISSION_PENDING' })
    expect(transport.sent).toEqual([])
    const connecting = client.connect()
    await waitForRequests(transport, 1)
    await expect(client.rpc('harness.api.call', { duringDescribe: true })).rejects.toMatchObject({ code: 'ADMISSION_PENDING' })
    expect(requests(transport).map(request => request.method)).toEqual(['connection.admission.describe'])
    reply(transport, 0, PASSWORD_ONLY)
    await waitForRequests(transport, 2)
    await expect(client.rpc('harness.api.call', { duringPassword: true })).rejects.toMatchObject({ code: 'ADMISSION_PENDING' })
    expect(requests(transport).map(request => request.method)).toEqual(['connection.admission.describe', 'connection.admission.password'])
    reply(transport, 1, { admitted: true })
    await expect(connecting).resolves.toBeUndefined()
    const business = client.rpc('harness.api.call', { after: true })
    expect(requests(transport).map(request => request.method)).toEqual([
      'connection.admission.describe', 'connection.admission.password', 'harness.api.call',
    ])
    reply(transport, 2, { ok: true })
    await expect(business).resolves.toEqual({ ok: true })
  })

  it('applies one canonical origin and isolates the key on every identity dimension including both public keys and epoch', () => {
    const base = admissionTokenStorageKey(scopeFor())
    expect(admissionTokenStorageKey(scopeFor({ ...target(), origin: 'HTTPS://REMOTE.EXAMPLE:443/' }))).toBe(base)
    const variants = [
      scopeFor({ ...target(), origin: 'https://other.example' }),
      scopeFor({ ...target(), hostDeviceId: 'host-public-0002' }),
      scopeFor({ ...target(), clientDeviceId: 'client-public-0002' }),
      scopeFor({ ...target(), hostIdentityKey: 'host-public-key-0002' }),
      scopeFor({ ...target(), clientIdentityKey: 'client-public-key-0002' }),
      scopeFor(target(), 'epoch-public-2'),
    ]
    const keys = [base, ...variants.map(scope => admissionTokenStorageKey(scope))]
    expect(new Set(keys).size).toBe(7)
    expect(base).not.toContain(STORED)
    for (const invalid of [
      scopeFor({ ...target(), origin: 'ftp://remote.example' }),
      scopeFor({ ...target(), origin: 'https://remote.example/path' }),
      scopeFor({ ...target(), hostDeviceId: '' }),
      scopeFor({ ...target(), clientIdentityKey: 'contains space' }),
      scopeFor(target(), 'epoch with space'),
    ]) expect(() => admissionTokenStorageKey(invalid)).toThrow(TypeError)
  })

  it('never reuses a token issued for another host identity and saves only the new scoped token', async () => {
    const transport = new LoopbackTransport()
    const store = new MemoryStore()
    const oldKey = admissionTokenStorageKey(scopeFor())
    store.data.set(oldKey, STORED)
    const changed = { ...target(), hostIdentityKey: 'host-public-key-0002' }
    const client = new RemoteClientCore(transport, 30_000, admissionOptions({ target: changed, tokenStore: store, handler: { password: () => REMEMBER_PASSWORD } }))
    const connecting = client.connect()
    await waitForRequests(transport, 1)
    reply(transport, 0, PASSWORD_ONLY)
    await waitForRequests(transport, 2)
    expect(requests(transport)[1]).toMatchObject({ method: 'connection.admission.password', params: { password: PASSWORD, remember: true } })
    reply(transport, 1, { admitted: true, rememberToken: REMEMBERED })
    await expect(connecting).resolves.toBeUndefined()
    const newKey = admissionTokenStorageKey(scopeFor(changed))
    expect(newKey).not.toBe(oldKey)
    expect(store.data.get(oldKey)).toBe(STORED)
    expect(store.data.get(newKey)).toBe(REMEMBERED)
    expect(store.setCalls).toEqual([[newKey, REMEMBERED]])
  })

  it('loads a token using canonicalized target origin but fails before prompting on an invalid scope origin', async () => {
    const transport = new LoopbackTransport()
    const store = new MemoryStore()
    store.data.set(admissionTokenStorageKey(scopeFor()), STORED)
    const choose = vi.fn()
    const password = vi.fn(() => NO_REMEMBER)
    const canonicalTarget = { ...target(), origin: 'HTTPS://REMOTE.EXAMPLE:443/' }
    const client = new RemoteClientCore(transport, 30_000, admissionOptions({ target: canonicalTarget, tokenStore: store, handler: { choose, password } }))
    const connecting = client.connect()
    await waitForRequests(transport, 1)
    reply(transport, 0, PASSWORD_ONLY)
    await waitForRequests(transport, 2)
    expect(requests(transport)[1]).toMatchObject({ method: 'connection.admission.token', params: { token: STORED } })
    reply(transport, 1, { admitted: true })
    await expect(connecting).resolves.toBeUndefined()
    expect(choose).not.toHaveBeenCalled()
    expect(password).not.toHaveBeenCalled()

    const invalidTransport = new LoopbackTransport()
    const invalidStore = new MemoryStore()
    const provider = vi.fn(() => PASSWORD)
    const invalid = new RemoteClientCore(invalidTransport, 30_000, admissionOptions({
      target: { ...target(), origin: 'https://remote.example/not-an-origin' }, tokenStore: invalidStore, handler: { password: provider },
    }))
    const result = observe(invalid.connect())
    await waitForRequests(invalidTransport, 1)
    reply(invalidTransport, 0, PASSWORD_ONLY)
    expect(failure(await result).code).toBe('ADMISSION_FAILED')
    expect(provider).not.toHaveBeenCalled()
    expect(invalidStore.events).toEqual([])
    expect(requests(invalidTransport)).toHaveLength(1)
  })

  it('times out describe and ignores a late success or duplicate response', async () => {
    vi.useFakeTimers()
    const transport = new LoopbackTransport()
    const store = new MemoryStore()
    const client = new RemoteClientCore(transport, 1_000, admissionOptions({ tokenStore: store, handler: { password: () => NO_REMEMBER } }))
    const result = observe(client.connect())
    await flush()
    expect(requests(transport)).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(failure(await result).code).toBe('RPC_TIMEOUT')
    reply(transport, 0, PASSWORD_ONLY)
    transport.push(encodeMessage(createRpcResponse(requests(transport)[0]!.id, PASSWORD_ONLY)))
    await flush()
    expect(requests(transport)).toHaveLength(1)
    expect(store.events).toEqual([])
    await expect(client.rpc('harness.api.call', {})).rejects.toMatchObject({ code: 'RPC_TIMEOUT' })
  })

  it('preserves a timed-out token as unproven rather than rejected and never prompts or buffers business', async () => {
    vi.useFakeTimers()
    const transport = new LoopbackTransport()
    const store = new MemoryStore()
    const key = admissionTokenStorageKey(scopeFor())
    store.data.set(key, STORED)
    const password = vi.fn(() => NO_REMEMBER)
    const choose = vi.fn()
    const client = new RemoteClientCore(transport, 1_000, admissionOptions({ tokenStore: store, handler: { choose, password } }))
    const result = observe(client.connect())
    await flush()
    reply(transport, 0, BOTH)
    await flush()
    expect(requests(transport).map(request => request.method)).toEqual(['connection.admission.describe', 'connection.admission.token'])
    await vi.advanceTimersByTimeAsync(1_000)
    await flush()
    expect(failure(await result).code).toBe('RPC_TIMEOUT')
    expect(store.events).toEqual(['get'])
    expect(store.data.get(key)).toBe(STORED)
    expect(choose).not.toHaveBeenCalled()
    expect(password).not.toHaveBeenCalled()
    expect(requests(transport).map(request => request.method)).toEqual(['connection.admission.describe', 'connection.admission.token'])
    reply(transport, 1, { admitted: true })
    await flush()
    expect(store.data.get(key)).toBe(STORED)
    expect(store.deleteCalls).toEqual([])
    await expect(client.rpc('harness.api.call', {})).rejects.toMatchObject({ code: 'RPC_TIMEOUT' })
  })

  it('times out a pending approval without retrying it or issuing remembered credentials', async () => {
    vi.useFakeTimers()
    const transport = new LoopbackTransport()
    const store = new MemoryStore()
    const client = new RemoteClientCore(transport, 1_000, admissionOptions({ tokenStore: store }))
    const result = observe(client.connect())
    await flush()
    reply(transport, 0, APPROVAL_ONLY)
    await flush()
    expect(requests(transport).map(request => request.method)).toEqual(['connection.admission.describe', 'connection.admission.approval'])
    await vi.advanceTimersByTimeAsync(1_000)
    expect(failure(await result).code).toBe('RPC_TIMEOUT')
    reply(transport, 1, { admitted: true })
    await flush()
    expect(requests(transport)).toHaveLength(2)
    expect(store.events).toEqual([])
  })

  it('rejects a pre-aborted connect before dialing or sending any admission RPC', async () => {
    const transport = new LoopbackTransport()
    const handler = vi.fn()
    const controller = new AbortController()
    controller.abort(new Error('public-dummy-cancel'))
    const client = new RemoteClientCore(transport, 30_000, admissionOptions({ handler: { password: handler } }))
    const result = observe(client.connect(controller.signal))
    expect(failure(await result).code).toBe('RPC_ABORTED')
    expect(transport.connects).toBe(0)
    expect(transport.sent).toEqual([])
    expect(handler).not.toHaveBeenCalled()
    await expect(client.rpc('harness.api.call', {})).rejects.toMatchObject({ code: 'RPC_ABORTED' })
  })

  it('aborts an in-flight password RPC, ignores late success and rejects buffered-free business', async () => {
    const transport = new LoopbackTransport()
    const store = new MemoryStore()
    const controller = new AbortController()
    const client = new RemoteClientCore(transport, 30_000, admissionOptions({ tokenStore: store, handler: { password: () => NO_REMEMBER } }))
    const result = observe(client.connect(controller.signal))
    await waitForRequests(transport, 1)
    reply(transport, 0, PASSWORD_ONLY)
    await waitForRequests(transport, 2)
    controller.abort(new Error('public-dummy-user-cancel'))
    expect(failure(await result).code).toBe('RPC_ABORTED')
    reply(transport, 1, { admitted: true, rememberToken: REMEMBERED })
    await flush()
    expect(store.setCalls).toEqual([])
    expect(store.events).toEqual(['get'])
    expect(requests(transport)).toHaveLength(2)
    await expect(client.rpc('harness.api.call', {})).rejects.toMatchObject({ code: 'RPC_ABORTED' })
  })

  it('retains a token whose in-flight attempt is aborted and never prompts or accepts its late success', async () => {
    const transport = new LoopbackTransport()
    const store = new MemoryStore()
    const key = admissionTokenStorageKey(scopeFor())
    store.data.set(key, STORED)
    const controller = new AbortController()
    const password = vi.fn(() => NO_REMEMBER)
    const choose = vi.fn()
    const client = new RemoteClientCore(transport, 30_000, admissionOptions({ tokenStore: store, handler: { password, choose } }))
    const result = observe(client.connect(controller.signal))
    await waitForRequests(transport, 1)
    reply(transport, 0, BOTH)
    await waitForRequests(transport, 2)
    expect(requests(transport)[1]!.method).toBe('connection.admission.token')
    controller.abort(new Error('public-dummy-token-cancel'))
    expect(failure(await result).code).toBe('RPC_ABORTED')
    reply(transport, 1, { admitted: true })
    await flush()
    expect(store.events).toEqual(['get'])
    expect(store.data.get(key)).toBe(STORED)
    expect(store.deleteCalls).toEqual([])
    expect(choose).not.toHaveBeenCalled()
    expect(password).not.toHaveBeenCalled()
    expect(requests(transport)).toHaveLength(2)
  })

  it('aborts while the platform password provider is pending and never sends its late secret', async () => {
    const transport = new LoopbackTransport()
    const controller = new AbortController()
    let release!: (choice: { password: string; remember: boolean }) => void
    const password = vi.fn(() => new Promise<{ password: string; remember: boolean }>(resolve => { release = resolve }))
    const client = new RemoteClientCore(transport, 30_000, admissionOptions({ handler: { password } }))
    const result = observe(client.connect(controller.signal))
    await waitForRequests(transport, 1)
    reply(transport, 0, PASSWORD_ONLY)
    await vi.waitFor(() => { expect(password).toHaveBeenCalledOnce() })
    controller.abort()
    expect(failure(await result).code).toBe('RPC_ABORTED')
    release(NO_REMEMBER)
    await flush()
    expect(requests(transport)).toHaveLength(1)
  })

  it('preserves transport termination during token admission, retains the token and never falls back', async () => {
    const transport = new LoopbackTransport()
    const store = new MemoryStore()
    const key = admissionTokenStorageKey(scopeFor())
    store.data.set(key, STORED)
    const choose = vi.fn()
    const password = vi.fn()
    const client = new RemoteClientCore(transport, 30_000, admissionOptions({ tokenStore: store, handler: { choose, password } }))
    const result = observe(client.connect())
    await waitForRequests(transport, 1)
    reply(transport, 0, BOTH)
    await waitForRequests(transport, 2)
    transport.drop(new Error('public-dummy-link-lost'))
    expect(failure(await result).code).toBe('TRANSPORT_CLOSED')
    expect(store.events).toEqual(['get'])
    expect(store.data.get(key)).toBe(STORED)
    expect(store.deleteCalls).toEqual([])
    expect(choose).not.toHaveBeenCalled()
    expect(password).not.toHaveBeenCalled()
    expect(requests(transport)).toHaveLength(2)
  })

  it('persists exactly once even when the Host duplicates a password success response', async () => {
    const transport = new LoopbackTransport()
    const store = new MemoryStore()
    const key = admissionTokenStorageKey(scopeFor())
    const client = new RemoteClientCore(transport, 30_000, admissionOptions({ tokenStore: store, handler: { password: () => REMEMBER_PASSWORD } }))
    const connecting = client.connect()
    await waitForRequests(transport, 1)
    reply(transport, 0, PASSWORD_ONLY)
    await waitForRequests(transport, 2)
    const requestId = requests(transport)[1]!.id
    const first = encodeMessage(createRpcResponse(requestId, { admitted: true, rememberToken: REMEMBERED }))
    transport.push(first)
    transport.push(first)
    transport.push(encodeMessage(createRpcError(requestId, 'AUTH_INVALID', 'duplicate late error')))
    transport.push(encodeMessage(createRpcResponse(requestId, { admitted: true, rememberToken: OTHER_TOKEN })))
    await expect(connecting).resolves.toBeUndefined()
    await flush()
    expect(store.setCalls).toEqual([[key, REMEMBERED]])
    expect(store.data.get(key)).toBe(REMEMBERED)
    expect(requests(transport)).toHaveLength(2)
  })

  it('collapses concurrent connect calls into one describe and one admission attempt', async () => {
    const transport = new LoopbackTransport()
    const client = new RemoteClientCore(transport, 30_000, admissionOptions({ handler: { password: () => NO_REMEMBER } }))
    const first = observe(client.connect())
    const second = observe(client.connect())
    await waitForRequests(transport, 1)
    expect(transport.connects).toBe(1)
    expect(requests(transport)).toHaveLength(1)
    reply(transport, 0, PASSWORD_ONLY)
    await waitForRequests(transport, 2)
    reply(transport, 1, { admitted: true })
    await expect(Promise.all([first, second])).resolves.toEqual([{ ok: true }, { ok: true }])
    expect(requests(transport).map(request => request.method)).toEqual(['connection.admission.describe', 'connection.admission.password'])
  })
})
