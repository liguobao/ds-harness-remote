export type ComposerKeyMode = 'enter-send' | 'enter-newline' | 'ctrl-enter-newline'

export const DEFAULT_COMPOSER_KEY_MODE: ComposerKeyMode = 'enter-send'
export const COMPOSER_KEY_STORAGE_KEY = 'ds-harness-remote.composer-keys'

export function parseComposerKeyMode(value: unknown): ComposerKeyMode {
  return value === 'enter-send' || value === 'enter-newline' || value === 'ctrl-enter-newline'
    ? value
    : DEFAULT_COMPOSER_KEY_MODE
}

export function readStoredComposerKeyMode(): ComposerKeyMode {
  try {
    return parseComposerKeyMode(window.localStorage.getItem(COMPOSER_KEY_STORAGE_KEY))
  } catch {
    return DEFAULT_COMPOSER_KEY_MODE
  }
}

export function writeStoredComposerKeyMode(mode: ComposerKeyMode): void {
  try {
    window.localStorage.setItem(COMPOSER_KEY_STORAGE_KEY, mode)
  } catch {
    // Storage is optional; the in-memory preference still applies.
  }
}

export type ComposerKeyAction = 'send' | 'newline' | 'default'

export interface ComposerKeyEvent {
  key: string
  shiftKey: boolean
  ctrlKey: boolean
  metaKey: boolean
  altKey: boolean
}

export function composerKeyAction(mode: ComposerKeyMode, event: ComposerKeyEvent): ComposerKeyAction {
  if (mode === 'enter-send' || event.key !== 'Enter' || event.altKey) return 'default'
  if (mode === 'enter-newline') {
    if (event.shiftKey) return 'default'
    return event.ctrlKey || event.metaKey ? 'send' : 'newline'
  }
  if (event.ctrlKey || event.metaKey) return event.shiftKey ? 'default' : 'newline'
  return 'default'
}

export interface ComposerKeyPreference {
  read: () => ComposerKeyMode
  subscribe: (listener: () => void) => () => void
  publish: (mode: ComposerKeyMode) => void
}

function isComposerEditable(target: EventTarget | null): target is Element {
  if (!(target instanceof Element)) return false
  if (target.closest('[data-composer-card]') === null) return false
  // Let single-line fields and open autocomplete menus handle Enter themselves.
  if (target.closest('[aria-expanded="true"][role="combobox"], [aria-activedescendant]') !== null) return false
  if (target.tagName === 'INPUT') return false
  if (target.tagName === 'TEXTAREA') return !(target as HTMLTextAreaElement).readOnly
  return (target as HTMLElement).isContentEditable === true
}

function dispatchComposerEnter(target: Element): void {
  const event = new KeyboardEvent('keydown', {
    key: 'Enter',
    code: 'Enter',
    bubbles: true,
    cancelable: true,
    shiftKey: false,
  })
  for (const [name, value] of [['keyCode', 13], ['which', 13], ['charCode', 13]] as const) {
    try {
      Object.defineProperty(event, name, { get: () => value })
    } catch {
      // Older runtimes may not allow redefining these legacy fields.
    }
  }
  target.dispatchEvent(event)
}

function dispatchComposerInput(target: Element, data: string): void {
  const doc = target.ownerDocument ?? document
  const view = doc.defaultView as (Window & typeof globalThis) | null
  const InputEventCtor = view?.InputEvent ?? (typeof InputEvent === 'function' ? InputEvent : undefined)
  const EventCtor = view?.Event ?? Event
  const event = typeof InputEventCtor === 'function'
    ? new InputEventCtor('input', { bubbles: true, inputType: 'insertLineBreak', data })
    : new EventCtor('input', { bubbles: true })
  target.dispatchEvent(event)
}

function insertComposerNewline(target: Element): void {
  const element = target as Element & {
    tagName?: string
    value?: string
    selectionStart?: number | null
    selectionEnd?: number | null
    setSelectionRange?: (start: number, end: number) => void
  }
  if (element.tagName === 'TEXTAREA') {
    const value = element.value ?? ''
    const start = typeof element.selectionStart === 'number' ? element.selectionStart : value.length
    const end = typeof element.selectionEnd === 'number' ? element.selectionEnd : start
    const next = `${value.slice(0, start)}\n${value.slice(end)}`
    const prototype = Object.getPrototypeOf(element) as object | null
    const setter = prototype === null ? undefined : Object.getOwnPropertyDescriptor(prototype, 'value')?.set
    if (setter !== undefined) setter.call(element, next)
    else element.value = next
    const cursor = start + 1
    try {
      element.setSelectionRange?.(cursor, cursor)
    } catch {
      // Some input types do not support selection ranges.
    }
    dispatchComposerInput(target, '\n')
    return
  }
  const doc = target.ownerDocument ?? document
  let inserted = false
  try {
    inserted = typeof doc.execCommand === 'function' && doc.execCommand('insertLineBreak')
  } catch {
    inserted = false
  }
  if (!inserted) {
    try {
      inserted = typeof doc.execCommand === 'function' && doc.execCommand('insertText', false, '\n')
    } catch {
      inserted = false
    }
  }
  if (!inserted) {
    const selection = doc.getSelection?.()
    if (selection !== null && selection !== undefined && selection.rangeCount > 0) {
      const range = selection.getRangeAt(0)
      range.deleteContents()
      const node = doc.createTextNode('\n')
      range.insertNode(node)
      range.setStartAfter(node)
      range.collapse(true)
      selection.removeAllRanges()
      selection.addRange(range)
      dispatchComposerInput(target, '\n')
    }
  }
}

export function installComposerKeyHandler(preference: ComposerKeyPreference): () => void {
  if (typeof document === 'undefined' || typeof window === 'undefined'
    || typeof Element === 'undefined' || typeof KeyboardEvent === 'undefined') return () => {}
  let synthetic = false
  const onKeyDown = (event: KeyboardEvent): void => {
    if (synthetic) return
    const mode = preference.read()
    if (mode === 'enter-send') return
    if (event.defaultPrevented || event.isComposing || event.keyCode === 229 || event.altKey) return
    if (!isComposerEditable(event.target)) return
    const action = composerKeyAction(mode, event)
    if (action === 'default') return
    event.preventDefault()
    event.stopImmediatePropagation()
    const target = event.target
    if (action === 'newline') {
      insertComposerNewline(target)
      return
    }
    synthetic = true
    try {
      dispatchComposerEnter(target)
    } finally {
      synthetic = false
    }
  }
  document.addEventListener('keydown', onKeyDown, true)
  return () => document.removeEventListener('keydown', onKeyDown, true)
}
