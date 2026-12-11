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
  private fullScanCursor?: {
    dev: number
    ino: number
    size: number
    mtimeMs: number
    ctimeMs: number
    nextOffset: number
    stepIndex: number
    anchorOffset: number
    anchorBytes: Buffer
    prefixBytes: Buffer
  }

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
    this.fullScanCursor = undefined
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
    if (this.closed) return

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

  private async verifyCursorAnchor(handle: fs.FileHandle, anchorOffset: number, anchorBytes: Buffer): Promise<boolean> {
    if (anchorBytes.length === 0) return true
    const probe = Buffer.allocUnsafe(anchorBytes.length)
    const { bytesRead } = await handle.read(probe, 0, probe.length, anchorOffset)
    return bytesRead === anchorBytes.length && probe.equals(anchorBytes)
  }

  private async verifyPrefixAnchor(handle: fs.FileHandle, prefixBytes: Buffer): Promise<boolean> {
    if (prefixBytes.length === 0) return true
    const probe = Buffer.allocUnsafe(prefixBytes.length)
    const { bytesRead } = await handle.read(probe, 0, probe.length, 0)
    return bytesRead === prefixBytes.length && probe.equals(prefixBytes)
  }

  private async readPrefixAnchor(handle: fs.FileHandle): Promise<Buffer> {
    const prefixBytes = Buffer.allocUnsafe(64)
    const { bytesRead } = await handle.read(prefixBytes, 0, prefixBytes.length, 0)
    return bytesRead === prefixBytes.length ? prefixBytes : prefixBytes.subarray(0, bytesRead)
  }

  private async readCursorAnchor(handle: fs.FileHandle, nextOffset: number): Promise<{ anchorOffset: number; anchorBytes: Buffer }> {
    const len = Math.min(64, nextOffset)
    if (len <= 0) return { anchorOffset: 0, anchorBytes: Buffer.alloc(0) }
    const anchorOffset = nextOffset - len
    const anchorBytes = Buffer.allocUnsafe(len)
    const { bytesRead } = await handle.read(anchorBytes, 0, len, anchorOffset)
    return { anchorOffset, anchorBytes: bytesRead === len ? anchorBytes : anchorBytes.subarray(0, bytesRead) }
  }

  private async enrichFromFullTranscript(record: StepLogRecord): Promise<StepLogRecord> {
    let handle: fs.FileHandle | undefined
    try {
      handle = await fs.open(this.transcriptFullPath, 'r')
      const stat = await handle.stat()
      const cursor = this.fullScanCursor
      // Reuse the cursor across monotonic appends when inode matches and the trailing
      // 64-byte anchor at cursor.nextOffset is byte-identical (detects in-place rewrites).
      let start = 0
      if (cursor !== undefined
        && cursor.dev === stat.dev
        && cursor.ino === stat.ino
        && stat.size >= cursor.nextOffset
        && record.step_index > cursor.stepIndex) {
        const unchangedMeta = cursor.size === stat.size
          && cursor.mtimeMs === stat.mtimeMs
          && cursor.ctimeMs === stat.ctimeMs
        // Verify both ends of the scanned prefix: a rewrite can replace an earlier
        // prefix while preserving the 64 bytes immediately before the cursor.
        if (unchangedMeta
          || (await this.verifyCursorAnchor(handle, cursor.anchorOffset, cursor.anchorBytes)
            && await this.verifyPrefixAnchor(handle, cursor.prefixBytes))) {
          start = cursor.nextOffset
        }
      }
      let match = await this.scanFullTranscript(handle, record.step_index, start, stat.size)
      if (match.record === undefined && start > 0) {
        match = await this.scanFullTranscript(handle, record.step_index, 0, start)
      }
      if (match.record === undefined) return record
      // An earlier higher step can be the next match. Resume only after an ordered prefix.
      if (match.cursorSafe) {
        const anchor = await this.readCursorAnchor(handle, match.nextOffset)
        const prefix = await this.readPrefixAnchor(handle)
        this.fullScanCursor = {
          dev: stat.dev,
          ino: stat.ino,
          size: stat.size,
          mtimeMs: stat.mtimeMs,
          ctimeMs: stat.ctimeMs,
          nextOffset: match.nextOffset,
          stepIndex: record.step_index,
          anchorOffset: anchor.anchorOffset,
          anchorBytes: anchor.anchorBytes,
          prefixBytes: prefix,
        }
      } else {
        this.fullScanCursor = undefined
      }
      return match.record
    } catch {
      // 容错降级
      return record
    } finally {
      await handle?.close().catch(() => undefined)
    }
  }

  private async scanFullTranscript(
    handle: fs.FileHandle,
    stepIndex: number,
    start: number,
    end: number,
  ): Promise<{ record?: StepLogRecord; nextOffset: number; cursorSafe: boolean }> {
    const buffer = Buffer.alloc(READ_CHUNK_BYTES)
    let position = start
    let roundBytes = 0
    let decoder = new StringDecoder('utf8')
    let parts: string[] = []
    let lineBytes = 0
    let skipLine = false
    let cursorSafe = true
    const stepIndexFieldRe = /^\{\s*"step_index"\s*:\s*(\d+)(?=\s*[,}])/
    const parseLine = (): StepLogRecord | undefined => {
      if (skipLine) return undefined
      const text = (parts.length === 1 ? parts[0]! + decoder.end() : parts.join('') + decoder.end()).trim()
      if (!text) return undefined
      // Fast pre-check: avoid full JSON.parse on unrelated multi-MB transcript lines while preserving cursorSafe.
      // Only trust a leading top-level field with no later occurrence; nested or duplicate keys fall back to JSON.parse.
      // Escaped spellings can decode to the same key, so defer them to JSON.parse as well.
      const quick = stepIndexFieldRe.exec(text)
      if (text.indexOf('\\u') < 0 && quick !== null && text.indexOf('"step_index"', quick[0].length) < 0) {
        const parsedIdx = Number(quick[1])
        if (!Number.isSafeInteger(parsedIdx) || parsedIdx > stepIndex) cursorSafe = false
        if (parsedIdx !== stepIndex) return undefined
      }
      const full = JSON.parse(text) as StepLogRecord
      if (!Number.isSafeInteger(full.step_index) || full.step_index > stepIndex) cursorSafe = false
      return full.step_index === stepIndex ? full : undefined
    }
    while (!this.closed && position < end) {
      const length = Math.min(buffer.length, end - position)
      const { bytesRead } = await handle.read(buffer, 0, length, position)
      if (this.closed) return { nextOffset: position, cursorSafe: false }
      if (bytesRead === 0) break
      let startOfLine = 0
      while (startOfLine < bytesRead) {
        const newline = buffer.indexOf(0x0a, startOfLine)
        const lineEnd = newline < 0 || newline >= bytesRead ? bytesRead : newline
        const segment = buffer.subarray(startOfLine, lineEnd)
        if (!skipLine) {
          lineBytes += segment.length
          if (lineBytes > MAX_WATCHER_LINE_BYTES) {
            skipLine = true
            parts = []
            cursorSafe = false
          } else {
            parts.push(decoder.write(segment))
          }
        }
        if (lineEnd === bytesRead) break
        const match = parseLine()
        if (match !== undefined) return { record: match, nextOffset: position + lineEnd + 1, cursorSafe }
        decoder = new StringDecoder('utf8')
        parts = []
        lineBytes = 0
        skipLine = false
        startOfLine = lineEnd + 1
      }
      position += bytesRead
      roundBytes += bytesRead
      if (roundBytes >= READ_ROUND_BYTES) {
        roundBytes = 0
        await new Promise<void>(resolve => setImmediate(resolve))
      }
    }
    if (!this.closed) return { record: parseLine(), nextOffset: position, cursorSafe }
    return { nextOffset: position, cursorSafe: false }
  }
}
