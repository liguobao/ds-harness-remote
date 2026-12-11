import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest'
import { promises as fs } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { TranscriptWatcher } from '../src/acp/adapters/antigravity/transcript-watcher.js'
import type { StepLogRecord } from '../src/acp/adapters/antigravity/types.js'

describe('TranscriptWatcher', () => {
  let testDir: string
  let brainDir: string
  const conversationId = 'test-conv-123'

  beforeEach(async () => {
    testDir = await fs.mkdtemp(join(tmpdir(), 'agy-watcher-test-'))
    brainDir = join(testDir, conversationId, '.system_generated/logs')
    await fs.mkdir(brainDir, { recursive: true })
  })

  afterEach(async () => {
    await fs.rm(testDir, { recursive: true, force: true }).catch(() => undefined)
  })

  it('incrementally tails transcript.jsonl and dispatches thinking, toolCall and message events', async () => {
    const watcher = new TranscriptWatcher(conversationId, testDir)
    const messages: string[] = []
    const thinkings: string[] = []
    const toolCalls: any[] = []
    const completed: string[] = []

    watcher.on('message', e => messages.push(e.text))
    watcher.on('thinking', e => thinkings.push(e.thinking))
    watcher.on('toolCall', e => toolCalls.push(...e.toolCalls))
    watcher.on('complete', id => completed.push(id))

    watcher.start(50)

    const transcriptFile = join(brainDir, 'transcript.jsonl')

    // Step 1: USER_INPUT
    const userStep: StepLogRecord = {
      step_index: 1,
      type: 'USER_INPUT',
      status: 'DONE',
      created_at: '2026-10-04T10:00:00Z',
      content: 'Hello Antigravity',
    }
    await fs.appendFile(transcriptFile, `${JSON.stringify(userStep)}\n`)

    await new Promise(r => setTimeout(r, 120))
    expect(messages).toEqual(['Hello Antigravity'])

    // Step 2: PLANNER_RESPONSE with thinking and toolCall
    const plannerStep: StepLogRecord = {
      step_index: 2,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-10-04T10:00:05Z',
      thinking: 'Thinking about the user question...',
      tool_calls: [{ name: 'view_file', args: { path: '/tmp' }, status: 'SUCCESS' }],
      content: 'I have found the file.',
    }
    await fs.appendFile(transcriptFile, `${JSON.stringify(plannerStep)}\n`)

    await new Promise(r => setTimeout(r, 150))
    expect(thinkings).toEqual(['Thinking about the user question...'])
    expect(toolCalls).toHaveLength(1)
    expect(toolCalls[0].name).toBe('view_file')
    expect(messages).toEqual(['Hello Antigravity', 'I have found the file.'])
    expect(completed).toEqual([conversationId])

    watcher.stop()
  })

  it('dispatches each record once when multiple flushes overlap', async () => {
    const watcher = new TranscriptWatcher(conversationId, testDir)
    const steps: number[] = []
    watcher.on('step', step => steps.push(step.step_index))
    const transcriptFile = join(brainDir, 'transcript.jsonl')

    try {
      for (const stepIndex of [1, 2]) {
        await fs.appendFile(transcriptFile, `${JSON.stringify({ step_index: stepIndex, type: 'USER_INPUT' })}\n`)
        await Promise.all(Array.from({ length: 8 }, () => watcher.flush()))
      }
      expect(steps).toEqual([1, 2])
    } finally {
      watcher.stop()
    }
  })

  it('enriches truncated fields from transcript_full.jsonl', async () => {
    const watcher = new TranscriptWatcher(conversationId, testDir)
    const messages: string[] = []
    watcher.on('message', e => messages.push(e.text))

    const transcriptFile = join(brainDir, 'transcript.jsonl')
    const fullTranscriptFile = join(brainDir, 'transcript_full.jsonl')

    // Write full record
    const fullRecord: StepLogRecord = {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-10-04T10:00:00Z',
      content: 'Very long full content that was truncated in compact log',
    }
    await fs.writeFile(fullTranscriptFile, `${JSON.stringify(fullRecord)}\n`)

    // Write compact record with truncated_fields
    const compactRecord: StepLogRecord = {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-10-04T10:00:00Z',
      content: 'truncated...',
      truncated_fields: ['content'],
    }
    await fs.writeFile(transcriptFile, `${JSON.stringify(compactRecord)}\n`)

    await watcher.flush()

    expect(messages).toEqual(['Very long full content that was truncated in compact log'])
    watcher.stop()
  })

  it('ignores a nested step_index when enriching truncated fields', async () => {
    const watcher = new TranscriptWatcher(conversationId, testDir)
    const messages: string[] = []
    watcher.on('message', e => messages.push(e.text))

    const transcriptFile = join(brainDir, 'transcript.jsonl')
    const fullTranscriptFile = join(brainDir, 'transcript_full.jsonl')
    await fs.writeFile(fullTranscriptFile, `${JSON.stringify({
      result: { step_index: 0, content: 'nested payload' },
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      content: 'full content after a nested step index',
    })}\n`)
    await fs.writeFile(transcriptFile, `${JSON.stringify({
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      content: 'truncated...',
      truncated_fields: ['content'],
    })}\n`)

    await watcher.flush()

    expect(messages).toEqual(['full content after a nested step index'])
    watcher.stop()
  })

  it('falls back for an escaped duplicate step_index key', async () => {
    const watcher = new TranscriptWatcher(conversationId, testDir)
    const messages: string[] = []
    watcher.on('message', e => messages.push(e.text))

    const transcriptFile = join(brainDir, 'transcript.jsonl')
    const fullTranscriptFile = join(brainDir, 'transcript_full.jsonl')
    const escape = String.fromCharCode(92)
    await fs.writeFile(fullTranscriptFile, `{"step_index":1,"step${escape}u005findex":9,"type":"PLANNER_RESPONSE","content":"full after escaped key"}\n`)
    await fs.writeFile(transcriptFile, `${JSON.stringify({
      step_index: 9,
      type: 'PLANNER_RESPONSE',
      content: 'truncated...',
      truncated_fields: ['content'],
    })}\n`)

    await watcher.flush()

    expect(messages).toEqual(['full after escaped key'])
    watcher.stop()
  })

  it('reads ordered truncated records without scanning the full file for each record', async () => {
    const watcher = new TranscriptWatcher(conversationId, testDir)
    const messages: string[] = []
    watcher.on('message', event => messages.push(event.text))
    const transcriptFile = join(brainDir, 'transcript.jsonl')
    const fullTranscriptFile = join(brainDir, 'transcript_full.jsonl')
    const selected = new Set([10, 20, 30, 40, 50, 60])
    const fullLines = Array.from({ length: 64 }, (_, index) => JSON.stringify({
      step_index: index,
      type: 'PLANNER_RESPONSE',
      content: `${index}:${'x'.repeat(16 * 1024)}`,
    }))
    const fullBytes = Buffer.byteLength(`${fullLines.join('\n')}\n`)
    await fs.writeFile(fullTranscriptFile, `${fullLines.join('\n')}\n`)
    await fs.writeFile(transcriptFile, [...selected].map(stepIndex => JSON.stringify({
      step_index: stepIndex,
      type: 'PLANNER_RESPONSE',
      content: 'short',
      truncated_fields: ['content'],
    })).join('\n') + '\n')
    const actualOpen = fs.open.bind(fs)
    const readFile = vi.spyOn(fs, 'readFile')
    let fullReadBytes = 0
    let largestRead = 0
    const open = vi.spyOn(fs, 'open').mockImplementation(async (...args) => {
      const handle = await actualOpen(...args)
      if (args[0] === fullTranscriptFile) {
        const actualRead = handle.read.bind(handle)
        Object.defineProperty(handle, 'read', { value: async (buffer: Buffer, offset: number, length: number, position: number) => {
          largestRead = Math.max(largestRead, length)
          const result = await actualRead(buffer, offset, length, position)
          fullReadBytes += result.bytesRead
          return result
        } })
      }
      return handle
    })

    try {
      await watcher.flush()
      expect(messages).toEqual([...selected].map(stepIndex => `${stepIndex}:${'x'.repeat(16 * 1024)}`))
      expect(fullReadBytes).toBeLessThan(fullBytes * 3)
      expect(largestRead).toBeLessThanOrEqual(64 * 1024)
      expect(readFile.mock.calls.some(([path]) => path === fullTranscriptFile)).toBe(false)
    } finally {
      readFile.mockRestore()
      open.mockRestore()
      watcher.stop()
    }
  })

  it('finds the first match after the full file grows through an in-place rewrite', async () => {
    const watcher = new TranscriptWatcher(conversationId, testDir)
    const messages: string[] = []
    watcher.on('message', event => messages.push(event.text))
    const transcriptFile = join(brainDir, 'transcript.jsonl')
    const fullTranscriptFile = join(brainDir, 'transcript_full.jsonl')
    const fullLine = (stepIndex: number, content: string) => JSON.stringify({
      step_index: stepIndex, type: 'PLANNER_RESPONSE', content,
    }) + '\n'
    const compactLine = (stepIndex: number) => JSON.stringify({
      step_index: stepIndex, type: 'PLANNER_RESPONSE', content: 'short', truncated_fields: ['content'],
    }) + '\n'
    await fs.writeFile(fullTranscriptFile, fullLine(1, 'original'))
    await fs.writeFile(transcriptFile, compactLine(1))

    try {
      await watcher.flush()
      const firstStat = await fs.stat(fullTranscriptFile)
      await fs.writeFile(fullTranscriptFile, fullLine(2, 'first match') + fullLine(1, 'rewritten') + fullLine(2, 'later duplicate'))
      const nextStat = await fs.stat(fullTranscriptFile)
      expect(nextStat.ino).toBe(firstStat.ino)
      expect(nextStat.size).toBeGreaterThan(firstStat.size)
      await fs.appendFile(transcriptFile, compactLine(2))
      await watcher.flush()
      expect(messages).toEqual(['original', 'first match'])
    } finally {
      watcher.stop()
    }
  })

  it.each(['replace', 'truncate'] as const)('resets the full scan cursor after file %s', async change => {
    const watcher = new TranscriptWatcher(conversationId, testDir)
    const messages: string[] = []
    watcher.on('message', event => messages.push(event.text))
    const transcriptFile = join(brainDir, 'transcript.jsonl')
    const fullTranscriptFile = join(brainDir, 'transcript_full.jsonl')
    const fullLine = (stepIndex: number, content: string) => JSON.stringify({
      step_index: stepIndex, type: 'PLANNER_RESPONSE', content,
    }) + '\n'
    const compactLine = (stepIndex: number) => JSON.stringify({
      step_index: stepIndex, type: 'PLANNER_RESPONSE', content: 'short', truncated_fields: ['content'],
    }) + '\n'
    await fs.writeFile(fullTranscriptFile, fullLine(1, 'original') + fullLine(99, 'x'.repeat(1024)))
    await fs.writeFile(transcriptFile, compactLine(1))

    try {
      await watcher.flush()
      const firstStat = await fs.stat(fullTranscriptFile)
      const nextContent = fullLine(2, 'first match') + fullLine(2, 'later duplicate')
      if (change === 'replace') {
        const replacement = `${fullTranscriptFile}.next`
        await fs.writeFile(replacement, nextContent)
        await fs.rename(replacement, fullTranscriptFile)
        expect((await fs.stat(fullTranscriptFile)).ino).not.toBe(firstStat.ino)
      } else {
        await fs.writeFile(fullTranscriptFile, nextContent)
        const nextStat = await fs.stat(fullTranscriptFile)
        expect(nextStat.ino).toBe(firstStat.ino)
        expect(nextStat.size).toBeLessThan(firstStat.size)
      }
      await fs.appendFile(transcriptFile, compactLine(2))
      await watcher.flush()
      expect(messages).toEqual(['original', 'first match'])
    } finally {
      watcher.stop()
    }
  })

  it('returns the first full-transcript match when an in-place rewrite preserves the cursor tail', async () => {
    const watcher = new TranscriptWatcher(conversationId, testDir)
    const messages: string[] = []
    watcher.on('message', event => messages.push(event.text))
    const transcriptFile = join(brainDir, 'transcript.jsonl')
    const fullTranscriptFile = join(brainDir, 'transcript_full.jsonl')
    const fullLine = (stepIndex: number, content: string) => JSON.stringify({
      step_index: stepIndex, type: 'PLANNER_RESPONSE', content,
    }) + '\n'
    const compactLine = (stepIndex: number) => JSON.stringify({
      step_index: stepIndex, type: 'PLANNER_RESPONSE', content: 'short', truncated_fields: ['content'],
    }) + '\n'
    const original = fullLine(1, `original:${'a'.repeat(200)}`)
    const targetLength = Buffer.byteLength(original) - 64
    const baseLength = Buffer.byteLength(fullLine(2, ''))
    const paddedContent = (label: string) => label + 'x'.repeat(targetLength - baseLength - label.length)
    const secondLine = (label: string) => fullLine(2, paddedContent(label))
    const firstSecond = secondLine('first match')
    const laterSecond = secondLine('later duplicate')
    expect(Buffer.byteLength(firstSecond)).toBe(targetLength)
    expect(Buffer.byteLength(laterSecond)).toBe(targetLength)
    await fs.writeFile(fullTranscriptFile, original)
    await fs.writeFile(transcriptFile, compactLine(1))

    try {
      await watcher.flush()
      const tail = original.slice(-64)
      await fs.writeFile(fullTranscriptFile, firstSecond + tail + laterSecond)
      await fs.appendFile(transcriptFile, compactLine(2))
      await watcher.flush()
      expect(messages).toEqual([`original:${'a'.repeat(200)}`, paddedContent('first match')])
    } finally {
      watcher.stop()
    }
  })

  it('keeps compact content when a full record exceeds the line limit', async () => {
    const watcher = new TranscriptWatcher(conversationId, testDir)
    const messages: string[] = []
    watcher.on('message', event => messages.push(event.text))
    const transcriptFile = join(brainDir, 'transcript.jsonl')
    const fullTranscriptFile = join(brainDir, 'transcript_full.jsonl')
    const oversized = { step_index: 1, type: 'PLANNER_RESPONSE', content: 'x'.repeat(64 * 1024 * 1024) }
    const valid = { step_index: 2, type: 'PLANNER_RESPONSE', content: 'full second record' }
    await fs.writeFile(fullTranscriptFile, `${JSON.stringify(oversized)}\n${JSON.stringify(valid)}\n`)
    await fs.writeFile(transcriptFile, [1, 2].map(stepIndex => JSON.stringify({
      step_index: stepIndex,
      type: 'PLANNER_RESPONSE',
      content: `compact ${stepIndex}`,
      truncated_fields: ['content'],
    })).join('\n') + '\n')

    try {
      await watcher.flush()
      expect(messages).toEqual(['compact 1', 'full second record'])
    } finally {
      watcher.stop()
    }
  })

  it('does not emit an enriched record after the watcher stops', async () => {
    const watcher = new TranscriptWatcher(conversationId, testDir)
    const steps: StepLogRecord[] = []
    watcher.on('step', step => steps.push(step))
    const transcriptFile = join(brainDir, 'transcript.jsonl')
    const fullTranscriptFile = join(brainDir, 'transcript_full.jsonl')
    await fs.writeFile(fullTranscriptFile, `${JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', content: 'full' })}\n`)
    await fs.writeFile(transcriptFile, `${JSON.stringify({
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      content: 'short',
      truncated_fields: ['content'],
    })}\n`)
    let entered!: () => void
    let release!: () => void
    const readEntered = new Promise<void>(resolve => { entered = resolve })
    const readGate = new Promise<void>(resolve => { release = resolve })
    const actualOpen = fs.open.bind(fs)
    const open = vi.spyOn(fs, 'open').mockImplementation(async (...args) => {
      const handle = await actualOpen(...args)
      if (args[0] === fullTranscriptFile) {
        const actualRead = handle.read.bind(handle)
        Object.defineProperty(handle, 'read', { value: async (buffer: Buffer, offset: number, length: number, position: number) => {
          entered()
          await readGate
          return actualRead(buffer, offset, length, position)
        } })
      }
      return handle
    })

    try {
      const pending = watcher.flush()
      await readEntered
      watcher.stop()
      release()
      await pending
      expect(steps).toEqual([])
    } finally {
      release()
      open.mockRestore()
      watcher.stop()
    }
  })

  it('lets timers run during a large full-transcript scan', async () => {
    const watcher = new TranscriptWatcher(conversationId, testDir)
    const transcriptFile = join(brainDir, 'transcript.jsonl')
    const fullTranscriptFile = join(brainDir, 'transcript_full.jsonl')
    const data = Buffer.from(`${JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: 'x'.repeat(2 * 1024 * 1024) })}\n${JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', content: 'full' })}\n`)
    await fs.writeFile(transcriptFile, `${JSON.stringify({
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      content: 'short',
      truncated_fields: ['content'],
    })}\n`)
    const actualOpen = fs.open.bind(fs)
    let timerRan = false
    let timerRanBeforeEvent = false
    watcher.on('step', () => { timerRanBeforeEvent = timerRan })
    const open = vi.spyOn(fs, 'open').mockImplementation(async (...args) => {
      if (args[0] !== fullTranscriptFile) return actualOpen(...args)
      setImmediate(() => { timerRan = true })
      return {
        stat: async () => ({ size: data.length, dev: 1, ino: 1, mtimeMs: 1 }),
        read: async (buffer: Buffer, offset: number, length: number, position: number) => ({
          bytesRead: data.copy(buffer, offset, position, position + length),
          buffer,
        }),
        close: async () => undefined,
      } as unknown as Awaited<ReturnType<typeof fs.open>>
    })

    try {
      await watcher.flush()
      expect(timerRanBeforeEvent).toBe(true)
    } finally {
      open.mockRestore()
      watcher.stop()
    }
  })

  it('finds out-of-order full records and keeps compact records when no match exists', async () => {
    const watcher = new TranscriptWatcher(conversationId, testDir)
    const messages: string[] = []
    watcher.on('message', event => messages.push(event.text))
    const transcriptFile = join(brainDir, 'transcript.jsonl')
    const fullTranscriptFile = join(brainDir, 'transcript_full.jsonl')
    await fs.writeFile(fullTranscriptFile, [
      { step_index: 2, content: 'full 2' },
      { step_index: 1, content: 'full 1' },
      { step_index: 2, content: 'later 2' },
      { step_index: 3, content: 'full 3' },
    ].map(item => JSON.stringify({
      step_index: item.step_index,
      type: 'PLANNER_RESPONSE',
      content: item.content,
    })).join('\n') + '\n')
    await fs.writeFile(transcriptFile, [1, 2, 3, 4].map(stepIndex => JSON.stringify({
      step_index: stepIndex,
      type: 'PLANNER_RESPONSE',
      content: `compact ${stepIndex}`,
      truncated_fields: ['content'],
    })).join('\n') + '\n')

    try {
      await watcher.flush()
      expect(messages).toEqual(['full 1', 'full 2', 'full 3', 'compact 4'])
    } finally {
      watcher.stop()
    }
  })

  it('enriches appended UTF-8 content across a full-file read boundary', async () => {
    const watcher = new TranscriptWatcher(conversationId, testDir)
    const messages: string[] = []
    watcher.on('message', event => messages.push(event.text))
    const transcriptFile = join(brainDir, 'transcript.jsonl')
    const fullTranscriptFile = join(brainDir, 'transcript_full.jsonl')
    const fullFirst = { step_index: 1, type: 'PLANNER_RESPONSE', content: 'first' }
    const compact = (stepIndex: number) => JSON.stringify({
      step_index: stepIndex,
      type: 'PLANNER_RESPONSE',
      content: 'short',
      truncated_fields: ['content'],
    }) + '\n'
    await fs.writeFile(fullTranscriptFile, `${JSON.stringify(fullFirst)}\n`)
    await fs.writeFile(transcriptFile, compact(1))

    try {
      await watcher.flush()
      const prefix = '{"step_index":2,"type":"PLANNER_RESPONSE","content":"'
      const content = `${'a'.repeat(64 * 1024 - Buffer.byteLength(prefix) - 2)}🚀`
      await fs.appendFile(fullTranscriptFile, `${JSON.stringify({ step_index: 2, type: 'PLANNER_RESPONSE', content })}\n`)
      await fs.appendFile(transcriptFile, compact(2))
      await watcher.flush()
      expect(messages).toEqual(['first', content])
    } finally {
      watcher.stop()
    }
  })

  it('decodes multi-byte UTF-8 characters split across read chunks and resets decoder on reset/stop (#466)', async () => {
    const watcher = new TranscriptWatcher(conversationId, testDir)
    const messages: string[] = []
    watcher.on('message', e => messages.push(e.text))

    const transcriptFile = join(brainDir, 'transcript.jsonl')
    const lineBytes = Buffer.from(`${JSON.stringify({
      step_index: 1,
      type: 'USER_INPUT',
      content: '你好世界🚀🎉',
    })}\n`, 'utf-8')
    // Split directly inside a multi-byte UTF-8 sequence (middle of '你好世界🚀🎉').
    const emojiOffset = lineBytes.indexOf(Buffer.from('🚀', 'utf-8'))
    const splitPoint = emojiOffset + 2

    await fs.writeFile(transcriptFile, lineBytes.subarray(0, splitPoint))
    await watcher.flush()
    expect(messages).toEqual([])

    await fs.appendFile(transcriptFile, lineBytes.subarray(splitPoint))
    await watcher.flush()
    expect(messages).toEqual(['你好世界🚀🎉'])

    // Writing an incomplete multi-byte prefix followed by reset() must not corrupt the next read.
    const nextLine = Buffer.from(`${JSON.stringify({
      step_index: 2,
      type: 'USER_INPUT',
      content: '干净重启',
    })}\n`, 'utf-8')
    await fs.appendFile(transcriptFile, Buffer.from([0xf0, 0x9f]))
    await watcher.flush()
    watcher.reset()
    await fs.writeFile(transcriptFile, nextLine)
    await watcher.flush()
    expect(messages).toEqual(['你好世界🚀🎉', '干净重启'])

    watcher.stop()
  })

  it('reads a large append in bounded chunks and yields between read rounds', async () => {
    const watcher = new TranscriptWatcher(conversationId, testDir)
    const expectedSteps = Array.from({ length: 50_000 }, (_, index) => index)
    const data = Buffer.from(expectedSteps.map(stepIndex =>
      `${JSON.stringify({ step_index: stepIndex, type: 'USER_INPUT', content: 'hello' })}\n`).join(''))
    const steps: number[] = []
    watcher.on('step', step => steps.push(step.step_index))
    const stat = vi.spyOn(fs, 'stat').mockResolvedValue({ size: data.length } as Awaited<ReturnType<typeof fs.stat>>)
    const open = vi.spyOn(fs, 'open').mockResolvedValue({
      read: (buffer: Buffer, offset: number, length: number, position: number) => Promise.resolve({
        bytesRead: data.copy(buffer, offset, position, position + length),
        buffer,
      }),
      close: () => Promise.resolve(),
    } as unknown as Awaited<ReturnType<typeof fs.open>>)
    const allocations: number[] = []
    const originalAlloc = Buffer.alloc
    const alloc = vi.spyOn(Buffer, 'alloc').mockImplementation(((size: number) => {
      allocations.push(size)
      return originalAlloc(size)
    }) as typeof Buffer.alloc)
    let yielded = false
    // In-memory reads settle as microtasks. The round yield lets this callback run.
    const sentinel = setImmediate(() => { yielded = true })

    try {
      await watcher.flush()
      expect(Math.max(...allocations)).toBeLessThanOrEqual(64 * 1024)
      expect(yielded).toBe(true)
      expect(steps).toEqual(expectedSteps)
    } finally {
      clearImmediate(sentinel)
      alloc.mockRestore()
      open.mockRestore()
      stat.mockRestore()
      watcher.stop()
    }
  })

  it('preserves a UTF-8 record across fixed read chunk boundaries', async () => {
    const watcher = new TranscriptWatcher(conversationId, testDir)
    const messages: string[] = []
    watcher.on('message', event => messages.push(event.text))
    const transcriptFile = join(brainDir, 'transcript.jsonl')
    const prefix = '{"step_index":1,"type":"USER_INPUT","content":"'
    const content = `${'a'.repeat(64 * 1024 - Buffer.byteLength(prefix) - 2)}🚀`
    await fs.writeFile(transcriptFile, `${JSON.stringify({ step_index: 1, type: 'USER_INPUT', content })}\n`)

    try {
      await watcher.flush()
      expect(messages).toEqual([content])
    } finally {
      watcher.stop()
    }
  })

  it('drops an oversized partial line and continues with the next record', async () => {
    const watcher = new TranscriptWatcher(conversationId, testDir)
    const transcriptFile = join(brainDir, 'transcript.jsonl')
    const steps: number[] = []
    watcher.on('step', step => steps.push(step.step_index))

    try {
      await fs.appendFile(transcriptFile, `${JSON.stringify({ step_index: 1, type: 'USER_INPUT' })}\n`)
      await watcher.flush()
      await fs.appendFile(transcriptFile, '{"step_index":99,"type":"USER_INPUT","content":"')
      const chunk = 'x'.repeat(1024 * 1024)
      for (let index = 0; index < 65; index += 1) {
        await fs.appendFile(transcriptFile, chunk)
        await watcher.flush()
      }
      await fs.appendFile(transcriptFile, `"}\n${JSON.stringify({ step_index: 2, type: 'USER_INPUT' })}\n`)
      await watcher.flush()
      expect(steps).toEqual([1, 2])
    } finally {
      watcher.stop()
    }
  })
})
