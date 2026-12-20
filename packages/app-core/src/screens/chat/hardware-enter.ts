import { useCallback, useEffect, useRef, type RefObject } from 'react'
import {
  DeviceEventEmitter,
  findNodeHandle,
  NativeModules,
  Platform,
  type TextInput,
} from 'react-native'
import { requireOptionalNativeModule } from 'expo'

export { resolveHardwareEnterAction, type HardwareEnterAction, type HardwareEnterActionInput } from './composer-gate'

type HardwareEnterEvent = { token?: number }

type AndroidHardwareEnterModule = {
  setActive?: (active: boolean, token: number, reactTag: number) => void
  addListener?: (eventName: string) => void
  removeListeners?: (count: number) => void
}

type IosHardwareEnterModule = {
  setActive?: (active: boolean, token: number, reactTag: number) => Promise<void> | void
  addListener?: (
    eventName: 'onHardwareEnter',
    listener: (event: HardwareEnterEvent) => void,
  ) => { remove: () => void }
}

let nextComposerToken = 1

function androidHardwareEnterModule(): AndroidHardwareEnterModule | undefined {
  if (Platform.OS !== 'android') return undefined
  const mod = NativeModules?.DshRemoteHardwareEnter as AndroidHardwareEnterModule | undefined
  return mod && typeof mod.setActive === 'function' ? mod : undefined
}

function iosHardwareEnterModule(): IosHardwareEnterModule | undefined {
  if (Platform.OS !== 'ios') return undefined
  try {
    const mod = requireOptionalNativeModule<IosHardwareEnterModule>('RemoteHardwareEnter')
    return mod && typeof mod.setActive === 'function' ? mod : undefined
  } catch {
    return undefined
  }
}

export type UseHardwareEnterSendOptions = {
  inputRef: RefObject<TextInput | null>
  /** Disable interception when input is not editable or overlay is hidden. */
  enabled: boolean
  /** Invoked when a plain hardware-keyboard Enter press is intercepted for this input. */
  onTrigger: () => void
}

/**
 * Registers the focused composer TextInput with the platform hardware-keyboard
 * Enter interceptor (Android `MainActivity.dispatchKeyEvent` / iOS `DSHRemoteWindow`
 * `UIKeyCommand`). Soft-keyboard Return, Shift/modifier+Enter, and IME composition
 * confirmation stay untouched and continue to work normally.
 */
export function useHardwareEnterSend({
  inputRef,
  enabled,
  onTrigger,
}: UseHardwareEnterSendOptions): {
  onFocus: () => void
  onBlur: () => void
} {
  const tokenRef = useRef(0)
  if (tokenRef.current === 0) {
    tokenRef.current = nextComposerToken++
  }
  const focusedRef = useRef(false)
  const enabledRef = useRef(enabled)
  enabledRef.current = enabled
  const onTriggerRef = useRef(onTrigger)
  onTriggerRef.current = onTrigger

  const syncNative = useCallback((active: boolean) => {
    const token = tokenRef.current
    if (Platform.OS === 'android') {
      const mod = androidHardwareEnterModule()
      if (!mod) return
      if (!active) {
        mod.setActive?.(false, token, -1)
        return
      }
      const node = inputRef.current
      const tag = node ? findNodeHandle(node) : null
      if (tag === null || tag <= 0) return
      mod.setActive?.(true, token, tag)
      return
    }
    if (Platform.OS === 'ios') {
      const mod = iosHardwareEnterModule()
      if (!mod) return
      if (!active) {
        const result = mod.setActive?.(false, token, -1)
        if (result && typeof result.catch === 'function') {
          void result.catch(() => undefined)
        }
        return
      }
      const node = inputRef.current
      const tag = node ? findNodeHandle(node) : null
      if (tag === null || tag <= 0) return
      const result = mod.setActive?.(true, token, tag)
      if (result && typeof result.catch === 'function') {
        void result.catch(() => undefined)
      }
    }
  }, [inputRef])

  useEffect(() => {
    const token = tokenRef.current
    if (Platform.OS === 'android') {
      if (!androidHardwareEnterModule()) return
      const subscription = DeviceEventEmitter.addListener('onHardwareEnter', (event?: HardwareEnterEvent) => {
        if (event?.token !== token || !enabledRef.current) return
        onTriggerRef.current()
      })
      return () => {
        subscription.remove()
      }
    }
    if (Platform.OS === 'ios') {
      const mod = iosHardwareEnterModule()
      if (!mod || typeof mod.addListener !== 'function') return
      const subscription = mod.addListener('onHardwareEnter', event => {
        if (event?.token !== token || !enabledRef.current) return
        onTriggerRef.current()
      })
      return () => {
        subscription.remove()
      }
    }
    return undefined
  }, [])

  useEffect(() => {
    if (!enabled) {
      syncNative(false)
    } else if (focusedRef.current) {
      syncNative(true)
    }
  }, [enabled, syncNative])

  useEffect(() => () => {
    focusedRef.current = false
    syncNative(false)
  }, [syncNative])

  const onFocus = useCallback(() => {
    focusedRef.current = true
    if (enabledRef.current) {
      syncNative(true)
    }
  }, [syncNative])

  const onBlur = useCallback(() => {
    focusedRef.current = false
    syncNative(false)
  }, [syncNative])

  return { onFocus, onBlur }
}
