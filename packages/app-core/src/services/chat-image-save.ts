/**
 * Pure save-to-device pipeline for fullscreen chat images. No react-native or
 * expo imports: every platform capability is injected via `ChatImageSaveDeps`,
 * mirroring `createChatImageLoader`'s dependency-injection style. The native
 * defaults live in `chat-image-save-native.ts`.
 */

export const IMAGE_SAVE_MAX_BYTES = 8 * 1024 * 1024
const SUPPORTED_IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])
const IMAGE_SAVE_TEMP_PREFIX = 'chat-image-save-'
const EXTENSION_BY_MIME: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
}
const MAX_FILE_NAME_LENGTH = 120

export interface ImageBytes { mediaType: string; bytes: Uint8Array }

export interface ChatImageDownloads {
  supported: boolean
  prepare(source: string, name: string): Promise<string>
  finish(uri: string, publish: boolean): Promise<void>
}

export interface ChatImageSaveDeps {
  platform: string
  downloads: ChatImageDownloads | undefined
  /** Android SAF permission prompt; undefined when SAF is unavailable. */
  requestDirectoryPermissions: (() => Promise<{ granted: boolean; directoryUri: string }>) | undefined
  createSafFile(directoryUri: string, name: string, mediaType: string): Promise<string>
  writeSafFile(safUri: string, bytes: Uint8Array): Promise<void>
  cacheUri: string
  joinCachePath(name: string): string
  copyToCache(sourceUri: string, targetUri: string): Promise<void>
  writeCacheBytes(targetUri: string, bytes: Uint8Array): Promise<void>
  readCacheBytes(sourceUri: string): Promise<Uint8Array>
  deleteFile(uri: string): Promise<void>
  moveToDocument(tempUri: string, name: string): Promise<void>
  /** Best-effort sweep of stale temp files from crashed runs. */
  sweepStaleCacheFiles(prefix: string, maxAgeMs: number): Promise<void>
  uuid(): string
}

export type ChatImageSaver = (uri: string, name?: string) => Promise<'downloads' | 'saved' | 'cancelled'>

export const IMAGE_SAVE_TEMP_MAX_AGE_MS = 10 * 60_000

const base64Alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'

/** Pure base64 decode without relying on Hermes `atob` availability. */
export function decodeBase64(value: string): Uint8Array {
  const clean = value.replace(/[\s=]+/gu, '')
  const out = new Uint8Array(Math.floor(clean.length * 3 / 4))
  let bytes = 0
  let buffer = 0
  let bits = 0
  for (const char of clean) {
    const index = base64Alphabet.indexOf(char)
    if (index === -1) throw new Error('Invalid base64 payload')
    buffer = (buffer << 6) | index
    bits += 6
    if (bits >= 8) {
      bits -= 8
      out[bytes++] = (buffer >> bits) & 0xff
    }
  }
  return bytes === out.length ? out : out.slice(0, bytes)
}

/**
 * Decode an already-screened data URI. Re-checks the same boundaries as
 * `validatedImageDataUri` (mime whitelist, size cap) so there is a single
 * verified path into native decoders and the file system.
 */
export function decodeDataUri(uri: string): ImageBytes {
  const match = /^data:([^;,]+);base64,([\s\S]+)$/u.exec(uri)
  if (match === null || !SUPPORTED_IMAGE_MIMES.has(match[1]!)) throw new Error('Unsupported image data')
  const payload = match[2]!
  if (payload.length > Math.ceil(IMAGE_SAVE_MAX_BYTES / 3) * 4) throw new Error('Image too large to save')
  const bytes = decodeBase64(payload)
  if (bytes.byteLength === 0 || bytes.byteLength > IMAGE_SAVE_MAX_BYTES) throw new Error('Image too large to save')
  return { mediaType: match[1]!, bytes }
}

