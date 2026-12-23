/** Browser-safe ACP image validation and native Session attachment projection. */
export const AGY_IMAGE_MEDIA_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'] as const
export const AGY_MAX_IMAGE_BYTES = 8 * 1024 * 1024
export const AGY_MAX_IMAGES = 4
export const AGY_MAX_MESSAGE_IMAGE_BYTES = 32 * 1024 * 1024
export interface AcpImage { type: 'image'; mimeType: string; data: string }

export function parseAcpImage(value: unknown): AcpImage {
  const image = value as Record<string, unknown>
  const mimeType = image?.mimeType ?? image?.mediaType
  const data = image?.data
  if (image?.type !== 'image' || typeof mimeType !== 'string' || !AGY_IMAGE_MEDIA_TYPES.includes(mimeType as typeof AGY_IMAGE_MEDIA_TYPES[number])
    || typeof data !== 'string' || data.length === 0 || data.length > Math.ceil(AGY_MAX_IMAGE_BYTES / 3) * 4
    || data.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(data)) throw new Error('Invalid AGY image attachment.')
  const tail = data.slice(-4)
  if (btoa(atob(tail)) !== tail) throw new Error('Invalid AGY image base64.')
  const bytes = imageByteLength(data)
  if (bytes > AGY_MAX_IMAGE_BYTES) throw new Error('AGY image attachment exceeds the size limit.')
  const dimensions = imageDimensions(mimeType, data)
  if (!dimensions || dimensions.width < 1 || dimensions.height < 1 || dimensions.width > 8192 || dimensions.height > 8192
    || dimensions.width * dimensions.height > 40_000_000) throw new Error('Invalid AGY image dimensions or media type.')
  return { type: 'image', mimeType, data }
}

export function imageByteLength(data: string): number {
  return data.length / 4 * 3 - (data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0)
}

// JPEG metadata can span several 64 KiB APP segments. Read only the
// base64 windows containing marker headers and skip segment payloads.
function jpegDimensions(data: string, maxBytes = AGY_MAX_IMAGE_BYTES): { width: number; height: number } | undefined {
  const size = imageByteLength(data)
  if (size > maxBytes) return undefined
  let start = -1
  let buffer = ''
  const byte = (offset: number) => {
    if (offset < start || offset >= start + buffer.length) {
      start = offset - offset % 3
      buffer = atob(data.slice(start / 3 * 4, start / 3 * 4 + 256))
    }
    return buffer.charCodeAt(offset - start)
  }
  const uint16 = (offset: number) => byte(offset) * 256 + byte(offset + 1)
  if (size < 4 || uint16(0) !== 0xffd8) return undefined
  let offset = 2
  while (offset < size && byte(offset) === 0xff) {
    do { offset++ } while (offset < size && byte(offset) === 0xff)
    const marker = byte(offset++)
    if (marker === 0xd9 || marker === 0xda) return undefined
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue
    if (offset + 2 > size) return undefined
    const length = uint16(offset)
    if (length < 2 || offset + length > size) return undefined
    if ([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf].includes(marker)) {
      return length >= 8 ? { width: uint16(offset + 5), height: uint16(offset + 3) } : undefined
    }
    offset += length
  }
  return undefined
}

export function imageDimensions(mediaType: string, data: string, maxBytes = AGY_MAX_IMAGE_BYTES): { width: number; height: number } | undefined {
  if (mediaType === 'image/jpeg') return jpegDimensions(data, maxBytes)
  const bytes = Uint8Array.from(atob(data.slice(0, 40)), char => char.charCodeAt(0))
  const be32 = (i: number) => (bytes[i]! * 0x1000000 + bytes[i + 1]! * 0x10000 + bytes[i + 2]! * 256 + bytes[i + 3]!) >>> 0
  const le16 = (i: number) => bytes[i]! + bytes[i + 1]! * 256
  const le24 = (i: number) => bytes[i]! + bytes[i + 1]! * 256 + bytes[i + 2]! * 65536
  const text = (i: number, n: number) => String.fromCharCode(...bytes.slice(i, i + n))
  if (mediaType === 'image/png' && bytes.length >= 24 && text(1, 3) === 'PNG' && bytes[0] === 137 && text(12, 4) === 'IHDR') return { width: be32(16), height: be32(20) }
  if (mediaType === 'image/gif' && bytes.length >= 10 && ['GIF87a', 'GIF89a'].includes(text(0, 6))) return { width: le16(6), height: le16(8) }
  if (mediaType === 'image/webp' && bytes.length >= 30 && text(0, 4) === 'RIFF' && text(8, 4) === 'WEBP') {
    if (text(12, 4) === 'VP8X') return { width: le24(24) + 1, height: le24(27) + 1 }
    if (text(12, 4) === 'VP8 ' && bytes[23] === 157 && bytes[24] === 1 && bytes[25] === 42) return { width: le16(26) & 16383, height: le16(28) & 16383 }
    if (text(12, 4) === 'VP8L' && bytes[20] === 47) return { width: 1 + bytes[21]! + ((bytes[22]! & 63) << 8), height: 1 + (bytes[22]! >> 6) + (bytes[23]! << 2) + ((bytes[24]! & 15) << 10) }
  }

  return undefined
}

export function acpImageContent(image: AcpImage, attachmentId: string): Record<string, unknown> {
  const dimensions = imageDimensions(image.mimeType, image.data)!
  return { type: 'image', attachment: { attachmentId, mediaType: image.mimeType, bytes: imageByteLength(image.data), ...dimensions }, mediaType: image.mimeType, data: image.data }
}

export function acpImageLimits(backend: string): Record<string, unknown> {
  return backend === 'antigravity' || backend === 'hermes' || backend === 'kimi' ? { maxImageBytes: AGY_MAX_IMAGE_BYTES, maxImagesPerMessage: AGY_MAX_IMAGES, maxMessageImageBytes: AGY_MAX_MESSAGE_IMAGE_BYTES, maxImagePixels: 40_000_000, maxImageDimension: 8192, mediaTypes: [...AGY_IMAGE_MEDIA_TYPES] }
    : { maxImageBytes: 0, maxImagesPerMessage: 0, mediaTypes: [] }
}

/** Output attachments are always derived from validated inline bytes, never adapter-supplied handles. */
export function acpOutputImages(images: unknown[], seed: string): Record<string, unknown>[] {
  return images.flatMap((block, index) => {
    try {
      return [acpImageContent(parseAcpImage(block), `agy-image:reply-${seed}-${index}`)]
    } catch {
      return []
    }
  })
}
