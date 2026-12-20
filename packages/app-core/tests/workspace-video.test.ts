import { beforeEach, expect, it, vi } from 'vitest'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import { orphanedVideo, playWorkspaceVideo, resolveStagedVideo, VideoUnavailable, type StagedVideo } from '../src/services/workspace-video'

const { files, platform, player } = vi.hoisted(() => ({
  files: new Map<string, Uint8Array>(),
  platform: { OS: 'ios' },
  player: { playVideo: vi.fn(async (_uri: string) => {}), stopVideo: vi.fn(async (_uri: string) => {}) },
}))
vi.mock('react-native', () => ({ Platform: platform, NativeModules: { DshRemoteDownloads: player } }))
vi.mock('expo', () => ({ requireOptionalNativeModule: () => player }))
vi.mock('expo-crypto', () => ({ randomUUID: () => crypto.randomUUID() }))
vi.mock('expo-file-system', () => ({
  FileMode: { ReadOnly: 'r' },
  Paths: { cache: 'file:///cache/' },
  File: class {
    uri: string
    constructor(root: string, name: string) { this.uri = root + name }
    get size() { return files.get(this.uri)?.length ?? 0 }
    get exists() { return files.has(this.uri) }
    delete() { files.delete(this.uri) }
    open() {
      return { readBytes: (n: number) => files.get(this.uri)!.subarray(0, n), close() {} }
    }
  },
}))

const mp4 = Buffer.from('000000186674797069736f6d0000020069736f6d69736f32', 'hex')
const stat = { absolutePath: '/private/clip.mp4', version: 'v1', bytes: mp4.length }
const ref = { scope: 'host', key: 'session/clip.mp4', epoch: 1 }
function reset() {
  platform.OS = 'ios'
  files.clear()
  vi.clearAllMocks()
}
beforeEach(reset)

it('keeps one complete download for save and replay until the viewer releases it', async () => {
  const signal = new AbortController().signal
  const retain = vi.fn<(video: StagedVideo) => void>()
  const populate = vi.fn(async (file: { uri: string }) => {
    files.set(file.uri, mp4)
    return { ref, stat, cached: false }
  })
  await playWorkspaceVideo('clip.mp4', populate, signal, { retain })
  const video = retain.mock.calls[0]![0]
  expect(orphanedVideo(video.file.uri.split('/').at(-1)!)).toBe(false)
  const currentStat = vi.fn(async () => ({ ...stat }))
  const saved = await resolveStagedVideo(video, { ...ref }, currentStat, signal)
  expect(currentStat).toHaveBeenCalledOnce()
  expect(files.get(saved!.file.uri)).toEqual(mp4)
  await playWorkspaceVideo('clip.mp4', populate, signal, { previous: saved, retain })
  expect(populate).toHaveBeenCalledOnce()
  expect(player.playVideo).toHaveBeenCalledTimes(2)
  expect(retain).toHaveBeenCalledOnce()
  video.release()
  expect(files.size).toBe(0)
})

it('caches a validated video during playback and reuses it after leaving the viewer', async () => {
  platform.OS = 'android'
  const signal = new AbortController().signal
  let copy: Uint8Array | undefined
  const download = vi.fn(() => mp4)
  const populate = async (file: { uri: string }) => {
    files.set(file.uri, copy ?? download())
    return { ref, stat, cached: !!copy }
  }
  const remember = vi.fn(async (file: { uri: string }) => {
    copy = files.get(file.uri)!.slice()
    return true
  })
  const retain = vi.fn<(video: StagedVideo, cached: boolean) => void>()
  await playWorkspaceVideo('clip.mp4', populate, signal, { retain, remember })
  retain.mock.calls[0]![0].release()
  expect(files.size).toBe(0)
  await playWorkspaceVideo('clip.mp4', populate, signal, { retain, remember })
  const [video, cached] = retain.mock.calls[1]!
  expect(cached).toBe(true)
  expect(files.get(video.file.uri)).toEqual(mp4)
  await playWorkspaceVideo('clip.mp4', populate, signal, { previous: video, retain, remember })
  expect(download).toHaveBeenCalledOnce()
  expect(remember).toHaveBeenCalledOnce()
  expect(player.playVideo).toHaveBeenCalledTimes(3)
  video.release()
})

it('plays the validated file even if persisting its encrypted copy fails', async () => {
  const retain = vi.fn<(video: StagedVideo) => void>()
  const remember = vi.fn(async () => { throw new Error('no space') })
  await playWorkspaceVideo('clip.mp4', async file => {
    files.set(file.uri, mp4)
    return { ref, stat, cached: false }
  }, new AbortController().signal, { retain, remember })
  expect(remember).toHaveBeenCalledOnce()
  expect(player.playVideo).toHaveBeenCalledOnce()
  retain.mock.calls[0]![0].release()
  expect(files.size).toBe(0)
})

