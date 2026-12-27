import { afterEach, expect, it, vi } from 'vitest'
import { clearDownloadTasks, dismissDownload, useDownloadTasks } from '../src/state/download-tasks'
import { openAndroidDownload, saveAndroidDownload } from '../src/screens/android-download'

const mocks = vi.hoisted(() => ({
  openDownload: vi.fn(),
  chooseFileViewer: vi.fn(),
  shareDownload: vi.fn(),
  prepare: vi.fn(async () => 'content://file'),
  finish: vi.fn(async (_uri: string, _publish: boolean) => {}),
  remove: vi.fn(),
  record: vi.fn(),
  read: vi.fn(async () => ({ bytes: 10 })),
}))
vi.mock('react-native', () => ({
  Platform: { OS: 'android' },
  NativeModules: { DshRemoteDownloads: { supported: true, ...mocks } },
  ToastAndroid: { show: vi.fn() },
}))
vi.mock('expo-crypto', () => ({ randomUUID: () => 'id' }))
vi.mock('expo-file-system', () => ({
  FileMode: {}, Paths: {},
  File: class {
    uri = 'file://stage'
    exists = true
    create() {}
    open() { return { close: vi.fn() } }
    delete = mocks.remove
  },
}))
vi.mock('../src/state/store', () => ({
  useAppStore: { subscribe: vi.fn(), getState: () => ({}) },
  requireSessionTools: () => ({}),
}))
vi.mock('../src/services/download-cache', () => ({
  downloadScope: () => 'host',
  currentAndroidExport: async () => undefined,
  cacheDownload: async () => true,
  recordAndroidExport: mocks.record,
}))
vi.mock('../src/services/workspace-file-preview', () => ({
  androidViewerMimeType: async () => 'application/vnd.android.package-archive',
  sanitizeOpenFileName: (name: string) => name,
  loadWorkspaceDownload: mocks.read,
}))
vi.mock('../src/locales/i18n', () => ({ strings: { tools: {} } }))
vi.mock('../src/ui/alert', () => ({ Alert: {} }))
vi.mock('../src/screens/session-tools-error', () => ({ sessionToolsError: () => 'failed' }))

const request = {
  ref: { key: 'key', scope: 'host', epoch: 1 },
  sessionId: 's', path: 'f', filename: 'f', backend: 'codex',
}
afterEach(() => {
  clearDownloadTasks()
  vi.clearAllMocks()
})

it('discards an unpublished Android export if cancelled during the native copy', async () => {
  mocks.prepare.mockImplementationOnce(async () => {
    dismissDownload(useDownloadTasks.getState().tasks[0]!)
    return 'content://pending'
  })
  await saveAndroidDownload(request)
  expect(mocks.finish).toHaveBeenCalledWith('content://pending', false)
  expect(mocks.record).not.toHaveBeenCalled()
  expect(mocks.remove).toHaveBeenCalledOnce()
  expect(useDownloadTasks.getState().tasks).toEqual([])
})

it('requires explicit retry after a failed read and publishes exactly once', async () => {
  mocks.read.mockRejectedValueOnce(new Error())
  await saveAndroidDownload(request)
  const failed = useDownloadTasks.getState().tasks[0]!
  expect(failed.state).toBe('attention')
  expect(mocks.prepare).not.toHaveBeenCalled()
  await saveAndroidDownload(failed)
  expect(mocks.finish).toHaveBeenCalledOnce()
  expect(mocks.finish).toHaveBeenCalledWith('content://file', true)
  expect(mocks.record).toHaveBeenCalledOnce()
  expect(useDownloadTasks.getState().tasks[0]).toMatchObject({ state: 'finished', uri: 'content://file' })
})

it('keeps direct open, explicit chooser and share separate and refuses non-content URIs', async () => {
  const controller = new AbortController()
  const launch = (action: 'open' | 'choose' | 'share', uri = 'content://downloads/1') =>
    openAndroidDownload(uri, 'test.apk', controller.signal, action)
  await launch('open')
  expect(mocks.openDownload).toHaveBeenCalledWith('content://downloads/1', 'application/vnd.android.package-archive')
  expect(mocks.chooseFileViewer).not.toHaveBeenCalled()
  expect(mocks.shareDownload).not.toHaveBeenCalled()
  await launch('choose')
  expect(mocks.chooseFileViewer).toHaveBeenCalledOnce()
  expect(mocks.shareDownload).not.toHaveBeenCalled()
  await launch('share')
  await launch('share', 'file:///private')
  controller.abort()
  await launch('share')
  expect(mocks.shareDownload).toHaveBeenCalledOnce()
  expect(mocks.openDownload).toHaveBeenCalledOnce()
})
