import { describe, expect, it, vi } from 'vitest'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import {
  PLUGIN_GRIND_CAPABILITY,
  PLUGIN_GRIND_RPC_METHOD,
  type RemotePluginAccessSummary,
} from '@ds-harness-remote/protocol'
import {
  GrindRemoteClient,
  getPluginAccessEntry,
  getPluginAccessStatus,
  isPluginAccessReady,
  probeRemoteHostFeatures,
  type RemoteClientCore,
} from '../src/index.js'

function mockClient(rpcImpl: (method: string, params: unknown) => Promise<unknown>): RemoteClientCore {
  return { rpc: vi.fn(rpcImpl) } as unknown as RemoteClientCore
}

describe('client-core pluginAccess and GrindRemoteClient', () => {
  it('distinguishes all pluginAccess states including legacy Hosts', async () => {
    const summary: RemotePluginAccessSummary = {
      plugins: [
        { id: 'ds-bot', installed: true, enabled: true, remoteEnabled: true, status: 'ready', capability: 'plugin.route.v1' },
        { id: 'grind', installed: true, enabled: true, remoteEnabled: false, status: 'host-auth-required', capability: PLUGIN_GRIND_CAPABILITY },
      ],
    }

    await runScenarios([
      {
        name: 'legacy Host without pluginAccess resolves to host-upgrade-required',
        run: () => {
          expect(getPluginAccessEntry({}, 'grind')).toBeUndefined()
          expect(getPluginAccessStatus({}, 'grind')).toBe('host-upgrade-required')
          expect(isPluginAccessReady({}, 'grind')).toBe(false)
        },
      },
      {
        name: 'reads ready and host-auth-required entries',
        run: () => {
          expect(getPluginAccessStatus({ pluginAccess: summary }, 'ds-bot')).toBe('ready')
          expect(isPluginAccessReady({ pluginAccess: summary }, 'ds-bot')).toBe(true)
          expect(getPluginAccessStatus({ pluginAccess: summary }, 'grind')).toBe('host-auth-required')
          expect(isPluginAccessReady({ pluginAccess: summary }, 'grind')).toBe(false)
          expect(getPluginAccessEntry(summary, 'grind')?.remoteEnabled).toBe(false)
        },
      },
      {
        name: 'unlisted plugin on modern Host resolves to not-installed',
        run: () => {
          expect(getPluginAccessStatus({ pluginAccess: summary }, 'unknown-plugin')).toBe('not-installed')
        },
      },
    ])
  })

  it('probeRemoteHostFeatures preserves pluginAccess on modern Hosts and omits it on legacy Hosts', async () => {
    const modernClient = mockClient(async () => ({
      capabilities: ['harness.remote.v3', 'plugin.route.v1', PLUGIN_GRIND_CAPABILITY],
      pluginAccess: {
        plugins: [
          { id: 'ds-bot', installed: true, enabled: true, remoteEnabled: true, status: 'ready', capability: 'plugin.route.v1' },
          { id: 'grind', installed: true, enabled: true, remoteEnabled: true, status: 'ready', capability: PLUGIN_GRIND_CAPABILITY },
        ],
      },
    }))
    const modernFeatures = await probeRemoteHostFeatures(modernClient)
    expect(modernFeatures.grindPlugin).toBe(true)
    expect(getPluginAccessStatus(modernFeatures, 'grind')).toBe('ready')

    const legacyClient = mockClient(async () => ({
      capabilities: ['harness.remote.v3', 'plugin.route.v1'],
    }))
    const legacyFeatures = await probeRemoteHostFeatures(legacyClient)
    expect(legacyFeatures.grindPlugin).toBeUndefined()
    expect(legacyFeatures.pluginAccess).toBeUndefined()
    expect(getPluginAccessStatus(legacyFeatures, 'grind')).toBe('host-upgrade-required')
  })

  it('GrindRemoteClient forwards GET/POST once and never replays failed mutations', async () => {
    const calls: Array<{ method: string; params: unknown }> = []
    const client = mockClient(async (method, params) => {
      calls.push({ method, params })
      const p = params as { method: string; path: string }
      if (p.path === '/diagnostic-tutor/course/start') {
        throw Object.assign(new Error('timeout'), { code: 'RPC_TIMEOUT' })
      }
      return { status: 200, json: { ok: true, topics: [] } }
    })

    const grind = new GrindRemoteClient(client)
    const getResult = await grind.get('/diagnostic-tutor/study/topics', { limit: '10' })
    expect(getResult).toEqual({ status: 200, json: { ok: true, topics: [] } })
    expect(calls[0]).toEqual({
      method: PLUGIN_GRIND_RPC_METHOD,
      params: { method: 'GET', path: '/diagnostic-tutor/study/topics', query: { limit: '10' } },
    })

    await expect(grind.post('/diagnostic-tutor/course/start', { topicId: 't-1' })).rejects.toThrow('timeout')
    // Strictly single-shot: no replay on mutation failure.
    expect(calls).toHaveLength(2)
  })
})
