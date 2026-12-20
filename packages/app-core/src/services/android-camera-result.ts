import * as ImagePicker from 'expo-image-picker'
import { randomUUID } from 'expo-crypto'
import { Platform } from 'react-native'
import { flushBrowseMemory, hydrateBrowseMemory, useBrowseMemory } from './browse-memory'

export async function forgetPendingCamera(): Promise<void> {
  if (Platform.OS !== 'android') return
  await hydrateBrowseMemory()
  if (!useBrowseMemory.getState().pendingCamera) return
  useBrowseMemory.setState({ pendingCamera: undefined })
  await flushBrowseMemory()
}

// Expo has one untagged pending result shared by the camera and library. Drain
// any older result before binding the next camera launch to its encrypted draft.
export async function rememberCameraTarget(key: string): Promise<string> {
  await hydrateBrowseMemory()
  await ImagePicker.getPendingResultAsync()
  const id = randomUUID()
  useBrowseMemory.setState({ pendingCamera: { key, id } })
  await flushBrowseMemory()
  return id
}

export async function finishCamera(id: string): Promise<void> {
  if (useBrowseMemory.getState().pendingCamera?.id === id) {
    useBrowseMemory.setState({ pendingCamera: undefined })
    await flushBrowseMemory()
  }
}
