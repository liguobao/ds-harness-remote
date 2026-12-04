import { createElement } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'

type EffectSlot = {
  fn: () => void | (() => void)
  deps: readonly unknown[] | undefined
  pending: boolean
  cleanup?: () => void
}

type MemoSlot = {
  value: unknown
  deps: readonly unknown[] | undefined
}

type ComponentInstance = {
  id: string
  render: () => unknown
  tree: unknown
  states: unknown[]
  refs: Array<{ current: unknown }>
  effects: Array<EffectSlot | undefined>
  memos: Array<MemoSlot | undefined>
  mounted: boolean
  dirty: boolean
}

const CONTEXT_PROVIDER_TYPE = Symbol('reactHarness.ContextProvider')

const reactHarness = vi.hoisted(() => {
  const instances: ComponentInstance[] = []
  let activeInstance: ComponentInstance | null = null
  let stateIndex = 0
  let refIndex = 0
  let effectIndex = 0
  let memoIndex = 0
  let nextId = 0
  let batchDepth = 0

  function depsChanged(prev: readonly unknown[] | undefined, next: readonly unknown[] | undefined): boolean {
    return prev === undefined
      || next === undefined
      || prev.length !== next.length
      || next.some((dep, i) => !Object.is(dep, prev[i]))
  }

  function requireInstance(hookName: string): ComponentInstance {
    if (activeInstance === null) {
      throw new Error(`${hookName} called outside render`)
    }
    return activeInstance
  }

  function expandTree(node: unknown): unknown {
    if (node === null || node === undefined || typeof node !== 'object') return node
    if (Array.isArray(node)) return node.map(expandTree)
    const el = node as { type?: unknown; props?: Record<string, unknown> }
    if (el.type === CONTEXT_PROVIDER_TYPE && el.props) {
      const ctx = el.props.ctx as { _currentValue: unknown }
      const previous = ctx._currentValue
      ctx._currentValue = el.props.value
      try {
        return expandTree(el.props.children)
      } finally {
        ctx._currentValue = previous
      }
    }
    if (typeof el.type === 'function') {
      const rendered = (el.type as (props: Record<string, unknown>) => unknown)(el.props ?? {})
      return expandTree(rendered)
    }
    if (typeof el.type === 'symbol') {
      return expandTree(el.props?.children)
    }
    if (el.props && 'children' in el.props) {
      return {
        ...el,
        props: {
          ...el.props,
          children: expandTree(el.props.children),
        },
      }
    }
    return el
  }

  function flush() {
    for (let pass = 0; pass < 50; pass += 1) {
      let didWork = false
      for (const inst of [...instances]) {
        if (!inst.mounted || !inst.dirty) continue
        didWork = true
        inst.dirty = false
        activeInstance = inst
        stateIndex = 0
        refIndex = 0
        effectIndex = 0
        memoIndex = 0
        try {
          inst.tree = expandTree(inst.render())
        } finally {
          activeInstance = null
        }
      }

      const pendingEffects: Array<{ inst: ComponentInstance; slot: EffectSlot; prevCleanup?: () => void }> = []
      for (const inst of [...instances]) {
        if (!inst.mounted) continue
        for (const slot of inst.effects) {
          if (slot && slot.pending) {
            didWork = true
            slot.pending = false
            pendingEffects.push({ inst, slot, prevCleanup: slot.cleanup })
          }
        }
      }

      for (const item of pendingEffects) {
        if (!item.inst.mounted) continue
        item.prevCleanup?.()
        item.slot.cleanup = undefined
      }
      for (const item of pendingEffects) {
        if (!item.inst.mounted) continue
        const cleanup = item.slot.fn()
        item.slot.cleanup = typeof cleanup === 'function' ? cleanup : undefined
      }

      if (!didWork && !instances.some(inst => inst.mounted && inst.dirty)) {
        return
      }
    }
    throw new Error('reactHarness.flush exceeded 50 passes')
  }

  function act<T>(fn: () => T): T {
    batchDepth += 1
    try {
      return fn()
    } finally {
      batchDepth -= 1
      if (batchDepth === 0) flush()
    }
  }

  function mount(render: () => unknown): ComponentInstance {
    nextId += 1
    const inst: ComponentInstance = {
      id: `chat-image-${nextId}`,
      render,
      tree: undefined,
      states: [],
      refs: [],
      effects: [],
      memos: [],
      mounted: true,
      dirty: true,
    }
    instances.push(inst)
    act(() => {})
    return inst
  }

  function unmountAll() {
    for (const inst of [...instances]) {
      inst.mounted = false
      inst.dirty = false
      for (const slot of inst.effects) {
        slot?.cleanup?.()
        if (slot) slot.cleanup = undefined
      }
    }
    instances.length = 0
    nextId = 0
    batchDepth = 0
    activeInstance = null
  }

  return {
    mount,
    unmountAll,
    useState<T>(initial: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void] {
      const inst = requireInstance('useState')
      const idx = stateIndex++
      if (!(idx in inst.states)) {
        inst.states[idx] = typeof initial === 'function' ? (initial as () => T)() : initial
      }
      const setState = (next: T | ((prev: T) => T)) => {
        if (!inst.mounted) return
        const prev = inst.states[idx] as T
        const value = typeof next === 'function' ? (next as (p: T) => T)(prev) : next
        if (Object.is(value, prev)) return
        inst.states[idx] = value
        inst.dirty = true
        if (batchDepth === 0) flush()
      }
      return [inst.states[idx] as T, setState]
    },
    useEffect(fn: () => void | (() => void), deps?: readonly unknown[]) {
      const inst = requireInstance('useEffect')
      const idx = effectIndex++
      const prev = inst.effects[idx]
      const changed = prev === undefined || depsChanged(prev.deps, deps)
      if (prev === undefined) {
        inst.effects[idx] = { fn, deps, pending: true }
      } else {
        prev.fn = fn
        prev.deps = deps
        if (changed) prev.pending = true
      }
    },
    useMemo<T>(fn: () => T, deps?: readonly unknown[]): T {
      const inst = requireInstance('useMemo')
      const idx = memoIndex++
      const prev = inst.memos[idx]
      if (prev === undefined || depsChanged(prev.deps, deps)) {
        const value = fn()
        inst.memos[idx] = { value, deps }
        return value
      }
      return prev.value as T
    },
    useCallback<T>(fn: T, deps?: readonly unknown[]): T {
      const inst = requireInstance('useCallback')
      const idx = memoIndex++
      const prev = inst.memos[idx]
      if (prev === undefined || depsChanged(prev.deps, deps)) {
        inst.memos[idx] = { value: fn, deps }
        return fn
      }
      return prev.value as T
    },
    useRef<T>(initial: T): { current: T } {
      const inst = requireInstance('useRef')
      const idx = refIndex++
      const existing = inst.refs[idx]
      if (existing === undefined) {
        const ref = { current: initial }
        inst.refs[idx] = ref
        return ref
      }
      return existing as { current: T }
    },
  }
})

