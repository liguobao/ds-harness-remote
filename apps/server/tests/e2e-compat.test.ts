import { mkdtemp } from 'node:fs/promises'
import { createServer as createNetServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createRemoteServer } from '../src/server.js'
import { ClientConnection } from '../../../packages/plugin/src/client-connection.js'
import { resolveConfig } from '../../../packages/plugin/src/config.js'
import { ConnectionController } from '../../../packages/plugin/src/connection-controller.js'
import { HarnessRemoteBridge } from '../../../packages/plugin/src/harness-remote-bridge.js'
import { IdentityStore } from '../../../packages/plugin/src/identity-store.js'
import { SafeLogger } from '../../../packages/plugin/src/logging.js'
import { RpcRouter } from '../../../packages/plugin/src/rpc-router.js'
import { ClientServerApi, HostServerApi } from '../../../packages/plugin/src/server-api.js'
import { ServerCredentialStore } from '../../../packages/plugin/src/server-credentials.js'
import { HostServerConnection } from '../../../packages/plugin/src/server-connection.js'
import { websocketUrl } from '../../../packages/plugin/src/client-runtime-contract.js'
import { AdaptiveTransport } from '../../../packages/webrtc/src/index.js'
import { RemoteClientCore } from '../../../packages/client-core/src/index.js'

vi.mock('expo', () => ({ requireOptionalNativeModule: () => undefined }))

const ACCOUNT = 'e2e@example.test'
const PASSWORD = 'e2e-password-123'
const CAPABILITIES = ['harness.remote.v1', 'workspace.upload.v1']
const MARKER = 'e2e-session-list-marker'

async function freePort(): Promise<number> {
  const probe = createNetServer()
  await new Promise<void>(resolve => probe.listen(0, '127.0.0.1', resolve))
  const address = probe.address()
  if (address === null || typeof address === 'string') throw new Error('no port')
  const port = address.port
  await new Promise<void>((resolve, reject) => probe.close(error => error ? reject(error) : resolve()))
  return port
}

async function waitFor<T>(promise: Promise<T>, timeoutMs = 15_000): Promise<T> {
  return await Promise.race([promise, new Promise<T>((_, reject) => setTimeout(() => reject(new Error('E2E timeout')), timeoutMs))])
}

function logger(): SafeLogger {
  const ignore = (): void => undefined
  return new SafeLogger({ debug: ignore, info: ignore, warn: ignore, error: ignore }, 'error')
}

