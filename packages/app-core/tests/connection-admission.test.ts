import { afterEach, describe, expect, it, vi } from 'vitest'
import { BaseTransport } from '@ds-harness-remote/webrtc'
import { createRpcError, createRpcResponse, decodeMessage, encodeMessage } from '@ds-harness-remote/protocol'
import {
  RemoteClientCore, RemoteClientError, admissionTokenStorageKey,
  type AdmissionTokenScope, type AdmissionTokenStore, type RemoteAdmissionTarget,
} from '@ds-harness-remote/client-core'
import { createAdmissionController } from '../src/services/admission'
import type { AdmissionPrompt } from '../src/types'

const PASSWORD = 'synthetic-mobile-password-1'
const REMEMBERED = 'synthetic-remember-token-0001'
const EPOCH = 'epoch-mobile-1'
const target: RemoteAdmissionTarget = {
  origin: 'https://remote.example',
  hostDeviceId: 'host-public-0001',
  hostIdentityKey: 'host-public-key-0001',
  clientDeviceId: 'client-public-0001',
  clientIdentityKey: 'client-public-key-0001',
}
const PASSWORD_ONLY = { required: true as const, password: true as const, approval: false, passwordEpoch: EPOCH }
const APPROVAL_ONLY = { required: true as const, password: false as const, approval: true as const }
const BOTH = { required: true as const, password: true as const, approval: true, passwordEpoch: EPOCH }

class LoopbackTransport extends BaseTransport {
  sent: Uint8Array[] = []
  async connect() {}
  async send(data: Uint8Array) { this.sent.push(data) }
  async close() {}
  getStats() { return { mode: 'Relay' as const, connected: true } }
  push(data: Uint8Array) { this.emit(data) }
}

