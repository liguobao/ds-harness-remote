import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { vi } from 'vitest'

export type Wire = Record<string, any>

export function fakeProcess() {
  const child = new EventEmitter() as ChildProcessWithoutNullStreams
  const stdin = new PassThrough(), stdout = new PassThrough(), stderr = new PassThrough()
  Object.assign(child, { stdin, stdout, stderr, exitCode: null, killed: false })
  child.kill = vi.fn(() => {
    Object.assign(child, { killed: true, exitCode: 0 })
    child.emit('exit', 0, null)
    return true
  })
  return {
    child, stdin, stdout, sent: [] as Wire[],
    reply: (message: Wire, result: unknown) => stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: message.id, result })}\n`),
    update: (sessionId: string, update: Wire) => stdout.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update } })}\n`),
  }
}

export const tick = () => new Promise<void>(resolve => setImmediate(resolve))
export const chunk = (sessionUpdate: string, text: string) => ({ sessionUpdate, content: { type: 'text', text } })
