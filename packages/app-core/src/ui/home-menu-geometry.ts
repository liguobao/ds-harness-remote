/**
 * Pure geometry helpers for positioning `HomeActionsMenu` across drawer and
 * standalone header callers without importing `react-native`.
 */

export interface HomeActionsMenuAnchor {
  left: number
  top: number
  width: number
  placement?: 'above' | 'above-end' | 'below'
}

export interface HomeActionsMenuLayout {
  isAboveAnchor: boolean
  width: number
  maxHeight: number
  top?: number
  bottom?: number
  left?: number
  right?: number
  transformOrigin: 'left bottom' | 'right bottom' | 'right top'
}

/** Default `brandHeader` height at 1x font scale: paddingTop (16) + row (40) + paddingBottom (12). */
export const DEFAULT_BRAND_HEADER_HEIGHT = 68

/** Computes the window-space anchor below the overlay drawer's right header actions. */
export function resolveDrawerHeaderMenuAnchor(params: {
  inline: boolean
  fullWidthCentered: boolean
  screenWidth: number
  drawerWidth: number
  maxCenteredWidth: number
  insetsLeft: number
  insetsRight: number
  topInset: number
  brandHeaderHeight: number
  headerPaddingBottom: number
  menuGap: number
}): HomeActionsMenuAnchor | undefined {
  if (params.inline) return undefined
  const usableWidth = Math.max(0, params.screenWidth - params.insetsLeft - params.insetsRight)
  const columnWidth = params.fullWidthCentered
    ? Math.min(usableWidth, params.maxCenteredWidth)
    : Math.min(usableWidth, params.drawerWidth)
  const left = params.fullWidthCentered
    ? params.insetsLeft + Math.max(0, (usableWidth - columnWidth) / 2)
    : params.insetsLeft
  const effectiveHeaderHeight = Number.isFinite(params.brandHeaderHeight) && params.brandHeaderHeight > 0
    ? params.brandHeaderHeight
    : DEFAULT_BRAND_HEADER_HEIGHT
  const top = params.topInset + Math.max(0, effectiveHeaderHeight - params.headerPaddingBottom) + params.menuGap
  return { left, top, width: columnWidth, placement: 'below' }
}

/** Resolves clamped position, dimensions, and transform origin for `HomeActionsMenu`. */
export function resolveHomeActionsMenuLayout(params: {
  anchor?: HomeActionsMenuAnchor
  windowWidth: number
  windowHeight: number
  insetsLeft: number
  insetsRight: number
  insetsBottom: number
  topInset: number
  shortWindow: boolean
  preferredWidth: number
  edgeMargin: number
  verticalGap: number
}): HomeActionsMenuLayout {
  const {
    anchor,
    windowWidth,
    windowHeight,
    insetsLeft,
    insetsRight,
    insetsBottom,
    topInset,
    shortWindow,
    preferredWidth,
    edgeMargin,
    verticalGap,
  } = params
  const isAboveAnchor = anchor !== undefined && anchor.placement !== 'below'
  const isBelowAnchor = anchor !== undefined && anchor.placement === 'below'
  const safeWindowWidth = Math.max(0, windowWidth - insetsLeft - insetsRight)
  const availableWidth = anchor !== undefined ? Math.min(anchor.width, safeWindowWidth) : safeWindowWidth
  const width = Math.min(preferredWidth, Math.max(0, availableWidth - edgeMargin * 2))

  if (isAboveAnchor) {
    const minLeft = insetsLeft
    const maxLeft = Math.max(minLeft, windowWidth - insetsRight - width)
    const alignEnd = anchor.placement === 'above-end'
    const origin = alignEnd ? anchor.left + anchor.width - width : anchor.left
    const left = Math.min(maxLeft, Math.max(minLeft, origin))
    return {
      isAboveAnchor: true,
      width,
      maxHeight: Math.max(0, anchor.top - topInset - verticalGap * 2),
      left,
      bottom: Math.max(insetsBottom, windowHeight - anchor.top + verticalGap),
      transformOrigin: alignEnd ? 'right bottom' : 'left bottom',
    }
  }

  // `TopBar` floating chips end at `topInset + 52` in both portrait and landscape.
  const defaultTop = topInset + (shortWindow ? 56 : 60)
  const top = isBelowAnchor ? anchor.top : defaultTop
  const maxHeight = Math.max(0, windowHeight - top - insetsBottom - verticalGap)

  if (isBelowAnchor) {
    const minRight = insetsRight + edgeMargin
    const maxRight = Math.max(minRight, windowWidth - insetsLeft - edgeMargin - width)
    const rawRight = windowWidth - (anchor.left + anchor.width) + edgeMargin
    const right = Math.min(maxRight, Math.max(minRight, rawRight))
    return {
      isAboveAnchor: false,
      width,
      maxHeight,
      top,
      right,
      transformOrigin: 'right top',
    }
  }

  // No-anchor callers (e.g. ServerSetupScreen) render inside `SafeAreaView edges={['left', 'right']}`.
  return {
    isAboveAnchor: false,
    width,
    maxHeight,
    top,
    right: edgeMargin,
    transformOrigin: 'right top',
  }
}
