import { describe, expect, it } from 'vitest'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import { percent, readDiscussion, readHistory, readReports, readTimeline, readTree, visibleTasks } from '../src/lib/harness-timeline'

const task = (id: string, extra: Record<string, unknown> = {}) => ({
  id, title: id, parent: null, done: [0, 1], status: 'pending', timeShare: 1, ...extra,
})
const tree = (tasks: unknown[]) => ({ id: 'plan', title: 'Plan', description: '', tasks })
const report = {
  id: 'r', start: 1, end: 2, level: 0,
  summary: { progress: ['p'], uncertainties: [], userActions: [] },
}

describe('experimental Timeline wire compatibility', () => {
  it('measures weighted nested work independent of order and inherits priority', () => {
    const plan = readTree(tree([
      task('first', { status: 'active', parent: 'group', done: [1, 2] }),
      task('finished', { status: 'done', timeShare: 3 }),
      task('group', { priority: 'P1' }),
      task('second', { status: 'blocked', parent: 'group', priority: 'P0' }),
      task('removed', { status: 'retired', timeShare: 100 }),
    ]))!
    expect(plan.measure).toEqual({ status: 'active', done: 0.8125, active: 0.0625, blocked: 0.125, pending: 0 })
    expect(plan.blocked).toBe(true)
    expect(plan.tasks.get('first')?.priority).toBe('P1')
    expect(plan.tasks.get('second')?.priority).toBe('P0')
    expect(visibleTasks(plan.roots, new Set(['group'])).map(t => t.id)).toEqual(['finished', 'group'])
    expect(percent(readTree(tree([task('incomplete', { status: 'paused', done: [1, 1] })]))!.measure!.done)).toBe('99.99%')
  })

  it('never computes a plausible total from only the surviving subset', async () => {
    await runScenarios([
      { status: 'future' }, { timeShare: NaN }, { timeShare: 0 }, { done: [0, 0] }, { done: [3, 2] },
    ].map(extra => ({ name: JSON.stringify(extra), run() {
      const plan = readTree(tree([task('ok', { status: 'done' }), task('other', extra)]))
      expect(plan?.tasks.size).toBe(2)
      expect(plan?.measure).toBeUndefined()
    } })))
  })

  it('isolates broken or oversized task graphs from reports', async () => {
    await runScenarios([
      [task('a'), task('a')], [task('a', { parent: 'b' }), task('b', { parent: 'a' })],
      [task('a', { parent: 'missing' })], [null], Array.from({ length: 1001 }, (_, i) => task(String(i))),
    ].map((items, i) => ({ name: 'graph ' + i, run() {
      const view = readTimeline({ activeTreeId: 'plan', trees: [tree(items)], reports: [report], extra: true })
      expect(readTree(view?.active)).toBeUndefined()
      expect(readReports(view!.reports!)).toHaveLength(1)
    } })))
  })

  it('rejects unknown versions, isolates incompatible optional data and scopes notes to tree and task', () => {
    const view = { activeTreeId: 'plan', trees: [tree([task('a')])], reports: [report] }
    expect(readTimeline({ ...view, version: 2 })).toBeUndefined()
    expect(readTimeline({ ...view, trees: [], reports: [] })).toBeUndefined()
    expect(readTree(readTimeline({ ...view, reports: 'changed' })?.active)?.measure?.done).toBe(0)
    expect(readReports([report, { ...report, id: 'bad', start: 3 }, { ...report, id: 'new', end: 4 }])
      .map(r => r.id)).toEqual(['new', 'r'])
    expect(readHistory([{ at: 1, title: 'a', progress: 0.5 }, null])).toMatchObject([{ progress: '50%' }])
    const target = { kind: 'task', tree: 't', task: 'a' } as const
    const note = { target, createdAt: 10, text: 'q', reply: { text: 'a' } }
    expect(readDiscussion([note, { ...note, target: { ...target, tree: 'other' } }], target))
      .toEqual([{ at: 10, text: 'q', reply: 'a' }])
  })
})
