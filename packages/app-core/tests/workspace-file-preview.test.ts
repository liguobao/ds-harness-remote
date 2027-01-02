import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import { describe, expect, it, vi } from 'vitest'
import { RemoteTypertGateway, WorkspaceDownloads, type RemoteClientCore } from '@ds-harness-remote/client-core'
import { HarnessSessionTools } from '../src/services/session-tools'
import { imagePreviewMetadata, MAX_IMAGE_DIMENSION, MAX_IMAGE_PIXELS } from '../src/services/image-preview-metadata'
import {
  classifyWorkspaceFile,
  loadWorkspacePreview,
  loadWorkspaceTextPreview,
  loadWorkspaceDownload,
  MAX_DOWNLOAD_BYTES,
  MAX_MISSING_FONTS,
  MAX_OFFICE_SOURCE_BYTES,
  MAX_PDF_PREVIEW_BYTES,
  MAX_PREVIEW_BYTES,
  PREVIEW_CHUNK_BYTES,
  androidViewerMimeType,
  safeOpenMimeType,
  sanitizeOpenFileName,
  workspaceVideoExtension,
  WORKSPACE_PREVIEW_CHANGED,
  WORKSPACE_PREVIEW_INVALID,
  WORKSPACE_PREVIEW_TOO_LARGE,
  WORKSPACE_PREVIEW_UNSUPPORTED,
} from '../src/services/workspace-file-preview'

const IMAGE_PATH = 'assets/logo.png'
const IMAGE_ABSOLUTE = '/workspace/assets/logo.png'
const DOC_PATH = 'docs/report.docx'
const DOC_ABSOLUTE = '/workspace/docs/report.docx'
const VERSION = 'v1'
const PDF_BYTES = new TextEncoder().encode('%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n')
const encoder = new TextEncoder()

const base64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64')

function writeUint16LE(bytes: Uint8Array, offset: number, value: number) {
  bytes[offset] = value & 0xff
  bytes[offset + 1] = (value >>> 8) & 0xff
}

function writeUint16BE(bytes: Uint8Array, offset: number, value: number) {
  bytes[offset] = (value >>> 8) & 0xff
  bytes[offset + 1] = value & 0xff
}

function writeUint32LE(bytes: Uint8Array, offset: number, value: number) {
  bytes[offset] = value & 0xff
  bytes[offset + 1] = (value >>> 8) & 0xff
  bytes[offset + 2] = (value >>> 16) & 0xff
  bytes[offset + 3] = (value >>> 24) & 0xff
}

function writeUint32BE(bytes: Uint8Array, offset: number, value: number) {
  bytes[offset] = (value >>> 24) & 0xff
  bytes[offset + 1] = (value >>> 16) & 0xff
  bytes[offset + 2] = (value >>> 8) & 0xff
  bytes[offset + 3] = value & 0xff
}

function writeUint24LE(bytes: Uint8Array, offset: number, value: number) {
  bytes[offset] = value & 0xff
  bytes[offset + 1] = (value >>> 8) & 0xff
  bytes[offset + 2] = (value >>> 16) & 0xff
}

function png(width: number, height: number, tail = 0): Uint8Array {
  const bytes = new Uint8Array(24 + tail)
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52])
  writeUint32BE(bytes, 16, width)
  writeUint32BE(bytes, 20, height)
  bytes.fill(7, 24)
  return bytes
}

function gif(width: number, height: number): Uint8Array {
  const bytes = new Uint8Array(13)
  bytes.set(encoder.encode('GIF89a'))
  writeUint16LE(bytes, 6, width)
  writeUint16LE(bytes, 8, height)
  return bytes
}

function jpeg(width: number, height: number): Uint8Array {
  const bytes = new Uint8Array(21)
  bytes.set([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08])
  writeUint16BE(bytes, 7, height)
  writeUint16BE(bytes, 9, width)
  return bytes
}

function webp(width: number, height: number, flavor: 'lossy' | 'lossless' | 'extended' = 'lossy'): Uint8Array {
  const bytes = new Uint8Array(flavor === 'lossless' ? 25 : 30)
  bytes.set(encoder.encode('RIFF'))
  writeUint32LE(bytes, 4, bytes.byteLength - 8)
  bytes.set(encoder.encode('WEBP'), 8)
  if (flavor === 'lossy') {
    bytes.set(encoder.encode('VP8 '), 12)
    writeUint32LE(bytes, 16, 10)
    bytes.set([0x00, 0x00, 0x00, 0x9d, 0x01, 0x2a], 20)
    writeUint16LE(bytes, 26, width)
    writeUint16LE(bytes, 28, height)
  } else if (flavor === 'lossless') {
    bytes.set(encoder.encode('VP8L'), 12)
    writeUint32LE(bytes, 16, 5)
    bytes[20] = 0x2f
    writeUint32LE(bytes, 21, (((height - 1) << 14) | (width - 1)) >>> 0)
  } else {
    bytes.set(encoder.encode('VP8X'), 12)
    writeUint32LE(bytes, 16, 10)
    writeUint24LE(bytes, 24, width - 1)
    writeUint24LE(bytes, 27, height - 1)
  }
  return bytes
}

function fakeTools() {
  const mocks = {
    downloadLimit: () => 100 * 1024 * 1024,
    statFile: vi.fn(),
    readBytes: vi.fn(),
    officeGeneration: vi.fn(),
    renderOfficePdf: vi.fn(),
  }
  return { mocks, tools: mocks as unknown as HarnessSessionTools }
}

function stat(overrides: Record<string, unknown> = {}) {
  return { absolutePath: IMAGE_ABSOLUTE, version: VERSION, ...overrides }
}

function chunk(data: Uint8Array, offset: number, eof: boolean, overrides: Record<string, unknown> = {}) {
  return { absolutePath: IMAGE_ABSOLUTE, version: VERSION, offset, data: base64(data), eof, ...overrides }
}

function imageTools(image: Uint8Array, overrides: Record<string, unknown> = {}) {
  const fixture = fakeTools()
  fixture.mocks.statFile.mockResolvedValue(stat({ bytes: image.byteLength, ...overrides }))
  fixture.mocks.readBytes.mockImplementation(async (_session, _path, offset) =>
    chunk(image.subarray(offset as number), offset as number, true, { bytes: image.byteLength }))
  return fixture
}

