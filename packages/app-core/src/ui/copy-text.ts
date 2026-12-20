import * as Clipboard from 'expo-clipboard'
import { triggerSelectionHaptic } from './haptics'

export async function copyText(text: string): Promise<boolean> {
  const copied = await Clipboard.setStringAsync(text)
  if (copied) triggerSelectionHaptic()
  return copied
}
