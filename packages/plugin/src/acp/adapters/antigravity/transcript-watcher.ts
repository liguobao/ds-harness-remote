import { promises as fs } from 'node:fs'
import { join } from 'node:path'
import { EventEmitter } from 'node:events'
import { homedir } from 'node:os'
import { StringDecoder } from 'node:string_decoder'
import type { AntigravityEvents, StepLogRecord } from './types.js'

const READ_CHUNK_BYTES = 64 * 1024
// Yield after each round so a large append cannot hold the event loop.
const READ_ROUND_BYTES = 1024 * 1024
// Match TranscriptLoader's limit. Skip larger lines until the next newline.
const MAX_WATCHER_LINE_BYTES = 64 * 1024 * 1024

export class TranscriptWatcher extends EventEmitter {
  private offset = 0
  private lineParts: string[] = []
  private lineBytes = 0
  private skipLine = false
  private decoder = new StringDecoder('utf8')
  private readTail = Promise.resolve()
  private readQueued = false
  private pollTimer?: NodeJS.Timeout
  private closed = false
  private readonly transcriptPath: string
  private readonly transcriptFullPath: string

  constructor(
    readonly conversationId: string,
    readonly baseDir: string = join(homedir(), '.gemini/antigravity-cli/brain'),
  ) {
    super()
    const brainDir = join(this.baseDir, conversationId, '.system_generated/logs')
    this.transcriptPath = join(brainDir, 'transcript.jsonl')
    this.transcriptFullPath = join(brainDir, 'transcript_full.jsonl')
  }

  override on<U extends keyof AntigravityEvents>(event: U, listener: AntigravityEvents[U]): this {
    return super.on(event, listener)
  }

  override emit<U extends keyof AntigravityEvents>(event: U, ...args: Parameters<AntigravityEvents[U]>): boolean {
    return super.emit(event, ...args)
  }

  /**
   * 启动增量文件监听
   */
  start(intervalMs = 250): void {
    if (this.closed) return
    const poll = async () => {
      try {
        await this.flush()
      } catch {
        // 文件可能尚未创建或临时锁占用，静默重试
      }
      if (!this.closed) {
        this.pollTimer = setTimeout(() => { void poll() }, intervalMs)
        this.pollTimer.unref?.()
      }
    }
    void poll()
  }

  stop(): void {
    this.closed = true
    if (this.pollTimer !== undefined) {
      clearTimeout(this.pollTimer)
      this.pollTimer = undefined
    }
    this.resetDecoder()
  }

  /**
   * 重置读取偏移与解码器状态
   */
  reset(): void {
    this.offset = 0
    this.resetDecoder()
  }

  private resetDecoder(): void {
    this.lineParts = []
    this.lineBytes = 0
    this.skipLine = false
    this.decoder.end()
    this.decoder = new StringDecoder('utf8')
  }

  /**
   * 立即触发一次读取（同步/主动检查）
   */
  flush(): Promise<void> {
    if (this.closed) return Promise.resolve()
    // Polling and stdout can both request a read. Keep one reader and
    // coalesce arrivals during that read into a single follow-up.
    if (!this.readQueued) {
      this.readQueued = true
      this.readTail = this.readTail.catch(() => undefined).then(async () => {
        this.readQueued = false
        if (!this.closed) await this.readNewLines()
      })
    }
    return this.readTail
  }

  private async readNewLines(): Promise<void> {
    let stat
    try {
      stat = await fs.stat(this.transcriptPath)
    } catch {
      return
    }

    if (stat.size <= this.offset) return

    const handle = await fs.open(this.transcriptPath, 'r')
    try {
      const buffer = Buffer.alloc(READ_CHUNK_BYTES)
      let roundBytes = 0
      while (!this.closed && this.offset < stat.size) {
        const length = Math.min(buffer.length, stat.size - this.offset)
        const { bytesRead } = await handle.read(buffer, 0, length, this.offset)
        if (bytesRead === 0) return
        this.offset += bytesRead
        roundBytes += bytesRead
        await this.consumeText(this.decoder.write(buffer.subarray(0, bytesRead)))
        if (roundBytes >= READ_ROUND_BYTES) {
          roundBytes = 0
          await new Promise<void>(resolve => setImmediate(resolve))
        }
      }
    } finally {
      await handle.close()
    }
  }

  private appendLinePart(part: string): void {
    if (this.skipLine || part.length === 0) return
    this.lineBytes += Buffer.byteLength(part)
    if (this.lineBytes > MAX_WATCHER_LINE_BYTES) {
      this.lineParts = []
      this.lineBytes = 0
      this.skipLine = true
      return
    }
    this.lineParts.push(part)
  }

  private async consumeText(text: string): Promise<void> {
    let start = 0
    while (!this.closed) {
      const end = text.indexOf('\n', start)
      if (end < 0) {
        this.appendLinePart(text.slice(start))
        return
      }
      this.appendLinePart(text.slice(start, end))
      const line = this.skipLine ? '' : this.lineParts.join('').trim()
      this.lineParts = []
      this.lineBytes = 0
      this.skipLine = false
      if (line) await this.parseAndDispatch(line)
      start = end + 1
    }
  }

  private async parseAndDispatch(rawLine: string): Promise<void> {
    let record: StepLogRecord
    try {
      record = JSON.parse(rawLine) as StepLogRecord
    } catch {
      return
    }

    if (Array.isArray(record.truncated_fields) && record.truncated_fields.length > 0) {
      record = await this.enrichFromFullTranscript(record)
    }

    this.emit('step', record)

    if (record.type === 'PLANNER_RESPONSE') {
      if (record.thinking && record.thinking.trim() !== '') {
        this.emit('thinking', {
          stepIndex: record.step_index,
          thinking: record.thinking,
          createdAt: record.created_at,
        })
      }
      if (Array.isArray(record.tool_calls) && record.tool_calls.length > 0) {
        this.emit('toolCall', {
          stepIndex: record.step_index,
          toolCalls: record.tool_calls,
          createdAt: record.created_at,
        })
      }
      if (record.content && record.content.trim() !== '') {
        this.emit('message', {
          stepIndex: record.step_index,
          text: record.content,
          createdAt: record.created_at,
        })
      }
    } else if (record.type === 'USER_INPUT' && record.content) {
      this.emit('message', {
        stepIndex: record.step_index,
        text: record.content,
        createdAt: record.created_at,
      })
    }

    if (record.status === 'DONE' && record.type === 'PLANNER_RESPONSE') {
      this.emit('complete', this.conversationId)
    }
  }

  private async enrichFromFullTranscript(record: StepLogRecord): Promise<StepLogRecord> {
    try {
      const content = await fs.readFile(this.transcriptFullPath, 'utf-8')
      const lines = content.split('\n')
      for (const line of lines) {
        const trimmed = line.trim()
        if (!trimmed) continue
        const full = JSON.parse(trimmed) as StepLogRecord
        if (full.step_index === record.step_index) {
          return full
        }
      }
    } catch {
      // 容错降级
    }
    return record
  }
}
