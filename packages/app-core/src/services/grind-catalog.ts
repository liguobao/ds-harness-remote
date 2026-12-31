import type { GrindRouteCallResult } from '@ds-harness-remote/protocol'

export type GrindCourseStage =
  | 'asking'
  | 'picking'
  | 'gauging'
  | 'draft'
  | 'learning'
  | 'finished'
  | 'unknown'

export type GrindPictureMode = 'off' | 'wiki' | 'web'

export type GrindWhiteboardTier = 'tier1' | 'tier2'

export type GrindTopicAction = 'open' | 'arrange' | 'remove' | 'restore'

export interface GrindTopicSummary {
  readonly id: string
  readonly title: string
  readonly stage: GrindCourseStage
  readonly progressLabel?: string
  readonly progressPercent?: number
  readonly dueCount: number
  readonly pendingQuizCount: number
  readonly archived: boolean
  readonly updatedAt?: string
  readonly summary?: string
}

export interface GrindRecallCard {
  readonly id: string
  readonly topicId?: string
  readonly topicTitle?: string
  readonly prompt: string
  readonly answer?: string
  readonly hint?: string
  readonly dueAt?: string
  readonly choices: readonly string[]
}

export interface GrindRecallState {
  readonly dueCount: number
  readonly reviewedToday: number
  readonly cards: readonly GrindRecallCard[]
}

export interface GrindActivityItem {
  readonly id: string
  readonly topicId?: string
  readonly title: string
  readonly detail?: string
  readonly kind?: string
  readonly timestamp?: string
}

export interface GrindChoiceOption {
  readonly id: string
  readonly label: string
  readonly detail?: string
  readonly selected?: boolean
}

export interface GrindCourseNote {
  readonly id: string
  readonly title: string
  readonly body: string
  readonly updatedAt?: string
}

export interface GrindCourseState {
  readonly topicId: string
  readonly title: string
  readonly stage: GrindCourseStage
  readonly subtitle?: string
  readonly prompt?: string
  readonly body?: string
  readonly progressPercent?: number
  readonly progressLabel?: string
  readonly pendingGaugeCount: number
  readonly pendingQuizCount: number
  readonly options: readonly GrindChoiceOption[]
  readonly planItems: readonly string[]
  readonly goalSummary?: string
  readonly blueprintSummary?: string
  readonly pace?: string
  readonly lectureActive: boolean
  readonly canStartLecture: boolean
  readonly feedback?: string
  readonly rawStage?: string
  readonly shareKey?: string
}

export interface GrindLectureNode {
  readonly id: string
  readonly kind: string
  readonly tier: GrindWhiteboardTier
  readonly title?: string
  readonly content: string
  readonly formula?: string
  readonly keypoints: readonly string[]
  readonly picturePick?: string
  readonly anchorId?: string
  readonly labGoal?: string
  readonly labParams: readonly string[]
  readonly labFindings?: string
  readonly interactivePrompt?: 'guess' | 'reply' | 'question' | 'retell'
}

export interface GrindLectureAnchor {
  readonly id: string
  readonly label: string
  readonly active?: boolean
}

export interface GrindLectureJot {
  readonly id: string
  readonly text: string
  readonly createdAt?: string
}

export interface GrindLectureEffort {
  readonly id: string
  readonly prompt?: string
  readonly response?: string
  readonly feedback?: string
  readonly correct?: boolean
}

export interface GrindLabArtSummary {
  readonly title?: string
  readonly goal?: string
  readonly params: readonly string[]
  readonly findings?: string
}

export interface GrindLectureState {
  readonly active: boolean
  readonly topicId?: string
  readonly title?: string
  readonly cursor: number
  readonly totalSteps: number
  readonly canAdvance: boolean
  readonly nodes: readonly GrindLectureNode[]
  readonly anchors: readonly GrindLectureAnchor[]
}

export interface GrindModelChoice {
  readonly id: string
  readonly label: string
  readonly provider?: string
  readonly reasoningEfforts: readonly string[]
}

export interface GrindModelSettings {
  readonly model: string
  readonly provider?: string
  readonly reasoningEffort?: string
  readonly answerEffort?: string
  readonly choices: readonly GrindModelChoice[]
}

export interface GrindPictureSettings {
  readonly mode: GrindPictureMode
}

export interface GrindReadonlyMediaState {
  readonly enabled: boolean
  readonly provider?: string
  readonly statusLabel?: string
}

export interface GrindVoiceEntry {
  readonly id: string
  readonly name: string
}

export interface GrindOpenAiVoiceProvider {
  readonly id: string
  readonly name: string
  readonly voices: readonly GrindVoiceEntry[]
}

export interface GrindVoiceState {
  readonly ok: boolean
  readonly ready: boolean
  readonly deepseek?: { readonly ready: boolean }
  readonly openai?: readonly GrindOpenAiVoiceProvider[]
  readonly gptsovits?: {
    readonly version?: string
    readonly voices: readonly GrindVoiceEntry[]
  }
}

export interface GrindUploadProgress {
  readonly name: string
  readonly sentChunks: number
  readonly totalChunks: number
  readonly sentBytes: number
  readonly totalBytes: number
}

