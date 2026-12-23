import { afterEach, describe, expect, it, vi } from 'vitest'
import { createHostAdmissionSection } from '../src/client/host-admission.js'
import { createRemotePluginOptions } from '../src/client/settings.js'
import type { ClientReact } from '../src/client/types.js'

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}
function sameDeps(previous: unknown[] | undefined, next: unknown[] | undefined): boolean {
  return previous !== undefined && next !== undefined && previous.length === next.length
    && previous.every((value, index) => Object.is(value, next[index]))
}

function createHarness() {
  const slots: Array<Record<string, any>> = []
  let hook = 0
  let effects: Array<() => void> = []
  const React: ClientReact = {
    Fragment: Symbol('Fragment'),
    createElement(type: unknown, props?: Record<string, unknown> | null, ...children: unknown[]) {
      return { type, props: props ?? {}, children }
    },
    useEffect(effect, deps) {
      const index = hook++
      effects.push(() => {
        const previous = slots[index]
        if (previous !== undefined && deps !== undefined && sameDeps(previous.deps, deps)) return
        if (typeof previous?.cleanup === 'function') previous.cleanup()
        slots[index] = { deps, cleanup: effect() }
      })
    },
    useCallback(callback, deps) {
      const index = hook++
      const previous = slots[index]
      if (previous !== undefined && sameDeps(previous.deps, deps)) return previous.value
      slots[index] = { deps, value: callback }
      return callback
    },
    useMemo(factory, deps) {
      const index = hook++
      const previous = slots[index]
      if (previous !== undefined && sameDeps(previous.deps, deps)) return previous.value
      const value = factory()
      slots[index] = { deps, value }
      return value
    },
    useRef(initial) {
      const index = hook++
      slots[index] ??= { current: initial }
      return slots[index] as { current: typeof initial }
    },
    useState(initial) {
      const index = hook++
      if (slots[index] === undefined) slots[index] = { value: typeof initial === 'function' ? (initial as () => unknown)() : initial }
      const slot = slots[index]!
      return [slot.value, (value: unknown) => { slot.value = typeof value === 'function' ? value(slot.value) : value }]
    },
    useSyncExternalStore(_subscribe, getSnapshot) { return getSnapshot() },
  }
  const mount = (component: () => unknown) => {
    const render = (): any => {
      hook = 0
      effects = []
      const tree = component()
      for (const flush of effects) flush()
      return tree
    }
    return { render, unmount: () => { for (const slot of slots) if (typeof slot?.cleanup === 'function') slot.cleanup() } }
  }
  return { React, mount }
}

function findElement(node: any, predicate: (value: any) => boolean): any {
  if (!node || typeof node !== 'object') return undefined
  if (Array.isArray(node)) {
    for (const child of node) { const found = findElement(child, predicate); if (found !== undefined) return found }
    return undefined
  }
  if (predicate(node)) return node
  if (node.children) { for (const child of node.children) { const found = findElement(child, predicate); if (found !== undefined) return found } }
  return undefined
}
async function settle(render: () => any, predicate: (tree: any) => boolean, timeoutMs = 2_000): Promise<any> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 0))
    const tree = render()
    if (predicate(tree)) return tree
  }
  throw new Error('UI did not settle')
}
const t = ((key: string) => key) as any

afterEach(() => { vi.unstubAllGlobals() })

