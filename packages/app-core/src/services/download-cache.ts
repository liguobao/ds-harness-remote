import { clearDownloadTasks } from '../state/download-tasks'
import { decryptFrame, encryptFrame, fromBase64Url, toBase64Url } from '@ds-harness-remote/crypto'
import { base64ToBytes } from '@ds-harness-remote/protocol'
import type { RemoteDevice, ServerConfig } from '../types'
import type { BotFileDownloadTarget } from './bot-media'
import type { WorkspaceFileStat } from './session-tools'
import {
  MAX_PDF_PREVIEW_BYTES, PREVIEW_CHUNK_BYTES,
  classifyWorkspaceFile, sameFileIdentity, type WorkspacePreview, type WorkspaceReader,
} from './workspace-file-preview'

const LIMIT = 500 * 1024 * 1024
// Base64 ciphertext alone needs at least four bytes for every three source bytes.
const MAX_SOURCE_BYTES = Math.floor(LIMIT * 3 / 4)
const MAX_ENTRIES = 512
const DIRECTORY = 'remote-downloads-v1/'
const KEY = 'dshremote.downloads.v1'
const INDEX = 'downloads-index-v1'
type FS = typeof import('expo-file-system/legacy')
type Entry = {
  key: string
  id: string
  stat: WorkspaceFileStat
  stored: number
  android?: { uri: string; md5: string }
  receiptOnly?: boolean
  office?: { size: number; missingFonts: string[] }
}
type Store = { fs: FS; root: string; secret: Uint8Array; entries: Entry[] }
export type DownloadRef = { scope: string; key: string; epoch: number }
export type LocalDownload = { stat: WorkspaceFileStat; office: boolean; reader: WorkspaceReader }
export type OfficeCopy = { source: WorkspaceFileStat; preview: WorkspacePreview }

let epoch = 0
let store: Store | undefined
let pending = Promise.resolve()

export function downloadScope({ config, selectedDevice: host }: { config?: ServerConfig; selectedDevice?: RemoteDevice }) {
  if (!config?.baseUrl || !config.account || !host?.trusted || !host.deviceId || !host.identityKey) return
  return JSON.stringify([config.baseUrl, config.account, host.deviceId, host.identityKey])
}

export function workspaceDownloadRef(scope: string | undefined, sessionId: string, path: string) {
  if (!scope || !sessionId || !path) return
  return { scope, key: JSON.stringify([scope, 'workspace', sessionId, path]), epoch }
}

export function botDownloadRef(scope: string | undefined, target: BotFileDownloadTarget) {
  const { sessionId, attachmentId, seq, index = 0 } = target
  if (!scope || !sessionId) return
  if (!attachmentId && (seq === undefined || !Number.isSafeInteger(seq) || seq < 0 || !Number.isSafeInteger(index) || index < 0)) return
  return { scope, key: JSON.stringify([scope, 'bot', sessionId, attachmentId ? [attachmentId] : [seq, index]]), epoch }
}

// Serialize publication, LRU touches and erasure. A clear invalidates readers and
// pending exports immediately, including exports still in a native picker.
function exclusive<T>(run: () => Promise<T>): Promise<T> {
  const result = pending.then(run)
  pending = result.then(() => {}, () => {})
  return result
}

function check(ref: DownloadRef, signal?: AbortSignal) {
  if (signal?.aborted || ref.epoch !== epoch) throw new Error('Download cancelled')
}

