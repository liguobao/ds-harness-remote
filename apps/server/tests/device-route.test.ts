import { expect, it } from 'vitest'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import { deviceRoute, replaceWithLogin } from '../web/src/device-route.js'

it('replaces a signed-out device entry without trapping Back or losing Forward', async () => {
  await runScenarios(['/app/hosts', '/app/remote'].map(entry => ({
    name: entry,
    run() {
      const entries = ['/', entry, '/later']
      let pathname = entry
      expect(deviceRoute(entry, false)).toBe('/app/remote')
      expect(deviceRoute(entry, true)).toBe('/app/login')
      replaceWithLogin({ replaceState(_, __, url) { entries[1] = String(url) } }, next => { pathname = next })
      expect(entries).toEqual(['/', '/app/login', '/later'])
      expect(pathname).toBe(entries[1])
      expect(deviceRoute(entries[0], true)).toBe('/')
      expect(deviceRoute(pathname, true)).toBe(pathname)
    },
  })))
})