describe('workspace text preview', () => {
  it('loads the full document and decodes UTF-8 across chunk boundaries', async () => {
    const prefix = '# 标题\r\n'.padEnd(PREVIEW_CHUNK_BYTES - 5, 'a')
    const text = prefix + '🙂\r\n' + '下一行\r\n'.repeat(201) + '文档末尾'
    const bytes = encoder.encode(text)
    const { tools, mocks } = fakeTools()
    mocks.statFile.mockResolvedValue(stat({ bytes: bytes.byteLength }))
    mocks.readBytes.mockImplementation(async (_session, _path, offset: number, length: number) => {
      const end = Math.min(offset + length, bytes.byteLength)
      return chunk(bytes.subarray(offset, end), offset, end === bytes.byteLength, { bytes: bytes.byteLength })
    })

    vi.stubGlobal('atob', undefined)
    vi.stubGlobal('btoa', undefined)
    try {
      await expect(loadWorkspaceTextPreview(tools, 'session', 'draft.md')).resolves.toBe(text)
      expect(mocks.readBytes).toHaveBeenCalledTimes(2)
    } finally {
      vi.unstubAllGlobals()
    }
  })
})

describe('workspace bytes through the shared Remote Gateway', () => {
  it('previews and downloads bytes restored by the Gateway', async () => {
    await runScenarios((['image', 'pdf', 'office', 'office-legacy', 'download'] as const).map(kind => ({
      name: kind,
      run: async () => {
        const isOffice = kind === 'office' || kind === 'office-legacy'
        const path = kind === 'image' ? IMAGE_PATH : kind === 'pdf' ? 'docs/report.pdf'
          : isOffice ? DOC_PATH : 'archive.bin'
        const absolutePath = `/workspace/${path}`
        const bytes = kind === 'image' || kind === 'download' ? png(640, 480, PREVIEW_CHUNK_BYTES + 17) : PDF_BYTES
        const source = { absolutePath, version: VERSION, bytes: isOffice ? 128 : bytes.byteLength }
        const rpc = vi.fn(async (_method: string, request: { endpoint: string; payload: { args: { range?: { offset: number; length: number } } } }) => {
          if (request.endpoint === 'workspaceFiles/stat') return { ok: true, value: source }
          if (kind === 'office-legacy' && request.endpoint.startsWith('officeKit/')) {
            return { ok: false, error: { code: 'gateway/invocation-unavailable', message: 'Unavailable', details: {} } }
          }
          const officePrefix = kind === 'office-legacy' ? 'officeToPdf' : 'officeKit'
          if (request.endpoint === `${officePrefix}/generation`) return { ok: true, value: 'renderer-1' }
          if (request.endpoint === `${officePrefix}/render`) return { ok: true, value: { ...source,
            generation: 'renderer-1', missingFonts: [], offset: 0, eof: true, bytes: bytes.byteLength, data: base64(bytes) } }
          const { offset, length } = request.payload.args.range!
          return { ok: true, value: { ...source, offset, eof: offset + length >= bytes.byteLength,
            data: base64(bytes.subarray(offset, offset + length)) } }
        })
        const tools = new HarnessSessionTools(new RemoteTypertGateway({ rpc } as unknown as RemoteClientCore))
        if (kind === 'download') {
          const written: Uint8Array[] = []
          await loadWorkspaceDownload(tools, 'codex:thread', path, chunk => { written.push(chunk) })
          expect(written).toHaveLength(2)
          expect(Buffer.concat(written)).toEqual(Buffer.from(bytes))
        } else {
          const previewKind = isOffice ? 'office' : kind
          const preview = await loadWorkspacePreview(tools, 'codex:thread', path, previewKind)
          expect(preview).toEqual({
            data: base64(bytes),
            mimeType: kind === 'image' ? 'image/png' : 'application/pdf',
            missingFonts: [],
            ...(isOffice ? {} : { version: VERSION }),
          })
          if (kind === 'image') expect(rpc.mock.calls.filter(([, request]) => request.endpoint === 'workspaceFiles/readBytes')).toHaveLength(2)
          if (kind === 'office') {
            expect(rpc.mock.calls.map(([, request]) => request.endpoint)).toEqual([
              'workspaceFiles/stat', 'officeKit/generation', 'officeKit/render', 'workspaceFiles/stat',
            ])
          }
          if (kind === 'office-legacy') {
            expect(rpc.mock.calls.map(([, request]) => request.endpoint)).toEqual([
              'workspaceFiles/stat', 'officeKit/generation', 'officeToPdf/generation', 'officeToPdf/render', 'workspaceFiles/stat',
            ])
          }
        }
      },
    })))
  })
})

describe('workspace file classification', () => {
  it('routes known extensions and keeps unknown ones unsupported', () => {
    expect(classifyWorkspaceFile(IMAGE_PATH)).toBe('image')
    expect(classifyWorkspaceFile('assets/photo.JPEG')).toBe('image')
    expect(classifyWorkspaceFile('docs/report.pdf')).toBe('pdf')
    expect(classifyWorkspaceFile(DOC_PATH)).toBe('office')
    expect(classifyWorkspaceFile('docs/report.docm')).toBe('unsupported')
    expect(classifyWorkspaceFile('src/main.ts')).toBe('text')
    expect(classifyWorkspaceFile('src/main.mts')).toBe('text')
    expect(classifyWorkspaceFile('clips/demo.MP4')).toBe('video')
    expect(classifyWorkspaceFile('clips/stream.m3u8')).toBe('unsupported')
    expect(classifyWorkspaceFile('Dockerfile')).toBe('text')
    expect(classifyWorkspaceFile('assets/logo.svg')).toBe('text')
    expect(classifyWorkspaceFile('index.html')).toBe('text')
    expect(classifyWorkspaceFile('assets/photo.bmp')).toBe('unsupported')
    expect(classifyWorkspaceFile('archive')).toBe('unsupported')
  })
})

