import { describe, expect, it } from 'vitest'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import {
  aggregateTurnUsage,
  aggregateTurnUsageByTurn,
  createTurnUsageSelector,
  processDetail,
  processSegments,
  processSummary,
  resolveUncachedInputTokens,
  shouldShowTurnResponseActions,
  toolActivity,
  turnResponseText,
  turnSelectionParts,
  type ProcessActivity,
} from '../src/screens/chat-process'
import enUS from '../src/locales/en-US'
import { applyCursorFrame } from '../src/services/cursor'
import { chatSections } from '../src/state/message-helpers'
import { foldHistory } from '../src/state/event-reducer'
import type { ChatItem, ChatMessage, NativeSessionEvent, ToolActivity } from '../src/types'

function assistant(id: string, overrides: Partial<ChatMessage> = {}): ChatMessage {
  return {
    kind: 'message',
    id,
    sessionId: 's1',
    role: 'assistant',
    text: '',
    createdAt: 1000,
    turn: '1',
    replyGroup: '1',
    ...overrides,
  }
}

function tool(id: string, state: ToolActivity['state'] = 'finished'): ToolActivity {
  return {
    kind: 'tool',
    id,
    sessionId: 's1',
    toolName: 'run_command',
    toolKey: 'run_command',
    state,
    createdAt: 1100,
    turn: '1',
  }
}

function event(type: string, seq: number, data: Record<string, unknown>): { event: NativeSessionEvent } {
  return {
    event: { type, seq, time: 1_786_000_000_000 + seq * 1000, data } as NativeSessionEvent,
  }
}

