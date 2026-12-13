import { readFileSync } from 'node:fs'
import { build } from 'esbuild'
import { fileURLToPath } from 'node:url'
import { expect, it, vi } from 'vitest'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'

it('selects only verified shared routes for Harmony control and TURN', async () => {
  const result = await build({
    entryPoints: [fileURLToPath(new URL('../entry/src/main/ets/net/ServerApi.ets', import.meta.url))],
    bundle: true, format: 'esm', write: false, platform: 'neutral',
    loader: { '.ets': 'ts' }, resolveExtensions: ['.ets', '.ts'],
    plugins: [{
      name: 'kit-stubs',
      setup(builder) {
        builder.onResolve({ filter: /^@kit\./ }, args => ({ path: args.path, namespace: 'kit' }))
        builder.onLoad({ filter: /.*/, namespace: 'kit' }, () => ({ contents: 'export const http = {}, bundleManager = {}, url = { URL: { parseURL: value => new URL(value) } }' }))
      },
    }],
  })
  const url = 'data:text/javascript;base64,' + Buffer.from(result.outputFiles[0]!.contents).toString('base64')
  const { RemoteServerApi, websocketUrl } = await import(/* @vite-ignore */ url)
  const base = 'https://self.example'
  const gateway = 'https://node.example.net:8443'
  const shared = { lane: 'standard', gatewayId: 'west-1', apiBaseUrl: gateway, deviceWsUrl: 'wss://node.example.net:8443/ws/v1/connect' }
  const api = new RemoteServerApi(base, 'token')
  const request = vi.fn().mockResolvedValueOnce(JSON.stringify(shared)).mockResolvedValueOnce('{"iceServers":[]}')
    .mockResolvedValueOnce('{"lane":"standard"}')
  api.requestText = request
  const origin = await api.discoverHostGateway('host')
  expect(origin).toBe(gateway)
  expect(websocketUrl(origin)).toBe(shared.deviceWsUrl)
  await api.iceServersJson('conn', origin)
  expect(request.mock.calls[1]).toEqual(['/api/v1/turn/credentials?connection_id=conn', 'GET', undefined, 'token', gateway])
  expect(await api.discoverHostGateway('host')).toBe(base)
  const vectors: { name: string; server: string; route: unknown; origin: string | null }[] = JSON.parse(readFileSync(
    new URL('../../../packages/protocol/fixtures/protocol/v1/account/gateway-discovery.json', import.meta.url), 'utf8',
  ))
  await runScenarios(vectors.map(({ name, server, route, origin }) => ({
    name,
    run: async () => {
      const client = new RemoteServerApi(server, 'token')
      client.requestText = vi.fn().mockResolvedValue(JSON.stringify(route))
      const found = client.discoverHostGateway('host')
      if (origin === null) await expect(found).rejects.toMatchObject({ code: 'INVALID_MESSAGE' })
      else await expect(found).resolves.toBe(origin)
    },
  })))
  await runScenarios([
    { server: base, route: { ...shared, gatewayId: '' } },
    { server: base, route: { ...shared, deviceWsUrl: 'wss://other.example/ws/v1/connect' } },
    { server: base, route: { ...shared, apiBaseUrl: 'http://example.net', deviceWsUrl: 'ws://example.net/ws/v1/connect' } },
    { server: base, route: { ...shared, deviceWsUrl: shared.deviceWsUrl + '/extra' } },
    { server: base, route: { ...shared, apiBaseUrl: gateway + '.invalid' } },
  ].map(({ server, route }) => ({
    name: server + ' ' + JSON.stringify(route),
    run: async () => {
      const invalid = new RemoteServerApi(server, 'token')
      invalid.requestText = vi.fn().mockResolvedValue(JSON.stringify(route))
      await expect(invalid.discoverHostGateway('host')).rejects.toMatchObject({ code: 'INVALID_MESSAGE' })
    },
  })))
})
