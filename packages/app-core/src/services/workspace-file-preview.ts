import { base64ToBytes, bytesToBase64, workspaceUploadMaxBytes } from '@ds-harness-remote/protocol'
import { connectionLog } from './connection-log'
import { IMAGE_EXTENSION_TYPES, imagePreviewMetadata, matchesPreviewMime, previewThumbnail, MAX_IMAGE_DIMENSION, MAX_IMAGE_PIXELS } from './image-preview-metadata'
import { MAX_PDF_PREVIEW_BYTES, type SessionTools, type WorkspaceFileStat } from './session-tools'
import { decodeUtf8Bytes } from './utf8'

export type WorkspaceReader = Pick<SessionTools, 'downloads' | 'downloadLimit' | 'statFile' | 'readBytes' | 'officeGeneration' | 'renderOfficePdf'>
export type PreviewKind = 'text' | 'image' | 'pdf' | 'office' | 'video' | 'unsupported'

/** Local image decoding budget. File transfers use the current connection limit. */
export const MAX_DOWNLOAD_BYTES = 100 * 1024 * 1024
export const MAX_PREVIEW_BYTES = 8 * 1024 * 1024
export { MAX_PDF_PREVIEW_BYTES }
export const PREVIEW_CHUNK_BYTES = 512 * 1024
export const MAX_OFFICE_SOURCE_BYTES = 50 * 1024 * 1024
export const MAX_MISSING_FONTS = 32
export const MAX_MISSING_FONT_NAME_LENGTH = 256

export const WORKSPACE_PREVIEW_TOO_LARGE = 'workspace-preview/too-large'
export const WORKSPACE_PREVIEW_CHANGED = 'workspace-preview/changed'
export const WORKSPACE_PREVIEW_INVALID = 'workspace-preview/invalid'
export const WORKSPACE_PREVIEW_UNSUPPORTED = 'workspace-preview/unsupported'

/** Matches RemoteClientError so callers can keep treating cancellation as cancellation. */
const ABORTED = 'RPC_ABORTED'

export interface WorkspacePreview {
  data: string
  mimeType: string
  missingFonts: string[]
  originalUri?: () => string
  /** File version verified when a direct image/PDF preview read completed. */
  version?: string
}

export interface WorkspaceDownloadProgress {
  receivedBytes: number
  totalBytes?: number
}

/** Types the Host converts through officeKit / officeToPdf; nothing else is sent for conversion. */
const OFFICE_EXTENSIONS = new Set(['doc', 'docx', 'ppt', 'pptx', 'xls', 'xlsx'])

// Only local containers. Playlists may reference other resources, and .ts/.mts
// are source files in the workspace viewer.
const VIDEO_TYPES = {
  mp4: 'video/mp4', mov: 'video/quicktime', m4v: 'video/x-m4v', '3gp': 'video/3gpp',
  webm: 'video/webm', mkv: 'video/x-matroska',
}

export function workspaceVideoExtension(path: string, platform: string): string | undefined {
  const ext = extensionOf(path)
  if (!ext || !Object.hasOwn(VIDEO_TYPES, ext)) return
  if (platform === 'android' || (platform === 'ios' && ext !== 'webm' && ext !== 'mkv')) return ext
}

/** SVG stays inert text. HTML stays UTF-8 text here; the viewer applies its own static-only renderer. */
const TEXT_EXTENSIONS = new Set([
  'bat', 'c', 'cc', 'cfg', 'cmd', 'conf', 'cpp', 'cs', 'css', 'csv', 'cts', 'cxx',
  'fish', 'gql', 'go', 'graphql', 'h', 'hpp', 'htm', 'html', 'ini', 'java',
  'js', 'json', 'json5', 'jsonc', 'jsx', 'kt', 'kts', 'less', 'log', 'lua', 'm',
  'markdown', 'md', 'mdx', 'mjs', 'mts', 'php', 'pl', 'properties', 'ps1', 'py',
  'rb', 'rs', 'scss', 'sh', 'sql', 'svelte', 'svg', 'swift', 'tex', 'toml', 'ts',
  'tsv', 'tsx', 'txt', 'vue', 'xml', 'yaml', 'yml', 'zsh',
])