export type GrindCourseSessionJumpFailureReason =
  | 'topic-not-found'
  | 'topic-deleted'
  | 'session-missing-or-archived'
  | 'host-changed'
  | 'aborted'

export type GrindCourseSessionJumpResult<TSession = { readonly sessionId: string }> =
  | { readonly ok: true; readonly session: TSession }
  | { readonly ok: false; readonly reason: GrindCourseSessionJumpFailureReason }

export const GRIND_UPLOAD_CHUNK_BYTES = 768 * 1024
export const GRIND_UPLOAD_MAX_BYTES = 32 * 1024 * 1024

export interface GrindTransportLike {
  get(
    path: string,
    query?: Record<string, string>,
    signal?: AbortSignal,
  ): Promise<GrindRouteCallResult>
  post(
    path: string,
    body?: Record<string, unknown> | null,
    query?: Record<string, string>,
    signal?: AbortSignal,
  ): Promise<GrindRouteCallResult>
}

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

const TIER2_NODE_KINDS = new Set([
  'lab',
  'simulation',
  'sim',
  'interactive-lab',
  'interactive_lab',
  'dynamic-lab',
  'dynamic_lab',
  'canvas',
  'iframe',
  'webview',
  'html-lab',
  'html_lab',
  'sandbox',
  'experiment',
  'widget',
  'applet',
])

const ALLOWED_IMAGE_MIME = new Set([
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/webp',
  'image/gif',
])

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function safeRecord(value: unknown): Record<string, unknown> {
  if (!isPlainObject(value)) return {}
  const clean: Record<string, unknown> = Object.create(null) as Record<string, unknown>
  for (const [key, entry] of Object.entries(value)) {
    if (!FORBIDDEN_KEYS.has(key)) clean[key] = entry
  }
  return clean
}

function readString(record: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const val = record[key]
    if (typeof val === 'string') {
      const trimmed = val.trim()
      if (trimmed.length > 0) return trimmed
    }
  }
  return undefined
}

function readNumber(record: Record<string, unknown>, ...keys: string[]): number | undefined {
  for (const key of keys) {
    const val = record[key]
    if (typeof val === 'number' && Number.isFinite(val)) return val
  }
  return undefined
}

function readBool(record: Record<string, unknown>, ...keys: string[]): boolean | undefined {
  for (const key of keys) {
    const val = record[key]
    if (typeof val === 'boolean') return val
  }
  return undefined
}

function readArray(record: Record<string, unknown>, ...keys: string[]): unknown[] {
  for (const key of keys) {
    const val = record[key]
    if (Array.isArray(val)) return val
  }
  return []
}

function readStringList(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const out: string[] = []
  for (const item of value) {
    if (typeof item === 'string' && item.trim().length > 0) {
      out.push(item.trim())
    } else if (isPlainObject(item)) {
      const rec = safeRecord(item)
      const label = readString(rec, 'text', 'title', 'label', 'summary', 'name', 'value')
      if (label !== undefined) out.push(label)
    }
  }
  return out
}

export function extractGrindPayload(result: GrindRouteCallResult): unknown {
  if (result.json !== undefined) return result.json
  if (result.data !== undefined) {
    try {
      return JSON.parse(result.data) as unknown
    } catch {
      return { text: result.data }
    }
  }
  return undefined
}

export function assertGrindOk(result: GrindRouteCallResult, fallbackMessage = 'Grind request failed'): unknown {
  const payload = extractGrindPayload(result)
  if (result.status >= 400) {
    const rec = safeRecord(payload)
    const errMsg = readString(rec, 'error', 'message', 'detail') ?? `${fallbackMessage} (${result.status})`
    throw new Error(errMsg)
  }
  return payload
}

export function parseGrindCourseStage(value: unknown): GrindCourseStage {
  if (typeof value !== 'string') return 'unknown'
  const normalized = value.trim().toLowerCase()
  if (normalized === 'asking' || normalized === 'intake' || normalized === 'basics' || normalized === 'onboarding') {
    return 'asking'
  }
  if (normalized === 'picking' || normalized === 'textbooks' || normalized === 'exam') {
    return 'picking'
  }
  if (normalized === 'gauging' || normalized === 'gauge' || normalized === 'diagnostic' || normalized === 'diagnosing') {
    return 'gauging'
  }
  if (normalized === 'draft' || normalized === 'plan' || normalized === 'planning' || normalized === 'blueprint') {
    return 'draft'
  }
  if (normalized === 'learning' || normalized === 'lesson' || normalized === 'quiz' || normalized === 'work' || normalized === 'active') {
    return 'learning'
  }
  if (normalized === 'finished' || normalized === 'completed' || normalized === 'done') {
    return 'finished'
  }
  return 'unknown'
}

