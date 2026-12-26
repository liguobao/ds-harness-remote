import { useLayoutEffect, useRef } from 'react'
import { BackHandler, DeviceEventEmitter, NativeModules, Platform } from 'react-native'

// Some ROMs send predictive back to the Activity even when a Dialog is
// visible. Mirror the same stack to the native sheet trap and JS gestures.
let native: { remove(): void } | undefined
const requests: Array<() => void> = []

export function isAndroidModalVisible(): boolean {
  return requests.length > 0
}

function syncNativeCount() {
  try {
    NativeModules.DshProcessText?.setVisibleSheetCount?.(requests.length)
  } catch { /* native module unavailable in tests/old builds */ }
}

function closeTopModal() {
  requests.at(-1)?.()
}

export function registerAndroidModalBack(onClose: () => void) {
  if (Platform.OS !== 'android') return
  const request = () => onClose()
  requests.push(request)
  if (requests.length === 1) native = DeviceEventEmitter.addListener('onSheetBackRequest', closeTopModal)
  const back = BackHandler.addEventListener('hardwareBackPress', () => {
    closeTopModal()
    return true
  })
  syncNativeCount()
  return () => {
    const index = requests.indexOf(request)
    if (index < 0) return
    requests.splice(index, 1)
    back.remove()
    if (requests.length === 0) {
      native?.remove()
      native = undefined
    }
    syncNativeCount()
  }
}

export function useAndroidModalBack(visible: boolean, onClose: () => void) {
  const latest = useRef(onClose)
  latest.current = onClose
  useLayoutEffect(() => {
    if (visible) return registerAndroidModalBack(() => latest.current())
  }, [visible])
}
