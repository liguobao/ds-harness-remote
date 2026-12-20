import { expect, it, vi } from 'vitest'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import { validatedImageDataUri } from '../src/services/chat-image-loader'
import type { SessionTools } from '../src/services/session-tools'
import { classifyWorkspaceFile, loadWorkspacePreview } from '../src/services/workspace-file-preview'

const dimensions = vi.hoisted(() => vi.fn<(bytes: Uint8Array) => number[]>())
const thumbnail = vi.hoisted(() => vi.fn<() => Promise<string>>())
vi.mock('../src/services/native-heif', () => ({ nativeHeif: { dimensions, thumbnail } }))

it('requires native confirmation and enforces preview limits for HEIF containers', async () => {
  const bytes = Buffer.from('000000186674797068656963000000006d69663168656963', 'hex')
  const data = bytes.toString('base64')
  const stat = { absolutePath: '/photo.HEIC', version: 'v1', bytes: bytes.length }
  const tools = {
    statFile: async () => stat,
    readBytes: async () => ({ ...stat, offset: 0, data, eof: true }),
  } as unknown as SessionTools
  const uri = `data:image/heif;base64,${data}`
  await runScenarios([
    {
      name: 'accepts both names for a verified still and preserves its bytes',
      run: async () => {
        dimensions.mockReturnValue([4032, 3024])
        expect(classifyWorkspaceFile('photo.HEIC')).toBe('image')
        expect(classifyWorkspaceFile('photo.heif')).toBe('image')
        await expect(loadWorkspacePreview(tools, 's', 'photo.HEIC', 'image')).resolves.toMatchObject({ mimeType: 'image/heic', data })
        await expect(validatedImageDataUri(uri)).resolves.toBe(uri)
        expect(dimensions).toHaveBeenCalledWith(new Uint8Array(bytes))
        await expect(validatedImageDataUri(uri.replace('heif', 'jpeg'))).rejects.toThrow()
      },
    },
    {
      name: 'rejects a bare ftyp signature and fails closed when downsampling fails',
      run: async () => {
        thumbnail.mockResolvedValue('')
        dimensions.mockReturnValue([])
        await expect(validatedImageDataUri(uri)).rejects.toThrow()
        dimensions.mockReturnValue([8193, 1])
        await expect(validatedImageDataUri(uri)).rejects.toThrow()
        dimensions.mockReturnValue([5000, 4000])
        await expect(loadWorkspacePreview(tools, 's', 'photo.heif', 'image')).rejects.toMatchObject({ code: 'workspace-preview/too-large' })
        await expect(validatedImageDataUri(uri)).resolves.toBe(uri)
      },
    },
    {
      name: 'large originals are saved intact but only a bounded JPEG reaches the view',
      run: async () => {
        const header = Buffer.alloc(21)
        header.set([0xff, 0xd8, 0xff, 0xc0, 0, 17, 8])
        header.writeUInt16BE(1920, 7)
        header.writeUInt16BE(2560, 9)
        const small = header.toString('base64')
        thumbnail.mockResolvedValue(small)
        dimensions.mockReturnValue([8064, 6048])
        const workspace = await loadWorkspacePreview(tools, 's', 'photo.heif', 'image')
        expect(workspace).toMatchObject({ data: small, mimeType: 'image/jpeg' })
        expect(workspace.originalUri?.()).toBe(uri)
        const chat = await validatedImageDataUri(uri)
        expect(chat).toMatchObject({ uri: `data:image/jpeg;base64,${small}` })
        expect(typeof chat !== 'string' && chat.originalUri()).toBe(uri)
        dimensions.mockReturnValue([9400, 1200])
        await expect(validatedImageDataUri(uri)).resolves.toMatchObject({ originalUri: expect.any(Function) })
        header.writeUInt16BE(2561, 9)
        thumbnail.mockResolvedValue(header.toString('base64'))
        await expect(validatedImageDataUri(uri)).rejects.toThrow()
        await expect(loadWorkspacePreview(tools, 's', 'photo.png', 'image')).rejects.toMatchObject({ code: 'workspace-preview/unsupported' })
      },
    },
  ])
})