/** Strip paths, control characters and oversized names; default a matching extension. */
export function sanitizeImageFileName(name: string | undefined, mediaType?: string): string {
  let base = (name ?? '')
    .replace(/\\/gu, '/')
    .split('/').pop()!
    .split('?')[0]!
    .replace(/[\u0000-\u001f]/gu, '')
    .trim()
  if (base === '' || base === '.' || base === '..') base = 'image'
  if (base.length > MAX_FILE_NAME_LENGTH) {
    const dot = base.lastIndexOf('.')
    base = (dot > 0 ? base.slice(0, dot) : base).slice(0, MAX_FILE_NAME_LENGTH)
  }
  const hasExtension = /\.[A-Za-z\d]{2,8}$/u.test(base)
  if (mediaType !== undefined && SUPPORTED_IMAGE_MIMES.has(mediaType)) {
    const wanted = EXTENSION_BY_MIME[mediaType]!
    if (!hasExtension) base += wanted
  } else if (!hasExtension) {
    // A bare extension (from a local URI path) or the png default.
    base += /^\.[A-Za-z\d]{2,8}$/u.test(mediaType ?? '') ? mediaType! : '.png'
  }
  return base
}

function extensionFromUri(uri: string): string | undefined {
  const match = /\.([A-Za-z\d]{2,8})(?:[?#].*)?$/u.exec(uri)
  return match?.[1] === undefined ? undefined : `.${match[1].toLowerCase()}`
}

/**
 * Save a fullscreen image. Only two source shapes reach the viewer: an already
 * validated `data:` URI, or a local `file:`/`content:` URI from the optimistic
 * picker. Both land in a cache temp file first (B2: `content:` URIs are never
 * handed to native modules directly), then go through the same Downloads
 * pipeline as the workspace file viewer.
 */
export function createChatImageSaver(deps: ChatImageSaveDeps): ChatImageSaver {
  let active = false
  return async (uri, name) => {
    if (active) return 'cancelled'
    active = true
    let tempUri: string | undefined
    try {
      await deps.sweepStaleCacheFiles(IMAGE_SAVE_TEMP_PREFIX, IMAGE_SAVE_TEMP_MAX_AGE_MS).catch(() => {})
      let fileName: string
      let bytes: Uint8Array | undefined
      let mediaType: string | undefined
      if (uri.startsWith('data:')) {
        const decoded = decodeDataUri(uri)
        bytes = decoded.bytes
        mediaType = decoded.mediaType
        fileName = sanitizeImageFileName(name, mediaType)
        tempUri = deps.joinCachePath(`${IMAGE_SAVE_TEMP_PREFIX}${deps.uuid()}-${fileName}`)
        await deps.writeCacheBytes(tempUri, bytes)
      } else if (/^(?:file|content):/u.test(uri)) {
        fileName = sanitizeImageFileName(name, extensionFromUri(uri))
        tempUri = deps.joinCachePath(`${IMAGE_SAVE_TEMP_PREFIX}${deps.uuid()}-${fileName}`)
        await deps.copyToCache(uri, tempUri)
      } else {
        throw new Error('Unsupported image source')
      }
      if (deps.platform !== 'android') {
        await deps.moveToDocument(tempUri, fileName)
        return 'saved'
      }
      if (deps.downloads?.supported) {
        const pending = await deps.downloads.prepare(tempUri, fileName)
        try {
          await deps.downloads.finish(pending, true)
        } catch (error) {
          await deps.downloads.finish(pending, false).catch(() => {})
          throw error
        }
        return 'downloads'
      }
      if (deps.requestDirectoryPermissions === undefined) throw new Error('No save target available')
      const directory = await deps.requestDirectoryPermissions()
      if (!directory.granted) return 'cancelled'
      const safUri = await deps.createSafFile(directory.directoryUri, fileName, mediaType ?? 'application/octet-stream')
      try {
        const payload = bytes ?? await deps.readCacheBytes(tempUri!)
        await deps.writeSafFile(safUri, payload)
      } catch (error) {
        await deps.deleteFile(safUri).catch(() => {})
        throw error
      }
      return 'saved'
    } finally {
      if (tempUri !== undefined) await deps.deleteFile(tempUri).catch(() => {})
      active = false
    }
  }
}
