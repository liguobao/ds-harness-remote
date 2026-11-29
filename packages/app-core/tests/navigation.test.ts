import { describe, expect, it } from 'vitest'
import {
  effectiveTopScreenIndex,
  isRouteActiveScreen,
  isSheetConnectionRoute,
  resolveErrorBannerOwner,
  resolveTopLevelHardwareBack,
  shouldHideSplashScreen,
  shouldSuppressAutoSessionSelect,
  type AppRoute,
  type ErrorBannerOwner,
} from '../src/lib/navigation'

describe('top-level navigation state decisions', () => {
  it('keeps the underlying full-screen route active index below a sheet-style connection route', () => {
    const sheetStack: AppRoute[] = [
      { name: 'chat' },
      { name: 'connecting', deviceId: 'host-1', sheet: true, sessionId: 'sess-1' },
    ]
    expect(isSheetConnectionRoute(sheetStack[1]!)).toBe(true)
    expect(effectiveTopScreenIndex(sheetStack)).toBe(0)
    expect(isRouteActiveScreen(sheetStack, 0, true)).toBe(false)
    expect(isRouteActiveScreen(sheetStack, 0, false)).toBe(true)

    const settingsStack: AppRoute[] = [{ name: 'chat' }, { name: 'settings' }]
    expect(isSheetConnectionRoute(settingsStack[1]!)).toBe(false)
    expect(effectiveTopScreenIndex(settingsStack)).toBe(1)
    expect(isRouteActiveScreen(settingsStack, 0, false)).toBe(false)
    expect(isRouteActiveScreen(settingsStack, 1, false)).toBe(true)
    expect(isRouteActiveScreen(settingsStack, 1, true)).toBe(false)
  })

  it('keeps splash visible until boot is ready, browse memory loaded, and initial route committed', () => {
    expect(shouldHideSplashScreen({ bootPhase: 'loading', browseReady: true, initialRouteChosen: true })).toBe(false)
    expect(shouldHideSplashScreen({ bootPhase: 'ready', browseReady: false, initialRouteChosen: true })).toBe(false)
    expect(shouldHideSplashScreen({ bootPhase: 'ready', browseReady: true, initialRouteChosen: false })).toBe(false)
    expect(shouldHideSplashScreen({ bootPhase: 'ready', browseReady: true, initialRouteChosen: true })).toBe(true)
    expect(shouldHideSplashScreen({ bootPhase: 'error', browseReady: false, initialRouteChosen: false })).toBe(true)
  })

  it('suppresses automatic session selection while connecting, restoring a known session, or in bot mode', () => {
    const cases: Array<{
      label: string
      input: Parameters<typeof shouldSuppressAutoSessionSelect>[0]
      expected: boolean
    }> = [
      {
        label: 'bot mode active',
        input: { botMode: true, routeName: 'chat', connectionPhase: 'connected', resolvingKnownSession: false },
        expected: true,
      },
      {
        label: 'connecting route active',
        input: { botMode: false, routeName: 'connecting', connectionPhase: 'connected', resolvingKnownSession: false },
        expected: true,
      },
      {
        label: 'host transport connecting with cached catalog',
        input: { botMode: false, routeName: 'chat', connectionPhase: 'connecting', resolvingKnownSession: false },
        expected: true,
      },
      {
        label: 'host transport reconnecting',
        input: { botMode: false, routeName: 'chat', connectionPhase: 'reconnecting', resolvingKnownSession: false },
        expected: true,
      },
      {
        label: 'resolving deep-link or resume session',
        input: { botMode: false, routeName: 'chat', connectionPhase: 'connected', resolvingKnownSession: true },
        expected: true,
      },
      {
        label: 'settled connected chat',
        input: { botMode: false, routeName: 'chat', connectionPhase: 'connected', resolvingKnownSession: false },
        expected: false,
      },
      {
        label: 'settled offline trusted host',
        input: { botMode: false, routeName: 'chat', connectionPhase: 'offline', resolvingKnownSession: false },
        expected: false,
      },
    ]

    const failures: string[] = []
    for (const item of cases) {
      const actual = shouldSuppressAutoSessionSelect(item.input)
      if (actual !== item.expected) failures.push(`${item.label}: expected ${item.expected}, got ${actual}`)
    }
    expect(failures).toEqual([])
  })

  it('resolves hardware back deterministically without listener reorder races', () => {
    expect(resolveTopLevelHardwareBack({
      signingOut: true,
      hostSwitcherOpen: false,
      homeMenuOpen: false,
      route: { name: 'settings' },
      routesLength: 2,
    })).toEqual({ action: 'consume' })

    expect(resolveTopLevelHardwareBack({
      hostSwitcherOpen: true,
      homeMenuOpen: true,
      route: { name: 'chat' },
      routesLength: 1,
    })).toEqual({ action: 'close-host-switcher' })

    expect(resolveTopLevelHardwareBack({
      hostSwitcherOpen: false,
      homeMenuOpen: true,
      route: { name: 'server' },
      routesLength: 1,
    })).toEqual({ action: 'close-home-menu' })

    expect(resolveTopLevelHardwareBack({
      hostSwitcherOpen: false,
      homeMenuOpen: false,
      route: { name: 'connecting', deviceId: 'host-1' },
      routesLength: 2,
    })).toEqual({ action: 'delegate' })

    expect(resolveTopLevelHardwareBack({
      hostSwitcherOpen: false,
      homeMenuOpen: false,
      route: { name: 'settings' },
      routesLength: 2,
    })).toEqual({ action: 'pop' })

    expect(resolveTopLevelHardwareBack({
      hostSwitcherOpen: false,
      homeMenuOpen: false,
      route: { name: 'chat' },
      routesLength: 1,
    })).toEqual({ action: 'delegate' })
  })

  it('assigns at most one error banner owner across routes, overlays, and chat layouts', () => {
    const cases: Array<{
      label: string
      input: Parameters<typeof resolveErrorBannerOwner>[0]
      expected: ErrorBannerOwner
    }> = [
      {
        label: 'single offline host on startup (phone drawer open)',
        input: {
          routeName: 'chat',
          overlayVisible: false,
          hostSwitcherVisible: false,
          hostSwitcherConnecting: false,
          splitNav: false,
          sessionsOpen: true,
        },
        expected: 'drawer',
      },
      {
        label: 'phone chat pane with drawer closed',
        input: {
          routeName: 'chat',
          overlayVisible: false,
          hostSwitcherVisible: false,
          hostSwitcherConnecting: false,
          splitNav: false,
          sessionsOpen: false,
        },
        expected: 'chat-pane',
      },
      {
        label: 'tablet splitNav owns error banner in sidebar drawer',
        input: {
          routeName: 'chat',
          overlayVisible: false,
          hostSwitcherVisible: false,
          hostSwitcherConnecting: false,
          splitNav: true,
          sessionsOpen: false,
        },
        expected: 'drawer',
      },
      {
        label: 'host switcher open takes sole ownership over underlying drawer',
        input: {
          routeName: 'chat',
          overlayVisible: true,
          hostSwitcherVisible: true,
          hostSwitcherConnecting: false,
          splitNav: false,
          sessionsOpen: true,
        },
        expected: 'host-switcher',
      },
      {
        label: 'host switcher connecting delegates error UI to embedded ConnectionScreen',
        input: {
          routeName: 'chat',
          overlayVisible: true,
          hostSwitcherVisible: true,
          hostSwitcherConnecting: true,
          splitNav: false,
          sessionsOpen: true,
        },
        expected: 'none',
      },
      {
        label: 'attention inbox or home menu overlay hides underlying banners',
        input: {
          routeName: 'chat',
          overlayVisible: true,
          hostSwitcherVisible: false,
          hostSwitcherConnecting: false,
          splitNav: true,
          sessionsOpen: false,
        },
        expected: 'none',
      },
      {
        label: 'connecting route suppresses global banner',
        input: {
          routeName: 'connecting',
          overlayVisible: false,
          hostSwitcherVisible: false,
          hostSwitcherConnecting: false,
          splitNav: false,
          sessionsOpen: false,
        },
        expected: 'none',
      },
      {
        label: 'diagnostics route suppresses global banner',
        input: {
          routeName: 'diagnostics',
          overlayVisible: false,
          hostSwitcherVisible: false,
          hostSwitcherConnecting: false,
          splitNav: false,
          sessionsOpen: false,
        },
        expected: 'none',
      },
      {
        label: 'device detail suppresses duplicate connection error banner',
        input: {
          routeName: 'device',
          overlayVisible: false,
          hostSwitcherVisible: false,
          hostSwitcherConnecting: false,
          splitNav: false,
          sessionsOpen: false,
          deviceErrorMatchesConnection: true,
        },
        expected: 'none',
      },
      {
        label: 'device detail keeps global banner for non-connection errors',
        input: {
          routeName: 'device',
          overlayVisible: false,
          hostSwitcherVisible: false,
          hostSwitcherConnecting: false,
          splitNav: false,
          sessionsOpen: false,
          deviceErrorMatchesConnection: false,
        },
        expected: 'global',
      },
      {
        label: 'server/settings/remote-hosts routes use global owner',
        input: {
          routeName: 'server',
          overlayVisible: false,
          hostSwitcherVisible: false,
          hostSwitcherConnecting: false,
          splitNav: false,
          sessionsOpen: false,
        },
        expected: 'global',
      },
    ]

    const failures: string[] = []
    for (const item of cases) {
      const actual = resolveErrorBannerOwner(item.input)
      if (actual !== item.expected) failures.push(`${item.label}: expected ${item.expected}, got ${actual}`)
    }
    expect(failures).toEqual([])
  })
})
