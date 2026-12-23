import { mkdtemp, rmdir, unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { NoiseIkSession, createNoisePrologue, generateKeyPair, toBase64Url } from '@ds-harness-remote/crypto'
import { createMessage, createRpcRequest, decodeMessage, encodeMessage, type RemoteMessage } from '@ds-harness-remote/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ConnectionController } from '../src/connection-controller.js'
import type { ResolvedConfig } from '../src/config.js'
import { ConnectionAdmissionManager } from '../src/host-admission.js'
import type { HostIdentity, IdentityStore } from '../src/identity-store.js'
import type { HostServerApi } from '../src/server-api.js'
import type { SafeLogger } from '../src/logging.js'
import { HostServerConnection } from '../src/server-connection.js'
import type { AuthenticatedPeerChannel } from '../src/types.js'

class FakeWebSocket {
  readyState = 1
  sent: string[] = []
  onopen: ((event: unknown) => void) | null = null
  onmessage: ((event: { data: unknown }) => void) | null = null
  onerror: ((event: unknown) => void) | null = null
  onclose: ((event: { code: number; reason: string }) => void) | null = null
  send(data: string): void { this.sent.push(data) }
  close(code = 1000, reason = ''): void { this.readyState = 3; this.onclose?.({ code, reason }) }
}

const directories: string[] = []
afterEach(async () => {
  for (const directory of directories.splice(0)) {
    await unlink(join(directory, 'host-admission.json')).catch(() => undefined)
    await rmdir(directory).catch(() => undefined)
  }
})
async function until(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for encrypted admission traffic')
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}
function config(): ResolvedConfig {
  return { terminal: { enabled: false }, httpServerAllowlist: [], remoteRpcAllowlist: [], sidebar: { entry: 'standard' },
    loopback: { ports: [] }, enabled: true, role: 'host', serverUrl: 'https://server.example', deviceName: 'Host',
    forceRelay: false, rotatePinnedPeerKey: false, logLevel: 'error',
    reconnect: { enabled: false, initialDelayMs: 100, maxDelayMs: 1000, jitter: 0 },
    modelShare: { enabled: false }, codex: { enabled: false, binary: 'codex' }, cursor: { enabled: false, binary: 'agent' } } as ResolvedConfig
}
function decodeBase64Url(value: string): Uint8Array {
  return new Uint8Array(Buffer.from(value.replaceAll('-', '+').replaceAll('_', '/'), 'base64'))
}

describe('Host Noise handshake with post-Noise admission', () => {
  it('registers the encrypted gate before step 2 without waiting for business accept, and admits only after a credential succeeds', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-admission-handshake-'))
    directories.push(directory)
    const password = 'integration admission password'
    const admission = new ConnectionAdmissionManager(directory, { clientBackoffBaseMs: 0, clientBackoffMaxMs: 0, globalBackoffBaseMs: 0, globalBackoffMaxMs: 0 })
    await admission.setPassword(password)
    const hostKeys = generateKeyPair()
    const clientKeys = generateKeyPair()
    const responder = new NoiseIkSession({ role: 'responder', localPrivateKey: hostKeys.privateKey, localPublicKey: hostKeys.publicKey,
      remotePublicKey: clientKeys.publicKey, prologue: createNoisePrologue('connection-1', 'host-1', 'client-1') })
    const initiator = new NoiseIkSession({ role: 'initiator', localPrivateKey: clientKeys.privateKey, localPublicKey: clientKeys.publicKey,
      remotePublicKey: hostKeys.publicKey, prologue: createNoisePrologue('connection-1', 'host-1', 'client-1') })
    const ciphertexts: Uint8Array[] = []
    const rtc = { send: vi.fn(async (ciphertext: Uint8Array) => { ciphertexts.push(ciphertext) }), close: vi.fn(async () => undefined) }
    const socket = new FakeWebSocket()
    let accepted: AuthenticatedPeerChannel | undefined
    const delivered: RemoteMessage[] = []
    const accept = vi.fn(async (channel: AuthenticatedPeerChannel) => {
      accepted = channel
      channel.onMessage(message => delivered.push(message))
    })
    const log = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }
    const identity: HostIdentity = { schemaVersion: 1, deviceId: 'host-1', name: 'Host', fingerprint: 'HOST', ...hostKeys }
    const server = new HostServerConnection(config(), identity, {} as IdentityStore, {} as HostServerApi,
      { accept, close: vi.fn(async () => undefined) } as unknown as ConnectionController, log as unknown as SafeLogger, () => socket, undefined, undefined, undefined, undefined, undefined, admission)
    const tunnel = { connectionId: 'connection-1', membershipId: 'membership-1',
      peer: { deviceId: 'client-1', publicKey: clientKeys.publicKey }, noise: responder, transport: 'p2p', rtc }
    const internals = server as unknown as { socket: FakeWebSocket; tunnels: Map<string, unknown>; completeHandshake(tunnel: unknown, payload: unknown): Promise<void> }
    internals.socket = socket
    internals.tunnels.set('connection-1', tunnel)
    try {
      await internals.completeHandshake(tunnel, { connectionId: 'connection-1', targetDeviceId: 'host-1', step: 1, data: toBase64Url(initiator.writeHandshake()) })
      const reply = socket.sent.map(raw => JSON.parse(raw)).find(frame => frame.type === 'secure.handshake')
      expect(reply).toMatchObject({ type: 'secure.handshake', payload: { step: 2, targetDeviceId: 'client-1' } })
      expect(accept).not.toHaveBeenCalled()
      initiator.readHandshake(decodeBase64Url(reply.payload.data))
      const channel = internals.tunnels.get('connection-1') as {
        channel: AuthenticatedPeerChannel & { receive(counter: number | undefined, ciphertext: Uint8Array): void }
      } | undefined
      expect(channel?.channel).toBeDefined()
      const send = (message: RemoteMessage): void => { channel!.channel.receive(undefined, initiator.encrypt(encodeMessage(message))) }
      const nextReply = async (index: number): Promise<RemoteMessage> => {
        await until(() => ciphertexts.length > index)
        return decodeMessage(initiator.decrypt(ciphertexts[index]!))
      }

      send(createRpcRequest('session.send' as never, { prompt: 'private prompt' } as never, 'business-before'))
      const blocked = await nextReply(0)
      expect(blocked).toMatchObject({ type: 'rpc.error', payload: { requestId: 'business-before', code: 'ADMISSION_REJECTED' } })
      expect(JSON.stringify(blocked)).not.toContain('private prompt')
      expect(accept).not.toHaveBeenCalled()
      expect(delivered).toEqual([])

      send(createRpcRequest('connection.admission.describe' as never, {} as never, 'describe'))
      const described = await nextReply(1)
      expect(described).toMatchObject({ type: 'rpc.response', payload: { requestId: 'describe', result: {
        required: true, password: true, approval: false, passwordEpoch: admission.view().passwordEpoch } } })
      expect(accept).not.toHaveBeenCalled()

      send(createRpcRequest('connection.admission.password' as never, { password, remember: true } as never, 'password'))
      const granted = await nextReply(2)
      expect(granted).toMatchObject({ type: 'rpc.response', payload: { requestId: 'password', result: { admitted: true } } })
      const token = (granted.payload as { result: { rememberToken: string } }).result.rememberToken
      expect(typeof token).toBe('string')
      expect(accept).toHaveBeenCalledOnce()
      expect(admission.view().tokens).toHaveLength(1)

      send(createRpcRequest('session.list' as never, {} as never, 'business-after'))
      await until(() => delivered.length === 1)
      expect(delivered[0]).toMatchObject({ type: 'rpc.request', id: 'business-after', payload: { method: 'session.list' } })
      const serializedLogs = JSON.stringify([log.debug.mock.calls, log.info.mock.calls, log.warn.mock.calls, log.error.mock.calls])
      expect(serializedLogs).not.toContain(password)
      expect(serializedLogs).not.toContain(token)
      await accepted!.close()
    } finally { initiator.destroy(); await server.stop() }
  })
})