describe('image preview metadata', () => {
  it('validates bounded image header metadata', async () => {
    await runScenarios([
      {
        name: 'reads the smallest reliable headers for each supported format',
        run: () => {
          expect(imagePreviewMetadata(png(640, 480))).toEqual({
            ok: true,
            mimeType: 'image/png',
            width: 640,
            height: 480,
          })
          expect(imagePreviewMetadata(gif(640, 480))).toEqual({
            ok: true,
            mimeType: 'image/gif',
            width: 640,
            height: 480,
          })
          expect(imagePreviewMetadata(jpeg(640, 480))).toEqual({
            ok: true,
            mimeType: 'image/jpeg',
            width: 640,
            height: 480,
          })
          expect(imagePreviewMetadata(webp(640, 480))).toEqual({
            ok: true,
            mimeType: 'image/webp',
            width: 640,
            height: 480,
          })
          expect(imagePreviewMetadata(webp(640, 480, 'lossless'))).toEqual({
            ok: true,
            mimeType: 'image/webp',
            width: 640,
            height: 480,
          })
          expect(imagePreviewMetadata(webp(640, 480, 'extended'))).toEqual({
            ok: true,
            mimeType: 'image/webp',
            width: 640,
            height: 480,
          })
        },
      },
      {
        name: 'fails closed on unknown, truncated, or implausible headers',
        run: () => {
          expect(imagePreviewMetadata(new Uint8Array(64))).toEqual({ ok: false, reason: 'unsupported' })
          expect(imagePreviewMetadata(png(1, 1).subarray(0, 12))).toEqual({ ok: false, reason: 'invalid' })
          expect(
            imagePreviewMetadata(Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00])),
          ).toEqual({ ok: false, reason: 'invalid' })
          expect(imagePreviewMetadata(webp(1, 1).subarray(0, 24))).toEqual({ ok: false, reason: 'invalid' })
          expect(imagePreviewMetadata(png(0, 480))).toEqual({ ok: false, reason: 'invalid' })
        },
      },
      {
        name: 'reports a decode budget failure with the declared dimensions',
        run: () => {
          expect(imagePreviewMetadata(png(65535, 65535))).toEqual({
            ok: false,
            reason: 'too-large',
            mimeType: 'image/png',
            width: 65535,
            height: 65535,
          })
        },
      },
    ])
  }, 15000)

})

