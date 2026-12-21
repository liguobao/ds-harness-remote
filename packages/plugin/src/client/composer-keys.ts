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

function isComposerEditable(target: EventTarget | null): target is HTMLElement {
  if (!(target instanceof HTMLElement)) return false
  if (target.closest('[data-composer-card]') === null) return false
  return target instanceof HTMLTextAreaElement
    || target instanceof HTMLInputElement
    || target.isContentEditable
    || target.closest('[contenteditable="true"]') !== null
}

function dispatchComposerEnter(target: HTMLElement, shiftKey: boolean): void {
  const event = new KeyboardEvent('keydown', {
    key: 'Enter',
    code: 'Enter',
    bubbles: true,
    cancelable: true,
    shiftKey,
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

export function installComposerKeyHandler(preference: ComposerKeyPreference): () => void {
  if (typeof document === 'undefined' || typeof window === 'undefined'
    || typeof HTMLElement === 'undefined' || typeof KeyboardEvent === 'undefined') return () => {}
  let synthetic = false
  const onKeyDown = (event: KeyboardEvent): void => {
    if (synthetic) return
    const mode = preference.read()
    if (mode === 'enter-send') return
    if (event.isComposing || event.keyCode === 229 || event.altKey) return
    if (!isComposerEditable(event.target)) return
    const action = composerKeyAction(mode, event)
    if (action === 'default') return
    event.preventDefault()
    event.stopImmediatePropagation()
    const target = event.target
    synthetic = true
    try {
      dispatchComposerEnter(target, action === 'newline')
    } finally {
      synthetic = false
    }
  }
  document.addEventListener('keydown', onKeyDown, true)
  return () => document.removeEventListener('keydown', onKeyDown, true)
}
