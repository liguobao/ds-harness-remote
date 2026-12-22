import { heartbeatMessageBody } from '../ui/heartbeat-message'
import type { ChatImage, ChatItem, ChatMessage, ToolActivity } from '../types'
import { commandDescription, isCommandTool } from '../lib/command-description'
import { hasVisibleMessageText } from '../state/event-reducer'
import { strings } from '../locales/i18n'

// Mirrors ui-chat/conversation-nodes/process-groups.ts: reasoning enters the
// pending activity group; every spoken reply flushes it before rendering.
export type ProcessSegment =
  | { kind: 'activity'; key: string; items: ChatItem[] }
  | { kind: 'response'; key: string; item: ChatMessage }

const responseViewCache = new WeakMap<ChatMessage, ChatMessage>()
const reasoningViewCache = new WeakMap<ChatMessage, ChatMessage>()

/** Keep projected rows referentially stable while their source item is unchanged. */
function responseView(item: ChatMessage): ChatMessage {
  const cached = responseViewCache.get(item)
  if (cached !== undefined) return cached
  const view = { ...item, reasoning: undefined }
  responseViewCache.set(item, view)
  return view
}

function reasoningView(item: ChatMessage): ChatMessage {
  const cached = reasoningViewCache.get(item)
  if (cached !== undefined) return cached
  const view = { ...item, text: '', images: undefined }
  reasoningViewCache.set(item, view)
  return view
}

/** Live frames identify imageView directly. History uses codex.image for both
 * operations, with a path argument only for reads. */
export function isCodexImageView(tool: ToolActivity): boolean {
  if (!tool.sessionId.startsWith('codex:')) return false
  if (tool.toolKey === 'codex.read_image') return true
  if (tool.toolKey !== 'codex.image' || !tool.arguments) return false
  try {
    return typeof JSON.parse(tool.arguments)?.path === 'string'
  } catch {
    return false
  }
}

export function processSegments(items: ChatItem[]): ProcessSegment[] {
  const segments: ProcessSegment[] = []
  const images: ChatImage[] = []
  const viewedAttachments = new Set<string>()
  let pending: ChatItem[] = []
  const flush = () => {
    if (pending.length > 0) segments.push({ kind: 'activity', key: `activity:${pending[0]!.id}`, items: pending })
    pending = []
  }
  for (const item of items) {
    if (item.kind !== 'message' || item.role !== 'assistant') {
      if (item.kind === 'tool' && item.images?.length && item.sessionId.startsWith('codex:')) {
        if (isCodexImageView(item)) {
          // History may also mirror inline tool attachments on the final reply.
          for (const image of item.images) {
            if (image.attachmentId) viewedAttachments.add(image.attachmentId)
          }
        } else {
          images.push(...item.images)
        }
      }
      pending.push(item)
      continue
    }
    if (hasVisibleMessageText(item.reasoning ?? '')) pending.push(reasoningView(item))
    if (hasVisibleMessageText(item.text) || (item.images?.length ?? 0) > 0) {
      flush()
      segments.push({ kind: 'response', key: `response:${item.id}`, item: responseView(item) })
    }
  }
  flush()
  // A live Codex tool and the following reply often arrive in separate batches.
  // Project at turn scope so changing the final reply never mutates stored rows.
  if (images.length || viewedAttachments.size) {
    const response = segments.findLast(segment => segment.kind === 'response')
    if (response?.kind === 'response') {
      const merged = (response.item.images ?? []).filter(image =>
        !image.attachmentId || !viewedAttachments.has(image.attachmentId))
      for (const image of images) {
        if (!merged.some(existing => image.attachmentId ? image.attachmentId === existing.attachmentId : image.uri === existing.uri)) merged.push(image)
      }
      // `response.item` may be the cached projection shared with earlier
      // renders. Build a fresh row instead of mutating its images in place,
      // so removing/replacing a Codex tool image is reflected.
      response.item = { ...response.item, images: merged.length ? merged : undefined }
    }
  }
  return segments
}

/** Use one visible process section so a user row always bounds the copied reply. */
function turnResponses(items: readonly ChatItem[]): ChatMessage[] {
  const parts: ChatMessage[] = []
  for (const item of items) {
    if (item.kind === 'message' && item.role === 'assistant' && hasVisibleMessageText(item.text)) {
      parts.push(item)
    }
  }
  return parts
}

export function turnResponseText(items: readonly ChatItem[]): string {
  return turnResponses(items).map(item => item.text).join('\n\n')
}

