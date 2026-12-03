import { describe, expect, it } from 'vitest'
import { resolveDrawerHeaderBack, shouldAllowDrawerClose } from '../src/lib/gated-store'

describe('drawer header back navigation', () => {
  it('closes an unlocked overlay drawer and blocks a locked cold-start overlay drawer', () => {
    expect(resolveDrawerHeaderBack({ inline: false, dismissible: true })).toBe('close-overlay')
    expect(resolveDrawerHeaderBack({ inline: false, dismissible: false })).toBe('blocked')

    expect(shouldAllowDrawerClose({
      inline: false,
      open: true,
      closing: false,
      dismissible: true,
      force: false,
    })).toBe(true)

    expect(shouldAllowDrawerClose({
      inline: false,
      open: true,
      closing: false,
      dismissible: false,
      force: false,
    })).toBe(false)
  })

  it('delegates inline header back to the parent navigator regardless of overlay dismissible state', () => {
    expect(resolveDrawerHeaderBack({ inline: true, dismissible: false })).toBe('notify-inline')
    expect(resolveDrawerHeaderBack({ inline: true, dismissible: true })).toBe('notify-inline')
  })
})
