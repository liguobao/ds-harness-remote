import { describe, expect, it, vi } from 'vitest'
import { fromBase64Url } from '@ds-harness-remote/crypto'
import { checkedX25519, nativeX25519 } from '../src/services/native-x25519'

vi.mock('expo', () => ({ requireOptionalNativeModule: () => null }))

describe('optional Android X25519 provider', () => {
  it('keeps the standard provider when absent, unavailable or incompatible', () => {
    expect(nativeX25519()).toBeUndefined()
    expect(checkedX25519({ derive: () => { throw new Error('unsupported') } })).toBeUndefined()
    expect(checkedX25519({ derive: () => new Uint8Array(32) })).toBeUndefined()
  })

  it('propagates a provider error after the self-test instead of retrying', () => {
    const derive = vi.fn((): Uint8Array => { throw new Error('provider failed') })
      .mockImplementationOnce(() => fromBase64Url('Sl2dW6TOLeFyjjv0gDUPJeB-IclH0Z4zdvCbPB4WF0I'))
    const selected = checkedX25519({ derive })
    expect(selected).toBeDefined()
    expect(() => selected!(new Uint8Array(32), new Uint8Array(32))).toThrow('provider failed')
    expect(derive).toHaveBeenCalledTimes(2)
  })
})
