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

  it('isolates reads before, during and after a write even if the write rejects', async () => {
    for (const fail of [false, true]) {
      const share = coalesceControlReads()
      let finish!: () => void
      const gate = new Promise<void>(resolve => { finish = resolve })
      const before = share('settings.get', async () => { await gate; return 'before' })
      let commit!: () => void
      const write = share(undefined, async () => {
        await new Promise<void>(resolve => { commit = resolve })
        if (fail) throw new Error('interrupted')
      })
      const during = share('settings.get', async () => { await gate; return 'during' })
      expect(during).not.toBe(before)
      commit()
      if (fail) await expect(write).rejects.toThrow('interrupted')
      else await write
      const after = share('settings.get', async () => 'after')
      expect(after).not.toBe(during)
      finish()
      expect(await Promise.all([before, during, after])).toEqual(['before', 'during', 'after'])
    }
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
