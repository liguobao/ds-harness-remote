import { File } from 'expo-file-system'
import { Image } from 'react-native'
import { Alert } from '../ui/alert'
import { strings } from '../locales/i18n'
import type { PromptImage, RemoteSession } from '../types'
import {
  documentImageReadBudget,
  formatFileBytes,
  formatUploadLimit,
  isDirectTransportMode,
  isTextFile,
  isValidUtf8Text,
  MAX_INLINE_TEXT_BYTES,
  MAX_TOTAL_INLINE_TEXT_BYTES,
  readDocumentImageBase64,
  sanitizeUploadFileName,
  workspaceUploadMaxBytes,
  type StagedFile,
} from '../screens/chat-files'
import { promptImageFromBase64, sessionImageLimits, validatePromptImages } from '../screens/chat-images'
import {
  appendSharedTextToDraft,
  normalizeInboundShare,
  type InboundShareItem,
  type InboundSharePayload,
} from './inbound-share'

export interface ApplyInboundShareInput {
  payload: InboundSharePayload
  session: RemoteSession
  draft: string
  images: PromptImage[]
  stagedFiles: StagedFile[]
  transportMode?: string
  memberRelayUpload?: boolean
  maxUploadBytes?: number
  canAttachImages: boolean
}

export interface ApplyInboundShareResult {
  draft: string
  images: PromptImage[]
  stagedFiles: StagedFile[]
  /** Share-only additions so callers can merge into a live composer snapshot. */
  addedImages: PromptImage[]
  addedFiles: StagedFile[]
  sharedTexts: string[]
  applied: boolean
}

function makeStagedId(): string {
  return `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`
}

function resolveDiskFileSize(uri: string, fallbackSize?: number): number {
  // Share cache copies already measured length on the native side; prefer that
  // when Expo File.size is null/0 for file:// URIs with non-ASCII names.
  if (typeof fallbackSize === 'number' && Number.isFinite(fallbackSize) && fallbackSize > 0) {
    return fallbackSize
  }
  try {
    const file = new File(uri)
    const statSize = file.size
    if (typeof statSize === 'number' && Number.isFinite(statSize) && statSize > 0) return statSize
    const infoSize = file.info().size
    if (typeof infoSize === 'number' && Number.isFinite(infoSize) && infoSize > 0) return infoSize
  } catch {
    // Fall through when the URI is unreadable.
  }
  return 0
}

function imageSize(uri: string): Promise<{ width: number; height: number }> {
  return new Promise((resolve, reject) => {
    Image.getSize(uri, (width, height) => resolve({ width, height }), reject)
  })
}

async function stageImage(
  item: InboundShareItem,
  stagedImagesCount: number,
  stagedImagesBytes: number,
  session: RemoteSession,
  canAttachImages: boolean,
): Promise<{ image?: PromptImage; skippedWithAlert: boolean }> {
  if (!canAttachImages) return { skippedWithAlert: false }
  const limits = sessionImageLimits(session)
  const imageBudget = documentImageReadBudget(limits)
  const rawName = item.name ?? 'image'
  const realSize = resolveDiskFileSize(item.uri, item.size)
  const maxAllowed = limits?.maxImagesPerMessage ?? 4
  if (stagedImagesCount >= maxAllowed) {
    Alert.alert(strings.chat.imageLimitTitle, strings.chat.tooManyImages(maxAllowed))
    return { skippedWithAlert: true }
  }
  if (realSize <= 0) {
    Alert.alert(strings.chat.shareFailedTitle, strings.chat.fileSizeUnavailable(rawName))
    return { skippedWithAlert: true }
  }
  if (realSize > imageBudget.maxImageBytes) {
    Alert.alert(strings.chat.imageLimitTitle, strings.chat.imageTooLarge(rawName, formatFileBytes(imageBudget.maxImageBytes)))
    return { skippedWithAlert: true }
  }
  if (stagedImagesBytes + realSize > imageBudget.maxMessageImageBytes) {
    Alert.alert(strings.chat.imageLimitTitle, strings.chat.imagesTooLarge(formatFileBytes(imageBudget.maxMessageImageBytes)))
    return { skippedWithAlert: true }
  }
  try {
    const fileObj = new File(item.uri)
    const base64 = await readDocumentImageBase64(fileObj, stagedImagesBytes, limits)
    const imgDim = await imageSize(item.uri)
    return {
      image: promptImageFromBase64({
        uri: item.uri,
        base64,
        ...(item.mimeType ? { mimeType: item.mimeType } : {}),
        name: rawName,
        width: imgDim.width,
        height: imgDim.height,
      }),
      skippedWithAlert: false,
    }
  } catch {
    Alert.alert(strings.chat.shareFailedTitle, strings.chat.shareItemSkipped(rawName))
    return { skippedWithAlert: true }
  }
}

