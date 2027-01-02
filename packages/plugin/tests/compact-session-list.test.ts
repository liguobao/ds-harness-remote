import { createRpcRequest, REMOTE_SESSION_LIST_COMPACT_CAPABILITY } from '@ds-harness-remote/protocol'
import { expect, it, vi } from 'vitest'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import { HarnessRemoteBridge } from '../src/harness-remote-bridge.js'
import { RpcRouter } from '../src/rpc-router.js'
import { compactSessionList, compactSessionListRow, HostSessionListCache } from '../src/session-list-cache.js'
import type { LocalTypertGateway } from '../src/typert-gateway-contract.js'

const payload = { args: { _request: {} } }
const list = { endpoint: 'session/list', payload }
const compact = { ...list, compactSessionList: true }

function setup(items: unknown[], readArchivedSessionIds = (): string[] => [], cached = true) {
  let mode = 'Relay'
  const dispatch = vi.fn(async () => ({ ok: true as const, value: { items, next: 'cursor' } }))
  const gateway: LocalTypertGateway = {
    supportsCarrier: true, dispatch, invoke: vi.fn(), open: vi.fn(), failure: vi.fn(),
  }
  const cache = cached ? new HostSessionListCache(gateway, { readArchivedSessionIds }) : undefined
  const bridge = new HarnessRemoteBridge(
    gateway, vi.fn(), undefined, '0.2.2', undefined, undefined, undefined, undefined, undefined, undefined,
    undefined, cache, undefined, { mode: () => mode }, readArchivedSessionIds,
  )
  const router = new RpcRouter({
    harnessRemote: bridge,
    // A stale generic Host advertisement must not leak to another transport.
    capabilities: () => ['harness.remote.v3', REMOTE_SESSION_LIST_COMPACT_CAPABILITY],
  })
  async function advertised() {
    const reply = await router.handle(createRpcRequest('harness.transport.describe', {}))
    const { result } = reply.payload as { result: { capabilities: string[] } }
    return result.capabilities.includes(REMOTE_SESSION_LIST_COMPACT_CAPABILITY)
  }
  return { bridge, dispatch, advertised, changeMode: (next: string) => { mode = next } }
}

it('negotiates only on Relay and keeps full and compact consumers of one scan isolated across upgrades', async () => {
  const items = [{ sessionId: 'root', title: 'Root', projections: { values: { tokenUsage: { total: 42 } } } }]
  const { bridge, dispatch, advertised, changeMode } = setup(items)
  try {
    expect(await advertised()).toBe(true)
    const [small, full] = await Promise.all([bridge.call(compact), bridge.call(list)])
    expect(small).toEqual({ ok: true, value: { next: 'cursor', items: [
      { ...items[0], projections: { values: { title: 'Root' } } },
    ] } })
    expect(full).toEqual({ ok: true, value: { items, next: 'cursor' } })
    await runScenarios(['LAN', 'P2P', 'TURN'].map(mode => ({
      name: mode, run: async () => {
        changeMode(mode)
        expect(await advertised()).toBe(false)
        expect(await bridge.call(compact)).toEqual(full)
      },
    })))
    expect(dispatch).toHaveBeenCalledTimes(1)
    expect(dispatch).toHaveBeenCalledWith('session/list', payload, expect.any(AbortSignal))
  } finally {
    await bridge.closeAll()
  }
})

it('checks the transport after a pending scan and applies the same projection without a cache', async () => {
  const items = [{ sessionId: 's', title: 'Alias', projections: { values: { sessionStats: { count: 1 } } } }]
  await runScenarios([true, false].map(cached => ({
    name: cached ? 'cached' : 'uncached', run: async () => {
      const { bridge, dispatch, changeMode } = setup(items, undefined, cached)
      try {
        dispatch.mockImplementationOnce(async () => {
          changeMode('LAN')
          return { ok: true as const, value: { items, next: 'cursor' } }
        })
        expect(await bridge.call(compact)).toEqual({ ok: true, value: { items, next: 'cursor' } })
        changeMode('Relay')
        expect(await bridge.call(compact)).toEqual({ ok: true, value: { items: [
          { ...items[0], projections: { values: { title: 'Alias' } } },
        ], next: 'cursor' } })
      } finally {
        await bridge.closeAll()
      }
    },
  })))
})

it('rejects unsupported endpoints, payloads and flags before dispatch', async () => {
  const { bridge, dispatch } = setup([])
  try {
    await expect(bridge.call({ ...compact, endpoint: 'session/search' })).rejects.toMatchObject({ code: 'INVALID_MESSAGE' })
    await expect(bridge.call({ ...compact, payload: { args: { cursor: 'next' } } })).rejects.toMatchObject({ code: 'INVALID_MESSAGE' })
    await expect(bridge.call({ ...compact, compactSessionList: 'yes' })).rejects.toThrow()
    expect(dispatch).not.toHaveBeenCalled()
  } finally {
    await bridge.closeAll()
  }
})

