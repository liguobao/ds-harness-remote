import type {
  AdmissionAttemptMethod,
  AdmissionPasswordChoice,
  RemoteAdmissionHandler,
} from '@ds-harness-remote/client-core'
import { strings } from '../locales/i18n'
import type { AdmissionPrompt } from '../types'

/** Host approval waits up to 60s; keep the encrypted admission RPC alive long enough to receive its verdict. */
export const ADMISSION_TIMEOUT_MS = 65_000
const APPROVAL_PENDING_DELAY_MS = 350

export interface AdmissionControllerOptions {
  /** The owning connection generation; stale attempts never publish UI state. */
  isCurrent: () => boolean
  onChange: (prompt: AdmissionPrompt | undefined) => void
  /** Approval-only policies have no handler callback, so infer the pending prompt after this quiet period. */
  approvalPendingDelayMs?: number
}

export interface AdmissionController {
  readonly handler: RemoteAdmissionHandler
  readonly started: boolean
  readonly completed: boolean
  readonly cancelled: boolean
  /** Called after Noise authentication, before the core's describe RPC. */
  begin(): void
  selectMethod(method: AdmissionAttemptMethod): boolean
  submitPassword(password: string, remember: boolean): boolean
  cancel(): void
  complete(): void
  dispose(): void
}

interface PendingInput {
  kind: 'choose' | 'password'
  finish: (value: unknown) => void
}

export function createAdmissionController(options: AdmissionControllerOptions): AdmissionController {
  let pending: PendingInput | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let disposed = false
  let cancelled = false
  let started = false
  let completed = false
  const pendingDelay = options.approvalPendingDelayMs ?? APPROVAL_PENDING_DELAY_MS

  const emit = (prompt: AdmissionPrompt | undefined) => {
    if (!disposed && options.isCurrent()) options.onChange(prompt)
  }
  const clearTimer = () => {
    if (timer !== undefined) clearTimeout(timer)
    timer = undefined
  }
  const settle = (value: unknown) => {
    const current = pending
    if (current !== undefined) current.finish(value)
  }
  const accepts = (signal: AbortSignal) => {
    if (disposed || cancelled || completed || signal.aborted || !options.isCurrent()) return false
    started = true
    clearTimer()
    return true
  }
  const waitForInput = <T,>(kind: PendingInput['kind'], signal: AbortSignal, prompt: AdmissionPrompt): Promise<T | undefined> => {
    return new Promise<T | undefined>(resolve => {
      if (pending !== undefined) {
        // A well-behaved core never asks twice in one attempt; release any stale waiter.
        settle(undefined)
      }
      let entry: PendingInput
      const finish = (value: unknown) => {
        if (pending !== entry) return
        pending = undefined
        signal.removeEventListener('abort', onAbort)
        resolve(value as T | undefined)
      }
      const onAbort = () => {
        if (pending !== entry) return
        pending = undefined
        resolve(undefined)
      }
      entry = { kind, finish }
      pending = entry
      signal.addEventListener('abort', onAbort, { once: true })
      emit(prompt)
    })
  }

  const handler: RemoteAdmissionHandler = {
    choose: context => {
      if (!accepts(context.signal)) return undefined
      return waitForInput<AdmissionAttemptMethod>('choose', context.signal, {
        phase: 'choose', tokenRejected: context.tokenRejected,
      })
    },
    password: context => {
      if (!accepts(context.signal)) return undefined
      return waitForInput<AdmissionPasswordChoice>('password', context.signal, {
        phase: 'password', tokenRejected: context.tokenRejected, canRemember: context.canRemember,
      })
    },
  }

  return {
    handler,
    get started() { return started },
    get completed() { return completed },
    get cancelled() { return cancelled },
    begin() {
      if (disposed || cancelled || completed || started) return
      started = true
      emit({ phase: 'checking' })
      if (pendingDelay <= 0) {
        emit({ phase: 'approval-pending' })
        return
      }
      timer = setTimeout(() => {
        timer = undefined
        if (disposed || cancelled || completed || pending !== undefined) return
        emit({ phase: 'approval-pending' })
      }, pendingDelay)
    },
    selectMethod(method) {
      if (disposed || cancelled || pending?.kind !== 'choose') return false
      if (method === 'approval') emit({ phase: 'approval-pending' })
      pending.finish(method)
      return true
    },
    submitPassword(password, remember) {
      if (disposed || cancelled || pending?.kind !== 'password') return false
      emit({ phase: 'verifying-password' })
      pending.finish({ password, remember })
      return true
    },
    cancel() {
      if (disposed || cancelled) return
      cancelled = true
      clearTimer()
      settle(undefined)
      emit(undefined)
    },
    complete() {
      if (disposed || cancelled || completed) return
      completed = true
      clearTimer()
      settle(undefined)
      emit(undefined)
    },
    dispose() {
      if (disposed) return
      disposed = true
      clearTimer()
      settle(undefined)
    },
  }
}

export function admissionFailureMessage(code: string | undefined): string {
  if (code === 'ADMISSION_REJECTED') return strings.admission.rejected
  if (code === 'ADMISSION_REQUIRED') return strings.admission.required
  if (code === 'ADMISSION_PENDING') return strings.admission.pending
  return strings.admission.failed
}
