/**
 * Conformance tests for HarmonyOS queue (inbox) parsing.
 *
 * Queued prompts live in the Host `inbox` projection, not in the transcript.
 * Only `next-turn` rows authored by the user belong in the queue dock; the
 * agent's `next-step` input and Bot-to-Bot relays must stay out, or the dock
 * lists things the user cannot act on.
 */
import { build } from 'esbuild'
import { writeFileSync, rmSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

const here = dirname(fileURLToPath(import.meta.url))
const etsRoot = join(here, '..', 'entry', 'src', 'main', 'ets')
const entryPath = join(here, '.queue-entry.ts')
const bundlePath = join(here, '.queue-bundle.mjs')

interface QueuedPrompt { id: string; rpcId: string; preview: string }
interface QueueModule {
  parseQueuedPrompts(values: Record<string, object> | undefined): QueuedPrompt[]
  keepQueuedUnlessHostSaysIn(queuedRpcIds: Set<string> | undefined,
    requestRpcId: string, current: boolean): boolean
}

let queue!: QueueModule

beforeAll(async () => {
  writeFileSync(entryPath,
    `export { parseQueuedPrompts, keepQueuedUnlessHostSaysIn } from ${JSON.stringify(join(etsRoot, 'util', 'QueuedPrompts.ets'))}\n`,
    'utf8')
  try {
    const result = await build({
      entryPoints: [entryPath],
      bundle: true,
      format: 'esm',
      write: false,
      platform: 'neutral',
      loader: { '.ets': 'ts' },
      resolveExtensions: ['.ets', '.ts', '.js']
    })
    writeFileSync(bundlePath, result.outputFiles[0].text, 'utf8')
  } finally {
    rmSync(entryPath, { force: true })
  }
  queue = (await import(`file://${bundlePath}`)) as QueueModule
})

afterAll(() => {
  rmSync(bundlePath, { force: true })
})

const inbox = (rows: object[]): Record<string, object> => ({ inbox: { 'next-turn': rows } })

describe('parseQueuedPrompts', () => {
  it('returns nothing when the projection is missing', () => {
    expect(queue.parseQueuedPrompts(undefined)).toEqual([])
    expect(queue.parseQueuedPrompts({})).toEqual([])
  })

  it('reads user-queued next-turn rows with their id, rpcId and text', () => {
    const prompts = queue.parseQueuedPrompts(inbox([{
      id: 'q-1',
      source: { kind: 'user', rpcId: 'rpc-1' },
      content: [{ type: 'text', text: '先做这个' }]
    }]))
    expect(prompts).toHaveLength(1)
    expect(prompts[0].id).toBe('q-1')
    expect(prompts[0].rpcId).toBe('rpc-1')
    expect(prompts[0].preview).toBe('先做这个')
  })

  it('joins multiple text blocks', () => {
    const prompts = queue.parseQueuedPrompts(inbox([{
      id: 'q-2',
      source: { kind: 'user' },
      content: [{ type: 'text', text: '第一段' }, { type: 'image' }, { type: 'text', text: '第二段' }]
    }]))
    expect(prompts[0].preview).toBe('第一段 第二段')
  })

  it('drops bot-to-bot relays the user cannot act on', () => {
    const prompts = queue.parseQueuedPrompts(inbox([
      { id: 'q-3', source: { kind: 'bot' }, content: [{ type: 'text', text: 'agent 之间的话' }] },
      { id: 'q-4', source: { kind: 'user' }, content: [{ type: 'text', text: '我排的' }] }
    ]))
    expect(prompts.map(item => item.id)).toEqual(['q-4'])
  })

  it('keeps schedule and question replies, which the user did author', () => {
    const prompts = queue.parseQueuedPrompts(inbox([
      { id: 'a', source: { kind: 'schedule' }, content: [{ type: 'text', text: '定时' }] },
      { id: 'b', source: { kind: 'user-question-reply' }, content: [{ type: 'text', text: '回答' }] }
    ]))
    expect(prompts.map(item => item.id)).toEqual(['a', 'b'])
  })

  it('ignores rows without a source kind rather than dropping them', () => {
    // 老版本主机可能不带 source.kind，这种仍应展示。
    const prompts = queue.parseQueuedPrompts(inbox([
      { id: 'q-5', content: [{ type: 'text', text: '无 kind' }] }
    ]))
    expect(prompts.map(item => item.id)).toEqual(['q-5'])
  })

  it('tolerates a row with no content', () => {
    const prompts = queue.parseQueuedPrompts(inbox([{ id: 'q-6', source: { kind: 'user' } }]))
    expect(prompts).toHaveLength(1)
    expect(prompts[0].preview).toBe('')
  })
})

describe('keepQueuedUnlessHostSaysIn', () => {
  // The dock only shows rows the Host still holds in `inbox.next-turn`. On the
  // phone the flag was decided once, from "is this session running", which is
  // wrong when the turn started on the desktop — the message landed in the
  // transcript instead of the dock, with no way to jump the queue.
  it('marks a row queued once the Host inbox lists it', () => {
    expect(queue.keepQueuedUnlessHostSaysIn(new Set(['rpc-1']), 'rpc-1', false)).toBe(true)
  })

  it('never clears the flag just because the inbox has not caught up yet', () => {
    // A prompt sent a moment ago may not be in the projection yet; clearing it
    // here would bounce the row out of the dock and back.
    expect(queue.keepQueuedUnlessHostSaysIn(new Set(), 'rpc-1', true)).toBe(true)
  })

  it('leaves the row alone when no projection is available', () => {
    expect(queue.keepQueuedUnlessHostSaysIn(undefined, 'rpc-1', true)).toBe(true)
    expect(queue.keepQueuedUnlessHostSaysIn(undefined, 'rpc-1', false)).toBe(false)
  })

  it('ignores rows without a request id', () => {
    expect(queue.keepQueuedUnlessHostSaysIn(new Set(['rpc-1']), '', true)).toBe(true)
  })
})
