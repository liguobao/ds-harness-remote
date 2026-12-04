/**
 * [model-sharing] Settings section for lending and borrowing models.
 *
 * A lending **rule** is one unit: a set of model routes (`provider::model`,
 * possibly across providers, plus `provider::*` wildcards) and the devices it
 * applies to. The provider is a property of each route, never the rule's
 * skeleton.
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
      enabled: boolean
      allowedDevices: string[]
      rules: Array<{ models: string[]; devices: string[] }>
      maxConcurrent: number
    }
    borrower: {
      sources: Record<string, { enabled: boolean; models: string[]; hostName?: string }>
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
    // Draft form: one flat picker across every provider's models, plus the
    // device scope of the rule being built or edited.
    const [draftModels, setDraftModels] = React.useState<string[]>([])
    const [draftDevices, setDraftDevices] = React.useState<string[]>([])
    const [draftAnyDevice, setDraftAnyDevice] = React.useState(true)
    /** Index of the rule currently being edited; undefined when composing. */
    const [editingIndex, setEditingIndex] = React.useState<number | undefined>(undefined)
    const [concurrencyDraft, setConcurrencyDraft] = React.useState<string | undefined>(undefined)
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

    const toggleDraftModel = (route: string): void => {
      setDraftModels(current => current.includes(route)
        ? current.filter(id => id !== route)
        : [...current, route])
    }

    const toggleDraftDevice = (deviceId: string): void => {
      setDraftDevices(current => current.includes(deviceId)
        ? current.filter(id => id !== deviceId)
        : [...current, deviceId])
    }

    const resetDraft = (): void => {
      setDraftModels([])
      setDraftDevices([])
      setDraftAnyDevice(true)
      setEditingIndex(undefined)
    }

    /** Save the draft: insert as a new rule or replace the edited one. */
    const saveRule = (): void => {
      if (view === undefined || draftModels.length === 0) return
      enqueue(current => {
        const rules = [...current.host.rules]
        const rule = {
          models: [...draftModels],
          devices: draftAnyDevice || draftDevices.length === 0 ? [] : [...draftDevices],
        }
        if (editingIndex !== undefined && editingIndex < rules.length) {
          rules[editingIndex] = rule
        } else {
          rules.push(rule)
        }
        return { ...current, host: { ...current.host, rules, enabled: true } }
      })
      resetDraft()
    }

    const startEdit = (index: number): void => {
      const rule = view?.store.host.rules[index]
      if (rule === undefined) return
      setDraftModels([...rule.models])
      setDraftDevices([...rule.devices])
      setDraftAnyDevice(rule.devices.length === 0)
      setEditingIndex(index)
    }

    const removeRule = (index: number): void => {
      if (view === undefined) return
      if (editingIndex === index) resetDraft()
      patchHost({ rules: view.store.host.rules.filter((_, i) => i !== index) })
    }

    const label = (device: ModelShareView['peers'][number]): string =>
      `${device.name}${device.online ? ` · ${t('modelShareOnline')}` : device.known ? ` · ${t('modelShareOffline')}` : ''}`

    const peerName = (deviceId: string): string =>
      view?.peers.find(device => device.deviceId === deviceId)?.name ?? deviceId

    /** Human summary of one rule: which models, for which devices. */
    const ruleSummary = (rule: ModelShareView['store']['host']['rules'][number]): string[] => {
      const models = rule.models.map(route => {
        const separator = route.indexOf(ROUTE_SEPARATOR)
        const provider = route.slice(0, separator)
        const model = route.slice(separator + ROUTE_SEPARATOR.length)
        const providerName = view?.localProviders.find(candidate => candidate.id === provider)?.name ?? provider
        if (model === '*') return `${providerName}: ${t('modelShareAllModels')}`
        const modelName = view?.localProviders
          .find(candidate => candidate.id === provider)?.models
          .find(candidate => candidate.id === model)?.name
        return `${providerName} / ${modelName ?? model}`
      })
      return [
        models.join(', '),
        rule.devices.length === 0 ? t('modelShareAnyDevice') : rule.devices.map(peerName).join(', '),
      ]
    }

    /**
     * Status line for one borrowing source, mirroring what the Host's
     * `describe()` diagnostics observed during the last borrower sync.
     */
    const borrowStatus = (deviceId: string, source: { enabled: boolean; models: string[]; hostName?: string } | undefined):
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
          // The Host answered `enabled: false`: either its master switch is
          // off or no rule covers this device. Both need the lender to act.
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
    const selectedCount = draftModels.length
    const modelsSummary = selectedCount === 0
      ? t('modelShareSelectModelsHint')
      : t('modelShareSelectedCount', { count: selectedCount })
    const devicesSummary = draftAnyDevice || draftDevices.length === 0
      ? t('modelShareAnyDevice')
      : t('modelShareSelectedCount', { count: draftDevices.length })
    const deviceSummaryLine = `${t('modelShareDevice')}: ${devicesSummary}`
    const modelSummaryLine = `${t('modelShareModels')}: ${modelsSummary}`

    // Lending: concurrency, the rule list, and the add/edit form.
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
              max: 16,
              // Local draft so typing does not persist every keystroke.
              value: concurrencyDraft ?? String(host.maxConcurrent),
              disabled,
              'aria-label': t('modelShareMaxConcurrent'),
              onChange: (event: Event) => setConcurrencyDraft((event.target as HTMLInputElement).value),
              onBlur: (event: Event) => {
                const raw = Number((event.target as HTMLInputElement).value)
                const clamped = Math.min(16, Math.max(1, Number.isFinite(raw) ? Math.trunc(raw) : 1))
                setConcurrencyDraft(undefined)
                if (clamped !== host.maxConcurrent) patchHost({ maxConcurrent: clamped })
              },
            }),
          ),
        ),
        React.createElement('p', { className: 'dshRemoteAcpDiag' }, t('modelShareRuleAnyDeviceHint')),
      ),
      ...host.rules.map((rule, index) => React.createElement('div', {
        key: `rule-${index}`,
        className: 'dshRemoteModelShareGrantEntry',
      },
        React.createElement('span', null, ruleSummary(rule).join(' · ')),
        React.createElement('div', { className: 'dshRemoteAcpRowActions' },
          React.createElement('button', {
            type: 'button',
            className: 'dshRemoteAcpActionBtn',
            disabled,
            'aria-label': `${t('modelShareEdit')} #${index + 1}`,
            onClick: () => startEdit(index),
          }, t('modelShareEdit')),
          React.createElement('button', {
            type: 'button',
            className: 'dshRemoteAcpRemoveBtn',
            disabled,
            'aria-label': `${t('modelShareRemove')} #${index + 1}`,
            onClick: () => removeRule(index),
          }, t('modelShareRemove')),
        ),
      )),
      host.rules.length === 0
        ? React.createElement('p', { className: 'dshRemoteAcpDiag' }, t('modelShareNoGrants'))
        : null,
      React.createElement('div', { className: 'dshRemoteAcpAddForm' },
        React.createElement('div', { className: 'dshRemoteAcpAddInputs' },
          React.createElement('button', {
            type: 'button',
            className: 'dshRemoteAcpAddTrigger',
            disabled: disabled || draftModels.length === 0,
            onClick: saveRule,
          }, editingIndex !== undefined ? t('modelShareSaveEdit') : t('modelShareAddGrant')),
          draftModels.length > 0 || draftDevices.length > 0 || editingIndex !== undefined
            ? React.createElement('button', {
              type: 'button',
              className: 'dshRemoteAcpAddTrigger',
              disabled,
              onClick: resetDraft,
            }, t('modelShareClearDraft'))
            : null,
        ),
        // One flat picker: every provider's models under provider headings,
        // all selectable in a single pass. The heading checkbox adds that
        // provider's wildcard route (all current models).
        React.createElement('details', { className: 'dshRemoteModelSharePicker' },
          React.createElement('summary', null, modelSummaryLine),
          React.createElement('div', { className: 'dshRemoteModelSharePickerList', role: 'group', 'aria-label': t('modelShareModels') },
            ...view.localProviders.map(provider => {
              const wildcard = `${provider.id}${ROUTE_SEPARATOR}*`
              return React.createElement('div', { key: `prov-${provider.id}`, className: 'dshRemoteModelShareProviderGroup' },
                React.createElement('label', { className: 'dshRemoteModelShareProviderHeading' },
                  React.createElement('input', {
                    type: 'checkbox',
                    checked: draftModels.includes(wildcard),
                    disabled,
                    'aria-label': `${t('modelShareAllModels')}: ${provider.name ?? provider.id}`,
                    onChange: () => toggleDraftModel(wildcard),
                  }),
                  React.createElement('strong', null, provider.name ?? provider.id)),
                ...provider.models.map(model => {
                  const route = `${provider.id}${ROUTE_SEPARATOR}${model.id}`
                  return React.createElement('label', { key: `model-${route}` },
                    React.createElement('input', {
                      type: 'checkbox',
                      checked: draftModels.includes(route) || draftModels.includes(wildcard),
                      // The provider wildcard supersedes its individual boxes.
                      disabled: disabled || draftModels.includes(wildcard),
                      'aria-label': `${provider.name ?? provider.id} / ${model.name ?? model.id}`,
                      onChange: () => toggleDraftModel(route),
                    }),
                    model.name ?? model.id)
                }),
              )
            }),
          ),
        ),
        // Collapsible multi-device selection; empty means every peer.
        React.createElement('details', { className: 'dshRemoteModelSharePicker' },
          React.createElement('summary', null, deviceSummaryLine),
          React.createElement('div', { className: 'dshRemoteModelSharePickerList', role: 'group', 'aria-label': t('modelShareDevice') },
            React.createElement('label', null,
              React.createElement('input', {
                type: 'checkbox',
                checked: draftAnyDevice,
                disabled,
                'aria-label': t('modelShareAnyDevice'),
                onChange: (event: Event) => setDraftAnyDevice((event.target as HTMLInputElement).checked),
              }),
              t('modelShareAnyDevice')),
            ...view.peers.map(device => React.createElement('label', { key: `device-${device.deviceId}` },
              React.createElement('input', {
                type: 'checkbox',
                checked: draftDevices.includes(device.deviceId),
                disabled: disabled || draftAnyDevice,
                'aria-label': label(device),
                onChange: () => toggleDraftDevice(device.deviceId),
              }),
              label(device))),
          ),
        ),
      ),
    )

    // Borrowing: one row per known peer, with a sync status line underneath.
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
              React.createElement('strong', { className: 'dshRemoteAcpName' }, label(device)),
              React.createElement('p', null,
                `${t('modelShareBorrowFrom')} ${device.name}`),
            ),
            React.createElement('input', {
              type: 'checkbox',
              role: 'switch',
              className: 'dshRemoteSwitch',
              checked: source?.enabled ?? false,
              'aria-checked': source?.enabled ?? false,
              disabled,
              'aria-label': `${t('modelShareBorrowFrom')}: ${label(device)}`,
              onChange: () => {
                const sources = { ...borrower.sources }
                sources[device.deviceId] = {
                  enabled: !(source?.enabled ?? false),
                  models: source?.models ?? [],
                  hostName: source?.hostName ?? device.name,
                }
                patchSources(sources)
              },
            }),
          ),
          status !== undefined
            ? React.createElement('p', {
              className: `dshRemoteAcpDiag${status.cls}`,
              role: status.cls === '' ? 'status' : 'alert',
            }, status.text)
            : null,
        )
      }),
      Object.keys(borrower.sources).length === 0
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
            React.createElement('span', { className: 'dshRemoteAcpCountText' }, String(host.rules.length)),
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
