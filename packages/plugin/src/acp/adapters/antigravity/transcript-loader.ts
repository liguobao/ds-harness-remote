import { agyReply } from './reply.js'
import { acpOutputImages } from '../../image-content.js'
import { AGY_IMAGE_ROOT, stripAgyImageReferences, agyImageReferences, readAgyImage } from './image-store.js'
import { Buffer } from 'node:buffer'
import { promises as fs } from 'node:fs'
import { MAX_AGENT_ACP_TRANSFER_BYTES } from '@ds-harness-remote/protocol'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { homedir } from 'node:os'
import { createRequire } from 'node:module'
import { RpcError } from '../../../safe-error.js'
import type { StepLogRecord } from './types.js'

// Load prefix-only Node builtins natively, including under older Vite runners.
const nodeRequire = createRequire(import.meta.url)

const FIRST_LINE_CHUNK_BYTES = 4096
const MAX_FIRST_LINE_BYTES = 256 * 1024
const REVERSE_CHUNK_BYTES = 64 * 1024
const MAX_TRANSCRIPT_LINE_BYTES = 64 * 1024 * 1024
const TRANSCRIPT_SEQ_SCALE = 4
const DEFAULT_TRANSCRIPT_PAGE_MESSAGES = 60
const MAX_TRANSCRIPT_PAGE_MESSAGES = 200

async function readFirstLine(handle: fs.FileHandle): Promise<string | undefined> {
  const chunks: Buffer[] = []
  let totalBytes = 0
  while (totalBytes <= MAX_FIRST_LINE_BYTES) {
    const chunk = Buffer.allocUnsafe(FIRST_LINE_CHUNK_BYTES)
    const { bytesRead } = await handle.read(chunk, 0, chunk.length, totalBytes)
    if (bytesRead === 0) break
    const slice = chunk.subarray(0, bytesRead)
    const newlineIndex = slice.indexOf(0x0a)
    if (newlineIndex !== -1) {
      const lineBytes = totalBytes + newlineIndex
      if (lineBytes > MAX_FIRST_LINE_BYTES) return undefined
      chunks.push(slice.subarray(0, newlineIndex))
      return Buffer.concat(chunks, lineBytes).toString('utf-8')
    }
    totalBytes += bytesRead
    if (totalBytes > MAX_FIRST_LINE_BYTES) return undefined
    chunks.push(slice)
  }
  return totalBytes > 0 ? Buffer.concat(chunks, totalBytes).toString('utf-8') : undefined
}

export interface HydratedSessionEvent {
  type: 'event'
  event: {
    type: string
    seq: number
    time: number
    data: unknown
    surfaceOp?: 'append'
  }
}

export interface LoadTranscriptPageOptions {
  beforeSeq?: number
  maxMessages?: number
  baseDir?: string
  maxPageBytes?: number
  signal?: AbortSignal
  readImage?: (conversationId: string, path: string) => Promise<Record<string, unknown> | undefined>
}

export interface TranscriptHistoryPage {
  events: HydratedSessionEvent[]
  hasMore: boolean
  oldestSeq?: number
}

export interface LoadTranscriptEventsOptions {
  maxBytes?: number
  signal?: AbortSignal
  readImage?: (conversationId: string, path: string) => Promise<Record<string, unknown> | undefined>
}

interface ParsedTranscriptLine {
  offset: number
  record: StepLogRecord
  visibleCount: number
}

export function cleanUserPrompt(raw?: string): string {
  if (!raw) return ''
  raw = stripAgyImageReferences(raw)
  const match = raw.match(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/)
  if (match && match[1]) {
    return match[1].trim()
  }
  return raw.trim()
}

async function readExact(handle: fs.FileHandle, buffer: Buffer, position: number, length: number): Promise<number> {
  let totalRead = 0
  while (totalRead < length) {
    const { bytesRead } = await handle.read(buffer, totalRead, length - totalRead, position + totalRead)
    if (bytesRead === 0) break
    totalRead += bytesRead
  }
  return totalRead
}

