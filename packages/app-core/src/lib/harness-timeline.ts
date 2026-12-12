// The experimental Timeline wire view is unversioned. Do not infer its
// format from the Host release or the private projection stateVersion.
type Row = Record<string, unknown>
const row = (v: unknown): v is Row => typeof v === 'object' && v !== null && !Array.isArray(v)
const text = (v: unknown, max = 4000) => typeof v === 'string' && v.length <= max ? v.trim() : ''
const id = (v: unknown) => text(v, 80)
const list = (v: unknown, max: number): unknown[] | undefined => Array.isArray(v) && v.length <= max ? v : undefined
const time = (v: unknown): v is number => typeof v === 'number' && v >= 0 && v <= 8640000000000000
const positive = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n > 0
const statuses = ['done', 'active', 'blocked', 'paused', 'pending'] as const
type Status = typeof statuses[number]
const statusOf = (v: unknown) => statuses.find(s => s === v)

export interface Measure {
  status: Status
  done: number
  active: number
  blocked: number
  pending: number
}

export interface TimelineTask {
  id: string
  parent: string | null
  title: string
  description: string
  note: string
  details: string
  priority: string
  steps?: [number, number]
  history?: unknown[]
  weight?: number
  status?: Status
  measure?: Measure
  children: TimelineTask[]
  depth: number
}

interface Tree {
  id: string
  title: string
  description: string
  tasks?: unknown[]
}

export interface TimelineView {
  trees: Tree[]
  active?: Tree
  reports?: unknown[]
  annotations?: unknown[]
  error: boolean
}

export function readTimeline(value: unknown): TimelineView | undefined {
  if (!row(value) || 'version' in value || 'viewVersion' in value) return
  const reports = list(value.reports, 50400)
  const trees: (Tree & { updatedAt: number })[] = []
  const ids = new Set<string>()
  for (const item of list(value.trees, 100) ?? []) {
    if (!row(item) || !id(item.id) || !text(item.title, 120) || ids.has(id(item.id))) {
      trees.length = 0
      break
    }
    ids.add(id(item.id))
    const tasks = list(item.tasks, 1000)
    let updatedAt = Math.max(time(item.createdAt) ? item.createdAt : 0, time(item.lastTaskUpdate) ? item.lastTaskUpdate : 0)
    // Priority edits can advance a task's timestamp without changing lastTaskUpdate.
    for (const task of tasks ?? []) {
      if (row(task) && time(task.updatedAt)) updatedAt = Math.max(updatedAt, task.updatedAt)
    }
    trees.push({ id: id(item.id), title: text(item.title, 120), description: text(item.description), tasks, updatedAt })
  }
  const error = !!text(value.error)
  if (!trees.length && !reports?.length && !error) return
  trees.sort((a, b) => b.updatedAt - a.updatedAt)
  return {
    trees, active: trees.find(t => t.id === value.activeTreeId) ?? trees[0],
    reports, annotations: list(value.annotations ?? [], 512), error,
  }
}

function leaf(status: Status, steps: [number, number]): Measure {
  const done = status === 'done' ? 1 : steps[0] / steps[1]
  return {
    done, status, active: status === 'active' ? 1 - done : 0,
    blocked: status === 'blocked' ? 1 - done : 0,
    pending: status === 'paused' || status === 'pending' ? 1 - done : 0,
  }
}

// Match upstream measureAll. A bad weight or unknown state invalidates the
// aggregate. Never silently redistribute the missing sibling's work.
function group(children: TimelineTask[]): Measure | undefined {
  if (!children.length || children.some(t => !t.measure || !t.weight)) return
  const max = Math.max(...children.map(t => t.weight!))
  const total = children.reduce((sum, t) => sum + t.weight! / max, 0)
  const status = statuses.slice(1).find(s => children.some(t => t.measure?.status === s)) ?? 'done'
  const result: Measure = { status, done: 0, active: 0, pending: 0, blocked: 0 }
  for (const child of children) {
    const weight = child.weight! / max / total
    for (const key of ['done', 'active', 'pending', 'blocked'] as const) result[key] += child.measure![key] * weight
  }
  result.done = status === 'done' ? 1 : Math.min(0.9999, result.done)
  const rest = result.active + result.pending + result.blocked
  if (rest > 0) {
    for (const key of ['active', 'pending', 'blocked'] as const) result[key] = result[key] / rest * (1 - result.done)
  } else if (status !== 'done') {
    result[status === 'paused' ? 'pending' : status] = 1 - result.done
  }
  return result
}

