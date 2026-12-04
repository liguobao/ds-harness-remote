import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import { buildExternalNativeRtcFactory, isUsableExternalNode } from '../src/native-rtc-helper.js'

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
