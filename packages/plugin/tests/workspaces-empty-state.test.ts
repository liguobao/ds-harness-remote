import { afterEach, describe, expect, it, vi } from 'vitest'
import { createRemoteWorkspaceAction } from '../src/client/workspaces.js'
import type { ClientReact } from '../src/client/types.js'

/**
 * Minimal React hook shim, matching the existing workspace component tests.
 * The component receives the host renderer in production, so driving it
 * directly here lets us reproduce the real status-feed/device-discovery
 * ordering without a DOM test stack.
 */
function createReactShim() {
  const state: any[] = []
  const deps: any[][] = []
  const cleanups: Array<(() => void) | void> = []
  let stateIndex = 0
  let effectIndex = 0
  const React: ClientReact = {
    Fragment: Symbol('Fragment'),
    createElement(type: any, props: any, ...children: any[]) {
      return { type, props: props || {}, children }
    },
    useEffect(effect: any, nextDeps?: any[]) {
      const slot = effectIndex++
      const previous = deps[slot]
      if (!previous || !nextDeps || nextDeps.some((value, index) => !Object.is(value, previous[index]))) {
        if (typeof cleanups[slot] === 'function') cleanups[slot]!()
        deps[slot] = nextDeps || []
        cleanups[slot] = effect()
      }
    },
    useCallback: (callback: any) => callback,
    useMemo: (factory: any) => factory(),
    useRef(initial: any) {
      const slot = stateIndex++
      if (state[slot] === undefined) state[slot] = { current: initial }
      return state[slot]
    },
    useState(initial: any) {
      const slot = stateIndex++
      if (state[slot] === undefined) state[slot] = typeof initial === 'function' ? initial() : initial
      return [state[slot], (value: any) => {
        state[slot] = typeof value === 'function' ? value(state[slot]) : value
      }]
    },
    useSyncExternalStore: (_subscribe: any, getSnapshot: any) => getSnapshot(),
  } as ClientReact
  return {
    React,
    resetRender: () => { stateIndex = 0; effectIndex = 0 },
    unmount: () => { for (const cleanup of cleanups.splice(0)) if (typeof cleanup === 'function') cleanup() },
  }
}

function findElement(node: any, predicate: (node: any) => boolean): any {
  if (!node || typeof node !== 'object') return null
  if (predicate(node)) return node
  for (const child of Array.isArray(node) ? node : node.children ?? []) {
    const found = findElement(child, predicate)
    if (found) return found
  }
  return null
}

function emptyText(tree: any): string | undefined {
  const paragraph = findElement(tree, node => node?.type === 'p' && node.props?.role === 'status')
  return paragraph?.children?.find((child: any) => typeof child === 'string')
}

function setupWorkspaceComponent(initialStatus: any) {
  const shim = createReactShim()
  const listeners = new Set<(next: any) => void>()
  let status = initialStatus
  let devices: () => Promise<any[]> = async () => []
  const control = vi.fn(async (endpoint: string) => {
    if (endpoint === 'settings.get') return { config: { sidebar: { entry: 'standard' } } }
    if (endpoint === 'status') return status
    if (endpoint === 'client.authorization.status') return { hasCredentials: true }
    if (endpoint === 'devices') return devices()
    throw new Error(`unexpected control endpoint ${endpoint}`)
  })
  const props = {
    view: 'page',
    wide: true,
    preferredQrProvider: 'zhihu',
    control,
    statusFeed: {
      subscribe: (listener: (next: any) => void) => {
        listeners.add(listener)
        return () => { listeners.delete(listener) }
      },
      getSnapshot: () => undefined,
    },
    subscribeOpen: () => () => undefined,
    sidebarEntry: {
      read: () => 'standard',
      subscribe: () => () => undefined,
      publish: () => undefined,
    },
    t: (key: string) => key,
  }
  const Action = createRemoteWorkspaceAction(shim.React) as any
  const render = () => {
    shim.resetRender()
    return Action(props)
  }
  return {
    action: Action,
    props,
    control,
    render,
    unmount: shim.unmount,
    setDevices: (next: () => Promise<any[]>) => { devices = next },
    pushStatus: (next: any) => {
      status = next
      listeners.forEach(listener => listener(next))
    },
  }
}

const onlineStatus = (lastActiveAt: number) => ({
  mode: 'local',
  available: true,
  serverUrl: 'https://remote.example.test',
  hostAuthorizationAvailable: true,
  clientAuthRequired: false,
  host: {
    configured: true,
    online: true,
    authorized: true,
    reconnecting: false,
    accountRequired: false,
    lastActiveAt,
  },
})

async function waitFor(render: () => any, predicate: (tree: any) => boolean, timeoutMs = 2000) {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    const tree = render()
    if (predicate(tree)) return tree
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  throw new Error('expected workspace UI state did not appear')
}

