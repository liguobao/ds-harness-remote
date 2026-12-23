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

class FakeElement {
  readonly events: unknown[] = []
  isContentEditable = false

  constructor(
    readonly tagName: string,
    private readonly selectors: string[] = [],
  ) {}

  closest(selector: string): FakeElement | null {
    return this.selectors.includes(selector) ? this : null
  }

  dispatchEvent(event: unknown): boolean {
    this.events.push(event)
    return true
  }
}

class FakeTextArea extends FakeElement {
  value: string
  selectionStart: number
  selectionEnd: number

  constructor(selectors: string[], value = '') {
    super('TEXTAREA', selectors)
    this.value = value
    this.selectionStart = value.length
    this.selectionEnd = value.length
  }

  setSelectionRange(start: number, end: number): void {
    this.selectionStart = start
    this.selectionEnd = end
  }
}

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

function installFakeDocument(): {
  listeners: Array<{ type: string; listener: (event: unknown) => void; capture: boolean }>
  execCommand: ReturnType<typeof vi.fn>
} {
  const listeners: Array<{ type: string; listener: (event: unknown) => void; capture: boolean }> = []
  const execCommand = vi.fn(() => true)
  vi.stubGlobal('document', {
    addEventListener(type: string, listener: (event: unknown) => void, capture: boolean) {
      listeners.push({ type, listener, capture })
    },
    removeEventListener(type: string, listener: (event: unknown) => void, capture: boolean) {
      const index = listeners.findIndex(entry => entry.type === type && entry.listener === listener && entry.capture === capture)
      if (index !== -1) listeners.splice(index, 1)
    },
    execCommand,
  })
  vi.stubGlobal('window', { localStorage: { getItem: () => null, setItem: () => {} } })
  vi.stubGlobal('Element', FakeElement)
  vi.stubGlobal('KeyboardEvent', FakeKeyboardEvent)
  return { listeners, execCommand }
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

  it('inserts a real newline into the composer and dispatches an input event', () => {
    const { listeners, execCommand } = installFakeDocument()
    let mode: ComposerKeyMode = 'enter-newline'
    const preference: ComposerKeyPreference = {
      read: () => mode,
      subscribe: () => () => {},
      publish: () => {},
    }
    const dispose = installComposerKeyHandler(preference)
    expect(listeners).toHaveLength(1)
    expect(listeners[0]).toMatchObject({ type: 'keydown', capture: true })

    const target = new FakeTextArea(['[data-composer-card]'], 'ab')
    target.selectionStart = 1
    target.selectionEnd = 1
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
    expect(target.value).toBe('a\nb')
    expect(target.selectionStart).toBe(2)
    expect(target.selectionEnd).toBe(2)
    expect(target.events).toHaveLength(1)
    expect(target.events[0]).toMatchObject({ type: 'input', bubbles: true })

    const ctrlEnter = makeEvent({ ctrlKey: true })
    listeners[0]!.listener(ctrlEnter)
    expect(ctrlEnter.preventDefault).toHaveBeenCalledOnce()
    expect(target.events).toHaveLength(2)
    expect(target.events[1]).toMatchObject({ type: 'keydown', key: 'Enter', shiftKey: false, bubbles: true, cancelable: true })
    expect((target.events[1] as { keyCode: number }).keyCode).toBe(13)

    const shiftEnter = makeEvent({ shiftKey: true })
    listeners[0]!.listener(shiftEnter)
    expect(shiftEnter.preventDefault).not.toHaveBeenCalled()
    expect(target.events).toHaveLength(2)

    const composing = makeEvent({ isComposing: true })
    listeners[0]!.listener(composing)
    expect(composing.preventDefault).not.toHaveBeenCalled()

    const singleLine = new FakeElement('INPUT', ['[data-composer-card]'])
    const fieldEnter = makeEvent({ target: singleLine })
    listeners[0]!.listener(fieldEnter)
    expect(fieldEnter.preventDefault).not.toHaveBeenCalled()
    expect(fieldEnter.stopImmediatePropagation).not.toHaveBeenCalled()
    expect(singleLine.events).toHaveLength(0)

    const otherTarget = new FakeTextArea([])
    const outsideComposer = makeEvent({ target: otherTarget })
    listeners[0]!.listener(outsideComposer)
    expect(outsideComposer.preventDefault).not.toHaveBeenCalled()

    mode = 'ctrl-enter-newline'
    const editable = new FakeElement('DIV', ['[data-composer-card]'])
    editable.isContentEditable = true
    const contentEditableEvent = makeEvent({ ctrlKey: true, target: editable })
    listeners[0]!.listener(contentEditableEvent)
    expect(contentEditableEvent.preventDefault).toHaveBeenCalledOnce()
    expect(execCommand).toHaveBeenCalledWith('insertLineBreak')

    mode = 'enter-send'
    const defaultMode = makeEvent()
    listeners[0]!.listener(defaultMode)
    expect(defaultMode.preventDefault).not.toHaveBeenCalled()

    dispose()
    expect(listeners).toHaveLength(0)
  })
})
