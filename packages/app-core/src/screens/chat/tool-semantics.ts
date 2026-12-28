import type { ToolActivity } from '../../types'
import { commandDescription } from '../../lib/command-description'
import { processDetail, toolActivity, toolDisplayName, type ProcessActivity } from '../chat-process'
import { getActiveLanguage, strings } from '../../locales/i18n'

/**
 * Semantic presentation archetype for a tool call. Drives dedicated icons,
 * content layout, and active micro-motion instead of displaying raw tool keys
 * and flat argument dumps.
 */
export type ToolSemanticArchetype =
  | 'fileRead'
  | 'imageRead'
  | 'contentSearch'
  | 'fileFind'
  | 'terminal'
  | 'codeRun'
  | 'codeEdit'
  | 'fileWrite'
  | 'subagent'
  | 'plan'
  | 'web'
  | 'question'
  | 'generic'

export interface ToolDiffStats {
  added: number
  removed: number
}

export interface ToolPlanProgress {
  done: number
  total: number
  activeStep?: string
}

export interface ToolSemanticView {
  archetype: ToolSemanticArchetype
  activity: ProcessActivity
  /** Localized semantic action label (never raw snake_case when avoidable). */
  actionLabel: string
  /** High-emphasis focal target (filename, command, search query, agent task). */
  primaryTarget?: string
  /** Secondary muted context (parent directory, search scope, subagent role). */
  secondaryContext?: string
  /** Monospace flag for primary target (e.g. terminal command or search pattern). */
  primaryMonospace: boolean
  /** Compact metadata pill (e.g. `L1–120` line range, subagent badge). */
  metaBadge?: string
  /** Optional diff line delta for code edit / patch tools. */
  diffStats?: ToolDiffStats
  /** Optional plan/todo progress for checklist tools. */
  planProgress?: ToolPlanProgress
}

export interface ToolGroupProgress {
  total: number
  completed: number
  failed: number
  running: number
}

function parseArgumentsObject(tool: ToolActivity): Record<string, unknown> | undefined {
  const raw = tool.arguments ?? tool.summary
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  if (!trimmed.startsWith('{')) return undefined
  try {
    const parsed: unknown = JSON.parse(trimmed)
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
  } catch {
    // Partial streaming JSON arguments fall back cleanly to summary/detail.
  }
  return undefined
}

function readStringField(obj: Record<string, unknown> | undefined, keys: readonly string[]): string | undefined {
  if (obj === undefined) return undefined
  for (const key of keys) {
    const value = obj[key]
    if (typeof value === 'string') {
      const normalized = value.replace(/\s+/g, ' ').trim()
      if (normalized.length > 0) return normalized
    }
    if (Array.isArray(value) && value.length > 0 && value.every(item => typeof item === 'string')) {
      const joined = value.map(item => item.trim()).filter(Boolean).join(', ')
      if (joined.length > 0) return joined
    }
  }
  return undefined
}

function readNumberField(obj: Record<string, unknown> | undefined, keys: readonly string[]): number | undefined {
  if (obj === undefined) return undefined
  for (const key of keys) {
    const value = obj[key]
    if (typeof value === 'number' && Number.isFinite(value)) return Math.floor(value)
  }
  return undefined
}

function truncateText(text: string, maxChars: number): string {
  const chars = Array.from(text)
  if (chars.length <= maxChars) return text
  return `${chars.slice(0, Math.max(1, maxChars - 1)).join('').trimEnd()}…`
}

/**
 * Splits a POSIX or Windows file path into its focal basename and a compact
 * trailing parent path (up to 2 directory segments) for clean mobile hierarchy.
 */
