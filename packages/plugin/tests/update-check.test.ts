import { afterEach, expect, it, vi } from 'vitest'
import { SafeLogger } from '../src/logging.js'
import { PluginUpdateChecker } from '../src/update-check.js'

const logger = new SafeLogger(console)
afterEach(() => { vi.useRealTimers() })

it('delays startup, backs off failed races, resumes six-hour checks and stops', async () => {
  vi.useFakeTimers()
  const request = vi.fn(async () => Response.json({ latest: '999.0.0' }))
    .mockRejectedValueOnce(new Error()).mockRejectedValueOnce(new Error())
  const checker = new PluginUpdateChecker(logger, request)
  const checked = vi.fn(async () => {})
  checker.start(checked)
  checker.start(checked)
  await vi.advanceTimersByTimeAsync(89_999)
  expect(request).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(1)
  expect(request).toHaveBeenCalledTimes(2)
  expect(checked).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(900_000)
  expect(checked).toHaveBeenCalledTimes(1)
  await vi.advanceTimersByTimeAsync(21_599_999)
  expect(request).toHaveBeenCalledTimes(4)
  await vi.advanceTimersByTimeAsync(1)
  expect(checked).toHaveBeenCalledTimes(2)
  checker.stop()
  await vi.advanceTimersByTimeAsync(21_600_000)
  expect(request).toHaveBeenCalledTimes(6)
})

it('shares checks, isolates channels and ignores obsolete registry replies', async () => {
  let channel: 'stable' | 'preview' = 'stable'
  let release!: (response: Response) => void
  const pending = new Promise<Response>(resolve => { release = resolve })
  const request = vi.fn(async () => Response.json({ latest: '2.0.0', beta: '3.0.0-beta.2', next: '3.0.0-beta.10' }))
    .mockReturnValueOnce(pending).mockReturnValueOnce(pending)
  const checker = new PluginUpdateChecker(logger, request, () => channel)
  const old = checker.check()
  expect(checker.check()).toBe(old)
  channel = 'preview'
  await checker.check()
  release(Response.json({ latest: '4.0.0' }))
  expect(await old).toBe(false)
  expect(checker.snapshot()?.latestVersion).toBe('3.0.0-beta.10')
  channel = 'stable'
  expect(checker.snapshot()).toBeUndefined()
  await checker.check()
  expect(checker.snapshot()?.latestVersion).toBe('2.0.0')
  request.mockImplementation(async () => Response.json({ latest: '4.0.0-rc.1' }))
  expect(await checker.check()).toBe(false)
  expect(checker.snapshot()?.latestVersion).toBe('2.0.0')
  channel = 'preview'
  expect(await checker.check()).toBe(true)
  expect(checker.snapshot()?.latestVersion).toBe('4.0.0-rc.1')
})
