import { expect, it, vi } from 'vitest'
import { saveGrindFile } from '../src/services/grind-native'

const fs = vi.hoisted(() => ({
  requestDirectoryPermissionsAsync: vi.fn(),
  createFileAsync: vi.fn(),
  deleteAsync: vi.fn().mockResolvedValue(undefined),
}))
vi.mock('react-native', () => ({ Platform: { OS: 'android' }, Share: {} }))
vi.mock('expo-file-system', () => ({ File: class {}, FileMode: {}, Paths: {} }))
vi.mock('expo-file-system/legacy', () => ({ StorageAccessFramework: fs }))

it('cancels an Android export during the picker or document creation without writing course data', async () => {
  const picking = new AbortController()
  const creating = new AbortController()
  const directory = { granted: true, directoryUri: 'content://directory' }
  fs.requestDirectoryPermissionsAsync.mockImplementationOnce(async () => {
    picking.abort()
    return directory
  }).mockResolvedValueOnce(directory)
  const exportFile = (signal: AbortSignal) => saveGrindFile('course.json', new Uint8Array([1]), true, signal)
  await expect(exportFile(picking.signal)).resolves.toBe(false)
  expect(fs.createFileAsync).not.toHaveBeenCalled()
  fs.createFileAsync.mockImplementationOnce(async () => {
    creating.abort()
    return 'content://directory/new'
  })
  await expect(exportFile(creating.signal)).resolves.toBe(false)
  expect(fs.deleteAsync).toHaveBeenCalledOnce()
  expect(fs.deleteAsync).toHaveBeenCalledWith('content://directory/new', { idempotent: true })
})
