import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { RtcConnectError, RtcDataChannelTransport } from '@dsh-remote/webrtc'
import { expect, it } from 'vitest'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import {
  buildExternalNativeRtcFactory,
  disableExternalNativeRtc,
  getExternalNativeRtcStateForTests,
  isUnsupportedLinuxLibc,
  isUsableExternalNode,
  loadExternalNativeRtcFactory,
  resetExternalNativeRtcCacheForTests,
  type ExternalNativeCrashEvent,
} from '../src/native-rtc-helper.js'

const crashStatement = process.platform === 'win32'
  ? 'process.exit(139);'
  : "process.kill(process.pid, 'SIGKILL');"

async function waitFor(condition: () => boolean, label: string, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`${label} timed out after ${timeoutMs}ms`)
    await new Promise(resolve => setTimeout(resolve, 20))
  }
}

it('detects unsupported non-glibc Linux runtimes fail-closed', async () => {
  await runScenarios([
    {
      name: 'Linux without glibcVersionRuntime is unsupported',
      run: () => expect(isUnsupportedLinuxLibc('linux', { header: {} })).toBe(true),
    },
    {
      name: 'Linux with empty glibcVersionRuntime is unsupported',
      run: () => expect(isUnsupportedLinuxLibc('linux', { header: { glibcVersionRuntime: '  ' } })).toBe(true),
    },
    {
      name: 'Linux with null report is unsupported',
      run: () => expect(isUnsupportedLinuxLibc('linux', null)).toBe(true),
    },
    {
      name: 'Linux with glibcVersionRuntime is supported',
      run: () => expect(isUnsupportedLinuxLibc('linux', { header: { glibcVersionRuntime: '2.39' } })).toBe(false),
    },
    {
      name: 'macOS and Windows ignore missing glibcVersionRuntime',
      run: () => {
        expect(isUnsupportedLinuxLibc('darwin', null)).toBe(false)
        expect(isUnsupportedLinuxLibc('win32', { header: {} })).toBe(false)
      },
    },
  ])
})

