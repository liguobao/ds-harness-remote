/**
 * Reproduces the HarmonyOS "interaction never appears" bug at the seam that the
 * phone actually uses: an `$events` waterfall frame in, a chat row out.
 *
 * The phone opens `$events` once per connection and routes every frame through
 * `HarnessAlphaClient.routeEventFrame` -> `AppRuntime.handleFrame`. Android shows
 * the approval card from the same wire frames, so a frame that this path drops
 * is exactly the reported symptom: the desktop waits for a click the phone never
 * renders.
 */
import { build } from 'esbuild'
import { writeFileSync, rmSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

const here = dirname(fileURLToPath(import.meta.url))
const etsRoot = join(here, '..', 'entry', 'src', 'main', 'ets')
const entryPath = join(here, '.interaction-entry.ts')
const bundlePath = join(here, '.interaction-bundle.mjs')

interface ClientFrame {
  rpcId: string
  payload: Record<string, unknown>
}

interface Client {
  start(): Promise<void>
  updateQueue(sessionId: string, itemId: string, kind: string): Promise<void>
  routeEventFrame?(value: unknown): void
  respondApproval(frameRpcId: string, sessionId: string, approvalId: string, outcome: string): Promise<void>
}

let HarnessAlphaClient!: new (
  core: { rpc: (method: string, params: unknown) => Promise<unknown> },
  format: number,
  onFrame: (frame: ClientFrame) => void,
  capabilities: string[],
) => Client

beforeAll(async () => {
  writeFileSync(entryPath,
    `export { HarnessAlphaClient } from ${JSON.stringify(join(etsRoot, 'net', 'HarnessClient.ets'))}\n`,
    'utf8')
  const out = await build({
    entryPoints: [entryPath],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'neutral',
    loader: { '.ets': 'ts' },
    resolveExtensions: ['.ets', '.ts', '.js'],
    plugins: [{
      name: 'arkts-kits',
      setup(builder) {
        builder.onResolve({ filter: /^@kit\./ }, () => ({ path: 'kit', namespace: 'shim' }))
        builder.onLoad({ filter: /^kit$/, namespace: 'shim' }, () => ({
          contents: [
            'let seq = 0;',
            'export const hilog = {};',
            'export const util = { Base64Helper: class { encodeToStringSync(b){ return Buffer.from(b).toString("base64") } }, TextEncoder: class { encodeInto(s){ return new TextEncoder().encode(s) } } };',
            'export const cryptoFramework = { createRandom: () => ({ generateRandomSync: (n) => ({ data: Uint8Array.from({ length: n }, () => ++seq) }) }) };',
            'export const common = {};',
          ].join('\n'),
        }))
      },
    }],
  })
  writeFileSync(bundlePath, out.outputFiles[0]!.text, 'utf8')
  const mod = (await import(`file://${bundlePath}`)) as { HarnessAlphaClient: typeof HarnessAlphaClient }
  HarnessAlphaClient = mod.HarnessAlphaClient
})

afterAll(() => {
  for (const path of [entryPath, bundlePath]) rmSync(path, { force: true })
})

/** Build a client whose `$events` stream pushes whatever we hand it. */
function clientWithEvents(frames: ClientFrame[], rpc: (method: string, params: unknown) => Promise<unknown>) {
  const client = new HarnessAlphaClient(
    { rpc },
    3,
    (frame) => { frames.push(frame) },
    ['harness.remote.v1', 'workspace.upload.v1', 'harness.remote.stream.transfer.v1'],
  )
  return client
}

describe('Host queue actions', () => {
  it('sends the official request envelope and requires an explicit acknowledgement', async () => {
    const calls: unknown[] = []
    let accepted = true
    const client = clientWithEvents([], async (method, params) => {
      expect(method).toBe('harness.remote.call')
      calls.push(params)
      return { ok: true, value: { ok: true, value: { accepted } } }
    })
    await client.updateQueue('session', 'item', 'steer')
    expect(calls[0]).toMatchObject({
      endpoint: 'session/updateQueue',
      payload: { args: { request: { sessionId: 'session', itemId: 'item', action: { kind: 'steer' } } } }
    })
    accepted = false
    await expect(client.updateQueue('session', 'item', 'remove')).rejects.toThrow()
    expect(calls).toHaveLength(2)
  })
})

/**
 * Feed one raw `$events` frame the way the Host emits it.
 *
 * `routeEventFrame` is the private entry the stream handler calls. Reaching it
 * through the same public surface the phone uses is not possible without a live
 * transport, so the test drives it directly — the point is to prove the routing
 * decision, not the socket.
 */
function pushEventsFrame(client: Client, value: unknown): void {
  const self = client as unknown as { routeEventFrame(value: unknown): void }
  self.routeEventFrame(value)
}

describe('$events waterfall routing on the phone', () => {
  it('turns an approval waterfall into an approval/requested frame', () => {
    const frames: ClientFrame[] = []
    const client = clientWithEvents(frames, async () => ({}))
    pushEventsFrame(client, {
      type: 'waterfall',
      event: 'approval/request',
      eventId: 'ev-1',
      agentId: 'session-1',
      request: { toolName: 'bash', reason: 'Run tests' },
    })
    expect(frames).toHaveLength(1)
    expect(frames[0]!.payload).toMatchObject({
      type: 'approval/requested',
      sessionId: 'session-1',
      approvalId: 'ev-1',
      toolName: 'bash',
      reason: 'Run tests',
    })
    // The answering client needs the frame rpcId to submit the decision.
    expect(frames[0]!.rpcId).toBe('ev-1')
  })

  it('turns a user-questions waterfall into a question/requested frame', () => {
    const frames: ClientFrame[] = []
    const client = clientWithEvents(frames, async () => ({}))
    const questions = [{ id: 'q1', question: 'Deploy to staging?', header: '', detail: '', options: [] }]
    pushEventsFrame(client, {
      type: 'waterfall',
      event: 'user-questions/request',
      eventId: 'ev-q1',
      agentId: 'session-1',
      request: { questions },
    })
    expect(frames).toHaveLength(1)
    expect(frames[0]!.payload).toMatchObject({
      type: 'question/requested',
      sessionId: 'session-1',
      questions,
    })
  })

  it('captures the event client id from the ready frame so decisions can be submitted', async () => {
    const rpcCalls: { method: string; params: unknown }[] = []
    const client = clientWithEvents([], async (method, params) => {
      rpcCalls.push({ method, params })
      // `$events/result` goes through the gateway carrier, not a bare RPC.
      return { ok: true, value: { ok: true } }
    })
    pushEventsFrame(client, { type: 'ready', clientId: 'client-9' })
    pushEventsFrame(client, {
      type: 'waterfall', event: 'approval/request', eventId: 'ev-2',
      agentId: 'session-1', request: { toolName: 'bash' },
    })
    await client.respondApproval('ev-2', 'session-1', 'ev-2', 'allowed-once')
    const result = rpcCalls.find(call => call.method === 'harness.remote.call')
    expect(result).toBeDefined()
    const params = result!.params as { endpoint?: string; payload?: { args?: Record<string, unknown> } }
    expect(params.endpoint).toBe('$events/result')
    expect(params.payload?.args).toMatchObject({ clientId: 'client-9', eventId: 'ev-2' })
  })

  it('surfaces the forwarded session lifecycle so the list can update', () => {
    // Android's client-core routes `emit` frames (session added/status/activity).
    // The phone must not silently drop them, or a turn that starts on the desktop
    // looks frozen here.
    const frames: ClientFrame[] = []
    const client = clientWithEvents(frames, async () => ({}))
    pushEventsFrame(client, { type: 'emit', event: 'api-session/status', args: ['session-1', true] })
    expect(frames).not.toHaveLength(0)
    expect(frames[0]!.payload).toMatchObject({ type: 'session/status', sessionId: 'session-1', running: true })
  })

  it('turns a newly added session into a row the workspace can show', () => {
    // A session created on the desktop only announces itself through this frame.
    // Dropping it is why the phone showed no name and never placed it in a workspace.
    const frames: ClientFrame[] = []
    const client = clientWithEvents(frames, async () => ({}))
    pushEventsFrame(client, {
      type: 'emit',
      event: 'api-session/added',
      // The incremental payload carries only an id and the projected title —
      // no updatedAt/running/blank, which is exactly what the strict parser rejected.
      args: [{ sessionId: 'session-new', projections: { values: { title: '考勤导出修复' } } }],
    })
    expect(frames).toHaveLength(1)
    const payload = frames[0]!.payload as { type: string; session: { sessionId: string; title: string }; known: boolean }
    expect(payload.type).toBe('session/add')
    expect(payload.session.sessionId).toBe('session-new')
    expect(payload.session.title).toBe('考勤导出修复')
    expect(payload.known).toBe(false)
  })

  it('turns a renamed session into an update for the same row', () => {
    const frames: ClientFrame[] = []
    const client = clientWithEvents(frames, async () => ({}))
    pushEventsFrame(client, { type: 'emit', event: 'api-session/added', args: [{ sessionId: 's-1' }] })
    pushEventsFrame(client, {
      type: 'emit', event: 'api-session/updated',
      args: [{ sessionId: 's-1', title: '课服出勤迁移' }],
    })
    expect(frames).toHaveLength(2)
    expect((frames[1]!.payload as { type: string }).type).toBe('session/add')
    expect((frames[1]!.payload as { session: { title: string } }).session.title).toBe('课服出勤迁移')
  })

  it('drops a removed session from the list', () => {
    const frames: ClientFrame[] = []
    const client = clientWithEvents(frames, async () => ({}))
    pushEventsFrame(client, { type: 'emit', event: 'api-session/removed', args: ['s-1'] })
    expect(frames).toHaveLength(1)
    expect(frames[0]!.payload).toMatchObject({ type: 'session/remove', sessionId: 's-1' })
  })

  it('treats a nameless incremental session as new rather than showing its id', () => {
    // The frame omits `blank`; treating it as false made the row read the raw
    // sessionId instead of "新会话", which is what "新建的会话不显示名称" looked like.
    const frames: ClientFrame[] = []
    const client = clientWithEvents(frames, async () => ({}))
    pushEventsFrame(client, { type: 'emit', event: 'api-session/added', args: [{ sessionId: 's-2' }] })
    const payload = frames[0]!.payload as { session: { blank: boolean; title: string } }
    expect(payload.session.blank).toBe(true)
    expect(payload.session.title).toBe('')
  })
})

describe('$events recovery', () => {
  it('reopens the event stream after it closes, so later approvals still arrive', async () => {
    // The `$events` stream carries every approval. When only it drops, the link
    // itself is healthy so nothing reconnects — before this, the phone silently
    // stopped receiving approvals for the rest of the connection.
    let openCount = 0
    let closedHandler: ((error: unknown) => void) | undefined
    const frames: ClientFrame[] = []
    const client = new HarnessAlphaClient(
      { rpc: async () => ({}) },
      3,
      (frame) => { frames.push(frame) },
      ['harness.remote.v1'],
    ) as unknown as Client & { gateway?: unknown }
    // Replace the gateway so `open` can be counted and its close simulated.
    ;(client as unknown as { gateway: unknown }).gateway = {
      open: async (_endpoint: string, _payload: unknown, handler: { onClosed: (e: unknown) => void }) => {
        openCount += 1
        closedHandler = handler.onClosed
        return { close: () => {}, isClosed: () => false }
      },
    }

    await client.start()
    expect(openCount).toBe(1)

    // Simulate the Host closing just this stream.
    closedHandler?.(undefined)
    await new Promise(resolve => setTimeout(resolve, 1_200))

    expect(openCount).toBe(2)
  })
})
