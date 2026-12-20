import { beforeEach, expect, it, vi } from 'vitest'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import { exportIosFile } from '../src/services/ios-file-export'

const { directories, exportFile } = vi.hoisted(() => ({
  directories: new Set<string>(),
  exportFile: vi.fn(async () => true),
}))
vi.mock('react-native', () => ({ Platform: { OS: 'ios' } }))
vi.mock('expo', () => ({ requireOptionalNativeModule: () => ({ exportFile }) }))
vi.mock('expo-crypto', () => ({ randomUUID: () => crypto.randomUUID() }))
vi.mock('expo-file-system', () => {
  class Directory {
    constructor(_root: unknown, readonly name: string) {}
    get uri() { return `file:///cache/${this.name}/` }
    get exists() { return directories.has(this.name) }
    create() { directories.add(this.name) }
    delete() { directories.delete(this.name) }
    // Make every directory old enough for the next export's stale sweep.
    info() { return { modificationTime: 0 } }
  }
  class File {
    uri: string
    constructor(directory: Directory, name: string) { this.uri = directory.uri + name }
  }
  const cache = { list: () => [...directories].map(name => new Directory(null, name)) }
  return { Directory, File, Paths: { cache } }
})

function reset() {
  directories.clear()
  exportFile.mockReset().mockResolvedValue(true)
}
beforeEach(reset)
const populate = async () => {}

it('finishes a confirmed save immediately and protects its staging file until caching settles', async () => {
  await runScenarios([false, true].map(fail => ({
    name: fail ? 'cache failure' : 'cache success',
    run: async () => {
      const hold = Promise.withResolvers<void>()
      const cache = vi.fn(async () => {
        await hold.promise
        if (fail) throw new Error('Storage full')
      })
      const completed = vi.fn()
      const first = exportIosFile('one.pdf', 'files', populate, undefined, cache).then(completed)
      try {
        await vi.waitFor(() => expect(completed).toHaveBeenCalledWith(true))
        expect(cache).toHaveBeenCalledOnce()
        expect(directories.size).toBe(1)
        const active = new Set(directories)
        directories.add('remote-export-stale')
        expect(await exportIosFile('two.pdf', 'files', populate)).toBe(true)
        expect(exportFile).toHaveBeenCalledTimes(2)
        expect(directories).toEqual(active)
      } finally {
        hold.resolve()
        await first
      }
      await vi.waitFor(() => expect(directories.size).toBe(0))
    },
  })), reset)
})

it('cleans up without caching cancelled, shared or aborted exports', async () => {
  const cases = [
    { destination: 'files', exported: false, abort: false },
    { destination: 'share', exported: true, abort: false },
    { destination: 'files', exported: true, abort: true },
  ] as const
  await runScenarios(cases.map(({ destination, exported, abort }) => ({
    name: abort ? 'aborted during picker' : exported ? 'shared' : 'cancelled',
    run: async () => {
      const controller = new AbortController()
      exportFile.mockImplementationOnce(async () => {
        if (abort) controller.abort()
        return exported
      })
      const cache = vi.fn(async () => {})
      expect(await exportIosFile('one.pdf', destination, populate, controller.signal, cache)).toBe(exported)
      expect(cache).not.toHaveBeenCalled()
      expect(directories.size).toBe(0)
    },
  })), reset)
})