it('probes external RTC runtimes safely across Electron, musl, throws, and native PC crashes', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-rtc-node-probe-'))
  const previousNodeOptions = process.env.NODE_OPTIONS
  try {
    const preload = join(directory, 'preload.cjs')
    const observed = join(directory, 'mode')
    const loaded = join(directory, 'native-loaded')
    const pcClosed = join(directory, 'pc-closed')
    const moduleDirectory = join(directory, 'node_modules', '@roamhq', 'wrtc')
    mkdirSync(moduleDirectory, { recursive: true })
    process.env.NODE_OPTIONS = `--require ${JSON.stringify(preload)}`

    const writeWrtcStub = (pcBody: string) => {
      writeFileSync(join(moduleDirectory, 'index.js'), `
        require('node:fs').writeFileSync(${JSON.stringify(loaded)}, 'loaded');
        exports.RTCPeerConnection = function () {
          ${pcBody}
        };
      `)
    }

    const scenarios = [
      {
        name: 'standalone Node constructs and closes RTCPeerConnection',
        electron: false,
        platformOverride: undefined as string | undefined,
        glibcVersion: undefined as string | null | undefined,
        pcBody: `return { close() { require('node:fs').writeFileSync(${JSON.stringify(pcClosed)}, 'closed'); } };`,
        expectedUsable: true,
        expectedLoaded: true,
        expectedClosed: true,
      },
      {
        name: 'Electron candidate stays in Node mode and is rejected before loading native code',
        electron: true,
        platformOverride: undefined,
        glibcVersion: undefined,
        pcBody: 'return { close() {} };',
        expectedUsable: false,
        expectedLoaded: false,
        expectedClosed: false,
      },
      {
        name: 'Linux musl candidate is rejected before loading native code',
        electron: false,
        platformOverride: 'linux',
        glibcVersion: null,
        pcBody: 'return { close() {} };',
        expectedUsable: false,
        expectedLoaded: false,
        expectedClosed: false,
      },
      {
        name: 'Linux glibc candidate constructs RTCPeerConnection and succeeds',
        electron: false,
        platformOverride: 'linux',
        glibcVersion: '2.39',
        pcBody: `return { close() { require('node:fs').writeFileSync(${JSON.stringify(pcClosed)}, 'closed'); } };`,
        expectedUsable: true,
        expectedLoaded: true,
        expectedClosed: true,
      },
      {
        name: 'RTCPeerConnection constructor throw marks candidate unusable',
        electron: false,
        platformOverride: undefined,
        glibcVersion: undefined,
        pcBody: "throw new Error('pc init failed');",
        expectedUsable: false,
        expectedLoaded: true,
        expectedClosed: false,
      },
      {
        name: 'RTCPeerConnection constructor crash stays isolated in probe child',
        electron: false,
        platformOverride: undefined,
        glibcVersion: undefined,
        pcBody: crashStatement,
        expectedUsable: false,
        expectedLoaded: true,
        expectedClosed: false,
      },
    ]

    await runScenarios(scenarios.map(scenario => ({
      name: scenario.name,
      run: () => {
        rmSync(loaded, { force: true })
        rmSync(pcClosed, { force: true })
        writeWrtcStub(scenario.pcBody)
        const preloadLines = [
          "const fs = require('node:fs');",
          "const mode = process.env.ELECTRON_RUN_AS_NODE === '1' ? 'node' : 'gui';",
          `fs.writeFileSync(${JSON.stringify(observed)}, mode);`,
          "if (mode === 'gui') process.exit(79);",
          scenario.electron ? "process.versions.electron = 'test-electron';" : '',
          scenario.platformOverride === undefined
            ? ''
            : `Object.defineProperty(process, 'platform', { value: ${JSON.stringify(scenario.platformOverride)}, configurable: true });`,
          scenario.glibcVersion === undefined
            ? ''
            : `Object.defineProperty(process, 'report', { value: { getReport: () => ({ header: ${scenario.glibcVersion === null ? '{}' : JSON.stringify({ glibcVersionRuntime: scenario.glibcVersion })} }) }, configurable: true });`,
        ]
        writeFileSync(preload, preloadLines.filter(Boolean).join('\n'))
        expect(isUsableExternalNode(process.execPath, join(directory, 'entry.js'))).toBe(scenario.expectedUsable)
        expect(readFileSync(observed, 'utf8')).toBe('node')
        expect(existsSync(loaded)).toBe(scenario.expectedLoaded)
        expect(existsSync(pcClosed)).toBe(scenario.expectedClosed)
      },
    })))
  } finally {
    if (previousNodeOptions === undefined) delete process.env.NODE_OPTIONS
    else process.env.NODE_OPTIONS = previousNodeOptions
    rmSync(directory, { recursive: true, force: true })
  }
}, 15_000)