vi.mock('react', async importOriginal => {
  const actual = await importOriginal<typeof import('react')>()
  return {
    ...actual,
    createContext: <T,>(defaultValue: T) => {
      const ctx = {
        _currentValue: defaultValue,
        Provider: null as unknown,
      }
      ctx.Provider = ({ value, children }: { value: T; children?: unknown }) => ({
        type: CONTEXT_PROVIDER_TYPE,
        props: { ctx, value, children },
      })
      return ctx
    },
    useContext: <T,>(context: { _currentValue?: T }) => context?._currentValue as T,
    useCallback: reactHarness.useCallback,
    useEffect: reactHarness.useEffect,
    useMemo: reactHarness.useMemo,
    useRef: reactHarness.useRef,
    useState: reactHarness.useState,
  }
})

vi.mock('react-native', () => ({
  ActivityIndicator: 'ActivityIndicator',
  Alert: { alert: () => undefined },
  Image: 'Image',
  Modal: 'Modal',
  NativeModules: {},
  Platform: { OS: 'android' },
  Pressable: 'Pressable',
  StyleSheet: {
    create: <T,>(styles: T) => styles,
  },
  Text: 'Text',
  View: 'View',
}))

vi.mock('expo-modules-core', () => ({ requireNativeModule: () => undefined }))

