import { requireOptionalNativeModule } from 'expo'
import { randomUUID } from 'expo-crypto'
import { File, FileMode, Paths } from 'expo-file-system'
import { NativeModules, Platform } from 'react-native'
import type { DownloadRef } from './download-cache'
import type { WorkspaceFileStat } from './session-tools'
import { sameFileIdentity, workspaceVideoExtension } from './workspace-file-preview'

interface VideoPlayer {
  playVideo(uri: string): Promise<void>
  stopVideo(uri: string): Promise<void>
}

export class VideoUnavailable extends Error {}

export interface StagedVideo {
  file: File
  ref: DownloadRef
  stat: WorkspaceFileStat
  release(): void
}

/** A viewer may reuse a complete video only for the same authorized file revision. */
export async function resolveStagedVideo(
  video: StagedVideo | undefined, ref: DownloadRef | undefined,
  currentStat: (() => Promise<WorkspaceFileStat>) | undefined, signal: AbortSignal,
) {
  if (!video || !ref || signal.aborted || video.ref.key !== ref.key || video.ref.epoch !== ref.epoch
    || video.ref.scope !== ref.scope) return
  if (currentStat && !sameFileIdentity(video.stat, await currentStat())) return
  if (!signal.aborted && video.file.exists && video.file.size === video.stat.bytes) return video
}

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

async function play(player: VideoPlayer, file: File, signal: AbortSignal) {
  const stop = () => { void player.stopVideo(file.uri).catch(() => {}) }
  signal.addEventListener('abort', stop, { once: true })
  try {
    await player.playVideo(file.uri)
  } catch {
    throw new VideoUnavailable()
  } finally {
    signal.removeEventListener('abort', stop)
  }
}

type VideoSource = { ref: DownloadRef | undefined; stat: WorkspaceFileStat; cached: boolean }

interface VideoViewer {
  previous?: StagedVideo
  retain(video: StagedVideo, cached: boolean): void
  remember?(file: File, source: VideoSource, signal: AbortSignal): Promise<boolean>
}
export async function playWorkspaceVideo(
  path: string, populate: (file: File) => Promise<void | VideoSource>,
  signal: AbortSignal, viewer?: VideoViewer,
) {
  if (signal.aborted) return
  const extension = workspaceVideoExtension(path, Platform.OS)
  const player: VideoPlayer | undefined = Platform.OS === 'android'
    ? NativeModules.DshRemoteDownloads
    : requireOptionalNativeModule<VideoPlayer>('RemoteFileExport') ?? undefined
  if (!extension || !player?.playVideo || !player.stopVideo) throw new VideoUnavailable()
  if (viewer?.previous) {
    if (!matchesContainer(viewer.previous.file, extension)) throw new VideoUnavailable()
    return play(player, viewer.previous.file, signal)
  }
  const name = `${prefix}${randomUUID()}.${extension}`
  const file = new File(Paths.cache, name)
  active.add(name)
  const release = () => {
    active.delete(name)
    try {
      if (file.exists) file.delete()
    } catch {
      // The next viewer will sweep abandoned files.
    }
  }
  let retained = false
  try {
    const source = await populate(file)
    if (signal.aborted) return
    if (!matchesContainer(file, extension) || (source && file.size !== source.stat.bytes)) throw new VideoUnavailable()
    if (viewer && source?.ref) {
      viewer.retain({ file, ref: source.ref, stat: source.stat, release }, source.cached)
      retained = true
      // Start playback immediately. Only publish complete, validated remote reads.
      if (!source.cached && viewer.remember) {
        await Promise.all([
          play(player, file, signal),
          viewer.remember(file, source, signal).catch(() => false),
        ])
        return
      }
    }
    await play(player, file, signal)
  } finally {
    if (!retained || signal.aborted) release()
  }
}
