/**
 * Conformance tests for the「连接方式」preference mapping (`net/TransportPreference.ets`):
 * the three modes Android ships (auto / TURN-first / server Relay only) must translate into
 * the exact `connect.request.preferredTransports`, relay-first and in-band-upgrade flags the
 * connection state machine consumes.
 *
 * The ETS source cannot be imported by Node directly, so esbuild transpiles the real file on
 * the fly. This module has no `@kit.*` imports, so no HarmonyOS stub is needed.
 */
import { build } from 'esbuild'
import { rmSync, writeFileSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { dirname, join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

const here = dirname(fileURLToPath(import.meta.url))
const etsRoot = join(here, '..', 'entry', 'src', 'main', 'ets')
const entryPath = join(here, '.transport-preference-entry.ts')
const bundlePath = join(here, '.transport-preference-bundle.mjs')

interface TransportPlanLike {
  preferredTransports: string[]
  relayFirst: boolean
  liveUpgrade: boolean
  useRtc: boolean
  iceTransportPolicy: string
}

interface TransportPreferenceModule {
  TRANSPORT_AUTO: number
  TRANSPORT_TURN: number
  TRANSPORT_RELAY: number
  normalizeTransportPreference(value: number): number
  transportPlan(preference: number, bridgeReady: boolean): TransportPlanLike
}

let preference!: TransportPreferenceModule

beforeAll(async () => {
  writeFileSync(
    entryPath,
    `export * from ${JSON.stringify(join(etsRoot, 'net', 'TransportPreference.ets'))}\n`,
    'utf8'
  )
  try {
    const result = await build({
      entryPoints: [entryPath],
      bundle: true,
      format: 'esm',
      write: false,
      platform: 'neutral',
      loader: { '.ets': 'ts' },
      resolveExtensions: ['.ets', '.ts', '.js']
    })
    writeFileSync(bundlePath, result.outputFiles[0].text, 'utf8')
  } finally {
    rmSync(entryPath, { force: true })
  }
  preference = (await import(pathToFileURL(bundlePath).href)) as TransportPreferenceModule
})

afterAll(() => {
  rmSync(bundlePath, { force: true })
})

describe('connection mode constants', () => {
  it('keeps the Android numbering so persisted values stay readable', () => {
    expect(preference.TRANSPORT_AUTO).toBe(0)
    expect(preference.TRANSPORT_TURN).toBe(1)
    expect(preference.TRANSPORT_RELAY).toBe(2)
  })
})

describe('normalizeTransportPreference', () => {
  it('passes known modes through', () => {
    expect(preference.normalizeTransportPreference(0)).toBe(0)
    expect(preference.normalizeTransportPreference(1)).toBe(1)
    expect(preference.normalizeTransportPreference(2)).toBe(2)
  })

  it('falls back to automatic for out-of-range or corrupt values', () => {
    for (const value of [-1, 3, 99, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(preference.normalizeTransportPreference(value)).toBe(0)
    }
  })
})

describe('automatic mode', () => {
  it('declares the full ladder and upgrades in band when the RTC bridge is ready', () => {
    const plan = preference.transportPlan(0, true)
    expect(plan.preferredTransports).toEqual(['lan', 'p2p', 'turn', 'relay'])
    expect(plan.relayFirst).toBe(true)
    expect(plan.liveUpgrade).toBe(true)
    expect(plan.useRtc).toBe(true)
    expect(plan.iceTransportPolicy).toBe('all')
  })

  it('stays on the relay data plane without upgrading when no bridge is ready', () => {
    const plan = preference.transportPlan(0, false)
    expect(plan.preferredTransports).toEqual(['lan', 'p2p', 'turn', 'relay'])
    expect(plan.relayFirst).toBe(false)
    expect(plan.liveUpgrade).toBe(false)
    expect(plan.useRtc).toBe(true)
    expect(plan.iceTransportPolicy).toBe('all')
  })
})

describe('TURN-first mode', () => {
  it('negotiates RTC before authentication and never upgrades in band', () => {
    const plan = preference.transportPlan(1, true)
    expect(plan.preferredTransports).toEqual(['turn', 'relay'])
    expect(plan.relayFirst).toBe(false)
    expect(plan.liveUpgrade).toBe(false)
    expect(plan.useRtc).toBe(true)
    expect(plan.iceTransportPolicy).toBe('relay')
  })

  it('ignores bridge readiness when choosing the relay-first flag', () => {
    const plan = preference.transportPlan(1, false)
    expect(plan.relayFirst).toBe(false)
    expect(plan.liveUpgrade).toBe(false)
    expect(plan.useRtc).toBe(true)
    expect(plan.iceTransportPolicy).toBe('relay')
  })
})

describe('server-relay-only mode', () => {
  it('offers relay only and touches no WebRTC', () => {
    const plan = preference.transportPlan(2, true)
    expect(plan.preferredTransports).toEqual(['relay'])
    expect(plan.relayFirst).toBe(true)
    expect(plan.liveUpgrade).toBe(false)
    expect(plan.useRtc).toBe(false)
  })

  it('behaves the same without an RTC bridge', () => {
    const plan = preference.transportPlan(2, false)
    expect(plan.preferredTransports).toEqual(['relay'])
    expect(plan.relayFirst).toBe(true)
    expect(plan.useRtc).toBe(false)
  })
})

describe('immutability of the exported tables', () => {
  it('hands each plan its own transport list', () => {
    const first = preference.transportPlan(0, true)
    const second = preference.transportPlan(0, true)
    first.preferredTransports.push('injected')
    expect(second.preferredTransports).toEqual(['lan', 'p2p', 'turn', 'relay'])
  })
})
