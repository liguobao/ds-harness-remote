import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { RtcChunkCodec, RtcDataChannelTransport } from '@ds-harness-remote/webrtc'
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
    let connectionStateDuringClose = ''
    channel.onopen = () => { onopenCalls++ }
    channel.onmessage = () => { onmessageCalls++ }
    channel.onclose = () => {
      bufferedAmountDuringClose = channel.bufferedAmount
      connectionStateDuringClose = pc.connectionState
    }
    stdout.emit('data', `${JSON.stringify({
      event: 'state',
      connectionState: 'connected',
      iceConnectionState: 'connected',
      iceGatheringState: 'complete',
      signalingState: 'stable',
    })}\n`)
    channel.send('queued')
    expect(stdin.writes).toHaveLength(1)
    expect(channel.bufferedAmount).toBeGreaterThan(0)

    pc.close()
    await expect(offerPromise).rejects.toThrow('native rtc helper is closed')
    expect(bufferedAmountDuringClose).toBe(0)
    expect(connectionStateDuringClose).toBe('closed')
    expect(pc.connectionState).toBe('closed')
    expect(pc.iceConnectionState).toBe('closed')
    expect(pc.signalingState).toBe('closed')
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
    expect(pc.connectionState).toBe('closed')
    expect(pc.iceConnectionState).toBe('closed')
    expect(pc.signalingState).toBe('closed')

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

