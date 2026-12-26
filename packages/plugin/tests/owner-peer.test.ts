import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it, vi } from 'vitest'
import {
  createOwnerPeerFactory,
  ownerPeerConstructor,
  type OwnerPeerLike,
  type OwnerPeerServiceLike,
} from '../src/owner-peer.js'

function validPeer(overrides: Partial<OwnerPeerLike> = {}): OwnerPeerLike {
  return {
    id: 'peer-1',
    principal: { kind: 'owner' },
    interactions: 'answer',
    signal: new AbortController().signal,
    dispose: vi.fn(),
    ...overrides,
  }
}

describe('owner Peer resolution', () => {
  it('creates separate official owner Peers for interactive calls and read-only observers', () => {
    const owner = {}
    const Peer = vi.fn(function (this: Record<string, unknown>, _ctx: unknown, options: { principal: unknown; interactions?: string }) {
      this.principal = options.principal
      this.interactions = options.interactions ?? 'answer'
      this.signal = new AbortController().signal
      this.dispose = vi.fn()
    })
    const ctor = ownerPeerConstructor({ Peer })
    const factory = createOwnerPeerFactory(owner, ctor, undefined)
    const interactive = factory()
    const observer = factory({ interactions: 'none' })
    expect(Peer.mock.calls).toEqual([
      [owner, { principal: { kind: 'owner' }, interactions: 'answer' }],
      [owner, { principal: { kind: 'owner' }, interactions: 'none' }],
    ])
    expect(Peer.mock.calls[0]![0]).toBe(owner)
    expect(Peer.mock.calls[1]![0]).toBe(owner)
    expect(interactive).toBe(Peer.mock.instances[0])
    expect(observer).toBe(Peer.mock.instances[1])
    expect(interactive?.interactions).toBe('answer')
    expect(observer?.interactions).toBe('none')
  })

  it('accepts the legacy OperatorPeer export when Peer is absent', () => {
    const OperatorPeer = vi.fn(function (this: Record<string, unknown>) {
      this.principal = { kind: 'owner' }
      this.interactions = 'answer'
      this.signal = new AbortController().signal
      this.dispose = vi.fn()
    })
    expect(ownerPeerConstructor({ OperatorPeer })).toBe(OperatorPeer)
    expect(ownerPeerConstructor({ Peer: 'not-a-function' })).toBeUndefined()
    expect(ownerPeerConstructor({})).toBeUndefined()
  })

  it('falls back to the Connection Host service when the Peer export is missing or throws', () => {
    const servicePeer = validPeer()
    const createPeer = vi.fn(() => servicePeer)
    const connection: OwnerPeerServiceLike = { createPeer }
    const missingExport = createOwnerPeerFactory({}, undefined, connection)
    expect(missingExport()).toBe(servicePeer)
    expect(createPeer).toHaveBeenCalledWith({ principal: { kind: 'owner' }, interactions: 'answer' })

    const throwing = vi.fn(function () { throw new TypeError('unsupported Peer constructor') })
    const throwingFactory = createOwnerPeerFactory({}, ownerPeerConstructor({ Peer: throwing }), connection)
    expect(throwingFactory()).toBe(servicePeer)
    expect(throwing).toHaveBeenCalledTimes(1)
    expect(createPeer).toHaveBeenCalledTimes(2)
  })

  it('rejects incomplete candidates, disposes them, and falls through', async () => {
    const abortedController = new AbortController()
    abortedController.abort(new Error('already aborted'))
    const ctorDispose = vi.fn(() => Promise.reject(new Error('dispose rejected')))
    const svcDispose = vi.fn()

    const IncompletePeer = vi.fn(function (this: Record<string, unknown>) {
      this.principal = { kind: 'owner' }
      this.interactions = 'answer'
      this.dispose = ctorDispose
    })

    const badCandidates: OwnerPeerLike[] = [
      { principal: { kind: 'owner' }, interactions: 'answer', dispose: svcDispose },
      validPeer({ signal: abortedController.signal, dispose: svcDispose }),
      validPeer({ principal: { kind: 'guest' }, dispose: svcDispose }),
      validPeer({ interactions: 'none', dispose: svcDispose }),
    ]

    for (const candidate of badCandidates) {
      ctorDispose.mockClear()
      svcDispose.mockClear()
      const factory = createOwnerPeerFactory(
        {},
        ownerPeerConstructor({ Peer: IncompletePeer }),
        { createPeer: () => candidate },
      )
      const fallback = factory()
      expect(ctorDispose).toHaveBeenCalledTimes(1)
      expect(svcDispose).toHaveBeenCalledTimes(1)
      expect(fallback).toBeDefined()
      expect(fallback).not.toBe(candidate)
      expect(fallback?.signal?.aborted).toBe(false)
      expect(fallback?.principal).toEqual({ kind: 'owner' })
      expect(fallback?.interactions).toBe('answer')
    }
    // Flush microtask queue to ensure rejected dispose promise caused no unhandled rejection.
    await Promise.resolve()
  })

  it('resolves the Connection Host service lazily when passed a getter', () => {
    let connection: OwnerPeerServiceLike | undefined
    const factory = createOwnerPeerFactory({}, undefined, () => connection)
    const standIn = factory()
    expect(standIn).toBeDefined()
    expect(standIn?.principal).toEqual({ kind: 'owner' })
    expect(standIn?.signal?.aborted).toBe(false)

    const servicePeer = validPeer({ id: 'from-service' })
    connection = { createPeer: vi.fn(() => servicePeer) }
    expect(factory()).toBe(servicePeer)
  })

  it('mints isolated stand-in owner Peers bound to the plugin effect when official Peer creation is unavailable', async () => {
    const failing: OwnerPeerServiceLike = { createPeer: () => { throw new Error('connection closed') } }
    const noMechanismFactory = createOwnerPeerFactory({}, undefined, undefined)
    const failingFactory = createOwnerPeerFactory({}, undefined, failing)

    const peerA = noMechanismFactory()
    const peerB = failingFactory()
    const readOnly = noMechanismFactory({ interactions: 'none' })

    expect(peerA).toBeDefined()
    expect(peerB).toBeDefined()
    expect(readOnly).toBeDefined()
    expect(peerA).not.toBe(peerB)
    expect(peerA?.id).toEqual(expect.any(String))
    expect(peerB?.id).toEqual(expect.any(String))
    expect(peerA?.id).not.toBe(peerB?.id)
    expect(peerA?.signal).toBeInstanceOf(AbortSignal)
    expect(peerB?.signal).toBeInstanceOf(AbortSignal)
    expect(peerA?.signal).not.toBe(peerB?.signal)
    expect(peerA?.signal?.aborted).toBe(false)
    expect(peerB?.signal?.aborted).toBe(false)
    expect(peerA?.principal).toEqual({ kind: 'owner' })
    expect(peerA?.interactions).toBe('answer')
    expect(readOnly?.principal).toEqual({ kind: 'owner' })
    expect(readOnly?.interactions).toBe('none')
    expect(readOnly?.signal?.aborted).toBe(false)
    expect((globalThis as Record<string, unknown>).__dshRemoteStandInPeer).toBeUndefined()

    const firstDispose = peerA?.dispose?.()
    expect(peerA?.signal?.aborted).toBe(true)
    expect(peerB?.signal?.aborted).toBe(false)
    expect(peerA?.dispose?.()).toBe(firstDispose)
    await firstDispose

    const root = new Context()
    let pluginCtx!: Context
    await root.plugin(c => { pluginCtx = c }).await()
    try {
      const boundFactory = createOwnerPeerFactory(pluginCtx, undefined, undefined)
      const p1 = boundFactory()!
      const p2 = boundFactory()!
      expect(p1).toBeDefined()
      expect(p2).toBeDefined()
      expect(pluginCtx.fiber.getEffects().length).toBe(2)

      await p1.dispose?.()
      expect(p1.signal?.aborted).toBe(true)
      expect(p2.signal?.aborted).toBe(false)
      expect(pluginCtx.fiber.getEffects().length).toBe(1)

      await pluginCtx.fiber.dispose()
      expect(p2.signal?.aborted).toBe(true)
      expect(boundFactory()).toBeUndefined()
    } finally {
      await root.fiber.dispose()
    }
  })
})