/** Resolve lazily on long press. Rendered responses are copies of the stored messages. */
export function turnSelectionParts(items: readonly ChatItem[], messageId: string) {
  const responses = turnResponses(items)
  return {
    parts: responses.map(item => heartbeatMessageBody(item.text, 'assistant') ?? item.text),
    index: responses.findIndex(item => item.id === messageId),
  }
}

/**
 * Only the final response of a settled turn owns the turn footer (copy,
 * branch, turn usage, timestamp). Rendering it on intermediate preamble text
 * before tool calls visually splits one turn into two conversations.
 */
export function shouldShowTurnResponseActions(options: {
  segmentIndex: number
  lastResponseIndex: number
  turnEnded: boolean
  hasActiveItem: boolean
  isTurnRunning: boolean
}): boolean {
  if (options.segmentIndex !== options.lastResponseIndex) return false
  if (options.turnEnded) return true
  return !options.isTurnRunning && !options.hasActiveItem
}

export function isActiveChatItem(item: ChatItem): boolean {
  if (item.turnEnd !== undefined) return false
  if (item.kind === 'message') return item.streaming === true
  if (item.kind === 'tool') return item.state === 'running'
  if (item.kind === 'approval' || item.kind === 'question') return item.outcome === undefined
  return false
}

/**
 * Resolve uncached input tokens consistently across Harness and ACP payloads.
 * Native Harness reports `inputTokens` excluding cached prompt tokens
 * (`totalTokens >= inputTokens + cacheRead + cacheWrite + outputTokens`), while
 * ACP reports `inputTokens` inclusive of cached tokens (`totalTokens < sum`).
 */
export function resolveUncachedInputTokens(usage: NonNullable<ChatMessage['usage']>): number {
  const cacheRead = usage.cacheReadTokens ?? 0
  const cacheWrite = usage.cacheWriteTokens ?? 0
  const additiveTotal = usage.inputTokens + cacheRead + cacheWrite + usage.outputTokens
  if (usage.totalTokens !== undefined && usage.totalTokens < additiveTotal) {
    return Math.max(0, usage.inputTokens - cacheRead - cacheWrite)
  }
  return usage.inputTokens
}

/** Value comparison for memoized turn-level usage props. */
export function sameUsage(a: ChatMessage['usage'], b: ChatMessage['usage']): boolean {
  if (a === b) return true
  if (a === undefined || b === undefined) return false
  return a.inputTokens === b.inputTokens
    && a.outputTokens === b.outputTokens
    && a.totalTokens === b.totalTokens
    && a.cacheReadTokens === b.cacheReadTokens
    && a.cacheWriteTokens === b.cacheWriteTokens
    && a.reasoningTokens === b.reasoningTokens
}

/** Aggregate per-step LLM usage across every assistant message in one turn. */
export function aggregateTurnUsage(items: readonly ChatItem[]): ChatMessage['usage'] {
  const usages: NonNullable<ChatMessage['usage']>[] = []
  for (const item of items) {
    if (item.kind === 'message' && item.role === 'assistant' && !item.context && item.usage !== undefined) {
      usages.push(item.usage)
    }
  }
  if (usages.length === 0) return undefined
  if (usages.length === 1) return usages[0]

  let inputTokens = 0
  let outputTokens = 0
  let totalTokens = 0
  let allHaveTotalTokens = true
  let cacheReadTokens = 0
  let hasCacheRead = false
  let cacheWriteTokens = 0
  let hasCacheWrite = false
  let reasoningTokens = 0
  let hasReasoning = false

  for (const usage of usages) {
    inputTokens += usage.inputTokens
    outputTokens += usage.outputTokens
    if (usage.cacheReadTokens !== undefined) {
      cacheReadTokens += usage.cacheReadTokens
      hasCacheRead = true
    }
    if (usage.cacheWriteTokens !== undefined) {
      cacheWriteTokens += usage.cacheWriteTokens
      hasCacheWrite = true
    }
    if (usage.reasoningTokens !== undefined) {
      reasoningTokens += usage.reasoningTokens
      hasReasoning = true
    }
    if (usage.totalTokens !== undefined) {
      totalTokens += usage.totalTokens
    } else {
      allHaveTotalTokens = false
    }
  }

  return {
    inputTokens,
    outputTokens,
    ...(allHaveTotalTokens ? { totalTokens } : {}),
    ...(hasCacheRead ? { cacheReadTokens } : {}),
    ...(hasCacheWrite ? { cacheWriteTokens } : {}),
    ...(hasReasoning ? { reasoningTokens } : {}),
  }
}

