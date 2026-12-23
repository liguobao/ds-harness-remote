import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'

class FakeStdin extends EventEmitter {
  writableLength = 0
  readonly writes: Array<{ line: string; done: () => void }> = []

  write(line: string, done: () => void): boolean {
    this.writableLength += Buffer.byteLength(line)
    this.writes.push({ line, done })
    return false
  }

  drainOne(
    stdout: EventEmitter,
    options: { acknowledge?: boolean; ok?: boolean; bufferedAmount?: number; error?: string } = {},
  ): number | undefined {
    const { acknowledge = true, ok = true, bufferedAmount = 0, error } = options
    const write = this.writes.shift()
    if (write === undefined) throw new Error('No pending IPC write')
    this.writableLength -= Buffer.byteLength(write.line)
    write.done()
    const command = JSON.parse(write.line) as { id?: number }
    if (acknowledge && command.id !== undefined) {
      const response = ok
        ? { id: command.id, ok: true, value: { bufferedAmount } }
        : { id: command.id, ok: false, error: error ?? 'command failed' }
      stdout.emit('data', `${JSON.stringify(response)}\n`)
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

it('bounds native helper IPC writes, throws on overflow, and does not report an unexpected crash', async () => {
  const processes = [fakeProcess(), fakeProcess()]
  let spawnCount = 0

  vi.resetModules()
  vi.doMock('node:child_process', async importOriginal => ({
    ...await importOriginal<typeof import('node:child_process')>(),
    spawn: () => processes[spawnCount++]!.child,
  }))
  try {
    const { buildExternalNativeRtcFactory } = await import('../src/native-rtc-helper.js')
    const { child, stdin, stdout } = processes[0]!
    let unexpectedCrashes = 0
    const factory = buildExternalNativeRtcFactory(process.execPath, undefined, {
      onUnexpectedCrash: () => { unexpectedCrashes++ },
    })
    const pc = factory.create({})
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
    const initialBuffered = channel.bufferedAmount
    expect(initialBuffered).toBeGreaterThan(64 * 1024)

    stdin.drainOne(stdout) // init
    stdin.drainOne(stdout) // createDataChannel
    const unacknowledged = stdin.drainOne(stdout, { acknowledge: false })
    expect(channel.bufferedAmount).toBe(initialBuffered)
    if (unacknowledged === undefined) throw new Error('Missing send ID')
    stdout.emit('data', `${JSON.stringify({ id: unacknowledged, ok: true, value: { bufferedAmount: 0 } })}\n`)
    expect(channel.bufferedAmount).toBeLessThan(initialBuffered)
    for (let i = 0; i < 23; i++) stdin.drainOne(stdout)
    expect(channel.bufferedAmount).toBe(0)
    expect(lowEvents).toBe(1)
    expect(pc.connectionState).not.toBe('failed')

    let overflowError: Error | undefined
    for (let i = 0; i < 120; i++) {
      try {
        channel.send(new Uint8Array(8192).buffer)
      } catch (error) {
        overflowError = error as Error
        break
      }
    }
    expect(overflowError?.message).toBe('native rtc helper IPC buffer limit exceeded')
    expect(pc.connectionState).toBe('failed')
    expect(child.signalCode).toBe('SIGTERM')
    expect(channel.readyState).toBe('closed')
    expect(channel.bufferedAmount).toBe(0)
    expect(unexpectedCrashes).toBe(0)

    // Native backend remains usable for a subsequent connection after IPC overflow.
    const nextPc = factory.create({})
    expect(nextPc.connectionState).toBe('new')
    expect(spawnCount).toBe(2)
    nextPc.close()
  } finally {
    vi.doUnmock('node:child_process')
    vi.resetModules()
  }
})

it('drops queued sends, rejects pending requests, and ignores delayed events after close', async () => {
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
    const offerPromise = pc.createOffer()
    let onopenCalls = 0
    let onmessageCalls = 0
    let bufferedAmountDuringClose = -1
    channel.onopen = () => { onopenCalls++ }
    channel.onmessage = () => { onmessageCalls++ }
    channel.onclose = () => { bufferedAmountDuringClose = channel.bufferedAmount }
    channel.send('queued')
    expect(stdin.writes).toHaveLength(1)
    expect(channel.bufferedAmount).toBeGreaterThan(0)

    pc.close()
    await expect(offerPromise).rejects.toThrow('native rtc helper is closed')
    expect(bufferedAmountDuringClose).toBe(0)
    expect(channel.readyState).toBe('closed')
    expect(channel.bufferedAmount).toBe(0)
    expect(() => channel.send('late')).toThrow('native rtc helper is closed')

    // Delayed events from helper stdout must not reopen the channel or update state.
    stdout.emit('data', `${JSON.stringify({
      event: 'channel-state', channelId: 1, readyState: 'open', bufferedAmount: 0,
    })}\n`)
    stdout.emit('data', `${JSON.stringify({
      event: 'channel-message', channelId: 1, text: 'stale',
    })}\n`)
    stdout.emit('data', `${JSON.stringify({
      event: 'state',
      connectionState: 'connected',
      iceConnectionState: 'connected',
      iceGatheringState: 'complete',
      signalingState: 'stable',
    })}\n`)
    expect(channel.readyState).toBe('closed')
    expect(onopenCalls).toBe(0)
    expect(onmessageCalls).toBe(0)
    expect(pc.connectionState).toBe('new')

    stdin.drainOne(stdout)
    expect(stdin.writes).toHaveLength(1)
    expect(JSON.parse(stdin.writes[0]!.line)).toMatchObject({ method: 'close' })
    stdin.drainOne(stdout)
  } finally {
    vi.doUnmock('node:child_process')
    vi.resetModules()
  }
})

it('releases IPC bytes and emits channel error on failed channelSend without firing bufferedamountlow', async () => {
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
    let lowEvents = 0
    let errorEvents = 0
    channel.onbufferedamountlow = () => { lowEvents++ }
    channel.onerror = () => { errorEvents++ }

    channel.send('boom')
    expect(channel.bufferedAmount).toBeGreaterThan(0)
    stdin.drainOne(stdout) // init
    stdin.drainOne(stdout) // createDataChannel
    stdin.drainOne(stdout, { ok: false, error: 'send failed' })

    expect(channel.bufferedAmount).toBe(0)
    expect(errorEvents).toBe(1)
    expect(lowEvents).toBe(0)
    pc.close()
  } finally {
    vi.doUnmock('node:child_process')
    vi.resetModules()
  }
})

it('throws from send when helper stdin.write throws synchronously', async () => {
  const { child, stdin, stdout } = fakeProcess()
  let failWrite = false
  const originalWrite = stdin.write.bind(stdin)
  stdin.write = (line: string, done: () => void): boolean => {
    if (failWrite) throw new Error('EPIPE')
    return originalWrite(line, done)
  }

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
    stdin.drainOne(stdout) // init
    stdin.drainOne(stdout) // createDataChannel

    failWrite = true
    expect(() => channel.send('epipe')).toThrow('native rtc helper stdin is closed')
    expect(pc.connectionState).toBe('failed')
    expect(channel.readyState).toBe('closed')
    expect(channel.bufferedAmount).toBe(0)
  } finally {
    vi.doUnmock('node:child_process')
    vi.resetModules()
  }
})