describe('workspace image and PDF previews', () => {
  it('preserves every byte and padding across preview encoding buffers', async () => {
    const stride = 192 * 1024
    for (const length of [stride, stride + 1, stride + 2, stride + 303]) {
      const { mocks, tools } = fakeTools()
      const image = new Uint8Array(length)
      const header = png(2, 2)
      image.set(header)
      for (let i = header.length; i < length; i++) image[i] = (i * 37) & 255
      mocks.statFile.mockResolvedValue(stat({ bytes: length }))
      mocks.readBytes.mockResolvedValue(chunk(image, 0, true, { bytes: length }))
      const preview = await loadWorkspacePreview(tools, 's1', IMAGE_PATH, 'image')
      expect(preview.data).toBe(base64(image))
    }
  })

  it('assembles bounded readBytes chunks into canonical base64 and re-checks the file status', async () => {
    const { mocks, tools } = fakeTools()
    const image = png(2, 2, 7)
    const head = image.subarray(0, 8)
    const signal = new AbortController().signal
    mocks.statFile.mockResolvedValue(stat({ bytes: image.byteLength }))
    mocks.readBytes
      .mockResolvedValueOnce(chunk(head, 0, false, { bytes: image.byteLength }))
      .mockResolvedValueOnce(chunk(image.subarray(8), 8, true, { bytes: image.byteLength }))

    const preview = await loadWorkspacePreview(tools, 's1', IMAGE_PATH, 'image', signal)

    expect(preview).toEqual({ data: base64(image), mimeType: 'image/png', missingFonts: [], version: VERSION })
    expect(preview.data).not.toBe(base64(head) + base64(image.subarray(8)))
    expect(mocks.statFile).toHaveBeenCalledTimes(2)
    expect(mocks.readBytes.mock.calls).toEqual([
      ['s1', IMAGE_PATH, 0, image.byteLength, signal],
      ['s1', IMAGE_PATH, 8, image.byteLength - 8, signal],
    ])
  })

  it('reads unknown-size files in 512 KiB chunks until the Host reports the end', async () => {
    const { mocks, tools } = fakeTools()
    const image = png(1, 1, PREVIEW_CHUNK_BYTES)
    mocks.statFile.mockResolvedValue(stat())
    mocks.readBytes
      .mockImplementationOnce(async (_session, _path, offset, length) =>
        chunk(image.subarray(0, length as number), offset as number, false, { bytes: image.byteLength }))
      .mockImplementationOnce(async (_session, _path, offset) =>
        chunk(image.subarray(PREVIEW_CHUNK_BYTES), offset as number, true, { bytes: image.byteLength }))

    const preview = await loadWorkspacePreview(tools, 's1', IMAGE_PATH, 'image')

    expect(preview.data).toBe(base64(image))
    expect(preview.mimeType).toBe('image/png')
    expect(mocks.readBytes.mock.calls[0]?.[3]).toBe(PREVIEW_CHUNK_BYTES)
  })

  it('bounds decoded image dimensions', async () => {
    await runScenarios([
      {
        name: 'parses dimensions from PNG, GIF, JPEG, and WebP headers',
        run: async () => {
          const cases: Array<[string, Uint8Array, string]> = [
            ['assets/logo.png', png(320, 240), 'image/png'],
            ['assets/logo.gif', gif(320, 240), 'image/gif'],
            ['assets/logo.jpg', jpeg(320, 240), 'image/jpeg'],
            ['assets/logo.webp', webp(320, 240), 'image/webp'],
            ['assets/logo.webp', webp(320, 240, 'lossless'), 'image/webp'],
            ['assets/logo.webp', webp(320, 240, 'extended'), 'image/webp'],
          ]
          for (const [path, image, mimeType] of cases) {
            const { tools } = imageTools(image)
            await expect(loadWorkspacePreview(tools, 's1', path, 'image')).resolves.toMatchObject({ mimeType })
          }
        },
      },
      {
        name: 'refuses images whose decoded bitmap would exceed the pixel budget',
        run: async () => {
          const pixels = imageTools(png(4096, 4096))
          await expect(loadWorkspacePreview(pixels.tools, 's1', IMAGE_PATH, 'image')).rejects.toMatchObject({
            code: WORKSPACE_PREVIEW_TOO_LARGE,
            details: { width: 4096, height: 4096, maxPixels: MAX_IMAGE_PIXELS },
          })

          const wide = imageTools(gif(MAX_IMAGE_DIMENSION + 1, 1))
          await expect(
            loadWorkspacePreview(wide.tools, 's1', 'assets/logo.gif', 'image'),
          ).rejects.toMatchObject({
            code: WORKSPACE_PREVIEW_TOO_LARGE,
            details: { width: MAX_IMAGE_DIMENSION + 1, maxDimension: MAX_IMAGE_DIMENSION },
          })
        },
      },
    ])
  }, 10000)

  it('rejects content whose header or extension does not match the request', async () => {
    const truncated = imageTools(png(1, 1).subarray(0, 12))
    await expect(loadWorkspacePreview(truncated.tools, 's1', IMAGE_PATH, 'image')).rejects.toMatchObject({
      code: WORKSPACE_PREVIEW_INVALID,
    })

    const renamed = imageTools(gif(320, 240))
    await expect(loadWorkspacePreview(renamed.tools, 's1', IMAGE_PATH, 'image')).rejects.toMatchObject({
      code: WORKSPACE_PREVIEW_UNSUPPORTED,
    })

    const notAnImage = imageTools(PDF_BYTES)
    await expect(loadWorkspacePreview(notAnImage.tools, 's1', IMAGE_PATH, 'image')).rejects.toMatchObject({
      code: WORKSPACE_PREVIEW_UNSUPPORTED,
    })
  })

  it('requires canonical chunks and the requested file version', async () => {
    await runScenarios([
      {
        name: 'rejects malformed, short, and oversized chunk payloads',
        run: async () => {
          const cases: Array<{ response: unknown; code: string }> = [
            {
              response: chunk(encoder.encode('x'), 0, true, { data: 'AQIDBA' }),
              code: WORKSPACE_PREVIEW_INVALID,
            },
            {
              response: chunk(encoder.encode('x'), 0, true, { data: ' AQIDBAU=' }),
              code: WORKSPACE_PREVIEW_INVALID,
            },
            {
              response: chunk(encoder.encode('x'), 0, true, { data: 'AQIDBAUGBw==' }),
              code: WORKSPACE_PREVIEW_INVALID,
            },
            { response: chunk(encoder.encode('x'), 4, true), code: WORKSPACE_PREVIEW_INVALID },
            { response: chunk(encoder.encode(''), 0, false), code: WORKSPACE_PREVIEW_INVALID },
            { response: chunk(encoder.encode('xx'), 0, true, { bytes: 99 }), code: WORKSPACE_PREVIEW_CHANGED },
          ]
          for (const testCase of cases) {
            const { mocks, tools } = fakeTools()
            mocks.statFile.mockResolvedValue(stat({ bytes: 1 }))
            mocks.readBytes.mockResolvedValue(testCase.response)
            await expect(loadWorkspacePreview(tools, 's1', IMAGE_PATH, 'image')).rejects.toMatchObject({
              code: testCase.code,
            })
          }
        },
      },
      {
        name: 'rejects a chunk that belongs to another version or path',
        run: async () => {
          const { mocks, tools } = fakeTools()
          mocks.statFile.mockResolvedValue(stat({ bytes: 1 }))
          mocks.readBytes.mockResolvedValueOnce(chunk(encoder.encode('x'), 0, true, { version: 'v2' }))
          await expect(loadWorkspacePreview(tools, 's1', IMAGE_PATH, 'image')).rejects.toMatchObject({
            code: WORKSPACE_PREVIEW_CHANGED,
          })

          const other = fakeTools()
          other.mocks.statFile.mockResolvedValue(stat({ bytes: 1 }))
          other.mocks.readBytes.mockResolvedValueOnce(
            chunk(encoder.encode('x'), 0, true, { absolutePath: '/workspace/other.png' }),
          )
          await expect(loadWorkspacePreview(other.tools, 's1', IMAGE_PATH, 'image')).rejects.toMatchObject({
            code: WORKSPACE_PREVIEW_INVALID,
          })
        },
      },
      {
        name: 'fails closed when the file changes before or after the bytes are read',
        run: async () => {
          const { mocks, tools } = fakeTools()
          mocks.statFile
            .mockResolvedValueOnce(stat({ bytes: 1 }))
            .mockResolvedValueOnce(stat({ version: 'v2', bytes: 1 }))
          mocks.readBytes.mockResolvedValueOnce(chunk(encoder.encode('x'), 0, true))
          await expect(loadWorkspacePreview(tools, 's1', IMAGE_PATH, 'image')).rejects.toMatchObject({
            code: WORKSPACE_PREVIEW_CHANGED,
          })

          const grew = fakeTools()
          grew.mocks.statFile.mockResolvedValue(stat({ bytes: 1 }))
          grew.mocks.readBytes.mockResolvedValueOnce(chunk(encoder.encode('xx'), 0, true, { bytes: 2 }))
          await expect(loadWorkspacePreview(grew.tools, 's1', IMAGE_PATH, 'image')).rejects.toMatchObject({
            code: WORKSPACE_PREVIEW_CHANGED,
          })
        },
      },
      {
        name: 'does not treat a declared size as complete until the Host confirms the end of file',
        run: async () => {
          const image = png(1, 1)
          const { mocks, tools } = fakeTools()
          mocks.statFile.mockResolvedValue(stat({ bytes: image.byteLength }))
          mocks.readBytes
            .mockResolvedValueOnce(chunk(image, 0, false, { bytes: image.byteLength }))
            .mockResolvedValueOnce(
              chunk(new Uint8Array(0), image.byteLength, true, { bytes: image.byteLength }),
            )
          await expect(loadWorkspacePreview(tools, 's1', IMAGE_PATH, 'image')).resolves.toMatchObject({
            mimeType: 'image/png',
          })
          expect(mocks.readBytes.mock.calls[1]).toEqual(['s1', IMAGE_PATH, image.byteLength, 1, undefined])

          const grown = fakeTools()
          grown.mocks.statFile.mockResolvedValue(stat({ bytes: image.byteLength }))
          grown.mocks.readBytes
            .mockResolvedValueOnce(chunk(image, 0, false, { bytes: image.byteLength }))
            .mockResolvedValueOnce(chunk(Uint8Array.from([9]), image.byteLength, true))
          await expect(loadWorkspacePreview(grown.tools, 's1', IMAGE_PATH, 'image')).rejects.toMatchObject({
            code: WORKSPACE_PREVIEW_CHANGED,
          })
        },
      },
      {
        name: 'rejects unusable file statuses before reading anything',
        run: async () => {
          const nullBytes = fakeTools()
          nullBytes.mocks.statFile.mockResolvedValue(stat({ bytes: null }))
          await expect(loadWorkspacePreview(nullBytes.tools, 's1', IMAGE_PATH, 'image')).rejects.toMatchObject({
            code: WORKSPACE_PREVIEW_INVALID,
          })
          expect(nullBytes.mocks.readBytes).not.toHaveBeenCalled()

          const noVersion = fakeTools()
          noVersion.mocks.statFile.mockResolvedValue(stat({ version: '', bytes: 1 }))
          await expect(loadWorkspacePreview(noVersion.tools, 's1', IMAGE_PATH, 'image')).rejects.toMatchObject({
            code: WORKSPACE_PREVIEW_INVALID,
          })
        },
      },
      {
        name: 'bounds files whose size the Host does not report',
        run: async () => {
          const { mocks, tools } = fakeTools()
          mocks.statFile.mockResolvedValue(stat())
          mocks.readBytes.mockImplementation(async (_session, _path, offset, length) =>
            ({ ...chunk(new Uint8Array(), offset as number, false), data: new Uint8Array(length as number).fill(7) }),
          )
          await expect(loadWorkspacePreview(tools, 's1', IMAGE_PATH, 'image')).rejects.toMatchObject({
            code: WORKSPACE_PREVIEW_TOO_LARGE,
            details: { maxBytes: MAX_DOWNLOAD_BYTES },
          })
          expect(mocks.readBytes.mock.calls.length).toBeLessThanOrEqual(
            Math.ceil((MAX_DOWNLOAD_BYTES + 1) / PREVIEW_CHUNK_BYTES) + 1,
          )
        },
      },
    ])
  }, 30000)

  it('refuses oversized files before reading and cancels without replaying', async () => {
    const { mocks, tools } = fakeTools()
    mocks.statFile.mockResolvedValue(stat({ bytes: MAX_DOWNLOAD_BYTES + 1 }))
    await expect(loadWorkspacePreview(tools, 's1', IMAGE_PATH, 'image')).rejects.toMatchObject({ code: WORKSPACE_PREVIEW_TOO_LARGE })
    expect(mocks.readBytes).not.toHaveBeenCalled()

    const cancelled = fakeTools()
    const controller = new AbortController()
    cancelled.mocks.statFile.mockResolvedValue(stat())
    cancelled.mocks.readBytes.mockImplementation(async () => {
      controller.abort()
      return chunk(png(1, 1), 0, false)
    })
    await expect(loadWorkspacePreview(cancelled.tools, 's1', IMAGE_PATH, 'image', controller.signal))
      .rejects.toMatchObject({ code: 'RPC_ABORTED' })
    expect(cancelled.mocks.readBytes).toHaveBeenCalledTimes(1)
    expect(cancelled.mocks.statFile).toHaveBeenCalledTimes(1)
  })

  it('validates PDF content and extension agreement', async () => {
    const { mocks, tools } = fakeTools()
    mocks.statFile.mockResolvedValue({ absolutePath: '/workspace/docs/guide.pdf', version: VERSION, bytes: PDF_BYTES.byteLength })
    mocks.readBytes.mockResolvedValue({
      absolutePath: '/workspace/docs/guide.pdf', version: VERSION, offset: 0, data: base64(PDF_BYTES), eof: true, bytes: PDF_BYTES.byteLength,
    })
    await expect(loadWorkspacePreview(tools, 's1', 'docs/guide.pdf', 'pdf')).resolves.toEqual({
      data: base64(PDF_BYTES), mimeType: 'application/pdf', missingFonts: [], version: VERSION,
    })

    const renamed = fakeTools()
    renamed.mocks.statFile.mockResolvedValue({ absolutePath: IMAGE_ABSOLUTE, version: VERSION, bytes: PDF_BYTES.byteLength })
    renamed.mocks.readBytes.mockResolvedValue({
      absolutePath: IMAGE_ABSOLUTE, version: VERSION, offset: 0, data: base64(PDF_BYTES), eof: true, bytes: PDF_BYTES.byteLength,
    })
    await expect(loadWorkspacePreview(renamed.tools, 's1', IMAGE_PATH, 'pdf')).rejects.toMatchObject({ code: WORKSPACE_PREVIEW_UNSUPPORTED })
  })

  it('keeps PDF limits independent of the download budget for images', async () => {
    const largerThanTextBudget = new Uint8Array(MAX_PREVIEW_BYTES + 1)
    largerThanTextBudget.set(new TextEncoder().encode('%PDF-1.4\n'))
    largerThanTextBudget.set(new TextEncoder().encode('%%EOF'), largerThanTextBudget.length - 5)
    const pdf = fakeTools()
    pdf.mocks.statFile.mockResolvedValue({
      absolutePath: '/workspace/docs/large.pdf', version: VERSION, bytes: largerThanTextBudget.byteLength,
    })
    pdf.mocks.readBytes.mockImplementation(async (_session, _path, offset, length) => {
      const start = offset as number
      const end = Math.min(largerThanTextBudget.byteLength, start + (length as number))
      return {
        absolutePath: '/workspace/docs/large.pdf', version: VERSION, offset: start,
        data: base64(largerThanTextBudget.subarray(start, end)), eof: end === largerThanTextBudget.byteLength,
        bytes: largerThanTextBudget.byteLength,
      }
    })
    // This file is larger than the text budget but remains within the PDF budget.
    await expect(loadWorkspacePreview(pdf.tools, 's1', 'docs/large.pdf', 'pdf')).resolves.toMatchObject({ mimeType: 'application/pdf' })

    const oversized = fakeTools()
    oversized.mocks.statFile.mockResolvedValue({
      absolutePath: '/workspace/docs/large.pdf', version: VERSION, bytes: MAX_PDF_PREVIEW_BYTES + 1,
    })
    await expect(loadWorkspacePreview(oversized.tools, 's1', 'docs/large.pdf', 'pdf'))
      .rejects.toMatchObject({ code: WORKSPACE_PREVIEW_TOO_LARGE, details: { maxBytes: MAX_PDF_PREVIEW_BYTES } })
    expect(oversized.mocks.readBytes).not.toHaveBeenCalled()

    const image = fakeTools()
    image.mocks.statFile.mockResolvedValue(stat({ bytes: MAX_DOWNLOAD_BYTES + 1 }))
    await expect(loadWorkspacePreview(image.tools, 's1', IMAGE_PATH, 'image'))
      .rejects.toMatchObject({ code: WORKSPACE_PREVIEW_TOO_LARGE, details: { maxBytes: MAX_DOWNLOAD_BYTES } })

    const photo = png(1024, 768, MAX_PREVIEW_BYTES)
    image.mocks.statFile.mockResolvedValue(stat({ bytes: photo.length }))
    image.mocks.readBytes.mockImplementation(async (_session, _path, offset, length) => {
      const start = offset as number
      const end = Math.min(photo.length, start + (length as number))
      return chunk(photo.subarray(start, end), start, end === photo.length, { bytes: photo.length })
    })
    const preview = await loadWorkspacePreview(image.tools, 's1', IMAGE_PATH, 'image')
    expect(preview.data).toBe(base64(photo))
  })
})

