import { requireOptionalNativeModule } from 'expo'
import { randomUUID } from 'expo-crypto'
import { File, FileMode, Paths } from 'expo-file-system'
import { NativeModules, Platform } from 'react-native'
import { workspaceVideoExtension } from './workspace-file-preview'

interface VideoPlayer {
  playVideo(uri: string): Promise<void>
  stopVideo(uri: string): Promise<void>
}

export class VideoUnavailable extends Error {}

const prefix = 'remote-video-'
const active = new Set<string>()

// These temporary files have no consumer outside this process.
export function orphanedVideo(name: string) {
  return name.startsWith(prefix) && !active.has(name)
}

function matchesContainer(file: File, extension: string) {
  if (file.size < 16) return false
  const input = file.open(FileMode.ReadOnly)
  try {
    const header = input.readBytes(16)
    if (extension === 'webm' || extension === 'mkv') {
      return header[0] === 0x1a && header[1] === 0x45 && header[2] === 0xdf && header[3] === 0xa3
    }
    // Require an ISO media file type box. Never pass a renamed playlist to a player.
    const size = new DataView(header.buffer, header.byteOffset, header.byteLength).getUint32(0)
    return size >= 16 && size <= file.size && String.fromCharCode(...header.subarray(4, 8)) === 'ftyp'
  } finally {
    input.close()
  }
}

/** Stage only on an explicit play action, using the same scoped, bounded reader as Save. */
export async function playWorkspaceVideo(
  path: string, populate: (file: File) => Promise<void>, signal: AbortSignal,
) {
  if (signal.aborted) return
  const extension = workspaceVideoExtension(path, Platform.OS)
  const player: VideoPlayer | undefined = Platform.OS === 'android'
    ? NativeModules.DshRemoteDownloads
    : requireOptionalNativeModule<VideoPlayer>('RemoteFileExport') ?? undefined
  if (!extension || !player?.playVideo || !player.stopVideo) throw new VideoUnavailable()
  const name = `${prefix}${randomUUID()}.${extension}`
  const file = new File(Paths.cache, name)
  active.add(name)
  const stop = () => { void player.stopVideo(file.uri).catch(() => {}) }
  try {
    await populate(file)
    if (signal.aborted) return
    if (!matchesContainer(file, extension)) throw new VideoUnavailable()
    signal.addEventListener('abort', stop, { once: true })
    try {
      await player.playVideo(file.uri)
    } catch {
      throw new VideoUnavailable()
    }
  } finally {
    signal.removeEventListener('abort', stop)
    active.delete(name)
    try {
      if (file.exists) file.delete()
    } catch {
      // The next viewer will sweep abandoned files.
    }
  }
}
