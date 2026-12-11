import type { Translate } from '../client-locale.js'
import { renderConnectionDetails } from './connection-details.js'
import type { RemoteStatus } from './types.js'
import { messageOf } from './presentation.js'
import { renderBodyPortal } from './portal.js'
import type { ClientReact, PortalRenderer } from './types.js'

export interface ModelShareView {
  store: {
    version: number
    host: {
      enabled: boolean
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
      models?: Array<{ id: string; name: string }>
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

export function createModelSharingSection(React: ClientReact, portal?: PortalRenderer) {
  return function ModelSharingSection(props: {
    control: Control
    t: Translate
    /** When false the section renders but all controls are disabled. */
    available?: boolean
  }): unknown {
    const { control, t, available = true } = props
    const [view, setView] = React.useState<ModelShareView | undefined>(undefined)
    const [draftRows, setDraftRows] = React.useState<number[]>([])
    const nextDraftId = React.useRef(0)
    const [borrowingOpen, setBorrowingOpen] = React.useState(false)
    const [detailHostId, setDetailHostId] = React.useState<string | undefined>(undefined)
    const [connections, setConnections] = React.useState<Record<string, Pick<RemoteStatus, 'connected' | 'transport' | 'network'> & { connecting?: boolean }>>({})
    const detailPanel = React.useRef<HTMLElement | null>(null)
    const detailTrigger = React.useRef<HTMLElement | null>(null)
    const [networkError, setNetworkError] = React.useState<string | undefined>(undefined)
    const [busy, setBusy] = React.useState(false)
    const [error, setError] = React.useState<string | undefined>(undefined)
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

    React.useEffect(() => {
      if (detailHostId === undefined) return
      const trigger = detailTrigger.current
      detailPanel.current?.querySelector<HTMLButtonElement>('button')?.focus()
      const onKey = (event: KeyboardEvent): void => {
        if (event.key === 'Escape') { event.preventDefault(); setDetailHostId(undefined) }
        // The read-only dialog has a single interactive control: Close.
        if (event.key === 'Tab') {
          event.preventDefault()
          detailPanel.current?.querySelector<HTMLButtonElement>('button')?.focus()
        }
      }
      document.addEventListener('keydown', onKey)
      return () => { document.removeEventListener('keydown', onKey); trigger?.focus() }
    }, [detailHostId])

    // Poll only while visible. This endpoint observes the existing connection
    // pool; it does not sync catalogs, contact the Server, or dial a Host.
    React.useEffect(() => {
      if (!borrowingOpen || !available) return
      let stopped = false
      let timer: ReturnType<typeof setTimeout> | undefined
      const poll = async (): Promise<void> => {
        if (!document.hidden) {
          try {
            const next = await control<typeof connections>('modelshare.connections', { hostId: detailHostId })
            if (!stopped) { setConnections(next); setNetworkError(undefined) }
          } catch (reason) {
            if (!stopped) { setConnections({}); setNetworkError(messageOf(reason, t)) }
          }
        }
        if (!stopped) timer = setTimeout(() => { void poll() }, 5_000)
      }
      void poll()
      return () => { stopped = true; clearTimeout(timer) }
    }, [available, borrowingOpen, control, detailHostId, t, view?.store])

    /**
     * Enqueue a mutation. `mutate` receives the latest saved store and returns
     * the next one; writes run one at a time so no change is lost.
     */
    const enqueue = React.useCallback((
      mutate: (current: ModelShareView['store']) => ModelShareView['store'],
      onSaved?: () => void,
    ): void => {
      const current = viewRef.current
      if (current === undefined || !current.writable || !available) return
      setBusy(true)
      setError(undefined)
      queueRef.current = queueRef.current.then(async () => {
        try {
          const expected = viewRef.current?.store ?? current.store
          const next = mutate(expected)
          const result = await control<ModelShareView>('modelshare.set', { store: next, expected })
          applyView(result)
          onSaved?.()
        } catch (reason) {
          setError(messageOf(reason, t))
        }
      })
      const pending = queueRef.current
      void pending.then(() => {
        if (queueRef.current === pending) setBusy(false)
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
      return React.createElement('div', { className: 'dshRemoteAuthorizationSetting' },
        React.createElement('div', null,
          React.createElement('strong', null, t('modelSharing')),
          React.createElement('p', { className: 'dshRemoteAcpDiag' }, error ?? t('modelShareNotLoaded')),
        ),
      )
    }

    const { host, borrower } = view.store
    const disabled = busy || !view.writable || !available

    const localModels = new Map<string, { name: string; provider: string }>(view.localProviders.flatMap(provider => provider.models.map(model => [
      `${provider.id}${ROUTE_SEPARATOR}${model.id}`,
      { name: model.name ?? model.id, provider: provider.name ?? provider.id },
    ] as const)))
    const sharedRoutes = new Set(host.models)
    const availableModels = [...localModels].filter(([route]) => !sharedRoutes.has(route))

    const changeSharedModels = (route: string, add: boolean, onSaved?: () => void): void => {
      enqueue(current => {
        const models = new Set(current.host.models)
        if (add) models.add(route)
        else models.delete(route)
        return { ...current, host: { ...current.host, models: [...models] } }
      }, onSaved)
    }

    const renameShared = (route: string, raw: string): void => {
      const trimmed = raw.trim()
      if ((viewRef.current?.store.host.modelNames[route] ?? '') === trimmed) return
      enqueue(current => {
        const modelNames = { ...current.host.modelNames }
        if (trimmed === '') delete modelNames[route]
        else modelNames[route] = trimmed
        return { ...current, host: { ...current.host, modelNames } }
      })
    }

    const lendingControls = React.createElement('span', { className: 'dshRemoteModelShareControls' },
      React.createElement('label', { className: 'dshRemoteModelShareSwitch' },
        React.createElement('strong', { className: 'dshRemoteAcpName' }, t('modelShareEnableLending')),
        React.createElement('input', {
          type: 'checkbox',
          role: 'switch',
          className: 'dshRemoteSwitch',
          checked: host.enabled ?? true,
          disabled,
          'aria-label': t('modelShareEnableLending'),
          onChange: (event: Event) => patchHost({ enabled: (event.target as HTMLInputElement).checked }),
        }),
      ),
      React.createElement('label', { className: 'dshRemoteModelShareConcurrency' },
        React.createElement('strong', { className: 'dshRemoteAcpName' }, t('modelShareMaxConcurrent')),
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
    )

    const lendingRows = React.createElement('div', { className: 'dshRemoteAcpList' },
      React.createElement('div', { className: 'dshRemoteAcpRow dshRemoteModelShareCatalog' },
        localModels.size === 0
          ? React.createElement('p', { className: 'dshRemoteAcpDiag' }, t('modelShareNoLocalModels'))
          : null,
        host.models.length === 0 && draftRows.length === 0
          ? React.createElement('p', { className: 'dshRemoteAcpDiag' }, t('modelShareSelectModelsHint'))
          : React.createElement('ul', { className: 'dshRemoteModelShareList', 'aria-label': t('modelShareSharedModels') },
            ...host.models.map(route => {
              const name = localModels.get(route)?.name ?? route
              return React.createElement('li', { key: route, className: 'dshRemoteModelShareRow' },
                React.createElement('span', { title: route }, name),
                React.createElement('input', {
                  type: 'text',
                  value: nameDrafts[route] ?? host.modelNames[route] ?? '',
                  placeholder: t('modelShareDisplayName'),
                  disabled,
                  maxLength: 256,
                  'aria-label': `${t('modelShareDisplayName')} · ${name}`,
                  onChange: (event: Event) => {
                    const value = (event.target as HTMLInputElement).value
                    setNameDrafts(current => ({ ...current, [route]: value }))
                  },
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
                React.createElement('button', {
                  type: 'button',
                  className: 'dshRemoteAcpRemoveBtn',
                  disabled,
                  'aria-label': `${t('modelShareRemove')} · ${name}`,
                  title: t('modelShareRemove'),
                  onClick: () => changeSharedModels(route, false),
                }, React.createElement('svg', {
                  width: 16,
                  height: 16,
                  viewBox: '0 0 24 24',
                  fill: 'none',
                  stroke: 'currentColor',
                  strokeWidth: 1.5,
                  strokeLinecap: 'round',
                  strokeLinejoin: 'round',
                  'aria-hidden': true,
                }, React.createElement('path', {
                  d: 'M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 10v7m4-7v7',
                }))),
              )
            }),
            ...draftRows.map(id => React.createElement('li', {
              key: `draft-${id}`,
              className: 'dshRemoteModelShareRow',
            },
              React.createElement('div', { className: 'dshRemoteModelSharePicker' },
                React.createElement('select', {
                  value: '',
                  disabled: disabled || availableModels.length === 0,
                  autoFocus: true,
                  'aria-label': t('modelShareSelectModels'),
                  onChange: (event: Event) => {
                    const route = (event.target as HTMLSelectElement).value
                    if (route === '') return
                    changeSharedModels(route, true, () => {
                      setDraftRows(current => current.filter(draftId => draftId !== id))
                    })
                  },
                },
                  React.createElement('option', { value: '' }, t('modelShareSelectModels')),
                  ...availableModels.map(([route, model]) =>
                    React.createElement('option', { key: route, value: route }, `${model.name} · ${model.provider}`)),
                ),
                Chevron(React),
              ),
              React.createElement('input', {
                type: 'text',
                value: '',
                disabled: true,
                placeholder: t('modelShareDisplayName'),
                'aria-label': t('modelShareDisplayName'),
              }),
              React.createElement('button', {
                type: 'button',
                className: 'dshRemoteAcpRemoveBtn',
                disabled,
                'aria-label': t('close'),
                title: t('close'),
                onClick: () => setDraftRows(current => current.filter(draftId => draftId !== id)),
              }, '×'),
            )),
          ),
        React.createElement('div', { className: 'dshRemoteModelShareAdd' },
          React.createElement('button', {
            type: 'button',
            disabled: disabled || availableModels.length <= draftRows.length,
            onClick: () => {
              const id = nextDraftId.current++
              setDraftRows(current => [...current, id])
            },
          }, React.createElement('span', { 'aria-hidden': true }, '+'), t('modelShareAddModel')),
        ),
      ),
    )

    /** Force an immediate resync of every borrowing source. */
    const refreshSources = (): void => {
      void control<ModelShareView>('modelshare.resync')
        .then(next => applyView(next))
        .catch((reason: unknown) => setError(messageOf(reason, t)))
    }

    // Borrowing: one row per known peer — a switch, and a refresh button so a
    // stale catalog no longer requires toggling the Host off and on again.
    const borrowingRows = React.createElement('div', { className: 'dshRemoteAcpList dshRemoteBorrowList' },
      ...view.peers.map(device => {
        const source = borrower.sources[device.deviceId]
        const status = borrowStatus(device.deviceId, source)
        const connection = connections[device.deviceId]
        const transport = connection?.connected === true ? connection.network?.webRtc?.mode ?? connection.transport : undefined
        const networkLabel = connection === undefined
          ? t(networkError === undefined ? 'remoteNetworkLoading' : 'remoteNetworkUnavailable')
          : connection.connecting === true ? t('connecting')
          : transport === 'LAN' ? t('remoteNetworkLan')
          : transport === 'P2P' ? t('remoteNetworkP2p')
            : transport === 'TURN' ? t('remoteNetworkTurn')
              : transport === 'Relay' ? t('remoteNetworkRelay') : t('modelShareNetworkIdle')
        const detailsOpen = detailHostId === device.deviceId
        const models = source?.enabled === true
          ? view.borrowerDiagnostics.sources.find(entry => entry.hostId === device.deviceId)?.models ?? []
          : []
        return React.createElement('div', {
          key: `borrow-${device.deviceId}`,
          className: 'dshRemoteAcpRow dshRemoteBorrowRow',
        },
          React.createElement('div', { className: 'dshRemoteAcpRowMain' },
            React.createElement('div', { className: 'dshRemoteAcpRowInfo' },
              React.createElement('strong', { className: 'dshRemoteAcpName', title: device.name }, device.name),
              React.createElement('span', {
                className: `dshRemoteBorrowPresence${device.online ? ' isOnline' : device.known ? ' isOffline' : ''}`,
              }, device.online || device.known ? React.createElement('i', { 'aria-hidden': true }) : null,
                device.online ? t('modelShareOnline') : device.known ? t('modelShareOffline') : ''),
              source?.enabled !== true ? null : React.createElement('button', {
                type: 'button',
                className: 'dshRemoteBorrowNetwork',
                title: connection?.connected === true ? t('connectionRouteTitle') : t('modelShareNetworkIdleHint'),
                'aria-label': `${t('connectionRouteTitle')} · ${device.name} · ${networkLabel}`,
                'aria-haspopup': 'dialog',
                'aria-expanded': detailsOpen,
                onClick: (event: MouseEvent) => {
                  detailTrigger.current = event.currentTarget as HTMLElement
                  setDetailHostId(device.deviceId)
                },
              }, React.createElement('span', null, networkLabel),
                React.createElement('svg', { width: 12, height: 12, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
                  React.createElement('path', { d: 'm9 5 7 7-7 7' }))),
              models.length > 0
                ? React.createElement('ul', {
                  className: 'dshRemoteModelShareLabels',
                  'aria-label': t('modelShareModels'),
                }, ...models.map(model => React.createElement('li', { key: model.id }, model.name)))
                : null,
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
          status !== undefined && (status.cls !== '' || models.length === 0)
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

    const detailDevice = view.peers.find(device => device.deviceId === detailHostId)
    const detailConnection = detailHostId === undefined ? undefined : connections[detailHostId]
    const detailEnabled = detailHostId !== undefined && borrower.sources[detailHostId]?.enabled === true
    const connectionDialog = detailDevice === undefined ? null : renderBodyPortal(portal,
      React.createElement('div', {
        className: 'dshRemoteRouteBackdrop',
        role: 'presentation',
        onMouseDown: (event: MouseEvent) => { if (event.target === event.currentTarget) setDetailHostId(undefined) },
      }, React.createElement('section', {
        className: 'dshRemoteRoutePanel',
        ref: detailPanel,
        role: 'dialog',
        'aria-modal': true,
        'aria-label': `${t('connectionRouteTitle')} · ${detailDevice.name}`,
      }, React.createElement('header', null,
        React.createElement('strong', null, `${t('connectionRouteTitle')} · ${detailDevice.name}`),
        React.createElement('button', { type: 'button', 'aria-label': t('close'), onClick: () => setDetailHostId(undefined) }, '×')),
      networkError !== undefined
        ? React.createElement('p', { className: 'dshRemoteError', role: 'alert' }, networkError)
        : !detailEnabled || detailConnection?.connected !== true
          ? React.createElement('p', null, detailConnection?.connecting === true ? t('connecting') : detailEnabled && detailConnection === undefined ? t('remoteNetworkLoading') : t('modelShareNetworkIdleHint'))
          : renderConnectionDetails(React, { ...detailConnection, target: { deviceId: detailDevice.deviceId, name: detailDevice.name } }, t))))

    return React.createElement('div', { className: 'dshRemoteModelShareSections' },
      connectionDialog,
      React.createElement('details', { className: 'dshRemoteAuthorizationSetting dshRemoteAcpSetting dshRemoteModelShareSetting' },
        React.createElement('summary', { className: 'dshRemoteModelShareHeading' },
          React.createElement('div', { className: 'dshRemoteAcpSummaryText' },
            React.createElement('strong', null, t('modelSharing')),
            React.createElement('p', null, t('modelSharingHint')),
          ),
          lendingControls,
          React.createElement('span', { className: 'dshRemoteAcpSummaryMeta' },
            Chevron(React),
          ),
        ),
        lendingRows,
      ),
      React.createElement('details', {
        className: 'dshRemoteAuthorizationSetting dshRemoteAcpSetting dshRemoteModelShareSetting',
        onToggle: (event: Event) => setBorrowingOpen((event.currentTarget as HTMLDetailsElement).open),
      },
        React.createElement('summary', null,
          React.createElement('div', { className: 'dshRemoteAcpSummaryText' },
            React.createElement('strong', null, t('modelShareBorrowing')),
            React.createElement('p', null, t('modelShareBorrowingHint')),
          ),
          React.createElement('span', { className: 'dshRemoteAcpSummaryMeta' },
            Chevron(React),
          ),
        ),
        borrowingRows,
      ),
      error !== undefined ? React.createElement('p', { className: 'dshRemoteError', role: 'alert' }, error) : null,
    )
  }
}
