import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  watchFooterLane,
  type FooterSeatView,
} from '../src/client/footer-lane.js'

interface FakeStyle {
  display: string
  flexDirection: string
  flexWrap: string
  position: string
}

class FakeNode {
  parentElement: FakeNode | null = null
  children: FakeNode[] = []
  clientWidth = 0
  width = 36
  height = 36

  constructor(readonly style: FakeStyle = { display: 'block', flexDirection: 'row', flexWrap: 'nowrap', position: 'static' }) {}

  append(child: FakeNode): FakeNode {
    child.parentElement = this
    this.children.push(child)
    return child
  }

  contains(target: unknown): boolean {
    return target === this || this.children.some(child => child.contains(target))
  }

  getBoundingClientRect(): { width: number; height: number } {
    return { width: this.width, height: this.height }
  }
}

const view: FooterSeatView = { getComputedStyle: element => (element as unknown as FakeNode).style }

describe('watchFooterLane', () => {
  it('reacts to neighbour mutations and row resizes once per transition and stops after cleanup', () => {
    const resizeCallbacks: Array<() => void> = []
    const mutationCallbacks: Array<() => void> = []
    class FakeResizeObserver {
      disconnected = false
      constructor(callback: () => void) {
        resizeCallbacks.push(() => { if (!this.disconnected) callback() })
      }
      observe() {}
      disconnect() { this.disconnected = true }
    }
    class FakeMutationObserver {
      disconnected = false
      constructor(callback: () => void) {
        mutationCallbacks.push(() => { if (!this.disconnected) callback() })
      }
      observe() {}
      disconnect() { this.disconnected = true }
    }
    vi.stubGlobal('ResizeObserver', FakeResizeObserver)
    vi.stubGlobal('MutationObserver', FakeMutationObserver)
    try {
      const peerA = new FakeNode()
      const peerB = new FakeNode()
      const container = new FakeNode({ display: 'flex', flexDirection: 'row', flexWrap: 'nowrap', position: 'static' })
      container.clientWidth = 268
      const anchor = new FakeNode()
      container.append(anchor)
      container.append(peerA)
      const forms: string[] = []
      const stop = watchFooterLane(anchor as unknown as Element, () => true, form => forms.push(form), view)
      expect(forms).toEqual(['label'])

      // Third occupant mounts -> collapses to icon.
      container.append(peerB)
      for (const fire of mutationCallbacks) fire()
      expect(forms).toEqual(['label', 'icon'])

      // Unrelated duplicate mutation does not re-emit.
      for (const fire of mutationCallbacks) fire()
      expect(forms).toEqual(['label', 'icon'])

      // Third occupant leaves -> restores label; narrowing the row collapses again.
      container.children.pop()
      for (const fire of mutationCallbacks) fire()
      expect(forms).toEqual(['label', 'icon', 'label'])

      container.clientWidth = 200
      for (const fire of resizeCallbacks) fire()
      expect(forms).toEqual(['label', 'icon', 'label', 'icon'])

      stop()
      container.clientWidth = 320
      for (const fire of resizeCallbacks) fire()
      expect(forms).toEqual(['label', 'icon', 'label', 'icon'])
    } finally {
      vi.unstubAllGlobals()
    }
  })
})

afterEach(() => {
  vi.unstubAllGlobals()
})
