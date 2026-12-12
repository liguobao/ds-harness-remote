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
        builder.onLoad({ filter: /.*/, namespace: 'kit' }, () => ({ contents: 'export const http = {}, bundleManager = {}' }))
      },
    }],
  })
  const url = 'data:text/javascript;base64,' + Buffer.from(result.outputFiles[0]!.contents).toString('base64')
  const { RemoteServerApi, websocketUrl } = await import(/* @vite-ignore */ url)
  const base = 'https://test-dsh.r2049.cn'
  const gateway = 'https://test-gw06.r2049.cn'
  const shared = { lane: 'standard', gatewayId: 'gw06', apiBaseUrl: gateway, deviceWsUrl: 'wss://test-gw06.r2049.cn/ws/v1/connect' }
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
  await runScenarios([
    { server: 'https://dsh.r2049.cn', route: shared },
    { server: 'https://self.example', route: shared },
    { server: base, route: { ...shared, gatewayId: 'gw01' } },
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
