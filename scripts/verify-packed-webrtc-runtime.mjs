// Child process for verify-packed-webrtc.mjs. Requires Node >=22.15.
import assert from 'node:assert/strict'
import { realpathSync } from 'node:fs'
import { createRequire, registerHooks } from 'node:module'
import { pathToFileURL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'

assert.equal(typeof globalThis.require, 'undefined', 'smoke must run in pure ESM')
assert.equal(process.env.ELECTRON_RUN_AS_NODE, undefined, 'run with the Node runtime, not Electron')
const [entry, bundle] = process.argv.slice(2).map(path => pathToFileURL(realpathSync(path)).href)
let nativeAttempts = 0
let nativeUnavailable = true
// Resolution must mirror the packed install (the external probe resolves from the packed
// entry), not the repository checkout, whose node_modules carries the optional dependency.
const requireFromPacked = createRequire(realpathSync(process.argv[2] ?? import.meta.filename))
function nativeRtcResolvable() {
  try { return Boolean(requireFromPacked('@roamhq/wrtc')) } catch { return false }
}
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === '@roamhq/wrtc') {
      nativeAttempts++
      if (nativeUnavailable) throw new Error('native RTC intentionally unavailable in packed fallback smoke')
    }
    assert.notEqual(specifier, 'werift', 'packed runtime must not import external werift')
    return next(specifier, context)
  },
  load(url, context, next) {
    const result = next(url, context)
    if (url === `${bundle}?transport-smoke`) {
      return { ...result, source: `${typeof result.source === 'string' ? result.source : Buffer.from(result.source).toString('utf8')}\nexport { loadNodeRtcFactory, loadWeriftFactory, RtcDataChannelTransport };\nexport const weriftLoaded = () => cachedWerift !== undefined;\n` }
    }
    return result
  },
})
const deadline = setTimeout(() => { console.error('packed WebRTC smoke timed out'); process.exit(1) }, 30_000)
const peers = []
try {
  const plugin = await import(entry)
  assert.equal(plugin.name, 'ds-harness-remote')
  assert.equal(typeof plugin.apply, 'function')
  assert.equal(nativeAttempts, 0, 'package import must not initialize native RTC')
  const runtime = await import(`${bundle}?transport-smoke`)
  assert.equal(runtime.weriftLoaded(), false, 'werift must remain lazy until first RTC use')
  // Phase 1 (default, native resolvable): the default path resolves native RTC in an
  // external Node process, so the packed runtime itself must not import @roamhq/wrtc
  // (the resolution hook counts in-process attempts) and werift stays unused.
  nativeUnavailable = false
  const factories = await Promise.all([runtime.loadNodeRtcFactory(), runtime.loadNodeRtcFactory()])
  for (const factory of factories) assert.ok(factory, 'first/concurrent backend initialization must succeed')
  // The packed runtime itself must never import @roamhq/wrtc on the default path (external
  // process or werift fallback); the resolution hook counts in-process attempts.
  assert.equal(nativeAttempts, 0, 'default path must not import @roamhq/wrtc inside the packed runtime')
  // With the optional @roamhq/wrtc dependency installed the external native backend serves
  // the default path and werift stays lazy; when the packed install omits optional
  // dependencies the fallback must reach werift instead.
  if (nativeRtcResolvable()) {
    assert.equal(runtime.weriftLoaded(), false, 'werift stays lazy while the external native backend is available')
  } else {
    assert.equal(runtime.weriftLoaded(), true, 'werift fallback must initialize when the optional native dependency is absent')
  }
  assert.equal(await runtime.loadWeriftFactory(), await runtime.loadWeriftFactory(), 'reuse cached factory')
  // Phase 2 (in-process opt-in): with the resolution hook still allowing @roamhq/wrtc,
  // the explicit DSH_REMOTE_WEBRTC_BACKEND=native-inprocess selection imports the addon
  // in-process (counted by the hook) and still produces a working factory. Skipped when
  // the packed install omitted the optional native dependency (CI installs with
  // --omit=optional): the import would only fail module resolution.
  if (nativeRtcResolvable()) {
    const previousBackend = process.env.DSH_REMOTE_WEBRTC_BACKEND
    process.env.DSH_REMOTE_WEBRTC_BACKEND = 'native-inprocess'
    try {
      const inProcessFactory = await runtime.loadNodeRtcFactory()
      assert.ok(inProcessFactory, 'native-inprocess opt-in must initialize in-process native RTC')
      assert.ok(nativeAttempts > 0, 'native-inprocess opt-in must import @roamhq/wrtc in-process')
    } finally {
      if (previousBackend === undefined) delete process.env.DSH_REMOTE_WEBRTC_BACKEND
      else process.env.DSH_REMOTE_WEBRTC_BACKEND = previousBackend
    }
  }

  const received = []
  const echoed = []
  const a = new runtime.RtcDataChannelTransport({
    role: 'initiator', factory: factories[0], iceServers: [],
    onSignal: signal => b.handleSignal(signal), negotiateTimeoutMs: 8_000,
  })
  const b = new runtime.RtcDataChannelTransport({
    role: 'responder', factory: factories[1], iceServers: [],
    onSignal: signal => a.handleSignal(signal), negotiateTimeoutMs: 8_000,
  })
  peers.push(a, b)
  a.onMessage(data => echoed.push(Buffer.from(data).toString()))
  b.onMessage(data => received.push(Buffer.from(data).toString()))
  await Promise.all([a.connect(), b.connect()])
  await Promise.all(Array.from({ length: 8 }, (_, i) => a.send(new TextEncoder().encode(`packed-${i}`))))
  while (received.length < 8) await delay(20)
  await Promise.all(received.map(value => b.send(new TextEncoder().encode(`echo:${value}`))))
  while (echoed.length < 8) await delay(20)
  assert.equal(received.length, 8)
  assert.equal(echoed.length, 8)
  for (let i = 0; i < 8; i++) {
    // Do not dump backing-buffer contents if a binary framing regression occurs.
    assert.ok(received[i] === `packed-${i}`, `received frame ${i} payload/order mismatch`)
    assert.ok(echoed[i] === `echo:packed-${i}`, `echo frame ${i} payload/order mismatch`)
  }
  await Promise.all(peers.map(peer => peer.close()))
  for (const peer of peers) assert.equal(peer.getStats().connected, false)
  console.log('pure ESM entry, external-native default, native-inprocess opt-in, concurrent/cache initialization and ordered bidirectional DataChannel passed')
} finally {
  await Promise.all(peers.map(peer => peer.close()))
  clearTimeout(deadline)
  hooks.deregister()
}