export function readTree(tree?: Tree) {
  if (!tree?.tasks) return
  const tasks = new Map<string, TimelineTask>()
  const ids = new Set<string>()
  for (const raw of tree.tasks) {
    if (!row(raw) || !id(raw.id) || ids.has(id(raw.id))) return
    ids.add(id(raw.id))
    if (raw.status === 'retired') continue
    const parent = raw.parent === null ? null : id(raw.parent)
    if (parent === '' || !text(raw.title, 120)) return
    const done = list(raw.done, 2)
    const steps: [number, number] | undefined = done && positive(done[1]) && typeof done[0] === 'number'
      && done[0] >= 0 && done[0] <= done[1] ? [done[0], done[1]] : undefined
    tasks.set(id(raw.id), {
      id: id(raw.id), parent, title: text(raw.title, 120), status: statusOf(raw.status),
      description: text(raw.description), note: text(raw.note), details: text(raw.details),
      priority: /^P[0-3]$/.test(text(raw.priority, 2)) ? text(raw.priority, 2) : '',
      history: list(raw.history ?? [], 4096), children: [], depth: 0, steps,
      weight: positive(raw.timeShare) ? raw.timeShare : undefined,
    })
  }
  const roots: TimelineTask[] = []
  for (const task of tasks.values()) {
    if (task.parent === null) roots.push(task)
    else {
      const parent = tasks.get(task.parent)
      if (!parent) return
      parent.children.push(task)
    }
  }
  // Breadth first, then bottom up. Unreachable nodes imply a cycle.
  const order = [...roots]
  for (const task of order) {
    for (const child of task.children) {
      child.depth = task.depth + 1
      child.priority ||= task.priority
      order.push(child)
    }
  }
  if (order.length !== tasks.size) return
  for (const task of order.reverse()) {
    if (!task.status) continue
    if (task.children.length) {
      task.measure = group(task.children)
      task.steps = undefined
      task.status = task.measure?.status
    } else if (task.steps) task.measure = leaf(task.status, task.steps)
  }
  return { roots, tasks, measure: group(roots), blocked: order.some(t => t.status === 'blocked') }
}

export function visibleTasks(roots: TimelineTask[], collapsed: ReadonlySet<string>) {
  const visible: TimelineTask[] = []
  const stack = roots.slice().reverse()
  while (stack.length) {
    const task = stack.pop()!
    visible.push(task)
    if (!collapsed.has(task.id)) stack.push(...task.children.slice().reverse())
  }
  return visible
}

export function percent(done: number) {
  return String(Number(Math.min(done < 1 ? 99.99 : 100, done * 100).toFixed(2))) + '%'
}

function lines(value: unknown) {
  const items = list(value, 5)
  if (!items || items.some(item => !text(item, 600))) return
  return items.map(item => text(item, 600))
}

export function readReports(input: unknown[]) {
  const ids = new Set<string>()
  const result = []
  for (const raw of input) {
    if (!row(raw) || !id(raw.id) || ids.has(id(raw.id)) || !time(raw.start) || !time(raw.end)
      || raw.end < raw.start || typeof raw.level !== 'number' || !Number.isInteger(raw.level)
      || raw.level < 0 || raw.level > 4 || !row(raw.summary)) continue
    const progress = lines(raw.summary.progress)
    if (!progress?.length) continue
    ids.add(id(raw.id))
    result.push({
      id: id(raw.id), start: raw.start, end: raw.end, level: raw.level, progress,
      uncertainties: lines(raw.summary.uncertainties), userActions: lines(raw.summary.userActions),
    })
  }
  return result.sort((a, b) => b.end - a.end || b.level - a.level)
}

export function readHistory(history: unknown[]) {
  return history.flatMap(item => {
    if (!row(item) || !time(item.at) || !text(item.title, 120)) return []
    const progress = typeof item.progress === 'number' && item.progress >= 0 && item.progress <= 1
      ? percent(item.progress) : undefined
    return [{ at: item.at, title: text(item.title), note: text(item.note), details: text(item.details), progress, status: statusOf(item.status) }]
  }).reverse()
}

export type TimelineTarget = { kind: 'tree'; tree: string } | { kind: 'task'; tree: string; task: string }
  | { kind: 'report'; report: string }

export function readDiscussion(items: unknown[], target: TimelineTarget) {
  return items.flatMap(item => {
    if (!row(item) || !row(item.target) || !time(item.createdAt) || !text(item.text)) return []
    const ref = item.target
    if (ref.kind !== target.kind || (target.kind === 'report' ? ref.report !== target.report
      : ref.tree !== target.tree || (target.kind === 'task' && ref.task !== target.task))) return []
    return [{ at: item.createdAt, text: text(item.text), reply: row(item.reply) ? text(item.reply.text) : '' }]
  }).sort((a, b) => b.at - a.at)
}
