import type { AttentionMode } from '@dsh-remote/protocol'

export type AppRoute =
  | { name: 'server' }
  | { name: 'remote-hosts' }
  | { name: 'device'; deviceId: string }
  | {
      name: 'connecting'
      deviceId: string
      sheet?: boolean
      focusWorkspaceKey?: string
      sessionId?: string
      sessionMode?: AttentionMode
      attentionToken?: string
      openAttentionInbox?: boolean
    }
  | { name: 'chat'; botConversationId?: string; externalOpenRevision?: number }
  | { name: 'settings' }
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
 * of the wrong initial screen.
 */
export function shouldHideSplashScreen(params: {
  bootPhase: string
  browseReady: boolean
  initialRouteChosen: boolean
}): boolean {
  if (params.bootPhase === 'error') return true
  return params.bootPhase === 'ready' && params.browseReady && params.initialRouteChosen
}

/**
 * Suppress ChatScreen's automatic session selection while a host connection is
 * in flight, a deep-link/resume session is being resolved, or the user is in
 * DS-Bot mode. Allowing auto-select during `connecting` picks a stale cached
 * session before the live catalog arrives and blocks live history loading.
 */
export function shouldSuppressAutoSessionSelect(params: {
  botMode: boolean
  routeName: AppRoute['name']
  connectionPhase: ConnectionPhaseLike
  resolvingKnownSession: boolean
}): boolean {
  if (params.botMode) return true
  if (params.resolvingKnownSession) return true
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

export type BackStepTransition =
  | { action: 'pop'; nextRoutes: AppRoute[] }
  | { action: 'reset-chat'; nextRoutes: AppRoute[] }

/**
 * Resolves a single step-back action from a stack route (`remote-hosts`,
 * `connecting`, etc.), popping when a parent route exists or resetting to
 * `chat` from an isolated entry route.
 */
export function stepBackRouteStack(routes: readonly AppRoute[]): BackStepTransition {
  if (routes.length > 1) {
    return { action: 'pop', nextRoutes: routes.slice(0, -1) }
  }
  return { action: 'reset-chat', nextRoutes: [{ name: 'chat' }] }
}

export type DeviceSelectionTransition =
  | { kind: 'reset-chat' }
  | { kind: 'select-offline-chat' }
  | { kind: 'push'; route: Extract<AppRoute, { name: 'connecting' | 'device' }> }

/**
 * Resolves the route transition when selecting a host device from the device
 * list or switcher.
 */
export function resolveDeviceSelectionTransition(params: {
  deviceId: string
  trusted: boolean
  online: boolean
  selectedDeviceId?: string
  connectionPhase: ConnectionPhaseLike
}): DeviceSelectionTransition {
  if (params.selectedDeviceId === params.deviceId && params.connectionPhase === 'connected') {
    return { kind: 'reset-chat' }
  }
  if (params.trusted && !params.online) {
    return { kind: 'select-offline-chat' }
  }
  return {
    kind: 'push',
    route: params.trusted && params.online
      ? { name: 'connecting', deviceId: params.deviceId }
      : { name: 'device', deviceId: params.deviceId },
  }
}

export type ConnectingCompletionTarget =
  | { kind: 'attention-inbox'; token?: string }
  | { kind: 'known-session'; sessionId: string; sessionMode: AttentionMode }
  | { kind: 'workspace-shortcut'; workspaceKey: string }
  | { kind: 'home-chat' }

/**
 * Resolves the post-connect landing action carried on a `connecting` route.
 */
export function resolveConnectingCompletionTarget(
  route: Extract<AppRoute, { name: 'connecting' }>,
): ConnectingCompletionTarget {
  if (route.openAttentionInbox || route.attentionToken !== undefined) {
    return { kind: 'attention-inbox', token: route.attentionToken }
  }
  if (route.sessionId !== undefined) {
    return { kind: 'known-session', sessionId: route.sessionId, sessionMode: route.sessionMode ?? 'agent' }
  }
  if (route.focusWorkspaceKey !== undefined) {
    return { kind: 'workspace-shortcut', workspaceKey: route.focusWorkspaceKey }
  }
  return { kind: 'home-chat' }
}

export type WorkspaceSwitchTarget =
  | { action: 'open-workspaces'; focusWorkspaceKey?: string }
  | { action: 'open-sessions-drawer' }

/**
 * Resolves whether chat workspace actions delegate to an external workspace
 * route handler or open the unified sessions/workspaces drawer.
 */
export function resolveWorkspaceSwitchTarget(params: {
  hasWorkspacesCallback: boolean
  focusWorkspaceKey?: string
}): WorkspaceSwitchTarget {
  if (params.hasWorkspacesCallback) {
    return { action: 'open-workspaces', focusWorkspaceKey: params.focusWorkspaceKey }
  }
  return { action: 'open-sessions-drawer' }
}
