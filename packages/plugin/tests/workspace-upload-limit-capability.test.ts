import { describe, expect, it, vi } from 'vitest'
import { createRpcRequest, type RemoteMessage, type RpcResponsePayload } from '@ds-harness-remote/protocol'
import { resolveConfig } from '../src/config.js'
import type { IdentityStore } from '../src/identity-store.js'
import { SafeLogger } from '../src/logging.js'
import { HostPluginRuntime } from '../src/service.js'
import type { AuthenticatedPeerChannel } from '../src/types.js'

const logger = new SafeLogger({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() })

async function advertisedCapabilities(maxUploadBytes?: number): Promise<string[]> {
  const runtime = new HostPluginRuntime(
    resolveConfig({ codex: { enabled: false }, acp: { enabled: false } }),
    {
      directory: '/tmp/dsh-upload-limit-runtime-test',
      loadOrCreate: vi.fn(async () => ({
        deviceId: 'host-1', name: 'Host', role: 'host', publicKey: 'pk', privateKey: 'sk', fingerprint: 'fp', createdAt: 1,
      })),
      isTrusted: () => true,
      trustedPeer: () => undefined,
      listTrustedPeers: () => [],
    } as unknown as IdentityStore,
    logger,
  )
  const handlers = new Set<(message: RemoteMessage) => void>()
  const sent: RemoteMessage[] = []
  const channel: AuthenticatedPeerChannel = {
    security: { protocol: 'Noise_IK_25519_ChaChaPoly_SHA256', connectionId: 'conn-upload-limit', membershipId: 'mem-1' },
    peerDeviceId: 'client-1',
    peerIdentityKey: 'client-pk',
    mode: 'Relay',
    ...(maxUploadBytes === undefined ? {} : { maxUploadBytes }),
    send: async message => { sent.push(message) },
    onMessage: handler => { handlers.add(handler); return () => { handlers.delete(handler) } },
    close: async () => undefined,
  }
  try {
    await runtime.start()
    await runtime.acceptAuthenticatedPeer(channel)
    const request = createRpcRequest('harness.transport.describe', {})
    for (const handler of handlers) handler(request)
    await vi.waitFor(() => {
      expect(sent.some(message => message.type === 'rpc.response'
        && (message.payload as RpcResponsePayload).requestId === request.id)).toBe(true)
    })
    const response = sent.find(message => message.type === 'rpc.response'
      && (message.payload as RpcResponsePayload).requestId === request.id)!
    const result = (response.payload as RpcResponsePayload).result as { capabilities: string[] }
    return result.capabilities
  } finally {
    await runtime.close()
  }
}

describe('workspace upload limit capability', () => {
  it('advertises the Server-provided relay limit on authenticated Host channels', async () => {
    expect(await advertisedCapabilities(100 * 1024 * 1024)).toContain('workspace.upload.relay.max.104857600.v1')
  })

  it('omits the relay limit capability for a legacy Server frame without maxUploadBytes', async () => {
    const capabilities = await advertisedCapabilities()
    expect(capabilities.some(capability => capability.startsWith('workspace.upload.relay.max.'))).toBe(false)
  })
})
