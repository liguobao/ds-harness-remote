import { describe, expect, it } from 'vitest'
import { coalesceControlReads } from '../src/client/control-result.js'

describe('coalesceControlReads', () => {
  it('shares one in-flight read per key and reads again after it settles', async () => {
    const share = coalesceControlReads()
    let calls = 0
    let release!: (value: string) => void
    const run = (): Promise<string> => {
      calls += 1
      return new Promise(resolve => { release = resolve })
    }
    const first = share('status', run)
    const second = share('status', run)
    expect(calls).toBe(1)
    expect(second).toBe(first)
    release('ready')
    await expect(first).resolves.toBe('ready')
    await expect(second).resolves.toBe('ready')
    await expect(share('status', async () => 'fresh')).resolves.toBe('fresh')
    expect(calls).toBe(1)
  })

  it('does not share distinct keys, unkeyed reads, or settled failures', async () => {
    const share = coalesceControlReads()
    let calls = 0
    await expect(Promise.all([
      share('status', async () => { calls += 1; return 's' }),
      share('settings.get', async () => { calls += 1; return 'g' }),
      share(undefined, async () => { calls += 1; return 'u' }),
    ])).resolves.toEqual(['s', 'g', 'u'])
    expect(calls).toBe(3)
    await expect(share('status', async () => { throw new Error('boom') })).rejects.toThrow('boom')
    await expect(share('status', async () => 'recovered')).resolves.toBe('recovered')
  })
})
