import { afterEach, expect, it } from 'vitest'
import { beginDownload, clearDownloadTasks, dismissDownload, markDownloadsRead, useDownloadTasks } from '../src/state/download-tasks'

const request = {
  ref: { key: 'key', scope: 'host', epoch: 1 },
  sessionId: 's', path: 'f', filename: 'f', backend: 'codex',
}
const current = () => useDownloadTasks.getState().tasks[0]!
afterEach(clearDownloadTasks)

it('deduplicates saves and fences late callbacks across cancellation and explicit retry', () => {
  const first = beginDownload(request)!
  expect(beginDownload(request)).toBeUndefined()
  const old = current()
  first.cancel()
  expect(first.signal.aborted).toBe(true)
  const second = beginDownload(request)!
  first.complete('content://old')
  dismissDownload(old)
  second.progress({ receivedBytes: 2, totalBytes: 2 })
  expect(current()).toMatchObject({ receivedBytes: 2, state: 'running' })
  second.fail('offline')
  const retry = beginDownload(current())!
  second.fail('late')
  expect(current().error).toBeUndefined()
  retry.publishing()
  retry.cancel()
  expect(retry.signal.aborted).toBe(false)
  retry.complete('content://new')
  expect(current().uri).toBe('content://new')
})

it('keeps running transfers on mark-all-read and aborts them on scope reset', () => {
  const first = beginDownload(request)!
  first.complete('content://one')
  const next = beginDownload({ ...request, ref: { ...request.ref, key: 'two' } })!
  markDownloadsRead()
  expect(useDownloadTasks.getState().tasks.map(task => task.read)).toEqual([undefined, true])
  clearDownloadTasks()
  expect(next.signal.aborted).toBe(true)
  next.fail('stale')
  expect(useDownloadTasks.getState().tasks).toEqual([])
})