interface SentRequest { id: string; method: string; params: any }
function requests(transport: LoopbackTransport): SentRequest[] {
  return transport.sent.map(data => {
    const message = decodeMessage(data)
    if (message.type !== 'rpc.request') throw new Error('Expected an RPC request')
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
async function outcome(promise: Promise<void>): Promise<{ ok: true } | { ok: false; error: unknown }> {
  return promise.then(() => ({ ok: true as const }), error => ({ ok: false as const, error }))
}
const flush = async () => { for (let turn = 0; turn < 8; turn += 1) await Promise.resolve() }

class MemoryStore implements AdmissionTokenStore {
  data = new Map<string, string>()
  events: string[] = []
  async get(key: string) { this.events.push('get'); return this.data.get(key) }
  async set(key: string, token: string) { this.events.push('set'); this.data.set(key, token) }
  async delete(key: string) { this.events.push('delete'); this.data.delete(key) }
}

function promptRecorder(options: { approvalPendingDelayMs?: number } = {}) {
  const prompts: Array<AdmissionPrompt | undefined> = []
  let current = true
  const controller = createAdmissionController({
    isCurrent: () => current,
    onChange: prompt => { prompts.push(prompt) },
    ...options,
  })
  return {
    controller, prompts,
    latest: () => prompts.at(-1),
    invalidate: () => { current = false },
  }
}

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks() })

describe('mobile connection admission controller with the shared core', () => {
  it('submits the chosen password and remember flag, then stores only the Host-issued token', async () => {
    const transport = new LoopbackTransport()
    const store = new MemoryStore()
    const recorder = promptRecorder()
    const core = new RemoteClientCore(transport, 30_000, { target, handler: recorder.controller.handler, tokenStore: store })
    recorder.controller.begin()
    expect(recorder.prompts).toEqual([{ phase: 'checking' }])
    const connecting = core.connect()
    await waitForRequests(transport, 1)
    expect(requests(transport)[0]).toMatchObject({ method: 'connection.admission.describe', params: {} })
    expect(store.events).toEqual([])
    reply(transport, 0, PASSWORD_ONLY)
    await vi.waitFor(() => { expect(recorder.latest()).toEqual({ phase: 'password', tokenRejected: false, canRemember: true }) })
    expect(store.events).toEqual(['get'])
    await flush()
    expect(requests(transport)).toHaveLength(1)

    expect(recorder.controller.submitPassword(PASSWORD, true)).toBe(true)
    expect(recorder.latest()).toEqual({ phase: 'verifying-password' })
    expect(recorder.controller.submitPassword(PASSWORD, true)).toBe(false)
    await waitForRequests(transport, 2)
    expect(requests(transport)[1]).toMatchObject({
      method: 'connection.admission.password',
      params: { password: PASSWORD, remember: true },
    })
    reply(transport, 1, { admitted: true, rememberToken: REMEMBERED })
    await expect(connecting).resolves.toBeUndefined()
    const scope: AdmissionTokenScope = { ...target, passwordEpoch: EPOCH }
    expect(store.data.get(admissionTokenStorageKey(scope))).toBe(REMEMBERED)
    expect(store.events).toEqual(['get', 'set'])
    recorder.controller.complete()
    expect(recorder.latest()).toBeUndefined()
    const business = core.rpc<{ ok: boolean }>('harness.api.call', {})
    await waitForRequests(transport, 3)
    reply(transport, 2, { ok: true })
    await expect(business).resolves.toEqual({ ok: true })
  })

  it('lets the user choose approval when both methods are enabled without reading or writing tokens', async () => {
    const transport = new LoopbackTransport()
    const store = new MemoryStore()
    const recorder = promptRecorder()
    const core = new RemoteClientCore(transport, 30_000, { target, handler: recorder.controller.handler, tokenStore: store })
    recorder.controller.begin()
    const connecting = core.connect()
    await waitForRequests(transport, 1)
    reply(transport, 0, BOTH)
    await vi.waitFor(() => { expect(recorder.latest()).toEqual({ phase: 'choose', tokenRejected: false }) })
    expect(recorder.controller.submitPassword(PASSWORD, false)).toBe(false)
    expect(recorder.controller.selectMethod('approval')).toBe(true)
    expect(recorder.latest()).toEqual({ phase: 'approval-pending' })
    await waitForRequests(transport, 2)
    expect(requests(transport)[1]).toMatchObject({ method: 'connection.admission.approval', params: {} })
    expect(store.events).toEqual(['get'])
    reply(transport, 1, { admitted: true })
    await expect(connecting).resolves.toBeUndefined()
    expect(recorder.controller.selectMethod('approval')).toBe(false)
    expect(store.events).toEqual(['get'])
    recorder.controller.complete()
  })

  it('shows pending approval for an approval-only Host and completes the legacy Host without a policy', async () => {
    const approvalTransport = new LoopbackTransport()
    const approval = promptRecorder({ approvalPendingDelayMs: 5 })
    const approvalCore = new RemoteClientCore(approvalTransport, 30_000, { target, handler: approval.controller.handler })
    approval.controller.begin()
    const approvalConnect = approvalCore.connect()
    await vi.waitFor(() => { expect(approval.latest()).toEqual({ phase: 'approval-pending' }) })
    await waitForRequests(approvalTransport, 1)
    reply(approvalTransport, 0, APPROVAL_ONLY)
    await waitForRequests(approvalTransport, 2)
    expect(requests(approvalTransport)[1]).toMatchObject({ method: 'connection.admission.approval' })
    reply(approvalTransport, 1, { admitted: true })
    await expect(approvalConnect).resolves.toBeUndefined()
    approval.controller.complete()
    expect(approval.latest()).toBeUndefined()

    const legacyTransport = new LoopbackTransport()
    const legacy = promptRecorder()
    const legacyCore = new RemoteClientCore(legacyTransport, 30_000, { target, handler: legacy.controller.handler })
    legacy.controller.begin()
    const legacyConnect = legacyCore.connect()
    await waitForRequests(legacyTransport, 1)
    rejectRpc(legacyTransport, 0, 'METHOD_NOT_FOUND')
    await expect(legacyConnect).resolves.toBeUndefined()
    legacy.controller.complete()
    expect(legacy.prompts).toEqual([{ phase: 'checking' }, undefined])
    const business = legacyCore.rpc('harness.api.call', {})
    await waitForRequests(legacyTransport, 2)
    expect(requests(legacyTransport)[1]).toMatchObject({ method: 'harness.api.call' })
    reply(legacyTransport, 1, { ok: true })
    await expect(business).resolves.toEqual({ ok: true })
  })

  it('forces remember=false and canRemember=false when secure storage is unavailable', async () => {
    const transport = new LoopbackTransport()
    const recorder = promptRecorder()
    const core = new RemoteClientCore(transport, 30_000, { target, handler: recorder.controller.handler })
    recorder.controller.begin()
    const connecting = core.connect()
    await waitForRequests(transport, 1)
    reply(transport, 0, PASSWORD_ONLY)
    await vi.waitFor(() => { expect(recorder.latest()).toEqual({ phase: 'password', tokenRejected: false, canRemember: false }) })
    expect(recorder.controller.submitPassword(PASSWORD, true)).toBe(true)
    await waitForRequests(transport, 2)
    expect(requests(transport)[1]).toMatchObject({
      method: 'connection.admission.password',
      params: { password: PASSWORD, remember: false },
    })
    reply(transport, 1, { admitted: true })
    await expect(connecting).resolves.toBeUndefined()
  })

  it('cancels pending input or approval by aborting the attempt and ignores a retired generation', async () => {
    const passwordTransport = new LoopbackTransport()
    const password = promptRecorder()
    const passwordAbort = new AbortController()
    const passwordCore = new RemoteClientCore(passwordTransport, 30_000, { target, handler: password.controller.handler })
    password.controller.begin()
    const passwordConnect = outcome(passwordCore.connect(passwordAbort.signal))
    await waitForRequests(passwordTransport, 1)
    reply(passwordTransport, 0, PASSWORD_ONLY)
    await vi.waitFor(() => { expect(password.latest()?.phase).toBe('password') })
    password.controller.cancel()
    passwordAbort.abort('user-cancelled')
    const passwordResult = await passwordConnect
    expect(passwordResult.ok).toBe(false)
    expect((passwordResult as { ok: false; error: unknown }).error).toBeInstanceOf(RemoteClientError)
    expect((passwordResult as { ok: false; error: RemoteClientError }).error.code).toBe('RPC_ABORTED')
    expect(password.latest()).toBeUndefined()
    expect(password.controller.cancelled).toBe(true)
    expect(password.controller.submitPassword(PASSWORD, false)).toBe(false)
    await flush()
    expect(requests(passwordTransport)).toHaveLength(1)

    const approvalTransport = new LoopbackTransport()
    const approval = promptRecorder()
    const approvalAbort = new AbortController()
    const approvalCore = new RemoteClientCore(approvalTransport, 30_000, { target, handler: approval.controller.handler })
    approval.controller.begin()
    const approvalConnect = outcome(approvalCore.connect(approvalAbort.signal))
    await waitForRequests(approvalTransport, 1)
    reply(approvalTransport, 0, APPROVAL_ONLY)
    await waitForRequests(approvalTransport, 2)
    approval.controller.cancel()
    approvalAbort.abort('user-cancelled')
    const approvalResult = await approvalConnect
    expect(approvalResult.ok).toBe(false)
    expect((approvalResult as { ok: false; error: RemoteClientError }).error.code).toBe('RPC_ABORTED')
    expect(approval.latest()).toBeUndefined()
    expect(requests(approvalTransport).map(request => request.method)).toEqual(['connection.admission.describe', 'connection.admission.approval'])

    const retiredTransport = new LoopbackTransport()
    const retired = promptRecorder()
    const retiredCore = new RemoteClientCore(retiredTransport, 30_000, { target, handler: retired.controller.handler })
    retired.controller.begin()
    const retiredConnect = outcome(retiredCore.connect())
    await waitForRequests(retiredTransport, 1)
    const before = retired.prompts.length
    retired.invalidate()
    retired.controller.dispose()
    expect(retired.prompts).toHaveLength(before)
    expect(retired.controller.selectMethod('password')).toBe(false)
    expect(retired.controller.submitPassword(PASSWORD, false)).toBe(false)
    reply(retiredTransport, 0, PASSWORD_ONLY)
    const retiredResult = await retiredConnect
    expect(retiredResult.ok).toBe(false)
    expect((retiredResult as { ok: false; error: RemoteClientError }).error.code).toBe('ADMISSION_FAILED')
    await flush()
    expect(requests(retiredTransport).map(request => request.method)).toEqual(['connection.admission.describe'])
  })
})
