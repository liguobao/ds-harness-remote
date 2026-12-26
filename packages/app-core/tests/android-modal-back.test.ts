import { expect, it, vi } from 'vitest'
import { isAndroidModalVisible, registerAndroidModalBack } from '../src/ui/android-modal-back'

const android = vi.hoisted(() => ({
  count: vi.fn(),
  events: new Map<string, () => void>(),
  handlers: new Set<() => boolean>(),
}))

vi.mock('react-native', () => ({
  Platform: { OS: 'android' },
  NativeModules: { DshProcessText: { setVisibleSheetCount: android.count } },
  DeviceEventEmitter: {
    addListener(name: string, handler: () => void) {
      android.events.set(name, handler)
      return { remove: () => android.events.delete(name) }
    },
  },
  BackHandler: {
    addEventListener(_name: string, handler: () => boolean) {
      android.handlers.add(handler)
      return { remove: () => android.handlers.delete(handler) }
    },
  },
}))

it('keeps back and drawer gestures with the top modal even if the underlying sheet unmounts first', () => {
  const sheet = vi.fn()
  const image = vi.fn()
  const removeSheet = registerAndroidModalBack(sheet)!
  const removeImage = registerAndroidModalBack(image)!
  expect(isAndroidModalVisible()).toBe(true)
  expect([...android.handlers].at(-1)?.()).toBe(true)
  expect(image).toHaveBeenCalledTimes(1)
  removeSheet()
  expect(isAndroidModalVisible()).toBe(true)
  android.events.get('onSheetBackRequest')?.()
  expect(image).toHaveBeenCalledTimes(2)
  expect(sheet).not.toHaveBeenCalled()
  removeImage()
  expect(isAndroidModalVisible()).toBe(false)
  expect(android.count.mock.calls).toEqual([[1], [2], [1], [0]])
  expect(android.handlers.size).toBe(0)
  expect(android.events.size).toBe(0)
})