const TEXT_NAMES = new Set([
  '.dockerignore', '.editorconfig', '.gitattributes', '.gitignore', '.nvmrc',
  'authors', 'changelog', 'copying', 'dockerfile', 'gemfile', 'jenkinsfile',
  'license', 'makefile', 'notice', 'procfile', 'rakefile', 'readme', 'vagrantfile',
])

const PDF_MAGIC = [0x25, 0x50, 0x44, 0x46, 0x2d]
const PDF_TRAILER = [0x25, 0x25, 0x45, 0x4f, 0x46]
const PDF_TRAILER_SEARCH_BYTES = 2048

export function classifyWorkspaceFile(path: string): PreviewKind {
  const extension = extensionOf(path)
  const kind = extensionKind(extension)
  if (kind !== undefined) return kind
  return extension === undefined && TEXT_NAMES.has(baseName(path).toLowerCase()) ? 'text' : 'unsupported'
}

export async function loadWorkspaceTextPreview(
  tools: WorkspaceReader,
  sessionId: string,
  path: string,
  signal?: AbortSignal,
): Promise<string> {
  let stage: 'file-read' | 'text-decode' = 'file-read'
  try {
    const { bytes } = await readBoundedBytes(tools, sessionId, path, MAX_PREVIEW_BYTES, signal)
    stage = 'text-decode'
    const text = decodeUtf8Bytes(bytes)?.replace(/^\uFEFF/u, '')
    if (text === undefined) throw invalid('The file is not valid UTF-8 text.')
    connectionLog('workspace-text-preview', { outcome: 'completed' })
    return text
  } catch (error) {
    if (!signal?.aborted) {
      const details = isRecord(error) && isRecord(error.details) ? error.details : undefined
      connectionLog('workspace-text-preview', {
        outcome: 'failed',
        stage,
        errorName: error instanceof Error ? error.name : 'unknown',
        ...(details?.reason === 'outside-root' ? { reason: 'outside-root' } : {}),
      })
    }
    throw error
  }
}

export async function loadWorkspacePreview(
  tools: WorkspaceReader,
  sessionId: string,
  path: string,
  kind: 'image' | 'pdf' | 'office',
  signal?: AbortSignal,
  onOfficeSource?: (stat: WorkspaceFileStat) => void,
): Promise<WorkspacePreview> {
  if (kind === 'office') return loadOfficePreview(tools, sessionId, path, signal, onOfficeSource)
  assertActive(signal)
  const { bytes, version } = await readBoundedBytes(tools, sessionId, path,
    kind === 'pdf' ? MAX_PDF_PREVIEW_BYTES : MAX_DOWNLOAD_BYTES, signal)
  if (kind === 'pdf') return { data: encodePreview(bytes), mimeType: pdfPreviewType(path, bytes), missingFonts: [], version }
  const result = await workspaceImagePreview(path, bytes)
  assertActive(signal)
  return { ...result, version }
}