describe('Host admission settings view generation', () => {
  it('clears view/password/pending/busy on scope change and ignores in-flight reads and writes', async () => {
    const { React, mount } = createHarness()
    const HostAdmissionSection = createHostAdmissionSection(React) as any
    const firstGet = deferred<any>()
    const staleRead = deferred<any>()
    const newGet = deferred<any>()
    const oldWrite = deferred<any>()
    let reads = 0
    const control = vi.fn((endpoint: string, payload: any) => {
      if (endpoint === 'host.admission.get') return [firstGet, staleRead, newGet][reads++]!.promise
      if (endpoint === 'host.admission.password.disable') {
        expect(payload).toEqual({ generation: 'admission-1' })
        return oldWrite.promise
      }
      throw new Error(`unexpected control ${endpoint}`)
    })
    let props: any = { control, t, available: true, scope: 'https://old.example.com' }
    const view: any = (policy: string, generation: string, pending: string[] = []) => ({
      generation, policy, passwordEnabled: policy === 'password', approvalEnabled: policy === 'approval',
      passwordConfigured: policy === 'password', passwordEpoch: 'epoch',
      pending: pending.map((id, index) => ({ id, clientDeviceId: id, clientIdentityKey: 'key', connectionId: `connection-${id}`, requestedAt: index, expiresAt: 60_000 + index })),
      tokens: [],
    })
    const ui = () => HostAdmissionSection({ ...props })
    const mounted = mount(ui)
    let tree = mounted.render()
    expect(control).toHaveBeenCalledTimes(1)
    expect(findElement(tree, node => node.children?.includes('hostAdmissionLoading'))).toBeTruthy()
    firstGet.resolve(view('password', 'admission-1', ['old-pending']))
    tree = await settle(mounted.render, value => Boolean(findElement(value, node => node.children?.includes('hostAdmissionPasswordStatus'))))
    const passwordInput = findElement(tree, node => node.type === 'input' && node.props?.type === 'password')
    expect(passwordInput).toBeTruthy()
    passwordInput.props.onChange({ target: { value: 'old typed password' } })
    tree = mounted.render()
    expect(findElement(tree, node => node.type === 'input' && node.props?.type === 'password').props.value).toBe('old typed password')
    expect(findElement(tree, node => node.children?.includes('old-pending'))).toBeTruthy()

    // A read that started before the switch must not repaint either generation.
    findElement(tree, node => node.type === 'button' && node.children?.includes('hostAdmissionRefresh')).props.onClick()
    expect(control).toHaveBeenCalledTimes(2)
    tree = mounted.render()
    const disable = findElement(tree, node => node.type === 'button' && node.children?.includes('hostAdmissionDisablePassword'))
    const oldPasswordSet = findElement(tree, node => node.type === 'button' && node.children?.includes('hostAdmissionChangePassword'))
    disable.props.onClick()
    expect(control).toHaveBeenCalledTimes(3)
    tree = mounted.render()
    expect(findElement(tree, node => node.children?.includes('hostAdmissionBusy'))).toBeTruthy()

    // Saving a new Server disables the old controls before the saved URL changes.
    props = { ...props, available: false }
    tree = mounted.render(); tree = mounted.render()
    expect(findElement(tree, node => node.children?.includes('hostAdmissionBusy'))).toBeUndefined()
    expect(findElement(tree, node => node.type === 'button' && node.children?.includes('hostAdmissionDisablePassword')).props.disabled).toBe(true)
    expect(findElement(tree, node => node.type === 'input' && node.props?.type === 'password').props.disabled).toBe(true)
    // Even invoking captured old password set/disable handlers directly is blocked.
    disable.props.onClick()
    oldPasswordSet.props.onClick()
    expect(control).toHaveBeenCalledTimes(3)
    staleRead.resolve(view('password', 'admission-1', ['stale-read']))
    await Promise.resolve(); await Promise.resolve()
    tree = mounted.render()
    expect(findElement(tree, node => node.children?.includes('stale-read'))).toBeUndefined()
    expect(findElement(tree, node => node.children?.includes('hostAdmissionPasswordStatus'))).toBeTruthy()

    // savedServerUrl changed: clear old view, typed password, pending/busy/notice immediately.
    props = { ...props, available: true, scope: 'https://new.example.com' }
    tree = mounted.render()
    tree = mounted.render()
    expect(control).toHaveBeenCalledTimes(4)
    expect(findElement(tree, node => node.children?.includes('hostAdmissionLoading'))).toBeTruthy()
    expect(findElement(tree, node => node.type === 'input' && node.props?.type === 'password').props.value).toBe('')
    expect(findElement(tree, node => node.children?.includes('old-pending'))).toBeUndefined()
    expect(findElement(tree, node => node.children?.includes('hostAdmissionBusy'))).toBeUndefined()
    expect(findElement(tree, node => node.children?.includes('hostAdmissionSaved'))).toBeUndefined()

    oldWrite.resolve(view('disabled', 'admission-1', []))
    await Promise.resolve(); await Promise.resolve()
    tree = mounted.render()
    expect(findElement(tree, node => node.children?.includes('hostAdmissionPasswordStatus'))).toBeUndefined()
    expect(findElement(tree, node => node.children?.includes('hostAdmissionSaved'))).toBeUndefined()
    expect(findElement(tree, node => node.type === 'input' && node.props?.type === 'password').props.value).toBe('')
    expect(findElement(tree, node => node.children?.includes('hostAdmissionBusy'))).toBeUndefined()

    newGet.resolve(view('approval', 'admission-2', ['new-pending']))
    tree = await settle(mounted.render, value => Boolean(findElement(value, node => node.children?.includes('hostAdmissionApprovalStatus'))))
    expect(findElement(tree, node => node.children?.includes('new-pending'))).toBeTruthy()
    expect(findElement(tree, node => node.children?.includes('old-pending'))).toBeUndefined()
    expect(findElement(tree, node => node.children?.includes('hostAdmissionSaved'))).toBeUndefined()
    expect(findElement(tree, node => node.type === 'input' && node.props?.type === 'password').props.value).toBe('')
    mounted.unmount()
  })

  it('remounts the admission view with a new key and suspends it while settings.server.set is pending', async () => {
    const { React, mount } = createHarness()
    vi.stubGlobal('window', { requestAnimationFrame: vi.fn(), cancelAnimationFrame: vi.fn(), addEventListener: vi.fn(), removeEventListener: vi.fn(), setInterval: vi.fn(), clearInterval: vi.fn() })
    vi.stubGlobal('document', { documentElement: { classList: { toggle: vi.fn(), remove: vi.fn() } } })
    let settings: any = { config: { serverUrl: 'https://old.example.com', terminal: { enabled: false } }, writable: true, associations: {} }
    const serverSet = deferred<any>()
    const control = vi.fn((endpoint: string, payload?: any) => {
      if (endpoint === 'settings.get') return Promise.resolve(settings)
      if (endpoint === 'settings.server.set') return serverSet.promise
      if (endpoint === 'status') return Promise.resolve({ mode: 'local', available: true, serverUrl: settings.config.serverUrl, hostAuthorizationAvailable: true, host: { online: false } })
      if (endpoint === 'client.account.providers') return Promise.resolve([])
      if (endpoint === 'host.admission.get') return Promise.resolve({ generation: 'admission-1', policy: 'disabled', passwordEnabled: false, approvalEnabled: false, passwordConfigured: false, passwordEpoch: 'epoch', pending: [], tokens: [] })
      if (endpoint === 'devices') return Promise.resolve([])
      return Promise.resolve({})
    })
    const listeners = new Set<(status: any) => void>()
    const props: any = {
      control, t, view: 'page', wide: true,
      statusFeed: { subscribe: (listener: (next: any) => void) => { listeners.add(listener); return () => { listeners.delete(listener) } }, getSnapshot: () => undefined },
      sidebarEntry: { read: () => 'standard', subscribe: () => () => {}, publish: () => {} },
    }
    const Options = createRemotePluginOptions(React) as any
    const mounted = mount(() => Options(props))
    const admissionNode = (tree: any): any => findElement(tree, node => typeof node.type === 'function' && node.type.name === 'HostAdmissionSection')
    let tree = await settle(mounted.render, value => admissionNode(value) !== undefined)
    expect(admissionNode(tree).props).toMatchObject({ key: 'host-admission:https://old.example.com', scope: 'https://old.example.com', available: true })

    findElement(tree, node => node.props?.['aria-controls'] === 'dsh-remote-inline-signin').props.onClick()
    tree = await settle(mounted.render, value => findElement(value, node => node.props?.className === 'dshRemoteServiceAddressEdit') !== undefined)
    findElement(tree, node => node.props?.className === 'dshRemoteServiceAddressEdit').props.onClick()
    tree = mounted.render()
    findElement(tree, node => node.type === 'input' && node.props?.type === 'url').props.onChange({ target: { value: 'https://new.example.com' } })
    tree = mounted.render()
    findElement(tree, node => node.type === 'form' && node.props?.className === 'dshRemoteLoginServer').props.onSubmit({ preventDefault() {} })
    tree = mounted.render()
    expect(control).toHaveBeenCalledWith('settings.server.set', { serverUrl: 'https://new.example.com' })
    expect(admissionNode(tree).props).toMatchObject({ key: 'host-admission:https://old.example.com', scope: 'https://old.example.com', available: false })

    settings = { ...settings, config: { ...settings.config, serverUrl: 'https://new.example.com' }, applies: 'live' }
    serverSet.resolve(settings)
    tree = await settle(mounted.render, value => admissionNode(value)?.props?.scope === 'https://new.example.com')
    expect(admissionNode(tree).props).toMatchObject({ key: 'host-admission:https://new.example.com', scope: 'https://new.example.com', available: true })
    mounted.unmount()
  })
})
