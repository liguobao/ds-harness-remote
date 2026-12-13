import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import { parseGatewayRoute } from '../src/index.js'

it('validates server-selected gateway origins and control endpoints together', async () => {
  const vectors: { name: string; server: string; route: { lane: string } | null; origin: string | null }[] = JSON.parse(readFileSync(
    new URL('../fixtures/protocol/v1/account/gateway-discovery.json', import.meta.url), 'utf8',
  ))
  await runScenarios(vectors.map(({ name, server, route, origin }) => ({
    name,
    run: () => expect(parseGatewayRoute(server, route)).toEqual(origin === null ? undefined : { lane: route?.lane, origin }),
  })))
})