describe('workspace Office previews', () => {
  function officeFixture() {
    const order: string[] = []
    const { mocks, tools } = fakeTools()
    mocks.statFile.mockImplementation(async () => {
      order.push('stat')
      return { absolutePath: DOC_ABSOLUTE, version: VERSION, bytes: 4096 }
    })
    mocks.officeGeneration.mockImplementation(async () => {
      order.push('generation')
      return 'gen-7'
    })
    mocks.renderOfficePdf.mockImplementation(async () => {
      order.push('render')
      return {
        absolutePath: DOC_ABSOLUTE,
        version: VERSION,
        bytes: PDF_BYTES.byteLength,
        offset: 0,
        data: base64(PDF_BYTES),
        eof: true,
        generation: 'gen-7',
        missingFonts: ['Arial'],
      }
    })
    return { mocks, tools, order }
  }

  it('validates Office generation ownership and source consistency', async () => {
    await runScenarios([
      {
        name: 'converts through stat, generation and render with a re-check afterwards',
        run: async () => {
          const { mocks, tools, order } = officeFixture()
          const signal = new AbortController().signal

          const preview = await loadWorkspacePreview(tools, 's1', DOC_PATH, 'office', signal)

          expect(preview).toEqual({
            data: base64(PDF_BYTES),
            mimeType: 'application/pdf',
            missingFonts: ['Arial'],
          })
          expect(order).toEqual(['stat', 'generation', 'render', 'stat'])
          expect(mocks.statFile).toHaveBeenCalledTimes(2)
          expect(mocks.officeGeneration).toHaveBeenCalledWith(signal)
          expect(mocks.renderOfficePdf).toHaveBeenCalledWith('s1', DOC_PATH, signal)
        },
      },
      {
        name: 'refuses unknown document types and oversized sources before converting',
        run: async () => {
          const unknown = fakeTools()
          await expect(
            loadWorkspacePreview(unknown.tools, 's1', 'docs/report.txt', 'office'),
          ).rejects.toMatchObject({ code: WORKSPACE_PREVIEW_UNSUPPORTED })
          expect(unknown.mocks.statFile).not.toHaveBeenCalled()

          const legacy = fakeTools()
          await expect(
            loadWorkspacePreview(legacy.tools, 's1', 'docs/report.odt', 'office'),
          ).rejects.toMatchObject({ code: WORKSPACE_PREVIEW_UNSUPPORTED })
          expect(legacy.mocks.statFile).not.toHaveBeenCalled()

          const huge = fakeTools()
          huge.mocks.statFile.mockResolvedValue({
            absolutePath: DOC_ABSOLUTE,
            version: VERSION,
            bytes: MAX_OFFICE_SOURCE_BYTES + 1,
          })
          await expect(loadWorkspacePreview(huge.tools, 's1', DOC_PATH, 'office')).rejects.toMatchObject({
            code: WORKSPACE_PREVIEW_TOO_LARGE,
            details: { maxBytes: MAX_OFFICE_SOURCE_BYTES },
          })
          expect(huge.mocks.officeGeneration).not.toHaveBeenCalled()
          expect(huge.mocks.renderOfficePdf).not.toHaveBeenCalled()
        },
      },
      {
        name: 'rejects a conversion that belongs to another document state',
        run: async () => {
          const cases: Array<{ response: Record<string, unknown>; code: string }> = [
            { response: { version: 'v2' }, code: WORKSPACE_PREVIEW_CHANGED },
            { response: { generation: 'gen-8' }, code: WORKSPACE_PREVIEW_CHANGED },
            { response: { absolutePath: '/workspace/docs/other.docx' }, code: WORKSPACE_PREVIEW_INVALID },
            { response: { offset: 1 }, code: WORKSPACE_PREVIEW_INVALID },
            { response: { eof: false }, code: WORKSPACE_PREVIEW_INVALID },
            { response: { data: 'AQIDBA' }, code: WORKSPACE_PREVIEW_INVALID },
            {
              response: { data: base64(encoder.encode('not a pdf')), bytes: 9 },
              code: WORKSPACE_PREVIEW_INVALID,
            },
            { response: { bytes: PDF_BYTES.byteLength + 1 }, code: WORKSPACE_PREVIEW_INVALID },
            { response: { bytes: MAX_PDF_PREVIEW_BYTES + 1 }, code: WORKSPACE_PREVIEW_TOO_LARGE },
            { response: { missingFonts: undefined }, code: WORKSPACE_PREVIEW_INVALID },
            { response: { missingFonts: ['Arial', 7] }, code: WORKSPACE_PREVIEW_INVALID },
            { response: { missingFonts: ['F'.repeat(257)] }, code: WORKSPACE_PREVIEW_INVALID },
          ]
          for (const testCase of cases) {
            const { mocks, tools } = officeFixture()
            mocks.renderOfficePdf.mockResolvedValue({
              absolutePath: DOC_ABSOLUTE,
              version: VERSION,
              bytes: PDF_BYTES.byteLength,
              offset: 0,
              data: base64(PDF_BYTES),
              eof: true,
              generation: 'gen-7',
              missingFonts: [],
              ...testCase.response,
            })
            await expect(loadWorkspacePreview(tools, 's1', DOC_PATH, 'office')).rejects.toMatchObject({
              code: testCase.code,
            })
          }
        },
      },
      {
        name: 'caps the reported missing fonts and detects source changes after conversion',
        run: async () => {
          const many = officeFixture()
          many.mocks.renderOfficePdf.mockResolvedValue({
            absolutePath: DOC_ABSOLUTE,
            version: VERSION,
            bytes: PDF_BYTES.byteLength,
            offset: 0,
            data: base64(PDF_BYTES),
            eof: true,
            generation: 'gen-7',
            missingFonts: new Array(MAX_MISSING_FONTS + 5).fill('Missing'),
          })
          await expect(loadWorkspacePreview(many.tools, 's1', DOC_PATH, 'office')).resolves.toMatchObject({
            missingFonts: new Array(MAX_MISSING_FONTS).fill('Missing'),
          })

          const changed = officeFixture()
          changed.mocks.statFile
            .mockResolvedValueOnce({ absolutePath: DOC_ABSOLUTE, version: VERSION, bytes: 4096 })
            .mockResolvedValueOnce({ absolutePath: DOC_ABSOLUTE, version: 'v2', bytes: 4096 })
          await expect(loadWorkspacePreview(changed.tools, 's1', DOC_PATH, 'office')).rejects.toMatchObject({
            code: WORKSPACE_PREVIEW_CHANGED,
          })
        },
      },
      {
        name: 'preserves Host Office failures and never converts after a cancellation',
        run: async () => {
          const failing = officeFixture()
          const failure = Object.assign(new Error('The conversion engine is busy.'), {
            code: 'office/engine-busy',
            details: { retryAfterMs: 500 },
          })
          failing.mocks.renderOfficePdf.mockRejectedValue(failure)
          await expect(loadWorkspacePreview(failing.tools, 's1', DOC_PATH, 'office')).rejects.toBe(failure)

          const cancelled = officeFixture()
          const controller = new AbortController()
          cancelled.mocks.officeGeneration.mockImplementation(async () => {
            controller.abort()
            return 'gen-7'
          })
          await expect(
            loadWorkspacePreview(cancelled.tools, 's1', DOC_PATH, 'office', controller.signal),
          ).rejects.toMatchObject({ code: 'RPC_ABORTED' })
          expect(cancelled.mocks.renderOfficePdf).not.toHaveBeenCalled()
          expect(cancelled.mocks.statFile).toHaveBeenCalledTimes(1)
        },
      },
    ])
  }, 25000)

})