it('propagates native SCTP bufferedAmount from helper ACKs and wakes on drain without native onbufferedamountlow', async () => {
  const sandboxDir = await mkdtemp(join(tmpdir(), 'dsh-native-sctp-'))
  const wrtcDir = join(sandboxDir, 'node_modules', '@roamhq', 'wrtc')
  await mkdir(wrtcDir, { recursive: true })
  await writeFile(join(sandboxDir, 'package.json'), '{"name":"native-sctp-fixture","private":true}\n', 'utf8')
  await writeFile(
    join(wrtcDir, 'index.js'),
    `
class FakeNativeDataChannel {
  constructor(label, options) {
    this.label = label
    this.ordered = options?.ordered ?? true
    this.readyState = 'connecting'
    this.bufferedAmount = 0
    this.binaryType = 'arraybuffer'
    this.onopen = null
    this.onmessage = null
    this.onclose = null
    this.onerror = null
    queueMicrotask(() => {
      if (this.readyState !== 'connecting') return
      this.readyState = 'open'
      this.onopen && this.onopen()
    })
  }
  send(data) {
    if (data === 'DRAIN') {
      // Simulate real @roamhq/wrtc draining SCTP without emitting onbufferedamountlow.
      setTimeout(() => {
        this.bufferedAmount = Math.floor(this.bufferedAmount / 2)
      }, 25)
      setTimeout(() => {
        this.bufferedAmount = 0
      }, 60)
      return
    }
    this.bufferedAmount += Buffer.byteLength(data)
  }
  close() {
    if (this.readyState === 'closed') return
    this.readyState = 'closed'
    this.onclose && this.onclose()
  }
}
class FakeNativePeerConnection {
  constructor() {
    this.connectionState = 'new'
    this.iceConnectionState = 'new'
    this.iceGatheringState = 'complete'
    this.signalingState = 'stable'
    this.channels = []
  }
  createDataChannel(label, options) {
    const ch = new FakeNativeDataChannel(label, options)
    this.channels.push(ch)
    return ch
  }
  async getStats() { return [] }
  close() {
    for (const ch of this.channels) ch.close()
    this.connectionState = 'closed'
  }
}
exports.RTCPeerConnection = FakeNativePeerConnection
`,
    'utf8',
  )

  const { buildExternalNativeRtcFactory } = await import('../src/native-rtc-helper.js')
  const pc = buildExternalNativeRtcFactory(process.execPath, join(sandboxDir, 'package.json')).create({})
  try {
    const channel = pc.createDataChannel('dsh') as ReturnType<typeof pc.createDataChannel> & {
      bufferedAmountLowThreshold: number
    }
    await new Promise<void>(resolve => {
      if (channel.readyState === 'open') resolve()
      else channel.onopen = () => resolve()
    })

    const lowThreshold = 256 * 1024
    channel.bufferedAmountLowThreshold = lowThreshold
    let lowEvents = 0
    let resolveLow!: () => void
    const lowFired = new Promise<void>(resolve => { resolveLow = resolve })
    channel.onbufferedamountlow = () => {
      lowEvents++
      resolveLow()
    }

    // Send 40 x 8 KiB = 320 KiB: well below 1 MiB IPC cap, above 256 KiB low threshold.
    for (let i = 0; i < 40; i++) channel.send(new Uint8Array(8192).buffer)
    // Wait until the helper has processed and ACKed all 40 sends (getStats runs after them on chain).
    await pc.getStats()

    // Even after all IPC ACKs return, Host still sees the 320 KiB native SCTP backlog.
    expect(channel.bufferedAmount).toBe(40 * 8192)
    expect(lowEvents).toBe(0)

    // Trigger asynchronous SCTP drain in helper; helper poll must report progress and wake Host.
    channel.send('DRAIN')
    await Promise.race([
      lowFired,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('Timed out waiting for bufferedamountlow')), 2_000)),
    ])
    expect(lowEvents).toBe(1)
    expect(channel.bufferedAmount).toBeLessThanOrEqual(lowThreshold)

    // Wait for drain to reach 0.
    const deadline = Date.now() + 2_000
    while (channel.bufferedAmount > 0 && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 15))
    }
    expect(channel.bufferedAmount).toBe(0)
  } finally {
    pc.close()
    await rm(sandboxDir, { recursive: true, force: true })
  }
})