async function loadOfficePreview(
  tools: WorkspaceReader,
  sessionId: string,
  path: string,
  signal?: AbortSignal,
  onOfficeSource?: (stat: WorkspaceFileStat) => void,
): Promise<WorkspacePreview> {
  if (!OFFICE_EXTENSIONS.has(extensionOf(path) ?? '')) {
    throw unsupported('Only known Office document types can be converted for preview.')
  }
  assertActive(signal)
  const before = requireStat(await tools.statFile(sessionId, path, signal))
  if (before.bytes !== undefined && before.bytes > MAX_OFFICE_SOURCE_BYTES) {
    throw sizeLimit('The document exceeds the Office preview size limit.', { bytes: before.bytes, maxBytes: MAX_OFFICE_SOURCE_BYTES })
  }
  assertActive(signal)
  const generation = await tools.officeGeneration(signal)
  if (typeof generation !== 'string' || generation.length === 0) {
    throw invalid('The Host returned an invalid Office conversion generation.')
  }
  assertActive(signal)
  const preview = parseOfficeRender(await tools.renderOfficePdf(sessionId, path, signal), before, generation)
  assertActive(signal)
  const after = requireStat(await tools.statFile(sessionId, path, signal))
  if (!sameFileIdentity(before, after)) throw changed('The document changed while it was being converted.')
  assertActive(signal)
  onOfficeSource?.(after)
  return preview
}

async function readBoundedBytes(
  tools: WorkspaceReader,
  sessionId: string,
  path: string,
  limit: number,
  signal?: AbortSignal,
): Promise<{ bytes: Uint8Array; version: string }> {
  const chunks: Uint8Array[] = []
  let total = 0
  const stat = await readBoundedChunks(tools, sessionId, path, limit, bytes => {
    chunks.push(bytes)
    total += bytes.byteLength
  }, signal)
  return { bytes: concatBytes(chunks, total), version: stat.version }
}

async function readBoundedChunks(
  tools: WorkspaceReader,
  sessionId: string,
  path: string,
  limit: number,
  write: (bytes: Uint8Array) => void | Promise<void>,
  signal?: AbortSignal,
  onProgress?: (progress: WorkspaceDownloadProgress) => void,
): Promise<WorkspaceFileStat> {
  assertActive(signal)
  const before = requireStat(await tools.statFile(sessionId, path, signal))
  if (before.bytes !== undefined && before.bytes > limit) {
    throw sizeLimit('The file exceeds the preview size limit.', { bytes: before.bytes, maxBytes: limit })
  }
  const checkNetwork = (bytes: number) => {
    if (tools.downloadLimit && bytes > tools.downloadLimit()) {
      throw Object.assign(new Error('File exceeds the connection limit.'), { code: 'WORKSPACE_TOO_LARGE' })
    }
  }
  checkNetwork(before.bytes ?? 0)
  let total = before.bytes
  let read = 0
  let ended = false
  assertActive(signal)
  onProgress?.({ receivedBytes: read, totalBytes: total })
  // CodexWorkspaceBridge returns Base64 for readBytes. The Host's binary
  // download endpoint requires Uint8Array, even when advertised globally.
  // The scoped readBytes path below decodes and validates each bounded chunk.
  if (tools.downloads?.binary && !sessionId.startsWith('codex:')) {
    await tools.downloads.stream({ sessionId, path, maxBytes: limit, expectedBytes: total, signal }, async (bytes, offset, totalBytes) => {
      await write(bytes)
      assertActive(signal)
      read = offset + bytes.byteLength
      onProgress?.({ receivedBytes: read, totalBytes })
    })
    ended = true
  }
  while (!ended) {
    checkNetwork(total ?? read)
    assertActive(signal)
    if (total !== undefined && total > limit) {
      throw sizeLimit('The file exceeds the preview size limit.', { bytes: total, maxBytes: limit })
    }
    // Unknown sizes are read in fixed chunks; a known size is probed once at its declared end.
    const length = total === undefined
      ? Math.min(PREVIEW_CHUNK_BYTES, limit + 1 - read)
      : Math.min(PREVIEW_CHUNK_BYTES, Math.max(1, total - read))
    const chunk = parseChunk(await tools.readBytes(sessionId, path, read, length, signal), {
      absolutePath: before.absolutePath,
      version: before.version,
      offset: read,
      length,
      totalBytes: total,
    })
    if (chunk.totalBytes !== undefined) total = chunk.totalBytes
    read += chunk.data.byteLength
    if (read > limit) throw sizeLimit('The file exceeds the preview size limit.', { bytes: read, maxBytes: limit })
    checkNetwork(total ?? read)
    if (total !== undefined && read > total) throw changed('The file grew while it was being read.')
    if (chunk.eof && total !== undefined && read !== total) throw changed('The file changed while it was being read.')
    assertActive(signal)
    await write(chunk.data)
    assertActive(signal)
    onProgress?.({ receivedBytes: read, totalBytes: total ?? (chunk.eof ? read : undefined) })
    ended = chunk.eof
  }
  assertActive(signal)
  const after = requireStat(await tools.statFile(sessionId, path, signal))
  if (!sameFileIdentity(before, after)) throw changed('The file changed while it was being read.')
  assertActive(signal)
  return { ...after, bytes: read }
}

