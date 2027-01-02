import { Buffer } from 'node:buffer'
import type { AcpAuthDiagnostic, AcpAuthMethod } from '@ds-harness-remote/protocol'
import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { attachSessionUpstreamFailure } from '../../session-upstream-failure.js'
import { detectUpstreamAuthFailure } from './auth-diagnostics.js'
import type { AcpAdapterBackend, CursorAcpInbound } from './cursor-process.js'

const MAX_ACP_LINE_BYTES = 288 * 1024 * 1024
const MAX_STDERR_CAPTURE_BYTES = 4 * 1024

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
  private stdoutBuffer: Buffer<ArrayBufferLike> = Buffer.alloc(0)
  private stderrByteCount = 0
  readonly pending = new Map<string | number, PendingRequest>()

  constructor(private readonly options: StdioJsonRpcOptions) {}

  get stderrBytes(): number {
    return this.stderrByteCount
  }

  resetBuffer(): void {
    this.stdoutBuffer = Buffer.alloc(0)
  }

  attachProcess(child: ChildProcessWithoutNullStreams): void {
    this.resetBuffer()
    this.stderrByteCount = 0
    child.stdout.on('data', (chunk: Uint8Array) => {
      if (this.options.getProcess() === child) this.consumeStdout(Buffer.from(chunk))
    })
    child.stderr.on('data', (chunk: Uint8Array | string) => {
      if (this.options.getProcess() !== child) return
      this.stderrByteCount = Math.min(MAX_STDERR_CAPTURE_BYTES, this.stderrByteCount + Buffer.byteLength(chunk))
    })
    child.on('error', error => {
      if (this.options.getProcess() === child) {
        this.options.onProtocolFailure(this.options.errorCode('BINARY_UNAVAILABLE'), error)
      }
    })
  }

  respond(id: string | number, result: unknown): void {
    this.write({ jsonrpc: '2.0', id, result })
  }

  respondError(id: string | number, code: number, message: string): void {
    this.write({ jsonrpc: '2.0', id, error: { code, message } })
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
    this.stdoutBuffer = this.stdoutBuffer.length === 0 ? chunk : Buffer.concat([this.stdoutBuffer, chunk])
    if (this.stdoutBuffer.length > MAX_ACP_LINE_BYTES) {
      this.options.onProtocolFailure(
        this.options.errorCode('RESPONSE_TOO_LARGE'),
        new Error(`${this.options.getLabel()} ACP emitted an oversized JSONL message.`),
      )
      return
    }
    let newline = this.stdoutBuffer.indexOf(0x0a)
    while (newline >= 0) {
      if (this.options.getProcess() === undefined) return
      const line = this.stdoutBuffer.subarray(0, newline)
      this.stdoutBuffer = this.stdoutBuffer.subarray(newline + 1)
      if (line.length > 0) this.handleLine(line)
      newline = this.stdoutBuffer.indexOf(0x0a)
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
