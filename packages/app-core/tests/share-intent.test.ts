import { afterEach, expect, it, vi } from 'vitest'
import {
  beginInboundSharePick,
  consumePendingInboundShare,
  getInboundSharePickState,
  getPendingInboundShare,
  resetInboundShareForTests,
  setPendingInboundShare,
} from '../src/services/inbound-share'
import { cancelPendingInboundShare } from '../src/services/share-intent'

const native = vi.hoisted(() => ({
  releaseInboundShareFiles: vi.fn(async (_uris: string[]) => undefined),
  purgeInboundShareCache: vi.fn(async () => undefined),
}))
vi.mock('react-native', () => ({
  DeviceEventEmitter: {},
  NativeModules: { DshShareIntent: native },
  Platform: { OS: 'android' },
}))

afterEach(() => {
  resetInboundShareForTests()
  vi.clearAllMocks()
})

it('cancels only pending files and preserves files already committed to a composer', () => {
  const first = { uri: 'file:///cache/inbound-share/first.pdf' }
  const second = { uri: 'file:///cache/inbound-share/second.pdf' }
  const third = { uri: 'file:///cache/inbound-share/third.pdf' }
  setPendingInboundShare({ id: 'first', texts: [], items: [first] })
  const committed = consumePendingInboundShare()!
  setPendingInboundShare({ id: 'second', texts: [], items: [second] })
  setPendingInboundShare({ id: 'third', texts: [], items: [third] })
  beginInboundSharePick('pick-session')

  cancelPendingInboundShare()

  expect(native.releaseInboundShareFiles).toHaveBeenCalledTimes(1)
  expect(native.releaseInboundShareFiles).toHaveBeenCalledWith([second.uri, third.uri])
  expect(native.purgeInboundShareCache).not.toHaveBeenCalled()
  expect(committed.items).toEqual([first])
  expect(getPendingInboundShare()).toBeUndefined()
  expect(getInboundSharePickState().phase).toBe('idle')
  cancelPendingInboundShare()
  expect(native.releaseInboundShareFiles).toHaveBeenCalledTimes(1)
})

it('cancelling a text-only share does not delete any cached attachment', () => {
  setPendingInboundShare({ id: 'text', texts: ['shared text'], items: [] })
  beginInboundSharePick('pick-session')
  cancelPendingInboundShare()
  expect(getPendingInboundShare()).toBeUndefined()
  expect(native.releaseInboundShareFiles).not.toHaveBeenCalled()
  expect(native.purgeInboundShareCache).not.toHaveBeenCalled()
})
