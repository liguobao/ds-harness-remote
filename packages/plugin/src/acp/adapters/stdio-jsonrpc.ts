import { Buffer } from 'node:buffer'
import type { AcpAuthDiagnostic, AcpAuthMethod } from '@dsh-remote/protocol'
import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { attachSessionUpstreamFailure } from '../../session-upstream-failure.js'
import { detectUpstreamAuthFailure } from './auth-diagnostics.js'
import type { AcpAdapterBackend, CursorAcpInbound } from './cursor-process.js'

const MAX_ACP_LINE_BYTES = 288 * 1024 * 1024

interface PendingRequest {
  resolve: (value: unknown) => void
  reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout>
}

export interface StdioJsonRpcOptions {
  getBackend: () => AcpAdapterBackend
  getLabel: () => string
  createError: (code: string, message: string, options?: { cause?: unknown; authDiagnostic?: AcpAuthDiagnostic }) => Error
  errorCode: (suffix: string) => string
  getProcess: () => ChildProcessWithoutNullStreams | undefined
  getAuthMethods: () => AcpAuthMethod[] | undefined
  onAuthDiagnostic: (diagnostic: AcpAuthDiagnostic) => void
  onInbound: (inbound: CursorAcpInbound) => void
  onProtocolFailure: (code: string, cause: Error) => void
}

/**
 * Shared newline-delimited JSON-RPC framing over child stdio for ACP adapters
 * (`cursor-process.ts` and `opencode-process.ts`).
 */
export class AcpStdioJsonRpcChannel {
  private nextId = 1
  private stdoutChunks: Buffer<ArrayBufferLike>[] = []
  private stdoutBytes = 0
  readonly pending = new Map<string | number, PendingRequest>()

  constructor(private readonly options: StdioJsonRpcOptions) {}

  resetBuffer(): void {
    this.stdoutChunks = []
    this.stdoutBytes = 0
  }

  request(method: string, params: unknown, timeoutMs: number): Promise<unknown> {
    const id = this.nextId++
    const result = new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(this.options.createError(
          this.options.errorCode('REQUEST_TIMEOUT'),
          `${this.options.getLabel()} ACP request timed out.`,
        ))
      }, timeoutMs)
      timer.unref?.()
      this.pending.set(id, { resolve, reject, timer })
    })
    try {
      this.write({ jsonrpc: '2.0', id, method, params })
    } catch (error) {
      const pending = this.takePending(id)
      pending?.reject(error instanceof Error ? error : new Error(`${this.options.getLabel()} ACP write failed.`))
    }
    return result
  }

  write(message: unknown): void {
    const child = this.options.getProcess()
    if (child === undefined || child.stdin.destroyed || !child.stdin.writable) {
      throw this.options.createError(
        this.options.errorCode('UNAVAILABLE'),
        `${this.options.getLabel()} ACP is not available.`,
      )
    }
    child.stdin.write(`${JSON.stringify(message)}\n`)
  }

  consumeStdout(chunk: Buffer): void {
    if (chunk.length === 0) return
    let offset = 0
    while (offset < chunk.length) {
      if (this.options.getProcess() === undefined) return
      const newline = chunk.indexOf(0x0a, offset)
      if (newline < 0) {
        const tail = offset === 0 ? chunk : chunk.subarray(offset)
        this.stdoutBytes += tail.length
        if (this.stdoutBytes > MAX_ACP_LINE_BYTES) {
          this.resetBuffer()
          this.options.onProtocolFailure(
            this.options.errorCode('RESPONSE_TOO_LARGE'),
            new Error(`${this.options.getLabel()} ACP emitted an oversized JSONL message.`),
          )
          return
        }
        this.stdoutChunks.push(tail)
        return
      }
      const segment = chunk.subarray(offset, newline)
      const lineLength = this.stdoutBytes + segment.length
      if (lineLength > MAX_ACP_LINE_BYTES) {
        this.resetBuffer()
        this.options.onProtocolFailure(
          this.options.errorCode('RESPONSE_TOO_LARGE'),
          new Error(`${this.options.getLabel()} ACP emitted an oversized JSONL message.`),
        )
        return
      }
      let line: Buffer<ArrayBufferLike>
      if (this.stdoutChunks.length === 0) {
        line = segment
      } else {
        if (segment.length > 0) this.stdoutChunks.push(segment)
        line = Buffer.concat(this.stdoutChunks, lineLength)
        this.stdoutChunks = []
        this.stdoutBytes = 0
      }
      offset = newline + 1
      if (line.length > 0) this.handleLine(line)
    }
  }

  failPending(error: Error): void {
    for (const id of [...this.pending.keys()]) this.takePending(id)?.reject(error)
  }

  private handleLine(line: Buffer): void {
    let value: unknown
    try {
      value = JSON.parse(line.toString('utf8'))
    } catch {
      this.options.onProtocolFailure(
        this.options.errorCode('INVALID_RESPONSE'),
        new Error(`${this.options.getLabel()} ACP emitted invalid JSON.`),
      )
      return
    }
    if (!isRecord(value)) {
      this.options.onProtocolFailure(
        this.options.errorCode('INVALID_RESPONSE'),
        new Error(`${this.options.getLabel()} ACP emitted an invalid message.`),
      )
      return
    }
    if ((typeof value.id === 'number' || typeof value.id === 'string') && ('result' in value || 'error' in value)) {
      const pending = this.takePending(value.id)
      if (pending === undefined) return
      if ('error' in value && value.error !== undefined) {
        const authDiagnostic = detectUpstreamAuthFailure(this.options.getBackend(), value.error, this.options.getAuthMethods())
        if (authDiagnostic) this.options.onAuthDiagnostic(authDiagnostic)
        const error = this.options.createError(
          this.options.errorCode('UPSTREAM_ERROR'),
          authDiagnostic?.guidance ?? safeUpstreamError(value.error, this.options.getLabel()),
          authDiagnostic ? { authDiagnostic } : undefined,
        )
        attachSessionUpstreamFailure(error, value.error)
        pending.reject(error)
      } else {
        pending.resolve(value.result)
      }
      return
    }
    if (typeof value.method !== 'string' || value.method.length === 0 || value.method.length > 160) return
    const params = value.params ?? {}
    // session/update is always a live notification; never treat it as an approval request.
    const inbound: CursorAcpInbound = value.method !== 'session/update'
      && (typeof value.id === 'string' || typeof value.id === 'number')
      ? { kind: 'request', id: value.id, method: value.method, params }
      : { kind: 'notification', method: value.method, params }
    this.options.onInbound(inbound)
  }

  private takePending(id: string | number): PendingRequest | undefined {
    const pending = this.pending.get(id)
    if (pending === undefined) return undefined
    this.pending.delete(id)
    clearTimeout(pending.timer)
    return pending
  }
}

function safeUpstreamError(value: unknown, label: string): string {
  if (!isRecord(value) || typeof value.message !== 'string') return `${label} ACP rejected the request.`
  const message = value.message.toLowerCase()
  if (message.includes('auth') || message.includes('login') || message.includes('api key')) {
    return `${label} ACP authentication failed.`
  }
  if (message.includes('not initialized')) return `${label} ACP is not initialized.`
  return `${label} ACP rejected the request.`
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
