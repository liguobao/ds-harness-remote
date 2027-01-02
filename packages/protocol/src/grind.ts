import { z } from 'zod'

// This is a list of operations, never a client-supplied URL or arbitrary HTTP request.
const reads = [
  'study/topics', 'study/activity', 'study/recall', 'study/model', 'study/model/choices', 'book/list', 'book/eyes',
  'voice/state', 'voice/sapi/voices',
  'study/topic', 'course/state', 'course/notes', 'lecture/state', 'lecture/efforts',
  'lecture/jots', 'lecture/lab-art', 'api/goal', 'api/blueprint',
] as const
const writes = [
  'study/open', 'study/arrange', 'study/recall',
  'course/basics', 'course/way', 'course/intake/skip', 'course/answers',
  'course/textbooks', 'course/textbooks/search', 'course/gauge/answer', 'course/gauge/move',
  'course/gauge/pace', 'course/gauge/settle', 'course/gauge/skip', 'course/quiz/skip',
  'course/plan/edit', 'course/plan/ask', 'course/plan/keep', 'course/freshen',
  'course/plan/confirm', 'course/lesson', 'course/lesson/again', 'course/lesson/rest',
  'course/lesson/keep', 'course/quiz', 'course/check', 'course/quiz/answer',
  'course/notes/save', 'course/ask', 'course/nudge',
  'lecture/start', 'lecture/cursor', 'lecture/anchor', 'lecture/guess', 'lecture/reply',
  'lecture/question', 'lecture/retell', 'lecture/jots', 'lecture/continue',
  'api/start', 'api/probes/answer', 'api/diagnosis/end', 'api/nudge', 'api/blueprint/preview',
  'api/blueprint/draft', 'api/blueprint/edit', 'api/blueprint/confirm', 'api/blueprint/replan',
] as const
const field = z.string().min(1).max(512).optional()
const session = z.object({ sessionId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/) }).strict()
const effort = z.string().min(1).max(100).optional()
const choice = z.object({
  provider: z.string().min(1).max(200), model: z.string().min(1).max(300),
  reasoningEffort: effort, answerEffort: effort,
}).strict()
const bookId = z.string().regex(/^b[0-9a-f]{10}$/)
export const GRIND_UPLOAD_LIMIT = 32 * 1024 * 1024
const chunk = z.object({
  id: z.string().regex(/^[0-9a-f]{32}$/),
  name: z.string().min(1).max(255).regex(/^(?!\.{1,2}$)[^/\\\x00-\x1f\x7f]+$/),
  sizes: z.array(z.number().int().positive().max(GRIND_UPLOAD_LIMIT)).min(1).max(40).optional(),
  size: z.number().int().positive().max(GRIND_UPLOAD_LIMIT),
  offset: z.number().int().nonnegative().lt(GRIND_UPLOAD_LIMIT),
  data: z.string().min(4).max(1024 * 1024).regex(/^[A-Za-z0-9+/]+={0,2}$/),
}).strict()
const lessonKey = session.shape.sessionId
const page = z.number().int().positive()
const picks = z.array(z.tuple([page, page]).refine(([from, to]) => from <= to)).min(1).max(300)
const label = z.string().trim().min(1).max(200)
const reader = z.union([z.literal('mac'), z.object({ provider: label, model: label, name: label }).strict()])
const followup = session.extend({ segmentId: lessonKey })
const materialSearch = z.object({ locale: z.enum(['zh', 'en']), words: z.string().trim().max(120) }).strict()
const courseStart = session.extend({
  kind: z.enum(['review', 'long', 'short', 'paper']), topic: z.string().trim().min(1).max(300),
  brief: z.string().trim().min(1).max(300).optional(),
  locale: z.enum(['zh', 'en']), textbooks: z.boolean().optional(),
  // Desktop file sources ask the tutor to read a Host path. Mobile sends text or book IDs only.
  source: z.object({ kind: z.literal('chat'), name: label, text: z.string().trim().min(1).max(12_000) }).strict().optional(),
  books: z.array(z.object({ id: bookId, picks, article: z.literal(true).optional() }).strict()).min(1).max(24).optional(),
  exams: z.array(bookId).min(1).max(24).optional(),
}).strict()
export const grindRequestSchema = z.union([
  z.object({ method: z.literal('POST'), operation: z.literal('lecture/resume'), payload: session }).strict(),
  z.object({ method: z.literal('POST'), operation: z.literal('lecture/followup'), payload: z.union([
    followup.extend({ act: z.enum(['open', 'skip']) }).strict(),
    followup.extend({ act: z.literal('answer'), reply: z.string().trim().min(1).max(120) }).strict(),
  ]) }).strict(),
  // The preview accepts an empty topic. Only an explicit search may incur a charge.
  z.object({ method: z.literal('GET'), operation: z.literal('web/materials'), query: materialSearch }).strict(),
  z.object({ method: z.literal('POST'), operation: z.literal('web/materials'), payload: materialSearch.extend({
    words: materialSearch.shape.words.min(2),
  }).strict() }).strict(),
  z.object({ method: z.literal('POST'), operation: z.literal('web/add'), payload: z.object({
    hit: z.string().max(40).regex(/^[1-9]\d*-\d+$/), as: z.enum(['syllabus', 'exam']),
  }).strict() }).strict(),
  z.object({ method: z.literal('POST'), operation: z.literal('study/room'), payload: z.object({ workspaceId: z.string().min(1).max(200) }).strict() }).strict(),
  z.object({ method: z.literal('POST'), operation: z.literal('course/start'), payload: courseStart }).strict(),
  z.object({ method: z.literal('POST'), operation: z.literal('course/import'), payload: session.extend({
    file: z.object({
      format: z.literal('dsh-grind-course'), v: z.literal(1), topic: courseStart.shape.topic, kind: courseStart.shape.kind,
      locale: courseStart.shape.locale, lessons: z.array(z.record(z.string(), z.unknown())).min(1).max(300),
      books: z.array(z.record(z.string(), z.unknown())).max(24).optional(),
    }).strict(),
  }).strict() }).strict(),
  z.object({ method: z.literal('POST'), operation: z.literal('course/import/books'), payload: session.extend({
    ids: z.array(bookId).max(24).optional(),
  }).strict() }).strict(),
  z.object({ method: z.literal('POST'), operation: z.literal('course/import/level'), payload: session.extend({
    question: label, answer: z.string().trim().min(1).max(300),
  }).strict() }).strict(),
  z.object({ method: z.literal('POST'), operation: z.literal('book/scan'), payload: z.object({
    id: bookId, from: page, to: page, by: reader, picks: picks.optional(),
  }).strict().refine(({ from, to }) => from <= to) }).strict(),
  z.object({ method: z.literal('POST'), operation: z.literal('book/progress'), payload: z.object({
    id: bookId, state: z.enum(['reading', 'paused']), picks: picks.optional(),
  }).strict() }).strict(),
  z.object({ method: z.literal('POST'), operation: z.literal('book/halt'), payload: z.object({ id: bookId }).strict() }).strict(),
  z.object({ method: z.literal('POST'), operation: z.literal('voice/speak'), payload: z.object({
    text: z.string().trim().min(1).max(1000),
    voice: z.string().max(160).regex(/^(?:(?:deepseek:)?(?:stella|tide)|sapi:[^\r\n]+|openai:[\w.-]+:[\w.-]+|gptsovits:[\w.-]+)$/),
    locale: z.enum(['zh', 'en']).optional(), priority: z.enum(['play', 'prefetch']).optional(),
  }).strict() }).strict(),
  z.object({ method: z.literal('POST'), operation: z.literal('share/lesson'), payload: z.object({
    key: lessonKey, cover: z.string().max(400_000).regex(/^data:image\/webp;base64,[A-Za-z0-9+/]+=*$/).optional(),
  }).strict() }).strict(),
  z.object({ method: z.literal('POST'), operation: z.literal('share/notes'), payload: z.object({
    key: lessonKey, look: z.object({ width: z.number().int().min(200).max(2000), font: z.string().max(80), size: z.enum(['small', 'medium', 'large']) }).strict(),
    points: z.array(z.string().max(500)).max(40).optional(),
  }).strict() }).strict(),
  z.object({ method: z.literal('POST'), operation: z.literal('book/chunk'), payload: chunk }).strict(),
  z.object({ method: z.literal('POST'), operation: z.literal('book/check'), payload: chunk.pick({ name: true, size: true }) }).strict(),
  z.object({ method: z.literal('GET'), operation: z.enum(['book/one', 'book/article']), query: z.object({ id: bookId }).strict() }).strict(),
  z.object({ method: z.literal('GET'), operation: z.literal('book/page'), query: z.object({ id: bookId, no: z.string().regex(/^[1-9]\d{0,6}$/) }).strict() }).strict(),
  z.object({ method: z.literal('POST'), operation: z.enum(['study/remove', 'study/restore', 'course/share']), payload: session }).strict(),
  z.object({ method: z.literal('POST'), operation: z.literal('study/model'), payload: z.object({ own: choice.nullable() }).strict() }).strict(),
  z.object({
    method: z.literal('GET'), operation: z.enum(reads),
    query: z.object({ sessionId: field, goalId: field, telling: field, key: field }).strict(),
  }).strict(),
  z.object({
    method: z.literal('POST'), operation: z.enum(writes), payload: z.record(z.string(), z.unknown()),
  }).strict(),
])
export type GrindRequest = z.infer<typeof grindRequestSchema>
