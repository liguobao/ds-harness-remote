import { z } from 'zod'

// This is a list of operations, never a client-supplied URL or arbitrary HTTP request.
const reads = [
  'study/topics', 'study/activity', 'study/recall', 'study/model', 'study/model/choices', 'book/list', 'book/eyes',
  'voice/state', 'voice/sapi/voices',
  'study/topic', 'course/state', 'course/notes', 'lecture/state', 'lecture/efforts',
  'lecture/jots', 'lecture/lab-art', 'api/goal', 'api/blueprint',
] as const
const writes = [
  'study/room', 'study/open', 'study/arrange', 'study/recall',
  'course/import', 'course/import/level', 'course/import/books', 'book/progress', 'book/scan', 'book/halt',
  'course/start', 'course/basics', 'course/way', 'course/intake/skip', 'course/answers',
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
  name: z.string().min(1).max(255).regex(/^[^/\\\x00-\x1f]+$/),
  sizes: z.array(z.number().int().positive().max(GRIND_UPLOAD_LIMIT)).min(1).max(40).optional(),
  size: z.number().int().positive().max(GRIND_UPLOAD_LIMIT),
  offset: z.number().int().nonnegative().lt(GRIND_UPLOAD_LIMIT),
  data: z.string().min(4).max(1024 * 1024).regex(/^[A-Za-z0-9+/]+={0,2}$/),
}).strict()
const lessonKey = session.shape.sessionId
export const grindRequestSchema = z.union([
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
