import { MAX_DOWNLOAD_BYTES } from './workspace-file-preview'
import { PREVIEW_IMAGE_MIMES } from './image-preview-metadata'
import type { IosFileDestination } from './ios-file-export'

/**
 * Pure save-to-device pipeline for fullscreen chat images. No react-native or
 * expo imports: every platform capability is injected via `ChatImageSaveDeps`,
 * mirroring `createChatImageLoader`'s dependency-injection style. The native
 * defaults live in `chat-image-save-native.ts`.
 */

export const IMAGE_SAVE_MAX_BYTES = MAX_DOWNLOAD_BYTES
/**
 * Must match the native `DshRemoteDownloads.prepare` allowlist prefix (see
 * `RemoteDownloadsModule.kt`); the workspace file viewer shares it, so stale
 * sweeps can clean both pipelines' leftovers.
 */
const IMAGE_SAVE_TEMP_PREFIX = 'workspace-download-'
const EXTENSION_BY_MIME: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'image/heic': '.heic',
  'image/heif': '.heif',
}
const MIME_BY_EXTENSION: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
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
  writeSafFile(safUri: string, base64: string): Promise<void>
  cacheUri: string
  joinCachePath(name: string): string
  copyToCache(sourceUri: string, targetUri: string): Promise<void>
  writeCacheBase64(targetUri: string, base64: string): Promise<void>
  readCacheBase64(sourceUri: string): Promise<string>
  deleteFile(uri: string): Promise<void>
  exportOnIos(
    name: string, destination: IosFileDestination, write: (uri: string) => Promise<void>, signal?: AbortSignal,
  ): Promise<boolean>
  /** Best-effort sweep of stale temp files from crashed runs. */
  sweepStaleCacheFiles(prefix: string, maxAgeMs: number): Promise<void>
  uuid(): string
}

export type ChatImageSaver = (
  uri: string, name?: string, destination?: IosFileDestination, signal?: AbortSignal,
) => Promise<'downloads' | 'saved' | 'cancelled'>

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
 * Validate an already-screened data URI without decoding it. Re-checks the
 * same boundaries as `validatedImageDataUri` (mime whitelist, size cap, base64
 * charset) so the verified payload can be written to disk as-is instead of
 * being decoded and re-encoded.
 */
export function validatedDataUriPayload(uri: string): { mediaType: string; base64: string } {
  const match = /^data:([^;,]+);base64,([\s\S]+)$/u.exec(uri)
  if (match === null || !PREVIEW_IMAGE_MIMES.has(match[1]!)) throw new Error('Unsupported image data')
  const base64 = match[2]!
  if (base64.length > Math.ceil(IMAGE_SAVE_MAX_BYTES / 3) * 4) throw new Error('Image too large to save')
  if (base64.length % 4 || !/^[A-Za-z\d+/]+={0,2}$/u.test(base64)) throw new Error('Invalid base64 payload')
  const padding = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0
  if (base64.length / 4 * 3 - padding > IMAGE_SAVE_MAX_BYTES) throw new Error('Image too large to save')
  return { mediaType: match[1]!, base64 }
}

/** Decode a validated data URI; used by tests and any caller that needs raw bytes. */
export function decodeDataUri(uri: string): ImageBytes {
  const { mediaType, base64 } = validatedDataUriPayload(uri)
  const bytes = decodeBase64(base64)
  if (bytes.byteLength === 0 || bytes.byteLength > IMAGE_SAVE_MAX_BYTES) throw new Error('Image too large to save')
  return { mediaType, bytes }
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
  if (mediaType !== undefined && PREVIEW_IMAGE_MIMES.has(mediaType)) {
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
  return async (uri, name, destination = 'photos', signal) => {
    if (active || signal?.aborted) return 'cancelled'
    active = true
    let tempUri: string | undefined
    try {
      let fileName: string
      let base64Payload: string | undefined
      let mediaType: string | undefined
      let write: (target: string) => Promise<void>
      if (uri.startsWith('data:')) {
        const validated = validatedDataUriPayload(uri)
        base64Payload = validated.base64
        mediaType = validated.mediaType
        fileName = sanitizeImageFileName(name, mediaType)
        write = target => deps.writeCacheBase64(target, validated.base64)
      } else if (/^(?:file|content):/u.test(uri)) {
        const extension = extensionFromUri(uri)
        fileName = sanitizeImageFileName(name, extension)
        mediaType = extension === undefined ? undefined : MIME_BY_EXTENSION[extension]
        write = target => deps.copyToCache(uri, target)
      } else {
        throw new Error('Unsupported image source')
      }
      if (deps.platform === 'ios') {
        return await deps.exportOnIos(fileName, destination, write, signal) ? 'saved' : 'cancelled'
      }
      await deps.sweepStaleCacheFiles(IMAGE_SAVE_TEMP_PREFIX, IMAGE_SAVE_TEMP_MAX_AGE_MS).catch(() => {})
      tempUri = deps.joinCachePath(`${IMAGE_SAVE_TEMP_PREFIX}${deps.uuid()}-${fileName}`)
      await write(tempUri)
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
        const payload = base64Payload ?? await deps.readCacheBase64(tempUri!)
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
