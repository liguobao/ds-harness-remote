import { describe, expect, it } from 'vitest'
import {
  isSameAppRoute,
  isSettingsDetailSubpage,
  resolveErrorBannerOwner,
  sectionForSettingsPage,
  shouldHideSplashScreen,
  shouldSuppressAutoSessionSelect,
} from '../src/lib/navigation'

describe('top-level navigation state decisions', () => {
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
      {
        label: 'inbound share waiting for session pick',
        input: {
          botMode: false,
          routeName: 'chat',
          connectionPhase: 'connected',
          resolvingKnownSession: false,
          inboundSharePickSession: true,
        },
        expected: true,
      },
    ]

    const failures: string[] = []
    for (const item of cases) {
      const actual = shouldSuppressAutoSessionSelect(item.input)
      if (actual !== item.expected) failures.push(`${item.label}: expected ${item.expected}, got ${actual}`)
    }
    expect(failures).toEqual([])
  })

  it('keeps the splash up until boot, the initial route, and the system high-contrast signal settle', () => {
    const ready = { browseReady: true, initialRouteChosen: true }
    const cases: Array<{
      label: string
      input: Parameters<typeof shouldHideSplashScreen>[0]
      expected: boolean
    }> = [
      { label: 'ready with the system signal resolved', input: { bootPhase: 'ready', ...ready, systemHighContrastResolved: true }, expected: true },
      { label: 'ready while the system signal is pending', input: { bootPhase: 'ready', ...ready, systemHighContrastResolved: false }, expected: false },
      { label: 'ready with the signal argument omitted (legacy callers)', input: { bootPhase: 'ready', ...ready }, expected: true },
      { label: 'error phase hides even with the signal pending', input: { bootPhase: 'error', browseReady: false, initialRouteChosen: false, systemHighContrastResolved: false }, expected: true },
      { label: 'still loading', input: { bootPhase: 'loading', ...ready, systemHighContrastResolved: true }, expected: false },
      { label: 'browse memory not ready', input: { bootPhase: 'ready', browseReady: false, initialRouteChosen: true, systemHighContrastResolved: true }, expected: false },
      { label: 'initial route not chosen yet', input: { bootPhase: 'ready', browseReady: true, initialRouteChosen: false, systemHighContrastResolved: true }, expected: false },
    ]

    const failures: string[] = []
    for (const item of cases) {
      const actual = shouldHideSplashScreen(item.input)
      if (actual !== item.expected) failures.push(`${item.label}: expected ${item.expected}, got ${actual}`)
    }
    expect(failures).toEqual([])
  })

  it('suppresses the global error banner on diagnostics routes including nested settings diagnostics', () => {
    const base = {
      overlayVisible: false,
      hostSwitcherVisible: false,
      hostSwitcherConnecting: false,
      splitNav: false,
      sessionsOpen: false,
    }
    expect(resolveErrorBannerOwner({ ...base, routeName: 'diagnostics' })).toBe('none')
    expect(resolveErrorBannerOwner({ ...base, routeName: 'settings', settingsPage: 'diagnostics' })).toBe('none')
    expect(resolveErrorBannerOwner({ ...base, splitNav: true, routeName: 'settings', settingsPage: 'diagnostics' })).toBe('none')
    expect(resolveErrorBannerOwner({ ...base, routeName: 'settings', settingsPage: 'connection' })).toBe('global')
    expect(resolveErrorBannerOwner({ ...base, routeName: 'settings', settingsPage: 'root' })).toBe('global')
    expect(resolveErrorBannerOwner({ ...base, routeName: 'settings' })).toBe('global')
  })

  it('maps settings pages consistently to sidebar sections and detail subpage flags', () => {
    expect(sectionForSettingsPage(undefined)).toBe('account')
    expect(sectionForSettingsPage('root')).toBe('account')
    expect(sectionForSettingsPage('network-details')).toBe('connection')
    expect(sectionForSettingsPage('diagnostics')).toBe('connection')
    expect(sectionForSettingsPage('picker:transport')).toBe('connection')
    expect(sectionForSettingsPage('picker:accent')).toBe('appearance')
    expect(sectionForSettingsPage('picker:fontScale')).toBe('appearance')
    expect(sectionForSettingsPage('picker:permission')).toBe('chat')
    expect(sectionForSettingsPage('picker:language')).toBe('picker:language')

    expect(isSettingsDetailSubpage('root')).toBe(false)
    expect(isSettingsDetailSubpage('account')).toBe(false)
    expect(isSettingsDetailSubpage('picker:language')).toBe(false)
    expect(isSettingsDetailSubpage('network-details')).toBe(true)
    expect(isSettingsDetailSubpage('diagnostics')).toBe(true)
    expect(isSettingsDetailSubpage('picker:permission')).toBe(true)
    expect(isSettingsDetailSubpage('bots')).toBe(false)
    expect(isSettingsDetailSubpage('bots', undefined, 'basics')).toBe(true)
    expect(isSettingsDetailSubpage('bots', 'models', 'basics')).toBe(true)
    expect(isSettingsDetailSubpage('bots', 'models')).toBe(true)
  })

  it('compares routes structurally for consecutive push deduplication', () => {
    expect(isSameAppRoute({ name: 'server' }, { name: 'server' })).toBe(true)
    expect(isSameAppRoute({ name: 'remote-hosts' }, { name: 'remote-hosts' })).toBe(true)
    expect(isSameAppRoute({ name: 'about' }, { name: 'about' })).toBe(true)
    expect(isSameAppRoute({ name: 'appearance' }, { name: 'appearance' })).toBe(true)
    expect(isSameAppRoute({ name: 'diagnostics' }, { name: 'diagnostics' })).toBe(true)
    expect(isSameAppRoute({ name: 'about' }, { name: 'diagnostics' })).toBe(false)

    expect(isSameAppRoute({ name: 'settings' }, { name: 'settings' })).toBe(true)
    expect(isSameAppRoute({ name: 'settings' }, { name: 'settings', page: 'root' })).toBe(true)
    expect(isSameAppRoute({ name: 'settings', page: 'chat' }, { name: 'settings', page: 'chat' })).toBe(true)
    expect(isSameAppRoute({ name: 'settings', page: 'chat' }, { name: 'settings', page: 'storage' })).toBe(false)
    expect(isSameAppRoute({ name: 'settings', page: 'bots', botGroup: 'basics' }, { name: 'settings', page: 'bots', botGroup: 'basics' })).toBe(true)
    expect(isSameAppRoute({ name: 'settings', page: 'bots', botGroup: 'basics' }, { name: 'settings', page: 'bots', botGroup: 'team' })).toBe(false)
    expect(isSameAppRoute({ name: 'settings', page: 'bots', botGroup: 'basics', botTab: 'models' }, { name: 'settings', page: 'bots', botGroup: 'basics', botTab: 'general' })).toBe(false)

    expect(isSameAppRoute({ name: 'device', deviceId: 'host-1' }, { name: 'device', deviceId: 'host-1' })).toBe(true)
    expect(isSameAppRoute({ name: 'device', deviceId: 'host-1' }, { name: 'device', deviceId: 'host-2' })).toBe(false)

    expect(
      isSameAppRoute(
        { name: 'connecting', deviceId: 'host-1', manual: true },
        { name: 'connecting', deviceId: 'host-1', manual: true, sheet: false, openAttentionInbox: false },
      ),
    ).toBe(true)
    expect(
      isSameAppRoute(
        { name: 'connecting', deviceId: 'host-1', manual: true },
        { name: 'connecting', deviceId: 'host-1', manual: false },
      ),
    ).toBe(false)
    expect(
      isSameAppRoute(
        { name: 'connecting', deviceId: 'host-1', sessionId: 's-1' },
        { name: 'connecting', deviceId: 'host-1', sessionId: 's-2' },
      ),
    ).toBe(false)

    expect(isSameAppRoute({ name: 'chat', botConversationId: 'b-1' }, { name: 'chat', botConversationId: 'b-1' })).toBe(true)
    expect(isSameAppRoute({ name: 'chat', botConversationId: 'b-1', externalOpenRevision: 1 }, { name: 'chat', botConversationId: 'b-1', externalOpenRevision: 2 })).toBe(false)
  })
})
