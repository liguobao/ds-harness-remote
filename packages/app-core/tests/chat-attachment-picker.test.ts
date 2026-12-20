import { beforeEach, expect, it, vi } from 'vitest'
import type { RemoteSession } from '../src/types'

const memory = vi.hoisted(() => ({
  entries: {},
  pendingCamera: undefined as { key: string; id: string } | undefined,
}))
const mocks = vi.hoisted(() => ({ pending: vi.fn(), library: vi.fn(), camera: vi.fn(), permission: vi.fn(), document: vi.fn(), alert: vi.fn() }))
vi.mock('react', () => ({ useState: (value: unknown) => [value, vi.fn()], useRef: (current: unknown) => ({ current }), useEffect: (effect: () => void) => effect() }))
vi.mock('react-native', () => ({ Image: {}, Platform: { OS: 'android' }, AppState: { addEventListener: vi.fn(() => ({remove: vi.fn()})) } }))
vi.mock('expo-crypto', () => ({ randomUUID: () => 'camera-operation' }))
vi.mock('expo-image-picker', () => ({ getPendingResultAsync: mocks.pending, launchImageLibraryAsync: mocks.library, launchCameraAsync: mocks.camera, requestCameraPermissionsAsync: mocks.permission }))
vi.mock('expo-document-picker', () => ({ getDocumentAsync: mocks.document }))
vi.mock('expo-file-system', () => ({ File: class { size = 1024 } }))
vi.mock('../src/ui/alert', () => ({ Alert: { alert: mocks.alert } }))
vi.mock('../src/services/browse-memory', () => ({
  useBrowseMemory: Object.assign((select: (state: typeof memory) => unknown) => select(memory), {
    getState: () => memory, setState: (patch: Partial<typeof memory>) => Object.assign(memory, patch),
  }),
  hydrateBrowseMemory: vi.fn(), flushBrowseMemory: vi.fn(),
  browseKey: (scope: string, id: string) => JSON.stringify([scope, id]), browseScope: () => 'host-a',
}))
vi.mock('../src/state/store', () => ({ useAppStore: { getState: () => ({
  selectedSession: { sessionId: 's1' }, connection: { stats: { mode: 'relay' } },
}) } }))
import { useChatAttachments } from '../src/screens/chat/use-chat-attachments'
import { createCodexTimelineState } from '@ds-harness-remote/client-core'
import { codexSession } from '../src/services/codex'

beforeEach(() => { vi.clearAllMocks(); memory.pendingCamera = undefined; mocks.pending.mockResolvedValue(null) })

function picker(backend = 'harness', sessionGenerationRef = { current: 0 }) {
  const setImages = vi.fn()
  const files: unknown[] = []
  const session = backend === 'codex'
    ? { ...codexSession(createCodexTimelineState({ id: 's1' })!.session), sessionId: 's1' }
    : { sessionId: 's1', backend } as RemoteSession
  const attachments = useChatAttachments({
    session,
    memoryKey: JSON.stringify(['host-a', 's1']), images: [], setImages, stagedFiles: [],
    setStagedFiles: update => { files.push(...(typeof update === 'function' ? update([]) : update)) },
    sessionGenerationRef,
  })
  return { ...attachments, files, setImages }
}

it('allows photos and videos without direct image input and stages both as workspace files', async () => {
  mocks.library.mockResolvedValue({ canceled: false, assets: [
    { uri: 'file:///photo.jpg', fileName: 'MVIMG_20261113_203501.jpg', mimeType: 'image/jpeg', type: 'image' },
    { uri: 'file:///clip.mp4', fileName: 'clip.mp4', mimeType: 'video/mp4', type: 'video', duration: 2000 },
  ] })
  const result = picker()
  await result.pickImages()
  expect(mocks.library).toHaveBeenCalledWith(expect.objectContaining({ mediaTypes: ['images', 'videos'] }))
  expect(result.files).toEqual([
    expect.objectContaining({ name: 'MVIMG_20261113_203501.jpg', mimeType: 'image/jpeg', size: 1024 }),
    expect.objectContaining({ name: 'clip.mp4', mimeType: 'video/mp4', durationMs: 2000 }),
  ])
  expect(mocks.alert).not.toHaveBeenCalled()
  expect(result.setImages).not.toHaveBeenCalled()
})

it('accepts a normal JPG through the document picker without reporting an unsupported format', async () => {
  mocks.document.mockResolvedValue({ canceled: false, assets: [
    { uri: 'file:///photo.jpg', name: 'MVIMG_20261113_203501.jpg', mimeType: 'image/jpeg' },
  ] })
  const result = picker()
  await result.pickFiles()
  expect(result.files).toEqual([expect.objectContaining({ name: 'MVIMG_20261113_203501.jpg', mimeType: 'image/jpeg' })])
  expect(mocks.alert).not.toHaveBeenCalled()
})