it('applies the current archive registry and descendant policy before projecting any titles or search data', async () => {
  const detail = { title: 'Archived', turnOutline: [{ prompt: 'hidden' }] }
  const archived = { sessionId: 'a', title: 'Archived', projections: { values: detail } }
  const child = { ...archived, sessionId: 'b', origin: 'subagent', parentSessionId: 'a' }
  const fork = { ...child, sessionId: 'c', origin: 'fork' }
  let ids = ['a']
  const { bridge, dispatch } = setup([archived, child, fork], () => ids)
  try {
    const titleOnly = { values: { title: 'Archived' } }
    expect(await bridge.call({ ...compact, archivedFilter: 'active' })).toMatchObject({ value: { items: [fork] } })
    expect(await bridge.call({ ...compact, archivedFilter: 'archived' })).toMatchObject({ value: { items: [
      { ...archived, projections: titleOnly },
    ] } })
    expect(await bridge.call(compact)).toMatchObject({ value: { items: [
      { ...archived, projections: titleOnly }, { ...child, projections: titleOnly }, fork,
    ] } })
    ids = []
    expect(await bridge.call(compact)).toMatchObject({ value: { items: [archived, child, fork] } })
    expect(dispatch).toHaveBeenCalledTimes(1)
  } finally {
    await bridge.closeAll()
  }
})

it('projects the final wire row before size accounting even when title fallback increases its size', async () => {
  const title = '会话'.repeat(85) + 'ab'
  const items = [
    { sessionId: 'grows', title, projections: { values: {} } },
    { sessionId: 'shrinks', title, projections: { values: { sessionStats: 'x'.repeat(2048) } } },
  ]
  const { bridge } = setup(items)
  try {
    const projected = items.map(compactSessionListRow)
    const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value))
    expect(bytes(projected[0])).toBeGreaterThan(bytes(items[0]))
    expect(bytes(projected[1])).toBeLessThan(bytes(items[1]))
    expect(await bridge.call(compact)).toEqual({ ok: true, value: { next: 'cursor', items: projected } })
    expect(await bridge.call(list)).toEqual({ ok: true, value: { next: 'cursor', items } })
  } finally {
    await bridge.closeAll()
  }
})

it('retains ordered search, models, queues, child links and cold markers in a large directory', async () => {
  const values = {
    turnOutline: [{ prompt: '  same\n', response: 'first' }, { prompt: '  same\n', response: 'second' }, { legacy: true }],
    modelSelection: { lastUsed: { id: 'm', effort: 'low' }, next: { id: 'm', effort: 'high' } },
    inbox: { 'next-turn': [{ text: 'queued' }] }, subagentCatalog: ['1'], agentTeam: { members: ['1'] },
    sessionListMetadata: { title: 'Fallback', blank: false },
  }
  const rows = Array.from({ length: 1_900 }, (_, i) => ({
    sessionId: String(i), cwd: 'workspace', updatedAt: i, origin: i ? 'subagent' : 'local', parentSessionId: i ? '0' : null,
    projections: { kind: 'sequenced', asOfSeq: i, values: { ...values, tokenUsage: 'x'.repeat(2048) } },
  }))
  const cold = { sessionId: 'cold', title: 'Offline' }
  const { bridge } = setup([...rows, cold])
  try {
    const full = await bridge.call(list)
    const result = await bridge.call(compact)
    expect(result).toEqual({ ok: true, value: { next: 'cursor', items: [
      ...rows.map(row => ({ ...row, projections: { ...row.projections, values: { ...values, title: 'Fallback' } } })), cold,
    ] } })
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThan(Buffer.byteLength(JSON.stringify(full)) / 3)
  } finally {
    await bridge.closeAll()
  }
})

it('keeps legacy and child titles without forwarding their detail objects or promoting handoff text', async () => {
  const containers = ['summary', 'metadata', 'session', 'data', 'view', 'descriptor']
  const hints = [
    ...containers.map(key => ({ [key]: { label: key, details: 'not a list field' } })),
    { subagent: { name: 'child' } },
    { summary: 'handoff preview' },
    { displayTitle: 'legacy' },
    { descriptor: { label: 'nested' }, sessionTitle: 'direct' },
  ]
  const rows = hints.map((values, index) => ({ sessionId: String(index), projections: { values } }))
  const { bridge } = setup(rows)
  try {
    const expected = [
      ...containers.map(title => ({ title })),
      { title: 'child', subagent: { name: 'child' } },
      { summary: 'handoff preview' },
      { title: 'legacy' },
      { title: 'direct' },
    ]
    expect(await bridge.call(compact)).toEqual({ ok: true, value: {
      next: 'cursor', items: expected.map((values, i) => ({ sessionId: String(i), projections: { values } })),
    } })
    expect(await bridge.call(list)).toEqual({ ok: true, value: { next: 'cursor', items: rows } })
  } finally {
    await bridge.closeAll()
  }
})

it('supports alternate envelopes, leaves errors intact and preserves an existing projection title', () => {
  const row = { title: 'Alias', projections: { values: { title: 'Canonical', contextPressure: 3 } } }
  const expected = { ...row, projections: { values: { title: 'Canonical' } } }
  expect(compactSessionList({ ok: true, value: [row] })).toEqual({ ok: true, value: [expected] })
  expect(compactSessionList({ ok: true, value: { sessions: [row] } })).toEqual({ ok: true, value: { sessions: [expected] } })
  const error = { ok: false as const, error: { code: 'FAILED', message: '', details: {} } }
  expect(compactSessionList(error)).toBe(error)
})
