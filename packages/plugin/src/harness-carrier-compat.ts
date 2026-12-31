import { z } from 'zod'
import { workspaceFrames, workspaceResult } from './workspace-carrier-compat.js'
import type { LocalTypertGateway, RemoteTypertGatewayTarget, TypertRpcResult } from './typert-gateway-contract.js'
import { carrierArgs, isRecord, record } from './virtual-harness-core.js'

// Remote only has a verified local cwd. Never drop an execution host identifier
// and accidentally operate on the same path on the local machine.
export const localLocation = z.object({ path: z.string().min(1), hostId: z.undefined().optional() }).strict()

/** A WorkspaceLocation sent by a Client; the Host verifies hostId against the Session scope. */
export const workspaceLocation = z.object({ path: z.string().min(1), hostId: z.string().min(1).optional() }).strict()

/** Split a Client WorkspaceLocation into the legacy path form and the claimed execution host. */
export function workspaceFileArgs(
  endpoint: string,
  args: Record<string, unknown>,
): { args: Record<string, unknown>; hostId?: string } {
  if (!endpoint.startsWith('workspaceFiles/') || !Object.hasOwn(args, 'location')) return { args }
  const { location, ...rest } = args
  const { path, hostId } = workspaceLocation.parse(location)
  if (Object.hasOwn(rest, 'path')) throw new Error('Ambiguous workspace file location.')
  const converted = endpoint === 'workspaceFiles/search' ? rest : { ...rest, path }
  return hostId === undefined ? { args: converted } : { args: converted, hostId }
}

export function localFileArgs(endpoint: string, args: Record<string, unknown>): Record<string, unknown> {
  if (!endpoint.startsWith('workspaceFiles/') || !Object.hasOwn(args, 'location')) return args
  const { location, ...rest } = args
  const { path } = localLocation.parse(location)
  if (Object.hasOwn(rest, 'path')) throw new Error('Ambiguous workspace file location.')
  return endpoint === 'workspaceFiles/search' ? rest : { ...rest, path }
}

// The official controller bounds the unexpanded first page at 20 hits.
const FIRST_PAGE_LIMIT = 20
const legacySearch = z.object({ args: z.object({ request: z.object({ query: z.string() }).strict() }).strict() }).strict()

export async function collectSessionSearch(gateway: LocalTypertGateway, payload: unknown, signal: AbortSignal): Promise<TypertRpcResult> {
  const { query } = legacySearch.parse(payload).args.request
  const frames = await gateway.open('session/searchStream', { args: { request: { query, archived: 'include' } } }, signal)
  const items: Array<{ sessionId: string; snippet: string }> = []
  for await (const frame of frames) {
    signal.throwIfAborted()
    if (!isRecord(frame)) break
    if (frame.type === 'done' && typeof frame.hasMore === 'boolean') {
      return { ok: true, value: { items, hasMore: frame.hasMore } }
    }
    if (frame.type !== 'matches' || !Array.isArray(frame.items) || items.length + frame.items.length > FIRST_PAGE_LIMIT) break
    for (const item of frame.items) {
      if (!isRecord(item) || typeof item.sessionId !== 'string' || typeof item.snippet !== 'string') {
        throw new Error('Invalid session search match.')
      }
      items.push({ sessionId: item.sessionId, snippet: item.snippet })
    }
  }
  throw new Error('Incomplete session search stream.')
}

async function archivedIds(target: RemoteTypertGatewayTarget, signal: AbortSignal): Promise<Set<unknown>> {
  const source = await target.open('workspace/follow', { args: {} }, signal)
  for await (const frame of source) {
    if (!isRecord(frame) || frame.type !== 'baseline') break
    const ids = record(frame.value).archivedSessionIds
    if (Array.isArray(ids)) return new Set(ids)
    break
  }
  throw new Error('Missing workspace archive state.')
}

