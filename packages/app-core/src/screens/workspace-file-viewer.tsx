import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  ActivityIndicator,
  FlatList,
  Image,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  useWindowDimensions,
  View,
} from 'react-native'
import { checkExport, downloads, openAndroidDownload, saveWorkspaceDownload } from './workspace-download'
import { useDownloadTasks } from '../state/download-tasks'
import { copyText } from '../ui/copy-text'
import { randomUUID } from 'expo-crypto'
import { File as LocalFile, FileMode, Paths } from 'expo-file-system'
import * as FileSystem from 'expo-file-system/legacy'
import { ChevronLeft, Code, Copy, Download, ExternalLink, MoreHorizontal, Play, RefreshCw, TextSelect, X } from 'lucide-react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { strings as t } from '../locales/i18n'
import { isMessageFilePath, formatSubmittedFileSize } from './chat/submitted-files'
import { isOutsideWorkspaceError, isUnsupportedSessionTool, sessionToolsError } from './session-tools-error'
import { chatImageErrorKey } from '../services/chat-image-error'
import { exportIosFile, isPhotosPermissionDenied, type IosFileDestination } from '../services/ios-file-export'
import { orphanedVideo, playWorkspaceVideo, resolveStagedVideo, VideoUnavailable, type StagedVideo } from '../services/workspace-video'
import {
  cacheDownload, downloadScope, DownloadUnavailable, recordAndroidExport, resolveDownload, workspaceDownloadRef,
  type DownloadRef, type LocalDownload, type OfficeCopy,
} from '../services/download-cache'
import type { WorkspaceFileStat } from '../services/session-tools'
import { PdfPreview } from './pdf-preview'
import { HtmlPreview } from './html-preview'
import { htmlSourceChunks, isHtmlPreviewPath, tryHtmlPreview } from '../services/html-preview'
import {
  classifyWorkspaceFile,
  loadWorkspaceDownload,
  loadWorkspacePreview,
  loadWorkspaceTextPreview,
  PREVIEW_CHUNK_BYTES,
  safeOpenMimeType,
  sameFileIdentity,
  sanitizeOpenFileName,
  workspaceVideoExtension,
  WORKSPACE_PREVIEW_INVALID,
  WORKSPACE_PREVIEW_TOO_LARGE,
  WORKSPACE_PREVIEW_UNSUPPORTED,
  type WorkspaceDownloadProgress,
  type WorkspaceReader,
} from '../services/workspace-file-preview'

export { safeOpenMimeType, sanitizeOpenFileName }
import { workspaceUploadMaxBytes } from '@ds-harness-remote/protocol'
import { requireSessionTools, useAppStore } from '../state/store'
import { Alert } from '../ui/alert'
import { AnimatedEllipsisLabel } from '../ui/animated-ellipsis'
import { BlurHeaderFrame, Button, IconButton, TopBar } from '../ui/components'
import { DshFileTypeIcon } from '../ui/dsh-icons'
import { MarkdownLinkProvider, NativeMarkdown, markdownFilePath, markdownPlainText, openSafeExternalUrl } from '../ui/markdown'
import { SelectableText, TextSelectionScopeProvider, clearActiveAndroidSelectionScope } from '../ui/selectable-text'
import { IosFileActions, iosFileActionLabel } from '../ui/ios-file-actions'
import { continuousRadius, elevationStyle, monoFontFamily } from '../ui/platform-style'
import { floatingShadow, radius, spacing, type } from '../ui/theme'
import { useTheme } from '../ui/theme-context'

const NOTICE_DISMISS_MS = 2500
const OPEN_CACHE_PREFIX = 'workspace-open-'
const STALE_OPEN_CACHE_MS = 10 * 60_000
const PROGRESS_TRACK_HEIGHT = 6
const progressFont = Platform.OS === 'android' ? 'monospace' : monoFontFamily

async function copyLocalFile(
  source: LocalFile, target: LocalFile, signal: AbortSignal,
  onProgress?: (progress: WorkspaceDownloadProgress) => void,
) {
  const input = source.open(FileMode.ReadOnly)
  try {
    const output = target.open(FileMode.Truncate)
    try {
      const totalBytes = input.size ?? source.size
      let receivedBytes = 0
      onProgress?.({ receivedBytes, totalBytes })
      let lastUpdate = Date.now()
      while (receivedBytes < totalBytes && !signal.aborted) {
        const bytes = input.readBytes(Math.min(PREVIEW_CHUNK_BYTES, totalBytes - receivedBytes))
        if (bytes.byteLength === 0) throw new Error('Unexpected end of temporary download')
        output.writeBytes(bytes)
        receivedBytes += bytes.byteLength
        if (receivedBytes === totalBytes || Date.now() - lastUpdate >= 16) {
          onProgress?.({ receivedBytes, totalBytes })
          await new Promise(resolve => setTimeout(resolve, 0))
          lastUpdate = Date.now()
        }
      }
    } finally {
      output.close()
    }
  } finally {
    input.close()
  }
}

function fileBasename(path: string): string {
  const clean = path.replace(/[\\/]+$/u, '')
  return clean.split(/[\\/]/u).pop() || clean || 'file'
}

async function sweepStaleOpenTempFiles(maxAgeMs = STALE_OPEN_CACHE_MS): Promise<void> {
  try {
    const cacheDirUri = Paths.cache.uri
    if (!cacheDirUri) return
    const entries = await FileSystem.readDirectoryAsync(cacheDirUri)
    const now = Date.now()
    for (const entry of entries) {
      const video = orphanedVideo(entry)
      if (!video && !entry.startsWith(OPEN_CACHE_PREFIX)) continue
      const targetUri = `${cacheDirUri.replace(/\/+$/u, '')}/${entry}`
      const info = await FileSystem.getInfoAsync(targetUri).catch(() => undefined)
      const modifiedMs = info && 'modificationTime' in info && typeof info.modificationTime === 'number'
        ? info.modificationTime * 1000
        : undefined
      if (video || maxAgeMs === 0 || modifiedMs === undefined || now - modifiedMs >= maxAgeMs) {
        await FileSystem.deleteAsync(targetUri, { idempotent: true }).catch(() => {})
      }
    }
  } catch {
    // Best-effort cache cleanup only.
  }
}

type FileSourceProps = {
  offline?: boolean
  savedFile?: { local: LocalDownload; uri?: string }
  botFile?: { ref: DownloadRef; onRefresh?: () => void }
}

