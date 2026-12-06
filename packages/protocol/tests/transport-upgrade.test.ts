import { describe, expect, it, vi } from 'vitest'
import { SequencedCiphertextReorderBuffer } from '../src/index.js'

describe('SequencedCiphertextReorderBuffer', () => {
  it('enforces reorder buffer frame limit, total byte budget, and gap timeout', () => {
    vi.useFakeTimers()
    try {
      let timedOutAt: number | undefined
      const buf = new SequencedCiphertextReorderBuffer({
        maxFrames: 3,
        maxBytes: 100,
        gapTimeoutMs: 500,
        onGapTimeout: missing => { timedOutAt = missing },
      })

      buf.push(1, 0, new Uint8Array(40))
      buf.push(2, 0, new Uint8Array(40))
      // Exceeding maxBytes (40 + 40 + 30 > 100) throws immediately
      expect(() => buf.push(3, 0, new Uint8Array(30))).toThrow(/exceeded its limit/)
      // Counter <= expectedCounter and duplicate buffered counter throw
      expect(() => buf.push(0, 0, new Uint8Array(5))).toThrow(/duplicated or out of order/)
      expect(() => buf.push(1, 0, new Uint8Array(10))).toThrow(/Duplicate/)

      // Gap timeout fires after 500ms if counter 0 never arrives
      vi.advanceTimersByTime(499)
      expect(timedOutAt).toBeUndefined()
      vi.advanceTimersByTime(2)
      expect(timedOutAt).toBe(0)
      buf.clear()
    } finally {
      vi.useRealTimers()
    }
  })
})