describe('workspace download bounds', () => {
  it('uses an independent download limit and rejects oversized files before reading', async () => {
    const { tools, mocks } = fakeTools()
    mocks.statFile.mockResolvedValue(stat({ bytes: MAX_DOWNLOAD_BYTES + 1 }))
    await expect(loadWorkspaceDownload(tools, 'session', 'archive.apk', () => {})).rejects.toMatchObject({ code: WORKSPACE_PREVIEW_TOO_LARGE })
    expect(mocks.readBytes).not.toHaveBeenCalled()

    // A file larger than the preview budget still downloads unchanged, in bounded chunks.
    const bytes = new Uint8Array(MAX_PREVIEW_BYTES + 1).fill(42)
    mocks.statFile.mockResolvedValue(stat({ bytes: bytes.length }))
    mocks.readBytes.mockImplementation(async (_session, _path, offset, length) => {
      const start = offset as number
      const end = Math.min(bytes.length, start + (length as number))
      return chunk(bytes.subarray(start, end), start, end === bytes.length, { bytes: bytes.length })
    })
    let written = 0
    const progress = vi.fn(({ receivedBytes, totalBytes }) => {
      expect(receivedBytes).toBe(written)
      expect(totalBytes).toBe(bytes.byteLength)
    })
    await loadWorkspaceDownload(tools, 'session', 'archive.apk', data => {
      expect(data.byteLength).toBeLessThanOrEqual(PREVIEW_CHUNK_BYTES)
      expect(data.every(value => value === 42)).toBe(true)
      written += data.byteLength
    }, undefined, progress)
    expect(written).toBe(bytes.byteLength)
    expect(progress).toHaveBeenCalledTimes(1 + Math.ceil(bytes.byteLength / PREVIEW_CHUNK_BYTES))
  })
})