/**
 * Aggregate per-turn usage from raw session messages (including silent
 * tool-only `usageOnly` assistant steps filtered out of the visible transcript).
 */
export function aggregateTurnUsageByTurn(items: readonly ChatItem[]): Map<string, NonNullable<ChatMessage['usage']>> {
  const byTurn = new Map<string, ChatItem[]>()
  for (const item of items) {
    if (item.kind !== 'message' || item.role !== 'assistant' || item.context || item.usage === undefined) continue
    const turn = item.turn ?? item.replyGroup
    if (turn === undefined) continue
    let bucket = byTurn.get(turn)
    if (bucket === undefined) {
      bucket = []
      byTurn.set(turn, bucket)
    }
    bucket.push(item)
  }
  const aggregated = new Map<string, NonNullable<ChatMessage['usage']>>()
  for (const [turn, bucket] of byTurn) {
    const usage = aggregateTurnUsage(bucket)
    if (usage !== undefined) aggregated.set(turn, usage)
  }
  return aggregated
}

/** Keep FlatList's render callback stable when only reply text changes. */
export function createTurnUsageSelector() {
  let previous: Pick<ChatMessage, 'turn' | 'usage'>[] = []
  let totals = new Map<string, NonNullable<ChatMessage['usage']>>()
  return (items: readonly ChatItem[]) => {
    let index = 0
    for (const item of items) {
      if (item.kind !== 'message' || item.role !== 'assistant' || item.context || !item.usage) continue
      const old = previous[index]
      if (!old || (item.turn ?? item.replyGroup) !== old.turn || !sameUsage(item.usage, old.usage)) {
        index = -1
        break
      }
      index++
    }
    if (index !== previous.length) {
      totals = aggregateTurnUsageByTurn(items)
      previous = []
      for (const item of items) {
        if (item.kind === 'message' && item.role === 'assistant' && !item.context && item.usage) {
          previous.push({ turn: item.turn ?? item.replyGroup, usage: item.usage })
        }
      }
    }
    return totals
  }
}

export type ProcessActivity = 'thinking' | 'read' | 'readImage' | 'write' | 'search' | 'edit' | 'commands'
  | 'code' | 'webSearch' | 'webFetch' | 'subagents' | 'plan' | 'questions' | 'tools'

/** Official ui-chat/process-activity.ts categories, retaining display-title fallbacks for old Hosts. */
export function toolActivity(tool: ToolActivity): ProcessActivity {
  const name = (tool.toolKey ?? tool.toolName).toLowerCase().split(/[./]/).at(-1)!
  if (['read', 'view_file', 'read_file', 'view_file_outline', 'view_code_item'].includes(name)) return 'read'
  if (name === 'str_replace_editor') {
    try {
      const command = JSON.parse(tool.arguments ?? '{}').command
      return command === 'view' ? 'read' : command === 'create' ? 'write' : 'edit'
    } catch { return 'tools' }
  }
  if (name === 'read_image' || isCodexImageView(tool)) return 'readImage'
  if (['grep', 'glob', 'grep_search', 'find_by_name', 'list_dir'].includes(name) || name.endsWith('_inspect')) return 'search'
  if (['write', 'write_file', 'write_to_file'].includes(name)) return 'write'
  if (['edit', 'edit_file', 'apply_patch', 'patch', 'replace_file_content', 'multi_replace_file_content'].includes(name)) return 'edit'
  if (isCommandTool(tool.toolKey ?? tool.toolName)) return 'commands'
  if (name === 'run_code') return 'code'
  if (name === 'web_search' || name === 'search_web') return 'webSearch'
  if (name === 'web_fetch' || name === 'read_url_content') return 'webFetch'
  if (name === 'subagent' || name === 'browser_subagent' || name.startsWith('subagent_')) return 'subagents'
  if (['todo_write', 'create_goal', 'update_goal', 'get_goal', 'task_boundary', 'update_steps'].includes(name)) return 'plan'
  if (['ask_user_question', 'request_user_input', 'ask_question'].includes(name)) return 'questions'
  if (tool.toolKey === undefined && /运行命令|run command|shell|bash/i.test(name)) return 'commands'
  return 'tools'
}

const processDetailCache = new WeakMap<ToolActivity, { value: string | undefined }>()

/** Tool items are immutable between updates; reuse the parsed one-line detail. */
export function processDetail(tool: ToolActivity): string | undefined {
  const cached = processDetailCache.get(tool)
  if (cached !== undefined) return cached.value
  const value = computeProcessDetail(tool)
  processDetailCache.set(tool, { value })
  return value
}

