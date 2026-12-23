import { mkdtemp, rmdir, unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRpcRequest, type RemoteMessage } from '@ds-harness-remote/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ConnectionController } from '../src/connection-controller.js'
import { ConnectionAdmissionManager } from '../src/host-admission.js'
import type { IdentityStore } from '../src/identity-store.js'
import type { RpcRouter } from '../src/rpc-router.js'
import type { AuthenticatedPeerChannel } from '../src/types.js'

const directories: string[] = []
afterEach(async () => {
  for (const directory of directories.splice(0)) {
    await unlink(join(directory, 'host-admission.json')).catch(() => undefined)
    await rmdir(directory).catch(() => undefined)
  }
})

describe('Host admission business-controller cleanup', () => {
  it('releases the active connection and router when the success response cannot be sent', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-admission-controller-'))
    directories.push(directory)
    const manager = new ConnectionAdmissionManager(directory, {
      clientBackoffBaseMs: 0, clientBackoffMaxMs: 0, globalBackoffBaseMs: 0, globalBackoffMaxMs: 0,
    })
    await manager.setPassword('integration admission password')
    const router = { handle: vi.fn(), closePeerStreams: vi.fn(async () => undefined) } as unknown as RpcRouter
    const controller = new ConnectionController({ isTrusted: () => true } as unknown as IdentityStore, () => router)
    const channel: AuthenticatedPeerChannel = {
      security: { protocol: 'Noise_IK_25519_ChaChaPoly_SHA256', connectionId: 'connection-1', membershipId: 'membership-1' },
      peerDeviceId: 'client-1', peerIdentityKey: 'client-key-1',
      send: vi.fn(async () => undefined),
      close: vi.fn(async () => undefined),
      onMessage: vi.fn(() => () => undefined),
    }
    const session = manager.createSession({
      clientDeviceId: 'client-1', clientIdentityKey: 'client-key-1',
      hostDeviceId: 'host-1', hostIdentityKey: 'host-key-1',
      origin: 'https://server.example', connectionId: 'connection-1',
      activate: () => controller.accept(channel),
      send: async () => { throw new Error('injected response failure') },
      close: async code => {
        try { await controller.closeConnection('connection-1', code) } finally { await channel.close(code) }
      },
    })

    session.intercept(createRpcRequest('connection.admission.password', { password: 'integration admission password', remember: true }))
    await vi.waitFor(() => { expect(channel.close).toHaveBeenCalledWith('ADMISSION_REJECTED') })
    expect(controller.connectionCount()).toBe(0)
    expect(router.closePeerStreams).toHaveBeenCalledOnce()
    expect(manager.view().tokens).toEqual([])
    await controller.close()
  })
})