export function splitDisplayPath(rawPath: string): { basename: string; parent?: string } {
  const cleaned = rawPath.trim().replace(/^file:\/\//i, '').replace(/\\/g, '/').replace(/\/+$/, '')
  if (cleaned.length === 0) return { basename: rawPath.trim() }
  const segments = cleaned.split('/').filter(Boolean)
  if (segments.length === 0) return { basename: cleaned }
  const basename = segments[segments.length - 1]!
  if (segments.length === 1) return { basename }
  const parentSegments = segments.slice(Math.max(0, segments.length - 3), segments.length - 1)
  const prefix = segments.length > 3 ? '…/' : ''
  return {
    basename,
    parent: `${prefix}${parentSegments.join('/')}`,
  }
}

function countLines(text: string): number {
  if (text.length === 0) return 0
  return text.split(/\r?\n/).length
}

/**
 * Estimates added/removed line counts from structured edit/patch tool arguments
 * so code-edit rows can render compact `+N -M` badges like Claude Code & Linear.
 */
export function extractEditDiffStats(args: Record<string, unknown> | undefined): ToolDiffStats | undefined {
  if (args === undefined) return undefined

  // 1. Single replacement pair (`old_string`/`new_string`, `TargetContent`/`ReplacementContent`, `old_str`/`new_str`)
  const oldStr = typeof args.old_string === 'string' ? args.old_string
    : typeof args.TargetContent === 'string' ? args.TargetContent
      : typeof args.old_str === 'string' ? args.old_str
        : undefined
  const newStr = typeof args.new_string === 'string' ? args.new_string
    : typeof args.ReplacementContent === 'string' ? args.ReplacementContent
      : typeof args.new_str === 'string' ? args.new_str
        : undefined
  if (oldStr !== undefined || newStr !== undefined) {
    const added = newStr !== undefined ? countLines(newStr) : 0
    const removed = oldStr !== undefined ? countLines(oldStr) : 0
    if (added > 0 || removed > 0) return { added, removed }
  }

  // 2. Multi-chunk replacements (`ReplacementChunks` / `edits`)
  const chunks = Array.isArray(args.ReplacementChunks) ? args.ReplacementChunks
    : Array.isArray(args.edits) ? args.edits
      : undefined
  if (chunks !== undefined) {
    let added = 0
    let removed = 0
    for (const chunk of chunks) {
      if (chunk === null || typeof chunk !== 'object') continue
      const c = chunk as Record<string, unknown>
      const chunkOld = typeof c.TargetContent === 'string' ? c.TargetContent
        : typeof c.old_string === 'string' ? c.old_string
          : typeof c.old_str === 'string' ? c.old_str : ''
      const chunkNew = typeof c.ReplacementContent === 'string' ? c.ReplacementContent
        : typeof c.new_string === 'string' ? c.new_string
          : typeof c.new_str === 'string' ? c.new_str : ''
      removed += countLines(chunkOld)
      added += countLines(chunkNew)
    }
    if (added > 0 || removed > 0) return { added, removed }
  }

  // 3. Unified diff / patch text (`patch` / `input` / `diff`)
  const patchText = typeof args.patch === 'string' ? args.patch
    : typeof args.diff === 'string' ? args.diff
      : typeof args.input === 'string' && args.input.includes('@@') ? args.input
        : undefined
  if (patchText !== undefined) {
    let added = 0
    let removed = 0
    for (const line of patchText.split(/\r?\n/)) {
      if (line.startsWith('+++') || line.startsWith('---')) continue
      if (line.startsWith('+')) added += 1
      else if (line.startsWith('-')) removed += 1
    }
    if (added > 0 || removed > 0) return { added, removed }
  }

  // 4. File write content (`content` / `Content` / `file_text`)
  const content = typeof args.content === 'string' ? args.content
    : typeof args.Content === 'string' ? args.Content
      : typeof args.file_text === 'string' ? args.file_text
        : undefined
  if (content !== undefined) {
    const added = countLines(content)
    if (added > 0) return { added, removed: 0 }
  }

  return undefined
}

/**
 * Converts unlocalized raw snake_case or dotted tool identifiers into clean
 * human-readable titles when no localized title is available.
 */
export function humanizeToolKey(raw: string): string {
  const leaf = raw.trim().split(/[./:]/).at(-1) ?? raw.trim()
  if (!/^[a-z0-9_-]+$/i.test(leaf) || (!leaf.includes('_') && !leaf.includes('-'))) {
    return raw.trim()
  }
  return leaf
    .split(/[_-]+/)
    .filter(Boolean)
    .map((part, index) => (index === 0 ? part.charAt(0).toUpperCase() + part.slice(1) : part))
    .join(' ')
}

function classifyArchetype(tool: ToolActivity, activity: ProcessActivity): ToolSemanticArchetype {
  const leaf = (tool.toolKey ?? tool.toolName).toLowerCase().split(/[./]/).at(-1) ?? ''
  switch (activity) {
    case 'read': return 'fileRead'
    case 'readImage': return 'imageRead'
    case 'search':
      return ['glob', 'find_by_name', 'list_dir'].includes(leaf) ? 'fileFind' : 'contentSearch'
    case 'commands': return 'terminal'
    case 'code': return 'codeRun'
    case 'edit': return 'codeEdit'
    case 'write': return 'fileWrite'
    case 'subagents': return 'subagent'
    case 'plan': return 'plan'
    case 'webSearch':
    case 'webFetch':
      return 'web'
    case 'questions': return 'question'
    default: return 'generic'
  }
}

function resolveSemanticActionLabel(tool: ToolActivity, activity: ProcessActivity): string {
  const copy = strings.chatProcess
  const phase = tool.state === 'running' ? 'running' : 'done'
  if (tool.state !== 'failed' && activity !== 'tools' && activity !== 'thinking') {
    const activityCopy = copy.processActivity[activity]
    if (activityCopy !== undefined) {
      return activityCopy[phase]
    }
  }
  const displayName = toolDisplayName(tool)
  const rawKey = tool.toolKey ?? tool.toolName
  // If toolDisplayName just echoed a raw snake_case key, humanize it cleanly.
  if (displayName === rawKey) {
    return humanizeToolKey(displayName)
  }
  return displayName
}

function extractLineRangeBadge(args: Record<string, unknown> | undefined): string | undefined {
  if (args === undefined) return undefined
  const start = readNumberField(args, ['StartLine', 'start_line', 'startLine', 'offset'])
  const end = readNumberField(args, ['EndLine', 'end_line', 'endLine'])
  const limit = readNumberField(args, ['limit', 'line_count'])
  if (start !== undefined && end !== undefined && end >= start) {
    return `L${start}–${end}`
  }
  if (start !== undefined && limit !== undefined && limit > 0) {
    return `L${start}–${start + limit - 1}`
  }
  if (start !== undefined) {
    return `L${start}+`
  }
  return undefined
}

function extractCompactHost(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl)
    const path = parsed.pathname && parsed.pathname !== '/' ? truncateText(parsed.pathname, 28) : ''
    return `${parsed.host}${path}`
  } catch {
    return truncateText(rawUrl, 48)
  }
}

