import { z } from 'zod'

// This is a list of operations, never a client-supplied URL or arbitrary HTTP request.
const reads = [
  'study/topics', 'study/activity', 'study/recall', 'study/model',
  'study/topic', 'course/state', 'course/notes', 'lecture/state', 'lecture/efforts',
  'lecture/jots', 'lecture/lab-art', 'api/goal', 'api/blueprint',
] as const
const writes = [
  'study/room', 'study/open', 'study/arrange', 'study/recall',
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
export const grindRequestSchema = z.discriminatedUnion('method', [
  z.object({
    method: z.literal('GET'), operation: z.enum(reads),
    query: z.object({ sessionId: field, goalId: field, telling: field, key: field }).strict(),
  }).strict(),
  z.object({
    method: z.literal('POST'), operation: z.enum(writes), payload: z.record(z.string(), z.unknown()),
  }).strict(),
])
export type GrindRequest = z.infer<typeof grindRequestSchema>
