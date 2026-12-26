import { EventEmitter } from 'node:events'
import { watch } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ModelShareStoreFile } from '../src/model-share/settings-store.js'

// The real OS notification is covered in model-share.test.ts. Drive only the
// notification here so we can observe handle ownership and teardown reliably.
vi.mock('node:fs', async importOriginal => ({
  ...await importOriginal<typeof import('node:fs')>(),
  watch: vi.fn((_dir, _options, listener) =>
    Object.assign(new EventEmitter().on('change', listener), { close: vi.fn() })),
}))

describe('policy hot reload', () => {
  let directory: string
  let store: ModelShareStoreFile

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'dsh-model-share-watch-'))
    store = new ModelShareStoreFile(directory)
    vi.mocked(watch).mockClear()
    vi.useFakeTimers()
  })

  afterEach(async () => {
    vi.useRealTimers()
    await rm(directory, { recursive: true, force: true })
  })

  async function publishChange() {
    const other = new ModelShareStoreFile(directory)
    await other.update(current => ({ ...current, host: { ...current.host, models: ['p::m'] } }))
    const handle = vi.mocked(watch).mock.results.at(-1)!.value
    handle.emit('change', 'rename', 'model-share.json')
    await vi.runOnlyPendingTimersAsync()
  }

  it('returns an idempotent unsubscribe', () => {
    const stop = store.watch(() => undefined)
    stop()
    stop()
    expect(vi.mocked(watch).mock.results[0]!.value.close).toHaveBeenCalledTimes(1)
  })

  it('installs a live watcher again after the previous one was stopped', async () => {
    const stopped = vi.fn()
    const stop = store.watch(stopped)
    stop()
    const active = vi.fn()
    const unsubscribe = store.watch(active)
    stop()
    expect(watch).toHaveBeenCalledTimes(2)
    await publishChange()
    await vi.waitFor(() => expect(active).toHaveBeenCalledWith(expect.objectContaining({
      host: expect.objectContaining({ models: ['p::m'] }),
    })))
    expect(stopped).not.toHaveBeenCalled()
    unsubscribe()
  })

  it('serves every subscriber from one handle until the last one unsubscribes', async () => {
    const first = vi.fn()
    const second = vi.fn()
    const stopFirst = store.watch(first)
    const stopSecond = store.watch(second)
    expect(watch).toHaveBeenCalledTimes(1)
    const handle = vi.mocked(watch).mock.results[0]!.value
    stopFirst()
    expect(handle.close).not.toHaveBeenCalled()
    await publishChange()
    await vi.waitFor(() => expect(second).toHaveBeenCalledWith(expect.objectContaining({
      host: expect.objectContaining({ models: ['p::m'] }),
    })))
    expect(first).not.toHaveBeenCalled()
    stopSecond()
    expect(handle.close).toHaveBeenCalledTimes(1)
  })
})
