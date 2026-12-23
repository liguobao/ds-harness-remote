import { mkdtemp, rmdir, unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRpcRequest } from '@ds-harness-remote/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ControlResult } from '../src/control-result.js'
import type { HostAuthorizationControl, HostConnectionHandle } from '../src/client-runtime.js'
import { resolveConfig, type Config } from '../src/config.js'
import { CONTROL_RPC_PREFIX } from '../src/control-route.js'
import { PluginControlRuntime, type PluginSettingsBinding } from '../src/control-runtime.js'
import { ConnectionAdmissionManager } from '../src/host-admission.js'

const directories: string[] = []
afterEach(async () => {
  for (const directory of directories.splice(0)) {
    await unlink(join(directory, 'host-admission.json')).catch(() => undefined)
    await rmdir(directory).catch(() => undefined)
  }
})

async function directory(): Promise<string> {
  const value = await mkdtemp(join(tmpdir(), 'dsh-admission-control-'))
  directories.push(value)
  return value
}
async function manager(): Promise<ConnectionAdmissionManager> {
  return new ConnectionAdmissionManager(await directory(), { clientBackoffBaseMs: 0, clientBackoffMaxMs: 0, globalBackoffBaseMs: 0, globalBackoffMaxMs: 0 })
}
function settingsBinding(initial: Config): PluginSettingsBinding {
  let value = structuredClone(initial)
  return { get: () => structuredClone(value), replace: async section => { value = structuredClone(section) } }
}
function capture(runtime: PluginControlRuntime) {
  let handler: ((endpoint: string, payload: unknown, signal: AbortSignal) => Promise<ControlResult<unknown>>) | undefined
  runtime.register({ rpc: { handle: (_channel, next) => { handler = next; return async () => undefined } } } satisfies HostConnectionHandle)
  if (handler === undefined) throw new Error('control handler was not registered')
  return (endpoint: string, payload: unknown = {}) => handler!(endpoint, payload, new AbortController().signal)
}