vi.mock('expo-file-system', () => ({
  File: class {},
  Paths: { cache: { uri: 'file:///cache/' }, document: { uri: 'file:///docs/' } },
}))

vi.mock('expo-file-system/legacy', () => ({
  EncodingType: { Base64: 'base64' },
  StorageAccessFramework: {},
}))

vi.mock('expo-crypto', () => ({ randomUUID: () => 'test-uuid' }))

vi.mock('expo-haptics', () => ({
  impactAsync: async () => undefined,
  ImpactFeedbackStyle: { Medium: 'medium' },
}))

vi.mock('../src/ui/theme-context', () => ({
  useTheme: () => ({
    colors: {
      surface: '#FFFFFF',
      muted: '#59606D',
      primary: '#4D6BFE',
    },
    scheme: 'light',
  }),
}))

import { applyLanguagePreference, getActiveLanguage, strings } from '../src/locales/i18n'
import { chatImageError } from '../src/services/chat-image-error'
import { ChatImageProvider, ChatImageView } from '../src/ui/chat-image'

type ElementNode = { type: unknown; props?: Record<string, unknown> }

function textContent(node: unknown): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textContent).join('')
  if (node && typeof node === 'object') return textContent((node as ElementNode).props?.children)
  return ''
}

const initialLanguage = getActiveLanguage()

afterEach(() => {
  reactHarness.unmountAll()
  applyLanguagePreference(initialLanguage)
  vi.restoreAllMocks()
})

