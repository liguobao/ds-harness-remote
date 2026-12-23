import { EventEmitter } from 'node:events'
import { expect, it, vi } from 'vitest'

class FakeStdin extends EventEmitter {
  writableLength = 0
  readonly writes: Array<{ line: string; done: () => void }> = []

  write(line: string, done: () => void): boolean {
    this.writableLength += Buffer.byteLength(line)
    this.writes.push({ line, done })
    return false
  }

  drainOne(stdout: EventEmitter, acknowledge = true): number | undefined {
    const write = this.writes.shift()
    if (write === undefined) throw new Error('No pending IPC write')
    this.writableLength -= Buffer.byteLength(write.line)
    write.done()
    const command = JSON.parse(write.line) as { id?: number }
    if (acknowledge && command.id !== undefined) {
      stdout.emit('data', `${JSON.stringify({ id: command.id, ok: true, value: {} })}\n`)
    }
    this.emit('drain')
    return command.id
  }
}

function fakeProcess() {
  const stdin = new FakeStdin()
  const stdout = new EventEmitter() as EventEmitter & { setEncoding: (value: string) => void }
  stdout.setEncoding = () => undefined
  const stderr = new EventEmitter()
  const child = new EventEmitter() as EventEmitter & {
    stdin: FakeStdin
    stdout: typeof stdout
    stderr: EventEmitter
    exitCode: number | null
    signalCode: NodeJS.Signals | null
    kill: () => boolean
  }
  Object.assign(child, { stdin, stdout, stderr, exitCode: null, signalCode: null })
  child.kill = () => {
    child.signalCode = 'SIGTERM'
    child.emit('exit', null, 'SIGTERM')
    return true
  }
  return { child, stdin, stdout }
}

it('bounds native helper IPC writes and wakes the channel after helper acknowledgements', async () => {
  const { child, stdin, stdout } = fakeProcess()

  vi.resetModules()
  vi.doMock('node:child_process', async importOriginal => ({
    ...await importOriginal<typeof import('node:child_process')>(),
    spawn: () => child,
  }))
  try {
    const { buildExternalNativeRtcFactory } = await import('../src/native-rtc-helper.js')
    const pc = buildExternalNativeRtcFactory(process.execPath).create({})
    const channel = pc.createDataChannel('test')
    stdout.emit('data', `${JSON.stringify({
      event: 'channel-state', channelId: 1, readyState: 'open', bufferedAmount: 0,
    })}\n`)
    const ipcChannel = channel as typeof channel & { bufferedAmountLowThreshold: number }
    ipcChannel.bufferedAmountLowThreshold = 64 * 1024
    let lowEvents = 0
    channel.onbufferedamountlow = () => { lowEvents++ }

    for (let i = 0; i < 24; i++) channel.send(new Uint8Array(8192).buffer)
    expect(stdin.writes).toHaveLength(1)
    expect(channel.bufferedAmount).toBeGreaterThan(64 * 1024)

    stdin.drainOne(stdout)
    stdin.drainOne(stdout)
    const unacknowledged = stdin.drainOne(stdout, false)
    expect(channel.bufferedAmount).toBeGreaterThan(0)
    if (unacknowledged === undefined) throw new Error('Missing send ID')
    stdout.emit('data', `${JSON.stringify({ id: unacknowledged, ok: true, value: {} })}\n`)
    for (let i = 0; i < 23; i++) stdin.drainOne(stdout)
    expect(channel.bufferedAmount).toBe(0)
    expect(lowEvents).toBe(1)
    expect(pc.connectionState).not.toBe('failed')

    for (let i = 0; i < 120; i++) {
      if (pc.connectionState === 'failed') break
      channel.send(new Uint8Array(8192).buffer)
    }
    expect(pc.connectionState).toBe('failed')
    expect(child.signalCode).toBe('SIGTERM')
    expect(channel.readyState).toBe('closed')
    expect(channel.bufferedAmount).toBe(0)
  } finally {
    vi.doUnmock('node:child_process')
    vi.resetModules()
  }
})

it('drops queued sends on close and rejects future sends', async () => {
  const { child, stdin, stdout } = fakeProcess()
  vi.resetModules()
  vi.doMock('node:child_process', async importOriginal => ({
    ...await importOriginal<typeof import('node:child_process')>(),
    spawn: () => child,
  }))
  try {
    const { buildExternalNativeRtcFactory } = await import('../src/native-rtc-helper.js')
    const pc = buildExternalNativeRtcFactory(process.execPath).create({})
    const channel = pc.createDataChannel('test')
    channel.send('queued')
    expect(stdin.writes).toHaveLength(1)
    expect(channel.bufferedAmount).toBeGreaterThan(0)

    pc.close()
    expect(channel.readyState).toBe('closed')
    expect(channel.bufferedAmount).toBe(0)
    expect(() => channel.send('late')).toThrow('native rtc helper is closed')

    stdin.drainOne(stdout)
    expect(stdin.writes).toHaveLength(1)
    expect(JSON.parse(stdin.writes[0]!.line)).toMatchObject({ method: 'close' })
    stdin.drainOne(stdout)
  } finally {
    vi.doUnmock('node:child_process')
    vi.resetModules()
  }
})
