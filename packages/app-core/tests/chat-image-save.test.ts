import { describe, expect, it, vi } from 'vitest'

// The saver is pure dependency injection; nothing platform-specific is imported.
import {
  createChatImageSaver,
  decodeBase64,
  decodeDataUri,
  IMAGE_SAVE_MAX_BYTES,
  sanitizeImageFileName,
  validatedDataUriPayload,
  type ChatImageSaveDeps,
} from '../src/services/chat-image-save'

const PNG_DATA_URI = 'data:image/png;base64,iVBORw0KGgo='

function makeDeps(overrides: Partial<ChatImageSaveDeps> = {}): ChatImageSaveDeps & { files: Map<string, string> } {
  const files = new Map<string, string>()
  let uuidCount = 0
  return {
    files,
    platform: 'android',
    downloads: { supported: true, prepare: async source => `pending:${source}`, finish: async () => undefined },
    requestDirectoryPermissions: async () => ({ granted: true, directoryUri: 'saf:dir' }),
    createSafFile: async (_dir, name, mediaType) => `saf:file:${name}:${mediaType}`,
    writeSafFile: async (uri, base64) => { files.set(uri, base64) },
    cacheUri: 'file:///cache/',
    joinCachePath: name => `file:///cache/${name}`,
    copyToCache: async (source, target) => { files.set(target, source) },
    writeCacheBase64: async (target, base64) => { files.set(target, base64) },
    readCacheBase64: async source => files.get(source) ?? '',
    deleteFile: async uri => { files.delete(uri) },
    exportOnIos: async (name, _destination, write) => {
      const uri = `file:///cache/export/${name}`
      try {
        await write(uri)
        return true
      } finally {
        files.delete(uri)
      }
    },
    sweepStaleCacheFiles: async () => undefined,
    uuid: () => `uuid-${++uuidCount}`,
    ...overrides,
  }
}

describe('decodeBase64 / decodeDataUri', () => {
  it('decodes base64 without atob', () => {
    expect(Array.from(decodeBase64('iVBORw0KGgo='))).toEqual([137, 80, 78, 71, 13, 10, 26, 10])
  })

  it('rejects invalid base64 characters', () => {
    expect(() => decodeBase64('a***')).toThrow('Invalid base64 payload')
  })

  it('decodes a validated png data uri', () => {
    const decoded = decodeDataUri(PNG_DATA_URI)
    expect(decoded.mediaType).toBe('image/png')
    expect(decoded.bytes.byteLength).toBe(8)
  })

  it('rejects unsupported mime types, non-base64 and malformed uris', () => {
    expect(() => decodeDataUri('data:image/svg+xml;base64,AAAA')).toThrow('Unsupported image data')
    expect(() => decodeDataUri('data:image/png;utf8,hello')).toThrow('Unsupported image data')
    expect(() => decodeDataUri('data:image/png')).toThrow('Unsupported image data')
    expect(() => decodeDataUri('data:image/png;base64,')).toThrow()
    expect(() => validatedDataUriPayload('data:image/png;base64,***')).toThrow('Invalid base64 payload')
    expect(validatedDataUriPayload(PNG_DATA_URI)).toEqual({ mediaType: 'image/png', base64: 'iVBORw0KGgo=' })
  })

  it('rejects oversized payloads', () => {
    const payload = 'A'.repeat(Math.ceil(IMAGE_SAVE_MAX_BYTES / 3) * 4 + 4)
    expect(() => decodeDataUri(`data:image/png;base64,${payload}`)).toThrow('Image too large to save')
  })
})

describe('sanitizeImageFileName', () => {
  it('strips paths and control characters', () => {
    expect(sanitizeImageFileName('a/b/c.png', 'image/png')).toBe('c.png')
    expect(sanitizeImageFileName('..\\x\u0000y.png', 'image/png')).toBe('xy.png')
    expect(sanitizeImageFileName('   ', 'image/png')).toBe('image.png')
    expect(sanitizeImageFileName(undefined, 'image/png')).toBe('image.png')
  })

  it('defaults extensions per media type and keeps existing ones', () => {
    expect(sanitizeImageFileName(undefined, 'image/jpeg')).toBe('image.jpg')
    expect(sanitizeImageFileName('photo', 'image/webp')).toBe('photo.webp')
    expect(sanitizeImageFileName('photo.jpeg', 'image/png')).toBe('photo.jpeg')
    expect(sanitizeImageFileName('shot', 'image/svg+xml')).toBe('shot.png')
  })

  it('handles content uris without a media type via the uri extension', () => {
    expect(sanitizeImageFileName('shot', '.gif')).toBe('shot.gif')
    expect(sanitizeImageFileName('shot', undefined)).toBe('shot.png')
  })

  it('truncates overly long names while keeping the extension', () => {
    const long = `${'a'.repeat(200)}.png`
    const sanitized = sanitizeImageFileName(long, 'image/png')
    expect(sanitized.length).toBeLessThanOrEqual(124)
    expect(sanitized.endsWith('.png')).toBe(true)
  })
})