it('handles helper subprocess crashes during init, after init, and normal close without unhandled rejections', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-rtc-helper-crash-'))
  const moduleDirectory = join(directory, 'node_modules', '@roamhq', 'wrtc')
  mkdirSync(moduleDirectory, { recursive: true })
  const entry = join(directory, 'entry.js')
  writeFileSync(entry, '')

  const unhandled: unknown[] = []
  const onUnhandled = (reason: unknown) => unhandled.push(reason)
  process.on('unhandledRejection', onUnhandled)

  try {
    await runScenarios([
      {
        name: 'crash during init fails state cleanly with no unhandledRejection',
        run: async () => {
          writeFileSync(join(moduleDirectory, 'index.js'), `
            exports.RTCPeerConnection = function () {
              ${crashStatement}
            };
          `)
          const crashes: ExternalNativeCrashEvent[] = []
          const factory = buildExternalNativeRtcFactory(process.execPath, entry, {
            onUnexpectedCrash: event => crashes.push(event),
          })
          const pc = factory.create({})
          let stateChanges = 0
          let iceChanges = 0
          pc.onconnectionstatechange = () => { stateChanges++ }
          pc.oniceconnectionstatechange = () => { iceChanges++ }

          await waitFor(() => crashes.length === 1, 'init crash callback')
          expect(pc.connectionState).toBe('failed')
          expect(pc.iceConnectionState).toBe('failed')
          expect(stateChanges).toBeGreaterThanOrEqual(1)
          expect(iceChanges).toBeGreaterThanOrEqual(1)
          await expect(pc.createOffer()).rejects.toThrow(/crashed|exited|closed/)
          await new Promise(resolve => setTimeout(resolve, 50))
          expect(unhandled).toEqual([])
        },
      },
      {
        name: 'crash during createOffer rejects RPC, closes channels, and reports once',
        run: async () => {
          writeFileSync(join(moduleDirectory, 'index.js'), `
            exports.RTCPeerConnection = class FakePeerConnection {
              connectionState = 'new';
              iceConnectionState = 'new';
              iceGatheringState = 'new';
              signalingState = 'stable';
              createDataChannel(label, options) {
                return {
                  label,
                  ordered: options?.ordered ?? true,
                  readyState: 'open',
                  bufferedAmount: 0,
                  binaryType: 'arraybuffer',
                  send() {},
                  close() {},
                };
              }
              async createOffer() {
                ${crashStatement}
              }
              close() {}
            };
          `)
          const crashes: ExternalNativeCrashEvent[] = []
          const factory = buildExternalNativeRtcFactory(process.execPath, entry, {
            onUnexpectedCrash: event => crashes.push(event),
          })
          const pc = factory.create({})
          const channel = pc.createDataChannel('dsh')
          let channelClosed = false
          channel.onclose = () => { channelClosed = true }

          await expect(pc.createOffer()).rejects.toThrow(/crashed|exited/)
          await waitFor(() => crashes.length === 1, 'offer crash callback')
          expect(channel.readyState).toBe('closed')
          expect(channelClosed).toBe(true)
          expect(pc.connectionState).toBe('failed')
          expect(pc.iceConnectionState).toBe('failed')
          expect(crashes).toHaveLength(1)
        },
      },
      {
        name: 'normal close does not trigger crash callback or failed state',
        run: async () => {
          writeFileSync(join(moduleDirectory, 'index.js'), `
            exports.RTCPeerConnection = class FakePeerConnection {
              connectionState = 'new';
              iceConnectionState = 'new';
              iceGatheringState = 'new';
              signalingState = 'stable';
              createDataChannel(label, options) {
                return { label, ordered: options?.ordered ?? true, readyState: 'open', bufferedAmount: 0, close() {} };
              }
              async createOffer() { return { type: 'offer', sdp: 'v=0' }; }
              close() { this.connectionState = 'closed'; }
            };
          `)
          const crashes: ExternalNativeCrashEvent[] = []
          const factory = buildExternalNativeRtcFactory(process.execPath, entry, {
            onUnexpectedCrash: event => crashes.push(event),
          })
          const pc = factory.create({})
          await pc.createOffer()
          pc.close()
          await new Promise(resolve => setTimeout(resolve, 150))
          expect(crashes).toEqual([])
          expect(pc.connectionState).not.toBe('failed')
        },
      },
      {
        name: 'calling pc.close() from callbacks after stdin error before exit still reports onUnexpectedCrash once',
        run: async () => {
          writeFileSync(join(moduleDirectory, 'index.js'), `
            exports.RTCPeerConnection = class StdinBreakPeerConnection {
              connectionState = 'new';
              iceConnectionState = 'new';
              iceGatheringState = 'new';
              signalingState = 'stable';
              createDataChannel(label, options) {
                return { label, ordered: options?.ordered ?? true, readyState: 'open', bufferedAmount: 0, send() {}, close() {} };
              }
              async createOffer() {
                return { type: 'offer', sdp: 'v=0' };
              }
              async getStats() {
                process.stdin.removeAllListeners('end');
                process.stdin.destroy();
                setTimeout(() => { ${crashStatement} }, 80);
                return [];
              }
              close() {}
            };
          `)
          const crashes: ExternalNativeCrashEvent[] = []
          const factory = buildExternalNativeRtcFactory(process.execPath, entry, {
            onUnexpectedCrash: event => crashes.push(event),
          })
          const pc = factory.create({})
          const channel = pc.createDataChannel('dsh')
          let closeTriggeredFromCallback = false
          const closeOnCallback = () => {
            closeTriggeredFromCallback = true
            pc.close()
          }
          channel.onclose = closeOnCallback
          pc.onconnectionstatechange = () => {
            if (pc.connectionState === 'failed' || pc.connectionState === 'closed') closeOnCallback()
          }

          await pc.createOffer()
          void pc.getStats().catch(() => undefined)
          const epipeTimer = setInterval(() => {
            if (closeTriggeredFromCallback) {
              clearInterval(epipeTimer)
              return
            }
            channel.send('epipe')
          }, 10)

          try {
            await waitFor(() => closeTriggeredFromCallback && crashes.length === 1, 'callback close + crash report')
          } finally {
            clearInterval(epipeTimer)
          }
          expect(closeTriggeredFromCallback).toBe(true)
          expect(crashes).toHaveLength(1)
          expect(pc.connectionState).toBe('failed')
          expect(pc.iceConnectionState).toBe('failed')
          await new Promise(resolve => setTimeout(resolve, 50))
          expect(crashes).toHaveLength(1)
          expect(unhandled).toEqual([])
        },
      },
    ])
  } finally {
    process.off('unhandledRejection', onUnhandled)
    rmSync(directory, { recursive: true, force: true })
  }
}, 15_000)

