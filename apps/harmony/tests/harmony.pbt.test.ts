import { build } from 'esbuild'
import { rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { assertProperty, arb } from '../../../scripts/pbt.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const etsRoot = join(here, '..', 'entry', 'src', 'main', 'ets')
const entryPath = join(here, '.harmony-pbt-entry.ts')
const bundlePath = join(here, '.harmony-pbt-bundle.mjs')

interface HarmonyBundle {
  TRANSPORT_AUTO: number
  TRANSPORT_TURN: number
  TRANSPORT_RELAY: number
  normalizeTransportPreference(v: number): number
  transportPlan(pref: number, bridgeReady: boolean): {
    preferredTransports: string[]
    relayFirst: boolean
    liveUpgrade: boolean
    useRtc: boolean
    iceTransportPolicy: string
  }
  toBase64Url(bytes: Uint8Array): string
  fromBase64Url(encoded: string): Uint8Array
}

let harmony!: HarmonyBundle

beforeAll(async () => {
  writeFileSync(
    entryPath,
    [
      `export * from ${JSON.stringify(join(etsRoot, 'net', 'TransportPreference.ets'))}`,
      `export { toBase64Url, fromBase64Url } from ${JSON.stringify(join(etsRoot, 'crypto', 'Bytes.ets'))}`,
    ].join('\n') + '\n',
    'utf8',
  )
  await build({
    entryPoints: [entryPath],
    bundle: true,
    format: 'esm',
    platform: 'node',
    outfile: bundlePath,
    loader: { '.ets': 'ts' },
    plugins: [{
      name: 'harmony-kit-stub',
      setup(b) {
        b.onResolve({ filter: /^@kit\./ }, () => ({ path: 'kit-stub', namespace: 'kit-stub' }))
        b.onLoad({ filter: /.*/, namespace: 'kit-stub' }, () => ({
          contents: 'export const cryptoFramework = { createRandom: () => ({ generateRandomSync: n => ({ data: new Uint8Array(n) }) }) }; export default {};',
        }))
      },
    }],
  })
  harmony = await import(pathToFileURL(bundlePath).href) as HarmonyBundle
})

afterAll(() => {
  rmSync(entryPath, { force: true })
  rmSync(bundlePath, { force: true })
})

describe('harmony property-based tests (PBT-HM-01..03)', () => {
  it('PBT-HM-01: HarmonyOS transport preference normalization and plan invariants hold for all integer inputs', async () => {
    await assertProperty({
      id: 'PBT-HM-01',
      arbitrary: arb.record({
        rawPref: arb.integer(-10, 20),
        bridgeReady: arb.boolean(),
      }),
      runs: 80,
      predicate: ({ rawPref, bridgeReady }) => {
        const norm = harmony.normalizeTransportPreference(rawPref)
        expect([harmony.TRANSPORT_AUTO, harmony.TRANSPORT_TURN, harmony.TRANSPORT_RELAY]).toContain(norm)
        const plan = harmony.transportPlan(rawPref, bridgeReady)
        expect(plan.preferredTransports.length).toBeGreaterThan(0)
        expect(plan.preferredTransports).toContain('relay')
        if (norm === harmony.TRANSPORT_RELAY) {
          expect(plan.useRtc).toBe(false)
          expect(plan.relayFirst).toBe(true)
          expect(plan.liveUpgrade).toBe(false)
          expect(plan.preferredTransports).toEqual(['relay'])
        } else if (norm === harmony.TRANSPORT_TURN) {
          expect(plan.useRtc).toBe(true)
          expect(plan.relayFirst).toBe(false)
          expect(plan.liveUpgrade).toBe(false)
          expect(plan.iceTransportPolicy).toBe('relay')
          expect(plan.preferredTransports).toEqual(['turn', 'relay'])
        } else {
          expect(plan.useRtc).toBe(true)
          expect(plan.relayFirst).toBe(bridgeReady)
          expect(plan.liveUpgrade).toBe(bridgeReady)
          expect(plan.iceTransportPolicy).toBe('all')
        }
      },
    })
  })

  it('PBT-HM-02: ArkTS Bytes base64url round-trips arbitrary byte arrays identically to Node', async () => {
    await assertProperty({
      id: 'PBT-HM-02',
      arbitrary: arb.uint8Array({ minLength: 0, maxLength: 1024 }),
      runs: 80,
      predicate: bytes => {
        const b64 = harmony.toBase64Url(bytes)
        expect(b64).toBe(Buffer.from(bytes).toString('base64url'))
        expect(harmony.fromBase64Url(b64)).toEqual(bytes)
      },
    })
  })

  it('PBT-HM-03: Transport preference plan is idempotent under repeated normalization', async () => {
    await assertProperty({
      id: 'PBT-HM-03',
      arbitrary: arb.record({
        rawPref: arb.integer(-100, 100),
        bridgeReady: arb.boolean(),
      }),
      runs: 60,
      predicate: ({ rawPref, bridgeReady }) => {
        const n1 = harmony.normalizeTransportPreference(rawPref)
        const n2 = harmony.normalizeTransportPreference(n1)
        expect(n2).toBe(n1)
        expect(harmony.transportPlan(n1, bridgeReady)).toEqual(harmony.transportPlan(rawPref, bridgeReady))
      },
    })
  })
})
