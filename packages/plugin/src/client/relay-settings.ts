import type { Translate } from '../client-locale.js'
import type { ClientReact } from './types.js'

type RelayView = { endpoint: string | null }

export function createRelaySettings(React: ClientReact) {
  const h = React.createElement
  return function RelaySettings({ control, deviceId, disabled, t }: {
    control: <T>(endpoint: string, payload?: unknown) => Promise<T>
    deviceId: string
    disabled: boolean
    t: Translate
  }) {
    const [saved, setSaved] = React.useState<string | null>(null)
    const [address, setAddress] = React.useState('')
    const [secret, setSecret] = React.useState('')
    const [busy, setBusy] = React.useState(true)
    const [result, setResult] = React.useState<'relaySaved' | 'relayError' | undefined>(undefined)
    const apply = ({ endpoint }: RelayView) => {
      setSaved(endpoint)
      setAddress(endpoint?.replace(/^ws:\/\//, '').replace(/\/ws$/, '') ?? '')
      setSecret('')
    }
    React.useEffect(() => {
      let active = true
      void control<RelayView>('settings.relay.get', { deviceId })
        .then(view => { if (active) apply(view) })
        .catch(() => { if (active) setResult('relayError') })
        .finally(() => { if (active) setBusy(false) })
      return () => { active = false }
    }, [deviceId])

    async function save(enabled: boolean) {
      if (busy || disabled) return
      setBusy(true)
      setResult(undefined)
      try {
        const settings = enabled ? { enabled, endpoint: address.trim(), secret } : { enabled }
        apply(await control<RelayView>('settings.relay.set', { deviceId, settings }))
        setResult('relaySaved')
      } catch {
        setResult('relayError')
      } finally {
        setBusy(false)
        setSecret('')
      }
    }

    return h('details', { className: 'dshRemoteRelay', onToggle: (e: Event) => {
      if (!(e.currentTarget as HTMLDetailsElement).open) setSecret('')
    } },
      h('summary', null, h('strong', null, t('relayTitle')), h('span', null, saved ?? t('relayAutomatic'))),
      h('form', { autoComplete: 'off', onSubmit: (e: Event) => { e.preventDefault(); void save(true) } },
        h('p', null, t('relayHint')),
        h('label', null, t('relayAddress'), h('input', {
          type: 'text', value: address, placeholder: 'IPv4:8787', required: true, maxLength: 128,
          disabled: busy || disabled, spellCheck: false, autoCapitalize: 'none',
          onChange: (e: Event) => { setAddress((e.target as HTMLInputElement).value); setResult(undefined) },
        })),
        h('label', null, t('relaySecret'), h('input', {
          type: 'password', value: secret, required: true, autoComplete: 'new-password', minLength: 32, maxLength: 128,
          disabled: busy || disabled, placeholder: t('relaySecretHint'),
          onChange: (e: Event) => { setSecret((e.target as HTMLInputElement).value); setResult(undefined) },
        })),
        h('div', { className: 'dshRemoteRelayActions' },
          h('button', { type: 'submit', disabled: busy || disabled || !address.trim() || !secret }, t('save')),
          saved && h('button', { type: 'button', disabled: busy || disabled, onClick: () => void save(false) }, t('relayDisable'))),
        result && h('p', { role: result === 'relayError' ? 'alert' : 'status' }, t(result))))
  }
}