describe('workspace download interruption', () => {
  it('stops on cancellation, sink failure, or a changed final version', async () => {
    await runScenarios(['cancel', 'write-failure', 'changed'].map(name => ({
      name,
      run: async () => {
        const { tools, mocks } = fakeTools()
        const controller = new AbortController()
        mocks.statFile.mockResolvedValue(stat({ bytes: 2 }))
        if (name === 'changed') mocks.statFile.mockResolvedValueOnce(stat({ bytes: 2 }))
          .mockResolvedValueOnce(stat({ bytes: 2, version: 'v2' }))
        mocks.readBytes.mockResolvedValue(chunk(new Uint8Array([1, 2]), 0, true, { bytes: 2 }))
        const failure = new Error('disk full')
        const write = vi.fn(() => {
          if (name === 'cancel') controller.abort()
          if (name === 'write-failure') throw failure
        })
        const progress = vi.fn()
        const download = loadWorkspaceDownload(tools, 'session', IMAGE_PATH, write, controller.signal, progress)
        if (name === 'write-failure') await expect(download).rejects.toBe(failure)
        else await expect(download).rejects.toMatchObject({ code: name === 'cancel' ? 'RPC_ABORTED' : WORKSPACE_PREVIEW_CHANGED })
        expect(write).toHaveBeenCalledTimes(1)
        expect(mocks.readBytes).toHaveBeenCalledTimes(1)
        expect(progress.mock.calls).toEqual(name === 'changed'
          ? [[{ receivedBytes: 0, totalBytes: 2 }], [{ receivedBytes: 2, totalBytes: 2 }]]
          : [[{ receivedBytes: 0, totalBytes: 2 }]])
      },
    })))
  })
})


describe('workspace download maximum', () => {
  it('streams exactly 100 MiB without accumulating the file', async () => {
    const { tools, mocks } = fakeTools()
    const payload = base64(new Uint8Array(PREVIEW_CHUNK_BYTES))
    mocks.statFile.mockResolvedValue(stat({ bytes: MAX_DOWNLOAD_BYTES }))
    mocks.readBytes.mockImplementation(async (_session, _path, offset, length) => {
      expect(length).toBe(PREVIEW_CHUNK_BYTES)
      return { absolutePath: IMAGE_ABSOLUTE, version: VERSION, bytes: MAX_DOWNLOAD_BYTES,
        offset, data: payload, eof: (offset as number) + PREVIEW_CHUNK_BYTES === MAX_DOWNLOAD_BYTES }
    })
    let written = 0
    await loadWorkspaceDownload(tools, 'session', IMAGE_PATH, bytes => { written += bytes.byteLength })
    expect(written).toBe(MAX_DOWNLOAD_BYTES)
    expect(mocks.statFile).toHaveBeenCalledTimes(2)
  }, 25000)
})

describe('open/save filename sanitization and MIME allowlist', () => {
  it('limits native playback to supported local containers and identifies videos for Android viewers', async () => {
    await runScenarios([
      ['clip.MP4', 'mp4', 'mp4', 'video/mp4'],
      ['path/to/test.Mov', 'mov', 'mov', 'video/quicktime'],
      ['clip.m4v', 'm4v', 'm4v', 'video/x-m4v'],
      ['clip.3gp', '3gp', '3gp', 'video/3gpp'],
      ['clip.webm', undefined, 'webm', 'video/webm'],
      ['clip.mkv', undefined, 'mkv', 'video/x-matroska'],
      ['clip.avi', undefined, undefined, 'video/x-msvideo'],
      ...['clip.mp4.m3u8', 'clip.mp4.apk', 'src/main.ts', 'main.mts', 'mp4', '.mp4', 'clip.constructor']
        .map(path => [path, undefined, undefined, 'application/octet-stream']),
    ].map(([path, ios, android, mime]) => ({
      name: path!,
      run: () => {
        expect(workspaceVideoExtension(path!, 'ios')).toBe(ios)
        expect(workspaceVideoExtension(path!, 'android')).toBe(android)
        expect(safeOpenMimeType(path!)).toBe(mime)
      },
    })))
  })

  it('preserves file extension when truncating filenames longer than 120 chars', () => {
    const longPdf = `${'长文件名样本'.repeat(30)}.pdf`
    const sanitized = sanitizeOpenFileName(longPdf)
    expect(sanitized.length).toBeLessThanOrEqual(120)
    expect(sanitized.endsWith('.pdf')).toBe(true)
    expect(safeOpenMimeType(sanitized)).toBe('application/pdf')
  })

  it('resolves the Android viewer separately from save and preview types', async () => {
    const lookup = async (ext: string) => ext === 'mp3' ? 'audio/mpeg' : null
    expect(await androidViewerMimeType('audio.MP3', lookup)).toBe('audio/mpeg')
    expect(await androidViewerMimeType('app.APK', lookup)).toBe('application/vnd.android.package-archive')
    expect(await androidViewerMimeType('report.pdf', lookup)).toBe('application/pdf')
    expect(await androidViewerMimeType('unknown.bin', lookup)).toBe('*/*')
    expect(await androidViewerMimeType('README')).toBe('*/*')
    expect(await androidViewerMimeType('page.html', async () => 'text/html')).toBe('application/octet-stream')
  })

  it('downgrades unsafe extensions like apk and html to application/octet-stream', () => {
    expect(safeOpenMimeType('installer.apk')).toBe('application/octet-stream')
    expect(safeOpenMimeType('page.html')).toBe('application/octet-stream')
    expect(safeOpenMimeType('vector.svg')).toBe('application/octet-stream')
    expect(sanitizeOpenFileName('../dir/..')).toBe('file')
  })
})

