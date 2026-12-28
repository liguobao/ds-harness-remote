import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import { MAX_SECURE_MESSAGE_BYTES, NEGOTIATED_SECURE_MESSAGE_BYTES, createRpcRequest, createRpcResponse, type RemoteMessage } from '@ds-harness-remote/protocol'
import { describe, expect, it, vi } from 'vitest'
import { ConnectionController, ConnectionRejectedError } from '../src/connection-controller.js'
import { SafeLogger } from '../src/logging.js'
import type { IdentityStore } from '../src/identity-store.js'
import { RpcRouter } from '../src/rpc-router.js'
import type { AuthenticatedPeerChannel } from '../src/types.js'

describe('ConnectionController', () => {
  it('rejects an identity that is absent from local trust', async () => {
    const channel = fakeChannel()
    const controller = new ConnectionController(
      { isTrusted: () => false } as unknown as IdentityStore,
      () => ({ handle: vi.fn(), closePeerStreams: vi.fn() } as unknown as RpcRouter),
    )
    expect(controller.idleForUpgrade()).toBe(true)
    const pending = controller.accept(channel)
    expect(controller.idleForUpgrade()).toBe(false)
    await expect(pending).rejects.toBeInstanceOf(ConnectionRejectedError)
    expect(controller.idleForUpgrade()).toBe(false)
    expect(channel.close).toHaveBeenCalledWith('PEER_IDENTITY_MISMATCH')
  })

  it('isolates Client device channels and connection replacement', async () => {
    await runScenarios([
      {
        name: 'keeps different Client devices connected and routes responses to their own channel',
        run: async () => {
          const routers = new Map<string, RpcRouter>()
          const controller = new ConnectionController(
            { isTrusted: () => true } as unknown as IdentityStore,
            (context) => {
              const response = createRpcRequest('harness.api.call', {
                connectionId: context.connectionId,
              }) as RemoteMessage
              const router = {
                handle: vi.fn(async () => response),
                closePeerStreams: vi.fn(async () => undefined),
              } as unknown as RpcRouter
              routers.set(context.connectionId, router)
              return router
            },
          )
          const phone = fakeChannel('connection-phone', 'client-phone')
          const desktop = fakeChannel('connection-desktop', 'client-desktop')
          await controller.accept(phone)
          await controller.accept(desktop)

          expect(controller.connectionCount()).toBe(2)
          expect(controller.peerDeviceIds()).toEqual(['client-phone', 'client-desktop'])
          expect(controller.connectedPeers()).toEqual([
            { deviceId: 'client-phone' },
            { deviceId: 'client-desktop' },
          ])
          expect(controller.peerDeviceId()).toBeUndefined()
          expect(phone.close).not.toHaveBeenCalled()
          expect(desktop.close).not.toHaveBeenCalled()

          phone.push(createRpcRequest('harness.api.call', { method: 'session.list' }))
          desktop.push(createRpcRequest('harness.api.call', { method: 'host.describe' }))
          await vi.waitFor(() => {
            expect(phone.send).toHaveBeenCalledOnce()
            expect(desktop.send).toHaveBeenCalledOnce()
          })
          expect(routers.get('connection-phone')!.handle).toHaveBeenCalledOnce()
          expect(routers.get('connection-desktop')!.handle).toHaveBeenCalledOnce()
          expect(phone.send).toHaveBeenCalledWith(
            expect.objectContaining({
              payload: expect.objectContaining({ params: { connectionId: 'connection-phone' } }),
            }),
          )
          expect(desktop.send).toHaveBeenCalledWith(
            expect.objectContaining({
              payload: expect.objectContaining({ params: { connectionId: 'connection-desktop' } }),
            }),
          )
        },
      },
      {
        name: 'keeps browser tabs independent and revokes all channels of one device',
        run: async () => {
          const routers = new Map<
            string,
            { handle: ReturnType<typeof vi.fn>; closePeerStreams: ReturnType<typeof vi.fn> }
          >()
          const controller = new ConnectionController(
            { isTrusted: () => true } as unknown as IdentityStore,
            (context) => {
              const router = {
                handle: vi.fn(async () => createRpcRequest('harness.api.call', {}) as RemoteMessage),
                closePeerStreams: vi.fn(async () => undefined),
              }
              routers.set(context.connectionId, router)
              return router as unknown as RpcRouter
            },
          )
          const firstPhone = fakeChannel('connection-phone-1', 'client-phone')
          const desktop = fakeChannel('connection-desktop', 'client-desktop')
          const nextPhone = fakeChannel('connection-phone-2', 'client-phone')
          await controller.accept(firstPhone)
          await controller.accept(desktop)
          await controller.accept(nextPhone)

          expect(firstPhone.close).not.toHaveBeenCalled()
          expect(routers.get('connection-phone-1')!.closePeerStreams).not.toHaveBeenCalled()
          expect(desktop.close).not.toHaveBeenCalled()
          expect(routers.get('connection-desktop')!.closePeerStreams).not.toHaveBeenCalled()
          expect(nextPhone.close).not.toHaveBeenCalled()
          expect(controller.connectionCount()).toBe(3)
          expect(controller.peerDeviceIds()).toEqual(['client-phone', 'client-desktop'])

          firstPhone.push(createRpcRequest('harness.api.call', { method: 'session.list' }))
          desktop.push(createRpcRequest('harness.api.call', { method: 'session.list' }))
          nextPhone.push(createRpcRequest('harness.api.call', { method: 'session.list' }))
          await vi.waitFor(() => {
            expect(firstPhone.send).toHaveBeenCalledOnce()
            expect(desktop.send).toHaveBeenCalledOnce()
            expect(nextPhone.send).toHaveBeenCalledOnce()
          })
          await controller.revoke('client-phone')
          expect(firstPhone.close).toHaveBeenCalledWith('DEVICE_REVOKED')
          expect(nextPhone.close).toHaveBeenCalledWith('DEVICE_REVOKED')
          expect(controller.peerDeviceIds()).toEqual(['client-desktop'])
        },
      },
      {
        name: 'delivers stream events only through the connection that opened the stream',
        run: async () => {
          const publishers = new Map<string, (message: RemoteMessage) => Promise<void>>()
          const controller = new ConnectionController(
            { isTrusted: () => true } as unknown as IdentityStore,
            (context, send) => {
              publishers.set(context.connectionId, send)
              return {
                handle: vi.fn(),
                closePeerStreams: vi.fn(async () => undefined),
              } as unknown as RpcRouter
            },
          )
          const phone = fakeChannel('connection-phone', 'client-phone')
          const desktop = fakeChannel('connection-desktop', 'client-desktop')
          await controller.accept(phone)
          await controller.accept(desktop)

          const phoneFrame = createRpcRequest('harness.api.call', { streamId: 'phone-stream' }) as RemoteMessage
          await publishers.get('connection-phone')!(phoneFrame)

          expect(phone.send).toHaveBeenCalledWith(phoneFrame)
          expect(desktop.send).not.toHaveBeenCalled()
        },
      },
      {
        name: 'closes only the connection named by a Server connection error',
        run: async () => {
          const routers = new Map<string, { closePeerStreams: ReturnType<typeof vi.fn> }>()
          const controller = new ConnectionController(
            { isTrusted: () => true } as unknown as IdentityStore,
            (context) => {
              const router = {
                handle: vi.fn(),
                closePeerStreams: vi.fn(async () => undefined),
              }
              routers.set(context.connectionId, router)
              return router as unknown as RpcRouter
            },
          )
          const phone = fakeChannel('connection-phone', 'client-phone')
          const desktop = fakeChannel('connection-desktop', 'client-desktop')
          await controller.accept(phone)
          await controller.accept(desktop)

          await expect(controller.closeConnection('connection-phone', 'CONNECTION_FAILED')).resolves.toBe(true)

          expect(phone.close).toHaveBeenCalledWith('CONNECTION_FAILED')
          expect(routers.get('connection-phone')!.closePeerStreams).toHaveBeenCalledOnce()
          expect(desktop.close).not.toHaveBeenCalled()
          expect(routers.get('connection-desktop')!.closePeerStreams).not.toHaveBeenCalled()
          expect(controller.connectionCount()).toBe(1)
          await expect(controller.closeConnection('missing')).resolves.toBe(false)
        },
      },
    ])
  }, 20000)

  it('returns a small RPC error instead of silently dropping an oversized response', async () => {
    const oversized = createRpcResponse('request-1', { value: 'x'.repeat(MAX_SECURE_MESSAGE_BYTES) })
    const logger = new SafeLogger({ warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() })
    vi.spyOn(logger, 'warn')
    const controller = new ConnectionController(
      { isTrusted: () => true } as unknown as IdentityStore,
      () => ({
        handle: vi.fn(async () => oversized),
        closePeerStreams: vi.fn(async () => undefined),
      } as unknown as RpcRouter),
      logger,
    )
    const channel = fakeChannel()
    await controller.accept(channel)

    channel.push(createRpcRequest('harness.api.call', { method: 'session.history' }))

    await vi.waitFor(() => expect(channel.send).toHaveBeenCalledOnce())
    expect(channel.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'rpc.error',
      payload: expect.objectContaining({
        code: 'RESPONSE_TOO_LARGE',
        retryable: true,
      }),
    }))
    expect(logger.warn).toHaveBeenCalledWith('host response exceeds secure channel', expect.objectContaining({
      endpoint: 'session.history',
      bytes: expect.any(Number),
      limit: MAX_SECURE_MESSAGE_BYTES,
    }))
    expect(channel.close).not.toHaveBeenCalled()
  })

  it.each(['LAN', 'P2P', 'TURN', 'Relay'] as const)('enables larger RPC responses after negotiation on %s', async mode => {
    let limit = MAX_SECURE_MESSAGE_BYTES
    const large = 'x'.repeat(MAX_SECURE_MESSAGE_BYTES + 1)
    const channel = Object.assign(fakeChannel(), {
      mode,
      enableLargeSecureMessages: () => { limit = NEGOTIATED_SECURE_MESSAGE_BYTES },
    })
    Object.defineProperty(channel, 'maxSecureMessageBytes', { get: () => limit })
    const controller = new ConnectionController(
      { isTrusted: () => true } as unknown as IdentityStore,
      context => {
        const router = new RpcRouter(
          undefined, undefined, undefined,
          { call: async () => ({ ok: true, value: large }), closeAll: async () => undefined } as never,
          undefined, undefined, undefined, undefined, undefined, undefined,
          undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
          undefined, context.enableLargeSecureMessages,
        )
        return router
      },
    )
    await controller.accept(channel)
    const request = { endpoint: 'session/page', payload: { args: {} } }
    channel.push(createRpcRequest('harness.remote.call', request))
    await vi.waitFor(() => expect(channel.send).toHaveBeenCalledTimes(1))
    expect(channel.send).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'rpc.error' }))
    channel.push(createRpcRequest('remote.secure.negotiate', { maxMessageBytes: NEGOTIATED_SECURE_MESSAGE_BYTES }))
    await vi.waitFor(() => expect(channel.send).toHaveBeenCalledTimes(2))
    expect(limit).toBe(NEGOTIATED_SECURE_MESSAGE_BYTES)
    channel.push(createRpcRequest('harness.remote.call', request))
    await vi.waitFor(() => expect(channel.send).toHaveBeenCalledTimes(3))
    expect(channel.send).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'rpc.response' }))
    await controller.close()
  })

  it('logs a warning with the requested endpoint when a response exceeds the secure message limit', async () => {
    const oversized = createRpcResponse('req-oversized', { value: 'x'.repeat(MAX_SECURE_MESSAGE_BYTES) })
    const logger = new SafeLogger({ warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() })
    vi.spyOn(logger, 'warn')
    const controller = new ConnectionController(
      { isTrusted: () => true } as unknown as IdentityStore,
      () => ({
        handle: vi.fn(async () => oversized),
        closePeerStreams: vi.fn(async () => undefined),
      } as unknown as RpcRouter),
      logger,
    )
    const channel = fakeChannel()
    await controller.accept(channel)

    channel.push(createRpcRequest('harness.remote.call', { endpoint: 'session/list', payload: { args: {} } }))

    await vi.waitFor(() => expect(channel.send).toHaveBeenCalledOnce())
    expect(logger.warn).toHaveBeenCalledWith('host response exceeds secure channel', {
      endpoint: 'session/list',
      bytes: expect.any(Number),
      limit: MAX_SECURE_MESSAGE_BYTES,
    })
    expect(channel.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'rpc.error',
      payload: expect.objectContaining({
        code: 'RESPONSE_TOO_LARGE',
      }),
    }))
  })

  describe('revocation and close serialization', () => {
    it('rejects an in-flight replacement when the peer is revoked during disconnect', async () => {
      const trusted = new Set(['client-1'])
      let releaseClosePeerStreams: (() => void) | undefined
      let markCloseStarted: (() => void) | undefined
      const closeStarted = new Promise<void>(resolve => { markCloseStarted = resolve })

      const createRouter = vi.fn((context: { connectionId: string }) => ({
        handle: vi.fn(),
        closePeerStreams: vi.fn(async () => {
          if (context.connectionId === 'connection-1') {
            markCloseStarted?.()
            await new Promise<void>(resolve => { releaseClosePeerStreams = resolve })
          }
        }),
      }) as unknown as RpcRouter)

      const controller = new ConnectionController(
        { isTrusted: (deviceId: string) => trusted.has(deviceId) } as unknown as IdentityStore,
        createRouter,
      )

      const conn1 = fakeChannel('connection-1', 'client-1')
      const conn2 = fakeChannel('connection-1', 'client-1')
      await controller.accept(conn1)
      expect(controller.connectionCount()).toBe(1)

      const acceptConn2 = controller.accept(conn2)
      await closeStarted

      // Revoke the peer while accept(conn2) is suspended in conn1.router.closePeerStreams()
      trusted.delete('client-1')
      let revokeSettled = false
      const revokePromise = controller.revoke('client-1').then(() => { revokeSettled = true })
      await Promise.resolve()
      expect(revokeSettled).toBe(false)

      releaseClosePeerStreams?.()

      await expect(acceptConn2).rejects.toMatchObject({
        code: 'PEER_IDENTITY_MISMATCH',
      })
      await expect(acceptConn2).rejects.toBeInstanceOf(ConnectionRejectedError)
      await revokePromise

      expect(conn1.close).toHaveBeenCalledWith('CONNECTION_REPLACED')
      expect(conn2.close).toHaveBeenCalledWith('PEER_IDENTITY_MISMATCH')
      expect(createRouter).toHaveBeenCalledTimes(1)
      expect(controller.connectionCount()).toBe(0)
      expect(controller.peerDeviceIds()).toEqual([])
    })

    it('serializes revoke behind queued accepts and leaves zero active connections for the revoked device', async () => {
      const trusted = new Set(['client-a', 'client-b'])
      let releaseSlowDisconnect: (() => void) | undefined
      let markSlowDisconnectStarted: (() => void) | undefined
      const slowDisconnectStarted = new Promise<void>(resolve => { markSlowDisconnectStarted = resolve })

      const createRouter = vi.fn((context: { connectionId: string }) => ({
        handle: vi.fn(),
        closePeerStreams: vi.fn(async () => {
          if (context.connectionId === 'conn-a-1' && !releaseSlowDisconnect) {
            markSlowDisconnectStarted?.()
            await new Promise<void>(resolve => { releaseSlowDisconnect = resolve })
          }
        }),
      }) as unknown as RpcRouter)

      const controller = new ConnectionController(
        { isTrusted: (deviceId: string) => trusted.has(deviceId) } as unknown as IdentityStore,
        createRouter,
      )

      const connA1 = fakeChannel('conn-a-1', 'client-a')
      const connA2 = fakeChannel('conn-a-1', 'client-a')
      const connB = fakeChannel('conn-b-1', 'client-b')
      await controller.accept(connA1)

      // Start a slow replacement for client-a, then queue client-b behind it
      const acceptA2 = controller.accept(connA2)
      await slowDisconnectStarted
      const acceptB = controller.accept(connB)

      // Revoke client-b while its accept is queued behind client-a's slow accept
      let revokeSettled = false
      const revokeB = controller.revoke('client-b').then(() => { revokeSettled = true })
      await Promise.resolve()
      expect(revokeSettled).toBe(false)

      releaseSlowDisconnect?.()
      await acceptA2
      await acceptB
      await revokeB

      expect(connB.close).toHaveBeenCalledWith('DEVICE_REVOKED')
      expect(controller.peerDeviceIds()).toEqual(['client-a'])
      expect(controller.connectionCount()).toBe(1)

      // Verify a rejected accept does not poison the queue for subsequent revoke/accept calls
      trusted.delete('client-b')
      const connB2 = fakeChannel('conn-b-2', 'client-b')
      await expect(controller.accept(connB2)).rejects.toBeInstanceOf(ConnectionRejectedError)
      await controller.revoke('client-a')
      expect(controller.connectionCount()).toBe(0)
    })

    it('rejects in-flight and queued accepts when close() is called without leaking routers or connections', async () => {
      let releaseClosePeerStreams: (() => void) | undefined
      let markCloseStarted: (() => void) | undefined
      const closeStarted = new Promise<void>(resolve => { markCloseStarted = resolve })

      const createRouter = vi.fn((context: { connectionId: string }) => ({
        handle: vi.fn(),
        closePeerStreams: vi.fn(async () => {
          if (context.connectionId === 'conn-1') {
            markCloseStarted?.()
            await new Promise<void>(resolve => { releaseClosePeerStreams = resolve })
          }
        }),
      }) as unknown as RpcRouter)

      const controller = new ConnectionController(
        { isTrusted: () => true } as unknown as IdentityStore,
        createRouter,
      )

      const conn1 = fakeChannel('conn-1', 'client-1')
      const conn2 = fakeChannel('conn-1', 'client-1')
      const conn3 = fakeChannel('conn-3', 'client-2')
      await controller.accept(conn1)

      const acceptInFlight = controller.accept(conn2)
      await closeStarted
      const acceptQueued = controller.accept(conn3)

      const closePromise = controller.close()
      releaseClosePeerStreams?.()

      await expect(acceptInFlight).rejects.toBeInstanceOf(ConnectionRejectedError)
      await expect(acceptInFlight).rejects.toMatchObject({ code: 'CONNECTION_CLOSED' })
      await expect(acceptQueued).rejects.toBeInstanceOf(ConnectionRejectedError)
      await expect(acceptQueued).rejects.toMatchObject({ code: 'CONNECTION_CLOSED' })
      await closePromise

      expect(conn2.close).toHaveBeenCalledWith('CONNECTION_CLOSED')
      expect(conn3.close).toHaveBeenCalledWith('CONNECTION_CLOSED')
      expect(createRouter).toHaveBeenCalledTimes(1)
      expect(controller.connectionCount()).toBe(0)
      expect(controller.peerDeviceIds()).toEqual([])
    })
  })

})

function fakeChannel(connectionId = 'connection-1', peerDeviceId = 'client-1'): AuthenticatedPeerChannel & { push(message: RemoteMessage): void } {
  let handler: (message: RemoteMessage) => void = () => undefined
  return {
    security: { protocol: 'Noise_IK_25519_ChaChaPoly_SHA256', connectionId, membershipId: 'membership-1' },
    peerDeviceId,
    peerIdentityKey: `key-${peerDeviceId}`,
    send: vi.fn(async () => undefined),
    close: vi.fn(async () => undefined),
    onMessage: vi.fn(next => { handler = next; return () => { handler = () => undefined } }),
    push: message => handler(message),
  }
}
