import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { RtcConnectError, RtcDataChannelTransport } from '@ds-harness-remote/webrtc'
import { expect, it, vi } from 'vitest'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import { buildExternalNativeRtcFactory, isUsableExternalNode, type ExternalNativeCrashEvent } from '../src/native-rtc-helper.js'

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))

async function waitFor(condition: () => boolean, label: string, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`${label} timed out after ${timeoutMs}ms`)
    await sleep(20)
  }
}

it('probes external RTC runtimes without entering Electron GUI mode and rejects Electron before loading native code', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-rtc-node-probe-'))
  const missingDirectory = mkdtempSync(join(tmpdir(), 'dsh-rtc-missing-'))
  const previousNodeOptions = process.env.NODE_OPTIONS
  try {
    try {
      const preload = join(directory, 'preload.cjs')
      const observed = join(directory, 'mode')
      const loaded = join(directory, 'native-loaded')
      const moduleDirectory = join(directory, 'node_modules', '@roamhq', 'wrtc')
      mkdirSync(moduleDirectory, { recursive: true })
      writeFileSync(join(moduleDirectory, 'index.js'), `
        require('node:fs').writeFileSync(${JSON.stringify(loaded)}, 'loaded');
        exports.RTCPeerConnection = function () {};
      `)
      process.env.NODE_OPTIONS = `--require ${JSON.stringify(preload)}`
      await runScenarios([false, true].map(electron => ({
        name: electron ? 'Electron candidate stays in Node mode and is rejected' : 'standalone Node remains usable',
        run: () => {
          rmSync(loaded, { force: true })
          writeFileSync(preload, `
            const fs = require('node:fs');
            const mode = process.env.ELECTRON_RUN_AS_NODE === '1' ? 'node' : 'gui';
            fs.writeFileSync(${JSON.stringify(observed)}, mode);
            if (mode === 'gui') process.exit(79);
            ${electron ? "process.versions.electron = 'test-electron';" : ''}
          `)
          expect(isUsableExternalNode(process.execPath, join(directory, 'entry.js'))).toBe(!electron)
          expect(readFileSync(observed, 'utf8')).toBe('node')
          expect(existsSync(loaded)).toBe(!electron)
        },
      })))
    } finally {
      if (previousNodeOptions === undefined) delete process.env.NODE_OPTIONS
      else process.env.NODE_OPTIONS = previousNodeOptions
    }
    expect(isUsableExternalNode(process.execPath, join(missingDirectory, 'entry.js'))).toBe(false)
  } finally {
    rmSync(directory, { recursive: true, force: true })
    rmSync(missingDirectory, { recursive: true, force: true })
  }
})

it('continues after a macOS addon load failure and caches only the probed helper result', async () => {
  const platform = vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin')
  const bundled = join('/desktop', 'bin', 'node')
  const brew = join('/opt/homebrew/opt', 'node@22', 'bin', 'node')
  const fnm = join('/fnm', 'node-versions', 'v24.0.0', 'installation', 'bin', 'node')
  vi.stubEnv('DSH_REMOTE_NODE', bundled)
  vi.stubEnv('FNM_DIR', '/fnm')
  const spawnSync = vi.fn()
  vi.resetModules()
  vi.doMock('node:child_process', () => ({ spawnSync }))
  vi.doMock('node:fs', async importOriginal => ({
    ...await importOriginal<typeof import('node:fs')>(),
    statSync: (path: string) => ({ isFile: () => [bundled, brew, fnm].includes(path), mode: 0o755 }),
    readdirSync: (root: string) => root === join('/opt/homebrew/opt') ? ['node@22', 'other']
      : root === join('/fnm', 'node-versions') ? ['v24.0.0'] : [],
  }))
  try {
    const { loadExternalNativeRtcFactory, resetExternalNativeRtcCacheForTests, externalNativeRtcFailureReason } =
      await import('../src/native-rtc-helper.js')
    await runScenarios([
      { name: 'versioned Homebrew', usable: brew, expected: [bundled, brew] },
      { name: 'fnm outside PATH', usable: fnm, expected: [bundled, brew, fnm] },
      { name: 'no loadable addon', usable: undefined, expected: [bundled, brew, fnm] },
    ].map(({ name, usable, expected }) => ({
      name,
      run: async () => {
        resetExternalNativeRtcCacheForTests()
        spawnSync.mockReset().mockImplementation(candidate => ({
          status: 0, stdout: candidate === usable ? 'node:24.0.0' : 'addon-load-failed',
        }))
        const factory = await loadExternalNativeRtcFactory()
        expect(factory !== undefined).toBe(usable !== undefined)
        if (!usable) expect(externalNativeRtcFailureReason()).toBe('addon-load-failed')
        expect(await loadExternalNativeRtcFactory()).toBe(factory)
        expect(spawnSync.mock.calls.map(([path]) => path)).toEqual(expected)
      },
    })))
  } finally {
    vi.doUnmock('node:child_process')
    vi.doUnmock('node:fs')
    vi.resetModules()
    vi.unstubAllEnvs()
    platform.mockRestore()
  }
})

