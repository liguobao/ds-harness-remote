import { afterEach, describe, expect, it, vi } from 'vitest'
import { ControlRouteUnavailableError } from '../src/client/control-result.js'
import { createRemotePluginOptions } from '../src/client/settings.js'
import type { ClientReact } from '../src/client/types.js'

function createTestHarness() {
  let stateSlots: any[] = []
  let stateIndex = 0
  let prevDeps: any[][] = []
  let effectCleanups: Array<(() => void) | void> = []
  let effectIndex = 0

  const React: ClientReact = {
    Fragment: Symbol('Fragment'),
    createElement(type: any, props: any, ...children: any[]) {
      return { type, props: props || {}, children }
    },
    useEffect(effect: any, deps?: any[]) {
      const slot = effectIndex++
      const oldDeps = prevDeps[slot]
      const hasChanged = !oldDeps || !deps || deps.some((d, i) => !Object.is(d, oldDeps[i]))
      if (hasChanged) {
        if (typeof effectCleanups[slot] === 'function') effectCleanups[slot]!()
        prevDeps[slot] = deps || []
        effectCleanups[slot] = effect()
      }
    },
    useCallback(cb: any) { return cb },
    useMemo(factory: any) { return factory() },
    useRef(initial: any) {
      const slot = stateIndex++
      if (stateSlots[slot] === undefined) stateSlots[slot] = { current: initial }
      return stateSlots[slot]
    },
    useState(initial: any) {
      const slot = stateIndex++
      if (stateSlots[slot] === undefined) stateSlots[slot] = typeof initial === 'function' ? initial() : initial
      const setState = (val: any) => {
        stateSlots[slot] = typeof val === 'function' ? val(stateSlots[slot]) : val
      }
      return [stateSlots[slot], setState]
    },
    useSyncExternalStore(_subscribe: any, getSnapshot: any) {
      return typeof getSnapshot === 'function' ? getSnapshot() : undefined
    },
  }

  return {
    React,
    resetRender: () => { stateIndex = 0; effectIndex = 0 },
    unmount: () => {
      for (const cleanup of effectCleanups) if (typeof cleanup === 'function') cleanup()
      effectCleanups = []
      stateSlots = []
      prevDeps = []
    },
  }
}

function findElement(node: any, predicate: (node: any) => boolean): any {
  if (!node || typeof node !== 'object') return null
  if (predicate(node)) return node
  for (const child of Array.isArray(node.children) ? node.children : []) {
    const found = findElement(child, predicate)
    if (found) return found
  }
  return null
}

describe('local composer key setting without the Host control route (#783)', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('stays visible and saves while settings.get reports ControlRouteUnavailableError', async () => {
    const { React, resetRender, unmount } = createTestHarness()
    const composerKeys = {
      read: () => 'enter-send' as const,
      subscribe: () => () => {},
      publish: vi.fn(),
    }
    let settingsAttempts = 0
    const control = vi.fn(async (endpoint: string) => {
      if (endpoint === 'settings.get') {
        settingsAttempts += 1
        if (settingsAttempts === 1) throw new ControlRouteUnavailableError('control route unavailable')
        return {
          config: { serverUrl: 'https://example.test', terminal: { enabled: true }, sidebar: { entry: 'standard' } },
          writable: true,
          associations: {},
        }
      }
      if (endpoint === 'status') return undefined
      return {}
    })
    const Component = createRemotePluginOptions(React) as any
    const props = {
      control,
      statusFeed: { subscribe: () => () => {}, getSnapshot: () => undefined },
      t: (key: string) => key,
      view: 'page',
      composerKeys,
    }
    const render = () => {
      resetRender()
      return Component(props)
    }

    try {
      render()
      await new Promise(resolve => setTimeout(resolve, 0))
      const tree = render()
      expect(findElement(tree, node => node.props?.className === 'dshRemoteSettingsState'
        && node.children?.[0] === 'remoteControlUnavailable')).toBeTruthy()
      const select = findElement(tree, node => node.type === 'select'
        && node.props?.['aria-label'] === 'composerKeys')
      expect(select).toBeTruthy()
      select.props.onChange({ target: { value: 'enter-newline' } })
      expect(composerKeys.publish).toHaveBeenCalledWith('enter-newline')

      const nextTree = render()
      const nextSelect = findElement(nextTree, node => node.type === 'select'
        && node.props?.['aria-label'] === 'composerKeys')
      expect(nextSelect.props.value).toBe('enter-newline')
      expect(findElement(nextTree, node => node.props?.role === 'status'
        && node.children?.[0] === 'composerKeysSaved')).toBeTruthy()
      expect(findElement(nextTree, node => node.props?.className === 'dshRemoteSettingsState'
        && node.children?.[0] === 'remoteControlUnavailable')).toBeTruthy()

      await new Promise(resolve => setTimeout(resolve, 1_150))
      const recoveredTree = render()
      expect(settingsAttempts).toBeGreaterThanOrEqual(2)
      expect(findElement(recoveredTree, node => node.props?.className === 'dshRemoteSettingsState'
        && node.children?.[0] === 'remoteControlUnavailable')).toBeFalsy()
      expect(findElement(recoveredTree, node => node.props?.className === 'dshRemoteHostIdentity')).toBeTruthy()
    } finally {
      unmount()
    }
  })
})
