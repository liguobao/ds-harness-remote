import { z } from 'zod'

export const nodeName = z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/)
export const hiveKey = z.string().min(1).max(256)
// ACP native ids can occupy all 256 characters before Go adds the backend.
export const hiveSessionKey = z.union([hiveKey, z.string().max(293).regex(/^(claude|acp:[a-zA-Z0-9_-]{1,32})\/.{1,256}$/)])

export const ownerSubscription = z.object({
  args: z.object({ request: z.object({ key: hiveSessionKey }).strict() }).strict(),
}).strict()
export const hiveSubscription = z.object({
  args: z.object({
    request: z.object({
      node: nodeName,
      hiveOnly: z.boolean().optional(),
    }).strict(),
  }).strict(),
}).strict()