async function openStore(): Promise<Store> {
  if (store) return store
  const [fs, secure, crypto] = await Promise.all([
    import('expo-file-system/legacy'), import('expo-secure-store'), import('expo-crypto'),
  ])
  if (!fs.cacheDirectory) throw new Error('Storage unavailable')
  const root = fs.cacheDirectory + DIRECTORY
  const saved = await secure.getItemAsync(KEY)
  const secret = saved ? fromBase64Url(saved) : crypto.getRandomBytes(32)
  if (!saved) await secure.setItemAsync(KEY, toBase64Url(secret), { keychainAccessible: secure.WHEN_UNLOCKED_THIS_DEVICE_ONLY })
  let entries: Entry[] = []
  if ((await fs.getInfoAsync(root + 'index')).exists) {
    const raw = await fs.readAsStringAsync(root + 'index')
    try {
      entries = JSON.parse(new TextDecoder().decode(decryptFrame(secret, JSON.parse(raw), INDEX)))
    } catch {
      // A lost key or corrupt index makes every opaque file unreachable.
      entries = []
    }
  }
  if ((await fs.getInfoAsync(root)).exists) {
    const live = new Set(entries.map(entry => entry.id))
    for (const name of await fs.readDirectoryAsync(root)) {
      if (name !== 'index' && !live.has(name)) await fs.deleteAsync(root + name, { idempotent: true })
    }
  }
  store = { fs, secret, root, entries }
  return store
}

/** Newest first. Bound the encrypted payload size and the index even for empty files. */
export function retainedDownloads<T extends { stored: number }>(entries: T[]): T[] {
  let used = 0
  for (const [i, item] of entries.entries()) {
    used += item.stored
    if (used > LIMIT || i >= MAX_ENTRIES) return entries.slice(0, i)
  }
  return entries
}

async function publish(s: Store, entries: Entry[]) {
  const data = new TextEncoder().encode(JSON.stringify(entries))
  await s.fs.writeAsStringAsync(s.root + 'tmp', JSON.stringify(encryptFrame(s.secret, data, INDEX)))
  await s.fs.moveAsync({ from: s.root + 'tmp', to: s.root + 'index' })
  const retainedIds = new Set(entries.map(entry => entry.id))
  const removed = s.entries.filter(entry => !retainedIds.has(entry.id))
  s.entries = entries
  for (const entry of removed) {
    await s.fs.deleteAsync(s.root + entry.id, { idempotent: true }).catch(() => {})
  }
}

export function clearDownloads(): Promise<void> {
  clearDownloadTasks()
  ++epoch
  return exclusive(async () => {
    store = undefined
    const [fs, secure] = await Promise.all([import('expo-file-system/legacy'), import('expo-secure-store')])
    const results = await Promise.allSettled([
      secure.deleteItemAsync(KEY),
      fs.cacheDirectory && fs.deleteAsync(fs.cacheDirectory + DIRECTORY, { idempotent: true }),
    ])
    if (results.some(result => result.status === 'rejected')) throw new Error('Could not clear downloads')
  })
}

function aad(entry: Entry, part: string) {
  return JSON.stringify([INDEX, entry.key, entry.id, part])
}

// Read validated downloads and video previews in bounded
// chunks so large downloads never become a single JS string.
export async function cacheDownload(
  ref: DownloadRef | undefined,
  stat: WorkspaceFileStat,
  read: (offset: number, length: number) => Uint8Array,
  signal: AbortSignal,
  office?: OfficeCopy,
): Promise<boolean> {
  const size = stat.bytes
  if (!ref || size === undefined || !Number.isSafeInteger(size) || size < 0 || size > MAX_SOURCE_BYTES) return false
  return exclusive(async () => {
    check(ref, signal)
    const s = await openStore()
    const { randomUUID } = await import('expo-crypto')
    const entry: Entry = { key: ref.key, id: randomUUID(), stat, stored: 0 }
    // Refreshing a preview must not discard a verified export of the same revision.
    const prior = s.entries.find(item => item.key === ref.key)
    if (prior?.android && sameFileIdentity(prior.stat, stat)) entry.android = prior.android
    const dir = s.root + entry.id + '/'
    await s.fs.makeDirectoryAsync(dir, { intermediates: true })
    try {
      const write = async (prefix: string, total: number, source: typeof read) => {
        for (let offset = 0; offset < total; offset += PREVIEW_CHUNK_BYTES) {
          check(ref, signal)
          const length = Math.min(PREVIEW_CHUNK_BYTES, total - offset)
          const chunk = source(offset, length)
          if (chunk.length !== length) throw new Error('Incomplete download')
          const part = prefix + offset
          const data = JSON.stringify(encryptFrame(s.secret, chunk, aad(entry, part)))
          entry.stored += data.length
          if (entry.stored > LIMIT) throw new Error('Download exceeds cache budget')
          await s.fs.writeAsStringAsync(dir + part, data)
        }
      }
      await write('f', size, read)
      if (office && sameFileIdentity(stat, office.source)) {
        const pdf = base64ToBytes(office.preview.data)
        if (pdf.length <= MAX_PDF_PREVIEW_BYTES) {
          await write('p', pdf.length, (offset, length) => pdf.subarray(offset, offset + length))
          entry.office = { size: pdf.length, missingFonts: office.preview.missingFonts }
        }
      }
      check(ref, signal)
      const entries = [entry, ...s.entries.filter(item => item.key !== ref.key)]
      await publish(s, retainedDownloads(entries))
      return true
    } catch (error) {
      await s.fs.deleteAsync(dir, { idempotent: true }).catch(() => {})
      throw error
    }
  }).catch(() => false)
}

