import { randomUUID } from 'node:crypto'

/**
 * Owner Peer resolution for the Remote Host carrier.
 *
 * Harness 0.2.2 dereferences the calling Peer for every local Gateway stream
 * (`peer.signal`, `peer.principal`, `peer.interactions`) and rejects forwarded
 * event opens without a live Peer. The plugin therefore always attaches a valid
 * owner Peer to its local carrier, preferring the official `Peer` export, then
 * the Connection Host service, and finally an isolated per-call stand-in owner
 * Peer bound to the plugin effect when neither official mechanism yields one.
 */

/** Structural owner Peer used by the switch and per-connection bridges. */
export interface OwnerPeerLike {
  readonly id?: string
  readonly principal?: { readonly kind: string }
  readonly interactions?: 'answer' | 'none'
  readonly signal?: AbortSignal
  dispose?(): unknown
}

/** Official Connection Host face that can mint in-process owner Peers. */
export interface OwnerPeerServiceLike {
  createPeer?(options: { principal: { kind: 'owner' }; interactions?: 'answer' | 'none' }): OwnerPeerLike
}

/** Eager Connection Host service or lazy resolver evaluated per Peer creation. */
export type OwnerPeerServiceProvider =
  | OwnerPeerServiceLike
  | (() => OwnerPeerServiceLike | undefined)
  | undefined

/** One official `Peer` constructor, or a compatible predecessor export. */
export type OwnerPeerConstructor = new (ctx: unknown, options: {
  principal: { kind: 'owner' }
  interactions?: 'answer' | 'none'
}) => OwnerPeerLike

/**
 * Select the official `Peer` export of the installed Connection package.
 * @param connectionExports - module namespace of `@deepseek-ai/dsh-client-connection`.
 * @returns the constructor, or undefined when this build exposes neither name.
 */
export function ownerPeerConstructor(
  connectionExports: Record<string, unknown>,
): OwnerPeerConstructor | undefined {
  const candidate = typeof connectionExports.Peer === 'function'
    ? connectionExports.Peer
    : connectionExports.OperatorPeer
  return typeof candidate === 'function' ? candidate as OwnerPeerConstructor : undefined
}

/** Options passed when minting an owner Peer. */
export interface OwnerPeerOptions {
  interactions?: 'answer' | 'none'
}

/**
 * Create a factory that mints owner Peers for the calling plugin.
 *
 * Candidates from the official `Peer` constructor and Connection Host service
 * are validated against the `PeerScope` shape (`signal`, `principal`, and
 * `interactions`); incomplete candidates are disposed and discarded. When
 * neither mechanism yields a valid live Peer, an isolated stand-in owner Peer
 * bound to `ctx.effect` is minted for the call unless `ctx` is already disposed.
 * @param ctx - plugin Context that owns Peer-backed effects.
 * @param constructor - official Peer constructor when exported by this build.
 * @param connection - official Connection Host service or lazy getter.
 * @returns the owner Peer factory.
 */
export function createOwnerPeerFactory(
  ctx: unknown,
  constructor: OwnerPeerConstructor | undefined,
  connection: OwnerPeerServiceProvider,
): (options?: OwnerPeerOptions) => OwnerPeerLike | undefined {
  return (options) => {
    const interactions = options?.interactions ?? 'answer'
    if (constructor !== undefined) {
      try {
        const candidate = new constructor(ctx, { principal: { kind: 'owner' }, interactions })
        if (isValidOwnerPeer(candidate, interactions)) return candidate
        tryDisposePeer(candidate)
      } catch {
        // Fall through to the Connection Host service below.
      }
    }
    let resolvedConnection: OwnerPeerServiceLike | undefined
    try {
      resolvedConnection = typeof connection === 'function' ? connection() : connection
    } catch {
      resolvedConnection = undefined
    }
    const createPeer = resolvedConnection?.createPeer
    if (typeof createPeer === 'function') {
      try {
        const candidate = createPeer.call(resolvedConnection, { principal: { kind: 'owner' }, interactions })
        if (isValidOwnerPeer(candidate, interactions)) return candidate
        tryDisposePeer(candidate)
      } catch {
        // Fall through to an isolated stand-in owner Peer below.
      }
    }
    return createStandInOwnerPeer(ctx, interactions)
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isLiveAbortSignal(value: unknown): value is AbortSignal {
  return typeof value === 'object'
    && value !== null
    && typeof (value as { aborted?: unknown }).aborted === 'boolean'
    && typeof (value as { addEventListener?: unknown }).addEventListener === 'function'
    && (value as { aborted: boolean }).aborted === false
}

function isValidOwnerPeer(candidate: unknown, expectedInteractions: 'answer' | 'none'): candidate is OwnerPeerLike {
  if (!isRecord(candidate)) return false
  if (!isLiveAbortSignal(candidate.signal)) return false
  if (!isRecord(candidate.principal) || candidate.principal.kind !== 'owner') return false
  return candidate.interactions === expectedInteractions
}

function tryDisposePeer(candidate: unknown): void {
  if (!isRecord(candidate) || typeof candidate.dispose !== 'function') return
  try {
    const result = (candidate.dispose as () => unknown).call(candidate)
    if (result !== null && (typeof result === 'object' || typeof result === 'function') && typeof (result as PromiseLike<unknown>).then === 'function') {
      void Promise.resolve(result).catch(() => undefined)
    }
  } catch {
    // Ignore cleanup errors on rejected peer candidates.
  }
}

function isDisposedContext(ctx: unknown): boolean {
  if (!isRecord(ctx) || !isRecord(ctx.fiber)) return false
  const fiber = ctx.fiber
  return fiber.uid === null || fiber.disposed === true || fiber.state === 4 || fiber.state === 5
}

function createStandInOwnerPeer(ctx: unknown, interactions: 'answer' | 'none'): OwnerPeerLike | undefined {
  if (isDisposedContext(ctx)) return undefined
  const id = randomUUID()
  const lifetime = new AbortController()
  const abortLifetime = (): void => {
    if (!lifetime.signal.aborted) {
      lifetime.abort(new Error(`Peer ${id} was disposed`))
    }
  }
  let detach: (() => unknown) | undefined
  if (isRecord(ctx) && typeof ctx.effect === 'function') {
    try {
      const stop = (ctx.effect as (execute: () => () => void, label?: string) => unknown)(
        () => () => { abortLifetime() },
        'ds-harness-remote stand-in owner peer',
      )
      if (typeof stop === 'function') {
        detach = stop as () => unknown
      }
    } catch {
      return undefined
    }
  }
  let disposed: Promise<void> | undefined
  const dispose = (): Promise<void> => {
    if (disposed !== undefined) return disposed
    abortLifetime()
    const stop = detach
    detach = undefined
    disposed = (async () => {
      if (stop === undefined) return
      try {
        await stop()
      } catch {
        // Best-effort effect detachment when the parent fiber is already tearing down.
      }
    })()
    return disposed
  }
  return {
    id,
    principal: { kind: 'owner' },
    interactions,
    signal: lifetime.signal,
    dispose,
  }
}