interface ChunkExpectation {
  absolutePath: string
  version: string
  offset: number
  length: number
  totalBytes?: number
}

function parseChunk(value: unknown, expected: ChunkExpectation): { data: Uint8Array; eof: boolean; totalBytes?: number } {
  if (!isRecord(value)) throw invalid('The Host returned an invalid file chunk.')
  if (value.absolutePath !== expected.absolutePath) throw invalid('The Host returned a file chunk for a different path.')
  if (value.version !== expected.version) throw changed('The file changed while it was being read.')
  if (value.offset !== expected.offset) throw invalid('The Host returned a file chunk at an unexpected offset.')
  if (typeof value.eof !== 'boolean') throw invalid('The Host returned an invalid file chunk boundary.')
  const totalBytes = bytesOf(value.bytes)
  if (totalBytes !== undefined && expected.totalBytes !== undefined && totalBytes !== expected.totalBytes) {
    throw changed('The file size changed while it was being read.')
  }
  const data = previewBytes(value.data, expected.length)
  if (data.byteLength > expected.length) throw invalid('The Host returned a file chunk larger than requested.')
  if (!value.eof && data.byteLength === 0) throw invalid('The Host returned an empty file chunk before the end of the file.')
  return { data, eof: value.eof, totalBytes }
}

function parseOfficeRender(value: unknown, source: WorkspaceFileStat, generation: string): WorkspacePreview {
  if (!isRecord(value)) throw invalid('The Host returned an invalid Office preview.')
  if (value.absolutePath !== source.absolutePath) throw invalid('The Host converted a different document.')
  if (value.version !== source.version) throw changed('The document changed while it was being converted.')
  if (value.generation !== generation) throw changed('The Office conversion engine changed during the preview.')
  if (value.offset !== 0 || value.eof !== true) throw invalid('The Host returned an incomplete Office preview.')
  const declared = bytesOf(value.bytes)
  if (declared !== undefined && declared > MAX_PDF_PREVIEW_BYTES) {
    throw sizeLimit('The converted preview exceeds the preview size limit.', { bytes: declared, maxBytes: MAX_PDF_PREVIEW_BYTES })
  }
  if ((typeof value.data === 'string' && value.data.length > base64Length(MAX_PDF_PREVIEW_BYTES))
    || (value.data instanceof Uint8Array && value.data.byteLength > MAX_PDF_PREVIEW_BYTES)) {
    throw sizeLimit('The converted preview exceeds the preview size limit.', { maxBytes: MAX_PDF_PREVIEW_BYTES })
  }
  const data = previewBytes(value.data, MAX_PDF_PREVIEW_BYTES)
  if (data.byteLength === 0) throw invalid('The Host returned an empty Office preview.')
  if (data.byteLength > MAX_PDF_PREVIEW_BYTES) {
    throw sizeLimit('The converted preview exceeds the preview size limit.', { bytes: data.byteLength, maxBytes: MAX_PDF_PREVIEW_BYTES })
  }
  if (declared !== undefined && declared !== data.byteLength) {
    throw invalid('The Host declared a different converted preview size.')
  }
  if (!startsWithBytes(data, PDF_MAGIC) || !containsPdfTrailer(data)) {
    throw invalid('The Host returned a converted preview that is not a complete PDF.')
  }
  return { data: typeof value.data === 'string' ? value.data : encodePreview(data), mimeType: 'application/pdf', missingFonts: parseMissingFonts(value.missingFonts) }
}

