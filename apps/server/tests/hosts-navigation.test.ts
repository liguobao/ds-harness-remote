import { expect, it } from 'vitest'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import { isHostsNavigation } from '../src/hosts-navigation.js'

it('limits the cross-site exception to a user click on the public hosts shell', async () => {
  const headers = {
    'sec-fetch-site': 'cross-site',
    'sec-fetch-mode': 'navigate',
    'sec-fetch-dest': 'document',
    'sec-fetch-user': '?1',
  }
  const click = { method: 'GET', url: '/app/hosts', headers }
  expect(isHostsNavigation(click)).toBe(true)
  await runScenarios([
    ...['/app/hosts?tab=1', '/app/hosts/', '/app/remote', '/api/v1/account/devices', '/pair', '/ws/v1/connect'].map(url => ({
      name: url, run: () => expect(isHostsNavigation({ ...click, url })).toBe(false),
    })),
    { name: 'POST', run: () => expect(isHostsNavigation({ ...click, method: 'POST' })).toBe(false) },
    ...Object.entries({ origin: 'https://example.org', 'sec-fetch-user': undefined, 'sec-fetch-mode': 'cors', 'sec-fetch-dest': 'iframe' }).map(([name, value]) => ({
      name, run: () => expect(isHostsNavigation({ ...click, headers: { ...headers, [name]: value } })).toBe(false),
    })),
  ])
})
