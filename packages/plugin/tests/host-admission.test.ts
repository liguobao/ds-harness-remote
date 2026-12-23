import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rmdir, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createEvent, createRpcRequest, createRpcResponse, type RemoteMessage } from '@ds-harness-remote/protocol'
import { afterEach, describe, expect, it } from 'vitest'
import {
  ConnectionAdmissionManager,
  HostAdmissionStateError,
  HOST_ADMISSION_APPROVAL_TIMEOUT_MS,
  HOST_ADMISSION_MAX_PENDING_APPROVALS,
  type HostAdmissionOptions,
  type HostAdmissionSession,
  type HostAdmissionSessionContext,
} from '../src/host-admission.js'

const PASSWORD = 'correct horse battery staple'
const directories: string[] = []

afterEach(async () => {
  for (const directory of directories.splice(0)) {
    await unlink(join(directory, 'host-admission.json')).catch(() => undefined)
    await rmdir(directory).catch(() => undefined)
  }
})

async function manager(options: HostAdmissionOptions = {}): Promise<ConnectionAdmissionManager> {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-host-admission-'))
  directories.push(directory)
  return new ConnectionAdmissionManager(directory, {
    clientBackoffBaseMs: 0, clientBackoffMaxMs: 0, globalBackoffBaseMs: 0, globalBackoffMaxMs: 0,
    ...options,
  })
}

interface Fixture {
  context: HostAdmissionSessionContext
  sent: RemoteMessage[]
  events: string[]
}

function fixture(overrides: Partial<HostAdmissionSessionContext> = {}): Fixture {
  const sent: RemoteMessage[] = []
  const events: string[] = []
  return {
    sent, events,
    context: {
      clientDeviceId: 'client-1', clientIdentityKey: 'client-key-1', hostDeviceId: 'host-1',
      hostIdentityKey: 'host-key-1', origin: 'https://server.example', connectionId: 'connection-1',
      send: async message => { events.push(`send:${message.type}`); sent.push(message) },
      activate: async () => { events.push('accept') },
      close: async () => { events.push('close') },
      ...overrides,
    },
  }
}

function rpc(session: HostAdmissionSession, method: string, params: unknown = {}, id = `request-${Math.random()}`): void {
  session.intercept(createRpcRequest(method as never, params as never, id))
}

function responses(sent: RemoteMessage[]): Array<Record<string, any>> {
  return sent.filter(message => message.type === 'rpc.response').map(message => message.payload as Record<string, any>)
}
function errors(sent: RemoteMessage[]): Array<Record<string, any>> {
  return sent.filter(message => message.type === 'rpc.error').map(message => message.payload as Record<string, any>)
}
async function until(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for admission behavior')
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}

function inspectStorage(directory: string): Promise<string> { return readFile(join(directory, 'host-admission.json'), 'utf8') }

