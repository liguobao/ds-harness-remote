/**
 * Settings section for lending and borrowing models.
 *
 * Two things only: which local models this machine shares (a flat checked list,
 * grouped by provider so a whole provider can be toggled at once), and which
 * lending Hosts it borrows from (one switch each, plus a refresh button).
 *
 * Who may borrow is not configured here: it follows the plugin's host-control
 * switch, the same "this machine may be controlled remotely" setting that
 * governs every other remote capability.
 *
 * Extracted as its own factory (like server-notice.ts and pairing.ts) so the
 * settings host stays small. It reuses the ACP management rows and switches,
 * so it inherits the host theme and the same interaction patterns.
 */
import type { Translate } from '../client-locale.js'
import { messageOf } from './presentation.js'
import type { ClientReact } from './types.js'

export interface ModelShareView {
  store: {
    version: number
    host: {
      models: string[]
      /** Borrower-facing names for renamed models, keyed by route. */
      modelNames: Record<string, string>
      maxConcurrent: number
    }
    borrower: {
      sources: Record<string, { enabled: boolean; hostName?: string }>
    }
  }
  peers: Array<{ deviceId: string; name: string; online: boolean; connected: boolean; known: boolean }>
  localProviders: Array<{ id: string; name?: string; models: Array<{ id: string; name?: string }> }>
  borrowerDiagnostics: {
    syncAvailable: boolean
    sources: Array<{
      hostId: string
      registered: boolean
      modelCount: number
      outcome: 'registered' | 'disabled' | 'host-disabled' | 'no-models' | 'failed'
      error?: string
    }>
  }
  writable: boolean
}

type Control = <T>(endpoint: string, payload?: unknown) => Promise<T>

const ROUTE_SEPARATOR = '::'

/** Copy the Chevron used by the ACP section so both sections look identical. */
function Chevron(React: ClientReact): unknown {
  return React.createElement('svg', {
    width: 12,
    height: 12,
    viewBox: '0 0 16 16',
    'aria-hidden': true,
    className: 'dshRemoteAcpChevron',
  }, React.createElement('path', {
    d: 'M4 6l4 4 4-4',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.75,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
  }))
}