async function alignReverseScanEnd(
  handle: fs.FileHandle,
  fileSize: number,
  beforeSeq: number,
  maxLineBytes: number,
  signal?: AbortSignal,
): Promise<number> {
  const cursorByte = Math.min(Math.floor(beforeSeq / TRANSCRIPT_SEQ_SCALE), fileSize)
  if (cursorByte >= fileSize) return fileSize
  let atLineStart = cursorByte === 0
  if (!atLineStart) {
    const prevByte = Buffer.allocUnsafe(1)
    const read = await readExact(handle, prevByte, cursorByte - 1, 1)
    atLineStart = read === 1 && prevByte[0] === 0x0a
  }
  if (atLineStart && beforeSeq % TRANSCRIPT_SEQ_SCALE === 0) {
    return cursorByte
  }
  let pos = cursorByte
  let scannedBytes = 0
  while (pos < fileSize) {
    signal?.throwIfAborted()
    const chunkLen = Math.min(REVERSE_CHUNK_BYTES, fileSize - pos)
    const chunk = Buffer.allocUnsafe(chunkLen)
    const read = await readExact(handle, chunk, pos, chunkLen)
    if (read === 0) break
    const slice = chunk.subarray(0, read)
    const newlineIndex = slice.indexOf(0x0a)
    if (newlineIndex !== -1) {
      if (scannedBytes + newlineIndex > maxLineBytes) {
        throw new RpcError('ACP_HISTORY_TOO_LARGE', 'Antigravity history exceeds the transfer limit.')
      }
      return pos + newlineIndex + 1
    }
    scannedBytes += read
    if (scannedBytes > maxLineBytes) {
      throw new RpcError('ACP_HISTORY_TOO_LARGE', 'Antigravity history exceeds the transfer limit.')
    }
    pos += read
  }
  return fileSize
}

async function* readLinesReverse(
  handle: fs.FileHandle,
  endOffset: number,
  maxLineBytes: number,
  signal?: AbortSignal,
): AsyncGenerator<{ offset: number; text: string }> {
  let pos = endOffset
  let tailChunks: Buffer[] = []
  let tailBytes = 0
  while (pos > 0) {
    signal?.throwIfAborted()
    const readStart = Math.max(0, pos - REVERSE_CHUNK_BYTES)
    const chunkLen = pos - readStart
    const chunk = Buffer.allocUnsafe(chunkLen)
    const read = await readExact(handle, chunk, readStart, chunkLen)
    if (read === 0) break
    const slice = chunk.subarray(0, read)
    let lineEnd = slice.length
    while (lineEnd > 0) {
      const nl = slice.lastIndexOf(0x0a, lineEnd - 1)
      if (nl === -1) {
        const segment = slice.subarray(0, lineEnd)
        tailBytes += segment.length
        if (tailBytes > maxLineBytes) {
          throw new RpcError('ACP_HISTORY_TOO_LARGE', 'Antigravity history exceeds the transfer limit.')
        }
        if (segment.length > 0) tailChunks.push(Buffer.from(segment))
        break
      }
      const segment = slice.subarray(nl + 1, lineEnd)
      const lineBytes = segment.length + tailBytes
      if (lineBytes > maxLineBytes) {
        throw new RpcError('ACP_HISTORY_TOO_LARGE', 'Antigravity history exceeds the transfer limit.')
      }
      if (lineBytes > 0) {
        const text = tailChunks.length === 0
          ? segment.toString('utf-8')
          : Buffer.concat([segment, ...tailChunks.reverse()], lineBytes).toString('utf-8')
        yield { offset: readStart + nl + 1, text }
        tailChunks = []
        tailBytes = 0
      }
      lineEnd = nl
    }
    pos = readStart
  }
  if (tailBytes > 0) {
    const text = Buffer.concat(tailChunks.reverse(), tailBytes).toString('utf-8')
    yield { offset: 0, text }
  }
}

