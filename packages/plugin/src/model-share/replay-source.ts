/**
 * Route-key and assistant-source projection helpers shared by both ends of
 * cross-device model sharing.
 *
 * Borrowed models live under the single borrower-local provider
 * {@link REMOTE_HOST_PROVIDER_ID} with ids prefixed by the lending Host id.
 * `LlmRuntime.forAdapter()` only preserves an assistant message's
 * `replayState` when `source.provider` is owned by the target adapter, so the
 * borrower unwraps same-Host history back to the Host's native provider/model
 * before `model.share.open` (and strips `replayState` from foreign Hosts), and
 * the Host performs a compatible fallback for older borrowers that send raw
 * `remote-host` sources.
 */

export const ROUTE_SEPARATOR = '::'

/**
 * Provider id every borrowed model is registered under.
 *
 * DSH allows exactly one adapter per provider id, so aggregating N devices
 * means one registration — not N registrations that happen to share a label.
 */
export const REMOTE_HOST_PROVIDER_ID = 'remote-host'

export function routeKey(provider: string, model: string): string {
  return `${provider}${ROUTE_SEPARATOR}${model}`
}

export function parseRouteKey(key: string): { provider: string; model: string } | undefined {
  const index = key.indexOf(ROUTE_SEPARATOR)
  if (index <= 0) return undefined
  const provider = key.slice(0, index)
  const model = key.slice(index + ROUTE_SEPARATOR.length)
  if (provider === '' || model === '') return undefined
  return { provider, model }
}

/**
 * Build the borrower-facing id for one lent model.
 *
 * A single provider means ids must be unique across *all* devices, and two
 * machines can genuinely offer the same provider, model and even device name.
 * Prefixing the Host id makes the id collision-free by construction while the
 * display label stays free-form.
 */
export function qualifiedModelId(hostId: string, routeId: string): string {
  return `${hostId}${ROUTE_SEPARATOR}${routeId}`
}

interface ModelSourceRecord {
  kind: 'model'
  provider: string
  model: string
  replayState?: unknown
  [key: string]: unknown
}

function asAssistantModelSource(message: unknown): {
  message: Record<string, unknown>
  source: ModelSourceRecord
} | undefined {
  if (message === null || typeof message !== 'object') return undefined
  const record = message as Record<string, unknown>
  if (record.role !== 'assistant') return undefined
  const source = record.source
  if (source === null || typeof source !== 'object') return undefined
  const src = source as Record<string, unknown>
  if (src.kind !== 'model' || typeof src.provider !== 'string' || typeof src.model !== 'string') {
    return undefined
  }
  return { message: record, source: src as ModelSourceRecord }
}

function stripReplayState(source: ModelSourceRecord): Record<string, unknown> {
  const { replayState: _dropped, ...rest } = source
  return rest
}

function unwrapHostPrefixedRoute(
  modelId: string,
  hostId: string,
): { provider: string; model: string } | undefined {
  if (hostId === '') return undefined
  const prefix = `${hostId}${ROUTE_SEPARATOR}`
  if (!modelId.startsWith(prefix)) return undefined
  return parseRouteKey(modelId.slice(prefix.length))
}

/**
 * Project borrower messages for `targetHostId` before `model.share.open`.
 *
 * Only assistant messages explicitly prefixed with `${targetHostId}::` under
 * `remote-host` are unwrapped to the Host's native provider/model so
 * `replayState` survives Host-side `LlmRuntime.forAdapter()`. Bare-route
 * `remote-host` history (whose origin Host cannot be proven), messages from
 * another Host, and messages from borrower-local adapters have `replayState`
 * stripped so unverified or foreign adapter state never crosses to
 * `targetHostId`.
 *
 * Copy-on-write: returns the input array unchanged when nothing needs rewriting
 * and never mutates frozen messages.
 */
export function projectBorrowerMessagesForHost(
  messages: unknown[],
  targetHostId: string,
): unknown[] {
  let rewritten: unknown[] | undefined
  for (const [index, message] of messages.entries()) {
    const hit = asAssistantModelSource(message)
    if (hit === undefined) {
      rewritten?.push(message)
      continue
    }
    const { message: record, source } = hit
    if (source.provider !== REMOTE_HOST_PROVIDER_ID) {
      if (source.replayState !== undefined) {
        rewritten ??= messages.slice(0, index)
        rewritten.push({ ...record, source: stripReplayState(source) })
      } else {
        rewritten?.push(message)
      }
      continue
    }

    const unwrapped = unwrapHostPrefixedRoute(source.model, targetHostId)

    if (unwrapped !== undefined) {
      rewritten ??= messages.slice(0, index)
      rewritten.push({
        ...record,
        source: {
          ...source,
          provider: unwrapped.provider,
          model: unwrapped.model,
        },
      })
      continue
    }

    if (source.replayState !== undefined) {
      rewritten ??= messages.slice(0, index)
      rewritten.push({ ...record, source: stripReplayState(source) })
      continue
    }

    rewritten?.push(message)
  }
  return rewritten ?? messages
}

/**
 * Restore Host-native `source.provider` / `source.model` on assistant messages
 * sent by older borrowers that still label borrowed history with `remote-host`.
 *
 * Fails closed whenever Host ownership cannot be proven:
 * - If `localHostId` is unavailable, no `remote-host` source is rewritten.
 * - Only `${localHostId}::` prefixed routes are unwrapped; bare routes and
 *   foreign-Host routes stay `remote-host` so Host-side
 *   `LlmRuntime.forAdapter()` strips their `replayState`.
 *
 * Copy-on-write: returns the input array unchanged when nothing needs rewriting.
 */
export function restoreLegacyBorrowedSources(
  messages: unknown[],
  localHostId?: string,
): unknown[] {
  if (localHostId === undefined || localHostId === '') return messages
  let rewritten: unknown[] | undefined
  for (const [index, message] of messages.entries()) {
    const hit = asAssistantModelSource(message)
    if (hit === undefined || hit.source.provider !== REMOTE_HOST_PROVIDER_ID) {
      rewritten?.push(message)
      continue
    }
    const { message: record, source } = hit
    const restored = unwrapHostPrefixedRoute(source.model, localHostId)

    if (restored !== undefined) {
      rewritten ??= messages.slice(0, index)
      rewritten.push({
        ...record,
        source: {
          ...source,
          provider: restored.provider,
          model: restored.model,
        },
      })
    } else {
      rewritten?.push(message)
    }
  }
  return rewritten ?? messages
}
