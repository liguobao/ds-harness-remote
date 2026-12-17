import { describe, expect, it } from 'vitest'
import { shouldHideSplashScreen, shouldSuppressAutoSessionSelect } from '../src/lib/navigation'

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

})