describe('chat process turn footer & usage aggregation', () => {
  it('keeps the originating response index across tools and hidden reasoning while streaming', () => {
    const items = [
      assistant('first', { text: '**同一句话**' }),
      tool('run'),
      assistant('thinking', { reasoning: 'private' }),
      assistant('middle', { text: '同一句话' }),
      tool('finish'),
      assistant('last', { text: '最后一段', streaming: true }),
    ]
    const { parts, index } = turnSelectionParts(items, 'middle')
    expect(index).toBe(1)
    expect(parts).toEqual(['**同一句话**', '同一句话', '最后一段'])
    expect(parts.join('\n\n')).toBe(turnResponseText(items))
  })

  it('keeps Markdown intact and respects user boundaries even when a turn ID is reused', () => {
    const code = '```ts\nconst n = 1\n```'
    const sections = chatSections([
      assistant('previous', { text: 'previous reply' }),
      assistant('user', { role: 'user', text: 'question' }),
      assistant('intro', { text: '**Example**' }),
      tool('run'),
      assistant('silent', { reasoning: 'private', text: '  ' }),
      assistant('code', { text: code }),
      assistant('end', { text: 'Done' }),
    ])
    expect(sections.flatMap(section => section.kind === 'process' ? [turnResponseText(section.items)] : []))
      .toEqual(['previous reply', ['**Example**', code, 'Done'].join('\n\n')])
  })

  it('shows turn actions only on the final response of a settled turn across multi-step scenarios', async () => {
    await runScenarios([
      {
        name: 'completed multi-step turn hides preamble footer and shows final footer',
        run: () => {
          const items: ChatItem[] = [
            assistant('a1', {
              reasoning: '先分析请求',
              text: '我查一下这个名字。',
              turnEnd: { reason: 'completed', time: 3000 },
            }),
            tool('t1', 'finished'),
            assistant('a2', {
              text: '查到了，这是最终结论。',
              turnEnd: { reason: 'completed', time: 3000 },
            }),
          ]
          expect(turnResponseText(items)).toBe('我查一下这个名字。\n\n查到了，这是最终结论。')
          const segments = processSegments(items)
          const lastResponseIndex = segments.map(s => s.kind).lastIndexOf('response')
          expect(segments.map(s => s.kind)).toEqual(['activity', 'response', 'activity', 'response'])
          expect(shouldShowTurnResponseActions({
            segmentIndex: 1, lastResponseIndex, turnEnded: true, hasActiveItem: false, isTurnRunning: false,
          })).toBe(false)
          expect(shouldShowTurnResponseActions({
            segmentIndex: 3, lastResponseIndex, turnEnded: true, hasActiveItem: false, isTurnRunning: false,
          })).toBe(true)
        },
      },
      {
        name: 'in-flight multi-step turn (including Codex mid-turn preamble) suppresses footer before and during tools',
        run: () => {
          expect(shouldShowTurnResponseActions({
            segmentIndex: 1, lastResponseIndex: 1, turnEnded: false, hasActiveItem: false, isTurnRunning: true,
          })).toBe(false)
          expect(shouldShowTurnResponseActions({
            segmentIndex: 1, lastResponseIndex: 1, turnEnded: false, hasActiveItem: true, isTurnRunning: true,
          })).toBe(false)
        },
      },
      {
        name: 'completed turn ending with tool after text still shows actions on its final response',
        run: () => {
          expect(shouldShowTurnResponseActions({
            segmentIndex: 1, lastResponseIndex: 1, turnEnded: true, hasActiveItem: false, isTurnRunning: false,
          })).toBe(true)
        },
      },
      {
        name: 'historical turn without turnEnd shows actions only on its final response when idle',
        run: () => {
          expect(shouldShowTurnResponseActions({
            segmentIndex: 1, lastResponseIndex: 3, turnEnded: false, hasActiveItem: false, isTurnRunning: false,
          })).toBe(false)
          expect(shouldShowTurnResponseActions({
            segmentIndex: 3, lastResponseIndex: 3, turnEnded: false, hasActiveItem: false, isTurnRunning: false,
          })).toBe(true)
        },
      },
    ])
  })

  it('aggregates usage across folded Harness steps (including silent tool-only steps) and reconciles Harness vs ACP uncached input', async () => {
    await runScenarios([
      {
        name: 'returns undefined when no assistant step carries usage',
        run: () => {
          expect(aggregateTurnUsage([assistant('a1', { text: 'hi' }), tool('t1')])).toBeUndefined()
        },
      },
      {
        name: 'returns the original usage object for a single-step turn',
        run: () => {
          const stepUsage = { inputTokens: 1000, outputTokens: 200, totalTokens: 1200 }
          expect(aggregateTurnUsage([assistant('a1', { text: 'hi', usage: stepUsage })])).toBe(stepUsage)
        },
      },
      {
        name: 'foldHistory retains silent tool-only step usage without rendering a visible message, and breakdown equals totalTokens even under high cache hit',
        run: () => {
          const folded = foldHistory([
            event('turn/start', 1, { turn: 1 }),
            event('assistant/message', 2, {
              turn: 1,
              step: 1,
              message: {
                id: 'a-step-1',
                content: [
                  { type: 'reasoning', text: '先检查工具环境' },
                  { type: 'text', text: '我查一下这个名字。' },
                ],
              },
              usage: { inputTokens: 2_000, cacheReadTokens: 40_000, cacheWriteTokens: 0, outputTokens: 600, reasoningTokens: 400, totalTokens: 42_600 },
            }),
            event('tool/call', 3, { turn: 1, step: 1, callId: 'c1', toolName: 'run_command', toolKey: 'run_command', arguments: '{}' }),
            event('tool/result', 4, { turn: 1, step: 1, callId: 'c1', toolName: 'run_command', toolKey: 'run_command', result: { ok: true } }),
            // Step 2: silent tool-only step with no visible text or reasoning, carrying LLM usage.
            event('assistant/message', 5, {
              turn: 1,
              step: 2,
              message: { id: 'a-step-2-silent', content: [{ type: 'tool-call', callId: 'c2' }] },
              usage: { inputTokens: 500, cacheReadTokens: 45_000, cacheWriteTokens: 200, outputTokens: 300, totalTokens: 46_000 },
            }),
            event('tool/call', 6, { turn: 1, step: 2, callId: 'c2', toolName: 'web_search', toolKey: 'web_search', arguments: '{}' }),
            event('tool/result', 7, { turn: 1, step: 2, callId: 'c2', toolName: 'web_search', toolKey: 'web_search', result: { ok: true } }),
            event('assistant/message', 8, {
              turn: 1,
              step: 3,
              message: { id: 'a-step-3', content: [{ type: 'text', text: '查到了。' }] },
              usage: { inputTokens: 1_500, cacheReadTokens: 50_000, cacheWriteTokens: 0, outputTokens: 900, totalTokens: 52_400 },
            }),
            event('turn/end', 9, { turn: 1, reason: { kind: 'completed' } }),
          ], 's1', true)

          const silentLedger = folded.find(item => item.id === 'a-step-2-silent')
          expect(silentLedger).toMatchObject({ kind: 'message', usageOnly: true })
          const visible = folded.filter(item => !(item.kind === 'message' && item.usageOnly === true))
          expect(visible.some(item => item.id === 'a-step-2-silent')).toBe(false)

          const turnUsage = aggregateTurnUsageByTurn(folded).get('1')
          expect(turnUsage).toEqual({
            inputTokens: 4_000,
            cacheReadTokens: 135_000,
            cacheWriteTokens: 200,
            outputTokens: 1_800,
            reasoningTokens: 400,
            totalTokens: 141_000,
          })
          // High cache hit (cacheReadTokens 135,000 >> inputTokens 4,000): uncachedInput must NOT clamp to 0.
          const uncached = resolveUncachedInputTokens(turnUsage!)
          expect(uncached).toBe(4_000)
          expect(uncached + (turnUsage!.cacheReadTokens ?? 0) + (turnUsage!.cacheWriteTokens ?? 0) + turnUsage!.outputTokens)
            .toBe(turnUsage!.totalTokens)
        },
      },
      {
        name: 'does not synthesize totalTokens when any step omits it (V3 partial cache fields)',
        run: () => {
          const folded = foldHistory([
            event('assistant/message', 1, {
              turn: 1,
              step: 1,
              message: { id: 'v3-1', content: [{ type: 'text', text: 'step 1' }] },
              usage: { inputTokens: 4_200, outputTokens: 350, cacheReadTokens: 3_000 },
            }),
            event('assistant/message', 2, {
              turn: 1,
              step: 2,
              message: { id: 'v3-2', content: [{ type: 'text', text: 'step 2' }] },
              usage: { inputTokens: 1_000, outputTokens: 250, cacheReadTokens: 4_000, cacheWriteTokens: 0, totalTokens: 5_250 },
            }),
          ], 's1')
          const turnUsage = aggregateTurnUsageByTurn(folded).get('1')
          expect(turnUsage).toEqual({
            inputTokens: 5_200,
            outputTokens: 600,
            cacheReadTokens: 7_000,
            cacheWriteTokens: 0,
          })
          expect(turnUsage).not.toHaveProperty('totalTokens')
          expect(resolveUncachedInputTokens(turnUsage!)).toBe(5_200)
        },
      },
      {
        name: 'ACP inclusive inputTokens resolves uncachedInput so breakdown sums to totalTokens',
        run: () => {
          const sid = 'antigravity:s1'
          let items = applyCursorFrame([], sid, {
            streamId: 's',
            frame: {
              method: 'session/update',
              params: { sessionId: 's1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Done' } } },
            },
          })
          items = applyCursorFrame(items, sid, {
            streamId: 's',
            frame: {
              method: 'session/update',
              params: {
                sessionId: 's1',
                update: {
                  sessionUpdate: 'prompt_completed',
                  stopReason: 'end_turn',
                  usage: { inputTokens: 120, outputTokens: 30, cachedReadTokens: 20, cachedWriteTokens: 5, thoughtTokens: 10, totalTokens: 150 },
                },
              },
            },
          })
          const msg = items.find((item): item is ChatMessage => item.kind === 'message' && item.role === 'assistant')
          expect(msg?.usage).toBeDefined()
          const uncached = resolveUncachedInputTokens(msg!.usage!)
          expect(uncached).toBe(95)
          expect(uncached + (msg!.usage!.cacheReadTokens ?? 0) + (msg!.usage!.cacheWriteTokens ?? 0) + msg!.usage!.outputTokens)
            .toBe(msg!.usage!.totalTokens)
        },
      },
    ])
  })

  it('classifies AGY tool names and extracts PascalCase tool details', () => {
    const cases: Array<{ name: string; args: Record<string, unknown>; activity: ReturnType<typeof toolActivity>; detail: string }> = [
      { name: 'replace_file_content', args: { TargetFile: 'src/app.ts' }, activity: 'edit', detail: 'src/app.ts' },
      { name: 'multi_replace_file_content', args: { TargetFile: 'src/lib.ts' }, activity: 'edit', detail: 'src/lib.ts' },
      { name: 'write_to_file', args: { TargetFile: 'src/new.ts' }, activity: 'write', detail: 'src/new.ts' },
      { name: 'grep_search', args: { Query: 'handleCursorFrame', SearchPath: 'packages/app-core' }, activity: 'search', detail: 'handleCursorFrame' },
      { name: 'find_by_name', args: { Pattern: '*.tsx', SearchPath: 'packages/app-core' }, activity: 'search', detail: '*.tsx' },
      { name: 'list_dir', args: { DirectoryPath: 'packages/app-core/src' }, activity: 'search', detail: 'packages/app-core/src' },
      { name: 'view_file_outline', args: { AbsolutePath: 'src/index.ts' }, activity: 'read', detail: 'src/index.ts' },
      { name: 'view_code_item', args: { AbsolutePath: 'src/index.ts' }, activity: 'read', detail: 'src/index.ts' },
      { name: 'search_web', args: { Query: 'expo sdk 57' }, activity: 'webSearch', detail: 'expo sdk 57' },
      { name: 'read_url_content', args: { Url: 'https://example.invalid/docs' }, activity: 'webFetch', detail: 'https://example.invalid/docs' },
      { name: 'browser_subagent', args: { TaskName: 'Verify page' }, activity: 'subagents', detail: 'Verify page' },
      { name: 'task_boundary', args: { TaskName: 'Implement fix' }, activity: 'plan', detail: 'Implement fix' },
      { name: 'update_steps', args: { TaskName: 'Run tests' }, activity: 'plan', detail: 'Run tests' },
      { name: 'ask_question', args: { question: 'Proceed?' }, activity: 'questions', detail: 'Proceed?' },
      { name: 'run_command', args: { CommandLine: 'pnpm test' }, activity: 'commands', detail: 'pnpm test' },
    ]
    for (const c of cases) {
      const item: ToolActivity = {
        kind: 'tool',
        id: `t-${c.name}`,
        sessionId: 'antigravity:s1',
        toolName: c.name,
        toolKey: c.name,
        arguments: JSON.stringify(c.args),
        state: 'finished',
        createdAt: 1000,
      }
      expect(toolActivity(item)).toBe(c.activity)
      expect(processDetail(item)).toBe(c.detail)
    }
  })

  it('formats processSummary consistently and pluralizes English activity copy', () => {
    const counts = new Map<ProcessActivity, number>([
      ['read', 2],
      ['search', 1],
      ['commands', 3],
    ])
    const summary = processSummary(counts)
    expect(summary).toContain('× 2')
    expect(summary).toContain('× 3')
    expect(summary).not.toContain('× 1')

    expect(enUS.chat.failed).toBe('Failed')
    expect(enUS.chatProcess.toolCallCount(1)).toBe('1 tool call')
    expect(enUS.chatProcess.toolCallCount(7)).toBe('7 tool calls')
    expect(enUS.chatProcess.failedCount(1)).toBe('1 failed')
    expect(enUS.chatProcess.failedCount(3)).toBe('3 failed')
    expect(enUS.chatProcess.completedRatio(6, 7)).toBe('6/7 completed')
    expect(enUS.chatProcess.activityCounts.read(1)).toBe('1 file read')
    expect(enUS.chatProcess.activityCounts.read(2)).toBe('2 file reads')
    expect(enUS.chatProcess.activityCounts.commands(1)).toBe('1 command')
    expect(enUS.chatProcess.activityCounts.commands(4)).toBe('4 commands')
    expect(enUS.chatProcess.activityCounts.edit(1)).toBe('1 file edit')
    expect(enUS.chatProcess.activityCounts.edit(3)).toBe('3 file edits')
  })

  it('reuses projected response and reasoning views until their source item changes', () => {
    const response = assistant('a1', { text: 'streamed reply' })
    const first = processSegments([response])[0]
    const repeated = processSegments([response])[0]
    expect(first?.kind).toBe('response')
    if (first?.kind !== 'response' || repeated?.kind !== 'response') return
    expect(repeated.item).toBe(first.item)

    const updated = assistant('a1', { text: 'streamed reply with more' })
    const next = processSegments([updated])[0]
    expect(next?.kind).toBe('response')
    if (next?.kind !== 'response') return
    expect(next.item).not.toBe(first.item)

    const reasoning = assistant('a2', { reasoning: 'thinking', text: '' })
    const firstActivity = processSegments([reasoning])[0]
    const repeatedActivity = processSegments([reasoning])[0]
    expect(firstActivity?.kind).toBe('activity')
    if (firstActivity?.kind !== 'activity' || repeatedActivity?.kind !== 'activity') return
    expect(repeatedActivity.items[0]).toBe(firstActivity.items[0])
  })

  it('does not retain stale Codex tool images in a reused response view', () => {
    const response = assistant('a1', { text: 'final answer', sessionId: 'codex:t1' })
    const baseTool: ToolActivity = { ...tool('t1', 'finished'), sessionId: 'codex:t1' }
    const imageA = { attachmentId: 'image-a', mediaType: 'image/png' }
    const imageB = { attachmentId: 'image-b', mediaType: 'image/png' }
    const responseImages = (items: ChatItem[]) => {
      const segment = processSegments(items).findLast(entry => entry.kind === 'response')
      return segment?.kind === 'response' ? segment.item.images : undefined
    }

    const first = responseImages([response, { ...baseTool, images: [imageA] }])
    expect(first?.map(image => image.attachmentId)).toEqual(['image-a'])
    expect(responseImages([response])).toBeUndefined()
    expect(first?.map(image => image.attachmentId)).toEqual(['image-a'])
    expect(responseImages([response, { ...baseTool, images: [imageB] }])?.map(image => image.attachmentId))
      .toEqual(['image-b'])
  })
})

it('keeps turn totals stable through text deltas and invalidates on silent usage, reassignment and removal', () => {
  const select = createTurnUsageSelector()
  const usage = { inputTokens: 10, outputTokens: 1 }
  const answer = assistant('a', { usage })
  const first = select([answer])
  expect(select([{ ...answer, text: 'next', usage: { ...usage } }])).toBe(first)
  const silent = assistant('b', { usageOnly: true, usage })
  expect(select([answer, silent]).get('1')?.inputTokens).toBe(20)
  expect(select([answer, { ...silent, turn: '2' }]).get('2')).toEqual(usage)
  expect(select([{ ...answer, usage: { ...usage, outputTokens: 3 } }]).get('1')?.outputTokens).toBe(3)
  expect(select([]).size).toBe(0)
  expect(first.get('1')).toEqual(usage)
})
