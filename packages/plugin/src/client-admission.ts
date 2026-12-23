import { randomUUID } from 'node:crypto'
import type {
  AdmissionAttemptMethod,
  AdmissionChoiceContext,
  AdmissionPasswordChoice,
  AdmissionPasswordContext,
  RemoteAdmissionHandler,
} from '@ds-harness-remote/client-core'
import { ClientModeError } from './client-runtime-contract.js'
import type { RemoteAdmissionRequestView, RemoteAdmissionStage } from './admission-ui-contract.js'

type AdmissionAction = 'password' | 'approval' | 'cancel'

interface AdmissionResponse {
  requestId: string
  action: AdmissionAction
  password?: string
  remember?: boolean
}

interface Deferred<T> {
  promise: Promise<T>
  resolve(value: T): void
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(settle => { resolve = settle })
  return { promise, resolve }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseResponse(payload: unknown): AdmissionResponse {
  if (!isRecord(payload) || typeof payload.requestId !== 'string' || payload.requestId.length === 0
    || payload.requestId.length > 256) throw invalidResponse()
  if (payload.action === 'cancel' || payload.action === 'approval') {
    if ('password' in payload || 'remember' in payload) throw invalidResponse()
    return { requestId: payload.requestId, action: payload.action }
  }
  if (payload.action !== 'password' || typeof payload.password !== 'string'
    || payload.password.length === 0 || Buffer.byteLength(payload.password, 'utf8') > 1024
    || typeof payload.remember !== 'boolean') throw invalidResponse()
  return { requestId: payload.requestId, action: 'password', password: payload.password, remember: payload.remember }
}

function invalidResponse(): ClientModeError {
  return new ClientModeError('INVALID_MESSAGE', 'The connection admission response is invalid.')
}

interface PendingChallenge {
  readonly requestId: string
  readonly session: DesktopAdmissionSession
  readonly targetDeviceId: string
  readonly hostName: string
  stage: RemoteAdmissionStage
  password: boolean
  approval: boolean
  tokenRejected: boolean
  canRemember: boolean
  choice?: Deferred<AdmissionAttemptMethod | undefined>
  passwordChoice?: Deferred<AdmissionPasswordChoice | undefined>
  submittedPassword?: AdmissionPasswordChoice
  readonly abortListeners: Array<() => void>
}

/** One transport's handler/session; callbacks stay unique even for concurrent dials. */
export interface ClientAdmissionSession {
  readonly handler: RemoteAdmissionHandler
  /** Called only after the encrypted approval RPC is actually sent. */
  approvalRequested(): void
  /** Remove any prompt when this dial succeeds, fails, times out or is aborted. */
  dispose(): void
}

export interface DesktopAdmissionTarget {
  readonly deviceId: string
  readonly name: string
}

/**
 * Host-side bridge between the platform-neutral admission handler and the
 * loopback desktop UI. It keeps only live attempt state: submitted passwords
 * are held in memory until the core consumes them and are never added to the
 * public view or written anywhere. Remember tokens are owned by the shared
 * state machine and the separate credential-backed token store.
 */
export class DesktopAdmissionBroker {
  private readonly challenges: PendingChallenge[] = []
  private serial = 0

  begin(target: DesktopAdmissionTarget, cancel: () => void, options: { canRemember?: boolean } = {}): DesktopAdmissionSession {
    const requestId = `admission-${++this.serial}-${randomUUID()}`
    return new DesktopAdmissionSession(this, requestId, target, cancel, options.canRemember === true)
  }

  /** The oldest unanswered request is the one the local UI presents. */
  view(): RemoteAdmissionRequestView | undefined {
    const challenge = this.challenges[0]
    if (challenge === undefined) return undefined
    return {
      requestId: challenge.requestId,
      targetDeviceId: challenge.targetDeviceId,
      hostName: challenge.hostName,
      stage: challenge.stage,
      password: challenge.password,
      approval: challenge.approval,
      tokenRejected: challenge.tokenRejected,
      canRemember: challenge.canRemember,
    }
  }

  /** @internal */
  enqueue(challenge: PendingChallenge): void { this.challenges.push(challenge) }

  /** @internal */
  remove(challenge: PendingChallenge): void {
    const index = this.challenges.indexOf(challenge)
    if (index >= 0) this.challenges.splice(index, 1)
  }

  /** Answer only the live loopback prompt; payload validation never echoes secrets. */
  respond(payload: unknown): RemoteAdmissionRequestView | undefined {
    const response = parseResponse(payload)
    const challenge = this.challenges.find(item => item.requestId === response.requestId)
    if (challenge === undefined) throw new ClientModeError('INVALID_MESSAGE', 'The connection admission request is no longer pending.')
    challenge.session.answer(response)
    return this.view()
  }

  /** Drop all prompts when the owning runtime closes. */
  close(): void {
    for (const challenge of [...this.challenges]) challenge.session.dispose(true)
  }
}

/** @internal Implementation detail shared with DesktopAdmissionBroker. */
export class DesktopAdmissionSession implements ClientAdmissionSession {
  readonly handler: RemoteAdmissionHandler
  private challenge?: PendingChallenge
  private disposed = false

  constructor(
    private readonly broker: DesktopAdmissionBroker,
    private readonly requestId: string,
    private readonly target: DesktopAdmissionTarget,
    private readonly cancel: () => void,
    private readonly defaultCanRemember: boolean,
  ) {
    this.handler = {
      choose: context => this.choose(context),
      password: context => this.password(context),
    }
  }