it('does not leak crash listeners when disabled, on unsupported libc, or across disables', async () => {
  const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')
  const originalReport = Object.getOwnPropertyDescriptor(process, 'report')
  resetExternalNativeRtcCacheForTests()
  try {
    await runScenarios([
      {
        name: 'disabled native backend ignores listener registration and clears existing listeners',
        run: async () => {
          resetExternalNativeRtcCacheForTests()
          const loaded = await loadExternalNativeRtcFactory({ onUnexpectedCrash: () => undefined })
          if (loaded !== undefined) {
            expect(getExternalNativeRtcStateForTests().crashListenerCount).toBe(1)
          }
          disableExternalNativeRtc()
          expect(getExternalNativeRtcStateForTests().crashListenerCount).toBe(0)
          expect(await loadExternalNativeRtcFactory({ onUnexpectedCrash: () => undefined })).toBeUndefined()
          expect(getExternalNativeRtcStateForTests().crashListenerCount).toBe(0)
        },
      },
      {
        name: 'unsupported non-glibc Linux skips listener registration',
        run: async () => {
          resetExternalNativeRtcCacheForTests()
          Object.defineProperty(process, 'platform', { value: 'linux', configurable: true })
          Object.defineProperty(process, 'report', {
            value: { getReport: () => ({ header: {} }) },
            configurable: true,
          })
          expect(await loadExternalNativeRtcFactory({ onUnexpectedCrash: () => undefined })).toBeUndefined()
          expect(getExternalNativeRtcStateForTests().crashListenerCount).toBe(0)
        },
      },
    ])
  } finally {
    if (originalPlatform !== undefined) Object.defineProperty(process, 'platform', originalPlatform)
    if (originalReport !== undefined) Object.defineProperty(process, 'report', originalReport)
    resetExternalNativeRtcCacheForTests()
  }
})