function parseTranscriptLine(offset: number, text: string): ParsedTranscriptLine | undefined {
  const trimmed = text.trim()
  if (!trimmed) return undefined
  let record: StepLogRecord
  try {
    record = JSON.parse(trimmed) as StepLogRecord
  } catch {
    return undefined
  }
  if (record.type === 'USER_INPUT') {
    return { offset, record, visibleCount: 1 }
  }
  if (record.type === 'PLANNER_RESPONSE') {
    const toolCount = Array.isArray(record.tool_calls) ? record.tool_calls.length : 0
    const reply = agyReply(record.content, record.images)
    record.content = reply.text
    record.images = reply.images
    const hasContent = reply.text.trim() !== '' || reply.images.length > 0
    const visibleCount = toolCount + (hasContent ? 1 : 0)
    if (visibleCount === 0) return undefined
    return { offset, record, visibleCount }
  }
  return undefined
}

async function hydrateTranscriptRecords(
  conversationId: string,
  sessionId: string,
  records: readonly ParsedTranscriptLine[],
  options: {
    beforeSeq?: number
    readImage: (conversationId: string, path: string) => Promise<Record<string, unknown> | undefined>
    signal?: AbortSignal
  },
): Promise<HydratedSessionEvent[]> {
  const events: HydratedSessionEvent[] = []
  let currentTurn = 0
  let turnOpen = false
  let step = 1
  let hasReply = false

  for (let index = 0; index < records.length; index += 1) {
    options.signal?.throwIfAborted()
    const entry = records[index]!
    const next = records[index + 1]
    const { record } = entry
    const baseSeq = entry.offset * TRANSCRIPT_SEQ_SCALE
    let subIndex = 0
    const time = record.created_at ? new Date(record.created_at).getTime() : Date.now()
    const push = (type: string, data: unknown, eventTime: number, surface = false) => {
      const seq = baseSeq + subIndex++
      if (options.beforeSeq !== undefined && seq >= options.beforeSeq) return
      events.push({
        type: 'event',
        event: {
          type,
          seq,
          time: eventTime,
          data,
          ...(surface ? { surfaceOp: 'append' } : {}),
        },
      })
    }

    if (record.type === 'USER_INPUT') {
      currentTurn = entry.offset + 1
      turnOpen = true
      push('turn/start', { turn: currentTurn }, time)
      push('step/start', { turn: currentTurn, step }, time)

      const text = cleanUserPrompt(record.content)
      const images = (await Promise.all(agyImageReferences(record.content ?? '').map(path => options.readImage(conversationId, path))))
        .filter((image): image is Record<string, unknown> => image !== undefined)
      push('user/message', {
        id: `user:${record.step_index}`,
        role: 'user',
        content: [...(text ? [{ type: 'text', text }] : []), ...images],
        source: { kind: 'user' },
      }, time, true)
    } else if (record.type === 'PLANNER_RESPONSE') {
      if (!turnOpen) {
        currentTurn = entry.offset + 1
        turnOpen = true
        push('turn/start', { turn: currentTurn }, time)
        push('step/start', { turn: currentTurn, step }, time)
      }

      if (hasReply) {
        push('step/end', { turn: currentTurn, step }, time)
        step += 1
        push('step/start', { turn: currentTurn, step }, time)
        hasReply = false
      }
      if (Array.isArray(record.tool_calls)) {
        const seenNames = new Map<string, number>()
        for (const call of record.tool_calls) {
          const toolName = (typeof call.name === 'string' && call.name.length > 0) ? call.name : 'tool'
          const count = seenNames.get(toolName) ?? 0
          seenNames.set(toolName, count + 1)
          const callId = count === 0 ? `${record.step_index}:${toolName}` : `${record.step_index}:${toolName}:${count}`
          const isError = call.status === 'ERROR'
          push('tool/call', {
            turn: currentTurn,
            step,
            callId,
            name: toolName,
            arguments: typeof call.args === 'object' && call.args !== null ? JSON.stringify(call.args) : '{}',
            toolCallId: callId,
            toolName,
            status: isError ? 'failed' : 'finished',
          }, time, false)
          if (call.status !== 'CALLING' && call.status !== 'EXECUTING') {
            const reply = agyReply(call.result)
            const images = acpOutputImages(reply.images, `${sessionId}:${callId}`)
            let resultText = ''
            if (images.length) resultText = reply.text
            else if (typeof call.result === 'string') {
              resultText = call.result
            } else if (call.result !== undefined && call.result !== null) {
              try {
                resultText = JSON.stringify(call.result)
              } catch {
                resultText = ''
              }
            }
            push('tool/result', {
              turn: currentTurn,
              step,
              message: {
                id: `${sessionId}:${record.step_index}:tool-result:${callId}`,
                role: 'user',
                source: { kind: 'tool', callId },
                content: [{
                  type: 'tool-result',
                  toolCallId: callId,
                  content: [...(resultText.length > 0 ? [{ type: 'text', text: resultText }] : []), ...images],
                  ...(isError ? { isError: true } : {}),
                }],
              },
            }, time, true)
          }
        }
      }

      if (record.content?.trim() || record.images?.length) {
        const contentBlocks: Record<string, unknown>[] = []
        if (record.thinking && record.thinking.trim() !== '') {
          contentBlocks.push({ type: 'reasoning', text: record.thinking.trim() })
        }
        if (record.content?.trim()) contentBlocks.push({ type: 'text', text: record.content.trim() })
        contentBlocks.push(...acpOutputImages(record.images ?? [], `${sessionId}:${record.step_index}`))

        hasReply = true
        push('assistant/message', {
          turn: currentTurn,
          step,
          message: {
            id: `${sessionId}:${record.step_index}`,
            role: 'assistant',
            content: contentBlocks,
          },
          // Harness trajectory timing expects every assistant message to carry
          // an iterable stream, including messages restored from transcript.
          stream: [],
        }, time, true)
      }
    }

    if (turnOpen && (next === undefined || next.record.type === 'USER_INPUT')) {
      push('step/end', { turn: currentTurn, step }, time)
      push('turn/end', { turn: currentTurn, reason: { kind: 'completed' } }, time)
      turnOpen = false
      step = 1
      hasReply = false
    }
  }

  return events
}