describe('Host connection admission gate', () => {
  it('describes policy and rejects every pre-admission business RPC without activating or buffering it', async () => {
    const admission = await manager()
    await admission.setPassword(PASSWORD)
    const { context, sent, events } = fixture()
    const session = admission.createSession(context)

    rpc(session, 'connection.admission.describe', {}, 'describe')
    rpc(session, 'session.send', { message: 'must not run' }, 'business')
    await until(() => responses(sent).length === 1 && errors(sent).length === 1)

    expect(responses(sent)[0]!.result).toEqual({ required: true, password: true, approval: false, passwordEpoch: admission.view().passwordEpoch })
    expect(errors(sent)[0]).toMatchObject({ requestId: 'business', code: 'ADMISSION_REJECTED' })
    expect(errors(sent)[0]!.message).not.toContain('must not run')
    expect(events).not.toContain('accept')
  })

  it('finishes an already-created gate with required:false when the policy is disabled mid-handshake', async () => {
    const admission = await manager()
    await admission.setApprovalEnabled(true)
    const { context, sent, events } = fixture()
    await admission.setApprovalEnabled(false)
    const session = admission.createSession(context)
    rpc(session, 'connection.admission.describe', {}, 'describe')
    await until(() => responses(sent).length === 1)
    expect(responses(sent)[0]).toEqual({ requestId: 'describe', result: { required: false } })
    expect(events).toEqual(['accept', 'send:rpc.response'])
    expect(session.intercept(createRpcRequest('session.list' as never, {} as never))).toBe(false)
  })

  it('rejects malformed credentials generically and closes a channel that sends an event before admission', async () => {
    const admission = await manager()
    await admission.setPassword(PASSWORD)
    const first = fixture()
    const session = admission.createSession(first.context)
    rpc(session, 'connection.admission.password', { password: PASSWORD, remember: 'yes' }, 'malformed')
    await until(() => errors(first.sent).length === 1)
    expect(errors(first.sent)[0]).toMatchObject({ requestId: 'malformed', code: 'ADMISSION_REJECTED' })
    expect(JSON.stringify(first.sent)).not.toContain(PASSWORD)
    expect(first.events).not.toContain('accept')

    const second = fixture()
    const secondSession = admission.createSession(second.context)
    expect(secondSession.intercept(createEvent('session.updated' as never, {} as never))).toBe(true)
    expect(second.events).toContain('close')
    expect(second.events).not.toContain('accept')
  })

  it('accepts the channel before sending a successful password response', async () => {
    const admission = await manager()
    await admission.setPassword(PASSWORD)
    const { context, sent, events } = fixture()
    const session = admission.createSession(context)
    rpc(session, 'connection.admission.password', { password: PASSWORD, remember: false }, 'password')
    await until(() => responses(sent).length === 1)
    expect(responses(sent)[0]).toEqual({ requestId: 'password', result: { admitted: true } })
    expect(events).toEqual(['accept', 'send:rpc.response'])
    expect(admission.view().tokens).toEqual([])
    expect(errors(sent)).toEqual([])
  })

  it('fails wrong passwords closed and matches only the exact password', async () => {
    const admission = await manager()
    await admission.setPassword(PASSWORD)
    const { context, sent } = fixture()
    const session = admission.createSession(context)
    rpc(session, 'connection.admission.password', { password: `${PASSWORD} `, remember: true }, 'wrong')
    await until(() => errors(sent).length === 1)
    expect(errors(sent)[0]).toMatchObject({ code: 'ADMISSION_REJECTED' })
    expect(admission.view().tokens).toEqual([])
    expect(JSON.stringify(sent)).not.toContain(PASSWORD)
  })

  it('stores only a random-salt scrypt verifier and a domain-separated digest, never the raw password or bearer', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-host-admission-'))
    directories.push(directory)
    const admission = new ConnectionAdmissionManager(directory, { clientBackoffBaseMs: 0, clientBackoffMaxMs: 0, globalBackoffBaseMs: 0, globalBackoffMaxMs: 0 })
    await admission.setPassword(PASSWORD)
    const { context, sent } = fixture()
    const session = admission.createSession(context)
    rpc(session, 'connection.admission.password', { password: PASSWORD, remember: true }, 'password')
    await until(() => responses(sent).length === 1)
    const token = responses(sent)[0]!.result.rememberToken as string
    expect(token).toMatch(/^dshat1\.[0-9a-f]{32}\.[A-Za-z0-9_-]{43}$/)
    const raw = await inspectStorage(directory)
    expect(raw).not.toContain(PASSWORD)
    expect(raw).not.toContain(token)
    const stored = JSON.parse(raw)
    expect(stored.verifier).toMatchObject({ algorithm: 'scrypt', N: 32768, r: 8, p: 1 })
    expect(Buffer.from(stored.verifier.salt, 'base64')).toHaveLength(32)
    expect(Buffer.from(stored.verifier.hash, 'base64')).toHaveLength(64)
    expect(stored.tokens).toHaveLength(1)
    const record = stored.tokens[0]
    const [, tokenId, secret] = token.split('.') as [string, string, string]
    const expected = createHash('sha256').update('dsh-remote:host-admission:token:v1').update('\0').update(tokenId).update('\0').update(secret).digest('hex')
    expect(record).toEqual({ tokenId, digest: expected, origin: 'https://server.example', hostDeviceId: 'host-1',
      hostIdentityKey: 'host-key-1', clientDeviceId: 'client-1', clientIdentityKey: 'client-key-1',
      passwordEpoch: admission.view().passwordEpoch, createdAt: expect.any(Number) })
    expect(record).not.toHaveProperty('secret')
    expect(record).not.toHaveProperty('token')
    expect(admission.view().tokens[0]).not.toHaveProperty('digest')
  })

  it('uses two different salts for the same password and rotates the epoch on every change', async () => {
    const admission = await manager()
    await admission.setPassword(PASSWORD)
    const first = JSON.parse(await inspectStorage((directories[0]!)))
    const firstEpoch = admission.view().passwordEpoch
    await admission.setPassword(PASSWORD)
    const second = JSON.parse(await inspectStorage((directories[0]!)))
    expect(first.verifier.salt).not.toBe(second.verifier.salt)
    expect(first.verifier.hash).not.toBe(second.verifier.hash)
    expect(admission.view().passwordEpoch).not.toBe(firstEpoch)
    expect(firstEpoch.length).toBeGreaterThanOrEqual(32)
    const approvalEpoch = admission.view().passwordEpoch
    await admission.setApprovalEnabled(true)
    expect(admission.view().passwordEpoch).not.toBe(approvalEpoch)
    const disabledEpoch = admission.view().passwordEpoch
    await admission.disablePassword()
    expect(admission.view().passwordEpoch).not.toBe(disabledEpoch)
    expect(admission.view().policy).toBe('approval')
    await admission.setApprovalEnabled(false)
    expect(admission.view().policy).toBe('disabled')
    const reloaded = new ConnectionAdmissionManager(directories[0]!)
    expect(reloaded.view()).toMatchObject({ policy: 'disabled', passwordEnabled: false, approvalEnabled: false })
    expect(reloaded.policy()).toEqual({ required: false })
  })

  it('redeems a remembered token only for the complete origin, identity and epoch scope, and persists its metadata', async () => {
    const admission = await manager()
    await admission.setPassword(PASSWORD)
    const issued = fixture()
    rpc(admission.createSession(issued.context), 'connection.admission.password', { password: PASSWORD, remember: true }, 'issue')
    await until(() => responses(issued.sent).length === 1)
    const token = responses(issued.sent)[0]!.result.rememberToken as string

    const accepted = fixture()
    rpc(admission.createSession(accepted.context), 'connection.admission.token', { token }, 'token')
    await until(() => responses(accepted.sent).length === 1)
    expect(responses(accepted.sent)[0]).toEqual({ requestId: 'token', result: { admitted: true } })
    expect(admission.view().tokens).toHaveLength(1)

    const wrongScope = fixture({ clientIdentityKey: 'other-client-key' })
    rpc(admission.createSession(wrongScope.context), 'connection.admission.token', { token }, 'wrong')
    await until(() => errors(wrongScope.sent).length === 1)
    expect(errors(wrongScope.sent)[0]).toMatchObject({ code: 'ADMISSION_REJECTED' })
    expect(wrongScope.events).not.toContain('accept')

    const reloaded = new ConnectionAdmissionManager(directories[0]!, { clientBackoffBaseMs: 0, clientBackoffMaxMs: 0, globalBackoffBaseMs: 0, globalBackoffMaxMs: 0 })
    const afterRestart = fixture()
    rpc(reloaded.createSession(afterRestart.context), 'connection.admission.token', { token }, 'restart')
    await until(() => responses(afterRestart.sent).length === 1)
    expect(responses(afterRestart.sent)[0]!.result).toEqual({ admitted: true })
  })

  it('revokes individually and invalidates every old token across epoch changes without resurrection', async () => {
    const admission = await manager()
    await admission.setPassword(PASSWORD)
    async function issue(): Promise<{ token: string; tokenId: string }> {
      const f = fixture()
      rpc(admission.createSession(f.context), 'connection.admission.password', { password: PASSWORD, remember: true })
      await until(() => responses(f.sent).length === 1)
      const token = responses(f.sent)[0]!.result.rememberToken as string
      return { token, tokenId: token.split('.')[1]! }
    }
    async function rejected(token: string): Promise<void> {
      const f = fixture()
      rpc(admission.createSession(f.context), 'connection.admission.token', { token })
      await until(() => errors(f.sent).length === 1)
      expect(errors(f.sent)[0]).toMatchObject({ code: 'ADMISSION_REJECTED' })
      expect(f.events).not.toContain('accept')
    }
    const first = await issue()
    const second = await issue()
    await admission.revokeToken(first.tokenId)
    await rejected(first.token)
    expect(admission.view().tokens.map(token => token.tokenId)).toEqual([second.tokenId])
    await admission.setPassword(PASSWORD)
    await rejected(second.token)
    expect(admission.view().tokens).toEqual([])
    await admission.setPassword('another long password')
    await admission.setPassword(PASSWORD)
    await rejected(second.token)
    const third = await issue()
    await admission.setApprovalEnabled(true)
    await rejected(third.token)
    await admission.setApprovalEnabled(false)
    await rejected(third.token)
  })

  it('never issues a token for remember:false, token grants, or approval grants', async () => {
    const admission = await manager()
    await admission.setPassword(PASSWORD)
    await admission.setApprovalEnabled(true)
    const remembered = fixture()
    rpc(admission.createSession(remembered.context), 'connection.admission.password', { password: PASSWORD, remember: false }, 'plain')
    await until(() => responses(remembered.sent).length === 1)
    expect(responses(remembered.sent)[0]!.result).toEqual({ admitted: true })
    expect(admission.view().tokens).toEqual([])

    const approval = fixture({ clientDeviceId: 'client-approval' })
    const approvalSession = admission.createSession(approval.context)
    rpc(approvalSession, 'connection.admission.approval', {}, 'approval')
    await until(() => admission.view().pending.length === 1)
    const pendingId = admission.view().pending[0]!.id
    expect(admission.approve(pendingId)).toBe(true)
    await until(() => responses(approval.sent).length === 1)
    expect(responses(approval.sent)[0]!.result).toEqual({ admitted: true })
    expect(admission.view().tokens).toEqual([])

    const token = (await (async () => {
      const f = fixture({ clientDeviceId: 'client-token' })
      rpc(admission.createSession(f.context), 'connection.admission.password', { password: PASSWORD, remember: true })
      await until(() => responses(f.sent).length === 1)
      return responses(f.sent)[0]!.result.rememberToken as string
    })())
    const redeem = fixture({ clientDeviceId: 'client-token' })
    rpc(admission.createSession(redeem.context), 'connection.admission.token', { token }, 'redeem')
    await until(() => responses(redeem.sent).length === 1)
    expect(responses(redeem.sent)[0]!.result).toEqual({ admitted: true })
    expect(admission.view().tokens).toHaveLength(1)
  })

  it('uses a single-use approval bound to one session and never reuses it for a new Noise connection', async () => {
    const admission = await manager()
    await admission.setApprovalEnabled(true)
    const first = fixture()
    const firstSession = admission.createSession(first.context)
    rpc(firstSession, 'connection.admission.approval', {}, 'first')
    await until(() => admission.view().pending.length === 1)
    const id = admission.view().pending[0]!.id
    expect(admission.approve(id)).toBe(true)
    expect(admission.approve(id)).toBe(false)
    await until(() => responses(first.sent).length === 1)
    expect(first.events).toEqual(['accept', 'send:rpc.response'])

    const second = fixture()
    rpc(admission.createSession(second.context), 'connection.admission.approval', {}, 'second')
    await until(() => admission.view().pending.length === 1)
    expect(responses(second.sent)).toEqual([])
    expect(admission.reject(admission.view().pending[0]!.id)).toBe(true)
    await until(() => errors(second.sent).length === 1)
    expect(errors(second.sent)[0]).toMatchObject({ requestId: 'second', code: 'ADMISSION_REJECTED' })
    expect(admission.approve(id)).toBe(false)
  })

  it('deduplicates pending prompts per Client, caps them globally and expires them after 60 seconds by default', async () => {
    expect(HOST_ADMISSION_MAX_PENDING_APPROVALS).toBe(32)
    expect(HOST_ADMISSION_APPROVAL_TIMEOUT_MS).toBe(60_000)
    const admission = await manager({ maxPendingApprovals: 2 })
    await admission.setApprovalEnabled(true)
    const a = fixture({ clientDeviceId: 'a' })
    const b = fixture({ clientDeviceId: 'b' })
    const aAgain = fixture({ clientDeviceId: 'a' })
    const c = fixture({ clientDeviceId: 'c' })
    const sa = admission.createSession(a.context)
    rpc(sa, 'connection.admission.approval', {}, 'a')
    await until(() => admission.view().pending.length === 1)
    rpc(admission.createSession(b.context), 'connection.admission.approval', {}, 'b')
    await until(() => admission.view().pending.length === 2)
    // A new Noise generation supersedes (does not approve) the old Client prompt.
    rpc(admission.createSession(aAgain.context), 'connection.admission.approval', {}, 'a-again')
    await until(() => errors(a.sent).length === 1)
    expect(errors(a.sent)[0]).toMatchObject({ requestId: 'a', code: 'ADMISSION_REJECTED' })
    expect(a.events).not.toContain('accept')
    expect(admission.view().pending.map(item => item.clientDeviceId).sort()).toEqual(['a', 'b'])
    expect(errors(aAgain.sent)).toEqual([])
    rpc(admission.createSession(c.context), 'connection.admission.approval', {}, 'c')
    await until(() => errors(c.sent).length === 1)
    expect(admission.view().pending).toHaveLength(2)
    admission.reject(admission.view().pending[0]!.id)
    await until(() => admission.view().pending.length === 1)

    const expiring = await manager({ approvalTimeoutMs: 35 })
    await expiring.setApprovalEnabled(true)
    const timeout = fixture({ clientDeviceId: 'timeout' })
    rpc(expiring.createSession(timeout.context), 'connection.admission.approval', {}, 'timeout')
    await until(() => expiring.view().pending.length === 1)
    await until(() => errors(timeout.sent).length === 1)
    expect(expiring.view().pending).toEqual([])
    expect(timeout.events).not.toContain('accept')
  })

  it('atomically lets only one of concurrent password and approval attempts win and cancels the pending prompt', async () => {
    const admission = await manager()
    await admission.setPassword(PASSWORD)
    await admission.setApprovalEnabled(true)
    const race = fixture()
    const session = admission.createSession(race.context)
    rpc(session, 'connection.admission.approval', {}, 'approval')
    await until(() => admission.view().pending.length === 1)
    rpc(session, 'connection.admission.password', { password: PASSWORD, remember: true }, 'password')
    await until(() => responses(race.sent).length === 1)
    expect(responses(race.sent)[0]!.requestId).toBe('password')
    expect(admission.view().pending).toEqual([])
    expect(admission.approve('missing')).toBe(false)
    await until(() => errors(race.sent).length === 1)
    expect(errors(race.sent)[0]).toMatchObject({ requestId: 'approval', code: 'ADMISSION_REJECTED' })
    expect(race.events.filter(event => event === 'accept')).toHaveLength(1)
    expect(responses(race.sent)).toHaveLength(1)
    expect(admission.view().tokens).toHaveLength(1)
  })

  it('lets an approved local confirmation win over an in-flight password without issuing a token', async () => {
    const admission = await manager()
    await admission.setPassword(PASSWORD)
    await admission.setApprovalEnabled(true)
    const race = fixture()
    const session = admission.createSession(race.context)
    rpc(session, 'connection.admission.approval', {}, 'approval')
    await until(() => admission.view().pending.length === 1)
    rpc(session, 'connection.admission.password', { password: PASSWORD, remember: true }, 'password')
    expect(admission.approve(admission.view().pending[0]!.id)).toBe(true)
    await until(() => responses(race.sent).length === 1 && errors(race.sent).length === 1)
    expect(responses(race.sent)[0]!.requestId).toBe('approval')
    expect(errors(race.sent)[0]).toMatchObject({ requestId: 'password', code: 'ADMISSION_REJECTED' })
    expect(race.events.filter(event => event === 'accept')).toHaveLength(1)
    expect(admission.view().tokens).toEqual([])
  })

  it('keeps already admitted channels working through policy changes and token revocation', async () => {
    const admission = await manager()
    await admission.setPassword(PASSWORD)
    const issued = fixture()
    rpc(admission.createSession(issued.context), 'connection.admission.password', { password: PASSWORD, remember: true })
    await until(() => responses(issued.sent).length === 1)
    const token = responses(issued.sent)[0]!.result.rememberToken as string
    const live = fixture()
    const liveSession = admission.createSession(live.context)
    rpc(liveSession, 'connection.admission.token', { token }, 'token')
    await until(() => responses(live.sent).length === 1)
    expect(liveSession.intercept(createRpcRequest('session.list' as never, {} as never))).toBe(false)
    await admission.setPassword('a brand new long password')
    await admission.revokeAllTokens()
    await admission.disablePassword()
    await admission.setApprovalEnabled(true)
    expect(liveSession.intercept(createRpcRequest('session.list' as never, {} as never))).toBe(false)
    // The old token is gone; a new generation must satisfy the new policy.
    const stale = fixture()
    rpc(admission.createSession(stale.context), 'connection.admission.token', { token }, 'stale')
    await until(() => errors(stale.sent).length === 1)
    expect(errors(stale.sent)[0]).toMatchObject({ code: 'ADMISSION_REJECTED' })
  })

  it('bounds failure backoff per Client and globally without hiding the generic rejection code', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-host-admission-'))
    directories.push(directory)
    const admission = new ConnectionAdmissionManager(directory, {
      clientBackoffBaseMs: 5, clientBackoffMaxMs: 15, globalBackoffBaseMs: 1, globalBackoffMaxMs: 4, maxPendingApprovals: 1,
    })
    await admission.setApprovalEnabled(true)
    const first = fixture({ clientDeviceId: 'first-client' })
    rpc(admission.createSession(first.context), 'connection.admission.describe', { unexpected: true }, 'bad-1')
    await until(() => errors(first.sent).length === 1)
    expect(errors(first.sent)[0]).toMatchObject({ code: 'ADMISSION_REJECTED' })
    const started = Date.now()
    for (let index = 0; index < 6; index++) {
      const f = fixture({ clientDeviceId: 'delayed-client' })
      rpc(admission.createSession(f.context), 'connection.admission.describe', { unexpected: true }, `bad-${index}`)
      await until(() => errors(f.sent).length === 1)
      expect(errors(f.sent)[0]).toMatchObject({ code: 'ADMISSION_REJECTED' })
    }
    expect(Date.now() - started).toBeLessThan(1_000)

    const perClient = await manager({ clientBackoffBaseMs: 5, clientBackoffMaxMs: 15, globalBackoffBaseMs: 0, globalBackoffMaxMs: 0 })
    expect([perClient.failureDelay('same'), perClient.failureDelay('same'), perClient.failureDelay('same'), perClient.failureDelay('same')]).toEqual([5, 10, 15, 15])
    const global = await manager({ clientBackoffBaseMs: 0, clientBackoffMaxMs: 0, globalBackoffBaseMs: 5, globalBackoffMaxMs: 20 })
    expect([global.failureDelay('a'), global.failureDelay('b'), global.failureDelay('c'), global.failureDelay('d')]).toEqual([5, 10, 20, 20])
    global.attemptSucceeded('a')
    expect(global.failureDelay('e')).toBe(5)
  })

  it('does not mark a session admitted when the success response cannot be sent', async () => {
    const admission = await manager()
    await admission.setPassword(PASSWORD)
    const failing = fixture({
      send: async () => { throw new Error('response transport closed') },
    })
    const session = admission.createSession(failing.context)
    rpc(session, 'connection.admission.password', { password: PASSWORD, remember: true })
    await until(() => failing.events.includes('close'))
    expect(session.intercept(createRpcRequest('session.list' as never, {} as never))).toBe(true)
    expect(admission.view().tokens).toEqual([])
  })

  it('canonicalizes token origins before persisting and verifying them', async () => {
    const admission = await manager()
    await admission.setPassword(PASSWORD)
    const issued = fixture({ origin: 'HTTPS://SERVER.EXAMPLE:443/' })
    rpc(admission.createSession(issued.context), 'connection.admission.password', { password: PASSWORD, remember: true })
    await until(() => responses(issued.sent).length === 1)
    const token = responses(issued.sent)[0]!.result.rememberToken as string
    expect(admission.view().tokens[0]!.origin).toBe('https://server.example')

    const redeemed = fixture({ origin: 'https://server.example' })
    rpc(admission.createSession(redeemed.context), 'connection.admission.token', { token })
    await until(() => responses(redeemed.sent).length === 1)
  })

  it('rejects an empty verifier hash instead of authenticating every password', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-host-admission-'))
    directories.push(directory)
    await writeFile(join(directory, 'host-admission.json'), JSON.stringify({
      version: 1, password: true, approval: false, passwordEpoch: 'epoch', tokens: [],
      verifier: { algorithm: 'scrypt', N: 32768, r: 8, p: 1, salt: Buffer.alloc(32).toString('base64'), hash: '' },
    }))
    expect(() => new ConnectionAdmissionManager(directory)).toThrow(HostAdmissionStateError)
  })

  it('does not publish policy changes when persistence fails', async () => {
    const admission = await manager({ persistWrite: async () => { throw new Error('injected persistence failure') } })
    await expect(admission.setApprovalEnabled(true)).rejects.toThrow('injected persistence failure')
    expect(admission.enabled).toBe(false)
    await expect(admission.setPassword(PASSWORD)).rejects.toThrow('injected persistence failure')
    expect(admission.enabled).toBe(false)
    expect(admission.view().passwordConfigured).toBe(false)
  })

  it('limits actual concurrent scrypt work per Client and globally', async () => {
    let active = 0
    let maximum = 0
    const options: HostAdmissionOptions = {
      scrypt: async () => {
        active += 1
        maximum = Math.max(maximum, active)
        await new Promise(resolve => setTimeout(resolve, 10))
        active -= 1
        return Buffer.alloc(64)
      },
    }
    const admission = await manager(options)
    await admission.setPassword(PASSWORD)
    active = 0
    maximum = 0
    const context = fixture().context
    await Promise.all(Array.from({ length: 4 }, () => admission.verifyPassword('test', context)))
    expect(maximum).toBe(1)

    active = 0
    maximum = 0
    await Promise.all(Array.from({ length: 8 }, (_, index) => admission.verifyPassword('test', fixture({ clientDeviceId: `client-${index}` }).context)))
    expect(maximum).toBeLessThanOrEqual(4)
  })

  it('cancels pending approvals when approval is disabled and explicitly describes a disabled policy', async () => {
    const admission = await manager()
    await admission.setApprovalEnabled(true)
    const pending = fixture()
    rpc(admission.createSession(pending.context), 'connection.admission.approval', {}, 'pending')
    await until(() => admission.view().pending.length === 1)
    await admission.setApprovalEnabled(false)
    await until(() => errors(pending.sent).length === 1)
    expect(pending.events).not.toContain('accept')

    const disabled = fixture()
    const session = admission.createSession(disabled.context)
    session.disable()
    rpc(session, 'connection.admission.describe', {}, 'disabled-describe')
    await until(() => responses(disabled.sent).length === 1)
    expect(responses(disabled.sent)[0]!.result).toEqual({ required: false })
    expect(session.intercept(createRpcRequest('session.list' as never, {} as never))).toBe(false)
  })

  it('revokes a newly issued token when business activation fails', async () => {
    const admission = await manager()
    await admission.setPassword(PASSWORD)
    const failing = fixture({ activate: async () => { throw new Error('injected activation failure') } })
    const session = admission.createSession(failing.context)
    rpc(session, 'connection.admission.password', { password: PASSWORD, remember: true })
    await until(() => failing.events.includes('close'))
    expect(admission.view().tokens).toEqual([])
    expect(session.intercept(createRpcRequest('session.list' as never, {} as never))).toBe(true)
  })

  it('isolates pending approvals for the same Client across Server origins', async () => {
    const admission = await manager()
    await admission.setApprovalEnabled(true)
    const first = fixture({ origin: 'https://a.example' })
    const second = fixture({ origin: 'https://b.example' })
    rpc(admission.createSession(first.context), 'connection.admission.approval', {}, 'first-approval')
    rpc(admission.createSession(second.context), 'connection.admission.approval', {}, 'second-approval')
    await until(() => admission.view().pending.length === 2)

    const firstId = admission.view().pending.find(item => item.connectionId === first.context.connectionId)!.id
    expect(admission.approve(firstId)).toBe(true)
    await until(() => responses(first.sent).length === 1)
    expect(admission.view().pending).toHaveLength(1)
    expect(errors(second.sent)).toHaveLength(0)
  })
})
