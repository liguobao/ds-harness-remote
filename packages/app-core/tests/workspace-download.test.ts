import { afterEach, expect, it, vi } from 'vitest'
import { clearDownloadTasks, dismissDownload, useDownloadTasks } from '../src/state/download-tasks'
import { openAndroidDownload, saveWorkspaceDownload } from '../src/screens/workspace-download'

const mocks = vi.hoisted(() => ({
  platform: { OS: 'android' },
  cache: vi.fn(async () => true),
  toast: vi.fn(),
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
  Platform: mocks.platform,
  NativeModules: { DshRemoteDownloads: { supported: true, ...mocks } },
  ToastAndroid: { show: mocks.toast },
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
  cacheDownload: mocks.cache,
  DownloadUnavailable: class extends Error {},
  recordAndroidExport: mocks.record,
}))
vi.mock('../src/services/workspace-file-preview', () => ({
  androidViewerMimeType: async () => 'application/vnd.android.package-archive',
  sanitizeOpenFileName: (name: string) => name,
  loadWorkspaceDownload: mocks.read,
}))
vi.mock('../src/locales/i18n', () => ({ strings: { tools: { inboxSaveFailed: 'storage' } } }))
vi.mock('../src/ui/alert', () => ({ Alert: {} }))
vi.mock('../src/screens/session-tools-error', () => ({ sessionToolsError: () => 'failed' }))

const request = {
  ref: { key: 'key', scope: 'host', epoch: 1 },
  sessionId: 's', path: 'f', filename: 'f', backend: 'codex',
}
afterEach(() => {
  mocks.platform.OS = 'android'
  clearDownloadTasks()
  vi.clearAllMocks()
})

it('discards an unpublished Android export if cancelled during the native copy', async () => {
  mocks.prepare.mockImplementationOnce(async () => {
    dismissDownload(useDownloadTasks.getState().tasks[0]!)
    return 'content://pending'
  })
  await saveWorkspaceDownload(request)
  expect(mocks.finish).toHaveBeenCalledWith('content://pending', false)
  expect(mocks.record).not.toHaveBeenCalled()
  expect(mocks.remove).toHaveBeenCalledOnce()
  expect(useDownloadTasks.getState().tasks).toEqual([])
})

it('requires explicit retry after a failed read and publishes exactly once', async () => {
  mocks.read.mockRejectedValueOnce(new Error())
  await saveWorkspaceDownload(request)
  const failed = useDownloadTasks.getState().tasks[0]!
  expect(failed.state).toBe('attention')
  expect(mocks.prepare).not.toHaveBeenCalled()
  await saveWorkspaceDownload(failed)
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

it('finishes iOS downloads only after encrypted storage succeeds and permits explicit retry', async () => {
  mocks.platform.OS = 'ios'
  mocks.cache.mockResolvedValueOnce(false)
  await saveWorkspaceDownload(request)
  const failed = useDownloadTasks.getState().tasks[0]!
  expect(failed).toMatchObject({ state: 'attention', error: 'storage' })
  await saveWorkspaceDownload(failed)
  const task = useDownloadTasks.getState().tasks[0]!
  expect(task).toMatchObject({ state: 'finished', stat: { bytes: 10 } })
  expect(task.uri).toBeUndefined()
  expect(mocks.prepare).not.toHaveBeenCalled()
  expect(mocks.toast).not.toHaveBeenCalled()
  expect(mocks.remove).toHaveBeenCalledTimes(2)
})

it('does not resurrect a cancelled iOS download when storage resolves', async () => {
  mocks.platform.OS = 'ios'
  mocks.cache.mockImplementationOnce(async () => {
    dismissDownload(useDownloadTasks.getState().tasks[0]!)
    return true
  })
  await saveWorkspaceDownload(request)
  expect(useDownloadTasks.getState().tasks).toEqual([])
  expect(mocks.remove).toHaveBeenCalledOnce()
})
