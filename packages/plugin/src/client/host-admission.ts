import type { Translate } from '../client-locale.js'
import type { ClientReact } from './types.js'

type Control = <T>(endpoint: string, payload?: unknown) => Promise<T>

interface AdmissionView {
  generation: string
  policy: 'disabled' | 'password' | 'approval' | 'both'
  passwordEnabled: boolean
  approvalEnabled: boolean
  passwordConfigured: boolean
  passwordEpoch: string
  pending: Array<{ id: string; clientDeviceId: string; clientIdentityKey: string; connectionId: string; requestedAt: number; expiresAt: number }>
  tokens: Array<{ tokenId: string; origin: string; clientDeviceId: string; hostDeviceId: string; passwordEpoch: string; createdAt: number }>
}

/** Owner-only loopback management. Remote credentials never pass through this UI. */
export function createHostAdmissionSection(React: ClientReact) {
  return function HostAdmissionSection(props: { control: Control; t: Translate; available?: boolean; scope?: string }): unknown {
    const { control, t, available = true, scope = '' } = props
    const [view, setView] = React.useState<AdmissionView | undefined>(undefined)
    const [open, setOpen] = React.useState(false)
    const [busy, setBusy] = React.useState(false)
    const [password, setPassword] = React.useState('')
    const [error, setError] = React.useState<string | undefined>(undefined)
    const [notice, setNotice] = React.useState<string | undefined>(undefined)
    const mounted = React.useRef(true)
    // Binding changes invalidate every response that started against the old Server/manager.
    const bindingRun = React.useRef(0)
    const readRun = React.useRef(0)
    const busyRef = React.useRef(false)
    const viewRef = React.useRef<AdmissionView | undefined>(undefined)
    const scopeRef = React.useRef(scope)
    const availableRef = React.useRef(available)
    scopeRef.current = scope
    availableRef.current = available

    const valid = (run: number, requestScope: string): boolean => mounted.current
      && availableRef.current && run === bindingRun.current && requestScope === scopeRef.current
    const commit = (next: AdmissionView): void => {
      const previous = viewRef.current
      viewRef.current = next
      setView(next)
      // A replaced manager may reuse the same Server URL (for example identity reset):
      // never carry a typed password or an old confirmation into the new generation.
      if (previous !== undefined && previous.generation !== next.generation) {
        setPassword('')
        setNotice(undefined)
        setError(undefined)
      }
    }

    React.useEffect(() => {
      mounted.current = true
      return () => { mounted.current = false; bindingRun.current += 1; readRun.current += 1 }
    }, [])
    React.useEffect(() => {
      bindingRun.current += 1
      readRun.current += 1
      busyRef.current = false
      viewRef.current = undefined
      setView(undefined)
      setPassword('')
      setBusy(false)
      setError(undefined)
      setNotice(undefined)
      return () => { bindingRun.current += 1; readRun.current += 1 }
    }, [scope])

    const load = React.useCallback(async (): Promise<void> => {
      if (!available) return
      const run = bindingRun.current
      const requestScope = scope
      const sequence = ++readRun.current
      try {
        const next = await control<AdmissionView>('host.admission.get', {})
        if (!valid(run, requestScope) || sequence !== readRun.current) return
        commit(next)
        setError(undefined)
      } catch {
        if (valid(run, requestScope) && sequence === readRun.current) setError(t('hostAdmissionLoadError'))
      }
    }, [available, control, scope, t])

    React.useEffect(() => {
      if (!available) {
        // A switch disables old controls immediately and discards responses already in flight.
        bindingRun.current += 1
        readRun.current += 1
        busyRef.current = false
        setBusy(false)
        return
      }
      void load()
      return () => { bindingRun.current += 1; readRun.current += 1 }
    }, [available, load])

    React.useEffect(() => {
      if (!open || !available || busy || view?.pending.length === 0) return
      let stopped = false
      const timer = setInterval(() => { if (!stopped && !document.hidden && !busyRef.current) void load() }, 1_500)
      return () => { stopped = true; clearInterval(timer) }
    }, [available, busy, load, open, view?.pending.length])

    const change = async (endpoint: string, payload: unknown, clearPassword = false): Promise<void> => {
      if (!availableRef.current || busyRef.current || !mounted.current) return
      const snapshot = viewRef.current
      if (snapshot === undefined || typeof snapshot.generation !== 'string') return
      const run = bindingRun.current
      const requestScope = scopeRef.current
      busyRef.current = true
      readRun.current += 1
      setBusy(true)
      setError(undefined)
      setNotice(undefined)
      try {
        const next = await control<AdmissionView>(endpoint, { ...(payload as Record<string, unknown>), generation: snapshot.generation })
        if (!valid(run, requestScope)) return
        commit(next)
        if (clearPassword) setPassword('')
        setNotice(t('hostAdmissionSaved'))
      } catch {
        if (valid(run, requestScope)) { setError(t('hostAdmissionError')); if (clearPassword) setPassword('') }
      } finally {
        if (mounted.current && run === bindingRun.current && requestScope === scopeRef.current) {
          busyRef.current = false
          setBusy(false)
        }
      }
    }

    const disabled = busy || !available || !mounted.current || view === undefined
    const policyLabel = view === undefined ? t('hostAdmissionLoading')
      : view.policy === 'both' ? t('hostAdmissionBothStatus')
      : view.policy === 'password' ? t('hostAdmissionPasswordStatus')
      : view.policy === 'approval' ? t('hostAdmissionApprovalStatus') : t('hostAdmissionDisabledStatus')
    const canSetPassword = [...password].length >= 12 && new TextEncoder().encode(password).byteLength <= 1024

    return React.createElement('details', {
      className: 'dshRemoteAuthorizationSetting dshRemoteAcpSetting dshRemoteModelShareSetting',
      onToggle: (event: Event) => setOpen((event.currentTarget as HTMLDetailsElement).open),
    },
      React.createElement('summary', { className: 'dshRemoteModelShareHeading' },
        React.createElement('div', { className: 'dshRemoteAcpSummaryText' },
          React.createElement('strong', null, t('hostAdmissionTitle')),
          React.createElement('p', null, t('hostAdmissionHint'))),
        React.createElement('span', { className: 'dshRemoteAcpSummaryMeta' }, policyLabel)),
      React.createElement('div', { className: 'dshRemoteAuthorizationSetting' },
        !available ? React.createElement('p', { className: 'dshRemoteNotice' }, t('hostAdmissionUnavailable')) : null,
        React.createElement('p', { className: 'dshRemoteNotice', role: 'status' }, policyLabel),
        React.createElement('h4', null, t('hostAdmissionPassword')),
        React.createElement('p', null, t('hostAdmissionPasswordHint')),
        React.createElement('input', {
          type: 'password', value: password, autoComplete: 'new-password', disabled,
          minLength: 12, maxLength: 1024, placeholder: t('hostAdmissionPasswordPlaceholder'),
          'aria-label': t('hostAdmissionPassword'),
          onChange: (event: Event) => setPassword((event.target as HTMLInputElement).value),
        }),
        React.createElement('button', {
          type: 'button', className: 'dshRemoteSave', disabled: disabled || !canSetPassword || typeof view?.generation !== 'string',
          onClick: () => void change('host.admission.password.set', { password }, true),
        }, t(view?.passwordEnabled === true ? 'hostAdmissionChangePassword' : 'hostAdmissionSetPassword')),
        view?.passwordEnabled === true ? React.createElement('button', {
          type: 'button', className: 'dshRemoteDiscard', disabled,
          onClick: () => void change('host.admission.password.disable', {}),
        }, t('hostAdmissionDisablePassword')) : null,
        React.createElement('label', null,
          React.createElement('input', {
            type: 'checkbox', role: 'switch', className: 'dshRemoteSwitch', checked: view?.approvalEnabled === true,
            'aria-checked': view?.approvalEnabled === true, disabled: disabled || view === undefined,
            onChange: (event: Event) => void change('host.admission.approval.set', { enabled: (event.target as HTMLInputElement).checked }),
          }), ' ', t('hostAdmissionApproval')),
        React.createElement('p', null, t('hostAdmissionApprovalHint')),
        React.createElement('h4', null, t('hostAdmissionPending')),
        (view?.pending.length ?? 0) === 0 ? React.createElement('p', null, t('hostAdmissionNoPending'))
          : React.createElement('ul', null, ...(view?.pending ?? []).map(item => React.createElement('li', { key: item.id },
            React.createElement('code', { title: item.clientDeviceId }, item.clientDeviceId), ' · ', t('hostAdmissionRequested'), ' ', new Date(item.requestedAt).toLocaleTimeString(), ' · ', t('hostAdmissionExpires'), ' ', new Date(item.expiresAt).toLocaleTimeString(), ' ',
            React.createElement('button', { type: 'button', className: 'dshRemoteSave', disabled, onClick: () => void change('host.admission.approval.approve', { id: item.id }) }, t('hostAdmissionApprove')),
            ' ', React.createElement('button', { type: 'button', className: 'dshRemoteDiscard', disabled, onClick: () => void change('host.admission.approval.reject', { id: item.id }) }, t('hostAdmissionReject'))))),
        React.createElement('h4', null, t('hostAdmissionTokens')),
        (view?.tokens.length ?? 0) === 0 ? React.createElement('p', null, t('hostAdmissionNoTokens'))
          : React.createElement('ul', null, ...(view?.tokens ?? []).map(token => React.createElement('li', { key: token.tokenId },
            React.createElement('code', { title: token.origin }, token.tokenId), ' · ', token.clientDeviceId, ' · ', new Date(token.createdAt).toLocaleString(), ' ',
            React.createElement('button', { type: 'button', className: 'dshRemoteDiscard', disabled, onClick: () => void change('host.admission.token.revoke', { tokenId: token.tokenId }) }, t('hostAdmissionRevoke'))))),
        (view?.tokens.length ?? 0) > 0 ? React.createElement('button', {
          type: 'button', className: 'dshRemoteDiscard', disabled,
          onClick: () => void change('host.admission.tokens.revokeAll', {}),
        }, t('hostAdmissionRevokeAll')) : null,
        error !== undefined ? React.createElement('p', { className: 'dshRemoteError', role: 'alert' }, error) : null,
        notice !== undefined ? React.createElement('p', { className: 'dshRemoteNotice', role: 'status' }, notice) : null,
        React.createElement('button', { type: 'button', className: 'dshRemoteAcpActionBtn', disabled: !available || busy, onClick: () => void load() }, t('hostAdmissionRefresh')),
        busy ? React.createElement('span', { role: 'status' }, t('hostAdmissionBusy')) : null,
      ))
  }
}
