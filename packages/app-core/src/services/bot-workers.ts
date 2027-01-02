import { objects, text, type BotObject } from './bot-catalog'

export interface Worker extends BotObject {
  id: string
  botId: string
  revision: number
  status: string
}

export type WorkerOwner = { botId: string; roomId?: never } | { roomId: string; botId?: never }

export function workerRows(owner: WorkerOwner, value: unknown, members?: readonly string[]): Worker[] {
  return objects(value).filter((row): row is Worker =>
    !!text(row.id) && !!text(row.botId) && !!text(row.status) && Number.isSafeInteger(row.revision)
    && (owner.roomId ? row.roomId === owner.roomId && !!members?.includes(text(row.botId))
      : row.roomId == null && row.botId === owner.botId))
}

export function workerTarget(row: Worker): BotObject {
  return { botId: row.botId, workerId: row.id, ...(row.roomId ? { roomId: row.roomId } : {}) }
}

export function workerOrder(row: Worker | undefined, botId: string, input: string) {
  const requestId = 'worker-' + Date.now() + '-' + Math.random().toString(36).slice(2)
  return row
    ? { endpoint: 'worker-send' as const, payload: { ...workerTarget(row), revision: row.revision, message: input.trim(), requestId } }
    : { endpoint: 'worker-start' as const, payload: { botId, goal: input.trim(), requestId } }
}

export interface WorkerHistoryPage {
  rows: Worker[]
  cursor: Worker | undefined
}

// A fresh roster keeps its own hasOlder marker even after multiple history pages.
export function appendWorkerPage(visible: Worker[], page: Worker[]): WorkerHistoryPage {
  const byId = new Map(visible.map(row => [row.id, row]))
  for (const row of page) if (!byId.has(row.id)) byId.set(row.id, row)
  return { rows: [...byId.values()], cursor: page.find(row => row.hasOlder === true) }
}