describe('workspace host discovery empty state', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('does not clear discovery failure on a later online status ping', async () => {
    vi.stubGlobal('window', {
      requestAnimationFrame: vi.fn(),
      cancelAnimationFrame: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      setInterval: vi.fn(),
      clearInterval: vi.fn(),
      setTimeout: (callback: () => void, ms?: number) => setTimeout(callback, ms),
      clearTimeout: (id: number) => clearTimeout(id),
    })
    vi.stubGlobal('document', {
      documentElement: { classList: { toggle: vi.fn(), remove: vi.fn() } },
    })
    const harness = setupWorkspaceComponent(onlineStatus(1000))
    try {
      // First devices read fails as a connection error; discovery is unavailable,
      // and there is no error banner to mask the empty state.
      harness.setDevices(async () => { throw { code: 'CONNECTION_FAILED' } })
      let tree = harness.render()
      findElement(tree, node => node?.props?.className === 'dshRemoteModeButton').props.onClick()
      tree = await waitFor(harness.render, next => emptyText(next) === 'serverUnavailableShort')
      expect(emptyText(tree)).toBe('serverUnavailableShort')

      // A Host status frame (including the periodic ping's lastActiveAt change)
      // must not turn the failed discovery into "only the local host".
      harness.pushStatus(onlineStatus(2000))
      tree = await waitFor(harness.render, next => findElement(next, node => node?.props?.className === 'dshRemotePage') !== null)
      expect(emptyText(tree)).toBe('serverUnavailableShort')
      expect(emptyText(tree)).not.toBe('localOnlineOnly')

      // Once a devices read actually succeeds, the empty state may say so.
      harness.setDevices(async () => [])
      findElement(tree, node => node?.props?.className === 'dshRemotePageRefresh').props.onClick()
      tree = await waitFor(harness.render, next => emptyText(next) === 'localOnlineOnly')
      expect(emptyText(tree)).toBe('localOnlineOnly')
    } finally {
      harness.unmount()
    }
  })

  it('requires a fresh successful devices read after a later discovery failure', async () => {
    vi.stubGlobal('window', {
      requestAnimationFrame: vi.fn(),
      cancelAnimationFrame: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      setInterval: vi.fn(),
      clearInterval: vi.fn(),
      setTimeout: (callback: () => void, ms?: number) => setTimeout(callback, ms),
      clearTimeout: (id: number) => clearTimeout(id),
    })
    vi.stubGlobal('document', {
      documentElement: { classList: { toggle: vi.fn(), remove: vi.fn() } },
    })
    const harness = setupWorkspaceComponent(onlineStatus(1000))
    try {
      let tree = harness.render()
      findElement(tree, node => node?.props?.className === 'dshRemoteModeButton').props.onClick()
      tree = await waitFor(harness.render, next => emptyText(next) === 'localOnlineOnly')

      // Refresh loses discovery: the previously loaded empty state is no longer
      // authoritative, and a status ping cannot restore it.
      harness.setDevices(async () => { throw { code: 'CONNECTION_FAILED' } })
      findElement(tree, node => node?.props?.className === 'dshRemotePageRefresh').props.onClick()
      tree = await waitFor(harness.render, next => emptyText(next) === 'serverUnavailableShort')
      harness.pushStatus(onlineStatus(3000))
      tree = await waitFor(harness.render, next => emptyText(next) === 'serverUnavailableShort')
      expect(emptyText(tree)).toBe('serverUnavailableShort')
    } finally {
      harness.unmount()
    }
  })

  it('does not use the local-only state while the host is unavailable, then loads devices after recovery', async () => {
    vi.stubGlobal('window', {
      requestAnimationFrame: vi.fn(),
      cancelAnimationFrame: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      setInterval: vi.fn(),
      clearInterval: vi.fn(),
      setTimeout: (callback: () => void, ms?: number) => setTimeout(callback, ms),
      clearTimeout: (id: number) => clearTimeout(id),
    })
    vi.stubGlobal('document', {
      documentElement: { classList: { toggle: vi.fn(), remove: vi.fn() } },
    })
    const harness = setupWorkspaceComponent({ ...onlineStatus(1000), available: false })
    try {
      // The status still says the local Host is online and authorized, but the
      // control channel is unavailable and no devices read has succeeded.
      let tree = harness.render()
      findElement(tree, node => node?.props?.className === 'dshRemoteModeButton').props.onClick()
      tree = await waitFor(harness.render, next => emptyText(next) === 'noRemoteHosts')
      expect(emptyText(tree)).toBe('noRemoteHosts')
      expect(emptyText(tree)).not.toBe('localOnlineOnly')
      expect(harness.control.mock.calls.some(([endpoint]) => endpoint === 'devices')).toBe(false)

      // Recover the control channel and complete a real devices read.
      harness.pushStatus(onlineStatus(2000))
      harness.setDevices(async () => [])
      findElement(tree, node => node?.props?.className === 'dshRemotePageRefresh').props.onClick()
      tree = await waitFor(harness.render, next => emptyText(next) === 'localOnlineOnly')
      expect(emptyText(tree)).toBe('localOnlineOnly')
      expect(harness.control.mock.calls.filter(([endpoint]) => endpoint === 'devices')).toHaveLength(1)
    } finally {
      harness.unmount()
    }
  })
})
