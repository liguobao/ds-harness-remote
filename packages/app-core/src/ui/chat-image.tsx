import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { ActivityIndicator, Image, Modal, Platform, Pressable, StyleSheet, Text, View } from 'react-native'
import { triggerLightHaptic } from './haptics'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { strings } from '../locales/i18n'
import type { ChatImage } from '../types'
import { chatImageError } from '../services/chat-image-error'
import { createDefaultChatImageSaver } from '../services/chat-image-save-native'
import type { ChatImageLoader } from '../services/chat-image-loader'
import { validatedImageDataUri } from '../services/chat-image-loader'
import { useAndroidModalBack } from './android-modal-back'
import { Alert } from './alert'
import { useTheme } from './theme-context'
import { PinchZoomView } from './pinch-zoom-view'
import { IosFileActions, iosFileActionLabel } from './ios-file-actions'
import { isPhotosPermissionDenied, type IosFileDestination } from '../services/ios-file-export'
import { Image as ImageIcon, ImageOff, RefreshCw } from 'lucide-react-native'

const imageLoaderContext = createContext<ChatImageLoader | undefined>(undefined)
export const ChatImageProvider = imageLoaderContext.Provider

/**
 * Fresco's animated GIF decoder ignores RN resize options and decodes every
 * frame at full size. Keep large GIFs (data URI over ~1M chars, roughly
 * 0.75 MB of GIF bytes) out of the message flow; a tap opens the existing
 * full-screen viewer, which unmounts the animation on close.
 */
const INLINE_GIF_MAX_DATA_URI_CHARS = 1_000_000

