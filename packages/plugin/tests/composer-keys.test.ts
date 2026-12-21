import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_COMPOSER_KEY_MODE,
  composerKeyAction,
  installComposerKeyHandler,
  parseComposerKeyMode,
  type ComposerKeyEvent,
  type ComposerKeyMode,
  type ComposerKeyPreference,
} from '../src/client/composer-keys.js'

function key(overrides: Partial<ComposerKeyEvent> = {}): ComposerKeyEvent {
  return {
    key: 'Enter',
    shiftKey: false,
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    ...overrides,
  }
}

class FakeHTMLElement {
  readonly events: unknown[] = []
  isContentEditable = false

  constructor(private readonly selectors: string[] = []) {}

  closest(selector: string): FakeHTMLElement | null {
    return this.selectors.includes(selector) ? this : null
  }

  dispatchEvent(event: unknown): boolean {
    this.events.push(event)
    return true
  }
}

class FakeTextArea extends FakeHTMLElement {}
class FakeInput extends FakeHTMLElement {}

class FakeKeyboardEvent {
  type: string
  key?: string
  code?: string
  shiftKey: boolean
  bubbles: boolean
  cancelable: boolean

  constructor(type: string, init: Record<string, unknown> = {}) {
    this.type = type
    this.key = init.key as string | undefined
    this.code = init.code as string | undefined
    this.shiftKey = init.shiftKey === true
    this.bubbles = init.bubbles === true
    this.cancelable = init.cancelable === true
  }
}

afterEach(() => {
  vi.unstubAllGlobals()
})

function installFakeDocument(): Array<{ type: string; listener: (event: unknown) => void; capture: boolean }> {
  const listeners: Array<{ type: string; listener: (event: unknown) => void; capture: boolean }> = []
  vi.stubGlobal('document', {
    addEventListener(type: string, listener: (event: unknown) => void, capture: boolean) {
      listeners.push({ type, listener, capture })
    },
    removeEventListener(type: string, listener: (event: unknown) => void, capture: boolean) {
      const index = listeners.findIndex(entry => entry.type === type && entry.listener === listener && entry.capture === capture)
      if (index !== -1) listeners.splice(index, 1)
    },
  })
  vi.stubGlobal('window', { localStorage: { getItem: () => null, setItem: () => {} } })
  vi.stubGlobal('HTMLElement', FakeHTMLElement)
  vi.stubGlobal('HTMLTextAreaElement', FakeTextArea)
  vi.stubGlobal('HTMLInputElement', FakeInput)
  vi.stubGlobal('KeyboardEvent', FakeKeyboardEvent)
  return listeners
}

describe('Web composer key preference (#783)', () => {
  it('defaults to Enter sends and falls back for unknown stored values', () => {
    expect(DEFAULT_COMPOSER_KEY_MODE).toBe('enter-send')
    expect(parseComposerKeyMode('enter-send')).toBe('enter-send')
    expect(parseComposerKeyMode('enter-newline')).toBe('enter-newline')
    expect(parseComposerKeyMode('ctrl-enter-newline')).toBe('ctrl-enter-newline')
    expect(parseComposerKeyMode('bogus')).toBe('enter-send')
    expect(parseComposerKeyMode(null)).toBe('enter-send')
  })

  it('leaves the default Enter behavior untouched', () => {
    for (const event of [key(), key({ shiftKey: true }), key({ ctrlKey: true }), key({ metaKey: true })]) {
      expect(composerKeyAction('enter-send', event)).toBe('default')
    }
  })

  it('maps Enter to newline and Ctrl/Cmd+Enter to send in enter-newline mode', () => {
    expect(composerKeyAction('enter-newline', key())).toBe('newline')
    expect(composerKeyAction('enter-newline', key({ ctrlKey: true }))).toBe('send')
    expect(composerKeyAction('enter-newline', key({ metaKey: true }))).toBe('send')
    expect(composerKeyAction('enter-newline', key({ shiftKey: true }))).toBe('default')
    expect(composerKeyAction('enter-newline', key({ shiftKey: true, ctrlKey: true }))).toBe('default')
    expect(composerKeyAction('enter-newline', key({ altKey: true }))).toBe('default')
    expect(composerKeyAction('enter-newline', key({ key: 'a' }))).toBe('default')
  })

  it('maps Ctrl/Cmd+Enter to newline in ctrl-enter-newline mode', () => {
    expect(composerKeyAction('ctrl-enter-newline', key())).toBe('default')
    expect(composerKeyAction('ctrl-enter-newline', key({ shiftKey: true }))).toBe('default')
    expect(composerKeyAction('ctrl-enter-newline', key({ ctrlKey: true }))).toBe('newline')
    expect(composerKeyAction('ctrl-enter-newline', key({ metaKey: true }))).toBe('newline')
    expect(composerKeyAction('ctrl-enter-newline', key({ ctrlKey: true, shiftKey: true }))).toBe('default')
    expect(composerKeyAction('ctrl-enter-newline', key({ altKey: true, ctrlKey: true }))).toBe('default')
  })

  it('intercepts composer Enter and redispatches the mapped key without looping', () => {
    const listeners = installFakeDocument()
    let mode: ComposerKeyMode = 'enter-newline'
    const preference: ComposerKeyPreference = {
      read: () => mode,
      subscribe: () => () => {},
      publish: () => {},
    }
    const dispose = installComposerKeyHandler(preference)
    expect(listeners).toHaveLength(1)
    expect(listeners[0]).toMatchObject({ type: 'keydown', capture: true })

    const target = new FakeTextArea(['[data-composer-card]'])
    const makeEvent = (overrides: Record<string, unknown> = {}) => ({
      key: 'Enter',
      shiftKey: false,
      ctrlKey: false,
      metaKey: false,
      altKey: false,
      isComposing: false,
      keyCode: 13,
      target,
      preventDefault: vi.fn(),
      stopImmediatePropagation: vi.fn(),
      ...overrides,
    })

    const enter = makeEvent()
    listeners[0]!.listener(enter)
    expect(enter.preventDefault).toHaveBeenCalledOnce()
    expect(enter.stopImmediatePropagation).toHaveBeenCalledOnce()
    expect(target.events).toHaveLength(1)
    expect(target.events[0]).toMatchObject({ type: 'keydown', key: 'Enter', shiftKey: true, bubbles: true, cancelable: true })
    expect((target.events[0] as { keyCode: number }).keyCode).toBe(13)

    const ctrlEnter = makeEvent({ ctrlKey: true })
    listeners[0]!.listener(ctrlEnter)
    expect(ctrlEnter.preventDefault).toHaveBeenCalledOnce()
    expect(target.events[1]).toMatchObject({ shiftKey: false })

    const shiftEnter = makeEvent({ shiftKey: true })
    listeners[0]!.listener(shiftEnter)
    expect(shiftEnter.preventDefault).not.toHaveBeenCalled()
    expect(target.events).toHaveLength(2)

    const composing = makeEvent({ isComposing: true })
    listeners[0]!.listener(composing)
    expect(composing.preventDefault).not.toHaveBeenCalled()

    const otherTarget = new FakeTextArea([])
    const outsideComposer = makeEvent({ target: otherTarget })
    listeners[0]!.listener(outsideComposer)
    expect(outsideComposer.preventDefault).not.toHaveBeenCalled()

    mode = 'enter-send'
    const defaultMode = makeEvent()
    listeners[0]!.listener(defaultMode)
    expect(defaultMode.preventDefault).not.toHaveBeenCalled()

    dispose()
    expect(listeners).toHaveLength(0)
  })
})