describe('chatImageError', () => {
  it('returns distinct localized messages in zh-CN and en-US for denial, limit, validation, and transport errors', async () => {
    const byLang: Record<'zh-CN' | 'en-US', Record<string, string>> = { 'zh-CN': {}, 'en-US': {} }
    const scenarios = [
      { key: 'outside-root-workspace', error: { code: 'WORKSPACE_PATH_DENIED', details: { reason: 'outside-root' } } },
      { key: 'outside-root-acp', error: { code: 'ACP_WORKSPACE_PATH_DENIED', details: { reason: 'outside-root' } } },
      { key: 'outside-root-codex', error: { code: 'CODEX_WORKSPACE_PATH_DENIED', details: { reason: 'outside-root' } } },
      { key: 'symlink', error: { code: 'WORKSPACE_PATH_DENIED', details: { reason: 'symlink' } } },
      { key: 'not-regular-file', error: { code: 'WORKSPACE_PATH_DENIED', details: { reason: 'not-regular-file' } } },
      { key: 'not-found', error: { code: 'WORKSPACE_PATH_DENIED', details: { reason: 'not-found' } } },
      { key: 'workspace-unavailable', error: { code: 'WORKSPACE_UNAVAILABLE' } },
      { key: 'legacy-denied', error: { code: 'WORKSPACE_PATH_DENIED' } },
      { key: 'too-large-bytes', error: { code: 'workspace-preview/too-large', details: { bytes: 9 * 1024 * 1024, maxBytes: 8 * 1024 * 1024 } } },
      { key: 'too-large-dimension', error: { code: 'workspace-preview/too-large', details: { width: 9000, height: 1, maxDimension: 8192, maxPixels: 16_000_000 } } },
      { key: 'too-large-pixels', error: { code: 'workspace-preview/too-large', details: { width: 5000, height: 4000, maxDimension: 8192, maxPixels: 16_000_000 } } },
      { key: 'workspace-too-large', error: { code: 'WORKSPACE_TOO_LARGE' } },
      { key: 'preview-unsupported', error: { code: 'workspace-preview/unsupported' } },
      { key: 'invalid-image-unsupported', error: { code: 'INVALID_IMAGE', details: { reason: 'unsupported' } } },
      { key: 'preview-invalid', error: { code: 'workspace-preview/invalid' } },
      { key: 'invalid-image-invalid', error: { code: 'INVALID_IMAGE', details: { reason: 'invalid' } } },
      { key: 'invalid-image-invalid-path', error: { code: 'INVALID_IMAGE', details: { reason: 'invalid-path' } } },
      { key: 'preview-changed', error: { code: 'workspace-preview/changed' } },
      { key: 'rpc-timeout', error: { code: 'RPC_TIMEOUT' } },
    ] as const

    await runScenarios((['zh-CN', 'en-US'] as const).map(lang => ({
      name: `maps all chat image error categories in ${lang}`,
      run: () => {
        applyLanguagePreference(lang)
        const fallback = `${strings.common.unavailable} · ${strings.common.retry}`

        for (const scenario of scenarios) {
          const message = chatImageError(scenario.error)
          expect(message, `${lang}:${scenario.key}`).toBeTruthy()
          expect(message, `${lang}:${scenario.key} should not fall back`).not.toBe(fallback)
          byLang[lang][scenario.key] = message
        }

        // All outside-root variants use the dedicated outside-workspace message
        expect(strings.chat.imageOutsideWorkspace).toBeTruthy()
        expect(byLang[lang]['outside-root-workspace']).toBe(strings.chat.imageOutsideWorkspace)
        expect(byLang[lang]['outside-root-acp']).toBe(strings.chat.imageOutsideWorkspace)
        expect(byLang[lang]['outside-root-codex']).toBe(strings.chat.imageOutsideWorkspace)

        // Distinct denial / availability reasons produce distinct messages
        const denialMessages = new Set([
          byLang[lang]['outside-root-workspace'],
          byLang[lang]['symlink'],
          byLang[lang]['not-regular-file'],
          byLang[lang]['not-found'],
          byLang[lang]['workspace-unavailable'],
        ])
        expect(denialMessages.size).toBe(5)

        // Distinct size / dimension / pixel limits produce distinct messages
        const limitMessages = new Set([
          byLang[lang]['too-large-bytes'],
          byLang[lang]['too-large-dimension'],
          byLang[lang]['too-large-pixels'],
        ])
        expect(limitMessages.size).toBe(3)

        // Unsupported, invalid, changed, and timeout remain distinct from each other
        const failureKinds = new Set([
          byLang[lang]['preview-unsupported'],
          byLang[lang]['preview-invalid'],
          byLang[lang]['preview-changed'],
          byLang[lang]['rpc-timeout'],
        ])
        expect(failureKinds.size).toBe(4)

        // Unknown errors fall back to common unavailable · retry
        expect(chatImageError(new Error('unexpected'))).toBe(fallback)
        expect(chatImageError({ code: 'UNMAPPED_CODE' })).toBe(fallback)
        expect(chatImageError(undefined)).toBe(fallback)
      },
    })))

    for (const scenario of scenarios) {
      expect(byLang['zh-CN'][scenario.key], `${scenario.key} differs between zh-CN and en-US`).not.toBe(byLang['en-US'][scenario.key])
    }
  })
})

describe('ChatImageView error surfacing', () => {
  it('displays strings.chat.imageOutsideWorkspace when load rejects with outside-root denial', async () => {
    applyLanguagePreference('zh-CN')
    const fallback = `${strings.common.unavailable} · ${strings.common.retry}`
    const load = vi.fn(async () => {
      throw Object.assign(new Error('The requested workspace path is outside the workspace.'), {
        code: 'WORKSPACE_PATH_DENIED',
        details: { reason: 'outside-root' },
      })
    })

    const inst = reactHarness.mount(() =>
      createElement(
        ChatImageProvider,
        { value: load },
        createElement(ChatImageView, {
          image: { uri: 'file:///outside/secret.png', name: 'secret.png' },
          remoteSource: true,
        }),
      ),
    )

    await vi.waitFor(() => {
      expect(load).toHaveBeenCalledOnce()
      const renderedText = textContent(inst.tree)
      expect(renderedText).toContain('secret.png')
      expect(renderedText).not.toBe('secret.png')
    })

    const renderedText = textContent(inst.tree)
    expect(strings.chat.imageOutsideWorkspace).toBeTruthy()
    expect(renderedText).toContain(strings.chat.imageOutsideWorkspace)
    expect(renderedText).not.toContain(fallback)
  })
})
