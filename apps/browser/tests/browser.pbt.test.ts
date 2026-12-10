import { afterEach, describe, expect, it, vi } from 'vitest'
import { assertProperty, arb } from '../../../scripts/pbt.mjs'
import { ServerApi } from '../src/server-api.js'

describe('browser launcher property-based tests (PBT-BRW-01)', () => {
  afterEach(() => { vi.unstubAllGlobals() })

  it('PBT-BRW-01: ServerApi strips trailing slashes deterministically and targets exact exchange route', async () => {
    await assertProperty({
      id: 'PBT-BRW-01',
      arbitrary: arb.record({
        sub: arb.asciiIdentifier({ minLength: 1, maxLength: 12 }),
        trailingSlashes: arb.integer(0, 5),
      }),
      runs: 40,
      predicate: async ({ sub, trailingSlashes }) => {
        const base = `https://${sub}.example.com`
        const rawUrl = base + '/'.repeat(trailingSlashes)
        const seenUrls: string[] = []
        vi.stubGlobal('fetch', vi.fn(async (url: string) => {
          seenUrls.push(String(url))
          return new Response(JSON.stringify({
            accessToken: 'tok-access-0123456789',
            accessTokenExpiresAt: 1_786_000_000_000,
            refreshToken: 'tok-refresh-0123456789',
            refreshTokenExpiresAt: 1_789_000_000_000,
            account: 'user@example.com',
          }), { status: 200, headers: { 'Content-Type': 'application/json' } })
        }))
        const creds = await new ServerApi(rawUrl, 'web-token').exchangeBrowserAuthorization({
          deviceId: '0198abc0-1234-7abc-8123-123456789abc',
          name: 'Browser',
          platform: 'browser',
          publicKey: 'A'.repeat(43),
          privateKey: 'B'.repeat(43),
        })
        expect(creds.serverUrl).toBe(base)
        expect(seenUrls[0]).toBe(`${base}/api/v1/auth/browser-authorizations/exchange`)
      },
    })
  })
})