// The receipt lives in the encrypted index, including for files above the offline cache budget.
// The local checksum only detects edits to a user export. Never read that file as a trusted preview.
export async function recordAndroidExport(
  ref: DownloadRef | undefined, stat: WorkspaceFileStat, uri: string, staged: string, signal: AbortSignal,
): Promise<void> {
  if (!ref || !uri.startsWith('content://') || stat.bytes === undefined) return
  await exclusive(async () => {
    check(ref, signal)
    const s = await openStore()
    if (!(await s.fs.getInfoAsync(s.root)).exists) await s.fs.makeDirectoryAsync(s.root, { intermediates: true })
    const info = await s.fs.getInfoAsync(staged, { md5: true })
    if (!info.exists || info.size !== stat.bytes || !info.md5) return
    const current = s.entries.find(item => item.key === ref.key)
    const entry: Entry = current && sameFileIdentity(current.stat, stat)
      ? { ...current }
      : { key: ref.key, id: (await import('expo-crypto')).randomUUID(), stat, stored: 0, receiptOnly: true }
    entry.android = { uri, md5: info.md5 }
    check(ref, signal)
    await publish(s, retainedDownloads([entry, ...s.entries.filter(item => item.key !== ref.key)]))
  }).catch(() => {})
}

export async function currentAndroidExport(
  ref: DownloadRef | undefined, currentStat: () => Promise<WorkspaceFileStat>, signal: AbortSignal,
): Promise<string | undefined> {
  if (!ref) return undefined
  const entry = await exclusive(async () => {
    check(ref, signal)
    return (await openStore()).entries.find(item => item.key === ref.key)
  }).catch(() => undefined)
  if (!entry?.android) return undefined
  // A failed permission/version check must propagate. Never silently reuse a revoked path.
  if (!sameFileIdentity(entry.stat, await currentStat())) return undefined
  check(ref, signal)
  const fs = await import('expo-file-system/legacy')
  const info = await fs.getInfoAsync(entry.android.uri, { md5: true }).catch(() => undefined)
  check(ref, signal)
  return info?.exists && info.md5 === entry.android.md5 && store?.entries.includes(entry) ? entry.android.uri : undefined
}

// Losing the encrypted payload does not imply that the system export was removed.
// Keep its receipt for the separate online version and local checksum checks.
async function dropPayload(s: Store, entry: Entry) {
  const remaining = s.entries.filter(item => item !== entry)
  if (entry.android) {
    const { key, stat, android } = entry
    remaining.push({ key, stat, android, id: (await import('expo-crypto')).randomUUID(), stored: 0, receiptOnly: true })
  }
  await publish(s, remaining)
}

