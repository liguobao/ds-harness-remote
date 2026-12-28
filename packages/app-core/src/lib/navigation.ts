import type { AttentionMode } from '@ds-harness-remote/protocol'

export type AppRoute =
  | { name: 'server' }
  | { name: 'remote-hosts' }
  | { name: 'device'; deviceId: string }
  | {
      name: 'connecting'
      deviceId: string
      manual?: boolean
      sheet?: boolean
      focusWorkspaceKey?: string
      sessionId?: string
      sessionMode?: AttentionMode
      attentionToken?: string
      openAttentionInbox?: boolean
    }
  | { name: 'chat'; botConversationId?: string; externalOpenRevision?: number }
  | { name: 'settings' }
  | { name: 'usage-quota' }
  | { name: 'appearance' }
  | { name: 'diagnostics' }
  | { name: 'about' }

export type ConnectionPhaseLike = 'offline' | 'disconnected' | 'connecting' | 'reconnecting' | 'connected'

/**
 * Sheet-style startup/auto-connect overlays (`sheet: true`) keep the underlying
 * ChatScreen visible and show HostSwitcherSheet above it instead of mounting
 * a full-screen ConnectionScreen.
 */
export function isSheetConnectionRoute(route: AppRoute): boolean {
  return route.name === 'connecting' && route.sheet === true
}

/**
 * Index of the top-most full-screen route in the navigation stack. When the
 * stack top is a sheet-style connecting overlay, the screen underneath (`chat`)
 * remains the visible full-screen base.
 */
export function effectiveTopScreenIndex(routes: readonly AppRoute[]): number {
  if (routes.length === 0) return -1
  const lastIndex = routes.length - 1
  if (lastIndex > 0 && isSheetConnectionRoute(routes[lastIndex]!)) {
    return lastIndex - 1
  }
  return lastIndex
}

/**
 * A route layer is interactive only when it is the effective full-screen top
 * and no global overlay (host switcher, home actions menu) covers it.
 */
export function isRouteActiveScreen(
  routes: readonly AppRoute[],
  index: number,
  overlayOpen: boolean,
): boolean {
  return !overlayOpen && index === effectiveTopScreenIndex(routes)
}

/**
 * Keep the native splash screen visible until boot completes AND the initial
 * route (`server` vs `chat`) has been committed, preventing a 1-frame flash
 * of the wrong initial screen. When the high-contrast preference follows the
 * system, the first OS query must also have landed so the revealed first
 * frame is not a normal-theme flash for high-contrast users.
 */
export function shouldHideSplashScreen(params: {
  bootPhase: string
  browseReady: boolean
  initialRouteChosen: boolean
  systemHighContrastResolved?: boolean
}): boolean {
  if (params.bootPhase === 'error') return true
  return params.bootPhase === 'ready' && params.browseReady && params.initialRouteChosen
    && (params.systemHighContrastResolved ?? true)
}

/**
 * Suppress ChatScreen's automatic session selection while a host connection is
 * in flight, a deep-link/resume session is being resolved, the user is in
 * DS-Bot mode, or an inbound share is waiting for an explicit session pick.
 * Allowing auto-select during `connecting` picks a stale cached session before
 * the live catalog arrives and blocks live history loading.
 */
export function shouldSuppressAutoSessionSelect(params: {
  botMode: boolean
  routeName: AppRoute['name']
  connectionPhase: ConnectionPhaseLike
  resolvingKnownSession: boolean
  inboundSharePickSession?: boolean
}): boolean {
  if (params.botMode) return true
  if (params.resolvingKnownSession) return true
  if (params.inboundSharePickSession) return true
  if (params.routeName === 'connecting') return true
  if (params.connectionPhase === 'connecting' || params.connectionPhase === 'reconnecting') {
    return true
  }
  return false
}

export type HardwareBackOutcome =
  | { action: 'consume' }
  | { action: 'close-attention-inbox' }
  | { action: 'close-host-switcher' }
  | { action: 'close-home-menu' }
  | { action: 'delegate' }
  | { action: 'pop' }

/**
 * Deterministic top-level Android hardware back resolution used by AppNavigator
 * so listener re-subscription never reorders BackHandler precedence.
 */
export function resolveTopLevelHardwareBack(params: {
  signingOut?: boolean
  attentionInboxOpen?: boolean
  hostSwitcherOpen: boolean
  homeMenuOpen: boolean
  route: AppRoute
  routesLength: number
}): HardwareBackOutcome {
  if (params.signingOut) return { action: 'consume' }
  if (params.attentionInboxOpen) return { action: 'close-attention-inbox' }
  if (params.hostSwitcherOpen) return { action: 'close-host-switcher' }
  if (params.homeMenuOpen) return { action: 'close-home-menu' }
  if (params.route.name === 'connecting') return { action: 'delegate' }
  if (params.routesLength <= 1) return { action: 'delegate' }
  return { action: 'pop' }
}

export type ErrorBannerOwner = 'global' | 'host-switcher' | 'drawer' | 'chat-pane' | 'none'

/**
 * Resolves the single surface allowed to render the top-level store error
 * banner so overlays, drawers, and panes never show duplicate alerts at once.
 */
export function resolveErrorBannerOwner(params: {
  routeName: AppRoute['name']
  overlayVisible: boolean
  hostSwitcherVisible: boolean
  hostSwitcherConnecting: boolean
  splitNav: boolean
  sessionsOpen: boolean
  deviceErrorMatchesConnection?: boolean
}): ErrorBannerOwner {
  if (params.hostSwitcherVisible && !params.hostSwitcherConnecting) return 'host-switcher'
  if (params.overlayVisible) return 'none'
  if (params.routeName === 'connecting' || params.routeName === 'diagnostics') return 'none'
  if (params.routeName === 'device' && params.deviceErrorMatchesConnection) return 'none'
  if (params.routeName === 'chat') {
    return params.splitNav || params.sessionsOpen ? 'drawer' : 'chat-pane'
  }
  return 'global'
}