export function parseGrindTopics(raw: unknown): {
  readonly active: readonly GrindTopicSummary[]
  readonly archived: readonly GrindTopicSummary[]
} {
  const root = Array.isArray(raw) ? raw : readArray(safeRecord(raw), 'topics', 'items', 'rooms', 'list')
  const archivedRaw = Array.isArray(raw) ? [] : readArray(safeRecord(raw), 'archived', 'removed', 'trash')
  const active: GrindTopicSummary[] = []
  const archived: GrindTopicSummary[] = []
  const seen = new Set<string>()

  const pushTopic = (item: unknown, forceArchived: boolean) => {
    const rec = safeRecord(item)
    const id = readString(rec, 'sessionId', 'id', 'topicId', 'roomId', 'slug')
    if (id === undefined || seen.has(id)) return
    seen.add(id)
    const title = readString(rec, 'title', 'name', 'topic', 'goal') ?? id
    const stage = parseGrindCourseStage(readString(rec, 'stage', 'phase', 'status', 'state'))
    const progressPercent = readNumber(rec, 'progressPercent', 'progress')
    const progressLabel = readString(rec, 'progressLabel', 'stepLabel', 'summary')
    const dueCount = Math.max(0, Math.floor(readNumber(rec, 'dueCount', 'recallDue', 'due') ?? 0))
    const pendingQuizCount = Math.max(0, Math.floor(readNumber(rec, 'pendingQuizCount', 'pendingCount', 'quizDue') ?? 0))
    const isArchived = forceArchived || readBool(rec, 'archived', 'removed') === true || rec.deletedAt !== undefined
    const entry: GrindTopicSummary = {
      id,
      title,
      stage,
      progressLabel,
      progressPercent: progressPercent !== undefined
        ? Math.max(0, Math.min(100, progressPercent <= 1 && progressPercent > 0 ? Math.round(progressPercent * 100) : Math.round(progressPercent)))
        : undefined,
      dueCount,
      pendingQuizCount,
      archived: isArchived,
      updatedAt: readString(rec, 'updatedAt', 'lastActiveAt', 'modifiedAt'),
      summary: readString(rec, 'summary', 'subtitle', 'description'),
    }
    if (isArchived) archived.push(entry)
    else active.push(entry)
  }

  for (const item of root) pushTopic(item, false)
  for (const item of archivedRaw) pushTopic(item, true)

  return { active, archived }
}

export function parseGrindRecall(raw: unknown): GrindRecallState {
  const rec = safeRecord(raw)
  const rawCards = Array.isArray(raw) ? raw : readArray(rec, 'cards', 'items', 'due', 'queue')
  const cards: GrindRecallCard[] = []
  for (let i = 0; i < rawCards.length; i += 1) {
    const item = safeRecord(rawCards[i])
    const prompt = readString(item, 'prompt', 'question', 'front', 'title', 'text')
    if (prompt === undefined) continue
    const id = readString(item, 'id', 'cardId') ?? `recall-${i}`
    cards.push({
      id,
      topicId: readString(item, 'topicId', 'roomId'),
      topicTitle: readString(item, 'topicTitle', 'topic'),
      prompt,
      answer: readString(item, 'answer', 'back', 'explanation'),
      hint: readString(item, 'hint', 'clue'),
      dueAt: readString(item, 'dueAt', 'nextReviewAt'),
      choices: readStringList(item.choices ?? item.options),
    })
  }
  const explicitDue = readNumber(rec, 'dueCount', 'dueTotal', 'count', 'totalDue')
  const dueCount = explicitDue !== undefined ? Math.max(0, Math.floor(explicitDue)) : cards.length
  const reviewedToday = Math.max(0, Math.floor(readNumber(rec, 'reviewedToday', 'doneToday', 'completed') ?? 0))
  return { dueCount, reviewedToday, cards }
}

export function parseGrindActivity(raw: unknown): readonly GrindActivityItem[] {
  const root = Array.isArray(raw) ? raw : readArray(safeRecord(raw), 'activity', 'items', 'events', 'recent')
  const out: GrindActivityItem[] = []
  for (let i = 0; i < root.length; i += 1) {
    const rec = safeRecord(root[i])
    const title = readString(rec, 'title', 'summary', 'topicTitle', 'label', 'text')
    if (title === undefined) continue
    out.push({
      id: readString(rec, 'id', 'eventId') ?? `activity-${i}`,
      topicId: readString(rec, 'topicId', 'roomId'),
      title,
      detail: readString(rec, 'detail', 'description', 'action', 'stage'),
      kind: readString(rec, 'kind', 'type'),
      timestamp: readString(rec, 'timestamp', 'at', 'createdAt', 'updatedAt'),
    })
  }
  return out
}

function parseChoiceOptions(value: unknown): GrindChoiceOption[] {
  if (!Array.isArray(value)) return []
  const options: GrindChoiceOption[] = []
  for (let i = 0; i < value.length; i += 1) {
    const entry = value[i]
    if (typeof entry === 'string' && entry.trim().length > 0) {
      options.push({ id: entry.trim(), label: entry.trim() })
    } else if (isPlainObject(entry)) {
      const rec = safeRecord(entry)
      const label = readString(rec, 'label', 'title', 'name', 'text', 'id')
      if (label === undefined) continue
      options.push({
        id: readString(rec, 'id', 'value', 'key') ?? label,
        label,
        detail: readString(rec, 'detail', 'description', 'subtitle', 'author'),
        selected: readBool(rec, 'selected', 'active', 'checked'),
      })
    }
  }
  return options
}

