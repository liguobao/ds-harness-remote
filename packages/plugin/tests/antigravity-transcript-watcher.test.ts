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