function parseMissingFonts(value: unknown): string[] {
  if (!Array.isArray(value)
    || value.some(font => typeof font !== 'string' || font.length === 0 || font.length > MAX_MISSING_FONT_NAME_LENGTH)) {
    throw invalid('The Host returned an invalid missing font list.')
  }
  return value.slice(0, MAX_MISSING_FONTS)
}

const PREVIEW_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'

// Fill a bounded ASCII buffer instead of allocating a string per triplet.
// Keep canonical padding and the no-TextDecoder fallback in the shared codec.
function encodePreview(bytes: Uint8Array): string {
  const stride = 3 * 64 * 1024
  const parts: string[] = []
  const end = bytes.length - bytes.length % 3
  let offset = 0
  if (end >= 4096 && typeof TextDecoder !== 'undefined') {
    const ascii = new Uint8Array(Math.min(stride, end) / 3 * 4)
    while (offset < end) {
      const stop = Math.min(offset + stride, end)
      let written = 0
      for (let i = offset; i < stop; i += 3) {
        const value = (bytes[i]! << 16) | (bytes[i + 1]! << 8) | bytes[i + 2]!
        ascii[written++] = PREVIEW_ALPHABET.charCodeAt(value >>> 18)
        ascii[written++] = PREVIEW_ALPHABET.charCodeAt((value >>> 12) & 63)
        ascii[written++] = PREVIEW_ALPHABET.charCodeAt((value >>> 6) & 63)
        ascii[written++] = PREVIEW_ALPHABET.charCodeAt(value & 63)
      }
      const part = decodeUtf8Bytes(ascii.subarray(0, written))
      if (part === undefined) break
      parts.push(part)
      offset = stop
    }
  }
  for (; offset < bytes.length; offset += stride) {
    parts.push(bytesToBase64(bytes.subarray(offset, offset + stride)))
  }
  return parts.join('')
}

async function workspaceImagePreview(path: string, bytes: Uint8Array): Promise<WorkspacePreview> {
  const metadata = imagePreviewMetadata(bytes)
  if (!metadata.ok && metadata.reason !== 'too-large') {
    if (metadata.reason === 'invalid') throw invalid('The image header cannot be read reliably.')
    throw unsupported('The file does not contain a supported image.')
  }
  const extension = extensionOf(path)
  const mimeType = extension === undefined ? metadata.mimeType : IMAGE_EXTENSION_TYPES[extension]
  if (!mimeType || !matchesPreviewMime(metadata.mimeType, mimeType)) {
    throw unsupported('The image content does not match its file extension.')
  }
  if (metadata.ok) return { data: encodePreview(bytes), mimeType, missingFonts: [] }
  const data = await previewThumbnail(bytes, metadata.mimeType)
  if (!data) {
    throw sizeLimit('The image exceeds the preview decoding budget.', {
      width: metadata.width,
      height: metadata.height,
      maxDimension: MAX_IMAGE_DIMENSION,
      maxPixels: MAX_IMAGE_PIXELS,
    })
  }
  return {
    data, mimeType: 'image/jpeg', missingFonts: [],
    originalUri: () => `data:${mimeType};base64,${encodePreview(bytes)}`,
  }
}

function pdfPreviewType(path: string, bytes: Uint8Array): string {
  const extension = extensionOf(path)
  const kind = extensionKind(extension)
  if (kind !== undefined && kind !== 'pdf') throw unsupported('The file extension does not describe a PDF document.')
  if (!startsWithBytes(bytes, PDF_MAGIC)) throw unsupported('The file does not contain a PDF document.')
  return 'application/pdf'
}

