import { describe, expect, it, vi } from 'vitest'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import { legacyDesktopTarget } from '../src/harness-carrier-compat.js'
import { workspaceFrames, workspaceResult } from '../src/workspace-carrier-compat.js'

const workspace = {
  workspaceId: 'host-workspace', path: '/workspace/repo', title: 'Repo', sessionIds: ['host-session'],
  createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-02T00:00:00.000Z',
}
const environment = {
  environmentId: 'host-workspace:environment', resources: [{ kind: 'dir', path: workspace.path }],
  createdAt: workspace.createdAt, updatedAt: workspace.updatedAt,
}
const projected = { ...workspace, defaultEnvironmentId: environment.environmentId }
const baseline = { items: [workspace], archivedSessionIds: ['archived'], pinnedSessionIds: ['pinned'] }

async function collect(source: AsyncIterable<unknown>) {
  const frames = []
  for await (const frame of source) frames.push(frame)
  return frames
}

describe('legacy workspace carrier compatibility', () => {
  it('projects the native Host baseline and lifecycle without losing membership or stream cleanup', async () => {
    const closed = vi.fn()
    const order = { type: 'order', workspaceIds: [workspace.workspaceId] }
    const source = (async function* () {
      try {
        yield { type: 'baseline', value: baseline }
        yield { type: 'upsert', workspace }
        yield order
        yield { type: 'remove', workspaceId: workspace.workspaceId }
        yield { type: 'replace', value: { ...baseline, items: [] } }
      } finally { closed() }
    })()
    expect(await collect(workspaceFrames(source))).toEqual([
      { type: 'baseline', value: { ...baseline, items: [projected], environments: [environment] } },
      { type: 'environment', environment },
      { type: 'upsert', workspace: projected },
      order,
      { type: 'remove', workspaceId: workspace.workspaceId },
      { type: 'environmentRemoved', environmentId: environment.environmentId },
      { type: 'replace', value: { ...baseline, items: [], environments: [] } },
    ])
    expect(closed).toHaveBeenCalledOnce()
  })

  it('preserves environment-aware responses and rejects malformed legacy records', async () => {
    const native = { ...baseline, items: [{ ...workspace, defaultEnvironmentId: 'native-id' }], environments: [{ ...environment, environmentId: 'native-id' }] }
    expect(workspaceResult('workspace/list', native)).toBe(native)
    const unrelated = { workspace }
    expect(workspaceResult('session/create', unrelated)).toBe(unrelated)
    await runScenarios([
      { name: 'missing path', item: { ...workspace, path: undefined } },
      { name: 'invalid membership', item: { ...workspace, sessionIds: null } },
    ].map(({ name, item }) => ({ name, run: () => {
      expect(() => workspaceResult('workspace/list', { ...baseline, items: [item] })).toThrow()
    } })))
    const failure = new Error('Host unavailable')
    await expect(collect(workspaceFrames((async function* () { yield { type: 'baseline', value: baseline }; throw failure })())))
      .rejects.toBe(failure)
  })

  it('adapts invoke, dispatch and follow once while preserving failed mutations', async () => {
    const error = { ok: false as const, error: { code: 'denied', message: 'Denied', details: {} } }
    const invoke = vi.fn(async () => ({ workspace }))
    const dispatch = vi.fn(async (endpoint: string) => endpoint === 'workspace/delete' ? error : { ok: true as const, value: { workspace } })
    const closed = vi.fn()
    const open = vi.fn(async () => (async function* () {
      try { yield { type: 'baseline', value: baseline } } finally { closed() }
    })())
    const target = legacyDesktopTarget({ invoke, dispatch, open })
    const signal = new AbortController().signal
    expect(await target.invoke({ namespace: 'workspace', method: 'create', args: {}, signal })).toEqual({ workspace: projected })
    expect(await target.dispatch('workspace/rename', {}, signal)).toEqual({ ok: true, value: { workspace: projected } })
    expect(await target.dispatch('workspace/delete', {}, signal)).toBe(error)
    const frames = await target.open('workspace/follow', {}, signal)
    const iterator = frames[Symbol.asyncIterator]()
    expect((await iterator.next()).value).toMatchObject({ value: { environments: [environment] } })
    await iterator.return?.()
    expect(closed).toHaveBeenCalledOnce()
    expect(invoke).toHaveBeenCalledTimes(1)
    expect(dispatch).toHaveBeenCalledTimes(2)
    expect(open).toHaveBeenCalledTimes(1)
  })
})