it('pauses and resumes a large chunked RtcDataChannelTransport send under delayed helper ACKs without exiting the helper', async () => {
  const { child, stdin, stdout } = fakeProcess()
  let killCount = 0
  const originalKill = child.kill
  child.kill = () => {
    killCount++
    return originalKill()
  }

  const pendingSendAcks: Array<{ id: number; bytes: number }> = []
  const codec = new RtcChunkCodec()
  let reassembled: Uint8Array | undefined
  let receivedChunks = 0
  let pendingIpcBytes = 0
  let peakPendingIpcBytes = 0

  stdin.write = (line: string, done: () => void): boolean => {
    const bytes = Buffer.byteLength(line)
    const command = JSON.parse(line) as {
      id?: number
      method: string
      payload?: { channelId?: number; base64?: string }
    }
    done()
    if (command.method === 'channelSend') {
      receivedChunks++
      pendingIpcBytes += bytes
      peakPendingIpcBytes = Math.max(peakPendingIpcBytes, pendingIpcBytes)
      if (typeof command.payload?.base64 === 'string') {
        const decoded = codec.decode(new Uint8Array(Buffer.from(command.payload.base64, 'base64')))
        if (decoded !== undefined) reassembled = decoded
      }
      if (command.id !== undefined) pendingSendAcks.push({ id: command.id, bytes })
      return true
    }
    queueMicrotask(() => {
      if (command.method === 'createDataChannel' && typeof command.payload?.channelId === 'number') {
        stdout.emit('data', `${JSON.stringify({
          event: 'channel-state',
          channelId: command.payload.channelId,
          readyState: 'open',
          bufferedAmount: 0,
        })}\n`)
      }
      if (command.method === 'close') {
        child.exitCode = 0
        child.emit('exit', 0, null)
        return
      }
      if (command.id === undefined) return
      const value = command.method === 'createOffer'
        ? { type: 'offer', sdp: 'v=0\r\n' }
        : command.method === 'getStats'
          ? [
              ['pair', { type: 'candidate-pair', state: 'succeeded', selected: true, localCandidateId: 'l', remoteCandidateId: 'r' }],
              ['l', { type: 'local-candidate', candidateType: 'host', address: '127.0.0.1' }],
              ['r', { type: 'remote-candidate', candidateType: 'host', address: '127.0.0.1' }],
            ]
          : {}
      stdout.emit('data', `${JSON.stringify({ id: command.id, ok: true, value })}\n`)
    })
    return true
  }

  const ackSome = (count: number): void => {
    for (let acked = 0; acked < count && pendingSendAcks.length > 0; acked++) {
      const next = pendingSendAcks.shift()!
      pendingIpcBytes -= next.bytes
      stdout.emit('data', `${JSON.stringify({ id: next.id, ok: true, value: { bufferedAmount: 0 } })}\n`)
    }
  }

  vi.resetModules()
  vi.doMock('node:child_process', async importOriginal => ({
    ...await importOriginal<typeof import('node:child_process')>(),
    spawn: () => child,
  }))
  let transport: RtcDataChannelTransport | undefined
  try {
    const { buildExternalNativeRtcFactory } = await import('../src/native-rtc-helper.js')
    let unexpectedCrashes = 0
    const factory = buildExternalNativeRtcFactory(process.execPath, undefined, {
      onUnexpectedCrash: () => { unexpectedCrashes++ },
    })
    transport = new RtcDataChannelTransport({
      role: 'initiator',
      factory,
      onSignal: () => undefined,
    })
    const transportErrors: Error[] = []
    transport.onError(error => { transportErrors.push(error) })
    await transport.connect()

    // 1.5 MiB splits into 192 x 8 KiB chunks (~2.1 MiB Base64+JSON IPC), > 2x the 1 MiB helper IPC cap.
    const payload = new Uint8Array(1536 * 1024)
    for (let i = 0; i < payload.length; i++) payload[i] = (i * 31 + 17) & 0xff
    const totalChunks = Math.ceil(payload.byteLength / (8 * 1024))

    let sendSettled = false
    const sendPromise = transport.send(payload).finally(() => { sendSettled = true })
    await new Promise(resolve => setTimeout(resolve, 10))

    // Wave 1 must pause right above the default 512 KiB high-water mark and stay well below the 1 MiB IPC cap.
    const wave1Chunks = receivedChunks
    expect(sendSettled).toBe(false)
    expect(wave1Chunks).toBeGreaterThan(0)
    expect(wave1Chunks).toBeLessThan(totalChunks)
    expect(pendingIpcBytes).toBeGreaterThan(512 * 1024)
    expect(pendingIpcBytes).toBeLessThan(1024 * 1024)
    expect(killCount).toBe(0)
    expect(child.exitCode).toBeNull()
    expect(child.signalCode).toBeNull()

    // Partial delayed ACK keeps bufferedAmount above the 256 KiB low-water mark, so sending stays paused.
    ackSome(10)
    await new Promise(resolve => setTimeout(resolve, 25))
    expect(pendingIpcBytes).toBeGreaterThan(256 * 1024)
    expect(receivedChunks).toBe(wave1Chunks)
    expect(sendSettled).toBe(false)

    // ACKing past the 256 KiB low-water mark resumes chunked sending and pauses again on the next wave.
    ackSome(20)
    const resumeDeadline = Date.now() + 1_000
    while (receivedChunks === wave1Chunks && Date.now() < resumeDeadline) {
      await new Promise(resolve => setTimeout(resolve, 5))
    }
    expect(receivedChunks).toBeGreaterThan(wave1Chunks)
    expect(receivedChunks).toBeLessThan(totalChunks)
    expect(sendSettled).toBe(false)
    expect(pendingIpcBytes).toBeGreaterThan(512 * 1024)
    expect(pendingIpcBytes).toBeLessThan(1024 * 1024)

    // Drain remaining waves with delayed helper ACKs until the full message completes.
    let resumeWaves = 1
    let previousChunks = receivedChunks
    const finishDeadline = Date.now() + 5_000
    while (!sendSettled && Date.now() < finishDeadline) {
      ackSome(12)
      await new Promise(resolve => setTimeout(resolve, 5))
      if (receivedChunks > previousChunks) {
        resumeWaves++
        previousChunks = receivedChunks
      }
    }

    await sendPromise
    ackSome(pendingSendAcks.length)

    expect(receivedChunks).toBe(totalChunks)
    expect(resumeWaves).toBeGreaterThanOrEqual(3)
    expect(peakPendingIpcBytes).toBeGreaterThan(512 * 1024)
    expect(peakPendingIpcBytes).toBeLessThan(1024 * 1024)
    expect(pendingIpcBytes).toBe(0)
    expect(reassembled).toBeDefined()
    expect(Buffer.compare(Buffer.from(reassembled!), Buffer.from(payload))).toBe(0)
    expect(transportErrors).toEqual([])
    expect(unexpectedCrashes).toBe(0)
    expect(killCount).toBe(0)
    expect(child.exitCode).toBeNull()
    expect(child.signalCode).toBeNull()
    expect(transport.getStats()).toMatchObject({ connected: true, bytesSent: payload.byteLength })
  } finally {
    await transport?.close()
    vi.doUnmock('node:child_process')
    vi.resetModules()
  }
})
