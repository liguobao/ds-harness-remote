import { requireOptionalNativeModule } from 'expo'
import type { GrindSpeech } from './grind-native'
import { exportIosFile } from './ios-file-export'

export const iosSpeech = requireOptionalNativeModule<GrindSpeech>('GrindSpeech')

export function saveGrindFile(name: string, bytes: Uint8Array, _course: boolean, signal: AbortSignal) {
  return exportIosFile(name.replaceAll('/', '_'), 'files', async file => { file.write(bytes) }, signal)
}