function requireStat(value: unknown): WorkspaceFileStat {
  if (!isRecord(value)) throw invalid('The Host returned an invalid file status.')
  if (typeof value.absolutePath !== 'string' || value.absolutePath.length === 0) {
    throw invalid('The Host returned a file status without an absolute path.')
  }
  if (typeof value.version !== 'string' || value.version.length === 0) {
    throw invalid('The Host returned a file status without a version.')
  }
  const bytes = bytesOf(value.bytes)
  return { absolutePath: value.absolutePath, version: value.version, ...(bytes === undefined ? {} : { bytes }) }
}

export function sameFileIdentity(before: WorkspaceFileStat, after: WorkspaceFileStat): boolean {
  if (before.absolutePath !== after.absolutePath || before.version !== after.version) return false
  return before.bytes === undefined || after.bytes === undefined || before.bytes === after.bytes
}

function bytesOf(value: unknown): number | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw invalid('The Host returned an invalid file size.')
  }
  return value
}

function containsPdfTrailer(bytes: Uint8Array): boolean {
  const start = Math.max(0, bytes.byteLength - PDF_TRAILER_SEARCH_BYTES)
  for (let index = bytes.byteLength - PDF_TRAILER.length; index >= start; index -= 1) {
    if (startsWithBytes(bytes.subarray(index), PDF_TRAILER)) return true
  }
  return false
}

function extensionOf(path: string): string | undefined {
  const name = baseName(path)
  const dot = name.lastIndexOf('.')
  return dot > 0 && dot < name.length - 1 ? name.slice(dot + 1).toLowerCase() : undefined
}

function baseName(path: string): string {
  const normalized = path.replace(/\\/gu, '/')
  return normalized.slice(normalized.lastIndexOf('/') + 1)
}

function extensionKind(extension: string | undefined): PreviewKind | undefined {
  if (extension === undefined) return undefined
  if (IMAGE_EXTENSION_TYPES[extension] !== undefined) return 'image'
  if (extension === 'pdf') return 'pdf'
  if (Object.hasOwn(VIDEO_TYPES, extension)) return 'video'
  if (OFFICE_EXTENSIONS.has(extension)) return 'office'
  if (TEXT_EXTENSIONS.has(extension)) return 'text'
  return undefined
}

function startsWithBytes(bytes: Uint8Array, pattern: readonly number[]): boolean {
  if (bytes.byteLength < pattern.length) return false
  for (let index = 0; index < pattern.length; index += 1) {
    if (bytes[index] !== pattern[index]) return false
  }
  return true
}

function concatBytes(chunks: readonly Uint8Array[], totalBytes: number): Uint8Array {
  const bytes = new Uint8Array(totalBytes)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  return bytes
}

function base64Length(maxBytes: number): number {
  return 4 * Math.ceil(maxBytes / 3)
}

/** The shared Gateway restores byte arrays; ACP and older carriers keep Base64. */
function previewBytes(value: unknown, maxBytes: number): Uint8Array {
  if (value instanceof Uint8Array) {
    if (value.byteLength > maxBytes) throw invalid('The Host returned a preview payload larger than allowed.')
    return value
  }
  if (typeof value !== 'string') throw invalid('The Host returned an invalid preview payload.')
  if (value.length > base64Length(maxBytes)) throw invalid('The Host returned a preview payload larger than allowed.')
  return base64ToBytes(value, {
    canonical: true,
    createError: reason => invalid(reason === 'non-canonical'
      ? 'The Host returned non-canonical preview data.'
      : 'The Host returned malformed preview data.'),
  })
}

function assertActive(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw previewError(ABORTED, 'The workspace preview was cancelled.')
}

function invalid(message: string): Error {
  return previewError(WORKSPACE_PREVIEW_INVALID, message)
}

function unsupported(message: string): Error {
  return previewError(WORKSPACE_PREVIEW_UNSUPPORTED, message)
}