export function parseGrindCourseState(raw: unknown, fallbackTopicId: string): GrindCourseState {
  const root = safeRecord(raw)
  const course = isPlainObject(root.course) ? safeRecord(root.course) : root
  const rawStage = readString(course, 'stage', 'phase', 'status', 'state') ?? readString(root, 'stage', 'phase')
  const stage = parseGrindCourseStage(rawStage)
  const topicId = readString(course, 'sessionId', 'topicId', 'id', 'roomId') ?? fallbackTopicId
  const title = readString(course, 'title', 'topicTitle', 'name', 'topic') ?? topicId

  const gauge = safeRecord(course.gauge ?? root.gauge)
  const quiz = safeRecord(course.quiz ?? root.quiz)
  const lesson = safeRecord(course.lesson ?? root.lesson)
  const plan = safeRecord(course.plan ?? root.plan ?? course.blueprint ?? root.blueprint)
  const lecture = safeRecord(course.lecture ?? root.lecture)

  const pendingGaugeCount = Math.max(
    0,
    Math.floor(
      readNumber(course, 'pendingGaugeCount')
      ?? readNumber(gauge, 'remaining', 'pending')
      ?? (stage === 'gauging' ? 1 : 0),
    ),
  )
  const pendingQuizCount = Math.max(
    0,
    Math.floor(
      readNumber(course, 'pendingQuizCount')
      ?? readNumber(quiz, 'remaining', 'pending')
      ?? (readBool(quiz, 'pending', 'active') === true ? 1 : 0),
    ),
  )

  const options = parseChoiceOptions(
    course.options
    ?? course.choices
    ?? gauge.options
    ?? quiz.options
    ?? course.textbooks
    ?? course.exams,
  )

  const planItems = readStringList(
    plan.steps ?? plan.modules ?? plan.items ?? plan.units ?? course.planItems ?? course.steps,
  )

  const progressRaw = readNumber(course, 'progressPercent', 'progress')
  const progressPercent = progressRaw !== undefined
    ? Math.max(0, Math.min(100, progressRaw <= 1 && progressRaw > 0 ? Math.round(progressRaw * 100) : Math.round(progressRaw)))
    : undefined

  return {
    topicId,
    title,
    stage,
    subtitle: readString(course, 'subtitle', 'stepTitle', 'sectionTitle') ?? readString(lesson, 'title'),
    prompt: readString(course, 'prompt', 'question')
      ?? readString(gauge, 'question', 'prompt')
      ?? readString(quiz, 'question', 'prompt'),
    body: readString(course, 'body', 'content', 'markdown', 'summary')
      ?? readString(lesson, 'body', 'content', 'markdown', 'summary'),
    progressPercent,
    progressLabel: readString(course, 'progressLabel', 'stepLabel'),
    pendingGaugeCount,
    pendingQuizCount,
    options,
    planItems,
    goalSummary: readString(course, 'goalSummary', 'goal') ?? readString(plan, 'goal'),
    blueprintSummary: readString(plan, 'summary', 'overview', 'description'),
    pace: readString(gauge, 'pace') ?? readString(course, 'pace'),
    lectureActive: readBool(lecture, 'active', 'open') === true || readBool(course, 'lectureActive') === true,
    canStartLecture: readBool(course, 'canStartLecture', 'hasLecture') ?? (stage === 'learning' || stage === 'finished'),
    feedback: readString(course, 'feedback', 'lastFeedback') ?? readString(quiz, 'feedback'),
    rawStage,
    shareKey: readString(course, 'key', 'lessonKey', 'shareKey') ?? readString(lesson, 'key', 'id'),
  }
}

export function parseGrindCourseNotes(raw: unknown): readonly GrindCourseNote[] {
  const root = safeRecord(raw)
  const items = Array.isArray(raw) ? raw : readArray(root, 'notes', 'sections', 'items')
  if (items.length === 0) {
    const singleBody = readString(root, 'markdown', 'content', 'body', 'text')
    if (singleBody !== undefined) {
      return [{ id: 'notes-main', title: readString(root, 'title') ?? 'Notes', body: singleBody }]
    }
    return []
  }
  const out: GrindCourseNote[] = []
  for (let i = 0; i < items.length; i += 1) {
    const entry = items[i]
    if (typeof entry === 'string' && entry.trim().length > 0) {
      out.push({ id: `note-${i}`, title: `#${i + 1}`, body: entry.trim() })
    } else if (isPlainObject(entry)) {
      const rec = safeRecord(entry)
      const body = readString(rec, 'body', 'content', 'markdown', 'text')
      if (body === undefined) continue
      out.push({
        id: readString(rec, 'id') ?? `note-${i}`,
        title: readString(rec, 'title', 'heading', 'section') ?? `#${i + 1}`,
        body,
        updatedAt: readString(rec, 'updatedAt', 'timestamp'),
      })
    }
  }
  return out
}

