import { expect, it, vi } from 'vitest'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import { validatedImageDataUri } from '../src/services/chat-image-loader'
import type { SessionTools } from '../src/services/session-tools'
import { classifyWorkspaceFile, loadWorkspacePreview } from '../src/services/workspace-file-preview'

const dimensions = vi.hoisted(() => vi.fn<(bytes: Uint8Array) => number[]>())
vi.mock('../src/services/native-heif', () => ({ nativeHeif: { dimensions } }))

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
        expect(validatedImageDataUri(uri)).toBe(uri)
        expect(dimensions).toHaveBeenCalledWith(new Uint8Array(bytes))
        expect(() => validatedImageDataUri(uri.replace('heif', 'jpeg'))).toThrow()
      },
    },
    {
      name: 'rejects a bare ftyp signature and over-budget dimensions',
      run: async () => {
        dimensions.mockReturnValue([])
        expect(() => validatedImageDataUri(uri)).toThrow()
        dimensions.mockReturnValue([8193, 1])
        expect(() => validatedImageDataUri(uri)).toThrow()
        dimensions.mockReturnValue([5000, 4000])
        await expect(loadWorkspacePreview(tools, 's', 'photo.heif', 'image')).rejects.toMatchObject({ code: 'workspace-preview/too-large' })
        expect(validatedImageDataUri(uri)).toBe(uri)
      },
    },
  ])
})
