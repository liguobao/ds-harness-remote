import { saveBotDownloadedFile } from './bot-media'

type SpeechEvent = { id: string; event: 'start' | 'end' | 'error' }
export type GrindSpeech = {
  open(): Promise<{ name: string; lang: string }[]>
  speak(id: string, text: string, name: string, rate: number): void
  prepare(id: string, lines: string[]): void
  stop(): void
  close(): void
  addListener(name: 'grindSpeech', listener: (event: SpeechEvent) => void): { remove(): void }
}

export const iosSpeech: GrindSpeech | null = null

export function saveGrindFile(name: string, bytes: Uint8Array, course: boolean, signal: AbortSignal) {
  if (signal.aborted) return Promise.resolve(false)
  return saveBotDownloadedFile({ name, mime: course ? 'application/json' : 'text/html', bytes, size: bytes.length }, signal)
}
