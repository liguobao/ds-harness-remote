import { RpcError } from '../safe-error.js'
import { isRecord, type JsonRecord } from '../virtual-harness-core.js'

// App Server hides non-vscode lineages by default; request every lineage so
// exec/CLI sessions stay visible. Keep this list identical to the
// method-policy enum and client-core's CODEX_THREAD_LIST_SOURCE_KINDS;
// changing it is a wire-visible filter change, not a refactor.
export const CODEX_THREAD_LIST_SOURCE_KINDS = ['cli', 'vscode', 'exec', 'appServer', 'unknown'] as const

// Match the mobile catalog. Filtered pages can be empty even with more threads.
const MAX_THREAD_PAGES = 256
// App Server hides non-vscode lineages by default; request every lineage so
// exec/CLI sessions stay visible. Older servers may reject state-db paging or
// newer source-kind values, so codexHistoryPages below owns the fallback:
// first drop useStateDbOnly, then drop the filled sourceKinds default.
// CODEX_UPSTREAM_ERROR is a generic bucket for every upstream rejection, so
// the fallback cannot tell which parameter was rejected; degrade in stages
// instead of failing the whole catalog. Only defaults added here are ever
// withdrawn. Never mix cursor families: fallbacks apply to the first page
// only and stay in effect for the rest of this scan.
// Callers reach this helper both in-process (errors are plugin RpcErrors)
// and over the wire (virtual catalog via CodexRemoteClient, where errors
// are reconstructed as plain Errors carrying a code). Match the code,
// not the class, so degradation fires on every path.
function isUpstreamRejection(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'CODEX_UPSTREAM_ERROR'
}

export function codexHistoryPages(request: (params: JsonRecord) => Promise<unknown>) {
  let useStateDbOnly = true
  let includeSourceKinds = true
  return codexThreadPages(async params => {
    const withoutSourceKinds = (value: JsonRecord): JsonRecord => {
      if (includeSourceKinds) return value
      const rest = { ...value }
      delete rest.sourceKinds
      return rest
    }
    const attempt = () => request(withoutSourceKinds(
      useStateDbOnly ? { ...params, useStateDbOnly: true } : params,
    ))
    try {
      return await attempt()
    } catch (error) {
      if (params.cursor !== undefined || !isUpstreamRejection(error)) throw error
      useStateDbOnly = false
      try {
        return await attempt()
      } catch (secondError) {
        if (!isUpstreamRejection(secondError)) throw secondError
        includeSourceKinds = false
        return attempt()
      }
    }
  })
}

export async function* codexThreadPages(
  request: (params: JsonRecord) => Promise<unknown>,
): AsyncGenerator<JsonRecord[]> {
  const seen = new Set<string>()
  let cursor: string | undefined
  for (let page = 0; page < MAX_THREAD_PAGES; page += 1) {
    const result = await request({
      limit: 100,
      modelProviders: [],
      sourceKinds: [...CODEX_THREAD_LIST_SOURCE_KINDS],
      sortKey: 'updated_at',
      sortDirection: 'desc',
      archived: false,
      ...(cursor === undefined ? {} : { cursor }),
    })
    if (!isRecord(result) || !Array.isArray(result.data)) {
      throw new RpcError('CODEX_INVALID_RESPONSE', 'Codex App Server returned an invalid thread list.')
    }
    cursor = typeof result.nextCursor === 'string' && result.nextCursor.length > 0 ? result.nextCursor : undefined
    if (cursor !== undefined) {
      if (seen.has(cursor) || page + 1 === MAX_THREAD_PAGES) {
        throw new RpcError('CODEX_INVALID_RESPONSE', 'Codex App Server returned an incomplete thread list.')
      }
      seen.add(cursor)
    }
    yield result.data.filter(isRecord)
    if (cursor === undefined) return
  }
}