function computeProcessDetail(tool: ToolActivity): string | undefined {
  const normalize = (value: unknown): string => {
    const text = typeof value === 'string' ? value
      : Array.isArray(value) && value.every(item => typeof item === 'string') ? value.join(', ') : ''
    const chars = Array.from(text.replace(/\s+/g, ' ').trim())
    return chars.length <= 160 ? chars.join('') : `${chars.slice(0, 159).join('').trimEnd()}…`
  }
  if (tool.summary?.trim() && !tool.summary.trim().startsWith('{')) return normalize(tool.summary)
  try {
    const args: unknown = JSON.parse(tool.arguments ?? tool.summary ?? '')
    if (args !== null && typeof args === 'object') {
      if (
        (tool.toolName === 'todo_write' || (tool.toolKey ?? '').endsWith('todo_write')) &&
        Array.isArray((args as Record<string, unknown>).todos)
      ) {
        const rawTodos = (args as { todos: unknown[] }).todos
        const validTodos = rawTodos.filter((t): t is { content?: string; status?: string } => typeof t === 'object' && t !== null)
        const done = validTodos.filter(t => t.status === 'completed').length
        const total = validTodos.length
        const active = validTodos.find(t => t.status === 'in_progress')?.content
        return active ? `${done}/${total} · ${normalize(active)}` : `${done}/${total}`
      }
      const description = commandDescription(args)
      if (description !== undefined && ('command' in args || 'cmd' in args || 'CommandLine' in args)) return normalize(description)
      for (const key of ['title', 'description', 'objective', 'task', 'task_name', 'TaskName', 'name', 'question', 'questions', 'prompt',
        'message', 'command', 'cmd', 'CommandLine', 'queries', 'query', 'Query', 'pattern', 'Pattern', 'url', 'Url', 'uri',
        'file_path', 'path', 'target', 'TargetFile', 'AbsolutePath', 'DirectoryPath', 'SearchPath', 'action', 'status']) {
        const detail: unknown = Reflect.get(args, key)
        if (key === 'questions' && Array.isArray(detail)) {
          for (const question of detail) {
            const text = normalize(question !== null && typeof question === 'object' ? Reflect.get(question, 'question') : '')
            if (text !== '') return text
          }
        } else {
          const text = normalize(detail)
          if (text !== '') return text
        }
      }
    }
  } catch { /* Like Harness, partial arguments have no one-line task detail. */ }
  return undefined
}

/** ui-chat/step-process.ts title composition, including the shared Chinese prefix. */
export function completedProcessTitle(ranked: ProcessActivity[]): string {
  const copy = strings.chatProcess
  const labels = ranked.slice(0, 3).map(kind => copy.processActivity[kind].done)
  const first = labels[0]
  if (first === undefined) return copy.processActivity.thinking.done
  const second = labels[1]
  if (second === undefined) return first
  const continuation = (label: string) => label.charAt(0).toLowerCase() + label.slice(1)
  if (labels.length === 2) {
    const shared = copy.sharedPrefix !== '' && first.startsWith(copy.sharedPrefix) && second.startsWith(copy.sharedPrefix)
    return copy.joinTwo(first, continuation(shared ? second.slice(copy.sharedPrefix.length) : second))
  }
  return [first, ...labels.slice(1).map(continuation)].join(copy.join) + (ranked.length > 3 ? copy.more : '')
}

export function toolDisplayName(tool: ToolActivity): string {
  // Keep Host-provided titles; localize only the built-in raw tool keys.
  if (tool.toolKey !== undefined && tool.toolName !== tool.toolKey) return tool.toolName
  const names: Partial<Record<string, string>> = strings.chatProcess.toolTitles
  return names[tool.toolKey ?? tool.toolName] ?? tool.toolName
}

/** Counts tool invocations, never inferred numbers of affected files. */
export function processSummary(counts: ReadonlyMap<ProcessActivity, number>): string {
  const merged = new Map(counts)
  const edits = (merged.get('edit') ?? 0) + (merged.get('write') ?? 0)
  merged.delete('write')
  if (edits > 0) merged.set('edit', edits)
  const ranked = [...merged].sort((a, b) => b[1] - a[1])
  if (ranked.length === 0) return completedProcessTitle([])
  return ranked.map(([kind, count]) => {
    const label = strings.chatProcess.processActivity[kind].done
    return count > 1 ? `${label} × ${count}` : label
  }).join(' · ')
}