it('streams a converted XLSX above the secure frame size and saves only the original on Relay', async () => {
  const transferId = '018f4321-1234-7123-8123-123456789abc'
  const path = 'docs/report.xlsx'
  const source = { absolutePath: '/workspace/docs/report.xlsx', version: VERSION, bytes: 270651 }
  const original = new Uint8Array(source.bytes).fill(42)
  const pdf = new Uint8Array(17 * 1024 * 1024 + 3)
  pdf.set(encoder.encode('%PDF-1.7\n'))
  pdf.set(encoder.encode('%%EOF\n'), pdf.length - 6)
  const { bytes: _, ...metadata } = source
  const office = { ...metadata, generation: 'g1', missingFonts: ['Example'] }
  const chunkBytes = 1024 * 1024
  let data = original
  const rpc = vi.fn(async (method: string, args: { endpoint?: string; office?: string; index: number }) => {
    if (method === 'harness.remote.call' && args.endpoint === 'workspaceFiles/stat') return { ok: true, value: source }
    if (method === 'harness.remote.call' && args.endpoint === 'officeKit/generation') return { ok: true, value: 'g1' }
    if (method === 'workspace.download.open') {
      data = args.office === 'officeKit' ? pdf : original
      return { transferId, chunkBytes, totalBytes: data.length, ...(args.office && { office }) }
    }
    if (method === 'workspace.download.close') return { closed: true }
    if (method !== 'workspace.download.chunk') throw new Error('Unexpected fallback')
    return { transferId, kind: 'workspace.binary.chunk', index: args.index, data: data.subarray(args.index * chunkBytes, (args.index + 1) * chunkBytes) }
  })
  const core = { rpc, getStats: () => ({ mode: 'Relay' }) } as unknown as RemoteClientCore
  const tools = new HarnessSessionTools(new RemoteTypertGateway(core), new WorkspaceDownloads(core,
    ['workspace.download.binary.v1', 'workspace.download.chunk.1m.v1', 'workspace.download.office.v1']))
  const preview = await loadWorkspacePreview(tools, 's1', path, 'office')
  expect(preview.missingFonts).toEqual(['Example'])
  expect(Buffer.from(preview.data, 'base64').equals(pdf)).toBe(true)
  let saved = 0
  const downloaded = await loadWorkspaceDownload(tools, 's1', path, chunk => {
    expect(Buffer.from(chunk).equals(original)).toBe(true)
    saved += chunk.length
  })
  expect(downloaded).toEqual(source)
  expect(saved).toBe(original.length)
  expect(rpc.mock.calls.filter(([method]) => method === 'workspace.download.close')).toHaveLength(2)
}, 15000)

it('uses negotiated binary downloads for Codex and never reopens a failed stream as Base64', async () => {
  const source = { absolutePath: '/workspace/file.zip', version: VERSION, bytes: 3 }
  const transferId = '018f4321-1234-7123-8123-123456789abc'
  const rpc = vi.fn(async (method: string, args: { endpoint?: string }) => {
    if (method === 'harness.remote.call' && args.endpoint === 'workspaceFiles/stat') return { ok: true, value: source }
    if (method === 'workspace.download.open') return { transferId, totalBytes: 3, window: 4, chunkBytes: 2097152 }
    if (method === 'workspace.download.chunk') throw new Error('read interrupted')
    if (method === 'workspace.download.close') return { closed: true }
    throw new Error('unexpected fallback')
  })
  const core = { rpc, getStats: () => ({ mode: 'LAN' }) } as unknown as RemoteClientCore
  const tools = new HarnessSessionTools(new RemoteTypertGateway(core), new WorkspaceDownloads(core,
    ['workspace.download.binary.v1', 'workspace.download.codex.v1', 'workspace.download.window.4.v1', 'workspace.download.chunk.2m.v1']))
  await expect(loadWorkspaceDownload(tools, 'codex:thread', 'file.zip', vi.fn())).rejects.toThrow('read interrupted')
  expect(rpc.mock.calls.map(([method]) => method)).toEqual([
    'harness.remote.call', 'workspace.download.open', 'workspace.download.chunk', 'workspace.download.close',
  ])
})

it('reads Codex workspace images through scoped Base64 chunks even on a binary-capable Host', async () => {
  const data = png(40, 30)
  const source = stat({ bytes: data.length })
  const rpc = vi.fn(async (method: string, request: { endpoint: string; payload: { args: { workspaceFileScopeId: string; path: string } } }) => {
    expect(method).toBe('harness.remote.call')
    expect(request.payload.args).toMatchObject({ workspaceFileScopeId: 'codex:thread', path: IMAGE_PATH })
    if (request.endpoint === 'workspaceFiles/stat') return { ok: true, value: source }
    expect(request.endpoint).toBe('workspaceFiles/readBytes')
    return { ok: true, value: chunk(data, 0, true, { bytes: data.length }) }
  })
  const core = { rpc, getStats: () => ({ mode: 'Relay' }) } as unknown as RemoteClientCore
  const tools = new HarnessSessionTools(new RemoteTypertGateway(core), new WorkspaceDownloads(core, ['workspace.download.binary.v1']))
  expect(tools.downloads?.binary).toBe(true)
  await expect(loadWorkspacePreview(tools, 'codex:thread', IMAGE_PATH, 'image'))
    .resolves.toMatchObject({ data: base64(data), mimeType: 'image/png' })
  expect(rpc).toHaveBeenCalledTimes(3)
})