const toolSemanticViewCache = new WeakMap<ToolActivity, { language: string; view: ToolSemanticView }>()

/**
 * Produces a structured, tool-personalized presentation model for any
 * `ToolActivity`, replacing raw tool names and flat argument dumps with
 * semantic actions, focal targets, secondary context, and inline metadata.
 * Memoized by tool item reference; streaming rebuilds reuse unchanged items.
 */
export function extractToolSemanticView(tool: ToolActivity): ToolSemanticView {
  const language = getActiveLanguage()
  const cached = toolSemanticViewCache.get(tool)
  if (cached !== undefined && cached.language === language) return cached.view
  const view = buildToolSemanticView(tool)
  toolSemanticViewCache.set(tool, { language, view })
  return view
}

function buildToolSemanticView(tool: ToolActivity): ToolSemanticView {
  const activity = toolActivity(tool)
  const archetype = classifyArchetype(tool, activity)
  const args = parseArgumentsObject(tool)
  const fallbackDetail = processDetail(tool)
  const actionLabel = resolveSemanticActionLabel(tool, activity)

  if (archetype === 'fileRead' || archetype === 'imageRead') {
    const rawPath = readStringField(args, ['AbsolutePath', 'file_path', 'path', 'TargetFile', 'filename', 'target'])
      ?? fallbackDetail
    if (rawPath !== undefined) {
      const { basename, parent } = splitDisplayPath(rawPath)
      return {
        archetype,
        activity,
        actionLabel,
        primaryTarget: truncateText(basename, 48),
        secondaryContext: parent,
        primaryMonospace: false,
        metaBadge: extractLineRangeBadge(args),
      }
    }
    return { archetype, activity, actionLabel, primaryMonospace: false }
  }

  if (archetype === 'codeEdit' || archetype === 'fileWrite') {
    const rawPath = readStringField(args, ['TargetFile', 'file_path', 'path', 'AbsolutePath', 'filename', 'target'])
      ?? fallbackDetail
    const diffStats = extractEditDiffStats(args)
    if (rawPath !== undefined) {
      const { basename, parent } = splitDisplayPath(rawPath)
      return {
        archetype,
        activity,
        actionLabel,
        primaryTarget: truncateText(basename, 48),
        secondaryContext: parent,
        primaryMonospace: false,
        diffStats,
      }
    }
    return { archetype, activity, actionLabel, primaryMonospace: false, diffStats }
  }

  if (archetype === 'terminal' || archetype === 'codeRun') {
    const command = readStringField(args, [
      'command', // Harness, Kimi, OpenCode and Codex history. Pi's title is mapped here too.
      'cmd', // Generic shell alias.
      'CommandLine', // Antigravity (AGY) run_command.
      'script', 'code', // Script and code execution tools.
    ])
    const cwd = readStringField(args, ['cwd', 'workdir', 'working_directory', 'DirectoryPath'])
    // Codex projects the first command line into summary. Older Harness rows
    // may also carry the working directory there. Neither is explanatory text.
    const summary = tool.summary?.replace(/\s+/g, ' ').trim()
    const description = commandDescription(args)
      ?? ((tool.toolKey !== 'codex.command' || command !== undefined) && summary && !summary.startsWith('{')
        && summary !== cwd && summary !== command ? summary : undefined)
    const target = description ?? command ?? fallbackDetail
    const cwdLabel = cwd !== undefined ? splitDisplayPath(cwd).basename : undefined
    return {
      archetype,
      activity,
      actionLabel,
      primaryTarget: target !== undefined ? truncateText(target, 88) : undefined,
      secondaryContext: cwdLabel,
      primaryMonospace: description === undefined,
    }
  }

  if (archetype === 'contentSearch' || archetype === 'fileFind') {
    const pattern = readStringField(args, ['pattern', 'Pattern', 'query', 'Query', 'queries', 'glob', 'include'])
    const scope = readStringField(args, ['SearchPath', 'DirectoryPath', 'SearchDirectory', 'path', 'dir'])
    const scopeLabel = scope !== undefined
      ? (() => {
          const { basename, parent } = splitDisplayPath(scope)
          return parent !== undefined ? `${parent}/${basename}` : basename
        })()
      : undefined
    return {
      archetype,
      activity,
      actionLabel,
      primaryTarget: pattern !== undefined
        ? truncateText(pattern, 56)
        : scopeLabel ?? (fallbackDetail !== undefined ? truncateText(fallbackDetail, 56) : undefined),
      secondaryContext: pattern !== undefined ? scopeLabel : undefined,
      primaryMonospace: pattern !== undefined,
    }
  }

  if (archetype === 'subagent') {
    const role = readStringField(args, ['subagent_type', 'agent', 'role', 'name', 'TaskName', 'task_name'])
    const objective = readStringField(args, ['description', 'objective', 'task', 'prompt', 'title'])
      ?? fallbackDetail
    return {
      archetype,
      activity,
      actionLabel,
      primaryTarget: objective !== undefined ? truncateText(objective, 72) : role,
      secondaryContext: objective !== undefined && role !== undefined && role !== objective ? role : undefined,
      primaryMonospace: false,
      metaBadge: role !== undefined && objective !== undefined ? truncateText(role, 22) : undefined,
    }
  }

  if (archetype === 'plan') {
    const rawTodos = args !== undefined && Array.isArray(args.todos) ? args.todos : undefined
    if (rawTodos !== undefined) {
      const valid = rawTodos.filter(
        (entry): entry is { content?: string; status?: string } => entry !== null && typeof entry === 'object',
      )
      const total = valid.length
      if (total > 0) {
        const done = valid.filter(entry => entry.status === 'completed').length
        const activeStep = valid.find(entry => entry.status === 'in_progress')?.content?.trim()
        return {
          archetype,
          activity,
          actionLabel,
          primaryTarget: activeStep !== undefined ? truncateText(activeStep, 68) : undefined,
          primaryMonospace: false,
          metaBadge: `${done}/${total}`,
          planProgress: {
            done,
            total,
            activeStep,
          },
        }
      }
    }
    return {
      archetype,
      activity,
      actionLabel,
      primaryTarget: fallbackDetail !== undefined ? truncateText(fallbackDetail, 72) : undefined,
      primaryMonospace: false,
    }
  }

  if (archetype === 'web') {
    const url = readStringField(args, ['url', 'Url', 'uri'])
    const query = readStringField(args, ['query', 'Query', 'queries'])
    const target = query !== undefined
      ? truncateText(query, 64)
      : url !== undefined
        ? extractCompactHost(url)
        : fallbackDetail !== undefined
          ? truncateText(fallbackDetail, 64)
          : undefined
    return {
      archetype,
      activity,
      actionLabel,
      primaryTarget: target,
      primaryMonospace: false,
    }
  }

  return {
    archetype,
    activity,
    actionLabel,
    primaryTarget: fallbackDetail !== undefined ? truncateText(fallbackDetail, 72) : undefined,
    primaryMonospace: false,
  }
}

/**
 * Computes deterministic step-level counts across a group of tool calls so
 * `ChatActivityGroup` can show `done/total` and failed-count badges
 * without inventing fake percentages.
 */
export function computeToolGroupProgress(
  tools: readonly ToolActivity[],
  closed: boolean,
): ToolGroupProgress {
  const total = tools.length
  if (total === 0) {
    return { total: 0, completed: 0, failed: 0, running: 0 }
  }
  let completed = 0
  let failed = 0
  let running = 0
  for (const tool of tools) {
    if (tool.state === 'failed') {
      failed += 1
    } else if (!closed && tool.state === 'running') {
      running += 1
    } else {
      completed += 1
    }
  }
  return {
    total,
    completed,
    failed,
    running,
  }
}
