import { describe, expect, it } from 'vitest'
import {
  imageMediaType,
  promptImageFromAsset,
  sanitizeBase64,
  sessionImageLimits,
  sniffImageMediaType,
} from '../src/screens/chat-images'
import { foldHistory } from '../src/state/event-reducer'
import type { RemoteSession } from '../src/types'
import { createAcpSession } from '../src/services/cursor'

describe('chat images and attachment preview (Issue #159)', () => {
  it('sniffs image media type from canonical base64 prefixes', () => {
    // PNG starts with iVBORw0KGgo
    expect(sniffImageMediaType('iVBORw0KGgoAAAANSUhEUgAA...')).toBe('image/png')
    // JPEG starts with /9j/
    expect(sniffImageMediaType('/9j/4AAQSkZJRgABAQEASABIAAD...')).toBe('image/jpeg')
    // GIF starts with R0lGOD
    expect(sniffImageMediaType('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7')).toBe('image/gif')
    // WebP starts with UklGR
    expect(sniffImageMediaType('UklGRiQAAABXRUJQVlA4IBgAAAAwAQCdASoBAAEAAQAcJaQAA3AA/v39gAA=')).toBe('image/webp')
    // Unknown prefix
    expect(sniffImageMediaType('AAAA...')).toBeUndefined()
  })

  it('sanitizes base64 strings by stripping whitespace, newlines, and data URI prefixes', () => {
    const raw = '  data:image/png;base64,\niVBORw0KGgo\r\nAAAANSUhEUgAA  '
    expect(sanitizeBase64(raw)).toBe('iVBORw0KGgoAAAANSUhEUgAA')
  })

  it('normalizes image/x-png and falls back to sniffing when extension is missing', () => {
    expect(imageMediaType('image/x-png', 'blob')).toBe('image/png')
    expect(imageMediaType(undefined, '1000000161', 'iVBORw0KGgoAAAANSUhEUgAA')).toBe('image/png')
    expect(imageMediaType('application/octet-stream', 'unknown', '/9j/4AAQSkZJRg==')).toBe('image/jpeg')
  })

  it('declares the encoded JPEG type for a PNG screenshot from the image picker', () => {
    const image = promptImageFromAsset({
      uri: 'file:///cache/screenshot.png',
      fileName: 'screenshot.png',
      mimeType: 'image/png',
      width: 100,
      height: 200,
      base64: '/9j/2w==',
    })
    expect(image).toMatchObject({ mediaType: 'image/jpeg', data: '/9j/2w==' })
  })

  it('ensures sessionImageLimits falls back to safe default count when missing', () => {
    const session = {
      sessionId: 's1',
      title: 'test',
      running: false,
      projections: {
        values: {
          imageLimits: {
            maxImageBytes: 10485760,
            maxMessageImageBytes: 20971520,
            maxImagePixels: 40000000,
            maxImageDimension: 8192,
            mediaTypes: ['image/png', 'image/jpeg'],
          },
        },
      },
    } as unknown as RemoteSession
    const limits = sessionImageLimits(session)
    expect(limits).toBeDefined()
    expect(limits?.maxImagesPerMessage).toBe(4)
  })

  it('exposes valid imageLimits for Hermes and Kimi sessions', () => {
    for (const session of [
      createAcpSession({ backend: 'hermes', acpSessionId: 'hermes-1', cwd: '/work' }),
      createAcpSession({ backend: 'kimi', acpSessionId: 'kimi-1', cwd: '/work' }),
    ]) {
      const limits = sessionImageLimits(session)
      expect(limits).toBeDefined()
      expect(limits?.maxImagesPerMessage).toBe(4)
      expect(limits?.mediaTypes).toContain('image/png')
    }
    const copilotSession = createAcpSession({ backend: 'copilot', acpSessionId: 'copilot-1', cwd: '/work' })
    expect(sessionImageLimits(copilotSession)).toBeUndefined()
  })

  it('preserves images in assistant messages in foldHistory', () => {
    const events = [
      {
        event: {
          type: 'assistant/message' as const,
          seq: 10,
          time: 1000,
          data: {
            message: {
              id: 'ast-img-1',
              role: 'assistant',
              content: [
                {
                  type: 'image',
                  attachment: {
                    attachmentId: 'sha256:abcd1234',
                    mediaType: 'image/png',
                    width: 300,
                    height: 200,
                    name: 'result.png',
                  },
                },
                { type: 'text', text: 'Here is the generated chart.' },
              ],
            },
          },
        },
      },
    ]

    const items = foldHistory(events, 's1')
    expect(items).toHaveLength(1)
    const item = items[0]
    expect(item?.kind).toBe('message')
    if (item?.kind === 'message') {
      expect(item.role).toBe('assistant')
      expect(item.text).toBe('Here is the generated chart.')
      expect(item.images).toEqual([
        {
          attachmentId: 'sha256:abcd1234',
          sessionId: 's1',
          mediaType: 'image/png',
          width: 300,
          height: 200,
          name: 'result.png',
        },
      ])
    }
  })
})