export async function loadTranscriptPage(
  conversationId: string,
  sessionId: string,
  options: LoadTranscriptPageOptions = {},
): Promise<TranscriptHistoryPage> {
  options.signal?.throwIfAborted()
  if (options.beforeSeq !== undefined && options.beforeSeq <= 0) {
    return { events: [], hasMore: false }
  }
  const baseDir = options.baseDir ?? join(homedir(), '.gemini/antigravity-cli/brain')
  const rawMaxMessages = options.maxMessages
  const limit = typeof rawMaxMessages === 'number' && Number.isFinite(rawMaxMessages)
    ? Math.max(1, Math.min(MAX_TRANSCRIPT_PAGE_MESSAGES, Math.floor(rawMaxMessages)))
    : DEFAULT_TRANSCRIPT_PAGE_MESSAGES
  const maxPageBytes = options.maxPageBytes ?? MAX_AGENT_ACP_TRANSFER_BYTES
  const readImage = options.readImage ?? readAgyImage

  let handle: fs.FileHandle | undefined
  try {
    const filePath = await transcriptPath(baseDir, conversationId)
    if (filePath === undefined) return { events: [], hasMore: false }
    handle = await fs.open(filePath, 'r')
    const info = await handle.stat()
    const scanEnd = options.beforeSeq === undefined
      ? info.size
      : await alignReverseScanEnd(handle, info.size, options.beforeSeq, MAX_TRANSCRIPT_LINE_BYTES, options.signal)

    const collectedRev: ParsedTranscriptLine[] = []
    let visibleCount = 0
    let hasMore = false
    for await (const rawLine of readLinesReverse(handle, scanEnd, MAX_TRANSCRIPT_LINE_BYTES, options.signal)) {
      if (options.beforeSeq !== undefined && rawLine.offset * TRANSCRIPT_SEQ_SCALE >= options.beforeSeq) {
        continue
      }
      const parsed = parseTranscriptLine(rawLine.offset, rawLine.text)
      if (!parsed) continue
      if (visibleCount >= limit) {
        hasMore = true
        break
      }
      collectedRev.push(parsed)
      visibleCount += parsed.visibleCount
    }

    if (collectedRev.length === 0) {
      return { events: [], hasMore: false }
    }

    const events = await hydrateTranscriptRecords(conversationId, sessionId, collectedRev.reverse(), {
      ...(options.beforeSeq === undefined ? {} : { beforeSeq: options.beforeSeq }),
      readImage,
      signal: options.signal,
    })
    if (Buffer.byteLength(JSON.stringify(events), 'utf8') > maxPageBytes) {
      throw new RpcError('ACP_HISTORY_TOO_LARGE', 'Antigravity history exceeds the transfer limit.')
    }
    const oldestSeq = events[0]?.event.seq
    return {
      events,
      hasMore,
      ...(oldestSeq !== undefined ? { oldestSeq } : {}),
    }
  } catch (error) {
    if (error instanceof RpcError) throw error
    if (options.signal?.aborted) throw error
    return { events: [], hasMore: false }
  } finally {
    await handle?.close().catch(() => undefined)
  }
}

