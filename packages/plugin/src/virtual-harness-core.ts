import type { TypertRpcResult } from './typert-gateway-contract.js'

export type JsonRecord = Record<string, unknown>

/** In-memory native environment; its ID never grants Host filesystem authority. */
export function virtualWorkspaceEnvironment(workspace: {
  workspaceId: string
  path: string
  createdAt: string
  updatedAt: string
}) {
  return {
    environmentId: `${workspace.workspaceId}:environment`,
    resources: [{ kind: 'dir' as const, path: workspace.path }],
    createdAt: workspace.createdAt,
    updatedAt: workspace.updatedAt,
  }
}

export function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function record(value: unknown): JsonRecord {
  return isRecord(value) ? value : {}
}

export function array(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

export function string(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

export function integer(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) ? value : undefined
}

export function optionalInteger(value: unknown, invalidMessage = 'The History cursor is invalid.'): number | undefined {
  if (value === undefined) return undefined
  const parsed = integer(value)
  if (parsed === undefined) throw new Error(invalidMessage)
  return parsed
}

export function optionalPositiveInteger(value: unknown, invalidMessage = 'The History page size is invalid.'): number | undefined {
  const parsed = optionalInteger(value, invalidMessage)
  if (parsed !== undefined && parsed <= 0) throw new Error(invalidMessage)
  return parsed
}

export function requiredString(value: unknown, field: string, prefix = ''): string {
  if (typeof value !== 'string' || value.length === 0) throw new Error(`The ${prefix}${field} is required.`)
  return value
}

export function carrierArgs(payload: unknown): JsonRecord {
  return record(record(payload).args)
}

export function requestArg(args: JsonRecord): JsonRecord {
  return record(args.request ?? args._request ?? args)
}

export function success<T>(value: T): { ok: true; value: T } {
  return { ok: true, value }
}

export function failure(
  code: string,
  message: string,
  details: JsonRecord = {},
): { ok: false; error: { code: string; message: string; details: JsonRecord } } {
  return { ok: false, error: { code, message, details } }
}

export function business(value: unknown, defaultErrorMessage = 'The virtual Harness request failed.'): TypertRpcResult {
  if (isRecord(value) && value.ok === false) {
    const err = record(value.error)
    return {
      ok: false,
      error: {
        code: string(err.code) ?? 'internal',
        message: string(err.message) ?? defaultErrorMessage,
        details: isRecord(err.details) ? err.details : {},
      },
    }
  }
  if (isRecord(value) && value.ok === true) {
    return value.value === undefined ? { ok: true } : { ok: true, value: value.value }
  }
  return value === undefined ? { ok: true } : { ok: true, value }
}

export function fail(code: string, message: string, details: JsonRecord = {}): TypertRpcResult {
  return { ok: false, error: { code, message, details } }
}

/**
 * Abortable single-consumer async stream queue shared by ACP and CodeX virtual
 * Harness carriers. Must remain browser-safe (no `node:*` imports).
 */
export class AsyncValueQueue implements AsyncIterable<unknown> {
  private readonly values: unknown[] = []
  private readonly waiters: Array<(result: IteratorResult<unknown>) => void> = []
  private closed = false
  private readonly onAbort: () => void

  constructor(private readonly signal: AbortSignal) {
    this.onAbort = () => this.close()
    signal.addEventListener('abort', this.onAbort, { once: true })
    if (signal.aborted) this.close()
  }

  push(value: unknown): void {
    if (this.closed) return
    const waiter = this.waiters.shift()
    if (waiter === undefined) this.values.push(value)
    else waiter({ done: false, value })
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.signal.removeEventListener('abort', this.onAbort)
    for (const waiter of this.waiters.splice(0)) waiter({ done: true, value: undefined })
  }

  iterate(dispose: () => void): AsyncIterable<unknown> {
    const queue = this
    return {
      async *[Symbol.asyncIterator](): AsyncIterator<unknown> {
        try {
          yield* queue
        } finally {
          dispose()
          queue.close()
        }
      },
    }
  }

  async *[Symbol.asyncIterator](): AsyncIterator<unknown> {
    while (true) {
      if (this.values.length > 0) {
        yield this.values.shift()
        continue
      }
      if (this.closed) return
      const next = await new Promise<IteratorResult<unknown>>(resolve => this.waiters.push(resolve))
      if (next.done) return
      yield next.value
    }
  }
}

export function emptyVirtualJobStream(endpoint: 'job/list' | 'job/follow', signal: AbortSignal): AsyncIterable<unknown> {
  const queue = new AsyncValueQueue(signal)
  if (endpoint === 'job/list') queue.push({ type: 'rows', jobs: [] })
  return queue.iterate(() => queue.close())
}

export function emitVirtualRemoteEvent(
  eventStreams: ReadonlyMap<string, AsyncValueQueue> | Iterable<AsyncValueQueue>,
  event: string,
  args: unknown[],
): void {
  const queues = eventStreams instanceof Map ? eventStreams.values() : eventStreams
  for (const queue of queues) queue.push({ type: 'emit', event, args })
}

export function emitVirtualApproval(
  eventStreams: ReadonlyMap<string, AsyncValueQueue> | Iterable<AsyncValueQueue>,
  input: { eventId: string; agentId: string; request: JsonRecord },
): void {
  const queues = eventStreams instanceof Map ? eventStreams.values() : eventStreams
  for (const queue of queues) {
    queue.push({
      type: 'waterfall',
      event: 'approval/request',
      eventId: input.eventId,
      agentId: input.agentId,
      request: input.request,
    })
  }
}

export function openVirtualControlStream(
  controlStreams: Set<AsyncValueQueue>,
  baselineValue: JsonRecord,
  signal: AbortSignal,
): AsyncIterable<unknown> {
  const queue = new AsyncValueQueue(signal)
  controlStreams.add(queue)
  queue.push({ type: 'baseline', value: baselineValue })
  return queue.iterate(() => controlStreams.delete(queue))
}
