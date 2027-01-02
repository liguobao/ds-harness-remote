import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { canSignalChild } from '../windows-spawn.js'

export const DEFAULT_TERMINATE_GRACE_MS = 2_000

/**
 * Gracefully terminate a child process with `SIGTERM` and escalate to `SIGKILL`
 * after `graceMs` if it has not exited. Resolves once the child exits, the grace
 * timer elapses, or signaling is no longer possible.
 */
export function terminateChildProcess(
  child: ChildProcessWithoutNullStreams | undefined,
  graceMs: number = DEFAULT_TERMINATE_GRACE_MS,
): Promise<void> {
  if (!canSignalChild(child)) return Promise.resolve()
  return new Promise<void>(resolve => {
    let settled = false
    const finish = () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      child.removeListener('exit', onExit)
      resolve()
    }
    const onExit = () => finish()
    const timer = setTimeout(() => {
      if (canSignalChild(child)) {
        try { child.kill('SIGKILL') } catch { /* ignore already exited */ }
      }
      finish()
    }, graceMs)
    timer.unref?.()
    child.once('exit', onExit)
    try {
      child.kill('SIGTERM')
    } catch {
      finish()
    }
  })
}
