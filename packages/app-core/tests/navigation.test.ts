import { describe, expect, it } from 'vitest'
import { resolveDrawerHeaderBackAction } from '../src/lib/gated-store'
import { shouldSuppressAutoSessionSelect } from '../src/lib/navigation'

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
    ]

    const failures: string[] = []
    for (const item of cases) {
      const actual = shouldSuppressAutoSessionSelect(item.input)
      if (actual !== item.expected) failures.push(`${item.label}: expected ${item.expected}, got ${actual}`)
    }
    expect(failures).toEqual([])
  })

  it('resolves drawer header back action across overlay and inline dismissible states', () => {
    expect(resolveDrawerHeaderBackAction({ inline: false, dismissible: true })).toBe('smooth-close')
    expect(resolveDrawerHeaderBackAction({ inline: false, dismissible: false })).toBe('ignore')
    expect(resolveDrawerHeaderBackAction({ inline: true, dismissible: true })).toBe('callback')
    expect(resolveDrawerHeaderBackAction({ inline: true, dismissible: false })).toBe('callback')
  })
})