it('reports failed state without unhandled rejections when external RTC helper exits unexpectedly', async () => {
  await runScenarios([
    {
      name: 'early child exit during init marks peer failed without unhandledRejection',
      run: async () => {
        const directory = mkdtempSync(join(tmpdir(), 'dsh-rtc-early-exit-'))
        const unhandled: unknown[] = []
        const onUnhandled = (reason: unknown) => { unhandled.push(reason) }
        process.on('unhandledRejection', onUnhandled)
        let pc: ReturnType<ReturnType<typeof buildExternalNativeRtcFactory>['create']> | undefined
        try {
          const factory = buildExternalNativeRtcFactory(process.execPath, join(directory, 'entry.js'))
          pc = factory.create({ iceServers: [] })
          const channel = pc.createDataChannel('ctrl', { ordered: true })
          let connectionChanges = 0
          let iceChanges = 0
          let channelCloses = 0
          pc.onconnectionstatechange = () => { connectionChanges++ }
          pc.oniceconnectionstatechange = () => { iceChanges++ }
          channel.onclose = () => { channelCloses++ }

          await waitFor(() => pc!.connectionState === 'failed', 'early child exit failed state')
          await sleep(50)
          expect(pc.iceConnectionState).toBe('failed')
          expect(pc.signalingState).toBe('closed')
          expect(connectionChanges).toBe(1)
          expect(iceChanges).toBe(1)
          expect(channel.readyState).toBe('closed')
          expect(channelCloses).toBe(1)
          expect(unhandled).toEqual([])
          await expect(pc.createOffer()).rejects.toThrow()
        } finally {
          pc?.close()
          process.off('unhandledRejection', onUnhandled)
          rmSync(directory, { recursive: true, force: true })
        }
      },
    },
    {
      name: 'mid-session child crash transitions peer to failed and rejects pending RPC',
      run: async () => {
        const directory = mkdtempSync(join(tmpdir(), 'dsh-rtc-mid-crash-'))
        const moduleDirectory = join(directory, 'node_modules', '@roamhq', 'wrtc')
        mkdirSync(moduleDirectory, { recursive: true })
        writeFileSync(join(moduleDirectory, 'index.js'), `
          exports.RTCPeerConnection = class FakePeerConnection {
            constructor() {
              this.connectionState = 'connected';
              this.iceConnectionState = 'connected';
              this.iceGatheringState = 'complete';
              this.signalingState = 'stable';
            }
            createDataChannel(label, options) {
              return { label, ordered: options?.ordered ?? true, readyState: 'open', bufferedAmount: 0, send() {}, close() {} };
            }
            async getStats() { return new Map(); }
            async createOffer() { process.exit(1); }
            close() {}
          };
        `)
        let pc: ReturnType<ReturnType<typeof buildExternalNativeRtcFactory>['create']> | undefined
        try {
          const factory = buildExternalNativeRtcFactory(process.execPath, join(directory, 'entry.js'))
          pc = factory.create({ iceServers: [] })
          await pc.getStats()
          let connectionChanges = 0
          let iceChanges = 0
          pc.onconnectionstatechange = () => { connectionChanges++ }
          pc.oniceconnectionstatechange = () => { iceChanges++ }

          await expect(pc.createOffer()).rejects.toThrow()
          await waitFor(() => pc!.connectionState === 'failed', 'mid-session crash failed state')
          expect(pc.iceConnectionState).toBe('failed')
          expect(pc.signalingState).toBe('closed')
          expect(connectionChanges).toBe(1)
          expect(iceChanges).toBe(1)
        } finally {
          pc?.close()
          rmSync(directory, { recursive: true, force: true })
        }
      },
    },
    {
      name: 'intentional close does not emit failed state on exit',
      run: async () => {
        const directory = mkdtempSync(join(tmpdir(), 'dsh-rtc-clean-close-'))
        const moduleDirectory = join(directory, 'node_modules', '@roamhq', 'wrtc')
        mkdirSync(moduleDirectory, { recursive: true })
        writeFileSync(join(moduleDirectory, 'index.js'), `
          exports.RTCPeerConnection = class FakePeerConnection {
            constructor() {
              this.connectionState = 'connected';
              this.iceConnectionState = 'connected';
              this.iceGatheringState = 'complete';
              this.signalingState = 'stable';
            }
            async getStats() { return new Map(); }
            close() { this.connectionState = 'closed'; this.iceConnectionState = 'closed'; this.signalingState = 'closed'; }
          };
        `)
        let pc: ReturnType<ReturnType<typeof buildExternalNativeRtcFactory>['create']> | undefined
        try {
          const factory = buildExternalNativeRtcFactory(process.execPath, join(directory, 'entry.js'))
          pc = factory.create({ iceServers: [] })
          await pc.getStats()
          let connectionChanges = 0
          let iceChanges = 0
          pc.onconnectionstatechange = () => { connectionChanges++ }
          pc.oniceconnectionstatechange = () => { iceChanges++ }

          pc.close()
          await sleep(150)
          expect(pc.connectionState).not.toBe('failed')
          expect(pc.iceConnectionState).not.toBe('failed')
          expect(connectionChanges).toBe(0)
          expect(iceChanges).toBe(0)
        } finally {
          pc?.close()
          rmSync(directory, { recursive: true, force: true })
        }
      },
    },
  ])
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