/**
 * Classify a whiteboard lecture node into Tier 1 (full native RN rendering) or
 * Tier 2 (desktop interactive simulation / dynamic lab safe fallback card).
 * Never uses WebView for either tier.
 */
export function classifyLectureNodeTier(node: Record<string, unknown>): GrindWhiteboardTier {
  const kind = (readString(node, 'kind', 'type', 'nodeType', 'blockType') ?? '').toLowerCase()
  if (TIER2_NODE_KINDS.has(kind)) return 'tier2'
  if (
    readBool(node, 'requiresWebRuntime', 'interactiveLab', 'desktopOnly', 'isSimulation', 'isLab') === true
    || readString(node, 'labId', 'simulationId', 'html', 'iframeUrl', 'canvasSpec') !== undefined
  ) {
    return 'tier2'
  }
  if (kind.includes('lab') || kind.includes('sim') || kind.includes('canvas') || kind.includes('iframe')) {
    return 'tier2'
  }
  return 'tier1'
}

export function parseGrindLectureState(raw: unknown): GrindLectureState {
  const root = safeRecord(raw)
  const lecture = isPlainObject(root.lecture) ? safeRecord(root.lecture) : root
  const rawNodes = readArray(lecture, 'nodes', 'blocks', 'slides', 'steps', 'cards')
  const nodes: GrindLectureNode[] = []

  for (let i = 0; i < rawNodes.length; i += 1) {
    const rec = safeRecord(rawNodes[i])
    const kind = (readString(rec, 'kind', 'type', 'nodeType') ?? 'text').toLowerCase()
    const tier = classifyLectureNodeTier(rec)
    const content = readString(rec, 'content', 'markdown', 'body', 'text', 'summary', 'description') ?? ''
    const title = readString(rec, 'title', 'heading', 'label')
    const formula = readString(rec, 'formula', 'latex', 'math')
    const keypoints = readStringList(rec.keypoints ?? rec.bullets ?? rec.points)
    const picturePick = readString(rec, 'picturePick', 'pick', 'PICK', 'imagePick')
    const labGoal = readString(rec, 'labGoal', 'goal', 'objective') ?? (tier === 'tier2' ? title : undefined)
    const labParams = readStringList(rec.labParams ?? rec.params ?? rec.parameters)
    const labFindings = readString(rec, 'labFindings', 'findings', 'conclusion', 'takeaway')
    const promptKindRaw = readString(rec, 'interactivePrompt', 'interaction', 'promptKind')?.toLowerCase()
    const interactivePrompt = promptKindRaw === 'guess'
      || promptKindRaw === 'reply'
      || promptKindRaw === 'question'
      || promptKindRaw === 'retell'
      ? promptKindRaw
      : undefined

    if (
      content.length === 0
      && title === undefined
      && formula === undefined
      && keypoints.length === 0
      && picturePick === undefined
      && tier === 'tier1'
    ) {
      continue
    }

    nodes.push({
      id: readString(rec, 'id', 'nodeId') ?? `node-${i}`,
      kind,
      tier,
      title,
      content,
      formula,
      keypoints,
      picturePick,
      anchorId: readString(rec, 'anchorId', 'anchor'),
      labGoal,
      labParams,
      labFindings,
      interactivePrompt,
    })
  }

  const rawAnchors = readArray(lecture, 'anchors', 'outline', 'toc')
  const anchors: GrindLectureAnchor[] = []
  for (let i = 0; i < rawAnchors.length; i += 1) {
    const rec = safeRecord(rawAnchors[i])
    const id = readString(rec, 'id', 'anchor', 'anchorId')
    const label = readString(rec, 'label', 'title', 'name') ?? id
    if (id === undefined || label === undefined) continue
    anchors.push({ id, label, active: readBool(rec, 'active', 'current') })
  }

  const cursor = Math.max(0, Math.floor(readNumber(lecture, 'cursor', 'step', 'index') ?? 0))
  const totalSteps = Math.max(nodes.length, Math.floor(readNumber(lecture, 'totalSteps', 'total', 'length') ?? nodes.length))
  const active = readBool(lecture, 'active', 'open') ?? (nodes.length > 0 || totalSteps > 0)
  const canAdvance = readBool(lecture, 'canAdvance', 'hasNext') ?? (totalSteps > 0 && cursor + 1 < totalSteps)

  return {
    active,
    topicId: readString(lecture, 'topicId', 'roomId'),
    title: readString(lecture, 'title', 'topicTitle'),
    cursor,
    totalSteps,
    canAdvance,
    nodes,
    anchors,
  }
}

export function parseGrindLectureJots(raw: unknown): readonly GrindLectureJot[] {
  const items = Array.isArray(raw) ? raw : readArray(safeRecord(raw), 'jots', 'notes', 'items')
  const out: GrindLectureJot[] = []
  for (let i = 0; i < items.length; i += 1) {
    const entry = items[i]
    if (typeof entry === 'string' && entry.trim().length > 0) {
      out.push({ id: `jot-${i}`, text: entry.trim() })
    } else if (isPlainObject(entry)) {
      const rec = safeRecord(entry)
      const text = readString(rec, 'text', 'body', 'content', 'note')
      if (text === undefined) continue
      out.push({
        id: readString(rec, 'id') ?? `jot-${i}`,
        text,
        createdAt: readString(rec, 'createdAt', 'at', 'timestamp'),
      })
    }
  }
  return out
}

