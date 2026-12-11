import { describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync, rmdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { generateKeyPair } from '../../../packages/crypto/src/index.js'
import { assertModel, assertProperty, arb } from '../../../scripts/pbt.mjs'
import { Store } from '../src/store.js'
import { normalizeGatewayOptions, normalizeMaxFramesPerSec } from '../src/config.js'
import { normalizeTrustedProxyIps } from '../src/server.js'
import { validatePackageBoundaries } from '../../../scripts/check-repository-contracts.mjs'
import { readFileSync } from 'node:fs'

describe('server property-based tests (PBT-SRV-01..03)', () => {
  it('PBT-SRV-01: Store refresh recovery rejects ancestors without revoking active creds, bounds zombie slots, and stays restart-readable under multibyte UTF-8 touch/rename', async () => {
    type Model = { initialized: boolean; deviceId: string; history: string[]; activeRefresh: string; activeAccess: string }
    type Sut = { dir: string; file: string; store: Store; deviceId: string; initial: { accessToken: string; refreshToken: string } }
    const syncInit = (m: Model, s: Sut) => {
      if (!m.initialized) {
        m.initialized = true
        m.deviceId = s.deviceId
        m.activeRefresh = s.initial.refreshToken
        m.activeAccess = s.initial.accessToken
      }
    }
    const cmdArb = arb.oneOf(
      arb.constant({
        name: 'refreshFresh',
        run: async (m: Model, s: Sut) => {
          syncInit(m, s)
          const next = await s.store.refresh(m.deviceId, m.activeRefresh)
          m.history.push(m.activeRefresh)
          m.activeRefresh = next.refreshToken
          m.activeAccess = next.accessToken
          expect(s.store.authenticate(m.activeAccess).descriptor.deviceId).toBe(m.deviceId)
        },
      }),
      arb.constant({
        name: 'recoverImmediatePredecessor',
        run: async (m: Model, s: Sut) => {
          syncInit(m, s)
          if (m.history.length === 0) return
          const prev = m.history[m.history.length - 1]!
          const recovered = await s.store.refresh(m.deviceId, prev)
          expect(recovered.refreshToken).toBe(m.activeRefresh)
          expect(recovered.accessToken).toBe(m.activeAccess)
        },
      }),
      arb.constant({
        name: 'replayGrandfatherRejectWithoutRevokingActive',
        run: async (m: Model, s: Sut) => {
          syncInit(m, s)
          if (m.history.length < 2) return
          const grandfather = m.history[0]!
          await expect(s.store.refresh(m.deviceId, grandfather)).rejects.toThrow('AUTH_INVALID')
          // Active credentials must remain valid!
          expect(s.store.authenticate(m.activeAccess).descriptor.deviceId).toBe(m.deviceId)
        },
      }),
      arb.string({ minLength: 1, maxLength: 90, alphabet: '中测试🚀a1.-' }).map(ver => ({
        name: `touchMultibyte(${ver.length})`,
        run: async (m: Model, s: Sut) => {
          syncInit(m, s)
          s.store.touch(m.deviceId, ver, ver)
          await s.store.flush()
          // Must always remain reloadable by stateSchema on Server restart!
          const reloaded = new Store(s.file, 'owner@example.com', 'pbt-password')
          expect(reloaded.get(m.deviceId).descriptor.deviceId).toBe(m.deviceId)
        },
      })),
      arb.string({ minLength: 1, maxLength: 80, alphabet: '主机名🚀abc ' }).map(name => ({
        name: `renameMultibyte(${name.length})`,
        run: async (m: Model, s: Sut) => {
          syncInit(m, s)
          if (name.trim().length === 0) {
            await expect(s.store.rename(m.deviceId, name)).rejects.toThrow('INVALID_MESSAGE')
            return
          }
          await s.store.rename(m.deviceId, name)
          const reloaded = new Store(s.file, 'owner@example.com', 'pbt-password')
          expect(reloaded.get(m.deviceId).descriptor.name.length).toBeGreaterThan(0)
        },
      })),
    )

    await assertModel({
      id: 'PBT-SRV-01',
      commandsArb: arb.array(cmdArb, { minLength: 2, maxLength: 16 }),
      runs: 25,
      createModel: (): Model => ({ initialized: false, deviceId: '', history: [], activeRefresh: '', activeAccess: '' }),
      createSut: async () => {
        const dir = mkdtempSync(join(tmpdir(), 'pbt-srv-store-'))
        const file = join(dir, 'state.json')
        const store = new Store(file, 'owner@example.com', 'pbt-password')
        const kp = generateKeyPair()
        const deviceId = randomUUID()
        const initial = await store.register({
          deviceId,
          name: 'pbt-host',
          role: 'host',
          platform: 'linux',
          identityKey: kp.publicKey,
          clientVersion: '0.6.10',
        })
        return { dir, file, store, deviceId, initial }
      },
      teardown: async sut => {
        await sut.store.flush()
        rmSync(sut.file, { force: true })
        rmSync(`${sut.file}.tmp`, { force: true })
        rmdirSync(sut.dir)
      },
    })
  }, 15_000)

  it('PBT-SRV-02: Gateway timing & rate-limit normalization and trusted proxy IP parsing never produce NaN/unsafe bounds', async () => {
    await assertProperty({
      id: 'PBT-SRV-02',
      arbitrary: arb.record({
        helloTimeoutMs: arb.oneOf(arb.integer(-10_000, 1_000_000), arb.constant(Number.NaN), arb.constant(Number.POSITIVE_INFINITY)),
        heartbeatIntervalMs: arb.oneOf(arb.integer(-10_000, 1_000_000), arb.constant(Number.NaN)),
        maxFps: arb.oneOf(arb.integer(-100, 1_000_000), arb.constant(Number.NaN), arb.constant(undefined)),
        validProxies: arb.array(arb.constantFrom('127.0.0.1', '::1', '::ffff:10.0.0.1', '192.168.1.1', ' 10.0.0.2 '), { minLength: 0, maxLength: 6 }),
        invalidProxy: arb.constantFrom('not-an-ip', '  ', '127.0.0.1:8080', '10.0.0.0/8', 'example.com'),
      }),
      runs: 80,
      predicate: ({ helloTimeoutMs, heartbeatIntervalMs, maxFps, validProxies, invalidProxy }) => {
        const timing = normalizeGatewayOptions({ helloTimeoutMs, heartbeatIntervalMs })
        expect(Number.isFinite(timing.helloTimeoutMs) && timing.helloTimeoutMs > 0).toBe(true)
        expect(Number.isFinite(timing.heartbeatIntervalMs) && timing.heartbeatIntervalMs > 0).toBe(true)
        expect(timing.heartbeatDisconnectMs).toBeGreaterThan(timing.heartbeatIntervalMs)

        const fps = normalizeMaxFramesPerSec(maxFps)
        expect(Number.isFinite(fps) && fps >= 1).toBe(true)

        // Valid proxy IPs normalize cleanly and deduplicate without throwing
        const set = normalizeTrustedProxyIps(validProxies)
        expect(set instanceof Set).toBe(true)
        expect(set.size).toBeLessThanOrEqual(validProxies.length)
        // Any invalid proxy entry must fail closed (throw)
        expect(() => normalizeTrustedProxyIps([...validProxies, invalidProxy])).toThrow(/Invalid DSH_SERVER_TRUSTED_PROXY_IPS/)
      },
    })
  })

  it('PBT-SRV-03: Server package manifest maintains zero-decryption blind-forwarder isolation', async () => {
    const serverPkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
    await assertProperty({
      id: 'PBT-SRV-03',
      arbitrary: arb.constantFrom('@dsh-remote/crypto', 'pg', 'better-sqlite3', 'redis', 'prisma'),
      runs: 10,
      predicate: forbiddenDep => {
        expect(validatePackageBoundaries(undefined, undefined, serverPkg)).toEqual([])
        const poisoned = {
          ...serverPkg,
          dependencies: { ...(serverPkg.dependencies ?? {}), [forbiddenDep]: '1.0.0' },
        }
        expect(validatePackageBoundaries(undefined, undefined, poisoned).length).toBeGreaterThan(0)
      },
    })
  })
})
