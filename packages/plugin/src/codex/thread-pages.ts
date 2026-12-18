import { RpcError } from '../safe-error.js'
import { isRecord, type JsonRecord } from '../virtual-harness-core.js'

// Match the mobile catalog. Filtered pages can be empty even with more threads.
const MAX_THREAD_PAGES = 256

export async function* codexThreadPages(
  request: (params: JsonRecord) => Promise<unknown>,
): AsyncGenerator<JsonRecord[]> {
  const seen = new Set<string>()
  let cursor: string | undefined
  for (let page = 0; page < MAX_THREAD_PAGES; page += 1) {
    const result = await request({
      limit: 100,
      modelProviders: [],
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