export async function loadTranscriptEvents(
  conversationId: string,
  sessionId: string,
  baseDir: string = join(homedir(), '.gemini/antigravity-cli/brain'),
  options: LoadTranscriptEventsOptions = {},
): Promise<HydratedSessionEvent[]> {
  options.signal?.throwIfAborted()
  const maxBytes = options.maxBytes ?? MAX_AGENT_ACP_TRANSFER_BYTES
  const readImage = options.readImage ?? readAgyImage
  let handle: fs.FileHandle | undefined
  try {
    const filePath = await transcriptPath(baseDir, conversationId)
    if (filePath === undefined) return []
    handle = await fs.open(filePath, 'r')
    const info = await handle.stat()
    const retainedTurnsRev: HydratedSessionEvent[][] = []
    let currentTurnRev: ParsedTranscriptLine[] = []
    let totalBytes = 2 // JSON array brackets `[]`

    const tryAcceptTurn = async (turnRev: ParsedTranscriptLine[]): Promise<boolean> => {
      if (turnRev.length === 0) return true
      const turnEvents = await hydrateTranscriptRecords(conversationId, sessionId, turnRev.reverse(), {
        readImage,
        signal: options.signal,
      })
      if (turnEvents.length === 0) return true
      let turnBytes = 0
      for (const item of turnEvents) {
        turnBytes += Buffer.byteLength(JSON.stringify(item), 'utf8') + 1
      }
      if (retainedTurnsRev.length === 0 && 2 + turnBytes > maxBytes) {
        throw new RpcError('ACP_HISTORY_TOO_LARGE', 'Antigravity history exceeds the transfer limit.')
      }
      if (totalBytes + turnBytes > maxBytes) {
        return false
      }
      retainedTurnsRev.push(turnEvents)
      totalBytes += turnBytes
      return true
    }

    for await (const rawLine of readLinesReverse(handle, info.size, MAX_TRANSCRIPT_LINE_BYTES, options.signal)) {
      const parsed = parseTranscriptLine(rawLine.offset, rawLine.text)
      if (!parsed) continue
      currentTurnRev.push(parsed)
      if (parsed.record.type === 'USER_INPUT') {
        const accepted = await tryAcceptTurn(currentTurnRev)
        currentTurnRev = []
        if (!accepted) break
      }
    }

    if (currentTurnRev.length > 0) {
      await tryAcceptTurn(currentTurnRev)
    }

    const events: HydratedSessionEvent[] = []
    for (let i = retainedTurnsRev.length - 1; i >= 0; i -= 1) {
      events.push(...retainedTurnsRev[i]!)
    }
    return events
  } catch (error) {
    if (error instanceof RpcError) throw error
    if (options.signal?.aborted) throw error
    return []
  } finally {
    await handle?.close().catch(() => undefined)
  }
}

export interface DiscoveredSession {
  conversationId: string
  title: string
  createdAt: number
  updatedAt: number
}

