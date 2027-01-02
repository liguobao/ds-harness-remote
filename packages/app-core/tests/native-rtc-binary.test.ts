import { expect, it, vi } from 'vitest'
const platform = vi.hoisted(() => ({ OS: 'android' }))
vi.mock('react-native', () => ({ Platform: platform }))
vi.mock('expo', () => ({ requireOptionalNativeModule: () => undefined }))
import { createNativeRtcSender, nativeRtcFactory } from '../src/services/native-rtc-binary'
it('forwards ciphertext bytes to the existing peer/channel without base64 in JS', () => {
  const send = vi.fn()
  const sender = createNativeRtcSender({ isAvailable: () => true, send })!
  const data = new Uint8Array([0, 1, 127, 128, 255]).buffer
  expect(sender({ _peerConnectionId: 3, _reactTag: 'channel-1' }, data)).toBe(true)
  expect(send).toHaveBeenCalledWith(3, 'channel-1', new Uint8Array(data))
})
it('retains the regular sender when the module or channel implementation is unsupported', () => {
  expect(createNativeRtcSender(undefined)).toBeUndefined()
  expect(createNativeRtcSender({ isAvailable: () => false, send: vi.fn() })).toBeUndefined()
  const send = vi.fn(), sender = createNativeRtcSender({ isAvailable: () => true, send })!
  for (const channel of [null, {}, { _peerConnectionId: -1, _reactTag: 'bad' }, { _peerConnectionId: 1, _reactTag: '' }]) {
    expect(sender(channel, new ArrayBuffer(2))).toBe(false)
  }
  expect(send).not.toHaveBeenCalled()
})
it('propagates send failures without retry or fallback', () => {
  const send = vi.fn(() => { throw new Error('closed channel') })
  const sender = createNativeRtcSender({ isAvailable: () => true, send })!
  expect(() => sender({ _peerConnectionId: 1, _reactTag: 'channel-1' }, new ArrayBuffer(1))).toThrow('closed channel')
  expect(send).toHaveBeenCalledTimes(1)
})

it('limits Android ICE candidates only on confirmed local dials, independently of binary acceleration', () => {
  const init = vi.fn()
  vi.stubGlobal('RTCPeerConnection', class { constructor(config: unknown) { init(config) } })
  try {
    const config = { iceServers: [{ urls: 'stun:example.org' }], iceTransportPolicy: 'all' as const }
    nativeRtcFactory(true)!.create(config)
    expect(init).toHaveBeenCalledWith({ ...config, candidateNetworkPolicy: 'low_cost' })
    expect(nativeRtcFactory(false)).toBeUndefined()
    platform.OS = 'ios'
    expect(nativeRtcFactory(true)).toBeUndefined()
  } finally {
    platform.OS = 'android'
    vi.unstubAllGlobals()
  }
})

it('opts in once per channel and only hands handles to the native receiver on that channel', () => {
  const takeBinary = vi.fn((_peer: number, _tag: string, _id: number) => new Uint8Array([1, 2]))
  const enableReceive = vi.fn((_peer: number, tag: string) => tag === 'active')
  const sender = createNativeRtcSender({ isAvailable: () => true, send: vi.fn(), enableReceive, takeBinary })!
  const channel = { _peerConnectionId: 4, _reactTag: 'active', _takeBinary: undefined as typeof takeBinary | undefined }
  const closed = { ...channel, _reactTag: 'closed' }
  for (const target of [channel, channel, closed]) expect(sender(target, new ArrayBuffer(1))).toBe(true)
  expect(enableReceive.mock.calls).toEqual([[4, 'active'], [4, 'closed']])
  expect(closed._takeBinary).toBeUndefined()
  expect(channel._takeBinary?.(4, 'active', 7)).toEqual(new Uint8Array([1, 2]))
  expect(takeBinary).toHaveBeenCalledWith(4, 'active', 7)
})