/** Host-backed images are memory-only. A new scope immediately hides old pixels and aborts reads. */
export function ChatImageView({ image, remoteSource = false }: { image: ChatImage; remoteSource?: boolean }) {
  const load = useContext(imageLoaderContext)
  const { colors } = useTheme()
  const insets = useSafeAreaInsets()
  const ios = Platform.OS === 'ios'
  const [attempt, setAttempt] = useState(0)
  const [expanded, setExpanded] = useState(false)
  const [saving, setSaving] = useState<IosFileDestination>()
  const saveController = useRef<AbortController | undefined>(undefined)
  const [notice, setNotice] = useState<string>()
  const noticeTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const imageRef = useRef(image)
  imageRef.current = image
  const source = useMemo(() => {
    void image.sessionId
    void image.attachmentId
    void image.uri
    void image.name
    return imageRef.current
  }, [image.sessionId, image.attachmentId, image.uri, image.name])
  const [result, setResult] = useState<{ source: ChatImage; load: typeof load; uri?: string; originalUri?: () => string; error?: string }>()
  const current = result?.source === source && result.load === load ? result : undefined
  const label = image.name || strings.chat.unnamedImage
  const saver = useMemo(() => createDefaultChatImageSaver(), [])
  useEffect(() => () => {
    if (noticeTimer.current !== undefined) clearTimeout(noticeTimer.current)
  }, [])
  const showNotice = useCallback((text: string) => {
    if (noticeTimer.current !== undefined) clearTimeout(noticeTimer.current)
    setNotice(text)
    noticeTimer.current = setTimeout(() => setNotice(undefined), 2500)
  }, [])
  const currentUri = current?.uri
  const currentOriginalUri = current?.originalUri
  const exportImage = useCallback(async (destination: IosFileDestination) => {
    if (currentUri === undefined || saveController.current !== undefined) return
    const controller = new AbortController()
    saveController.current = controller
    setSaving(destination)
    try {
      triggerLightHaptic()
      const outcome = await saver(currentOriginalUri?.() ?? currentUri, image.name, destination, controller.signal)
      if (controller.signal.aborted) return
      if (outcome === 'downloads') showNotice(strings.tools.savedToDownloads)
      else if (outcome === 'saved' && destination !== 'share') {
        showNotice(ios && destination === 'photos' ? strings.tools.savedToPhotos : strings.tools.downloaded)
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        Alert.alert(ios ? iosFileActionLabel[destination] : strings.chat.imageSaveFailed,
          isPhotosPermissionDenied(error) ? strings.tools.photosPermissionDenied
            : ios ? strings.tools.failed : error instanceof Error ? error.message : undefined)
      }
    } finally {
      if (saveController.current === controller) {
        saveController.current = undefined
        setSaving(undefined)
      }
    }
  }, [currentOriginalUri, currentUri, image.name, ios, saver, showNotice])
  const saveImage = useCallback(() => void exportImage('photos'), [exportImage])
  const closeImage = () => {
    saveController.current?.abort()
    setExpanded(false)
  }
  const previewVisible = expanded && current?.uri !== undefined && current.error === undefined
  useAndroidModalBack(previewVisible, closeImage)
  useEffect(() => {
    const controller = new AbortController()
    setResult(undefined)
    setExpanded(false)
    setNotice(undefined)
    const resolve = async () => {
      // Only optimistic picker images can use a device-local URI. Markdown never can.
      if (!remoteSource && /^(?:file|content):/u.test(source.uri ?? '')) return source.uri!
      if (load !== undefined) return load(source, controller.signal)
      if (source.uri?.startsWith('data:')) return validatedImageDataUri(source.uri)
      throw new Error('Image unavailable')
    }
    void resolve().then(value => {
      if (!controller.signal.aborted) setResult({ source, load, ...(typeof value === 'string' ? { uri: value } : value) })
    }).catch(err => {
      if (!controller.signal.aborted) setResult({ source, load, error: chatImageError(err) })
    })
    return () => {
      controller.abort()
      saveController.current?.abort()
    }
  }, [source, load, attempt, remoteSource])
  const fail = () => setResult({ source, load, error: chatImageError(new Error('Image decode failed')) })
  if (current?.error !== undefined) {
    return <Pressable accessibilityRole="button"
      accessibilityLabel={`${label} · ${current.error} · ${strings.common.retry}`}
      onPress={() => setAttempt(value => value + 1)}
      style={[styles.errorRow, { backgroundColor: colors.surface }]}>
      <ImageOff size={16} color={colors.muted} />
      <Text numberOfLines={1} style={[styles.errorText, { color: colors.muted }]}>{current.error}</Text>
      <RefreshCw size={14} color={colors.muted} />
    </Pressable>
  }
  const gif = image.mediaType?.toLowerCase() === 'image/gif'
    || current?.uri?.startsWith('data:image/gif') === true
    || /\.gif(?:$|[?#])/iu.test(image.uri ?? image.name ?? '')
  const deferGif = gif && current?.uri !== undefined && current.uri.length > INLINE_GIF_MAX_DATA_URI_CHARS
  return <View style={[styles.frame, { backgroundColor: colors.surface }]}>
    <Pressable accessibilityRole="button" accessibilityLabel={deferGif ? `${label} · GIF` : label}
      disabled={!current?.uri} onPress={() => setExpanded(true)} style={styles.frame}>
      {current?.uri
        ? deferGif
          ? <View style={styles.placeholder} pointerEvents="none">
              <ImageIcon size={22} color={colors.muted} strokeWidth={1.8} />
              <Text style={{ color: colors.muted }}>GIF</Text>
              <Text numberOfLines={2} style={{ color: colors.muted }}>{label}</Text>
            </View>
          : <Image
            source={{ uri: current.uri }}
            style={styles.frame}
            resizeMode="contain"
            // Android's AUTO resize heuristic only applies to file/content URIs.
            // Explicit resize keeps data-URI still previews near this frame size.
            resizeMethod="resize"
            onError={fail}
            />
        : <View style={styles.placeholder}>
            <ActivityIndicator color={colors.muted} />
            <Text numberOfLines={2} style={{ color: colors.muted }}>{label}</Text>
          </View>}
    </Pressable>
    {previewVisible && (
      <Modal visible transparent statusBarTranslucent onRequestClose={closeImage}>
        <View style={[styles.backdrop, ios && { paddingTop: insets.top + 44, paddingBottom: Math.max(insets.bottom, 12) }]}>
          <PinchZoomView disabled={saving !== undefined} onLongPress={saveImage}>
            <Image accessibilityLabel={label} source={{ uri: current.uri }} resizeMode="contain" style={styles.full} onError={fail} />
          </PinchZoomView>
          {ios && <View style={styles.fileActions}>
            <IosFileActions image inverse busy={saving} onExport={destination => void exportImage(destination)} />
          </View>}
          {notice !== undefined && <View pointerEvents="none" accessibilityLiveRegion="polite"
            style={ios ? styles.iosNoticeWrap : styles.noticeWrap}>
            <Text style={styles.noticeText}>{notice}</Text>
          </View>}
          <Pressable accessibilityRole="button" accessibilityLabel={strings.common.close} onPress={closeImage} style={[styles.close, ios && { top: insets.top }]}>
            <Text style={styles.closeText}>{strings.common.close}</Text>
          </Pressable>
        </View>
      </Modal>
    )}
  </View>
}

const styles = StyleSheet.create({
  frame: { width: 220, height: 160, borderRadius: 8, overflow: 'hidden' },
  placeholder: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: 12, gap: 8 },
  errorRow: { flexDirection: 'row', alignItems: 'center', maxWidth: '100%', minHeight: 44, paddingHorizontal: 8, gap: 8, borderRadius: 8 },
  errorText: { flexShrink: 1, fontSize: 12, lineHeight: 16 },
  backdrop: { flex: 1, backgroundColor: '#000', paddingTop: 52, paddingBottom: 24 },
  close: { position: 'absolute', top: 40, right: 0, padding: 16, zIndex: 2 },
  closeText: { color: '#fff', fontSize: 16 },
  full: { flex: 1, width: '100%' },
  fileActions: { paddingHorizontal: 12, paddingTop: 8 },
  iosNoticeWrap: { alignItems: 'center', marginTop: 8 },
  noticeWrap: { position: 'absolute', left: 0, right: 0, bottom: 40, alignItems: 'center', zIndex: 3 },
  noticeText: { color: '#fff', backgroundColor: 'rgba(0,0,0,0.75)', fontSize: 13, paddingHorizontal: 14, paddingVertical: 8, borderRadius: 999, overflow: 'hidden' },
})