async function stageFile(
  item: InboundShareItem,
  stagedTextBytes: number,
  transportMode: string | undefined,
  memberRelayUpload: boolean | undefined,
  serverMaxUploadBytes: number | undefined,
): Promise<{ file?: StagedFile; nextTextBytes: number; skippedWithAlert: boolean }> {
  const rawName = item.name ?? 'file'
  const safeName = sanitizeUploadFileName(rawName, item.mimeType, item.uri)
  const realSize = resolveDiskFileSize(item.uri, item.size)
  if (realSize <= 0) {
    Alert.alert(strings.chat.shareFailedTitle, strings.chat.fileSizeUnavailable(rawName))
    return { nextTextBytes: stagedTextBytes, skippedWithAlert: true }
  }
  const maxUploadBytes = workspaceUploadMaxBytes(transportMode, memberRelayUpload, serverMaxUploadBytes)
  const direct = isDirectTransportMode(transportMode)

  if (isTextFile(rawName, item.mimeType) && realSize <= MAX_INLINE_TEXT_BYTES && stagedTextBytes + realSize <= MAX_TOTAL_INLINE_TEXT_BYTES) {
    try {
      const textContent = await new File(item.uri).text()
      if (isValidUtf8Text(textContent)) {
        return {
          file: {
            id: makeStagedId(),
            name: safeName,
            size: realSize,
            mimeType: item.mimeType ?? 'text/plain',
            uri: item.uri,
            content: textContent,
          },
          nextTextBytes: stagedTextBytes + realSize,
          skippedWithAlert: false,
        }
      }
      // Non-UTF8 (common for OEM playlist exports): fall through to binary attach.
    } catch {
      // Unreadable as text: fall through to binary attach.
    }
  }

  if (realSize > maxUploadBytes) {
    Alert.alert(
      strings.chat.shareFailedTitle,
      strings.chat.fileTooLargeForTransport(rawName, formatUploadLimit(maxUploadBytes), direct, serverMaxUploadBytes === undefined),
    )
    return { nextTextBytes: stagedTextBytes, skippedWithAlert: true }
  }

  return {
    file: {
      id: makeStagedId(),
      name: safeName,
      size: realSize,
      mimeType: item.mimeType ?? 'application/octet-stream',
      uri: item.uri,
    },
    nextTextBytes: stagedTextBytes,
    skippedWithAlert: false,
  }
}

/**
 * Apply one pending system share into the open chat composer.
 * Skips bad items with alerts; never auto-sends.
 */
export async function applyInboundShareToComposer(input: ApplyInboundShareInput): Promise<ApplyInboundShareResult> {
  const normalized = normalizeInboundShare(input.payload)
  const draft = appendSharedTextToDraft(input.draft, normalized.texts)
  const nextImages = [...input.images]
  const nextFiles = [...input.stagedFiles]
  const addedImages: PromptImage[] = []
  const addedFiles: StagedFile[] = []
  let stagedImagesBytes = nextImages.reduce((acc, image) => acc + image.bytes, 0)
  let stagedTextBytes = nextFiles.reduce((acc, file) => acc + (typeof file.content === 'string' ? file.size : 0), 0)
  let applied = draft !== input.draft
  let skippedWithAlert = false

  for (const item of normalized.images) {
    const staged = await stageImage(item, nextImages.length, stagedImagesBytes, input.session, input.canAttachImages)
    if (staged.image === undefined) {
      if (staged.skippedWithAlert) skippedWithAlert = true
      continue
    }
    const candidate = [...nextImages, staged.image]
    const problem = validatePromptImages(candidate, sessionImageLimits(input.session))
    if (problem !== undefined) {
      Alert.alert(strings.chat.imageLimitTitle, problem)
      skippedWithAlert = true
      continue
    }
    nextImages.push(staged.image)
    addedImages.push(staged.image)
    stagedImagesBytes += staged.image.bytes
    applied = true
  }

  for (const item of normalized.files) {
    const staged = await stageFile(item, stagedTextBytes, input.transportMode, input.memberRelayUpload, input.maxUploadBytes)
    stagedTextBytes = staged.nextTextBytes
    if (staged.file === undefined) {
      if (staged.skippedWithAlert) skippedWithAlert = true
      continue
    }
    nextFiles.push(staged.file)
    addedFiles.push(staged.file)
    applied = true
  }

  // Avoid replacing a specific skip alert with the generic "nothing applied" toast.
  if (!applied && !skippedWithAlert
    && (normalized.texts.length > 0 || normalized.images.length > 0 || normalized.files.length > 0)) {
    Alert.alert(strings.chat.shareFailedTitle, strings.chat.shareNothingApplied)
  }

  return {
    draft,
    images: nextImages,
    stagedFiles: nextFiles,
    addedImages,
    addedFiles,
    sharedTexts: normalized.texts,
    applied,
  }
}
