import { NativeModules, Platform, ToastAndroid } from 'react-native'
import { randomUUID } from 'expo-crypto'
import { File as LocalFile, FileMode, Paths } from 'expo-file-system'
import { strings as t } from '../locales/i18n'
import type { WorkspaceFileStat } from '../services/session-tools'
import { Alert } from '../ui/alert'
import { currentAndroidExport, DownloadUnavailable, type DownloadRef, type LocalDownload, downloadScope, recordAndroidExport, cacheDownload, type OfficeCopy } from '../services/download-cache'
import { androidViewerMimeType, loadWorkspaceDownload, sanitizeOpenFileName } from '../services/workspace-file-preview'
import { requireSessionTools, useAppStore } from '../state/store'
import { beginDownload, clearDownloadTasks, type DownloadRequest } from '../state/download-tasks'
import { sessionToolsError } from './session-tools-error'

export const downloads = (Platform.OS === 'android' ? NativeModules.DshRemoteDownloads : undefined) as {
  supported: boolean
  mimeForExtension?(extension: string): Promise<string | null>
  openDownload?(uri: string, mimeType: string): Promise<void>
  shareDownload?(uri: string, mimeType: string, title: string): Promise<void>
  chooseFileViewer?(uri: string, mimeType: string, title: string): Promise<void>
  hasPriorExport?(name: string, bytes: number): Promise<boolean>
  prepare(source: string, name: string): Promise<string>
  finish(uri: string, publish: boolean): Promise<void>
} | undefined

useAppStore.subscribe((state, previous) => {
  if ((state.config !== previous.config || state.selectedDevice !== previous.selectedDevice)
    && downloadScope(state) !== downloadScope(previous)) clearDownloadTasks()
})

export async function openAndroidDownload(
  uri: string, safeName: string, signal: AbortSignal, action: 'open' | 'choose' | 'share' = 'choose',
) {
  if (Platform.OS !== 'android' || !uri.startsWith('content://')) return
  const type = await androidViewerMimeType(safeName, downloads?.mimeForExtension)
  if (signal.aborted) return
  if (action === 'share') {
    if (!downloads?.shareDownload) throw new DownloadUnavailable()
    await downloads.shareDownload(uri, type, t.tools.shareFile)
  } else if (action === 'open' && downloads?.openDownload) {
    await downloads.openDownload(uri, type)
  } else if (action === 'choose' && downloads?.chooseFileViewer) {
    await downloads.chooseFileViewer(uri, type, t.tools.openExternal)
  } else {
    const launcher = await import('expo-intent-launcher')
    if (!signal.aborted) await launcher.startActivityAsync('android.intent.action.VIEW', { data: uri, flags: 1, type })
  }
}

export async function checkExport(
  ref: DownloadRef | undefined, currentStat: () => Promise<WorkspaceFileStat>,
  filename: string, signal: AbortSignal, saving: boolean,
) {
  const exported = await currentAndroidExport(ref, currentStat, signal)
  if (signal.aborted) return false
  // External previews create no public copy. Only warn before saving a possible duplicate.
  if (saving && !exported && downloads?.supported && downloads.hasPriorExport) {
    const size = (await currentStat()).bytes
    if (size !== undefined && await downloads.hasPriorExport(filename, size)) {
      if (signal.aborted) return false
      const repeat = await new Promise<boolean>(resolve => Alert.alert(t.tools.download, t.tools.confirmRedownload, [
        { text: t.common.cancel, style: 'cancel', onPress: () => resolve(false) },
        { text: t.tools.redownload, onPress: () => resolve(true) },
      ], { onDismiss: () => resolve(false) }))
      if (!repeat || signal.aborted) return false
    }
  }
  return exported
}

export async function saveWorkspaceDownload(
  request: DownloadRequest,
  source?: (signal: AbortSignal) => Promise<{ local?: LocalDownload }>,
  office?: OfficeCopy,
) {
  const { ref, sessionId, path, filename } = request
  const ios = Platform.OS === 'ios'
  if ((!ios && !downloads?.supported) || ref.scope !== downloadScope(useAppStore.getState())) return
  const job = beginDownload(request)
  if (!job) return
  const { signal } = job
  let temporary: LocalFile | undefined
  try {
    const tools = requireSessionTools(sessionId)
    const local = (await source?.(signal))?.local
    if (signal.aborted) return
    let verified = local?.stat
    const currentStat = async () => verified ??= await tools.statFile(sessionId, path, signal)
    const exported = ios ? undefined : await checkExport(ref, currentStat, filename, signal, true)
    if (signal.aborted) return
    if (exported === false) return job.cancel()
    if (exported) {
      job.complete(exported, verified)
      ToastAndroid.show(t.tools.alreadySaved, ToastAndroid.SHORT)
      return
    }
    const staging = new LocalFile(Paths.cache, `workspace-download-${randomUUID()}-${sanitizeOpenFileName(filename)}`)
    temporary = staging
    staging.create()
    const write = async (reader: typeof tools | LocalDownload['reader']) => {
      const output = staging.open(FileMode.Truncate)
      try {
        return await loadWorkspaceDownload(reader, sessionId, path, bytes => output.writeBytes(bytes), signal, job.progress)
      } finally {
        output.close()
      }
    }
    let cached = !!local
    const stat = local ? await write(local.reader).catch(error => {
      if (signal.aborted || !(error instanceof DownloadUnavailable)) throw error
      cached = false
      return write(tools)
    }) : await write(tools)
    if (signal.aborted) return
    const cacheStaging = async () => {
      const input = staging.open(FileMode.ReadOnly)
      try {
        return await cacheDownload(ref, stat, (_, length) => input.readBytes(length), signal, office)
      } finally {
        input.close()
      }
    }
    if (ios) {
      if (!cached && !await cacheStaging()) {
        if (!signal.aborted) job.fail(t.tools.inboxSaveFailed)
        return
      }
      job.complete(undefined, stat)
      return
    }
    if (!downloads) throw new DownloadUnavailable()
    const uri = await downloads.prepare(staging.uri, filename)
    job.publishing()
    await downloads.finish(uri, !signal.aborted)
    if (signal.aborted) return
    job.complete(uri, stat)
    ToastAndroid.show(t.tools.savedToDownloads, ToastAndroid.SHORT)
    if (!cached) {
      cached = await cacheStaging().catch(() => false)
      if (!cached && !signal.aborted) ToastAndroid.show(t.tools.savedWithoutCache, ToastAndroid.SHORT)
    }
    await recordAndroidExport(ref, stat, uri, staging.uri, signal)
  } catch (error) {
    if (!signal.aborted) {
      const message = sessionToolsError(error, 'file')
      job.fail(message)
      if (!ios) ToastAndroid.show(message, ToastAndroid.SHORT)
    }
  } finally {
    try { if (temporary?.exists) temporary.delete() } catch { /* Best effort cache cleanup. */ }
  }
}
