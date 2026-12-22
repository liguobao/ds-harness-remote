import { strings } from '../locales/i18n'
import { MAX_IMAGE_DIMENSION, MAX_IMAGE_PIXELS } from './image-preview-metadata'
import {
  WORKSPACE_PREVIEW_CHANGED,
  WORKSPACE_PREVIEW_INVALID,
  WORKSPACE_PREVIEW_TOO_LARGE,
  WORKSPACE_PREVIEW_UNSUPPORTED,
} from './workspace-file-preview'

export type ChatImageErrorKey =
  | 'imageOutsideWorkspace'
  | 'imageSymlinkDenied'
  | 'imageNotRegularFile'
  | 'imageNotFound'
  | 'imageAccessDenied'
  | 'imageWorkspaceUnavailable'
  | 'imagePreviewBytesTooLarge'
  | 'imagePreviewDimensionsTooLarge'
  | 'imagePreviewPixelsTooLarge'
  | 'imagePreviewTooLarge'
  | 'imagePreviewUnsupported'
  | 'imagePreviewInvalid'
  | 'imagePreviewChanged'
  | 'imagePreviewTimeout'

const WORKSPACE_PATH_DENIED_CODES = new Set([
  'WORKSPACE_PATH_DENIED',
  'ACP_WORKSPACE_PATH_DENIED',
  'CODEX_WORKSPACE_PATH_DENIED',
])

const WORKSPACE_UNAVAILABLE_CODES = new Set([
  'WORKSPACE_UNAVAILABLE',
  'ACP_WORKSPACE_UNAVAILABLE',
  'CODEX_WORKSPACE_UNAVAILABLE',
])

const WORKSPACE_UNAVAILABLE_REASONS = new Set([
  'scope-missing',
  'authority-unavailable',
  'root-invalid',
])

const DENIAL_REASON_KEYS: Readonly<Record<string, ChatImageErrorKey>> = {
  'outside-root': 'imageOutsideWorkspace',
  'protected-path': 'imageOutsideWorkspace',
  'dsh-home': 'imageOutsideWorkspace',
  symlink: 'imageSymlinkDenied',
  'not-regular-file': 'imageNotRegularFile',
  'not-found': 'imageNotFound',
}

const INVALID_IMAGE_REASON_KEYS: Readonly<Record<string, ChatImageErrorKey>> = {
  'bytes-too-large': 'imagePreviewBytesTooLarge',
  'dimensions-too-large': 'imagePreviewDimensionsTooLarge',
  'pixels-too-large': 'imagePreviewPixelsTooLarge',
  unsupported: 'imagePreviewUnsupported',
  invalid: 'imagePreviewInvalid',
  'invalid-path': 'imagePreviewInvalid',
}

const CODE_KEYS: Readonly<Record<string, ChatImageErrorKey>> = {
  WORKSPACE_TOO_LARGE: 'imagePreviewBytesTooLarge',
  ACP_WORKSPACE_TOO_LARGE: 'imagePreviewBytesTooLarge',
  CODEX_WORKSPACE_TOO_LARGE: 'imagePreviewBytesTooLarge',
  RESPONSE_TOO_LARGE: 'imagePreviewBytesTooLarge',
  WORKSPACE_CHANGED: 'imagePreviewChanged',
  ACP_WORKSPACE_CHANGED: 'imagePreviewChanged',
  CODEX_WORKSPACE_CHANGED: 'imagePreviewChanged',
  [WORKSPACE_PREVIEW_CHANGED]: 'imagePreviewChanged',
  [WORKSPACE_PREVIEW_UNSUPPORTED]: 'imagePreviewUnsupported',
  [WORKSPACE_PREVIEW_INVALID]: 'imagePreviewInvalid',
  RPC_TIMEOUT: 'imagePreviewTimeout',
}

/** Classify a chat image load error into its localized message key, if known. */
export function chatImageErrorKey(error: unknown): ChatImageErrorKey | undefined {
  if (!isRecord(error) || typeof error.code !== 'string') return undefined
  const code = error.code
  const details = isRecord(error.details) ? error.details : undefined
  const reason = details && typeof details.reason === 'string' ? details.reason : undefined

  if (WORKSPACE_UNAVAILABLE_CODES.has(code) || (reason !== undefined && WORKSPACE_UNAVAILABLE_REASONS.has(reason))) {
    return 'imageWorkspaceUnavailable'
  }
  if (WORKSPACE_PATH_DENIED_CODES.has(code)) {
    return (reason !== undefined ? DENIAL_REASON_KEYS[reason] : undefined) ?? 'imageAccessDenied'
  }
  if (code === 'INVALID_IMAGE') {
    return (reason !== undefined ? INVALID_IMAGE_REASON_KEYS[reason] : undefined) ?? 'imagePreviewInvalid'
  }
  if (code === WORKSPACE_PREVIEW_TOO_LARGE) {
    return tooLargeKey(details)
  }
  return CODE_KEYS[code]
}

/** Map a chat image load or decode failure to a localized placeholder explanation. */
export function chatImageError(error: unknown): string {
  const key = chatImageErrorKey(error)
  return key !== undefined ? strings.chat[key] : `${strings.common.unavailable} · ${strings.common.retry}`
}

function tooLargeKey(details: Record<string, unknown> | undefined): ChatImageErrorKey {
  const width = finiteNumber(details?.width)
  const height = finiteNumber(details?.height)
  if ((width !== undefined && width > MAX_IMAGE_DIMENSION) || (height !== undefined && height > MAX_IMAGE_DIMENSION)) {
    return 'imagePreviewDimensionsTooLarge'
  }
  if (finiteNumber(details?.maxPixels) !== undefined
    || (width !== undefined && height !== undefined && width * height > MAX_IMAGE_PIXELS)) {
    return 'imagePreviewPixelsTooLarge'
  }
  if (finiteNumber(details?.maxBytes) !== undefined) {
    return 'imagePreviewBytesTooLarge'
  }
  return 'imagePreviewTooLarge'
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}