it('never reuses a stale, unauthorized, partial or evicted playback file', async () => {
  const controller = new AbortController()
  const { signal } = controller
  const retain = vi.fn<(video: StagedVideo) => void>()
  await playWorkspaceVideo('clip.mp4', async file => {
    files.set(file.uri, mp4)
    return { ref, stat, cached: false }
  }, signal, { retain })
  const video = retain.mock.calls[0]![0]
  await runScenarios([
    ...[{ scope: 'other' }, { key: 'different' }, { epoch: 2 }].map(change => ({
      name: JSON.stringify(change),
      run: async () => expect(await resolveStagedVideo(video, { ...ref, ...change }, undefined, signal)).toBeUndefined(),
    })),
    ...[{ version: 'v2' }, { absolutePath: '/other' }, { bytes: mp4.length + 1 }].map(change => ({
      name: JSON.stringify(change),
      run: async () => expect(await resolveStagedVideo(video, ref, async () => ({ ...stat, ...change }), signal)).toBeUndefined(),
    })),
    { name: 'access revoked', run: async () => {
      await expect(resolveStagedVideo(video, ref, async () => { throw new Error('denied') }, signal)).rejects.toThrow('denied')
    } },
    { name: 'truncated', run: async () => {
      files.set(video.file.uri, mp4.subarray(0, 4))
      expect(await resolveStagedVideo(video, ref, undefined, signal)).toBeUndefined()
    } },
    { name: 'evicted', run: async () => {
      files.delete(video.file.uri)
      expect(await resolveStagedVideo(video, ref, undefined, signal)).toBeUndefined()
    } },
    { name: 'cancelled during stat', run: async () => {
      expect(await resolveStagedVideo(video, ref, async () => { controller.abort(); return stat }, signal)).toBeUndefined()
    } },
  ], () => { files.set(video.file.uri, mp4) })
  video.release()
})

it('keeps only an opaque local file for the life of playback and stops the same player on abort', async () => {
  const controller = new AbortController()
  const done = Promise.withResolvers<void>()
  player.playVideo.mockImplementationOnce(async uri => {
    expect(files.get(uri)).toEqual(mp4)
    expect(uri).toMatch(/^file:\/\/\/cache\/remote-video-[a-f0-9-]+\.mp4$/)
    expect(orphanedVideo(uri.split('/').at(-1)!)).toBe(false)
    controller.abort()
    return done.promise
  })
  player.stopVideo.mockImplementationOnce(async () => done.resolve())
  await playWorkspaceVideo('private/clip.MP4', async file => { files.set(file.uri, mp4) }, controller.signal)
  expect(player.stopVideo).toHaveBeenCalledWith(player.playVideo.mock.calls[0]![0])
  expect(files.size).toBe(0)
})

it('does not pass remote references, renamed playlists or incomplete downloads to a decoder', async () => {
  await runScenarios([
    { name: 'playlist', run: async () => {
      const populate = vi.fn(async () => {})
      await expect(playWorkspaceVideo('stream.m3u8', populate, new AbortController().signal)).rejects.toThrow(VideoUnavailable)
      expect(populate).not.toHaveBeenCalled()
    } },
    { name: 'playlist renamed to mp4', run: async () => {
      await expect(playWorkspaceVideo('clip.mp4', async file => {
        files.set(file.uri, Buffer.from('#EXTM3U\nhttps://example.org/movie.ts'))
      }, new AbortController().signal)).rejects.toThrow(VideoUnavailable)
    } },
    { name: 'cancel during transfer', run: async () => {
      const controller = new AbortController()
      await playWorkspaceVideo('clip.mp4', async file => {
        files.set(file.uri, mp4)
        controller.abort()
      }, controller.signal)
    } },
    { name: 'file changed', run: async () => {
      await expect(playWorkspaceVideo('clip.mp4', async file => {
        files.set(file.uri, mp4)
        throw new Error('changed')
      }, new AbortController().signal)).rejects.toThrow('changed')
    } },
    { name: 'short write', run: async () => {
      const retain = vi.fn()
      const remember = vi.fn()
      await expect(playWorkspaceVideo('clip.mp4', async file => {
        files.set(file.uri, mp4)
        return { ref, cached: false, stat: { ...stat, bytes: mp4.length + 1 } }
      }, new AbortController().signal, { retain, remember })).rejects.toThrow(VideoUnavailable)
      expect(retain).not.toHaveBeenCalled()
      expect(remember).not.toHaveBeenCalled()
    } },
  ].map(({ name, run }) => ({ name, run: async () => {
    await run()
    expect(player.playVideo).not.toHaveBeenCalled()
    expect(files.size).toBe(0)
  } })), reset)
})

it('removes a staged Android video on decoder failure without exposing the native error', async () => {
  platform.OS = 'android'
  player.playVideo.mockRejectedValueOnce(new Error('private'))
  await expect(playWorkspaceVideo('example.webm', async file => {
    files.set(file.uri, Buffer.from('1a45dfa39f4286810142f7810142f28104', 'hex'))
  }, new AbortController().signal)).rejects.toThrow(VideoUnavailable)
  expect(player.playVideo).toHaveBeenCalledOnce()
  expect(files.size).toBe(0)
})