async function* streamLegacySearch(target: RemoteTypertGatewayTarget, payload: unknown, signal: AbortSignal) {
  signal.throwIfAborted()
  const request = record(carrierArgs(payload).request)
  const result = await target.dispatch('session/search', { args: { request: { query: request.query } } }, signal)
  if (!result.ok) {
    // 0.3 Web defaults to openAt: never. Only this known opt-out maps to
    // unavailable. Authorization, cancellation and other errors stay errors.
    if (result.error.code === 'gateway/internal'
      && result.error.message.startsWith('session search failed: SessionQueryError: session search is disabled:')) {
      yield { type: 'done', available: false, complete: true, hasMore: false }
      return
    }
    throw Object.assign(new Error(result.error.message), result.error, { isDSHRemoteError: true })
  }
  const value = record(result.value)
  if (!Array.isArray(value.items)) throw new Error('Invalid session search response.')
  const archived = request.archived === 'include' || !value.items.length ? undefined : await archivedIds(target, signal)
  const seen = new Set(Array.isArray(request.seen) ? request.seen : [])
  const items = value.items.flatMap((row: unknown) => {
    const item = record(row)
    const sessionId = item.sessionId ?? item.id
    if (typeof sessionId !== 'string' || seen.has(sessionId) || (archived && archived.has(sessionId) !== (request.archived === 'only'))) return []
    const projectedTitle = item.title ?? record(record(item.projections).values).title
    const title = typeof projectedTitle === 'string' ? projectedTitle : undefined
    const snippet = typeof item.snippet === 'string' ? item.snippet : title ?? ''
    return [{ sessionId, title, snippet, field: snippet === title ? 'title' : 'prompt', highlights: [] }]
  })
  signal.throwIfAborted()
  if (items.length) yield { type: 'matches', items }
  // The unary API has no continuation cursor. Do not offer an endless next page.
  yield { type: 'done', available: true, complete: value.hasMore !== true, hasMore: false }
}

/** Adapt a newer Desktop to a legacy native or virtual carrier. */
export function legacyDesktopTarget(target: RemoteTypertGatewayTarget): RemoteTypertGatewayTarget {
  async function adapt(endpoint: string, args: Record<string, unknown>, signal: AbortSignal) {
    const converted = localFileArgs(endpoint, args)
    if (endpoint === 'workspaceFiles/search' && converted !== args) {
      // Old search always scans the entire session root. Never widen a
      // directory-scoped request just because this carrier lacks location.
      const result = await target.dispatch('session/list', { args: { _request: {} } }, signal)
      const rows = result.ok ? record(result.value).items : undefined
      const path = record(args.location).path
      if (!Array.isArray(rows) || !rows.some((row: unknown) => isRecord(row)
        && row.sessionId === args.workspaceFileScopeId && row.cwd === path)) {
        throw new Error('Legacy workspace search requires the session root.')
      }
    }
    return converted
  }
  return {
    async invoke(request) {
      if (request.namespace !== 'workspaceFiles') return workspaceResult(`${request.namespace}/${request.method}`, await target.invoke(request))
      const args = await adapt('workspaceFiles/' + request.method, request.args, request.signal ?? new AbortController().signal)
      return target.invoke({ ...request, args })
    },
    async dispatch(endpoint, payload, signal) {
      if (endpoint.startsWith('workspaceFiles/') && isRecord(payload) && isRecord(payload.args)) {
        return target.dispatch(endpoint, { ...payload, args: await adapt(endpoint, payload.args, signal) }, signal)
      }
      const result = await target.dispatch(endpoint, payload, signal)
      return result.ok ? { ...result, value: workspaceResult(endpoint, result.value) } : result
    },
    async open(endpoint, payload, signal) {
      if (endpoint === 'workspace/follow') return workspaceFrames(await target.open(endpoint, payload, signal))
      if (endpoint === 'session/searchStream') return streamLegacySearch(target, payload, signal)
      if (endpoint === 'workspaceFiles/changes' && isRecord(payload) && isRecord(payload.args)) {
        return target.open(endpoint, { ...payload, args: localFileArgs(endpoint, payload.args) }, signal)
      }
      return target.open(endpoint, payload, signal)
    },
  }
}