function changed(message: string): Error {
  return previewError(WORKSPACE_PREVIEW_CHANGED, message)
}

function sizeLimit(message: string, details: Record<string, unknown>): Error {
  return previewError(WORKSPACE_PREVIEW_TOO_LARGE, message, details)
}

function previewError(code: string, message: string, details: Record<string, unknown> = {}): Error {
  return Object.assign(new Error(message), { code, details })
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Original bytes, including Office sources; never saves the converted preview. */
export async function loadWorkspaceDownload(
  tools: WorkspaceReader,
  sessionId: string,
  path: string,
  write: (bytes: Uint8Array) => void | Promise<void>,
  signal?: AbortSignal,
  onProgress?: (progress: WorkspaceDownloadProgress) => void,
): Promise<WorkspaceFileStat> {
  const limit = tools.downloadLimit?.() ?? workspaceUploadMaxBytes(undefined)
  return readBoundedChunks(tools, sessionId, path, limit, write, signal, onProgress)
}

const SAFE_OPEN_MIME_TYPES: Readonly<Record<string, string>> = {
  pdf: 'application/pdf',
  ...IMAGE_EXTENSION_TYPES,
  ...VIDEO_TYPES,
  avi: 'video/x-msvideo',
  wmv: 'video/x-ms-wmv',
  flv: 'video/x-flv',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  txt: 'text/plain',
  log: 'text/plain',
  md: 'text/plain',
  markdown: 'text/plain',
  csv: 'text/csv',
  json: 'application/json',
  xml: 'application/xml',
}

const MAX_OPEN_FILE_NAME_LENGTH = 120
const PRESERVED_EXTENSION_RE = /\.[A-Za-z0-9]{1,12}$/u

function openFileBasename(path: string): string {
  const clean = path.replace(/[\\/]+$/u, '')
  return clean.split(/[\\/]/u).pop() || clean || 'file'
}

export function sanitizeOpenFileName(rawName: string): string {
  const base = openFileBasename(rawName)
    .replace(/[\x00-\x1f\x7f]/gu, '')
    .replace(/[<>:"/\\|?*]/gu, '_')
    .replace(/^\.+|[. ]+$/gu, '')
    .trim()
  if (base === '' || base === '.' || base === '..') return 'file'
  if (base.length <= MAX_OPEN_FILE_NAME_LENGTH) return base
  const extMatch = PRESERVED_EXTENSION_RE.exec(base)
  const ext = extMatch && extMatch[0].length < MAX_OPEN_FILE_NAME_LENGTH ? extMatch[0] : ''
  const rawStem = ext ? base.slice(0, base.length - ext.length) : base
  const stem = rawStem.slice(0, Math.max(1, MAX_OPEN_FILE_NAME_LENGTH - ext.length)).replace(/[. ]+$/u, '') || 'file'
  return `${stem}${ext}`
}

export function safeOpenMimeType(fileName: string): string {
  const ext = extensionOf(fileName)
  return ext && Object.hasOwn(SAFE_OPEN_MIME_TYPES, ext) ? SAFE_OPEN_MIME_TYPES[ext]! : 'application/octet-stream'
}

// Only for user-initiated ACTION_VIEW. Never use wildcard types for saving or preview.
export async function androidViewerMimeType(
  name: string,
  lookup?: (extension: string) => Promise<string | null>,
): Promise<string> {
  const ext = extensionOf(name)
  if (!ext) return '*/*'
  if (ext === 'apk') return 'application/vnd.android.package-archive'
  if (/^(?:html?|xhtml|svgz?)$/u.test(ext)) return 'application/octet-stream'
  const system = await lookup?.(ext)
  if (system && system !== 'application/octet-stream' && system !== 'application/vnd.android.package-archive') {
    return system
  }
  const fallback = safeOpenMimeType(name)
  return fallback === 'application/octet-stream' ? '*/*' : fallback
}
