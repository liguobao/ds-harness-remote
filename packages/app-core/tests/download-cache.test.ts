import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import {
  loadWorkspaceDownload, loadWorkspacePreview, loadWorkspaceTextPreview, PREVIEW_CHUNK_BYTES,
} from '../src/services/workspace-file-preview'

const { files, keys } = vi.hoisted(() => ({ files: new Map<string, string>(), keys: new Map<string, string>() }))
vi.mock('expo-crypto', () => ({
  getRandomBytes: (size: number) => crypto.getRandomValues(new Uint8Array(size)),
  randomUUID: () => crypto.randomUUID(),
}))
vi.mock('expo-secure-store', () => ({
  WHEN_UNLOCKED_THIS_DEVICE_ONLY: 1,
  getItemAsync: async (key: string) => keys.get(key) ?? null,
  setItemAsync: async (key: string, value: string) => keys.set(key, value),
  deleteItemAsync: async (key: string) => keys.delete(key),
}))
vi.mock('expo-file-system/legacy', () => ({
  cacheDirectory: 'file:///cache/',
  getInfoAsync: async (path: string) => ({ exists: [...files.keys()].some(name => name.startsWith(path)) }),
  makeDirectoryAsync: async (path: string) => files.set(path, ''),
  readDirectoryAsync: async (path: string) => [...new Set([...files.keys()].map(name => name.slice(path.length).split('/')[0]))],
  readAsStringAsync: async (path: string) => files.get(path),
  writeAsStringAsync: async (path: string, data: string) => files.set(path, data),
  moveAsync: async ({ from, to }: { from: string; to: string }) => {
    files.set(to, files.get(from)!)
    files.delete(from)
  },
  deleteAsync: async (path: string) => {
    for (const name of files.keys()) if (name.startsWith(path)) files.delete(name)
  },
}))

const load = async () => { vi.resetModules(); return import('../src/services/download-cache') }
const signal = new AbortController().signal
const data = Buffer.from('a'.repeat(PREVIEW_CHUNK_BYTES - 1) + '测试 private payload')
const stat = { absolutePath: '/private/file.txt', version: 'v1', bytes: data.length }
const read = (offset: number, length: number) => data.subarray(offset, offset + length)
const refFor = (cache: Awaited<ReturnType<typeof load>>) => cache.workspaceDownloadRef('host', 's', 'file.txt')!
beforeEach(() => { files.clear(); keys.clear() })
afterEach(() => { vi.restoreAllMocks() })

it('reopens authenticated chunks after restart, rechecks remote versions and never masks denial', async () => {
  const first = await load()
  const ref = refFor(first)
  expect(await first.cacheDownload(ref, stat, read, signal)).toBe(true)
  expect(JSON.stringify([...files])).not.toMatch(/private|file\.txt|payload/)
  const cache = await load()
  const remote = vi.fn(async () => stat)
  const { local } = await cache.resolveDownload(ref, remote)
  expect(remote).toHaveBeenCalledTimes(1)
  expect(await loadWorkspaceTextPreview(local!.reader, 's', 'file.txt')).toBe(data.toString())
  const offline = await cache.resolveDownload(ref)
  const parts: Uint8Array[] = []
  await loadWorkspaceDownload(offline.local!.reader, 's', 'file.txt', chunk => { parts.push(chunk) })
  expect(Buffer.concat(parts)).toEqual(data)
  await runScenarios([
    ...[{ version: 'v2' }, { absolutePath: '/other' }, { bytes: 3 }].map(change => ({
      name: JSON.stringify(change),
      run: async () => expect(await cache.resolveDownload(ref, async () => ({ ...stat, ...change }))).toEqual({ changed: true }),
    })),
    { name: 'permission revoked', run: async () => {
      await expect(cache.resolveDownload(ref, async () => { throw new Error('denied') })).rejects.toThrow('denied')
    } },
  ])
})

it('isolates accounts, pinned hosts, sessions, workspace paths and Bot deliveries', async () => {
  const cache = await load()
  const config = { baseUrl: 'https://example.org', account: 'one' }
  const selectedDevice = { identityKey: 'key', deviceId: 'id', trusted: true, name: '', platform: '', membershipId: '', online: false }
  const scope = cache.downloadScope({ config, selectedDevice })!
  expect(scope).toBeTruthy()
  expect(cache.downloadScope({ config, selectedDevice: { ...selectedDevice, trusted: false } })).toBeUndefined()
  const target = { sessionId: 's', seq: 4, index: 1 }
  const ref = cache.botDownloadRef(scope, target)
  await cache.cacheDownload(ref, { ...stat, bytes: 0 }, read, signal)
  const result = await cache.findDownload(ref)
  expect(await loadWorkspaceTextPreview(result!.reader, 's', 'file.txt')).toBe('')
  const others = [
    cache.workspaceDownloadRef(scope, 's', 'file.txt'),
    cache.botDownloadRef(scope, { ...target, index: 0 }),
    cache.botDownloadRef(scope, { ...target, sessionId: 'other' }),
    cache.botDownloadRef(scope, { ...target, attachmentId: 'id' }),
    cache.botDownloadRef(cache.downloadScope({ config: { ...config, account: 'two' }, selectedDevice }), target),
    cache.botDownloadRef(cache.downloadScope({ config, selectedDevice: { ...selectedDevice, identityKey: 'other' } }), target),
  ]
  for (const other of others) expect(await cache.findDownload(other)).toBeUndefined()
  expect(cache.botDownloadRef(scope, { sessionId: 's', name: 'file.txt' })).toBeUndefined()
})