export function parseGrindLectureEfforts(raw: unknown): readonly GrindLectureEffort[] {
  const items = Array.isArray(raw) ? raw : readArray(safeRecord(raw), 'efforts', 'attempts', 'items')
  const out: GrindLectureEffort[] = []
  for (let i = 0; i < items.length; i += 1) {
    const rec = safeRecord(items[i])
    const feedback = readString(rec, 'feedback', 'comment', 'evaluation', 'result')
    const response = readString(rec, 'response', 'answer', 'guess', 'input')
    if (feedback === undefined && response === undefined) continue
    out.push({
      id: readString(rec, 'id') ?? `effort-${i}`,
      prompt: readString(rec, 'prompt', 'question'),
      response,
      feedback,
      correct: readBool(rec, 'correct', 'passed', 'ok'),
    })
  }
  return out
}

export function parseGrindLabArt(raw: unknown): GrindLabArtSummary | undefined {
  const rec = safeRecord(raw)
  const title = readString(rec, 'title', 'name')
  const goal = readString(rec, 'goal', 'objective', 'summary', 'description')
  const params = readStringList(rec.params ?? rec.parameters ?? rec.variables)
  const findings = readString(rec, 'findings', 'conclusion', 'takeaway', 'caption')
  if (title === undefined && goal === undefined && params.length === 0 && findings === undefined) {
    return undefined
  }
  return { title, goal, params, findings }
}

export function parseGrindModelSettings(modelRaw: unknown, choicesRaw: unknown): GrindModelSettings {
  const mRoot = safeRecord(modelRaw)
  const m = isPlainObject(mRoot.own) ? safeRecord(mRoot.own) : mRoot
  const cRoot = safeRecord(choicesRaw)
  const rawChoices = Array.isArray(choicesRaw)
    ? choicesRaw
    : readArray(cRoot, 'choices', 'models', 'items', 'options')
  const choices: GrindModelChoice[] = []
  for (const item of rawChoices) {
    if (typeof item === 'string' && item.trim().length > 0) {
      choices.push({ id: item.trim(), label: item.trim(), reasoningEfforts: [] })
    } else if (isPlainObject(item)) {
      const rec = safeRecord(item)
      const id = readString(rec, 'id', 'model', 'value', 'name')
      if (id === undefined) continue
      choices.push({
        id,
        label: readString(rec, 'label', 'title', 'name') ?? id,
        provider: readString(rec, 'provider'),
        reasoningEfforts: readStringList(rec.reasoningEfforts ?? rec.efforts ?? rec.levels),
      })
    }
  }
  return {
    model: readString(m, 'model', 'id', 'current', 'selected') ?? choices[0]?.id ?? '',
    provider: readString(m, 'provider'),
    reasoningEffort: readString(m, 'reasoningEffort', 'effort', 'reasoning', 'level'),
    answerEffort: readString(m, 'answerEffort'),
    choices,
  }
}

export function buildGrindStudyModelPayload(own: {
  readonly provider: string
  readonly model: string
  readonly reasoningEffort?: string | null
  readonly answerEffort?: string | null
} | null): { readonly own: Record<string, unknown> | null } {
  if (own === null) return { own: null }
  return {
    own: {
      provider: own.provider,
      model: own.model,
      ...(own.reasoningEffort !== undefined ? { reasoningEffort: own.reasoningEffort } : {}),
      ...(own.answerEffort !== undefined ? { answerEffort: own.answerEffort } : {}),
    },
  }
}

function parseVoiceEntries(raw: unknown): GrindVoiceEntry[] {
  if (!Array.isArray(raw)) return []
  const out: GrindVoiceEntry[] = []
  for (const item of raw) {
    if (!isPlainObject(item)) continue
    const rec = safeRecord(item)
    const id = readString(rec, 'id')
    if (id === undefined) continue
    out.push({ id, name: readString(rec, 'name') ?? id })
  }
  return out
}

export function parseGrindVoiceState(raw: unknown): GrindVoiceState {
  const rec = safeRecord(raw)
  const ok = readBool(rec, 'ok') ?? true
  const ready = readBool(rec, 'ready', 'enabled') === true

  let deepseek: { readonly ready: boolean } | undefined
  if (isPlainObject(rec.deepseek)) {
    deepseek = { ready: readBool(safeRecord(rec.deepseek), 'ready') === true }
  }

  let openai: GrindOpenAiVoiceProvider[] | undefined
  if (Array.isArray(rec.openai)) {
    const providers: GrindOpenAiVoiceProvider[] = []
    for (const item of rec.openai) {
      if (!isPlainObject(item)) continue
      const pRec = safeRecord(item)
      const id = readString(pRec, 'id', 'name')
      if (id === undefined) continue
      providers.push({
        id,
        name: readString(pRec, 'name') ?? id,
        voices: parseVoiceEntries(pRec.voices),
      })
    }
    openai = providers
  }

  let gptsovits: { readonly version?: string; readonly voices: readonly GrindVoiceEntry[] } | undefined
  if (isPlainObject(rec.gptsovits)) {
    const gRec = safeRecord(rec.gptsovits)
    gptsovits = {
      version: readString(gRec, 'version'),
      voices: parseVoiceEntries(gRec.voices),
    }
  }

  return {
    ok,
    ready,
    ...(deepseek === undefined ? {} : { deepseek }),
    ...(openai === undefined ? {} : { openai }),
    ...(gptsovits === undefined ? {} : { gptsovits }),
  }
}