export function createModelSharingSection(React: ClientReact) {
  return function ModelSharingSection(props: {
    control: Control
    t: Translate
    /** When false the section renders but all controls are disabled. */
    available?: boolean
  }): unknown {
    const { control, t, available = true } = props
    const [view, setView] = React.useState<ModelShareView | undefined>(undefined)
    const [busy, setBusy] = React.useState(false)
    const [error, setError] = React.useState<string | undefined>(undefined)
    const [notice, setNotice] = React.useState<string | undefined>(undefined)
    const [concurrencyDraft, setConcurrencyDraft] = React.useState<string | undefined>(undefined)
    // Renames are typed one route at a time. Keeping the in-flight text here
    // (rather than writing every keystroke) means the caret never jumps while
    // the store round-trip settles, yet a blur still persists immediately.
    const [nameDrafts, setNameDrafts] = React.useState<Record<string, string>>({})
    /**
     * Serialize writes. Every mutation is applied to the most recently saved
     * store, so rapid toggles can never overwrite each other.
     */
    const viewRef = React.useRef<ModelShareView | undefined>(undefined)
    const queueRef = React.useRef<Promise<void>>(Promise.resolve())
    const busyRef = React.useRef(false)

    const applyView = (next: ModelShareView): void => {
      viewRef.current = next
      setView(next)
      setConcurrencyDraft(undefined)
      setNameDrafts({})
    }

    const load = React.useCallback(async (): Promise<void> => {
      setError(undefined)
      try {
        applyView(await control<ModelShareView>('modelshare.get'))
      } catch (reason) {
        // An older Host may not have this route; render a disabled section
        // instead of a global error banner.
        setError(messageOf(reason, t))
      }
    }, [control, t])

    React.useEffect(() => { void load() }, [load])

    /**
     * Enqueue a mutation. `mutate` receives the latest saved store and returns
     * the next one; writes run one at a time so no change is lost.
     */
    const enqueue = React.useCallback((mutate: (current: ModelShareView['store']) => ModelShareView['store']): void => {
      const current = viewRef.current
      if (current === undefined || !current.writable || !available) return
      busyRef.current = true
      setBusy(true)
      setNotice(undefined)
      queueRef.current = queueRef.current.then(async () => {
        try {
          const expected = viewRef.current?.store ?? current.store
          const next = mutate(expected)
          const result = await control<ModelShareView>('modelshare.set', { store: next, expected })
          applyView(result)
          setNotice(t('modelShareSaved'))
        } catch (reason) {
          setError(messageOf(reason, t))
        }
      })
      void queueRef.current.finally(() => {
        busyRef.current = false
        setBusy(false)
      })
    }, [available, control, t])

    const patchHost = (changes: Partial<ModelShareView['store']['host']>): void => {
      enqueue(current => ({ ...current, host: { ...current.host, ...changes } }))
    }

    const patchSources = (sources: ModelShareView['store']['borrower']['sources']): void => {
      enqueue(current => ({ ...current, borrower: { ...current.borrower, sources } }))
    }

    const label = (device: ModelShareView['peers'][number]): string =>
      `${device.name}${device.online ? ` · ${t('modelShareOnline')}` : device.known ? ` · ${t('modelShareOffline')}` : ''}`

    /**
     * Status line for one borrowing source, mirroring what the Host's
     * `describe()` diagnostics observed during the last borrower sync.
     */
    const borrowStatus = (deviceId: string, source: ModelShareView['store']['borrower']['sources'][string] | undefined):
    { cls: string; text: string } | undefined => {
      if (view === undefined || source?.enabled !== true) return undefined
      const diagnostics = view.borrowerDiagnostics
      if (diagnostics.syncAvailable !== true) {
        return { cls: ' isFailed', text: t('modelShareBorrowStatusDisconnected') }
      }
      const entry = diagnostics.sources.find(item => item.hostId === deviceId)
      if (entry === undefined) return undefined
      switch (entry.outcome) {
        case 'registered':
          return { cls: '', text: t('modelShareBorrowStatusOk', { count: entry.modelCount }) }
        case 'host-disabled':
          // The Host shares nothing: its shared list is empty, or it does not
          // allow remote control. Either needs the lender to act.
          return { cls: ' isFailed', text: t('modelShareBorrowStatusHostDisabled') }
        case 'no-models':
          return { cls: ' isFailed', text: t('modelShareBorrowStatusPeerEmpty') }
        case 'failed':
          return { cls: ' isFailed', text: t('modelShareBorrowStatusFailed', { reason: entry.error ?? '' }) }
        default:
          return undefined
      }
    }

    if (view === undefined) {
      return React.createElement('div', { className: 'dshRemoteAuthorizationSetting dshRemoteModelShareSetting' },
        React.createElement('div', null,
          React.createElement('strong', null, t('modelSharing')),
          React.createElement('p', null, error ?? t('modelShareNotLoaded')),
        ),
      )
    }

    const { host, borrower } = view.store
    const disabled = busy || !view.writable || !available

    /** Toggle one exact model route in the shared list. */
    const toggleShared = (route: string): void => {
      const current = viewRef.current?.store.host.models ?? []
      patchHost({
        models: current.includes(route)
          ? current.filter(model => model !== route)
          : [...current, route],
      })
    }

    /** Toggle every model of one provider at once. */
    const toggleProvider = (provider: ModelShareView['localProviders'][number]): void => {
      const current = viewRef.current?.store.host.models ?? []
      const routes = provider.models.map(model => `${provider.id}${ROUTE_SEPARATOR}${model.id}`)
      const allShared = routes.length > 0 && routes.every(route => current.includes(route))
      const next = allShared
        ? current.filter(route => !routes.includes(route))
        : [...new Set([...current, ...routes])]
      patchHost({ models: next })
    }

    /**
     * Persist one model's borrower-facing name.
     *
     * An empty value clears the override so the model falls back to its raw
     * name; the store drops the key entirely rather than keeping a blank.
     */
    const renameShared = (route: string, raw: string): void => {
      const current = viewRef.current?.store.host.modelNames ?? {}
      const trimmed = raw.trim()
      if ((current[route] ?? '') === trimmed) return
      const next = { ...current }
      if (trimmed === '') delete next[route]
      else next[route] = trimmed
      patchHost({ modelNames: next })
    }

    const sharedCount = host.models.length
    const modelSummaryLine = sharedCount === 0
      ? t('modelShareSelectModelsHint')
      : t('modelShareSelectedCount', { count: sharedCount })

    // Lending: one flat list of every local model, grouped by provider so a
    // whole provider can be toggled at once. Nothing is selected by default,
    // and an empty list *is* "share nothing" — there is no separate switch.
    const lendingRows = React.createElement('div', { className: 'dshRemoteAcpList' },
      React.createElement('div', { className: 'dshRemoteAcpRow' },
        React.createElement('div', { className: 'dshRemoteAcpRowMain' },
          React.createElement('div', { className: 'dshRemoteAcpRowInfo' },
            React.createElement('strong', { className: 'dshRemoteAcpName' }, t('modelShareMaxConcurrent')),
          ),
          React.createElement('div', { className: 'dshRemoteAcpRowActions' },
            React.createElement('input', {
              type: 'number',
              min: 1,
              max: 32,
              // Local draft so typing does not persist every keystroke.
              value: concurrencyDraft ?? String(host.maxConcurrent),
              disabled,
              'aria-label': t('modelShareMaxConcurrent'),
              onChange: (event: Event) => setConcurrencyDraft((event.target as HTMLInputElement).value),
              onBlur: (event: Event) => {
                const raw = Number((event.target as HTMLInputElement).value)
                const clamped = Math.min(32, Math.max(1, Number.isFinite(raw) ? Math.trunc(raw) : 1))
                setConcurrencyDraft(undefined)
                if (clamped !== host.maxConcurrent) patchHost({ maxConcurrent: clamped })
              },
            }),
          ),
        ),
        React.createElement('p', { className: 'dshRemoteAcpDiag' }, t('modelShareRuleAnyDeviceHint')),
      ),
      view.localProviders.length === 0
        ? React.createElement('p', { className: 'dshRemoteAcpDiag' }, t('modelShareNoLocalModels'))
        : null,
      ...view.localProviders.map(provider => {
        const routes = provider.models.map(model => `${provider.id}${ROUTE_SEPARATOR}${model.id}`)
        const allShared = routes.length > 0 && routes.every(route => host.models.includes(route))
        const someShared = routes.some(route => host.models.includes(route))
        return React.createElement('div', {
          key: `prov-${provider.id}`,
          className: 'dshRemoteAcpRow dshRemoteModelShareProviderRow',
        },
          React.createElement('div', { className: 'dshRemoteAcpRowMain' },
            React.createElement('label', { className: 'dshRemoteModelShareProviderHeading' },
              React.createElement('input', {
                type: 'checkbox',
                checked: allShared,
                // Show a mixed provider as indeterminate rather than "off".
                ref: (node: unknown) => {
                  if (node !== null && typeof node === 'object' && 'indeterminate' in node) {
                    (node as { indeterminate: boolean }).indeterminate = someShared && !allShared
                  }
                },
                disabled,
                'aria-label': `${t('modelShareAllModels')}: ${provider.name ?? provider.id}`,
                onChange: () => toggleProvider(provider),
              }),
              React.createElement('strong', { className: 'dshRemoteAcpName' }, provider.name ?? provider.id),
            ),
          ),
          React.createElement('div', { className: 'dshRemoteModelSharePickerList', role: 'group', 'aria-label': provider.name ?? provider.id },
            ...provider.models.map(model => {
              const route = `${provider.id}${ROUTE_SEPARATOR}${model.id}`
              const shared = host.models.includes(route)
              const defaultName = model.name ?? model.id
              // A rename only applies while the model is shared, so the field is
              // inert until the checkbox is on.
              const renameable = shared && !disabled
              return React.createElement('div', {
                key: `model-${route}`,
                className: 'dshRemoteModelShareModelRow',
                // One line per model: checkbox+name on the left, rename field
                // pinned right so every row's input lines up in a column.
                style: { display: 'flex', alignItems: 'center', gap: '8px', width: '100%' },
              },
                React.createElement('label', {
                  className: 'dshRemoteModelShareModelToggle',
                  style: { flex: '1 1 auto', display: 'flex', alignItems: 'center', gap: '6px', minWidth: '0' },
                },
                  React.createElement('input', {
                    type: 'checkbox',
                    checked: shared,
                    disabled,
                    'aria-label': `${provider.name ?? provider.id} / ${defaultName}`,
                    onChange: () => toggleShared(route),
                  }),
                  // Long model names truncate rather than push the input away.
                  React.createElement('span', {
                    style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
                  }, defaultName),
                ),
                React.createElement('input', {
                  type: 'text',
                  className: 'dshRemoteModelShareNameInput',
                  value: nameDrafts[route] ?? host.modelNames[route] ?? '',
                  placeholder: defaultName,
                  disabled: !renameable,
                  maxLength: 256,
                  'aria-label': `${t('modelShareDisplayName')}: ${defaultName}`,
                  style: {
                    flex: '0 0 auto',
                    width: '180px',
                    padding: '3px 8px',
                    fontSize: '12px',
                    color: 'inherit',
                    background: 'transparent',
                    border: '1px solid var(--dsh-border, rgba(128,128,128,0.35))',
                    borderRadius: '6px',
                    // A disabled field should read as empty, not as a dead entry.
                    opacity: renameable ? '1' : '0.45',
                  },
                  onChange: (event: Event) => {
                    const value = (event.target as HTMLInputElement).value
                    setNameDrafts(current => ({ ...current, [route]: value }))
                  },
                  // Commit on blur so the store round-trip never fights the caret.
                  onBlur: (event: Event) => {
                    const value = (event.target as HTMLInputElement).value
                    setNameDrafts(current => {
                      const next = { ...current }
                      delete next[route]
                      return next
                    })
                    renameShared(route, value)
                  },
                }),
              )
            }),
          ),
        )
      }),
      React.createElement('p', { className: 'dshRemoteAcpDiag' }, modelSummaryLine),
    )

    /** Force an immediate resync of every borrowing source. */
    const refreshSources = (): void => {
      void control<ModelShareView>('modelshare.resync')
        .then(next => applyView(next))
        .catch((reason: unknown) => setError(messageOf(reason, t)))
    }

    // Borrowing: one row per known peer — a switch, and a refresh button so a
    // stale catalog no longer requires toggling the Host off and on again.
    const borrowingRows = React.createElement('div', { className: 'dshRemoteAcpList' },
      ...view.peers.map(device => {
        const source = borrower.sources[device.deviceId]
        const status = borrowStatus(device.deviceId, source)
        return React.createElement('div', {
          key: `borrow-${device.deviceId}`,
          className: 'dshRemoteAcpRow',
        },
          React.createElement('div', { className: 'dshRemoteAcpRowMain' },
            React.createElement('div', { className: 'dshRemoteAcpRowInfo' },
              // The status line already carries the device name, so a
              // "borrowed from …" caption would only repeat it.
              React.createElement('strong', { className: 'dshRemoteAcpName' }, label(device)),
            ),
            React.createElement('div', { className: 'dshRemoteAcpRowActions' },
              source?.enabled === true
                ? React.createElement('button', {
                  type: 'button',
                  className: 'dshRemoteAcpActionBtn',
                  disabled,
                  'aria-label': `${t('modelShareRefresh')}: ${label(device)}`,
                  onClick: refreshSources,
                }, t('modelShareRefresh'))
                : null,
              React.createElement('input', {
                type: 'checkbox',
                role: 'switch',
                className: 'dshRemoteSwitch',
                checked: source?.enabled ?? false,
                'aria-checked': source?.enabled ?? false,
                disabled,
                'aria-label': `${t('modelShareBorrowFrom', { name: label(device) })}`,
                onChange: () => {
                  // Enabling borrows everything this Host shares; there is no
                  // per-model selection to carry over.
                  const sources = { ...borrower.sources }
                  sources[device.deviceId] = {
                    enabled: !(source?.enabled ?? false),
                    // Always the freshly resolved name: the cached one exists
                    // only so an offline device still has a label, and carrying
                    // it forward here is what used to pin a stale name in place.
                    hostName: device.name,
                  }
                  patchSources(sources)
                },
              }),
            ),
          ),
          status !== undefined
            ? React.createElement('p', {
              className: `dshRemoteAcpDiag${status.cls}`,
              role: status.cls === '' ? 'status' : 'alert',
            }, status.text)
            : null,
        )
      }),
      view.peers.length === 0
        ? React.createElement('p', { className: 'dshRemoteAcpDiag' }, t('modelShareNoSources'))
        : null,
    )

    return React.createElement('div', { className: 'dshRemoteModelShareSections' },
      React.createElement('details', { className: 'dshRemoteAuthorizationSetting dshRemoteAcpSetting' },
        React.createElement('summary', null,
          React.createElement('div', { className: 'dshRemoteAcpSummaryText' },
            React.createElement('strong', null, t('modelShareLending')),
            React.createElement('p', null, t('modelSharingHint')),
          ),
          React.createElement('span', { className: 'dshRemoteAcpSummaryMeta' },
            React.createElement('span', { className: 'dshRemoteAcpCountText' }, String(host.models.length)),
            Chevron(React),
          ),
        ),
        lendingRows,
      ),
      React.createElement('details', { className: 'dshRemoteAuthorizationSetting dshRemoteAcpSetting' },
        React.createElement('summary', null,
          React.createElement('div', { className: 'dshRemoteAcpSummaryText' },
            React.createElement('strong', null, t('modelShareBorrowing')),
            React.createElement('p', null, t('modelShareBorrowingHint')),
          ),
          React.createElement('span', { className: 'dshRemoteAcpSummaryMeta' },
            React.createElement('span', { className: 'dshRemoteAcpCountText' },
              String(Object.values(borrower.sources).filter(source => source.enabled).length)),
            Chevron(React),
          ),
        ),
        borrowingRows,
      ),
      error !== undefined ? React.createElement('p', { className: 'dshRemoteError', role: 'alert' }, error) : null,
      notice !== undefined ? React.createElement('p', {
        className: 'dshRemoteNotice',
        role: 'status',
        'aria-live': 'polite',
      }, notice) : null,
    )
  }
}