it('stages a long screenshot as a direct Codex image attachment', async () => {
  mocks.library.mockResolvedValue({ canceled: false, assets: [
    { uri: 'file:///photo.jpg', fileName: 'photo.jpg', mimeType: 'image/jpeg', type: 'image', base64: '/9j/AAAA', width: 1440, height: 12_000 },
  ] })
  const result = picker('codex')
  await result.pickImages()
  expect(result.setImages).toHaveBeenCalledWith([
    expect.objectContaining({ mediaType: 'image/jpeg', name: 'photo.jpg', width: 1440, height: 12_000 }),
  ])
  expect(result.files).toEqual([])
  expect(mocks.alert).not.toHaveBeenCalled()
})

it('offers camera capture without direct image input and stages the photo as a workspace file', async () => {
  mocks.permission.mockResolvedValue({ granted: true })
  mocks.camera.mockResolvedValue({ canceled: false, assets: [
    { uri: 'file:///camera.jpg', fileName: 'camera.jpg', mimeType: 'image/jpeg', type: 'image' },
  ] })
  const result = picker()
  await result.takePhoto()
  expect(mocks.permission).toHaveBeenCalledTimes(1)
  expect(mocks.camera).toHaveBeenCalledWith(expect.objectContaining({ mediaTypes: ['images'], base64: false }))
  expect(result.files).toEqual([expect.objectContaining({ name: 'camera.jpg', mimeType: 'image/jpeg' })])
  expect(mocks.alert).not.toHaveBeenCalled()
})

it('does not open the camera when permission is refused', async () => {
  mocks.permission.mockResolvedValue({ granted: false })
  const result = picker()
  await result.takePhoto()
  expect(mocks.camera).not.toHaveBeenCalled()
  expect(result.files).toEqual([])
  expect(mocks.alert).toHaveBeenCalledTimes(1)
})

it('uses accurate offline image fallback: allows hermes, kimi, and antigravity direct images while staging cursor images as files', async () => {
  mocks.library.mockResolvedValue({ canceled: false, assets: [
    { uri: 'file:///photo.jpg', fileName: 'photo.jpg', mimeType: 'image/jpeg', type: 'image', base64: '/9j/AAAA', width: 20, height: 20 },
  ] })

  for (const backend of ['hermes', 'kimi', 'antigravity'] as const) {
    vi.clearAllMocks()
    const result = picker(backend)
    await result.pickImages()
    expect(mocks.library).toHaveBeenCalledWith(expect.objectContaining({ base64: true }))
    expect(result.setImages).toHaveBeenCalledWith([expect.objectContaining({ mediaType: 'image/jpeg', name: 'photo.jpg' })])
    expect(result.files).toEqual([])
  }

  vi.clearAllMocks()
  const cursorResult = picker('cursor')
  await cursorResult.pickImages()
  expect(mocks.library).toHaveBeenCalledWith(expect.objectContaining({ base64: false }))
  expect(cursorResult.setImages).not.toHaveBeenCalled()
  expect(cursorResult.files).toEqual([expect.objectContaining({ name: 'photo.jpg', mimeType: 'image/jpeg' })])
})

it('restores an orphaned camera result only for its original host and session', async () => {
  const photo = { uri: 'file:///camera.jpg', type: 'image', base64: '/9j/AAAA', width: 20, height: 20 }
  memory.pendingCamera = { key: JSON.stringify(['host-b', 's1']), id: 'previous-launch' }
  picker('codex')
  expect(mocks.pending).not.toHaveBeenCalled()
  memory.pendingCamera = { key: JSON.stringify(['host-a', 's1']), id: 'previous-launch' }
  mocks.pending.mockResolvedValue({ canceled: false, assets: [photo] })
  const restored = picker('codex')
  await vi.waitFor(() => expect(restored.setImages).toHaveBeenCalledTimes(1))
  expect(memory.pendingCamera).toBeUndefined()
})

it('keeps a camera photo when reconnect replaces the connection during capture', async () => {
  const generation = { current: 1 }
  mocks.permission.mockResolvedValue({ granted: true })
  mocks.camera.mockImplementationOnce(() => {
    generation.current++
    return Promise.resolve({ canceled: false, assets: [
      { uri: 'file:///camera.jpg', type: 'image', base64: '/9j/AAAA', width: 20, height: 20 },
    ] })
  })
  const result = picker('codex', generation)
  await result.takePhoto()
  expect(result.setImages).toHaveBeenCalledWith([expect.objectContaining({ uri: 'file:///camera.jpg' })])
  expect(memory.pendingCamera).toBeUndefined()
})