it('rejects swapped ciphertext and removes the damaged entry', async () => {
  const cache = await load()
  const ref = refFor(cache)
  await cache.cacheDownload(ref, stat, read, signal)
  const local = await cache.findDownload(ref)
  const first = [...files.keys()].find(path => path.endsWith('/f0'))!
  files.set(first.replace(/f0$/, 'f' + PREVIEW_CHUNK_BYTES), files.get(first)!)
  await expect(loadWorkspaceTextPreview(local!.reader, 's', 'file.txt')).rejects.toBeInstanceOf(cache.DownloadUnavailable)
  expect(await cache.findDownload(ref)).toBeUndefined()
})

it('publishes only complete saves and revokes readers and outstanding exports at clear', async () => {
  const cache = await load()
  const ref = refFor(cache)
  await cache.cacheDownload(ref, stat, read, signal)
  const old = await cache.findDownload(ref)
  const next = { ...stat, version: 'v2' }
  expect(await cache.cacheDownload(ref, next, () => new Uint8Array(), signal)).toBe(false)
  const abort = new AbortController()
  expect(await cache.cacheDownload(ref, next, (offset, length) => {
    abort.abort()
    return read(offset, length)
  }, abort.signal)).toBe(false)
  expect((await cache.findDownload(ref))?.stat).toEqual(stat)
  await cache.clearDownloads()
  expect(await cache.cacheDownload(ref, next, read, signal)).toBe(false)
  await expect(old!.reader.statFile('s', 'file.txt')).rejects.toThrow()
  expect(files.size).toBe(0)
  expect(keys.size).toBe(0)
  expect(await (await load()).findDownload(ref)).toBeUndefined()
})

it('keeps a converted PDF only for a matching Office original, re-exporting original bytes', async () => {
  const cache = await load()
  const ref = cache.workspaceDownloadRef('host', 's', 'file.docx')
  const source = { absolutePath: '/file.docx', version: 'v1', bytes: 3 }
  const preview = { data: Buffer.from('%PDF-1.4\n%%EOF').toString('base64'), mimeType: 'application/pdf', missingFonts: [] }
  const office = { source, preview }
  await cache.cacheDownload(ref, source, read, signal, office)
  const saved = await cache.findDownload(ref)
  expect(await loadWorkspacePreview(saved!.reader, 's', 'file.docx', 'office')).toEqual(preview)
  expect((await saved!.reader.readBytes('s', 'file.docx', 0, 3)).data).toEqual(Uint8Array.from(data.subarray(0, 3)))
  await cache.cacheDownload(ref, { ...source, version: 'v2' }, read, signal, office)
  expect((await cache.findDownload(ref))?.office).toBe(false)
})

it('bounds the most recently used prefix by ciphertext size and number of entries', async () => {
  const { retainedDownloads } = await load()
  const mib = 1024 * 1024
  const recent = [100, 140, 140, 120, 1].map(stored => ({ stored: stored * mib }))
  expect(retainedDownloads(recent)).toEqual(recent.slice(0, 4))
  expect(retainedDownloads(Array.from({ length: 520 }, () => ({ stored: 0 })))).toHaveLength(512)
})

it('treats an evicted folder as a miss and never exposes a failed replacement', async () => {
  const cache = await load()
  const ref = refFor(cache)
  const small = { ...stat, bytes: 2 }
  await cache.cacheDownload(ref, small, read, signal)
  const fs = await import('expo-file-system/legacy')
  const publish = vi.spyOn(fs, 'moveAsync').mockRejectedValueOnce(new Error('storage full'))
  expect(await cache.cacheDownload(ref, { ...small, version: 'new' }, read, signal)).toBe(false)
  publish.mockRestore()
  expect((await cache.findDownload(ref))?.stat).toEqual(small)
  for (const name of files.keys()) if (!name.endsWith('/index')) files.delete(name)
  expect(await cache.findDownload(ref)).toBeUndefined()
})

it('re-exports a cached LAN download above the disconnected limit and preserves it on oversized replacement', async () => {
  const cache = await load()
  const ref = refFor(cache)
  const bytes = 21 * 1024 * 1024
  const block = new Uint8Array(PREVIEW_CHUNK_BYTES).fill(42)
  expect(await cache.cacheDownload(ref, { ...stat, bytes }, () => block, signal)).toBe(true)
  const oversized = vi.fn(() => block)
  expect(await cache.cacheDownload(ref, { ...stat, bytes: 1024 ** 3 }, oversized, signal)).toBe(false)
  expect(oversized).not.toHaveBeenCalled()
  const local = await cache.findDownload(ref)
  let written = 0
  const saved = await loadWorkspaceDownload(local!.reader, 's', 'file.txt', chunk => {
    expect(chunk[0]).toBe(42)
    written += chunk.length
  })
  expect(saved.bytes).toBe(bytes)
  expect(written).toBe(bytes)
}, 15000)
