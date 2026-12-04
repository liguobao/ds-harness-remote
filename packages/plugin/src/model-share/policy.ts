/**
 * [model-sharing] Operator surface for lending and borrowing policy.
 *
 * The Remote plugin ships no configuration UI of its own for this feature, so
 * the store is edited through this small command layer and through the JSON
 * file directly. Keeping it out of the React client bundle is deliberate: the
 * feature must stay mergeable against upstream without touching its UI tree.
 */
import type { ModelShareStore, ModelShareStoreFile } from './settings-store.js'

export interface PolicyCommandResult {
  ok: boolean
  message: string
  store?: ModelShareStore
}

/** `model-share host-allow <deviceId...>` — set the peer allowlist. */
export async function setHostAllowedDevices(store: ModelShareStoreFile, deviceIds: readonly string[]): Promise<PolicyCommandResult> {
  const cleaned = deviceIds.map(id => id.trim()).filter(id => id !== '')
  const next = await store.update(current => ({
    ...current,
    host: { ...current.host, allowedDevices: cleaned },
  }))
  return {
    ok: true,
    message: cleaned.length === 0
      ? 'Cleared the lending allowlist: any authorized peer may use a granted model.'
      : `Lending allowlist set to ${cleaned.length} device(s).`,
    store: next,
  }
}

/**
 * `model-share host-grant <provider> [model...]` — add one rule lending the
 * provider's models (all of them when no model list is given) to every
 * authorized peer. For per-device or cross-provider rules use the settings
 * page.
 */
export async function setHostGrant(
  store: ModelShareStoreFile,
  provider: string,
  models: readonly string[],
  deviceId?: string,
): Promise<PolicyCommandResult> {
  const trimmedProvider = provider.trim()
  if (trimmedProvider === '') return { ok: false, message: 'A provider id is required.' }
  const trimmedModels = models.map(model => model.trim()).filter(model => model !== '')
  const next = await store.update(current => {
    const rule = {
      models: trimmedModels.length === 0
        ? [`${trimmedProvider}::*`]
        : trimmedModels.map(model => `${trimmedProvider}::${model}`),
      devices: deviceId === undefined || deviceId.trim() === '' ? [] : [deviceId.trim()],
    }
    return { ...current, host: { ...current.host, rules: [...current.host.rules, rule] } }
  })
  return {
    ok: true,
    message: `Rule recorded for ${trimmedProvider}: ${trimmedModels.length === 0 ? 'all models' : trimmedModels.join(', ')}.`,
    store: next,
  }
}

/** `model-share host-enable true|false` — master lending switch. */
export async function setHostEnabled(store: ModelShareStoreFile, enabled: boolean): Promise<PolicyCommandResult> {
  const next = await store.update(current => ({ ...current, host: { ...current.host, enabled } }))
  return {
    ok: true,
    message: enabled ? 'This Host now lends the granted models.' : 'This Host lends nothing.',
    store: next,
  }
}

/**
 * `model-share borrow-enable <hostId> true|false [hostName]` — opt into one
 * lending Host. `hostName` is only display text; the provider id stays derived
 * from `hostId` so a rename never moves the provider.
 */
export async function setBorrowSource(
  store: ModelShareStoreFile,
  hostId: string,
  enabled: boolean,
  hostName?: string,
): Promise<PolicyCommandResult> {
  const trimmed = hostId.trim()
  if (trimmed === '') return { ok: false, message: 'A Host device id is required.' }
  const next = await store.update(current => ({
    ...current,
    borrower: {
      ...current.borrower,
      sources: {
        ...current.borrower.sources,
        [trimmed]: {
          enabled,
          models: current.borrower.sources[trimmed]?.models ?? [],
          ...(hostName === undefined || hostName.trim() === ''
            ? current.borrower.sources[trimmed]?.hostName === undefined
              ? {}
              : { hostName: current.borrower.sources[trimmed]!.hostName! }
            : { hostName: hostName.trim() }),
        },
      },
    },
  }))
  return {
    ok: true,
    message: enabled
      ? `This machine will borrow from ${trimmed} on the next sync.`
      : `Stopped borrowing from ${trimmed}.`,
    store: next,
  }
}

/**
 * `model-share borrow-models <hostId> [modelKey...]` — narrow which of the
 * Host's lent models appear locally. An empty list means "everything lent".
 */
export async function setBorrowModels(
  store: ModelShareStoreFile,
  hostId: string,
  modelKeys: readonly string[],
): Promise<PolicyCommandResult> {
  const trimmed = hostId.trim()
  if (trimmed === '') return { ok: false, message: 'A Host device id is required.' }
  const keys = modelKeys.map(key => key.trim()).filter(key => key !== '')
  const next = await store.update(current => {
    const existing = current.borrower.sources[trimmed]
    return {
      ...current,
      borrower: {
        ...current.borrower,
        sources: {
          ...current.borrower.sources,
          [trimmed]: {
            enabled: existing?.enabled ?? false,
            models: keys,
            ...(existing?.hostName === undefined ? {} : { hostName: existing.hostName }),
          },
        },
      },
    }
  })
  return {
    ok: true,
    message: keys.length === 0
      ? `Borrowing every model ${trimmed} lends.`
      : `Borrowing ${keys.length} model(s) from ${trimmed}.`,
    store: next,
  }
}

/** Render the effective policy for terminal inspection. */
export function describeStore(store: ModelShareStore): string {
  const lines: string[] = []
  lines.push(`lending: ${store.host.enabled ? 'enabled' : 'disabled'} (maxConcurrent=${store.host.maxConcurrent})`)
  lines.push(`  allowlist: ${store.host.allowedDevices.length === 0 ? 'any authorized peer' : store.host.allowedDevices.join(', ')}`)
  if (store.host.rules.length === 0) {
    lines.push('  rules: none')
  } else {
    for (const [index, rule] of store.host.rules.entries()) {
      const models = rule.models.map(route => {
        const separator = route.indexOf('::')
        return separator <= 0 ? route : `${route.slice(0, separator)}/${route.slice(separator + 2)}`
      })
      lines.push(`  rule #${index + 1}: ${models.join(', ')} -> ${rule.devices.length === 0 ? 'any authorized peer' : rule.devices.join(', ')}`)
    }
  }
  const sources = Object.entries(store.borrower.sources)
  if (sources.length === 0) {
    lines.push('borrowing: no sources configured')
  } else {
    lines.push('borrowing:')
    for (const [hostId, source] of sources) {
      lines.push(`  ${source.hostName ?? hostId}: ${source.enabled ? 'enabled' : 'disabled'}${source.models.length === 0 ? ' (all lent models)' : ` (${source.models.join(', ')})`}`)
    }
  }
  return lines.join('\n')
}