async function querySqliteJson<T = unknown>(dbPath: string, sql: string, params: Array<string | number> = []): Promise<T[]> {
  try {
    const { DatabaseSync } = nodeRequire('node:sqlite') as typeof import('node:sqlite')
    const db = new DatabaseSync(dbPath, { readOnly: true })
    try {
      const stmt = db.prepare(sql)
      const rows = stmt.all(...params)
      return rows as T[]
    } finally {
      db.close()
    }
  } catch {
    // fallback to sqlite3 CLI
  }

  try {
    const { execFile } = await import('node:child_process')
    const { promisify } = await import('node:util')
    const execFileAsync = promisify(execFile)
    let formattedSql = sql
    for (const p of params) {
      const val = typeof p === 'number' ? String(p) : `'${String(p).replace(/'/g, "''")}'`
      formattedSql = formattedSql.replace('?', val)
    }
    const { stdout } = await execFileAsync('sqlite3', [dbPath, '-json', formattedSql], { windowsHide: true })
    return JSON.parse(stdout || '[]') as T[]
  } catch {
    return []
  }
}

export async function discoverAntigravityWorkspaces(
  dbPath: string = join(homedir(), '.gemini/antigravity-cli/conversation_summaries.db'),
  baseDir: string = join(homedir(), '.gemini/antigravity-cli/brain'),
): Promise<string[]> {
  try {
    await fs.stat(dbPath)
  } catch {
    return []
  }

  const sql = "SELECT conversation_id, workspace_uris, step_count, title FROM conversation_summaries ORDER BY step_count DESC;"
  const rows = await querySqliteJson<{ conversation_id: string; workspace_uris?: string; step_count?: number; title?: string }>(dbPath, sql)
  const paths = new Set<string>()

  for (const row of rows) {
    if (!row?.workspace_uris) continue
    if (!(row.step_count && row.step_count > 0) && !row.title?.trim() && !await readTranscriptSummary(baseDir, row.conversation_id)) continue
    try {
      const uris = JSON.parse(row.workspace_uris)
      if (Array.isArray(uris)) {
        for (const u of uris) {
          if (typeof u === 'string' && u.startsWith('file://')) {
            try {
              const p = fileURLToPath(u)
              const imageRelative = relative(AGY_IMAGE_ROOT, p)
              const imageCache = imageRelative === '' || (!isAbsolute(imageRelative)
                && imageRelative !== '..' && !imageRelative.startsWith(`..${sep}`))
              if (!imageCache) paths.add(p)
            } catch {
              // ignore
            }
          }
        }
      }
    } catch {
      // ignore
    }
  }

  const verified: string[] = []
  for (const p of paths) {
    try {
      const s = await fs.stat(p)
      if (s.isDirectory()) verified.push(p)
    } catch {
      // ignore
    }
  }
  return verified
}

async function readTranscriptSummary(baseDir: string, conversationId: string): Promise<DiscoveredSession | undefined> {
  try {
    const path = await transcriptPath(baseDir, conversationId)
    if (path === undefined) return undefined
    const stat = await fs.stat(path)
    const handle = await fs.open(path, 'r')
    try {
      const firstLine = await readFirstLine(handle)
      if (!firstLine) return undefined
      const record = JSON.parse(firstLine) as StepLogRecord
      if (record.type !== 'USER_INPUT') return undefined
      const title = cleanUserPrompt(record.content).split('\n')[0]?.trim().slice(0, 40) || (agyImageReferences(record.content ?? '').length > 0 ? 'Image' : undefined)
      if (!title) return undefined
      return { conversationId, title, createdAt: record.created_at ? new Date(record.created_at).getTime() : stat.mtimeMs, updatedAt: stat.mtimeMs }
    } finally {
      await handle.close()
    }
  } catch {
    return undefined
  }
}

