import { NativeModules, Platform } from 'react-native'
import { File as LocalFile, Paths } from 'expo-file-system'
import * as FileSystem from 'expo-file-system/legacy'
import { randomUUID } from 'expo-crypto'
import {
  createChatImageSaver,
  type ChatImageSaveDeps,
} from './chat-image-save'

const downloads = NativeModules.DshRemoteDownloads as {
  supported: boolean
  prepare(source: string, name: string): Promise<string>
  finish(uri: string, publish: boolean): Promise<void>
} | undefined

/** Platform defaults for `createChatImageSaver`; see workspace-file-viewer for the same pipeline. */
export function createDefaultChatImageSaver() {
  const deps: ChatImageSaveDeps = {
    platform: Platform.OS,
    downloads,
    requestDirectoryPermissions: typeof FileSystem?.StorageAccessFramework?.requestDirectoryPermissionsAsync === 'function'
      ? async () => {
          const result = await FileSystem.StorageAccessFramework.requestDirectoryPermissionsAsync()
          return { granted: result.granted, directoryUri: 'directoryUri' in result ? result.directoryUri : '' }
        }
      : undefined,
    createSafFile: (directoryUri, name, mediaType) =>
      FileSystem.StorageAccessFramework.createFileAsync(directoryUri, name, mediaType),
    writeSafFile: (safUri, bytes) => FileSystem.writeAsStringAsync(safUri, bytesToBase64(bytes), {
      encoding: FileSystem.EncodingType.Base64,
    }),
    cacheUri: Paths.cache.uri,
    joinCachePath: name => `${Paths.cache.uri.replace(/\/+$/u, '')}/${name}`,
    copyToCache: (sourceUri, targetUri) => FileSystem.copyAsync({ from: sourceUri, to: targetUri }),
    writeCacheBytes: (targetUri, bytes) => FileSystem.writeAsStringAsync(targetUri, bytesToBase64(bytes), {
      encoding: FileSystem.EncodingType.Base64,
    }),
    readCacheBytes: async sourceUri =>
      base64ToBytes(await FileSystem.readAsStringAsync(sourceUri, { encoding: FileSystem.EncodingType.Base64 })),
    deleteFile: uri => FileSystem.deleteAsync(uri, { idempotent: true }),
    moveToDocument: async (tempUri, name) => {
      const saved = new LocalFile(Paths.document, name)
      await new LocalFile(tempUri).move(saved, { overwrite: true })
    },
    sweepStaleCacheFiles: async (prefix, maxAgeMs) => {
      const cacheDirUri = Paths.cache.uri
      if (!cacheDirUri) return
      const entries = await FileSystem.readDirectoryAsync(cacheDirUri)
      const now = Date.now()
      for (const entry of entries) {
        if (!entry.startsWith(prefix)) continue
        const targetUri = `${cacheDirUri.replace(/\/+$/u, '')}/${entry}`
        const info = await FileSystem.getInfoAsync(targetUri).catch(() => undefined)
        const modifiedMs = info && 'modificationTime' in info && typeof info.modificationTime === 'number'
          ? info.modificationTime * 1000
          : undefined
        if (maxAgeMs === 0 || modifiedMs === undefined || now - modifiedMs >= maxAgeMs) {
          await FileSystem.deleteAsync(targetUri, { idempotent: true }).catch(() => {})
        }
      }
    },
    uuid: () => randomUUID(),
  }
  return createChatImageSaver(deps)
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = ''
  const chunk = 0x8000
  for (let offset = 0; offset < bytes.length; offset += chunk) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunk))
  }
  return btoa(binary)
}

function base64ToBytes(value: string): Uint8Array {
  const binary = atob(value)
  const bytes = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index)
  return bytes
}
