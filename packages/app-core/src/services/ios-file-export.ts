import { randomUUID } from 'expo-crypto'
import { Directory, File, Paths } from 'expo-file-system'
import { Platform } from 'react-native'
import { sanitizeOpenFileName } from './workspace-file-preview'

export type IosFileDestination = 'photos' | 'files' | 'share'

export function isPhotosPermissionDenied(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ERR_PHOTOS_PERMISSION'
}

const directoryPrefix = 'remote-export-'
const staleExportMs = 10 * 60_000
let exporting = false
const caching = new Set<string>()

function removeExport(directory: Directory) {
  try {
    if (directory.exists) directory.delete()
  } catch {
    // A future export can clean up the staging directory.
  }
}

export async function exportIosFile(
  name: string,
  destination: IosFileDestination,
  populate: (file: File) => Promise<void>,
  signal?: AbortSignal,
  onSaved?: (file: File) => Promise<void>,
): Promise<boolean> {
  if (Platform.OS !== 'ios' || exporting || signal?.aborted) return false
  const directory = new Directory(Paths.cache, directoryPrefix + randomUUID())
  exporting = true
  try {
    const { requireOptionalNativeModule } = await import('expo')
    const native = requireOptionalNativeModule<{
      exportFile(uri: string, destination: IosFileDestination): Promise<boolean>
    }>('RemoteFileExport')
    if (!native) throw new Error('File export is unavailable')
    if (signal?.aborted) return false
    // A previous export may still be reading its staged file for the offline copy.
    try {
      for (const entry of Paths.cache.list()) {
        if (entry instanceof Directory && entry.name.startsWith(directoryPrefix) && !caching.has(entry.name)
          && Date.now() - (entry.info().modificationTime ?? 0) >= staleExportMs) {
          entry.delete()
        }
      }
    } catch {
      // Cache cleanup is best-effort.
    }
    directory.create()
    const file = new File(directory, sanitizeOpenFileName(name))
    await populate(file)
    if (signal?.aborted) return false
    const exported = await native.exportFile(file.uri, destination)
    if (exported && !signal?.aborted && destination !== 'share' && onSaved) {
      // The picker has finished. Keep the file alive for the cache, without
      // holding the picker lock or delaying the save result.
      caching.add(directory.name)
      void Promise.resolve().then(() => onSaved(file)).catch(() => {
        // A cache error cannot undo the system save.
      }).finally(() => {
        caching.delete(directory.name)
        removeExport(directory)
      })
    }
    return exported
  } finally {
    exporting = false
    if (!caching.has(directory.name)) removeExport(directory)
  }
}