  approvalRequested(): void {
    if (this.disposed || this.challenge !== undefined) return
    const challenge = this.ensure('waiting-approval')
    challenge.password = false
    challenge.approval = true
  }

  dispose(cancelWaiting = false): void {
    if (this.disposed) return
    this.disposed = true
    const challenge = this.challenge
    if (challenge === undefined) return
    this.challenge = undefined
    this.detach(challenge)
    challenge.choice?.resolve(undefined)
    challenge.passwordChoice?.resolve(undefined)
    challenge.submittedPassword = undefined
    this.broker.remove(challenge)
    if (cancelWaiting && (challenge.stage === 'waiting-approval' || challenge.stage === 'submitting')) {
      try { this.cancel() } catch { /* the dial is already being disposed */ }
    }
  }

  /** @internal */
  answer(response: AdmissionResponse): void {
    const challenge = this.challenge
    if (this.disposed || challenge === undefined) throw invalidResponse()
    if (response.action === 'cancel') {
      const waiting = challenge.stage === 'waiting-approval'
      this.finish(challenge)
      if (waiting) {
        try { this.cancel() } catch { /* the cancelled attempt owns its own cleanup */ }
      }
      return
    }
    if (response.action === 'approval') {
      if (challenge.stage !== 'choose' || !challenge.approval || challenge.choice === undefined) throw invalidResponse()
      challenge.stage = 'waiting-approval'
      const choice = challenge.choice
      challenge.choice = undefined
      choice.resolve('approval')
      return
    }
    if (response.password === undefined || response.remember === undefined) throw invalidResponse()
    const submitted = { password: response.password, remember: response.remember }
    if (challenge.stage === 'choose') {
      if (!challenge.password || challenge.choice === undefined) throw invalidResponse()
      challenge.submittedPassword = submitted
      challenge.stage = 'submitting'
      const choice = challenge.choice
      challenge.choice = undefined
      choice.resolve('password')
      return
    }
    if (challenge.stage === 'password' && challenge.passwordChoice !== undefined) {
      challenge.stage = 'submitting'
      const passwordChoice = challenge.passwordChoice
      challenge.passwordChoice = undefined
      passwordChoice.resolve(submitted)
      return
    }
    throw invalidResponse()
  }

  private choose(context: AdmissionChoiceContext): Promise<AdmissionAttemptMethod | undefined> {
    if (this.disposed) return Promise.reject(new ClientModeError('ADMISSION_FAILED', 'The connection admission request is no longer active.'))
    const challenge = this.ensure('choose')
    challenge.password = context.password
    challenge.approval = context.approval
    challenge.tokenRejected = context.tokenRejected
    challenge.canRemember = this.defaultCanRemember
    const choice = deferred<AdmissionAttemptMethod | undefined>()
    challenge.choice = choice
    this.watchAbort(challenge, context.signal)
    return choice.promise
  }

  private password(context: AdmissionPasswordContext): Promise<AdmissionPasswordChoice | undefined> {
    if (this.disposed) return Promise.reject(new ClientModeError('ADMISSION_FAILED', 'The connection admission request is no longer active.'))
    const challenge = this.ensure('password')
    challenge.password = true
    challenge.tokenRejected = context.tokenRejected
    challenge.canRemember = context.canRemember
    const submitted = challenge.submittedPassword
    if (submitted !== undefined) {
      challenge.submittedPassword = undefined
      challenge.stage = 'submitting'
      return Promise.resolve(submitted)
    }
    challenge.stage = 'password'
    const passwordChoice = deferred<AdmissionPasswordChoice | undefined>()
    challenge.passwordChoice = passwordChoice
    this.watchAbort(challenge, context.signal)
    return passwordChoice.promise
  }

  private ensure(stage: RemoteAdmissionStage): PendingChallenge {
    if (this.challenge !== undefined) return this.challenge
    const challenge: PendingChallenge = {
      requestId: this.requestId,
      session: this,
      targetDeviceId: this.target.deviceId,
      hostName: this.target.name,
      stage,
      password: false,
      approval: false,
      tokenRejected: false,
      canRemember: this.defaultCanRemember,
      abortListeners: [],
    }
    this.challenge = challenge
    this.broker.enqueue(challenge)
    return challenge
  }

  private watchAbort(challenge: PendingChallenge, signal: AbortSignal): void {
    const onAbort = (): void => {
      if (this.challenge !== challenge) return
      // Abort may race the core's own withSignal wrapper. Clear the prompt and
      // resolve pending callbacks without synthesizing a Host rejection.
      this.finish(challenge)
    }
    if (signal.aborted) { onAbort(); return }
    signal.addEventListener('abort', onAbort, { once: true })
    challenge.abortListeners.push(() => signal.removeEventListener('abort', onAbort))
  }

  private detach(challenge: PendingChallenge): void {
    for (const remove of challenge.abortListeners.splice(0)) remove()
  }

  private finish(challenge: PendingChallenge): void {
    if (this.challenge !== challenge) return
    this.challenge = undefined
    this.detach(challenge)
    challenge.choice?.resolve(undefined)
    challenge.passwordChoice?.resolve(undefined)
    challenge.submittedPassword = undefined
    this.broker.remove(challenge)
  }
}