export async function findDownload(ref?: DownloadRef): Promise<LocalDownload | undefined> {
  if (!ref || ref.epoch !== epoch) return
  return exclusive(async () => {
    check(ref)
    if (!store) {
      const fs = await import('expo-file-system/legacy')
      if (!fs.cacheDirectory || !(await fs.getInfoAsync(fs.cacheDirectory + DIRECTORY)).exists) return
    }
    const s = await openStore()
    const entry = s.entries.find(item => item.key === ref.key)
    if (!entry || entry.receiptOnly) return
    const dir = s.root + entry.id + '/'
    if (!(await s.fs.getInfoAsync(dir)).exists) {
      await dropPayload(s, entry)
      return
    }
    if (s.entries[0] !== entry) await publish(s, [entry, ...s.entries.filter(item => item !== entry)])
    check(ref)
    const { stat, office } = entry
    const size = stat.bytes!
    const chunk = async (prefix: string, offset: number, total: number, signal?: AbortSignal) => {
      check(ref, signal)
      const part = prefix + offset
      try {
        const raw = await s.fs.readAsStringAsync(dir + part)
        const data = decryptFrame(s.secret, JSON.parse(raw), aad(entry, part))
        if (data.length !== Math.min(PREVIEW_CHUNK_BYTES, total - offset)) throw new Error()
        check(ref, signal)
        return data
      } catch {
        if (!signal?.aborted && ref.epoch === epoch) {
          await exclusive(async () => {
            if (s === store && s.entries.includes(entry)) await dropPayload(s, entry)
          }).catch(() => {})
        }
        throw new DownloadUnavailable()
      }
    }
    const reader: WorkspaceReader = {
      // Re-exporting authenticated bytes from disk uses no network allowance.
      downloadLimit: () => size,
      async statFile() { check(ref); return stat },
      async readBytes(_session, _path, offset, length, signal) {
        check(ref, signal)
        if (offset === size) return { ...stat, offset, data: new Uint8Array(), eof: true }
        const start = offset - offset % PREVIEW_CHUNK_BYTES
        const block = await chunk('f', start, size, signal)
        const data = block.subarray(offset - start, offset - start + length)
        return { ...stat, offset, data, eof: offset + data.length === stat.bytes }
      },
      async officeGeneration() { return entry.id },
      async renderOfficePdf(_session, _path, signal) {
        if (!office) throw new DownloadUnavailable()
        const data = new Uint8Array(office.size)
        for (let offset = 0; offset < office.size; offset += PREVIEW_CHUNK_BYTES) {
          data.set(await chunk('p', offset, office.size, signal), offset)
        }
        return { ...stat, generation: entry.id, data, offset: 0, eof: true, bytes: data.length, missingFonts: office.missingFonts }
      },
    }
    return { reader, stat, office: !!office }
  }).catch(() => undefined)
}

// An inbox entry refers to the saved revision, even if the workspace path
// has since been reused. Never feed a mutable public export to a renderer.
export async function findSavedDownload(ref: DownloadRef | undefined, saved?: WorkspaceFileStat) {
  if (!saved) return
  const local = await findDownload(ref)
  return local && sameFileIdentity(saved, local.stat) ? local : undefined
}

export async function findSavedPreview(ref: DownloadRef | undefined, path: string, saved?: WorkspaceFileStat) {
  const kind = classifyWorkspaceFile(path)
  if (kind === 'unsupported' || !saved) return
  const local = await findSavedDownload(ref, saved)
  if (!local || (kind === 'office' && !local.office)) return
  return local
}

export class DownloadUnavailable extends Error {}

// Mutable workspace paths require a fresh stat online. Immutable journal
// attachments, explicit Bot snapshots and offline copies are local-only reads.
// A failed online stat (including a permission denial) must propagate.
export async function resolveDownload(
  ref: DownloadRef | undefined, remoteStat?: () => Promise<WorkspaceFileStat>,
): Promise<{ local?: LocalDownload; changed?: boolean }> {
  const local = await findDownload(ref)
  if (!local) return {}
  if (remoteStat && !sameFileIdentity(local.stat, await remoteStat())) return { changed: true }
  return { local }
}