export async function verifyGrindCourseSessionJump<TSession extends { readonly sessionId: string; readonly archived?: boolean }>(params: {
  readonly sessionId: string
  readonly expectedHostId: string
  readonly getCurrentHostId: () => string | undefined
  readonly client: GrindTransportLike
  readonly listSessions: () => Promise<readonly TSession[]>
  readonly archivedSessionIds?: readonly string[]
  readonly signal?: AbortSignal
}): Promise<GrindCourseSessionJumpResult<TSession>> {
  if (params.signal?.aborted) return { ok: false, reason: 'aborted' }
  if (params.getCurrentHostId() !== params.expectedHostId) return { ok: false, reason: 'host-changed' }

  const topicRes = await params.client.get(
    '/diagnostic-tutor/study/topic',
    { sessionId: params.sessionId },
    params.signal,
  )
  if (params.signal?.aborted) return { ok: false, reason: 'aborted' }
  if (params.getCurrentHostId() !== params.expectedHostId) return { ok: false, reason: 'host-changed' }
  if (topicRes.status !== 200) return { ok: false, reason: 'topic-not-found' }

  const payload = extractGrindPayload(topicRes)
  const root = safeRecord(payload)
  const topicRec = isPlainObject(root.topic) ? safeRecord(root.topic) : root
  const returnedSessionId = readString(topicRec, 'sessionId', 'id')
  if (returnedSessionId !== params.sessionId) return { ok: false, reason: 'topic-not-found' }
  if (Object.hasOwn(topicRec, 'deletedAt') && topicRec.deletedAt !== undefined) {
    return { ok: false, reason: 'topic-deleted' }
  }

  const sessions = await params.listSessions()
  if (params.signal?.aborted) return { ok: false, reason: 'aborted' }
  if (params.getCurrentHostId() !== params.expectedHostId) return { ok: false, reason: 'host-changed' }

  const archivedSet = new Set(params.archivedSessionIds ?? [])
  const matched = sessions.find(s => s.sessionId === params.sessionId)
  if (matched === undefined || matched.archived === true || archivedSet.has(matched.sessionId)) {
    return { ok: false, reason: 'session-missing-or-archived' }
  }
  return { ok: true, session: matched }
}

function bytesToBase64(bytes: Uint8Array): string {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
  let out = ''
  const len = bytes.length
  for (let i = 0; i < len; i += 3) {
    const b0 = bytes[i] ?? 0
    const b1 = bytes[i + 1] ?? 0
    const b2 = bytes[i + 2] ?? 0
    const triplet = (b0 << 16) | (b1 << 8) | b2
    out += chars[(triplet >> 18) & 0x3f]
    out += chars[(triplet >> 12) & 0x3f]
    out += i + 1 < len ? chars[(triplet >> 6) & 0x3f] : '='
    out += i + 2 < len ? chars[triplet & 0x3f] : '='
  }
  return out
}