export function WorkspaceFileViewer({
  sessionId,
  file,
  offline,
  savedFile,
  botFile,
  leadingMode,
  onLeadingPress,
  onOpenFile,
  onOpenDirectory,
  menuOpen: controlledMenuOpen,
  onMenuOpenChange,
  railOpen: controlledRailOpen,
  onRailOpenChange,
}: FileSourceProps & {
  sessionId: string
  file: string
  leadingMode: 'close' | 'back'
  onLeadingPress: () => void
  onOpenFile?: (path: string) => void
  onOpenDirectory?: (dirPath: string) => void
  menuOpen?: boolean
  onMenuOpenChange?: (open: boolean) => void
  railOpen?: boolean
  onRailOpenChange?: (open: boolean) => void
}) {
  const { colors, scheme, highContrast } = useTheme()
  const insets = useSafeAreaInsets()
  const { width: windowWidth, height: windowHeight, fontScale } = useWindowDimensions()
  const [text, setText] = useState<string>()
  const [binary, setBinary] = useState<Awaited<ReturnType<typeof loadWorkspacePreview>>>()
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<{ message: string; retryable: boolean; previewUnavailable?: boolean }>()
  const [notice, setNotice] = useState<string>()
  const [revision, setRevision] = useState(0)
  const scope = useAppStore(downloadScope)
  const [copyStatus, setCopyStatus] = useState<'localCopy' | 'remoteChanged' | 'staged'>()
  const [originalOnly, setOriginalOnly] = useState(false)
  const officeCopy = useRef<OfficeCopy | undefined>(undefined)
  const [selectingText, setSelectingText] = useState(false)
  const [htmlSource, setHtmlSource] = useState(false)
  const sourceScrollY = useRef(0)
  const [fileBytes, setFileBytes] = useState<number>()
  const [preparing, setDownloading] = useState(false)
  const downloadKey = workspaceDownloadRef(scope, sessionId, file)?.key
  const activeDownload = useDownloadTasks(state => state.tasks.find(item => item.ref.key === downloadKey && item.state === 'running'))
  const downloading = preparing || !!activeDownload
  const [opening, setOpening] = useState<'open' | 'choose' | 'video'>()
  const [videoFailed, setVideoFailed] = useState(false)
  const stagedVideo = useRef<StagedVideo | undefined>(undefined)
  const [iosDestination, setIosDestination] = useState<IosFileDestination>()
  const sharing = opening !== undefined || iosDestination !== undefined
  const [localProgress, setTransferProgress] = useState<WorkspaceDownloadProgress>()
  const transferProgress = activeDownload ?? localProgress
  const [uncontrolledMenuOpen, setUncontrolledMenuOpen] = useState(false)
  const [uncontrolledRailOpen, setUncontrolledRailOpen] = useState(false)
  const downloadController = useRef<AbortController | undefined>(undefined)
  const shareController = useRef<AbortController | undefined>(undefined)
  const pendingCopy = useRef<AbortController | undefined>(undefined)
  const noticeTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const onOpenDirectoryRef = useRef(onOpenDirectory)
  onOpenDirectoryRef.current = onOpenDirectory
  const onMenuOpenChangeRef = useRef(onMenuOpenChange)
  onMenuOpenChangeRef.current = onMenuOpenChange
  const onRailOpenChangeRef = useRef(onRailOpenChange)
  onRailOpenChangeRef.current = onRailOpenChange

  const isControlledMenuOpen = controlledMenuOpen !== undefined
  const isControlledRailOpen = controlledRailOpen !== undefined

  const menuOpen = controlledMenuOpen ?? uncontrolledMenuOpen
  const setMenuOpen = useCallback((next: boolean) => {
    if (!isControlledMenuOpen) setUncontrolledMenuOpen(next)
    onMenuOpenChangeRef.current?.(next)
  }, [isControlledMenuOpen])

  const railOpen = controlledRailOpen ?? uncontrolledRailOpen
  const setRailOpen = useCallback((next: boolean) => {
    if (!isControlledRailOpen) setUncontrolledRailOpen(next)
    onRailOpenChangeRef.current?.(next)
  }, [isControlledRailOpen])

  const ios = Platform.OS === 'ios'
  const filename = fileBasename(file)
  const kind = classifyWorkspaceFile(file)
  const canPlay = workspaceVideoExtension(file, Platform.OS) !== undefined
  const safeName = sanitizeOpenFileName(filename)
  const openMime = safeOpenMimeType(safeName)
  const markdown = /\.(?:md|markdown|mdown)$/i.test(file)
  const html = isHtmlPreviewPath(file)
  const previewHtml = useMemo(() => html && text !== undefined ? tryHtmlPreview(text) : undefined, [html, text])
  const sourceChunks = useMemo(() => html && text !== undefined && previewHtml === undefined
    ? htmlSourceChunks(text) : undefined, [html, text, previewHtml])
  const showingSource = html ? htmlSource || !!sourceChunks : selectingText
  const downloadLimit = useAppStore(({ connection: { stats } }) => workspaceUploadMaxBytes(stats.mode, stats.memberRelayUpload, stats.maxUploadBytes))
  const tooLargeToSave = copyStatus !== 'staged' && copyStatus !== 'localCopy' && fileBytes !== undefined && fileBytes > downloadLimit
  const messageAttachment = !!botFile || isMessageFilePath(file)
  const openLinkedFile = useCallback((path: string) => {
    if (path !== file) onOpenFile?.(path)
  }, [file, onOpenFile])
  const openMarkdownLink = useCallback((href: string) => {
    if (openSafeExternalUrl(href)) return
    const path = markdownFilePath(href, file)
    if (path) openLinkedFile(path)
  }, [file, openLinkedFile])
  const botRef = botFile?.ref
  const forceRefresh = useRef(false)
  const source = useCallback(async (signal: AbortSignal, refresh = false) => {
    const remote = savedFile || offline || botRef ? undefined : requireSessionTools(sessionId)
    const ref = botRef ?? workspaceDownloadRef(scope, sessionId, file)
    // Only structured, content-addressed journal attachments are immutable.
    // A matching path in Markdown alone is not an attachment reference.
    const attachment = isMessageFilePath(file) && useAppStore.getState().messages[sessionId]?.some(item =>
      item.kind === 'message' && item.role === 'user' && item.files?.some(entry =>
        entry.source === 'attachment' && entry.path === file && entry.attachmentId?.startsWith('sha256:')))
    let stat: Promise<WorkspaceFileStat> | undefined
    const remoteStat = remote && !attachment ? () => stat ??= remote.statFile(sessionId, file, signal) : undefined
    const staged = stagedVideo.current
    let video: StagedVideo | undefined
    if (staged) {
      try {
        video = await resolveStagedVideo(staged, ref, remoteStat, signal)
      } finally {
        if (!video && !signal.aborted && stagedVideo.current === staged) {
          staged.release()
          stagedVideo.current = undefined
          setCopyStatus(undefined)
          setVideoFailed(false)
        }
      }
    }
    const { local: cached, changed } = savedFile ? { local: savedFile.local, changed: false }
      : refresh && remote ? {} : await resolveDownload(ref, remoteStat)
    // After a disconnect, the last explicit save may predate the video we just played.
    const local = video && cached && !sameFileIdentity(video.stat, cached.stat) ? undefined : cached
    if (signal.aborted || scope !== downloadScope(useAppStore.getState()) || (botRef && botRef.scope !== scope)) throw new DownloadUnavailable()
    if (!local && !remote && !video) throw new DownloadUnavailable()
    return { ref, local, changed, remote, video }
  }, [scope, sessionId, file, offline, botRef, savedFile])

  const showNotice = useCallback((message: string) => {
    setNotice(message)
    if (noticeTimerRef.current !== undefined) clearTimeout(noticeTimerRef.current)
    noticeTimerRef.current = setTimeout(() => {
      noticeTimerRef.current = undefined
      setNotice(undefined)
    }, NOTICE_DISMISS_MS)
  }, [])

  // Observe terminal transitions even when a small download finishes between renders.
  useEffect(() => {
    if (!ios || !downloadKey || savedFile || botFile) return
    return useDownloadTasks.subscribe(({ tasks }, previous) => {
      const task = tasks.find(item => item.ref.key === downloadKey)
      if (!task || task.state === 'running' || !previous.tasks.some(item =>
        item.controller === task.controller && item.state === 'running')) return
      if (task.state === 'finished') {
        setCopyStatus('localCopy')
        showNotice(t.tools.savedToInbox)
      } else {
        showNotice(task.error ?? t.tools.fileReadFailed)
      }
    })
  }, [ios, downloadKey, savedFile, botFile, showNotice])

  useEffect(() => {
    void sweepStaleOpenTempFiles()
    return () => {
      if (noticeTimerRef.current !== undefined) {
        clearTimeout(noticeTimerRef.current)
        noticeTimerRef.current = undefined
      }
    }
  }, [])

  useEffect(() => {
    setHtmlSource(false)
    sourceScrollY.current = 0
  }, [sessionId, file, scope])

  useEffect(() => {
    setMenuOpen(false)
    setRailOpen(false)
    setDownloading(false)
    setOpening(undefined)
    setVideoFailed(false)
    setIosDestination(undefined)
    setTransferProgress(undefined)
    setNotice(undefined)
    setSelectingText(false)
    return () => {
      downloadController.current?.abort()
      downloadController.current = undefined
      shareController.current?.abort()
      shareController.current = undefined
      stagedVideo.current?.release()
      stagedVideo.current = undefined
      // A confirmed save can finish caching after navigation. Ignore its UI updates.
      pendingCopy.current = undefined
    }
  }, [sessionId, file, scope, botRef, revision, setMenuOpen, setRailOpen])

  useEffect(() => {
    const controller = new AbortController()
    pendingCopy.current = undefined
    setLoading(true)
    setError(undefined)
    setText(undefined)
    setBinary(undefined)
    setCopyStatus(undefined)
    setFileBytes(undefined)
    setOriginalOnly(false)
    officeCopy.current = undefined
    const { signal } = controller
    const preview = async (tools: WorkspaceReader) => {
      if (kind === 'text') {
        const result = await loadWorkspaceTextPreview(tools, sessionId, file, signal)
        if (!signal.aborted) setText(result)
      } else if (kind !== 'unsupported' && kind !== 'video') {
        let origin: WorkspaceFileStat | undefined
        const result = await loadWorkspacePreview(tools, sessionId, file, kind, signal, stat => { origin = stat })
        if (!signal.aborted) {
          if (origin) officeCopy.current = { source: origin, preview: result }
          setBinary(result)
        }
      }
    }
    const run = async () => {
      const refresh = forceRefresh.current
      forceRefresh.current = false
      const { local, remote, changed, video } = await source(signal, refresh)
      if (video) {
        setCopyStatus(local ? 'localCopy' : 'staged')
        setFileBytes(video.stat.bytes)
        return
      }
      if (local) {
        setFileBytes(local.stat.bytes)
        setCopyStatus('localCopy')
        if (kind !== 'office' || local.office) {
          try {
            await preview(local.reader)
            return
          } catch (reason) {
            if (signal.aborted || !remote || !(reason instanceof DownloadUnavailable)) throw reason
          }
        } else if (!remote) {
          setOriginalOnly(true)
          return
        }
        setCopyStatus(undefined)
      }
      if (!remote || signal.aborted) return
      if (changed) setCopyStatus('remoteChanged')
      void remote.statFile(sessionId, file, signal)
        .then(stat => { if (!signal.aborted) setFileBytes(stat.bytes) }).catch(() => {})
      if (kind === 'unsupported' && onOpenDirectoryRef.current !== undefined) {
        try {
          const result = await remote.listFiles(sessionId, file, signal)
          if (!signal.aborted && result !== undefined) onOpenDirectoryRef.current?.(file.replace(/\/+$/u, ''))
        } catch {
          // Linked paths may be folders. Other paths keep the original-file actions.
        }
      } else await preview(remote)
    }
    void run()
      .catch(e => {
        if (controller.signal.aborted) return
        const imageError = kind === 'image' ? chatImageErrorKey(e) : undefined
        const code = e?.code
        const textTooLarge = kind === 'text' && code === WORKSPACE_PREVIEW_TOO_LARGE
        setError({
          message: e instanceof DownloadUnavailable ? t.tools.noLocalCopy
            : imageError === 'imagePreviewBytesTooLarge' ? t.chat.imagePreviewBytesTooLarge
            : textTooLarge ? t.tools.textPreviewTooLarge : sessionToolsError(e, 'file'),
          retryable: !isOutsideWorkspaceError(e),
          previewUnavailable: code === WORKSPACE_PREVIEW_TOO_LARGE || code === WORKSPACE_PREVIEW_INVALID
            || code === WORKSPACE_PREVIEW_UNSUPPORTED || (kind === 'office' && isUnsupportedSessionTool(code))
            || (code === 'document-render/failed' && e.details?.reason !== 'source-changed'),
        })
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false)
      })
    return () => controller.abort()
  }, [sessionId, file, kind, revision, source])

  const writeDownloadedFile = async (
    temporary: LocalFile, signal: AbortSignal, resolved?: Awaited<ReturnType<typeof source>>,
    purpose: 'export' | 'playback' = 'export',
  ) => {
    const { local, remote, ref, video } = resolved ?? await source(signal)
    const write = async (tools: WorkspaceReader) => {
      const handle = temporary.open(FileMode.Truncate)
      try {
        return await loadWorkspaceDownload(
          tools, sessionId, file, bytes => handle.writeBytes(bytes), signal, purpose === 'playback' && tools === local?.reader ? undefined : setTransferProgress,
        )
      } finally {
        handle.close()
      }
    }
    temporary.create()
    if (video) {
      await copyLocalFile(video.file, temporary, signal, setTransferProgress)
      if (signal.aborted || temporary.size !== video.stat.bytes) throw new DownloadUnavailable()
      return { ref, stat: video.stat, cached: !!local }
    }
    if (local) {
      try {
        const stat = await write(local.reader)
        return { ref, stat, cached: true }
      } catch (reason) {
        if (signal.aborted || !remote || !(reason instanceof DownloadUnavailable)) throw reason
      }
    }
    if (!remote) throw new DownloadUnavailable()
    const stat = await write(remote)
    return { ref, stat, cached: false }
  }

  type SavedSource = Awaited<ReturnType<typeof writeDownloadedFile>>
  const remember = async (temporary: LocalFile, saved: SavedSource | undefined, signal: AbortSignal) => {
    if (!saved || saved.cached || signal.aborted) return true
    if (!saved.ref) return false
    try {
      const input = temporary.open(FileMode.ReadOnly)
      try {
        return await cacheDownload(saved.ref, saved.stat, (_, length) => input.readBytes(length), signal, officeCopy.current)
      } finally {
        input.close()
      }
    } catch {
      return false
    }
  }

  const exportFile = async (destination: IosFileDestination) => {
    if (tooLargeToSave || downloadController.current || shareController.current) return
    setMenuOpen(false)
    const controller = new AbortController()
    const { signal } = controller
    shareController.current = controller
    setIosDestination(destination)
    setTransferProgress({ receivedBytes: 0, totalBytes: fileBytes })
    try {
      let saved: SavedSource | undefined
      await exportIosFile(filename, destination, async temporary => {
        saved = await writeDownloadedFile(temporary, signal)
      }, signal, async temporary => {
        if (signal.aborted) return
        pendingCopy.current = controller
        showNotice(destination === 'photos' ? t.tools.savedToPhotos : t.tools.downloaded)
        const cached = await remember(temporary, saved, signal)
        if (pendingCopy.current !== controller) return
        pendingCopy.current = undefined
        if (cached) setCopyStatus('localCopy')
        else showNotice(t.tools.savedWithoutCache)
      })
    } catch (error) {
      if (!signal.aborted) {
        const code = typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined
        Alert.alert(iosFileActionLabel[destination], isPhotosPermissionDenied(error) ? t.tools.photosPermissionDenied
          : code === WORKSPACE_PREVIEW_TOO_LARGE ? t.tools.downloadTooLarge : sessionToolsError(error, 'file'))
      }
    } finally {
      if (shareController.current === controller) {
        shareController.current = undefined
        setIosDestination(undefined)
        setTransferProgress(undefined)
      }
    }
  }

  const androidSource = async (signal: AbortSignal, saving: boolean) => {
    const resolved = await source(signal)
    const { ref, local, remote, video } = resolved
    let stat = video?.stat ?? local?.stat
    const currentStat = async () => {
      if (stat) return stat
      if (!remote) throw new DownloadUnavailable()
      stat = await remote.statFile(sessionId, file, signal)
      return stat
    }
    const exported = await checkExport(ref, currentStat, filename, signal, saving)
    if (exported === false) return
    return { resolved, exported }
  }

  const download = async () => {
    if ((!ios && Platform.OS !== 'android') || iosDestination || tooLargeToSave || downloading || downloadController.current || shareController.current) return
    if (!ios && pendingCopy.current) {
      showNotice(t.tools.downloaded)
      return
    }
    const ref = workspaceDownloadRef(scope, sessionId, file)
    if (ref && !offline && !botFile && (ios || (downloads?.supported && !stagedVideo.current))) {
      const session = useAppStore.getState().sessions.find(item => item.sessionId === sessionId)
      void saveWorkspaceDownload({
        ref, sessionId, path: file, filename, totalBytes: fileBytes,
        backend: session?.backend ?? (sessionId.startsWith('codex:') ? 'codex' : 'harness'),
      }, source, officeCopy.current)
      return
    }
    if (ios) return
    const controller = new AbortController()
    downloadController.current = controller
    setDownloading(true)
    setTransferProgress({ receivedBytes: 0, totalBytes: fileBytes })
    let uri: string | undefined
    let temporary: LocalFile | undefined
    try {
      const { signal } = controller
      const selection = await androidSource(signal, true)
      if (!selection || signal.aborted) return
      const { resolved, exported } = selection
      if (exported) {
        showNotice(t.tools.alreadySaved)
        return
      }
      const directory = downloads?.supported
        ? undefined
        : await FileSystem.StorageAccessFramework.requestDirectoryPermissionsAsync()
      if (controller.signal.aborted || (directory !== undefined && !directory.granted)) return
      const staging = new LocalFile(Paths.cache, `workspace-download-${randomUUID()}-${safeName}`)
      temporary = staging
      const saved = await writeDownloadedFile(staging, signal, resolved)
      if (signal.aborted) return
      let published: string
      if (downloads?.supported) {
        published = await downloads.prepare(staging.uri, filename)
        await downloads.finish(published, !signal.aborted)
        if (signal.aborted) return
      } else {
        if (directory === undefined || !directory.granted) return
        uri = await FileSystem.StorageAccessFramework.createFileAsync(directory.directoryUri, safeName, openMime)
        if (signal.aborted) return
        await copyLocalFile(staging, new LocalFile(uri), signal)
        if (signal.aborted) return
        published = uri
        uri = undefined
      }
      // The system file is ready. Keep only the staging file alive for the offline copy and receipt.
      pendingCopy.current = controller
      downloadController.current = undefined
      setDownloading(false)
      setTransferProgress(undefined)
      showNotice(downloads?.supported ? t.tools.savedToDownloads : t.tools.downloaded)
      const cached = await remember(staging, saved, signal)
      await recordAndroidExport(saved.ref, saved.stat, published, staging.uri, signal)
      if (pendingCopy.current !== controller) return
      pendingCopy.current = undefined
      if (cached) setCopyStatus('localCopy')
      else showNotice(t.tools.savedWithoutCache)
    } catch (e) {
      if (!controller.signal.aborted) {
        Alert.alert(
          t.tools.download,
          typeof e === 'object' && e !== null && 'code' in e && e.code === 'workspace-preview/too-large'
            ? t.tools.downloadTooLarge
            : sessionToolsError(e, 'file'),
        )
      }
    } finally {
      try {
        if (temporary?.exists) temporary.delete()
      } catch (e) {
        if (!controller.signal.aborted) Alert.alert(t.tools.download, sessionToolsError(e, 'file'))
      }
      if (uri) await FileSystem.deleteAsync(uri, { idempotent: true }).catch(() => {})
      if (downloadController.current === controller) {
        downloadController.current = undefined
        setDownloading(false)
        setTransferProgress(undefined)
      }
    }
  }

  const openLabels = { open: t.tools.openDownload, choose: t.tools.openExternal, video: t.tools.playVideo }
  const openFile = async (action: keyof typeof openLabels) => {
    if ((action !== 'video' && Platform.OS !== 'android') || tooLargeToSave || shareController.current || downloadController.current) return
    setMenuOpen(false)
    const controller = new AbortController()
    shareController.current = controller
    setOpening(action)
    let temporary: LocalFile | undefined
    try {
      if (action === 'video') {
        const resolved = await source(controller.signal)
        await playWorkspaceVideo(file, async staging => {
          const saved = await writeDownloadedFile(staging, controller.signal, resolved, 'playback')
          if (!controller.signal.aborted) setTransferProgress(undefined)
          return saved
        }, controller.signal, {
          previous: resolved.video,
          remember,
          retain(video, cached) {
            stagedVideo.current = video
            setCopyStatus(cached ? 'localCopy' : 'staged')
            setFileBytes(video.stat.bytes)
          },
        })
        if (!controller.signal.aborted) setVideoFailed(false)
        return
      }
      if (savedFile?.uri) {
        await openAndroidDownload(savedFile.uri, safeName, controller.signal, action)
        return
      }
      await sweepStaleOpenTempFiles()
      const selection = await androidSource(controller.signal, false)
      if (!selection || controller.signal.aborted) return
      const { resolved, exported } = selection
      let contentUri = exported
      if (!contentUri) {
        temporary = new LocalFile(Paths.cache, `${OPEN_CACHE_PREFIX}${randomUUID()}-${safeName}`)
        await writeDownloadedFile(temporary, controller.signal, resolved)
        if (controller.signal.aborted) return
        contentUri = await FileSystem.getContentUriAsync(temporary.uri)
      }
      if (controller.signal.aborted) return
      setTransferProgress(undefined)
      try {
        await openAndroidDownload(contentUri, safeName, controller.signal, action)
        // External Android apps read `content://` asynchronously; leave cleanup to stale sweep.
        temporary = undefined
      } catch {
        if (!controller.signal.aborted) Alert.alert(openLabels[action], t.tools.openExternalUnavailable)
      }
    } catch (e) {
      if (!controller.signal.aborted) {
        if (action === 'video' && e instanceof VideoUnavailable) setVideoFailed(true)
        Alert.alert(
          openLabels[action],
          e instanceof VideoUnavailable ? t.tools.videoPlaybackFailed
            : typeof e === 'object' && e !== null && 'code' in e && e.code === WORKSPACE_PREVIEW_TOO_LARGE
            ? t.tools.downloadTooLarge
            : sessionToolsError(e, 'file'),
        )
      }
    } finally {
      try {
        if (temporary?.exists) temporary.delete()
      } catch {}
      if (shareController.current === controller) {
        shareController.current = undefined
        setOpening(undefined)
        setTransferProgress(undefined)
      }
    }
  }

  const openFileRef = useRef(openFile)
  openFileRef.current = openFile
  const autoPlayed = useRef(false)
  useEffect(() => {
    if (!savedFile || !canPlay || loading || error || autoPlayed.current) return
    autoPlayed.current = true
    void openFileRef.current('video')
  }, [savedFile, canPlay, loading, error])

  const copyPath = async () => {
    setMenuOpen(false)
    if (messageAttachment) return
    await copyText(file)
    showNotice(t.tools.pathCopied)
  }

  const copyContent = async () => {
    setMenuOpen(false)
    if (loading || error !== undefined || text === undefined) return
    try {
      await copyText(text)
      showNotice(t.messageActions.copied)
    } catch {
      Alert.alert(t.tools.copyContent, t.tools.failed)
    }
  }

  const formattedSize = fileBytes !== undefined ? formatSubmittedFileSize(fileBytes) : undefined
  const canDownloadToInbox = ios && !!downloadKey && !offline && !botFile && !savedFile
  const refreshDisabled = loading || downloading || sharing || (!!botFile && !botFile.onRefresh)
  const showFileActions = !loading && error === undefined && (kind === 'unsupported' || kind === 'video' || originalOnly)
  const defaultAction = kind === 'unsupported' ? 'open' : 'choose'
  const externalAction = Platform.OS === 'android' && !tooLargeToSave && (
    <Button label={openLabels[defaultAction]} icon={ExternalLink} variant="secondary"
      disabled={sharing || downloading}
      loading={opening === defaultAction}
      onPress={() => void openFile(defaultAction)} />
  )
  const copyNotice = copyStatus && copyStatus !== 'staged' && !loading && !error && (
    <Text style={[styles.caption, { color: colors.muted }]}>{t.tools[copyStatus]}</Text>
  )
  // Keep the centered file card still when progress appears or the byte count changes width.
  const progress = (
    <View style={styles.progressSlot}>
      <View style={[styles.progressSlot, { minHeight: PROGRESS_TRACK_HEIGHT + spacing.xs + Math.ceil(type.small.lineHeight * fontScale) }]}>
        {transferProgress ? (
          <FileTransferProgress {...transferProgress}
            label={opening ? openLabels[opening]
              : iosDestination === 'share' ? t.tools.shareFile : t.tools.downloading} />
        ) : showFileActions && copyNotice}
      </View>
      {(canDownloadToInbox || activeDownload || (showFileActions && !ios)) && (
        <Text
          accessibilityElementsHidden={!activeDownload}
          importantForAccessibility={activeDownload ? 'auto' : 'no'}
          style={[styles.downloadHint, { color: colors.muted, opacity: activeDownload ? 1 : 0 }]}
        >
          {t.tools.backgroundDownloadHint}
        </Text>
      )}
    </View>
  )
  const headerBar = (
    <TopBar
      title={filename}
      centered
      titleAlign="center"
      onBack={onLeadingPress}
      backIcon={leadingMode === 'close' ? X : ChevronLeft}
      backLabel={leadingMode === 'close' ? t.common.close : t.common.back}
      action={
        <IconButton
          label={t.tools.moreFileActions}
          icon={MoreHorizontal}
          onPress={() => setMenuOpen(true)}
        />
      }
    />
  )

  return (
    <View style={[styles.root, { backgroundColor: colors.background }]}>
      <BlurHeaderFrame header={headerBar}>
        {headerHeight => (
          <View style={styles.body}>
            {loading && (
              <View style={[styles.flex, styles.centerState, { paddingTop: headerHeight }]}>
                <ActivityIndicator color={colors.muted} />
                <Text style={{ color: colors.muted }}>
                  {kind === 'office' ? t.tools.officeLoading : t.tools.previewLoading}
                </Text>
              </View>
            )}

            {!loading && error !== undefined && (
              <View style={[styles.flex, styles.centerState, { paddingTop: headerHeight }]}>
                <Text accessibilityRole="alert" style={[styles.errorText, { color: colors.danger }]}>
                  {error.message}
                </Text>
                {error.retryable && <Button label={t.tools.retry} disabled={refreshDisabled} onPress={() => setRevision(v => v + 1)} />}
                {(savedFile || error.previewUnavailable) && externalAction}
              </View>
            )}

            {showFileActions && (
              <ScrollView
                style={styles.flex}
                contentContainerStyle={[styles.centerState, {
                  flexGrow: 1,
                  paddingTop: headerHeight + spacing.md,
                  paddingBottom: Math.max(spacing.xl, insets.bottom),
                }]}
              >
                <DshFileTypeIcon path={file} size={42} scheme={scheme} highContrast={highContrast} />
                <Text style={[styles.unsupportedTitle, { color: colors.ink }]} numberOfLines={2}>
                  {filename}
                </Text>
                {formattedSize && <Text style={[styles.unsupportedBody, { color: colors.muted }]}>{formattedSize}</Text>}
                {(!canPlay || tooLargeToSave) && (
                  <Text style={[styles.unsupportedBody, { color: colors.muted }]}>
                    {tooLargeToSave ? t.tools.downloadTooLarge : t.tools.previewUnsupported}
                  </Text>
                )}
                {(Platform.OS === 'android' || (canPlay && !tooLargeToSave)) && (
                  <View style={Platform.OS === 'android' ? styles.androidFileActions : undefined}>
                    {canPlay && !tooLargeToSave && (
                      <Button label={t.tools.playVideo} icon={Play}
                        disabled={downloading || sharing}
                        loading={opening === 'video'}
                        onPress={() => void openFile('video')} />
                    )}
                    {(!canPlay || videoFailed) && externalAction}
                    {Platform.OS === 'android' && !savedFile && (
                      <Button
                        label={t.tools.download}
                        loadingLabel={t.tools.downloading}
                        icon={Download}
                        variant={canPlay ? 'secondary' : 'primary'}
                        disabled={tooLargeToSave || sharing || downloading}
                        loading={downloading}
                        onPress={() => void download()}
                      />
                    )}
                  </View>
                )}
                {!ios && progress}
              </ScrollView>
            )}

            {!loading && error === undefined && text !== undefined && (
              <View style={[styles.textContainer, { paddingTop: headerHeight + spacing.xs }]}>
                <View style={styles.textActions}>
                  {sourceChunks ? <Text style={{ color: colors.ink }}>{t.tools.viewSource}</Text> : <Pressable
                    accessibilityRole="button"
                    accessibilityState={{ selected: showingSource }}
                    onPress={() => {
                      if (html) setHtmlSource(value => !value)
                      else setSelectingText(value => !value)
                    }}
                    style={styles.textAction}
                  >
                    {html && !showingSource
                      ? <Code size={18} color={colors.ink} />
                      : <TextSelect size={18} color={colors.ink} />}
                    <Text style={{ color: colors.ink }}>
                      {showingSource ? t.tools.textPreview : html ? t.tools.viewSource : t.messageActions.selectText}
                    </Text>
                  </Pressable>}
                  <IconButton label={t.tools.copyContent} icon={Copy} onPress={() => void copyContent()} />
                </View>
                <Text style={[styles.caption, { color: colors.muted }]}>
                  {sourceChunks ? t.tools.htmlSourceOnly : showingSource ? t.tools.selectionHint : html ? t.tools.htmlPreviewHint : t.tools.readOnly}
                </Text>
                {sourceChunks ? (
                  <FlatList
                    style={styles.flex}
                    data={sourceChunks}
                    keyExtractor={(_, index) => String(index)}
                    initialNumToRender={2}
                    maxToRenderPerBatch={2}
                    windowSize={3}
                    contentContainerStyle={{ paddingBottom: insets.bottom }}
                    renderItem={({ item }) => <Text selectable style={[styles.code, { color: colors.ink }]}>{item}</Text>}
                  />
                ) : html && htmlSource ? (
                  <ScrollView
                    contentOffset={{ x: 0, y: sourceScrollY.current }}
                    onScroll={event => { sourceScrollY.current = Math.max(0, event.nativeEvent.contentOffset.y) }}
                    scrollEventThrottle={16}
                    contentContainerStyle={{ paddingBottom: insets.bottom }}
                  >
                    <Text selectable accessibilityLabel={filename} style={[styles.code, { color: colors.ink }]}>{text}</Text>
                  </ScrollView>
                ) : !html && selectingText ? (
                  <TextInput
                    selectionColor={colors.selectionBg}
                    cursorColor={colors.focusRing ?? colors.primary}
                    key={`${sessionId}:${file}:${revision}`}
                    accessibilityLabel={filename}
                    value={text}
                    multiline
                    editable={false}
                    showSoftInputOnFocus={false}
                    contextMenuHidden={false}
                    scrollEnabled
                    textAlignVertical="top"
                    style={[styles.flex, styles.code, { color: colors.ink, paddingBottom: Math.max(spacing.md, insets.bottom) }]}
                  />
                ) : previewHtml !== undefined ? (
                  <HtmlPreview key={`${sessionId}:${file}:${revision}`} html={previewHtml} label={filename} />
                ) : <ScrollView
                  style={styles.flex}
                  contentContainerStyle={[
                    markdown ? styles.markdown : undefined,
                    { paddingBottom: Math.max(spacing.md, insets.bottom) },
                  ]}
                >
                  {markdown ? (
                    <MarkdownLinkProvider
                      onLinkPress={onOpenFile ? openMarkdownLink : undefined}
                      onFilePress={onOpenFile ? openLinkedFile : undefined}
                    >
                      <TextSelectionScopeProvider rawText={text} getPlainText={markdownPlainText}>
                        <NativeMarkdown text={text} sourceFile={file} suppressReferencedFiles={!onOpenFile} />
                      </TextSelectionScopeProvider>
                    </MarkdownLinkProvider>
                  ) : (
                    <ScrollView horizontal>
                      <SelectableText selectionText={text} monospace style={[styles.code, { color: colors.ink }]}>{text}</SelectableText>
                    </ScrollView>
                  )}
                </ScrollView>}
              </View>
            )}

            {!loading && error === undefined && binary !== undefined && (
              <View style={styles.flex}>
                {binary.missingFonts.length > 0 && (
                  <Text style={[styles.caption, { color: colors.muted, paddingTop: headerHeight + spacing.xs }]}>
                    {t.tools.missingFonts(binary.missingFonts.join(', '))}
                  </Text>
                )}
                {binary.mimeType === 'application/pdf' ? (
                  <PdfPreview
                    key={`${file}:${revision}`}
                    data={binary.data}
                    label={filename}
                    topInset={binary.missingFonts.length > 0 ? 12 : headerHeight}
                    railOpen={railOpen}
                    onRailOpenChange={setRailOpen}
                    errorAction={externalAction}
                  />
                ) : (
                  <View style={[styles.imageStage, { paddingTop: headerHeight + spacing.sm, paddingBottom: Math.max(spacing.md, insets.bottom) }]}>
                    <Image
                      accessibilityLabel={filename}
                      source={{ uri: `data:${binary.mimeType};base64,${binary.data}` }}
                      style={styles.image}
                      resizeMode="contain"
                      onError={() => setError({ message: t.tools.previewFailed, retryable: true, previewUnavailable: true })}
                    />
                  </View>
                )}
              </View>
            )}
            {!showFileActions && copyNotice}
            {(ios || (!showFileActions && transferProgress !== undefined)) && (
              <View style={[styles.progressFooter, !ios && styles.progressOverlay, {
                backgroundColor: colors.background,
                paddingBottom: Math.max(spacing.md, insets.bottom),
              }]}>
                {ios && tooLargeToSave && !showFileActions && (
                  <Text style={[styles.unsupportedBody, { color: colors.muted }]}>{t.tools.downloadTooLarge}</Text>
                )}
                {ios && (
                  <IosFileActions image={kind === 'image'} busy={iosDestination} downloading={downloading} disabled={tooLargeToSave || sharing || downloading}
                    onDownload={canDownloadToInbox ? () => void download() : undefined}
                    onExport={destination => void exportFile(destination)} />
                )}
                {!ios && downloading && (
                  <Text style={[styles.unsupportedBody, { color: colors.ink }]}>
                    <AnimatedEllipsisLabel label={t.tools.downloading} />
                  </Text>
                )}
                {progress}
              </View>
            )}
          </View>
        )}
      </BlurHeaderFrame>

      {menuOpen && (
        <View style={styles.menuLayer} pointerEvents="box-none">
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t.common.close}
            style={[styles.menuBackdrop, { backgroundColor: colors.menuDismiss }]}
            onPress={() => setMenuOpen(false)}
          />
          <ScrollView
            style={[
              styles.menuCard,
              floatingShadow(colors, 'high'),
              {
                top: insets.top + 58,
                maxHeight: windowHeight - insets.top - insets.bottom - 68,
                right: spacing.md,
                width: Math.min(286, windowWidth - spacing.md * 2),
                backgroundColor: colors.elevated,
                borderColor: colors.outlineWidth > 0 ? colors.outline : colors.border,
              },
            ]}
          >
            <View style={styles.menuFileHeader}>
              <View style={[styles.menuFileIconBox, { backgroundColor: colors.surfaceMuted ?? colors.surfaceStrong }]}>
                <DshFileTypeIcon path={file} size={24} scheme={scheme} highContrast={highContrast} />
              </View>
              <View style={styles.menuFileCopy}>
                <Text numberOfLines={2} style={[styles.menuFileName, { color: colors.ink }]}>
                  {filename}
                </Text>
                {(!messageAttachment && file !== filename) || formattedSize !== undefined ? (
                  <Text numberOfLines={2} style={[styles.menuFileSub, { color: colors.muted }]}>
                    {[!messageAttachment && file !== filename ? file : undefined, formattedSize]
                      .filter(Boolean)
                      .join(' · ')}
                  </Text>
                ) : null}
              </View>
            </View>

            <View style={[styles.menuDivider, { backgroundColor: colors.separator }]} />

            {!loading && error === undefined && text !== undefined && (
              <Pressable accessibilityRole="button" onPress={() => void copyContent()}
                style={({ pressed }) => [styles.menuRow, pressed && { backgroundColor: colors.surfaceStrong }]}>
                <Copy size={18} color={colors.ink} strokeWidth={1.9} />
                <Text style={[styles.menuRowText, { color: colors.ink }]}>{t.tools.copyContent}</Text>
              </Pressable>
            )}

            {Platform.OS === 'android' && (
              <Pressable
                accessibilityRole="button"
                disabled={tooLargeToSave || downloading || sharing}
                onPress={() => void openFile('choose')}
                style={({ pressed }) => [
                  styles.menuRow,
                  pressed && { backgroundColor: colors.surfaceStrong },
                  (tooLargeToSave || downloading || sharing) && styles.menuRowDisabled,
                ]}
              >
                <ExternalLink size={18} color={colors.ink} strokeWidth={1.9} />
                <Text style={[styles.menuRowText, { color: colors.ink }]}>{t.tools.openExternal}</Text>
              </Pressable>
            )}

            {!ios && !savedFile && (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={downloading ? t.tools.downloading : t.tools.download}
                accessibilityState={{ busy: downloading, disabled: tooLargeToSave || downloading || sharing }}
                disabled={tooLargeToSave || downloading || sharing}
                onPress={() => {
                  setMenuOpen(false)
                  void download()
                }}
                style={({ pressed }) => [
                  styles.menuRow,
                  pressed && { backgroundColor: colors.surfaceStrong },
                  (tooLargeToSave || downloading || sharing) && [styles.menuRowDisabled, colors.outlineWidth > 0 && { opacity: 0.85 }],
                ]}
              >
                {!downloading && <Download size={18} color={colors.ink} strokeWidth={1.9} />}
                <Text style={[styles.menuRowText, { color: colors.ink }]}>
                  {downloading ? <AnimatedEllipsisLabel label={t.tools.downloading} /> : t.tools.download}
                </Text>
              </Pressable>
            )}

            {!messageAttachment && (
              <Pressable
                accessibilityRole="button"
                onPress={() => void copyPath()}
                style={({ pressed }) => [
                  styles.menuRow,
                  pressed && { backgroundColor: colors.surfaceStrong },
                ]}
              >
                <Copy size={18} color={colors.ink} strokeWidth={1.9} />
                <Text style={[styles.menuRowText, { color: colors.ink }]}>{t.tools.copyPath}</Text>
              </Pressable>
            )}

            <Pressable
              accessibilityRole="button"
              disabled={refreshDisabled}
              onPress={() => {
                setMenuOpen(false)
                if (botFile) botFile.onRefresh?.()
                else {
                  forceRefresh.current = true
                  setRevision(v => v + 1)
                }
              }}
              style={({ pressed }) => [
                styles.menuRow,
                pressed && { backgroundColor: colors.surfaceStrong },
                refreshDisabled && [styles.menuRowDisabled, colors.outlineWidth > 0 && { opacity: 0.85 }],
              ]}
            >
              <RefreshCw size={18} color={colors.ink} strokeWidth={1.9} />
              <Text style={[styles.menuRowText, { color: colors.ink }]}>{t.tools.refresh}</Text>
            </Pressable>
          </ScrollView>
        </View>
      )}

      {notice !== undefined && (
        <View
          pointerEvents="none"
          accessibilityLiveRegion="polite"
          style={[
            styles.toastPill,
            elevationStyle(colors, 2),
            { backgroundColor: colors.inverse, bottom: Math.max(spacing.lg, insets.bottom + spacing.sm) },
          ]}
        >
          <Text style={[styles.toastText, { color: colors.onInverse }]}>{notice}</Text>
        </View>
      )}
    </View>
  )
}

