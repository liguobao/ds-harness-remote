import { RpcError } from '../safe-error.js'

interface ThreadState {
  draftOwner?: string
  uses: number
  active: boolean
  activityVersion: number
  pending: boolean
  releasing: boolean
  release?: Promise<void>
  closed?: () => void
}

export class CodexThreadLifecycle {
  private readonly threads = new Map<string, ThreadState>()

  constructor(
    private readonly retained: (threadId: string) => boolean,
    private readonly unsubscribe: (threadId: string) => Promise<unknown>,
    private readonly released: (threadId: string) => void,
    private readonly failed: (error: unknown) => void,
    private readonly closeTimeoutMs = 5_000,
  ) {}

  // Until the first turn, unsubscribing destroys the only copy of a new
  // Thread. Its creator can switch views without losing that Thread. This
  // affects unloading only, never the authority check on subsequent calls.
  retainDraft(threadId: string, connectionId: string): void {
    this.state(threadId).draftOwner = connectionId
  }

  isDraft(threadId: string): boolean {
    return this.threads.get(threadId)?.draftOwner !== undefined
  }

  endDraft(threadId: string, connectionId?: string): void {
    const state = this.threads.get(threadId)
    if (state !== undefined && (connectionId === undefined || state.draftOwner === connectionId)) {
      state.draftOwner = undefined
    }
  }

  async use<T>(threadId: string, action: () => Promise<T>): Promise<T> {
    const state = this.state(threadId)
    state.uses += 1
    try {
      await state.release
      if (this.threads.get(threadId) !== state) throw new RpcError('CODEX_UNAVAILABLE', 'The Codex App Server changed while handling the request.')
      return await action()
    } finally {
      state.uses -= 1
      await this.settle(threadId, state)
    }
  }

  active(threadId: string, active: boolean): void {
    const state = this.state(threadId)
    state.active = active
    state.activityVersion += 1
    if (!active) void this.settle(threadId, state)
  }

  starting(threadId: string): (accepted: boolean) => void {
    const state = this.state(threadId)
    const version = state.activityVersion
    return accepted => {
      if (accepted && this.threads.get(threadId) === state && state.activityVersion === version) {
        state.active = true
      }
    }
  }

  async retry(threadId: string): Promise<void> {
    const state = this.threads.get(threadId)
    if (state !== undefined) await this.settle(threadId, state)
  }

  async release(threadId: string): Promise<void> {
    const state = this.state(threadId)
    state.pending = true
    await this.settle(threadId, state)
  }

  isReleasing(threadId: string): boolean {
    return this.threads.get(threadId)?.releasing === true
  }

  isActive(threadId: string): boolean {
    return this.threads.get(threadId)?.active === true
  }

  closed(threadId: string): void {
    const state = this.threads.get(threadId)
    state?.closed?.()
    if (state !== undefined) {
      state.draftOwner = undefined
      state.active = false
      state.activityVersion += 1
      state.pending = false
      state.releasing = false
      state.release = undefined
      state.closed = undefined
      if (state.uses === 0) this.threads.delete(threadId)
    }
    this.released(threadId)
  }

  reset(): void {
    const states = [...this.threads.values()]
    this.threads.clear()
    for (const state of states) state.closed?.()
  }

  private state(threadId: string): ThreadState {
    let state = this.threads.get(threadId)
    if (state === undefined) {
      state = { uses: 0, active: false, activityVersion: 0, pending: false, releasing: false }
      this.threads.set(threadId, state)
    }
    return state
  }

  private async settle(threadId: string, state: ThreadState): Promise<void> {
    if (this.threads.get(threadId) !== state || state.release !== undefined) return
    if (state.uses > 0 || state.active || state.draftOwner !== undefined || this.retained(threadId)) return
    if (!state.pending) {
      this.threads.delete(threadId)
      return
    }
    state.releasing = true
    const release = this.unload(threadId, state).finally(() => {
      if (state.release === release) state.releasing = false
    })
    state.release = release
    await release.catch(error => this.failed(error))
  }

  private async unload(threadId: string, state: ThreadState): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined
    let onClosed!: () => void
    const closed = new Promise<void>((resolve, reject) => {
      onClosed = resolve
      state.closed = resolve
      timer = setTimeout(() => reject(new RpcError('CODEX_THREAD_CLOSING', 'The CodeX thread is still closing. Please retry shortly.')), this.closeTimeoutMs)
      timer.unref?.()
    })
    void closed.catch(() => undefined)
    try {
      const result = await this.unsubscribe(threadId)
      if (typeof result === 'object' && result !== null && 'status' in result && result.status === 'notLoaded') {
        if (this.threads.get(threadId) === state && state.closed === onClosed) this.closed(threadId)
      } else if (this.threads.get(threadId) === state && state.closed === onClosed) {
        await closed
      }
    } finally {
      clearTimeout(timer)
    }
  }
}