describe('Remote cross-version transport E2E', () => {
  const cleanups: Array<() => Promise<void>> = []
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup().catch(() => undefined)
  })

  it('connects a real Server and Host with the HostC and App transport cores', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-remote-e2e-'))
    const port = await freePort()
    const baseUrl = `http://127.0.0.1:${port}`
    const server = createRemoteServer({
      account: ACCOUNT,
      password: PASSWORD,
      dataFile: join(root, 'server-state.json'),
      publicUrl: baseUrl,
      logLevel: 'error',
    })
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error): void => { reject(error) }
      server.server.once('error', onError)
      server.server.listen(port, '127.0.0.1', () => {
        server.server.off('error', onError)
        resolve()
      })
    })
    cleanups.push(async () => { await server.close() })

    const hostDir = join(root, 'host')
    const hostIdentities = new IdentityStore({ directory: hostDir, role: 'host' })
    const hostIdentity = await hostIdentities.loadOrCreate('e2e-host')
    const hostApi = new HostServerApi(baseUrl, new ServerCredentialStore(hostDir))
    hostApi.bindIdentity(hostIdentity)
    await hostApi.authorizeWithAccount(hostIdentity, ACCOUNT, PASSWORD)

    const hostcDir = join(root, 'hostc')
    const hostcIdentities = new IdentityStore({ directory: hostcDir, role: 'client' })
    const hostcIdentity = await hostcIdentities.loadOrCreate('e2e-hostc')
    const hostcApi = new ClientServerApi(baseUrl, new ServerCredentialStore(hostcDir))
    hostcApi.bindIdentity(hostcIdentity)
    await hostcApi.authorizeWithAccount(hostcIdentity, ACCOUNT, PASSWORD)

    const appDir = join(root, 'app')
    const appIdentities = new IdentityStore({ directory: appDir, role: 'client' })
    const appIdentity = await appIdentities.loadOrCreate('e2e-app')
    const appApi = new ClientServerApi(baseUrl, new ServerCredentialStore(appDir))
    appApi.bindIdentity(appIdentity)
    await appApi.authorizeWithAccount(appIdentity, ACCOUNT, PASSWORD)

    for (const identity of [hostcIdentity, appIdentity]) {
      const peer = await hostApi.deviceFor(identity.deviceId)
      await hostIdentities.trustPeer({
        deviceId: peer.deviceId,
        name: peer.name,
        platform: peer.platform,
        publicKey: peer.identityKey,
        membershipId: peer.membershipId,
      })
    }

    const observed: string[] = []
    const gateway = {
      supportsCarrier: true,
      async dispatch(endpoint: string) {
        observed.push(endpoint)
        if (endpoint === 'session/list') return { ok: true as const, value: { marker: MARKER, items: [] } }
        return { ok: false as const, error: { code: 'METHOD_NOT_FOUND', message: 'not implemented in E2E host', details: {} } }
      },
      async open() { throw new Error('not used') },
      failure(error: unknown) { return { code: 'INTERNAL', message: String(error), details: {} } },
    }
    const hostConfig = resolveConfig({
      serverUrl: baseUrl, deviceName: 'e2e-host', role: 'host', forceRelay: true, reconnect: false,
      codex: { enabled: false }, acp: { enabled: false }, logLevel: 'error',
    })
    const bridge = new HarnessRemoteBridge(gateway as never, async () => undefined, logger(), '0.2.3-alpha.3')
    const router = new RpcRouter(128, logger(), undefined, bridge, () => CAPABILITIES)
    const connections = new ConnectionController(hostIdentities, () => router)
    let markOnline!: () => void
    const online = new Promise<void>(resolve => { markOnline = resolve })
    const hostConnection = new HostServerConnection(
      hostConfig, hostIdentity, hostIdentities, hostApi, connections, logger(),
      undefined, undefined, () => CAPABILITIES, '0.2.3-alpha.3', markOnline,
    )
    hostConnection.start()
    cleanups.push(async () => { await hostConnection.stop(); await connections.close() })
    await waitFor(online)

    const clientConfig = resolveConfig({
      serverUrl: baseUrl, deviceName: 'e2e-hostc', role: 'client', forceRelay: true, reconnect: false,
      codex: { enabled: false }, acp: { enabled: false }, logLevel: 'error',
    })
    const clientContext = {
      connectionProgressRun: 0, connectionProgress: undefined,
      requireIdentity: () => hostcIdentity, server: hostcApi, config: clientConfig,
      rtcFactoryProvider: async () => undefined, logger: logger(), identities: hostcIdentities,
    }
    const hostc = new ClientConnection(clientContext as never)
    const connected = await waitFor(hostc.connect(hostIdentity.deviceId), 20_000)
    const hostcResult = await connected.client.rpc<{ ok: boolean; value: { marker: string } }>('harness.remote.call', {
      endpoint: 'session/list', payload: { args: {} },
    })
    expect(hostcResult).toMatchObject({ ok: true, value: { marker: MARKER } })
    await connected.client.close()

    const token = await appApi.authenticate()
    const hostPeer = await appApi.deviceFor(hostIdentity.deviceId)
    const appTransport = new AdaptiveTransport(websocketUrl(baseUrl), {
      role: 'client',
      deviceId: appIdentity.deviceId,
      accessToken: token.accessToken,
      refreshAccessToken: async () => (await appApi.authenticate()).accessToken,
      targetDeviceId: hostIdentity.deviceId,
      capabilities: ['transport.relay', 'transport.relay.attach', 'harness.api.v1'],
      forceRelay: true,
      preferredTransports: ['relay'],
    })
    // This is the App's real transport core under Node, not the App UI/device tier.
    const { SecureTransport } = await import('../../../packages/app-core/src/services/secure-transport.js')
    const appSecure = new SecureTransport(appTransport, { ...appIdentity, platform: 'android' }, {
      deviceId: hostPeer.deviceId,
      name: hostPeer.name,
      platform: hostPeer.platform,
      identityKey: hostPeer.identityKey,
      membershipId: hostPeer.membershipId,
      online: true,
      trusted: true,
      fingerprint: '',
    })
    const appCore = new RemoteClientCore(appSecure)
    await waitFor(appCore.connect(), 20_000)
    const appResult = await appCore.rpc<{ ok: boolean; value: { marker: string } }>('harness.remote.call', {
      endpoint: 'session/list', payload: { args: {} },
    })
    expect(appResult).toMatchObject({ ok: true, value: { marker: MARKER } })
    let appClosed = false
    appCore.onClose(() => { appClosed = true })
    await hostConnection.stop()
    await vi.waitFor(() => expect(appClosed).toBe(true), { timeout: 5_000 })
    await expect(appCore.rpc('harness.remote.call', {
      endpoint: 'session/list', payload: { args: {} },
    })).rejects.toBeInstanceOf(Error)
    await appCore.close()
    await appTransport.close()
    expect(observed).toContain('session/list')
    expect(hostConnection.isOnline()).toBe(false)
  }, 90_000)
})
