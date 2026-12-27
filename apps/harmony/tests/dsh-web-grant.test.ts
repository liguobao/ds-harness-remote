import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import { build } from 'esbuild'
import { fileURLToPath } from 'node:url'
import { dshWebGrantSchema, dshWebLanGrantSchema } from '../../../packages/protocol/src/dsh-web'
import { beforeAll, describe, expect, it } from 'vitest'

type Grant = { url: string; origin: string; browserGrant: string }
let harmony: {
  parseDshWebLanGrant(value: unknown, now: number): Grant
  parseDshWebGrant(value: unknown, now: number): Grant
  isDshWebOrigin(target: string, origin: string): boolean
  isFatalDshWebHttpError(target: string, status: number, grantUrl: string, origin: string): boolean
}

beforeAll(async () => {
  const source = new URL('../entry/src/main/ets/net/DshWebGrant.ets', import.meta.url)
  const result = await build({
    // `pathname` keeps a leading `/D:/…` on Windows, which esbuild cannot resolve.
    entryPoints: [fileURLToPath(source)],
    bundle: true,
    write: false,
    format: 'esm',
    loader: { '.ets': 'ts' },
    resolveExtensions: ['.ets', '.ts', '.js'],
    plugins: [{
      name: 'arkts-url-shim',
      setup(builder) {
        builder.onResolve({ filter: /^@kit\.ArkTS$/ }, () => ({ path: 'url', namespace: 'arkts' }))
        builder.onLoad({ filter: /^url$/, namespace: 'arkts' }, () => ({
          contents: 'export const url = { URL: { parseURL: value => new URL(value) } }',
        }))
      },
    }],
  })
  harmony = await import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`)
})

const now = 1_800_000_000_000
const grantUrl = 'https://dsh.example/'
const grant = { url: grantUrl, browserGrant: 'a'.repeat(43), expiresAt: now + 60_000 }

describe('Harmony DSH Web protocol parity', () => {
  it('validates browser grants against the shared schema', async () => {
    const cases = [
      { name: 'canonical', value: grant },
      { name: 'uppercase and default port', value: { ...grant, url: 'https://DSH.example:443' } },
      { name: 'IPv6', value: { ...grant, url: 'https://[2001:db8::1]:8443/' } },
      { name: 'path', value: { ...grant, url: 'https://dsh.example/path' } },
      { name: 'user info', value: { ...grant, url: 'https://user@dsh.example/' } },
      { name: 'plaintext', value: { ...grant, url: 'http://dsh.example/' } },
      { name: 'query', value: { ...grant, url: 'https://dsh.example/?query' } },
      { name: 'invalid grant', value: { ...grant, browserGrant: 'invalid' } },
      { name: 'expired', value: { ...grant, expiresAt: 0 } },
      { name: 'unexpected field', value: { ...grant, extra: true } },
    ]
    await runScenarios(cases.map(({ name, value }) => ({
      name,
      run() {
        const reference = dshWebGrantSchema.safeParse(value)
        if (reference.success) {
          const canonical = new URL(reference.data.url)
          expect(harmony.parseDshWebGrant(value, now)).toMatchObject({
            url: canonical.href, origin: canonical.origin, browserGrant: reference.data.browserGrant,
          })
        } else {
          expect(() => harmony.parseDshWebGrant(value, now)).toThrow()
        }
      },
    })))
  })

  it('validates LAN grants against the shared IPv4 and expiry rules', async () => {
    const cases = [
      'http://192.168.31.225:8080/',
      'http://127.0.0.1:8080/',
      'http://127.0.0.2:8080/',
      'http://192.168.01.2:8080/',
      'http://192.168.1.2:80/',
      'http://192.168.1.2:65536/',
      'http://8.8.8.8:8080/',
    ]
    await runScenarios(cases.map(url => ({
      name: url,
      run() {
        const value = { ...grant, url, sessionId: '01900000-0000-7000-8000-000000000000' }
        if (URL.canParse(url) && dshWebLanGrantSchema.safeParse(value).success) {
          expect(harmony.parseDshWebLanGrant(value, now).url).toBe(url)
          expect(() => harmony.parseDshWebLanGrant({ ...value, expiresAt: now }, now)).toThrow()
        } else {
          expect(() => harmony.parseDshWebLanGrant(value, now)).toThrow()
        }
      },
    })))
  })

  it('matches the Android expiry boundary', () => {
    expect(() => harmony.parseDshWebGrant({ ...grant, expiresAt: now - 59_999 }, now)).not.toThrow()
    expect(() => harmony.parseDshWebGrant({ ...grant, expiresAt: now - 60_000 }, now)).toThrow()
  })

  it('checks origin and distinguishes bootstrap errors from resource errors', () => {
    const origin = 'https://dsh.example'
    expect(harmony.isDshWebOrigin('https://DSH.example:443/next', origin)).toBe(true)
    expect(harmony.isDshWebOrigin('https://dsh.example.evil.example/', origin)).toBe(false)
    expect(harmony.isDshWebOrigin('http://dsh.example/', origin)).toBe(false)
    expect(harmony.isFatalDshWebHttpError(grantUrl, 404, grantUrl, origin)).toBe(true)
    expect(harmony.isFatalDshWebHttpError(grantUrl + '__remote/session', 403, grantUrl, origin)).toBe(true)
    expect(harmony.isFatalDshWebHttpError(grantUrl + 'asset.js', 404, grantUrl, origin)).toBe(false)
    expect(harmony.isFatalDshWebHttpError(grantUrl + 'api/session', 503, grantUrl, origin)).toBe(true)
    expect(harmony.isFatalDshWebHttpError('https://other.example/', 503, grantUrl, origin)).toBe(false)
  })
})
