import { afterEach, expect, it, vi } from 'vitest'
import { DesktopUploadReceipts } from '../src/desktop-upload-receipts.js'

const file = (receiptId: string) => ({ type: 'file', receiptId })
const image = (mb: number) => ({ type: 'image', data: 'A'.repeat(4 * Math.ceil(mb * 1024 * 1024 / 3)) })

afterEach(() => { vi.useRealTimers() })

it('reclaims the oldest foreign image under pressure without consuming other attachments', () => {
  vi.useFakeTimers()
  const uploads = new DesktopUploadReceipts()
  uploads.register('a', 'text', { type: 'text', text: 'file' })
  for (let i = 0; i < 8; i++) uploads.register('a', String(i), image(12))
  uploads.register('a', 'last', image(3))
  const batch = uploads.resolve('a', [file('0'), file('1')])
  uploads.register('b', 'new', image(2))
  expect(batch.consume()).toBe(false)
  expect(uploads.resolve('a', [file('0'), file('1'), file('text'), file('new')]).content
    .map(part => (part as { type: string }).type)).toEqual(['file', 'image', 'text', 'file'])
  expect(() => uploads.register('a', 'excess', image(14))).toThrow()
  const current = uploads.resolve('b', [file('new')])
  expect(current.content[0]).toHaveProperty('type', 'image')
  expect(current.consume()).toBe(true)
  expect(current.consume()).toBe(false)
  uploads.clear('a')
  expect(vi.getTimerCount()).toBe(0)
})

it('expires images while idle and rejects stale consumers after archive or expiry', () => {
  vi.useFakeTimers()
  const uploads = new DesktopUploadReceipts()
  uploads.register('a', 'draft', image(1))
  uploads.register('b', 'other', image(1))
  const draft = uploads.resolve('a', [file('draft')])
  const other = uploads.resolve('b', [file('other')])
  uploads.clear('a')
  expect(vi.getTimerCount()).toBe(1)
  expect(draft.consume()).toBe(false)
  vi.advanceTimersByTime(30 * 60 * 1000)
  expect(vi.getTimerCount()).toBe(0)
  uploads.register('b', 'other', image(1))
  expect(other.consume()).toBe(false)
  uploads.clear()
  expect(vi.getTimerCount()).toBe(0)
})
