import type { AttentionMode } from '@ds-harness-remote/protocol'
import type { WorkspacePluginId } from '../plugins/types'
import type { DsBotSettingsGroup, DsBotSettingsTab } from '../screens/bot/ds-bot-settings-screen'

export type SettingsPageId =
  | 'root'
  | 'account'
  | 'connection'
  | 'network-details'
  | 'extensions'
  | 'bots'
  | 'appearance'
  | 'chat'
  | 'notifications'
  | 'storage'
  | 'about'
  | 'diagnostics'
  | 'picker:language'
  | 'picker:permission'
  | 'picker:busySend'
  | 'picker:quickPrompt'
  | 'picker:activityDock'
  | 'picker:transport'
  | 'picker:contrast'
  | 'picker:accent'
  | 'picker:bubble'
  | 'picker:codeTheme'
  | 'picker:fontScale'

export type SettingsSectionId =
  | 'account'
  | 'connection'
  | 'extensions'
  | 'bots'
  | 'appearance'
  | 'picker:language'
  | 'chat'
  | 'notifications'
  | 'storage'
  | 'about'

export function sectionForSettingsPage(page?: SettingsPageId): SettingsSectionId {
  switch (page) {
    case undefined:
    case 'root':
    case 'account':
      return 'account'
    case 'connection':
    case 'network-details':
    case 'diagnostics':
    case 'picker:transport':
      return 'connection'
    case 'extensions':
      return 'extensions'
    case 'bots':
      return 'bots'
    case 'appearance':
    case 'picker:contrast':
    case 'picker:accent':
    case 'picker:bubble':
    case 'picker:codeTheme':
    case 'picker:fontScale':
      return 'appearance'
    case 'picker:language':
      return 'picker:language'
    case 'chat':
    case 'picker:permission':
    case 'picker:busySend':
    case 'picker:quickPrompt':
    case 'picker:activityDock':
      return 'chat'
    case 'notifications':
      return 'notifications'
    case 'storage':
      return 'storage'
    case 'about':
      return 'about'
  }
}

export function isSettingsDetailSubpage(page?: SettingsPageId, botTab?: string, botGroup?: string): boolean {
  if (page === 'bots') return botTab !== undefined || botGroup !== undefined
  return page === 'network-details'
    || page === 'diagnostics'
    || page === 'picker:permission'
    || page === 'picker:busySend'
    || page === 'picker:quickPrompt'
    || page === 'picker:activityDock'
    || page === 'picker:transport'
    || page === 'picker:contrast'
    || page === 'picker:accent'
    || page === 'picker:bubble'
    || page === 'picker:codeTheme'
    || page === 'picker:fontScale'
}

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
  | {
      name: 'chat'
      activePluginId?: WorkspacePluginId
      pluginItemId?: string
      /** @deprecated Prefer `pluginItemId` with `activePluginId: 'ds-bot'`. */
      botConversationId?: string
      externalOpenRevision?: number
    }
  | { name: 'settings'; page?: SettingsPageId; botGroup?: DsBotSettingsGroup; botTab?: DsBotSettingsTab }
  | { name: 'appearance' }
  | { name: 'diagnostics' }
  | { name: 'about' }

export type ConnectionPhaseLike = 'offline' | 'disconnected' | 'connecting' | 'reconnecting' | 'connected'

/**
 * Structural equality for consecutive route deduplication so rapid double-taps
 * never stack two identical route layers.
 */
export function isSameAppRoute(a: AppRoute, b: AppRoute): boolean {
  if (a.name !== b.name) return false
  switch (a.name) {
    case 'server':
    case 'remote-hosts':
    case 'appearance':
    case 'diagnostics':
    case 'about':
      return true
    case 'device':
      return b.name === 'device' && a.deviceId === b.deviceId
    case 'connecting':
      return b.name === 'connecting'
        && a.deviceId === b.deviceId
        && Boolean(a.manual) === Boolean(b.manual)
        && Boolean(a.sheet) === Boolean(b.sheet)
        && a.focusWorkspaceKey === b.focusWorkspaceKey
        && a.sessionId === b.sessionId
        && a.sessionMode === b.sessionMode
        && a.attentionToken === b.attentionToken
        && Boolean(a.openAttentionInbox) === Boolean(b.openAttentionInbox)
    case 'chat':
      return b.name === 'chat'
        && a.botConversationId === b.botConversationId
        && a.externalOpenRevision === b.externalOpenRevision
    case 'settings':
      return b.name === 'settings'
        && (a.page ?? 'root') === (b.page ?? 'root')
        && a.botGroup === b.botGroup
        && a.botTab === b.botTab
  }
}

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
  activePluginId?: WorkspacePluginId
  /** @deprecated Prefer `activePluginId`. */
  botMode?: boolean
  routeName: AppRoute['name']
  connectionPhase: ConnectionPhaseLike
  resolvingKnownSession: boolean
  inboundSharePickSession?: boolean
}): boolean {
  if (params.activePluginId !== undefined || params.botMode) return true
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
  settingsPage?: SettingsPageId
  overlayVisible: boolean
  hostSwitcherVisible: boolean
  hostSwitcherConnecting: boolean
  splitNav: boolean
  sessionsOpen: boolean
  deviceErrorMatchesConnection?: boolean
}): ErrorBannerOwner {
  if (params.hostSwitcherVisible && !params.hostSwitcherConnecting) return 'host-switcher'
  if (params.overlayVisible) return 'none'
  if (
    params.routeName === 'connecting'
    || params.routeName === 'diagnostics'
    || (params.routeName === 'settings' && params.settingsPage === 'diagnostics')
  ) return 'none'
  if (params.routeName === 'device' && params.deviceErrorMatchesConnection) return 'none'
  if (params.routeName === 'chat') {
    return params.splitNav || params.sessionsOpen ? 'drawer' : 'chat-pane'
  }
  return 'global'
}
