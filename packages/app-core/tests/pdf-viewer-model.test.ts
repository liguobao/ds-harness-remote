import { describe, expect, it } from 'vitest'
import {
  isValidThumbnailDataUrl,
  PDF_THUMBNAIL_MAX_DATA_URL_CHARS,
  ThumbnailLruCache,
} from '../src/screens/pdf-viewer-model'

describe('pdf-viewer-model', () => {
  it('validates sandboxed thumbnail JPEG data URLs and enforces bounded LRU eviction', () => {
    const valid = 'data:image/jpeg;base64,/9j/4AAQSkZJRg=='
    expect(isValidThumbnailDataUrl(valid)).toBe(true)
    expect(isValidThumbnailDataUrl('data:image/svg+xml;base64,PHN2Zz4=')).toBe(false)
    expect(isValidThumbnailDataUrl('https://evil.example/thumb.jpg')).toBe(false)
    expect(isValidThumbnailDataUrl(`data:image/jpeg;base64,${'A'.repeat(PDF_THUMBNAIL_MAX_DATA_URL_CHARS)}`)).toBe(false)

    const lru = new ThumbnailLruCache(3)
    expect(lru.set(1, valid)).toBe(true)
    expect(lru.set(2, valid)).toBe(true)
    expect(lru.set(3, valid)).toBe(true)
    expect(lru.get(1)).toBe(valid)
    expect(lru.set(4, valid)).toBe(true)
    expect(lru.has(1)).toBe(true)
    expect(lru.has(2)).toBe(false)
    expect(lru.has(3)).toBe(true)
    expect(lru.has(4)).toBe(true)
  })
})
