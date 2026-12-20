// Exercise both the declaration graph and the ESM entry outside the workspace.
import assert from 'node:assert/strict'
import { execFileSync, execSync } from 'node:child_process'
import { copyFileSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const tsc = createRequire(import.meta.url).resolve('typescript/bin/tsc')
const cwd = mkdtempSync(join(tmpdir(), 'p2p-consumer-'))
const options = { cwd, stdio: 'inherit', timeout: 120_000 }

try {
  // Keep the independently runnable test suite on the shared scenario contract.
  for (const file of ['test-scenarios.mjs', 'test-scenarios.d.mts']) {
    assert.deepEqual(
      readFileSync(new URL(`../packages/p2p/scripts/${file}`, import.meta.url)),
      readFileSync(new URL(file, import.meta.url)),
      `Sync packages/p2p/scripts/${file} with scripts/${file}`,
    )
  }
  execSync('npm pack --offline --silent', {
    ...options,
    cwd: new URL('../packages/p2p/', import.meta.url),
    env: { ...process.env, npm_config_pack_destination: cwd },
  })
  const tarball = readdirSync(cwd).find(name => name.endsWith('.tgz'))
  assert.ok(tarball, 'npm pack did not produce a tarball')
  writeFileSync(join(cwd, 'package.json'), JSON.stringify({
    private: true,
    dependencies: { 'ds-harness-remote-p2p': `file:${tarball}` },
  }))
  execSync('npm install --offline --ignore-scripts --no-audit --no-fund --omit=dev', options)

  const installed = join(cwd, 'node_modules', 'ds-harness-remote-p2p')
  assert.deepEqual(readdirSync(installed).sort(), ['LICENSE', 'README.md', 'dist', 'package.json'])
  const manifest = JSON.parse(readFileSync(join(installed, 'package.json'), 'utf8'))
  assert.equal(manifest.name, 'ds-harness-remote-p2p')
  for (const field of ['dependencies', 'peerDependencies', 'optionalDependencies']) {
    assert.deepEqual(manifest[field] ?? {}, {}, `ds-harness-remote-p2p must have no ${field}`)
  }

  writeFileSync(join(cwd, 'consumer.mts'), `
import dsHarnessRemote, {
  browserRtcFactory, RtcDataChannelTransport, type RtcSignal, RtcChunkCodec, RTC_CHUNK_PAYLOAD_BYTES,
  connect, generatePairKey, type Peer,
} from 'ds-harness-remote-p2p'

export function openPeer(host: string, pairKey: string, onMessage: (bytes: Uint8Array) => void): Promise<Peer> {
  return connect({ host, pairKey, onMessage })
}

export async function greet(pairKey: string) {
  const peer = await dsHarnessRemote.connect({ pairKey, onText: console.log })
  await peer.send('hello')
  await peer.close()
}

if (dsHarnessRemote.connect !== connect || dsHarnessRemote.generatePairKey !== generatePairKey) {
  throw new Error('Default and named SDK exports must use the same backend')
}
const pairKey = dsHarnessRemote.generatePairKey()
if (pairKey.length !== 43) throw new Error('Invalid pair key size')
const cancelled = await connect({
  host: 'wss://signal.example.com', pairKey, signal: AbortSignal.abort(),
}).catch((error: unknown) => error)
if (!(cancelled instanceof Error) || !('code' in cancelled) || cancelled.code !== 'RTC_ABORTED') throw new Error('Expected pairing to be cancelled')

export function createPeer(onSignal: (signal: RtcSignal) => void) {
  return new RtcDataChannelTransport({ role: 'initiator', factory: browserRtcFactory(), onSignal })
}

const original = Uint8Array.from({ length: RTC_CHUNK_PAYLOAD_BYTES + 1 }, (_, i) => i)
const receiver = new RtcChunkCodec()
const frames = new RtcChunkCodec().encode(original)
const messages = frames.map(frame => receiver.decode(frame)).filter(message => message !== undefined)
const [received] = messages
if (frames.length !== 2 || messages.length !== 1 || received.length !== original.length ||
    received.some((byte, i) => byte !== original[i])) throw new Error('RTC chunk round-trip failed')
`)
  execFileSync(process.execPath, [tsc, '--strict', '--module', 'NodeNext', '--target', 'ES2022', 'consumer.mts'], options)
  execFileSync(process.execPath, ['consumer.mjs'], options)
  // Verify the actual conditional export without loading native code or contacting a server.
  writeFileSync(join(cwd, 'node-guard.mjs'), `
import assert from 'node:assert/strict'
import { connect, generatePairKey } from 'ds-harness-remote-p2p'
globalThis.WebSocket = class { constructor() { assert.fail('Unexpected signaling') } }
globalThis.RTCPeerConnection = undefined
const options = { host: 'wss://signal.example.com', pairKey: generatePairKey() }
delete process.env.ELECTRON_RUN_AS_NODE
await assert.rejects(connect(options), { code: 'RTC_UNAVAILABLE' })
process.env.ELECTRON_RUN_AS_NODE = '1'
Object.defineProperty(process.versions, 'electron', { value: 'test' })
await assert.rejects(connect(options), { code: 'RTC_UNAVAILABLE' })
`)
  execFileSync(process.execPath, ['node-guard.mjs'], options)
  if (process.env.P2P_PACK_DESTINATION) {
    copyFileSync(join(cwd, tarball), join(process.env.P2P_PACK_DESTINATION, tarball))
  }
  console.log('ds-harness-remote-p2p passed offline install, strict TypeScript and ESM round-trip checks.')
} finally {
  rmSync(cwd, { recursive: true, force: true })
}
