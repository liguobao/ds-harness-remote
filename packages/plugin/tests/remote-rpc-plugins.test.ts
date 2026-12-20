import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it } from 'vitest'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import { entryConfigSchema, resolveConfig } from '../src/config.js'
import { RemoteRpcCatalog, RemoteRpcPolicy } from '../src/remote-rpc-plugins.js'

const packageName = '@sample/usage'
const endpoint = 'usageMonitor/getUsage'
const grant = { packageName, endpoints: [endpoint] }

describe('Host plugin RPC ownership', () => {
  it('intersects generated direct methods with the live provider and the user-approved snapshot', async () => {
    const ctx = new Context()
    const descriptor = {
      id: `${packageName}#${endpoint}`, service: 'usageStats', namespace: 'usageMonitor',
      method: 'getUsage', invocation: { kind: 'direct' },
    }
    const method = (name: string) => ({ ...descriptor, method: name, id: `${packageName}#usageMonitor/${name}` })
    const descriptors = [
      descriptor,
      { ...method('stream'), mode: 'stream' },
      { ...method('upload'), uplink: {} },
      { ...method('scoped'), invocation: { kind: 'context' } },
      { ...method('alias'), id: 'other#usageMonitor/alias' },
      { ...method('orphan'), id: 'no-package' },
      { ...method('update'), namespace: 'settings', id: `${packageName}#settings/update` },
    ]
    const options = { name: packageName, disabled: false }
    const services = [{ key: descriptor.service, members: descriptors.map(d => ({ kind: 'method', name: d.method })) }]
    ctx.provide('typertGateway', {})
    ctx.provide('typert', {
      local: {
        list: () => descriptors,
        get: (key: string) => descriptors.find(d => `${d.namespace}/${d.method}` === key),
      },
      getPackage: () => ({ model: { services } }),
    })
    ctx.provide('loader', {
      locate: (fiber: unknown) => fiber === ctx.fiber ? 'include:sample' : undefined,
      resolve: () => ({ options }),
    })
    const remove = ctx.provide('usageStats', {})
    try {
      const catalog = new RemoteRpcCatalog(ctx)
      const policy = new RemoteRpcPolicy(['legacy/read'], [grant], catalog)
      expect(catalog.list()).toEqual([grant])
      expect(policy.has(endpoint)).toBe(true)
      descriptors.push(method('getBalance'))
      expect(catalog.list()).toEqual([grant])
      services[0]!.members.push({ kind: 'method', name: 'getBalance' })
      expect(catalog.list()[0]?.endpoints).toContain('usageMonitor/getBalance')
      expect(policy.has('usageMonitor/getBalance')).toBe(false)
      options.disabled = true
      expect(policy.has(endpoint)).toBe(false)
      options.disabled = false
      options.name = 'replacement'
      expect(catalog.list()).toEqual([])
      descriptor.id = 'replacement#' + endpoint
      expect(catalog.ownerOf(endpoint)).toBe('replacement')
      expect(policy.has(endpoint)).toBe(false)
      await remove()
      expect(catalog.list()).toEqual([])
      expect(policy.has('legacy/read')).toBe(true)
      expect(new RemoteRpcPolicy([], [grant]).has(endpoint)).toBe(false)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('rejects invalid stored plugin grants without discarding unrelated settings', async () => {
    const invalid = [
      [grant, grant],
      [{ ...grant, endpoints: ['session/list'] }],
      [{ ...grant, packageName: '@deepseek-ai/builtin' }],
      [{ ...grant, endpoints: ['other/*'] }],
      [grant, { ...grant, packageName: 'another' }],
      [{ ...grant, endpoints: Array.from({ length: 65 }, (_, i) => 'other/m' + i) }],
    ]
    await runScenarios(invalid.map((remoteRpcPluginGrants, index) => ({
      name: `invalid stored grants ${index}`,
      run() {
        const config = entryConfigSchema({ remoteRpcPluginGrants, terminal: { enabled: false } })
        expect(resolveConfig(config, {})).toMatchObject({ remoteRpcPluginGrants: [], terminal: { enabled: false } })
      },
    })))
    expect(resolveConfig(entryConfigSchema({ remoteRpcPluginGrants: [grant] }), {}).remoteRpcPluginGrants).toEqual([grant])
  })
})
