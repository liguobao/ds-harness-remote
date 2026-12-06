/**
 * Command-line surface for sharing and borrowing.
 *
 * The same store is also edited from the plugin settings page (the
 * `model-share` section in the client bundle) and by hand in the JSON file.
 * This module is the non-UI entry point: it holds the operations the CLI calls
 * and nothing React-specific, so the three surfaces share one store.
 *
 * There are exactly two things to configure:
 *
 * - which models this machine shares (a list), and
 * - which lending Hosts it borrows from (a switch per Host).
 *
 * No enable flag, no per-device grants and no per-model borrowing selection:
 * each of those would only duplicate what the list or the switch already says.
 */
import { normalizeRoute, type ModelShareStore, type ModelShareStoreFile } from './settings-store.js'

export interface PolicyCommandResult {
  ok: boolean
  message: string
  store?: ModelShareStore
}

/**
 * `model-share share [route...]` — set the shared model list.
 *
 * The list is the whole lending configuration: an empty list shares nothing.
 * Access is not configured here — the plugin's host-control switch decides
 * whether this machine may be used remotely at all.
 */
export async function setHostSharedModels(
  store: ModelShareStoreFile,
  models: readonly string[],
): Promise<PolicyCommandResult> {
  const routes: string[] = []
  const invalid: string[] = []
  const seen = new Set<string>()
  for (const raw of models) {
    const trimmed = raw.trim()
    if (trimmed === '') continue
    const normalized = normalizeRoute(trimmed)
    if (normalized === undefined) {
      invalid.push(trimmed)
      continue
    }
    if (!seen.has(normalized)) {
      seen.add(normalized)
      routes.push(normalized)
    }
  }
  if (invalid.length > 0) {
    return {
      ok: false,
      message: `Invalid model route(s): ${invalid.join(', ')}. Expected <provider>::<model>.`,
    }
  }
  const next = await store.update(current => ({
    ...current,
    host: { ...current.host, models: routes },
  }))
  return {
    ok: true,
    message: next.host.models.length === 0
      ? 'No models are shared.'
      : `Sharing ${next.host.models.length} model(s).`,
    store: next,
  }
}

/**
 * `model-share borrow <hostId> true|false [hostName]` — turn borrowing from one
 * Host on or off. `hostName` is only display text; the provider id stays derived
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
  const next = await store.update(current => {
    const existing = current.borrower.sources[trimmed]
    const name = hostName?.trim()
    return {
      ...current,
      borrower: {
        ...current.borrower,
        sources: {
          ...current.borrower.sources,
          [trimmed]: {
            enabled,
            ...(name === undefined || name === ''
              ? existing?.hostName === undefined ? {} : { hostName: existing.hostName }
              : { hostName: name }),
          },
        },
      },
    }
  })
  return {
    ok: true,
    message: enabled
      ? `This machine will borrow from ${trimmed} on the next sync.`
      : `Stopped borrowing from ${trimmed}.`,
    store: next,
  }
}

/** Render the effective policy for terminal inspection. */
export function describeStore(store: ModelShareStore): string {
  const lines: string[] = []
  lines.push('access: governed by the host-control switch (whether this machine may be controlled)')
  lines.push(`maxConcurrent=${store.host.maxConcurrent}`)
  if (store.host.models.length === 0) {
    lines.push('sharing no models')
  } else {
    const models = store.host.models.map(route => {
      const separator = route.indexOf('::')
      return separator <= 0 ? route : `${route.slice(0, separator)}/${route.slice(separator + 2)}`
    })
    lines.push(`sharing ${models.length} model(s): ${models.join(', ')}`)
  }
  const sources = Object.entries(store.borrower.sources)
  if (sources.length === 0) {
    lines.push('borrowing: no Hosts enabled')
  } else {
    lines.push('borrowing:')
    for (const [hostId, source] of sources) {
      lines.push(`  ${source.hostName ?? hostId}: ${source.enabled ? 'enabled' : 'disabled'}`)
    }
  }
  return lines.join('\n')
}
