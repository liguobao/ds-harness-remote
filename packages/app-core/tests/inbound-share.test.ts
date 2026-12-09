import { afterEach, describe, expect, it } from 'vitest'
import {
  advanceInboundSharePickToSession,
  appendSharedTextToDraft,
  beginInboundSharePick,
  clearPendingInboundShare,
  confirmInboundShareSession,
  confirmInboundShareSessionIfPicking,
  consumePendingInboundShare,
  getInboundSharePickState,
  getPendingInboundShare,
  isInboundImageItem,
  mergeInboundSharePayloads,
  normalizeInboundShare,
  reopenInboundShareSessionPick,
  resetInboundShareForTests,
  setPendingInboundShare,
  subscribeInboundShare,
} from '../src/services/inbound-share'

afterEach(() => {
  resetInboundShareForTests()
})

describe('inbound-share', () => {
  it('classifies image and file items', () => {
    expect(isInboundImageItem({ uri: 'file:///a.png', mimeType: 'image/png' })).toBe(true)
    expect(isInboundImageItem({ uri: 'file:///a.xlsx', name: 'sheet.xlsx' })).toBe(false)
    expect(isInboundImageItem({ uri: 'file:///rec.m4a', mimeType: 'audio/mp4' })).toBe(false)
    expect(isInboundImageItem({ uri: 'file:///list.m3u', mimeType: 'audio/x-mpegurl' })).toBe(false)
    const normalized = normalizeInboundShare({
      id: '1',
      texts: [' hello ', ''],
      items: [
        { uri: 'file:///a.jpg', mimeType: 'image/jpeg', name: 'a.jpg' },
        { uri: 'file:///b.docx', name: 'b.docx' },
        { uri: 'file:///rec.m4a', mimeType: 'audio/mp4', name: 'rec.m4a' },
        { uri: 'file:///list.m3u', mimeType: 'audio/x-mpegurl', name: 'list.m3u' },
        { uri: '   ' },
      ],
    })
    expect(normalized.texts).toEqual(['hello'])
    expect(normalized.images).toHaveLength(1)
    expect(normalized.files).toHaveLength(3)
    expect(normalized.files.map(file => file.name)).toEqual(['b.docx', 'rec.m4a', 'list.m3u'])
  })

  it('appends shared text to drafts without duplicating the trailing block', () => {
    expect(appendSharedTextToDraft('', ['one', 'two'])).toBe('one\n\ntwo')
    expect(appendSharedTextToDraft('draft', ['shared'])).toBe('draft\n\nshared')
    expect(appendSharedTextToDraft('draft\n\nshared', ['shared'])).toBe('draft\n\nshared')
  })

  it('buffers and consumes a pending share once', () => {
    const seen: Array<string | undefined> = []
    const stop = subscribeInboundShare(payload => seen.push(payload?.id))
    setPendingInboundShare({ id: 'share-a', texts: ['hi'], items: [] })
    expect(getPendingInboundShare()?.id).toBe('share-a')
    expect(consumePendingInboundShare()?.texts).toEqual(['hi'])
    expect(getPendingInboundShare()).toBeUndefined()
    expect(consumePendingInboundShare()).toBeUndefined()
    stop()
    expect(seen.filter(id => id === 'share-a').length).toBeGreaterThan(0)
  })

  it('merges a newer share onto an unread pending payload', () => {
    setPendingInboundShare({ id: 'a', texts: ['one'], items: [{ uri: 'file:///1.txt', name: '1.txt' }] })
    setPendingInboundShare({ id: 'b', texts: ['two'], items: [{ uri: 'file:///2.png', mimeType: 'image/png' }] })
    const pending = getPendingInboundShare()
    expect(pending?.id).toBe('b')
    expect(pending?.texts).toEqual(['one', 'two'])
    expect(pending?.items).toHaveLength(2)
    clearPendingInboundShare()
    expect(getPendingInboundShare()).toBeUndefined()
  })

  it('keeps the same id as a replace rather than duplicating', () => {
    const left = { id: 'same', texts: ['a'], items: [] }
    const right = { id: 'same', texts: ['b'], items: [{ uri: 'file:///x' }] }
    expect(mergeInboundSharePayloads(left, right)).toEqual(right)
  })

  it('routes share picks through device then session before apply', () => {
    setPendingInboundShare({ id: 'share-route', texts: ['hi'], items: [] })
    const devicePick = beginInboundSharePick('pick-device')
    expect(devicePick.phase).toBe('pick-device')
    expect(getInboundSharePickState().revision).toBe(devicePick.revision)
    const sessionPick = advanceInboundSharePickToSession()
    expect(sessionPick.phase).toBe('pick-session')
    expect(sessionPick.revision).toBeGreaterThan(devicePick.revision)
    confirmInboundShareSession('session-1', 'device-1')
    expect(getInboundSharePickState()).toMatchObject({
      phase: 'idle',
      applySessionId: 'session-1',
      applyDeviceId: 'device-1',
    })
    expect(consumePendingInboundShare()?.id).toBe('share-route')
    expect(getInboundSharePickState().applySessionId).toBeUndefined()
    expect(getPendingInboundShare()).toBeUndefined()
  })

  it('does not confirm a session apply without a pending share', () => {
    beginInboundSharePick('pick-session')
    confirmInboundShareSession('session-2')
    expect(getInboundSharePickState().phase).toBe('pick-session')
    expect(getInboundSharePickState().applySessionId).toBeUndefined()
    clearPendingInboundShare()
  })

  it('clears abandoned device or session picks so later navigation cannot inject them', () => {
    setPendingInboundShare({ id: 'device-share', texts: ['hi'], items: [] })
    beginInboundSharePick('pick-device')
    clearPendingInboundShare()
    expect(getPendingInboundShare()).toBeUndefined()
    expect(getInboundSharePickState().phase).toBe('idle')
    expect(getInboundSharePickState().applySessionId).toBeUndefined()

    setPendingInboundShare({ id: 'session-share', texts: ['again'], items: [] })
    beginInboundSharePick('pick-session')
    clearPendingInboundShare()
    expect(getPendingInboundShare()).toBeUndefined()
    expect(getInboundSharePickState().phase).toBe('idle')
    expect(getInboundSharePickState().applySessionId).toBeUndefined()
  })

  it('only confirms while the session picker is open', () => {
    setPendingInboundShare({ id: 'explicit', texts: ['hi'], items: [] })
    expect(confirmInboundShareSessionIfPicking('session-x', 'device-x')).toBe(false)
    beginInboundSharePick('pick-session')
    expect(confirmInboundShareSessionIfPicking('session-x', 'device-x')).toBe(true)
    expect(getInboundSharePickState()).toMatchObject({
      applySessionId: 'session-x',
      applyDeviceId: 'device-x',
      phase: 'idle',
    })
  })

  it('reopens session pick while keeping pending after leaving mid-apply', () => {
    setPendingInboundShare({ id: 'recover', texts: ['keep'], items: [] })
    beginInboundSharePick('pick-session')
    confirmInboundShareSession('session-1', 'device-1')
    reopenInboundShareSessionPick()
    expect(getPendingInboundShare()?.id).toBe('recover')
    expect(getInboundSharePickState().phase).toBe('pick-session')
    expect(getInboundSharePickState().applySessionId).toBeUndefined()
    expect(getInboundSharePickState().applyDeviceId).toBeUndefined()
  })
})