export async function discoverAntigravitySessions(
  workspacePath: string,
  limit: number = 30,
  baseDir: string = join(homedir(), '.gemini/antigravity-cli/brain'),
  dbPath: string = join(homedir(), '.gemini/antigravity-cli/conversation_summaries.db'),
): Promise<DiscoveredSession[]> {
  const requestedWorkspace = workspacePath.trim() === '' ? undefined : resolve(workspacePath)
  // Database URIs provide workspace authority. Decode them before comparing so
  // percent-encoded names, path separators, and similarly named projects stay distinct.
  try {
    await fs.stat(dbPath)
    interface DbSessionRow {
      conversation_id: string
      title?: string
      workspace_uris?: string
      step_count?: number
      last_modified_time?: string
    }
    const rows = await querySqliteJson<DbSessionRow>(dbPath,
      'SELECT conversation_id, title, workspace_uris, step_count, last_modified_time FROM conversation_summaries ORDER BY last_modified_time DESC;')
    const summaries: DiscoveredSession[] = []
    for (const row of rows) {
      if (requestedWorkspace !== undefined && !workspaceMatches(row.workspace_uris, requestedWorkspace)) continue
      const transcript = row.title?.trim() ? undefined : await readTranscriptSummary(baseDir, row.conversation_id)
      if (!row.step_count && !row.title?.trim()) {
        if (transcript !== undefined) summaries.push(transcript)
        continue
      }
      const time = row.last_modified_time ? new Date(row.last_modified_time).getTime() : Date.now()
      summaries.push({
        conversationId: row.conversation_id,
        title: row.title?.trim() || transcript?.title || 'Untitled Session',
        createdAt: time,
        updatedAt: time,
      })
    }
    return summaries.sort((a, b) => b.updatedAt - a.updatedAt).slice(0, limit)
  } catch {
    // Unscoped discovery may fall back to transcript scanning without a database.
  }
  // A transcript alone does not establish which project it belongs to.
  if (requestedWorkspace !== undefined) return []

  // 2. Fallback to filesystem scanning
  let dirEntries: string[]
  try {
    dirEntries = await fs.readdir(baseDir)
  } catch {
    return []
  }

  const results: DiscoveredSession[] = []
  for (const entry of dirEntries) {
    if (entry === 'tempmediaStorage' || !entry.includes('-')) continue
    try {
      const path = await transcriptPath(baseDir, entry)
      if (path === undefined) continue
      const s = await fs.stat(path)
      const handle = await fs.open(path, 'r')
      try {
        const firstLine = await readFirstLine(handle)
        if (firstLine) {
          const parsed = JSON.parse(firstLine) as StepLogRecord
          const rawPrompt = cleanUserPrompt(parsed.content)
          const title = rawPrompt ? rawPrompt.split('\n')[0]?.trim().slice(0, 40) : undefined
          if (title) {
            const createdAt = parsed.created_at ? new Date(parsed.created_at).getTime() : s.mtimeMs
            results.push({
              conversationId: entry,
              title,
              createdAt,
              updatedAt: s.mtimeMs,
            })
          }
        }
      } finally {
        await handle.close()
      }
    } catch {
      // ignore
    }
  }

  results.sort((a, b) => b.updatedAt - a.updatedAt)
  return results.slice(0, limit)
}

function workspaceMatches(rawUris: string | undefined, requestedWorkspace: string): boolean {
  if (rawUris === undefined) return false
  try {
    const uris: unknown = JSON.parse(rawUris)
    return Array.isArray(uris) && uris.some(uri => {
      if (typeof uri !== 'string') return false
      try { return resolve(fileURLToPath(uri)) === requestedWorkspace } catch { return false }
    })
  } catch { return false }
}

/** Remote conversation ids can select only a real transcript inside the AGY brain. */
async function transcriptPath(baseDir: string, conversationId: string): Promise<string | undefined> {
  if (!/^[a-zA-Z0-9_-]{1,256}$/.test(conversationId)) return undefined
  try {
    const root = await fs.realpath(baseDir)
    const expected = join(root, conversationId, '.system_generated', 'logs', 'transcript.jsonl')
    return await fs.realpath(expected) === expected ? expected : undefined
  } catch { return undefined }
}