it('propagates native DataChannel send errors back to the Host while the helper stays alive', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-rtc-send-error-'))
  const moduleDirectory = join(directory, 'node_modules', '@roamhq', 'wrtc')
  mkdirSync(moduleDirectory, { recursive: true })
  const entry = join(directory, 'entry.js')
  writeFileSync(entry, '')

  const unhandled: unknown[] = []
  const onUnhandled = (reason: unknown) => unhandled.push(reason)
  process.on('unhandledRejection', onUnhandled)

  try {
    await runScenarios([
      {
        name: 'direct ExternalNativeDataChannel isolates send error to the failing channel while helper stays alive',
        run: async () => {
          writeFileSync(join(moduleDirectory, 'index.js'), `
            exports.RTCPeerConnection = class SendErrorPeerConnection {
              connectionState = 'new';
              iceConnectionState = 'new';
              iceGatheringState = 'new';
              signalingState = 'stable';
              createDataChannel(label, options) {
                return {
                  label,
                  ordered: options?.ordered ?? true,
                  readyState: 'open',
                  bufferedAmount: 0,
                  binaryType: 'arraybuffer',
                  send() {
                    if (label === 'broken') throw new Error('native send failed');
                  },
                  close() {},
                };
              }
              async getStats() { return []; }
              close() {}
            };
          `)
          const crashes: ExternalNativeCrashEvent[] = []
          const factory = buildExternalNativeRtcFactory(process.execPath, entry, {
            onUnexpectedCrash: event => crashes.push(event),
          })
          const pc = factory.create({})
          const okChannel = pc.createDataChannel('ok')
          const brokenChannel = pc.createDataChannel('broken')
          let okErrors = 0
          let brokenErrors = 0
          okChannel.onerror = () => { okErrors += 1 }
          brokenChannel.onerror = () => { brokenErrors += 1 }

          brokenChannel.send(new Uint8Array([1, 2, 3]).buffer)
          okChannel.send('hello')

          await waitFor(() => brokenErrors === 1, 'broken channel error')
          await expect(pc.getStats()).resolves.toEqual([])
          expect(okErrors).toBe(0)
          expect(crashes).toEqual([])
          expect(pc.connectionState).not.toBe('failed')
          pc.close()
          await new Promise(resolve => setTimeout(resolve, 50))
          expect(unhandled).toEqual([])
        },
      },
      {
        name: 'Host RtcDataChannelTransport observes responder DataChannel send failure while helper stays alive',
        run: async () => {
          writeFileSync(join(moduleDirectory, 'index.js'), `
            exports.RTCPeerConnection = class ResponderSendErrorPeerConnection {
              connectionState = 'connected';
              iceConnectionState = 'connected';
              iceGatheringState = 'complete';
              signalingState = 'stable';
              ondatachannel = null;
              async setRemoteDescription() {
                const channel = {
                  label: 'dsh',
                  ordered: true,
                  readyState: 'open',
                  bufferedAmount: 0,
                  binaryType: 'arraybuffer',
                  send() {
                    throw new Error('native responder send failed');
                  },
                  close() {},
                };
                this.ondatachannel?.({ channel });
              }
              async createAnswer() { return { type: 'answer', sdp: 'v=0' }; }
              async setLocalDescription() {}
              async getStats() { return []; }
              close() {}
            };
          `)
          const crashes: ExternalNativeCrashEvent[] = []
          const factory = buildExternalNativeRtcFactory(process.execPath, entry, {
            onUnexpectedCrash: event => crashes.push(event),
          })
          const transport = new RtcDataChannelTransport({
            role: 'responder',
            factory,
            onSignal: () => undefined,
            negotiateTimeoutMs: 5_000,
          })
          const errors: Error[] = []
          transport.onError(error => errors.push(error))

          const connecting = transport.connect()
          transport.handleSignal({ type: 'offer', sdp: 'v=0' })
          await connecting

          await transport.send(new TextEncoder().encode('host-frame'))
          await waitFor(() => errors.length === 1, 'transport send error')

          expect(errors[0]).toBeInstanceOf(RtcConnectError)
          expect((errors[0] as RtcConnectError).code).toBe('RTC_FAILED')
          expect(crashes).toEqual([])
          await expect(transport.connectionDetails()).resolves.toMatchObject({
            connectionState: 'connected',
            dataChannelState: 'open',
          })

          await transport.close()
          await new Promise(resolve => setTimeout(resolve, 50))
          expect(unhandled).toEqual([])
        },
      },
    ])
  } finally {
    process.off('unhandledRejection', onUnhandled)
    rmSync(directory, { recursive: true, force: true })
  }
}, 15_000)