function FileTransferProgress({ receivedBytes, totalBytes, label }: WorkspaceDownloadProgress & { label: string }) {
  const { colors } = useTheme()
  const percent = totalBytes === undefined ? undefined
    : totalBytes === 0 ? 100 : Math.floor(receivedBytes / totalBytes * 100)
  // Keep the decimal point and unit aligned as progress advances.
  const size = totalBytes ?? receivedBytes
  const unit = size >= 1024 ** 3 ? 'GB' : size >= 1024 ** 2 ? 'MB' : size >= 1024 ? 'KB' : 'B'
  const divisor = { GB: 1024 ** 3, MB: 1024 ** 2, KB: 1024, B: 1 }[unit]
  const formatProgress = (bytes: number) => `${(bytes / divisor).toFixed(unit === 'B' ? 0 : 2)} ${unit}`
  const received = formatProgress(receivedBytes)
  const total = totalBytes === undefined ? undefined : formatProgress(totalBytes)
  // Reserve the final digit count so the whole line scales consistently on narrow screens.
  const value = total === undefined ? received
    : `${received.padStart(total.length)} / ${total}`
  return (
    <View
      style={styles.progress}
      accessibilityRole="progressbar"
      accessibilityLabel={label}
      accessibilityValue={percent === undefined ? { text: value } : { min: 0, max: 100, now: percent }}
    >
      <View style={[styles.progressTrack, { backgroundColor: colors.surfaceStrong }]}>
        <View style={{ width: `${percent ?? 0}%`, height: '100%', backgroundColor: colors.progressDone ?? colors.primaryStrong ?? colors.primary }} />
      </View>
      <View style={styles.progressValues}>
        <Text numberOfLines={1} adjustsFontSizeToFit style={[styles.progressNumber, { color: colors.muted }]}>
          {value}
        </Text>
        {percent !== undefined && (
          <Text numberOfLines={1} adjustsFontSizeToFit style={[styles.progressPercent, { color: colors.muted }]}>{String(percent).padStart(3)}%</Text>
        )}
      </View>
    </View>
  )
}

