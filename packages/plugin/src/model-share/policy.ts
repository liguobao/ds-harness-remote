/**
 * Command-line surface for sharing and borrowing policy.
 *
 * The same store is also edited from the plugin settings page (the
 * `model-share` section in the client bundle) and by hand in the JSON file.
 * This module is the non-UI entry point: it holds the operations the CLI calls
 * and nothing React-specific, so the three surfaces can share one store without
 * the command path depending on the client bundle.
 */
import type { ModelShareStore, ModelShareStoreFile } from './settings-store.js'

export interface PolicyCommandResult {
  ok: boolean
  message: string
  store?: ModelShareStore
}

/**
 * `model-share host-share [route...]` — set the shared model set.
 *
 * Access is not configured here: the plugin's host-control switch decides
 * whether this machine may be used remotely at all, and the Remote account
 * membership authenticates whoever connects. Sharing only needs to know which
 * models to expose.
 */
export async function setHostSharedModels(
  store: ModelShareStoreFile,
  models: readonly string[],
): Promise<PolicyCommandResult> {
  const routes = [...new Set(models.map(model => model.trim()).filter(model => model !== ''))]
  const next = await store.update(current => ({
    ...current,
    host: { ...current.host, models: routes },
  }))
  return {
    ok: true,
    message: routes.length === 0
      ? 'No models are shared.'
      : `Sharing ${routes.length} model(s).`,
    store: next,
  }
}

/**
 * `model-share host-grant <provider> [model...]` — add a provider's models to
 * the shared set (all of them when no model list is given), subject to this
 * machine's host-control switch.
 */
export async function setHostGrant(
  store: ModelShareStoreFile,
  provider: string,
  models: readonly string[],
): Promise<PolicyCommandResult> {
  const trimmedProvider = provider.trim()
  if (trimmedProvider === '') return { ok: false, message: 'A provider id is required.' }
  const trimmedModels = models.map(model => model.trim()).filter(model => model !== '')
  const added = trimmedModels.length === 0
    ? [`${trimmedProvider}::*`]
    : trimmedModels.map(model => `${trimmedProvider}::${model}`)
  const next = await store.update(current => ({
    ...current,
    host: { ...current.host, models: [...new Set([...current.host.models, ...added])] },
  }))
  return {
    ok: true,
    message: `Shared ${trimmedProvider}: ${trimmedModels.length === 0 ? 'all models' : trimmedModels.join(', ')}.`,
    store: next,
  }
}

/** `model-share host-enable true|false` — master sharing switch. */
export async function setHostEnabled(store: ModelShareStoreFile, enabled: boolean): Promise<PolicyCommandResult> {
  const next = await store.update(current => ({ ...current, host: { ...current.host, enabled } }))
  return {
    ok: true,
    message: enabled ? 'This Host now shares the selected models.' : 'This Host shares nothing.',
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
  lines.push(`sharing: ${store.host.enabled ? 'enabled' : 'disabled'} (maxConcurrent=${store.host.maxConcurrent})`)
  lines.push('  access: governed by the host-control switch (whether this machine may be controlled)')
  if (store.host.models.length === 0) {
    lines.push('  shared models: none')
  } else {
    const models = store.host.models.map(route => {
      const separator = route.indexOf('::')
      return separator <= 0 ? route : `${route.slice(0, separator)}/${route.slice(separator + 2)}`
    })
    lines.push(`  shared models: ${models.join(', ')}`)
  }
  const sources = Object.entries(store.borrower.sources)
  if (sources.length === 0) {
    lines.push('borrowing: no sources configured')
  } else {
    lines.push('borrowing:')
    for (const [hostId, source] of sources) {
      lines.push(`  ${source.hostName ?? hostId}: ${source.enabled ? 'enabled' : 'disabled'}${source.models.length === 0 ? ' (all shared models)' : ` (${source.models.join(', ')})`}`)
    }
  }
  return lines.join('\n')
}