export async function uploadGrindMaterialChunked(params: {
  readonly client: GrindTransportLike
  readonly name: string
  readonly bytes: Uint8Array
  readonly mime?: string
  readonly target?: 'book/add' | 'book/photos'
  readonly sessionId?: string
  readonly uploadId?: string
  readonly onProgress?: (progress: GrindUploadProgress) => void
  readonly signal?: AbortSignal
}): Promise<unknown> {
  if (params.bytes.byteLength === 0) {
    throw new Error('Selected file is empty.')
  }
  if (params.bytes.byteLength > GRIND_UPLOAD_MAX_BYTES) {
    throw new Error('Selected file exceeds the 32 MiB upload limit.')
  }
  if (params.signal?.aborted) {
    throw new Error('Upload cancelled.')
  }

  // 1. Pre-check file name and size on Host before sending chunks.
  const checkRes = await params.client.post(
    '/diagnostic-tutor/book/check',
    { name: params.name, size: params.bytes.byteLength },
    undefined,
    params.signal,
  )
  assertGrindOk(checkRes, 'Material pre-check failed')

  // 2. Upload in 768 KiB chunks.
  const totalBytes = params.bytes.byteLength
  const totalChunks = Math.ceil(totalBytes / GRIND_UPLOAD_CHUNK_BYTES)
  const uploadId = params.uploadId ?? `grind-up-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
  let lastPayload: unknown

  for (let index = 0; index < totalChunks; index += 1) {
    if (params.signal?.aborted) {
      throw new Error('Upload cancelled.')
    }
    const start = index * GRIND_UPLOAD_CHUNK_BYTES
    const end = Math.min(totalBytes, start + GRIND_UPLOAD_CHUNK_BYTES)
    const slice = params.bytes.subarray(start, end)
    const chunkRes = await params.client.post(
      '/diagnostic-tutor/book/chunk',
      {
        uploadId,
        target: params.target ?? 'book/add',
        name: params.name,
        ...(params.mime === undefined ? {} : { mime: params.mime }),
        totalBytes,
        totalChunks,
        index,
        data: bytesToBase64(slice),
        ...(params.sessionId === undefined ? {} : { sessionId: params.sessionId }),
      },
      undefined,
      params.signal,
    )
    lastPayload = assertGrindOk(chunkRes, 'Material chunk upload failed')
    params.onProgress?.({
      name: params.name,
      sentChunks: index + 1,
      totalChunks,
      sentBytes: end,
      totalBytes,
    })
  }
  return lastPayload
}

export function parseGrindPictureSettings(raw: unknown): GrindPictureSettings {
  const rec = safeRecord(raw)
  const modeRaw = (readString(rec, 'mode', 'source', 'provider', 'setting') ?? '').toLowerCase()
  if (modeRaw === 'wiki' || modeRaw === 'wikipedia' || modeRaw === 'wikimedia') return { mode: 'wiki' }
  if (modeRaw === 'web' || modeRaw === 'search') return { mode: 'web' }
  if (readBool(rec, 'enabled') === false || modeRaw === 'off' || modeRaw === 'none') return { mode: 'off' }
  return { mode: 'off' }
}

export function parseGrindReadonlyMediaState(raw: unknown): GrindReadonlyMediaState {
  const rec = safeRecord(raw)
  const enabled = readBool(rec, 'enabled', 'ready', 'active', 'available') === true
  const provider = readString(rec, 'provider', 'engine', 'mode', 'backend')
  const statusLabel = readString(rec, 'status', 'state', 'label')
  return { enabled, provider, statusLabel }
}

export function parseGrindPictureDataUri(result: GrindRouteCallResult): string | undefined {
  if (result.status >= 400) return undefined
  const contentType = (result.contentType ?? '').split(';')[0]?.trim().toLowerCase() ?? ''
  if (result.data !== undefined && result.data.length > 0 && ALLOWED_IMAGE_MIME.has(contentType)) {
    return `data:${contentType};base64,${result.data}`
  }
  const rec = safeRecord(result.json)
  const dataUri = readString(rec, 'dataUri', 'dataUrl')
  if (dataUri !== undefined && /^data:image\/(?:png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=]+$/i.test(dataUri)) {
    return dataUri
  }
  return undefined
}

/**
 * Aggregate Grind pending badge count from:
 * 1. Due recall cards (`GET /diagnostic-tutor/study/recall`), plus
 * 2. Pending gauge / quiz items across active topics (avoiding double-counting
 *    when `courseState` corresponds to a topic already in `topics`).
 */
export function countGrindPendingItems(input: {
  readonly recall?: GrindRecallState
  readonly topics?: readonly GrindTopicSummary[]
  readonly courseState?: GrindCourseState
}): number {
  let total = Math.max(0, input.recall?.dueCount ?? 0)
  const activeTopicId = input.courseState?.topicId
  let activeTopicAccounted = false

  if (input.topics !== undefined) {
    for (const topic of input.topics) {
      if (topic.archived) continue
      if (activeTopicId !== undefined && topic.id === activeTopicId && input.courseState !== undefined) {
        total += Math.max(topic.pendingQuizCount, input.courseState.pendingQuizCount + input.courseState.pendingGaugeCount)
        activeTopicAccounted = true
      } else {
        total += Math.max(0, topic.pendingQuizCount)
      }
    }
  }

  if (!activeTopicAccounted && input.courseState !== undefined) {
    total += Math.max(0, input.courseState.pendingGaugeCount) + Math.max(0, input.courseState.pendingQuizCount)
  }

  return total
}

export function summarizeGrindActivity(input: {
  readonly topics?: readonly GrindTopicSummary[]
  readonly recall?: GrindRecallState
}): { readonly activeTopics: number; readonly dueRecall: number } | undefined {
  if (input.topics === undefined && input.recall === undefined) return undefined
  const activeTopics = (input.topics ?? []).filter(topic => !topic.archived).length
  const dueRecall = Math.max(0, input.recall?.dueCount ?? 0)
  if (activeTopics === 0 && dueRecall === 0) return undefined
  return { activeTopics, dueRecall }
}

/**
 * Single-shot mutation helper: invokes `client.post(...)` strictly once and
 * never retries or replays on transport/RPC failure.
 */
export async function submitGrindMutationOnce(
  client: GrindTransportLike,
  path: string,
  body?: Record<string, unknown> | null,
  query?: Record<string, string>,
  signal?: AbortSignal,
): Promise<unknown> {
  if (signal?.aborted) {
    throw new Error('Request cancelled')
  }
  const result = await client.post(path, body, query, signal)
  return assertGrindOk(result)
}