describe('createChatImageSaver', () => {
  it('saves a data uri image to the Android Downloads folder and cleans the temp file', async () => {
    const deps = makeDeps()
    const finish = vi.fn(deps.downloads!.finish)
    deps.downloads = { ...deps.downloads!, finish }
    const saver = createChatImageSaver(deps)
    expect(await saver(PNG_DATA_URI, 'shot.png')).toBe('downloads')
    expect(finish).toHaveBeenCalledWith(`pending:file:///cache/workspace-download-uuid-1-shot.png`, true)
    expect(deps.files.size).toBe(0)
  })

  it('rejects unsupported sources without touching the file system', async () => {
    const deps = makeDeps()
    const saver = createChatImageSaver(deps)
    await expect(saver('https://example.com/a.png')).rejects.toThrow('Unsupported image source')
    expect(deps.files.size).toBe(0)
  })

  it('copies local content uris through a cache temp file before handing them to the downloads module', async () => {
    const deps = makeDeps()
    const prepare = vi.fn(deps.downloads!.prepare)
    deps.downloads = { ...deps.downloads!, prepare }
    const saver = createChatImageSaver(deps)
    expect(await saver('content://media/images/shot.gif', 'shot.gif')).toBe('downloads')
    expect(prepare).toHaveBeenCalledWith('file:///cache/workspace-download-uuid-1-shot.gif', 'shot.gif')
    expect(deps.files.size).toBe(0)
  })

  it('falls back to SAF on Android without the downloads module and cleans a failed write', async () => {
    const deps = makeDeps({ downloads: undefined })
    const writeSafFile = vi.fn(async () => { throw new Error('write failed') })
    deps.writeSafFile = writeSafFile
    const saver = createChatImageSaver(deps)
    await expect(saver(PNG_DATA_URI)).rejects.toThrow('write failed')
    expect(writeSafFile).toHaveBeenCalledWith('saf:file:image.png:image/png', 'iVBORw0KGgo=')
    expect(deps.files.size).toBe(0)
  })

  it('aborts the pending downloads entry when finish fails and still cleans the temp file', async () => {
    const deps = makeDeps()
    const finish = vi.fn()
      .mockRejectedValueOnce(new Error('publish failed'))
      .mockResolvedValueOnce(undefined)
    deps.downloads = { supported: true, prepare: async source => `pending:${source}`, finish: finish as () => Promise<void> }
    const saver = createChatImageSaver(deps)
    await expect(saver(PNG_DATA_URI)).rejects.toThrow('publish failed')
    expect(finish).toHaveBeenNthCalledWith(1, 'pending:file:///cache/workspace-download-uuid-1-image.png', true)
    expect(finish).toHaveBeenNthCalledWith(2, 'pending:file:///cache/workspace-download-uuid-1-image.png', false)
    expect(deps.files.size).toBe(0)
  })

  it('reports a denied SAF permission as cancelled', async () => {
    const deps = makeDeps({ downloads: undefined })
    deps.requestDirectoryPermissions = async () => ({ granted: false, directoryUri: '' })
    const saver = createChatImageSaver(deps)
    expect(await saver(PNG_DATA_URI)).toBe('cancelled')
    expect(deps.files.size).toBe(0)
  })

  it('throws when Android has neither downloads nor SAF', async () => {
    const deps = makeDeps({ downloads: undefined, requestDirectoryPermissions: undefined })
    const saver = createChatImageSaver(deps)
    await expect(saver(PNG_DATA_URI)).rejects.toThrow('No save target available')
  })

  it.each(['photos', 'files', 'share'] as const)('exports the original image to iOS %s', async destination => {
    const deps = makeDeps({ platform: 'ios' })
    const exportOnIos = vi.fn<ChatImageSaveDeps['exportOnIos']>(async (name, _destination, write) => {
      await write(name)
      expect(deps.files.get(name)).toBe('iVBORw0KGgo=')
      return true
    })
    const saver = createChatImageSaver({ ...deps, exportOnIos })
    expect(await saver(PNG_DATA_URI, 'pic', destination)).toBe('saved')
    expect(exportOnIos).toHaveBeenCalledWith('pic.png', destination, expect.any(Function), undefined)
  })

  it('reports cancellation from the iOS file picker', async () => {
    const deps = makeDeps({ platform: 'ios', exportOnIos: async () => false })
    expect(await createChatImageSaver(deps)(PNG_DATA_URI, undefined, 'files')).toBe('cancelled')
  })

  it('ignores concurrent re-entry while a save is running', async () => {
    const deps = makeDeps()
    let releaseFinish: (() => void) | undefined
    deps.downloads = {
      ...deps.downloads!,
      finish: () => new Promise(resolve => { releaseFinish = () => resolve() }),
    }
    const saver = createChatImageSaver(deps)
    const first = saver(PNG_DATA_URI)
    expect(await saver(PNG_DATA_URI)).toBe('cancelled')
    for (let waited = 0; releaseFinish === undefined && waited < 1000; waited += 10) {
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    releaseFinish!()
    expect(await first).toBe('downloads')
  })

  it('always deletes the temp file even when the pipeline throws', async () => {
    const deps = makeDeps()
    deps.downloads = { ...deps.downloads!, prepare: async () => { throw new Error('prepare failed') } }
    const saver = createChatImageSaver(deps)
    await expect(saver(PNG_DATA_URI)).rejects.toThrow('prepare failed')
    expect(deps.files.size).toBe(0)
  })
})
