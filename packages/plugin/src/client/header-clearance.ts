/** Gap between the remote status strip and native titlebar chrome. */
export const HEADER_OVERLAY_GAP = 12

/** Windows caption controls, used until native chrome can be measured. */
export const HEADER_OVERLAY_MIN_RIGHT = 148

/** Narrow windows previously reserved 104px for the caption cluster. */
export const HEADER_OVERLAY_NARROW_MIN_RIGHT = 104

/** Traffic lights and the collapsed-sidebar leading controls. */
export const HEADER_OVERLAY_MIN_LEFT = 120

export interface HeaderBox {
  left: number
  right: number
  top: number
  bottom: number
  width: number
  height: number
}

export interface HeaderOverlayClearance {
  left: number
  right: number
}

function intersectsBand(box: HeaderBox, band: { top: number; bottom: number }): boolean {
  return box.height >= 4 && box.width >= 4 && box.bottom > band.top && box.top < band.bottom
}

/**
 * Place the overlay strip between native chrome that shares its titlebar band.
 * Right chrome (session utilities, the header corner, caption controls) pushes
 * the strip left; left chrome (traffic lights, sidebar toggle) caps its width.
 */
export function measureHeaderOverlayClearance(input: {
  viewportWidth: number
  narrow: boolean
  overlay: { top: number; bottom: number }
  chrome: readonly HeaderBox[]
}): HeaderOverlayClearance {
  const minRight = input.narrow ? HEADER_OVERLAY_NARROW_MIN_RIGHT : HEADER_OVERLAY_MIN_RIGHT
  let chromeLeft = input.viewportWidth
  let chromeRight = 0
  const rightHalf = input.viewportWidth * 0.5
  const compactLimit = input.viewportWidth * 0.45
  for (const box of input.chrome) {
    if (!intersectsBand(box, input.overlay) || box.width > compactLimit) continue
    if (box.left >= rightHalf || box.right > input.viewportWidth - minRight) {
      chromeLeft = Math.min(chromeLeft, box.left)
    }
    if (box.right <= rightHalf || box.left < HEADER_OVERLAY_MIN_LEFT) {
      chromeRight = Math.max(chromeRight, box.right)
    }
  }
  const left = chromeRight > 0
    ? Math.max(HEADER_OVERLAY_MIN_LEFT, Math.ceil(chromeRight + HEADER_OVERLAY_GAP))
    : HEADER_OVERLAY_MIN_LEFT
  const measuredRight = chromeLeft < input.viewportWidth
    ? Math.max(minRight, Math.ceil(input.viewportWidth - chromeLeft + HEADER_OVERLAY_GAP))
    : minRight
  return { left, right: measuredRight }
}

function boxOf(element: Element): HeaderBox {
  const rect = element.getBoundingClientRect()
  return {
    left: rect.left,
    right: rect.right,
    top: rect.top,
    bottom: rect.bottom,
    width: rect.width,
    height: rect.height,
  }
}

function collectChrome(root: ParentNode): Element[] {
  const nodes: Element[] = []
  const corner = root.querySelector('[data-conversation-header-corner]')
  if (corner !== null) {
    nodes.push(corner)
    const utilities = corner.previousElementSibling
    if (utilities !== null) nodes.push(utilities)
  }
  for (const element of Array.from(root.querySelectorAll('[data-sidebar-toggle], [data-window-controls], [data-caption-controls]'))) {
    nodes.push(element)
  }
  return nodes
}

function applyClearance(root: HTMLElement, clearance: HeaderOverlayClearance | undefined): void {
  if (root.style === undefined) return
  if (clearance === undefined) {
    root.style.removeProperty('--dsh-remote-header-right')
    root.style.removeProperty('--dsh-remote-header-left')
    return
  }
  root.style.setProperty('--dsh-remote-header-right', `${clearance.right}px`)
  root.style.setProperty('--dsh-remote-header-left', `${clearance.left}px`)
}

export function installHeaderOverlayClearance(): () => void {
  if (
    typeof document === 'undefined'
    || typeof window === 'undefined'
    || typeof MutationObserver !== 'function'
    || typeof document.querySelector !== 'function'
    || document.documentElement === undefined
    || document.body === undefined
  ) {
    return () => {}
  }
  const root = document.documentElement
  let frame = 0
  const observed = new Set<Element>()
  const resize = typeof ResizeObserver === 'function'
    ? new ResizeObserver(() => schedule())
    : undefined

  const syncObserved = (elements: Element[]): void => {
    if (resize === undefined) return
    const current = new Set(elements)
    for (const element of observed) {
      if (current.has(element)) continue
      resize.unobserve(element)
      observed.delete(element)
    }
    for (const element of current) {
      if (observed.has(element)) continue
      resize.observe(element)
      observed.add(element)
    }
  }

  const update = (): void => {
    frame = 0
    const header = document.querySelector<HTMLElement>('.dshRemoteSessionHeader:not(.dshRemoteHeaderSeat)')
    const hidden = header !== null && typeof getComputedStyle === 'function' && getComputedStyle(header).display === 'none'
    if (header === null || hidden) {
      syncObserved([])
      applyClearance(root, undefined)
      return
    }
    const overlay = header.getBoundingClientRect()
    const chrome = collectChrome(document)
    const panel = document.querySelector('[data-sidebar-right-open]')
    const panelBox = panel?.getBoundingClientRect()
    // With the right panel open Harness moves the corner out of the
    // conversation, but its utility buttons stay in the title row.
    const rightEdge = panelBox && panelBox.width > 0 && panelBox.left > HEADER_OVERLAY_MIN_LEFT && panelBox.top < overlay.bottom
      ? panelBox.left : window.innerWidth
    if (panel) chrome.push(...Array.from(document.querySelectorAll('[data-slot="conversation.session.header.utilities"] button')))
    const title = document.querySelector('[data-slot="conversation.session.header"] nav')
    syncObserved([header, ...chrome, ...panel ? [panel] : [], ...title ? [title] : []])
    const clearance = measureHeaderOverlayClearance({
      viewportWidth: rightEdge,
      narrow: rightEdge <= 760,
      overlay: { top: overlay.top - 6, bottom: overlay.bottom + 6 },
      chrome: chrome.map(boxOf),
    })
    if (title) clearance.left = Math.max(clearance.left, Math.ceil(title.getBoundingClientRect().right + HEADER_OVERLAY_GAP))
    clearance.right += window.innerWidth - rightEdge
    applyClearance(root, clearance)
  }

  const schedule = (): void => {
    if (frame !== 0) return
    if (typeof window.requestAnimationFrame === 'function') frame = window.requestAnimationFrame(update)
    else update()
  }

  const mutations = new MutationObserver(schedule)
  mutations.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['class', 'style', 'hidden', 'data-sidebar-right-open'] })
  window.addEventListener('resize', schedule)
  schedule()
  return () => {
    if (frame !== 0 && typeof window.cancelAnimationFrame === 'function') window.cancelAnimationFrame(frame)
    mutations.disconnect()
    resize?.disconnect()
    observed.clear()
    window.removeEventListener('resize', schedule)
    applyClearance(root, undefined)
  }
}
