import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { HostPluginRuntime } from '../../packages/plugin/src/service.js'
import { ClientConnection } from '../../packages/plugin/src/client-connection.js'
import { resolveConfig } from '../../packages/plugin/src/config.js'
import { IdentityStore } from '../../packages/plugin/src/identity-store.js'
import { SafeLogger } from '../../packages/plugin/src/logging.js'
import { ClientServerApi, HostServerApi } from '../../packages/plugin/src/server-api.js'
import { ServerCredentialStore } from '../../packages/plugin/src/server-credentials.js'

const MARKER = 'e2e-session-list-marker'
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
function log(message: string): void { process.stdout.write(`${message}\n`) }
function logger(): SafeLogger { return new SafeLogger((level, message) => { if (level === 'error') process.stderr.write(`${message}\n`) }, 'error') }
function requireEnv(name: string): string { const value = process.env[name]; if (value === undefined || value === '') throw new Error(`Missing ${name}`); return value }

function fakeGateway() {
  return {
    supportsCarrier: true,
    async dispatch(endpoint: string, payload: unknown) {
      const args = payload && typeof payload === 'object' ? (payload as { args?: Record<string, unknown> }).args : undefined
      if (endpoint === 'session/list' && args?.__remoteCapabilityProbe === true) {
        return { ok: false as const, error: { code: 'gateway/arguments-invalid', message: 'capability probe', details: {} } }
      }
      if (endpoint === 'session/list') return { ok: true as const, value: { marker: MARKER, items: [] } }
      return { ok: false as const, error: { code: 'gateway/invocation-unavailable', message: 'not implemented in E2E host', details: {} } }
    },
    async open() { throw new Error('not used') },
    failure(error: unknown) { return { code: 'INTERNAL', message: String(error), details: {} } },
  }
}

async function runHost(): Promise<void> {
  const serverUrl = requireEnv('E2E_SERVER_URL')
  const account = requireEnv('E2E_ACCOUNT')
  const password = requireEnv('E2E_PASSWORD')
  const stateDir = requireEnv('E2E_STATE_DIR')
  const controlDir = requireEnv('E2E_CONTROL_DIR')
  await mkdir(stateDir, { recursive: true })
  const identities = new IdentityStore({ directory: stateDir, role: 'host' })
  const identity = await identities.loadOrCreate(process.env.E2E_HOST_NAME ?? 'e2e-host')
  const api = new HostServerApi(serverUrl, new ServerCredentialStore(stateDir))
  api.bindIdentity(identity)
  await api.authorizeWithAccount(identity, account, password)
  const config = resolveConfig({ serverUrl, deviceName: identity.name, role: 'host', forceRelay: true, reconnect: false, codex: { enabled: false }, acp: { enabled: false }, logLevel: 'error' })
  const runtime = new HostPluginRuntime(config, identities, logger(), fakeGateway() as never)
  await runtime.start()
  await writeFile(join(controlDir, 'host.json'), JSON.stringify({ deviceId: identity.deviceId, name: identity.name, publicKey: identity.publicKey }))
  let stopped = false
  const trust = setInterval(() => {
    void (async () => {
      try {
        for (const device of await api.listDevices()) {
          if (device.deviceId === identity.deviceId) continue
          const peer = await api.deviceFor(device.deviceId)
          if (peer.role !== 'client') continue
          if (identities.trustedPeer(peer.deviceId)?.publicKey === peer.identityKey) continue
          await identities.trustPeer({ deviceId: peer.deviceId, name: peer.name, platform: peer.platform, publicKey: peer.identityKey, membershipId: peer.membershipId })
        }
      } catch { /* host may not be authenticated yet; retry */ }
    })()
  }, 1_000)
  while (!runtime.hostStatus().online && !stopped) await sleep(100)
  if (!runtime.hostStatus().online) throw new Error('Host did not come online')
  await writeFile(join(controlDir, 'host-ready.json'), JSON.stringify({ deviceId: identity.deviceId }))
  log(JSON.stringify({ ready: true, role: 'host', deviceId: identity.deviceId }))
  await new Promise<void>(resolve => { process.once('SIGTERM', resolve); process.once('SIGINT', resolve); process.once('SIGHUP', resolve) })
  stopped = true
  clearInterval(trust)
  await runtime.close().catch(() => undefined)
  api.close()
}

async function runClient(): Promise<void> {
  const serverUrl = requireEnv('E2E_SERVER_URL')
  const account = requireEnv('E2E_ACCOUNT')
  const password = requireEnv('E2E_PASSWORD')
  const stateDir = requireEnv('E2E_STATE_DIR')
  const controlDir = requireEnv('E2E_CONTROL_DIR')
  const hostId = requireEnv('E2E_HOST_ID')
  const resultPath = join(controlDir, 'client-result.json')
  await mkdir(stateDir, { recursive: true })
  const identities = new IdentityStore({ directory: stateDir, role: 'client' })
  const identity = await identities.loadOrCreate(process.env.E2E_CLIENT_NAME ?? 'e2e-hostc')
  const api = new ClientServerApi(serverUrl, new ServerCredentialStore(stateDir))
  api.bindIdentity(identity)
  const config = resolveConfig({ serverUrl, deviceName: identity.name, role: 'client', forceRelay: true, reconnect: false, codex: { enabled: false }, acp: { enabled: false }, logLevel: 'error' })
  try {
    await api.authorizeWithAccount(identity, account, password)
    let lastError: unknown
    for (let attempt = 0; attempt < 12; attempt += 1) {
      try {
        const context = { connectionProgressRun: 0, connectionProgress: undefined, requireIdentity: () => identity, server: api, config, rtcFactoryProvider: async () => undefined, logger: logger(), identities }
        const connected = await new ClientConnection(context as never).connect(hostId)
        const value = await connected.client.rpc('harness.remote.call', { endpoint: 'session/list', payload: { args: {} } })
        await writeFile(resultPath, JSON.stringify({ ok: true, value, clientVersion: process.env.E2E_VERSION }))
        await connected.client.close().catch(() => undefined)
        api.close()
        return
      } catch (error) {
        lastError = error
        await sleep(250)
      }
    }
    throw lastError ?? new Error('client did not connect')
  } catch (error) {
    await writeFile(resultPath, JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error), code: error && typeof error === 'object' && 'code' in error ? String(error.code) : undefined, clientVersion: process.env.E2E_VERSION }))
    api.close()
    process.exitCode = 1
  }
}

const role = process.env.E2E_ROLE
await (role === 'host' ? runHost() : role === 'client' ? runClient() : Promise.reject(new Error('E2E_ROLE must be host or client')))
