/**
 * [model-sharing] Settings section for lending and borrowing models.
 *
 * Extracted as its own factory (like server-notice.ts and pairing.ts) so the
 * already large settings.ts stays small. It reuses the ACP management rows and
 * switches, so it inherits the host theme and the same interaction patterns.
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
      grants: Array<{ deviceId?: string; provider: string; models: string[] }>
      maxConcurrent: number
    }
    borrower: {
      sources: Record<string, { enabled: boolean; models: string[]; hostName?: string }>
    }
  }
  peers: Array<{ deviceId: string; name: string; online: boolean; connected: boolean; known: boolean }>
  localProviders: Array<{ id: string; name?: string; models: Array<{ id: string; name?: string }> }>
  writable: boolean
}

type Control = <T>(endpoint: string, payload?: unknown) => Promise<T>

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
    // Draft forms for adding a grant without mutating the saved policy.
    const [grantDevice, setGrantDevice] = React.useState('')
    const [grantProvider, setGrantProvider] = React.useState('')
    const [grantModels, setGrantModels] = React.useState('')
    const [concurrencyDraft, setConcurrencyDraft] = React.useState<string | undefined>(undefined)
    /**
     * [model-sharing] Serialize writes. Every mutation is applied to the most
     * recently saved store, so rapid toggles can never overwrite each other.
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
    }, [control])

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
          const next = mutate(viewRef.current?.store ?? current.store)
          const result = await control<ModelShareView>('modelshare.set', next)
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

    const toggleAllowedDevice = (deviceId: string): void => {
      if (view === undefined) return
      const current = view.store.host.allowedDevices
      const next = current.includes(deviceId)
        ? current.filter(id => id !== deviceId)
        : [...current, deviceId]
      patchHost({ allowedDevices: next })
    }

    const addGrant = (): void => {
      if (view === undefined || grantProvider.trim() === '') return
      const provider = grantProvider.trim()
      const models = grantModels.split(',').map(item => item.trim()).filter(item => item !== '')
      const grants = [
        ...view.store.host.grants.filter(item => !(item.provider === provider && item.deviceId === (grantDevice.trim() || undefined))),
        {
          ...(grantDevice.trim() === '' ? {} : { deviceId: grantDevice.trim() }),
          provider,
          models,
        },
      ]
      patchHost({ grants })
      setGrantDevice('')
      setGrantProvider('')
      setGrantModels('')
    }

    const removeGrant = (index: number): void => {
      if (view === undefined) return
      patchHost({ grants: view.store.host.grants.filter((_, i) => i !== index) })
    }

    const toggleSource = (deviceId: string, hostName: string): void => {
      if (view === undefined) return
      const sources = { ...view.store.borrower.sources }
      const current = sources[deviceId]
      sources[deviceId] = {
        enabled: !(current?.enabled ?? false),
        models: current?.models ?? [],
        hostName: current?.hostName ?? hostName,
      }
      patchSources(sources)
    }

    const label = (device: ModelShareView['peers'][number]): string =>
      `${device.name}${device.online ? ` · ${t('modelShareOnline')}` : device.known ? ` · ${t('modelShareOffline')}` : ''}`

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

    // Lending: master switch, concurrency, allowlist, grants.
    const lendingRows = React.createElement('div', { className: 'dshRemoteAcpList' },
      React.createElement('div', { className: 'dshRemoteAcpRow' },
        React.createElement('div', { className: 'dshRemoteAcpRowMain' },
          React.createElement('div', { className: 'dshRemoteAcpRowInfo' },
            React.createElement('strong', { className: 'dshRemoteAcpName' }, t('modelShareEnableLending')),
            React.createElement('p', null, t('modelShareLendingHint')),
          ),
          React.createElement('input', {
            type: 'checkbox',
            role: 'switch',
            className: 'dshRemoteSwitch',
            checked: host.enabled,
            'aria-checked': host.enabled,
            disabled,
            'aria-label': t('modelShareEnableLending'),
            onChange: (event: Event) => patchHost({ enabled: (event.target as HTMLInputElement).checked }),
          }),
        ),
      ),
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
      ),
      // Device allowlist: empty means every authorized peer.
      ...view.peers.map(device => React.createElement('div', {
        key: `allow-${device.deviceId}`,
        className: 'dshRemoteAcpRow',
      },
        React.createElement('div', { className: 'dshRemoteAcpRowMain' },
          React.createElement('div', { className: 'dshRemoteAcpRowInfo' },
            React.createElement('strong', { className: 'dshRemoteAcpName' }, label(device)),
          ),
          React.createElement('input', {
            type: 'checkbox',
            role: 'switch',
            className: 'dshRemoteSwitch',
            checked: host.allowedDevices.includes(device.deviceId),
            'aria-checked': host.allowedDevices.includes(device.deviceId),
            disabled,
            'aria-label': `${t('modelShareAllowlist')}: ${label(device)}`,
            onChange: () => toggleAllowedDevice(device.deviceId),
          }),
        ),
      )),
      ...host.grants.map((grant, index) => React.createElement('div', {
        key: `grant-${index}`,
        className: 'dshRemoteAcpRow',
      },
        React.createElement('div', { className: 'dshRemoteAcpRowMain' },
          React.createElement('div', { className: 'dshRemoteAcpRowInfo' },
            React.createElement('strong', { className: 'dshRemoteAcpName' },
              `${grant.provider} · ${grant.models.length === 0 ? t('modelShareAllModels') : grant.models.join(', ')}`),
            React.createElement('p', null, grant.deviceId ?? t('modelShareAnyDevice')),
          ),
          React.createElement('div', { className: 'dshRemoteAcpRowActions' },
            React.createElement('button', {
              type: 'button',
              className: 'dshRemoteAcpRemoveBtn',
              disabled,
              'aria-label': t('modelShareRemove'),
              onClick: () => removeGrant(index),
            }, t('modelShareRemove')),
          ),
        ),
      )),
      host.grants.length === 0
        ? React.createElement('p', { className: 'dshRemoteAcpDiag' }, t('modelShareNoGrants'))
        : null,
      React.createElement('div', { className: 'dshRemoteAcpAddForm' },
        React.createElement('div', { className: 'dshRemoteAcpAddInputs' },
          React.createElement('select', {
            value: grantProvider,
            disabled,
            'aria-label': t('modelShareProvider'),
            onChange: (event: Event) => setGrantProvider((event.target as HTMLSelectElement).value),
          },
            React.createElement('option', { value: '' }, t('modelShareSelectProvider')),
            ...view.localProviders.map(provider => React.createElement('option', {
              key: provider.id,
              value: provider.id,
            }, provider.name ?? provider.id)),
          ),
          React.createElement('input', {
            type: 'text',
            value: grantModels,
            disabled,
            placeholder: t('modelShareSelectModels'),
            'aria-label': t('modelShareModels'),
            onChange: (event: Event) => setGrantModels((event.target as HTMLInputElement).value),
          }),
          React.createElement('button', {
            type: 'button',
            className: 'dshRemoteAcpAddTrigger',
            disabled: disabled || grantProvider === '',
            onClick: addGrant,
          }, t('modelShareAddGrant')),
        ),
        React.createElement('p', { className: 'dshRemoteAcpDiag' },
          `${t('modelShareDevice')}: `,
          React.createElement('select', {
            value: grantDevice,
            disabled,
            'aria-label': t('modelShareDevice'),
            onChange: (event: Event) => setGrantDevice((event.target as HTMLSelectElement).value),
          },
            React.createElement('option', { value: '' }, t('modelShareAnyDevice')),
            ...view.peers.map(device => React.createElement('option', {
              key: device.deviceId,
              value: device.deviceId,
            }, label(device))),
          ),
        ),
      ),
    )

    // Borrowing: one row per known peer.
    const borrowingRows = React.createElement('div', { className: 'dshRemoteAcpList' },
      ...view.peers.map(device => {
        const source = borrower.sources[device.deviceId]
        return React.createElement('div', {
          key: `borrow-${device.deviceId}`,
          className: 'dshRemoteAcpRow',
        },
          React.createElement('div', { className: 'dshRemoteAcpRowMain' },
            React.createElement('div', { className: 'dshRemoteAcpRowInfo' },
              React.createElement('strong', { className: 'dshRemoteAcpName' }, label(device)),
              React.createElement('p', null,
                `${t('modelShareBorrowFrom')} ${device.name} · ${source?.models.length === 0 || source === undefined ? t('modelShareAllModels') : source.models.join(', ')}`),
            ),
            React.createElement('input', {
              type: 'checkbox',
              role: 'switch',
              className: 'dshRemoteSwitch',
              checked: source?.enabled ?? false,
              'aria-checked': source?.enabled ?? false,
              disabled,
              'aria-label': `${t('modelShareBorrowFrom')}: ${label(device)}`,
              onChange: () => toggleSource(device.deviceId, device.name),
            }),
          ),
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
            React.createElement('span', { className: 'dshRemoteAcpCountText' }, String(host.grants.length)),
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
