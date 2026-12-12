import * as RN from 'react-native'
import { Paths } from 'expo-file-system'
import * as FileSystem from 'expo-file-system/legacy'
import { randomUUID } from 'expo-crypto'
import { createChatImageSaver, type ChatImageSaveDeps } from './chat-image-save'
import { exportIosFile } from './ios-file-export'

/** Platform defaults for `createChatImageSaver`; see workspace-file-viewer for the same pipeline. */
export function createDefaultChatImageSaver() {
  const downloads = (RN.Platform.OS === 'android' ? RN.NativeModules.DshRemoteDownloads : undefined) as {
    supported: boolean
    prepare(source: string, name: string): Promise<string>
    finish(uri: string, publish: boolean): Promise<void>
  } | undefined
  const deps: ChatImageSaveDeps = {
    platform: RN.Platform.OS,
    downloads,
    requestDirectoryPermissions: typeof FileSystem?.StorageAccessFramework?.requestDirectoryPermissionsAsync === 'function'
      ? async () => {
          const result = await FileSystem.StorageAccessFramework.requestDirectoryPermissionsAsync()
          return { granted: result.granted, directoryUri: 'directoryUri' in result ? result.directoryUri : '' }
        }
      : undefined,
    createSafFile: (directoryUri, name, mediaType) =>
      FileSystem.StorageAccessFramework.createFileAsync(directoryUri, name, mediaType),
    writeSafFile: (safUri, base64) => FileSystem.writeAsStringAsync(safUri, base64, {
      encoding: FileSystem.EncodingType.Base64,
    }),
    cacheUri: Paths.cache.uri,
    joinCachePath: name => `${Paths.cache.uri.replace(/\/+$/u, '')}/${name}`,
    copyToCache: (sourceUri, targetUri) => FileSystem.copyAsync({ from: sourceUri, to: targetUri }),
    // The payload is already validated base64; write it without a decode/re-encode round trip.
    writeCacheBase64: (targetUri, base64) => FileSystem.writeAsStringAsync(targetUri, base64, {
      encoding: FileSystem.EncodingType.Base64,
    }),
    readCacheBase64: sourceUri => FileSystem.readAsStringAsync(sourceUri, { encoding: FileSystem.EncodingType.Base64 }),
    deleteFile: uri => FileSystem.deleteAsync(uri, { idempotent: true }),
    exportOnIos: (name, destination, write, signal) => exportIosFile(name, destination, file => write(file.uri), signal),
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
