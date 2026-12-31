import type { Translate } from '../client-locale.js'
import type { ClientReact } from './types.js'

type RelayView = { endpoint: string | null }

export function createRelaySettings(React: ClientReact) {
  const h = React.createElement
  return function RelaySettings({ control, deviceId, disabled, summary, count, t }: {
    control: <T>(endpoint: string, payload?: unknown) => Promise<T>
    summary: (title: string, hint: string, value: string) => unknown
    count?: number
    deviceId: string
    disabled: boolean
    t: Translate
  }) {
    const [saved, setSaved] = React.useState<string | null>(null)
    const [address, setAddress] = React.useState('')
    const [secret, setSecret] = React.useState('')
    const [custom, setCustom] = React.useState(false)
    const [testing, setTesting] = React.useState(false)
    const [busy, setBusy] = React.useState(true)
    const [result, setResult] = React.useState<'relaySaved' | 'relayError' | 'relaySuccess' | 'relayFailed' | undefined>(undefined)
    const apply = ({ endpoint }: RelayView) => {
      setSaved(endpoint)
      setCustom(!!endpoint)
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

    const locked = busy || disabled || testing
    const same = !!saved && address.trim() === saved.replace(/^ws:\/\//, '').replace(/\/ws$/, '')
    const changed = custom !== !!saved || (custom && (!same || !!secret))
    async function test() {
      if (locked) return
      setTesting(true)
      setResult(undefined)
      try {
        const { reachable } = await control<{ reachable: boolean }>('settings.relay.test', {
          deviceId, settings: { enabled: true, endpoint: address.trim(), secret },
        })
        setResult(reachable ? 'relaySuccess' : 'relayFailed')
      } catch {
        setResult('relayFailed')
      } finally { setTesting(false) }
    }
    return h('details', { className: 'dshRemoteAuthorizationSetting dshRemoteAcpSetting dshRemoteRelay',
      onToggle: (e: Event) => {
        if (!(e.currentTarget as HTMLDetailsElement).open) { setSecret(''); setResult(undefined) }
      } },
      summary(t('networkTitle'), t('networkHint'), t(changed ? 'unsaved' : saved ? 'relayTitle' : 'relayAutomatic')),
      h('form', { autoComplete: 'off', onSubmit: (e: Event) => {
        e.preventDefault()
        if (!locked && (custom ? secret && address.trim() : saved)) void save(custom)
      } },
        h('div', { className: 'dshRemoteRelayChoices' }, ...[false, true].map(value =>
          h('label', { key: String(value) },
            h('input', { type: 'radio', checked: custom === value, name: 'routing', disabled: locked,
              onChange: () => { setCustom(value); setSecret(''); setResult(undefined) } }),
            t(value ? 'relayTitle' : 'relayAutomatic')))),
        custom && h('label', null, t('relayAddress'), h('input', {
          type: 'text', value: address, placeholder: 'IPv4:8787', required: true, maxLength: 128,
          disabled: locked, spellCheck: false, autoCapitalize: 'none',
          onChange: (e: Event) => { setAddress((e.target as HTMLInputElement).value); setResult(undefined) },
        })),
        custom && h('label', null, t('relaySecret'), h('input', {
          type: 'password', value: secret, required: true, autoComplete: 'new-password', minLength: 32, maxLength: 128,
          disabled: locked, placeholder: t(same ? 'relayKeep' : 'relaySecretHint'),
          onChange: (e: Event) => { setSecret((e.target as HTMLInputElement).value); setResult(undefined) },
        })),
        custom && h('p', null, t('relayHint')),
        (custom || saved) && h('div', { className: 'dshRemoteRelayActions' },
          custom && h('button', { type: 'button', disabled: locked || !address.trim() || (!secret && !same),
            onClick: () => void test() }, t(testing ? 'relayTesting' : 'relayTest')),
          h('button', { type: 'submit', disabled: locked || (custom && (!address.trim() || !secret)) }, t(custom ? 'save' : 'relayDisable'))),
        result && h('p', { role: result === 'relayError' || result === 'relayFailed' ? 'alert' : 'status' }, t(result)),
        count !== undefined && h('p', { className: 'dshRemoteRelayLive' }, t('relayLive', { count }))))
  }
}
