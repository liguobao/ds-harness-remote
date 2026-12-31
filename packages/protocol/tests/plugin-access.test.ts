import { describe, expect, it } from 'vitest'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import {
  PLUGIN_GRIND_CAPABILITY,
  PLUGIN_GRIND_RPC_METHOD,
  computeRemotePluginAccessStatus,
  grindRouteCallParamsSchema,
  grindRouteCallResultSchema,
  harnessTransportDescriptionSchema,
  parseRemotePluginAccess,
  remotePluginAccessSchema,
  rpcMethods,
} from '../src/index.js'

describe('pluginAccess and Grind protocol contracts', () => {
  it('exports plugin.grind.v1 capability and registers plugin.grind.call RPC method', () => {
    expect(PLUGIN_GRIND_CAPABILITY).toBe('plugin.grind.v1')
    expect(rpcMethods).toContain(PLUGIN_GRIND_RPC_METHOD)
  })

  it('computes canonical read-only status from Host plugin flags', async () => {
    await runScenarios([
      {
        name: 'not-installed overrides enabled and remoteEnabled',
        run: () => {
          expect(computeRemotePluginAccessStatus({ installed: false, enabled: true, remoteEnabled: true })).toBe('not-installed')
        },
      },
      {
        name: 'disabled when installed but not enabled',
        run: () => {
          expect(computeRemotePluginAccessStatus({ installed: true, enabled: false, remoteEnabled: true })).toBe('disabled')
        },
      },
      {
        name: 'host-auth-required when installed and enabled but remoteEnabled is false',
        run: () => {
          expect(computeRemotePluginAccessStatus({ installed: true, enabled: true, remoteEnabled: false })).toBe('host-auth-required')
        },
      },
      {
        name: 'ready when installed, enabled, and remoteEnabled',
        run: () => {
          expect(computeRemotePluginAccessStatus({ installed: true, enabled: true, remoteEnabled: true })).toBe('ready')
        },
      },
    ])
  })

  it('parses pluginAccess tolerantly while preserving legacy Host omission', async () => {
    await runScenarios([
      {
        name: 'undefined returns undefined for legacy Hosts',
        run: () => {
          expect(parseRemotePluginAccess(undefined)).toBeUndefined()
          expect(parseRemotePluginAccess(null)).toBeUndefined()
        },
      },
      {
        name: 'malformed containers fail closed to undefined',
        run: () => {
          expect(parseRemotePluginAccess('invalid')).toBeUndefined()
          expect(parseRemotePluginAccess([])).toBeUndefined()
          expect(parseRemotePluginAccess({ plugins: 'not-an-array' })).toBeUndefined()
        },
      },
      {
        name: 'filters malformed entries and duplicate ids while keeping valid entries',
        run: () => {
          const parsed = parseRemotePluginAccess({
            plugins: [
              { id: 'ds-bot', installed: true, enabled: true, remoteEnabled: true, status: 'ready', capability: 'plugin.route.v1' },
              { id: 'ds-bot', installed: false, enabled: false, remoteEnabled: false, status: 'not-installed' },
              { id: 'bad', installed: true, enabled: true, remoteEnabled: true, status: 'unknown-status' },
              { id: 'grind', installed: true, enabled: true, remoteEnabled: false, status: 'host-auth-required', capability: 'plugin.grind.v1' },
            ],
          })
          expect(parsed).toEqual({
            plugins: [
              { id: 'ds-bot', installed: true, enabled: true, remoteEnabled: true, status: 'ready', capability: 'plugin.route.v1' },
              { id: 'grind', installed: true, enabled: true, remoteEnabled: false, status: 'host-auth-required', capability: 'plugin.grind.v1' },
            ],
          })
        },
      },
    ])
  })

  it('validates strict transport description and Grind RPC envelopes', async () => {
    await runScenarios([
      {
        name: 'legacy transport description without pluginAccess passes',
        run: () => {
          const parsed = harnessTransportDescriptionSchema.parse({
            capabilities: ['harness.remote.v3'],
          })
          expect(parsed.pluginAccess).toBeUndefined()
        },
      },
      {
        name: 'rejects prototype-polluting keys in Grind query and body',
        run: () => {
          const badQuery = JSON.parse('{"method":"GET","path":"/diagnostic-tutor/study/topics","query":{"__proto__":"1"}}')
          expect(() => grindRouteCallParamsSchema.parse(badQuery)).toThrow()
          const badConstructor = JSON.parse('{"method":"POST","path":"/diagnostic-tutor/course/start","body":{"constructor":"x"}}')
          expect(() => grindRouteCallParamsSchema.parse(badConstructor)).toThrow()
        },
      },
      {
        name: 'rejects unexpected keys in strict pluginAccess schema',
        run: () => {
          expect(() => remotePluginAccessSchema.parse({ plugins: [], extra: true })).toThrow()
        },
      },
      {
        name: 'accepts valid Grind JSON and binary result envelopes',
        run: () => {
          expect(grindRouteCallResultSchema.parse({ status: 200, json: { ok: true } })).toEqual({ status: 200, json: { ok: true } })
          expect(grindRouteCallResultSchema.parse({ status: 200, data: 'AQID', contentType: 'image/png' })).toEqual({
            status: 200,
            data: 'AQID',
            contentType: 'image/png',
          })
        },
      },
    ])
  })
})
