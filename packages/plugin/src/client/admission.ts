import type { Translate } from '../client-locale.js'
import type { RemoteAdmissionRequestView } from '../admission-ui-contract.js'
import type { ClientReact } from './types.js'

/**
 * Local desktop prompt for the Host post-Noise admission gate. It is rendered
 * beside the existing connection progress and feeds only opaque status plus the
 * loopback response endpoint; the password exists only in this input's state
 * until an explicit submission.
 */
export function createAdmissionPrompt(React: ClientReact) {
  return function AdmissionPrompt(props: {
    request: RemoteAdmissionRequestView | undefined
    control: <T>(endpoint: string, payload?: unknown) => Promise<T>
    t: Translate
  }): unknown {
    const { request, t } = props
    const [password, setPassword] = React.useState('')
    const [remember, setRemember] = React.useState(false)
    const [busy, setBusy] = React.useState(false)
    const [error, setError] = React.useState<string | undefined>(undefined)

    React.useEffect(() => {
      setPassword('')
      setRemember(false)
      setBusy(false)
      setError(undefined)
    }, [request?.requestId, request?.stage])

    if (request === undefined) return null

    const respond = async (payload: Record<string, unknown>): Promise<void> => {
      if (busy) return
      setBusy(true)
      setError(undefined)
      try {
        await props.control('client.admission.respond', { requestId: request.requestId, ...payload })
      } catch {
        setError(t('admissionRequestFailed'))
      } finally {
        setPassword('')
        setBusy(false)
      }
    }
    const submitPassword = (): void => {
      if (password.length === 0) return
      void respond({ action: 'password', password, remember: request.canRemember && remember })
    }
    const askApproval = (): void => { void respond({ action: 'approval' }) }
    const cancel = (): void => { void respond({ action: 'cancel' }) }

    const passwordInput = React.createElement('input', {
      type: 'password',
      value: password,
      disabled: busy,
      autoComplete: 'off',
      placeholder: t('admissionPasswordPlaceholder'),
      'aria-label': t('admissionPassword'),
      onChange: (event: { target: { value: string } }) => setPassword(event.target.value),
    })
    const rememberInput = request.canRemember
      ? React.createElement('label', null,
        React.createElement('input', {
          type: 'checkbox',
          checked: remember,
          disabled: busy,
          onChange: (event: { target: { checked: boolean } }) => setRemember(event.target.checked),
        }), ' ', t('admissionRemember'))
      : React.createElement('p', { className: 'dshRemoteHint' }, t('admissionRememberUnavailable'))
    const errorNotice = error === undefined ? null : React.createElement('p', { role: 'alert', className: 'dshRemoteError' }, error)
    const rejectedNotice = request.tokenRejected
      ? React.createElement('p', { role: 'status', className: 'dshRemotePairingCodeWarning' }, t('admissionTokenRejected'))
      : null

    let body: unknown
    if (request.stage === 'waiting-approval') {
      body = React.createElement('div', null,
        React.createElement('p', { role: 'status', 'aria-live': 'polite' },
          React.createElement('span', { className: 'dshRemoteLoginSpinner', 'aria-hidden': true }), ' ', t('admissionWaitingApproval')),
        React.createElement('button', { type: 'button', className: 'dshRemoteDiscard', disabled: busy, onClick: cancel }, t('admissionCancel')))
    } else if (request.stage === 'submitting') {
      body = React.createElement('p', { role: 'status', 'aria-live': 'polite' },
        React.createElement('span', { className: 'dshRemoteLoginSpinner', 'aria-hidden': true }), ' ', t('admissionSubmitting'))
    } else {
      body = React.createElement('div', null,
        React.createElement('p', null, t(request.stage === 'choose' ? 'admissionChoose' : 'admissionPasswordPrompt')),
        request.password ? React.createElement('div', { className: 'dshRemoteLogin' }, passwordInput, rememberInput) : null,
        React.createElement('div', { className: 'dshRemotePairingActions' },
          request.password ? React.createElement('button', {
            type: 'button',
            className: 'dshRemoteSave',
            disabled: busy || password.length === 0,
            onClick: submitPassword,
          }, t(request.stage === 'choose' ? 'admissionUsePassword' : 'admissionSubmit')) : null,
          request.stage === 'choose' && request.approval ? React.createElement('button', {
            type: 'button',
            className: 'dshRemoteDiscard',
            disabled: busy,
            onClick: askApproval,
          }, t('admissionRequestApproval')) : null,
          React.createElement('button', { type: 'button', className: 'dshRemoteDiscard', disabled: busy, onClick: cancel }, t('admissionCancel'))))
    }
    return React.createElement('section', {
      className: 'dshRemotePairing dshRemoteAdmission',
      role: 'group',
      'aria-label': t('admissionTitle'),
    },
    React.createElement('strong', null, t('admissionTitle')),
    React.createElement('p', null, t('admissionRequestFrom', { name: request.hostName.trim() === '' ? request.targetDeviceId : request.hostName })),
    rejectedNotice,
    body,
    errorNotice)
  }
}