export function FileViewerModal({
  visible,
  sessionId,
  file,
  offline,
  savedFile,
  botFile,
  onClose,
  onDismiss,
  onOpenDirectory,
}: FileSourceProps & {
  visible: boolean
  sessionId: string
  file: string
  onClose: () => void
  onDismiss?: () => void
  onOpenDirectory?: (dirPath: string) => void
}) {
  const [linkedFiles, setLinkedFiles] = useState<string[]>([])
  const openFile = useCallback((next: string) => setLinkedFiles(stack => [...stack, next]), [])
  const goBack = linkedFiles.length ? () => setLinkedFiles(stack => stack.slice(0, -1)) : onClose
  const [menuOpen, setMenuOpen] = useState(false)
  const [railOpen, setRailOpen] = useState(false)

  useEffect(() => {
    setLinkedFiles([])
    if (!visible) {
      setMenuOpen(false)
      setRailOpen(false)
    }
  }, [visible, file, sessionId])

  const showing = visible && Boolean(file)
  const hadShownRef = useRef(false)
  if (showing) hadShownRef.current = true
  if (!showing && !hadShownRef.current) return null

  const handleRequestClose = () => {
    if (menuOpen) {
      setMenuOpen(false)
      return
    }
    if (railOpen) {
      setRailOpen(false)
      return
    }
    goBack()
  }

  return (
    <Modal
      visible={showing}
      onRequestClose={handleRequestClose}
      onDismiss={onDismiss}
      animationType="slide"
      statusBarTranslucent
    >
      {showing ? (
        <View
          style={styles.flex}
          onStartShouldSetResponderCapture={Platform.OS === 'android'
            ? () => {
              clearActiveAndroidSelectionScope()
              return false
            }
            : undefined}
        >
          <WorkspaceFileViewer
            sessionId={sessionId}
            offline={offline}
            savedFile={savedFile}
            botFile={botFile}
            file={linkedFiles.at(-1) ?? file}
            onOpenFile={offline || savedFile || botFile ? undefined : openFile}
            leadingMode={linkedFiles.length ? 'back' : 'close'}
            onLeadingPress={goBack}
            onOpenDirectory={onOpenDirectory}
            menuOpen={menuOpen}
            onMenuOpenChange={setMenuOpen}
            railOpen={railOpen}
            onRailOpenChange={setRailOpen}
          />
        </View>
      ) : null}
    </Modal>
  )
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  flex: { flex: 1 },
  body: { flex: 1 },
  androidFileActions: {
    width: '100%',
    maxWidth: 240,
    gap: spacing.md,
  },
  centerState: {
    alignItems: 'center',
    justifyContent: 'center',
    padding: spacing.xl,
    gap: spacing.md,
  },
  errorText: {
    ...type.body,
    textAlign: 'center',
  },
  unsupportedTitle: {
    ...type.bodyStrong,
    textAlign: 'center',
  },
  unsupportedBody: {
    ...type.small,
    textAlign: 'center',
  },
  progressFooter: { gap: spacing.sm, alignItems: 'center', padding: spacing.md },
  progressOverlay: { position: 'absolute', left: 0, right: 0, bottom: 0 },
  downloadHint: { ...type.small, textAlign: 'center', marginTop: spacing.sm },
  progressSlot: { width: '100%', maxWidth: 320, alignItems: 'center', justifyContent: 'center' },
  progress: { width: '100%', gap: spacing.xs },
  progressTrack: { height: PROGRESS_TRACK_HEIGHT, borderRadius: PROGRESS_TRACK_HEIGHT / 2, overflow: 'hidden' },
  progressValues: { flexDirection: 'row', alignItems: 'center' },
  progressNumber: { ...type.small, flex: 4, fontFamily: progressFont },
  progressPercent: { ...type.small, flex: 1, textAlign: 'right', fontFamily: progressFont },
  textContainer: { flex: 1 },
  textActions: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: spacing.md },
  textAction: { flexDirection: 'row', alignItems: 'center', gap: spacing.xs, minHeight: 44 },
  caption: {
    ...type.caption,
    paddingHorizontal: spacing.md,
    paddingBottom: spacing.xs,
  },
  markdown: { padding: spacing.md },
  code: { fontFamily: monoFontFamily, fontSize: 14, lineHeight: 21, padding: spacing.md },
  imageStage: {
    flex: 1,
    paddingHorizontal: spacing.md,
    justifyContent: 'center',
    alignItems: 'center',
  },
  image: {
    flex: 1,
    width: '100%',
    minHeight: 120,
  },
  menuLayer: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    zIndex: 50,
  },
  menuBackdrop: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
  },
  menuCard: {
    position: 'absolute',
    borderWidth: StyleSheet.hairlineWidth,
    ...continuousRadius(18),
    paddingVertical: spacing.xs,
    overflow: 'hidden',
  },
  menuFileHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
  },
  menuFileIconBox: {
    width: 38,
    height: 38,
    borderRadius: 9,
    alignItems: 'center',
    justifyContent: 'center',
  },
  menuFileCopy: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  menuFileName: {
    ...type.smallStrong,
  },
  menuFileSub: {
    ...type.caption,
  },
  menuDivider: {
    height: StyleSheet.hairlineWidth,
    marginVertical: spacing.xxs,
  },
  menuRow: {
    minHeight: 46,
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    paddingHorizontal: spacing.md,
  },
  menuRowDisabled: {
    opacity: 0.45,
  },
  menuRowText: {
    ...type.body,
    fontSize: 15,
    flex: 1,
  },
  toastPill: {
    position: 'absolute',
    zIndex: 60,
    alignSelf: 'center',
    paddingVertical: spacing.xs,
    paddingHorizontal: spacing.md,
    borderRadius: radius.pill,
  },
  toastText: {
    ...type.small,
    fontWeight: '500',
  },
})