describe('Host admission loopback management', () => {
  it('registers management behind the owner-authenticated loopback prefix', async () => {
    const admission = await manager()
    const runtime = new PluginControlRuntime(resolveConfig({}), await directory(), undefined, undefined, { connectionAdmission: admission } as unknown as HostAuthorizationControl)
    let registered: { kind: string; path: string; auth?: string } | undefined
    runtime.register({ rpc: { handle: () => async () => undefined } } as unknown as HostConnectionHandle, {
      register: route => { registered = route; return () => undefined },
    })
    expect(registered).toMatchObject({ kind: 'prefix', path: CONTROL_RPC_PREFIX, auth: 'required' })
  })

  it('sets a password, toggles approval, reports metadata and rejects malformed or unauthorized state changes', async () => {
    const admission = await manager()
    const call = capture(new PluginControlRuntime(resolveConfig({}), await directory(), undefined, undefined, { connectionAdmission: admission } as unknown as HostAuthorizationControl))
    const initial = await call('host.admission.get') as { ok: true; value: { generation: string; policy: string; tokens: unknown[]; pending: unknown[] } }
    expect(initial).toMatchObject({ ok: true, value: { policy: 'disabled', tokens: [], pending: [] } })
    const generation = initial.value.generation
    expect(generation).toMatch(/^admission-[1-9]\d*$/)
    expect(await call('host.admission.password.set', { password: 'too short', generation })).toMatchObject({ ok: false })
    expect(await call('host.admission.password.set', { password: 'no generation' })).toMatchObject({ ok: false, error: { details: { remoteCode: 'INVALID_MESSAGE' } } })
    expect(admission.view().passwordEnabled).toBe(false)
    const password = 'control endpoint long password'
    const set = await call('host.admission.password.set', { password, generation })
    expect(set).toMatchObject({ ok: true, value: { generation, policy: 'password', passwordEnabled: true, passwordConfigured: true } })
    expect(JSON.stringify(set)).not.toContain(password)
    expect(await call('host.admission.approval.set', { enabled: 'yes', generation })).toMatchObject({ ok: false })
    expect(await call('host.admission.approval.set', { enabled: true, generation })).toMatchObject({ ok: true, value: { generation, policy: 'both', approvalEnabled: true } })
    expect(await call('host.admission.approval.set', { enabled: false, generation })).toMatchObject({ ok: true, value: { generation, policy: 'password', approvalEnabled: false } })
    expect(await call('host.admission.password.disable', { generation })).toMatchObject({ ok: true, value: { generation, policy: 'disabled', passwordConfigured: false } })
    expect(await call('host.admission.unknown', { generation })).toMatchObject({ ok: false })
  })

  it('lists, approves once and rejects pending requests, and revokes remembered tokens without exposing secrets', async () => {
    const admission = await manager()
    const call = capture(new PluginControlRuntime(resolveConfig({}), await directory(), undefined, undefined, { connectionAdmission: admission } as unknown as HostAuthorizationControl))
    const generation = ((await call('host.admission.get')) as { value: { generation: string } }).value.generation
    expect(await call('host.admission.approval.set', { enabled: true, generation })).toMatchObject({ ok: true })
    const sent: unknown[] = []
    const context = { clientDeviceId: 'client-ui', clientIdentityKey: 'client-key', hostDeviceId: 'host', hostIdentityKey: 'host-key',
      origin: 'https://server.example', connectionId: 'connection-ui', send: async (message: unknown) => { sent.push(message) }, activate: async () => undefined }
    const session = admission.createSession(context)
    session.intercept(createRpcRequest('connection.admission.approval' as never, {} as never, 'ui-approval'))
    await vi.waitFor(() => expect(admission.view().pending).toHaveLength(1))
    const id = admission.view().pending[0]!.id
    expect(await call('host.admission.approval.approve', { id, generation })).toMatchObject({ ok: true, value: { generation, pending: [] } })
    await vi.waitFor(() => expect(sent).toHaveLength(1))
    expect(await call('host.admission.approval.approve', { id, generation })).toMatchObject({ ok: false })

    const rejectContext = { ...context, clientDeviceId: 'client-reject', connectionId: 'connection-reject' }
    const rejected = admission.createSession(rejectContext)
    rejected.intercept(createRpcRequest('connection.admission.approval' as never, {} as never, 'ui-reject'))
    await vi.waitFor(() => expect(admission.view().pending).toHaveLength(1))
    expect(await call('host.admission.approval.reject', { id: admission.view().pending[0]!.id, generation })).toMatchObject({ ok: true, value: { generation, pending: [] } })
    await vi.waitFor(() => expect(sent).toHaveLength(2))

    await admission.setPassword('control endpoint long password')
    const token = await admission.issueToken({ ...context, clientDeviceId: 'token-client', connectionId: 'token-connection' }, admission.view().passwordEpoch)
    expect(token).toBeDefined()
    const listed = await call('host.admission.get')
    expect(listed).toMatchObject({ ok: true, value: { generation, tokens: [{ tokenId: token!.split('.')[1] }] } })
    expect(JSON.stringify(listed)).not.toContain(token!)
    expect(JSON.stringify(listed)).not.toContain('control endpoint long password')
    expect(await call('host.admission.token.revoke', { tokenId: token!.split('.')[1], generation })).toMatchObject({ ok: true, value: { generation, tokens: [] } })
    const second = await admission.issueToken(context, admission.view().passwordEpoch)
    expect(second).toBeDefined()
    expect(await call('host.admission.tokens.revokeAll', { generation })).toMatchObject({ ok: true, value: { generation, tokens: [] } })
  })

  it('rejects a view bound to the previous manager/server after a switch, including a write queued during the switch', async () => {
    const oldManager = await manager()
    const newManager = await manager()
    const settings = settingsBinding({ serverUrl: 'https://old.example.com' })
    const oldHost = { connectionAdmission: oldManager } as unknown as HostAuthorizationControl
    const newHost = { connectionAdmission: newManager } as unknown as HostAuthorizationControl
    let releaseSwitch!: () => void
    const switchGate = new Promise<void>(resolve => { releaseSwitch = resolve })
    const switchServer = vi.fn(async (_config: ReturnType<typeof resolveConfig>) => {
      await switchGate
      return { client: undefined, host: newHost }
    })
    const runtime = new PluginControlRuntime(resolveConfig(settings.get()), await directory(), settings, undefined, oldHost, switchServer)
    const call = capture(runtime)
    const oldView = await call('host.admission.get') as { ok: true; value: { generation: string } }
    expect(oldView.ok).toBe(true)
    const oldGeneration = oldView.value.generation
    expect(await call('host.admission.password.set', { password: 'old manager long password', generation: oldGeneration })).toMatchObject({ ok: true })

    const switching = call('settings.server.set', { serverUrl: 'https://new.example.com' })
    await vi.waitFor(() => expect(switchServer).toHaveBeenCalledOnce())
    // This stale write arrives while the replacement is in flight. It must wait for
    // the new runtime, then be rejected rather than writing either manager.
    const staleWrite = call('host.admission.password.set', { password: 'stale view long password', generation: oldGeneration })
    const staleDisable = call('host.admission.password.disable', { generation: oldGeneration })
    const staleApproval = call('host.admission.approval.set', { enabled: true, generation: oldGeneration })
    releaseSwitch()
    expect(await switching).toMatchObject({ ok: true, value: { config: { serverUrl: 'https://new.example.com' } } })
    for (const result of await Promise.all([staleWrite, staleDisable, staleApproval])) {
      expect(result).toMatchObject({ ok: false, error: { details: { remoteCode: 'STALE_ADMISSION_VIEW' } } })
    }
    expect(newManager.view()).toMatchObject({ policy: 'disabled', passwordEnabled: false, approvalEnabled: false })
    expect(oldManager.view().passwordEnabled).toBe(true)
    expect(oldManager.view().approvalEnabled).toBe(false)
    expect(JSON.stringify(oldManager.view())).not.toContain('stale view long password')

    expect(await call('host.admission.get', { generation: oldGeneration })).toMatchObject({ ok: false, error: { details: { remoteCode: 'STALE_ADMISSION_VIEW' } } })
    const newView = await call('host.admission.get') as { ok: true; value: { generation: string } }
    expect(newView.ok).toBe(true)
    expect(newView.value.generation).not.toBe(oldGeneration)
    expect(await call('host.admission.password.set', { password: 'new manager long password', generation: newView.value.generation })).toMatchObject({ ok: true, value: { generation: newView.value.generation, passwordEnabled: true } })
    expect(oldManager.view().passwordEnabled).toBe(true)
    expect(newManager.view().passwordEnabled).toBe(true)
  })
})
